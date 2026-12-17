import { stripDangerousHtmlInMarkdown, stripUnsafeMarkdownLinks } from "./common.js";

/** Resource caps for untrusted Notion CSV tables to prevent memory/CPU amplification. */
export const MAX_CSV_COLUMNS = 256;
export const MAX_CSV_ROWS = 200_000;
export const MAX_CSV_CELLS = 1_000_000;

export interface CsvParseLimits {
  maxColumns?: number;
  maxRows?: number;
  maxCells?: number;
}

export type CsvParseResult =
  | { ok: true; rows: string[][]; maxColumns: number; totalCells: number }
  | { ok: false; limit: "columns" | "rows" | "cells"; reason: string };

/**
 * Bounded RFC 4180 CSV parser supporting quoted fields, escaped quotes (`""`),
 * embedded commas, and embedded newlines (LF, CRLF, CR).
 *
 * Scans runs with `slice` / `indexOf` in strictly O(n) time and aborts immediately
 * without allocating further memory if column, row, or total-cell limits are exceeded.
 */
export function parseCsvBounded(input: string, limits: CsvParseLimits = {}): CsvParseResult {
  const maxColumns = limits.maxColumns ?? MAX_CSV_COLUMNS;
  const maxRows = limits.maxRows ?? MAX_CSV_ROWS;
  const maxCells = limits.maxCells ?? MAX_CSV_CELLS;

  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const len = source.length;
  if (len === 0) {
    return { ok: true, rows: [], maxColumns: 0, totalCells: 0 };
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let maxColumnsSeen = 0;
  let totalCells = 0;
  let i = 0;
  let expectField = true;

  while (i < len) {
    let field = "";

    if (source.charCodeAt(i) === 34 /* " */) {
      i++;
      let chunkStart = i;
      let chunks: string[] | undefined;
      while (i < len) {
        const nextQuote = source.indexOf('"', i);
        if (nextQuote === -1) {
          // Unterminated quoted field: consume to EOF.
          i = len;
          break;
        }
        if (nextQuote + 1 < len && source.charCodeAt(nextQuote + 1) === 34 /* " */) {
          if (!chunks) chunks = [];
          // Include one `"` via `nextQuote + 1` slice, then skip the second `"`.
          chunks.push(source.slice(chunkStart, nextQuote + 1));
          i = nextQuote + 2;
          chunkStart = i;
        } else {
          if (chunks) chunks.push(source.slice(chunkStart, nextQuote));
          else field = source.slice(chunkStart, nextQuote);
          i = nextQuote + 1;
          chunkStart = -1;
          break;
        }
      }
      if (chunks) {
        if (chunkStart !== -1 && chunkStart < i) chunks.push(source.slice(chunkStart, i));
        field = chunks.join("");
      } else if (chunkStart !== -1) {
        field = source.slice(chunkStart, i);
      }

      // Consume any trailing unquoted characters before delimiter/newline (matches RFC-lenient behavior).
      const tailStart = i;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 44 /* , */ || c === 10 /* \n */ || c === 13 /* \r */) break;
        i++;
      }
      if (i > tailStart) {
        field += source.slice(tailStart, i);
      }
    } else {
      const fieldStart = i;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 44 /* , */ || c === 10 /* \n */ || c === 13 /* \r */) break;
        i++;
      }
      field = source.slice(fieldStart, i);
    }

    if (row.length >= maxColumns) {
      return {
        ok: false,
        limit: "columns",
        reason: `CSV exceeds column limit (${maxColumns})`,
      };
    }
    totalCells++;
    if (totalCells > maxCells) {
      return {
        ok: false,
        limit: "cells",
        reason: `CSV exceeds cell limit (${maxCells})`,
      };
    }
    row.push(field);

    if (i < len) {
      const sep = source.charCodeAt(i);
      if (sep === 44 /* , */) {
        i++;
        expectField = true;
        continue;
      }
      if (sep === 13 /* \r */ && i + 1 < len && source.charCodeAt(i + 1) === 10 /* \n */) {
        i += 2;
      } else {
        i++;
      }
    }

    if (rows.length >= maxRows) {
      return {
        ok: false,
        limit: "rows",
        reason: `CSV exceeds row limit (${maxRows})`,
      };
    }
    if (row.length > maxColumnsSeen) maxColumnsSeen = row.length;
    rows.push(row);
    row = [];
    expectField = false;
  }

  // Handle a trailing comma at EOF (e.g. `a,b,` -> `["a", "b", ""]`).
  if (expectField) {
    if (row.length >= maxColumns) {
      return {
        ok: false,
        limit: "columns",
        reason: `CSV exceeds column limit (${maxColumns})`,
      };
    }
    totalCells++;
    if (totalCells > maxCells) {
      return {
        ok: false,
        limit: "cells",
        reason: `CSV exceeds cell limit (${maxCells})`,
      };
    }
    row.push("");
    if (rows.length >= maxRows) {
      return {
        ok: false,
        limit: "rows",
        reason: `CSV exceeds row limit (${maxRows})`,
      };
    }
    if (row.length > maxColumnsSeen) maxColumnsSeen = row.length;
    rows.push(row);
  }

  // Drop trailing blank single-empty-field rows if produced by whitespace-only EOF.
  while (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last && last.length === 1 && last[0] === "") {
      rows.pop();
      totalCells--;
    } else {
      break;
    }
  }

  if (rows.length === 0) maxColumnsSeen = 0;

  return { ok: true, rows, maxColumns: maxColumnsSeen, totalCells };
}

/**
 * RFC 4180 CSV parser supporting quoted fields, escaped quotes (`""`),
 * embedded commas, and embedded newlines (LF, CRLF, CR).
 */
export function parseCsv(input: string): string[][] {
  const res = parseCsvBounded(input, {
    maxColumns: Number.POSITIVE_INFINITY,
    maxRows: Number.POSITIVE_INFINITY,
    maxCells: Number.POSITIVE_INFINITY,
  });
  return res.ok ? res.rows : [];
}

/** Escapes already-sanitized Markdown text for safe inclusion inside a GFM pipe table cell. */
export function escapeMarkdownTableCell(raw: string): string {
  return raw
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("|", "\\|");
}

/**
 * Sanitizes an untrusted CSV cell for safe inclusion inside a GFM Markdown table:
 * - drops dangerous HTML elements, `on*` event handlers, unsafe raw anchors/images, and
 *   unsafe autolinks, and neutralizes any remaining raw HTML tags;
 * - reduces Markdown links/images with unsafe URLs (including `javascript:`, `vbscript:`,
 *   `data:`, protocol-relative `//`, and backslash-containing relative URLs) to plain text;
 * - collapses newlines and runs of whitespace to single spaces;
 * - escapes `\` (before `|`) and `|` so cell values cannot break GFM table columns.
 */
export function sanitizeCsvTableCell(raw: string): string {
  const step1 = stripUnsafeMarkdownLinks(raw);
  const step2 = stripDangerousHtmlInMarkdown(step1, { escapeRemainingTags: true });
  const safeLinks = step2 !== step1 ? stripUnsafeMarkdownLinks(step2) : step2;
  return safeLinks
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|");
}
