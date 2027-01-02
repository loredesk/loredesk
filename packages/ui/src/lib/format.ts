import type { Content, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

function collectPlainText(node: Root | RootContent | Content, out: string[]): void {
  switch (node.type) {
    case "text":
    case "inlineCode":
      out.push(node.value);
      return;
    case "code":
      out.push(node.value, " ");
      return;
    case "image":
      if (node.alt) out.push(node.alt);
      return;
    case "break":
      out.push(" ");
      return;
    case "thematicBreak":
    case "html":
    case "definition":
      return;
    default: {
      if ("children" in node && Array.isArray(node.children)) {
        const before = out.length;
        for (const child of node.children) {
          collectPlainText(child as Content, out);
        }
        if (
          out.length > before &&
          (node.type === "paragraph" ||
            node.type === "heading" ||
            node.type === "listItem" ||
            node.type === "blockquote")
        ) {
          out.push(" ");
        }
      }
    }
  }
}

/** Strips YAML frontmatter and Markdown syntax into single-spaced plain text for search snippets. */
export function stripMarkdownSnippet(input: string): string {
  const withoutFrontmatter = input.replace(FRONTMATTER_RE, "");
  const tree = fromMarkdown(withoutFrontmatter);
  const parts: string[] = [];
  collectPlainText(tree, parts);
  return parts.join("").replace(/\s+/g, " ").trim();
}

const ESCAPED_PIPE_PLACEHOLDER = "\uE001";
const DOUBLE_PIPE_PLACEHOLDER = "\uE000";
const INLINE_FENCE_BLOCK_RE =
  /(^|[ \t…])(`{3,}|~{3,})([A-Za-z0-9_+.#-]*)[ \t]+([^\n]*?)[ \t]+\2(?=$|[ \t…])/g;
const LEADING_FENCE_RE = /(^|…)[ \t]*(?:`{3,}|~{3,})[A-Za-z0-9_+.#-]*(?:[ \t]+|(?=$|…))/g;
const MID_FENCE_RE = /[ \t]+(?:`{3,}|~{3,})[A-Za-z0-9_+.#-]*(?=\s|$|…)/g;
const HEADING_HASH_RE = /(^|\n|…[ \t]*)#{1,6}[ \t]+/g;
const MULTI_TABLE_SEP_RE = /(?:^|(?<=[\s…|]))\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?(?=$|[\s…|])/g;
const SINGLE_TABLE_SEP_RE =
  /(?:^|(?<=[\s…]))(?:\|\s*(?::?-{2,}:?|:-+:?|:?-+:)\s*\|?|\|?\s*(?::?-{2,}:?|:-+:?|:?-+:)\s*\|)(?=$|[\s…])/g;
const TABLE_SEP_CELL_ONLY_RE = /^(?::?-{2,}:?|:-+:?|:?-+:)$/;

/**
 * Formats a Knowledge search snippet or concept description into clean plain text,
 * sanitizing leftover Markdown fences, heading hashes, and flattened GFM table pipes.
 */
export function formatKnowledgePreview(input: string): string {
  if (!input) return "";

  const protectedInput = input
    .replace(/\\\|/g, ESCAPED_PIPE_PLACEHOLDER)
    .replace(INLINE_FENCE_BLOCK_RE, "$1$4");

  let text = stripMarkdownSnippet(protectedInput);

  // 1. Preserve `||` operators and any remaining escaped `\|`.
  text = text.replace(/\\\|/g, ESCAPED_PIPE_PLACEHOLDER).replace(/\|\|/g, DOUBLE_PIPE_PLACEHOLDER);

  // 2. Strip leftover code fences (with attached language name) at start, whitespace, or `…`.
  text = text.replace(LEADING_FENCE_RE, "$1").replace(MID_FENCE_RE, " ");

  // 3. Strip Markdown heading markers `#`..`######` followed by space at start, line start, or after `…`.
  text = text.replace(HEADING_HASH_RE, "$1");

  // 4. Strip flattened table separator runs.
  text = text.replace(MULTI_TABLE_SEP_RE, " ").replace(SINGLE_TABLE_SEP_RE, " ");

  // 5–7. Convert tabular pipe text into ` · ` separated cells while preserving `…` edges and single `a|b`.
  text = text.replace(/\s+/g, " ").trim();
  if (text === "" || text === "…") return "";

  const hasLeadingEllipsis = text.startsWith("…");
  const hasTrailingEllipsis = text.endsWith("…");
  const core = text.slice(hasLeadingEllipsis ? 1 : 0, hasTrailingEllipsis ? -1 : undefined).trim();

  if (core === "") return "";

  const pipeCount = (core.match(/\|/g) ?? []).length;
  const isTabular =
    core.startsWith("|") || core.endsWith("|") || /\s\|\s/.test(core) || pipeCount >= 2;

  let result: string;
  if (isTabular) {
    const cells = core
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0 && !TABLE_SEP_CELL_ONLY_RE.test(cell));
    if (cells.length === 0) return "";
    const joined = cells.join(" · ");
    result = `${hasLeadingEllipsis ? "…" : ""}${joined}${hasTrailingEllipsis ? "…" : ""}`;
  } else {
    result = text;
  }

  result = result
    .replaceAll(DOUBLE_PIPE_PLACEHOLDER, "||")
    .replaceAll(ESCAPED_PIPE_PLACEHOLDER, "|")
    .replace(/\s+/g, " ")
    .trim();

  return result === "…" ? "" : result;
}

export function formatConceptTypeLabel(type: string): string {
  return type.trim().toLowerCase() || "concept";
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

export function formatShortDate(iso: string): string {
  if (iso.length >= 10) return iso.slice(0, 10);
  return iso;
}

export function priorityLabel(priority: number): string {
  switch (priority) {
    case 0:
      return "P0 Urgent";
    case 1:
      return "P1 High";
    case 2:
      return "P2 Normal";
    default:
      return "P3 Low";
  }
}

export function shortPriorityLabel(priority: number): string {
  switch (priority) {
    case 0:
      return "Urgent";
    case 1:
      return "High";
    case 2:
      return "Normal";
    default:
      return "Low";
  }
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const diffSec = Math.round((nowMs - t) / 1000);
  if (diffSec < 60) return "now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMo = Math.round(diffDay / 30);
  if (diffMo < 12) return `${diffMo}mo`;
  return `${Math.round(diffDay / 365)}y`;
}

export function formatRelativeTimeLong(iso: string, nowMs = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const diffSec = Math.round((nowMs - t) / 1000);
  if (diffSec < 60) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} ${diffHr === 1 ? "hour" : "hours"} ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay} ${diffDay === 1 ? "day" : "days"} ago`;
  return formatShortDate(iso);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function formatDayMonth(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""}`;
}

