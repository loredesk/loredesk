import type { Definition, Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { isValidConceptId } from "../ids.js";
import { CONCEPT_ROUTE_PREFIX_RE, resolveLinkTarget, WIKI_LINK_RE } from "../links.js";
import { escapeHtml } from "./escape.js";

export interface RenderMarkdownOptions {
  /** Concept id of the page being rendered (used to resolve relative concept links). */
  fromId: string;
  /** Set of concept ids that have public pages (`/p/<id>`). */
  publicPageIds: ReadonlySet<string>;
  /** Prefix for internal public concept links. Default: `"/p/"`. */
  conceptHrefPrefix?: string;
  /** Optional query string (including leading `?`) appended to internal concept links before any `#fragment`. */
  conceptHrefQuery?: string;
  /** When true, external links include `target="_blank"` alongside `rel="noopener noreferrer"`. */
  externalLinkTargetBlank?: boolean;
}

const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;
const SAFE_LANG_RE = /^[a-zA-Z0-9_+-]+$/;
const SAFE_HTTP_URL_SCHEMES = new Set(["http:", "https:"]);
const SAFE_LINK_SCHEMES = new Set(["http", "https", "mailto"]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlAndSpace(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) {
      out += value[i] ?? "";
    }
  }
  return out;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isSafeHttpUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || hasControlChar(trimmed)) return undefined;
  const schemeTest = stripControlAndSpace(trimmed);
  const match = SCHEME_RE.exec(schemeTest);
  if (!match?.[1]) return undefined;
  const scheme = match[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") return undefined;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_HTTP_URL_SCHEMES.has(parsed.protocol)) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function resolveConceptRouteTarget(pathOnly: string): string | undefined {
  let decoded = pathOnly;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return undefined;
  }
  const normalized = decoded
    .replace(/^(?:\.\.?\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\.md$/i, "");
  const routeMatch = CONCEPT_ROUTE_PREFIX_RE.exec(normalized);
  if (!routeMatch?.[1]) return undefined;
  const target = routeMatch[1].replace(/\/(?:history|diff)$/, "");
  return isValidConceptId(target) ? target : undefined;
}

