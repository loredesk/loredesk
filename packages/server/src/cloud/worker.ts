import { createDesk, openPostgresStorage } from "@loredesk/core";
import type { AuthMode } from "../actor.js";
import { createApp } from "../app.js";
import {
  applyCloudResponseHeaders,
  type CorsConfig,
  handleCorsPreflight,
  parseCorsOrigins,
} from "./cors.js";
import {
  handleOAuthDiscoveryRequest,
  handleOAuthEndpointRequest,
  isOAuthEndpointPath,
  resolveOAuthAccessToken,
  resolveOAuthUrls,
} from "./oauth.js";
import { isHttpsRequest, normalizeCloudDomain, resolveCloudDeskRoute } from "./routing.js";
import type {
  CloudflareWorkerHandler,
  CreateCloudflareWorkerOptions,
  WorkerEnv,
  WorkerExecutionContext,
  WorkerStorageConfig,
} from "./types.js";

const DEFAULT_MAX_CONNECTIONS_PER_REQUEST = 1;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;

function jsonError(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(
    { error: { code, message } },
    extraHeaders ? { status, headers: extraHeaders } : { status },
  );
}

function isValidTenantId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function parseAuthMode(raw: unknown): AuthMode | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return "invalid";
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed === "token" || trimmed === "public-read") {
    return trimmed;
  }
  return "invalid";
}

