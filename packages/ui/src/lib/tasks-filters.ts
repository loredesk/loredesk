import { NO_PROJECT_FILTER } from "./my-tasks-project-filter.js";
import type { ProjectSummary, TaskListItem, TaskStateName } from "./types.js";

export type TaskTab = "needs_you" | "waiting_on_agents" | "created_by_me" | "done" | "all";

export const UNASSIGNED_FILTER = "__none__";
export const MAX_TASK_SEARCH_LENGTH = 200;

const VALID_TABS: ReadonlySet<string> = new Set<TaskTab>([
  "needs_you",
  "waiting_on_agents",
  "created_by_me",
  "done",
  "all",
]);

const VALID_READONLY_TABS: ReadonlySet<string> = new Set<TaskTab>(["done", "all"]);

const VALID_STATES: ReadonlySet<string> = new Set<TaskStateName>([
  "open",
  "claimed",
  "blocked",
  "done",
  "cancelled",
]);

export interface TasksFilterState {
  q: string;
  project: string | null;
  state: TaskStateName | null;
  assignee: string | null;
  priority: number | null;
  tab: TaskTab | null;
}

export interface StatusFilterOption {
  value: "" | TaskStateName;
  label: string;
}

export function getStatusOptionsForTab(tab: TaskTab): StatusFilterOption[] {
  if (tab === "done") {
    return [
      { value: "", label: "Done or cancelled" },
      { value: "done", label: "Done" },
      { value: "cancelled", label: "Cancelled" },
    ];
  }
  if (tab === "needs_you" || tab === "waiting_on_agents") {
    return [
      { value: "", label: "Any active" },
      { value: "open", label: "Open" },
      { value: "claimed", label: "Claimed" },
      { value: "blocked", label: "Blocked" },
    ];
  }
  return [
    { value: "", label: "Any status" },
    { value: "open", label: "Open" },
    { value: "claimed", label: "Claimed" },
    { value: "blocked", label: "Blocked" },
    { value: "done", label: "Done" },
    { value: "cancelled", label: "Cancelled" },
  ];
}

export function isStatusValidForTab(tab: TaskTab, state: TaskStateName | null): boolean {
  if (state === null) return true;
  return getStatusOptionsForTab(tab).some((opt) => opt.value === state);
}

function extractQueryString(searchOrHref: string): string {
  const withoutHash = searchOrHref.split("#")[0] ?? "";
  const qIndex = withoutHash.indexOf("?");
  if (qIndex >= 0) return withoutHash.slice(qIndex + 1);
  if (withoutHash.startsWith("/") || withoutHash.includes("://")) return "";
  return withoutHash;
}

export function parseTasksFilterState(
  search: string,
  options: { readOnly?: boolean } = {},
): TasksFilterState {
  const params = new URLSearchParams(extractQueryString(search));
  const rawQ = params.get("q")?.trim() ?? "";
  const q = rawQ.slice(0, MAX_TASK_SEARCH_LENGTH);

  const rawProject = params.get("project")?.trim() ?? "";
  const project = rawProject === "" ? null : rawProject;

  const rawState = params.get("state")?.trim() ?? "";
  const state: TaskStateName | null = VALID_STATES.has(rawState)
    ? (rawState as TaskStateName)
    : null;

  const rawAssignee = params.get("assignee")?.trim() ?? "";
  const assignee = rawAssignee === "" ? null : rawAssignee;

  const rawPriority = params.get("priority")?.trim() ?? "";
  let priority: number | null = null;
  if (/^[0-3]$/.test(rawPriority)) {
    priority = Number.parseInt(rawPriority, 10);
  }

  const rawTab = params.get("tab")?.trim() ?? "";
  const allowedTabs = options.readOnly ? VALID_READONLY_TABS : VALID_TABS;
  const tab: TaskTab | null = allowedTabs.has(rawTab) ? (rawTab as TaskTab) : null;

  return {
    q,
    project,
    state: tab !== null && !isStatusValidForTab(tab, state) ? null : state,
    assignee,
    priority,
    tab,
  };
}

export function serializeTasksFilterSearch(
  currentSearch: string,
  filters: TasksFilterState,
  options: { selected?: string | null } = {},
): string {
  const currentParams = new URLSearchParams(extractQueryString(currentSearch));
  const nextParams = new URLSearchParams();

  // Preserve selected task id unless explicitly overridden
  const selected =
    options.selected !== undefined
      ? (options.selected?.trim() ?? "")
      : (currentParams.get("selected") ?? currentParams.get("task") ?? "").trim();
  if (selected !== "") {
    nextParams.set("selected", selected);
  }

  const q = filters.q.trim().slice(0, MAX_TASK_SEARCH_LENGTH);
  if (q !== "") nextParams.set("q", q);
  if (filters.project !== null && filters.project.trim() !== "") {
    nextParams.set("project", filters.project.trim());
  }
  if (filters.state !== null && VALID_STATES.has(filters.state)) {
    nextParams.set("state", filters.state);
  }
  if (filters.assignee !== null && filters.assignee.trim() !== "") {
    nextParams.set("assignee", filters.assignee.trim());
  }
  if (filters.priority !== null && filters.priority >= 0 && filters.priority <= 3) {
    nextParams.set("priority", String(filters.priority));
  }
  if (filters.tab !== null && VALID_TABS.has(filters.tab)) {
    nextParams.set("tab", filters.tab);
  }

  const qs = nextParams.toString();
  return qs ? `?${qs}` : "";
}

