import { createCoffeemaniaClient, CoffeemaniaError } from "./client.mjs";
import { createOrders } from "./order.mjs";
import { loginHint } from "./paths.mjs";
import { addressLine, cartItem, compact, dishPrice, hoursOf, isOpen, matches, moscow, optionUnavailable, orderView, paymentState, plain, rubles, unavailability, variantPrice } from "./rules.mjs";

// Кофемания для инструментов: куда везти или откуда забрать, рестораны, меню,
// корзина, заказы. Меню и рестораны сайт отдаёт без входа, они недолго
// помнятся.

const minuteMs = 60_000;
const maxCartLines = 30;
const maxQuantity = 50;
const maxCommentLength = 200;

// Номер попадает в адрес запроса: только цифры.
function idOf(value, hint) {
  const id = String(value ?? "").trim();
  if (!/^\d{1,15}$/.test(id)) throw new CoffeemaniaError(`Номер — только цифры: возьмите ${hint}.`, "not_found");
  return id;
}

// Память открытых данных: одновременные запросы ждут один ответ, сбой не
// запоминается.
function createCache(now) {
  const entries = new Map();
  return function remember(key, ttlMs, load) {
    const at = now().getTime();
    for (const [name, entry] of entries) if (entry.until <= at) entries.delete(name);
    const known = entries.get(key);
    if (known) return known.value;
    const value = load();
    entries.set(key, { value, until: at + ttlMs });
    value.catch(() => entries.get(key)?.value === value && entries.delete(key));
    return value;
  };
}

