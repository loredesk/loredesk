import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  IconAgents,
  IconClose,
  IconGraph,
  IconHistory,
  IconInbox,
  IconKnowledge,
  IconLogOut,
  IconMoon,
  IconProjects,
  IconSearch,
  IconSettings,
  IconSun,
  LoredeskLogo,
} from "./components/Icons.js";
import { Link } from "./components/Link.js";
import {
  MOBILE_NAV_BREAKPOINT_PX,
  MOBILE_NAV_DRAWER_ID,
  MOBILE_NAV_MEDIA_QUERY,
  MobileNavContext,
  nextMobileNavState,
} from "./components/MobileNavContext.js";
import { OssCloudBanner } from "./components/OssCloudBanner.js";
import { TokenLoginScreen } from "./components/TokenLoginScreen.js";
import { deriveUnifiedAgentStatuses } from "./lib/agent-status.js";
import {
  ApiError,
  createApiClient,
  formatApiError,
  isRateLimitError,
  listAllTasks,
} from "./lib/api.js";
import { actorDisplayName, actorInitials, deriveDeskName, isValidActorId } from "./lib/format.js";
import { isExternalHostChrome } from "./lib/host-chrome.js";
import {
  agentsHref,
  navigateTo,
  parseRoute,
  type Route,
  settingsHref,
  withBasePath,
} from "./lib/router.js";
import type {
  ActorSummary,
  AgentCoordinationResponse,
  HealthCounts,
  OrientOutput,
  SystemUpdateInfo,
  TaskListItem,
} from "./lib/types.js";
import { AgentsPage } from "./pages/AgentsPage.js";
import { ConceptPage } from "./pages/ConceptPage.js";
import { ExploreGraphPage } from "./pages/ExploreGraphPage.js";
import { HistoryPage } from "./pages/HistoryPage.js";
import { HomePage } from "./pages/HomePage.js";
import { MorningBriefPage } from "./pages/MorningBriefPage.js";
import { MyTasksPage } from "./pages/MyTasksPage.js";
import { ProjectDetailPage } from "./pages/ProjectDetailPage.js";
import { ProjectsPage } from "./pages/ProjectsPage.js";
import {
  DISMISSED_UPDATE_STORAGE_KEY,
  JUST_UPGRADED_STORAGE_KEY,
  SettingsPage,
} from "./pages/SettingsPage.js";

const ACTOR_STORAGE_KEY = "loredesk.actor";
const THEME_STORAGE_KEY = "loredesk.theme";
const TOKEN_STORAGE_KEY = "loredesk.token";
const DEFAULT_ACTOR = "human:local";

type ThemeMode = "light" | "dark";

type AuthState =
  | { status: "checking" }
  | { status: "error"; message: string; rateLimited?: boolean }
  | {
      status: "local";
      deskName: string;
      allowLocalVault: boolean;
      initialCounts?: HealthCounts;
    }
  | { status: "public_readonly"; deskName: string }
  | {
      status: "token_prompt";
      deskName: string;
      serverAuth: "token" | "public-read";
      error?: string;
    }
  | {
      status: "token_ready";
      deskName: string;
      serverAuth: "token" | "public-read";
      token: string;
      actor: string;
      openTaskCount: number;
    };

