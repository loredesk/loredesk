import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AclService, ANONYMOUS_ACL_ACTOR, createAclView } from "../acl/index.js";
import { createDesk } from "../desk.js";
import { createTestDesk, errorCode, type TestDesk } from "../testing.js";
import { InboxService } from "./inbox-service.js";
import { ProjectService } from "./project-service.js";
import { TASK_TRANSITIONS } from "./state.js";
import { TaskService } from "./task-service.js";

const AGENT = "agent:dev";
const OTHER = "agent:qa";
const HUMAN = "human:patryk";

let desk: TestDesk;
let tasks: TaskService;
let projects: ProjectService;
let inbox: InboxService;

beforeEach(async () => {
  desk = await createTestDesk("2026-12-20T10:00:00.000Z");
  tasks = new TaskService({ changes: desk.changes, storage: desk.storage });
  projects = new ProjectService({ changes: desk.changes });
  inbox = new InboxService({ storage: desk.storage, clock: desk.clock, changes: desk.changes });
});

afterEach(async () => {
  await desk.storage.close();
});

async function task(id: string) {
  const [concept] = (await desk.changes.read({ ids: [id] })).concepts;
  if (!concept?.task) throw new Error(`no task ${id}`);
  return concept.task;
}

async function reopenEvents() {
  const rows = await desk.storage.all<{
    seq: number;
    actor: string | null;
    concept_id: string | null;
    payload: string;
  }>(
    "SELECT seq, actor, concept_id, payload FROM events WHERE kind = 'task.reopened' ORDER BY seq",
  );
  return rows.map((r) => ({
    actor: r.actor,
    concept_id: r.concept_id,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
  }));
}

