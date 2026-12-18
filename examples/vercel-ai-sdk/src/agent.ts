import { createMCPClient } from "@ai-sdk/mcp";
import { generateText, isStepCount } from "ai";
import { loadConfig } from "./config.ts";

const config = loadConfig();

const SYSTEM_PROMPT = [
  "You are a research assistant connected to a Loredesk knowledge desk over MCP.",
  "Always follow this workflow:",
  "1. Call orient first to inspect desk sections, recent changes, and open tasks.",
  "2. Optionally inspect task_list or inbox (and task_claim if a ready task is assigned to you).",
  "3. Call search to find relevant knowledge concepts, then call read on the best hit(s).",
  '4. Call write to save a concise summary concept under notes/<slug> with type "note".',
  "   Include expected_version when updating an existing concept.",
].join("\n");

const mcpClient = await createMCPClient({
  transport: {
    type: "http",
    url: config.mcpUrl,
    headers: config.headers,
  },
});

try {
  const tools = await mcpClient.tools();
  const slug =
    config.topic
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "summary";

  const result = await generateText({
    model: config.model,
    tools,
    stopWhen: isStepCount(12),
    system: SYSTEM_PROMPT,
    prompt: [
      `Orient yourself on the desk, check open tasks via task_list, search for "${config.topic}",`,
      "read the most relevant concept(s) if any hits exist, and write a summary note",
      `at notes/${slug}-summary with type "note" summarizing what you found.`,
    ].join(" "),
  });

  console.log(result.text);
} finally {
  await mcpClient.close();
}
