import { randomBytes } from "node:crypto";
import {
  type Desk,
  hasReadRestrictions,
  hasWriteRestrictions,
  isSleeperConfiguredFromEnv,
  LocalVaultStore,
  LoredeskError,
  mapError,
  parseActorId,
  SystemUpgradeInputSchema,
  type WebhookDnsLookup,
} from "@loredesk/core";
import { type Context, Hono, type Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type AuthMode,
  DEFAULT_LOCAL_ACTOR,
  DEFAULT_MCP_ACTOR,
  formatLocalBrowserSessionCookie,
  type ResolveBearerToken,
  resolveHttpPrincipal,
  resolvePrincipalAcl,
} from "./actor.js";
import { handleMcpHttpRequest } from "./mcp/http.js";
import { MCP_SERVER_VERSION } from "./mcp/server.js";
import {
  applyCorsResponseHeaders,
  type CorsConfig,
  handleCorsPreflight,
  handleOAuthDiscoveryRequest,
  handleOAuthEndpointRequest,
  isHttpsRequest,
  OAUTH_ENDPOINT_IP_RATE_LIMIT,
  OAUTH_REGISTER_IP_RATE_LIMIT,
  OAUTH_REGISTER_IP_RATE_WINDOW_MS,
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
import { detectInstallMethod, SystemUpdateService } from "./system-update.js";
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
   * sitemap, robots.txt, and clickable MCP task URLs.
   */
  publicUrl?: string;
  /** Optional explicit Web UI base URL override for clickable MCP task URLs (takes precedence over `publicUrl`). */
  uiBaseUrl?: string;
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
  /** Optional callback notifying GitSyncDispatcher of a publish-affecting REST mutation. */
  onGitSyncPublish?: () => void;
  /** Optional environment map for sleeper configuration detection and secret redaction. */
  env?: Record<string, string | undefined>;
  /**
   * Enable local encrypted vault endpoints (`/api/v1/vault/*`, `/api/v1/sleep/test`) and local
   * filesystem vault loading. Defaults to `false` (fail-closed for hosted / Cloud / Workers).
   */
  allowLocalVault?: boolean;
  /** Optional encrypted local credentials vault instance (ignored when `allowLocalVault` is false). */
  vault?: LocalVaultStore;
  /** Optional path to the encrypted local vault file (ignored when `allowLocalVault` is false). */
  vaultPath?: string;
  /** Optional injectable fetch implementation for /api/v1/sleep/test and vault credential test endpoints. */
  sleepTestFetch?: typeof globalThis.fetch;
  /** Optional injectable DNS lookup for SSRF checks on /api/v1/sleep/test and vault test endpoints. */
  sleepTestLookup?: WebhookDnsLookup;
  /** Optional override permitting private/CGNAT IPs in /api/v1/sleep/test (metadata/link-local always blocked). */
  sleepTestAllowPrivate?: boolean;
  /**
   * Enable local Web UI self-upgrade endpoints (`GET /api/system/update`, `POST /api/system/upgrade`).
   * Defaults to `false`. Never enabled in `public-read`, hosted/Cloud, or Worker environments.
   */
  allowSelfUpgrade?: boolean;
  /** Optional injected SystemUpdateService (created on demand when `allowSelfUpgrade: true`). */
  systemUpdate?: SystemUpdateService;
  /** Optional per-server secret for the `loredesk_local_session` cookie in `local` mode (random 32-byte hex by default). */
  browserSessionSecret?: string;
}

/**
 * Creates the Hono application hosting health, REST (`/api/v1/*`), MCP Streamable HTTP (`/mcp`), and the built Web UI.
 */
