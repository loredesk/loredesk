import {
  type CustomTypesConfig,
  Pool,
  type PoolClient,
  type PoolConfig,
  types as pgTypes,
  type QueryResult,
  type QueryResultRow,
} from "pg";
import {
  hasReturningClause,
  isInsertStatement,
  normalizePostgresParams,
  stripTrailingSemicolon,
  translatePlaceholders,
} from "./postgres-sql.js";
import type { RunResult, SqlValue, Storage } from "./types.js";

const INT8_OID = 20;
const PG_UNDEFINED_COLUMN = "42703";

export interface PostgresStorageOptions {
  /** PostgreSQL connection URI (compatible with Node and Cloudflare Workers Hyperdrive). */
  connectionString?: string;
  /** Maximum number of clients in the pool. */
  max?: number;
  /** Milliseconds a client must sit idle before being closed. */
  idleTimeoutMillis?: number;
  /** Milliseconds to wait when connecting a new client before timing out. */
  connectionTimeoutMillis?: number;
  /** TLS/SSL configuration passed to `pg.Pool`. */
  ssl?: PoolConfig["ssl"];
  /** Optional PostgreSQL schema applied as `search_path` on every pooled connection. */
  schema?: string;
  /** Optional PostgreSQL `lock_timeout` in milliseconds. */
  lockTimeoutMs?: number;
  /** Optional PostgreSQL `statement_timeout` in milliseconds. */
  statementTimeoutMs?: number;
  /**
   * Optional tenant identifier applied via transaction-local `set_config('app.tenant_id', $1, true)`.
   * - `undefined` defaults to `"default"` for single-tenant compatibility.
   * - `null` skips setting `app.tenant_id` (for admin DDL handles or fail-closed RLS tests).
   * - non-empty, non-whitespace string (without NUL bytes) scopes all queries and transactions to that tenant.
   */
  tenantId?: string | null;
}

function normalizeTenantId(tenantId: string | null | undefined): string | null {
  if (tenantId === undefined) return "default";
  if (tenantId === null) return null;
  if (tenantId.trim().length === 0 || tenantId.includes("\0")) {
    throw new RangeError(
      "PostgreSQL tenantId must be non-empty (not whitespace-only) and contain no NUL bytes",
    );
  }
  return tenantId;
}

