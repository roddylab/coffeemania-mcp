import { createHash, randomBytes } from "node:crypto";
import { CoffeemaniaError } from "./client.mjs";
import { appTime, cartItem, compact, hoursOf, isOpen, modifiersOf, momentText, orderLink, parseDeliverAt, photoOf, plain, rubles } from "./rules.mjs";

// Заказ в Кофемании, как в приложении: создаётся заказ, затем отдельным
// запросом он оплачивается картой, привязанной в приложении. Номер карты
// программа не видит: только последние цифры и её номер в Кофемании. Заказ уходит
// по одноразовому предпросмотру, который пользователь подтвердил вместе с картой
// и суммой; перед отправкой программа заново спрашивает Кофеманию, а перед
// оплатой сверяет созданный заказ. Неоплаченный заказ Кофемания не готовит и сама
// отменяет примерно через 20 минут.

const previewTtlMs = 10 * 60 * 1000;
const hourMs = 60 * 60 * 1000;
const slotMs = 15 * 60 * 1000;
const maxOrdersPerHour = 3;
const byCard = 1;
const paymentPolls = 6;
const historyChecks = 3;
// Часы компьютера и Кофемании могут немного расходиться.
const clockSkewMs = 30 * 1000;
const termsUrl = "https://coffeemania.ru/rules/offer";

const sameSum = (a, b) => Math.abs(a - b) < 0.005;
const rub = (value) => `${value} руб.`;

// Состав словами, как его видит пользователь: название, варианты, пожелание и
// количество.
export function contentsKey(items) {
  return (items || []).map((item) => JSON.stringify([plain(item.name), (item.options || []).map(plain).sort(), plain(item.comment), Number(item.quantity)])).sort().join("\n");
}

const lineKey = (item) => JSON.stringify([String(item.sku), modifiersOf(item).map(({ sku, count }) => `${sku}x${count}`).sort(), plain(item.comment), item.count]);

