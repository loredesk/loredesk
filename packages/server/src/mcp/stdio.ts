import {
  type AgentWriteMode,
  type Clock,
  formatErrorEnvelope,
  parseActorId,
  type SleepConfig,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ACTOR_HEADER } from "../actor.js";
import { findRunningServerInfo } from "../discovery.js";
import { startNodeServer } from "../node-server.js";
import {
  createMcpServer,
  MCP_SERVER_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
} from "./server.js";

export interface McpProxyOptions {
  serverUrl: string;
  actor?: string;
  token?: string;
  version?: string;
}

export interface McpProxyHandle {
  readonly server: Server;
  close(): Promise<void>;
}

function tokenRequiredError(serverUrl: string, actor?: string): Error {
  const actorArg = actor ?? "<actor>";
  const baseUrl = serverUrl.replace(/\/+$/, "");
  return new Error(
    `This desk requires an actor token. Run 'loredesk connect ${actorArg} --url ${baseUrl}' on the desk host and pass --token or set LOREDESK_TOKEN.`,
  );
}

function invalidTokenError(serverUrl: string, actor?: string): Error {
  const actorArg = actor ?? "<actor>";
  const baseUrl = serverUrl.replace(/\/+$/, "");
  return new Error(
    `Authentication failed (401 Unauthorized): invalid or revoked actor token. Run 'loredesk connect ${actorArg} --url ${baseUrl} --rotate' on the desk host to issue a new token.`,
  );
}

function isUnauthorizedError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === 401 || code === "UNAUTHORIZED") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b401\b|\bUNAUTHORIZED\b|Unauthorized/i.test(message);
}

/**
 * Creates a local MCP Server that forwards all tool calls to a running Loredesk
 * HTTP server over Streamable HTTP (`/mcp`), so stdio agents never open SQLite directly.
 */
export async function createMcpProxyServer(options: McpProxyOptions): Promise<McpProxyHandle> {
  const token = options.token?.trim() || undefined;
  const actor =
    options.actor !== undefined && options.actor.trim() !== ""
      ? parseActorId(options.actor).id
      : undefined;

  if (token === undefined && actor === undefined) {
    throw new Error("Missing actor: pass --as agent:<name> (or set LOREDESK_AS)");
  }
  if (token === undefined && actor !== undefined && parseActorId(actor).kind === "human") {
    throw tokenRequiredError(options.serverUrl, actor);
  }

  const baseUrl = options.serverUrl.replace(/\/+$/, "");
  const mcpUrl = new URL(`${baseUrl}/mcp`);

  const headers: Record<string, string> = {};
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  } else if (actor !== undefined) {
    headers[ACTOR_HEADER] = actor;
  }

  const clientTransport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: { headers },
  });
  const client = new Client({
    name: `${MCP_SERVER_NAME}-stdio-proxy`,
    version: options.version ?? MCP_SERVER_VERSION,
  });
  try {
    await client.connect(clientTransport);
  } catch (error) {
    if (isUnauthorizedError(error)) {
      throw token === undefined
        ? tokenRequiredError(options.serverUrl, actor)
        : invalidTokenError(options.serverUrl, actor);
    }
    throw error;
  }

  const server = new Server(
    { name: MCP_SERVER_NAME, version: options.version ?? MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: MCP_SERVER_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const result = await client.listTools();
    return { tools: result.tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await client.callTool({
        name: request.params.name,
        arguments: request.params.arguments ?? {},
      });
      return result;
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(formatErrorEnvelope(error)) }],
      };
    }
  });

  return {
    server,
    async close() {
      await server.close();
      await client.close();
    },
  };
}

export interface StartStdioMcpOptions {
  /** Actor id (required in local mode without a bearer token; optional when using `--token`). */
  actor?: string;
  dbPath?: string;
  /** Explicit server URL; when set, always proxies and never opens SQLite. */
  url?: string;
  /** Default HTTP port to probe for an already-running server (default 4747). */
  port?: number;
  token?: string;
  /** Require Bearer token auth (fails without a token; embedded HTTP server runs in token mode). */
  requireToken?: boolean;
  /** Enable public read-only mode on the embedded HTTP server (still requires a token for the MCP actor). */
  publicRead?: boolean;
  /** Anonymous requests-per-minute limit when `publicRead` is enabled. */
  publicRateLimit?: number;
  agentWrites?: AgentWriteMode;
  clock?: Clock;
  /** Optional sleep trigger and guardrail settings for embedded stdio mode. */
  sleep?: SleepConfig;
  /** Optional scheduler tick interval override in milliseconds for embedded stdio mode. */
  schedulerTickMs?: number;
  /** Override transport (for in-memory tests). Defaults to StdioServerTransport. */
  transport?: Transport;
  /** Optional stderr writer for startup warnings (defaults to `process.stderr.write`). */
  stderr?: (text: string) => void;
  /** Optional explicit Web UI base URL for clickable task links in embedded stdio mode. */
  uiBaseUrl?: string;
}

