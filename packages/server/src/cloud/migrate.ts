import {
  type Clock,
  getBundledPostgresMigrations,
  migrate,
  openPostgresStorage,
  type Storage,
  systemClock,
} from "@loredesk/core";

export interface MigrateCloudPostgresStorageConfig {
  connectionString: string;
  max: number;
  idleTimeoutMillis: number;
  tenantId: null;
  schema?: string;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
}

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
  /** Optional storage factory (defaults to `openPostgresStorage`; useful for tests). */
  storageFactory?: (config: MigrateCloudPostgresStorageConfig) => Storage;
}

export interface MigrateCloudPostgresResult {
  applied: string[];
  total: number;
}

/**
 * Applies all bundled PostgreSQL migrations (001–018) out-of-band against the Cloud database.
 * Intended for deploy / CI jobs using a direct migration-role connection string — never called
 * inside a Cloudflare Worker request handler.
 */
export async function migrateCloudPostgres(
  options: MigrateCloudPostgresOptions,
): Promise<MigrateCloudPostgresResult> {
  const connectionString = options.connectionString.trim();
  if (!connectionString) {
    throw new RangeError("migrateCloudPostgres requires a non-empty PostgreSQL connectionString.");
  }

  const clock = options.clock ?? systemClock;
  const migrations = getBundledPostgresMigrations();
  const createStorage =
    options.storageFactory ??
    ((config: MigrateCloudPostgresStorageConfig) => openPostgresStorage(config));

  const storage = createStorage({
    connectionString,
    max: 1,
    idleTimeoutMillis: 0,
    tenantId: null,
    ...(options.schema !== undefined ? { schema: options.schema } : {}),
    ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
    ...(options.statementTimeoutMs !== undefined
      ? { statementTimeoutMs: options.statementTimeoutMs }
      : {}),
  });

  let migrationFailed = false;
  try {
    const applied = await migrate(storage, migrations, () => clock.now());
    return { applied, total: migrations.length };
  } catch (error) {
    migrationFailed = true;
    throw error;
  } finally {
    if (migrationFailed) {
      // Preserve the original migration error even if storage.close() also rejects.
      await storage.close().catch(() => {});
    } else {
      await storage.close();
    }
  }
}
