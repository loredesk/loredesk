import { afterEach, describe, expect, it, vi } from "vitest";
import { createAclView } from "../acl/index.js";
import { createFakeClock } from "../clock.js";
import { contentAuthorOf, DEFAULT_READ_STATS_FLUSH_MS } from "../concepts/change-service.js";
import { createDesk, type Desk } from "../desk.js";
import type { LoredeskError } from "../errors.js";
import { renderBundle } from "../okf/export.js";
import { importFiles } from "../okf/import.js";
import { encodeScratchRef, hashScratchValue } from "../scratch/scratch-service.js";
import { openDatabase } from "../storage/open.js";
import type { Storage } from "../storage/types.js";
import { rewriteMarkdownLinks } from "./ops.js";
import {
  COLD_AGE_DAYS,
  COLD_MAX_SALIENCE,
  computeDreamPacket,
  computeNearDuplicateSimilarity,
  DEFAULT_SLEEP_MAX_OPS,
  loadLiveScratchPromotions,
  loadScratchCandidates,
  NEAR_DUPLICATE_THRESHOLD,
  SCRATCH_CANDIDATE_LIMIT,
  SCRATCH_CANDIDATE_MAX_VALUE_CHARS,
  STALE_AGE_DAYS,
  STALE_MIN_READS,
} from "./packet.js";
import { DEFAULT_SLEEP_PROTECT, SleepService } from "./sleep-service.js";

const DAY_MS = 86_400_000;

describe("sleep dream packet and SleepService.begin", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  async function openTestDesk(startIso = "2026-12-16T09:00:00.000Z") {
    const clock = createFakeClock(startIso);
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    desks.push(desk);
    return { desk, storage, clock };
  }

  it("computes changed candidates in (since_change, head_change], excluding archived, deleted, and sleep changes", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-12-16T09:00:00.000Z");

    // c-1: concept before since_change
    await desk.changes.write("agent:writer", {
      id: "company/old",
      type: "Policy",
      title: "Old Policy",
      body: "Written before sleep.",
    });

    // c-2: concept changed after since_change
    await desk.changes.write("agent:writer", {
      id: "company/alpha",
      type: "Policy",
      title: "Alpha Policy",
      body: "Changed first.",
    });

    // c-3: task created after since_change (included in changed)
    const task = await desk.tasks.taskCreate("agent:writer", {
      title: "Follow up on Alpha",
      body: "See [Alpha](../company/alpha.md).",
    });

    // c-4: archived concept (excluded from changed)
    await desk.changes.write("agent:writer", {
      id: "company/archived",
      type: "Policy",
      title: "Archived Policy",
      body: "Should not appear.",
      status: "archived",
    });

    // c-5, c-6: created then deleted concept (excluded from changed)
    await desk.changes.write("agent:writer", {
      id: "company/temp",
      type: "Note",
      title: "Temp Note",
      body: "Will be deleted.",
    });
    await desk.changes.delete("agent:writer", { id: "company/temp", expected_version: 1 });

    // c-7: a batch touching two concepts in the same change -> tie-break by id asc
    await desk.changes.writeBatch("agent:writer", [
      { id: "company/zeta", type: "Note", title: "Zeta", body: "Batch z." },
      { id: "company/beta", type: "Note", title: "Beta", body: "Batch b." },
    ]);

    // c-8: a kind='sleep' change touching company/sleep-touched -> excluded from changed
    await desk.changes.transact("agent:night", "sleep", "sleep commit", async (scope) => {
      await scope.put("company/sleep-touched", {
        type: "Note",
        title: "Sleep Touched",
        tags: [],
        extra: {},
        body: "By sleep.",
        status: "published",
      });
    });

    const packet = await computeDreamPacket({
      storage,
      since_change: 1,
      head_change: 8,
      now: clock.now(),
    });

    expect(packet.changed.map((c) => c.id)).toEqual([
      "company/beta",
      "company/zeta",
      task.id,
      "company/alpha",
    ]);
    expect(packet.changed[0]).toEqual({
      id: "company/beta",
      type: "Note",
      title: "Beta",
      draft: false,
      salience: 0.5,
      reads_since_sleep: 0,
      updated_at: "2026-12-16T09:00:00.000Z",
    });
  });

  it("computes near_duplicates bounded to changed non-task concepts with diacritic folding, ordering, and deduplication", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-12-16T09:00:00.000Z");

    // Pre-existing pair written BEFORE since_change (neither side changed -> must not appear)
    await desk.changes.write("agent:writer", {
      id: "old/dup-a",
      type: "Note",
      title: "Legacy Handbook",
      body: "Identical legacy onboarding handbook for engineering teams.",
    });
    await desk.changes.write("agent:writer", {
      id: "old/dup-b",
      type: "Note",
      title: "Legacy Handbook",
      body: "Identical legacy onboarding handbook for engineering teams.",
    });

    // Pre-existing concept that WILL be matched by a newly changed duplicate (one side changed -> appears)
    await desk.changes.write("agent:writer", {
      id: "company/pricing-polska",
      type: "Policy",
      title: "Polityka cenowa Łódź",
      description: "Zasady rabatów dla klientów",
      body: "Standardowy rabat do 10 procent dla klientów w Łódź.",
    });

    // Archived concept with identical text (excluded)
    await desk.changes.write("agent:writer", {
      id: "company/pricing-archived",
      type: "Policy",
      title: "Polityka cenowa Łódź",
      description: "Zasady rabatów dla klientów",
      body: "Standardowy rabat do 10 procent dla klientów w Łódź.",
      status: "archived",
    });

    const headBefore = await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes");
    const sinceChange = headBefore?.head ?? 0;

    // Newly changed concept very similar to company/pricing-polska (with ASCII folding)
    await desk.changes.write("agent:writer", {
      id: "sales/pricing-lodz",
      type: "Policy",
      title: "Polityka cenowa Lodz",
      description: "Zasady rabatow dla klientow",
      body: "Standardowy rabat do 10 procent dla klientow w Lodz.",
    });

    // Two newly changed exact-duplicate concepts (both changed -> must be deduplicated, a < b)
    await desk.changes.write("agent:writer", {
      id: "guides/refund-z",
      type: "Guide",
      title: "Customer Refund Process",
      body: "Issue full refunds within fourteen days of purchase upon receipt verification.",
    });
    await desk.changes.write("agent:writer", {
      id: "guides/refund-a",
      type: "Guide",
      title: "Customer Refund Process",
      body: "Issue full refunds within fourteen days of purchase upon receipt verification.",
    });

    // Partial near-duplicate (similarity between 0.5 and 1 -> ordered after exact 1.0 pairs)
    await desk.changes.write("agent:writer", {
      id: "guides/refund-b",
      type: "Guide",
      title: "Customer Refund Processes",
      body: "Issue full refunds within fourteen days of purchase after manager verification.",
    });

    // Task with identical title/body (tasks must be excluded from near_duplicates)
    await desk.tasks.taskCreate("agent:writer", {
      title: "Customer Refund Process",
      body: "Issue full refunds within fourteen days of purchase upon receipt verification.",
    });

    // Unrelated newly changed concept
    await desk.changes.write("agent:writer", {
      id: "company/office-wifi",
      type: "Note",
      title: "Office WiFi Credentials",
      body: "Connect to GuestNetwork using the reception password.",
    });

    const headAfter = await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes");
    const packet = await computeDreamPacket({
      storage,
      since_change: sinceChange,
      head_change: headAfter?.head ?? 0,
      now: clock.now(),
    });

    // Ordered by similarity desc, then canonical (a, b) asc:
    // 1.0 ties: company/pricing-polska < guides/refund-a, followed by partial pairs (< 1.0).
    expect(packet.near_duplicates.slice(0, 2)).toEqual([
      {
        a: "company/pricing-polska",
        b: "sales/pricing-lodz",
        a_draft: false,
        b_draft: false,
        similarity: 1,
      },
      {
        a: "guides/refund-a",
        b: "guides/refund-z",
        a_draft: false,
        b_draft: false,
        similarity: 1,
      },
    ]);
    expect(packet.near_duplicates.length).toBe(4);
    expect(packet.near_duplicates[2]?.a).toBe("guides/refund-a");
    expect(packet.near_duplicates[2]?.b).toBe("guides/refund-b");
    expect(packet.near_duplicates[3]?.a).toBe("guides/refund-b");
    expect(packet.near_duplicates[3]?.b).toBe("guides/refund-z");
    expect(packet.near_duplicates[2]?.similarity).toBeGreaterThanOrEqual(NEAR_DUPLICATE_THRESHOLD);
    expect(packet.near_duplicates[2]?.similarity).toBeLessThan(1);
    for (const pair of packet.near_duplicates) {
      expect(pair.a < pair.b).toBe(true);
      expect(pair.similarity).toBeGreaterThanOrEqual(NEAR_DUPLICATE_THRESHOLD);
    }

    // Direct scoring sanity check: partial overlap rounds to 3 decimals
    const partial = computeNearDuplicateSimilarity(
      { id: "a", title: "Pricing Policy", description: null, body: "Discounts up to 10 percent" },
      {
        id: "b",
        title: "Pricing Policies",
        description: null,
        body: "Discounts up to 15 percent",
      },
    );
    expect(partial).toBeGreaterThanOrEqual(NEAR_DUPLICATE_THRESHOLD);
    expect(partial).toBeLessThan(1);
    expect(Math.round(partial * 1000) / 1000).toBe(partial);
  });

  it("computes orphans excluding linked concepts, tasks, projects, and archived concepts", async () => {
    const { desk, storage, clock } = await openTestDesk();

    await desk.changes.write("agent:writer", {
      id: "notes/orphan-b",
      type: "Note",
      title: "Orphan B",
      body: "No links here.",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/orphan-a",
      type: "Note",
      body: "Untitled orphan.",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/archived-orphan",
      type: "Note",
      body: "Archived.",
      status: "archived",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/source",
      type: "Note",
      body: "Links to [target](./target.md).",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/target",
      type: "Note",
      body: "Target of a link.",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "solo",
      title: "Solo Project",
      goal: "No links but is a project.",
    });
    await desk.tasks.taskCreate("agent:writer", {
      title: "Solo Task",
      body: "No links but is a task.",
    });

    const head =
      (await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes"))?.head ?? 0;
    const packet = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: head,
      now: clock.now(),
    });

    expect(packet.orphans.map((c) => c.id)).toEqual(["notes/orphan-a", "notes/orphan-b"]);
    // Untitled concept omits title key rather than setting undefined
    expect("title" in (packet.orphans[0] ?? {})).toBe(false);
    expect(packet.orphans[1]?.title).toBe("Orphan B");
  });

  it("computes deduplicated broken_links excluding archived sources", async () => {
    const { desk, storage, clock } = await openTestDesk();

    await desk.changes.write("agent:writer", {
      id: "company/valid",
      type: "Note",
      body: "Exists.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/b",
      type: "Note",
      body: "See [m1](./missing-b.md), [m1 again](./missing-b.md), [m2](./missing-a.md), and [valid](./valid.md).",
    });
    await desk.changes.write("agent:writer", {
      id: "company/a",
      type: "Note",
      body: "See [gone](../other/gone.md).",
    });
    await desk.changes.write("agent:writer", {
      id: "company/archived",
      type: "Note",
      body: "See [ignored](./never-existed.md).",
      status: "archived",
    });

    const head =
      (await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes"))?.head ?? 0;
    const packet = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: head,
      now: clock.now(),
    });

    expect(packet.broken_links).toEqual([
      { src: "company/a", dst: "other/gone", src_draft: false },
      { src: "company/b", dst: "company/missing-a", src_draft: false },
      { src: "company/b", dst: "company/missing-b", src_draft: false },
    ]);
  });

  it("computes hot, stale, and cold candidates and handles missing concept_stats rows as defaults", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-10-01T00:00:00.000Z");

    // Old concepts created on 2026-10-01
    for (const id of [
      "kb/hot-reads",
      "kb/hot-cited",
      "kb/stale-high",
      "kb/stale-low",
      "kb/cold-never-read",
      "kb/cold-old-read",
      "kb/cold-recent-read",
      "kb/missing-stats",
      "kb/archived-hot-stale-cold",
    ]) {
      await desk.changes.write("agent:writer", {
        id,
        type: "Note",
        title: id,
        body: `Body for ${id}.`,
      });
    }
    // Make stale-low slightly older than a tie-breaker concept
    clock.advance(1000);
    await desk.changes.write("agent:writer", {
      id: "kb/stale-tie-later",
      type: "Note",
      title: "kb/stale-tie-later",
      body: "Same reads as stale-low, updated later.",
    });

    // Archive kb/archived-hot-stale-cold while it's still old
    await desk.changes.write("agent:writer", {
      id: "kb/archived-hot-stale-cold",
      type: "Note",
      title: "archived",
      body: "Archived.",
      status: "archived",
      expected_version: 1,
    });

    // Advance 45 days so 2026-10-01 concepts are > 30 days old (now = 2026-11-15)
    clock.advance(45 * DAY_MS);

    // Recent concept (updated today, low salience -> NOT cold, NOT stale)
    await desk.changes.write("agent:writer", {
      id: "kb/recent-low-salience",
      type: "Note",
      title: "Recent Low Salience",
      body: "Updated today.",
    });

    // Two tasks citing kb/hot-cited (cited_by_tasks = 2)
    await desk.tasks.taskCreate("agent:writer", {
      title: "Task 1",
      body: "Uses [hot cited](../kb/hot-cited.md).",
    });
    await desk.tasks.taskCreate("agent:writer", {
      title: "Task 2",
      body: "Also uses [hot cited](../kb/hot-cited.md).",
    });

    // Configure concept_stats rows explicitly to test exact boundaries
    const now = clock.now();
    const oldReadAt = new Date(Date.parse(now) - (COLD_AGE_DAYS + 5) * DAY_MS).toISOString();
    const recentReadAt = new Date(Date.parse(now) - 5 * DAY_MS).toISOString();

    await storage.run(
      "UPDATE concept_stats SET reads = 5, reads_since_sleep = 4, last_read_at = ? WHERE concept_id = ?",
      [recentReadAt, "kb/hot-reads"],
    );
    await storage.run(
      "UPDATE concept_stats SET reads = 1, reads_since_sleep = 1, last_read_at = ? WHERE concept_id = ?",
      [recentReadAt, "kb/hot-cited"],
    );
    await storage.run(
      "UPDATE concept_stats SET reads = 10, reads_since_sleep = 0 WHERE concept_id = ?",
      ["kb/stale-high"],
    );
    await storage.run(
      "UPDATE concept_stats SET reads = ?, reads_since_sleep = 0 WHERE concept_id = ?",
      [STALE_MIN_READS, "kb/stale-low"],
    );
    await storage.run(
      "UPDATE concept_stats SET reads = ?, reads_since_sleep = 0 WHERE concept_id = ?",
      [STALE_MIN_READS, "kb/stale-tie-later"],
    );
    await storage.run(
      "UPDATE concept_stats SET salience = 0.1, last_read_at = NULL WHERE concept_id = ?",
      ["kb/cold-never-read"],
    );
    await storage.run(
      "UPDATE concept_stats SET salience = 0.2, last_read_at = ? WHERE concept_id = ?",
      [oldReadAt, "kb/cold-old-read"],
    );
    await storage.run(
      "UPDATE concept_stats SET salience = 0.15, last_read_at = ? WHERE concept_id = ?",
      [recentReadAt, "kb/cold-recent-read"],
    );
    await storage.run(
      "UPDATE concept_stats SET salience = 0.05, last_read_at = NULL WHERE concept_id = ?",
      ["kb/recent-low-salience"],
    );
    // Archived concept with extreme stats (must be excluded from hot, stale, cold)
    await storage.run(
      "UPDATE concept_stats SET reads = 99, reads_since_sleep = 99, salience = 0.01, last_read_at = NULL WHERE concept_id = ?",
      ["kb/archived-hot-stale-cold"],
    );
    // Delete concept_stats row for kb/missing-stats to verify defaults (salience 0.5, reads 0)
    await storage.run("DELETE FROM concept_stats WHERE concept_id = ?", ["kb/missing-stats"]);

    const head =
      (await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes"))?.head ?? 0;
    const packet = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: head,
      now,
    });

    // hot: kb/hot-reads (4 + 0 = 4), kb/hot-cited (1 + 2 = 3)
    expect(packet.hot.map((c) => c.id)).toEqual(["kb/hot-reads", "kb/hot-cited"]);
    expect(packet.hot[0]?.reads_since_sleep).toBe(4);
    expect(packet.hot[1]?.reads_since_sleep).toBe(1);

    // stale: reads >= 3 and updated_at older than 30 days; ordered by reads desc, updated_at asc, id asc
    expect(packet.stale.map((c) => c.id)).toEqual([
      "kb/stale-high", // reads 10
      "kb/hot-reads", // reads 5
      "kb/stale-low", // reads 3, updated earlier
      "kb/stale-tie-later", // reads 3, updated 1s later
    ]);
    expect(STALE_AGE_DAYS).toBe(30);

    // cold: salience < 0.3, (last_read_at IS NULL or older than 30d), updated_at older than 30d
    expect(packet.cold.map((c) => c.id)).toEqual(["kb/cold-never-read", "kb/cold-old-read"]);
    expect(packet.cold[0]?.salience).toBeLessThan(COLD_MAX_SALIENCE);

    // kb/missing-stats appears in changed with default salience 0.5 and reads_since_sleep 0
    const missingRef = packet.changed.find((c) => c.id === "kb/missing-stats");
    expect(missingRef).toMatchObject({ salience: 0.5, reads_since_sleep: 0 });
  });

  it("is byte-identical across repeated computations on the same state and truncates every section to max_candidates", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-10-01T00:00:00.000Z");

    // Seed 3+ candidates for every section
    for (const i of [1, 2, 3]) {
      await desk.changes.write("agent:writer", {
        id: `dup/a-${i}`,
        type: "Note",
        title: `Duplicate Topic ${i}`,
        body: `Detailed shared duplicate body content for topic number ${i}.`,
      });
      await desk.changes.write("agent:writer", {
        id: `dup/b-${i}`,
        type: "Note",
        title: `Duplicate Topic ${i}`,
        body: `Detailed shared duplicate body content for topic number ${i}.`,
      });
      await desk.changes.write("agent:writer", {
        id: `broken/src-${i}`,
        type: "Note",
        title: `Broken ${i}`,
        body: `Link to [missing](./nowhere-${i}.md).`,
      });
    }
    clock.advance(40 * DAY_MS);
    await storage.run("UPDATE concept_stats SET reads = 5, reads_since_sleep = 2, salience = 0.1");

    const head =
      (await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes"))?.head ?? 0;
    const now = clock.now();

    const p1 = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: head,
      now,
      max_candidates: 2,
    });
    const p2 = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: head,
      now,
      max_candidates: 2,
    });

    expect(JSON.stringify(p1)).toBe(JSON.stringify(p2));
    expect(p1.changed).toHaveLength(2);
    expect(p1.near_duplicates).toHaveLength(2);
    expect(p1.orphans).toHaveLength(2);
    expect(p1.broken_links).toHaveLength(2);
    expect(p1.hot).toHaveLength(2);
    expect(p1.stale).toHaveLength(2);
    expect(p1.cold).toHaveLength(2);

    // Invalid max_candidates rejected
    await expect(
      computeDreamPacket({ storage, since_change: 0, head_change: head, now, max_candidates: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" } satisfies Partial<LoredeskError>);
    await expect(
      computeDreamPacket({ storage, since_change: 0, head_change: head, now, max_candidates: 201 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" } satisfies Partial<LoredeskError>);
  });

  it("enforces NOT_SLEEPER, NOTHING_TO_DO, SLEEP_RUNNING, lease expiry auto-abort, and since_change tracking", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-12-16T09:00:00.000Z");

    // 1. NOT_SLEEPER for non-sleeper actor
    await expect(desk.sleep.begin("agent:regular")).rejects.toMatchObject({
      code: "NOT_SLEEPER",
    } satisfies Partial<LoredeskError>);

    // Grant sleeper role to two actors
    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.actors.grantRole("agent:backup-night", "sleeper");

    // 2. NOTHING_TO_DO on an empty desk
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    } satisfies Partial<LoredeskError>);

    // Write a concept and read it (buffered read stats must flush before packet computation)
    await desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Standard 10% cap.",
    });
    await desk.changes.read({ ids: ["company/pricing"] });

    const changesBefore = (await storage.all("SELECT id FROM changes")).length;
    const eventsBefore = (await storage.all("SELECT seq FROM events")).length;

    // 3. First sleep begins successfully
    const s1 = await desk.sleep.begin("agent:night", { lease_seconds: 600, max_candidates: 10 });
    expect(s1.sleep_id).toBe(1);
    expect(s1.since_change).toBe("c-0");
    expect(s1.limits).toEqual({ max_ops: DEFAULT_SLEEP_MAX_OPS, protect: DEFAULT_SLEEP_PROTECT });
    expect(s1.packet.changed.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(s1.packet.hot.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(s1.packet.hot[0]?.reads_since_sleep).toBe(1);

    // Did NOT create a changes row, did NOT emit events, did NOT reset reads_since_sleep
    expect((await storage.all("SELECT id FROM changes")).length).toBe(changesBefore);
    expect((await storage.all("SELECT seq FROM events")).length).toBe(eventsBefore);
    const stat = await storage.get<{ reads_since_sleep: number }>(
      "SELECT reads_since_sleep FROM concept_stats WHERE concept_id = 'company/pricing'",
    );
    expect(stat?.reads_since_sleep).toBe(1);

    // Verify persisted sleeps row
    const row1 = await storage.get<{
      state: string;
      since_change: number;
      head_change: number;
      lease_until: string;
      ops: string;
      started_at: string;
      ended_at: string | null;
    }>(
      "SELECT state, since_change, head_change, lease_until, ops, started_at, ended_at FROM sleeps WHERE id = 1",
    );
    expect(row1).toEqual({
      state: "running",
      since_change: 0,
      head_change: 1,
      lease_until: "2026-12-16T09:10:00.000Z",
      ops: "[]",
      started_at: "2026-12-16T09:00:00.000Z",
      ended_at: null,
    });

    // 4. SLEEP_RUNNING while lease is active (for same or different sleeper)
    clock.advance(300_000); // +5 min, still < 10 min
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "SLEEP_RUNNING",
    } satisfies Partial<LoredeskError>);
    await expect(desk.sleep.begin("agent:backup-night")).rejects.toMatchObject({
      code: "SLEEP_RUNNING",
    } satisfies Partial<LoredeskError>);

    // 5. Lease expires -> lazily marked 'aborted' (ended_at = now) and new begin succeeds
    clock.advance(300_000); // exact expiry at 09:10:00.000Z (lease_until <= now)
    const s2 = await desk.sleep.begin("agent:backup-night");
    expect(s2.sleep_id).toBe(2);
    // Aborted sleep did not advance since_change
    expect(s2.since_change).toBe("c-0");

    const abortedRow = await storage.get<{ state: string; ended_at: string | null }>(
      "SELECT state, ended_at FROM sleeps WHERE id = 1",
    );
    expect(abortedRow).toEqual({
      state: "aborted",
      ended_at: "2026-12-16T09:10:00.000Z",
    });

    // 6. Simulate sleep #2 committing with head_change = 1 -> NOTHING_TO_DO right after
    await storage.run("UPDATE sleeps SET state = 'committed', ended_at = ? WHERE id = 2", [
      clock.now(),
    ]);
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    } satisfies Partial<LoredeskError>);

    // 7. A change of kind='sleep' alone still results in NOTHING_TO_DO
    await desk.changes.transact("agent:night", "sleep", "dream journal", async (scope) => {
      await scope.put("sleep/2026-12-16", {
        type: "SleepReport",
        title: "Dream Journal",
        tags: [],
        extra: {},
        body: "Summary.",
        status: "published",
      });
    });
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    } satisfies Partial<LoredeskError>);

    // 8. A new non-sleep write -> begin succeeds with since_change = last committed head_change ('c-1')
    await desk.changes.write("agent:writer", {
      id: "company/new-fact",
      type: "Note",
      title: "New Fact",
      body: "Written after commit.",
    });
    const s3 = await desk.sleep.begin("agent:night");
    expect(s3.sleep_id).toBe(3);
    expect(s3.since_change).toBe("c-1");
    expect(s3.packet.changed.map((c) => c.id)).toEqual(["company/new-fact"]);
  });

  it("rejects out-of-range lease_seconds and max_candidates", async () => {
    const { desk } = await openTestDesk();
    await desk.actors.grantRole("agent:night", "sleeper");

    await expect(desk.sleep.begin("agent:night", { lease_seconds: 59 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    } satisfies Partial<LoredeskError>);
    await expect(desk.sleep.begin("agent:night", { lease_seconds: 86401 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    } satisfies Partial<LoredeskError>);
    await expect(desk.sleep.begin("agent:night", { max_candidates: 0 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    } satisfies Partial<LoredeskError>);
    await expect(desk.sleep.begin("agent:night", { max_candidates: 201 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    } satisfies Partial<LoredeskError>);
  });

  it("includes explicit draft flags on every packet section while keeping drafts visible to the sleeper", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-10-01T00:00:00.000Z");

    await desk.changes.write("agent:writer", {
      id: "kb/draft-dup",
      type: "Note",
      title: "Billing Rules Draft",
      body: "Standard billing rules with broken [missing](./no-target.md).",
      status: "draft",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/pub-dup",
      type: "Note",
      title: "Billing Rules Draft",
      body: "Standard billing rules with broken [missing](./no-target.md).",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/draft-orphan",
      type: "Note",
      title: "Lonely Draft",
      body: "No links here.",
      status: "draft",
    });

    clock.advance(40 * DAY_MS);
    await storage.run(
      "UPDATE concept_stats SET reads = 5, reads_since_sleep = 2, salience = 0.2 WHERE concept_id IN ('kb/draft-orphan', 'kb/pub-dup')",
    );
    await storage.run(
      "UPDATE concept_stats SET reads = 5, reads_since_sleep = 1, salience = 0.1 WHERE concept_id = 'kb/draft-dup'",
    );

    const head =
      (await storage.get<{ head: number }>("SELECT MAX(id) AS head FROM changes"))?.head ?? 0;
    const packet = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: head,
      now: clock.now(),
    });

    expect(packet.changed.find((c) => c.id === "kb/draft-dup")?.draft).toBe(true);
    expect(packet.changed.find((c) => c.id === "kb/pub-dup")?.draft).toBe(false);
    expect(packet.orphans.find((c) => c.id === "kb/draft-orphan")?.draft).toBe(true);
    expect(packet.hot.find((c) => c.id === "kb/draft-orphan")?.draft).toBe(true);
    expect(packet.hot.find((c) => c.id === "kb/pub-dup")?.draft).toBe(false);
    expect(packet.stale.find((c) => c.id === "kb/draft-dup")?.draft).toBe(true);
    expect(packet.cold.find((c) => c.id === "kb/draft-orphan")?.draft).toBe(true);
    expect(packet.near_duplicates).toContainEqual({
      a: "kb/draft-dup",
      b: "kb/pub-dup",
      a_draft: true,
      b_draft: false,
      similarity: 1,
    });
    expect(packet.broken_links).toEqual([
      { src: "kb/draft-dup", dst: "kb/no-target", src_draft: true },
      { src: "kb/pub-dup", dst: "kb/no-target", src_draft: false },
    ]);
  });
});

