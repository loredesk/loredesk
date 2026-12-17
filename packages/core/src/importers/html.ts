import {
  classifyUrlScheme,
  DANGEROUS_HTML_TAGS,
  decodeHtmlEntities,
  formatMarkdownLink,
  skipDangerousHtmlSubtree,
} from "./common.js";
import { escapeMarkdownTableCell } from "./csv.js";

export { decodeHtmlEntities };

/** Maximum element nesting depth preserved in the parsed HTML tree; deeper nodes are flattened. */
export const MAX_HTML_NESTING_DEPTH = 512;

export interface HtmlTextNode {
  kind: "text";
  value: string;
}

export interface HtmlElementNode {
  kind: "element";
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
}

export type HtmlNode = HtmlTextNode | HtmlElementNode;

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const BLOCK_CLOSES_P = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isAsciiLetter(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    ch === "-" ||
    ch === ":" ||
    ch === "_"
  );
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c ||
    code === 0x0b ||
    code === 0x00a0 ||
    code === 0xfeff
  );
}

function trimLeadingTrailingNewlines(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && input[start] === "\n") start++;
  while (end > start && input[end - 1] === "\n") end--;
  return start === 0 && end === input.length ? input : input.slice(start, end);
}

function incrementCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrementCount(map: Map<string, number>, key: string): void {
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

/**
 * Parses HTML into a safe lightweight DOM tree with nesting depth bounded at
 * `MAX_HTML_NESTING_DEPTH` (512); content nested deeper is flattened into the
 * deepest open element so adversarial inputs never overflow the call stack.
 *
 * Drops `<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<noscript>`,
 * `<template>`, `<svg>`, `<form>` (with all their contents), HTML comments, and all
 * `on*` event-handler attributes, inline `style`, and `srcdoc`.
 */
export function parseHtml(html: string): HtmlElementNode {
  const root: HtmlElementNode = { kind: "element", tag: "#document", attrs: {}, children: [] };
  const stack: HtmlElementNode[] = [root];
  const stackTagCounts = new Map<string, number>();
  const overflowTags: string[] = [];
  const overflowTagCounts = new Map<string, number>();

  let i = 0;
  const len = html.length;

  const current = (): HtmlElementNode => stack[stack.length - 1] ?? root;

  const popStack = (): HtmlElementNode | undefined => {
    if (stack.length <= 1) return undefined;
    const popped = stack.pop();
    if (popped) decrementCount(stackTagCounts, popped.tag);
    return popped;
  };

  const pushText = (raw: string) => {
    if (raw === "") return;
    const decoded = decodeHtmlEntities(raw);
    const parent = current();
    const prev = parent.children[parent.children.length - 1];
    if (prev && prev.kind === "text") {
      prev.value += decoded;
    } else {
      parent.children.push({ kind: "text", value: decoded });
    }
  };

  const ensureFlattenedSpace = () => {
    const parent = current();
    const prev = parent.children[parent.children.length - 1];
    if (prev && prev.kind === "text" && prev.value.length > 0) {
      const last = prev.value[prev.value.length - 1];
      if (!isAsciiWhitespace(last)) {
        prev.value += " ";
      }
    }
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) {
      pushText(html.slice(i, lt));
    }

    // HTML comment: <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // DOCTYPE, CDATA, or processing instruction: <! ... > / <? ... >
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Closing tag: </tag>
    if (html[lt + 1] === "/") {
      let pos = lt + 2;
      while (pos < len && isAsciiWhitespace(html[pos])) pos++;
      const nameStart = pos;
      while (pos < len && isTagNameChar(html[pos])) pos++;
      const closeTag = html.slice(nameStart, pos).toLowerCase();
      const gt = html.indexOf(">", pos);
      i = gt === -1 ? len : gt + 1;

      if (closeTag !== "") {
        if ((overflowTagCounts.get(closeTag) ?? 0) > 0) {
          while (overflowTags.length > 0) {
            const popped = overflowTags.pop();
            if (popped !== undefined) {
              decrementCount(overflowTagCounts, popped);
              if (popped === closeTag) break;
            }
          }
          if (BLOCK_CLOSES_P.has(closeTag)) ensureFlattenedSpace();
        } else if ((stackTagCounts.get(closeTag) ?? 0) > 0) {
          // Closing an ancestor on the main stack unwinds any flattened descendants too.
          if (overflowTags.length > 0) {
            overflowTags.length = 0;
            overflowTagCounts.clear();
          }
          while (stack.length > 1) {
            const popped = popStack();
            if (popped?.tag === closeTag) break;
          }
        }
      }
      continue;
    }

    // Opening tag: <tag ...>
    let pos = lt + 1;
    if (!isAsciiLetter(html[pos])) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    const nameStart = pos;
    while (pos < len && isTagNameChar(html[pos])) pos++;
    const tag = html.slice(nameStart, pos).toLowerCase();

    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && isAsciiWhitespace(html[pos])) pos++;
      if (pos >= len) break;
      if (html[pos] === ">") {
        pos++;
        break;
      }
      if (html[pos] === "/" && html[pos + 1] === ">") {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (html[pos] === "/") {
        pos++;
        continue;
      }

      const attrStart = pos;
      while (
        pos < len &&
        !isAsciiWhitespace(html[pos]) &&
        html[pos] !== "=" &&
        html[pos] !== ">" &&
        html[pos] !== "/"
      ) {
        pos++;
      }
      const attrName = html.slice(attrStart, pos).toLowerCase();
      while (pos < len && isAsciiWhitespace(html[pos])) pos++;

      let attrValue = "";
      if (html[pos] === "=") {
        pos++;
        while (pos < len && isAsciiWhitespace(html[pos])) pos++;
        const quote = html[pos];
        if (quote === '"' || quote === "'") {
          pos++;
          const valStart = pos;
          const endQuote = html.indexOf(quote, pos);
          if (endQuote === -1) {
            attrValue = html.slice(valStart);
            pos = len;
          } else {
            attrValue = html.slice(valStart, endQuote);
            pos = endQuote + 1;
          }
        } else {
          const valStart = pos;
          while (pos < len && !isAsciiWhitespace(html[pos]) && html[pos] !== ">") {
            pos++;
          }
          attrValue = html.slice(valStart, pos);
        }
      }

      // Drop all event handlers (on*), inline styles, and srcdoc unconditionally.
      if (
        attrName !== "" &&
        !attrName.startsWith("on") &&
        attrName !== "style" &&
        attrName !== "srcdoc"
      ) {
        attrs[attrName] = decodeHtmlEntities(attrValue);
      }
    }

    i = pos;

    if (DANGEROUS_HTML_TAGS.has(tag)) {
      if (!selfClosing) {
        i = skipDangerousHtmlSubtree(html, tag, i);
      }
      continue;
    }

    // Depth guard: flatten non-void elements opened at or past MAX_HTML_NESTING_DEPTH
    // into the current node without growing the tree deeper.
    if (stack.length - 1 >= MAX_HTML_NESTING_DEPTH) {
      if (!selfClosing && !VOID_ELEMENTS.has(tag)) {
        if (BLOCK_CLOSES_P.has(tag)) ensureFlattenedSpace();
        overflowTags.push(tag);
        incrementCount(overflowTagCounts, tag);
      } else {
        current().children.push({ kind: "element", tag, attrs, children: [] });
      }
      continue;
    }

    // Basic HTML implicit tag closing for cleaner trees.
    const topTag = current().tag;
    if (topTag === "p" && BLOCK_CLOSES_P.has(tag)) {
      popStack();
    } else if (tag === "li" && topTag === "li") {
      popStack();
    } else if ((tag === "td" || tag === "th") && (topTag === "td" || topTag === "th")) {
      popStack();
    } else if (tag === "tr" && (topTag === "td" || topTag === "th" || topTag === "tr")) {
      while (
        stack.length > 1 &&
        (current().tag === "td" || current().tag === "th" || current().tag === "tr")
      ) {
        popStack();
      }
    }

    const node: HtmlElementNode = { kind: "element", tag, attrs, children: [] };
    current().children.push(node);
    if (!selfClosing && !VOID_ELEMENTS.has(tag)) {
      stack.push(node);
      incrementCount(stackTagCounts, tag);
    }
  }

  return root;
}

