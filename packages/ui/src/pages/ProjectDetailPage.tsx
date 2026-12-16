import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  IconBlockedDot,
  IconCancelledRing,
  IconCheckCircle,
  IconChevron,
  IconClaimedRing,
  IconReadyRing,
  IconWaitingRing,
} from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { Markdown } from "../components/Markdown.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import type { ApiClient } from "../lib/api.js";
import { ApiError } from "../lib/api.js";
import {
  formatLeaseRemaining,
  isValidActorId,
  shortTaskId,
  stripActorPrefix,
} from "../lib/format.js";
import { conceptHref, graphHref, tasksHref } from "../lib/router.js";
import type { Concept, TaskListItem } from "../lib/types.js";

export interface ProjectDetailPageProps {
  api: ApiClient;
  projectId: string;
  readOnly?: boolean;
  onTasksChanged?: () => void;
}

interface TreeNode {
  task: TaskListItem;
  children: TreeNode[];
}

interface KnowledgeLinkItem {
  id: string;
  type?: string;
}

function buildTaskTree(tasks: TaskListItem[]): TreeNode[] {
  const byId = new Map<string, TreeNode>();
  for (const t of tasks) {
    byId.set(t.id, { task: t, children: [] });
  }
  const roots: TreeNode[] = [];
  for (const t of tasks) {
    const node = byId.get(t.id);
    if (!node) continue;
    if (t.parent && byId.has(t.parent)) {
      byId.get(t.parent)?.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function countSubtreeProgress(node: TreeNode): { done: number; total: number } {
  if (node.children.length === 0) {
    if (node.task.children) {
      return { done: node.task.children.by_state.done, total: node.task.children.total };
    }
    return {
      done: node.task.state === "done" ? 1 : 0,
      total: node.task.state === "cancelled" ? 0 : 1,
    };
  }
  let done = 0;
  let total = 0;
  for (const child of node.children) {
    if (child.children.length === 0) {
      if (child.task.state !== "cancelled") {
        total += 1;
        if (child.task.state === "done") done += 1;
      }
    } else {
      const sub = countSubtreeProgress(child);
      done += sub.done;
      total += sub.total;
    }
  }
  return { done, total };
}

export function isOpenHumanTask(task: Pick<TaskListItem, "state" | "assignee">): boolean {
  return task.state === "open" && Boolean(task.assignee?.startsWith("human:"));
}

export function isTaskBlockedOnHuman(
  task: Pick<TaskListItem, "state" | "assignee">,
  blocker?: Pick<TaskListItem, "assignee">,
): boolean {
  if (isOpenHumanTask(task)) return true;
  if (blocker?.assignee?.startsWith("human:")) return true;
  return task.state === "blocked" && (!blocker || Boolean(blocker.assignee?.startsWith("human:")));
}

function capitalize(str: string): string {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}

function kindBadgeClass(kind: string): string {
  const k = kind.toLowerCase();
  if (k === "epic") return "badge badge-epic";
  if (k === "story") return "badge badge-story";
  return "badge badge-neutral";
}

export function ProjectDetailPage({
  api,
  projectId,
  readOnly = false,
  onTasksChanged,
}: ProjectDetailPageProps) {
  const [project, setProject] = useState<Concept | null>(null);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [allDeskTasks, setAllDeskTasks] = useState<TaskListItem[]>([]);
  const [knowledgeLinks, setKnowledgeLinks] = useState<KnowledgeLinkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [showGoal, setShowGoal] = useState(false);

  const [showNewTask, setShowNewTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskBody, setTaskBody] = useState("");
  const [taskAssignee, setTaskAssignee] = useState("");
  const [taskKind, setTaskKind] = useState("");
  const [taskParent, setTaskParent] = useState("");
  const [taskPriority, setTaskPriority] = useState<0 | 1 | 2 | 3>(2);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [conceptRes, tasksRes, allTasksRes] = await Promise.all([
        api.readConcept(projectId, { with_backlinks: true }),
        api.listTasks({ project: projectId, limit: 500 }),
        api.listTasks({ limit: 500 }),
      ]);
      setProject(conceptRes);
      setTasks(tasksRes.tasks);
      setAllDeskTasks(allTasksRes.tasks);
      const kinds = conceptRes.project?.kinds ?? ["task"];
      setTaskKind((prev) => (prev && kinds.includes(prev) ? prev : (kinds.at(-1) ?? "task")));

      // Resolve project knowledge links (non-task, non-project links)
      const docLinks = [...new Set(conceptRes.links)].filter(
        (id) => !id.startsWith("tasks/") && id !== projectId,
      );
      if (docLinks.length > 0) {
        setKnowledgeLinks(docLinks.map((id) => ({ id })));
        void Promise.all(
          docLinks.slice(0, 12).map(async (id): Promise<KnowledgeLinkItem> => {
            try {
              const c = await api.readConcept(id);
              return { id, type: c.type };
            } catch {
              return { id };
            }
          }),
        ).then(setKnowledgeLinks);
      } else {
        setKnowledgeLinks([]);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreateTask = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    setCreateError(null);
    const assignee = taskAssignee.trim();
    if (assignee !== "" && !isValidActorId(assignee)) {
      setCreateError("Assignee must be a valid actor id like human:patryk or agent:sales");
      return;
    }
    setCreating(true);
    try {
      await api.createTask({
        title: taskTitle.trim(),
        body: taskBody,
        project: projectId,
        ...(taskKind ? { kind: taskKind } : {}),
        ...(taskParent ? { parent: taskParent } : {}),
        ...(assignee !== "" ? { assignee } : {}),
        priority: taskPriority,
      });
      setTaskTitle("");
      setTaskBody("");
      setTaskAssignee("");
      setTaskParent("");
      setShowNewTask(false);
      await load();
      onTasksChanged?.();
    } catch (err: unknown) {
      setCreateError(err instanceof ApiError ? `[${err.code}] ${err.message}` : String(err));
    } finally {
      setCreating(false);
    }
  };

  // Map: blockedTaskId -> active blocking task (from all desk tasks, since a blocking question may or may not share project)
  const blockerByTarget = useMemo(() => {
    const map = new Map<string, TaskListItem>();
    for (const t of allDeskTasks) {
      if (t.blocks && t.state !== "done" && t.state !== "cancelled") {
        map.set(t.blocks, t);
      }
    }
    return map;
  }, [allDeskTasks]);

  const tree = useMemo(() => buildTaskTree(tasks), [tasks]);

  // Stats computed from real tasks
  const stats = useMemo(() => {
    const weekAgo = Date.now() - 7 * 86_400_000;
    let readyQueue = 0;
    let inProgress = 0;
    let blockedOnHumans = 0;
    let doneThisWeek = 0;

    for (const t of tasks) {
      const blocker = blockerByTarget.get(t.id);
      const humanAssignedOpen = isOpenHumanTask(t);
      const isHumanBlocked = isTaskBlockedOnHuman(t, blocker);

      if (t.state === "open" && t.ready && !blocker && !humanAssignedOpen) readyQueue += 1;
      if (t.state === "claimed") inProgress += 1;
      if (isHumanBlocked) blockedOnHumans += 1;
      if (t.state === "done") {
        const updatedMs = new Date(t.updated_at).getTime();
        if (!Number.isNaN(updatedMs) && updatedMs >= weekAgo) doneThisWeek += 1;
      }
    }
    return { readyQueue, inProgress, blockedOnHumans, doneThisWeek };
  }, [tasks, blockerByTarget]);

  // Agents active on this project (derived from real lease owners / assignees)
  const projectAgents = useMemo(() => {
    const map = new Map<string, { id: string; status: "working" | "idle"; task?: TaskListItem }>();
    for (const t of tasks) {
      const candidates = [t.lease_owner, t.assignee].filter(
        (a): a is string => typeof a === "string" && a.startsWith("agent:"),
      );
      for (const ag of candidates) {
        const existing = map.get(ag);
        const isClaimedHere = t.state === "claimed" && (t.lease_owner === ag || t.assignee === ag);
        if (isClaimedHere) {
          map.set(ag, { id: ag, status: "working", task: t });
        } else if (!existing) {
          map.set(ag, { id: ag, status: "idle" });
        }
      }
    }
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  }, [tasks]);

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const renderTaskStatusIcon = (t: TaskListItem) => {
    const blocker = blockerByTarget.get(t.id);
    if (t.state === "done") return <IconCheckCircle />;
    if (t.state === "cancelled") return <IconCancelledRing />;
    if (t.state === "blocked" || blocker || isOpenHumanTask(t)) return <IconBlockedDot />;
    if (t.state === "claimed") return <IconClaimedRing />;
    if (t.ready) return <IconReadyRing />;
    return <IconWaitingRing />;
  };

  const renderLeafRow = (t: TaskListItem, indentClass: string) => {
    const blocker = blockerByTarget.get(t.id);
    const humanAssignedOpen = isOpenHumanTask(t);
    const leaseLeft =
      t.state === "claimed" && t.lease_until ? formatLeaseRemaining(t.lease_until) : null;
    const isBlocked = t.state === "blocked" || blocker !== undefined || humanAssignedOpen;
    const blockedActor = blocker?.assignee ?? (humanAssignedOpen ? t.assignee : undefined);

    return (
      <div key={t.id} class={`tree-row ${indentClass}`}>
        <div class="tree-row-left">
          {renderTaskStatusIcon(t)}
          <Link
            href={tasksHref(t.id)}
            class={`tree-task-title${t.state === "done" || t.state === "cancelled" ? " is-done" : ""}`}
          >
            {t.title ?? t.id}
          </Link>
        </div>

        <div class="tree-row-right">
          {t.state === "done" && t.result && (
            <span
              class="mono muted"
              style={{
                maxWidth: "180px",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {t.result.split("\n")[0]}
            </span>
          )}

          {t.state === "claimed" && (
            <span class="badge badge-claimed mono">
              {stripActorPrefix(t.lease_owner ?? t.assignee ?? "agent")}
              {leaseLeft ? ` · ${leaseLeft}` : ""}
            </span>
          )}

          {isBlocked && (
            <span class="badge badge-blocked">
              {blockedActor ? (
                <>
                  Blocked on <span class="mono">{blockedActor}</span>
                </>
              ) : (
                "Blocked"
              )}
            </span>
          )}

          {t.state === "open" && !isBlocked && t.ready && (
            <>
              <span class="badge badge-ready">Ready</span>
              <span class="mono muted" style={{ fontSize: "11.5px" }}>
                {t.assignee ? stripActorPrefix(t.assignee) : "anyone"}
              </span>
            </>
          )}

          {t.state === "open" && !isBlocked && !t.ready && (
            <span class="badge badge-neutral">waits on {Math.max(1, t.depends_on.length)}</span>
          )}
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div class="page-body-flush">
        <TopBar breadcrumbs={[{ label: "Projects", href: "/projects" }, { label: projectId }]} />
        <div class="page-body">
          <div class="card muted ld-loading-state">
            <TurningPages mode="loop" size={26} />
            <span>Loading project...</span>
          </div>
        </div>
      </div>
    );
  }

  if (error || !project) {
    return (
      <div class="page-body-flush">
        <TopBar breadcrumbs={[{ label: "Projects", href: "/projects" }, { label: projectId }]} />
        <div class="page-body stack">
          <div class="banner banner-error">{error ?? `Project ${projectId} not found`}</div>
          <Link href="/projects">← Back to projects</Link>
        </div>
      </div>
    );
  }

  const kinds = project.project?.kinds ?? ["task"];
  const containerRoots = tree.filter(
    (n) => n.children.length > 0 || n.task.kind.toLowerCase() === "epic",
  );
  const standaloneRoots = tree.filter(
    (n) => n.children.length === 0 && n.task.kind.toLowerCase() !== "epic",
  );
  const hasHierarchy = containerRoots.length > 0;

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={[
          { label: "Projects", href: "/projects" },
          { label: project.title ?? project.id },
        ]}
        actions={
          <>
            <div class="segmented">
              <span class="segmented-item active">Tree</span>
              <Link href={graphHref({ center: project.id, depth: 2 })} class="segmented-item">
                Graph
              </Link>
            </div>
            <Link href={conceptHref(project.id)} class="btn">
              Concept
            </Link>
            {!readOnly && (
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => setShowNewTask((v) => !v)}
              >
                {showNewTask ? "Cancel" : "Add task"}
              </button>
            )}
          </>
        }
      />

      <div class="page-body">
        <div class="project-detail-layout">
          {/* Left main column: header + tree cards + legend */}
          <div class="stack" style={{ gap: "16px" }}>
            <div class="project-header-line" style={{ marginBottom: 0 }}>
              <h1 class="page-title">{project.title ?? project.id}</h1>
              <span class="mono muted" style={{ fontSize: "12.5px" }}>
                {project.id}
              </span>
              <span class="muted" style={{ fontSize: "12.5px" }}>
                {kinds.join(" → ")}
              </span>
              {project.body.trim() !== "" && (
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  onClick={() => setShowGoal((v) => !v)}
                >
                  {showGoal ? "Hide goal" : "Show goal"}
                </button>
              )}
            </div>

            {showGoal && project.body.trim() !== "" && (
              <div class="card">
                <Markdown source={project.body} conceptId={project.id} />
              </div>
            )}

            {/* Existing Add task form */}
            {!readOnly && showNewTask && (
              <form class="card stack" onSubmit={handleCreateTask}>
                <strong>New task in {project.title ?? project.id}</strong>
                {createError && <div class="banner banner-error">{createError}</div>}
                <div class="grid-2">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-title">Title</label>
                    <input
                      id="pt-title"
                      class="input"
                      value={taskTitle}
                      onInput={(e) => setTaskTitle(e.currentTarget.value)}
                      required
                    />
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-assignee">Assignee (optional)</label>
                    <input
                      id="pt-assignee"
                      class="input mono"
                      placeholder="human:patryk or agent:sales"
                      value={taskAssignee}
                      onInput={(e) => setTaskAssignee(e.currentTarget.value)}
                    />
                  </div>
                </div>
                <div class="grid-3">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-kind">Kind</label>
                    <select
                      id="pt-kind"
                      class="select mono"
                      value={taskKind}
                      onChange={(e) => setTaskKind(e.currentTarget.value)}
                    >
                      {kinds.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-parent">Parent (optional)</label>
                    <select
                      id="pt-parent"
                      class="select"
                      value={taskParent}
                      onChange={(e) => setTaskParent(e.currentTarget.value)}
                    >
                      <option value="">None (top-level)</option>
                      {tasks.map((t) => (
                        <option key={t.id} value={t.id}>
                          [{t.kind}] {t.title ?? shortTaskId(t.id)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-priority">Priority</label>
                    <select
                      id="pt-priority"
                      class="select"
                      value={taskPriority}
                      onChange={(e) =>
                        setTaskPriority(Number(e.currentTarget.value) as 0 | 1 | 2 | 3)
                      }
                    >
                      <option value={0}>P0 Urgent</option>
                      <option value={1}>P1 High</option>
                      <option value={2}>P2 Normal</option>
                      <option value={3}>P3 Low</option>
                    </select>
                  </div>
                </div>
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="pt-body">Details (Markdown)</label>
                  <textarea
                    id="pt-body"
                    class="textarea"
                    value={taskBody}
                    onInput={(e) => setTaskBody(e.currentTarget.value)}
                  />
                </div>
                <div class="row">
                  <button type="submit" class="btn btn-primary" disabled={creating}>
                    {creating ? "Creating..." : "Create task"}
                  </button>
                </div>
              </form>
            )}

            {/* Collapsible tree cards */}
            {tasks.length === 0 ? (
              <div class="card muted">
                {readOnly ? (
                  "No tasks in this project yet."
                ) : (
                  <>
                    No tasks in this project yet. Click <strong>Add task</strong> above to create
                    one.
                  </>
                )}
              </div>
            ) : !hasHierarchy ? (
              <div class="project-tree-card">
                {tree.map((node) => renderLeafRow(node.task, "tree-row-task-flat"))}
              </div>
            ) : (
              <>
                {containerRoots.map((root) => {
                  const isOpen = !collapsed[root.task.id];
                  const prog = countSubtreeProgress(root);
                  const hasNestedChildren = root.children.some((c) => c.children.length > 0);
                  const pct =
                    hasNestedChildren || root.task.children === undefined
                      ? prog.total > 0
                        ? Math.round((prog.done / prog.total) * 100)
                        : 0
                      : root.task.children.percent_done;

                  return (
                    <div key={root.task.id} class="project-tree-card">
                      <div class="tree-row tree-row-epic">
                        <div class="tree-row-left">
                          <button
                            type="button"
                            class="tree-toggle"
                            aria-label={isOpen ? "Collapse" : "Expand"}
                            onClick={() => toggleCollapse(root.task.id)}
                          >
                            <IconChevron open={isOpen} />
                          </button>
                          <span class={kindBadgeClass(root.task.kind)}>
                            {capitalize(root.task.kind)}
                          </span>
                          <Link href={tasksHref(root.task.id)} class="tree-task-title">
                            {root.task.title ?? root.task.id}
                          </Link>
                        </div>
                        <div class="epic-progress-wrap">
                          <div class="epic-progress-track">
                            <div class="epic-progress-fill" style={{ width: `${pct}%` }} />
                          </div>
                          <span
                            class="mono muted"
                            style={{ fontSize: "12px", minWidth: "32px", textAlign: "right" }}
                          >
                            {pct}%
                          </span>
                        </div>
                      </div>

                      {isOpen &&
                        root.children.map((child) => {
                          const isStory =
                            child.children.length > 0 || child.task.kind.toLowerCase() === "story";
                          if (!isStory) {
                            return renderLeafRow(child.task, "tree-row-story");
                          }
                          const storyOpen = !collapsed[child.task.id];
                          const sProg = countSubtreeProgress(child);
                          return (
                            <div key={child.task.id}>
                              <div class="tree-row tree-row-story">
                                <div class="tree-row-left">
                                  {child.children.length > 0 && (
                                    <button
                                      type="button"
                                      class="tree-toggle"
                                      aria-label={storyOpen ? "Collapse story" : "Expand story"}
                                      onClick={() => toggleCollapse(child.task.id)}
                                    >
                                      <IconChevron open={storyOpen} size={12} />
                                    </button>
                                  )}
                                  <span class={kindBadgeClass(child.task.kind)}>
                                    {capitalize(child.task.kind)}
                                  </span>
                                  <Link href={tasksHref(child.task.id)} class="tree-task-title">
                                    {child.task.title ?? child.task.id}
                                  </Link>
                                </div>
                                <span
                                  class="muted"
                                  style={{ fontSize: "12px", whiteSpace: "nowrap" }}
                                >
                                  {sProg.done} of {sProg.total} done
                                </span>
                              </div>

                              {storyOpen &&
                                child.children.map((leaf) =>
                                  renderLeafRow(leaf.task, "tree-row-task"),
                                )}
                            </div>
                          );
                        })}
                    </div>
                  );
                })}
                {standaloneRoots.length > 0 && (
                  <div class="project-tree-card">
                    {standaloneRoots.map((node) => renderLeafRow(node.task, "tree-row-task-flat"))}
                  </div>
                )}
              </>
            )}

            {/* Legend */}
            <div class="tree-legend">
              <span class="tree-legend-item">
                <IconReadyRing size={13} />
                <span>Ready to claim</span>
              </span>
              <span class="tree-legend-item">
                <IconClaimedRing size={13} />
                <span>Claimed, lease running</span>
              </span>
              <span class="tree-legend-item">
                <IconWaitingRing size={13} />
                <span>Waiting on dependencies</span>
              </span>
              <span class="tree-legend-item">
                <IconBlockedDot size={13} />
                <span>Blocked on a human</span>
              </span>
            </div>
          </div>

          {/* Right sidebar: 4 stat cards, Agents on this project, Project knowledge */}
          <aside class="stack" style={{ gap: "20px" }}>
            <div class="stat-grid">
              <div class="stat-card">
                <div class="stat-card-label">Ready queue</div>
                <div class="stat-card-value">{stats.readyQueue}</div>
              </div>
              <div class="stat-card">
                <div class="stat-card-label">In progress</div>
                <div class="stat-card-value">{stats.inProgress}</div>
              </div>
              <div class="stat-card">
                <div class="stat-card-label">Blocked on humans</div>
                <div class={`stat-card-value${stats.blockedOnHumans > 0 ? " is-amber" : ""}`}>
                  {stats.blockedOnHumans}
                </div>
              </div>
              <div class="stat-card">
                <div class="stat-card-label">Done this week</div>
                <div class="stat-card-value">{stats.doneThisWeek}</div>
              </div>
            </div>

            {projectAgents.length > 0 && (
              <div class="project-side-section">
                <div class="project-side-title">Agents on this project</div>
                {projectAgents.map((ag) => {
                  const rem = ag.task?.lease_until
                    ? formatLeaseRemaining(ag.task.lease_until)
                    : null;
                  return (
                    <div key={ag.id} class="project-side-row">
                      <span class="row" style={{ gap: "7px", flexWrap: "nowrap", minWidth: 0 }}>
                        <span class={`agent-dot agent-dot-${ag.status}`} />
                        <span
                          class="mono"
                          style={{ fontSize: "12px", color: "var(--accent-text)" }}
                        >
                          {ag.id}
                        </span>
                      </span>
                      <span class="mono muted" style={{ fontSize: "11.5px", whiteSpace: "nowrap" }}>
                        {ag.task
                          ? `${shortTaskId(ag.task.id)}${rem ? ` · ${rem.replace(" left", "")}` : ""}`
                          : "idle"}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {knowledgeLinks.length > 0 && (
              <div class="project-side-section">
                <div class="project-side-title">Project knowledge</div>
                {knowledgeLinks.map((item) => (
                  <div key={item.id} class="project-side-row">
                    <Link
                      href={conceptHref(item.id)}
                      class="mono"
                      style={{
                        fontSize: "12px",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.id}
                    </Link>
                    {item.type && (
                      <span class="muted" style={{ fontSize: "11.5px", flexShrink: 0 }}>
                        {item.type}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
