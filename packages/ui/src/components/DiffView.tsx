import type { PhrasingContent, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  buildSplitDisplayItems,
  collapseUnchangedContext,
  type ParsedDiffLine,
  parseUnifiedPatch,
} from "../lib/diff.js";
import type { DiffOutput, FieldChange } from "../lib/types.js";

export interface DiffViewProps {
  diff: DiffOutput;
  compact?: boolean;
  /** Display mode for full diff view (defaults to `"unified"`). */
  mode?: "unified" | "split";
  /** Omit the built-in top header bar when the parent renders its own diff card header. */
  hideHeader?: boolean;
  /** Optional left column header label in Split mode. */
  leftLabel?: string;
  /** Optional right column header label in Split mode. */
  rightLabel?: string;
  /** Optional cap on displayed compact diff rows, with a footer link to view the rest. */
  maxLines?: number;
  onShowFullDiff?: () => void;
}

export interface CompactDiffRow {
  kind: "add" | "del" | "context" | "ellipsis";
  text: string;
}

const DIFF_HEADER_PREFIXES = ["Index:", "===", "+++", "---", "\\ No newline"];

/**
 * Strips leading Markdown block markers (heading hashes, list bullets/numbers, blockquote markers)
 * from a single diff line for clean compact display.
 */
export function stripCompactMarkdownPrefix(line: string): string {
  let text = line.trimStart();
  text = text.replace(/^#{1,6}\s+/, "");
  text = text.replace(/^>\s*/, "");
  text = text.replace(/^(?:[-*+]|\d+[.)])\s+/, "");
  return text;
}

function renderCompactPhrasing(nodes: readonly PhrasingContent[]): ComponentChildren[] {
  return nodes.map((node, idx) => {
    const key = `${node.type}-${idx}`;
    switch (node.type) {
      case "text":
        return node.value;
      case "strong":
        return <strong key={key}>{renderCompactPhrasing(node.children)}</strong>;
      case "emphasis":
        return <em key={key}>{renderCompactPhrasing(node.children)}</em>;
      case "inlineCode":
        return (
          <code key={key} class="diff-inline-code">
            {node.value}
          </code>
        );
      case "link":
        return <span key={key}>{renderCompactPhrasing(node.children)}</span>;
      case "image":
        return node.alt ?? "";
      case "break":
        return " ";
      case "html":
        return node.value;
      default:
        return null;
    }
  });
}

function renderCompactBlocks(nodes: readonly RootContent[]): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node) continue;
    if (node.type === "paragraph" || node.type === "heading") {
      out.push(...renderCompactPhrasing(node.children));
    } else if (node.type === "blockquote") {
      out.push(...renderCompactBlocks(node.children));
    } else if (node.type === "list") {
      for (const item of node.children) {
        out.push(...renderCompactBlocks(item.children as RootContent[]));
      }
    } else if (node.type === "code" || node.type === "html") {
      out.push(node.value);
    }
  }
  return out;
}

/**
 * Renders a single compact diff line with leading Markdown list/heading markers stripped
 * and inline Markdown emphasis (**bold**, *italic*, `code`, [text](link) -> text) formatted.
 */
export function renderCompactDiffContent(rawLine: string): ComponentChildren {
  const cleaned = stripCompactMarkdownPrefix(rawLine);
  if (cleaned === "") return " ";
  const tree: Root = fromMarkdown(cleaned);
  const rendered = renderCompactBlocks(tree.children);
  return rendered.length > 0 ? rendered : cleaned;
}

/**
 * Extracts changed lines plus `contextLines` (default 1) of surrounding context
 * from a unified diff patch, collapsing skipped unchanged runs and inter-hunk
 * gaps into single `"⋯"` ellipsis rows.
 */
