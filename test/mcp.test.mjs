import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { validateArguments } from "../src/mcp.mjs";
import { cliPath } from "../src/paths.mjs";
import { tools } from "../src/tools.mjs";

const run = promisify(execFile);

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), "coffeemania-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("the server talks over stdio: one JSON line per answer, nothing else", async (t) => {
  const child = spawn(process.execPath, [cliPath], { env: { ...process.env, COFFEEMANIA_HOME: await folder(t) } });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (text) => {
    child.stdin.write(`${text}\n`);
    return JSON.parse((await lines.next()).value);
  };
  const request = (id, method, params) => ask(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  const hello = await request(1, "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(hello.result.protocolVersion, "2025-11-25", "a newer client gets the version the server knows");
  assert.equal(hello.result.serverInfo.name, "coffeemania");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  assert.equal((await request(2, "tools/list")).result.tools.length, tools.length);
  assert.equal((await ask("{broken")).error.code, -32700);
  assert.equal((await request(3, "unknown")).error.code, -32601);
  const refused = await request(4, "tools/call", { name: "get_menu", arguments: { qwery: "x" } });
  assert.ok(refused.result.isError);
  assert.match(refused.result.content[0].text, /неизвестный параметр/);
  const closed = new Promise((resolve) => child.on("close", resolve));
  child.stdin.end();
  assert.equal(await closed, 0);
});

test("commands: settings with full paths, sign-out, a typo and a wrong limit", async (t) => {
  const env = { ...process.env, COFFEEMANIA_HOME: await folder(t) };
  const { stdout } = await run(process.execPath, [cliPath, "config"], { env });
  const { mcpServers } = JSON.parse(stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1));
  assert.deepEqual(mcpServers.coffeemania.args, [cliPath]);
  assert.match((await run(process.execPath, [cliPath, "logout"], { env })).stdout, /Входа на этом компьютере нет/);
  await assert.rejects(run(process.execPath, [cliPath, "lgoin"], { env }), (error) => error.code === 1 && /Нет команды «lgoin»/.test(error.stderr));
  await assert.rejects(run(process.execPath, [cliPath], { env: { ...env, COFFEEMANIA_MAX_ORDER_RUB: "10к" } }), /нужно число рублей/);
});

test("arguments are checked before a call", () => {
  const schema = { type: "object", required: ["a"], properties: { a: { type: "string", maxLength: 3, enum: ["x", "y"] }, n: { type: "integer", minimum: 1, maximum: 5 }, list: { type: "array", maxItems: 1, items: { type: "number" } } } };
  assert.equal(validateArguments(schema, { a: "x", n: 2, list: [1.5] }), null);
  for (const [value, expected] of [[{}, /a: обязательный/], [{ a: "z" }, /одно из x, y/], [{ a: "x", n: 1.5 }, /ожидается integer/], [{ a: "x", n: 9 }, /не больше 5/], [{ a: "x", list: [1, 2] }, /не больше 1 элементов/], [{ a: "x", constructor: 1 }, /неизвестный параметр/], [[], /ожидается object/]]) {
    assert.match(validateArguments(schema, value), expected);
  }
});

test("every tool describes itself and names what it changes", () => {
  for (const tool of tools) {
    assert.ok(tool.title && tool.description && tool.inputSchema.type === "object", tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", tool.name);
  }
  assert.deepEqual(tools.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name), ["clear_cart", "place_order"]);
});
