import { type ConceptDocument, serializeConceptFile } from "../frontmatter.js";
import { type BundleFile, DEFAULT_CONCEPT_TYPE, type ImportWarning } from "../okf/types.js";
import {
  allocateConceptIds,
  attachmentPlaceholder,
  classifyUrlScheme,
  compareStrings,
  decodeUtf8,
  formatMarkdownLink,
  relativeConceptLink,
  resolveRelativePosixPath,
  safeDecodeUriComponent,
  slugifyPath,
  slugifySegment,
  stripQuery,
  stripQueryAndHash,
} from "./common.js";
import {
  elementText,
  findElement,
  type HtmlElementNode,
  hasClass,
  htmlNodeToMarkdown,
  parseHtml,
  sanitizeHtmlTextForMarkdown,
} from "./html.js";
import { buildProvenance, sha256Prefixed } from "./provenance.js";
import type { ConverterResult, ConvertOptions, SkippedSourceItem, SourceFile } from "./types.js";

const ATTACHMENT_REASON = "attachment (binary files are not imported)";

const PAGE_ID_UNDERSCORE_RE = /_(\d+)\.html?$/i;
const PAGE_ID_ONLY_RE = /^(\d+)\.html?$/i;

interface BreadcrumbItem {
  text: string;
  href?: string;
}

interface ParsedConfluencePage {
  origPath: string;
  relPath: string;
  bytes: Uint8Array;
  isIndex: boolean;
  doc: HtmlElementNode;
  spaceLabel?: string;
  title: string;
  ownSlug: string;
  pageId?: string;
  breadcrumbs: BreadcrumbItem[];
  tags: string[];
}

function stripSpaceRootDir(files: readonly SourceFile[]): {
  spaceDir?: string;
  normalized: { origPath: string; relPath: string; bytes: Uint8Array }[];
} {
  if (files.length === 0) return { normalized: [] };
  const hasRootIndex = files.some((f) => f.path.toLowerCase() === "index.html");
  if (!hasRootIndex && files.every((f) => f.path.includes("/"))) {
    const roots = new Set(files.map((f) => f.path.split("/")[0] ?? ""));
    if (roots.size === 1) {
      const spaceDir = [...roots][0] ?? "";
      const prefix = `${spaceDir}/`;
      return {
        spaceDir,
        normalized: files.map((f) => ({
          origPath: f.path,
          relPath: f.path.slice(prefix.length),
          bytes: f.bytes,
        })),
      };
    }
  }
  return {
    normalized: files.map((f) => ({ origPath: f.path, relPath: f.path, bytes: f.bytes })),
  };
}

function extractPageId(filename: string): string | undefined {
  const leaf = filename.split("/").pop() ?? filename;
  const underscored = PAGE_ID_UNDERSCORE_RE.exec(leaf);
  if (underscored?.[1]) return underscored[1];
  const numeric = PAGE_ID_ONLY_RE.exec(leaf);
  if (numeric?.[1]) return numeric[1];
  return undefined;
}

function titleFromFilename(filename: string): string {
  const leaf = filename.split("/").pop() ?? filename;
  const withoutId = leaf.replace(/_\d+\.html?$/i, "").replace(/\.html?$/i, "");
  return withoutId.replace(/[-_+]+/g, " ").trim() || "Untitled";
}

function extractTitleAndSpace(
  doc: HtmlElementNode,
  relPath: string,
): { title: string; spaceLabel?: string } {
  const titleEl = findElement(doc, (el) => el.tag === "title");
  const rawHeadTitle = titleEl ? elementText(titleEl).replace(/\s+/g, " ").trim() : "";

  let spaceLabel: string | undefined;
  let headPageTitle = rawHeadTitle;
  const sepIdx = rawHeadTitle.indexOf(" : ");
  if (sepIdx !== -1) {
    spaceLabel = rawHeadTitle.slice(0, sepIdx).trim();
    headPageTitle = rawHeadTitle.slice(sepIdx + 3).trim();
  }

  const titleTextEl =
    findElement(doc, (el) => el.attrs.id === "title-text") ??
    findElement(doc, (el) => el.attrs.id === "title-heading");
  let bodyHeading = titleTextEl ? elementText(titleTextEl).replace(/\s+/g, " ").trim() : "";
  if (spaceLabel && bodyHeading.startsWith(`${spaceLabel} : `)) {
    bodyHeading = bodyHeading.slice(spaceLabel.length + 3).trim();
  }

  const title = headPageTitle || bodyHeading || titleFromFilename(relPath);
  return spaceLabel !== undefined ? { title, spaceLabel } : { title };
}

