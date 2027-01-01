import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as rawRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { accountName, bookmarklet, saveLogin, startLogin } from "../src/login.mjs";
import { createSessionStore } from "../src/session-store.mjs";
import { fakeCoffeemania, secret } from "./fake-coffeemania.mjs";

async function opened(t) {
  const folder = await mkdtemp(join(tmpdir(), "coffeemania-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const site = fakeCoffeemania();
  const store = createSessionStore(join(folder, "data", "session.json"));
  const login = await startLogin({ store, port: 0, fetchImpl: site.fetch });
  t.after(() => login.close());
  const { origin } = new URL(login.url);
  const send = (token, { url = login.url, from = origin } = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(from ? { Origin: from } : {}) }, body: JSON.stringify({ token }) });
  return { site, store, login, origin, send };
}

test("the page takes a sign-in that Coffeemania recognises and keeps it for the owner only", async (t) => {
  const { site, store, login, send } = await opened(t);
  const reply = await fetch(login.url);
  const html = await reply.text();
  assert.match(html, /Передать вход/);
  const nonce = /<script nonce="([^"]+)">/.exec(html)[1];
  assert.match(reply.headers.get("content-security-policy"), new RegExp(`script-src 'nonce-${nonce.replace(/[+/]/g, "\\$&")}'`));

  assert.match((await (await send("короткий")).json()).error, /не похоже на код/);
  assert.equal(site.requests.length, 0, "garbage never reaches Coffeemania");
  assert.match((await (await send("f".repeat(32))).json()).error, /не узнала этот вход/);
  assert.equal(await store.read(), null);

  assert.deepEqual(await (await send(secret)).json(), { account: "Анна, телефон на 45-67" });
  assert.equal(await login.done, "Анна, телефон на 45-67");
  assert.equal((await store.read()).token, secret);
  if (process.platform !== "win32") assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  assert.ok(site.requests.every((item) => item.host === "coffeemania.ru"));
});

test("other pages and other names of this computer cannot hand over a sign-in", async (t) => {
  const { store, login, origin, send } = await opened(t);
  assert.equal((await send(secret, { from: "https://coffeemania.ru" })).status, 403);
  assert.equal((await send(secret, { from: null })).status, 403);
  assert.equal((await send(secret, { url: `${origin}/` })).status, 404);
  const { port, pathname } = new URL(login.url);
  const status = await new Promise((resolve, reject) => rawRequest({ host: "127.0.0.1", port, path: pathname, headers: { Host: `evil.example:${port}` } }, (reply) => resolve(reply.resume().statusCode)).on("error", reject).end());
  assert.equal(status, 404);
  assert.equal(await store.read(), null);
});

test("the chosen place stays with the account, not with the computer", async (t) => {
  const { site, store } = await opened(t);
  await store.save({ account: "Анна, телефон на 45-67", token: null, choice: { type: "pickup", restaurantId: "60" } });
  await saveLogin({ token: secret, store, fetchImpl: site.fetch });
  assert.equal((await store.read()).choice.restaurantId, "60");
  await store.save({ account: "Иван", token: null, choice: { type: "pickup", restaurantId: "60" } });
  await saveLogin({ token: secret, store, fetchImpl: site.fetch });
  assert.equal((await store.read()).choice, null);
  assert.ok(!(await readFile(store.path, "utf8")).includes("123-45-67"), "the full phone is not stored");
  assert.equal(accountName({}), "аккаунт Кофемании");
});

test("the bookmark hands the sign-in over to the page that opened the site, and to nobody else", () => {
  const page = "http://127.0.0.1:4181";
  const code = decodeURIComponent(bookmarklet(page).replace(/^javascript:/, ""));
  const run = ({ origin = "https://coffeemania.ru", cookie = `a=1; authToken=${secret}`, opener = true, reply = true } = {}) => {
    const log = { alerts: [], prompts: [], sent: [] };
    let listener = null;
    let timer = null;
    const window = { addEventListener: (_type, fn) => { listener = fn; }, opener: opener ? { closed: false, postMessage: (data, target) => log.sent.push({ token: data.token, type: data.type, target }) } : null };
    vm.runInNewContext(code, { window, location: { origin }, document: { cookie }, alert: (text) => log.alerts.push(text), prompt: (_text, value) => log.prompts.push(value), setTimeout: (fn) => { timer = fn; }, decodeURIComponent });
    if (reply) listener?.({ origin: page, data: { type: "coffeemania-auth-received" } });
    timer?.();
    return log;
  };
  assert.deepEqual(run(), { alerts: [], prompts: [], sent: [{ token: secret, type: "coffeemania-auth", target: page }] });
  assert.deepEqual(run({ reply: false }).prompts, [secret], "no answer: the code is copied by hand");
  assert.deepEqual(run({ opener: false }).prompts, [secret]);
  for (const wrong of [{ origin: "https://evil.example" }, { cookie: "" }, { cookie: "authToken=undefined" }]) {
    const log = run(wrong);
    assert.equal(log.alerts.length, 1);
    assert.equal(log.sent.length + log.prompts.length, 0);
  }
});
