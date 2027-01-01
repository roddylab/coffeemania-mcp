import { coffeemaniaOrigin, CoffeemaniaError } from "./client.mjs";

// Правила Кофемании без запросов: что доступно, как читается адрес, корзина и
// заказ. Сайт считает деньги в копейках, время — московское.

export const plain = (value) => String(value ?? "").replaceAll("\u00ad", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
export const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value != null && value !== "" && !(Array.isArray(value) && !value.length)));
export const rubles = (kopecks) => (Number.isFinite(kopecks) ? Math.round(kopecks) / 100 : null);

// Фото блюд для карточки заказа: только с адресов самой Кофемании.
export const photoOrigins = ["https://imgs.coffeemania.ru", coffeemaniaOrigin];

export function photoOf(product) {
  const image = product?.images?.[0];
  for (const source of [image?.thumbnails?.[0]?.url, image?.url]) {
    if (!source) continue;
    try {
      const url = new URL(source, coffeemaniaOrigin);
      if (photoOrigins.includes(url.origin)) return url.href;
    } catch {
      // Негодный адрес фото: карточка покажет заглушку.
    }
  }
  return null;
}

const moscowOffsetMs = 3 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;
const slotMinutes = 15;
const leadMinutes = 60;
const orderDays = 3;

export function moscow(at) {
  const text = new Date(at.getTime() + moscowOffsetMs).toISOString();
  return { date: text.slice(0, 10), time: text.slice(11, 16), minutes: Number(text.slice(11, 13)) * 60 + Number(text.slice(14, 16)) };
}

const dayName = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long" });
export const momentText = (at) => `${dayName.format(at)}, ${moscow(at).time}`;

const minutesOf = (time) => {
  const [hours, minutes] = String(time || "").split(":").map(Number);
  return Number.isFinite(hours) ? hours * 60 + (Number.isFinite(minutes) ? minutes : 0) : null;
};
// Конец «00:00» означает конец суток.
const endOf = (time) => minutesOf(time) || 24 * 60;

// Время заказа «2027-01-02T13:30»: как на сайте — шаг 15 минут, не раньше чем
// через час, сегодня, завтра или послезавтра.
export function parseDeliverAt(value, now) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) ? new Date(`${text}:00+03:00`) : null;
  if (!at || Number.isNaN(at.getTime())) throw new CoffeemaniaError("Время укажите по Москве в виде 2027-01-02T13:30.");
  if (moscow(at).minutes % slotMinutes) throw new CoffeemaniaError("Кофемания принимает время с шагом 15 минут: например, 13:30 или 13:45.");
  if (at.getTime() < now.getTime() + leadMinutes * 60_000) throw new CoffeemaniaError("Ко времени можно заказать не раньше чем через час. Закажите как можно скорее или выберите время позже.");
  if (moscow(at).date > moscow(new Date(now.getTime() + (orderDays - 1) * dayMs)).date) throw new CoffeemaniaError("Ко времени можно заказать только на сегодня, завтра или послезавтра.");
  return at;
}

// Перерывы в приёме заказов (order-time-limits): сообщение, если время попадает
// в перерыв.
export function closedSlot(at, limits) {
  const { date, minutes } = moscow(at);
  const found = (limits || []).find((item) => item.date === date && minutes < endOf(item["time-end"]) && minutes + slotMinutes > minutesOf(item["time-start"]));
  return found ? plain(found.message) || "В это время Кофемания не принимает заказы." : null;
}

// Часы ресторана на день: { from, to } или null.
export function hoursOf(restaurant, type, at) {
  const day = (restaurant?.schedule?.[type] || []).find((item) => item.date === moscow(at).date);
  return day ? { from: day["time-start"], to: day["time-end"] } : null;
}

export function isOpen(restaurant, type, at) {
  const hours = hoursOf(restaurant, type, at);
  const { minutes } = moscow(at);
  return !restaurant?.["is-closed"] && Boolean(hours) && minutes >= minutesOf(hours.from) && minutes < endOf(hours.to);
}

// Почему блюдо нельзя заказать: { reason, later } или null, если можно. later —
// сейчас нельзя, но в другое время будет можно. Правила сайта: способ
// получения, стоп-лист ресторана на сегодня, часы приготовления.
export function unavailability(product, { type, restaurantId, at, now }) {
  const pickup = type === "pickup";
  const reason = (text, later = false) => ({ reason: text, later });
  if (!product["available-for-pickup"] && !product["available-for-delivery"]) return reason("подают только в ресторане");
  if (pickup && !product["available-for-pickup"]) return reason("только с доставкой");
  if (!pickup && !product["available-for-delivery"]) return reason("только навынос");
  const places = Array.isArray(product.restaurants) ? product.restaurants : null;
  const here = places?.find((item) => item.id === restaurantId);
  if (places && !here) return reason("нет в этом ресторане");
  if (here && here[pickup ? "display-in-pickup" : "available-for-delivery"] === false) return reason(pickup ? "ресторан не отдаёт его навынос" : "ресторан его не доставляет");
  const day = moscow(at);
  if (day.date === moscow(now).date && (here ?? product)["in-stop-list"]) return reason("сегодня закончилось", true);
  const schedules = product.schedules || [];
  if (!schedules.length) return null;
  const hours = schedules.find((item) => item.date === day.date);
  if (!hours || hours["is-closed"]) return reason("в этот день не готовят", true);
  if (hours.is24 || (day.minutes >= minutesOf(hours.from) && day.minutes < endOf(hours.to))) return null;
  return reason(`готовят с ${hours.from} до ${hours.to}`, true);
}

