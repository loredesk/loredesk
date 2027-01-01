import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ANONYMOUS_ACL_ACTOR,
  type Clock,
  type Desk,
  LoredeskError,
  parseActorId,
  type Storage,
} from "@loredesk/core";
import { readBoundedBodyBytes } from "../bounded-body.js";
import type {
  AuthorizationServerMetadata,
  HandleOAuthEndpointContext,
  OAuthAuthorizeContext,
  OAuthOptions,
  OAuthScope,
  OAuthUrls,
  ProtectedResourceMetadata,
  ResolvedOAuthAccessToken,
} from "./types.js";

/** Supported OAuth 2.1 scopes for Loredesk remote MCP endpoints. */
export const OAUTH_SCOPES: readonly OAuthScope[] = [
  "mcp:read",
  "mcp:write",
  "offline_access",
] as const;

const OAUTH_SCOPE_SET: ReadonlySet<string> = new Set(OAUTH_SCOPES);
const DEFAULT_OAUTH_SCOPES: readonly OAuthScope[] = ["mcp:read", "mcp:write"];
const ALLOWED_GRANT_TYPES: ReadonlySet<string> = new Set(["authorization_code", "refresh_token"]);

export const DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS = 2_592_000;
export const DEFAULT_OAUTH_CODE_TTL_SECONDS = 300;

/** RFC 7636 §4.1 code_verifier grammar: 43–128 unreserved ASCII characters. */
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
/** RFC 7636 S256 code_challenge grammar: base64url (unpadded), 43–128 characters. */
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9\-_]{43,128}$/;

const NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
};

/** Maximum request body accepted on `/oauth/*` endpoints (64 KiB), checked on `Content-Length` and while streaming. */
export const MAX_OAUTH_REQUEST_BODY_BYTES = 64 * 1024;
/** Maximum number of `redirect_uris` accepted by dynamic client registration. */
export const MAX_OAUTH_REDIRECT_URIS = 10;
/** Maximum length (characters) of a single registered `redirect_uri`. */
export const MAX_OAUTH_REDIRECT_URI_LENGTH = 2048;
/** Per-IP fixed-window limit for `POST /oauth/register` (requests per window). */
export const OAUTH_REGISTER_IP_RATE_LIMIT = 20;
export const OAUTH_REGISTER_IP_RATE_WINDOW_MS = 10 * 60_000;
/** Per-IP fixed-window limit (requests per minute) for the other `/oauth/*` endpoints. */
export const OAUTH_ENDPOINT_IP_RATE_LIMIT = 120;
/** Maximum dynamically registered OAuth clients kept in `oauth_clients`. */
export const MAX_OAUTH_CLIENTS = 1000;
/** Durable limit of dynamic client registrations per rolling hour across the desk. */
export const OAUTH_REGISTER_HOURLY_LIMIT = 120;
const OAUTH_REGISTER_WINDOW_MS = 60 * 60_000;
/** Unused dynamic clients older than this are pruned first when the client cap is reached. */
const OAUTH_UNUSED_CLIENT_PRUNE_AGE_MS = 24 * 60 * 60_000;
/** Prefix of dynamically registered client ids. */
const DYNAMIC_CLIENT_ID_PREFIX = "ld_client_";
const OAUTH_REGISTER_LOCK_KEY = "loredesk_oauth_register";

const DISCOVERY_CACHE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "public, max-age=300",
};

/** Returns the SHA-256 hex digest of an OAuth secret (authorization code, access token, or refresh token). */
export function hashOAuthSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Computes the RFC 7636 S256 PKCE code_challenge (`BASE64URL(SHA256(verifier))`). */
export function computePkceS256Challenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

/**
 * Verifies an RFC 7636 S256 PKCE verifier against a stored challenge in constant time.
 * Enforces the RFC 7636 verifier syntax (43–128 chars from `[A-Za-z0-9\-._~]`).
 */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!PKCE_VERIFIER_RE.test(verifier) || !PKCE_CHALLENGE_RE.test(challenge)) {
    return false;
  }
  const expected = Buffer.from(computePkceS256Challenge(verifier), "utf8");
  const actual = Buffer.from(challenge, "utf8");
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

/**
 * Validates an OAuth 2.1 `redirect_uri`:
 * - Must be a valid absolute URL with NO `#fragment` and no embedded credentials.
 * - `https://` with a non-empty hostname is allowed.
 * - `http://` is allowed ONLY for loopback hosts (`127.0.0.1`, `localhost`, `[::1]`).
 */
export function validateRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.trim() !== raw) {
    return false;
  }
  if (raw.includes("#")) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.protocol === "https:") {
    return parsed.hostname.length > 0;
  }
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  }
  return false;
}

/**
 * Normalizes an RFC 8707 `resource` indicator URL:
 * - Must be `https://` or `http://` with a non-empty hostname, no `#fragment`, and no credentials.
 * - Strips trailing slashes on non-root paths while preserving the normalized origin and query.
 */
