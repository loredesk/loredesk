import { type Desk, isSleeperConfiguredFromEnv, LoredeskError, mapError } from "@loredesk/core";
import { type Context, Hono, type Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type AuthMode,
  DEFAULT_LOCAL_ACTOR,
  type ResolveBearerToken,
  resolveHttpPrincipal,
} from "./actor.js";
import { handleMcpHttpRequest } from "./mcp/http.js";
import {
  applyCorsResponseHeaders,
  type CorsConfig,
  handleCorsPreflight,
  handleOAuthDiscoveryRequest,
  handleOAuthEndpointRequest,
  isHttpsRequest,
  type OAuthOptions,
  parseCorsOrigins,
  resolveOAuthAccessToken,
  resolveOAuthUrls,
} from "./oauth/index.js";
import { normalizePublicUrl, registerPublicPageRoutes } from "./pages/index.js";
import { createRateLimiter, DEFAULT_PUBLIC_RATE_LIMIT, getClientIp } from "./rate-limit.js";
import { registerRestRoutes } from "./rest/routes.js";
import type { SleepRunner } from "./rest/sleep-redact.js";
import { registerSecurityMiddleware } from "./security.js";
import { registerStaticUi } from "./static-ui.js";
import type { WebhookTestSender } from "./webhooks/index.js";

export interface CreateAppOptions {
  desk: Desk;
  /** @deprecated No longer exposed by `/api/v1/health` (which returns opaque `desk_id` instead). */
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
  /** Disable Web UI, public pages (`/p/*`), `/sitemap.xml`, and `/robots.txt`, returning JSON 404 with `Cache-Control: no-store`. */
  headless?: boolean;
  /** Enable MCP Streamable HTTP endpoint at `/mcp` (default `true`). */
  mcp?: boolean;
  /** Optional fallback Bearer token resolver (e.g. OAuth 2.1 access tokens) tried after CLI actor tokens. */
  resolveBearerToken?: ResolveBearerToken;
  /** Optional RFC 9728 protected resource metadata URL advertised in `WWW-Authenticate` on HTTP 401. */
  resourceMetadataUrl?: string;
  /**
   * Optional CORS origin policy for remote MCP / REST clients (`"*"`, `"none"`, `[]`, or
   * comma-separated / array of allowed http(s) origins). Defaults to `"*"` when `oauth` is enabled,
   * and disabled (no CORS middleware) otherwise.
   */
  corsOrigins?: string | readonly string[];
  /** Reject plain HTTP requests with HTTP 426 Upgrade Required (honors `X-Forwarded-Proto: https` when `trustProxy: true`). */
  requireHttps?: boolean;
  /** Optional single-tenant OAuth 2.1 authorization server and `.well-known` discovery for remote MCP. */
  oauth?: OAuthOptions;
  /** Optional local sleep runner callback (wired from CLI; keeps server free of LLM SDK deps). */
  sleepRunner?: SleepRunner;
  /** Optional webhook test delivery callback (wired from WebhookDispatcher.sendTest). */
  webhookTestSender?: WebhookTestSender;
  /** Optional environment map for sleeper configuration detection and secret redaction. */
  env?: Record<string, string | undefined>;
}

/**
 * Creates the Hono application hosting health, REST (`/api/v1/*`), MCP Streamable HTTP (`/mcp`), and the built Web UI.
 */
