import { coffeemaniaOrigin, CoffeemaniaError } from "./client.mjs";

// Правила Кофемании без запросов: что доступно, как читается адрес, корзина и
// заказ. Деньги везде в копейках, баллы — в рублях, время — московское. Блюдо и
// ресторан узнаются по общим номерам: sku и inner-id сайта — это sku и pk
// приложения.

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

export function moscow(at) {
  const text = new Date(at.getTime() + moscowOffsetMs).toISOString();
  return { date: text.slice(0, 10), time: text.slice(11, 16), minutes: Number(text.slice(11, 13)) * 60 + Number(text.slice(14, 16)) };
}

// Время приложения «2027-01-01T20:19:31.092300» — московское, без пояса.
export function appTime(value) {
  const at = new Date(`${String(value || "").slice(0, 19)}+03:00`);
  return Number.isNaN(at.getTime()) ? null : at;
}

const dayName = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long" });
export const momentText = (at) => `${dayName.format(at)}, ${moscow(at).time}`;

const minutesOf = (time) => {
  const [hours, minutes] = String(time || "").split(":").map(Number);
  return Number.isFinite(hours) ? hours * 60 + (Number.isFinite(minutes) ? minutes : 0) : null;
};
// Конец «00:00» означает конец суток.
const endOf = (time) => minutesOf(time) || 24 * 60;

// Время заказа «2027-01-02T13:30» из тех, что сейчас предлагает Кофемания:
// slots — { delivery | takeaway: [{ date, intervals: [{ actual_data }] }] }.
export function parseDeliverAt(value, days) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) ? new Date(`${text}:00+03:00`) : null;
  if (!at || Number.isNaN(at.getTime())) throw new CoffeemaniaError("Время укажите по Москве в виде 2027-01-02T13:30.");
  const open = (days || []).flatMap((day) => (day.intervals || []).map((slot) => `${day.date}T${slot.actual_data}`));
  if (open.includes(text)) return at;
  if (!open.length) throw new CoffeemaniaError("Ко времени Кофемания сейчас заказы не принимает. Закажите как можно скорее.");
  const near = open.filter((slot) => slot > text)[0] || open.at(-1);
  throw new CoffeemaniaError(`На это время Кофемания заказ не примет. Ближайшее подходящее: ${momentText(new Date(`${near}:00+03:00`))} (deliver_at ${near}), шаг — 15 минут.`);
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

// «Россия г Москва ул Лесная д 9» — как в приложении, но без страны.
export function addressLine(address) {
  const house = plain(address.address_as_string).replace(/^Россия\s+(г\s+)?/, "") || plain(address.name);
  return [house, address.porch && `подъезд ${plain(address.porch)}`, address.floor && `этаж ${plain(address.floor)}`, address.flat && `кв. или офис ${plain(address.flat)}`, address.intercom && `домофон ${plain(address.intercom)}`].filter(Boolean).join(", ");
}

// Цена блюда с вариантом: к цене блюда прибавляется цена варианта. Так
// продаётся сок: 600 руб. за 175 мл, а заказать можно только 350 мл за 1200.
export const variantPrice = (product, variant) => (product.price || 0) + (variant?.price || 0);

// Сколько блюдо стоит на самом деле: вариант обязателен, поэтому берётся самый
// дешёвый. more — есть варианты дороже, partial — вес указан без платного
// варианта.
export function dishPrice(product, variants = product.variants || []) {
  if (!variants.length) return { price: product.price, more: false, partial: false };
  const prices = variants.map((variant) => variantPrice(product, variant));
  const price = Math.min(...prices);
  return { price, more: Math.max(...prices) > price, partial: variants.some((variant) => variant.price > 0) };
}

const optionsOf = (dish) => [...(dish?.switching_options || []), ...(dish?.additional_options || [])];

// Варианты и добавки позиции: у части из них имя есть только в самом блюде.
export function modifiersOf(item) {
  const known = optionsOf(item.dish);
  const variants = new Set((item.dish?.switching_options || []).map((option) => String(option.sku)));
  return (item.modifiers || []).map((modifier) => ({
    sku: String(modifier.sku),
    name: plain(modifier.dish?.name || known.find((option) => String(option.sku) === String(modifier.sku))?.name),
    price: modifier.amount || 0,
    count: modifier.count || 1,
    variant: variants.has(String(modifier.sku)),
  }));
}

