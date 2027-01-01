import { createHash, randomBytes } from "node:crypto";
import { CoffeemaniaError } from "./client.mjs";
import { cartItem, closedSlot, compact, hoursOf, isOpen, momentText, orderLink, parseDeliverAt, payable, paymentState, photoOf, plain } from "./rules.mjs";

// Заказ в Кофемании. Как и на сайте, сначала создаётся заказ, затем открывается
// оплата: пользователь платит сам на странице банка. Карту, привязанную в
// приложении, сайт не видит (проверено на заказе 01.01.2027), но если он всё же
// спишет деньги сам, ответ это скажет. Данные карты через программу не проходят.
// Поэтому подтверждение заказа — это и согласие на оплату: заказ уходит только
// по одноразовому предпросмотру, который пользователь подтвердил, а перед
// отправкой программа заново спрашивает Кофеманию и сверяет состав, адрес и
// суммы.

const previewTtlMs = 10 * 60 * 1000;
const hourMs = 60 * 60 * 1000;
const maxOrdersPerHour = 3;
const onlineCard = 1;
const maxCommentLength = 500;
const payMethod = "оплата по ссылке банка";
const paymentPolls = 4;

const sameSum = (a, b) => Math.abs(a - b) < 0.005;
const rub = (value) => `${value} руб.`;

// Состав словами, как его видит пользователь: название, варианты, пожелание и
// количество.
export function contentsKey(items) {
  return (items || []).map((item) => JSON.stringify([plain(item.name), (item.options || []).map(plain).sort(), plain(item.comment), Number(item.quantity)])).sort().join("\n");
}

