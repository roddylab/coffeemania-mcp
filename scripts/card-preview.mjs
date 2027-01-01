import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

// Просмотр карточки заказа без ассистента и без входа в Кофеманию: npm run card.
// Страница ведёт себя как чат: отдаёт карточке тему и пример заказа. Блюда и
// цены из меню Кофемании, фото карточка загружает с её сайта, адрес вымышленный.
const port = Number(process.env.PORT) || 4180;
const pages = {
  "/": ["text/html", new URL("./card-preview.html", import.meta.url)],
  "/card": ["text/plain", new URL("../src/card/order-card.html", import.meta.url)],
};

createServer(async (request, response) => {
  const found = pages[new URL(request.url, "http://localhost").pathname];
  if (!found) return response.writeHead(404).end();
  return response.writeHead(200, { "Content-Type": `${found[0]}; charset=utf-8` }).end(await readFile(found[1]));
}).listen(port, "127.0.0.1", () => console.log(`Откройте http://127.0.0.1:${port}`));
