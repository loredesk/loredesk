import { afterEach, describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "../acl/index.js";
import { createFakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import { renderBundle } from "../okf/export.js";
import { importFiles } from "../okf/import.js";
import { openDatabase } from "../storage/open.js";
import { errorCode } from "../testing.js";

const HUMAN = "human:patryk";
const AGENT_DEV = "agent:dev";
const AGENT_OPS = "agent:ops";

const desks: Desk[] = [];
async function newDesk(now = "2026-12-20T10:00:00.000Z"): Promise<Desk> {
  const clock = createFakeClock(now);
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock });
  desks.push(desk);
  return desk;
}

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
  }
});

describe("task schedules in task_create and task_update", () => {
  it("supports start_date, due_date, backward compat with due, clearing with null, priority, and tags", async () => {
    const desk = await newDesk("2026-12-20T10:00:00.000Z");
    await desk.projects.projectCreate(HUMAN, {
      slug: "planning",
      title: "Planning",
      goal: "Test schedules",
      kinds: ["epic", "story", "task"],
    });

    // 1. Create with start_date + due_date (syncs due automatically)
    const created = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Build timeline",
      body: "Implement timeline engine",
      project: "projects/planning",
      start_date: "2026-12-10",
      due_date: "2026-12-28",
      tags: ["backend", "q4"],
    });
    const [c1] = (await desk.changes.read({ ids: [created.id] })).concepts;
    expect(c1?.task?.start_date).toBe("2026-12-10");
    expect(c1?.task?.due_date).toBe("2026-12-28");
    expect(c1?.task?.due).toBe("2026-12-28");
    expect(c1?.tags).toEqual(["backend", "q4"]);

    // 2. Create with legacy timestamp `due` derives `due_date`
    const legacy = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Legacy timestamp due",
      body: "Uses due ISO timestamp",
      project: "projects/planning",
      due: "2026-12-22T18:00:00Z",
    });
    const [cLegacy] = (await desk.changes.read({ ids: [legacy.id] })).concepts;
    expect(cLegacy?.task?.due).toBe("2026-12-22T18:00:00Z");
    expect(cLegacy?.task?.due_date).toBe("2026-12-22");

    // 3. Reject invalid dates, start_date > due_date, and mismatched due + due_date
    expect(
      await errorCode(() =>
        desk.tasks.taskCreate(AGENT_DEV, {
          title: "Bad date",
          body: "",
          start_date: "2026-02-31",
        }),
      ),
    ).toBe("INVALID_SCHEDULE");
    expect(
      await errorCode(() =>
        desk.tasks.taskCreate(AGENT_DEV, {
          title: "Reversed range",
          body: "",
          start_date: "2026-12-25",
          due_date: "2026-12-20",
        }),
      ),
    ).toBe("INVALID_SCHEDULE");
    expect(
      await errorCode(() =>
        desk.tasks.taskCreate(AGENT_DEV, {
          title: "Mismatched due",
          body: "",
          due: "2026-12-22T12:00:00Z",
          due_date: "2026-12-23",
        }),
      ),
    ).toBe("INVALID_SCHEDULE");

    // 4. task_update validates cross-field range against existing dates
    expect(
      await errorCode(() =>
        desk.tasks.taskUpdate(HUMAN, {
          id: created.id,
          start_date: "2026-12-30", // > existing due_date 2026-12-28
        }),
      ),
    ).toBe("INVALID_SCHEDULE");

    // 5. task_update updates schedule, priority, and tags_add/tags_remove
    await desk.tasks.taskUpdate(HUMAN, {
      id: created.id,
      start_date: "2026-12-12",
      due_date: "2027-01-12",
      priority: 0,
      tags_add: ["roadmap", "backend"],
      tags_remove: ["q4"],
    });
    const [c2] = (await desk.changes.read({ ids: [created.id] })).concepts;
    expect(c2?.task?.start_date).toBe("2026-12-12");
    expect(c2?.task?.due_date).toBe("2027-01-12");
    expect(c2?.task?.due).toBe("2027-01-12");
    expect(c2?.task?.priority).toBe(0);
    expect(c2?.tags).toEqual(["backend", "roadmap"]);

    // 6. Tags-only update persists cleanly as a new revision
    const vBeforeTagOnly = c2?.version ?? 0;
    await desk.tasks.taskUpdate(HUMAN, {
      id: created.id,
      tags_add: ["urgent"],
    });
    const [c3] = (await desk.changes.read({ ids: [created.id] })).concepts;
    expect(c3?.version).toBe(vBeforeTagOnly + 1);
    expect(c3?.tags).toEqual(["backend", "roadmap", "urgent"]);

    // 7. Clearing start_date and due_date with null
    await desk.tasks.taskUpdate(HUMAN, {
      id: created.id,
      start_date: null,
      due_date: null,
    });
    const [c4] = (await desk.changes.read({ ids: [created.id] })).concepts;
    expect(c4?.task?.start_date).toBeUndefined();
    expect(c4?.task?.due_date).toBeUndefined();
    expect(c4?.task?.due).toBeUndefined();

    // 8. Raw `due` is still rejected in task_update
    expect(
      await errorCode(() =>
        desk.tasks.taskUpdate(HUMAN, {
          id: created.id,
          due: "2027-01-01",
        } as unknown as Parameters<typeof desk.tasks.taskUpdate>[1]),
      ),
    ).toBe("INVALID_INPUT");

    // 9. Clearing due_date on recurring task without remind_at fails with INVALID_INPUT
    const rec = await desk.tasks.taskCreate(HUMAN, {
      title: "Weekly standup",
      body: "Sync",
      due_date: "2026-12-21",
      recur: "FREQ=WEEKLY",
    });
    expect(
      await errorCode(() => desk.tasks.taskUpdate(HUMAN, { id: rec.id, due_date: null })),
    ).toBe("INVALID_INPUT");
  });

  it("round-trips start_date and due_date cleanly through OKF export and import", async () => {
    const src = await newDesk("2026-12-20T10:00:00.000Z");
    await src.projects.projectCreate(HUMAN, {
      slug: "okf-sched",
      title: "OKF Sched",
      goal: "Round-trip schedules",
    });
    const t = await src.tasks.taskCreate(HUMAN, {
      title: "Scheduled export task",
      body: "Body text.",
      project: "projects/okf-sched",
      start_date: "2026-12-10",
      due_date: "2026-12-24",
    });

    const bundle = await renderBundle(src.storage, { clock: src.clock });
    const dst = await newDesk("2026-12-20T10:00:00.000Z");
    const bundleFiles = [...bundle.files.entries()].map(([path, content]) => ({ path, content }));
    const imported = await importFiles(dst.changes, HUMAN, bundleFiles);
    expect(imported.warnings).toEqual([]);

    const [reimported] = (await dst.changes.read({ ids: [t.id] })).concepts;
    expect(reimported?.task?.start_date).toBe("2026-12-10");
    expect(reimported?.task?.due_date).toBe("2026-12-24");
    expect(reimported?.task?.due).toBe("2026-12-24");
  });
});

