const app = document.getElementById("app"), msg = document.getElementById("msg"), nav = document.getElementById("nav");
// All text is added as text nodes, never HTML, so user input can't run as code.
function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter(k => k != null)); return n;
}
async function api(path, method = "GET", data, headers = {}) {
  const r = await fetch("/api/" + path, { method, headers: { ...(data && { "content-type": "application/json" }), ...headers }, body: data && JSON.stringify(data) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || "Something went wrong."), { status: r.status });
  return j;
}
const run = fn => async (...a) => { try { msg.textContent = ""; await fn(...a); } catch (e) { msg.textContent = e.message; } };
function form(fields, label, onSubmit) {
  const f = el("form", { className: "box" });
  for (const [name, text, extra] of fields)
    f.append(el("label", {}, text, el(extra?.area ? "textarea" : "input", { name, required: true, ...extra?.props })));
  const button = el("button", {}, label); f.append(button);
  f.onsubmit = async e => {
    e.preventDefault(); button.disabled = true;
    await run(onSubmit)(Object.fromEntries(new FormData(f)), f);
    button.disabled = false;
  };
  return f;
}
const button = (label, fn, quiet) => el("button", { type: "button", className: quiet ? "quiet" : "", onclick: run(fn) }, label);
const go = hash => { if (location.hash === hash) route(); else location.hash = hash; };

function landing() {
  const auth = path => async d => { await api(path, "POST", d); go("#/cards"); };
  const fields = [["email", "Email", { props: { type: "email", autocomplete: "email" } }],
    ["password", "Password (10+ characters)", { props: { type: "password", minLength: 10, maxLength: 100 } }]];
  app.replaceChildren(el("h1", {}, "One real card. Signed by everyone."),
    el("p", {}, "Start a card, send one link to your group, and we print and mail it. $14, US addresses only. Friends don't need an account."),
    el("h2", {}, "Start a card"), form(fields, "Create account", auth("signup")),
    el("details", {}, el("summary", {}, "I already have an account"), form(fields, "Sign in", auth("login"))));
}
async function dashboard() {
  const d = await api("cards");
  nav.replaceChildren(button("Sign out", async () => { await api("logout", "POST"); go("#/"); }, true));
  app.replaceChildren(el("h1", {}, "Your cards"),
    ...d.cards.map(c => el("p", { className: "box" }, el("a", { href: "#/card/" + c.id }, `${c.occasion} card for ${c.recipient}`))),
    form([["recipient", "Who is it for?", { props: { maxLength: 40 } }], ["occasion", "Occasion (Birthday, Farewell...)", { props: { maxLength: 40 } }]],
      "Make a new card", async v => go("#/card/" + (await api("cards", "POST", v)).id)));
}
async function manage(id) {
  const c = await api("cards/" + id);
  const link = `${location.origin}/#/sign/${c.share}`;
  const text = `Help me sign a ${c.occasion} card for ${c.recipient}: ${link}`;
  app.replaceChildren(el("h1", {}, `${c.occasion} card for ${c.recipient}`),
    c.orders.length ? el("p", { className: "box" }, "Order status: " + c.orders[0].status) : "",
    el("div", { className: "box" }, el("p", {}, "1. Send this to your group:"), el("small", {}, link), el("br"),
      button("Share", async () => { if (navigator.share) await navigator.share({ text }).catch(() => {}); else { await navigator.clipboard.writeText(text); msg.textContent = "Copied."; } })),
    el("h2", {}, `2. Messages (${c.messages.length} of 12)`), button("Refresh", () => manage(id), true),
    ...c.messages.map(m => el("div", { className: "box" }, el("p", {}, m.text), el("small", {}, "from " + m.name), el("br"),
      button("Remove", async () => { await api(`cards/${id}/messages/${m.id}`, "DELETE"); await manage(id); }, true))),
    el("h2", {}, "3. Mail it"),
    form([["name", "Recipient's full name"], ["street", "Street and apartment"], ["city", "City"],
      ["state", "State (2 letters)", { props: { maxLength: 2 } }], ["zip", "ZIP", { props: { inputMode: "numeric" } }]],
      `Buy and mail · $${c.price / 100}`, async v => { location.href = (await api(`cards/${id}/checkout`, "POST", v)).url; }),
    button("Delete this card", async () => { if (confirm("Delete this card and its messages?")) { await api("cards/" + id, "DELETE"); go("#/cards"); } }, true));
}
async function sign(token) {
  const c = await api("share/" + token);
  app.replaceChildren(el("h1", {}, `Sign ${c.recipient}'s ${c.occasion} card`),
    form([["name", "Your name", { props: { maxLength: 40 } }], ["text", "Your message (it will be printed)", { area: true, props: { maxLength: 300, rows: 5 } }]],
      "Add my message", async v => {
        await api("share/" + token, "POST", v);
        app.replaceChildren(el("h1", {}, "You're on the card!"), el("p", {}, "Know someone with a birthday coming?"), el("a", { href: "#/" }, "Start your own card"));
      }));
}
function admin() {
  app.replaceChildren(el("h1", { className: "noprint" }, "Orders to mail"),
    el("div", { className: "noprint" }, form([["token", "Admin token", { props: { type: "password" } }]], "Load paid orders", async ({ token }) => {
      const auth = { authorization: "Bearer " + token };
      const orders = await api("admin", "GET", null, auth);
      document.getElementById("orders")?.remove();
      app.append(el("div", { id: "orders" }, el("p", { className: "noprint" }, `${orders.length} to mail`), button("Print all", () => print()),
        ...orders.map(o => el("section", { className: "sheet box" }, el("h2", {}, `Happy ${o.occasion}, ${o.recipient}!`),
          ...o.messages.map(m => el("p", {}, `${m.text}\n— ${m.name}`)),
          el("p", { className: "noprint" }, `Mail to: ${o.address.name}, ${o.address.street}, ${o.address.city}, ${o.address.state} ${o.address.zip}`),
          el("div", { className: "noprint" }, button("Mark mailed", async () => { await api("admin/" + o.id, "POST", {}, auth); msg.textContent = "Marked mailed."; }))))));
    })));
}
const route = run(async () => {
  const [, page = "", id] = location.hash.split("/");
  nav.replaceChildren(el("a", { href: "#/cards" }, "My cards"));
  try {
    if (page === "sign") await sign(id);
    else if (page === "cards") await dashboard();
    else if (page === "card") await manage(id);
    else if (page === "admin") admin();
    else if (page === "paid") app.replaceChildren(el("h1", {}, "Thank you!"), el("p", {}, "Your card's order status updates once the payment is confirmed."), el("a", { href: "#/cards" }, "Back to my cards"));
    else landing();
  } catch (e) { if (e.status === 401) landing(); else throw e; }
});
addEventListener("hashchange", route); route();
