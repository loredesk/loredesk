import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { PendingClosuresCard, ProposedClosureBanner } from "../components/ClosureProposalViews.js";
import { IconCheck, IconClockAlert, IconClose, IconMoon, IconSearch } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { Markdown } from "../components/Markdown.js";
import { useIsMobile } from "../components/MobileNavContext.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { deriveUnifiedAgentStatuses, type UnifiedAgentStatus } from "../lib/agent-status.js";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import {
  formatClockTime,
  formatDueDate,
  formatListTime,
  formatRelativeTime,
  isValidActorId,
  shortPriorityLabel,
  shortTaskId,
  stripMarkdownSnippet,
} from "../lib/format.js";
import {
  buildQuickReplyChips,
  extractTaskOptions,
  filterInboxTasks,
  findTaskById,
  formatResolvedBanner,
  formatWaitDuration,
  getApprovalActionLabels,
  type InboxFilter,
  isApprovalTask,
  matchesTaskId,
  sortInboxTasks,
} from "../lib/mobile-inbox.js";
import {
  NO_PROJECT_FILTER,
  type ProjectFilter,
  projectFilterEmptyMessage,
  projectFilterSubline,
  resolveProjectFilterLabel,
} from "../lib/my-tasks-project-filter.js";
import { copyTextToClipboard } from "../lib/onboarding.js";
import {
  conceptHref,
  navigateTo,
  projectHref,
  sleepHref,
  stripBasePath,
  type TasksHrefOptions,
  tasksHref,
  withBasePath,
} from "../lib/router.js";
import {
  isTaskActivelyBlocking,
  resolveBlockingCallout,
  resolveInboxCardActions,
  resolveTaskDetailPanels,
} from "../lib/task-detail-state.js";
import {
  buildSortedProjectOptions,
  countActiveFacetFilters,
  doesTaskMatchActiveFilters,
  findExactTaskIdMatch,
  getStatusOptionsForTab,
  hasAnyActiveTaskFilter,
  isProjectOnlyFilter,
  isStatusValidForTab,
  MAX_TASK_SEARCH_LENGTH,
  parseTasksFilterState,
  serializeTasksFilterSearch,
  type TasksFilterState,
  type TaskTab,
  UNASSIGNED_FILTER,
} from "../lib/tasks-filters.js";
import type {
  ActorSummary,
  Concept,
  EventItem,
  ProjectSummary,
  TaskLatestComment,
  TaskListItem,
  TaskStateName,
  TaskTabCounts,
} from "../lib/types.js";

export interface MyTasksPageProps {
  api: ApiClient;
  deskName?: string;
  selectedId?: string;
  readOnly?: boolean;
  pendingSleepCount?: number;
  globalNeedsYouCount?: number;
  isDark?: boolean;
  onToggleTheme?: () => void;
  unifiedAgentStatuses?: UnifiedAgentStatus[];
  onTasksChanged?: () => void;
}

interface LinkedConceptMeta {
  id: string;
  version?: number;
  status?: string;
}

interface PendingUndoAction {
  task: TaskListItem;
  action: "approve" | "reject" | "dismiss";
  resultText?: string;
  message: string;
  tone: "working" | "muted";
}

interface ConfirmToastState {
  message: string;
}

const UNDO_COMMIT_DELAY_MS = 4000;
const CONFIRM_TOAST_MS = 4000;
const PREFETCH_INBOX_LIMIT = 6;
const DEFAULT_TASKS_PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 280;
const SEARCHING_INDICATOR_DELAY_MS = 150;

type DirectTaskStatus = "idle" | "loading" | "found" | "not_found" | "error";

interface TaskListApiFilters {
  q?: string;
  project?: string;
  state?: TaskStateName;
  assignee?: string;
  priority?: number;
  tab?: TaskTab;
  tab_actor?: string;
  include_tab_counts?: boolean;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === "AbortError"
    : typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name?: unknown }).name === "AbortError";
}

function mergeTasksById(
  existing: readonly TaskListItem[],
  incoming: readonly TaskListItem[],
): TaskListItem[] {
  const seen = new Set<string>();
  const out: TaskListItem[] = [];
  for (const task of existing) {
    if (!seen.has(task.id)) {
      seen.add(task.id);
      out.push(task);
    }
  }
  for (const task of incoming) {
    if (!seen.has(task.id)) {
      seen.add(task.id);
      out.push(task);
    }
  }
  return out;
}

async function fetchTasksUpTo(
  api: ApiClient,
  targetCount: number,
  filters: TaskListApiFilters = {},
  signal?: AbortSignal,
): Promise<{
  tasks: TaskListItem[];
  total: number;
  has_more: boolean;
  next_cursor?: string;
  tab_counts?: TaskTabCounts;
}> {
  const merged: TaskListItem[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let total = 0;
  let hasMore = false;
  let nextCursor: string | undefined;
  let tabCounts: TaskTabCounts | undefined;

  while (merged.length < targetCount) {
    const remaining = targetCount - merged.length;
    const pageLimit = Math.min(500, Math.max(DEFAULT_TASKS_PAGE_SIZE, remaining));
    const res = await api.listTasks(
      {
        ...filters,
        limit: pageLimit,
        ...(cursor !== undefined ? { cursor } : {}),
      },
      signal !== undefined ? { signal } : undefined,
    );
    total = res.total;
    hasMore = res.has_more;
    nextCursor = res.next_cursor;
    if (res.tab_counts !== undefined) {
      tabCounts = res.tab_counts;
    }
    for (const task of res.tasks) {
      if (!seen.has(task.id)) {
        seen.add(task.id);
        merged.push(task);
      }
    }
    if (!res.has_more || !res.next_cursor || res.tasks.length === 0) break;
    cursor = res.next_cursor;
  }

  return {
    tasks: merged,
    total,
    has_more: hasMore,
    ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
    ...(tabCounts !== undefined ? { tab_counts: tabCounts } : {}),
  };
}

function isActiveTask(t: TaskListItem): boolean {
  return t.state === "open" || t.state === "claimed" || t.state === "blocked";
}

function isFinishedTask(t: TaskListItem): boolean {
  return t.state === "done" || t.state === "cancelled";
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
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
    case "task.reopened":
      return "reopened this task";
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
    case "task.done_proposed":
      return "proposed closure";
    case "task.closure_approved":
      return "approved proposed closure";
    case "task.closure_dismissed":
      return "dismissed proposed closure";
    case "task.cancelled":
      return "cancelled this task";
    case "task.ready":
      return "task became ready";
    default:
      return ev.kind.replace(/\./g, " ");
  }
}

function describeRailActivity(ev: EventItem): string {
  if (ev.kind === "task.commented") {
    const text = typeof ev.payload.comment === "string" ? ev.payload.comment.trim() : "";
    return text || "posted a comment";
  }
  return describeEvent(ev);
}

function formatCommentTime(iso: string, nowMs: number): string {
  const rel = formatRelativeTime(iso, nowMs);
  return rel === "now" ? "just now" : `${rel} ago`;
}

