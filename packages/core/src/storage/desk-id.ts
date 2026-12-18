import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { type Clock, systemClock } from "../clock.js";
import type { RandomBytes } from "../ids.js";
import type { Storage } from "./types.js";

/** `desk_settings` key holding the persistent opaque desk identifier. */
export const DESK_ID_SETTING_KEY = "desk_id";

/** Opaque desk_id format: `desk_` followed by 32 lowercase hex characters (128 bits). */
export const DESK_ID_PATTERN = /^desk_[0-9a-f]{32}$/;

const READ_ONLY_BUSY_TIMEOUT_MS = 1000;

/**
 * Generates an opaque, random desk identifier (`desk_<32 lowercase hex chars>`).
 * Defaults to 16 bytes from `node:crypto`'s `randomBytes`.
 */
export function generateDeskId(random?: RandomBytes): string {
  const bytes = random ? random(16) : randomBytes(16);
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `desk_${hex}`;
}

/** Reads `desk_id` from `desk_settings` without writing anything. */
export async function readDeskId(storage: Storage): Promise<string | undefined> {
  const row = await storage.get<{ value: string }>(
    "SELECT value FROM desk_settings WHERE key = ?",
    [DESK_ID_SETTING_KEY],
  );
  const value = row?.value.trim();
  return value && value.length > 0 ? value : undefined;
}

/**
 * Returns the persistent `desk_id`, lazily creating it in a race-safe way
 * (`INSERT ... ON CONFLICT(key) DO NOTHING` then re-read) if the key is missing
 * on a writable storage handle. Never writes when the key already exists.
 */
export async function ensureDeskId(
  storage: Storage,
  clock: Clock = systemClock,
  random?: RandomBytes,
): Promise<string> {
  const existing = await readDeskId(storage);
  if (existing !== undefined) return existing;

  const candidate = generateDeskId(random);
  await storage.run(
    `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO NOTHING`,
    [DESK_ID_SETTING_KEY, candidate, clock.now()],
  );
  const persisted = await readDeskId(storage);
  if (persisted === undefined) {
    throw new Error("Failed to persist desk_id in desk_settings");
  }
  return persisted;
}

export type ReadDeskIdFileResult =
  | { status: "found"; deskId: string }
  | { status: "missing" }
  | { status: "memory" }
  | { status: "no_desk_id" }
  | { status: "error"; message: string };

function isNoSuchTableError(error: unknown): boolean {
  return error instanceof Error && /no such table:\s*desk_settings/i.test(error.message);
}

function isReadonlySqliteError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("errcode" in error && typeof error.errcode === "number") {
    const primary = error.errcode & 0xff;
    if (primary === 8 || primary === 14) return true;
  }
  return /readonly database|unable to open database file/i.test(error.message);
}

function queryDeskIdReadOnly(location: string): string | undefined {
  const db = new DatabaseSync(location, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${READ_ONLY_BUSY_TIMEOUT_MS}`);
    const row = db
      .prepare("SELECT value FROM desk_settings WHERE key = ?")
      .get(DESK_ID_SETTING_KEY) as { value?: unknown } | undefined;
    if (typeof row?.value !== "string") return undefined;
    const trimmed = row.value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch (error) {
    if (isNoSuchTableError(error)) {
      return undefined;
    }
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Reads `desk_id` from a SQLite file strictly read-only:
 * - Never creates the file or sidecar `-wal`/`-shm` files when none exist.
 * - Never runs migrations or writes to SQLite.
 * - Resolves symlinks so companion `-wal`/`-shm` files beside the target are seen.
 */
export function readDeskIdFromFile(dbPath: string): ReadDeskIdFileResult {
  if (dbPath === ":memory:") {
    return { status: "memory" };
  }

  let realPath: string;
  try {
    const info = statSync(dbPath);
    if (info.isDirectory()) {
      return { status: "error", message: `path '${dbPath}' is a directory, not a file` };
    }
    realPath = realpathSync(dbPath);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing" };
    }
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  // Opening a closed WAL database normally with readOnly:true leaves empty -wal/-shm files behind
  // (and fails in read-only directories). Use immutable=1 when no companion WAL/SHM exists, and
  // normal readOnly:true when WAL/SHM exists so uncheckpointed writes from a live server are visible.
  const immutableUri = `${pathToFileURL(realPath).href}?immutable=1`;
  const hasWal = () => existsSync(`${realPath}-wal`) || existsSync(`${realPath}-shm`);

  try {
    if (!hasWal()) {
      const value = queryDeskIdReadOnly(immutableUri);
      if (value !== undefined) {
        return { status: "found", deskId: value };
      }
      // If a concurrent writer opened WAL while we were checking, retry reading through WAL.
      if (!hasWal()) {
        return { status: "no_desk_id" };
      }
    }

    try {
      const value = queryDeskIdReadOnly(realPath);
      return value !== undefined ? { status: "found", deskId: value } : { status: "no_desk_id" };
    } catch (walError) {
      if (isReadonlySqliteError(walError)) {
        // Fall back to immutable=1 when the directory itself is not writable.
        const value = queryDeskIdReadOnly(immutableUri);
        return value !== undefined ? { status: "found", deskId: value } : { status: "no_desk_id" };
      }
      throw walError;
    }
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
