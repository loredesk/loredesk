import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { IconClockAlert, IconMenu, IconMoon, IconSun } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { useMobileNav } from "../components/MobileNavContext.js";
import { deriveUnifiedAgentStatuses, type UnifiedAgentStatus } from "../lib/agent-status.js";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import { agentsHref, navigateTo, tasksHref } from "../lib/router.js";
import type {
  ActorSummary,
  AgentCoordinationItem,
  AgentCoordinationResponse,
  AgentCoordinationStatus,
  ClaimedTaskSnapshot,
  TaskListItem,
  WaitingChain,
} from "../lib/types.js";

const COORDINATION_SSE_TYPES = [
  "task.claimed",
  "task.released",
  "task.reopened",
  "task.handed_off",
  "task.blocked",
  "task.unblocked",
  "task.done",
  "task.assigned",
  "task.commented",
  "concept.written",
];

const STALE_HOUR_OPTIONS = [1, 2, 4, 8, 24] as const;

type AgentsView = "overview" | "chains";
type AgentStatusFilter = "all" | AgentCoordinationStatus;
type ChainFilter = "all" | "human" | "agent";
type ChainLayout = "flow" | "list";
type SseConnectionState = "connected" | "reconnecting" | "offline";

interface OpenHandoffState {
  taskId: string;
  shortId: string;
  capturedOwner: string | null;
  capturedVersion: number;
  target: string;
  note: string;
  submitting: boolean;
  conflict: {
    message: string;
    currentOwner: string | null;
    currentVersion: number | null;
  } | null;
  error: string | null;
}

interface ToastState {
  message: string;
  undo?: {
    taskId: string;
    previousOwner: string;
  };
}

export interface AgentsPageProps {
  api: ApiClient;
  initialView?: AgentsView;
  initialAgent?: string;
  initialStaleHours?: number;
  readOnly?: boolean;
  isDark: boolean;
  onToggleTheme: () => void;
  currentActor?: string;
  actors?: readonly ActorSummary[];
  shellTasks?: readonly TaskListItem[];
  onCoordinationChanged?: (snapshot: AgentCoordinationResponse) => void;
}

function fmtDurationSeconds(totalSeconds: number): string {
  const secs = Math.max(0, Math.floor(totalSeconds));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function fmtRelativeIso(iso: string | null, nowIso: string): string {
  if (!iso) return "never";
  const diffSec = Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(iso)) / 1000));
  if (diffSec < 15) return "just now";
  return `${fmtDurationSeconds(diffSec)} ago`;
}

function fmtLeaseRemaining(leaseUntil: string | null, nowIso: string): string {
  if (!leaseUntil) return "no lease expiry";
  const diffSec = Math.floor((Date.parse(leaseUntil) - Date.parse(nowIso)) / 1000);
  if (diffSec <= 0) {
    return `expired ${fmtDurationSeconds(-diffSec)} ago`;
  }
  return `${fmtDurationSeconds(diffSec)} left`;
}

function stripProjectPrefix(project: string): string {
  return project.startsWith("projects/") ? project.slice("projects/".length) : project;
}

function priorityLabel(priority: number): string {
  if (priority === 0) return "P0";
  if (priority === 1) return "P1";
  if (priority === 2) return "P2";
  return "P3";
}

function findClaimedTask(
  snapshot: AgentCoordinationResponse | null,
  taskId: string,
): ClaimedTaskSnapshot | undefined {
  if (!snapshot) return undefined;
  for (const ag of snapshot.agents) {
    const found = ag.claimed_tasks.find((t) => t.id === taskId);
    if (found) return found;
  }
  return undefined;
}

function chainRootKind(
  chain: WaitingChain,
  staleTaskIds: ReadonlySet<string>,
): "human" | "stale" | "agent" {
  if (chain.root_owner_kind === "human") return "human";
  if (staleTaskIds.has(chain.root_blocker_id)) return "stale";
  return "agent";
}

function chainRootLabel(chain: WaitingChain, staleTaskIds: ReadonlySet<string>): string {
  const kind = chainRootKind(chain, staleTaskIds);
  if (kind === "human") {
    return `Blocked on ${chain.root_owner ?? "human"}`;
  }
  if (kind === "stale") {
    return `Stale claim · ${chain.root_owner ?? "agent"}`;
  }
  return chain.root_owner ? `Blocked on ${chain.root_owner}` : "Unassigned root blocker";
}

