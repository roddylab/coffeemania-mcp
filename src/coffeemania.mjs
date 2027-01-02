import { randomUUID } from "node:crypto";
import { CoffeemaniaError, createCoffeemaniaApp, createCoffeemaniaSite } from "./client.mjs";
import { createOrders } from "./order.mjs";
import { loginHint } from "./paths.mjs";
import { addressLine, appTime, cartItem, compact, dishPrice, hoursOf, isOpen, matches, modifiersOf, moscow, momentText, orderView, plain, rubles, unavailability, variantPrice } from "./rules.mjs";

// Кофемания для инструментов: куда везти или откуда забрать, рестораны, меню,
// корзина, заказы. Меню и часы ресторанов отдаёт сайт, блюда — приложение; и то и
// другое открыто без входа и недолго помнится. Адреса, корзина, заказы и карты —
// приложение от имени пользователя.

const minuteMs = 60_000;
const maxCartLines = 30;
const maxQuantity = 50;
const maxCommentLength = 200;
const ordersPerPage = 20;
const regular = "regular";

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
  const site = createCoffeemaniaSite({ fetchImpl, gapMs });
  const open = createCoffeemaniaApp({ deviceId: randomUUID(), fetchImpl, gapMs });

  const departmentOf = (restaurant) => restaurant["inner-id"];
  const methodOf = (type) => (type === "pickup" ? "takeaway" : "delivery");
  const restaurants = () => remember("restaurants", 10 * minuteMs, () => site.request("GET", "restaurants"));
  const menuOf = (restaurant) => remember(`menu:${restaurant.id}`, 3 * minuteMs, async () => {
    const data = await site.request("GET", `restaurants/${restaurant.id}/storefront`);
    const categories = Array.isArray(data) ? data : data?.categories || [];
    const bySku = new Map(categories.flatMap((entry) => (entry.products || []).filter((product) => product.sku).map((product) => [String(product.sku), product])));
    return { categories, bySku };
  });
  const dishOf = (value, { type, restaurant }) => {
    const sku = idOf(value, "product_id из get_menu");
    const query = { restaurant_id: departmentOf(restaurant), delivery_type: methodOf(type) };
    return remember(`dish:${sku}:${query.restaurant_id}:${type}`, 3 * minuteMs, () => open.request("GET", `dish/${sku}/`, { query }));
  };
  const allergens = () => remember("allergens", 24 * 60 * minuteMs, async () => new Map((await open.request("GET", "refs/allergen/")).map((item) => [item.id, plain(item.name)])));

  async function clientOf() {
    const session = await store.read();
    if (!session) {
      current = null;
      throw new CoffeemaniaError(`Вход в Кофеманию не выполнен. ${loginHint}`, "session");
    }
    // Файл могли сменить новым входом, возможно другим аккаунтом: прежний
    // клиент для него не годится.
    if (current?.token !== session.token) current = { token: session.token, client: createCoffeemaniaApp({ token: session.token, deviceId: session.deviceId, fetchImpl, gapMs }) };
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
      const alive = await client.request("GET", "sber/card/").then(() => true, (problem) => problem.code !== "session");
      if (alive) throw new CoffeemaniaError("Кофемания не разрешила это действие. Попробуйте ещё раз.");
      current = null;
      await store.end();
      throw error;
    }
  }

  const addresses = () => call("GET", "profile/address/");
  const ordersPage = async (page) => (await call("GET", "order/", { query: { page } }))?.results || [];

  // Ресторан в заказе — номер; без списка ресторанов заказ всё равно виден.
  async function viewOf(order) {
    const list = await restaurants().catch(() => []);
    return orderView(order, now(), list.find((item) => departmentOf(item) === order.delivery_info?.deliveryServiceUnit)?.title);
  }

  // Последние использованные — первыми: дату даёт история заказов.
  async function recentAddresses() {
    const list = await addresses();
    const history = await ordersPage(1).catch((error) => {
      if (error.code === "session") throw error;
      return [];
    });
    const used = new Map();
    for (const order of history) {
      const at = appTime(order.created);
      if (order.address && at && !order.delivery_info?.method?.isPickup && at > (used.get(order.address) || 0)) used.set(order.address, at);
    }
    return list.map((item) => ({ item, last: used.get(item.pk) || null })).sort((a, b) => (b.last || 0) - (a.last || 0) || b.item.pk - a.item.pk);
  }

  async function pickupRestaurant(department) {
    const found = (await restaurants()).find((item) => String(departmentOf(item)) === String(department));
    if (!found || found["is-closed"] || !found["display-in-pickup"]) throw new CoffeemaniaError("Этот ресторан сейчас не отдаёт заказы навынос: выберите другой в list_restaurants.", "address");
    return found;
  }

  // Рестораны, которые везут на этот адрес, в порядке приложения: первый и везёт.
  async function deliveringRestaurants(offers) {
    const list = await restaurants();
    const found = (offers || []).map((offer) => list.find((item) => departmentOf(item) === offer.department_number && !item["is-closed"])).filter(Boolean);
    if (!found.length) throw new CoffeemaniaError("На этот адрес Кофемания сейчас не доставляет. Выберите другой адрес или закажите навынос из ресторана (list_restaurants).");
    return found;
  }

  // Ресторан выбирается один раз, вместе с адресом, и дальше не меняется ни
  // программой, ни Кофеманией. Не может привезти — заказа нет, решает пользователь.
  async function chosenRestaurant(department, offers) {
    const offered = await deliveringRestaurants(offers);
    const found = offered.find((item) => String(departmentOf(item)) === String(department));
    if (found) return found;
    const chosen = (await restaurants()).find((item) => String(departmentOf(item)) === String(department));
    throw new CoffeemaniaError(`Выбранный ресторан «${plain(chosen?.title) || department}» сейчас не доставляет на этот адрес, а другой сам не подставляется. Спросите пользователя: подождать или сменить ресторан. Сейчас сюда везут: ${offered.map((item) => `«${plain(item.title)}» (restaurant_id ${departmentOf(item)})`).join(", ")}; сменить — set_delivery с address_id и restaurant_id.`, "address");
  }

  // Куда везти или откуда забрать: { type, restaurant, address }.
  async function resolve(choice) {
    if (choice?.type === "pickup") return { type: "pickup", restaurant: await pickupRestaurant(choice.restaurantId), address: null };
    if (choice?.type !== "delivery") throw new CoffeemaniaError("Сначала выберите, куда везти или откуда забрать: list_addresses или list_restaurants, затем set_delivery.", "address");
    const id = idOf(choice.addressId, "address_id из list_addresses");
    return remember(`place:${id}:${choice.restaurantId || ""}`, 2 * minuteMs, async () => {
      let address;
      try {
        address = await call("GET", `profile/address/${id}/restaurants/`);
      } catch (error) {
        if (error.code === "not_found") throw new CoffeemaniaError("Такого адреса в аккаунте нет: возьмите address_id из list_addresses.", "address");
        throw error;
      }
      const restaurant = choice.restaurantId ? await chosenRestaurant(choice.restaurantId, address.restaurants) : (await deliveringRestaurants(address.restaurants))[0];
      return { type: "delivery", restaurant, address };
    });
  }

  async function place() {
    const { session } = await clientOf();
    const target = await resolve(session.choice);
    // Выбор, сделанный до закрепления ресторана: закрепляем при первом же
    // обращении.
    if (target.type === "delivery" && !session.choice.restaurantId) await store.update({ ...session, choice: { ...session.choice, restaurantId: String(departmentOf(target.restaurant)) } });
    return target;
  }

  function placeView({ type, restaurant, address }) {
    return compact({
      type,
      restaurant: plain(restaurant.title),
      address: type === "pickup" ? plain(restaurant.address) : addressLine(address),
      courier_comment: address ? plain(address.comment) : null,
    });
  }

  const cart = async () => call("GET", "cart/", { query: { cart_type: regular } });

  // Расчёт приложения перед оформлением: заказа не создаёт, но закрепляет за
  // корзиной ресторан и адрес.
  async function quote(target) {
    const { restaurant } = target;
    const data = await call("POST", "order/pre/check/", {
      body: { ...(target.address ? { address: target.address.pk } : {}), restorant: departmentOf(restaurant), delivery_type: methodOf(target.type), is_airport_interface: false, promo_code: [], cart_type: regular },
    });
    if (target.type === "delivery") await chosenRestaurant(departmentOf(restaurant), data.address?.restaurants);
    const offer = data.address?.restaurants?.find((item) => item.department_number === departmentOf(restaurant));
    // Приборы и хлеб отмечены в самой корзине: итог считаем без них.
    const extras = (data.is_need_cutlery ? data.cutlery_price || 0 : 0) + (data.is_need_bread ? data.bread_price || 0 : 0);
    return {
      restaurant,
      items: data.amount || 0,
      discount: Math.max(0, (data.amount || 0) - ((data.amount_with_discount || 0) - extras)),
      delivery: target.type === "pickup" ? 0 : offer.cost?.cost_set_by_dispatcher ? null : offer.cost?.cost ?? null,
      cutlery: data.cutlery_price || 0,
      bread: data.bread_price || 0,
      minSum: data.min_amount_for_cart?.min_amount || 0,
      minutes: Number(data.delivery_time?.minutes) || null,
      slots: data.intervals?.[methodOf(target.type)] || [],
      closed: data.delivery_type_action?.is_disabled ? plain(data.delivery_type_action.reason) || "сейчас заказы не принимаются" : null,
      provider: data.payment_provider || null,
      maxPoints: Math.floor(Number(data.loyalty?.max_bonus_charge) || 0),
      earnedPoints: Math.floor(Number(data.loyalty?.bonus_accumulation) || 0),
      // Чего нет прямо сейчас, по словам приложения.
      missing: (data.items_available_extended || []).filter((item) => !item.available),
    };
  }

  // Что в корзине нельзя заказать: сейчас — по ответу приложения, ко времени —
  // по часам приготовления из меню ресторана.
  async function problemsOf(items, { type }, found, at) {
    const { bySku } = await menuOf(found.restaurant);
    const when = { type, restaurantId: found.restaurant.id, at: at || now(), now: now() };
    return items.flatMap((item) => {
      const gone = found.missing.find((entry) => String(entry.id) === String(item.id));
      const listed = bySku.get(String(item.sku));
      const problem = listed ? unavailability(listed, when) : null;
      if (!problem && (!gone || at)) return [];
      return [`${plain(item.dish?.name)}: ${problem?.reason || plain(gone.reason || gone.description) || "сейчас нет"}`];
    });
  }

  async function cartView(known) {
    const { items = [] } = known || await cart();
    const { session } = await clientOf();
    const view = { items: items.map(cartItem) };
    if (!items.length || !session.choice) return view;
    const target = await place();
    const found = await quote(target);
    return {
      ...view,
      ...placeView({ ...target, restaurant: found.restaurant }),
      ...compact({
        items_sum: rubles(found.items),
        discount: rubles(found.discount) || null,
        delivery_cost: rubles(found.delivery),
        delivery_minutes: found.minutes,
        min_order_sum: found.minSum > found.items ? rubles(found.minSum) : null,
        points_can_spend: found.maxPoints || null,
        problems: [...(found.closed ? [found.closed] : []), ...await problemsOf(items, target, found, null)],
      }),
    };
  }

  const nowIn = ({ type, restaurant }) => ({ type, restaurantId: restaurant.id, at: now(), now: now() });

  function dishView(product, when, category) {
    const problem = unavailability(product, when);
    const { price, more, partial } = dishPrice(product);
    const weight = plain(product.weight);
    return compact({
      product_id: String(product.sku),
      name: plain(product.title),
      price: rubles(price),
      price_from: more || null,
      weight: weight && partial ? `${weight} без учёта варианта` : weight,
      category: plain(category),
      choose_variant: (product.variants || []).length > 1 ? true : null,
      unavailable: problem?.reason,
    });
  }

  // Почему блюдо нельзя заказать прямо сейчас: { reason, later } или null.
  async function dishProblem(dish, target) {
    const listed = (await menuOf(target.restaurant)).bySku.get(String(dish.sku));
    const problem = listed ? unavailability(listed, nowIn(target)) : null;
    if (problem || dish.is_available_now !== false) return problem;
    const next = dish.when_it_will_available;
    const at = next?.date ? appTime(`${next.date}T${next.time || "00:00:00"}`) : null;
    return { reason: at ? `сейчас нет, появится ${momentText(at)}` : "сейчас нет в этом ресторане", later: Boolean(at) };
  }

  const offered = (options, { restaurant }) => (options || []).filter((option) => !Array.isArray(option.restaurant) || option.restaurant.includes(departmentOf(restaurant)));

  // Одна позиция для корзины: проверяется до отправки, чтобы ответ назвал,
  // чего не хватает, и корзина не менялась наполовину.
  async function lineOf(line, target) {
    const quantity = line.quantity ?? 1;
    if (quantity < 1 || quantity > maxQuantity) throw new CoffeemaniaError(`Количество — от 1 до ${maxQuantity}.`);
    const dish = await dishOf(line.product_id, target);
    const name = plain(dish.name);
    const problem = await dishProblem(dish, target);
    if (problem && !problem.later) throw new CoffeemaniaError(`«${name}»: ${problem.reason}.`);
    const variants = offered(dish.switching_options, target);
    if ((dish.switching_options || []).length && !variants.length) throw new CoffeemaniaError(`«${name}»: в этом ресторане сейчас нет ни одного варианта.`);
    const names = variants.map((item) => `${plain(item.name)} (variant_id ${item.sku})`).join(", ");
    const variant = line.variant_id ? variants.find((item) => String(item.sku) === String(line.variant_id)) : variants.length === 1 ? variants[0] : null;
    if (variants.length && !variant) throw new CoffeemaniaError(`«${name}»: ${line.variant_id ? "такого варианта нет" : "нужно выбрать вариант"}: ${names}.`);
    if (!variants.length && line.variant_id) throw new CoffeemaniaError(`У блюда «${name}» нет вариантов.`);
    const extras = [...new Set((line.extra_ids || []).map(String))].map((id) => {
      const known = (dish.additional_options || []).find((item) => String(item.sku) === id);
      if (!known) throw new CoffeemaniaError(`«${name}»: нет добавки ${id}. Возьмите extra_id из get_dish.`);
      if (!offered([known], target).length) throw new CoffeemaniaError(`«${name}»: добавки «${plain(known.name)}» сейчас нет.`);
      return known;
    });
    return {
      body: { sku: Number(dish.sku), modifiers: [variant, ...extras].filter(Boolean).map((option) => ({ sku: option.sku })), comment: plain(line.comment).slice(0, maxCommentLength), cart_type: regular, count: quantity },
      warning: problem ? `«${name}»: ${problem.reason}` : null,
    };
  }

  const piecesOf = (data) => (data?.items || []).reduce((sum, item) => sum + item.count, 0);

  // Приложение прибавляет к корзине: то же блюдо с теми же добавками
  // складывается в одну позицию.
  async function put(target, lines, before) {
    const data = await call("PUT", "cart/", { query: { delivery_type: methodOf(target.type), cart_type: regular, delivery_from: departmentOf(target.restaurant) }, body: lines });
    if (piecesOf(data) !== before + lines.reduce((sum, line) => sum + line.count, 0)) throw new CoffeemaniaError("Кофемания не подтвердила изменение корзины: проверьте её через get_cart.", "unavailable");
    return data;
  }

  const removeItem = (item) => call("DELETE", "cart/", { query: { cart_type: regular }, body: { id: item.id } });

  const checkout = createOrders({ maxOrderRub, pollDelayMs, now, call, place, placeView, cart, quote, problemsOf, departmentOf, methodOf, menuOf });

  return {
    checkout,
    async status() {
      const { session } = await clientOf();
      const profile = await call("GET", "auth/me/");
      const { items = [] } = await cart();
      const chosen = session.choice ? await place().then(placeView, (error) => {
        if (error.code === "session") throw error;
        return { problem: error.message };
      }) : null;
      return { account: session.account, points: profile.loyalty?.points ?? null, place: chosen, cart_positions: items.length };
    },
    async addresses() {
      return (await recentAddresses()).map(({ item, last }) => compact({
        address_id: String(item.pk),
        address: addressLine(item),
        courier_comment: plain(item.comment),
        last_order: last ? moscow(last).date : null,
      }));
    },
    async restaurants(query) {
      const at = now();
      return (await restaurants())
        .filter((item) => !item["is-closed"] && !item["is-hidden"] && item["display-in-pickup"] && departmentOf(item) && (!query || matches(`${item.title} ${item.address} ${item.metro || ""}`, query)))
        .map((item) => {
          const hours = hoursOf(item, "pickup", at);
          return { restaurant_id: String(departmentOf(item)), ...compact({ name: plain(item.title), address: plain(item.address), metro: plain(item.metro), phone: plain(item.phone), today: hours ? `${hours.from}-${hours.to}` : null }), open: isOpen(item, "pickup", at) };
        });
    },
    async setDelivery({ addressId, restaurantId }) {
      const { session } = await clientOf();
      const before = session.choice;
      // Тот же адрес — тот же ресторан: смена только по явному restaurant_id.
      const kept = before?.type === "delivery" && String(before.addressId) === String(addressId) ? before.restaurantId : null;
      const wanted = addressId ? { type: "delivery", addressId: String(addressId), restaurantId: restaurantId ? String(restaurantId) : kept } : { type: "pickup", restaurantId: String(restaurantId) };
      const target = await resolve(wanted);
      const choice = { ...wanted, restaurantId: String(departmentOf(target.restaurant)) };
      if (!await store.update({ ...session, choice })) throw new CoffeemaniaError(`Вход в Кофеманию не выполнен. ${loginHint}`, "session");
      return placeView(target);
    },
    async menu({ query, category, limit, all = false }) {
      const target = await place();
      const when = nowIn(target);
      const { categories } = await menuOf(target.restaurant);
      const rows = categories.flatMap((entry) => (entry.products || []).filter((product) => product.sku).map((product) => ({ product, category: entry.title })))
        .filter((row) => (!category || matches(row.category, category)) && (!query || matches(`${row.product.title} ${row.category}`, query)));
      // Одно блюдо может стоять в нескольких категориях меню.
      const unique = [...new Map(rows.map((row) => [row.product.sku, row])).values()].map((row) => dishView(row.product, when, row.category));
      const shown = all ? unique : unique.filter((item) => !item.unavailable);
      return { restaurant: plain(target.restaurant.title), categories: categories.map((entry) => plain(entry.title)), total: shown.length, hidden: unique.length - shown.length, items: shown.slice(0, limit) };
    },
    async dish(productId) {
      const target = await place();
      const dish = await dishOf(productId, target);
      const variants = offered(dish.switching_options, target);
      const { price, more, partial } = dishPrice(dish, variants);
      const names = await allergens().catch(() => new Map());
      const weight = plain(dish.weight_str);
      return compact({
        product_id: String(dish.sku),
        name: plain(dish.name),
        price: rubles(price),
        price_from: more || null,
        weight: weight && partial ? `${weight} без учёта варианта` : weight,
        choose_variant: variants.length > 1 ? true : null,
        unavailable: (await dishProblem(dish, target))?.reason,
        description: plain(dish.description).slice(0, 800),
        composition: (Array.isArray(dish.composition) ? dish.composition.map(plain).filter(Boolean).join(", ") : plain(dish.composition)).slice(0, 1200),
        kcal: dish.calories || null,
        proteins: dish.proteins || null,
        fats: dish.fats || null,
        carbs: dish.carbohydrates || null,
        // Неизвестный номер не прячем: аллерген есть, имени у него нет.
        allergens: (dish.allergens || []).map((id) => names.get(id) || `аллерген № ${id}: уточните в ресторане`),
        // Полная цена блюда с этим вариантом, а не прибавка к ней.
        variants: variants.map((item) => ({ variant_id: String(item.sku), name: plain(item.name), price: rubles(variantPrice(dish, item)) })),
        extras: offered(dish.additional_options, target).map((item) => ({ extra_id: String(item.sku), name: plain(item.name), ...compact({ price: rubles(item.price) || null }) })),
      });
    },
    cart: () => cartView(),
    async add(lines) {
      if (!lines.length || lines.length > maxCartLines) throw new CoffeemaniaError(`За один раз можно добавить от 1 до ${maxCartLines} позиций.`);
      const target = await place();
      const prepared = [];
      for (const line of lines) prepared.push(await lineOf(line, target));
      const changed = await put(target, prepared.map((item) => item.body), piecesOf(await cart()));
      return { cart: await cartView(changed), warnings: prepared.map((item) => item.warning).filter(Boolean) };
    },
    async setQuantity({ cartItemId, quantity }) {
      const before = await cart();
      const item = (before.items || []).find((entry) => String(entry.id) === String(cartItemId));
      if (!item) throw new CoffeemaniaError("Такой позиции в корзине нет: возьмите cart_item_id из get_cart.", "not_found");
      if (quantity === item.count) return cartView(before);
      const target = await place();
      const line = { sku: item.sku, modifiers: modifiersOf(item).flatMap(({ sku, count }) => Array.from({ length: count }, () => ({ sku: Number(sku) }))), comment: item.comment || "", cart_type: regular };
      if (quantity > item.count) return cartView(await put(target, [{ ...line, count: quantity - item.count }], piecesOf(before)));
      // Убавить приложение не умеет: позиция убирается и кладётся заново.
      const without = await removeItem(item);
      return cartView(quantity ? await put(target, [{ ...line, count: quantity }], piecesOf(without)) : without);
    },
    async clear() {
      for (const item of (await cart()).items || []) await removeItem(item);
      return cartView();
    },
    async orders(limit) {
      const list = [];
      for (let page = 1; list.length < limit; page += 1) {
        const found = await ordersPage(page).catch((error) => {
          if (page > 1 && error.code === "not_found") return [];
          throw error;
        });
        list.push(...found);
        if (found.length < ordersPerPage) break;
      }
      return Promise.all(list.slice(0, limit).map(viewOf));
    },
    // Только чтение: оплату здесь не открываем. Пользователь чаще знает номер
    // заказа из приложения, поэтому подходит и он.
    async order(orderId) {
      const id = idOf(orderId, "order_id из order_history");
      const order = await call("GET", `order/${id}/`).catch(async (error) => {
        if (error.code !== "not_found") throw error;
        const found = (await ordersPage(1)).find((item) => String(item.order_number) === id);
        if (!found) throw error;
        return found;
      });
      const view = await viewOf(order);
      return { ...view, ...(view.pay_until ? { note: `Заказ не оплачен. Оплатить его можно в приложении Кофемании до ${view.pay_until}; без оплаты его не начнут готовить.` } : {}) };
    },
  };
}
