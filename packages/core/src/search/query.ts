import type { Content, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { foldDiacritics } from "./fold.js";

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/;
const TABLE_SEP_CELL_RE = /^:?-+:?$/;

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") {
      i++;
      continue;
    }
    if (line[i] === "|") return true;
  }
  return false;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const stripped = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = stripped.split("|");
  return cells.length > 0 && cells.every((cell) => TABLE_SEP_CELL_RE.test(cell.trim()));
}

function formatTableRow(line: string): string {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      current += "|";
      i++;
    } else if (ch === "|") {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .join(" · ");
}

function preprocessGfmTables(input: string): string {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (fenceChar !== null) {
      out.push(line);
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        [...trimmed].every((ch) => ch === fenceChar) &&
        FENCE_CLOSE_RE.test(line)
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const rest = fenceMatch[2] ?? "";
      const ch = marker[0] as "`" | "~";
      if (ch === "~" || !rest.includes("`")) {
        fenceChar = ch;
        fenceLen = marker.length;
        out.push(line);
        continue;
      }
    }

    const nextLine = lines[i + 1];
    if (nextLine !== undefined && hasUnescapedPipe(line) && isTableSeparatorLine(nextLine)) {
      const formattedHeader = formatTableRow(line);
      if (formattedHeader !== "") out.push(formattedHeader);
      i += 1;
      while (i + 1 < lines.length) {
        const bodyLine = lines[i + 1] ?? "";
        if (bodyLine.trim() === "" || !hasUnescapedPipe(bodyLine)) break;
        i += 1;
        const formattedRow = formatTableRow(bodyLine);
        if (formattedRow !== "") out.push(formattedRow);
      }
      continue;
    }

    out.push(line);
  }

  return out.join("\n");
}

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
export function stripMarkdownToPlainText(input: string): string {
  const withoutFrontmatter = input.replace(FRONTMATTER_RE, "");
  const withoutTables = preprocessGfmTables(withoutFrontmatter);
  const tree = fromMarkdown(withoutTables);
  const parts: string[] = [];
  collectPlainText(tree, parts);
  return parts.join("").replace(/\s+/g, " ").trim();
}

const MAX_TERMS = 20;
/** Fewer matching trigrams than this share of a term's trigrams is noise, not a typo. */
export const TRIGRAM_MIN_COVERAGE = 0.5;

/** Folds diacritics and case: the form both indexes and queries use. */
export function normalizeText(text: string): string {
  return foldDiacritics(text).toLowerCase();
}

/** Query terms: normalised words, unique, at most 20. */
export function parseQuery(query: string): string[] {
  const terms = normalizeText(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
  return [...new Set(terms)].slice(0, MAX_TERMS);
}

/**
 * Prefix used for inflected forms: "rabat" -> "raba", "faktury" -> "faktu".
 * Short words are matched exactly.
 */
export function stemPrefix(term: string): string | undefined {
  const chars = [...term];
  if (chars.length < 4) return undefined;
  return chars.slice(0, Math.max(4, chars.length - 2)).join("");
}

export function trigramsOf(term: string): string[] {
  const chars = [...term];
  const out = new Set<string>();
  for (let i = 0; i + 3 <= chars.length; i++) out.add(chars.slice(i, i + 3).join(""));
  return [...out];
}

/** Best share of any term's trigrams found in text (already normalised). */
export function trigramCoverage(terms: readonly string[], text: string): number {
  let best = 0;
  for (const term of terms) {
    const grams = trigramsOf(term);
    if (grams.length === 0) continue;
    const hit = grams.filter((g) => text.includes(g)).length;
    best = Math.max(best, hit / grams.length);
  }
  return best;
}

/** FTS5 expression for the word index: exact word or its stem prefix, any term. */
export function wordMatchExpression(terms: readonly string[]): string | undefined {
  const parts = terms.map((t) => {
    const stem = stemPrefix(t);
    return stem === undefined ? `"${t}"` : `("${t}" OR "${stem}"*)`;
  });
  return parts.length > 0 ? parts.join(" OR ") : undefined;
}

/** FTS5 expression for the trigram index: any trigram of any term. */
export function trigramMatchExpression(terms: readonly string[]): string | undefined {
  const grams = [...new Set(terms.flatMap(trigramsOf))];
  return grams.length > 0
    ? grams.map((g) => `"${g.replaceAll('"', '""')}"`).join(" OR ")
    : undefined;
}

function quotePgTsLexeme(term: string): string {
  return `'${term.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}

/** PostgreSQL tsquery expression matching any exact term: `'t1' | 't2'`. */
export function pgExactTsQuery(terms: readonly string[]): string | undefined {
  const parts = terms.filter((t) => t.length > 0).map(quotePgTsLexeme);
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

/**
 * PostgreSQL tsquery expression matching any exact term or its stem prefix (`'stem':*`).
 * Every exact match is also matched by this query.
 */
export function pgStemTsQuery(terms: readonly string[]): string | undefined {
  const parts = terms
    .filter((t) => t.length > 0)
    .map((t) => {
      const stem = stemPrefix(t);
      return stem === undefined ? quotePgTsLexeme(t) : `${quotePgTsLexeme(stem)}:*`;
    });
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

/** Escapes `\`, `%`, and `_` for SQL `LIKE` patterns using `\` as the escape character. */
export function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** Reciprocal Rank Fusion: score(d) = sum over lists of 1 / (k + rank). */
export function reciprocalRankFusion(
  lists: readonly (readonly string[])[],
  k = 60,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return scores;
}

/** A short plain-text excerpt around the first match in the body, or the description. */
export function makeSnippet(
  terms: readonly string[],
  body: string,
  description: string | undefined,
  width = 200,
): string {
  const plainBody = stripMarkdownToPlainText(body);
  // Fold per code point so positions map back to the original text.
  let folded = "";
  const origin: number[] = [];
  let offset = 0;
  for (const ch of plainBody) {
    const f = normalizeText(ch);
    for (let i = 0; i < f.length; i++) origin.push(offset);
    folded += f;
    offset += ch.length;
  }
  let pos = -1;
  for (const term of terms) {
    for (const needle of [term, stemPrefix(term)]) {
      if (needle === undefined) continue;
      const at = folded.indexOf(needle);
      if (at >= 0 && (pos < 0 || at < pos)) pos = at;
    }
  }
  if (pos < 0) {
    const fallback = description ? stripMarkdownToPlainText(description) : plainBody;
    return fallback.length > width ? `${fallback.slice(0, width).trimEnd()}…` : fallback;
  }
  const at = origin[pos] ?? 0;
  let start = Math.max(0, at - Math.floor(width / 3));
  let end = Math.min(plainBody.length, start + width);
  if (start > 0) {
    const space = plainBody.indexOf(" ", start);
    if (space >= 0 && space < at) start = space + 1;
  }
  if (end < plainBody.length) {
    const space = plainBody.lastIndexOf(" ", end);
    if (space > at) end = space;
  }
  const slice = plainBody.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${slice}${end < plainBody.length ? "…" : ""}`;
}
