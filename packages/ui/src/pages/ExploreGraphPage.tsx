import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { GraphFilterTree } from "../components/GraphFilterTree.js";
import { IconPause, IconPlay, IconSearch } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { useIsMobile } from "../components/MobileNavContext.js";
import { type SigmaCameraController, SigmaGraph } from "../components/SigmaGraph.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import { buildTimelineTicks, folderLabel } from "../lib/format.js";
import {
  buildFilterTree,
  type GraphColorBy,
  getDefaultExpandedKeys,
  isTaskNode,
  parseExcludeParam,
  projectKeyOfNode,
  serializeExcludeParam,
  type TreeKey,
} from "../lib/graph-filter-tree.js";
import {
  AGENT_ACCESS_COLORS,
  applyAgentViewOverlay,
  applyHealthOverlay,
  applyHeatOverlay,
  applyLastNightOverlay,
  buildExploreGraph,
  buildFolderColorMap,
  buildLocalGraph,
  buildProjectColorMap,
  colorKeyOf,
  folderColor,
  type GraphSizeMetric,
  healthOverlayColors,
  heatColor,
  LAST_NIGHT_EDGE_COLORS,
  lastNightNodeColor,
  ROOT_FOLDER_COLOR,
  ROOT_FOLDER_COLOR_DARK,
} from "../lib/graph-layout.js";
import { conceptHref, graphHref, navigateTo, withBasePath } from "../lib/router.js";
import type {
  ActorSummary,
  ChangeSummary,
  GraphAgentViewOutput,
  GraphHealthOutput,
  GraphHeatOutput,
  GraphHeatWindow,
  GraphLastNightNodeAction,
  GraphLastNightOutput,
  GraphMode,
  GraphNode,
  GraphOutput,
} from "../lib/types.js";

export interface ExploreGraphPageProps {
  api: ApiClient;
  isDark?: boolean;
  readOnly?: boolean;
  initialLimit?: number;
  initialAsOf?: string;
  initialCenter?: string;
  initialDepth?: number;
  initialSelect?: string;
  initialMode?: GraphMode;
}

const DEFAULT_LIMIT = 2000;
const MAX_PANEL_ITEMS = 50;
const MAX_LINK_SUGGESTIONS = 80;
const TREE_EXPANDED_STORAGE_KEY = "loredesk.graph.tree.expanded";
const MAX_LEGEND_ITEMS = 8;

