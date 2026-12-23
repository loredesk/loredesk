import type { Link, Nodes, Paragraph } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

/** OKF v0.2 §5.1 `generated` provenance mapping. */
export interface OkfGenerated {
  by: string;
  at?: string;
}

/** OKF v0.2 §5.2 `verified` entry. */
export interface OkfVerification {
  by: string;
  at: string;
}

/** OKF v0.2 `usage_window` range (`from` and `to` ISO dates/timestamps). */
export interface OkfUsageWindow {
  from: string;
  to: string;
}

/** OKF v0.2 §4.3 `sources` provenance entry. */
export interface OkfSource {
  resource: string;
  id?: string;
  title?: string;
  author?: string;
  usage_count?: number;
  last_modified?: string;
  usage_window?: OkfUsageWindow;
}

/** OKF v0.2 §5.4 lifecycle status values. */
export type OkfStatus = "draft" | "stable" | "deprecated";

/** OKF v0.2 §5.3 derived trust tiers. */
export type OkfTrustTier = "unverified" | "machine-confirmed" | "human-reviewed";

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseOkfVerification(raw: unknown): OkfVerification | undefined {
  if (!isPlainObject(raw)) return undefined;
  const by = nonEmptyString(raw.by);
  const at = nonEmptyString(raw.at);
  if (by === undefined || at === undefined) return undefined;
  return { by, at };
}

function parseOkfUsageWindow(raw: unknown): OkfUsageWindow | undefined {
  if (!isPlainObject(raw)) return undefined;
  const from = nonEmptyString(raw.from);
  const to = nonEmptyString(raw.to);
  if (from === undefined || to === undefined) return undefined;
  return { from, to };
}

function parseIsoTimestampMs(value: string): number | undefined {
  const trimmed = value.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return undefined;
  // Reject calendar rollovers on date-only strings (e.g. "2026-02-30").
  if (trimmed.length === 10 && new Date(ms).toISOString().slice(0, 10) !== trimmed) {
    return undefined;
  }
  return ms;
}

function mdastText(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if ("alt" in node && typeof node.alt === "string") return node.alt;
  if ("children" in node) {
    return node.children.map((child) => mdastText(child as Nodes)).join("");
  }
  return "";
}

