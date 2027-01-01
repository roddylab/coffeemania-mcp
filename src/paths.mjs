import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export const cliPath = fileURLToPath(new URL("./cli.mjs", import.meta.url));

export const dataDir = (env = process.env) => env.COFFEEMANIA_HOME || join(homedir(), ".coffeemania-mcp");

// Путь к node для настроек клиента. Приложения запускают не из терминала, и PATH у
// них другой, поэтому нужен полный путь. Ссылка из PATH лучше process.execPath: у
// Homebrew и nvm тот содержит номер версии и после обновления исчезает.
export function nodePath(env = process.env) {
  const file = process.platform === "win32" ? "node.exe" : "node";
  for (const folder of (env.PATH || "").split(delimiter).filter(Boolean)) {
    const candidate = join(folder, file);
    try {
      if (realpathSync(candidate) === realpathSync(process.execPath)) return candidate;
    } catch {}
  }
  return process.execPath;
}

const quoted = (value) => (/[^\w./:\\-]/.test(value) ? `"${value}"` : value);

export const command = (...args) => [nodePath(), cliPath, ...args].map(quoted).join(" ");

export const loginHint = `Войдите командой в терминале: ${command("login")}`;
