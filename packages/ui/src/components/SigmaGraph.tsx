import type Graph from "graphology";
import { useEffect, useRef, useState } from "preact/hooks";
import type Sigma from "sigma";
import type { SDFShape } from "sigma/rendering";
import {
  type LabelCandidate,
  type LabelVariant,
  placeGraphLabels,
  type SigmaEdgeAttributes,
  type SigmaNodeAttributes,
  wrapLabelText,
} from "../lib/graph-layout.js";

/**
 * Custom WebGL2 SDF shape for orphan nodes: renders a crisp 8-dash ring in the
 * node's folder color with zero extra draw calls.
 */
function sdfOrphanRing(): SDFShape {
  return {
    name: "orphan",
    glsl: `
float sdf_orphan(vec2 uv, float size) {
  float r = length(uv);
  float ring = abs(r - size * 0.72) - size * 0.24;
  float angle = atan(uv.y, uv.x) + 3.14159265;
  float seg = 0.78539816;
  float dash = (abs(mod(angle, seg) - seg * 0.5) - seg * 0.30) * max(r, size * 0.35);
  return max(ring, dash);
}
`,
    uniforms: [],
  };
}

interface CustomNodeState {
  isHoverNeighbor: boolean;
}

interface CustomGraphState {
  dimUnmatched: boolean;
  isDark: boolean;
  selectiveLabels: boolean;
  monoLabels: boolean;
  compactLabels: boolean;
}

type LoredeskSigma = Sigma<
  SigmaNodeAttributes,
  SigmaEdgeAttributes,
  Record<string, unknown>,
  CustomNodeState,
  Record<string, never>,
  CustomGraphState
>;

export interface SigmaCameraController {
  zoomIn(): void;
  zoomOut(): void;
  reset(): void;
  focusNode(nodeId: string): void;
  getSigma(): LoredeskSigma | null;
}

export interface SigmaGraphProps {
  graph: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>;
  /** Keep camera steady across graph updates (e.g., during as_of replay). */
  preserveCamera?: boolean;
  /** Render node labels by default (true for Local graph, auto-threshold for Explore). */
  renderLabels?: boolean;
  labelRenderedSizeThreshold?: number;
  /** When true, only render labels for nodes with `showLabel: true`, plus hovered/selected nodes and their neighbors. */
  selectiveLabels?: boolean;
  /** Render node labels in monospace font positioned below nodes (Explore graph style). */
  monoLabels?: boolean;
  /** Render collision-avoiding compact sans labels with wrapping, ellipsis fallback, and full-title hover tooltip (Local graph style). */
  compactLabels?: boolean;
  selectedNodeId?: string | null;
  highlightQuery?: string;
  /** Dim nodes/edges outside the highlighted selection/search set (default true). */
  dimUnmatched?: boolean;
  /** Dark theme flag for readable node labels, backdrops, and edges. */
  isDark?: boolean;
  onClickNode?: (nodeId: string) => void;
  onDoubleClickNode?: (nodeId: string) => void;
  onClickStage?: () => void;
  onControllerReady?: (controller: SigmaCameraController | null) => void;
}

const MONO_FONT_FAMILY =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const SANS_FONT_FAMILY =
  '"Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

