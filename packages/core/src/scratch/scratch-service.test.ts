import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isLoredeskError } from "../errors.js";
import { InboxService } from "../tasks/inbox-service.js";
import { TaskService } from "../tasks/task-service.js";
import { createTestDesk, errorCode, type TestDesk } from "../testing.js";
import {
  DEFAULT_SCRATCH_MAX_BYTES,
  DEFAULT_SCRATCH_MAX_KEYS,
  parseTtl,
  ScratchService,
} from "./scratch-service.js";

const AGENT = "agent:sales";
const OTHER = "agent:ops";
const HUMAN = "human:patryk";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let desk: TestDesk;
let scratch: ScratchService;
let tasks: TaskService;

beforeEach(async () => {
  desk = await createTestDesk("2026-12-15T22:00:00.000Z");
  scratch = new ScratchService({ storage: desk.storage, clock: desk.clock });
  tasks = new TaskService({ changes: desk.changes });
});

afterEach(async () => {
  vi.useRealTimers();
  await desk.storage.close();
});

describe("parseTtl", () => {
  it("parses single and compound duration strings", () => {
    expect(parseTtl("30s")).toBe(30 * SEC);
    expect(parseTtl("15m")).toBe(15 * MIN);
    expect(parseTtl("12h")).toBe(12 * HOUR);
    expect(parseTtl("2d")).toBe(2 * DAY);
    expect(parseTtl("1w")).toBe(7 * DAY);
    expect(parseTtl("1d12h30m")).toBe(DAY + 12 * HOUR + 30 * MIN);
  });

  it("rejects empty, zero, negative, overflow and unknown units with INVALID_ARGUMENT", () => {
    for (const bad of [
      "",
      "0s",
      "0d",
      "-5m",
      "10",
      "2y",
      "1.5h",
      "12h ",
      "abc",
      "99999999999999999999w",
    ]) {
      let caught: unknown;
      try {
        parseTtl(bad);
      } catch (error) {
        caught = error;
      }
      expect(isLoredeskError(caught) && caught.code).toBe("INVALID_ARGUMENT");
    }
  });
});

describe("scratch operations (agent scope)", () => {
  it("sets, gets, updates, lists and deletes JSON values without versioning", async () => {
    const set = await scratch.scratch(AGENT, {
      op: "set",
      key: "acme_notes",
      value: { step: 2, discount: 0.12, flags: [true, false, null, 0, ""] },
    });
    expect(set).toEqual({
      key: "acme_notes",
      value: { step: 2, discount: 0.12, flags: [true, false, null, 0, ""] },
      expires_at: "2026-12-22T22:00:00.000Z",
      usage: {
        bytes: set.usage.bytes,
        keys: 1,
        max_bytes: DEFAULT_SCRATCH_MAX_BYTES,
        max_keys: DEFAULT_SCRATCH_MAX_KEYS,
      },
    });
    expect(set.usage.bytes).toBeGreaterThan(0);

    const got = await scratch.scratch(AGENT, { op: "get", key: "acme_notes" });
    expect(got).toEqual(set);

    // Updating an existing key keeps key count at 1 and refreshes updated_at / expires_at.
    desk.clock.advance(HOUR);
    const updated = await scratch.scratch(AGENT, {
      op: "set",
      key: "acme_notes",
      value: null,
      ttl: "2d",
    });
    expect(updated.value).toBeNull();
    expect(updated.expires_at).toBe("2026-12-17T23:00:00.000Z");
    expect(updated.usage.keys).toBe(1);

    await scratch.scratch(AGENT, { op: "set", key: "alpha", value: "żółć 🚀" });
    const listed = await scratch.scratch(AGENT, { op: "list" });
    expect(listed.keys).toEqual([
      {
        key: "acme_notes",
        updated_at: "2026-12-15T23:00:00.000Z",
        expires_at: "2026-12-17T23:00:00.000Z",
      },
      {
        key: "alpha",
        updated_at: "2026-12-15T23:00:00.000Z",
        expires_at: "2026-12-22T23:00:00.000Z",
      },
    ]);
    expect(listed.usage.keys).toBe(2);
    // Multibyte UTF-8 byte count in SQL matches JS TextEncoder calculation.
    const expectedBytes =
      new TextEncoder().encode("acme_notes").byteLength +
      new TextEncoder().encode("null").byteLength +
      new TextEncoder().encode("alpha").byteLength +
      new TextEncoder().encode(JSON.stringify("żółć 🚀")).byteLength;
    expect(listed.usage.bytes).toBe(expectedBytes);

    const deleted = await scratch.scratch(AGENT, { op: "delete", key: "acme_notes" });
    expect(deleted.key).toBe("acme_notes");
    expect(deleted.usage.keys).toBe(1);
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "get", key: "acme_notes" }))).toBe(
      "NOT_FOUND",
    );
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "delete", key: "acme_notes" }))).toBe(
      "NOT_FOUND",
    );

    // Scratch is outside OKF and never versioned.
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM concepts")).toEqual({ n: 0 });
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM changes")).toEqual({ n: 0 });
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM events")).toEqual({ n: 0 });
  });

  it("validates actor, key and value inputs", async () => {
    expect(await errorCode(() => scratch.scratch("bad-actor", { op: "list" }))).toBe("INVALID_ID");
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "get" }))).toBe("INVALID_ID");
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "get", key: "" }))).toBe(
      "INVALID_ID",
    );
    expect(
      await errorCode(() => scratch.scratch(AGENT, { op: "set", key: "a".repeat(201), value: 1 })),
    ).toBe("INVALID_ID");
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "delete", key: "a\0b" }))).toBe(
      "INVALID_ID",
    );
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "set", key: "x" }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(
      await errorCode(() =>
        scratch.scratch(AGENT, { op: "set", key: "x", value: () => undefined }),
      ),
    ).toBe("INVALID_ARGUMENT");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      await errorCode(() => scratch.scratch(AGENT, { op: "set", key: "x", value: circular })),
    ).toBe("INVALID_ARGUMENT");
    expect(
      await errorCode(() => scratch.scratch(AGENT, { op: "set", key: "x", value: 1, ttl: "bad" })),
    ).toBe("INVALID_ARGUMENT");
    expect(
      await errorCode(() =>
        scratch.scratch(AGENT, { op: "set", key: "x", value: 1, ttl: "1000000000000w" }),
      ),
    ).toBe("INVALID_ARGUMENT");
  });
});

