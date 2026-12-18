import { DatabaseSync } from "node:sqlite";
import type { RunResult, SqlValue, Storage } from "./types.js";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export interface SqliteStorageOptions {
  /** File path or ":memory:". */
  path?: string;
  /** SQLite busy_timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
}

export function normalizeBusyTimeoutMs(busyTimeoutMs: number | undefined): number {
  if (busyTimeoutMs === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError(
      `busyTimeoutMs must be a non-negative finite number, got ${String(busyTimeoutMs)}`,
    );
  }
  return Math.trunc(busyTimeoutMs);
}

/**
 * Storage over node:sqlite. One connection, so every operation is queued:
 * an async transaction must not interleave with statements from other callers.
 */
export function openSqliteStorage(options: SqliteStorageOptions = {}): Storage {
  const path = options.path ?? ":memory:";
  const busyTimeoutMs = normalizeBusyTimeoutMs(options.busyTimeoutMs);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  } catch (error) {
    db.close();
    throw error;
  }

  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  function enqueue<T>(op: () => Promise<T> | T): Promise<T> {
    const result = tail.then(op, op) as Promise<T>;
    tail = result.catch(() => undefined);
    return result;
  }

  function assertOpen(): void {
    if (closed) throw new Error("Storage is closed");
  }

  const runSync = (sql: string, params: readonly SqlValue[] = []): RunResult => {
    assertOpen();
    const r = db.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  };
  const allSync = <T>(sql: string, params: readonly SqlValue[] = []): T[] => {
    assertOpen();
    return db.prepare(sql).all(...params) as T[];
  };
  const getSync = <T>(sql: string, params: readonly SqlValue[] = []): T | undefined => {
    assertOpen();
    return db.prepare(sql).get(...params) as T | undefined;
  };

  let savepointSeq = 0;

  function txHandle(): Storage {
    const handle: Storage = {
      dialect: "sqlite",
      run: async (sql, params) => runSync(sql, params),
      all: async <T>(sql: string, params?: readonly SqlValue[]) => allSync<T>(sql, params),
      get: async <T>(sql: string, params?: readonly SqlValue[]) => getSync<T>(sql, params),
      exec: async (sql) => {
        assertOpen();
        db.exec(sql);
      },
      transaction: async <T>(fn: (tx: Storage) => Promise<T>): Promise<T> => {
        const name = `sp_${++savepointSeq}`;
        db.exec(`SAVEPOINT ${name}`);
        try {
          const value = await fn(handle);
          db.exec(`RELEASE ${name}`);
          return value;
        } catch (error) {
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
          throw error;
        }
      },
      close: async () => {
        throw new Error("Cannot close storage inside a transaction");
      },
    };
    return handle;
  }

  return {
    dialect: "sqlite",
    run: (sql, params) => enqueue(() => runSync(sql, params)),
    all: <T>(sql: string, params?: readonly SqlValue[]) => enqueue(() => allSync<T>(sql, params)),
    get: <T>(sql: string, params?: readonly SqlValue[]) => enqueue(() => getSync<T>(sql, params)),
    exec: (sql) =>
      enqueue(() => {
        assertOpen();
        db.exec(sql);
      }),
    transaction: <T>(fn: (tx: Storage) => Promise<T>) =>
      enqueue(async () => {
        assertOpen();
        db.exec("BEGIN IMMEDIATE");
        try {
          const value = await fn(txHandle());
          db.exec("COMMIT");
          return value;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      }),
    close: () =>
      enqueue(() => {
        if (closed) return;
        closed = true;
        db.close();
      }),
  };
}
