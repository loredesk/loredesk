import { MAX_CONCEPT_ID_LENGTH, RESERVED_SEGMENTS } from "../ids.js";
import type { ImportWarning } from "../okf/types.js";
import { foldDiacritics } from "../search/fold.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/i;
const ENCODED_BACKSLASH_RE = /%(?:25)*5c/i;
const MAX_URL_DECODE_ROUNDS = 8;
const MAX_LINK_PAREN_DEPTH = 32;
/**
 * Maximum fixpoint passes for `stripDangerousHtmlInMarkdown`.
 *
 * Normal Markdown reaches a fixpoint in 1 pass (unchanged) or 2 passes (after stripping
 * or escaping once); nested tag/attribute reassembly (e.g. `<scr<script>x</script>ipt>`)
 * converges in 2-3 passes. Capping at 8 matches `MAX_URL_DECODE_ROUNDS`, bounds worst-case
 * work to O(8 * n) = O(n) even on adversarial inputs that peel one tag per pass, and if
 * the 8th pass still mutates the output we escape every remaining `<` to `&lt;` so deeper
 * nesting can never reassemble a live HTML tag or unsafe autolink.
 */
export const MAX_HTML_SANITIZE_PASSES = 8;

/** Elements dropped completely (along with their content) when sanitizing raw HTML. */
export const DANGEROUS_HTML_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "svg",
  "form",
]);

/** Raw-text dangerous elements whose bodies may contain `<` without opening child tags. */
export const RAW_TEXT_DANGEROUS_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "noscript",
  "template",
]);

const DANGEROUS_VOID_TAGS: ReadonlySet<string> = new Set(["embed"]);

const URL_BEARING_ATTRS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  "data",
  "poster",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  bsol: "\\",
  num: "#",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  hellip: "\u2026",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  bull: "\u2022",
  middot: "\u00B7",
  rarr: "\u2192",
  larr: "\u2190",
  uarr: "\u2191",
  darr: "\u2193",
  times: "\u00D7",
  divide: "\u00F7",
  plusmn: "\u00B1",
  deg: "\u00B0",
  euro: "\u20AC",
  pound: "\u00A3",
  yen: "\u00A5",
  cent: "\u00A2",
  sect: "\u00A7",
  para: "\u00B6",
  laquo: "\u00AB",
  raquo: "\u00BB",
  shy: "\u00AD",
  zwj: "\u200D",
  zwnj: "\u200C",
};

/** Decodes UTF-8 bytes and strips a leading BOM if present. */
export function decodeUtf8(bytes: Uint8Array): string {
  const text = UTF8_DECODER.decode(bytes);
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** Locale-independent UTF-16 code unit ordering for deterministic sorting. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Strips trailing occurrences of `ch` in strictly O(n) time without backtracking regexes. */
export function trimTrailingChar(input: string, ch: string): string {
  let end = input.length;
  while (end > 0 && input[end - 1] === ch) end--;
  return end === input.length ? input : input.slice(0, end);
}

/** Strips trailing characters matching `predicate` in strictly O(n) time. */
export function trimTrailingWhile(input: string, predicate: (ch: string) => boolean): string {
  let end = input.length;
  while (end > 0 && predicate(input[end - 1] ?? "")) end--;
  return end === input.length ? input : input.slice(0, end);
}

/** Strips `?query` and/or `#fragment` from a URL/path in O(n) time. */
export function stripQueryAndHash(input: string): string {
  const q = input.indexOf("?");
  const h = input.indexOf("#");
  if (q === -1 && h === -1) return input;
  if (q === -1) return input.slice(0, h);
  if (h === -1) return input.slice(0, q);
  return input.slice(0, Math.min(q, h));
}

/** Strips `?query` from a path in O(n) time. */
export function stripQuery(input: string): string {
  const q = input.indexOf("?");
  return q === -1 ? input : input.slice(0, q);
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isAsciiAlphaNum(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code);
}

function isHtmlTagNameChar(code: number): boolean {
  return isAsciiAlphaNum(code) || code === 45 || code === 95; // '-' or '_'
}

function isAsciiControlChar(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (isAsciiControlChar(value.charCodeAt(i))) return true;
  }
  return false;
}

function stripWhitespaceAndControl(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f && code !== 0x00a0 && code !== 0xfeff) {
      out += value[i] ?? "";
    }
  }
  return out;
}

function safeCodePoint(cp: number, nulAsControl: boolean): string {
  if (cp === 0 && nulAsControl) return "\0";
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(cp);
}

export interface DecodeHtmlEntitiesOptions {
  /** Also decode named and numeric entities that omit the trailing `;` (e.g. `&#106avascript:`). */
  allowUnterminated?: boolean;
  /** Map `&#0;` / `&#x0;` to `\0` instead of `\uFFFD` so URL checks strip it as a control char. */
  nulAsControl?: boolean;
}

/**
 * Decodes common named HTML entities and numeric decimal/hex character references
 * in a single linear O(n) pass.
 */
