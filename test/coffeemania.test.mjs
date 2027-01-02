import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { cardLabel } from "../src/order.mjs";
import { addressLine, cartItem, isOpen, matches, orderView, parseDeliverAt, photoOf, unavailability } from "../src/rules.mjs";
import { dishes, mir, phone, restaurants, secret, slotsFrom, visa } from "./fake-coffeemania.mjs";
import { confirmation, readyToOrder, signedIn, start, syrniki } from "./helpers.mjs";

test("the place decides the restaurant and the menu", async (t) => {
  const { shop, call } = await signedIn(t, { at: "2027-01-01T18:30:00+03:00" });
  assert.deepEqual(await call("status"), { account: "Анна, телефон на 45-67", points: 420, place: null, cart_positions: 0 });
  assert.match((await call("get_menu")).error, /set_delivery/);
  // Последние использованные адреса — первыми, навынос не считается.
  shop.history = [{ pk: 3, address: 5, created: "2027-01-01T15:00:00", delivery_info: { method: { isPickup: true } } }, { pk: 2, address: 6, created: "2026-12-31T13:58:00", delivery_info: {} }];
  assert.deepEqual((await call("list_addresses")).addresses.map((item) => [item.address_id, item.last_order]), [["6", "2026-12-31"], ["7", undefined], ["5", undefined]]);
  assert.match((await call("set_delivery", {})).error, /address_id для доставки или restaurant_id/);
  assert.match((await call("set_delivery", { address_id: "404" })).error, /нет/);
  assert.match((await call("set_delivery", { address_id: "../me" })).error, /только цифры/);
  assert.deepEqual((await call("set_delivery", { address_id: "5" })).chosen, { type: "delivery", restaurant: "Мосфильмовская", address: "Москва ул Тверская д 1, подъезд 2, этаж 3, кв. или офис 12", courier_comment: "Позвонить за 5 минут" });

  const menu = await call("get_menu");
  assert.deepEqual(menu.items.map((item) => [item.product_id, item.name]), [["8509", "Ванильные сырники"], ["8700", "Борщ"]], "one row per dish, nothing that cannot be ordered now");
  assert.deepEqual([menu.items[0].price, menu.items[0].choose_variant], [1100, true]);
  const all = await call("get_menu", { include_unavailable: true });
  assert.deepEqual(Object.fromEntries(all.items.filter((item) => item.unavailable).map((item) => [item.name, item.unavailable])), { Омлет: "готовят с 05:00 до 16:00", Устрицы: "подают только в ресторане", Чизкейк: "сегодня закончилось" });
  assert.deepEqual((await call("get_menu", { query: "борщ" })).items.map((item) => item.product_id), ["8700"]);

  const card = await call("get_dish", { product_id: "8509" });
  assert.deepEqual(card.variants, [{ variant_id: "8820", name: "Сметана", price: 1100 }, { variant_id: "8821", name: "Варенье", price: 1100 }]);
  assert.deepEqual(card.extras, [{ extra_id: "8900", name: "Без сметаны" }, { extra_id: "8524", name: "Горный мёд", price: 200 }], "only what this restaurant has");
  assert.deepEqual(card.allergens, ["глютен", "аллерген № 404: уточните в ресторане"]);
  assert.equal(card.composition, "Творог, Мука");
  assert.ok(!card.description.includes("<p>"));
  assert.match((await call("get_dish", { product_id: "8710" })).unavailable, /появится 2 января, 05:00/);
  assert.match((await call("get_dish", { product_id: "../me" })).error, /только цифры/);
  // Платный вариант прибавляется к цене блюда: называется то, что заплатят.
  const juice = await call("get_dish", { product_id: "8705" });
  assert.deepEqual([juice.price, juice.price_from, juice.weight, juice.variants.map((item) => item.price)], [1200, true, "175мл без учёта варианта", [1200, 1300]]);
  const poured = (await call("add_to_cart", { items: [{ product_id: "8705", variant_id: "8705" }] })).cart.items[0];
  assert.deepEqual([poured.price, poured.amount], [juice.variants[0].price, undefined], "the cart costs what the dish promised");

  const { restaurants: places } = await call("list_restaurants", { query: "белорусская" });
  assert.deepEqual(places.map((item) => [item.restaurant_id, item.open]), [["278", true]]);
  assert.equal((await call("list_restaurants")).restaurants.length, 2);
  assert.match((await call("set_delivery", { restaurant_id: "1" })).error, /не отдаёт/);
  assert.equal((await call("set_delivery", { restaurant_id: "278" })).chosen.type, "pickup");
  shop.offers = [];
  shop.clock += 5 * 60_000;
  assert.match((await call("set_delivery", { address_id: "5" })).error, /не доставляет/);
});