/** Finds the first element matching a predicate in depth-first order (iterative, stack-safe). */
export function findElement(
  root: HtmlElementNode,
  predicate: (el: HtmlElementNode) => boolean,
): HtmlElementNode | undefined {
  const stack: HtmlElementNode[] = [];
  for (let idx = root.children.length - 1; idx >= 0; idx--) {
    const child = root.children[idx];
    if (child && child.kind === "element") stack.push(child);
  }
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    if (predicate(el)) return el;
    for (let idx = el.children.length - 1; idx >= 0; idx--) {
      const child = el.children[idx];
      if (child && child.kind === "element") stack.push(child);
    }
  }
  return undefined;
}

/** Collects all elements matching a predicate in depth-first order (iterative, stack-safe). */
export function findAllElements(
  root: HtmlElementNode,
  predicate: (el: HtmlElementNode) => boolean,
): HtmlElementNode[] {
  const out: HtmlElementNode[] = [];
  const stack: HtmlElementNode[] = [];
  for (let idx = root.children.length - 1; idx >= 0; idx--) {
    const child = root.children[idx];
    if (child && child.kind === "element") stack.push(child);
  }
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    if (predicate(el)) out.push(el);
    for (let idx = el.children.length - 1; idx >= 0; idx--) {
      const child = el.children[idx];
      if (child && child.kind === "element") stack.push(child);
    }
  }
  return out;
}