function fingerprint(items) {
  const lines = items.map((item) => `${item.id} ${lineKey(item)} ${item.amount} ${item.total}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

// «VISA 1234»: так карту узнаёт пользователь.
export const cardLabel = (card) => [plain(card.card_type), String(card.masked_pan || "").replace(/\D/g, "").slice(-4)].filter(Boolean).join(" ") || "карта";

// call — запрос к приложению, place и placeView — куда везти, cart, quote и
// problemsOf — корзина, расчёт приложения и чего нет в наличии, departmentOf и
// methodOf — как приложение называет ресторан и способ, menuOf — меню
// ресторана, из него фото.
export function createOrders({ maxOrderRub, pollDelayMs = 2000, now, call, place, placeView, cart, quote, problemsOf, departmentOf, methodOf, menuOf }) {
  // Живут в памяти процесса: после перезапуска предпросмотр делается заново.
  let current = null;
  let ordered = [];

  function ordersLastHour() {
    ordered = ordered.filter((at) => at > now().getTime() - hourMs);
    return ordered;
  }

  // Карты из приложения; последняя использованная — первой.
  async function cardFor(cardId) {
    const cards = ((await call("GET", "sber/card/")) || []).filter((card) => card?.id && !card.is_sbp).sort((a, b) => Number(Boolean(b.is_latest)) - Number(Boolean(a.is_latest)));
    if (!cards.length) throw new CoffeemaniaError("К аккаунту не привязана карта. Пользователь привязывает её сам в приложении Кофемании, после этого вызовите checkout снова.");
    const card = cardId ? cards.find((item) => String(item.id) === String(cardId)) : cards[0];
    if (!card) throw new CoffeemaniaError(`Такой карты в аккаунте нет. Есть: ${cards.map((item) => `${cardLabel(item)} (card_id ${item.id})`).join(", ")}.`);
    return { card, others: cards.filter((item) => item !== card) };
  }

  async function summary({ deliverAt, points, cutlery, bread, leaveAtDoor, cardId }) {
    const target = await place();
    const { items = [] } = await cart();
    if (!items.length) throw new CoffeemaniaError("Корзина пуста.");
    const found = await quote(target);
    const at = parseDeliverAt(deliverAt, found.slots);
    if (!at && found.closed) throw new CoffeemaniaError(`Сейчас заказать нельзя: ${found.closed}. Выберите другое время (deliver_at).`);
    if (target.type === "pickup" && !isOpen(found.restaurant, "pickup", at || now())) {
      const hours = hoursOf(found.restaurant, "pickup", at || now());
      throw new CoffeemaniaError(`Ресторан «${plain(found.restaurant.title)}» в это время не отдаёт заказы${hours ? `: в этот день с ${hours.from} до ${hours.to}` : ""}.`);
    }
    const view = placeView({ ...target, restaurant: found.restaurant });
    const problems = await problemsOf(items, target, found, at);
    if (problems.length) throw new CoffeemaniaError(`Оформить пока нельзя: ${[...new Set(problems)].join("; ")}. Замените или уберите эти блюда либо выберите другое время.`);
    if (found.minSum > found.items) throw new CoffeemaniaError(`Минимальная сумма заказа — ${rub(rubles(found.minSum))}, в корзине ${rub(rubles(found.items))}`);
    if (found.delivery == null) throw new CoffeemaniaError("Стоимость доставки на этот адрес назначает оператор. Оформите этот заказ в приложении Кофемании.");
    if (points > found.maxPoints) throw new CoffeemaniaError(found.maxPoints ? `На этот заказ можно списать не больше ${found.maxPoints} баллов.` : "Сейчас списать баллы нельзя: оформите заказ без них.");
    const { card, others } = await cardFor(cardId);
    const cutleryCost = cutlery ? found.cutlery : 0;
    const breadCost = bread ? found.bread : 0;
    const total = rubles(Math.max(0, found.items + found.delivery + cutleryCost + breadCost - found.discount - points * 100));
    return {
      at, target, items, found, view, card, others, cutleryCost, breadCost, total,
      contents: items.map(cartItem),
      time: at ? momentText(at) : found.minutes ? `${found.minutes} мин` : "как можно скорее",
      // Оценка времени меняется каждую минуту и заказ не останавливает.
      key: JSON.stringify([fingerprint(items), departmentOf(found.restaurant), target.address?.pk ?? null, view.address, view.courier_comment || "", found.delivery, found.discount, cutleryCost, breadCost, total, card.id, leaveAtDoor]),
    };
  }

  // Чем созданный заказ отличается от подтверждённого. Такой заказ не
  // оплачивается.
  function differences(created, { target, found, items, at, total }, { points, leaveAtDoor }, deliveryTime) {
    const info = created.delivery_info || {};
    const pickup = target.type === "pickup";
    const toPay = rubles((created.amount_with_discount || 0) - points * 100);
    const list = [];
    if (!Number.isFinite(created.amount_with_discount) || !sameSum(toPay, total)) list.push(`сумма ${rub(toPay)} вместо ${rub(total)}`);
    if (Boolean(info.method?.isPickup) !== pickup) list.push("другой способ получения");
    if (info.deliveryServiceUnit !== departmentOf(found.restaurant)) list.push(`другой ресторан вместо «${plain(found.restaurant.title)}»`);
    if (!pickup && created.address !== target.address.pk) list.push("другой адрес");
    if (!pickup && Boolean(info.leaveAtTheDoor) !== leaveAtDoor) list.push(leaveAtDoor ? "не отмечено «оставить у двери»" : "отмечено «оставить у двери»");
    if ((created.items || []).map(lineKey).sort().join() !== items.map(lineKey).sort().join()) list.push("другой состав");
    const due = appTime(info.deliveryDate);
    const onTime = at ? created.is_asap === false && (due ? Math.abs(due - at) <= slotMs : created.options?.delivery_time === deliveryTime) : created.is_asap !== false;
    if (!onTime) list.push("другое время");
    return list;
  }

  // Кофемания не подтвердила создание заказа. Ищем его в истории: пользователь
  // должен узнать, есть ли заказ, а не гадать. Сам заказ не повторяется и
  // найденный не оплачивается. Код ответа пишется в вывод программы, без данных заказа.
  async function unconfirmed(status, attemptAt) {
    console.error(`Coffeemania order not confirmed: ${status ? `status ${status}` : "no answer"}`);
    const answer = status ? `ошибкой ${status}` : "молчанием";
    for (let attempt = 0; attempt < historyChecks; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
      const list = await call("GET", "order/", { query: { page: 1 } }).then((page) => page?.results || null, () => null);
      if (!list) continue;
      const found = list.find((order) => appTime(order.created)?.getTime() > attemptAt - clockSkewMs);
      if (found) return { order_id: String(found.pk), number: String(found.order_number), paid: Boolean(found.is_paid), order_link: orderLink(found.order_number), warning: `Кофемания ответила ${answer}, но заказ создан.`, next: found.is_paid ? "Заказ есть в истории и оплачен." : "Программа этот заказ не оплачивала. Не заказывайте снова: пользователь может оплатить его сам в приложении Кофемании в течение 20 минут, иначе он отменится." };
      if (attempt + 1 === historyChecks) throw new CoffeemaniaError(`Заказ не создан, деньги не списаны: Кофемания ответила на него ${answer}, и в истории заказа нет. Сами не повторяйте. Корзина собрана и ждёт в приложении Кофемании: пользователь может открыть её там и оплатить той же картой.${status ? "" : " Ответа не было, поэтому перед этим пусть проверит, не появился ли заказ в приложении."}`, "unavailable");
    }
    throw new CoffeemaniaError(`Кофемания ответила на заказ ${answer}, и проверить историю не удалось: он мог оформиться. Не отправляйте его снова: проверьте order_history или приложение.`, "unavailable");
  }

  async function paidState(created) {
    await call("GET", `order/payment/check/${created.order_number}/`).catch(() => null);
    for (let attempt = 0; attempt < paymentPolls; attempt += 1) {
      const order = await call("GET", `order/${created.pk}/`).catch(() => null);
      if (order?.is_paid) return true;
      if (attempt + 1 < paymentPolls) await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    }
    return false;
  }

  return {
    async preview({ deliverAt = null, points = 0, cutlery = false, bread = false, leaveAtDoor = false, cardId = null }) {
      const request = { deliverAt, points, cutlery, bread, leaveAtDoor, cardId };
      const result = await summary(request);
      const { found, view, contents, total, card } = result;
      if (leaveAtDoor && view.type === "pickup") throw new CoffeemaniaError("Оставить у двери можно только доставку.");
      if (total > maxOrderRub) throw new CoffeemaniaError(`Заказ на ${rub(total)} больше лимита ${rub(maxOrderRub)} Оформите его в приложении Кофемании.`);
      const id = randomBytes(12).toString("base64url");
      const expiresAt = now().getTime() + previewTtlMs;
      // Новый предпросмотр отменяет прежний.
      current = { id, request: { ...request, cardId: card.id }, key: result.key, contents: contentsKey(contents), total, address: view.address, time: result.time, card: cardLabel(card), expiresAt };
      const preview = compact({
        preview_id: id,
        place_name: view.restaurant,
        items: contents.map(({ cart_item_id: _line, product_id: _product, ...item }) => item),
        items_sum: rubles(found.items),
        discount: rubles(found.discount) || null,
        delivery: view.type === "pickup" ? "Заберёте сами" : "Доставка",
        delivery_time: result.time,
        delivery_cost: view.type === "pickup" ? null : rubles(found.delivery),
        cutlery_cost: rubles(result.cutleryCost) || null,
        points_spent: points || null,
        total,
        address: view.address,
        courier_comment: view.courier_comment,
        card: cardLabel(card),
        other_cards: result.others.map((item) => ({ card_id: String(item.id), card: cardLabel(item) })),
        cutlery,
        bread: bread || null,
        leave_at_door: leaveAtDoor || null,
        points_can_spend: found.maxPoints > points ? found.maxPoints : null,
        points_earned: points ? null : found.earnedPoints || null,
        terms: termsUrl,
        valid_minutes: previewTtlMs / 60_000,
      });
      const { bySku } = await menuOf(found.restaurant);
      return { preview, validUntil: new Date(expiresAt).toISOString(), photos: result.items.map((item) => photoOf(bySku.get(String(item.sku)))) };
    },

    async order({ previewId, items, total, address, deliveryTime, card }) {
      const preview = current;
      if (!preview || preview.id !== previewId || preview.expiresAt <= now().getTime()) throw new CoffeemaniaError("Предпросмотр устарел. Вызовите checkout, покажите пользователю новый итог и получите согласие ещё раз.");
      // То, что пользователь видит в карточке подтверждения, обязано совпадать с
      // тем, что будет заказано, включая каждую позицию.
      if (contentsKey(items) !== preview.contents) throw new CoffeemaniaError("Состав не совпадает с предпросмотром. Передайте items из ответа checkout: название, варианты, пожелание и количество каждой позиции.");
      if (!sameSum(total, preview.total) || plain(address) !== preview.address || plain(deliveryTime) !== preview.time || plain(card) !== preview.card) throw new CoffeemaniaError("Сумма, адрес, время или карта не совпадают с предпросмотром. Передайте их точно как в ответе checkout.");
      if (ordersLastHour().length >= maxOrdersPerHour) throw new CoffeemaniaError(`Не больше ${maxOrdersPerHour} заказов в час. Оформите заказ в приложении Кофемании.`);
      current = null;
      const { request } = preview;
      const fresh = await summary(request);
      if (fresh.key !== preview.key) throw new CoffeemaniaError("Корзина, цена, адрес, доставка или карта изменились после предпросмотра, заказ не отправлен. Вызовите checkout ещё раз.");
      const { found, target } = fresh;
      const profile = await call("GET", "auth/me/");
      if (!profile?.username) throw new CoffeemaniaError("В аккаунте Кофемании нет телефона для заказа. Оформите заказ в приложении.");
      const documents = await call("GET", "refs/documents/");
      // Ресторан, адрес и приборы заказ берёт из корзины приложения, а ресторан
      // и адрес закрепляет за ней расчёт (order/pre/check/), поэтому он идёт
      // последним. POST cart/ здесь нельзя: он сбрасывает ресторан на
      // ресторан по умолчанию.
      await call("PATCH", "cart/", { query: { cart_type: "regular" }, body: { is_need_cutlery: request.cutlery, is_need_bread: request.bread } });
      const last = await quote(target);
      const seated = await cart();
      const moved = seated.delivery_from?.pk !== departmentOf(found.restaurant) || seated.delivery_type !== methodOf(target.type) || (target.address && seated.address !== target.address.pk);
      if (moved) throw new CoffeemaniaError("Кофемания не закрепила за корзиной выбранный ресторан или адрес, заказ не отправлен и деньги не списаны. Вызовите checkout ещё раз; если повторится, пусть пользователь закажет в приложении Кофемании.");
      if (fingerprint(seated.items || []) !== fingerprint(fresh.items) || last.delivery !== found.delivery || last.discount !== found.discount) throw new CoffeemaniaError("Корзина или цена изменились после предпросмотра, заказ не отправлен. Вызовите checkout ещё раз.");
      const deliveryTimeText = fresh.at ? `${request.deliverAt}:00` : "";
      // Попытка засчитывается до отправки, повтора нет.
      const attemptAt = now().getTime();
      ordered.push(attemptAt);
      let created;
      try {
        created = await call("POST", "order/", {
          body: {
            cart_type: "regular",
            delivery_type: methodOf(target.type),
            ...(target.address ? { address: target.address.pk } : {}),
            delivery_time: deliveryTimeText,
            analytics_estimated_delivery_time: fresh.at ? "" : `через ${fresh.time}`,
            client_name: [profile.first_name, profile.last_name].map(plain).filter(Boolean).join(" "),
            phone_number: profile.username,
            email: profile.email || "",
            payment_delivery: true,
            loyalty_amount: request.points,
            wallet_amount: 0,
            change_from: 0,
            guest_count: 0,
            contact_me: true,
            need_cutlery: request.cutlery,
            need_bread: request.bread,
            leave_it_at_the_door: request.leaveAtDoor,
            is_ordered_from_airport_interface: false,
            consents: { document_set_id: documents.document_set_id, order_terms: true },
          },
        });
      } catch (error) {
        if (error.code === "unavailable" || (error.status >= 200 && error.status < 300)) return unconfirmed(error.status, attemptAt);
        throw error;
      }
      if (!created?.pk || !created.order_number) return unconfirmed(200, attemptAt);
      const reply = { order_id: String(created.pk), number: String(created.order_number), to_pay: fresh.total, card: preview.card, order_link: orderLink(created.order_number) };
      const inApp = "Заплатить пользователь может сам в приложении Кофемании в течение 20 минут; без оплаты заказ не начнут готовить, и он отменится сам.";
      const changed = differences(created, fresh, request, deliveryTimeText);
      // Пользователь согласился на другой заказ: этот не оплачиваем.
      if (changed.length) return { ...reply, to_pay: rubles((created.amount_with_discount || 0) - request.points * 100), paid: false, warning: `Кофемания создала не то, что подтверждено: ${changed.join(", ")}.`, next: `Заказ создан, но НЕ оплачен: деньги не списаны. Скажите об этом пользователю. ${inApp}` };
      if (fresh.total === 0) return { ...reply, paid: Boolean(created.is_paid) || await paidState(created), next: "Заказ создан, доплачивать не нужно." };
      // Списание: один запрос на заказ, повтора нет.
      let bankLink = null;
      let refusal = null;
      try {
        const payment = await call("POST", `order/${created.pk}/pay/`, { body: { payment_provider: found.provider, payment_type: byCard, card_id: fresh.card.id, require_card_binding: false, email: profile.email || "" } });
        const url = payment?.payment?.payment_url || payment?.payment_url;
        bankLink = typeof url === "string" && url.startsWith("https://") ? url : null;
      } catch (error) {
        // Заказ уже создан: пользователь должен узнать о нём при любом отказе.
        if (error.code !== "unavailable") refusal = error.message;
      }
      if (!refusal && !bankLink && await paidState(created)) return { ...reply, paid: true, next: `Заказ создан и оплачен картой ${preview.card}.` };
      if (bankLink) return { ...reply, paid: false, payment_link: bankLink, next: "Заказ создан, но НЕ оплачен: банк просит подтвердить платёж. Дайте пользователю payment_link, подтвердить нужно в течение 20 минут. Прошла ли оплата, покажет order_status." };
      if (refusal) return { ...reply, paid: false, warning: refusal, next: `Заказ создан, но НЕ оплачен: карта ${preview.card} не принята. ${inApp}` };
      return { ...reply, paid: false, next: "Заказ создан, оплата пока не подтвердилась: она могла пройти позже. Проверьте order_status через минуту; пока он не ответит, не предлагайте платить ещё раз." };
    },
  };
}
