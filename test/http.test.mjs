import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as rawRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccess } from "../src/access.mjs";
import { allowedRedirect, createHttpServer, parsePublicUrl } from "../src/http.mjs";
import { start } from "./helpers.mjs";

const back = "https://client.example/callback";
const form = (values) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values), redirect: "manual" });

async function online(t) {
  const { server } = await start(t);
  const folder = await mkdtemp(join(tmpdir(), "coffeemania-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const clock = { at: Date.now() };
  const path = join(folder, "access.json");
  const access = createAccess(path, { now: () => clock.at });
  const code = await access.reset();
  // Публичный адрес и порт теста разные, как за веб-сервером.
  const origin = "https://kofe.example.com";
  const http = createHttpServer({ server, access, publicUrl: origin });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => http.close(resolve)));
  const base = `http://127.0.0.1:${http.address().port}`;
  const rpc = (token, method, params) => fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const register = async (body = {}) => (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Клиент", redirect_uris: [back], ...body }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const query = (client, more = {}) => ({ client_id: client, redirect_uri: back, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s1", resource: `${origin}/mcp`, ...more });
  const connect = async () => {
    const { client_id: client } = await register();
    const reply = await fetch(`${base}/oauth/authorize`, form({ ...query(client), access_code: code }));
    const grant = new URL(reply.headers.get("location")).searchParams.get("code");
    const exchange = (more = {}) => fetch(`${base}/oauth/token`, form({ grant_type: "authorization_code", code: grant, client_id: client, redirect_uri: back, code_verifier: verifier, ...more }));
    const refresh = (token) => fetch(`${base}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: token, client_id: client }));
    return { client, exchange, refresh, reply };
  };
  return { base, origin, access, code, path, clock, rpc, register, query, connect };
}

test("without a token the server answers nothing but where to sign in", async (t) => {
  const { base, origin, rpc } = await online(t);
  for (const reply of [await rpc(null, "tools/list"), await rpc("wrong", "tools/list"), await fetch(`${base}/mcp`)]) {
    assert.equal(reply.status, 401);
    assert.match(reply.headers.get("www-authenticate"), /resource_metadata="https:\/\/kofe\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  assert.equal((await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()).resource, `${origin}/mcp`);
  const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.equal((await fetch(`${base}/session.json`)).status, 404);
});

test("the owner's code connects a client, which then works with its own tokens", async (t) => {
  const { path, code, rpc, connect } = await online(t);
  const { exchange, refresh, reply } = await connect();
  const location = new URL(reply.headers.get("location"));
  assert.deepEqual([location.origin, location.searchParams.get("state"), location.searchParams.get("iss")], ["https://client.example", "s1", "https://kofe.example.com"]);
  const tokens = await (await exchange()).json();
  assert.equal((await exchange()).status, 400, "a code works once");
  const listed = await (await rpc(tokens.access_token, "tools/list")).json();
  assert.ok(listed.result.tools.some((tool) => tool.name === "checkout"));
  assert.equal((await rpc(tokens.refresh_token, "tools/list")).status, 401, "a refresh token opens nothing");
  const next = await (await refresh(tokens.refresh_token)).json();
  assert.equal((await rpc(tokens.access_token, "ping")).status, 401, "the former token is replaced");
  assert.equal((await rpc(next.access_token, "ping")).status, 200);
  const saved = await readFile(path, "utf8");
  for (const value of [code, next.access_token, next.refresh_token]) assert.ok(!saved.includes(value), "only hashes are stored");
});

test("a wrong code, a wrong verifier and a late code connect nobody", async (t) => {
  const { base, clock, register, query, connect } = await online(t);
  const { client_id: client } = await register();
  const refused = await fetch(`${base}/oauth/authorize`, form({ ...query(client), access_code: "guess" }));
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /Код не подошёл/);
  assert.equal((await (await connect()).exchange({ code_verifier: "x".repeat(43) })).status, 400);
  assert.equal((await (await connect()).exchange({ redirect_uri: "https://other.example/" })).status, 400);
  const late = await connect();
  clock.at += 61_000;
  assert.equal((await late.exchange()).status, 400);
});

test("a stolen refresh token closes the connection, a lost answer does not", async (t) => {
  const { clock, rpc, connect } = await online(t);
  const { exchange, refresh } = await connect();
  const first = await (await exchange()).json();
  await refresh(first.refresh_token);
  const repeated = await (await refresh(first.refresh_token)).json();
  assert.equal((await rpc(repeated.access_token, "ping")).status, 200, "the client did not get the answer and asked again");
  clock.at += 61_000;
  assert.equal((await refresh(first.refresh_token)).status, 400);
  assert.equal((await rpc(repeated.access_token, "ping")).status, 401);
});

test("tokens expire, and a new access code disconnects everyone", async (t) => {
  const { access, clock, code, rpc, connect } = await online(t);
  const { exchange, refresh } = await connect();
  const tokens = await (await exchange()).json();
  assert.equal((await rpc(code, "ping")).status, 200, "clients without OAuth send the code itself");
  clock.at += 61 * 60_000;
  assert.equal((await rpc(tokens.access_token, "ping")).status, 401);
  assert.equal((await refresh(tokens.refresh_token)).status, 200);
  await access.reset();
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  assert.equal((await rpc(code, "ping")).status, 401);
});

test("the consent page names the address and trusts nothing from the client", async (t) => {
  const { base, register, query } = await online(t);
  const { client_id: client } = await register({ client_name: '<img src=x onerror="alert(1)">' });
  const reply = await fetch(`${base}/oauth/authorize?${new URLSearchParams(query(client, { state: '"><script>' }))}`);
  const text = await reply.text();
  assert.equal(reply.status, 200);
  assert.match(text, /<strong>client\.example<\/strong>/);
  assert.ok(!/<img|<script/.test(text));
  assert.match(reply.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const foreign = await fetch(`${base}/oauth/authorize?${new URLSearchParams(query(client, { redirect_uri: "https://evil.example/" }))}`, { redirect: "manual" });
  assert.equal(foreign.status, 400, "the browser never leaves for an unregistered address");
  const plain = await fetch(`${base}/oauth/authorize?${new URLSearchParams(query(client, { code_challenge_method: "plain" }))}`, { redirect: "manual" });
  assert.equal(new URL(plain.headers.get("location")).searchParams.get("error"), "invalid_request");
  assert.equal((await register({ redirect_uris: ["javascript:alert(1)"] })).error, "invalid_redirect_uri");
});

test("return addresses: sites, this computer and apps, nothing the browser runs", () => {
  for (const good of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:5000/callback", "http://localhost/cb", "cursor://anysphere.cursor-mcp/oauth/callback"]) assert.ok(allowedRedirect(good), good);
  for (const bad of ["http://example.com/", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "intent://x", "https://user@example.com/", "https://a.example/#x", "нет"]) assert.ok(!allowedRedirect(bad), bad);
  assert.equal(parsePublicUrl("https://kofe.example.com/"), "https://kofe.example.com");
  for (const bad of ["http://kofe.example.com", "https://kofe.example.com/path", "kofe"]) assert.throws(() => parsePublicUrl(bad), /PUBLIC_URL/);
});

test("odd requests do not stop the server, strangers do not crowd out the owner", async (t) => {
  const { base, code, rpc, register, connect } = await online(t);
  for (const path of ["//", "//evil.example/mcp", "/%zz", "/oauth/authorize?client_id=__proto__&redirect_uri=x"]) {
    const status = await new Promise((resolve, reject) => rawRequest(`${base}/`, { path }, (reply) => resolve(reply.resume().statusCode)).on("error", reject).end());
    assert.ok(status >= 400 && status < 500, `${path}: ${status}`);
  }
  assert.equal((await fetch(`${base}/oauth/register`, { method: "POST", body: "{" })).status, 400);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${code}` }, body: "x".repeat(1024 * 1024 + 1) })).status, 413);
  for (let index = 0; index < 120; index += 1) await register();
  const tokens = await (await (await connect()).exchange()).json();
  assert.equal((await rpc(tokens.access_token, "ping")).status, 200);
});

test("card support is remembered for each connection", async (t) => {
  const { code, rpc, connect } = await online(t);
  const tokens = await (await (await connect()).exchange()).json();
  const hello = await (await rpc(tokens.access_token, "initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } } })).json();
  assert.equal(hello.result.serverInfo.name, "coffeemania");
  assert.equal((await rpc(code, "notifications/initialized")).status, 200);
});
