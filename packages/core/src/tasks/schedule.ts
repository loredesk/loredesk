import { LoredeskError } from "../errors.js";
import { parseActorId } from "../ids.js";
import { isFinished } from "./state.js";
import { formatTaskTime, isValidCalendarDate, makeUtcMs, parseTaskTime } from "./time.js";
import { utcMsToFloatingMs } from "./timezone.js";
import type { TaskStateName } from "./types.js";

/** ISO 8601 calendar date in `YYYY-MM-DD` form. */
export type IsoCalendarDate = string;

export type ScheduleSource = "explicit" | "derived" | "none";

export interface ScheduleDatePair {
  start_date?: IsoCalendarDate | undefined;
  due_date?: IsoCalendarDate | undefined;
}

export interface TaskDerivedSchedule {
  effective_start_date?: IsoCalendarDate;
  effective_due_date?: IsoCalendarDate;
  schedule_source: ScheduleSource;
  is_overdue: boolean;
  is_due_today: boolean;
  days_overdue?: number;
}

export const TASK_STATUS_FILTERS = [
  "ready",
  "in_progress",
  "blocked_human",
  "waiting",
  "done",
  "open",
  "claimed",
  "blocked",
  "cancelled",
] as const;

export type TaskStatusFilter = (typeof TASK_STATUS_FILTERS)[number];

export const TASK_TABS = [
  "needs_you",
  "waiting_on_agents",
  "created_by_me",
  "done",
  "all",
] as const;

export type TaskTab = (typeof TASK_TABS)[number];

export interface TaskTabCounts {
  needs_you: number;
  waiting_on_agents: number;
  created_by_me: number;
  done: number;
  all: number;
}

export function emptyTaskTabCounts(): TaskTabCounts {
  return {
    needs_you: 0,
    waiting_on_agents: 0,
    created_by_me: 0,
    done: 0,
    all: 0,
  };
}

export function isTaskTab(value: unknown): value is TaskTab {
  return typeof value === "string" && (TASK_TABS as readonly string[]).includes(value);
}

/**
 * Validates `tab`, `tab_actor`, and `include_tab_counts` for `task_list`.
 * Falls back to `fallbackActor` (authenticated REST/MCP caller) when `tab_actor` is omitted.
 */
