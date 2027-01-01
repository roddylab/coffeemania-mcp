import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readPrivate, writePrivate } from "./private-file.mjs";

// Кто может пользоваться сервером в интернете. Владелец один: он подтверждает
// подключение клиента кодом доступа, а клиент получает свои токены (OAuth 2.1).
// На диске лежат только хэши кода и токенов.

const accessTtlMs = 60 * 60 * 1000;
const refreshTtlMs = 90 * 24 * 60 * 60 * 1000;
const codeTtlMs = 60 * 1000;
// Ответ с новым токеном мог потеряться в пути: минуту прежний ещё годится.
const replayGraceMs = 60 * 1000;
const unusedClientTtlMs = 24 * 60 * 60 * 1000;
const maxUnusedClients = 100;

const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const same = (a, b) => Boolean(a) && Boolean(b) && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createAccess(path, { now = () => Date.now() } = {}) {
  const codes = new Map();
  let queue = Promise.resolve();

  async function load() {
    const saved = await readPrivate(path);
    return { codeHash: null, clients: {}, grants: {}, ...saved };
  }

  // Изменения идут по очереди: параллельные запросы не затирают друг друга.
  function change(action) {
    const result = queue.then(async () => {
      const state = await load();
      const value = await action(state);
      await writePrivate(path, state);
      return value;
    });
    queue = result.catch(() => {});
    return result;
  }

  function issue(grant) {
    const access = secret();
    const refresh = secret();
    Object.assign(grant, { access: hash(access), accessUntil: now() + accessTtlMs, refresh: hash(refresh), refreshUntil: now() + refreshTtlMs });
    return { access_token: access, token_type: "Bearer", expires_in: accessTtlMs / 1000, refresh_token: refresh };
  }

  return {
    // Новый код доступа. Все прежние подключения отключаются.
    async reset() {
      const code = randomBytes(24).toString("base64url");
      await writePrivate(path, { codeHash: hash(code), clients: {}, grants: {} });
      return code;
    },
    ready: async () => Boolean((await load()).codeHash),
    matchesCode: async (code) => same(hash(code), (await load()).codeHash),

    register: ({ name, redirects }) => change((state) => {
      const used = new Set(Object.values(state.grants).map((grant) => grant.client));
      // Регистрация открыта всем, поэтому брошенные записи вытесняются: чужие
      // запросы не переполнят файл и не помешают подключиться владельцу.
      const unused = Object.entries(state.clients).filter(([id]) => !used.has(id)).sort(([, a], [, b]) => b.at - a.at);
      for (const [index, [id, client]] of unused.entries()) if (index >= maxUnusedClients - 1 || client.at + unusedClientTtlMs < now()) delete state.clients[id];
      const id = randomBytes(16).toString("base64url");
      state.clients[id] = { name, redirects, at: now() };
      return id;
    }),
    client: async (id) => {
      const { clients } = await load();
      return Object.hasOwn(clients, id) ? clients[id] : null;
    },

    // Код авторизации живёт минуту и годится один раз.
    authorize({ client, redirect, challenge }) {
      for (const [key, entry] of codes) if (entry.until <= now()) codes.delete(key);
      const code = secret();
      codes.set(hash(code), { client, redirect, challenge, until: now() + codeTtlMs });
      return code;
    },
    async exchange({ code, client, redirect, verifier }) {
      const key = hash(code);
      const entry = codes.get(key);
      codes.delete(key);
      if (!entry || entry.until <= now() || entry.client !== client || entry.redirect !== redirect) return null;
      if (!same(createHash("sha256").update(String(verifier)).digest("base64url"), entry.challenge)) return null;
      return change((state) => {
        // Код доступа могли сменить, пока клиент обменивал свой.
        if (!Object.hasOwn(state.clients, client)) return null;
        const grant = { client, at: now() };
        state.grants[randomBytes(12).toString("base64url")] = grant;
        return issue(grant);
      });
    },
    refresh: ({ token, client }) => change((state) => {
      const key = hash(token);
      for (const [id, grant] of Object.entries(state.grants)) {
        if (grant.client !== client) continue;
        if (same(key, grant.refresh) && grant.refreshUntil > now()) {
          Object.assign(grant, { previous: grant.refresh, rotatedAt: now() });
          return issue(grant);
        }
        if (same(key, grant.previous)) {
          if (grant.rotatedAt + replayGraceMs > now()) return issue(grant);
          // Старый токен предъявили снова: возможно, его украли.
          delete state.grants[id];
          return null;
        }
      }
      return null;
    }),

    // Подключение по токену из заголовка: токен клиента или сам код доступа.
    async connection(token) {
      if (!token) return null;
      const key = hash(token);
      const { codeHash, grants } = await load();
      if (same(key, codeHash)) return "code";
      return Object.entries(grants).find(([, grant]) => same(key, grant.access) && grant.accessUntil > now())?.[0] ?? null;
    },
  };
}
