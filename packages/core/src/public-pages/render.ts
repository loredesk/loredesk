import type { Concept } from "../concepts/types.js";
import { isValidConceptId } from "../ids.js";
import {
  BADGE_SVG_HEIGHT,
  BADGE_SVG_PATH,
  BADGE_SVG_WIDTH,
  PUBLIC_BUNDLE_PATH,
  PUBLIC_EMBED_PATH,
  type PublicBadgeTheme,
  renderEmbedSnippets,
} from "./badge.js";
import { escapeHtml, escapeXml } from "./escape.js";
import { buildPageDescription, renderMarkdownToHtml } from "./markdown.js";

export const DEFAULT_DESK_TITLE = "Loredesk";
export const DEFAULT_PUBLIC_PAGES_INDEX_LIMIT = 1000;
export const MAX_SITEMAP_URLS = 50_000;
export const OG_IMAGE_PATH = "/p/og-image.png";
export const OG_IMAGE_WIDTH = 512;
export const OG_IMAGE_HEIGHT = 512;
export const LOREDESK_REPO_URL = "https://github.com/loredesk/loredesk";
export const PUBLIC_PAGE_CSP =
  "default-src 'none'; img-src 'self' http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface PublicPageEntry {
  id: string;
  title?: string;
  description?: string;
  type: string;
  updated_at: string;
}

export interface PublicPageSection {
  path: string;
  concepts: number;
}

export interface PublicPageIndex {
  pages: PublicPageEntry[];
  sections: PublicPageSection[];
  total: number;
  truncated: boolean;
}

export interface PublicPageBacklink {
  id: string;
  title?: string;
}

export interface PublicPageData {
  concept: Concept;
  backlinks: PublicPageBacklink[];
  publicPageIds: ReadonlySet<string>;
}

/**
 * Returns true when `id` is a valid knowledge concept id eligible for a public page.
 * Tasks (`tasks`, `tasks/*`) and projects (`projects`, `projects/*`) are excluded.
 */
export function isPublicPageConceptId(id: string): boolean {
  if (!isValidConceptId(id)) return false;
  if (id === "tasks" || id.startsWith("tasks/")) return false;
  if (id === "projects" || id.startsWith("projects/")) return false;
  return true;
}

const PAGE_CSS = [
  ":root{color-scheme:light dark;--bg:#fff;--fg:#18181b;--muted:#52525b;--border:#e4e4e7;--accent:#2563eb;--code-bg:#f4f4f5}",
  "@media(prefers-color-scheme:dark){:root{--bg:#09090b;--fg:#f4f4f5;--muted:#a1a1aa;--border:#27272a;--accent:#60a5fa;--code-bg:#18181b}}",
  "*{box-sizing:border-box}",
  "body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}",
  "main{max-width:74ch;margin:0 auto;padding:2rem 1.25rem 3rem}",
  "a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}",
  "nav.crumb{font-size:.875rem;color:var(--muted);margin-bottom:1.25rem}",
  "header h1{margin:.25rem 0 .5rem;font-size:2rem;line-height:1.2}",
  ".meta{font-size:.875rem;color:var(--muted);margin:0 0 1.5rem}",
  "article h1,article h2,article h3{line-height:1.3;margin-top:1.75rem}",
  "article pre{background:var(--code-bg);padding:1rem;border-radius:6px;overflow-x:auto}",
  "article code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}",
  "article :not(pre)>code{background:var(--code-bg);padding:.15em .35em;border-radius:4px}",
  "article blockquote{margin:1rem 0;padding:.25rem 1rem;border-left:3px solid var(--border);color:var(--muted)}",
  "article img{max-width:100%;height:auto;border-radius:4px}",
  "article hr{border:0;border-top:1px solid var(--border);margin:2rem 0}",
  "section.extra{margin-top:2.5rem;padding-top:1.25rem;border-top:1px solid var(--border)}",
  "section.extra h2{font-size:1.1rem;margin:0 0 .75rem}",
  "ul.list{list-style:none;padding:0;margin:0}ul.list li{padding:.35rem 0;border-bottom:1px solid var(--border)}",
  "ul.list li:last-child{border-bottom:0}",
  ".slug{font-size:.85rem;color:var(--muted);margin-left:.5rem}",
  ".desc{display:block;font-size:.9rem;color:var(--muted);margin-top:.15rem}",
  ".notice{padding:.75rem 1rem;border:1px solid var(--border);border-radius:6px;color:var(--muted);margin:1rem 0}",
  "details.share-box{margin-top:2rem;padding:.75rem 1rem;border:1px solid var(--border);border-radius:8px;font-size:.9rem}",
  "details.share-box summary{cursor:pointer;font-weight:600;color:var(--fg)}",
  "details.share-box .share-body{margin-top:.85rem}",
  "details.share-box h3{font-size:.85rem;margin:.85rem 0 .35rem;color:var(--muted);text-transform:uppercase;letter-spacing:.03em}",
  "details.share-box pre{margin:.25rem 0 .5rem;padding:.6rem .75rem;background:var(--code-bg);border-radius:6px;overflow-x:auto;font-size:.8rem}",
  "details.share-box code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}",
  "details.share-box .badge-preview{display:inline-flex;align-items:center;margin:.25rem 0 .5rem}",
  "footer{max-width:74ch;margin:0 auto;padding:1.25rem;border-top:1px solid var(--border);font-size:.85rem;color:var(--muted)}",
].join("");

