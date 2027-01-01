import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { coffeemaniaOrigin, CoffeemaniaError, createCoffeemaniaClient } from "./client.mjs";
import { escape, page } from "./page.mjs";

// Вход в Кофеманию. Код по SMS сайт отправляет только после проверки, что
// входит человек, поэтому человек и входит: на самом сайте, в своём браузере.
// Программа открывает на этом же компьютере страницу, а закладка передаёт на
// неё готовый вход из вкладки сайта. Ни телефона, ни кода из SMS программа не
// видит.

export const defaultLoginPort = 4181;
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,512}$/;
const maxBodyBytes = 4096;
const bookmarkName = "Передать вход";

// «Анна, телефон на 45-67»: узнаваемо, но без полного номера.
export function accountName(profile) {
  const name = String(profile?.["first-name"] || "").trim();
  const last = String(profile?.phone || "").replace(/\D/g, "").slice(-4);
  return [name, last.length === 4 ? `телефон на ${last.slice(0, 2)}-${last.slice(2)}` : ""].filter(Boolean).join(", ") || "аккаунт Кофемании";
}

// Проверяет токен сайта и сохраняет его. Выбранное место остаётся, если аккаунт
// прежний. Возвращает имя аккаунта.
export async function saveLogin({ token, store, fetchImpl }) {
  const value = String(token || "").trim();
  if (!tokenPattern.test(value)) throw new CoffeemaniaError("Это не похоже на код входа. Войдите на coffeemania.ru и нажмите закладку ещё раз.");
  let account;
  try {
    account = accountName(await createCoffeemaniaClient({ token: value, fetchImpl }).request("GET", "me/profile"));
  } catch (error) {
    if (error.code !== "session") throw error;
    throw new CoffeemaniaError("Кофемания не узнала этот вход. Войдите на coffeemania.ru заново и нажмите закладку ещё раз.");
  }
  const previous = await store.previous();
  await store.save({ account, token: value, choice: previous?.account === account ? previous.choice || null : null });
  return account;
}

// Код закладки. Вход отправляется только вкладке, которая открыла Кофеманию, и
// только на её адрес. Если она не ответила, закладка показывает код, чтобы
// вставить его вручную.
export function bookmarklet(origin) {
  const code = `(function(){
var target=${JSON.stringify(origin)};
if(location.origin!==${JSON.stringify(coffeemaniaOrigin)}){alert("Эта закладка работает на coffeemania.ru: откройте сайт и войдите в свой аккаунт.");return}
var found=document.cookie.match(/(?:^|;\\s*)authToken=([^;]+)/);
var token=found?decodeURIComponent(found[1]):"";
if(!token||token==="undefined"||token==="null"){alert("Сначала войдите в свой аккаунт Кофемании, затем нажмите закладку ещё раз.");return}
var done=false;
function manual(){if(!done){done=true;prompt("Скопируйте код и вставьте его на странице входа:",token)}}
window.addEventListener("message",function(event){if(event.origin===target&&event.data&&event.data.type==="coffeemania-auth-received"){done=true}});
if(window.opener&&!window.opener.closed){window.opener.postMessage({type:"coffeemania-auth",token:token},target);setTimeout(manual,2000)}else{manual()}
})()`;
  return `javascript:${encodeURIComponent(code.replaceAll("\n", ""))}`;
}

