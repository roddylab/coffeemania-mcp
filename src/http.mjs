import { createServer } from "node:http";
import { escape, page } from "./page.mjs";

// Сервер MCP в интернете: Streamable HTTP без состояния (каждый POST получает
// ответ JSON) и вход клиентов по OAuth 2.1 с PKCE. HTTPS обеспечивает
// веб-сервер перед ним, например Caddy.

const maxBodyBytes = 1024 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = (message, code = "invalid_request", status = 400) => new HttpError(status, code, message);

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw invalid("Запрос больше 1 МБ", "invalid_request", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("Ожидается JSON");
  }
}

const isLoopback = (url) => url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);

// Адрес возврата: сайт по HTTPS, этот же компьютер или схема приложения вроде
// cursor://. Схемы, которые выполняет сам браузер, не принимаются.
export function allowedRedirect(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:" || isLoopback(url)) return true;
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !/^(https?|wss?|ftp|file|data|blob|about|javascript|vbscript|view-source|intent):$/.test(url.protocol);
}

// Программы на компьютере каждый раз слушают новый порт: он не сравнивается.
function sameRedirect(registered, requested) {
  if (registered === requested) return true;
  const [a, b] = [new URL(registered), new URL(requested)];
  if (!isLoopback(a) || !isLoopback(b)) return false;
  a.port = "";
  b.port = "";
  return a.href === b.href;
}

function consentPage({ client, redirect, fields, error }) {
  const target = new URL(redirect);
  const place = target.protocol === "https:" ? target.host : isLoopback(target) ? "программу на этом компьютере" : `приложение ${target.protocol}//`;
  const hidden = Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join("");
  return page("Подключить Кофеманию", `
<p>Подключение запросил клиент «${escape(client.name)}». Он сможет менять корзину и заказывать от вашего имени.</p>
<p>После подтверждения вы вернётесь на <strong>${escape(place)}</strong>. Если вы не начинали подключение или адрес незнаком, закройте страницу.</p>
<form method="post" action="/oauth/authorize">${hidden}
<label for="code">Код доступа</label>
<input id="code" name="access_code" type="password" autocomplete="current-password" required autofocus${error ? ' aria-describedby="error" aria-invalid="true"' : ""}>
${error ? `<p class="error" id="error" role="alert" style="margin:8px 0 0">${escape(error)}</p>` : ""}
<button>Подключить</button></form>`);
}

export function parsePublicUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PUBLIC_URL: укажите адрес сервера, например https://kofe.example.com");
  }
  if (url.protocol !== "https:" && !isLoopback(url)) throw new Error("PUBLIC_URL: нужен адрес https://. Без шифрования код доступа и токены перехватят.");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("PUBLIC_URL: укажите адрес без пути, например https://kofe.example.com");
  return url.origin;
}

