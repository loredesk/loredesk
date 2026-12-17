import { MAX_CONCEPT_ID_LENGTH, RESERVED_SEGMENTS } from "../ids.js";
import type { ImportWarning } from "../okf/types.js";
import { foldDiacritics } from "../search/fold.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const SAFE_EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/i;

/** Decodes UTF-8 bytes and strips a leading BOM if present. */
export function decodeUtf8(bytes: Uint8Array): string {
  const text = UTF8_DECODER.decode(bytes);
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** Locale-independent UTF-16 code unit ordering for deterministic sorting. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Converts an arbitrary folder or page name into a valid OKF concept id segment:
 * ASCII-folded, lowercase, `[a-z0-9-_]`, starting with `[a-z0-9]`, and avoiding
 * OKF reserved segments (`index`, `log`).
 */
export function slugifySegment(raw: string): string {
  const folded = foldDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");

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
  let cut = id.slice(0, maxLength).replace(/[-_/]+$/, "");
  if (cut === "") return "untitled";
  const parts = cut.split("/").filter((p) => p !== "");
  const fixed = parts.map((p) => {
    const clean = p.replace(/^[^a-z0-9]+/, "").replace(/-+$/, "") || "untitled";
    return RESERVED_SEGMENTS.includes(clean) ? `${clean}-page` : clean;
  });
  cut = fixed.join("/");
  if (cut.length > maxLength) {
    // Trim the final segment to stay strictly within maxLength.
    const last = fixed[fixed.length - 1] ?? "untitled";
    const prefix = fixed.slice(0, -1).join("/");
    const room = Math.max(1, maxLength - (prefix === "" ? 0 : prefix.length + 1));
    let trimmedLast = last.slice(0, room).replace(/-+$/, "") || "u";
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

/** Extracts the clean filename for an attachment placeholder (no newlines or brackets). */
export function attachmentPlaceholder(rawPath: string): string {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // Keep original if percent-encoding is malformed.
  }
  const withoutQuery = decoded.replace(/[?#].*$/, "");
  const normalized = withoutQuery.replaceAll("\\", "/").replace(/\/+$/, "");
  const name = (normalized.split("/").pop() ?? normalized).replace(/[\r\n[\]]+/g, " ").trim();
  return `[attachment: ${name || "file"}]`;
}

/**
 * Checks whether a URL has an explicit scheme and whether it is safe to preserve.
 * Strips ASCII whitespace/control characters before checking so obfuscated schemes
 * like `java\tscript:` are rejected.
 */
export function classifyUrlScheme(rawUrl: string): "safe-external" | "unsafe" | "relative" {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return "relative";
  if (trimmed.startsWith("//")) return "relative";

  // Browsers strip ASCII control chars (0x00-0x1F) and whitespace before scheme parsing.
  let cleaned = "";
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) cleaned += trimmed[i];
  }
  const match = SCHEME_PREFIX_RE.exec(cleaned);
  if (!match?.[1]) return "relative";

  const scheme = `${match[1].toLowerCase()}:`;
  return SAFE_EXTERNAL_SCHEMES.has(scheme) ? "safe-external" : "unsafe";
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

/**
 * Transforms Markdown text while leaving fenced code blocks (``` / ~~~) and inline
 * code spans (`...`) completely untouched.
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
    const trimmed = line.replace(/\r$/, "");
    if (!inFence) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch?.[1]) {
        flushBuffer();
        inFence = true;
        fenceChar = openMatch[1][0] ?? "`";
        fenceLen = openMatch[1].length;
        outLines.push(line);
        continue;
      }
      buffer.push(line);
    } else {
      outLines.push(line);
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmed)) {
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
  let result = "";
  let plainStart = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let tickCount = 0;
    while (i + tickCount < text.length && text[i + tickCount] === "`") {
      tickCount++;
    }
    const ticks = "`".repeat(tickCount);
    let closeIdx = text.indexOf(ticks, i + tickCount);
    // Ensure exact backtick run length on closing delimiter.
    while (closeIdx !== -1) {
      const before = closeIdx > 0 ? text[closeIdx - 1] : "";
      const after = closeIdx + tickCount < text.length ? text[closeIdx + tickCount] : "";
      if (before !== "`" && after !== "`") break;
      closeIdx = text.indexOf(ticks, closeIdx + 1);
    }
    if (closeIdx === -1) {
      i += tickCount;
      continue;
    }
    if (i > plainStart) {
      result += transform(text.slice(plainStart, i));
    }
    result += text.slice(i, closeIdx + tickCount);
    i = closeIdx + tickCount;
    plainStart = i;
  }

  if (plainStart < text.length) {
    result += transform(text.slice(plainStart));
  }
  return result;
}

/**
 * Strips raw dangerous HTML elements (`<script>`, `<style>`, `<iframe>`, `<object>`,
 * `<embed>`) and inline event-handler attributes from Markdown text outside code blocks.
 */
export function stripDangerousHtmlInMarkdown(text: string): string {
  return text
    .replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(script|style|iframe|object|embed)\b[^>]*\/?>/gi, "")
    .replace(/<([a-z][a-z0-9-]*)(\s+[^>]*?)>/gi, (_full, tag: string, attrs: string) => {
      const cleaned = attrs
        .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
        .replace(/\s+on[a-z0-9_-]+(?=\s|$|\/)/gi, "");
      return `<${tag}${cleaned}>`;
    });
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
