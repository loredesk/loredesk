import { classifyUrlScheme, formatMarkdownLink } from "./common.js";
import { escapeMarkdownTableCell } from "./csv.js";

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

/** Elements dropped completely along with their subtree (never executed or rendered). */
const DROPPED_ELEMENTS = new Set([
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

/** Raw-text tags whose content may contain `<` without opening child tags. */
const RAW_TEXT_DROPPED = new Set(["script", "style", "noscript", "template"]);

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

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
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

/** Decodes common named HTML entities and numeric decimal/hex character references. */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = Number.parseInt(body.slice(2), 16);
      return safeCodePoint(cp);
    }
    if (body.startsWith("#")) {
      const cp = Number.parseInt(body.slice(1), 10);
      return safeCodePoint(cp);
    }
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return named ?? full;
  });
}

function safeCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(cp);
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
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

/**
 * Parses HTML into a safe lightweight DOM tree.
 * Drops `<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<noscript>`,
 * `<template>`, `<svg>`, `<form>` (with all their contents), HTML comments, and all
 * `on*` event-handler attributes.
 */
export function parseHtml(html: string): HtmlElementNode {
  const root: HtmlElementNode = { kind: "element", tag: "#document", attrs: {}, children: [] };
  const stack: HtmlElementNode[] = [root];

  let i = 0;
  const len = html.length;

  const current = (): HtmlElementNode => stack[stack.length - 1] ?? root;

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

  const skipDroppedSubtree = (tag: string, startIndex: number): number => {
    if (VOID_ELEMENTS.has(tag)) return startIndex;
    if (RAW_TEXT_DROPPED.has(tag)) {
      const closeRe = new RegExp(`</${tag}(?=[\\s/>]|$)`, "gi");
      closeRe.lastIndex = startIndex;
      const m = closeRe.exec(html);
      if (!m) return len;
      const gt = html.indexOf(">", m.index + m[0].length);
      return gt === -1 ? len : gt + 1;
    }
    // Track nesting depth for non-raw dropped elements like <svg> or <form>.
    const openOrClose = new RegExp(`<(/?)${tag}(?=[\\s/>]|$)`, "gi");
    openOrClose.lastIndex = startIndex;
    let depth = 1;
    let match = openOrClose.exec(html);
    while (match !== null) {
      const isClosing = match[1] === "/";
      const gt = html.indexOf(">", match.index + match[0].length);
      if (gt === -1) return len;
      const selfClosing = !isClosing && html[gt - 1] === "/";
      if (isClosing) depth--;
      else if (!selfClosing) depth++;
      if (depth === 0) return gt + 1;
      openOrClose.lastIndex = gt + 1;
      match = openOrClose.exec(html);
    }
    return len;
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
        for (let s = stack.length - 1; s >= 1; s--) {
          if (stack[s]?.tag === closeTag) {
            stack.length = s;
            break;
          }
        }
      }
      continue;
    }

    // Opening tag: <tag ...>
    let pos = lt + 1;
    if (!isTagNameChar(html[pos]) || !/[a-zA-Z]/.test(html[pos] ?? "")) {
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

    if (DROPPED_ELEMENTS.has(tag)) {
      if (!selfClosing) {
        i = skipDroppedSubtree(tag, i);
      }
      continue;
    }

    // Basic HTML implicit tag closing for cleaner trees.
    const topTag = current().tag;
    if (topTag === "p" && BLOCK_CLOSES_P.has(tag)) {
      stack.pop();
    } else if (tag === "li" && topTag === "li") {
      stack.pop();
    } else if ((tag === "td" || tag === "th") && (topTag === "td" || topTag === "th")) {
      stack.pop();
    } else if (tag === "tr" && (topTag === "td" || topTag === "th" || topTag === "tr")) {
      while (
        stack.length > 1 &&
        (current().tag === "td" || current().tag === "th" || current().tag === "tr")
      ) {
        stack.pop();
      }
    }

    const node: HtmlElementNode = { kind: "element", tag, attrs, children: [] };
    current().children.push(node);
    if (!selfClosing && !VOID_ELEMENTS.has(tag)) {
      stack.push(node);
    }
  }

  return root;
}

/** Finds the first element matching a predicate in depth-first order. */
export function findElement(
  root: HtmlElementNode,
  predicate: (el: HtmlElementNode) => boolean,
): HtmlElementNode | undefined {
  for (const child of root.children) {
    if (child.kind !== "element") continue;
    if (predicate(child)) return child;
    const nested = findElement(child, predicate);
    if (nested) return nested;
  }
  return undefined;
}