function resolvePublicConceptTarget(
  rawTarget: string,
  options: RenderMarkdownOptions,
): string | undefined {
  const trimmed = rawTarget.trim();
  if (
    trimmed === "" ||
    hasControlChar(trimmed) ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    SCHEME_RE.test(stripControlAndSpace(trimmed))
  ) {
    return undefined;
  }

  const directTarget = resolveLinkTarget(trimmed, options.fromId);
  if (directTarget !== undefined && options.publicPageIds.has(directTarget)) {
    return directTarget;
  }

  // Bundle-root fallback for folder-relative concept ids without leading `/` or `.`.
  if (!trimmed.startsWith("/") && !trimmed.startsWith(".")) {
    const rootTarget = resolveLinkTarget(trimmed, "");
    if (rootTarget !== undefined && options.publicPageIds.has(rootTarget)) {
      return rootTarget;
    }
  }

  // Also recognize UI/API concept route links (/concepts/<id>, /api/v1/concepts/<id>).
  const pathOnly = trimmed.replace(/[?#].*$/, "");
  const routeTarget = resolveConceptRouteTarget(pathOnly);
  if (routeTarget !== undefined && options.publicPageIds.has(routeTarget)) {
    return routeTarget;
  }

  return undefined;
}

interface ParsedWikiLink {
  target: string;
  label: string;
}

function parseWikiLink(inner: string): ParsedWikiLink {
  const pipeIdx = inner.indexOf("|");
  if (pipeIdx === -1) {
    const target = inner.trim();
    return { target, label: target };
  }
  const target = inner.slice(0, pipeIdx).trim();
  const afterPipe = inner.slice(pipeIdx + 1).trim();
  return { target, label: afterPipe !== "" ? afterPipe : target };
}

function renderTextWithWikiLinks(
  text: string,
  options: RenderMarkdownOptions,
  insideLink: boolean,
): string {
  if (!text.includes("[[")) {
    return escapeHtml(text);
  }
  let out = "";
  let cursor = 0;
  WIKI_LINK_RE.lastIndex = 0;
  for (let match = WIKI_LINK_RE.exec(text); match !== null; match = WIKI_LINK_RE.exec(text)) {
    const start = match.index;
    if (start > cursor) {
      out += escapeHtml(text.slice(cursor, start));
    }
    const { target, label } = parseWikiLink(match[1] ?? "");
    const resolvedId = insideLink ? undefined : resolvePublicConceptTarget(target, options);
    if (resolvedId !== undefined) {
      const hashIdx = target.indexOf("#");
      const fragment = hashIdx >= 0 ? target.slice(hashIdx) : "";
      const prefix = options.conceptHrefPrefix ?? "/p/";
      const query = options.conceptHrefQuery ?? "";
      out += `<a href="${escapeHtml(`${prefix}${resolvedId}${query}${fragment}`)}">${escapeHtml(label)}</a>`;
    } else {
      out += escapeHtml(label);
    }
    cursor = start + match[0].length;
  }
  WIKI_LINK_RE.lastIndex = 0;
  if (cursor === 0) {
    return escapeHtml(text);
  }
  if (cursor < text.length) {
    out += escapeHtml(text.slice(cursor));
  }
  return out;
}

function replaceWikiLinksWithLabels(text: string): string {
  if (!text.includes("[[")) return text;
  WIKI_LINK_RE.lastIndex = 0;
  const out = text.replace(WIKI_LINK_RE, (_full, inner: string) => parseWikiLink(inner).label);
  WIKI_LINK_RE.lastIndex = 0;
  return out;
}

function containsBackslash(value: string): boolean {
  let current = value;
  for (let i = 0; i < 8; i++) {
    if (current.includes("\\") || /%(?:25)*5c/i.test(current)) {
      return true;
    }
    const next = current.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === current) break;
    current = next;
  }
  return current.includes("\\") || /%(?:25)*5c/i.test(current);
}

type ResolvedHref =
  { kind: "external"; href: string } | { kind: "relative"; href: string } | { kind: "drop" };

function resolveLinkHref(rawUrl: string, options: RenderMarkdownOptions): ResolvedHref {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || hasControlChar(trimmed)) {
    return { kind: "drop" };
  }

  // Strip ASCII control characters and spaces before checking for a URI scheme
  // so obfuscated schemes like `java\tscript:` are never treated as relative URLs.
  const schemeTest = stripControlAndSpace(trimmed);
  const schemeMatch = SCHEME_RE.exec(schemeTest);
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase();
    if (!SAFE_LINK_SCHEMES.has(scheme)) {
      return { kind: "drop" };
    }
    if (scheme === "http" || scheme === "https") {
      const safe = isSafeHttpUrl(trimmed);
      return safe !== undefined ? { kind: "external", href: safe } : { kind: "drop" };
    }
    // mailto:
    if (!/^mailto:/i.test(trimmed)) return { kind: "drop" };
    return { kind: "external", href: trimmed };
  }

  // Reject protocol-relative URLs (e.g. //evil.example) and relative URLs containing
  // literal or percent-encoded backslashes, because browsers treat `\` like `/` in URLs,
  // turning e.g. `/\evil.example` into `//evil.example`.
  if (trimmed.startsWith("//") || containsBackslash(trimmed)) {
    return { kind: "drop" };
  }

  // In-page anchor link.
  if (trimmed.startsWith("#")) {
    return { kind: "relative", href: trimmed };
  }

  const hashIdx = trimmed.indexOf("#");
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  const pathOnly = trimmed.replace(/[?#].*$/, "");

  // Check if this relative link points to a public concept (same resolution as core/src/links.ts).
  const publicConceptId = resolvePublicConceptTarget(trimmed, options);
  if (publicConceptId !== undefined) {
    const prefix = options.conceptHrefPrefix ?? "/p/";
    const query = options.conceptHrefQuery ?? "";
    return { kind: "relative", href: `${prefix}${publicConceptId}${query}${fragment}` };
  }

  // Target is a concept id (direct or UI/API route) that is not a public page
  // (hidden, draft, task, project, or missing).
  if (
    resolveLinkTarget(trimmed, options.fromId) !== undefined ||
    resolveConceptRouteTarget(pathOnly) !== undefined
  ) {
    return { kind: "drop" };
  }

  // Unresolvable `.md` links (e.g. invalid concept id or above bundle root) render as plain text.
  if (/\.md$/i.test(pathOnly)) {
    return { kind: "drop" };
  }

  return { kind: "relative", href: trimmed };
}

function collectDefinitions(root: Nodes): Map<string, Definition> {
  const definitions = new Map<string, Definition>();
  const visit = (node: Nodes): void => {
    if (node.type === "definition") {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) definitions.set(key, node);
    }
    if ("children" in node) {
      for (const child of node.children) visit(child as Nodes);
    }
  };
  visit(root);
  return definitions;
}

