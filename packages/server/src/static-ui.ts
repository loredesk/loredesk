import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

export interface SafeResolvePathImpl {
  readonly sep: string;
  resolve(...paths: string[]): string;
  relative(from: string, to: string): string;
  isAbsolute(path: string): boolean;
}

const DEFAULT_PATH_IMPL: SafeResolvePathImpl = {
  sep,
  resolve,
  relative,
  isAbsolute,
};

// Matches Windows drive prefixes (e.g. "C:", " d:foo") including leading whitespace.
const WINDOWS_DRIVE_PREFIX = /^\s*[a-zA-Z]:/;
// Matches Windows reserved DOS device names (CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9).
const WINDOWS_RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function isWindowsReservedDeviceName(segment: string): boolean {
  const trimmed = segment.trim();
  const baseName = (trimmed.split(/[.:]/)[0] ?? "").trim();
  return WINDOWS_RESERVED_DEVICE.test(baseName);
}

/**
 * Safely resolves an HTTP request pathname against a static UI root directory.
 * Rejects traversal, malformed encoding, NUL bytes, backslashes, UNC prefixes,
 * Windows drive letters, and Windows reserved device names across all platforms.
 */
export function safeResolve(
  root: string,
  pathname: string,
  pathImpl: SafeResolvePathImpl = DEFAULT_PATH_IMPL,
): string | undefined {
  if (
    pathname.length === 0 ||
    pathname.includes("\0") ||
    pathname.includes("\\") ||
    pathname.trimStart().startsWith("//")
  ) {
    return undefined;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }

  if (
    decoded.length === 0 ||
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.trimStart().startsWith("//")
  ) {
    return undefined;
  }

  const withoutLeadingSlash = decoded.startsWith("/") ? decoded.slice(1) : decoded;
  const trimmed = withoutLeadingSlash.replace(/\/+$/, "");
  if (trimmed.length === 0) return undefined;

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment.length === 0) return undefined;
    const trimmedSegment = segment.trim();
    if (
      trimmedSegment === "." ||
      trimmedSegment === ".." ||
      WINDOWS_DRIVE_PREFIX.test(segment) ||
      isWindowsReservedDeviceName(segment)
    ) {
      return undefined;
    }
  }

  const resolvedRoot = pathImpl.resolve(root);
  if (resolvedRoot.length === 0) return undefined;
  const pathSep = pathImpl.sep;
  const isWin32 = pathSep === "\\";
  const resolvedTarget = pathImpl.resolve(resolvedRoot, segments.join(pathSep));
  if (resolvedTarget.includes("\0")) return undefined;

  const rel = pathImpl.relative(resolvedRoot, resolvedTarget);
  if (
    rel === "" ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${pathSep}`) ||
    (isWin32 && rel.startsWith("../")) ||
    pathImpl.isAbsolute(rel)
  ) {
    return undefined;
  }

  const normalizeForCompare = (value: string): string =>
    isWin32 ? value.replaceAll("/", "\\").toLowerCase() : value;
  const normalizedRoot = normalizeForCompare(resolvedRoot);
  const normalizedTarget = normalizeForCompare(resolvedTarget);
  const rootPrefix = normalizedRoot.endsWith(pathSep)
    ? normalizedRoot
    : `${normalizedRoot}${pathSep}`;
  if (!normalizedTarget.startsWith(rootPrefix) || normalizedTarget.length <= rootPrefix.length) {
    return undefined;
  }

  return resolvedTarget;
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
