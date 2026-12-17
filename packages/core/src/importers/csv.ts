import { stripDangerousHtmlInMarkdown, stripUnsafeMarkdownLinks } from "./common.js";

/**
 * RFC 4180 CSV parser supporting quoted fields, escaped quotes (`""`),
 * embedded commas, and embedded newlines (LF, CRLF, CR).
 */
export function parseCsv(input: string): string[][] {
  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (source === "") return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
      continue;
    }

    if (ch === '"' && field === "") {
      inQuotes = true;
      i++;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      i++;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i += 2;
      else i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
      i++;
    }
  }

  // Push final row unless the file ended right after a trailing newline.
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing blank single-empty-field row if produced by whitespace-only EOF.
  while (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last && last.length === 1 && last[0] === "") {
      rows.pop();
    } else {
      break;
    }
  }

  return rows;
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
