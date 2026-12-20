import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  addIsoDays,
  areAllContainersCollapsed,
  buildProjectViewUrl,
  computeBarGeometry,
  computeRoadmapWindow,
  countActiveProjectFilters,
  createApiClient,
  dateToTimelinePercent,
  deriveTaskUiStatus,
  describeActiveFilters,
  diffIsoDays,
  EMPTY_PROJECT_FILTERS,
  extractProjectFilterOptions,
  formatScheduleShortDate,
  hasActiveProjectFilters,
  isEditableEventTarget,
  matchesProjectTaskFilter,
  parseProjectView,
  projectCollapseStorageKey,
  readCollapseMap,
  resolveScheduleChip,
  setAllContainersCollapsed,
  toRoadmapApiParams,
  validateScheduleRangeInput,
  writeCollapseMap,
} from "./index.js";
import type { TaskListItem } from "./lib/types.js";

function makeTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id: "tasks/t-dp101",
    title: "Postgres CDC reader",
    body: "Implement CDC reader",
    state: "open",
    kind: "task",
    assignee: "agent:kowal",
    created_by: "human:patryk",
    project: "projects/om-data-plane",
    depends_on: [],
    priority: 1,
    tags: ["ingestion", "infra"],
    ready: true,
    updated_at: "2026-12-20T08:00:00.000Z",
    ...overrides,
  };
}