describe("actor isolation", () => {
  it("hides an actor's agent and task scratch from every other actor", async () => {
    const { id: taskId } = await tasks.taskCreate(HUMAN, { title: "Shared task", body: "" });
    await scratch.scratch(AGENT, { op: "set", key: "secret", value: "agent-only" });
    await scratch.scratch(AGENT, {
      op: "set",
      key: "plan",
      value: { draft: "12%" },
      task: taskId,
    });

    // Another actor cannot get, list or delete AGENT's keys in either scope.
    expect(await errorCode(() => scratch.scratch(OTHER, { op: "get", key: "secret" }))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(() => scratch.scratch(OTHER, { op: "get", key: "plan", task: taskId })),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(() => scratch.scratch(OTHER, { op: "delete", key: "plan", task: taskId })),
    ).toBe("NOT_FOUND");
    expect((await scratch.scratch(OTHER, { op: "list" })).keys).toEqual([]);
    expect((await scratch.scratch(OTHER, { op: "list", task: taskId })).keys).toEqual([]);

    // Claiming the same task as OTHER does not leak AGENT's task scratch.
    const otherClaim = await tasks.taskClaim(OTHER, { id: taskId });
    expect(otherClaim.scratch).toEqual({});

    // Releasing and claiming as AGENT returns AGENT's task scratch only.
    await tasks.taskUpdate(OTHER, { id: taskId, state: "open" });
    const agentClaim = await tasks.taskClaim(AGENT, { id: taskId });
    expect(agentClaim.scratch).toEqual({ plan: { draft: "12%" } });
  });
});

