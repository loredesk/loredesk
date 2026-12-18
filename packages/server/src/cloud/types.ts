import type { Clock, Storage } from "@loredesk/core";
import type { AuthMode } from "../actor.js";
import type { BillingProvider } from "./billing.js";
import type { CloudDeskRuntimeResolution } from "./control-plane.js";
import type { CloudEntitlementKey } from "./plans.js";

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
  /** Optional Cloud base domain for subdomain routing (e.g. `cloud.loredesk.dev`). */
  LOREDESK_CLOUD_DOMAIN?: string;
  /**
   * Optional CORS origin policy (`"*"`, `"none"`, or comma-separated origins such as
   * `"https://claude.ai,https://chatgpt.com"`). Defaults to `"*"`.
   */
  LOREDESK_CORS_ORIGINS?: string;
  /** Enforce HTTPS on Cloud requests (`"true"` / `"false"`, defaults to `"true"`). */
  LOREDESK_REQUIRE_HTTPS?: string;
  /** Enable PostgreSQL control-plane desk & entitlement resolution (`"true"` / `"false"`). */
  LOREDESK_CLOUD_CONTROL_PLANE?: string;
}

/** Context passed to `TenantResolver` when per-desk routing resolved a desk slug. */
export interface TenantResolverContext {
  readonly deskSlug?: string;
}

/**
 * Resolves the authenticated tenant identifier for an incoming Worker request.
 * Returning `null` or `undefined` (or an empty/whitespace/NUL-containing string) fails closed
 * with HTTP 401 before opening any PostgreSQL connection.
 */
export type TenantResolver = (
  request: Request,
  env: WorkerEnv,
  context?: TenantResolverContext,
) => string | null | undefined | Promise<string | null | undefined>;

/**
 * Maps a validated `desk-slug` (from subdomain or `/desks/<slug>/...`) to a `tenantId`.
 * Ready for OAuth / control-plane desk lookup in #67; defaults to using `deskSlug` directly.
 */
export type DeskTenantResolver = (
  deskSlug: string,
  request: Request,
  env: WorkerEnv,
) => string | null | undefined | Promise<string | null | undefined>;

/** Identity returned by `CloudOAuthOptions.authenticateUser` during `/oauth/authorize`. */
export interface CloudOAuthIdentity {
  readonly actorId: string;
  readonly subject?: string;
}

/** Request context passed to `CloudOAuthOptions.authenticateUser`. */
export interface CloudOAuthAuthorizeContext {
  readonly request: Request;
  readonly env: WorkerEnv;
  readonly deskSlug?: string;
  readonly tenantId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly requestedScopes: readonly string[];
  readonly resource: string;
  readonly state?: string;
}

/** Request context passed to `CloudOAuthOptions.approveConsent`. */
export interface CloudOAuthConsentContext extends CloudOAuthAuthorizeContext {
  readonly identity: CloudOAuthIdentity;
}

/** Consent decision returned by `CloudOAuthOptions.approveConsent`. */
export type CloudOAuthConsentDecision =
  | { readonly approved: true; readonly scopes?: readonly string[] }
  | { readonly approved: false; readonly errorDescription?: string };

/** OAuth 2.1 configuration for hosted remote MCP on the Cloud Worker. */
export interface CloudOAuthOptions {
  /** Enable OAuth 2.1 discovery and protocol endpoints on the Cloud Worker (default `true`). */
  enabled?: boolean;
  /** Optional external authorization server issuer URLs to advertise in RFC 9728 metadata. */
  authorizationServers?: readonly string[];
  /** Access token lifetime in seconds (default `3600`). */
  accessTokenTtlSeconds?: number;
  /** Refresh token lifetime in seconds (default `2592000` = 30 days). */
  refreshTokenTtlSeconds?: number;
  /** Authorization code lifetime in seconds (default `300` = 5 minutes). */
  codeTtlSeconds?: number;
  /**
   * Authenticates the interactive user during `/oauth/authorize` and maps them to a Loredesk actor.
   * Fail-closed: if omitted or returning `null`/`undefined`, `/oauth/authorize` returns HTTP 401.
   */
  authenticateUser?: (
    ctx: CloudOAuthAuthorizeContext,
  ) => CloudOAuthIdentity | null | undefined | Promise<CloudOAuthIdentity | null | undefined>;
  /**
   * Optional consent check invoked after `authenticateUser` succeeds and the actor is verified.
   * Returning `{ approved: false }` denies authorization (`error=access_denied`).
   */
  approveConsent?: (
    ctx: CloudOAuthConsentContext,
  ) => CloudOAuthConsentDecision | Promise<CloudOAuthConsentDecision>;
}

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

