import { readdir, readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { DESK_ID_PATTERN, readDeskId } from "./desk-id.js";
import { getBundledMigrations, loadBundledMigrations, migrate } from "./migrate.js";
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

  it("matches every .sql file on disk in migrations/ 1:1 in order and byte-for-byte", async () => {
    const migrationsDir = new URL("./migrations/", import.meta.url);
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

  it("applies all bundled migrations and afterSql steps cleanly against a fresh SQLite database", async () => {
    const storage = openSqliteStorage();
    opened.push(storage);
    const clock = createFakeClock("2026-12-18T00:00:00.000Z");

    const migrations = await loadBundledMigrations();
    expect(migrations).toHaveLength(17);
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
