import type { Definition, Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { isValidConceptId } from "./ids.js";

export interface ExtractedLink {
  /** Target concept id. The concept may not exist: OKF allows broken links. */
  dst: string;
  /** Anchor text, "" when the link has none. */
  label: string;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const EXTENSION = /\.([a-z0-9]+)$/i;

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
 * Extracts links to concepts from a Markdown body, in document order, without
 * duplicates. Parsed with mdast, so links inside code are never picked up.
 */
export function extractLinks(body: string, fromId: string): ExtractedLink[] {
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

  const links: ExtractedLink[] = [];
  const seen = new Set<string>();
  visit(tree, (node) => {
    let url: string | undefined;
    if (node.type === "link") url = node.url;
    else if (node.type === "linkReference") url = definitions.get(node.identifier)?.url;
    if (url === undefined) return;
    const dst = resolveLinkTarget(url, fromId);
    if (dst === undefined) return;
    const label = textOf(node).trim();
    const key = `${dst}\u0000${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ dst, label });
  });
  return links;
}