function buildEmbedCss(theme?: PublicBadgeTheme): string {
  const palette =
    theme === "dark"
      ? ":root{color-scheme:dark;--bg:#09090b;--fg:#f4f4f5;--muted:#a1a1aa;--border:#27272a;--accent:#60a5fa;--code-bg:#18181b}"
      : theme === "light"
        ? ":root{color-scheme:light;--bg:#fff;--fg:#18181b;--muted:#52525b;--border:#e4e4e7;--accent:#2563eb;--code-bg:#f4f4f5}"
        : [
            ":root{color-scheme:light dark;--bg:#fff;--fg:#18181b;--muted:#52525b;--border:#e4e4e7;--accent:#2563eb;--code-bg:#f4f4f5}",
            "@media(prefers-color-scheme:dark){:root{--bg:#09090b;--fg:#f4f4f5;--muted:#a1a1aa;--border:#27272a;--accent:#60a5fa;--code-bg:#18181b}}",
          ].join("");
  return [
    palette,
    "*{box-sizing:border-box}",
    "body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}",
    ".embed-bar{display:flex;justify-content:space-between;align-items:center;gap:.75rem;padding:.65rem 1rem;border-bottom:1px solid var(--border);font-size:.85rem;color:var(--muted)}",
    ".embed-bar .embed-nav{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".embed-bar .embed-open{flex-shrink:0;font-weight:500}",
    "main{padding:1rem 1rem 1.5rem}",
    "a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}",
    "header h1{margin:0 0 .35rem;font-size:1.45rem;line-height:1.25}",
    ".meta{font-size:.8rem;color:var(--muted);margin:0 0 1rem}",
    "article h1,article h2,article h3{line-height:1.3;margin-top:1.25rem}",
    "article pre{background:var(--code-bg);padding:.75rem;border-radius:6px;overflow-x:auto}",
    "article code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}",
    "article :not(pre)>code{background:var(--code-bg);padding:.12em .3em;border-radius:4px}",
    "article blockquote{margin:.75rem 0;padding:.2rem .85rem;border-left:3px solid var(--border);color:var(--muted)}",
    "article img{max-width:100%;height:auto;border-radius:4px}",
    "article hr{border:0;border-top:1px solid var(--border);margin:1.5rem 0}",
    "section.extra{margin-top:1.5rem;padding-top:.85rem;border-top:1px solid var(--border)}",
    "section.extra h2{font-size:1rem;margin:0 0 .5rem}",
    "ul.list{list-style:none;padding:0;margin:0}ul.list li{padding:.3rem 0;border-bottom:1px solid var(--border)}",
    "ul.list li:last-child{border-bottom:0}",
    ".slug{font-size:.8rem;color:var(--muted);margin-left:.45rem}",
    ".desc{display:block;font-size:.85rem;color:var(--muted);margin-top:.1rem}",
    ".notice{padding:.6rem .85rem;border:1px solid var(--border);border-radius:6px;color:var(--muted);margin:.75rem 0}",
    "footer{padding:.65rem 1rem;border-top:1px solid var(--border);font-size:.8rem;color:var(--muted)}",
  ].join("");
}

