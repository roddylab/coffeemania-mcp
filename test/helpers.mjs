import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoffeemania } from "../src/coffeemania.mjs";
import { saveLogin } from "../src/login.mjs";
import { createMcpServer } from "../src/mcp.mjs";
import { createSessionStore } from "../src/session-store.mjs";
import { instructions, tools, views } from "../src/tools.mjs";
import { fakeCoffeemania, secret } from "./fake-coffeemania.mjs";

// Программа целиком на подставной Кофемании: своя папка, вход и сервер MCP.
export async function start(t, { at = "2027-01-01T10:00:00+03:00" } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "coffeemania-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const site = fakeCoffeemania();
  site.clock = Date.parse(at);
  const store = createSessionStore(join(folder, "data", "session.json"));
  const coffeemania = createCoffeemania({ store, maxOrderRub: 5000, fetchImpl: site.fetch, gapMs: 0, pollDelayMs: 0, now: () => new Date(site.clock) });
  const server = createMcpServer({ name: "coffeemania", title: "Кофемания", version: "0", instructions, tools, views, context: coffeemania });
  const client = { cards: false };
  const rpc = (method, params) => server.handle({ jsonrpc: "2.0", id: 1, method, params }, client);
  const call = async (name, args = {}) => {
    const { result } = await rpc("tools/call", { name, arguments: args });
    const { text } = result.content[0];
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { site, store, server, rpc, call, connect: () => saveLogin({ token: secret, store, fetchImpl: site.fetch }) };
}

export async function signedIn(t, options) {
  const app = await start(t, options);
  await app.connect();
  return app;
}

// Корзина с двумя блюдами и готовый предпросмотр; confirm — согласие на него.
export async function readyToOrder(t, options) {
  const app = await signedIn(t, options);
  await app.call("set_delivery", { address_id: "5" });
  await app.call("add_to_cart", { items: [{ product_id: "509", quantity: 2, variant_id: "3820", extra_ids: ["524"], comment: "погорячее" }, { product_id: "700" }] });
  const preview = await app.call("checkout");
  const confirm = (more = {}) => app.call("place_order", { preview_id: preview.preview_id, items: preview.items, total: preview.total, address: preview.address, delivery_time: preview.delivery_time, ...more });
  return { ...app, preview, confirm };
}