test("the restaurant is chosen once, together with the address, and nobody swaps it", async (t) => {
  const { shop, store, call } = await signedIn(t);
  const choice = async () => (await store.read()).choice;
  await call("set_delivery", { address_id: "5" });
  assert.deepEqual(await choice(), { type: "delivery", addressId: "5", restaurantId: "195" });

  // Первым стал другой ресторан: остаётся выбранный, и повторный выбор того же
  // адреса его не меняет.
  shop.offers = [278, 195];
  shop.clock += 5 * 60_000;
  await call("add_to_cart", { items: [syrniki] });
  assert.equal((await call("checkout")).place_name, "Мосфильмовская");
  assert.equal((await call("set_delivery", { address_id: "5" })).chosen.restaurant, "Мосфильмовская");
  const preview = await call("checkout");
  assert.equal((await call("place_order", confirmation(preview))).paid, true);
  assert.equal(shop.history[0].delivery_info.deliveryServiceUnit, 195);

  // Выбранный перестал возить: отказ с вариантами, пока решает пользователь.
  shop.offers = [278];
  shop.clock += 5 * 60_000;
  for (const [tool, args] of [["get_menu", {}], ["add_to_cart", { items: [syrniki] }], ["set_delivery", { address_id: "5" }]]) assert.match((await call(tool, args)).error, /Выбранный ресторан «Мосфильмовская» сейчас не доставляет.*set_delivery с address_id и restaurant_id/, tool);
  assert.equal((await call("set_delivery", { address_id: "5", restaurant_id: "278" })).chosen.restaurant, "Белая площадь");
  assert.equal((await choice()).restaurantId, "278");

  // Выбор, сделанный до закрепления, закрепляется при первом обращении.
  shop.offers = [195, 278];
  shop.clock += 5 * 60_000;
  await store.save({ ...await store.read(), choice: { type: "delivery", addressId: "5" } });
  await call("status");
  assert.equal((await choice()).restaurantId, "195");
});

test("the cart is checked before anything is added", async (t) => {
  const { shop, call } = await signedIn(t, { at: "2027-01-01T18:30:00+03:00" });
  await call("set_delivery", { address_id: "5" });
  assert.match((await call("add_to_cart", { items: [{ product_id: "8700" }, { product_id: "8509" }] })).error, /выбрать вариант: Сметана \(variant_id 8820\)/);
  assert.match((await call("add_to_cart", { items: [{ ...syrniki, extra_ids: ["8525"] }] })).error, /Земляника/);
  assert.match((await call("add_to_cart", { items: [{ ...syrniki, extra_ids: ["1"] }] })).error, /нет добавки 1/);
  assert.match((await call("add_to_cart", { items: [{ product_id: "8702" }] })).error, /только в ресторане/);
  assert.equal(shop.items.length, 0, "a bad line leaves the cart as it was");

  const added = await call("add_to_cart", { items: [{ ...syrniki, comment: "" }, { product_id: "8704" }, { product_id: "8701" }] });
  assert.match(added.warning, /Омлет.*готовят с 05:00 до 16:00/);
  assert.deepEqual(added.cart.items.map(({ name, options, quantity, price, sum }) => [name, options, quantity, price, sum]), [["Ванильные сырники", ["Сметана", "Горный мёд"], 2, 1300, 2600], ["Раф", ["На овсяном"], 1, 450, 450], ["Омлет", undefined, 1, 650, 650]]);
  assert.deepEqual([added.cart.items_sum, added.cart.delivery_cost, added.cart.problems], [3700, 485, ["Омлет: готовят с 05:00 до 16:00"]]);

  // Убавить приложение не умеет: позиция убирается и кладётся заново целиком.
  const [first, , omelette] = added.cart.items;
  assert.equal((await call("set_cart_quantity", { cart_item_id: omelette.cart_item_id, quantity: 0 })).cart.items.length, 2);
  assert.equal((await call("set_cart_quantity", { cart_item_id: first.cart_item_id, quantity: 3 })).cart.items[0].quantity, 3);
  const less = (await call("set_cart_quantity", { cart_item_id: first.cart_item_id, quantity: 1 })).cart.items.find((item) => item.product_id === "8509");
  assert.deepEqual([less.quantity, less.options, less.sum], [1, ["Сметана", "Горный мёд"], 1300]);
  assert.match((await call("set_cart_quantity", { cart_item_id: "1", quantity: 1 })).error, /нет/);
  assert.deepEqual((await call("clear_cart")).cart, { items: [] });
  shop.deafCart = true;
  assert.match((await call("add_to_cart", { items: [{ product_id: "8700" }] })).error, /не подтвердила/);
});