// Вариант и добавки словами. У сока вариант называется как само блюдо: второй раз
// его не пишем.
const optionNames = (item) => modifiersOf(item).map((modifier) => modifier.name).filter((name) => name && name !== plain(item.dish?.name));

// Цена за штуку, уже с вариантом и добавками.
export const unitPrice = (item) => (item.amount || 0) + modifiersOf(item).reduce((sum, modifier) => sum + modifier.price * modifier.count, 0);

// Позиция корзины. Вес платного варианта Кофемания не называет, поэтому вес
// одного блюда тут ввёл бы в заблуждение.
export function cartItem(item) {
  const modifiers = modifiersOf(item);
  const price = unitPrice(item);
  return compact({
    cart_item_id: String(item.id),
    product_id: String(item.sku),
    name: plain(item.dish?.name),
    options: optionNames(item),
    comment: plain(item.comment),
    amount: modifiers.some((modifier) => modifier.variant && modifier.price > 0) ? null : plain(item.dish?.weight_str),
    quantity: item.count,
    price: rubles(price),
    sum: rubles(price * item.count),
  });
}

// Совпадение по всем словам запроса: «сок апельсин» находит «Апельсиновый
// свежевыжатый сок».
const normalized = (value) => plain(value).toLowerCase().replaceAll("ё", "е");
export function matches(name, query) {
  const text = normalized(name);
  return normalized(query).split(/[\s,]+/).filter(Boolean).every((word) => text.includes(word));
}

// Состояния сверены с сайтом на настоящих заказах; прочие не толкуем.
const statuses = { 1: "готовим", 2: "курьер в пути", 3: "доставлен", 4: "отменён", 8: "выдан" };
const finished = new Set([3, 4, 8]);

// Заказ приложения виден и на сайте, под тем же номером.
export const orderLink = (number) => `${coffeemaniaOrigin}/profile/orders/${encodeURIComponent(number)}`;
export const pointsSpent = (order) => (order.loyalty_payment ? order.loyalty_payment.payed || 0 : 0) / 100;
// К оплате: блюда, доставка и приборы минус баллы (балл — рубль).
export const payable = (order) => rubles(Math.max(0, (order.amount_with_discount || 0) - 100 * pointsSpent(order)));

// restaurant — название ресторана заказа, если оно известно.
export function orderView(order, now, restaurant = "") {
  const active = !finished.has(order.fulfillment_status);
  const info = order.delivery_info || {};
  const pickup = Boolean(info.method?.isPickup);
  const due = appTime(info.deliveryDate);
  const deadline = appTime(order.payment_deadline);
  const canPay = !order.is_paid && active && deadline && deadline > now;
  return {
    ...compact({
      order_id: String(order.pk),
      number: String(order.order_number),
      created: appTime(order.created) ? momentText(appTime(order.created)) : null,
      status: active && !order.is_paid ? "не оплачен" : statuses[order.fulfillment_status] || "в работе",
      type: pickup ? "навынос" : "доставка",
      restaurant: plain(restaurant),
      // «…, Подъезд: -, Квартира: 24»: незаполненное не показываем. У нового
      // заказа дом и квартира приходят отдельно.
      address: pickup ? null : plain([info.publicPartOfAddress || info.address, info.publicPartOfAddress ? info.privatePartOfAddress : null].filter(Boolean).join(", ")).replace(/^Россия\s+(г\s+)?/, "").replace(/,\s*[^,:]+:\s*-(?=,|$)/g, ""),
      expected: active && order.is_paid && due ? momentText(due) : null,
      courier: active ? plain(order.courier_info?.name) : null,
      items: (order.items || []).map((item) => {
        const modifiers = modifiersOf(item);
        return compact({
          product_id: String(item.sku),
          name: plain(item.dish?.name),
          options: optionNames(item),
          variant_id: modifiers.find((modifier) => modifier.variant)?.sku,
          extra_ids: modifiers.filter((modifier) => !modifier.variant).map((modifier) => modifier.sku),
          comment: plain(item.comment),
          quantity: item.count,
        });
      }),
      delivery_cost: rubles(order.delivery_price),
      cutlery_cost: rubles(order.cutlery_amount) || null,
      points_spent: pointsSpent(order) || null,
      paid_sum: payable(order),
      pay_until: canPay ? momentText(deadline) : null,
      link: orderLink(order.order_number),
    }),
    paid: Boolean(order.is_paid),
  };
}