function readSessionToken(): string | null {
  try {
    const raw = window.sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

function writeSessionToken(token: string): void {
  try {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function clearSessionToken(): void {
  try {
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function resolveInitialActor(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("as")?.trim();
    if (fromQuery && isValidActorId(fromQuery)) {
      window.localStorage.setItem(ACTOR_STORAGE_KEY, fromQuery);
      return fromQuery;
    }
    const stored = window.localStorage.getItem(ACTOR_STORAGE_KEY)?.trim();
    if (stored && isValidActorId(stored)) return stored;
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return DEFAULT_ACTOR;
}

function resolveInitialTheme(): ThemeMode {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("theme")?.trim().toLowerCase();
    if (fromQuery === "dark" || fromQuery === "light") {
      return fromQuery;
    }
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)?.trim().toLowerCase();
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return "light";
}

interface DeskShellProps {
  authMode: "local" | "token" | "public-read";
  allowLocalVault?: boolean;
  initialCounts?: HealthCounts;
  readOnly?: boolean;
  deskName: string;
  serverVersion?: string;
  token?: string;
  tokenActor?: string;
  initialOpenTaskCount?: number;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onUnauthorized?: (err: ApiError) => void;
  onSignIn?: () => void;
  onSignOut?: () => void;
}

function formatVersionBadge(version: string | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

function DeskShell({
  authMode,
  allowLocalVault = false,
  initialCounts,
  readOnly = false,
  deskName,
  serverVersion,
  token,
  tokenActor,
  initialOpenTaskCount = 0,
  theme,
  onToggleTheme,
  onUnauthorized,
  onSignIn,
  onSignOut,
}: DeskShellProps) {
  const [route, setRoute] = useState<Route>(() =>
    parseRoute(window.location.pathname, window.location.search),
  );
  const [localActor, setLocalActor] = useState<string>(resolveInitialActor);
  const [actorInput, setActorInput] = useState<string>(localActor);
  const [showActorPopover, setShowActorPopover] = useState(false);

  const [actors, setActors] = useState<ActorSummary[]>([]);
  const [shellTasks, setShellTasks] = useState<TaskListItem[]>([]);
  const [shellTasksTotal, setShellTasksTotal] = useState<number | undefined>(undefined);
  const [shellTasksLoaded, setShellTasksLoaded] = useState(false);
  const [coordinationSnapshot, setCoordinationSnapshot] =
    useState<AgentCoordinationResponse | null>(null);
  const [openTaskCount, setOpenTaskCount] = useState<number>(initialOpenTaskCount);
  const [pendingSleepCount, setPendingSleepCount] = useState<number>(0);
  const [readOnlyNotice, setReadOnlyNotice] = useState<string | null>(null);
  const shellRefreshSeqRef = useRef(0);

  const [globalSearch, setGlobalSearch] = useState("");
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [updateInfo, setUpdateInfo] = useState<SystemUpdateInfo | null>(null);
  const [canShowUpdateUI, setCanShowUpdateUI] = useState(false);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(DISMISSED_UPDATE_STORAGE_KEY)?.trim() || null;
    } catch {
      return null;
    }
  });
  const [justUpgradedVersion, setJustUpgradedVersion] = useState<string | null>(() => {
    try {
      const val = window.sessionStorage.getItem(JUST_UPGRADED_STORAGE_KEY)?.trim() || null;
      if (val) {
        window.sessionStorage.removeItem(JUST_UPGRADED_STORAGE_KEY);
      }
      return val;
    } catch {
      return null;
    }
  });

  const searchInputRef = useRef<HTMLInputElement>(null);
  const actorFooterRef = useRef<HTMLDivElement>(null);
  const gPrefixRef = useRef<number>(0);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const focusSearchOnOpenRef = useRef(false);
  const mobileNavOpenRef = useRef(false);
  mobileNavOpenRef.current = mobileNavOpen;
  const routePageRef = useRef<Route["page"]>(route.page);
  routePageRef.current = route.page;

  const closeMobileNav = useCallback(() => {
    focusSearchOnOpenRef.current = false;
    setMobileNavOpen((open) => nextMobileNavState(open, { type: "close" }));
    menuTriggerRef.current?.focus();
  }, []);

  const dismissMobileNavOnNavigate = useCallback(() => {
    focusSearchOnOpenRef.current = false;
    setMobileNavOpen((open) => nextMobileNavState(open, { type: "nav_click" }));
  }, []);

  const toggleMobileNav = useCallback(() => {
    focusSearchOnOpenRef.current = false;
    setMobileNavOpen((open) => nextMobileNavState(open, { type: "toggle" }));
  }, []);

  const openMobileSearch = useCallback(() => {
    focusSearchOnOpenRef.current = true;
    setMobileNavOpen((open) => nextMobileNavState(open, { type: "open" }));
  }, []);

  const isDark = theme === "dark";

  const mobileNavContextValue = useMemo(
    () => ({
      isOpen: mobileNavOpen,
      drawerId: MOBILE_NAV_DRAWER_ID,
      toggle: toggleMobileNav,
      close: closeMobileNav,
      openSearch: openMobileSearch,
      isDark,
      onToggleTheme,
      triggerRef: menuTriggerRef,
    }),
    [mobileNavOpen, toggleMobileNav, closeMobileNav, openMobileSearch, isDark, onToggleTheme],
  );

  const isAuthenticatedToken = token !== undefined && token !== "";
  const actor = readOnly ? "" : isAuthenticatedToken ? (tokenActor ?? "") : localActor;

  const handlePublicReadOnly = useCallback((err: ApiError) => {
    setReadOnlyNotice(err.message);
  }, []);

  const api = useMemo(() => {
    if (readOnly) {
      return createApiClient({ onPublicReadOnly: handlePublicReadOnly });
    }
    if (isAuthenticatedToken) {
      return createApiClient({
        actor,
        token,
        ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
        onPublicReadOnly: handlePublicReadOnly,
      });
    }
    return createApiClient({ actor: localActor, onPublicReadOnly: handlePublicReadOnly });
  }, [
    readOnly,
    isAuthenticatedToken,
    actor,
    localActor,
    token,
    onUnauthorized,
    handlePublicReadOnly,
  ]);

  useEffect(() => {
    const sync = () => setRoute(parseRoute(window.location.pathname, window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  // Close mobile drawer when route changes
  useEffect(() => {
    setMobileNavOpen((open) => nextMobileNavState(open, { type: "route_change" }));
  }, [route]);

  // Lock background scroll while drawer is open and move focus into the drawer
  useEffect(() => {
    document.body.classList.toggle("mobile-nav-open", mobileNavOpen);
    let frameId: number | undefined;
    if (mobileNavOpen) {
      const targetFocus = () => {
        if (focusSearchOnOpenRef.current) {
          focusSearchOnOpenRef.current = false;
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        } else {
          drawerCloseRef.current?.focus();
        }
      };
      if (typeof window.requestAnimationFrame === "function") {
        frameId = window.requestAnimationFrame(targetFocus);
      } else {
        targetFocus();
      }
    }
    return () => {
      if (frameId !== undefined) window.cancelAnimationFrame(frameId);
      document.body.classList.remove("mobile-nav-open");
    };
  }, [mobileNavOpen]);

  // Close mobile drawer automatically when crossing above mobile breakpoint
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(MOBILE_NAV_MEDIA_QUERY);
    const onMediaChange = (e: MediaQueryListEvent) => {
      if (!e.matches) {
        setMobileNavOpen((open) =>
          nextMobileNavState(open, {
            type: "viewport_change",
            viewportWidth: MOBILE_NAV_BREAKPOINT_PX + 1,
          }),
        );
      }
    };
    mql.addEventListener("change", onMediaChange);
    return () => mql.removeEventListener("change", onMediaChange);
  }, []);

  // Close actor popover on outside click
  useEffect(() => {
    if (!showActorPopover) return;
    const onDocClick = (e: MouseEvent) => {
      if (actorFooterRef.current && !actorFooterRef.current.contains(e.target as Node)) {
        setShowActorPopover(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [showActorPopover]);

  const refreshShell = useCallback(() => {
    const seq = ++shellRefreshSeqRef.current;
    api
      .orient()
      .then((res) => {
        if (seq !== shellRefreshSeqRef.current) return;
        setPendingSleepCount(res.sleep_brief?.pending_proposals ?? 0);
      })
      .catch(() => {});
    if (!readOnly && actor) {
      api
        .listTasks({ tab: "needs_you", tab_actor: actor, limit: 1 })
        .then((res) => {
          if (seq !== shellRefreshSeqRef.current) return;
          setOpenTaskCount(typeof res.total === "number" ? res.total : res.tasks.length);
        })
        .catch(() => {});
    } else {
      setOpenTaskCount(0);
    }
    api
      .listActors()
      .then((res) => {
        if (seq !== shellRefreshSeqRef.current) return;
        setActors(res.actors);
      })
      .catch(() => {});
    listAllTasks(api, {}, { pageSize: 500 })
      .then((res) => {
        if (seq !== shellRefreshSeqRef.current) return;
        setShellTasks(res.tasks);
        setShellTasksTotal(res.total);
        setShellTasksLoaded(true);
      })
      .catch(() => {});
    api
      .getAgentCoordination()
      .then((res) => {
        if (seq !== shellRefreshSeqRef.current) return;
        setCoordinationSnapshot(res);
      })
      .catch(() => {});
  }, [api, readOnly, actor]);

  const lastOnboardingAgentsRef = useRef<number | null | undefined>(undefined);

  useEffect(() => {
    lastOnboardingAgentsRef.current = undefined;
    refreshShell();
  }, [refreshShell]);

  // Background version check ONLY in local writable mode; silent fallback on 403/404 or managed
  useEffect(() => {
    if (authMode !== "local" || readOnly) {
      setCanShowUpdateUI(false);
      setUpdateInfo(null);
      return;
    }
    let cancelled = false;
    api
      .getSystemUpdate()
      .then((info) => {
        if (cancelled) return;
        if (info.install_method === "managed") {
          setCanShowUpdateUI(false);
          setUpdateInfo(null);
          return;
        }
        setUpdateInfo(info);
        setCanShowUpdateUI(true);
      })
      .catch(() => {
        if (cancelled) return;
        setCanShowUpdateUI(false);
        setUpdateInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [api, authMode, readOnly]);

  const dismissUpdateVersion = useCallback((version: string) => {
    setDismissedUpdateVersion(version);
    try {
      window.localStorage.setItem(DISMISSED_UPDATE_STORAGE_KEY, version);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleOrientLoaded = useCallback(
    (orient: OrientOutput) => {
      setPendingSleepCount(orient.sleep_brief?.pending_proposals ?? 0);
      const currentAgents = orient.getting_started ? orient.getting_started.connected_agents : null;
      const prevAgents = lastOnboardingAgentsRef.current;
      lastOnboardingAgentsRef.current = currentAgents;
      if (prevAgents !== undefined && prevAgents !== currentAgents) {
        api
          .listActors()
          .then((res) => setActors(res.actors))
          .catch(() => {});
      }
    },
    [api],
  );

  // Global keyboard shortcuts: /, g h, g t, g p, g e, ?, Escape
  // Register synchronously with the commit so / works as soon as the page is visible.
  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const inInput =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (e.key === "Escape") {
        setShowShortcuts(false);
        setShowActorPopover(false);
        if (mobileNavOpenRef.current) {
          setMobileNavOpen((open) => nextMobileNavState(open, { type: "escape" }));
          menuTriggerRef.current?.focus();
          return;
        }
        if (inInput && target) target.blur();
        return;
      }
      if (inInput) return;

      if (e.key === "/") {
        if (routePageRef.current === "home") {
          const knowledgeSearch = document.getElementById("knowledge-search-input");
          if (
            knowledgeSearch instanceof HTMLInputElement &&
            knowledgeSearch.offsetParent !== null
          ) {
            e.preventDefault();
            knowledgeSearch.focus();
            knowledgeSearch.select();
            return;
          }
        }
        const taskSearch = document.getElementById("tasks-search-input");
        if (taskSearch instanceof HTMLInputElement && taskSearch.offsetParent !== null) {
          e.preventDefault();
          taskSearch.focus();
          taskSearch.select();
          return;
        }
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        setShowShortcuts((v) => !v);
        return;
      }

      const now = Date.now();
      if (e.key === "g") {
        gPrefixRef.current = now;
        return;
      }
      if (now - gPrefixRef.current < 800) {
        gPrefixRef.current = 0;
        if (e.key === "h") {
          e.preventDefault();
          navigateTo("/");
        } else if (e.key === "t") {
          e.preventDefault();
          navigateTo("/tasks");
        } else if (e.key === "s") {
          e.preventDefault();
          navigateTo("/sleep");
        } else if (e.key === "p") {
          e.preventDefault();
          navigateTo("/projects");
        } else if (e.key === "e") {
          e.preventDefault();
          navigateTo("/graph");
        } else if (e.key === "a") {
          e.preventDefault();
          navigateTo("/agents");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const applyActor = (value: string) => {
    const trimmed = value.trim();
    if (isValidActorId(trimmed)) {
      setLocalActor(trimmed);
      setActorInput(trimmed);
      setShowActorPopover(false);
      try {
        window.localStorage.setItem(ACTOR_STORAGE_KEY, trimmed);
      } catch {
        // Ignore
      }
    }
  };

  const handleGlobalSearchSubmit = (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    setMobileNavOpen((open) => nextMobileNavState(open, { type: "search_submit" }));
    const q = globalSearch.trim();
    navigateTo(q ? `/?q=${encodeURIComponent(q)}` : "/");
  };

  const unifiedAgentStatuses = useMemo(
    () =>
      deriveUnifiedAgentStatuses({
        coordination: coordinationSnapshot,
        actors,
        tasks: shellTasks,
        currentActor: actor,
      }),
    [coordinationSnapshot, actors, shellTasks, actor],
  );
  const agentsAttentionCount = useMemo(
    () => unifiedAgentStatuses.filter((a) => a.status === "stale" || a.waitingOnYou).length,
    [unifiedAgentStatuses],
  );
  const pendingClosuresCount = useMemo(
    () =>
      readOnly
        ? 0
        : shellTasks.filter(
            (t) =>
              t.assignee === actor &&
              (t.state === "open" || t.state === "claimed" || t.state === "blocked") &&
              Boolean(t.proposed_closure),
          ).length,
    [readOnly, shellTasks, actor],
  );
  const staleClaimsCount = coordinationSnapshot?.summary.stale_claims ?? 0;

  const currentActorRecord = actors.find((a) => a.id === actor);
  const currentDisplayName = actorDisplayName(actor, currentActorRecord?.name);
  const currentInitials = actorInitials(actor, currentActorRecord?.name);

  const versionBadgeText = formatVersionBadge(serverVersion);
  const externalHostChrome = isExternalHostChrome();
  const hasUndismissedUpdate =
    canShowUpdateUI &&
    Boolean(
      updateInfo?.update_available &&
        updateInfo.latest_version &&
        dismissedUpdateVersion !== updateInfo.latest_version,
    );

  const okfPagesCount = initialCounts?.okf_pages;
  const resolvedShellTasksCount = shellTasksTotal ?? shellTasks.length;
  const tasksCount =
    initialCounts?.tasks !== undefined
      ? shellTasksLoaded
        ? Math.max(initialCounts.tasks, resolvedShellTasksCount)
        : initialCounts.tasks
      : shellTasksLoaded
        ? resolvedShellTasksCount
        : undefined;

  return (
    <MobileNavContext.Provider value={mobileNavContextValue}>
      <div class="shell">
        {mobileNavOpen && (
          <div class="sidebar-backdrop" aria-hidden="true" onClick={closeMobileNav} />
        )}
        <aside
          id={MOBILE_NAV_DRAWER_ID}
          class={mobileNavOpen ? "sidebar sidebar-open" : "sidebar"}
          aria-label="Sidebar"
        >
          <div class="sidebar-header">
            <Link href="/" class="sidebar-brand" onClick={dismissMobileNavOnNavigate}>
              <LoredeskLogo size={26} variant={isDark ? "indigo" : "ink"} />
              <span class="sidebar-brand-text">
                <span class="sidebar-desk-name">{deskName}</span>
                <span class="sidebar-desk-sub">Loredesk · {authMode}</span>
              </span>
            </Link>
            {!externalHostChrome &&
              versionBadgeText &&
              (canShowUpdateUI ? (
                <a
                  href={withBasePath(settingsHref())}
                  class="sidebar-version-badge"
                  data-testid="sidebar-version-badge"
                  title="Version & Updates"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                      return;
                    }
                    e.preventDefault();
                    dismissMobileNavOnNavigate();
                    navigateTo(settingsHref());
                  }}
                >
                  {versionBadgeText}
                </a>
              ) : (
                <span class="sidebar-version-badge is-static" data-testid="sidebar-version-badge">
                  {versionBadgeText}
                </span>
              ))}
            <button
              ref={drawerCloseRef}
              type="button"
              class="sidebar-close-btn"
              aria-label="Close navigation menu"
              onClick={closeMobileNav}
            >
              <IconClose size={16} />
            </button>
          </div>

          <form class="sidebar-search" onSubmit={handleGlobalSearchSubmit}>
            <div class="sidebar-search-inner">
              <span class="sidebar-search-icon">
                <IconSearch size={13} />
              </span>
              <input
                ref={searchInputRef}
                type="search"
                placeholder="Search knowledge"
                aria-label="Global search"
                value={globalSearch}
                onInput={(e) => setGlobalSearch(e.currentTarget.value)}
              />
              <span class="kbd-hint">/</span>
            </div>
          </form>

          <nav class="sidebar-nav" aria-label="Primary navigation">
            <Link
              href="/tasks"
              class={`sidebar-nav-link${route.page === "tasks" ? " active" : ""}`}
              onClick={dismissMobileNavOnNavigate}
            >
              <span class="sidebar-nav-icon">
                <IconInbox />
              </span>
              <span class="sidebar-nav-label">{readOnly ? "Tasks" : "My tasks"}</span>
              {!readOnly && openTaskCount > 0 && <span class="nav-badge">{openTaskCount}</span>}
            </Link>

            <Link
              href="/projects"
              class={`sidebar-nav-link${route.page === "projects" || route.page === "project" ? " active" : ""}`}
              onClick={dismissMobileNavOnNavigate}
            >
              <span class="sidebar-nav-icon">
                <IconProjects />
              </span>
              <span class="sidebar-nav-label">Projects</span>
            </Link>

            <Link
              href="/"
              class={`sidebar-nav-link${route.page === "home" || route.page === "concept" ? " active" : ""}`}
              onClick={dismissMobileNavOnNavigate}
            >
              <span class="sidebar-nav-icon">
                <IconKnowledge />
              </span>
              <span class="sidebar-nav-label">Knowledge</span>
            </Link>

            <Link
              href="/graph"
              class={`sidebar-nav-link${route.page === "graph" ? " active" : ""}`}
              onClick={dismissMobileNavOnNavigate}
            >
              <span class="sidebar-nav-icon">
                <IconGraph />
              </span>
              <span class="sidebar-nav-label">Graph</span>
            </Link>

            <Link
              href="/agents"
              class={`sidebar-nav-link${route.page === "agents" ? " active" : ""}`}
              data-testid="nav-agents"
              onClick={dismissMobileNavOnNavigate}
            >
              <span class="sidebar-nav-icon">
                <IconAgents size={16} />
              </span>
              <span class="sidebar-nav-label">Agents</span>
              {agentsAttentionCount > 0 && (
                <span class="nav-badge nav-badge-warn" data-testid="nav-agents-badge">
                  {agentsAttentionCount}
                </span>
              )}
            </Link>

            <Link
              href="/sleep"
              class={`sidebar-nav-link${route.page === "sleep" ? " active" : ""}`}
              onClick={dismissMobileNavOnNavigate}
              data-testid="nav-morning-brief"
            >
              <span class="sidebar-nav-icon">
                <IconMoon size={16} />
              </span>
              <span class="sidebar-nav-label">Morning brief</span>
              {!readOnly && pendingSleepCount > 0 && (
                <span class="nav-badge" data-testid="nav-morning-brief-badge">
                  {pendingSleepCount}
                </span>
              )}
            </Link>

            <Link
              href="/history"
              class={`sidebar-nav-link${route.page === "history" ? " active" : ""}`}
              onClick={dismissMobileNavOnNavigate}
            >
              <span class="sidebar-nav-icon">
                <IconHistory />
              </span>
              <span class="sidebar-nav-label">History</span>
            </Link>
          </nav>

          {(unifiedAgentStatuses.length > 0 || route.page === "agents") && (
            <div class="sidebar-section">
              <Link
                href="/agents"
                class={`sidebar-section-header${route.page === "agents" ? " active" : ""}`}
                data-testid="sidebar-agents-link"
                onClick={dismissMobileNavOnNavigate}
              >
                <span>Agents</span>
                {staleClaimsCount > 0 && (
                  <span class="nav-badge nav-badge-warn" data-testid="sidebar-stale-badge">
                    {staleClaimsCount}
                  </span>
                )}
              </Link>
              <div class="sidebar-agents-list">
                {unifiedAgentStatuses.map(({ actorId, displayName, status, label, shortLabel }) => {
                  const isActiveAgent = route.page === "agents" && route.agent === actorId;
                  return (
                    <Link
                      key={actorId}
                      href={agentsHref({ agent: actorId })}
                      class={`sidebar-agent-row${isActiveAgent ? " active" : ""}`}
                      title={`${actorId} — ${label}`}
                      onClick={dismissMobileNavOnNavigate}
                    >
                      <span class="sidebar-agent-left">
                        <span class={`agent-dot agent-dot-${status}`} />
                        <span class="sidebar-agent-name">{displayName}</span>
                      </span>
                      <span class="sidebar-agent-status">{shortLabel}</span>
                    </Link>
                  );
                })}
              </div>
            </div>
          )}

          {canShowUpdateUI && (
            <div class="sidebar-settings-wrap">
              <Link
                href={settingsHref()}
                class={`sidebar-nav-link sidebar-settings-link${route.page === "settings" ? " active" : ""}`}
                data-testid="sidebar-settings-btn"
                onClick={dismissMobileNavOnNavigate}
              >
                <span class="sidebar-nav-icon">
                  <IconSettings size={16} />
                </span>
                <span class="sidebar-nav-label">Settings</span>
                {hasUndismissedUpdate && (
                  <span
                    class="sidebar-settings-dot"
                    data-testid="sidebar-settings-dot"
                    role="img"
                    aria-label="Update available"
                  />
                )}
              </Link>
            </div>
          )}

          <OssCloudBanner
            allowLocalVault={allowLocalVault}
            authMode={authMode}
            readOnly={readOnly}
            okfPagesCount={okfPagesCount}
            tasksCount={tasksCount}
          />

          <div class="sidebar-footer" ref={actorFooterRef}>
            {!externalHostChrome && (
              <>
                {authMode === "local" && showActorPopover && (
                  <div class="actor-popover" role="dialog" aria-label="Switch acting actor">
                    <div class="field-label">Acting as</div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (isValidActorId(actorInput)) applyActor(actorInput);
                      }}
                    >
                      <input
                        id="actor-switcher"
                        class="input mono"
                        style={{ fontSize: "12px", padding: "5px 8px" }}
                        value={actorInput}
                        aria-label="Current actor"
                        placeholder="human:local"
                        onInput={(e) => setActorInput(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && isValidActorId(actorInput)) {
                            e.preventDefault();
                            applyActor(actorInput);
                          }
                        }}
                      />
                    </form>
                    <div class="actor-popover-list">
                      {!actors.some((a) => a.id === DEFAULT_ACTOR) && (
                        <button
                          type="button"
                          class={`actor-option-btn${actor === DEFAULT_ACTOR ? " active" : ""}`}
                          onClick={() => applyActor(DEFAULT_ACTOR)}
                        >
                          <strong>Local</strong>
                          <span class="mono muted" style={{ fontSize: "10.5px" }}>
                            {DEFAULT_ACTOR}
                          </span>
                        </button>
                      )}
                      {actors.map((a) => (
                        <button
                          key={a.id}
                          type="button"
                          class={`actor-option-btn${actor === a.id ? " active" : ""}`}
                          onClick={() => applyActor(a.id)}
                        >
                          <strong>{actorDisplayName(a.id, a.name)}</strong>
                          <span class="mono muted" style={{ fontSize: "10.5px" }}>
                            {a.id}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {hasUndismissedUpdate && updateInfo?.latest_version && (
                  <div class="sidebar-update-pill" data-testid="sidebar-update-pill" role="status">
                    <button
                      type="button"
                      class="sidebar-update-link"
                      onClick={() => {
                        dismissMobileNavOnNavigate();
                        navigateTo(settingsHref());
                      }}
                    >
                      <span class="sidebar-update-dot" aria-hidden="true" />
                      <span class="mono">v{updateInfo.latest_version}</span>
                      <span>available</span>
                    </button>
                    <button
                      type="button"
                      class="sidebar-update-dismiss"
                      aria-label={`Dismiss update v${updateInfo.latest_version}`}
                      data-testid="sidebar-update-dismiss"
                      onClick={() => dismissUpdateVersion(updateInfo.latest_version ?? "")}
                    >
                      ×
                    </button>
                  </div>
                )}

                <div class="sidebar-actor-row">
                  {authMode === "local" ? (
                    <button
                      type="button"
                      class="sidebar-actor-btn"
                      title="Switch acting actor"
                      onClick={() => {
                        setActorInput(actor);
                        setShowActorPopover((v) => !v);
                      }}
                    >
                      <span class="actor-avatar">{currentInitials}</span>
                      <span class="actor-meta">
                        <span class="actor-name">{currentDisplayName}</span>
                        <span class="actor-id-sub">{actor}</span>
                      </span>
                    </button>
                  ) : readOnly ? (
                    <div class="sidebar-actor-static" title="Browsing publicly (read-only)">
                      <span class="actor-avatar">RO</span>
                      <span class="actor-meta">
                        <span class="actor-name">Visitor</span>
                        <span class="actor-id-sub">read-only</span>
                      </span>
                    </div>
                  ) : (
                    <div
                      class="sidebar-actor-static"
                      title={`Authenticated as ${actor} via Bearer token`}
                    >
                      <span class="actor-avatar">{currentInitials}</span>
                      <span class="actor-meta">
                        <span class="actor-name">{currentDisplayName}</span>
                        <span class="actor-id-sub">{actor}</span>
                      </span>
                    </div>
                  )}

                  <button
                    type="button"
                    class="sidebar-icon-btn"
                    title={isDark ? "Light theme" : "Dark theme"}
                    aria-label={isDark ? "Light theme" : "Dark theme"}
                    onClick={onToggleTheme}
                  >
                    {isDark ? <IconSun /> : <IconMoon size={14} />}
                  </button>

                  <button
                    type="button"
                    class="sidebar-icon-btn"
                    title="Keyboard shortcuts (?)"
                    aria-label="Keyboard shortcuts"
                    onClick={() => setShowShortcuts((v) => !v)}
                  >
                    ?
                  </button>
                </div>

                {!readOnly && isAuthenticatedToken && onSignOut && (
                  <button
                    type="button"
                    class="sidebar-signout-btn"
                    title="Sign out or switch actor token"
                    onClick={onSignOut}
                  >
                    <IconLogOut size={13} />
                    <span>Sign out</span>
                  </button>
                )}
              </>
            )}
          </div>
        </aside>

        <main class="shell-main">
          {readOnly && (
            <div class="public-read-banner" data-testid="public-read-banner" role="status">
              <span>Read-only public desk</span>
              {onSignIn && (
                <button type="button" class="public-read-signin-btn" onClick={onSignIn}>
                  Sign in
                </button>
              )}
            </div>
          )}
          {readOnlyNotice && (
            <div
              class="banner banner-warn space-between"
              role="alert"
              style={{ margin: "12px 24px 0" }}
            >
              <span>{readOnlyNotice}</span>
              <button type="button" class="btn btn-sm" onClick={() => setReadOnlyNotice(null)}>
                Dismiss
              </button>
            </div>
          )}
          {justUpgradedVersion && route.page !== "settings" && (
            <div
              class="update-success-banner update-success-banner-shell"
              role="status"
              data-testid="update-success-banner"
            >
              <span>
                Updated to <strong class="mono">v{justUpgradedVersion}</strong>
                {" · "}
                <a
                  href={`https://github.com/loredesk/loredesk/releases/tag/v${justUpgradedVersion}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="update-banner-link"
                >
                  Release notes ↗
                </a>
              </span>
              <button type="button" class="btn btn-sm" onClick={() => setJustUpgradedVersion(null)}>
                Dismiss
              </button>
            </div>
          )}
          {route.page === "home" && (
            <HomePage
              api={api}
              deskName={deskName}
              initialQuery={route.query}
              initialFolder={route.folder}
              readOnly={readOnly}
              pendingClosuresCount={pendingClosuresCount}
              onOrientLoaded={handleOrientLoaded}
            />
          )}
          {route.page === "concept" && (
            <ConceptPage
              api={api}
              conceptId={route.id}
              initialEdit={readOnly ? false : route.edit}
              {...(route.asOf !== undefined ? { initialAsOf: route.asOf } : {})}
              {...(route.tab !== undefined ? { initialTab: route.tab } : {})}
              {...(route.from !== undefined ? { initialFrom: route.from } : {})}
              {...(route.to !== undefined ? { initialTo: route.to } : {})}
              isDark={isDark}
              readOnly={readOnly}
            />
          )}
          {route.page === "tasks" && (
            <MyTasksPage
              api={api}
              deskName={deskName}
              {...(route.selected !== undefined ? { selectedId: route.selected } : {})}
              readOnly={readOnly}
              pendingSleepCount={pendingSleepCount}
              globalNeedsYouCount={openTaskCount}
              isDark={isDark}
              onToggleTheme={onToggleTheme}
              unifiedAgentStatuses={unifiedAgentStatuses}
              onTasksChanged={refreshShell}
            />
          )}
          {route.page === "projects" && (
            <ProjectsPage api={api} deskName={deskName} readOnly={readOnly} />
          )}
          {route.page === "project" && (
            <ProjectDetailPage
              api={api}
              projectId={route.id}
              readOnly={readOnly}
              unifiedAgentStatuses={unifiedAgentStatuses}
              onTasksChanged={refreshShell}
            />
          )}
          {route.page === "graph" && (
            <ExploreGraphPage
              api={api}
              isDark={isDark}
              readOnly={readOnly}
              {...(route.limit !== undefined ? { initialLimit: route.limit } : {})}
              {...(route.asOf !== undefined ? { initialAsOf: route.asOf } : {})}
              {...(route.center !== undefined ? { initialCenter: route.center } : {})}
              {...(route.depth !== undefined ? { initialDepth: route.depth } : {})}
              {...(route.select !== undefined ? { initialSelect: route.select } : {})}
              {...(route.mode !== undefined ? { initialMode: route.mode } : {})}
            />
          )}
          {route.page === "history" && (
            <HistoryPage
              api={api}
              deskName={deskName}
              readOnly={readOnly}
              onDeskChanged={refreshShell}
            />
          )}
          {route.page === "sleep" && (
            <MorningBriefPage
              api={api}
              deskName={deskName}
              readOnly={readOnly}
              onProposalsChanged={refreshShell}
            />
          )}
          {route.page === "settings" && (
            <SettingsPage
              api={api}
              deskName={deskName}
              authMode={authMode}
              actor={actor}
              {...(serverVersion !== undefined ? { serverVersion } : {})}
              activeTab={route.tab ?? "general"}
              readOnly={readOnly}
              canShowUpdateUI={canShowUpdateUI}
              updateInfo={updateInfo}
              onUpdateInfoChange={setUpdateInfo}
              coordinationSnapshot={coordinationSnapshot}
              justUpgradedVersion={justUpgradedVersion}
              onDismissJustUpgraded={() => setJustUpgradedVersion(null)}
            />
          )}
          {route.page === "agents" && (
            <AgentsPage
              api={api}
              {...(route.view !== undefined ? { initialView: route.view } : {})}
              {...(route.agent !== undefined ? { initialAgent: route.agent } : {})}
              {...(route.staleHours !== undefined ? { initialStaleHours: route.staleHours } : {})}
              readOnly={readOnly}
              isDark={isDark}
              onToggleTheme={onToggleTheme}
              currentActor={actor}
              actors={actors}
              shellTasks={shellTasks}
              onCoordinationChanged={setCoordinationSnapshot}
            />
          )}
        </main>

        {showShortcuts && (
          <div class="modal-backdrop">
            <div
              class="modal stack"
              role="dialog"
              aria-modal="true"
              aria-label="Keyboard shortcuts"
            >
              <div class="space-between">
                <strong>Keyboard shortcuts</strong>
                <button type="button" class="btn btn-sm" onClick={() => setShowShortcuts(false)}>
                  Close
                </button>
              </div>
              <dl class="frontmatter-dl" style={{ fontSize: "13px" }}>
                <dt class="mono">/</dt>
                <dd>{route.page === "tasks" ? "Search tasks" : "Search knowledge"}</dd>
                <dt class="mono">g h</dt>
                <dd>Go to Knowledge</dd>
                <dt class="mono">g t</dt>
                <dd>{readOnly ? "Go to Tasks" : "Go to My tasks"}</dd>
                <dt class="mono">g s</dt>
                <dd>Go to Morning brief</dd>
                <dt class="mono">g p</dt>
                <dd>Go to Projects</dd>
                <dt class="mono">g e</dt>
                <dd>Go to Graph</dd>
                <dt class="mono">g a</dt>
                <dd>Go to Agents</dd>
                {!readOnly && (
                  <>
                    <dt class="mono">e</dt>
                    <dd>Toggle Edit mode on Concept page</dd>
                    <dt class="mono">⌘↵</dt>
                    <dd>Submit answer on My tasks</dd>
                  </>
                )}
                <dt class="mono">?</dt>
                <dd>Show / hide this help</dd>
                <dt class="mono">Esc</dt>
                <dd>Close dialog / blur input</dd>
              </dl>
            </div>
          </div>
        )}
      </div>
    </MobileNavContext.Provider>
  );
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(resolveInitialTheme);
  const [authState, setAuthState] = useState<AuthState>({ status: "checking" });
  const [serverVersion, setServerVersion] = useState<string | undefined>(undefined);
  const [verifyingToken, setVerifyingToken] = useState(false);
  const initSeqRef = useRef(0);

  // Apply data-theme attribute on <html>
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: ThemeMode = prev === "dark" ? "light" : "dark";
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore
      }
      return next;
    });
  }, []);

  const checkHealthAndSession = useCallback(async () => {
    const seq = ++initSeqRef.current;
    setAuthState({ status: "checking" });
    try {
      const health = await createApiClient({}).health();
      if (initSeqRef.current !== seq) return;
      const nextVersion = typeof health.version === "string" ? health.version.trim() : "";
      setServerVersion(nextVersion || undefined);
      const legacyDb = "db" in health && typeof health.db === "string" ? health.db : undefined;
      const deskName = deriveDeskName(legacyDb);
      if (health.auth !== "token" && health.auth !== "public-read") {
        const allowLocalVault = health.local_vault === true;
        const initialCounts =
          allowLocalVault &&
          health.counts !== undefined &&
          typeof health.counts.okf_pages === "number" &&
          typeof health.counts.tasks === "number"
            ? health.counts
            : undefined;
        setAuthState({
          status: "local",
          deskName,
          allowLocalVault,
          ...(initialCounts !== undefined ? { initialCounts } : {}),
        });
        return;
      }

      const serverAuth = health.auth;
      const savedToken = readSessionToken();
      if (!savedToken) {
        if (serverAuth === "public-read") {
          setAuthState({ status: "public_readonly", deskName });
        } else {
          setAuthState({ status: "token_prompt", deskName, serverAuth });
        }
        return;
      }

      try {
        const authedApi = createApiClient({ token: savedToken });
        const orient = await authedApi.orient();
        const needsYouCount = await authedApi
          .listTasks({ tab: "needs_you", tab_actor: orient.actor, limit: 1 })
          .then((res) => (typeof res.total === "number" ? res.total : res.tasks.length))
          .catch(() => 0);
        if (initSeqRef.current !== seq) return;
        setAuthState({
          status: "token_ready",
          deskName,
          serverAuth,
          token: savedToken,
          actor: orient.actor,
          openTaskCount: needsYouCount,
        });
      } catch (err: unknown) {
        if (initSeqRef.current !== seq) return;
        clearSessionToken();
        const message =
          err instanceof ApiError && (err.status === 401 || err.code === "UNAUTHORIZED")
            ? "Unauthorized: your saved token is invalid or revoked. Enter a valid actor token."
            : err instanceof Error
              ? err.message
              : "Could not verify saved token.";
        setAuthState({ status: "token_prompt", deskName, serverAuth, error: message });
      }
    } catch (err: unknown) {
      if (initSeqRef.current !== seq) return;
      const rateLimited = isRateLimitError(err);
      setAuthState({
        status: "error",
        message: formatApiError(err, { fallback: "Could not reach Loredesk server." }),
        ...(rateLimited ? { rateLimited: true } : {}),
      });
    }
  }, []);

  useEffect(() => {
    void checkHealthAndSession();
    return () => {
      initSeqRef.current += 1;
    };
  }, [checkHealthAndSession]);

  const handleTokenSubmit = useCallback(
    async (rawToken: string) => {
      const token = rawToken.trim();
      if (!token) return;
      const deskName =
        authState.status === "token_prompt" ||
        authState.status === "token_ready" ||
        authState.status === "public_readonly"
          ? authState.deskName
          : "Loredesk";
      const serverAuth: "token" | "public-read" =
        authState.status === "token_prompt" || authState.status === "token_ready"
          ? authState.serverAuth
          : authState.status === "public_readonly"
            ? "public-read"
            : "token";
      setVerifyingToken(true);
      try {
        const authedApi = createApiClient({ token });
        const orient = await authedApi.orient();
        const needsYouCount = await authedApi
          .listTasks({ tab: "needs_you", tab_actor: orient.actor, limit: 1 })
          .then((res) => (typeof res.total === "number" ? res.total : res.tasks.length))
          .catch(() => 0);
        writeSessionToken(token);
        setAuthState({
          status: "token_ready",
          deskName,
          serverAuth,
          token,
          actor: orient.actor,
          openTaskCount: needsYouCount,
        });
      } catch (err: unknown) {
        clearSessionToken();
        const message =
          err instanceof ApiError && (err.status === 401 || err.code === "UNAUTHORIZED")
            ? `Unauthorized: ${err.message}. Check your actor token and try again.`
            : err instanceof Error
              ? err.message
              : "Could not verify token.";
        setAuthState({ status: "token_prompt", deskName, serverAuth, error: message });
      } finally {
        setVerifyingToken(false);
      }
    },
    [authState],
  );

  const handleUnauthorized = useCallback((failedToken: string, err: ApiError) => {
    setAuthState((prev) => {
      if (prev.status !== "token_ready" || prev.token !== failedToken) {
        return prev;
      }
      clearSessionToken();
      return {
        status: "token_prompt",
        deskName: prev.deskName,
        serverAuth: prev.serverAuth,
        error: `Unauthorized: ${err.message}. Enter a valid actor token.`,
      };
    });
  }, []);

  const handleSignOut = useCallback(() => {
    clearSessionToken();
    setAuthState((prev) => {
      if (prev.status === "token_ready" && prev.serverAuth === "public-read") {
        return { status: "public_readonly", deskName: "Loredesk" };
      }
      return {
        status: "token_prompt",
        deskName:
          prev.status === "token_ready" || prev.status === "token_prompt"
            ? prev.deskName
            : "Loredesk",
        serverAuth:
          prev.status === "token_ready" || prev.status === "token_prompt"
            ? prev.serverAuth
            : "token",
      };
    });
  }, []);

  const isDark = theme === "dark";

  if (authState.status === "checking") {
    return (
      <div class="auth-gate">
        <div class="auth-loading" role="status" aria-live="polite">
          <LoredeskLogo size={28} variant={isDark ? "indigo" : "ink"} />
          <span class="muted">Connecting to Loredesk…</span>
        </div>
      </div>
    );
  }

  if (authState.status === "error") {
    return (
      <div class="auth-gate">
        <div class="auth-card card stack" style={{ gap: "14px" }}>
          <div class="auth-brand">
            <LoredeskLogo size={32} variant={isDark ? "indigo" : "ink"} />
            <div class="auth-brand-text">
              <span class="auth-desk-name">Loredesk</span>
              <span class="auth-desk-sub">
                {authState.rateLimited ? "Rate limited" : "Connection error"}
              </span>
            </div>
          </div>
          <div class="banner banner-error" role="alert">
            {authState.message}
          </div>
          <button
            type="button"
            class="btn btn-primary btn-block"
            onClick={() => void checkHealthAndSession()}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (authState.status === "token_prompt") {
    return (
      <TokenLoginScreen
        deskName={authState.deskName}
        modeLabel={authState.serverAuth === "public-read" ? "public-read mode" : "token mode"}
        error={authState.error ?? null}
        submitting={verifyingToken}
        isDark={isDark}
        onToggleTheme={toggleTheme}
        onSubmit={(token) => void handleTokenSubmit(token)}
        {...(authState.serverAuth === "public-read"
          ? {
              onCancel: () =>
                setAuthState({ status: "public_readonly", deskName: authState.deskName }),
            }
          : {})}
      />
    );
  }

  if (authState.status === "public_readonly") {
    return (
      <DeskShell
        authMode="public-read"
        allowLocalVault={false}
        readOnly
        deskName={authState.deskName}
        {...(serverVersion !== undefined ? { serverVersion } : {})}
        theme={theme}
        onToggleTheme={toggleTheme}
        onSignIn={() =>
          setAuthState({
            status: "token_prompt",
            deskName: authState.deskName,
            serverAuth: "public-read",
          })
        }
      />
    );
  }

  if (authState.status === "token_ready") {
    const activeToken = authState.token;
    return (
      <DeskShell
        authMode={authState.serverAuth}
        allowLocalVault={false}
        deskName={authState.deskName}
        {...(serverVersion !== undefined ? { serverVersion } : {})}
        token={activeToken}
        tokenActor={authState.actor}
        initialOpenTaskCount={authState.openTaskCount}
        theme={theme}
        onToggleTheme={toggleTheme}
        onUnauthorized={(err) => handleUnauthorized(activeToken, err)}
        onSignOut={handleSignOut}
      />
    );
  }

  return (
    <DeskShell
      authMode="local"
      allowLocalVault={authState.allowLocalVault}
      {...(authState.initialCounts !== undefined ? { initialCounts: authState.initialCounts } : {})}
      deskName={authState.deskName}
      {...(serverVersion !== undefined ? { serverVersion } : {})}
      theme={theme}
      onToggleTheme={toggleTheme}
    />
  );
}
