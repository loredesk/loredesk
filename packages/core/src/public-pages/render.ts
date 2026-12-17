import type { Concept } from "../concepts/types.js";
import { isValidConceptId } from "../ids.js";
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
  "footer{max-width:74ch;margin:0 auto;padding:1.25rem;border-top:1px solid var(--border);font-size:.85rem;color:var(--muted)}",
].join("");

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