test("the preview adds up like the app, names the card and places nothing", async (t) => {
  const { shop, call, rpc, preview } = await readyToOrder(t);
  assert.deepEqual([preview.items_sum, preview.delivery_cost, preview.total, preview.delivery_time, preview.place_name], [3490, 485, 3975, "43 мин", "Мосфильмовская"]);
  assert.deepEqual([preview.card, preview.other_cards], ["MIR 1020", [{ card_id: "501", card: "VISA 1234" }]], "the card used last comes first");
  assert.equal(preview.points_can_spend, 333);
  assert.match(preview.terms, /rules\/offer/);
  assert.deepEqual(preview.items[0], { name: "Ванильные сырники", options: ["Сметана", "Горный мёд"], comment: "погорячее", amount: "180г", quantity: 2, price: 1300, sum: 2600 });
  const spent = await call("checkout", { points: 300, cutlery: true, leave_at_door: true, card_id: "501" });
  assert.deepEqual([spent.total, spent.cutlery_cost, spent.points_spent, spent.points_earned, spent.card], [3975 + 50 - 300, 50, 300, undefined, "VISA 1234"]);
  assert.match((await call("checkout", { points: 334 })).error, /не больше 333/);
  assert.match((await call("checkout", { card_id: "9" })).error, /VISA 1234 \(card_id 501\)/);
  shop.cards = [];
  assert.match((await call("checkout")).error, /не привязана карта/);
  shop.cards = [visa, mir];
  assert.equal(shop.orders.length + shop.payments.length, 0);

  const { tools } = (await rpc("tools/list")).result;
  const order = tools.find((tool) => tool.name === "place_order");
  assert.deepEqual([order.annotations.destructiveHint, order.annotations.readOnlyHint], [true, false]);
  assert.ok(["items", "total", "address", "delivery_time", "card"].every((name) => order.inputSchema.required.includes(name)), "the confirmation card shows the whole order");

  const [view] = (await rpc("resources/read", { uri: tools.find((tool) => tool.name === "checkout")._meta.ui.resourceUri })).result.contents;
  assert.deepEqual(view._meta.ui.csp.resourceDomains, ["https://imgs.coffeemania.ru", "https://coffeemania.ru", "https://assets.claude.ai"]);
  const { result } = await rpc("tools/call", { name: "checkout", arguments: {} });
  const { service, valid_until: _until, photos, ...rest } = result.structuredContent;
  assert.deepEqual(rest, JSON.parse(result.content[0].text));
  assert.equal(service, "Кофемания");
  assert.deepEqual(photos, ["https://imgs.coffeemania.ru/8509/a/300x200.jpg", "https://imgs.coffeemania.ru/8700/a/300x200.jpg"]);
});

