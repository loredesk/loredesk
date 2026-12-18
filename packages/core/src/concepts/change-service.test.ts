import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDesk } from "../desk.js";
import { linksOrderColumn } from "../storage/dialect.js";
import { TaskService } from "../tasks/task-service.js";
import { createTestDesk, errorCode, isPostgresTestDialect, type TestDesk } from "../testing.js";
import { ChangeService, readConcepts } from "./change-service.js";

let desk: TestDesk;
beforeEach(async () => {
  desk = await createTestDesk();
});
afterEach(async () => {
  await desk.changes.close();
  await desk.storage.close();
});

const AGENT = "agent:sales";

async function ftsIds(query: string): Promise<string[]> {
  if (desk.storage.dialect === "postgres") {
    const rows = await desk.storage.all<{ concept_id: string }>(
      `SELECT concept_id FROM concept_fts
       WHERE search_tsv @@ to_tsquery('simple', ?) ORDER BY concept_id`,
      [`'${query}'`],
    );
    return rows.map((r) => r.concept_id);
  }
  const rows = await desk.storage.all<{ concept_id: string }>(
    `SELECT cs.concept_id FROM concepts_fts f JOIN concept_search cs ON cs.rid = f.rowid
     WHERE concepts_fts MATCH ? ORDER BY cs.concept_id`,
    [query],
  );
  return rows.map((r) => r.concept_id);
}

describe("ChangeService.write", () => {
  it("creates a concept as one change with revision, links and event", async () => {
    const result = await desk.changes.write(AGENT, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      tags: ["sales"],
      extra: { owner: "finance", review: { every: "90d" } },
      body: "Discounts follow the [discount rules](./discounts.md).",
      log: "first draft",
    });
    expect(result).toEqual({
      id: "company/pricing",
      version: 1,
      status: "published",
      broken_links: ["company/discounts"],
      change: "c-1",
    });

    const { concepts, missing } = await desk.changes.read({ ids: ["company/pricing"] });
    expect(missing).toEqual([]);
    expect(concepts[0]).toEqual({
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      tags: ["sales"],
      extra: { owner: "finance", review: { every: "90d" } },
      body: "Discounts follow the [discount rules](./discounts.md).",
      status: "published",
      author: AGENT,
      version: 1,
      updated_at: "2026-12-01T09:00:00.000Z",
      links: ["company/discounts"],
    });

    expect(await desk.storage.get("SELECT * FROM actors WHERE id = ?", [AGENT])).toMatchObject({
      kind: "agent",
      name: "sales",
    });
    expect(await desk.storage.all("SELECT id, actor, kind, message FROM changes")).toEqual([
      { id: 1, actor: AGENT, kind: "write", message: "first draft" },
    ]);
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM concept_revisions")).toEqual({ n: 1 });
    const events = await desk.storage.all<{ kind: string; payload: string }>(
      "SELECT kind, payload FROM events",
    );
    expect(events.map((e) => [e.kind, JSON.parse(e.payload)])).toEqual([
      ["concept.written", { change: "c-1", version: 1, status: "published" }],
    ]);
  });

  it("requires expected_version to update and rejects stale versions", async () => {
    await desk.changes.write(AGENT, { id: "a", type: "Note", body: "one" });
    expect(
      await errorCode(() => desk.changes.write(AGENT, { id: "a", type: "Note", body: "x" })),
    ).toBe("VERSION_CONFLICT");
    const v2 = await desk.changes.write(AGENT, {
      id: "a",
      type: "Note",
      body: "two",
      expected_version: 1,
    });
    expect(v2.version).toBe(2);
    try {
      await desk.changes.write(AGENT, {
        id: "a",
        type: "Note",
        body: "three",
        expected_version: 1,
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: "VERSION_CONFLICT", details: { current_version: 2 } });
    }
    expect(
      await errorCode(() =>
        desk.changes.write(AGENT, { id: "nope", type: "Note", body: "", expected_version: 1 }),
      ),
    ).toBe("VERSION_CONFLICT");
    const { concepts } = await desk.changes.read({ ids: ["a"] });
    expect(concepts[0]).toMatchObject({ body: "two", version: 2 });
  });

  it("keeps omitted optional fields on update", async () => {
    await desk.changes.write(AGENT, {
      id: "a",
      type: "Note",
      title: "T",
      description: "D",
      tags: ["x"],
      extra: { k: 1 },
      status: "draft",
      body: "one",
    });
    await desk.changes.write("human:patryk", {
      id: "a",
      type: "Note",
      body: "two",
      expected_version: 1,
    });
    const [concept] = (await desk.changes.read({ ids: ["a"] })).concepts;
    expect(concept).toMatchObject({
      title: "T",
      description: "D",
      tags: ["x"],
      extra: { k: 1 },
      status: "draft",
      body: "two",
      author: "human:patryk",
    });
  });

  it("does not create a change for a write that changes nothing", async () => {
    await desk.changes.write(AGENT, { id: "a", type: "Note", body: "same" });
    const again = await desk.changes.write(AGENT, {
      id: "a",
      type: "Note",
      body: "same",
      expected_version: 1,
    });
    expect(again).toMatchObject({ version: 1, change: "c-1" });
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM changes")).toEqual({ n: 1 });
  });

  it("emits concept.status_changed when the status changes", async () => {
    await desk.changes.write(AGENT, { id: "a", type: "Note", body: "x", status: "draft" });
    await desk.changes.write("human:patryk", {
      id: "a",
      type: "Note",
      body: "x",
      status: "published",
      expected_version: 1,
    });
    const kinds = await desk.storage.all<{ kind: string; payload: string }>(
      "SELECT kind, payload FROM events ORDER BY seq",
    );
    expect(kinds.map((k) => k.kind)).toEqual([
      "concept.written",
      "concept.written",
      "concept.status_changed",
    ]);
    expect(JSON.parse(kinds[2]?.payload ?? "{}")).toEqual({
      change: "c-2",
      from: "draft",
      to: "published",
    });
  });

  it("validates ids and actors", async () => {
    expect(
      await errorCode(() => desk.changes.write(AGENT, { id: "Bad", type: "N", body: "" })),
    ).toBe("INVALID_ID");
    expect(
      await errorCode(() => desk.changes.write(AGENT, { id: "a/index", type: "N", body: "" })),
    ).toBe("RESERVED_ID");
    expect(
      await errorCode(() => desk.changes.write("robot", { id: "a", type: "N", body: "" })),
    ).toBe("INVALID_ID");
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM changes")).toEqual({ n: 0 });
  });
});

