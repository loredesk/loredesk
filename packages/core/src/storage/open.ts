import { type Clock, systemClock } from "../clock.js";
import { ensureDeskId } from "./desk-id.js";
import { loadBundledMigrations, migrate } from "./migrate.js";
import { normalizeBusyTimeoutMs, openSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";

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
    storage = openSqliteStorage({
      ...(options.path === undefined ? {} : { path: options.path }),
      busyTimeoutMs,
    });
    await migrate(storage, await loadBundledMigrations(), () => clock.now());
    await ensureDeskId(storage, clock);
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
