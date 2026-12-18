export type CorsConfig =
  | { readonly mode: "wildcard" }
  | { readonly mode: "disabled" }
  | { readonly mode: "allowlist"; readonly origins: ReadonlySet<string> };

export const CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
export const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID";
export const CORS_EXPOSE_HEADERS = "Mcp-Session-Id, WWW-Authenticate";
const CORS_MAX_AGE = "86400";

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Returns true when the incoming request arrived over HTTPS.
 * `X-Forwarded-Proto: https` is honored ONLY when `trustProxy` is `true`.
 */
export function isHttpsRequest(
  request: Request,
  options?: { readonly trustProxy?: boolean },
): boolean {
  const url = new URL(request.url);
  if (url.protocol === "https:") {
    return true;
  }
  if (!options?.trustProxy) {
    return false;
  }
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (!forwardedProto) {
    return false;
  }
  const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
  return firstProto === "https";
}

/**
 * Parses `corsOrigins` option:
 * - `undefined` or blank string -> `wildcard` (`*`, safe for Bearer-token remote MCP without credentials)
 * - `"none"` or empty array `[]` -> `disabled`
 * - `"*"` (or array containing `"*"`) -> `wildcard`
 * - Comma-separated origin URLs or array of origin URLs -> strict `allowlist` (no blind reflection)
 */
export function parseCorsOrigins(
  raw: string | readonly string[] | undefined,
): CorsConfig | "invalid" {
  if (raw === undefined) {
    return { mode: "wildcard" };
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "*") {
      return { mode: "wildcard" };
    }
    if (trimmed.toLowerCase() === "none") {
      return { mode: "disabled" };
    }
    const entries = trimmed
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (entries.length === 0 || entries.includes("*")) {
      return { mode: "wildcard" };
    }
    const origins = new Set<string>();
    for (const entry of entries) {
      const normalized = normalizeOrigin(entry);
      if (normalized === null) {
        return "invalid";
      }
      origins.add(normalized);
    }
    return { mode: "allowlist", origins };
  }

  if (raw.length === 0) {
    return { mode: "disabled" };
  }
  if (raw.some((entry) => entry.trim() === "*")) {
    return { mode: "wildcard" };
  }
  const origins = new Set<string>();
  for (const entry of raw) {
    const normalized = normalizeOrigin(entry);
    if (normalized === null) {
      return "invalid";
    }
    origins.add(normalized);
  }
  return { mode: "allowlist", origins };
}

function appendVaryOrigin(headers: Headers): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("Vary", "Origin");
    return;
  }
  const parts = existing
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (!parts.includes("origin")) {
    headers.set("Vary", `${existing}, Origin`);
  }
}

function resolveAllowedOrigin(
  requestOrigin: string | null,
  config: CorsConfig,
): { allowOrigin?: string; disallowed: boolean; addVary: boolean } {
  if (config.mode === "disabled") {
    return { disallowed: false, addVary: false };
  }
  if (config.mode === "wildcard") {
    return { allowOrigin: "*", disallowed: false, addVary: requestOrigin !== null };
  }
  if (requestOrigin === null) {
    return { disallowed: false, addVary: true };
  }
  const normalized = normalizeOrigin(requestOrigin);
  if (normalized !== null && config.origins.has(normalized)) {
    return { allowOrigin: requestOrigin, disallowed: false, addVary: true };
  }
  return { disallowed: true, addVary: true };
}

/** Handles CORS `OPTIONS` preflight requests before authentication and database access. */
export function handleCorsPreflight(request: Request, config: CorsConfig): Response {
  const requestOrigin = request.headers.get("origin");
  const decision = resolveAllowedOrigin(requestOrigin, config);

  if (decision.disallowed) {
    const headers = new Headers();
    appendVaryOrigin(headers);
    return Response.json(
      {
        error: {
          code: "FORBIDDEN",
          message: "Origin is not allowed by CORS policy.",
        },
      },
      { status: 403, headers },
    );
  }

  const headers = new Headers();
  if (decision.allowOrigin !== undefined) {
    headers.set("Access-Control-Allow-Origin", decision.allowOrigin);
    headers.set("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
    headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
    headers.set("Access-Control-Max-Age", CORS_MAX_AGE);
  }
  if (decision.addVary) {
    appendVaryOrigin(headers);
  }
  return new Response(null, { status: 204, headers });
}

/**
 * Formats an RFC 6750 / RFC 9728 `WWW-Authenticate: Bearer` challenge header for HTTP 401 responses.
 */
export function formatBearerChallenge(request: Request, resourceMetadataUrl?: string): string {
  const parts = ['realm="loredesk"'];
  const auth = request.headers.get("authorization");
  if (auth !== null && auth.trim() !== "") {
    parts.push('error="invalid_token"');
  }
  if (resourceMetadataUrl !== undefined && resourceMetadataUrl.trim() !== "") {
    const escaped = resourceMetadataUrl.trim().replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    parts.push(`resource_metadata="${escaped}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

/**
 * Attaches CORS response headers and RFC 6750 / RFC 9728 `WWW-Authenticate: Bearer` (on 401)
 * to any outgoing HTTP response, including error responses.
 */
export function applyCorsResponseHeaders(
  request: Request,
  response: Response,
  config: CorsConfig,
  resourceMetadataUrl?: string,
): Response {
  const headers = new Headers(response.headers);
  const decision = resolveAllowedOrigin(request.headers.get("origin"), config);

  if (decision.allowOrigin !== undefined) {
    headers.set("Access-Control-Allow-Origin", decision.allowOrigin);
    headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
  }
  if (decision.addVary) {
    appendVaryOrigin(headers);
  }

  if (response.status === 401 && !headers.has("www-authenticate")) {
    headers.set("WWW-Authenticate", formatBearerChallenge(request, resourceMetadataUrl));
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
