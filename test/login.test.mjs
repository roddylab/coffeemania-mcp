import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as rawRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountName, createLogin, normalizePhone, signOut, startLogin } from "../src/login.mjs";
import { createSessionStore } from "../src/session-store.mjs";
import { fakeCoffeemania, phone, secret, smsCode } from "./fake-coffeemania.mjs";

async function opened(t) {
  const folder = await mkdtemp(join(tmpdir(), "coffeemania-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const shop = fakeCoffeemania();
  shop.clock = Date.parse("2027-01-01T10:00:00+03:00");
  const store = createSessionStore(join(folder, "data", "session.json"));
  const login = await startLogin({ store, port: 0, fetchImpl: shop.fetch, gapMs: 0, now: () => shop.clock });
  t.after(() => login.close());
  const { origin } = new URL(login.url);
  const send = (body, { url = login.url, from = origin } = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(from ? { Origin: from } : {}) }, body: JSON.stringify(body) });
  const answer = async (body) => (await send(body)).json();
  return { shop, store, login, origin, send, answer };
}

test("the phone and the SMS code sign in, neither is stored", async (t) => {
  const { shop, store, login, answer } = await opened(t);
  const reply = await fetch(login.url);
  const html = await reply.text();
  assert.match(html, /one-time-code/);
  assert.match(html, /rules\/agreement/, "the user sees what they agree to");
  const nonce = /<script nonce="([^"]+)">/.exec(html)[1];
  assert.match(reply.headers.get("content-security-policy"), new RegExp(`script-src 'nonce-${nonce.replace(/[+/]/g, "\\$&")}'`));

  assert.match((await answer({ code: smsCode })).error, /Сначала получите код/);
  assert.match((await answer({ phone: "звоните" })).error, /Проверьте номер/);
  assert.equal(shop.requests.length, 0, "garbage never reaches Coffeemania");
  assert.deepEqual(await answer({ phone: "8 (999) 123-45-67" }), { phone, resendIn: 60 });
  assert.deepEqual(shop.sms, [{ phone_number: phone, consents: { personal_data: true, newsletter: false, document_set_id: 2 } }], "nobody is subscribed to the newsletter");
  assert.match((await answer({ phone })).error, /через 60 с/);
  assert.match((await answer({ code: "код" })).error, /только цифры/);
  assert.match((await answer({ code: "0000" })).error, /Код не подошёл/);
  assert.equal(await store.read(), null);

  assert.deepEqual(await answer({ code: " 48 21 " }), { account: "Анна, телефон на 45-67" });
  assert.equal(await login.done, "Анна, телефон на 45-67");
  const saved = await readFile(store.path, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ["account", "choice", "deviceId", "token"]);
  assert.ok(!saved.includes("9991234567"));
  if (process.platform !== "win32") assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  assert.ok(shop.requests.every((item) => item.host === "back01.coffeemania.in"));
});

test("codes and attempts are limited, a captcha stops the sign-in", async (t) => {
  const { shop, answer } = await opened(t);
  await answer({ phone });
  for (let index = 0; index < 5; index += 1) assert.match((await answer({ code: "0000" })).error, /не подошёл/);
  assert.match((await answer({ code: smsCode })).error, /Слишком много попыток/);
  for (let index = 0; index < 4; index += 1) {
    shop.clock += 61_000;
    assert.equal((await answer({ phone })).phone, phone);
  }
  shop.clock += 61_000;
  assert.match((await answer({ phone })).error, /Слишком много кодов/);
  assert.equal(shop.sms.length, 5);
  const robot = await opened(t);
  robot.shop.captcha = true;
  assert.match((await robot.answer({ phone })).error, /не робот/);
});

test("other pages and other names of this computer cannot send an SMS or sign in", async (t) => {
  const { shop, store, login, origin, send } = await opened(t);
  assert.equal((await send({ phone }, { from: "https://coffeemania.ru" })).status, 403);
  assert.equal((await send({ phone }, { from: null })).status, 403);
  assert.equal((await send({ phone }, { url: `${origin}/` })).status, 404);
  const { port, pathname } = new URL(login.url);
  const status = await new Promise((resolve, reject) => rawRequest({ host: "127.0.0.1", port, path: pathname, headers: { Host: `evil.example:${port}` } }, (reply) => resolve(reply.resume().statusCode)).on("error", reject).end());
  assert.equal(status, 404);
  assert.deepEqual([shop.requests.length, await store.read()], [0, null]);
});

test("the chosen place stays with the account, a sign-in of the first version does not count", async (t) => {
  const { shop, store } = await opened(t);
  const again = async () => {
    const login = createLogin({ store, fetchImpl: shop.fetch, gapMs: 0 });
    await login.sendCode(phone);
    await login.signIn(smsCode);
    return (await store.read()).choice;
  };
  const choice = { type: "pickup", restaurantId: "278" };
  await store.save({ account: "Анна, телефон на 45-67", token: null, deviceId: "d", choice });
  assert.deepEqual(await again(), choice);
  await store.save({ account: "Иван", token: null, deviceId: "d", choice });
  assert.equal(await again(), null);
  await store.save({ account: "Анна, телефон на 45-67", token: "f".repeat(32), choice });
  assert.equal(await store.read(), null);
  assert.equal(await again(), null, "the first version kept other numbers");
});

test("signing out ends the sign-in at Coffeemania too", async (t) => {
  const { shop, store } = await opened(t);
  const login = createLogin({ store, fetchImpl: shop.fetch, gapMs: 0 });
  await login.sendCode(phone);
  await login.signIn(smsCode);
  assert.equal((await store.read()).token, secret);
  assert.deepEqual(await signOut({ store, fetchImpl: shop.fetch }), { removed: true, ended: true });
  assert.deepEqual([shop.logouts, await store.read()], [1, null]);
  assert.deepEqual(await signOut({ store, fetchImpl: shop.fetch }), { removed: false, ended: false });
});

test("phones in any form, names without the full phone", () => {
  for (const value of ["+7 999 123-45-67", "8(999)1234567", "79991234567", "9991234567"]) assert.equal(normalizePhone(value), phone);
  assert.equal(normalizePhone("+44 20 7946 0958"), "+442079460958");
  for (const value of ["", "123", "99912345678901234", "+7 999 123-45-67; 1"]) assert.equal(normalizePhone(value), null);
  assert.equal(accountName({}), "аккаунт Кофемании");
});