/**
 * Collects outermost elements matching `predicate` under `root` in document order
 * without descending into already-matched subtrees (iterative, O(N) total work).
 */
function findOutermostElements(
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
    if (predicate(el)) {
      out.push(el);
      continue;
    }
    for (let idx = el.children.length - 1; idx >= 0; idx--) {
      const child = el.children[idx];
      if (child && child.kind === "element") stack.push(child);
    }
  }
  return out;
}

function extractBreadcrumbs(doc: HtmlElementNode): BreadcrumbItem[] {
  const list =
    findElement(doc, (el) => el.tag === "ol" && el.attrs.id === "breadcrumbs") ??
    findElement(doc, (el) => el.attrs.id === "breadcrumbs");
  if (!list) return [];

  const items: BreadcrumbItem[] = [];
  for (const li of findOutermostElements(list, (el) => el.tag === "li")) {
    const link = findElement(li, (el) => el.tag === "a");
    const text = elementText(link ?? li)
      .replace(/\s+/g, " ")
      .trim();
    if (text === "") continue;
    const href = link?.attrs.href?.trim();
    items.push(href ? { text, href } : { text });
  }
  return items;
}

function extractLabels(doc: HtmlElementNode): string[] {
  const labelSection =
    findElement(doc, (el) => el.attrs.id === "labels-section") ??
    findElement(doc, (el) => hasClass(el, "page-labels"));
  if (!labelSection) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const el of findOutermostElements(
    labelSection,
    (node) => hasClass(node, "aui-label") || hasClass(node, "label"),
  )) {
    const text = elementText(el).replace(/\s+/g, " ").trim();
    if (text !== "" && !seen.has(text)) {
      seen.add(text);
      tags.push(text);
    }
  }
  return tags;
}

function isConfluenceSectionHeading(el: HtmlElementNode): boolean {
  return el.tag === "h1" || el.tag === "h2" || el.tag === "h3" || hasClass(el, "pageSectionTitle");
}

/**
 * Precomputes all Confluence `pageSection` elements that represent an Attachments section
 * in a single iterative post-order pass (O(N)) so nested `.pageSection` elements never
 * trigger quadratic subtree rescans during rendering.
 */
function findConfluenceAttachmentsSections(root: HtmlElementNode): Set<HtmlElementNode> {
  const result = new Set<HtmlElementNode>();
  const postOrder: HtmlElementNode[] = [];
  const walkStack: HtmlElementNode[] = [root];
  while (walkStack.length > 0) {
    const node = walkStack.pop();
    if (!node) continue;
    postOrder.push(node);
    for (const child of node.children) {
      if (child.kind === "element") walkStack.push(child);
    }
  }

  const hasAttachmentsDesc = new Map<HtmlElementNode, boolean>();
  const firstHeadingDesc = new Map<HtmlElementNode, HtmlElementNode | undefined>();
  const headingIsAttachments = new Map<HtmlElementNode, boolean>();

  for (let i = postOrder.length - 1; i >= 0; i--) {
    const node = postOrder[i];
    if (!node) continue;

    let descHasAttachments = false;
    let descFirstHeading: HtmlElementNode | undefined;

    for (const child of node.children) {
      if (child.kind !== "element") continue;
      if (child.attrs.id === "attachments" || hasAttachmentsDesc.get(child)) {
        descHasAttachments = true;
      }
      if (descFirstHeading === undefined) {
        if (isConfluenceSectionHeading(child)) {
          descFirstHeading = child;
        } else {
          descFirstHeading = firstHeadingDesc.get(child);
        }
      }
    }

    if (hasClass(node, "pageSection")) {
      if (descHasAttachments) {
        result.add(node);
      } else if (descFirstHeading !== undefined) {
        let isAttHeading = headingIsAttachments.get(descFirstHeading);
        if (isAttHeading === undefined) {
          isAttHeading = /^attachments\b/i.test(elementText(descFirstHeading).trim());
          headingIsAttachments.set(descFirstHeading, isAttHeading);
        }
        if (isAttHeading) result.add(node);
      }
    }

    if (descHasAttachments) hasAttachmentsDesc.set(node, true);
    if (descFirstHeading !== undefined) firstHeadingDesc.set(node, descFirstHeading);
  }

  return result;
}

