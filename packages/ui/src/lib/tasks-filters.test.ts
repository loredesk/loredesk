import { describe, expect, it } from "vitest";
import { tasksHref } from "./router.js";
import {
  buildSortedProjectOptions,
  countActiveFacetFilters,
  doesTaskMatchActiveFilters,
  findExactTaskIdMatch,
  getStatusOptionsForTab,
  hasAnyActiveTaskFilter,
  isProjectOnlyFilter,
  isStatusValidForTab,
  parseTasksFilterState,
  serializeTasksFilterSearch,
  UNASSIGNED_FILTER,
} from "./tasks-filters.js";
import type { TaskListItem } from "./types.js";

function makeTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id: "tasks/t-eheyks",
    title: "Fix search bar",
    body: "Body mentioning 100% done_now",
    state: "open",
    kind: "task",
    created_by: "agent:bot",
    depends_on: [],
    priority: 2,
    sort_order: null,
    tags: ["ui"],
    ready: true,
    updated_at: "2026-12-25T10:00:00.000Z",
    ...overrides,
  };
}

describe("tasks-filters (Issue #216)", () => {
  it("parses and serializes URL query parameters while stripping unknown/default values", () => {
    const parsed = parseTasksFilterState(
      "?q=E02-S04&project=projects%2Facme&state=open&assignee=__none__&priority=1&tab=all",
    );
    expect(parsed).toEqual({
      q: "E02-S04",
      project: "projects/acme",
      state: "open",
      assignee: "__none__",
      priority: 1,
      tab: "all",
    });

    // Invalid state/priority/tab values are ignored
    const invalid = parseTasksFilterState("?state=bogus&priority=9&tab=unknown&q=%20%20");
    expect(invalid).toEqual({
      q: "",
      project: null,
      state: null,
      assignee: null,
      priority: null,
      tab: null,
    });

    // Incompatible state for done tab is dropped
    const incompatible = parseTasksFilterState("?tab=done&state=open");
    expect(incompatible.tab).toBe("done");
    expect(incompatible.state).toBeNull();

    // Serialization preserves selected and drops defaults
    const search = serializeTasksFilterSearch("?selected=tasks%2Ft-123&bogus=1", parsed);
    expect(search).toBe(
      "?selected=tasks%2Ft-123&q=E02-S04&project=projects%2Facme&state=open&assignee=__none__&priority=1&tab=all",
    );
    expect(
      serializeTasksFilterSearch(search, {
        q: "",
        project: null,
        state: null,
        assignee: null,
        priority: null,
        tab: null,
      }),
    ).toBe("?selected=tasks%2Ft-123");
  });

  it("enforces per-tab Status options and validation", () => {
    expect(getStatusOptionsForTab("all").map((o) => o.value)).toEqual([
      "",
      "open",
      "claimed",
      "blocked",
      "done",
      "cancelled",
    ]);
    expect(getStatusOptionsForTab("done").map((o) => o.value)).toEqual(["", "done", "cancelled"]);
    expect(getStatusOptionsForTab("needs_you").map((o) => o.value)).toEqual([
      "",
      "open",
      "claimed",
      "blocked",
    ]);
    expect(isStatusValidForTab("done", "open")).toBe(false);
    expect(isStatusValidForTab("done", "done")).toBe(true);
    expect(isStatusValidForTab("needs_you", "done")).toBe(false);
    expect(isStatusValidForTab("needs_you", "blocked")).toBe(true);
  });

  it("ignores assignee in needs_you when counting active facets and matching tasks", () => {
    const filters = {
      q: "",
      project: null,
      state: null,
      assignee: "agent:bot",
      priority: null,
    };
    expect(countActiveFacetFilters(filters, "needs_you")).toBe(0);
    expect(hasAnyActiveTaskFilter(filters, "needs_you")).toBe(false);
    expect(countActiveFacetFilters(filters, "all")).toBe(1);
    expect(hasAnyActiveTaskFilter(filters, "all")).toBe(true);

    const task = makeTask({ assignee: "human:patryk" });
    expect(doesTaskMatchActiveFilters(task, filters, "needs_you")).toBe(true);
    expect(doesTaskMatchActiveFilters(task, filters, "all")).toBe(false);
  });

  it("matches exact ID queries with/without tasks/ prefix and case-insensitively", () => {
    const list = [makeTask({ id: "tasks/t-other" }), makeTask({ id: "tasks/e02-s04" })];
    expect(findExactTaskIdMatch(list, "E02-S04")?.id).toBe("tasks/e02-s04");
    expect(findExactTaskIdMatch(list, "tasks/e02-s04")?.id).toBe("tasks/e02-s04");
    expect(findExactTaskIdMatch(list, "s04")).toBeUndefined();
  });

  it("distinguishes project-only filters and builds sorted project options without counts", () => {
    expect(
      isProjectOnlyFilter(
        { q: "", project: "projects/alpha", state: null, assignee: null, priority: null },
        "all",
      ),
    ).toBe(true);
    expect(
      isProjectOnlyFilter(
        { q: "foo", project: "projects/alpha", state: null, assignee: null, priority: null },
        "all",
      ),
    ).toBe(false);

    const opts = buildSortedProjectOptions(
      [
        {
          id: "projects/zeta",
          title: "Zeta",
          state: "active",
          kinds: ["task"],
          updated_at: "2026-12-25T10:00:00.000Z",
          task_counts: { open: 1, claimed: 0, blocked: 0, done: 0, cancelled: 0, total: 1 },
        },
        {
          id: "projects/alpha",
          title: "Alpha",
          state: "active",
          kinds: ["task"],
          updated_at: "2026-12-25T10:00:00.000Z",
          task_counts: { open: 2, claimed: 0, blocked: 0, done: 0, cancelled: 0, total: 2 },
        },
      ],
      null,
    );
    expect(opts).toEqual([
      { value: "projects/alpha", label: "Alpha" },
      { value: "projects/zeta", label: "Zeta" },
      { value: "__none__", label: "(No project)" },
    ]);
  });

  it("evaluates __none__ project/assignee and body/ID q filters in doesTaskMatchActiveFilters", () => {
    const unassignedNoProj = makeTask({ id: "tasks/e02-s04" });
    expect(
      doesTaskMatchActiveFilters(
        unassignedNoProj,
        {
          q: "E02-S04",
          project: "__none__",
          state: "open",
          assignee: UNASSIGNED_FILTER,
          priority: 2,
        },
        "all",
      ),
    ).toBe(true);
    expect(
      doesTaskMatchActiveFilters(
        makeTask({ id: "tasks/t-111111", body: "Contains 100% done_now" }),
        { q: "100% done_now", project: null, state: null, assignee: null, priority: null },
        "all",
      ),
    ).toBe(true);
  });

  it("tasksHref preserves all active filter params across navigation", () => {
    expect(
      tasksHref("tasks/e02-s04", {
        q: "e02",
        project: "__none__",
        state: "open",
        assignee: "agent:",
        priority: 0,
        tab: "all",
      }),
    ).toBe(
      "/tasks?selected=tasks%2Fe02-s04&q=e02&project=__none__&state=open&assignee=agent%3A&priority=0&tab=all",
    );
    expect(tasksHref(undefined, { q: "   ", project: null })).toBe("/tasks");
  });
});