function normalizeTimeoutMs(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number, got ${String(value)}`);
  }
  return Math.trunc(value);
}

function quotePostgresIdentifier(identifier: string): string {
  if (identifier.length === 0 || identifier.includes("\0")) {
    throw new RangeError("PostgreSQL schema identifier must be non-empty and contain no NUL bytes");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function formatSearchPathOption(schema: string): string {
  // Escape backslashes and whitespace for PostgreSQL startup `options` splitting (`pg_split_opts`).
  const quoted = quotePostgresIdentifier(schema).replace(/[\\\s]/g, "\\$&");
  return `-c search_path=${quoted}`;
}

function parseInt8(value: string): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num)) {
    throw new RangeError(`PostgreSQL int8 value ${value} is outside JavaScript safe integer range`);
  }
  return num;
}

function createPostgresTypeParsers(): CustomTypesConfig {
  return {
    getTypeParser(oid, format) {
      if (oid === INT8_OID && format !== "binary") {
        return parseInt8;
      }
      return pgTypes.getTypeParser(oid, format);
    },
  };
}

function isUndefinedColumnError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === PG_UNDEFINED_COLUMN
  );
}

function extractLastInsertRowid(
  result: QueryResult<QueryResultRow>,
  allowSingleColumnFallback: boolean,
): number {
  if ((result.rowCount ?? 0) <= 0 || result.rows.length === 0) {
    return 0;
  }
  const lastRow = result.rows[result.rows.length - 1];
  if (lastRow === undefined) {
    return 0;
  }
  const id = lastRow.id;
  if (typeof id === "number" && Number.isSafeInteger(id)) {
    return id;
  }
  if (allowSingleColumnFallback) {
    const keys = Object.keys(lastRow);
    if (keys.length === 1) {
      const onlyKey = keys[0];
      const value = onlyKey !== undefined ? lastRow[onlyKey] : undefined;
      if (typeof value === "number" && Number.isSafeInteger(value)) {
        return value;
      }
    }
  }
  return 0;
}

/**
 * Storage over PostgreSQL (`pg.Pool`).
 *
 * Transactions and `exec()` on the outer handle are serialized via a FIFO queue so
 * overlapping transactions on the same handle never interleave and concurrent
 * `migrate()` calls cannot race on `CREATE TABLE IF NOT EXISTS schema_migrations`.
 * Standalone reads/writes run directly on the pool under PostgreSQL MVCC.
 */
export function openPostgresStorage(options: PostgresStorageOptions = {}): Storage {
  const effectiveTenantId = normalizeTenantId(options.tenantId);

  const poolConfig: PoolConfig = {
    types: createPostgresTypeParsers(),
  };
  if (options.connectionString !== undefined) {
    poolConfig.connectionString = options.connectionString;
  }
  if (options.max !== undefined) {
    poolConfig.max = options.max;
  }
  if (options.idleTimeoutMillis !== undefined) {
    poolConfig.idleTimeoutMillis = options.idleTimeoutMillis;
  }
  if (options.connectionTimeoutMillis !== undefined) {
    poolConfig.connectionTimeoutMillis = options.connectionTimeoutMillis;
  }
  if (options.ssl !== undefined) {
    poolConfig.ssl = options.ssl;
  }
  if (options.lockTimeoutMs !== undefined) {
    poolConfig.lock_timeout = normalizeTimeoutMs("lockTimeoutMs", options.lockTimeoutMs);
  }
  if (options.statementTimeoutMs !== undefined) {
    poolConfig.statement_timeout = normalizeTimeoutMs(
      "statementTimeoutMs",
      options.statementTimeoutMs,
    );
  }
  if (options.schema !== undefined) {
    poolConfig.options = formatSearchPathOption(options.schema);
  }

  const pool = new Pool(poolConfig);
  // Prevent unhandled EventEmitter errors when an idle pooled client disconnects.
  pool.on("error", () => {});

  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let savepointSeq = 0;
  let insertSavepointSeq = 0;

  function enqueue<T>(op: () => Promise<T>): Promise<T> {
    const result = tail.then(op, op);
    tail = result.catch(() => undefined);
    return result;
  }

  function assertOpen(): void {
    if (closed) throw new Error("Storage is closed");
  }

  async function withTenantClient<T>(
    tenantId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    let destroyClient = false;
    try {
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      } catch (error) {
        destroyClient = true;
        throw error;
      }
      try {
        const value = await fn(client);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
        throw error;
      }
    } finally {
      client.release(destroyClient || undefined);
    }
  }

  async function runOnPool(sql: string, params?: readonly SqlValue[]): Promise<RunResult> {
    assertOpen();
    const translated = translatePlaceholders(sql);
    const values = normalizePostgresParams(params);

    if (!isInsertStatement(translated)) {
      const result = await pool.query(translated, values);
      return { changes: result.rowCount ?? 0, lastInsertRowid: 0 };
    }

    if (hasReturningClause(translated)) {
      const result = await pool.query(translated, values);
      return {
        changes: result.rowCount ?? 0,
        lastInsertRowid: extractLastInsertRowid(result, true),
      };
    }

    const withReturning = `${stripTrailingSemicolon(translated)} RETURNING id`;
    try {
      const result = await pool.query(withReturning, values);
      return {
        changes: result.rowCount ?? 0,
        lastInsertRowid: extractLastInsertRowid(result, false),
      };
    } catch (error) {
      if (isUndefinedColumnError(error)) {
        const fallback = await pool.query(translated, values);
        return { changes: fallback.rowCount ?? 0, lastInsertRowid: 0 };
      }
      throw error;
    }
  }

  async function runOnClient(
    client: PoolClient,
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<RunResult> {
    const translated = translatePlaceholders(sql);
    const values = normalizePostgresParams(params);

    if (!isInsertStatement(translated)) {
      const result = await client.query(translated, values);
      return { changes: result.rowCount ?? 0, lastInsertRowid: 0 };
    }

    if (hasReturningClause(translated)) {
      const result = await client.query(translated, values);
      return {
        changes: result.rowCount ?? 0,
        lastInsertRowid: extractLastInsertRowid(result, true),
      };
    }

    const withReturning = `${stripTrailingSemicolon(translated)} RETURNING id`;
    // Guard the speculative RETURNING id probe with a savepoint so a 42703
    // error on id-less tables never aborts the surrounding transaction.
    const sp = `__loredesk_ins_${++insertSavepointSeq}`;
    await client.query(`SAVEPOINT ${sp}`);
    let result: QueryResult<QueryResultRow>;
    try {
      result = await client.query(withReturning, values);
    } catch (error) {
      if (isUndefinedColumnError(error)) {
        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        const fallback = await client.query(translated, values);
        return { changes: fallback.rowCount ?? 0, lastInsertRowid: 0 };
      }
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Preserve the original query error if rollback fails.
      }
      throw error;
    }
    await client.query(`RELEASE SAVEPOINT ${sp}`);
    return {
      changes: result.rowCount ?? 0,
      lastInsertRowid: extractLastInsertRowid(result, false),
    };
  }

  function createTxHandle(
    client: PoolClient,
    isActive: () => boolean,
    enqueueTx: <T>(op: () => Promise<T>) => Promise<T>,
  ): Storage {
    function assertTxActive(): void {
      if (!isActive()) throw new Error("Transaction is no longer active");
    }

    const handle: Storage = {
      dialect: "postgres",
      run: (sql, params) =>
        enqueueTx(async () => {
          assertTxActive();
          return runOnClient(client, sql, params);
        }),
      all: <T>(sql: string, params?: readonly SqlValue[]): Promise<T[]> =>
        enqueueTx(async () => {
          assertTxActive();
          const result = await client.query(
            translatePlaceholders(sql),
            normalizePostgresParams(params),
          );
          return result.rows as T[];
        }),
      get: <T>(sql: string, params?: readonly SqlValue[]): Promise<T | undefined> =>
        enqueueTx(async () => {
          assertTxActive();
          const result = await client.query(
            translatePlaceholders(sql),
            normalizePostgresParams(params),
          );
          return result.rows[0] as T | undefined;
        }),
      exec: (sql) =>
        enqueueTx(async () => {
          assertTxActive();
          await client.query(sql);
        }),
      transaction: async <T>(fn: (tx: Storage) => Promise<T>): Promise<T> => {
        const sp = `sp_${++savepointSeq}`;
        await enqueueTx(async () => {
          assertTxActive();
          await client.query(`SAVEPOINT ${sp}`);
        });
        try {
          const value = await fn(handle);
          await enqueueTx(async () => {
            assertTxActive();
            await client.query(`RELEASE SAVEPOINT ${sp}`);
          });
          return value;
        } catch (error) {
          try {
            await enqueueTx(async () => {
              if (!isActive()) return;
              await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
              await client.query(`RELEASE SAVEPOINT ${sp}`);
            });
          } catch {
            // Preserve the original error if rollback fails.
          }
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
    dialect: "postgres",
    run: async (sql, params) => {
      assertOpen();
      if (effectiveTenantId === null) {
        return runOnPool(sql, params);
      }
      return withTenantClient(effectiveTenantId, (client) => runOnClient(client, sql, params));
    },
    all: async <T>(sql: string, params?: readonly SqlValue[]): Promise<T[]> => {
      assertOpen();
      const translated = translatePlaceholders(sql);
      const values = normalizePostgresParams(params);
      if (effectiveTenantId === null) {
        const result = await pool.query(translated, values);
        return result.rows as T[];
      }
      return withTenantClient(effectiveTenantId, async (client) => {
        const result = await client.query(translated, values);
        return result.rows as T[];
      });
    },
    get: async <T>(sql: string, params?: readonly SqlValue[]): Promise<T | undefined> => {
      assertOpen();
      const translated = translatePlaceholders(sql);
      const values = normalizePostgresParams(params);
      if (effectiveTenantId === null) {
        const result = await pool.query(translated, values);
        return result.rows[0] as T | undefined;
      }
      return withTenantClient(effectiveTenantId, async (client) => {
        const result = await client.query(translated, values);
        return result.rows[0] as T | undefined;
      });
    },
    exec: (sql) =>
      enqueue(async () => {
        assertOpen();
        if (effectiveTenantId === null) {
          await pool.query(sql);
          return;
        }
        await withTenantClient(effectiveTenantId, async (client) => {
          await client.query(sql);
        });
      }),
    transaction: <T>(fn: (tx: Storage) => Promise<T>): Promise<T> =>
      enqueue(async () => {
        assertOpen();
        const client = await pool.connect();
        let txActive = true;
        let destroyClient = false;
        let txTail: Promise<unknown> = Promise.resolve();
        const enqueueTx = <U>(op: () => Promise<U>): Promise<U> => {
          const result = txTail.then(op, op);
          txTail = result.catch(() => undefined);
          return result;
        };
        try {
          try {
            await client.query("BEGIN");
            if (effectiveTenantId !== null) {
              await client.query("SELECT set_config('app.tenant_id', $1, true)", [
                effectiveTenantId,
              ]);
            }
          } catch (error) {
            destroyClient = true;
            throw error;
          }
          try {
            const value = await fn(createTxHandle(client, () => txActive, enqueueTx));
            txActive = false;
            await enqueueTx(() => client.query("COMMIT"));
            return value;
          } catch (error) {
            txActive = false;
            try {
              await enqueueTx(() => client.query("ROLLBACK"));
            } catch {
              destroyClient = true;
            }
            throw error;
          }
        } finally {
          txActive = false;
          client.release(destroyClient || undefined);
        }
      }),
    close: (): Promise<void> => {
      if (closePromise !== undefined) return closePromise;
      closed = true;
      closePromise = enqueue(async () => {
        await pool.end();
      });
      return closePromise;
    },
  };
}