describe("sleep_apply, sleep_end, protection rules, and atomic revert", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  async function openTestDesk(startIso = "2026-12-16T09:00:00.000Z") {
    const clock = createFakeClock(startIso);
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    desks.push(desk);
    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.actors.grantRole("agent:night-2", "sleeper");
    return { desk, storage, clock };
  }

  it("stages all 7 ops without making them visible until sleep_end, commits in one change, resets reads_since_sleep, writes draft journal, and reverts completely", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-12-16T09:00:00.000Z");

    // Seed concepts authored by an agent
    await desk.changes.write("agent:writer", {
      id: "company/old-pricing",
      type: "Policy",
      title: "Old Pricing",
      tags: ["legacy"],
      body: "Old pricing details.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      tags: ["sales"],
      body: "See [terms](./terms.md) for details.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/terms",
      type: "Policy",
      title: "Terms",
      body: "Standard terms.",
    });
    await desk.changes.write("agent:writer", {
      id: "customers/acme",
      type: "Customer",
      title: "ACME",
      body: [
        "Uses [old pricing](../company/old-pricing.md#cap) and [ref][p].",
        "Inline code `[not a link](../company/old-pricing.md)` stays verbatim.",
        "",
        "```md",
        "[fenced](../company/old-pricing.md)",
        "```",
        "",
        "[p]: ../company/old-pricing.md",
      ].join("\n"),
    });
    await desk.changes.write("agent:writer", {
      id: "company/stale-note",
      type: "Note",
      title: "Stale Note",
      body: "Outdated info.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/tag-me",
      type: "Note",
      title: "Tag Me",
      tags: ["old-tag"],
      body: "Needs clean tags.",
    });

    // Give company/pricing -> company/terms a prior non-default weight/kind and prior salience
    // to prove revert restores pre-sleep values via change_meta (not link_meta or hardcoded 0.5).
    await storage.run(
      "UPDATE links SET weight = 0.7, kind = 'references' WHERE src = 'company/pricing' AND dst = 'company/terms'",
    );
    await storage.run(
      "UPDATE concept_stats SET salience = 0.65, reads = 4, reads_since_sleep = 4 WHERE concept_id = 'company/terms'",
    );
    await desk.changes.setSectionDescription(
      "company",
      "Original company description",
      "agent:writer",
    );

    const sleep = await desk.sleep.begin("agent:night");

    // Stage all 7 ops
    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/terms",
          expected_version: 1,
          title: "Standard Terms",
          body: "Updated standard terms.",
          why: "clarify terms",
        },
        {
          op: "merge",
          from: "company/old-pricing",
          into: "company/pricing",
          body: "Consolidated pricing with [terms](./terms.md).",
          why: "deduplicate pricing",
        },
        {
          op: "link",
          src: "company/pricing",
          dst: "company/terms",
          weight: 0.95,
          kind: "depends_on",
          why: "pricing depends on terms",
        },
        {
          op: "salience",
          id: "company/terms",
          value: 0.9,
          why: "frequently referenced",
        },
        {
          op: "archive",
          id: "company/stale-note",
          why: "superseded",
        },
        {
          op: "retag",
          id: "company/tag-me",
          tags: ["clean", "reviewed"],
          why: "normalize tags",
        },
        {
          op: "describe_section",
          path: "company/",
          description: "Core company policies and guides",
          why: "improve orient summary",
        },
      ],
    });
    expect(applied).toEqual({
      staged: 7,
      rejected: [],
      ops_left: DEFAULT_SLEEP_MAX_OPS - 7,
    });

    // Nothing visible before sleep_end!
    const preRead = await desk.changes.read({
      ids: ["company/terms", "company/old-pricing", "company/stale-note", "company/tag-me"],
    });
    expect(preRead.concepts.find((c) => c.id === "company/terms")?.body).toBe("Standard terms.");
    expect(preRead.concepts.find((c) => c.id === "company/old-pricing")?.status).toBe("published");
    expect(preRead.concepts.find((c) => c.id === "company/stale-note")?.status).toBe("published");
    expect(preRead.concepts.find((c) => c.id === "company/tag-me")?.tags).toEqual(["old-tag"]);
    const preLink = await storage.get<{ weight: number; kind: string | null }>(
      "SELECT weight, kind FROM links WHERE src = 'company/pricing' AND dst = 'company/terms'",
    );
    expect(preLink).toEqual({ weight: 0.7, kind: "references" });
    const preStat = await storage.get<{ salience: number }>(
      "SELECT salience FROM concept_stats WHERE concept_id = 'company/terms'",
    );
    expect(preStat?.salience).toBe(0.65);

    const changesBeforeCommit = await desk.changes.listChanges({ limit: 50 });

    // Commit sleep
    clock.advance(60_000);
    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Nightly consolidation: merged old pricing and tuned weights.",
    });
    expect(ended).toEqual({
      state: "committed",
      change_id: expect.stringMatching(/^c-\d+$/),
      report_id: "sleep/2026-12-16",
      applied: 7,
      conflicts: [],
    });

    // Exactly ONE new changes row with kind='sleep' attributed to agent:night
    const changesAfterCommit = await desk.changes.listChanges({ limit: 50 });
    expect(changesAfterCommit.length).toBe(changesBeforeCommit.length + 1);
    expect(changesAfterCommit[0]).toMatchObject({
      id: ended.change_id,
      kind: "sleep",
      actor: "agent:night",
    });

    // reads_since_sleep is reset to 0 immediately after commit (before post-commit reads),
    // and stays 0 even after flushing buffered pre-commit reads (preRead) while preserving total reads.
    const statsBeforeFlush = await storage.all<{
      concept_id: string;
      reads: number;
      reads_since_sleep: number;
    }>("SELECT concept_id, reads, reads_since_sleep FROM concept_stats ORDER BY concept_id");
    expect(
      statsBeforeFlush.filter((r) => r.reads_since_sleep !== 0),
      `expected all reads_since_sleep == 0 immediately after commit, got: ${JSON.stringify(statsBeforeFlush)}`,
    ).toEqual([]);

    await desk.flushReadStats();
    const statsAfterPreReadFlush = await storage.all<{
      concept_id: string;
      reads: number;
      reads_since_sleep: number;
    }>("SELECT concept_id, reads, reads_since_sleep FROM concept_stats ORDER BY concept_id");
    expect(
      statsAfterPreReadFlush.filter((r) => r.reads_since_sleep !== 0),
      `expected all reads_since_sleep == 0 after flushing pre-commit reads, got: ${JSON.stringify(statsAfterPreReadFlush)}`,
    ).toEqual([]);
    expect(statsAfterPreReadFlush.find((r) => r.concept_id === "company/terms")).toMatchObject({
      reads: 5,
      reads_since_sleep: 0,
    });

    // Verify all 7 ops took effect
    const post = await desk.changes.read({
      ids: [
        "company/terms",
        "company/pricing",
        "company/old-pricing",
        "customers/acme",
        "company/stale-note",
        "company/tag-me",
        "sleep/2026-12-16",
      ],
    });
    const byId = new Map(post.concepts.map((c) => [c.id, c]));

    expect(byId.get("company/terms")?.body).toBe("Updated standard terms.");
    expect(byId.get("company/terms")?.title).toBe("Standard Terms");
    expect(byId.get("company/pricing")?.body).toBe(
      "Consolidated pricing with [terms](./terms.md).",
    );

    // Merged source A is archived (never deleted) with loredesk.merged_into
    const oldPricing = byId.get("company/old-pricing");
    expect(oldPricing?.status).toBe("archived");
    expect(oldPricing?.extra).toEqual({ loredesk: { merged_into: "company/pricing" } });

    // Inbound links in customers/acme rewritten to company/pricing; code untouched
    const acme = byId.get("customers/acme");
    expect(acme?.body).toContain("[old pricing](../company/pricing.md#cap)");
    expect(acme?.body).toContain("[p]: ../company/pricing.md");
    expect(acme?.body).toContain("`[not a link](../company/old-pricing.md)`");
    expect(acme?.body).toContain("[fenced](../company/old-pricing.md)");
    expect(acme?.links).toEqual(["company/pricing"]);

    // Export -> import round trip preserves loredesk.merged_into in the loredesk: namespace
    const exported = await renderBundle(storage, { clock, includeDrafts: true });
    const exportedOldPricing = exported.files.get("company/old-pricing.md") ?? "";
    expect(exportedOldPricing).toContain("loredesk:");
    expect(exportedOldPricing).toContain("status: archived");
    expect(exportedOldPricing).toContain("merged_into: company/pricing");
    const roundTripStorage = await openDatabase({ path: ":memory:", clock });
    const roundTripDesk = createDesk({ storage: roundTripStorage, clock });
    desks.push(roundTripDesk);
    await importFiles(
      roundTripDesk.changes,
      "human:importer",
      [...exported.files.entries()].map(([path, content]) => ({ path, content })),
    );
    const reimported = await roundTripDesk.changes.read({ ids: ["company/old-pricing"] });
    expect(reimported.concepts[0]?.status).toBe("archived");
    expect(reimported.concepts[0]?.extra).toEqual({ loredesk: { merged_into: "company/pricing" } });

    // Archive, retag, link, salience, section description
    expect(byId.get("company/stale-note")?.status).toBe("archived");
    expect(byId.get("company/tag-me")?.tags).toEqual(["clean", "reviewed"]);
    expect(
      await storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = 'company/pricing' AND dst = 'company/terms'",
      ),
    ).toEqual({ weight: 0.95, kind: "depends_on" });
    expect(
      await storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = 'company/terms'",
      ),
    ).toEqual({ salience: 0.9 });
    const orient = await desk.inbox.orient("human:patryk");
    expect(orient.sections.find((s) => s.path === "company")?.description).toBe(
      "Core company policies and guides",
    );

    // Post-commit reads above legitimately count as new reads_since_sleep once flushed.
    await desk.flushReadStats();
    const statsAfterPostRead = await storage.all<{
      concept_id: string;
      reads: number;
      reads_since_sleep: number;
    }>("SELECT concept_id, reads, reads_since_sleep FROM concept_stats ORDER BY concept_id");
    const postReadIds = new Set(post.concepts.map((c) => c.id));
    expect(
      statsAfterPostRead.filter((r) => postReadIds.has(r.concept_id)),
      `expected post-commit reads to increment reads_since_sleep to 1, got: ${JSON.stringify(statsAfterPostRead)}`,
    ).toEqual(
      expect.arrayContaining(
        [...postReadIds].map((id) =>
          expect.objectContaining({ concept_id: id, reads_since_sleep: 1 }),
        ),
      ),
    );
    expect(
      statsAfterPostRead.filter((r) => !postReadIds.has(r.concept_id) && r.reads_since_sleep !== 0),
      `expected unread concepts to stay at reads_since_sleep == 0, got: ${JSON.stringify(statsAfterPostRead)}`,
    ).toEqual([]);

    // Dream journal written as draft with summary + applied ops + why
    const journal = byId.get("sleep/2026-12-16");
    expect(journal?.type).toBe("SleepReport");
    expect(journal?.status).toBe("draft");
    expect(journal?.body).toContain("Nightly consolidation");
    expect(journal?.body).toContain("deduplicate pricing");
    expect(journal?.body).toContain("pricing depends on terms");

    // sleep.committed event emitted with sleep_id, change, applied, conflicts count
    const events = await desk.changes.listEvents({ kind: "sleep.committed", limit: 5 });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      sleep_id: sleep.sleep_id,
      change: ended.change_id,
      report_id: "sleep/2026-12-16",
      applied: 7,
      conflicts: 0,
    });

    // Single revert of the sleep change restores EVERYTHING including link weights/kinds,
    // salience, section description, archived concepts, merged links, and removes the journal.
    const reverted = await desk.changes.revert("human:patryk", ended.change_id as string);
    expect(reverted.change).toBeDefined();

    const restored = await desk.changes.read({
      ids: [
        "company/terms",
        "company/pricing",
        "company/old-pricing",
        "customers/acme",
        "company/stale-note",
        "company/tag-me",
        "sleep/2026-12-16",
      ],
    });
    const restoredMap = new Map(restored.concepts.map((c) => [c.id, c]));
    expect(restored.missing).toEqual(["sleep/2026-12-16"]);
    expect(restoredMap.get("company/terms")?.body).toBe("Standard terms.");
    expect(restoredMap.get("company/pricing")?.body).toBe("See [terms](./terms.md) for details.");
    expect(restoredMap.get("company/old-pricing")?.status).toBe("published");
    expect(restoredMap.get("company/old-pricing")?.extra).toEqual({});
    expect(restoredMap.get("customers/acme")?.links).toEqual(["company/old-pricing"]);
    expect(restoredMap.get("company/stale-note")?.status).toBe("published");
    expect(restoredMap.get("company/tag-me")?.tags).toEqual(["old-tag"]);

    // Link weight/kind, salience, and section description restored to exact pre-sleep values!
    expect(
      await storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = 'company/pricing' AND dst = 'company/terms'",
      ),
    ).toEqual({ weight: 0.7, kind: "references" });
    expect(
      await storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = 'company/terms'",
      ),
    ).toEqual({ salience: 0.65 });
    const orientAfterRevert = await desk.inbox.orient("human:patryk");
    expect(orientAfterRevert.sections.find((s) => s.path === "company")?.description).toBe(
      "Original company description",
    );
  });

  it("enforces read-only draft protection (DRAFT_PROTECTED) on all ops touching a draft", async () => {
    const { desk, storage } = await openTestDesk();

    await desk.changes.write("agent:writer", {
      id: "drafts/a",
      type: "Note",
      title: "Draft A",
      tags: ["wip"],
      body: "Links to [pub](../company/pub.md).",
      status: "draft",
    });
    await desk.changes.write("agent:writer", {
      id: "company/pub",
      type: "Note",
      title: "Pub",
      body: "Published note linking to [draft](../drafts/a.md).",
      status: "published",
    });

    const sleep = await desk.sleep.begin("agent:night");
    const res = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        // Rejected: merge from draft
        { op: "merge", from: "drafts/a", into: "company/pub", body: "x", why: "merge draft" },
        // Rejected: merge into draft
        { op: "merge", from: "company/pub", into: "drafts/a", body: "x", why: "merge into draft" },
        // Rejected: archive draft
        { op: "archive", id: "drafts/a", why: "drop draft" },
        // Rejected: rewrite attempting to publish draft
        {
          op: "rewrite",
          id: "drafts/a",
          expected_version: 1,
          body: "Trying to publish.",
          status: "published",
          why: "publish",
        },
        // Rejected: rewrite attempting to archive draft
        {
          op: "rewrite",
          id: "drafts/a",
          expected_version: 1,
          body: "Trying to archive.",
          status: "archived",
          why: "archive via rewrite",
        },
        // Rejected: plain rewrite on draft
        {
          op: "rewrite",
          id: "drafts/a",
          expected_version: 1,
          body: "Refined draft with [pub](../company/pub.md).",
          why: "polish draft",
        },
        // Rejected: retag draft
        { op: "retag", id: "drafts/a", tags: ["wip", "edited"] },
        // Rejected: link op whose source is a draft
        { op: "link", src: "drafts/a", dst: "company/pub", weight: 0.85, kind: "related" },
        // Rejected: link op whose target is a draft
        { op: "link", src: "company/pub", dst: "drafts/a", weight: 0.85, kind: "related" },
        // Rejected: salience on draft
        { op: "salience", id: "drafts/a", value: 0.4 },
        // Allowed: describe_section (does not touch draft concepts)
        { op: "describe_section", path: "drafts", description: "Work in progress" },
      ],
    });

    expect(res.staged).toBe(1);
    expect(res.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "DRAFT_PROTECTED"],
      [1, "DRAFT_PROTECTED"],
      [2, "DRAFT_PROTECTED"],
      [3, "DRAFT_PROTECTED"],
      [4, "DRAFT_PROTECTED"],
      [5, "DRAFT_PROTECTED"],
      [6, "DRAFT_PROTECTED"],
      [7, "DRAFT_PROTECTED"],
      [8, "DRAFT_PROTECTED"],
      [9, "DRAFT_PROTECTED"],
    ]);

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Draft checks: noted drafts/a in journal only.",
    });
    expect(ended.applied).toBe(1);
    const readDraft = await desk.changes.read({ ids: ["drafts/a"] });
    expect(readDraft.concepts[0]?.status).toBe("draft");
    expect(readDraft.concepts[0]?.version).toBe(1);
    expect(readDraft.concepts[0]?.body).toBe("Links to [pub](../company/pub.md).");
    expect(readDraft.concepts[0]?.tags).toEqual(["wip"]);
    expect(
      await storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = 'drafts/a' AND dst = 'company/pub'",
      ),
    ).toEqual({ weight: 0.5, kind: null });
    expect(
      await storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = 'company/pub' AND dst = 'drafts/a'",
      ),
    ).toEqual({ weight: 0.5, kind: null });
    expect(
      await storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = 'drafts/a'",
      ),
    ).toEqual({ salience: 0.5 });
  });

  it("enforces human protection (protect='human'): drafts content ops, rejects archive/merge-from, allows link/salience", async () => {
    const { desk, storage } = await openTestDesk();

    await desk.changes.write("human:patryk", {
      id: "company/human-policy",
      type: "Policy",
      title: "Human Policy",
      tags: ["official"],
      body: "Authored by Patryk. See [reference](./ref-doc.md).",
    });
    await desk.changes.write("agent:writer", {
      id: "company/ref-doc",
      type: "Note",
      title: "Reference Doc",
      body: "Referenced doc.",
    });
    await desk.changes.write("human:patryk", {
      id: "company/human-retag",
      type: "Policy",
      title: "Human Retag",
      tags: ["v1"],
      body: "Human text.",
    });
    await desk.changes.write("human:patryk", {
      id: "company/human-target",
      type: "Policy",
      title: "Human Target",
      body: "Original human target.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/agent-note",
      type: "Note",
      title: "Agent Note",
      body: "Agent note to merge into human target.",
    });

    const sleep = await desk.sleep.begin("agent:night");
    const res = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        // 0: archive human -> HUMAN_PROTECTED
        { op: "archive", id: "company/human-policy", why: "try archive" },
        // 1: merge from human -> HUMAN_PROTECTED
        {
          op: "merge",
          from: "company/human-policy",
          into: "company/agent-note",
          body: "Merged",
          why: "try merge from human",
        },
        // 2: rewrite human -> staged as draft
        {
          op: "rewrite",
          id: "company/human-policy",
          expected_version: 1,
          body: "Suggested edit to human policy. See [reference](./ref-doc.md).",
          why: "clarify wording",
        },
        // 3: retag human -> staged as draft
        { op: "retag", id: "company/human-retag", tags: ["v2"], why: "update tag" },
        // 4: merge agent into human -> allowed, target drafted
        {
          op: "merge",
          from: "company/agent-note",
          into: "company/human-target",
          body: "Merged agent note into human target.",
          why: "consolidate",
        },
        // 5: link from human -> allowed (not drafted)
        { op: "link", src: "company/human-policy", dst: "company/ref-doc", weight: 0.9 },
        // 6: salience on human -> allowed (not drafted)
        { op: "salience", id: "company/human-policy", value: 0.95 },
      ],
    });

    expect(res.staged).toBe(5);
    expect(res.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "HUMAN_PROTECTED"],
      [1, "HUMAN_PROTECTED"],
    ]);
    expect(res.drafted).toEqual([2, 3, 4]);

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Human protection run",
    });
    expect(ended.applied).toBe(5);

    const read = await desk.changes.read({
      ids: [
        "company/human-policy",
        "company/human-retag",
        "company/human-target",
        "company/agent-note",
        ended.report_id as string,
      ],
    });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));
    expect(byId.get("company/human-policy")?.status).toBe("draft");
    expect(byId.get("company/human-retag")?.status).toBe("draft");
    expect(byId.get("company/human-target")?.status).toBe("draft");
    expect(byId.get("company/agent-note")?.status).toBe("archived");
    expect(byId.get(ended.report_id as string)?.body).toContain("## Drafted for human review");

    expect(
      await storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = 'company/human-policy'",
      ),
    ).toEqual({ salience: 0.95 });

    // Human can publish the draft via normal write
    const published = await desk.changes.write("human:patryk", {
      id: "company/human-policy",
      type: "Policy",
      body: byId.get("company/human-policy")?.body ?? "",
      expected_version: 2,
      status: "published",
    });
    expect(published.status).toBe("published");
  });

  it("enforces max_ops limit (OP_LIMIT) across multiple apply calls without charging rejected ops", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    desks.push(desk);
    await desk.actors.grantRole("agent:night", "sleeper");

    const sleepSvc = new SleepService({
      storage,
      clock,
      changes: desk.changes,
      maxOps: 2,
    });

    await desk.changes.write("agent:writer", { id: "kb/a", type: "Note", body: "A" });
    await desk.changes.write("agent:writer", { id: "kb/b", type: "Note", body: "B" });
    await desk.changes.write("agent:writer", { id: "kb/c", type: "Note", body: "C" });

    const s = await sleepSvc.begin("agent:night");
    expect(s.limits.max_ops).toBe(2);

    // 1 invalid (doesn't consume budget) + 1 valid -> 1 staged, 1 left
    const r1 = await sleepSvc.apply("agent:night", {
      sleep_id: s.sleep_id,
      ops: [
        { op: "salience", id: "kb/missing", value: 0.8 },
        { op: "salience", id: "kb/a", value: 0.8 },
      ],
    });
    expect(r1).toEqual({
      staged: 1,
      rejected: [{ index: 0, code: "NOT_FOUND", message: expect.any(String) }],
      ops_left: 1,
    });

    // 2 valid ops when only 1 slot left -> first stages, second gets OP_LIMIT
    const r2 = await sleepSvc.apply("agent:night", {
      sleep_id: s.sleep_id,
      ops: [
        { op: "salience", id: "kb/b", value: 0.7 },
        { op: "salience", id: "kb/c", value: 0.6 },
      ],
    });
    expect(r2).toEqual({
      staged: 1,
      rejected: [{ index: 1, code: "OP_LIMIT", message: expect.any(String) }],
      ops_left: 0,
    });
  });

  it("reports per-op staging validation errors and skips commit-time VERSION_CONFLICT while committing the rest", async () => {
    const { desk } = await openTestDesk();

    await desk.changes.write("agent:writer", { id: "kb/one", type: "Note", body: "One v1" });
    await desk.changes.write("agent:writer", { id: "kb/two", type: "Note", body: "Two v1" });

    const s = await desk.sleep.begin("agent:night");

    // Per-op staging validation: NOT_FOUND, INVALID_INPUT, VERSION_CONFLICT + 2 valid ops
    const staged = await desk.sleep.apply("agent:night", {
      sleep_id: s.sleep_id,
      ops: [
        { op: "archive", id: "kb/does-not-exist", why: "missing" },
        { op: "link", src: "kb/one", dst: "kb/two", weight: 0.8 }, // link doesn't exist -> NOT_FOUND
        { op: "salience", id: "kb/one", value: 1.5 }, // out of range -> INVALID_INPUT
        { op: "rewrite", id: "kb/one", expected_version: 99, body: "stale", why: "bad version" }, // VERSION_CONFLICT
        {
          op: "rewrite",
          id: "kb/one",
          expected_version: 1,
          body: "One from sleep",
          why: "sleep edit 1",
        },
        {
          op: "rewrite",
          id: "kb/two",
          expected_version: 1,
          body: "Two from sleep",
          why: "sleep edit 2",
        },
      ],
    });
    expect(staged.staged).toBe(2);
    expect(staged.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "NOT_FOUND"],
      [1, "NOT_FOUND"],
      [2, "INVALID_INPUT"],
      [3, "VERSION_CONFLICT"],
    ]);

    // External concurrent edit bumps kb/one to version 2 before sleep_end
    await desk.changes.write("agent:other", {
      id: "kb/one",
      type: "Note",
      body: "One from concurrent agent",
      expected_version: 1,
    });

    // sleep_end skips op 0 (kb/one) as conflict, commits op 1 (kb/two) + journal in one change
    const ended = await desk.sleep.end("agent:night", {
      sleep_id: s.sleep_id,
      commit: true,
      summary: "Partial commit test",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(1);
    expect(ended.conflicts).toEqual([{ op_index: 0, id: "kb/one" }]);

    const after = await desk.changes.read({
      ids: ["kb/one", "kb/two", ended.report_id as string],
    });
    const map = new Map(after.concepts.map((c) => [c.id, c]));
    expect(map.get("kb/one")?.body).toBe("One from concurrent agent");
    expect(map.get("kb/two")?.body).toBe("Two from sleep");
    expect(map.get(ended.report_id as string)?.body).toContain("## Conflicts skipped");
    expect(map.get(ended.report_id as string)?.body).toContain("kb/one");
  });

  it("still commits the dream journal when all staged ops conflict and suffixes same-day reports (-2, -3)", async () => {
    const { desk } = await openTestDesk("2026-12-16T09:00:00.000Z");

    await desk.changes.write("agent:writer", { id: "kb/x", type: "Note", body: "v1" });

    // Sleep 1: all ops conflict -> still commits sleep/2026-12-16
    const s1 = await desk.sleep.begin("agent:night");
    await desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [{ op: "rewrite", id: "kb/x", expected_version: 1, body: "sleep", why: "test" }],
    });
    await desk.changes.write("agent:other", {
      id: "kb/x",
      type: "Note",
      body: "v2",
      expected_version: 1,
    });
    const e1 = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "All conflicted",
    });
    expect(e1).toMatchObject({
      state: "committed",
      report_id: "sleep/2026-12-16",
      applied: 0,
      conflicts: [{ op_index: 0, id: "kb/x" }],
    });

    // Sleep 2 on same day -> sleep/2026-12-16-2
    await desk.changes.write("agent:writer", { id: "kb/y", type: "Note", body: "y" });
    const s2 = await desk.sleep.begin("agent:night");
    const e2 = await desk.sleep.end("agent:night", {
      sleep_id: s2.sleep_id,
      commit: true,
      summary: "Second run",
    });
    expect(e2.report_id).toBe("sleep/2026-12-16-2");

    // Sleep 3 on same day -> sleep/2026-12-16-3
    await desk.changes.write("agent:writer", { id: "kb/z", type: "Note", body: "z" });
    const s3 = await desk.sleep.begin("agent:night");
    const e3 = await desk.sleep.end("agent:night", {
      sleep_id: s3.sleep_id,
      commit: true,
      summary: "Third run",
    });
    expect(e3.report_id).toBe("sleep/2026-12-16-3");
  });

  it("handles abort (commit=false), lease expiry (SLEEP_NOT_RUNNING + sleep.aborted), ownership, and role checks", async () => {
    const { desk, storage, clock } = await openTestDesk("2026-12-16T09:00:00.000Z");

    await desk.changes.write("agent:writer", { id: "kb/a", type: "Note", body: "Original" });
    await storage.run("UPDATE concept_stats SET reads_since_sleep = 3 WHERE concept_id = 'kb/a'");

    const s1 = await desk.sleep.begin("agent:night", { lease_seconds: 600 });

    // Ownership & role checks on apply and end
    await expect(
      desk.sleep.apply("agent:regular", { sleep_id: s1.sleep_id, ops: [] }),
    ).rejects.toMatchObject({ code: "NOT_SLEEPER" } satisfies Partial<LoredeskError>);
    await expect(
      desk.sleep.apply("agent:night-2", { sleep_id: s1.sleep_id, ops: [] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);
    await expect(
      desk.sleep.apply("agent:night", { sleep_id: 9999, ops: [] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" } satisfies Partial<LoredeskError>);

    // Stage an op, then abort with commit=false
    await desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [{ op: "archive", id: "kb/a", why: "would archive" }],
    });
    const changesBeforeAbort = (await desk.changes.listChanges({ limit: 50 })).length;
    const aborted = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: false,
      summary: "Dry run only",
    });
    expect(aborted).toEqual({ state: "aborted", applied: 0, conflicts: [] });

    // Nothing changed in concepts, changes, or reads_since_sleep
    expect((await desk.changes.listChanges({ limit: 50 })).length).toBe(changesBeforeAbort);
    expect((await desk.changes.read({ ids: ["kb/a"] })).concepts[0]?.status).toBe("published");
    expect(
      (
        await storage.get<{ reads_since_sleep: number }>(
          "SELECT reads_since_sleep FROM concept_stats WHERE concept_id = 'kb/a'",
        )
      )?.reads_since_sleep,
    ).toBe(3);

    const abortEvents = await desk.changes.listEvents({ kind: "sleep.aborted", limit: 10 });
    expect(
      abortEvents.some((e) => e.payload.sleep_id === s1.sleep_id && e.payload.reason === "aborted"),
    ).toBe(true);

    // Calling apply/end on an already-aborted sleep -> SLEEP_NOT_RUNNING
    await expect(
      desk.sleep.apply("agent:night", { sleep_id: s1.sleep_id, ops: [] }),
    ).rejects.toMatchObject({ code: "SLEEP_NOT_RUNNING" } satisfies Partial<LoredeskError>);
    await expect(
      desk.sleep.end("agent:night", { sleep_id: s1.sleep_id, commit: true, summary: "late" }),
    ).rejects.toMatchObject({ code: "SLEEP_NOT_RUNNING" } satisfies Partial<LoredeskError>);

    // Lease expiry on apply -> marks aborted, emits sleep.aborted, fails SLEEP_NOT_RUNNING
    const s2 = await desk.sleep.begin("agent:night", { lease_seconds: 120 });
    clock.advance(120_000);
    await expect(
      desk.sleep.apply("agent:night", { sleep_id: s2.sleep_id, ops: [] }),
    ).rejects.toMatchObject({ code: "SLEEP_NOT_RUNNING" } satisfies Partial<LoredeskError>);
    const s2Row = await storage.get<{ state: string; ended_at: string | null }>(
      "SELECT state, ended_at FROM sleeps WHERE id = ?",
      [s2.sleep_id],
    );
    expect(s2Row).toEqual({ state: "aborted", ended_at: clock.now() });
    const expiryEvents = await desk.changes.listEvents({ kind: "sleep.aborted", limit: 10 });
    expect(
      expiryEvents.some(
        (e) => e.payload.sleep_id === s2.sleep_id && e.payload.reason === "lease_expired",
      ),
    ).toBe(true);

    // Lease expiry on end -> marks aborted, emits sleep.aborted, fails SLEEP_NOT_RUNNING
    const s3 = await desk.sleep.begin("agent:night", { lease_seconds: 120 });
    clock.advance(120_000);
    await expect(
      desk.sleep.end("agent:night", { sleep_id: s3.sleep_id, commit: true, summary: "too late" }),
    ).rejects.toMatchObject({ code: "SLEEP_NOT_RUNNING" } satisfies Partial<LoredeskError>);
    const s3Row = await storage.get<{ state: string }>("SELECT state FROM sleeps WHERE id = ?", [
      s3.sleep_id,
    ]);
    expect(s3Row?.state).toBe("aborted");
  });

  it("rewrites relative, root-relative, titled, angle-bracket, and reference Markdown links without touching code", () => {
    const input = [
      'Inline [A](./old.md), titled [B](old.md "title"), root [C](/company/old.md#top), angle [D](<./old.md>), bare [E](old).',
      "Ref [F][r1] and inline code `[G](./old.md)`.",
      "",
      "```markdown",
      "[H](./old.md)",
      "```",
      "",
      '[r1]: ./old.md "ref title"',
    ].join("\n");

    const out = rewriteMarkdownLinks(input, "company/doc", "company/old", "other/new");
    expect(out).toContain("[A](../other/new.md)");
    expect(out).toContain('[B](../other/new.md "title")');
    expect(out).toContain("[C](/other/new.md#top)");
    expect(out).toContain("[D](<../other/new.md>)");
    expect(out).toContain("[E](../other/new)");
    expect(out).toContain("`[G](./old.md)`");
    expect(out).toContain("[H](./old.md)");
    expect(out).toContain('[r1]: ../other/new.md "ref title"');
  });

  it("rewires wikilinks ([[slug]] and [[slug|label]]) on merge without touching code blocks, inline code, or drafts", async () => {
    const wikiInput = [
      "Plain [[company/old]] and labeled [[company/old|Old Policy]] and fragment [[company/old#caps|Caps]].",
      "Relative [[./old.md|Rel]] and sibling [[old|Sibling]].",
      "Inline code `[[company/old]] [[company/old|Label]]` stays intact.",
      "Escaped \\[[company/old]] stays intact.",
      "",
      "```markdown",
      "[[company/old]]",
      "[[company/old|Fenced]]",
      "```",
      "",
      "    [[company/old|Indented]]",
    ].join("\n");

    const rewritten = rewriteMarkdownLinks(wikiInput, "company/doc", "company/old", "other/new");
    expect(rewritten).toContain(
      "Plain [[other/new]] and labeled [[other/new|Old Policy]] and fragment [[other/new#caps|Caps]].",
    );
    expect(rewritten).toContain(
      "Relative [[../other/new.md|Rel]] and sibling [[other/new|Sibling]].",
    );
    expect(rewritten).toContain("`[[company/old]] [[company/old|Label]]`");
    expect(rewritten).toContain("\\[[company/old]]");
    expect(rewritten).toContain("```markdown\n[[company/old]]\n[[company/old|Fenced]]\n```");
    expect(rewritten).toContain("    [[company/old|Indented]]");

    // End-to-end merge rewires a concept that references `from` ONLY via wikilinks (not Markdown links)
    const { desk } = await openTestDesk();
    await desk.changes.write("agent:writer", {
      id: "a",
      type: "Note",
      title: "Concept A",
      body: "Old body.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "b",
      type: "Note",
      title: "Concept B",
      body: "Target body.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/wiki-ref",
      type: "Note",
      title: "Wiki Ref",
      body: "See [[a]] and [[a|Label X]], but keep `[[a]]` and:\n\n```\n[[a|code]]\n```\n",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "drafts/wiki-draft",
      type: "Note",
      title: "Draft Wiki",
      body: "Draft referencing [[a]] and [A](../a.md).",
      status: "draft",
    });

    const sleep = await desk.sleep.begin("agent:night");
    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [{ op: "merge", from: "a", into: "b", body: "Merged A+B.", why: "dedup" }],
    });
    expect(applied.staged).toBe(1);
    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Merged a into b",
    });
    expect(ended.state).toBe("committed");

    const refRead = await desk.changes.read({ ids: ["notes/wiki-ref", "drafts/wiki-draft"] });
    const wikiRef = refRead.concepts.find((c) => c.id === "notes/wiki-ref");
    const wikiDraft = refRead.concepts.find((c) => c.id === "drafts/wiki-draft");
    expect(wikiRef?.body).toBe(
      "See [[b]] and [[b|Label X]], but keep `[[a]]` and:\n\n```\n[[a|code]]\n```\n",
    );
    // Draft stays completely untouched during sleep merge
    expect(wikiDraft?.version).toBe(1);
    expect(wikiDraft?.body).toBe("Draft referencing [[a]] and [A](../a.md).");
  });

  it("uses content author across reverts so sleep+human-revert never locks agent content and reverts preserve human protection", async () => {
    const { desk, storage, clock } = await openTestDesk();

    // (a) Agent-authored concept: repeat sleep rewrite + human revert 3 times.
    await desk.changes.write("agent:writer", {
      id: "kb/agent-note",
      type: "Note",
      title: "Agent Note",
      body: "Original agent body.",
      status: "published",
    });

    for (let cycle = 1; cycle <= 3; cycle++) {
      clock.advance(60_000);
      const before = (await desk.changes.read({ ids: ["kb/agent-note"] })).concepts[0];
      expect(before?.status).toBe("published");
      expect(before?.body).toBe("Original agent body.");
      if (!before) throw new Error("expected kb/agent-note");

      const sleep = await desk.sleep.begin("agent:night");
      const applied = await desk.sleep.apply("agent:night", {
        sleep_id: sleep.sleep_id,
        ops: [
          {
            op: "rewrite",
            id: "kb/agent-note",
            expected_version: before.version,
            body: `Sleep rewrite cycle ${cycle}.`,
            why: `cycle ${cycle}`,
          },
        ],
      });
      expect(applied.staged).toBe(1);
      expect(applied.rejected).toEqual([]);
      // Must NOT be treated as human-protected / drafted
      expect(applied.drafted).toBeUndefined();

      const committed = await desk.sleep.end("agent:night", {
        sleep_id: sleep.sleep_id,
        commit: true,
        summary: `Cycle ${cycle} sleep`,
      });
      expect(committed.state).toBe("committed");
      expect(committed.change_id).toBeDefined();
      if (!committed.change_id) throw new Error("expected change_id");

      const afterSleep = (await desk.changes.read({ ids: ["kb/agent-note"] })).concepts[0];
      expect(afterSleep?.status).toBe("published");
      expect(afterSleep?.body).toBe(`Sleep rewrite cycle ${cycle}.`);

      // Human reverts the sleep change -> audit actor is human:patryk, content author stays agent:writer
      const reverted = await desk.changes.revert("human:patryk", committed.change_id);
      expect(reverted.change).toBeDefined();

      const history = await desk.changes.history("kb/agent-note");
      expect(history[0]?.actor).toBe("human:patryk");
      expect(history[0]?.kind).toBe("revert");
      const afterRevert = (await desk.changes.read({ ids: ["kb/agent-note"] })).concepts[0];
      expect(afterRevert?.author).toBe("human:patryk");
      if (!afterRevert) throw new Error("expected kb/agent-note after revert");
      const revRow = await storage.get<{ content_author: string | null }>(
        "SELECT content_author FROM concept_revisions WHERE concept_id = ? AND version = ?",
        ["kb/agent-note", afterRevert.version],
      );
      expect(revRow?.content_author).toBe("agent:writer");
    }

    // (b) Human-authored concept: sleep produces a draft revision; after an agent or human revert
    //     it is STILL treated as human content (drafted on rewrite, HUMAN_PROTECTED on archive).
    await desk.changes.write("human:patryk", {
      id: "kb/human-note",
      type: "Policy",
      title: "Human Policy",
      body: "Written by human.",
      status: "published",
    });

    const sleepH1 = await desk.sleep.begin("agent:night");
    const applyH1 = await desk.sleep.apply("agent:night", {
      sleep_id: sleepH1.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "kb/human-note",
          expected_version: 1,
          body: "Sleeper proposed edit.",
          why: "clarify",
        },
        { op: "archive", id: "kb/human-note", why: "try archive" },
      ],
    });
    expect(applyH1.drafted).toEqual([0]);
    expect(applyH1.rejected).toEqual([
      expect.objectContaining({ index: 1, code: "HUMAN_PROTECTED" }),
    ]);
    const commitH1 = await desk.sleep.end("agent:night", {
      sleep_id: sleepH1.sleep_id,
      commit: true,
      summary: "Human doc sleep",
    });
    if (!commitH1.change_id) throw new Error("expected commitH1 change_id");

    // Agent reverts the sleep change -> restored content is STILL human-authored!
    await desk.changes.revert("agent:writer", commitH1.change_id);
    const afterAgentRevert = (await desk.changes.read({ ids: ["kb/human-note"] })).concepts[0];
    expect(afterAgentRevert?.author).toBe("agent:writer");
    expect(afterAgentRevert?.status).toBe("published");
    if (!afterAgentRevert) throw new Error("expected kb/human-note after agent revert");

    const sleepH2 = await desk.sleep.begin("agent:night");
    const applyH2 = await desk.sleep.apply("agent:night", {
      sleep_id: sleepH2.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "kb/human-note",
          expected_version: afterAgentRevert.version,
          body: "Another sleeper proposal.",
          why: "clarify again",
        },
        { op: "archive", id: "kb/human-note", why: "still forbidden" },
      ],
    });
    expect(applyH2.drafted).toEqual([0]);
    expect(applyH2.rejected).toEqual([
      expect.objectContaining({ index: 1, code: "HUMAN_PROTECTED" }),
    ]);
    const commitH2 = await desk.sleep.end("agent:night", {
      sleep_id: sleepH2.sleep_id,
      commit: true,
      summary: "Second human doc sleep",
    });

    // Human reverts by id@version -> still treated as human content
    await desk.changes.revert("human:patryk", `kb/human-note@${afterAgentRevert.version}`);
    const afterHumanRevert = (await desk.changes.read({ ids: ["kb/human-note"] })).concepts[0];
    expect(afterHumanRevert?.status).toBe("published");
    expect(commitH2.state).toBe("committed");

    const sleepH3 = await desk.sleep.begin("agent:night");
    const applyH3 = await desk.sleep.apply("agent:night", {
      sleep_id: sleepH3.sleep_id,
      ops: [{ op: "archive", id: "kb/human-note", why: "still protected after human revert" }],
    });
    expect(applyH3.rejected).toEqual([
      expect.objectContaining({ index: 0, code: "HUMAN_PROTECTED" }),
    ]);
    await desk.sleep.end("agent:night", {
      sleep_id: sleepH3.sleep_id,
      commit: false,
      summary: "abort",
    });
  });

  it("rolls back all changes cleanly if sleep_end commit fails midway and keeps the sleep running for retry or abort", async () => {
    const { desk, storage, clock } = await openTestDesk();

    await desk.changes.write("agent:writer", {
      id: "kb/alpha",
      type: "Note",
      title: "Alpha",
      body: "Alpha links to [Beta](./beta.md).",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/beta",
      type: "Note",
      title: "Beta",
      body: "Beta body.",
      status: "published",
    });
    await desk.changes.read({ ids: ["kb/alpha", "kb/beta"] });
    await desk.flushReadStats();

    let shouldFail = true;
    const flakySleep = new SleepService({
      storage,
      clock,
      changes: desk.changes,
      flushReadStats: () => desk.flushReadStats(),
      onOpApplied: (index) => {
        // Inject failure midway after op 0 (rewrite) and op 1 (link) have written inside the tx
        if (shouldFail && index === 1) {
          throw new Error("Simulated mid-commit disk fault");
        }
      },
    });

    const sleep = await flakySleep.begin("agent:night");
    const staged = await flakySleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "kb/alpha",
          expected_version: 1,
          body: "Rewritten alpha links to [Beta](./beta.md).",
          why: "polish alpha",
        },
        { op: "link", src: "kb/alpha", dst: "kb/beta", weight: 0.9, kind: "depends_on" },
        { op: "salience", id: "kb/beta", value: 0.85 },
        { op: "describe_section", path: "kb", description: "Knowledge base" },
      ],
    });
    expect(staged.staged).toBe(4);

    const beforeChanges = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM changes");
    const beforeRevs = await storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM concept_revisions",
    );
    const beforeMeta = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM change_meta");
    const beforeEvents = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM events");

    await expect(
      flakySleep.end("agent:night", {
        sleep_id: sleep.sleep_id,
        commit: true,
        summary: "Mid-commit failure test",
      }),
    ).rejects.toThrow("Simulated mid-commit disk fault");

    // Everything inside the transaction must be rolled back:
    expect(await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM changes")).toEqual(
      beforeChanges,
    );
    expect(await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM concept_revisions")).toEqual(
      beforeRevs,
    );
    expect(await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM change_meta")).toEqual(
      beforeMeta,
    );
    expect(await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM events")).toEqual(
      beforeEvents,
    );
    // No dream journal created
    expect(await storage.get("SELECT id FROM concepts WHERE id LIKE 'sleep/%'")).toBeUndefined();
    // Concept, link, salience, section, and reads_since_sleep are all unchanged
    expect((await desk.changes.read({ ids: ["kb/alpha"] })).concepts[0]?.version).toBe(1);
    expect(
      await storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = 'kb/alpha' AND dst = 'kb/beta'",
      ),
    ).toEqual({ weight: 0.5, kind: null });
    expect(
      await storage.get<{ reads_since_sleep: number; salience: number }>(
        "SELECT reads_since_sleep, salience FROM concept_stats WHERE concept_id = 'kb/beta'",
      ),
    ).toEqual({ reads_since_sleep: 1, salience: 0.5 });
    expect(await storage.get("SELECT * FROM sections WHERE path = 'kb'")).toBeUndefined();
    // No sleep.committed event
    expect(await desk.changes.listEvents({ kind: "sleep.committed" })).toEqual([]);
    // Sleep row stays cleanly 'running' with staged ops intact
    const sleepRow = await storage.get<{
      state: string;
      change_id: number | null;
      report_id: string | null;
      ended_at: string | null;
    }>("SELECT state, change_id, report_id, ended_at FROM sleeps WHERE id = ?", [sleep.sleep_id]);
    expect(sleepRow).toEqual({
      state: "running",
      change_id: null,
      report_id: null,
      ended_at: null,
    });

    // 1. Retry now succeeds cleanly once the transient fault is resolved
    shouldFail = false;
    const retried = await flakySleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Retried commit succeeds",
    });
    expect(retried.state).toBe("committed");
    expect(retried.applied).toBe(4);
    expect(retried.report_id).toBe("sleep/2026-12-16");

    // 2. Also verify abort works cleanly after a mid-commit failure
    await desk.changes.write("agent:writer", {
      id: "kb/gamma",
      type: "Note",
      title: "Gamma",
      body: "Gamma links to [Beta](./beta.md).",
      status: "published",
    });
    shouldFail = true;
    const sleep2 = await flakySleep.begin("agent:night");
    await flakySleep.apply("agent:night", {
      sleep_id: sleep2.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "kb/gamma",
          expected_version: 1,
          body: "Gamma v2 [Beta](./beta.md).",
          why: "edit",
        },
        { op: "salience", id: "kb/gamma", value: 0.7 },
      ],
    });
    await expect(
      flakySleep.end("agent:night", {
        sleep_id: sleep2.sleep_id,
        commit: true,
        summary: "Second failure",
      }),
    ).rejects.toThrow("Simulated mid-commit disk fault");

    const aborted = await flakySleep.end("agent:night", {
      sleep_id: sleep2.sleep_id,
      commit: false,
      summary: "Aborting after failure",
    });
    expect(aborted).toEqual({ state: "aborted", applied: 0, conflicts: [] });
  });
});

