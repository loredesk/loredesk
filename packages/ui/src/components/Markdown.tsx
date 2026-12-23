import type { Content, ListItem, PhrasingContent, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { conceptHref, resolveMarkdownConceptLink } from "../lib/router.js";
import { Link } from "./Link.js";

export interface MarkdownProps {
  source: string;
  /** Current concept id, used to resolve relative `.md` links. */
  conceptId?: string;
  /** Optional set of existing concept IDs to mark unresolved wikilinks. */
  knownConceptIds?: ReadonlySet<string>;
}

const WIKILINK_RE = /\[\[([^[\]|]+?)(?:\|([^[\]]+?))?\]\]/g;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNSAFE_TARGET_RE = /[<>'"\\]/;

function resolveWikilinkTarget(rawTarget: string, conceptId?: string): string | undefined {
  const trimmed = rawTarget.trim();
  if (
    trimmed === "" ||
    URI_SCHEME_RE.test(trimmed) ||
    trimmed.startsWith("//") ||
    UNSAFE_TARGET_RE.test(trimmed)
  ) {
    return undefined;
  }

  // Only explicit ./ or ../ wikilinks resolve relative to the current concept folder;
  // desk-root wikilinks like [[decisions/auth]] resolve from the desk root.
  const isExplicitRelative = trimmed.startsWith("./") || trimmed.startsWith("../");
  const resolved = isExplicitRelative
    ? resolveMarkdownConceptLink(trimmed, conceptId)
    : resolveMarkdownConceptLink(`/${trimmed.replace(/^\/+/, "")}`);
  if (resolved) {
    if (URI_SCHEME_RE.test(resolved) || UNSAFE_TARGET_RE.test(resolved)) {
      return undefined;
    }
    return resolved;
  }

  const fallback = trimmed.replace(/\.md$/i, "").replace(/^\/+/, "").trim();
  if (
    fallback === "" ||
    URI_SCHEME_RE.test(fallback) ||
    fallback.startsWith("//") ||
    UNSAFE_TARGET_RE.test(fallback)
  ) {
    return undefined;
  }
  return fallback;
}

/**
 * Splits a Markdown text node on `[[target]]` and `[[target|Label]]` wikilinks,
 * returning Preact `<Link>` nodes for safe concept targets and plain escaped text
 * for everything else (including unsafe URI schemes or malformed targets).
 */
export function renderTextWithWikilinks(
  text: string,
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
): ComponentChildren {
  if (!text.includes("[[")) {
    return text;
  }

  const out: ComponentChildren[] = [];
  WIKILINK_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null = WIKILINK_RE.exec(text);

  while (match !== null) {
    const start = match.index;
    if (start > lastIndex) {
      out.push(text.slice(lastIndex, start));
    }

    const fullMatch = match[0];
    const rawTarget = (match[1] ?? "").trim();
    const explicitLabel = match[2]?.trim();
    const resolvedId = resolveWikilinkTarget(rawTarget, conceptId);

    if (!resolvedId) {
      out.push(fullMatch);
    } else {
      const label =
        explicitLabel && explicitLabel !== ""
          ? explicitLabel
          : rawTarget.split("/").pop() || rawTarget;
      const isUnresolved = knownConceptIds !== undefined && !knownConceptIds.has(resolvedId);
      out.push(
        <Link
          key={`wikilink-${start}-${resolvedId}`}
          href={conceptHref(resolvedId)}
          class={isUnresolved ? "md-concept-link md-wikilink-unresolved" : "md-concept-link"}
          title={isUnresolved ? `${resolvedId} (not created yet)` : resolvedId}
        >
          {label}
        </Link>,
      );
    }

    lastIndex = start + fullMatch.length;
    match = WIKILINK_RE.exec(text);
  }

  if (lastIndex === 0) {
    return text;
  }
  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

function renderPhrasing(
  nodes: readonly PhrasingContent[],
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
  insideLink = false,
): ComponentChildren[] {
  return nodes.map((node, index) => {
    const key = `${node.type}-${index}`;
    switch (node.type) {
      case "text":
        return insideLink
          ? node.value
          : renderTextWithWikilinks(node.value, conceptId, knownConceptIds);
      case "inlineCode":
        return <code key={key}>{node.value}</code>;
      case "strong":
        return (
          <strong key={key}>
            {renderPhrasing(node.children, conceptId, knownConceptIds, insideLink)}
          </strong>
        );
      case "emphasis":
        return (
          <em key={key}>{renderPhrasing(node.children, conceptId, knownConceptIds, insideLink)}</em>
        );
      case "break":
        return <br key={key} />;
      case "link": {
        const targetConcept = resolveMarkdownConceptLink(node.url, conceptId);
        if (targetConcept) {
          return (
            <Link
              key={key}
              href={conceptHref(targetConcept)}
              class="md-concept-link"
              title={node.title ?? targetConcept}
            >
              {renderPhrasing(node.children, conceptId, knownConceptIds, true)}
            </Link>
          );
        }
        const safeUrl =
          node.url.startsWith("http://") ||
          node.url.startsWith("https://") ||
          node.url.startsWith("mailto:") ||
          node.url.startsWith("#")
            ? node.url
            : "#";
        return (
          <a
            key={key}
            href={safeUrl}
            title={node.title ?? undefined}
            target={safeUrl.startsWith("#") ? undefined : "_blank"}
            rel={safeUrl.startsWith("#") ? undefined : "noopener noreferrer"}
          >
            {renderPhrasing(node.children, conceptId, knownConceptIds, true)}
          </a>
        );
      }
      case "image": {
        const safeSrc =
          node.url.startsWith("http://") ||
          node.url.startsWith("https://") ||
          node.url.startsWith("/")
            ? node.url
            : "";
        if (!safeSrc) return node.alt ?? "";
        return <img key={key} src={safeSrc} alt={node.alt ?? ""} title={node.title ?? undefined} />;
      }
      case "html":
        return <code key={key}>{node.value}</code>;
      default:
        return null;
    }
  });
}

function renderListItem(
  item: ListItem,
  key: string,
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
): ComponentChildren {
  return <li key={key}>{renderBlocks(item.children as Content[], conceptId, knownConceptIds)}</li>;
}

function renderBlocks(
  nodes: readonly (RootContent | Content)[],
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
  keyPrefix = "",
): ComponentChildren[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}${node.type}-${index}`;
    switch (node.type) {
      case "heading": {
        const children = renderPhrasing(node.children, conceptId, knownConceptIds);
        if (node.depth === 1) return <h1 key={key}>{children}</h1>;
        if (node.depth === 2) return <h2 key={key}>{children}</h2>;
        if (node.depth === 3) return <h3 key={key}>{children}</h3>;
        if (node.depth === 4) return <h4 key={key}>{children}</h4>;
        if (node.depth === 5) return <h5 key={key}>{children}</h5>;
        return <h6 key={key}>{children}</h6>;
      }
      case "paragraph":
        return <p key={key}>{renderPhrasing(node.children, conceptId, knownConceptIds)}</p>;
      case "list":
        if (node.ordered) {
          return (
            <ol key={key} start={node.start ?? 1}>
              {node.children.map((item, idx) =>
                renderListItem(item, `${key}-${idx}`, conceptId, knownConceptIds),
              )}
            </ol>
          );
        }
        return (
          <ul key={key}>
            {node.children.map((item, idx) =>
              renderListItem(item, `${key}-${idx}`, conceptId, knownConceptIds),
            )}
          </ul>
        );
      case "blockquote":
        return (
          <blockquote key={key}>
            {renderBlocks(node.children, conceptId, knownConceptIds)}
          </blockquote>
        );
      case "code":
        return (
          <pre key={key} class="md-code-block">
            <code data-lang={node.lang ?? undefined}>{node.value}</code>
          </pre>
        );
      case "thematicBreak":
        return <hr key={key} />;
      case "html":
        return (
          <pre key={key} class="md-code-block">
            <code>{node.value}</code>
          </pre>
        );
      default:
        return null;
    }
  });
}

export type TableAlignment = "left" | "center" | "right" | null;

interface ParsedTable {
  headers: PhrasingContent[][];
  alignments: TableAlignment[];
  rows: PhrasingContent[][][];
}

type MarkdownSegment = { kind: "markdown"; tree: Root } | { kind: "table"; table: ParsedTable };

const DELIMITER_CELL_RE = /^:?-+:?$/;

// Disable block-level constructs when parsing table cells so cell values like
// `-`, `> 100ms`, `# 1`, or `<script>...</script>` stay phrasing content.
const INLINE_ONLY_OPTIONS: Parameters<typeof fromMarkdown>[1] = {
  extensions: [
    {
      disable: {
        null: [
          "blockQuote",
          "codeFenced",
          "codeIndented",
          "headingAtx",
          "htmlFlow",
          "list",
          "setextUnderline",
          "thematicBreak",
          "definition",
        ],
      },
    },
  ],
};

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}|\t)/.test(line);
}