export function resolveTaskTabOptions(
  query: {
    tab?: TaskTab | undefined;
    tab_actor?: string | undefined;
    include_tab_counts?: boolean | undefined;
  },
  fallbackActor?: string,
): {
  tab: TaskTab | undefined;
  tabActor: string | undefined;
  includeTabCounts: boolean;
} {
  if (query.tab !== undefined && !isTaskTab(query.tab)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid tab '${String(query.tab)}' (expected one of: ${TASK_TABS.join(", ")})`,
      { field: "tab", tab: query.tab, allowed: [...TASK_TABS] },
    );
  }
  const tab = query.tab;
  const includeTabCounts = query.include_tab_counts === true;
  const rawActor = query.tab_actor !== undefined ? query.tab_actor : fallbackActor;
  if (query.tab_actor !== undefined) {
    parseActorId(query.tab_actor);
  } else if (rawActor !== undefined && (tab !== undefined || includeTabCounts)) {
    parseActorId(rawActor);
  }
  const tabNeedsActor =
    tab === "needs_you" || tab === "waiting_on_agents" || tab === "created_by_me";
  if ((tabNeedsActor || includeTabCounts) && rawActor === undefined) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "tab_actor is required when using actor-relative tab filters or include_tab_counts without an authenticated caller",
      { field: "tab_actor", ...(tab !== undefined ? { tab } : {}) },
    );
  }
  return {
    tab,
    tabActor: rawActor,
    includeTabCounts,
  };
}

/** Evaluates server-side My tasks tab membership for a single task. */
export function matchesTaskTab(
  task: {
    state: TaskStateName;
    assignee?: string | undefined;
    created_by: string;
  },
  tab: TaskTab,
  tabActor?: string,
): boolean {
  switch (tab) {
    case "needs_you":
      return tabActor !== undefined && task.assignee === tabActor && !isFinished(task.state);
    case "waiting_on_agents":
      return (
        tabActor !== undefined &&
        task.created_by === tabActor &&
        (task.assignee?.startsWith("agent:") ?? false) &&
        !isFinished(task.state)
      );
    case "created_by_me":
      return tabActor !== undefined && task.created_by === tabActor;
    case "done":
      return isFinished(task.state);
    case "all":
      return true;
  }
}

/** Maximum character length accepted for `task_list` query string `q`. */
export const MAX_TASK_QUERY_LENGTH = 200;

/** Sentinel filter value matching tasks without a project (`project`) or without an assignee (`assignee`). */
export const TASK_FILTER_NONE = "__none__";

const ISO_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})T/;
const DAY_MS = 86_400_000;

function parseDateParts(value: string): [number, number, number] | undefined {
  const match = ISO_CALENDAR_DATE_RE.exec(value);
  if (!match) return undefined;
  const year = Number.parseInt(match[1] ?? "", 10);
  const month = Number.parseInt(match[2] ?? "", 10);
  const day = Number.parseInt(match[3] ?? "", 10);
  if (!isValidCalendarDate(year, month, day)) return undefined;
  return [year, month, day];
}

/** True iff `value` strictly matches `YYYY-MM-DD` and represents a real Gregorian calendar date. */
export function isIsoCalendarDate(value: string): boolean {
  if (typeof value !== "string") return false;
  return parseDateParts(value) !== undefined;
}

/** Validates an ISO calendar date (`YYYY-MM-DD`) or throws `INVALID_SCHEDULE`. */
export function parseIsoCalendarDate(value: string, field: string): IsoCalendarDate {
  if (!isIsoCalendarDate(value)) {
    throw new LoredeskError(
      "INVALID_SCHEDULE",
      `Invalid ${field} value: '${value}' (expected ISO calendar date YYYY-MM-DD)`,
      { field, value },
    );
  }
  return value;
}

/**
 * Extracts `YYYY-MM-DD` from a valid ISO date-only string or ISO 8601 timestamp.
 * Returns `undefined` for missing, unparsable, or invalid calendar date strings.
 */
export function extractCalendarDate(value: string | undefined): IsoCalendarDate | undefined {
  if (value === undefined) return undefined;
  if (isIsoCalendarDate(value)) return value;
  if (parseTaskTime(value) === undefined) return undefined;
  const prefixMatch = ISO_TIMESTAMP_DATE_PREFIX_RE.exec(value);
  if (!prefixMatch?.[1]) return undefined;
  return isIsoCalendarDate(prefixMatch[1]) ? prefixMatch[1] : undefined;
}

/** Validates that `startDate <= dueDate` when both are defined; throws `INVALID_SCHEDULE` otherwise. */
export function validateScheduleRange(
  startDate?: IsoCalendarDate,
  dueDate?: IsoCalendarDate,
): void {
  if (startDate !== undefined && dueDate !== undefined && startDate > dueDate) {
    throw new LoredeskError("INVALID_SCHEDULE", "start_date must be on or before due_date", {
      start_date: startDate,
      due_date: dueDate,
    });
  }
}

/**
 * Returns today's calendar date (`YYYY-MM-DD`) for `nowIso` in `timeZone`, falling back to UTC.
 */
export function todayCalendarDate(nowIso: string, timeZone?: string): IsoCalendarDate {
  const ms = Date.parse(nowIso);
  if (!Number.isFinite(ms)) {
    const extracted = extractCalendarDate(nowIso);
    return extracted ?? "1970-01-01";
  }
  if (timeZone !== undefined) {
    try {
      const floatingMs = utcMsToFloatingMs(ms, timeZone);
      const formatted = formatTaskTime(floatingMs, "date");
      if (formatted !== undefined) return formatted;
    } catch {
      // Fallback to UTC when timezone is invalid.
    }
  }
  return formatTaskTime(ms, "date") ?? "1970-01-01";
}

/** Exact integer calendar-day difference `later - earlier` using UTC midnight timestamps. */
export function diffCalendarDays(earlier: IsoCalendarDate, later: IsoCalendarDate): number {
  const a = parseDateParts(earlier);
  const b = parseDateParts(later);
  if (!a || !b) {
    throw new LoredeskError("INVALID_SCHEDULE", "Invalid ISO calendar date for day diff", {
      earlier,
      later,
    });
  }
  const msA = makeUtcMs(a[0], a[1], a[2]);
  const msB = makeUtcMs(b[0], b[1], b[2]);
  return Math.round((msB - msA) / DAY_MS);
}

/**
 * Computes derived schedule fields for a task.
 * - Explicit own dates always take precedence (`schedule_source: "explicit"`).
 * - Otherwise, if visible descendants carry dates, rolls up `min`..`max` (`schedule_source: "derived"`).
 * - Overdue / due-today flags evaluate the task's own `due_date` against `today` for non-finished tasks.
 */
export function computeDerivedSchedule(input: {
  start_date?: IsoCalendarDate;
  due_date?: IsoCalendarDate;
  state: TaskStateName;
  today: IsoCalendarDate;
  descendantDates?: readonly ScheduleDatePair[];
}): TaskDerivedSchedule {
  let scheduleSource: ScheduleSource = "none";
  let effectiveStart: IsoCalendarDate | undefined;
  let effectiveDue: IsoCalendarDate | undefined;

  if (input.start_date !== undefined || input.due_date !== undefined) {
    scheduleSource = "explicit";
    effectiveStart = input.start_date;
    effectiveDue = input.due_date;
  } else if (input.descendantDates !== undefined && input.descendantDates.length > 0) {
    let minDate: IsoCalendarDate | undefined;
    let maxDate: IsoCalendarDate | undefined;
    for (const pair of input.descendantDates) {
      if (pair.start_date !== undefined) {
        if (minDate === undefined || pair.start_date < minDate) minDate = pair.start_date;
        if (maxDate === undefined || pair.start_date > maxDate) maxDate = pair.start_date;
      }
      if (pair.due_date !== undefined) {
        if (minDate === undefined || pair.due_date < minDate) minDate = pair.due_date;
        if (maxDate === undefined || pair.due_date > maxDate) maxDate = pair.due_date;
      }
    }
    if (minDate !== undefined && maxDate !== undefined) {
      scheduleSource = "derived";
      effectiveStart = minDate;
      effectiveDue = maxDate;
    }
  }

  const active = !isFinished(input.state);
  const isOverdue = Boolean(active && input.due_date !== undefined && input.due_date < input.today);
  const isDueToday = Boolean(
    active && input.due_date !== undefined && input.due_date === input.today,
  );

  const out: TaskDerivedSchedule = {
    schedule_source: scheduleSource,
    is_overdue: isOverdue,
    is_due_today: isDueToday,
  };
  if (effectiveStart !== undefined) out.effective_start_date = effectiveStart;
  if (effectiveDue !== undefined) out.effective_due_date = effectiveDue;
  if (isOverdue && input.due_date !== undefined) {
    out.days_overdue = diffCalendarDays(input.due_date, input.today);
  }
  return out;
}

/**
 * Matches `ProjectDetailPage`'s `isTaskBlockedOnHuman` semantics:
 * - An open task assigned to `human:*` is waiting on a human.
 * - A non-finished task with an active visible blocker assigned to `human:*` is blocked on a human.
 * - A `blocked` task with no visible active blocker recorded is treated as blocked on a human.
 * - Finished (`done` / `cancelled`) tasks are never blocked on a human.
 */
export function isTaskBlockedOnHuman(
  task: { state: TaskStateName; assignee?: string },
  activeBlockers: readonly { assignee?: string }[] = [],
): boolean {
  if (isFinished(task.state)) return false;
  if (task.state === "open" && task.assignee?.startsWith("human:")) return true;
  if (activeBlockers.some((b) => b.assignee?.startsWith("human:"))) return true;
  return task.state === "blocked" && activeBlockers.length === 0;
}

export interface TaskFilterCriteria {
  status?: TaskStatusFilter | undefined;
  assignee?: string | undefined;
  priority?: number | undefined;
  tag?: string | undefined;
  q?: string | undefined;
  overdue?: boolean | undefined;
  has_due_date?: boolean | undefined;
  due_before?: IsoCalendarDate | undefined;
  due_after?: IsoCalendarDate | undefined;
}

export interface FilterableTask {
  id: string;
  title?: string;
  body?: string;
  state: TaskStateName;
  ready: boolean;
  assignee?: string;
  priority: number;
  tags: readonly string[];
  due_date?: IsoCalendarDate;
  schedule: TaskDerivedSchedule;
  blocked_on_human: boolean;
}

export interface NormalizedTaskQuery {
  needle: string;
  idNeedle: string;
}

/** Validates optional `q` length (max 200 chars), throwing `INVALID_INPUT` if exceeded. */
export function validateTaskQuery(q: string | undefined): void {
  if (q !== undefined && q.length > MAX_TASK_QUERY_LENGTH) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Query 'q' must be at most ${MAX_TASK_QUERY_LENGTH} characters`,
      { field: "q", max_length: MAX_TASK_QUERY_LENGTH, length: q.length },
    );
  }
}

