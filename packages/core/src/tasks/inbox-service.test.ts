import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AclService } from "../acl/index.js";
import { ActorService } from "../actors.js";
import { Scheduler } from "../scheduler/index.js";
import { createTestDesk, type TestDesk } from "../testing.js";
import { InboxService, summarizeEvent } from "./inbox-service.js";
import { ProjectService } from "./project-service.js";
import { TaskService } from "./task-service.js";

const AGENT = "agent:sales";
const OTHER = "agent:ops";
const HUMAN = "human:patryk";
const MIN = 60_000;

let desk: TestDesk;
let tasks: TaskService;
let inbox: InboxService;
beforeEach(async () => {
  desk = await createTestDesk("2026-12-15T22:00:00.000Z");
  tasks = new TaskService({ changes: desk.changes });
  inbox = new InboxService({ storage: desk.storage, clock: desk.clock });
});
afterEach(async () => {
  await desk.storage.close();
});

describe("inbox", () => {
  it("agent asks a human: the agent sees task.unblocked exactly once", async () => {
    const { id: quote } = await tasks.taskCreate(HUMAN, { title: "Send ACME quote", body: "" });
    await tasks.taskClaim(AGENT, { id: quote });
    const start = (await inbox.orient(AGENT)).inbox_cursor;
    const ask = await tasks.taskCreate(AGENT, {
      title: "Approve 12% discount",
      body: "",
      assignee: HUMAN,
      blocks: quote,
    });

    // The human is told about the new task assigned to them.
    const human = await inbox.inbox(HUMAN, { since: start });
    expect(human.events.map((e) => [e.kind, e.concept_id])).toEqual([
      ["task.created", ask.id],
      ["task.assigned", ask.id],
      ["task.blocked", quote], // created by the human
    ]);
    expect(human.events[1]?.summary).toBe('"Approve 12% discount" assigned to human:patryk');

    // The agent's own actions are not echoed back.
    const quiet = await inbox.inbox(AGENT, { since: start });
    expect(quiet.events).toEqual([]);

    desk.clock.advance(60 * MIN);
    await tasks.taskClaim(HUMAN, { id: ask.id });
    await tasks.taskUpdate(HUMAN, { id: ask.id, state: "done", result: "Approved." });
    const first = await inbox.inbox(AGENT, { since: quiet.next_cursor });
    expect(first.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.claimed", ask.id, HUMAN],
      ["task.done", ask.id, HUMAN],
      ["task.unblocked", quote, HUMAN],
    ]);
    expect(first.events[1]?.summary).toBe(
      'human:patryk finished "Approve 12% discount": Approved.',
    );
    const again = await inbox.inbox(AGENT, { since: first.next_cursor });
    expect(again.events).toEqual([]);
    expect(again.next_cursor).toBe(first.next_cursor);
    const all = await inbox.inbox(AGENT, { since: start });
    expect(all.events.filter((e) => e.kind === "task.unblocked")).toHaveLength(1);

    // An unrelated agent hears nothing.
    expect((await inbox.inbox(OTHER)).events).toEqual([]);
  });

  it("covers assigned, created, comments and expired leases", async () => {
    const assigned = await tasks.taskCreate(HUMAN, {
      title: "For sales",
      body: "",
      assignee: AGENT,
    });
    const mine = await tasks.taskCreate(AGENT, { title: "Mine", body: "" });
    await tasks.taskCreate(HUMAN, { title: "Unrelated", body: "" });
    await tasks.taskUpdate(HUMAN, { id: mine.id, comment: "Looks good" });
    await tasks.taskClaim(AGENT, { id: assigned.id });
    desk.clock.advance(20 * MIN);
    await tasks.expireLeases();
    const result = await inbox.inbox(AGENT);
    expect(result.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.created", assigned.id, HUMAN],
      ["task.assigned", assigned.id, HUMAN],
      ["task.commented", mine.id, HUMAN],
      ["lease.expired", assigned.id, "system"],
    ]);
    expect(result.events[2]?.summary).toBe('human:patryk commented on "Mine": Looks good');
    expect(result.events[3]?.summary).toBe('The lease of agent:sales on "For sales" expired');
  });

  it("includes events and comments for tasks the actor currently holds by a live lease", async () => {
    const unassigned = await tasks.taskCreate(HUMAN, {
      title: "Unassigned leased task",
      body: "",
    });
    await tasks.taskClaim(AGENT, { id: unassigned.id });
    const orientView = await inbox.orient(AGENT);
    expect(orientView.my_open_tasks.map((t) => t.id)).toContain(unassigned.id);

    // Another actor comments while AGENT holds the live lease (without being assignee or creator).
    await tasks.taskUpdate(HUMAN, { id: unassigned.id, comment: "Check the latest terms." });
    await tasks.taskUpdate(AGENT, { id: unassigned.id, comment: "On it!" });
    await tasks.taskUpdate(OTHER, { id: unassigned.id, comment: "Also check EU VAT." });

    const sinceClaim = await inbox.inbox(AGENT, { since: orientView.inbox_cursor });
    expect(sinceClaim.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.commented", unassigned.id, HUMAN],
      ["task.commented", unassigned.id, OTHER],
    ]);
    expect(sinceClaim.events[0]?.summary).toBe(
      'human:patryk commented on "Unassigned leased task": Check the latest terms.',
    );

    // Full inbox without since also shows the task's events from other actors while the lease is live.
    const full = await inbox.inbox(AGENT);
    expect(full.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.created", unassigned.id, HUMAN],
      ["task.commented", unassigned.id, HUMAN],
      ["task.commented", unassigned.id, OTHER],
    ]);

    // Once the lease expires, AGENT no longer holds a live lease and stops receiving new comments.
    desk.clock.advance(20 * MIN);
    await tasks.taskUpdate(HUMAN, { id: unassigned.id, comment: "After lease expiry" });
    const afterExpiry = await inbox.inbox(AGENT, { since: sinceClaim.next_cursor });
    // Note: taskUpdate called expireLeases() first, so AGENT gets lease.expired, not the post-expiry comment.
    expect(afterExpiry.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["lease.expired", unassigned.id, "system"],
    ]);

    // Reading from a cursor before the claim after expiry still retains comments written during the live lease,
    // without leaking post-expiry comments or leaking to actors who never held the lease.
    const replayAfterExpiry = await inbox.inbox(AGENT, { since: orientView.inbox_cursor });
    expect(replayAfterExpiry.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.commented", unassigned.id, HUMAN],
      ["task.commented", unassigned.id, OTHER],
      ["lease.expired", unassigned.id, "system"],
    ]);
    expect((await inbox.inbox("agent:never-held")).events).toEqual([]);
  });

  it("retains events from a short or extended lease when inbox is read after expiry", async () => {
    const lh2 = "agent:lh2";
    const qa = "human:qa";
    const bystander = "agent:bystander";

    const created = await tasks.taskCreate(qa, { title: "Short lease task", body: "" });
    const beforeClaim = (await inbox.orient(lh2)).inbox_cursor;

    // Claim with a 1-second lease, comment while live, then expire and read from beforeClaim.
    await tasks.taskClaim(lh2, { id: created.id, lease_seconds: 1 });
    await tasks.taskUpdate(qa, { id: created.id, comment: "Please check this before expiry" });
    desk.clock.advance(2_000);
    await tasks.expireLeases();
    await tasks.taskUpdate(qa, { id: created.id, comment: "Too late, lease already expired" });

    const lh2Inbox = await inbox.inbox(lh2, { since: beforeClaim });
    expect(lh2Inbox.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.commented", created.id, qa],
      ["lease.expired", created.id, "system"],
    ]);
    expect(lh2Inbox.events[0]?.summary).toContain("Please check this before expiry");
    expect((await inbox.inbox(bystander, { since: beforeClaim })).events).toEqual([]);

    // Extended lease: comments written during the extended window are also retained after expiry,
    // even when inbox() itself triggers lease expiry without a separate write first.
    const t2 = await tasks.taskCreate(qa, { title: "Extended lease task", body: "" });
    const beforeSecond = (await inbox.orient(lh2)).inbox_cursor;
    await tasks.taskClaim(lh2, { id: t2.id, lease_seconds: 5 });
    await tasks.taskUpdate(lh2, { id: t2.id, extend_lease_seconds: 60 });
    desk.clock.advance(10_000); // past original 5s, inside extended 65s lease
    await tasks.taskUpdate(qa, { id: t2.id, comment: "Comment during extended window" });
    desk.clock.advance(120_000); // past extended lease; no write or manual expireLeases()

    const extendedInbox = await inbox.inbox(lh2, { since: beforeSecond });
    expect(extendedInbox.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
      ["task.commented", t2.id, qa],
      ["lease.expired", t2.id, "system"],
    ]);
    expect(extendedInbox.events[0]?.summary).toContain("Comment during extended window");
    expect((await inbox.inbox(bystander, { since: beforeSecond })).events).toEqual([]);
  });

  it("pages with limit and next_cursor", async () => {
    for (let i = 0; i < 5; i++)
      await tasks.taskCreate(HUMAN, { title: `t${i}`, body: "", assignee: AGENT });
    const page1 = await inbox.inbox(AGENT, { limit: 4 });
    expect(page1.events).toHaveLength(4);
    const page2 = await inbox.inbox(AGENT, { since: page1.next_cursor, limit: 4 });
    const page3 = await inbox.inbox(AGENT, { since: page2.next_cursor, limit: 4 });
    expect(page2.events).toHaveLength(4);
    expect(page3.events).toHaveLength(2);
    const seqs = [...page1.events, ...page2.events, ...page3.events].map((e) => e.seq);
    expect(new Set(seqs).size).toBe(10);
    const head = await desk.storage.get<{ s: number }>("SELECT MAX(seq) AS s FROM events");
    expect(page3.next_cursor).toBe(head?.s);
  });
});

