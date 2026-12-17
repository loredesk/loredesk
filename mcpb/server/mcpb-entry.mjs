import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Claude Desktop passes user_config values via environment variables (leaving
// unsubstituted placeholders when a field is unset), and SQLite needs the
// database's parent directory to exist before opening a new file.
const DEFAULT_DB_PATH = join(homedir(), ".loredesk", "lore.db");
const DEFAULT_ACTOR = "agent:assistant";
const HOME_PREFIX_RE = /^(?:~|\$HOME|\$\{HOME\})(?:[/\\](.*))?$/s;
const USERPROFILE_PREFIX_RE = /^%USERPROFILE%(?:[/\\](.*))?$/is;

function resolveConfigValue(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("${user_config.")) {
    return fallback;
  }
  return trimmed;
}

function expandHome(filePath) {
  const match = HOME_PREFIX_RE.exec(filePath) ?? USERPROFILE_PREFIX_RE.exec(filePath);
  if (!match) return filePath;
  const rest = match[1];
  return rest ? join(homedir(), rest) : homedir();
}

const dbPath = expandHome(resolveConfigValue(process.env.LOREDESK_DB, DEFAULT_DB_PATH));
const actor = resolveConfigValue(process.env.LOREDESK_AS, DEFAULT_ACTOR);

if (dbPath !== ":memory:" && dbPath.startsWith("-")) {
  console.error(
    `Loredesk: database path '${dbPath}' starts with '-'; use an absolute path instead.`,
  );
  process.exit(1);
}

if (dbPath !== ":memory:") {
  const parentDir = dirname(dbPath);
  try {
    await mkdir(parentDir, { recursive: true });
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err.code === "EEXIST" || err.code === "ENOTDIR")
    ) {
      console.error(
        `Loredesk: cannot create the parent directory of database '${dbPath}': '${parentDir}' exists and is not a directory.`,
      );
      process.exit(1);
    }
    throw err;
  }
}

const here = dirname(fileURLToPath(import.meta.url));
process.argv = [process.argv[0], join(here, "bin.js"), "mcp", `--as=${actor}`, `--db=${dbPath}`];

await import("./bin.js");
