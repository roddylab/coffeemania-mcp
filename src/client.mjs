import { loginHint } from "./paths.mjs";

// Запросы к сайту Кофемании. API неофициальный: пути и формы ответов сняты с
// coffeemania.ru в январе 2027 года. Вход пользователя (Authorization без слова
// Bearer) уходит только на этот адрес, перенаправления не выполняются.

// Клиент называет себя программой, а не браузером. Если сайт попросит
// подтвердить, что запросы отправляет не робот, инструмент скажет об этом.
const clientUserAgent = "Mozilla/5.0 (compatible; personal-assistant/1.0)";
const requestTimeoutMs = 20_000;

export const coffeemaniaOrigin = "https://coffeemania.ru";
const requestGapMs = 250;
const maxPaymentHops = 4;

// Ошибка с понятным пользователю текстом. code: session (нет входа), captcha,
// address (не выбрано, куда), not_found, rejected, unavailable.
export class CoffeemaniaError extends Error {
  constructor(message, code = "rejected") {
    super(message);
    this.code = code;
  }
}

// Причина отказа словами сайта: { errors: [{ title, detail }] } или
// { violations: [{ message }] }; у 401 errors — один объект.
function refusalText(payload) {
  const list = [payload?.errors, payload?.violations].flat().filter(Boolean);
  return [...new Set(list.map((item) => String(item.detail || item.message || item.title || "").trim()).filter(Boolean))].join("; ").slice(0, 300);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// token пуст — открытые данные: рестораны, меню, блюда.
export function createCoffeemaniaClient({ token = "", fetchImpl = globalThis.fetch, gapMs = requestGapMs }) {
  let queue = Promise.resolve();

  async function open(url, init) {
    try {
      return await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(requestTimeoutMs) });
    } catch {
      throw new CoffeemaniaError("Кофемания не ответила. Попробуйте ещё раз.", "unavailable");
    }
  }

  async function send(method, path, { body, query, patch = false } = {}) {
    const url = new URL(`/api/v1/${path}`, coffeemaniaOrigin);
    for (const [key, value] of Object.entries(query || {})) if (value != null) url.searchParams.set(key, String(value));
    const response = await open(url.href, {
      method,
      headers: {
        "User-Agent": clientUserAgent,
        Accept: "application/json",
        ...(token ? { Authorization: token } : {}),
        ...(body === undefined ? {} : { "Content-Type": patch ? "application/merge-patch+json" : "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = null;
    }
    if (/showcaptcha/i.test(response.headers.get("location") || "") || payload?.type === "captcha") {
      throw new CoffeemaniaError("Сайт Кофемании просит подтвердить, что запросы отправляет не робот. Не повторяйте запрос подряд: продолжите в приложении или попробуйте позже.", "captcha");
    }
    if (response.status === 401) throw new CoffeemaniaError(`Кофемания завершила вход. ${loginHint}`, "session");
    if (response.status === 404) throw new CoffeemaniaError("В Кофемании этого нет: проверьте номер блюда, ресторана или заказа.", "not_found");
    if (response.status >= 500 || response.status === 429) throw new CoffeemaniaError("Кофемания временно недоступна. Попробуйте чуть позже.", "unavailable");
    if (!response.ok || payload === null) {
      const reason = refusalText(payload);
      // status нужен заказу: нечитаемый ответ 200 ещё не значит, что его нет.
      throw Object.assign(new CoffeemaniaError(reason ? `Кофемания отказала: ${reason}` : `Кофемания ответила ошибкой ${response.status}.`), { status: response.status });
    }
    return payload?.data ?? payload;
  }

  // Запросы идут по очереди: корзина одна.
  function queued(action) {
    const result = queue.then(action);
    queue = result.catch(() => {}).then(() => wait(gapMs));
    return result;
  }

  // Открывает оплату заказа так же, как сайт: адресом /pay/index. ЭТО МОЖЕТ
  // СРАЗУ СПИСАТЬ ДЕНЬГИ, если сайт знает карту, поэтому вызывается один раз и
  // только после подтверждения заказа пользователем, никогда ради статуса. Вход
  // пользователя стоит в самом адресе, поэтому сервер проходит перенаправления
  // сайта сам и возвращает только адрес банка; null — сайт обошёлся без банка
  // или адрес негодный, тогда ответ даёт состояние заказа.
  async function startPayment(orderId) {
    let url = new URL(`/pay/index?${new URLSearchParams({ orderId: String(orderId), token })}`, coffeemaniaOrigin);
    for (let hop = 0; hop < maxPaymentHops; hop += 1) {
      const response = await open(url.href, { method: "GET", headers: { "User-Agent": clientUserAgent, Accept: "text/html" } });
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) return null;
      url = new URL(location, url);
      if (url.origin !== coffeemaniaOrigin) return url.protocol === "https:" && !/showcaptcha/i.test(url.href) && !url.href.includes(token) ? url.href : null;
    }
    return null;
  }

  return {
    request: (method, path, options) => queued(() => send(method, path, options)),
    startPayment: (orderId) => queued(() => startPayment(orderId)).catch(() => null),
  };
}
