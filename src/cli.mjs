#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAccess } from "./access.mjs";
import { createCoffeemania } from "./coffeemania.mjs";
import { createHttpServer, parsePublicUrl } from "./http.mjs";
import { defaultLoginPort, signOut, startLogin } from "./login.mjs";
import { createMcpServer, serveStdio } from "./mcp.mjs";
import { cliPath, command, dataDir, nodePath } from "./paths.mjs";
import { createSessionStore } from "./session-store.mjs";
import { instructions, tools, views } from "./tools.mjs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const defaultMaxOrderRub = 10_000;
const store = createSessionStore(join(dataDir(), "session.json"));
const access = createAccess(join(dataDir(), "access.json"));
const print = (text = "") => process.stdout.write(`${text}\n`);

const help = `coffeemania-mcp ${version}

  login    войти в Кофеманию
  config   показать настройки для клиента MCP
  http     запустить сервер в интернете: для телефона и сайтов
  access   выдать новый код доступа к нему и отключить прежние подключения
  logout   выйти из Кофемании и удалить вход с этого компьютера

Без команды запускается сервер MCP через stdio: так его вызывает клиент рядом.

Переменные окружения:
  COFFEEMANIA_MAX_ORDER_RUB   наибольшая сумма одного заказа в рублях, обычно ${defaultMaxOrderRub}
  COFFEEMANIA_HOME            папка со входом, обычно ~/.coffeemania-mcp
  LOGIN_PORT                  порт страницы входа, обычно ${defaultLoginPort}
  PUBLIC_URL                  адрес для команды http, например https://kofe.example.com
  PORT, HOST                  где её слушать, обычно 8080 и 127.0.0.1`;

function showConfig() {
  const config = { mcpServers: { coffeemania: { command: nodePath(), args: [cliPath] } } };
  print(`Добавьте сервер в настройки вашего клиента MCP:\n\n${JSON.stringify(config, null, 2)}\n\nClaude Code и Codex подключают его командой:\n\nclaude mcp add --scope user coffeemania -- ${command()}\ncodex mcp add coffeemania -- ${command()}`);
}

function maxOrderRub() {
  const value = process.env.COFFEEMANIA_MAX_ORDER_RUB;
  if (!value) return defaultMaxOrderRub;
  const limit = Number(value);
  // Опечатка в лимите не должна молча его снимать или менять.
  if (!Number.isFinite(limit) || limit <= 0) throw new Error("COFFEEMANIA_MAX_ORDER_RUB: нужно число рублей больше нуля.");
  return limit;
}

const mcpServer = () => createMcpServer({ name: "coffeemania", title: "Кофемания", version, instructions, tools, views, context: createCoffeemania({ store, maxOrderRub: maxOrderRub() }) });

const commands = {
  async login() {
    const { url, done } = await startLogin({ store, port: Number(process.env.LOGIN_PORT || defaultLoginPort) });
    print(`Откройте в браузере страницу входа:\n\n${url}\n\nЖду вход. Прервать: Ctrl+C`);
    const account = await done;
    print(`\nГотово, вы вошли: ${account}.\nВход сохранён в ${store.path}. Он открывает ваш аккаунт Кофемании и оплату привязанной картой: никому не передавайте этот файл.\n`);
    showConfig();
  },
  config: showConfig,
  async logout() {
    const { removed, ended } = await signOut({ store });
    print(!removed ? "Входа на этом компьютере нет." : ended ? "Вы вышли из Кофемании, вход удалён с этого компьютера." : "Вход удалён с этого компьютера, но Кофемания не ответила и могла его не завершить.");
  },
  async access() {
    const code = await access.reset();
    print(`Код доступа:\n\n${code}\n\nСохраните его в менеджере паролей, второй раз он не покажется. Кто его знает, тот может заказывать от вашего имени.\nПрежние подключения отключены: подключите клиенты заново.`);
  },
  async http() {
    if (!process.env.PUBLIC_URL) throw new Error("PUBLIC_URL: укажите адрес сервера, например https://kofe.example.com");
    const publicUrl = parsePublicUrl(process.env.PUBLIC_URL);
    if (!await access.ready()) throw new Error("Сначала получите код доступа: npm run access");
    const port = Number(process.env.PORT || 8080);
    const host = process.env.HOST || "127.0.0.1";
    const http = createHttpServer({ server: mcpServer(), access, publicUrl });
    await new Promise((resolve, reject) => http.once("error", reject).listen(port, host, resolve));
    print(`Сервер слушает ${host}:${port}. Адрес для клиентов: ${publicUrl}/mcp`);
  },
  async serve() {
    await serveStdio(mcpServer());
  },
};

const [name = "serve"] = process.argv.slice(2);
if (["help", "--help", "-h"].includes(name)) print(help);
else if (["--version", "-v"].includes(name)) print(version);
else if (!Object.hasOwn(commands, name)) {
  console.error(`Нет команды «${name}».\n\n${help}`);
  process.exitCode = 1;
} else {
  try {
    await commands[name]();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
