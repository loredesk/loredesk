import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AclService, createAclView } from "../acl/index.js";
import { createDesk } from "../desk.js";
import { conceptToDocument, parseConceptFile, serializeConceptFile } from "../frontmatter.js";
import { importFiles } from "../okf/import.js";
import { parseTaskNamespace } from "../okf/namespaces.js";
import type { ImportWarning } from "../okf/types.js";
import { jsonExtractText } from "../storage/dialect.js";
import { createTestDesk, errorCode, type TestDesk } from "../testing.js";
import { InboxService } from "./inbox-service.js";
import { ProjectService } from "./project-service.js";
import { decodeTaskListCursor, encodeTaskListCursor, TaskService } from "./task-service.js";
import { MAX_SORT_ORDER, MIN_SORT_ORDER } from "./types.js";

const AGENT = "agent:sales";
const OTHER = "agent:ops";
const HUMAN = "human:patryk";
const MIN = 60_000;

let desk: TestDesk;
let tasks: TaskService;
let projects: ProjectService;
beforeEach(async () => {
  desk = await createTestDesk("2026-12-15T22:00:00.000Z");
  tasks = new TaskService({ changes: desk.changes });
  projects = new ProjectService({ changes: desk.changes });
});
afterEach(async () => {
  await desk.storage.close();
});

async function task(id: string) {
  const [concept] = (await desk.changes.read({ ids: [id] })).concepts;
  if (!concept?.task) throw new Error(`no task ${id}`);
  return concept.task;
}

async function eventKinds(): Promise<string[]> {
  const rows = await desk.storage.all<{ kind: string }>(
    "SELECT kind FROM events WHERE kind <> 'concept.written' ORDER BY seq",
  );
  return rows.map((r) => r.kind);
}

describe("task_create", () => {
  it("creates an open Task concept with task fields", async () => {
    await projects.projectCreate(HUMAN, { slug: "acme-q1-deal", title: "ACME", goal: "" });
    const created = await tasks.taskCreate(AGENT, {
      title: "Draft quote",
      body: "Use the [pricing](../company/pricing.md).",
      project: "projects/acme-q1-deal",
      assignee: OTHER,
      priority: 1,
      due: "2026-12-17",
      tags: ["sales"],
      refs: [{ type: "doc", url: "https://x.y/quote" }],
    });
    expect(created).toEqual({
      id: expect.stringMatching(/^tasks\/t-[a-z2-7]{6}$/),
      state: "open",
      ready: true,
    });
    const [concept] = (await desk.changes.read({ ids: [created.id] })).concepts;
    expect(concept).toMatchObject({
      type: "Task",
      title: "Draft quote",
      tags: ["sales"],
      links: ["company/pricing"],
      task: {
        kind: "task",
        state: "open",
        assignee: OTHER,
        created_by: AGENT,
        project: "projects/acme-q1-deal",
        priority: 1,
        due: "2026-12-17",
        refs: [{ type: "doc", url: "https://x.y/quote" }],
        depends_on: [],
        ready: true,
      },
    });
    expect(await eventKinds()).toEqual(["project.created", "task.created", "task.assigned"]);
  });

  it("validates project, kind, blocks and actors", async () => {
    expect(
      await errorCode(() =>
        tasks.taskCreate(AGENT, { title: "x", body: "", project: "projects/none" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(() => tasks.taskCreate(AGENT, { title: "x", body: "", kind: "epic" })),
    ).toBe("INVALID_KIND");
    expect(
      await errorCode(() =>
        tasks.taskCreate(AGENT, { title: "x", body: "", blocks: "tasks/t-aaaaaa" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(() => tasks.taskCreate(AGENT, { title: "x", body: "", assignee: "patryk" })),
    ).toBe("INVALID_ID");
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM tasks")).toEqual({ n: 0 });
  });
});

describe("task_claim", () => {
  it("two racing claimers on one task: exactly one wins", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "Only one", body: "" });
    const results = await Promise.allSettled([
      tasks.taskClaim(AGENT, { id }),
      tasks.taskClaim(OTHER, { id }),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won.length).toBe(1);
    expect(lost.length).toBe(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({ code: "LEASE_HELD" });
    expect((await task(id)).lease_owner).toBe(AGENT);
  });

  it("two racing queue claimers with one task: the other gets NOTHING_TO_CLAIM", async () => {
    await tasks.taskCreate(HUMAN, { title: "Only one", body: "" });
    const results = await Promise.allSettled([tasks.taskClaim(AGENT), tasks.taskClaim(OTHER)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "NOTHING_TO_CLAIM" });
  });

  it("hands out the next best task: priority, due, mine first, oldest", async () => {
    const low = await tasks.taskCreate(HUMAN, { title: "low", body: "", priority: 3 });
    desk.clock.advance(MIN);
    const late = await tasks.taskCreate(HUMAN, {
      title: "late",
      body: "",
      priority: 1,
      due: "2027-01-10",
    });
    const soon = await tasks.taskCreate(HUMAN, {
      title: "soon",
      body: "",
      priority: 1,
      due: "2026-12-20",
    });
    const anyone = await tasks.taskCreate(HUMAN, { title: "anyone", body: "", priority: 2 });
    const mine = await tasks.taskCreate(HUMAN, {
      title: "mine",
      body: "",
      priority: 2,
      assignee: AGENT,
    });
    await tasks.taskCreate(HUMAN, { title: "not mine", body: "", priority: 0, assignee: OTHER });
    const order: string[] = [];
    for (let i = 0; i < 5; i++) order.push((await tasks.taskClaim(AGENT)).task.id);
    expect(order).toEqual([soon.id, late.id, mine.id, anyone.id, low.id]);
    expect(await errorCode(() => tasks.taskClaim(AGENT))).toBe("NOTHING_TO_CLAIM");
  });

  it("returns the task with lease and enforces assignment", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "For ops", body: "", assignee: OTHER });
    expect(await errorCode(() => tasks.taskClaim(AGENT, { id }))).toBe("NOT_ASSIGNED_TO_YOU");
    const claim = await tasks.taskClaim(OTHER, { id, lease_seconds: 600 });
    expect(claim.task.task).toMatchObject({
      state: "claimed",
      lease_owner: OTHER,
      lease_until: "2026-12-15T22:10:00.000Z",
    });
    expect(claim.context).toEqual([]);
    expect(claim.scratch).toEqual({});
    // Re-claiming your own task renews the lease without a new revision.
    desk.clock.advance(5 * MIN);
    const again = await tasks.taskClaim(OTHER, { id });
    expect(again.task.task.lease_until).toBe("2026-12-15T22:20:00.000Z");
    expect(again.task.version).toBe(2);
    expect(await errorCode(() => tasks.taskClaim(OTHER, { id: "tasks/t-zzzzzz" }))).toBe(
      "NOT_FOUND",
    );
  });

  it("caps leases at 7200 seconds", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "x", body: "" });
    const claim = await tasks.taskClaim(AGENT, { id, lease_seconds: 999_999 });
    expect(claim.task.task.lease_until).toBe("2026-12-16T00:00:00.000Z");
  });
});

describe("task_claim context", () => {
  it("returns linked concepts in link order, skipping broken links", async () => {
    await desk.changes.write(HUMAN, {
      id: "company/pricing",
      type: "Policy",
      body: "Prices",
      title: "Pricing",
    });
    await desk.changes.write(HUMAN, {
      id: "customers/acme",
      type: "Customer",
      body: "ACME",
      title: "ACME",
    });
    await desk.changes.write(HUMAN, { id: "company/discounts", type: "Policy", body: "Max 10%" });
    const { id } = await tasks.taskCreate(HUMAN, {
      title: "Quote",
      body: [
        "For [ACME](../customers/acme.md), see [discounts](../company/discounts.md)",
        "and the [old sheet](../company/sheet.md) plus [pricing](../company/pricing.md).",
        "Again: [ACME](../customers/acme.md). External: [x](https://example.com).",
      ].join("\n"),
    });
    const claim = await tasks.taskClaim(AGENT, { id });
    expect(claim.task.links).toEqual([
      "customers/acme",
      "company/discounts",
      "company/sheet",
      "company/pricing",
    ]);
    expect(claim.context.map((c) => c.id)).toEqual([
      "customers/acme",
      "company/discounts",
      "company/pricing",
    ]);
    expect(claim.context[0]).toMatchObject({
      type: "Customer",
      body: "ACME",
      title: "ACME",
      version: 1,
    });
  });

  it("caps context at 10 concepts", async () => {
    const links: string[] = [];
    for (let i = 0; i < 12; i++) {
      await desk.changes.write(HUMAN, { id: `notes/n${i}`, type: "Note", body: "" });
      links.push(`[n${i}](../notes/n${i}.md)`);
    }
    const { id } = await tasks.taskCreate(HUMAN, { title: "Many", body: links.join(" ") });
    const claim = await tasks.taskClaim(AGENT, { id });
    expect(claim.context.map((c) => c.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `notes/n${i}`),
    );
  });

  it("orders claim context by link weight desc, then body link order, preserving the 10-concept cap", async () => {
    const links: string[] = [];
    for (let i = 0; i < 12; i++) {
      await desk.changes.write(HUMAN, { id: `notes/w${i}`, type: "Note", body: `Body ${i}` });
      links.push(`[w${i}](../notes/w${i}.md)`);
    }
    const { id } = await tasks.taskCreate(HUMAN, {
      title: "Weighted context",
      body: links.join(" "),
    });

    await desk.changes.transact(HUMAN, "sleep", "weight task links", async (scope) => {
      await scope.setLinkMetadata(id, "notes/w11", 0.95, null);
      await scope.setLinkMetadata(id, "notes/w10", 0.85, null);
      await scope.setLinkMetadata(id, "notes/w3", 0.85, null);
      await scope.setLinkMetadata(id, "notes/w0", 0.1, null);
    });

    const claim = await tasks.taskClaim(AGENT, { id });
    // w11 (0.95), then tie at 0.85 preserving body order (w3 before w10), then remaining 0.5 in body order
    expect(claim.context).toHaveLength(10);
    expect(claim.context.map((c) => c.id)).toEqual([
      "notes/w11",
      "notes/w3",
      "notes/w10",
      "notes/w1",
      "notes/w2",
      "notes/w4",
      "notes/w5",
      "notes/w6",
      "notes/w7",
      "notes/w8",
    ]);
    // task.links itself retains original body link order
    expect(claim.task.links[0]).toBe("notes/w0");
  });
});

describe("leases", () => {
  it("expire after 15 minutes and are checked on every read path", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "x", body: "" });
    await tasks.taskClaim(AGENT, { id });
    desk.clock.advance(14 * MIN);
    expect(await errorCode(() => tasks.taskClaim(OTHER, { id }))).toBe("LEASE_HELD");
    expect((await task(id)).state).toBe("claimed");
    desk.clock.advance(2 * MIN);
    // read shows the expiry before anything is written
    expect(await task(id)).toMatchObject({ state: "open" });
    expect((await task(id)).lease_owner).toBeUndefined();
    const claim = await tasks.taskClaim(OTHER, { id });
    expect(claim.task.task.lease_owner).toBe(OTHER);
    expect(await eventKinds()).toEqual([
      "task.created",
      "task.claimed",
      "lease.expired",
      "task.claimed",
    ]);
    const expiry = await desk.storage.get(
      "SELECT actor, kind, message FROM changes WHERE message = 'lease expired'",
    );
    expect(expiry).toEqual({ actor: null, kind: "task", message: "lease expired" });
  });

  it("can be extended by the holder only", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "x", body: "" });
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, extend_lease_seconds: 60 }))).toBe(
      "INVALID_TRANSITION",
    );
    await tasks.taskClaim(AGENT, { id });
    expect(await errorCode(() => tasks.taskUpdate(OTHER, { id, extend_lease_seconds: 60 }))).toBe(
      "LEASE_HELD",
    );
    await tasks.taskUpdate(AGENT, { id, extend_lease_seconds: 600 });
    expect((await task(id)).lease_until).toBe("2026-12-15T22:25:00.000Z");
  });
});

describe("task_update", () => {
  it("releases, completes with result and cancels", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "x", body: "" });
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, state: "open" }))).toBe(
      "INVALID_TRANSITION",
    );
    // Done from open is rejected: the task must be claimed first.
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, state: "done", result: "x" }))).toBe(
      "INVALID_TRANSITION",
    );
    await tasks.taskClaim(AGENT, { id });
    expect(await errorCode(() => tasks.taskUpdate(OTHER, { id, state: "done", result: "x" }))).toBe(
      "LEASE_HELD",
    );
    expect(await tasks.taskUpdate(AGENT, { id, state: "open" })).toEqual({ id, state: "open" });
    expect((await task(id)).lease_owner).toBeUndefined();
    await tasks.taskClaim(AGENT, { id });
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, state: "done" }))).toBe(
      "INVALID_TRANSITION",
    );
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, result: "x" }))).toBe(
      "INVALID_TRANSITION",
    );
    expect(await tasks.taskUpdate(AGENT, { id, state: "done", result: "Sent." })).toEqual({
      id,
      state: "done",
    });
    expect(await task(id)).toMatchObject({ state: "done", result: "Sent." });
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, state: "cancelled" }))).toBe(
      "INVALID_TRANSITION",
    );
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, reassign: OTHER }))).toBe(
      "INVALID_TRANSITION",
    );

    const other = await tasks.taskCreate(HUMAN, { title: "y", body: "" });
    expect(await tasks.taskUpdate(HUMAN, { id: other.id, state: "cancelled" })).toEqual({
      id: other.id,
      state: "cancelled",
    });
    expect(await eventKinds()).toContain("task.cancelled");
  });

  it("enforces assignee and lease checks on done and cancel, and requires claim for done", async () => {
    // Assigned task: open -> done fails for assignee with INVALID_TRANSITION,
    // and fails for another actor with NOT_ASSIGNED_TO_YOU.
    const assigned = await tasks.taskCreate(HUMAN, {
      title: "Assigned task",
      body: "",
      assignee: AGENT,
    });
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, { id: assigned.id, state: "done", result: "x" }),
      ),
    ).toBe("INVALID_TRANSITION");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(OTHER, { id: assigned.id, state: "done", result: "x" }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    // Another actor cannot cancel an open assigned task.
    expect(
      await errorCode(() => tasks.taskUpdate(OTHER, { id: assigned.id, state: "cancelled" })),
    ).toBe("NOT_ASSIGNED_TO_YOU");

    // Once claimed by the assignee, another actor still gets NOT_ASSIGNED_TO_YOU on done/cancel.
    await tasks.taskClaim(AGENT, { id: assigned.id });
    expect(
      await errorCode(() =>
        tasks.taskUpdate(OTHER, { id: assigned.id, state: "done", result: "x" }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    expect(
      await errorCode(() => tasks.taskUpdate(OTHER, { id: assigned.id, state: "cancelled" })),
    ).toBe("NOT_ASSIGNED_TO_YOU");

    // The assignee can mark their claimed task done.
    expect(
      await tasks.taskUpdate(AGENT, { id: assigned.id, state: "done", result: "Completed." }),
    ).toEqual({ id: assigned.id, state: "done" });
    expect(await task(assigned.id)).toMatchObject({ state: "done", result: "Completed." });

    // The assignee can cancel their own open task or claimed task.
    const ownOpen = await tasks.taskCreate(HUMAN, {
      title: "Own open",
      body: "",
      assignee: AGENT,
    });
    expect(await tasks.taskUpdate(AGENT, { id: ownOpen.id, state: "cancelled" })).toEqual({
      id: ownOpen.id,
      state: "cancelled",
    });
    const ownClaimed = await tasks.taskCreate(HUMAN, {
      title: "Own claimed",
      body: "",
      assignee: AGENT,
    });
    await tasks.taskClaim(AGENT, { id: ownClaimed.id });
    expect(await tasks.taskUpdate(AGENT, { id: ownClaimed.id, state: "cancelled" })).toEqual({
      id: ownClaimed.id,
      state: "cancelled",
    });

    // An open unassigned task can still be cancelled by any actor.
    const openUnassigned = await tasks.taskCreate(HUMAN, { title: "Cleanup me", body: "" });
    expect(await tasks.taskUpdate(OTHER, { id: openUnassigned.id, state: "cancelled" })).toEqual({
      id: openUnassigned.id,
      state: "cancelled",
    });

    // Reassign bypass is blocked: another actor cannot reassign someone else's assigned task.
    const assignedForReassign = await tasks.taskCreate(HUMAN, {
      title: "Sales only",
      body: "",
      assignee: AGENT,
    });
    expect(
      await errorCode(() =>
        tasks.taskUpdate(OTHER, { id: assignedForReassign.id, reassign: OTHER }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(HUMAN, { id: assignedForReassign.id, reassign: OTHER }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    expect((await task(assignedForReassign.id)).assignee).toBe(AGENT);

    // Assignee can reassign their own open task, and reassigning their claimed task releases the lease.
    await tasks.taskClaim(AGENT, { id: assignedForReassign.id });
    expect(
      await errorCode(() =>
        tasks.taskUpdate(OTHER, { id: assignedForReassign.id, reassign: OTHER }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: assignedForReassign.id,
          reassign: OTHER,
          extend_lease_seconds: 600,
        }),
      ),
    ).toBe("INVALID_TRANSITION");
    expect(await tasks.taskUpdate(AGENT, { id: assignedForReassign.id, reassign: OTHER })).toEqual({
      id: assignedForReassign.id,
      state: "open",
    });
    expect(await task(assignedForReassign.id)).toMatchObject({
      state: "open",
      assignee: OTHER,
    });
    expect((await task(assignedForReassign.id)).lease_owner).toBeUndefined();
    expect((await task(assignedForReassign.id)).lease_until).toBeUndefined();
    // New assignee can now claim and complete it.
    await tasks.taskClaim(OTHER, { id: assignedForReassign.id });
    expect(
      await tasks.taskUpdate(OTHER, { id: assignedForReassign.id, state: "done", result: "Done." }),
    ).toEqual({ id: assignedForReassign.id, state: "done" });

    // Unassigned task with a live lease cannot be reassigned by another actor (LEASE_HELD).
    const leased = await tasks.taskCreate(HUMAN, { title: "Leased unassigned", body: "" });
    await tasks.taskClaim(OTHER, { id: leased.id });
    expect(await errorCode(() => tasks.taskUpdate(HUMAN, { id: leased.id, reassign: AGENT }))).toBe(
      "LEASE_HELD",
    );
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id: leased.id, reassign: AGENT }))).toBe(
      "LEASE_HELD",
    );
    expect(await task(leased.id)).toMatchObject({ state: "claimed", lease_owner: OTHER });
    expect((await task(leased.id)).assignee).toBeUndefined();

    // The lease holder of an unassigned task can assign it to themselves without losing their lease.
    expect(await tasks.taskUpdate(OTHER, { id: leased.id, reassign: OTHER })).toEqual({
      id: leased.id,
      state: "claimed",
    });
    expect(await task(leased.id)).toMatchObject({
      state: "claimed",
      assignee: OTHER,
      lease_owner: OTHER,
    });

    // Once a live lease on an unassigned task expires, any actor may reassign it.
    const expiring = await tasks.taskCreate(HUMAN, { title: "Expiring unassigned", body: "" });
    await tasks.taskClaim(OTHER, { id: expiring.id });
    desk.clock.advance(20 * MIN);
    expect(await tasks.taskUpdate(HUMAN, { id: expiring.id, reassign: AGENT })).toEqual({
      id: expiring.id,
      state: "open",
    });
    expect(await task(expiring.id)).toMatchObject({ state: "open", assignee: AGENT });
    expect((await task(expiring.id)).lease_owner).toBeUndefined();
    await tasks.taskClaim(AGENT, { id: expiring.id });
    expect(
      await tasks.taskUpdate(AGENT, { id: expiring.id, state: "done", result: "Done." }),
    ).toEqual({ id: expiring.id, state: "done" });
  });

  it("reassigns and comments", async () => {
    const { id } = await tasks.taskCreate(HUMAN, { title: "x", body: "" });
    const before = await desk.storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM changes");
    await tasks.taskUpdate(HUMAN, { id, comment: "Any news?" });
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM changes")).toEqual(before);
    await tasks.taskUpdate(HUMAN, { id, reassign: OTHER, comment: "Ops, please" });
    expect((await task(id)).assignee).toBe(OTHER);
    const events = await desk.storage.all<{ kind: string; payload: string }>(
      "SELECT kind, payload FROM events WHERE kind IN ('task.commented', 'task.assigned') ORDER BY seq",
    );
    expect(events.map((e) => [e.kind, JSON.parse(e.payload)])).toEqual([
      ["task.commented", { title: "x", comment: "Any news?" }],
      ["task.assigned", { title: "x", assignee: OTHER, previous: null }],
      ["task.commented", { title: "x", comment: "Ops, please" }],
    ]);
  });
});

