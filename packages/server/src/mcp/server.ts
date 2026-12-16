import { type Desk, formatErrorEnvelope, generateMcpTools, parseActorId } from "@loredesk/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callTool } from "./dispatch.js";

export const MCP_SERVER_NAME = "loredesk";
export const MCP_SERVER_VERSION = "0.1.0";
export const MCP_SERVER_INSTRUCTIONS =
  "Start every session with `orient` to load desk context, active tasks, and your inbox. " +
  "Call `task_claim` before working on a task, and update its status when done. " +
  "To ask a human a question, create a blocking task assigned to them with `task_create` and pick up their answer from `inbox` once unblocked.";

export interface CreateMcpServerOptions {
  desk: Desk;
  actor: string;
  version?: string;
}

/**
 * Creates a low-level MCP Server wired directly to the contracts in @loredesk/core.
 * Tool list and JSON Schemas are generated from TOOL_CONTRACTS with zero duplication.
 */
export function createMcpServer(options: CreateMcpServerOptions): Server {
  const actor = parseActorId(options.actor).id;
  const server = new Server(
    { name: MCP_SERVER_NAME, version: options.version ?? MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: MCP_SERVER_INSTRUCTIONS },
  );

  const tools = generateMcpTools();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await callTool(
        options.desk,
        actor,
        request.params.name,
        request.params.arguments,
      );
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
