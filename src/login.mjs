import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { CoffeemaniaError, createCoffeemaniaApp } from "./client.mjs";
import { page } from "./page.mjs";

// Вход в Кофеманию, как в приложении: телефон, затем код из SMS. Программа
// открывает для этого страницу на этом же компьютере. Телефон и код уходят только
// в Кофеманию и нигде не сохраняются: телефон помнится, пока открыта страница.

export const defaultLoginPort = 4181;
const maxBodyBytes = 4096;
const resendMs = 60_000;
const maxCodes = 5;
const maxAttemptsPerCode = 5;

// «8 (999) 123-45-67» и «999 123-45-67» — российские номера; null — не телефон.
export function normalizePhone(value) {
  const text = String(value || "").trim();
  const digits = text.replace(/\D/g, "");
  if (!/^[+\d][\d\s()-]*$/.test(text)) return null;
  if (digits.length === 10 && !text.startsWith("+")) return `+7${digits}`;
  if (digits.length === 11 && /^[78]/.test(digits)) return `+7${digits.slice(1)}`;
  return text.startsWith("+") && digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
}

// «Анна, телефон на 45-67»: узнаваемо, но без полного номера.
export function accountName(profile) {
  const name = String(profile?.first_name || "").trim();
  const last = String(profile?.username || "").replace(/\D/g, "").slice(-4);
  return [name, last.length === 4 ? `телефон на ${last.slice(0, 2)}-${last.slice(2)}` : ""].filter(Boolean).join(", ") || "аккаунт Кофемании";
}

// Один вход: sendCode отправляет SMS, signIn проверяет код и сохраняет вход.
// Выбранное место остаётся, если аккаунт прежний.
export function createLogin({ store, fetchImpl, gapMs, now = () => Date.now() }) {
  const deviceId = randomUUID();
  const app = (token) => createCoffeemaniaApp({ token, deviceId, fetchImpl, gapMs });
  const fail = (message) => { throw new CoffeemaniaError(message); };
  let sent = [];
  let pending = null;

  return {
    async sendCode(value) {
      const phone = normalizePhone(value) || fail("Проверьте номер: например, +7 999 123-45-67.");
      const pause = sent.length ? Math.ceil((sent.at(-1) + resendMs - now()) / 1000) : 0;
      if (pause > 0) fail(`Новый код можно запросить через ${pause} с.`);
      if (sent.length >= maxCodes) fail("Слишком много кодов подряд. Начните вход заново позже.");
      // Засчитывается до отправки: неясный ответ не повод слать SMS ещё раз.
      sent = [...sent, now()];
      try {
        const documents = await app().request("GET", "refs/documents/");
        // Согласие на обработку данных пользователь даёт кнопкой на странице,
        // рассылку программа за него не включает.
        const { headers } = await app().send("POST", "auth/code/secure/", { body: { phone_number: phone, consents: { personal_data: true, newsletter: false, document_set_id: documents.document_set_id } } });
        pending = { phone, attempts: 0, consentAttempt: headers.get("x-consent-attempt") || randomUUID() };
      } catch (error) {
        if (["session", "not_found"].includes(error.code)) fail("Кофемания не отправила код. Попробуйте позже.");
        throw error;
      }
      return { phone, resendIn: resendMs / 1000 };
    },

    async signIn(value) {
      if (!pending) fail("Сначала получите код.");
      const code = String(value || "").replace(/\s/g, "");
      if (!/^\d{4,8}$/.test(code)) fail("Введите код из SMS: только цифры.");
      pending.attempts += 1;
      if (pending.attempts > maxAttemptsPerCode) fail("Слишком много попыток с этим кодом. Запросите новый.");
      const { phone, consentAttempt } = pending;
      let token;
      try {
        ({ token } = await app().request("POST", "auth/login/", { headers: { Authorization: `Basic ${Buffer.from(`${phone}:${code}`).toString("base64")}`, "x-consent-attempt": consentAttempt } }));
      } catch (error) {
        if (["session", "not_found"].includes(error.code)) fail("Код не подошёл. Проверьте его или запросите новый.");
        throw error;
      }
      if (!token) fail("Кофемания не подтвердила вход. Запросите новый код.");
      const account = accountName(await app(token).request("GET", "auth/me/"));
      const previous = await store.previous();
      await store.save({ account, token, deviceId, choice: previous?.deviceId && previous.account === account ? previous.choice || null : null });
      pending = null;
      return account;
    },
  };
}

// Завершает вход в самой Кофемании и удаляет его с компьютера. Если она не
// ответила, вход всё равно удаляется.
export async function signOut({ store, fetchImpl }) {
  const session = await store.read();
  const removed = await store.remove();
  if (!session) return { removed, ended: false };
  const ended = await createCoffeemaniaApp({ ...session, fetchImpl }).request("POST", "auth/logout/", { body: {} }).then(() => true, (error) => error.code === "session");
  return { removed, ended };
}