export function decodeHtmlEntities(input: string, options: DecodeHtmlEntitiesOptions = {}): string {
  if (!input.includes("&")) return input;
  const allowUnterminated = options.allowUnterminated === true;
  const nulAsControl = options.nulAsControl === true;

  let out = "";
  let cursor = 0;
  const len = input.length;

  while (cursor < len) {
    const amp = input.indexOf("&", cursor);
    if (amp === -1) {
      out += input.slice(cursor);
      break;
    }
    if (amp > cursor) {
      out += input.slice(cursor, amp);
    }

    const next = amp + 1 < len ? input[amp + 1] : undefined;
    if (next === "#") {
      const third = amp + 2 < len ? input[amp + 2] : undefined;
      if (third === "x" || third === "X") {
        let pos = amp + 3;
        const digitStart = pos;
        while (pos < len && isAsciiHexDigit(input.charCodeAt(pos))) pos++;
        const hasSemi = pos < len && input[pos] === ";";
        if (pos > digitStart && (hasSemi || allowUnterminated)) {
          let nonZeroStart = digitStart;
          while (nonZeroStart < pos && input[nonZeroStart] === "0") nonZeroStart++;
          const sigLen = pos - nonZeroStart;
          const cp =
            sigLen === 0
              ? 0
              : sigLen > 7
                ? 0x110000
                : Number.parseInt(input.slice(nonZeroStart, pos), 16);
          out += safeCodePoint(cp, nulAsControl);
          cursor = hasSemi ? pos + 1 : pos;
          continue;
        }
      } else {
        let pos = amp + 2;
        const digitStart = pos;
        while (pos < len && isAsciiDigit(input.charCodeAt(pos))) pos++;
        const hasSemi = pos < len && input[pos] === ";";
        if (pos > digitStart && (hasSemi || allowUnterminated)) {
          let nonZeroStart = digitStart;
          while (nonZeroStart < pos && input[nonZeroStart] === "0") nonZeroStart++;
          const sigLen = pos - nonZeroStart;
          const cp =
            sigLen === 0
              ? 0
              : sigLen > 8
                ? 0x110000
                : Number.parseInt(input.slice(nonZeroStart, pos), 10);
          out += safeCodePoint(cp, nulAsControl);
          cursor = hasSemi ? pos + 1 : pos;
          continue;
        }
      }
    } else if (next !== undefined && isAsciiLetter(next.charCodeAt(0))) {
      let pos = amp + 1;
      const limit = Math.min(len, amp + 33);
      while (pos < limit && isAsciiAlphaNum(input.charCodeAt(pos))) pos++;
      const hasSemi = pos < len && input[pos] === ";";
      if (hasSemi || allowUnterminated) {
        const name = input.slice(amp + 1, pos);
        const named = NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()];
        if (named !== undefined) {
          out += named;
          cursor = hasSemi ? pos + 1 : pos;
          continue;
        }
      }
    }

    out += "&";
    cursor = amp + 1;
  }

  return out;
}

/** Decodes valid `%XX` byte escapes in a single O(n) pass without throwing on malformed `%`. */
function decodePercentHexBytes(input: string): string {
  if (!input.includes("%")) return input;
  let out = "";
  let cursor = 0;
  const len = input.length;

  while (cursor < len) {
    const pct = input.indexOf("%", cursor);
    if (pct === -1) {
      out += input.slice(cursor);
      break;
    }
    if (pct > cursor) {
      out += input.slice(cursor, pct);
    }
    if (
      pct + 2 < len &&
      isAsciiHexDigit(input.charCodeAt(pct + 1)) &&
      isAsciiHexDigit(input.charCodeAt(pct + 2))
    ) {
      const byteVal = Number.parseInt(input.slice(pct + 1, pct + 3), 16);
      out += String.fromCharCode(byteVal);
      cursor = pct + 3;
    } else {
      out += "%";
      cursor = pct + 1;
    }
  }
  return out;
}

/**
 * Converts an arbitrary folder or page name into a valid OKF concept id segment:
 * ASCII-folded, lowercase, `[a-z0-9-_]`, starting with `[a-z0-9]`, and avoiding
 * OKF reserved segments (`index`, `log`).
 */
export function slugifySegment(raw: string): string {
  const folded = trimTrailingChar(
    foldDiacritics(raw)
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[^a-z0-9]+/, ""),
    "-",
  );

  const base = folded === "" ? "untitled" : folded;
  return RESERVED_SEGMENTS.includes(base) ? `${base}-page` : base;
}

/**
 * Converts a sequence of path segments into a valid OKF concept id (<= 200 chars).
 */
export function slugifyPath(segments: readonly string[]): string {
  const slugged = segments
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((s) => slugifySegment(s));

  if (slugged.length === 0) return "untitled";
  return clampConceptId(slugged.join("/"), MAX_CONCEPT_ID_LENGTH);
}

/** Truncates a concept id to `maxLength` without leaving trailing slashes or reserved segments. */
export function clampConceptId(id: string, maxLength: number): string {
  if (id.length <= maxLength) return id;
  let cut = trimTrailingWhile(
    id.slice(0, maxLength),
    (ch) => ch === "-" || ch === "_" || ch === "/",
  );
  if (cut === "") return "untitled";
  const parts = cut.split("/").filter((p) => p !== "");
  const fixed = parts.map((p) => {
    const clean = trimTrailingChar(p.replace(/^[^a-z0-9]+/, ""), "-") || "untitled";
    return RESERVED_SEGMENTS.includes(clean) ? `${clean}-page` : clean;
  });
  cut = fixed.join("/");
  if (cut.length > maxLength) {
    // Trim the final segment to stay strictly within maxLength.
    const last = fixed[fixed.length - 1] ?? "untitled";
    const prefix = fixed.slice(0, -1).join("/");
    const room = Math.max(1, maxLength - (prefix === "" ? 0 : prefix.length + 1));
    let trimmedLast = trimTrailingChar(last.slice(0, room), "-") || "u";
    if (RESERVED_SEGMENTS.includes(trimmedLast)) {
      trimmedLast = `${trimmedLast.slice(0, Math.max(1, room - 2))}-p`;
    }
    cut = prefix === "" ? trimmedLast : `${prefix}/${trimmedLast}`;
  }
  return cut;
}

export interface IdAllocationInput {
  sourcePath: string;
  desiredId: string;
}

export interface IdAllocationResult {
  idBySourcePath: Map<string, string>;
  warnings: ImportWarning[];
}

/**
 * Deterministically assigns unique concept ids sorted by `sourcePath`.
 * Collisions get `-2`, `-3`, … suffixes and emit an `ID_COLLISION` warning.
 */
