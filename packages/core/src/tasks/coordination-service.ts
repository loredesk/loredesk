import {
  type AclView,
  canReadTask,
  createEventAclContext,
  hasReadRestrictions,
  loadCurrentAclBodyRedactor,
  loadCurrentAclVisibility,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import type { TaskRow } from "../concepts/structured.js";
import type { SqlValue, Storage } from "../storage/types.js";
import { summarizeEvent } from "./inbox-service.js";
import { isFinished } from "./state.js";
import type { TaskStateName } from "./types.js";

export const DEFAULT_STALE_AFTER_HOURS = 2;
export const MIN_STALE_AFTER_HOURS = 0.5;
export const MAX_STALE_AFTER_HOURS = 168;

export type AgentCoordinationStatus = "working" | "blocked" | "stale" | "idle";
export type StaleReason = "inactivity" | "lease_expired";
export type OwnerKind = "human" | "agent" | "unassigned";
export type WaitingChainRelation = "root_blocker" | "blocks" | "depends_on";

export interface AgentCoordinationInput {
  stale_after_hours?: number;
  project?: string;
}

export interface ClaimedTaskSnapshot {
  id: string;
  short_id: string;
  title: string;
  project?: string;
  state: "claimed" | "blocked";
  priority: number;
  lease_owner: string;
  lease_until: string | null;
  claimed_at: string;
  last_activity_at: string;
  inactivity_seconds: number;
  is_stale: boolean;
  stale_reason?: StaleReason;
  version: number;
}

export interface AgentCoordinationItem {
  actor_id: string;
  display_name: string;
  status: AgentCoordinationStatus;
  last_activity_at: string | null;
  last_event_kind: string | null;
  last_event_summary: string | null;
  claimed_tasks: ClaimedTaskSnapshot[];
  waiting_on_count: number;
}

export interface WaitingChainNode {
  id: string;
  short_id: string;
  title: string;
  project?: string;
  state: "open" | "claimed" | "blocked";
  owner: string | null;
  owner_kind: OwnerKind;
  relation: WaitingChainRelation;
  blocked_by: string[];
  waiting_since: string | null;
  priority: number;
}

export interface WaitingChain {
  chain_id: string;
  root_blocker_id: string;
  root_owner: string | null;
  root_owner_kind: OwnerKind;
  total_blocked_tasks: number;
  oldest_wait_seconds: number;
  has_cycle: boolean;
  nodes: WaitingChainNode[];
}

export interface AgentCoordinationSummary {
  active_agents: number;
  total_agents: number;
  claimed_tasks: number;
  waiting_chains: number;
  stale_claims: number;
}

export interface AgentCoordinationResponse {
  generated_at: string;
  stale_after_hours: number;
  summary: AgentCoordinationSummary;
  agents: AgentCoordinationItem[];
  stale_claims: ClaimedTaskSnapshot[];
  waiting_chains: WaitingChain[];
}

export interface CoordinationActorRecord {
  id: string;
  name: string;
}

export interface CoordinationTaskRecord {
  id: string;
  title: string;
  project?: string;
  state: TaskStateName;
  priority: number;
  assignee: string | null;
  created_by: string;
  lease_owner: string | null;
  lease_until: string | null;
  blocks: string | null;
  depends_on: string[];
  version: number;
  created_at: string;
  updated_at: string;
}

export interface CoordinationEventRecord {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: Record<string, unknown>;
  title: string | null;
}

export function clampStaleAfterHours(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_STALE_AFTER_HOURS;
  }
  return Math.min(Math.max(raw, MIN_STALE_AFTER_HOURS), MAX_STALE_AFTER_HOURS);
}

export function normalizeProjectFilter(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  return trimmed.startsWith("projects/") ? trimmed : `projects/${trimmed}`;
}

export function taskShortId(id: string): string {
  return id.startsWith("tasks/") ? id.slice("tasks/".length) : id;
}

