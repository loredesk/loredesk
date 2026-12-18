import { readdir, readFile } from "node:fs/promises";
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

const MIGRATION_FILE = /^\d{3}_[a-z0-9_]+\.sql$/;

/** Reads the numbered SQL files shipped in ./migrations and attaches any programmatic steps. */
export async function loadBundledMigrations(): Promise<Migration[]> {
  const dir = new URL("./migrations/", import.meta.url);
  const names = (await readdir(dir)).filter((name) => MIGRATION_FILE.test(name)).sort();
  return Promise.all(
    names.map(async (name) => {
      const id = name.slice(0, -".sql".length);
      const sql = await readFile(new URL(name, dir), "utf8");
      const afterSql = MIGRATION_STEPS[id];
      return afterSql ? { id, sql, afterSql } : { id, sql };
    }),
  );
}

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
  await storage.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const rows = await storage.all<{ id: string }>("SELECT id FROM schema_migrations");
  const done = new Set(rows.map((row) => row.id));
  const applied: string[] = [];
  for (const migration of [...migrations].sort((a, b) => a.id.localeCompare(b.id))) {
    if (done.has(migration.id)) continue;
    const ran = await storage.transaction(async (tx) => {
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