export function AgentsPage({
  api,
  initialView = "overview",
  initialAgent,
  initialStaleHours = 2,
  readOnly = false,
  isDark,
  onToggleTheme,
  currentActor,
  actors = [],
  shellTasks = [],
  onCoordinationChanged,
}: AgentsPageProps) {
  const mobileNav = useMobileNav();

  const [view, setView] = useState<AgentsView>(initialView);
  const [staleHours, setStaleHours] = useState<number>(initialStaleHours);
  const [agentQueryFilter, setAgentQueryFilter] = useState<string | undefined>(initialAgent);
  const [statusFilter, setStatusFilter] = useState<AgentStatusFilter>("all");
  const [chainFilter, setChainFilter] = useState<ChainFilter>("all");
  const [chainLayout, setChainLayout] = useState<ChainLayout>("flow");

  const [data, setData] = useState<AgentCoordinationResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sseState, setSseState] = useState<SseConnectionState>("reconnecting");
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncSource, setSyncSource] = useState<"sse" | "poll">("sse");

  const [handoff, setHandoff] = useState<OpenHandoffState | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [undoSubmitting, setUndoSubmitting] = useState(false);

  const handoffRef = useRef<OpenHandoffState | null>(null);
  handoffRef.current = handoff;
  const staleHoursRef = useRef(staleHours);
  staleHoursRef.current = staleHours;
  const selfMutatingRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Sync URL query params into local state when route props change (e.g. sidebar link clicks).
  useEffect(() => {
    setView(initialView);
  }, [initialView]);

  useEffect(() => {
    setAgentQueryFilter(initialAgent);
  }, [initialAgent]);

  useEffect(() => {
    setStaleHours(initialStaleHours);
  }, [initialStaleHours]);

  const showToast = useCallback((next: ToastState) => {
    if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
    setToast(next);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
    }, 8000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const fetchSnapshot = useCallback(
    async (opts?: { hours?: number; source?: "sse" | "poll"; silent?: boolean }) => {
      const hours = opts?.hours ?? staleHoursRef.current;
      if (!opts?.silent) setLoading((prev) => (data === null ? true : prev));
      try {
        const snapshot = await api.getAgentCoordination({ stale_after_hours: hours });
        setData(snapshot);
        setLoadError(null);
        setLastSyncedAt(snapshot.generated_at);
        if (opts?.source) setSyncSource(opts.source);
        onCoordinationChanged?.(snapshot);

        // If an inline handoff panel is open and the task changed externally, surface inline conflict immediately!
        const openPanel = handoffRef.current;
        if (openPanel && !openPanel.submitting && !selfMutatingRef.current) {
          const latest = findClaimedTask(snapshot, openPanel.taskId);
          if (!latest) {
            setHandoff((cur) => {
              if (!cur || cur.taskId !== openPanel.taskId) return cur;
              return {
                ...cur,
                conflict: {
                  message:
                    "Claim changed externally — task is no longer claimed. Refresh before retrying.",
                  currentOwner: null,
                  currentVersion: null,
                },
              };
            });
          } else if (
            latest.lease_owner !== openPanel.capturedOwner ||
            latest.version !== openPanel.capturedVersion
          ) {
            setHandoff((cur) => {
              if (!cur || cur.taskId !== openPanel.taskId) return cur;
              return {
                ...cur,
                conflict: {
                  message: `Claim changed — now held by ${latest.lease_owner} (v${latest.version}). Refresh before retrying.`,
                  currentOwner: latest.lease_owner,
                  currentVersion: latest.version,
                },
              };
            });
          }
        }
      } catch (err: unknown) {
        if (!opts?.silent || data === null) {
          setLoadError(
            formatApiError(err, { fallback: "Could not load agent coordination state." }),
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [api, data, onCoordinationChanged],
  );

  useEffect(() => {
    void fetchSnapshot({ hours: staleHours, source: "sse" });
  }, [api, staleHours]);

  // Live SSE subscription with 150ms debounce, reconnect backoff, and 15s offline fallback polling.
  useEffect(() => {
    let disposed = false;
    let unsub: (() => void) | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let attempts = 0;

    const clearPoll = () => {
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    };

    const startFallbackPoll = () => {
      if (pollTimer !== undefined) return;
      pollTimer = setInterval(() => {
        if (!disposed) {
          void fetchSnapshot({ source: "poll", silent: true });
        }
      }, 15_000);
    };

    const scheduleRefresh = () => {
      if (disposed) return;
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!disposed) {
          void fetchSnapshot({ source: "sse", silent: true });
        }
      }, 150);
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      attempts += 1;
      if (attempts >= 3) {
        setSseState("offline");
        startFallbackPoll();
      } else {
        setSseState("reconnecting");
      }
      const delayMs = Math.min(1000 * 2 ** (attempts - 1), 15_000);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (!disposed) connect();
      }, delayMs);
    };

    const connect = () => {
      if (disposed) return;
      unsub?.();
      unsub = api.subscribeEvents({
        types: COORDINATION_SSE_TYPES,
        onOpen: () => {
          if (disposed) return;
          attempts = 0;
          clearPoll();
          setSseState("connected");
        },
        onEvent: () => {
          scheduleRefresh();
        },
        onClose: () => {
          scheduleReconnect();
        },
        onError: () => {
          scheduleReconnect();
        },
      });
    };

    connect();

    return () => {
      disposed = true;
      unsub?.();
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      clearPoll();
    };
  }, [api, fetchSnapshot]);

  const updateUrl = useCallback(
    (next: { view?: AgentsView; agent?: string | undefined; staleHours?: number }) => {
      const nextView = next.view ?? view;
      const nextAgent = "agent" in next ? next.agent : agentQueryFilter;
      const nextHours = next.staleHours ?? staleHours;
      navigateTo(
        agentsHref({
          view: nextView,
          ...(nextAgent ? { agent: nextAgent } : {}),
          staleHours: nextHours,
        }),
        true,
      );
    },
    [view, agentQueryFilter, staleHours],
  );

  const handleViewChange = (nextView: AgentsView) => {
    setView(nextView);
    updateUrl({ view: nextView });
  };

  const handleStaleHoursChange = (nextHours: number) => {
    setStaleHours(nextHours);
    updateUrl({ staleHours: nextHours });
  };

  const handleClearAgentFilter = () => {
    setAgentQueryFilter(undefined);
    updateUrl({ agent: undefined });
  };

  const openHandoffPanel = (task: ClaimedTaskSnapshot) => {
    if (readOnly) return;
    if (handoff?.taskId === task.id) {
      setHandoff(null);
      return;
    }
    const otherAgents = (data?.agents ?? []).filter((a) => a.actor_id !== task.lease_owner);
    const defaultTarget = otherAgents[0]?.actor_id ?? "__release__";
    setHandoff({
      taskId: task.id,
      shortId: task.short_id,
      capturedOwner: task.lease_owner,
      capturedVersion: task.version,
      target: defaultTarget,
      note: "",
      submitting: false,
      conflict: null,
      error: null,
    });
  };

  const handleReleaseTask = async (task: ClaimedTaskSnapshot, note?: string) => {
    if (readOnly) return;
    selfMutatingRef.current = true;
    try {
      await api.handoffTask(task.id, {
        action: "release",
        to_actor: null,
        expected_lease_owner: task.lease_owner,
        expected_version: task.version,
        ...(note && note.trim() !== "" ? { note: note.trim() } : {}),
      });
      if (handoffRef.current?.taskId === task.id) {
        setHandoff(null);
      }
      showToast({
        message: `Released ${task.short_id} from ${task.lease_owner} back to open queue`,
        undo: { taskId: task.id, previousOwner: task.lease_owner },
      });
      await fetchSnapshot({ source: "sse", silent: true });
    } catch (err: unknown) {
      if (err instanceof ApiError && (err.status === 409 || err.code === "HANDOFF_CONFLICT")) {
        const currentOwner =
          typeof err.details?.current_lease_owner === "string"
            ? err.details.current_lease_owner
            : null;
        const currentVersion =
          typeof err.details?.current_version === "number" ? err.details.current_version : null;
        setHandoff({
          taskId: task.id,
          shortId: task.short_id,
          capturedOwner: task.lease_owner,
          capturedVersion: task.version,
          target: "__release__",
          note: note ?? "",
          submitting: false,
          conflict: {
            message: `Claim changed — now held by ${currentOwner ?? "unassigned"}${currentVersion !== null ? ` (v${currentVersion})` : ""}. Refresh before retrying.`,
            currentOwner,
            currentVersion,
          },
          error: null,
        });
      } else {
        showToast({
          message: formatApiError(err, { fallback: `Could not release ${task.short_id}` }),
        });
      }
    } finally {
      selfMutatingRef.current = false;
    }
  };

  const handleConfirmHandoff = async () => {
    if (!handoff || handoff.submitting || readOnly) return;
    setHandoff((cur) => (cur ? { ...cur, submitting: true, error: null, conflict: null } : cur));
    selfMutatingRef.current = true;
    try {
      const isRelease = handoff.target === "__release__";
      const res = await api.handoffTask(handoff.taskId, {
        action: isRelease ? "release" : "reassign",
        to_actor: isRelease ? null : handoff.target,
        expected_lease_owner: handoff.capturedOwner,
        expected_version: handoff.capturedVersion,
        ...(handoff.note.trim() !== "" ? { note: handoff.note.trim() } : {}),
      });
      const prevOwner = res.previous_lease_owner;
      setHandoff(null);
      showToast({
        message: isRelease
          ? `Released ${handoff.shortId} from ${prevOwner ?? "unassigned"} back to open queue`
          : `Handed off ${handoff.shortId} from ${prevOwner ?? "unassigned"} → ${res.lease_owner}`,
        ...(prevOwner ? { undo: { taskId: handoff.taskId, previousOwner: prevOwner } } : {}),
      });
      await fetchSnapshot({ source: "sse", silent: true });
    } catch (err: unknown) {
      if (err instanceof ApiError && (err.status === 409 || err.code === "HANDOFF_CONFLICT")) {
        const currentOwner =
          typeof err.details?.current_lease_owner === "string"
            ? err.details.current_lease_owner
            : null;
        const currentVersion =
          typeof err.details?.current_version === "number" ? err.details.current_version : null;
        setHandoff((cur) =>
          cur
            ? {
                ...cur,
                submitting: false,
                conflict: {
                  message: `Claim changed — now held by ${currentOwner ?? "unassigned"}${currentVersion !== null ? ` (v${currentVersion})` : ""}. Refresh before retrying.`,
                  currentOwner,
                  currentVersion,
                },
              }
            : cur,
        );
      } else {
        setHandoff((cur) =>
          cur
            ? {
                ...cur,
                submitting: false,
                error: formatApiError(err, { fallback: "Handoff failed." }),
              }
            : cur,
        );
      }
    } finally {
      selfMutatingRef.current = false;
    }
  };

  const handleRefreshConflict = async () => {
    if (!handoff) return;
    const taskId = handoff.taskId;
    try {
      const snapshot = await api.getAgentCoordination({ stale_after_hours: staleHours });
      setData(snapshot);
      setLastSyncedAt(snapshot.generated_at);
      onCoordinationChanged?.(snapshot);
      const updatedTask = findClaimedTask(snapshot, taskId);
      if (!updatedTask) {
        setHandoff(null);
        showToast({ message: `Refreshed — ${handoff.shortId} is no longer claimed.` });
      } else {
        const otherAgents = snapshot.agents.filter((a) => a.actor_id !== updatedTask.lease_owner);
        setHandoff((cur) =>
          cur
            ? {
                ...cur,
                capturedOwner: updatedTask.lease_owner,
                capturedVersion: updatedTask.version,
                target:
                  cur.target === updatedTask.lease_owner
                    ? (otherAgents[0]?.actor_id ?? "__release__")
                    : cur.target,
                conflict: null,
                error: null,
              }
            : cur,
        );
      }
    } catch (err: unknown) {
      setHandoff((cur) =>
        cur
          ? {
              ...cur,
              error: formatApiError(err, { fallback: "Refresh failed." }),
            }
          : cur,
      );
    }
  };

  const handleUndoToast = async () => {
    if (!toast?.undo || undoSubmitting || readOnly) return;
    const { taskId, previousOwner } = toast.undo;
    setUndoSubmitting(true);
    selfMutatingRef.current = true;
    try {
      await api.handoffTask(taskId, {
        action: "reassign",
        to_actor: previousOwner,
        note: "Undo handoff from /agents",
      });
      setToast(null);
      await fetchSnapshot({ source: "sse", silent: true });
    } catch (err: unknown) {
      showToast({
        message: formatApiError(err, { fallback: "Could not undo handoff." }),
      });
    } finally {
      setUndoSubmitting(false);
      selfMutatingRef.current = false;
    }
  };

  const agents = data?.agents ?? [];
  const staleClaims = data?.stale_claims ?? [];
  const waitingChains = data?.waiting_chains ?? [];
  const summary = data?.summary ?? {
    active_agents: 0,
    total_agents: 0,
    claimed_tasks: 0,
    waiting_chains: 0,
    stale_claims: 0,
  };
  const nowIso = data?.generated_at ?? new Date().toISOString();

  const staleTaskIds = useMemo(() => new Set(staleClaims.map((t) => t.id)), [staleClaims]);

  const distinctProjectsCount = useMemo(() => {
    const projects = new Set<string>();
    for (const ag of agents) {
      for (const t of ag.claimed_tasks) {
        if (t.project) projects.add(t.project);
      }
    }
    return projects.size;
  }, [agents]);

  const unifiedStatuses = useMemo(
    () =>
      deriveUnifiedAgentStatuses({
        coordination: data,
        actors,
        tasks: shellTasks,
        ...(currentActor ? { currentActor } : {}),
      }),
    [data, actors, shellTasks, currentActor],
  );

  const unifiedByActor = useMemo(() => {
    const map = new Map<string, UnifiedAgentStatus>();
    for (const item of unifiedStatuses) {
      map.set(item.actorId, item);
    }
    return map;
  }, [unifiedStatuses]);

  const statusCounts = useMemo(() => {
    const counts = { all: agents.length, stale: 0, working: 0, blocked: 0, idle: 0 };
    for (const ag of agents) {
      const effective = unifiedByActor.get(ag.actor_id)?.status ?? ag.status;
      counts[effective] += 1;
    }
    return counts;
  }, [agents, unifiedByActor]);

  const visibleAgents = useMemo(() => {
    return agents.filter((ag) => {
      if (agentQueryFilter && ag.actor_id !== agentQueryFilter) return false;
      const effective = unifiedByActor.get(ag.actor_id)?.status ?? ag.status;
      if (statusFilter !== "all" && effective !== statusFilter) return false;
      return true;
    });
  }, [agents, agentQueryFilter, statusFilter, unifiedByActor]);

  const humanChainsCount = useMemo(
    () => waitingChains.filter((c) => chainRootKind(c, staleTaskIds) === "human").length,
    [waitingChains, staleTaskIds],
  );

  const visibleChains = useMemo(() => {
    return waitingChains.filter((c) => {
      if (chainFilter === "all") return true;
      const kind = chainRootKind(c, staleTaskIds);
      if (chainFilter === "human") return kind === "human";
      return kind !== "human";
    });
  }, [waitingChains, chainFilter, staleTaskIds]);

  const sseDotClass =
    sseState === "connected"
      ? "agent-dot-working"
      : sseState === "reconnecting"
        ? "agent-dot-blocked"
        : "agent-dot-idle";
  const sseLabel =
    sseState === "connected"
      ? "Live · SSE"
      : sseState === "reconnecting"
        ? "Reconnecting…"
        : "Offline · Polling";

  const firstStale = staleClaims[0];

  return (
    <div class="agents-page" data-testid="agents-page">
      <header class="agents-topbar">
        <div class="agents-topbar-left">
          {mobileNav && (
            <button
              ref={mobileNav.triggerRef}
              type="button"
              class="topbar-menu-btn agents-menu-btn"
              aria-label={mobileNav.isOpen ? "Close navigation menu" : "Open navigation menu"}
              aria-expanded={mobileNav.isOpen}
              aria-controls={mobileNav.drawerId}
              onClick={mobileNav.toggle}
            >
              <IconMenu size={16} />
            </button>
          )}
          <h1 class="agents-page-title">Agents</h1>
          <span
            class="agents-sse-pill"
            data-testid="agents-sse-pill"
            data-state={sseState}
            title="Subscribed to /api/v1/events/stream"
          >
            <span class={`agent-dot ${sseDotClass}`} />
            <span>{sseLabel}</span>
          </span>
        </div>

        <div class="agents-topbar-right">
          <div class="agents-segmented" role="tablist" aria-label="Coordination view">
            <button
              type="button"
              role="tab"
              aria-selected={view === "overview"}
              class={`agents-seg-btn${view === "overview" ? " active" : ""}`}
              data-testid="agents-tab-overview"
              onClick={() => handleViewChange("overview")}
            >
              Overview
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "chains"}
              class={`agents-seg-btn${view === "chains" ? " active" : ""}`}
              data-testid="agents-tab-chains"
              onClick={() => handleViewChange("chains")}
            >
              <span>Waiting chains</span>
              <span class="agents-seg-count">{summary.waiting_chains}</span>
            </button>
          </div>

          <select
            class="agents-select-compact"
            aria-label="Stale claim threshold"
            data-testid="agents-stale-threshold"
            value={String(staleHours)}
            onChange={(e) => handleStaleHoursChange(Number(e.currentTarget.value))}
          >
            {STALE_HOUR_OPTIONS.map((h) => (
              <option key={h} value={String(h)}>
                Stale &gt; {h}h
              </option>
            ))}
          </select>

          <button
            type="button"
            class="agents-icon-btn agents-theme-btn"
            aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
            title={isDark ? "Light theme" : "Dark theme"}
            onClick={onToggleTheme}
          >
            {isDark ? <IconSun size={15} /> : <IconMoon size={15} />}
          </button>
        </div>
      </header>

      <div class="agents-content">
        {loadError && (
          <div class="banner banner-error space-between" role="alert">
            <span>{loadError}</span>
            <button
              type="button"
              class="agents-btn"
              onClick={() => void fetchSnapshot({ hours: staleHours })}
            >
              Retry
            </button>
          </div>
        )}

        {/* 4-card flat Summary Metrics Strip */}
        <section
          class="agents-summary-grid"
          aria-label="Coordination summary"
          data-testid="agents-summary-grid"
        >
          <button
            type="button"
            class="agents-metric-card"
            onClick={() => {
              handleViewChange("overview");
              setStatusFilter("all");
            }}
          >
            <span class="agents-metric-label">Active agents</span>
            <span class="agents-metric-value">
              {summary.active_agents} / {summary.total_agents}
            </span>
            <span class="agents-metric-sub">
              {statusCounts.working} working · {statusCounts.blocked} blocked
            </span>
          </button>

          <button
            type="button"
            class="agents-metric-card"
            onClick={() => {
              handleViewChange("overview");
              setStatusFilter("all");
            }}
          >
            <span class="agents-metric-label">Claimed tasks</span>
            <span class="agents-metric-value">{summary.claimed_tasks}</span>
            <span class="agents-metric-sub">
              {summary.claimed_tasks === 0
                ? "queue ready"
                : distinctProjectsCount > 0
                  ? `across ${distinctProjectsCount} project${distinctProjectsCount === 1 ? "" : "s"}`
                  : "desk-wide"}
            </span>
          </button>

          <button
            type="button"
            class="agents-metric-card"
            data-testid="agents-metric-chains"
            onClick={() => handleViewChange("chains")}
          >
            <span class="agents-metric-label">Waiting chains</span>
            <span class="agents-metric-value">{summary.waiting_chains}</span>
            <span class="agents-metric-sub">{humanChainsCount} blocked on human</span>
          </button>

          <button
            type="button"
            class={`agents-metric-card${summary.stale_claims > 0 ? " metric-warn" : ""}`}
            data-testid="agents-metric-stale"
            onClick={() => {
              handleViewChange("overview");
              setStatusFilter(summary.stale_claims > 0 ? "stale" : "all");
            }}
          >
            <span class="agents-metric-label">Stale claims</span>
            <span class="agents-metric-value">{summary.stale_claims}</span>
            <span class="agents-metric-sub">threshold &gt; {staleHours}h inactivity</span>
          </button>
        </section>

        {/* Conditional Stale Claim Callout Strip */}
        {view === "overview" && firstStale && (
          <section
            class="agents-stale-banner"
            aria-label="Stale claims alert"
            data-testid="agents-stale-banner"
          >
            <div class="agents-stale-banner-left">
              <IconClockAlert size={16} class="agents-stale-icon" />
              <span class="agents-stale-banner-text">
                <strong>
                  {staleClaims.length} stale claim{staleClaims.length > 1 ? "s" : ""} (&gt;{" "}
                  {staleHours}h):
                </strong>{" "}
                <span class="mono">{firstStale.short_id}</span> held by{" "}
                <span class="mono">{firstStale.lease_owner}</span> ·{" "}
                {firstStale.stale_reason === "lease_expired"
                  ? `lease ${fmtLeaseRemaining(firstStale.lease_until, nowIso)}`
                  : `${fmtDurationSeconds(firstStale.inactivity_seconds)} no activity`}
              </span>
            </div>
            {!readOnly && (
              <div class="agents-stale-banner-actions">
                <button
                  type="button"
                  class="agents-btn agents-btn-warn"
                  data-testid="stale-banner-handoff"
                  onClick={() => {
                    setStatusFilter("all");
                    if (agentQueryFilter && agentQueryFilter !== firstStale.lease_owner) {
                      handleClearAgentFilter();
                    }
                    openHandoffPanel(firstStale);
                  }}
                >
                  Handoff
                </button>
                <button
                  type="button"
                  class="agents-btn"
                  data-testid="stale-banner-release"
                  onClick={() => void handleReleaseTask(firstStale)}
                >
                  Release to queue
                </button>
              </div>
            )}
          </section>
        )}

        {loading && data === null ? (
          <div class="agents-empty-card" role="status">
            <p class="agents-empty-title">Loading multi-agent coordination…</p>
          </div>
        ) : view === "overview" ? (
          <section class="agents-view-section" data-testid="agents-view-overview">
            <div class="agents-filter-bar">
              <div class="agents-filter-pills">
                {(
                  [
                    ["all", `All (${statusCounts.all})`],
                    ["stale", `Stale (${statusCounts.stale})`],
                    ["working", `Working (${statusCounts.working})`],
                    ["blocked", `Blocked (${statusCounts.blocked})`],
                    ["idle", `Idle (${statusCounts.idle})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    class={`agents-pill-btn${statusFilter === key ? " active" : ""}`}
                    onClick={() => setStatusFilter(key)}
                  >
                    {label}
                  </button>
                ))}
                {agentQueryFilter && (
                  <button
                    type="button"
                    class="agents-pill-btn active"
                    onClick={handleClearAgentFilter}
                    title="Clear agent filter"
                  >
                    <span class="mono">{agentQueryFilter}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
              </div>
              <span class="agents-sync-meta" data-testid="agents-sync-meta">
                Synced via {syncSource === "sse" ? "SSE" : "poll"} ·{" "}
                {lastSyncedAt ? fmtRelativeIso(lastSyncedAt, nowIso) : "just now"}
              </span>
            </div>

            {agents.length === 0 ? (
              <div class="agents-empty-card" data-testid="agents-empty-overview">
                <p class="agents-empty-title">No active agent claims</p>
                <p class="agents-empty-sub">
                  Live updates stream automatically over SSE as agents claim, hand off, or complete
                  tasks.
                </p>
                <code class="agents-empty-code">loredesk task claim --as agent:assistant</code>
              </div>
            ) : visibleAgents.length === 0 ? (
              <div class="agents-empty-card">
                <p class="agents-empty-title">No agents match this filter</p>
                <button
                  type="button"
                  class="agents-btn"
                  onClick={() => {
                    setStatusFilter("all");
                    if (agentQueryFilter) handleClearAgentFilter();
                  }}
                >
                  Show all agents
                </button>
              </div>
            ) : (
              <div class="agents-list" data-testid="agents-list">
                {visibleAgents.map((ag: AgentCoordinationItem) => {
                  const unified = unifiedByActor.get(ag.actor_id);
                  const effectiveStatus = unified?.status ?? ag.status;
                  const statusLabel =
                    unified?.label ??
                    (ag.status === "stale"
                      ? "Stale claim"
                      : ag.status === "blocked"
                        ? "Blocked"
                        : ag.status === "working"
                          ? "Working"
                          : "Idle");
                  return (
                    <article
                      key={ag.actor_id}
                      class={`agents-card${effectiveStatus === "stale" ? " is-stale" : ""}`}
                      data-testid={`agent-card-${ag.display_name}`}
                    >
                      <div class="agents-card-header">
                        <div class="agents-identity">
                          <span class={`agent-dot agent-dot-${effectiveStatus}`} />
                          <span class="agents-name">{ag.display_name}</span>
                          <span class="agents-actor-chip">{ag.actor_id}</span>
                          <span class={`agents-status-badge status-${effectiveStatus}`}>
                            {statusLabel}
                          </span>
                        </div>
                        <span class="agents-activity">
                          {ag.last_activity_at
                            ? `${fmtRelativeIso(ag.last_activity_at, nowIso)}${ag.last_event_kind ? ` · ${ag.last_event_kind}` : ""}`
                            : "No recorded activity"}
                        </span>
                      </div>

                      {unified?.primaryBlocker && (
                        <div
                          class="agent-blocker-row"
                          data-testid={`agent-blocker-${ag.display_name}`}
                        >
                          <span class="muted">Blocked by:</span>
                          <Link
                            href={tasksHref(unified.primaryBlocker.id)}
                            class="agent-blocker-link"
                          >
                            {unified.primaryBlocker.title}
                          </Link>
                          <Link href={tasksHref(unified.primaryBlocker.id)} class="btn btn-sm">
                            Open blocker →
                          </Link>
                        </div>
                      )}

                      {ag.claimed_tasks.length === 0 ? (
                        <div class="agents-idle-row">
                          No active claims
                          {ag.last_activity_at
                            ? ` · Last seen ${fmtRelativeIso(ag.last_activity_at, nowIso)}${ag.last_event_kind ? ` (${ag.last_event_kind})` : ""}`
                            : ""}
                          {!unified?.primaryBlocker && ag.waiting_on_count > 0
                            ? ` · Waiting on ${ag.waiting_on_count} blocker${ag.waiting_on_count === 1 ? "" : "s"}`
                            : ""}
                        </div>
                      ) : (
                        ag.claimed_tasks.map((task) => {
                          const isOpen = handoff?.taskId === task.id;
                          const otherAgents = agents.filter((x) => x.actor_id !== ag.actor_id);
                          return (
                            <div key={task.id} data-testid={`claimed-task-${task.short_id}`}>
                              <div class="agents-task-row">
                                <div class="agents-task-row-main">
                                  <div class="agents-task-row-top">
                                    <span class={`agents-prio-chip prio-${task.priority}`}>
                                      {priorityLabel(task.priority)}
                                    </span>
                                    <Link href={tasksHref(task.id)} class="agents-task-id">
                                      {task.short_id}
                                    </Link>
                                    <Link href={tasksHref(task.id)} class="agents-task-title">
                                      {task.title}
                                    </Link>
                                  </div>
                                  <div class="agents-task-row-meta">
                                    {task.project && (
                                      <span class="agents-project-tag">
                                        {stripProjectPrefix(task.project)}
                                      </span>
                                    )}
                                    {task.is_stale ? (
                                      <span class="agents-stale-tag">
                                        Stale · {fmtDurationSeconds(task.inactivity_seconds)} no
                                        activity ({fmtLeaseRemaining(task.lease_until, nowIso)})
                                      </span>
                                    ) : (
                                      <span>
                                        Lease {fmtLeaseRemaining(task.lease_until, nowIso)} ·
                                        updated {fmtRelativeIso(task.last_activity_at, nowIso)}
                                      </span>
                                    )}
                                    <span class="mono">v{task.version}</span>
                                  </div>
                                </div>

                                {!readOnly && (
                                  <div class="agents-task-row-actions">
                                    <button
                                      type="button"
                                      class={`agents-btn${isOpen ? " agents-btn-primary" : ""}`}
                                      data-testid={`handoff-btn-${task.short_id}`}
                                      onClick={() => openHandoffPanel(task)}
                                    >
                                      Handoff
                                    </button>
                                    <button
                                      type="button"
                                      class="agents-btn"
                                      data-testid={`release-btn-${task.short_id}`}
                                      onClick={() => void handleReleaseTask(task)}
                                    >
                                      Release
                                    </button>
                                  </div>
                                )}
                              </div>

                              {isOpen && handoff && (
                                <div class="agents-handoff-panel" data-testid="handoff-panel">
                                  <div class="agents-handoff-head">
                                    <span>
                                      Atomic handoff · <span class="mono">{task.short_id}</span>
                                    </span>
                                    <span class="agents-handoff-guard">
                                      expected_lease_owner={handoff.capturedOwner ?? "null"} · v
                                      {handoff.capturedVersion}
                                    </span>
                                  </div>

                                  {handoff.conflict && (
                                    <div
                                      class="agents-conflict-banner"
                                      role="alert"
                                      data-testid="handoff-conflict-banner"
                                    >
                                      <span>
                                        <strong>409 HANDOFF_CONFLICT:</strong>{" "}
                                        {handoff.conflict.message}
                                      </span>
                                      <button
                                        type="button"
                                        class="agents-btn"
                                        data-testid="handoff-conflict-refresh"
                                        onClick={() => void handleRefreshConflict()}
                                      >
                                        Refresh
                                      </button>
                                    </div>
                                  )}

                                  {handoff.error && (
                                    <div class="agents-conflict-banner" role="alert">
                                      <span>{handoff.error}</span>
                                    </div>
                                  )}

                                  <div class="agents-handoff-form-row">
                                    <div class="agents-field">
                                      <label
                                        class="agents-field-label"
                                        for={`ho-target-${task.short_id}`}
                                      >
                                        Transfer to
                                      </label>
                                      <select
                                        id={`ho-target-${task.short_id}`}
                                        class="agents-select"
                                        data-testid="handoff-target-select"
                                        value={handoff.target}
                                        disabled={handoff.submitting}
                                        onChange={(e) => {
                                          const val = e.currentTarget.value;
                                          setHandoff((cur) =>
                                            cur ? { ...cur, target: val } : cur,
                                          );
                                        }}
                                      >
                                        {otherAgents.map((other) => (
                                          <option key={other.actor_id} value={other.actor_id}>
                                            {other.actor_id} ({other.status})
                                          </option>
                                        ))}
                                        <option value="__release__">
                                          Unassigned — Release to queue
                                        </option>
                                      </select>
                                    </div>

                                    <div class="agents-field">
                                      <label
                                        class="agents-field-label"
                                        for={`ho-note-${task.short_id}`}
                                      >
                                        Handoff note (optional)
                                      </label>
                                      <input
                                        id={`ho-note-${task.short_id}`}
                                        type="text"
                                        class="agents-input"
                                        data-testid="handoff-note-input"
                                        placeholder="e.g. Pick up benchmark from branch feat/wal-audit"
                                        value={handoff.note}
                                        disabled={handoff.submitting}
                                        onInput={(e) => {
                                          const val = e.currentTarget.value;
                                          setHandoff((cur) => (cur ? { ...cur, note: val } : cur));
                                        }}
                                      />
                                    </div>

                                    <div class="agents-handoff-btns">
                                      <button
                                        type="button"
                                        class="agents-btn agents-btn-primary"
                                        data-testid="handoff-confirm-btn"
                                        disabled={handoff.submitting}
                                        onClick={() => void handleConfirmHandoff()}
                                      >
                                        {handoff.submitting ? "Transferring…" : "Confirm handoff"}
                                      </button>
                                      <button
                                        type="button"
                                        class="agents-btn agents-btn-ghost"
                                        data-testid="handoff-cancel-btn"
                                        disabled={handoff.submitting}
                                        onClick={() => setHandoff(null)}
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : (
          <section class="agents-view-section" data-testid="agents-view-chains">
            <div class="agents-filter-bar">
              <div class="agents-filter-pills">
                {(
                  [
                    ["all", `All chains (${waitingChains.length})`],
                    ["human", `Blocked on human (${humanChainsCount})`],
                    ["agent", `Agent / Stale (${waitingChains.length - humanChainsCount})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    class={`agents-pill-btn${chainFilter === key ? " active" : ""}`}
                    onClick={() => setChainFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div class="agents-segmented">
                <button
                  type="button"
                  class={`agents-seg-btn${chainLayout === "flow" ? " active" : ""}`}
                  data-testid="chains-layout-flow"
                  onClick={() => setChainLayout("flow")}
                >
                  Flow
                </button>
                <button
                  type="button"
                  class={`agents-seg-btn${chainLayout === "list" ? " active" : ""}`}
                  data-testid="chains-layout-list"
                  onClick={() => setChainLayout("list")}
                >
                  Compact list
                </button>
              </div>
            </div>

            {waitingChains.length === 0 ? (
              <div class="agents-empty-card" data-testid="agents-empty-chains">
                <p class="agents-empty-title">No blocked dependency chains</p>
                <p class="agents-empty-sub">
                  All open tasks are either ready to claim or already in progress.
                </p>
              </div>
            ) : visibleChains.length === 0 ? (
              <div class="agents-empty-card">
                <p class="agents-empty-title">No waiting chains match this filter</p>
                <button type="button" class="agents-btn" onClick={() => setChainFilter("all")}>
                  Show all chains
                </button>
              </div>
            ) : (
              <div class="agents-chains-list" data-testid="agents-chains-list">
                {visibleChains.map((chain) => {
                  const rKind = chainRootKind(chain, staleTaskIds);
                  const rootPillClass =
                    rKind === "human"
                      ? "root-human"
                      : rKind === "stale"
                        ? "root-stale"
                        : "root-agent";
                  const nodeRootClass =
                    rKind === "human"
                      ? "node-root-human"
                      : rKind === "stale"
                        ? "node-root-stale"
                        : "node-root-agent";
                  return (
                    <article
                      key={chain.chain_id}
                      class="agents-chain-card"
                      data-testid={`chain-card-${chain.chain_id}`}
                    >
                      <div class="agents-chain-header">
                        <div class="agents-chain-header-left">
                          <span class={`agents-root-pill ${rootPillClass}`}>
                            {chainRootLabel(chain, staleTaskIds)}
                          </span>
                          <span class="agents-chain-meta">
                            {chain.total_blocked_tasks} downstream · waiting{" "}
                            {fmtDurationSeconds(chain.oldest_wait_seconds)}
                            {chain.has_cycle ? " · cycle detected" : ""}
                          </span>
                        </div>
                        <Link href={tasksHref(chain.root_blocker_id)} class="agents-btn">
                          Open blocker ↗
                        </Link>
                      </div>

                      {chainLayout === "flow" ? (
                        <div class="agents-chain-flow">
                          {chain.nodes.map((node, idx) => {
                            const role =
                              idx === 0
                                ? rKind === "stale"
                                  ? "Stale blocker"
                                  : "Root blocker"
                                : idx === 1
                                  ? "Waiting task"
                                  : "Downstream";
                            return (
                              <div
                                key={node.id}
                                class={idx === 0 ? "agents-chain-step-root" : "agents-chain-step"}
                              >
                                {idx > 0 && (
                                  <div class="agents-chain-connector">
                                    <span class="agents-chain-connector-label">
                                      {node.relation}
                                    </span>
                                    <div class="agents-chain-connector-line" />
                                  </div>
                                )}
                                <div
                                  class={`agents-chain-node${idx === 0 ? ` ${nodeRootClass}` : ""}`}
                                >
                                  <div class="agents-chain-node-top">
                                    <Link href={tasksHref(node.id)} class="agents-task-id">
                                      {node.short_id}
                                    </Link>
                                    <span class="agents-node-role">{role}</span>
                                  </div>
                                  <Link href={tasksHref(node.id)} class="agents-chain-node-title">
                                    {node.title}
                                  </Link>
                                  <div class="agents-chain-node-foot">
                                    <span class="mono">{node.owner ?? "unassigned"}</span>
                                    <span>{node.state}</span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div class="agents-chain-compact-list">
                          {chain.nodes.map((node, idx) => (
                            <div key={node.id} class="agents-chain-compact-row">
                              <span class="mono agents-compact-rel">
                                {idx === 0 ? "ROOT" : `→ ${node.relation}`}
                              </span>
                              <Link href={tasksHref(node.id)} class="agents-task-id">
                                {node.short_id}
                              </Link>
                              <Link href={tasksHref(node.id)} class="agents-compact-title">
                                {node.title}
                              </Link>
                              <span class="agents-actor-chip">{node.owner ?? "unassigned"}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {toast && (
        <div class="agents-toast" role="status" aria-live="polite" data-testid="agents-toast">
          <span>{toast.message}</span>
          <div class="agents-toast-actions">
            {toast.undo && !readOnly && (
              <button
                type="button"
                class="agents-btn"
                data-testid="agents-toast-undo"
                disabled={undoSubmitting}
                onClick={() => void handleUndoToast()}
              >
                {undoSubmitting ? "Undoing…" : "Undo"}
              </button>
            )}
            <button
              type="button"
              class="agents-btn agents-btn-ghost"
              aria-label="Dismiss notification"
              onClick={() => setToast(null)}
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
