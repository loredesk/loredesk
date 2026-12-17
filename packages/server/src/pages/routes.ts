import {
  DEFAULT_PUBLIC_PAGES_INDEX_LIMIT,
  type Desk,
  isValidConceptId,
  MAX_SITEMAP_URLS,
  OG_IMAGE_PATH,
  PUBLIC_PAGE_CSP,
  renderConceptPageHtml,
  renderIndexPageHtml,
  renderNotFoundPageHtml,
  renderRobotsTxt,
  renderSitemapXml,
} from "@loredesk/core";
import type { Context, Hono } from "hono";
import { OG_IMAGE_BYTES } from "./og-image.js";

export interface RegisterPublicPageOptions {
  desk: Desk;
  /** Optional validated public base URL (without trailing slash) for canonical/OG/sitemap/robots URLs. */
  publicUrl?: string;
}

const OG_IMAGE_CACHE_CONTROL = "public, max-age=86400";
const PUBLIC_PAGE_CACHE_CONTROL = "public, max-age=60";
const NOT_FOUND_HTML = renderNotFoundPageHtml();

/**
 * Validates and normalizes `--public-url` / `LOREDESK_PUBLIC_URL`:
 * must be an `http:` or `https:` URL without credentials, query, or fragment;
 * strips any trailing slashes.
 */
export function normalizePublicUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("Invalid --public-url: URL must not be empty");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(
      `Invalid --public-url '${raw}': URL must not include a query string or fragment`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --public-url '${raw}': expected an http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid --public-url '${raw}': protocol must be http: or https:`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Invalid --public-url '${raw}': URL must not include credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      `Invalid --public-url '${raw}': URL must not include a query string or fragment`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

function resolveBaseUrl(c: Context, configuredPublicUrl: string | undefined): string {
  if (configuredPublicUrl !== undefined) {
    return configuredPublicUrl;
  }
  return new URL(c.req.url).origin;
}

function htmlResponse(html: string, status: 200 | 404): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": PUBLIC_PAGE_CSP,
      "referrer-policy": "no-referrer",
      "cache-control": status === 200 ? PUBLIC_PAGE_CACHE_CONTROL : "no-cache",
    },
  });
}

function decodeConceptTail(url: string): string | undefined {
  const pathname = new URL(url).pathname;
  if (!pathname.startsWith("/p/")) return undefined;
  const rawTail = pathname.slice("/p/".length);
  if (rawTail === "") return undefined;
  try {
    return decodeURIComponent(rawTail);
  } catch {
    return undefined;
  }
}

/**
 * Registers server-rendered public knowledge pages (`/p`, `/p/`, `/p/<id>`,
 * `/p/og-image.png`, `/sitemap.xml`, `/robots.txt`).
 *
 * Caller MUST invoke this ONLY in `public-read` auth mode and BEFORE the static UI
 * catch-all. All data is fetched exclusively through `desk.publicRead` (always the
 * anonymous view, even if a request carries a Bearer token).
 */
export function registerPublicPageRoutes(app: Hono, options: RegisterPublicPageOptions): void {
  const { desk } = options;
  const configuredPublicUrl =
    options.publicUrl !== undefined ? normalizePublicUrl(options.publicUrl) : undefined;

  const serveIndex = async (c: Context): Promise<Response> => {
    const index = await desk.publicRead.listPublicPages({
      limit: DEFAULT_PUBLIC_PAGES_INDEX_LIMIT,
    });
    const html = renderIndexPageHtml({
      index,
      baseUrl: resolveBaseUrl(c, configuredPublicUrl),
      limit: DEFAULT_PUBLIC_PAGES_INDEX_LIMIT,
    });
    return htmlResponse(html, 200);
  };

  app.get("/p", serveIndex);
  app.get("/p/", serveIndex);

  app.get(OG_IMAGE_PATH, () => {
    return new Response(new Uint8Array(OG_IMAGE_BYTES), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(OG_IMAGE_BYTES.byteLength),
        "x-content-type-options": "nosniff",
        "cache-control": OG_IMAGE_CACHE_CONTROL,
      },
    });
  });

  app.get("/p/*", async (c) => {
    const id = decodeConceptTail(c.req.url);
    if (id === undefined || !isValidConceptId(id)) {
      return htmlResponse(NOT_FOUND_HTML, 404);
    }
    const data = await desk.publicRead.readPublicPage(id);
    if (data === undefined) {
      return htmlResponse(NOT_FOUND_HTML, 404);
    }
    const html = renderConceptPageHtml({
      data,
      baseUrl: resolveBaseUrl(c, configuredPublicUrl),
    });
    return htmlResponse(html, 200);
  });

  app.get("/sitemap.xml", async (c) => {
    const index = await desk.publicRead.listPublicPages({
      limit: MAX_SITEMAP_URLS - 1,
    });
    const xml = renderSitemapXml({
      pages: index.pages,
      baseUrl: resolveBaseUrl(c, configuredPublicUrl),
    });
    return new Response(xml, {
      status: 200,
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": PUBLIC_PAGE_CACHE_CONTROL,
      },
    });
  });

  app.get("/robots.txt", (c) => {
    const text = renderRobotsTxt({
      baseUrl: resolveBaseUrl(c, configuredPublicUrl),
    });
    return new Response(text, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": PUBLIC_PAGE_CACHE_CONTROL,
      },
    });
  });
}
