import { shortTaskId, stripActorPrefix } from "./format.js";
import type {
  ActorSummary,
  AgentCoordinationItem,
  AgentCoordinationResponse,
  TaskListItem,
  WaitingChain,
} from "./types.js";

export type CanonicalAgentStatus = "stale" | "blocked" | "working" | "idle";

export interface UnifiedAgentBlocker {
  id: string;
  shortId: string;
  title: string;
  assignee?: string;
}

export interface UnifiedAgentActiveTask {
  id: string;
  shortId: string;
  title: string;
  leaseUntil?: string;
}

export interface UnifiedAgentStatus {
  actorId: string;
  displayName: string;
  status: CanonicalAgentStatus;
  /** Unified label displayed in ProjectDetail and AgentsPage */
  label: "Stale claim" | "Waiting on you" | "Blocked" | "Working" | "Idle";
  /** Compact label for narrow columns (sidebar 220px) */
  shortLabel: "stale" | "waiting" | "blocked" | "working" | "idle";
  waitingOnYou: boolean;
  blockerCount: number;
  /** Primary blocking task (used for 1-click blocker link in AgentsPage) */
  primaryBlocker?: UnifiedAgentBlocker;
  activeTask?: UnifiedAgentActiveTask;
}

export interface DeriveUnifiedAgentStatusesInput {
  coordination?: AgentCoordinationResponse | null;
  actors?: readonly ActorSummary[];
  tasks?: readonly TaskListItem[];
  currentActor?: string;
  nowMs?: number;
}

function isActiveTaskState(state: TaskListItem["state"]): boolean {
  return state === "open" || state === "claimed" || state === "blocked";
}

function isAssignedToYou(assignee: string | null | undefined, currentActor?: string): boolean {
  if (!assignee) return false;
  const trimmedCurrent = currentActor?.trim() ?? "";
  if (trimmedCurrent !== "") {
    if (assignee === trimmedCurrent) return true;
    // In local mode (human:local), any human:* blocker is actionable by the local operator.
    if (trimmedCurrent === "human:local" && assignee.startsWith("human:")) return true;
    return false;
  }
  return assignee.startsWith("human:");
}

function isExpiredLease(leaseUntil: string | null | undefined, nowMs: number): boolean {
  if (!leaseUntil) return false;
  const parsed = Date.parse(leaseUntil);
  return !Number.isNaN(parsed) && parsed <= nowMs;
}

function taskToBlocker(task: TaskListItem): UnifiedAgentBlocker {
  return {
    id: task.id,
    shortId: shortTaskId(task.id),
    title: task.title?.trim() || task.id,
    ...(task.assignee ? { assignee: task.assignee } : {}),
  };
}

function chainMatchesAgent(
  chain: WaitingChain,
  agentId: string,
  agentTaskIds: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < chain.nodes.length; i++) {
    const node = chain.nodes[i];
    if (!node) continue;
    if (i > 0 && node.owner === agentId) return true;
    if (i > 0 && agentTaskIds.has(node.id)) return true;
  }
  return false;
}

function chainToBlocker(chain: WaitingChain): UnifiedAgentBlocker | undefined {
  const root = chain.nodes.find((n) => n.id === chain.root_blocker_id) ?? chain.nodes[0];
  if (!root) return undefined;
  const assignee = root.owner ?? chain.root_owner ?? undefined;
  return {
    id: root.id,
    shortId: root.short_id || shortTaskId(root.id),
    title: root.title?.trim() || root.id,
    ...(assignee ? { assignee } : {}),
  };
}

function statusSortRank(item: UnifiedAgentStatus): number {
  if (item.status === "stale") return 0;
  if (item.status === "blocked") return item.waitingOnYou ? 1 : 2;
  if (item.status === "working") return 3;
  return 4;
}

