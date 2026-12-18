import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { IconPause, IconPlay, IconSearch } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { type SigmaCameraController, SigmaGraph } from "../components/SigmaGraph.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { buildTimelineTicks, folderLabel } from "../lib/format.js";
import {
  buildExploreGraph,
  buildFolderColorMap,
  buildLocalGraph,
  folderColor,
  type GraphSizeMetric,
} from "../lib/graph-layout.js";
import { conceptHref, graphHref, navigateTo } from "../lib/router.js";
import type { ChangeSummary, GraphNode, GraphOutput } from "../lib/types.js";

export interface ExploreGraphPageProps {
  api: ApiClient;
  isDark?: boolean;
  readOnly?: boolean;
  initialLimit?: number;
  initialAsOf?: string;
  initialCenter?: string;
  initialDepth?: number;
  initialSelect?: string;
}

const DEFAULT_LIMIT = 2000;

export function ExploreGraphPage({
  api,
  isDark = false,
  readOnly = false,
  initialLimit,
  initialAsOf,
  initialCenter,
  initialDepth,
  initialSelect,
}: ExploreGraphPageProps) {
  const [limit, setLimit] = useState<number>(initialLimit ?? DEFAULT_LIMIT);
  const [centerNodeId, setCenterNodeId] = useState<string | undefined>(initialCenter);
  const [centerDepth, setCenterDepth] = useState<number>(initialDepth ?? 2);

  // Filter state (folders are all checked by default; track unchecked ones)
  const [excludedFolders, setExcludedFolders] = useState<string[]>([]);
  const [selectedTypes, setSelectedTypes] = useState<string[]>([]);
  const [sizeBy, setSizeBy] = useState<GraphSizeMetric>("reads");
  const [showTasks, setShowTasks] = useState(true);
  const [showDrafts, setShowDrafts] = useState(!readOnly);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [showOrphans, setShowOrphans] = useState(true);
  const [searchText, setSearchText] = useState("");

  // Timeline & as_of replay state
  const [timeline, setTimeline] = useState<ChangeSummary[]>([]);
  const [asOfIndex, setAsOfIndex] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playSpeedMs, setPlaySpeedMs] = useState<number>(1000);

  // Graph data & selection
  const [data, setData] = useState<GraphOutput | null>(null);
  const [stableFolders, setStableFolders] = useState<string[]>([]);
  const [folderCounts, setFolderCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    initialSelect ?? initialCenter ?? null,
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);

  const controllerRef = useRef<SigmaCameraController | null>(null);
  const requestIdRef = useRef(0);
  const stableFoldersRef = useRef<string[]>([]);
  stableFoldersRef.current = stableFolders;

  const syncSelectInUrl = useCallback((nodeId: string | null) => {
    try {
      const url = new URL(window.location.href);
      if (nodeId) {
        url.searchParams.set("select", nodeId);
      } else {
        url.searchParams.delete("select");
      }
      const nextPath = `${url.pathname}${url.search}${url.hash}`;
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextPath !== currentPath) {
        window.history.replaceState(null, "", nextPath);
      }
    } catch {
      // Ignore in non-browser environments
    }
  }, []);

  const selectNode = useCallback(
    (nodeId: string | null) => {
      setSelectedNodeId(nodeId);
      syncSelectInUrl(nodeId);
    },
    [syncSelectInUrl],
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

  const includedFolders = useMemo(() => {
    if (excludedFolders.length === 0 || stableFolders.length === 0) return undefined;
    return stableFolders.filter((f) => !excludedFolders.includes(f));
  }, [excludedFolders, stableFolders]);

  const loadGraph = useCallback(async () => {
    const reqId = ++requestIdRef.current;
    // If user unchecked every single folder, display empty graph without querying unfiltered
    if (includedFolders !== undefined && includedFolders.length === 0) {
      setData((prev) =>
        prev
          ? { ...prev, nodes: [], edges: [], truncated: false }
          : {
              nodes: [],
              edges: [],
              truncated: false,
              total_nodes: 0,
              folders: stableFoldersRef.current,
              types: [],
              salience_ready: false,
            },
      );
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await api.graph({
        ...(centerNodeId ? { center: centerNodeId, depth: centerDepth } : {}),
        ...(activeAsOf ? { as_of: activeAsOf } : {}),
        ...(includedFolders && includedFolders.length > 0 ? { folders: includedFolders } : {}),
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
      // Update cached per-folder counts from returned nodes
      setFolderCounts((prev) => {
        const next = excludedFolders.length === 0 ? {} : { ...prev };
        const fresh: Record<string, number> = {};
        for (const n of res.nodes) {
          fresh[n.folder] = (fresh[n.folder] ?? 0) + 1;
        }
        for (const f of res.folders) {
          if (excludedFolders.length === 0 || !excludedFolders.includes(f)) {
            next[f] = fresh[f] ?? 0;
          }
        }
        return next;
      });
    } catch (err: unknown) {
      if (reqId !== requestIdRef.current) return;
      setError(formatApiError(err));
    } finally {
      if (reqId === requestIdRef.current) setLoading(false);
    }
  }, [
    api,
    centerNodeId,
    centerDepth,
    activeAsOf,
    includedFolders,
    selectedTypes,
    includeArchived,
    limit,
    excludedFolders,
  ]);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph]);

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
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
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

  const graph = useMemo(() => {
    if (!data) return null;
    if (centerNodeId) {
      const filtered: GraphOutput = {
        ...data,
        nodes: data.nodes.filter((n) => {
          if (!showOrphans && n.orphan) return false;
          if (!effectiveShowDrafts && n.status === "draft") return false;
          if (!showTasks && (n.folder === "tasks" || n.id.startsWith("tasks/"))) return false;
          return true;
        }),
      };
      return buildLocalGraph(filtered, centerNodeId, { labelMode: "id" });
    }
    return buildExploreGraph(data, {
      hideOrphans: !showOrphans,
      hideDrafts: !effectiveShowDrafts,
      hideTasks: !showTasks,
      sizeBy,
      stableFolders,
    });
  }, [data, centerNodeId, showOrphans, effectiveShowDrafts, showTasks, sizeBy, stableFolders]);

  const folderColorMap = useMemo(() => {
    const all = stableFolders.length > 0 ? stableFolders : (data?.folders ?? []);
    return buildFolderColorMap([...all, ...(data?.folders ?? [])]);
  }, [stableFolders, data]);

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

  const orphanCount = useMemo(() => (data ? data.nodes.filter((n) => n.orphan).length : 0), [data]);

  const toggleFolderChecked = (folder: string) => {
    setExcludedFolders((prev) =>
      prev.includes(folder) ? prev.filter((f) => f !== folder) : [...prev, folder],
    );
  };

  const toggleType = (type: string) => {
    setSelectedTypes((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type],
    );
  };

  const handleFindSubmit = (e: Event) => {
    e.preventDefault();
    const q = searchText.trim().toLowerCase();
    if (!q || !data) return;
    const hit = data.nodes.find(
      (n) => n.id.toLowerCase().includes(q) || (n.title ?? "").toLowerCase().includes(q),
    );
    if (hit) {
      selectNode(hit.id);
      controllerRef.current?.focusNode(hit.id);
    }
  };

  const sliderValue = asOfIndex === null ? Math.max(0, timeline.length - 1) : asOfIndex;
  const latestChange = timeline[timeline.length - 1];

  const timelineTicks = useMemo(() => buildTimelineTicks(timeline), [timeline]);

  const displayFolders = stableFolders.length > 0 ? stableFolders : (data?.folders ?? []);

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
                  navigateTo("/graph", true);
                }}
              >
                Full desk graph
              </button>
            )}
            <div class="segmented">
              <span class="segmented-item active">Explore</span>
            </div>
          </>
        }
      />

      <div class="explore-shell">
        {/* Left filter panel */}
        <aside class="explore-sidebar">
          {error && <div class="banner banner-error">{error}</div>}

          <div>
            <div class="space-between" style={{ marginBottom: "8px" }}>
              <span class="explore-section-title" style={{ marginBottom: 0 }}>
                Color by folder
              </span>
              {excludedFolders.length > 0 && (
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  style={{ padding: "1px 6px", fontSize: "11px" }}
                  onClick={() => setExcludedFolders([])}
                >
                  All
                </button>
              )}
            </div>
            <div class="folder-check-list">
              {displayFolders.map((folder) => {
                const checked = !excludedFolders.includes(folder);
                const count = folderCounts[folder];
                return (
                  <label key={folder} class="folder-check-row">
                    <span class="folder-check-left">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleFolderChecked(folder)}
                      />
                      <span
                        class="swatch"
                        style={{ background: folderColorMap.get(folder) ?? folderColor(folder) }}
                      />
                      <span class="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                        {folderLabel(folder)}
                      </span>
                    </span>
                    {count !== undefined && <span class="folder-check-count">{count}</span>}
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <label for="explore-size-by" class="explore-section-title" style={{ display: "block" }}>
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
                  checked={showTasks}
                  onChange={(e) => setShowTasks(e.currentTarget.checked)}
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
            <div>Node size: {sizeBy}</div>
            <div>Line width: link weight</div>
            <div>Dashed ring: orphan</div>
          </div>
        </aside>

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
                      {graph ? graph.order.toLocaleString() : "0"}
                    </span>{" "}
                    {graph?.order === 1 ? "concept" : "concepts"} ·{" "}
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
                preserveCamera={asOfIndex !== null}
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
                class="select"
                style={{ width: "auto", padding: "3px 6px", fontSize: "11.5px" }}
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

        {/* Right inspector panel */}
        <aside class="explore-inspector-pane">
          {selectedNode ? (
            <>
              <div>
                <div class="row" style={{ gap: "7px", marginBottom: "6px" }}>
                  <span
                    class="swatch"
                    style={{
                      background:
                        folderColorMap.get(selectedNode.folder) ?? folderColor(selectedNode.folder),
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
                        onClick={() => {
                          selectNode(item.id);
                          controllerRef.current?.focusNode(item.id);
                        }}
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
                        selectedNodeId ? graphHref({ select: selectedNodeId }) : "/graph",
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
                      navigateTo(graphHref({ center: selectedNode.id, depth: 2 }), true);
                    }}
                  >
                    Local graph, 2 hops
                  </button>
                )}
              </div>
            </>
          ) : (
            <div class="stack" style={{ gap: "8px", paddingTop: "8px" }}>
              <strong style={{ fontSize: "13.5px" }}>Concept inspector</strong>
              <p class="muted" style={{ margin: 0, fontSize: "12.5px" }}>
                Click any node on the graph to inspect its reads, incoming and outgoing links, or
                focus on its 2-hop neighborhood.
              </p>
              <p class="muted" style={{ margin: 0, fontSize: "12px" }}>
                Double-click a node to open the concept directly.
              </p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
