import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";

/**
 * Content-Security-Policy for the Web UI HTML (#003, defense in depth).
 * Scripts only from the same origin (blocks inline/javascript: execution), styles allow
 * inline `style` attributes used by Preact components, images allow the data: favicon and
 * blob: previews, downloads use blob: object URLs.
 */
export const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/**
 * Locates the built static UI directory, checking both the bundled CLI layout
 * (`dist/ui` next to `cli.js`) and the monorepo workspace layout (`packages/ui/dist`).
 */
export function resolveDefaultUiDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "ui"),
    resolve(here, "../ui/dist"),
    resolve(here, "../../ui/dist"),
    resolve(here, "../../../ui/dist"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return undefined;
}

function safeResolve(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const trimmed = decoded.replace(/^\/+/, "");
  const full = resolve(root, trimmed);
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel.includes(`${sep}..`) || rel === "..") {
    return undefined;
  }
  return full;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Serves the pre-built Preact web UI from `uiDir` with SPA fallback to `index.html`.
 * Never shadows `/api/*` or `/mcp`.
 */
export function registerStaticUi(
  app: Hono,
  uiDirOption?: string | false,
  options?: { setCookie?: string },
): void {
  if (uiDirOption === false) return;
  const resolved = uiDirOption !== undefined ? resolve(uiDirOption) : resolveDefaultUiDir();
  if (!resolved) return;
  const indexPath = join(resolved, "index.html");
  if (!isRegularFile(indexPath)) return;

  const servePath = async (pathname: string, headOnly: boolean): Promise<Response> => {
    const requested = pathname === "/" ? indexPath : safeResolve(resolved, pathname);
    if (requested && isRegularFile(requested)) {
      const ext = extname(requested).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const isImmutable = pathname.startsWith("/assets/");
      const cacheControl = isImmutable ? "public, max-age=31536000, immutable" : "no-cache";
      const body = headOnly ? null : await readFile(requested);
      const headers: Record<string, string> = {
        "content-type": contentType,
        "cache-control": cacheControl,
      };
      if (contentType === "text/html; charset=utf-8") {
        headers["content-security-policy"] = UI_CSP;
      }
      if (contentType === "text/html; charset=utf-8" && !headOnly && options?.setCookie) {
        headers["set-cookie"] = options.setCookie;
      }
      return new Response(body, {
        status: 200,
        headers,
      });
    }

    // Missing asset file (e.g. /assets/missing.js) returns 404 instead of index.html.
    const lastSegment = pathname.split("/").pop() ?? "";
    if (pathname.startsWith("/assets/") || /\.[a-z0-9]{1,8}$/i.test(lastSegment)) {
      return new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // SPA client-side routes (/concepts/..., /tasks, /projects/..., /graph) serve index.html.
    const html = headOnly ? null : await readFile(indexPath);
    const headers: Record<string, string> = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "content-security-policy": UI_CSP,
    };
    if (!headOnly && options?.setCookie) {
      headers["set-cookie"] = options.setCookie;
    }
    return new Response(html, {
      status: 200,
      headers,
    });
  };

  app.get("*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (pathname === "/mcp" || pathname.startsWith("/api/")) {
      return next();
    }
    return servePath(pathname, c.req.method === "HEAD");
  });

  app.on("HEAD", "*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (pathname === "/mcp" || pathname.startsWith("/api/")) {
      return next();
    }
    return servePath(pathname, true);
  });
}
