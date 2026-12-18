import assert from "node:assert/strict";
import { MCPServerStreamableHttp } from "@openai/agents";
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

async function callJsonTool<T>(
  server: MCPServerStreamableHttp,
  toolName: string,
  args: Record<string, unknown>,
): Promise<T> {
  // Use callToolResult so we preserve MCP's isError flag alongside content[0].text
  // (callTool() delegates to callToolResult() and returns only .content).
  const result = await server.callToolResult(toolName, args);
  const textPart = result.content.find(
    (part): part is { type: "text"; text: string } =>
      part.type === "text" && typeof part.text === "string",
  );
  assert.ok(textPart, `${toolName} returned no text content: ${JSON.stringify(result)}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(textPart.text);
  } catch (error) {
    throw new Error(`${toolName} returned non-JSON text (${String(error)}): ${textPart.text}`);
  }

  const envelope = parsed as Partial<ErrorEnvelope>;
  if (result.isError || (envelope.error && typeof envelope.error.code === "string")) {
    const code = envelope.error?.code ?? "MCP_ERROR";
    const message = envelope.error?.message ?? textPart.text;
    throw new Error(`${toolName} failed (${code}): ${message}`);
  }

  return parsed as T;
}

const config = loadConfig();
const server = new MCPServerStreamableHttp({
  url: config.mcpUrl,
  name: "loredesk",
  requestInit: {
    headers: config.headers,
  },
});

await server.connect();

try {
  const listed = await server.listTools();
  const names = new Set(listed.map((tool) => tool.name));
  for (const required of ["orient", "search", "read", "write"]) {
    assert.ok(names.has(required), `Missing required MCP tool: ${required}`);
  }

  const oriented = await callJsonTool<OrientOutput>(server, "orient", {});
  assert.equal(typeof oriented.actor, "string");
  assert.ok(Array.isArray(oriented.sections));

  const conceptId = "notes/openai-agents-smoke";
  const existing = await callJsonTool<ReadOutput>(server, "read", { ids: [conceptId] });
  const priorVersion = existing.concepts[0]?.version;

  const firstWrite = await callJsonTool<WriteOutput>(server, "write", {
    id: conceptId,
    type: "note",
    title: "OpenAI Agents SDK smoke note",
    body: "Initial smoke check written via @openai/agents MCPServerStreamableHttp.",
    ...(priorVersion !== undefined ? { expected_version: priorVersion } : {}),
  });
  assert.equal(firstWrite.id, conceptId);
  assert.equal(firstWrite.version, (priorVersion ?? 0) + 1);

  const updatedWrite = await callJsonTool<WriteOutput>(server, "write", {
    id: conceptId,
    type: "note",
    title: "OpenAI Agents SDK smoke note",
    body: "Updated smoke check verified with expected_version via @openai/agents.",
    expected_version: firstWrite.version,
  });
  assert.equal(updatedWrite.id, conceptId);
  assert.equal(updatedWrite.version, firstWrite.version + 1);

  const readBack = await callJsonTool<ReadOutput>(server, "read", { ids: [conceptId] });
  assert.equal(readBack.concepts.length, 1);
  assert.equal(readBack.concepts[0]?.version, updatedWrite.version);
  assert.match(readBack.concepts[0]?.body ?? "", /expected_version/);

  const searched = await callJsonTool<SearchOutput>(server, "search", {
    query: "openai-agents-smoke",
  });
  assert.ok(
    searched.hits.some((hit) => hit.id === conceptId),
    `Expected ${conceptId} in search hits: ${JSON.stringify(searched)}`,
  );

  console.log("smoke ok");
} finally {
  await server.close();
}
