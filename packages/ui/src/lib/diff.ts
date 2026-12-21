export type ActorKind = "agent" | "human" | "system";

/**
 * Classifies an actor id into `"agent"`, `"human"`, or `"system"`.
 * `agent:*` and `sleep` are agents; `human:*` are humans; everything else is system.
 */
export function classifyActor(actor?: string): ActorKind {
  const trimmed = actor?.trim().toLowerCase() ?? "";
  if (trimmed === "sleep" || trimmed.startsWith("agent:")) return "agent";
  if (trimmed.startsWith("human:")) return "human";
  return "system";
}

export interface ParsedDiffLine {
  oldLine: number | null;
  newLine: number | null;
  kind: "add" | "del" | "context";
  text: string;
}

export type DiffDisplayItem =
  | { type: "line"; line: ParsedDiffLine }
  | { type: "collapsed"; id: string; count: number; lines: ParsedDiffLine[] };

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

export type SplitDisplayItem =
  | { type: "pair"; left: ParsedDiffLine | null; right: ParsedDiffLine | null }
  | { type: "collapsed"; id: string; count: number; lines: ParsedDiffLine[] };

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const HEADER_PREFIXES = ["Index:", "===", "---", "+++", "\\ No newline"];

/**
 * Parses a unified diff patch (e.g. from `createTwoFilesPatch`) into structured lines
 * with tracked `oldLine` and `newLine` numbers.
 */
export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
  if (patch === "") return [];
  const rawLines = patch.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const out: ParsedDiffLine[] = [];
  let oldLn = 1;
  let newLn = 1;
  let seenHunk = false;

  for (const raw of rawLines) {
    if (HEADER_PREFIXES.some((prefix) => raw.startsWith(prefix))) {
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      oldLn = Number.parseInt(hunkMatch[1] ?? "1", 10);
      newLn = Number.parseInt(hunkMatch[3] ?? "1", 10);
      seenHunk = true;
      continue;
    }
    if (!seenHunk && raw.startsWith("@@")) {
      seenHunk = true;
      continue;
    }

    if (raw.startsWith("+")) {
      out.push({
        oldLine: null,
        newLine: newLn++,
        kind: "add",
        text: raw.slice(1),
      });
    } else if (raw.startsWith("-")) {
      out.push({
        oldLine: oldLn++,
        newLine: null,
        kind: "del",
        text: raw.slice(1),
      });
    } else {
      out.push({
        oldLine: oldLn++,
        newLine: newLn++,
        kind: "context",
        text: raw.startsWith(" ") ? raw.slice(1) : raw,
      });
    }
  }

  return out;
}

/**
 * Collapses contiguous runs of unchanged context lines longer than `collapseThreshold` (default 4)
 * into interactive expandable blocks, keeping `contextAroundEdits` (default 2) lines around edits.
 */
export function collapseUnchangedContext(
  lines: readonly ParsedDiffLine[],
  options: { collapseThreshold?: number; contextAroundEdits?: number } = {},
): DiffDisplayItem[] {
  const threshold = options.collapseThreshold ?? 4;
  const keepAround = options.contextAroundEdits ?? 2;
  const items: DiffDisplayItem[] = [];

  let i = 0;
  let collapseIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line) break;

    if (line.kind !== "context") {
      items.push({ type: "line", line });
      i++;
      continue;
    }

    const runStart = i;
    while (i < lines.length && lines[i]?.kind === "context") {
      i++;
    }
    const run = lines.slice(runStart, i);

    if (run.length <= threshold) {
      for (const ctxLine of run) {
        items.push({ type: "line", line: ctxLine });
      }
      continue;
    }

    const hasEditBefore = runStart > 0;
    const hasEditAfter = i < lines.length;

    const leadingKeep = hasEditBefore ? Math.min(keepAround, run.length) : 0;
    const trailingKeep = hasEditAfter ? Math.min(keepAround, run.length - leadingKeep) : 0;

    // If neither before nor after has edits (all-context patch), keep leading context lines.
    const effectiveLeading =
      !hasEditBefore && !hasEditAfter ? Math.min(keepAround, run.length) : leadingKeep;
    const hiddenStart = effectiveLeading;
    const hiddenEnd = run.length - trailingKeep;

    if (hiddenEnd <= hiddenStart) {
      for (const ctxLine of run) {
        items.push({ type: "line", line: ctxLine });
      }
      continue;
    }

    for (let k = 0; k < hiddenStart; k++) {
      const ctxLine = run[k];
      if (ctxLine) items.push({ type: "line", line: ctxLine });
    }

    const hidden = run.slice(hiddenStart, hiddenEnd);
    items.push({
      type: "collapsed",
      id: `ctx-${collapseIdx++}-${hidden[0]?.oldLine ?? runStart}`,
      count: hidden.length,
      lines: hidden,
    });

    for (let k = hiddenEnd; k < run.length; k++) {
      const ctxLine = run[k];
      if (ctxLine) items.push({ type: "line", line: ctxLine });
    }
  }

  return items;
}

/**
 * Pairs contiguous deletion and addition blocks side-by-side for desktop Split diff view.
 */
export function buildSplitRows(rows: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = [];
  let i = 0;

  while (i < rows.length) {
    const item = rows[i];
    if (!item) break;

    if (item.kind === "context") {
      out.push({ left: item, right: item });
      i++;
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];

    while (i < rows.length && rows[i]?.kind === "del") {
      const delLine = rows[i];
      if (delLine) dels.push(delLine);
      i++;
    }
    while (i < rows.length && rows[i]?.kind === "add") {
      const addLine = rows[i];
      if (addLine) adds.push(addLine);
      i++;
    }

    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      out.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }

  return out;
}

/**
 * Converts collapsed unified display items into split display items, preserving
 * collapsible unchanged context blocks across both columns.
 */
export function buildSplitDisplayItems(items: readonly DiffDisplayItem[]): SplitDisplayItem[] {
  const out: SplitDisplayItem[] = [];
  let buffer: ParsedDiffLine[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    for (const pair of buildSplitRows(buffer)) {
      out.push({ type: "pair", left: pair.left, right: pair.right });
    }
    buffer = [];
  };

  for (const item of items) {
    if (item.type === "collapsed") {
      flush();
      out.push(item);
    } else {
      buffer.push(item.line);
    }
  }
  flush();

  return out;
}