export function normalizeOAuthResource(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("#")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (
    parsed.hostname.length === 0 ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  const pathname = parsed.pathname === "/" ? "/" : parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}${parsed.search}`;
}

function resolveCanonicalOrigin(
  request: Request,
  options?: { readonly publicUrl?: string; readonly trustProxy?: boolean },
): string {
  const publicUrl = options?.publicUrl;
  if (publicUrl !== undefined && publicUrl.trim() !== "") {
    try {
      const parsed = new URL(publicUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // Invalid publicUrl falls back to request origin so createApp handles validation consistently.
    }
  }
  const parsed = new URL(request.url);
  if (options?.trustProxy === true && parsed.protocol === "http:") {
    const forwardedProto = request.headers.get("x-forwarded-proto");
    const firstProto = forwardedProto?.split(",")[0]?.trim().toLowerCase();
    if (firstProto === "https") {
      parsed.protocol = "https:";
      return parsed.origin;
    }
  }
  return parsed.origin;
}

/**
 * Resolves canonical OAuth 2.1 issuer, resource, `.well-known` metadata, and protocol endpoint URLs
 * for a single-tenant Loredesk deployment.
 */
export function resolveOAuthUrls(
  request: Request,
  options?: { readonly publicUrl?: string; readonly trustProxy?: boolean },
): OAuthUrls {
  const origin = resolveCanonicalOrigin(request, options);
  return {
    issuer: origin,
    resource: `${origin}/mcp`,
    resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
    authorizationServerMetadataUrl: `${origin}/.well-known/oauth-authorization-server`,
    authorizationEndpoint: `${origin}/oauth/authorize`,
    tokenEndpoint: `${origin}/oauth/token`,
    registrationEndpoint: `${origin}/oauth/register`,
    revocationEndpoint: `${origin}/oauth/revoke`,
  };
}

/** Builds RFC 9728 OAuth Protected Resource Metadata JSON. */
export function buildProtectedResourceMetadata(
  urls: OAuthUrls,
  options?: {
    readonly authorizationServers?: readonly string[];
    readonly scopesSupported?: readonly string[];
  },
): ProtectedResourceMetadata {
  const authorizationServers =
    options?.authorizationServers !== undefined && options.authorizationServers.length > 0
      ? [...options.authorizationServers]
      : [urls.issuer];
  const scopesSupported =
    options?.scopesSupported !== undefined ? [...options.scopesSupported] : [...OAUTH_SCOPES];
  return {
    resource: urls.resource,
    authorization_servers: authorizationServers,
    bearer_methods_supported: ["header"],
    scopes_supported: scopesSupported,
  };
}

/** Builds RFC 8414 OAuth Authorization Server Metadata JSON. */
export function buildAuthorizationServerMetadata(
  urls: OAuthUrls,
  options?: { readonly scopesSupported?: readonly string[] },
): AuthorizationServerMetadata {
  const scopesSupported =
    options?.scopesSupported !== undefined ? [...options.scopesSupported] : [...OAUTH_SCOPES];
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorizationEndpoint,
    token_endpoint: urls.tokenEndpoint,
    registration_endpoint: urls.registrationEndpoint,
    revocation_endpoint: urls.revocationEndpoint,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: scopesSupported,
  };
}

/** Clamps a scope string or list strictly to `OAUTH_SCOPES`, deduplicated. */
export function sanitizeOAuthScopes(raw: string | readonly string[] | undefined): OAuthScope[] {
  if (raw === undefined) return [];
  const items =
    typeof raw === "string"
      ? raw
          .trim()
          .split(/\s+/)
          .filter((s) => s.length > 0)
      : raw.map((s) => s.trim()).filter((s) => s.length > 0);
  const out: OAuthScope[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (OAUTH_SCOPE_SET.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item as OAuthScope);
    }
  }
  return out;
}

/** Returns true when `pathname` is an OAuth 2.1 protocol endpoint. */
export function isOAuthEndpointPath(pathname: string): boolean {
  return (
    pathname === "/oauth/register" ||
    pathname === "/oauth/authorize" ||
    pathname === "/oauth/token" ||
    pathname === "/oauth/revoke"
  );
}

/** Handles RFC 9728 and RFC 8414 discovery routes before authentication or DB access. */
export function handleOAuthDiscoveryRequest(
  request: Request,
  urls: OAuthUrls,
  oauthOptions?: OAuthOptions,
): Response | null {
  const pathname = new URL(request.url).pathname;
  const isPrMeta =
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp";
  const isAsMeta = pathname === "/.well-known/oauth-authorization-server";

  if (!isPrMeta && !isAsMeta) {
    return null;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return Response.json(
      { error: "invalid_request", error_description: "Discovery endpoints require GET." },
      { status: 405, headers: { Allow: "GET, HEAD", ...NO_STORE_HEADERS } },
    );
  }

  const payload = isPrMeta
    ? buildProtectedResourceMetadata(
        urls,
        oauthOptions?.authorizationServers !== undefined
          ? { authorizationServers: oauthOptions.authorizationServers }
          : undefined,
      )
    : buildAuthorizationServerMetadata(urls);

  if (request.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...DISCOVERY_CACHE_HEADERS,
      },
    });
  }

  return Response.json(payload, { status: 200, headers: DISCOVERY_CACHE_HEADERS });
}

function oauthJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

function oauthError(status: number, error: string, errorDescription: string): Response {
  return oauthJson({ error, error_description: errorDescription }, status);
}

function oauthRedirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      ...NO_STORE_HEADERS,
    },
  });
}

function resolveTtlSeconds(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

type BoundedOAuthBodyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly response: Response };

function oauthBodyTooLarge(): Response {
  return oauthError(
    413,
    "invalid_request",
    `Request body must not exceed ${MAX_OAUTH_REQUEST_BODY_BYTES} bytes.`,
  );
}

/** Reads an `/oauth/*` request body with the 64 KiB streaming cap (covers chunked bodies too). */
async function readBoundedOAuthBodyText(request: Request): Promise<BoundedOAuthBodyResult> {
  try {
    const bytes = await readBoundedBodyBytes(
      request,
      MAX_OAUTH_REQUEST_BODY_BYTES,
      "OAuth request body",
    );
    return { ok: true, text: new TextDecoder().decode(bytes) };
  } catch (error) {
    if (error instanceof LoredeskError && error.code === "PAYLOAD_TOO_LARGE") {
      return { ok: false, response: oauthBodyTooLarge() };
    }
    throw error;
  }
}

async function parseFormOrJsonParams(
  request: Request,
): Promise<
  | { readonly ok: true; readonly params: Record<string, string> | null }
  | { readonly ok: false; readonly response: Response }
> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const bounded = await readBoundedOAuthBodyText(request);
  if (!bounded.ok) return bounded;
  const raw = bounded.text;

  if (contentType === "application/json" || contentType?.endsWith("+json")) {
    if (raw.trim() === "") return { ok: true, params: {} };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: true, params: null };
      }
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") {
          out[k] = v;
        }
      }
      return { ok: true, params: out };
    } catch {
      return { ok: true, params: null };
    }
  }

  if (
    contentType === "application/x-www-form-urlencoded" ||
    contentType === undefined ||
    contentType === ""
  ) {
    if (raw.trim() === "") return { ok: true, params: {} };
    const params = new URLSearchParams(raw);
    const out: Record<string, string> = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return { ok: true, params: out };
  }

  return { ok: true, params: null };
}