describe("agent asks a human (README scenario)", () => {
  it("blocks the agent task until the human answers, then the agent resumes", async () => {
    const { id: quote } = await tasks.taskCreate(HUMAN, {
      title: "Send ACME quote",
      body: "",
      assignee: AGENT,
    });
    await tasks.taskClaim(AGENT, { id: quote });

    desk.clock.advance(5 * MIN);
    const ask = await tasks.taskCreate(AGENT, {
      title: "Approve 12% discount for ACME",
      body: "Our policy caps discounts at 10% without approval.",
      assignee: HUMAN,
      blocks: quote,
      priority: 1,
    });
    expect(ask).toMatchObject({ state: "open", blocked_parent: quote });
    expect(await task(quote)).toMatchObject({ state: "blocked" });
    expect((await task(quote)).lease_owner).toBeUndefined();
    expect(await errorCode(() => tasks.taskClaim(AGENT, { id: quote }))).toBe("INVALID_TRANSITION");

    // Hours later (leases long gone) the human answers from the UI.
    desk.clock.advance(6 * 60 * MIN);
    await tasks.taskClaim(HUMAN, { id: ask.id });
    const done = await tasks.taskUpdate(HUMAN, {
      id: ask.id,
      state: "done",
      result: "Approved, 12% is fine.",
    });
    expect(done).toEqual({ id: ask.id, state: "done", unblocked_parent: quote });
    expect(await task(quote)).toMatchObject({ state: "open" });

    const resumed = await tasks.taskClaim(AGENT);
    expect(resumed.task.id).toBe(quote);
    await tasks.taskUpdate(AGENT, { id: quote, state: "done", result: "Quote sent with 12%." });
    expect(await eventKinds()).toEqual([
      "task.created",
      "task.assigned",
      "task.claimed",
      "task.created",
      "task.assigned",
      "task.blocked",
      "task.claimed",
      "task.done",
      "task.unblocked",
      "task.claimed",
      "task.done",
    ]);
    // Task history is versioned like any concept.
    const history = await desk.changes.history(quote);
    expect(history.map((h) => h.version)).toEqual([6, 5, 4, 3, 2, 1]);
    const [blockedThen] = (await desk.changes.read({ ids: [quote], as_of: "c-3" })).concepts;
    expect(blockedThen?.task?.state).toBe("blocked");
  });

  it("waits for every blocking task and unblocks when a blocking task is cancelled", async () => {
    const { id: main } = await tasks.taskCreate(AGENT, { title: "main", body: "" });
    const a = await tasks.taskCreate(AGENT, { title: "a", body: "", blocks: main });
    const b = await tasks.taskCreate(AGENT, { title: "b", body: "", blocks: main });
    await tasks.taskClaim(HUMAN, { id: a.id });
    expect(await tasks.taskUpdate(HUMAN, { id: a.id, state: "done", result: "ok" })).toEqual({
      id: a.id,
      state: "done",
    });
    expect((await task(main)).state).toBe("blocked");
    expect(await tasks.taskUpdate(HUMAN, { id: b.id, state: "cancelled" })).toEqual({
      id: b.id,
      state: "cancelled",
      unblocked_parent: main,
    });
    expect((await task(main)).state).toBe("open");

    // Cancelling the sole blocking task unblocks the waiting task directly.
    const { id: waiting } = await tasks.taskCreate(AGENT, { title: "waiting", body: "" });
    const soleBlocker = await tasks.taskCreate(AGENT, {
      title: "blocker",
      body: "",
      assignee: HUMAN,
      blocks: waiting,
    });
    expect((await task(waiting)).state).toBe("blocked");
    expect(await tasks.taskUpdate(HUMAN, { id: soleBlocker.id, state: "cancelled" })).toEqual({
      id: soleBlocker.id,
      state: "cancelled",
      unblocked_parent: waiting,
    });
    expect((await task(waiting)).state).toBe("open");
  });
});

