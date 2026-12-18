export interface LoredeskConfig {
  baseUrl: string;
  mcpUrl: string;
  headers: Record<string, string>;
  actor: string;
  model?: string;
  topic: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoredeskConfig {
  const baseUrl = (env.LOREDESK_URL?.trim() || "http://127.0.0.1:4747").replace(/\/+$/, "");
  const token = env.LOREDESK_TOKEN?.trim();
  const actor = env.LOREDESK_ACTOR?.trim() || "agent:openai-agents";
  const headers: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : { "X-Loredesk-Actor": actor };
  const model = env.LOREDESK_MODEL?.trim();

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    headers,
    actor,
    ...(model ? { model } : {}),
    topic: env.LOREDESK_TOPIC?.trim() || "pricing",
  };
}
