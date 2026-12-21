import type { Content, ListItem, PhrasingContent, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { conceptHref, resolveMarkdownConceptLink } from "../lib/router.js";
import { Link } from "./Link.js";

export interface MarkdownProps {
  source: string;
  /** Current concept id, used to resolve relative `.md` links. */
  conceptId?: string;
  /** Optional set of existing concept IDs to mark unresolved wikilinks. */
  knownConceptIds?: ReadonlySet<string>;
}

const WIKILINK_RE = /\[\[([^[\]|]+?)(?:\|([^[\]]+?))?\]\]/g;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNSAFE_TARGET_RE = /[<>'"\\]/;

function resolveWikilinkTarget(rawTarget: string, conceptId?: string): string | undefined {
  const trimmed = rawTarget.trim();
  if (
    trimmed === "" ||
    URI_SCHEME_RE.test(trimmed) ||
    trimmed.startsWith("//") ||
    UNSAFE_TARGET_RE.test(trimmed)
  ) {
    return undefined;
  }

  // Only explicit ./ or ../ wikilinks resolve relative to the current concept folder;
  // desk-root wikilinks like [[decisions/auth]] resolve from the desk root.
  const isExplicitRelative = trimmed.startsWith("./") || trimmed.startsWith("../");
  const resolved = isExplicitRelative
    ? resolveMarkdownConceptLink(trimmed, conceptId)
    : resolveMarkdownConceptLink(`/${trimmed.replace(/^\/+/, "")}`);
  if (resolved) {
    if (URI_SCHEME_RE.test(resolved) || UNSAFE_TARGET_RE.test(resolved)) {
      return undefined;
    }
    return resolved;
  }

  const fallback = trimmed.replace(/\.md$/i, "").replace(/^\/+/, "").trim();
  if (
    fallback === "" ||
    URI_SCHEME_RE.test(fallback) ||
    fallback.startsWith("//") ||
    UNSAFE_TARGET_RE.test(fallback)
  ) {
    return undefined;
  }
  return fallback;
}

/**
 * Splits a Markdown text node on `[[target]]` and `[[target|Label]]` wikilinks,
 * returning Preact `<Link>` nodes for safe concept targets and plain escaped text
 * for everything else (including unsafe URI schemes or malformed targets).
 */
export function renderTextWithWikilinks(
  text: string,
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
): ComponentChildren {
  if (!text.includes("[[")) {
    return text;
  }

  const out: ComponentChildren[] = [];
  WIKILINK_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null = WIKILINK_RE.exec(text);

  while (match !== null) {
    const start = match.index;
    if (start > lastIndex) {
      out.push(text.slice(lastIndex, start));
    }

    const fullMatch = match[0];
    const rawTarget = (match[1] ?? "").trim();
    const explicitLabel = match[2]?.trim();
    const resolvedId = resolveWikilinkTarget(rawTarget, conceptId);

    if (!resolvedId) {
      out.push(fullMatch);
    } else {
      const label =
        explicitLabel && explicitLabel !== ""
          ? explicitLabel
          : rawTarget.split("/").pop() || rawTarget;
      const isUnresolved = knownConceptIds !== undefined && !knownConceptIds.has(resolvedId);
      out.push(
        <Link
          key={`wikilink-${start}-${resolvedId}`}
          href={conceptHref(resolvedId)}
          class={isUnresolved ? "md-concept-link md-wikilink-unresolved" : "md-concept-link"}
          title={isUnresolved ? `${resolvedId} (not created yet)` : resolvedId}
        >
          {label}
        </Link>,
      );
    }

    lastIndex = start + fullMatch.length;
    match = WIKILINK_RE.exec(text);
  }

  if (lastIndex === 0) {
    return text;
  }
  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

function renderPhrasing(
  nodes: readonly PhrasingContent[],
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
  insideLink = false,
): ComponentChildren[] {
  return nodes.map((node, index) => {
    const key = `${node.type}-${index}`;
    switch (node.type) {
      case "text":
        return insideLink
          ? node.value
          : renderTextWithWikilinks(node.value, conceptId, knownConceptIds);
      case "inlineCode":
        return <code key={key}>{node.value}</code>;
      case "strong":
        return (
          <strong key={key}>
            {renderPhrasing(node.children, conceptId, knownConceptIds, insideLink)}
          </strong>
        );
      case "emphasis":
        return (
          <em key={key}>{renderPhrasing(node.children, conceptId, knownConceptIds, insideLink)}</em>
        );
      case "break":
        return <br key={key} />;
      case "link": {
        const targetConcept = resolveMarkdownConceptLink(node.url, conceptId);
        if (targetConcept) {
          return (
            <Link
              key={key}
              href={conceptHref(targetConcept)}
              class="md-concept-link"
              title={node.title ?? targetConcept}
            >
              {renderPhrasing(node.children, conceptId, knownConceptIds, true)}
            </Link>
          );
        }
        const safeUrl =
          node.url.startsWith("http://") ||
          node.url.startsWith("https://") ||
          node.url.startsWith("mailto:") ||
          node.url.startsWith("#")
            ? node.url
            : "#";
        return (
          <a
            key={key}
            href={safeUrl}
            title={node.title ?? undefined}
            target={safeUrl.startsWith("#") ? undefined : "_blank"}
            rel={safeUrl.startsWith("#") ? undefined : "noopener noreferrer"}
          >
            {renderPhrasing(node.children, conceptId, knownConceptIds, true)}
          </a>
        );
      }
      case "image": {
        const safeSrc =
          node.url.startsWith("http://") ||
          node.url.startsWith("https://") ||
          node.url.startsWith("/")
            ? node.url
            : "";
        if (!safeSrc) return node.alt ?? "";
        return <img key={key} src={safeSrc} alt={node.alt ?? ""} title={node.title ?? undefined} />;
      }
      case "html":
        return <code key={key}>{node.value}</code>;
      default:
        return null;
    }
  });
}

function renderListItem(
  item: ListItem,
  key: string,
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
): ComponentChildren {
  return <li key={key}>{renderBlocks(item.children as Content[], conceptId, knownConceptIds)}</li>;
}

function renderBlocks(
  nodes: readonly (RootContent | Content)[],
  conceptId?: string,
  knownConceptIds?: ReadonlySet<string>,
): ComponentChildren[] {
  return nodes.map((node, index) => {
    const key = `${node.type}-${index}`;
    switch (node.type) {
      case "heading": {
        const children = renderPhrasing(node.children, conceptId, knownConceptIds);
        if (node.depth === 1) return <h1 key={key}>{children}</h1>;
        if (node.depth === 2) return <h2 key={key}>{children}</h2>;
        if (node.depth === 3) return <h3 key={key}>{children}</h3>;
        if (node.depth === 4) return <h4 key={key}>{children}</h4>;
        if (node.depth === 5) return <h5 key={key}>{children}</h5>;
        return <h6 key={key}>{children}</h6>;
      }
      case "paragraph":
        return <p key={key}>{renderPhrasing(node.children, conceptId, knownConceptIds)}</p>;
      case "list":
        if (node.ordered) {
          return (
            <ol key={key} start={node.start ?? 1}>
              {node.children.map((item, idx) =>
                renderListItem(item, `${key}-${idx}`, conceptId, knownConceptIds),
              )}
            </ol>
          );
        }
        return (
          <ul key={key}>
            {node.children.map((item, idx) =>
              renderListItem(item, `${key}-${idx}`, conceptId, knownConceptIds),
            )}
          </ul>
        );
      case "blockquote":
        return (
          <blockquote key={key}>
            {renderBlocks(node.children, conceptId, knownConceptIds)}
          </blockquote>
        );
      case "code":
        return (
          <pre key={key} class="md-code-block">
            <code data-lang={node.lang ?? undefined}>{node.value}</code>
          </pre>
        );
      case "thematicBreak":
        return <hr key={key} />;
      case "html":
        return (
          <pre key={key} class="md-code-block">
            <code>{node.value}</code>
          </pre>
        );
      default:
        return null;
    }
  });
}

export function Markdown({ source, conceptId, knownConceptIds }: MarkdownProps) {
  const tree = useMemo<Root>(() => fromMarkdown(source), [source]);
  if (source.trim() === "") {
    return <p class="muted">No content.</p>;
  }
  return <div class="markdown">{renderBlocks(tree.children, conceptId, knownConceptIds)}</div>;
}