export function normalizeTaskIdQuery(q: string): string {
  const needle = q.trim().toLowerCase();
  return needle.startsWith("tasks/") ? needle.slice(6) : needle;
}

export function findExactTaskIdMatch(
  tasks: readonly TaskListItem[],
  q: string,
): TaskListItem | undefined {
  const idNeedle = normalizeTaskIdQuery(q);
  if (idNeedle === "") return undefined;
  return tasks.find((task) => {
    const shortId = (task.id.startsWith("tasks/") ? task.id.slice(6) : task.id).toLowerCase();
    return shortId === idNeedle;
  });
}

export function countActiveFacetFilters(
  filters: Pick<TasksFilterState, "project" | "state" | "assignee" | "priority">,
  tab: TaskTab,
): number {
  let count = 0;
  if (filters.project !== null) count += 1;
  if (filters.state !== null) count += 1;
  if (tab !== "needs_you" && filters.assignee !== null) count += 1;
  if (filters.priority !== null) count += 1;
  return count;
}

export function hasAnyActiveTaskFilter(
  filters: Pick<TasksFilterState, "q" | "project" | "state" | "assignee" | "priority">,
  tab: TaskTab,
): boolean {
  return filters.q.trim() !== "" || countActiveFacetFilters(filters, tab) > 0;
}

export function isProjectOnlyFilter(
  filters: Pick<TasksFilterState, "q" | "project" | "state" | "assignee" | "priority">,
  tab: TaskTab,
): boolean {
  return (
    filters.project !== null &&
    filters.q.trim() === "" &&
    filters.state === null &&
    (tab === "needs_you" || filters.assignee === null) &&
    filters.priority === null
  );
}

export function doesTaskMatchActiveFilters(
  task: Pick<
    TaskListItem,
    "id" | "title" | "body" | "project" | "state" | "assignee" | "priority" | "tags"
  >,
  filters: Pick<TasksFilterState, "q" | "project" | "state" | "assignee" | "priority">,
  tab: TaskTab,
): boolean {
  if (filters.project !== null) {
    const project = task.project?.trim() || null;
    if (filters.project === NO_PROJECT_FILTER) {
      if (project !== null) return false;
    } else if (project !== filters.project) {
      return false;
    }
  }

  if (filters.state !== null && task.state !== filters.state) {
    return false;
  }

  if (tab !== "needs_you" && filters.assignee !== null) {
    const assignee = task.assignee?.trim() || null;
    if (filters.assignee === UNASSIGNED_FILTER) {
      if (assignee !== null) return false;
    } else if (filters.assignee === "human:" || filters.assignee === "agent:") {
      if (!assignee?.startsWith(filters.assignee)) return false;
    } else if (assignee !== filters.assignee) {
      return false;
    }
  }

  if (filters.priority !== null && task.priority !== filters.priority) {
    return false;
  }

  const needle = filters.q.trim().toLowerCase();
  if (needle !== "") {
    const idNeedle = needle.startsWith("tasks/") ? needle.slice(6) : needle;
    const shortId = (task.id.startsWith("tasks/") ? task.id.slice(6) : task.id).toLowerCase();
    const idMatch = idNeedle !== "" && shortId.includes(idNeedle);
    const titleMatch = (task.title ?? "").toLowerCase().includes(needle);
    const bodyMatch = (task.body ?? "").toLowerCase().includes(needle);
    const assigneeMatch = (task.assignee ?? "").toLowerCase().includes(needle);
    const tagMatch = (task.tags ?? []).some((tag) => tag.toLowerCase().includes(needle));
    if (!idMatch && !titleMatch && !bodyMatch && !assigneeMatch && !tagMatch) {
      return false;
    }
  }

  return true;
}

export function buildSortedProjectOptions(
  projects: readonly ProjectSummary[],
  activeProject: string | null,
): Array<{ value: string; label: string }> {
  const byId = new Map<string, string>();
  for (const p of projects) {
    const slug = p.id.replace(/^projects\//, "");
    const label = p.title?.trim() || slug || p.id;
    byId.set(p.id, label);
  }
  if (activeProject !== null && activeProject !== NO_PROJECT_FILTER && !byId.has(activeProject)) {
    const slug = activeProject.replace(/^projects\//, "");
    byId.set(activeProject, slug || activeProject);
  }
  const options = [...byId.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => {
      const cmp = a.label.localeCompare(b.label);
      return cmp !== 0 ? cmp : a.value.localeCompare(b.value);
    });
  options.push({ value: NO_PROJECT_FILTER, label: "(No project)" });
  return options;
}