/** Normalizes a task search query `q` for case-insensitive ID-first matching. */
export function normalizeTaskQuery(q: string | undefined): NormalizedTaskQuery | undefined {
  if (q === undefined) return undefined;
  const needle = q.trim().toLowerCase();
  if (needle === "") return undefined;
  const idNeedle = needle.startsWith("tasks/") ? needle.slice(6) : needle;
  return { needle, idNeedle };
}

/**
 * Deterministic ID-first relevance rank for `task_list` query `q`:
 * - 0: exact ID (`shortId === idNeedle`)
 * - 1: ID prefix (`shortId.startsWith(idNeedle)`)
 * - 2: ID substring (`shortId.includes(idNeedle)`)
 * - 3: title contains `needle`
 * - 4: assignee or tag contains `needle`
 * - 5: body contains `needle`
 * - 6: no match
 */
export function computeTaskQueryRank(
  task: Pick<FilterableTask, "id" | "title" | "body" | "assignee" | "tags">,
  q: string,
): number {
  const normalized = normalizeTaskQuery(q);
  if (normalized === undefined) return 6;
  const { needle, idNeedle } = normalized;
  const shortId = (task.id.startsWith("tasks/") ? task.id.slice(6) : task.id).toLowerCase();

  if (idNeedle !== "") {
    if (shortId === idNeedle) return 0;
    if (shortId.startsWith(idNeedle)) return 1;
    if (shortId.includes(idNeedle)) return 2;
  }
  if ((task.title ?? "").toLowerCase().includes(needle)) return 3;
  if (
    (task.assignee ?? "").toLowerCase().includes(needle) ||
    task.tags.some((tag) => tag.toLowerCase().includes(needle))
  ) {
    return 4;
  }
  if ((task.body ?? "").toLowerCase().includes(needle)) return 5;
  return 6;
}