describe("links and backlinks", () => {
  it("stay correct after edits", async () => {
    await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "See [B](./b.md), [C](./c.md) and [B again](./b.md). [Web](https://x.y)",
    });
    const b = await desk.changes.write(AGENT, {
      id: "notes/b",
      type: "Note",
      body: "Back to [A](a.md)",
    });
    expect(b.broken_links).toEqual([]);

    let read = await desk.changes.read({ ids: ["notes/a", "notes/b"], with_backlinks: true });
    expect(read.concepts.map((c) => [c.id, c.links, c.backlinks])).toEqual([
      ["notes/a", ["notes/b", "notes/c"], ["notes/b"]],
      ["notes/b", ["notes/a"], ["notes/a"]],
    ]);

    const edited = await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "Only [C](./c.md) and [D](../other/d.md) now.",
      expected_version: 1,
    });
    expect(edited.broken_links).toEqual(["notes/c", "other/d"]);
    read = await desk.changes.read({ ids: ["notes/b"], with_backlinks: true });
    expect(read.concepts[0]?.backlinks).toEqual([]);
    expect(
      await desk.storage.all(
        `SELECT dst, label FROM links WHERE src = 'notes/a' ORDER BY ${linksOrderColumn(desk.storage.dialect)}`,
      ),
    ).toEqual([
      { dst: "notes/c", label: "C" },
      { dst: "other/d", label: "D" },
    ]);
  });

  it("read lists unknown ids as missing, once", async () => {
    await desk.changes.write(AGENT, { id: "a", type: "Note", body: "" });
    const result = await desk.changes.read({ ids: ["x", "a", "x"] });
    expect(result.concepts.map((c) => c.id)).toEqual(["a"]);
    expect(result.missing).toEqual(["x"]);
  });

  it("orders read(with_backlinks) by link weight desc, then src id asc", async () => {
    await desk.changes.writeBatch(AGENT, [
      { id: "company/target", type: "Policy", body: "Core policy." },
      { id: "notes/a", type: "Note", body: "Low weight [target](../company/target.md)." },
      { id: "notes/b", type: "Note", body: "Default weight [target](../company/target.md)." },
      {
        id: "notes/c",
        type: "Note",
        body: "High weight [first](../company/target.md) and [second](../company/target.md).",
      },
      { id: "notes/d", type: "Note", body: "Tied high weight [target](../company/target.md)." },
    ]);

    // Default weights (all 0.5) sort alphabetically by src id
    let res = await desk.changes.read({ ids: ["company/target"], with_backlinks: true });
    expect(res.concepts[0]?.backlinks).toEqual(["notes/a", "notes/b", "notes/c", "notes/d"]);

    // Assign weights: c=0.9, d=0.9, b=0.5 (default), a=0.2
    let weightChange: string | undefined;
    await desk.changes.transact(AGENT, "sleep", "weight links", async (scope) => {
      await scope.setLinkMetadata("notes/a", "company/target", 0.2, null);
      await scope.setLinkMetadata("notes/c", "company/target", 0.9, "depends_on");
      await scope.setLinkMetadata("notes/d", "company/target", 0.9, null);
      weightChange = scope.change();
    });

    res = await desk.changes.read({ ids: ["company/target"], with_backlinks: true });
    expect(res.concepts[0]?.backlinks).toEqual(["notes/c", "notes/d", "notes/b", "notes/a"]);

    // Reverting the weight change restores alphabetical order
    await desk.changes.revert("human:patryk", weightChange as string);
    res = await desk.changes.read({ ids: ["company/target"], with_backlinks: true });
    expect(res.concepts[0]?.backlinks).toEqual(["notes/a", "notes/b", "notes/c", "notes/d"]);
  });
});

