import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  IconBlockedDot,
  IconCancelledRing,
  IconCheckCircle,
  IconChevron,
  IconChevronsVertical,
  IconClaimedRing,
  IconReadyRing,
  IconWaitingRing,
} from "../components/Icons.js";
import { InlineDateEditor } from "../components/InlineDateEditor.js";
import { Link } from "../components/Link.js";
import { Markdown } from "../components/Markdown.js";
import { ProjectFilterBar } from "../components/ProjectFilterBar.js";
import { ProjectRoadmapView } from "../components/ProjectRoadmapView.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { deriveUnifiedAgentStatuses, type UnifiedAgentStatus } from "../lib/agent-status.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import {
  formatLeaseRemaining,
  isValidActorId,
  shortTaskId,
  stripActorPrefix,
} from "../lib/format.js";
import {
  areAllContainersCollapsed,
  buildProjectViewUrl,
  describeActiveFilters,
  EMPTY_PROJECT_FILTERS,
  extractProjectFilterOptions,
  hasActiveProjectFilters,
  isEditableEventTarget,
  isItemOverdue,
  matchesProjectTaskFilter,
  type ProjectFilterState,
  type ProjectViewMode,
  parseProjectView,
  type RoadmapZoom,
  readCollapseMap,
  setAllContainersCollapsed,
  todayIsoDate,
  toRoadmapApiParams,
  validateScheduleRangeInput,
  writeCollapseMap,
} from "../lib/project-planning.js";
import { conceptHref, graphHref, tasksHref, withBasePath } from "../lib/router.js";
import type { Concept, ProjectRoadmapOutput, TaskListItem } from "../lib/types.js";

export interface ProjectDetailPageProps {
  api: ApiClient;
  projectId: string;
  readOnly?: boolean;
  unifiedAgentStatuses?: UnifiedAgentStatus[];
  onTasksChanged?: () => void;
}

interface TreeNode {
  task: TaskListItem;
  children: TreeNode[];
}