function isBlockStarter(line: string): boolean {
  return (
    /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
    /^ {0,3}(?:`{3,}|~{3,})/.test(line) ||
    /^ {0,3}>/.test(line) ||
    /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]/.test(line)
  );
}

function parseFenceOpen(line: string): { char: "`" | "~"; len: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1] ?? "";
  const info = match[2] ?? "";
  const char = fence[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, len: fence.length };
}

function isFenceClose(line: string, fence: { char: "`" | "~"; len: number }): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const run = match[1] ?? "";
  return run[0] === fence.char && run.length >= fence.len;
}

/**
 * Splits a single GFM table row into trimmed cell strings.
 * Escaped pipes (`\|`) outside inline code spans and pipes inside inline code
 * spans do not split cells. Returns null if no unescaped pipe exists or no
 * cells remain after trimming optional outer pipes.
 */
function splitTableRow(line: string): string[] | null {
  const rawCells: string[] = [];
  let current = "";
  let pipeCount = 0;
  let i = 0;

  while (i < line.length) {
    const ch = line[i] as string;

    if (ch === "\\" && i + 1 < line.length) {
      const next = line[i + 1] as string;
      if (next === "|") {
        current += "|";
        i += 2;
        continue;
      }
      current += ch + next;
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === "`") {
        tickEnd++;
      }
      const tickLen = tickEnd - i;

      let closeStart = -1;
      let j = tickEnd;
      while (j < line.length) {
        if (line[j] === "`") {
          let runEnd = j;
          while (runEnd < line.length && line[runEnd] === "`") {
            runEnd++;
          }
          if (runEnd - j === tickLen) {
            closeStart = j;
            break;
          }
          j = runEnd;
        } else {
          j++;
        }
      }

      if (closeStart !== -1) {
        current += line.slice(i, closeStart + tickLen);
        i = closeStart + tickLen;
      } else {
        current += line.slice(i, tickEnd);
        i = tickEnd;
      }
      continue;
    }

    if (ch === "|") {
      rawCells.push(current);
      current = "";
      pipeCount++;
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  if (pipeCount === 0) {
    return null;
  }

  rawCells.push(current);

  let start = 0;
  let end = rawCells.length;
  if (rawCells[0]?.trim() === "") {
    start = 1;
  }
  if (end - start > 0 && rawCells[end - 1]?.trim() === "") {
    end--;
  }

  if (end <= start) {
    return null;
  }

  return rawCells.slice(start, end).map((cell) => cell.trim());
}

function parseDelimiterRow(line: string): TableAlignment[] | null {
  if (isIndentedCodeLine(line)) return null;
  const cells = splitTableRow(line);
  if (!cells || cells.length === 0) return null;

  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!DELIMITER_CELL_RE.test(cell)) return null;
    const startsColon = cell.startsWith(":");
    const endsColon = cell.endsWith(":");
    if (startsColon && endsColon) {
      alignments.push("center");
    } else if (startsColon) {
      alignments.push("left");
    } else if (endsColon) {
      alignments.push("right");
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function parseInlinePhrasing(source: string): PhrasingContent[] {
  if (source === "") return [];
  const tree = fromMarkdown(source, INLINE_ONLY_OPTIONS);
  const out: PhrasingContent[] = [];
  for (const child of tree.children) {
    if (child.type === "paragraph") {
      out.push(...child.children);
    }
  }
  return out;
}

function parseMarkdownSegments(source: string): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let markdownLines: string[] = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;

  const flushMarkdown = () => {
    if (markdownLines.length === 0) return;
    const chunk = markdownLines.join("\n");
    markdownLines = [];
    if (chunk.trim() !== "") {
      segments.push({ kind: "markdown", tree: fromMarkdown(chunk) });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (activeFence) {
      markdownLines.push(line);
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      i++;
      continue;
    }

    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      activeFence = fenceOpen;
      markdownLines.push(line);
      i++;
      continue;
    }

    if (i + 1 < lines.length && !isIndentedCodeLine(line) && !isBlockStarter(line)) {
      const headerCells = splitTableRow(line);
      if (headerCells) {
        const alignments = parseDelimiterRow(lines[i + 1] ?? "");
        if (alignments && alignments.length === headerCells.length) {
          flushMarkdown();
          const colCount = headerCells.length;
          const rows: PhrasingContent[][][] = [];
          let j = i + 2;

          while (j < lines.length) {
            const rowLine = lines[j] ?? "";
            if (rowLine.trim() === "" || isBlockStarter(rowLine)) {
              break;
            }
            const rowCells = splitTableRow(rowLine);
            if (!rowCells) {
              break;
            }
            const normalized: PhrasingContent[][] = [];
            for (let col = 0; col < colCount; col++) {
              normalized.push(parseInlinePhrasing(rowCells[col] ?? ""));
            }
            rows.push(normalized);
            j++;
          }

          segments.push({
            kind: "table",
            table: {
              headers: headerCells.map((cell) => parseInlinePhrasing(cell)),
              alignments,
              rows,
            },
          });
          i = j;
          continue;
        }
      }
    }

    markdownLines.push(line);
    i++;
  }

  flushMarkdown();
  return segments;
}

function renderTable(
  table: ParsedTable,
  key: string,
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
): ComponentChildren {
  return (
    <div key={key} class="md-table-wrap">
      <table>
        <thead>
          <tr>
            {table.headers.map((cell, colIdx) => {
              const align = table.alignments[colIdx];
              return (
                <th key={colIdx} style={align ? { textAlign: align } : undefined}>
                  {renderPhrasing(cell, conceptId, knownConceptIds)}
                </th>
              );
            })}
          </tr>
        </thead>
        {table.rows.length > 0 && (
          <tbody>
            {table.rows.map((row, rowIdx) => (
              <tr key={rowIdx}>
                {row.map((cell, colIdx) => {
                  const align = table.alignments[colIdx];
                  return (
                    <td key={colIdx} style={align ? { textAlign: align } : undefined}>
                      {renderPhrasing(cell, conceptId, knownConceptIds)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

export function Markdown({ source, conceptId, knownConceptIds }: MarkdownProps) {
  const segments = useMemo<MarkdownSegment[]>(() => parseMarkdownSegments(source), [source]);
  if (source.trim() === "") {
    return <p class="muted">No content.</p>;
  }
  return (
    <div class="markdown">
      {segments.flatMap((segment, idx) =>
        segment.kind === "table"
          ? [renderTable(segment.table, `table-${idx}`, conceptId, knownConceptIds)]
          : renderBlocks(segment.tree.children, conceptId, knownConceptIds, `seg-${idx}-`),
      )}
    </div>
  );
}