/** Extracts plain text content of an HTML node subtree (iterative, stack-safe). */
export function elementText(node: HtmlNode): string {
  if (node.kind === "text") return node.value;
  const parts: string[] = [];
  const stack: HtmlNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.kind === "text") {
      parts.push(cur.value);
    } else {
      for (let idx = cur.children.length - 1; idx >= 0; idx--) {
        const child = cur.children[idx];
        if (child) stack.push(child);
      }
    }
  }
  return parts.join("");
}

/** Checks whether an element's `class` attribute contains a specific class token. */
export function hasClass(el: HtmlElementNode, className: string): boolean {
  const cls = el.attrs.class;
  if (!cls) return false;
  return cls.split(/\s+/).includes(className);
}

export interface HtmlToMarkdownOptions {
  /** Custom link renderer; return Markdown or plain text. */
  resolveLink?: (href: string, label: string) => string;
  /** Custom image renderer; return Markdown or placeholder text. */
  resolveImage?: (src: string, alt: string) => string;
  /** Skip an element and its subtree entirely when true. */
  shouldSkipElement?: (el: HtmlElementNode) => boolean;
}

interface RenderContext {
  options: HtmlToMarkdownOptions;
  inPre: boolean;
  inTableCell: boolean;
  listStack: { ordered: boolean; index: number }[];
}

function defaultResolveLink(href: string, label: string): string {
  const trimmed = href.trim();
  if (trimmed === "") return label;
  const kind = classifyUrlScheme(trimmed);
  if (kind === "unsafe") return label;
  return formatMarkdownLink(label || trimmed, trimmed);
}

function defaultResolveImage(src: string, alt: string): string {
  const trimmed = src.trim();
  if (trimmed === "") return alt;
  const kind = classifyUrlScheme(trimmed, { isImage: true });
  if (kind === "unsafe") return alt;
  const safeAlt = alt
    .replace(/([[\]])/g, "\\$1")
    .replace(/\s+/g, " ")
    .trim();
  return `![${safeAlt}](${trimmed})`;
}

function wrapInlineMarker(content: string, marker: string): string {
  const len = content.length;
  let start = 0;
  while (start < len && isWhitespaceCode(content.charCodeAt(start))) start++;
  if (start === len) return content;
  let end = len;
  while (end > start && isWhitespaceCode(content.charCodeAt(end - 1))) end--;
  return `${content.slice(0, start)}${marker}${content.slice(start, end)}${marker}${content.slice(end)}`;
}

function wrapInlineCode(content: string): string {
  if (content === "") return "";
  let maxRun = 0;
  let run = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "`") {
      run++;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const fence = "`".repeat(maxRun + 1);
  const needsSpace = content.startsWith("`") || content.endsWith("`");
  return needsSpace ? `${fence} ${content} ${fence}` : `${fence}${content}${fence}`;
}

function detectCodeLanguage(pre: HtmlElementNode): string {
  const params = pre.attrs["data-syntaxhighlighter-params"];
  if (params) {
    const brushMatch = /brush:\s*([a-z0-9_+-]+)/i.exec(params);
    if (brushMatch?.[1]) return brushMatch[1].toLowerCase();
  }
  const checkClass = (cls: string | undefined): string => {
    if (!cls) return "";
    const m = /(?:language|lang)-([a-z0-9_+-]+)/i.exec(cls);
    return m?.[1]?.toLowerCase() ?? "";
  };
  const fromPre = checkClass(pre.attrs.class);
  if (fromPre) return fromPre;
  const codeChild = pre.children.find(
    (c): c is HtmlElementNode => c.kind === "element" && c.tag === "code",
  );
  return checkClass(codeChild?.attrs.class);
}