describe("Projects planning helpers (Issue #150)", () => {
  const TODAY = "2026-12-20";

  it("parses and builds project view URLs while preserving other query parameters", () => {
    expect(parseProjectView("")).toBe("tree");
    expect(parseProjectView("?view=tree")).toBe("tree");
    expect(parseProjectView("?view=roadmap")).toBe("roadmap");
    expect(parseProjectView("?theme=dark&view=roadmap")).toBe("roadmap");

    expect(buildProjectViewUrl("/projects/om", "", "roadmap")).toBe("/projects/om?view=roadmap");
    expect(buildProjectViewUrl("/projects/om", "?theme=dark", "roadmap")).toBe(
      "/projects/om?theme=dark&view=roadmap",
    );
    expect(buildProjectViewUrl("/projects/om", "?theme=dark&view=roadmap", "tree")).toBe(
      "/projects/om?theme=dark&view=tree",
    );
  });

  it("persists and toggles per-project collapse maps in storage", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const pid = "projects/om-data-plane";
    expect(projectCollapseStorageKey(pid)).toBe("loredesk:project-collapse:projects/om-data-plane");
    expect(readCollapseMap(pid, fakeStorage)).toEqual({});

    const collapsedAll = setAllContainersCollapsed(["tasks/t-ep1", "tasks/t-ep2"], true);
    writeCollapseMap(pid, collapsedAll, fakeStorage);
    expect(readCollapseMap(pid, fakeStorage)).toEqual({
      "tasks/t-ep1": true,
      "tasks/t-ep2": true,
    });
    expect(areAllContainersCollapsed(["tasks/t-ep1", "tasks/t-ep2"], collapsedAll)).toBe(true);

    const expanded = setAllContainersCollapsed(["tasks/t-ep1", "tasks/t-ep2"], false, collapsedAll);
    expect(areAllContainersCollapsed(["tasks/t-ep1", "tasks/t-ep2"], expanded)).toBe(false);
    expect(areAllContainersCollapsed([], {})).toBe(false);
  });

  it("formats calendar dates concisely and validates start_date <= due_date", () => {
    expect(formatScheduleShortDate("2026-12-12", 2026)).toBe("Dec 12");
    expect(formatScheduleShortDate("2027-01-09", 2026)).toBe("Jan 09, 2027");
    expect(diffIsoDays("2026-12-17", "2026-12-20")).toBe(3);
    expect(addIsoDays("2026-12-20", 3)).toBe("2026-12-23");
    expect(addIsoDays("2026-12-28", 7)).toBe("2027-01-04");

    expect(validateScheduleRangeInput("", "")).toBeNull();
    expect(validateScheduleRangeInput("2026-12-10", "2026-12-10")).toBeNull();
    expect(validateScheduleRangeInput("2026-12-10", "2026-12-20")).toBeNull();
    expect(validateScheduleRangeInput("2026-12-25", "2026-12-20")).toBe(
      "Start date must be on or before due date.",
    );
    expect(validateScheduleRangeInput("2026-02-30", "")).toContain("Start date");
  });

  it("resolves all schedule chip variants accurately", () => {
    // Overdue leaf task
    expect(
      resolveScheduleChip(
        makeTask({
          due_date: "2026-12-17",
          schedule: {
            effective_due_date: "2026-12-17",
            schedule_source: "explicit",
            is_overdue: true,
            is_due_today: false,
            days_overdue: 3,
          },
        }),
        TODAY,
      ),
    ).toEqual({
      label: "Overdue · 3d",
      variant: "overdue",
      title: "Due Dec 17",
    });

    // Due today
    expect(
      resolveScheduleChip(
        makeTask({
          due_date: "2026-12-20",
          schedule: {
            effective_due_date: "2026-12-20",
            schedule_source: "explicit",
            is_overdue: false,
            is_due_today: true,
          },
        }),
        TODAY,
      ),
    ).toEqual({
      label: "Due today",
      variant: "today",
      title: "Due Dec 20",
    });

    // Explicit range crossing year boundary
    expect(
      resolveScheduleChip(makeTask({ start_date: "2026-12-12", due_date: "2027-01-09" }), TODAY),
    ).toEqual({
      label: "Dec 12 → Jan 09, 2027",
      variant: "explicit",
      title: "2026-12-12 to 2027-01-09",
    });

    // Due only
    expect(resolveScheduleChip(makeTask({ due_date: "2026-12-22" }), TODAY)).toEqual({
      label: "Due Dec 22",
      variant: "explicit",
      title: "Due 2026-12-22",
    });

    // Derived epic rollup
    expect(
      resolveScheduleChip(
        makeTask({
          kind: "epic",
          schedule: {
            effective_start_date: "2026-12-14",
            effective_due_date: "2027-01-05",
            schedule_source: "derived",
            is_overdue: false,
            is_due_today: false,
          },
        }),
        TODAY,
        { isContainer: true },
      ),
    ).toEqual({
      label: "Dec 14 → Jan 05, 2027",
      variant: "derived",
      title: "Derived from child tasks",
    });

    // Unscheduled
    expect(resolveScheduleChip(makeTask(), TODAY)).toEqual({
      label: "+ Date",
      variant: "empty",
      title: "Set start and due date",
    });
  });

  it("evaluates shared project filters, active counts, descriptions, and options", () => {
    const readyTask = makeTask({
      id: "tasks/t-1",
      title: "Schema drift tuning",
      assignee: "agent:probierz",
      priority: 2,
      tags: ["ingestion"],
      start_date: "2026-12-21",
      due_date: "2026-12-28",
    });
    const overdueBlocked = makeTask({
      id: "tasks/t-2",
      title: "Approve OAuth scopes",
      state: "blocked",
      ready: false,
      assignee: "human:patryk",
      priority: 0,
      tags: ["security"],
      due_date: "2026-12-17",
    });
    const claimedTask = makeTask({
      id: "tasks/t-3",
      title: "Backfill worker",
      state: "claimed",
      lease_owner: "agent:kowal",
      assignee: "agent:kowal",
      priority: 1,
      tags: ["infra"],
    });

    expect(extractProjectFilterOptions([readyTask, overdueBlocked, claimedTask])).toEqual({
      owners: ["agent:kowal", "agent:probierz", "human:patryk"],
      tags: ["infra", "ingestion", "security"],
    });

    expect(deriveTaskUiStatus(readyTask, false)).toBe("ready");
    expect(deriveTaskUiStatus(overdueBlocked, true)).toBe("blocked_human");
    expect(deriveTaskUiStatus(claimedTask, false)).toBe("in_progress");

    const f1 = { ...EMPTY_PROJECT_FILTERS, overdue: true, owner: "human:" };
    expect(hasActiveProjectFilters(f1)).toBe(true);
    expect(countActiveProjectFilters(f1)).toBe(2);
    expect(describeActiveFilters(f1)).toEqual(["Owner: Humans only", "Overdue only"]);
    expect(toRoadmapApiParams(f1)).toEqual({ assignee: "human:", overdue: true });

    const fNeedsHuman = { ...EMPTY_PROJECT_FILTERS, status: "blocked_human" as const };
    expect(describeActiveFilters(fNeedsHuman)).toEqual(["Status: Needs human"]);
    expect(toRoadmapApiParams(fNeedsHuman)).toEqual({ status: "blocked_human" });

    expect(
      matchesProjectTaskFilter(overdueBlocked, f1, { today: TODAY, blockedOnHuman: true }),
    ).toBe(true);
    expect(matchesProjectTaskFilter(readyTask, f1, { today: TODAY, blockedOnHuman: false })).toBe(
      false,
    );

    const fSearch = {
      ...EMPTY_PROJECT_FILTERS,
      q: "OAUTH",
      tag: "security",
      priority: "0" as const,
    };
    expect(
      matchesProjectTaskFilter(overdueBlocked, fSearch, { today: TODAY, blockedOnHuman: true }),
    ).toBe(true);
    expect(
      matchesProjectTaskFilter(claimedTask, fSearch, { today: TODAY, blockedOnHuman: false }),
    ).toBe(false);
  });

  it("computes Roadmap timeline windows, ticks, and bar/milestone geometry for weeks, months, and quarters", () => {
    const weeksWin = computeRoadmapWindow("2026-12-08", "2027-01-15", TODAY, "weeks");
    expect(weeksWin.ticks.length).toBeGreaterThanOrEqual(6);
    expect(weeksWin.ticks[0]?.sub).toMatch(/^W\d{2}$/);
    expect(weeksWin.todayInWindow).toBe(true);
    expect(weeksWin.todayPct).toBeGreaterThan(0);
    expect(weeksWin.todayPct).toBeLessThan(100);

    const monthsWin = computeRoadmapWindow("2026-12-08", "2027-01-15", TODAY, "months");
    expect(monthsWin.ticks.map((t) => t.label)).toEqual(["Dec 2026", "Jan 2027"]);
    const sumWidth = monthsWin.ticks.reduce((s, t) => s + t.widthPct, 0);
    expect(Math.round(sumWidth)).toBe(100);

    const quartersWin = computeRoadmapWindow("2026-12-08", "2027-01-15", TODAY, "quarters");
    expect(quartersWin.ticks.length).toBeGreaterThanOrEqual(4);
    expect(quartersWin.ticks[0]?.label).toBe("Q4 2026");

    // Fallback window when all tasks are unscheduled
    const emptyWin = computeRoadmapWindow(null, null, TODAY, "weeks");
    expect(emptyWin.todayInWindow).toBe(true);
    expect(emptyWin.totalDays).toBeGreaterThanOrEqual(42);

    // Bar & milestone positioning
    const bar = computeBarGeometry(
      "2026-12-10",
      "2026-12-20",
      monthsWin.startDate,
      monthsWin.totalDays,
    );
    expect(bar.leftPct).toBeGreaterThan(10);
    expect(bar.widthPct).toBeGreaterThan(10);
    expect(bar.leftPct + bar.widthPct).toBeLessThanOrEqual(100);

    const milestonePos = dateToTimelinePercent(
      "2026-12-20",
      monthsWin.startDate,
      monthsWin.totalDays,
    );
    expect(milestonePos).toBeCloseTo(monthsWin.todayPct, 4);

    // Keyboard shortcut guard
    expect(isEditableEventTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
  });

  it("enforces strict CSS visual invariants for Issue #150 (zero box-shadow, zero gradients, 44px mobile targets)", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const marker = ".project-filter-bar {";
    const startIdx = css.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const planningCss = css.slice(startIdx).replace(/\/\*[\s\S]*?\*\//g, "");

    expect(planningCss).not.toMatch(/box-shadow/i);
    expect(planningCss).not.toMatch(/gradient\s*\(/i);
    expect(planningCss).not.toContain("--text-faint");
    expect(planningCss).toContain("@media (max-width: 860px)");
    expect(planningCss).toContain("@media (max-width: 640px)");
    expect(planningCss).toContain("min-height: 44px");
    expect(planningCss).toContain(".roadmap-mobile-list");
  });

  it("wires ApiClient roadmap, filtered task list, and schedule update calls accurately", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as typeof fetch;
    try {
      const api = createApiClient({ actor: "human:patryk", baseUrl: "http://localhost:4747" });
      await api.getProjectRoadmap("projects/om-data-plane", {
        status: "blocked_human",
        overdue: true,
        q: "oauth",
      });
      await api.createTask({
        title: "Milestone",
        body: "Deliverable",
        project: "projects/om-data-plane",
        start_date: "2026-12-10",
        due_date: "2026-12-20",
      });
      await api.updateTask("tasks/t-dp101", {
        start_date: null,
        due_date: "2026-12-28",
        priority: 0,
        tags_add: ["urgent"],
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(calls).toEqual([
      {
        url: "http://localhost:4747/api/v1/projects/projects/om-data-plane/roadmap?status=blocked_human&q=oauth&overdue=true",
        method: "GET",
      },
      {
        url: "http://localhost:4747/api/v1/tasks",
        method: "POST",
        body: JSON.stringify({
          title: "Milestone",
          body: "Deliverable",
          project: "projects/om-data-plane",
          start_date: "2026-12-10",
          due_date: "2026-12-20",
        }),
      },
      {
        url: "http://localhost:4747/api/v1/tasks/tasks/t-dp101",
        method: "PATCH",
        body: JSON.stringify({
          start_date: null,
          due_date: "2026-12-28",
          priority: 0,
          tags_add: ["urgent"],
        }),
      },
    ]);
  });
});