test("a confirmed order is created and paid once with the confirmed card", async (t) => {
  for (const pay of ["now", "slow"]) {
    const { shop, call, confirm } = await readyToOrder(t, { checkout: { card_id: "501" } });
    shop.pay = pay;
    const placed = await confirm();
    assert.deepEqual([placed.order_id, placed.number, placed.to_pay, placed.paid, placed.card, placed.warning, placed.payment_link], ["77", "7800077", 3975, true, "VISA 1234", undefined, undefined], pay);
    assert.match(placed.next, /оплачен картой VISA 1234/);
    assert.deepEqual(shop.seat, { delivery_type: "delivery", restaurant: 195, address: 5 }, "the order leaves from the confirmed restaurant");
    assert.ok(!shop.requests.some((item) => item.path === "cart/" && item.method === "POST"), "that request resets the restaurant");
    assert.deepEqual(shop.orders, [{ cart_type: "regular", delivery_type: "delivery", address: 5, delivery_time: "", analytics_estimated_delivery_time: "через 43 мин", client_name: "Анна Смирнова", phone_number: phone, email: "a@b.test", payment_delivery: true, loyalty_amount: 0, wallet_amount: 0, change_from: 0, guest_count: 0, contact_me: true, need_cutlery: false, need_bread: false, leave_it_at_the_door: false, is_ordered_from_airport_interface: false, consents: { document_set_id: 2, order_terms: true } }]);
    assert.deepEqual(shop.payments, [{ payment_provider: "sber_async", payment_type: 1, card_id: 501, require_card_binding: false, email: "a@b.test" }]);
    assert.match((await confirm()).error, /устарел/, "one preview places one order");
    for (const id of ["77", "7800077"]) assert.equal((await call("order_status", { order_id: id })).paid, true);
    assert.deepEqual([shop.orders.length, shop.payments.length], [1, 1], "asking about the order never pays for it");
    const [past] = (await call("order_history")).orders;
    assert.deepEqual([past.address, past.items[0].variant_id, past.items[0].extra_ids, past.items[0].comment], ["Москва ул Тверская д 1, Квартира: 12, этаж: 3", "8820", ["8524"], "погорячее"], "enough to repeat the order");
    assert.equal(past.restaurant, "Мосфильмовская");
  }
});

test("an order that is not paid is never called paid and never paid twice", async (t) => {
  const bank = await readyToOrder(t);
  bank.shop.pay = "bank";
  const waiting = await bank.confirm();
  assert.deepEqual([waiting.paid, waiting.payment_link], [false, "https://3ds.bank.example/form"]);
  const state = await bank.call("order_status", { order_id: "77" });
  assert.deepEqual([state.paid, state.status, state.pay_until], [false, "не оплачен", "1 января, 10:20"]);
  assert.match(state.note, /в приложении Кофемании до/);

  const declined = await readyToOrder(t);
  declined.shop.payReply = [400, { detail: "Недостаточно средств" }];
  const refused = await declined.confirm();
  assert.equal(refused.paid, false);
  assert.match(refused.warning, /Недостаточно средств/);
  assert.match(refused.next, /карта MIR 1020 не принята/);

  for (const reply of [new Error("socket hang up"), [502, "<html>"], null]) {
    const { shop, confirm } = await readyToOrder(t);
    shop.pay = "never";
    shop.payReply = reply;
    const unclear = await confirm();
    assert.equal(unclear.paid, false);
    assert.match(unclear.next, /не предлагайте платить ещё раз/);
    assert.equal(shop.payments.length, 1);
  }
  for (const { shop } of [bank, declined]) assert.equal(shop.payments.length, 1);
});

test("an order that differs from the confirmed one is not paid", async (t) => {
  for (const [created, pattern] of [
    [{ amount_with_discount: 407500 }, /сумма 4075 руб\. вместо 3975 руб\./],
    [{ address: 6 }, /другой адрес/],
    [{ items: [] }, /другой состав/],
    [{ is_asap: false }, /другое время/],
    [{ delivery_info: { method: { isPickup: false }, deliveryServiceUnit: 278, leaveAtTheDoor: false } }, /другой ресторан вместо «Мосфильмовская»/],
  ]) {
    const { shop, confirm } = await readyToOrder(t);
    shop.created = created;
    const placed = await confirm();
    assert.equal(placed.paid, false);
    assert.match(placed.warning, pattern);
    assert.match(placed.next, /НЕ оплачен/);
    assert.equal(shop.payments.length, 0);
  }
  // Заказ ко времени оплачивается, только если Кофемания время приняла.
  const timed = await readyToOrder(t, { checkout: { deliver_at: "2027-01-02T13:30" } });
  assert.equal(timed.preview.delivery_time, "2 января, 13:30");
  assert.equal((await timed.confirm()).paid, true);
  assert.equal(timed.shop.orders[0].delivery_time, "2027-01-02T13:30:00");
  const ignored = await readyToOrder(t, { checkout: { deliver_at: "2027-01-02T13:30" } });
  ignored.shop.created = { is_asap: true };
  assert.match((await ignored.confirm()).warning, /другое время/);
  assert.equal(ignored.shop.payments.length, 0);
});

