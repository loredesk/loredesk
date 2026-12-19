import { escapeHtml } from "./escape.js";

export type PublicBadgeTheme = "light" | "dark";

export const BADGE_SVG_PATH = "/p/badge.svg";
export const PUBLIC_EMBED_PATH = "/p/embed";
export const PUBLIC_BUNDLE_PATH = "/p/bundle.tar.gz";

export const PUBLIC_BADGE_CSP = "default-src 'none'; sandbox";
export const PUBLIC_EMBED_CSP =
  "default-src 'none'; img-src 'self' http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors *";

export const BADGE_SVG_WIDTH = 174;
export const BADGE_SVG_HEIGHT = 28;

export interface RenderBadgeSvgOptions {
  theme?: PublicBadgeTheme;
}

export interface EmbedSnippetsOptions {
  baseUrl: string;
  conceptId?: string;
  deskTitle?: string;
}

export interface EmbedSnippets {
  badgeUrl: string;
  targetUrl: string;
  embedUrl: string;
  bundleUrl: string;
  markdownBadge: string;
  htmlBadge: string;
  iframeHtml: string;
  cloneCommand: string;
}

function normalizeOrigin(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/**
 * Renders a self-contained "Knowledge by Loredesk" SVG badge with zero `<script>`
 * or `<style>` elements (pure SVG attributes), safe under `default-src 'none'; sandbox`.
 */
export function renderBadgeSvg(options: RenderBadgeSvgOptions = {}): string {
  const dark = options.theme === "dark";
  const bg = dark ? "#18181b" : "#ffffff";
  const border = dark ? "#3f3f46" : "#d4d4d8";
  const accent = dark ? "#60a5fa" : "#2563eb";
  const muted = dark ? "#a1a1aa" : "#52525b";
  const fg = dark ? "#f4f4f5" : "#18181b";
  const divider = dark ? "#27272a" : "#e4e4e7";

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BADGE_SVG_WIDTH}" height="${BADGE_SVG_HEIGHT}" viewBox="0 0 ${BADGE_SVG_WIDTH} ${BADGE_SVG_HEIGHT}" role="img" aria-label="Knowledge by Loredesk">`,
    "<title>Knowledge by Loredesk</title>",
    `<rect x="0.5" y="0.5" width="${BADGE_SVG_WIDTH - 1}" height="${BADGE_SVG_HEIGHT - 1}" rx="6" fill="${bg}" stroke="${border}"/>`,
    `<g fill="none" stroke="${accent}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">`,
    '<path d="M9.5 8.5h5.25a2.25 2.25 0 0 1 2.25 2.25v9.25a1.5 1.5 0 0 0-1.5-1.5H9.5z"/>',
    '<path d="M24.5 8.5h-5.25A2.25 2.25 0 0 0 17 10.75V20a1.5 1.5 0 0 1 1.5-1.5h6z"/>',
    "</g>",
    `<line x1="31" y1="6" x2="31" y2="22" stroke="${divider}" stroke-width="1"/>`,
    `<text x="38" y="17.5" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="11" fill="${muted}">Knowledge by</text>`,
    `<text x="114" y="17.5" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="11" font-weight="600" fill="${fg}">Loredesk</text>`,
    "</svg>",
  ].join("");
}

/**
 * Generates copy-pasteable badge, iframe embed, and CLI clone snippets for a public desk
 * or a specific public concept page.
 */
export function renderEmbedSnippets(options: EmbedSnippetsOptions): EmbedSnippets {
  const origin = normalizeOrigin(options.baseUrl);
  const conceptId = options.conceptId?.trim() || undefined;
  const deskTitle = options.deskTitle?.trim() || "Loredesk";

  const badgeUrl = `${origin}${BADGE_SVG_PATH}`;
  const targetUrl = conceptId !== undefined ? `${origin}/p/${conceptId}` : `${origin}/p/`;
  const embedUrl =
    conceptId !== undefined
      ? `${origin}${PUBLIC_EMBED_PATH}/${conceptId}`
      : `${origin}${PUBLIC_EMBED_PATH}`;
  const bundleUrl = `${origin}${PUBLIC_BUNDLE_PATH}`;
  const cloneCommand = `npx loredesk clone ${origin}`;

  const markdownBadge = `[![Knowledge by Loredesk](${badgeUrl})](${targetUrl})`;
  const htmlBadge = `<a href="${escapeHtml(targetUrl)}" rel="noopener noreferrer"><img src="${escapeHtml(badgeUrl)}" alt="Knowledge by Loredesk" width="${BADGE_SVG_WIDTH}" height="${BADGE_SVG_HEIGHT}"></a>`;
  const iframeHtml = `<iframe src="${escapeHtml(embedUrl)}" title="${escapeHtml(deskTitle)}" width="100%" height="520" loading="lazy" style="border:1px solid #e4e4e7;border-radius:8px;"></iframe>`;

  return {
    badgeUrl,
    targetUrl,
    embedUrl,
    bundleUrl,
    markdownBadge,
    htmlBadge,
    iframeHtml,
    cloneCommand,
  };
}
