import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { loadBundledMigrations, migrate } from "./migrate.js";
import { openDatabase } from "./open.js";
import { openSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";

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
});
