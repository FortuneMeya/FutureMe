const PRICE = 1400, MAX_MSGS = 12, SESSION_MS = 30 * 864e5;
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const rand = (n = 16) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (s, m) => { throw new HttpError(s, m); };
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function hashPassword(pw, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, k, 256));
}
// Messages and addresses are AES-GCM encrypted before they reach the database.
const aesKey = env => crypto.subtle.importKey("raw", unb64(env.DATA_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), enc.encode(JSON.stringify(obj)));
  return b64(iv) + "." + b64(ct);
}
async function open(env, s) {
  const [iv, ct] = s.split(".").map(unb64);
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await aesKey(env), ct)));
}
async function limit(env, key, max, seconds) {
  const now = Date.now();
  const r = await env.DB.prepare(
    "INSERT INTO hits(k,n,reset) VALUES(?1,1,?2) ON CONFLICT(k) DO UPDATE SET n=CASE WHEN reset<?3 THEN 1 ELSE n+1 END, reset=CASE WHEN reset<?3 THEN ?2 ELSE reset END RETURNING n"
  ).bind(await sha(key), now + seconds * 1000, now).first();
  if (r.n > max) fail(429, "Too many tries. Please wait a little.");
}
async function body(req) {
  if (!(req.headers.get("content-type") || "").startsWith("application/json")) fail(415, "Send JSON.");
  const t = await req.text();
  if (t.length > 5000) fail(413, "That's too long.");
  try { return JSON.parse(t) || {}; } catch { fail(400, "Bad request."); }
}
function text(v, name, max) {
  if (typeof v !== "string" || !v.trim() || v.trim().length > max) fail(400, `Check the ${name} (max ${max} characters).`);
  return v.trim();
}
const cookie = (token, age) => `__Host-s=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const sessionToken = req => (req.headers.get("cookie") || "").match(/(?:^|;\s*)__Host-s=([a-f0-9]+)/)?.[1];
async function requireUser(req, env) {
  const t = sessionToken(req);
  const u = t && await env.DB.prepare("SELECT u.id,u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?")
    .bind(await sha(t), Date.now()).first();
  return u || fail(401, "Please sign in.");
}
async function startSession(env, user) {
  const t = rand(32);
  await env.DB.prepare("INSERT INTO sessions VALUES(?,?,?)").bind(await sha(t), user, Date.now() + SESSION_MS).run();
  return { "set-cookie": cookie(t, SESSION_MS / 1000) };
}
async function ownCard(env, user, id) {
  return await env.DB.prepare("SELECT * FROM cards WHERE id=? AND user_id=?").bind(id, user.id).first() || fail(404, "Card not found.");
}
async function messages(env, cardId) {
  const { results } = await env.DB.prepare("SELECT id,body FROM messages WHERE card_id=? ORDER BY created").bind(cardId).all();
  return Promise.all(results.map(async m => ({ id: m.id, ...await open(env, m.body) })));
}

async function stripeWebhook(req, env) {
  const raw = await req.text();
  const parts = (req.headers.get("stripe-signature") || "").split(",").map(p => p.split("="));
  const t = parts.find(p => p[0] === "t")?.[1];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) fail(400, "Stale signature.");
  const k = await crypto.subtle.importKey("raw", enc.encode(env.STRIPE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const want = hex(await crypto.subtle.sign("HMAC", k, enc.encode(`${t}.${raw}`)));
  if (!parts.some(p => p[0] === "v1" && safeEqual(p[1] || "", want))) fail(400, "Bad signature.");
  const event = JSON.parse(raw), s = event.data.object;
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)
      && s.payment_status === "paid" && s.amount_total === PRICE && s.currency === "usd") {
    await env.DB.prepare("UPDATE orders SET status='paid' WHERE id=? AND status='pending'").bind(s.client_reference_id).run();
  }
  return json({ received: true });
}

async function api(req, env, url) {
  const m = req.method, p = url.pathname.slice(5).split("/");
  const ip = req.headers.get("cf-connecting-ip") || "local";
  const db = env.DB;
  if (m === "POST" && p[0] === "stripe") return stripeWebhook(req, env);
  if (m !== "GET" && req.headers.get("origin") !== url.origin) fail(403, "Cross-site request blocked.");

  if (m === "POST" && (p[0] === "signup" || p[0] === "login")) {
    await limit(env, "auth:" + ip, 10, 900);
    const b = await body(req);
    const email = text(b.email, "email", 200).toLowerCase(), pw = text(b.password, "password", 100);
    await limit(env, "auth:" + email, 10, 900);
    if (p[0] === "signup") {
      if (!/^\S+@\S+\.\S+$/.test(email) || pw.length < 10) fail(400, "Use a real email and a password of 10+ characters.");
      const id = rand(), salt = rand();
      try { await db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").bind(id, email, salt, await hashPassword(pw, salt), Date.now()).run(); }
      catch { fail(409, "Could not create that account. Try signing in."); }
      return json({ email }, 201, await startSession(env, id));
    }
    const u = await db.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
    const h = await hashPassword(pw, u?.salt || "none");
    if (!u || !safeEqual(h, u.hash)) fail(401, "Wrong email or password.");
    return json({ email }, 200, await startSession(env, u.id));
  }
  if (m === "POST" && p[0] === "logout") {
    const t = sessionToken(req);
    if (t) await db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha(t)).run();
    return json({}, 200, { "set-cookie": cookie("", 0) });
  }

  // Friends: no account needed, only the private share link.
  if (p[0] === "share") {
    const c = await db.prepare("SELECT id,recipient,occasion FROM cards WHERE share=?").bind(p[1] || "").first() || fail(404, "This link doesn't work.");
    if (m === "GET") return json({ recipient: c.recipient, occasion: c.occasion });
    if (m === "POST") {
      await limit(env, "msg:" + ip, 20, 3600);
      const b = await body(req);
      const sealed = await seal(env, { name: text(b.name, "name", 40), text: text(b.text, "message", 300) });
      const r = await db.prepare("INSERT INTO messages SELECT ?1,?2,?3,?4 WHERE (SELECT COUNT(*) FROM messages WHERE card_id=?2)<?5")
        .bind(rand(), c.id, sealed, Date.now(), MAX_MSGS).run();
      if (!r.meta.changes) fail(409, "This card is full.");
      return json({}, 201);
    }
  }

  if (p[0] === "admin") {
    await limit(env, "admin:" + ip, 60, 900);
    if (!env.ADMIN_TOKEN || !safeEqual(req.headers.get("authorization") || "", "Bearer " + env.ADMIN_TOKEN)) fail(401, "Not allowed.");
    if (m === "GET") {
      const { results } = await db.prepare("SELECT * FROM orders WHERE status='paid' ORDER BY created").all();
      return json(await Promise.all(results.map(async o => ({ id: o.id, ...await open(env, o.snapshot) }))));
    }
    if (m === "POST") {
      await db.prepare("UPDATE orders SET status='mailed' WHERE id=? AND status='paid'").bind(p[1] || "").run();
      return json({});
    }
  }

  const user = await requireUser(req, env);
  if (p[0] === "cards" && !p[1]) {
    if (m === "GET") {
      const { results } = await db.prepare("SELECT id,recipient,occasion FROM cards WHERE user_id=? ORDER BY created DESC").bind(user.id).all();
      return json({ email: user.email, cards: results });
    }
    if (m === "POST") {
      await limit(env, "card:" + user.id, 20, 3600);
      const b = await body(req), id = rand();
      await db.prepare("INSERT INTO cards VALUES(?,?,?,?,?,?)")
        .bind(id, user.id, rand(), text(b.recipient, "recipient", 40), text(b.occasion, "occasion", 40), Date.now()).run();
      return json({ id }, 201);
    }
  }
  if (p[0] === "cards" && p[1]) {
    const c = await ownCard(env, user, p[1]);
    if (m === "GET") {
      const { results } = await db.prepare("SELECT status FROM orders WHERE card_id=? AND status!='pending' ORDER BY created DESC").bind(c.id).all();
      return json({ ...c, messages: await messages(env, c.id), orders: results, price: PRICE });
    }
    if (m === "DELETE" && p[2] === "messages") {
      await db.prepare("DELETE FROM messages WHERE id=? AND card_id=?").bind(p[3] || "", c.id).run();
      return json({});
    }
    if (m === "DELETE" && !p[2]) {
      if (await db.prepare("SELECT 1 x FROM orders WHERE card_id=? AND status='paid'").bind(c.id).first()) fail(409, "This card is paid and waiting to be mailed.");
      // Order records stay, so a checkout still open in another tab is not lost if it gets paid.
      await db.batch([db.prepare("DELETE FROM messages WHERE card_id=?").bind(c.id), db.prepare("DELETE FROM cards WHERE id=?").bind(c.id)]);
      return json({});
    }
    if (m === "POST" && p[2] === "checkout") {
      await limit(env, "pay:" + user.id, 10, 3600);
      const b = await body(req);
      const address = { name: text(b.name, "name", 60), street: text(b.street, "street", 100), city: text(b.city, "city", 60),
        state: text(b.state, "state", 2), zip: text(b.zip, "ZIP", 10) };
      if (!/^[A-Za-z]{2}$/.test(address.state) || !/^\d{5}(-\d{4})?$/.test(address.zip)) fail(400, "Check the state and ZIP.");
      const msgs = await messages(env, c.id);
      if (!msgs.length) fail(400, "Add at least one message first.");
      const id = rand();
      // The snapshot is exactly what was paid for; later edits don't change it.
      await db.prepare("INSERT INTO orders VALUES(?,?,?,?, 'pending', ?)")
        .bind(id, c.id, user.id, await seal(env, { address, recipient: c.recipient, occasion: c.occasion, messages: msgs }), Date.now()).run();
      const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { authorization: "Bearer " + env.STRIPE_SECRET_KEY, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          mode: "payment", client_reference_id: id, customer_email: user.email,
          success_url: `${url.origin}/#/paid`, cancel_url: `${url.origin}/#/card/${c.id}`,
          "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "usd",
          "line_items[0][price_data][unit_amount]": String(PRICE),
          "line_items[0][price_data][product_data][name]": "Printed group card, mailed in the US" }) });
      if (!r.ok) fail(502, "Checkout is unavailable. You were not charged.");
      return json({ url: (await r.json()).url });
    }
  }
  fail(404, "Not found.");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    try { return await api(req, env, url); }
    catch (e) {
      if (e.status) return json({ error: e.message }, e.status);
      console.error(e.message);
      return json({ error: "Something went wrong." }, 500);
    }
  }
};