function findFirstLink(node: Nodes): Link | undefined {
  if (node.type === "link") return node;
  if ("children" in node) {
    for (const child of node.children) {
      const found = findFirstLink(child as Nodes);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Validates an OKF v0.2 `generated` mapping (`{ by, at? }`).
 * Returns `undefined` when `raw` is not a plain object with a non-empty string `by`
 * (or when `at` is present but not a non-empty string).
 */
export function parseOkfGenerated(raw: unknown): OkfGenerated | undefined {
  if (!isPlainObject(raw)) return undefined;
  const by = nonEmptyString(raw.by);
  if (by === undefined) return undefined;
  if (raw.at === undefined) return { by };
  const at = nonEmptyString(raw.at);
  if (at === undefined) return undefined;
  return { by, at };
}

/**
 * Normalizes OKF v0.2 `verified` per §5.2 & §11 MUST rule:
 * treats a bare `{ by, at }` mapping as a 1-element array `[{ by, at }]` and validates entries.
 */
export function normalizeOkfVerified(raw: unknown): OkfVerification[] | undefined {
  if (isPlainObject(raw)) {
    const single = parseOkfVerification(raw);
    return single ? [single] : undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  const entries: OkfVerification[] = [];
  for (const item of raw) {
    const parsed = parseOkfVerification(item);
    if (parsed !== undefined) entries.push(parsed);
  }
  return entries.length > 0 ? entries : undefined;
}

/**
 * Derives the OKF v0.2 §5.3 trust tier from a `verified` value:
 * - no valid verifications -> `"unverified"`
 * - any `verified[].by` starting with `"human:"` -> `"human-reviewed"`
 * - otherwise -> `"machine-confirmed"`
 */
export function deriveOkfTrustTier(verified: unknown): OkfTrustTier {
  const entries = normalizeOkfVerified(verified);
  if (!entries || entries.length === 0) return "unverified";
  if (entries.some((entry) => entry.by.startsWith("human:"))) return "human-reviewed";
  return "machine-confirmed";
}

/**
 * Evaluates OKF v0.2 §5.5 staleness: stale when `now >= stale_after` (valid ISO date comparison).
 * Returns `false` when `staleAfter` is absent or not a valid ISO date/timestamp.
 */
export function isOkfStale(staleAfter: string | undefined, now?: Date | string): boolean {
  if (staleAfter === undefined) return false;
  const staleAfterMs = parseIsoTimestampMs(staleAfter);
  if (staleAfterMs === undefined) return false;

  let nowMs: number | undefined;
  if (now === undefined) {
    nowMs = Date.now();
  } else if (now instanceof Date) {
    const t = now.getTime();
    nowMs = Number.isNaN(t) ? undefined : t;
  } else {
    nowMs = parseIsoTimestampMs(now);
  }
  if (nowMs === undefined) return false;
  return nowMs >= staleAfterMs;
}

/**
 * Validates an OKF v0.2 `sources` array, requiring each kept entry to have a non-empty
 * string `resource` and preserving optional `id`, `title`, `author`, `usage_count`,
 * `last_modified`, and `usage_window`.
 */
export function parseOkfSources(raw: unknown): OkfSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: OkfSource[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const resource = nonEmptyString(item.resource);
    if (resource === undefined) continue;
    const source: OkfSource = { resource };
    const id = nonEmptyString(item.id);
    if (id !== undefined) source.id = id;
    const title = nonEmptyString(item.title);
    if (title !== undefined) source.title = title;
    const author = nonEmptyString(item.author);
    if (author !== undefined) source.author = author;
    if (
      typeof item.usage_count === "number" &&
      Number.isFinite(item.usage_count) &&
      item.usage_count >= 0
    ) {
      source.usage_count = item.usage_count;
    }
    const lastModified = nonEmptyString(item.last_modified);
    if (lastModified !== undefined) source.last_modified = lastModified;
    const usageWindow = parseOkfUsageWindow(item.usage_window);
    if (usageWindow !== undefined) source.usage_window = usageWindow;
    out.push(source);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * OKF v0.2 §13.1 fallback for v0.1 documents: uses `mdast-util-from-markdown` to locate a
 * `# Citations` or `## Citations` heading followed by a list, extracting Markdown links
 * (`- [Title](url)` -> `{ resource: url, title: Title }`) and bare URLs/paths
 * (`- https://...` -> `{ resource: "https://..." }`).
 */
export function extractLegacyCitations(body: string): OkfSource[] {
  // Fast-path: skip full mdast parse when the body cannot possibly contain a Citations heading.
  if (body.trim() === "" || !/citations/i.test(body)) return [];
  const tree = fromMarkdown(body);
  const sources: OkfSource[] = [];
  let inCitations = false;

  for (const node of tree.children) {
    if (node.type === "heading") {
      if (inCitations) break;
      if (
        (node.depth === 1 || node.depth === 2) &&
        mdastText(node).trim().toLowerCase() === "citations"
      ) {
        inCitations = true;
      }
      continue;
    }
    if (!inCitations) continue;
    if (node.type !== "list") continue;

    for (const item of node.children) {
      const paragraph = item.children.find(
        (child): child is Paragraph => child.type === "paragraph",
      );
      if (!paragraph) continue;
      const link = findFirstLink(paragraph);
      if (link !== undefined) {
        const resource = link.url.trim();
        if (resource === "") continue;
        const title = mdastText(link).trim();
        if (title !== "" && title !== resource) {
          sources.push({ resource, title });
        } else {
          sources.push({ resource });
        }
      } else {
        const resource = mdastText(paragraph).trim();
        if (resource !== "") {
          sources.push({ resource });
        }
      }
    }
  }

  return sources;
}
