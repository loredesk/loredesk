import {
  BUNDLED_POSTGRES_SQL_MIGRATIONS,
  BUNDLED_SQL_MIGRATIONS,
  type BundledSqlMigration,
} from "./bundled-migrations.js";
import { MIGRATION_STEPS, type MigrationStep } from "./migration-steps.js";
import type { Storage } from "./types.js";

export type { MigrationStep };

export interface Migration {
  /** File name without extension, e.g. "001_init". Ordered lexicographically. */
  id: string;
  sql: string;
  /** Optional programmatic step run after `sql` in the same transaction. */
  afterSql?: MigrationStep;
}

function attachMigrationSteps(bundled: readonly BundledSqlMigration[]): Migration[] {
  return bundled.map(({ id, sql }) => {
    const afterSql = MIGRATION_STEPS[id];
    return afterSql ? { id, sql, afterSql } : { id, sql };
  });
}

/** Returns the bundled SQLite SQL migrations in order with any programmatic steps attached. */
export function getBundledMigrations(): Migration[] {
  return attachMigrationSteps(BUNDLED_SQL_MIGRATIONS);
}

/** Async wrapper around `getBundledMigrations()` kept for backwards compatibility. */
export async function loadBundledMigrations(): Promise<Migration[]> {
  return getBundledMigrations();
}

/** Returns the bundled PostgreSQL SQL migrations in order with any programmatic steps attached. */
export function getBundledPostgresMigrations(): Migration[] {
  return attachMigrationSteps(BUNDLED_POSTGRES_SQL_MIGRATIONS);
}

/** Async wrapper around `getBundledPostgresMigrations()`. */
export async function loadBundledPostgresMigrations(): Promise<Migration[]> {
  return getBundledPostgresMigrations();
}

const POSTGRES_MIGRATE_ADVISORY_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtext('loredesk_schema_migrations'), hashtext(current_schema()))";

/**
 * Applies migrations that are not recorded yet, each in its own transaction.
 * Re-checks schema_migrations inside each transaction so concurrent processes
 * opening the same database apply each migration once.
 * Re-running is a no-op. Returns the ids applied by this call.
 */
export async function migrate(
  storage: Storage,
  migrations: readonly Migration[],
  now: () => string,
): Promise<string[]> {
  if (storage.dialect === "postgres") {
    await storage.transaction(async (tx) => {
      await tx.exec(POSTGRES_MIGRATE_ADVISORY_LOCK_SQL);
      await tx.exec(
        "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
    });
  } else {
    await storage.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
  }
  const rows = await storage.all<{ id: string }>("SELECT id FROM schema_migrations");
  const done = new Set(rows.map((row) => row.id));
  const applied: string[] = [];
  for (const migration of [...migrations].sort((a, b) => a.id.localeCompare(b.id))) {
    if (done.has(migration.id)) continue;
    const ran = await storage.transaction(async (tx) => {
      if (tx.dialect === "postgres") {
        await tx.exec(POSTGRES_MIGRATE_ADVISORY_LOCK_SQL);
      }
      const existing = await tx.get<{ id: string }>(
        "SELECT id FROM schema_migrations WHERE id = ?",
        [migration.id],
      );
      if (existing) return false;
      await tx.exec(migration.sql);
      if (migration.afterSql) {
        await migration.afterSql(tx, now);
      }
      await tx.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [
        migration.id,
        now(),
      ]);
      return true;
    });
    if (ran) applied.push(migration.id);
  }
  return applied;
}
