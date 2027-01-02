import { randomUUID } from "node:crypto";
import { loginHint } from "./paths.mjs";

// Запросы к Кофемании. Оба API неофициальные, формы сняты в январе 2027 года:
// - сайт coffeemania.ru, только открытые данные: рестораны, меню, часы;
// - сервер приложения back01.coffeemania.in: вход по SMS, адреса, корзина,
//   заказы и привязанные карты. Корзина, заказы и карты приложения на сайте не
//   видны, поэтому всё личное идет только сюда.
// Вход пользователя уходит только на сервер приложения, перенаправления не
// выполняются.

// Сайту клиент называет себя программой, а серверу приложения — приложением: под
// другим именем тот отвечает ошибкой на меню и на создание заказа. Если Кофемания
// попросит подтвердить, что запросы отправляет не робот, инструмент скажет об
// этом.
const clientUserAgent = "Mozilla/5.0 (compatible; personal-assistant/1.0)";
const appUserAgent = "Coffeemania/7.18.3584 CFNetwork/3896.200.61 Darwin/27.2.0";
const requestTimeoutMs = 20_000;

export const coffeemaniaOrigin = "https://coffeemania.ru";
export const coffeemaniaAppOrigin = "https://back01.coffeemania.in";
const requestGapMs = 250;

// Ошибка с понятным пользователю текстом. code: session (нет входа), captcha,
// address (не выбрано, куда), not_found, rejected, unavailable. status — код
// ответа; его нет, если ответа не было.
export class CoffeemaniaError extends Error {
  constructor(message, code = "rejected") {
    super(message);
    this.code = code;
  }
}

// Причина отказа словами сервера. Сайт отвечает { errors: [{ title, detail }] },
// приложение — { detail } или { поле: ["причина"] }.
const wordless = new Set(["code", "status", "type", "id", "href"]);
const generic = new Set(["", "detail", "message", "title", "errors", "error", "violations", "non_field_errors", "description"]);

function reasons(value, field = "", depth = 0) {
  if (typeof value === "string") return value.trim() ? [generic.has(field) ? value.trim() : `${field}: ${value.trim()}`] : [];
  if (!value || typeof value !== "object" || depth > 4) return [];
  if (Array.isArray(value)) return value.flatMap((item) => reasons(item, field, depth + 1));
  return Object.entries(value).flatMap(([key, item]) => (wordless.has(key) ? [] : reasons(item, generic.has(key) ? field : key, depth + 1)));
}

const refusalText = (payload) => [...new Set(reasons(payload))].join("; ").slice(0, 300);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createClient({ base, headers = {}, fetchImpl = globalThis.fetch, gapMs = requestGapMs }) {
  let queue = Promise.resolve();

  async function send(method, path, { body, query, headers: extra = {} } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query || {})) if (value != null) url.searchParams.set(key, String(value));
    let response;
    try {
      response = await fetchImpl(url.href, {
        method,
        headers: { "User-Agent": clientUserAgent, Accept: "application/json", ...headers, ...extra, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      throw new CoffeemaniaError("Кофемания не ответила. Попробуйте ещё раз.", "unavailable");
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = null;
    }
    if (/captcha/i.test(response.headers.get("location") || "") || payload?.type === "captcha") {
      throw new CoffeemaniaError("Кофемания просит подтвердить, что запросы отправляет не робот. Не повторяйте запрос подряд: продолжите в приложении или попробуйте позже.", "captcha");
    }
    if (response.status === 401) throw new CoffeemaniaError(`Кофемания завершила вход. ${loginHint}`, "session");
    if (response.status === 404) throw new CoffeemaniaError("В Кофемании этого нет: проверьте номер блюда, ресторана или заказа.", "not_found");
    if (response.status >= 500 || response.status === 429) throw Object.assign(new CoffeemaniaError(`Кофемания временно недоступна (ошибка ${response.status}). Попробуйте чуть позже.`, "unavailable"), { status: response.status });
    if (!response.ok || payload === null) {
      const reason = refusalText(payload);
      // status нужен заказу: нечитаемый ответ 200 ещё не значит, что его нет.
      throw Object.assign(new CoffeemaniaError(reason ? `Кофемания отказала: ${reason}` : `Кофемания ответила ошибкой ${response.status}.`), { status: response.status });
    }
    return { payload, headers: response.headers };
  }

  // Запросы идут по очереди: корзина одна.
  return function queued(...args) {
    const result = queue.then(() => send(...args));
    queue = result.catch(() => {}).then(() => wait(gapMs));
    return result;
  };
}

// Открытые данные сайта, вход не нужен.
export function createCoffeemaniaSite({ fetchImpl, gapMs } = {}) {
  const send = createClient({ base: `${coffeemaniaOrigin}/api/v1/`, fetchImpl, gapMs });
  return { request: async (...args) => { const { payload } = await send(...args); return payload?.data ?? payload; } };
}

// Сервер приложения. token пуст до входа; deviceId — номер этой программы для
// Кофемании, он выдаётся при входе и дальше не меняется.
export function createCoffeemaniaApp({ token = "", deviceId, fetchImpl, gapMs }) {
  const send = createClient({
    base: `${coffeemaniaAppOrigin}/api/v5/`,
    headers: { "User-Agent": appUserAgent, "x-device-id": deviceId, "Accept-Language": "ru", ...(token ? { Authorization: `Token ${token}` } : {}) },
    fetchImpl,
    gapMs,
  });
  const request = async (method, path, options = {}) => (await send(method, path, { ...options, headers: { "x-request-id": randomUUID(), ...options.headers } })).payload;
  return { send, request };
}