describe("orient", () => {
  it("returns sections, my open tasks, cursor and recent changes", async () => {
    for (const id of ["company/pricing", "company/team", "customers/acme"]) {
      await desk.changes.write(HUMAN, { id, type: "Note", body: "", title: id });
    }
    await desk.changes.write(HUMAN, { id: "readme", type: "Note", body: "" });
    await desk.changes.write(HUMAN, {
      id: "company/old",
      type: "Note",
      body: "",
      status: "archived",
    });
    const urgent = await tasks.taskCreate(HUMAN, {
      title: "Urgent",
      body: "",
      assignee: AGENT,
      priority: 0,
    });
    const normal = await tasks.taskCreate(HUMAN, { title: "Normal", body: "", assignee: AGENT });
    const claimed = await tasks.taskCreate(HUMAN, { title: "Anyone", body: "", priority: 3 });
    await tasks.taskCreate(HUMAN, { title: "Ops", body: "", assignee: OTHER });
    const done = await tasks.taskCreate(HUMAN, { title: "Done", body: "", assignee: AGENT });
    await tasks.taskClaim(AGENT, { id: claimed.id });
    await tasks.taskClaim(AGENT, { id: done.id });
    await tasks.taskUpdate(AGENT, { id: done.id, state: "done", result: "ok" });

    const view = await inbox.orient(AGENT);
    expect(view.actor).toBe(AGENT);
    expect(view.sections).toEqual([
      { path: "company", concepts: 2 },
      { path: "customers", concepts: 1 },
      { path: "tasks", concepts: 5 },
    ]);
    expect(view.my_open_tasks.map((t) => [t.id, t.state])).toEqual([
      [urgent.id, "open"],
      [normal.id, "open"],
      [claimed.id, "claimed"],
    ]);
    expect(view.my_open_tasks[2]).toMatchObject({
      title: "Anyone",
      lease_until: "2026-12-15T22:15:00.000Z",
    });
    const head = await desk.storage.get<{ s: number }>("SELECT MAX(seq) AS s FROM events");
    expect(view.inbox_cursor).toBe(head?.s);
    expect(view.recent_changes).toHaveLength(10);
    expect(view.recent_changes[0]).toMatchObject({
      author: AGENT,
      title: `update task ${done.id}`,
    });
    expect(view.recent_changes.at(-1)).toMatchObject({ id: "c-4", title: "readme", author: HUMAN });

    // The lease runs out: the claimed task is no longer mine, the others stay.
    desk.clock.advance(30 * 60_000);
    expect((await inbox.orient(AGENT)).my_open_tasks.map((t) => t.id)).toEqual([
      urgent.id,
      normal.id,
    ]);
  });

  it("includes stored section descriptions in orient and omits unset or cleared ones", async () => {
    await desk.changes.write(HUMAN, { id: "company/pricing", type: "Policy", body: "Rates" });
    await desk.changes.write(HUMAN, { id: "customers/acme", type: "Customer", body: "ACME" });

    // Leading/trailing slashes are normalized on write.
    await desk.changes.setSectionDescription("company/", "Core company policies and pricing.");
    await desk.changes.setSectionDescription("/customers/", "Customer accounts and notes.");

    const withDescs = await inbox.orient(AGENT);
    expect(withDescs.sections).toEqual([
      { path: "company", concepts: 1, description: "Core company policies and pricing." },
      { path: "customers", concepts: 1, description: "Customer accounts and notes." },
    ]);

    // Clearing a description removes it from orient output.
    await desk.changes.setSectionDescription("customers", "   ");
    const afterClear = await inbox.orient(AGENT);
    expect(afterClear.sections).toEqual([
      { path: "company", concepts: 1, description: "Core company policies and pricing." },
      { path: "customers", concepts: 1 },
    ]);
  });

  it("returns nested section prefixes with subtree counts (excluding archived) and stored descriptions", async () => {
    for (const id of [
      "company/pricing",
      "projects/acme",
      "projects/acme/overview",
      "projects/acme/decisions/adr-1",
      "projects/acme/decisions/adr-2",
    ]) {
      await desk.changes.write(HUMAN, { id, type: "Note", body: id });
    }
    // Archived concepts do not count toward any prefix; archived-only folders are omitted.
    await desk.changes.write(HUMAN, {
      id: "projects/acme/decisions/old-adr",
      type: "Note",
      body: "old",
      status: "archived",
    });
    await desk.changes.write(HUMAN, {
      id: "projects/legacy/notes",
      type: "Note",
      body: "legacy",
      status: "archived",
    });

    await desk.changes.setSectionDescription("projects", "All active projects.");
    await desk.changes.setSectionDescription("projects/acme", "ACME workspace.");
    await desk.changes.setSectionDescription(
      "projects/acme/decisions",
      "Architecture decision records for ACME.",
    );
    await desk.changes.setSectionDescription("projects/legacy", "Archived project.");

    const view = await inbox.orient(AGENT);
    expect(view.sections).toEqual([
      { path: "company", concepts: 1 },
      { path: "projects", concepts: 4, description: "All active projects." },
      { path: "projects/acme", concepts: 3, description: "ACME workspace." },
      {
        path: "projects/acme/decisions",
        concepts: 2,
        description: "Architecture decision records for ACME.",
      },
    ]);
  });

  it("delivers sleep.due via inbox only to actors holding the sleeper role", async () => {
    const actors = new ActorService({ storage: desk.storage, clock: desk.clock });
    await actors.grantRole("agent:night", "sleeper");
    await desk.changes.write(HUMAN, { id: "kb/doc", type: "Note", body: "hello" });

    const scheduler = new Scheduler({
      storage: desk.storage,
      clock: desk.clock,
      changes: desk.changes,
      sleep: { after: 1 },
    });
    const tick = await scheduler.tick();
    expect(tick.dueEmitted).toBe(true);

    // Sleeper receives sleep.due in inbox
    const sleeperInbox = await inbox.inbox("agent:night");
    expect(sleeperInbox.events).toHaveLength(1);
    expect(sleeperInbox.events[0]).toMatchObject({
      kind: "sleep.due",
      concept_id: "",
      actor: "system",
    });
    expect(sleeperInbox.events[0]?.summary).toBe(
      "Sleep is due (after: 1 change since the desk was created, with no sleep yet)",
    );

    // Cursor advances cleanly so repeated inbox calls do not repeat sleep.due
    const secondPoll = await inbox.inbox("agent:night", { since: sleeperInbox.next_cursor });
    expect(secondPoll.events).toEqual([]);

    // Non-sleepers (agents and humans) do NOT receive sleep.due
    expect((await inbox.inbox(AGENT)).events).toEqual([]);
    expect((await inbox.inbox(HUMAN)).events).toEqual([]);

    // After revoking sleeper role, the actor no longer sees sleep.due
    await actors.revokeRole("agent:night", "sleeper");
    expect((await inbox.inbox("agent:night")).events).toEqual([]);
  });

  it("formats sleep.due summaries naturally with and without a previous sleep", () => {
    expect(
      summarizeEvent({
        kind: "sleep.due",
        actor: null,
        title: null,
        payload: JSON.stringify({ reason: "after", changes_since: 3, last_sleep_at: null }),
      }),
    ).toBe("Sleep is due (after: 3 changes since the desk was created, with no sleep yet)");

    expect(
      summarizeEvent({
        kind: "sleep.due",
        actor: null,
        title: null,
        payload: JSON.stringify({
          reason: "after",
          changes_since: 3,
          last_sleep_at: "2026-12-16T00:00:00.000Z",
        }),
      }),
    ).toBe("Sleep is due (after: 3 changes since the last sleep at 2026-12-16T00:00:00.000Z)");

    expect(
      summarizeEvent({
        kind: "sleep.due",
        actor: null,
        title: null,
        payload: JSON.stringify({ reason: "every", changes_since: 0, last_sleep_at: null }),
      }),
    ).toBe("Sleep is due (every: 0 changes since the desk was created, with no sleep yet)");

    expect(
      summarizeEvent({
        kind: "sleep.due",
        actor: null,
        title: null,
        payload: JSON.stringify({
          reason: "every",
          changes_since: 2,
          last_sleep_at: "2026-12-16T06:00:00.000Z",
        }),
      }),
    ).toBe("Sleep is due (every: 2 changes since the last sleep at 2026-12-16T06:00:00.000Z)");
  });

  it("shows blocked tasks in waiting_on with live blocker states and moves back to my_open_tasks when unblocked (Issue #10)", async () => {
    const quote = await tasks.taskCreate(AGENT, {
      title: "Draft quote",
      body: "Prepare ACME quote.",
      assignee: AGENT,
      priority: 1,
    });
    await tasks.taskClaim(AGENT, { id: quote.id });
    const ask = await tasks.taskCreate(AGENT, {
      title: "Approve discount?",
      body: "Need approval for 12% discount.",
      assignee: HUMAN,
      blocks: quote.id,
    });

    const whileOpen = await inbox.orient(AGENT);
    expect(whileOpen.my_open_tasks).toEqual([]);
    expect(whileOpen.waiting_on).toEqual([
      {
        id: quote.id,
        title: "Draft quote",
        state: "blocked",
        kind: "task",
        priority: 1,
        ready: true,
        blockers: [
          {
            id: ask.id,
            title: "Approve discount?",
            state: "open",
            assignee: HUMAN,
          },
        ],
      },
    ]);

    // Human claims the blocker -> blocker reflects claimed state and claimed_by.
    await tasks.taskClaim(HUMAN, { id: ask.id });
    const whileClaimed = await inbox.orient(AGENT);
    expect(whileClaimed.my_open_tasks).toEqual([]);
    expect(whileClaimed.waiting_on).toEqual([
      {
        id: quote.id,
        title: "Draft quote",
        state: "blocked",
        kind: "task",
        priority: 1,
        ready: true,
        blockers: [
          {
            id: ask.id,
            title: "Approve discount?",
            state: "claimed",
            assignee: HUMAN,
            claimed_by: HUMAN,
          },
        ],
      },
    ]);

    // Human completes the blocker -> waiting_on clears and Draft quote returns to my_open_tasks.
    await tasks.taskUpdate(HUMAN, { id: ask.id, state: "done", result: "Approved." });
    const afterDone = await inbox.orient(AGENT);
    expect(afterDone.waiting_on).toEqual([]);
    expect(afterDone.my_open_tasks.map((t) => [t.id, t.title, t.state])).toEqual([
      [quote.id, "Draft quote", "open"],
    ]);
  });

  it("shows unassigned task parked with a blocking question in the agent's waiting_on and not the human's", async () => {
    const unassigned = await tasks.taskCreate(HUMAN, {
      title: "Investigate billing discrepancy",
      body: "Check invoice #42.",
    });
    await tasks.taskClaim(AGENT, { id: unassigned.id });
    const ask = await tasks.taskCreate(AGENT, {
      title: "Confirm refund cap",
      body: "Can we credit $50?",
      assignee: HUMAN,
      blocks: unassigned.id,
    });

    const agentOrient = await inbox.orient(AGENT);
    expect(agentOrient.my_open_tasks).toEqual([]);
    expect(agentOrient.waiting_on).toEqual([
      {
        id: unassigned.id,
        title: "Investigate billing discrepancy",
        state: "blocked",
        kind: "task",
        priority: 2,
        ready: true,
        blockers: [
          {
            id: ask.id,
            title: "Confirm refund cap",
            state: "open",
            assignee: HUMAN,
          },
        ],
      },
    ]);

    const humanOrient = await inbox.orient(HUMAN);
    expect(humanOrient.waiting_on).toEqual([]);
    expect(humanOrient.my_open_tasks.map((t) => t.id)).toContain(ask.id);
  });

  it("collects, deduplicates, and sorts open blockers across blocks, depends_on, and subtasks while excluding done/cancelled", async () => {
    const projects = new ProjectService({ changes: desk.changes });
    await projects.projectCreate(HUMAN, {
      slug: "acme",
      title: "ACME",
      goal: "Deliver ACME",
      kinds: ["story", "task"],
    });

    const depOpen = await tasks.taskCreate(HUMAN, {
      title: "Open dependency",
      body: "",
      project: "projects/acme",
      kind: "task",
      priority: 2,
      due: "2026-12-22",
    });
    const depDone = await tasks.taskCreate(HUMAN, {
      title: "Done dependency",
      body: "",
      project: "projects/acme",
      kind: "task",
      assignee: HUMAN,
    });
    await tasks.taskClaim(HUMAN, { id: depDone.id });
    await tasks.taskUpdate(HUMAN, { id: depDone.id, state: "done", result: "finished" });

    const story = await tasks.taskCreate(AGENT, {
      title: "Deliver quote package",
      body: "",
      project: "projects/acme",
      kind: "story",
      assignee: AGENT,
      depends_on: [depOpen.id, depDone.id],
      priority: 1,
    });

    // Explicit blocker (priority 0 -> sorts first)
    const explicitBlock = await tasks.taskCreate(AGENT, {
      title: "Legal sign-off",
      body: "",
      assignee: HUMAN,
      blocks: story.id,
      priority: 0,
    });

    // Both parent subtask AND explicit blocks (must appear once, priority 1)
    const subAndBlock = await tasks.taskCreate(AGENT, {
      title: "Discount approval subtask",
      body: "",
      project: "projects/acme",
      kind: "task",
      parent: story.id,
      blocks: story.id,
      assignee: HUMAN,
      priority: 1,
      due: "2026-12-20",
    });

    // Open child subtask (priority 2, no due date -> sorts after depOpen which has due date)
    const openSubtask = await tasks.taskCreate(AGENT, {
      title: "Attach SLA appendix",
      body: "",
      project: "projects/acme",
      kind: "task",
      parent: story.id,
      priority: 2,
    });

    // Finished child subtasks (done and cancelled) must be excluded
    const doneSubtask = await tasks.taskCreate(AGENT, {
      title: "Done subtask",
      body: "",
      project: "projects/acme",
      kind: "task",
      parent: story.id,
      assignee: AGENT,
    });
    await tasks.taskClaim(AGENT, { id: doneSubtask.id });
    await tasks.taskUpdate(AGENT, { id: doneSubtask.id, state: "done", result: "done" });

    const cancelledSubtask = await tasks.taskCreate(AGENT, {
      title: "Cancelled subtask",
      body: "",
      project: "projects/acme",
      kind: "task",
      parent: story.id,
      assignee: AGENT,
    });
    await tasks.taskUpdate(AGENT, { id: cancelledSubtask.id, state: "cancelled" });

    const view = await inbox.orient(AGENT);
    expect(view.waiting_on).toHaveLength(1);
    expect(view.waiting_on[0]).toEqual({
      id: story.id,
      title: "Deliver quote package",
      state: "blocked",
      kind: "story",
      priority: 1,
      ready: false,
      project: "projects/acme",
      blockers: [
        {
          id: explicitBlock.id,
          title: "Legal sign-off",
          state: "open",
          assignee: HUMAN,
        },
        {
          id: subAndBlock.id,
          title: "Discount approval subtask",
          state: "open",
          assignee: HUMAN,
        },
        {
          id: depOpen.id,
          title: "Open dependency",
          state: "open",
        },
        {
          id: openSubtask.id,
          title: "Attach SLA appendix",
          state: "open",
        },
      ],
    });
  });

  it("enforces ACL isolation on waiting_on blocked tasks and blockers", async () => {
    const projects = new ProjectService({ changes: desk.changes });
    const aclService = new AclService({ storage: desk.storage, clock: desk.clock });
    await projects.projectCreate(HUMAN, {
      slug: "public-work",
      title: "Public Work",
      goal: "Visible project",
    });
    await projects.projectCreate(HUMAN, {
      slug: "secret-work",
      title: "Secret Work",
      goal: "Hidden project",
    });

    // Visible blocked task assigned to AGENT, blocked by one visible and one hidden blocker.
    const visibleBlocked = await tasks.taskCreate(HUMAN, {
      title: "Visible customer task",
      body: "",
      project: "projects/public-work",
      assignee: AGENT,
      priority: 1,
    });
    const visibleBlocker = await tasks.taskCreate(HUMAN, {
      title: "Visible approval",
      body: "",
      project: "projects/public-work",
      assignee: HUMAN,
      blocks: visibleBlocked.id,
    });
    const hiddenBlocker = await tasks.taskCreate(HUMAN, {
      title: "Top Secret Finance Audit",
      body: "",
      project: "projects/secret-work",
      assignee: "human:cfo",
      blocks: visibleBlocked.id,
    });
    await tasks.taskClaim("human:cfo", { id: hiddenBlocker.id });

    // Hidden blocked task assigned to AGENT (inside projects/secret-work).
    const hiddenBlocked = await tasks.taskCreate(HUMAN, {
      title: "Secret assigned task",
      body: "",
      project: "projects/secret-work",
      assignee: AGENT,
    });
    await tasks.taskCreate(HUMAN, {
      title: "Secret blocker for secret task",
      body: "",
      project: "projects/secret-work",
      blocks: hiddenBlocked.id,
    });

    // Unassigned visible task blocked ONLY by a hidden blocker created by AGENT.
    const unassignedBlockedByHidden = await tasks.taskCreate(HUMAN, {
      title: "Unassigned visible task",
      body: "",
      project: "projects/public-work",
    });
    await tasks.taskCreate(AGENT, {
      title: "Hidden blocker created by agent",
      body: "",
      project: "projects/secret-work",
      blocks: unassignedBlockedByHidden.id,
    });

    await aclService.set(AGENT, "projects/secret-work", "none");
    const acl = await aclService.viewFor(AGENT);

    const view = await inbox.orient(AGENT, { acl });
    expect(view.waiting_on).toEqual([
      {
        id: visibleBlocked.id,
        title: "Visible customer task",
        state: "blocked",
        kind: "task",
        priority: 1,
        ready: true,
        project: "projects/public-work",
        blockers: [
          {
            id: visibleBlocker.id,
            title: "Visible approval",
            state: "open",
            assignee: HUMAN,
          },
        ],
      },
    ]);

    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(hiddenBlocker.id);
    expect(serialized).not.toContain("Top Secret Finance Audit");
    expect(serialized).not.toContain("human:cfo");
    expect(serialized).not.toContain(hiddenBlocked.id);
    expect(serialized).not.toContain("Secret assigned task");
    expect(serialized).not.toContain(unassignedBlockedByHidden.id);
  });

  it("returns getting_started on an empty desk with connect_agent next_step", async () => {
    const view = await inbox.orient(HUMAN);
    expect(view.getting_started).toEqual({
      connected_agents: 0,
      connected_agent_ids: [],
      imported_docs: 0,
      total_concepts: 0,
      open_blockers: 0,
      steps: {
        connect_agent: false,
        import_docs: false,
      },
      next_step: {
        id: "connect_agent",
        label: "Connect local AI agents",
        command: "npx loredesk connect",
        hint: "Auto-detects Claude Code, Cursor, Codex, and Gemini CLI.",
      },
    });
  });

  it("switches getting_started next_step to import_docs once agents are connected and caps agent ids at 6", async () => {
    const actors = new ActorService({ storage: desk.storage, clock: desk.clock });
    await actors.addActor(HUMAN, { name: "Patryk" });
    const agentNames = [
      "agent:claude-code",
      "agent:cursor",
      "agent:codex",
      "agent:gemini-cli",
      "agent:ops",
      "agent:sales",
      "agent:zeta",
    ];
    for (const id of agentNames) {
      desk.clock.advance(1000);
      await actors.addActor(id, { name: id });
    }
    // Tasks and projects alone do not count as knowledge concepts in total_concepts
    const projects = new ProjectService({ changes: desk.changes });
    await projects.projectCreate(HUMAN, { slug: "alpha", title: "Alpha", goal: "Goal" });
    const blocked = await tasks.taskCreate(HUMAN, {
      title: "Blocked task",
      body: "",
      assignee: HUMAN,
    });
    await tasks.taskCreate(HUMAN, {
      title: "Open blocker",
      body: "",
      blocks: blocked.id,
    });

    const view = await inbox.orient(HUMAN);
    expect(view.getting_started).toEqual({
      connected_agents: 7,
      connected_agent_ids: agentNames.slice(0, 6),
      imported_docs: 0,
      total_concepts: 0,
      open_blockers: 1,
      steps: {
        connect_agent: true,
        import_docs: false,
      },
      next_step: {
        id: "import_docs",
        label: "Import existing docs or repo rules",
        command: "npx loredesk import --from markdown ./docs",
        hint: "Import Markdown docs, CLAUDE.md (--from agents-md), or GitHub issues, or call write_concept.",
      },
    });
  });

  it("counts provenance imported_docs vs manual total_concepts and recommends connect_agent when docs exist without agents", async () => {
    await desk.changes.write(HUMAN, {
      id: "docs/manual",
      type: "Guide",
      title: "Manual doc",
      body: "Written manually.",
    });
    await desk.changes.write(HUMAN, {
      id: "docs/from-markdown",
      type: "Guide",
      title: "Imported markdown",
      body: "Imported via CLI.",
      extra: {
        provenance: {
          source: "markdown",
          imported_at: "2026-12-15T22:01:00.000Z",
        },
      },
    });
    await desk.changes.write(HUMAN, {
      id: "docs/from-source-type",
      type: "Guide",
      title: "Imported source_type",
      body: "Imported with source_type.",
      extra: {
        provenance: {
          source_type: "agents-md",
        },
      },
    });
    await desk.changes.write(HUMAN, {
      id: "docs/archived-doc",
      type: "Guide",
      title: "Archived doc",
      body: "Excluded.",
      status: "archived",
      extra: {
        provenance: {
          imported_at: "2026-12-15T22:02:00.000Z",
        },
      },
    });

    const view = await inbox.orient(HUMAN);
    expect(view.getting_started).toEqual({
      connected_agents: 0,
      connected_agent_ids: [],
      imported_docs: 2,
      total_concepts: 3,
      open_blockers: 0,
      steps: {
        connect_agent: false,
        import_docs: true,
      },
      next_step: {
        id: "connect_agent",
        label: "Connect local AI agents",
        command: "npx loredesk connect",
        hint: "Auto-detects Claude Code, Cursor, Codex, and Gemini CLI.",
      },
    });
  });

  it("omits getting_started completely on mature desks (zero-noise rule)", async () => {
    const actors = new ActorService({ storage: desk.storage, clock: desk.clock });
    await actors.addActor("agent:claude-code", { name: "Claude Code" });
    await desk.changes.write(HUMAN, {
      id: "docs/architecture",
      type: "Concept",
      title: "Architecture",
      body: "Overview.",
    });

    const view = await inbox.orient(HUMAN);
    expect(view.getting_started).toBeUndefined();
    expect("getting_started" in view).toBe(false);
    expect(Object.keys(view)).not.toContain("getting_started");
  });

  it("enforces ACL visibility on getting_started total_concepts and imported_docs", async () => {
    const actors = new ActorService({ storage: desk.storage, clock: desk.clock });
    await actors.addActor(AGENT, { name: "Sales Agent" });
    await desk.changes.write(HUMAN, {
      id: "secret/internal",
      type: "Note",
      title: "Secret Note",
      body: "Confidential.",
      extra: {
        provenance: {
          imported_at: "2026-12-15T22:05:00.000Z",
        },
      },
    });

    const aclService = new AclService({ storage: desk.storage, clock: desk.clock });
    await aclService.set(AGENT, "secret/", "none");
    const acl = await aclService.viewFor(AGENT);

    // Without visible concepts, AGENT still sees import_docs next_step (and 0 hidden docs counted)
    const restrictedView = await inbox.orient(AGENT, { acl });
    expect(restrictedView.getting_started).toBeDefined();
    expect(restrictedView.getting_started?.total_concepts).toBe(0);
    expect(restrictedView.getting_started?.imported_docs).toBe(0);
    expect(restrictedView.getting_started?.next_step.id).toBe("import_docs");

    // Once a visible concept exists for AGENT, getting_started is omitted
    await desk.changes.write(HUMAN, {
      id: "public/readme",
      type: "Guide",
      title: "Public README",
      body: "Visible.",
    });
    const matureRestrictedView = await inbox.orient(AGENT, { acl });
    expect("getting_started" in matureRestrictedView).toBe(false);
  });
});