function parseEnvRateLimit(raw: string | undefined): number | undefined | "invalid" {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return "invalid";
  return parsed;
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined | "invalid" {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return undefined;
  if (trimmed === "1" || trimmed === "true") return true;
  if (trimmed === "0" || trimmed === "false") return false;
  return "invalid";
}

/**
 * Creates a Cloudflare Worker `fetch` handler backed by PostgreSQL / Hyperdrive.
 *
 * Design invariants:
 * - Enforces HTTPS by default (rejects plain HTTP with 426 Upgrade Required before auth/DB).
 * - Handles CORS `OPTIONS` preflight before auth/DB and attaches CORS + `WWW-Authenticate` headers
 *   to all responses (including 401 and error responses) for remote MCP web/desktop/mobile clients.
 * - Supports per-desk subdomain (`https://<desk-slug>.<cloud-domain>/mcp`) and path-prefix
 *   (`/desks/<desk-slug>/mcp`) routing with strict DNS-safe slug validation and fail-closed defaults.
 * - Resolves and validates `tenantId` before opening any database connection (fail closed with 401).
 * - Never holds a cross-request connection pool (opens a short-lived per-request `Storage` and
 *   always closes `desk` in `finally` so Hyperdrive owns physical connection pooling).
 * - Never runs schema migrations inside the request handler (migrations run out-of-band in deploy/CI).
 * - Reuses `createDesk` and `createApp({ uiDir: false })` so REST `/api/v1/*` and MCP `/mcp`
 *   share 100% of business logic with Node.
 */
export function createCloudflareWorker(
  options: CreateCloudflareWorkerOptions = {},
): CloudflareWorkerHandler {
  const createStorage =
    options.storageFactory ?? ((config: WorkerStorageConfig) => openPostgresStorage(config));

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      _ctx?: WorkerExecutionContext,
    ): Promise<Response> {
      const parsedCors = parseCorsOrigins(
        options.corsOrigins !== undefined ? options.corsOrigins : env.LOREDESK_CORS_ORIGINS,
      );
      if (parsedCors === "invalid") {
        return jsonError(
          500,
          "INTERNAL",
          "Invalid LOREDESK_CORS_ORIGINS: expected '*', 'none', or comma-separated http(s) origins.",
        );
      }
      const corsConfig: CorsConfig = parsedCors;
      const finalizeBase = (res: Response): Response =>
        applyCloudResponseHeaders(request, res, corsConfig);

      let trustProxy: boolean;
      if (options.trustProxy !== undefined) {
        trustProxy = options.trustProxy;
      } else {
        const parsedTrustProxy = parseEnvBoolean(env.LOREDESK_TRUST_PROXY);
        if (parsedTrustProxy === "invalid") {
          return finalizeBase(
            jsonError(
              500,
              "INTERNAL",
              "Invalid LOREDESK_TRUST_PROXY: expected 'true', 'false', '1', or '0'.",
            ),
          );
        }
        trustProxy = parsedTrustProxy ?? true;
      }

      let requireHttps: boolean;
      if (options.requireHttps !== undefined) {
        requireHttps = options.requireHttps;
      } else {
        const parsedRequireHttps = parseEnvBoolean(env.LOREDESK_REQUIRE_HTTPS);
        if (parsedRequireHttps === "invalid") {
          return finalizeBase(
            jsonError(
              500,
              "INTERNAL",
              "Invalid LOREDESK_REQUIRE_HTTPS: expected 'true', 'false', '1', or '0'.",
            ),
          );
        }
        requireHttps = parsedRequireHttps ?? true;
      }

      if (requireHttps && !isHttpsRequest(request, { trustProxy })) {
        return finalizeBase(
          jsonError(426, "HTTPS_REQUIRED", "HTTPS is required for Loredesk Cloud endpoints.", {
            Upgrade: "TLS/1.2",
          }),
        );
      }

      if (request.method === "OPTIONS") {
        return handleCorsPreflight(request, corsConfig);
      }

      const rawCloudDomain =
        options.cloudDomain !== undefined ? options.cloudDomain : env.LOREDESK_CLOUD_DOMAIN;
      const cloudDomain = normalizeCloudDomain(rawCloudDomain);
      if (cloudDomain === "invalid") {
        return finalizeBase(
          jsonError(
            500,
            "INTERNAL",
            "Invalid LOREDESK_CLOUD_DOMAIN: expected a valid hostname such as 'cloud.loredesk.dev'.",
          ),
        );
      }

      const route = resolveCloudDeskRoute(
        request,
        cloudDomain !== undefined ? { cloudDomain } : {},
      );
      if (route.kind === "error") {
        return finalizeBase(jsonError(route.status, route.code, route.message));
      }

      const effectiveRequest = route.kind === "desk" ? route.rewrittenRequest : request;
      const publicUrl = options.publicUrl ?? (env.LOREDESK_PUBLIC_URL?.trim() || undefined);
      const oauthEnabled = options.oauth?.enabled ?? true;
      const oauthUrls = oauthEnabled ? resolveOAuthUrls(request, route, publicUrl) : undefined;
      const resourceMetadataUrl = oauthUrls?.resourceMetadataUrl;
      const finalize = (res: Response): Response =>
        applyCloudResponseHeaders(request, res, corsConfig, resourceMetadataUrl);

      // OAuth 2.1 RFC 9728 / RFC 8414 discovery endpoints run before tenant auth or DB access.
      if (oauthEnabled && oauthUrls !== undefined) {
        const discoveryResponse = handleOAuthDiscoveryRequest(
          effectiveRequest,
          oauthUrls,
          options.oauth,
        );
        if (discoveryResponse !== null) {
          return finalize(discoveryResponse);
        }
      }

      let resolvedTenantId: string | null | undefined;
      if (options.resolveTenantId) {
        resolvedTenantId = await options.resolveTenantId(
          effectiveRequest,
          env,
          route.kind === "desk" ? { deskSlug: route.deskSlug } : undefined,
        );
      } else if (route.kind === "desk") {
        resolvedTenantId = options.resolveDeskTenant
          ? await options.resolveDeskTenant(route.deskSlug, effectiveRequest, env)
          : route.deskSlug;
      } else {
        resolvedTenantId = env.LOREDESK_TENANT_ID;
      }

      if (!isValidTenantId(resolvedTenantId)) {
        return finalize(jsonError(401, "UNAUTHORIZED", "Missing or invalid tenant context."));
      }

      const connectionString =
        env.HYPERDRIVE?.connectionString?.trim() || env.LOREDESK_DATABASE_URL?.trim();
      if (!connectionString) {
        return finalize(
          jsonError(
            500,
            "INTERNAL",
            "PostgreSQL connection string (HYPERDRIVE binding) is not configured.",
          ),
        );
      }

      let authMode: AuthMode;
      if (options.authMode !== undefined) {
        const parsedOptionAuthMode = parseAuthMode(options.authMode);
        if (parsedOptionAuthMode === "invalid" || parsedOptionAuthMode === undefined) {
          return finalize(
            jsonError(500, "INTERNAL", "Invalid authMode: expected 'token' or 'public-read'."),
          );
        }
        authMode = parsedOptionAuthMode;
      } else {
        const parsedAuthMode = parseAuthMode(env.LOREDESK_AUTH_MODE);
        if (parsedAuthMode === "invalid") {
          return finalize(
            jsonError(
              500,
              "INTERNAL",
              "Invalid LOREDESK_AUTH_MODE: expected 'token' or 'public-read'.",
            ),
          );
        }
        authMode = parsedAuthMode ?? "token";
      }

      let publicRateLimit: number | undefined;
      if (options.publicRateLimit !== undefined) {
        publicRateLimit = options.publicRateLimit;
      } else {
        const parsedRateLimit = parseEnvRateLimit(env.LOREDESK_PUBLIC_RATE_LIMIT);
        if (parsedRateLimit === "invalid") {
          return finalize(
            jsonError(
              500,
              "INTERNAL",
              "Invalid LOREDESK_PUBLIC_RATE_LIMIT: expected a non-negative integer.",
            ),
          );
        }
        publicRateLimit = parsedRateLimit;
      }

      const schema = env.LOREDESK_POSTGRES_SCHEMA?.trim() || undefined;

      const storageConfig: WorkerStorageConfig = {
        connectionString,
        tenantId: resolvedTenantId,
        max: options.maxConnectionsPerRequest ?? DEFAULT_MAX_CONNECTIONS_PER_REQUEST,
        idleTimeoutMillis: 0,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
        ...(schema !== undefined ? { schema } : {}),
        ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
        ...(options.statementTimeoutMs !== undefined
          ? { statementTimeoutMs: options.statementTimeoutMs }
          : {}),
      };

      // Per-request storage handle: never cached across Worker requests, and never migrated here.
      const storage = createStorage(storageConfig);
      let desk: ReturnType<typeof createDesk> | undefined;
      let requestFailed = false;
      try {
        desk = createDesk({
          storage,
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        });
        const effectiveDesk = desk;

        if (
          oauthEnabled &&
          oauthUrls !== undefined &&
          isOAuthEndpointPath(new URL(effectiveRequest.url).pathname)
        ) {
          const oauthResponse = await handleOAuthEndpointRequest({
            request: effectiveRequest,
            originalRequest: request,
            env,
            storage,
            desk: effectiveDesk,
            tenantId: resolvedTenantId,
            ...(route.kind === "desk" ? { deskSlug: route.deskSlug } : {}),
            urls: oauthUrls,
            ...(options.oauth !== undefined ? { options: options.oauth } : {}),
          });
          return finalize(oauthResponse);
        }

        const app = createApp({
          desk: effectiveDesk,
          authMode,
          trustProxy,
          uiDir: false,
          ...(options.defaultActor !== undefined ? { defaultActor: options.defaultActor } : {}),
          ...(publicUrl !== undefined ? { publicUrl } : {}),
          ...(publicRateLimit !== undefined ? { publicRateLimit } : {}),
          ...(options.version !== undefined ? { version: options.version } : {}),
          ...(oauthEnabled && oauthUrls !== undefined
            ? {
                resourceMetadataUrl: oauthUrls.resourceMetadataUrl,
                resolveBearerToken: (token: string) =>
                  resolveOAuthAccessToken(
                    storage,
                    effectiveDesk,
                    token,
                    oauthUrls.resource,
                    effectiveDesk.clock,
                  ),
              }
            : {}),
        });
        return finalize(await app.fetch(effectiveRequest));
      } catch (error) {
        requestFailed = true;
        throw error;
      } finally {
        const closeTarget = desk ?? storage;
        if (requestFailed) {
          // Always close the per-request handle without masking the original request error.
          await closeTarget.close().catch(() => {});
        } else {
          await closeTarget.close();
        }
      }
    },
  };
}