function renderPre(el: HtmlElementNode): string {
  let raw = elementText(el).replace(/\r\n?/g, "\n");
  if (raw.startsWith("\n")) raw = raw.slice(1);
  if (raw.endsWith("\n")) raw = raw.slice(0, -1);
  const lang = detectCodeLanguage(el);
  let maxTicks = 2;
  let run = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "`") {
      run++;
      if (run > maxTicks) maxTicks = run;
    } else {
      run = 0;
    }
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
}

function collectTableRows(table: HtmlElementNode, ctx: RenderContext): HtmlElementNode[] {
  const rowEls: HtmlElementNode[] = [];
  const stack: HtmlElementNode[] = [];
  for (let idx = table.children.length - 1; idx >= 0; idx--) {
    const child = table.children[idx];
    if (child && child.kind === "element") stack.push(child);
  }
  while (stack.length > 0) {
    const child = stack.pop();
    if (!child) continue;
    if (ctx.options.shouldSkipElement?.(child)) continue;
    if (child.tag === "tr") {
      rowEls.push(child);
    } else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
      for (let idx = child.children.length - 1; idx >= 0; idx--) {
        const sub = child.children[idx];
        if (sub && sub.kind === "element") stack.push(sub);
      }
    }
  }
  return rowEls;
}

function isBlockTag(tag: string): boolean {
  return BLOCK_CLOSES_P.has(tag);
}

function finalizeElement(node: HtmlElementNode, ctx: RenderContext, inner: string): string {
  const tag = node.tag;
  switch (tag) {
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const level = Number.parseInt(tag.slice(1), 10);
      const text = inner.replace(/\s+/g, " ").trim();
      if (text === "") return "";
      if (ctx.inTableCell) return `**${text}**`;
      return `\n\n${"#".repeat(level)} ${text}\n\n`;
    }
    case "p": {
      const text = inner.trim();
      if (text === "") return "";
      return ctx.inTableCell ? `${text} ` : `\n\n${text}\n\n`;
    }
    case "strong":
    case "b":
      return wrapInlineMarker(inner, "**");
    case "em":
    case "i":
      return wrapInlineMarker(inner, "*");
    case "del":
    case "s":
    case "strike":
      return wrapInlineMarker(inner, "~~");
    case "blockquote": {
      const trimmed = inner.trim();
      if (trimmed === "") return "";
      if (ctx.inTableCell) return trimmed;
      const quoted = trimmed
        .split("\n")
        .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    }
    case "li": {
      const text = inner.trim();
      return text === "" ? "" : `${text}; `;
    }
    case "a": {
      const href = node.attrs.href ?? "";
      const label = inner.replace(/\s+/g, " ").trim();
      const resolver = ctx.options.resolveLink ?? defaultResolveLink;
      return resolver(href, label);
    }
    case "div":
    case "section":
    case "article":
    case "main":
    case "header":
    case "footer":
    case "nav":
    case "aside":
    case "figure":
    case "figcaption":
    case "dl":
    case "dt":
    case "dd": {
      if (inner.trim() === "") return "";
      return ctx.inTableCell ? `${inner} ` : `\n\n${inner.trim()}\n\n`;
    }
    default:
      return inner;
  }
}

interface ElementFrame {
  kind: "element";
  node: HtmlElementNode;
  ctx: RenderContext;
  childIndex: number;
  parts: string[];
  rawChildrenOnly: boolean;
}

interface ListFrame {
  kind: "list";
  node: HtmlElementNode;
  listCtx: RenderContext;
  ordered: boolean;
  depth: number;
  indent: string;
  itemIndex: number;
  childIndex: number;
  lines: string[];
}

interface ListItemFrame {
  kind: "list-item";
  node: HtmlElementNode;
  listCtx: RenderContext;
  bullet: string;
  indent: string;
  childIndex: number;
  inlineParts: string[];
  nestedBlocks: string[];
  waitingForNested: boolean;
}

interface TableFrame {
  kind: "table";
  rowEls: HtmlElementNode[];
  cellCtx: RenderContext;
  rowIndex: number;
  cellIndex: number;
  currentRowCells: string[];
  rows: string[][];
}

type RenderFrame = ElementFrame | ListFrame | ListItemFrame | TableFrame;