export interface StdioMcpHandle {
  readonly mode: "proxy" | "embedded";
  readonly serverUrl: string;
  close(): Promise<void>;
}

/**
 * Starts Loredesk MCP over stdio using single-writer discovery:
 * - If a server is already running for this database (or `--url` is given),
 *   proxies to it over HTTP without opening SQLite.
 * - If the target server requires token auth (or `requireToken` is set) and no token was given,
 *   fails immediately with an actionable message instead of relying on `X-Loredesk-Actor`.
 * - Otherwise starts an embedded local HTTP server on 127.0.0.1:0 so subsequent
 *   `loredesk mcp` processes proxy to it instead of contending on the SQLite lock.
 *   When a token is provided, resolves the actor from the token (and fails if `--as` disagrees).
 */
export async function startStdioMcp(options: StartStdioMcpOptions): Promise<StdioMcpHandle> {
  const token = options.token?.trim() || undefined;
  const actor =
    options.actor !== undefined && options.actor.trim() !== ""
      ? parseActorId(options.actor).id
      : undefined;
  const requireToken = options.requireToken ?? false;
  const publicRead = options.publicRead ?? false;
  const dbPath = options.dbPath ?? "./lore.db";
  const transport = options.transport ?? new StdioServerTransport();

  const running = await findRunningServerInfo({
    ...(options.url !== undefined ? { url: options.url } : { dbPath }),
    ...(options.port !== undefined ? { port: options.port } : {}),
  });

  if (options.url !== undefined && running === undefined) {
    throw new Error(`No Loredesk server reachable at ${options.url}`);
  }

  if (running !== undefined) {
    if (
      (running.auth === "token" || running.auth === "public-read" || requireToken || publicRead) &&
      token === undefined
    ) {
      throw tokenRequiredError(running.url, actor);
    }
    if (token === undefined && actor === undefined) {
      throw new Error("Missing actor: pass --as agent:<name> (or set LOREDESK_AS)");
    }
    if (token === undefined && actor !== undefined && parseActorId(actor).kind === "human") {
      throw tokenRequiredError(running.url, actor);
    }
    const proxy = await createMcpProxyServer({
      serverUrl: running.url,
      ...(actor !== undefined ? { actor } : {}),
      ...(token !== undefined ? { token } : {}),
    });
    await proxy.server.connect(transport);
    return {
      mode: "proxy",
      serverUrl: running.url,
      close: () => proxy.close(),
    };
  }

  const localHintUrl = `http://127.0.0.1:${options.port ?? 4747}`;
  if ((requireToken || publicRead) && token === undefined) {
    throw tokenRequiredError(localHintUrl, actor);
  }
  if (token === undefined && actor === undefined) {
    throw new Error("Missing actor: pass --as agent:<name> (or set LOREDESK_AS)");
  }
  if (token === undefined && actor !== undefined && parseActorId(actor).kind === "human") {
    throw tokenRequiredError(localHintUrl, actor);
  }

  const embedded = await startNodeServer({
    dbPath,
    host: "127.0.0.1",
    port: 0,
    ...(requireToken ? { requireToken: true } : {}),
    ...(publicRead ? { publicRead: true } : {}),
    ...(options.publicRateLimit !== undefined ? { publicRateLimit: options.publicRateLimit } : {}),
    ...(options.agentWrites !== undefined ? { agentWrites: options.agentWrites } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.schedulerTickMs !== undefined ? { schedulerTickMs: options.schedulerTickMs } : {}),
    ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
  });

  let effectiveActor: string;
  let server: ReturnType<typeof createMcpServer>;
  try {
    if (token !== undefined) {
      const resolvedActor = await embedded.desk.actors.resolveToken(token);
      if (!resolvedActor) {
        throw invalidTokenError(localHintUrl, actor);
      }
      if (actor !== undefined && actor !== resolvedActor) {
        throw new Error(
          `Actor mismatch: --as '${actor}' does not match the provided token's actor '${resolvedActor}'. Omit --as or pass a token for '${actor}'.`,
        );
      }
      effectiveActor = resolvedActor;
    } else {
      if (actor === undefined) {
        throw new Error("Missing actor: pass --as agent:<name> (or set LOREDESK_AS)");
      }
      effectiveActor = actor;
    }

    const resolvedUiBaseUrl =
      options.uiBaseUrl?.trim() ||
      process.env.LOREDESK_PUBLIC_URL?.trim() ||
      process.env.LOREDESK_URL?.trim() ||
      undefined;

    server = createMcpServer({
      desk: embedded.desk,
      actor: effectiveActor,
      authenticated: token !== undefined,
      ...(resolvedUiBaseUrl !== undefined ? { uiBaseUrl: resolvedUiBaseUrl } : {}),
    });
    await server.connect(transport);
  } catch (error) {
    await embedded.close();
    throw error;
  }

  let closed = false;
  return {
    mode: "embedded",
    serverUrl: embedded.url,
    async close() {
      if (closed) return;
      closed = true;
      await server.close();
      await embedded.close();
    },
  };
}
