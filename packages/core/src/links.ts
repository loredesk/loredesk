import type { Definition, Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { isValidConceptId } from "./ids.js";

export interface ExtractedLink {
  /** Target concept id. The concept may not exist: OKF allows broken links. */
  dst: string;
  /** Anchor text, "" when the link has none. */
  label: string;
}

export interface ExtractedLinkWithUrl extends ExtractedLink {
  /** Raw link target URL as written in Markdown. */
  url: string;
}

export interface DraftResolutionContext {
  isDraft: (id: string) => boolean;
  isPublic: (id: string) => boolean;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const EXTENSION = /\.([a-z0-9]+)$/i;
const UI_CONCEPTS_ROUTE_RE = /^(\/?)(?:api\/v1\/)?concepts\/(.+)$/i;

function decodeLinkPath(rawPath: string): string | undefined {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    try {
      return decodeURI(rawPath);
    } catch {
      return undefined;
    }
  }
}

function resolveUiRouteDraft(
  rest: string,
  fromId: string,
  ctx: DraftResolutionContext,
): string | undefined {
  const target = resolveLinkTarget(`/${rest}`, fromId);
  if (target === undefined) return undefined;
  if (ctx.isDraft(target)) return target;
  if (!ctx.isPublic(target) && (target.endsWith("/history") || target.endsWith("/diff"))) {
    const base = target.replace(/\/(?:history|diff)$/, "");
    if (base !== "" && ctx.isDraft(base)) return base;
  }
  return undefined;
}

/**
 * Shared anonymous `public-read` target resolver for draft detection.
 *
 * Maps a raw link target (`url`) from `fromId` to a hidden draft concept id when
 * the target resolves to a draft under:
 * 1. Explicit UI/API routes (`/concepts/<id>`, `/api/v1/concepts/<id>`, including
 *    query strings, fragments, and percent-encoded segments/slashes),
 * 2. Standard Markdown resolution (`resolveLinkTarget`, case-insensitive & decoded),
 * 3. Bundle-root relative fallback for folder-relative targets without leading `/` or `.`,
 * 4. Relative UI/API routes (`concepts/<id>`, `api/v1/concepts/<id>`).
 *
 * External URLs (with a scheme or `//`), pure anchors (`#...`), and empty targets
 * always return `undefined`. Used only for anonymous draft detection; standard
 * link resolution for token/local callers (`resolveLinkTarget`) is unchanged.
 */
export function resolveDraftLinkTarget(
  url: string,
  fromId: string,
  ctx: DraftResolutionContext,
): string | undefined {
  const trimmed = url.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    SCHEME.test(trimmed)
  ) {
    return undefined;
  }
  const withoutQuery = trimmed.replace(/[?#].*$/, "");
  const decoded = decodeLinkPath(withoutQuery);
  if (decoded === undefined) return undefined;
  const lower = decoded.toLowerCase();

  const uiMatch = UI_CONCEPTS_ROUTE_RE.exec(lower);
  if (uiMatch?.[1] === "/" && uiMatch[2]) {
    const uiDraft = resolveUiRouteDraft(uiMatch[2], fromId, ctx);
    if (uiDraft !== undefined) return uiDraft;
  }

  const rel = resolveLinkTarget(lower, fromId);
  if (rel !== undefined) {
    if (ctx.isDraft(rel)) return rel;
    if (ctx.isPublic(rel)) return undefined;
  }

  if (!lower.startsWith("/") && !lower.startsWith(".")) {
    const rootRel = resolveLinkTarget(`/${lower}`, fromId);
    if (rootRel !== undefined) {
      if (ctx.isDraft(rootRel)) return rootRel;
      if (ctx.isPublic(rootRel)) return undefined;
    }
  }

  if (uiMatch?.[2] && uiMatch[1] !== "/") {
    const uiDraft = resolveUiRouteDraft(uiMatch[2], fromId, ctx);
    if (uiDraft !== undefined) return uiDraft;
  }

  return undefined;
}

/**
 * Resolves a Markdown link target against the concept that contains it.
 * Returns undefined for external URLs, pure anchors and non-concept files.
 */
export function resolveLinkTarget(url: string, fromId: string): string | undefined {
  const raw = url.trim();
  if (raw === "" || raw.startsWith("#") || raw.startsWith("//") || SCHEME.test(raw)) {
    return undefined;
  }
  let path = raw.replace(/[?#].*$/, "");
  try {
    path = decodeURI(path);
  } catch {
    return undefined;
  }
  const ext = EXTENSION.exec(path.split("/").pop() ?? "");
  if (ext) {
    if (ext[1]?.toLowerCase() !== "md") return undefined;
    path = path.slice(0, -3);
  }
  // ASSUMPTION: a leading "/" means the bundle root; links without ".md" are also concepts.
  const segments = path.startsWith("/") ? [] : fromId.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return undefined; // above the bundle root
      segments.pop();
    } else segments.push(part);
  }
  const id = segments.join("/");
  // ASSUMPTION: targets that are not valid concept ids (e.g. "Foo Bar.md") are ignored.
  return isValidConceptId(id) ? id : undefined;
}

export function textOf(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if ("alt" in node && typeof node.alt === "string") return node.alt;
  if ("children" in node) return node.children.map((child) => textOf(child as Nodes)).join("");
  return "";
}

/**
 * Extracts raw Markdown links (`link` and `linkReference`) along with their
 * standard resolved concept id (`dst`) and raw `url`, in document order.
 * Parsed with mdast, so links inside code are never picked up.
 */
export function extractLinksWithUrls(body: string, fromId: string): ExtractedLinkWithUrl[] {
  const tree = fromMarkdown(body);
  const definitions = new Map<string, Definition>();
  const visit = (node: Nodes, fn: (n: Nodes) => void): void => {
    fn(node);
    if ("children" in node) for (const child of node.children) visit(child as Nodes, fn);
  };
  visit(tree, (node) => {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node);
    }
  });

  const links: ExtractedLinkWithUrl[] = [];
  visit(tree, (node) => {
    let url: string | undefined;
    if (node.type === "link") url = node.url;
    else if (node.type === "linkReference") url = definitions.get(node.identifier)?.url;
    if (url === undefined) return;
    const dst = resolveLinkTarget(url, fromId);
    if (dst === undefined) return;
    links.push({ dst, label: textOf(node).trim(), url });
  });
  return links;
}

/**
 * Extracts links to concepts from a Markdown body, in document order, without
 * duplicates. Parsed with mdast, so links inside code are never picked up.
 */
export function extractLinks(body: string, fromId: string): ExtractedLink[] {
  const links: ExtractedLink[] = [];
  const seen = new Set<string>();
  for (const { dst, label } of extractLinksWithUrls(body, fromId)) {
    const key = `${dst}\u0000${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ dst, label });
  }
  return links;
}

/**
 * Extracts concept links from a Markdown body for anonymous `public-read` output.
 * Drops any link whose raw target resolves to a hidden draft under `resolveDraftLinkTarget`,
 * while preserving the standard `resolveLinkTarget` destination ids for non-draft links.
 */
export function extractPublicLinks(
  body: string,
  fromId: string,
  ctx: DraftResolutionContext,
): ExtractedLink[] {
  const links: ExtractedLink[] = [];
  const seen = new Set<string>();
  for (const { dst, label, url } of extractLinksWithUrls(body, fromId)) {
    if (resolveDraftLinkTarget(url, fromId, ctx) !== undefined) continue;
    const key = `${dst}\u0000${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ dst, label });
  }
  return links;
}
