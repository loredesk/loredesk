import { createDesk, openPostgresStorage } from "@loredesk/core";
import type { AuthMode } from "../actor.js";
import { createApp } from "../app.js";
import type {
  CloudflareWorkerHandler,
  CreateCloudflareWorkerOptions,
  WorkerEnv,
  WorkerExecutionContext,
  WorkerStorageConfig,
} from "./types.js";

const DEFAULT_MAX_CONNECTIONS_PER_REQUEST = 1;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function isValidTenantId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function parseEnvAuthMode(raw: string | undefined): AuthMode | undefined | "invalid" {
  if (raw === undefined) return undefined;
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
      const resolvedTenantId = options.resolveTenantId
        ? await options.resolveTenantId(request, env)
        : env.LOREDESK_TENANT_ID;

      if (!isValidTenantId(resolvedTenantId)) {
        return jsonError(401, "UNAUTHORIZED", "Missing or invalid tenant context.");
      }

      const connectionString =
        env.HYPERDRIVE?.connectionString?.trim() || env.LOREDESK_DATABASE_URL?.trim();
      if (!connectionString) {
        return jsonError(
          500,
          "INTERNAL",
          "PostgreSQL connection string (HYPERDRIVE binding) is not configured.",
        );
      }

      let authMode: AuthMode;
      if (options.authMode !== undefined) {
        authMode = options.authMode;
      } else {
        const parsedAuthMode = parseEnvAuthMode(env.LOREDESK_AUTH_MODE);
        if (parsedAuthMode === "invalid") {
          return jsonError(
            500,
            "INTERNAL",
            "Invalid LOREDESK_AUTH_MODE: expected 'token' or 'public-read'.",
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
          return jsonError(
            500,
            "INTERNAL",
            "Invalid LOREDESK_PUBLIC_RATE_LIMIT: expected a non-negative integer.",
          );
        }
        publicRateLimit = parsedRateLimit;
      }

      let trustProxy: boolean;
      if (options.trustProxy !== undefined) {
        trustProxy = options.trustProxy;
      } else {
        const parsedTrustProxy = parseEnvBoolean(env.LOREDESK_TRUST_PROXY);
        if (parsedTrustProxy === "invalid") {
          return jsonError(
            500,
            "INTERNAL",
            "Invalid LOREDESK_TRUST_PROXY: expected 'true', 'false', '1', or '0'.",
          );
        }
        trustProxy = parsedTrustProxy ?? true;
      }

      const publicUrl = options.publicUrl ?? (env.LOREDESK_PUBLIC_URL?.trim() || undefined);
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
        const app = createApp({
          desk,
          authMode,
          trustProxy,
          uiDir: false,
          ...(options.defaultActor !== undefined ? { defaultActor: options.defaultActor } : {}),
          ...(publicUrl !== undefined ? { publicUrl } : {}),
          ...(publicRateLimit !== undefined ? { publicRateLimit } : {}),
          ...(options.version !== undefined ? { version: options.version } : {}),
        });
        return await app.fetch(request);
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
