import type { Definition, Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  type DraftResolutionContext,
  resolveDraftLinkTarget,
  textOf,
  WIKI_LINK_RE,
} from "./links.js";

/** Replacement marker used when redacting hidden concept references. */
export const REDACTED = "[redacted]";

const AUTOLINK_RE = /<([^<>\s\r\n]+)>/g;
const CODE_DEF_LINE_RE =
  /^[ \t]*\[([^\]\r\n]+)\]:[ \t]*(?:<([^<>\r\n]+)>|([^\s\r\n]+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*$/gm;
const CODE_INLINE_LINK_RE =
  /!?\[([^[\]\r\n]*)\]\([ \t]*(?:<([^<>\r\n]+)>|([^)\s\r\n]+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*\)/g;
const CODE_REF_LINK_RE = /!?\[([^[\]\r\n]+)\]\[([^[\]\r\n]*)\]/g;
const CODE_SHORTCUT_LINK_RE = /!?\[([^[\]\r\n]+)\]/g;

const ID_CHAR_RE = /[a-zA-Z0-9_-]/;
const TOKEN_CHAR_RE = /[a-zA-Z0-9_./%-]/;
const AFTER_BLOCK_RE = /[a-zA-Z0-9_/-]/;

function isPercentSlash(text: string, i: number): boolean {
  return text[i] === "%" && text[i + 1] === "2" && (text[i + 2] === "f" || text[i + 2] === "F");
}

const HASH_BASE_1 = 0x01000193;
const HASH_BASE_2 = 0x5bd1e995;

/**
 * Per-text index that lets every candidate check run in O(1) after O(n) preprocessing:
 * - `pathEnd[x]`: end of the concept-id-like path starting at `x` (id chars, `/`, `%2f`),
 *   capped at the end of the token run containing `x`. Equals `x` if nothing can be read.
 * - prefix hashes over the lowercased text with every `%2f` (case-insensitive) folded to `/`,
 *   so the normalized id of any span is compared through its hash and length, and the
 *   actual string is only built when a hidden id has the same hash and length.
 */
interface ScanIndex {
  pathEnd: Int32Array;
  unit: Uint8Array;
  pos: Int32Array;
  h1: Float64Array;
  h2: Float64Array;
  p1: Float64Array;
  p2: Float64Array;
}

function buildScanIndex(text: string): ScanIndex {
  const n = text.length;
  const pathEnd = new Int32Array(n + 1);
  const unit = new Uint8Array(n + 1);
  const pos = new Int32Array(n + 1);
  const h1 = new Float64Array(n + 2);
  const h2 = new Float64Array(n + 2);
  const p1 = new Float64Array(n + 2);
  const p2 = new Float64Array(n + 2);
  unit.fill(1);
  p1[0] = 1;
  p2[0] = 1;
  let m = 0;
  let i = 0;
  while (i < n) {
    if (!TOKEN_CHAR_RE.test(text[i] as string)) {
      pos[i] = m;
      i++;
      continue;
    }
    let j = i;
    while (j < n && TOKEN_CHAR_RE.test(text[j] as string)) j++;
    // pathEnd within this run, from the right.
    pathEnd[j] = j;
    for (let x = j - 1; x >= i; x--) {
      const c = text[x] as string;
      if (ID_CHAR_RE.test(c) || c === "/") {
        pathEnd[x] = pathEnd[x + 1] as number;
      } else if (isPercentSlash(text, x) && x + 3 <= j) {
        pathEnd[x] = pathEnd[x + 3] as number;
      } else {
        pathEnd[x] = x;
      }
    }
    // Normalized units.
    let x = i;
    while (x < j) {
      pos[x] = m;
      let code: number;
      if (isPercentSlash(text, x) && x + 3 <= j) {
        unit[x + 1] = 0;
        unit[x + 2] = 0;
        pos[x + 1] = m;
        pos[x + 2] = m;
        code = 47;
        x += 3;
      } else {
        const c = text[x] as string;
        code = c >= "A" && c <= "Z" ? c.charCodeAt(0) + 32 : c.charCodeAt(0);
        x++;
      }
      h1[m + 1] = (Math.imul(h1[m] as number, HASH_BASE_1) + code) >>> 0;
      h2[m + 1] = (Math.imul(h2[m] as number, HASH_BASE_2) + code) >>> 0;
      p1[m + 1] = Math.imul(p1[m] as number, HASH_BASE_1) >>> 0;
      p2[m + 1] = Math.imul(p2[m] as number, HASH_BASE_2) >>> 0;
      m++;
    }
    pos[j] = m;
    i = j;
  }
  pathEnd[n] = n;
  pos[n] = m;
  return { pathEnd, unit, pos, h1, h2, p1, p2 };
}

interface HiddenIndex {
  byKey: Map<string, string[]>;
  lengths: Set<number>;
}

function hashId(id: string): string {
  let a = 0;
  let b = 0;
  for (let k = 0; k < id.length; k++) {
    const code = id.charCodeAt(k);
    a = (Math.imul(a, HASH_BASE_1) + code) >>> 0;
    b = (Math.imul(b, HASH_BASE_2) + code) >>> 0;
  }
  return `${id.length}:${a}:${b}`;
}

function buildHiddenIndex(hidden: ReadonlySet<string>): HiddenIndex {
  const byKey = new Map<string, string[]>();
  const lengths = new Set<number>();
  for (const id of hidden) {
    const key = hashId(id);
    const list = byKey.get(key);
    if (list) list.push(id);
    else byKey.set(key, [id]);
    lengths.add(id.length);
  }
  return { byKey, lengths };
}

function rangeHash(ix: ScanIndex, a: number, b: number, base: 1 | 2): number {
  const h = base === 1 ? ix.h1 : ix.h2;
  const p = base === 1 ? ix.p1 : ix.p2;
  return ((h[b] as number) - Math.imul(h[a] as number, p[b - a] as number)) >>> 0;
}

/**
 * Checks whether the normalized id path text[a..b) is a hidden id, in O(1) unless a hidden id
 * has the same length and both hashes. `lit` is a literal lowercase prefix (used when the
 * candidate starts inside a `%2f` sequence, whose `%` lies before `a`).
 */
function isHiddenSpan(
  text: string,
  ix: ScanIndex,
  hiddenIdx: HiddenIndex,
  a: number,
  b: number,
  lit: string,
): boolean {
  let na: number;
  let nb: number;
  if (lit === "") {
    na = ix.pos[a] as number;
    nb = ix.pos[b] as number;
  } else {
    // `a` is the `2` of `%2f`; literal `2`, literal `f`, then units from a + 2.
    na = -1;
    nb = ix.pos[b] as number;
  }
  let len: number;
  let k1: number;
  let k2: number;
  if (lit === "") {
    len = nb - na;
    k1 = rangeHash(ix, na, nb, 1);
    k2 = rangeHash(ix, na, nb, 2);
  } else {
    const from = a + lit.length;
    const ra = ix.pos[from] as number;
    const restLen = from <= b ? nb - ra : 0;
    len = lit.length + restLen;
    k1 = 0;
    k2 = 0;
    for (let t = 0; t < lit.length; t++) {
      const code = lit.charCodeAt(t);
      k1 = (Math.imul(k1, HASH_BASE_1) + code) >>> 0;
      k2 = (Math.imul(k2, HASH_BASE_2) + code) >>> 0;
    }
    if (restLen > 0) {
      k1 = (Math.imul(k1, ix.p1[restLen] as number) + rangeHash(ix, ra, nb, 1)) >>> 0;
      k2 = (Math.imul(k2, ix.p2[restLen] as number) + rangeHash(ix, ra, nb, 2)) >>> 0;
    }
  }
  if (!hiddenIdx.lengths.has(len)) return false;
  const list = hiddenIdx.byKey.get(`${len}:${k1}:${k2}`);
  if (list === undefined) return false;
  const raw = lit + text.slice(a + lit.length, b);
  const lower = raw.toLowerCase();
  const id = lower.includes("%") ? lower.replace(/%2f/g, "/") : lower;
  if (!id.includes("/")) return false;
  return list.includes(id);
}

/**
 * Checks a candidate starting at `s` (inside a token run ending at `runEnd`).
 * Mirrors `(?:(?:\\.\\.?/)+|/)?(?:(?:api/v1/)?concepts/)?ID(?:\\.md)?` and additionally
 * accepts a `p/` public-page route prefix. Returns the end of the matched text or -1.
 */
function matchHiddenCandidate(
  text: string,
  s: number,
  runEnd: number,
  ix: ScanIndex,
  hiddenIdx: HiddenIndex,
): number {
  let p = s;
  let sawRelative = false;
  for (;;) {
    if (text[p] === "." && text[p + 1] === "/") {
      p += 2;
      sawRelative = true;
    } else if (text[p] === "." && text[p + 1] === "." && text[p + 2] === "/") {
      p += 3;
      sawRelative = true;
    } else break;
  }
  if (!sawRelative && text[p] === "/") p++;
  const starts = [p];
  const rest = text.slice(p, Math.min(runEnd, p + 16)).toLowerCase();
  if (rest.startsWith("api/v1/concepts/")) starts.push(p + 16);
  if (rest.startsWith("concepts/")) starts.push(p + 9);
  if (rest.startsWith("p/")) starts.push(p + 2);
  for (const idStart of starts) {
    const idEnd = Math.min(ix.pathEnd[idStart] as number, runEnd);
    if (idEnd === idStart) continue;
    // Optional `.md` suffix.
    let matchEnd = idEnd;
    if (
      idEnd + 3 <= runEnd &&
      text[idEnd] === "." &&
      (text[idEnd + 1] === "m" || text[idEnd + 1] === "M") &&
      (text[idEnd + 2] === "d" || text[idEnd + 2] === "D")
    ) {
      matchEnd = idEnd + 3;
    }
    if (matchEnd < text.length && AFTER_BLOCK_RE.test(text[matchEnd] as string)) continue;
    // A candidate may start inside a `%2f` sequence (right after `%`, or right after a
    // match); there the `%` lies before `idStart`, so the remaining `2`/`f` are literal.
    let lit = "";
    if (idStart > 0 && (ix.unit[idStart] as number) === 0) {
      if (text[idStart] === "2") {
        lit = idStart + 2 <= idEnd ? `2${(text[idStart + 1] as string).toLowerCase()}` : "2";
      } else {
        lit = (text[idStart] as string).toLowerCase();
      }
      if (lit.length > idEnd - idStart) lit = lit.slice(0, idEnd - idStart);
    }
    if (isHiddenSpan(text, ix, hiddenIdx, idStart, idEnd, lit)) return matchEnd;
  }
  return -1;
}

function redactHiddenIdTokensWithIndex(text: string, hiddenIdx: HiddenIndex): string {
  if (text === "" || hiddenIdx.lengths.size === 0) return text;
  const ix = buildScanIndex(text);
  let out = "";
  let copied = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (!TOKEN_CHAR_RE.test(text[i] as string)) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && TOKEN_CHAR_RE.test(text[j] as string)) j++;
    let s = i;
    let afterMatch = false;
    while (s < j) {
      // Candidate starts: the run start, any position right after `%`, and the position right
      // after a match (kept for backward compatibility with the previous scanner).
      const isStart = s === i || text[s - 1] === "%" || afterMatch;
      afterMatch = false;
      if (isStart) {
        const end = matchHiddenCandidate(text, s, j, ix, hiddenIdx);
        if (end !== -1) {
          out += `${text.slice(copied, s)}${REDACTED}`;
          copied = end;
          s = end;
          afterMatch = true;
          continue;
        }
      }
      s++;
    }
    i = j;
  }
  if (copied === 0) return text;
  return out + text.slice(copied);
}

/**
 * Creates a reusable whole-token redactor for exact full `folder/slug` hidden concept ids
 * (case-insensitive, with optional relative prefixes, `concepts/` / `api/v1/concepts/` / `p/`
 * route prefixes, percent-encoded slashes, or `.md` suffix), pre-indexing `hiddenIds` once.
 */
export function createHiddenIdTokenRedactor(
  hiddenIds: ReadonlySet<string>,
): (text: string) => string {
  const normalized = new Set<string>();
  for (const id of hiddenIds) {
    if (id.includes("/")) normalized.add(id.toLowerCase());
  }
  if (normalized.size === 0) {
    return (text: string) => text;
  }
  const hiddenIdx = buildHiddenIndex(normalized);
  return (text: string) => redactHiddenIdTokensWithIndex(text, hiddenIdx);
}

/**
 * Replaces whole-token references to hidden `folder/slug` concept ids with `[redacted]`
 * in one linear pass.
 */
export function redactHiddenIdTokens(text: string, hidden: ReadonlySet<string>): string {
  if (text === "" || hidden.size === 0) return text;
  return createHiddenIdTokenRedactor(hidden)(text);
}

function resolvesToHidden(url: string, fromId: string, ctx: DraftResolutionContext): boolean {
  return resolveDraftLinkTarget(url, fromId, ctx) !== undefined;
}

interface Span {
  start: number;
  end: number;
}

interface CodeRegion extends Span {
  isBlock: boolean;
}

interface TextReplacement extends Span {
  replacement: string;
}

function overlaps(spans: readonly Span[], start: number, end: number): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

function looksLikeAutolinkPath(target: string): boolean {
  const pathOnly = target.trim().replace(/[?#].*$/, "");
  if (pathOnly === "") return false;
  return /[^/]\/[^/]/.test(pathOnly) || /\.md$/i.test(pathOnly);
}

function expandDefinitionLineSpan(body: string, start: number, end: number): Span {
  let s = start;
  let e = end;
  while (s > 0 && (body[s - 1] === " " || body[s - 1] === "\t")) s--;
  while (e < body.length && (body[e] === " " || body[e] === "\t")) e++;
  if (body[e] === "\r" && body[e + 1] === "\n") {
    e += 2;
  } else if (body[e] === "\n") {
    e += 1;
  } else if (s > 0 && body[s - 1] === "\n") {
    s -= 1;
    if (s > 0 && body[s - 1] === "\r") s -= 1;
  }
  return { start: s, end: e };
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function normalizeRefId(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Text-scans a fenced, indented, or inline code region for link syntaxes pointing to hidden
 * concepts: definition lines (block code only), inline links/images (including titled and
 * `<url>`), wiki-links, reference links/images, and angle-bracket autolinks. External URLs
 * stay untouched.
 */
function scanCodeRegionHiddenLinks(
  text: string,
  baseOffset: number,
  isBlock: boolean,
  docDefs: ReadonlyMap<string, string>,
  fromId: string,
  ctx: DraftResolutionContext,
): TextReplacement[] {
  const defs = new Map<string, string>(docDefs);
  const local: TextReplacement[] = [];

  if (isBlock) {
    CODE_DEF_LINE_RE.lastIndex = 0;
    for (let m = CODE_DEF_LINE_RE.exec(text); m !== null; m = CODE_DEF_LINE_RE.exec(text)) {
      const refId = normalizeRefId(m[1] ?? "");
      const url = (m[2] ?? m[3] ?? "").trim();
      if (refId === "" || url === "") continue;
      defs.set(refId, url);
      if (resolvesToHidden(url, fromId, ctx)) {
        const lineSpan = expandDefinitionLineSpan(text, m.index, m.index + m[0].length);
        local.push({
          start: baseOffset + lineSpan.start,
          end: baseOffset + lineSpan.end,
          replacement: "",
        });
      }
    }
    CODE_DEF_LINE_RE.lastIndex = 0;
  }

  CODE_INLINE_LINK_RE.lastIndex = 0;
  for (let m = CODE_INLINE_LINK_RE.exec(text); m !== null; m = CODE_INLINE_LINK_RE.exec(text)) {
    const start = baseOffset + m.index;
    const end = start + m[0].length;
    if (overlaps(local, start, end)) continue;
    const label = m[1] ?? "";
    const url = (m[2] ?? m[3] ?? "").trim();
    if (resolvesToHidden(url, fromId, ctx)) {
      local.push({ start, end, replacement: label });
    }
  }
  CODE_INLINE_LINK_RE.lastIndex = 0;

  WIKI_LINK_RE.lastIndex = 0;
  for (let m = WIKI_LINK_RE.exec(text); m !== null; m = WIKI_LINK_RE.exec(text)) {
    const start = baseOffset + m.index;
    const end = start + m[0].length;
    if (overlaps(local, start, end)) continue;
    const inner = m[1] ?? "";
    const pipe = inner.indexOf("|");
    const target = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
    const label = pipe === -1 ? "" : inner.slice(pipe + 1).trim();
    if (resolvesToHidden(target, fromId, ctx)) {
      local.push({ start, end, replacement: label });
    }
  }
  WIKI_LINK_RE.lastIndex = 0;

  if (defs.size > 0) {
    CODE_REF_LINK_RE.lastIndex = 0;
    for (let m = CODE_REF_LINK_RE.exec(text); m !== null; m = CODE_REF_LINK_RE.exec(text)) {
      const start = baseOffset + m.index;
      const end = start + m[0].length;
      if (overlaps(local, start, end)) continue;
      const label = m[1] ?? "";
      const rawRef = m[2] ?? "";
      const refId = normalizeRefId(rawRef === "" ? label : rawRef);
      const url = defs.get(refId);
      if (url !== undefined && resolvesToHidden(url, fromId, ctx)) {
        local.push({ start, end, replacement: label });
      }
    }
    CODE_REF_LINK_RE.lastIndex = 0;

    CODE_SHORTCUT_LINK_RE.lastIndex = 0;
    for (
      let m = CODE_SHORTCUT_LINK_RE.exec(text);
      m !== null;
      m = CODE_SHORTCUT_LINK_RE.exec(text)
    ) {
      const localStart = m.index;
      const localEnd = localStart + m[0].length;
      const start = baseOffset + localStart;
      const end = baseOffset + localEnd;
      if (overlaps(local, start, end)) continue;
      if (!m[0].startsWith("!") && localStart > 0 && text[localStart - 1] === "[") continue;
      const nextCh = text[localEnd];
      if (nextCh === "]" || nextCh === "(" || nextCh === "[" || nextCh === ":") continue;
      const label = m[1] ?? "";
      const url = defs.get(normalizeRefId(label));
      if (url !== undefined && resolvesToHidden(url, fromId, ctx)) {
        local.push({ start, end, replacement: label });
      }
    }
    CODE_SHORTCUT_LINK_RE.lastIndex = 0;
  }

  AUTOLINK_RE.lastIndex = 0;
  for (let m = AUTOLINK_RE.exec(text); m !== null; m = AUTOLINK_RE.exec(text)) {
    const start = baseOffset + m.index;
    const end = start + m[0].length;
    if (overlaps(local, start, end)) continue;
    const target = (m[1] ?? "").trim();
    if (looksLikeAutolinkPath(target) && resolvesToHidden(target, fromId, ctx)) {
      local.push({ start, end, replacement: "" });
    }
  }
  AUTOLINK_RE.lastIndex = 0;

  return local;
}

/**
 * Strips link targets that resolve to hidden concepts while preserving link labels:
 * - Markdown inline/reference/titled links `[label](hidden)` -> `label`
 * - Markdown images `![alt](hidden)` / `![alt][ref]` -> `alt`
 * - Markdown definitions pointing to hidden concepts -> line dropped
 * - Angle-bracket autolinks `<hidden>` -> `""`
 * - Wiki-links `[[hidden|label]]` -> `label`; label-less `[[hidden]]` -> `""`
 * - Code regions (fenced, indented, inline) are text-scanned with the same link rules.
 */
export function redactMarkdownLinks(
  body: string,
  fromId: string,
  hasHiddenTargets: boolean,
  ctx: DraftResolutionContext,
): string {
  if (body === "" || !hasHiddenTargets) return body;
  const tree = fromMarkdown(body);
  const definitions = new Map<string, Definition>();
  const docDefUrls = new Map<string, string>();
  const codeRegions: CodeRegion[] = [];
  const visit = (node: Nodes, fn: (n: Nodes) => void): void => {
    fn(node);
    if ("children" in node) {
      for (const child of node.children) visit(child as Nodes, fn);
    }
  };
  visit(tree, (node) => {
    if (node.type === "definition") {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) {
        definitions.set(key, node);
        docDefUrls.set(key, node.url);
      }
    } else if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined && end > start) {
        codeRegions.push({ start, end, isBlock: node.type === "code" });
      }
    }
  });

  const replacements: TextReplacement[] = [];
  visit(tree, (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined || end <= start) return;
    if (node.type === "definition") {
      if (resolvesToHidden(node.url, fromId, ctx)) {
        replacements.push({ ...expandDefinitionLineSpan(body, start, end), replacement: "" });
      }
      return;
    }
    const url =
      node.type === "link" || node.type === "image"
        ? node.url
        : node.type === "linkReference" || node.type === "imageReference"
          ? definitions.get(node.identifier.toLowerCase())?.url
          : undefined;
    if (url !== undefined && resolvesToHidden(url, fromId, ctx)) {
      replacements.push({ start, end, replacement: textOf(node) });
    }
  });

  const excluded: Span[] = [...codeRegions, ...replacements];
  WIKI_LINK_RE.lastIndex = 0;
  for (let match = WIKI_LINK_RE.exec(body); match !== null; match = WIKI_LINK_RE.exec(body)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isEscaped(body, start) || overlaps(excluded, start, end)) continue;
    const inner = match[1] ?? "";
    const pipe = inner.indexOf("|");
    const target = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
    const label = pipe === -1 ? "" : inner.slice(pipe + 1).trim();
    if (resolvesToHidden(target, fromId, ctx)) {
      const rep: TextReplacement = { start, end, replacement: label };
      replacements.push(rep);
      excluded.push(rep);
    }
  }
  WIKI_LINK_RE.lastIndex = 0;

  AUTOLINK_RE.lastIndex = 0;
  for (let match = AUTOLINK_RE.exec(body); match !== null; match = AUTOLINK_RE.exec(body)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isEscaped(body, start) || overlaps(excluded, start, end)) continue;
    const target = (match[1] ?? "").trim();
    if (looksLikeAutolinkPath(target) && resolvesToHidden(target, fromId, ctx)) {
      const rep: TextReplacement = { start, end, replacement: "" };
      replacements.push(rep);
      excluded.push(rep);
    }
  }
  AUTOLINK_RE.lastIndex = 0;

  for (const region of codeRegions) {
    if (overlaps(replacements, region.start, region.end)) continue;
    const codeReps = scanCodeRegionHiddenLinks(
      body.slice(region.start, region.end),
      region.start,
      region.isBlock,
      docDefUrls,
      fromId,
      ctx,
    );
    for (const rep of codeReps) replacements.push(rep);
  }

  if (replacements.length === 0) return body;
  replacements.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: TextReplacement[] = [];
  for (const rep of replacements) {
    const prev = merged.at(-1);
    if (prev && rep.start < prev.end) {
      if (rep.end > prev.end) prev.end = rep.end;
    } else {
      merged.push({ ...rep });
    }
  }

  let out = body;
  for (let i = merged.length - 1; i >= 0; i--) {
    const rep = merged[i];
    if (!rep) continue;
    out = `${out.slice(0, rep.start)}${rep.replacement}${out.slice(rep.end)}`;
  }
  return out;
}
