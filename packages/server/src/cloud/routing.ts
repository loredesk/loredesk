/**
 * Strict DNS-safe desk slug validation: 1–63 lowercase ASCII letters, digits, or hyphens,
 * starting and ending with an alphanumeric character.
 */
export const DESK_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const CLOUD_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const DESK_PATH_RE = /^\/desks(?:\/([^/]*)(.*))?$/;
const WELL_KNOWN_PR_DESK_RE = /^\/\.well-known\/oauth-protected-resource\/desks(?:\/([^/]*)(.*))?$/;
const WELL_KNOWN_AS_DESK_RE =
  /^\/\.well-known\/oauth-authorization-server\/desks(?:\/([^/]*)(.*))?$/;

export type CloudDeskRouteResult =
  | {
      readonly kind: "desk";
      readonly deskSlug: string;
      readonly source: "subdomain" | "path" | "both";
      readonly rewrittenRequest: Request;
    }
  | { readonly kind: "none" }
  | {
      readonly kind: "error";
      readonly status: 400 | 404;
      readonly code: "BAD_REQUEST" | "NOT_FOUND";
      readonly message: string;
    };

/** Returns true when `value` is a valid lowercase DNS-safe desk slug. */
export function isValidDeskSlug(value: string): boolean {
  return DESK_SLUG_RE.test(value);
}

/** Validates `value` as a desk slug and returns it, or `null` when invalid. */
export function parseDeskSlug(value: string): string | null {
  return DESK_SLUG_RE.test(value) ? value : null;
}

/**
 * Normalizes a configured Cloud base domain (e.g. `cloud.loredesk.dev`).
 * Returns `undefined` when unset/empty, or `"invalid"` when malformed.
 */
export function normalizeCloudDomain(raw: string | undefined): string | undefined | "invalid" {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  if (trimmed === "") return undefined;
  if (!CLOUD_DOMAIN_RE.test(trimmed)) return "invalid";
  return trimmed;
}

/**
 * Returns true when the incoming request arrived over HTTPS.
 * `X-Forwarded-Proto: https` is honored ONLY when `trustProxy` is `true`.
 */
export function isHttpsRequest(request: Request, options: { trustProxy: boolean }): boolean {
  const url = new URL(request.url);
  if (url.protocol === "https:") {
    return true;
  }
  if (!options.trustProxy) {
    return false;
  }
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (!forwardedProto) {
    return false;
  }
  const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
  return firstProto === "https";
}

function rewriteRequestPath(request: Request, newPathname: string): Request {
  const nextUrl = new URL(request.url);
  nextUrl.pathname = newPathname;
  return new Request(nextUrl, request);
}

/**
 * Resolves per-desk routing for hosted Cloud requests:
 * - Subdomain routing when `cloudDomain` is configured: `https://<desk-slug>.<cloud-domain>/mcp`
 *   (and `/api/v1/...`).
 * - Path-prefix routing: `/desks/<desk-slug>/mcp` (and `/desks/<desk-slug>/api/v1/...`),
 *   rewriting the pathname to strip `/desks/<desk-slug>`.
 *
 * Fails closed on invalid slugs, conflicting subdomain/path slugs, apex hosts without a
 * `/desks/<slug>` prefix, or unrecognized hosts when `cloudDomain` is configured.
 */
