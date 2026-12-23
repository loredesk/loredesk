import { readdir, readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { DESK_ID_PATTERN, readDeskId } from "./desk-id.js";
import {
  getBundledMigrations,
  getBundledPostgresMigrations,
  loadBundledMigrations,
  loadBundledPostgresMigrations,
  migrate,
} from "./migrate.js";
import { MIGRATION_STEPS } from "./migration-steps.js";
import { openSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";

const MIGRATION_FILE = /^\d{3}_[a-z0-9_]+\.sql$/;

const opened: Storage[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
});

describe("bundled migrations", () => {
  it("has zero node:fs imports in migrate.ts and bundled-migrations.ts", async () => {
    const migrateSrc = await readFile(new URL("./migrate.ts", import.meta.url), "utf8");
    const bundledSrc = await readFile(new URL("./bundled-migrations.ts", import.meta.url), "utf8");

    expect(migrateSrc).not.toMatch(/["']node:fs(?:\/promises)?["']/);
    expect(migrateSrc).not.toMatch(/\bfrom\s+["']fs(?:\/promises)?["']/);
    expect(bundledSrc).not.toMatch(/["']node:fs(?:\/promises)?["']/);
    expect(bundledSrc).not.toMatch(/\bfrom\s+["']fs(?:\/promises)?["']/);
  });

  it("contains only sqlite/ and postgres/ subdirectories inside migrations/", async () => {
    const migrationsRoot = new URL("./migrations/", import.meta.url);
    const entries = await readdir(migrationsRoot, { withFileTypes: true });
    const names = entries.map((e) => e.name).sort();
    expect(names).toEqual(["postgres", "sqlite"]);
    for (const entry of entries) {
      expect(entry.isDirectory()).toBe(true);
    }
  });

  it("matches every .sql file on disk in migrations/sqlite/ 1:1 in order and byte-for-byte", async () => {
    const migrationsDir = new URL("./migrations/sqlite/", import.meta.url);
    const entries = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    expect(entries.length).toBeGreaterThan(0);
    for (const name of entries) {
      expect(name).toMatch(MIGRATION_FILE);
    }

    const expected = await Promise.all(
      entries.map(async (name) => ({
        id: name.slice(0, -".sql".length),
        sql: await readFile(new URL(name, migrationsDir), "utf8"),
      })),
    );

    const asyncBundled = await loadBundledMigrations();
    const syncBundled = getBundledMigrations();

    expect(asyncBundled.map((m) => m.id)).toEqual(expected.map((m) => m.id));
    expect(syncBundled.map((m) => m.id)).toEqual(expected.map((m) => m.id));

    for (let i = 0; i < expected.length; i++) {
      const disk = expected[i];
      const bundled = asyncBundled[i];
      const syncItem = syncBundled[i];
      expect(bundled?.sql).toBe(disk?.sql);
      expect(syncItem?.sql).toBe(disk?.sql);
      const expectedStep = disk ? MIGRATION_STEPS[disk.id] : undefined;
      expect(bundled?.afterSql).toBe(expectedStep);
      expect(syncItem?.afterSql).toBe(expectedStep);
    }
  });

  it("matches every .sql file on disk in migrations/postgres/ 1:1 with sqlite ids, order, and byte-for-byte content", async () => {
    const sqliteDir = new URL("./migrations/sqlite/", import.meta.url);
    const postgresDir = new URL("./migrations/postgres/", import.meta.url);
    const sqliteFiles = (await readdir(sqliteDir)).sort();
    const postgresFiles = (await readdir(postgresDir)).sort();

    expect(postgresFiles).toEqual(sqliteFiles);
    expect(postgresFiles).toHaveLength(22);
    for (const name of postgresFiles) {
      expect(name).toMatch(MIGRATION_FILE);
    }

    const expected = await Promise.all(
      postgresFiles.map(async (name) => ({
        id: name.slice(0, -".sql".length),
        sql: await readFile(new URL(name, postgresDir), "utf8"),
      })),
    );

    const sqliteBundled = getBundledMigrations();
    const pgSyncBundled = getBundledPostgresMigrations();
    const pgAsyncBundled = await loadBundledPostgresMigrations();

    expect(pgSyncBundled).toHaveLength(22);
    expect(pgSyncBundled.map((m) => m.id)).toEqual(sqliteBundled.map((m) => m.id));
    expect(pgAsyncBundled.map((m) => m.id)).toEqual(sqliteBundled.map((m) => m.id));

    expect(pgSyncBundled.find((m) => m.id === "010_content_author")?.afterSql).toBe(
      MIGRATION_STEPS["010_content_author"],
    );
    expect(pgSyncBundled.find((m) => m.id === "016_desk_id")?.afterSql).toBe(
      MIGRATION_STEPS["016_desk_id"],
    );

    for (let i = 0; i < expected.length; i++) {
      const disk = expected[i];
      const syncItem = pgSyncBundled[i];
      const asyncItem = pgAsyncBundled[i];
      expect(syncItem?.sql).toBe(disk?.sql);
      expect(asyncItem?.sql).toBe(disk?.sql);
      const expectedStep = disk ? MIGRATION_STEPS[disk.id] : undefined;
      expect(syncItem?.afterSql).toBe(expectedStep);
      expect(asyncItem?.afterSql).toBe(expectedStep);
    }
  });

  it("contains no SQLite-only constructs or placeholders in bundled PostgreSQL migrations", () => {
    const pgMigrations = getBundledPostgresMigrations();
    expect(pgMigrations).toHaveLength(22);

    for (const { id, sql } of pgMigrations) {
      expect(sql, `${id} must not reference fts5`).not.toMatch(/fts5/i);
      expect(sql, `${id} must not use VIRTUAL TABLE`).not.toMatch(/\bVIRTUAL\s+TABLE\b/i);
      expect(sql, `${id} must not use AUTOINCREMENT`).not.toMatch(/\bAUTOINCREMENT\b/i);
      expect(sql, `${id} must not use INSERT OR`).not.toMatch(/\bINSERT\s+OR\b/i);
      expect(sql, `${id} must not use BLOB type`).not.toMatch(/\bBLOB\b/i);
      expect(sql, `${id} must not use bare REAL column type`).not.toMatch(/\sREAL\b/i);
      expect(sql, `${id} must not contain ? characters`).not.toContain("?");
    }

    const sqliteVectors = getBundledMigrations().find((m) => m.id === "019_concept_vectors");
    const pgVectors = pgMigrations.find((m) => m.id === "019_concept_vectors");
    expect(sqliteVectors?.sql).toContain("CREATE TABLE IF NOT EXISTS concept_vectors");
    expect(sqliteVectors?.sql).toContain("CREATE INDEX IF NOT EXISTS concept_vectors_model_dims");
    expect(pgVectors?.sql).toContain("CREATE TABLE IF NOT EXISTS concept_vectors");
    expect(pgVectors?.sql).toContain("CREATE INDEX IF NOT EXISTS concept_vectors_model_dims");
    expect(pgVectors?.sql).toMatch(/concept_id\s+TEXT\s+COLLATE\s+"C"\s+PRIMARY\s+KEY\s*,/);
    expect(pgVectors?.sql).not.toMatch(/\bREFERENCES\b/i);
    const sqliteWebhookChannels = getBundledMigrations().find(
      (m) => m.id === "020_webhook_channels",
    );
    const pgWebhookChannels = pgMigrations.find((m) => m.id === "020_webhook_channels");
    expect(sqliteWebhookChannels?.sql).toContain("ALTER TABLE webhooks ADD COLUMN channel");
    expect(sqliteWebhookChannels?.sql).toContain("ALTER TABLE webhooks ADD COLUMN filter_mode");
    expect(pgWebhookChannels?.sql).toContain(
      'ALTER TABLE webhooks ADD COLUMN channel TEXT COLLATE "C"',
    );
    expect(pgWebhookChannels?.sql).toContain(
      'ALTER TABLE webhooks ADD COLUMN filter_mode TEXT COLLATE "C"',
    );
    const sqliteTaskSchedule = getBundledMigrations().find((m) => m.id === "021_task_schedule");
    const pgTaskSchedule = pgMigrations.find((m) => m.id === "021_task_schedule");
    expect(sqliteTaskSchedule?.sql).toContain("ALTER TABLE tasks ADD COLUMN start_date TEXT;");
    expect(sqliteTaskSchedule?.sql).toContain(
      "CREATE INDEX IF NOT EXISTS tasks_project_schedule ON tasks(project_id, start_date, due_at);",
    );
    expect(pgTaskSchedule?.sql).toContain(
      'ALTER TABLE tasks ADD COLUMN start_date TEXT COLLATE "C";',
    );
    expect(pgTaskSchedule?.sql).toContain(
      "CREATE INDEX IF NOT EXISTS tasks_project_schedule ON tasks(project_id, start_date, due_at);",
    );
    const sqliteTaskSortOrder = getBundledMigrations().find((m) => m.id === "022_task_sort_order");
    const pgTaskSortOrder = pgMigrations.find((m) => m.id === "022_task_sort_order");
    expect(sqliteTaskSortOrder?.sql).toContain("ALTER TABLE tasks ADD COLUMN sort_order INTEGER;");
    expect(sqliteTaskSortOrder?.sql).toContain(
      "CREATE INDEX IF NOT EXISTS tasks_sort_order ON tasks(project_id, sort_order);",
    );
    expect(pgTaskSortOrder?.sql).toContain("ALTER TABLE tasks ADD COLUMN sort_order INTEGER;");
    expect(pgTaskSortOrder?.sql).toContain(
      "CREATE INDEX IF NOT EXISTS tasks_sort_order ON tasks(project_id, sort_order);",
    );
  });

  it("applies all bundled migrations and afterSql steps cleanly against a fresh SQLite database", async () => {
    const storage = openSqliteStorage();
    opened.push(storage);
    const clock = createFakeClock("2026-12-18T00:00:00.000Z");

    const migrations = await loadBundledMigrations();
    expect(migrations).toHaveLength(22);
    expect(migrations.find((m) => m.id === "010_content_author")?.afterSql).toBeTypeOf("function");
    expect(migrations.find((m) => m.id === "016_desk_id")?.afterSql).toBeTypeOf("function");

    const applied = await migrate(storage, migrations, () => clock.now());
    expect(applied).toEqual(migrations.map((m) => m.id));

    const recorded = await storage.all<{ id: string }>(
      "SELECT id FROM schema_migrations ORDER BY id ASC",
    );
    expect(recorded.map((r) => r.id)).toEqual(migrations.map((m) => m.id));

    // Verify 016_desk_id afterSql populated a valid desk_id in desk_settings.
    const deskId = await readDeskId(storage);
    expect(deskId).toMatch(DESK_ID_PATTERN);

    // Re-running is an idempotent no-op.
    expect(await migrate(storage, migrations, () => clock.now())).toEqual([]);
  });
});
