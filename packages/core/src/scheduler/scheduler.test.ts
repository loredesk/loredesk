import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { SleepDuePayloadSchema } from "../contracts/common.js";
import { createDesk, openDesk } from "../desk.js";
import { LoredeskError } from "../errors.js";
import { openDatabase } from "../storage/open.js";
import {
  DEFAULT_SCHEDULER_TICK_MS,
  parseSleepDuration,
  Scheduler,
  validateSleepAfter,
  validateSleepMaxOps,
  validateSleepProtect,
} from "./index.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("sleep scheduler config parsing", () => {
  it("strictly parses valid durations and rejects malformed inputs with INVALID_INPUT", () => {
    expect(parseSleepDuration("30s")).toBe(30_000);
    expect(parseSleepDuration("30m")).toBe(30 * MINUTE);
    expect(parseSleepDuration("6h")).toBe(6 * HOUR);
    expect(parseSleepDuration("24h")).toBe(24 * HOUR);
    expect(parseSleepDuration("7d")).toBe(7 * DAY);
    expect(parseSleepDuration("1w")).toBe(7 * DAY);
    expect(parseSleepDuration("1d12h")).toBe(36 * HOUR);
    expect(DEFAULT_SCHEDULER_TICK_MS).toBe(30_000);

    for (const bad of [
      "",
      "   ",
      "0m",
      "0h30m",
      "-5m",
      "30",
      "1.5h",
      "24hours",
      "1h 30m",
      "10ms",
    ]) {
      let caught: unknown;
      try {
        parseSleepDuration(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LoredeskError);
      expect((caught as LoredeskError).code).toBe("INVALID_INPUT");
    }

    expect(validateSleepAfter(1)).toBe(1);
    expect(validateSleepAfter(200)).toBe(200);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateSleepAfter(bad)).toThrow(LoredeskError);
    }

    expect(validateSleepMaxOps(1)).toBe(1);
    expect(validateSleepMaxOps(50)).toBe(50);
    for (const bad of [0, -5, 2.2]) {
      expect(() => validateSleepMaxOps(bad)).toThrow(LoredeskError);
    }

    expect(validateSleepProtect("human")).toBe("human");
    expect(validateSleepProtect("none")).toBe("none");
    expect(() => validateSleepProtect("all")).toThrow(LoredeskError);
  });
});