describe("task hierarchy (configurable kinds, roll-up, auto-complete)", () => {
  it("rolls up an epic -> 2 stories -> 5 tasks fixture and cascades auto-completion", async () => {
    const inbox = new InboxService({ storage: desk.storage, clock: desk.clock });
    const { id: project } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "Ship v0.1",
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Auth epic",
      body: "",
      project,
      kind: "epic",
      priority: 0,
    });
    // Omitting project on children inherits the parent's project.
    const story1 = await tasks.taskCreate(HUMAN, {
      title: "Login story",
      body: "",
      kind: "story",
      parent: epic.id,
      priority: 0,
    });
    const story2 = await tasks.taskCreate(HUMAN, {
      title: "Session story",
      body: "",
      project,
      kind: "story",
      parent: epic.id,
      priority: 0,
    });
    expect((await task(story1.id)).project).toBe(project);
    expect((await task(story1.id)).parent).toBe(epic.id);

    const s1t1 = await tasks.taskCreate(HUMAN, { title: "s1-t1", body: "", parent: story1.id });
    const s1t2 = await tasks.taskCreate(HUMAN, { title: "s1-t2", body: "", parent: story1.id });
    const s2t1 = await tasks.taskCreate(HUMAN, { title: "s2-t1", body: "", parent: story2.id });
    const s2t2 = await tasks.taskCreate(HUMAN, { title: "s2-t2", body: "", parent: story2.id });
    const s2t3 = await tasks.taskCreate(HUMAN, { title: "s2-t3", body: "", parent: story2.id });

    // Leaf tasks have no children roll-up.
    expect((await task(s1t1.id)).children).toBeUndefined();
    expect((await task(s1t1.id)).kind).toBe("task");
    expect((await task(story1.id)).children).toEqual({
      total: 2,
      by_state: { open: 2, claimed: 0, blocked: 0, done: 0, cancelled: 0 },
      percent_done: 0,
    });
    expect((await task(story2.id)).children).toEqual({
      total: 3,
      by_state: { open: 3, claimed: 0, blocked: 0, done: 0, cancelled: 0 },
      percent_done: 0,
    });
    expect((await task(epic.id)).children).toEqual({
      total: 2,
      by_state: { open: 2, claimed: 0, blocked: 0, done: 0, cancelled: 0 },
      percent_done: 0,
    });

    // Claiming shows up in roll-up; lease expiry flips it back to open on read.
    await tasks.taskClaim(AGENT, { id: s1t1.id });
    expect((await task(story1.id)).children?.by_state).toEqual({
      open: 1,
      claimed: 1,
      blocked: 0,
      done: 0,
      cancelled: 0,
    });
    desk.clock.advance(20 * MIN);
    expect((await task(story1.id)).children?.by_state).toEqual({
      open: 2,
      claimed: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
    });

    // Finish story1's tasks -> story1 auto-completes and epic rolls up to 50%.
    await tasks.taskClaim(AGENT, { id: s1t1.id });
    await tasks.taskUpdate(AGENT, { id: s1t1.id, state: "done", result: "ok" });
    expect((await task(story1.id)).children).toEqual({
      total: 2,
      by_state: { open: 1, claimed: 0, blocked: 0, done: 1, cancelled: 0 },
      percent_done: 50,
    });
    expect((await task(story1.id)).state).toBe("open");

    await tasks.taskClaim(AGENT, { id: s1t2.id });
    await tasks.taskUpdate(AGENT, { id: s1t2.id, state: "done", result: "ok" });
    expect(await task(story1.id)).toMatchObject({
      state: "done",
      children: {
        total: 2,
        by_state: { open: 0, claimed: 0, blocked: 0, done: 2, cancelled: 0 },
        percent_done: 100,
      },
    });
    expect(await task(epic.id)).toMatchObject({
      state: "open",
      children: {
        total: 2,
        by_state: { open: 1, claimed: 0, blocked: 0, done: 1, cancelled: 0 },
        percent_done: 50,
      },
    });
    const halfway = await desk.changes.tag(HUMAN, "story1-done");

    // Finish story2 (2 done + 1 cancelled) -> story2 and epic both auto-complete in one change.
    await tasks.taskClaim(AGENT, { id: s2t1.id });
    await tasks.taskUpdate(AGENT, { id: s2t1.id, state: "done", result: "ok" });
    await tasks.taskClaim(AGENT, { id: s2t2.id });
    await tasks.taskUpdate(AGENT, { id: s2t2.id, state: "done", result: "ok" });
    expect((await task(story2.id)).children).toEqual({
      total: 3,
      by_state: { open: 1, claimed: 0, blocked: 0, done: 2, cancelled: 0 },
      percent_done: 67,
    });
    const beforeCascade = await desk.storage.get<{ id: number }>(
      "SELECT MAX(id) AS id FROM changes",
    );
    await tasks.taskUpdate(AGENT, { id: s2t3.id, state: "cancelled" });
    const afterCascade = await desk.storage.get<{ id: number }>(
      "SELECT MAX(id) AS id FROM changes",
    );
    expect(afterCascade?.id).toBe((beforeCascade?.id ?? 0) + 1);

    expect(await task(story2.id)).toMatchObject({
      state: "done",
      children: {
        total: 3,
        by_state: { open: 0, claimed: 0, blocked: 0, done: 2, cancelled: 1 },
        percent_done: 100,
      },
    });
    expect(await task(epic.id)).toMatchObject({
      state: "done",
      children: {
        total: 2,
        by_state: { open: 0, claimed: 0, blocked: 0, done: 2, cancelled: 0 },
        percent_done: 100,
      },
    });

    // Auto-completion emits task.done with auto: true for story1, story2 and epic.
    const autoDone = await desk.storage.all<{ concept_id: string; payload: string }>(
      `SELECT concept_id, payload FROM events WHERE kind = 'task.done' AND CAST(${jsonExtractText(desk.storage.dialect, "payload", "auto")} AS TEXT) IN ('1', 'true') ORDER BY seq`,
    );
    expect(autoDone.map((e) => [e.concept_id, JSON.parse(e.payload)])).toEqual([
      [story1.id, { title: "Login story", auto: true }],
      [story2.id, { title: "Session story", auto: true }],
      [epic.id, { title: "Auth epic", auto: true }],
    ]);

    // Human's inbox summarises the auto-completed epic cleanly.
    const humanInbox = await inbox.inbox(HUMAN);
    const epicEvent = humanInbox.events.find(
      (e) => e.concept_id === epic.id && e.kind === "task.done",
    );
    expect(epicEvent?.summary).toBe('"Auth epic" is done: all its children are finished');

    // Time-travel read preserves historical roll-up.
    const [epicThen] = (await desk.changes.read({ ids: [epic.id], as_of: halfway.name })).concepts;
    expect(epicThen?.task).toMatchObject({
      state: "open",
      children: {
        total: 2,
        by_state: { open: 1, claimed: 0, blocked: 0, done: 1, cancelled: 0 },
        percent_done: 50,
      },
    });

    // Reverting the cascading change restores s2t3, story2 and epic atomically.
    const revert = await desk.changes.revert(HUMAN, `c-${afterCascade?.id}`);
    expect(revert.reverted.map((r) => r.id).sort()).toEqual([epic.id, s2t3.id, story2.id].sort());
    expect((await task(s2t3.id)).state).toBe("open");
    expect((await task(story2.id)).state).toBe("open");
    expect((await task(epic.id)).state).toBe("open");
    expect((await task(epic.id)).children?.percent_done).toBe(50);
  });

  it("rejects wrong-order kinds, cross-project parents, missing or cancelled parents and reopens done parents", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const { id: ops } = await projects.projectCreate(HUMAN, {
      slug: "ops",
      title: "Ops",
      goal: "",
      kinds: ["epic", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "E",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story = await tasks.taskCreate(HUMAN, {
      title: "S",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
    });
    const leaf = await tasks.taskCreate(HUMAN, {
      title: "T",
      body: "",
      project: dev,
      kind: "task",
      parent: story.id,
    });

    // Skipping a level (task directly under epic) is valid: task ranks lower than epic.
    const direct = await tasks.taskCreate(HUMAN, {
      title: "Direct",
      body: "",
      kind: "task",
      parent: epic.id,
    });
    expect((await task(direct.id)).parent).toBe(epic.id);

    // Same rank or higher rank is rejected with INVALID_KIND.
    for (const bad of [
      { kind: "epic", parent: epic.id },
      { kind: "story", parent: story.id },
      { kind: "task", parent: leaf.id },
      { kind: "epic", parent: story.id },
      { kind: "story", parent: leaf.id },
      { kind: "epic", parent: leaf.id },
      { project: ops, kind: "task", parent: epic.id },
    ]) {
      expect(
        await errorCode(() => tasks.taskCreate(HUMAN, { title: "bad", body: "", ...bad })),
      ).toBe("INVALID_KIND");
    }

    // Default project ["task"] has no kind lower than "task".
    const standalone = await tasks.taskCreate(HUMAN, { title: "Solo", body: "" });
    expect(
      await errorCode(() =>
        tasks.taskCreate(HUMAN, { title: "Sub", body: "", parent: standalone.id }),
      ),
    ).toBe("INVALID_KIND");

    // Non-existent parent -> NOT_FOUND.
    expect(
      await errorCode(() =>
        tasks.taskCreate(HUMAN, { title: "Orphan", body: "", parent: "tasks/t-aaaaaa" }),
      ),
    ).toBe("NOT_FOUND");

    // Done parent -> allowed and auto-reopens the done parent.
    await tasks.taskClaim(HUMAN, { id: leaf.id });
    await tasks.taskUpdate(HUMAN, { id: leaf.id, state: "done", result: "ok" });
    expect((await task(story.id)).state).toBe("done");
    const late = await tasks.taskCreate(HUMAN, {
      title: "Late",
      body: "",
      kind: "task",
      parent: story.id,
    });
    expect((await task(late.id)).parent).toBe(story.id);
    expect((await task(story.id)).state).toBe("open");

    // Cancelled parent -> still INVALID_TRANSITION.
    const cancelledStory = await tasks.taskCreate(HUMAN, {
      title: "Cancelled S",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
    });
    await tasks.taskUpdate(HUMAN, { id: cancelledStory.id, state: "cancelled" });
    expect(
      await errorCode(() =>
        tasks.taskCreate(HUMAN, {
          title: "Under cancelled",
          body: "",
          kind: "task",
          parent: cancelledStory.id,
        }),
      ),
    ).toBe("INVALID_TRANSITION");
  });

  it("filters task_claim queue by kind and project so epics are never handed out", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const { id: other } = await projects.projectCreate(HUMAN, {
      slug: "other",
      title: "Other",
      goal: "",
      kinds: ["task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Urgent epic",
      body: "",
      project: dev,
      kind: "epic",
      priority: 0,
    });
    const story = await tasks.taskCreate(HUMAN, {
      title: "Urgent story",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
      priority: 0,
    });
    const t1 = await tasks.taskCreate(HUMAN, {
      title: "Dev task 1",
      body: "",
      parent: story.id,
      priority: 2,
    });
    const t2 = await tasks.taskCreate(HUMAN, {
      title: "Dev task 2",
      body: "",
      parent: story.id,
      priority: 3,
    });
    const otherTask = await tasks.taskCreate(HUMAN, {
      title: "Other urgent task",
      body: "",
      project: other,
      priority: 0,
    });

    const first = await tasks.taskClaim(AGENT, { project: dev, kind: "task" });
    const second = await tasks.taskClaim(AGENT, { project: dev, kind: "task" });
    expect([first.task.id, second.task.id]).toEqual([t1.id, t2.id]);
    expect(await errorCode(() => tasks.taskClaim(AGENT, { project: dev, kind: "task" }))).toBe(
      "NOTHING_TO_CLAIM",
    );
    // Filtering by kind alone still skips epic and story, picking up otherTask.
    const third = await tasks.taskClaim(AGENT, { kind: "task" });
    expect(third.task.id).toBe(otherTask.id);
    expect(await errorCode(() => tasks.taskClaim(AGENT, { kind: "task" }))).toBe(
      "NOTHING_TO_CLAIM",
    );
    // Epic and story remain untouched.
    expect((await task(epic.id)).state).toBe("open");
    expect((await task(story.id)).state).toBe("open");
  });

  it("supports reparenting, detaching, all-cancelled parents, and parent vs blocks", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const s1 = await tasks.taskCreate(HUMAN, {
      title: "S1",
      body: "",
      project: dev,
      kind: "story",
    });
    const s2 = await tasks.taskCreate(HUMAN, {
      title: "S2",
      body: "",
      project: dev,
      kind: "story",
    });
    const t1 = await tasks.taskCreate(HUMAN, { title: "T1", body: "", parent: s1.id });
    const t2 = await tasks.taskCreate(HUMAN, { title: "T2", body: "", parent: s1.id });

    // Invalid reparenting rejected.
    expect(await errorCode(() => tasks.taskUpdate(HUMAN, { id: s1.id, parent: s1.id }))).toBe(
      "INVALID_KIND",
    );
    expect(await errorCode(() => tasks.taskUpdate(HUMAN, { id: s1.id, parent: t1.id }))).toBe(
      "INVALID_KIND",
    );
    expect(
      await errorCode(() => tasks.taskUpdate(HUMAN, { id: t1.id, parent: "tasks/t-aaaaaa" })),
    ).toBe("NOT_FOUND");

    // Finish t1, then move open t2 out of s1 -> s1 now has only done children and auto-completes.
    await tasks.taskClaim(AGENT, { id: t1.id });
    await tasks.taskUpdate(AGENT, { id: t1.id, state: "done", result: "done" });
    await tasks.taskUpdate(HUMAN, { id: t2.id, parent: s2.id });
    expect((await task(s1.id)).state).toBe("done");
    expect((await task(t2.id)).parent).toBe(s2.id);
    expect((await task(s2.id)).children?.total).toBe(1);

    // Detaching the only child leaves s2 open with no roll-up (never auto-completes when empty).
    await tasks.taskUpdate(HUMAN, { id: t2.id, parent: null });
    expect((await task(t2.id)).parent).toBeUndefined();
    expect((await task(s2.id)).state).toBe("open");
    expect((await task(s2.id)).children).toBeUndefined();

    // All-cancelled children auto-complete their parent with percent_done: 100.
    const s3 = await tasks.taskCreate(HUMAN, {
      title: "S3",
      body: "",
      project: dev,
      kind: "story",
    });
    const c1 = await tasks.taskCreate(HUMAN, { title: "C1", body: "", parent: s3.id });
    const c2 = await tasks.taskCreate(HUMAN, { title: "C2", body: "", parent: s3.id });
    await tasks.taskUpdate(HUMAN, { id: c1.id, state: "cancelled" });
    await tasks.taskUpdate(HUMAN, { id: c2.id, state: "cancelled" });
    expect(await task(s3.id)).toMatchObject({
      state: "done",
      children: {
        total: 2,
        by_state: { open: 0, claimed: 0, blocked: 0, done: 0, cancelled: 2 },
        percent_done: 100,
      },
    });

    // parent (structure) and blocks (waiting) stay separate: a blocked parent waits until unblocked.
    const s4 = await tasks.taskCreate(HUMAN, {
      title: "S4",
      body: "",
      project: dev,
      kind: "story",
    });
    const child = await tasks.taskCreate(HUMAN, { title: "Child", body: "", parent: s4.id });
    const blocker = await tasks.taskCreate(AGENT, {
      title: "Need decision",
      body: "",
      project: dev,
      blocks: s4.id,
      assignee: HUMAN,
    });
    expect((await task(s4.id)).state).toBe("blocked");
    await tasks.taskClaim(AGENT, { id: child.id });
    await tasks.taskUpdate(AGENT, { id: child.id, state: "done", result: "built" });
    // Still blocked waiting on human's answer even though all structural children are done.
    expect((await task(s4.id)).state).toBe("blocked");
    await tasks.taskClaim(HUMAN, { id: blocker.id });
    await tasks.taskUpdate(HUMAN, { id: blocker.id, state: "done", result: "approved" });
    // Unblocking sees all children finished and auto-completes s4.
    expect((await task(s4.id)).state).toBe("done");
  });

  it("does not auto-complete a claimed parent on release or reassign, but auto-completes on lease expiry including reads", async () => {
    const inbox = new InboxService({
      storage: desk.storage,
      clock: desk.clock,
      changes: desk.changes,
    });
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev-lease",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });

    // Case 1: lease holder finishes the claimed parent themselves after another actor closes the last child.
    const story1 = await tasks.taskCreate(HUMAN, {
      title: "Claimed story 1",
      body: "",
      project: dev,
      kind: "story",
    });
    const child1 = await tasks.taskCreate(HUMAN, {
      title: "Child 1",
      body: "",
      parent: story1.id,
    });
    await tasks.taskClaim(AGENT, { id: story1.id });
    await tasks.taskClaim(OTHER, { id: child1.id });
    await tasks.taskUpdate(OTHER, { id: child1.id, state: "done", result: "Child finished." });

    const stillClaimed = await task(story1.id);
    expect(stillClaimed).toMatchObject({
      state: "claimed",
      lease_owner: AGENT,
      children: {
        total: 1,
        by_state: { open: 0, claimed: 0, blocked: 0, done: 1, cancelled: 0 },
        percent_done: 100,
      },
    });
    expect(stillClaimed.lease_until).toBeDefined();
    expect(stillClaimed.result).toBeUndefined();

    expect(
      await tasks.taskUpdate(AGENT, {
        id: story1.id,
        state: "done",
        result: "Reviewed and signed off.",
      }),
    ).toEqual({ id: story1.id, state: "done" });
    expect(await task(story1.id)).toMatchObject({
      state: "done",
      result: "Reviewed and signed off.",
    });

    // Case 2a: lease holder explicitly releases the claimed parent after all children finish -> stays open without a result.
    const story2 = await tasks.taskCreate(HUMAN, {
      title: "Claimed story 2",
      body: "",
      project: dev,
      kind: "story",
    });
    const child2 = await tasks.taskCreate(HUMAN, {
      title: "Child 2",
      body: "",
      parent: story2.id,
    });
    await tasks.taskClaim(AGENT, { id: story2.id });
    await tasks.taskClaim(OTHER, { id: child2.id });
    await tasks.taskUpdate(OTHER, { id: child2.id, state: "done", result: "Done." });
    expect((await task(story2.id)).state).toBe("claimed");

    expect(await tasks.taskUpdate(AGENT, { id: story2.id, state: "open" })).toEqual({
      id: story2.id,
      state: "open",
    });
    expect(await task(story2.id)).toMatchObject({ state: "open" });
    expect((await task(story2.id)).result).toBeUndefined();
    expect((await task(story2.id)).lease_owner).toBeUndefined();

    // Another actor can now claim and finish it with a result.
    await tasks.taskClaim(OTHER, { id: story2.id });
    expect(
      await tasks.taskUpdate(OTHER, { id: story2.id, state: "done", result: "Signed off by ops." }),
    ).toEqual({ id: story2.id, state: "done" });
    expect(await task(story2.id)).toMatchObject({ state: "done", result: "Signed off by ops." });

    // Case 2b: lease holder reassigns a claimed parent whose children are all cancelled/done -> stays open for new assignee.
    const story2b = await tasks.taskCreate(HUMAN, {
      title: "Claimed story 2b",
      body: "",
      project: dev,
      kind: "story",
    });
    const child2b = await tasks.taskCreate(HUMAN, {
      title: "Child 2b",
      body: "",
      parent: story2b.id,
    });
    await tasks.taskClaim(AGENT, { id: story2b.id });
    await tasks.taskUpdate(HUMAN, { id: child2b.id, state: "cancelled" });
    expect((await task(story2b.id)).state).toBe("claimed");

    expect(await tasks.taskUpdate(AGENT, { id: story2b.id, reassign: OTHER })).toEqual({
      id: story2b.id,
      state: "open",
    });
    expect(await task(story2b.id)).toMatchObject({ state: "open", assignee: OTHER });
    expect((await task(story2b.id)).result).toBeUndefined();
    expect((await task(story2b.id)).lease_owner).toBeUndefined();

    await tasks.taskClaim(OTHER, { id: story2b.id });
    expect(
      await tasks.taskUpdate(OTHER, {
        id: story2b.id,
        state: "done",
        result: "Closed after cancel.",
      }),
    ).toEqual({ id: story2b.id, state: "done" });

    // Case 3: live lease expires after all children finish -> a read (without any write) finalises
    // lease.expired and auto-completes parent + epic in one ChangeService transaction.
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Parent epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story3 = await tasks.taskCreate(HUMAN, {
      title: "Claimed story 3",
      body: "",
      kind: "story",
      parent: epic.id,
    });
    const child3 = await tasks.taskCreate(HUMAN, {
      title: "Child 3",
      body: "",
      parent: story3.id,
    });
    const dependent = await tasks.taskCreate(HUMAN, {
      title: "Depends on story 3",
      body: "",
      project: dev,
      depends_on: [story3.id],
    });
    expect(dependent.ready).toBe(false);

    await tasks.taskClaim(AGENT, { id: story3.id });
    await tasks.taskClaim(OTHER, { id: child3.id });
    await tasks.taskUpdate(OTHER, { id: child3.id, state: "done", result: "Done." });
    expect((await task(story3.id)).state).toBe("claimed");
    expect((await task(epic.id)).state).toBe("open");

    const beforeExpiryTag = await desk.changes.tag(HUMAN, "before-parent-expiry");
    const beforeExpiry = (await inbox.orient(AGENT)).inbox_cursor;
    const changesBeforeExpiry = await desk.storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM changes",
    );

    desk.clock.advance(20 * MIN);
    // Do NOT call expireLeases() or any write — a plain read finalises expiry + auto-complete.
    expect((await task(story3.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");
    expect((await task(dependent.id)).ready).toBe(true);

    // Exactly one system change recorded both expiry and cascading auto-complete; repeat reads are idempotent.
    const changesAfterFirstRead = await desk.storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM changes",
    );
    expect(changesAfterFirstRead?.n).toBe((changesBeforeExpiry?.n ?? 0) + 1);
    expect((await task(story3.id)).state).toBe("done");
    const changesAfterSecondRead = await desk.storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM changes",
    );
    expect(changesAfterSecondRead?.n).toBe(changesAfterFirstRead?.n);

    // Historical as_of read still sees the state prior to expiry.
    const [storyBefore] = (
      await desk.changes.read({ ids: [story3.id], as_of: beforeExpiryTag.name })
    ).concepts;
    expect(storyBefore?.task?.state).toBe("claimed");

    const agentInbox = await inbox.inbox(AGENT, { since: beforeExpiry });
    expect(agentInbox.events.map((e) => [e.kind, e.concept_id])).toEqual([
      ["lease.expired", story3.id],
    ]);

    // Case 4: listTasks / listProjects / orient also reflect expiry + auto-complete when both parent and grandparent leases expire together.
    const epic2 = await tasks.taskCreate(HUMAN, {
      title: "Expiring epic 2",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story4 = await tasks.taskCreate(HUMAN, {
      title: "Expiring story 4",
      body: "",
      kind: "story",
      parent: epic2.id,
    });
    const child4 = await tasks.taskCreate(HUMAN, {
      title: "Child 4",
      body: "",
      parent: story4.id,
    });
    await tasks.taskClaim(AGENT, { id: epic2.id });
    await tasks.taskClaim(AGENT, { id: story4.id });
    await tasks.taskClaim(OTHER, { id: child4.id });
    await tasks.taskUpdate(OTHER, { id: child4.id, state: "done", result: "Done." });

    desk.clock.advance(20 * MIN);
    // Observe via listTasks without calling read or expireLeases first.
    const listed = await tasks.listTasks({ project: dev });
    expect(listed.find((t) => t.id === story4.id)?.state).toBe("done");
    expect(listed.find((t) => t.id === epic2.id)?.state).toBe("done");
    const projSummary = (await projects.listProjects()).find((p) => p.id === dev);
    expect(projSummary?.task_counts.claimed).toBe(0);
    expect(projSummary?.task_counts.done).toBeGreaterThanOrEqual(7);
  });

  it("exports kind and parent in task: frontmatter without derived or lease fields", async () => {
    const { id: project } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "Goal",
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Auth epic",
      body: "Epic body",
      project,
      kind: "epic",
    });
    const story = await tasks.taskCreate(HUMAN, {
      title: "Login story",
      body: "Story body",
      kind: "story",
      parent: epic.id,
      assignee: AGENT,
    });
    await tasks.taskClaim(AGENT, { id: story.id });

    const [projectConcept, epicConcept, storyConcept] = (
      await desk.changes.read({ ids: [project, epic.id, story.id] })
    ).concepts;
    if (!projectConcept || !epicConcept || !storyConcept) throw new Error("missing concepts");

    const storyMd = serializeConceptFile(conceptToDocument(storyConcept));
    const parsedStory = parseConceptFile(storyMd).document;
    expect(parsedStory.task).toEqual({
      kind: "story",
      state: "claimed",
      assignee: AGENT,
      created_by: HUMAN,
      project,
      parent: epic.id,
      priority: 2,
    });

    // Parent has children roll-up in read(), which must not leak into exported frontmatter.
    expect(epicConcept.task?.children?.total).toBe(1);
    const parsedEpic = parseConceptFile(
      serializeConceptFile(conceptToDocument(epicConcept)),
    ).document;
    expect(parsedEpic.task).toEqual({
      kind: "epic",
      state: "open",
      created_by: HUMAN,
      project,
      priority: 2,
    });

    const parsedProject = parseConceptFile(
      serializeConceptFile(conceptToDocument(projectConcept)),
    ).document;
    expect(parsedProject.project).toEqual({
      state: "active",
      kinds: ["epic", "story", "task"],
    });
  });
});

