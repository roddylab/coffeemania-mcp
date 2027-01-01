import { createInterface } from "node:readline";

// Протокол MCP (Model Context Protocol). Через stdio каждая строка ввода и
// вывода — одно сообщение JSON-RPC, через HTTP его несёт src/http.mjs. Сервер объявляет инструменты и карточку для
// чата (ресурс ui:// расширения MCP Apps).

export const supportedProtocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const viewMimeType = "text/html;profile=mcp-app";

// Больше символов в одном ответе принимают не все клиенты.
const maxTextLength = 120_000;

// Понятная модели ошибка. Остальные ошибки считаются сбоем программы.
export class ToolError extends Error {}

// Ответ с карточкой: text читает модель, structured — данные карточки. Часть
// клиентов отдаёт модели structured вместо текста, поэтому в нём есть всё, что
// есть в тексте.
export class ToolView {
  constructor(text, structured) {
    this.text = text;
    this.structured = structured;
  }
}

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

// Проверка аргументов по той части JSON Schema, которой описаны инструменты.
// Лишние поля отклоняются: опечатка в имени параметра не должна молча менять
// смысл вызова.
export function validateArguments(schema, value, path = "arguments") {
  const actual = typeOf(value);
  if (schema.type !== actual && !(schema.type === "number" && actual === "integer")) return `${path}: ожидается ${schema.type}`;
  if (schema.type === "object") {
    const properties = schema.properties || {};
    for (const key of schema.required || []) if (value[key] === undefined) return `${path}.${key}: обязательный параметр`;
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key)) return `${path}.${key}: неизвестный параметр`;
      const problem = item === undefined ? null : validateArguments(properties[key], item, `${path}.${key}`);
      if (problem) return problem;
    }
  }
  if (schema.type === "string") {
    if (schema.enum && !schema.enum.includes(value)) return `${path}: одно из ${schema.enum.join(", ")}`;
    if (schema.maxLength && value.length > schema.maxLength) return `${path}: не длиннее ${schema.maxLength} символов`;
  }
  if (schema.type === "integer" || schema.type === "number") {
    if (schema.minimum != null && value < schema.minimum) return `${path}: не меньше ${schema.minimum}`;
    if (schema.maximum != null && value > schema.maximum) return `${path}: не больше ${schema.maximum}`;
  }
  if (schema.type === "array") {
    if (schema.maxItems != null && value.length > schema.maxItems) return `${path}: не больше ${schema.maxItems} элементов`;
    for (const [index, item] of value.entries()) {
      const problem = validateArguments(schema.items, item, `${path}[${index}]`);
      if (problem) return problem;
    }
  }
  return null;
}

function textOf(output) {
  const text = JSON.stringify(output, null, 1);
  return text.length <= maxTextLength ? text : `${text.slice(0, maxTextLength)}\n\n[Ответ обрезан. Сузьте запрос или уменьшите limit.]`;
}

// Инструмент: { name, title, description, inputSchema, annotations, view,
// handler(args, context, client) }; view — адрес карточки из views, client.cards —
// показывает ли их клиент.
// Карточка: { uri, name, description, html, resourceDomains }.
export function createMcpServer({ name, title, version, instructions, tools, views = [], context }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  async function callTool(id, params, client) {
    const tool = byName.get(params?.name);
    if (!tool) return fail(id, -32602, `Неизвестный инструмент: ${params?.name}`);
    const args = params.arguments ?? {};
    const problem = validateArguments(tool.inputSchema, args);
    if (problem) return ok(id, { content: [{ type: "text", text: `Неверные параметры: ${problem}` }], isError: true });
    try {
      const output = await tool.handler(args, context, client);
      if (output instanceof ToolView) return ok(id, { content: [{ type: "text", text: textOf(output.text) }], structuredContent: output.structured });
      return ok(id, { content: [{ type: "text", text: textOf(output) }] });
    } catch (error) {
      if (!(error instanceof ToolError)) console.error(`${tool.name}:`, error);
      return ok(id, { content: [{ type: "text", text: error instanceof ToolError ? error.message : "Внутренняя ошибка программы. Попробуйте ещё раз." }], isError: true });
    }
  }

  // client — состояние подключения: cards — показывает ли клиент карточки, он
  // говорит об этом в initialize.
  async function handle(message, client) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return fail(null, -32600, "Invalid Request");
    const { id, method, params } = message;
    // Уведомления и ответы клиента ответа не требуют.
    if (id === undefined || typeof method !== "string") return null;
    switch (method) {
      case "initialize":
        client.cards = Boolean(params?.capabilities?.extensions?.["io.modelcontextprotocol/ui"]);
        return ok(id, {
          protocolVersion: supportedProtocolVersions.includes(params?.protocolVersion) ? params.protocolVersion : supportedProtocolVersions[0],
          capabilities: { tools: {}, ...(views.length ? { resources: {} } : {}) },
          serverInfo: { name, title, version },
          instructions,
        });
      case "ping":
        return ok(id, {});
      case "tools/list":
        return ok(id, {
          tools: tools.map(({ handler: _handler, view, ...tool }) => ({
            ...tool,
            annotations: { ...tool.annotations, title: tool.title },
            ...(view ? { _meta: { ui: { resourceUri: view } } } : {}),
          })),
        });
      case "tools/call":
        return callTool(id, params, client);
      case "resources/list":
        return ok(id, { resources: views.map(({ uri, name: viewName, description }) => ({ uri, name: viewName, description, mimeType: viewMimeType })) });
      case "resources/templates/list":
        return ok(id, { resourceTemplates: [] });
      case "resources/read": {
        const view = views.find((item) => item.uri === params?.uri);
        if (!view) return fail(id, -32002, `Resource not found: ${params?.uri}`);
        const ui = { prefersBorder: false, csp: { resourceDomains: view.resourceDomains } };
        return ok(id, { contents: [{ uri: view.uri, mimeType: viewMimeType, text: view.html, _meta: { ui } }] });
      }
      default:
        return fail(id, -32601, `Method not found: ${method}`);
    }
  }

  return { handle };
}

// Работает, пока клиент не закроет ввод, и дожидается начатых ответов.
export async function serveStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  const write = (message) => output.write(`${JSON.stringify(message)}\n`);
  const active = new Set();
  const client = { cards: false };
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(fail(null, -32700, "Parse error"));
      continue;
    }
    const task = server.handle(message, client).then((reply) => reply && write(reply)).finally(() => active.delete(task));
    active.add(task);
  }
  await Promise.all(active);
}
