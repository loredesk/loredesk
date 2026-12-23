import Graph from "graphology";
import { type GraphColorBy, isTaskNode, projectKeyOfNode } from "./graph-filter-tree.js";
import type {
  AclAccess,
  GraphAgentViewOutput,
  GraphHealthOutput,
  GraphHeatOutput,
  GraphLastNightEdgeAction,
  GraphLastNightNodeAction,
  GraphLastNightOutput,
  GraphNode,
  GraphOutput,
} from "./types.js";

export interface SigmaNodeAttributes {
  label: string;
  title?: string;
  showLabel?: boolean;
  /** Numeric priority score from the active size metric for label collision ordering. */
  metricScore?: number;
  x: number;
  y: number;
  size: number;
  color: string;
  shape: "circle" | "orphan";
  zIndex: number;
  conceptId: string;
  folder: string;
  clusterKey?: string;
  isTask?: boolean;
  conceptType: string;
  salience: number;
  reads: number;
  degree: number;
  orphan: boolean;
  isCenter?: boolean;
  isHub?: boolean;
  /** Hop distance from center in local graphs (0 = center, 1 = 1-hop, 2+ = outer). */
  hop?: number;
}

export interface LabelVariant {
  label: string;
  lines: string[];
  textWidth: number;
  textHeight: number;
  truncated?: boolean;
}

export interface LabelCandidate {
  id: string;
  label: string;
  /** Optional pre-wrapped lines for multi-line rendering. */
  lines?: string[];
  /** Optional ordered fallback variants from fullest (preferred) to shortest ellipsized form. */
  variants?: readonly LabelVariant[];
  /** Viewport X coordinate in CSS pixels. */
  x: number;
  /** Viewport Y coordinate in CSS pixels. */
  y: number;
  /** Rendered node radius in CSS pixels (including any selection/hover ring). */
  nodeRadius: number;
  /** Measured label text width in CSS pixels. */
  textWidth: number;
  /** Label text height in CSS pixels. */
  textHeight: number;
  /** Higher value wins collisions (e.g. hovered > selected > neighbors > cluster hubs). */
  priority: number;
  /** Whether to try alternate slots (above/right/left) when the default below slot collides. */
  allowOffset?: boolean;
  /** When set, prefer outward radial 8-compass slots away from this origin (for radial local graphs). */
  radialOrigin?: { x: number; y: number };
  /** Always place even if colliding (reserved for the actively hovered node). */
  force?: boolean;
  /** Whether the label should render in bold/accented weight (selected or hovered). */
  emphasized?: boolean;
  /** Render in muted-but-readable text ink instead of primary ink (e.g. non-neighbor cluster hubs). */
  muted?: boolean;
  /** Opacity multiplier (default 1). */
  opacity?: number;
}

export interface PlacedLabel {
  id: string;
  label: string;
  /** Lines to render (single-element array for single-line labels). */
  lines?: string[];
  /** True if the placed variant was shortened with an ellipsis. */
  truncated?: boolean;
  /** Center X of the label text in CSS pixels. */
  textX: number;
  /** Baseline/middle Y of the label text in CSS pixels. */
  textY: number;
  /** Bounding box of the label including halo padding in CSS pixels. */
  box: { left: number; top: number; right: number; bottom: number };
  emphasized: boolean;
  muted: boolean;
  force: boolean;
  opacity: number;
}

export interface NodeObstacle {
  id: string;
  x: number;
  y: number;
  radius: number;
}

export interface PlaceLabelsOptions {
  viewportWidth: number;
  viewportHeight: number;
  /** Minimum margin from viewport edges. */
  edgePadding?: { left: number; right: number; top: number; bottom: number };
  /** Extra horizontal/vertical clearance between placed label boxes. */
  gapX?: number;
  gapY?: number;
  /** Horizontal/vertical padding around text for its halo box. */
  padX?: number;
  padY?: number;
  /** Node circles that labels belonging to other nodes should avoid overlapping. */
  nodeObstacles?: readonly NodeObstacle[];
  /** Extra clearance around other node circles (default 4). */
  nodeObstacleMargin?: number;
  /** Extra clearance around the label's own node circle (default 2). */
  ownNodeMargin?: number;
}