describe("task_list planning filters and derived schedules", () => {
  it("filters by status, assignee (exact + prefix), priority, tag, q, overdue, has_due_date, due_before, due_after", async () => {
    const desk = await newDesk("2026-12-20T10:00:00.000Z");
    await desk.projects.projectCreate(HUMAN, {
      slug: "om",
      title: "OM Data Plane",
      goal: "Ship OM",
      kinds: ["epic", "story", "task"],
    });

    const epic = await desk.tasks.taskCreate(HUMAN, {
      title: "Ingestion Pipeline",
      body: "Core ingestion epic",
      project: "projects/om",
      kind: "epic",
      priority: 1,
      tags: ["data"],
    });
    const tOverdue = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Fix Kafka lag",
      body: "Lag spike",
      project: "projects/om",
      kind: "task",
      parent: epic.id,
      assignee: AGENT_DEV,
      priority: 0,
      start_date: "2026-12-05",
      due_date: "2026-12-17",
      tags: ["kafka", "urgent"],
    });
    const tDueToday = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Approve schema",
      body: "Needs human sign-off",
      project: "projects/om",
      kind: "task",
      parent: epic.id,
      assignee: HUMAN,
      priority: 1,
      due_date: "2026-12-20",
      tags: ["schema"],
    });
    const tClaimed = await desk.tasks.taskCreate(AGENT_OPS, {
      title: "Tune workers",
      body: "Worker pool sizing",
      project: "projects/om",
      kind: "task",
      parent: epic.id,
      assignee: AGENT_OPS,
      priority: 2,
      start_date: "2026-12-18",
      due_date: "2026-12-28",
      tags: ["infra"],
    });
    await desk.tasks.taskClaim(AGENT_OPS, { id: tClaimed.id });

    const tWaiting = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Deploy to prod",
      body: "Wait for workers",
      project: "projects/om",
      kind: "task",
      parent: epic.id,
      assignee: AGENT_DEV,
      depends_on: [tClaimed.id],
      priority: 2,
      due_date: "2027-01-05",
      tags: ["deploy"],
    });
    const tUnscheduled = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Write runbook",
      body: "Operational notes",
      project: "projects/om",
      kind: "task",
      parent: epic.id,
      priority: 3,
      tags: ["docs"],
    });
    const tDone = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Provision cluster",
      body: "Done early",
      project: "projects/om",
      kind: "task",
      parent: epic.id,
      assignee: AGENT_DEV,
      due_date: "2026-12-10",
    });
    await desk.tasks.taskClaim(AGENT_DEV, { id: tDone.id });
    await desk.tasks.taskUpdate(AGENT_DEV, { id: tDone.id, state: "done", result: "Cluster live" });

    // Derived schedule on epic rolls up min..max across children (2026-12-05 .. 2027-01-05)
    const all = await desk.tasks.listTasks({ project: "projects/om" });
    const epicItem = all.find((t) => t.id === epic.id);
    expect(epicItem?.tags).toEqual(["data"]);
    expect(epicItem?.schedule).toEqual({
      effective_start_date: "2026-12-05",
      effective_due_date: "2027-01-05",
      schedule_source: "derived",
      is_overdue: false,
      is_due_today: false,
    });

    // Status filters
    expect(
      (await desk.tasks.listTasks({ project: "projects/om", status: "in_progress" })).map(
        (t) => t.id,
      ),
    ).toEqual([tClaimed.id]);
    expect(
      (await desk.tasks.listTasks({ project: "projects/om", status: "blocked_human" })).map(
        (t) => t.id,
      ),
    ).toEqual([tDueToday.id]);
    expect(
      (await desk.tasks.listTasks({ project: "projects/om", status: "waiting" })).map((t) => t.id),
    ).toEqual([tWaiting.id]);
    expect(
      (await desk.tasks.listTasks({ project: "projects/om", status: "done" })).map((t) => t.id),
    ).toEqual([tDone.id]);
    const readyIds = (await desk.tasks.listTasks({ project: "projects/om", status: "ready" })).map(
      (t) => t.id,
    );
    expect(readyIds).toContain(tOverdue.id);
    expect(readyIds).toContain(tUnscheduled.id);
    expect(readyIds).not.toContain(tDueToday.id);
    expect(readyIds).not.toContain(tWaiting.id);
    expect(readyIds).not.toContain(tClaimed.id);

    // Assignee exact & prefix filters
    expect((await desk.tasks.listTasks({ assignee: "human:" })).map((t) => t.id)).toEqual([
      tDueToday.id,
    ]);
    expect((await desk.tasks.listTasks({ assignee: "agent:" })).map((t) => t.id).sort()).toEqual(
      [tOverdue.id, tClaimed.id, tWaiting.id, tDone.id].sort(),
    );
    expect((await desk.tasks.listTasks({ assignee: AGENT_OPS })).map((t) => t.id)).toEqual([
      tClaimed.id,
    ]);

    // Priority, tag, q
    expect((await desk.tasks.listTasks({ priority: 0 })).map((t) => t.id)).toEqual([tOverdue.id]);
    expect((await desk.tasks.listTasks({ tag: "kafka" })).map((t) => t.id)).toEqual([tOverdue.id]);
    expect((await desk.tasks.listTasks({ q: "RUNBOOK" })).map((t) => t.id)).toEqual([
      tUnscheduled.id,
    ]);

    // Overdue, has_due_date, due_before, due_after
    const overdue = await desk.tasks.listTasks({ overdue: true });
    expect(overdue.map((t) => t.id)).toEqual([tOverdue.id]);
    expect(overdue[0]?.schedule?.days_overdue).toBe(3);

    const hasDue = await desk.tasks.listTasks({ project: "projects/om", has_due_date: true });
    expect(hasDue.map((t) => t.id).sort()).toEqual(
      [tOverdue.id, tDueToday.id, tClaimed.id, tWaiting.id, tDone.id].sort(),
    );
    const noDue = await desk.tasks.listTasks({ project: "projects/om", has_due_date: false });
    expect(noDue.map((t) => t.id).sort()).toEqual([epic.id, tUnscheduled.id].sort());

    const decRange = await desk.tasks.listTasks({
      project: "projects/om",
      due_after: "2026-12-17",
      due_before: "2026-12-28",
    });
    expect(decRange.map((t) => t.id).sort()).toEqual(
      [tOverdue.id, tDueToday.id, tClaimed.id].sort(),
    );

    // Invalid date filter throws INVALID_SCHEDULE
    expect(await errorCode(() => desk.tasks.listTasks({ due_before: "2026-02-31" }))).toBe(
      "INVALID_SCHEDULE",
    );
  });
});

