import { type Desk, LoredeskError, mapError } from "@loredesk/core";
import { type Context, Hono, type Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type AuthMode,
  DEFAULT_LOCAL_ACTOR,
  resolveHttpPrincipal,
  tryResolveBearerActor,
} from "./actor.js";
import { handleMcpHttpRequest } from "./mcp/http.js";
import { normalizePublicUrl, registerPublicPageRoutes } from "./pages/index.js";
import { createRateLimiter, DEFAULT_PUBLIC_RATE_LIMIT, getClientIp } from "./rate-limit.js";
import { registerRestRoutes } from "./rest/routes.js";
import { registerSecurityMiddleware } from "./security.js";
import { registerStaticUi } from "./static-ui.js";

export interface CreateAppOptions {
  desk: Desk;
  /** Database path reported by `/api/v1/health` for single-writer discovery. */
  dbPath?: string;
  defaultActor?: string;
  /** Authentication mode for REST and `/mcp` (defaults to `"local"`). */
  authMode?: AuthMode;
  /** Anonymous requests-per-minute limit in `public-read` mode (default 600; `0` disables). */
  publicRateLimit?: number;
  /**
   * Public base URL (e.g. `https://docs.example.com`) used for canonical, Open Graph,
   * sitemap, and robots.txt absolute URLs in `public-read` mode.
   */
  publicUrl?: string;
  /**
   * Trust `CF-Connecting-IP` / `X-Forwarded-For` for anonymous rate-limit bucketing in
   * `public-read` mode (default `false`). Enable only behind a trusted reverse proxy/tunnel.
   */
  trustProxy?: boolean;
  /** Injectable epoch-ms clock for rate limiting (defaults to `desk.clock`). */
  rateLimitNow?: () => number;
  version?: string;
  /** Directory containing the built static web UI (`index.html`). Omit to auto-detect; `false` disables UI serving. */
  uiDir?: string | false;
}

/**
 * Creates the Hono application hosting health, REST (`/api/v1/*`), MCP Streamable HTTP (`/mcp`), and the built Web UI.
 */
export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const dbLabel = options.dbPath ?? ":memory:";
  const defaultActor = options.defaultActor ?? DEFAULT_LOCAL_ACTOR;
  const authMode: AuthMode = options.authMode ?? "local";
  const publicRateLimit = options.publicRateLimit ?? DEFAULT_PUBLIC_RATE_LIMIT;
  const trustProxy = options.trustProxy ?? false;
  const publicUrl =
    options.publicUrl !== undefined ? normalizePublicUrl(options.publicUrl) : undefined;

  registerSecurityMiddleware(app, authMode);

  if (authMode === "public-read" && publicRateLimit > 0) {
    const limiter = createRateLimiter({
      limit: publicRateLimit,
      now: options.rateLimitNow ?? (() => Date.parse(options.desk.clock.now())),
    });

    const rateLimitMiddleware = async (c: Context, next: Next) => {
      if ((c.req.method === "GET" || c.req.method === "HEAD") && c.req.path === "/api/v1/health") {
        // /api/v1/health is exempt from anonymous rate limiting so UI boots and health probes succeed.
        await next();
        return;
      }

      const authHeader = c.req.raw.headers.get("authorization");
      if (authHeader !== null && authHeader.trim() !== "") {
        try {
          const principal = await resolveHttpPrincipal(c.req.raw, options.desk, {
            authMode,
            defaultActor,
          });
          if (principal.kind === "actor") {
            // Requests with a valid Bearer token are never rate-limited.
            await next();
            return;
          }
        } catch (error) {
          const mapped = mapError(error);
          return c.json(mapped.body, mapped.status as ContentfulStatusCode);
        }
      }

      const decision = limiter.consume(getClientIp(c, { trustProxy }));
      if (!decision.allowed) {
        const retryAfter = decision.retryAfterSeconds ?? 1;
        c.header("Retry-After", String(retryAfter));
        const mapped = mapError(
          new LoredeskError(
            "RATE_LIMITED",
            `Rate limit exceeded for anonymous public reads. Retry after ${retryAfter}s or authenticate with 'Authorization: Bearer <token>'.`,
          ),
        );
        return c.json(mapped.body, mapped.status as ContentfulStatusCode);
      }
      await next();
    };

    // API (excluding GET/HEAD /api/v1/health), MCP, and public pages/sitemap/robots count toward the anonymous rate limit; static UI assets do not.
    app.use("/api/v1/*", rateLimitMiddleware);
    app.use("/mcp", rateLimitMiddleware);
    app.use("/p/*", rateLimitMiddleware);
    app.use("/sitemap.xml", rateLimitMiddleware);
    app.use("/robots.txt", rateLimitMiddleware);
  }

  app.get("/api/v1/health", async (c) => {
    if (authMode === "public-read") {
      const actor = await tryResolveBearerActor(c.req.raw, options.desk);
      if (actor === undefined) {
        return c.json({
          ok: true,
          auth: authMode,
        });
      }
    }
    return c.json({
      ok: true,
      db: dbLabel,
      auth: authMode,
    });
  });

  registerRestRoutes(app, { desk: options.desk, defaultActor, authMode });

  app.all("/mcp", (c) =>
    handleMcpHttpRequest(
      c.req.raw,
      options.version === undefined
        ? { desk: options.desk, defaultActor, authMode }
        : { desk: options.desk, defaultActor, authMode, version: options.version },
    ),
  );

  if (authMode === "public-read") {
    registerPublicPageRoutes(app, {
      desk: options.desk,
      ...(publicUrl !== undefined ? { publicUrl } : {}),
    });
  }

  registerStaticUi(app, options.uiDir);

  return app;
}
