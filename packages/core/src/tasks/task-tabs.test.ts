import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAclView } from "../acl/index.js";
import { createFakeClock, type FakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import { isLoredeskError } from "../errors.js";
import { importFiles } from "../okf/import.js";
import { openDatabase } from "../storage/open.js";
import { encodeTaskListCursor } from "./task-service.js";

const HUMAN = "human:patryk";
const OTHER_HUMAN = "human:anna";
const AGENT_A = "agent:coder";
const AGENT_B = "agent:qa";

async function errorCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    if (isLoredeskError(err)) return err.code;
    throw err;
  }
}

describe("task_list server-side tabs and tab_counts (SQLite + PostgreSQL)", () => {
  let clock: FakeClock;
  let desk: Desk;

  beforeEach(async () => {
    clock = createFakeClock("2026-12-20T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    desk = createDesk({ storage, clock });
  });

  afterEach(async () => {
    await desk.close();
  });

  it("filters tabs and computes exact tab_counts when 150 newer done tasks precede older active tasks across two projects", async () => {
    await desk.projects.projectCreate(HUMAN, {
      slug: "om-data-plane",
      title: "OM Data Plane",
      goal: "Data plane work",
    });
    await desk.projects.projectCreate(HUMAN, {
      slug: "platform",
      title: "Platform",
      goal: "Platform work",
    });

    // Batch 1 (older updated_at = 09:00): active & created_by_me tasks across both projects
    // OM Data Plane:
    // - 18 open needs_you (created_by AGENT_A, assignee HUMAN, priority 2)
    // - 3 claimed needs_you (created_by AGENT_A, assignee HUMAN, priority 2)
    // - 2 blocked needs_you (created_by AGENT_B, assignee HUMAN, priority 2)
    // - 2 open needs_you with pending proposed_closure (added via taskProposeDone below)
    //   -> OM needs_you = 25 (all priority 2, except 2 priority 1 below)
    // - 5 waiting_on_agents (created_by HUMAN, assignee AGENT_A/B, open/claimed/blocked)
    // - 4 created_by_me done/cancelled (created_by HUMAN, assignee AGENT_A, done/cancelled)
    // - 3 created_by_me open assigned to OTHER_HUMAN (in created_by_me, NOT waiting_on_agents, NOT needs_you)
    //
    // Platform:
    // - 12 open needs_you (created_by AGENT_A, assignee HUMAN; 4 of them priority 1 with 'needle-alpha' in title)
    // - 4 waiting_on_agents (created_by HUMAN, assignee AGENT_B, open)
    // - 2 created_by_me done (created_by HUMAN, assignee HUMAN, done)
    // - 6 agent-only open tasks (created_by AGENT_A, assignee AGENT_B)

    const olderFiles: Array<{ path: string; content: string }> = [];

    // 18 open needs_you in om-data-plane
    for (let i = 0; i < 18; i++) {
      const n = String(i).padStart(2, "0");
      olderFiles.push({
        path: `tasks/t-omny${n}.md`,
        content: `---\ntype: Task\ntitle: "OM Needs You Open ${n}"\ntask:\n  kind: task\n  state: open\n  created_by: ${AGENT_A}\n  assignee: ${HUMAN}\n  project: projects/om-data-plane\n  priority: ${i < 2 ? 1 : 2}\n---\n\nReview item ${n}.\n`,
      });
    }
    // 2 blocked needs_you in om-data-plane
    for (let i = 0; i < 2; i++) {
      olderFiles.push({
        path: `tasks/t-ombl0${i}.md`,
        content: `---\ntype: Task\ntitle: "OM Needs You Blocked ${i}"\ntask:\n  kind: task\n  state: blocked\n  created_by: ${AGENT_B}\n  assignee: ${HUMAN}\n  project: projects/om-data-plane\n  priority: 2\n---\n\nBlocked human item ${i}.\n`,
      });
    }
    // 5 waiting_on_agents in om-data-plane (3 open, 2 blocked)
    for (let i = 0; i < 5; i++) {
      const state = i < 3 ? "open" : "blocked";
      olderFiles.push({
        path: `tasks/t-omwa0${i}.md`,
        content: `---\ntype: Task\ntitle: "OM Waiting Agent ${i}${i === 0 ? " needle-alpha" : ""}"\ntask:\n  kind: task\n  state: ${state}\n  created_by: ${HUMAN}\n  assignee: ${i % 2 === 0 ? AGENT_A : AGENT_B}\n  project: projects/om-data-plane\n  priority: ${i === 0 ? 1 : 2}\n---\n\nAgent work ${i}.\n`,
      });
    }
    // 4 finished created_by_me in om-data-plane (2 done, 2 cancelled)
    for (let i = 0; i < 4; i++) {
      const state = i < 2 ? "done" : "cancelled";
      const resLine = state === "done" ? "\n  result: Done" : "";
      olderFiles.push({
        path: `tasks/t-omcb0${i}.md`,
        content: `---\ntype: Task\ntitle: "OM Created Finished ${i}"\ntask:\n  kind: task\n  state: ${state}\n  created_by: ${HUMAN}\n  assignee: ${AGENT_A}\n  project: projects/om-data-plane\n  priority: 2${resLine}\n---\n\nFinished ${i}.\n`,
      });
    }
    // 3 created_by_me open assigned to OTHER_HUMAN in om-data-plane
    for (let i = 0; i < 3; i++) {
      olderFiles.push({
        path: `tasks/t-omoh0${i}.md`,
        content: `---\ntype: Task\ntitle: "OM Created Other Human ${i}"\ntask:\n  kind: task\n  state: open\n  created_by: ${HUMAN}\n  assignee: ${OTHER_HUMAN}\n  project: projects/om-data-plane\n  priority: 2\n---\n\nOther human ${i}.\n`,
      });
    }
    // 12 open needs_you in platform (4 priority 1 with 'needle-alpha')
    for (let i = 0; i < 12; i++) {
      const n = String(i).padStart(2, "0");
      olderFiles.push({
        path: `tasks/t-plny${n}.md`,
        content: `---\ntype: Task\ntitle: "Platform Needs You ${n}${i < 4 ? " needle-alpha" : ""}"\ntask:\n  kind: task\n  state: open\n  created_by: ${AGENT_A}\n  assignee: ${HUMAN}\n  project: projects/platform\n  priority: ${i < 4 ? 1 : 2}\n---\n\nPlatform review ${n}.\n`,
      });
    }
    // 4 waiting_on_agents in platform
    for (let i = 0; i < 4; i++) {
      olderFiles.push({
        path: `tasks/t-plwa0${i}.md`,
        content: `---\ntype: Task\ntitle: "Platform Waiting Agent ${i}"\ntask:\n  kind: task\n  state: open\n  created_by: ${HUMAN}\n  assignee: ${AGENT_B}\n  project: projects/platform\n  priority: 2\n---\n\nPlatform agent ${i}.\n`,
      });
    }
    // 2 created_by_me done in platform
    for (let i = 0; i < 2; i++) {
      olderFiles.push({
        path: `tasks/t-plcb0${i}.md`,
        content: `---\ntype: Task\ntitle: "Platform Created Done ${i}"\ntask:\n  kind: task\n  state: done\n  created_by: ${HUMAN}\n  assignee: ${HUMAN}\n  project: projects/platform\n  priority: 2\n  result: Done\n---\n\nDone ${i}.\n`,
      });
    }
    // 6 agent-only open tasks in platform
    for (let i = 0; i < 6; i++) {
      olderFiles.push({
        path: `tasks/t-plag0${i}.md`,
        content: `---\ntype: Task\ntitle: "Platform Agent Only ${i}"\ntask:\n  kind: task\n  state: open\n  created_by: ${AGENT_A}\n  assignee: ${AGENT_B}\n  project: projects/platform\n  priority: 2\n---\n\nInternal agent task ${i}.\n`,
      });
    }

    const impOlder = await importFiles(desk.changes, AGENT_A, olderFiles);
    expect(impOlder.created).toBe(olderFiles.length);

    // Add 3 claimed needs_you tasks in om-data-plane (with live lease)
    for (let i = 0; i < 3; i++) {
      const created = await desk.tasks.taskCreate(AGENT_A, {
        id: `tasks/t-omcl0${i}`,
        title: `OM Needs You Claimed ${i}`,
        body: `Claimed item ${i}`,
        project: "projects/om-data-plane",
        assignee: HUMAN,
        priority: 2,
      });
      await desk.tasks.taskClaim(HUMAN, { id: created.id, lease_seconds: 7200 });
    }

    // Add 2 open needs_you tasks with pending proposed_closure in om-data-plane
    for (let i = 0; i < 2; i++) {
      const created = await desk.tasks.taskCreate(AGENT_A, {
        id: `tasks/t-ompr0${i}`,
        title: `OM Proposed Closure ${i}`,
        body: `Proposed closure ${i}`,
        project: "projects/om-data-plane",
        assignee: HUMAN,
        priority: 2,
      });
      await desk.tasks.taskProposeDone(AGENT_A, {
        id: created.id,
        result: `Proposed done ${i}`,
      });
    }

    // Advance clock by 1 hour, then seed 150 NEWER done tasks (90 in om-data-plane, 60 in platform)
    // Because default ordering sorts by priority ASC, updated_at DESC, these 150 newer done tasks
    // with priority 2 precede all older priority-2 tasks on an unfiltered page 1!
    clock.advance(60 * 60 * 1000);
    const newerDoneFiles = Array.from({ length: 150 }, (_, idx) => {
      const num = String(idx).padStart(3, "0");
      const project = idx < 90 ? "projects/om-data-plane" : "projects/platform";
      return {
        path: `tasks/t-dn${num}.md`,
        content: `---\ntype: Task\ntitle: "Newer Done Task ${num}"\ntask:\n  kind: task\n  state: done\n  created_by: ${AGENT_A}\n  assignee: ${AGENT_B}\n  project: ${project}\n  priority: 2\n  result: Completed\n---\n\nCompleted newer task ${num}.\n`,
      };
    });
    const impNewer = await importFiles(desk.changes, AGENT_A, newerDoneFiles);
    expect(impNewer.created).toBe(150);

    // Expected counts:
    // OM Data Plane:
    //   needs_you: 18 open + 2 blocked + 3 claimed + 2 proposed_closure = 25
    //   waiting_on_agents: 5
    //   created_by_me: 5 (waiting) + 4 (finished) + 3 (other human) = 12
    //   done: 4 (created finished) + 90 (newer done) = 94
    //   all: 25 + 5 + 4 + 3 + 90 = 127
    // Platform:
    //   needs_you: 12
    //   waiting_on_agents: 4
    //   created_by_me: 4 (waiting) + 2 (done) = 6
    //   done: 2 + 60 = 62
    //   all: 12 + 4 + 2 + 6 + 60 = 84
    // All projects:
    //   needs_you: 37
    //   waiting_on_agents: 9
    //   created_by_me: 18
    //   done: 156
    //   all: 211
    const EXPECTED_ALL_COUNTS = {
      needs_you: 37,
      waiting_on_agents: 9,
      created_by_me: 18,
      done: 156,
      all: 211,
    };
    const EXPECTED_OM_COUNTS = {
      needs_you: 25,
      waiting_on_agents: 5,
      created_by_me: 12,
      done: 94,
      all: 127,
    };

    // 1. Backwards compatibility: calling without tab / include_tab_counts omits tab_counts
    const legacy = await desk.tasks.listTasksPage({ limit: 100 });
    expect(legacy.total).toBe(211);
    expect(legacy.tasks).toHaveLength(100);
    expect(legacy.has_more).toBe(true);
    expect("tab_counts" in legacy).toBe(false);

    // 2. All projects: Needs you tab returns exact 37 tasks (including open, claimed, blocked, proposed_closure)
    const needsYouAll = await desk.tasks.listTasksPage({
      tab: "needs_you",
      tab_actor: HUMAN,
      include_tab_counts: true,
      limit: 100,
    });
    expect(needsYouAll.total).toBe(37);
    expect(needsYouAll.tasks).toHaveLength(37);
    expect(needsYouAll.has_more).toBe(false);
    expect(needsYouAll.next_cursor).toBeUndefined();
    expect(needsYouAll.tab_counts).toEqual(EXPECTED_ALL_COUNTS);
    expect(needsYouAll.tasks.some((t) => t.id === "tasks/t-ombl00" && t.state === "blocked")).toBe(
      true,
    );
    expect(needsYouAll.tasks.some((t) => t.id === "tasks/t-omcl00" && t.state === "claimed")).toBe(
      true,
    );
    expect(
      needsYouAll.tasks.some((t) => t.id === "tasks/t-ompr00" && Boolean(t.proposed_closure)),
    ).toBe(true);
    expect(
      needsYouAll.tasks.every(
        (t) =>
          t.assignee === HUMAN &&
          (t.state === "open" || t.state === "claimed" || t.state === "blocked"),
      ),
    ).toBe(true);

    // 3. Waiting on agents tab returns exact 9 tasks
    const waitingAll = await desk.tasks.listTasksPage({
      tab: "waiting_on_agents",
      tab_actor: HUMAN,
      include_tab_counts: true,
    });
    expect(waitingAll.total).toBe(9);
    expect(waitingAll.tasks).toHaveLength(9);
    expect(waitingAll.tab_counts).toEqual(EXPECTED_ALL_COUNTS);
    expect(
      waitingAll.tasks.every(
        (t) =>
          t.created_by === HUMAN &&
          (t.assignee?.startsWith("agent:") ?? false) &&
          t.state !== "done" &&
          t.state !== "cancelled",
      ),
    ).toBe(true);

    // 4. Created by me tab returns exact 18 tasks
    const createdAll = await desk.tasks.listTasksPage({
      tab: "created_by_me",
      tab_actor: HUMAN,
      include_tab_counts: true,
    });
    expect(createdAll.total).toBe(18);
    expect(createdAll.tasks).toHaveLength(18);
    expect(createdAll.tab_counts).toEqual(EXPECTED_ALL_COUNTS);
    expect(createdAll.tasks.every((t) => t.created_by === HUMAN)).toBe(true);

    // 5. Done tab pagination across >100 tasks (156 done/cancelled) via cursor & offset
    const donePage1 = await desk.tasks.listTasksPage({
      tab: "done",
      tab_actor: HUMAN,
      include_tab_counts: true,
      limit: 100,
    });
    expect(donePage1.total).toBe(156);
    expect(donePage1.tasks).toHaveLength(100);
    expect(donePage1.has_more).toBe(true);
    expect(donePage1.next_cursor).toBe(encodeTaskListCursor(100));
    expect(donePage1.tab_counts).toEqual(EXPECTED_ALL_COUNTS);

    const donePage2 = await desk.tasks.listTasksPage({
      tab: "done",
      tab_actor: HUMAN,
      include_tab_counts: true,
      limit: 100,
      cursor: donePage1.next_cursor,
    });
    expect(donePage2.total).toBe(156);
    expect(donePage2.tasks).toHaveLength(56);
    expect(donePage2.has_more).toBe(false);
    expect(donePage2.next_cursor).toBeUndefined();
    expect(donePage2.tab_counts).toEqual(EXPECTED_ALL_COUNTS);

    const allDoneIds = new Set([...donePage1.tasks, ...donePage2.tasks].map((t) => t.id));
    expect(allDoneIds.size).toBe(156);
    expect(
      [...donePage1.tasks, ...donePage2.tasks].every(
        (t) => t.state === "done" || t.state === "cancelled",
      ),
    ).toBe(true);

    // Pagination on needs_you with limit 10 + offset check
    const nyP1 = await desk.tasks.listTasksPage({
      tab: "needs_you",
      tab_actor: HUMAN,
      limit: 10,
    });
    expect(nyP1.total).toBe(37);
    expect(nyP1.tasks).toHaveLength(10);
    expect(nyP1.has_more).toBe(true);
    const nyOffset10 = await desk.tasks.listTasksPage({
      tab: "needs_you",
      tab_actor: HUMAN,
      limit: 10,
      offset: 10,
    });
    const nyCursor10 = await desk.tasks.listTasksPage({
      tab: "needs_you",
      tab_actor: HUMAN,
      limit: 10,
      cursor: nyP1.next_cursor,
    });
    expect(nyOffset10.tasks.map((t) => t.id)).toEqual(nyCursor10.tasks.map((t) => t.id));

    // Past-end offset still returns tab_counts when include_tab_counts is true
    const pastEnd = await desk.tasks.listTasksPage({
      tab: "needs_you",
      tab_actor: HUMAN,
      include_tab_counts: true,
      offset: 500,
      limit: 10,
    });
    expect(pastEnd.tasks).toEqual([]);
    expect(pastEnd.total).toBe(37);
    expect(pastEnd.has_more).toBe(false);
    expect(pastEnd.tab_counts).toEqual(EXPECTED_ALL_COUNTS);

    // 6. Project filter: OM Data Plane counts are strictly <= All projects counts (zero paradox)
    const omRes = await desk.tasks.listTasksPage({
      project: "projects/om-data-plane",
      tab: "needs_you",
      tab_actor: HUMAN,
      include_tab_counts: true,
      limit: 100,
    });
    expect(omRes.total).toBe(25);
    expect(omRes.tasks).toHaveLength(25);
    expect(omRes.tab_counts).toEqual(EXPECTED_OM_COUNTS);
    expect(omRes.tasks.every((t) => t.project === "projects/om-data-plane")).toBe(true);

    // 7. Other filters: q and priority
    const qAndPriority = await desk.tasks.listTasksPage({
      q: "needle-alpha",
      priority: 1,
      tab: "all",
      tab_actor: HUMAN,
      include_tab_counts: true,
    });
    // 4 platform needs_you (priority 1, needle-alpha) + 1 om waiting_on_agents (priority 1, needle-alpha)
    expect(qAndPriority.total).toBe(5);
    expect(qAndPriority.tab_counts).toEqual({
      needs_you: 4,
      waiting_on_agents: 1,
      created_by_me: 1,
      done: 0,
      all: 5,
    });

    // 8. Assignee filter is ignored for needs_you count AND needs_you tab slice, while applied to other tabs
    const withAssigneeOnAll = await desk.tasks.listTasksPage({
      assignee: AGENT_A,
      tab: "all",
      tab_actor: HUMAN,
      include_tab_counts: true,
    });
    // Tasks assigned to AGENT_A: 3 waiting_on_agents (i=0,2,4 in om) + 4 finished created_by_me in om = 7
    expect(withAssigneeOnAll.total).toBe(7);
    expect(withAssigneeOnAll.tab_counts).toEqual({
      needs_you: 37, // assignee ignored for needs_you!
      waiting_on_agents: 3,
      created_by_me: 7,
      done: 4,
      all: 7,
    });

    const withAssigneeOnNeedsYou = await desk.tasks.listTasksPage({
      assignee: AGENT_A,
      tab: "needs_you",
      tab_actor: HUMAN,
      include_tab_counts: true,
    });
    expect(withAssigneeOnNeedsYou.total).toBe(37);
    expect(withAssigneeOnNeedsYou.tasks).toHaveLength(37);
    expect(withAssigneeOnNeedsYou.tab_counts).toEqual(withAssigneeOnAll.tab_counts);

    // 9. Fallback to options.actor when tab_actor is omitted
    const fallbackActorRes = await desk.tasks.listTasksPage(
      { tab: "needs_you", include_tab_counts: true },
      { actor: HUMAN },
    );
    expect(fallbackActorRes.total).toBe(37);
    expect(fallbackActorRes.tab_counts).toEqual(EXPECTED_ALL_COUNTS);

    // 10. Non-actor tabs (done / all) work without tab_actor when include_tab_counts is false/omitted
    const anonDone = await desk.tasks.listTasksPage({ tab: "done", limit: 20 });
    expect(anonDone.total).toBe(156);
    expect(anonDone.tasks).toHaveLength(20);
    expect("tab_counts" in anonDone).toBe(false);

    // 11. Validation errors
    expect(
      await errorCode(() =>
        desk.tasks.listTasksPage({ tab: "bogus" as unknown as "all", tab_actor: HUMAN }),
      ),
    ).toBe("INVALID_INPUT");
    expect(await errorCode(() => desk.tasks.listTasksPage({ tab: "needs_you" }))).toBe(
      "INVALID_INPUT",
    );
    expect(await errorCode(() => desk.tasks.listTasksPage({ include_tab_counts: true }))).toBe(
      "INVALID_INPUT",
    );
    expect(
      await errorCode(() => desk.tasks.listTasksPage({ tab: "needs_you", tab_actor: "not-valid" })),
    ).toBe("INVALID_ID");

    // 12. ACL filtering runs before tab filtering and tab_counts
    const platformHiddenAcl = createAclView(HUMAN, [
      { actor: HUMAN, prefix: "projects/platform", access: "none" },
    ]);
    const aclRes = await desk.tasks.listTasksPage(
      { tab: "needs_you", tab_actor: HUMAN, include_tab_counts: true },
      { acl: platformHiddenAcl },
    );
    expect(aclRes.total).toBe(25);
    expect(aclRes.tab_counts).toEqual(EXPECTED_OM_COUNTS);

    // Early return on ACL-hidden project filter still returns zeroed tab_counts
    const hiddenProjRes = await desk.tasks.listTasksPage(
      { project: "projects/platform", tab: "all", tab_actor: HUMAN, include_tab_counts: true },
      { acl: platformHiddenAcl },
    );
    expect(hiddenProjRes.tasks).toEqual([]);
    expect(hiddenProjRes.total).toBe(0);
    expect(hiddenProjRes.tab_counts).toEqual({
      needs_you: 0,
      waiting_on_agents: 0,
      created_by_me: 0,
      done: 0,
      all: 0,
    });
  });
});