describe("full-text index", () => {
  it("finds updated text and not removed text", async () => {
    await desk.changes.write(AGENT, {
      id: "company/pricing",
      type: "Policy",
      title: "Cennik",
      body: "Rabat do 10% bez zgody.",
    });
    expect(await ftsIds("rabat")).toEqual(["company/pricing"]);
    await desk.changes.write(AGENT, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing in Łódź",
      body: "Discounts need approval.",
      expected_version: 1,
    });
    expect(await ftsIds("rabat")).toEqual([]);
    expect(await ftsIds("cennik")).toEqual([]);
    expect(await ftsIds("approval")).toEqual(["company/pricing"]);
    expect(await ftsIds("lodz")).toEqual(["company/pricing"]);
    expect(await ftsIds("pricing")).toEqual(["company/pricing"]);
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM concept_search")).toEqual({ n: 1 });
  });
});

describe("concept_stats: read counting and cited_by_tasks", () => {
  interface StatsRow {
    concept_id: string;
    reads: number;
    reads_since_sleep: number;
    last_read_at: string | null;
    cited_by_tasks: number;
    salience: number;
  }

  async function statsFor(id: string): Promise<StatsRow | undefined> {
    return desk.storage.get<StatsRow>(
      "SELECT concept_id, reads, reads_since_sleep, last_read_at, cited_by_tasks, salience FROM concept_stats WHERE concept_id = ?",
      [id],
    );
  }

  it("increments reads, reads_since_sleep and last_read_at without creating versions or events", async () => {
    await desk.changes.write(AGENT, {
      id: "company/pricing",
      type: "Policy",
      body: "Standard pricing.",
    });
    expect(await statsFor("company/pricing")).toEqual({
      concept_id: "company/pricing",
      reads: 0,
      reads_since_sleep: 0,
      last_read_at: null,
      cited_by_tasks: 0,
      salience: 0.5,
    });

    const changesBefore = await desk.storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM changes",
    );
    const revsBefore = await desk.storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM concept_revisions",
    );
    const eventsBefore = await desk.storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM events");

    desk.clock.set("2026-12-01T10:00:00.000Z");
    const first = await desk.changes.read({
      ids: ["company/pricing", "company/pricing", "company/missing"],
    });
    expect(first.concepts).toHaveLength(1);
    expect(first.missing).toEqual(["company/missing"]);
    expect(first.concepts[0]?.version).toBe(1);
    expect(first.concepts[0]?.updated_at).toBe("2026-12-01T09:00:00.000Z");

    // Counts are buffered in memory until flushed.
    expect(await statsFor("company/pricing")).toMatchObject({
      reads: 0,
      reads_since_sleep: 0,
      last_read_at: null,
    });
    await desk.changes.flushReadStats();

    expect(await statsFor("company/pricing")).toEqual({
      concept_id: "company/pricing",
      reads: 1,
      reads_since_sleep: 1,
      last_read_at: "2026-12-01T10:00:00.000Z",
      cited_by_tasks: 0,
      salience: 0.5,
    });
    expect(await statsFor("company/missing")).toBeUndefined();

    // Multiple reads before flush batch together and keep the latest last_read_at.
    desk.clock.set("2026-12-01T11:00:00.000Z");
    await desk.changes.read({ ids: ["company/pricing"] });
    desk.clock.set("2026-12-01T11:30:00.000Z");
    await desk.changes.read({ ids: ["company/pricing"] });
    await desk.changes.flushReadStats();
    expect(await statsFor("company/pricing")).toMatchObject({
      reads: 3,
      reads_since_sleep: 3,
      last_read_at: "2026-12-01T11:30:00.000Z",
    });

    // Historical as_of reads do NOT increment counters or change last_read_at.
    desk.clock.set("2026-12-01T12:00:00.000Z");
    const past = await desk.changes.read({ ids: ["company/pricing"], as_of: "c-1" });
    expect(past.concepts).toHaveLength(1);
    await desk.changes.flushReadStats();
    expect(await statsFor("company/pricing")).toMatchObject({
      reads: 3,
      reads_since_sleep: 3,
      last_read_at: "2026-12-01T11:30:00.000Z",
    });

    // Reading only missing ids does not create stats rows or fail.
    const missOnly = await desk.changes.read({ ids: ["does/not-exist"] });
    expect(missOnly.missing).toEqual(["does/not-exist"]);
    await desk.changes.flushReadStats();
    expect(await statsFor("does/not-exist")).toBeUndefined();

    // Operational counters never create changes, revisions, or events, or bump version/updated_at.
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM changes")).toEqual(changesBefore);
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM concept_revisions")).toEqual(
      revsBefore,
    );
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM events")).toEqual(eventsBefore);
    expect(
      await desk.storage.get("SELECT version, updated_at FROM concepts WHERE id = ?", [
        "company/pricing",
      ]),
    ).toEqual({ version: 1, updated_at: "2026-12-01T09:00:00.000Z" });
  });

  it("lazily upserts concept_stats on read if a concept row lacks one", async () => {
    await desk.changes.write(AGENT, { id: "notes/lazy", type: "Note", body: "Hello" });
    await desk.storage.run("DELETE FROM concept_stats WHERE concept_id = ?", ["notes/lazy"]);
    expect(await statsFor("notes/lazy")).toBeUndefined();

    desk.clock.set("2026-12-02T08:00:00.000Z");
    await desk.changes.read({ ids: ["notes/lazy"] });
    await desk.changes.flushReadStats();
    expect(await statsFor("notes/lazy")).toEqual({
      concept_id: "notes/lazy",
      reads: 1,
      reads_since_sleep: 1,
      last_read_at: "2026-12-02T08:00:00.000Z",
      cited_by_tasks: 0,
      salience: 0.5,
    });
  });

  it("batches scope.read inside task_claim, skips concepts deleted before flush, and flushes via timer and Desk.close", async () => {
    const tasks = new TaskService({ changes: desk.changes });
    await desk.changes.write(AGENT, { id: "company/ctx", type: "Policy", body: "Context." });
    await desk.changes.write(AGENT, { id: "company/temp", type: "Note", body: "Temporary." });
    const created = await tasks.taskCreate(AGENT, {
      title: "Claim me",
      body: "See [ctx](../company/ctx.md).",
    });

    // scope.read inside taskClaim feeds the same ChangeService buffer.
    desk.clock.set("2026-12-02T09:00:00.000Z");
    await tasks.taskClaim(AGENT, { id: created.id });
    await desk.changes.read({ ids: ["company/ctx", "company/temp"] });
    // Deleting company/temp before flush must not break flushing the remaining concepts.
    await desk.changes.delete("human:patryk", { id: "company/temp" });

    expect((await statsFor("company/ctx"))?.reads).toBe(0);
    await desk.changes.flushReadStats();
    expect(await statsFor("company/ctx")).toMatchObject({
      reads: 2,
      reads_since_sleep: 2,
      last_read_at: "2026-12-02T09:00:00.000Z",
    });
    expect(await statsFor(created.id)).toMatchObject({
      reads: 1,
      reads_since_sleep: 1,
      last_read_at: "2026-12-02T09:00:00.000Z",
    });
    expect(await statsFor("company/temp")).toBeUndefined();

    // Timer automatically flushes pending counts on a short interval.
    const fastChanges = new ChangeService({
      storage: desk.storage,
      clock: desk.clock,
      readStatsFlushMs: 25,
    });
    try {
      desk.clock.set("2026-12-02T09:05:00.000Z");
      await fastChanges.read({ ids: ["company/ctx"] });
      await new Promise((r) => setTimeout(r, 80));
      expect(await statsFor("company/ctx")).toMatchObject({
        reads: 3,
        reads_since_sleep: 3,
        last_read_at: "2026-12-02T09:05:00.000Z",
      });
    } finally {
      await fastChanges.close();
    }

    // Desk.close() flushes pending counters before closing storage.
    const dir = await mkdtemp(join(tmpdir(), "loredesk-close-flush-"));
    const dbPath = join(dir, "desk.db");
    try {
      const fileDesk = await openDesk({ path: dbPath, clock: desk.clock });
      await fileDesk.changes.write(AGENT, { id: "company/persisted", type: "Note", body: "Hi" });
      await fileDesk.changes.read({ ids: ["company/persisted"] });
      await fileDesk.changes.read({ ids: ["company/persisted"] });
      await fileDesk.close();

      const reopened = await openDesk({ path: dbPath, clock: desk.clock });
      try {
        const row = await reopened.storage.get<StatsRow>(
          "SELECT * FROM concept_stats WHERE concept_id = ?",
          ["company/persisted"],
        );
        expect(row).toMatchObject({ reads: 2, reads_since_sleep: 2 });
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never fails read on a read-only database file (chmod 0o444)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-readonly-"));
    const dbPath = join(dir, "readonly.db");
    try {
      const setupDesk = await openDesk({ path: dbPath });
      await setupDesk.changes.write(AGENT, {
        id: "company/handbook",
        type: "Policy",
        title: "Handbook",
        body: "Read-only test.",
      });
      await setupDesk.close();

      await chmod(dbPath, 0o444);

      const roDesk = await openDesk({ path: dbPath });
      try {
        const res = await roDesk.changes.read({ ids: ["company/handbook"] });
        expect(res.missing).toEqual([]);
        expect(res.concepts).toHaveLength(1);
        expect(res.concepts[0]?.id).toBe("company/handbook");
        expect(res.concepts[0]?.body).toBe("Read-only test.");

        // Flushing counters and standalone readConcepts must swallow readonly write failures.
        await expect(roDesk.flushReadStats()).resolves.toBeUndefined();
        const direct = await readConcepts(
          roDesk.storage,
          { ids: ["company/handbook"] },
          "2026-12-03T10:00:00.000Z",
        );
        expect(direct.concepts).toHaveLength(1);
        expect(direct.concepts[0]?.id).toBe("company/handbook");
      } finally {
        await roDesk.close();
      }
    } finally {
      await chmod(dbPath, 0o644).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("maintains cited_by_tasks across task create, body update, concept create, delete and revert", async () => {
    const tasks = new TaskService({ changes: desk.changes });
    await desk.changes.write(AGENT, { id: "company/pricing", type: "Policy", body: "10% max." });
    await desk.changes.write(AGENT, { id: "customers/acme", type: "Customer", body: "ACME Corp." });

    // Task 1 links pricing twice (should count once) and a future concept not yet created.
    const t1 = await tasks.taskCreate(AGENT, {
      title: "Review pricing",
      body: "Check [pricing](../company/pricing.md), [discount](../company/pricing.md), and [future](../company/future.md).",
    });
    expect((await statsFor("company/pricing"))?.cited_by_tasks).toBe(1);
    expect((await statsFor("customers/acme"))?.cited_by_tasks).toBe(0);
    expect(await statsFor("company/future")).toBeUndefined();

    // Task 2 links both pricing and acme.
    const t2 = await tasks.taskCreate(AGENT, {
      title: "Quote ACME",
      body: "Use [pricing](../company/pricing.md) for [ACME](../customers/acme.md).",
    });
    expect((await statsFor("company/pricing"))?.cited_by_tasks).toBe(2);
    expect((await statsFor("customers/acme"))?.cited_by_tasks).toBe(1);

    // Creating company/future picks up Task 1's existing link automatically.
    await desk.changes.write(AGENT, { id: "company/future", type: "Policy", body: "Arrived." });
    expect((await statsFor("company/future"))?.cited_by_tasks).toBe(1);

    // Updating Task 1's body to drop pricing and add acme updates both counts.
    await desk.changes.write(AGENT, {
      id: t1.id,
      type: "Task",
      body: "Only about [ACME](../customers/acme.md) now.",
      expected_version: 1,
    });
    expect((await statsFor("company/pricing"))?.cited_by_tasks).toBe(1);
    expect((await statsFor("customers/acme"))?.cited_by_tasks).toBe(2);
    expect((await statsFor("company/future"))?.cited_by_tasks).toBe(0);

    // Reverting Task 1 back to v1 restores the original citation counts.
    await desk.changes.revert("human:patryk", `${t1.id}@1`);
    expect((await statsFor("company/pricing"))?.cited_by_tasks).toBe(2);
    expect((await statsFor("customers/acme"))?.cited_by_tasks).toBe(1);
    expect((await statsFor("company/future"))?.cited_by_tasks).toBe(1);

    // Deleting Task 2 decrements pricing and acme.
    await desk.changes.delete("human:patryk", { id: t2.id });
    expect((await statsFor("company/pricing"))?.cited_by_tasks).toBe(1);
    expect((await statsFor("customers/acme"))?.cited_by_tasks).toBe(0);
  });
});

describe("link weight and kind preservation", () => {
  interface LinkRow {
    dst: string;
    label: string | null;
    weight: number;
    kind: string | null;
  }

  async function linksFrom(src: string): Promise<LinkRow[]> {
    return desk.storage.all<LinkRow>(
      "SELECT dst, label, weight, kind FROM links WHERE src = ? ORDER BY dst, label",
      [src],
    );
  }

  it("keeps existing link weights and kinds when rewriting a concept body", async () => {
    await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "See [B](./b.md) and [C](./c.md).",
    });
    await desk.storage.run(
      "UPDATE links SET weight = 0.9, kind = 'depends_on' WHERE src = 'notes/a' AND dst = 'notes/b'",
    );
    await desk.storage.run(
      "UPDATE links SET weight = 0.25, kind = 'supersedes' WHERE src = 'notes/a' AND dst = 'notes/c'",
    );

    // Rewrite keeps B (same label), re-labels C, drops nothing, adds D.
    await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "Updated: [B](./b.md), [New C label](./c.md), and [D](./d.md).",
      expected_version: 1,
    });

    expect(await linksFrom("notes/a")).toEqual([
      { dst: "notes/b", label: "B", weight: 0.9, kind: "depends_on" },
      { dst: "notes/c", label: "New C label", weight: 0.25, kind: "supersedes" },
      { dst: "notes/d", label: "D", weight: 0.5, kind: null },
    ]);
  });

  it("restores original link weight and kind when reverting a link removal or tombstone delete", async () => {
    await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "Points to [B](./b.md).",
    });
    await desk.storage.run(
      "UPDATE links SET weight = 0.85, kind = 'example_of' WHERE src = 'notes/a' AND dst = 'notes/b'",
    );

    // v2 removes the link to B.
    const v2 = await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "No links anymore.",
      expected_version: 1,
    });
    expect(await linksFrom("notes/a")).toEqual([]);

    // Reverting c-2 restores B with its original weight and kind.
    await desk.changes.revert("human:patryk", v2.change);
    expect(await linksFrom("notes/a")).toEqual([
      { dst: "notes/b", label: "B", weight: 0.85, kind: "example_of" },
    ]);

    // Deleting the concept (tombstone) and reverting the delete also restores weight and kind.
    const del = await desk.changes.delete("human:patryk", { id: "notes/a" });
    expect(await linksFrom("notes/a")).toEqual([]);

    await desk.changes.revert("human:patryk", del.change);
    expect(await linksFrom("notes/a")).toEqual([
      { dst: "notes/b", label: "B", weight: 0.85, kind: "example_of" },
    ]);

    // Resetting weight/kind back to defaults before removing clears stale link_meta.
    await desk.storage.run(
      "UPDATE links SET weight = 0.5, kind = NULL WHERE src = 'notes/a' AND dst = 'notes/b'",
    );
    const removeAgain = await desk.changes.write(AGENT, {
      id: "notes/a",
      type: "Note",
      body: "Removed again.",
      expected_version: 5,
    });
    await desk.changes.revert("human:patryk", removeAgain.change);
    expect(await linksFrom("notes/a")).toEqual([
      { dst: "notes/b", label: "B", weight: 0.5, kind: null },
    ]);
  });

  // SQLite-only: PostgreSQL PRIMARY KEY (src, dst, label) forbids NULL labels (label defaults to '').
  it.skipIf(isPostgresTestDialect())(
    "preserves NULL link labels and their weight/kind when rewriting a concept keeping that link",
    async () => {
      await desk.changes.write(AGENT, {
        id: "notes/a",
        type: "Note",
        body: "Initial body without links.",
      });
      // Insert a link row with label NULL directly (e.g. from legacy or external SQL writes).
      await desk.storage.run(
        "INSERT INTO links (src, dst, label, weight, kind) VALUES ('notes/a', 'notes/b', NULL, 0.88, 'supports')",
      );

      // Rewrite keeping the unlabelled link ([](./b.md) extracts label ""); NULL row stays untouched.
      await desk.changes.write(AGENT, {
        id: "notes/a",
        type: "Note",
        body: "Updated body keeping [](./b.md) and adding [C](./c.md).",
        expected_version: 1,
      });
      expect(await linksFrom("notes/a")).toEqual([
        { dst: "notes/b", label: null, weight: 0.88, kind: "supports" },
        { dst: "notes/c", label: "C", weight: 0.5, kind: null },
      ]);

      // Removing the link deletes the NULL-label row cleanly and snapshots its metadata.
      const removed = await desk.changes.write(AGENT, {
        id: "notes/a",
        type: "Note",
        body: "Only [C](./c.md) remains.",
        expected_version: 2,
      });
      expect(await linksFrom("notes/a")).toEqual([
        { dst: "notes/c", label: "C", weight: 0.5, kind: null },
      ]);

      // Reverting restores the link with its saved weight and kind.
      await desk.changes.revert("human:patryk", removed.change);
      expect(await linksFrom("notes/a")).toEqual([
        { dst: "notes/b", label: "", weight: 0.88, kind: "supports" },
        { dst: "notes/c", label: "C", weight: 0.5, kind: null },
      ]);
    },
  );
});
