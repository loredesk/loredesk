import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Claude Desktop passes user_config values via environment variables (leaving
// unsubstituted placeholders when a field is unset), and SQLite needs the
// database's parent directory to exist before opening a new file.
const DEFAULT_DB_PATH = join(homedir(), ".loredesk", "lore.db");
const DEFAULT_ACTOR = "agent:assistant";
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal MCPB placeholder passed by hosts
const HOME_PLACEHOLDER = "${HOME}";

function resolveConfigValue(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("${user_config.")) {
    return fallback;
  }
  return trimmed;
}

function expandHome(filePath) {
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(homedir(), filePath.slice(2));
  }
  if (filePath === HOME_PLACEHOLDER) {
    return homedir();
  }
  if (filePath.startsWith(`${HOME_PLACEHOLDER}/`) || filePath.startsWith(`${HOME_PLACEHOLDER}\\`)) {
    return join(homedir(), filePath.slice(HOME_PLACEHOLDER.length + 1));
  }
  return filePath;
}

const dbPath = expandHome(resolveConfigValue(process.env.LOREDESK_DB, DEFAULT_DB_PATH));
const actor = resolveConfigValue(process.env.LOREDESK_AS, DEFAULT_ACTOR);

if (dbPath !== ":memory:") {
  await mkdir(dirname(dbPath), { recursive: true });
}

const here = dirname(fileURLToPath(import.meta.url));
process.argv = [process.argv[0], join(here, "bin.js"), "mcp", "--as", actor, "--db", dbPath];

await import("./bin.js");