/** Short-lived per-request PostgreSQL storage options for control-plane queries (`tenantId: null`). */
export interface WorkerControlPlaneStorageConfig {
  connectionString: string;
  tenantId: null;
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  schema?: string;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
}

/** Resolves full control-plane runtime metadata (tenantId, desk status, and entitlements) for a desk slug. */
export type DeskRuntimeResolver = (
  deskSlug: string,
  request: Request,
  env: WorkerEnv,
) => Promise<CloudDeskRuntimeResolution | null> | CloudDeskRuntimeResolution | null;

export interface CreateCloudflareWorkerOptions {
  /**
   * Pluggable tenant resolver (e.g. OAuth/session/subdomain lookup in #67).
   * When omitted, uses resolved `deskSlug` (via `resolveDeskTenant` or directly) or
   * `env.LOREDESK_TENANT_ID` in single-tenant mode. Never trusts arbitrary HTTP headers.
   */
  resolveTenantId?: TenantResolver;
  /**
   * Optional mapper from validated `desk-slug` (from subdomain or `/desks/<slug>/...`) to `tenantId`.
   * Used when `resolveTenantId` is not supplied.
   */
  resolveDeskTenant?: DeskTenantResolver;
  /**
   * Optional Cloud base domain enabling subdomain routing (`https://<desk-slug>.<cloudDomain>/mcp`).
   * Overrides `env.LOREDESK_CLOUD_DOMAIN`.
   */
  cloudDomain?: string;
  /**
   * Enforce HTTPS on incoming Cloud requests (defaults to `env.LOREDESK_REQUIRE_HTTPS` or `true`).
   * Set to `false` ONLY for local testing.
   */
  requireHttps?: boolean;
  /**
   * CORS origin policy: `"*"`, `[]` (disabled), or an allowlist of origins
   * (e.g. `["https://claude.ai", "https://chatgpt.com"]`). Overrides `env.LOREDESK_CORS_ORIGINS`.
   */
  corsOrigins?: string | readonly string[];
  /** Override HTTP auth mode (defaults to `env.LOREDESK_AUTH_MODE` or `"token"`). */
  authMode?: AuthMode;
  defaultActor?: string;
  publicUrl?: string;
  publicRateLimit?: number;
  /** Trust `CF-Connecting-IP` / `X-Forwarded-For` / `X-Forwarded-Proto` behind Cloudflare edge (default `true`). */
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
  /** Optional OAuth 2.1 configuration for remote MCP (enabled by default on Cloud Worker). */
  oauth?: CloudOAuthOptions;
  /** Optional control-plane desk runtime resolver (returns tenantId, deskStatus, and entitlements). */
  resolveDeskRuntime?: DeskRuntimeResolver;
  /** Enable built-in PostgreSQL control-plane desk lookup (`020_cloud_plans.sql`). */
  useControlPlane?: boolean;
  /** Custom control-plane storage factory (defaults to `openPostgresStorage`). */
  controlPlaneStorageFactory?: (config: WorkerControlPlaneStorageConfig) => Storage;
  /** Optional billing provider enabling signed webhook ingestion on the Cloud Worker. */
  billingProvider?: BillingProvider;
  /** Path for incoming billing webhooks when `billingProvider` is configured (default `"/_cloud/billing/webhook"`). */
  billingWebhookPath?: string;
  /** Optional server-side entitlement gate checked on control-plane-resolved desk requests. */
  requiredEntitlement?: CloudEntitlementKey | ((request: Request) => CloudEntitlementKey | null);
  /** Custom storage factory (defaults to `openPostgresStorage`). */
  storageFactory?: (config: WorkerStorageConfig) => Storage;
}

/** Cloudflare Workers Module Worker handler surface. */
export interface CloudflareWorkerHandler {
  fetch(request: Request, env: WorkerEnv, ctx?: WorkerExecutionContext): Promise<Response>;
}