export function allocateConceptIds(items: readonly IdAllocationInput[]): IdAllocationResult {
  const sorted = [...items].sort((a, b) => compareStrings(a.sourcePath, b.sourcePath));
  const used = new Set<string>();
  const idBySourcePath = new Map<string, string>();
  const warnings: ImportWarning[] = [];

  for (const item of sorted) {
    const base = clampConceptId(item.desiredId, MAX_CONCEPT_ID_LENGTH);
    if (!used.has(base)) {
      used.add(base);
      idBySourcePath.set(item.sourcePath, base);
      continue;
    }

    let suffixNum = 2;
    let candidate = "";
    while (true) {
      const suffix = `-${suffixNum}`;
      const truncated = clampConceptId(base, MAX_CONCEPT_ID_LENGTH - suffix.length);
      candidate = `${truncated}${suffix}`;
      if (!used.has(candidate)) break;
      suffixNum++;
    }
    used.add(candidate);
    idBySourcePath.set(item.sourcePath, candidate);
    warnings.push({
      code: "ID_COLLISION",
      path: item.sourcePath,
      message: `Concept id '${base}' collided with another source file; assigned '${candidate}'`,
    });
  }

  return { idBySourcePath, warnings };
}

/**
 * Computes a standard relative `.md` Markdown link path from `fromId` to `toId`
 * matching `resolveLinkTarget` in `packages/core/src/links.ts`.
 */
export function relativeConceptLink(fromId: string, toId: string, anchor?: string): string {
  const fromDir = fromId.split("/").slice(0, -1);
  const toParts = toId.split("/");

  let common = 0;
  while (
    common < fromDir.length &&
    common < toParts.length - 1 &&
    fromDir[common] === toParts[common]
  ) {
    common++;
  }

  const up = Array<string>(fromDir.length - common).fill("..");
  const down = toParts.slice(common);
  const rel = `${[...up, ...down].join("/")}.md`;
  if (anchor !== undefined && anchor !== "") {
    const safeAnchor = anchor.replace(/\s+/g, "-").replace(/[()]/g, "");
    return `${rel}#${safeAnchor}`;
  }
  return rel;
}

/** Formats a Markdown link `[label](target)`, escaping square brackets in the label. */
export function formatMarkdownLink(label: string, target: string): string {
  const safeLabel =
    label
      .replace(/([[\]])/g, "\\$1")
      .replace(/\s+/g, " ")
      .trim() || target;
  const safeTarget = target.includes(" ") ? `<${target}>` : target;
  return `[${safeLabel}](${safeTarget})`;
}

/**
 * Escapes every `<` in text with a backslash (`\<`) so CommonMark treats it as literal
 * text rather than raw HTML or a Markdown autolink. Any immediately preceding run of `k`
 * backslashes is doubled (`2k + 1` backslashes before `<`) so `\<` can never pair with a
 * preceding backslash into `\\<` (which CommonMark would parse as an escaped `\` followed
 * by an active `<`). Strictly O(n) time.
 */
export function escapeLtForMarkdown(text: string): string {
  if (!text.includes("<")) return text;
  let out = "";
  let cursor = 0;
  const len = text.length;
  while (cursor < len) {
    const lt = text.indexOf("<", cursor);
    if (lt === -1) {
      out += text.slice(cursor);
      break;
    }
    let bsStart = lt;
    while (bsStart > cursor && text.charCodeAt(bsStart - 1) === 92 /* \ */) {
      bsStart--;
    }
    const bsCount = lt - bsStart;
    if (bsStart > cursor) {
      out += text.slice(cursor, bsStart);
    }
    out += `${"\\".repeat(bsCount * 2 + 1)}<`;
    cursor = lt + 1;
  }
  return out;
}

/** Extracts the clean filename for an attachment placeholder (no newlines, brackets, or raw `<`). */
export function attachmentPlaceholder(rawPath: string): string {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // Keep original if percent-encoding is malformed.
  }
  const withoutQuery = stripQueryAndHash(decoded);
  const normalized = trimTrailingChar(withoutQuery.replaceAll("\\", "/"), "/");
  const name = escapeLtForMarkdown(
    (normalized.split("/").pop() ?? normalized).replace(/[\r\n[\]]+/g, " ").trim(),
  );
  return `[attachment: ${name || "file"}]`;
}

export type UrlClassification = "safe-external" | "unsafe" | "relative";

export interface ClassifyUrlOptions {
  /** Images only permit `http:` / `https:` external URLs (not `mailto:`). Defaults to `false`. */
  isImage?: boolean;
}

function isAllowedExternalScheme(scheme: string, isImage: boolean): boolean {
  if (scheme === "http" || scheme === "https") return true;
  return !isImage && scheme === "mailto";
}