describe("dependencies and ready queue (T2.6)", () => {
  const W1 = "agent:worker-1";
  const W2 = "agent:worker-2";
  const W3 = "agent:worker-3";

  async function raceClaim(actors: readonly string[]) {
    const settled = await Promise.allSettled(actors.map((a) => tasks.taskClaim(a)));
    const won: { actor: string; id: string }[] = [];
    const failed: { actor: string; code: string | undefined }[] = [];
    for (const [i, res] of settled.entries()) {
      const actor = actors[i] ?? "";
      if (res.status === "fulfilled") won.push({ actor, id: res.value.task.id });
      else {
        const code = (res.reason as { code?: string })?.code;
        failed.push({ actor, code });
      }
    }
    return { won, failed };
  }

  it("releases a diamond DAG (A -> B, A -> C, B+C -> D) in order to three racing claimers", async () => {
    const a = await tasks.taskCreate(HUMAN, { title: "A", body: "" });
    const b = await tasks.taskCreate(HUMAN, { title: "B", body: "", depends_on: [a.id] });
    const c = await tasks.taskCreate(HUMAN, { title: "C", body: "", depends_on: [a.id] });
    const d = await tasks.taskCreate(HUMAN, { title: "D", body: "", depends_on: [c.id, b.id] });

    expect(a.ready).toBe(true);
    expect(b.ready).toBe(false);
    expect(c.ready).toBe(false);
    expect(d.ready).toBe(false);
    expect((await task(d.id)).depends_on).toEqual([b.id, c.id].sort());

    // Explicit claim on unready tasks fails with NOT_READY.
    expect(await errorCode(() => tasks.taskClaim(W1, { id: b.id }))).toBe("NOT_READY");
    expect(await errorCode(() => tasks.taskClaim(W1, { id: c.id }))).toBe("NOT_READY");
    expect(await errorCode(() => tasks.taskClaim(W1, { id: d.id }))).toBe("NOT_READY");

    // Round 1: only A is ready.
    const r1 = await raceClaim([W1, W2, W3]);
    expect(r1.won).toHaveLength(1);
    expect(r1.won[0]?.id).toBe(a.id);
    expect(r1.failed.map((f) => f.code)).toEqual(["NOTHING_TO_CLAIM", "NOTHING_TO_CLAIM"]);

    // Complete A -> B and C become ready in the same transaction; D stays unready.
    const beforeDoneA =
      (await desk.storage.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM events"))?.seq ?? 0;
    await tasks.taskUpdate(r1.won[0]?.actor ?? W1, {
      id: a.id,
      state: "done",
      result: "A done",
    });
    expect((await task(b.id)).ready).toBe(true);
    expect((await task(c.id)).ready).toBe(true);
    expect((await task(d.id)).ready).toBe(false);

    const afterDoneA = await desk.storage.all<{ kind: string; concept_id: string }>(
      "SELECT kind, concept_id FROM events WHERE seq > ? AND kind <> 'concept.written' ORDER BY seq",
      [beforeDoneA],
    );
    expect(afterDoneA[0]).toEqual({ kind: "task.done", concept_id: a.id });
    expect(
      afterDoneA
        .slice(1)
        .map((e) => [e.kind, e.concept_id])
        .sort(),
    ).toEqual(
      [
        ["task.ready", b.id],
        ["task.ready", c.id],
      ].sort(),
    );

    // Round 2: B and C are claimed by two of the three racers; the third gets nothing.
    const r2 = await raceClaim([W1, W2, W3]);
    expect(r2.won).toHaveLength(2);
    expect(r2.won.map((w) => w.id).sort()).toEqual([b.id, c.id].sort());
    expect(r2.failed.map((f) => f.code)).toEqual(["NOTHING_TO_CLAIM"]);

    const claimB = r2.won.find((w) => w.id === b.id);
    const claimC = r2.won.find((w) => w.id === c.id);
    if (!claimB || !claimC) throw new Error("expected B and C to be claimed");

    // Finishing only B leaves D unready.
    await tasks.taskUpdate(claimB.actor, { id: b.id, state: "done", result: "B done" });
    expect((await task(d.id)).ready).toBe(false);
    expect(await errorCode(() => tasks.taskClaim(W3, { id: d.id }))).toBe("NOT_READY");
    expect(await errorCode(() => tasks.taskClaim(W3))).toBe("NOTHING_TO_CLAIM");

    // Finishing C releases D.
    const beforeDoneC =
      (await desk.storage.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM events"))?.seq ?? 0;
    await tasks.taskUpdate(claimC.actor, { id: c.id, state: "done", result: "C done" });
    expect((await task(d.id)).ready).toBe(true);
    const afterDoneC = await desk.storage.all<{ kind: string; concept_id: string }>(
      "SELECT kind, concept_id FROM events WHERE seq > ? AND kind <> 'concept.written' ORDER BY seq",
      [beforeDoneC],
    );
    expect(afterDoneC).toEqual([
      { kind: "task.done", concept_id: c.id },
      { kind: "task.ready", concept_id: d.id },
    ]);

    // Round 3: exactly one racer claims D.
    const r3 = await raceClaim([W1, W2, W3]);
    expect(r3.won).toHaveLength(1);
    expect(r3.won[0]?.id).toBe(d.id);
    expect(r3.failed.map((f) => f.code)).toEqual(["NOTHING_TO_CLAIM", "NOTHING_TO_CLAIM"]);

    await tasks.taskUpdate(r3.won[0]?.actor ?? W1, { id: d.id, state: "done", result: "D done" });
    const r4 = await raceClaim([W1, W2, W3]);
    expect(r4.won).toHaveLength(0);
    expect(r4.failed.map((f) => f.code)).toEqual([
      "NOTHING_TO_CLAIM",
      "NOTHING_TO_CLAIM",
      "NOTHING_TO_CLAIM",
    ]);
  });

  it("rejects dependency cycles without partial writes", async () => {
    const a = await tasks.taskCreate(HUMAN, { title: "A", body: "" });
    const b = await tasks.taskCreate(HUMAN, { title: "B", body: "", depends_on: [a.id] });
    const c = await tasks.taskCreate(HUMAN, { title: "C", body: "", depends_on: [b.id] });
    const x = await tasks.taskCreate(HUMAN, { title: "X", body: "" });

    const snapshot = async () => ({
      changes: (await desk.storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM changes"))?.n,
      events: (await desk.storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM events"))?.n,
      deps: await desk.storage.all<{ task_id: string; depends_on: string }>(
        "SELECT task_id, depends_on FROM task_deps ORDER BY task_id, depends_on",
      ),
      aConcept: (await desk.changes.read({ ids: [a.id] })).concepts[0],
    });
    const before = await snapshot();

    // Self-dependency
    expect(
      await errorCode(() => tasks.taskUpdate(HUMAN, { id: a.id, depends_on_add: [a.id] })),
    ).toBe("CYCLE_DETECTED");

    // Direct 2-cycle (A -> B while B -> A)
    expect(
      await errorCode(() => tasks.taskUpdate(HUMAN, { id: a.id, depends_on_add: [b.id] })),
    ).toBe("CYCLE_DETECTED");

    // 3-cycle combined with a valid dep, a ref, and a comment: must roll back everything.
    expect(
      await errorCode(() =>
        tasks.taskUpdate(HUMAN, {
          id: a.id,
          depends_on_add: [x.id, c.id],
          refs_add: [{ type: "pr", url: "https://example.com/pr/99" }],
          comment: "should roll back",
        }),
      ),
    ).toBe("CYCLE_DETECTED");

    expect(await snapshot()).toEqual(before);

    // Non-existent or non-task dependency fails with NOT_FOUND and no partial writes.
    await desk.changes.write(HUMAN, { id: "company/note", type: "Note", body: "hi" });
    expect(
      await errorCode(() =>
        tasks.taskCreate(HUMAN, { title: "Bad", body: "", depends_on: ["tasks/t-aaaaaa"] }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(() =>
        tasks.taskCreate(HUMAN, { title: "Bad2", body: "", depends_on: ["company/note"] }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(HUMAN, { id: a.id, depends_on_add: ["tasks/t-aaaaaa"] }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("maintains ready and emits task.ready on cancel, depends_on_remove, depends_on_add and auto-complete", async () => {
    const inbox = new InboxService({ storage: desk.storage, clock: desk.clock });
    const dep1 = await tasks.taskCreate(HUMAN, { title: "Dep 1", body: "" });
    const dep2 = await tasks.taskCreate(HUMAN, { title: "Dep 2", body: "" });
    const wait = await tasks.taskCreate(HUMAN, {
      title: "Waiting task",
      body: "",
      assignee: AGENT,
      depends_on: [dep1.id, dep2.id],
    });
    expect(wait.ready).toBe(false);
    expect((await inbox.orient(AGENT)).my_open_tasks[0]?.ready).toBe(false);

    const cursor = (await inbox.orient(AGENT)).inbox_cursor;

    // Removing one of two unfinished deps keeps ready = false and emits no task.ready.
    await tasks.taskUpdate(HUMAN, { id: wait.id, depends_on_remove: [dep1.id] });
    expect((await task(wait.id)).depends_on).toEqual([dep2.id]);
    expect((await task(wait.id)).ready).toBe(false);
    expect((await inbox.inbox(AGENT, { since: cursor })).events).toEqual([]);

    // Cancelling the remaining dependency makes wait ready and delivers task.ready to inbox.
    await tasks.taskUpdate(HUMAN, { id: dep2.id, state: "cancelled" });
    expect((await task(wait.id)).ready).toBe(true);
    expect((await inbox.orient(AGENT)).my_open_tasks[0]?.ready).toBe(true);
    const readyInbox = await inbox.inbox(AGENT, { since: cursor });
    expect(readyInbox.events.map((e) => [e.kind, e.concept_id])).toEqual([["task.ready", wait.id]]);
    expect(readyInbox.events[0]?.summary).toBe(
      '"Waiting task" is ready: its dependencies are finished',
    );

    // Adding a new unfinished dependency flips ready back to false.
    const dep3 = await tasks.taskCreate(HUMAN, { title: "Dep 3", body: "" });
    await tasks.taskUpdate(HUMAN, { id: wait.id, depends_on_add: [dep3.id] });
    expect((await task(wait.id)).ready).toBe(false);
    expect(await errorCode(() => tasks.taskClaim(AGENT, { id: wait.id }))).toBe("NOT_READY");

    // Removing dep3 flips wait back to ready and emits task.ready.
    const cursor2 = readyInbox.next_cursor;
    await tasks.taskUpdate(HUMAN, { id: wait.id, depends_on_remove: [dep3.id] });
    expect((await task(wait.id)).ready).toBe(true);
    expect((await inbox.inbox(AGENT, { since: cursor2 })).events.map((e) => e.kind)).toEqual([
      "task.ready",
    ]);

    // Creating a task whose dependency is already finished starts ready without emitting task.ready.
    const already = await tasks.taskCreate(HUMAN, {
      title: "Already satisfied",
      body: "",
      assignee: AGENT,
      depends_on: [dep2.id],
    });
    expect(already.ready).toBe(true);
    const createdEvents = await desk.storage.all<{ kind: string }>(
      "SELECT kind FROM events WHERE concept_id = ? AND kind = 'task.ready'",
      [already.id],
    );
    expect(createdEvents).toEqual([]);

    // Swapping an unfinished dep for a finished dep in one update makes it ready.
    const swap = await tasks.taskCreate(HUMAN, {
      title: "Swap",
      body: "",
      depends_on: [dep1.id],
    });
    expect(swap.ready).toBe(false);
    await tasks.taskUpdate(HUMAN, {
      id: swap.id,
      depends_on_remove: [dep1.id],
      depends_on_add: [dep2.id],
    });
    expect((await task(swap.id)).depends_on).toEqual([dep2.id]);
    expect((await task(swap.id)).ready).toBe(true);

    // Parent auto-completion also flips tasks depending on the parent to ready.
    const { id: project } = await projects.projectCreate(HUMAN, {
      slug: "dag-proj",
      title: "DAG",
      goal: "",
      kinds: ["story", "task"],
    });
    const story1 = await tasks.taskCreate(HUMAN, {
      title: "Story 1",
      body: "",
      project,
      kind: "story",
    });
    const leaf = await tasks.taskCreate(HUMAN, {
      title: "Leaf",
      body: "",
      parent: story1.id,
    });
    const story2 = await tasks.taskCreate(HUMAN, {
      title: "Story 2",
      body: "",
      project,
      kind: "story",
      depends_on: [story1.id],
    });
    expect(story2.ready).toBe(false);
    await tasks.taskClaim(AGENT, { id: leaf.id });
    await tasks.taskUpdate(AGENT, { id: leaf.id, state: "done", result: "shipped" });
    expect((await task(story1.id)).state).toBe("done");
    expect((await task(story2.id)).ready).toBe(true);
    const story2ReadyEvents = await desk.storage.all<{ kind: string }>(
      "SELECT kind FROM events WHERE concept_id = ? AND kind = 'task.ready'",
      [story2.id],
    );
    expect(story2ReadyEvents).toEqual([{ kind: "task.ready" }]);
  });

  it("keeps ready consistent across revert, delete and as_of reads", async () => {
    const a = await tasks.taskCreate(HUMAN, { title: "First", body: "" });
    const b = await tasks.taskCreate(HUMAN, {
      title: "Second",
      body: "",
      depends_on: [a.id],
      refs: [{ type: "branch", name: "feat/second" }],
    });
    const beforeDone = await desk.storage.get<{ id: number }>("SELECT MAX(id) AS id FROM changes");
    await tasks.taskClaim(AGENT, { id: a.id });
    await tasks.taskUpdate(AGENT, { id: a.id, state: "done", result: "done" });
    const doneChange = await desk.storage.get<{ id: number }>("SELECT MAX(id) AS id FROM changes");
    expect((await task(b.id)).ready).toBe(true);

    // Historical read before A was done shows B as not ready.
    const [bThen] = (await desk.changes.read({ ids: [b.id], as_of: `c-${beforeDone?.id}` }))
      .concepts;
    expect(bThen?.task?.ready).toBe(false);
    expect(bThen?.task?.depends_on).toEqual([a.id]);
    expect(bThen?.task?.refs).toEqual([{ type: "branch", name: "feat/second" }]);

    // Reverting A's completion flips B back to unready.
    await desk.changes.revert(HUMAN, `c-${doneChange?.id}`);
    expect((await task(a.id)).state).toBe("open");
    expect((await task(b.id)).ready).toBe(false);
    expect(await errorCode(() => tasks.taskClaim(AGENT, { id: b.id }))).toBe("NOT_READY");

    // Deleting A cascades task_deps and flips B to ready.
    await desk.changes.delete(HUMAN, { id: a.id });
    expect((await task(b.id)).depends_on).toEqual([]);
    expect((await task(b.id)).ready).toBe(true);
  });

  it("stores and exports refs and depends_on in task: frontmatter", async () => {
    const dep = await tasks.taskCreate(HUMAN, { title: "Prerequisite", body: "" });
    const created = await tasks.taskCreate(HUMAN, {
      title: "Implement DAG",
      body: "Wire task_deps",
      depends_on: [dep.id],
      refs: [{ type: "branch", name: "feat/task-deps" }],
    });

    // refs_add appends new refs and deduplicates identical ones; works alongside state = done.
    await tasks.taskUpdate(AGENT, {
      id: created.id,
      refs_add: [
        { type: "branch", name: "feat/task-deps" },
        { type: "pr", url: "https://github.com/loredesk/loredesk/pull/42" },
      ],
    });
    await tasks.taskClaim(AGENT, { id: dep.id });
    await tasks.taskUpdate(AGENT, {
      id: dep.id,
      state: "done",
      result: "ok",
    });
    await tasks.taskClaim(AGENT, { id: created.id });
    await tasks.taskUpdate(AGENT, {
      id: created.id,
      state: "done",
      result: "Merged",
      refs_add: [{ type: "commit", name: "abc1234" }],
    });

    const [concept] = (await desk.changes.read({ ids: [created.id] })).concepts;
    if (!concept) throw new Error("missing concept");
    expect(concept.task?.refs).toEqual([
      { type: "branch", name: "feat/task-deps" },
      { type: "pr", url: "https://github.com/loredesk/loredesk/pull/42" },
      { type: "commit", name: "abc1234" },
    ]);

    const md = serializeConceptFile(conceptToDocument(concept));
    const parsed = parseConceptFile(md).document;
    expect(parsed.task).toEqual({
      kind: "task",
      state: "done",
      created_by: HUMAN,
      depends_on: [dep.id],
      priority: 2,
      refs: [
        { type: "branch", name: "feat/task-deps" },
        { type: "pr", url: "https://github.com/loredesk/loredesk/pull/42" },
        { type: "commit", name: "abc1234" },
      ],
      result: "Merged",
    });
  });

  it("keeps parent (structure), depends_on (order) and blocks (waiting) separate on one task", async () => {
    const { id: project } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "Ship v0.1",
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Payments",
      body: "",
      project,
      kind: "epic",
    });
    const story = await tasks.taskCreate(HUMAN, {
      title: "Checkout",
      body: "",
      kind: "story",
      parent: epic.id,
    });
    const prereq = await tasks.taskCreate(HUMAN, {
      title: "Design schema",
      body: "",
      parent: story.id,
      assignee: OTHER,
    });
    const waiting = await tasks.taskCreate(HUMAN, {
      title: "Wire UI",
      body: "",
      parent: story.id,
    });
    await tasks.taskClaim(AGENT, { id: waiting.id });

    // One task carries all three relations:
    // - parent: story (rolls up progress into story/epic)
    // - depends_on: [prereq] (cannot be claimed until prereq is done)
    // - blocks: waiting (parks waiting in blocked until this task is done)
    const allThree = await tasks.taskCreate(AGENT, {
      title: "Approve migration",
      body: "Needs schema first, blocks UI wiring.",
      parent: story.id,
      depends_on: [prereq.id],
      blocks: waiting.id,
      assignee: HUMAN,
      refs: [{ type: "branch", name: "feat/checkout-migration" }],
    });

    expect(allThree).toEqual({
      id: allThree.id,
      state: "open",
      ready: false,
      blocked_parent: waiting.id,
    });
    // blocks parked `waiting`, NOT `story` (parent != blocks).
    expect((await task(waiting.id)).state).toBe("blocked");
    expect((await task(story.id)).state).toBe("open");
    expect((await task(story.id)).children).toEqual({
      total: 3,
      by_state: { open: 2, claimed: 0, blocked: 1, done: 0, cancelled: 0 },
      percent_done: 0,
    });
    // allThree cannot be claimed yet because prereq is not finished (depends_on).
    expect(await errorCode(() => tasks.taskClaim(HUMAN, { id: allThree.id }))).toBe("NOT_READY");
    expect(await errorCode(() => tasks.taskClaim(HUMAN, { kind: "task" }))).toBe(
      "NOTHING_TO_CLAIM",
    );

    // 1. Finish prereq -> allThree becomes ready; waiting is STILL blocked; story stays open.
    await tasks.taskClaim(OTHER, { id: prereq.id });
    await tasks.taskUpdate(OTHER, { id: prereq.id, state: "done", result: "Schema ready" });
    expect((await task(allThree.id)).ready).toBe(true);
    expect((await task(waiting.id)).state).toBe("blocked");
    expect((await task(story.id)).state).toBe("open");

    // 2. Human claims and finishes allThree -> waiting unblocks; story STILL open (waiting not done).
    const claimed = await tasks.taskClaim(HUMAN, { kind: "task" });
    expect(claimed.task.id).toBe(allThree.id);
    const finished = await tasks.taskUpdate(HUMAN, {
      id: allThree.id,
      state: "done",
      result: "Approved",
    });
    expect(finished.unblocked_parent).toBe(waiting.id);
    expect((await task(waiting.id)).state).toBe("open");
    expect((await task(story.id)).state).toBe("open");
    expect((await task(story.id)).children?.percent_done).toBe(67);

    // 3. Agent claims and finishes waiting -> story and epic auto-complete.
    await tasks.taskClaim(AGENT, { id: waiting.id });
    await tasks.taskUpdate(AGENT, { id: waiting.id, state: "done", result: "UI wired" });
    expect((await task(story.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");

    // Export preserves all three relations separately.
    const [concept] = (await desk.changes.read({ ids: [allThree.id] })).concepts;
    if (!concept) throw new Error("missing concept");
    const parsed = parseConceptFile(serializeConceptFile(conceptToDocument(concept))).document;
    expect(parsed.task).toEqual({
      kind: "task",
      state: "done",
      assignee: HUMAN,
      created_by: AGENT,
      project,
      parent: story.id,
      blocks: waiting.id,
      depends_on: [prereq.id],
      priority: 2,
      refs: [{ type: "branch", name: "feat/checkout-migration" }],
      result: "Approved",
    });
  });
});

describe("task_update on_behalf_of", () => {
  it("completes an open human task on behalf of the human, unblocks parent, readies dependents, clears blocked_on_human, and preserves caller audit author", async () => {
    const parent = await tasks.taskCreate(AGENT, {
      title: "Ship pricing change",
      body: "Wait for approval",
      assignee: AGENT,
    });
    await tasks.taskClaim(AGENT, { id: parent.id });

    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Approve 12% discount",
      body: "Customer asked for 12%",
      assignee: HUMAN,
      blocks: parent.id,
    });
    const dependent = await tasks.taskCreate(AGENT, {
      title: "Send final quote",
      body: "After approval",
      assignee: OTHER,
      depends_on: [humanTask.id],
    });

    expect((await task(parent.id)).state).toBe("blocked");
    expect((await task(dependent.id)).ready).toBe(false);
    const beforeBlocked = await tasks.listTasks({ status: "blocked_human" });
    expect(beforeBlocked.map((t) => t.id).sort()).toEqual([humanTask.id, parent.id].sort());

    const updated = await tasks.taskUpdate(AGENT, {
      id: humanTask.id,
      state: "done",
      result: "Approved 12% by Patryk in chat",
      comment: "Confirmed verbally",
      on_behalf_of: HUMAN,
    });

    expect(updated).toEqual({
      id: humanTask.id,
      state: "done",
      unblocked_parent: parent.id,
    });
    expect(await task(humanTask.id)).toMatchObject({
      state: "done",
      result: "Approved 12% by Patryk in chat",
      assignee: HUMAN,
    });
    expect((await task(parent.id)).state).toBe("open");
    expect((await task(dependent.id)).ready).toBe(true);

    const afterBlocked = await tasks.listTasks({ status: "blocked_human" });
    expect(afterBlocked).toEqual([]);

    // Audit trail: change actor and event actor are the actual calling agent, while payloads carry on_behalf_of.
    const latestChange = await desk.storage.get<{ actor: string | null }>(
      "SELECT actor FROM changes ORDER BY id DESC LIMIT 1",
    );
    expect(latestChange?.actor).toBe(AGENT);

    const rows = await desk.storage.all<{
      kind: string;
      concept_id: string;
      actor: string | null;
      payload: string;
    }>(
      "SELECT kind, concept_id, actor, payload FROM events WHERE kind IN ('task.done', 'task.unblocked', 'task.ready', 'task.commented') ORDER BY seq",
    );
    expect(rows.map((r) => [r.kind, r.concept_id, r.actor])).toEqual([
      ["task.done", humanTask.id, AGENT],
      ["task.commented", humanTask.id, AGENT],
      ["task.unblocked", parent.id, AGENT],
      ["task.ready", dependent.id, AGENT],
    ]);
    const donePayload = JSON.parse(rows[0]?.payload ?? "{}") as Record<string, unknown>;
    expect(donePayload).toMatchObject({
      result: "Approved 12% by Patryk in chat",
      on_behalf_of: HUMAN,
    });
    const commentPayload = JSON.parse(rows[1]?.payload ?? "{}") as Record<string, unknown>;
    expect(commentPayload).toMatchObject({
      comment: "Confirmed verbally",
      on_behalf_of: HUMAN,
    });
  });

  it("completes a claimed human task leased by that human with on_behalf_of and clears its lease", async () => {
    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Review legal terms",
      body: "Check indemnity clause",
      assignee: HUMAN,
    });
    await tasks.taskClaim(HUMAN, { id: humanTask.id });
    expect((await task(humanTask.id)).lease_owner).toBe(HUMAN);

    const updated = await tasks.taskUpdate(AGENT, {
      id: humanTask.id,
      state: "done",
      result: "Signed off",
      on_behalf_of: HUMAN,
    });

    expect(updated).toEqual({ id: humanTask.id, state: "done" });
    const after = await task(humanTask.id);
    expect(after.state).toBe("done");
    expect(after.result).toBe("Signed off");
    expect(after.lease_owner).toBeUndefined();
    expect(after.lease_until).toBeUndefined();
  });

  it("cancels an open human task with on_behalf_of and unblocks dependent tasks", async () => {
    const parent = await tasks.taskCreate(AGENT, {
      title: "Publish campaign",
      body: "Waiting on signoff",
      assignee: AGENT,
    });
    await tasks.taskClaim(AGENT, { id: parent.id });
    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Sign off banner",
      body: "Check copy",
      assignee: HUMAN,
      blocks: parent.id,
    });
    const dependent = await tasks.taskCreate(AGENT, {
      title: "Schedule emails",
      body: "Depends on signoff",
      assignee: OTHER,
      depends_on: [humanTask.id],
    });

    const updated = await tasks.taskUpdate(AGENT, {
      id: humanTask.id,
      state: "cancelled",
      on_behalf_of: HUMAN,
    });

    expect(updated).toEqual({
      id: humanTask.id,
      state: "cancelled",
      unblocked_parent: parent.id,
    });
    expect((await task(humanTask.id)).state).toBe("cancelled");
    expect((await task(parent.id)).state).toBe("open");
    expect((await task(dependent.id)).ready).toBe(true);

    const cancelEvent = await desk.storage.get<{ actor: string | null; payload: string }>(
      "SELECT actor, payload FROM events WHERE kind = 'task.cancelled' AND concept_id = ?",
      [humanTask.id],
    );
    expect(cancelEvent?.actor).toBe(AGENT);
    expect(JSON.parse(cancelEvent?.payload ?? "{}")).toMatchObject({ on_behalf_of: HUMAN });
  });

  it("rejects invalid on_behalf_of, mismatched assignees, third-party leases, invalid transitions, and ACL violations", async () => {
    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Human decision",
      body: "Decide A or B",
      assignee: HUMAN,
    });
    const otherHumanTask = await tasks.taskCreate(AGENT, {
      title: "Other human decision",
      body: "Assigned to Anna",
      assignee: "human:anna",
    });
    const agentTask = await tasks.taskCreate(AGENT, {
      title: "Agent task",
      body: "Assigned to agent",
      assignee: AGENT,
    });
    const unassignedTask = await tasks.taskCreate(AGENT, {
      title: "Unassigned task",
      body: "No assignee",
    });

    // Non-human or malformed on_behalf_of -> INVALID_INPUT
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: humanTask.id,
          state: "done",
          result: "ok",
          on_behalf_of: OTHER,
        }),
      ),
    ).toBe("INVALID_INPUT");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: humanTask.id,
          state: "done",
          result: "ok",
          on_behalf_of: "not-an-actor",
        }),
      ),
    ).toBe("INVALID_INPUT");

    // Assigned to different human / agent / unassigned -> NOT_ASSIGNED_TO_YOU
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: otherHumanTask.id,
          state: "done",
          result: "ok",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: agentTask.id,
          state: "done",
          result: "ok",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: unassignedTask.id,
          state: "done",
          result: "ok",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");

    // Missing or blank result -> INVALID_TRANSITION
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: humanTask.id,
          state: "done",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("INVALID_TRANSITION");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: humanTask.id,
          state: "done",
          result: "   ",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("INVALID_TRANSITION");

    // Blocked human task -> INVALID_TRANSITION
    await tasks.taskCreate(AGENT, {
      title: "Blocker for human task",
      body: "Blocks the human task",
      blocks: humanTask.id,
    });
    expect((await task(humanTask.id)).state).toBe("blocked");
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: humanTask.id,
          state: "done",
          result: "Trying to skip block",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("INVALID_TRANSITION");

    // Lease held by a third actor -> LEASE_HELD
    const leasedHumanTask = await tasks.taskCreate(OTHER, {
      title: "Leased by third actor",
      body: "Test lease conflict",
      assignee: HUMAN,
    });
    await desk.storage.run(
      "UPDATE tasks SET state = 'claimed', lease_owner = ?, lease_until = ? WHERE concept_id = ?",
      [OTHER, "2026-12-16T00:00:00.000Z", leasedHumanTask.id],
    );
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, {
          id: leasedHumanTask.id,
          state: "done",
          result: "Should fail",
          on_behalf_of: HUMAN,
        }),
      ),
    ).toBe("LEASE_HELD");

    // ACL write restriction on caller still returns FORBIDDEN / NOT_FOUND
    const aclTask = await tasks.taskCreate(AGENT, {
      title: "ACL protected human task",
      body: "Must honor caller ACL",
      assignee: HUMAN,
    });
    const readOnlyAcl = createAclView(AGENT, [{ actor: AGENT, prefix: "tasks/", access: "read" }]);
    expect(
      await errorCode(() =>
        tasks.taskUpdate(
          AGENT,
          { id: aclTask.id, state: "done", result: "Bypass attempt", on_behalf_of: HUMAN },
          { acl: readOnlyAcl },
        ),
      ),
    ).toBe("FORBIDDEN");

    const hiddenAcl = createAclView(AGENT, [{ actor: AGENT, prefix: "tasks/", access: "none" }]);
    expect(
      await errorCode(() =>
        tasks.taskUpdate(
          AGENT,
          { id: aclTask.id, state: "done", result: "Hidden attempt", on_behalf_of: HUMAN },
          { acl: hiddenAcl },
        ),
      ),
    ).toBe("NOT_FOUND");
  });

  it("rejects comment-only and metadata-only on_behalf_of updates on tasks not assigned to that human or leased by another actor, without forging audit events", async () => {
    const unassigned = await tasks.taskCreate(AGENT, { title: "Unassigned", body: "x" });
    const otherHuman = await tasks.taskCreate(AGENT, {
      title: "Other human",
      body: "x",
      assignee: "human:other",
    });
    const leasedByOther = await tasks.taskCreate(OTHER, {
      title: "Agent B work",
      body: "x",
      assignee: OTHER,
    });
    await tasks.taskClaim(OTHER, { id: leasedByOther.id });
    const humanLeasedByOther = await tasks.taskCreate(OTHER, {
      title: "Human task claimed by agent B",
      body: "x",
      assignee: HUMAN,
    });
    await desk.storage.run(
      "UPDATE tasks SET state = 'claimed', lease_owner = ?, lease_until = ? WHERE concept_id = ?",
      [OTHER, "2099-12-16T00:00:00.000Z", humanLeasedByOther.id],
    );
    const countForged = async () =>
      (
        await desk.storage.all<{ payload: string }>(
          "SELECT payload FROM events WHERE payload LIKE ?",
          ["%on_behalf_of%"],
        )
      ).length;
    const before = await countForged();

    const mutations: Record<string, unknown>[] = [
      { comment: "forged comment" },
      { priority: 1 },
      { start_date: "2026-12-01", due_date: "2026-12-31" },
      { tags_add: ["forged"] },
    ];
    for (const m of mutations) {
      for (const id of [unassigned.id, otherHuman.id, leasedByOther.id]) {
        expect(
          await errorCode(() =>
            tasks.taskUpdate(AGENT, { id, on_behalf_of: HUMAN, ...m } as never),
          ),
        ).toBe("NOT_ASSIGNED_TO_YOU");
      }
      expect(
        await errorCode(() =>
          tasks.taskUpdate(AGENT, {
            id: humanLeasedByOther.id,
            on_behalf_of: HUMAN,
            ...m,
          } as never),
        ),
      ).toBe("LEASE_HELD");
    }
    expect(await countForged()).toBe(before);
  });

  it("still allows comment-only and metadata on_behalf_of updates on an unleased task assigned to that human", async () => {
    const humanTask = await tasks.taskCreate(AGENT, { title: "Mine", body: "x", assignee: HUMAN });
    await tasks.taskUpdate(AGENT, { id: humanTask.id, comment: "noted", on_behalf_of: HUMAN });
    await tasks.taskUpdate(AGENT, { id: humanTask.id, priority: 1, on_behalf_of: HUMAN } as never);
    const done = await tasks.taskUpdate(AGENT, {
      id: humanTask.id,
      state: "done",
      result: "ok",
      on_behalf_of: HUMAN,
    });
    expect(done.state).toBe("done");
  });
});