describe("project_roadmap with ACL and public-read isolation", () => {
  it("computes explicit & derived epics, milestones, unscheduled, summary, window, and filters", async () => {
    const desk = await newDesk("2026-12-20T10:00:00.000Z");
    await desk.projects.projectCreate(HUMAN, {
      slug: "roadmap-proj",
      title: "Roadmap Project",
      goal: "Track milestones",
      kinds: ["epic", "story", "task"],
    });

    // Epic 1: derived from children (1 done, 1 overdue milestone, 1 unscheduled)
    const epicDerived = await desk.tasks.taskCreate(HUMAN, {
      title: "Derived Epic",
      body: "",
      project: "projects/roadmap-proj",
      kind: "epic",
    });
    const childDone = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Done range task",
      body: "",
      project: "projects/roadmap-proj",
      kind: "task",
      parent: epicDerived.id,
      start_date: "2026-12-01",
      due_date: "2026-12-10",
    });
    const childMilestone = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Sign-off milestone",
      body: "",
      project: "projects/roadmap-proj",
      kind: "task",
      parent: epicDerived.id,
      assignee: HUMAN,
      due_date: "2026-12-18",
      tags: ["milestone"],
    });
    const childUnscheduled = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Backlog item",
      body: "",
      project: "projects/roadmap-proj",
      kind: "task",
      parent: epicDerived.id,
    });
    await desk.tasks.taskClaim(AGENT_DEV, { id: childDone.id });
    await desk.tasks.taskUpdate(AGENT_DEV, { id: childDone.id, state: "done", result: "Shipped" });

    // Epic 2: explicit dates overriding child dates
    const epicExplicit = await desk.tasks.taskCreate(HUMAN, {
      title: "Explicit Epic",
      body: "",
      project: "projects/roadmap-proj",
      kind: "epic",
      start_date: "2026-12-15",
      due_date: "2027-01-15",
    });
    const childInsideExplicit = await desk.tasks.taskCreate(AGENT_DEV, {
      title: "Due today task",
      body: "",
      project: "projects/roadmap-proj",
      kind: "task",
      parent: epicExplicit.id,
      start_date: "2026-12-16",
      due_date: "2026-12-20",
    });

    const roadmap = await desk.tasks.projectRoadmap({ project: "projects/roadmap-proj" });
    expect(roadmap.project_id).toBe("projects/roadmap-proj");
    expect(roadmap.title).toBe("Roadmap Project");
    expect(roadmap.today).toBe("2026-12-20");
    expect(roadmap.window).toEqual({
      start_date: "2026-12-01",
      end_date: "2027-01-15",
    });
    expect(roadmap.summary).toEqual({
      total_tasks: 6,
      scheduled_count: 5,
      unscheduled_count: 1,
      overdue_count: 1,
      due_today_count: 1,
      blocked_on_human_count: 1,
    });

    const e1 = roadmap.epics.find((e) => e.id === epicDerived.id);
    expect(e1).toMatchObject({
      title: "Derived Epic",
      schedule_source: "derived",
      effective_start_date: "2026-12-01",
      effective_due_date: "2026-12-18",
      percent_done: 33, // 1 done of 3 leaf children
      overdue_count: 1,
      blocked_on_human_count: 1,
    });
    expect(e1?.children.map((c) => c.id).sort()).toEqual([childDone.id, childMilestone.id].sort());
    const msItem = e1?.children.find((c) => c.id === childMilestone.id);
    expect(msItem?.is_milestone).toBe(true);
    expect(msItem?.is_overdue).toBe(true);
    expect(msItem?.days_overdue).toBe(2);
    expect(msItem?.blocked_on_human).toBe(true);

    const e2 = roadmap.epics.find((e) => e.id === epicExplicit.id);
    expect(e2).toMatchObject({
      title: "Explicit Epic",
      schedule_source: "explicit",
      start_date: "2026-12-15",
      due_date: "2027-01-15",
      effective_start_date: "2026-12-15",
      effective_due_date: "2027-01-15",
      percent_done: 0,
    });
    expect(e2?.children.find((c) => c.id === childInsideExplicit.id)?.is_due_today).toBe(true);

    expect(roadmap.unscheduled.map((u) => u.id)).toEqual([childUnscheduled.id]);

    // Filter roadmap by overdue=true
    const overdueOnly = await desk.tasks.projectRoadmap({
      project: "projects/roadmap-proj",
      overdue: true,
    });
    expect(overdueOnly.summary.total_tasks).toBe(1);
    expect(overdueOnly.epics.map((e) => e.id)).toEqual([epicDerived.id]);
    expect(overdueOnly.epics[0]?.children.map((c) => c.id)).toEqual([childMilestone.id]);
    expect(overdueOnly.unscheduled).toEqual([]);
  });

  it("never leaks ACL-hidden subtasks into derived epic ranges, window, or summary", async () => {
    const desk = await newDesk("2026-12-20T10:00:00.000Z");
    await desk.projects.projectCreate(HUMAN, {
      slug: "secure",
      title: "Secure Project",
      goal: "ACL isolation",
      kinds: ["epic", "task"],
    });

    const epic = await desk.tasks.taskCreate(HUMAN, {
      title: "Public Epic",
      body: "",
      project: "projects/secure",
      kind: "epic",
    });
    const visibleChild = await desk.tasks.taskCreate(HUMAN, {
      title: "Visible child",
      body: "",
      project: "projects/secure",
      kind: "task",
      parent: epic.id,
      start_date: "2026-12-10",
      due_date: "2026-12-22",
    });
    const secretChild = await desk.tasks.taskCreate(HUMAN, {
      title: "Secret child",
      body: "Confidential",
      project: "projects/secure",
      kind: "task",
      parent: epic.id,
      assignee: HUMAN,
      start_date: "2026-11-01",
      due_date: "2027-06-01",
    });

    // Restrict secretChild specifically for agent:dev via exact task id prefix
    await desk.actors.addActor(AGENT_DEV);
    await desk.acl.set(AGENT_DEV, `${secretChild.id}`, "none");
    const devAcl = await desk.acl.viewFor(AGENT_DEV);

    // Full view (no ACL) sees secretChild's wider range
    const full = await desk.tasks.projectRoadmap({ project: "projects/secure" });
    expect(full.epics[0]?.effective_start_date).toBe("2026-11-01");
    expect(full.epics[0]?.effective_due_date).toBe("2027-06-01");
    expect(full.summary.total_tasks).toBe(3);

    // Restricted view MUST NOT see secretChild in derived range, window, children, or summary
    const restricted = await desk.tasks.projectRoadmap(
      { project: "projects/secure" },
      { acl: devAcl },
    );
    expect(restricted.epics[0]?.schedule_source).toBe("derived");
    expect(restricted.epics[0]?.effective_start_date).toBe("2026-12-10");
    expect(restricted.epics[0]?.effective_due_date).toBe("2026-12-22");
    expect(restricted.window).toEqual({
      start_date: "2026-12-10",
      end_date: "2026-12-22",
    });
    expect(restricted.summary.total_tasks).toBe(2);
    expect(restricted.summary.blocked_on_human_count).toBe(0);
    expect(restricted.epics[0]?.children.map((c) => c.id)).toEqual([visibleChild.id]);

    // Also verify task_list derived schedule hides secretChild for agent:dev
    const restrictedList = await desk.tasks.listTasks(
      { project: "projects/secure" },
      { acl: devAcl },
    );
    const listedEpic = restrictedList.find((t) => t.id === epic.id);
    expect(listedEpic?.schedule?.effective_start_date).toBe("2026-12-10");
    expect(listedEpic?.schedule?.effective_due_date).toBe("2026-12-22");

    // If the hidden child is the ONLY dated child, epic falls back to schedule_source "none"
    await desk.acl.set(AGENT_DEV, `${visibleChild.id}`, "none");
    const devAcl2 = await desk.acl.viewFor(AGENT_DEV);
    const noVisibleChildren = await desk.tasks.projectRoadmap(
      { project: "projects/secure" },
      { acl: devAcl2 },
    );
    expect(noVisibleChildren.epics[0]?.schedule_source).toBe("none");
    expect(noVisibleChildren.epics[0]?.effective_start_date).toBeUndefined();
    expect(noVisibleChildren.epics[0]?.effective_due_date).toBeUndefined();
    expect(noVisibleChildren.window).toEqual({ start_date: null, end_date: null });
    expect(noVisibleChildren.summary.total_tasks).toBe(1);

    // Hidden project returns NOT_FOUND
    await desk.acl.set(AGENT_DEV, "projects/secure", "none");
    const devAclHiddenProj = await desk.acl.viewFor(AGENT_DEV);
    expect(
      await errorCode(() =>
        desk.tasks.projectRoadmap({ project: "projects/secure" }, { acl: devAclHiddenProj }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("publicRead excludes draft tasks and anonymous-ACL-hidden tasks from derived epic ranges", async () => {
    const desk = await newDesk("2026-12-20T10:00:00.000Z");
    await desk.projects.projectCreate(HUMAN, {
      slug: "public-plan",
      title: "Public Plan",
      goal: "Public roadmap",
      kinds: ["epic", "task"],
    });

    const epic = await desk.tasks.taskCreate(HUMAN, {
      title: "Public Epic",
      body: "",
      project: "projects/public-plan",
      kind: "epic",
    });
    const pubChild = await desk.tasks.taskCreate(HUMAN, {
      title: "Published child",
      body: "",
      project: "projects/public-plan",
      kind: "task",
      parent: epic.id,
      start_date: "2026-12-12",
      due_date: "2026-12-24",
    });
    // Create a draft-only task under the epic via import (or convert to draft before ever publishing)
    await importFiles(desk.changes, HUMAN, [
      {
        path: "tasks/t-draft1.md",
        content: `---
type: Task
title: Secret draft milestone
loredesk:
  status: draft
task:
  kind: task
  state: open
  created_by: ${HUMAN}
  project: projects/public-plan
  parent: ${epic.id}
  start_date: '2026-10-01'
  due_date: '2027-09-01'
---
Draft only body.
`,
      },
    ]);

    const pubRoadmap = await desk.publicRead.projectRoadmap({ project: "projects/public-plan" });
    expect(pubRoadmap.epics[0]?.schedule_source).toBe("derived");
    expect(pubRoadmap.epics[0]?.effective_start_date).toBe("2026-12-12");
    expect(pubRoadmap.epics[0]?.effective_due_date).toBe("2026-12-24");
    expect(pubRoadmap.window).toEqual({ start_date: "2026-12-12", end_date: "2026-12-24" });
    expect(pubRoadmap.summary.total_tasks).toBe(2);
    expect(pubRoadmap.epics[0]?.children.map((c) => c.id)).toEqual([pubChild.id]);

    // Anonymous ACL hiding pubChild drops epic back to schedule_source "none"
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, pubChild.id, "none");
    const anonAclRoadmap = await desk.publicRead.projectRoadmap({
      project: "projects/public-plan",
    });
    expect(anonAclRoadmap.epics[0]?.schedule_source).toBe("none");
    expect(anonAclRoadmap.window).toEqual({ start_date: null, end_date: null });
    expect(anonAclRoadmap.summary.total_tasks).toBe(1);
  });
});