function renderShareBox(options: {
  baseUrl: string;
  deskTitle: string;
  conceptId?: string;
  summaryLabel: string;
}): string {
  const snippets = renderEmbedSnippets({
    baseUrl: options.baseUrl,
    deskTitle: options.deskTitle,
    ...(options.conceptId !== undefined ? { conceptId: options.conceptId } : {}),
  });
  return [
    '<details class="share-box" id="share">',
    `<summary>${escapeHtml(options.summaryLabel)}</summary>`,
    '<div class="share-body">',
    "<h3>Badge</h3>",
    `<p class="badge-preview"><a href="${escapeHtml(LOREDESK_REPO_URL)}" rel="noopener noreferrer"><img src="${BADGE_SVG_PATH}" alt="Knowledge by Loredesk" width="${BADGE_SVG_WIDTH}" height="${BADGE_SVG_HEIGHT}"></a></p>`,
    "<h3>Markdown badge</h3>",
    `<pre><code>${escapeHtml(snippets.markdownBadge)}</code></pre>`,
    "<h3>HTML badge</h3>",
    `<pre><code>${escapeHtml(snippets.htmlBadge)}</code></pre>`,
    "<h3>Embed iframe</h3>",
    `<pre><code>${escapeHtml(snippets.iframeHtml)}</code></pre>`,
    "<h3>Clone this desk</h3>",
    `<p><a href="${PUBLIC_BUNDLE_PATH}" download="loredesk-public-bundle.tar.gz">Download public OKF bundle (.tar.gz)</a></p>`,
    `<pre><code>${escapeHtml(snippets.cloneCommand)}</code></pre>`,
    "</div>",
    "</details>",
  ].join("\n");
}

function formatEmbedThemeQuery(theme?: PublicBadgeTheme): string {
  return theme === "light" || theme === "dark" ? `?theme=${theme}` : "";
}

function renderEmbedFooter(): string {
  return `<footer><a href="${escapeHtml(LOREDESK_REPO_URL)}" target="_blank" rel="noopener noreferrer">Knowledge by Loredesk</a></footer>`;
}

function normalizeOrigin(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function formatUpdatedDate(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match?.[1] ?? iso;
}

function renderFooter(): string {
  return `<footer>Powered by <a href="${escapeHtml(LOREDESK_REPO_URL)}" rel="noopener noreferrer">Loredesk</a></footer>`;
}

function renderMetaHead(options: {
  pageTitle: string;
  ogTitle: string;
  ogType: "article" | "website";
  description: string;
  canonicalUrl: string;
  ogImageUrl: string;
  siteName: string;
}): string {
  const t = escapeHtml(options.pageTitle);
  const ogTitle = escapeHtml(options.ogTitle);
  const desc = escapeHtml(options.description);
  const url = escapeHtml(options.canonicalUrl);
  const img = escapeHtml(options.ogImageUrl);
  const site = escapeHtml(options.siteName);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${t}</title>`,
    `<meta name="description" content="${desc}">`,
    `<link rel="canonical" href="${url}">`,
    `<meta property="og:type" content="${options.ogType}">`,
    `<meta property="og:title" content="${ogTitle}">`,
    `<meta property="og:description" content="${desc}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${img}">`,
    `<meta property="og:image:width" content="${OG_IMAGE_WIDTH}">`,
    `<meta property="og:image:height" content="${OG_IMAGE_HEIGHT}">`,
    `<meta property="og:site_name" content="${site}">`,
    '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${ogTitle}">`,
    `<meta name="twitter:description" content="${desc}">`,
    `<meta name="twitter:image" content="${img}">`,
    `<style>${PAGE_CSS}</style>`,
    "</head>",
  ].join("\n");
}

/**
 * Renders the server-side HTML page for a single public knowledge concept (`/p/<id>`).
 * Contains no JavaScript and never exposes actor ids, drafts, or redacted metadata.
 */
