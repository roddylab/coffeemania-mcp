import { rm } from "node:fs/promises";
import { readPrivate, writePrivate } from "./private-file.mjs";

// Вход в Кофеманию в одном файле: токен приложения, номер этой программы для
// Кофемании (deviceId), имя аккаунта и выбранное место. Он открывает весь
// аккаунт, поэтому файл доступен только владельцу.
export function createSessionStore(path) {
  const save = (session) => writePrivate(path, session);
  const load = () => readPrivate(path);

  async function read() {
    const saved = await load();
    // В первой версии хранился вход сайта: приложение его не знает.
    return saved?.token && saved.deviceId ? saved : null;
  }

  return {
    path,
    read,
    save,
    // Поздний ответ Кофемании не возвращает вход после выхода.
    async update(session) {
      if (!await read()) return false;
      await save(session);
      return true;
    },
    // Прошлый вход, даже завершённый: его место берёт следующий.
    previous: load,
    // Кофемания завершила вход: токен больше не нужен, остальное остаётся.
    async end() {
      const saved = await load();
      if (saved) await save({ ...saved, token: null });
    },
    async remove() {
      const existed = Boolean(await read());
      await rm(path, { force: true });
      return existed;
    },
  };
}