/** Collects all elements matching a predicate in depth-first order. */
export function findAllElements(
  root: HtmlElementNode,
  predicate: (el: HtmlElementNode) => boolean,
): HtmlElementNode[] {
  const out: HtmlElementNode[] = [];
  const visit = (node: HtmlElementNode) => {
    for (const child of node.children) {
      if (child.kind !== "element") continue;
      if (predicate(child)) out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

/** Extracts plain text content of an HTML node subtree. */
export function elementText(node: HtmlNode): string {
  if (node.kind === "text") return node.value;
  return node.children.map((child) => elementText(child)).join("");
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
  if (kind === "safe-external" || trimmed.startsWith("#")) {
    return formatMarkdownLink(label || trimmed, trimmed);
  }
  return formatMarkdownLink(label || trimmed, trimmed);
}

function defaultResolveImage(src: string, alt: string): string {
  const trimmed = src.trim();
  if (trimmed === "") return alt;
  const kind = classifyUrlScheme(trimmed);
  if (kind === "unsafe") return alt;
  const safeAlt = alt
    .replace(/([[\]])/g, "\\$1")
    .replace(/\s+/g, " ")
    .trim();
  return `![${safeAlt}](${trimmed})`;
}

function wrapInlineMarker(content: string, marker: string): string {
  if (content.trim() === "") return content;
  const leading = /^\s*/.exec(content)?.[0] ?? "";
  const trailing = /\s*$/.exec(content)?.[0] ?? "";
  const inner = content.slice(leading.length, content.length - trailing.length);
  return `${leading}${marker}${inner}${marker}${trailing}`;
}

function wrapInlineCode(content: string): string {
  if (content === "") return "";
  let maxRun = 0;
  for (const m of content.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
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
  const raw = elementText(el).replace(/\r\n?/g, "\n").replace(/^\n/, "").replace(/\n$/, "");
  const lang = detectCodeLanguage(el);
  let maxTicks = 2;
  for (const m of raw.matchAll(/`{3,}/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
}

function renderTable(table: HtmlElementNode, ctx: RenderContext): string {
  const rowEls: HtmlElementNode[] = [];
  const collectRows = (node: HtmlElementNode) => {
    for (const child of node.children) {
      if (child.kind !== "element") continue;
      if (ctx.options.shouldSkipElement?.(child)) continue;
      if (child.tag === "tr") {
        rowEls.push(child);
      } else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
        collectRows(child);
      }
    }
  };
  collectRows(table);
  if (rowEls.length === 0) return "";

  const cellCtx: RenderContext = { ...ctx, inTableCell: true };
  const rows: string[][] = [];
  for (const tr of rowEls) {
    const cells: string[] = [];
    for (const child of tr.children) {
      if (child.kind !== "element") continue;
      if (child.tag !== "td" && child.tag !== "th") continue;
      if (ctx.options.shouldSkipElement?.(child)) continue;
      const rendered = renderChildren(child, cellCtx);
      cells.push(escapeMarkdownTableCell(rendered));
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return "";

  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount === 0) return "";

  const padRow = (cells: string[]): string => {
    const padded = [...cells];
    while (padded.length < colCount) padded.push("");
    return `| ${padded.join(" | ")} |`;
  };

  const header = padRow(rows[0] ?? []);
  const sep = `| ${Array<string>(colCount).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(padRow);
  return `\n\n${[header, sep, ...body].join("\n")}\n\n`;
}

function renderList(el: HtmlElementNode, ctx: RenderContext, ordered: boolean): string {
  const startAttr = ordered ? Number.parseInt(el.attrs.start ?? "1", 10) : 1;
  const start = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
  const depth = ctx.listStack.length;
  const indent = "  ".repeat(depth);
  const nextStack = [...ctx.listStack, { ordered, index: start }];
  const listCtx: RenderContext = { ...ctx, listStack: nextStack };

  const lines: string[] = [];
  let itemIndex = start;

  for (const child of el.children) {
    if (child.kind !== "element") continue;
    if (ctx.options.shouldSkipElement?.(child)) continue;
    if (child.tag !== "li") continue;

    const bullet = ordered ? `${itemIndex}. ` : "- ";
    itemIndex++;

    // Render inline content vs nested lists cleanly so nested lists stay indented.
    const inlineParts: string[] = [];
    const nestedBlocks: string[] = [];

    for (const liChild of child.children) {
      if (liChild.kind === "element" && (liChild.tag === "ul" || liChild.tag === "ol")) {
        const renderedNested = renderNode(liChild, listCtx).replace(/^\n+|\n+$/g, "");
        if (renderedNested !== "") nestedBlocks.push(renderedNested);
      } else {
        inlineParts.push(renderNode(liChild, listCtx));
      }
    }

    const firstText = inlineParts
      .join("")
      .replace(/\n{2,}/g, "\n")
      .trim();

    if (firstText !== "") {
      const subLines = firstText.split("\n");
      lines.push(`${indent}${bullet}${subLines[0] ?? ""}`);
      for (const extraLine of subLines.slice(1)) {
        const trimmedLine = extraLine.trim();
        if (trimmedLine !== "") lines.push(`${indent}  ${trimmedLine}`);
      }
    } else if (nestedBlocks.length > 0) {
      lines.push(`${indent}${bullet}`.trimEnd());
    }

    for (const block of nestedBlocks) {
      lines.push(block);
    }
  }

  if (lines.length === 0) return "";
  return depth === 0 ? `\n\n${lines.join("\n")}\n\n` : `\n${lines.join("\n")}`;
}

function isBlockTag(tag: string): boolean {
  return BLOCK_CLOSES_P.has(tag);
}

function renderChildren(el: HtmlElementNode, ctx: RenderContext): string {
  if (ctx.inPre) {
    return el.children.map((child) => renderNode(child, ctx)).join("");
  }
  const parts: string[] = [];
  for (let i = 0; i < el.children.length; i++) {
    const child = el.children[i];
    if (!child) continue;
    // Drop HTML source indentation whitespace nodes sitting directly beside block elements.
    if (child.kind === "text" && child.value.trim() === "") {
      const prev = el.children[i - 1];
      const next = el.children[i + 1];
      const besideBlock =
        (prev !== undefined && prev.kind === "element" && isBlockTag(prev.tag)) ||
        (next !== undefined && next.kind === "element" && isBlockTag(next.tag)) ||
        prev === undefined ||
        next === undefined;
      if (besideBlock) continue;
    }
    parts.push(renderNode(child, ctx));
  }
  return parts.join("");
}

function renderNode(node: HtmlNode, ctx: RenderContext): string {
  if (node.kind === "text") {
    if (ctx.inPre) return node.value;
    // Collapse HTML source whitespace to single spaces per HTML rendering rules.
    return node.value.replace(/\u00A0/g, " ").replace(/[ \t\r\n\f]+/g, " ");
  }

  if (ctx.options.shouldSkipElement?.(node)) return "";

  const tag = node.tag;

  switch (tag) {
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const level = Number.parseInt(tag.slice(1), 10);
      const text = renderChildren(node, ctx).replace(/\s+/g, " ").trim();
      if (text === "") return "";
      if (ctx.inTableCell) return `**${text}**`;
      return `\n\n${"#".repeat(level)} ${text}\n\n`;
    }
    case "p": {
      const text = renderChildren(node, ctx).trim();
      if (text === "") return "";
      return ctx.inTableCell ? `${text} ` : `\n\n${text}\n\n`;
    }
    case "br":
      return ctx.inTableCell ? " " : "  \n";
    case "hr":
      return ctx.inTableCell ? " " : "\n\n---\n\n";
    case "strong":
    case "b":
      return wrapInlineMarker(renderChildren(node, ctx), "**");
    case "em":
    case "i":
      return wrapInlineMarker(renderChildren(node, ctx), "*");
    case "del":
    case "s":
    case "strike":
      return wrapInlineMarker(renderChildren(node, ctx), "~~");
    case "code":
      if (ctx.inPre) return elementText(node);
      return wrapInlineCode(elementText(node).replace(/\s+/g, " ").trim());
    case "pre":
      return ctx.inTableCell ? wrapInlineCode(elementText(node).trim()) : renderPre(node);
    case "blockquote": {
      const inner = renderChildren(node, ctx).trim();
      if (inner === "") return "";
      if (ctx.inTableCell) return inner;
      const quoted = inner
        .split("\n")
        .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    }
    case "ul":
      return ctx.inTableCell ? renderChildren(node, ctx) : renderList(node, ctx, false);
    case "ol":
      return ctx.inTableCell ? renderChildren(node, ctx) : renderList(node, ctx, true);
    case "li": {
      const text = renderChildren(node, ctx).trim();
      return text === "" ? "" : `${text}; `;
    }
    case "a": {
      const href = node.attrs.href ?? "";
      const label = renderChildren(node, ctx).replace(/\s+/g, " ").trim();
      const resolver = ctx.options.resolveLink ?? defaultResolveLink;
      return resolver(href, label);
    }
    case "img": {
      const src = node.attrs.src ?? "";
      const alt = (node.attrs.alt ?? "").trim();
      const resolver = ctx.options.resolveImage ?? defaultResolveImage;
      return resolver(src, alt);
    }
    case "table":
      return renderTable(node, ctx);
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
      const inner = renderChildren(node, ctx);
      if (inner.trim() === "") return "";
      return ctx.inTableCell ? `${inner} ` : `\n\n${inner.trim()}\n\n`;
    }
    default:
      return renderChildren(node, ctx);
  }
}

/** Converts an already-parsed HTML DOM subtree to clean Markdown. */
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
  const raw = renderChildren(node, ctx);
  const cleaned = raw.replace(/\n{3,}/g, "\n\n").trim();
  return cleaned === "" ? "" : `${cleaned}\n`;
}

/** Parses HTML safely and converts it to clean Markdown. */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
  const doc = parseHtml(html);
  const body = findElement(doc, (el) => el.tag === "body") ?? doc;
  return htmlNodeToMarkdown(body, options);
}