interface OAuthClientRow {
  client_id: string;
  client_name: string;
  redirect_uris: string;
  grant_types: string;
  response_types: string;
  token_endpoint_auth_method: string;
}

interface OAuthCodeRow {
  code_hash: string;
  client_id: string;
  actor_id: string;
  redirect_uri: string;
  scope: string;
  resource: string;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: string;
  used_at: string | null;
}

interface OAuthTokenRow {
  token_hash: string;
  token_type: "access" | "refresh";
  family_id: string;
  client_id: string;
  actor_id: string;
  scope: string;
  resource: string;
  expires_at: string;
  rotated_at: string | null;
  revoked_at: string | null;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function oauthRateLimited(retryAfterSeconds: number, description: string): Response {
  return Response.json(
    { error: "temporarily_unavailable", error_description: description },
    {
      status: 429,
      headers: { ...NO_STORE_HEADERS, "Retry-After": String(Math.max(1, retryAfterSeconds)) },
    },
  );
}

async function countDynamicOAuthClients(tx: Storage): Promise<number> {
  const row = await tx.get<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM oauth_clients WHERE substr(client_id, 1, ?) = ?",
    [DYNAMIC_CLIENT_ID_PREFIX.length, DYNAMIC_CLIENT_ID_PREFIX],
  );
  return Number(row?.n ?? 0);
}

/**
 * Deletes up to `limit` oldest dynamically registered clients created before `staleBefore` that
 * never obtained a token and have no unexpired authorization code. Returns the number deleted.
 * Clients that completed an authorization are never pruned.
 */
async function pruneUnusedDynamicOAuthClients(
  tx: Storage,
  staleBefore: string,
  nowIso: string,
  limit: number,
): Promise<number> {
  if (limit <= 0) return 0;
  const candidates = await tx.all<{ client_id: string }>(
    `SELECT c.client_id
     FROM oauth_clients c
     WHERE substr(c.client_id, 1, ?) = ?
       AND c.created_at <= ?
       AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
       AND NOT EXISTS (
         SELECT 1 FROM oauth_codes k WHERE k.client_id = c.client_id AND k.expires_at > ?
       )
     ORDER BY c.created_at ASC, c.client_id ASC
     LIMIT ?`,
    [
      DYNAMIC_CLIENT_ID_PREFIX.length,
      DYNAMIC_CLIENT_ID_PREFIX,
      staleBefore,
      nowIso,
      Math.floor(limit),
    ],
  );
  for (const candidate of candidates) {
    await tx.run("DELETE FROM oauth_clients WHERE client_id = ?", [candidate.client_id]);
  }
  return candidates.length;
}