function computeFittedCameraState(
  instance: LoredeskSigma,
  graph: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  monoLabels: boolean,
  compactLabels: boolean,
): { x: number; y: number; ratio: number; angle: number } {
  const fallback = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
  if (graph.order === 0) return fallback;

  const { width, height } = instance.getDimensions();
  if (width < 40 || height < 40) return fallback;

  const baseState = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  graph.forEachNode((_node, attrs) => {
    const pt = instance.graphToViewport({ x: attrs.x, y: attrs.y }, { cameraState: baseState });
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
    const r = Math.max(4, attrs.size);
    if (pt.x - r < minX) minX = pt.x - r;
    if (pt.x + r > maxX) maxX = pt.x + r;
    if (pt.y - r < minY) minY = pt.y - r;
    if (pt.y + r > maxY) maxY = pt.y + r;
  });

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return fallback;

  // Leave breathing room for labels around outer clusters/rings
  const isDenseCompact = compactLabels && graph.order > 8;
  const padLeft = monoLabels ? 72 : compactLabels ? (isDenseCompact ? 20 : 50) : 28;
  const padRight = monoLabels ? 72 : compactLabels ? (isDenseCompact ? 20 : 50) : 28;
  const padTop = monoLabels ? 66 : compactLabels ? (isDenseCompact ? 50 : 44) : 24;
  const padBottom = monoLabels ? 56 : compactLabels ? (isDenseCompact ? 36 : 44) : 28;

  const minAvail = compactLabels ? 80 : 120;
  const availW = Math.max(minAvail, width - padLeft - padRight);
  const availH = Math.max(minAvail, height - padTop - padBottom);
  const spanX = Math.max(24, maxX - minX);
  const spanY = Math.max(24, maxY - minY);

  const maxRatio = compactLabels ? 2.0 : 1.35;
  const ratio = Math.max(0.22, Math.min(maxRatio, Math.max(spanX / availW, spanY / availH)));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  const midFramed = instance.viewportToFramedGraph(
    { x: midX, y: midY },
    { cameraState: baseState },
  );

  const targetX = (padLeft + (width - padRight)) / 2;
  const targetY = (padTop + (height - padBottom)) / 2;
  const dx = targetX - width / 2;
  const dy = targetY - height / 2;
  const shifted = instance.viewportToFramedGraph(
    { x: width / 2 - dx, y: height / 2 - dy },
    { cameraState: { x: midFramed.x, y: midFramed.y, ratio, angle: 0 } },
  );

  if (!Number.isFinite(shifted.x) || !Number.isFinite(shifted.y)) return fallback;
  return { x: shifted.x, y: shifted.y, ratio, angle: 0 };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function SigmaGraph({
  graph,
  preserveCamera = false,
  renderLabels = true,
  labelRenderedSizeThreshold = 8,
  selectiveLabels = false,
  monoLabels = false,
  compactLabels = false,
  selectedNodeId = null,
  highlightQuery = "",
  dimUnmatched = true,
  isDark = false,
  onClickNode,
  onDoubleClickNode,
  onClickStage,
  onControllerReady,
}: SigmaGraphProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const sigmaRef = useRef<LoredeskSigma | null>(null);
  const latestGraphRef = useRef(graph);
  latestGraphRef.current = graph;
  const prevHighlightedRef = useRef<Set<string>>(new Set());
  const prevHighlightedEdgesRef = useRef<Set<string>>(new Set());
  const hoveredNodeRef = useRef<string | null>(null);
  const hoveredNeighborsRef = useRef<Set<string>>(new Set());
  const [readyTick, setReadyTick] = useState(0);
  const [webglError, setWebglError] = useState<string | null>(null);

  const clickNodeRef = useRef(onClickNode);
  clickNodeRef.current = onClickNode;
  const dblClickNodeRef = useRef(onDoubleClickNode);
  dblClickNodeRef.current = onDoubleClickNode;
  const clickStageRef = useRef(onClickStage);
  clickStageRef.current = onClickStage;
  const controllerReadyRef = useRef(onControllerReady);
  controllerReadyRef.current = onControllerReady;
  const dimUnmatchedRef = useRef(dimUnmatched);
  dimUnmatchedRef.current = dimUnmatched;
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const selectiveLabelsRef = useRef(selectiveLabels);
  selectiveLabelsRef.current = selectiveLabels;
  const monoLabelsRef = useRef(monoLabels);
  monoLabelsRef.current = monoLabels;
  const compactLabelsRef = useRef(compactLabels);
  compactLabelsRef.current = compactLabels;
  const renderLabelsRef = useRef(renderLabels);
  renderLabelsRef.current = renderLabels;
  const selectedNodeIdRef = useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;
  const highlightQueryRef = useRef(highlightQuery);
  highlightQueryRef.current = highlightQuery;

  const drawOverlayRef = useRef<() => void>(() => {});
  drawOverlayRef.current = () => {
    const canvas = overlayRef.current;
    const instance = sigmaRef.current;
    if (!canvas || !instance) return;

    const { width, height } = instance.getDimensions();
    if (width <= 0 || height <= 0) return;

    const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const isMono = monoLabelsRef.current;
    const isCompact = compactLabelsRef.current && !isMono;
    if (!isMono && !isCompact) return;

    const g = instance.getGraph();
    const dark = isDarkRef.current;
    const pageBg = dark ? "#0e0e12" : "#ffffff";
    const selId = selectedNodeIdRef.current;
    const hovId = hoveredNodeRef.current;

    // 1. Draw crisp concentric selection / hover ring matching design system
    const drawNodeRing = (nodeId: string, strong: boolean) => {
      if (!g.hasNode(nodeId)) return;
      const attrs = g.getNodeAttributes(nodeId);
      const pt = instance.graphToViewport({ x: attrs.x, y: attrs.y });
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
      const r = Math.max(4, instance.scaleSize(attrs.size));

      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r + (isCompact ? 1.4 : 2.5), 0, Math.PI * 2);
      ctx.strokeStyle = pageBg;
      ctx.lineWidth = isCompact ? 3.2 : 3;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r + (isCompact ? 3.8 : 4.8), 0, Math.PI * 2);
      ctx.strokeStyle = strong
        ? dark
          ? "#818cf8"
          : "#5b5bd6"
        : dark
          ? "rgba(242, 243, 247, 0.55)"
          : "rgba(22, 22, 29, 0.35)";
      ctx.lineWidth = strong ? (isCompact ? 2 : 2.5) : 1.5;
      ctx.stroke();
      ctx.restore();
    };

    if (selId && g.hasNode(selId)) drawNodeRing(selId, true);
    if (hovId && hovId !== selId && g.hasNode(hovId)) drawNodeRing(hovId, false);

    if (!renderLabelsRef.current || g.order === 0) return;

    if (isCompact) {
      const isDense = g.order > 8;
      const fontSize = isDense ? 9.5 : 10.5;
      const lineHeight = isDense ? 11.5 : 13;
      const regularFont = `500 ${fontSize}px ${SANS_FONT_FAMILY}`;
      const boldFont = `600 ${fontSize}px ${SANS_FONT_FAMILY}`;
      const hoverFont = `600 11px ${SANS_FONT_FAMILY}`;
      const hoverLineHeight = 14;

      let radialOrigin = { x: width / 2, y: height / 2 };
      if (selId && g.hasNode(selId)) {
        const centerAttrs = g.getNodeAttributes(selId);
        const centerPt = instance.graphToViewport({ x: centerAttrs.x, y: centerAttrs.y });
        if (Number.isFinite(centerPt.x) && Number.isFinite(centerPt.y)) {
          radialOrigin = centerPt;
        }
      }

      const selectedNeighbors = new Set<string>();
      if (selId && g.hasNode(selId)) {
        for (const neighbor of g.neighbors(selId)) {
          selectedNeighbors.add(neighbor);
        }
      }

      const measureForFont = (font: string) => {
        ctx.font = font;
        return (s: string) => ctx.measureText(s).width;
      };

      const buildCompactVariants = (
        text: string,
        font: string,
        lh: number,
        specs: ReadonlyArray<{ maxW: number; maxLines: number }>,
      ): LabelVariant[] => {
        const measure = measureForFont(font);
        const fullVariants: LabelVariant[] = [];
        const truncatedVariants: LabelVariant[] = [];
        const seen = new Set<string>();
        for (const spec of specs) {
          const wrapped = wrapLabelText(text, spec.maxW, spec.maxLines, measure);
          if (wrapped.lines.length === 0) continue;
          const key = wrapped.lines.join("\n");
          if (seen.has(key)) continue;
          seen.add(key);
          const variant: LabelVariant = {
            label: wrapped.lines.join(" "),
            lines: wrapped.lines,
            textWidth: wrapped.width,
            textHeight: wrapped.lines.length * lh,
            truncated: wrapped.truncated,
          };
          if (wrapped.truncated) {
            truncatedVariants.push(variant);
          } else {
            fullVariants.push(variant);
          }
        }
        // Prefer any untruncated wrap (fewest lines first) before falling back to ellipsis
        fullVariants.sort((a, b) => a.lines.length - b.lines.length);
        return [...fullVariants, ...truncatedVariants];
      };

      const candidates: LabelCandidate[] = [];
      const nodeObstacles: { id: string; x: number; y: number; radius: number }[] = [];

      g.forEachNode((nodeId, attrs) => {
        const isHovered = hovId === nodeId;
        const isSelected = selId === nodeId || Boolean(attrs.isCenter);
        const isHoverNeighbor = hoveredNeighborsRef.current.has(nodeId);
        const isRing1 = attrs.hop === 1 || selectedNeighbors.has(nodeId);

        const pt = instance.graphToViewport({ x: attrs.x, y: attrs.y });
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;

        const baseRadius = Math.max(4, instance.scaleSize(attrs.size));
        const renderedRadius = baseRadius + (isSelected ? 4.5 : isHovered ? 4 : 0);
        nodeObstacles.push({ id: nodeId, x: pt.x, y: pt.y, radius: renderedRadius });

        const fullLabel = attrs.label;
        const metric = attrs.size * 100 + attrs.degree * 10 + attrs.salience;
        let priority = metric;
        let force = false;
        let emphasized = false;

        if (isHovered) {
          priority = 10_000_000;
          force = true;
          emphasized = true;
        } else if (isSelected) {
          priority = 5_000_000;
          emphasized = true;
        } else if (isHoverNeighbor) {
          priority = 2_000_000 + metric;
        } else if (isRing1) {
          priority = 1_000_000 + metric;
        } else {
          priority = 100_000 + metric;
        }

        const font = isHovered ? hoverFont : emphasized ? boldFont : regularFont;
        const lh = isHovered ? hoverLineHeight : lineHeight;
        const maxHoverW = Math.max(120, width - 24);
        const specs = isHovered
          ? [{ maxW: maxHoverW, maxLines: 4 }]
          : isDense
            ? isSelected
              ? [
                  { maxW: 112, maxLines: 2 },
                  { maxW: 88, maxLines: 2 },
                  { maxW: 78, maxLines: 3 },
                  { maxW: 66, maxLines: 3 },
                  { maxW: 72, maxLines: 1 },
                ]
              : [
                  { maxW: 116, maxLines: 2 },
                  { maxW: 96, maxLines: 2 },
                  { maxW: 80, maxLines: 2 },
                  { maxW: 66, maxLines: 2 },
                  { maxW: 88, maxLines: 3 },
                  { maxW: 74, maxLines: 3 },
                  { maxW: 62, maxLines: 3 },
                  { maxW: 54, maxLines: 3 },
                  { maxW: 74, maxLines: 1 },
                  { maxW: 58, maxLines: 1 },
                ]
            : [
                { maxW: 126, maxLines: 2 },
                { maxW: 100, maxLines: 2 },
                { maxW: 82, maxLines: 2 },
                { maxW: 84, maxLines: 3 },
                { maxW: 78, maxLines: 1 },
              ];

        const variants = buildCompactVariants(fullLabel, font, lh, specs);
        const primary = variants[0];
        if (!primary) return;

        candidates.push({
          id: nodeId,
          label: primary.label,
          lines: primary.lines,
          variants,
          x: pt.x,
          y: pt.y,
          nodeRadius: renderedRadius,
          textWidth: primary.textWidth,
          textHeight: primary.textHeight,
          priority,
          allowOffset: true,
          radialOrigin,
          force,
          emphasized,
          muted: false,
          opacity: 1,
        });
      });

      const placed = placeGraphLabels(candidates, {
        viewportWidth: width,
        viewportHeight: height,
        edgePadding: { left: 6, right: 6, top: 6, bottom: 6 },
        gapX: isDense ? 3.5 : 5,
        gapY: isDense ? 2.5 : 4,
        padX: isDense ? 3 : 4,
        padY: isDense ? 1.5 : 2,
        nodeObstacles,
        nodeObstacleMargin: isDense ? 2.5 : 3,
        ownNodeMargin: 2,
      });

      const haloFill = dark ? "rgba(14, 14, 18, 0.88)" : "rgba(255, 255, 255, 0.92)";
      const haloStroke = dark ? "rgba(14, 14, 18, 0.96)" : "rgba(255, 255, 255, 0.96)";
      const hoverBg = dark ? "#15161e" : "#ffffff";
      const hoverBorder = dark ? "rgba(124, 124, 245, 0.42)" : "#dcdbf8";
      const textInk = dark ? "#f2f3f7" : "#16161d";

      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      for (let i = placed.length - 1; i >= 0; i--) {
        const item = placed[i];
        if (!item) continue;
        const isHoveredItem = item.id === hovId;
        const lines = item.lines && item.lines.length > 0 ? item.lines : [item.label];
        const lh = isHoveredItem ? hoverLineHeight : lineHeight;

        ctx.save();
        ctx.globalAlpha = item.opacity;
        ctx.font = isHoveredItem ? hoverFont : item.emphasized ? boldFont : regularFont;

        const extraPadX = isHoveredItem ? 3 : 0;
        const extraPadY = isHoveredItem ? 2 : 0;
        const bx = Math.max(3, item.box.left - extraPadX);
        const by = Math.max(3, item.box.top - extraPadY);
        const bw = Math.min(width - 6 - bx, item.box.right - item.box.left + extraPadX * 2);
        const bh = Math.min(height - 6 - by, item.box.bottom - item.box.top + extraPadY * 2);

        if (isHoveredItem) {
          drawRoundedRect(ctx, bx, by, bw, bh, 5);
          ctx.fillStyle = hoverBg;
          ctx.fill();
          ctx.strokeStyle = hoverBorder;
          ctx.lineWidth = 1;
          ctx.stroke();
        } else {
          drawRoundedRect(ctx, bx, by, bw, bh, 3.5);
          ctx.fillStyle = haloFill;
          ctx.fill();
        }

        const startY = by + bh / 2 - ((lines.length - 1) * lh) / 2;
        const centerX = bx + bw / 2;
        ctx.lineJoin = "round";
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = isHoveredItem ? hoverBg : haloStroke;
        ctx.fillStyle = textInk;
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
          const line = lines[lineIdx] ?? "";
          const ly = startY + lineIdx * lh;
          ctx.strokeText(line, centerX, ly);
          ctx.fillText(line, centerX, ly);
        }
        ctx.restore();
      }
      return;
    }

    // 2. Build priority-ordered label candidates: hovered > selected > neighbors > search > hubs
    const fontSize = 11.5;
    const lineHeight = 14;
    const regularFont = `500 ${fontSize}px ${MONO_FONT_FAMILY}`;
    const boldFont = `600 ${fontSize}px ${MONO_FONT_FAMILY}`;

    const selectedNeighbors = new Map<string, number>();
    if (selId && g.hasNode(selId)) {
      for (const edge of g.edges(selId)) {
        const edgeAttrs = g.getEdgeAttributes(edge);
        const other = g.opposite(selId, edge);
        if (other && other !== selId) {
          const prevW = selectedNeighbors.get(other) ?? 0;
          if (edgeAttrs.weight > prevW) selectedNeighbors.set(other, edgeAttrs.weight);
        }
      }
    }

    const query = highlightQueryRef.current.trim().toLowerCase();
    const hasHighlight = (selId !== null && g.hasNode(selId)) || query !== "";
    const cameraRatio = instance.getCamera().getState().ratio;
    const showAllOnZoom = !selectiveLabelsRef.current || cameraRatio < 0.72;

    const candidates: LabelCandidate[] = [];
    const nodeObstacles: { id: string; x: number; y: number; radius: number }[] = [];
    g.forEachNode((nodeId, attrs) => {
      const isHovered = hovId === nodeId;
      const isSelected = selId === nodeId;
      const isHoverNeighbor = hoveredNeighborsRef.current.has(nodeId);
      const selectedEdgeWeight = selectedNeighbors.get(nodeId);
      const isSelectedNeighbor = selectedEdgeWeight !== undefined;
      const isSearchMatch =
        query !== "" &&
        (nodeId.toLowerCase().includes(query) ||
          attrs.label.toLowerCase().includes(query) ||
          (attrs.title ?? "").toLowerCase().includes(query));

      const pt = instance.graphToViewport({ x: attrs.x, y: attrs.y });
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;

      const baseRadius = Math.max(4, instance.scaleSize(attrs.size));
      const renderedRadius = baseRadius + (isSelected ? 6 : isHovered ? 5 : 0);
      // Every visible node circle (including its selection/hover ring) is an obstacle for all labels
      nodeObstacles.push({ id: nodeId, x: pt.x, y: pt.y, radius: renderedRadius });

      const include =
        isHovered ||
        isSelected ||
        isHoverNeighbor ||
        isSelectedNeighbor ||
        isSearchMatch ||
        attrs.showLabel ||
        showAllOnZoom;
      if (!include) return;

      const metric = attrs.metricScore ?? attrs.size * 100 + attrs.degree * 10 + attrs.salience;
      let priority = metric;
      const allowOffset = true;
      let force = false;
      let emphasized = false;
      let muted = false;

      if (isHovered) {
        priority = 10_000_000;
        force = true;
        emphasized = true;
      } else if (isSelected) {
        priority = 5_000_000;
        emphasized = true;
      } else if (isHoverNeighbor) {
        priority = 2_000_000 + metric;
      } else if (isSelectedNeighbor) {
        priority = 1_000_000 + selectedEdgeWeight * 10_000 + metric;
      } else if (isSearchMatch) {
        priority = 500_000 + metric;
      } else if (attrs.showLabel) {
        priority = 100_000 + metric;
        if (dimUnmatchedRef.current && hasHighlight) {
          muted = true;
        }
      } else {
        priority = metric;
        if (dimUnmatchedRef.current && hasHighlight) {
          muted = true;
        }
      }

      ctx.font = emphasized ? boldFont : regularFont;
      const textWidth = ctx.measureText(attrs.label).width;

      candidates.push({
        id: nodeId,
        label: attrs.label,
        x: pt.x,
        y: pt.y,
        nodeRadius: renderedRadius,
        textWidth,
        textHeight: lineHeight,
        priority,
        allowOffset,
        force,
        emphasized,
        muted,
        opacity: 1,
      });
    });

    const placed = placeGraphLabels(candidates, {
      viewportWidth: width,
      viewportHeight: height,
      edgePadding: { left: 10, right: 10, top: 54, bottom: 20 },
      gapX: 8,
      gapY: 6,
      padX: 5,
      padY: 2,
      nodeObstacles,
    });

    // Draw lower-priority labels first so emphasized/hovered labels always sit cleanly on top
    const haloFill = dark ? "rgba(14, 14, 18, 0.88)" : "rgba(255, 255, 255, 0.90)";
    const haloStroke = dark ? "rgba(14, 14, 18, 0.96)" : "rgba(255, 255, 255, 0.96)";
    const hoverBorder = dark ? "rgba(255, 255, 255, 0.14)" : "#e2e2e8";
    const textInk = dark ? "#f2f3f7" : "#16161d";
    // Non-neighbor labels stay clearly readable (~75% contrast of normal text) instead of fading out
    const mutedTextInk = dark ? "#a6aabf" : "#4a4a55";

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (let i = placed.length - 1; i >= 0; i--) {
      const item = placed[i];
      if (!item) continue;
      ctx.save();
      ctx.globalAlpha = item.opacity;
      ctx.font = item.emphasized ? boldFont : regularFont;

      const bx = item.box.left;
      const by = item.box.top;
      const bw = item.box.right - item.box.left;
      const bh = item.box.bottom - item.box.top;

      // Subtle background halo pill in page bg colour
      drawRoundedRect(ctx, bx, by, bw, bh, 4);
      ctx.fillStyle = item.force && item.id === hovId ? pageBg : haloFill;
      ctx.fill();

      if (item.id === hovId) {
        ctx.strokeStyle = hoverBorder;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // Soft halo outline around glyphs for crisp contrast over edges
      ctx.lineJoin = "round";
      ctx.lineWidth = 3;
      ctx.strokeStyle = haloStroke;
      ctx.strokeText(item.label, item.textX, item.textY);

      ctx.fillStyle = item.muted ? mutedTextInk : textInk;
      ctx.fillText(item.label, item.textX, item.textY);
      ctx.restore();
    }
  };

  // Lazy-load Sigma WebGL2 bundle once per mounted container, then swap graphs via setGraph().
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    let disposed = false;
    let instance: LoredeskSigma | null = null;
    let resizeObserver: ResizeObserver | null = null;

    void Promise.all([import("sigma"), import("sigma/rendering")])
      .then(([sigmaMod, renderingMod]) => {
        if (disposed || !hostRef.current) return;
        const SigmaCtor = sigmaMod.default;
        const { DEFAULT_STYLES } = sigmaMod;
        const { sdfCircle } = renderingMod;
        const initialGraph = latestGraphRef.current;

        instance = new SigmaCtor<
          SigmaNodeAttributes,
          SigmaEdgeAttributes,
          Record<string, unknown>,
          CustomNodeState,
          Record<string, never>,
          CustomGraphState
        >(initialGraph, hostRef.current, {
          customNodeState: {
            isHoverNeighbor: false,
          },
          customGraphState: {
            dimUnmatched: dimUnmatchedRef.current,
            isDark: isDarkRef.current,
            selectiveLabels: selectiveLabelsRef.current,
            monoLabels: monoLabelsRef.current,
            compactLabels: compactLabelsRef.current,
          },
          primitives: {
            nodes: {
              shapes: [sdfCircle(), sdfOrphanRing()],
            },
          },
          styles: {
            nodes: {
              ...DEFAULT_STYLES.nodes,
              cursor: "pointer",
              shape: { attribute: "shape", defaultValue: "circle" },
              labelColor: (_attrs, _state, graphState) =>
                graphState.isDark ? "#f2f3f7" : "#16161d",
              labelFont: (_attrs, _state, graphState) =>
                graphState.monoLabels ? MONO_FONT_FAMILY : SANS_FONT_FAMILY,
              labelSize: (_attrs, _state, graphState) => (graphState.monoLabels ? 11.5 : 12),
              labelPosition: (_attrs, _state, graphState) =>
                graphState.monoLabels ? "below" : "right",
              labelVisibility: (attrs, state, graphState) => {
                if (graphState.monoLabels || graphState.compactLabels) return "hidden";
                if (state.isHovered || state.isHighlighted || state.isHoverNeighbor) {
                  return "visible";
                }
                if (graphState.selectiveLabels) {
                  return attrs.showLabel ? "auto" : "hidden";
                }
                return "auto";
              },
              backdropVisibility: (_attrs, state, graphState) =>
                !graphState.monoLabels && !graphState.compactLabels && state.isHovered
                  ? "visible"
                  : "hidden",
              backdropColor: (_attrs, _state, graphState) =>
                graphState.isDark ? "#15161e" : "#ffffff",
              backdropBorderColor: (_attrs, _state, graphState) =>
                graphState.isDark ? "rgba(255, 255, 255, 0.12)" : "#e6e6eb",
              depth: (_attrs, state) =>
                state.isHovered || state.isHighlighted ? "topNodes" : "nodes",
              opacity: (_attrs, state, graphState) =>
                graphState.dimUnmatched &&
                graphState.hasHighlighted &&
                !state.isHighlighted &&
                !state.isHovered
                  ? 0.6
                  : 1,
            },
            edges: {
              ...DEFAULT_STYLES.edges,
              size: (attrs, state) =>
                state.isHighlighted ? Math.max(1.75, attrs.size * 1.6) : attrs.size,
              color: (attrs, state, graphState) => {
                if (state.isHighlighted) return graphState.isDark ? "#818cf8" : "#5b5bd6";
                if (graphState.isDark) {
                  return attrs.crossFolder ? "#212330" : "#2e3142";
                }
                if (attrs.crossFolder) return "#e6e6eb";
                return attrs.color;
              },
              opacity: (attrs, state, graphState) =>
                graphState.dimUnmatched &&
                graphState.hasHighlighted &&
                !state.isHighlighted &&
                !state.isHovered
                  ? attrs.crossFolder
                    ? 0.55
                    : 0.72
                  : 1,
            },
          },
          settings: {
            renderLabels: monoLabelsRef.current || compactLabelsRef.current ? false : renderLabels,
            labelRenderedSizeThreshold,
            labelGridCellSize: selectiveLabelsRef.current ? 130 : 100,
            // Node and edge sizes are computed in screen pixels; Sigma 4 defaults to "positions"
            // which scales sizes by graphToViewportRatio and balloons small-coordinate graphs.
            itemSizesReference: "screen",
            // Fit framing to node positions so long labels don't crush the graph into half the canvas.
            autoRescaleContent: "nodes",
            hideEdgesOnMove: initialGraph.order > 1500,
            hideLabelsOnMove: initialGraph.order > 1000,
            antialiasEdges: initialGraph.order <= 1500,
            antialiasNodes: initialGraph.order <= 2500,
            pickingDownSizingRatio: initialGraph.order > 1500 ? 4 : 2,
            allowInvalidContainer: true,
            stagePadding: monoLabelsRef.current ? 32 : compactLabelsRef.current ? 18 : 44,
          },
        });

        setWebglError(null);
        sigmaRef.current = instance;
        prevHighlightedRef.current = new Set();
        prevHighlightedEdgesRef.current = new Set();

        const mounted = instance;
        mounted.on("afterRender", () => {
          drawOverlayRef.current();
        });

        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => {
            if (!disposed) {
              mounted.resize();
              mounted.scheduleRender();
            }
          });
          resizeObserver.observe(hostRef.current);
        }

        instance.on("clickNode", ({ node }) => {
          clickNodeRef.current?.(node);
        });
        instance.on("enterNode", ({ node }) => {
          hoveredNodeRef.current = node;
          const g = mounted.getGraph();
          for (const prev of hoveredNeighborsRef.current) {
            if (g.hasNode(prev)) mounted.setNodeState(prev, { isHoverNeighbor: false });
          }
          const next = new Set<string>();
          if (g.hasNode(node)) {
            for (const neighbor of g.neighbors(node)) {
              next.add(neighbor);
              mounted.setNodeState(neighbor, { isHoverNeighbor: true });
            }
          }
          hoveredNeighborsRef.current = next;
          mounted.scheduleRender();
        });
        instance.on("leaveNode", () => {
          hoveredNodeRef.current = null;
          const g = mounted.getGraph();
          for (const prev of hoveredNeighborsRef.current) {
            if (g.hasNode(prev)) mounted.setNodeState(prev, { isHoverNeighbor: false });
          }
          hoveredNeighborsRef.current = new Set();
          mounted.scheduleRender();
        });
        instance.on("doubleClickNode", ({ node, preventSigmaDefault }) => {
          if (dblClickNodeRef.current) {
            preventSigmaDefault();
            dblClickNodeRef.current(node);
          }
        });
        instance.on("clickStage", () => {
          clickStageRef.current?.();
        });

        controllerReadyRef.current?.({
          zoomIn: () => {
            void mounted.getCamera().zoomIn({ duration: 200 });
          },
          zoomOut: () => {
            void mounted.getCamera().zoomOut({ duration: 200 });
          },
          reset: () => {
            const fitted = computeFittedCameraState(
              mounted,
              mounted.getGraph(),
              monoLabelsRef.current,
              compactLabelsRef.current,
            );
            void mounted.getCamera().animate(fitted, { duration: 250 });
          },
          focusNode: (nodeId: string) => {
            const display = mounted.getNodeDisplayData(nodeId);
            if (!display) return;
            void mounted
              .getCamera()
              .animate({ x: display.x, y: display.y, ratio: 0.35 }, { duration: 300 });
          },
          getSigma: () => sigmaRef.current,
        });

        setReadyTick((t) => t + 1);
      })
      .catch((err: unknown) => {
        if (!disposed) {
          setWebglError(err instanceof Error ? err.message : "WebGL2 context unavailable");
        }
      });

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      controllerReadyRef.current?.(null);
      sigmaRef.current = null;
      prevHighlightedRef.current = new Set();
      prevHighlightedEdgesRef.current = new Set();
      hoveredNodeRef.current = null;
      hoveredNeighborsRef.current = new Set();
      instance?.kill();
    };
    // Mount once; subsequent graph/style updates run in the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Swap graph cleanly without recreating the WebGL2 context
  useEffect(() => {
    const instance = sigmaRef.current;
    if (!instance) return;
    const prevCamera = preserveCamera ? instance.getCamera().getState() : null;
    if (instance.getGraph() !== graph) {
      instance.setGraph(graph);
      // setGraph resets internal node/edge states, so clear incremental diff caches
      prevHighlightedRef.current = new Set();
      prevHighlightedEdgesRef.current = new Set();
      hoveredNodeRef.current = null;
      hoveredNeighborsRef.current = new Set();
    }
    instance.setSettings({
      renderLabels: monoLabels || compactLabels ? false : renderLabels,
      labelRenderedSizeThreshold,
      labelGridCellSize: selectiveLabels ? 130 : 100,
      itemSizesReference: "screen",
      autoRescaleContent: "nodes",
      hideEdgesOnMove: graph.order > 1500,
      hideLabelsOnMove: graph.order > 1000,
      antialiasEdges: graph.order <= 1500,
      antialiasNodes: graph.order <= 2500,
      pickingDownSizingRatio: graph.order > 1500 ? 4 : 2,
      stagePadding: monoLabels ? 32 : compactLabels ? 18 : 44,
    });
    instance.resize();
    instance.refresh();
    if (prevCamera) {
      instance.getCamera().setState(prevCamera);
    } else {
      const fitted = computeFittedCameraState(instance, graph, monoLabels, compactLabels);
      instance.getCamera().setState(fitted);
    }
    instance.scheduleRender();
  }, [
    graph,
    preserveCamera,
    renderLabels,
    labelRenderedSizeThreshold,
    selectiveLabels,
    monoLabels,
    compactLabels,
    readyTick,
  ]);

  // Apply selection, neighbor & search highlighting via Sigma 4 node/edge state (incremental)
  useEffect(() => {
    const instance = sigmaRef.current;
    if (!instance) return;
    const g = instance.getGraph();
    const query = highlightQuery.trim().toLowerCase();

    instance.setGraphState({ dimUnmatched, isDark, selectiveLabels, monoLabels, compactLabels });

    const nextHighlighted = new Set<string>();
    const nextHighlightedEdges = new Set<string>();
    if (selectedNodeId && g.hasNode(selectedNodeId)) {
      nextHighlighted.add(selectedNodeId);
      for (const neighbor of g.neighbors(selectedNodeId)) {
        nextHighlighted.add(neighbor);
      }
      for (const edge of g.edges(selectedNodeId)) {
        nextHighlightedEdges.add(edge);
      }
    }
    if (query !== "") {
      g.forEachNode((node, attrs) => {
        if (
          node.toLowerCase().includes(query) ||
          attrs.label.toLowerCase().includes(query) ||
          (attrs.title ?? "").toLowerCase().includes(query)
        ) {
          nextHighlighted.add(node);
        }
      });
    }

    const prevNodes = prevHighlightedRef.current;
    let changed = false;
    for (const node of prevNodes) {
      if (!nextHighlighted.has(node) && g.hasNode(node)) {
        instance.setNodeState(node, { isHighlighted: false });
        changed = true;
      }
    }
    for (const node of nextHighlighted) {
      if (!prevNodes.has(node) && g.hasNode(node)) {
        instance.setNodeState(node, { isHighlighted: true });
        changed = true;
      }
    }
    prevHighlightedRef.current = nextHighlighted;

    const prevEdges = prevHighlightedEdgesRef.current;
    for (const edge of prevEdges) {
      if (!nextHighlightedEdges.has(edge) && g.hasEdge(edge)) {
        instance.setEdgeState(edge, { isHighlighted: false });
        changed = true;
      }
    }
    for (const edge of nextHighlightedEdges) {
      if (!prevEdges.has(edge) && g.hasEdge(edge)) {
        instance.setEdgeState(edge, { isHighlighted: true });
        changed = true;
      }
    }
    prevHighlightedEdgesRef.current = nextHighlightedEdges;

    if (changed) {
      instance.refresh();
    } else if (monoLabels || compactLabels) {
      drawOverlayRef.current();
    }
  }, [
    graph,
    selectedNodeId,
    highlightQuery,
    dimUnmatched,
    isDark,
    selectiveLabels,
    monoLabels,
    compactLabels,
    readyTick,
  ]);

  // Refresh when theme or label mode changes even if selection didn't change
  useEffect(() => {
    const instance = sigmaRef.current;
    if (!instance) return;
    instance.setGraphState({ isDark, selectiveLabels, monoLabels, compactLabels });
    instance.refresh();
    if (monoLabels || compactLabels) drawOverlayRef.current();
  }, [isDark, selectiveLabels, monoLabels, compactLabels, readyTick]);

  if (webglError) {
    return (
      <div class="banner banner-warn" style={{ margin: "12px" }}>
        WebGL graph renderer unavailable ({webglError}). Showing {graph.order}{" "}
        {graph.order === 1 ? "node" : "nodes"} and {graph.size}{" "}
        {graph.size === 1 ? "edge" : "edges"}.
      </div>
    );
  }

  return (
    <div
      data-graph-nodes={graph.order}
      data-graph-edges={graph.size}
      data-sigma-ready={readyTick > 0 ? "true" : "false"}
      style={{ width: "100%", height: "100%", position: "relative" }}
    >
      <div ref={hostRef} style={{ width: "100%", height: "100%", position: "relative" }} />
      <canvas
        ref={overlayRef}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
          zIndex: 4,
        }}
      />
    </div>
  );
}
