import type { ProjectRoadmapParams } from "./api.js";
import type { ScheduleSource, TaskListItem, TaskStateName } from "./types.js";

export type ProjectViewMode = "tree" | "roadmap";
export type RoadmapZoom = "weeks" | "months" | "quarters";
export type ProjectStatusFilter =
  "" | "ready" | "in_progress" | "blocked_human" | "waiting" | "done";

export interface ProjectFilterState {
  q: string;
  status: ProjectStatusFilter;
  owner: string;
  priority: "" | "0" | "1" | "2" | "3";
  tag: string;
  overdue: boolean;
  hasDue: boolean;
}

export const EMPTY_PROJECT_FILTERS: ProjectFilterState = {
  q: "",
  status: "",
  owner: "",
  priority: "",
  tag: "",
  overdue: false,
  hasDue: false,
};

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function projectCollapseStorageKey(projectId: string): string {
  return `loredesk:project-collapse:${projectId}`;
}

export function readCollapseMap(
  projectId: string,
  storage?: Pick<Storage, "getItem">,
): Record<string, boolean> {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!store) return {};
  try {
    const raw = store.getItem(projectCollapseStorageKey(projectId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeCollapseMap(
  projectId: string,
  map: Readonly<Record<string, boolean>>,
  storage?: Pick<Storage, "setItem">,
): void {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!store) return;
  try {
    store.setItem(projectCollapseStorageKey(projectId), JSON.stringify(map));
  } catch {
    // Ignore storage quota or restricted context errors
  }
}

export function areAllContainersCollapsed(
  containerIds: readonly string[],
  collapsed: Readonly<Record<string, boolean>>,
): boolean {
  if (containerIds.length === 0) return false;
  return containerIds.every((id) => Boolean(collapsed[id]));
}

export function setAllContainersCollapsed(
  containerIds: readonly string[],
  collapsedValue: boolean,
  prev: Readonly<Record<string, boolean>> = {},
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...prev };
  for (const id of containerIds) {
    next[id] = collapsedValue;
  }
  return next;
}

export function parseProjectView(search: string): ProjectViewMode {
  const params = new URLSearchParams(search);
  return params.get("view") === "roadmap" ? "roadmap" : "tree";
}

export function buildProjectViewUrl(
  pathname: string,
  search: string,
  view: ProjectViewMode,
): string {
  const params = new URLSearchParams(search);
  params.set("view", view);
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function parseIsoDateParts(iso: string): [number, number, number] | null {
  const m = ISO_DATE_RE.exec(iso);
  if (!m) return null;
  const y = Number.parseInt(m[1] ?? "", 10);
  const mo = Number.parseInt(m[2] ?? "", 10);
  const d = Number.parseInt(m[3] ?? "", 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return [y, mo, d];
}

export function parseIsoDateUtcMs(iso: string): number | null {
  const parts = parseIsoDateParts(iso);
  if (!parts) return null;
  return Date.UTC(parts[0], parts[1] - 1, parts[2]);
}

export function formatUtcMsAsIsoDate(ms: number): string {
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function todayIsoDate(now: Date = new Date()): string {
  const y = String(now.getUTCFullYear()).padStart(4, "0");
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function diffIsoDays(earlier: string, later: string): number {
  const a = parseIsoDateUtcMs(earlier);
  const b = parseIsoDateUtcMs(later);
  if (a === null || b === null) return 0;
  return Math.round((b - a) / DAY_MS);
}

export function addIsoDays(iso: string, days: number): string {
  const ms = parseIsoDateUtcMs(iso);
  if (ms === null) return iso;
  return formatUtcMsAsIsoDate(ms + days * DAY_MS);
}

/**
 * Formats an ISO calendar date (`YYYY-MM-DD`) as `MMM DD`, appending `, YYYY`
 * only when the year differs from `referenceYear`.
 */
export function formatScheduleShortDate(iso: string, referenceYear: number): string {
  const parts = parseIsoDateParts(iso);
  if (!parts) return iso;
  const [y, mo, d] = parts;
  const base = `${SHORT_MONTHS[mo - 1] ?? ""} ${String(d).padStart(2, "0")}`;
  return y !== referenceYear ? `${base}, ${y}` : base;
}

export function referenceYearOf(today: string): number {
  const parts = parseIsoDateParts(today);
  return parts ? parts[0] : new Date().getUTCFullYear();
}

export function validateScheduleRangeInput(startDate: string, dueDate: string): string | null {
  const s = startDate.trim();
  const d = dueDate.trim();
  if (s !== "" && parseIsoDateParts(s) === null) {
    return "Start date must be a valid YYYY-MM-DD date.";
  }
  if (d !== "" && parseIsoDateParts(d) === null) {
    return "Due date must be a valid YYYY-MM-DD date.";
  }
  if (s !== "" && d !== "" && s > d) {
    return "Start date must be on or before due date.";
  }
  return null;
}

export type ScheduleChipVariant = "overdue" | "today" | "explicit" | "derived" | "empty";

export interface ScheduleChipInfo {
  label: string;
  variant: ScheduleChipVariant;
  title: string;
}

export interface SchedulableDisplayItem {
  state: TaskStateName;
  start_date?: string | undefined;
  due_date?: string | undefined;
  due?: string | undefined;
  schedule?:
    | {
        effective_start_date?: string | undefined;
        effective_due_date?: string | undefined;
        schedule_source: ScheduleSource;
        is_overdue: boolean;
        is_due_today: boolean;
        days_overdue?: number | undefined;
      }
    | undefined;
}

export function extractTaskDueDate(
  item: Pick<SchedulableDisplayItem, "due_date" | "due">,
): string | undefined {
  if (item.due_date && parseIsoDateParts(item.due_date)) return item.due_date;
  if (item.due) {
    const prefix = item.due.slice(0, 10);
    if (parseIsoDateParts(prefix)) return prefix;
  }
  return undefined;
}

export function isItemOverdue(item: SchedulableDisplayItem, today: string): boolean {
  if (item.schedule !== undefined) return item.schedule.is_overdue;
  if (item.state === "done" || item.state === "cancelled") return false;
  const dueDate = extractTaskDueDate(item);
  return Boolean(dueDate && dueDate < today);
}

export function isItemDueToday(item: SchedulableDisplayItem, today: string): boolean {
  if (item.schedule !== undefined) return item.schedule.is_due_today;
  if (item.state === "done" || item.state === "cancelled") return false;
  const dueDate = extractTaskDueDate(item);
  return Boolean(dueDate && dueDate === today);
}

export function resolveScheduleChip(
  item: SchedulableDisplayItem,
  today: string,
  options: { isContainer?: boolean } = {},
): ScheduleChipInfo {
  const refYear = referenceYearOf(today);
  const startDate = item.start_date;
  const dueDate = extractTaskDueDate(item);
  const source: ScheduleSource =
    item.schedule?.schedule_source ?? (startDate || dueDate ? "explicit" : "none");

  const overdue = isItemOverdue(item, today);
  const dueToday = isItemDueToday(item, today);

  if (!options.isContainer) {
    if (overdue && dueDate) {
      const days = item.schedule?.days_overdue ?? Math.max(1, diffIsoDays(dueDate, today));
      return {
        label: `Overdue · ${days}d`,
        variant: "overdue",
        title: `Due ${formatScheduleShortDate(dueDate, refYear)}`,
      };
    }
    if (dueToday && dueDate) {
      return {
        label: "Due today",
        variant: "today",
        title: `Due ${formatScheduleShortDate(dueDate, refYear)}`,
      };
    }
  } else if (source === "explicit" && overdue && dueDate) {
    const days = item.schedule?.days_overdue ?? Math.max(1, diffIsoDays(dueDate, today));
    return {
      label: `Overdue · ${days}d`,
      variant: "overdue",
      title: `Due ${formatScheduleShortDate(dueDate, refYear)}`,
    };
  }

  if (source === "derived") {
    const effStart = item.schedule?.effective_start_date;
    const effDue = item.schedule?.effective_due_date;
    if (effStart && effDue) {
      const label =
        effStart === effDue
          ? formatScheduleShortDate(effDue, refYear)
          : `${formatScheduleShortDate(effStart, refYear)} → ${formatScheduleShortDate(effDue, refYear)}`;
      return {
        label,
        variant: "derived",
        title: "Derived from child tasks",
      };
    }
    if (effDue || effStart) {
      const single = effDue ?? effStart ?? "";
      return {
        label: formatScheduleShortDate(single, refYear),
        variant: "derived",
        title: "Derived from child tasks",
      };
    }
  }

  if (startDate && dueDate) {
    if (startDate === dueDate) {
      return {
        label: `Due ${formatScheduleShortDate(dueDate, refYear)}`,
        variant: "explicit",
        title: `Due ${dueDate}`,
      };
    }
    return {
      label: `${formatScheduleShortDate(startDate, refYear)} → ${formatScheduleShortDate(dueDate, refYear)}`,
      variant: "explicit",
      title: `${startDate} to ${dueDate}`,
    };
  }

  if (dueDate) {
    return {
      label: `Due ${formatScheduleShortDate(dueDate, refYear)}`,
      variant: "explicit",
      title: `Due ${dueDate}`,
    };
  }

  if (startDate) {
    return {
      label: `Starts ${formatScheduleShortDate(startDate, refYear)}`,
      variant: "explicit",
      title: `Starts ${startDate}`,
    };
  }

  return {
    label: "+ Date",
    variant: "empty",
    title: "Set start and due date",
  };
}

// --- Filtering ---

export function hasActiveProjectFilters(filters: ProjectFilterState): boolean {
  return (
    filters.q.trim() !== "" ||
    filters.status !== "" ||
    filters.owner !== "" ||
    filters.priority !== "" ||
    filters.tag !== "" ||
    filters.overdue ||
    filters.hasDue
  );
}

export function countActiveProjectFilters(filters: ProjectFilterState): number {
  let count = 0;
  if (filters.q.trim() !== "") count += 1;
  if (filters.status !== "") count += 1;
  if (filters.owner !== "") count += 1;
  if (filters.priority !== "") count += 1;
  if (filters.tag !== "") count += 1;
  if (filters.overdue) count += 1;
  if (filters.hasDue) count += 1;
  return count;
}

const STATUS_LABELS: Record<Exclude<ProjectStatusFilter, "">, string> = {
  ready: "Ready",
  in_progress: "In progress",
  blocked_human: "Blocked on human",
  waiting: "Waiting",
  done: "Done",
};

const PRIORITY_LABELS: Record<"0" | "1" | "2" | "3", string> = {
  "0": "P0 Urgent",
  "1": "P1 High",
  "2": "P2 Normal",
  "3": "P3 Low",
};

export function describeActiveFilters(filters: ProjectFilterState): string[] {
  const parts: string[] = [];
  if (filters.q.trim() !== "") parts.push(`Search: "${filters.q.trim()}"`);
  if (filters.status !== "") parts.push(`Status: ${STATUS_LABELS[filters.status]}`);
  if (filters.owner !== "") {
    if (filters.owner === "human:") parts.push("Owner: Humans only");
    else if (filters.owner === "agent:") parts.push("Owner: Agents only");
    else parts.push(`Owner: ${filters.owner}`);
  }
  if (filters.priority !== "") parts.push(`Priority: ${PRIORITY_LABELS[filters.priority]}`);
  if (filters.tag !== "") parts.push(`Label: ${filters.tag}`);
  if (filters.overdue) parts.push("Overdue only");
  if (filters.hasDue) parts.push("Has due date");
  return parts;
}

export function toRoadmapApiParams(filters: ProjectFilterState): ProjectRoadmapParams {
  const params: ProjectRoadmapParams = {};
  if (filters.status !== "") params.status = filters.status;
  if (filters.owner !== "") params.assignee = filters.owner;
  if (filters.priority !== "") params.priority = Number(filters.priority);
  if (filters.tag !== "") params.tag = filters.tag;
  if (filters.q.trim() !== "") params.q = filters.q.trim();
  if (filters.overdue) params.overdue = true;
  if (filters.hasDue) params.has_due_date = true;
  return params;
}

export function deriveTaskUiStatus(
  task: Pick<TaskListItem, "state" | "ready" | "assignee">,
  blockedOnHuman: boolean,
): "ready" | "in_progress" | "blocked_human" | "waiting" | "done" | "cancelled" {
  if (task.state === "done") return "done";
  if (task.state === "cancelled") return "cancelled";
  if (blockedOnHuman) return "blocked_human";
  if (task.state === "claimed") return "in_progress";
  if (task.state === "open" && task.ready) return "ready";
  return "waiting";
}

export function matchesProjectTaskFilter(
  task: TaskListItem,
  filters: ProjectFilterState,
  ctx: { today: string; blockedOnHuman: boolean },
): boolean {
  if (filters.q.trim() !== "") {
    const needle = filters.q.trim().toLowerCase();
    const haystacks = [
      task.id,
      task.title ?? "",
      task.assignee ?? "",
      task.lease_owner ?? "",
      ...(task.tags ?? []),
    ];
    if (!haystacks.some((h) => h.toLowerCase().includes(needle))) {
      return false;
    }
  }

  if (filters.status !== "") {
    const uiStatus = deriveTaskUiStatus(task, ctx.blockedOnHuman);
    if (uiStatus !== filters.status) return false;
  }

  if (filters.owner !== "") {
    if (filters.owner === "human:" || filters.owner === "agent:") {
      const matchesAssignee = task.assignee?.startsWith(filters.owner) ?? false;
      const matchesLease = task.lease_owner?.startsWith(filters.owner) ?? false;
      if (!matchesAssignee && !matchesLease) return false;
    } else if (task.assignee !== filters.owner && task.lease_owner !== filters.owner) {
      return false;
    }
  }

  if (filters.priority !== "" && String(task.priority) !== filters.priority) {
    return false;
  }

  if (filters.tag !== "" && !(task.tags ?? []).includes(filters.tag)) {
    return false;
  }

  if (filters.overdue && !isItemOverdue(task, ctx.today)) {
    return false;
  }

  if (filters.hasDue && extractTaskDueDate(task) === undefined) {
    return false;
  }

  return true;
}

export function extractProjectFilterOptions(tasks: readonly TaskListItem[]): {
  owners: string[];
  tags: string[];
} {
  const owners = new Set<string>();
  const tags = new Set<string>();
  for (const t of tasks) {
    if (t.assignee) owners.add(t.assignee);
    if (t.lease_owner) owners.add(t.lease_owner);
    if (t.tags) {
      for (const tag of t.tags) {
        if (tag.trim() !== "") tags.add(tag);
      }
    }
  }
  return {
    owners: [...owners].sort((a, b) => a.localeCompare(b)),
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
  };
}

// --- Roadmap Timeline Geometry ---

export interface RoadmapTick {
  key: string;
  label: string;
  sub: string;
  startDate: string;
  endDate: string;
  days: number;
  widthPct: number;
}

export interface RoadmapTimelineWindow {
  startDate: string;
  endDate: string;
  totalDays: number;
  ticks: RoadmapTick[];
  todayPct: number;
  todayInWindow: boolean;
}

function isoWeekNumber(iso: string): number {
  const ms = parseIsoDateUtcMs(iso);
  if (ms === null) return 1;
  const d = new Date(ms);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7);
}

function startOfIsoWeek(iso: string): string {
  const ms = parseIsoDateUtcMs(iso);
  if (ms === null) return iso;
  const d = new Date(ms);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const offset = day === 0 ? -6 : 1 - day;
  return formatUtcMsAsIsoDate(ms + offset * DAY_MS);
}

function startOfMonth(iso: string): string {
  const parts = parseIsoDateParts(iso);
  if (!parts) return iso;
  return `${String(parts[0]).padStart(4, "0")}-${String(parts[1]).padStart(2, "0")}-01`;
}

function addMonths(isoFirstOfMonth: string, count: number): string {
  const parts = parseIsoDateParts(isoFirstOfMonth);
  if (!parts) return isoFirstOfMonth;
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1 + count, 1));
  return formatUtcMsAsIsoDate(dt.getTime());
}

function startOfQuarter(iso: string): string {
  const parts = parseIsoDateParts(iso);
  if (!parts) return iso;
  const qMonth = Math.floor((parts[1] - 1) / 3) * 3 + 1;
  return `${String(parts[0]).padStart(4, "0")}-${String(qMonth).padStart(2, "0")}-01`;
}

export function computeRoadmapWindow(
  rawStart: string | null,
  rawEnd: string | null,
  today: string,
  zoom: RoadmapZoom,
): RoadmapTimelineWindow {
  let minDate = rawStart ?? addIsoDays(today, -10);
  let maxDate = rawEnd ?? addIsoDays(today, 35);

  if (minDate > maxDate) {
    const tmp = minDate;
    minDate = maxDate;
    maxDate = tmp;
  }

  // Include today in window when reasonably close (within 90 days) so Today line is visible
  if (diffIsoDays(today, minDate) <= 90 && today < minDate) {
    minDate = today;
  }
  if (diffIsoDays(maxDate, today) <= 90 && today > maxDate) {
    maxDate = today;
  }

  const refYear = referenceYearOf(today);
  const rawTicks: Omit<RoadmapTick, "widthPct">[] = [];
  let winStart: string;
  let winEndExclusive: string;

  if (zoom === "weeks") {
    winStart = startOfIsoWeek(addIsoDays(minDate, -3));
    const desiredEnd = addIsoDays(maxDate, 7);
    let cursor = winStart;
    while (cursor < desiredEnd || rawTicks.length < 6) {
      const next = addIsoDays(cursor, 7);
      const weekNum = isoWeekNumber(cursor);
      rawTicks.push({
        key: cursor,
        label: formatScheduleShortDate(cursor, refYear),
        sub: `W${String(weekNum).padStart(2, "0")}`,
        startDate: cursor,
        endDate: addIsoDays(next, -1),
        days: 7,
      });
      cursor = next;
      if (rawTicks.length >= 26) break;
    }
    winEndExclusive = cursor;
  } else if (zoom === "months") {
    winStart = startOfMonth(minDate);
    const targetEndMonth = addMonths(startOfMonth(maxDate), 1);
    let cursor = winStart;
    while (cursor < targetEndMonth || rawTicks.length < 2) {
      const next = addMonths(cursor, 1);
      const endIncl = addIsoDays(next, -1);
      const parts = parseIsoDateParts(cursor) ?? [refYear, 1, 1];
      const days = diffIsoDays(cursor, next);
      rawTicks.push({
        key: cursor,
        label: `${SHORT_MONTHS[parts[1] - 1] ?? ""} ${parts[0]}`,
        sub: `${SHORT_MONTHS[parts[1] - 1] ?? ""} 01 – ${SHORT_MONTHS[parts[1] - 1] ?? ""} ${String(days).padStart(2, "0")}`,
        startDate: cursor,
        endDate: endIncl,
        days,
      });
      cursor = next;
      if (rawTicks.length >= 18) break;
    }
    winEndExclusive = cursor;
  } else {
    winStart = startOfQuarter(minDate);
    const targetEndQ = addMonths(startOfQuarter(maxDate), 3);
    let cursor = winStart;
    while (cursor < targetEndQ || rawTicks.length < 4) {
      const next = addMonths(cursor, 3);
      const endIncl = addIsoDays(next, -1);
      const parts = parseIsoDateParts(cursor) ?? [refYear, 1, 1];
      const q = Math.floor((parts[1] - 1) / 3) + 1;
      const mStart = SHORT_MONTHS[parts[1] - 1] ?? "";
      const mEnd = SHORT_MONTHS[parts[1] + 1] ?? "";
      const days = diffIsoDays(cursor, next);
      rawTicks.push({
        key: cursor,
        label: `Q${q} ${parts[0]}`,
        sub: `${mStart} – ${mEnd}`,
        startDate: cursor,
        endDate: endIncl,
        days,
      });
      cursor = next;
      if (rawTicks.length >= 8) break;
    }
    winEndExclusive = cursor;
  }

  const totalDays = Math.max(1, diffIsoDays(winStart, winEndExclusive));
  const ticks: RoadmapTick[] = rawTicks.map((t) => ({
    ...t,
    widthPct: (t.days / totalDays) * 100,
  }));

  const winEndInclusive = addIsoDays(winEndExclusive, -1);
  const rawTodayPct = ((diffIsoDays(winStart, today) + 0.5) / totalDays) * 100;
  const todayInWindow = today >= winStart && today <= winEndInclusive;
  const todayPct = Math.max(0, Math.min(100, rawTodayPct));

  return {
    startDate: winStart,
    endDate: winEndInclusive,
    totalDays,
    ticks,
    todayPct,
    todayInWindow,
  };
}

export function dateToTimelinePercent(
  date: string,
  windowStart: string,
  totalDays: number,
): number {
  if (totalDays <= 0) return 0;
  const offset = diffIsoDays(windowStart, date);
  return Math.max(0, Math.min(100, ((offset + 0.5) / totalDays) * 100));
}

export function computeBarGeometry(
  startDate: string,
  endDate: string,
  windowStart: string,
  totalDays: number,
  minWidthPct = 3.5,
): { leftPct: number; widthPct: number } {
  if (totalDays <= 0) return { leftPct: 0, widthPct: minWidthPct };
  const s = startDate <= endDate ? startDate : endDate;
  const e = startDate <= endDate ? endDate : startDate;
  const startOffset = diffIsoDays(windowStart, s);
  const endOffset = diffIsoDays(windowStart, e) + 1;
  const rawLeft = (startOffset / totalDays) * 100;
  const rawRight = (endOffset / totalDays) * 100;
  const clampedLeft = Math.max(0, Math.min(100 - minWidthPct, rawLeft));
  const clampedRight = Math.max(clampedLeft + minWidthPct, Math.min(100, rawRight));
  return {
    leftPct: clampedLeft,
    widthPct: Math.min(100 - clampedLeft, Math.max(minWidthPct, clampedRight - clampedLeft)),
  };
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable === true) return true;
  return false;
}