// Вариант или добавка недоступны в ресторане (правила те же, что у блюда).
export function optionUnavailable(option, { type, restaurantId, at, now }) {
  if (!Array.isArray(option?.restaurants) || !option.restaurants.length) return false;
  const here = option.restaurants.find((item) => item.id === restaurantId);
  if (!here || here[type === "pickup" ? "display-in-pickup" : "available-for-delivery"] === false) return true;
  return Boolean(here["in-stop-list"]) && moscow(at).date === moscow(now).date;
}

export function addressLine(address) {
  const house = plain(address["public-part"]) || [address.city, address.street, address.dom].map(plain).filter(Boolean).join(", ");
  return [house, address.podezd && `подъезд ${plain(address.podezd)}`, address.etaj && `этаж ${plain(address.etaj)}`, address.kvartira && `кв. или офис ${plain(address.kvartira)}`, address.domofon && `домофон ${plain(address.domofon)}`].filter(Boolean).join(", ");
}

// Цена блюда с вариантом: сайт прибавляет цену варианта к цене блюда. Так
// продаётся сок: 600 руб. за 175 мл, а заказать можно только 350 мл за 1200.
export const variantPrice = (product, variant) => (product.price || 0) + (variant?.price || 0);

// Сколько блюдо стоит на самом деле: вариант обязателен, поэтому берётся самый
// дешёвый. more — есть варианты дороже, partial — вес на сайте указан без
// платного варианта.
export function dishPrice(product, variants = product.variants || []) {
  if (!variants.length) return { price: product.price, more: false, partial: false };
  const prices = variants.map((variant) => variantPrice(product, variant));
  const price = Math.min(...prices);
  return { price, more: Math.max(...prices) > price, partial: variants.some((variant) => variant.price > 0) };
}

// Вариант и добавки словами. У сока вариант называется как само блюдо: второй раз
// его не пишем.
const optionsOf = (item, name) => [item.variant?.title, ...(item.extras || []).map((extra) => extra.title)].map(plain).filter((option) => option && option !== plain(name));

// Позиция корзины. Цена — за штуку, уже с вариантом и добавками. Вес платного
// варианта сайт не называет, поэтому вес одного блюда тут ввёл бы в заблуждение.
export function cartItem(item) {
  const price = rubles(item.price);
  return compact({
    cart_item_id: String(item.id),
    product_id: String(item.product?.id ?? ""),
    name: plain(item.product?.title),
    options: optionsOf(item, item.product?.title),
    comment: plain(item.comment),
    amount: item.variant?.price > 0 ? null : plain(item.product?.weight),
    quantity: item.amount,
    price,
    sum: price == null ? null : rubles(item.price * item.amount),
  });
}

// Совпадение по всем словам запроса: «сок апельсин» находит «Апельсиновый
// свежевыжатый сок».
const normalized = (value) => plain(value).toLowerCase().replaceAll("ё", "е");
export function matches(name, query) {
  const text = normalized(name);
  return normalized(query).split(/[\s,]+/).filter(Boolean).every((word) => text.includes(word));
}

const statuses = {
  AWAITING_PROCESSING: "заказ принят",
  AWAITING_PICKUP: "заказ принят",
  PROCESSING: "готовим",
  SHIPPED: "курьер в пути",
  DELIVERED: "доставлен",
  READY_FOR_PICKUP: "готов к выдаче",
  GIVEN_AWAY: "выдан",
  WILL_NOT_DELIVER: "отменён",
  RETURNED: "возврат",
};
const finished = new Set(["DELIVERED", "GIVEN_AWAY", "WILL_NOT_DELIVER", "RETURNED"]);
const payWindowMs = 30 * 60 * 1000;

export const orderLink = (id) => `${coffeemaniaOrigin}/profile/orders/${encodeURIComponent(id)}`;
// К оплате: итог заказа минус списанные баллы (балл — рубль).
export const payable = (order) => rubles(Math.max(0, (order["total-price"] || 0) - 100 * (order["bonus-amount"] || 0)));

// Оплачен ли заказ: 1 — да, 0 и 5 — нет; прочие состояния не толкуем.
export function paymentState(order, now) {
  const status = order["payment-status"];
  if (status === 1) return { paid: true };
  if (status !== 0 && status !== 5) return {};
  const age = now.getTime() - Date.parse(order["created-date"]);
  return { paid: false, canPay: order["payment-available"] !== false && !finished.has(order.status) && payable(order) > 0 && age < payWindowMs };
}

export function orderView(order, now) {
  const active = !finished.has(order.status);
  const due = order["estimated-delivery-time"] || order["delivery-to-time"];
  const { paid } = paymentState(order, now);
  return {
    ...compact({
      order_id: String(order.id),
      created: order["created-date"] ? momentText(new Date(order["created-date"])) : null,
      status: paid === false && active ? "не оплачен" : statuses[order.status] || plain(order.status),
      type: order["delivery-type"] === 1 ? "навынос" : "доставка",
      restaurant: plain(order.restaurant?.title),
      address: order["delivery-type"] === 1 ? plain(order.restaurant?.address) : order.address ? plain(order.address["public-part"] || order.address.title) : null,
      expected: active && due && Number.isFinite(Date.parse(due)) ? momentText(new Date(due)) : null,
      items: (order.items || []).map((item) => compact({
        product_id: item.product?.id == null ? null : String(item.product.id),
        name: plain(item["product-title"]),
        options: optionsOf(item, item["product-title"]),
        comment: plain(item.comment),
        quantity: item.amount,
      })),
      delivery_cost: rubles(order["delivery-price"]),
      points_spent: order["bonus-amount"] || null,
      paid_sum: payable(order),
      link: orderLink(order.id),
    }),
    ...(paid == null ? {} : { paid }),
  };
}
