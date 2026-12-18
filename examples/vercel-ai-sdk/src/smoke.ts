import assert from "node:assert/strict";
import { type CallToolResult, createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { loadConfig } from "./config.ts";

interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}

interface OrientOutput {
  actor: string;
  sections: { path: string; concepts: number; description?: string }[];
  inbox_cursor: number;
}

interface ReadOutput {
  concepts: { id: string; type: string; title?: string; body: string; version: number }[];
  missing: string[];
}

interface WriteOutput {
  id: string;
  version: number;
  status: string;
  broken_links: string[];
}

interface SearchOutput {
  hits: { id: string; type: string; title?: string; snippet: string; score: number }[];
}

function parseToolResult<T>(toolName: string, result: CallToolResult): T {
  const content = "content" in result && Array.isArray(result.content) ? result.content : [];
  const textPart = content.find(
    (part: unknown): part is { type: "text"; text: string } =>
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string",
  );
  assert.ok(textPart, `${toolName} returned no text content: ${JSON.stringify(result)}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(textPart.text);
  } catch (error) {
    throw new Error(`${toolName} returned non-JSON text (${String(error)}): ${textPart.text}`);
  }

  const isError = "isError" in result && result.isError === true;
  const envelope = parsed as Partial<ErrorEnvelope>;
  if (isError || (envelope.error && typeof envelope.error.code === "string")) {
    const code = envelope.error?.code ?? "MCP_ERROR";
    const message = envelope.error?.message ?? textPart.text;
    throw new Error(`${toolName} failed (${code}): ${message}`);
  }

  return parsed as T;
}

async function callJsonTool<T>(
  client: MCPClient,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  return parseToolResult<T>(name, result);
}

const config = loadConfig();
const mcpClient = await createMCPClient({
  transport: {
    type: "http",
    url: config.mcpUrl,
    headers: config.headers,
  },
});

try {
  const { tools: listed } = await mcpClient.listTools();
  const names = new Set(listed.map((tool) => tool.name));
  for (const required of ["orient", "search", "read", "write"]) {
    assert.ok(names.has(required), `Missing required MCP tool: ${required}`);
  }

  const aiTools = await mcpClient.tools();
  for (const required of ["orient", "search", "read", "write"]) {
    assert.ok(required in aiTools, `Missing AI SDK tool wrapper: ${required}`);
  }

  const oriented = await callJsonTool<OrientOutput>(mcpClient, "orient", {});
  assert.equal(typeof oriented.actor, "string");
  assert.ok(Array.isArray(oriented.sections));

  const conceptId = "notes/vercel-ai-sdk-smoke";
  const existing = await callJsonTool<ReadOutput>(mcpClient, "read", { ids: [conceptId] });
  const priorVersion = existing.concepts[0]?.version;

  const firstWrite = await callJsonTool<WriteOutput>(mcpClient, "write", {
    id: conceptId,
    type: "note",
    title: "Vercel AI SDK smoke note",
    body: "Initial smoke check written via @ai-sdk/mcp.",
    ...(priorVersion !== undefined ? { expected_version: priorVersion } : {}),
  });
  assert.equal(firstWrite.id, conceptId);
  assert.equal(firstWrite.version, (priorVersion ?? 0) + 1);

  const updatedWrite = await callJsonTool<WriteOutput>(mcpClient, "write", {
    id: conceptId,
    type: "note",
    title: "Vercel AI SDK smoke note",
    body: "Updated smoke check verified with expected_version via @ai-sdk/mcp.",
    expected_version: firstWrite.version,
  });
  assert.equal(updatedWrite.id, conceptId);
  assert.equal(updatedWrite.version, firstWrite.version + 1);

  const readBack = await callJsonTool<ReadOutput>(mcpClient, "read", { ids: [conceptId] });
  assert.equal(readBack.concepts.length, 1);
  assert.equal(readBack.concepts[0]?.version, updatedWrite.version);
  assert.match(readBack.concepts[0]?.body ?? "", /expected_version/);

  const searched = await callJsonTool<SearchOutput>(mcpClient, "search", {
    query: "vercel-ai-sdk-smoke",
  });
  assert.ok(
    searched.hits.some((hit) => hit.id === conceptId),
    `Expected ${conceptId} in search hits: ${JSON.stringify(searched)}`,
  );

  console.log("smoke ok");
} finally {
  await mcpClient.close();
}