function isValidHttpUrl(trimmed: string): boolean {
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Unified URL safety check used across all importers (Obsidian, Notion, Confluence,
 * HTML-to-Markdown, raw HTML stripping, and CSV cell sanitization).
 *
 * - Decodes HTML entities (named & numeric decimal/hex, with and without trailing `;`)
 *   and percent-encoding iteratively (bounded) so obfuscated payloads cannot sneak past.
 * - Strips whitespace and control characters before comparing schemes case-insensitively.
 * - Permits `http:`, `https:`, `mailto:` (links only), safe relative paths, and `#anchors`.
 * - Rejects `javascript:`, `vbscript:`, `data:`, unknown schemes, ASCII control characters,
 *   protocol-relative `//` URLs, and relative URLs containing literal or encoded backslashes
 *   (consistent with `packages/core/src/public-pages/markdown.ts`).
 */
export function classifyUrlScheme(
  rawUrl: string,
  options: ClassifyUrlOptions = {},
): UrlClassification {
  const isImage = options.isImage === true;
  const trimmed = rawUrl.trim();
  if (trimmed === "") return "relative";
  if (hasAsciiControlChar(trimmed)) return "unsafe";

  const checkSchemeUnsafe = (candidate: string): string | undefined => {
    const compact = stripWhitespaceAndControl(candidate);
    const match = SCHEME_PREFIX_RE.exec(compact);
    return match?.[1]?.toLowerCase();
  };

  let current = trimmed;
  let detectedScheme: string | undefined;

  for (let round = 0; round < MAX_URL_DECODE_ROUNDS; round++) {
    const rawScheme = checkSchemeUnsafe(current);
    if (rawScheme !== undefined) {
      if (!isAllowedExternalScheme(rawScheme, isImage)) return "unsafe";
      detectedScheme ??= rawScheme;
    }

    const entityDecoded = decodeHtmlEntities(current, {
      allowUnterminated: true,
      nulAsControl: true,
    });
    const entityScheme = checkSchemeUnsafe(entityDecoded);
    if (entityScheme !== undefined) {
      if (!isAllowedExternalScheme(entityScheme, isImage)) return "unsafe";
      detectedScheme ??= entityScheme;
    }

    const percentDecoded = decodePercentHexBytes(entityDecoded);
    const pctScheme = checkSchemeUnsafe(percentDecoded);
    if (pctScheme !== undefined) {
      if (!isAllowedExternalScheme(pctScheme, isImage)) return "unsafe";
      detectedScheme ??= pctScheme;
    }

    if (percentDecoded === current) break;
    current = percentDecoded;
  }

  const finalCompact = stripWhitespaceAndControl(current);
  const finalScheme = SCHEME_PREFIX_RE.exec(finalCompact)?.[1]?.toLowerCase() ?? detectedScheme;

  if (finalScheme !== undefined) {
    if (!isAllowedExternalScheme(finalScheme, isImage)) return "unsafe";
    if (finalScheme === "http" || finalScheme === "https") {
      return isValidHttpUrl(trimmed) ? "safe-external" : "unsafe";
    }
    // mailto:
    if (!/^mailto:/i.test(trimmed) || hasAsciiControlChar(current)) return "unsafe";
    return "safe-external";
  }

  // Reject protocol-relative URLs (//evil.example, /%2fevil.example, &#47;&#47;evil.example)
  // and relative URLs containing literal or encoded backslashes (/\evil.example, /%5cevil.example).
  if (
    trimmed.startsWith("//") ||
    current.trim().startsWith("//") ||
    finalCompact.startsWith("//") ||
    trimmed.includes("\\") ||
    current.includes("\\") ||
    ENCODED_BACKSLASH_RE.test(trimmed) ||
    ENCODED_BACKSLASH_RE.test(current) ||
    hasAsciiControlChar(current)
  ) {
    return "unsafe";
  }

  return "relative";
}

/**
 * Resolves a POSIX relative path against a source file's directory (returning null if it
 * escapes above root).
 */
export function resolveRelativePosixPath(fromSourcePath: string, relTarget: string): string | null {
  const baseDir = fromSourcePath.split("/").slice(0, -1);
  const cleanTarget = relTarget.replaceAll("\\", "/");
  const segments = cleanTarget.startsWith("/") ? [] : [...baseDir];
  for (const part of cleanTarget.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join("/");
}

function matchOpeningFence(line: string): { char: string; len: number } | undefined {
  let pos = 0;
  while (pos < line.length && pos < 3 && line[pos] === " ") pos++;
  const ch = line[pos];
  if (ch !== "`" && ch !== "~") return undefined;
  let run = 0;
  while (pos + run < line.length && line[pos + run] === ch) run++;
  if (run < 3) return undefined;
  return { char: ch, len: run };
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  let pos = 0;
  while (pos < line.length && pos < 3 && line[pos] === " ") pos++;
  let run = 0;
  while (pos + run < line.length && line[pos + run] === fenceChar) run++;
  if (run < fenceLen) return false;
  pos += run;
  while (pos < line.length) {
    if (line[pos] !== " " && line[pos] !== "\t") return false;
    pos++;
  }
  return true;
}

/**
 * Transforms Markdown text while leaving fenced code blocks (``` / ~~~) and inline
 * code spans (`...`) completely untouched. Strictly O(n) even with many unmatched
 * backtick runs of distinct lengths.
 */
export function transformOutsideCode(
  markdown: string,
  transform: (segment: string) => string,
): string {
  const lines = markdown.split("\n");
  const outLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let buffer: string[] = [];

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    outLines.push(transformOutsideInlineCode(buffer.join("\n"), transform));
    buffer = [];
  };

  for (const line of lines) {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!inFence) {
      const open = matchOpeningFence(trimmed);
      if (open) {
        flushBuffer();
        inFence = true;
        fenceChar = open.char;
        fenceLen = open.len;
        outLines.push(line);
        continue;
      }
      buffer.push(line);
    } else {
      outLines.push(line);
      if (isClosingFence(trimmed, fenceChar, fenceLen)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  flushBuffer();
  return outLines.join("\n");
}

function transformOutsideInlineCode(text: string, transform: (segment: string) => string): string {
  if (!text.includes("`")) {
    return transform(text);
  }

  // Pre-index maximal backtick runs in one O(n) pass so matching runs of exact length
  // is amortized O(1) per run instead of scanning forward repeatedly on unmatched runs.
  const runs: { start: number; len: number }[] = [];
  const positionsByLen = new Map<number, number[]>();
  const len = text.length;

  let scan = 0;
  while (scan < len) {
    const tick = text.indexOf("`", scan);
    if (tick === -1) break;
    let runLen = 1;
    while (tick + runLen < len && text[tick + runLen] === "`") runLen++;
    runs.push({ start: tick, len: runLen });
    const list = positionsByLen.get(runLen);
    if (list) list.push(tick);
    else positionsByLen.set(runLen, [tick]);
    scan = tick + runLen;
  }

  const cursorByLen = new Map<number, number>();
  let result = "";
  let plainStart = 0;
  let coveredUntil = 0;

  for (const run of runs) {
    if (run.start < coveredUntil) continue;
    const positions = positionsByLen.get(run.len);
    if (!positions) continue;

    let ptr = cursorByLen.get(run.len) ?? 0;
    while (ptr < positions.length && (positions[ptr] ?? -1) <= run.start) {
      ptr++;
    }
    cursorByLen.set(run.len, ptr);

    if (ptr >= positions.length) continue;
    const closeIdx = positions[ptr] ?? -1;
    if (closeIdx === -1) continue;

    if (run.start > plainStart) {
      result += transform(text.slice(plainStart, run.start));
    }
    const spanEnd = closeIdx + run.len;
    result += text.slice(run.start, spanEnd);
    coveredUntil = spanEnd;
    plainStart = spanEnd;
    cursorByLen.set(run.len, ptr + 1);
  }

  if (plainStart < len) {
    result += transform(text.slice(plainStart));
  }
  return result;
}

function matchesAsciiTagAt(text: string, pos: number, lowerTag: string): boolean {
  const tagLen = lowerTag.length;
  if (pos + tagLen > text.length) return false;
  for (let k = 0; k < tagLen; k++) {
    let code = text.charCodeAt(pos + k);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== lowerTag.charCodeAt(k)) return false;
  }
  if (pos + tagLen === text.length) return true;
  const after = text[pos + tagLen];
  return isAsciiWhitespace(after) || after === ">" || after === "/";
}

/**
 * Advances past the content and closing tag of a dropped HTML element in a single
 * linear O(n) pass. If the element is unclosed, skips to the end of `text` (matching
 * HTML5 raw-text semantics and preventing quadratic backtracking on repeated unclosed tags).
 */
export function skipDangerousHtmlSubtree(
  text: string,
  lowerTag: string,
  startIndex: number,
): number {
  const len = text.length;
  if (DANGEROUS_VOID_TAGS.has(lowerTag)) return startIndex;

  if (RAW_TEXT_DANGEROUS_TAGS.has(lowerTag)) {
    let pos = startIndex;
    while (pos < len) {
      const lt = text.indexOf("<", pos);
      if (lt === -1) return len;
      if (text[lt + 1] === "/" && matchesAsciiTagAt(text, lt + 2, lowerTag)) {
        const gt = text.indexOf(">", lt + 2 + lowerTag.length);
        return gt === -1 ? len : gt + 1;
      }
      pos = lt + 1;
    }
    return len;
  }

  // Nestable dangerous elements (iframe, object, svg, form): track nesting depth linearly.
  let depth = 1;
  let pos = startIndex;
  while (pos < len) {
    const lt = text.indexOf("<", pos);
    if (lt === -1) return len;
    const isClosing = text[lt + 1] === "/";
    const namePos = isClosing ? lt + 2 : lt + 1;
    if (matchesAsciiTagAt(text, namePos, lowerTag)) {
      const gt = text.indexOf(">", namePos + lowerTag.length);
      if (gt === -1) return len;
      const selfClosing = !isClosing && text[gt - 1] === "/";
      if (isClosing) depth--;
      else if (!selfClosing) depth++;
      if (depth === 0) return gt + 1;
      pos = gt + 1;
    } else {
      pos = lt + 1;
    }
  }
  return len;
}

export interface StripDangerousHtmlOptions {
  /**
   * When true (used for CSV table cells), also escape any remaining benign raw HTML tags
   * (`<tag>...</tag>`) to `&lt;...&gt;` and drop HTML comments while keeping safe URI
   * autolinks (`<https://...>`, `<mailto:...>`) intact.
   */
  escapeRemainingTags?: boolean;
}

function escapeAngleBrackets(value: string): string {
  return value.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function looksLikeAutolinkInner(inner: string): boolean {
  if (inner === "") return false;
  for (let k = 0; k < inner.length; k++) {
    const ch = inner[k];
    if (ch === "<" || ch === ">" || isAsciiWhitespace(ch)) return false;
  }
  return (
    inner.includes(":") ||
    inner.startsWith("//") ||
    inner.startsWith("/\\") ||
    inner.startsWith("\\") ||
    inner.startsWith("&") ||
    inner.startsWith("%")
  );
}

function stripDangerousHtmlPass(text: string, escapeRemaining: boolean): string {
  if (!text.includes("<")) return text;

  const lastGt = text.lastIndexOf(">");
  if (lastGt === -1) return text;

  const len = text.length;
  // Lazy bounds: computed at most once so an unclosed quote can never cause quadratic scans.
  let lastDQuoteBeforeGt = -2;
  let lastSQuoteBeforeGt = -2;
  let lastCommentEnd = -2;

  const getLastQuoteBeforeGt = (quote: string): number => {
    if (quote === '"') {
      if (lastDQuoteBeforeGt === -2) lastDQuoteBeforeGt = text.lastIndexOf('"', lastGt);
      return lastDQuoteBeforeGt;
    }
    if (lastSQuoteBeforeGt === -2) lastSQuoteBeforeGt = text.lastIndexOf("'", lastGt);
    return lastSQuoteBeforeGt;
  };

  let out = "";
  let emittedUntil = 0;
  let i = 0;
  let unwrappedAnchors = 0;

  const replaceSpan = (start: number, end: number, replacement: string): void => {
    if (start > emittedUntil) {
      out += text.slice(emittedUntil, start);
    }
    if (replacement !== "") {
      out += replacement;
    }
    emittedUntil = end;
    i = end;
  };

  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt === -1 || lt >= lastGt) {
      break;
    }

    // HTML comment: <!-- ... -->
    if (text.startsWith("<!--", lt)) {
      if (lastCommentEnd === -2) lastCommentEnd = text.lastIndexOf("-->");
      if (lt + 4 <= lastCommentEnd) {
        const end = text.indexOf("-->", lt + 4);
        if (end !== -1) {
          if (escapeRemaining) {
            replaceSpan(lt, end + 3, "");
          } else {
            i = end + 3;
          }
          continue;
        }
      }
      i = lt + 1;
      continue;
    }

    // DOCTYPE / declaration / processing instruction: <! ... > or <? ... >
    const nextCh = text[lt + 1];
    if (nextCh === "!" || nextCh === "?") {
      let pos = lt + 2;
      while (pos < len && text[pos] !== ">" && text[pos] !== "<") pos++;
      if (pos < len && text[pos] === ">") {
        if (escapeRemaining) {
          replaceSpan(lt, pos + 1, escapeAngleBrackets(text.slice(lt, pos + 1)));
        } else {
          i = pos + 1;
        }
      } else {
        i = pos;
      }
      continue;
    }

    // Closing tag: </tag>
    if (nextCh === "/") {
      let pos = lt + 2;
      if (pos < len && isAsciiLetter(text.charCodeAt(pos))) {
        const nameStart = pos;
        while (pos < len && isHtmlTagNameChar(text.charCodeAt(pos))) pos++;
        const closeTag = text.slice(nameStart, pos).toLowerCase();
        while (pos < len && isAsciiWhitespace(text[pos])) pos++;
        if (pos < len && text[pos] === ">") {
          const tagEnd = pos + 1;
          if (DANGEROUS_HTML_TAGS.has(closeTag)) {
            replaceSpan(lt, tagEnd, "");
            continue;
          }
          if (closeTag === "a" && unwrappedAnchors > 0) {
            unwrappedAnchors--;
            replaceSpan(lt, tagEnd, "");
            continue;
          }
          if (escapeRemaining) {
            replaceSpan(lt, tagEnd, escapeAngleBrackets(text.slice(lt, tagEnd)));
          } else {
            i = tagEnd;
          }
          continue;
        }
      }
      // Might still be an unsafe autolink like </\evil.example> (starts with `/`).
      let autoPos = lt + 1;
      while (
        autoPos < len &&
        text[autoPos] !== ">" &&
        text[autoPos] !== "<" &&
        !isAsciiWhitespace(text[autoPos])
      ) {
        autoPos++;
      }
      if (autoPos < len && text[autoPos] === ">") {
        const inner = text.slice(lt + 1, autoPos);
        if (looksLikeAutolinkInner(inner) && classifyUrlScheme(inner) === "unsafe") {
          replaceSpan(lt, autoPos + 1, "");
          continue;
        }
      }
      i = lt + 1;
      continue;
    }

    // Check for Markdown autolink (<javascript:alert(1)>, <&#106avascript:...>, <//evil>, etc.)
    // before tag parsing when the first character is not an ASCII letter or immediately has `:`.
    if (nextCh === undefined || !isAsciiLetter(nextCh.charCodeAt(0))) {
      let autoPos = lt + 1;
      while (
        autoPos < len &&
        text[autoPos] !== ">" &&
        text[autoPos] !== "<" &&
        !isAsciiWhitespace(text[autoPos])
      ) {
        autoPos++;
      }
      if (autoPos < len && text[autoPos] === ">") {
        const inner = text.slice(lt + 1, autoPos);
        if (looksLikeAutolinkInner(inner) && classifyUrlScheme(inner) === "unsafe") {
          replaceSpan(lt, autoPos + 1, "");
          continue;
        }
      }
      i = lt + 1;
      continue;
    }

    // Opening tag or URI autolink starting with an ASCII letter.
    let pos = lt + 1;
    const nameStart = pos;
    while (pos < len && isHtmlTagNameChar(text.charCodeAt(pos))) pos++;
    const delim = text[pos];

    // URI autolink like `<https://example.com>` or `<javascript:alert(1)>` or `<javascript&colon;alert(1)>`.
    if (delim === ":" || delim === "&" || delim === "%" || delim === "+" || delim === ".") {
      let autoPos = pos;
      while (
        autoPos < len &&
        text[autoPos] !== ">" &&
        text[autoPos] !== "<" &&
        !isAsciiWhitespace(text[autoPos])
      ) {
        autoPos++;
      }
      if (autoPos < len && text[autoPos] === ">") {
        const inner = text.slice(lt + 1, autoPos);
        if (looksLikeAutolinkInner(inner)) {
          const kind = classifyUrlScheme(inner);
          if (kind === "unsafe") {
            replaceSpan(lt, autoPos + 1, "");
            continue;
          }
          // Safe external autolink (<https://...>, <mailto:...>) stays intact.
          i = autoPos + 1;
          continue;
        }
      }
      i = pos;
      continue;
    }

    // Valid HTML tag name must be followed by whitespace, `>`, or `/`.
    if (delim !== ">" && delim !== "/" && !isAsciiWhitespace(delim)) {
      i = pos;
      continue;
    }

    const tag = text.slice(nameStart, pos).toLowerCase();
    const dropSpans: [number, number][] = [];
    let selfClosing = false;
    let tagEnd = -1;
    let abortedAt = -1;
    let abortedUnclosedQuote = false;
    let hrefValue: string | undefined;
    let srcValue: string | undefined;
    let altValue: string | undefined;

    while (pos < len) {
      const wsStart = pos;
      while (pos < len && isAsciiWhitespace(text[pos])) pos++;
      if (pos >= len) {
        abortedAt = pos;
        break;
      }
      const ch = text[pos];
      if (ch === ">") {
        tagEnd = pos + 1;
        break;
      }
      if (ch === "/" && text[pos + 1] === ">") {
        selfClosing = true;
        tagEnd = pos + 2;
        break;
      }
      if (ch === "/") {
        pos++;
        continue;
      }
      if (ch === "<") {
        // Hit a new `<` before `>` — earlier `<` was unclosed text. Advance without backtracking.
        abortedAt = pos;
        break;
      }

      const attrStart = pos;
      while (
        pos < len &&
        !isAsciiWhitespace(text[pos]) &&
        text[pos] !== "=" &&
        text[pos] !== ">" &&
        text[pos] !== "/" &&
        text[pos] !== "<"
      ) {
        pos++;
      }
      const attrNameLower = text.slice(attrStart, pos).toLowerCase();
      while (pos < len && isAsciiWhitespace(text[pos])) pos++;

      let rawAttrValue: string | undefined;
      if (pos < len && text[pos] === "=") {
        pos++;
        while (pos < len && isAsciiWhitespace(text[pos])) pos++;
        if (pos >= len) {
          abortedAt = pos;
          break;
        }
        const quote = text[pos];
        if (quote === '"' || quote === "'") {
          const valStart = pos + 1;
          if (valStart > getLastQuoteBeforeGt(quote)) {
            // No closing quote exists before the last `>` in the document.
            abortedUnclosedQuote = true;
            break;
          }
          const endQuote = text.indexOf(quote, valStart);
          if (endQuote === -1 || endQuote > lastGt) {
            abortedUnclosedQuote = true;
            break;
          }
          rawAttrValue = text.slice(valStart, endQuote);
          pos = endQuote + 1;
        } else {
          const valStart = pos;
          while (
            pos < len &&
            !isAsciiWhitespace(text[pos]) &&
            text[pos] !== ">" &&
            text[pos] !== "<"
          ) {
            pos++;
          }
          if (pos < len && text[pos] === "<") {
            abortedAt = pos;
            break;
          }
          rawAttrValue = text.slice(valStart, pos);
        }
      }

      const attrEnd = pos;
      if (attrNameLower !== "") {
        if (
          (attrNameLower.startsWith("on") && attrNameLower.length > 2) ||
          attrNameLower === "srcdoc"
        ) {
          dropSpans.push([wsStart, attrEnd]);
        } else if (attrNameLower === "href" && rawAttrValue !== undefined) {
          hrefValue = rawAttrValue;
          if (tag !== "a" && classifyUrlScheme(rawAttrValue) === "unsafe") {
            dropSpans.push([wsStart, attrEnd]);
          }
        } else if (attrNameLower === "src" && rawAttrValue !== undefined) {
          srcValue = rawAttrValue;
          if (tag !== "img" && classifyUrlScheme(rawAttrValue) === "unsafe") {
            dropSpans.push([wsStart, attrEnd]);
          }
        } else if (URL_BEARING_ATTRS.has(attrNameLower) && rawAttrValue !== undefined) {
          if (classifyUrlScheme(rawAttrValue) === "unsafe") {
            dropSpans.push([wsStart, attrEnd]);
          }
        } else if (attrNameLower === "alt" && rawAttrValue !== undefined) {
          altValue = rawAttrValue;
        }
      }
    }

    if (abortedUnclosedQuote) {
      i = lt + 1;
      continue;
    }
    if (tagEnd === -1) {
      i = abortedAt === -1 ? len : abortedAt;
      continue;
    }

    if (DANGEROUS_HTML_TAGS.has(tag)) {
      const end =
        !selfClosing && !DANGEROUS_VOID_TAGS.has(tag)
          ? skipDangerousHtmlSubtree(text, tag, tagEnd)
          : tagEnd;
      replaceSpan(lt, end, "");
      continue;
    }

    if (tag === "a" && hrefValue !== undefined && classifyUrlScheme(hrefValue) === "unsafe") {
      if (!selfClosing) unwrappedAnchors++;
      replaceSpan(lt, tagEnd, "");
      continue;
    }

    if (
      tag === "img" &&
      srcValue !== undefined &&
      classifyUrlScheme(srcValue, { isImage: true }) === "unsafe"
    ) {
      replaceSpan(lt, tagEnd, altValue !== undefined ? decodeHtmlEntities(altValue) : "");
      continue;
    }

    if (dropSpans.length === 0 && !escapeRemaining) {
      i = tagEnd;
      continue;
    }

    let reconstructed: string;
    if (dropSpans.length === 0) {
      reconstructed = text.slice(lt, tagEnd);
    } else {
      reconstructed = "";
      let pieceStart = lt;
      for (const [spanStart, spanEnd] of dropSpans) {
        reconstructed += text.slice(pieceStart, spanStart);
        pieceStart = spanEnd;
      }
      reconstructed += text.slice(pieceStart, tagEnd);
    }

    replaceSpan(lt, tagEnd, escapeRemaining ? escapeAngleBrackets(reconstructed) : reconstructed);
  }

  if (emittedUntil === 0) return text;
  if (emittedUntil < len) out += text.slice(emittedUntil);
  return out;
}

/**
 * Strips raw dangerous HTML elements (`<script>`, `<style>`, `<iframe>`, `<object>`,
 * `<embed>`, `<noscript>`, `<template>`, `<svg>`, `<form>`), inline `on*` event-handler
 * attributes, `srcdoc`, raw `<a href="unsafe">`/`<img src="unsafe">`, and unsafe Markdown
 * autolinks (`<javascript:...>`, `<//...>`, `</\...>`) by repeating a strictly O(n) pass
 * until a fixpoint is reached (capped at `MAX_HTML_SANITIZE_PASSES = 8` passes, O(n) total).
 *
 * Unclosed dangerous elements (e.g. repeated `<script>x\n` with no closing tag) drop to
 * the end of the text, matching HTML5 raw-text element semantics. If the iteration cap is
 * reached while the final pass still changed the output and `<` remains, every remaining
 * `<` is escaped to `&lt;` so deeply nested tags (e.g. `<scr<scr...`) become literal
 * CommonMark text and cannot reassemble into a live tag or unsafe autolink.
 */
export function stripDangerousHtmlInMarkdown(
  text: string,
  options: StripDangerousHtmlOptions = {},
): string {
  const escapeRemaining = options.escapeRemainingTags === true;
  if (!text.includes("<")) return text;

  let current = text;
  for (let pass = 0; pass < MAX_HTML_SANITIZE_PASSES; pass++) {
    const next = stripDangerousHtmlPass(current, escapeRemaining);
    if (next === current) {
      return current;
    }
    current = next;
    if (!current.includes("<")) {
      return current;
    }
  }

  // Iteration cap reached while the last pass still changed the output: escape every
  // remaining `<` to `&lt;` (safe in both Markdown and CSV cells, which backslash-escape
  // `\` afterward) so CommonMark parses it as literal text with zero HTML nodes.
  return current.replaceAll("<", "&lt;");
}

export interface ParsedMarkdownLink {
  full: string;
  bang: string;
  label: string;
  rawDest: string;
  url: string;
  titleSuffix: string;
}

function isEscapedAt(text: string, idx: number): boolean {
  let slashes = 0;
  let k = idx - 1;
  while (k >= 0 && text[k] === "\\") {
    slashes++;
    k--;
  }
  return (slashes & 1) === 1;
}

function parseMarkdownLinkDestination(
  text: string,
  openParen: number,
): { closeParen: number; rawDest: string; url: string; titleSuffix: string } | undefined {
  const len = text.length;
  let pos = openParen + 1;
  while (pos < len && (text[pos] === " " || text[pos] === "\t")) pos++;
  if (pos >= len) return undefined;

  let url = "";
  let afterUrlPos = pos;

  if (text[pos] === "<") {
    // Angle-bracket destination: `[label](<url> "optional title")`
    let p = pos + 1;
    while (p < len) {
      const ch = text[p];
      if (ch === ">") break;
      if (ch === "<" || ch === "\r" || ch === "\n") return undefined;
      if (ch === "\\" && p + 1 < len) {
        p += 2;
        continue;
      }
      p++;
    }
    if (p >= len || text[p] !== ">") return undefined;
    url = text.slice(pos + 1, p).trim();
    afterUrlPos = p + 1;
  } else {
    // Standard destination with balanced parentheses (e.g. `javascript:alert(1)` or `Foo_(bar)`).
    let p = pos;
    let parenDepth = 0;
    while (p < len) {
      const ch = text[p];
      if (ch === "\r" || ch === "\n" || ch === " " || ch === "\t") break;
      if (ch === "\\" && p + 1 < len) {
        p += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        if (parenDepth > MAX_LINK_PAREN_DEPTH) return undefined;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      p++;
    }
    if (parenDepth !== 0) return undefined;
    url = text.slice(pos, p);
    afterUrlPos = p;
  }

  let p = afterUrlPos;
  const titleStart = p;
  while (p < len && (text[p] === " " || text[p] === "\t")) p++;

  if (p < len && text[p] === ")") {
    return {
      closeParen: p,
      rawDest: text.slice(openParen + 1, p),
      url,
      titleSuffix: text.slice(titleStart, p),
    };
  }

  // Optional link title (`"..."`, `'...'`, or `(...)`) after whitespace.
  if (p > afterUrlPos && p < len && (text[p] === '"' || text[p] === "'" || text[p] === "(")) {
    const closeTitleCh = text[p] === "(" ? ")" : text[p];
    p++;
    while (p < len) {
      const ch = text[p];
      if (ch === "\r" || ch === "\n") return undefined;
      if (ch === "\\" && p + 1 < len) {
        p += 2;
        continue;
      }
      if (ch === closeTitleCh) {
        p++;
        break;
      }
      p++;
    }
    while (p < len && (text[p] === " " || text[p] === "\t")) p++;
    if (p < len && text[p] === ")") {
      return {
        closeParen: p,
        rawDest: text.slice(openParen + 1, p),
        url,
        titleSuffix: text.slice(titleStart, p),
      };
    }
  }

  return undefined;
}

/**
 * Rewrites Markdown inline links and images (`[label](dest)` and `![alt](dest)`)
 * in strictly O(n) time, supporting angle-bracket destinations (`[x](<url>)`),
 * optional titles, and balanced parentheses (`[x](javascript:alert(1))` leaves no stray `)`).
 */
export function rewriteMarkdownLinksLinear(
  text: string,
  onLink: (link: ParsedMarkdownLink) => string,
): string {
  if (!text.includes("](") || !text.includes(")")) return text;

  const len = text.length;
  let out = "";
  let emittedUntil = 0;
  let searchFrom = 0;

  while (searchFrom < len) {
    const closeBracket = text.indexOf("](", searchFrom);
    if (closeBracket === -1) break;

    if (isEscapedAt(text, closeBracket)) {
      searchFrom = closeBracket + 2;
      continue;
    }

    // Scan backward for the matching `[` without crossing emitted text, `]`, or blank lines.
    // Because we stop at any unescaped `]`, each character between `](` tokens is visited at most once.
    let openBracket = -1;
    for (let k = closeBracket - 1; k >= emittedUntil; k--) {
      const ch = text[k];
      if (ch === "]" && !isEscapedAt(text, k)) break;
      if (ch === "[" && !isEscapedAt(text, k)) {
        openBracket = k;
        break;
      }
    }

    if (openBracket === -1) {
      searchFrom = closeBracket + 2;
      continue;
    }

    const parsed = parseMarkdownLinkDestination(text, closeBracket + 1);
    if (!parsed) {
      searchFrom = closeBracket + 2;
      continue;
    }

    const hasBang =
      openBracket > emittedUntil &&
      text[openBracket - 1] === "!" &&
      !isEscapedAt(text, openBracket - 1);
    const linkStart = hasBang ? openBracket - 1 : openBracket;
    const linkEnd = parsed.closeParen + 1;

    if (linkStart > emittedUntil) {
      out += text.slice(emittedUntil, linkStart);
    }

    const link: ParsedMarkdownLink = {
      full: text.slice(linkStart, linkEnd),
      bang: hasBang ? "!" : "",
      label: text.slice(openBracket + 1, closeBracket),
      rawDest: parsed.rawDest,
      url: parsed.url,
      titleSuffix: parsed.titleSuffix,
    };
    out += onLink(link);
    emittedUntil = linkEnd;
    searchFrom = linkEnd;
  }

  if (emittedUntil === 0) return text;
  if (emittedUntil < len) out += text.slice(emittedUntil);
  return out;
}

/**
 * Reduces any Markdown inline link or image with an unsafe URL (including angle-bracket
 * destinations `[x](<javascript:...>)` and balanced parens `[x](javascript:alert(1))`)
 * to its plain-text label without leaving stray `)`.
 */
export function stripUnsafeMarkdownLinks(text: string): string {
  return rewriteMarkdownLinksLinear(text, (link) =>
    classifyUrlScheme(link.url, { isImage: link.bang === "!" }) === "unsafe"
      ? link.label
      : link.full,
  );
}

/** Safe percent-decoding that falls back to the input on malformed sequences. */
export function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    try {
      return decodeURI(value);
    } catch {
      return value;
    }
  }
}
