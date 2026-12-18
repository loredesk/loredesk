import {
  type Clock,
  getBundledPostgresMigrations,
  migrate,
  openPostgresStorage,
  systemClock,
} from "@loredesk/core";

export interface MigrateCloudPostgresOptions {
  /** Direct PostgreSQL connection string (run out-of-band from deploy/CI, not through a Worker request). */
  connectionString: string;
  /** Optional PostgreSQL schema applied via `search_path`. */
  schema?: string;
  /** Optional PostgreSQL `lock_timeout` in milliseconds. */
  lockTimeoutMs?: number;
  /** Optional PostgreSQL `statement_timeout` in milliseconds. */
  statementTimeoutMs?: number;
  /** Injectable clock for migration timestamps (defaults to `systemClock`). */
  clock?: Clock;
}

export interface MigrateCloudPostgresResult {
  /** Migration IDs applied during this run (empty when already up to date). */
  applied: string[];
  /** Total number of bundled PostgreSQL migrations evaluated. */
  total: number;
}

/**
 * Out-of-band PostgreSQL migration runner for Loredesk Cloud deployments.
 *
 * Uses `tenantId: null` so DDL and schema_migrations management run with the migration role
 * outside any tenant RLS session. Never invoke this inside a Cloudflare Worker request handler.
 */
export async function migrateCloudPostgres(
  options: MigrateCloudPostgresOptions,
): Promise<MigrateCloudPostgresResult> {
  const connectionString = options.connectionString.trim();
  if (connectionString.length === 0) {
    throw new RangeError("PostgreSQL connectionString must be non-empty");
  }

  const clock = options.clock ?? systemClock;
  const migrations = getBundledPostgresMigrations();
  const storage = openPostgresStorage({
    connectionString,
    max: 1,
    idleTimeoutMillis: 0,
    tenantId: null,
    ...(options.schema !== undefined && options.schema.trim() !== ""
      ? { schema: options.schema.trim() }
      : {}),
    ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
    ...(options.statementTimeoutMs !== undefined
      ? { statementTimeoutMs: options.statementTimeoutMs }
      : {}),
  });

  try {
    const applied = await migrate(storage, migrations, () => clock.now());
    return { applied, total: migrations.length };
  } finally {
    await storage.close();
  }
}