test("anything that differs from the preview stops the order", async (t) => {
  const { shop, call, confirm, preview } = await readyToOrder(t);
  for (const more of [{ total: preview.total - 1 }, { address: "Другой адрес" }, { delivery_time: "20 мин" }, { card: "VISA 1234" }]) assert.match((await confirm(more)).error, /не совпадают/);
  assert.match((await confirm({ items: preview.items.slice(1) })).error, /Состав/);
  assert.match((await confirm({ items: preview.items.map(({ comment: _c, ...item }) => item) })).error, /Состав/);
  shop.cost = 60000;
  assert.match((await confirm()).error, /изменились/);
  const fresh = await call("checkout");
  shop.items[0].count = 5;
  assert.match((await call("place_order", confirmation(fresh))).error, /больше лимита|изменились/);
  // Ресторан не закрепился за корзиной: заказ не создаётся вовсе.
  const loose = await readyToOrder(t);
  loose.shop.looseSeat = true;
  loose.shop.seat.restaurant = 278;
  assert.match((await loose.confirm()).error, /не закрепила.*заказ не отправлен/);
  assert.equal(loose.shop.orders.length, 0);
  const late = await readyToOrder(t);
  late.shop.clock += 11 * 60_000;
  assert.match((await late.confirm()).error, /устарел/);
  assert.equal(shop.orders.length + late.shop.orders.length, 0);
});

test("two simultaneous confirmations place one order, an unclear answer is never resent", async (t) => {
  const twice = await readyToOrder(t);
  const replies = await Promise.all([twice.confirm(), twice.confirm()]);
  assert.equal(replies.filter((item) => item.order_id).length, 1);
  assert.deepEqual([twice.shop.orders.length, twice.shop.payments.length], [1, 1]);
  for (const reply of [new Error("socket hang up"), [502, "<html>"], [200, "<html>"], [200, {}]]) {
    const { shop, confirm } = await readyToOrder(t);
    shop.orderReply = reply;
    // История говорит, что заказа нет: пользователь слышит это прямо.
    assert.match((await confirm()).error, /Заказ не создан, деньги не списаны.*ждёт в приложении/);
    assert.match((await confirm()).error, /устарел/);
    assert.deepEqual([shop.orders.length, shop.payments.length], [1, 0]);
  }
  // Ответ потерялся, а заказ есть: он назван, но не повторяется и не оплачен.
  const lost = await readyToOrder(t);
  lost.shop.orderReply = [500, "<html>"];
  lost.shop.history = [{ pk: 77, order_number: 7800077, created: "2027-01-01T10:00:01", is_paid: false }];
  const found = await lost.confirm();
  assert.deepEqual([found.number, found.paid], ["7800077", false]);
  assert.match(found.warning, /ошибкой 500, но заказ создан/);
  assert.equal(lost.shop.payments.length, 0);
  // Прежний заказ за новый не принимается, недоступная история — не «нет заказа».
  const older = await readyToOrder(t);
  older.shop.orderReply = [500, "<html>"];
  older.shop.history = [{ pk: 5, order_number: 7800005, created: "2027-01-01T09:40:00", is_paid: true }];
  assert.match((await older.confirm()).error, /Заказ не создан.*ошибкой 500/);
  const blind = await readyToOrder(t);
  blind.shop.orderReply = [500, "<html>"];
  blind.shop.historyDown = true;
  assert.match((await blind.confirm()).error, /мог оформиться/);
  const refused = await readyToOrder(t);
  refused.shop.orderReply = [400, { non_field_errors: ["Ресторан закрыт"] }];
  assert.match((await refused.confirm()).error, /Кофемания отказала: Ресторан закрыт/);
});