export function renderConceptPageHtml(options: {
  data: PublicPageData;
  baseUrl: string;
  deskTitle?: string;
}): string {
  const { concept, backlinks, publicPageIds } = options.data;
  const deskTitle = options.deskTitle?.trim() || DEFAULT_DESK_TITLE;
  const conceptTitle = concept.title?.trim() || concept.id;
  const description = buildPageDescription(concept);
  const origin = normalizeOrigin(options.baseUrl);
  const canonicalUrl = `${origin}/p/${concept.id}`;
  const ogImageUrl = `${origin}${OG_IMAGE_PATH}`;

  const bodyHtml = renderMarkdownToHtml(concept.body, {
    fromId: concept.id,
    publicPageIds,
  });

  const head = renderMetaHead({
    pageTitle: `${conceptTitle} · ${deskTitle}`,
    ogTitle: conceptTitle,
    ogType: "article",
    description,
    canonicalUrl,
    ogImageUrl,
    siteName: deskTitle,
  });

  const updatedDate = formatUpdatedDate(concept.updated_at);
  const backlinksHtml =
    backlinks.length > 0
      ? [
          '<section class="extra" aria-label="Backlinks">',
          "<h2>Backlinks</h2>",
          '<ul class="list">',
          ...backlinks.map((bl) => {
            const label = escapeHtml(bl.title?.trim() || bl.id);
            const href = `/p/${escapeHtml(bl.id)}`;
            return `<li><a href="${href}">${label}</a></li>`;
          }),
          "</ul>",
          "</section>",
        ].join("\n")
      : "";

  return [
    head,
    "<body>",
    "<main>",
    `<nav class="crumb" aria-label="Breadcrumb"><a href="/p/">${escapeHtml(deskTitle)}</a> / ${escapeHtml(concept.id)}</nav>`,
    "<header>",
    `<h1>${escapeHtml(conceptTitle)}</h1>`,
    `<p class="meta">Updated <time datetime="${escapeHtml(concept.updated_at)}">${escapeHtml(updatedDate)}</time></p>`,
    "</header>",
    `<article>${bodyHtml}</article>`,
    backlinksHtml,
    renderShareBox({
      baseUrl: origin,
      deskTitle,
      conceptId: concept.id,
      summaryLabel: "Embed & clone",
    }),
    "</main>",
    renderFooter(),
    "</body>",
    "</html>",
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/**
 * Renders the public desk index page (`/p` and `/p/`).
 */
export function renderIndexPageHtml(options: {
  index: PublicPageIndex;
  baseUrl: string;
  deskTitle?: string;
  limit?: number;
}): string {
  const { index } = options;
  const deskTitle = options.deskTitle?.trim() || DEFAULT_DESK_TITLE;
  const limit = options.limit ?? DEFAULT_PUBLIC_PAGES_INDEX_LIMIT;
  const origin = normalizeOrigin(options.baseUrl);
  const canonicalUrl = `${origin}/p/`;
  const ogImageUrl = `${origin}${OG_IMAGE_PATH}`;
  const description =
    index.total > 0
      ? `Public knowledge base (${index.total} ${index.total === 1 ? "page" : "pages"}).`
      : `${deskTitle} public knowledge base.`;

  const head = renderMetaHead({
    pageTitle: deskTitle,
    ogTitle: deskTitle,
    ogType: "website",
    description,
    canonicalUrl,
    ogImageUrl,
    siteName: deskTitle,
  });

  const sectionsHtml =
    index.sections.length > 0
      ? [
          '<section class="extra" aria-label="Sections">',
          "<h2>Sections</h2>",
          '<ul class="list">',
          ...index.sections.map(
            (sec) =>
              `<li><strong>${escapeHtml(sec.path)}</strong><span class="slug">(${sec.concepts})</span></li>`,
          ),
          "</ul>",
          "</section>",
        ].join("\n")
      : "";

  const truncationHtml = index.truncated
    ? `<p class="notice">Showing the first ${escapeHtml(String(Math.min(index.pages.length, limit)))} of ${escapeHtml(String(index.total))} published pages.</p>`
    : "";

  const pagesHtml =
    index.pages.length > 0
      ? [
          '<section class="extra" aria-label="Pages">',
          "<h2>Pages</h2>",
          truncationHtml,
          '<ul class="list">',
          ...index.pages.map((page) => {
            const label = escapeHtml(page.title?.trim() || page.id);
            const href = `/p/${escapeHtml(page.id)}`;
            const slugSuffix =
              page.title && page.title.trim() !== "" && page.title.trim() !== page.id
                ? `<span class="slug">${escapeHtml(page.id)}</span>`
                : "";
            const descHtml =
              page.description && page.description.trim() !== ""
                ? `<span class="desc">${escapeHtml(page.description.trim())}</span>`
                : "";
            return `<li><a href="${href}">${label}</a>${slugSuffix}${descHtml}</li>`;
          }),
          "</ul>",
          "</section>",
        ]
          .filter((part) => part !== "")
          .join("\n")
      : '<p class="notice">No published pages yet.</p>';

  return [
    head,
    "<body>",
    "<main>",
    "<header>",
    `<h1>${escapeHtml(deskTitle)}</h1>`,
    `<p class="meta">${escapeHtml(description)}</p>`,
    "</header>",
    sectionsHtml,
    pagesHtml,
    renderShareBox({
      baseUrl: origin,
      deskTitle,
      summaryLabel: "Share, embed & clone",
    }),
    "</main>",
    renderFooter(),
    "</body>",
    "</html>",
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/**
 * Renders a small, fixed HTML 404 page without echoing the requested path,
 * so nonexistent, invalid, hidden, draft-only, task, and project ids return
 * byte-for-byte identical responses.
 */
export function renderNotFoundPageHtml(options: { deskTitle?: string } = {}): string {
  const deskTitle = options.deskTitle?.trim() || DEFAULT_DESK_TITLE;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Not found · ${escapeHtml(deskTitle)}</title>`,
    `<style>${PAGE_CSS}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<nav class="crumb" aria-label="Breadcrumb"><a href="/p/">${escapeHtml(deskTitle)}</a></nav>`,
    "<header><h1>Not found</h1></header>",
    '<p>The requested page does not exist. Return to the <a href="/p/">index</a>.</p>',
    "</main>",
    renderFooter(),
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Renders a compact, iframe-ready desk index view (`/p/embed`).
 * Contains zero JavaScript, supports optional `?theme=light|dark`, keeps internal links
 * inside `/p/embed/<id>`, and opens external links and full desk links in a new tab.
 */
export function renderEmbedIndexPageHtml(options: {
  index: PublicPageIndex;
  baseUrl: string;
  deskTitle?: string;
  limit?: number;
  theme?: PublicBadgeTheme;
}): string {
  const { index, theme } = options;
  const deskTitle = options.deskTitle?.trim() || DEFAULT_DESK_TITLE;
  const limit = options.limit ?? DEFAULT_PUBLIC_PAGES_INDEX_LIMIT;
  const themeQuery = formatEmbedThemeQuery(theme);
  const description =
    index.total > 0
      ? `Public knowledge base (${index.total} ${index.total === 1 ? "page" : "pages"}).`
      : `${deskTitle} public knowledge base.`;

  const truncationHtml = index.truncated
    ? `<p class="notice">Showing the first ${escapeHtml(String(Math.min(index.pages.length, limit)))} of ${escapeHtml(String(index.total))} published pages.</p>`
    : "";

  const pagesHtml =
    index.pages.length > 0
      ? [
          '<section aria-label="Pages">',
          truncationHtml,
          '<ul class="list">',
          ...index.pages.map((page) => {
            const label = escapeHtml(page.title?.trim() || page.id);
            const href = `${PUBLIC_EMBED_PATH}/${escapeHtml(page.id)}${themeQuery}`;
            const slugSuffix =
              page.title && page.title.trim() !== "" && page.title.trim() !== page.id
                ? `<span class="slug">${escapeHtml(page.id)}</span>`
                : "";
            const descHtml =
              page.description && page.description.trim() !== ""
                ? `<span class="desc">${escapeHtml(page.description.trim())}</span>`
                : "";
            return `<li><a href="${href}">${label}</a>${slugSuffix}${descHtml}</li>`;
          }),
          "</ul>",
          "</section>",
        ]
          .filter((part) => part !== "")
          .join("\n")
      : '<p class="notice">No published pages yet.</p>';

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(deskTitle)}</title>`,
    `<style>${buildEmbedCss(theme)}</style>`,
    "</head>",
    "<body>",
    `<div class="embed-bar"><span class="embed-nav"><strong>${escapeHtml(deskTitle)}</strong></span><a class="embed-open" href="/p/" target="_blank" rel="noopener noreferrer">Open full desk</a></div>`,
    "<main>",
    `<p class="meta">${escapeHtml(description)}</p>`,
    pagesHtml,
    "</main>",
    renderEmbedFooter(),
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Renders a compact, iframe-ready concept page view (`/p/embed/<id>`).
 */
export function renderEmbedConceptPageHtml(options: {
  data: PublicPageData;
  baseUrl: string;
  deskTitle?: string;
  theme?: PublicBadgeTheme;
}): string {
  const { concept, backlinks, publicPageIds } = options.data;
  const { theme } = options;
  const deskTitle = options.deskTitle?.trim() || DEFAULT_DESK_TITLE;
  const conceptTitle = concept.title?.trim() || concept.id;
  const themeQuery = formatEmbedThemeQuery(theme);
  const updatedDate = formatUpdatedDate(concept.updated_at);

  const bodyHtml = renderMarkdownToHtml(concept.body, {
    fromId: concept.id,
    publicPageIds,
    conceptHrefPrefix: `${PUBLIC_EMBED_PATH}/`,
    conceptHrefQuery: themeQuery,
    externalLinkTargetBlank: true,
  });

  const backlinksHtml =
    backlinks.length > 0
      ? [
          '<section class="extra" aria-label="Backlinks">',
          "<h2>Backlinks</h2>",
          '<ul class="list">',
          ...backlinks.map((bl) => {
            const label = escapeHtml(bl.title?.trim() || bl.id);
            const href = `${PUBLIC_EMBED_PATH}/${escapeHtml(bl.id)}${themeQuery}`;
            return `<li><a href="${href}">${label}</a></li>`;
          }),
          "</ul>",
          "</section>",
        ].join("\n")
      : "";

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(conceptTitle)} · ${escapeHtml(deskTitle)}</title>`,
    `<style>${buildEmbedCss(theme)}</style>`,
    "</head>",
    "<body>",
    `<div class="embed-bar"><nav class="embed-nav" aria-label="Breadcrumb"><a href="${PUBLIC_EMBED_PATH}${themeQuery}">${escapeHtml(deskTitle)}</a> / ${escapeHtml(concept.id)}</nav><a class="embed-open" href="/p/${escapeHtml(concept.id)}" target="_blank" rel="noopener noreferrer">Open full page</a></div>`,
    "<main>",
    "<header>",
    `<h1>${escapeHtml(conceptTitle)}</h1>`,
    `<p class="meta">Updated <time datetime="${escapeHtml(concept.updated_at)}">${escapeHtml(updatedDate)}</time></p>`,
    "</header>",
    `<article>${bodyHtml}</article>`,
    backlinksHtml,
    "</main>",
    renderEmbedFooter(),
    "</body>",
    "</html>",
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/**
 * Renders a fixed, compact HTML 404 page for `/p/embed/*` without echoing the requested path.
 */
export function renderEmbedNotFoundPageHtml(
  options: { deskTitle?: string; theme?: PublicBadgeTheme } = {},
): string {
  const deskTitle = options.deskTitle?.trim() || DEFAULT_DESK_TITLE;
  const themeQuery = formatEmbedThemeQuery(options.theme);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Not found · ${escapeHtml(deskTitle)}</title>`,
    `<style>${buildEmbedCss(options.theme)}</style>`,
    "</head>",
    "<body>",
    `<div class="embed-bar"><nav class="embed-nav" aria-label="Breadcrumb"><a href="${PUBLIC_EMBED_PATH}${themeQuery}">${escapeHtml(deskTitle)}</a></nav><a class="embed-open" href="/p/" target="_blank" rel="noopener noreferrer">Open full desk</a></div>`,
    "<main>",
    "<header><h1>Not found</h1></header>",
    `<p>The requested page does not exist. Return to the <a href="${PUBLIC_EMBED_PATH}${themeQuery}">index</a>.</p>`,
    "</main>",
    renderEmbedFooter(),
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Renders an XML sitemap (sitemaps.org 0.9) for `/p/` and each public concept page,
 * capped at 50,000 URLs total.
 */
export function renderSitemapXml(options: {
  pages: readonly Pick<PublicPageEntry, "id" | "updated_at">[];
  baseUrl: string;
}): string {
  const origin = normalizeOrigin(options.baseUrl);
  const maxConceptUrls = Math.max(0, MAX_SITEMAP_URLS - 1);
  const included = options.pages.slice(0, maxConceptUrls);

  let latestUpdatedAt: string | undefined;
  for (const page of included) {
    if (latestUpdatedAt === undefined || page.updated_at > latestUpdatedAt) {
      latestUpdatedAt = page.updated_at;
    }
  }

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    "  <url>",
    `    <loc>${escapeXml(`${origin}/p/`)}</loc>`,
  ];
  if (latestUpdatedAt !== undefined) {
    lines.push(`    <lastmod>${escapeXml(latestUpdatedAt)}</lastmod>`);
  }
  lines.push("  </url>");

  for (const page of included) {
    lines.push(
      "  <url>",
      `    <loc>${escapeXml(`${origin}/p/${page.id}`)}</loc>`,
      `    <lastmod>${escapeXml(page.updated_at)}</lastmod>`,
      "  </url>",
    );
  }
  lines.push("</urlset>", "");
  return lines.join("\n");
}

/**
 * Renders `/robots.txt` for a public-read desk.
 */
export function renderRobotsTxt(options: { baseUrl: string }): string {
  const origin = normalizeOrigin(options.baseUrl);
  return [
    "User-agent: *",
    "Allow: /p/",
    "Disallow: /api/",
    "Disallow: /mcp",
    `Sitemap: ${origin}/sitemap.xml`,
    "",
  ].join("\n");
}
