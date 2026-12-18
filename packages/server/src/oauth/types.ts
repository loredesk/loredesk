import type { Desk, Storage } from "@loredesk/core";

/** Supported OAuth 2.1 scopes for Loredesk remote MCP endpoints. */
export type OAuthScope = "mcp:read" | "mcp:write" | "offline_access";

/** Canonical OAuth 2.1 URLs resolved for a single-tenant Loredesk deployment. */
export interface OAuthUrls {
  readonly issuer: string;
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  readonly authorizationServerMetadataUrl: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string;
  readonly revocationEndpoint: string;
}

/** RFC 9728 OAuth Protected Resource Metadata document. */
export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: string[];
  readonly bearer_methods_supported: ["header"];
  readonly scopes_supported: string[];
}

/** RFC 8414 OAuth Authorization Server Metadata document. */
export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint: string;
  readonly revocation_endpoint: string;
  readonly response_types_supported: ["code"];
  readonly grant_types_supported: ["authorization_code", "refresh_token"];
  readonly code_challenge_methods_supported: ["S256"];
  readonly token_endpoint_auth_methods_supported: ["none"];
  readonly scopes_supported: string[];
}

/** Identity returned by `OAuthOptions.authenticateUser` during `/oauth/authorize`. */
export interface OAuthIdentity {
  readonly actorId: string;
  readonly subject?: string;
}

/** Request context passed to `OAuthOptions.authenticateUser`. */
export interface OAuthAuthorizeContext {
  readonly request: Request;
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly requestedScopes: readonly OAuthScope[];
  readonly resource: string;
  readonly state?: string;
}

/** Request context passed to `OAuthOptions.approveConsent`. */
export interface OAuthConsentContext extends OAuthAuthorizeContext {
  readonly identity: OAuthIdentity;
}

/** Consent decision returned by `OAuthOptions.approveConsent`. */
export type OAuthConsentDecision =
  | { readonly approved: true; readonly scopes?: readonly string[] }
  | { readonly approved: false; readonly errorDescription?: string };

/** OAuth 2.1 configuration for single-tenant self-hosted remote MCP deployments. */
export interface OAuthOptions {
  /** Enable OAuth 2.1 discovery and protocol endpoints (default `true` when `oauth` is provided). */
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
    ctx: OAuthAuthorizeContext,
  ) => OAuthIdentity | null | undefined | Promise<OAuthIdentity | null | undefined>;
  /**
   * Optional consent check invoked after `authenticateUser` succeeds and the actor is verified.
   * Returning `{ approved: false }` denies authorization (`error=access_denied`).
   * Returned `scopes` are clamped to the intersection with `requestedScopes`.
   */
  approveConsent?: (
    ctx: OAuthConsentContext,
  ) => OAuthConsentDecision | Promise<OAuthConsentDecision>;
}

/** Resolved OAuth access token principal. */
export interface ResolvedOAuthAccessToken {
  readonly actor: string;
  readonly scopes: readonly OAuthScope[];
}

/** Context passed to `handleOAuthEndpointRequest`. */
export interface HandleOAuthEndpointContext {
  readonly request: Request;
  readonly storage: Storage;
  readonly desk: Desk;
  readonly urls: OAuthUrls;
  readonly options?: OAuthOptions;
}