export function buildCompactDiffLines(patch: string, contextLines = 1): CompactDiffRow[] {
  if (patch === "") return [];
  const rawLines = patch.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const hunks: string[][] = [];
  let current: string[] | null = null;
  for (const line of rawLines) {
    if (DIFF_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      continue;
    }
    if (line.startsWith("@@")) {
      if (current && current.length > 0) hunks.push(current);
      current = [];
      continue;
    }
    if (!current) current = [];
    current.push(line);
  }
  if (current && current.length > 0) hunks.push(current);

  const out: CompactDiffRow[] = [];
  const pushEllipsis = () => {
    if (out.length === 0 || out[out.length - 1]?.kind !== "ellipsis") {
      out.push({ kind: "ellipsis", text: "⋯" });
    }
  };

  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h];
    if (!hunk) continue;
    if (h > 0 && out.length > 0) {
      pushEllipsis();
    }

    const isChanged = hunk.map((l) => l.startsWith("+") || l.startsWith("-"));
    const keep = new Array<boolean>(hunk.length).fill(false);
    for (let i = 0; i < hunk.length; i++) {
      if (!isChanged[i]) continue;
      const start = Math.max(0, i - contextLines);
      const end = Math.min(hunk.length - 1, i + contextLines);
      for (let j = start; j <= end; j++) {
        keep[j] = true;
      }
    }

    let skipping = false;
    for (let i = 0; i < hunk.length; i++) {
      const line = hunk[i] ?? "";
      if (keep[i]) {
        if (skipping) {
          pushEllipsis();
          skipping = false;
        }
        const kind: CompactDiffRow["kind"] = line.startsWith("+")
          ? "add"
          : line.startsWith("-")
            ? "del"
            : "context";
        out.push({ kind, text: line });
      } else {
        skipping = true;
      }
    }
    if (skipping && out.length > 0) {
      pushEllipsis();
    }
  }

  return out;
}

function formatScalarValue(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string") return value === "" ? '""' : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function FrontmatterChip({ change }: { change: FieldChange }) {
  if (Array.isArray(change.from) || Array.isArray(change.to)) {
    const fromItems = Array.isArray(change.from) ? change.from.map(String) : [];
    const toItems = Array.isArray(change.to) ? change.to.map(String) : [];
    const removed = fromItems.filter((item) => !toItems.includes(item));
    const added = toItems.filter((item) => !fromItems.includes(item));
    if (removed.length > 0 || added.length > 0) {
      return (
        <span class="fm-chip">
          <span>{change.field}:</span>
          {removed.map((item) => (
            <span key={`rem-${item}`} class="fm-del">
              −{item}
            </span>
          ))}
          {added.map((item) => (
            <span key={`add-${item}`} class="fm-add">
              +{item}
            </span>
          ))}
        </span>
      );
    }
  }

  return (
    <span class="fm-chip">
      <span>{change.field}:</span>
      <span class="fm-del">{formatScalarValue(change.from)}</span>
      <span aria-hidden="true">→</span>
      <span class="fm-add">{formatScalarValue(change.to)}</span>
    </span>
  );
}

function UnifiedLineRow({ line }: { line: ParsedDiffLine }) {
  const cls =
    line.kind === "add" ? "diff-row is-add" : line.kind === "del" ? "diff-row is-del" : "diff-row";
  const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
  const mobileLn = line.newLine ?? line.oldLine;
  return (
    <div class={cls}>
      <span class="diff-ln diff-ln-old">{line.oldLine ?? ""}</span>
      <span class="diff-ln diff-ln-new">{line.newLine ?? ""}</span>
      <span class="diff-ln diff-ln-mobile">{mobileLn ?? ""}</span>
      <span class="diff-sign" aria-hidden="true">
        {sign}
      </span>
      <span class="diff-code">{line.text || " "}</span>
    </div>
  );
}