async function handleOAuthRegister(
  request: Request,
  storage: Storage,
  clock: Clock,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "invalid_request", error_description: "Registration endpoint requires POST." },
      { status: 405, headers: { Allow: "POST", ...NO_STORE_HEADERS } },
    );
  }

  let body: Record<string, unknown>;
  try {
    const bounded = await readBoundedOAuthBodyText(request);
    if (!bounded.ok) {
      return bounded.response;
    }
    const text = bounded.text;
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return oauthError(400, "invalid_client_metadata", "Request body must be a JSON object.");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return oauthError(400, "invalid_client_metadata", "Request body must be valid JSON.");
  }

  // Validate redirect_uris (non-empty array of valid HTTPS or loopback HTTP URIs without fragments).
  const rawRedirectUris = body.redirect_uris;
  if (!Array.isArray(rawRedirectUris) || rawRedirectUris.length === 0) {
    return oauthError(400, "invalid_redirect_uri", "redirect_uris must be a non-empty array.");
  }
  if (rawRedirectUris.length > MAX_OAUTH_REDIRECT_URIS) {
    return oauthError(
      400,
      "invalid_redirect_uri",
      `redirect_uris must contain at most ${MAX_OAUTH_REDIRECT_URIS} entries.`,
    );
  }
  const redirectUris: string[] = [];
  const seenUris = new Set<string>();
  for (const item of rawRedirectUris) {
    if (typeof item === "string" && item.length > MAX_OAUTH_REDIRECT_URI_LENGTH) {
      return oauthError(
        400,
        "invalid_redirect_uri",
        `Each redirect_uri must be at most ${MAX_OAUTH_REDIRECT_URI_LENGTH} characters.`,
      );
    }
    if (typeof item !== "string" || !validateRedirectUri(item)) {
      return oauthError(
        400,
        "invalid_redirect_uri",
        "Every redirect_uri must be https:// or loopback http:// (127.0.0.1, localhost, [::1]) without a fragment.",
      );
    }
    if (!seenUris.has(item)) {
      seenUris.add(item);
      redirectUris.push(item);
    }
  }

  // Validate grant_types (default ["authorization_code", "refresh_token"], must include "authorization_code").
  let grantTypes: string[];
  if (body.grant_types === undefined) {
    grantTypes = ["authorization_code", "refresh_token"];
  } else {
    if (!Array.isArray(body.grant_types) || body.grant_types.length === 0) {
      return oauthError(400, "invalid_client_metadata", "grant_types must be a non-empty array.");
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const gt of body.grant_types) {
      if (typeof gt !== "string" || !ALLOWED_GRANT_TYPES.has(gt)) {
        return oauthError(
          400,
          "invalid_client_metadata",
          "grant_types may only contain 'authorization_code' and 'refresh_token'.",
        );
      }
      if (!seen.has(gt)) {
        seen.add(gt);
        deduped.push(gt);
      }
    }
    if (!seen.has("authorization_code")) {
      return oauthError(
        400,
        "invalid_client_metadata",
        "grant_types must include 'authorization_code'.",
      );
    }
    grantTypes = deduped;
  }

  // Validate response_types (default ["code"], only ["code"] allowed).
  let responseTypes: string[];
  if (body.response_types === undefined) {
    responseTypes = ["code"];
  } else {
    if (
      !Array.isArray(body.response_types) ||
      body.response_types.length === 0 ||
      body.response_types.some((rt) => rt !== "code")
    ) {
      return oauthError(400, "invalid_client_metadata", "response_types must be ['code'].");
    }
    responseTypes = ["code"];
  }

  // Validate token_endpoint_auth_method (default "none", only "none" allowed for public PKCE clients).
  const authMethod =
    body.token_endpoint_auth_method === undefined ? "none" : body.token_endpoint_auth_method;
  if (authMethod !== "none") {
    return oauthError(
      400,
      "invalid_client_metadata",
      "Only token_endpoint_auth_method='none' (public PKCE client) is supported.",
    );
  }

  // Validate optional client_name.
  let clientName = "";
  if (body.client_name !== undefined) {
    if (typeof body.client_name !== "string" || body.client_name.length > 200) {
      return oauthError(
        400,
        "invalid_client_metadata",
        "client_name must be a string up to 200 characters.",
      );
    }
    clientName = body.client_name.trim();
  }

  const clientId = `ld_client_${randomBytes(16).toString("base64url")}`;
  const createdAt = clock.now();
  const nowMs = Date.parse(createdAt);
  const issuedAt = Math.floor(nowMs / 1000);

  // Durable registration limits (#013), serialized so concurrent registrations cannot overshoot
  // the hourly limit or the client cap (SQLite BEGIN IMMEDIATE; Postgres advisory xact lock).
  const admission = await storage.transaction(async (tx) => {
    if (tx.dialect === "postgres") {
      await tx.get("SELECT pg_advisory_xact_lock(hashtext(?)) AS locked", [
        OAUTH_REGISTER_LOCK_KEY,
      ]);
    }

    const windowStart = new Date(nowMs - OAUTH_REGISTER_WINDOW_MS).toISOString();
    const recent = await tx.get<{ n: number | string; oldest: string | null }>(
      `SELECT COUNT(*) AS n, MIN(created_at) AS oldest
       FROM oauth_clients
       WHERE substr(client_id, 1, ?) = ? AND created_at > ?`,
      [DYNAMIC_CLIENT_ID_PREFIX.length, DYNAMIC_CLIENT_ID_PREFIX, windowStart],
    );
    if (Number(recent?.n ?? 0) >= OAUTH_REGISTER_HOURLY_LIMIT) {
      const oldestMs = recent?.oldest ? Date.parse(recent.oldest) : Number.NaN;
      const retryAfterSeconds = Number.isFinite(oldestMs)
        ? Math.max(1, Math.ceil((oldestMs + OAUTH_REGISTER_WINDOW_MS - nowMs) / 1000))
        : Math.ceil(OAUTH_REGISTER_WINDOW_MS / 1000);
      return { kind: "rate_limited" as const, retryAfterSeconds };
    }

    const total = await countDynamicOAuthClients(tx);
    if (total >= MAX_OAUTH_CLIENTS) {
      const needed = total - MAX_OAUTH_CLIENTS + 1;
      // Prefer pruning unused clients older than 24h, then any unused client (oldest first).
      const prunedOld = await pruneUnusedDynamicOAuthClients(
        tx,
        new Date(nowMs - OAUTH_UNUSED_CLIENT_PRUNE_AGE_MS).toISOString(),
        createdAt,
        needed,
      );
      if (prunedOld < needed) {
        await pruneUnusedDynamicOAuthClients(tx, createdAt, createdAt, needed - prunedOld);
      }
      const afterPrune = await countDynamicOAuthClients(tx);
      if (afterPrune >= MAX_OAUTH_CLIENTS) {
        return { kind: "cap_reached" as const };
      }
    }

    await tx.run(
      `INSERT INTO oauth_clients (
        client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        clientId,
        clientName,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        JSON.stringify(responseTypes),
        "none",
        createdAt,
      ],
    );
    return { kind: "created" as const };
  });

  if (admission.kind === "rate_limited") {
    return oauthRateLimited(
      admission.retryAfterSeconds,
      "Too many client registrations in the last hour. Try again later.",
    );
  }
  if (admission.kind === "cap_reached") {
    return oauthRateLimited(
      3600,
      `This desk already has the maximum of ${MAX_OAUTH_CLIENTS} registered OAuth clients. Revoke unused connections and try again later.`,
    );
  }

  return oauthJson(
    {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

async function handleOAuthAuthorize(ctx: HandleOAuthEndpointContext): Promise<Response> {
  const { request, storage, desk, urls, options } = ctx;
  if (request.method !== "GET" && request.method !== "POST") {
    return Response.json(
      {
        error: "invalid_request",
        error_description: "Authorization endpoint requires GET or POST.",
      },
      { status: 405, headers: { Allow: "GET, POST", ...NO_STORE_HEADERS } },
    );
  }

  let params: Record<string, string>;
  if (request.method === "GET") {
    params = {};
    const url = new URL(request.url);
    for (const [k, v] of url.searchParams.entries()) {
      params[k] = v;
    }
  } else {
    const parsedBody = await parseFormOrJsonParams(request);
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const parsed = parsedBody.params;
    if (parsed === null) {
      return oauthError(
        400,
        "invalid_request",
        "Authorization POST body must be application/x-www-form-urlencoded or application/json.",
      );
    }
    params = parsed;
  }

  // 1) Validate client_id and exact byte-for-byte redirect_uri match BEFORE any redirect.
  const clientId = params.client_id ?? "";
  const redirectUri = params.redirect_uri ?? "";
  if (clientId === "" || redirectUri === "") {
    return oauthError(400, "invalid_request", "client_id and redirect_uri are required.");
  }

  const client = await storage.get<OAuthClientRow>(
    `SELECT client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method
     FROM oauth_clients
     WHERE client_id = ?`,
    [clientId],
  );
  if (!client) {
    return oauthError(400, "invalid_client", "Unknown client_id.");
  }

  const registeredUris = parseJsonStringArray(client.redirect_uris);
  if (!registeredUris.includes(redirectUri)) {
    return oauthError(400, "invalid_request", "redirect_uri does not match a registered URI.");
  }

  // 2) Enforce response_type === "code" (OAuth 2.1 forbids implicit response_type=token).
  const responseType = params.response_type ?? "";
  if (responseType !== "code") {
    return oauthError(400, "unsupported_response_type", "Only response_type='code' is supported.");
  }

  // 3) Enforce mandatory PKCE S256 (explicitly reject missing or "plain").
  const codeChallenge = params.code_challenge ?? "";
  const codeChallengeMethod = params.code_challenge_method ?? "";
  if (codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
    return oauthError(
      400,
      "invalid_request",
      "PKCE with code_challenge_method='S256' and a valid base64url code_challenge is required.",
    );
  }

  // 4) Validate optional RFC 8707 resource parameter; always bind code to canonical MCP resource.
  const canonicalResource = normalizeOAuthResource(urls.resource) ?? urls.resource;
  const rawResource = params.resource;
  if (rawResource !== undefined && rawResource.trim() !== "") {
    const normalizedRequested = normalizeOAuthResource(rawResource);
    if (normalizedRequested === null || normalizedRequested !== canonicalResource) {
      return oauthError(
        400,
        "invalid_target",
        "Requested resource does not match this server's canonical MCP resource.",
      );
    }
  }

  // Sanitize requested scopes strictly to OAUTH_SCOPES (unknown/admin/sleeper scopes are never granted).
  const rawScope = params.scope;
  let requestedScopes: OAuthScope[];
  if (rawScope === undefined || rawScope.trim() === "") {
    requestedScopes = [...DEFAULT_OAUTH_SCOPES];
  } else {
    requestedScopes = sanitizeOAuthScopes(rawScope);
    if (requestedScopes.length === 0) {
      return oauthError(400, "invalid_scope", "No supported OAuth scopes were requested.");
    }
  }

  const state = params.state !== undefined && params.state !== "" ? params.state : undefined;

  // 5) Fail-closed identity check.
  if (!options?.authenticateUser) {
    return oauthError(
      401,
      "unauthorized",
      "OAuth user authentication is not configured for this server.",
    );
  }

  const authorizeContext: OAuthAuthorizeContext = {
    request,
    clientId: client.client_id,
    clientName: client.client_name,
    redirectUri,
    requestedScopes,
    resource: canonicalResource,
    ...(state !== undefined ? { state } : {}),
  };

  const identity = await options.authenticateUser(authorizeContext);
  if (!identity) {
    return oauthError(401, "unauthorized", "User authentication is required.");
  }

  let validatedActorId: string;
  try {
    validatedActorId = parseActorId(identity.actorId).id;
  } catch {
    return oauthError(
      403,
      "access_denied",
      "Authenticated identity mapped to an invalid actor id.",
    );
  }

  if (validatedActorId === ANONYMOUS_ACL_ACTOR) {
    return oauthError(403, "access_denied", "Anonymous actor cannot receive OAuth tokens.");
  }

  const actorRecord = await desk.actors.getActor(validatedActorId);
  if (!actorRecord) {
    return oauthError(403, "access_denied", "Mapped actor does not exist in this desk.");
  }

  // 6) Consent check & strict scope clamping to intersection with requestedScopes.
  let grantedScopes: OAuthScope[] = requestedScopes;
  if (options.approveConsent) {
    const decision = await options.approveConsent({ ...authorizeContext, identity });
    if (!decision.approved) {
      const deniedUrl = new URL(redirectUri);
      deniedUrl.searchParams.set("error", "access_denied");
      if (decision.errorDescription) {
        deniedUrl.searchParams.set("error_description", decision.errorDescription);
      }
      if (state !== undefined) {
        deniedUrl.searchParams.set("state", state);
      }
      return oauthRedirect(deniedUrl.toString());
    }
    if (decision.scopes !== undefined) {
      const requestedSet = new Set<OAuthScope>(requestedScopes);
      grantedScopes = sanitizeOAuthScopes(decision.scopes).filter((scope) =>
        requestedSet.has(scope),
      );
      if (grantedScopes.length === 0) {
        return oauthError(
          400,
          "invalid_scope",
          "Consent decision granted no scopes within the requested scope set.",
        );
      }
    }
  }

  // 7) Issue single-use opaque authorization code and persist ONLY its SHA-256 hash.
  const code = `ld_code_${randomBytes(32).toString("base64url")}`;
  const codeHash = hashOAuthSecret(code);
  const nowIso = desk.clock.now();
  const codeTtlSeconds = resolveTtlSeconds(options.codeTtlSeconds, DEFAULT_OAUTH_CODE_TTL_SECONDS);
  const expiresAt = new Date(Date.parse(nowIso) + codeTtlSeconds * 1000).toISOString();

  await storage.run(
    `INSERT INTO oauth_codes (
      code_hash, client_id, actor_id, redirect_uri, scope, resource,
      code_challenge, code_challenge_method, expires_at, used_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'S256', ?, NULL, ?)`,
    [
      codeHash,
      client.client_id,
      actorRecord.id,
      redirectUri,
      grantedScopes.join(" "),
      canonicalResource,
      codeChallenge,
      expiresAt,
      nowIso,
    ],
  );

  const callbackUrl = new URL(redirectUri);
  callbackUrl.searchParams.set("code", code);
  if (state !== undefined) {
    callbackUrl.searchParams.set("state", state);
  }
  return oauthRedirect(callbackUrl.toString());
}

type TokenExchangeResult =
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly errorDescription: string;
    };

async function handleOAuthToken(ctx: {
  request: Request;
  storage: Storage;
  clock: Clock;
  options?: OAuthOptions;
}): Promise<Response> {
  const { request, storage, clock, options } = ctx;
  if (request.method !== "POST") {
    return Response.json(
      { error: "invalid_request", error_description: "Token endpoint requires POST." },
      { status: 405, headers: { Allow: "POST", ...NO_STORE_HEADERS } },
    );
  }

  const parsedBody = await parseFormOrJsonParams(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const params = parsedBody.params;
  if (params === null) {
    return oauthError(
      400,
      "invalid_request",
      "Token request body must be application/x-www-form-urlencoded or application/json.",
    );
  }

  const grantType = params.grant_type ?? "";
  const accessTokenTtlSeconds = resolveTtlSeconds(
    options?.accessTokenTtlSeconds,
    DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  );
  const refreshTokenTtlSeconds = resolveTtlSeconds(
    options?.refreshTokenTtlSeconds,
    DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
  );
  const nowIso = clock.now();
  const nowMs = Date.parse(nowIso);

  if (grantType === "authorization_code") {
    const code = params.code ?? "";
    const clientId = params.client_id ?? "";
    const redirectUri = params.redirect_uri ?? "";
    const codeVerifier = params.code_verifier ?? "";
    const rawResource = params.resource;

    if (code === "" || clientId === "" || redirectUri === "" || codeVerifier === "") {
      return oauthError(
        400,
        "invalid_request",
        "code, client_id, redirect_uri, and code_verifier are required.",
      );
    }

    const codeHash = hashOAuthSecret(code);

    const outcome = await storage.transaction<TokenExchangeResult>(async (tx) => {
      const row = await tx.get<OAuthCodeRow>(
        `SELECT code_hash, client_id, actor_id, redirect_uri, scope, resource,
                code_challenge, code_challenge_method, expires_at, used_at
         FROM oauth_codes
         WHERE code_hash = ?`,
        [codeHash],
      );

      if (!row) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Invalid authorization code.",
        };
      }
      if (row.used_at !== null) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Authorization code has already been used.",
        };
      }
      if (Date.parse(row.expires_at) <= nowMs) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Authorization code has expired.",
        };
      }
      if (row.client_id !== clientId || row.redirect_uri !== redirectUri) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Authorization code does not match client_id or redirect_uri.",
        };
      }
      if (rawResource !== undefined && rawResource.trim() !== "") {
        const normalized = normalizeOAuthResource(rawResource);
        if (normalized === null || normalized !== row.resource) {
          return {
            ok: false,
            status: 400,
            error: "invalid_grant",
            errorDescription: "Requested resource does not match authorization code target.",
          };
        }
      }
      if (
        row.code_challenge_method !== "S256" ||
        !verifyPkceS256(codeVerifier, row.code_challenge)
      ) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Invalid PKCE code_verifier.",
        };
      }

      const clientRow = await tx.get<{ grant_types: string }>(
        "SELECT grant_types FROM oauth_clients WHERE client_id = ?",
        [row.client_id],
      );
      if (!clientRow) {
        return {
          ok: false,
          status: 400,
          error: "invalid_client",
          errorDescription: "Associated OAuth client no longer exists.",
        };
      }
      const clientGrantTypes = parseJsonStringArray(clientRow.grant_types);
      if (!clientGrantTypes.includes("authorization_code")) {
        return {
          ok: false,
          status: 400,
          error: "unauthorized_client",
          errorDescription: "Client is not authorized for grant_type='authorization_code'.",
        };
      }

      const consumed = await tx.run(
        "UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL",
        [nowIso, codeHash],
      );
      if (consumed.changes !== 1) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Authorization code has already been used.",
        };
      }

      const actorRow = await tx.get<{ id: string }>("SELECT id FROM actors WHERE id = ?", [
        row.actor_id,
      ]);
      if (!actorRow || actorRow.id === ANONYMOUS_ACL_ACTOR) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Associated actor no longer exists.",
        };
      }

      const grantedScopes = sanitizeOAuthScopes(row.scope);
      const allowRefreshToken = clientGrantTypes.includes("refresh_token");
      const effectiveScopes = allowRefreshToken
        ? grantedScopes
        : grantedScopes.filter((scope) => scope !== "offline_access");
      const effectiveScope = effectiveScopes.join(" ");
      const familyId = randomUUID();

      const accessToken = `ld_oat_${randomBytes(32).toString("base64url")}`;
      const accessTokenHash = hashOAuthSecret(accessToken);
      const accessExpiresAt = new Date(nowMs + accessTokenTtlSeconds * 1000).toISOString();

      await tx.run(
        `INSERT INTO oauth_tokens (
          token_hash, token_type, family_id, client_id, actor_id, scope, resource,
          expires_at, rotated_at, revoked_at, created_at
        ) VALUES (?, 'access', ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [
          accessTokenHash,
          familyId,
          row.client_id,
          actorRow.id,
          effectiveScope,
          row.resource,
          accessExpiresAt,
          nowIso,
        ],
      );

      let refreshToken: string | undefined;
      if (allowRefreshToken && effectiveScopes.includes("offline_access")) {
        refreshToken = `ld_ort_${randomBytes(32).toString("base64url")}`;
        const refreshTokenHash = hashOAuthSecret(refreshToken);
        const refreshExpiresAt = new Date(nowMs + refreshTokenTtlSeconds * 1000).toISOString();
        await tx.run(
          `INSERT INTO oauth_tokens (
            token_hash, token_type, family_id, client_id, actor_id, scope, resource,
            expires_at, rotated_at, revoked_at, created_at
          ) VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
          [
            refreshTokenHash,
            familyId,
            row.client_id,
            actorRow.id,
            effectiveScope,
            row.resource,
            refreshExpiresAt,
            nowIso,
          ],
        );
      }

      return {
        ok: true,
        payload: {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: accessTokenTtlSeconds,
          scope: effectiveScope,
          ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
        },
      };
    });

    if (!outcome.ok) {
      return oauthError(outcome.status, outcome.error, outcome.errorDescription);
    }
    return oauthJson(outcome.payload, 200);
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.refresh_token ?? "";
    const clientId = params.client_id ?? "";
    const rawResource = params.resource;
    const rawScope = params.scope;

    if (refreshToken === "" || clientId === "") {
      return oauthError(400, "invalid_request", "refresh_token and client_id are required.");
    }

    const tokenHash = hashOAuthSecret(refreshToken);

    const outcome = await storage.transaction<TokenExchangeResult>(async (tx) => {
      const row = await tx.get<OAuthTokenRow>(
        `SELECT token_hash, token_type, family_id, client_id, actor_id, scope, resource,
                expires_at, rotated_at, revoked_at
         FROM oauth_tokens
         WHERE token_hash = ? AND token_type = 'refresh'`,
        [tokenHash],
      );

      // Reuse detection: any presentation of a rotated or revoked refresh token revokes the entire family.
      // Return normally (do NOT throw) so the transaction commits the family revocation.
      if (row && (row.rotated_at !== null || row.revoked_at !== null)) {
        await tx.run(
          "UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
          [nowIso, row.family_id],
        );
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Refresh token reuse detected; token family revoked.",
        };
      }

      const clientRow = await tx.get<{ grant_types: string }>(
        "SELECT grant_types FROM oauth_clients WHERE client_id = ?",
        [clientId],
      );
      if (clientRow && !parseJsonStringArray(clientRow.grant_types).includes("refresh_token")) {
        return {
          ok: false,
          status: 400,
          error: "unauthorized_client",
          errorDescription: "Client is not authorized for grant_type='refresh_token'.",
        };
      }

      if (!row) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Invalid refresh token.",
        };
      }

      if (row.client_id !== clientId) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Refresh token does not belong to this client.",
        };
      }

      if (!clientRow) {
        return {
          ok: false,
          status: 400,
          error: "invalid_client",
          errorDescription: "Associated OAuth client no longer exists.",
        };
      }

      if (Date.parse(row.expires_at) <= nowMs) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Refresh token has expired.",
        };
      }

      if (rawResource !== undefined && rawResource.trim() !== "") {
        const normalized = normalizeOAuthResource(rawResource);
        if (normalized === null || normalized !== row.resource) {
          return {
            ok: false,
            status: 400,
            error: "invalid_grant",
            errorDescription: "Requested resource does not match refresh token target.",
          };
        }
      }

      const actorRow = await tx.get<{ id: string }>("SELECT id FROM actors WHERE id = ?", [
        row.actor_id,
      ]);
      if (!actorRow || actorRow.id === ANONYMOUS_ACL_ACTOR) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Associated actor no longer exists.",
        };
      }

      const originalScopes = sanitizeOAuthScopes(row.scope);
      const originalScopeSet = new Set<string>(originalScopes);
      let nextScopes: OAuthScope[] = originalScopes;
      if (rawScope !== undefined && rawScope.trim() !== "") {
        const requestedTokens = rawScope
          .trim()
          .split(/\s+/)
          .filter((s) => s.length > 0);
        if (
          requestedTokens.length === 0 ||
          requestedTokens.some((scope) => !originalScopeSet.has(scope))
        ) {
          return {
            ok: false,
            status: 400,
            error: "invalid_scope",
            errorDescription: "Requested scope must be a subset of the originally granted scope.",
          };
        }
        nextScopes = sanitizeOAuthScopes(requestedTokens);
      }

      const rotated = await tx.run(
        `UPDATE oauth_tokens
         SET rotated_at = ?
         WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL`,
        [nowIso, tokenHash],
      );
      if (rotated.changes !== 1) {
        await tx.run(
          "UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
          [nowIso, row.family_id],
        );
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          errorDescription: "Refresh token reuse detected; token family revoked.",
        };
      }

      const effectiveScope = nextScopes.join(" ");
      const nextAccessToken = `ld_oat_${randomBytes(32).toString("base64url")}`;
      const nextAccessHash = hashOAuthSecret(nextAccessToken);
      const nextAccessExpiresAt = new Date(nowMs + accessTokenTtlSeconds * 1000).toISOString();

      const nextRefreshToken = `ld_ort_${randomBytes(32).toString("base64url")}`;
      const nextRefreshHash = hashOAuthSecret(nextRefreshToken);
      const nextRefreshExpiresAt = new Date(nowMs + refreshTokenTtlSeconds * 1000).toISOString();

      await tx.run(
        `INSERT INTO oauth_tokens (
          token_hash, token_type, family_id, client_id, actor_id, scope, resource,
          expires_at, rotated_at, revoked_at, created_at
        ) VALUES (?, 'access', ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [
          nextAccessHash,
          row.family_id,
          row.client_id,
          actorRow.id,
          effectiveScope,
          row.resource,
          nextAccessExpiresAt,
          nowIso,
        ],
      );

      await tx.run(
        `INSERT INTO oauth_tokens (
          token_hash, token_type, family_id, client_id, actor_id, scope, resource,
          expires_at, rotated_at, revoked_at, created_at
        ) VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [
          nextRefreshHash,
          row.family_id,
          row.client_id,
          actorRow.id,
          effectiveScope,
          row.resource,
          nextRefreshExpiresAt,
          nowIso,
        ],
      );

      return {
        ok: true,
        payload: {
          access_token: nextAccessToken,
          token_type: "Bearer",
          expires_in: accessTokenTtlSeconds,
          scope: effectiveScope,
          refresh_token: nextRefreshToken,
        },
      };
    });

    if (!outcome.ok) {
      return oauthError(outcome.status, outcome.error, outcome.errorDescription);
    }
    return oauthJson(outcome.payload, 200);
  }

  return oauthError(
    400,
    "unsupported_grant_type",
    "Supported grant_type values are 'authorization_code' and 'refresh_token'.",
  );
}

async function handleOAuthRevoke(
  request: Request,
  storage: Storage,
  clock: Clock,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "invalid_request", error_description: "Revocation endpoint requires POST." },
      { status: 405, headers: { Allow: "POST", ...NO_STORE_HEADERS } },
    );
  }

  const parsedBody = await parseFormOrJsonParams(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const params = parsedBody.params;
  if (params === null) {
    return oauthError(
      400,
      "invalid_request",
      "Revocation request body must be application/x-www-form-urlencoded or application/json.",
    );
  }

  const token = params.token ?? "";
  if (token === "") {
    return oauthError(400, "invalid_request", "token parameter is required.");
  }

  const clientId = params.client_id;
  const tokenHash = hashOAuthSecret(token);
  const nowIso = clock.now();

  await storage.transaction(async (tx) => {
    const row = await tx.get<{
      token_hash: string;
      token_type: "access" | "refresh";
      family_id: string;
      client_id: string;
    }>(
      "SELECT token_hash, token_type, family_id, client_id FROM oauth_tokens WHERE token_hash = ?",
      [tokenHash],
    );
    if (!row) return;
    if (clientId !== undefined && clientId !== "" && row.client_id !== clientId) {
      return;
    }

    if (row.token_type === "refresh") {
      await tx.run(
        "UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
        [nowIso, row.family_id],
      );
    } else {
      await tx.run(
        "UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        [nowIso, tokenHash],
      );
    }
  });

  // RFC 7009 §2.2: always return 200 OK regardless of whether the token existed.
  return oauthJson({ ok: true }, 200);
}

/** Dispatches `/oauth/*` protocol endpoints against the desk's storage. */
export async function handleOAuthEndpointRequest(
  ctx: HandleOAuthEndpointContext,
): Promise<Response> {
  const pathname = new URL(ctx.request.url).pathname;
  switch (pathname) {
    case "/oauth/register":
      return handleOAuthRegister(ctx.request, ctx.storage, ctx.desk.clock);
    case "/oauth/authorize":
      return handleOAuthAuthorize(ctx);
    case "/oauth/token":
      return handleOAuthToken({
        request: ctx.request,
        storage: ctx.storage,
        clock: ctx.desk.clock,
        ...(ctx.options !== undefined ? { options: ctx.options } : {}),
      });
    case "/oauth/revoke":
      return handleOAuthRevoke(ctx.request, ctx.storage, ctx.desk.clock);
    default:
      return oauthError(404, "not_found", "Unknown OAuth endpoint.");
  }
}

/**
 * Resolves an OAuth 2.1 Bearer access token against `oauth_tokens`.
 * Enforces SHA-256 hash lookup, `token_type = 'access'`, non-revoked, unexpired, exact
 * RFC 8707 `resource` audience match, and live non-anonymous actor verification.
 */
export async function resolveOAuthAccessToken(
  storage: Storage,
  desk: Desk,
  token: string,
  expectedResource: string,
  clock: Clock,
): Promise<ResolvedOAuthAccessToken | undefined> {
  if (!token) return undefined;
  const normalizedExpected = normalizeOAuthResource(expectedResource);
  if (normalizedExpected === null) return undefined;

  const tokenHash = hashOAuthSecret(token);
  const row = await storage.get<{
    actor_id: string;
    scope: string;
    resource: string;
    expires_at: string;
    revoked_at: string | null;
  }>(
    `SELECT actor_id, scope, resource, expires_at, revoked_at
     FROM oauth_tokens
     WHERE token_hash = ? AND token_type = 'access'`,
    [tokenHash],
  );
  if (!row) return undefined;
  if (row.revoked_at !== null) return undefined;
  if (Date.parse(row.expires_at) <= Date.parse(clock.now())) return undefined;
  if (normalizeOAuthResource(row.resource) !== normalizedExpected) return undefined;

  let actorRecord: Awaited<ReturnType<Desk["actors"]["getActor"]>>;
  try {
    actorRecord = await desk.actors.getActor(row.actor_id);
  } catch {
    return undefined;
  }
  if (!actorRecord || actorRecord.id === ANONYMOUS_ACL_ACTOR) {
    return undefined;
  }

  return {
    actor: actorRecord.id,
    scopes: sanitizeOAuthScopes(row.scope),
  };
}