function createConfluenceSkipPredicate(root: HtmlElementNode): (el: HtmlElementNode) => boolean {
  const attachmentSections = findConfluenceAttachmentsSections(root);
  return (el: HtmlElementNode): boolean => {
    const id = el.attrs.id ?? "";
    if (
      id === "attachments" ||
      id.startsWith("page-metadata") ||
      id === "breadcrumbs" ||
      id === "title-heading" ||
      id === "footer" ||
      id === "footer-logo" ||
      id === "likes-and-labels-container" ||
      id === "labels-section"
    ) {
      return true;
    }
    if (
      hasClass(el, "page-metadata") ||
      hasClass(el, "page-metadata-modification-info") ||
      hasClass(el, "breadcrumbs")
    ) {
      return true;
    }
    return attachmentSections.has(el);
  };
}

/**
 * Converts a Confluence Data Center/Server HTML space export (folder or `.zip`)
 * into OKF `BundleFile[]` entries, preserving page hierarchy from breadcrumbs,
 * internal page cross-links, and clean Markdown bodies without scripts or chrome.
 */
export function convertConfluence(
  sourceFiles: readonly SourceFile[],
  options: ConvertOptions = {},
): ConverterResult {
  const defaultType = (options.defaultType ?? DEFAULT_CONCEPT_TYPE).trim() || DEFAULT_CONCEPT_TYPE;
  const importedAt = options.importedAt ?? new Date().toISOString();
  const skipped: SkippedSourceItem[] = [];
  const warnings: ImportWarning[] = [];

  const { spaceDir, normalized } = stripSpaceRootDir(sourceFiles);

  const htmlEntries: { origPath: string; relPath: string; bytes: Uint8Array }[] = [];

  for (const entry of normalized) {
    const lower = entry.relPath.toLowerCase();
    // ASSUMPTION: `styles/` and `images/` contain Confluence export chrome (CSS/icons),
    // not user attachments, so they are skipped silently while `attachments/` and other
    // non-HTML files are reported in `skipped_sources`.
    if (lower.startsWith("styles/") || lower.startsWith("images/")) {
      continue;
    }
    if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      htmlEntries.push(entry);
    } else {
      skipped.push({ path: entry.origPath, reason: ATTACHMENT_REASON });
    }
  }

  // Pass 1: parse all HTML pages to extract titles, space name, pageIds, and breadcrumbs.
  const pages: ParsedConfluencePage[] = [];
  for (const entry of [...htmlEntries].sort((a, b) => compareStrings(a.relPath, b.relPath))) {
    const doc = parseHtml(decodeUtf8(entry.bytes));
    const isIndex = entry.relPath.toLowerCase() === "index.html";
    const { title, spaceLabel } = extractTitleAndSpace(doc, entry.relPath);
    const pageId = extractPageId(entry.relPath);
    const breadcrumbs = extractBreadcrumbs(doc);
    const tags = extractLabels(doc);

    const parsedPage: ParsedConfluencePage = {
      origPath: entry.origPath,
      relPath: entry.relPath,
      bytes: entry.bytes,
      isIndex,
      doc,
      title,
      ownSlug: slugifySegment(title),
      breadcrumbs,
      tags,
    };
    if (spaceLabel !== undefined) parsedPage.spaceLabel = spaceLabel;
    if (pageId !== undefined) parsedPage.pageId = pageId;
    pages.push(parsedPage);
  }

  const indexPage = pages.find((p) => p.isIndex);
  const detectedSpaceLabel =
    spaceDir ??
    indexPage?.spaceLabel ??
    pages.find((p) => p.spaceLabel !== undefined)?.spaceLabel ??
    indexPage?.title ??
    "space-home";

  // ASSUMPTION: Confluence's `index.html` becomes the space home concept using the
  // slugified space name (e.g. `eng` or `engineering`), never the OKF-reserved id `index`.
  const spaceHomeSlug = slugifySegment(detectedSpaceLabel);

  // Lookup ownSlug by filename/pageId so breadcrumb hrefs resolve cleanly to parent page slugs.
  const ownSlugByRelLower = new Map<string, string>();
  const ownSlugByPageId = new Map<string, string>();
  for (const page of pages) {
    ownSlugByRelLower.set(page.relPath.toLowerCase(), page.ownSlug);
    const leaf = (page.relPath.split("/").pop() ?? page.relPath).toLowerCase();
    if (!ownSlugByRelLower.has(leaf)) ownSlugByRelLower.set(leaf, page.ownSlug);
    if (page.pageId) ownSlugByPageId.set(page.pageId, page.ownSlug);
  }

  const allocationInputs = pages.map((page) => {
    if (page.isIndex) {
      return { sourcePath: page.relPath, desiredId: spaceHomeSlug };
    }

    const parentSlugs: string[] = [];
    for (let i = 0; i < page.breadcrumbs.length; i++) {
      const crumb = page.breadcrumbs[i];
      if (!crumb) continue;
      const hrefClean = crumb.href
        ? safeDecodeUriComponent(stripQueryAndHash(crumb.href)).replaceAll("\\", "/")
        : undefined;
      const hrefLeaf = hrefClean ? (hrefClean.split("/").pop() ?? hrefClean).toLowerCase() : "";

      // Skip the space root / index.html breadcrumb so pages nest under parent pages, not `index/`.
      if (hrefLeaf === "index.html") continue;
      if (
        i === 0 &&
        !hrefClean &&
        (crumb.text.toLowerCase() === detectedSpaceLabel.toLowerCase() ||
          crumb.text.toLowerCase() === (indexPage?.title.toLowerCase() ?? ""))
      ) {
        continue;
      }
      // Skip self-referencing trailing breadcrumb if present.
      if (hrefLeaf !== "" && hrefLeaf === (page.relPath.split("/").pop() ?? "").toLowerCase()) {
        continue;
      }

      let crumbSlug: string | undefined;
      if (hrefClean) {
        const resolved = resolveRelativePosixPath(page.relPath, hrefClean);
        if (resolved !== null) {
          crumbSlug = ownSlugByRelLower.get(resolved.toLowerCase());
        }
        if (!crumbSlug) crumbSlug = ownSlugByRelLower.get(hrefLeaf);
        if (!crumbSlug) {
          const pid = extractPageId(hrefLeaf);
          if (pid) crumbSlug = ownSlugByPageId.get(pid);
        }
      }
      parentSlugs.push(crumbSlug ?? slugifySegment(crumb.text));
    }

    return {
      sourcePath: page.relPath,
      desiredId: slugifyPath([...parentSlugs, page.ownSlug]),
    };
  });

  const allocated = allocateConceptIds(allocationInputs);
  for (const w of allocated.warnings) warnings.push(w);

  const conceptByRelLower = new Map<string, string>();
  const conceptByBasenameLower = new Map<string, string>();
  const conceptByPageId = new Map<string, string>();
  const titleByConceptId = new Map<string, string>();

  for (const page of pages) {
    const id = allocated.idBySourcePath.get(page.relPath);
    if (!id) continue;
    titleByConceptId.set(id, page.title);
    conceptByRelLower.set(page.relPath.toLowerCase(), id);
    const leaf = (page.relPath.split("/").pop() ?? page.relPath).toLowerCase();
    if (!conceptByBasenameLower.has(leaf)) conceptByBasenameLower.set(leaf, id);
    if (page.pageId && !conceptByPageId.has(page.pageId)) {
      conceptByPageId.set(page.pageId, id);
    }
  }

  // Pass 2: convert each page body to Markdown with rewritten links and safe HTML stripping.
  const files: BundleFile[] = [];

  for (const page of pages) {
    const conceptId = allocated.idBySourcePath.get(page.relPath);
    if (!conceptId) continue;

    const mainContent =
      findElement(page.doc, (el) => el.attrs.id === "main-content") ??
      findElement(page.doc, (el) => el.tag === "body") ??
      page.doc;

    const body = htmlNodeToMarkdown(mainContent, {
      shouldSkipElement: createConfluenceSkipPredicate(mainContent),
      resolveLink: (rawHref, label) => {
        const href = rawHref.trim();
        if (href === "") return label;

        const schemeKind = classifyUrlScheme(href);
        if (schemeKind === "unsafe") return label;
        if (href.startsWith("#")) {
          return formatMarkdownLink(label || sanitizeHtmlTextForMarkdown(href), href);
        }
        if (schemeKind === "safe-external") {
          return formatMarkdownLink(label || sanitizeHtmlTextForMarkdown(href), href);
        }

        const hashIdx = href.indexOf("#");
        const pathOnly = stripQuery(hashIdx === -1 ? href : href.slice(0, hashIdx));
        const anchor = hashIdx === -1 ? undefined : href.slice(hashIdx + 1);
        const decoded = safeDecodeUriComponent(pathOnly).replaceAll("\\", "/");
        const resolved = resolveRelativePosixPath(page.relPath, decoded) ?? decoded;
        const lowerResolved = resolved.toLowerCase();

        if (lowerResolved.startsWith("attachments/") || lowerResolved.includes("/attachments/")) {
          return attachmentPlaceholder(resolved);
        }
        if (lowerResolved.startsWith("images/") || lowerResolved.includes("/images/")) {
          return label;
        }

        const leafLower = (lowerResolved.split("/").pop() ?? lowerResolved).toLowerCase();
        let targetId =
          conceptByRelLower.get(lowerResolved) ?? conceptByBasenameLower.get(leafLower);
        if (!targetId) {
          const pid = extractPageId(leafLower);
          if (pid) targetId = conceptByPageId.get(pid);
        }

        if (targetId) {
          const fallbackLabel = titleByConceptId.get(targetId) || decoded;
          const targetLabel = label || sanitizeHtmlTextForMarkdown(fallbackLabel);
          return formatMarkdownLink(targetLabel, relativeConceptLink(conceptId, targetId, anchor));
        }

        if (lowerResolved.endsWith(".html") || lowerResolved.endsWith(".htm")) {
          const fallbackSlug = slugifySegment(titleFromFilename(resolved));
          return formatMarkdownLink(
            label || fallbackSlug,
            relativeConceptLink(conceptId, fallbackSlug, anchor),
          );
        }

        return attachmentPlaceholder(resolved);
      },
      resolveImage: (rawSrc, alt) => {
        const src = rawSrc.trim();
        if (src === "") return alt;
        const schemeKind = classifyUrlScheme(src, { isImage: true });
        if (schemeKind === "unsafe") return alt;
        if (schemeKind === "safe-external") {
          const safeAlt = alt
            .replace(/([[\]])/g, "\\$1")
            .replace(/\s+/g, " ")
            .trim();
          return `![${safeAlt}](${src})`;
        }

        const decoded = safeDecodeUriComponent(stripQueryAndHash(src)).replaceAll("\\", "/");
        const resolved = resolveRelativePosixPath(page.relPath, decoded) ?? decoded;
        const lower = resolved.toLowerCase();

        if (lower.startsWith("attachments/") || lower.includes("/attachments/")) {
          return attachmentPlaceholder(resolved);
        }
        if (lower.startsWith("images/") || lower.includes("/images/")) {
          return alt;
        }
        return attachmentPlaceholder(resolved);
      },
    });

    const conceptDoc: ConceptDocument & { type: string } = {
      type: defaultType,
      title: page.title,
      tags: page.tags,
      extra: {
        provenance: buildProvenance({
          source: "confluence",
          sourceKey: `confluence:${page.origPath}`,
          sourcePath: page.origPath,
          importedAt,
          sourceHash: sha256Prefixed(page.bytes),
        }),
      },
      body,
    };
    files.push({ path: `${conceptId}.md`, content: serializeConceptFile(conceptDoc) });
  }

  skipped.sort((a, b) => compareStrings(a.path, b.path));
  return { files, skipped, warnings };
}
