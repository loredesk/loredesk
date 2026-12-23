import { shortTaskId, stripActorPrefix } from "./format.js";
import type { ActorSummary, TaskListItem } from "./types.js";

export type InboxTaskKind = "approval" | "question";
export type InboxFilter = "all" | "approvals" | "questions";
export type WaitUrgency = "normal" | "warn" | "urgent";

export interface WaitDurationInfo {
  label: string;
  urgency: WaitUrgency;
  minutes: number;
}

export interface AgentPulseItem {
  id: string;
  name: string;
  status: "blocked" | "working" | "idle";
  label: string;
  waitingCount: number;
}

export const DEFAULT_QUICK_REPLY_CHIPS = [
  "Approved — proceed",
  "Use safer default",
  "Hold until tomorrow",
  "Need diff first",
] as const;

const APPROVAL_TITLE_RE = /^(approve|approval|confirm|sign[- ]?off|authorize|publish)\b/i;

function isActiveTaskState(state: TaskListItem["state"]): boolean {
  return state === "open" || state === "claimed" || state === "blocked";
}

/**
 * Matches a task's canonical id ("tasks/t-123") against either a full id
 * ("tasks/t-123") or a short id ("t-123").
 */
export function matchesTaskId(taskId: string, candidateId?: string): boolean {
  if (!candidateId) return false;
  const trimmed = candidateId.trim();
  if (trimmed === "") return false;
  return taskId === trimmed || shortTaskId(taskId) === shortTaskId(trimmed);
}

export function findTaskById(
  tasks: readonly TaskListItem[],
  candidateId?: string,
): TaskListItem | undefined {
  if (!candidateId || candidateId.trim() === "") return undefined;
  return tasks.find((t) => matchesTaskId(t.id, candidateId));
}

/**
 * Extracts explicit decision options from concept `extra.options`, `extra.choices`,
 * or `extra.decisions`. Returns an empty array when no custom options exist.
 */
export function extractTaskOptions(extra?: Record<string, unknown>): string[] {
  if (!extra) return [];
  const raw = extra.options ?? extra.choices ?? extra.decisions;
  if (!Array.isArray(raw)) return [];
  const parsed: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") {
      parsed.push(item.trim());
    } else if (
      typeof item === "object" &&
      item !== null &&
      "label" in item &&
      typeof (item as { label?: unknown }).label === "string"
    ) {
      const label = (item as { label: string }).label.trim();
      if (label !== "") parsed.push(label);
    }
  }
  return parsed;
}

/**
 * Classifies a human-inbox task as a 1-tap "approval" card or an open "question" card.
 */
export function isApprovalTask(
  task: Pick<TaskListItem, "kind" | "title">,
  decisionOptions?: readonly string[],
): InboxTaskKind {
  const kind = (task.kind ?? "").trim().toLowerCase();
  if (kind === "approval" || kind === "decision" || kind === "review") {
    return "approval";
  }
  if (kind === "question") {
    return "question";
  }
  if (decisionOptions && decisionOptions.length === 2) {
    return "approval";
  }
  if (decisionOptions && decisionOptions.length > 2) {
    return "question";
  }
  if (task.title && APPROVAL_TITLE_RE.test(task.title.trim())) {
    return "approval";
  }
  return "question";
}

export function getApprovalActionLabels(decisionOptions?: readonly string[]): {
  approveLabel: string;
  rejectLabel: string;
} {
  if (decisionOptions && decisionOptions.length === 2) {
    return {
      approveLabel: decisionOptions[0] ?? "Approve",
      rejectLabel: decisionOptions[1] ?? "Reject",
    };
  }
  return { approveLabel: "Approve", rejectLabel: "Reject" };
}

export function filterInboxTasks(
  tasks: readonly TaskListItem[],
  filter: InboxFilter,
  optionsMap?: ReadonlyMap<string, readonly string[]>,
): TaskListItem[] {
  if (filter === "all") return [...tasks];
  const target: InboxTaskKind = filter === "approvals" ? "approval" : "question";
  return tasks.filter((t) => isApprovalTask(t, optionsMap?.get(t.id)) === target);
}

/**
 * Sorts waiting inbox tasks:
 * 1. Deep-linked `selectedId` hoisted to index 0 (matches full or short id).
 * 2. Tasks blocking an agent (`blocks` present) before non-blocking tasks.
 * 3. Explicit `sort_order` ASC (non-null first, nulls last).
 * 4. Higher priority first (`priority` ASC: 0 Urgent -> 3 Low).
 * 5. Longest waiting first (`updated_at` ASC).
 */
export function sortInboxTasks(
  tasks: readonly TaskListItem[],
  selectedId?: string,
): TaskListItem[] {
  return [...tasks].sort((a, b) => {
    if (selectedId) {
      const aMatch = matchesTaskId(a.id, selectedId) ? 0 : 1;
      const bMatch = matchesTaskId(b.id, selectedId) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
    }

    const aBlocks = a.blocks ? 0 : 1;
    const bBlocks = b.blocks ? 0 : 1;
    if (aBlocks !== bBlocks) return aBlocks - bBlocks;

    const aHasSort = typeof a.sort_order === "number" && Number.isFinite(a.sort_order);
    const bHasSort = typeof b.sort_order === "number" && Number.isFinite(b.sort_order);
    if (aHasSort !== bHasSort) return aHasSort ? -1 : 1;
    if (aHasSort && bHasSort && a.sort_order !== b.sort_order) {
      return (a.sort_order as number) - (b.sort_order as number);
    }

    if (a.priority !== b.priority) return a.priority - b.priority;

    const aTime = Date.parse(a.updated_at);
    const bTime = Date.parse(b.updated_at);
    if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && aTime !== bTime) {
      return aTime - bTime;
    }
    if (a.updated_at !== b.updated_at) {
      return a.updated_at.localeCompare(b.updated_at);
    }

    return a.id.localeCompare(b.id);
  });
}