function renderLinkElement(
  url: string | undefined,
  title: string | null | undefined,
  children: readonly Nodes[],
  definitions: ReadonlyMap<string, Definition>,
  options: RenderMarkdownOptions,
  insideLink: boolean,
): string {
  if (url === undefined) {
    return renderInlineChildren(children, definitions, options, insideLink);
  }
  const resolved = resolveLinkHref(url, options);
  if (resolved.kind === "drop") {
    return renderInlineChildren(children, definitions, options, insideLink);
  }
  const childrenHtml = renderInlineChildren(children, definitions, options, true);
  const titleAttr =
    typeof title === "string" && title.length > 0 ? ` title="${escapeHtml(title)}"` : "";
  const externalAttrs =
    resolved.kind === "external"
      ? options.externalLinkTargetBlank
        ? ' target="_blank" rel="noopener noreferrer"'
        : ' rel="noopener noreferrer"'
      : "";
  return `<a href="${escapeHtml(resolved.href)}"${titleAttr}${externalAttrs}>${childrenHtml}</a>`;
}

function renderImageElement(
  url: string | undefined,
  alt: string | null | undefined,
  title: string | null | undefined,
): string {
  const safeAlt = escapeHtml(alt ?? "");
  if (url === undefined) return safeAlt;
  const safeSrc = isSafeHttpUrl(url);
  if (safeSrc === undefined) return safeAlt;
  const titleAttr =
    typeof title === "string" && title.length > 0 ? ` title="${escapeHtml(title)}"` : "";
  return `<img src="${escapeHtml(safeSrc)}" alt="${safeAlt}"${titleAttr} loading="lazy">`;
}

function renderInlineChildren(
  children: readonly Nodes[],
  definitions: ReadonlyMap<string, Definition>,
  options: RenderMarkdownOptions,
  insideLink: boolean,
): string {
  const parts: string[] = [];
  let textBuf = "";
  const flushText = (): void => {
    if (textBuf !== "") {
      parts.push(renderTextWithWikiLinks(textBuf, options, insideLink));
      textBuf = "";
    }
  };
  for (const child of children) {
    if (child.type === "text" || child.type === "html") {
      // Coalesce consecutive text and inline HTML nodes so wikilinks whose labels
      // contain HTML-like tags (e.g. `[[slug|<script>x</script>]]`) still resolve
      // as a single wikilink with all HTML escaped.
      textBuf += child.value;
    } else {
      flushText();
      const rendered = renderNode(child, definitions, options, insideLink);
      if (rendered !== "") parts.push(rendered);
    }
  }
  flushText();
  return parts.join("");
}

function renderNode(
  node: Nodes,
  definitions: ReadonlyMap<string, Definition>,
  options: RenderMarkdownOptions,
  insideLink = false,
): string {
  const renderBlockChildren = (children: readonly Nodes[], joiner = ""): string =>
    children
      .map((child) => renderNode(child, definitions, options, insideLink))
      .filter((part) => part !== "")
      .join(joiner);

  switch (node.type) {
    case "root":
      return renderBlockChildren(node.children as Nodes[], "\n");

    case "heading": {
      const depth = Math.min(Math.max(Math.trunc(node.depth), 1), 6);
      return `<h${depth}>${renderInlineChildren(node.children as Nodes[], definitions, options, insideLink)}</h${depth}>`;
    }

    case "paragraph":
      return `<p>${renderInlineChildren(node.children as Nodes[], definitions, options, insideLink)}</p>`;

    case "text":
      return renderTextWithWikiLinks(node.value, options, insideLink);

    case "emphasis":
      return `<em>${renderInlineChildren(node.children as Nodes[], definitions, options, insideLink)}</em>`;

    case "strong":
      return `<strong>${renderInlineChildren(node.children as Nodes[], definitions, options, insideLink)}</strong>`;

    case "inlineCode":
      return `<code>${escapeHtml(node.value)}</code>`;

    case "code": {
      const lang = node.lang?.trim() ?? "";
      const classAttr =
        lang !== "" && SAFE_LANG_RE.test(lang) ? ` class="language-${escapeHtml(lang)}"` : "";
      return `<pre><code${classAttr}>${escapeHtml(node.value)}</code></pre>`;
    }

    case "list": {
      const tag = node.ordered ? "ol" : "ul";
      const startAttr =
        node.ordered && typeof node.start === "number" && node.start !== 1
          ? ` start="${Math.trunc(node.start)}"`
          : "";
      return `<${tag}${startAttr}>\n${renderBlockChildren(node.children as Nodes[], "\n")}\n</${tag}>`;
    }

    case "listItem": {
      const children = node.children as Nodes[];
      if (
        !node.spread &&
        children.length === 1 &&
        children[0] !== undefined &&
        children[0].type === "paragraph"
      ) {
        return `<li>${renderInlineChildren(children[0].children as Nodes[], definitions, options, insideLink)}</li>`;
      }
      return `<li>${renderBlockChildren(children, "\n")}</li>`;
    }

    case "blockquote":
      return `<blockquote>\n${renderBlockChildren(node.children as Nodes[], "\n")}\n</blockquote>`;

    case "link":
      return renderLinkElement(
        node.url,
        node.title,
        node.children as Nodes[],
        definitions,
        options,
        insideLink,
      );

    case "linkReference": {
      const def = definitions.get(node.identifier.toLowerCase());
      return renderLinkElement(
        def?.url,
        def?.title,
        node.children as Nodes[],
        definitions,
        options,
        insideLink,
      );
    }

    case "image":
      return renderImageElement(node.url, node.alt, node.title);

    case "imageReference": {
      const def = definitions.get(node.identifier.toLowerCase());
      return renderImageElement(def?.url, node.alt, def?.title);
    }

    case "thematicBreak":
      return "<hr>";

    case "break":
      return "<br>";

    case "html":
      // Raw HTML is never passed through; always escape it.
      return escapeHtml(node.value);

    case "definition":
      return "";

    default: {
      // Unknown node types render safely as escaped text.
      if ("value" in node && typeof node.value === "string") {
        return escapeHtml(node.value);
      }
      if ("children" in node && Array.isArray(node.children)) {
        return renderBlockChildren(node.children as Nodes[]);
      }
      return "";
    }
  }
}

