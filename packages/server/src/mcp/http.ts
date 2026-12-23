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

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  const server = createMcpServer(
    principal.kind === "anonymous"
      ? {
          desk: options.desk,
          anonymous: true,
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
          uiBaseUrl: new URL(request.url).origin,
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
