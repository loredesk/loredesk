import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { IconClockAlert } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { Markdown } from "../components/Markdown.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import {
  formatClockTime,
  formatDueDate,
  formatListTime,
  isValidActorId,
  shortPriorityLabel,
  shortTaskId,
  stripActorPrefix,
} from "../lib/format.js";
import { conceptHref, navigateTo, projectHref, tasksHref } from "../lib/router.js";
import type {
  ActorSummary,
  Concept,
  EventItem,
  ProjectSummary,
  TaskListItem,
} from "../lib/types.js";

export interface MyTasksPageProps {
  api: ApiClient;
  deskName?: string;
  selectedId?: string;
  readOnly?: boolean;
  onTasksChanged?: () => void;
}

type TaskTab = "needs_you" | "waiting_on_agents" | "created_by_me" | "done" | "all";

interface LinkedConceptMeta {
  id: string;
  version?: number;
  status?: string;
}

function isActiveTask(t: TaskListItem): boolean {
  return t.state === "open" || t.state === "claimed" || t.state === "blocked";
}

function isFinishedTask(t: TaskListItem): boolean {
  return t.state === "done" || t.state === "cancelled";
}

function extractDecisionOptions(extra?: Record<string, unknown>): string[] {
  if (!extra) return ["Approve", "Decline"];
  const raw = extra.options ?? extra.choices ?? extra.decisions;
  if (!Array.isArray(raw)) return ["Approve", "Decline"];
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
  return parsed.length > 0 ? parsed : ["Approve", "Decline"];
}