interface FilteredTreeNode {
  task: TaskListItem;
  children: FilteredTreeNode[];
  selfMatched: boolean;
  matchedCount: number;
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

function collectContainerIds(nodes: readonly TreeNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: readonly TreeNode[]) => {
    for (const node of list) {
      if (node.children.length > 0 || node.task.kind.toLowerCase() === "epic") {
        ids.push(node.task.id);
      }
      if (node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return ids;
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

function countSubtreeBlockedOnHuman(
  node: TreeNode,
  blockerByTarget: ReadonlyMap<string, TaskListItem>,
): number {
  let count = 0;
  const walk = (n: TreeNode) => {
    const blocker = blockerByTarget.get(n.task.id);
    if (isTaskBlockedOnHuman(n.task, blocker)) count += 1;
    for (const child of n.children) walk(child);
  };
  walk(node);
  return count;
}

export function isOpenHumanTask(task: Pick<TaskListItem, "state" | "assignee">): boolean {
  return task.state === "open" && Boolean(task.assignee?.startsWith("human:"));
}

export function isTaskBlockedOnHuman(
  task: Pick<TaskListItem, "state" | "assignee">,
  blocker?: Pick<TaskListItem, "assignee">,
): boolean {
  if (task.state === "done" || task.state === "cancelled") return false;
  if (isOpenHumanTask(task)) return true;
  if (blocker?.assignee?.startsWith("human:")) return true;
  return task.state === "blocked" && (!blocker || Boolean(blocker.assignee?.startsWith("human:")));
}

export interface ProjectTaskBlockBadge {
  prefix: string;
  actor?: string;
}

export function describeProjectTaskBlockBadge(
  task: Pick<TaskListItem, "state" | "assignee">,
  blocker?: Pick<TaskListItem, "assignee">,
  currentActor?: string,
): ProjectTaskBlockBadge | null {
  if (task.state === "done" || task.state === "cancelled") return null;

  if (task.state === "blocked" || blocker !== undefined) {
    if (blocker?.assignee) {
      if (currentActor && blocker.assignee === currentActor) {
        return { prefix: "Blocked on you" };
      }
      return { prefix: "Blocked on ", actor: blocker.assignee };
    }
    return { prefix: "Blocked" };
  }

  if (isOpenHumanTask(task)) {
    if (currentActor && task.assignee === currentActor) {
      return { prefix: "Needs you" };
    }
    return task.assignee ? { prefix: "Needs ", actor: task.assignee } : { prefix: "Needs human" };
  }

  return null;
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

function priorityBadge(priority: number) {
  if (priority === 0) return <span class="badge badge-p0 mono">P0</span>;
  if (priority === 1) return <span class="badge badge-p1 mono">P1</span>;
  return null;
}

export function ProjectDetailPage({
  api,
  projectId,
  readOnly = false,
  unifiedAgentStatuses,
  onTasksChanged,
}: ProjectDetailPageProps) {
  const [project, setProject] = useState<Concept | null>(null);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [allDeskTasks, setAllDeskTasks] = useState<TaskListItem[]>([]);
  const [roadmap, setRoadmap] = useState<ProjectRoadmapOutput | null>(null);
  const [knowledgeLinks, setKnowledgeLinks] = useState<KnowledgeLinkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [view, setView] = useState<ProjectViewMode>(() =>
    typeof window !== "undefined" ? parseProjectView(window.location.search) : "tree",
  );
  const [zoom, setZoom] = useState<RoadmapZoom>("weeks");
  const [filters, setFilters] = useState<ProjectFilterState>(EMPTY_PROJECT_FILTERS);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    readCollapseMap(projectId),
  );
  // Temporary per-container collapse overrides while filters are active (never persisted)
  const [filterCollapseOverrides, setFilterCollapseOverrides] = useState<Record<string, boolean>>(
    {},
  );
  const [editingDateId, setEditingDateId] = useState<string | null>(null);
  const [showGoal, setShowGoal] = useState(false);

  const [showNewTask, setShowNewTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskBody, setTaskBody] = useState("");
  const [taskAssignee, setTaskAssignee] = useState("");
  const [taskKind, setTaskKind] = useState("");
  const [taskParent, setTaskParent] = useState("");
  const [taskPriority, setTaskPriority] = useState<0 | 1 | 2 | 3>(2);
  const [taskStartDate, setTaskStartDate] = useState("");
  const [taskDueDate, setTaskDueDate] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const roadmapReqSeq = useRef(0);

  // Sync persisted collapse map & URL view when projectId changes
  useEffect(() => {
    setCollapsed(readCollapseMap(projectId));
    setFilterCollapseOverrides({});
    setFilters(EMPTY_PROJECT_FILTERS);
    setEditingDateId(null);
    if (typeof window !== "undefined") {
      setView(parseProjectView(window.location.search));
    }
  }, [projectId]);

  // Listen to browser back/forward for view query parameter
  useEffect(() => {
    const onPop = () => {
      setView(parseProjectView(window.location.search));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const switchView = useCallback((nextView: ProjectViewMode) => {
    setView(nextView);
    setEditingDateId(null);
    if (typeof window !== "undefined") {
      const nextUrl = buildProjectViewUrl(
        window.location.pathname,
        window.location.search,
        nextView,
      );
      window.history.replaceState(null, "", withBasePath(nextUrl));
    }
  }, []);

  const fetchRoadmap = useCallback(
    async (activeFilters: ProjectFilterState) => {
      const seq = ++roadmapReqSeq.current;
      try {
        const res = await api.getProjectRoadmap(projectId, toRoadmapApiParams(activeFilters));
        if (seq === roadmapReqSeq.current) {
          setRoadmap(res);
        }
      } catch {
        // Keep last valid roadmap state if a transient filter refresh fails
      }
    },
    [api, projectId],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [conceptRes, tasksRes, allTasksRes, roadmapRes] = await Promise.all([
        api.readConcept(projectId, { with_backlinks: true }),
        api.listTasks({ project: projectId, limit: 500 }),
        api.listTasks({ limit: 500 }),
        api.getProjectRoadmap(projectId, toRoadmapApiParams(filters)).catch(() => null),
      ]);
      setProject(conceptRes);
      setTasks(tasksRes.tasks);
      setAllDeskTasks(allTasksRes.tasks);
      if (roadmapRes) setRoadmap(roadmapRes);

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
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoading(false);
    }
  }, [api, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh roadmap from backend whenever filters change (after initial load)
  useEffect(() => {
    if (loading) return;
    void fetchRoadmap(filters);
  }, [filters, fetchRoadmap, loading]);

  const handleSaveDates = useCallback(
    async (itemId: string, dates: { start_date: string | null; due_date: string | null }) => {
      await api.updateTask(itemId, {
        start_date: dates.start_date,
        due_date: dates.due_date,
      });
      const [tasksRes, allTasksRes, roadmapRes] = await Promise.all([
        api.listTasks({ project: projectId, limit: 500 }),
        api.listTasks({ limit: 500 }),
        api.getProjectRoadmap(projectId, toRoadmapApiParams(filters)).catch(() => null),
      ]);
      setTasks(tasksRes.tasks);
      setAllDeskTasks(allTasksRes.tasks);
      if (roadmapRes) setRoadmap(roadmapRes);
      onTasksChanged?.();
    },
    [api, projectId, filters, onTasksChanged],
  );

  const handleCreateTask = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    setCreateError(null);
    const assignee = taskAssignee.trim();
    if (assignee !== "" && !isValidActorId(assignee)) {
      setCreateError("Assignee must be a valid actor id like human:patryk or agent:sales");
      return;
    }
    const scheduleErr = validateScheduleRangeInput(taskStartDate, taskDueDate);
    if (scheduleErr) {
      setCreateError(scheduleErr);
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
        ...(taskStartDate.trim() !== "" ? { start_date: taskStartDate.trim() } : {}),
        ...(taskDueDate.trim() !== "" ? { due_date: taskDueDate.trim() } : {}),
      });
      setTaskTitle("");
      setTaskBody("");
      setTaskAssignee("");
      setTaskParent("");
      setTaskStartDate("");
      setTaskDueDate("");
      setShowNewTask(false);
      await load();
      onTasksChanged?.();
    } catch (err: unknown) {
      setCreateError(formatApiError(err, { includeCode: true }));
    } finally {
      setCreating(false);
    }
  };

  const today = roadmap?.today ?? todayIsoDate();

  // Map: blockedTaskId -> active blocking task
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
  const treeNodeById = useMemo(() => {
    const map = new Map<string, TreeNode>();
    const walk = (nodes: readonly TreeNode[]) => {
      for (const n of nodes) {
        map.set(n.task.id, n);
        walk(n.children);
      }
    };
    walk(tree);
    return map;
  }, [tree]);

  const containerIds = useMemo(() => collectContainerIds(tree), [tree]);
  const hasActiveFilters = useMemo(() => hasActiveProjectFilters(filters), [filters]);
  const activeFilterLabels = useMemo(() => describeActiveFilters(filters), [filters]);

  const effectiveCollapsed = useMemo(
    () => (hasActiveFilters ? filterCollapseOverrides : collapsed),
    [hasActiveFilters, filterCollapseOverrides, collapsed],
  );

  const allCollapsed = useMemo(
    () => areAllContainersCollapsed(containerIds, effectiveCollapsed),
    [containerIds, effectiveCollapsed],
  );

  const hasActiveFiltersRef = useRef(hasActiveFilters);
  hasActiveFiltersRef.current = hasActiveFilters;
  const containerIdsRef = useRef(containerIds);
  containerIdsRef.current = containerIds;

  const persistCollapsed = useCallback(
    (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
      if (hasActiveFiltersRef.current) {
        setFilterCollapseOverrides((prev) => updater(prev));
      } else {
        setCollapsed((prev) => {
          const next = updater(prev);
          writeCollapseMap(projectId, next);
          return next;
        });
      }
    },
    [projectId],
  );

  const toggleCollapse = useCallback(
    (id: string) => {
      persistCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
    },
    [persistCollapsed],
  );

  const toggleCollapseAll = useCallback(() => {
    const ids = containerIdsRef.current;
    if (ids.length === 0) return;
    const targetCollapsed = !allCollapsed;
    persistCollapsed((prev) => setAllContainersCollapsed(ids, targetCollapsed, prev));
  }, [allCollapsed, persistCollapsed]);

  const handleFiltersChange = useCallback((next: ProjectFilterState) => {
    setFilters(next);
    // Reset temporary filter collapse overrides so newly matched branches auto-expand
    setFilterCollapseOverrides({});
  }, []);

  const clearFilters = useCallback(() => {
    setFilters(EMPTY_PROJECT_FILTERS);
    setFilterCollapseOverrides({});
  }, []);

  // Keyboard shortcuts: '[' collapses all, ']' expands all
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableEventTarget(e.target)) return;
      const ids = containerIdsRef.current;
      if (ids.length === 0) return;
      if (e.key === "[") {
        e.preventDefault();
        persistCollapsed((prev) => setAllContainersCollapsed(ids, true, prev));
      } else if (e.key === "]") {
        e.preventDefault();
        persistCollapsed((prev) => setAllContainersCollapsed(ids, false, prev));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [persistCollapsed]);

  const filterOptions = useMemo(() => extractProjectFilterOptions(tasks), [tasks]);

  // Stats computed from real unfiltered project tasks
  const stats = useMemo(() => {
    let readyQueue = 0;
    let inProgress = 0;
    let blockedOnHumans = 0;
    let overdue = 0;

    for (const t of tasks) {
      const blocker = blockerByTarget.get(t.id);
      const humanAssignedOpen = isOpenHumanTask(t);
      const isHumanBlocked = isTaskBlockedOnHuman(t, blocker);

      if (t.state === "open" && t.ready && !blocker && !humanAssignedOpen) readyQueue += 1;
      if (t.state === "claimed") inProgress += 1;
      if (isHumanBlocked) blockedOnHumans += 1;
      if (isItemOverdue(t, today)) overdue += 1;
    }
    return { readyQueue, inProgress, blockedOnHumans, overdue };
  }, [tasks, blockerByTarget, today]);

  // Filtered tree for Tree view
  const filteredTree = useMemo((): FilteredTreeNode[] => {
    if (!hasActiveFilters) {
      const toUnfiltered = (nodes: readonly TreeNode[]): FilteredTreeNode[] =>
        nodes.map((node) => {
          const children = toUnfiltered(node.children);
          const childCount = children.reduce((sum, c) => sum + c.matchedCount, 0);
          return {
            task: node.task,
            children,
            selfMatched: true,
            matchedCount: node.children.length === 0 ? 1 : childCount,
          };
        });
      return toUnfiltered(tree);
    }

    const qNeedle = filters.q.trim().toLowerCase();
    const filterNodes = (
      nodes: readonly TreeNode[],
      ancestorMatchedQuery: boolean,
    ): FilteredTreeNode[] => {
      const out: FilteredTreeNode[] = [];
      for (const node of nodes) {
        const blocker = blockerByTarget.get(node.task.id);
        const blockedOnHuman = isTaskBlockedOnHuman(node.task, blocker);
        const selfMatchesQ =
          qNeedle === "" ||
          [
            node.task.id,
            node.task.title ?? "",
            node.task.assignee ?? "",
            node.task.lease_owner ?? "",
            ...(node.task.tags ?? []),
          ].some((h) => h.toLowerCase().includes(qNeedle));

        const effectiveFilters: ProjectFilterState =
          ancestorMatchedQuery && qNeedle !== "" ? { ...filters, q: "" } : filters;

        const selfMatched = matchesProjectTaskFilter(node.task, effectiveFilters, {
          today,
          blockedOnHuman,
        });

        const filteredChildren = filterNodes(node.children, ancestorMatchedQuery || selfMatchesQ);

        if (selfMatched || filteredChildren.length > 0) {
          const childMatchSum = filteredChildren.reduce((sum, c) => sum + c.matchedCount, 0);
          const matchedCount =
            node.children.length === 0
              ? selfMatched
                ? 1
                : 0
              : childMatchSum > 0
                ? childMatchSum
                : selfMatched
                  ? 1
                  : 0;
          out.push({
            task: node.task,
            children: filteredChildren,
            selfMatched,
            matchedCount,
          });
        }
      }
      return out;
    };

    return filterNodes(tree, false);
  }, [tree, filters, hasActiveFilters, blockerByTarget, today]);

  // Filter summary counts
  const filterCounts = useMemo(() => {
    const isContainer = (n: { task: TaskListItem; children: readonly unknown[] }) =>
      n.children.length > 0 || n.task.kind.toLowerCase() === "epic";

    const leafCount = (nodes: readonly TreeNode[]): number => {
      let c = 0;
      for (const n of nodes) {
        if (n.children.length === 0) c += 1;
        else c += leafCount(n.children);
      }
      return c;
    };

    const totalLeafTasks = tree.some(isContainer) ? leafCount(tree) : tasks.length;
    const shownEpics = filteredTree.filter(isContainer).length;
    const shownTreeTasks = filteredTree.reduce((sum, n) => sum + n.matchedCount, 0);

    if (view === "roadmap" && roadmap) {
      return {
        shownTasks: hasActiveFilters ? roadmap.summary.total_tasks : totalLeafTasks,
        totalTasks: totalLeafTasks,
        shownEpics: roadmap.epics.length,
      };
    }

    return {
      shownTasks: shownTreeTasks,
      totalTasks: totalLeafTasks,
      shownEpics,
    };
  }, [tree, filteredTree, tasks.length, view, roadmap, hasActiveFilters]);

  // Agents active on this project (derived from unified canonical statuses)
  const projectAgents = useMemo(() => {
    const fallbackUnified =
      unifiedAgentStatuses ??
      deriveUnifiedAgentStatuses({
        tasks: allDeskTasks.length > 0 ? allDeskTasks : tasks,
        ...(readOnly ? {} : { currentActor: api.actor }),
      });
    const byId = new Map<string, UnifiedAgentStatus>();
    for (const item of fallbackUnified) {
      byId.set(item.actorId, item);
    }

    const projectAgentIds = new Set<string>();
    const claimedProjectTaskByAgent = new Map<string, TaskListItem>();
    for (const t of tasks) {
      for (const candidate of [t.lease_owner, t.assignee, t.created_by]) {
        if (typeof candidate === "string" && candidate.startsWith("agent:")) {
          projectAgentIds.add(candidate);
          if (t.state === "claimed" && (t.lease_owner === candidate || t.assignee === candidate)) {
            claimedProjectTaskByAgent.set(candidate, t);
          }
        }
      }
    }

    return [...projectAgentIds]
      .map((id) => {
        const unified = byId.get(id);
        const claimedTask = claimedProjectTaskByAgent.get(id);
        const status: UnifiedAgentStatus = unified ?? {
          actorId: id,
          displayName: stripActorPrefix(id),
          status: claimedTask ? "working" : "idle",
          label: claimedTask ? "Working" : "Idle",
          shortLabel: claimedTask ? "working" : "idle",
          waitingOnYou: false,
          blockerCount: 0,
        };
        return { status, task: claimedTask };
      })
      .sort((a, b) => a.status.actorId.localeCompare(b.status.actorId));
  }, [tasks, allDeskTasks, unifiedAgentStatuses, readOnly, api.actor]);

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
    const blockBadge = describeProjectTaskBlockBadge(t, blocker, readOnly ? undefined : api.actor);
    const leaseLeft =
      t.state === "claimed" && t.lease_until ? formatLeaseRemaining(t.lease_until) : null;

    return (
      <div key={t.id} class={`tree-row ${indentClass}`} data-testid={`tree-task-${t.id}`}>
        <div class="tree-row-left">
          {renderTaskStatusIcon(t)}
          <Link
            href={tasksHref(t.id)}
            class={`tree-task-title${t.state === "done" || t.state === "cancelled" ? " is-done" : ""}`}
          >
            {t.title ?? t.id}
          </Link>
          <span class="mono muted tree-task-id">{shortTaskId(t.id)}</span>
        </div>

        <div class="tree-row-right">
          {priorityBadge(t.priority)}

          {t.state === "done" && t.result && (
            <span
              class="mono muted"
              style={{
                maxWidth: "160px",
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

          {blockBadge && (
            <span class="badge badge-blocked">
              {blockBadge.actor ? (
                <>
                  {blockBadge.prefix}
                  <span class="mono">{blockBadge.actor}</span>
                </>
              ) : (
                blockBadge.prefix
              )}
            </span>
          )}

          {t.state === "open" && !blockBadge && t.ready && (
            <>
              <span class="badge badge-ready">Ready</span>
              <span class="mono muted" style={{ fontSize: "11.5px" }}>
                {t.assignee ? stripActorPrefix(t.assignee) : "anyone"}
              </span>
            </>
          )}

          {t.state === "open" && !blockBadge && !t.ready && (
            <span class="badge badge-neutral">waits on {Math.max(1, t.depends_on.length)}</span>
          )}

          <InlineDateEditor
            itemId={t.id}
            item={t}
            today={today}
            readOnly={readOnly}
            isOpen={editingDateId === t.id}
            onOpenChange={(open) => setEditingDateId(open ? t.id : null)}
            onSave={handleSaveDates}
          />
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div class="page-body-flush project-detail-page">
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
      <div class="page-body-flush project-detail-page">
        <TopBar breadcrumbs={[{ label: "Projects", href: "/projects" }, { label: projectId }]} />
        <div class="page-body stack">
          <div class="banner banner-error">{error ?? `Project ${projectId} not found`}</div>
          <Link href="/projects">← Back to projects</Link>
        </div>
      </div>
    );
  }

  const kinds = project.project?.kinds ?? ["task"];
  const isContainerNode = (n: FilteredTreeNode) =>
    n.children.length > 0 || n.task.kind.toLowerCase() === "epic";
  const containerRoots = filteredTree.filter(isContainerNode);
  const standaloneRoots = filteredTree.filter((n) => !isContainerNode(n));
  const hasHierarchy = tree.some(
    (n) => n.children.length > 0 || n.task.kind.toLowerCase() === "epic",
  );
  const isRoadmap = view === "roadmap";

  return (
    <div class="page-body-flush project-detail-page">
      <TopBar
        breadcrumbs={[
          { label: "Projects", href: "/projects" },
          { label: project.title ?? project.id },
        ]}
        actions={
          <>
            <div class="segmented" role="tablist" aria-label="Project view">
              <button
                type="button"
                role="tab"
                aria-selected={!isRoadmap}
                class={`segmented-item${!isRoadmap ? " active" : ""}`}
                onClick={() => switchView("tree")}
                data-testid="project-view-tree"
              >
                Tree
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={isRoadmap}
                class={`segmented-item${isRoadmap ? " active" : ""}`}
                onClick={() => switchView("roadmap")}
                data-testid="project-view-roadmap"
              >
                Roadmap
              </button>
              <Link
                href={graphHref({ center: project.id, depth: 2 })}
                class="segmented-item"
                data-testid="project-view-graph"
              >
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
                data-testid="project-add-task-btn"
              >
                {showNewTask ? "Cancel" : "Add task"}
              </button>
            )}
          </>
        }
      />

      <div class="page-body">
        <div
          class={`project-detail-layout${isRoadmap ? " is-roadmap" : ""}`}
          data-testid="project-detail-layout"
        >
          {/* Main column */}
          <div class="stack" style={{ gap: "14px", minWidth: 0 }}>
            <div class="project-header-line" style={{ marginBottom: 0 }}>
              <div class="project-title-group">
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

              {!isRoadmap && containerIds.length > 0 && (
                <button
                  type="button"
                  class="btn btn-sm"
                  aria-expanded={!allCollapsed}
                  onClick={toggleCollapseAll}
                  data-testid="project-collapse-all-btn"
                >
                  <IconChevronsVertical size={16} collapsed={allCollapsed} />
                  <span>{allCollapsed ? "Expand all" : "Collapse all"}</span>
                </button>
              )}
            </div>

            {showGoal && project.body.trim() !== "" && (
              <div class="card">
                <Markdown source={project.body} conceptId={project.id} />
              </div>
            )}

            {/* Add task form */}
            {!readOnly && showNewTask && (
              <form
                class="card stack"
                onSubmit={handleCreateTask}
                data-testid="project-new-task-form"
              >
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
                <div class="grid-2">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-start-date">Start date (optional)</label>
                    <input
                      id="pt-start-date"
                      type="date"
                      class="input mono"
                      value={taskStartDate}
                      onInput={(e) => setTaskStartDate(e.currentTarget.value)}
                      onChange={(e) => setTaskStartDate(e.currentTarget.value)}
                    />
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="pt-due-date">Due date (optional)</label>
                    <input
                      id="pt-due-date"
                      type="date"
                      class="input mono"
                      value={taskDueDate}
                      onInput={(e) => setTaskDueDate(e.currentTarget.value)}
                      onChange={(e) => setTaskDueDate(e.currentTarget.value)}
                    />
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

            {/* Shared compact filter bar */}
            {tasks.length > 0 && (
              <ProjectFilterBar
                filters={filters}
                onChange={handleFiltersChange}
                onClear={clearFilters}
                owners={filterOptions.owners}
                tags={filterOptions.tags}
                overdueCount={stats.overdue}
                shownTasks={filterCounts.shownTasks}
                totalTasks={filterCounts.totalTasks}
                shownEpics={filterCounts.shownEpics}
              />
            )}

            {/* View Content: Roadmap or Tree */}
            {isRoadmap ? (
              <ProjectRoadmapView
                roadmap={roadmap}
                today={today}
                zoom={zoom}
                onZoomChange={setZoom}
                collapsed={effectiveCollapsed}
                hasActiveFilters={hasActiveFilters}
                activeFilterLabels={activeFilterLabels}
                allCollapsed={allCollapsed}
                hasContainers={containerIds.length > 0}
                onToggleCollapse={toggleCollapse}
                onToggleCollapseAll={toggleCollapseAll}
                onClearFilters={clearFilters}
                editingDateId={editingDateId}
                onOpenDateEditor={setEditingDateId}
                onSaveDates={handleSaveDates}
                readOnly={readOnly}
              />
            ) : (
              <>
                {tasks.length === 0 ? (
                  <div class="card muted">
                    {readOnly ? (
                      "No tasks in this project yet."
                    ) : (
                      <>
                        No tasks in this project yet. Click <strong>Add task</strong> above to
                        create one.
                      </>
                    )}
                  </div>
                ) : filteredTree.length === 0 ? (
                  <div class="empty-card" data-testid="project-filter-empty">
                    <strong style={{ fontSize: "14px" }}>No tasks match these filters</strong>
                    {activeFilterLabels.length > 0 && (
                      <span class="muted" style={{ fontSize: "12.5px" }}>
                        Active: {activeFilterLabels.join(" · ")}
                      </span>
                    )}
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={clearFilters}
                      data-testid="project-empty-clear"
                    >
                      Clear filters
                    </button>
                  </div>
                ) : !hasHierarchy ? (
                  <div class="project-tree-card">
                    {filteredTree.map((node) => renderLeafRow(node.task, "tree-row-task-flat"))}
                  </div>
                ) : (
                  <>
                    {containerRoots.map((root) => {
                      const isOpen = !effectiveCollapsed[root.task.id];
                      const fullNode = treeNodeById.get(root.task.id);
                      const prog = fullNode
                        ? countSubtreeProgress(fullNode)
                        : { done: 0, total: 0 };
                      const hasNestedChildren = fullNode
                        ? fullNode.children.some((c) => c.children.length > 0)
                        : false;
                      const pct =
                        hasNestedChildren || root.task.children === undefined
                          ? prog.total > 0
                            ? Math.round((prog.done / prog.total) * 100)
                            : 0
                          : root.task.children.percent_done;
                      const blockedCount = fullNode
                        ? countSubtreeBlockedOnHuman(fullNode, blockerByTarget)
                        : 0;

                      return (
                        <div
                          key={root.task.id}
                          class="project-tree-card"
                          data-testid={`tree-epic-${root.task.id}`}
                        >
                          <div class="tree-row tree-row-epic">
                            <div class="tree-row-left">
                              <button
                                type="button"
                                class="tree-toggle"
                                aria-expanded={isOpen}
                                aria-controls={`tree-children-${root.task.id}`}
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
                              {hasActiveFilters && (
                                <span class="badge badge-neutral mono">
                                  {root.matchedCount}{" "}
                                  {root.matchedCount === 1 ? "match" : "matches"}
                                </span>
                              )}
                              {blockedCount > 0 && (
                                <span class="badge badge-blocked">{blockedCount} blocked</span>
                              )}
                            </div>

                            <div class="tree-row-right">
                              <InlineDateEditor
                                itemId={root.task.id}
                                item={root.task}
                                today={today}
                                isContainer
                                readOnly={readOnly}
                                isOpen={editingDateId === root.task.id}
                                onOpenChange={(open) =>
                                  setEditingDateId(open ? root.task.id : null)
                                }
                                onSave={handleSaveDates}
                              />
                              <div class="epic-progress-wrap">
                                <div class="epic-progress-track">
                                  <div class="epic-progress-fill" style={{ width: `${pct}%` }} />
                                </div>
                                <span
                                  class="mono muted"
                                  style={{
                                    fontSize: "12px",
                                    minWidth: "32px",
                                    textAlign: "right",
                                  }}
                                >
                                  {pct}%
                                </span>
                              </div>
                            </div>
                          </div>

                          {isOpen && (
                            <div id={`tree-children-${root.task.id}`}>
                              {root.children.map((child) => {
                                const isStory =
                                  child.children.length > 0 ||
                                  child.task.kind.toLowerCase() === "story";
                                if (!isStory) {
                                  return renderLeafRow(child.task, "tree-row-story");
                                }
                                const storyOpen = !effectiveCollapsed[child.task.id];
                                const fullStory = treeNodeById.get(child.task.id);
                                const sProg = fullStory
                                  ? countSubtreeProgress(fullStory)
                                  : { done: 0, total: 0 };
                                return (
                                  <div key={child.task.id}>
                                    <div class="tree-row tree-row-story">
                                      <div class="tree-row-left">
                                        {child.children.length > 0 && (
                                          <button
                                            type="button"
                                            class="tree-toggle"
                                            aria-expanded={storyOpen}
                                            aria-controls={`tree-children-${child.task.id}`}
                                            aria-label={
                                              storyOpen ? "Collapse story" : "Expand story"
                                            }
                                            onClick={() => toggleCollapse(child.task.id)}
                                          >
                                            <IconChevron open={storyOpen} size={12} />
                                          </button>
                                        )}
                                        <span class={kindBadgeClass(child.task.kind)}>
                                          {capitalize(child.task.kind)}
                                        </span>
                                        <Link
                                          href={tasksHref(child.task.id)}
                                          class="tree-task-title"
                                        >
                                          {child.task.title ?? child.task.id}
                                        </Link>
                                        {hasActiveFilters && child.children.length > 0 && (
                                          <span class="badge badge-neutral mono">
                                            {child.matchedCount}{" "}
                                            {child.matchedCount === 1 ? "match" : "matches"}
                                          </span>
                                        )}
                                      </div>
                                      <div class="tree-row-right">
                                        <InlineDateEditor
                                          itemId={child.task.id}
                                          item={child.task}
                                          today={today}
                                          isContainer={child.children.length > 0}
                                          readOnly={readOnly}
                                          isOpen={editingDateId === child.task.id}
                                          onOpenChange={(open) =>
                                            setEditingDateId(open ? child.task.id : null)
                                          }
                                          onSave={handleSaveDates}
                                        />
                                        <span
                                          class="muted"
                                          style={{ fontSize: "12px", whiteSpace: "nowrap" }}
                                        >
                                          {sProg.done} of {sProg.total} done
                                        </span>
                                      </div>
                                    </div>

                                    {storyOpen && child.children.length > 0 && (
                                      <div id={`tree-children-${child.task.id}`}>
                                        {child.children.map((leaf) =>
                                          renderLeafRow(leaf.task, "tree-row-task"),
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {standaloneRoots.length > 0 && (
                      <div class="project-tree-card">
                        {standaloneRoots.map((node) =>
                          renderLeafRow(node.task, "tree-row-task-flat"),
                        )}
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
                    <span>Needs human</span>
                  </span>
                </div>
              </>
            )}
          </div>

          {/* Right sidebar (shown in Tree view only) */}
          {!isRoadmap && (
            <aside class="stack" style={{ gap: "20px" }} aria-label="Project overview">
              <div class="project-side-section">
                <div class="project-side-title">Project stats</div>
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
                    <div class="stat-card-label">Needs human</div>
                    <div class={`stat-card-value${stats.blockedOnHumans > 0 ? " is-amber" : ""}`}>
                      {stats.blockedOnHumans}
                    </div>
                  </div>
                  <div class="stat-card" data-testid="project-stat-overdue">
                    <div class="stat-card-label">Overdue</div>
                    <div class={`stat-card-value${stats.overdue > 0 ? " is-danger" : ""}`}>
                      {stats.overdue}
                    </div>
                  </div>
                </div>
              </div>

              {projectAgents.length > 0 && (
                <div class="project-side-section">
                  <div class="project-side-title">Agents on this project</div>
                  {projectAgents.map(({ status: agStatus, task: agTask }) => {
                    const rem = agTask?.lease_until
                      ? formatLeaseRemaining(agTask.lease_until)
                      : null;
                    return (
                      <div
                        key={agStatus.actorId}
                        class="project-side-row"
                        data-testid={`project-agent-${agStatus.displayName}`}
                      >
                        <span class="row" style={{ gap: "7px", flexWrap: "nowrap", minWidth: 0 }}>
                          <span class={`agent-dot agent-dot-${agStatus.status}`} />
                          <span
                            class="mono"
                            style={{ fontSize: "12px", color: "var(--accent-text)" }}
                          >
                            {agStatus.actorId}
                          </span>
                        </span>
                        <span
                          class="mono muted"
                          style={{ fontSize: "11.5px", whiteSpace: "nowrap" }}
                        >
                          {agStatus.status === "working" && agTask
                            ? `${agStatus.label} · ${shortTaskId(agTask.id)}${rem ? ` · ${rem.replace(" left", "")}` : ""}`
                            : agStatus.label}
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
          )}
        </div>
      </div>
    </div>
  );
}