export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const defaultActor = options.defaultActor ?? DEFAULT_LOCAL_ACTOR;
  const authMode: AuthMode = options.authMode ?? "local";
  const browserSessionSecret =
    authMode === "local"
      ? (options.browserSessionSecret ?? randomBytes(32).toString("hex"))
      : undefined;
  const publicRateLimit = options.publicRateLimit ?? DEFAULT_PUBLIC_RATE_LIMIT;
  const trustProxy = options.trustProxy ?? false;
  const publicUrl =
    options.publicUrl !== undefined ? normalizePublicUrl(options.publicUrl) : undefined;
  const requireHttps = options.requireHttps ?? false;
  const oauthEnabled = options.oauth !== undefined && options.oauth.enabled !== false;
  const headless = options.headless ?? false;
  const mcpEnabled = options.mcp ?? true;
  const serverVersion = options.version ?? MCP_SERVER_VERSION;
  const allowLocalVault = options.allowLocalVault === true;
  const allowSelfUpgrade = options.allowSelfUpgrade === true && authMode !== "public-read";
  const systemUpdateService =
    options.systemUpdate ??
    (allowSelfUpgrade
      ? new SystemUpdateService({
          currentVersion: serverVersion,
          installMethod: detectInstallMethod(options.env !== undefined ? { env: options.env } : {}),
        })
      : undefined);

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
      if (
        (c.req.method === "GET" || c.req.method === "HEAD") &&
        (c.req.path === "/api/v1/health" || c.req.path === "/api/health")
      ) {
        // /api/v1/health and /api/health are exempt from anonymous rate limiting so UI boots and health probes succeed.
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

    // Per-IP limits for unauthenticated OAuth endpoints (#013). Registration is stricter because
    // every accepted call persists a new oauth_clients row.
    const oauthClockNow = options.rateLimitNow ?? (() => Date.parse(options.desk.clock.now()));
    const oauthRegisterLimiter = createRateLimiter({
      limit: OAUTH_REGISTER_IP_RATE_LIMIT,
      windowMs: OAUTH_REGISTER_IP_RATE_WINDOW_MS,
      now: oauthClockNow,
    });
    const oauthEndpointLimiter = createRateLimiter({
      limit: OAUTH_ENDPOINT_IP_RATE_LIMIT,
      windowMs: 60_000,
      now: oauthClockNow,
    });
    const handleOAuthEndpoint = (c: Context) => {
      const isRegister = new URL(c.req.url).pathname === "/oauth/register";
      const limiter =
        isRegister && c.req.method.toUpperCase() === "POST"
          ? oauthRegisterLimiter
          : oauthEndpointLimiter;
      const decision = limiter.consume(getClientIp(c, { trustProxy }));
      if (!decision.allowed) {
        const retryAfter = decision.retryAfterSeconds ?? 1;
        return Response.json(
          {
            error: "temporarily_unavailable",
            error_description: isRegister
              ? "Too many client registration requests from this address. Try again later."
              : "Too many OAuth requests from this address. Try again later.",
          },
          {
            status: 429,
            headers: {
              "Cache-Control": "no-store",
              Pragma: "no-cache",
              "Retry-After": String(retryAfter),
            },
          },
        );
      }
      return handleOAuthEndpointRequest({
        request: c.req.raw,
        storage: options.desk.storage,
        desk: options.desk,
        urls: resolveRequestOAuthUrls(c.req.raw),
        ...(options.oauth !== undefined ? { options: options.oauth } : {}),
      });
    };
    app.all("/oauth/register", handleOAuthEndpoint);
    app.all("/oauth/authorize", handleOAuthEndpoint);
    app.all("/oauth/token", handleOAuthEndpoint);
    app.all("/oauth/revoke", handleOAuthEndpoint);
  }

  const handleHealth = async (c: Context) => {
    const deskId = await options.desk.getDeskId();
    const counts =
      authMode === "local" && allowLocalVault ? await options.desk.getHealthCounts() : undefined;
    return c.json({
      ok: true,
      desk_id: deskId,
      auth: authMode,
      version: serverVersion,
      local_vault: allowLocalVault,
      ...(counts !== undefined ? { counts } : {}),
    });
  };
  app.get("/api/v1/health", handleHealth);
  app.get("/api/health", handleHealth);

  const authorizeSystemUpdate = async (c: Context, requireWriteScope: boolean) => {
    c.header("Cache-Control", "no-store");
    if (!allowSelfUpgrade || systemUpdateService === undefined) {
      throw new LoredeskError("FORBIDDEN", "Self-upgrade is disabled on this server instance.");
    }
    const principal = await resolveHttpPrincipal(c.req.raw, options.desk, {
      authMode,
      defaultActor,
      ...(effectiveResolveBearerToken !== undefined
        ? { resolveBearerToken: effectiveResolveBearerToken }
        : {}),
    });
    if (principal.kind === "anonymous") {
      throw new LoredeskError("FORBIDDEN", "Self-upgrade requires a local human administrator.");
    }
    if (parseActorId(principal.actor).kind !== "human") {
      throw new LoredeskError("FORBIDDEN", "Self-upgrade is restricted to human administrators.");
    }
    const acl =
      (await resolvePrincipalAcl(principal, options.desk)) ??
      (await options.desk.acl.viewFor(principal.actor));
    if (acl !== null && (hasReadRestrictions(acl) || hasWriteRestrictions(acl))) {
      throw new LoredeskError(
        "FORBIDDEN",
        "Self-upgrade is not permitted for actors with restricted ACL rules.",
      );
    }
    if (principal.scopes !== undefined) {
      if (requireWriteScope && !principal.scopes.includes("mcp:write")) {
        throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:write' scope");
      }
      if (
        !requireWriteScope &&
        !principal.scopes.includes("mcp:read") &&
        !principal.scopes.includes("mcp:write")
      ) {
        throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:read' scope");
      }
    }
    return systemUpdateService;
  };

  app.get("/api/system/update", async (c) => {
    try {
      const svc = await authorizeSystemUpdate(c, false);
      const rawRefresh = c.req.query("refresh") ?? c.req.query("check");
      const refresh = rawRefresh === "1" || rawRefresh === "true";
      const info = await svc.getUpdateInfo({ refresh });
      return c.json(info, 200);
    } catch (error) {
      c.header("Cache-Control", "no-store");
      const mapped = mapError(error);
      return c.json(mapped.body, mapped.status as ContentfulStatusCode);
    }
  });

  app.post("/api/system/upgrade", async (c) => {
    try {
      const svc = await authorizeSystemUpdate(c, true);
      let rawBody: unknown = {};
      const text = await c.req.raw.text();
      if (text.trim() !== "") {
        try {
          rawBody = JSON.parse(text);
        } catch {
          throw new LoredeskError("INVALID_INPUT", "Invalid JSON body");
        }
      }
      const parsed = SystemUpgradeInputSchema.parse(rawBody);
      const result = await svc.triggerUpgrade(
        parsed.target_version !== undefined ? { targetVersion: parsed.target_version } : {},
      );
      return c.json(result, 202);
    } catch (error) {
      c.header("Cache-Control", "no-store");
      const mapped = mapError(error);
      return c.json(mapped.body, mapped.status as ContentfulStatusCode);
    }
  });

  const routeEnv = options.env ?? (typeof process !== "undefined" ? process.env : {});
  const explicitVault: LocalVaultStore | undefined = allowLocalVault
    ? (options.vault ??
      (options.vaultPath !== undefined
        ? new LocalVaultStore({
            vaultPath: options.vaultPath,
            env: routeEnv,
            clock: options.desk.clock,
          })
        : routeEnv.LOREDESK_VAULT_PATH?.trim()
          ? new LocalVaultStore({ env: routeEnv, clock: options.desk.clock })
          : undefined))
    : undefined;

  registerRestRoutes(app, {
    desk: options.desk,
    defaultActor,
    authMode,
    allowLocalVault,
    ...(browserSessionSecret !== undefined ? { browserSessionSecret } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(effectiveResolveBearerToken !== undefined
      ? { resolveBearerToken: effectiveResolveBearerToken }
      : {}),
    ...(options.sleepRunner !== undefined ? { sleepRunner: options.sleepRunner } : {}),
    ...(options.webhookTestSender !== undefined
      ? { webhookTestSender: options.webhookTestSender }
      : {}),
    ...(options.onGitSyncPublish !== undefined
      ? { onGitSyncPublish: options.onGitSyncPublish }
      : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(explicitVault !== undefined ? { vault: explicitVault } : {}),
    ...(options.sleepTestFetch !== undefined ? { sleepTestFetch: options.sleepTestFetch } : {}),
    ...(options.sleepTestLookup !== undefined ? { sleepTestLookup: options.sleepTestLookup } : {}),
    ...(options.sleepTestAllowPrivate !== undefined
      ? { sleepTestAllowPrivate: options.sleepTestAllowPrivate }
      : {}),
  });

  if (mcpEnabled) {
    const mcpSleeperConfigured = async (): Promise<boolean> => {
      if (options.sleepRunner !== undefined) {
        if (await options.sleepRunner.isConfigured()) return true;
      } else if (isSleeperConfiguredFromEnv(routeEnv)) {
        return true;
      }
      if (explicitVault !== undefined) {
        try {
          return (await explicitVault.resolveSleepConfig(routeEnv)) !== null;
        } catch {
          return false;
        }
      }
      return false;
    };
    app.all("/mcp", async (c) => {
      const resourceMetadataUrl = resolveResourceMetadataUrl(c.req.raw);
      return handleMcpHttpRequest(c.req.raw, {
        desk: options.desk,
        defaultActor: DEFAULT_MCP_ACTOR,
        authMode,
        sleeperConfigured: await mcpSleeperConfigured(),
        trustProxy,
        ...(publicUrl !== undefined ? { publicUrl } : {}),
        ...(options.uiBaseUrl !== undefined ? { uiBaseUrl: options.uiBaseUrl } : {}),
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

    registerStaticUi(
      app,
      options.uiDir,
      browserSessionSecret !== undefined
        ? { setCookie: formatLocalBrowserSessionCookie(browserSessionSecret) }
        : undefined,
    );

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
