import { timingSafeEqual } from "node:crypto";
import {
  type AclView,
  ANONYMOUS_ACL_ACTOR,
  type Desk,
  LoredeskError,
  PUBLIC_READ_ONLY_MESSAGE,
  parseActorId,
} from "@loredesk/core";

export const ACTOR_HEADER = "x-loredesk-actor";
export const DEFAULT_LOCAL_ACTOR = "human:local";
export const DEFAULT_MCP_ACTOR = "agent:local";
export const LOCAL_BROWSER_SESSION_COOKIE = "loredesk_local_session";

const UNAUTHENTICATED_MCP_HUMAN_MESSAGE =
  "Human actors on /mcp require Bearer token authentication. Pass 'Authorization: Bearer <token>' (run 'loredesk connect <actor>' on the desk host).";

export type AuthMode = "local" | "token" | "public-read";

export interface ResolveBearerTokenResult {
  readonly actor: string;
  readonly scopes?: readonly string[];
}

export type ResolveBearerToken = (
  token: string,
  request: Request,
) => Promise<ResolveBearerTokenResult | undefined> | ResolveBearerTokenResult | undefined;

export type HttpPrincipal =
  | {
      readonly kind: "actor";
      readonly actor: string;
      readonly authenticated: boolean;
      readonly browserSession?: boolean;
      readonly scopes?: readonly string[];
    }
  | { readonly kind: "anonymous" };

export interface ResolveHttpActorOptions {
  authMode?: AuthMode;
  defaultActor?: string;
  resolveBearerToken?: ResolveBearerToken;
  /** Per-server random secret used in `local` mode to validate the `loredesk_local_session` cookie. */
  browserSessionSecret?: string;
  /** When true (used by `/mcp`), reject any unauthenticated caller claiming a `human:*` actor. */
  rejectUnauthenticatedHuman?: boolean;
}

/**
 * Parses a single cookie value by exact name from an HTTP `Cookie` header.
 */
export function parseCookieValue(cookieHeader: string | null, name: string): string | undefined {
  if (cookieHeader === null || cookieHeader === "") return undefined;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return undefined;
}

/**
 * Checks whether the request carries a valid `loredesk_local_session` cookie matching `secret`
 * using constant-time UTF-8 byte comparison. Never throws on length or value mismatch.
 */
export function hasValidBrowserSessionCookie(
  request: Request,
  secret: string | undefined,
): boolean {
  if (secret === undefined || secret === "") return false;
  const candidate = parseCookieValue(request.headers.get("cookie"), LOCAL_BROWSER_SESSION_COOKIE);
  if (candidate === undefined || candidate === "") return false;
  const candidateBytes = Buffer.from(candidate, "utf8");
  const secretBytes = Buffer.from(secret, "utf8");
  if (candidateBytes.length !== secretBytes.length) return false;
  return timingSafeEqual(candidateBytes, secretBytes);
}

/**
 * Formats the `Set-Cookie` header value for the per-server local Web UI browser session cookie.
 */
export function formatLocalBrowserSessionCookie(secret: string): string {
  return `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/`;
}

/**
 * Returns `true` ONLY when the principal is a `human:*` actor verified via Bearer token
 * authentication or a valid local Web UI browser session cookie.
 */
export function isVerifiedHumanPrincipal(principal: HttpPrincipal): boolean {
  if (principal.kind !== "actor") return false;
  if (parseActorId(principal.actor).kind !== "human") return false;
  return principal.authenticated || principal.browserSession === true;
}

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Returns true only for loopback hostnames/addresses (`127.0.0.0/8`, `::1`, `localhost`).
 * Non-loopback bindings (`0.0.0.0`, `::`, LAN IPs, hostnames) return false and automatically enforce token mode.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (IPV4_LOOPBACK_RE.test(normalized)) {
    return true;
  }
  if (normalized.startsWith("::ffff:")) {
    return IPV4_LOOPBACK_RE.test(normalized.slice("::ffff:".length));
  }
  return false;
}

/**
 * Returns true for unspecified bind-all addresses (`0.0.0.0`, `::`, `[::]`),
 * which listen on all interfaces and are not directly reachable client URLs.
 */
export function isUnspecifiedHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return (
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "0:0:0:0:0:0:0:0" ||
    normalized === "::ffff:0.0.0.0"
  );
}

/**
 * Resolves the effective HTTP auth mode for a server.
 * - `publicRead` (or `authMode: "public-read"`) always wins (superset of token mode:
 *   token auth for writers plus anonymous reads on loopback or non-loopback hosts).
 * - Local mode is permitted ONLY on loopback hosts when token mode is not explicitly required.
 */
export function resolveAuthMode(options: {
  host?: string;
  requireToken?: boolean;
  publicRead?: boolean;
  authMode?: AuthMode;
}): AuthMode {
  if (options.publicRead || options.authMode === "public-read") return "public-read";
  if (options.requireToken) return "token";
  if (options.host !== undefined && !isLoopbackHost(options.host)) return "token";
  return options.authMode ?? "local";
}

/**
 * Resolves a valid Bearer token from the `Authorization` header without throwing.
 * Returns the actor id if a valid Bearer token is present, or `undefined` otherwise.
 */
export async function tryResolveBearerActor(
  request: Request,
  desk: Desk,
): Promise<string | undefined> {
  const auth = request.headers.get("authorization");
  if (auth === null || auth.trim() === "") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match?.[1]) return undefined;
  const actor = await desk.actors.resolveToken(match[1].trim());
  return actor === ANONYMOUS_ACL_ACTOR ? undefined : actor;
}