describe("Scheduler", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("fires nothing by default when no triggers are configured", async () => {
    const clock = createFakeClock("2026-12-16T00:00:00.000Z");
    const desk = await openDesk({ path: ":memory:", clock });
    cleanups.push(() => desk.close());

    for (let i = 0; i < 10; i++) {
      await desk.changes.write("agent:writer", {
        id: `kb/doc-${i}`,
        type: "Note",
        body: `Body ${i}`,
      });
    }
    clock.advance(30 * DAY);

    const tick = await desk.scheduler.tick();
    expect(tick).toEqual({ abortedSleepIds: [], dueEmitted: false });
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toEqual([]);
  });

  it("fires sleep.due for --sleep-every using fake clock, avoids duplicates, and resets after sleep_begin + commit", async () => {
    const clock = createFakeClock("2026-12-16T00:00:00.000Z");
    const desk = await openDesk({
      path: ":memory:",
      clock,
      sleep: { every: "6h" },
    });
    cleanups.push(() => desk.close());
    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.changes.write("agent:writer", { id: "kb/a", type: "Note", body: "a" });

    // Before 6h -> nothing fires
    clock.advance(5 * HOUR + 59 * MINUTE);
    expect((await desk.scheduler.tick()).dueEmitted).toBe(false);
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toEqual([]);

    // At 6h -> fires sleep.due with reason='every'
    clock.advance(MINUTE);
    const due1 = await desk.scheduler.tick();
    expect(due1).toEqual({
      abortedSleepIds: [],
      dueEmitted: true,
      dueReason: "every",
      changesSince: 1,
      lastSleepAt: null,
    });
    const events1 = await desk.changes.listEvents({ kind: "sleep.due" });
    expect(events1).toHaveLength(1);
    expect(SleepDuePayloadSchema.parse(events1[0]?.payload)).toEqual({
      reason: "every",
      changes_since: 1,
      last_sleep_at: null,
    });

    // Repeated ticks do NOT emit duplicate sleep.due
    clock.advance(2 * HOUR);
    expect((await desk.scheduler.tick()).dueEmitted).toBe(false);
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toHaveLength(1);

    // Begin sleep -> consumes due state; while sleep is running, ticks never fire sleep.due
    const s1 = await desk.sleep.begin("agent:night", { lease_seconds: 12 * 3600 });
    clock.advance(7 * HOUR);
    expect((await desk.scheduler.tick()).dueEmitted).toBe(false);
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toHaveLength(1);

    // Commit sleep -> next due window starts from commit ended_at
    const endedAt = clock.now();
    await desk.sleep.end("agent:night", { sleep_id: s1.sleep_id, commit: true, summary: "Done" });
    expect((await desk.scheduler.tick()).dueEmitted).toBe(false);

    clock.advance(5 * HOUR);
    expect((await desk.scheduler.tick()).dueEmitted).toBe(false);

    clock.advance(HOUR);
    const due2 = await desk.scheduler.tick();
    expect(due2).toEqual({
      abortedSleepIds: [],
      dueEmitted: true,
      dueReason: "every",
      changesSince: 0,
      lastSleepAt: endedAt,
    });
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toHaveLength(2);
  });

  it("fires sleep.due for --sleep-after on non-sleep changes only and deduplicates across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-sched-restart-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const clock = createFakeClock("2026-12-16T08:00:00.000Z");
    const desk1 = await openDesk({
      path: dbPath,
      clock,
      sleep: { after: 3 },
    });
    await desk1.actors.grantRole("agent:night", "sleeper");

    await desk1.changes.write("agent:writer", { id: "kb/1", type: "Note", body: "1" });
    await desk1.changes.write("agent:writer", { id: "kb/2", type: "Note", body: "2" });
    expect((await desk1.scheduler.tick()).dueEmitted).toBe(false);

    await desk1.changes.write("agent:writer", { id: "kb/3", type: "Note", body: "3" });
    const due1 = await desk1.scheduler.tick();
    expect(due1).toEqual({
      abortedSleepIds: [],
      dueEmitted: true,
      dueReason: "after",
      changesSince: 3,
      lastSleepAt: null,
    });
    await desk1.close();

    // Reopen DB (simulating a server restart): durable due state prevents duplicate sleep.due
    clock.advance(10 * MINUTE);
    const desk2 = await openDesk({
      path: dbPath,
      clock,
      sleep: { after: 3 },
    });
    cleanups.push(() => desk2.close());

    expect((await desk2.scheduler.tick()).dueEmitted).toBe(false);
    expect(await desk2.changes.listEvents({ kind: "sleep.due" })).toHaveLength(1);

    // Run and commit sleep -> sleep's own change (kind='sleep') must NOT count toward --sleep-after
    const s = await desk2.sleep.begin("agent:night");
    await desk2.sleep.end("agent:night", { sleep_id: s.sleep_id, commit: true, summary: "Done" });
    expect((await desk2.scheduler.tick()).dueEmitted).toBe(false);

    // 2 non-sleep changes -> still below 3
    await desk2.changes.write("agent:writer", { id: "kb/4", type: "Note", body: "4" });
    await desk2.changes.write("agent:writer", { id: "kb/5", type: "Note", body: "5" });
    expect((await desk2.scheduler.tick()).dueEmitted).toBe(false);

    // 3rd non-sleep change -> fires sleep.due again
    await desk2.changes.write("agent:writer", { id: "kb/6", type: "Note", body: "6" });
    const due2 = await desk2.scheduler.tick();
    expect(due2.dueEmitted).toBe(true);
    expect(due2.dueReason).toBe("after");
    expect(due2.changesSince).toBe(3);
    expect(await desk2.changes.listEvents({ kind: "sleep.due" })).toHaveLength(2);
  });

  it("actively expires running sleeps whose lease elapsed, emits sleep.aborted, and enforces only one running sleep", async () => {
    const clock = createFakeClock("2026-12-16T08:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, sleep: { after: 1 } });
    cleanups.push(() => desk.close());

    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.actors.grantRole("agent:night-2", "sleeper");
    await desk.changes.write("agent:writer", { id: "kb/a", type: "Note", body: "a" });

    const s1 = await desk.sleep.begin("agent:night", { lease_seconds: 300 });
    // Second actor cannot begin while s1 is running
    await expect(desk.sleep.begin("agent:night-2")).rejects.toMatchObject({
      code: "SLEEP_RUNNING",
    });

    // Before expiry: tick neither aborts s1 nor emits sleep.due
    clock.advance(299_000);
    const before = await desk.scheduler.tick();
    expect(before).toEqual({ abortedSleepIds: [], dueEmitted: false });

    // At expiry: tick actively marks s1 aborted with ended_at, emits sleep.aborted,
    // and now evaluates triggers (firing sleep.due since after=1 is still met).
    clock.advance(1_000);
    const atExpiry = await desk.scheduler.tick();
    expect(atExpiry.abortedSleepIds).toEqual([s1.sleep_id]);
    expect(atExpiry.dueEmitted).toBe(true);
    expect(atExpiry.dueReason).toBe("after");

    const s1Row = await storage.get<{ state: string; ended_at: string | null }>(
      "SELECT state, ended_at FROM sleeps WHERE id = ?",
      [s1.sleep_id],
    );
    expect(s1Row).toEqual({ state: "aborted", ended_at: clock.now() });

    const abortEvents = await desk.changes.listEvents({ kind: "sleep.aborted" });
    expect(abortEvents).toHaveLength(1);
    expect(abortEvents[0]?.payload).toEqual({
      sleep_id: s1.sleep_id,
      reason: "lease_expired",
    });

    // Now a second sleeper can begin cleanly
    const s2 = await desk.sleep.begin("agent:night-2");
    expect(s2.sleep_id).toBeGreaterThan(s1.sleep_id);
  });

  it("starts and stops background interval timer and Desk.close() stops it", async () => {
    const clock = createFakeClock("2026-12-16T08:00:00.000Z");
    const desk = await openDesk({
      path: ":memory:",
      clock,
      sleep: { after: 1 },
      schedulerTickMs: 25,
    });
    await desk.changes.write("agent:writer", { id: "kb/a", type: "Note", body: "a" });

    expect(desk.scheduler.isRunning()).toBe(false);
    desk.scheduler.start();
    expect(desk.scheduler.isRunning()).toBe(true);

    // Wait briefly for the timer to tick at least once
    await new Promise((r) => setTimeout(r, 80));
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toHaveLength(1);

    await desk.close();
    expect(desk.scheduler.isRunning()).toBe(false);
  });

  it("plumbs max_ops and protect onto the sleeps row and respects protect='none' while keeping draft protection", async () => {
    const clock = createFakeClock("2026-12-16T08:00:00.000Z");
    const desk = await openDesk({
      path: ":memory:",
      clock,
      sleep: { maxOps: 2, protect: "none" },
    });
    cleanups.push(() => desk.close());

    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.changes.write("human:patryk", {
      id: "kb/human",
      type: "Policy",
      body: "Human authored",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/draft",
      type: "Note",
      body: "Draft wip",
      status: "draft",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/agent1",
      type: "Note",
      body: "Agent 1",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "kb/agent2",
      type: "Note",
      body: "Agent 2",
      status: "published",
    });

    const sleep = await desk.sleep.begin("agent:night");
    expect(sleep.limits).toEqual({ max_ops: 2, protect: "none" });
    const row = await desk.storage.get<{ max_ops: number; protect: string }>(
      "SELECT max_ops, protect FROM sleeps WHERE id = ?",
      [sleep.sleep_id],
    );
    expect(row).toEqual({ max_ops: 2, protect: "none" });

    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        // Human protection disabled -> rewritten directly (not drafted)
        {
          op: "rewrite",
          id: "kb/human",
          expected_version: 1,
          body: "Updated directly",
          why: "protect=none allows direct edit",
        },
        // Draft protection ALWAYS stays enforced even with protect='none'
        {
          op: "rewrite",
          id: "kb/draft",
          expected_version: 1,
          body: "Blocked draft edit",
          why: "should be rejected",
        },
        // 2nd staged op consumes max_ops=2
        { op: "salience", id: "kb/agent1", value: 0.8 },
        // 3rd staged op hits OP_LIMIT (max_ops=2)
        { op: "salience", id: "kb/agent2", value: 0.9 },
      ],
    });
    expect(applied.staged).toBe(2);
    expect(applied.drafted).toBeUndefined();
    expect(applied.ops_left).toBe(0);
    expect(applied.rejected.map((r) => [r.index, r.code])).toEqual([
      [1, "DRAFT_PROTECTED"],
      [3, "OP_LIMIT"],
    ]);

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Limits check",
    });
    expect(ended.state).toBe("committed");
    expect((await desk.changes.read({ ids: ["kb/human"] })).concepts[0]?.status).toBe("published");
    expect((await desk.changes.read({ ids: ["kb/draft"] })).concepts[0]?.body).toBe("Draft wip");

    // Verify standalone Scheduler constructor works directly too
    const standalone = new Scheduler({ storage: desk.storage, clock });
    expect(standalone.isRunning()).toBe(false);
  });
});