/**
 * Single source of truth for agent statuses across Sidebar, AgentsPage,
 * ProjectDetailPage, and MyTasksPage.
 *
 * Canonical priority order:
 * 1. stale   (Stale claim / stale)
 * 2. blocked (Waiting on you / waiting  OR  Blocked / blocked)
 * 3. working (Working / working)
 * 4. idle    (Idle / idle)
 */
export function deriveUnifiedAgentStatuses({
  coordination = null,
  actors = [],
  tasks = [],
  currentActor,
  nowMs,
}: DeriveUnifiedAgentStatusesInput): UnifiedAgentStatus[] {
  const effectiveNowMs =
    nowMs ??
    (coordination?.generated_at && !Number.isNaN(Date.parse(coordination.generated_at))
      ? Date.parse(coordination.generated_at)
      : Date.now());

  const coordById = new Map<string, AgentCoordinationItem>();
  const displayNames = new Map<string, string>();

  if (coordination) {
    for (const ag of coordination.agents) {
      coordById.set(ag.actor_id, ag);
      displayNames.set(ag.actor_id, ag.display_name?.trim() || stripActorPrefix(ag.actor_id));
    }
  }

  for (const a of actors) {
    if (a.kind === "agent" || a.id.startsWith("agent:")) {
      if (!displayNames.has(a.id)) {
        displayNames.set(a.id, a.name?.trim() || stripActorPrefix(a.id));
      }
    }
  }

  for (const t of tasks) {
    for (const candidate of [t.created_by, t.assignee, t.lease_owner]) {
      if (candidate?.startsWith("agent:") && !displayNames.has(candidate)) {
        displayNames.set(candidate, stripActorPrefix(candidate));
      }
    }
  }

  const activeTasks = tasks.filter((t) => isActiveTaskState(t.state));
  const activeTaskById = new Map<string, TaskListItem>();
  for (const t of activeTasks) {
    activeTaskById.set(t.id, t);
  }

  const results: UnifiedAgentStatus[] = [];

  for (const [actorId, displayName] of displayNames) {
    const coordAgent = coordById.get(actorId);

    // Collect all task IDs associated with this agent
    const agentTaskIds = new Set<string>();
    if (coordAgent) {
      for (const ct of coordAgent.claimed_tasks) {
        agentTaskIds.add(ct.id);
      }
    }
    for (const t of activeTasks) {
      if (t.lease_owner === actorId || t.assignee === actorId) {
        agentTaskIds.add(t.id);
      }
    }

    // Active claimed task (matches ClaimedTaskSnapshot which can be "claimed" or "blocked" with a lease_owner)
    const claimedFromTasks = activeTasks.filter(
      (t) =>
        (t.state === "claimed" && (t.lease_owner === actorId || t.assignee === actorId)) ||
        (t.state === "blocked" && t.lease_owner === actorId),
    );
    const firstCoordClaim = coordAgent?.claimed_tasks[0];
    const firstTaskClaim =
      claimedFromTasks.find((t) => t.state === "claimed") ?? claimedFromTasks[0];
    let activeTask: UnifiedAgentActiveTask | undefined;
    if (firstCoordClaim) {
      activeTask = {
        id: firstCoordClaim.id,
        shortId: firstCoordClaim.short_id || shortTaskId(firstCoordClaim.id),
        title: firstCoordClaim.title?.trim() || firstCoordClaim.id,
        ...(firstCoordClaim.lease_until ? { leaseUntil: firstCoordClaim.lease_until } : {}),
      };
    } else if (firstTaskClaim) {
      activeTask = {
        id: firstTaskClaim.id,
        shortId: shortTaskId(firstTaskClaim.id),
        title: firstTaskClaim.title?.trim() || firstTaskClaim.id,
        ...(firstTaskClaim.lease_until ? { leaseUntil: firstTaskClaim.lease_until } : {}),
      };
    }

    // Priority 1: Stale
    const staleFromCoord =
      coordAgent?.status === "stale" ||
      Boolean(coordAgent?.claimed_tasks.some((ct) => ct.is_stale));
    const staleFromTasks = claimedFromTasks.some((t) =>
      isExpiredLease(t.lease_until, effectiveNowMs),
    );
    const isStale = staleFromCoord || staleFromTasks;

    // Collect blockers from tasks and coordination.waiting_chains
    const blockerMap = new Map<string, UnifiedAgentBlocker>();
    const addBlocker = (b: UnifiedAgentBlocker | undefined) => {
      if (!b) return;
      if (!blockerMap.has(b.id)) {
        blockerMap.set(b.id, b);
      }
    };

    for (const t of activeTasks) {
      // Agent created a task assigned to a human (waiting on human decision/answer)
      if (t.created_by === actorId && t.assignee?.startsWith("human:")) {
        addBlocker(taskToBlocker(t));
      }
      // Task explicitly blocks one of this agent's active tasks
      if (t.blocks && agentTaskIds.has(t.blocks)) {
        addBlocker(taskToBlocker(t));
      }
      // Agent's own blocked task has unfinished dependencies
      if (t.state === "blocked" && (t.assignee === actorId || t.lease_owner === actorId)) {
        for (const depId of t.depends_on) {
          const depTask = activeTaskById.get(depId);
          if (depTask) addBlocker(taskToBlocker(depTask));
        }
      }
    }

    if (coordination) {
      for (const chain of coordination.waiting_chains) {
        if (chainMatchesAgent(chain, actorId, agentTaskIds)) {
          addBlocker(chainToBlocker(chain));
        }
      }
    }

    // Sort blockers so those assigned to the current user come first
    const blockers = [...blockerMap.values()].sort((a, b) => {
      const aYou = isAssignedToYou(a.assignee, currentActor) ? 0 : 1;
      const bYou = isAssignedToYou(b.assignee, currentActor) ? 0 : 1;
      if (aYou !== bYou) return aYou - bYou;
      return a.id.localeCompare(b.id);
    });

    const primaryBlocker = blockers[0];
    const waitingOnYou = blockers.some((b) => isAssignedToYou(b.assignee, currentActor));
    const blockerCount = Math.max(coordAgent?.waiting_on_count ?? 0, blockers.length);

    // Priority 2: Blocked
    const isBlocked =
      coordAgent?.status === "blocked" ||
      (coordAgent?.waiting_on_count ?? 0) > 0 ||
      blockers.length > 0;

    // Priority 3: Working
    const isWorking = coordAgent?.status === "working" || activeTask !== undefined;

    if (isStale) {
      results.push({
        actorId,
        displayName,
        status: "stale",
        label: "Stale claim",
        shortLabel: "stale",
        waitingOnYou,
        blockerCount,
        ...(primaryBlocker ? { primaryBlocker } : {}),
        ...(activeTask ? { activeTask } : {}),
      });
    } else if (isBlocked) {
      results.push({
        actorId,
        displayName,
        status: "blocked",
        label: waitingOnYou ? "Waiting on you" : "Blocked",
        shortLabel: waitingOnYou ? "waiting" : "blocked",
        waitingOnYou,
        blockerCount: Math.max(1, blockerCount),
        ...(primaryBlocker ? { primaryBlocker } : {}),
        ...(activeTask ? { activeTask } : {}),
      });
    } else if (isWorking) {
      results.push({
        actorId,
        displayName,
        status: "working",
        label: "Working",
        shortLabel: "working",
        waitingOnYou: false,
        blockerCount: 0,
        ...(activeTask ? { activeTask } : {}),
      });
    } else {
      results.push({
        actorId,
        displayName,
        status: "idle",
        label: "Idle",
        shortLabel: "idle",
        waitingOnYou: false,
        blockerCount: 0,
      });
    }
  }

  return results.sort((a, b) => {
    const rankDiff = statusSortRank(a) - statusSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.actorId.localeCompare(b.actorId);
  });
}
