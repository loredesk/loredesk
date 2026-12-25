import { type Desk, mapError } from "@loredesk/core";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  type AuthMode,
  DEFAULT_MCP_ACTOR,
  type HttpPrincipal,
  type ResolveBearerToken,
  resolveHttpPrincipal,
} from "../actor.js";
import { formatBearerChallenge } from "../oauth/cors.js";
import { createMcpServer } from "./server.js";

export interface McpHttpOptions {
  desk: Desk;
  defaultActor?: string;
  authMode?: AuthMode;
  version?: string;
  resolveBearerToken?: ResolveBearerToken;
  resourceMetadataUrl?: string;
  sleeperConfigured?: boolean;
  /** Explicit Web UI base URL (highest precedence for clickable task URLs). */
  uiBaseUrl?: string;
  /** Configured public base URL (may include a base path, e.g. `https://kb.example.com/desk`). */
  publicUrl?: string;
  /** Honor `X-Forwarded-Proto` / `X-Forwarded-Host` when resolving fallback request origin. */
  trustProxy?: boolean;
}

/**
 * Resolves the Web UI base URL for HTTP MCP tool responses:
 * 1. `options.uiBaseUrl` (if non-empty)
 * 2. `options.publicUrl` (preserving any base path)
 * 3. Incoming request origin (honoring `X-Forwarded-Proto` / `X-Forwarded-Host` when `trustProxy` is true)
 */
export function resolveMcpUiBaseUrl(
  request: Request,
  options: Pick<McpHttpOptions, "uiBaseUrl" | "publicUrl" | "trustProxy">,
): string {
  const explicitUi = options.uiBaseUrl?.trim();
  if (explicitUi) return explicitUi.replace(/\/+$/, "");

  const explicitPublic = options.publicUrl?.trim();
  if (explicitPublic) return explicitPublic.replace(/\/+$/, "");

  const parsed = new URL(request.url);
  if (options.trustProxy === true) {
    const forwardedProto = request.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === "http" || forwardedProto === "https") {
      parsed.protocol = `${forwardedProto}:`;
    }
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    if (forwardedHost && !/[/?#@\s]/.test(forwardedHost)) {
      parsed.host = forwardedHost;
    }
  }
  return parsed.origin;
}

/**
 * Stateless Streamable HTTP handler for `/mcp`, built on Web Standards so the
 * same Hono app runs on Node and any Fetch-compatible runtime.
 */
export async function handleMcpHttpRequest(
  request: Request,
  options: McpHttpOptions,
): Promise<Response> {
  let principal: HttpPrincipal;
  try {
    principal = await resolveHttpPrincipal(request, options.desk, {
      authMode: options.authMode ?? "local",
      defaultActor: options.defaultActor ?? DEFAULT_MCP_ACTOR,
      rejectUnauthenticatedHuman: true,
      ...(options.resolveBearerToken !== undefined
        ? { resolveBearerToken: options.resolveBearerToken }
        : {}),
    });
  } catch (error) {
    const mapped = mapError(error);
    const headers: Record<string, string> = {};
    if (mapped.status === 401) {
      headers["WWW-Authenticate"] = formatBearerChallenge(request, options.resourceMetadataUrl);
    }
    return Response.json(mapped.body, { status: mapped.status, headers });
  }

  const uiBaseUrl = resolveMcpUiBaseUrl(request, options);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  const server = createMcpServer(
    principal.kind === "anonymous"
      ? {
          desk: options.desk,
          anonymous: true,
          uiBaseUrl,
          ...(options.version !== undefined ? { version: options.version } : {}),
        }
      : {
          desk: options.desk,
          actor: principal.actor,
          authenticated: principal.authenticated,
          ...(principal.scopes !== undefined ? { scopes: principal.scopes } : {}),
          ...(options.sleeperConfigured !== undefined
            ? { sleeperConfigured: options.sleeperConfigured }
            : {}),
          uiBaseUrl,
          ...(options.version !== undefined ? { version: options.version } : {}),
        },
  );

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