function renderHtmlTreeIterative(root: HtmlElementNode, initialCtx: RenderContext): string {
  const frames: RenderFrame[] = [
    {
      kind: "element",
      node: root,
      ctx: initialCtx,
      childIndex: 0,
      parts: [],
      rawChildrenOnly: true,
    },
  ];
  let finalResult = "";

  const deliver = (value: string): void => {
    const parent = frames[frames.length - 1];
    if (!parent) {
      finalResult = value;
      return;
    }
    if (parent.kind === "element") {
      parent.parts.push(value);
    } else if (parent.kind === "list-item") {
      if (parent.waitingForNested) {
        const cleaned = trimLeadingTrailingNewlines(value);
        if (cleaned !== "") parent.nestedBlocks.push(cleaned);
        parent.waitingForNested = false;
      } else {
        parent.inlineParts.push(value);
      }
    } else if (parent.kind === "table") {
      parent.currentRowCells.push(escapeMarkdownTableCell(value));
    }
  };

  const pushNode = (node: HtmlNode, ctx: RenderContext): void => {
    if (node.kind === "text") {
      if (ctx.inPre) {
        deliver(node.value);
      } else {
        deliver(node.value.replace(/\u00A0/g, " ").replace(/[ \t\r\n\f]+/g, " "));
      }
      return;
    }

    if (ctx.options.shouldSkipElement?.(node)) {
      deliver("");
      return;
    }

    const tag = node.tag;
    switch (tag) {
      case "br":
        deliver(ctx.inTableCell ? " " : "  \n");
        return;
      case "hr":
        deliver(ctx.inTableCell ? " " : "\n\n---\n\n");
        return;
      case "code":
        deliver(
          ctx.inPre
            ? elementText(node)
            : wrapInlineCode(elementText(node).replace(/\s+/g, " ").trim()),
        );
        return;
      case "pre":
        deliver(ctx.inTableCell ? wrapInlineCode(elementText(node).trim()) : renderPre(node));
        return;
      case "img": {
        const src = node.attrs.src ?? "";
        const alt = (node.attrs.alt ?? "").trim();
        const resolver = ctx.options.resolveImage ?? defaultResolveImage;
        deliver(resolver(src, alt));
        return;
      }
      case "table": {
        const rowEls = collectTableRows(node, ctx);
        if (rowEls.length === 0) {
          deliver("");
          return;
        }
        frames.push({
          kind: "table",
          rowEls,
          cellCtx: { ...ctx, inTableCell: true },
          rowIndex: 0,
          cellIndex: 0,
          currentRowCells: [],
          rows: [],
        });
        return;
      }
      case "ul":
      case "ol": {
        if (!ctx.inTableCell) {
          const ordered = tag === "ol";
          const startAttr = ordered ? Number.parseInt(node.attrs.start ?? "1", 10) : 1;
          const start = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
          const depth = ctx.listStack.length;
          frames.push({
            kind: "list",
            node,
            listCtx: { ...ctx, listStack: [...ctx.listStack, { ordered, index: start }] },
            ordered,
            depth,
            indent: "  ".repeat(depth),
            itemIndex: start,
            childIndex: 0,
            lines: [],
          });
          return;
        }
        frames.push({
          kind: "element",
          node,
          ctx,
          childIndex: 0,
          parts: [],
          rawChildrenOnly: false,
        });
        return;
      }
      default:
        frames.push({
          kind: "element",
          node,
          ctx,
          childIndex: 0,
          parts: [],
          rawChildrenOnly: false,
        });
    }
  };

  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (!frame) break;

    if (frame.kind === "element") {
      const children = frame.node.children;
      if (frame.childIndex >= children.length) {
        frames.pop();
        const inner = frame.parts.join("");
        deliver(frame.rawChildrenOnly ? inner : finalizeElement(frame.node, frame.ctx, inner));
        continue;
      }

      const idx = frame.childIndex++;
      const child = children[idx];
      if (!child) continue;

      if (!frame.ctx.inPre && child.kind === "text" && child.value.trim() === "") {
        const prev = children[idx - 1];
        const next = children[idx + 1];
        const besideBlock =
          (prev !== undefined && prev.kind === "element" && isBlockTag(prev.tag)) ||
          (next !== undefined && next.kind === "element" && isBlockTag(next.tag)) ||
          prev === undefined ||
          next === undefined;
        if (besideBlock) continue;
      }

      pushNode(child, frame.ctx);
      continue;
    }

    if (frame.kind === "list") {
      const children = frame.node.children;
      if (frame.childIndex >= children.length) {
        frames.pop();
        if (frame.lines.length === 0) {
          deliver("");
        } else {
          deliver(
            frame.depth === 0 ? `\n\n${frame.lines.join("\n")}\n\n` : `\n${frame.lines.join("\n")}`,
          );
        }
        continue;
      }

      const child = children[frame.childIndex++];
      if (child?.kind !== "element") continue;
      if (frame.listCtx.options.shouldSkipElement?.(child)) continue;
      if (child.tag !== "li") continue;

      const bullet = frame.ordered ? `${frame.itemIndex}. ` : "- ";
      frame.itemIndex++;
      frames.push({
        kind: "list-item",
        node: child,
        listCtx: frame.listCtx,
        bullet,
        indent: frame.indent,
        childIndex: 0,
        inlineParts: [],
        nestedBlocks: [],
        waitingForNested: false,
      });
      continue;
    }

    if (frame.kind === "list-item") {
      const children = frame.node.children;
      if (frame.childIndex >= children.length) {
        frames.pop();
        const listParent = frames[frames.length - 1];
        if (listParent && listParent.kind === "list") {
          const firstText = frame.inlineParts
            .join("")
            .replace(/\n{2,}/g, "\n")
            .trim();
          if (firstText !== "") {
            const subLines = firstText.split("\n");
            listParent.lines.push(`${frame.indent}${frame.bullet}${subLines[0] ?? ""}`);
            for (const extraLine of subLines.slice(1)) {
              const trimmedLine = extraLine.trim();
              if (trimmedLine !== "") listParent.lines.push(`${frame.indent}  ${trimmedLine}`);
            }
          } else if (frame.nestedBlocks.length > 0) {
            listParent.lines.push(`${frame.indent}${frame.bullet}`.trimEnd());
          }
          for (const block of frame.nestedBlocks) {
            listParent.lines.push(block);
          }
        }
        continue;
      }

      const liChild = children[frame.childIndex++];
      if (!liChild) continue;
      frame.waitingForNested =
        liChild.kind === "element" && (liChild.tag === "ul" || liChild.tag === "ol");
      pushNode(liChild, frame.listCtx);
      continue;
    }

    // TableFrame
    if (frame.rowIndex >= frame.rowEls.length) {
      frames.pop();
      if (frame.rows.length === 0) {
        deliver("");
        continue;
      }
      const colCount = Math.max(...frame.rows.map((r) => r.length));
      if (colCount === 0) {
        deliver("");
        continue;
      }
      const padRow = (cells: string[]): string => {
        const padded = [...cells];
        while (padded.length < colCount) padded.push("");
        return `| ${padded.join(" | ")} |`;
      };
      const header = padRow(frame.rows[0] ?? []);
      const sep = `| ${Array<string>(colCount).fill("---").join(" | ")} |`;
      const body = frame.rows.slice(1).map(padRow);
      deliver(`\n\n${[header, sep, ...body].join("\n")}\n\n`);
      continue;
    }

    const tr = frame.rowEls[frame.rowIndex];
    if (!tr || frame.cellIndex >= tr.children.length) {
      if (frame.currentRowCells.length > 0) {
        frame.rows.push(frame.currentRowCells);
        frame.currentRowCells = [];
      }
      frame.rowIndex++;
      frame.cellIndex = 0;
      continue;
    }

    const cell = tr.children[frame.cellIndex++];
    if (cell?.kind !== "element") continue;
    if (cell.tag !== "td" && cell.tag !== "th") continue;
    if (frame.cellCtx.options.shouldSkipElement?.(cell)) continue;

    frames.push({
      kind: "element",
      node: cell,
      ctx: frame.cellCtx,
      childIndex: 0,
      parts: [],
      rawChildrenOnly: true,
    });
  }

  return finalResult;
}

/** Converts an already-parsed HTML DOM subtree to clean Markdown (iterative, stack-safe). */
export function htmlNodeToMarkdown(
  node: HtmlElementNode,
  options: HtmlToMarkdownOptions = {},
): string {
  const ctx: RenderContext = {
    options,
    inPre: false,
    inTableCell: false,
    listStack: [],
  };
  const raw = renderHtmlTreeIterative(node, ctx);
  const cleaned = raw.replace(/\n{3,}/g, "\n\n").trim();
  return cleaned === "" ? "" : `${cleaned}\n`;
}

/** Parses HTML safely and converts it to clean Markdown. */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
  const doc = parseHtml(html);
  const body = findElement(doc, (el) => el.tag === "body") ?? doc;
  return htmlNodeToMarkdown(body, options);
}