export function ownerKindOf(owner: string | null): OwnerKind {
  if (owner === null || owner.trim() === "") return "unassigned";
  if (owner.startsWith("human:")) return "human";
  return "agent";
}

function secondsBetween(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return 0;
  return Math.max(0, Math.floor((toMs - fromMs) / 1000));
}

function maxIso(a: string, b: string | undefined): string {
  if (b === undefined) return a;
  return b > a ? b : a;
}

interface DirectedEdge {
  to: string;
  relation: "blocks" | "depends_on";
}

function buildWaitingChains(
  tasks: readonly CoordinationTaskRecord[],
  now: string,
  blockedAtByTask: ReadonlyMap<string, string>,
): { chains: WaitingChain[]; blockedTaskIds: Set<string> } {
  const activeTasks = tasks.filter(
    (t): t is CoordinationTaskRecord & { state: "open" | "claimed" | "blocked" } =>
      !isFinished(t.state),
  );
  const byId = new Map(activeTasks.map((t) => [t.id, t]));
  const outgoing = new Map<string, Map<string, "blocks" | "depends_on">>();
  const incoming = new Map<string, Map<string, "blocks" | "depends_on">>();

  const addEdge = (from: string, to: string, relation: "blocks" | "depends_on") => {
    if (from === to) return;
    if (!byId.has(from) || !byId.has(to)) return;
    let outMap = outgoing.get(from);
    if (!outMap) {
      outMap = new Map();
      outgoing.set(from, outMap);
    }
    const existingOut = outMap.get(to);
    if (existingOut === undefined || (existingOut === "depends_on" && relation === "blocks")) {
      outMap.set(to, relation);
    }

    let inMap = incoming.get(to);
    if (!inMap) {
      inMap = new Map();
      incoming.set(to, inMap);
    }
    const existingIn = inMap.get(from);
    if (existingIn === undefined || (existingIn === "depends_on" && relation === "blocks")) {
      inMap.set(from, relation);
    }
  };

  for (const task of activeTasks) {
    if (task.blocks !== null) {
      addEdge(task.id, task.blocks, "blocks");
    }
    for (const dep of task.depends_on) {
      addEdge(dep, task.id, "depends_on");
    }
  }

  const blockedTaskIds = new Set<string>();
  for (const [taskId, inMap] of incoming) {
    if (inMap.size > 0) blockedTaskIds.add(taskId);
  }

  const participatingIds = [...byId.keys()]
    .filter((id) => (outgoing.get(id)?.size ?? 0) > 0)
    .sort();

  const naturalRoots = participatingIds.filter((id) => (incoming.get(id)?.size ?? 0) === 0);
  const globallyCovered = new Set<string>();
  const chains: WaitingChain[] = [];

  const getSortedEdges = (from: string): DirectedEdge[] => {
    const outMap = outgoing.get(from);
    if (!outMap) return [];
    return [...outMap.entries()]
      .map(([to, relation]) => ({ to, relation }))
      .sort((a, b) => {
        const ta = byId.get(a.to);
        const tb = byId.get(b.to);
        if (ta && tb && ta.priority !== tb.priority) return ta.priority - tb.priority;
        return a.to < b.to ? -1 : a.to > b.to ? 1 : 0;
      });
  };

  const buildChainFromRoot = (rootId: string): WaitingChain | undefined => {
    // 1. Collect reachable subgraph and detect directed cycles using 3-color DFS.
    const reachable = new Set<string>();
    const color = new Map<string, 0 | 1 | 2>();
    let hasCycle = false;

    const dfs = (u: string) => {
      reachable.add(u);
      color.set(u, 1);
      for (const edge of getSortedEdges(u)) {
        const c = color.get(edge.to) ?? 0;
        if (c === 1) {
          hasCycle = true;
        } else if (c === 0) {
          dfs(edge.to);
        }
      }
      color.set(u, 2);
    };
    dfs(rootId);

    for (const id of reachable) globallyCovered.add(id);
    if (reachable.size < 2 && !hasCycle) return undefined;

    // 2. Deterministic BFS ordering by depth from rootId (then priority, then id).
    const depth = new Map<string, number>([[rootId, 0]]);
    const queue: string[] = [rootId];
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      if (u === undefined) break;
      const d = depth.get(u) ?? 0;
      for (const edge of getSortedEdges(u)) {
        if (!depth.has(edge.to)) {
          depth.set(edge.to, d + 1);
          queue.push(edge.to);
        }
      }
    }

    const orderedIds = [...reachable].sort((a, b) => {
      const da = depth.get(a) ?? Number.MAX_SAFE_INTEGER;
      const db = depth.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      const ta = byId.get(a);
      const tb = byId.get(b);
      if (ta && tb && ta.priority !== tb.priority) return ta.priority - tb.priority;
      return a < b ? -1 : a > b ? 1 : 0;
    });

    const nodes: WaitingChainNode[] = [];
    let oldestWaitSeconds = 0;

    for (const nodeId of orderedIds) {
      const task = byId.get(nodeId);
      if (!task) continue;
      const isRoot = nodeId === rootId;
      const inMap = incoming.get(nodeId);
      const parentsInChain: string[] = [];
      let hasBlocksParent = false;
      if (inMap) {
        for (const [parentId, rel] of inMap) {
          if (reachable.has(parentId)) {
            parentsInChain.push(parentId);
            if (rel === "blocks") hasBlocksParent = true;
          }
        }
      }
      parentsInChain.sort();

      const owner = task.lease_owner ?? task.assignee ?? null;
      const ownerKind = ownerKindOf(owner);
      const relation: WaitingChainRelation = isRoot
        ? "root_blocker"
        : hasBlocksParent
          ? "blocks"
          : "depends_on";
      const waitingSince =
        isRoot && parentsInChain.length === 0
          ? null
          : (blockedAtByTask.get(nodeId) ?? task.updated_at);
      if (waitingSince !== null) {
        const waitSec = secondsBetween(waitingSince, now);
        if (waitSec > oldestWaitSeconds) oldestWaitSeconds = waitSec;
      }

      const node: WaitingChainNode = {
        id: task.id,
        short_id: taskShortId(task.id),
        title: task.title,
        state: task.state,
        owner,
        owner_kind: ownerKind,
        relation,
        blocked_by: parentsInChain,
        waiting_since: waitingSince,
        priority: task.priority,
      };
      if (task.project !== undefined) node.project = task.project;
      nodes.push(node);
    }

    const rootNode = nodes[0];
    const leafNode = nodes[nodes.length - 1];
    if (!rootNode || !leafNode) return undefined;

    if (oldestWaitSeconds === 0) {
      const rootTask = byId.get(rootId);
      if (rootTask) {
        oldestWaitSeconds = secondsBetween(rootTask.updated_at, now);
      }
    }

    return {
      chain_id: `chain:${rootNode.short_id}->${leafNode.short_id}`,
      root_blocker_id: rootNode.id,
      root_owner: rootNode.owner,
      root_owner_kind: rootNode.owner_kind,
      total_blocked_tasks: Math.max(0, nodes.length - 1),
      oldest_wait_seconds: oldestWaitSeconds,
      has_cycle: hasCycle,
      nodes,
    };
  };

  for (const rootId of naturalRoots) {
    const chain = buildChainFromRoot(rootId);
    if (chain) chains.push(chain);
  }

  // Handle pure cyclic components with no zero-indegree root.
  for (const candidateId of participatingIds) {
    if (globallyCovered.has(candidateId)) continue;
    const chain = buildChainFromRoot(candidateId);
    if (chain) chains.push(chain);
  }

  const ownerKindRank: Record<OwnerKind, number> = {
    human: 0,
    agent: 1,
    unassigned: 2,
  };
  chains.sort((a, b) => {
    const ra = ownerKindRank[a.root_owner_kind];
    const rb = ownerKindRank[b.root_owner_kind];
    if (ra !== rb) return ra - rb;
    if (b.oldest_wait_seconds !== a.oldest_wait_seconds) {
      return b.oldest_wait_seconds - a.oldest_wait_seconds;
    }
    return a.chain_id < b.chain_id ? -1 : a.chain_id > b.chain_id ? 1 : 0;
  });

  return { chains, blockedTaskIds };
}