describe("task reopen (issue #220)", () => {
  it("reopens a done task to open, clears result, emits task.reopened, and keeps open/blocked/cancelled rejecting state=open", async () => {
    expect(TASK_TRANSITIONS.done).toEqual({ reopen: "open" });
    expect(TASK_TRANSITIONS.cancelled).toEqual({});

    const { id } = await tasks.taskCreate(HUMAN, {
      title: "Ship release",
      body: "Verify checklist",
      assignee: AGENT,
      priority: 1,
      tags: ["release"],
    });

    // open -> state: open is still INVALID_TRANSITION
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, state: "open" }))).toBe(
      "INVALID_TRANSITION",
    );

    // blocked -> state: open is still INVALID_TRANSITION
    const blocker = await tasks.taskCreate(AGENT, {
      title: "Need approval",
      body: "",
      blocks: id,
      assignee: HUMAN,
    });
    expect((await task(id)).state).toBe("blocked");
    expect(await errorCode(() => tasks.taskUpdate(AGENT, { id, state: "open" }))).toBe(
      "INVALID_TRANSITION",
    );
    await tasks.taskClaim(HUMAN, { id: blocker.id });
    await tasks.taskUpdate(HUMAN, { id: blocker.id, state: "done", result: "approved" });
    expect((await task(id)).state).toBe("open");

    // Claim and complete with result
    await tasks.taskClaim(AGENT, { id });
    await tasks.taskUpdate(AGENT, { id, state: "done", result: "Shipped v1.0" });
    expect(await task(id)).toMatchObject({
      state: "done",
      result: "Shipped v1.0",
      assignee: AGENT,
    });

    // Reopen done -> open
    const reopened = await tasks.taskUpdate(HUMAN, { id, state: "open" });
    expect(reopened).toEqual({ id, state: "open" });
    const after = await task(id);
    expect(after.state).toBe("open");
    expect(after.result).toBeUndefined();
    expect(after.proposed_closure).toBeUndefined();
    expect(after.assignee).toBe(AGENT);
    expect(after.priority).toBe(1);

    expect(await reopenEvents()).toEqual([
      { actor: HUMAN, concept_id: id, payload: { title: "Ship release" } },
    ]);

    // Cancelled stays strictly terminal
    const cancelled = await tasks.taskCreate(HUMAN, { title: "Obsolete", body: "" });
    await tasks.taskUpdate(HUMAN, { id: cancelled.id, state: "cancelled" });
    expect(
      await errorCode(() => tasks.taskUpdate(HUMAN, { id: cancelled.id, state: "open" })),
    ).toBe("INVALID_TRANSITION");

    // on_behalf_of works on done human tasks and records on_behalf_of on task.reopened
    const humanTask = await tasks.taskCreate(AGENT, {
      title: "Human decision",
      body: "",
      assignee: HUMAN,
    });
    await tasks.taskUpdate(AGENT, {
      id: humanTask.id,
      state: "done",
      result: "Yes",
      on_behalf_of: HUMAN,
    });
    expect(
      await errorCode(() =>
        tasks.taskUpdate(AGENT, { id: humanTask.id, state: "open", on_behalf_of: "human:other" }),
      ),
    ).toBe("NOT_ASSIGNED_TO_YOU");
    await tasks.taskUpdate(AGENT, { id: humanTask.id, state: "open", on_behalf_of: HUMAN });
    expect((await task(humanTask.id)).state).toBe("open");
    expect((await task(humanTask.id)).result).toBeUndefined();
    const events = await reopenEvents();
    expect(events.at(-1)).toEqual({
      actor: AGENT,
      concept_id: humanTask.id,
      payload: { title: "Human decision", on_behalf_of: HUMAN },
    });
  });

  it("cascade-reopens multi-level done ancestors in one transaction and never reopens cancelled ancestors", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Auth epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story = await tasks.taskCreate(HUMAN, {
      title: "Login story",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
    });
    const leaf = await tasks.taskCreate(AGENT, {
      title: "Add OAuth",
      body: "",
      project: dev,
      kind: "task",
      parent: story.id,
    });

    await tasks.taskClaim(AGENT, { id: leaf.id });
    await tasks.taskUpdate(AGENT, { id: leaf.id, state: "done", result: "merged" });
    expect((await task(story.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");

    const beforeChange = await desk.storage.get<{ id: number }>(
      "SELECT MAX(id) AS id FROM changes",
    );
    await tasks.taskUpdate(AGENT, { id: leaf.id, state: "open" });
    const afterChange = await desk.storage.get<{ id: number }>("SELECT MAX(id) AS id FROM changes");

    // Whole cascade happens in one atomic change
    expect(afterChange?.id).toBe((beforeChange?.id ?? 0) + 1);
    expect((await task(leaf.id)).state).toBe("open");
    expect((await task(leaf.id)).result).toBeUndefined();
    expect((await task(story.id)).state).toBe("open");
    expect((await task(epic.id)).state).toBe("open");

    expect(await reopenEvents()).toEqual([
      { actor: AGENT, concept_id: leaf.id, payload: { title: "Add OAuth" } },
      {
        actor: AGENT,
        concept_id: story.id,
        payload: { title: "Login story", auto: true, by: leaf.id },
      },
      {
        actor: AGENT,
        concept_id: epic.id,
        payload: { title: "Auth epic", auto: true, by: leaf.id },
      },
    ]);

    // Human inbox summarises auto-reopened epic cleanly
    const humanInbox = await inbox.inbox(HUMAN);
    const epicEv = humanInbox.events.find(
      (e) => e.concept_id === epic.id && e.kind === "task.reopened",
    );
    expect(epicEv?.summary).toBe(`"Auth epic" was reopened: ${leaf.id} is active`);

    // Reverting the cascading reopen change restores leaf, story and epic back to done atomically
    const revert = await desk.changes.revert(HUMAN, `c-${afterChange?.id}`);
    expect(revert.reverted.map((r) => r.id).sort()).toEqual([epic.id, leaf.id, story.id].sort());
    expect((await task(leaf.id)).state).toBe("done");
    expect((await task(story.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");

    // Cancelled ancestor is never reopened; cascade stops there
    const cancelledEpic = await tasks.taskCreate(HUMAN, {
      title: "Cancelled epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const storyUnderCancelled = await tasks.taskCreate(HUMAN, {
      title: "Story under cancelled",
      body: "",
      project: dev,
      kind: "story",
      parent: cancelledEpic.id,
    });
    const taskUnderCancelled = await tasks.taskCreate(HUMAN, {
      title: "Task under cancelled",
      body: "",
      project: dev,
      kind: "task",
      parent: storyUnderCancelled.id,
    });
    await tasks.taskUpdate(HUMAN, { id: cancelledEpic.id, state: "cancelled" });
    await tasks.taskClaim(AGENT, { id: taskUnderCancelled.id });
    await tasks.taskUpdate(AGENT, { id: taskUnderCancelled.id, state: "done", result: "done" });
    expect((await task(storyUnderCancelled.id)).state).toBe("done");
    expect((await task(cancelledEpic.id)).state).toBe("cancelled");

    await tasks.taskUpdate(AGENT, { id: taskUnderCancelled.id, state: "open" });
    expect((await task(taskUnderCancelled.id)).state).toBe("open");
    expect((await task(storyUnderCancelled.id)).state).toBe("open");
    expect((await task(cancelledEpic.id)).state).toBe("cancelled");
  });

  it("keeps an explicitly reopened parent open when all children are finished, and auto-completes again once new work finishes", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Billing epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const s1 = await tasks.taskCreate(HUMAN, {
      title: "Invoices",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
    });
    await tasks.taskClaim(AGENT, { id: s1.id });
    await tasks.taskUpdate(AGENT, { id: s1.id, state: "done", result: "done" });
    expect((await task(epic.id)).state).toBe("done");

    // Reopen epic directly: must STAY open despite s1 still being done
    await tasks.taskUpdate(HUMAN, { id: epic.id, state: "open" });
    expect((await task(epic.id)).state).toBe("open");
    expect((await task(s1.id)).state).toBe("done");

    // Add a follow-up story under the reopened epic -> epic stays open
    const s2 = await tasks.taskCreate(HUMAN, {
      title: "Refunds",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
    });
    expect((await task(epic.id)).state).toBe("open");

    // Finish the follow-up story -> epic auto-completes back to done
    await tasks.taskClaim(AGENT, { id: s2.id });
    await tasks.taskUpdate(AGENT, { id: s2.id, state: "done", result: "refunds shipped" });
    expect((await task(epic.id)).state).toBe("done");
  });

  it("reopens done parent and done ancestors on task_create, and rejects cancelled parent", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Platform epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story = await tasks.taskCreate(HUMAN, {
      title: "CLI story",
      body: "",
      project: dev,
      kind: "story",
      parent: epic.id,
    });
    const t1 = await tasks.taskCreate(HUMAN, {
      title: "Initial task",
      body: "",
      project: dev,
      kind: "task",
      parent: story.id,
    });
    await tasks.taskClaim(AGENT, { id: t1.id });
    await tasks.taskUpdate(AGENT, { id: t1.id, state: "done", result: "shipped" });
    expect((await task(story.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");

    // Attaching a new child via task_create reopens story and epic in one transaction
    const beforeChange = await desk.storage.get<{ id: number }>(
      "SELECT MAX(id) AS id FROM changes",
    );
    const t2 = await tasks.taskCreate(AGENT, {
      title: "Follow-up task",
      body: "",
      kind: "task",
      parent: story.id,
    });
    const afterChange = await desk.storage.get<{ id: number }>("SELECT MAX(id) AS id FROM changes");
    expect(afterChange?.id).toBe((beforeChange?.id ?? 0) + 1);
    expect((await task(t2.id)).parent).toBe(story.id);
    expect((await task(story.id)).state).toBe("open");
    expect((await task(epic.id)).state).toBe("open");

    expect(await reopenEvents()).toEqual([
      {
        actor: AGENT,
        concept_id: story.id,
        payload: { title: "CLI story", auto: true, by: t2.id },
      },
      {
        actor: AGENT,
        concept_id: epic.id,
        payload: { title: "Platform epic", auto: true, by: t2.id },
      },
    ]);

    // Finishing the follow-up task auto-completes story and epic again
    await tasks.taskClaim(AGENT, { id: t2.id });
    await tasks.taskUpdate(AGENT, { id: t2.id, state: "done", result: "follow-up done" });
    expect((await task(story.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");

    // Cancelled parent still rejected
    const cancelledStory = await tasks.taskCreate(HUMAN, {
      title: "Cancelled story",
      body: "",
      project: dev,
      kind: "story",
    });
    await tasks.taskUpdate(HUMAN, { id: cancelledStory.id, state: "cancelled" });
    expect(
      await errorCode(() =>
        tasks.taskCreate(AGENT, {
          title: "Child",
          body: "",
          kind: "task",
          parent: cancelledStory.id,
        }),
      ),
    ).toBe("INVALID_TRANSITION");
  });

  it("handles task_update reparenting to done/cancelled parents and preserves oldParent auto-complete", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "story", "task"],
    });
    const epic1 = await tasks.taskCreate(HUMAN, {
      title: "Epic 1",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story1 = await tasks.taskCreate(HUMAN, {
      title: "Story 1",
      body: "",
      project: dev,
      kind: "story",
      parent: epic1.id,
    });
    const s1DoneChild = await tasks.taskCreate(HUMAN, {
      title: "S1 done child",
      body: "",
      project: dev,
      kind: "task",
      parent: story1.id,
    });
    await tasks.taskClaim(AGENT, { id: s1DoneChild.id });
    await tasks.taskUpdate(AGENT, { id: s1DoneChild.id, state: "done", result: "done" });
    expect((await task(story1.id)).state).toBe("done");
    expect((await task(epic1.id)).state).toBe("done");

    // Reparenting a done child to a done parent leaves parent done
    const standaloneDone = await tasks.taskCreate(HUMAN, {
      title: "Standalone done",
      body: "",
      project: dev,
      kind: "task",
    });
    await tasks.taskClaim(AGENT, { id: standaloneDone.id });
    await tasks.taskUpdate(AGENT, { id: standaloneDone.id, state: "done", result: "ok" });
    await tasks.taskUpdate(HUMAN, { id: standaloneDone.id, parent: story1.id });
    expect((await task(story1.id)).state).toBe("done");
    expect((await task(epic1.id)).state).toBe("done");

    // Reparenting a cancelled child to a done parent leaves parent done
    const standaloneCancelled = await tasks.taskCreate(HUMAN, {
      title: "Standalone cancelled",
      body: "",
      project: dev,
      kind: "task",
    });
    await tasks.taskUpdate(HUMAN, { id: standaloneCancelled.id, state: "cancelled" });
    await tasks.taskUpdate(HUMAN, { id: standaloneCancelled.id, parent: story1.id });
    expect((await task(story1.id)).state).toBe("done");
    expect((await task(epic1.id)).state).toBe("done");

    // Reparenting an open child from an open parent (with another done child) to a done parent:
    // reopens newParent+ancestors AND auto-completes oldParent
    const oldParent = await tasks.taskCreate(HUMAN, {
      title: "Old story",
      body: "",
      project: dev,
      kind: "story",
    });
    const oldDone = await tasks.taskCreate(HUMAN, {
      title: "Old done",
      body: "",
      project: dev,
      kind: "task",
      parent: oldParent.id,
    });
    const movingOpen = await tasks.taskCreate(HUMAN, {
      title: "Moving open",
      body: "",
      project: dev,
      kind: "task",
      parent: oldParent.id,
    });
    await tasks.taskClaim(AGENT, { id: oldDone.id });
    await tasks.taskUpdate(AGENT, { id: oldDone.id, state: "done", result: "ok" });
    expect((await task(oldParent.id)).state).toBe("open");

    await tasks.taskUpdate(HUMAN, { id: movingOpen.id, parent: story1.id });
    expect((await task(story1.id)).state).toBe("open");
    expect((await task(epic1.id)).state).toBe("open");
    expect((await task(oldParent.id)).state).toBe("done");

    // Reopening a done child AND moving it to a new done parent in the same call:
    // cascades from newParent only, leaves oldParent done
    await tasks.taskClaim(AGENT, { id: movingOpen.id });
    await tasks.taskUpdate(AGENT, { id: movingOpen.id, state: "done", result: "finished" });
    expect((await task(story1.id)).state).toBe("done");
    expect((await task(epic1.id)).state).toBe("done");

    const epic2 = await tasks.taskCreate(HUMAN, {
      title: "Epic 2",
      body: "",
      project: dev,
      kind: "epic",
    });
    const story2 = await tasks.taskCreate(HUMAN, {
      title: "Story 2",
      body: "",
      project: dev,
      kind: "story",
      parent: epic2.id,
    });
    const s2Done = await tasks.taskCreate(HUMAN, {
      title: "S2 done",
      body: "",
      project: dev,
      kind: "task",
      parent: story2.id,
    });
    await tasks.taskClaim(AGENT, { id: s2Done.id });
    await tasks.taskUpdate(AGENT, { id: s2Done.id, state: "done", result: "done" });
    expect((await task(story2.id)).state).toBe("done");
    expect((await task(epic2.id)).state).toBe("done");

    await tasks.taskUpdate(HUMAN, { id: movingOpen.id, state: "open", parent: story2.id });
    expect((await task(movingOpen.id)).state).toBe("open");
    expect((await task(movingOpen.id)).parent).toBe(story2.id);
    expect((await task(story2.id)).state).toBe("open");
    expect((await task(epic2.id)).state).toBe("open");
    // Old parents stay done (not reopened)
    expect((await task(story1.id)).state).toBe("done");
    expect((await task(epic1.id)).state).toBe("done");

    // Moving an unfinished child between siblings under the same open epic does not
    // cause a spurious auto-complete on the shared epic
    const sharedEpic = await tasks.taskCreate(HUMAN, {
      title: "Shared epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const sibOpen = await tasks.taskCreate(HUMAN, {
      title: "Sibling open",
      body: "",
      project: dev,
      kind: "story",
      parent: sharedEpic.id,
    });
    const sibDone = await tasks.taskCreate(HUMAN, {
      title: "Sibling done",
      body: "",
      project: dev,
      kind: "story",
      parent: sharedEpic.id,
    });
    const sibDoneChild = await tasks.taskCreate(HUMAN, {
      title: "SibDone child",
      body: "",
      project: dev,
      kind: "task",
      parent: sibDone.id,
    });
    const sibOpenDoneChild = await tasks.taskCreate(HUMAN, {
      title: "SibOpen done child",
      body: "",
      project: dev,
      kind: "task",
      parent: sibOpen.id,
    });
    const sibOpenActiveChild = await tasks.taskCreate(HUMAN, {
      title: "SibOpen active child",
      body: "",
      project: dev,
      kind: "task",
      parent: sibOpen.id,
    });
    await tasks.taskClaim(AGENT, { id: sibDoneChild.id });
    await tasks.taskUpdate(AGENT, { id: sibDoneChild.id, state: "done", result: "done" });
    await tasks.taskClaim(AGENT, { id: sibOpenDoneChild.id });
    await tasks.taskUpdate(AGENT, { id: sibOpenDoneChild.id, state: "done", result: "done" });
    expect((await task(sibDone.id)).state).toBe("done");
    expect((await task(sibOpen.id)).state).toBe("open");
    expect((await task(sharedEpic.id)).state).toBe("open");

    await tasks.taskUpdate(HUMAN, { id: sibOpenActiveChild.id, parent: sibDone.id });
    expect((await task(sibDone.id)).state).toBe("open");
    expect((await task(sibOpen.id)).state).toBe("done");
    expect((await task(sharedEpic.id)).state).toBe("open");
    // Shared epic must never have emitted a spurious task.done or task.reopened
    const sharedEpicEvents = await desk.storage.all<{ kind: string }>(
      "SELECT kind FROM events WHERE concept_id = ? AND kind IN ('task.done', 'task.reopened')",
      [sharedEpic.id],
    );
    expect(sharedEpicEvents).toEqual([]);

    // Reparenting a claimed child to a done parent reopens the done parent
    const claimedChild = await tasks.taskCreate(HUMAN, {
      title: "Claimed child",
      body: "",
      project: dev,
      kind: "task",
    });
    await tasks.taskClaim(AGENT, { id: claimedChild.id });
    const doneStoryForClaimed = await tasks.taskCreate(HUMAN, {
      title: "Done story for claimed",
      body: "",
      project: dev,
      kind: "story",
    });
    const dfcChild = await tasks.taskCreate(HUMAN, {
      title: "Done child",
      body: "",
      project: dev,
      kind: "task",
      parent: doneStoryForClaimed.id,
    });
    await tasks.taskClaim(AGENT, { id: dfcChild.id });
    await tasks.taskUpdate(AGENT, { id: dfcChild.id, state: "done", result: "done" });
    expect((await task(doneStoryForClaimed.id)).state).toBe("done");
    await tasks.taskUpdate(AGENT, { id: claimedChild.id, parent: doneStoryForClaimed.id });
    expect((await task(doneStoryForClaimed.id)).state).toBe("open");

    // Reparenting a cancelled parent -> INVALID_TRANSITION
    const cancelledParent = await tasks.taskCreate(HUMAN, {
      title: "Cancelled parent",
      body: "",
      project: dev,
      kind: "story",
    });
    await tasks.taskUpdate(HUMAN, { id: cancelledParent.id, state: "cancelled" });
    expect(
      await errorCode(() =>
        tasks.taskUpdate(HUMAN, { id: sibOpenActiveChild.id, parent: cancelledParent.id }),
      ),
    ).toBe("INVALID_TRANSITION");
  });

  it("enforces ACL write checks on reopening a task", async () => {
    const { id: proj } = await projects.projectCreate(HUMAN, {
      slug: "eng",
      title: "Eng",
      goal: "",
      kinds: ["epic", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Eng epic",
      body: "",
      project: proj,
      kind: "epic",
    });
    const child = await tasks.taskCreate(HUMAN, {
      title: "Eng task",
      body: "",
      project: proj,
      kind: "task",
      parent: epic.id,
    });
    await tasks.taskClaim(AGENT, { id: child.id });
    await tasks.taskUpdate(AGENT, { id: child.id, state: "done", result: "ok" });
    expect((await task(epic.id)).state).toBe("done");

    const readOnlyAcl = createAclView(OTHER, [{ actor: OTHER, prefix: "", access: "read" }]);
    expect(
      await errorCode(() =>
        tasks.taskUpdate(OTHER, { id: child.id, state: "open" }, { acl: readOnlyAcl }),
      ),
    ).toBe("FORBIDDEN");

    const hiddenAcl = createAclView(OTHER, [{ actor: OTHER, prefix: "", access: "none" }]);
    expect(
      await errorCode(() =>
        tasks.taskUpdate(OTHER, { id: child.id, state: "open" }, { acl: hiddenAcl }),
      ),
    ).toBe("NOT_FOUND");

    // Task stays done
    expect((await task(child.id)).state).toBe("done");
    expect((await task(epic.id)).state).toBe("done");
  });

  it("refreshes depends_on ready flags when a task or its ancestor is reopened and re-done", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["story", "task"],
    });
    const depStory = await tasks.taskCreate(HUMAN, {
      title: "Prereq story",
      body: "",
      project: dev,
      kind: "story",
    });
    const depTask = await tasks.taskCreate(HUMAN, {
      title: "Prereq task",
      body: "",
      project: dev,
      kind: "task",
      parent: depStory.id,
    });
    const waitingOnTask = await tasks.taskCreate(HUMAN, {
      title: "Follow-up on task",
      body: "",
      project: dev,
      kind: "task",
      depends_on: [depTask.id],
    });
    const waitingOnStory = await tasks.taskCreate(HUMAN, {
      title: "Follow-up on story",
      body: "",
      project: dev,
      kind: "task",
      depends_on: [depStory.id],
    });

    expect((await task(waitingOnTask.id)).ready).toBe(false);
    expect((await task(waitingOnStory.id)).ready).toBe(false);

    // Complete depTask -> depStory auto-completes -> both dependents become ready
    await tasks.taskClaim(AGENT, { id: depTask.id });
    await tasks.taskUpdate(AGENT, { id: depTask.id, state: "done", result: "done" });
    expect((await task(waitingOnTask.id)).ready).toBe(true);
    expect((await task(waitingOnStory.id)).ready).toBe(true);

    // Reopen depTask -> depStory cascade-reopens -> both dependents flip back to ready=false
    await tasks.taskUpdate(AGENT, { id: depTask.id, state: "open" });
    expect((await task(waitingOnTask.id)).ready).toBe(false);
    expect((await task(waitingOnStory.id)).ready).toBe(false);
    expect(await errorCode(() => tasks.taskClaim(AGENT, { id: waitingOnTask.id }))).toBe(
      "NOT_READY",
    );

    // Re-complete depTask -> both dependents become ready again
    await tasks.taskClaim(AGENT, { id: depTask.id });
    await tasks.taskUpdate(AGENT, { id: depTask.id, state: "done", result: "done again" });
    expect((await task(waitingOnTask.id)).ready).toBe(true);
    expect((await task(waitingOnStory.id)).ready).toBe(true);
  });

  it("exposes task.reopened in public-read events and redacts hidden by task ids", async () => {
    const { id: dev } = await projects.projectCreate(HUMAN, {
      slug: "dev",
      title: "Dev",
      goal: "",
      kinds: ["epic", "task"],
    });
    const epic = await tasks.taskCreate(HUMAN, {
      title: "Public epic",
      body: "",
      project: dev,
      kind: "epic",
    });
    const publicChild = await tasks.taskCreate(HUMAN, {
      id: "tasks/pub-child",
      title: "Public child",
      body: "",
      project: dev,
      kind: "task",
      parent: epic.id,
    });
    const hiddenChild = await tasks.taskCreate(HUMAN, {
      id: "tasks/secret-child",
      title: "Secret child",
      body: "",
      project: dev,
      kind: "task",
      parent: epic.id,
    });

    await tasks.taskClaim(AGENT, { id: publicChild.id });
    await tasks.taskUpdate(AGENT, { id: publicChild.id, state: "done", result: "done" });
    await tasks.taskClaim(AGENT, { id: hiddenChild.id });
    await tasks.taskUpdate(AGENT, { id: hiddenChild.id, state: "done", result: "done" });
    expect((await task(epic.id)).state).toBe("done");

    // 1. Reopen via public child -> public event includes by: publicChild.id
    await tasks.taskUpdate(AGENT, { id: publicChild.id, state: "open" });
    await tasks.taskClaim(AGENT, { id: publicChild.id });
    await tasks.taskUpdate(AGENT, { id: publicChild.id, state: "done", result: "done2" });
    expect((await task(epic.id)).state).toBe("done");

    // 2. Reopen via hidden child (denied to anonymous ACL) -> public event omits by
    const aclService = new AclService({ storage: desk.storage, clock: desk.clock });
    await aclService.set(ANONYMOUS_ACL_ACTOR, hiddenChild.id, "none");
    await tasks.taskUpdate(AGENT, { id: hiddenChild.id, state: "open" });

    const deskApp = createDesk({ storage: desk.storage, clock: desk.clock });
    const pubEvents = await deskApp.publicRead.listEvents({ kind: "task.reopened", limit: 20 });
    const epicReopens = pubEvents
      .filter((e) => e.concept_id === epic.id)
      .sort((a, b) => a.seq - b.seq);
    expect(epicReopens).toHaveLength(2);
    expect(epicReopens[0]?.payload).toEqual({
      title: "Public epic",
      auto: true,
      by: publicChild.id,
    });
    expect(epicReopens[1]?.payload).toEqual({
      title: "Public epic",
      auto: true,
    });
    // Hidden child's own reopen event must not appear at all
    expect(pubEvents.some((e) => e.concept_id === hiddenChild.id)).toBe(false);
  });
});