describe("task scope and agent asks human scenario", () => {
  it("preserves working state in task scope across blocking and returns it on task_claim", async () => {
    const inbox = new InboxService({ storage: desk.storage, clock: desk.clock });
    const { id: quote } = await tasks.taskCreate(HUMAN, {
      title: "Send ACME quote",
      body: "",
      assignee: AGENT,
    });
    const firstClaim = await tasks.taskClaim(AGENT, { id: quote });
    expect(firstClaim.scratch).toEqual({});

    const cursor = (await inbox.orient(AGENT)).inbox_cursor;

    // Agent saves task-scoped working state and an unrelated agent-scoped note before blocking.
    const workingState = {
      customer: "ACME",
      quote_id: "customers/acme/quote-2026-12",
      requested_discount: 0.12,
      line_items: [{ sku: "PRO", qty: 10 }],
    };
    const saved = await scratch.scratch(AGENT, {
      op: "set",
      task: quote,
      key: "working_state",
      value: workingState,
    });
    expect(saved.expires_at).toBeUndefined();
    await scratch.scratch(AGENT, {
      op: "set",
      task: quote,
      key: "step",
      value: "awaiting_discount_approval",
    });
    await scratch.scratch(AGENT, {
      op: "set",
      key: "ephemeral_note",
      value: "should expire before human replies",
    });

    // Agent asks the human, blocking its own task.
    const ask = await tasks.taskCreate(AGENT, {
      title: "Approve 12% discount for ACME",
      body: "Our policy caps discounts at 10% without approval.",
      assignee: HUMAN,
      blocks: quote,
      priority: 1,
    });
    expect(ask.blocked_parent).toBe(quote);

    // 10 days later (longer than the 7-day agent TTL), the human answers.
    desk.clock.advance(10 * DAY);
    await tasks.taskClaim(HUMAN, { id: ask.id });
    await tasks.taskUpdate(HUMAN, {
      id: ask.id,
      state: "done",
      result: "Approved, 12% is fine.",
    });

    // Agent wakes up from inbox and re-claims its task.
    const feed = await inbox.inbox(AGENT, { since: cursor });
    expect(feed.events.some((e) => e.kind === "task.unblocked" && e.concept_id === quote)).toBe(
      true,
    );

    const resumed = await tasks.taskClaim(AGENT);
    expect(resumed.task.id).toBe(quote);
    expect(resumed.scratch).toEqual({
      step: "awaiting_discount_approval",
      working_state: workingState,
    });

    // The agent-scoped note expired after 7 days, while the task-scoped notes survived.
    expect(
      await errorCode(() => scratch.scratch(AGENT, { op: "get", key: "ephemeral_note" })),
    ).toBe("NOT_FOUND");
    expect(
      (await scratch.scratch(AGENT, { op: "list", task: quote })).keys?.map((k) => k.key),
    ).toEqual(["step", "working_state"]);
  });

  it("validates task existence, rejects ttl in task scope, and isolates tasks", async () => {
    expect(
      await errorCode(() =>
        scratch.scratch(AGENT, { op: "set", task: "tasks/t-aaaaaa", key: "k", value: 1 }),
      ),
    ).toBe("NOT_FOUND");

    const { id: t1 } = await tasks.taskCreate(HUMAN, { title: "t1", body: "" });
    const { id: t2 } = await tasks.taskCreate(HUMAN, { title: "t2", body: "" });

    expect(
      await errorCode(() =>
        scratch.scratch(AGENT, { op: "set", task: t1, key: "k", value: 1, ttl: "1h" }),
      ),
    ).toBe("INVALID_ARGUMENT");

    await scratch.scratch(AGENT, { op: "set", key: "k", value: "agent" });
    await scratch.scratch(AGENT, { op: "set", task: t1, key: "k", value: "task-1" });
    await scratch.scratch(AGENT, { op: "set", task: t2, key: "k", value: "task-2" });
    await scratch.scratch(AGENT, { op: "set", task: t1, key: "__proto__", value: { safe: true } });

    expect((await scratch.scratch(AGENT, { op: "get", key: "k" })).value).toBe("agent");
    expect((await scratch.scratch(AGENT, { op: "get", task: t1, key: "k" })).value).toBe("task-1");
    expect((await scratch.scratch(AGENT, { op: "get", task: t2, key: "k" })).value).toBe("task-2");

    const claim1 = await tasks.taskClaim(AGENT, { id: t1 });
    expect(claim1.scratch.k).toBe("task-1");
    expect(Object.hasOwn(claim1.scratch, "__proto__")).toBe(true);
    expect(({} as { safe?: boolean }).safe).toBeUndefined();

    const claim2 = await tasks.taskClaim(AGENT, { id: t2 });
    expect(claim2.scratch).toEqual({ k: "task-2" });
  });

  it("keeps task-scoped scratch after done and cancel for as long as the task exists", async () => {
    const { id: doneTask } = await tasks.taskCreate(HUMAN, {
      title: "Finish me",
      body: "",
      assignee: AGENT,
    });
    const { id: cancelTask } = await tasks.taskCreate(HUMAN, {
      title: "Cancel me",
      body: "",
      assignee: AGENT,
    });

    await scratch.scratch(AGENT, {
      op: "set",
      task: doneTask,
      key: "summary",
      value: { step: "final" },
    });
    await scratch.scratch(AGENT, {
      op: "set",
      task: cancelTask,
      key: "notes",
      value: "abandoned draft",
    });

    await tasks.taskClaim(AGENT, { id: doneTask });
    await tasks.taskUpdate(AGENT, { id: doneTask, state: "done", result: "Shipped." });
    await tasks.taskUpdate(AGENT, { id: cancelTask, state: "cancelled" });

    // Advance time well past the 7-day agent TTL and sweep; task-scoped scratch survives.
    desk.clock.advance(30 * DAY);
    expect(await scratch.sweep()).toBe(0);

    expect(
      (await scratch.scratch(AGENT, { op: "get", task: doneTask, key: "summary" })).value,
    ).toEqual({ step: "final" });
    expect(
      (await scratch.scratch(AGENT, { op: "list", task: doneTask })).keys?.map((k) => k.key),
    ).toEqual(["summary"]);
    expect(
      (await scratch.scratch(AGENT, { op: "get", task: cancelTask, key: "notes" })).value,
    ).toBe("abandoned draft");
    expect(
      (await scratch.scratch(AGENT, { op: "list", task: cancelTask })).keys?.map((k) => k.key),
    ).toEqual(["notes"]);
  });
});