/**
 * Renders Markdown (body only, without frontmatter) to safe HTML using `mdast-util-from-markdown`.
 * Raw HTML is escaped, unsafe URL schemes are dropped, images only allow http(s), and concept
 * links and wikilinks resolve to `/p/<id>` only when the target is in `publicPageIds`.
 */
export function renderMarkdownToHtml(markdown: string, options: RenderMarkdownOptions): string {
  if (markdown === "") return "";
  const tree = fromMarkdown(markdown);
  const definitions = collectDefinitions(tree);
  return renderNode(tree, definitions, options);
}

function collectPlainText(node: Nodes, out: string[]): void {
  switch (node.type) {
    case "text":
      out.push(replaceWikiLinksWithLabels(node.value));
      return;
    case "inlineCode":
    case "code":
      out.push(node.value);
      return;
    case "image":
    case "imageReference":
      if (node.alt) out.push(node.alt);
      return;
    case "break":
    case "thematicBreak":
      out.push(" ");
      return;
    case "html":
    case "definition":
      return;
    default:
      if ("children" in node && Array.isArray(node.children)) {
        const isBlock =
          node.type === "paragraph" ||
          node.type === "heading" ||
          node.type === "listItem" ||
          node.type === "blockquote";
        if (isBlock) out.push(" ");
        let textBuf = "";
        const flushText = (): void => {
          if (textBuf !== "") {
            out.push(replaceWikiLinksWithLabels(textBuf));
            textBuf = "";
          }
        };
        for (const child of node.children as Nodes[]) {
          if (child.type === "text") {
            textBuf += child.value;
          } else if (child.type === "html") {
            // Skip raw HTML without splitting an enclosing wikilink across sibling text nodes.
          } else {
            flushText();
            collectPlainText(child, out);
          }
        }
        flushText();
        if (isBlock) out.push(" ");
      }
  }
}

/** Extracts collapsed plain text from a Markdown body (excluding raw HTML and definitions). */
export function extractPlainText(markdown: string): string {
  if (markdown === "") return "";
  const tree = fromMarkdown(markdown);
  const parts: string[] = [];
  collectPlainText(tree, parts);
  return collapseWhitespace(parts.join(""));
}

/**
 * Builds a non-empty plain-text meta description for a concept page:
 * uses `concept.description` if present, else the first ~`maxLength` (default 200)
 * characters of body plain text, falling back to the concept title or id.
 */
export function buildPageDescription(
  concept: { id: string; title?: string; description?: string; body: string },
  maxLength = 200,
): string {
  if (concept.description !== undefined) {
    const explicit = collapseWhitespace(concept.description);
    if (explicit !== "") return explicit;
  }
  const plain = extractPlainText(concept.body);
  if (plain !== "") {
    if (plain.length <= maxLength) return plain;
    const limit = Math.max(1, maxLength - 1);
    const sliced = plain.slice(0, limit);
    const lastSpace = sliced.lastIndexOf(" ");
    const trimmed = lastSpace > Math.floor(limit * 0.6) ? sliced.slice(0, lastSpace) : sliced;
    return `${trimmed.trimEnd()}…`;
  }
  const titleFallback = concept.title !== undefined ? collapseWhitespace(concept.title) : "";
  return titleFallback !== "" ? titleFallback : concept.id;
}
