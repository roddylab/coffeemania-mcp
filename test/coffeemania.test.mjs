import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { cartItem, closedSlot, isOpen, matches, orderView, parseDeliverAt, paymentState, photoOf, unavailability } from "../src/rules.mjs";
import { bank, products, restaurants, secret } from "./fake-coffeemania.mjs";
import { readyToOrder, signedIn, start } from "./helpers.mjs";

test("the place decides the restaurant and the menu", async (t) => {
  const { site, call } = await signedIn(t, { at: "2027-01-01T18:30:00+03:00" });
  assert.deepEqual(await call("status"), { account: "Анна, телефон на 45-67", points: 420, place: null, cart_positions: 0 });
  assert.match((await call("get_menu")).error, /set_delivery/);
  const { addresses } = await call("list_addresses");
  assert.deepEqual(addresses.map((item) => item.address_id), ["6", "5", "7"], "the last used address comes first");
  // Дата в адресе устаревает: решают последние заказы, навынос не считается.
  site.history = [{ id: 3, "delivery-type": 1, address: { id: 6 }, "created-date": "2027-01-01T15:00:00+03:00" }, { id: 2, "delivery-type": 0, address: { id: 7 }, "created-date": "2027-01-01T13:58:00+03:00" }, { id: 1, "delivery-type": 0, address: { id: 7 }, "created-date": "2026-12-01T13:58:00+03:00" }];
  const recent = (await call("list_addresses")).addresses;
  assert.deepEqual(recent.map((item) => [item.address_id, item.last_order]), [["7", "2027-01-01"], ["6", "2026-12-25"], ["5", "2026-12-20"]]);
  assert.match((await call("set_delivery", {})).error, /что-то одно/);
  assert.match((await call("set_delivery", { address_id: "404" })).error, /нет/);
  assert.deepEqual((await call("set_delivery", { address_id: "5" })).chosen, { type: "delivery", restaurant: "Мосфильмовская", address: "Москва, Тверская улица, д 1, подъезд 2, этаж 3, кв. или офис 12, домофон 12К", courier_comment: "Позвонить за 5 минут" });

  const menu = await call("get_menu");
  assert.equal(menu.restaurant, "Мосфильмовская");
  assert.deepEqual(menu.items.map((item) => item.name), ["Ванильные сырники", "Борщ"], "one row per dish, nothing that cannot be ordered now");
  assert.equal(menu.items[0].price, 1100);
  assert.equal(menu.items[0].choose_variant, true);
  const all = await call("get_menu", { include_unavailable: true });
  assert.deepEqual(Object.fromEntries(all.items.filter((item) => item.unavailable).map((item) => [item.name, item.unavailable])), { Омлет: "готовят с 05:00 до 16:00", Устрицы: "подают только в ресторане", Чизкейк: "сегодня закончилось" });
  assert.deepEqual((await call("get_menu", { query: "борщ" })).items.map((item) => item.product_id), ["700"]);

  const dishCard = await call("get_dish", { product_id: "509" });
  assert.deepEqual(dishCard.variants, [{ variant_id: "3820", name: "Сметана", price: 1100 }, { variant_id: "3821", name: "Варенье", price: 1100 }]);
  // Платный вариант прибавляется к цене блюда: называется то, что заплатят.
  const juice = await call("get_dish", { product_id: "705" });
  assert.deepEqual([juice.price, juice.price_from, juice.weight, juice.variants.map((item) => item.price)], [1200, true, "175мл без учёта варианта", [1200, 1300]]);
  const poured = (await call("add_to_cart", { items: [{ product_id: "705", variant_id: "705" }] })).cart.items[0];
  assert.deepEqual([poured.price, poured.amount], [juice.variants[0].price, undefined], "the cart costs what the dish promised");
  await call("clear_cart");
  assert.deepEqual(dishCard.extras, [{ extra_id: "Без сметаны", name: "Без сметаны" }, { extra_id: "524", name: "Горный мёд", price: 200 }]);
  assert.deepEqual(dishCard.allergens, ["глютен"]);
  assert.ok(!dishCard.description.includes("<p>"));
  assert.match((await call("get_dish", { product_id: "../me/cart" })).error, /только цифры/);

  // Навынос: рестораны с часами, закрытый не предлагается.
  const { restaurants: places } = await call("list_restaurants", { query: "белорусская" });
  assert.deepEqual(places.map((item) => [item.restaurant_id, item.open]), [["60", true]]);
  assert.equal((await call("list_restaurants")).restaurants.length, 2);
  assert.match((await call("set_delivery", { restaurant_id: "99" })).error, /не отдаёт/);
  assert.equal((await call("set_delivery", { restaurant_id: "60" })).chosen.type, "pickup");

  site.offers = [];
  site.clock += 5 * 60_000;
  assert.match((await call("set_delivery", { address_id: "5" })).error, /не доставляет/);
});