export function resolveCloudDeskRoute(
  request: Request,
  options: { cloudDomain?: string } = {},
): CloudDeskRouteResult {
  const url = new URL(request.url);
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const cloudDomain = options.cloudDomain;

  let subdomainSlug: string | undefined;
  if (cloudDomain !== undefined) {
    if (hostname === cloudDomain) {
      // Apex host: allowed only when a valid /desks/<slug>/... prefix is present.
    } else if (hostname.endsWith(`.${cloudDomain}`)) {
      const sub = hostname.slice(0, -(cloudDomain.length + 1));
      if (sub.includes(".") || !isValidDeskSlug(sub)) {
        return {
          kind: "error",
          status: 400,
          code: "BAD_REQUEST",
          message: "Invalid desk subdomain.",
        };
      }
      subdomainSlug = sub;
    } else {
      return {
        kind: "error",
        status: 404,
        code: "NOT_FOUND",
        message: "Unknown Cloud host.",
      };
    }
  }

  let pathSlug: string | undefined;
  let rewrittenPathname: string | undefined;
  const pathMatch = DESK_PATH_RE.exec(url.pathname);
  const wellKnownPrMatch = pathMatch ? null : WELL_KNOWN_PR_DESK_RE.exec(url.pathname);
  const wellKnownAsMatch =
    pathMatch || wellKnownPrMatch ? null : WELL_KNOWN_AS_DESK_RE.exec(url.pathname);

  if (pathMatch) {
    const rawSegment = pathMatch[1] ?? "";
    const remainder = pathMatch[2] ?? "";
    if (rawSegment === "" || !isValidDeskSlug(rawSegment)) {
      return {
        kind: "error",
        status: 400,
        code: "BAD_REQUEST",
        message: "Invalid or missing desk slug in path.",
      };
    }
    pathSlug = rawSegment;
    rewrittenPathname = remainder === "" ? "/" : remainder;
  } else if (wellKnownPrMatch) {
    const rawSegment = wellKnownPrMatch[1] ?? "";
    const remainder = wellKnownPrMatch[2] ?? "";
    if (rawSegment === "" || !isValidDeskSlug(rawSegment)) {
      return {
        kind: "error",
        status: 400,
        code: "BAD_REQUEST",
        message: "Invalid or missing desk slug in path.",
      };
    }
    if (remainder !== "" && remainder !== "/" && remainder !== "/mcp") {
      return {
        kind: "error",
        status: 404,
        code: "NOT_FOUND",
        message: "Unknown OAuth protected-resource metadata path.",
      };
    }
    pathSlug = rawSegment;
    rewrittenPathname = "/.well-known/oauth-protected-resource";
  } else if (wellKnownAsMatch) {
    const rawSegment = wellKnownAsMatch[1] ?? "";
    const remainder = wellKnownAsMatch[2] ?? "";
    if (rawSegment === "" || !isValidDeskSlug(rawSegment)) {
      return {
        kind: "error",
        status: 400,
        code: "BAD_REQUEST",
        message: "Invalid or missing desk slug in path.",
      };
    }
    if (remainder !== "" && remainder !== "/") {
      return {
        kind: "error",
        status: 404,
        code: "NOT_FOUND",
        message: "Unknown OAuth authorization-server metadata path.",
      };
    }
    pathSlug = rawSegment;
    rewrittenPathname = "/.well-known/oauth-authorization-server";
  }

  if (subdomainSlug !== undefined && pathSlug !== undefined) {
    if (subdomainSlug !== pathSlug) {
      return {
        kind: "error",
        status: 400,
        code: "BAD_REQUEST",
        message: "Conflicting desk slugs in subdomain and path.",
      };
    }
    return {
      kind: "desk",
      deskSlug: subdomainSlug,
      source: "both",
      rewrittenRequest: rewriteRequestPath(request, rewrittenPathname ?? "/"),
    };
  }

  if (pathSlug !== undefined) {
    return {
      kind: "desk",
      deskSlug: pathSlug,
      source: "path",
      rewrittenRequest: rewriteRequestPath(request, rewrittenPathname ?? "/"),
    };
  }

  if (subdomainSlug !== undefined) {
    return {
      kind: "desk",
      deskSlug: subdomainSlug,
      source: "subdomain",
      rewrittenRequest: request,
    };
  }

  if (cloudDomain !== undefined) {
    return {
      kind: "error",
      status: 404,
      code: "NOT_FOUND",
      message:
        "Desk route required (use https://<desk-slug>.<domain>/... or /desks/<desk-slug>/...).",
    };
  }

  return { kind: "none" };
}
