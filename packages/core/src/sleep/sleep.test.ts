import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import type { LoredeskError } from "../errors.js";
import { openDatabase } from "../storage/open.js";
import {
  COLD_AGE_DAYS,
  COLD_MAX_SALIENCE,
  computeDreamPacket,
  computeNearDuplicateSimilarity,
  DEFAULT_SLEEP_MAX_OPS,
  NEAR_DUPLICATE_THRESHOLD,
  STALE_AGE_DAYS,
  STALE_MIN_READS,
} from "./packet.js";
import { DEFAULT_SLEEP_PROTECT } from "./sleep-service.js";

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
      { a: "company/pricing-polska", b: "sales/pricing-lodz", similarity: 1 },
      { a: "guides/refund-a", b: "guides/refund-z", similarity: 1 },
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
      { id: "b", title: "Pricing Policies", description: null, body: "Discounts up to 15 percent" },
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
      { src: "company/a", dst: "other/gone" },
      { src: "company/b", dst: "company/missing-a" },
      { src: "company/b", dst: "company/missing-b" },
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
});