function extractCommentsFromEvents(evList: readonly EventItem[]): TaskLatestComment[] {
  const out: TaskLatestComment[] = [];
  for (const ev of evList) {
    if (ev.kind !== "task.commented") continue;
    const text = ev.payload.comment;
    if (typeof text !== "string") continue;
    out.push({
      seq: ev.seq,
      actor: ev.actor ?? "system",
      comment: text,
      at: ev.at,
    });
  }
  return out.sort((a, b) => b.seq - a.seq);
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
  pendingSleepCount = 0,
  globalNeedsYouCount,
  unifiedAgentStatuses,
  onTasksChanged,
}: MyTasksPageProps) {
  const isMobile = useIsMobile();
  const initialFilters = useMemo(
    () =>
      typeof window !== "undefined"
        ? parseTasksFilterState(window.location.search, { readOnly })
        : { q: "", project: null, state: null, assignee: null, priority: null, tab: null },
    [],
  );

  const [tab, setTab] = useState<TaskTab>(initialFilters.tab ?? (readOnly ? "all" : "needs_you"));
  const [urlTab, setUrlTab] = useState<TaskTab | null>(initialFilters.tab);
  const [searchInput, setSearchInput] = useState<string>(initialFilters.q);
  const [committedQuery, setCommittedQuery] = useState<string>(initialFilters.q);
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>(initialFilters.project);
  const [statusFilter, setStatusFilter] = useState<TaskStateName | null>(() => {
    const startTab = initialFilters.tab ?? (readOnly ? "all" : "needs_you");
    return isStatusValidForTab(startTab, initialFilters.state) ? initialFilters.state : null;
  });
  const [assigneeFilter, setAssigneeFilter] = useState<string | null>(initialFilters.assignee);
  const [priorityFilter, setPriorityFilter] = useState<number | null>(initialFilters.priority);
  const [searchFocused, setSearchFocused] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [showSearching, setShowSearching] = useState(false);

  const searchInputElRef = useRef<HTMLInputElement>(null);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchingIndicatorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchSeqRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const hasLoadedOnceRef = useRef(false);
  const pendingExactOpenQueryRef = useRef<string | null>(null);

  const [inboxFilter, setInboxFilter] = useState<InboxFilter>("all");
  const [unfilteredTasks, setAllTasks] = useState<TaskListItem[]>([]);
  const unfilteredTasksCountRef = useRef(0);
  unfilteredTasksCountRef.current = unfilteredTasks.length;
  const [tasksTotal, setTasksTotal] = useState<number | null>(null);
  const [tasksHasMore, setTasksHasMore] = useState(false);
  const [tasksNextCursor, setTasksNextCursor] = useState<string | undefined>(undefined);
  const [tabCounts, setTabCounts] = useState<TaskTabCounts | null>(null);
  const [readOnlyAllTotal, setReadOnlyAllTotal] = useState<number | null>(null);
  const [loadedTab, setLoadedTab] = useState<TaskTab | null>(null);
  const [exactOutsideTabMatch, setExactOutsideTabMatch] = useState<TaskListItem | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);

  const [directTask, setDirectTask] = useState<TaskListItem | null>(null);
  const [directTaskStatus, setDirectTaskStatus] = useState<DirectTaskStatus>("idle");
  const [directTaskError, setDirectTaskError] = useState<string | null>(null);
  const selectedIdRef = useRef<string | undefined>(selectedId);
  selectedIdRef.current = selectedId;
  const [relatedTasksById, setRelatedTasksById] = useState<Record<string, TaskListItem | null>>({});
  const [relatedRefreshSeq, setRelatedRefreshSeq] = useState(0);
  const selectedTaskBlocksRef = useRef<string | undefined>(undefined);

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [actors, setActors] = useState<ActorSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [answerSent, setAnswerSent] = useState(false);

  const [activeId, setActiveId] = useState<string | undefined>(selectedId);
  const [deepLinkedId, setDeepLinkedId] = useState<string | undefined>(selectedId);
  const lastInternalSelectRef = useRef<string | undefined>(undefined);
  // External deep-link id whose tab was already auto-selected; prevents SSE/polling refreshes
  // of allTasks from yanking the user back to the deep-linked task's tab after they switch tabs.
  const handledExternalDeepLinkRef = useRef<string | undefined>(undefined);
  const lastScrolledDeepLinkRef = useRef<string | undefined>(undefined);

  const [conceptCache, setConceptCache] = useState<Record<string, Concept>>({});
  const fetchedConceptKeysRef = useRef<Set<string>>(new Set());
  const [linkedMeta, setLinkedMeta] = useState<LinkedConceptMeta[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);

  // Inline inbox card state
  const [expandedContextIds, setExpandedContextIds] = useState<Record<string, boolean>>({});
  const [expandedCommentIds, setExpandedCommentIds] = useState<Set<string>>(() => new Set());
  const [commentThreadsByTaskId, setCommentThreadsByTaskId] = useState<
    Record<string, TaskLatestComment[]>
  >({});
  const commentThreadsRef = useRef<Record<string, TaskLatestComment[]>>({});
  commentThreadsRef.current = commentThreadsByTaskId;
  const loadingCommentThreadsRef = useRef<Set<string>>(new Set());
  const railRef = useRef<HTMLElement>(null);
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const replyOpenIdRef = useRef<string | null>(null);
  replyOpenIdRef.current = replyOpenId;
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [copiedLinkId, setCopiedLinkId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [lastResolvedMeta, setLastResolvedMeta] = useState<{ at: string; actor: string } | null>(
    null,
  );

  // Optimistic removal + 4s deferred-commit undo toast state
  const [pendingUndo, setPendingUndo] = useState<PendingUndoAction | null>(null);
  const pendingUndoRef = useRef<PendingUndoAction | null>(null);
  pendingUndoRef.current = pendingUndo;
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [committingIds, setCommittingIds] = useState<Set<string>>(() => new Set());
  const [confirmToast, setConfirmToast] = useState<ConfirmToastState | null>(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Detail / non-inbox form state
  const [selectedOption, setSelectedOption] = useState<string>("Approve");
  const [noteText, setNoteText] = useState("");
  const [commentText, setCommentText] = useState("");
  const [showReassign, setShowReassign] = useState(false);
  const [reassignTo, setReassignTo] = useState("");
  const [otherActionsOpen, setOtherActionsOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // Live clock for wait-duration badges
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const activeFilterState: TasksFilterState = useMemo(
    () => ({
      q: committedQuery,
      project: projectFilter,
      state: statusFilter,
      assignee: assigneeFilter,
      priority: priorityFilter,
      tab: urlTab,
    }),
    [committedQuery, projectFilter, statusFilter, assigneeFilter, priorityFilter, urlTab],
  );
  const activeFilterStateRef = useRef<TasksFilterState>(activeFilterState);
  activeFilterStateRef.current = activeFilterState;

  const tabRef = useRef<TaskTab>(tab);
  tabRef.current = tab;

  const currentTasksHrefOpts = useMemo<TasksHrefOptions>(
    () => ({
      q: committedQuery || undefined,
      project: projectFilter,
      state: statusFilter,
      assignee: assigneeFilter,
      priority: priorityFilter,
      tab: urlTab,
    }),
    [committedQuery, projectFilter, statusFilter, assigneeFilter, priorityFilter, urlTab],
  );

  const replaceUrlWithFilters = useCallback(
    (next: TasksFilterState, options: { selected?: string | null } = {}) => {
      if (typeof window === "undefined") return;
      const nextSearch = serializeTasksFilterSearch(window.location.search, next, options);
      const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
      window.history.replaceState(window.history.state, "", withBasePath(nextUrl));
    },
    [],
  );

  // Sanitize any unknown/invalid URL query params on mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sanitized = serializeTasksFilterSearch(window.location.search, {
      q: committedQuery,
      project: projectFilter,
      state: statusFilter,
      assignee: assigneeFilter,
      priority: priorityFilter,
      tab: urlTab,
    });
    if (sanitized !== window.location.search) {
      const nextUrl = `${window.location.pathname}${sanitized}${window.location.hash}`;
      window.history.replaceState(window.history.state, "", withBasePath(nextUrl));
    }
  }, []);

  // Re-read all task filters on browser history navigation (popstate)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncFiltersFromUrl = () => {
      const parsed = parseTasksFilterState(window.location.search, { readOnly });
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      setSearchInput(parsed.q);
      setCommittedQuery(parsed.q);
      setProjectFilter(parsed.project);
      setAssigneeFilter(parsed.assignee);
      setPriorityFilter(parsed.priority);
      setUrlTab(parsed.tab);
      const nextTab = parsed.tab ?? tabRef.current;
      if (parsed.tab !== null) {
        setTab(parsed.tab);
      }
      setStatusFilter(isStatusValidForTab(nextTab, parsed.state) ? parsed.state : null);
    };
    window.addEventListener("popstate", syncFiltersFromUrl);
    return () => window.removeEventListener("popstate", syncFiltersFromUrl);
  }, [readOnly]);

  // Cleanup debounce & searching indicator timers on unmount
  useEffect(() => {
    return () => {
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
      if (searchingIndicatorTimerRef.current) clearTimeout(searchingIndicatorTimerRef.current);
      fetchAbortRef.current?.abort();
    };
  }, []);

  const commitQueryNow = useCallback(
    (rawValue: string) => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      const nextQ = rawValue.trim().slice(0, MAX_TASK_SEARCH_LENGTH);
      setCommittedQuery(nextQ);
      replaceUrlWithFilters({ ...activeFilterStateRef.current, q: nextQ });
      return nextQ;
    },
    [replaceUrlWithFilters],
  );

  const handleSearchInputChange = useCallback(
    (rawValue: string) => {
      setSearchInput(rawValue);
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
      }
      searchDebounceRef.current = setTimeout(() => {
        searchDebounceRef.current = null;
        const nextQ = rawValue.trim().slice(0, MAX_TASK_SEARCH_LENGTH);
        setCommittedQuery(nextQ);
        replaceUrlWithFilters({ ...activeFilterStateRef.current, q: nextQ });
      }, SEARCH_DEBOUNCE_MS);
    },
    [replaceUrlWithFilters],
  );

  const handleClearSearch = useCallback(() => {
    pendingExactOpenQueryRef.current = null;
    setSearchInput("");
    commitQueryNow("");
    searchInputElRef.current?.focus();
  }, [commitQueryNow]);

  const handleProjectFilterChange = useCallback(
    (next: ProjectFilter) => {
      const normalized = next && next.trim() !== "" ? next.trim() : null;
      setProjectFilter(normalized);
      replaceUrlWithFilters({ ...activeFilterStateRef.current, project: normalized });
    },
    [replaceUrlWithFilters],
  );

  const handleStatusFilterChange = useCallback(
    (next: TaskStateName | null) => {
      setStatusFilter(next);
      replaceUrlWithFilters({ ...activeFilterStateRef.current, state: next });
    },
    [replaceUrlWithFilters],
  );

  const handleAssigneeFilterChange = useCallback(
    (next: string | null) => {
      const normalized = next && next.trim() !== "" ? next.trim() : null;
      setAssigneeFilter(normalized);
      replaceUrlWithFilters({ ...activeFilterStateRef.current, assignee: normalized });
    },
    [replaceUrlWithFilters],
  );

  const handlePriorityFilterChange = useCallback(
    (next: number | null) => {
      setPriorityFilter(next);
      replaceUrlWithFilters({ ...activeFilterStateRef.current, priority: next });
    },
    [replaceUrlWithFilters],
  );

  const handleClearAllFilters = useCallback(() => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    pendingExactOpenQueryRef.current = null;
    setSearchInput("");
    setCommittedQuery("");
    setProjectFilter(null);
    setStatusFilter(null);
    setAssigneeFilter(null);
    setPriorityFilter(null);
    replaceUrlWithFilters({
      q: "",
      project: null,
      state: null,
      assignee: null,
      priority: null,
      tab: activeFilterStateRef.current.tab,
    });
  }, [replaceUrlWithFilters]);

  const apiFilterParams = useMemo<TaskListApiFilters>(() => {
    const out: TaskListApiFilters = { tab };
    if (committedQuery !== "") out.q = committedQuery;
    if (projectFilter !== null) out.project = projectFilter;
    if (statusFilter !== null) out.state = statusFilter;
    // Per spec §2.5: in Needs you, Assignee is hidden & ignored (kept in URL for other tabs).
    if (tab !== "needs_you" && assigneeFilter !== null) out.assignee = assigneeFilter;
    if (priorityFilter !== null) out.priority = priorityFilter;
    if (!readOnly && api.actor) {
      out.tab_actor = api.actor;
      out.include_tab_counts = true;
    }
    return out;
  }, [
    committedQuery,
    projectFilter,
    statusFilter,
    assigneeFilter,
    priorityFilter,
    tab,
    readOnly,
    api.actor,
  ]);

  const apiFilterParamsRef = useRef<TaskListApiFilters>(apiFilterParams);
  apiFilterParamsRef.current = apiFilterParams;

  const activeFacetCount = useMemo(
    () => countActiveFacetFilters(activeFilterState, tab),
    [activeFilterState, tab],
  );
  const hasActiveSearchOrFilter = useMemo(
    () => hasAnyActiveTaskFilter(activeFilterState, tab),
    [activeFilterState, tab],
  );
  const isOnlyProjectFilter = useMemo(
    () => isProjectOnlyFilter(activeFilterState, tab),
    [activeFilterState, tab],
  );
  const isOnlyQueryFilter = committedQuery !== "" && activeFacetCount === 0;

  const allTasks = unfilteredTasks;

  const taskMap = useMemo(() => {
    const map = new Map<string, TaskListItem>();
    for (const t of unfilteredTasks) map.set(t.id, t);
    return map;
  }, [unfilteredTasks]);

  const resolveDependentTask = useCallback(
    (blocksId?: string): TaskListItem | undefined => {
      if (!blocksId) return undefined;
      const inLoaded = taskMap.get(blocksId);
      if (inLoaded) return inLoaded;
      const cached = relatedTasksById[blocksId];
      return cached ?? undefined;
    },
    [taskMap, relatedTasksById],
  );

  const projectFilterOptions = useMemo(
    () => buildSortedProjectOptions(projects, projectFilter),
    [projects, projectFilter],
  );

  const statusFilterOptions = useMemo(() => getStatusOptionsForTab(tab), [tab]);

  const activeProjectFilterLabel = useMemo(
    () => (projectFilter !== null ? resolveProjectFilterLabel(projectFilter, projects) : ""),
    [projectFilter, projects],
  );
  const isNoProjectFilter = projectFilter === NO_PROJECT_FILTER;

  // Load projects & actors metadata once per api client
  useEffect(() => {
    let alive = true;
    void Promise.all([api.listActors(), api.listProjects()])
      .then(([actorsRes, projectsRes]) => {
        if (!alive) return;
        setActors(actorsRes.actors);
        setProjects(projectsRes.projects);
      })
      .catch(() => {
        // Metadata load failures are surfaced alongside task list errors if server is unreachable
      });
    return () => {
      alive = false;
    };
  }, [api]);

  const openTaskFromExactQuery = useCallback(
    (match: TaskListItem, currentTabTasks: readonly TaskListItem[]) => {
      lastInternalSelectRef.current = match.id;
      setActiveId(match.id);
      setNotice(null);
      setAnswerSent(false);
      setError(null);
      setNoteText("");
      setShowReassign(false);

      const hiddenByCurrentTab =
        tabRef.current !== "all" && !currentTabTasks.some((t) => t.id === match.id);
      const nextUrlTab = hiddenByCurrentTab ? "all" : activeFilterStateRef.current.tab;
      if (hiddenByCurrentTab) {
        setTab("all");
        setUrlTab("all");
      }
      navigateTo(
        tasksHref(match.id, {
          q: activeFilterStateRef.current.q || undefined,
          project: activeFilterStateRef.current.project,
          state: activeFilterStateRef.current.state,
          assignee: activeFilterStateRef.current.assignee,
          priority: activeFilterStateRef.current.priority,
          tab: nextUrlTab,
        }),
        true,
      );
    },
    [],
  );

  const loadTasks = useCallback(
    async (opts?: { silent?: boolean; resetOffset?: boolean }) => {
      fetchSeqRef.current += 1;
      const seq = fetchSeqRef.current;
      fetchAbortRef.current?.abort();
      const controller = new AbortController();
      fetchAbortRef.current = controller;

      const isInitialLoad = !hasLoadedOnceRef.current && !opts?.silent;
      if (isInitialLoad) {
        setLoading(true);
      } else if (!opts?.silent) {
        if (searchingIndicatorTimerRef.current) clearTimeout(searchingIndicatorTimerRef.current);
        searchingIndicatorTimerRef.current = setTimeout(() => {
          if (fetchSeqRef.current === seq) {
            setShowSearching(true);
          }
        }, SEARCHING_INDICATOR_DELAY_MS);
      }
      setError(null);
      if (isInitialLoad) setLoadError(null);

      const filters = apiFilterParamsRef.current;
      const requestedTab: TaskTab = filters.tab ?? tabRef.current;

      try {
        const targetCount =
          opts?.silent && !opts?.resetOffset
            ? Math.max(DEFAULT_TASKS_PAGE_SIZE, unfilteredTasksCountRef.current)
            : DEFAULT_TASKS_PAGE_SIZE;
        const primaryPromise =
          targetCount === DEFAULT_TASKS_PAGE_SIZE
            ? api.listTasks(
                { ...filters, limit: DEFAULT_TASKS_PAGE_SIZE },
                { signal: controller.signal },
              )
            : fetchTasksUpTo(api, targetCount, filters, controller.signal);

        const readOnlyAllPromise =
          readOnly && requestedTab === "done"
            ? api
                .listTasks({ ...filters, tab: "all", limit: 1 }, { signal: controller.signal })
                .then((r) => r.total)
                .catch(() => null)
            : Promise.resolve(null);

        const [tasksRes, readOnlyAllCount] = await Promise.all([
          primaryPromise,
          readOnlyAllPromise,
        ]);

        if (seq !== fetchSeqRef.current) return;

        hasLoadedOnceRef.current = true;
        setAllTasks(tasksRes.tasks);
        setTasksTotal(tasksRes.total);
        setTasksHasMore(tasksRes.has_more);
        setTasksNextCursor(tasksRes.next_cursor);
        if (tasksRes.tab_counts !== undefined) {
          setTabCounts(tasksRes.tab_counts);
        }
        if (readOnly) {
          setReadOnlyAllTotal(requestedTab === "all" ? tasksRes.total : readOnlyAllCount);
        }
        setLoadedTab(requestedTab);
        setLoadError(null);

        const queryStr = filters.q ?? "";
        const exactInPage =
          queryStr !== "" ? findExactTaskIdMatch(tasksRes.tasks, queryStr) : undefined;
        const allMatchingCount =
          tasksRes.tab_counts?.all ??
          (readOnly && requestedTab === "done"
            ? (readOnlyAllCount ?? tasksRes.total)
            : tasksRes.total);

        let exactOutside: TaskListItem | null = null;
        if (queryStr !== "" && requestedTab !== "all" && !exactInPage && allMatchingCount > 0) {
          try {
            const { tab: _t, tab_actor: _a, include_tab_counts: _i, ...baseQuery } = filters;
            const allMatchRes = await api.listTasks(
              { ...baseQuery, tab: "all", limit: 5 },
              { signal: controller.signal },
            );
            if (seq !== fetchSeqRef.current) return;
            exactOutside = findExactTaskIdMatch(allMatchRes.tasks, queryStr) ?? null;
          } catch {
            // Non-critical hint lookup; ignore errors
          }
        }
        if (seq !== fetchSeqRef.current) return;
        setExactOutsideTabMatch(exactOutside);

        // If Enter was pressed for an exact ID query, open that task once results arrive
        const pendingQ = pendingExactOpenQueryRef.current;
        if (pendingQ !== null && pendingQ === queryStr) {
          pendingExactOpenQueryRef.current = null;
          const exact = exactInPage ?? exactOutside ?? undefined;
          if (exact) {
            const visibleInTab =
              exactInPage !== undefined &&
              (requestedTab !== "needs_you" || !exact.proposed_closure);
            openTaskFromExactQuery(exact, visibleInTab ? [exact] : []);
          }
        }

        if (opts?.silent) {
          void Promise.all([api.listActors(), api.listProjects()])
            .then(([actorsRes, projectsRes]) => {
              if (seq !== fetchSeqRef.current) return;
              setActors(actorsRes.actors);
              setProjects(projectsRes.projects);
            })
            .catch(() => {});
        }

        // If a directly-fetched ?selected= task is still outside the loaded pages on a silent refresh,
        // re-fetch it so detail panel mutations stay up to date. Also refresh the selected task's
        // dependent (`blocks`) task when it is outside the loaded page so blocking banners stay accurate.
        const currentSelectedId = selectedIdRef.current;
        const currentBlocksId = selectedTaskBlocksRef.current;
        const directRefreshPromise =
          opts?.silent && currentSelectedId && !findTaskById(tasksRes.tasks, currentSelectedId)
            ? api
                .getTask(currentSelectedId, { signal: controller.signal })
                .then((refreshed) => {
                  if (selectedIdRef.current === currentSelectedId) {
                    setDirectTask(refreshed);
                    setDirectTaskStatus("found");
                    setDirectTaskError(null);
                  }
                })
                .catch((directErr: unknown) => {
                  if (isAbortError(directErr)) return;
                  if (selectedIdRef.current === currentSelectedId) {
                    if (
                      directErr instanceof ApiError &&
                      (directErr.status === 404 || directErr.code === "NOT_FOUND")
                    ) {
                      setDirectTask(null);
                      setDirectTaskStatus("not_found");
                      setDirectTaskError(null);
                    } else {
                      setDirectTaskError(formatApiError(directErr, { includeCode: true }));
                    }
                  }
                })
            : Promise.resolve();

        const dependentRefreshPromise =
          opts?.silent && currentBlocksId && !findTaskById(tasksRes.tasks, currentBlocksId)
            ? api
                .getTask(currentBlocksId, { signal: controller.signal })
                .then((refreshedDep) => {
                  if (seq !== fetchSeqRef.current) return;
                  setRelatedTasksById((prev) => ({ ...prev, [currentBlocksId]: refreshedDep }));
                })
                .catch((depErr: unknown) => {
                  if (isAbortError(depErr) || seq !== fetchSeqRef.current) return;
                  if (
                    depErr instanceof ApiError &&
                    (depErr.status === 404 || depErr.code === "NOT_FOUND")
                  ) {
                    setRelatedTasksById((prev) => ({ ...prev, [currentBlocksId]: null }));
                  }
                })
            : Promise.resolve();

        await Promise.all([directRefreshPromise, dependentRefreshPromise]);
        if (seq === fetchSeqRef.current) {
          setRelatedRefreshSeq((n) => n + 1);
        }
      } catch (err: unknown) {
        if (isAbortError(err) || seq !== fetchSeqRef.current) return;
        const msg = formatApiError(err, { includeCode: true });
        if (!hasLoadedOnceRef.current) {
          setLoadError(msg);
        } else {
          setError(msg);
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          if (searchingIndicatorTimerRef.current) {
            clearTimeout(searchingIndicatorTimerRef.current);
            searchingIndicatorTimerRef.current = null;
          }
          setShowSearching(false);
          if (isInitialLoad) setLoading(false);
        }
      }
    },
    [api, readOnly, openTaskFromExactQuery],
  );

  const loadMoreTasks = useCallback(async () => {
    if (loadingMoreRef.current) return;
    const seq = fetchSeqRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api.listTasks({
        ...apiFilterParamsRef.current,
        limit: DEFAULT_TASKS_PAGE_SIZE,
        ...(tasksNextCursor !== undefined
          ? { cursor: tasksNextCursor }
          : { offset: unfilteredTasksCountRef.current }),
      });
      if (seq !== fetchSeqRef.current) return;
      setAllTasks((prev) => mergeTasksById(prev, res.tasks));
      setTasksTotal(res.total);
      setTasksHasMore(res.has_more);
      setTasksNextCursor(res.next_cursor);
      if (res.tab_counts !== undefined) {
        setTabCounts(res.tab_counts);
      }
    } catch (err: unknown) {
      if (seq !== fetchSeqRef.current || isAbortError(err)) return;
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [api, tasksNextCursor]);

  // Refetch from offset 0 whenever server-side filters change
  useEffect(() => {
    void loadTasks({ resetOffset: true });
  }, [loadTasks, apiFilterParams]);

  const showConfirmToast = useCallback((message: string) => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    setConfirmToast({ message });
    confirmTimerRef.current = setTimeout(() => {
      setConfirmToast(null);
      confirmTimerRef.current = null;
    }, CONFIRM_TOAST_MS);
  }, []);

  const commitPendingUndo = useCallback(async () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const current = pendingUndoRef.current;
    if (!current) return;
    pendingUndoRef.current = null;
    setPendingUndo(null);

    const taskId = current.task.id;
    setCommittingIds((prev) => {
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });

    try {
      if (current.action === "dismiss") {
        await api.updateTask(taskId, { state: "cancelled" });
      } else {
        if (current.task.state === "open") {
          await api.claimTask({ id: taskId });
        }
        await api.updateTask(taskId, {
          state: "done",
          result: current.resultText ?? (current.action === "approve" ? "Approve" : "Reject"),
        });
      }
      setLastResolvedMeta({ at: new Date().toISOString(), actor: current.task.created_by });
      await loadTasks({ silent: true });
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setCommittingIds((prev) => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  }, [api, loadTasks, onTasksChanged]);

  // Flush any deferred commit on pagehide, visibilitychange (hidden), or unmount
  useEffect(() => {
    const onPageHide = () => {
      if (pendingUndoRef.current) void commitPendingUndo();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden" && pendingUndoRef.current) {
        void commitPendingUndo();
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      if (pendingUndoRef.current) void commitPendingUndo();
    };
  }, [commitPendingUndo]);

  const hiddenInboxIds = useMemo(() => {
    const set = new Set<string>(committingIds);
    if (pendingUndo) set.add(pendingUndo.task.id);
    return set;
  }, [committingIds, pendingUndo]);

  const isNeedsYouTask = useCallback(
    (t: TaskListItem) => t.assignee === api.actor && isActiveTask(t) && !hiddenInboxIds.has(t.id),
    [api.actor, hiddenInboxIds],
  );

  const hiddenNeedsYouCount = useMemo(
    () =>
      unfilteredTasks.filter(
        (t) => hiddenInboxIds.has(t.id) && t.assignee === api.actor && isActiveTask(t),
      ).length,
    [unfilteredTasks, hiddenInboxIds, api.actor],
  );

  const rawNeedsYouTasks = useMemo(
    () => allTasks.filter(isNeedsYouTask),
    [allTasks, isNeedsYouTask],
  );

  const sortedNeedsYou = useMemo(
    () => sortInboxTasks(rawNeedsYouTasks, deepLinkedId),
    [rawNeedsYouTasks, deepLinkedId],
  );

  const needsYouCount =
    tabCounts !== null
      ? Math.max(0, tabCounts.needs_you - hiddenNeedsYouCount)
      : sortedNeedsYou.length;

  const unfilteredWaitingCount = globalNeedsYouCount ?? needsYouCount;

  const pendingClosures = useMemo(
    () =>
      api.actor.startsWith("human:")
        ? sortedNeedsYou.filter((t) => Boolean(t.proposed_closure))
        : [],
    [sortedNeedsYou, api.actor],
  );

  const regularNeedsYou = useMemo(
    () => sortedNeedsYou.filter((t) => !t.proposed_closure),
    [sortedNeedsYou],
  );

  const optionsMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [id, concept] of Object.entries(conceptCache)) {
      const opts = extractTaskOptions(concept.extra);
      if (opts.length > 0) map.set(id, opts);
    }
    return map;
  }, [conceptCache]);

  const approvalCount = useMemo(
    () =>
      regularNeedsYou.filter((t) => isApprovalTask(t, optionsMap.get(t.id)) === "approval").length,
    [regularNeedsYou, optionsMap],
  );

  const questionCount = useMemo(
    () =>
      regularNeedsYou.filter((t) => isApprovalTask(t, optionsMap.get(t.id)) === "question").length,
    [regularNeedsYou, optionsMap],
  );

  const filteredNeedsYou = useMemo(
    () => filterInboxTasks(regularNeedsYou, inboxFilter, optionsMap),
    [regularNeedsYou, inboxFilter, optionsMap],
  );

  const blockingCount = useMemo(
    () =>
      sortedNeedsYou.filter((t) => isTaskActivelyBlocking(t, resolveDependentTask(t.blocks)))
        .length,
    [sortedNeedsYou, resolveDependentTask],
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

  const waitingOnAgentsCount =
    tabCounts !== null ? tabCounts.waiting_on_agents : waitingOnAgentsTasks.length;
  const createdByMeCount = tabCounts !== null ? tabCounts.created_by_me : createdByMeTasks.length;
  const allTabCount =
    tabCounts !== null ? tabCounts.all : (readOnlyAllTotal ?? tasksTotal ?? allTasks.length);
  const isTabLoading = loading || (loadedTab !== null && loadedTab !== tab && loadError === null);

  const tabTasks = useMemo(() => {
    switch (tab) {
      case "needs_you":
        return filteredNeedsYou;
      case "waiting_on_agents":
        return waitingOnAgentsTasks;
      case "created_by_me":
        return createdByMeTasks;
      case "done":
        return doneTasks;
      case "all":
        return allTasks;
    }
  }, [tab, filteredNeedsYou, waitingOnAgentsTasks, createdByMeTasks, doneTasks, allTasks]);

  // Track external URL deep links (ignoring clicks made inside MyTasksPage)
  useEffect(() => {
    if (selectedId && selectedId !== lastInternalSelectRef.current) {
      setDeepLinkedId(selectedId);
    } else if (!selectedId) {
      setDeepLinkedId(undefined);
    }
  }, [selectedId]);

  // Keep active selection & tab coherent with URL selectedId (matching full or short ID),
  // and directly fetch via GET /api/v1/tasks/{id} when outside loaded pages (zero silent fallback).
  useEffect(() => {
    if (!selectedId) {
      handledExternalDeepLinkRef.current = undefined;
      setDirectTask(null);
      setDirectTaskStatus("idle");
      setDirectTaskError(null);
      return;
    }

    const foundInLoaded = findTaskById(unfilteredTasks, selectedId);
    if (foundInLoaded) {
      setDirectTask(null);
      setDirectTaskStatus("idle");
      setDirectTaskError(null);
      setActiveId(foundInLoaded.id);

      const isExternalDeepLink = selectedId !== lastInternalSelectRef.current;
      if (isExternalDeepLink && handledExternalDeepLinkRef.current !== selectedId) {
        handledExternalDeepLinkRef.current = selectedId;
        const outsideActiveFilters = !doesTaskMatchActiveFilters(
          foundInLoaded,
          activeFilterStateRef.current,
          tabRef.current,
        );
        if (urlTab !== null) {
          // Respect explicit ?tab= in URL
          if (urlTab === "needs_you" && (outsideActiveFilters || foundInLoaded.proposed_closure)) {
            setTab("all");
          }
        } else if (outsideActiveFilters) {
          setTab("all");
        } else if (
          !readOnly &&
          foundInLoaded.assignee === api.actor &&
          isActiveTask(foundInLoaded)
        ) {
          if (foundInLoaded.proposed_closure) {
            setTab("all");
          } else {
            setTab("needs_you");
            setInboxFilter("all");
          }
        } else if (isFinishedTask(foundInLoaded)) {
          setTab(readOnly ? "all" : "done");
        } else if (
          !readOnly &&
          foundInLoaded.created_by === api.actor &&
          (foundInLoaded.assignee?.startsWith("agent:") ?? false) &&
          isActiveTask(foundInLoaded)
        ) {
          setTab("waiting_on_agents");
        } else if (!readOnly && foundInLoaded.created_by === api.actor) {
          setTab("created_by_me");
        } else {
          setTab("all");
        }

        if (lastScrolledDeepLinkRef.current !== selectedId) {
          lastScrolledDeepLinkRef.current = selectedId;
          if (typeof window.scrollTo === "function") {
            window.scrollTo({ top: 0, behavior: "auto" });
          }
        }
      }
      return;
    }

    // Wait for initial task page load to settle before deciding whether a direct fetch is needed.
    if (loading) return;

    let alive = true;
    setDirectTask(null);
    setDirectTaskStatus("loading");
    setDirectTaskError(null);

    api
      .getTask(selectedId)
      .then((fetched) => {
        if (!alive) return;
        setDirectTask(fetched);
        setDirectTaskStatus("found");
        setDirectTaskError(null);
        setActiveId(fetched.id);

        const isExternalDeepLink = selectedId !== lastInternalSelectRef.current;
        if (isExternalDeepLink && handledExternalDeepLinkRef.current !== selectedId) {
          handledExternalDeepLinkRef.current = selectedId;
          // Always pick a split-view tab so the detail panel is visible on desktop
          // (never hidden behind the needs_you inbox stream).
          if (urlTab !== null && urlTab !== "needs_you") {
            setTab(urlTab);
          } else if (
            !doesTaskMatchActiveFilters(fetched, activeFilterStateRef.current, tabRef.current)
          ) {
            setTab("all");
          } else if (isFinishedTask(fetched)) {
            setTab(readOnly ? "all" : "done");
          } else if (
            !readOnly &&
            fetched.created_by === api.actor &&
            (fetched.assignee?.startsWith("agent:") ?? false) &&
            isActiveTask(fetched)
          ) {
            setTab("waiting_on_agents");
          } else if (!readOnly && fetched.created_by === api.actor) {
            setTab("created_by_me");
          } else {
            setTab("all");
          }

          if (lastScrolledDeepLinkRef.current !== selectedId) {
            lastScrolledDeepLinkRef.current = selectedId;
            if (typeof window.scrollTo === "function") {
              window.scrollTo({ top: 0, behavior: "auto" });
            }
          }
        } else if (!readOnly) {
          setTab((prev) => (prev === "needs_you" ? "all" : prev));
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setDirectTask(null);
        if (err instanceof ApiError && (err.status === 404 || err.code === "NOT_FOUND")) {
          setDirectTaskStatus("not_found");
          setDirectTaskError(null);
        } else {
          setDirectTaskStatus("error");
          setDirectTaskError(formatApiError(err, { includeCode: true }));
        }
        if (!readOnly) {
          setTab((prev) => (prev === "needs_you" ? "all" : prev));
        }
      });

    return () => {
      alive = false;
    };
  }, [selectedId, unfilteredTasks, loading, api, readOnly, urlTab]);

  // Default active selection to first visible item when current activeId is no longer in tab.
  // NEVER overwrite activeId with tabTasks[0] while a URL selectedId is active.
  useEffect(() => {
    if (selectedId || isTabLoading) return;
    if (allTasks.length === 0) return;
    setActiveId((prev) => {
      if (prev && tabTasks.some((t) => t.id === prev)) return prev;
      return tabTasks[0]?.id;
    });
  }, [tabTasks, allTasks, selectedId, isTabLoading]);

  // Prefetch readConcept for the top 6 Needs you tasks so options & linked concepts appear immediately
  useEffect(() => {
    let alive = true;
    const targets = sortedNeedsYou.slice(0, PREFETCH_INBOX_LIMIT);
    for (const task of targets) {
      const cacheKey = `${task.id}@${task.updated_at}`;
      if (fetchedConceptKeysRef.current.has(cacheKey)) continue;
      fetchedConceptKeysRef.current.add(cacheKey);
      api
        .readConcept(task.id)
        .then((concept) => {
          if (!alive) return;
          setConceptCache((prev) => ({ ...prev, [task.id]: concept }));
        })
        .catch(() => {
          // Ignore prefetch errors; card renders cleanly from list metadata
        });
    }
    return () => {
      alive = false;
    };
  }, [api, sortedNeedsYou]);

  const selectedTask = useMemo(() => {
    if (selectedId) {
      const targetId = activeId && matchesTaskId(activeId, selectedId) ? activeId : selectedId;
      return (
        findTaskById(allTasks, targetId) ??
        findTaskById(unfilteredTasks, targetId) ??
        (directTask && matchesTaskId(directTask.id, targetId) ? directTask : undefined)
      );
    }
    if (!activeId) return tabTasks[0];
    return findTaskById(allTasks, activeId) ?? tabTasks[0];
  }, [selectedId, activeId, allTasks, unfilteredTasks, directTask, tabTasks]);

  selectedTaskBlocksRef.current = selectedTask?.blocks;

  const selectedConcept = selectedTask ? (conceptCache[selectedTask.id] ?? null) : null;

  const projectMap = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const effectiveTasksForPulse = useMemo(
    () => unfilteredTasks.filter((t) => !hiddenInboxIds.has(t.id)),
    [unfilteredTasks, hiddenInboxIds],
  );

  const resolvedAgentStatuses = useMemo(
    () =>
      unifiedAgentStatuses ??
      deriveUnifiedAgentStatuses({
        actors,
        tasks: effectiveTasksForPulse,
        ...(readOnly ? {} : { currentActor: api.actor }),
      }),
    [unifiedAgentStatuses, actors, effectiveTasksForPulse, readOnly, api.actor],
  );

  const explicitTaskOptions = useMemo(
    () => extractTaskOptions(selectedConcept?.extra),
    [selectedConcept?.extra],
  );

  const detailPanels = useMemo(
    () =>
      selectedTask
        ? resolveTaskDetailPanels({
            task: selectedTask,
            viewerActor: api.actor,
            readOnly,
            explicitOptions: explicitTaskOptions,
          })
        : null,
    [selectedTask, api.actor, readOnly, explicitTaskOptions],
  );

  const decisionOptions = detailPanels?.decisionOptions ?? [];
  const decisionOptionsKey = decisionOptions.join("\0");

  useEffect(() => {
    setSelectedOption(decisionOptions[0] ?? "");
  }, [selectedTask?.id, decisionOptionsKey]);

  // Reset inline other-actions disclosure whenever selected task changes
  useEffect(() => {
    setOtherActionsOpen(false);
  }, [selectedTask?.id]);

  // Load selected task concept (links + extra) and activity events
  useEffect(() => {
    if (!selectedTask) {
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

    const populateLinks = (concept: Concept) => {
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
    };

    const cached = conceptCache[selectedTask.id];
    const cacheKey = `${selectedTask.id}@${selectedTask.updated_at}`;
    if (cached && fetchedConceptKeysRef.current.has(cacheKey)) {
      populateLinks(cached);
    } else {
      fetchedConceptKeysRef.current.add(cacheKey);
      api
        .readConcept(selectedTask.id)
        .then((concept) => {
          if (!alive) return;
          setConceptCache((prev) => ({ ...prev, [selectedTask.id]: concept }));
          populateLinks(concept);
        })
        .catch(() => {
          if (alive) {
            setLinkedMeta([]);
          }
        });
    }

    return () => {
      alive = false;
    };
  }, [api, selectedTask?.id, selectedTask?.updated_at]);

  const selectTask = useCallback(
    (id: string) => {
      lastInternalSelectRef.current = id;
      setActiveId(id);
      setNotice(null);
      setAnswerSent(false);
      setError(null);
      setNoteText("");
      setShowReassign(false);
      navigateTo(tasksHref(id, currentTasksHrefOpts), true);
    },
    [currentTasksHrefOpts],
  );

  const openTaskDetail = useCallback(
    (id: string) => {
      lastInternalSelectRef.current = id;
      setActiveId(id);
      setTab("all");
      setUrlTab("all");
      setNotice(null);
      setAnswerSent(false);
      setError(null);
      setNoteText("");
      setShowReassign(false);
      navigateTo(tasksHref(id, { ...currentTasksHrefOpts, tab: "all" }), true);
    },
    [currentTasksHrefOpts],
  );

  const handleClosureChanged = useCallback(async () => {
    await loadTasks({ silent: true });
    onTasksChanged?.();
  }, [loadTasks, onTasksChanged]);

  const handleTabChange = useCallback(
    (nextTab: TaskTab) => {
      if (pendingUndoRef.current) void commitPendingUndo();
      const nextState = isStatusValidForTab(nextTab, statusFilter) ? statusFilter : null;
      if (nextState !== statusFilter) {
        setStatusFilter(nextState);
      }
      setTab(nextTab);
      setUrlTab(nextTab);
      const nextHrefOpts: TasksHrefOptions = {
        ...currentTasksHrefOpts,
        state: nextState,
        tab: nextTab,
      };
      // The user explicitly picked a tab: the deep link is handled, and the stale
      // ?selected= from the previous tab must not pin (or re-switch) the view.
      if (selectedId) {
        handledExternalDeepLinkRef.current = selectedId;
        lastInternalSelectRef.current = undefined;
        setDirectTask(null);
        setDirectTaskStatus("idle");
        setDirectTaskError(null);
        navigateTo(tasksHref(undefined, nextHrefOpts), true);
      } else {
        replaceUrlWithFilters({
          ...activeFilterStateRef.current,
          state: nextState,
          tab: nextTab,
        });
      }
      setReplyOpenId(null);
      setNotice(null);
      setError(null);
    },
    [commitPendingUndo, selectedId, statusFilter, currentTasksHrefOpts, replaceUrlWithFilters],
  );

  const handleSearchKeyDown = useCallback(
    (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (searchInput !== "" || committedQuery !== "") {
          e.preventDefault();
          pendingExactOpenQueryRef.current = null;
          setSearchInput("");
          commitQueryNow("");
        } else {
          e.currentTarget.blur();
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const nextQ = commitQueryNow(e.currentTarget.value);
        if (nextQ === "") {
          pendingExactOpenQueryRef.current = null;
          return;
        }
        if (nextQ === committedQuery) {
          const exact = findExactTaskIdMatch(allTasks, nextQ);
          if (exact) {
            pendingExactOpenQueryRef.current = null;
            openTaskFromExactQuery(exact, tabTasks);
          } else {
            pendingExactOpenQueryRef.current = nextQ;
          }
        } else {
          pendingExactOpenQueryRef.current = nextQ;
        }
      }
    },
    [searchInput, committedQuery, commitQueryNow, allTasks, tabTasks, openTaskFromExactQuery],
  );

  // Queue a 1-tap Approve / Reject / Dismiss with optimistic removal + 4s Undo toast
  const triggerQuickAction = useCallback(
    (task: TaskListItem, action: "approve" | "reject" | "dismiss", resultLabel?: string) => {
      if (readOnly || busy) return;
      const cardActions = resolveInboxCardActions({
        task,
        viewerActor: api.actor,
        readOnly,
        decisionOptions: optionsMap.get(task.id),
      });
      if (action === "dismiss" ? !cardActions.canDismiss : !cardActions.canApproveOrReject) return;

      if (pendingUndoRef.current) {
        void commitPendingUndo();
      }
      if (confirmTimerRef.current) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
      setConfirmToast(null);
      setError(null);
      setNotice(null);

      if (replyOpenId === task.id) setReplyOpenId(null);

      const shortId = shortTaskId(task.id);
      let message: string;
      let tone: "working" | "muted" = "working";
      if (action === "approve") {
        message = `Unblocked ${task.created_by} · ${resultLabel ?? "Approved"} ${shortId}`;
      } else if (action === "reject") {
        message = `${resultLabel ?? "Rejected"} ${shortId} · ${task.created_by}`;
      } else {
        message = `Dismissed ${shortId} · ${task.created_by}`;
        tone = "muted";
      }

      const nextPending: PendingUndoAction = {
        task,
        action,
        ...(resultLabel !== undefined ? { resultText: resultLabel } : {}),
        message,
        tone,
      };
      pendingUndoRef.current = nextPending;
      setPendingUndo(nextPending);

      // Advance focus to next card in filtered queue
      const idx = filteredNeedsYou.findIndex((t) => t.id === task.id);
      const remaining = filteredNeedsYou.filter((t) => t.id !== task.id);
      const nextCard = remaining[Math.min(idx, remaining.length - 1)];
      setActiveId(nextCard?.id);

      undoTimerRef.current = setTimeout(() => {
        void commitPendingUndo();
      }, UNDO_COMMIT_DELAY_MS);
    },
    [readOnly, busy, api.actor, optionsMap, commitPendingUndo, replyOpenId, filteredNeedsYou],
  );

  const handleUndo = useCallback(() => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const restored = pendingUndoRef.current;
    if (!restored) return;
    pendingUndoRef.current = null;
    setPendingUndo(null);
    setActiveId(restored.task.id);
  }, []);

  const focusReplyTextarea = useCallback((taskId: string) => {
    const focusNow = () => {
      const ta = document.querySelector<HTMLTextAreaElement>(
        `textarea[data-reply-textarea="${CSS.escape(taskId)}"]`,
      );
      if (ta) ta.focus({ preventScroll: true });
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(focusNow);
    } else {
      focusNow();
    }
  }, []);

  const loadCommentThread = useCallback(
    async (taskId: string, opts?: { force?: boolean }) => {
      if (!opts?.force && commentThreadsRef.current[taskId] !== undefined) return;
      if (loadingCommentThreadsRef.current.has(taskId)) return;
      loadingCommentThreadsRef.current.add(taskId);
      try {
        const res = await api.listEvents({
          concept_id: taskId,
          kind: "task.commented",
          limit: 50,
        });
        const sorted = extractCommentsFromEvents(res.events);
        setCommentThreadsByTaskId((prev) => ({ ...prev, [taskId]: sorted }));
      } catch {
        // Keep fallback latest_comment visible if fetch fails
      } finally {
        loadingCommentThreadsRef.current.delete(taskId);
      }
    },
    [api],
  );

  const toggleComments = useCallback(
    (task: TaskListItem) => {
      const willExpand = !expandedCommentIds.has(task.id);
      setExpandedCommentIds((prev) => {
        const next = new Set(prev);
        if (next.has(task.id)) {
          next.delete(task.id);
        } else {
          next.add(task.id);
        }
        return next;
      });
      if (willExpand) {
        void loadCommentThread(task.id);
      }
    },
    [expandedCommentIds, loadCommentThread],
  );

  const openInlineReply = useCallback(
    (taskId: string) => {
      if (readOnly) return;
      setActiveId(taskId);
      replyOpenIdRef.current = taskId;
      setReplyOpenId(taskId);
      setError(null);
      const target = allTasks.find((t) => t.id === taskId);
      const commentCount = target ? (target.comment_count ?? (target.latest_comment ? 1 : 0)) : 0;
      if (commentCount > 0) {
        setExpandedCommentIds((prev) => {
          if (prev.has(taskId)) return prev;
          const next = new Set(prev);
          next.add(taskId);
          return next;
        });
        void loadCommentThread(taskId);
      }
      focusReplyTextarea(taskId);
    },
    [readOnly, allTasks, loadCommentThread, focusReplyTextarea],
  );

  const submitInlineReply = useCallback(
    async (task: TaskListItem) => {
      if (readOnly || busy) return;
      const cardActions = resolveInboxCardActions({
        task,
        viewerActor: api.actor,
        readOnly,
        decisionOptions: optionsMap.get(task.id),
      });
      if (!cardActions.canAnswer) return;
      const draft = (replyDrafts[task.id] ?? "").trim();
      if (!draft) return;

      if (pendingUndoRef.current) {
        await commitPendingUndo();
      }

      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        if (task.state === "open") {
          await api.claimTask({ id: task.id });
        }
        const res = await api.updateTask(task.id, {
          state: "done",
          result: draft,
        });
        setReplyDrafts((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
        setCommentThreadsByTaskId((prev) => {
          if (!(task.id in prev)) return prev;
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
        setReplyOpenId((prev) => (prev === task.id ? null : prev));
        setLastResolvedMeta({ at: new Date().toISOString(), actor: task.created_by });

        const toastMsg = res.unblocked_parent
          ? `Answer sent to ${task.created_by} · unblocked ${shortTaskId(res.unblocked_parent)}`
          : `Answer sent to ${task.created_by} · ${shortTaskId(task.id)}`;
        showConfirmToast(toastMsg);

        await loadTasks({ silent: true });
        onTasksChanged?.();
      } catch (err: unknown) {
        setError(formatApiError(err, { includeCode: true }));
      } finally {
        setBusy(false);
      }
    },
    [
      readOnly,
      busy,
      optionsMap,
      replyDrafts,
      commitPendingUndo,
      api,
      showConfirmToast,
      loadTasks,
      onTasksChanged,
    ],
  );

  const toggleExpandContext = useCallback(
    (task: TaskListItem) => {
      setExpandedContextIds((prev) => ({ ...prev, [task.id]: !prev[task.id] }));
      const cacheKey = `${task.id}@${task.updated_at}`;
      if (!fetchedConceptKeysRef.current.has(cacheKey)) {
        fetchedConceptKeysRef.current.add(cacheKey);
        api
          .readConcept(task.id)
          .then((concept) => {
            setConceptCache((prev) => ({ ...prev, [task.id]: concept }));
          })
          .catch(() => {});
      }
    },
    [api],
  );

  const handleCopyDeepLink = useCallback(async (taskId: string) => {
    const href = `${window.location.origin}${withBasePath(tasksHref(taskId))}`;
    const ok = await copyTextToClipboard(href);
    if (ok) {
      setCopiedLinkId(taskId);
      setTimeout(() => {
        setCopiedLinkId((prev) => (prev === taskId ? null : prev));
      }, 2000);
    }
  }, []);

  // Desktop keyboard shortcuts for Needs you inbox: j/k/a/r/x/Esc/z
  useEffect(() => {
    if (tab !== "needs_you" || readOnly) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "Escape") {
        if (replyOpenIdRef.current !== null) {
          e.preventDefault();
          replyOpenIdRef.current = null;
          setReplyOpenId(null);
        }
        return;
      }

      if (isEditableElement(e.target)) return;

      if (e.key === "z" && pendingUndoRef.current) {
        e.preventDefault();
        handleUndo();
        return;
      }

      if (filteredNeedsYou.length === 0) return;
      const currentIdx = filteredNeedsYou.findIndex((t) => t.id === selectedTask?.id);
      const activeCard = currentIdx >= 0 ? filteredNeedsYou[currentIdx] : filteredNeedsYou[0];

      if (e.key === "j") {
        e.preventDefault();
        const nextIdx = currentIdx < 0 ? 0 : Math.min(currentIdx + 1, filteredNeedsYou.length - 1);
        const nextTask = filteredNeedsYou[nextIdx];
        if (nextTask) selectTask(nextTask.id);
      } else if (e.key === "k") {
        e.preventDefault();
        const prevIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
        const prevTask = filteredNeedsYou[prevIdx];
        if (prevTask) selectTask(prevTask.id);
      } else if (e.key === "a" && activeCard) {
        const opts = optionsMap.get(activeCard.id);
        const cardActions = resolveInboxCardActions({
          task: activeCard,
          viewerActor: api.actor,
          readOnly,
          decisionOptions: opts,
        });
        if (cardActions.canApproveOrReject) {
          e.preventDefault();
          const { approveLabel } = getApprovalActionLabels(opts);
          triggerQuickAction(activeCard, "approve", approveLabel);
        }
      } else if (e.key === "r" && activeCard) {
        const cardActions = resolveInboxCardActions({
          task: activeCard,
          viewerActor: api.actor,
          readOnly,
          decisionOptions: optionsMap.get(activeCard.id),
        });
        if (cardActions.canAnswer) {
          e.preventDefault();
          openInlineReply(activeCard.id);
        }
      } else if (e.key === "c" && activeCard) {
        const count = activeCard.comment_count ?? (activeCard.latest_comment ? 1 : 0);
        if (count > 0) {
          e.preventDefault();
          toggleComments(activeCard);
        }
      } else if (e.key === "x" && activeCard) {
        const opts = optionsMap.get(activeCard.id);
        const cardActions = resolveInboxCardActions({
          task: activeCard,
          viewerActor: api.actor,
          readOnly,
          decisionOptions: opts,
        });
        if (cardActions.isApproval) {
          if (cardActions.canApproveOrReject) {
            e.preventDefault();
            const { rejectLabel } = getApprovalActionLabels(opts);
            triggerQuickAction(activeCard, "reject", rejectLabel);
          }
        } else if (cardActions.canDismiss) {
          e.preventDefault();
          triggerQuickAction(activeCard, "dismiss");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    tab,
    readOnly,
    api.actor,
    replyOpenId,
    filteredNeedsYou,
    selectedTask?.id,
    optionsMap,
    handleUndo,
    selectTask,
    triggerQuickAction,
    openInlineReply,
    toggleComments,
  ]);

  const formatErr = (err: unknown): string => formatApiError(err, { includeCode: true });

  // Non-inbox detail handlers (derived via pure resolveTaskDetailPanels helper)
  const isAssignedToOther = detailPanels?.isAssignedToOther ?? false;
  const isClaimedByOther = detailPanels?.isClaimedByOther ?? false;
  const isClaimedByMe = detailPanels?.isClaimedByViewer ?? false;
  const isFinished = detailPanels?.isFinished ?? false;
  const hasPendingClosure = detailPanels?.hasPendingClosure ?? false;
  const canClaim = detailPanels?.canClaim ?? false;
  const canReassign = detailPanels?.canReassign ?? false;
  const canCompleteOrCancel = detailPanels?.canCompleteOrCancel ?? false;

  const effectiveChosenOption =
    detailPanels?.decisionMode === "decision"
      ? decisionOptions.includes(selectedOption)
        ? selectedOption
        : (decisionOptions[0] ?? "")
      : "";

  const canSubmitDecision =
    selectedTask !== undefined &&
    Boolean(detailPanels?.showDecisionCard) &&
    (effectiveChosenOption.trim() !== "" || noteText.trim() !== "");

  const submitAnswer = async () => {
    if (!selectedTask || !canSubmitDecision || busy) return;
    const note = noteText.trim();
    const chosen = effectiveChosenOption.trim();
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
      await loadTasks({ silent: true });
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
      await loadTasks({ silent: true });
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
      await loadTasks({ silent: true });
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
      await loadTasks({ silent: true });
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReplyWithoutClosing = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedTask || busy) return;
    const trimmed = noteText.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setAnswerSent(false);
    try {
      await api.updateTask(selectedTask.id, { comment: trimmed });
      setNoteText("");
      setNotice("Reply posted without closing.");
      const ev = await api.listEvents({ concept_id: selectedTask.id, limit: 50 });
      setEvents([...ev.events].reverse());
      setCommentThreadsByTaskId((prev) => ({
        ...prev,
        [selectedTask.id]: extractCommentsFromEvents(ev.events),
      }));
      await loadTasks({ silent: true });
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
      setCommentThreadsByTaskId((prev) => ({
        ...prev,
        [selectedTask.id]: extractCommentsFromEvents(ev.events),
      }));
      await loadTasks({ silent: true });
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
      await loadTasks({ silent: true });
      onTasksChanged?.();
    } catch (err: unknown) {
      setError(formatErr(err));
    } finally {
      setBusy(false);
    }
  };

  const blockedTask = resolveDependentTask(selectedTask?.blocks);
  const blockingCallout = useMemo(
    () =>
      selectedTask
        ? resolveBlockingCallout({
            task: selectedTask,
            dependentTask: blockedTask,
            viewerActor: api.actor,
            readOnly,
          })
        : null,
    [selectedTask, blockedTask, api.actor, readOnly],
  );
  const projectRecord = selectedTask?.project ? projectMap.get(selectedTask.project) : undefined;
  const tabCountsUnknown =
    loadError !== null || (loading && tabCounts === null && unfilteredTasks.length === 0);

  const selectedInboxTask =
    tab === "needs_you"
      ? (filteredNeedsYou.find((t) => t.id === selectedTask?.id) ??
        filteredNeedsYou[0] ??
        pendingClosures[0])
      : undefined;

  // Fetch dependent (`blocks`) tasks via GET /api/v1/tasks/{id} whenever they are not present in the
  // loaded page (e.g. different tab or pagination), and keep them fresh after mutations/reopens.
  const neededBlockedIds = useMemo(() => {
    const ids = new Set<string>();
    if (selectedTask?.blocks && !taskMap.has(selectedTask.blocks)) {
      ids.add(selectedTask.blocks);
    }
    if (selectedInboxTask?.blocks && !taskMap.has(selectedInboxTask.blocks)) {
      ids.add(selectedInboxTask.blocks);
    }
    if (tab === "needs_you") {
      for (const t of filteredNeedsYou.slice(0, PREFETCH_INBOX_LIMIT)) {
        if (t.blocks && !taskMap.has(t.blocks)) {
          ids.add(t.blocks);
        }
      }
    }
    return [...ids].sort();
  }, [selectedTask?.blocks, selectedInboxTask?.blocks, tab, filteredNeedsYou, taskMap]);
  const neededBlockedIdsKey = neededBlockedIds.join("\0");

  useEffect(() => {
    if (neededBlockedIds.length === 0) return;
    const controller = new AbortController();
    let alive = true;

    for (const depId of neededBlockedIds) {
      api
        .getTask(depId, { signal: controller.signal })
        .then((fetched) => {
          if (!alive) return;
          setRelatedTasksById((prev) => ({ ...prev, [depId]: fetched }));
        })
        .catch((err: unknown) => {
          if (!alive || isAbortError(err)) return;
          if (err instanceof ApiError && (err.status === 404 || err.code === "NOT_FOUND")) {
            setRelatedTasksById((prev) => ({ ...prev, [depId]: null }));
          }
        });
    }

    return () => {
      alive = false;
      controller.abort();
    };
  }, [api, neededBlockedIdsKey, selectedTask?.state, selectedTask?.updated_at, relatedRefreshSeq]);

  useEffect(() => {
    railRef.current?.scrollTo({ top: 0 });
  }, [selectedInboxTask?.id]);

  // Refresh cached thread if a newer comment arrived for an expanded card
  useEffect(() => {
    for (const task of filteredNeedsYou) {
      if (!expandedCommentIds.has(task.id)) continue;
      const latestSeq = task.latest_comment?.seq;
      if (latestSeq === undefined) continue;
      const cached = commentThreadsRef.current[task.id];
      if (cached !== undefined && (cached[0]?.seq ?? -1) < latestSeq) {
        void loadCommentThread(task.id, { force: true });
      }
    }
  }, [filteredNeedsYou, expandedCommentIds, loadCommentThread]);

  const selectedInboxProject = selectedInboxTask?.project
    ? projectMap.get(selectedInboxTask.project)
    : undefined;

  const selectedInboxBlocked = resolveDependentTask(selectedInboxTask?.blocks);

  const showDeepLinkResolvedBanner =
    selectedTask !== undefined &&
    isFinishedTask(selectedTask) &&
    deepLinkedId !== undefined &&
    matchesTaskId(selectedTask.id, deepLinkedId);

  const lastResolvedText = useMemo(() => {
    if (lastResolvedMeta) {
      const rel = formatRelativeTime(lastResolvedMeta.at, nowMs);
      return rel === "now"
        ? `Last unblocked just now (${lastResolvedMeta.actor})`
        : `Last unblocked ${rel} ago (${lastResolvedMeta.actor})`;
    }
    const latestDone = doneTasks
      .filter((t) => t.assignee === api.actor)
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
    if (!latestDone) return null;
    const rel = formatRelativeTime(latestDone.updated_at, nowMs);
    return rel === "now" ? "Last unblocked just now" : `Last unblocked ${rel} ago`;
  }, [lastResolvedMeta, doneTasks, api.actor, nowMs]);

  const activeToastMessage = pendingUndo?.message ?? confirmToast?.message ?? null;
  const currentAppPathname =
    typeof window !== "undefined" ? stripBasePath(window.location.pathname) : "";
  const isInboxRoute = currentAppPathname === "/inbox" || currentAppPathname.startsWith("/inbox/");
  const showMobileDetail =
    isMobile &&
    Boolean(selectedId) &&
    (Boolean(selectedTask) ||
      directTaskStatus === "loading" ||
      directTaskStatus === "not_found" ||
      directTaskStatus === "error") &&
    !(isInboxRoute && tab === "needs_you" && !readOnly);

  const showLoadMoreFooter =
    !isTabLoading &&
    !loadError &&
    (tasksHasMore || (tasksTotal !== null && tasksTotal > unfilteredTasks.length));

  const renderLoadMoreFooter = () => {
    if (!showLoadMoreFooter) return null;
    const hiddenDelta = tab === "needs_you" ? hiddenNeedsYouCount : 0;
    const shownCount = Math.max(0, unfilteredTasks.length - hiddenDelta);
    const totalCount = Math.max(shownCount, (tasksTotal ?? unfilteredTasks.length) - hiddenDelta);
    return (
      <div class="tasks-load-more-bar" data-testid="tasks-load-more-bar">
        <span class="tasks-load-more-count">
          Showing {shownCount} of {totalCount}{" "}
          {hasActiveSearchOrFilter ? "matching tasks" : "tasks"}
        </span>
        <button
          type="button"
          class="btn btn-sm tasks-load-more-btn"
          data-testid="tasks-load-more"
          disabled={loadingMore}
          onClick={() => void loadMoreTasks()}
        >
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      </div>
    );
  };

  const renderTaskDetailContent = () => {
    if (!selectedTask) {
      if (selectedId) {
        if (directTaskStatus === "loading" || loading) {
          return (
            <div class="task-not-found-state" data-testid="selected-task-loading" role="status">
              <TurningPages mode="loop" size={24} />
              <p class="task-not-found-text">
                Loading task <span class="mono">{selectedId}</span>…
              </p>
            </div>
          );
        }
        if (directTaskStatus === "not_found") {
          return (
            <div class="task-not-found-state" data-testid="task-not-found-state" role="status">
              <h2 class="task-not-found-title">Task not found</h2>
              <p class="task-not-found-text">
                No task matching <span class="mono">{selectedId}</span> could be found or you do not
                have access to it.
              </p>
            </div>
          );
        }
        if (directTaskStatus === "error") {
          return (
            <div class="banner banner-error" role="alert" data-testid="selected-task-error">
              Could not load task <span class="mono">{selectedId}</span>.{" "}
              {directTaskError ?? "Unexpected error."}
            </div>
          );
        }
      }
      return (
        <div class="muted" style={{ paddingTop: "12px", fontSize: "13.5px" }}>
          {readOnly
            ? "Select a task to inspect its details and activity."
            : "Select a task to inspect, answer, comment, or reassign."}
        </div>
      );
    }

    const matchesActiveFilters = doesTaskMatchActiveFilters(selectedTask, activeFilterState, tab);
    const isSelectedOutsideFilters = !matchesActiveFilters;
    const isSelectedOutsideTab = !tabTasks.some((t) => t.id === selectedTask.id);
    const isSelectedOutsidePage = !unfilteredTasks.some((t) => t.id === selectedTask.id);
    const showOutsideNotice = isSelectedOutsideFilters || isSelectedOutsideTab;
    const outsideIsProjectOnly = isSelectedOutsideFilters && isOnlyProjectFilter;
    const outsideIsActiveFilters = isSelectedOutsideFilters && !isOnlyProjectFilter;

    const renderOtherActionsDisclosure = () => (
      <div class="task-other-actions" data-testid="task-other-actions">
        <button
          type="button"
          class="btn btn-ghost btn-sm task-other-actions-toggle"
          aria-expanded={otherActionsOpen}
          onClick={() => setOtherActionsOpen((v) => !v)}
        >
          {otherActionsOpen ? "Hide other actions ▴" : "Other actions ▾"}
        </button>
        {otherActionsOpen && (
          <div class="task-other-actions-panel">
            <form class="stack" style={{ gap: "10px" }} onSubmit={handleReplyWithoutClosing}>
              <div class="field" style={{ marginBottom: 0 }}>
                <label for="task-other-note-input">
                  {selectedTask.created_by.startsWith("agent:") ? "Note for the agent" : "Note"}
                </label>
                <textarea
                  id="task-other-note-input"
                  class="textarea"
                  style={{ minHeight: "64px" }}
                  placeholder="Add context or feedback without closing the task..."
                  value={noteText}
                  disabled={busy}
                  onInput={(e) => setNoteText(e.currentTarget.value)}
                />
              </div>
              <div class="decision-actions">
                <button type="submit" class="btn" disabled={busy || noteText.trim() === ""}>
                  Reply without closing
                </button>
                {canReassign && (
                  <button
                    type="button"
                    class="btn"
                    disabled={busy}
                    onClick={() => setShowReassign((v) => !v)}
                  >
                    Reassign
                  </button>
                )}
                {canClaim && (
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
              {showReassign && canReassign && (
                <div
                  class="row"
                  style={{
                    borderTop: "1px solid var(--border)",
                    paddingTop: "12px",
                    flexWrap: "nowrap",
                  }}
                >
                  <input
                    id="task-other-reassign-input"
                    class="input mono"
                    list="loredesk-actors-list-other"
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
                  <datalist id="loredesk-actors-list-other">
                    {actors.map((a) => (
                      <option key={a.id} value={a.id} />
                    ))}
                  </datalist>
                  <button
                    type="button"
                    class="btn"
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
          </div>
        )}
      </div>
    );

    const showUnblocksHint = isTaskActivelyBlocking(selectedTask, blockedTask, {
      requireKnownBlocked: true,
    });

    return (
      <div class="task-detail-inner">
        {showOutsideNotice && (
          <div
            class="tasks-outside-view-notice"
            role="status"
            data-testid="selected-outside-view-notice"
          >
            <span>
              {outsideIsActiveFilters
                ? "This task doesn't match your active filters."
                : outsideIsProjectOnly
                  ? "Task is outside the current project filter."
                  : isSelectedOutsidePage
                    ? "Task is outside the currently loaded page."
                    : "Task is outside the current view."}
            </span>
            {outsideIsActiveFilters && (
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="outside-notice-clear-filters"
                onClick={handleClearAllFilters}
              >
                Clear filters
              </button>
            )}
            {outsideIsProjectOnly && (
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onClick={() => handleProjectFilterChange(null)}
              >
                Show all projects
              </button>
            )}
          </div>
        )}

        {showDeepLinkResolvedBanner && (
          <div class="inbox-resolved-banner" role="status" data-testid="deep-link-resolved-banner">
            <IconCheck size={15} />
            <span>{formatResolvedBanner(selectedTask, nowMs)}</span>
          </div>
        )}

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
              {selectedTask.assignee === api.actor ? "You" : (selectedTask.assignee ?? "Anyone")}
            </strong>
          </span>
          {selectedTask.due && (
            <span class="meta-chip">
              <span class="meta-chip-label">Due</span>
              <strong>{formatDueDate(selectedTask.due, nowMs)}</strong>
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

        <ProposedClosureBanner
          task={selectedTask}
          api={api}
          viewerActor={api.actor}
          readOnly={readOnly}
          nowMs={nowMs}
          onChanged={handleClosureChanged}
        />

        {detailPanels?.showOtherActions && hasPendingClosure && renderOtherActionsDisclosure()}

        {blockingCallout?.variant === "blocking" && (
          <div class="blocking-callout" data-testid="blocking-callout">
            <span class="blocking-callout-left">
              <IconClockAlert size={16} />
              <span>
                <strong class="mono">{blockingCallout.waitingActor}</strong>{" "}
                {blockingCallout.message}
              </span>
            </span>
            <Link href={tasksHref(blockingCallout.targetId)} class="blocking-callout-id">
              {blockingCallout.targetShortId}
            </Link>
          </div>
        )}

        {blockingCallout?.variant === "related" && (
          <div class="related-task-callout" data-testid="related-task-callout">
            <span class="related-task-callout-left">
              <span>{blockingCallout.message}</span>
            </span>
            <Link href={tasksHref(blockingCallout.targetId)} class="related-task-callout-id">
              {blockingCallout.targetShortId}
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
            Assigned to <span class="mono">{selectedTask.assignee}</span> — only the assignee can
            claim, complete, or cancel this task.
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

        {/* Decision / Answer card (shown only for actionable pending tasks assigned to the current human viewer) */}
        {detailPanels?.showDecisionCard && (
          <form
            class="decision-card"
            data-testid="decision-card"
            data-decision-mode={detailPanels.decisionMode}
            onSubmit={handleAnswerSubmit}
          >
            <div class="decision-heading">
              {detailPanels.decisionMode === "decision" ? "Your decision" : "Your answer"}
            </div>

            {detailPanels.decisionMode === "decision" && decisionOptions.length > 0 && (
              <div class="decision-options">
                {decisionOptions.map((opt) => {
                  const active = effectiveChosenOption === opt;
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
            )}

            <div class="field" style={{ marginBottom: 0 }}>
              <label for="task-answer-input">
                {detailPanels.decisionMode === "answer"
                  ? "Answer"
                  : selectedTask.created_by.startsWith("agent:")
                    ? "Note for the agent"
                    : "Note"}
              </label>
              <textarea
                id="task-answer-input"
                class="textarea"
                style={{ minHeight: "64px" }}
                placeholder={
                  detailPanels.decisionMode === "answer"
                    ? selectedTask.created_by.startsWith("agent:")
                      ? "Write your answer for the agent..."
                      : "Write your answer..."
                    : "Add context or instructions for the agent..."
                }
                value={noteText}
                disabled={busy}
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
                <button type="submit" class="btn btn-primary" disabled={busy || !canSubmitDecision}>
                  Send answer
                </button>
                {canReassign && (
                  <button
                    type="button"
                    class="btn"
                    disabled={busy}
                    onClick={() => setShowReassign((v) => !v)}
                  >
                    Reassign
                  </button>
                )}
                {canClaim && (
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
                {selectedTask.blocks && showUnblocksHint && (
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

            {showReassign && canReassign && (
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

        {detailPanels?.showOtherActions && !hasPendingClosure && renderOtherActionsDisclosure()}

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
    );
  };

  const exactMatchOutsideTab = useMemo(() => {
    if (committedQuery === "" || tab === "all") return undefined;
    const match =
      findExactTaskIdMatch(allTasks, committedQuery) ?? exactOutsideTabMatch ?? undefined;
    if (!match) return undefined;
    return tabTasks.some((t) => t.id === match.id) ? undefined : match;
  }, [committedQuery, tab, allTasks, exactOutsideTabMatch, tabTasks]);

  const renderExactOutsideTabNotice = () => {
    if (!exactMatchOutsideTab) return null;
    return (
      <div
        class="tasks-outside-view-notice"
        role="status"
        data-testid="tasks-exact-outside-tab"
        style={{ marginBottom: "8px" }}
      >
        <span>This task is outside the current tab.</span>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="tasks-exact-show-in-all"
          onClick={() => openTaskDetail(exactMatchOutsideTab.id)}
        >
          Show in All
        </button>
      </div>
    );
  };

  const renderProjectFilterEmpty = () => (
    <div class="tasks-project-filter-empty" data-testid="tasks-project-filter-empty" role="status">
      <p class="tasks-project-filter-empty-text">
        {projectFilterEmptyMessage(tab, activeProjectFilterLabel, isNoProjectFilter)}
      </p>
      <button
        type="button"
        class="btn tasks-project-filter-show-all"
        data-testid="tasks-project-filter-show-all"
        onClick={() => handleProjectFilterChange(null)}
      >
        Show all projects
      </button>
    </div>
  );

  const renderActiveFilterEmpty = () => {
    const serverTotal = allTabCount;
    if (serverTotal === 0) {
      if (isOnlyProjectFilter) {
        return renderProjectFilterEmpty();
      }
      return (
        <div class="tasks-filter-empty" data-testid="tasks-filter-empty" role="status">
          <p class="tasks-filter-empty-title">
            {isOnlyQueryFilter
              ? `No tasks match “${committedQuery}”.`
              : "No tasks match your search or filters."}
          </p>
          <p class="tasks-filter-empty-sub">
            Try a different task ID, title, or clear the filters.
          </p>
          <button
            type="button"
            class="btn"
            data-testid="tasks-filter-empty-clear"
            onClick={handleClearAllFilters}
          >
            Clear filters
          </button>
        </div>
      );
    }
    if (committedQuery !== "" && tab !== "all") {
      return (
        <div class="tasks-filter-empty" data-testid="tasks-tab-filter-empty" role="status">
          <p class="tasks-filter-empty-title">No matches in this view.</p>
          <button
            type="button"
            class="btn"
            data-testid="tasks-show-all-matching"
            onClick={() => handleTabChange("all")}
          >
            Show all matching tasks
          </button>
        </div>
      );
    }
    if (isOnlyProjectFilter) {
      return renderProjectFilterEmpty();
    }
    return (
      <div class="tasks-filter-empty" data-testid="tasks-filter-empty" role="status">
        <p class="tasks-filter-empty-title">No matches in this view.</p>
        <button type="button" class="btn" onClick={handleClearAllFilters}>
          Clear filters
        </button>
      </div>
    );
  };

  const agentActors = useMemo(
    () => actors.filter((a) => a.kind === "agent" || a.id.startsWith("agent:")),
    [actors],
  );

  const assigneeSelectActors = useMemo(() => {
    if (tab === "waiting_on_agents") return agentActors;
    if (!readOnly && api.actor) {
      return actors.filter((a) => a.id !== api.actor);
    }
    return actors;
  }, [tab, agentActors, actors, readOnly, api.actor]);

  const assigneeHasExplicitFallback = useMemo(() => {
    if (assigneeFilter === null) return false;
    if (tab === "waiting_on_agents") {
      if (assigneeFilter === "agent:") return false;
      return !agentActors.some((a) => a.id === assigneeFilter);
    }
    if (
      assigneeFilter === UNASSIGNED_FILTER ||
      assigneeFilter === "human:" ||
      assigneeFilter === "agent:" ||
      (!readOnly && api.actor && assigneeFilter === api.actor)
    ) {
      return false;
    }
    return !assigneeSelectActors.some((a) => a.id === assigneeFilter);
  }, [assigneeFilter, tab, agentActors, readOnly, api.actor, assigneeSelectActors]);

  return (
    <div class="tasks-page">
      <TopBar
        breadcrumbs={[{ label: deskName, href: "/" }, { label: readOnly ? "Tasks" : "My tasks" }]}
      />

      {showMobileDetail ? (
        <>
          <div class="mobile-detail-backbar" data-testid="task-mobile-backbar">
            <button
              type="button"
              class="btn btn-ghost mobile-back-btn"
              onClick={() => {
                lastInternalSelectRef.current = undefined;
                setActiveId(undefined);
                setDirectTask(null);
                setDirectTaskStatus("idle");
                setDirectTaskError(null);
                navigateTo(tasksHref(undefined, currentTasksHrefOpts));
              }}
            >
              ← Back to tasks
            </button>
            <span class="mono muted">{shortTaskId(selectedTask?.id ?? selectedId ?? "")}</span>
          </div>

          {(error || notice) && (
            <div class="tasks-alerts-band">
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

          <div class="task-detail-col task-detail-mobile-view">{renderTaskDetailContent()}</div>
        </>
      ) : (
        <>
          <div class="tasks-header-band">
            <div class="tasks-title-line">
              <h1 class="page-title">{readOnly ? "Tasks" : "My tasks"}</h1>
              <span class="tasks-subline">
                {loadError ? (
                  "Tasks unavailable"
                ) : readOnly ? (
                  `${allTabCount} ${allTabCount === 1 ? "task" : "tasks"}`
                ) : needsYouCount > 0 ? (
                  <>
                    <strong>{needsYouCount} waiting</strong>
                    {blockingCount > 0
                      ? ` · ${blockingCount} blocking ${blockingCount === 1 ? "agent" : "agents"}`
                      : ""}
                  </>
                ) : projectFilter !== null ? (
                  projectFilterSubline({
                    label: activeProjectFilterLabel,
                    filteredWaiting: needsYouCount,
                    unfilteredWaiting: unfilteredWaitingCount,
                    isNoProject: isNoProjectFilter,
                  })
                ) : (
                  "Inbox zero · all agents unblocked"
                )}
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
                    onClick={() => handleTabChange("needs_you")}
                  >
                    Needs you{" "}
                    <span class="underline-tab-count">
                      {tabCountsUnknown ? "–" : needsYouCount}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "waiting_on_agents"}
                    class={`underline-tab${tab === "waiting_on_agents" ? " active" : ""}`}
                    onClick={() => handleTabChange("waiting_on_agents")}
                  >
                    Waiting on agents{" "}
                    <span class="underline-tab-count">
                      {tabCountsUnknown ? "–" : waitingOnAgentsCount}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "created_by_me"}
                    class={`underline-tab${tab === "created_by_me" ? " active" : ""}`}
                    onClick={() => handleTabChange("created_by_me")}
                  >
                    Created by me{" "}
                    <span class="underline-tab-count">
                      {tabCountsUnknown ? "–" : createdByMeCount}
                    </span>
                  </button>
                </>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={tab === "done"}
                class={`underline-tab${tab === "done" ? " active" : ""}`}
                onClick={() => handleTabChange("done")}
              >
                Done
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "all"}
                class={`underline-tab${tab === "all" ? " active" : ""}`}
                onClick={() => handleTabChange("all")}
              >
                All <span class="underline-tab-count">{tabCountsUnknown ? "–" : allTabCount}</span>
              </button>
            </div>

            <div class="tasks-filter-bar" data-testid="tasks-filter-bar">
              <div class="tasks-search">
                <span class="tasks-search-icon" aria-hidden="true">
                  <IconSearch size={14} />
                </span>
                <input
                  ref={searchInputElRef}
                  type="search"
                  id="tasks-search-input"
                  data-testid="tasks-search-input"
                  // biome-ignore lint/a11y/noRedundantRoles: explicit searchbox role per tasks-search-filter spec
                  role="searchbox"
                  aria-label="Search tasks by ID or title"
                  autocomplete="off"
                  spellcheck={false}
                  maxLength={MAX_TASK_SEARCH_LENGTH}
                  placeholder="Search by task ID or title…"
                  class="tasks-search-input"
                  value={searchInput}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  onInput={(e) => handleSearchInputChange(e.currentTarget.value)}
                  onKeyDown={handleSearchKeyDown}
                />
                {searchInput === "" && !searchFocused && (
                  <span class="kbd-hint tasks-search-kbd" aria-hidden="true">
                    /
                  </span>
                )}
                {searchInput !== "" && (
                  <button
                    type="button"
                    class="tasks-search-clear"
                    data-testid="tasks-search-clear"
                    aria-label="Clear search"
                    onClick={handleClearSearch}
                  >
                    <IconClose size={13} />
                  </button>
                )}
              </div>

              <button
                type="button"
                class={`tasks-filter-toggle${activeFacetCount > 0 ? " is-active" : ""}`}
                data-testid="tasks-filter-toggle"
                aria-expanded={mobileFiltersOpen}
                aria-controls="tasks-filter-panel"
                onClick={() => setMobileFiltersOpen((v) => !v)}
              >
                {activeFacetCount > 0 ? `Filters (${activeFacetCount})` : "Filters"}
              </button>

              <div
                id="tasks-filter-panel"
                class={`tasks-filter-panel${mobileFiltersOpen ? " is-open" : ""}`}
                data-testid="tasks-filter-panel"
              >
                <select
                  id="tasks-project-filter-select"
                  aria-label="Filter by project"
                  data-testid="tasks-project-filter"
                  class={`tasks-filter-select${projectFilter !== null ? " is-active" : ""}`}
                  value={projectFilter ?? ""}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    handleProjectFilterChange(val === "" ? null : val);
                  }}
                >
                  <option value="">All projects</option>
                  {projectFilterOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                <select
                  id="tasks-status-filter-select"
                  aria-label="Filter by status"
                  data-testid="tasks-status-filter"
                  class={`tasks-filter-select${statusFilter !== null ? " is-active" : ""}`}
                  value={statusFilter ?? ""}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    handleStatusFilterChange(val === "" ? null : (val as TaskStateName));
                  }}
                >
                  {statusFilterOptions.map((opt) => (
                    <option key={opt.value || "default"} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                {tab !== "needs_you" && (
                  <select
                    id="tasks-assignee-filter-select"
                    aria-label="Filter by assignee"
                    data-testid="tasks-assignee-filter"
                    class={`tasks-filter-select${assigneeFilter !== null ? " is-active" : ""}`}
                    value={assigneeFilter ?? ""}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      handleAssigneeFilterChange(val === "" ? null : val);
                    }}
                  >
                    {tab === "waiting_on_agents" ? (
                      <>
                        <option value="">Any agent</option>
                        <option value="agent:">Agents</option>
                        {assigneeSelectActors.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name || a.id}
                          </option>
                        ))}
                      </>
                    ) : (
                      <>
                        <option value="">Anyone</option>
                        {!readOnly && api.actor && (
                          <option value={api.actor}>Assigned to me</option>
                        )}
                        <option value={UNASSIGNED_FILTER}>Unassigned</option>
                        <option value="human:">Humans</option>
                        <option value="agent:">Agents</option>
                        {assigneeSelectActors.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name || a.id}
                          </option>
                        ))}
                      </>
                    )}
                    {assigneeHasExplicitFallback && assigneeFilter !== null && (
                      <option value={assigneeFilter}>{assigneeFilter}</option>
                    )}
                  </select>
                )}

                <select
                  id="tasks-priority-filter-select"
                  aria-label="Filter by priority"
                  data-testid="tasks-priority-filter"
                  class={`tasks-filter-select${priorityFilter !== null ? " is-active" : ""}`}
                  value={priorityFilter === null ? "" : String(priorityFilter)}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    handlePriorityFilterChange(val === "" ? null : Number.parseInt(val, 10));
                  }}
                >
                  <option value="">Any priority</option>
                  <option value="0">Urgent</option>
                  <option value="1">High</option>
                  <option value="2">Normal</option>
                  <option value="3">Low</option>
                </select>
              </div>

              {(hasActiveSearchOrFilter || showSearching) && (
                <span
                  class="tasks-filter-count"
                  aria-live="polite"
                  data-testid="tasks-filter-count"
                >
                  {showSearching
                    ? "Searching…"
                    : tasksTotal !== null
                      ? `${tasksTotal} ${tasksTotal === 1 ? "matching task" : "matching tasks"}`
                      : ""}
                </span>
              )}

              {(hasActiveSearchOrFilter || searchInput.trim() !== "") && (
                <button
                  type="button"
                  class="tasks-filter-clear btn btn-ghost"
                  data-testid="tasks-filter-clear"
                  onClick={handleClearAllFilters}
                >
                  Clear filters
                </button>
              )}
            </div>
          </div>

          {(error || notice) && (
            <div class="tasks-alerts-band">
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

          {!selectedId &&
          !isTabLoading &&
          !loadError &&
          hasActiveSearchOrFilter &&
          allTabCount === 0 ? (
            renderActiveFilterEmpty()
          ) : tab === "needs_you" && !readOnly ? (
            <div class="inbox-workspace" data-testid="mobile-inbox-workspace">
              <div class="inbox-stream-pane">
                <div class="inbox-stream-inner">
                  {!isTabLoading && !loadError && renderExactOutsideTabNotice()}
                  {!isTabLoading && !loadError && (
                    <PendingClosuresCard
                      proposals={pendingClosures}
                      api={api}
                      readOnly={readOnly}
                      nowMs={nowMs}
                      onSelectTask={openTaskDetail}
                      onChanged={handleClosureChanged}
                    />
                  )}

                  {!isTabLoading && !loadError && regularNeedsYou.length > 0 && (
                    <div class="inbox-filter-strip">
                      <fieldset class="inbox-filter-pills" aria-label="Filter inbox items">
                        <button
                          type="button"
                          class={`inbox-filter-pill${inboxFilter === "all" ? " active" : ""}`}
                          aria-pressed={inboxFilter === "all"}
                          onClick={() => setInboxFilter("all")}
                        >
                          <span>All</span>
                          <span class="inbox-pill-count">{regularNeedsYou.length}</span>
                        </button>
                        <button
                          type="button"
                          class={`inbox-filter-pill${inboxFilter === "approvals" ? " active" : ""}`}
                          aria-pressed={inboxFilter === "approvals"}
                          onClick={() => setInboxFilter("approvals")}
                        >
                          <span>Approvals</span>
                          <span class="inbox-pill-count">{approvalCount}</span>
                        </button>
                        <button
                          type="button"
                          class={`inbox-filter-pill${inboxFilter === "questions" ? " active" : ""}`}
                          aria-pressed={inboxFilter === "questions"}
                          onClick={() => setInboxFilter("questions")}
                        >
                          <span>Questions</span>
                          <span class="inbox-pill-count">{questionCount}</span>
                        </button>
                      </fieldset>

                      {pendingSleepCount > 0 && (
                        <Link
                          href={sleepHref()}
                          class="inbox-brief-chip"
                          data-testid="inbox-brief-chip"
                        >
                          <IconMoon size={14} />
                          <span>Brief · {pendingSleepCount}</span>
                        </Link>
                      )}
                    </div>
                  )}

                  {isTabLoading ? (
                    <div
                      class="muted ld-loading-state"
                      style={{ padding: "12px 4px", fontSize: "13px" }}
                    >
                      <TurningPages mode="loop" size={24} />
                      <span>Loading tasks...</span>
                    </div>
                  ) : loadError ? (
                    <div class="banner banner-error" role="alert" data-testid="tasks-load-error">
                      Could not load tasks. {loadError}
                    </div>
                  ) : sortedNeedsYou.length === 0 && pendingUndo !== null ? (
                    <div class="inbox-empty-card" data-testid="inbox-pending-commit">
                      <div class="inbox-empty-icon-tile" aria-hidden="true">
                        <IconCheck size={22} />
                      </div>
                      <h2 class="inbox-empty-title">All caught up</h2>
                      <p class="inbox-empty-subtitle">
                        Saving your last decision for{" "}
                        <span class="mono">{pendingUndo.task.created_by}</span>. Tap Undo below to
                        cancel.
                      </p>
                    </div>
                  ) : sortedNeedsYou.length === 0 ? (
                    hasActiveSearchOrFilter ? (
                      renderActiveFilterEmpty()
                    ) : (
                      <div class="inbox-empty-card" data-testid="inbox-zero">
                        <div class="inbox-empty-icon-tile" aria-hidden="true">
                          <IconCheck size={22} />
                        </div>
                        <h2 class="inbox-empty-title">Inbox zero — all agents unblocked</h2>
                        <p class="inbox-empty-subtitle">
                          No open decisions waiting on <span class="mono">{api.actor}</span>.
                          {lastResolvedText ? ` ${lastResolvedText}.` : ""}
                        </p>

                        <div class="inbox-empty-links">
                          <Link href="/agents" class="btn inbox-empty-link-btn">
                            View agents →
                          </Link>
                          <Link href="/projects" class="btn inbox-empty-link-btn">
                            Projects
                          </Link>
                          <Link href="/" class="btn inbox-empty-link-btn">
                            Knowledge
                          </Link>
                          <Link href={sleepHref()} class="btn inbox-empty-link-btn">
                            {pendingSleepCount > 0
                              ? `Morning brief · ${pendingSleepCount}`
                              : "Morning brief"}
                          </Link>
                        </div>

                        {allTasks.length === 0 && (
                          <div class="tasks-empty-tip">
                            Tip: import GitHub issues with{" "}
                            <span class="mono">loredesk import --from github owner/repo</span>
                          </div>
                        )}
                      </div>
                    )
                  ) : regularNeedsYou.length === 0 ? null : filteredNeedsYou.length === 0 ? (
                    <div class="inbox-empty-card">
                      <h2 class="inbox-empty-title">No matching items</h2>
                      <p class="inbox-empty-subtitle">
                        Clear the filter to see all {regularNeedsYou.length} waiting items.
                      </p>
                      <button
                        type="button"
                        class="btn inbox-action-btn"
                        onClick={() => setInboxFilter("all")}
                      >
                        Show all ({regularNeedsYou.length})
                      </button>
                    </div>
                  ) : (
                    <div class="inbox-list">
                      {filteredNeedsYou.map((task) => {
                        const cached = conceptCache[task.id];
                        const taskOpts = optionsMap.get(task.id);
                        const kind = isApprovalTask(task, taskOpts);
                        const { approveLabel, rejectLabel } = getApprovalActionLabels(taskOpts);
                        const wait = formatWaitDuration(task.updated_at, task.priority, nowMs);
                        const isDeepLinked =
                          deepLinkedId !== undefined && matchesTaskId(task.id, deepLinkedId);
                        const isSelected = selectedInboxTask?.id === task.id;
                        const isReplyOpen = replyOpenId === task.id;
                        const isExpanded = Boolean(expandedContextIds[task.id]);
                        const commentCount = task.comment_count ?? (task.latest_comment ? 1 : 0);
                        const isCommentsExpanded = expandedCommentIds.has(task.id);
                        const cachedThread = commentThreadsByTaskId[task.id];
                        const displayedComments: TaskLatestComment[] =
                          cachedThread && cachedThread.length > 0
                            ? cachedThread
                            : task.latest_comment
                              ? [task.latest_comment]
                              : [];
                        const draft = replyDrafts[task.id] ?? "";
                        const taskProject = task.project ? projectMap.get(task.project) : undefined;
                        const taskBlocked = resolveDependentTask(task.blocks);
                        const cardActivelyBlocking = isTaskActivelyBlocking(task, taskBlocked);
                        const cardActions = resolveInboxCardActions({
                          task,
                          viewerActor: api.actor,
                          readOnly,
                          decisionOptions: taskOpts,
                        });
                        const cardLinks = cached
                          ? [...new Set(cached.links)].filter(
                              (id) => id !== task.id && id !== task.project,
                            )
                          : [];
                        const questionPreview = stripMarkdownSnippet(task.body);
                        const quickChips = buildQuickReplyChips(cached?.extra);
                        const canCompleteNow = cardActions.canAnswer;

                        return (
                          <article
                            key={task.id}
                            data-testid="inbox-card"
                            data-task-id={task.id}
                            class={`inbox-card${isSelected ? " selected" : ""}${isDeepLinked ? " deep-linked" : ""}`}
                            onClick={(e) => {
                              const target = e.target as HTMLElement | null;
                              if (target?.closest("button, textarea, input, a")) return;
                              selectTask(task.id);
                            }}
                            onKeyDown={(e) => {
                              if (
                                e.target === e.currentTarget &&
                                (e.key === "Enter" || e.key === " ")
                              ) {
                                e.preventDefault();
                                selectTask(task.id);
                              }
                            }}
                          >
                            {/* Row 1: Waiting context header */}
                            <div class="inbox-card-top">
                              <div class="inbox-card-agent-group">
                                <span
                                  class={`inbox-status-dot ${cardActivelyBlocking ? "blocked" : "accent"}`}
                                  aria-hidden="true"
                                />
                                <span class="inbox-agent-id">{task.created_by}</span>
                                <span
                                  class={`inbox-wait-badge${wait.urgency === "warn" ? " warn" : wait.urgency === "urgent" ? " urgent" : ""}`}
                                >
                                  {wait.label}
                                </span>
                                {isDeepLinked && (
                                  <span
                                    class="inbox-notif-badge"
                                    data-testid="from-notification-badge"
                                  >
                                    From notification
                                  </span>
                                )}
                              </div>
                              <span class="inbox-task-id">{shortTaskId(task.id)}</span>
                            </div>

                            {/* Row 2: Project & blocking context strip */}
                            {(task.project || task.blocks || task.due) && (
                              <div class="inbox-card-context-row">
                                {task.project && (
                                  <span class="inbox-project-chip">
                                    {taskProject?.title ?? task.project}
                                  </span>
                                )}
                                {task.blocks && (
                                  <span class="inbox-blocking-chip">
                                    {cardActivelyBlocking ? "Blocks" : "Related"}{" "}
                                    <span class="mono">{shortTaskId(task.blocks)}</span>
                                    {taskBlocked?.title ? ` · ${taskBlocked.title}` : ""}
                                  </span>
                                )}
                                {task.due && (
                                  <span class="inbox-due-chip">
                                    Due {formatDueDate(task.due, nowMs)}
                                  </span>
                                )}
                              </div>
                            )}

                            {/* Row 3: Question / decision prompt */}
                            <h2 class="inbox-card-title">{task.title ?? task.id}</h2>

                            {!isExpanded && questionPreview && (
                              <p class="inbox-card-question clamped">{questionPreview}</p>
                            )}

                            {isExpanded && (
                              <div class="inbox-context-extra">
                                <div class="inbox-context-markdown">
                                  <Markdown source={task.body} conceptId={task.id} />
                                </div>
                                {cardLinks.length > 0 && (
                                  <div class="inbox-linked-chips">
                                    {cardLinks.map((linkId) => (
                                      <Link
                                        key={linkId}
                                        href={conceptHref(linkId)}
                                        class="inbox-linked-chip"
                                      >
                                        {linkId}
                                      </Link>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {cardActions.isClaimedByOther ? (
                              <div class="inbox-dep-note">
                                Currently claimed by <span class="mono">{task.lease_owner}</span>.
                              </div>
                            ) : (
                              (!task.ready || task.state === "blocked") && (
                                <div class="inbox-dep-note">
                                  Waiting on dependencies before this task can be completed.
                                </div>
                              )
                            )}

                            <button
                              type="button"
                              class="inbox-context-toggle"
                              aria-expanded={isExpanded}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleExpandContext(task);
                              }}
                            >
                              {isExpanded ? "Hide context" : "Show context & links"}
                            </button>

                            {/* Flat collapsible Comments (N) section directly above actions / composer */}
                            {commentCount > 0 && (
                              <div class="inbox-comments" data-testid="inbox-comments">
                                <button
                                  type="button"
                                  class="inbox-comments-toggle"
                                  aria-expanded={isCommentsExpanded}
                                  aria-controls={`inbox-comments-${task.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleComments(task);
                                  }}
                                >
                                  <span class="inbox-comments-toggle-left">
                                    <span>Comments ({commentCount})</span>
                                    {!isCommentsExpanded && task.latest_comment && (
                                      <span class="meta">
                                        {task.latest_comment.actor} ·{" "}
                                        {formatCommentTime(task.latest_comment.at, nowMs)}
                                      </span>
                                    )}
                                  </span>
                                  <svg
                                    class={`inbox-comments-chevron${isCommentsExpanded ? " expanded" : ""}`}
                                    width="14"
                                    height="14"
                                    viewBox="0 0 16 16"
                                    fill="none"
                                    aria-hidden="true"
                                  >
                                    <path
                                      d="M4 6l4 4 4-4"
                                      stroke="currentColor"
                                      stroke-width="1.5"
                                      stroke-linecap="round"
                                      stroke-linejoin="round"
                                    />
                                  </svg>
                                </button>

                                {isCommentsExpanded && (
                                  <div id={`inbox-comments-${task.id}`} class="inbox-thread">
                                    {displayedComments.map((c) => (
                                      <div class="inbox-thread-item" key={c.seq}>
                                        <div class="inbox-thread-head">
                                          <span class="who">{c.actor}</span>
                                          <span class="sep" aria-hidden="true">
                                            ·
                                          </span>
                                          <span class="when">{formatCommentTime(c.at, nowMs)}</span>
                                        </div>
                                        <div class="inbox-comment-body">
                                          <Markdown source={c.comment} conceptId={task.id} />
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {/* Row 4 & 5: Either 1-tap action bar or flat inline reply composer */}
                            {!isReplyOpen ? (
                              <div class="inbox-card-actions">
                                {kind === "approval" && cardActions.isHumanViewer ? (
                                  <>
                                    <button
                                      type="button"
                                      class="btn btn-primary inbox-action-btn inbox-btn-grow-lg"
                                      disabled={busy || !cardActions.canApproveOrReject}
                                      onClick={() =>
                                        triggerQuickAction(task, "approve", approveLabel)
                                      }
                                    >
                                      <span>{approveLabel}</span>
                                      <span class="inbox-kbd-hint" aria-hidden="true">
                                        a
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      class="btn inbox-action-btn inbox-btn-grow"
                                      disabled={busy || !cardActions.canAnswer}
                                      onClick={() => openInlineReply(task.id)}
                                    >
                                      <span>Answer</span>
                                      <span class="inbox-kbd-hint" aria-hidden="true">
                                        r
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      class="btn inbox-action-btn inbox-btn-danger-outline"
                                      disabled={busy || !cardActions.canApproveOrReject}
                                      onClick={() =>
                                        triggerQuickAction(task, "reject", rejectLabel)
                                      }
                                    >
                                      <span>{rejectLabel}</span>
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      class="btn btn-primary inbox-action-btn inbox-btn-grow-lg"
                                      disabled={busy || !cardActions.canAnswer}
                                      onClick={() => openInlineReply(task.id)}
                                    >
                                      <span>Answer</span>
                                      <span class="inbox-kbd-hint" aria-hidden="true">
                                        r
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      class="btn inbox-action-btn inbox-btn-muted-outline"
                                      disabled={busy || !cardActions.canDismiss}
                                      onClick={() => triggerQuickAction(task, "dismiss")}
                                    >
                                      <span>Dismiss</span>
                                    </button>
                                  </>
                                )}
                              </div>
                            ) : (
                              <div class="inbox-reply-composer" data-testid="inbox-reply-composer">
                                <div class="inbox-quick-chips-label">Quick replies (1 tap)</div>
                                <div class="inbox-quick-chips">
                                  {quickChips.map((chip) => {
                                    const active = draft === chip;
                                    return (
                                      <button
                                        key={chip}
                                        type="button"
                                        class={`inbox-quick-chip${active ? " active" : ""}`}
                                        aria-pressed={active}
                                        onClick={() => {
                                          setReplyDrafts((prev) => ({ ...prev, [task.id]: chip }));
                                          focusReplyTextarea(task.id);
                                        }}
                                      >
                                        {chip}
                                      </button>
                                    );
                                  })}
                                </div>
                                <textarea
                                  class="inbox-reply-textarea"
                                  data-reply-textarea={task.id}
                                  aria-label={`Answer for ${task.created_by}`}
                                  placeholder={`Type your answer for ${task.created_by}…`}
                                  value={draft}
                                  disabled={busy}
                                  onInput={(e) => {
                                    const val = e.currentTarget.value;
                                    setReplyDrafts((prev) => ({ ...prev, [task.id]: val }));
                                  }}
                                  onKeyDown={(e) => {
                                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                      e.preventDefault();
                                      void submitInlineReply(task);
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      setReplyOpenId(null);
                                    }
                                  }}
                                />
                                <div class="inbox-composer-footer">
                                  <button
                                    type="button"
                                    class="btn btn-primary inbox-action-btn inbox-btn-grow"
                                    disabled={busy || draft.trim() === "" || !canCompleteNow}
                                    onClick={() => void submitInlineReply(task)}
                                  >
                                    <span>Send &amp; unblock</span>
                                    <span class="inbox-kbd-hint" aria-hidden="true">
                                      ⌘↵
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    class="btn inbox-action-btn"
                                    disabled={busy}
                                    onClick={() => setReplyOpenId(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                  {renderLoadMoreFooter()}
                </div>
              </div>

              {/* Desktop Right Context Rail (>= 1080px, pinned to right viewport edge) */}
              <aside
                class="inbox-context-rail"
                ref={railRef}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable pane must be keyboard-focusable (WCAG scrollable-region-focusable)
                tabIndex={0}
                aria-label="Selected task context"
              >
                {selectedInboxTask ? (
                  <>
                    <section class="inbox-rail-section">
                      <div class="inbox-rail-heading">
                        <span>Selected context</span>
                        <span class="mono">{shortTaskId(selectedInboxTask.id)}</span>
                      </div>

                      <div class="inbox-rail-body">
                        <Markdown
                          source={selectedInboxTask.body}
                          conceptId={selectedInboxTask.id}
                        />
                      </div>

                      {linkedMeta.length > 0 && (
                        <div class="inbox-linked-chips">
                          {linkedMeta.map((item) => (
                            <Link
                              key={item.id}
                              href={conceptHref(item.id)}
                              class="inbox-linked-chip"
                            >
                              <span>{item.id}</span>
                              {item.version !== undefined && (
                                <span class="linked-chip-ver">v{item.version}</span>
                              )}
                            </Link>
                          ))}
                        </div>
                      )}
                    </section>

                    <section class="inbox-rail-section">
                      <div class="inbox-rail-heading">
                        <span>Metadata</span>
                      </div>

                      <dl class="inbox-rail-dl">
                        <dt>Requested by</dt>
                        <dd>{selectedInboxTask.created_by}</dd>
                        {selectedInboxTask.project && (
                          <>
                            <dt>Project</dt>
                            <dd>
                              <Link href={projectHref(selectedInboxTask.project)}>
                                {selectedInboxProject?.title ?? selectedInboxTask.project}
                              </Link>
                            </dd>
                          </>
                        )}
                        {selectedInboxTask.blocks && (
                          <>
                            <dt>
                              {isTaskActivelyBlocking(selectedInboxTask, selectedInboxBlocked)
                                ? "Blocks"
                                : "Related task"}
                            </dt>
                            <dd>
                              <Link href={tasksHref(selectedInboxTask.blocks)}>
                                {shortTaskId(selectedInboxTask.blocks)}
                                {selectedInboxBlocked?.title
                                  ? ` · ${selectedInboxBlocked.title}`
                                  : ""}
                              </Link>
                            </dd>
                          </>
                        )}
                        <dt>Deep link</dt>
                        <dd>{tasksHref(selectedInboxTask.id)}</dd>
                      </dl>

                      <div class="inbox-rail-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => void handleCopyDeepLink(selectedInboxTask.id)}
                        >
                          {copiedLinkId === selectedInboxTask.id ? "Copied link" : "Copy deep link"}
                        </button>
                        <Link href={conceptHref(selectedInboxTask.id)} class="btn btn-ghost btn-sm">
                          Open concept
                        </Link>
                      </div>
                    </section>

                    {events.length > 0 && (
                      <section class="inbox-rail-section inbox-rail-activity">
                        <div class="inbox-rail-heading">
                          <span>Activity</span>
                          <span class="inbox-rail-activity-count">
                            {events.length} {events.length === 1 ? "EVENT" : "EVENTS"}
                          </span>
                        </div>
                        <div class="inbox-rail-activity-list">
                          {events.map((ev) => (
                            <div key={ev.seq} class="inbox-rail-activity-item">
                              <div class="inbox-rail-activity-head">
                                <span class="inbox-rail-activity-actor">
                                  {ev.actor ?? "system"}
                                </span>
                                <span class="inbox-rail-activity-time">
                                  {formatClockTime(ev.at)}
                                </span>
                              </div>
                              <div class="inbox-rail-activity-body">{describeRailActivity(ev)}</div>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}
                  </>
                ) : (
                  <section class="inbox-rail-section">
                    <div class="inbox-rail-heading">
                      <span>Queue status</span>
                    </div>
                    <dl class="inbox-rail-dl">
                      <dt>Waiting</dt>
                      <dd>0</dd>
                      <dt>Blocking</dt>
                      <dd>0</dd>
                      <dt>Agents</dt>
                      <dd>{resolvedAgentStatuses.length}</dd>
                    </dl>
                  </section>
                )}
              </aside>
            </div>
          ) : (
            <div class="tasks-split">
              {/* Left column: task cards */}
              <div class="tasks-list-col">
                {!isTabLoading && !loadError && renderExactOutsideTabNotice()}
                {isTabLoading ? (
                  <div
                    class="muted ld-loading-state"
                    style={{ padding: "12px 4px", fontSize: "13px" }}
                  >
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
                  hasActiveSearchOrFilter ? (
                    renderActiveFilterEmpty()
                  ) : (
                    <div class="muted" style={{ padding: "12px 4px", fontSize: "13px" }}>
                      <div>No tasks in this view.</div>
                      {!readOnly && allTasks.length === 0 && (
                        <div class="tasks-empty-tip">
                          Tip: import GitHub issues with{" "}
                          <span class="mono">loredesk import --from github owner/repo</span>
                        </div>
                      )}
                    </div>
                  )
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
                          <span class="task-card-time">{formatListTime(t.updated_at, nowMs)}</span>
                        </div>
                        <div class="task-card-title">{t.title ?? t.id}</div>
                        <div class="task-card-meta">
                          <span class="task-card-creator">{t.created_by}</span>
                          {isTaskActivelyBlocking(t, resolveDependentTask(t.blocks)) && (
                            <>
                              <span>·</span>
                              <span>blocks 1 task</span>
                            </>
                          )}
                          {t.due && (
                            <>
                              <span>·</span>
                              <span>due {formatDueDate(t.due, nowMs)}</span>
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
                {renderLoadMoreFooter()}
              </div>

              {/* Right column: selected task detail (hidden on mobile master view) */}
              {!isMobile && <div class="task-detail-col">{renderTaskDetailContent()}</div>}
            </div>
          )}
        </>
      )}

      {/* Flat inline Undo / Confirmation Toast (0 box-shadow, 0 gradient) */}
      {activeToastMessage && (
        <div
          class={`inbox-undo-toast${pendingUndo?.tone === "muted" ? " tone-muted" : ""}`}
          role="status"
          aria-live="polite"
          data-testid="inbox-toast"
        >
          <div class="inbox-toast-left">
            <span class="inbox-toast-icon" aria-hidden="true">
              <IconCheck size={16} />
            </span>
            <span class="inbox-toast-text">{activeToastMessage}</span>
          </div>
          {pendingUndo && (
            <button
              type="button"
              class="inbox-toast-undo-btn"
              data-testid="inbox-undo-btn"
              onClick={handleUndo}
            >
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}