test("limits, hours and dishes that are gone", async (t) => {
  const { shop, call } = await readyToOrder(t);
  const refused = async (pattern, args) => assert.match((await call("checkout", args)).error, pattern);
  shop.items[1].count = 9;
  await refused(/больше лимита/);
  shop.items[1].count = 1;
  shop.precheck = { min_amount_for_cart: { min_amount: 500000 } };
  await refused(/Минимальная сумма заказа — 5000/);
  shop.precheck = { loyalty: { max_bonus_charge: 0 } };
  await refused(/списать баллы нельзя/, { points: 10 });
  shop.precheck = { items_available_extended: shop.items.map((item) => ({ id: item.id, available: item.sku !== 8700, description: "Блюдо закончилось" })) };
  await refused(/Борщ: Блюдо закончилось/);
  shop.precheck = { delivery_type_action: { is_disabled: true, reason: "Ресторан закрыт до 9:00" } };
  await refused(/Ресторан закрыт до 9:00.*deliver_at/);
  shop.precheck = {};
  shop.byOperator = true;
  await refused(/назначает оператор/);
  shop.byOperator = false;
  // Другой ресторан сам не подставляется, даже если Кофемания предлагает его.
  shop.offers = [278];
  await refused(/Выбранный ресторан «Мосфильмовская» сейчас не доставляет.*«Белая площадь» \(restaurant_id 278\)/);
  shop.offers = [195];

  await refused(/13:30/, { deliver_at: "завтра" });
  await refused(/Ближайшее подходящее: 1 января, 12:00 \(deliver_at 2027-01-01T12:00\)/, { deliver_at: "2027-01-01T11:30" });
  await call("set_delivery", { restaurant_id: "195" });
  await refused(/не отдаёт заказы: в этот день с 09:00 до 23:00/, { deliver_at: "2027-01-02T08:00" });
  await refused(/только доставку/, { deliver_at: "2027-01-02T12:00", leave_at_door: true });
  const pickup = await call("checkout", { deliver_at: "2027-01-02T12:00" });
  assert.deepEqual([pickup.delivery, pickup.delivery_cost, pickup.total, pickup.address], ["Заберёте сами", undefined, 3490, "ул. Мосфильмовская, д. 1"]);
  assert.equal((await call("place_order", confirmation(pickup))).paid, true);
  assert.deepEqual([shop.seat, "address" in shop.orders[0]], [{ delivery_type: "takeaway", restaurant: 195, address: 5 }, false]);
});

test("no more than three orders an hour", async (t) => {
  const { shop, call } = await readyToOrder(t);
  const place = async () => {
    await call("clear_cart");
    await call("add_to_cart", { items: [{ product_id: "8700" }] });
    return call("place_order", confirmation(await call("checkout")));
  };
  for (let index = 0; index < 3; index += 1) assert.equal((await place()).order_id, "77");
  assert.match((await place()).error, /Не больше 3 заказов/);
  assert.equal(shop.orders.length, 3);
});

test("the sign-in goes only to the app's server and never to the chat", async (t) => {
  const { shop, call, confirm } = await readyToOrder(t);
  const replies = [await confirm(), await call("status"), await call("order_history")];
  for (const word of [secret, phone]) assert.ok(!JSON.stringify(replies).includes(word));
  assert.ok(shop.requests.every((item) => item.redirect === "manual" && (item.host === "coffeemania.ru" ? /personal-assistant/ : /^Coffeemania\/\d/).test(item.agent)));
  assert.ok(shop.requests.filter((item) => item.auth).every((item) => item.host === "back01.coffeemania.in"));
});