// store — вход на диске (src/session-store.mjs).
export function createCoffeemania({ store, maxOrderRub, fetchImpl, gapMs, pollDelayMs, now = () => new Date() }) {
  let current = null;
  const remember = createCache(now);
  const open = createCoffeemaniaClient({ fetchImpl, gapMs });

  const restaurants = () => remember("restaurants", 10 * minuteMs, () => open.request("GET", "restaurants"));
  const menuOf = (id) => remember(`menu:${id}`, 3 * minuteMs, async () => {
    const data = await open.request("GET", `restaurants/${id}/storefront`);
    return Array.isArray(data) ? data : data?.categories || [];
  });
  const productOf = async (value) => {
    const id = idOf(value, "product_id из get_menu");
    return remember(`product:${id}`, 3 * minuteMs, () => open.request("GET", `products/${id}`));
  };
  const timeLimits = (type) => remember(`limits:${type}`, minuteMs, () => {
    const from = now();
    return open.request("GET", "order-time-limits", {
      query: { "filter[date-from]": from.toISOString(), "filter[date-to]": new Date(from.getTime() + 3 * 24 * 60 * minuteMs).toISOString(), "filter[cart-type]": "default", "filter[delivery-type]": type },
    });
  });

  // Рестораны, которые везут на этот адрес, в порядке сайта: первый и везёт.
  async function deliveringRestaurant(address) {
    const query = { lat: address.lat, lng: address.lng };
    const offers = await remember(`point:${query.lat},${query.lng}`, 2 * minuteMs, () => open.request("GET", "channels/delivery-costs-for-point", { query }));
    const list = await restaurants();
    for (const offer of Array.isArray(offers) ? offers : []) {
      const found = list.find((item) => item["inner-id"] === offer["department-number"] && item["available-for-delivery"] && !item["is-closed"]);
      if (found) return found;
    }
    throw new CoffeemaniaError("На этот адрес Кофемания сейчас не доставляет. Выберите другой адрес или закажите навынос из ресторана (list_restaurants).");
  }

  async function clientOf() {
    const session = await store.read();
    if (!session) {
      current = null;
      throw new CoffeemaniaError(`Вход в Кофеманию не выполнен. ${loginHint}`, "session");
    }
    // Файл могли сменить новым входом, возможно другим аккаунтом: прежний
    // клиент для него не годится.
    if (current?.token !== session.token) current = { token: session.token, client: createCoffeemaniaClient({ token: session.token, fetchImpl, gapMs }) };
    return { client: current.client, session };
  }

  // Отказ «нет входа» проверяется отдельным запросом: вход удаляется, только
  // если Кофемания действительно его завершила.
  async function call(method, path, options) {
    const { client } = await clientOf();
    try {
      return await client.request(method, path, options);
    } catch (error) {
      if (error.code !== "session") throw error;
      const alive = await client.request("GET", "me/profile").then(() => true, (problem) => problem.code !== "session");
      if (alive) throw new CoffeemaniaError("Кофемания не разрешила это действие. Попробуйте ещё раз.");
      current = null;
      await store.end();
      throw error;
    }
  }

  const addresses = async () => (await call("GET", "me/addresses")).filter((item) => Number.isFinite(item?.lat) && Number.isFinite(item?.lng));

  // Последние использованные — первыми. Дата в самом адресе у новых заказов
  // не обновляется, поэтому сначала смотрим
  // последние заказы; остальные адреса — новые раньше старых.
  async function recentAddresses() {
    const list = await addresses();
    const orders = await call("GET", "me/orders", { query: { limit: 20, offset: 1 } }).catch((error) => {
      if (error.code === "session") throw error;
      return [];
    });
    const used = new Map();
    for (const order of Array.isArray(orders) ? orders : []) {
      const id = order.address?.id;
      const at = order["created-date"] || "";
      if (id != null && order["delivery-type"] !== 1 && at > (used.get(id) || "")) used.set(id, at);
    }
    const last = (item) => [used.get(item.id), item["last-order-date"]].filter(Boolean).map((value) => new Date(value)).sort((a, b) => b - a)[0] || null;
    return list.map((item) => ({ item, last: last(item) })).sort((a, b) => (b.last || 0) - (a.last || 0) || b.item.id - a.item.id);
  }

  async function savedAddress(id) {
    const found = (await addresses()).find((item) => String(item.id) === String(id));
    if (!found) throw new CoffeemaniaError("Такого адреса в аккаунте нет: возьмите address_id из list_addresses.", "address");
    return found;
  }

  async function pickupRestaurant(id) {
    const found = (await restaurants()).find((item) => String(item.id) === String(id));
    if (!found || found["is-closed"] || !found["display-in-pickup"]) throw new CoffeemaniaError("Этот ресторан сейчас не отдаёт заказы навынос: выберите другой в list_restaurants.", "address");
    return found;
  }

  // Куда везти или откуда забрать: { type, restaurant, address }.
  async function resolve(choice) {
    if (choice?.type === "pickup") return { type: "pickup", restaurant: await pickupRestaurant(choice.restaurantId), address: null };
    if (choice?.type !== "delivery") throw new CoffeemaniaError("Сначала выберите, куда везти или откуда забрать: list_addresses или list_restaurants, затем set_delivery.", "address");
    const address = await savedAddress(choice.addressId);
    return { type: "delivery", restaurant: await deliveringRestaurant(address), address };
  }

  const place = async () => resolve((await clientOf()).session.choice);

  function placeView({ type, restaurant, address }) {
    return compact({
      type,
      restaurant: plain(restaurant.title),
      address: type === "pickup" ? plain(restaurant.address) : addressLine(address),
      courier_comment: address ? plain(address.comment) : null,
    });
  }

  async function rawCart() {
    const items = (await call("GET", "me/cart"))?.items || [];
    return { items: items.filter((item) => item.type === "default"), preorders: items.filter((item) => item.type !== "default").length };
  }

  // Расчёт сайта перед оформлением: заказа не создаёт. Ресторан доставки
  // Кофемания может заменить: тогда расчёт повторяется уже для него.
  async function quote({ items, target, points = 0, at = null }) {
    let { restaurant } = target;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const data = await call("POST", "me/checkout", {
        body: {
          "cart-items": items.map((item) => item.id), restaurant: restaurant.id, lat: target.address?.lat || 0, lng: target.address?.lng || 0,
          "bonus-charge": points, "delivery-type": target.type === "pickup" ? 1 : 0, promocode: null, date: (at || now()).toISOString(),
        },
      });
      const other = target.type === "delivery" ? data?.delivery?.restaurant?.id : null;
      if (other && other !== restaurant.id) {
        restaurant = (await restaurants()).find((item) => item.id === other);
        if (!restaurant) break;
        continue;
      }
      const cost = target.type === "pickup" ? 0 : data?.delivery?.["cost-set-by-dispatcher"] ? null : rubles(data?.delivery?.cost);
      const itemsSum = rubles(items.reduce((sum, item) => sum + item.price * item.amount, 0));
      const discount = rubles(data?.discount) || 0;
      const accepted = data?.["receipt-items"];
      return {
        restaurant,
        deliveryCost: cost,
        itemsSum,
        discount,
        // Приборы в расчёте сайта — в рублях, остальное в копейках.
        cutleryCost: Number(data?.["cutlery-price"]) || 0,
        minSum: rubles(data?.["min-order-sum"]) || 0,
        minutes: Number(data?.["forecast-time"]?.minutes) || null,
        loyalty: !data?.["has-loyalty-error"],
        maxPoints: Math.floor(Number(data?.["bonus-info"]?.["max-bonus-charge"]) || 0),
        earnedPoints: Math.floor(Number(data?.["bonus-info"]?.["bonus-accumulation"]) || 0),
        // Позиции, которые сайт не взял в расчёт.
        left: Array.isArray(accepted) ? items.filter((item) => !accepted.some((entry) => String(entry).endsWith(`/${item.id}`))).map((item) => plain(item.product?.title)) : [],
      };
    }
    throw new CoffeemaniaError("Кофемания не назвала ресторан для этого адреса. Попробуйте ещё раз.", "unavailable");
  }

  // Что в корзине нельзя заказать на это время.
  function problemsOf(items, { type, restaurant }, at) {
    const when = { type, restaurantId: restaurant.id, at: at || now(), now: now() };
    return items.flatMap((item) => {
      const name = plain(item.product?.title);
      const found = unavailability(item.product || {}, when);
      if (found) return [`${name}: ${found.reason}`];
      return [item.variant, ...(item.extras || [])].filter((option) => option && optionUnavailable(option, when)).map((option) => `${name}: сейчас нет «${plain(option.title)}»`);
    });
  }

  async function cartView() {
    const { items, preorders } = await rawCart();
    const { session } = await clientOf();
    const view = { items: items.map(cartItem) };
    if (preorders) view.note = `Ещё позиций предзаказа: ${preorders}. Предзаказ оформляется только на сайте или в приложении.`;
    if (!items.length || !session.choice) return view;
    const target = await place();
    const found = await quote({ items, target });
    const problems = [...problemsOf(items, { ...target, restaurant: found.restaurant }, null), ...found.left.map((name) => `${name}: Кофемания не включила в расчёт`)];
    return {
      ...view,
      ...placeView({ ...target, restaurant: found.restaurant }),
      ...compact({
        items_sum: found.itemsSum,
        discount: found.discount || null,
        delivery_cost: found.deliveryCost,
        delivery_minutes: found.minutes,
        min_order_sum: found.minSum > found.itemsSum ? found.minSum : null,
        points_can_spend: found.loyalty ? found.maxPoints || null : null,
        problems: [...new Set(problems)],
      }),
    };
  }

  function dishView(product, when, category) {
    const problem = unavailability(product, when);
    const { price, more, partial } = dishPrice(product);
    const weight = plain(product.weight);
    return compact({
      product_id: String(product.id),
      name: plain(product.title),
      price: rubles(price),
      price_from: more || null,
      weight: weight && partial ? `${weight} без учёта варианта` : weight,
      category: plain(category),
      choose_variant: (product.variants || []).length > 1 ? true : null,
      unavailable: problem?.reason,
    });
  }

  const nowIn = ({ type, restaurant }) => ({ type, restaurantId: restaurant.id, at: now(), now: now() });

  // Одна позиция для корзины: проверяется до отправки, чтобы ответ назвал,
  // чего не хватает, и корзина не менялась наполовину.
  async function lineOf(line, target) {
    const quantity = line.quantity ?? 1;
    if (quantity < 1 || quantity > maxQuantity) throw new CoffeemaniaError(`Количество — от 1 до ${maxQuantity}.`);
    const product = await productOf(line.product_id);
    const name = plain(product.title);
    const when = nowIn(target);
    const problem = unavailability(product, when);
    if (problem && !problem.later) throw new CoffeemaniaError(`«${name}»: ${problem.reason}.`);
    const variants = (product.variants || []).filter((item) => !optionUnavailable(item, when));
    if ((product.variants || []).length && !variants.length) throw new CoffeemaniaError(`«${name}»: в этом ресторане сейчас нет ни одного варианта.`);
    const names = (list, key) => list.map((item) => `${plain(item.title)} (${key} ${item.id})`).join(", ");
    const variant = line.variant_id ? variants.find((item) => String(item.id) === String(line.variant_id)) : variants.length === 1 ? variants[0] : null;
    if (variants.length && !variant) throw new CoffeemaniaError(`«${name}»: ${line.variant_id ? "такого варианта нет" : "нужно выбрать вариант"}: ${names(variants, "variant_id")}.`);
    if (!variants.length && line.variant_id) throw new CoffeemaniaError(`У блюда «${name}» нет вариантов.`);
    const extras = [...new Set((line.extra_ids || []).map(String))].map((id) => {
      const found = (product.extras || []).find((item) => String(item.id) === id);
      if (!found) throw new CoffeemaniaError(`«${name}»: нет добавки ${id}. Возьмите extra_id из get_dish.`);
      if (optionUnavailable(found, when)) throw new CoffeemaniaError(`«${name}»: добавки «${plain(found.title)}» сейчас нет.`);
      return String(found.id);
    });
    const body = { type: "default", "extra-ids": extras, "variant-id": variant ? String(variant.id) : "", comment: plain(line.comment).slice(0, maxCommentLength), "product-id": product.id };
    return { body, quantity, warning: problem ? `«${name}»: ${problem.reason}` : null };
  }

  const patchBody = (item, amount) => ({ type: "default", "extra-ids": (item.extras || []).map((extra) => String(extra.id)), "variant-id": item.variant ? String(item.variant.id) : "", comment: item.comment || "", amount });

  const checkout = createOrders({ maxOrderRub, pollDelayMs, now, call, place, placeView, cart: rawCart, quote, problemsOf, timeLimits, startPayment: async (id) => (await clientOf()).client.startPayment(id) });

  return {
    checkout,
    async status() {
      const { session } = await clientOf();
      const loyalty = await call("GET", "me/loyalty").catch((error) => {
        if (error.code === "session") throw error;
        return null;
      });
      const { items } = await rawCart();
      const chosen = session.choice ? await place().then(placeView, (error) => {
        if (error.code === "session") throw error;
        return { problem: error.message };
      }) : null;
      return { account: session.account, points: loyalty?.["total-points"] ?? null, place: chosen, cart_positions: items.length };
    },
    async addresses() {
      return (await recentAddresses()).map(({ item, last }) => compact({
        address_id: String(item.id),
        address: addressLine(item),
        courier_comment: plain(item.comment),
        last_order: last ? moscow(last).date : null,
      }));
    },
    async restaurants(query) {
      const at = now();
      return (await restaurants())
        .filter((item) => !item["is-closed"] && !item["is-hidden"] && item["display-in-pickup"] && (!query || matches(`${item.title} ${item.address} ${item.metro || ""}`, query)))
        .map((item) => {
          const hours = hoursOf(item, "pickup", at);
          return { restaurant_id: String(item.id), ...compact({ name: plain(item.title), address: plain(item.address), metro: plain(item.metro), phone: plain(item.phone), today: hours ? `${hours.from}-${hours.to}` : null }), open: isOpen(item, "pickup", at) };
        });
    },
    async setDelivery({ addressId, restaurantId }) {
      const choice = restaurantId ? { type: "pickup", restaurantId: String(restaurantId) } : { type: "delivery", addressId: String(addressId) };
      const target = await resolve(choice);
      const { session } = await clientOf();
      if (!await store.update({ ...session, choice })) throw new CoffeemaniaError(`Вход в Кофеманию не выполнен. ${loginHint}`, "session");
      return placeView(target);
    },
    async menu({ query, category, limit, all = false }) {
      const target = await place();
      const when = nowIn(target);
      const categories = await menuOf(target.restaurant.id);
      const rows = categories.flatMap((entry) => (entry.products || []).map((product) => ({ product, category: entry.title })))
        .filter((row) => (!category || matches(row.category, category)) && (!query || matches(`${row.product.title} ${row.category}`, query)));
      // Одно блюдо может стоять в нескольких категориях меню.
      const unique = [...new Map(rows.map((row) => [row.product.id, row])).values()].map((row) => dishView(row.product, when, row.category));
      const shown = all ? unique : unique.filter((item) => !item.unavailable);
      return { restaurant: plain(target.restaurant.title), categories: categories.map((entry) => plain(entry.title)), total: shown.length, hidden: unique.length - shown.length, items: shown.slice(0, limit) };
    },
    async dish(productId) {
      const target = await place();
      const when = nowIn(target);
      const product = await productOf(productId);
      const option = (key) => (item) => ({ [key]: String(item.id), name: plain(item.title), ...compact({ price: rubles(item.price) || null }) });
      const here = (item) => !optionUnavailable(item, when);
      return {
        ...dishView(product, when),
        ...compact({
          description: plain(product.description).slice(0, 800),
          composition: plain(product.composition).slice(0, 1200),
          kcal: product.calories || null,
          proteins: product.belok || null,
          fats: product.jir || null,
          carbs: product.uglevod || null,
          allergens: (product.allergens || []).map((item) => plain(item.name)),
          // Полная цена блюда с этим вариантом, а не прибавка к ней.
          variants: (product.variants || []).filter(here).map((item) => ({ variant_id: String(item.id), name: plain(item.title), price: rubles(variantPrice(product, item)) })),
          extras: (product.extras || []).filter(here).map(option("extra_id")),
        }),
      };
    },
    cart: cartView,
    async add(lines) {
      if (!lines.length || lines.length > maxCartLines) throw new CoffeemaniaError(`За один раз можно добавить от 1 до ${maxCartLines} позиций.`);
      const target = await place();
      const prepared = [];
      for (const line of lines) prepared.push(await lineOf(line, target));
      for (const { body, quantity } of prepared) {
        const added = await call("POST", "me/cart/items", { body });
        if (!added?.id) throw new CoffeemaniaError("Кофемания не подтвердила позицию: проверьте корзину через get_cart.", "unavailable");
        // Сайт кладёт по одной штуке; остальное — изменением количества.
        if (quantity > 1) await call("PATCH", `me/cart/items/${added.id}`, { body: patchBody(added, (added.amount || 1) + quantity - 1), patch: true });
      }
      return { cart: await cartView(), warnings: prepared.map((item) => item.warning).filter(Boolean) };
    },
    async setQuantity({ cartItemId, quantity }) {
      const item = (await rawCart()).items.find((entry) => String(entry.id) === String(cartItemId));
      if (!item) throw new CoffeemaniaError("Такой позиции в корзине нет: возьмите cart_item_id из get_cart.", "not_found");
      if (quantity === 0) await call("DELETE", `me/cart/items/${item.id}`);
      else await call("PATCH", `me/cart/items/${item.id}`, { body: patchBody(item, quantity), patch: true });
      return cartView();
    },
    async clear() {
      for (const item of (await rawCart()).items) await call("DELETE", `me/cart/items/${item.id}`);
      return cartView();
    },
    async orders(limit) {
      const list = await call("GET", "me/orders", { query: { limit, offset: 1 } });
      return (Array.isArray(list) ? list : []).slice(0, limit).map((order) => orderView(order, now()));
    },
    async order(orderId) {
      // Только чтение: оплату здесь не открываем, она может списать деньги.
      const order = await call("GET", `me/orders/${idOf(orderId, "order_id из order_history")}`);
      const { paid, canPay } = paymentState(order, now());
      return {
        ...orderView(order, now()),
        ...(canPay ? { note: "Заказ не оплачен. Оплатить можно по ссылке link: кнопка «Перейти к оплате» действует 30 минут после заказа." } : {}),
        ...(paid == null ? { note: "Кофемания не сказала однозначно, оплачен ли заказ: проверьте его по ссылке link." } : {}),
      };
    },
  };
}