/** Validates optional date filter fields (`due_before`, `due_after`) up front. */
export function validateTaskFilterDates(filters: {
  due_before?: string | undefined;
  due_after?: string | undefined;
}): void {
  if (filters.due_before !== undefined) {
    parseIsoCalendarDate(filters.due_before, "due_before");
  }
  if (filters.due_after !== undefined) {
    parseIsoCalendarDate(filters.due_after, "due_after");
  }
}

/** Evaluates all planning filters on a visible task (after redaction). */
export function matchesTaskFilter(task: FilterableTask, filters: TaskFilterCriteria): boolean {
  if (filters.status !== undefined) {
    switch (filters.status) {
      case "ready":
        if (!(task.state === "open" && task.ready && !task.blocked_on_human)) return false;
        break;
      case "in_progress":
        if (task.state !== "claimed") return false;
        break;
      case "blocked_human":
        if (!task.blocked_on_human) return false;
        break;
      case "waiting":
        if (!(task.state === "open" && !task.ready && !task.blocked_on_human)) return false;
        break;
      case "done":
      case "open":
      case "claimed":
      case "blocked":
      case "cancelled":
        if (task.state !== filters.status) return false;
        break;
    }
  }

  if (filters.assignee !== undefined) {
    if (filters.assignee === TASK_FILTER_NONE) {
      if (task.assignee !== undefined && task.assignee.trim() !== "") return false;
    } else if (filters.assignee === "human:" || filters.assignee === "agent:") {
      if (!task.assignee?.startsWith(filters.assignee)) return false;
    } else if (task.assignee !== filters.assignee) {
      return false;
    }
  }

  if (filters.priority !== undefined && task.priority !== filters.priority) {
    return false;
  }

  if (filters.tag !== undefined && !task.tags.includes(filters.tag)) {
    return false;
  }

  if (filters.q !== undefined) {
    const normalized = normalizeTaskQuery(filters.q);
    if (normalized !== undefined && computeTaskQueryRank(task, filters.q) >= 6) {
      return false;
    }
  }

  if (filters.overdue !== undefined && task.schedule.is_overdue !== filters.overdue) {
    return false;
  }

  if (filters.has_due_date !== undefined) {
    const hasDue = task.due_date !== undefined;
    if (hasDue !== filters.has_due_date) return false;
  }

  if (filters.due_before !== undefined) {
    if (task.due_date === undefined || task.due_date > filters.due_before) return false;
  }

  if (filters.due_after !== undefined) {
    if (task.due_date === undefined || task.due_date < filters.due_after) return false;
  }

  return true;
}