/**
 * Resolves the calling HTTP principal (actor or anonymous visitor), shared by REST and `/mcp`:
 * 1. `Authorization: Bearer <token>` always wins in all modes (ignoring `X-Loredesk-Actor`).
 *    Malformed or unknown tokens fail with `UNAUTHORIZED` (HTTP 401) — never silently downgraded.
 * 2. In `"public-read"` mode: missing `Authorization` resolves to `{ kind: "anonymous" }`;
 *    `X-Loredesk-Actor` is ignored and there is no fallback to `human:local`.
 * 3. In `"token"` mode: missing `Authorization` fails with `UNAUTHORIZED` (HTTP 401);
 *    `X-Loredesk-Actor` is ignored and there is no fallback to `human:local`.
 * 4. In `"local"` mode: `X-Loredesk-Actor` sets the actor; otherwise falls back to `defaultActor` (`human:local`).
 */
export async function resolveHttpPrincipal(
  request: Request,
  desk: Desk,
  options: string | ResolveHttpActorOptions = {},
): Promise<HttpPrincipal> {
  const authMode: AuthMode = typeof options === "string" ? "local" : (options.authMode ?? "local");
  const defaultActor =
    typeof options === "string" ? options : (options.defaultActor ?? DEFAULT_LOCAL_ACTOR);
  const resolveBearerToken = typeof options === "string" ? undefined : options.resolveBearerToken;
  const browserSessionSecret =
    typeof options === "string" ? undefined : options.browserSessionSecret;
  const rejectUnauthenticatedHuman =
    typeof options === "string" ? false : (options.rejectUnauthenticatedHuman ?? false);

  const auth = request.headers.get("authorization");
  if (auth !== null && auth.trim() !== "") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (!match?.[1]) {
      throw new LoredeskError("UNAUTHORIZED", "Authorization header must use Bearer token");
    }
    const rawToken = match[1].trim();
    const actor = await desk.actors.resolveToken(rawToken);
    if (actor && actor !== ANONYMOUS_ACL_ACTOR) {
      return { kind: "actor", actor, authenticated: true };
    }
    if (resolveBearerToken !== undefined) {
      const resolved = await resolveBearerToken(rawToken, request);
      if (resolved !== undefined) {
        const candidate = resolved.actor.trim();
        if (candidate !== "" && candidate !== ANONYMOUS_ACL_ACTOR) {
          let parsedActorId: string;
          try {
            parsedActorId = parseActorId(candidate).id;
          } catch {
            throw new LoredeskError("UNAUTHORIZED", "Invalid bearer token");
          }
          if (parsedActorId !== ANONYMOUS_ACL_ACTOR) {
            return {
              kind: "actor",
              actor: parsedActorId,
              authenticated: true,
              ...(resolved.scopes !== undefined ? { scopes: resolved.scopes } : {}),
            };
          }
        }
      }
    }
    throw new LoredeskError("UNAUTHORIZED", "Invalid bearer token");
  }

  if (authMode === "public-read") {
    return { kind: "anonymous" };
  }

  if (authMode === "token") {
    throw new LoredeskError(
      "UNAUTHORIZED",
      "Bearer token required. Pass 'Authorization: Bearer <token>' (run 'loredesk connect <actor> --url <base>' on the desk host).",
    );
  }

  const browserSession = hasValidBrowserSessionCookie(request, browserSessionSecret);

  const headerActor = request.headers.get(ACTOR_HEADER);
  if (headerActor !== null && headerActor.trim() !== "") {
    const parsed = parseActorId(headerActor.trim());
    if (rejectUnauthenticatedHuman && parsed.kind === "human") {
      throw new LoredeskError("UNAUTHORIZED", UNAUTHENTICATED_MCP_HUMAN_MESSAGE);
    }
    return {
      kind: "actor",
      actor: parsed.id,
      authenticated: false,
      ...(browserSession ? { browserSession: true } : {}),
    };
  }

  // ASSUMPTION: in local loopback mode, REST requests without Authorization or X-Loredesk-Actor
  // act as defaultActor ('human:local') so curl and the local web UI work without headers,
  // while /mcp overrides defaultActor to DEFAULT_MCP_ACTOR ('agent:local') and sets rejectUnauthenticatedHuman.
  const parsedDefault = parseActorId(defaultActor);
  if (rejectUnauthenticatedHuman && parsedDefault.kind === "human") {
    throw new LoredeskError("UNAUTHORIZED", UNAUTHENTICATED_MCP_HUMAN_MESSAGE);
  }
  return {
    kind: "actor",
    actor: parsedDefault.id,
    authenticated: false,
    ...(browserSession ? { browserSession: true } : {}),
  };
}

/**
 * Resolves the calling actor id from HTTP headers.
 * In `"public-read"` mode without a Bearer token, throws `PUBLIC_READ_ONLY` (HTTP 403).
 */
export async function resolveHttpActor(
  request: Request,
  desk: Desk,
  options: string | ResolveHttpActorOptions = {},
): Promise<string> {
  const principal = await resolveHttpPrincipal(request, desk, options);
  if (principal.kind === "anonymous") {
    throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
  }
  return principal.actor;
}

/**
 * Resolves the effective `AclView` for an HTTP principal per D1:
 * - `null` for anonymous callers (anonymous `public-read` requests go through `PublicReadService`,
 *   which loads the reserved `agent:anonymous` ACL per request).
 * - `null` for unauthenticated local-mode principals (`X-Loredesk-Actor` / `human:local`).
 * - `null` when the authenticated actor has no ACL rows (fast path).
 * - Otherwise returns the authenticated actor's `AclView`.
 */
export async function resolvePrincipalAcl(
  principal: HttpPrincipal,
  desk: Desk,
): Promise<AclView | null> {
  if (principal.kind !== "actor" || !principal.authenticated) {
    return null;
  }
  return desk.acl.viewFor(principal.actor);
}
