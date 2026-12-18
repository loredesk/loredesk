import { resolve } from "node:path";
import { type Clock, systemClock } from "../clock.js";
import { ensureDeskId } from "./desk-id.js";
import { loadBundledMigrations, migrate } from "./migrate.js";
import { normalizeBusyTimeoutMs, openSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";

/**
 * Serializes startup migrations for concurrent same-process `openDatabase()` calls
 * targeting the same file path. Because `node:sqlite` runs `BEGIN IMMEDIATE`
 * synchronously, two connections entering `migrate()` on the same microtask turn
 * would otherwise block the single JS thread in SQLite's `busy_timeout` wait and
 * starve the first connection's `COMMIT`.
 */
const pendingOpenMigrations = new Map<string, Promise<unknown>>();

function withSameProcessFileGate<T>(path: string, op: () => Promise<T>): Promise<T> {
  if (path === ":memory:" || path === "") return op();
  const key = path.startsWith("file:") ? path : resolve(path);
  const prev = pendingOpenMigrations.get(key) ?? Promise.resolve();
  const result = prev.then(op, op);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  pendingOpenMigrations.set(key, settled);
  void settled.then(() => {
    if (pendingOpenMigrations.get(key) === settled) {
      pendingOpenMigrations.delete(key);
    }
  });
  return result;
}

export interface OpenDatabaseOptions {
  path?: string;
  clock?: Clock;
  busyTimeoutMs?: number;
}

function isSqliteLockError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("errcode" in error && typeof error.errcode === "number") {
    const primary = error.errcode & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  return error.message.toLowerCase().includes("database is locked");
}

/** Opens a SQLite desk and applies pending migrations (done at every startup). */
export async function openDatabase(options: OpenDatabaseOptions = {}): Promise<Storage> {
  const path = options.path ?? ":memory:";
  const busyTimeoutMs = normalizeBusyTimeoutMs(options.busyTimeoutMs);
  const clock = options.clock ?? systemClock;
  let storage: Storage | undefined;
  try {
    const opened = openSqliteStorage({
      ...(options.path === undefined ? {} : { path: options.path }),
      busyTimeoutMs,
    });
    storage = opened;
    const migrations = await loadBundledMigrations();
    await withSameProcessFileGate(path, () => migrate(opened, migrations, () => clock.now()));
    await ensureDeskId(opened, clock);
  } catch (error) {
    if (storage) await storage.close();
    // Node 22.13–22.15 ship node:sqlite without FTS5; say so instead of a bare SQL error.
    if (error instanceof Error && /no such module: fts5/.test(error.message)) {
      throw new Error(
        `This Node.js build (${process.version}) has node:sqlite without FTS5. Loredesk needs Node 22.16+ (or 24+).`,
        { cause: error },
      );
    }
    if (isSqliteLockError(error)) {
      throw new Error(
        `Database ${path} is locked by another process (waited ${busyTimeoutMs} ms). Stop other Loredesk processes or tools using this file (for example an older Loredesk server still running) and try again.`,
        { cause: error },
      );
    }
    throw error;
  }
  return storage;
}