/** Collects all descendant schedule date pairs for `taskId` from a visible-only children map. */
export function collectDescendantScheduleDates<T extends { id: string } & ScheduleDatePair>(
  taskId: string,
  childrenByParent: ReadonlyMap<string, readonly T[]>,
): ScheduleDatePair[] {
  const out: ScheduleDatePair[] = [];
  const visited = new Set<string>([taskId]);
  const walk = (parentId: string): void => {
    const children = childrenByParent.get(parentId);
    if (!children) return;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (child.start_date !== undefined || child.due_date !== undefined) {
        const pair: ScheduleDatePair = {};
        if (child.start_date !== undefined) pair.start_date = child.start_date;
        if (child.due_date !== undefined) pair.due_date = child.due_date;
        out.push(pair);
      }
      walk(child.id);
    }
  };
  walk(taskId);
  return out;
}

export interface RoadmapItem {
  id: string;
  title: string;
  kind: string;
  state: TaskStateName;
  ready: boolean;
  assignee?: string;
  lease_owner?: string;
  lease_until?: string;
  parent?: string;
  priority: number;
  sort_order: number | null;
  tags: string[];
  blocked_on_human: boolean;
  is_milestone: boolean;
  start_date?: IsoCalendarDate;
  due_date?: IsoCalendarDate;
  effective_start_date?: IsoCalendarDate;
  effective_due_date?: IsoCalendarDate;
  schedule_source: ScheduleSource;
  is_overdue: boolean;
  is_due_today: boolean;
  days_overdue?: number;
}

export interface ProjectRoadmapEpic {
  id: string;
  title: string;
  kind: string;
  state: TaskStateName;
  assignee?: string;
  priority: number;
  sort_order: number | null;
  tags: string[];
  percent_done: number;
  blocked_on_human_count: number;
  overdue_count: number;
  start_date?: IsoCalendarDate;
  due_date?: IsoCalendarDate;
  effective_start_date?: IsoCalendarDate;
  effective_due_date?: IsoCalendarDate;
  schedule_source: ScheduleSource;
  children: RoadmapItem[];
}

export interface ProjectRoadmapOutput {
  project_id: string;
  title: string;
  today: IsoCalendarDate;
  window: {
    start_date: IsoCalendarDate | null;
    end_date: IsoCalendarDate | null;
  };
  summary: {
    total_tasks: number;
    scheduled_count: number;
    unscheduled_count: number;
    overdue_count: number;
    due_today_count: number;
    blocked_on_human_count: number;
  };
  epics: ProjectRoadmapEpic[];
  unscheduled: RoadmapItem[];
}

export interface RoadmapTaskInput {
  id: string;
  title?: string;
  kind: string;
  state: TaskStateName;
  ready: boolean;
  assignee?: string;
  lease_owner?: string;
  lease_until?: string;
  parent?: string;
  priority: number;
  sort_order?: number | null;
  tags: string[];
  start_date?: IsoCalendarDate;
  due_date?: IsoCalendarDate;
  blocked_on_human: boolean;
}