export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const defaultActor = options.defaultActor ?? DEFAULT_LOCAL_ACTOR;
  const authMode: AuthMode = options.authMode ?? "local";
  const publicRateLimit = options.publicRateLimit ?? DEFAULT_PUBLIC_RATE_LIMIT;
  const trustProxy = options.trustProxy ?? false;
  const publicUrl =
    options.publicUrl !== undefined ? normalizePublicUrl(options.publicUrl) : undefined;
  const requireHttps = options.requireHttps ?? false;
  const oauthEnabled = options.oauth !== undefined && options.oauth.enabled !== false;
  const headless = options.headless ?? false;
  const mcpEnabled = options.mcp ?? true;

  let corsConfig: CorsConfig | undefined;
  if (options.corsOrigins !== undefined || oauthEnabled) {
    const parsedCors = parseCorsOrigins(options.corsOrigins);
    if (parsedCors === "invalid") {
      throw new RangeError(
        "Invalid corsOrigins: expected '*', 'none', or http(s) origin URLs without paths.",
      );
    }
    corsConfig = parsedCors;
  }

  const resolveRequestOAuthUrls = (request: Request) =>
    resolveOAuthUrls(request, {
      ...(publicUrl !== undefined ? { publicUrl } : {}),
      trustProxy,
    });

  const resolveResourceMetadataUrl = (request: Request): string | undefined =>
    options.resourceMetadataUrl ??
    (oauthEnabled ? resolveRequestOAuthUrls(request).resourceMetadataUrl : undefined);

  const effectiveResolveBearerToken: ResolveBearerToken | undefined = oauthEnabled
    ? async (token, request) => {
        if (options.resolveBearerToken !== undefined) {
          const explicit = await options.resolveBearerToken(token, request);
          if (explicit !== undefined) {
            return explicit;
          }
        }
        const urls = resolveRequestOAuthUrls(request);
        return resolveOAuthAccessToken(
          options.desk.storage,
          options.desk,
          token,
          urls.resource,
          options.desk.clock,
        );
      }
    : options.resolveBearerToken;

  if (requireHttps || corsConfig !== undefined) {
    const activeCors = corsConfig;
    app.use("*", async (c, next) => {
      if (requireHttps && !isHttpsRequest(c.req.raw, { trustProxy })) {
        const httpsError = Response.json(
          {
            error: {
              code: "HTTPS_REQUIRED",
              message: "HTTPS is required for this endpoint.",
            },
          },
          { status: 426, headers: { Upgrade: "TLS/1.2" } },
        );
        return activeCors !== undefined
          ? applyCorsResponseHeaders(c.req.raw, httpsError, activeCors)
          : httpsError;
      }

      if (activeCors !== undefined && c.req.method === "OPTIONS") {
        return handleCorsPreflight(c.req.raw, activeCors);
      }

      await next();

      if (activeCors !== undefined) {
        c.res = applyCorsResponseHeaders(
          c.req.raw,
          c.res,
          activeCors,
          resolveResourceMetadataUrl(c.req.raw),
        );
      }
    });
  }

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
            ...(effectiveResolveBearerToken !== undefined
              ? { resolveBearerToken: effectiveResolveBearerToken }
              : {}),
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

    // API (excluding GET/HEAD /api/v1/health), MCP (when enabled), and public pages/sitemap/robots (when not headless) count toward the anonymous rate limit; static UI assets do not.
    app.use("/api/v1/*", rateLimitMiddleware);
    if (mcpEnabled) {
      app.use("/mcp", rateLimitMiddleware);
    }
    if (!headless) {
      app.use("/p/*", rateLimitMiddleware);
      app.use("/sitemap.xml", rateLimitMiddleware);
      app.use("/robots.txt", rateLimitMiddleware);
    }
  }

  if (oauthEnabled) {
    const handleDiscovery = (c: Context) => {
      const urls = resolveRequestOAuthUrls(c.req.raw);
      return (
        handleOAuthDiscoveryRequest(c.req.raw, urls, options.oauth) ??
        c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404)
      );
    };
    app.all("/.well-known/oauth-protected-resource", handleDiscovery);
    app.all("/.well-known/oauth-protected-resource/mcp", handleDiscovery);
    app.all("/.well-known/oauth-authorization-server", handleDiscovery);

    const handleOAuthEndpoint = (c: Context) =>
      handleOAuthEndpointRequest({
        request: c.req.raw,
        storage: options.desk.storage,
        desk: options.desk,
        urls: resolveRequestOAuthUrls(c.req.raw),
        ...(options.oauth !== undefined ? { options: options.oauth } : {}),
      });
    app.all("/oauth/register", handleOAuthEndpoint);
    app.all("/oauth/authorize", handleOAuthEndpoint);
    app.all("/oauth/token", handleOAuthEndpoint);
    app.all("/oauth/revoke", handleOAuthEndpoint);
  }

  app.get("/api/v1/health", async (c) => {
    const deskId = await options.desk.getDeskId();
    return c.json({
      ok: true,
      desk_id: deskId,
      auth: authMode,
    });
  });

  registerRestRoutes(app, {
    desk: options.desk,
    defaultActor,
    authMode,
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(effectiveResolveBearerToken !== undefined
      ? { resolveBearerToken: effectiveResolveBearerToken }
      : {}),
    ...(options.sleepRunner !== undefined ? { sleepRunner: options.sleepRunner } : {}),
    ...(options.webhookTestSender !== undefined
      ? { webhookTestSender: options.webhookTestSender }
      : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  if (mcpEnabled) {
    const mcpSleeperConfigured = (): boolean =>
      options.sleepRunner !== undefined
        ? options.sleepRunner.isConfigured()
        : isSleeperConfiguredFromEnv(
            options.env ?? (typeof process !== "undefined" ? process.env : {}),
          );
    app.all("/mcp", (c) => {
      const resourceMetadataUrl = resolveResourceMetadataUrl(c.req.raw);
      return handleMcpHttpRequest(c.req.raw, {
        desk: options.desk,
        defaultActor,
        authMode,
        sleeperConfigured: mcpSleeperConfigured(),
        ...(options.version !== undefined ? { version: options.version } : {}),
        ...(effectiveResolveBearerToken !== undefined
          ? { resolveBearerToken: effectiveResolveBearerToken }
          : {}),
        ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
      });
    });
  }

  if (headless) {
    app.notFound((c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });
  } else {
    if (authMode === "public-read") {
      registerPublicPageRoutes(app, {
        desk: options.desk,
        ...(publicUrl !== undefined ? { publicUrl } : {}),
      });
    }

    registerStaticUi(app, options.uiDir);

    if (!mcpEnabled) {
      app.notFound((c) => {
        if (c.req.path === "/mcp") {
          c.header("Cache-Control", "no-store");
          return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
        }
        return c.text("404 Not Found", 404);
      });
    }
  }

  return app;
}