function fingerprint(items) {
  const lines = items.map((item) => JSON.stringify([item.id, item.product?.id, item.variant?.id ?? null, (item.extras || []).map((extra) => String(extra.id)).sort(), plain(item.comment), item.amount, item.price])).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

// call — запрос к Кофемании, place и placeView — куда везти, cart, quote и
// problemsOf — корзина, расчёт сайта и чего нет в наличии, timeLimits —
// перерывы в приёме заказов, startPayment — открыть оплату.
export function createOrders({ maxOrderRub, pollDelayMs = 2000, now, call, place, placeView, cart, quote, problemsOf, timeLimits, startPayment }) {
  // Живут в памяти процесса: после перезапуска предпросмотр делается заново.
  let current = null;
  let ordered = [];

  function ordersLastHour() {
    ordered = ordered.filter((at) => at > now().getTime() - hourMs);
    return ordered;
  }

  async function summary({ deliverAt, points, cutlery }) {
    const at = parseDeliverAt(deliverAt, now());
    const target = await place();
    const { items } = await cart();
    if (!items.length) throw new CoffeemaniaError("Корзина пуста.");
    const closed = closedSlot(at || now(), await timeLimits(target.type));
    if (closed) throw new CoffeemaniaError(`${closed} Выберите другое время (deliver_at).`);
    if (target.type === "pickup" && !isOpen(target.restaurant, "pickup", at || now())) {
      const hours = hoursOf(target.restaurant, "pickup", at || now());
      throw new CoffeemaniaError(`Ресторан «${plain(target.restaurant.title)}» в это время не отдаёт заказы${hours ? `: в этот день с ${hours.from} до ${hours.to}` : ""}.`);
    }
    const found = await quote({ items, target, points, at });
    const view = placeView({ ...target, restaurant: found.restaurant });
    const problems = [...problemsOf(items, { ...target, restaurant: found.restaurant }, at), ...found.left.map((name) => `${name}: Кофемания не включила в расчёт`)];
    if (problems.length) throw new CoffeemaniaError(`Оформить пока нельзя: ${[...new Set(problems)].join("; ")}. Замените или уберите эти блюда.`);
    if (found.minSum > found.itemsSum) throw new CoffeemaniaError(`Минимальная сумма заказа — ${rub(found.minSum)}, в корзине ${rub(found.itemsSum)}`);
    if (found.deliveryCost == null) throw new CoffeemaniaError("Стоимость доставки на этот адрес назначает оператор. Оформите этот заказ на сайте или в приложении Кофемании.");
    if (points && !found.loyalty) throw new CoffeemaniaError("Баллы сейчас недоступны: оформите заказ без них или попробуйте позже.");
    if (points > found.maxPoints) throw new CoffeemaniaError(`На этот заказ можно списать не больше ${found.maxPoints} баллов.`);
    const cutleryCost = cutlery ? found.cutleryCost : 0;
    const total = Math.max(0, Math.round((found.itemsSum + found.deliveryCost + cutleryCost - found.discount - points) * 100) / 100);
    return {
      at, target, items, found, view, cutleryCost, total,
      contents: items.map(cartItem),
      time: at ? momentText(at) : found.minutes ? `${found.minutes} мин` : "как можно скорее",
      key: JSON.stringify([fingerprint(items), found.restaurant.id, view.address, view.courier_comment || "", found.deliveryCost, found.discount, cutleryCost, total]),
    };
  }

  // Оплата могла пройти и без страницы банка: спрашиваем сам заказ.
  async function isPaid(orderId, polls) {
    for (let attempt = 0; attempt < polls; attempt += 1) {
      const order = await call("GET", `me/orders/${orderId}`).catch(() => null);
      if (order && paymentState(order, now()).paid) return true;
      if (attempt + 1 < polls) await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    }
    return false;
  }

  return {
    async preview({ deliverAt = null, points = 0, cutlery = false, bread = false, comment = "", leaveAtDoor = false }) {
      const request = { deliverAt, points, cutlery, bread, comment: plain(comment).slice(0, maxCommentLength), leaveAtDoor };
      const result = await summary(request);
      const { found, view, contents, total } = result;
      if (leaveAtDoor && view.type === "pickup") throw new CoffeemaniaError("Оставить у двери можно только доставку.");
      if (total > maxOrderRub) throw new CoffeemaniaError(`Заказ на ${rub(total)} больше лимита ${rub(maxOrderRub)} Оформите его на сайте или в приложении Кофемании.`);
      const id = randomBytes(12).toString("base64url");
      const expiresAt = now().getTime() + previewTtlMs;
      // Новый предпросмотр отменяет прежний.
      current = { id, request, key: result.key, contents: contentsKey(contents), total, address: view.address, time: result.time, expiresAt };
      const preview = compact({
        preview_id: id,
        place_name: view.restaurant,
        items: contents.map(({ cart_item_id: _line, product_id: _product, ...item }) => item),
        items_sum: found.itemsSum,
        discount: found.discount || null,
        delivery: view.type === "pickup" ? "Заберёте сами" : "Доставка",
        delivery_time: result.time,
        delivery_cost: view.type === "pickup" ? null : found.deliveryCost,
        cutlery_cost: result.cutleryCost || null,
        points_spent: points || null,
        total,
        address: view.address,
        courier_comment: view.courier_comment,
        order_comment: request.comment,
        card: payMethod,
        cutlery,
        bread: bread || null,
        leave_at_door: leaveAtDoor || null,
        points_can_spend: found.loyalty && found.maxPoints > points ? found.maxPoints : null,
        points_earned: points ? null : found.earnedPoints || null,
        valid_minutes: previewTtlMs / 60_000,
      });
      return { preview, validUntil: new Date(expiresAt).toISOString(), photos: result.items.map((item) => photoOf(item.product)) };
    },

    async order({ previewId, items, total, address, deliveryTime }) {
      const preview = current;
      if (!preview || preview.id !== previewId || preview.expiresAt <= now().getTime()) throw new CoffeemaniaError("Предпросмотр устарел. Вызовите checkout, покажите пользователю новый итог и получите согласие ещё раз.");
      // То, что пользователь видит в карточке подтверждения, обязано совпадать с
      // тем, что будет заказано, включая каждую позицию.
      if (contentsKey(items) !== preview.contents) throw new CoffeemaniaError("Состав не совпадает с предпросмотром. Передайте items из ответа checkout: название, варианты, пожелание и количество каждой позиции.");
      if (!sameSum(total, preview.total) || plain(address) !== preview.address || plain(deliveryTime) !== preview.time) throw new CoffeemaniaError("Сумма, адрес или время не совпадают с предпросмотром. Передайте их точно как в ответе checkout.");
      if (ordersLastHour().length >= maxOrdersPerHour) throw new CoffeemaniaError(`Не больше ${maxOrdersPerHour} заказов в час. Оформите заказ на сайте или в приложении Кофемании.`);
      current = null;
      const { request } = preview;
      const fresh = await summary(request);
      if (fresh.key !== preview.key) throw new CoffeemaniaError("Корзина, цена, адрес или доставка изменились после предпросмотра, заказ не отправлен. Вызовите checkout ещё раз.");
      const profile = await call("GET", "me/profile");
      if (!profile?.phone) throw new CoffeemaniaError("В аккаунте Кофемании нет телефона для заказа. Оформите заказ на сайте или в приложении.");
      // Попытка засчитывается до отправки, повтора нет.
      ordered.push(now().getTime());
      const unclear = "Кофемания не подтвердила заказ, но он мог оформиться. Не отправляйте его снова: проверьте order_history или приложение.";
      const { found, target } = fresh;
      let created;
      try {
        created = await call("POST", "me/orders", {
          body: {
            restaurant: found.restaurant.id,
            "deliver-to-time": fresh.at ? fresh.at.toISOString() : null,
            ...(target.address ? { address: target.address.id } : {}),
            "delivery-price": Math.round(found.deliveryCost * 100),
            comments: request.comment,
            name: profile["first-name"] || profile["last-name"] || "",
            email: profile.email || "",
            phone: profile.phone,
            "delivery-type": target.type === "pickup" ? 1 : 0,
            "payment-type": onlineCard,
            "is-preorder": false,
            "postcard-text": "",
            "bonus-amount": request.points,
            "bonus-received": request.points ? null : found.earnedPoints || null,
            items: fresh.items.map((item) => ({
              "product-id": String(item.product.id),
              "extra-ids": (item.extras || []).map((extra) => String(extra.id)),
              ...(item.variant ? { "variant-id": String(item.variant.id) } : {}),
              ...(item.comment ? { comment: String(item.comment) } : {}),
              amount: item.amount,
            })),
            promocode: "",
            "need-bread": request.bread,
            pribory: request.cutlery ? 1 : 0,
            person: null,
            "leave-at-the-door": request.leaveAtDoor,
          },
        });
      } catch (error) {
        if (error.code === "unavailable" || (error.status >= 200 && error.status < 300)) throw new CoffeemaniaError(unclear, "unavailable");
        throw error;
      }
      if (!created?.id) throw new CoffeemaniaError(unclear, "unavailable");
      const toPay = Number.isFinite(created["total-price"]) ? payable(created) : fresh.total;
      const changed = !sameSum(toPay, fresh.total);
      const reply = { order_id: String(created.id), to_pay: toPay, order_link: orderLink(created.id) };
      if (toPay === 0) return { ...reply, paid: true, next: "Заказ создан, доплачивать не нужно." };
      // Сотрудник согласился на другую сумму: её не списываем.
      if (changed) return { ...reply, paid: false, warning: `Кофемания назвала другую сумму: ${rub(toPay)} вместо ${rub(fresh.total)}`, next: "Заказ создан, но оплата НЕ открыта из-за другой суммы. Скажите об этом пользователю: если он согласен, пусть сам оплатит по order_link кнопкой «Перейти к оплате» в течение 30 минут." };
      const paymentLink = await startPayment(created.id);
      const paid = await isPaid(created.id, paymentLink ? 1 : paymentPolls);
      if (paid) return { ...reply, paid: true, next: "Заказ создан и оплачен." };
      if (paymentLink) return { ...reply, paid: false, payment_link: paymentLink, next: "Заказ создан, но НЕ оплачен: банк ждёт пользователя. Дайте ему payment_link, оплатить нужно в течение 30 минут, иначе заказ не начнут готовить. Прошла ли оплата, покажет order_status." };
      return { ...reply, paid: false, next: "Заказ создан, оплата пока не подтвердилась: она могла пройти позже. Проверьте order_status через минуту; пока он не ответит, не предлагайте платить ещё раз. Если заказ останется неоплаченным, пользователь заплатит сам по order_link." };
    },
  };
}