function toRoadmapItem(task: RoadmapTaskInput, schedule: TaskDerivedSchedule): RoadmapItem {
  const item: RoadmapItem = {
    id: task.id,
    title: task.title ?? task.id,
    kind: task.kind,
    state: task.state,
    ready: task.ready,
    priority: task.priority,
    sort_order: task.sort_order ?? null,
    tags: [...task.tags],
    blocked_on_human: task.blocked_on_human,
    is_milestone: Boolean(task.due_date !== undefined && task.start_date === undefined),
    schedule_source: schedule.schedule_source,
    is_overdue: schedule.is_overdue,
    is_due_today: schedule.is_due_today,
  };
  if (task.assignee !== undefined) item.assignee = task.assignee;
  if (task.lease_owner !== undefined) item.lease_owner = task.lease_owner;
  if (task.lease_until !== undefined) item.lease_until = task.lease_until;
  if (task.parent !== undefined) item.parent = task.parent;
  if (task.start_date !== undefined) item.start_date = task.start_date;
  if (task.due_date !== undefined) item.due_date = task.due_date;
  if (schedule.effective_start_date !== undefined) {
    item.effective_start_date = schedule.effective_start_date;
  }
  if (schedule.effective_due_date !== undefined) {
    item.effective_due_date = schedule.effective_due_date;
  }
  if (schedule.days_overdue !== undefined) item.days_overdue = schedule.days_overdue;
  return item;
}

function countVisibleLeafProgress(
  nodeId: string,
  taskById: ReadonlyMap<string, RoadmapTaskInput>,
  childrenByParent: ReadonlyMap<string, readonly RoadmapTaskInput[]>,
  visited = new Set<string>(),
): { done: number; total: number } {
  if (visited.has(nodeId)) return { done: 0, total: 0 };
  visited.add(nodeId);
  const children = childrenByParent.get(nodeId);
  if (!children || children.length === 0) {
    const task = taskById.get(nodeId);
    if (!task || task.state === "cancelled") return { done: 0, total: 0 };
    return { done: task.state === "done" ? 1 : 0, total: 1 };
  }
  let done = 0;
  let total = 0;
  for (const child of children) {
    const sub = countVisibleLeafProgress(child.id, taskById, childrenByParent, visited);
    done += sub.done;
    total += sub.total;
  }
  return { done, total };
}

/**
 * Builds a `ProjectRoadmapOutput` purely from ACL/visibility-filtered project tasks.
 * Callers must pass only tasks visible to the requesting principal so hidden tasks never
 * affect derived ranges, progress, counts, or timeline window.
 */