test("the cart is checked before anything is added", async (t) => {
  const { site, call } = await signedIn(t, { at: "2027-01-01T18:30:00+03:00" });
  await call("set_delivery", { address_id: "5" });
  assert.match((await call("add_to_cart", { items: [{ product_id: "700" }, { product_id: "509" }] })).error, /выбрать вариант: Сметана \(variant_id 3820\)/);
  assert.match((await call("add_to_cart", { items: [{ product_id: "509", variant_id: "3820", extra_ids: ["525"] }] })).error, /Земляника/);
  assert.match((await call("add_to_cart", { items: [{ product_id: "509", variant_id: "3820", extra_ids: ["1"] }] })).error, /нет добавки 1/);
  assert.match((await call("add_to_cart", { items: [{ product_id: "702" }] })).error, /только в ресторане/);
  assert.equal(site.items.length, 0, "a bad line leaves the cart as it was");

  const added = await call("add_to_cart", { items: [{ product_id: "509", quantity: 2, variant_id: "3820", extra_ids: ["524"] }, { product_id: "704" }, { product_id: "701" }] });
  assert.match(added.warning, /Омлет.*готовят с 05:00 до 16:00/);
  assert.deepEqual(added.cart.items.map(({ name, options, quantity, price, sum }) => [name, options, quantity, price, sum]), [["Ванильные сырники", ["Сметана", "Горный мёд"], 2, 1300, 2600], ["Раф", ["На овсяном"], 1, 450, 450], ["Омлет", undefined, 1, 650, 650]]);
  assert.equal(added.cart.items_sum, 3700);
  assert.equal(added.cart.delivery_cost, 485);
  assert.deepEqual(added.cart.problems, ["Омлет: готовят с 05:00 до 16:00"]);
  const omelette = added.cart.items[2].cart_item_id;
  assert.equal((await call("set_cart_quantity", { cart_item_id: omelette, quantity: 0 })).cart.items.length, 2);
  assert.equal((await call("set_cart_quantity", { cart_item_id: added.cart.items[0].cart_item_id, quantity: 3 })).cart.items[0].quantity, 3);
  assert.match((await call("set_cart_quantity", { cart_item_id: "1", quantity: 1 })).error, /нет/);
  assert.deepEqual((await call("clear_cart")).cart, { items: [] });
});

test("the preview adds up like the site and places nothing", async (t) => {
  const { site, call, rpc, preview } = await readyToOrder(t);
  assert.equal(preview.items_sum, 3490);
  assert.equal(preview.delivery_cost, 485);
  assert.equal(preview.total, 3975);
  assert.equal(preview.delivery_time, "43 мин");
  assert.deepEqual([preview.place_name, preview.cutlery], ["Мосфильмовская", false]);
  assert.equal(preview.points_can_spend, 333);
  assert.deepEqual(preview.items[0], { name: "Ванильные сырники", options: ["Сметана", "Горный мёд"], comment: "погорячее", amount: "180г", quantity: 2, price: 1300, sum: 2600 });
  const spent = await call("checkout", { points: 300, cutlery: true, comment: "Без звонка", leave_at_door: true });
  assert.equal(spent.total, 3975 + 50 - 300);
  assert.deepEqual([spent.cutlery_cost, spent.points_spent, spent.order_comment, spent.points_earned], [50, 300, "Без звонка", undefined]);
  assert.match((await call("checkout", { points: 334 })).error, /не больше 333/);
  assert.equal(site.orders.length, 0);

  const { tools } = (await rpc("tools/list")).result;
  const order = tools.find((tool) => tool.name === "place_order");
  assert.deepEqual([order.annotations.destructiveHint, order.annotations.readOnlyHint], [true, false]);
  assert.ok(["items", "total", "address", "delivery_time"].every((name) => order.inputSchema.required.includes(name)), "the confirmation card shows the whole order");

  // Карточка в чате: под своим адресом и с фото самой Кофемании.
  const card = tools.filter((tool) => tool._meta?.ui);
  assert.deepEqual(card.map((tool) => tool.name), ["checkout"]);
  const [view] = (await rpc("resources/read", { uri: card[0]._meta.ui.resourceUri })).result.contents;
  assert.match(view.uri, /^ui:\/\/coffeemania\/order-preview-[0-9a-f]{10}$/);
  assert.deepEqual(view._meta.ui.csp.resourceDomains, ["https://imgs.coffeemania.ru", "https://coffeemania.ru", "https://assets.claude.ai"]);
  const { result } = await rpc("tools/call", { name: "checkout", arguments: {} });
  const { service, valid_until: _until, photos, ...rest } = result.structuredContent;
  assert.deepEqual(rest, JSON.parse(result.content[0].text));
  assert.equal(service, "Кофемания");
  assert.deepEqual(photos, ["https://imgs.coffeemania.ru/509/a/300x200.jpg", "https://imgs.coffeemania.ru/700/a/300x200.jpg"]);
});

