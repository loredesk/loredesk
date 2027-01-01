import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { encodeMeta } from "../concepts/revisions.js";
import { createDesk, openDesk } from "../desk.js";
import { exportBundle } from "../okf/export.js";
import { importBundle } from "../okf/import.js";
import {
  DESK_ID_PATTERN,
  DESK_ID_SETTING_KEY,
  ensureDeskId,
  readDeskId,
  readDeskIdFromFile,
} from "./desk-id.js";
import { loadBundledMigrations, migrate } from "./migrate.js";
import { openDatabase } from "./open.js";
import { openSqliteStorage } from "./sqlite.js";
import type { SqlValue, Storage } from "./types.js";

const opened: Storage[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
});

function memory(): Storage {
  const s = openSqliteStorage();
  opened.push(s);
  return s;
}

describe("sqlite storage", () => {
  it("runs, gets and lists rows", async () => {
    const s = memory();
    await s.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
    const r = await s.run("INSERT INTO t (name) VALUES (?)", ["a"]);
    expect(r).toEqual({ changes: 1, lastInsertRowid: 1 });
    await s.run("INSERT INTO t (name) VALUES (?)", ["b"]);
    expect(await s.get<{ name: string }>("SELECT name FROM t WHERE id = ?", [2])).toMatchObject({
      name: "b",
    });
    expect((await s.all("SELECT * FROM t")).length).toBe(2);
    expect(await s.get("SELECT * FROM t WHERE id = 99")).toBeUndefined();
  });

  it("rolls back a failed transaction", async () => {
    const s = memory();
    await s.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    await expect(
      s.transaction(async (tx) => {
        await tx.run("INSERT INTO t (id) VALUES (1)");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await s.all("SELECT * FROM t")).toEqual([]);
  });

  it("nested transactions use savepoints", async () => {
    const s = memory();
    await s.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    await s.transaction(async (tx) => {
      await tx.run("INSERT INTO t (id) VALUES (1)");
      await expect(
        tx.transaction(async (inner) => {
          await inner.run("INSERT INTO t (id) VALUES (2)");
          throw new Error("inner");
        }),
      ).rejects.toThrow("inner");
      await tx.transaction(async (inner) => {
        await inner.run("INSERT INTO t (id) VALUES (3)");
      });
    });
    const ids = (await s.all<{ id: number }>("SELECT id FROM t ORDER BY id")).map((r) => r.id);
    expect(ids).toEqual([1, 3]);
  });

  it("serialises concurrent transactions on one connection", async () => {
    const s = memory();
    await s.exec("CREATE TABLE counter (n INTEGER NOT NULL); INSERT INTO counter VALUES (0)");
    const bump = () =>
      s.transaction(async (tx) => {
        const row = await tx.get<{ n: number }>("SELECT n FROM counter");
        await new Promise((resolve) => setTimeout(resolve, 1));
        await tx.run("UPDATE counter SET n = ?", [(row?.n ?? 0) + 1]);
      });
    await Promise.all(Array.from({ length: 20 }, bump));
    expect(await s.get("SELECT n FROM counter")).toMatchObject({ n: 20 });
  });

  it("enforces foreign keys", async () => {
    const s = memory();
    await s.exec("CREATE TABLE p (id TEXT PRIMARY KEY); CREATE TABLE c (p TEXT REFERENCES p(id))");
    await expect(s.run("INSERT INTO c VALUES ('missing')")).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("migrations", () => {
  it("migrates a fresh database and re-running is a no-op", async () => {
    const s = memory();
    const clock = createFakeClock();
    const migrations = await loadBundledMigrations();
    expect(migrations[0]?.id).toBe("001_init");
    const first = await migrate(s, migrations, clock.now);
    expect(first).toEqual(migrations.map((m) => m.id));
    const second = await migrate(s, migrations, clock.now);
    expect(second).toEqual([]);
    const tables = (
      await s.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    for (const t of [
      "actors",
      "changes",
      "concepts",
      "concept_revisions",
      "tags",
      "links",
      "concepts_fts",
      "projects",
      "tasks",
      "task_deps",
      "events",
      "scratch",
      "concept_stats",
      "sections",
      "link_meta",
      "sleeps",
      "actor_roles",
      "desk_settings",
      "scratch_promotions",
    ]) {
      expect(tables).toContain(t);
    }
  });

  it("FTS5 query works", async () => {
    const s = memory();
    await migrate(s, await loadBundledMigrations(), createFakeClock().now);
    const { lastInsertRowid } = await s.run("INSERT INTO concept_search (concept_id) VALUES (?)", [
      "company/pricing",
    ]);
    await s.run(
      "INSERT INTO concepts_fts (rowid, id, title, description, tags, body) VALUES (?, ?, ?, ?, ?, ?)",
      [
        lastInsertRowid,
        "company/pricing",
        "Pricing",
        "How we price",
        "sales",
        "Discounts are capped",
      ],
    );
    const hits = await s.all<{ concept_id: string }>(
      `SELECT cs.concept_id FROM concepts_fts f JOIN concept_search cs ON cs.rid = f.rowid
       WHERE concepts_fts MATCH ? ORDER BY bm25(concepts_fts)`,
      ["discounts"],
    );
    expect(hits.map((h) => h.concept_id)).toEqual(["company/pricing"]);
    await s.run("DELETE FROM concepts_fts WHERE rowid = ?", [lastInsertRowid]);
    expect(
      await s.all("SELECT rowid FROM concepts_fts WHERE concepts_fts MATCH 'discounts'"),
    ).toEqual([]);
  });

  it("openDatabase migrates a file database once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-"));
    try {
      const path = join(dir, "lore.db");
      const a = await openDatabase({ path });
      await a.close();
      const b = await openDatabase({ path });
      const rows = await b.all("SELECT id FROM schema_migrations");
      expect(rows.length).toBe((await loadBundledMigrations()).length);
      await b.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("003 backfills the trigram index for concepts written before it", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const now = createFakeClock().now;
    await migrate(
      s,
      all.filter((m) => m.id < "003"),
      now,
    );
    await s.run(
      "INSERT INTO concepts (id, type, title, tags, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["company/pricing", "Policy", "Pricing", '["sales"]', "Discounts", "t", "t"],
    );
    await s.run("INSERT INTO concept_search (concept_id) VALUES ('company/pricing')");
    expect(
      await migrate(
        s,
        all.filter((m) => m.id < "004"),
        now,
      ),
    ).toEqual(["003_search_trigram"]);
    const hits = await s.all<{ concept_id: string }>(
      `SELECT cs.concept_id FROM concepts_fts_tri f JOIN concept_search cs ON cs.rid = f.rowid
       WHERE concepts_fts_tri MATCH 'scount'`,
    );
    expect(hits.map((h) => h.concept_id)).toEqual(["company/pricing"]);
  });

  it("007_stats backfills concept_stats (including cited_by_tasks) and link_meta on a v0.1 DB", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const now = createFakeClock("2026-12-16T09:00:00.000Z").now;

    // Apply only v0.1 migrations (001 through 006).
    const v01 = all.filter((m) => m.id < "007");
    expect(v01.map((m) => m.id)).toEqual([
      "001_init",
      "002_revision_storage",
      "003_search_trigram",
      "004_task_deps",
      "005_scratch",
      "006_event_lease_owner",
    ]);
    await migrate(s, v01, now);

    // Seed v0.1 concepts, tasks, and links (including non-default link metadata).
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "human:patryk",
      "human",
      "patryk",
      "2026-12-01T00:00:00.000Z",
    ]);
    for (const [id, type] of [
      ["company/pricing", "Policy"],
      ["customers/acme", "Customer"],
      ["notes/lonely", "Note"],
      ["tasks/t-aaaaaa", "Task"],
      ["tasks/t-bbbbbb", "Task"],
    ] as const) {
      await s.run(
        `INSERT INTO concepts (id, type, title, tags, extra, body, status, author, version, created_at, updated_at)
         VALUES (?, ?, ?, '[]', '{}', '', 'published', 'human:patryk', 1, 't', 't')`,
        [id, type, id],
      );
    }
    for (const taskId of ["tasks/t-aaaaaa", "tasks/t-bbbbbb"]) {
      await s.run("INSERT INTO tasks (concept_id, created_by) VALUES (?, 'human:patryk')", [
        taskId,
      ]);
    }
    // Task A links pricing twice (two labels), acme once, itself once, and a broken link.
    // Task B links pricing once. Non-task pricing links acme with custom weight/kind.
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "tasks/t-aaaaaa",
      "company/pricing",
      "Pricing",
      0.5,
      null,
    ]);
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "tasks/t-aaaaaa",
      "company/pricing",
      "Discount cap",
      0.5,
      null,
    ]);
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "tasks/t-aaaaaa",
      "customers/acme",
      "ACME",
      0.5,
      null,
    ]);
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "tasks/t-aaaaaa",
      "tasks/t-aaaaaa",
      "Self",
      0.5,
      null,
    ]);
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "tasks/t-aaaaaa",
      "company/missing",
      "Broken",
      0.5,
      null,
    ]);
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "tasks/t-bbbbbb",
      "company/pricing",
      "Policy",
      0.5,
      null,
    ]);
    await s.run("INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)", [
      "company/pricing",
      "customers/acme",
      "ACME",
      0.9,
      "references",
    ]);

    // Now migrate to 007_stats.
    expect(
      await migrate(
        s,
        all.filter((m) => m.id < "008"),
        now,
      ),
    ).toEqual(["007_stats"]);

    const stats = await s.all<{
      concept_id: string;
      reads: number;
      reads_since_sleep: number;
      last_read_at: string | null;
      cited_by_tasks: number;
      salience: number;
    }>("SELECT * FROM concept_stats ORDER BY concept_id");
    expect(stats).toEqual([
      {
        concept_id: "company/pricing",
        reads: 0,
        reads_since_sleep: 0,
        last_read_at: null,
        cited_by_tasks: 2,
        salience: 0.5,
      },
      {
        concept_id: "customers/acme",
        reads: 0,
        reads_since_sleep: 0,
        last_read_at: null,
        cited_by_tasks: 1,
        salience: 0.5,
      },
      {
        concept_id: "notes/lonely",
        reads: 0,
        reads_since_sleep: 0,
        last_read_at: null,
        cited_by_tasks: 0,
        salience: 0.5,
      },
      {
        concept_id: "tasks/t-aaaaaa",
        reads: 0,
        reads_since_sleep: 0,
        last_read_at: null,
        cited_by_tasks: 0,
        salience: 0.5,
      },
      {
        concept_id: "tasks/t-bbbbbb",
        reads: 0,
        reads_since_sleep: 0,
        last_read_at: null,
        cited_by_tasks: 0,
        salience: 0.5,
      },
    ]);

    const linkMeta = await s.all("SELECT * FROM link_meta ORDER BY src, dst");
    expect(linkMeta).toEqual([
      { src: "company/pricing", dst: "customers/acme", weight: 0.9, kind: "references" },
    ]);

    // sections table exists and starts empty.
    expect(await s.all("SELECT * FROM sections")).toEqual([]);
  });

  it("008_sleep migrates cleanly on a DB already at 007 with existing data", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const now = createFakeClock("2026-12-16T09:00:00.000Z").now;

    // Apply 001 through 007 and seed data
    await migrate(
      s,
      all.filter((m) => m.id < "008"),
      now,
    );
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:night",
      "agent",
      "night",
      "2026-12-01T00:00:00.000Z",
    ]);
    await s.run(
      `INSERT INTO concepts (id, type, title, tags, extra, body, status, author, version, created_at, updated_at)
       VALUES ('company/pricing', 'Policy', 'Pricing', '[]', '{}', '10%', 'published', 'agent:night', 1, 't', 't')`,
    );
    await s.run("INSERT INTO concept_stats (concept_id, reads) VALUES ('company/pricing', 5)");

    // Apply 008_sleep
    expect(
      await migrate(
        s,
        all.filter((m) => m.id < "009"),
        now,
      ),
    ).toEqual(["008_sleep"]);

    // Existing data preserved
    expect(
      await s.get("SELECT reads FROM concept_stats WHERE concept_id = 'company/pricing'"),
    ).toEqual({ reads: 5 });

    // actor_roles enforces CHECK and FK cascade
    await s.run(
      "INSERT INTO actor_roles (actor, role, granted_at) VALUES ('agent:night', 'sleeper', ?)",
      [now()],
    );
    await expect(
      s.run(
        "INSERT INTO actor_roles (actor, role, granted_at) VALUES ('agent:night', 'admin', ?)",
        [now()],
      ),
    ).rejects.toThrow();

    // sleeps enforces state CHECK and stores head_change + default ops '[]'
    await s.run(
      `INSERT INTO sleeps (actor, state, since_change, head_change, lease_until, packet, started_at)
       VALUES ('agent:night', 'running', 0, 1, '2026-12-16T09:30:00.000Z', '{}', '2026-12-16T09:00:00.000Z')`,
    );
    const sleepRow = await s.get<{ head_change: number; ops: string }>(
      "SELECT head_change, ops FROM sleeps WHERE id = 1",
    );
    expect(sleepRow).toEqual({ head_change: 1, ops: "[]" });
    await expect(
      s.run(
        `INSERT INTO sleeps (actor, state, since_change, head_change, lease_until, packet, started_at)
         VALUES ('agent:night', 'bogus', 0, 1, '2026-12-16T09:30:00.000Z', '{}', '2026-12-16T09:00:00.000Z')`,
      ),
    ).rejects.toThrow();

    // Index exists
    const indexes = (
      await s.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
    ).map((r) => r.name);
    expect(indexes).toContain("sleeps_state_id");
  });

  it("010_content_author and 011_scheduler migrate cleanly from 009 and backfill content_author and sleep limits", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const now = createFakeClock("2026-12-16T09:00:00.000Z").now;

    await migrate(
      s,
      all.filter((m) => m.id < "010"),
      now,
    );
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "human:patryk",
      "human",
      "patryk",
      "2026-12-01T00:00:00.000Z",
    ]);
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:night",
      "agent",
      "night",
      "2026-12-01T00:00:00.000Z",
    ]);
    await s.run(
      "INSERT INTO changes (at, actor, kind, message) VALUES ('2026-12-01T00:00:00.000Z', 'human:patryk', 'write', 'init')",
    );
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot)
       VALUES ('company/pricing', 1, 1, '{"type":"Policy"}')`,
    );
    await s.run(
      `INSERT INTO sleeps (actor, state, since_change, head_change, lease_until, packet, started_at)
       VALUES ('agent:night', 'committed', 0, 1, '2026-12-16T09:30:00.000Z', '{}', '2026-12-16T09:00:00.000Z')`,
    );

    const applied = await migrate(
      s,
      all.filter((m) => m.id < "012"),
      now,
    );
    expect(applied).toEqual(["010_content_author", "011_scheduler"]);

    const rev = await s.get<{ content_author: string | null }>(
      "SELECT content_author FROM concept_revisions WHERE concept_id = 'company/pricing' AND version = 1",
    );
    expect(rev).toEqual({ content_author: "human:patryk" });

    const sleep = await s.get<{ max_ops: number; protect: string }>(
      "SELECT max_ops, protect FROM sleeps WHERE id = 1",
    );
    expect(sleep).toEqual({ max_ops: 200, protect: "human" });

    await s.run(
      "INSERT INTO desk_settings (key, value, updated_at) VALUES ('sleep.config', '{}', ?)",
      [now()],
    );
    expect(
      await s.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = 'sleep.config'"),
    ).toEqual({ value: "{}" });
  });

  it("012_sleep_scratch migrates cleanly from 011, defaults reads_scratch to 0, and creates scratch_promotions", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const now = createFakeClock("2026-12-16T09:00:00.000Z").now;

    await migrate(
      s,
      all.filter((m) => m.id < "012"),
      now,
    );
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:night",
      "agent",
      "night",
      "2026-12-01T00:00:00.000Z",
    ]);
    await s.run(
      "INSERT INTO changes (at, actor, kind, message) VALUES ('2026-12-01T00:00:00.000Z', 'agent:night', 'sleep', 'prior')",
    );
    await s.run(
      `INSERT INTO sleeps (actor, state, since_change, head_change, lease_until, packet, started_at)
       VALUES ('agent:night', 'committed', 0, 1, '2026-12-16T09:30:00.000Z', '{}', '2026-12-16T09:00:00.000Z')`,
    );

    const applied = await migrate(
      s,
      all.filter((m) => m.id < "013"),
      now,
    );
    expect(applied).toEqual(["012_sleep_scratch"]);

    const sleep = await s.get<{ reads_scratch: number }>(
      "SELECT reads_scratch FROM sleeps WHERE id = 1",
    );
    expect(sleep).toEqual({ reads_scratch: 0 });

    // CHECK constraints reject out-of-range reads_scratch and invalid scope
    await expect(s.run("UPDATE sleeps SET reads_scratch = 2 WHERE id = 1")).rejects.toThrow();
    await expect(
      s.run(
        `INSERT INTO scratch_promotions (change_id, actor, scope, task_id, key, value_hash, concept_id, promoted_at)
         VALUES (1, 'agent:worker', 'invalid', '', 'k', 'h', 'kb/draft', ?)`,
        [now()],
      ),
    ).rejects.toThrow();

    await s.run(
      `INSERT INTO scratch_promotions (change_id, actor, scope, task_id, key, value_hash, concept_id, promoted_at)
       VALUES (1, 'agent:worker', 'agent', '', 'retry', 'abc', 'kb/retry-draft', ?)`,
      [now()],
    );
    const promo = await s.get<{ actor: string; scope: string; concept_id: string }>(
      "SELECT actor, scope, concept_id FROM scratch_promotions WHERE concept_id = 'kb/retry-draft'",
    );
    expect(promo).toEqual({ actor: "agent:worker", scope: "agent", concept_id: "kb/retry-draft" });
  });

  it("013_scratch_promotion_version migrates cleanly from 012 and backfills concept_version from concept_revisions", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const now = createFakeClock("2026-12-16T09:00:00.000Z").now;

    await migrate(
      s,
      all.filter((m) => m.id < "013"),
      now,
    );
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:night",
      "agent",
      "night",
      "2026-12-01T00:00:00.000Z",
    ]);
    await s.run(
      "INSERT INTO changes (at, actor, kind, message) VALUES ('2026-12-01T00:00:00.000Z', 'agent:night', 'write', 'v1')",
    );
    await s.run(
      "INSERT INTO changes (at, actor, kind, message) VALUES ('2026-12-02T00:00:00.000Z', 'agent:night', 'write', 'delete')",
    );
    await s.run(
      "INSERT INTO changes (at, actor, kind, message) VALUES ('2026-12-03T00:00:00.000Z', 'agent:night', 'sleep', 'promote')",
    );

    // First concept: promoted fresh at v1 in change 3
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot)
       VALUES ('kb/fresh', 1, 3, '{"type":"Concept"}')`,
    );
    // Second concept: existed at v1, tombstoned at v2, promoted at v3 in change 3
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot)
       VALUES ('kb/reused', 1, 1, '{"type":"Concept"}')`,
    );
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot)
       VALUES ('kb/reused', 2, 2, NULL)`,
    );
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot)
       VALUES ('kb/reused', 3, 3, '{"type":"Concept"}')`,
    );

    await s.run(
      `INSERT INTO scratch_promotions (change_id, actor, scope, task_id, key, value_hash, concept_id, promoted_at)
       VALUES (3, 'agent:worker', 'agent', '', 'fresh-key', 'h1', 'kb/fresh', ?)`,
      [now()],
    );
    await s.run(
      `INSERT INTO scratch_promotions (change_id, actor, scope, task_id, key, value_hash, concept_id, promoted_at)
       VALUES (3, 'agent:worker', 'agent', '', 'reused-key', 'h2', 'kb/reused', ?)`,
      [now()],
    );
    await s.run(
      `INSERT INTO scratch_promotions (change_id, actor, scope, task_id, key, value_hash, concept_id, promoted_at)
       VALUES (3, 'agent:worker', 'agent', '', 'unmatched-key', 'h3', 'kb/missing-rev', ?)`,
      [now()],
    );

    const applied = await migrate(
      s,
      all.filter((m) => m.id < "014"),
      now,
    );
    expect(applied).toEqual(["013_scratch_promotion_version"]);
    expect(
      await migrate(
        s,
        all.filter((m) => m.id < "014"),
        now,
      ),
    ).toEqual([]);

    const rows = await s.all<{ concept_id: string; concept_version: number | null }>(
      "SELECT concept_id, concept_version FROM scratch_promotions ORDER BY concept_id ASC",
    );
    expect(rows).toEqual([
      { concept_id: "kb/fresh", concept_version: 1 },
      { concept_id: "kb/missing-rev", concept_version: null },
      { concept_id: "kb/reused", concept_version: 3 },
    ]);
  });

  it("migrates a v0.1.0 database (001..006) with data to head, preserving all data with an empty acl table", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const now = () => {
      clock.advance(1000);
      return clock.now();
    };

    // 1. Build a genuine v0.1.0 database (migrations 001..006 only).
    const initial = await migrate(
      s,
      all.filter((m) => m.id < "007"),
      now,
    );
    expect(initial).toEqual([
      "001_init",
      "002_revision_storage",
      "003_search_trigram",
      "004_task_deps",
      "005_scratch",
      "006_event_lease_owner",
    ]);

    const t0 = now();
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "human:owner",
      "human",
      "Owner",
      t0,
    ]);
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:worker",
      "agent",
      "Worker",
      t0,
    ]);

    // Seed concept, revision + blob, link, project, task, scratch, and event under v0.1.0 schema.
    const body = "Pricing details for v0.1.0 customers.";
    const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
    await s.run("INSERT INTO blobs (hash, data) VALUES (?, ?)", [
      bodyHash,
      gzipSync(Buffer.from(body, "utf8")),
    ]);
    await s.run(
      "INSERT INTO changes (at, actor, kind, message) VALUES (?, 'human:owner', 'write', 'v0.1.0 seed')",
      [t0],
    );
    await s.run(
      `INSERT INTO concepts (id, type, title, tags, extra, body, status, author, version, created_at, updated_at)
       VALUES ('company/pricing', 'Policy', 'Pricing Policy', '["billing"]', '{}', ?, 'published', 'human:owner', 1, ?, ?)`,
      [body, t0, t0],
    );
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
       VALUES ('company/pricing', 1, 1, ?, ?, NULL)`,
      [
        encodeMeta({
          type: "Policy",
          title: "Pricing Policy",
          tags: ["billing"],
          extra: {},
          status: "published",
        }),
        bodyHash,
      ],
    );

    const projBody = "Ship v0.2 cleanly.";
    const projHash = createHash("sha256").update(projBody, "utf8").digest("hex");
    await s.run("INSERT INTO blobs (hash, data) VALUES (?, ?)", [
      projHash,
      gzipSync(Buffer.from(projBody, "utf8")),
    ]);
    await s.run(
      `INSERT INTO concepts (id, type, title, tags, extra, body, status, author, version, created_at, updated_at)
       VALUES ('projects/alpha', 'Project', 'Alpha', '[]', '{}', ?, 'published', 'human:owner', 1, ?, ?)`,
      [projBody, t0, t0],
    );
    await s.run(
      "INSERT INTO projects (concept_id, state, owner, kinds) VALUES ('projects/alpha', 'active', 'human:owner', '[\"task\"]')",
    );
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
       VALUES ('projects/alpha', 1, 1, ?, ?, NULL)`,
      [
        encodeMeta({
          type: "Project",
          title: "Alpha",
          tags: [],
          extra: {},
          status: "published",
          project: { state: "active", owner: "human:owner", kinds: ["task"] },
        }),
        projHash,
      ],
    );

    const taskBody = "Check [Pricing](../company/pricing.md).";
    const taskHash = createHash("sha256").update(taskBody, "utf8").digest("hex");
    await s.run("INSERT INTO blobs (hash, data) VALUES (?, ?)", [
      taskHash,
      gzipSync(Buffer.from(taskBody, "utf8")),
    ]);
    await s.run(
      `INSERT INTO concepts (id, type, title, tags, extra, body, status, author, version, created_at, updated_at)
       VALUES ('tasks/t-v01001', 'Task', 'Audit v0.1 task', '[]', '{}', ?, 'published', 'human:owner', 1, ?, ?)`,
      [taskBody, t0, t0],
    );
    await s.run(
      `INSERT INTO tasks (concept_id, project_id, state, assignee, created_by, kind, priority, refs, ready)
       VALUES ('tasks/t-v01001', 'projects/alpha', 'open', 'agent:worker', 'human:owner', 'task', 2, '[]', 1)`,
    );
    await s.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
       VALUES ('tasks/t-v01001', 1, 1, ?, ?, NULL)`,
      [
        encodeMeta({
          type: "Task",
          title: "Audit v0.1 task",
          tags: [],
          extra: {},
          status: "published",
          task: {
            kind: "task",
            state: "open",
            assignee: "agent:worker",
            created_by: "human:owner",
            project: "projects/alpha",
            depends_on: [],
            priority: 2,
            refs: [],
          },
        }),
        taskHash,
      ],
    );
    await s.run(
      "INSERT INTO links (src, dst, label) VALUES ('tasks/t-v01001', 'company/pricing', 'Pricing')",
    );
    await s.run(
      `INSERT INTO scratch (actor, scope, task_id, key, value, expires_at, updated_at)
       VALUES ('agent:worker', 'task', 'tasks/t-v01001', 'memo', '"saved"', NULL, ?)`,
      [t0],
    );
    await s.run(
      `INSERT INTO events (at, actor, kind, concept_id, payload, lease_owner)
       VALUES (?, 'human:owner', 'concept.written', 'company/pricing', '{"change":"c-1","version":1}', NULL)`,
      [t0],
    );

    // 2. Migrate to head and verify idempotence.
    const applied = await migrate(s, all, now);
    expect(applied).toEqual(all.filter((m) => m.id >= "007").map((m) => m.id));
    expect(applied[applied.length - 1]).toBe("025_sleep_proposal_origins");
    expect(await migrate(s, all, now)).toEqual([]);

    // 3. Verify acl table exists and is empty, and all v0.1.0 data survived intact.
    expect(await s.all("SELECT * FROM acl")).toEqual([]);
    const desk = createDesk({ storage: s, clock });
    expect(await desk.acl.list()).toEqual([]);

    const readRes = await desk.changes.read({
      ids: ["company/pricing", "projects/alpha", "tasks/t-v01001"],
      with_backlinks: true,
    });
    expect(readRes.missing).toEqual([]);
    expect(readRes.concepts.map((c) => c.id)).toEqual([
      "company/pricing",
      "projects/alpha",
      "tasks/t-v01001",
    ]);
    expect(readRes.concepts[0]?.body).toBe(body);
    expect(readRes.concepts[0]?.backlinks).toEqual(["tasks/t-v01001"]);

    const projects = await desk.projects.listProjects();
    expect(projects.map((p) => p.id)).toEqual(["projects/alpha"]);
    expect(projects[0]?.task_counts.total).toBe(1);

    const tasks = await desk.tasks.listTasks();
    expect(tasks.map((t) => t.id)).toEqual(["tasks/t-v01001"]);

    const scratchRes = await desk.scratch.scratch("agent:worker", {
      op: "get",
      task: "tasks/t-v01001",
      key: "memo",
    });
    expect(scratchRes.value).toBe("saved");

    const events = await desk.changes.listEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.concept_id).toBe("company/pricing");
  });

  it("015_acl migrates cleanly from 014, keeps data intact, enforces schema constraints (no ON DELETE CASCADE per D9), and starts empty", async () => {
    const s = memory();
    const all = await loadBundledMigrations();
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const now = () => {
      clock.advance(1000);
      return clock.now();
    };

    await migrate(
      s,
      all.filter((m) => m.id < "015"),
      now,
    );
    const beforeTables = (
      await s.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    expect(beforeTables).not.toContain("acl");

    const t0 = now();
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "human:owner",
      "human",
      "Owner",
      t0,
    ]);
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:shopper",
      "agent",
      "Shopper",
      t0,
    ]);
    await s.run(
      `INSERT INTO webhooks (id, url, secret, kinds, created_by, created_at)
       VALUES ('wh_014test', 'https://example.com/hook', 'secret-value-16chars', '["*"]', 'human:owner', ?)`,
      [t0],
    );

    const upTo015 = all.filter((m) => m.id <= "015_acl");
    const applied = await migrate(s, upTo015, now);
    expect(applied).toEqual(["015_acl"]);
    expect(await migrate(s, upTo015, now)).toEqual([]);

    // Empty acl table, pre-existing data preserved
    expect(await s.all("SELECT * FROM acl")).toEqual([]);
    expect(await s.get<{ id: string }>("SELECT id FROM webhooks WHERE id = 'wh_014test'")).toEqual({
      id: "wh_014test",
    });

    // D9: FK references actors(id) with NO ON DELETE CASCADE
    const fks = await s.all<{ table: string; from: string; to: string; on_delete: string }>(
      "PRAGMA foreign_key_list(acl)",
    );
    expect(fks).toEqual([
      expect.objectContaining({
        table: "actors",
        from: "actor",
        to: "id",
        on_delete: "NO ACTION",
      }),
    ]);

    // CHECK constraint rejects invalid access level; FK rejects unknown actor
    await expect(
      s.run(
        "INSERT INTO acl (actor, prefix, access) VALUES ('agent:shopper', 'finance/', 'admin')",
      ),
    ).rejects.toThrow();
    await expect(
      s.run("INSERT INTO acl (actor, prefix, access) VALUES ('agent:ghost', 'finance/', 'none')"),
    ).rejects.toThrow();

    // Desk AclService works cleanly on the migrated database
    const desk = createDesk({ storage: s, clock });
    await desk.acl.set("agent:shopper", "finance/", "none");
    await desk.acl.set("agent:shopper", "finance/", "read");
    expect(await desk.acl.list("agent:shopper")).toEqual([
      { actor: "agent:shopper", prefix: "finance/", access: "read" },
    ]);
  });

  it("applies each migration once when 4 connections run migrate() concurrently on the same file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-migrate-concurrent-"));
    const storages: Storage[] = [];
    try {
      const path = join(dir, "lore.db");
      const all = await loadBundledMigrations();
      const now = createFakeClock("2026-12-17T10:00:00.000Z").now;

      // node:sqlite runs BEGIN IMMEDIATE synchronously, so two connections entering a write
      // transaction concurrently on one JS thread would block the event loop and starve the lock
      // holder's COMMIT. Serialising only transaction() across the 4 real file connections
      // mirrors SQLite's cross-process write lock while still interleaving the outer SELECT and
      // per-migration transactions across all 4 connections.
      let writeGate: Promise<unknown> = Promise.resolve();
      const withWriteGate = (raw: Storage): Storage => ({
        ...raw,
        transaction: <T>(fn: (tx: Storage) => Promise<T>): Promise<T> => {
          const next = writeGate.then(
            () => raw.transaction(fn),
            () => raw.transaction(fn),
          );
          writeGate = next.catch(() => undefined);
          return next;
        },
      });

      const gated: Storage[] = [];
      for (let i = 0; i < 4; i++) {
        const raw = openSqliteStorage({ path });
        storages.push(raw);
        gated.push(withWriteGate(raw));
      }
      const results = await Promise.all(gated.map((s) => migrate(s, all, now)));

      const allApplied = results.flat();
      expect(new Set(allApplied).size).toBe(allApplied.length);
      expect([...allApplied].sort()).toEqual(all.map((m) => m.id));

      const recorded = await storages[0]?.all<{ id: string }>(
        "SELECT id FROM schema_migrations ORDER BY id ASC",
      );
      expect(recorded?.map((r) => r.id)).toEqual(all.map((m) => m.id));
    } finally {
      for (const s of storages) await s.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips migrations applied by another connection after reading a stale schema_migrations snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-migrate-stale-"));
    const storages: Storage[] = [];
    try {
      const path = join(dir, "lore.db");
      const all = await loadBundledMigrations();
      const now = createFakeClock("2026-12-17T10:00:00.000Z").now;

      // Seed DB at v0.1 state (001..006) first.
      const seed = openSqliteStorage({ path });
      storages.push(seed);
      await migrate(
        seed,
        all.filter((m) => m.id < "007"),
        now,
      );
      await seed.close();
      storages.pop();

      const connA = openSqliteStorage({ path });
      const connB = openSqliteStorage({ path });
      const connC = openSqliteStorage({ path });
      storages.push(connA, connB, connC);

      // Force a stale snapshot on connA: right after connA reads schema_migrations,
      // connB finishes migrating to head before connA enters its per-migration loop.
      let bApplied: string[] = [];
      let intercepted = false;
      const staleA: Storage = {
        ...connA,
        all: async <T>(sql: string, params?: readonly SqlValue[]) => {
          const rows = await connA.all<T>(sql, params);
          if (!intercepted && sql.includes("schema_migrations")) {
            intercepted = true;
            bApplied = await migrate(connB, all, now);
          }
          return rows;
        },
      };

      const aApplied = await migrate(staleA, all, now);
      const cApplied = await migrate(connC, all, now);

      const expectedPending = all.filter((m) => m.id >= "007").map((m) => m.id);
      expect(intercepted).toBe(true);
      expect(bApplied).toEqual(expectedPending);
      expect(aApplied).toEqual([]);
      expect(cApplied).toEqual([]);

      const recorded = await connA.all<{ id: string }>(
        "SELECT id FROM schema_migrations ORDER BY id ASC",
      );
      expect(recorded.map((r) => r.id)).toEqual(all.map((m) => m.id));
    } finally {
      for (const s of storages) await s.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("openDatabase throws a readable lock error when another connection holds BEGIN IMMEDIATE", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-open-locked-"));
    let blocker: DatabaseSync | undefined;
    let openedDb: Storage | undefined;
    try {
      const path = join(dir, "locked.db");
      blocker = new DatabaseSync(path);
      blocker.exec("PRAGMA journal_mode = WAL");
      blocker.exec("BEGIN IMMEDIATE");

      let caught: unknown;
      try {
        openedDb = await openDatabase({ path, busyTimeoutMs: 100 });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error;
      expect(err.message).toBe(
        `Database ${path} is locked by another process (waited 100 ms). Stop other Loredesk processes or tools using this file (for example an older Loredesk server still running) and try again.`,
      );
      expect(err.cause).toBeInstanceOf(Error);

      blocker.exec("ROLLBACK");
      blocker.close();
      blocker = undefined;

      openedDb = await openDatabase({ path, busyTimeoutMs: 100 });
      const rows = await openedDb.all<{ id: string }>(
        "SELECT id FROM schema_migrations ORDER BY id ASC",
      );
      expect(rows.map((r) => r.id)).toEqual((await loadBundledMigrations()).map((m) => m.id));
    } finally {
      if (openedDb) await openedDb.close();
      if (blocker) {
        try {
          if (blocker.isTransaction) blocker.exec("ROLLBACK");
        } finally {
          blocker.close();
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("016_desk_id generates a persistent opaque desk_id, stays stable across reopens, and converges under concurrency", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-016-desk-id-"));
    try {
      const dbPath = join(dir, "lore.db");
      const all = await loadBundledMigrations();
      const clock = createFakeClock("2026-12-18T00:00:00.000Z");

      // 1. Upgrade from 015 -> 016 populates desk_id in desk_settings
      const pre = openSqliteStorage({ path: dbPath });
      try {
        await migrate(
          pre,
          all.filter((m) => m.id < "016"),
          clock.now,
        );
        expect(await readDeskId(pre)).toBeUndefined();
      } finally {
        await pre.close();
      }

      // 2. Two concurrent openers racing 016_desk_id converge on the same desk_id
      const [s1, s2] = await Promise.all([
        openDatabase({ path: dbPath, clock }),
        openDatabase({ path: dbPath, clock }),
      ]);
      let deskId: string;
      try {
        const id1 = await readDeskId(s1);
        const id2 = await readDeskId(s2);
        expect(id1).toMatch(DESK_ID_PATTERN);
        expect(id2).toBe(id1);
        deskId = id1 as string;
      } finally {
        await s1.close();
        await s2.close();
      }

      // 3. Stable across reopens and distinct across separate databases
      const reopened = await openDesk({ path: dbPath, clock });
      try {
        expect(await reopened.getDeskId()).toBe(deskId);
      } finally {
        await reopened.close();
      }

      const otherDb = await openDesk({ path: join(dir, "other.db"), clock });
      try {
        const otherId = await otherDb.getDeskId();
        expect(otherId).toMatch(DESK_ID_PATTERN);
        expect(otherId).not.toBe(deskId);
      } finally {
        await otherDb.close();
      }

      // 4. Lazy race-safe recreation on writable open if desk_id row is somehow missing
      const raw = new DatabaseSync(dbPath);
      try {
        raw.prepare("DELETE FROM desk_settings WHERE key = ?").run(DESK_ID_SETTING_KEY);
      } finally {
        raw.close();
      }
      expect(readDeskIdFromFile(dbPath)).toEqual({ status: "no_desk_id" });

      const [r1, r2] = await Promise.all([
        openDatabase({ path: dbPath, clock }),
        openDatabase({ path: dbPath, clock }),
      ]);
      try {
        const recreated1 = await ensureDeskId(r1, clock);
        const recreated2 = await ensureDeskId(r2, clock);
        expect(recreated1).toMatch(DESK_ID_PATTERN);
        expect(recreated2).toBe(recreated1);
        expect(recreated1).not.toBe(deskId);
      } finally {
        await r1.close();
        await r2.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("readDeskIdFromFile reads strictly read-only without creating files, changing mtime, or failing on WAL/symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-ro-desk-id-"));
    try {
      // 1. Missing file -> status "missing" and nothing created
      const missingPath = join(dir, "missing.db");
      expect(readDeskIdFromFile(missingPath)).toEqual({ status: "missing" });
      expect(existsSync(missingPath)).toBe(false);
      expect(await readdir(dir)).toEqual([]);

      // 2. :memory: -> status "memory"
      expect(readDeskIdFromFile(":memory:")).toEqual({ status: "memory" });

      // 3. Directory and invalid SQLite file -> status "error" without modifying them
      expect(readDeskIdFromFile(dir).status).toBe("error");
      const notSqlite = join(dir, "plain.txt");
      await writeFile(notSqlite, "not a sqlite database", "utf8");
      const beforeInvalidStat = await stat(notSqlite);
      expect(readDeskIdFromFile(notSqlite).status).toBe("error");
      expect((await stat(notSqlite)).mtimeMs).toBe(beforeInvalidStat.mtimeMs);

      // 4. Pre-016 DB -> status "no_desk_id", files and mtime untouched
      const pre016Dir = join(dir, "pre016");
      const pre016Path = join(pre016Dir, "lore.db");
      await rm(pre016Dir, { recursive: true, force: true });
      const { mkdir } = await import("node:fs/promises");
      await mkdir(pre016Dir, { recursive: true });
      const preStorage = openSqliteStorage({ path: pre016Path });
      try {
        const all = await loadBundledMigrations();
        await migrate(
          preStorage,
          all.filter((m) => m.id < "016"),
          createFakeClock().now,
        );
      } finally {
        await preStorage.close();
      }
      const preFiles = (await readdir(pre016Dir)).sort();
      const preMtime = (await stat(pre016Path)).mtimeMs;
      expect(readDeskIdFromFile(pre016Path)).toEqual({ status: "no_desk_id" });
      expect((await readdir(pre016Dir)).sort()).toEqual(preFiles);
      expect((await stat(pre016Path)).mtimeMs).toBe(preMtime);

      // 5. Migrated closed WAL DB -> found, no -wal/-shm created, mtime unchanged
      const closedDir = join(dir, "closed");
      await mkdir(closedDir, { recursive: true });
      const closedPath = join(closedDir, "lore.db");
      const closedDesk = await openDesk({ path: closedPath });
      const expectedId = await closedDesk.getDeskId();
      await closedDesk.close();

      const closedFilesBefore = (await readdir(closedDir)).sort();
      const closedMtimeBefore = (await stat(closedPath)).mtimeMs;
      expect(readDeskIdFromFile(closedPath)).toEqual({ status: "found", deskId: expectedId });
      expect((await readdir(closedDir)).sort()).toEqual(closedFilesBefore);
      expect((await stat(closedPath)).mtimeMs).toBe(closedMtimeBefore);

      // 6. Active WAL DB (open writer + symlink) -> found without modifying files
      const liveDesk = await openDesk({ path: closedPath });
      try {
        const symPath = join(dir, "linked-lore.db");
        await symlink(closedPath, symPath);
        const liveFilesBefore = (await readdir(closedDir)).sort();
        expect(readDeskIdFromFile(closedPath)).toEqual({ status: "found", deskId: expectedId });
        expect(readDeskIdFromFile(symPath)).toEqual({ status: "found", deskId: expectedId });
        expect((await readdir(closedDir)).sort()).toEqual(liveFilesBefore);
      } finally {
        await liveDesk.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("OKF export and import do not carry or overwrite desk_id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-okf-desk-id-"));
    try {
      const exportDir = join(dir, "bundle");
      const srcDesk = await openDesk({ path: join(dir, "src.db") });
      const dstDesk = await openDesk({ path: join(dir, "dst.db") });
      try {
        const srcId = await srcDesk.getDeskId();
        const dstId = await dstDesk.getDeskId();
        expect(srcId).not.toBe(dstId);

        await srcDesk.changes.write("human:owner", {
          id: "company/overview",
          type: "Note",
          title: "Overview",
          body: "Hello world.",
        });
        const exported = await exportBundle(srcDesk.storage, { dir: exportDir });
        for (const rel of exported.files) {
          const content = await readFile(join(exportDir, rel), "utf8");
          expect(content).not.toContain(srcId);
          expect(content).not.toContain("desk_id");
        }

        await importBundle(dstDesk.changes, "human:owner", { dir: exportDir });
        expect(await dstDesk.getDeskId()).toBe(dstId);
        expect(await dstDesk.getDeskId()).not.toBe(srcId);
      } finally {
        await srcDesk.close();
        await dstDesk.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
