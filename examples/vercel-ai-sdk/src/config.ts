export interface LoredeskConfig {
  baseUrl: string;
  mcpUrl: string;
  headers: Record<string, string>;
  actor: string;
  model: string;
  topic: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoredeskConfig {
  const baseUrl = (env.LOREDESK_URL?.trim() || "http://127.0.0.1:4747").replace(/\/+$/, "");
  const token = env.LOREDESK_TOKEN?.trim();
  const actor = env.LOREDESK_ACTOR?.trim() || "agent:vercel-ai-sdk";
  const headers: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : { "X-Loredesk-Actor": actor };

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    headers,
    actor,
    model: env.LOREDESK_MODEL?.trim() || "openai/gpt-5",
    topic: env.LOREDESK_TOPIC?.trim() || "pricing",
  };
}