test("a confirmed order is sent once as the site sends it; without a linked card the bank's page comes back", async (t) => {
  const { site, call, confirm } = await readyToOrder(t);
  const placed = await confirm();
  assert.equal(placed.order_id, "77");
  assert.equal(placed.to_pay, 3975);
  assert.equal(placed.paid, false);
  assert.equal(placed.payment_link, bank);
  assert.equal(placed.order_link, "https://coffeemania.ru/profile/orders/77");
  assert.match(placed.next, /НЕ оплачен/);
  assert.equal(placed.warning, undefined);
  assert.deepEqual(site.orders, [{
    restaurant: 31, "deliver-to-time": null, address: 5, "delivery-price": 48500, comments: "", name: "Анна", email: "a@b.test", phone: "+7(999)123-45-67", "delivery-type": 0, "payment-type": 1, "is-preorder": false, "postcard-text": "", "bonus-amount": 0, "bonus-received": 350,
    items: [{ "product-id": "509", "extra-ids": ["524"], "variant-id": "3820", comment: "погорячее", amount: 2 }, { "product-id": "700", "extra-ids": [], amount: 1 }],
    promocode: "", "need-bread": false, pribory: 0, person: null, "leave-at-the-door": false,
  }]);
  assert.match((await confirm()).error, /устарел/, "one preview places one order");
  assert.equal(site.orders.length, 1);

  const waiting = await call("order_status", { order_id: "77" });
  assert.deepEqual([waiting.paid, waiting.status, waiting.paid_sum], [false, "не оплачен", 3975]);
  assert.match(waiting.note, /Перейти к оплате/);
  Object.assign(site.history[0], { "payment-status": 1, status: "PROCESSING" });
  const paid = await call("order_status", { order_id: "77" });
  assert.deepEqual([paid.paid, paid.status, paid.note], [true, "готовим", undefined]);
  // Открытие оплаты может списать деньги: один раз на заказ, не ради статуса.
  assert.equal(site.requests.filter((item) => item.path === "/pay/index").length, 1);
  assert.equal((await call("order_history")).orders[0].items[0].product_id, "509");
});

test("the sign-in never leaves for the bank or the chat", async (t) => {
  for (const location of ["https://pay.bank.example/?back=TOKEN", "http://pay.bank.example/form", "https://coffeemania.ru/pay/error"]) {
    const { site, confirm } = await readyToOrder(t);
    site.payLocation = location;
    const placed = await confirm();
    assert.equal(placed.payment_link, undefined, location);
    assert.equal(placed.paid, false);
    assert.match(placed.next, /order_link/);
    assert.ok(!JSON.stringify(placed).includes(secret));
    assert.ok(site.requests.every((item) => item.host === "coffeemania.ru" && item.redirect === "manual" && /personal-assistant/.test(item.agent)));
  }
});

test("a linked card is charged once, and the answer says so only when Coffeemania confirms it", async (t) => {
  for (const mode of ["now", "slow"]) {
    const { site, confirm } = await readyToOrder(t);
    site.linkedCard = mode;
    const placed = await confirm();
    assert.deepEqual([placed.paid, placed.payment_link, placed.warning], [true, undefined, undefined], mode);
    assert.match(placed.next, /оплачен/);
    assert.match((await confirm()).error, /устарел/);
    assert.equal(site.charges, 1);
  }
  const { site, call, confirm } = await readyToOrder(t);
  site.linkedCard = "declined";
  const placed = await confirm();
  assert.equal(placed.paid, false);
  assert.match(placed.next, /не предлагайте платить ещё раз/);
  for (let index = 0; index < 3; index += 1) await call("order_status", { order_id: "77" });
  assert.equal(site.charges, 1, "asking about the order never pays for it");
});

