import { Agent, MCPServerStreamableHttp, run } from "@openai/agents";
import { loadConfig } from "./config.ts";

const config = loadConfig();

const INSTRUCTIONS = [
  "You are a Loredesk desk assistant connected over Streamable HTTP MCP.",
  "Follow this workflow:",
  "1. Start by calling orient to see desk sections, recent changes, and assigned open tasks.",
  "2. Check inbox or task_list (and call task_claim if a ready task is assigned to you).",
  "3. Use search to find relevant knowledge concepts, then call read on the top hit(s).",
  '4. Use write to create or update a note under notes/<slug> with type "note" summarizing what you found.',
  "   Always supply expected_version when updating an existing concept.",
].join("\n");

const server = new MCPServerStreamableHttp({
  url: config.mcpUrl,
  name: "loredesk",
  requestInit: {
    headers: config.headers,
  },
});

await server.connect();

try {
  const slug =
    config.topic
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "summary";

  const agent = new Agent({
    name: "Loredesk Assistant",
    instructions: INSTRUCTIONS,
    mcpServers: [server],
    ...(config.model ? { model: config.model } : {}),
  });

  const result = await run(
    agent,
    [
      `Call orient, inspect open tasks via task_list, search for "${config.topic}",`,
      "read any matching concepts, and write a concise summary concept at",
      `notes/${slug}-summary with type "note".`,
    ].join(" "),
  );

  console.log(String(result.finalOutput ?? ""));
} finally {
  await server.close();
}
