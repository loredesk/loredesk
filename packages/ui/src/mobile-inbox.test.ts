import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildQuickReplyChips,
  DEFAULT_QUICK_REPLY_CHIPS,
  deriveAgentPulse,
  extractTaskOptions,
  filterInboxTasks,
  findTaskById,
  formatResolvedBanner,
  formatWaitDuration,
  getApprovalActionLabels,
  inboxHref,
  isApprovalTask,
  matchesTaskId,
  parseRoute,
  sortInboxTasks,
  tasksHref,
} from "./index.js";
import type { ActorSummary, TaskListItem } from "./lib/types.js";

function makeTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id: "tasks/t-dp103",
    title: "Approve OAuth scopes for Shopify connector?",
    body: "Need read_orders and read_customers on staging.",
    state: "open",
    kind: "task",
    assignee: "human:patryk",
    created_by: "agent:kowal",
    depends_on: [],
    priority: 2,
    ready: true,
    updated_at: "2026-12-20T08:00:00.000Z",
    ...overrides,
  };
}

describe("Fast Mobile Inbox (#159)", () => {
  it("parses canonical /tasks routes and mobile /inbox & /tasks/<id> aliases", () => {
    expect(tasksHref()).toBe("/tasks");
    expect(tasksHref("tasks/t-dp103")).toBe("/tasks?selected=tasks%2Ft-dp103");
    expect(inboxHref()).toBe("/inbox");
    expect(inboxHref("t-dp103")).toBe("/inbox?task=t-dp103");

    expect(parseRoute("/tasks", "")).toEqual({ page: "tasks" });
    expect(parseRoute("/tasks", "?selected=tasks/t-dp103")).toEqual({
      page: "tasks",
      selected: "tasks/t-dp103",
    });
    expect(parseRoute("/inbox", "")).toEqual({ page: "tasks" });
    expect(parseRoute("/inbox/", "")).toEqual({ page: "tasks" });
    expect(parseRoute("/inbox", "?task=t-dp103")).toEqual({
      page: "tasks",
      selected: "t-dp103",
    });
    expect(parseRoute("/inbox", "?selected=tasks/t-dp103")).toEqual({
      page: "tasks",
      selected: "tasks/t-dp103",
    });
    expect(parseRoute("/tasks/t-dp103", "")).toEqual({
      page: "tasks",
      selected: "t-dp103",
    });
    expect(parseRoute("/tasks/tasks%2Ft-dp103", "")).toEqual({
      page: "tasks",
      selected: "tasks/t-dp103",
    });
    expect(parseRoute("/tasks/tasks/t-dp103", "")).toEqual({
      page: "tasks",
      selected: "tasks/t-dp103",
    });
  });

  it("matches full and short task IDs reliably", () => {
    expect(matchesTaskId("tasks/t-dp103", "tasks/t-dp103")).toBe(true);
    expect(matchesTaskId("tasks/t-dp103", "t-dp103")).toBe(true);
    expect(matchesTaskId("t-dp103", "tasks/t-dp103")).toBe(true);
    expect(matchesTaskId("tasks/t-dp103", "t-other")).toBe(false);
    expect(matchesTaskId("tasks/t-dp103", "")).toBe(false);
    expect(matchesTaskId("tasks/t-dp103", undefined)).toBe(false);

    const list = [makeTask({ id: "tasks/t-aaa111" }), makeTask({ id: "tasks/t-bbb222" })];
    expect(findTaskById(list, "t-bbb222")?.id).toBe("tasks/t-bbb222");
    expect(findTaskById(list, "tasks/t-aaa111")?.id).toBe("tasks/t-aaa111");
    expect(findTaskById(list, "t-missing")).toBeUndefined();
  });

  it("classifies approval vs question tasks and derives button labels", () => {
    expect(isApprovalTask(makeTask({ kind: "approval", title: "Anything" }))).toBe("approval");
    expect(isApprovalTask(makeTask({ kind: "decision", title: "Pick plan" }))).toBe("approval");
    expect(isApprovalTask(makeTask({ kind: "question", title: "Approve this?" }))).toBe("question");
    expect(
      isApprovalTask(makeTask({ kind: "task", title: "Check rollout" }), ["Approve", "Reject"]),
    ).toBe("approval");
    expect(
      isApprovalTask(makeTask({ kind: "task", title: "Pick strategy" }), [
        "Option A",
        "Option B",
        "Option C",
      ]),
    ).toBe("question");
    expect(isApprovalTask(makeTask({ kind: "task", title: "Approve 15% discount for ACME" }))).toBe(
      "approval",
    );
    expect(
      isApprovalTask(makeTask({ kind: "task", title: "Retry threshold for flaky CI test?" })),
    ).toBe("question");

    expect(getApprovalActionLabels(undefined)).toEqual({
      approveLabel: "Approve",
      rejectLabel: "Reject",
    });
    expect(getApprovalActionLabels(["Ship it", "Hold"])).toEqual({
      approveLabel: "Ship it",
      rejectLabel: "Hold",
    });
  });

  it("filters inbox tasks by all, approvals, and questions", () => {
    const tApproval = makeTask({ id: "tasks/t-1", kind: "decision", title: "Approve scopes" });
    const tQuestion = makeTask({ id: "tasks/t-2", kind: "task", title: "Which region?" });
    const tBinary = makeTask({ id: "tasks/t-3", kind: "task", title: "Staging deploy" });
    const optionsMap = new Map<string, string[]>([["tasks/t-3", ["Yes", "No"]]]);
    const list = [tApproval, tQuestion, tBinary];

    expect(filterInboxTasks(list, "all", optionsMap).map((t) => t.id)).toEqual([
      "tasks/t-1",
      "tasks/t-2",
      "tasks/t-3",
    ]);
    expect(filterInboxTasks(list, "approvals", optionsMap).map((t) => t.id)).toEqual([
      "tasks/t-1",
      "tasks/t-3",
    ]);
    expect(filterInboxTasks(list, "questions", optionsMap).map((t) => t.id)).toEqual(["tasks/t-2"]);
  });

  it("sorts inbox tasks by deep-link hoist, blocks first, priority ASC, and longest waiting first", () => {
    const tNonBlockingUrgent = makeTask({
      id: "tasks/t-1",
      priority: 0,
      updated_at: "2026-12-20T05:00:00.000Z",
    });
    const tBlockingP1Recent = makeTask({
      id: "tasks/t-2",
      blocks: "tasks/t-parent-a",
      priority: 1,
      updated_at: "2026-12-20T08:00:00.000Z",
    });
    const tBlockingP1Old = makeTask({
      id: "tasks/t-3",
      blocks: "tasks/t-parent-b",
      priority: 1,
      updated_at: "2026-12-20T06:00:00.000Z",
    });
    const tBlockingP0 = makeTask({
      id: "tasks/t-4",
      blocks: "tasks/t-parent-c",
      priority: 0,
      updated_at: "2026-12-20T08:30:00.000Z",
    });

    const input = [tNonBlockingUrgent, tBlockingP1Recent, tBlockingP1Old, tBlockingP0];

    expect(sortInboxTasks(input).map((t) => t.id)).toEqual([
      "tasks/t-4",
      "tasks/t-3",
      "tasks/t-2",
      "tasks/t-1",
    ]);

    // Deep-link hoisting works with both short ID and full ID
    expect(sortInboxTasks(input, "t-1").map((t) => t.id)).toEqual([
      "tasks/t-1",
      "tasks/t-4",
      "tasks/t-3",
      "tasks/t-2",
    ]);
    expect(sortInboxTasks(input, "tasks/t-2").map((t) => t.id)).toEqual([
      "tasks/t-2",
      "tasks/t-4",
      "tasks/t-3",
      "tasks/t-1",
    ]);
  });

  it("sortInboxTasks respects sort_order (non-null ASC, nulls last) while keeping selectedId and blocks first", () => {
    const tNullUrgent = makeTask({
      id: "tasks/t-null-p0",
      priority: 0,
      sort_order: null,
      updated_at: "2026-12-20T05:00:00.000Z",
    });
    const tOrder2 = makeTask({
      id: "tasks/t-ord-2",
      priority: 2,
      sort_order: 2,
      updated_at: "2026-12-20T06:00:00.000Z",
    });
    const tOrder0 = makeTask({
      id: "tasks/t-ord-0",
      priority: 3,
      sort_order: 0,
      updated_at: "2026-12-20T08:00:00.000Z",
    });
    const tBlockingNull = makeTask({
      id: "tasks/t-block-null",
      blocks: "tasks/t-parent",
      priority: 2,
      sort_order: null,
      updated_at: "2026-12-20T09:00:00.000Z",
    });
    const tBlockingOrder1 = makeTask({
      id: "tasks/t-block-1",
      blocks: "tasks/t-parent-2",
      priority: 3,
      sort_order: 1,
      updated_at: "2026-12-20T09:30:00.000Z",
    });

    const input = [tNullUrgent, tOrder2, tOrder0, tBlockingNull, tBlockingOrder1];
    expect(sortInboxTasks(input).map((t) => t.id)).toEqual([
      "tasks/t-block-1",
      "tasks/t-block-null",
      "tasks/t-ord-0",
      "tasks/t-ord-2",
      "tasks/t-null-p0",
    ]);

    // selectedId pinning still wins over both blocks and sort_order
    expect(sortInboxTasks(input, "t-null-p0").map((t) => t.id)).toEqual([
      "tasks/t-null-p0",
      "tasks/t-block-1",
      "tasks/t-block-null",
      "tasks/t-ord-0",
      "tasks/t-ord-2",
    ]);
  });

  it("formats wait durations and urgency buckets accurately", () => {
    const now = Date.parse("2026-12-20T10:00:00.000Z");

    expect(formatWaitDuration("2026-12-20T09:59:40.000Z", 2, now)).toEqual({
      label: "Waiting <1m",
      urgency: "normal",
      minutes: 0,
    });
    expect(formatWaitDuration("2026-12-20T09:46:00.000Z", 2, now)).toEqual({
      label: "Waiting 14m",
      urgency: "normal",
      minutes: 14,
    });
    expect(formatWaitDuration("2026-12-20T09:30:00.000Z", 2, now)).toEqual({
      label: "Waiting 30m",
      urgency: "warn",
      minutes: 30,
    });
    expect(formatWaitDuration("2026-12-20T07:50:00.000Z", 1, now)).toEqual({
      label: "Waiting 2h 10m",
      urgency: "warn",
      minutes: 130,
    });
    expect(formatWaitDuration("2026-12-20T07:00:00.000Z", 2, now)).toEqual({
      label: "Waiting 3h",
      urgency: "warn",
      minutes: 180,
    });
    expect(formatWaitDuration("2026-12-20T05:25:00.000Z", 2, now)).toEqual({
      label: "Waiting 4h 35m",
      urgency: "urgent",
      minutes: 275,
    });
    // Priority 0 is always urgent regardless of wait time
    expect(formatWaitDuration("2026-12-20T09:55:00.000Z", 0, now)).toEqual({
      label: "Waiting 5m",
      urgency: "urgent",
      minutes: 5,
    });
    expect(formatWaitDuration("2026-12-18T08:00:00.000Z", 2, now)).toEqual({
      label: "Waiting 2d 2h",
      urgency: "urgent",
      minutes: 3000,
    });
  });

  it("builds quick-reply chips with custom >2 options first plus defaults", () => {
    expect(buildQuickReplyChips()).toEqual([...DEFAULT_QUICK_REPLY_CHIPS]);
    expect(buildQuickReplyChips({ options: ["Approve", "Reject"] })).toEqual([
      ...DEFAULT_QUICK_REPLY_CHIPS,
    ]);

    const multi = buildQuickReplyChips({
      choices: ["Option A: Read-only", { label: "Option B: Full write" }, "Hold until tomorrow"],
    });
    expect(multi.slice(0, 3)).toEqual([
      "Option A: Read-only",
      "Option B: Full write",
      "Hold until tomorrow",
    ]);
    // Deduplicates "Hold until tomorrow" while preserving other defaults
    expect(multi).toContain("Approved — proceed");
    expect(multi).toContain("Use safer default");
    expect(multi).toContain("Need diff first");
    expect(multi.filter((c) => c === "Hold until tomorrow")).toHaveLength(1);

    expect(extractTaskOptions({ decisions: ["Ship", { label: "Delay" }] })).toEqual([
      "Ship",
      "Delay",
    ]);
  });

  it("formats deep-link resolved status banners cleanly", () => {
    const now = Date.parse("2026-12-20T10:00:00.000Z");

    expect(
      formatResolvedBanner(
        {
          state: "done",
          updated_at: "2026-12-20T09:56:00.000Z",
          assignee: "human:patryk",
          result: "Approved",
        },
        now,
      ),
    ).toBe('Already answered 4m ago by human:patryk · "Approved"');

    expect(
      formatResolvedBanner(
        {
          state: "cancelled",
          updated_at: "2026-12-20T08:00:00.000Z",
          assignee: "human:patryk",
        },
        now,
      ),
    ).toBe("Already dismissed 2h ago by human:patryk");
  });

  it("derives live agent pulse (blocked, working, idle) ordered by urgency", () => {
    const actors: ActorSummary[] = [
      { id: "human:patryk", kind: "human", name: "Patryk" },
      { id: "agent:herold", kind: "agent", name: "Herold" },
      { id: "agent:probierz", kind: "agent", name: "Probierz" },
      { id: "agent:kowal", kind: "agent", name: "Kowal" },
    ];
    const tasks: TaskListItem[] = [
      makeTask({
        id: "tasks/t-1",
        created_by: "agent:kowal",
        assignee: "human:patryk",
        state: "open",
      }),
      makeTask({
        id: "tasks/t-2",
        created_by: "human:patryk",
        assignee: "agent:probierz",
        lease_owner: "agent:probierz",
        state: "claimed",
      }),
    ];

    const pulse = deriveAgentPulse(actors, tasks, "human:patryk");
    expect(pulse).toEqual([
      { id: "agent:kowal", name: "Kowal", status: "blocked", label: "waiting", waitingCount: 1 },
      {
        id: "agent:probierz",
        name: "Probierz",
        status: "working",
        label: "working",
        waitingCount: 0,
      },
      { id: "agent:herold", name: "Herold", status: "idle", label: "idle", waitingCount: 0 },
    ]);
  });

  it("enforces Fast Mobile Inbox CSS invariants (zero box-shadow, zero gradients, 44px touch targets, 16px mobile inputs)", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const marker = ".topbar-theme-btn {";
    const startIdx = css.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const inboxCss = css.slice(startIdx).replace(/\/\*[\s\S]*?\*\//g, "");

    expect(inboxCss).not.toMatch(/box-shadow/i);
    expect(inboxCss).not.toMatch(/gradient\s*\(/i);
    expect(inboxCss).not.toContain("--text-faint");
    expect(inboxCss).toContain("@media (max-width: 860px)");
    expect(inboxCss).toContain("min-height: 44px");
    expect(inboxCss).toContain("font-size: 16px");
    expect(inboxCss).toContain("env(safe-area-inset-bottom)");

    // TopBar mobile menu button also meets >= 44px touch target
    expect(css).toMatch(/\.topbar-menu-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s);
  });
});