const AGENT_STATUS_ORDER: Record<AgentCoordinationStatus, number> = {
  stale: 0,
  blocked: 1,
  working: 2,
  idle: 3,
};

export function buildAgentCoordinationSnapshot(options: {
  now: string;
  staleAfterHours: number;
  actors: readonly CoordinationActorRecord[];
  tasks: readonly CoordinationTaskRecord[];
  latestEventByActor: ReadonlyMap<string, CoordinationEventRecord>;
  claimedAtByTaskOwner: ReadonlyMap<string, string>;
  lastActivityByTaskOwner: ReadonlyMap<string, string>;
  blockedAtByTask: ReadonlyMap<string, string>;
}): AgentCoordinationResponse {
  const {
    now,
    staleAfterHours,
    actors,
    tasks,
    latestEventByActor,
    claimedAtByTaskOwner,
    lastActivityByTaskOwner,
    blockedAtByTask,
  } = options;

  const staleThresholdSeconds = staleAfterHours * 3600;
  const { chains: waitingChains, blockedTaskIds } = buildWaitingChains(tasks, now, blockedAtByTask);

  // Collect all agent actors: registered agents + any agent holding a visible claim.
  const actorMap = new Map<string, string>();
  for (const a of actors) {
    if (a.id.startsWith("agent:")) {
      actorMap.set(a.id, a.name.trim() !== "" ? a.name : a.id.slice("agent:".length));
    }
  }
  for (const t of tasks) {
    if (
      (t.state === "claimed" || t.state === "blocked") &&
      t.lease_owner !== null &&
      t.lease_owner.startsWith("agent:") &&
      !actorMap.has(t.lease_owner)
    ) {
      actorMap.set(t.lease_owner, t.lease_owner.slice("agent:".length));
    }
  }

  const claimedByAgent = new Map<string, ClaimedTaskSnapshot[]>();
  const staleClaims: ClaimedTaskSnapshot[] = [];

  for (const task of tasks) {
    if (task.state !== "claimed" && task.state !== "blocked") continue;
    if (task.lease_owner === null) continue;
    if (!task.lease_owner.startsWith("agent:")) continue;

    const owner = task.lease_owner;
    const key = `${task.id}\0${owner}`;
    const claimedAt = claimedAtByTaskOwner.get(key) ?? task.updated_at;
    const lastActivityAt = maxIso(claimedAt, lastActivityByTaskOwner.get(key));
    const inactivitySeconds = secondsBetween(lastActivityAt, now);
    const leaseExpired = task.lease_until !== null && now > task.lease_until;
    const inactive = inactivitySeconds >= staleThresholdSeconds;
    const isStale = inactive || leaseExpired;
    const staleReason: StaleReason | undefined = inactive
      ? "inactivity"
      : leaseExpired
        ? "lease_expired"
        : undefined;

    const snapshot: ClaimedTaskSnapshot = {
      id: task.id,
      short_id: taskShortId(task.id),
      title: task.title,
      state: task.state,
      priority: task.priority,
      lease_owner: owner,
      lease_until: task.lease_until,
      claimed_at: claimedAt,
      last_activity_at: lastActivityAt,
      inactivity_seconds: inactivitySeconds,
      is_stale: isStale,
      version: task.version,
    };
    if (task.project !== undefined) snapshot.project = task.project;
    if (staleReason !== undefined) snapshot.stale_reason = staleReason;

    let list = claimedByAgent.get(owner);
    if (!list) {
      list = [];
      claimedByAgent.set(owner, list);
    }
    list.push(snapshot);
    if (isStale) staleClaims.push(snapshot);
  }

  for (const list of claimedByAgent.values()) {
    list.sort((a, b) => {
      if (a.is_stale !== b.is_stale) return a.is_stale ? -1 : 1;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  staleClaims.sort((a, b) => {
    if (b.inactivity_seconds !== a.inactivity_seconds) {
      return b.inactivity_seconds - a.inactivity_seconds;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // Compute waiting_on_count per agent over visible unfinished tasks.
  const waitingTaskIdsByAgent = new Map<string, Set<string>>();
  const recordWaiting = (agentId: string, taskId: string) => {
    let set = waitingTaskIdsByAgent.get(agentId);
    if (!set) {
      set = new Set();
      waitingTaskIdsByAgent.set(agentId, set);
    }
    set.add(taskId);
  };

  for (const task of tasks) {
    if (isFinished(task.state)) continue;
    const owner = task.lease_owner ?? task.assignee;
    if (owner?.startsWith("agent:") && (task.state === "blocked" || blockedTaskIds.has(task.id))) {
      recordWaiting(owner, task.id);
    }
    // An unfinished task created by an agent and assigned to a human represents an agent waiting on a human.
    if (task.created_by.startsWith("agent:") && task.assignee?.startsWith("human:")) {
      recordWaiting(task.created_by, task.blocks ?? task.id);
    }
  }

  const agents: AgentCoordinationItem[] = [];
  for (const [actorId, displayName] of actorMap) {
    const claimed = claimedByAgent.get(actorId) ?? [];
    const waitingCount = waitingTaskIdsByAgent.get(actorId)?.size ?? 0;
    const hasStale = claimed.some((t) => t.is_stale);
    const hasBlocked = claimed.some((t) => t.state === "blocked") || waitingCount > 0;
    const status: AgentCoordinationStatus = hasStale
      ? "stale"
      : hasBlocked
        ? "blocked"
        : claimed.length > 0
          ? "working"
          : "idle";

    const latestEvent = latestEventByActor.get(actorId);
    agents.push({
      actor_id: actorId,
      display_name: displayName,
      status,
      last_activity_at: latestEvent ? latestEvent.at : null,
      last_event_kind: latestEvent ? latestEvent.kind : null,
      last_event_summary: latestEvent
        ? summarizeEvent({
            kind: latestEvent.kind,
            actor: latestEvent.actor,
            payload: JSON.stringify(latestEvent.payload),
            title: latestEvent.title,
          })
        : null,
      claimed_tasks: claimed,
      waiting_on_count: waitingCount,
    });
  }

  agents.sort((a, b) => {
    const statusDiff = AGENT_STATUS_ORDER[a.status] - AGENT_STATUS_ORDER[b.status];
    if (statusDiff !== 0) return statusDiff;
    if (a.last_activity_at !== b.last_activity_at) {
      if (a.last_activity_at === null) return 1;
      if (b.last_activity_at === null) return -1;
      return a.last_activity_at > b.last_activity_at ? -1 : 1;
    }
    return a.actor_id < b.actor_id ? -1 : a.actor_id > b.actor_id ? 1 : 0;
  });

  const activeAgents = agents.filter((a) => a.status !== "idle").length;
  const totalClaimed = agents.reduce((acc, a) => acc + a.claimed_tasks.length, 0);

  return {
    generated_at: now,
    stale_after_hours: staleAfterHours,
    summary: {
      active_agents: activeAgents,
      total_agents: agents.length,
      claimed_tasks: totalClaimed,
      waiting_chains: waitingChains.length,
      stale_claims: staleClaims.length,
    },
    agents,
    stale_claims: staleClaims,
    waiting_chains: waitingChains,
  };
}

interface RawEventRow {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: string;
  title: string | null;
}

export function extractCoordinationEventMaps(events: readonly CoordinationEventRecord[]): {
  latestEventByActor: Map<string, CoordinationEventRecord>;
  claimedAtByTaskOwner: Map<string, string>;
  lastActivityByTaskOwner: Map<string, string>;
  blockedAtByTask: Map<string, string>;
} {
  const latestEventByActor = new Map<string, CoordinationEventRecord>();
  const claimedAtByTaskOwner = new Map<string, string>();
  const lastActivityByTaskOwner = new Map<string, string>();
  const blockedAtByTask = new Map<string, string>();

  // Expect events ordered newest-first (seq DESC), so first match wins.
  for (const ev of events) {
    if (ev.actor?.startsWith("agent:") && !latestEventByActor.has(ev.actor)) {
      latestEventByActor.set(ev.actor, ev);
    }
    if (ev.concept_id !== null) {
      if (ev.actor?.startsWith("agent:")) {
        const key = `${ev.concept_id}\0${ev.actor}`;
        if (!lastActivityByTaskOwner.has(key)) {
          lastActivityByTaskOwner.set(key, ev.at);
        }
      }
      if (ev.kind === "task.claimed" && ev.actor !== null) {
        const key = `${ev.concept_id}\0${ev.actor}`;
        if (!claimedAtByTaskOwner.has(key)) {
          claimedAtByTaskOwner.set(key, ev.at);
        }
      } else if (ev.kind === "task.handed_off" && typeof ev.payload.to_actor === "string") {
        const key = `${ev.concept_id}\0${ev.payload.to_actor}`;
        if (!claimedAtByTaskOwner.has(key)) {
          claimedAtByTaskOwner.set(key, ev.at);
        }
        if (!lastActivityByTaskOwner.has(key)) {
          lastActivityByTaskOwner.set(key, ev.at);
        }
      } else if (ev.kind === "task.blocked" && !blockedAtByTask.has(ev.concept_id)) {
        blockedAtByTask.set(ev.concept_id, ev.at);
      }
    }
  }

  return {
    latestEventByActor,
    claimedAtByTaskOwner,
    lastActivityByTaskOwner,
    blockedAtByTask,
  };
}

/**
 * Multi-agent coordination read model: active agents, claimed tasks, stale claims,
 * and cycle-safe waiting_on dependency chains.
 */
export class CoordinationService {
  readonly #storage: Storage;
  readonly #clock: Clock;

  constructor(options: { storage: Storage; clock: Clock }) {
    this.#storage = options.storage;
    this.#clock = options.clock;
  }

  async getAgentCoordination(
    input: AgentCoordinationInput = {},
    options: { acl?: AclView | null } = {},
  ): Promise<AgentCoordinationResponse> {
    const staleAfterHours = clampStaleAfterHours(input.stale_after_hours);
    const projectFilter = normalizeProjectFilter(input.project);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    const now = this.#clock.now();

    return this.#storage.transaction(async (tx) => {
      const visibility = acl ? await loadCurrentAclVisibility(tx, acl) : undefined;
      const bodyRedactor = acl ? await loadCurrentAclBodyRedactor(tx, acl, visibility) : undefined;
      const eventCtx = acl ? await createEventAclContext(tx, acl, visibility) : undefined;

      // If project filter points to a hidden project, return zero tasks/chains while preserving agent list.
      const projectFilterHidden =
        projectFilter !== undefined &&
        visibility !== undefined &&
        !visibility.canReadId(projectFilter);

      const [actorRows, rawTaskRows, depRows] = await Promise.all([
        tx.all<{ id: string; name: string }>(
          "SELECT id, name FROM actors WHERE kind = 'agent' ORDER BY id ASC",
        ),
        projectFilterHidden
          ? Promise.resolve([])
          : tx.all<
              TaskRow & {
                title: string | null;
                version: number;
                created_at: string;
                updated_at: string;
              }
            >(
              `SELECT t.*, c.title, c.version, c.created_at, c.updated_at
               FROM tasks t
               JOIN concepts c ON c.id = t.concept_id
               WHERE c.status <> 'archived'`,
            ),
        projectFilterHidden
          ? Promise.resolve([])
          : tx.all<{ task_id: string; depends_on: string }>(
              "SELECT task_id, depends_on FROM task_deps ORDER BY task_id ASC, depends_on ASC",
            ),
      ]);

      const depsByTask = new Map<string, string[]>();
      for (const dep of depRows) {
        let list = depsByTask.get(dep.task_id);
        if (!list) {
          list = [];
          depsByTask.set(dep.task_id, list);
        }
        list.push(dep.depends_on);
      }

      const visibleTasks: CoordinationTaskRecord[] = [];
      for (const row of rawTaskRows) {
        if (projectFilter !== undefined && row.project_id !== projectFilter) continue;
        if (acl !== null && !canReadTask(acl, row.concept_id, row.project_id)) continue;

        const isReadOnly =
          bodyRedactor !== undefined &&
          acl !== null &&
          !acl.canWrite(row.concept_id) &&
          (row.project_id === null || !acl.canWrite(row.project_id));
        const rawTitle = row.title ?? row.concept_id;
        const title = isReadOnly && bodyRedactor ? bodyRedactor.redactText(rawTitle) : rawTitle;
        const deps = (depsByTask.get(row.concept_id) ?? []).filter(
          (depId) => visibility === undefined || visibility.canReadId(depId),
        );
        const blocks =
          row.blocks !== null && (visibility === undefined || visibility.canReadId(row.blocks))
            ? row.blocks
            : null;
        const project =
          row.project_id !== null &&
          (visibility === undefined || visibility.canReadId(row.project_id))
            ? row.project_id
            : undefined;

        // Keep expired claims as 'claimed' with lease_owner intact so stale_reason = "lease_expired" surfaces.
        const rec: CoordinationTaskRecord = {
          id: row.concept_id,
          title,
          state: row.state,
          priority: row.priority,
          assignee: row.assignee,
          created_by: row.created_by,
          lease_owner: row.lease_owner,
          lease_until: row.lease_until,
          blocks,
          depends_on: deps,
          version: row.version,
          created_at: row.created_at,
          updated_at: row.updated_at,
        };
        if (project !== undefined) rec.project = project;
        visibleTasks.push(rec);
      }

      // Query relevant events newest-first for visible tasks and agent actors.
      const agentIds = new Set<string>(actorRows.map((a) => a.id));
      for (const t of visibleTasks) {
        if (t.lease_owner?.startsWith("agent:")) {
          agentIds.add(t.lease_owner);
        }
      }
      const relevantTaskIds = visibleTasks.filter((t) => !isFinished(t.state)).map((t) => t.id);

      const conditions: string[] = [];
      const params: SqlValue[] = [];
      if (agentIds.size > 0) {
        const list = [...agentIds];
        conditions.push(`e.actor IN (${list.map(() => "?").join(", ")})`);
        params.push(...list);
      }
      if (relevantTaskIds.length > 0) {
        conditions.push(`e.concept_id IN (${relevantTaskIds.map(() => "?").join(", ")})`);
        params.push(...relevantTaskIds);
      }

      const visibleEvents: CoordinationEventRecord[] = [];
      if (conditions.length > 0) {
        const rawEvents = await tx.all<RawEventRow>(
          `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload, c.title
           FROM events e
           LEFT JOIN concepts c ON c.id = e.concept_id
           WHERE ${conditions.join(" OR ")}
           ORDER BY e.seq DESC
           LIMIT 2000`,
          params,
        );
        for (const row of rawEvents) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(row.payload) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          if (eventCtx !== undefined) {
            const sanitized = await eventCtx.sanitizeEventPayload(row.kind, row.concept_id, parsed);
            if (sanitized === undefined) continue;
            parsed = sanitized;
          }
          visibleEvents.push({
            seq: row.seq,
            at: row.at,
            actor: row.actor,
            kind: row.kind,
            concept_id: row.concept_id,
            payload: parsed,
            title: row.title,
          });
        }
      }

      const eventMaps = extractCoordinationEventMaps(visibleEvents);

      return buildAgentCoordinationSnapshot({
        now,
        staleAfterHours,
        actors: actorRows,
        tasks: visibleTasks,
        ...eventMaps,
      });
    });
  }
}
