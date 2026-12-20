import type { Context, Hono, Next } from "hono";
import { type AuthMode, isLoopbackHost } from "./actor.js";

/** Reverse-proxy / tunnel forwarding headers rejected in local (tokenless) mode. */
export const PROXY_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-scheme",
  "x-forwarded-ssl",
  "x-forwarded-server",
  "x-forwarded-prefix",
  "x-original-forwarded-for",
  "x-original-host",
  "x-original-url",
  "x-real-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "true-client-ip",
  "fastly-client-ip",
  "fly-client-ip",
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "cf-ipcountry",
  "cdn-loop",
  "x-azure-clientip",
  "x-azure-socketip",
  "x-appengine-user-ip",
  "proxy-connection",
] as const;

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const JSON_SUFFIX_RE = /^[a-z0-9!#$&^_.-]+\/[a-z0-9!#$&^_.-]+\+json$/;
const WEBHOOK_REPLY_PATH_RE = /^\/api\/v1\/webhooks\/[^/]+\/reply$/;
const IMPORT_MEDIA_TYPES = new Set([
  "application/gzip",
  "application/x-gzip",
  "application/octet-stream",
]);

function forbiddenResponse(c: Context, message: string): Response {
  return c.json(
    {
      error: {
        code: "FORBIDDEN",
        message,
      },
    },
    403,
  );
}

/**
 * Extracts and validates the hostname from an HTTP `Host` header value.
 * Returns `null` for empty, malformed, or multi-value headers.
 */
export function parseHostHeaderHostname(rawHost: string): string | null {
  const trimmed = rawHost.trim();
  if (trimmed === "" || /[\s@/?#\\,]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/") {
      return null;
    }
    return parsed.hostname;
  } catch {
    return null;
  }
}

/**
 * Returns true only when `rawOrigin` is a well-formed `http://` or `https://`
 * origin whose hostname is a loopback address (`localhost`, `127.0.0.0/8`, `[::1]`).
 * `Origin: null` and malformed origins return false.
 */
export function isLoopbackOrigin(rawOrigin: string): boolean {
  const trimmed = rawOrigin.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  return isLoopbackHost(parsed.hostname);
}

/** Returns true for `application/json` and `+json` structured media types. */
export function isJsonContentType(rawContentType: string | null): boolean {
  if (rawContentType === null) return false;
  const mediaType = rawContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || JSON_SUFFIX_RE.test(mediaType);
}

/** Returns true for binary archive media types accepted by `POST /api/v1/import`. */
export function isImportContentType(rawContentType: string | null): boolean {
  if (rawContentType === null) return false;
  const mediaType = rawContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return IMPORT_MEDIA_TYPES.has(mediaType);
}

async function requestCarriesBody(request: Request): Promise<boolean> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed) > 0;
    }
    return true;
  }
  const transferEncoding = request.headers.get("transfer-encoding");
  if (transferEncoding !== null && transferEncoding.trim() !== "") {
    return true;
  }
  if (request.body === null) {
    return false;
  }
  const bytes = await request.clone().arrayBuffer();
  return bytes.byteLength > 0;
}

/**
 * Registers HTTP hardening middleware:
 * - In `local` mode (all routes): rejects missing, empty, or non-loopback `Host` headers
 *   (DNS rebinding) and reverse-proxy / tunnel forwarding headers.
 * - In `local` mode (`/api/v1/*`, `/mcp`): rejects cross-origin / cross-site unsafe
 *   methods (CSRF via `Origin` and `Sec-Fetch-Site`).
 * - In all modes (`/api/v1/*`): requires JSON `Content-Type` (`application/json` or
 *   `+json`) on unsafe methods carrying a body (HTTP 415).
 *   `token` and `public-read` modes skip local-mode Host/proxy/CSRF checks so desks
 *   work behind reverse proxies and custom domains.
 */
