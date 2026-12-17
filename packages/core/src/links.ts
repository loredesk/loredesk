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
export const CONCEPT_ROUTE_PREFIX_RE = /^(?:api\/v1\/)?concepts\/(.+)$/;
/** Public-page route prefix (`/p/<id>`) used by anonymous public-read output. */
export const PUBLIC_PAGE_ROUTE_PREFIX_RE = /^p\/(.+)$/;

/** Matches Obsidian/OKF-style wiki-links: `[[target]]` or `[[target|label]]`. */
export const WIKI_LINK_RE = /\[\[([^[\]\r\n]+)\]\]/g;

type DraftCandidateMatch = { kind: "draft"; id: string } | { kind: "public" } | { kind: "none" };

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

function normalizeBundlePath(path: string, baseSegments: readonly string[]): string | undefined {
  let clean = path;
  const ext = EXTENSION.exec(clean.split("/").pop() ?? "");
  if (ext) {
    if (ext[1]?.toLowerCase() !== "md") return undefined;
    clean = clean.slice(0, -3);
  }
  // ASSUMPTION: a leading "/" means the bundle root; links without ".md" are also concepts.
  const segments = clean.startsWith("/") ? [] : [...baseSegments];
  for (const part of clean.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return undefined; // above the bundle root
      segments.pop();
    } else segments.push(part);
  }
  return segments.length > 0 ? segments.join("/") : undefined;
}

function checkRouteTarget(routeTarget: string, ctx: DraftResolutionContext): DraftCandidateMatch {
  if (isValidConceptId(routeTarget)) {
    if (ctx.isDraft(routeTarget)) return { kind: "draft", id: routeTarget };
    if (ctx.isPublic(routeTarget)) return { kind: "public" };
  }
  if (routeTarget.endsWith("/history") || routeTarget.endsWith("/diff")) {
    const base = routeTarget.replace(/\/(?:history|diff)$/, "");
    if (base !== "" && isValidConceptId(base)) {
      if (ctx.isDraft(base)) return { kind: "draft", id: base };
      if (ctx.isPublic(base)) return { kind: "public" };
    }
  }
  return { kind: "none" };
}

function matchDraftCandidate(candidate: string, ctx: DraftResolutionContext): DraftCandidateMatch {
  // Public-page routes: `/p/<id>` names the concept `<id>`; the literal id `p/<id>` only wins
  // when it is itself a visible public concept.
  const pageTarget = PUBLIC_PAGE_ROUTE_PREFIX_RE.exec(candidate)?.[1];
  if (pageTarget !== undefined && !(isValidConceptId(candidate) && ctx.isPublic(candidate))) {
    const pageMatch = checkRouteTarget(pageTarget, ctx);
    if (pageMatch.kind !== "none") return pageMatch;
  }
  if (isValidConceptId(candidate)) {
    if (ctx.isDraft(candidate)) return { kind: "draft", id: candidate };
    if (ctx.isPublic(candidate)) return { kind: "public" };
  }
  const routeTarget = CONCEPT_ROUTE_PREFIX_RE.exec(candidate)?.[1];
  if (routeTarget !== undefined) {
    if (isValidConceptId(routeTarget)) {
      if (ctx.isDraft(routeTarget)) return { kind: "draft", id: routeTarget };
      if (ctx.isPublic(routeTarget)) return { kind: "public" };
    }
    if (routeTarget.endsWith("/history") || routeTarget.endsWith("/diff")) {
      const base = routeTarget.replace(/\/(?:history|diff)$/, "");
      if (base !== "" && isValidConceptId(base)) {
        if (ctx.isDraft(base)) return { kind: "draft", id: base };
        if (ctx.isPublic(base)) return { kind: "public" };
      }
    }
  }
  return { kind: "none" };
}

/**
 * Shared anonymous `public-read` target resolver for draft detection.
 *
 * First normalizes `url` to a bundle path (stripping query/fragment, decoding
 * percent-encoding, resolving `./` and `../` with leading `/` as bundle root)
 * under:
 * 1. Standard relative Markdown resolution against `fromId`,
 * 2. Bundle-root fallback for folder-relative targets without leading `/` or `.`.
 *
 * On each normalized candidate, checks whether the candidate itself or its
 * remainder after stripping a leading `api/v1/concepts/` or `concepts/` prefix
 * (including `/history` or `/diff` sub-routes) resolves to a hidden draft.
 *
 * External URLs (with a scheme or `//`), pure anchors (`#...`), and empty targets
 * always return `undefined`. A candidate that resolves to a public concept is not
 * treated as a draft. Used only for anonymous draft detection; standard link
 * resolution for token/local callers (`resolveLinkTarget`) is unchanged.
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

  const baseSegments = fromId.split("/").slice(0, -1);
  const rel = normalizeBundlePath(lower, baseSegments);
  if (rel !== undefined) {
    const match = matchDraftCandidate(rel, ctx);
    if (match.kind === "draft") return match.id;
    if (match.kind === "public") return undefined;
  }

  if (!lower.startsWith("/") && !lower.startsWith(".") && baseSegments.length > 0) {
    const rootRel = normalizeBundlePath(lower, []);
    if (rootRel !== undefined) {
      const match = matchDraftCandidate(rootRel, ctx);
      if (match.kind === "draft") return match.id;
      if (match.kind === "public") return undefined;
    }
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
  const id = normalizeBundlePath(path, fromId.split("/").slice(0, -1));
  // ASSUMPTION: targets that are not valid concept ids (e.g. "Foo Bar.md") are ignored.
  return id !== undefined && isValidConceptId(id) ? id : undefined;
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
