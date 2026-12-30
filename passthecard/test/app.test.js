import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

const sql = new DatabaseSync(":memory:");
sql.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
const stmt = (q, a = []) => ({
  bind: (...x) => stmt(q, x),
  first: async () => sql.prepare(q).get(...a) ?? null,
  all: async () => ({ results: sql.prepare(q).all(...a) }),
  run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } })
});
const env = { DB: { prepare: q => stmt(q), batch: async s => Promise.all(s.map(x => x.run())) },
  DATA_KEY: randomBytes(32).toString("base64"), ADMIN_TOKEN: "admintoken", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_SECRET_KEY: "sk_test_x" };

let orderId;
globalThis.fetch = async (u, o) => { orderId = o.body.get("client_reference_id"); return Response.json({ url: "https://checkout.stripe.test/x" }); };

async function call(path, { method = "GET", data, cookie, headers = {}, raw } = {}) {
  const r = await worker.fetch(new Request("https://x.test/api/" + path, { method,
    headers: { origin: "https://x.test", "content-type": "application/json", ...(cookie && { cookie }), ...headers },
    body: raw ?? (data && JSON.stringify(data)) }), env);
  return { status: r.status, body: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
}
const signed = (event, secret = "whsec_x") => {
  const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  return { method: "POST", raw, headers: { "stripe-signature": `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}` } };
};

test("whole order, plus attacks that must fail", async () => {
  const creds = { email: "a@b.co", password: "long-password-1" };
  const a = await call("signup", { method: "POST", data: creds });
  assert.equal(a.status, 201);
  assert.equal((await call("login", { method: "POST", data: { ...creds, password: "wrong-password" } })).status, 401);
  assert.equal((await call("cards")).status, 401);
  assert.equal((await call("cards", { method: "POST", cookie: a.cookie, data: {}, headers: { origin: "https://evil.test" } })).status, 403);

  const { body: { id } } = await call("cards", { method: "POST", cookie: a.cookie, data: { recipient: "Sam", occasion: "Birthday" } });
  const card = (await call("cards/" + id, { cookie: a.cookie })).body;
  assert.equal((await call("share/" + card.share, { method: "POST", data: { name: "Jo", text: "secret words" } })).status, 201);
  assert.ok(!sql.prepare("SELECT body FROM messages").get().body.includes("secret"), "stored encrypted");

  const other = await call("signup", { method: "POST", data: { email: "c@d.co", password: "long-password-2" } });
  assert.equal((await call("cards/" + id, { cookie: other.cookie })).status, 404);

  const address = { name: "Sam Lee", street: "1 Main St", city: "San Diego", state: "CA", zip: "92101" };
  assert.equal((await call(`cards/${id}/checkout`, { method: "POST", cookie: a.cookie, data: address })).status, 200);
  const admin = { headers: { authorization: "Bearer admintoken" } };
  assert.equal((await call("admin", admin)).body.length, 0, "unpaid orders are not printed");

  const event = { type: "checkout.session.completed", data: { object: { client_reference_id: orderId, payment_status: "paid", amount_total: 1400, currency: "usd" } } };
  assert.equal((await call("stripe", signed(event, "forged"))).status, 400);
  assert.equal((await call("admin", admin)).body.length, 0);
  assert.equal((await call("stripe", signed(event))).status, 200);
  assert.equal((await call("admin", admin)).body[0].messages[0].text, "secret words");
  assert.equal((await call("admin", { headers: { authorization: "Bearer nope" } })).status, 401);
  assert.equal((await call("cards/" + id, { method: "DELETE", cookie: a.cookie })).status, 409);

  for (let i = 0; i < 11; i++) await call("share/" + card.share, { method: "POST", data: { name: "n", text: "t" } });
  assert.equal((await call("share/" + card.share, { method: "POST", data: { name: "n", text: "t" } })).status, 409, "card caps at 12");
  let last; for (let i = 0; i < 12; i++) last = await call("login", { method: "POST", data: creds });
  assert.equal(last.status, 429, "password guessing is slowed");
});