describe("TTL expiry, lazy purge and periodic sweep", () => {
  it("expires agent keys at their TTL and purges them lazily on access", async () => {
    await scratch.scratch(AGENT, { op: "set", key: "short", value: 1, ttl: "12h" });
    await scratch.scratch(AGENT, { op: "set", key: "default", value: 2 });

    desk.clock.advance(12 * HOUR - 1);
    expect((await scratch.scratch(AGENT, { op: "get", key: "short" })).value).toBe(1);

    // Exact expiry boundary: get throws NOT_FOUND and persists the lazy purge.
    desk.clock.advance(1);
    expect(await errorCode(() => scratch.scratch(AGENT, { op: "get", key: "short" }))).toBe(
      "NOT_FOUND",
    );
    const remaining = await desk.storage.all<{ key: string }>(
      "SELECT key FROM scratch WHERE actor = ? ORDER BY key",
      [AGENT],
    );
    expect(remaining.map((r) => r.key)).toEqual(["default"]);

    // Default 7-day TTL expires at exactly 7 days.
    desk.clock.advance(7 * DAY - 12 * HOUR - 1);
    expect((await scratch.scratch(AGENT, { op: "get", key: "default" })).value).toBe(2);
    desk.clock.advance(1);
    const listed = await scratch.scratch(AGENT, { op: "list" });
    expect(listed.keys).toEqual([]);
    expect(listed.usage).toMatchObject({ keys: 0, bytes: 0 });
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM scratch")).toEqual({ n: 0 });
  });

  it("sweep purges expired rows across all actors without touching task scope", async () => {
    const { id: taskId } = await tasks.taskCreate(HUMAN, { title: "Keep", body: "" });
    await scratch.scratch(AGENT, { op: "set", key: "a1", value: 1, ttl: "1h" });
    await scratch.scratch(AGENT, { op: "set", key: "a2", value: 2, ttl: "5h" });
    await scratch.scratch(AGENT, { op: "set", task: taskId, key: "t1", value: "stay" });
    await scratch.scratch(OTHER, { op: "set", key: "o1", value: 3, ttl: "2h" });

    expect(await scratch.sweep()).toBe(0);

    desk.clock.advance(2 * HOUR);
    expect(await scratch.sweep()).toBe(2);

    const rows = await desk.storage.all<{ actor: string; scope: string; key: string }>(
      "SELECT actor, scope, key FROM scratch ORDER BY actor, scope, key",
    );
    expect(rows).toEqual([
      { actor: AGENT, scope: "agent", key: "a2" },
      { actor: AGENT, scope: "task", key: "t1" },
    ]);

    desk.clock.advance(30 * DAY);
    expect(await scratch.sweep()).toBe(1);
    expect(await desk.storage.all("SELECT key FROM scratch")).toEqual([{ key: "t1" }]);
  });

  it("startSweep runs periodically and stops cleanly", async () => {
    vi.useFakeTimers();
    await scratch.scratch(AGENT, { op: "set", key: "soon", value: 1, ttl: "30m" });

    // Track in-flight async sweep() promises so async storage backends (e.g. PostgreSQL)
    // finish their DELETE before we assert on the table state.
    const sweepCalls: Promise<number>[] = [];
    const origSweep = scratch.sweep.bind(scratch);
    vi.spyOn(scratch, "sweep").mockImplementation(() => {
      const p = origSweep();
      sweepCalls.push(p);
      return p;
    });

    const stop = scratch.startSweep({ intervalMs: 60_000 });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweepCalls).toHaveLength(1);
      await Promise.all(sweepCalls);
      expect(await desk.storage.get("SELECT COUNT(*) AS n FROM scratch")).toEqual({ n: 1 });

      desk.clock.advance(30 * MIN);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweepCalls).toHaveLength(2);
      await Promise.all(sweepCalls);
      expect(await desk.storage.get("SELECT COUNT(*) AS n FROM scratch")).toEqual({ n: 0 });
    } finally {
      stop();
    }

    // After stop(), advancing timers does not sweep new expired rows.
    await scratch.scratch(AGENT, { op: "set", key: "after_stop", value: 1, ttl: "1m" });
    desk.clock.advance(2 * MIN);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweepCalls).toHaveLength(2);
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM scratch")).toEqual({ n: 1 });
  });
});

