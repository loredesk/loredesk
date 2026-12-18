export type Dialect = "sqlite" | "postgres";

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

/**
 * Database access used by every service. Async on purpose: node:sqlite is sync,
 * but Cloudflare D1 (v0.3) is async and must slot in without touching core.
 */
export interface Storage {
  readonly dialect: Dialect;
  run(sql: string, params?: readonly SqlValue[]): Promise<RunResult>;
  all<T = Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T | undefined>;
  /** Runs one or more statements without parameters (migrations). */
  exec(sql: string): Promise<void>;
  /**
   * Runs fn atomically. Use only the handle passed to fn inside it; calling the
   * outer handle from inside a transaction waits for the transaction and deadlocks.
   * Nested calls on the handle use savepoints.
   */
  transaction<T>(fn: (tx: Storage) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