export function formatClockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

const TWO_DAYS_MS = 2 * 86_400_000;

function dedupePreserveOrder(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (v !== "" && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/**
 * Builds up to 5 deduplicated tick labels for the Explore "As of" timeline slider.
 * Uses date labels ("16 Dec") when the timeline spans >= 2 days, HH:MM times when
 * spanning < 2 days with distinct minutes, and change IDs ("c-1") when all sampled
 * changes fall within the same minute. Never repeats identical labels.
 */
export function buildTimelineTicks(timeline: readonly { id: string; at: string }[]): string[] {
  const n = timeline.length;
  if (n === 0) return [];

  const rawIndices =
    n <= 5
      ? Array.from({ length: n }, (_, i) => i)
      : [
          0,
          Math.floor((n - 1) * 0.25),
          Math.floor((n - 1) * 0.5),
          Math.floor((n - 1) * 0.75),
          n - 1,
        ];
  const sampled = [...new Set(rawIndices)]
    .map((i) => timeline[i])
    .filter((item): item is { id: string; at: string } => item !== undefined);

  if (sampled.length === 0) return [];

  const firstMs = new Date(timeline[0]?.at ?? "").getTime();
  const lastMs = new Date(timeline[n - 1]?.at ?? "").getTime();
  const hasValidSpan = !Number.isNaN(firstMs) && !Number.isNaN(lastMs);

  if (hasValidSpan && lastMs - firstMs >= TWO_DAYS_MS) {
    return dedupePreserveOrder(sampled.map((c) => formatDayMonth(c.at)));
  }

  const timeLabels = dedupePreserveOrder(sampled.map((c) => formatClockTime(c.at)));
  if (sampled.length === 1 || timeLabels.length >= 2) {
    return timeLabels;
  }

  return dedupePreserveOrder(sampled.map((c) => c.id));
}

export function formatListTime(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffHr = Math.abs(nowMs - d.getTime()) / 3_600_000;
  if (diffHr < 24) return formatClockTime(iso);
  return formatDayMonth(iso);
}

export function formatDueDate(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffDays = Math.round((d.getTime() - nowMs) / 86_400_000);
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "tomorrow";
  if (diffDays === -1) return "yesterday";
  return `${DAYS[d.getUTCDay()] ?? ""}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""}`;
}

export function formatLeaseRemaining(leaseUntil: string, nowMs = Date.now()): string | null {
  const t = new Date(leaseUntil).getTime();
  if (Number.isNaN(t)) return null;
  const diffMin = Math.round((t - nowMs) / 60_000);
  if (diffMin <= 0) return "expiring";
  if (diffMin < 60) return `${diffMin} min left`;
  const diffHr = Math.round(diffMin / 60);
  return `${diffHr}h left`;
}

export function shortTaskId(id: string): string {
  return id.startsWith("tasks/") ? id.slice("tasks/".length) : id;
}

export function stripActorPrefix(actorId: string): string {
  return actorId.replace(/^(agent|human):/, "");
}

export function actorDisplayName(actorId: string, knownName?: string): string {
  if (knownName && knownName.trim() !== "") return knownName.trim();
  const slug = stripActorPrefix(actorId);
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function actorInitials(actorId: string, knownName?: string): string {
  const name = actorDisplayName(actorId, knownName);
  const words = name.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

export function deriveDeskName(dbPath?: string): string {
  if (!dbPath || dbPath === ":memory:") return "Loredesk";
  const base = dbPath.split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/\.(db|sqlite3?|lore)$/i, "");
  if (!stem || stem.toLowerCase() === "lore" || stem.toLowerCase() === "loredesk") {
    return "Loredesk";
  }
  return stem
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function folderLabel(folder: string): string {
  return folder === "" ? "(root)" : folder;
}

export function isValidActorId(value: string): boolean {
  return /^(human|agent):[a-z0-9][a-z0-9-_]*$/.test(value.trim());
}

export interface FormattedChangeLabel {
  title: string;
  targetId?: string;
}

const PROPOSE_CLOSURE_RE = /^propose(?:d)?\s+closure\s+for\s+task\s+([^\s]+)(?:\s|$)/i;
const APPROVE_CLOSURE_RE = /^approve(?:d)?\s+closure\s+for\s+task\s+([^\s]+)(?:\s|$)/i;
const DISMISS_CLOSURE_RE = /^dismiss(?:ed)?\s+closure\s+for\s+task\s+([^\s]+)(?:\s|$)/i;
const CONCEPT_ACTION_RE =
  /^(?:create|update|publish draft|archive|delete)\s+([a-z0-9][a-z0-9-_]*(?:\/[a-z0-9][a-z0-9-_]*)+)(?:\s+from\s+UI)?$/i;

/**
 * Formats a desk ChangeSummary (or partial change metadata) into a readable human label
 * instead of raw strings like `"write change"` or `"propose closure for task tasks/t-..."`.
 */
export function formatChangeLabel(ch: {
  kind?: string;
  message?: string;
  reverts?: string;
}): FormattedChangeLabel {
  const kind = (ch.kind ?? "").trim().toLowerCase();
  const raw = (ch.message ?? "").trim();

  const proposeMatch = raw.match(PROPOSE_CLOSURE_RE);
  if (proposeMatch?.[1]) {
    return { title: "Proposed task closure", targetId: proposeMatch[1] };
  }

  const approveMatch = raw.match(APPROVE_CLOSURE_RE);
  if (approveMatch?.[1]) {
    return { title: "Approved task closure", targetId: approveMatch[1] };
  }

  const dismissMatch = raw.match(DISMISS_CLOSURE_RE);
  if (dismissMatch?.[1]) {
    return { title: "Dismissed task closure", targetId: dismissMatch[1] };
  }

  const lower = raw.toLowerCase();
  const isGeneric =
    raw === "" ||
    lower === "write change" ||
    lower === "change" ||
    (kind !== "" && lower === `${kind} change`);

  if (!isGeneric) {
    const actionMatch = raw.match(CONCEPT_ACTION_RE);
    if (actionMatch?.[1]) {
      const targetId = actionMatch[1];
      if (/^create\s+/i.test(raw)) return { title: "Created page", targetId };
      if (/^publish draft\s+/i.test(raw)) return { title: "Published draft", targetId };
      if (/^(?:archive|delete)\s+/i.test(raw)) return { title: "Archived page", targetId };
      return { title: "Updated page", targetId };
    }
    return { title: raw };
  }

  switch (kind) {
    case "write":
      return { title: "Updated page" };
    case "create":
      return { title: "Created page" };
    case "delete":
    case "archive":
      return { title: "Archived page" };
    case "revert":
      return {
        title: ch.reverts ? `Restored before ${ch.reverts}` : "Restored version",
      };
    case "tag":
      return { title: "Tagged desk state" };
    case "task":
      return { title: "Updated task" };
    case "import":
      return { title: "Imported knowledge" };
    case "sleep":
      return { title: "Sleep consolidation" };
    default:
      return { title: "Updated page" };
  }
}