/**
 * Formats how long an agent has been waiting on a task, plus urgency bucket:
 * - normal: < 30m (unless priority === 0)
 * - warn:   30m..3h inclusive (unless priority === 0)
 * - urgent: > 3h or priority === 0
 */
export function formatWaitDuration(
  isoString: string,
  priority: number,
  nowMs = Date.now(),
): WaitDurationInfo {
  const parsed = Date.parse(isoString);
  if (Number.isNaN(parsed)) {
    return {
      label: "Waiting",
      urgency: priority === 0 ? "urgent" : "normal",
      minutes: 0,
    };
  }

  const elapsedMs = Math.max(0, nowMs - parsed);
  const minutes = Math.floor(elapsedMs / 60_000);

  let label: string;
  if (minutes < 1) {
    label = "Waiting <1m";
  } else if (minutes < 60) {
    label = `Waiting ${minutes}m`;
  } else if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const remMin = minutes % 60;
    label = remMin > 0 ? `Waiting ${hours}h ${remMin}m` : `Waiting ${hours}h`;
  } else {
    const days = Math.floor(minutes / (24 * 60));
    const remHours = Math.floor((minutes % (24 * 60)) / 60);
    label = remHours > 0 ? `Waiting ${days}d ${remHours}h` : `Waiting ${days}d`;
  }

  let urgency: WaitUrgency = "normal";
  if (priority === 0 || minutes > 180) {
    urgency = "urgent";
  } else if (minutes >= 30) {
    urgency = "warn";
  }

  return { label, urgency, minutes };
}

/**
 * Builds 1-tap quick-reply chips for the inline reply composer.
 * When `extra` defines > 2 custom choices (`options` / `choices` / `decisions`),
 * those custom choices appear first, followed by deduplicated context-aware defaults.
 */
export function buildQuickReplyChips(extra?: Record<string, unknown>): string[] {
  const custom = extractTaskOptions(extra);
  const out: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (label: string) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  if (custom.length > 2) {
    for (const opt of custom) pushUnique(opt);
  }
  for (const chip of DEFAULT_QUICK_REPLY_CHIPS) {
    pushUnique(chip);
  }
  return out;
}

function formatCompactAgo(isoString: string, nowMs: number): string {
  const parsed = Date.parse(isoString);
  if (Number.isNaN(parsed)) return "recently";
  const elapsedMs = Math.max(0, nowMs - parsed);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Formats a calm inline status banner when a deep-linked task was already
 * resolved (e.g. via Slack/Discord signed reply or MCP).
 */
export function formatResolvedBanner(
  task: Pick<TaskListItem, "state" | "updated_at" | "assignee" | "result" | "lease_owner">,
  nowMs = Date.now(),
  resolvedBy?: string,
): string {
  const verb = task.state === "cancelled" ? "Already dismissed" : "Already answered";
  const ago = formatCompactAgo(task.updated_at, nowMs);
  const actor = resolvedBy?.trim() || task.lease_owner?.trim() || task.assignee?.trim();
  const actorSuffix = actor ? ` by ${actor}` : "";

  const rawResult = task.result?.trim() ?? "";
  let resultSuffix = "";
  if (rawResult !== "") {
    const firstLine = (rawResult.split(/\r?\n/)[0] ?? rawResult).replace(/\s+/g, " ").trim();
    const snippet = firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
    resultSuffix = ` · "${snippet}"`;
  }

  return `${verb} ${ago}${actorSuffix}${resultSuffix}`;
}

/**
 * Derives live agent pulse (blocked / working / idle) from registered actors and tasks.
 */
export function deriveAgentPulse(
  actors: readonly ActorSummary[],
  allTasks: readonly TaskListItem[],
  currentActor?: string,
): AgentPulseItem[] {
  const agentMap = new Map<string, string>();
  for (const a of actors) {
    if (a.kind === "agent" || a.id.startsWith("agent:")) {
      agentMap.set(a.id, a.name || stripActorPrefix(a.id));
    }
  }
  for (const t of allTasks) {
    if (t.created_by.startsWith("agent:") && !agentMap.has(t.created_by)) {
      agentMap.set(t.created_by, stripActorPrefix(t.created_by));
    }
    if (t.assignee?.startsWith("agent:") && !agentMap.has(t.assignee)) {
      agentMap.set(t.assignee, stripActorPrefix(t.assignee));
    }
    if (t.lease_owner?.startsWith("agent:") && !agentMap.has(t.lease_owner)) {
      agentMap.set(t.lease_owner, stripActorPrefix(t.lease_owner));
    }
  }

  const items: AgentPulseItem[] = [];
  for (const [id, name] of agentMap) {
    const waitingCount = allTasks.filter((t) => {
      if (!isActiveTaskState(t.state)) return false;
      if (t.created_by !== id) return false;
      if (currentActor) return t.assignee === currentActor;
      return t.assignee?.startsWith("human:") ?? false;
    }).length;

    if (waitingCount > 0) {
      items.push({ id, name, status: "blocked", label: "waiting", waitingCount });
      continue;
    }

    const working = allTasks.some(
      (t) => t.state === "claimed" && (t.lease_owner === id || t.assignee === id),
    );
    if (working) {
      items.push({ id, name, status: "working", label: "working", waitingCount: 0 });
      continue;
    }

    items.push({ id, name, status: "idle", label: "idle", waitingCount: 0 });
  }

  const order: Record<AgentPulseItem["status"], number> = {
    blocked: 0,
    working: 1,
    idle: 2,
  };
  return items.sort((a, b) => {
    if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
    return a.id.localeCompare(b.id);
  });
}