function SplitLineRow({
  left,
  right,
}: {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}) {
  const leftCls = !left ? "is-empty" : left.kind === "del" ? "is-del" : "";
  const rightCls = !right ? "is-empty" : right.kind === "add" ? "is-add" : "";
  return (
    <div class="split-row">
      <div class={`split-cell${leftCls ? ` ${leftCls}` : ""}`}>
        <span class="diff-ln">{left?.oldLine ?? ""}</span>
        <span class="diff-sign" aria-hidden="true">
          {left?.kind === "del" ? "−" : " "}
        </span>
        <span class="diff-code">{left ? left.text || " " : " "}</span>
      </div>
      <div class={`split-cell${rightCls ? ` ${rightCls}` : ""}`}>
        <span class="diff-ln">{right?.newLine ?? ""}</span>
        <span class="diff-sign" aria-hidden="true">
          {right?.kind === "add" ? "+" : " "}
        </span>
        <span class="diff-code">{right ? right.text || " " : " "}</span>
      </div>
    </div>
  );
}

export function DiffView({
  diff,
  compact = false,
  mode = "unified",
  hideHeader = false,
  leftLabel,
  rightLabel,
  maxLines,
  onShowFullDiff,
}: DiffViewProps) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    setExpandedIds(new Set());
  }, [diff.id, diff.from, diff.to, diff.patch]);

  const parsedLines = useMemo(
    () => (compact ? [] : parseUnifiedPatch(diff.patch)),
    [compact, diff.patch],
  );
  const displayItems = useMemo(() => collapseUnchangedContext(parsedLines), [parsedLines]);
  const splitItems = useMemo(
    () => (mode === "split" ? buildSplitDisplayItems(displayItems) : []),
    [mode, displayItems],
  );

  const expandGroup = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  if (compact) {
    const rawCompactRows = buildCompactDiffLines(diff.patch, 1);

    // Trim leading/trailing ellipsis and blank-only context lines in compact cards so the
    // card opens cleanly on the first real change without a stray blank header band.
    let start = 0;
    while (
      start < rawCompactRows.length &&
      (rawCompactRows[start]?.kind === "ellipsis" ||
        (rawCompactRows[start]?.kind === "context" && rawCompactRows[start]?.text.trim() === ""))
    ) {
      start++;
    }
    let end = rawCompactRows.length;
    while (
      end > start &&
      (rawCompactRows[end - 1]?.kind === "ellipsis" ||
        (rawCompactRows[end - 1]?.kind === "context" &&
          rawCompactRows[end - 1]?.text.trim() === ""))
    ) {
      end--;
    }
    const trimmedCompactRows = rawCompactRows.slice(start, end);

    let compactRows = trimmedCompactRows;
    let hiddenCount = 0;
    if (maxLines !== undefined && trimmedCompactRows.length > maxLines) {
      let sliceEnd = maxLines;
      while (sliceEnd > 1 && trimmedCompactRows[sliceEnd - 1]?.kind === "ellipsis") {
        sliceEnd--;
      }
      compactRows = trimmedCompactRows.slice(0, sliceEnd);
      hiddenCount = trimmedCompactRows
        .slice(sliceEnd)
        .filter((r) => r.kind === "add" || r.kind === "del").length;
      if (hiddenCount === 0) {
        hiddenCount = trimmedCompactRows.length - sliceEnd;
      }
    }

    return (
      <div class="diff-view diff-compact">
        {diff.frontmatter.length > 0 && (
          <div class="diff-frontmatter">
            <table class="diff-fm-table">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Before (v{diff.from})</th>
                  <th>After (v{diff.to})</th>
                </tr>
              </thead>
              <tbody>
                {diff.frontmatter.map((change) => (
                  <tr key={change.field}>
                    <td class="mono">{change.field}</td>
                    <td class="diff-del mono">
                      {change.from === undefined ? "—" : JSON.stringify(change.from)}
                    </td>
                    <td class="diff-add mono">
                      {change.to === undefined ? "—" : JSON.stringify(change.to)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {compactRows.length > 0 ? (
          <>
            <div class="diff-compact-body">
              {compactRows.map((row, idx) => {
                if (row.kind === "ellipsis") {
                  return (
                    <div key={idx} class="diff-line diff-ellipsis">
                      ···
                    </div>
                  );
                }
                let cls = "diff-line";
                if (row.kind === "add") cls += " diff-add";
                else if (row.kind === "del") cls += " diff-del";

                const hasSign = row.kind === "add" || row.kind === "del";
                const sign = hasSign ? row.text.slice(0, 1) : "";
                const rawContent = hasSign
                  ? row.text.slice(1)
                  : row.text.startsWith(" ")
                    ? row.text.slice(1)
                    : row.text;

                return (
                  <div key={idx} class={cls}>
                    <span class="diff-gutter" aria-hidden="true">
                      {sign}
                    </span>
                    <span class="diff-text">{renderCompactDiffContent(rawContent)}</span>
                  </div>
                );
              })}
            </div>
            {hiddenCount > 0 &&
              (onShowFullDiff ? (
                <button type="button" class="diff-more-btn" onClick={onShowFullDiff}>
                  +{hiddenCount} more {hiddenCount === 1 ? "line" : "lines"} · View full diff
                </button>
              ) : (
                <div class="diff-more-static">
                  +{hiddenCount} more {hiddenCount === 1 ? "line" : "lines"}
                </div>
              ))}
          </>
        ) : (
          diff.frontmatter.length === 0 && (
            <p class="muted" style={{ margin: "8px 10px", fontSize: "12px" }}>
              No differences between v{diff.from} and v{diff.to}.
            </p>
          )
        )}
      </div>
    );
  }

  return (
    <div class={hideHeader ? "diff-view diff-view-embedded" : "diff-view"}>
      {!hideHeader && (
        <div class="diff-header">
          <strong>
            Diff v{diff.from} → v{diff.to}
          </strong>
        </div>
      )}

      {diff.frontmatter.length > 0 && (
        <div class="fm-strip" data-testid="diff-frontmatter-strip">
          <span class="fm-label">
            Frontmatter · {diff.frontmatter.length}{" "}
            {diff.frontmatter.length === 1 ? "change" : "changes"}
          </span>
          {diff.frontmatter.map((change) => (
            <FrontmatterChip key={change.field} change={change} />
          ))}
        </div>
      )}

      {parsedLines.length === 0 ? (
        <div class="diff-empty-state" data-testid="diff-empty-state">
          {diff.frontmatter.length === 0
            ? `No differences between v${diff.from} and v${diff.to}.`
            : `Body unchanged between v${diff.from} and v${diff.to}.`}
        </div>
      ) : mode === "split" ? (
        <div class="diff-body" data-diff-mode="split">
          <div class="split-head">
            <div class="split-head-cell">
              <span class="mono">{leftLabel ?? `v${diff.from}`}</span>
              <span>Before</span>
            </div>
            <div class="split-head-cell">
              <span class="mono">{rightLabel ?? `v${diff.to}`}</span>
              <span>After</span>
            </div>
          </div>
          {splitItems.map((item, idx) => {
            if (item.type === "collapsed") {
              if (expandedIds.has(item.id)) {
                return item.lines.map((line, lIdx) => (
                  <SplitLineRow key={`${item.id}-${lIdx}`} left={line} right={line} />
                ));
              }
              return (
                <button
                  key={item.id}
                  type="button"
                  class="diff-expand-row"
                  onClick={() => expandGroup(item.id)}
                >
                  ⋯ Show {item.count} unchanged {item.count === 1 ? "line" : "lines"}
                </button>
              );
            }
            return <SplitLineRow key={`s-${idx}`} left={item.left} right={item.right} />;
          })}
        </div>
      ) : (
        <div class="diff-body" data-diff-mode="unified">
          {displayItems.map((item, idx) => {
            if (item.type === "collapsed") {
              if (expandedIds.has(item.id)) {
                return item.lines.map((line, lIdx) => (
                  <UnifiedLineRow key={`${item.id}-${lIdx}`} line={line} />
                ));
              }
              return (
                <button
                  key={item.id}
                  type="button"
                  class="diff-expand-row"
                  onClick={() => expandGroup(item.id)}
                >
                  ⋯ Show {item.count} unchanged {item.count === 1 ? "line" : "lines"}
                </button>
              );
            }
            return <UnifiedLineRow key={`u-${idx}`} line={item.line} />;
          })}
        </div>
      )}
    </div>
  );
}