// Работает в браузере, на странице входа.
function client() {
  const at = (id) => document.getElementById(id);
  const phoneForm = at("phone-form");
  const codeForm = at("code-form");
  let busy = false;
  let resendAt = 0;

  async function send(body) {
    if (busy) return null;
    busy = true;
    at("error").hidden = true;
    let reply = null;
    try {
      const response = await fetch(location.href, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      reply = await response.json();
      if (reply.error) at("error").textContent = reply.error;
    } catch {
      at("error").textContent = "Программа не отвечает. Проверьте, что команда входа ещё работает в терминале.";
    }
    busy = false;
    if (reply && !reply.error) return reply;
    at("error").hidden = false;
    return null;
  }

  function countdown() {
    const left = Math.ceil((resendAt - Date.now()) / 1000);
    at("resend").disabled = left > 0;
    at("resend").textContent = left > 0 ? `Новый код через ${left} с` : "Отправить новый код";
    if (left > 0) setTimeout(countdown, 1000);
  }

  function show(form) {
    phoneForm.hidden = form !== phoneForm;
    codeForm.hidden = form !== codeForm;
    form.querySelector("input").focus();
  }

  async function requestCode() {
    const reply = await send({ phone: at("phone").value });
    if (!reply) return;
    at("sent").textContent = `Код отправлен на ${reply.phone}.`;
    at("code").value = "";
    resendAt = Date.now() + reply.resendIn * 1000;
    countdown();
    show(codeForm);
  }

  phoneForm.addEventListener("submit", (event) => { event.preventDefault(); requestCode(); });
  at("resend").addEventListener("click", requestCode);
  at("back").addEventListener("click", () => { at("error").hidden = true; show(phoneForm); });
  codeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const reply = await send({ code: at("code").value });
    if (!reply) return;
    document.querySelector("main").innerHTML = "<h1>Вход выполнен</h1><p id=\"done\"></p>";
    at("done").textContent = `Вы вошли: ${reply.account}. Закройте эту страницу и вернитесь в терминал.`;
  });
}

const loginPage = (nonce) => page("Вход в Кофеманию", `
<p>Тот же телефон, что в приложении Кофемании. Программа не сохраняет ни номер, ни код.</p>
<p class="error" id="error" role="alert" hidden></p>
<form id="phone-form">
<label for="phone">Телефон</label><input id="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 999 123-45-67" required autofocus>
<button>Получить код</button>
<p class="small">Нажимая «Получить код», вы соглашаетесь на <a href="https://coffeemania.ru/rules/agreement" target="_blank" rel="noreferrer">обработку персональных данных</a> в соответствии с <a href="https://coffeemania.ru/rules/policy" target="_blank" rel="noreferrer">политикой Кофемании</a>.</p>
</form>
<form id="code-form" hidden>
<p id="sent" role="status"></p>
<label for="code">Код из SMS</label><input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required>
<button>Войти</button>
<div class="row"><button class="quiet" id="resend" type="button">Отправить новый код</button><button class="quiet" id="back" type="button">Изменить номер</button></div>
</form>
<script nonce="${nonce}">(${client})()</script>`);

// Страница входа слушает только этот компьютер, а её адрес каждый раз новый и
// случайный: посторонний сайт не отправит через неё SMS и не подставит чужой
// вход. Возвращает { url, done }; done — имя аккаунта после входа.
export async function startLogin({ store, port = defaultLoginPort, fetchImpl, gapMs, now }) {
  const path = `/${randomBytes(12).toString("base64url")}`;
  const login = createLogin({ store, fetchImpl, gapMs, now });
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });

  const server = createServer(async (request, response) => {
    const host = request.headers.host || "";
    const reply = (status, type, text, headers = {}) => response.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", ...headers }).end(text);
    const json = (status, body, headers) => reply(status, "application/json", JSON.stringify(body), headers);
    // Чужое имя, которое указывает на этот компьютер, не подходит.
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || request.url !== path) return reply(404, "text/plain", "Такой страницы нет. Возьмите адрес из терминала.");
    if (request.method === "GET") {
      const nonce = randomBytes(16).toString("base64");
      return reply(200, "text/html", loginPage(nonce), { "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'` });
    }
    if (request.method !== "POST" || request.headers.origin !== `http://${host}`) return json(403, { error: "Вход принимается только со страницы из терминала." });
    try {
      let text = "";
      for await (const chunk of request) {
        text += chunk;
        if (text.length > maxBodyBytes) return json(413, { error: "Слишком длинный запрос." });
      }
      const body = JSON.parse(text);
      if (body?.phone !== undefined) return json(200, await login.sendCode(body.phone));
      const account = await login.signIn(body?.code);
      json(200, { account }, { Connection: "close" });
      server.close();
      return finish(account);
    } catch (error) {
      if (!(error instanceof CoffeemaniaError)) console.error("Вход:", error.message);
      return json(200, { error: error instanceof CoffeemaniaError ? error.message : "Не удалось выполнить вход. Попробуйте ещё раз." });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", (error) => reject(error.code === "EADDRINUSE" ? new Error(`Порт ${port} занят: возможно, вход уже открыт в другом окне. Другой порт задаёт переменная LOGIN_PORT.`) : error));
    server.listen(port, "127.0.0.1", resolve);
  });
  return { url: `http://127.0.0.1:${server.address().port}${path}`, done, close: () => server.close() };
}