test("anything that differs from the preview stops the order", async (t) => {
  const { site, call, confirm, preview } = await readyToOrder(t);
  assert.match((await confirm({ total: preview.total - 1 })).error, /не совпадают/);
  assert.match((await confirm({ address: "Другой адрес" })).error, /не совпадают/);
  assert.match((await confirm({ delivery_time: "20 мин" })).error, /не совпадают/);
  assert.match((await confirm({ items: preview.items.slice(1) })).error, /Состав/);
  assert.match((await confirm({ items: preview.items.map(({ comment: _c, ...item }) => item) })).error, /Состав/);
  site.checkout = { delivery: { restaurant: { id: 31 }, cost: 60000 } };
  assert.match((await confirm()).error, /изменились/);
  const fresh = await call("checkout");
  site.items[0].amount = 5;
  assert.match((await call("place_order", { preview_id: fresh.preview_id, items: fresh.items, total: fresh.total, address: fresh.address, delivery_time: fresh.delivery_time })).error, /изменились/);
  const late = await readyToOrder(t);
  late.site.clock += 11 * 60_000;
  assert.match((await late.confirm()).error, /устарел/);
  assert.equal(site.orders.length + late.site.orders.length, 0);
});

test("two simultaneous confirmations place one order, an unclear answer is never resent", async (t) => {
  const twice = await readyToOrder(t);
  const replies = await Promise.all([twice.confirm(), twice.confirm()]);
  assert.equal(replies.filter((item) => item.order_id).length, 1);
  assert.equal(twice.site.orders.length, 1);
  for (const reply of [new Error("socket hang up"), [502, "<html>"], [200, "<html>"], [200, {}]]) {
    const { site, confirm } = await readyToOrder(t);
    site.orderReply = reply;
    assert.match((await confirm()).error, /мог оформиться/);
    assert.match((await confirm()).error, /устарел/);
    assert.equal(site.orders.length, 1);
  }
  const refused = await readyToOrder(t);
  refused.site.orderReply = [422, { violations: [{ message: "Ресторан закрыт" }] }];
  assert.match((await refused.confirm()).error, /Кофемания отказала: Ресторан закрыт/);
});

test("a different sum from Coffeemania is named before the payment", async (t) => {
  const { site, confirm } = await readyToOrder(t);
  site.orderTotalShift = 10000;
  const placed = await confirm();
  assert.equal(placed.to_pay, 4075);
  assert.match(placed.warning, /4075 руб\. вместо 3975 руб\./);
  assert.match(placed.next, /оплата НЕ открыта/);
  assert.deepEqual([placed.paid, placed.payment_link], [false, undefined]);
  assert.ok(!site.requests.some((item) => item.path === "/pay/index"), "the employee agreed to another sum: it is not charged");
});

test("limits, breaks, hours and dishes that are gone", async (t) => {
  const { site, call } = await readyToOrder(t);
  const refused = async (pattern, args) => assert.match((await call("checkout", args)).error, pattern);
  site.items[1].amount = 9;
  await refused(/больше лимита/);
  site.items[1].amount = 1;
  site.checkout = { "min-order-sum": 500000 };
  await refused(/Минимальная сумма заказа — 5000/);
  site.checkout = { delivery: { restaurant: { id: 31 }, cost: 0, "cost-set-by-dispatcher": true } };
  await refused(/назначает оператор/);
  site.checkout = { "has-loyalty-error": true };
  await refused(/Баллы сейчас недоступны/, { points: 10 });
  site.checkout = { "receipt-items": [`/api/me/cart/items/${site.items[0].id}`] };
  await refused(/Борщ: Кофемания не включила/);
  site.checkout = { delivery: { restaurant: { id: 60 }, cost: 48500 } };
  assert.equal((await call("checkout")).place_name, "Белая площадь", "Coffeemania may send the order from another restaurant");
  site.checkout = {};

  site.clock += 2 * 60_000;
  site.limits = [{ date: "2027-01-01", "time-start": "00:00", "time-end": "13:30", message: "Принимаем заказы с 13:30." }];
  await refused(/Принимаем заказы с 13:30\. Выберите другое время/);
  const later = await call("checkout", { deliver_at: "2027-01-01T13:30" });
  assert.equal(later.delivery_time, "1 января, 13:30");
  const placed = await call("place_order", { preview_id: later.preview_id, items: later.items, total: later.total, address: later.address, delivery_time: later.delivery_time });
  assert.equal(placed.order_id, "77");
  assert.equal(site.orders[0]["deliver-to-time"], "2027-01-01T10:30:00.000Z");

  await call("set_delivery", { restaurant_id: "31" });
  await refused(/не отдаёт заказы: в этот день с 09:00 до 23:00/, { deliver_at: "2027-01-02T08:00" });
  await refused(/только доставку/, { deliver_at: "2027-01-02T12:00", leave_at_door: true });
  const pickup = await call("checkout", { deliver_at: "2027-01-02T12:00" });
  assert.deepEqual([pickup.delivery, pickup.delivery_cost, pickup.total, pickup.address], ["Заберёте сами", undefined, 3490, "ул. Мосфильмовская, д. 1"]);
});

