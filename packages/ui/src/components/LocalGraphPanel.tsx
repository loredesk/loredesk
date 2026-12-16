import { useEffect, useMemo, useState } from "preact/hooks";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { buildLocalGraph } from "../lib/graph-layout.js";
import type { GraphOutput } from "../lib/types.js";
import { Link } from "./Link.js";
import { SigmaGraph } from "./SigmaGraph.js";
import { TurningPages } from "./TurningPages.js";

export interface LocalGraphPanelProps {
  api: ApiClient;
  conceptId: string;
  isDark?: boolean;
  onNavigate: (conceptId: string) => void;
}

export function LocalGraphPanel({
  api,
  conceptId,
  isDark = false,
  onNavigate,
}: LocalGraphPanelProps) {
  const [depth, setDepth] = useState<1 | 2>(1);
  const [data, setData] = useState<GraphOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .graph({ center: conceptId, depth, limit: 200 })
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: unknown) => {
        if (alive) setError(formatApiError(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [api, conceptId, depth]);

  const graph = useMemo(() => {
    if (!data) return null;
    return buildLocalGraph(data, conceptId, { compact: true, isDark });
  }, [data, conceptId, isDark]);

  return (
    <div class="card stack" style={{ gap: "8px", padding: "12px" }}>
      <div class="space-between">
        <strong>Local graph</strong>
        <div class="row" style={{ gap: "4px" }}>
          <button
            type="button"
            class={`btn btn-sm${depth === 1 ? " btn-primary" : ""}`}
            onClick={() => setDepth(1)}
          >
            1 hop
          </button>
          <button
            type="button"
            class={`btn btn-sm${depth === 2 ? " btn-primary" : ""}`}
            onClick={() => setDepth(2)}
          >
            2 hops
          </button>
        </div>
      </div>

      <div class={`local-graph-box${depth === 2 ? " local-graph-box-2hop" : ""}`}>
        {loading && !graph ? (
          <div class="muted ld-loading-state" style={{ padding: "12px", fontSize: "12px" }}>
            <TurningPages mode="loop" size={24} />
            <span>Loading local graph...</span>
          </div>
        ) : error ? (
          <div class="muted" style={{ padding: "12px", fontSize: "12px" }}>
            {error}
          </div>
        ) : graph ? (
          <SigmaGraph
            graph={graph}
            renderLabels
            compactLabels
            labelRenderedSizeThreshold={0}
            selectedNodeId={conceptId}
            dimUnmatched={false}
            isDark={isDark}
            onClickNode={(nodeId) => {
              if (nodeId !== conceptId) onNavigate(nodeId);
            }}
          />
        ) : null}
      </div>

      <div class="space-between muted" style={{ fontSize: "11px" }}>
        <span>
          {data
            ? `${data.nodes.length} ${data.nodes.length === 1 ? "node" : "nodes"} · ${data.edges.length} ${data.edges.length === 1 ? "link" : "links"}`
            : "—"}
        </span>
        <Link href="/graph">Open in Explore →</Link>
      </div>
    </div>
  );
}