describe("scratchpad promotion (--sleep-reads-scratch)", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  async function openScratchDesk(
    options: {
      startIso?: string;
      readsScratch?: boolean;
      maxOps?: number;
      protect?: "human" | "none";
    } = {},
  ) {
    const clock = createFakeClock(options.startIso ?? "2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const sleepConfig: { readsScratch?: boolean; maxOps?: number; protect?: "human" | "none" } = {};
    if (options.readsScratch !== undefined) sleepConfig.readsScratch = options.readsScratch;
    if (options.maxOps !== undefined) sleepConfig.maxOps = options.maxOps;
    if (options.protect !== undefined) sleepConfig.protect = options.protect;
    const desk = createDesk({
      storage,
      clock,
      sleep: sleepConfig,
    });
    desks.push(desk);
    await desk.actors.grantRole("agent:night", "sleeper");
    return { desk, storage, clock };
  }

  it("enforces privacy by default: never queries scratch, omits scratch_candidates, keeps NOTHING_TO_DO, and rejects promote with SCRATCH_NOT_ENABLED", async () => {
    const { desk, storage, clock } = await openScratchDesk({ readsScratch: false });

    // Agent writes private scratch (no concepts written yet)
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "private-memo",
      value: "Secret working notes",
    });

    // Sleeper still cannot read another agent's scratch via the scratch tool
    await expect(
      desk.scratch.scratch("agent:night", { op: "get", key: "private-memo" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Spy on every SQL statement executed during sleep_begin and sleep_apply
    const executedSql: string[] = [];
    const wrapStorage = (inner: Storage): Storage => ({
      dialect: inner.dialect,
      run: (sql, params) => {
        executedSql.push(sql);
        return inner.run(sql, params);
      },
      all: <T>(sql: string, params?: readonly (string | number | null | Uint8Array)[]) => {
        executedSql.push(sql);
        return inner.all<T>(sql, params);
      },
      get: <T>(sql: string, params?: readonly (string | number | null | Uint8Array)[]) => {
        executedSql.push(sql);
        return inner.get<T>(sql, params);
      },
      exec: (sql) => {
        executedSql.push(sql);
        return inner.exec(sql);
      },
      transaction: <T>(fn: (tx: Storage) => Promise<T>) =>
        inner.transaction((tx) => fn(wrapStorage(tx))),
      close: () => inner.close(),
    });
    const spyingSleep = new SleepService({
      storage: wrapStorage(storage),
      clock,
      readsScratch: false,
    });

    // Without the flag, pending scratch alone still returns NOTHING_TO_DO without touching scratch
    await expect(spyingSleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    });
    expect(executedSql.some((sql) => /\bscratch\b|\bscratch_promotions\b/i.test(sql))).toBe(false);

    // Add a regular concept so sleep_begin succeeds
    await desk.changes.write("agent:worker", {
      id: "kb/normal",
      type: "Note",
      body: "Normal concept.",
    });

    executedSql.length = 0;
    const begun = await spyingSleep.begin("agent:night");
    expect(begun.reads_scratch).toBe(false);
    expect("scratch_candidates" in begun.packet).toBe(false);
    expect(begun.packet.scratch_candidates).toBeUndefined();
    expect(executedSql.some((sql) => /\bscratch\b|\bscratch_promotions\b/i.test(sql))).toBe(false);

    // Staging promote returns SCRATCH_NOT_ENABLED without reading scratch or consuming ops_left
    const forgedRef = encodeScratchRef({
      actor: "agent:worker",
      scope: "agent",
      task_id: "",
      key: "private-memo",
      value_hash: hashScratchValue(JSON.stringify("Secret working notes")),
    });
    executedSql.length = 0;
    const applied = await spyingSleep.apply("agent:night", {
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: forgedRef,
          id: "kb/promoted",
          why: "attempt without flag",
        },
      ],
    });
    expect(applied.staged).toBe(0);
    expect(applied.ops_left).toBe(DEFAULT_SLEEP_MAX_OPS);
    expect(applied.rejected).toEqual([
      {
        index: 0,
        code: "SCRATCH_NOT_ENABLED",
        message: expect.stringMatching(/disabled|--sleep-reads-scratch/i),
      },
    ]);
    expect(executedSql.some((sql) => /\bscratch\b|\bscratch_promotions\b/i.test(sql))).toBe(false);
  });

  it("includes only non-expired agent/task scratch (never human:*), orders deterministically, truncates values, respects limits, and counts as work for NOTHING_TO_DO", async () => {
    const { desk, clock } = await openScratchDesk({ readsScratch: true });

    // Only human scratch exists -> still NOTHING_TO_DO
    await desk.scratch.scratch("human:patryk", {
      op: "set",
      key: "personal-secret",
      value: "Human private note",
    });
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    });

    // Expired agent scratch -> still NOTHING_TO_DO
    await desk.scratch.scratch("agent:worker-a", {
      op: "set",
      key: "short-lived",
      value: "Will expire",
      ttl: "1h",
    });
    clock.advance(2 * 60 * 60 * 1000); // +2h -> expired
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    });

    // Create a task so we can test task-scoped scratch too
    const task = await desk.tasks.taskCreate("agent:worker-a", {
      title: "Investigate retry loop",
      body: "Check backoff behaviour.",
    });

    // Commit a sleep so there are zero non-sleep changes after it
    const warmup = await desk.sleep.begin("agent:night");
    await desk.sleep.end("agent:night", {
      sleep_id: warmup.sleep_id,
      commit: true,
      summary: "Warmup sleep",
    });

    // Now add only scratch entries (zero new concept changes!)
    // At T1: agent:worker-b agent scope + agent:worker-a agent scope (same updated_at -> tie-break by actor)
    const longValue = "x".repeat(SCRATCH_CANDIDATE_MAX_VALUE_CHARS + 250);
    await desk.scratch.scratch("agent:worker-b", {
      op: "set",
      key: "z-note",
      value: longValue,
    });
    await desk.scratch.scratch("agent:worker-a", {
      op: "set",
      key: "a-note",
      value: { retries: 3, backoff: "2s" },
    });
    // Also human scratch at newer time (must never appear)
    clock.advance(60_000);
    await desk.scratch.scratch("human:patryk", {
      op: "set",
      key: "human-fresh",
      value: "Must never appear in packet",
    });
    // Newer task-scoped scratch for agent:worker-a
    await desk.scratch.scratch("agent:worker-a", {
      op: "set",
      task: task.id,
      key: "task-finding",
      value: "Root cause: missing jitter.",
    });

    // With readsScratch=true, pending scratch alone counts as work!
    const s1 = await desk.sleep.begin("agent:night");
    const candidates = s1.packet.scratch_candidates;
    expect(candidates).toBeDefined();
    expect(candidates).toHaveLength(3);

    // Order: updated_at DESC, then actor, scope, task_id, key
    expect(candidates?.[0]).toMatchObject({
      actor: "agent:worker-a",
      scope: "task",
      task_id: task.id,
      key: "task-finding",
      value: "Root cause: missing jitter.",
      value_chars: "Root cause: missing jitter.".length,
    });
    expect(candidates?.[1]).toMatchObject({
      actor: "agent:worker-a",
      scope: "agent",
      key: "a-note",
      value: JSON.stringify({ retries: 3, backoff: "2s" }, null, 2),
    });
    expect("task_id" in (candidates?.[1] ?? {})).toBe(false);
    expect(candidates?.[2]).toMatchObject({
      actor: "agent:worker-b",
      scope: "agent",
      key: "z-note",
      value: "x".repeat(SCRATCH_CANDIDATE_MAX_VALUE_CHARS),
      value_chars: SCRATCH_CANDIDATE_MAX_VALUE_CHARS + 250,
    });
    expect(candidates?.some((c) => c.actor.startsWith("human:"))).toBe(false);

    // Abort and verify determinism + max_candidates & SCRATCH_CANDIDATE_LIMIT capping
    await desk.sleep.end("agent:night", { sleep_id: s1.sleep_id, commit: false, summary: "abort" });
    const s2 = await desk.sleep.begin("agent:night", { max_candidates: 2 });
    expect(s2.packet.scratch_candidates).toEqual(candidates?.slice(0, 2));
    await desk.sleep.end("agent:night", { sleep_id: s2.sleep_id, commit: false, summary: "abort" });

    // Create > SCRATCH_CANDIDATE_LIMIT entries and verify SCRATCH_CANDIDATE_LIMIT caps even with max_candidates=200
    for (let i = 0; i < SCRATCH_CANDIDATE_LIMIT + 5; i++) {
      await desk.scratch.scratch("agent:bulk", {
        op: "set",
        key: `bulk-${String(i).padStart(2, "0")}`,
        value: `Bulk note ${i}`,
      });
    }
    const s3 = await desk.sleep.begin("agent:night", { max_candidates: 200 });
    expect(s3.packet.scratch_candidates).toHaveLength(SCRATCH_CANDIDATE_LIMIT);
    await desk.sleep.end("agent:night", { sleep_id: s3.sleep_id, commit: false, summary: "abort" });
  });

  it("promotes scratch into a draft concept attributed to sleeper with scratch owner content_author, keeps scratch intact, blocks re-proposal via marker, and restores candidate on single revert", async () => {
    const { desk, storage } = await openScratchDesk({ readsScratch: true });

    const longBody = `Full untruncated scratch content: ${"A".repeat(SCRATCH_CANDIDATE_MAX_VALUE_CHARS + 100)}`;
    await desk.scratch.scratch("agent:researcher", {
      op: "set",
      key: "backoff-rule",
      value: longBody,
    });
    const task = await desk.tasks.taskCreate("agent:researcher", {
      title: "Fix flaky webhook",
      body: "Debug timeout.",
    });
    await desk.scratch.scratch("agent:researcher", {
      op: "set",
      task: task.id,
      key: "timeout-note",
      value: "Use 5s connect timeout.",
    });

    const sleep1 = await desk.sleep.begin("agent:night");
    expect(sleep1.reads_scratch).toBe(true);
    const cands = sleep1.packet.scratch_candidates ?? [];
    expect(cands).toHaveLength(2);
    const agentCand = cands.find((c) => c.key === "backoff-rule");
    const taskCand = cands.find((c) => c.key === "timeout-note");
    if (!agentCand || !taskCand) throw new Error("Expected agent and task scratch candidates");

    // Verify reads_scratch=1 is recorded on the sleeps row and fixed for the sleep's duration
    const sleepRow = await storage.get<{ reads_scratch: number }>(
      "SELECT reads_scratch FROM sleeps WHERE id = ?",
      [sleep1.sleep_id],
    );
    expect(sleepRow).toEqual({ reads_scratch: 1 });

    // Even a SleepService instance configured with readsScratch=false honours the running sleep's reads_scratch=1
    const toggledSleep = new SleepService({
      storage,
      clock: desk.clock,
      changes: desk.changes,
      readsScratch: false,
    });

    const applied = await toggledSleep.apply("agent:night", {
      sleep_id: sleep1.sleep_id,
      ops: [
        // 0: default body (full untruncated scratch value)
        {
          op: "promote",
          scratch_ref: agentCand.ref,
          id: "guides/backoff-rule",
          title: "Backoff Rule",
          type: "Guide",
          tags: ["reliability"],
          why: "Durable team convention from agent notes",
        },
        // 1: edited body from task scratch
        {
          op: "promote",
          scratch_ref: taskCand.ref,
          id: "guides/webhook-timeouts",
          title: "Webhook Timeouts",
          body: "Always configure a 5-second connect timeout for outbound webhooks.",
          why: "Distilled from task investigation",
        },
      ],
    });
    expect(applied.staged).toBe(2);
    expect(applied.rejected).toEqual([]);
    expect(applied.drafted).toBeUndefined();
    expect(applied.ops_left).toBe(DEFAULT_SLEEP_MAX_OPS - 2);

    // Nothing written to concepts yet
    expect((await desk.changes.read({ ids: ["guides/backoff-rule"] })).missing).toEqual([
      "guides/backoff-rule",
    ]);

    const committed = await toggledSleep.end("agent:night", {
      sleep_id: sleep1.sleep_id,
      commit: true,
      summary: "Promoted two agent scratch notes into drafts.",
    });
    expect(committed.state).toBe("committed");
    expect(committed.applied).toBe(2);
    expect(committed.conflicts).toEqual([]);
    if (!committed.change_id || !committed.report_id) {
      throw new Error("Expected committed change_id and report_id");
    }
    expect(committed.report_id).toBe("sleep/2026-12-16");

    // Promoted concepts exist as drafts, versioned (v1), attributed to sleeper as change actor,
    // with concept_revisions.content_author = scratch owner ("agent:researcher"), which read returns as author.
    const readBack = await desk.changes.read({
      ids: ["guides/backoff-rule", "guides/webhook-timeouts", committed.report_id],
    });
    const backoff = readBack.concepts.find((c) => c.id === "guides/backoff-rule");
    const webhook = readBack.concepts.find((c) => c.id === "guides/webhook-timeouts");
    const journal = readBack.concepts.find((c) => c.id === committed.report_id);

    expect(backoff).toMatchObject({
      id: "guides/backoff-rule",
      type: "Guide",
      title: "Backoff Rule",
      tags: ["reliability"],
      status: "draft",
      author: "agent:researcher",
      version: 1,
      body: longBody, // full untruncated scratch value
    });
    expect(webhook).toMatchObject({
      id: "guides/webhook-timeouts",
      type: "Concept",
      title: "Webhook Timeouts",
      status: "draft",
      author: "agent:researcher",
      version: 1,
      body: "Always configure a 5-second connect timeout for outbound webhooks.",
    });
    expect(await contentAuthorOf(storage, "guides/backoff-rule")).toBe("agent:researcher");
    expect(await contentAuthorOf(storage, "guides/webhook-timeouts")).toBe("agent:researcher");

    // Both promoted concepts and dream journal share the single kind='sleep' change
    const backoffHist = await desk.changes.history("guides/backoff-rule");
    expect(backoffHist[0]).toMatchObject({
      change: committed.change_id,
      actor: "agent:night",
      kind: "sleep",
    });

    // Dream journal lists promoted drafts (id + source actor/key) WITHOUT the full scratch value
    expect(journal?.body).toContain("## Promoted drafts");
    expect(journal?.body).toContain("guides/backoff-rule");
    expect(journal?.body).toContain("agent:researcher / backoff-rule");
    expect(journal?.body).toContain("guides/webhook-timeouts");
    expect(journal?.body).toContain(`agent:researcher (${task.id}) / timeout-note`);
    expect(journal?.body).not.toContain("A".repeat(100));

    // Scratch entries remain untouched and private to their owner
    const origScratch = await desk.scratch.scratch("agent:researcher", {
      op: "get",
      key: "backoff-rule",
    });
    expect(origScratch.value).toBe(longBody);

    // Promotion markers prevent re-proposing unchanged entries (so next sleep has NOTHING_TO_DO)
    await expect(desk.sleep.begin("agent:night")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    });

    // If a new concept change happens, promoted drafts are still read-only (DRAFT_PROTECTED) in later sleeps
    await desk.changes.write("agent:worker", {
      id: "kb/other",
      type: "Note",
      body: "Other note",
    });
    const sleep2 = await desk.sleep.begin("agent:night");
    expect(sleep2.packet.scratch_candidates).toEqual([]);
    const blocked = await desk.sleep.apply("agent:night", {
      sleep_id: sleep2.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "guides/backoff-rule",
          expected_version: 1,
          body: "Should fail",
          why: "try editing promoted draft",
        },
      ],
    });
    expect(blocked.rejected).toEqual([
      { index: 0, code: "DRAFT_PROTECTED", message: expect.any(String) },
    ]);
    await desk.sleep.end("agent:night", {
      sleep_id: sleep2.sleep_id,
      commit: false,
      summary: "abort",
    });

    // Updating the scratch value changes its hash -> candidate reappears!
    await desk.scratch.scratch("agent:researcher", {
      op: "set",
      key: "backoff-rule",
      value: "Updated backoff guidance v2",
    });
    const sleep3 = await desk.sleep.begin("agent:night");
    expect(sleep3.packet.scratch_candidates?.map((c) => c.key)).toEqual(["backoff-rule"]);
    expect(sleep3.packet.scratch_candidates?.[0]?.ref).not.toBe(agentCand.ref);
    await desk.sleep.end("agent:night", {
      sleep_id: sleep3.sleep_id,
      commit: false,
      summary: "abort",
    });

    // Single revert of the sleep change tombstones the promoted drafts & dream journal;
    // because the marker targets are no longer live, task-scoped candidate reappears too!
    const reverted = await desk.changes.revert("human:patryk", committed.change_id);
    expect(reverted.reverted.map((r) => r.id)).toEqual(
      expect.arrayContaining([
        "guides/backoff-rule",
        "guides/webhook-timeouts",
        "sleep/2026-12-16",
      ]),
    );
    expect(
      (await desk.changes.read({ ids: ["guides/backoff-rule", "guides/webhook-timeouts"] }))
        .missing,
    ).toEqual(["guides/backoff-rule", "guides/webhook-timeouts"]);

    const sleep4 = await desk.sleep.begin("agent:night");
    expect(sleep4.packet.scratch_candidates?.map((c) => c.key).sort()).toEqual([
      "backoff-rule",
      "timeout-note",
    ]);
    await desk.sleep.end("agent:night", {
      sleep_id: sleep4.sleep_id,
      commit: false,
      summary: "abort",
    });
  });

  it("rejects promote on existing live concepts (draft, published, archived), invalid refs/ids, OP_LIMIT, and skips commit-time conflicts", async () => {
    const { desk, clock } = await openScratchDesk({ readsScratch: true, maxOps: 3 });

    await desk.changes.write("agent:writer", {
      id: "kb/existing-published",
      type: "Note",
      body: "Published",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/existing-draft",
      type: "Note",
      body: "Draft",
      status: "draft",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/existing-archived",
      type: "Note",
      body: "Archived",
      status: "archived",
    });

    await desk.scratch.scratch("agent:worker", { op: "set", key: "k1", value: "Val 1" });
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k2", value: "Val 2" });
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k3", value: "Val 3" });
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k4", value: "Val 4" });
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k5", value: "Val 5" });
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "expiring",
      value: "Soon gone",
      ttl: "5m",
    });

    const sleep = await desk.sleep.begin("agent:night");
    const byKey = new Map((sleep.packet.scratch_candidates ?? []).map((c) => [c.key, c]));
    const ref1 = byKey.get("k1")?.ref;
    const ref2 = byKey.get("k2")?.ref;
    const ref3 = byKey.get("k3")?.ref;
    const ref4 = byKey.get("k4")?.ref;
    const ref5 = byKey.get("k5")?.ref;
    const refExp = byKey.get("expiring")?.ref;
    if (!ref1 || !ref2 || !ref3 || !ref4 || !ref5 || !refExp) {
      throw new Error("Expected scratch refs");
    }

    // Modify k3 BEFORE staging -> staging detects hash mismatch (VERSION_CONFLICT)
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k3", value: "Val 3 changed" });
    // Advance past expiring's 5m TTL -> staging detects NOT_FOUND
    clock.advance(6 * 60 * 1000);

    const forgedHumanRef = `scr_v1_${Buffer.from(
      JSON.stringify(["human:patryk", "agent", "", "k", hashScratchValue('"x"')]),
      "utf8",
    ).toString("base64url")}`;

    const badBatch = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        { op: "promote", scratch_ref: ref1, id: "kb/existing-published", why: "overwrite pub" },
        { op: "promote", scratch_ref: ref1, id: "kb/existing-draft", why: "overwrite draft" },
        { op: "promote", scratch_ref: ref1, id: "kb/existing-archived", why: "overwrite arch" },
        { op: "promote", scratch_ref: ref1, id: "INVALID ID!", why: "bad id" },
        { op: "promote", scratch_ref: "not-a-ref", id: "kb/new-1", why: "bad ref" },
        { op: "promote", scratch_ref: forgedHumanRef, id: "kb/new-2", why: "human ref" },
        { op: "promote", scratch_ref: refExp, id: "kb/new-3", why: "expired" },
        { op: "promote", scratch_ref: ref3, id: "kb/new-4", why: "stale hash" },
      ],
    });
    expect(badBatch.staged).toBe(0);
    expect(badBatch.ops_left).toBe(3);
    expect(badBatch.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "VERSION_CONFLICT"],
      [1, "VERSION_CONFLICT"],
      [2, "VERSION_CONFLICT"],
      [3, "INVALID_INPUT"],
      [4, "INVALID_INPUT"],
      [5, "INVALID_INPUT"],
      [6, "NOT_FOUND"],
      [7, "VERSION_CONFLICT"],
    ]);

    // Stage 3 valid ops (and test duplicate target id + OP_LIMIT)
    const goodBatch = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        { op: "promote", scratch_ref: ref1, id: "kb/promoted-1", why: "will change before commit" },
        { op: "promote", scratch_ref: ref4, id: "kb/promoted-1", why: "dup target id" },
        { op: "promote", scratch_ref: ref2, id: "kb/promoted-2", why: "id taken before commit" },
        { op: "promote", scratch_ref: ref4, id: "kb/promoted-3", why: "will succeed" },
        { op: "promote", scratch_ref: ref5, id: "kb/promoted-4", why: "over OP_LIMIT" },
      ],
    });
    expect(goodBatch.staged).toBe(3);
    expect(goodBatch.ops_left).toBe(0);
    expect(goodBatch.rejected.map((r) => [r.index, r.code])).toEqual([
      [1, "VERSION_CONFLICT"],
      [4, "OP_LIMIT"],
    ]);

    // Before commit:
    // - k1 changes value -> op 0 conflicts at commit
    // - kb/promoted-2 is created externally -> op 1 conflicts at commit
    // - op 2 (kb/promoted-3) still succeeds!
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k1", value: "Val 1 edited" });
    await desk.changes.write("agent:writer", {
      id: "kb/promoted-2",
      type: "Note",
      body: "Created concurrently.",
    });

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Partial commit with scratch conflicts",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(1);
    expect(ended.conflicts).toEqual([
      { op_index: 0, id: "kb/promoted-1" },
      { op_index: 1, id: "kb/promoted-2" },
    ]);

    const readAfter = await desk.changes.read({
      ids: ["kb/promoted-1", "kb/promoted-2", "kb/promoted-3"],
    });
    expect(readAfter.missing).toEqual(["kb/promoted-1"]);
    expect(readAfter.concepts.find((c) => c.id === "kb/promoted-2")?.body).toBe(
      "Created concurrently.",
    );
    expect(readAfter.concepts.find((c) => c.id === "kb/promoted-3")).toMatchObject({
      status: "draft",
      body: "Val 4",
    });
  });

  it("rolls back promoted drafts and scratch_promotions markers atomically if commit fails midway", async () => {
    const { desk, storage, clock } = await openScratchDesk({ readsScratch: true });
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k1", value: "Note 1" });
    await desk.scratch.scratch("agent:worker", { op: "set", key: "k2", value: "Note 2" });

    const flaky = new SleepService({
      storage,
      clock,
      changes: desk.changes,
      readsScratch: true,
      onOpApplied: (index) => {
        if (index === 0) throw new Error("Simulated promote commit fault");
      },
    });
    const sleep = await flaky.begin("agent:night");
    const cands = sleep.packet.scratch_candidates ?? [];
    const cand0 = cands[0];
    const cand1 = cands[1];
    if (!cand0 || !cand1) throw new Error("Expected two scratch candidates");
    await flaky.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        { op: "promote", scratch_ref: cand0.ref, id: "kb/rb-1", why: "first" },
        { op: "promote", scratch_ref: cand1.ref, id: "kb/rb-2", why: "second" },
      ],
    });

    await expect(
      flaky.end("agent:night", { sleep_id: sleep.sleep_id, commit: true, summary: "fail" }),
    ).rejects.toThrow("Simulated promote commit fault");

    expect((await desk.changes.read({ ids: ["kb/rb-1", "kb/rb-2"] })).missing).toEqual([
      "kb/rb-1",
      "kb/rb-2",
    ]);
    expect(
      await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM scratch_promotions"),
    ).toEqual({ n: 0 });
    expect(
      await storage.get<{ state: string }>("SELECT state FROM sleeps WHERE id = ?", [
        sleep.sleep_id,
      ]),
    ).toEqual({
      state: "running",
    });
  });

  it("rejects promoting the same scratch note twice under different ids at apply time (same call and across calls) and guards at commit time", async () => {
    const { desk, storage } = await openScratchDesk({ readsScratch: true });

    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "shared-note",
      value: "Use idempotency keys on retries.",
    });
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "other-note",
      value: "Pin container digests.",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/taken",
      type: "Note",
      body: "Already exists.",
    });

    const sleep1 = await desk.sleep.begin("agent:night");
    const byKey = new Map((sleep1.packet.scratch_candidates ?? []).map((c) => [c.key, c]));
    const sharedCand = byKey.get("shared-note");
    const otherCand = byKey.get("other-note");
    if (!sharedCand || !otherCand) throw new Error("Expected scratch candidates");

    // 1. Apply-time within the SAME sleep_apply call:
    //    - op 0 fails because kb/taken already exists -> must NOT block op 1 for the same note
    //    - op 1 stages shared-note -> kb/idempotency-1
    //    - op 2 tries to stage shared-note again under kb/idempotency-2 -> VERSION_CONFLICT
    const batch1 = await desk.sleep.apply("agent:night", {
      sleep_id: sleep1.sleep_id,
      ops: [
        { op: "promote", scratch_ref: sharedCand.ref, id: "kb/taken", why: "fails on id" },
        { op: "promote", scratch_ref: sharedCand.ref, id: "kb/idempotency-1", why: "first valid" },
        {
          op: "promote",
          scratch_ref: sharedCand.ref,
          id: "kb/idempotency-2",
          why: "dup scratch note same batch",
        },
      ],
    });
    expect(batch1.staged).toBe(1);
    expect(batch1.ops_left).toBe(DEFAULT_SLEEP_MAX_OPS - 1);
    expect(batch1.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "VERSION_CONFLICT"],
      [2, "VERSION_CONFLICT"],
    ]);

    // 2. Apply-time in a SUBSEQUENT sleep_apply call of the same sleep:
    //    - op 0 tries to stage shared-note again under kb/idempotency-3 -> VERSION_CONFLICT
    //    - op 1 stages other-note -> kb/digests -> succeeds
    const batch2 = await desk.sleep.apply("agent:night", {
      sleep_id: sleep1.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: sharedCand.ref,
          id: "kb/idempotency-3",
          why: "dup scratch note later call",
        },
        { op: "promote", scratch_ref: otherCand.ref, id: "kb/digests", why: "distinct note" },
      ],
    });
    expect(batch2.staged).toBe(1);
    expect(batch2.ops_left).toBe(DEFAULT_SLEEP_MAX_OPS - 2);
    expect(batch2.rejected.map((r) => [r.index, r.code])).toEqual([[0, "VERSION_CONFLICT"]]);

    await desk.sleep.end("agent:night", {
      sleep_id: sleep1.sleep_id,
      commit: false,
      summary: "abort apply-time check",
    });

    // 3. Commit-time guard: inject two staged promote ops for the same scratch note under
    //    different ids directly into sleeps.ops (simulating bypassed/pre-existing staged ops).
    const sleep2 = await desk.sleep.begin("agent:night");
    const dupStagedOps = [
      {
        op: {
          op: "promote",
          scratch_ref: sharedCand.ref,
          id: "kb/commit-first",
          why: "first promote",
        },
        expected_versions: {},
        drafted: false,
        promote: {
          actor: "agent:worker",
          scope: "agent",
          task_id: "",
          key: "shared-note",
          value_hash: hashScratchValue(JSON.stringify("Use idempotency keys on retries.")),
        },
      },
      {
        op: {
          op: "promote",
          scratch_ref: sharedCand.ref,
          id: "kb/commit-second",
          why: "duplicate note at commit",
        },
        expected_versions: {},
        drafted: false,
        promote: {
          actor: "agent:worker",
          scope: "agent",
          task_id: "",
          key: "shared-note",
          value_hash: hashScratchValue(JSON.stringify("Use idempotency keys on retries.")),
        },
      },
    ];
    await storage.run("UPDATE sleeps SET ops = ? WHERE id = ?", [
      JSON.stringify(dupStagedOps),
      sleep2.sleep_id,
    ]);

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep2.sleep_id,
      commit: true,
      summary: "Commit duplicate promote guard test",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(1);
    expect(ended.conflicts).toEqual([{ op_index: 1, id: "kb/commit-second" }]);

    const readAfter = await desk.changes.read({ ids: ["kb/commit-first", "kb/commit-second"] });
    expect(readAfter.concepts.map((c) => c.id)).toEqual(["kb/commit-first"]);
    expect(readAfter.missing).toEqual(["kb/commit-second"]);

    const promoRows = await storage.all<{ concept_id: string; concept_version: number | null }>(
      "SELECT concept_id, concept_version FROM scratch_promotions ORDER BY id ASC",
    );
    expect(promoRows).toEqual([{ concept_id: "kb/commit-first", concept_version: 1 }]);
  });

  it("ties promotion markers to the promoted incarnation across edits, revert + human recreate, and revert-of-revert", async () => {
    const { desk, storage } = await openScratchDesk({ readsScratch: true });

    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "retry-pattern",
      value: "Use bounded exponential backoff with jitter.",
    });

    // 1. Promote scratch note into guides/retry-pattern (v1)
    const s1 = await desk.sleep.begin("agent:night");
    const cand = s1.packet.scratch_candidates?.[0];
    if (!cand) throw new Error("Expected scratch candidate");
    await desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: cand.ref,
          id: "guides/retry-pattern",
          title: "Retry Pattern",
          why: "Promote retry note",
        },
      ],
    });
    const c1 = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "Promoted retry pattern",
    });
    if (!c1.change_id) throw new Error("Expected change_id");

    // Verify concept_version=1 recorded on scratch_promotions
    expect(
      await storage.get<{ concept_version: number | null }>(
        "SELECT concept_version FROM scratch_promotions WHERE concept_id = 'guides/retry-pattern'",
      ),
    ).toEqual({ concept_version: 1 });

    // 2. Unchanged-hidden case: hidden while promoted draft is live AND after human edits/publishes it (v2)
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);
    await desk.changes.write("human:patryk", {
      id: "guides/retry-pattern",
      type: "Concept",
      title: "Retry Pattern",
      body: "Use bounded exponential backoff with jitter (reviewed).",
      status: "published",
      expected_version: 1,
    });
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    // 3. Revert the sleep change (tombstones guides/retry-pattern at v3) -> candidate reappears
    const revert1 = await desk.changes.revert("human:patryk", c1.change_id);
    if (!revert1.change) throw new Error("Expected revert change id");
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "retry-pattern",
    ]);

    // 4. Revert-of-revert (`revert c-<revert1>`): restores v2 (from the promotion incarnation) at v4 ->
    //    unchanged note is hidden again!
    const revertOfRevert = await desk.changes.revert("human:patryk", revert1.change);
    if (!revertOfRevert.change) throw new Error("Expected revert-of-revert change id");
    expect((await desk.changes.read({ ids: ["guides/retry-pattern"] })).concepts).toHaveLength(1);
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    // 5. Revert again (tombstones at v5), then human creates an UNRELATED new concept under the
    //    EXACT SAME id (v6) -> scratch note MUST stay a candidate (not hidden by old promotion)!
    await desk.changes.revert("human:patryk", revertOfRevert.change);
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "retry-pattern",
    ]);

    await desk.changes.write("human:patryk", {
      id: "guides/retry-pattern",
      type: "Guide",
      title: "Human Retry Guide",
      body: "Completely independent human-authored guide.",
      status: "published",
    });
    const candidatesAfterHumanCreate = await loadScratchCandidates(storage, desk.clock.now());
    expect(candidatesAfterHumanCreate.map((c) => c.key)).toEqual(["retry-pattern"]);

    // Even after human deletes and reverts their own delete (restoring v6, not the promotion),
    // the scratch note remains a candidate!
    const delHuman = await desk.changes.delete("human:patryk", { id: "guides/retry-pattern" });
    await desk.changes.revert("human:patryk", delHuman.change);
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "retry-pattern",
    ]);

    // 6. Version-targeted revert (`revert guides/retry-pattern@1`) restores the promoted draft ->
    //    hidden again (both default log and custom --log)!
    await desk.changes.delete("human:patryk", { id: "guides/retry-pattern" });
    await desk.changes.revert("human:patryk", "guides/retry-pattern@1");
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    await desk.changes.delete("human:patryk", { id: "guides/retry-pattern" });
    await desk.changes.revert("human:patryk", "guides/retry-pattern@1", {
      log: "bring back promoted draft",
    });
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    // 7. Re-promotion into a concept id that previously existed and was deleted (concept_version > 1):
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "reused-id-note",
      value: "Fresh note for previously deleted id.",
    });
    await desk.changes.write("human:patryk", {
      id: "guides/reused",
      type: "Note",
      body: "Old concept",
    });
    await desk.changes.delete("human:patryk", { id: "guides/reused" });

    const s2 = await desk.sleep.begin("agent:night");
    const reusedCand = s2.packet.scratch_candidates?.find((c) => c.key === "reused-id-note");
    if (!reusedCand) throw new Error("Expected reused-id-note candidate");
    await desk.sleep.apply("agent:night", {
      sleep_id: s2.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: reusedCand.ref,
          id: "guides/reused",
          why: "Promote into freed id",
        },
      ],
    });
    const c2 = await desk.sleep.end("agent:night", {
      sleep_id: s2.sleep_id,
      commit: true,
      summary: "Promoted into freed id",
    });
    if (!c2.change_id) throw new Error("Expected change_id");

    expect(
      await storage.get<{ concept_version: number | null }>(
        "SELECT concept_version FROM scratch_promotions WHERE concept_id = 'guides/reused'",
      ),
    ).toEqual({ concept_version: 3 });
    expect(
      (await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key),
    ).not.toContain("reused-id-note");

    // Revert sleep 2 -> human creates guides/reused (v5) -> reused-id-note is a candidate again
    await desk.changes.revert("human:patryk", c2.change_id);
    await desk.changes.write("human:patryk", {
      id: "guides/reused",
      type: "Note",
      body: "Human replacement",
    });
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toContain(
      "reused-id-note",
    );
  });

  it("blocks re-promoting a scratch note with a live promotion in later sleeps at apply and commit time, while allowing value changes and post-revert re-promotion", async () => {
    const { desk, storage } = await openScratchDesk({ readsScratch: true });
    await desk.actors.grantRole("agent:night-2", "sleeper");

    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "p9-note",
      value: "Remember to rotate signing keys quarterly.",
    });

    // 1. Sleep 1 promotes p9-note -> notes/p1 and commits
    const s1 = await desk.sleep.begin("agent:night");
    const origCand = s1.packet.scratch_candidates?.[0];
    if (!origCand) throw new Error("Expected scratch candidate");

    const a1 = await desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: origCand.ref,
          id: "notes/p1",
          title: "Key Rotation",
          why: "Promote key rotation note",
        },
      ],
    });
    expect(a1.staged).toBe(1);
    const c1 = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "Sleep 1 promoted notes/p1",
    });
    if (!c1.change_id) throw new Error("Expected sleep 1 change_id");
    expect(c1.applied).toBe(1);
    expect(c1.conflicts).toEqual([]);

    // Trigger non-sleep work so a second sleep can begin even though scratch_candidates is empty
    await desk.changes.write("agent:writer", {
      id: "notes/unrelated",
      type: "Note",
      body: "Unrelated change to enable sleep 2",
    });

    // 2. Sleep 2 (same sleeper) remembers origCand.ref and tries to promote to a NEW id notes/p2 ->
    //    rejected with VERSION_CONFLICT at sleep_apply time (and does not consume ops_left).
    const s2 = await desk.sleep.begin("agent:night");
    expect(s2.packet.scratch_candidates).toEqual([]);
    const a2 = await desk.sleep.apply("agent:night", {
      sleep_id: s2.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: origCand.ref,
          id: "notes/p2",
          why: "Re-promote remembered ref under new id",
        },
      ],
    });
    expect(a2.staged).toBe(0);
    expect(a2.ops_left).toBe(DEFAULT_SLEEP_MAX_OPS);
    expect(a2.rejected).toHaveLength(1);
    expect(a2.rejected[0]).toMatchObject({ index: 0, code: "VERSION_CONFLICT" });
    await desk.sleep.end("agent:night", {
      sleep_id: s2.sleep_id,
      commit: false,
      summary: "Abort sleep 2",
    });

    // 3. Another sleeper actor after a human edits/publishes notes/p1 (still same incarnation) ->
    //    still rejected with VERSION_CONFLICT at apply time.
    await desk.changes.write("human:patryk", {
      id: "notes/p1",
      type: "Concept",
      title: "Key Rotation",
      body: "Remember to rotate signing keys quarterly (reviewed).",
      status: "published",
      expected_version: 1,
    });
    const s2b = await desk.sleep.begin("agent:night-2");
    const a2b = await desk.sleep.apply("agent:night-2", {
      sleep_id: s2b.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: origCand.ref,
          id: "notes/p2-other-sleeper",
          why: "Other sleeper tries remembered ref",
        },
      ],
    });
    expect(a2b.staged).toBe(0);
    expect(a2b.rejected.map((r) => [r.index, r.code])).toEqual([[0, "VERSION_CONFLICT"]]);
    await desk.sleep.end("agent:night-2", {
      sleep_id: s2b.sleep_id,
      commit: false,
      summary: "Abort sleep 2b",
    });

    // 4. Commit-time guard (real race via revert-of-revert between sleep_apply and sleep_end):
    //    Human reverts sleep 1 (tombstones notes/p1) -> sleep 3 stages promote to notes/p3 ->
    //    before sleep_end, human reverts the revert (resurrecting notes/p1 in promoted incarnation) ->
    //    sleep_end skips notes/p3 and reports it in conflicts.
    const rev1 = await desk.changes.revert("human:patryk", c1.change_id);
    if (!rev1.change) throw new Error("Expected revert change id");

    const s3 = await desk.sleep.begin("agent:night");
    expect(s3.packet.scratch_candidates?.map((c) => c.key)).toEqual(["p9-note"]);
    const a3 = await desk.sleep.apply("agent:night", {
      sleep_id: s3.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: origCand.ref,
          id: "notes/p3",
          why: "Promote after revert",
        },
      ],
    });
    expect(a3.staged).toBe(1);

    // Resurrect notes/p1 before sleep 3 commits
    const revOfRev = await desk.changes.revert("human:patryk", rev1.change);
    if (!revOfRev.change) throw new Error("Expected revert-of-revert change id");

    const c3 = await desk.sleep.end("agent:night", {
      sleep_id: s3.sleep_id,
      commit: true,
      summary: "Sleep 3 commit after notes/p1 resurrected",
    });
    expect(c3.state).toBe("committed");
    expect(c3.applied).toBe(0);
    expect(c3.conflicts).toEqual([{ op_index: 0, id: "notes/p3" }]);
    expect((await desk.changes.read({ ids: ["notes/p3"] })).missing).toEqual(["notes/p3"]);

    // 5. After reverting notes/p1 again (tombstoned), re-promotion IS allowed (to a new id notes/p4)
    await desk.changes.revert("human:patryk", revOfRev.change);
    const s4 = await desk.sleep.begin("agent:night");
    expect(s4.packet.scratch_candidates?.map((c) => c.key)).toEqual(["p9-note"]);
    const a4 = await desk.sleep.apply("agent:night", {
      sleep_id: s4.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: origCand.ref,
          id: "notes/p4",
          why: "Re-promote after tombstone",
        },
      ],
    });
    expect(a4.staged).toBe(1);
    expect(a4.rejected).toEqual([]);
    const c4 = await desk.sleep.end("agent:night", {
      sleep_id: s4.sleep_id,
      commit: true,
      summary: "Sleep 4 re-promoted to notes/p4",
    });
    expect(c4.applied).toBe(1);
    expect(c4.conflicts).toEqual([]);
    expect((await desk.changes.read({ ids: ["notes/p4"] })).concepts).toHaveLength(1);

    // 6. Changing the scratch note's value (different value_hash) allows promoting the updated note
    //    even while notes/p4 is still live.
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "p9-note",
      value: "Remember to rotate signing keys monthly (updated policy).",
    });
    const s5 = await desk.sleep.begin("agent:night");
    const updatedCand = s5.packet.scratch_candidates?.find((c) => c.key === "p9-note");
    if (!updatedCand) throw new Error("Expected updated scratch candidate");
    expect(updatedCand.ref).not.toBe(origCand.ref);

    const a5 = await desk.sleep.apply("agent:night", {
      sleep_id: s5.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: updatedCand.ref,
          id: "notes/p5",
          why: "Promote updated note version",
        },
      ],
    });
    expect(a5.staged).toBe(1);
    expect(a5.rejected).toEqual([]);
    const c5 = await desk.sleep.end("agent:night", {
      sleep_id: s5.sleep_id,
      commit: true,
      summary: "Sleep 5 promoted updated note",
    });
    expect(c5.applied).toBe(1);
    expect(c5.conflicts).toEqual([]);
    expect((await desk.changes.read({ ids: ["notes/p5"] })).concepts).toHaveLength(1);
    expect((await loadLiveScratchPromotions(storage)).size).toBe(2);
  });

  it("treats ambiguous <id>@<v> reverts with custom --log and unresolvable revert targets as not live so the scratch note is not hidden", async () => {
    const { desk, storage } = await openScratchDesk({ readsScratch: true });
    const noteBody = "Keep circuit breakers per upstream.";

    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "ambig-note",
      value: noteBody,
    });

    // 1. Sleep 1 promotes ambig-note into guides/ambig (v1, draft, incarnation root 1)
    const s1 = await desk.sleep.begin("agent:night");
    const cand = s1.packet.scratch_candidates?.[0];
    if (!cand) throw new Error("Expected scratch candidate");
    await desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: cand.ref,
          id: "guides/ambig",
          title: "Circuit Breakers",
          why: "Promote circuit breaker note",
        },
      ],
    });
    const c1 = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "Promoted guides/ambig",
    });
    if (!c1.change_id) throw new Error("Expected change_id");
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    // 2. Revert sleep (tombstone at v2), then human creates a brand-new concept under the same id
    //    with the EXACT SAME state (v3, incarnation root 3) so two incarnations share the state.
    await desk.changes.revert("human:patryk", c1.change_id);
    await desk.changes.write("human:patryk", {
      id: "guides/ambig",
      type: "Concept",
      title: "Circuit Breakers",
      body: noteBody,
      status: "draft",
    });
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "ambig-note",
    ]);

    // 3. Delete (v4, tombstone) and revert back via id@1 with custom --log (v5):
    //    earlier identical states belong to incarnations {1, 3} (ambiguous) -> NOT hidden.
    await desk.changes.delete("human:patryk", { id: "guides/ambig" });
    await desk.changes.revert("human:patryk", "guides/ambig@1", {
      log: "bring back circuit breaker draft",
    });
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "ambig-note",
    ]);
    expect((await loadLiveScratchPromotions(storage)).size).toBe(0);

    // 4. Unambiguous default message (`revert guides/ambig@1`, v7) still hides the note:
    await desk.changes.delete("human:patryk", { id: "guides/ambig" });
    await desk.changes.revert("human:patryk", "guides/ambig@1");
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);
    expect((await loadLiveScratchPromotions(storage)).size).toBe(1);

    // 5. While LIVE in the promoted incarnation (v7 -> edit v8, currentRoot = 1),
    //    an ambiguous id@v revert with custom --log (v9) MUST NOT inherit currentRoot = 1:
    //    it starts a new root (9), so the note becomes a candidate again and can be promoted.
    await desk.changes.write("human:patryk", {
      id: "guides/ambig",
      type: "Concept",
      title: "Circuit Breakers",
      body: `${noteBody}\nEdited while in promoted incarnation.`,
      status: "draft",
      expected_version: 7,
    });
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    await desk.changes.revert("human:patryk", "guides/ambig@3", {
      log: "restore identical draft over live promoted incarnation",
    });
    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "ambig-note",
    ]);
    expect((await loadLiveScratchPromotions(storage)).size).toBe(0);

    // 6. Unresolvable/missing revert target while live in promoted incarnation also starts a
    //    distinct root instead of inheriting currentRoot:
    //    restore unambiguously to v1 (v10 -> hidden), then append a synthetic live revert revision
    //    whose `reverts` change id did not touch guides/ambig (missing target).
    await desk.changes.delete("human:patryk", { id: "guides/ambig" });
    await desk.changes.revert("human:patryk", "guides/ambig@1");
    expect(await loadScratchCandidates(storage, desk.clock.now())).toEqual([]);

    const unrelated = await desk.changes.write("human:patryk", {
      id: "guides/other",
      type: "Note",
      body: "Unrelated change",
    });
    const unrelatedChangeNum = Number(unrelated.change.slice(2));
    const revRow = await storage.get<{
      version: number;
      snapshot: string | null;
      body_hash: string | null;
    }>(
      "SELECT version, snapshot, body_hash FROM concept_revisions WHERE concept_id = 'guides/ambig' ORDER BY version DESC LIMIT 1",
    );
    if (!revRow) throw new Error("Expected latest revision");
    const synthChange = await storage.get<{ id: number }>(
      `INSERT INTO changes (at, actor, kind, message, reverts)
       VALUES (?, 'human:patryk', 'revert', 'synthetic missing-target revert', ?)
       RETURNING id`,
      [desk.clock.now(), unrelatedChangeNum],
    );
    if (!synthChange) throw new Error("Expected synthetic change");
    await storage.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta, content_author)
       VALUES ('guides/ambig', ?, ?, ?, ?, NULL, 'human:patryk')`,
      [revRow.version + 1, synthChange.id, revRow.snapshot, revRow.body_hash],
    );
    await storage.run("UPDATE concepts SET version = ? WHERE id = 'guides/ambig'", [
      revRow.version + 1,
    ]);

    expect((await loadScratchCandidates(storage, desk.clock.now())).map((c) => c.key)).toEqual([
      "ambig-note",
    ]);
    expect((await loadLiveScratchPromotions(storage)).size).toBe(0);
  });

  it("shows the scratch owner as author when reading a promoted draft (current and as_of), while reverts keep the reverter as author", async () => {
    const { desk, storage } = await openScratchDesk({
      startIso: "2026-12-16T10:00:00.000Z",
      readsScratch: true,
    });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.scratch.scratch("agent:research", {
      op: "set",
      key: "retry-backoff",
      value: "Use exponential backoff with full jitter on 429s.",
    });

    const sleep = await desk.sleep.begin("agent:night");
    const cand = sleep.packet.scratch_candidates?.[0];
    if (!cand) throw new Error("Expected scratch candidate");

    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: cand.ref,
          id: "guides/retry-backoff",
          title: "Retry Backoff",
          why: "Durable API guidance from agent:research",
        },
      ],
    });
    expect(applied.staged).toBe(1);

    const committed = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Promoted retry-backoff from scratch.",
    });
    expect(committed.state).toBe("committed");
    if (!committed.change_id) throw new Error("Expected committed change_id");

    // Current read, as_of read, and concept_list show the scratch owner as author
    const current = (await desk.changes.read({ ids: ["guides/retry-backoff"] })).concepts[0];
    expect(current?.author).toBe("agent:research");
    const asOf = (
      await desk.changes.read({ ids: ["guides/retry-backoff"], as_of: committed.change_id })
    ).concepts[0];
    expect(asOf?.author).toBe("agent:research");
    const listed = await desk.changes.listConcepts({ status: "draft" });
    expect(listed.find((c) => c.id === "guides/retry-backoff")?.author).toBe("agent:research");

    // Meanwhile, reverting a concept change keeps the reverter as author (current and as_of)
    const revRev = await storage.get<{ content_author: string | null }>(
      "SELECT content_author FROM concept_revisions WHERE concept_id = 'guides/retry-backoff' AND version = 1",
    );
    expect(revRev?.content_author).toBe("agent:research");

    await desk.changes.write("agent:writer", {
      id: "kb/revert-check",
      type: "Note",
      body: "v1 by agent:writer",
      status: "published",
    });
    const w2 = await desk.changes.write("agent:writer", {
      id: "kb/revert-check",
      type: "Note",
      body: "v2 by agent:writer",
      status: "published",
      expected_version: 1,
    });
    const reverted = await desk.changes.revert("human:patryk", w2.change);
    if (!reverted.change) throw new Error("Expected revert change id");

    const afterRevert = (await desk.changes.read({ ids: ["kb/revert-check"] })).concepts[0];
    expect(afterRevert?.author).toBe("human:patryk");
    const afterRevertAsOf = (
      await desk.changes.read({ ids: ["kb/revert-check"], as_of: reverted.change })
    ).concepts[0];
    expect(afterRevertAsOf?.author).toBe("human:patryk");
  });

  it("allocates -2 and -3 dream journal suffixes on the same day even after earlier journals are reverted", async () => {
    const { desk } = await openScratchDesk({ startIso: "2026-12-16T08:00:00.000Z" });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.changes.write("agent:writer", {
      id: "kb/doc",
      type: "Note",
      body: "Initial note.",
    });

    // Sleep 1 -> sleep/2026-12-16
    const s1 = await desk.sleep.begin("agent:night");
    const e1 = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "First sleep",
    });
    expect(e1.report_id).toBe("sleep/2026-12-16");
    if (!e1.change_id) throw new Error("Expected e1.change_id");

    // Revert sleep 1 -> tombstones sleep/2026-12-16, which remains in concept_revisions
    await desk.changes.revert("human:patryk", e1.change_id);
    expect((await desk.changes.read({ ids: ["sleep/2026-12-16"] })).missing).toEqual([
      "sleep/2026-12-16",
    ]);

    // Sleep 2 on the same day -> must NOT reuse sleep/2026-12-16; gets sleep/2026-12-16-2
    const s2 = await desk.sleep.begin("agent:night");
    const e2 = await desk.sleep.end("agent:night", {
      sleep_id: s2.sleep_id,
      commit: true,
      summary: "Second sleep after revert",
    });
    expect(e2.report_id).toBe("sleep/2026-12-16-2");
    if (!e2.change_id) throw new Error("Expected e2.change_id");

    // Revert sleep 2 as well -> next same-day sleep gets sleep/2026-12-16-3
    await desk.changes.revert("human:patryk", e2.change_id);
    const s3 = await desk.sleep.begin("agent:night");
    const e3 = await desk.sleep.end("agent:night", {
      sleep_id: s3.sleep_id,
      commit: true,
      summary: "Third sleep after second revert",
    });
    expect(e3.report_id).toBe("sleep/2026-12-16-3");
  });
});

describe("sleep propose op (SleepProposeOp)", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  async function openProposeDesk(startIso = "2026-12-16T09:00:00.000Z") {
    const clock = createFakeClock(startIso);
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    desks.push(desk);
    await desk.actors.grantRole("agent:sleeper", "sleeper");
    return { desk, storage, clock };
  }

  it("validates staging rules, ACL, and duplicate ids, then commits draft SleepProposal concepts without touching human-verified targets", async () => {
    const { desk } = await openProposeDesk();

    // Seed human-authored published concepts + an archived concept
    await desk.changes.write("human:alice", {
      id: "guides/deploy-a",
      type: "Guide",
      title: "Deploy Guide A",
      tags: ["ops"],
      body: "Original human-verified deploy guide A.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "guides/deploy-b",
      type: "Guide",
      title: "Deploy Guide B",
      tags: ["ops"],
      body: "Original human-verified deploy guide B.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "decisions/db-choice",
      type: "Decision",
      title: "Database Decision",
      tags: ["arch"],
      body: "We use SQLite for local desks.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "guides/archived-doc",
      type: "Guide",
      title: "Archived Guide",
      body: "Archived body.",
      status: "archived",
    });

    const begun = await desk.sleep.begin("agent:sleeper");

    // 1. Validation rejections
    const invalidApply = await desk.sleep.apply("agent:sleeper", {
      sleep_id: begun.sleep_id,
      ops: [
        // Wrong prefix
        {
          op: "propose",
          id: "guides/not-a-proposal",
          proposal_kind: "stale",
          targets: ["guides/deploy-a"],
          title: "Bad prefix",
          body: "Body",
          why: "Why",
        },
        // Dedupe with < 2 targets
        {
          op: "propose",
          id: "sleep/proposals/dedupe-too-few",
          proposal_kind: "dedupe",
          targets: ["guides/deploy-a"],
          title: "Too few",
          body: "Body",
          why: "Why",
        },
        // Contradiction with duplicate targets
        {
          op: "propose",
          id: "sleep/proposals/contradiction-dup",
          proposal_kind: "contradiction",
          targets: ["guides/deploy-a", "guides/deploy-a"],
          title: "Dup targets",
          body: "Body",
          why: "Why",
        },
        // merge_from === merge_into
        {
          op: "propose",
          id: "sleep/proposals/dedupe-same-merge",
          proposal_kind: "dedupe",
          targets: ["guides/deploy-a", "guides/deploy-b"],
          merge_from: "guides/deploy-a",
          merge_into: "guides/deploy-a",
          title: "Same merge",
          body: "Body",
          why: "Why",
        },
        // Missing target
        {
          op: "propose",
          id: "sleep/proposals/stale-missing",
          proposal_kind: "stale",
          targets: ["guides/does-not-exist"],
          title: "Missing",
          body: "Body",
          why: "Why",
        },
        // Archived target
        {
          op: "propose",
          id: "sleep/proposals/stale-archived",
          proposal_kind: "stale",
          targets: ["guides/archived-doc"],
          title: "Archived",
          body: "Body",
          why: "Why",
        },
        // Empty why
        {
          op: "propose",
          id: "sleep/proposals/stale-empty-why",
          proposal_kind: "stale",
          targets: ["guides/deploy-a"],
          title: "Empty why",
          body: "Body",
          why: "   ",
        },
      ],
    });
    expect(invalidApply.staged).toBe(0);
    expect(invalidApply.rejected.map((r) => r.code)).toEqual([
      "INVALID_INPUT",
      "INVALID_INPUT",
      "INVALID_INPUT",
      "INVALID_INPUT",
      "NOT_FOUND",
      "NOT_FOUND",
      "INVALID_INPUT",
    ]);

    // 2. Stage valid dedupe, contradiction, stale proposals + duplicate id in same batch
    const validApply = await desk.sleep.apply("agent:sleeper", {
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "propose",
          id: "sleep/proposals/dedupe-111111111111",
          proposal_kind: "dedupe",
          targets: ["guides/deploy-a", "guides/deploy-b"],
          merge_from: "guides/deploy-b",
          merge_into: "guides/deploy-a",
          title: "Merge Deploy Guide B into A",
          body: "Proposed consolidation rationale.",
          proposed_body: "Consolidated deploy guide A+B.",
          why: "Both guides cover the same deploy steps",
        },
        {
          op: "propose",
          id: "sleep/proposals/contradiction-222222222222",
          proposal_kind: "contradiction",
          targets: ["guides/deploy-a", "decisions/db-choice"],
          title: "Contradiction check",
          body: "Summary of conflict.",
          why: "Conflicting statements detected",
        },
        {
          op: "propose",
          id: "sleep/proposals/stale-333333333333",
          proposal_kind: "stale",
          targets: ["guides/deploy-a"],
          title: "Stale Deploy Guide A",
          body: "Needs freshness review.",
          proposed_tags: ["ops", "stale", "needs-review"],
          why: "Frequently read but outdated",
        },
        // Duplicate proposal id within same sleep
        {
          op: "propose",
          id: "sleep/proposals/stale-333333333333",
          proposal_kind: "stale",
          targets: ["guides/deploy-a"],
          title: "Duplicate id",
          body: "Should be rejected.",
          why: "Duplicate",
        },
      ],
    });
    expect(validApply.staged).toBe(3);
    expect(validApply.drafted).toBeUndefined();
    expect(validApply.rejected).toEqual([
      expect.objectContaining({ index: 3, code: "INVALID_INPUT" }),
    ]);

    // 3. Commit
    const ended = await desk.sleep.end("agent:sleeper", {
      sleep_id: begun.sleep_id,
      commit: true,
      summary: "Created 3 draft proposals.",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(3);
    expect(ended.conflicts).toEqual([]);
    expect(ended.change_id).toMatch(/^c-\d+$/);
    expect(ended.report_id).toMatch(/^sleep\/2026-12-16/);

    // 4. Verify created draft SleepProposal concepts
    const readProps = await desk.changes.read({
      ids: [
        "sleep/proposals/dedupe-111111111111",
        "sleep/proposals/contradiction-222222222222",
        "sleep/proposals/stale-333333333333",
      ],
    });
    expect(readProps.missing).toEqual([]);
    const byId = new Map(readProps.concepts.map((c) => [c.id, c]));

    const dedupeProp = byId.get("sleep/proposals/dedupe-111111111111");
    expect(dedupeProp).toMatchObject({
      type: "SleepProposal",
      title: "Merge Deploy Guide B into A",
      status: "draft",
      tags: ["sleep", "proposal", "dedupe"],
      body: "Proposed consolidation rationale.",
    });
    expect(dedupeProp?.extra.proposal).toEqual({
      kind: "dedupe",
      status: "pending",
      sleep_id: begun.sleep_id,
      targets: ["guides/deploy-a", "guides/deploy-b"],
      why: "Both guides cover the same deploy steps",
      merge_from: "guides/deploy-b",
      merge_into: "guides/deploy-a",
      proposed_body: "Consolidated deploy guide A+B.",
    });

    const staleProp = byId.get("sleep/proposals/stale-333333333333");
    expect(staleProp?.tags).toEqual(["sleep", "proposal", "stale"]);
    expect(staleProp?.extra.proposal).toMatchObject({
      kind: "stale",
      status: "pending",
      proposed_tags: ["ops", "stale", "needs-review"],
    });

    // 5. Dream journal includes proposals section
    if (!ended.report_id || !ended.change_id) {
      throw new Error("Expected report_id and change_id");
    }
    const journal = (await desk.changes.read({ ids: [ended.report_id] })).concepts[0];
    expect(journal?.body).toContain("## Proposals for human review");
    expect(journal?.body).toContain("sleep/proposals/dedupe-111111111111");

    // 6. ZERO overwrite of human-verified targets
    const targetsAfter = await desk.changes.read({
      ids: ["guides/deploy-a", "guides/deploy-b", "decisions/db-choice"],
    });
    for (const c of targetsAfter.concepts) {
      expect(c.version).toBe(1);
      expect(c.status).toBe("published");
      expect(c.author).toBe("human:alice");
    }

    // 7. changes_since_last_sleep is 0 immediately (idempotent)
    const status = await desk.sleep.getStatus();
    expect(status.changes_since_last_sleep).toBe(0);
    await expect(desk.sleep.begin("agent:sleeper")).rejects.toMatchObject({
      code: "NOTHING_TO_DO",
    });

    // 8. Next sleep rejects already-existing proposal id at staging
    await desk.changes.write("human:alice", {
      id: "notes/unrelated",
      type: "Note",
      body: "Trigger a second sleep.",
    });
    const begun2 = await desk.sleep.begin("agent:sleeper");
    const dupApply = await desk.sleep.apply("agent:sleeper", {
      sleep_id: begun2.sleep_id,
      ops: [
        {
          op: "propose",
          id: "sleep/proposals/dedupe-111111111111",
          proposal_kind: "dedupe",
          targets: ["guides/deploy-a", "guides/deploy-b"],
          title: "Already exists",
          body: "Should reject.",
          why: "Duplicate",
        },
      ],
    });
    expect(dupApply.staged).toBe(0);
    expect(dupApply.rejected[0]?.code).toBe("INVALID_INPUT");
    await desk.sleep.end("agent:sleeper", {
      sleep_id: begun2.sleep_id,
      commit: false,
      summary: "Abort test sleep 2",
    });

    // 9. Single atomic revert removes all proposals and dream journal
    await desk.changes.revert("human:alice", ended.change_id);
    const afterRevert = await desk.changes.read({
      ids: [
        "sleep/proposals/dedupe-111111111111",
        "sleep/proposals/contradiction-222222222222",
        "sleep/proposals/stale-333333333333",
        ended.report_id,
      ],
    });
    expect(afterRevert.concepts).toEqual([]);
    expect(afterRevert.missing).toHaveLength(4);
  });

  it("leaves the desk completely unchanged when a sleep with staged propose ops is aborted", async () => {
    const { desk } = await openProposeDesk();
    await desk.changes.write("human:alice", {
      id: "guides/one",
      type: "Guide",
      body: "Guide one.",
    });
    await desk.changes.write("human:alice", {
      id: "guides/two",
      type: "Guide",
      body: "Guide two.",
    });

    const beforeChanges = await desk.changes.listChanges({ limit: 50 });
    const begun = await desk.sleep.begin("agent:sleeper");
    const applied = await desk.sleep.apply("agent:sleeper", {
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "propose",
          id: "sleep/proposals/dedupe-aaaaaaaaaaaa",
          proposal_kind: "dedupe",
          targets: ["guides/one", "guides/two"],
          title: "Merge guides",
          body: "Rationale.",
          why: "Duplicate guides",
        },
      ],
    });
    expect(applied.staged).toBe(1);

    const aborted = await desk.sleep.end("agent:sleeper", {
      sleep_id: begun.sleep_id,
      commit: false,
      summary: "Aborted dry-run.",
    });
    expect(aborted.state).toBe("aborted");
    expect(aborted.applied).toBe(0);

    const readProp = await desk.changes.read({ ids: ["sleep/proposals/dedupe-aaaaaaaaaaaa"] });
    expect(readProp.missing).toEqual(["sleep/proposals/dedupe-aaaaaaaaaaaa"]);
    const afterChanges = await desk.changes.listChanges({ limit: 50 });
    expect(afterChanges.length).toBe(beforeChanges.length);
  });

  it("enforces ACL checks on propose ops during staging", async () => {
    const { desk } = await openProposeDesk();
    await desk.changes.write("human:alice", {
      id: "public/doc",
      type: "Concept",
      body: "Public doc.",
    });
    await desk.changes.write("human:alice", {
      id: "secret/doc",
      type: "Concept",
      body: "Secret doc.",
    });

    const begun = await desk.sleep.begin("agent:sleeper");
    const restrictedAcl = createAclView("agent:sleeper", [
      { actor: "agent:sleeper", prefix: "secret", access: "none" },
      { actor: "agent:sleeper", prefix: "sleep/proposals", access: "read" },
    ]);

    // Read-only sleep/proposals -> FORBIDDEN
    const res1 = await desk.sleep.apply(
      "agent:sleeper",
      {
        sleep_id: begun.sleep_id,
        ops: [
          {
            op: "propose",
            id: "sleep/proposals/stale-acl1",
            proposal_kind: "stale",
            targets: ["public/doc"],
            title: "ACL check",
            body: "Body",
            why: "Why",
          },
        ],
      },
      { acl: restrictedAcl },
    );
    expect(res1.staged).toBe(0);
    expect(res1.rejected[0]?.code).toBe("FORBIDDEN");

    // Writable sleep/proposals, hidden target -> NOT_FOUND
    const hiddenTargetAcl = createAclView("agent:sleeper", [
      { actor: "agent:sleeper", prefix: "secret", access: "none" },
    ]);
    const res2 = await desk.sleep.apply(
      "agent:sleeper",
      {
        sleep_id: begun.sleep_id,
        ops: [
          {
            op: "propose",
            id: "sleep/proposals/stale-acl2",
            proposal_kind: "stale",
            targets: ["secret/doc"],
            title: "Hidden target",
            body: "Body",
            why: "Why",
          },
        ],
      },
      { acl: hiddenTargetAcl },
    );
    expect(res2.staged).toBe(0);
    expect(res2.rejected[0]?.code).toBe("NOT_FOUND");

    await desk.sleep.end("agent:sleeper", {
      sleep_id: begun.sleep_id,
      commit: false,
      summary: "Done ACL test",
    });
  });
});

describe("sleep_end read-stats reset race safety", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  async function openSleepStatsDesk(startIso = "2026-12-16T09:00:00.000Z") {
    const clock = createFakeClock(startIso);
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    desks.push(desk);
    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.changes.write("agent:writer", {
      id: "kb/alpha",
      type: "Note",
      title: "Alpha",
      body: "Alpha body.",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/beta",
      type: "Note",
      title: "Beta",
      body: "Beta body.",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/gamma",
      type: "Note",
      title: "Gamma",
      body: "Gamma body.",
    });
    return { desk, storage, clock };
  }

  async function loadStats(storage: Storage) {
    return storage.all<{
      concept_id: string;
      reads: number;
      reads_since_sleep: number;
      last_read_at: string | null;
    }>(
      "SELECT concept_id, reads, reads_since_sleep, last_read_at FROM concept_stats ORDER BY concept_id",
    );
  }

  it("resets buffered pre-commit reads_since_sleep across timer flush while preserving reads and last_read_at (including directly constructed SleepService)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { desk, storage, clock } = await openSleepStatsDesk("2026-12-16T09:00:00.000Z");

    // Cycle 1: standard desk.sleep with buffered reads whose timer fires AFTER commit.
    const s1 = await desk.sleep.begin("agent:night");
    clock.set("2026-12-16T09:05:00.000Z");
    await desk.changes.read({ ids: ["kb/alpha", "kb/beta"] });
    await desk.changes.read({ ids: ["kb/alpha"] });

    await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "Cycle 1 commit",
    });

    await vi.advanceTimersByTimeAsync(DEFAULT_READ_STATS_FLUSH_MS);
    await desk.flushReadStats();

    const after1 = await loadStats(storage);
    expect(
      after1.filter((r) => r.reads_since_sleep !== 0),
      `expected reads_since_sleep == 0 after timer flush on cycle 1, got: ${JSON.stringify(after1)}`,
    ).toEqual([]);
    expect(after1.find((r) => r.concept_id === "kb/alpha")).toEqual({
      concept_id: "kb/alpha",
      reads: 2,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:05:00.000Z",
    });
    expect(after1.find((r) => r.concept_id === "kb/beta")).toEqual({
      concept_id: "kb/beta",
      reads: 1,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:05:00.000Z",
    });

    // Cycle 2: directly constructed SleepService passing `changes` without `flushReadStats`.
    await desk.changes.write("agent:writer", {
      id: "kb/alpha",
      expected_version: 1,
      type: "Note",
      title: "Alpha v2",
      body: "Updated alpha.",
    });
    const directWithChanges = new SleepService({ storage, clock, changes: desk.changes });
    const s2 = await directWithChanges.begin("agent:night");
    clock.set("2026-12-16T09:10:00.000Z");
    await desk.changes.read({ ids: ["kb/alpha"] });
    await directWithChanges.end("agent:night", {
      sleep_id: s2.sleep_id,
      commit: true,
      summary: "Cycle 2 direct with changes",
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_STATS_FLUSH_MS);
    await desk.flushReadStats();

    const after2 = await loadStats(storage);
    expect(
      after2.filter((r) => r.reads_since_sleep !== 0),
      `expected reads_since_sleep == 0 after direct SleepService(changes) commit, got: ${JSON.stringify(after2)}`,
    ).toEqual([]);
    expect(after2.find((r) => r.concept_id === "kb/alpha")).toEqual({
      concept_id: "kb/alpha",
      reads: 3,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:10:00.000Z",
    });

    // Cycle 3: directly constructed SleepService sharing only `storage` (no `changes` or `flushReadStats`).
    await desk.changes.write("agent:writer", {
      id: "kb/beta",
      expected_version: 1,
      type: "Note",
      title: "Beta v2",
      body: "Updated beta.",
    });
    const directStorageOnly = new SleepService({ storage, clock });
    const s3 = await directStorageOnly.begin("agent:night");
    clock.set("2026-12-16T09:15:00.000Z");
    await desk.changes.read({ ids: ["kb/beta"] });
    await directStorageOnly.end("agent:night", {
      sleep_id: s3.sleep_id,
      commit: true,
      summary: "Cycle 3 direct storage-only",
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_STATS_FLUSH_MS);
    await desk.flushReadStats();

    const after3 = await loadStats(storage);
    expect(
      after3.filter((r) => r.reads_since_sleep !== 0),
      `expected reads_since_sleep == 0 after direct SleepService(storage) commit, got: ${JSON.stringify(after3)}`,
    ).toEqual([]);
    expect(after3.find((r) => r.concept_id === "kb/beta")).toEqual({
      concept_id: "kb/beta",
      reads: 2,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:15:00.000Z",
    });
  });

  it("synchronizes with an in-flight read-stats flush so neither in-flight nor concurrently buffered pre-commit reads revive reads_since_sleep", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const rawStorage = await openDatabase({ path: ":memory:", clock });

    let pauseNextReadStatsFlush = false;
    let notifyFlushEntered!: () => void;
    const flushEntered = new Promise<void>((resolve) => {
      notifyFlushEntered = resolve;
    });
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });

    const wrappedStorage: Storage = {
      dialect: rawStorage.dialect,
      run: (sql, params) => rawStorage.run(sql, params),
      all: (sql, params) => rawStorage.all(sql, params),
      get: (sql, params) => rawStorage.get(sql, params),
      exec: (sql) => rawStorage.exec(sql),
      transaction: async (fn) => {
        // Pause after flushReadStats() has drained #pendingReads and set #flushInFlight,
        // before acquiring SQLite's single-connection queue so concurrent reads stay non-blocking.
        if (pauseNextReadStatsFlush) {
          pauseNextReadStatsFlush = false;
          notifyFlushEntered();
          await flushGate;
        }
        return rawStorage.transaction(fn);
      },
      close: () => rawStorage.close(),
    };

    const desk = createDesk({ storage: wrappedStorage, clock });
    desks.push(desk);
    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.changes.write("agent:writer", {
      id: "kb/alpha",
      type: "Note",
      title: "Alpha",
      body: "Alpha body.",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/beta",
      type: "Note",
      title: "Beta",
      body: "Beta body.",
    });

    const sleep = await desk.sleep.begin("agent:night");

    // 1. Buffer a read on kb/alpha and start flushing it, pausing inside the DB transaction.
    clock.set("2026-12-16T09:05:00.000Z");
    await desk.changes.read({ ids: ["kb/alpha"] });
    pauseNextReadStatsFlush = true;
    const flushPromise = desk.changes.flushReadStats();
    await flushEntered;

    // 2. While flushPromise is in-flight, start sleep.end(commit: true) and buffer another read on kb/beta.
    const endPromise = desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Commit overlapping in-flight flush",
    });
    clock.set("2026-12-16T09:06:00.000Z");
    await desk.changes.read({ ids: ["kb/beta"] });

    // 3. Release the in-flight flush and wait for both to finish, then flush any remaining buffered stats.
    releaseFlush();
    const [, ended] = await Promise.all([flushPromise, endPromise]);
    expect(ended.state).toBe("committed");
    await desk.flushReadStats();

    const stats = await loadStats(wrappedStorage);
    expect(
      stats.filter((r) => r.reads_since_sleep !== 0),
      `expected reads_since_sleep == 0 after in-flight flush + sleep commit, got: ${JSON.stringify(stats)}`,
    ).toEqual([]);
    expect(stats.find((r) => r.concept_id === "kb/alpha")).toEqual({
      concept_id: "kb/alpha",
      reads: 1,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:05:00.000Z",
    });
    expect(stats.find((r) => r.concept_id === "kb/beta")).toEqual({
      concept_id: "kb/beta",
      reads: 1,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:06:00.000Z",
    });
  });

  it("counts post-commit reads as new reads_since_sleep even when buffered alongside pre-commit reads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { desk, storage, clock } = await openSleepStatsDesk("2026-12-16T09:00:00.000Z");

    const sleep = await desk.sleep.begin("agent:night");

    // Pre-commit reads (left buffered, not flushed).
    clock.set("2026-12-16T09:05:00.000Z");
    await desk.changes.read({ ids: ["kb/alpha", "kb/beta"] });

    await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Commit before post-commit reads",
    });

    // Post-commit reads happen BEFORE the pre-commit buffer timer fires.
    clock.set("2026-12-16T09:20:00.000Z");
    await desk.changes.read({ ids: ["kb/alpha", "kb/gamma"] });

    await vi.advanceTimersByTimeAsync(DEFAULT_READ_STATS_FLUSH_MS);
    await desk.flushReadStats();

    const stats = await loadStats(storage);
    expect(
      stats.find((r) => r.concept_id === "kb/alpha"),
      `unexpected kb/alpha stats: ${JSON.stringify(stats)}`,
    ).toEqual({
      concept_id: "kb/alpha",
      reads: 2,
      reads_since_sleep: 1,
      last_read_at: "2026-12-16T09:20:00.000Z",
    });
    expect(
      stats.find((r) => r.concept_id === "kb/beta"),
      `unexpected kb/beta stats: ${JSON.stringify(stats)}`,
    ).toEqual({
      concept_id: "kb/beta",
      reads: 1,
      reads_since_sleep: 0,
      last_read_at: "2026-12-16T09:05:00.000Z",
    });
    expect(
      stats.find((r) => r.concept_id === "kb/gamma"),
      `unexpected kb/gamma stats: ${JSON.stringify(stats)}`,
    ).toEqual({
      concept_id: "kb/gamma",
      reads: 1,
      reads_since_sleep: 1,
      last_read_at: "2026-12-16T09:20:00.000Z",
    });
  });

  it("does not reset persisted or buffered reads_since_sleep on unauthorized, aborted, expired, or rolled-back sleep_end", async () => {
    const { desk, storage, clock } = await openSleepStatsDesk("2026-12-16T09:00:00.000Z");
    await desk.actors.grantRole("agent:other-sleeper", "sleeper");

    // Seed persisted DB read count on kb/alpha.
    clock.set("2026-12-16T09:01:00.000Z");
    await desk.changes.read({ ids: ["kb/alpha"] });
    await desk.flushReadStats();

    // 1. Unauthorized sleeper (NOT_SLEEPER) and wrong sleeper (FORBIDDEN) must not reset counts.
    const s1 = await desk.sleep.begin("agent:night", { lease_seconds: 120 });
    clock.set("2026-12-16T09:02:00.000Z");
    await desk.changes.read({ ids: ["kb/beta"] }); // buffered

    await expect(
      desk.sleep.end("agent:not-sleeper", {
        sleep_id: s1.sleep_id,
        commit: true,
        summary: "Unauthorized",
      }),
    ).rejects.toMatchObject({ code: "NOT_SLEEPER" });
    await expect(
      desk.sleep.end("agent:other-sleeper", {
        sleep_id: s1.sleep_id,
        commit: true,
        summary: "Wrong owner",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. Abort (commit: false) must not reset persisted or buffered counts.
    const aborted = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: false,
      summary: "Aborted",
    });
    expect(aborted.state).toBe("aborted");

    await desk.flushReadStats();
    let stats = await loadStats(storage);
    expect(
      stats.find((r) => r.concept_id === "kb/alpha"),
      `unexpected stats after unauthorized/abort: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 1, reads_since_sleep: 1 });
    expect(
      stats.find((r) => r.concept_id === "kb/beta"),
      `unexpected stats after unauthorized/abort: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 1, reads_since_sleep: 1 });

    // 3. Expired lease must not reset persisted or buffered counts.
    const s2 = await desk.sleep.begin("agent:night", { lease_seconds: 60 });
    clock.set("2026-12-16T09:02:30.000Z");
    await desk.changes.read({ ids: ["kb/gamma"] }); // buffered
    clock.advance(120_000); // past lease

    await expect(
      desk.sleep.end("agent:night", {
        sleep_id: s2.sleep_id,
        commit: true,
        summary: "Expired lease",
      }),
    ).rejects.toMatchObject({ code: "SLEEP_NOT_RUNNING" });

    await desk.flushReadStats();
    stats = await loadStats(storage);
    expect(
      stats.find((r) => r.concept_id === "kb/alpha"),
      `unexpected stats after expiry: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 1, reads_since_sleep: 1 });
    expect(
      stats.find((r) => r.concept_id === "kb/beta"),
      `unexpected stats after expiry: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 1, reads_since_sleep: 1 });
    expect(
      stats.find((r) => r.concept_id === "kb/gamma"),
      `unexpected stats after expiry: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 1, reads_since_sleep: 1 });

    // 4. Mid-commit fault / rollback must not reset persisted or buffered counts.
    const flakySleep = new SleepService({
      storage,
      clock,
      changes: desk.changes,
      onOpApplied: () => {
        throw new Error("Simulated mid-commit rollback");
      },
    });
    const s3 = await flakySleep.begin("agent:night");
    await flakySleep.apply("agent:night", {
      sleep_id: s3.sleep_id,
      ops: [{ op: "salience", id: "kb/alpha", value: 0.9 }],
    });
    clock.advance(5_000);
    await desk.changes.read({ ids: ["kb/alpha", "kb/gamma"] }); // buffered before rollback

    await expect(
      flakySleep.end("agent:night", {
        sleep_id: s3.sleep_id,
        commit: true,
        summary: "Will roll back",
      }),
    ).rejects.toThrow("Simulated mid-commit rollback");

    await desk.flushReadStats();
    stats = await loadStats(storage);
    expect(
      stats.find((r) => r.concept_id === "kb/alpha"),
      `unexpected stats after rollback: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 2, reads_since_sleep: 2 });
    expect(
      stats.find((r) => r.concept_id === "kb/beta"),
      `unexpected stats after rollback: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 1, reads_since_sleep: 1 });
    expect(
      stats.find((r) => r.concept_id === "kb/gamma"),
      `unexpected stats after rollback: ${JSON.stringify(stats)}`,
    ).toMatchObject({ reads: 2, reads_since_sleep: 2 });
  });
});