export function registerSecurityMiddleware(app: Hono, authMode: AuthMode): void {
  if (authMode === "local") {
    app.use("*", async (c, next) => {
      // 1. Host header check (DNS rebinding protection).
      const rawHost = c.req.raw.headers.get("host");
      const hostname = rawHost !== null ? parseHostHeaderHostname(rawHost) : null;
      if (hostname === null || !isLoopbackHost(hostname)) {
        return forbiddenResponse(
          c,
          "Rejected missing or non-loopback Host header in local mode. Local mode only accepts loopback Host headers (localhost, 127.0.0.0/8, [::1]).",
        );
      }

      // 2. Reverse proxy / tunnel header check.
      for (const header of PROXY_HEADERS) {
        if (c.req.raw.headers.has(header)) {
          return forbiddenResponse(
            c,
            `Proxy header '${header}' is not allowed in local mode. Restart Loredesk with --require-token (or LOREDESK_REQUIRE_TOKEN=1) and connect agents with 'loredesk connect <actor> --url <public url>'.`,
          );
        }
      }

      await next();
    });

    // 3. CSRF guard for unsafe methods on REST and MCP endpoints.
    const csrfGuard = async (c: Context, next: Next) => {
      if (UNSAFE_METHODS.has(c.req.method.toUpperCase())) {
        const origin = c.req.raw.headers.get("origin");
        if (origin !== null && !isLoopbackOrigin(origin)) {
          return forbiddenResponse(c, "Cross-origin unsafe request rejected in local mode.");
        }
        const secFetchSite = c.req.raw.headers.get("sec-fetch-site");
        if (secFetchSite !== null && secFetchSite.trim().toLowerCase() === "cross-site") {
          return forbiddenResponse(c, "Cross-site unsafe request rejected in local mode.");
        }
      }
      await next();
    };
    app.use("/api/v1/*", csrfGuard);
    app.use("/api/system/*", csrfGuard);
    app.use("/mcp", csrfGuard);
  }

  // 4. Require JSON Content-Type on REST writes carrying a body (runs after CSRF guard so
  //    foreign Origin + text/plain returns 403 rather than 415).
  //    POST /api/v1/import accepts binary tar.gz media types and MUST NEVER call
  //    requestCarriesBody / request.clone().arrayBuffer() so >10 MiB chunked uploads are
  //    never buffered unbounded in middleware.
  const jsonContentTypeGuard = async (c: Context, next: Next) => {
    const method = c.req.method.toUpperCase();
    if (method === "POST" && c.req.path === "/api/v1/import") {
      const contentType = c.req.raw.headers.get("content-type");
      if (!isImportContentType(contentType)) {
        c.header("Cache-Control", "no-store");
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message:
                "Unsupported Media Type: POST /api/v1/import requires Content-Type: application/gzip, application/x-gzip, or application/octet-stream",
            },
          },
          415,
        );
      }
      await next();
      return;
    }
    if (method === "POST" && WEBHOOK_REPLY_PATH_RE.test(c.req.path)) {
      // POST /api/v1/webhooks/:id/reply enforces its own 64 KiB streaming cap, verifies
      // cryptographic signatures first (401 before parsing), and supports both JSON and
      // application/x-www-form-urlencoded (Slack slash commands).
      await next();
      return;
    }
    if (UNSAFE_METHODS.has(method)) {
      const contentType = c.req.raw.headers.get("content-type");
      if (!isJsonContentType(contentType)) {
        const hasExplicitContentType = contentType !== null && contentType.trim() !== "";
        if (hasExplicitContentType || (await requestCarriesBody(c.req.raw))) {
          return c.json(
            {
              error: {
                code: "INVALID_INPUT",
                message:
                  "Unsupported Media Type: REST write requests with a body must use Content-Type: application/json",
              },
            },
            415,
          );
        }
      }
    }
    await next();
  };
  app.use("/api/v1/*", jsonContentTypeGuard);
  app.use("/api/system/*", jsonContentTypeGuard);
}