function capitalize(str: string): string {
  if (!str) return str;
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function describeEvent(ev: EventItem): string {
  const payload = ev.payload;
  switch (ev.kind) {
    case "task.created": {
      const blocks = typeof payload.blocks === "string" ? shortTaskId(payload.blocks) : undefined;
      return blocks ? `created this task and blocked ${blocks}` : "created this task";
    }
    case "task.assigned": {
      const assignee = typeof payload.assignee === "string" ? payload.assignee : "";
      return assignee ? `assigned to ${assignee}` : "updated assignee";
    }
    case "task.claimed":
      return "claimed this task";
    case "task.released":
      return "released claim back to open";
    case "task.blocked":
      return "marked this task blocked";
    case "task.unblocked":
      return "unblocked this task";
    case "task.commented": {
      const text = typeof payload.comment === "string" ? payload.comment : "";
      return text ? `commented: ${text}` : "posted a comment";
    }
    case "task.done":
      return "marked this task done";
    case "task.cancelled":
      return "cancelled this task";
    case "task.ready":
      return "task became ready";
    default:
      return ev.kind.replace(/\./g, " ");
  }
}

function priorityPillInfo(t: TaskListItem): { label: string; cls: string } {
  if (t.priority === 0) return { label: "Urgent", cls: "badge badge-urgent" };
  if (t.priority === 1) return { label: "High", cls: "badge badge-high" };
  if (t.kind && t.kind.toLowerCase() !== "task") {
    return { label: capitalize(t.kind), cls: "badge badge-review" };
  }
  return { label: shortPriorityLabel(t.priority), cls: "badge badge-neutral" };
}

export function MyTasksPage({
  api,
  deskName = "Loredesk",
  selectedId,
  readOnly = false,
  onTasksChanged,
}: MyTasksPageProps) {
  const [tab, setTab] = useState<TaskTab>(readOnly ? "all" : "needs_you");
  const [allTasks, setAllTasks] = useState<TaskListItem[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [actors, setActors] = useState<ActorSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [answerSent, setAnswerSent] = useState(false);

  const [activeId, setActiveId] = useState<string | undefined>(selectedId);
  const [taskConcept, setTaskConcept] = useState<Concept | null>(null);
  const [linkedMeta, setLinkedMeta] = useState<LinkedConceptMeta[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);

  const [selectedOption, setSelectedOption] = useState<string>("Approve");
  const [noteText, setNoteText] = useState("");
  const [commentText, setCommentText] = useState("");
  const [showReassign, setShowReassign] = useState(false);
  const [reassignTo, setReassignTo] = useState("");
  const [busy, setBusy] = useState(false);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    setError(null);
    setLoadError(null);
    try {
      const [tasksRes, actorsRes, projectsRes] = await Promise.all([
        api.listTasks({ limit: 500 }),
        api.listActors(),
        api.listProjects(),
      ]);
      setAllTasks(tasksRes.tasks);
      setActors(actorsRes.actors);
      setProjects(projectsRes.projects);
    } catch (err: unknown) {
      setLoadError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const needsYouTasks = useMemo(
    () => allTasks.filter((t) => t.assignee === api.actor && isActiveTask(t)),
    [allTasks, api.actor],
  );

  const waitingOnAgentsTasks = useMemo(
    () =>
      allTasks.filter(
        (t) =>
          t.created_by === api.actor &&
          (t.assignee?.startsWith("agent:") ?? false) &&
          isActiveTask(t),
      ),
    [allTasks, api.actor],
  );

  const createdByMeTasks = useMemo(
    () => allTasks.filter((t) => t.created_by === api.actor),
    [allTasks, api.actor],
  );

  const doneTasks = useMemo(() => allTasks.filter((t) => isFinishedTask(t)), [allTasks]);

  const tabTasks = useMemo(() => {
    switch (tab) {
      case "needs_you":
        return needsYouTasks;
      case "waiting_on_agents":
        return waitingOnAgentsTasks;
      case "created_by_me":
        return createdByMeTasks;
      case "done":
        return doneTasks;
      case "all":
        return allTasks;
    }
  }, [tab, needsYouTasks, waitingOnAgentsTasks, createdByMeTasks, doneTasks, allTasks]);

  // Keep active selection coherent with URL selectedId and current tab
  useEffect(() => {
    if (selectedId) {
      setActiveId(selectedId);
      const found = allTasks.find((t) => t.id === selectedId);
      if (found && !tabTasks.some((t) => t.id === selectedId)) {
        if (found.assignee === api.actor && isActiveTask(found)) setTab("needs_you");
        else if (isFinishedTask(found)) setTab("done");
        else if (
          found.created_by === api.actor &&
          (found.assignee?.startsWith("agent:") ?? false) &&
          isActiveTask(found)
        ) {
          setTab("waiting_on_agents");
        } else if (found.created_by === api.actor) setTab("created_by_me");
        else setTab("all");
      }
    }
  }, [selectedId, allTasks, api.actor, tabTasks]);

  useEffect(() => {
    if (allTasks.length === 0) return;
    setActiveId((prev) => {
      if (prev && tabTasks.some((t) => t.id === prev)) return prev;
      if (prev && allTasks.some((t) => t.id === prev) && selectedId === prev) return prev;
      return tabTasks[0]?.id;
    });
  }, [tabTasks, allTasks, selectedId]);

  const selectedTask = allTasks.find((t) => t.id === activeId);

  const projectMap = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const taskMap = useMemo(() => {
    const map = new Map<string, TaskListItem>();
    for (const t of allTasks) map.set(t.id, t);
    return map;
  }, [allTasks]);

  const decisionOptions = useMemo(
    () => extractDecisionOptions(taskConcept?.extra),
    [taskConcept?.extra],
  );

  // Load selected task concept (links + extra) and activity events
  useEffect(() => {
    if (!selectedTask) {
      setTaskConcept(null);
      setLinkedMeta([]);
      setEvents([]);
      return;
    }
    setReassignTo(selectedTask.assignee ?? "");
    setShowReassign(false);
    setEventsError(null);
    let alive = true;

    api
      .listEvents({ concept_id: selectedTask.id, limit: 50 })
      .then((res) => {
        if (alive) setEvents([...res.events].reverse());
      })
      .catch((err: unknown) => {
        if (alive) {
          setEvents([]);
          setEventsError(formatApiError(err, { includeCode: true }));
        }
      });

    api
      .readConcept(selectedTask.id)
      .then((concept) => {
        if (!alive) return;
        setTaskConcept(concept);
        const opts = extractDecisionOptions(concept.extra);
        setSelectedOption(opts[0] ?? "Approve");

        const links = [...new Set(concept.links)].filter(
          (id) => id !== selectedTask.id && id !== selectedTask.project,
        );
        if (links.length === 0) {
          setLinkedMeta([]);
          return;
        }
        setLinkedMeta(links.map((id) => ({ id })));
        void Promise.all(
          links.slice(0, 12).map(async (id): Promise<LinkedConceptMeta> => {
            try {
              const target = await api.readConcept(id);
              return { id, version: target.version, status: target.status };
            } catch {
              return { id };
            }
          }),
        ).then((meta) => {
          if (alive) setLinkedMeta(meta);
        });
      })
      .catch(() => {
        if (alive) {
          setTaskConcept(null);
          setLinkedMeta([]);
          setSelectedOption("Approve");
        }
      });

    return () => {
      alive = false;
    };
  }, [api, selectedTask?.id, selectedTask?.updated_at]);

  const selectTask = (id: string) => {
    setActiveId(id);
    setNotice(null);
    setAnswerSent(false);
    setError(null);
    setNoteText("");
    setShowReassign(false);
    navigateTo(tasksHref(id), true);
  };

  const formatErr = (err: unknown): string => formatApiError(err, { includeCode: true });

  const isAssignedToOther =
    selectedTask !== undefined &&
    selectedTask.assignee !== undefined &&
    selectedTask.assignee !== api.actor;

  const isClaimedByOther =
    selectedTask !== undefined &&
    selectedTask.state === "claimed" &&
    selectedTask.lease_owner !== undefined &&
    selectedTask.lease_owner !== api.actor;

  const isClaimedByMe =
    selectedTask !== undefined &&
    selectedTask.state === "claimed" &&
    selectedTask.lease_owner === api.actor;

  const isFinished = selectedTask !== undefined && isFinishedTask(selectedTask);

  const canClaim =
    selectedTask !== undefined &&
    selectedTask.state === "open" &&
    selectedTask.ready &&
    !isAssignedToOther;

  const canCompleteOrCancel =
    selectedTask !== undefined && !isFinished && !isAssignedToOther && !isClaimedByOther;

  const canSubmitDecision =
    selectedTask !== undefined &&
    canCompleteOrCancel &&
    selectedTask.state !== "blocked" &&
    selectedTask.ready &&
    (selectedOption.trim() !== "" || noteText.trim() !== "");

  const submitAnswer = async () => {
    if (!selectedTask || !canSubmitDecision || busy) return;
    const note = noteText.trim();
    const chosen = selectedOption.trim();
    const combinedResult = chosen && note ? `${chosen}\n\n${note}` : chosen || note;
    if (!combinedResult) {
      setError("Please select a decision or write a note before sending.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      if (selectedTask.state === "open") {
        await api.claimTask({ id: selectedTask.id });
      }
      const res = await api.updateTask(selectedTask.id, {
        state: "done",
        result: combinedResult,
      });
      setNoteText("");
      setAnswerSent(true);
      setNotice(
        res.unblocked_parent
          ? `Answered ${shortTaskId(selectedTask.id)} and unblocked ${shortTaskId(res.unblocked_parent)}.`
          : `Completed ${shortTaskId(selectedTask.id)}.`,
      );
      await loadTasks();
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAnswerSubmit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    await submitAnswer();
  };

  const handleClaim = async () => {
    if (!selectedTask) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      await api.claimTask({ id: selectedTask.id });
      setNotice(`Claimed ${shortTaskId(selectedTask.id)}.`);
      await loadTasks();
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRelease = async () => {
    if (!selectedTask) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      await api.updateTask(selectedTask.id, { state: "open" });
      setNotice(`Released ${shortTaskId(selectedTask.id)} back to open.`);
      await loadTasks();
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!selectedTask) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      const res = await api.updateTask(selectedTask.id, { state: "cancelled" });
      setNotice(
        res.unblocked_parent
          ? `Cancelled ${shortTaskId(selectedTask.id)} and unblocked ${shortTaskId(res.unblocked_parent)}.`
          : `Cancelled ${shortTaskId(selectedTask.id)}.`,
      );
      await loadTasks();
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const handleComment = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedTask) return;
    const trimmed = commentText.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      await api.updateTask(selectedTask.id, { comment: trimmed });
      setCommentText("");
      setNotice("Comment posted.");
      const ev = await api.listEvents({ concept_id: selectedTask.id, limit: 50 });
      setEvents([...ev.events].reverse());
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReassign = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedTask) return;
    const target = reassignTo.trim();
    if (!isValidActorId(target)) {
      setError("Assignee must be a valid actor id like human:patryk or agent:sales");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      await api.updateTask(selectedTask.id, { reassign: target });
      setShowReassign(false);
      setNotice(`Reassigned ${shortTaskId(selectedTask.id)} to ${target}.`);
      await loadTasks();
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const blockedTask = selectedTask?.blocks ? taskMap.get(selectedTask.blocks) : undefined;
  const projectRecord = selectedTask?.project ? projectMap.get(selectedTask.project) : undefined;
  const tabCountsUnknown = loadError !== null || (loading && allTasks.length === 0);

  return (
    <div class="tasks-page">
      <TopBar
        breadcrumbs={[{ label: deskName, href: "/" }, { label: readOnly ? "Tasks" : "My tasks" }]}
      />

      <div class="tasks-header-band">
        <div class="tasks-title-line">
          <h1 class="page-title">{readOnly ? "Tasks" : "My tasks"}</h1>
          <span class="tasks-subline">
            {loadError
              ? "Tasks unavailable"
              : readOnly
                ? `${allTasks.length} ${allTasks.length === 1 ? "task" : "tasks"}`
                : needsYouTasks.length > 0
                  ? `Agents are waiting for ${needsYouTasks.length} ${needsYouTasks.length === 1 ? "decision" : "decisions"}.`
                  : "No open decisions waiting on you."}
          </span>
        </div>

        <div class="underline-tabs" role="tablist" aria-label="Task views">
          {!readOnly && (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "needs_you"}
                class={`underline-tab${tab === "needs_you" ? " active" : ""}`}
                onClick={() => setTab("needs_you")}
              >
                Needs you{" "}
                <span class="underline-tab-count">
                  {tabCountsUnknown ? "–" : needsYouTasks.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "waiting_on_agents"}
                class={`underline-tab${tab === "waiting_on_agents" ? " active" : ""}`}
                onClick={() => setTab("waiting_on_agents")}
              >
                Waiting on agents{" "}
                <span class="underline-tab-count">
                  {tabCountsUnknown ? "–" : waitingOnAgentsTasks.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "created_by_me"}
                class={`underline-tab${tab === "created_by_me" ? " active" : ""}`}
                onClick={() => setTab("created_by_me")}
              >
                Created by me{" "}
                <span class="underline-tab-count">
                  {tabCountsUnknown ? "–" : createdByMeTasks.length}
                </span>
              </button>
            </>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={tab === "done"}
            class={`underline-tab${tab === "done" ? " active" : ""}`}
            onClick={() => setTab("done")}
          >
            Done
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "all"}
            class={`underline-tab${tab === "all" ? " active" : ""}`}
            onClick={() => setTab("all")}
          >
            All <span class="underline-tab-count">{tabCountsUnknown ? "–" : allTasks.length}</span>
          </button>
        </div>
      </div>

      {(error || notice) && (
        <div style={{ padding: "12px 28px 0" }}>
          {error && (
            <div class="banner banner-error" role="alert">
              {error}
            </div>
          )}
          {notice && (
            <div
              class={`banner banner-success${answerSent ? " ld-banner-motion" : ""}`}
              role="status"
            >
              {answerSent && <TurningPages key={notice} mode="once" size={24} />}
              <span>{notice}</span>
            </div>
          )}
        </div>
      )}

      <div class="tasks-split">
        {/* Left column: task cards + Waiting on agents mini list */}
        <div class="tasks-list-col">
          {loading ? (
            <div class="muted ld-loading-state" style={{ padding: "12px 4px", fontSize: "13px" }}>
              <TurningPages mode="loop" size={24} />
              <span>Loading tasks...</span>
            </div>
          ) : loadError ? (
            <div
              class="banner banner-error"
              role="alert"
              data-testid="tasks-load-error"
              style={{ margin: "4px" }}
            >
              Could not load tasks. {loadError}
            </div>
          ) : tabTasks.length === 0 ? (
            <div class="muted" style={{ padding: "12px 4px", fontSize: "13px" }}>
              <div>
                {tab === "needs_you"
                  ? `No open tasks assigned to ${api.actor}.`
                  : "No tasks in this view."}
              </div>
              {!readOnly && allTasks.length === 0 && (
                <div class="tasks-empty-tip">
                  Tip: import GitHub issues with{" "}
                  <span class="mono">loredesk import --from github owner/repo</span>
                </div>
              )}
            </div>
          ) : (
            tabTasks.map((t) => {
              const pill = priorityPillInfo(t);
              return (
                <button
                  key={t.id}
                  type="button"
                  class={`task-card${selectedTask?.id === t.id ? " selected" : ""}`}
                  onClick={() => selectTask(t.id)}
                >
                  <div class="task-card-top">
                    <span class="task-card-top-left">
                      <span class={pill.cls}>{pill.label}</span>
                      <span class="task-card-id">{shortTaskId(t.id)}</span>
                    </span>
                    <span class="task-card-time">{formatListTime(t.updated_at)}</span>
                  </div>
                  <div class="task-card-title">{t.title ?? t.id}</div>
                  <div class="task-card-meta">
                    <span class="task-card-creator">{t.created_by}</span>
                    {t.blocks && (
                      <>
                        <span>·</span>
                        <span>blocks 1 task</span>
                      </>
                    )}
                    {t.due && (
                      <>
                        <span>·</span>
                        <span>due {formatDueDate(t.due)}</span>
                      </>
                    )}
                    {!t.ready && t.state === "open" && (
                      <>
                        <span>·</span>
                        <span>waiting</span>
                      </>
                    )}
                    {t.state !== "open" && (
                      <>
                        <span>·</span>
                        <span>{t.state}</span>
                      </>
                    )}
                  </div>
                </button>
              );
            })
          )}

          {tab === "needs_you" && waitingOnAgentsTasks.length > 0 && (
            <div class="waiting-mini-section">
              <div class="waiting-mini-title">Waiting on agents</div>
              {waitingOnAgentsTasks.slice(0, 6).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  class="waiting-mini-row"
                  onClick={() => {
                    setTab("waiting_on_agents");
                    selectTask(t.id);
                  }}
                >
                  <span class="waiting-mini-left">
                    <span class="waiting-mini-dot" />
                    <span class="waiting-mini-text">{t.title ?? t.id}</span>
                  </span>
                  {t.assignee && (
                    <span class="waiting-mini-agent">{stripActorPrefix(t.assignee)}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right column: selected task detail */}
        <div class="task-detail-col">
          {!selectedTask ? (
            <div class="muted" style={{ paddingTop: "12px", fontSize: "13.5px" }}>
              {readOnly
                ? "Select a task to inspect its details and activity."
                : "Select a task to inspect, answer, comment, or reassign."}
            </div>
          ) : (
            <div class="task-detail-inner">
              <div class="task-detail-crumb">
                <div class="row" style={{ gap: "6px" }}>
                  <span class="mono">{selectedTask.id}</span>
                  {selectedTask.project && (
                    <>
                      <span>·</span>
                      <Link href={projectHref(selectedTask.project)}>
                        {projectRecord?.title ?? selectedTask.project}
                      </Link>
                    </>
                  )}
                  <span>·</span>
                  <span>{capitalize(selectedTask.kind)}</span>
                </div>
                <Link href={conceptHref(selectedTask.id)} class="btn btn-ghost btn-sm">
                  Open concept
                </Link>
              </div>

              <h2 class="task-detail-title">{selectedTask.title ?? selectedTask.id}</h2>

              <div class="chip-row">
                <span class="meta-chip">
                  <span class="meta-chip-label">State</span>
                  <strong>{capitalize(selectedTask.state)}</strong>
                </span>
                <span class="meta-chip">
                  <span class="meta-chip-label">Assignee</span>
                  <strong class={selectedTask.assignee === api.actor ? "" : "mono"}>
                    {selectedTask.assignee === api.actor
                      ? "You"
                      : (selectedTask.assignee ?? "Anyone")}
                  </strong>
                </span>
                {selectedTask.due && (
                  <span class="meta-chip">
                    <span class="meta-chip-label">Due</span>
                    <strong>{formatDueDate(selectedTask.due)}</strong>
                  </span>
                )}
                <span class="meta-chip">
                  <span class="meta-chip-label">Created by</span>
                  <strong
                    class="mono"
                    style={
                      selectedTask.created_by.startsWith("agent:")
                        ? { color: "var(--accent-text)" }
                        : undefined
                    }
                  >
                    {selectedTask.created_by}
                  </strong>
                </span>
                {selectedTask.lease_owner && selectedTask.state === "claimed" && (
                  <span class="meta-chip">
                    <span class="meta-chip-label">Lease</span>
                    <strong class="mono">{selectedTask.lease_owner}</strong>
                  </span>
                )}
              </div>

              {selectedTask.blocks && (
                <div class="blocking-callout">
                  <span class="blocking-callout-left">
                    <IconClockAlert size={16} />
                    <span>
                      <strong class="mono">{selectedTask.created_by}</strong> is waiting. Its task{" "}
                      {blockedTask?.title ? `“${blockedTask.title}”` : selectedTask.blocks} is
                      blocked until you answer.
                    </span>
                  </span>
                  <Link href={tasksHref(selectedTask.blocks)} class="blocking-callout-id">
                    {shortTaskId(selectedTask.blocks)}
                  </Link>
                </div>
              )}

              <div>
                <Markdown source={selectedTask.body} conceptId={selectedTask.id} />
              </div>

              {selectedTask.result && (
                <div class="banner banner-success">
                  <strong>Answer / Result</strong>
                  <div style={{ marginTop: "6px" }}>
                    <Markdown source={selectedTask.result} conceptId={selectedTask.id} />
                  </div>
                </div>
              )}

              {linkedMeta.length > 0 && (
                <div class="linked-knowledge-section">
                  <div class="section-micro-label">Linked knowledge</div>
                  <div class="linked-chips">
                    {linkedMeta.map((item) => (
                      <Link key={item.id} href={conceptHref(item.id)} class="linked-chip">
                        <span>{item.id}</span>
                        {item.status === "draft" ? (
                          <span class="badge badge-draft">draft</span>
                        ) : (
                          item.version !== undefined && (
                            <span class="linked-chip-ver">v{item.version}</span>
                          )
                        )}
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {/* Rule enforcement notices */}
              {!readOnly && !isFinished && isAssignedToOther && (
                <div class="banner banner-warn">
                  Assigned to <span class="mono">{selectedTask.assignee}</span> — only the assignee
                  can claim, complete, or cancel this task.
                </div>
              )}
              {!readOnly && !isFinished && !isAssignedToOther && isClaimedByOther && (
                <div class="banner banner-warn">
                  Currently claimed by <span class="mono">{selectedTask.lease_owner}</span>.
                </div>
              )}
              {!isFinished && !selectedTask.ready && (
                <div class="banner banner-warn">
                  Waiting on unfinished dependencies:{" "}
                  {selectedTask.depends_on.map((dep, idx) => (
                    <span key={dep}>
                      {idx > 0 ? ", " : ""}
                      <Link href={conceptHref(dep)} class="mono">
                        {dep}
                      </Link>
                    </span>
                  ))}
                </div>
              )}

              {/* Decision card */}
              {!readOnly && !isFinished && (
                <form class="decision-card" onSubmit={handleAnswerSubmit}>
                  <div class="decision-heading">Your decision</div>

                  <div class="decision-options">
                    {decisionOptions.map((opt) => {
                      const active = selectedOption === opt;
                      return (
                        <label key={opt} class={`decision-option${active ? " selected" : ""}`}>
                          <input
                            type="radio"
                            name="task-decision"
                            class="decision-radio-native"
                            value={opt}
                            checked={active}
                            disabled={busy}
                            onChange={() => setSelectedOption(opt)}
                          />
                          <span class="decision-radio" aria-hidden="true" />
                          <span>{opt}</span>
                        </label>
                      );
                    })}
                  </div>

                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="task-answer-input">Note for the agent</label>
                    <textarea
                      id="task-answer-input"
                      class="textarea"
                      style={{ minHeight: "64px" }}
                      placeholder="Add context or instructions for the agent..."
                      value={noteText}
                      disabled={
                        busy ||
                        !canCompleteOrCancel ||
                        selectedTask.state === "blocked" ||
                        !selectedTask.ready
                      }
                      onInput={(e) => setNoteText(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                          e.preventDefault();
                          void submitAnswer();
                        }
                      }}
                    />
                  </div>

                  <div class="decision-footer">
                    <div class="decision-actions">
                      <button
                        type="submit"
                        class="btn btn-primary"
                        disabled={busy || !canSubmitDecision}
                      >
                        Send answer
                      </button>
                      <button
                        type="button"
                        class="btn"
                        disabled={busy}
                        onClick={() => setShowReassign((v) => !v)}
                      >
                        Reassign
                      </button>
                      {selectedTask.state === "open" && canClaim && (
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          disabled={busy}
                          onClick={handleClaim}
                        >
                          Claim
                        </button>
                      )}
                      {isClaimedByMe && (
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          disabled={busy}
                          onClick={handleRelease}
                        >
                          Release claim
                        </button>
                      )}
                      {canCompleteOrCancel && (
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          style={{ color: "var(--danger)" }}
                          disabled={busy}
                          onClick={handleCancel}
                        >
                          Cancel task
                        </button>
                      )}
                    </div>
                    <span class="decision-hint">
                      {selectedTask.blocks && (
                        <>
                          <span class="decision-hint-text">
                            Unblocks {shortTaskId(selectedTask.blocks)}
                          </span>
                          <span class="decision-hint-sep" aria-hidden="true">
                            ·
                          </span>
                        </>
                      )}
                      <span class="kbd-group" title="Shortcut: ⌘ + Enter">
                        <kbd class="kbd-chip">⌘</kbd>
                        <kbd class="kbd-chip">Enter</kbd>
                      </span>
                    </span>
                  </div>

                  {showReassign && (
                    <div
                      class="row"
                      style={{
                        borderTop: "1px solid var(--border)",
                        paddingTop: "12px",
                        flexWrap: "nowrap",
                      }}
                    >
                      <input
                        id="task-reassign-input"
                        class="input mono"
                        list="loredesk-actors-list"
                        placeholder="human:patryk or agent:sales"
                        value={reassignTo}
                        disabled={busy}
                        onInput={(e) => setReassignTo(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleReassign(e as unknown as TargetedEvent<HTMLFormElement>);
                          }
                        }}
                      />
                      <datalist id="loredesk-actors-list">
                        {actors.map((a) => (
                          <option key={a.id} value={a.id} />
                        ))}
                      </datalist>
                      <button
                        type="button"
                        class="btn btn-primary"
                        disabled={busy || reassignTo.trim() === ""}
                        onClick={(e) =>
                          void handleReassign(e as unknown as TargetedEvent<HTMLFormElement>)
                        }
                      >
                        Apply
                      </button>
                    </div>
                  )}
                </form>
              )}

              {/* Activity & Comment */}
              <div class="activity-section">
                <div class="section-micro-label">Activity</div>
                {eventsError ? (
                  <div class="banner banner-error" role="alert" data-testid="task-events-error">
                    Could not load activity. {eventsError}
                  </div>
                ) : events.length === 0 ? (
                  <div class="muted" style={{ fontSize: "12.5px" }}>
                    No recorded activity yet.
                  </div>
                ) : (
                  <div class="activity-list">
                    {events.map((ev) => (
                      <div key={ev.seq} class="activity-row">
                        <span class="activity-left">
                          <span
                            class={`activity-dot${ev.kind === "task.created" || ev.kind === "task.done" ? " activity-dot-accent" : ""}`}
                          />
                          <span>
                            <span
                              class="mono"
                              style={{
                                color: ev.actor?.startsWith("agent:")
                                  ? "var(--accent-text)"
                                  : "var(--text)",
                              }}
                            >
                              {ev.actor ?? "system"}
                            </span>{" "}
                            {describeEvent(ev)}
                          </span>
                        </span>
                        <span class="activity-time">{formatClockTime(ev.at)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {!readOnly && (
                  <form
                    class="row"
                    style={{ marginTop: "8px", flexWrap: "nowrap" }}
                    onSubmit={handleComment}
                  >
                    <input
                      id="task-comment-input"
                      class="input"
                      placeholder="Add a comment..."
                      aria-label="Add a comment"
                      value={commentText}
                      disabled={busy}
                      onInput={(e) => setCommentText(e.currentTarget.value)}
                    />
                    <button type="submit" class="btn" disabled={busy || commentText.trim() === ""}>
                      Comment
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