function loadStoredExpandedKeys(): Set<TreeKey> | null {
  try {
    const raw = window.localStorage.getItem(TREE_EXPANDED_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return null;
  }
}

function saveStoredExpandedKeys(keys: ReadonlySet<TreeKey>): void {
  try {
    window.localStorage.setItem(TREE_EXPANDED_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // Ignore storage errors (e.g. private mode or SSR)
  }
}

const GRAPH_MODES: readonly { id: GraphMode; label: string }[] = [
  { id: "explore", label: "Explore" },
  { id: "last-night", label: "Last night" },
  { id: "health", label: "Health" },
  { id: "agent-view", label: "Agent view" },
  { id: "heat", label: "Heat" },
];

const HEAT_WINDOW_OPTIONS: readonly { id: GraphHeatWindow; label: string }[] = [
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "90d", label: "90d" },
  { id: "all", label: "All time" },
];

const LAST_NIGHT_ACTION_LABELS: Record<GraphLastNightNodeAction, string> = {
  added: "added",
  updated: "updated",
  archived: "archived",
  salience_up: "boosted",
  salience_down: "decayed",
};

type HealthTab = "orphans" | "islands" | "duplicates";

export function ExploreGraphPage({
  api,
  isDark = false,
  readOnly = false,
  initialLimit,
  initialAsOf,
  initialCenter,
  initialDepth,
  initialSelect,
  initialMode,
}: ExploreGraphPageProps) {
  const isMobile = useIsMobile();
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [mode, setMode] = useState<GraphMode>(initialMode ?? "explore");
  const [limit, setLimit] = useState<number>(initialLimit ?? DEFAULT_LIMIT);
  const [centerNodeId, setCenterNodeId] = useState<string | undefined>(initialCenter);
  const [centerDepth, setCenterDepth] = useState<number>(initialDepth ?? 2);

  // Filter state (tree leaf exclusions synced to URL ?exclude=)
  const [excludedKeys, setExcludedKeys] = useState<Set<TreeKey>>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return parseExcludeParam(params.get("exclude"));
    } catch {
      return new Set<TreeKey>();
    }
  });
  const [storedExpandedKeys, setStoredExpandedKeys] = useState<Set<TreeKey> | null>(() =>
    loadStoredExpandedKeys(),
  );
  const [colorByPreference, setColorByPreference] = useState<GraphColorBy | null>(null);
  const [selectedTypes, setSelectedTypes] = useState<string[]>([]);
  const [sizeBy, setSizeBy] = useState<GraphSizeMetric>("reads");
  const [showTasksFallback, setShowTasksFallback] = useState(true);
  const [showDrafts, setShowDrafts] = useState(!readOnly);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [showOrphans, setShowOrphans] = useState(true);
  const [searchText, setSearchText] = useState("");

  // Timeline & as_of replay state
  const [timeline, setTimeline] = useState<ChangeSummary[]>([]);
  const [asOfIndex, setAsOfIndex] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playSpeedMs, setPlaySpeedMs] = useState<number>(1000);

  // Base graph data & selection
  const [data, setData] = useState<GraphOutput | null>(null);
  const [stableFolders, setStableFolders] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    initialSelect ?? initialCenter ?? null,
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);

  // Mode-specific data & controls
  const [modeLoading, setModeLoading] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);

  const [lastNightData, setLastNightData] = useState<GraphLastNightOutput | null>(null);

  const [healthData, setHealthData] = useState<GraphHealthOutput | null>(null);
  const [healthTab, setHealthTab] = useState<HealthTab>("orphans");
  const [healthLinkSource, setHealthLinkSource] = useState<string | null>(null);
  const [healthLinkTarget, setHealthLinkTarget] = useState("");
  const [healthFixing, setHealthFixing] = useState(false);
  const [healthFixFeedback, setHealthFixFeedback] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const [actors, setActors] = useState<ActorSummary[]>([]);
  const [agentActor, setAgentActor] = useState<string>("");
  const [agentViewData, setAgentViewData] = useState<GraphAgentViewOutput | null>(null);
  const [agentSelfOnly, setAgentSelfOnly] = useState(false);

  const [heatWindow, setHeatWindow] = useState<GraphHeatWindow>("30d");
  const [heatData, setHeatData] = useState<GraphHeatOutput | null>(null);

  const controllerRef = useRef<SigmaCameraController | null>(null);
  const requestIdRef = useRef(0);
  const modeRequestIdRef = useRef(0);

  const syncQueryParam = useCallback((key: string, value: string | null) => {
    try {
      const url = new URL(window.location.href);
      if (value) {
        url.searchParams.set(key, value);
      } else {
        url.searchParams.delete(key);
      }
      const nextPath = `${url.pathname}${url.search}${url.hash}`;
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextPath !== currentPath) {
        window.history.replaceState(null, "", withBasePath(nextPath));
      }
    } catch {
      // Ignore in non-browser environments
    }
  }, []);

  const selectNode = useCallback(
    (nodeId: string | null) => {
      setSelectedNodeId(nodeId);
      syncQueryParam("select", nodeId);
    },
    [syncQueryParam],
  );

  const switchMode = useCallback(
    (nextMode: GraphMode) => {
      if (nextMode === "agent-view" && readOnly) return;
      setMode(nextMode);
      setModeError(null);
      setHealthFixFeedback(null);
      setHealthLinkSource(null);
      syncQueryParam("mode", nextMode === "explore" ? null : nextMode);
    },
    [readOnly, syncQueryParam],
  );

  useEffect(() => {
    setCenterNodeId(initialCenter);
    setCenterDepth(initialDepth ?? 2);
    if (initialSelect !== undefined) {
      setSelectedNodeId(initialSelect);
    } else if (initialCenter) {
      setSelectedNodeId(initialCenter);
    }
  }, [initialCenter, initialDepth, initialSelect]);

  useEffect(() => {
    setMode(initialMode ?? "explore");
  }, [initialMode]);

  useEffect(() => {
    syncQueryParam("exclude", serializeExcludeParam(excludedKeys));
  }, [excludedKeys, syncQueryParam]);

  // Load full change history via cursor pagination for the as_of time slider (oldest first)
  useEffect(() => {
    let alive = true;
    const loadAllChanges = async () => {
      try {
        const collected: ChangeSummary[] = [];
        let before: string | undefined;
        for (let page = 0; page < 500; page++) {
          const res = await api.listChanges({
            limit: 200,
            ...(before !== undefined ? { before } : {}),
          });
          if (!alive) return;
          collected.push(...res.changes);
          if (!res.next_cursor || res.next_cursor === before || res.changes.length === 0) {
            break;
          }
          before = res.next_cursor;
        }
        if (!alive) return;
        const chronological = [...collected].reverse();
        setTimeline(chronological);
        if (initialAsOf) {
          const idx = chronological.findIndex((c) => c.id === initialAsOf);
          if (idx >= 0) setAsOfIndex(idx);
        }
      } catch {
        if (alive) setTimeline([]);
      }
    };
    void loadAllChanges();
    return () => {
      alive = false;
    };
  }, [api, initialAsOf]);

  const activeChange: ChangeSummary | undefined =
    asOfIndex !== null ? timeline[asOfIndex] : undefined;
  const activeAsOf: string | undefined =
    activeChange?.id ?? (asOfIndex === null ? initialAsOf : undefined);

  const loadGraph = useCallback(async () => {
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.graph({
        ...(centerNodeId ? { center: centerNodeId, depth: centerDepth } : {}),
        ...(activeAsOf ? { as_of: activeAsOf } : {}),
        ...(selectedTypes.length > 0 ? { types: selectedTypes } : {}),
        ...(includeArchived ? { include_archived: true } : {}),
        limit,
      });
      if (reqId !== requestIdRef.current) return;
      setData(res);
      setStableFolders((prev) => {
        const merged = new Set([...prev, ...res.folders]);
        return [...merged].sort();
      });
    } catch (err: unknown) {
      if (reqId !== requestIdRef.current) return;
      setError(formatApiError(err));
    } finally {
      if (reqId === requestIdRef.current) setLoading(false);
    }
  }, [api, centerNodeId, centerDepth, activeAsOf, selectedTypes, includeArchived, limit]);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph]);

  // Load actors list when entering Agent view (authenticated only)
  useEffect(() => {
    if (mode !== "agent-view" || readOnly) return;
    let alive = true;
    api
      .listActors()
      .then((res) => {
        if (!alive) return;
        setActors(res.actors);
      })
      .catch(() => {
        if (alive) setActors([]);
      });
    return () => {
      alive = false;
    };
  }, [api, mode, readOnly]);

  // Load active mode overlay data
  const loadModeData = useCallback(async () => {
    if (mode === "explore") {
      setModeLoading(false);
      setModeError(null);
      return;
    }
    if (mode === "agent-view" && readOnly) {
      setModeLoading(false);
      setModeError(null);
      setAgentViewData(null);
      return;
    }
    const reqId = ++modeRequestIdRef.current;
    setModeLoading(true);
    setModeError(null);
    try {
      const filterArgs = {
        ...(selectedTypes.length > 0 ? { types: selectedTypes } : {}),
        ...(includeArchived ? { include_archived: true } : {}),
      };

      if (mode === "last-night") {
        const res = await api.graphLastNight({
          ...(includeArchived ? { include_archived: true } : {}),
        });
        if (reqId !== modeRequestIdRef.current) return;
        setLastNightData(res);
      } else if (mode === "health") {
        const res = await api.graphHealth(filterArgs);
        if (reqId !== modeRequestIdRef.current) return;
        setHealthData(res);
      } else if (mode === "agent-view") {
        try {
          const res = await api.graphAgentView({
            ...(agentActor !== "" ? { actor: agentActor } : {}),
            ...filterArgs,
          });
          if (reqId !== modeRequestIdRef.current) return;
          setAgentViewData(res);
          setAgentSelfOnly(res.actor.startsWith("agent:") && agentActor === "");
        } catch (err: unknown) {
          if (reqId !== modeRequestIdRef.current) return;
          if (err instanceof ApiError && err.code === "FORBIDDEN" && agentActor !== "") {
            setAgentSelfOnly(true);
            setAgentActor("");
            return;
          }
          throw err;
        }
      } else if (mode === "heat") {
        const res = await api.graphHeat({
          window: heatWindow,
          ...filterArgs,
        });
        if (reqId !== modeRequestIdRef.current) return;
        setHeatData(res);
      }
    } catch (err: unknown) {
      if (reqId !== modeRequestIdRef.current) return;
      setModeError(formatApiError(err));
    } finally {
      if (reqId === modeRequestIdRef.current) setModeLoading(false);
    }
  }, [api, mode, readOnly, selectedTypes, includeArchived, agentActor, heatWindow]);

  useEffect(() => {
    void loadModeData();
  }, [loadModeData]);

  // Fetch version for selected node (lightweight single read)
  useEffect(() => {
    if (!selectedNodeId) {
      setSelectedVersion(null);
      return;
    }
    let alive = true;
    api
      .readConcept(selectedNodeId, activeAsOf ? { as_of: activeAsOf } : {})
      .then((c) => {
        if (alive) setSelectedVersion(c.version);
      })
      .catch(() => {
        if (alive) setSelectedVersion(null);
      });
    return () => {
      alive = false;
    };
  }, [api, selectedNodeId, activeAsOf]);

  // Playback timer
  useEffect(() => {
    if (!playing || timeline.length === 0) return;
    if (asOfIndex !== null && asOfIndex >= timeline.length - 1) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(() => {
      setAsOfIndex((prev) => {
        if (prev === null) return 0;
        const next = prev + 1;
        if (next >= timeline.length) {
          setPlaying(false);
          return timeline.length - 1;
        }
        return next;
      });
    }, playSpeedMs);
    return () => clearTimeout(timer);
  }, [playing, timeline.length, asOfIndex, playSpeedMs]);

  const handleTogglePlay = useCallback(() => {
    if (timeline.length === 0) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (asOfIndex === null || asOfIndex >= timeline.length - 1) {
      setAsOfIndex(0);
    }
    setPlaying(true);
  }, [playing, asOfIndex, timeline.length]);

  // Keyboard shortcuts on Explore: Space play/pause, +/- zoom, 0 reset
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.tagName === "BUTTON" ||
          target.closest('[role="tree"]') !== null)
      ) {
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        controllerRef.current?.zoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        controllerRef.current?.zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        controllerRef.current?.reset();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleTogglePlay]);

  const effectiveShowDrafts = readOnly ? false : showDrafts;

  // All distinct project ids across the loaded desk (kept stable when hiding projects)
  const deskProjectIds = useMemo(() => {
    if (!data) return [] as string[];
    const set = new Set<string>();
    for (const node of data.nodes) {
      const pk = projectKeyOfNode(node);
      if (pk !== null) set.add(pk);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [data]);

  const hasProjects = deskProjectIds.length > 0;
  const effectiveColorBy: GraphColorBy = hasProjects ? (colorByPreference ?? "project") : "folder";

  // Nodes after Show filters (Drafts, Orphans) but before tree leaf exclusion, so tree counts remain accurate
  const treeSourceNodes = useMemo(() => {
    if (!data) return [] as GraphNode[];
    return data.nodes.filter((n) => {
      if (centerNodeId && n.id === centerNodeId) return true;
      if (!showOrphans && n.orphan) return false;
      if (!effectiveShowDrafts && n.status === "draft") return false;
      return true;
    });
  }, [data, centerNodeId, showOrphans, effectiveShowDrafts]);

  const filterTree = useMemo(
    () => buildFilterTree(treeSourceNodes, effectiveColorBy),
    [treeSourceNodes, effectiveColorBy],
  );

  const effectiveExpandedKeys = useMemo(
    () => storedExpandedKeys ?? getDefaultExpandedKeys(filterTree.roots),
    [storedExpandedKeys, filterTree.roots],
  );

  const handleToggleExpanded = useCallback(
    (key: TreeKey) => {
      setStoredExpandedKeys((prev) => {
        const base = prev ?? getDefaultExpandedKeys(filterTree.roots);
        const next = new Set(base);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        saveStoredExpandedKeys(next);
        return next;
      });
    },
    [filterTree.roots],
  );

  // Sync `Show -> Tasks linking to knowledge` with the `tasks` root in the filter tree
  const showTasksChecked = useMemo(() => {
    if (filterTree.taskLeafKeys.length === 0) return showTasksFallback;
    return !filterTree.taskLeafKeys.every((k) => excludedKeys.has(k));
  }, [filterTree.taskLeafKeys, excludedKeys, showTasksFallback]);

  const handleToggleShowTasks = useCallback(
    (checked: boolean) => {
      setShowTasksFallback(checked);
      if (filterTree.taskLeafKeys.length === 0) return;
      setExcludedKeys((prev) => {
        const next = new Set(prev);
        for (const key of filterTree.taskLeafKeys) {
          if (checked) {
            next.delete(key);
          } else {
            next.add(key);
          }
        }
        return next;
      });
    },
    [filterTree.taskLeafKeys],
  );

  const visibleNodes = useMemo(() => {
    return treeSourceNodes.filter((n) => {
      if (centerNodeId && n.id === centerNodeId) return true;
      const leafKey = filterTree.nodeLeafKeyById.get(n.id);
      if (leafKey !== undefined && excludedKeys.has(leafKey)) return false;
      return true;
    });
  }, [treeSourceNodes, centerNodeId, filterTree.nodeLeafKeyById, excludedKeys]);

  const visibleData = useMemo<GraphOutput | null>(() => {
    if (!data) return null;
    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    return {
      ...data,
      nodes: visibleNodes,
      edges: data.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target)),
    };
  }, [data, visibleNodes]);

  const baseGraph = useMemo(() => {
    if (!visibleData) return null;
    if (centerNodeId) {
      return buildLocalGraph(visibleData, centerNodeId, { labelMode: "id", isDark });
    }
    return buildExploreGraph(visibleData, {
      hideOrphans: false,
      hideDrafts: false,
      hideTasks: false,
      sizeBy,
      stableFolders,
      isDark,
      colorBy: effectiveColorBy,
      projectIds: deskProjectIds,
    });
  }, [visibleData, centerNodeId, sizeBy, stableFolders, isDark, effectiveColorBy, deskProjectIds]);

  const graph = useMemo(() => {
    if (!baseGraph) return null;
    if (mode === "last-night" && lastNightData) {
      return applyLastNightOverlay(baseGraph, lastNightData, isDark);
    }
    if (mode === "health" && healthData) {
      return applyHealthOverlay(baseGraph, healthData, isDark);
    }
    if (mode === "agent-view" && agentViewData) {
      return applyAgentViewOverlay(baseGraph, agentViewData, isDark);
    }
    if (mode === "heat" && heatData) {
      return applyHeatOverlay(baseGraph, heatData, isDark);
    }
    return baseGraph;
  }, [baseGraph, mode, lastNightData, healthData, agentViewData, heatData, isDark]);

  const folderColorMap = useMemo(() => {
    const all = stableFolders.length > 0 ? stableFolders : (data?.folders ?? []);
    return buildFolderColorMap([...all, ...(data?.folders ?? [])], isDark);
  }, [stableFolders, data, isDark]);

  const projectColorMap = useMemo(
    () => buildProjectColorMap(deskProjectIds, isDark),
    [deskProjectIds, isDark],
  );

  const neutralColor = isDark ? ROOT_FOLDER_COLOR_DARK : ROOT_FOLDER_COLOR;

  const resolveTreeColor = useCallback(
    (colorKey: string | null): string | null => {
      if (colorKey === null) return null;
      if (colorKey === "") return neutralColor;
      if (effectiveColorBy === "project") {
        return projectColorMap.get(colorKey) ?? neutralColor;
      }
      return folderColorMap.get(colorKey) ?? folderColor(colorKey, undefined, isDark);
    },
    [effectiveColorBy, projectColorMap, folderColorMap, neutralColor, isDark],
  );

  const resolveNodeColor = useCallback(
    (node: GraphNode): string => {
      const cKey = colorKeyOf(node, effectiveColorBy);
      if (effectiveColorBy === "project") {
        return projectColorMap.get(cKey) ?? neutralColor;
      }
      return folderColorMap.get(cKey) ?? folderColor(cKey, undefined, isDark);
    },
    [effectiveColorBy, projectColorMap, folderColorMap, neutralColor, isDark],
  );

  const selectedNode: GraphNode | undefined = useMemo(() => {
    if (!data || !selectedNodeId) return undefined;
    return data.nodes.find((n) => n.id === selectedNodeId);
  }, [data, selectedNodeId]);

  const selectedMetrics = useMemo(() => {
    if (!data || !selectedNode) {
      return { linksIn: 0, linksOut: 0, strongest: [] as { id: string; weight: number }[] };
    }
    let linksIn = 0;
    let linksOut = 0;
    const neighborWeights = new Map<string, number>();
    for (const edge of data.edges) {
      if (edge.target === selectedNode.id) {
        linksIn += 1;
        const prev = neighborWeights.get(edge.source) ?? 0;
        if (edge.weight > prev) neighborWeights.set(edge.source, edge.weight);
      }
      if (edge.source === selectedNode.id) {
        linksOut += 1;
        const prev = neighborWeights.get(edge.target) ?? 0;
        if (edge.weight > prev) neighborWeights.set(edge.target, edge.weight);
      }
    }
    const strongest = [...neighborWeights.entries()]
      .map(([id, weight]) => ({ id, weight }))
      .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
      .slice(0, 6);
    return { linksIn, linksOut, strongest };
  }, [data, selectedNode]);

  const orphanCount = useMemo(() => visibleNodes.filter((n) => n.orphan).length, [visibleNodes]);

  // Corner legend entries for Explore mode
  const canvasLegend = useMemo(() => {
    const hasVisibleTasks = visibleNodes.some((n) => isTaskNode(n));
    const hasVisibleConcepts = visibleNodes.some((n) => !isTaskNode(n));

    if (effectiveColorBy === "project" && hasProjects) {
      const counts = new Map<string, { label: string; count: number }>();
      let hasNoProject = false;
      for (const node of visibleNodes) {
        const pk = projectKeyOfNode(node);
        if (pk !== null) {
          const existing = counts.get(pk);
          const candidateLabel =
            (isTaskNode(node)
              ? node.project_title
              : node.id === pk
                ? node.title
                : undefined
            )?.trim() || undefined;
          if (existing) {
            existing.count += 1;
            if (candidateLabel && existing.label === pk.replace(/^projects\//, "")) {
              existing.label = candidateLabel;
            }
          } else {
            counts.set(pk, {
              label: candidateLabel || pk.replace(/^projects\//, ""),
              count: 1,
            });
          }
        } else {
          hasNoProject = true;
        }
      }
      const sorted = [...counts.entries()].sort(
        (a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label),
      );
      const items = sorted.slice(0, MAX_LEGEND_ITEMS).map(([key, info]) => ({
        key,
        label: info.label,
        color: projectColorMap.get(key) ?? neutralColor,
      }));
      return {
        hasVisibleConcepts,
        hasVisibleTasks,
        items,
        overflowCount: Math.max(0, sorted.length - items.length),
        showNoProject: hasNoProject,
      };
    }

    const folderCountMap = new Map<string, number>();
    for (const node of visibleNodes) {
      folderCountMap.set(node.folder, (folderCountMap.get(node.folder) ?? 0) + 1);
    }
    const sortedFolders = [...folderCountMap.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const items = sortedFolders.slice(0, MAX_LEGEND_ITEMS).map(([folder]) => ({
      key: folder,
      label: folderLabel(folder),
      color: folderColorMap.get(folder) ?? folderColor(folder, undefined, isDark),
    }));
    return {
      hasVisibleConcepts,
      hasVisibleTasks,
      items,
      overflowCount: Math.max(0, sortedFolders.length - items.length),
      showNoProject: false,
    };
  }, [
    visibleNodes,
    effectiveColorBy,
    hasProjects,
    projectColorMap,
    folderColorMap,
    neutralColor,
    isDark,
  ]);

  const linkTargetSuggestions = useMemo(() => {
    if (!data) return [] as GraphNode[];
    return [...data.nodes]
      .filter((n) => n.id !== healthLinkSource)
      .sort((a, b) => b.degree - a.degree || b.reads - a.reads || a.id.localeCompare(b.id))
      .slice(0, MAX_LINK_SUGGESTIONS);
  }, [data, healthLinkSource]);

  const selectedAgentInfo = useMemo(() => {
    if (mode !== "agent-view" || !agentViewData || !selectedNodeId) return undefined;
    return agentViewData.nodes.find((n) => n.id === selectedNodeId);
  }, [mode, agentViewData, selectedNodeId]);

  const selectedHeatInfo = useMemo(() => {
    if (mode !== "heat" || !heatData || !selectedNodeId) return undefined;
    return heatData.nodes.find((n) => n.id === selectedNodeId);
  }, [mode, heatData, selectedNodeId]);

  const selectedLastNightInfo = useMemo(() => {
    if (mode !== "last-night" || !lastNightData || !selectedNodeId) return undefined;
    return lastNightData.nodes.find((n) => n.id === selectedNodeId);
  }, [mode, lastNightData, selectedNodeId]);

  const handleHealthLink = async (source: string, target: string) => {
    const trimmed = target.trim();
    if (!trimmed || healthFixing) return;
    setHealthFixing(true);
    setHealthFixFeedback(null);
    try {
      const res = await api.graphHealthFix({ action: "link", source, target: trimmed });
      setHealthLinkSource(null);
      setHealthLinkTarget("");
      if (res.action === "link") {
        setHealthFixFeedback({
          kind: "ok",
          text: res.already_linked
            ? `${source} already links to ${trimmed}`
            : `Linked ${source} → ${trimmed} (${res.change_id})`,
        });
      }
      await Promise.all([loadGraph(), loadModeData()]);
    } catch (err: unknown) {
      setHealthFixFeedback({ kind: "error", text: formatApiError(err) });
    } finally {
      setHealthFixing(false);
    }
  };

  const handleHealthArchive = async (id: string) => {
    if (healthFixing) return;
    setHealthFixing(true);
    setHealthFixFeedback(null);
    try {
      const res = await api.graphHealthFix({ action: "archive", id });
      if (res.action === "archive") {
        setHealthFixFeedback({ kind: "ok", text: `Archived ${id} (${res.change_id})` });
      }
      if (selectedNodeId === id) selectNode(null);
      await Promise.all([loadGraph(), loadModeData()]);
    } catch (err: unknown) {
      setHealthFixFeedback({ kind: "error", text: formatApiError(err) });
    } finally {
      setHealthFixing(false);
    }
  };

  const handleHealthMergeDuplicate = async (keep: string, archive: string) => {
    if (healthFixing) return;
    setHealthFixing(true);
    setHealthFixFeedback(null);
    try {
      const res = await api.graphHealthFix({ action: "merge_duplicate", keep, archive });
      if (res.action === "merge_duplicate") {
        setHealthFixFeedback({
          kind: "ok",
          text: `Merged ${archive} into ${keep} (${res.archive_change_id})`,
        });
      }
      if (selectedNodeId === archive) selectNode(keep);
      await Promise.all([loadGraph(), loadModeData()]);
    } catch (err: unknown) {
      setHealthFixFeedback({ kind: "error", text: formatApiError(err) });
    } finally {
      setHealthFixing(false);
    }
  };

  const focusNodeOnCanvas = useCallback(
    (nodeId: string) => {
      selectNode(nodeId);
      controllerRef.current?.focusNode(nodeId);
    },
    [selectNode],
  );

  const toggleType = (type: string) => {
    setSelectedTypes((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type],
    );
  };

  const handleFindSubmit = (e: Event) => {
    e.preventDefault();
    const q = searchText.trim().toLowerCase();
    if (!q || visibleNodes.length === 0) return;
    const hit = visibleNodes.find(
      (n) => n.id.toLowerCase().includes(q) || (n.title ?? "").toLowerCase().includes(q),
    );
    if (hit) {
      focusNodeOnCanvas(hit.id);
    }
  };

  const sliderValue = asOfIndex === null ? Math.max(0, timeline.length - 1) : asOfIndex;
  const latestChange = timeline[timeline.length - 1];

  const timelineTicks = useMemo(() => buildTimelineTicks(timeline), [timeline]);

  const actorOptions = useMemo(() => {
    const ids = new Set<string>();
    for (const a of actors) ids.add(a.id);
    if (!agentSelfOnly) {
      ids.add("agent:anonymous");
    }
    return [...ids].sort((a, b) => a.localeCompare(b));
  }, [actors, agentSelfOnly]);

  const renderModePanel = () => {
    if (mode === "last-night") {
      if (!lastNightData && !modeError) {
        return (
          <div class="muted" style={{ fontSize: "12.5px" }}>
            Loading last night's sleep...
          </div>
        );
      }
      if (modeError) {
        return <div class="banner banner-error">{modeError}</div>;
      }
      if (!lastNightData?.sleep) {
        return (
          <div class="stack" style={{ gap: "8px" }} data-testid="graph-last-night-panel">
            <strong style={{ fontSize: "13.5px" }}>Last night</strong>
            <p class="muted" style={{ margin: 0, fontSize: "12.5px" }}>
              No committed sleep run yet. Once a sleeper consolidates the desk, its additions,
              updates, archives, and link changes appear here.
            </p>
          </div>
        );
      }
      const { sleep, summary, nodes: lnNodes, edges: lnEdges } = lastNightData;
      const shownNodes = lnNodes.slice(0, MAX_PANEL_ITEMS);
      const shownEdges = lnEdges.slice(0, 30);
      return (
        <div class="stack" style={{ gap: "12px" }} data-testid="graph-last-night-panel">
          <div>
            <div class="space-between">
              <strong style={{ fontSize: "13.5px" }}>Last night</strong>
              <span class="mono muted" style={{ fontSize: "11.5px" }}>
                {sleep.change_id}
              </span>
            </div>
            <div class="muted" style={{ fontSize: "11.5px", marginTop: "2px" }}>
              {sleep.ended_at ?? sleep.started_at}
            </div>
            {sleep.report_id && (
              <div style={{ marginTop: "6px" }}>
                <Link href={conceptHref(sleep.report_id)} class="btn btn-sm">
                  Open dream journal
                </Link>
              </div>
            )}
          </div>

          <div class="mode-stat-grid">
            <div class="mode-stat-pill">
              <span class="swatch" style={{ background: lastNightNodeColor("added", isDark) }} />
              <span>Added</span>
              <strong class="mono">{summary.added}</strong>
            </div>
            <div class="mode-stat-pill">
              <span class="swatch" style={{ background: lastNightNodeColor("updated", isDark) }} />
              <span>Updated</span>
              <strong class="mono">{summary.updated}</strong>
            </div>
            <div class="mode-stat-pill">
              <span class="swatch" style={{ background: lastNightNodeColor("archived", isDark) }} />
              <span>Archived</span>
              <strong class="mono">{summary.archived}</strong>
            </div>
            <div class="mode-stat-pill">
              <span
                class="swatch"
                style={{ background: lastNightNodeColor("salience_up", isDark) }}
              />
              <span>Boosted</span>
              <strong class="mono">{summary.salience_up}</strong>
            </div>
            <div class="mode-stat-pill">
              <span
                class="swatch"
                style={{ background: lastNightNodeColor("salience_down", isDark) }}
              />
              <span>Decayed</span>
              <strong class="mono">{summary.salience_down}</strong>
            </div>
            <div class="mode-stat-pill">
              <span class="swatch" style={{ background: LAST_NIGHT_EDGE_COLORS.retyped }} />
              <span>Links</span>
              <strong class="mono">{summary.links_changed}</strong>
            </div>
          </div>

          <div class="stack" style={{ gap: "6px" }}>
            <div class="explore-section-title" style={{ marginBottom: 0 }}>
              Changed concepts ({lastNightData.total_nodes})
            </div>
            {shownNodes.length === 0 ? (
              <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                No visible concept changes in this sleep.
              </p>
            ) : (
              <div class="mode-item-list">
                {shownNodes.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    class="mode-list-row"
                    onClick={() => focusNodeOnCanvas(item.id)}
                  >
                    <span
                      class="swatch"
                      style={{ background: lastNightNodeColor(item.action, isDark) }}
                    />
                    <span class="mode-list-main">
                      <span class="mode-list-title">{item.title ?? item.id}</span>
                      <span class="mono muted mode-list-sub">{item.id}</span>
                    </span>
                    <span class="badge mode-badge-compact">
                      {LAST_NIGHT_ACTION_LABELS[item.action]}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {lastNightData.total_nodes > MAX_PANEL_ITEMS && (
              <div class="muted" style={{ fontSize: "11px" }}>
                Showing first {MAX_PANEL_ITEMS} of {lastNightData.total_nodes.toLocaleString()}.
              </div>
            )}
          </div>

          {shownEdges.length > 0 && (
            <div class="stack" style={{ gap: "6px" }}>
              <div class="explore-section-title" style={{ marginBottom: 0 }}>
                Changed links ({lnEdges.length})
              </div>
              <div class="mode-item-list">
                {shownEdges.map((edge) => (
                  <div key={`${edge.source}->${edge.target}`} class="mode-edge-row">
                    <span
                      class="mono mode-list-sub"
                      style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                    >
                      {edge.source} → {edge.target}
                    </span>
                    <span class="badge mode-badge-compact">{edge.action}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      );
    }

    if (mode === "health") {
      if (modeLoading && !healthData) {
        return (
          <div class="muted" style={{ fontSize: "12.5px" }}>
            Analyzing graph health...
          </div>
        );
      }
      if (modeError) {
        return <div class="banner banner-error">{modeError}</div>;
      }
      if (!healthData) return null;
      const { summary, orphans, islands, duplicates } = healthData;
      const shownOrphans = orphans.slice(0, MAX_PANEL_ITEMS);
      const shownIslands = islands.slice(0, MAX_PANEL_ITEMS);
      const shownDuplicates = duplicates.slice(0, MAX_PANEL_ITEMS);

      return (
        <div class="stack" style={{ gap: "12px" }} data-testid="graph-health-panel">
          <div>
            <strong style={{ fontSize: "13.5px" }}>Graph health</strong>
            <div class="muted" style={{ fontSize: "11.5px", marginTop: "2px" }}>
              {summary.total_nodes.toLocaleString()} visible concepts analyzed
            </div>
          </div>

          {healthFixFeedback && (
            <div
              class={`banner ${healthFixFeedback.kind === "error" ? "banner-error" : "banner-info"}`}
              data-testid="health-fix-feedback"
              style={{ fontSize: "12px", padding: "7px 10px" }}
            >
              {healthFixFeedback.text}
            </div>
          )}

          <div class="mode-tabs" role="tablist" aria-label="Health issue categories">
            <button
              type="button"
              role="tab"
              aria-selected={healthTab === "orphans"}
              class={`mode-tab${healthTab === "orphans" ? " active" : ""}`}
              data-testid="health-tab-orphans"
              onClick={() => setHealthTab("orphans")}
            >
              Orphans <span class="mono">{summary.orphan_count}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={healthTab === "islands"}
              class={`mode-tab${healthTab === "islands" ? " active" : ""}`}
              data-testid="health-tab-islands"
              onClick={() => setHealthTab("islands")}
            >
              Islands <span class="mono">{summary.island_count}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={healthTab === "duplicates"}
              class={`mode-tab${healthTab === "duplicates" ? " active" : ""}`}
              data-testid="health-tab-duplicates"
              onClick={() => setHealthTab("duplicates")}
            >
              Dupes <span class="mono">{summary.duplicate_count}</span>
            </button>
          </div>

          {healthLinkSource && !readOnly && (
            <form
              class="health-link-form"
              data-testid="health-link-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handleHealthLink(healthLinkSource, healthLinkTarget);
              }}
            >
              <div class="space-between">
                <span style={{ fontSize: "11.5px", fontWeight: 500 }}>
                  Link <span class="mono">{healthLinkSource}</span> to:
                </span>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  style={{ padding: "1px 6px", fontSize: "11px" }}
                  onClick={() => {
                    setHealthLinkSource(null);
                    setHealthLinkTarget("");
                  }}
                >
                  Cancel
                </button>
              </div>
              <input
                type="text"
                class="input"
                list="health-link-target-list"
                placeholder="Target concept id (e.g. company/pricing)"
                aria-label="Target concept id"
                value={healthLinkTarget}
                onInput={(e) => setHealthLinkTarget(e.currentTarget.value)}
                disabled={healthFixing}
              />
              <datalist id="health-link-target-list">
                {linkTargetSuggestions.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title ?? n.id}
                  </option>
                ))}
              </datalist>
              <button
                type="submit"
                class="btn btn-primary btn-sm"
                disabled={healthFixing || healthLinkTarget.trim() === ""}
              >
                {healthFixing ? "Linking..." : "Apply link"}
              </button>
            </form>
          )}

          {healthTab === "orphans" && (
            <div class="stack" style={{ gap: "6px" }}>
              {shownOrphans.length === 0 ? (
                <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                  No orphan concepts found.
                </p>
              ) : (
                <div class="mode-item-list">
                  {shownOrphans.map((item) => (
                    <div key={item.id} class="health-card" data-testid={`health-orphan-${item.id}`}>
                      <button
                        type="button"
                        class="mode-list-row"
                        style={{ padding: 0, border: "none", background: "transparent" }}
                        onClick={() => focusNodeOnCanvas(item.id)}
                      >
                        <span
                          class="swatch"
                          style={{ background: healthOverlayColors(isDark).orphan }}
                        />
                        <span class="mode-list-main">
                          <span class="mode-list-title">{item.title ?? item.id}</span>
                          <span class="mono muted mode-list-sub">
                            {item.id} · {item.reads} reads
                          </span>
                        </span>
                      </button>
                      {!readOnly && (
                        <div class="row" style={{ gap: "6px", marginTop: "6px" }}>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={healthFixing}
                            onClick={() => {
                              setHealthLinkSource(item.id);
                              setHealthLinkTarget(linkTargetSuggestions[0]?.id ?? "");
                            }}
                          >
                            Link to...
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={healthFixing}
                            onClick={() => void handleHealthArchive(item.id)}
                          >
                            Archive
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {summary.orphan_count > MAX_PANEL_ITEMS && (
                <div class="muted" style={{ fontSize: "11px" }}>
                  Showing first {MAX_PANEL_ITEMS} of {summary.orphan_count.toLocaleString()}.
                </div>
              )}
            </div>
          )}

          {healthTab === "islands" && (
            <div class="stack" style={{ gap: "6px" }}>
              {shownIslands.length === 0 ? (
                <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                  No small disconnected islands found.
                </p>
              ) : (
                <div class="mode-item-list">
                  {shownIslands.map((isl) => (
                    <div key={isl.id} class="health-card">
                      <div class="space-between" style={{ marginBottom: "4px" }}>
                        <span class="row" style={{ gap: "6px" }}>
                          <span
                            class="swatch"
                            style={{ background: healthOverlayColors(isDark).island }}
                          />
                          <strong style={{ fontSize: "12px" }}>{isl.size} concepts</strong>
                        </span>
                        {!readOnly && isl.nodes[0] && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={healthFixing}
                            onClick={() => {
                              setHealthLinkSource(isl.nodes[0]?.id ?? null);
                              setHealthLinkTarget(linkTargetSuggestions[0]?.id ?? "");
                            }}
                          >
                            Link to...
                          </button>
                        )}
                      </div>
                      <div class="stack" style={{ gap: "3px" }}>
                        {isl.nodes.map((n) => (
                          <button
                            key={n.id}
                            type="button"
                            class="mode-pill-link"
                            onClick={() => focusNodeOnCanvas(n.id)}
                          >
                            <span class="mono">{n.id}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {summary.island_count > MAX_PANEL_ITEMS && (
                <div class="muted" style={{ fontSize: "11px" }}>
                  Showing first {MAX_PANEL_ITEMS} of {summary.island_count.toLocaleString()}.
                </div>
              )}
            </div>
          )}

          {healthTab === "duplicates" && (
            <div class="stack" style={{ gap: "6px" }}>
              {shownDuplicates.length === 0 ? (
                <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                  No duplicate candidates detected.
                </p>
              ) : (
                <div class="mode-item-list">
                  {shownDuplicates.map((dup) => (
                    <div key={`${dup.a}|${dup.b}`} class="health-card">
                      <div class="space-between" style={{ marginBottom: "4px" }}>
                        <span class="badge mode-badge-compact">{dup.reason.replace("_", " ")}</span>
                        <span class="mono muted" style={{ fontSize: "11px" }}>
                          {Math.round(dup.similarity * 100)}%
                        </span>
                      </div>
                      <div class="stack" style={{ gap: "3px" }}>
                        <button
                          type="button"
                          class="mode-pill-link"
                          onClick={() => focusNodeOnCanvas(dup.a)}
                        >
                          <span class="mono">{dup.a}</span>
                        </button>
                        <button
                          type="button"
                          class="mode-pill-link"
                          onClick={() => focusNodeOnCanvas(dup.b)}
                        >
                          <span class="mono">{dup.b}</span>
                        </button>
                      </div>
                      {!readOnly && (
                        <div class="row" style={{ gap: "6px", marginTop: "6px" }}>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={healthFixing}
                            onClick={() => void handleHealthMergeDuplicate(dup.a, dup.b)}
                          >
                            Merge duplicate
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {summary.duplicate_count > MAX_PANEL_ITEMS && (
                <div class="muted" style={{ fontSize: "11px" }}>
                  Showing first {MAX_PANEL_ITEMS} of {summary.duplicate_count.toLocaleString()}.
                </div>
              )}
            </div>
          )}
        </div>
      );
    }

    if (mode === "agent-view") {
      if (readOnly) {
        return (
          <div class="stack" style={{ gap: "8px" }} data-testid="graph-agent-view-panel">
            <strong style={{ fontSize: "13.5px" }}>Agent view</strong>
            <p class="muted" style={{ margin: 0, fontSize: "12.5px" }}>
              Sign in with an actor token to inspect path-prefix ACL visibility across the graph.
            </p>
          </div>
        );
      }
      if (modeLoading && !agentViewData) {
        return (
          <div class="muted" style={{ fontSize: "12.5px" }}>
            Loading agent ACL view...
          </div>
        );
      }
      if (modeError) {
        return <div class="banner banner-error">{modeError}</div>;
      }
      if (!agentViewData) return null;
      const { summary, rules, nodes: avNodes } = agentViewData;
      const shownNodes = avNodes.slice(0, MAX_PANEL_ITEMS);

      return (
        <div class="stack" style={{ gap: "12px" }} data-testid="graph-agent-view-panel">
          <div>
            <strong style={{ fontSize: "13.5px" }}>Agent view</strong>
            <div class="mono muted" style={{ fontSize: "11.5px", marginTop: "2px" }}>
              {agentViewData.actor}
            </div>
          </div>

          {!agentSelfOnly && (
            <div>
              <label
                for="graph-agent-actor-select"
                class="explore-section-title"
                style={{ display: "block" }}
              >
                Inspect actor
              </label>
              <select
                id="graph-agent-actor-select"
                class="select"
                value={agentActor}
                onChange={(e) => setAgentActor(e.currentTarget.value)}
              >
                <option value="">My own view</option>
                {actorOptions.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div class="mode-stat-grid">
            <div class="mode-stat-pill">
              <span
                class="swatch"
                style={{
                  background: isDark
                    ? AGENT_ACCESS_COLORS.write.dark
                    : AGENT_ACCESS_COLORS.write.light,
                }}
              />
              <span>Write</span>
              <strong class="mono" data-testid="agent-view-write-count">
                {summary.write_count}
              </strong>
            </div>
            <div class="mode-stat-pill">
              <span
                class="swatch"
                style={{
                  background: isDark
                    ? AGENT_ACCESS_COLORS.read.dark
                    : AGENT_ACCESS_COLORS.read.light,
                }}
              />
              <span>Read</span>
              <strong class="mono" data-testid="agent-view-read-count">
                {summary.read_count}
              </strong>
            </div>
            <div class="mode-stat-pill">
              <span
                class="swatch"
                style={{
                  background: isDark
                    ? AGENT_ACCESS_COLORS.none.dark
                    : AGENT_ACCESS_COLORS.none.light,
                }}
              />
              <span>Hidden</span>
              <strong class="mono" data-testid="agent-view-none-count">
                {summary.none_count}
              </strong>
            </div>
          </div>

          <div class="stack" style={{ gap: "6px" }}>
            <div class="explore-section-title" style={{ marginBottom: 0 }}>
              ACL rules ({rules.length})
            </div>
            {rules.length === 0 ? (
              <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                {agentViewData.actor === "agent:anonymous"
                  ? "Default public-read access (published concepts readable, drafts hidden)."
                  : "No restrictive rules — full write access."}
              </p>
            ) : (
              <div class="mode-item-list">
                {rules.map((r) => (
                  <div key={`${r.actor}:${r.prefix}`} class="mode-edge-row">
                    <span class="mono" style={{ fontSize: "11.5px" }}>
                      {r.prefix === "" ? "(root)" : r.prefix}
                    </span>
                    <span class="badge mode-badge-compact">{r.access}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div class="stack" style={{ gap: "6px" }}>
            <div class="explore-section-title" style={{ marginBottom: 0 }}>
              Concepts ({summary.total_nodes})
            </div>
            <div class="mode-item-list">
              {shownNodes.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  class="mode-list-row"
                  onClick={() => focusNodeOnCanvas(n.id)}
                >
                  <span
                    class="swatch"
                    style={{
                      background: isDark
                        ? AGENT_ACCESS_COLORS[n.access].dark
                        : AGENT_ACCESS_COLORS[n.access].light,
                    }}
                  />
                  <span class="mode-list-main">
                    <span class="mode-list-title">{n.title ?? n.id}</span>
                    <span class="mono muted mode-list-sub">{n.id}</span>
                  </span>
                  <span class="badge mode-badge-compact">{n.access}</span>
                </button>
              ))}
            </div>
            {summary.total_nodes > MAX_PANEL_ITEMS && (
              <div class="muted" style={{ fontSize: "11px" }}>
                Showing first {MAX_PANEL_ITEMS} of {summary.total_nodes.toLocaleString()}.
              </div>
            )}
          </div>
        </div>
      );
    }

    if (mode === "heat") {
      if (modeLoading && !heatData) {
        return (
          <div class="muted" style={{ fontSize: "12.5px" }}>
            Computing usage heat...
          </div>
        );
      }
      if (modeError) {
        return <div class="banner banner-error">{modeError}</div>;
      }
      if (!heatData) return null;
      const shownNodes = heatData.nodes.slice(0, MAX_PANEL_ITEMS);

      return (
        <div class="stack" style={{ gap: "12px" }} data-testid="graph-heat-panel">
          <div>
            <strong style={{ fontSize: "13.5px" }}>Usage heat</strong>
            <div class="muted" style={{ fontSize: "11.5px", marginTop: "2px" }}>
              {heatData.total_nodes.toLocaleString()} concepts · peak score {heatData.max_raw}
            </div>
          </div>

          <div class="mode-tabs" role="toolbar" aria-label="Usage heat window">
            {HEAT_WINDOW_OPTIONS.map((w) => (
              <button
                key={w.id}
                type="button"
                class={`mode-tab${heatWindow === w.id ? " active" : ""}`}
                data-testid={`heat-window-${w.id}`}
                onClick={() => setHeatWindow(w.id)}
              >
                {w.label}
              </button>
            ))}
          </div>

          <div class="heat-legend-bar" aria-hidden="true">
            <span class="muted" style={{ fontSize: "11px" }}>
              Cold
            </span>
            <div
              class="heat-gradient"
              style={{
                background: `linear-gradient(90deg, ${heatColor(0, isDark)}, ${heatColor(0.35, isDark)}, ${heatColor(0.7, isDark)}, ${heatColor(1, isDark)})`,
              }}
            />
            <span class="muted" style={{ fontSize: "11px" }}>
              Hot
            </span>
          </div>

          <div class="stack" style={{ gap: "6px" }}>
            <div class="explore-section-title" style={{ marginBottom: 0 }}>
              Hottest concepts
            </div>
            {shownNodes.length === 0 ? (
              <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                No concepts match current filters.
              </p>
            ) : (
              <div class="mode-item-list">
                {shownNodes.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    class="mode-list-row"
                    onClick={() => focusNodeOnCanvas(item.id)}
                  >
                    <span class="swatch" style={{ background: heatColor(item.heat, isDark) }} />
                    <span class="mode-list-main">
                      <span class="mode-list-title">{item.title ?? item.id}</span>
                      <span class="mono muted mode-list-sub">
                        {item.reads}r · {item.window_events}ev · {item.cited_by_tasks}t
                      </span>
                    </span>
                    <span class="mono" style={{ fontSize: "11.5px", fontWeight: 500 }}>
                      {Math.round(item.heat * 100)}%
                    </span>
                  </button>
                ))}
              </div>
            )}
            {heatData.total_nodes > MAX_PANEL_ITEMS && (
              <div class="muted" style={{ fontSize: "11px" }}>
                Showing first {MAX_PANEL_ITEMS} of {heatData.total_nodes.toLocaleString()}.
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div class="stack" style={{ gap: "8px", paddingTop: "8px" }}>
        <strong style={{ fontSize: "13.5px" }}>Concept inspector</strong>
        <p class="muted" style={{ margin: 0, fontSize: "12.5px" }}>
          Click any node on the graph to inspect its reads, incoming and outgoing links, or focus on
          its 2-hop neighborhood.
        </p>
        <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
          Double-click a node to open the concept directly.
        </p>
      </div>
    );
  };

  const hiddenBranchCount = useMemo(() => {
    let count = 0;
    for (const leaf of filterTree.allLeafKeys) {
      if (excludedKeys.has(leaf)) count += 1;
    }
    count += selectedTypes.length;
    if (!readOnly && !showDrafts) count += 1;
    if (!showOrphans) count += 1;
    return count;
  }, [
    filterTree.allLeafKeys,
    excludedKeys,
    selectedTypes.length,
    readOnly,
    showDrafts,
    showOrphans,
  ]);

  const showFilterPanel = !isMobile || mobileFiltersOpen;
  const totalLoadedNodes = data?.nodes.length ?? 0;
  const visibleNodeCount = graph ? graph.order : 0;
  const isFilteredSubset = totalLoadedNodes > 0 && visibleNodeCount < totalLoadedNodes;
  const truncatedNotice = data?.truncated
    ? `Showing ${data.nodes.length.toLocaleString()} of ${data.total_nodes.toLocaleString()} nodes — counts reflect loaded nodes`
    : undefined;

  const renderColorByControl = (compact: boolean) =>
    hasProjects ? (
      <div
        class={`graph-color-by-wrap${compact ? " is-compact" : ""}`}
        data-testid="graph-color-by"
      >
        {!compact && <span class="graph-color-by-label">Color by</span>}
        {/* biome-ignore lint/a11y/useSemanticElements: segmented toggle group uses role="group" with aria-pressed buttons */}
        <div class="segmented graph-color-by-seg" role="group" aria-label="Color by">
          <button
            type="button"
            class={`segmented-item${effectiveColorBy === "project" ? " active" : ""}`}
            data-testid="graph-color-by-project"
            aria-pressed={effectiveColorBy === "project"}
            onClick={() => setColorByPreference("project")}
          >
            Project
          </button>
          <button
            type="button"
            class={`segmented-item${effectiveColorBy === "folder" ? " active" : ""}`}
            data-testid="graph-color-by-folder"
            aria-pressed={effectiveColorBy === "folder"}
            onClick={() => setColorByPreference("folder")}
          >
            Folder
          </button>
        </div>
      </div>
    ) : null;

  return (
    <div class="explore-page">
      <TopBar
        breadcrumbs={
          centerNodeId
            ? [
                { label: "Knowledge", href: "/" },
                { label: "Graph", href: "/graph" },
                { label: centerNodeId },
              ]
            : [{ label: "Knowledge", href: "/" }, { label: "Graph" }]
        }
        actions={
          <>
            {centerNodeId && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  setCenterNodeId(undefined);
                  navigateTo(graphHref({ mode }), true);
                }}
              >
                Full desk graph
              </button>
            )}
            {!isMobile && renderColorByControl(false)}
            {!isMobile && (
              <div class="segmented" role="toolbar" aria-label="Graph modes">
                {GRAPH_MODES.map((m) => {
                  const disabled = m.id === "agent-view" && readOnly;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      class={`segmented-item${mode === m.id ? " active" : ""}`}
                      data-testid={`graph-mode-${m.id}`}
                      aria-pressed={mode === m.id}
                      disabled={disabled}
                      title={
                        disabled ? "Sign in with an actor token to inspect Agent view" : undefined
                      }
                      onClick={() => switchMode(m.id)}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        }
      />

      {isMobile && (
        <div class="graph-mobile-bar" data-testid="graph-mobile-bar">
          <select
            class="select graph-mobile-mode-select"
            aria-label="Graph view mode"
            value={mode}
            onChange={(e) => switchMode(e.currentTarget.value as GraphMode)}
          >
            {GRAPH_MODES.map((m) => (
              <option key={m.id} value={m.id} disabled={m.id === "agent-view" && readOnly}>
                {m.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            class="btn graph-mobile-filters-btn"
            data-testid="graph-mobile-filters-toggle"
            aria-expanded={mobileFiltersOpen}
            onClick={() => setMobileFiltersOpen((v) => !v)}
          >
            {hiddenBranchCount > 0 ? `Filters · ${hiddenBranchCount} hidden` : "Filters"}
          </button>
          {renderColorByControl(true)}
        </div>
      )}

      <div class="explore-shell">
        {/* Left filter panel (collapsible on mobile <= 860px) */}
        {showFilterPanel && (
          <aside
            class={`explore-sidebar${isMobile ? " explore-sidebar-mobile" : ""}`}
            aria-label="Graph filters"
          >
            {error && (
              <div style={{ padding: "12px 14px 0" }}>
                <div class="banner banner-error">{error}</div>
              </div>
            )}

            <GraphFilterTree
              roots={filterTree.roots}
              allLeafKeys={filterTree.allLeafKeys}
              excludedKeys={excludedKeys}
              expandedKeys={effectiveExpandedKeys}
              resolveColor={resolveTreeColor}
              onChangeExcluded={setExcludedKeys}
              onToggleExpanded={handleToggleExpanded}
              {...(truncatedNotice ? { truncatedNotice } : {})}
            />

            <div class="explore-controls-scroll">
              <div>
                <label
                  for="explore-size-by"
                  class="explore-section-title"
                  style={{ display: "block" }}
                >
                  Size by
                </label>
                <select
                  id="explore-size-by"
                  class="select"
                  value={sizeBy}
                  onChange={(e) => setSizeBy(e.currentTarget.value as GraphSizeMetric)}
                >
                  <option value="reads">Reads</option>
                  <option value="degree">Degree (links)</option>
                </select>
              </div>

              <div>
                <div class="explore-section-title">Show</div>
                <div class="show-check-list">
                  <label class="show-check-row">
                    <input
                      type="checkbox"
                      checked={showTasksChecked}
                      onChange={(e) => handleToggleShowTasks(e.currentTarget.checked)}
                    />
                    <span>Tasks linking to knowledge</span>
                  </label>
                  {!readOnly && (
                    <label class="show-check-row">
                      <input
                        type="checkbox"
                        checked={showDrafts}
                        onChange={(e) => setShowDrafts(e.currentTarget.checked)}
                      />
                      <span>Drafts</span>
                    </label>
                  )}
                  <label class="show-check-row">
                    <input
                      type="checkbox"
                      checked={includeArchived}
                      onChange={(e) => setIncludeArchived(e.currentTarget.checked)}
                    />
                    <span>Archived</span>
                  </label>
                  <label class="show-check-row">
                    <input
                      type="checkbox"
                      checked={showOrphans}
                      onChange={(e) => setShowOrphans(e.currentTarget.checked)}
                    />
                    <span>Orphans</span>
                  </label>
                </div>
              </div>

              {(data?.types.length ?? 0) > 1 && (
                <div>
                  <div class="space-between" style={{ marginBottom: "8px" }}>
                    <span class="explore-section-title" style={{ marginBottom: 0 }}>
                      Types
                    </span>
                    {selectedTypes.length > 0 && (
                      <button
                        type="button"
                        class="btn btn-ghost btn-sm"
                        style={{ padding: "1px 6px", fontSize: "11px" }}
                        onClick={() => setSelectedTypes([])}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div class="row" style={{ gap: "5px" }}>
                    {(data?.types ?? []).map((type) => {
                      const active = selectedTypes.includes(type);
                      return (
                        <button
                          key={type}
                          type="button"
                          class={`filter-pill${active ? " active" : ""}`}
                          onClick={() => toggleType(type)}
                        >
                          {type}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div class="explore-legend-footer">
                {mode === "explore" && (
                  <>
                    <div>Node size: {sizeBy}</div>
                    <div>Line width: link weight</div>
                    <div>Dashed ring: orphan</div>
                  </>
                )}
                {mode === "last-night" && (
                  <>
                    <div>Emerald: added · Blue: updated</div>
                    <div>Amber/Rose: weight boosted/decayed</div>
                    <div>Slate: archived · Dim: untouched</div>
                  </>
                )}
                {mode === "health" && (
                  <>
                    <div>Amber ring: orphan</div>
                    <div>Violet: small island</div>
                    <div>Rose: duplicate candidate</div>
                  </>
                )}
                {mode === "agent-view" && (
                  <>
                    <div>Emerald: write access</div>
                    <div>Blue: read-only access</div>
                    <div>Muted red: hidden (none)</div>
                  </>
                )}
                {mode === "heat" && (
                  <>
                    <div>Color &amp; size: usage heat ({heatWindow})</div>
                    <div>Slate (cold) → Red (hot)</div>
                  </>
                )}
              </div>
            </div>
          </aside>
        )}

        {/* Center WebGL canvas + overlay + timeline */}
        <div class="explore-stage">
          <div class="explore-canvas-wrap">
            <div class="explore-overlay-top">
              <form class="explore-search-form" onSubmit={handleFindSubmit}>
                <span class="sidebar-search-icon" style={{ left: "10px", top: "9px" }}>
                  <IconSearch size={13} />
                </span>
                <input
                  id="explore-node-search"
                  class="explore-search-input"
                  type="search"
                  placeholder="Find a concept and center on it"
                  aria-label="Find a concept and center on it"
                  value={searchText}
                  onInput={(e) => setSearchText(e.currentTarget.value)}
                />
              </form>

              <div class="explore-stats-text">
                {loading && !graph ? (
                  "Loading..."
                ) : error && !graph ? (
                  "Graph unavailable"
                ) : (
                  <>
                    <span data-testid="explore-node-count">
                      {visibleNodeCount.toLocaleString()}
                    </span>
                    {isFilteredSubset ? ` / ${totalLoadedNodes.toLocaleString()}` : ""}{" "}
                    {visibleNodeCount === 1 && !isFilteredSubset ? "node" : "nodes"} ·{" "}
                    <span data-testid="explore-edge-count">
                      {graph ? graph.size.toLocaleString() : "0"}
                    </span>{" "}
                    {graph?.size === 1 ? "link" : "links"} · {orphanCount.toLocaleString()}{" "}
                    {orphanCount === 1 ? "orphan" : "orphans"}
                  </>
                )}
              </div>
            </div>

            {data?.truncated && (
              <div class="explore-truncation">
                <span>
                  Showing <strong>{data.nodes.length.toLocaleString()}</strong> of{" "}
                  <strong>{data.total_nodes.toLocaleString()}</strong> nodes.
                </span>
                {limit < Math.min(10_000, data.total_nodes) && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setLimit(Math.min(10_000, Math.max(5000, data.total_nodes)))}
                  >
                    Load up to {Math.min(10_000, Math.max(5000, data.total_nodes)).toLocaleString()}
                  </button>
                )}
              </div>
            )}

            {graph ? (
              <SigmaGraph
                graph={graph}
                preserveCamera={asOfIndex !== null || mode !== "explore"}
                renderLabels={graph.order <= 600}
                labelRenderedSizeThreshold={0}
                selectiveLabels={!centerNodeId}
                monoLabels
                selectedNodeId={selectedNodeId}
                highlightQuery={searchText}
                isDark={isDark}
                onClickNode={(nodeId) => selectNode(nodeId)}
                onDoubleClickNode={(nodeId) => navigateTo(conceptHref(nodeId))}
                onClickStage={() => selectNode(null)}
                onControllerReady={(ctrl) => {
                  controllerRef.current = ctrl;
                }}
              />
            ) : error && !loading ? (
              <div
                class="ld-loading-state-center"
                data-testid="explore-graph-error"
                style={{ padding: "64px 20px" }}
              >
                <div class="banner banner-error" role="alert">
                  Could not load the desk graph. {error}
                </div>
              </div>
            ) : (
              <div
                class="muted ld-loading-state ld-loading-state-center"
                style={{ padding: "64px 20px" }}
              >
                <TurningPages mode="loop" size={28} />
                <span>Loading desk graph...</span>
              </div>
            )}

            {mode === "explore" && graph && graph.order > 0 && (
              <section
                class="explore-graph-legend"
                data-testid="graph-legend"
                aria-label="Graph legend"
              >
                <span class="explore-graph-legend-item">
                  <span class="explore-graph-legend-shape is-concept" aria-hidden="true" />
                  <span>Concept</span>
                </span>
                {canvasLegend.hasVisibleTasks && (
                  <span class="explore-graph-legend-item">
                    <span class="explore-graph-legend-shape is-task" aria-hidden="true" />
                    <span>Task</span>
                  </span>
                )}
                {canvasLegend.items.map((item) => (
                  <span key={item.key} class="explore-graph-legend-item">
                    <span
                      class="graph-tree-dot"
                      style={{ background: item.color }}
                      aria-hidden="true"
                    />
                    <span class="mono">{item.label}</span>
                  </span>
                ))}
                {canvasLegend.overflowCount > 0 && (
                  <span class="explore-graph-legend-item muted">
                    +{canvasLegend.overflowCount} more
                  </span>
                )}
                {canvasLegend.showNoProject && (
                  <span class="explore-graph-legend-item">
                    <span
                      class="graph-tree-dot"
                      style={{ background: neutralColor }}
                      aria-hidden="true"
                    />
                    <span>No project</span>
                  </span>
                )}
              </section>
            )}

            <div class="explore-toolbar">
              <button
                type="button"
                class="btn btn-sm"
                title="Zoom in (+)"
                onClick={() => controllerRef.current?.zoomIn()}
              >
                +
              </button>
              <button
                type="button"
                class="btn btn-sm"
                title="Zoom out (−)"
                onClick={() => controllerRef.current?.zoomOut()}
              >
                −
              </button>
              <button
                type="button"
                class="btn btn-sm"
                title="Reset view (0)"
                onClick={() => controllerRef.current?.reset()}
              >
                Reset
              </button>
            </div>
          </div>

          {/* Bottom As of timeline slider */}
          <div class="timeline-bar" data-testid="explore-timeline">
            <button
              type="button"
              class={`timeline-play-btn${playing ? " active" : ""}`}
              disabled={timeline.length === 0}
              aria-label={playing ? "Pause history replay" : "Play history replay"}
              title={playing ? "Pause (Space)" : "Play (Space)"}
              onClick={handleTogglePlay}
            >
              {playing ? <IconPause /> : <IconPlay />}
            </button>

            <span class="timeline-label">As of</span>

            <div class="timeline-slider-wrap">
              <input
                type="range"
                aria-label="History timeline (as_of)"
                min={0}
                max={Math.max(0, timeline.length - 1)}
                value={sliderValue}
                disabled={timeline.length <= 1}
                onInput={(e) => {
                  setPlaying(false);
                  const idx = Number(e.currentTarget.value);
                  setAsOfIndex(idx >= timeline.length - 1 ? null : idx);
                }}
              />
              {timelineTicks.length > 0 && (
                <div class="timeline-ticks">
                  {timelineTicks.map((label, i) => (
                    <span key={`${label}-${i}`}>{label}</span>
                  ))}
                </div>
              )}
            </div>

            <div class="timeline-right">
              <span class="timeline-change-label">
                {activeChange ? activeChange.id : latestChange ? `now · ${latestChange.id}` : "now"}
              </span>

              <select
                aria-label="Replay speed"
                class="select timeline-speed-select"
                value={String(playSpeedMs)}
                onChange={(e) => setPlaySpeedMs(Number(e.currentTarget.value))}
              >
                <option value="1000">1×</option>
                <option value="500">2×</option>
                <option value="220">4×</option>
              </select>

              {asOfIndex !== null && (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setPlaying(false);
                    setAsOfIndex(null);
                  }}
                >
                  Latest
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Right inspector / mode panel */}
        <aside class="explore-inspector-pane">
          {selectedNode ? (
            <>
              {mode !== "explore" && (
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  style={{ alignSelf: "flex-start", padding: "2px 6px", fontSize: "11.5px" }}
                  onClick={() => selectNode(null)}
                >
                  ← Back to {GRAPH_MODES.find((m) => m.id === mode)?.label}
                </button>
              )}
              <div>
                <div class="row" style={{ gap: "7px", marginBottom: "6px" }}>
                  <span
                    class="swatch"
                    style={{
                      background: resolveNodeColor(selectedNode),
                    }}
                  />
                  <span class="badge badge-policy">{selectedNode.type}</span>
                  {selectedNode.status !== "published" && (
                    <span class={`badge badge-${selectedNode.status}`}>{selectedNode.status}</span>
                  )}
                  {selectedNode.orphan && <span class="badge badge-warn">orphan</span>}
                </div>
                <h2 class="inspector-title">{selectedNode.title ?? selectedNode.id}</h2>
                <div class="mono muted" style={{ fontSize: "12px" }}>
                  {selectedNode.id}
                  {selectedVersion !== null ? ` · v${selectedVersion}` : ""}
                </div>
              </div>

              {selectedLastNightInfo && (
                <div class="mode-inspector-callout">
                  <span
                    class="swatch"
                    style={{
                      background: lastNightNodeColor(selectedLastNightInfo.action, isDark),
                    }}
                  />
                  <span>
                    Sleep action:{" "}
                    <strong>{LAST_NIGHT_ACTION_LABELS[selectedLastNightInfo.action]}</strong>
                    {selectedLastNightInfo.salience_delta !== undefined
                      ? ` (${selectedLastNightInfo.salience_delta > 0 ? "+" : ""}${selectedLastNightInfo.salience_delta})`
                      : ""}
                  </span>
                </div>
              )}

              {selectedAgentInfo && (
                <div class="mode-inspector-callout">
                  <span
                    class="swatch"
                    style={{
                      background: isDark
                        ? AGENT_ACCESS_COLORS[selectedAgentInfo.access].dark
                        : AGENT_ACCESS_COLORS[selectedAgentInfo.access].light,
                    }}
                  />
                  <span>
                    Access: <strong>{selectedAgentInfo.access}</strong>
                    {selectedAgentInfo.matched_prefix !== null
                      ? ` (rule: ${selectedAgentInfo.matched_prefix === "" ? "(root)" : selectedAgentInfo.matched_prefix})`
                      : ""}
                  </span>
                </div>
              )}

              {selectedHeatInfo && (
                <div class="mode-inspector-callout">
                  <span
                    class="swatch"
                    style={{ background: heatColor(selectedHeatInfo.heat, isDark) }}
                  />
                  <span>
                    Heat: <strong>{Math.round(selectedHeatInfo.heat * 100)}%</strong> ·{" "}
                    {selectedHeatInfo.window_events} events · {selectedHeatInfo.cited_by_tasks} task
                    citations
                  </span>
                </div>
              )}

              <div class="inspector-tile-grid">
                <div class="inspector-tile">
                  <div class="inspector-tile-label">Reads</div>
                  <div class="inspector-tile-value">{selectedNode.reads}</div>
                </div>
                <div class="inspector-tile">
                  <div class="inspector-tile-label">Links in</div>
                  <div class="inspector-tile-value">{selectedMetrics.linksIn}</div>
                </div>
                <div class="inspector-tile">
                  <div class="inspector-tile-label">Links out</div>
                  <div class="inspector-tile-value">{selectedMetrics.linksOut}</div>
                </div>
              </div>

              {selectedMetrics.strongest.length > 0 && (
                <div class="stack" style={{ gap: "8px" }}>
                  <div class="explore-section-title" style={{ marginBottom: 0 }}>
                    Strongest links
                  </div>
                  <div class="strongest-links-list">
                    {selectedMetrics.strongest.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        class="strongest-link-row"
                        onClick={() => focusNodeOnCanvas(item.id)}
                      >
                        <span class="strongest-link-id">{item.id}</span>
                        <span class="weight-bar-track">
                          <span
                            class="weight-bar-fill"
                            style={{ width: `${Math.round(Math.max(10, item.weight * 100))}%` }}
                          />
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div class="inspector-footer">
                <Link href={conceptHref(selectedNode.id)} class="btn btn-primary btn-block">
                  Open concept
                </Link>
                {centerNodeId === selectedNode.id ? (
                  <button
                    type="button"
                    class="btn btn-block"
                    onClick={() => {
                      setCenterNodeId(undefined);
                      navigateTo(
                        selectedNodeId
                          ? graphHref({ select: selectedNodeId, mode })
                          : graphHref({ mode }),
                        true,
                      );
                    }}
                  >
                    Full desk graph
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn btn-block"
                    onClick={() => {
                      setCenterNodeId(selectedNode.id);
                      setCenterDepth(2);
                      navigateTo(graphHref({ center: selectedNode.id, depth: 2, mode }), true);
                    }}
                  >
                    Local graph, 2 hops
                  </button>
                )}
              </div>
            </>
          ) : (
            renderModePanel()
          )}
        </aside>
      </div>
    </div>
  );
}
