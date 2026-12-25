import {
  type Desk,
  formatErrorEnvelope,
  generateMcpTools,
  generateSleeperMcpTools,
  parseActorId,
} from "@loredesk/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callPublicReadTool, callTool } from "./dispatch.js";
import { MCP_SERVER_INSTRUCTIONS } from "./instructions.js";

export { MCP_SERVER_INSTRUCTIONS } from "./instructions.js";
export const MCP_SERVER_NAME = "loredesk";
export const MCP_SERVER_VERSION = "0.8.0";

export type CreateMcpServerOptions =
  | {
      desk: Desk;
      actor: string;
      /**
       * True when the actor identity came from a validated Bearer token (HTTP or stdio `--token`).
       * Controls whether path-prefix ACL is enforced per D1 (defaults to `false`).
       */
      authenticated?: boolean;
      /** Optional OAuth 2.1 granted scopes restricting tool execution (never elevates actor roles or ACL). */
      scopes?: readonly string[];
      /** Optional override for whether a sleep LLM runner/provider is configured. */
      sleeperConfigured?: boolean;
      /** Optional base URL used to build Web UI links (e.g. `task_propose_done`). */
      uiBaseUrl?: string;
      anonymous?: false;
      version?: string;
    }
  | {
      desk: Desk;
      anonymous: true;
      actor?: undefined;
      authenticated?: undefined;
      scopes?: undefined;
      /** Optional base URL used to build clickable Web UI links for tasks. */
      uiBaseUrl?: string;
      version?: string;
    };

/**
 * Creates a low-level MCP Server wired directly to the contracts in @loredesk/core.
 * Tool list and JSON Schemas are generated from TOOL_CONTRACTS with zero duplication.
 */
export function createMcpServer(options: CreateMcpServerOptions): Server {
  const actor = options.anonymous ? null : parseActorId(options.actor).id;
  const authenticated = options.anonymous ? false : (options.authenticated ?? false);
  const scopes = options.anonymous ? undefined : options.scopes;
  const sleeperConfigured = options.anonymous ? undefined : options.sleeperConfigured;
  const uiBaseUrl = options.uiBaseUrl;
  const server = new Server(
    { name: MCP_SERVER_NAME, version: options.version ?? MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: MCP_SERVER_INSTRUCTIONS },
  );

  const standardTools = generateMcpTools();
  const sleeperTools = generateSleeperMcpTools();

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (actor !== null && (await options.desk.actors.hasRole(actor, "sleeper"))) {
      return { tools: [...standardTools, ...sleeperTools] };
    }
    return { tools: standardTools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result =
        actor === null
          ? await callPublicReadTool(options.desk, request.params.name, request.params.arguments, {
              ...(uiBaseUrl !== undefined ? { uiBaseUrl } : {}),
            })
          : await callTool(options.desk, actor, request.params.name, request.params.arguments, {
              authenticated,
              ...(scopes !== undefined ? { scopes } : {}),
              ...(sleeperConfigured !== undefined ? { sleeperConfigured } : {}),
              ...(uiBaseUrl !== undefined ? { uiBaseUrl } : {}),
            });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    } catch (error) {
      const envelope = formatErrorEnvelope(error);
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(envelope) }],
      };
    }
  });

  return server;
}