// Работает в браузере, на странице входа.
function client(shop) {
  const state = document.getElementById("state");
  const error = document.getElementById("error");
  let busy = false;
  async function connect(token) {
    if (busy) return;
    busy = true;
    error.hidden = true;
    state.textContent = "Проверяю вход…";
    try {
      const response = await fetch(location.href, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      const reply = await response.json();
      if (reply.account) {
        document.querySelector("main").innerHTML = "<h1>Вход выполнен</h1><p id=\"done\"></p>";
        document.getElementById("done").textContent = `Вы вошли: ${reply.account}. Закройте эту страницу и вернитесь в терминал.`;
        return;
      }
      error.textContent = reply.error;
    } catch {
      error.textContent = "Программа не отвечает. Проверьте, что команда входа ещё работает в терминале.";
    }
    error.hidden = false;
    state.textContent = "Жду вход с сайта Кофемании…";
    busy = false;
  }
  document.getElementById("bookmark").addEventListener("click", (event) => event.preventDefault());
  // Закладка отвечает вкладке, которая открыла сайт: поэтому без noopener.
  document.getElementById("shop").addEventListener("click", () => window.open(`${shop}/cabinet/login?redirect-url=%2Fprofile`, "coffeemania-login"));
  document.querySelector("form").addEventListener("submit", (event) => {
    event.preventDefault();
    connect(document.getElementById("code").value);
  });
  window.addEventListener("message", (event) => {
    if (event.origin !== shop || event.data?.type !== "coffeemania-auth" || typeof event.data.token !== "string") return;
    event.source?.postMessage({ type: "coffeemania-auth-received" }, event.origin);
    connect(event.data.token);
  });
}

const loginPage = (origin, nonce) => page("Вход в Кофеманию", `
<p>Вы входите на сайте Кофемании сами. Телефон и код из SMS программа не видит.</p>
<ol>
<li><p>Перетащите кнопку на панель закладок. Если панели не видно, нажмите Cmd+Shift+B, в Windows Ctrl+Shift+B.</p><a class="chip" id="bookmark" href="${escape(bookmarklet(origin))}">${bookmarkName}</a></li>
<li><p>Откройте сайт этой кнопкой и войдите в свой аккаунт.</p><button class="chip" id="shop" type="button">Открыть coffeemania.ru</button></li>
<li><p>На открывшемся сайте нажмите закладку «${bookmarkName}» и вернитесь сюда.</p></li>
</ol>
<p class="error" id="error" role="alert" hidden></p>
<p id="state" role="status">Жду вход с сайта Кофемании…</p>
<details><summary>Закладка показала код</summary><form>
<label for="code">Код входа</label><input id="code" type="password" autocomplete="off" autocapitalize="none" required>
<button>Войти</button></form></details>
<script nonce="${nonce}">(${client})(${JSON.stringify(coffeemaniaOrigin)})</script>`);

// Страница входа слушает только этот компьютер, а её адрес каждый раз новый и
// случайный: посторонний сайт не подставит сюда чужой вход. Возвращает { url,
// done }; done — имя аккаунта после входа.
export async function startLogin({ store, port = defaultLoginPort, fetchImpl }) {
  const path = `/${randomBytes(12).toString("base64url")}`;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });

  const server = createServer(async (request, response) => {
    const host = request.headers.host || "";
    const origin = `http://${host}`;
    const reply = (status, type, text, headers = {}) => response.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", ...headers }).end(text);
    const json = (status, body, after) => reply(status, "application/json", JSON.stringify(body), { Connection: "close" }) && after?.();
    // Чужое имя, которое указывает на этот компьютер, не подходит.
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || request.url !== path) return reply(404, "text/plain", "Такой страницы нет. Возьмите адрес из терминала.");
    if (request.method === "GET") {
      const nonce = randomBytes(16).toString("base64");
      return reply(200, "text/html", loginPage(origin, nonce), { "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'` });
    }
    if (request.method !== "POST" || request.headers.origin !== origin) return json(403, { error: "Вход принимается только со страницы из терминала." });
    try {
      let text = "";
      for await (const chunk of request) {
        text += chunk;
        if (text.length > maxBodyBytes) return json(413, { error: "Слишком длинный код." });
      }
      const account = await saveLogin({ token: JSON.parse(text).token, store, fetchImpl });
      return json(200, { account }, () => {
        server.close();
        finish(account);
      });
    } catch (error) {
      if (!(error instanceof CoffeemaniaError)) console.error("Вход:", error.message);
      return json(200, { error: error instanceof CoffeemaniaError ? error.message : "Не удалось сохранить вход. Попробуйте ещё раз." });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", (error) => reject(error.code === "EADDRINUSE" ? new Error(`Порт ${port} занят: возможно, вход уже открыт в другом окне. Другой порт задаёт переменная LOGIN_PORT.`) : error));
    server.listen(port, "127.0.0.1", resolve);
  });
  return { url: `http://127.0.0.1:${server.address().port}${path}`, done, close: () => server.close() };
}