export function buildProjectRoadmap(input: {
  projectId: string;
  projectTitle: string;
  today: IsoCalendarDate;
  tasks: readonly RoadmapTaskInput[];
  filters: TaskFilterCriteria;
}): ProjectRoadmapOutput {
  const { projectId, projectTitle, today, tasks, filters } = input;
  const taskById = new Map<string, RoadmapTaskInput>();
  for (const t of tasks) taskById.set(t.id, t);

  const childrenByParent = new Map<string, RoadmapTaskInput[]>();
  const roots: RoadmapTaskInput[] = [];
  for (const t of tasks) {
    if (t.parent !== undefined && taskById.has(t.parent)) {
      let list = childrenByParent.get(t.parent);
      if (!list) {
        list = [];
        childrenByParent.set(t.parent, list);
      }
      list.push(t);
    } else {
      roots.push(t);
    }
  }

  const scheduleById = new Map<string, TaskDerivedSchedule>();
  for (const t of tasks) {
    const descendantDates = collectDescendantScheduleDates(t.id, childrenByParent);
    const schedule = computeDerivedSchedule({
      ...(t.start_date !== undefined ? { start_date: t.start_date } : {}),
      ...(t.due_date !== undefined ? { due_date: t.due_date } : {}),
      state: t.state,
      today,
      descendantDates,
    });
    scheduleById.set(t.id, schedule);
  }

  const matchesById = new Map<string, boolean>();
  for (const t of tasks) {
    const schedule = scheduleById.get(t.id) as TaskDerivedSchedule;
    const filterable: FilterableTask = {
      id: t.id,
      state: t.state,
      ready: t.ready,
      priority: t.priority,
      tags: t.tags,
      schedule,
      blocked_on_human: t.blocked_on_human,
    };
    if (t.title !== undefined) filterable.title = t.title;
    if (t.assignee !== undefined) filterable.assignee = t.assignee;
    if (t.due_date !== undefined) filterable.due_date = t.due_date;
    matchesById.set(t.id, matchesTaskFilter(filterable, filters));
  }

  const matchedTasks = tasks.filter((t) => matchesById.get(t.id) === true);
  let scheduledCount = 0;
  let unscheduledCount = 0;
  let overdueCount = 0;
  let dueTodayCount = 0;
  let blockedOnHumanCount = 0;
  const unscheduled: RoadmapItem[] = [];

  for (const t of matchedTasks) {
    const schedule = scheduleById.get(t.id) as TaskDerivedSchedule;
    if (schedule.schedule_source !== "none") {
      scheduledCount += 1;
    } else {
      unscheduledCount += 1;
      unscheduled.push(toRoadmapItem(t, schedule));
    }
    if (schedule.is_overdue) overdueCount += 1;
    if (schedule.is_due_today) dueTodayCount += 1;
    if (t.blocked_on_human) blockedOnHumanCount += 1;
  }

  const epics: ProjectRoadmapEpic[] = [];
  let windowStart: IsoCalendarDate | null = null;
  let windowEnd: IsoCalendarDate | null = null;
  const considerDate = (date: IsoCalendarDate | undefined): void => {
    if (date === undefined) return;
    if (windowStart === null || date < windowStart) windowStart = date;
    if (windowEnd === null || date > windowEnd) windowEnd = date;
  };

  for (const root of roots) {
    const descendants: RoadmapTaskInput[] = [];
    const visited = new Set<string>([root.id]);
    const walk = (parentId: string): void => {
      const children = childrenByParent.get(parentId);
      if (!children) return;
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        descendants.push(child);
        walk(child.id);
      }
    };
    walk(root.id);

    const rootMatched = matchesById.get(root.id) === true;
    const matchedDescendants = descendants.filter((d) => matchesById.get(d.id) === true);
    if (!rootMatched && matchedDescendants.length === 0) continue;

    const rootSchedule = scheduleById.get(root.id) as TaskDerivedSchedule;
    const isEpicContainer =
      root.kind === "epic" || descendants.length > 0 || rootSchedule.schedule_source !== "none";
    if (!isEpicContainer) continue;

    const progress = countVisibleLeafProgress(root.id, taskById, childrenByParent);
    const percentDone =
      progress.total === 0
        ? root.state === "cancelled"
          ? 100
          : 0
        : Math.round((progress.done / progress.total) * 100);

    const subtree = [root, ...descendants];
    let epicBlocked = 0;
    let epicOverdue = 0;
    for (const member of subtree) {
      if (member.blocked_on_human) epicBlocked += 1;
      const memberSchedule = scheduleById.get(member.id) as TaskDerivedSchedule;
      if (memberSchedule.is_overdue) epicOverdue += 1;
    }

    const scheduledChildren = matchedDescendants
      .filter((d) => (scheduleById.get(d.id) as TaskDerivedSchedule).schedule_source !== "none")
      .map((d) => toRoadmapItem(d, scheduleById.get(d.id) as TaskDerivedSchedule));

    considerDate(rootSchedule.effective_start_date);
    considerDate(rootSchedule.effective_due_date);
    for (const child of scheduledChildren) {
      considerDate(child.effective_start_date);
      considerDate(child.effective_due_date);
    }

    const epicEntry: ProjectRoadmapEpic = {
      id: root.id,
      title: root.title ?? root.id,
      kind: root.kind,
      state: root.state,
      priority: root.priority,
      sort_order: root.sort_order ?? null,
      tags: [...root.tags],
      percent_done: percentDone,
      blocked_on_human_count: epicBlocked,
      overdue_count: epicOverdue,
      schedule_source: rootSchedule.schedule_source,
      children: scheduledChildren,
    };
    if (root.assignee !== undefined) epicEntry.assignee = root.assignee;
    if (root.start_date !== undefined) epicEntry.start_date = root.start_date;
    if (root.due_date !== undefined) epicEntry.due_date = root.due_date;
    if (rootSchedule.effective_start_date !== undefined) {
      epicEntry.effective_start_date = rootSchedule.effective_start_date;
    }
    if (rootSchedule.effective_due_date !== undefined) {
      epicEntry.effective_due_date = rootSchedule.effective_due_date;
    }
    epics.push(epicEntry);
  }

  return {
    project_id: projectId,
    title: projectTitle,
    today,
    window: {
      start_date: windowStart,
      end_date: windowEnd,
    },
    summary: {
      total_tasks: matchedTasks.length,
      scheduled_count: scheduledCount,
      unscheduled_count: unscheduledCount,
      overdue_count: overdueCount,
      due_today_count: dueTodayCount,
      blocked_on_human_count: blockedOnHumanCount,
    },
    epics,
    unscheduled,
  };
}