describe("task closure proposals & human completion (Issue #184)", () => {
  it("proposes closure on a human:* task without changing state or lease, round-trips OKF frontmatter, and filters via has_proposal", async () => {
    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Review release notes",
      body: "Check changelog before tagging",
      assignee: HUMAN,
    });
    const agentTask = await tasks.taskCreate(AGENT, {
      title: "Run CI",
      body: "Verify tests",
      assignee: AGENT,
    });

    const proposed = await tasks.taskProposeDone(
      AGENT,
      {
        id: humanTask.id,
        result: "Drafted v0.7.1 release notes; all tests pass.",
        comment: "Ready to tag once approved.",
      },
      { uiBaseUrl: "http://127.0.0.1:4848/" },
    );

    expect(proposed.id).toBe(humanTask.id);
    expect(proposed.state).toBe("open");
    expect(proposed.version).toBe(2);
    expect(proposed.cli_hint).toBe(`loredesk task approve ${humanTask.id}`);
    expect(proposed.ui_url).toBe(`http://127.0.0.1:4848/tasks?selected=${humanTask.id}`);
    expect(proposed.proposed_closure).toEqual({
      result: "Drafted v0.7.1 release notes; all tests pass.",
      comment: "Ready to tag once approved.",
      proposed_by: AGENT,
      proposed_at: desk.clock.now(),
    });

    // Reading the task exposes proposed_closure while state stays open, and OKF frontmatter round-trips it
    const [concept] = (await desk.changes.read({ ids: [humanTask.id] })).concepts;
    expect(concept?.task?.state).toBe("open");
    expect(concept?.task?.proposed_closure).toEqual(proposed.proposed_closure);
    if (!concept) throw new Error("missing concept");
    const parsedDoc = parseConceptFile(serializeConceptFile(conceptToDocument(concept))).document;
    expect(parsedDoc.task?.proposed_closure).toEqual(proposed.proposed_closure);

    // getTaskProposal returns the active proposal (and null on tasks without one)
    const fetched = await tasks.getTaskProposal(humanTask.id);
    expect(fetched).toEqual({
      id: humanTask.id,
      state: "open",
      assignee: HUMAN,
      proposed_closure: proposed.proposed_closure,
    });
    const empty = await tasks.getTaskProposal(agentTask.id);
    expect(empty.proposed_closure).toBeNull();

    // listTasks supports has_proposal filter and includes proposed_closure
    const withProposals = await tasks.listTasks({ has_proposal: true });
    expect(withProposals.map((t) => t.id)).toEqual([humanTask.id]);
    expect(withProposals[0]?.proposed_closure).toEqual(proposed.proposed_closure);

    const withoutProposals = await tasks.listTasks({ has_proposal: false });
    expect(withoutProposals.map((t) => t.id)).toEqual([agentTask.id]);
    expect(withoutProposals[0]?.proposed_closure).toBeUndefined();

    // Anonymous publicRead strips proposed_closure and returns [] for has_proposal: true
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    expect(await fullDesk.publicRead.listTasks({ has_proposal: true })).toEqual([]);
    const publicList = await fullDesk.publicRead.listTasks({});
    expect(publicList.find((t) => t.id === humanTask.id)?.proposed_closure).toBeUndefined();
    const publicReadRes = await fullDesk.publicRead.read({ ids: [humanTask.id] });
    expect(publicReadRes.concepts[0]?.task?.proposed_closure).toBeUndefined();

    // task.done_proposed appears in human's inbox
    const inboxSvc = new InboxService({
      storage: desk.storage,
      changes: desk.changes,
      clock: desk.clock,
    });
    const inbox = await inboxSvc.inbox(HUMAN, { since: 0 });
    const proposedEvt = inbox.events.find((e) => e.kind === "task.done_proposed");
    expect(proposedEvt?.concept_id).toBe(humanTask.id);
    expect(proposedEvt?.summary).toContain("proposed completing");

    // task_update remains strictly fail-closed for agent:* without on_behalf_of
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, { id: humanTask.id, state: "done", result: "bypass" }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
  });

  it("rejects taskProposeDone on non-human tasks, empty result, and finished tasks", async () => {
    const unassigned = await tasks.taskCreate(AGENT, { title: "Unassigned", body: "x" });
    const agentOwned = await tasks.taskCreate(AGENT, {
      title: "Agent owned",
      body: "x",
      assignee: AGENT,
    });
    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Human task",
      body: "x",
      assignee: HUMAN,
    });

    expect(
      await errorCode(() => tasks.taskProposeDone(AGENT, { id: unassigned.id, result: "ok" })),
    ).toBe("INVALID_INPUT");
    expect(
      await errorCode(() => tasks.taskProposeDone(AGENT, { id: agentOwned.id, result: "ok" })),
    ).toBe("INVALID_INPUT");
    expect(
      await errorCode(() => tasks.taskProposeDone(AGENT, { id: humanTask.id, result: "   " })),
    ).toBe("INVALID_INPUT");

    await tasks.taskCompleteHuman(HUMAN, { id: humanTask.id, result: "Already done" });
    expect(
      await errorCode(() => tasks.taskProposeDone(AGENT, { id: humanTask.id, result: "late" })),
    ).toBe("INVALID_TRANSITION");
  });

  it("approves closure proposal with default or edited result/comment and triggers post-completion side effects", async () => {
    const parent = await tasks.taskCreate(AGENT, {
      title: "Blocked agent parent",
      body: "Waiting on human decision",
      assignee: AGENT,
    });
    const blocker = await tasks.taskCreate(AGENT, {
      title: "Approve migration policy",
      body: "Please approve",
      assignee: HUMAN,
      blocks: parent.id,
      due: "2026-12-21",
      recur: "FREQ=DAILY;COUNT=2",
    });

    await tasks.taskProposeDone(AGENT, {
      id: blocker.id,
      result: "Policy verified in docs/security.md",
      comment: "Please confirm",
    });

    // Fail-closed for agent:* and other humans
    expect(await errorCode(() => tasks.taskApproveClosure(AGENT, { id: blocker.id }))).toBe(
      "NOT_ASSIGNED_TO_YOU",
    );
    expect(await errorCode(() => tasks.taskApproveClosure("human:other", { id: blocker.id }))).toBe(
      "NOT_ASSIGNED_TO_YOU",
    );
    expect(
      await errorCode(() => tasks.taskApproveClosure(HUMAN, { id: blocker.id, result: "   " })),
    ).toBe("INVALID_INPUT");

    const approved = await tasks.taskApproveClosure(HUMAN, {
      id: blocker.id,
      result: "Approved policy with note",
      comment: "Signed off by Patryk",
    });
    expect(approved).toMatchObject({
      id: blocker.id,
      state: "done",
      result: "Approved policy with note",
      comment: "Signed off by Patryk",
      approved_by: HUMAN,
      proposed_by: AGENT,
      unblocked_parent: parent.id,
    });

    // Proposal is cleared on completion
    const read = await desk.changes.read({ ids: [blocker.id] });
    expect(read.concepts[0]?.task?.state).toBe("done");
    expect(read.concepts[0]?.task?.result).toBe("Approved policy with note");
    expect(read.concepts[0]?.task?.proposed_closure).toBeUndefined();

    // Parent unblocked and recurrence spawned
    const parentRead = await desk.changes.read({ ids: [parent.id] });
    expect(parentRead.concepts[0]?.task?.state).toBe("open");
    const allTasks = await tasks.listTasks({});
    expect(
      allTasks.some((t) => t.title === "Approve migration policy" && t.id !== blocker.id),
    ).toBe(true);

    // Events recorded: task.closure_approved, task.done, task.commented
    const events = await desk.storage.all<{ kind: string; actor: string }>(
      "SELECT kind, actor FROM events WHERE concept_id = ? ORDER BY seq",
      [blocker.id],
    );
    expect(events.map((e) => e.kind)).toContain("task.done_proposed");
    expect(events.map((e) => e.kind)).toContain("task.closure_approved");
    expect(events.map((e) => e.kind)).toContain("task.done");
    expect(events.map((e) => e.kind)).toContain("task.commented");
  });

  it("dismisses closure proposal while keeping task open/claimed and lease intact", async () => {
    const task = await tasks.taskCreate(AGENT, {
      title: "Verify vault backup",
      body: "Check backup",
      assignee: HUMAN,
    });
    await tasks.taskClaim(HUMAN, { id: task.id });
    await tasks.taskProposeDone(AGENT, {
      id: task.id,
      result: "Backup verified",
    });

    // Fail-closed for agent:* and other human
    expect(await errorCode(() => tasks.taskDismissClosure(AGENT, { id: task.id }))).toBe(
      "NOT_ASSIGNED_TO_YOU",
    );
    expect(await errorCode(() => tasks.taskDismissClosure("human:other", { id: task.id }))).toBe(
      "NOT_ASSIGNED_TO_YOU",
    );

    const dismissed = await tasks.taskDismissClosure(HUMAN, {
      id: task.id,
      reason: "Missing restore test",
    });
    expect(dismissed).toMatchObject({
      id: task.id,
      state: "claimed",
      dismissed_by: HUMAN,
      proposed_by: AGENT,
    });

    // Lease stays intact and proposal is gone
    const read = await desk.changes.read({ ids: [task.id] });
    expect(read.concepts[0]?.task?.state).toBe("claimed");
    expect(read.concepts[0]?.task?.lease_owner).toBe(HUMAN);
    expect(read.concepts[0]?.task?.proposed_closure).toBeUndefined();

    // Second dismiss fails with INVALID_TRANSITION
    expect(await errorCode(() => tasks.taskDismissClosure(HUMAN, { id: task.id }))).toBe(
      "INVALID_TRANSITION",
    );
  });

  it("completes open or claimed tasks via taskCompleteHuman (with or without pending proposal)", async () => {
    const openTask = await tasks.taskCreate(AGENT, {
      title: "Direct human completion",
      body: "Do it",
      assignee: HUMAN,
    });
    const proposedTask = await tasks.taskCreate(AGENT, {
      title: "Proposed human completion",
      body: "Do it",
      assignee: HUMAN,
    });
    await tasks.taskProposeDone(AGENT, {
      id: proposedTask.id,
      result: "Agent summary result",
    });

    // Fail-closed for agent:*
    expect(await errorCode(() => tasks.taskCompleteHuman(AGENT, { id: openTask.id }))).toBe(
      "NOT_ASSIGNED_TO_YOU",
    );

    const done1 = await tasks.taskCompleteHuman(HUMAN, { id: openTask.id });
    expect(done1).toMatchObject({
      id: openTask.id,
      state: "done",
      result: "Done",
      completed_by: HUMAN,
    });
    expect(done1.proposed_by).toBeUndefined();

    const done2 = await tasks.taskCompleteHuman(HUMAN, { id: proposedTask.id });
    expect(done2).toMatchObject({
      id: proposedTask.id,
      state: "done",
      result: "Agent summary result",
      completed_by: HUMAN,
      proposed_by: AGENT,
    });

    // task.closure_approved was emitted when completing a task with pending proposal
    const events = await desk.storage.all<{ kind: string }>(
      "SELECT kind FROM events WHERE concept_id = ?",
      [proposedTask.id],
    );
    expect(events.map((e) => e.kind)).toContain("task.closure_approved");
  });

  it("rejects approving or completing a blocked task and clears proposed_closure on cancel", async () => {
    const main = await tasks.taskCreate(AGENT, {
      title: "Main human task",
      body: "Wait for sub-question",
      assignee: HUMAN,
    });
    await tasks.taskCreate(AGENT, {
      title: "Blocking sub-question",
      body: "Need info",
      assignee: HUMAN,
      blocks: main.id,
    });
    await tasks.taskProposeDone(AGENT, { id: main.id, result: "Tentative" });

    expect(await errorCode(() => tasks.taskApproveClosure(HUMAN, { id: main.id }))).toBe(
      "INVALID_TRANSITION",
    );
    expect(await errorCode(() => tasks.taskCompleteHuman(HUMAN, { id: main.id }))).toBe(
      "INVALID_TRANSITION",
    );

    // Cancelling via taskUpdate clears proposed_closure
    await tasks.taskUpdate(HUMAN, { id: main.id, state: "cancelled" });
    const afterCancel = await desk.changes.read({ ids: [main.id] });
    expect(afterCancel.concepts[0]?.task?.proposed_closure).toBeUndefined();
  });

  it("redacts proposed_closure.result and comment for read-only ACL actors when body redaction is enabled", async () => {
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    await fullDesk.actors.addActor("agent:reader", { name: "Reader" });
    await fullDesk.changes.write(HUMAN, {
      id: "secret/keys",
      type: "Note",
      title: "Secret Keys",
      body: "Top secret",
    });
    await fullDesk.acl.set("agent:reader", "", "read");
    await fullDesk.acl.set("agent:reader", "secret/", "none");
    await fullDesk.acl.setBodyRedaction(true);
    const readerAcl = await fullDesk.acl.viewFor("agent:reader");

    const task = await fullDesk.tasks.taskCreate(AGENT, {
      title: "Audit keys",
      body: "Check docs",
      assignee: HUMAN,
    });
    await fullDesk.tasks.taskProposeDone(AGENT, {
      id: task.id,
      result: "Checked [Secret](../secret/keys.md) ok",
      comment: "Ref secret/keys done",
    });

    const proposalRes = await fullDesk.tasks.getTaskProposal(task.id, { acl: readerAcl });
    expect(proposalRes.proposed_closure?.result).not.toContain("secret/keys");
    expect(proposalRes.proposed_closure?.comment).not.toContain("secret/keys");

    const listed = await fullDesk.tasks.listTasks({ has_proposal: true }, { acl: readerAcl });
    expect(listed[0]?.proposed_closure?.result).not.toContain("secret/keys");
    expect(listed[0]?.proposed_closure?.comment).not.toContain("secret/keys");
  });

  it("listTasks attaches latest_comment and comment_count in a single batch and respects ACL body redaction", async () => {
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    await fullDesk.actors.addActor("agent:reviewer", { name: "Reviewer" });
    await fullDesk.actors.addActor("agent:reader", { name: "Reader" });

    // Task A: 0 comments
    const taskZero = await fullDesk.tasks.taskCreate(AGENT, {
      title: "Zero comments task",
      body: "No chatter here",
      assignee: HUMAN,
    });

    // Task B: 1 comment
    const taskOne = await fullDesk.tasks.taskCreate(AGENT, {
      title: "One comment task",
      body: "Check migration",
      assignee: HUMAN,
    });
    desk.clock.advance(60_000);
    await fullDesk.tasks.taskUpdate(AGENT, {
      id: taskOne.id,
      comment: "Single note on migration",
    });

    // Task C: 3 comments from multiple actors
    const taskMulti = await fullDesk.tasks.taskCreate(AGENT, {
      title: "Multi comment task",
      body: "Decide minimum isolation",
      assignee: HUMAN,
    });
    desk.clock.advance(60_000);
    await fullDesk.tasks.taskUpdate(AGENT, {
      id: taskMulti.id,
      comment: "First probe: seccomp BPF works",
    });
    desk.clock.advance(60_000);
    await fullDesk.tasks.taskUpdate("agent:reviewer", {
      id: taskMulti.id,
      comment: "Second note: check fallback flag",
    });
    desk.clock.advance(60_000);
    const latestAt = desk.clock.now();
    await fullDesk.tasks.taskUpdate(AGENT, {
      id: taskMulti.id,
      comment: "Third & latest: see secret/keys for comparison",
    });

    const listed = await fullDesk.tasks.listTasks({});
    const byId = new Map(listed.map((t) => [t.id, t]));

    const itemZero = byId.get(taskZero.id);
    expect(itemZero).toBeDefined();
    expect(itemZero?.comment_count).toBeUndefined();
    expect(itemZero?.latest_comment).toBeUndefined();

    const itemOne = byId.get(taskOne.id);
    expect(itemOne?.comment_count).toBe(1);
    expect(itemOne?.latest_comment).toMatchObject({
      actor: AGENT,
      comment: "Single note on migration",
    });
    expect(typeof itemOne?.latest_comment?.seq).toBe("number");

    const itemMulti = byId.get(taskMulti.id);
    expect(itemMulti?.comment_count).toBe(3);
    expect(itemMulti?.latest_comment).toMatchObject({
      actor: AGENT,
      comment: "Third & latest: see secret/keys for comparison",
      at: latestAt,
    });
    expect(itemMulti?.latest_comment?.seq).toBeGreaterThan(itemOne?.latest_comment?.seq ?? 0);

    // Read-only ACL redacts hidden concept IDs in latest_comment.comment
    await fullDesk.changes.write(HUMAN, {
      id: "secret/keys",
      type: "Note",
      title: "Secret Keys",
      body: "Top secret",
    });
    await fullDesk.acl.set("agent:reader", "", "read");
    await fullDesk.acl.set("agent:reader", "secret/", "none");
    await fullDesk.acl.setBodyRedaction(true);
    const readerAcl = await fullDesk.acl.viewFor("agent:reader");

    const redactedList = await fullDesk.tasks.listTasks({}, { acl: readerAcl });
    const redactedMulti = redactedList.find((t) => t.id === taskMulti.id);
    expect(redactedMulti?.comment_count).toBe(3);
    expect(redactedMulti?.latest_comment?.comment).not.toContain("secret/keys");
    expect(redactedMulti?.latest_comment?.comment).toContain("[redacted]");
  });

  describe("explicit sort_order and transactional taskReorder", () => {
    it("supports sort_order on taskCreate and taskUpdate (int, 0, negative, null clear, invalid rejected)", async () => {
      const t0 = await tasks.taskCreate(AGENT, {
        title: "Zero rank",
        body: "rank 0",
        sort_order: 0,
      });
      const tNeg = await tasks.taskCreate(AGENT, {
        title: "Negative rank",
        body: "rank -5",
        sort_order: -5,
      });
      const tNull = await tasks.taskCreate(AGENT, {
        title: "Null rank",
        body: "no explicit rank",
        sort_order: null,
      });
      const tMin = await tasks.taskCreate(AGENT, {
        title: "Min int32 rank",
        body: "rank min int32",
        sort_order: MIN_SORT_ORDER,
      });
      const tMax = await tasks.taskCreate(AGENT, {
        title: "Max int32 rank",
        body: "rank max int32",
        sort_order: MAX_SORT_ORDER,
      });

      const read0 = await desk.changes.read({ ids: [t0.id, tNeg.id, tNull.id, tMin.id, tMax.id] });
      const byId = new Map(read0.concepts.map((c) => [c.id, c]));
      expect(byId.get(t0.id)?.task?.sort_order).toBe(0);
      expect(byId.get(tNeg.id)?.task?.sort_order).toBe(-5);
      expect(byId.get(tNull.id)?.task?.sort_order).toBeUndefined();
      expect(byId.get(tMin.id)?.task?.sort_order).toBe(MIN_SORT_ORDER);
      expect(byId.get(tMax.id)?.task?.sort_order).toBe(MAX_SORT_ORDER);

      // Reject float, NaN, and out-of-range int32 bounds on taskCreate
      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, { title: "Bad float", body: "x", sort_order: 1.5 }),
        ),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, { title: "Bad NaN", body: "x", sort_order: Number.NaN }),
        ),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, {
            title: "Overflow int32",
            body: "x",
            sort_order: MAX_SORT_ORDER + 1,
          }),
        ),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, {
            title: "Underflow int32",
            body: "x",
            sort_order: MIN_SORT_ORDER - 1,
          }),
        ),
      ).toBe("INVALID_INPUT");

      // Update sort_order to positive int and int32 boundaries, then clear with null
      await tasks.taskUpdate(AGENT, { id: tNull.id, sort_order: 42 });
      expect((await desk.changes.read({ ids: [tNull.id] })).concepts[0]?.task?.sort_order).toBe(42);
      await tasks.taskUpdate(AGENT, { id: tNull.id, sort_order: MIN_SORT_ORDER });
      expect((await desk.changes.read({ ids: [tNull.id] })).concepts[0]?.task?.sort_order).toBe(
        MIN_SORT_ORDER,
      );
      await tasks.taskUpdate(AGENT, { id: tNull.id, sort_order: MAX_SORT_ORDER });
      expect((await desk.changes.read({ ids: [tNull.id] })).concepts[0]?.task?.sort_order).toBe(
        MAX_SORT_ORDER,
      );

      await tasks.taskUpdate(AGENT, { id: tNull.id, sort_order: null });
      expect(
        (await desk.changes.read({ ids: [tNull.id] })).concepts[0]?.task?.sort_order,
      ).toBeUndefined();

      // Reject invalid float / Infinity / out-of-range int32 on taskUpdate
      expect(await errorCode(() => tasks.taskUpdate(AGENT, { id: t0.id, sort_order: 2.75 }))).toBe(
        "INVALID_INPUT",
      );
      expect(
        await errorCode(() =>
          tasks.taskUpdate(AGENT, { id: t0.id, sort_order: Number.POSITIVE_INFINITY }),
        ),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskUpdate(AGENT, { id: t0.id, sort_order: MAX_SORT_ORDER + 1 }),
        ),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskUpdate(AGENT, { id: t0.id, sort_order: MIN_SORT_ORDER - 1 }),
        ),
      ).toBe("INVALID_INPUT");
    });

    it("orders listTasks and projectRoadmap by sort_order ASC (nulls last) even when later items have newer updated_at", async () => {
      await projects.projectCreate(HUMAN, {
        slug: "ordered-epics",
        title: "Ordered Epics",
        goal: "Verify explicit epic order",
        kinds: ["epic", "task"],
      });

      const e01 = await tasks.taskCreate(HUMAN, {
        title: "[e01] First epic",
        body: "first",
        project: "projects/ordered-epics",
        kind: "epic",
        sort_order: 1,
      });
      desk.clock.advance(60_000);
      const e02 = await tasks.taskCreate(HUMAN, {
        title: "[e02] Second epic",
        body: "second",
        project: "projects/ordered-epics",
        kind: "epic",
        sort_order: 2,
      });
      desk.clock.advance(60_000);
      const e03 = await tasks.taskCreate(HUMAN, {
        title: "[e03] Third epic",
        body: "third",
        project: "projects/ordered-epics",
        kind: "epic",
        sort_order: 3,
      });
      desk.clock.advance(60_000);
      // Unordered epic with higher priority (0) and newer updated_at still sorts AFTER explicit sort_order
      const eUnorderedOld = await tasks.taskCreate(HUMAN, {
        title: "[e99] Unordered urgent",
        body: "unordered",
        project: "projects/ordered-epics",
        kind: "epic",
        priority: 0,
      });
      desk.clock.advance(60_000);
      const eUnorderedNew = await tasks.taskCreate(HUMAN, {
        title: "[e98] Unordered normal newer",
        body: "unordered newer",
        project: "projects/ordered-epics",
        kind: "epic",
        priority: 2,
      });

      // Touch e03 so its updated_at is newest of all
      desk.clock.advance(60_000);
      await tasks.taskUpdate(HUMAN, { id: e03.id, tags_add: ["touched"] });

      const listed = await tasks.listTasks({ project: "projects/ordered-epics" });
      expect(listed.map((t) => t.id)).toEqual([
        e01.id,
        e02.id,
        e03.id,
        eUnorderedOld.id,
        eUnorderedNew.id,
      ]);
      expect(listed.map((t) => t.sort_order)).toEqual([1, 2, 3, null, null]);

      const roadmap = await tasks.projectRoadmap({ project: "projects/ordered-epics" });
      expect(roadmap.epics.map((e) => e.id)).toEqual([
        e01.id,
        e02.id,
        e03.id,
        eUnorderedOld.id,
        eUnorderedNew.id,
      ]);
      expect(roadmap.epics.map((e) => e.sort_order)).toEqual([1, 2, 3, null, null]);
    });

    it("uses sort_order as tie-breaker in taskClaim (#nextInQueue) while keeping priority first", async () => {
      await projects.projectCreate(HUMAN, {
        slug: "claim-queue",
        title: "Claim Queue",
        goal: "Check claim order",
        kinds: ["task"],
      });

      // Created first, priority 2, sort_order 10
      const olderRank10 = await tasks.taskCreate(HUMAN, {
        title: "P2 rank 10",
        body: "body",
        project: "projects/claim-queue",
        priority: 2,
        sort_order: 10,
      });
      desk.clock.advance(60_000);
      // Created second, priority 2, sort_order 1 -> beats olderRank10 on equal priority
      const newerRank1 = await tasks.taskCreate(HUMAN, {
        title: "P2 rank 1",
        body: "body",
        project: "projects/claim-queue",
        priority: 2,
        sort_order: 1,
      });
      desk.clock.advance(60_000);
      // Created third, priority 2, sort_order null -> comes after explicit sort_order
      const p2Null = await tasks.taskCreate(HUMAN, {
        title: "P2 null rank",
        body: "body",
        project: "projects/claim-queue",
        priority: 2,
      });
      desk.clock.advance(60_000);
      // Created last, priority 1, sort_order null -> STILL wins first because priority stays primary
      const p1Null = await tasks.taskCreate(HUMAN, {
        title: "P1 null rank",
        body: "body",
        project: "projects/claim-queue",
        priority: 1,
      });

      const c1 = await tasks.taskClaim(AGENT, { project: "projects/claim-queue" });
      expect(c1.task.id).toBe(p1Null.id);
      const c2 = await tasks.taskClaim(AGENT, { project: "projects/claim-queue" });
      expect(c2.task.id).toBe(newerRank1.id);
      const c3 = await tasks.taskClaim(AGENT, { project: "projects/claim-queue" });
      expect(c3.task.id).toBe(olderRank10.id);
      const c4 = await tasks.taskClaim(AGENT, { project: "projects/claim-queue" });
      expect(c4.task.id).toBe(p2Null.id);
    });

    it("taskReorder assigns sequential sort_order atomically, supports custom start and short ids, and rolls back on errors", async () => {
      await projects.projectCreate(HUMAN, {
        slug: "reorder-proj",
        title: "Reorder Proj",
        goal: "Test reorder",
        kinds: ["epic", "task"],
      });

      const a = await tasks.taskCreate(HUMAN, {
        title: "[e01] Alpha",
        body: "a",
        project: "projects/reorder-proj",
        kind: "epic",
      });
      desk.clock.advance(10_000);
      const b = await tasks.taskCreate(HUMAN, {
        title: "[e02] Beta",
        body: "b",
        project: "projects/reorder-proj",
        kind: "epic",
      });
      desk.clock.advance(10_000);
      const c = await tasks.taskCreate(HUMAN, {
        title: "[e03] Gamma",
        body: "c",
        project: "projects/reorder-proj",
        kind: "epic",
      });

      // Default before reorder: newest updated_at first -> c, b, a
      expect(
        (await tasks.listTasks({ project: "projects/reorder-proj" })).map((t) => t.id),
      ).toEqual([c.id, b.id, a.id]);

      // Reorder with custom start=10 and a bare short id for b
      const shortB = b.id.replace(/^tasks\//, "");
      const res = await tasks.taskReorder(HUMAN, {
        task_ids: [a.id, shortB, c.id],
        start: 10,
      });
      expect(res).toEqual({
        reordered: [
          { id: a.id, sort_order: 10, version: 2 },
          { id: b.id, sort_order: 11, version: 2 },
          { id: c.id, sort_order: 12, version: 2 },
        ],
      });

      // Verify exact list order
      const afterReorder = await tasks.listTasks({ project: "projects/reorder-proj" });
      expect(afterReorder.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
        { id: a.id, sort_order: 10 },
        { id: b.id, sort_order: 11 },
        { id: c.id, sort_order: 12 },
      ]);

      // Idempotent reorder does not bump versions when sort_order is already identical
      const resIdempotent = await tasks.taskReorder(HUMAN, {
        task_ids: [a.id, b.id, c.id],
        start: 10,
      });
      expect(resIdempotent.reordered.map((r) => r.version)).toEqual([2, 2, 2]);

      // Validation errors: empty array, duplicates (including bare vs full), invalid start
      expect(await errorCode(() => tasks.taskReorder(HUMAN, { task_ids: [] }))).toBe(
        "INVALID_INPUT",
      );
      expect(await errorCode(() => tasks.taskReorder(HUMAN, { task_ids: [a.id, a.id] }))).toBe(
        "INVALID_INPUT",
      );
      expect(await errorCode(() => tasks.taskReorder(HUMAN, { task_ids: [b.id, shortB] }))).toBe(
        "INVALID_INPUT",
      );
      expect(
        await errorCode(() => tasks.taskReorder(HUMAN, { task_ids: [a.id], start: 1.5 })),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskReorder(HUMAN, { task_ids: [a.id], start: MIN_SORT_ORDER - 1 }),
        ),
      ).toBe("INVALID_INPUT");
      expect(
        await errorCode(() =>
          tasks.taskReorder(HUMAN, { task_ids: [a.id], start: MAX_SORT_ORDER + 1 }),
        ),
      ).toBe("INVALID_INPUT");
      // Overflow across batch: start = MAX_SORT_ORDER with 2 tasks fails before any mutation
      expect(
        await errorCode(() =>
          tasks.taskReorder(HUMAN, { task_ids: [a.id, b.id], start: MAX_SORT_ORDER }),
        ),
      ).toBe("INVALID_INPUT");

      const afterOverflow = await tasks.listTasks({ project: "projects/reorder-proj" });
      expect(afterOverflow.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
        { id: a.id, sort_order: 10 },
        { id: b.id, sort_order: 11 },
        { id: c.id, sort_order: 12 },
      ]);
      const readAfterOverflow = await desk.changes.read({ ids: [a.id, b.id, c.id] });
      expect(readAfterOverflow.concepts.map((item) => item.version)).toEqual([2, 2, 2]);

      // Exact boundary values on taskReorder succeed
      const atMin = await tasks.taskReorder(HUMAN, {
        task_ids: [a.id],
        start: MIN_SORT_ORDER,
      });
      expect(atMin).toEqual({
        reordered: [{ id: a.id, sort_order: MIN_SORT_ORDER, version: 3 }],
      });
      const atMax = await tasks.taskReorder(HUMAN, {
        task_ids: [c.id],
        start: MAX_SORT_ORDER,
      });
      expect(atMax).toEqual({
        reordered: [{ id: c.id, sort_order: MAX_SORT_ORDER, version: 3 }],
      });

      // Restore 10, 11, 12 before missing-id rollback assertion
      await tasks.taskReorder(HUMAN, { task_ids: [a.id, b.id, c.id], start: 10 });

      // Atomicity: missing ID in the batch rolls back ALL changes (no task modified)
      expect(
        await errorCode(() =>
          tasks.taskReorder(HUMAN, {
            task_ids: [c.id, b.id, "tasks/t-zzzzzz"],
            start: 0,
          }),
        ),
      ).toBe("NOT_FOUND");

      const afterFailed = await tasks.listTasks({ project: "projects/reorder-proj" });
      expect(afterFailed.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
        { id: a.id, sort_order: 10 },
        { id: b.id, sort_order: 11 },
        { id: c.id, sort_order: 12 },
      ]);
      const readC = await desk.changes.read({ ids: [c.id] });
      expect(readC.concepts[0]?.version).toBe(4);
    });

    it("preserves task.sort_order across OKF frontmatter export and import, warning on invalid values", async () => {
      const { renderBundle } = await import("../okf/export.js");
      const { importFiles } = await import("../okf/import.js");

      const created = await tasks.taskCreate(HUMAN, {
        title: "Roundtrip ordered task",
        body: "Body text",
        sort_order: 7,
      });

      const bundle = await renderBundle(desk.storage, { clock: desk.clock });
      const taskContent = bundle.files.get(`${created.id}.md`);
      expect(taskContent).toContain("sort_order: 7");

      // Import into a fresh desk and verify sort_order survives roundtrip
      const freshDesk = await createTestDesk(desk.clock.now());
      try {
        const bundleFiles = [...bundle.files.entries()].map(([path, content]) => ({
          path,
          content,
        }));
        const imported = await importFiles(freshDesk.changes, HUMAN, bundleFiles);
        expect(imported.warnings).toEqual([]);
        const readBack = await freshDesk.changes.read({ ids: [created.id] });
        expect(readBack.concepts[0]?.task?.sort_order).toBe(7);

        // Invalid non-integer sort_order in OKF frontmatter produces a warning and is ignored
        const badImport = await importFiles(freshDesk.changes, HUMAN, [
          {
            path: "tasks/t-badord.md",
            content:
              "---\ntype: Task\ntitle: Bad Sort Order\ntask:\n  kind: task\n  state: open\n  created_by: human:patryk\n  priority: 2\n  sort_order: 3.14\n---\n\nBody.\n",
          },
        ]);
        expect(badImport.warnings.some((w) => w.message.includes("Invalid task.sort_order"))).toBe(
          true,
        );
        const badRead = await freshDesk.changes.read({ ids: ["tasks/t-badord"] });
        expect(badRead.concepts[0]?.task?.sort_order).toBeUndefined();

        // Direct parseTaskNamespace int32 boundary checks
        const validWarnings: ImportWarning[] = [];
        expect(
          parseTaskNamespace({ sort_order: MIN_SORT_ORDER }, HUMAN, "tasks/t-min.md", validWarnings)
            .sort_order,
        ).toBe(MIN_SORT_ORDER);
        expect(
          parseTaskNamespace({ sort_order: MAX_SORT_ORDER }, HUMAN, "tasks/t-max.md", validWarnings)
            .sort_order,
        ).toBe(MAX_SORT_ORDER);
        expect(validWarnings).toEqual([]);

        const highWarnings: ImportWarning[] = [];
        expect(
          parseTaskNamespace(
            { sort_order: MAX_SORT_ORDER + 1 },
            HUMAN,
            "tasks/t-high.md",
            highWarnings,
          ).sort_order,
        ).toBeUndefined();
        expect(highWarnings).toEqual([
          {
            code: "INVALID_NAMESPACE",
            path: "tasks/t-high.md",
            message: `Invalid task.sort_order '${MAX_SORT_ORDER + 1}', ignored`,
          },
        ]);

        const lowWarnings: ImportWarning[] = [];
        expect(
          parseTaskNamespace(
            { sort_order: MIN_SORT_ORDER - 1 },
            HUMAN,
            "tasks/t-low.md",
            lowWarnings,
          ).sort_order,
        ).toBeUndefined();
        expect(lowWarnings).toEqual([
          {
            code: "INVALID_NAMESPACE",
            path: "tasks/t-low.md",
            message: `Invalid task.sort_order '${MIN_SORT_ORDER - 1}', ignored`,
          },
        ]);
      } finally {
        await freshDesk.storage.close();
      }
    });
  });

  describe("explicit id and on_conflict (Issue #211)", () => {
    it("normalizes explicit repo-style task ids under tasks/ and returns created/skipped flags", async () => {
      const a = await tasks.taskCreate(AGENT, {
        id: "E02-S04",
        title: "Story 4",
        body: "Implement story 4",
      });
      expect(a).toEqual({
        id: "tasks/e02-s04",
        state: "open",
        ready: true,
        created: true,
        skipped: false,
      });

      const b = await tasks.taskCreate(AGENT, {
        id: "E03",
        title: "Epic 3",
        body: "Epic 3 body",
      });
      expect(b.id).toBe("tasks/e03");
      expect(b.created).toBe(true);
      expect(b.skipped).toBe(false);

      const c = await tasks.taskCreate(AGENT, {
        id: "tasks/TASK-42",
        title: "Task 42",
        body: "Task 42 body",
      });
      expect(c.id).toBe("tasks/task-42");

      const d = await tasks.taskCreate(AGENT, {
        id: "plan/E02-S05",
        title: "Nested Story 5",
        body: "Nested",
      });
      expect(d.id).toBe("tasks/plan/e02-s05");
    });

    it("rejects invalid and reserved explicit task ids", async () => {
      const invalidIds = [
        "",
        "../evil",
        "E02 S04",
        "tasks",
        "tasks/e02.md",
        "E02.MD",
        "a\\b",
        "/e01",
        "e01/",
        "a//b",
        "a\0b",
        "a".repeat(201),
        "a".repeat(195), // 6 + 195 = 201 after tasks/ prefix
      ];
      for (const badId of invalidIds) {
        expect(
          await errorCode(() => tasks.taskCreate(AGENT, { id: badId, title: "bad", body: "bad" })),
          `Expected INVALID_ID for ${JSON.stringify(badId)}`,
        ).toBe("INVALID_ID");
      }

      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, { id: "tasks/index", title: "reserved", body: "bad" }),
        ),
      ).toBe("RESERVED_ID");
      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, { id: "log", title: "reserved", body: "bad" }),
        ),
      ).toBe("RESERVED_ID");
    });

    it("rejects collisions with ALREADY_EXISTS under default on_conflict: 'error' without mutating", async () => {
      await tasks.taskCreate(AGENT, {
        id: "E02-S04",
        title: "Original title",
        body: "Original body",
      });

      const changesBefore = await desk.storage.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM changes",
      );
      expect(
        await errorCode(() =>
          tasks.taskCreate(AGENT, {
            id: "tasks/e02-s04",
            title: "Overwriting title",
            body: "Overwriting body",
          }),
        ),
      ).toBe("ALREADY_EXISTS");

      const [existing] = (await desk.changes.read({ ids: ["tasks/e02-s04"] })).concepts;
      expect(existing?.title).toBe("Original title");
      expect(existing?.body).toBe("Original body");
      const changesAfter = await desk.storage.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM changes",
      );
      expect(changesAfter).toEqual(changesBefore);
    });

    it("preserves closed task state, body, result, dependencies, and refs under on_conflict: 'skip' with zero new changes or events", async () => {
      const dep = await tasks.taskCreate(AGENT, {
        id: "E02-S01",
        title: "Dependency",
        body: "Dep body",
      });
      await tasks.taskClaim(AGENT, { id: dep.id });
      await tasks.taskUpdate(AGENT, { id: dep.id, state: "done", result: "Dep finished" });

      const blockerTarget = await tasks.taskCreate(AGENT, {
        id: "E02-S09",
        title: "Unrelated open task",
        body: "Should stay open",
      });

      const story = await tasks.taskCreate(AGENT, {
        id: "E02-S04",
        title: "Original story",
        body: "Original story body",
        depends_on: [dep.id],
        refs: [{ type: "pr", url: "https://example.com/pr/1", name: "PR 1" }],
      });
      await tasks.taskClaim(AGENT, { id: story.id });
      await tasks.taskUpdate(AGENT, {
        id: story.id,
        state: "done",
        result: "Shipped in v1",
      });

      const changesBefore = await desk.storage.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM changes",
      );
      const eventsBefore = await desk.storage.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM events",
      );

      const skipped = await tasks.taskCreate(AGENT, {
        id: "E02-S04",
        on_conflict: "skip",
        title: "New title that must be ignored",
        body: "New body that must be ignored",
        blocks: blockerTarget.id,
        refs: [{ type: "pr", url: "https://example.com/pr/999" }],
      });
      expect(skipped).toEqual({
        id: "tasks/e02-s04",
        state: "done",
        ready: true,
        created: false,
        skipped: true,
      });

      const changesAfter = await desk.storage.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM changes",
      );
      const eventsAfter = await desk.storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM events");
      expect(changesAfter).toEqual(changesBefore);
      expect(eventsAfter).toEqual(eventsBefore);

      const [stored] = (await desk.changes.read({ ids: ["tasks/e02-s04"] })).concepts;
      expect(stored?.title).toBe("Original story");
      expect(stored?.body).toBe("Original story body");
      expect(stored?.task?.state).toBe("done");
      expect(stored?.task?.result).toBe("Shipped in v1");
      expect(stored?.task?.depends_on).toEqual(["tasks/e02-s01"]);
      expect(stored?.task?.refs).toEqual([
        { type: "pr", url: "https://example.com/pr/1", name: "PR 1" },
      ]);

      // blocks target must NOT have been touched
      expect((await task(blockerTarget.id)).state).toBe("open");
    });

    it("skips existing explicit tasks/t-<base32> ids during auto-id generation", async () => {
      let callCount = 0;
      const deterministicRandom = (length: number): Uint8Array => {
        callCount += 1;
        // First draw -> all 0s -> 'aaaaaa'; second draw -> all 1s -> 'bbbbbb'
        return new Uint8Array(length).fill(callCount === 1 ? 0 : 1);
      };
      const deterministicTasks = new TaskService({
        changes: desk.changes,
        random: deterministicRandom,
      });

      const explicit = await deterministicTasks.taskCreate(AGENT, {
        id: "tasks/t-aaaaaa",
        title: "Explicit base32 task",
        body: "Pre-occupies t-aaaaaa",
      });
      expect(explicit.id).toBe("tasks/t-aaaaaa");

      const generated = await deterministicTasks.taskCreate(AGENT, {
        title: "Auto-generated task",
        body: "Must skip t-aaaaaa and pick t-bbbbbb",
      });
      expect(generated.id).toBe("tasks/t-bbbbbb");
      expect(callCount).toBe(2);
    });

    it("enforces ACL before existence checks for explicit task ids", async () => {
      await tasks.taskCreate(AGENT, {
        id: "E02-S04",
        title: "Existing",
        body: "Body",
      });
      const hiddenAcl = createAclView(OTHER, [{ actor: OTHER, prefix: "tasks/", access: "none" }]);
      const readOnlyAcl = createAclView(OTHER, [
        { actor: OTHER, prefix: "tasks/", access: "read" },
      ]);

      expect(
        await errorCode(() =>
          tasks.taskCreate(
            OTHER,
            { id: "E02-S04", on_conflict: "skip", title: "x", body: "y" },
            { acl: hiddenAcl },
          ),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(() =>
          tasks.taskCreate(
            OTHER,
            { id: "E02-S04", on_conflict: "skip", title: "x", body: "y" },
            { acl: readOnlyAcl },
          ),
        ),
      ).toBe("FORBIDDEN");
    });
  });

  describe("pagination (listTasksPage) and single-task hydration (getTaskItem) (Issue #215)", () => {
    it("paginates >500 tasks deterministically with accurate total, cursor, offset, filters, and ACL", async () => {
      await projects.projectCreate(HUMAN, { slug: "alpha", title: "Alpha", goal: "Alpha goal" });
      await projects.projectCreate(HUMAN, { slug: "beta", title: "Beta", goal: "Beta goal" });

      // Seed 520 tasks atomically across two projects, assignees, and states
      const TOTAL = 520;
      const files = Array.from({ length: TOTAL }, (_, idx) => {
        const num = String(idx).padStart(4, "0");
        const project = idx % 2 === 0 ? "projects/alpha" : "projects/beta";
        const assignee = idx % 3 === 0 ? HUMAN : AGENT;
        const state = idx % 5 === 0 ? "done" : "open";
        const priority = idx % 4;
        const resultLine = state === "done" ? "\n  result: Completed" : "";
        return {
          path: `tasks/pg-${num}.md`,
          content: `---\ntype: Task\ntitle: "Task ${num}"\ntask:\n  kind: task\n  state: ${state}\n  created_by: ${AGENT}\n  assignee: ${assignee}\n  project: ${project}\n  priority: ${priority}\n  sort_order: ${idx}${resultLine}\n---\n\nBody for task ${num}.\n`,
        };
      });
      const imp = await importFiles(desk.changes, AGENT, files);
      expect(imp.created).toBe(TOTAL);

      // Default page size (100) returns first 100 of 520 with has_more and next_cursor
      const p1 = await tasks.listTasksPage({});
      expect(p1.tasks).toHaveLength(100);
      expect(p1.total).toBe(TOTAL);
      expect(p1.has_more).toBe(true);
      expect(p1.next_cursor).toBe(encodeTaskListCursor(100));
      expect(p1.tasks[0]?.id).toBe("tasks/pg-0000");
      expect(p1.tasks[99]?.id).toBe("tasks/pg-0099");

      // Traverse all pages via cursor with zero duplicates and zero missing items
      const seenIds: string[] = [];
      let cursor: string | undefined;
      let pageCount = 0;
      while (true) {
        const page = await tasks.listTasksPage({ limit: 100, ...(cursor ? { cursor } : {}) });
        pageCount += 1;
        expect(page.total).toBe(TOTAL);
        for (const item of page.tasks) {
          seenIds.push(item.id);
        }
        if (!page.has_more) {
          expect(page.next_cursor).toBeUndefined();
          break;
        }
        expect(page.next_cursor).toBeDefined();
        cursor = page.next_cursor;
      }
      expect(pageCount).toBe(6);
      expect(seenIds).toHaveLength(TOTAL);
      expect(new Set(seenIds).size).toBe(TOTAL);
      expect(seenIds[0]).toBe("tasks/pg-0000");
      expect(seenIds[TOTAL - 1]).toBe("tasks/pg-0519");

      // Offset pagination + cursor precedence over offset
      const byOffset = await tasks.listTasksPage({ offset: 500, limit: 50 });
      expect(byOffset.total).toBe(TOTAL);
      expect(byOffset.tasks).toHaveLength(20);
      expect(byOffset.has_more).toBe(false);
      expect(byOffset.next_cursor).toBeUndefined();
      expect(byOffset.tasks[0]?.id).toBe("tasks/pg-0500");

      const cursorWins = await tasks.listTasksPage({
        offset: 500,
        cursor: encodeTaskListCursor(10),
        limit: 5,
      });
      expect(cursorWins.tasks.map((t) => t.id)).toEqual([
        "tasks/pg-0010",
        "tasks/pg-0011",
        "tasks/pg-0012",
        "tasks/pg-0013",
        "tasks/pg-0014",
      ]);

      // Offset past end returns empty page with exact total and has_more: false
      const pastEnd = await tasks.listTasksPage({ offset: 999, limit: 50 });
      expect(pastEnd).toEqual({ tasks: [], total: TOTAL, has_more: false });

      // Combined filters compute exact filtered total and paginate accurately
      // idx % 2 === 0 (alpha) && idx % 3 === 0 (HUMAN) && idx % 5 !== 0 (open)
      const expectedFiltered = Array.from({ length: TOTAL }, (_, idx) => idx).filter(
        (idx) => idx % 2 === 0 && idx % 3 === 0 && idx % 5 !== 0,
      );
      const filt1 = await tasks.listTasksPage({
        project: "projects/alpha",
        assignee: HUMAN,
        state: "open",
        limit: 25,
      });
      expect(filt1.total).toBe(expectedFiltered.length);
      expect(filt1.tasks).toHaveLength(25);
      expect(filt1.has_more).toBe(true);
      const filt2 = await tasks.listTasksPage({
        project: "projects/alpha",
        assignee: HUMAN,
        state: "open",
        limit: 100,
        cursor: filt1.next_cursor,
      });
      expect(filt2.total).toBe(expectedFiltered.length);
      expect(filt2.tasks).toHaveLength(expectedFiltered.length - 25);
      expect(filt2.has_more).toBe(false);
      expect([...filt1.tasks, ...filt2.tasks].map((t) => t.id)).toEqual(
        expectedFiltered.map((idx) => `tasks/pg-${String(idx).padStart(4, "0")}`),
      );

      // Invalid cursors are rejected with INVALID_INPUT
      for (const badCursor of [
        "",
        "bad",
        "o:",
        "o:-1",
        "o:1.5",
        "o:01",
        "o:999999999999999999999",
      ]) {
        expect(() => decodeTaskListCursor(badCursor)).toThrow();
        expect(await errorCode(() => tasks.listTasksPage({ cursor: badCursor }))).toBe(
          "INVALID_INPUT",
        );
      }

      // ACL-filtered total only counts readable tasks (hide projects/beta -> 260 visible)
      const alphaOnlyAcl = createAclView(OTHER, [
        { actor: OTHER, prefix: "", access: "read" },
        { actor: OTHER, prefix: "projects/beta", access: "none" },
      ]);
      const aclPage = await tasks.listTasksPage({ limit: 50 }, { acl: alphaOnlyAcl });
      expect(aclPage.total).toBe(260);
      expect(aclPage.tasks).toHaveLength(50);
      expect(aclPage.has_more).toBe(true);
      expect(aclPage.tasks.every((t) => t.project === "projects/alpha")).toBe(true);
    });

    it("getTaskItem returns hydrated task item with deps/children/comments/proposal and enforces ACL and NOT_FOUND", async () => {
      await projects.projectCreate(HUMAN, {
        slug: "secret-proj",
        title: "Secret Project",
        goal: "Hidden",
        kinds: ["epic", "task"],
      });
      const dep = await tasks.taskCreate(AGENT, {
        title: "Dep task",
        body: "Must finish first",
        project: "projects/secret-proj",
      });
      const epic = await tasks.taskCreate(AGENT, {
        title: "Parent epic",
        body: "Epic body",
        project: "projects/secret-proj",
        kind: "epic",
      });
      const child = await tasks.taskCreate(AGENT, {
        title: "Child task",
        body: "Child body",
        project: "projects/secret-proj",
        kind: "task",
        parent: epic.id,
        depends_on: [dep.id],
        assignee: HUMAN,
      });
      await tasks.taskUpdate(AGENT, { id: child.id, comment: "First note" });
      await tasks.taskUpdate(AGENT, { id: child.id, comment: "Latest note" });
      await tasks.taskProposeDone(AGENT, { id: child.id, result: "Ready to close" });

      // Full id lookup
      const item = await tasks.getTaskItem(child.id);
      expect(item.id).toBe(child.id);
      expect(item.title).toBe("Child task");
      expect(item.depends_on).toEqual([dep.id]);
      expect(item.parent).toBe(epic.id);
      expect(item.comment_count).toBe(2);
      expect(item.latest_comment?.comment).toBe("Latest note");
      expect(item.proposed_closure?.result).toBe("Ready to close");

      // Bare t-xxxxxx lookup
      const shortId = child.id.slice("tasks/".length);
      const byShort = await tasks.getTaskItem(shortId);
      expect(byShort.id).toBe(child.id);

      // Parent rollup populated on getTaskItem
      const epicItem = await tasks.getTaskItem(epic.id);
      expect(epicItem.children).toEqual({
        total: 1,
        by_state: { open: 1, claimed: 0, blocked: 0, done: 0, cancelled: 0 },
        percent_done: 0,
      });

      // Missing task -> NOT_FOUND
      expect(await errorCode(() => tasks.getTaskItem("tasks/t-aaaaaa"))).toBe("NOT_FOUND");

      // ACL-denied project -> NOT_FOUND
      const denySecretAcl = createAclView(OTHER, [
        { actor: OTHER, prefix: "", access: "read" },
        { actor: OTHER, prefix: "projects/secret-proj", access: "none" },
      ]);
      expect(await errorCode(() => tasks.getTaskItem(child.id, { acl: denySecretAcl }))).toBe(
        "NOT_FOUND",
      );
    });

    it("supports ID-first q search (with body, literal %/_, max 200 chars), __none__ filters, >500 pagination, and ACL body redaction (Issue #216)", async () => {
      const changes = desk.changes;

      await projects.projectCreate(HUMAN, {
        slug: "alpha",
        title: "Alpha",
        goal: "Alpha goal",
      });
      await projects.projectCreate(HUMAN, {
        slug: "secret-proj",
        title: "Secret",
        goal: "Hidden project",
      });
      // Secret concept referenced inside a read-only task body to verify ACL redaction before q matching
      await changes.write(HUMAN, {
        id: "secret/pricing-plan",
        type: "Note",
        title: "Secret Pricing",
        body: "Confidential pricing details",
      });

      // Create tasks spanning every ranking tier (0..5) for query "e02-s04"
      // Give body/title higher sort_order priority (0, 1) to prove ID-first rank overrides sort_order when q is set
      await tasks.taskCreate(AGENT, {
        id: "tasks/t-body01",
        title: "Unrelated title",
        body: "See details in E02-S04 and literal 100% done_now",
        sort_order: 0,
        priority: 0,
      });
      await tasks.taskCreate(AGENT, {
        id: "tasks/t-tag001",
        title: "Tagged task",
        body: "Normal body",
        tags: ["ref-e02-s04"],
        sort_order: 1,
      });
      await tasks.taskCreate(AGENT, {
        id: "tasks/t-title1",
        title: "Implement E02-S04 spec",
        body: "Normal body",
        sort_order: 2,
      });
      await tasks.taskCreate(AGENT, {
        id: "tasks/x-e02-s04-mid",
        title: "Substring ID task",
        body: "Normal body",
        sort_order: 3,
      });
      await tasks.taskCreate(AGENT, {
        id: "tasks/e02-s04-sub",
        title: "Prefix ID task",
        body: "Normal body",
        sort_order: 4,
      });
      await tasks.taskCreate(AGENT, {
        id: "E02-S04",
        title: "Exact ID task",
        body: "Normal body",
        project: "projects/alpha",
        assignee: AGENT,
        sort_order: 5,
      });
      await tasks.taskCreate(AGENT, {
        id: "tasks/t-eheyks",
        title: "Generated style ID",
        body: "Mentions [secret](../secret/pricing-plan.md) and 1000 doneXnow",
        sort_order: 6,
      });

      // Exact, prefix, substring, title, tag, body ranking order (case-insensitive)
      for (const queryStr of ["E02-S04", "e02-s04"]) {
        const res = await tasks.listTasksPage({ q: queryStr });
        expect(res.total).toBe(6);
        expect(res.tasks.map((t) => t.id)).toEqual([
          "tasks/e02-s04",
          "tasks/e02-s04-sub",
          "tasks/x-e02-s04-mid",
          "tasks/t-title1",
          "tasks/t-tag001",
          "tasks/t-body01",
        ]);
      }

      // tasks/ prefix normalization matches IDs in exact > prefix > substring rank order
      for (const queryStr of ["tasks/e02-s04", "tasks/E02-S04"]) {
        const res = await tasks.listTasksPage({ q: queryStr });
        expect(res.total).toBe(3);
        expect(res.tasks.map((t) => t.id)).toEqual([
          "tasks/e02-s04",
          "tasks/e02-s04-sub",
          "tasks/x-e02-s04-mid",
        ]);
      }

      // Generated ID exact, prefix-stripped, and substring lookup
      for (const queryStr of ["t-eheyks", "tasks/t-eheyks", "eheyks"]) {
        const res = await tasks.listTasksPage({ q: queryStr });
        expect(res.tasks[0]?.id).toBe("tasks/t-eheyks");
      }

      // Literal % and _ in body (must NOT act as SQL wildcards)
      const pctRes = await tasks.listTasksPage({ q: "100%" });
      expect(pctRes.tasks.map((t) => t.id)).toEqual(["tasks/t-body01"]);
      const underRes = await tasks.listTasksPage({ q: "done_now" });
      expect(underRes.tasks.map((t) => t.id)).toEqual(["tasks/t-body01"]);

      // q > 200 chars -> INVALID_INPUT
      expect(await errorCode(() => tasks.listTasksPage({ q: "x".repeat(201) }))).toBe(
        "INVALID_INPUT",
      );

      // project: "__none__" and assignee: "__none__"
      const noProj = await tasks.listTasksPage({ project: "__none__" });
      expect(noProj.tasks.every((t) => t.project === undefined)).toBe(true);
      expect(noProj.tasks.some((t) => t.id === "tasks/t-eheyks")).toBe(true);
      expect(noProj.tasks.some((t) => t.id === "tasks/e02-s04")).toBe(false);

      const unassigned = await tasks.listTasksPage({ assignee: "__none__" });
      expect(unassigned.tasks.every((t) => t.assignee === undefined)).toBe(true);
      expect(unassigned.tasks.some((t) => t.id === "tasks/e02-s04")).toBe(false);

      // ACL: project: "__none__" must NOT early-exit empty under restrictive ACL,
      // and ACL-redacted secret concept id in a read-only task body must NOT match q!
      await new AclService({ storage: desk.storage, clock: desk.clock }).setBodyRedaction(true);
      const restrictedAcl = createAclView(OTHER, [
        { actor: OTHER, prefix: "", access: "read" },
        { actor: OTHER, prefix: "secret/", access: "none" },
        { actor: OTHER, prefix: "projects/secret-proj", access: "none" },
      ]);
      const aclNoProj = await tasks.listTasksPage({ project: "__none__" }, { acl: restrictedAcl });
      expect(aclNoProj.total).toBeGreaterThan(0);
      expect(aclNoProj.tasks.every((t) => t.project === undefined)).toBe(true);

      // Unrestricted reader sees the secret id in body; restricted reader has it redacted before q matching
      const unrestrictedSecretSearch = await tasks.listTasksPage({ q: "secret/pricing-plan" });
      expect(unrestrictedSecretSearch.tasks.map((t) => t.id)).toContain("tasks/t-eheyks");

      const restrictedSecretSearch = await tasks.listTasksPage(
        { q: "secret/pricing-plan" },
        { acl: restrictedAcl },
      );
      expect(restrictedSecretSearch.tasks).toEqual([]);

      // Combined filters + pagination across >500 tasks
      const bulkFiles = Array.from({ length: 520 }, (_, i) => {
        const num = String(i).padStart(4, "0");
        const hasProject = i % 2 === 0;
        const hasAssignee = i % 4 === 0;
        return {
          path: `tasks/t-bulk${num}.md`,
          content: `---\ntype: Task\ntitle: "Bulk needle ${num}"\ntask:\n  kind: task\n  state: open\n  created_by: ${AGENT}\n${hasAssignee ? `  assignee: ${AGENT}\n` : ""}${hasProject ? "  project: projects/alpha\n" : ""}  priority: ${i % 2 === 0 ? 1 : 2}\n  sort_order: ${i}\n---\n\nBulk body ${num}.\n`,
        };
      });
      await importFiles(changes, AGENT, bulkFiles);

      // 260 odd tasks have no project and no assignee, matching q="bulk needle"
      const page1 = await tasks.listTasksPage({
        q: "bulk needle",
        project: "__none__",
        assignee: "__none__",
        priority: 2,
        limit: 100,
      });
      expect(page1.total).toBe(260);
      expect(page1.tasks).toHaveLength(100);
      expect(page1.has_more).toBe(true);
      expect(page1.next_cursor).toBe(encodeTaskListCursor(100));

      const page3 = await tasks.listTasksPage({
        q: "bulk needle",
        project: "__none__",
        assignee: "__none__",
        priority: 2,
        offset: 200,
        limit: 100,
      });
      expect(page3.total).toBe(260);
      expect(page3.tasks).toHaveLength(60);
      expect(page3.has_more).toBe(false);
      expect(page3.next_cursor).toBeUndefined();
    });
  });
});