test("pure rules: hours, time slots, cards, orders and photos", () => {
  const now = new Date("2027-01-01T10:00:00+03:00");
  const when = { type: "delivery", restaurantId: 31, at: now, now };
  assert.equal(unavailability(dishes.get(8701).site, when), null);
  assert.equal(unavailability(dishes.get(8703).site, { ...when, at: new Date("2027-01-02T10:00:00+03:00") }), null, "the stop list is for today only");
  assert.equal(parseDeliverAt("", []), null);
  assert.equal(parseDeliverAt("2027-01-01T12:15", slotsFrom("12:00")).toISOString(), "2027-01-01T09:15:00.000Z");
  assert.throws(() => parseDeliverAt("2027-01-01T12:20", slotsFrom("12:00")), /12:30/);
  assert.throws(() => parseDeliverAt("2027-01-01T12:15", []), /Ко времени/);
  assert.equal(isOpen(restaurants[1], "pickup", new Date("2027-01-01T23:59:00+03:00")), true);
  assert.equal(addressLine({ address_as_string: "Россия г Москва ул Лесная д 9", intercom: "12К" }), "Москва ул Лесная д 9, домофон 12К");
  assert.equal(cardLabel({ card_type: "VISA", masked_pan: "411111******1234" }), "VISA 1234");
  assert.deepEqual(cartItem({ id: "a", sku: 1, dish: { name: "Суп" }, count: 2, amount: 1050, modifiers: [] }), { cart_item_id: "a", product_id: "1", name: "Суп", quantity: 2, price: 10.5, sum: 21 });
  const order = { pk: 1, order_number: 2, created: "2027-01-01T09:45:00", fulfillment_status: 2, is_paid: true, amount_with_discount: 100000, loyalty_payment: { payed: 20000 }, payment_deadline: "2027-01-01T10:05:00", courier_info: { name: "Олег", phone } };
  const view = orderView(order, now);
  assert.deepEqual([view.status, view.paid_sum, view.points_spent, view.courier], ["курьер в пути", 800, 200, "Олег"]);
  assert.ok(!JSON.stringify(view).includes(phone), "the courier's phone stays in the app");
  assert.equal(orderView({ ...order, fulfillment_status: 9 }, now).status, "в работе", "an unknown state is not guessed");
  assert.equal(orderView({ ...order, is_paid: false, fulfillment_status: 0 }, now).pay_until, "1 января, 10:05");
  assert.equal(orderView({ ...order, is_paid: false, fulfillment_status: 0 }, new Date("2027-01-01T10:06:00+03:00")).pay_until, undefined);
  for (const url of ["https://evil.example/a.jpg", "javascript:alert(1)", "http://coffeemania.ru/a.jpg"]) assert.equal(photoOf({ images: [{ url }] }), null);
});

test("a card in the chat is not retold, without cards everything is listed", async (t) => {
  const { rpc, call } = await readyToOrder(t);
  assert.match((await call("checkout")).reply_hint, /перечислите ему всё/);
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } } });
  assert.match((await call("checkout")).reply_hint, /Не повторяйте позиции/);
});

test("the card shows names as text, loads photos only from Coffeemania and orders nothing", async () => {
  const html = await readFile(new URL("../src/card/order-card.html", import.meta.url), "utf8");
  // Единственный innerHTML — неизменный значок без данных.
  assert.equal(html.match(/innerHTML/g).length, 1);
  assert.match(html, /holder\.innerHTML = '<svg/);
  assert.ok(!/tools\/call|ui\/message|open-link|fetch\(|<script src|https?:\/\/(?!imgs\.coffeemania\.ru|coffeemania\.ru)/.test(html));
  // Адрес карточки меняется вместе с ней: клиент помнит её по адресу.
  const { views } = await import("../src/tools.mjs");
  assert.equal(views[0].uri, `ui://coffeemania/order-preview-${createHash("sha256").update(html).digest("hex").slice(0, 10)}`);
});

test("a sign-in ended by Coffeemania is removed, the chosen place is kept for the next one", async (t) => {
  const { shop, store, call, connect } = await signedIn(t);
  await call("set_delivery", { address_id: "5" });
  shop.alive = false;
  assert.match((await call("get_cart")).error, /завершила вход.*npm|завершила вход.*login/s);
  assert.equal(await store.read(), null);
  assert.match((await call("status")).error, /не выполнен/);
  shop.alive = true;
  await connect();
  assert.equal((await call("status")).place.type, "delivery");
});

test("without a sign-in every tool names the command", async (t) => {
  const { call, shop } = await start(t);
  assert.match((await call("status")).error, /Войдите командой в терминале/);
  assert.equal(shop.requests.length, 0);
});

test("a variant named like the dish is not repeated", () => {
  const juice = { id: 1, sku: 2, count: 2, amount: 60000, dish: { name: "Апельсиновый сок", weight_str: "175мл", switching_options: [{ sku: 2, name: "Апельсиновый сок" }], additional_options: [{ sku: 3, name: "Лёд" }] }, modifiers: [{ sku: 2, amount: 60000 }, { sku: 3, amount: 0 }] };
  assert.deepEqual(cartItem(juice), { cart_item_id: "1", product_id: "2", name: "Апельсиновый сок", options: ["Лёд"], quantity: 2, price: 1200, sum: 2400 });
});

test("words of the request are found in any order", () => {
  assert.ok(matches("Апельсиновый свежевыжатый сок", "сок апельсин"));
  assert.ok(matches("Мёд", "мед"));
  assert.ok(!matches("Раф апельсиновый", "сок апельсин"));
});
