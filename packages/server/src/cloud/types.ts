import type { Clock, Storage } from "@loredesk/core";
import type { AuthMode } from "../actor.js";

/**
 * Minimal Cloudflare Hyperdrive binding contract.
 * Defined locally so `@loredesk/server` stays zero-dependency on `@cloudflare/workers-types`.
 */
export interface HyperdriveBinding {
  readonly connectionString: string;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
}

/** Minimal Cloudflare Worker `ExecutionContext` contract. */
export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/** Cloudflare Worker environment bindings and configuration vars for Loredesk Cloud. */
export interface WorkerEnv {
  HYPERDRIVE?: HyperdriveBinding;
  LOREDESK_DATABASE_URL?: string;
  LOREDESK_POSTGRES_SCHEMA?: string;
  LOREDESK_AUTH_MODE?: AuthMode;
  LOREDESK_PUBLIC_URL?: string;
  LOREDESK_PUBLIC_RATE_LIMIT?: string;
  LOREDESK_TRUST_PROXY?: string;
  LOREDESK_TENANT_ID?: string;
}

/**
 * Resolves the authenticated tenant identifier for an incoming Worker request.
 * Returning `null` or `undefined` (or an empty/whitespace/NUL-containing string) fails closed
 * with HTTP 401 before opening any PostgreSQL connection.
 */
export type TenantResolver = (
  request: Request,
  env: WorkerEnv,
) => string | null | undefined | Promise<string | null | undefined>;

/** Short-lived per-request PostgreSQL storage options passed to `storageFactory`. */
export interface WorkerStorageConfig {
  connectionString: string;
  tenantId: string;
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  schema?: string;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
}

export interface CreateCloudflareWorkerOptions {
  /**
   * Pluggable tenant resolver (e.g. OAuth/session/subdomain lookup in #67).
   * Defaults to reading `env.LOREDESK_TENANT_ID` (never trusting arbitrary HTTP headers).
   */
  resolveTenantId?: TenantResolver;
  /** Override HTTP auth mode (defaults to `env.LOREDESK_AUTH_MODE` or `"token"`). */
  authMode?: AuthMode;
  defaultActor?: string;
  publicUrl?: string;
  publicRateLimit?: number;
  /** Trust `CF-Connecting-IP` / `X-Forwarded-For` behind Cloudflare edge (default `true`). */
  trustProxy?: boolean;
  version?: string;
  clock?: Clock;
  /** Maximum pg client connections opened per Worker request (default `1`). */
  maxConnectionsPerRequest?: number;
  /** Connection timeout in milliseconds per Worker request (default `10_000`). */
  connectionTimeoutMillis?: number;
  /** Optional PostgreSQL `lock_timeout` in milliseconds. */
  lockTimeoutMs?: number;
  /** Optional PostgreSQL `statement_timeout` in milliseconds. */
  statementTimeoutMs?: number;
  /** Custom storage factory (defaults to `openPostgresStorage`). */
  storageFactory?: (config: WorkerStorageConfig) => Storage;
}

/** Cloudflare Workers Module Worker handler surface. */
export interface CloudflareWorkerHandler {
  fetch(request: Request, env: WorkerEnv, ctx?: WorkerExecutionContext): Promise<Response>;
}