describe("quotas (SCRATCH_QUOTA)", () => {
  it("enforces the default 500-key quota per actor across both scopes", async () => {
    const { id: taskId } = await tasks.taskCreate(HUMAN, { title: "Quota task", body: "" });

    // Fill 499 keys in agent scope + 1 in task scope = 500 keys.
    for (let i = 0; i < 499; i++) {
      await scratch.scratch(AGENT, {
        op: "set",
        key: `k${i}`,
        value: i,
        ttl: i === 0 ? "1h" : "7d",
      });
    }
    const atLimit = await scratch.scratch(AGENT, {
      op: "set",
      task: taskId,
      key: "task_key",
      value: true,
    });
    expect(atLimit.usage.keys).toBe(500);
    expect(atLimit.usage.max_keys).toBe(500);

    // 501st key fails with SCRATCH_QUOTA.
    expect(
      await errorCode(() => scratch.scratch(AGENT, { op: "set", key: "k500", value: 500 })),
    ).toBe("SCRATCH_QUOTA");

    // Updating an existing key at the 500-key limit still succeeds.
    const updated = await scratch.scratch(AGENT, { op: "set", key: "k1", value: "updated" });
    expect(updated.usage.keys).toBe(500);

    // Another actor has its own independent quota.
    const other = await scratch.scratch(OTHER, { op: "set", key: "mine", value: 1 });
    expect(other.usage.keys).toBe(1);

    // Letting one key expire frees its slot lazily on the next set.
    desk.clock.advance(HOUR);
    const afterExpiry = await scratch.scratch(AGENT, { op: "set", key: "k500", value: 500 });
    expect(afterExpiry.usage.keys).toBe(500);
  });

  it("enforces the default 1 MiB byte quota per actor across both scopes", async () => {
    const { id: taskId } = await tasks.taskCreate(HUMAN, { title: "Big task", body: "" });
    const halfMiB = "a".repeat(512 * 1024);

    const first = await scratch.scratch(AGENT, { op: "set", key: "a", value: halfMiB });
    // JSON string adds 2 quote bytes + 1 key byte = 512 KiB + 3 bytes.
    expect(first.usage.bytes).toBe(512 * 1024 + 3);
    expect(first.usage.max_bytes).toBe(1024 * 1024);

    // A second 512 KiB value pushes total over 1 MiB -> SCRATCH_QUOTA.
    expect(
      await errorCode(() =>
        scratch.scratch(AGENT, { op: "set", task: taskId, key: "b", value: halfMiB }),
      ),
    ).toBe("SCRATCH_QUOTA");

    // Filling to the exact 1 MiB byte boundary succeeds.
    const remaining = DEFAULT_SCRATCH_MAX_BYTES - first.usage.bytes;
    // Key "b" (1 byte) + JSON quotes (2 bytes) + payload = remaining.
    const exactFill = "b".repeat(remaining - 3);
    const full = await scratch.scratch(AGENT, {
      op: "set",
      task: taskId,
      key: "b",
      value: exactFill,
    });
    expect(full.usage.bytes).toBe(DEFAULT_SCRATCH_MAX_BYTES);

    // Even 1 more byte fails with SCRATCH_QUOTA, leaving existing data intact.
    expect(
      await errorCode(() =>
        scratch.scratch(AGENT, { op: "set", task: taskId, key: "b", value: `${exactFill}x` }),
      ),
    ).toBe("SCRATCH_QUOTA");
    expect((await scratch.scratch(AGENT, { op: "get", task: taskId, key: "b" })).value).toBe(
      exactFill,
    );

    // Replacing an existing key with a smaller value succeeds even when full.
    const shrunk = await scratch.scratch(AGENT, {
      op: "set",
      task: taskId,
      key: "b",
      value: "tiny",
    });
    expect(shrunk.usage.bytes).toBe(first.usage.bytes + 1 + 6);
  });
});