function truncateLineToWidth(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
): string {
  const trimmed = text.trim();
  if (trimmed === "" || measure(trimmed) <= maxWidth) return trimmed;
  const ellipsis = "…";
  const ellipsisW = measure(ellipsis);
  if (ellipsisW >= maxWidth) return ellipsis;

  let lo = 1;
  let hi = trimmed.length;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${trimmed.slice(0, mid).replace(/[\s\-/:,;]+$/, "")}${ellipsis}`;
    if (measure(candidate) <= maxWidth) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // Prefer snapping back to a word boundary if it retains at least 72% of the allowed width
  const rawPrefix = trimmed.slice(0, best);
  const lastBreak = Math.max(rawPrefix.lastIndexOf(" "), rawPrefix.lastIndexOf("/"));
  if (lastBreak >= 3) {
    const snapped = `${rawPrefix.slice(0, lastBreak).replace(/[\s\-/:,;]+$/, "")}${ellipsis}`;
    if (measure(snapped) >= maxWidth * 0.72) {
      return snapped;
    }
  }

  const cut = rawPrefix.replace(/[\s\-/:,;]+$/, "");
  return `${cut || trimmed.slice(0, 1)}${ellipsis}`;
}

/**
 * Wraps `text` into at most `maxLines` balanced lines within `maxWidth`, shortening with an
 * ellipsis only when the full text cannot fit.
 */
export function wrapLabelText(
  text: string,
  maxWidth: number,
  maxLines: number,
  measure: (s: string) => number,
): { lines: string[]; width: number; truncated: boolean } {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (cleaned === "") return { lines: [], width: 0, truncated: false };

  const fullWidth = measure(cleaned);
  if (fullWidth <= maxWidth || maxLines <= 1) {
    if (fullWidth <= maxWidth) {
      return { lines: [cleaned], width: fullWidth, truncated: false };
    }
    const short = truncateLineToWidth(cleaned, maxWidth, measure);
    return { lines: [short], width: measure(short), truncated: true };
  }

  // Tokenize on spaces while also allowing clean splits after hyphens or slashes for long slugs
  const words = cleaned.split(" ");
  if (maxLines >= 2 && words.length >= 2) {
    let best2: { lines: [string, string]; width: number; spread: number } | null = null;
    for (let i = 1; i < words.length; i++) {
      const l1 = words.slice(0, i).join(" ");
      const l2 = words.slice(i).join(" ");
      const w1 = measure(l1);
      const w2 = measure(l2);
      const maxW = Math.max(w1, w2);
      const spread = Math.abs(w1 - w2);
      if (
        maxW <= maxWidth &&
        (!best2 || maxW < best2.width || (maxW === best2.width && spread < best2.spread))
      ) {
        best2 = { lines: [l1, l2], width: maxW, spread };
      }
    }
    if (best2) {
      return { lines: best2.lines, width: best2.width, truncated: false };
    }
  }

  if (maxLines === 3 && words.length >= 3 && words.length <= 18) {
    let best3: { lines: [string, string, string]; width: number; spread: number } | null = null;
    for (let i = 1; i < words.length - 1; i++) {
      const l1 = words.slice(0, i).join(" ");
      const w1 = measure(l1);
      if (w1 > maxWidth) break;
      for (let j = i + 1; j < words.length; j++) {
        const l2 = words.slice(i, j).join(" ");
        const w2 = measure(l2);
        if (w2 > maxWidth) break;
        const l3 = words.slice(j).join(" ");
        const w3 = measure(l3);
        if (w3 > maxWidth) continue;
        const maxW = Math.max(w1, w2, w3);
        const minW = Math.min(w1, w2, w3);
        const spread = maxW - minW;
        if (!best3 || maxW < best3.width || (maxW === best3.width && spread < best3.spread)) {
          best3 = { lines: [l1, l2, l3], width: maxW, spread };
        }
      }
    }
    if (best3) {
      return { lines: best3.lines, width: best3.width, truncated: false };
    }
  }

  // Greedy multi-line wrap with hyphen/slash sub-splitting when a single token exceeds maxWidth
  const tokens: string[] = [];
  for (const word of words) {
    if (measure(word) <= maxWidth) {
      tokens.push(word);
    } else {
      const parts = word.split(/(?<=[-/])/);
      tokens.push(...parts.filter((p) => p !== ""));
    }
  }

  const lines: string[] = [];
  let idx = 0;
  while (idx < tokens.length && lines.length < maxLines) {
    const isLastLine = lines.length === maxLines - 1;
    if (isLastLine) {
      let rest = "";
      for (let j = idx; j < tokens.length; j++) {
        const tok = tokens[j] ?? "";
        if (rest === "") {
          rest = tok;
        } else {
          const prev = tokens[j - 1] ?? "";
          rest += prev.endsWith("-") || prev.endsWith("/") ? tok : ` ${tok}`;
        }
      }
      if (measure(rest) <= maxWidth) {
        lines.push(rest);
        return {
          lines,
          width: Math.max(...lines.map((l) => measure(l))),
          truncated: false,
        };
      }
      const short = truncateLineToWidth(rest, maxWidth, measure);
      lines.push(short);
      return {
        lines,
        width: Math.max(...lines.map((l) => measure(l))),
        truncated: true,
      };
    }

    let current = tokens[idx] ?? "";
    idx += 1;
    if (measure(current) > maxWidth) {
      current = truncateLineToWidth(current, maxWidth, measure);
      lines.push(current);
      return {
        lines,
        width: Math.max(...lines.map((l) => measure(l))),
        truncated: true,
      };
    }
    while (idx < tokens.length) {
      const nextTok = tokens[idx] ?? "";
      const prevTok = tokens[idx - 1] ?? "";
      const joined =
        prevTok.endsWith("-") || prevTok.endsWith("/")
          ? `${current}${nextTok}`
          : `${current} ${nextTok}`;
      if (measure(joined) <= maxWidth) {
        current = joined;
        idx += 1;
      } else {
        break;
      }
    }
    lines.push(current);
  }

  const width = lines.length > 0 ? Math.max(...lines.map((l) => measure(l))) : 0;
  return { lines, width, truncated: idx < tokens.length };
}

function boxIntersectsCircle(
  box: { left: number; top: number; right: number; bottom: number },
  cx: number,
  cy: number,
  radius: number,
): boolean {
  const nearestX = Math.max(box.left, Math.min(cx, box.right));
  const nearestY = Math.max(box.top, Math.min(cy, box.bottom));
  const dx = cx - nearestX;
  const dy = cy - nearestY;
  return dx * dx + dy * dy < radius * radius;
}

function boxesIntersect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
  gapX: number,
  gapY: number,
): boolean {
  return !(
    a.right + gapX <= b.left ||
    b.right + gapX <= a.left ||
    a.bottom + gapY <= b.top ||
    b.bottom + gapY <= a.top
  );
}

/**
 * Greedy priority-ordered label placement with exact AABB collision avoidance.
 * Labels default to centered below their node; high-priority labels (`allowOffset: true`)
 * fall back to above / right / left slots (or radial 8-compass slots when `radialOrigin` is set)
 * and optional compact variants before skipping so important hub and neighbor labels stay readable
 * without ever overlapping.
 */
export function placeGraphLabels(
  candidates: readonly LabelCandidate[],
  options: PlaceLabelsOptions,
): PlacedLabel[] {
  const edge = options.edgePadding ?? { left: 8, right: 8, top: 52, bottom: 16 };
  const gapX = options.gapX ?? 8;
  const gapY = options.gapY ?? 6;
  const padX = options.padX ?? 5;
  const padY = options.padY ?? 2;
  const nodeObstacleMargin = options.nodeObstacleMargin ?? 4;
  const ownNodeMargin = options.ownNodeMargin ?? 2;

  const sorted = candidates
    .slice()
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const placed: PlacedLabel[] = [];
  const minLeft = edge.left;
  const maxRight = Math.max(minLeft + 40, options.viewportWidth - edge.right);
  const minTop = edge.top;
  const maxBottom = Math.max(minTop + 20, options.viewportHeight - edge.bottom);

  const clampCenterX = (cx: number, halfW: number): number => {
    const lo = minLeft + halfW;
    const hi = maxRight - halfW;
    if (lo > hi) return (minLeft + maxRight) / 2;
    return Math.max(lo, Math.min(hi, cx));
  };

  const clampCenterY = (cy: number, halfH: number): number => {
    const lo = minTop + halfH;
    const hi = maxBottom - halfH;
    if (lo > hi) return (minTop + maxBottom) / 2;
    return Math.max(lo, Math.min(hi, cy));
  };

  const makeBox = (cx: number, cy: number, halfW: number, halfH: number) => ({
    left: cx - halfW,
    top: cy - halfH,
    right: cx + halfW,
    bottom: cy + halfH,
  });

  const fitsViewport = (box: { left: number; top: number; right: number; bottom: number }) =>
    box.left >= minLeft - 1 &&
    box.right <= maxRight + 1 &&
    box.top >= minTop - 1 &&
    box.bottom <= maxBottom + 1;

  const buildSlots = (
    c: LabelCandidate,
    halfW: number,
    halfH: number,
  ): Array<{ cx: number; cy: number }> => {
    const allowOffset = c.allowOffset ?? true;
    if (!c.radialOrigin) {
      const nodeGap = c.nodeRadius + halfH + 5;
      const belowX = clampCenterX(c.x, halfW);
      const belowY = c.y + nodeGap;
      const slots: Array<{ cx: number; cy: number }> = [{ cx: belowX, cy: belowY }];
      if (allowOffset) {
        const aboveY = c.y - nodeGap;
        const rightX = c.x + c.nodeRadius + halfW + 6;
        const leftX = c.x - c.nodeRadius - halfW - 6;
        slots.push(
          { cx: belowX, cy: aboveY },
          { cx: clampCenterX(rightX, halfW), cy: c.y },
          { cx: clampCenterX(leftX, halfW), cy: c.y },
        );
      }
      return slots;
    }

    const gap = 4;
    const vGap = c.nodeRadius + halfH + gap;
    const hGap = c.nodeRadius + halfW + gap;
    // True 45-degree corner diagonal: nearest box corner sits at radius (nodeRadius + gap)
    const diagCorner = (c.nodeRadius + gap) * Math.SQRT1_2;
    const diagX = halfW + diagCorner;
    const diagY = halfH + diagCorner;
    const nudgeX = Math.max(12, halfW * 0.62);
    const nudgeY = Math.max(8, halfH * 0.62);
    const vGapFar = vGap + 5;

    const rawSlots: Array<{ cx: number; cy: number; dirX: number; dirY: number; bonus: number }> = [
      { cx: clampCenterX(c.x, halfW), cy: c.y + vGap, dirX: 0, dirY: 1, bonus: 0.16 },
      { cx: clampCenterX(c.x, halfW), cy: c.y - vGap, dirX: 0, dirY: -1, bonus: 0.16 },
      { cx: clampCenterX(c.x + hGap, halfW), cy: c.y, dirX: 1, dirY: 0, bonus: 0.1 },
      { cx: clampCenterX(c.x - hGap, halfW), cy: c.y, dirX: -1, dirY: 0, bonus: 0.1 },
      // 45-degree corner diagonal slots that clear the node circle cleanly
      {
        cx: clampCenterX(c.x + diagX, halfW),
        cy: c.y + diagY,
        dirX: Math.SQRT1_2,
        dirY: Math.SQRT1_2,
        bonus: 0.06,
      },
      {
        cx: clampCenterX(c.x - diagX, halfW),
        cy: c.y + diagY,
        dirX: -Math.SQRT1_2,
        dirY: Math.SQRT1_2,
        bonus: 0.06,
      },
      {
        cx: clampCenterX(c.x + diagX, halfW),
        cy: c.y - diagY,
        dirX: Math.SQRT1_2,
        dirY: -Math.SQRT1_2,
        bonus: 0.06,
      },
      {
        cx: clampCenterX(c.x - diagX, halfW),
        cy: c.y - diagY,
        dirX: -Math.SQRT1_2,
        dirY: -Math.SQRT1_2,
        bonus: 0.06,
      },
      // Shifted N/S and E/W slots tuck labels into tight gaps between ring-1 and ring-2
      {
        cx: clampCenterX(c.x + nudgeX, halfW),
        cy: c.y + vGap,
        dirX: 0.42,
        dirY: 0.91,
        bonus: -0.06,
      },
      {
        cx: clampCenterX(c.x - nudgeX, halfW),
        cy: c.y + vGap,
        dirX: -0.42,
        dirY: 0.91,
        bonus: -0.06,
      },
      {
        cx: clampCenterX(c.x + nudgeX, halfW),
        cy: c.y - vGap,
        dirX: 0.42,
        dirY: -0.91,
        bonus: -0.06,
      },
      {
        cx: clampCenterX(c.x - nudgeX, halfW),
        cy: c.y - vGap,
        dirX: -0.42,
        dirY: -0.91,
        bonus: -0.06,
      },
      {
        cx: clampCenterX(c.x + hGap, halfW),
        cy: c.y + nudgeY,
        dirX: 0.91,
        dirY: 0.42,
        bonus: -0.1,
      },
      {
        cx: clampCenterX(c.x + hGap, halfW),
        cy: c.y - nudgeY,
        dirX: 0.91,
        dirY: -0.42,
        bonus: -0.1,
      },
      {
        cx: clampCenterX(c.x - hGap, halfW),
        cy: c.y + nudgeY,
        dirX: -0.91,
        dirY: 0.42,
        bonus: -0.1,
      },
      {
        cx: clampCenterX(c.x - hGap, halfW),
        cy: c.y - nudgeY,
        dirX: -0.91,
        dirY: -0.42,
        bonus: -0.1,
      },
      // Slightly further N/S slots when an adjacent label barely grazes the closer corner
      { cx: clampCenterX(c.x, halfW), cy: c.y + vGapFar, dirX: 0, dirY: 1, bonus: -0.26 },
      { cx: clampCenterX(c.x, halfW), cy: c.y - vGapFar, dirX: 0, dirY: -1, bonus: -0.26 },
      {
        cx: clampCenterX(c.x + nudgeX, halfW),
        cy: c.y + vGapFar,
        dirX: 0.42,
        dirY: 0.91,
        bonus: -0.32,
      },
      {
        cx: clampCenterX(c.x - nudgeX, halfW),
        cy: c.y + vGapFar,
        dirX: -0.42,
        dirY: 0.91,
        bonus: -0.32,
      },
      {
        cx: clampCenterX(c.x + nudgeX, halfW),
        cy: c.y - vGapFar,
        dirX: 0.42,
        dirY: -0.91,
        bonus: -0.32,
      },
      {
        cx: clampCenterX(c.x - nudgeX, halfW),
        cy: c.y - vGapFar,
        dirX: -0.42,
        dirY: -0.91,
        bonus: -0.32,
      },
    ];

    const dx = c.x - c.radialOrigin.x;
    const dy = c.y - c.radialOrigin.y;
    const dist = Math.hypot(dx, dy);
    const ordered =
      dist < 10
        ? rawSlots
        : (() => {
            const ux = dx / dist;
            const uy = dy / dist;
            return rawSlots.slice().sort((a, b) => {
              const scoreA = a.dirX * ux + a.dirY * uy + a.bonus;
              const scoreB = b.dirX * ux + b.dirY * uy + b.bonus;
              return scoreB - scoreA;
            });
          })();

    const deduped: Array<{ cx: number; cy: number }> = [];
    for (const slot of ordered) {
      if (
        !deduped.some((prev) => Math.abs(prev.cx - slot.cx) < 1 && Math.abs(prev.cy - slot.cy) < 1)
      ) {
        deduped.push({ cx: slot.cx, cy: slot.cy });
      }
    }
    return deduped;
  };

  const obstacles = options.nodeObstacles ?? [];

  for (const c of sorted) {
    if (c.label.trim() === "") continue;
    // Skip nodes well outside the visible viewport
    if (
      c.x < -c.textWidth ||
      c.x > options.viewportWidth + c.textWidth ||
      c.y < -40 ||
      c.y > options.viewportHeight + 40
    ) {
      continue;
    }

    const variants: readonly LabelVariant[] =
      c.variants && c.variants.length > 0
        ? c.variants
        : [
            {
              label: c.label,
              lines: c.lines ?? [c.label],
              textWidth: c.textWidth,
              textHeight: c.textHeight,
              truncated: false,
            },
          ];

    let chosen: {
      cx: number;
      cy: number;
      box: PlacedLabel["box"];
      variant: LabelVariant;
    } | null = null;

    for (const variant of variants) {
      const halfW = variant.textWidth / 2 + padX;
      const halfH = variant.textHeight / 2 + padY;
      const slots = buildSlots(c, halfW, halfH);

      for (const slot of slots) {
        const box = makeBox(slot.cx, slot.cy, halfW, halfH);
        if (!c.force && !fitsViewport(box)) continue;
        // Guard against viewport clamping pushing a right/left label back over its own node circle
        if (boxIntersectsCircle(box, c.x, c.y, c.nodeRadius + ownNodeMargin)) continue;
        let hit = false;
        for (const other of placed) {
          if (boxesIntersect(box, other.box, gapX, gapY)) {
            hit = true;
            break;
          }
        }
        if (!hit && obstacles.length > 0) {
          for (const obs of obstacles) {
            if (obs.id === c.id) continue;
            if (boxIntersectsCircle(box, obs.x, obs.y, obs.radius + nodeObstacleMargin)) {
              hit = true;
              break;
            }
          }
        }
        if (!hit) {
          chosen = { cx: slot.cx, cy: slot.cy, box, variant };
          break;
        }
      }
      if (chosen) break;
    }

    if (!chosen && c.force) {
      const primary = variants[0];
      if (primary) {
        const halfW = primary.textWidth / 2 + padX;
        const halfH = primary.textHeight / 2 + padY;
        const gap = c.radialOrigin ? 4 : 5;
        const preferAbove = c.y > (minTop + maxBottom) / 2;
        const primaryY = preferAbove
          ? c.y - c.nodeRadius - halfH - gap
          : c.y + c.nodeRadius + halfH + gap;
        const altY = preferAbove
          ? c.y + c.nodeRadius + halfH + gap
          : c.y - c.nodeRadius - halfH - gap;
        const forcedX = clampCenterX(c.x, halfW);
        const tryPrimary = makeBox(forcedX, primaryY, halfW, halfH);
        const tryAlt = makeBox(forcedX, altY, halfW, halfH);
        if (fitsViewport(tryPrimary)) {
          chosen = { cx: forcedX, cy: primaryY, box: tryPrimary, variant: primary };
        } else if (fitsViewport(tryAlt)) {
          chosen = { cx: forcedX, cy: altY, box: tryAlt, variant: primary };
        } else {
          const clampedY = clampCenterY(primaryY, halfH);
          chosen = {
            cx: forcedX,
            cy: clampedY,
            box: makeBox(forcedX, clampedY, halfW, halfH),
            variant: primary,
          };
        }
      }
    }

    if (chosen) {
      placed.push({
        id: c.id,
        label: chosen.variant.label,
        ...(chosen.variant.lines.length > 0 ? { lines: chosen.variant.lines } : {}),
        ...(chosen.variant.truncated ? { truncated: true } : {}),
        textX: chosen.cx,
        textY: chosen.cy,
        box: chosen.box,
        emphasized: Boolean(c.emphasized),
        muted: Boolean(c.muted),
        force: Boolean(c.force),
        opacity: c.opacity ?? 1,
      });
    }
  }

  return placed;
}

export interface SigmaEdgeAttributes {
  size: number;
  color: string;
  weight: number;
  kind?: string;
  label?: string;
  crossFolder?: boolean;
}

export const FOLDER_PALETTE: readonly string[] = [
  "#5b5bd6", // indigo
  "#e5743b", // orange
  "#1f9d5c", // green
  "#c2398f", // magenta
  "#2f7be5", // blue
  "#b08918", // ochre
  "#0f8b8d", // teal
  "#8a5cd6", // violet
  "#a0522d", // sienna
  "#4d7c0f", // olive
];

export const FOLDER_PALETTE_DARK: readonly string[] = [
  "#818cf8", // architecture — luminous indigo
  "#f59e6b", // decisions — warm apricot-coral
  "#34d399", // projects — mint emerald
  "#e879a8", // runbooks — soft orchid-rose
  "#56b4f9", // specs — clear sky-azure
  "#eab354", // tasks — warm champagne-gold
  "#2dd4bf", // teal
  "#b794f6", // violet
  "#e0a37a", // sienna
  "#a3c76a", // olive
];

export const ROOT_FOLDER_COLOR = "#64748b";
export const ROOT_FOLDER_COLOR_DARK = "#8b90a6";
const GOLDEN_ANGLE_DEG = 137.50776405003785;
const GOLDEN_ANGLE_RAD = Math.PI * (3 - Math.sqrt(5));

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = s / 100;
  const light = l / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = c;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = c;
  } else if (hue < 180) {
    g = c;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = c;
  } else if (hue < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const toHex = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function paletteColorAt(index: number, isDark = false): string {
  const palette = isDark ? FOLDER_PALETTE_DARK : FOLDER_PALETTE;
  const preset = palette[index];
  if (preset !== undefined) return preset;
  const overflow = index - palette.length;
  const hue = (overflow * GOLDEN_ANGLE_DEG + 23) % 360;
  return isDark ? hslToHex(hue, 72, 68) : hslToHex(hue, 64, 44);
}

/** Fast deterministic FNV-1a 32-bit hash for stable colors and coordinates. */
export function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic unit float in [0, 1) derived from a string key and salt. */
function hashUnit(key: string, salt: string): number {
  return (hashString(`${salt}:${key}`) % 1_000_000) / 1_000_000;
}

/**
 * Assigns distinct, deterministic hex colors to every folder in `folders` by sorted index
 * across the 10-color palette, falling back to golden-angle HSL beyond 10 folders.
 */
export function buildFolderColorMap(
  folders: readonly string[],
  isDark = false,
): Map<string, string> {
  const map = new Map<string, string>([["", isDark ? ROOT_FOLDER_COLOR_DARK : ROOT_FOLDER_COLOR]]);
  const sorted = [...new Set(folders.filter((f) => f !== ""))].sort();
  sorted.forEach((folder, idx) => {
    map.set(folder, paletteColorAt(idx, isDark));
  });
  return map;
}

/**
 * Assigns deterministic colors to projects by sorted project id, cycling over the 10-color palette
 * (never HSL golden-angle neons). `""` maps to the neutral slate color.
 */
export function buildProjectColorMap(
  projectIds: readonly string[],
  isDark = false,
): Map<string, string> {
  const neutral = isDark ? ROOT_FOLDER_COLOR_DARK : ROOT_FOLDER_COLOR;
  const palette = isDark ? FOLDER_PALETTE_DARK : FOLDER_PALETTE;
  const map = new Map<string, string>([["", neutral]]);
  const sorted = [...new Set(projectIds.filter((id) => id !== ""))].sort((a, b) =>
    a.localeCompare(b),
  );
  sorted.forEach((projectId, idx) => {
    map.set(projectId, palette[idx % palette.length] ?? neutral);
  });
  return map;
}

/**
 * Returns the spatial cluster key for a graph node:
 * - task with `project_id` -> `node.project_id`
 * - task without `project_id` -> `"tasks#none"`
 * - concept under `projects/<slug>` or `projects/<slug>/...` -> `"projects/<slug>"`
 * - otherwise -> `node.folder`
 */
export function clusterKeyOf(node: GraphNode): string {
  if (isTaskNode(node)) {
    const pid = node.project_id?.trim();
    return pid ? pid : "tasks#none";
  }
  const projectKey = projectKeyOfNode(node);
  if (projectKey !== null) return projectKey;
  return node.folder;
}

/** Returns the color lookup key for a node under the selected `colorBy` mode. */
export function colorKeyOf(node: GraphNode, colorBy: GraphColorBy): string {
  if (colorBy === "folder") return node.folder;
  return projectKeyOfNode(node) ?? "";
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m?.[1]) return hex;
  const int = Number.parseInt(m[1], 16);
  const r = (int >> 16) & 255;
  const g = (int >> 8) & 255;
  const b = int & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Returns a stable hex color for a top-level folder name.
 * When `allFolders` is provided, assigns by sorted folder index so distinct folders never collide.
 */
export function folderColor(
  folder: string,
  allFolders?: readonly string[],
  isDark = false,
): string {
  if (folder === "") return isDark ? ROOT_FOLDER_COLOR_DARK : ROOT_FOLDER_COLOR;
  if (allFolders && allFolders.length > 0) {
    const sorted = [...new Set([...allFolders, folder].filter((f) => f !== ""))].sort();
    const idx = sorted.indexOf(folder);
    return paletteColorAt(Math.max(idx, 0), isDark);
  }
  const palette = isDark ? FOLDER_PALETTE_DARK : FOLDER_PALETTE;
  const index = hashString(folder) % palette.length;
  return palette[index] ?? (isDark ? "#818cf8" : "#5b5bd6");
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

/**
 * Node visual radius (in screen pixels at zoom 1) driven by salience (primary) with subtle degree
 * differentiation. Larger graphs scale radii slightly down so 5,000 nodes stay crisp without blobs.
 */
export function computeNodeSize(
  salience: number,
  degree: number,
  options: { isCenter?: boolean; totalNodes?: number } = {},
): number {
  const s = clamp01(salience);
  const safeDegree = Number.isFinite(degree) && degree > 0 ? degree : 0;
  const densityScale =
    options.totalNodes !== undefined && options.totalNodes > 1000
      ? 0.62
      : options.totalNodes !== undefined && options.totalNodes > 300
        ? 0.8
        : 1;
  const base = (3.6 + s * 7.8 + Math.min(5.5, Math.log2(1 + safeDegree) * 1.45)) * densityScale;
  if (options.isCenter) {
    return Math.min(18, Math.max(10, base * 1.25));
  }
  return Math.min(15.5, Math.max(2.6, base));
}

/** Edge stroke thickness (in screen pixels at zoom 1) driven directly by link weight (0..1). */
export function computeEdgeSize(weight: number, totalNodes = 0): number {
  const w = clamp01(weight);
  const scale = totalNodes > 1000 ? 0.65 : 1;
  return Math.max(0.5, (0.6 + w * 3.0) * scale);
}

function nodeLabel(node: GraphNode): string {
  return node.title && node.title.trim() !== "" ? node.title : node.id;
}

const LOCAL_RING1_RADIUS = 100;
const LOCAL_RING2_RADIUS = 210;
const LOCAL_OUTER_RADIUS = 280;

export interface BuildLocalOptions {
  /** Label nodes by concept id (e.g. "company/pricing") or title (default "title"). */
  labelMode?: "title" | "id";
  /** Compact sidebar sizing and ring spacing tuned for the Concept page mini graph card. */
  compact?: boolean;
  /** Dark theme flag for center-node contrast in compact mode. */
  isDark?: boolean;
}

/**
 * Builds a radial 1-to-2-hop Graphology graph centered on `centerId` for the Concept side panel.
 */
export function buildLocalGraph(
  data: GraphOutput,
  centerId: string,
  options: BuildLocalOptions = {},
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> {
  const compact = Boolean(options.compact);
  const isDark = Boolean(options.isDark);
  const graph = new Graph<SigmaNodeAttributes, SigmaEdgeAttributes>({
    type: "directed",
    multi: false,
  });
  const nodeMap = new Map<string, GraphNode>();
  for (const node of data.nodes) nodeMap.set(node.id, node);

  const folderColors = buildFolderColorMap(
    [...data.folders, ...data.nodes.map((node) => node.folder)],
    isDark,
  );

  // Undirected BFS to assign rings (0 = center, 1 = 1-hop, 2 = 2-hop, ...)
  const adj = new Map<string, string[]>();
  for (const edge of data.edges) {
    let a = adj.get(edge.source);
    if (!a) {
      a = [];
      adj.set(edge.source, a);
    }
    a.push(edge.target);
    let b = adj.get(edge.target);
    if (!b) {
      b = [];
      adj.set(edge.target, b);
    }
    b.push(edge.source);
  }

  const dist = new Map<string, number>();
  const parent = new Map<string, string>();
  if (nodeMap.has(centerId)) {
    dist.set(centerId, 0);
    const queue = [centerId];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      if (cur === undefined) break;
      const d = dist.get(cur) ?? 0;
      for (const next of adj.get(cur) ?? []) {
        if (!dist.has(next) && nodeMap.has(next)) {
          dist.set(next, d + 1);
          parent.set(next, cur);
          queue.push(next);
        }
      }
    }
  }

  const ring1 = data.nodes
    .filter((n) => dist.get(n.id) === 1)
    .sort((a, b) => a.folder.localeCompare(b.folder) || a.id.localeCompare(b.id));
  const ring2Connected = data.nodes
    .filter((n) => {
      const d = dist.get(n.id);
      return d !== undefined && d >= 2;
    })
    .sort((a, b) => a.folder.localeCompare(b.folder) || a.id.localeCompare(b.id));
  const disconnected = data.nodes
    .filter((n) => n.id !== centerId && !dist.has(n.id))
    .sort((a, b) => a.folder.localeCompare(b.folder) || a.id.localeCompare(b.id));

  const hasRing2 = ring2Connected.length > 0 || disconnected.length > 0;
  const ring1Radius = compact ? (hasRing2 ? 120 : 104) : LOCAL_RING1_RADIUS;
  const ring2Radius = compact ? 232 : LOCAL_RING2_RADIUS;
  const outerRadius = compact ? 296 : LOCAL_OUTER_RADIUS;
  // Slightly taller radial aspect ratio in compact mode uses portrait card space for vertical label separation
  const yScale = compact ? (hasRing2 ? 1.42 : 1.06) : 1;

  const angles = new Map<string, number>();
  const positions = new Map<string, { x: number; y: number }>();
  if (nodeMap.has(centerId)) {
    positions.set(centerId, { x: 0, y: 0 });
  }

  // Slight angular offset avoids horizontal colinearity with side labels
  const startAngle = ring1.length === 2 ? -Math.PI / 5 : -Math.PI / 6;
  ring1.forEach((node, idx) => {
    const angle = startAngle + (2 * Math.PI * idx) / Math.max(1, ring1.length);
    angles.set(node.id, angle);
    positions.set(node.id, {
      x: Math.cos(angle) * ring1Radius,
      y: Math.sin(angle) * ring1Radius * yScale,
    });
  });

  // Group ring-2 nodes near their ring-1 parent angle, bounded to that parent's angular sector
  const byParent = new Map<string, GraphNode[]>();
  for (const node of ring2Connected) {
    let ancestor = parent.get(node.id);
    while (ancestor !== undefined && !angles.has(ancestor) && ancestor !== centerId) {
      ancestor = parent.get(ancestor);
    }
    const p = ancestor && angles.has(ancestor) ? ancestor : centerId;
    let group = byParent.get(p);
    if (!group) {
      group = [];
      byParent.set(p, group);
    }
    group.push(node);
  }

  const sectorWidth = (2 * Math.PI) / Math.max(1, ring1.length);
  const ring2Angles: Array<{ id: string; angle: number }> = [];
  for (const [pId, group] of byParent) {
    const baseAngle = angles.get(pId) ?? 0;
    const maxSpread = ring1.length <= 1 ? Math.PI * 1.4 : sectorWidth * 0.78;
    const spread = Math.min(maxSpread, Math.max(0, group.length - 1) * 0.34);
    group.forEach((node, idx) => {
      const offset = group.length === 1 ? 0 : (idx / (group.length - 1) - 0.5) * spread;
      const angle = baseAngle + offset;
      ring2Angles.push({ id: node.id, angle });
    });
  }

  // In compact mode, relax ring-2 angles around the circle so crowded sectors never overlap circles
  if (compact && ring2Angles.length > 1) {
    const TWO_PI = Math.PI * 2;
    const norm = ring2Angles
      .map((item) => ({
        id: item.id,
        angle: ((item.angle % TWO_PI) + TWO_PI) % TWO_PI,
      }))
      .sort((a, b) => a.angle - b.angle || a.id.localeCompare(b.id));

    const minGap = Math.min(0.58, (TWO_PI * 0.92) / norm.length);
    for (let iter = 0; iter < 14; iter++) {
      let moved = false;
      for (let i = 0; i < norm.length; i++) {
        const cur = norm[i];
        const next = norm[(i + 1) % norm.length];
        if (!cur || !next) continue;
        // Keep angles unwrapped on R so circular pushes never flip ordering across 0/2π
        const rawDiff =
          i === norm.length - 1 ? next.angle + TWO_PI - cur.angle : next.angle - cur.angle;
        if (rawDiff < minGap) {
          const push = (minGap - rawDiff) * 0.5;
          cur.angle -= push;
          next.angle += push;
          moved = true;
        }
      }
      if (!moved) break;
    }

    const stagger = norm.length >= 12;
    norm.forEach((item, idx) => {
      const r = stagger ? ring2Radius * (idx % 2 === 0 ? 0.93 : 1.13) : ring2Radius;
      positions.set(item.id, {
        x: Math.cos(item.angle) * r,
        y: Math.sin(item.angle) * r * yScale,
      });
    });
  } else {
    for (const item of ring2Angles) {
      positions.set(item.id, {
        x: Math.cos(item.angle) * ring2Radius,
        y: Math.sin(item.angle) * ring2Radius * yScale,
      });
    }
  }

  // Spread any disconnected nodes on a distinct outer ring so they never overlap
  disconnected.forEach((node, idx) => {
    const angle =
      (2 * Math.PI * idx) / Math.max(1, disconnected.length) +
      Math.PI / Math.max(2, disconnected.length);
    positions.set(node.id, {
      x: Math.cos(angle) * outerRadius,
      y: Math.sin(angle) * outerRadius * yScale,
    });
  });

  // In compact 2-hop mode, gently adapt vertical aspect ratio so asymmetric graphs fill the portrait panel
  if (compact && hasRing2 && positions.size >= 4) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const pos of positions.values()) {
      if (pos.x < minX) minX = pos.x;
      if (pos.x > maxX) maxX = pos.x;
      if (pos.y < minY) minY = pos.y;
      if (pos.y > maxY) maxY = pos.y;
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    if (spanX > 40 && spanY > 40) {
      const targetAspect = 1.26;
      const currentAspect = spanY / spanX;
      const extraY = Math.max(0.88, Math.min(1.24, targetAspect / currentAspect));
      if (Math.abs(extraY - 1) > 0.02) {
        for (const [id, pos] of positions) {
          positions.set(id, { x: pos.x, y: pos.y * extraY });
        }
      }
    }
  }

  for (const node of data.nodes) {
    const isCenter = node.id === centerId;
    const hop = dist.get(node.id);
    const rawPos = positions.get(node.id);
    const x =
      rawPos && Number.isFinite(rawPos.x)
        ? rawPos.x
        : (hashUnit(node.id, "lx") - 0.5) * ring2Radius;
    const y =
      rawPos && Number.isFinite(rawPos.y)
        ? rawPos.y
        : (hashUnit(node.id, "ly") - 0.5) * ring2Radius * yScale;
    const baseSize = computeNodeSize(node.salience, node.degree, {
      isCenter,
      totalNodes: data.nodes.length,
    });
    const size = compact
      ? isCenter
        ? Math.min(10, Math.max(7.6, baseSize * 0.6))
        : hop === 1
          ? Math.min(7.2, Math.max(4.8, baseSize * 0.54))
          : Math.min(6.0, Math.max(4.2, baseSize * 0.46))
      : baseSize;
    const centerColor = isDark ? "#818cf8" : "#16161d";
    graph.addNode(node.id, {
      label: options.labelMode === "id" ? node.id : nodeLabel(node),
      ...(node.title ? { title: node.title } : {}),
      showLabel: true,
      x,
      y,
      size,
      color: isCenter
        ? centerColor
        : (folderColors.get(node.folder) ?? folderColor(node.folder, undefined, isDark)),
      shape: node.orphan ? "orphan" : "circle",
      zIndex: isCenter ? 10 : hop === 1 ? 4 : 1,
      conceptId: node.id,
      folder: node.folder,
      conceptType: node.type,
      salience: node.salience,
      reads: node.reads,
      degree: node.degree,
      orphan: node.orphan,
      isCenter,
      ...(hop !== undefined ? { hop } : {}),
    });
  }

  for (const edge of data.edges) {
    if (!graph.hasNode(edge.source) || !graph.hasNode(edge.target)) continue;
    if (graph.hasEdge(edge.source, edge.target)) continue;
    const rawEdgeSize = computeEdgeSize(edge.weight, data.nodes.length);
    const attrs: SigmaEdgeAttributes = {
      size: compact ? Math.max(0.7, rawEdgeSize * 0.62) : rawEdgeSize,
      color: isDark ? "#2e3142" : "#d5d5dd",
      weight: edge.weight,
    };
    if (edge.kind !== undefined) attrs.kind = edge.kind;
    if (edge.label !== undefined) attrs.label = edge.label;
    graph.addEdge(edge.source, edge.target, attrs);
  }

  return graph;
}

export type GraphSizeMetric = "salience" | "reads" | "degree";

export interface BuildExploreOptions {
  hideOrphans?: boolean;
  hideDrafts?: boolean;
  hideTasks?: boolean;
  sizeBy?: GraphSizeMetric;
  /** Maximum number of top nodes to label by default (default 12). */
  maxLabels?: number;
  /** Full folder list across the desk/timeline so cluster positions stay stable during as_of replay. */
  stableFolders?: readonly string[];
  /** Dark theme flag for harmonious folder and edge colors on dark canvas. */
  isDark?: boolean;
  /** Color assignment mode: `"project"` (project-consistent colors) or `"folder"` (top-level folder). */
  colorBy?: GraphColorBy;
  /** Full list of distinct project ids across the desk so project colors and cluster slots stay stable. */
  projectIds?: readonly string[];
}

interface PlacedNode {
  x: number;
  y: number;
  size: number;
}

/**
 * Spatial hash grid for O(1) collision checks when separating overlapping node seeds.
 */
class SpatialGrid {
  readonly #cellSize: number;
  readonly #cells = new Map<string, PlacedNode[]>();

  constructor(cellSize: number) {
    this.#cellSize = Math.max(1, cellSize);
  }

  #key(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  collides(x: number, y: number, size: number, minGap: number, sizeMultiplier: number): boolean {
    const cx = Math.floor(x / this.#cellSize);
    const cy = Math.floor(y / this.#cellSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = this.#cells.get(this.#key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const other of bucket) {
          const required = Math.max(minGap, (size + other.size) * sizeMultiplier);
          const ox = x - other.x;
          const oy = y - other.y;
          if (ox * ox + oy * oy < required * required) {
            return true;
          }
        }
      }
    }
    return false;
  }

  insert(node: PlacedNode): void {
    const cx = Math.floor(node.x / this.#cellSize);
    const cy = Math.floor(node.y / this.#cellSize);
    const key = this.#key(cx, cy);
    let bucket = this.#cells.get(key);
    if (!bucket) {
      bucket = [];
      this.#cells.set(key, bucket);
    }
    bucket.push(node);
  }
}

/**
 * Builds a fast, deterministic folder-clustered Graphology graph for Explore.
 * O(N + E): computes 5,000 non-overlapping node positions in a few milliseconds and keeps
 * coordinates stable across `as_of` time-slider replay frames.
 */
export function buildExploreGraph(
  data: GraphOutput,
  options: BuildExploreOptions = {},
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> {
  const graph = new Graph<SigmaNodeAttributes, SigmaEdgeAttributes>({
    type: "directed",
    multi: false,
  });

  const nodes = data.nodes
    .filter((n) => {
      if (options.hideOrphans && n.orphan) return false;
      if (options.hideDrafts && n.status === "draft") return false;
      if (options.hideTasks && isTaskNode(n)) return false;
      return true;
    })
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));

  const sizeBy = options.sizeBy ?? "salience";
  const colorBy: GraphColorBy = options.colorBy ?? "folder";
  let maxReads = 1;
  let maxDegree = 1;
  if (sizeBy === "reads" || sizeBy === "degree") {
    for (const n of nodes) {
      if (n.reads > maxReads) maxReads = n.reads;
      if (n.degree > maxDegree) maxDegree = n.degree;
    }
  }

  const hasClusteredProjectsOrTasks = nodes.some((n) => clusterKeyOf(n) !== n.folder);
  const hasTasks = nodes.some((n) => isTaskNode(n));

  const clusterList = hasClusteredProjectsOrTasks
    ? [
        ...new Set([
          ...nodes.map((n) => clusterKeyOf(n)),
          ...(options.projectIds ?? []),
          ...(options.stableFolders ?? []).filter((f) => f !== "projects" && f !== "tasks"),
        ]),
      ].sort((a, b) => a.localeCompare(b))
    : [
        ...new Set(
          options.stableFolders && options.stableFolders.length > 0
            ? options.stableFolders
            : data.folders,
        ),
      ].sort();

  const isDark = Boolean(options.isDark);
  const neutralColor = isDark ? ROOT_FOLDER_COLOR_DARK : ROOT_FOLDER_COLOR;
  const folderList = [
    ...new Set([
      ...(options.stableFolders ?? []),
      ...data.folders,
      ...nodes.map((node) => node.folder),
    ]),
  ].sort();
  const folderColors = buildFolderColorMap(folderList, isDark);

  const allProjectIds = [
    ...new Set([
      ...(options.projectIds ?? []),
      ...nodes.map((n) => projectKeyOfNode(n)).filter((pid): pid is string => pid !== null),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  const projectColors = buildProjectColorMap(allProjectIds, isDark);

  const metricValue = (n: GraphNode): number => {
    if (sizeBy === "reads") return n.reads;
    if (sizeBy === "degree") return n.degree;
    return n.salience;
  };
  const compareImportance = (a: GraphNode, b: GraphNode): number =>
    metricValue(b) - metricValue(a) ||
    Number(a.orphan) - Number(b.orphan) ||
    b.degree - a.degree ||
    b.reads - a.reads ||
    b.salience - a.salience ||
    a.id.localeCompare(b.id);
  const compareHubCandidate = (a: GraphNode, b: GraphNode): number =>
    Number(isTaskNode(a)) - Number(isTaskNode(b)) || compareImportance(a, b);

  // Pick the most important node in each cluster as its hub, preferring concepts over tasks.
  const nodesByCluster = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    const ck = clusterKeyOf(node);
    let list = nodesByCluster.get(ck);
    if (!list) {
      list = [];
      nodesByCluster.set(ck, list);
    }
    list.push(node);
  }
  const hubByCluster = new Map<string, string>();
  const hubNodes: GraphNode[] = [];
  for (const [cluster, clusterNodes] of nodesByCluster) {
    clusterNodes.sort(compareHubCandidate);
    const hub = clusterNodes[0];
    if (hub) {
      hubByCluster.set(cluster, hub.id);
      if (!isTaskNode(hub)) {
        hubNodes.push(hub);
      }
    }
  }
  hubNodes.sort(compareImportance);

  // Label each concept cluster hub by default; tasks never receive default labels (hover/selected still works).
  const hubCap = options.maxLabels ?? 24;
  const labeledIds = new Set<string>(hubNodes.slice(0, hubCap).map((n) => n.id));
  if (options.maxLabels !== undefined && labeledIds.size < options.maxLabels) {
    for (const node of nodes.slice().sort(compareImportance)) {
      if (labeledIds.size >= options.maxLabels) break;
      if (isTaskNode(node)) continue;
      labeledIds.add(node.id);
    }
  }

  const clusterCount = Math.max(1, clusterList.length);
  const avgPerCluster = Math.max(1, data.total_nodes / clusterCount);
  const runClusterForce = nodes.length <= 400 && data.total_nodes <= 400;

  // When a desk has >= 5 clusters including a central "company" cluster, place "company" at the
  // hub (0, 0) and distribute the remaining clusters on an outer circle; deterministic across replay.
  const centerCluster = clusterCount >= 5 && clusterList.includes("company") ? "company" : null;
  const outerClusters = centerCluster
    ? clusterList.filter((c) => c !== centerCluster)
    : clusterList;
  const outerCount = outerClusters.length;

  const clusterSpread = runClusterForce
    ? 44 + Math.sqrt(avgPerCluster) * 10
    : 44 + Math.sqrt(avgPerCluster) * 7.5;
  const baseRingRadius = runClusterForce
    ? Math.max(245, Math.min(340, 210 + outerCount * 14))
    : 220 + Math.sqrt(Math.max(10, data.total_nodes)) * 6.5;
  const chordSpreadMult = hasTasks ? 3.2 : 2.4;
  const minChordRing =
    outerCount <= 1 ? 0 : (clusterSpread * chordSpreadMult) / Math.sin(Math.PI / outerCount);
  const centerClearance = centerCluster ? clusterSpread * (hasTasks ? 3.2 : 2.65) : 0;
  const ringRadius = outerCount === 0 ? 0 : Math.max(baseRingRadius, minChordRing, centerClearance);

  const clusterCenters = new Map<string, { x: number; y: number }>();
  if (centerCluster !== null) {
    clusterCenters.set(centerCluster, { x: 0, y: 0 });
  }
  outerClusters.forEach((cluster, idx) => {
    // Rotate by half a sector when outerCount is divisible by 4 so no outer cluster sits on the
    // exact horizontal midline of the center hub (prevents horizontal label collisions across midline).
    const halfStep = outerCount >= 4 && outerCount % 4 === 0 ? Math.PI / outerCount : 0;
    const angle = (2 * Math.PI * idx) / Math.max(1, outerCount) - Math.PI / 2 + halfStep;
    clusterCenters.set(cluster, {
      x: Math.cos(angle) * ringRadius * 0.94,
      y: Math.sin(angle) * ringRadius * 1.04,
    });
  });

  const getClusterCenter = (cluster: string): { x: number; y: number } => {
    let center = clusterCenters.get(cluster);
    if (!center) {
      const fallbackAngle = hashUnit(cluster, "fa") * Math.PI * 2;
      center = {
        x: Math.cos(fallbackAngle) * ringRadius,
        y: Math.sin(fallbackAngle) * ringRadius,
      };
      clusterCenters.set(cluster, center);
    }
    return center;
  };

  const nodeSizeOf = (node: GraphNode): number => {
    const metricSalience =
      sizeBy === "reads"
        ? Math.log1p(Math.max(0, node.reads)) / Math.log1p(maxReads)
        : sizeBy === "degree"
          ? Math.log1p(Math.max(0, node.degree)) / Math.log1p(maxDegree)
          : node.salience;
    const base = computeNodeSize(metricSalience, sizeBy === "salience" ? node.degree : 0, {
      totalNodes: nodes.length,
    });
    const conceptSize = !runClusterForce
      ? base
      : node.orphan
        ? Math.max(4.0, Math.min(5.2, base * 0.56))
        : hubByCluster.get(clusterKeyOf(node)) === node.id
          ? Math.max(8.5, Math.min(12.5, base * 0.92))
          : Math.max(4.8, Math.min(8.0, base * 0.68));
    if (isTaskNode(node)) {
      return Math.min(4, Math.max(2.2, conceptSize * 0.6));
    }
    return conceptSize;
  };

  const positions = new Map<string, { x: number; y: number; size: number }>();

  if (runClusterForce) {
    // Deterministic seeded positions per cluster, followed by cluster-gravity force layout
    const simNodes: Array<{
      id: string;
      cluster: string;
      isHub: boolean;
      isTask: boolean;
      orphan: boolean;
      size: number;
      cx: number;
      cy: number;
      x: number;
      y: number;
      vx: number;
      vy: number;
      ringTarget: number;
      maxClusterR: number;
    }> = [];
    const indexById = new Map<string, number>();

    for (const [cluster, clusterNodes] of [...nodesByCluster.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const center = getClusterCenter(cluster);
      const hubId = hubByCluster.get(cluster);
      const connectedNonHub = clusterNodes.filter(
        (n) => n.id !== hubId && !isTaskNode(n) && !n.orphan,
      );
      const orphanList = clusterNodes.filter((n) => n.id !== hubId && !isTaskNode(n) && n.orphan);
      const taskList = clusterNodes.filter((n) => n.id !== hubId && isTaskNode(n));
      const innerR = Math.max(38, 28 + Math.sqrt(Math.max(1, connectedNonHub.length)) * 11);
      const orphanR = innerR + 30 + Math.sqrt(Math.max(1, orphanList.length)) * 8;
      // Place tasks on an outer ring (~1.4x concept ring radius) so concepts remain unobstructed.
      const taskR =
        Math.max(innerR * 1.4, innerR + 22) + Math.sqrt(Math.max(0, taskList.length)) * 5;
      const baseMaxClusterR = Math.max(70, Math.min(126, 42 + Math.sqrt(clusterNodes.length) * 19));
      const taskMaxClusterR = Math.max(baseMaxClusterR, taskR + 26);

      for (const node of clusterNodes) {
        const isHub = node.id === hubId;
        const task = isTaskNode(node);
        const size = nodeSizeOf(node);
        let x = center.x;
        let y = center.y;
        let ringTarget = orphanR;
        if (!isHub && task) {
          const k = taskList.indexOf(node);
          const count = taskList.length;
          const seedOffset = hashUnit(node.id, "ta") * 0.25;
          const ang = (2 * Math.PI * k) / Math.max(1, count) + seedOffset;
          const jitterR = taskR * (0.92 + hashUnit(node.id, "tr") * 0.16);
          x = center.x + Math.cos(ang) * jitterR;
          y = center.y + Math.sin(ang) * jitterR;
          ringTarget = jitterR;
        } else if (!isHub && !node.orphan) {
          const k = connectedNonHub.indexOf(node);
          const count = connectedNonHub.length;
          // Fan connected satellites symmetrically across the upper arc (+y is up in Sigma)
          // so the area directly below each cluster hub stays naturally open for its label.
          const span = Math.min(Math.PI * 1.4, Math.max(0, count - 1) * 0.65);
          const ang = count <= 1 ? Math.PI / 2 : Math.PI / 2 + (k / (count - 1) - 0.5) * span;
          x = center.x + Math.cos(ang) * innerR;
          y = center.y + Math.sin(ang) * innerR;
        } else if (!isHub && node.orphan) {
          const k = orphanList.indexOf(node);
          const count = orphanList.length;
          const ang =
            -Math.PI / 2 + Math.PI / Math.max(2, count) + (2 * Math.PI * k) / Math.max(1, count);
          x = center.x + Math.cos(ang) * orphanR;
          y = center.y + Math.sin(ang) * orphanR;
        }
        indexById.set(node.id, simNodes.length);
        simNodes.push({
          id: node.id,
          cluster,
          isHub,
          isTask: task,
          orphan: node.orphan,
          size,
          cx: center.x,
          cy: center.y,
          x,
          y,
          vx: 0,
          vy: 0,
          ringTarget,
          maxClusterR: task ? taskMaxClusterR : baseMaxClusterR,
        });
      }
    }

    const simEdges: Array<{ a: number; b: number; weight: number; sameCluster: boolean }> = [];
    const seenEdgePairs = new Set<string>();
    for (const edge of data.edges) {
      const a = indexById.get(edge.source);
      const b = indexById.get(edge.target);
      if (a === undefined || b === undefined || a === b) continue;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (seenEdgePairs.has(key)) continue;
      seenEdgePairs.add(key);
      const na = simNodes[a];
      const nb = simNodes[b];
      if (!na || !nb) continue;
      simEdges.push({
        a,
        b,
        weight: clamp01(edge.weight),
        sameCluster: na.cluster === nb.cluster,
      });
    }

    const hubIndexByCluster = new Map<string, number>();
    simNodes.forEach((sn, idx) => {
      if (sn.isHub) hubIndexByCluster.set(sn.cluster, idx);
    });

    const ITERATIONS = 90;
    for (let iter = 0; iter < ITERATIONS; iter++) {
      const cooling = 1 - (iter / ITERATIONS) * 0.65;

      // 1. Cluster gravity (strong anchor for hubs; tight orbit for concepts; outer ring for tasks/orphans)
      for (const n of simNodes) {
        if (n.isHub) {
          n.vx += (n.cx - n.x) * 0.3;
          n.vy += (n.cy - n.y) * 0.3;
        } else if (n.isTask || n.orphan) {
          const dx = n.x - n.cx;
          const dy = n.y - n.cy;
          const d = Math.hypot(dx, dy) || 1;
          const pull = (n.ringTarget - d) * 0.065;
          n.vx += (dx / d) * pull;
          n.vy += (dy / d) * pull;
        } else {
          const hubIdx = hubIndexByCluster.get(n.cluster);
          const hub = hubIdx !== undefined ? simNodes[hubIdx] : undefined;
          const tx = hub ? hub.x : n.cx;
          const ty = hub ? hub.y : n.cy;
          n.vx += (tx - n.x) * 0.095;
          n.vy += (ty - n.y) * 0.095;
        }
      }

      // 2. Edge springs: strong intra-cluster attraction, gentle cross-cluster pull
      for (const e of simEdges) {
        const a = simNodes[e.a];
        const b = simNodes[e.b];
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        if (e.sameCluster) {
          const rest = (a.size + b.size) * 2.1 + 18;
          const f = (dist - rest) * 0.085 * (0.65 + e.weight * 0.35);
          const fx = (dx / dist) * f;
          const fy = (dy / dist) * f;
          a.vx += fx * (a.isHub ? 0.25 : 1);
          a.vy += fy * (a.isHub ? 0.25 : 1);
          b.vx -= fx * (b.isHub ? 0.25 : 1);
          b.vy -= fy * (b.isHub ? 0.25 : 1);
        } else {
          const f = 0.008 * (0.5 + e.weight * 0.5);
          const fx = dx * f;
          const fy = dy * f;
          a.vx += fx * (a.isHub ? 0.15 : 1);
          a.vy += fy * (a.isHub ? 0.15 : 1);
          b.vx -= fx * (b.isHub ? 0.15 : 1);
          b.vy -= fy * (b.isHub ? 0.15 : 1);
        }
      }

      // 3. Pairwise repulsion: keep intra-cluster nodes clear and inter-cluster islands distinct
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i];
        if (!a) continue;
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j];
          if (!b) continue;
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let dist = Math.hypot(dx, dy);
          if (dist < 0.01) {
            const ang = ((i * 31 + j * 17) % 360) * (Math.PI / 180);
            dx = Math.cos(ang) * 0.5;
            dy = Math.sin(ang) * 0.5;
            dist = 0.5;
          }
          const sameCluster = a.cluster === b.cluster;
          const bothTasks = a.isTask && b.isTask;
          const minDist = sameCluster
            ? bothTasks
              ? (a.size + b.size) * 1.8 + 8
              : (a.size + b.size) * 2.2 + 22
            : (a.size + b.size) * 2.5 + 40;
          if (dist < minDist) {
            const push = (minDist - dist) * (sameCluster ? 0.34 : 0.42);
            const fx = (dx / dist) * push;
            const fy = (dy / dist) * push;
            a.vx -= fx * (a.isHub ? 0.25 : 0.55);
            a.vy -= fy * (a.isHub ? 0.25 : 0.55);
            b.vx += fx * (b.isHub ? 0.25 : 0.55);
            b.vy += fy * (b.isHub ? 0.25 : 0.55);
          } else if (sameCluster && dist < minDist * 1.75) {
            const rep = ((minDist * minDist) / (dist * dist)) * 0.45;
            const fx = (dx / dist) * rep;
            const fy = (dy / dist) * rep;
            a.vx -= fx * (a.isHub ? 0.15 : 0.5);
            a.vy -= fy * (a.isHub ? 0.15 : 0.5);
            b.vx += fx * (b.isHub ? 0.15 : 0.5);
            b.vy += fy * (b.isHub ? 0.15 : 0.5);
          }
        }
      }

      // 4. Integrate with damping and soft cluster radius containment
      const maxStep = 24 * cooling;
      for (const n of simNodes) {
        n.vx *= 0.72;
        n.vy *= 0.72;
        const speed = Math.hypot(n.vx, n.vy);
        if (speed > maxStep) {
          const s = maxStep / speed;
          n.vx *= s;
          n.vy *= s;
        }
        n.x += n.vx;
        n.y += n.vy;

        const rdx = n.x - n.cx;
        const rdy = n.y - n.cy;
        const rDist = Math.hypot(rdx, rdy);
        const cap = n.isHub ? 14 : n.maxClusterR;
        if (rDist > cap) {
          const pull = cap / rDist;
          n.x = n.cx + rdx * pull;
          n.y = n.cy + rdy * pull;
        }
      }
    }

    // 5. Final exact separation pass so no two nodes can overlap or crowd their rings
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i];
        if (!a) continue;
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j];
          if (!b) continue;
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let dist = Math.hypot(dx, dy);
          if (dist < 0.01) {
            dx = 1;
            dy = 0;
            dist = 1;
          }
          const sameCluster = a.cluster === b.cluster;
          const bothTasks = a.isTask && b.isTask;
          const req = sameCluster
            ? bothTasks
              ? (a.size + b.size) * 1.6 + 6
              : (a.size + b.size) * 2.1 + 18
            : (a.size + b.size) * 2.4 + 32;
          if (dist < req) {
            const overlap = (req - dist) * 0.52;
            const ux = dx / dist;
            const uy = dy / dist;
            const aWeight = a.isHub && !b.isHub ? 0.15 : !a.isHub && b.isHub ? 0.85 : 0.5;
            const bWeight = 1 - aWeight;
            a.x -= ux * overlap * aWeight;
            a.y -= uy * overlap * aWeight;
            b.x += ux * overlap * bWeight;
            b.y += uy * overlap * bWeight;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }

    for (const sn of simNodes) {
      positions.set(sn.id, { x: sn.x, y: sn.y, size: sn.size });
    }
  } else {
    // Fast O(N) spatial-grid cluster layout for large desks (> 400 nodes) and replay stability
    const minGap = Math.max(8, Math.min(34, (clusterSpread * 1.35) / Math.sqrt(avgPerCluster)));
    const sizeMultiplier = data.total_nodes > 500 ? 1.0 : 1.75;
    const grid = new SpatialGrid(Math.max(minGap, 44));

    for (const node of nodes) {
      const ck = clusterKeyOf(node);
      const center = getClusterCenter(ck);
      const size = nodeSizeOf(node);
      const task = isTaskNode(node);
      const angle = hashUnit(node.id, "ang") * Math.PI * 2;
      const rawR = Math.sqrt(hashUnit(node.id, "rad"));
      // Place tasks on an outer ring (~1.4x concept ring radius) around their cluster's concepts.
      const radialFactor = task
        ? 0.95 + rawR * 0.55
        : node.orphan
          ? 0.72 + rawR * 0.42
          : Math.max(
              0.16,
              (rawR * (1 - clamp01(node.salience) * 0.25)) / (1 + Math.log1p(node.degree) * 0.18),
            );
      const r = radialFactor * clusterSpread;

      const seedX = center.x + Math.cos(angle) * r;
      const seedY = center.y + Math.sin(angle) * r;

      let x = seedX;
      let y = seedY;
      const nodeGap = task ? Math.min(minGap, size * 2.2) : minGap;
      if (grid.collides(x, y, size, nodeGap, sizeMultiplier)) {
        const baseTheta = hashUnit(node.id, "sep") * Math.PI * 2;
        const stepRadius = Math.max(nodeGap * 0.65, size * 1.4);
        for (let attempt = 1; attempt <= 64; attempt++) {
          const theta = baseTheta + attempt * GOLDEN_ANGLE_RAD;
          const dist = stepRadius * Math.sqrt(attempt);
          const cx = seedX + Math.cos(theta) * dist;
          const cy = seedY + Math.sin(theta) * dist;
          if (!grid.collides(cx, cy, size, nodeGap, sizeMultiplier)) {
            x = cx;
            y = cy;
            break;
          }
          x = cx;
          y = cy;
        }
      }
      grid.insert({ x, y, size });
      positions.set(node.id, { x, y, size });
    }
  }

  for (const node of nodes) {
    const pos = positions.get(node.id) ?? { x: 0, y: 0, size: nodeSizeOf(node) };
    const cluster = clusterKeyOf(node);
    const isHub = hubByCluster.get(cluster) === node.id;
    const task = isTaskNode(node);
    const cKey = colorKeyOf(node, colorBy);
    const baseColor =
      colorBy === "project"
        ? (projectColors.get(cKey) ?? neutralColor)
        : (folderColors.get(cKey) ?? folderColor(cKey, undefined, isDark));
    const color = task ? hexToRgba(baseColor, 0.72) : baseColor;
    graph.addNode(node.id, {
      label: node.id,
      ...(node.title ? { title: node.title } : {}),
      showLabel: labeledIds.has(node.id),
      metricScore:
        metricValue(node) * 1000 +
        (isHub ? 500 : 0) +
        (node.orphan ? 0 : 100) +
        node.degree * 10 +
        node.reads +
        node.salience,
      x: pos.x,
      y: pos.y,
      size: pos.size,
      color,
      shape: node.orphan ? "orphan" : "circle",
      zIndex: task ? 0 : node.orphan ? 0 : isHub ? 8 : 1 + Math.min(5, node.degree),
      conceptId: node.id,
      folder: node.folder,
      clusterKey: cluster,
      isTask: task,
      conceptType: node.type,
      salience: node.salience,
      reads: node.reads,
      degree: node.degree,
      orphan: node.orphan,
      isHub,
    });
  }

  for (const edge of data.edges) {
    if (!graph.hasNode(edge.source) || !graph.hasNode(edge.target)) continue;
    if (graph.hasEdge(edge.source, edge.target)) continue;
    const srcCluster =
      graph.getNodeAttribute(edge.source, "clusterKey") ??
      graph.getNodeAttribute(edge.source, "folder");
    const dstCluster =
      graph.getNodeAttribute(edge.target, "clusterKey") ??
      graph.getNodeAttribute(edge.target, "folder");
    const crossFolder = srcCluster !== dstCluster;
    const baseEdgeSize = computeEdgeSize(edge.weight, nodes.length);
    const attrs: SigmaEdgeAttributes = {
      size: crossFolder ? Math.max(0.5, baseEdgeSize * 0.42) : Math.max(0.8, baseEdgeSize * 0.65),
      color: isDark ? (crossFolder ? "#212330" : "#2e3142") : crossFolder ? "#e6e6eb" : "#d5d5dd",
      weight: edge.weight,
      crossFolder,
    };
    if (edge.kind !== undefined) attrs.kind = edge.kind;
    if (edge.label !== undefined) attrs.label = edge.label;
    graph.addEdge(edge.source, edge.target, attrs);
  }

  return graph;
}

// =========================================================================
// Graph Mode Overlays (O(V + E) Map/Set passes over a cloned base graph)
// =========================================================================

export const LAST_NIGHT_NODE_COLORS: Record<GraphLastNightNodeAction, string> = {
  added: "#10b981",
  updated: "#3b82f6",
  archived: "#64748b",
  salience_up: "#f59e0b",
  salience_down: "#f43f5e",
};

export const LAST_NIGHT_NODE_COLORS_DARK: Record<GraphLastNightNodeAction, string> = {
  added: "#34d399",
  updated: "#56b4f9",
  archived: "#8b90a6",
  salience_up: "#fbbf24",
  salience_down: "#fb7185",
};

export function lastNightNodeColor(action: GraphLastNightNodeAction, isDark = false): string {
  return isDark ? LAST_NIGHT_NODE_COLORS_DARK[action] : LAST_NIGHT_NODE_COLORS[action];
}

export const LAST_NIGHT_EDGE_COLORS: Record<GraphLastNightEdgeAction, string> = {
  strengthened: "#10b981",
  added: "#10b981",
  weakened: "#f43f5e",
  retyped: "#3b82f6",
};

export const HEALTH_OVERLAY_COLORS = {
  orphan: "#f59e0b",
  island: "#8b5cf6",
  duplicate: "#f43f5e",
  islandEdge: "#a78bfa",
} as const;

export const HEALTH_OVERLAY_COLORS_DARK = {
  orphan: "#fbbf24",
  island: "#c084fc",
  duplicate: "#fb7185",
  islandEdge: "#d8b4fe",
} as const;

export function healthOverlayColors(isDark = false): {
  readonly orphan: string;
  readonly island: string;
  readonly duplicate: string;
  readonly islandEdge: string;
} {
  return isDark ? HEALTH_OVERLAY_COLORS_DARK : HEALTH_OVERLAY_COLORS;
}

export const AGENT_ACCESS_COLORS: Record<AclAccess, { light: string; dark: string }> = {
  write: { light: "#10b981", dark: "#34d399" },
  read: { light: "#3b82f6", dark: "#60a5fa" },
  none: { light: "#fca5a5", dark: "#fb7185" },
};

function lerpChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function rgbHex(r: number, g: number, b: number): string {
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/**
 * Maps a normalized 0..1 heat score to a cool-to-hot gradient:
 * slate (0.0) -> amber (0.35) -> orange (0.7) -> red (1.0).
 */
export function heatColor(heat: number, isDark = false): string {
  const h = clamp01(heat);
  const stops: readonly [number, [number, number, number]][] = isDark
    ? [
        [0, [71, 85, 105]], // slate-600
        [0.35, [245, 158, 11]], // amber-500
        [0.7, [249, 115, 22]], // orange-500
        [1, [239, 68, 68]], // red-500
      ]
    : [
        [0, [148, 163, 184]], // slate-400
        [0.35, [245, 158, 11]], // amber-500
        [0.7, [234, 88, 12]], // orange-600
        [1, [220, 38, 38]], // red-600
      ];
  for (let i = 0; i < stops.length - 1; i++) {
    const start = stops[i];
    const end = stops[i + 1];
    if (!start || !end) continue;
    if (h >= start[0] && h <= end[0]) {
      const span = end[0] - start[0] || 1;
      const t = (h - start[0]) / span;
      return rgbHex(
        lerpChannel(start[1][0], end[1][0], t),
        lerpChannel(start[1][1], end[1][1], t),
        lerpChannel(start[1][2], end[1][2], t),
      );
    }
  }
  const last = stops[stops.length - 1];
  return last ? rgbHex(last[1][0], last[1][1], last[1][2]) : "#dc2626";
}

export function dimNodeColor(isDark: boolean): string {
  return isDark ? "#2a2d3d" : "#d4d4dc";
}

export function dimEdgeColor(isDark: boolean): string {
  return isDark ? "#181a24" : "#ebebf0";
}

/**
 * Applies the "Last night" sleep overlay in O(V + E).
 * Highlights added/updated/archived/salience-changed nodes and changed edges while dimming untouched items.
 */
export function applyLastNightOverlay(
  base: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  data: GraphLastNightOutput,
  isDark = false,
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> {
  const next = base.copy() as Graph<SigmaNodeAttributes, SigmaEdgeAttributes>;
  const nodeActionById = new Map<string, GraphLastNightNodeAction>();
  for (const item of data.nodes) {
    nodeActionById.set(item.id, item.action);
  }
  const edgeActionByKey = new Map<string, GraphLastNightEdgeAction>();
  for (const item of data.edges) {
    edgeActionByKey.set(`${item.source}\0${item.target}`, item.action);
    edgeActionByKey.set(`${item.target}\0${item.source}`, item.action);
  }

  const dimNode = dimNodeColor(isDark);
  const dimEdge = dimEdgeColor(isDark);
  const showChangedLabels = nodeActionById.size <= 150;

  next.forEachNode((nodeId, attrs) => {
    const action = nodeActionById.get(nodeId);
    if (action) {
      next.mergeNodeAttributes(nodeId, {
        color: lastNightNodeColor(action, isDark),
        size: Math.max(attrs.size, 7),
        zIndex: 10,
        ...(showChangedLabels ? { showLabel: true } : {}),
      });
    } else {
      next.mergeNodeAttributes(nodeId, {
        color: dimNode,
        zIndex: 0,
        showLabel: false,
      });
    }
  });

  next.forEachEdge((edgeKey, attrs, source, target) => {
    const action = edgeActionByKey.get(`${source}\0${target}`);
    if (action) {
      next.mergeEdgeAttributes(edgeKey, {
        color: LAST_NIGHT_EDGE_COLORS[action],
        size: Math.max(attrs.size * 1.8, 2.2),
      });
    } else {
      next.mergeEdgeAttributes(edgeKey, {
        color: dimEdge,
        size: Math.min(attrs.size, 0.7),
      });
    }
  });

  return next;
}

/**
 * Applies the "Health" mode overlay in O(V + E).
 * Highlights orphans (amber dashed ring), small islands (violet), and duplicate pairs (rose).
 */
export function applyHealthOverlay(
  base: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  data: GraphHealthOutput,
  isDark = false,
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> {
  const next = base.copy() as Graph<SigmaNodeAttributes, SigmaEdgeAttributes>;
  const orphanIds = new Set<string>();
  for (const o of data.orphans) orphanIds.add(o.id);

  const islandIds = new Set<string>();
  for (const isl of data.islands) {
    for (const n of isl.nodes) islandIds.add(n.id);
  }

  const duplicateIds = new Set<string>();
  for (const dup of data.duplicates) {
    duplicateIds.add(dup.a);
    duplicateIds.add(dup.b);
  }

  const dimNode = dimNodeColor(isDark);
  const dimEdge = dimEdgeColor(isDark);
  const overlayColors = healthOverlayColors(isDark);
  const totalFlagged = orphanIds.size + islandIds.size + duplicateIds.size;
  const labelFlagged = totalFlagged <= 150;

  next.forEachNode((nodeId, attrs) => {
    const isDup = duplicateIds.has(nodeId);
    const isOrphan = orphanIds.has(nodeId) || attrs.orphan;
    const isIsland = islandIds.has(nodeId);

    if (isDup) {
      next.mergeNodeAttributes(nodeId, {
        color: overlayColors.duplicate,
        shape: isOrphan ? "orphan" : "circle",
        size: Math.max(attrs.size, 7.5),
        zIndex: 12,
        ...(labelFlagged ? { showLabel: true } : {}),
      });
    } else if (isOrphan) {
      next.mergeNodeAttributes(nodeId, {
        color: overlayColors.orphan,
        shape: "orphan",
        size: Math.max(attrs.size, 6.5),
        zIndex: 10,
        ...(labelFlagged ? { showLabel: true } : {}),
      });
    } else if (isIsland) {
      next.mergeNodeAttributes(nodeId, {
        color: overlayColors.island,
        shape: "circle",
        size: Math.max(attrs.size, 7),
        zIndex: 9,
        ...(labelFlagged ? { showLabel: true } : {}),
      });
    } else {
      next.mergeNodeAttributes(nodeId, {
        color: dimNode,
        zIndex: 0,
        showLabel: false,
      });
    }
  });

  next.forEachEdge((edgeKey, attrs, source, target) => {
    if (islandIds.has(source) && islandIds.has(target)) {
      next.mergeEdgeAttributes(edgeKey, {
        color: overlayColors.islandEdge,
        size: Math.max(attrs.size * 1.4, 1.6),
      });
    } else {
      next.mergeEdgeAttributes(edgeKey, {
        color: dimEdge,
        size: Math.min(attrs.size, 0.7),
      });
    }
  });

  return next;
}

/**
 * Applies the "Agent view" ACL overlay in O(V + E).
 * Colors nodes by effective access: write (emerald), read (blue), none (muted red/dimmed).
 */
export function applyAgentViewOverlay(
  base: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  data: GraphAgentViewOutput,
  isDark = false,
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> {
  const next = base.copy() as Graph<SigmaNodeAttributes, SigmaEdgeAttributes>;
  const accessById = new Map<string, AclAccess>();
  for (const item of data.nodes) {
    accessById.set(item.id, item.access);
  }

  const dimEdge = dimEdgeColor(isDark);
  const liveEdge = isDark ? "#3a3e54" : "#cbd5e1";

  next.forEachNode((nodeId, attrs) => {
    const access = accessById.get(nodeId) ?? "none";
    const palette = AGENT_ACCESS_COLORS[access];
    const color = isDark ? palette.dark : palette.light;
    if (access === "none") {
      next.mergeNodeAttributes(nodeId, {
        color,
        size: Math.max(3.5, attrs.size * 0.78),
        zIndex: 0,
        showLabel: false,
      });
    } else {
      next.mergeNodeAttributes(nodeId, {
        color,
        zIndex: access === "write" ? 8 : 5,
      });
    }
  });

  next.forEachEdge((edgeKey, attrs, source, target) => {
    const srcAccess = accessById.get(source) ?? "none";
    const dstAccess = accessById.get(target) ?? "none";
    if (srcAccess === "none" || dstAccess === "none") {
      next.mergeEdgeAttributes(edgeKey, {
        color: dimEdge,
        size: Math.min(attrs.size, 0.6),
      });
    } else {
      next.mergeEdgeAttributes(edgeKey, {
        color: liveEdge,
      });
    }
  });

  return next;
}

/**
 * Applies the "Heat" usage overlay in O(V + E).
 * Colors nodes on a cool-to-hot gradient and scales node size smoothly by heat score.
 */
export function applyHeatOverlay(
  base: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  data: GraphHeatOutput,
  isDark = false,
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> {
  const next = base.copy() as Graph<SigmaNodeAttributes, SigmaEdgeAttributes>;
  const heatById = new Map<string, number>();
  for (const item of data.nodes) {
    heatById.set(item.id, clamp01(item.heat));
  }

  const largeGraph = next.order > 500;
  const minSize = largeGraph ? 3.5 : 5;
  const maxBoost = largeGraph ? 7.5 : 13;

  next.forEachNode((nodeId) => {
    const heat = heatById.get(nodeId) ?? 0;
    next.mergeNodeAttributes(nodeId, {
      color: heatColor(heat, isDark),
      size: Number((minSize + heat * maxBoost).toFixed(2)),
      zIndex: Math.round(heat * 10),
    });
  });

  return next;
}