export function createHttpServer({ server, access, publicUrl }) {
  const resource = `${publicUrl}/mcp`;
  const metadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/mcp`;
  // Умеет ли клиент показывать карточки: он говорит об этом при подключении.
  const clients = new Map();

  function json(response, status, body, headers = {}) {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  }

  function html(response, status, text) {
    response.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(text);
  }

  async function register(request, response) {
    const body = parseJson(await readBody(request));
    const redirects = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!redirects.length || redirects.length > 10 || !redirects.every((item) => item.length <= 2000 && allowedRedirect(item))) throw invalid("Неверные redirect_uris", "invalid_redirect_uri");
    const name = String(body.client_name || "без названия").replace(/\s+/g, " ").trim().slice(0, 80);
    const id = await access.register({ name, redirects });
    json(response, 201, { client_id: id, client_name: name, redirect_uris: redirects, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  }

  // Пока клиент и адрес возврата не проверены, ошибки видит только человек:
  // на непроверенный адрес браузер не уходит.
  async function authorizationOf(params) {
    const id = params.get("client_id") || "";
    const client = await access.client(id);
    const redirect = params.get("redirect_uri") || "";
    if (!client) throw invalid("Клиент не зарегистрирован. Начните подключение заново.");
    if (!allowedRedirect(redirect) || !client.redirects.some((item) => sameRedirect(item, redirect))) throw invalid("Адрес возврата не совпадает с тем, который зарегистрировал клиент.");
    const state = params.get("state");
    const back = (values) => {
      const url = new URL(redirect);
      for (const [key, value] of Object.entries({ ...values, ...(state == null ? {} : { state }), iss: publicUrl })) url.searchParams.set(key, value);
      return url.href;
    };
    const challenge = params.get("code_challenge") || "";
    const target = params.get("resource");
    let problem = null;
    if (params.get("response_type") !== "code") problem = "unsupported_response_type";
    else if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) problem = "invalid_request";
    else if (target && target.replace(/\/$/, "") !== resource && target.replace(/\/$/, "") !== publicUrl) problem = "invalid_target";
    return { id, client, redirect, challenge, back, problem };
  }

  const authorizeFields = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource", "scope"];

  async function authorize(request, response, url) {
    const posted = request.method === "POST";
    const params = posted ? new URLSearchParams(await readBody(request)) : url.searchParams;
    let found;
    try {
      found = await authorizationOf(params);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return html(response, 400, page("Подключить не получилось", `<p>${escape(error.message)}</p>`));
    }
    const { id, client, redirect, challenge, back, problem } = found;
    if (problem) return response.writeHead(302, { Location: back({ error: problem }), "Cache-Control": "no-store" }).end();
    const show = (status, error) => html(response, status, consentPage({ client, redirect, error, fields: Object.fromEntries(authorizeFields.filter((name) => params.has(name)).map((name) => [name, params.get(name)])) }));
    if (!posted) return show(200);
    if (!await access.matchesCode((params.get("access_code") || "").trim())) return show(403, "Код не подошёл. Новый выдаёт команда npm run access на сервере.");
    return response.writeHead(302, { Location: back({ code: access.authorize({ client: id, redirect, challenge }) }), "Cache-Control": "no-store" }).end();
  }

  async function token(request, response) {
    const params = new URLSearchParams(await readBody(request));
    const client = params.get("client_id") || "";
    const type = params.get("grant_type");
    let tokens;
    if (type === "authorization_code") tokens = await access.exchange({ code: params.get("code") || "", client, redirect: params.get("redirect_uri") || "", verifier: params.get("code_verifier") || "" });
    else if (type === "refresh_token") tokens = await access.refresh({ token: params.get("refresh_token") || "", client });
    else throw invalid("Неизвестный grant_type", "unsupported_grant_type");
    if (!tokens) throw invalid("Подключите клиент заново", "invalid_grant");
    json(response, 200, tokens);
  }

  async function mcp(request, response) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization || "")?.[1];
    const connection = await access.connection(bearer);
    if (!connection) {
      return json(response, 401, { error: "invalid_token" }, { "WWW-Authenticate": `Bearer ${bearer ? 'error="invalid_token", ' : ""}resource_metadata="${metadataUrl}"` });
    }
    if (request.method !== "POST") return json(response, 405, { error: "method_not_allowed" }, { Allow: "POST" });
    let message;
    try {
      message = JSON.parse(await readBody(request));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return json(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (!clients.has(connection)) clients.set(connection, { cards: false });
    const client = clients.get(connection);
    const replies = Array.isArray(message)
      ? (await Promise.all(message.map((item) => server.handle(item, client)))).filter(Boolean)
      : await server.handle(message, client);
    if (!replies || (Array.isArray(replies) && !replies.length)) return response.writeHead(202).end();
    return json(response, 200, replies);
  }

  const resourceMetadata = { resource, authorization_servers: [publicUrl], bearer_methods_supported: ["header"], resource_name: "Кофемания" };
  const serverMetadata = {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/oauth/authorize`,
    token_endpoint: `${publicUrl}/oauth/token`,
    registration_endpoint: `${publicUrl}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  };

  async function route(request, response) {
    // Путь разбирается от своего адреса: строка вида //чужой.сайт ничего не меняет.
    if (!URL.canParse(publicUrl + request.url)) throw invalid("Неверный адрес");
    const url = new URL(publicUrl + request.url);
    const path = url.pathname;
    const open = { "Access-Control-Allow-Origin": "*" };
    if (path === "/mcp") return mcp(request, response);
    if (request.method === "GET" && /^\/\.well-known\/oauth-protected-resource(\/mcp)?$/.test(path)) return json(response, 200, resourceMetadata, open);
    if (request.method === "GET" && /^\/\.well-known\/oauth-authorization-server(\/mcp)?$/.test(path)) return json(response, 200, serverMetadata, open);
    if (request.method === "POST" && path === "/oauth/register") return register(request, response);
    if (request.method === "POST" && path === "/oauth/token") return token(request, response);
    if (["GET", "POST"].includes(request.method) && path === "/oauth/authorize") return authorize(request, response, url);
    if (request.method === "GET" && path === "/health") return json(response, 200, { ok: true });
    return json(response, 404, { error: "not_found" });
  }

  return createServer((request, response) => {
    route(request, response).catch((error) => {
      if (!(error instanceof HttpError)) console.error(`${request.method} ${request.url.split("?")[0]}:`, error);
      if (response.headersSent) return response.destroy();
      return error instanceof HttpError ? json(response, error.status, { error: error.code, error_description: error.message }) : json(response, 500, { error: "server_error" });
    });
  });
}