test("no more than three orders an hour", async (t) => {
  const { site, call } = await readyToOrder(t);
  const place = async () => {
    const preview = await call("checkout");
    return call("place_order", { preview_id: preview.preview_id, items: preview.items, total: preview.total, address: preview.address, delivery_time: preview.delivery_time });
  };
  for (let index = 0; index < 3; index += 1) assert.equal((await place()).order_id, "77");
  assert.match((await place()).error, /Не больше 3 заказов/);
  assert.equal(site.orders.length, 3);
});

test("pure rules: hours, breaks, options, payment and photos", () => {
  const now = new Date("2027-01-01T10:00:00+03:00");
  const when = { type: "delivery", restaurantId: 31, at: now, now };
  assert.equal(unavailability(products.get(701), when), null);
  assert.equal(unavailability(products.get(703), { ...when, at: new Date("2027-01-02T10:00:00+03:00") }), null, "the stop list is for today only");
  assert.deepEqual(unavailability({ ...products.get(700), restaurants: [] }, when), { reason: "нет в этом ресторане", later: false });
  assert.equal(parseDeliverAt("", now), null);
  for (const [value, pattern] of [["завтра", /2027-01-02T13:30/], ["2027-01-01T13:31", /15 минут/], ["2027-01-01T10:30", /через час/], ["2027-01-04T10:00", /послезавтра/]]) assert.throws(() => parseDeliverAt(value, now), pattern);
  const limits = [{ date: "2027-01-01", "time-start": "12:00", "time-end": "13:30", message: "Перерыв" }];
  assert.equal(closedSlot(new Date("2027-01-01T11:45:00+03:00"), limits), null);
  assert.equal(closedSlot(new Date("2027-01-01T13:15:00+03:00"), limits), "Перерыв");
  assert.equal(closedSlot(new Date("2027-01-01T13:30:00+03:00"), limits), null);
  assert.equal(isOpen(restaurants[1], "pickup", new Date("2027-01-01T23:59:00+03:00")), true);
  const order = { id: 1, status: "AWAITING_PROCESSING", "payment-status": 0, "total-price": 100000, "bonus-amount": 200, "created-date": "2027-01-01T09:45:00+03:00" };
  assert.deepEqual(paymentState(order, now), { paid: false, canPay: true });
  assert.equal(paymentState(order, new Date("2027-01-01T10:20:00+03:00")).canPay, false, "the payment page works for 30 minutes");
  assert.deepEqual(paymentState({ ...order, "payment-status": 9 }, now), {}, "an unknown state is not guessed");
  assert.equal(orderView(order, now).paid_sum, 800);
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
  const { site, store, call, connect } = await signedIn(t);
  await call("set_delivery", { address_id: "5" });
  site.alive = false;
  assert.match((await call("get_cart")).error, /завершила вход.*npm|завершила вход.*login/s);
  assert.equal(await store.read(), null);
  assert.match((await call("status")).error, /не выполнен/);
  site.alive = true;
  await connect();
  assert.equal((await call("status")).place.type, "delivery");
});

test("without a sign-in every tool names the command", async (t) => {
  const { call, site } = await start(t);
  assert.match((await call("status")).error, /Войдите командой в терминале/);
  assert.equal(site.requests.length, 0);
});

test("a variant named like the dish is not repeated", () => {
  const juice = { id: 1, amount: 2, price: 120000, product: { id: 2, title: "Апельсиновый сок", weight: "175мл" }, variant: { title: "Апельсиновый сок", price: 60000 }, extras: [{ title: "Лёд" }] };
  assert.deepEqual(cartItem(juice), { cart_item_id: "1", product_id: "2", name: "Апельсиновый сок", options: ["Лёд"], quantity: 2, price: 1200, sum: 2400 });
});

test("words of the request are found in any order", () => {
  assert.ok(matches("Апельсиновый свежевыжатый сок", "сок апельсин"));
  assert.ok(matches("Мёд", "мед"));
  assert.ok(!matches("Раф апельсиновый", "сок апельсин"));
});
