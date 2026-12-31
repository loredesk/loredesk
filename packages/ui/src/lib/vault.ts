import type {
  AutoSleepInterval,
  SleepProviderPreset,
  VaultCredentialsResponse,
  VaultEmbeddingsApiCredential,
  VaultKeyBackendKind,
  VaultSleepLlmCredential,
  VaultStatus,
  VaultWebhookChannel,
  VaultWebhooksCredential,
} from "./types.js";

export interface SleepProviderPresetConfig {
  id: SleepProviderPreset;
  label: string;
  baseUrl: string;
  model: string;
  baseUrlPlaceholder: string;
  modelPlaceholder: string;
  requiresSecret: boolean;
  secretOptional?: boolean;
  placeholder: string;
  helper: string;
}

export const SLEEP_PROVIDER_ORDER: readonly SleepProviderPreset[] = [
  "ollama",
  "openai",
  "anthropic",
  "custom",
] as const;

export const SLEEP_PROVIDER_PRESETS: Readonly<
  Record<SleepProviderPreset, SleepProviderPresetConfig>
> = {
  ollama: {
    id: "ollama",
    label: "Ollama (Local)",
    baseUrl: "http://localhost:11434/v1",
    model: "llama3.1",
    baseUrlPlaceholder: "http://localhost:11434/v1",
    modelPlaceholder: "llama3.1",
    requiresSecret: false,
    placeholder: "",
    helper: "Runs 100% offline — no API key required.",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    modelPlaceholder: "gpt-4o-mini",
    requiresSecret: true,
    placeholder: "sk-...",
    helper: "Encrypted locally outside lore.db · never returned to the browser.",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-3-5-haiku-latest",
    baseUrlPlaceholder: "https://api.anthropic.com/v1",
    modelPlaceholder: "claude-3-5-haiku-latest",
    requiresSecret: true,
    placeholder: "sk-ant-...",
    helper: "Encrypted locally outside lore.db · never returned to the browser.",
  },
  custom: {
    id: "custom",
    label: "Custom",
    baseUrl: "",
    model: "",
    baseUrlPlaceholder: "https://your-endpoint.local/v1",
    modelPlaceholder: "model-name",
    requiresSecret: false,
    secretOptional: true,
    placeholder: "Optional Bearer token",
    helper: "Any OpenAI-compatible endpoint (LM Studio, vLLM, OpenRouter, LiteLLM).",
  },
};

export interface AutoSleepOption {
  value: AutoSleepInterval;
  label: string;
}

export const AUTO_SLEEP_OPTIONS: readonly AutoSleepOption[] = [
  { value: "manual", label: "Manual only" },
  { value: "12h", label: "Every 12h" },
  { value: "24h", label: "Every 24h" },
  { value: "7d", label: "Every 7d" },
] as const;

export const DEFAULT_WEBHOOK_EVENT_OPTIONS: readonly string[] = [
  "sleep.due",
  "task.blocked",
  "task.created",
] as const;

export interface WebhookEventChoice {
  value: string;
  label: string;
}

export const WEBHOOK_EVENT_CHOICES: readonly WebhookEventChoice[] = [
  { value: "sleep.completed", label: "Morning brief ready" },
  { value: "task.escalated", label: "Human task escalated" },
  { value: "sleep.due", label: "Sleep due" },
  { value: "task.blocked", label: "Task blocked" },
  { value: "task.created", label: "Task created" },
] as const;

export const DEFAULT_SIMPLIFIED_WEBHOOK_EVENTS: readonly string[] = [
  "sleep.completed",
  "task.escalated",
] as const;

export function getSleepProviderPreset(provider: SleepProviderPreset): SleepProviderPresetConfig {
  return SLEEP_PROVIDER_PRESETS[provider];
}

export function shouldShowApiKeyField(provider: SleepProviderPreset): boolean {
  const preset = SLEEP_PROVIDER_PRESETS[provider];
  return preset.requiresSecret || preset.secretOptional === true;
}

export function formatProviderDisplayName(provider: string | null | undefined): string {
  switch ((provider ?? "").toLowerCase()) {
    case "ollama":
      return "Ollama";
    case "openai":
      return "OpenAI";
    case "anthropic":
      return "Anthropic";
    case "custom":
      return "Custom";
    default:
      return provider?.trim() ? provider : "Provider";
  }
}

export function formatAutoSleepLabel(interval: AutoSleepInterval | null | undefined): string {
  const match = AUTO_SLEEP_OPTIONS.find((opt) => opt.value === interval);
  return match ? match.label : "Manual only";
}

export function formatWebhookChannelLabel(channel: VaultWebhookChannel): string {
  switch (channel) {
    case "slack":
      return "Slack";
    case "discord":
      return "Discord";
    case "telegram":
      return "Telegram";
    case "ntfy":
      return "ntfy";
    case "email":
      return "Email";
    case "generic":
      return "Webhook";
  }
}

export type VaultBackendPillVariant = "success" | "accent" | "neutral";

export function vaultBackendPillVariant(backend: VaultKeyBackendKind): VaultBackendPillVariant {
  switch (backend) {
    case "macos-keychain":
    case "linux-secret-service":
      return "success";
    case "env-key":
      return "accent";
    case "keyfile-0600":
      return "neutral";
  }
}

export function vaultBackendShortName(status: VaultStatus | null): string {
  if (!status) return "local vault";
  switch (status.backend) {
    case "macos-keychain":
      return "macOS Keychain";
    case "linux-secret-service":
      return "Linux Secret Service";
    case "env-key":
      return "Env master key";
    case "keyfile-0600":
      return "0600 keyfile";
  }
}

export function vaultBackendDetailDescription(status: VaultStatus | null): string {
  if (!status) return "Owner-only 0600 keyfile";
  switch (status.backend) {
    case "macos-keychain":
      return "macOS Keychain (falls back to owner-only 0600 keyfile)";
    case "linux-secret-service":
      return "Linux Secret Service (falls back to owner-only 0600 keyfile)";
    case "env-key":
      return "LOREDESK_VAULT_KEY environment variable";
    case "keyfile-0600":
      return "Owner-only 0600 keyfile";
  }
}

export function sameUrlOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = (a ?? "").trim();
  const right = (b ?? "").trim();
  if (!left || !right) return false;
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

export function toggleWebhookEventSelection(
  current: readonly string[],
  eventName: string,
  checked: boolean,
): string[] {
  const exists = current.includes(eventName);
  if (checked) {
    return exists ? [...current] : [...current, eventName];
  }
  return current.filter((ev) => ev !== eventName);
}

export function formatEnvOverridePill(vars: readonly string[]): string {
  if (vars.length === 0) return "Overridden by env var";
  return `Overridden by env var (${vars.join(", ")})`;
}

export function formatEnvOverrideBanner(vars: readonly string[]): string {
  const list = vars.length > 0 ? vars.join(", ") : "environment variable";
  const plural = vars.length > 1;
  return `Shell environment ${plural ? "variables" : "variable"} ${list} ${plural ? "take" : "takes"} precedence over the local vault. Unset ${plural ? "them" : "it"} and restart Loredesk to use the vault credential.`;
}

export function formatSleepVaultPill(
  cred: VaultSleepLlmCredential,
  status: VaultStatus | null,
): string {
  if (cred.provider === "ollama" && !cred.masked_hint) {
    return "Ollama · Local (no key)";
  }
  const backend = vaultBackendShortName(status);
  if (cred.masked_hint) {
    return `Stored in encrypted local vault (${backend}) · ${cred.masked_hint}`;
  }
  return `Stored in encrypted local vault (${backend})`;
}

export function buildSleepCliExportCommand(
  provider: SleepProviderPreset,
  baseUrl: string,
  model: string,
): string {
  const preset = SLEEP_PROVIDER_PRESETS[provider];
  const resolvedBaseUrl = baseUrl.trim() || preset.baseUrl || "http://localhost:11434/v1";
  const resolvedModel = model.trim() || preset.model || "llama3.1";
  const lines = [
    `export LOREDESK_SLEEP_BASE_URL="${resolvedBaseUrl}"`,
    `export LOREDESK_SLEEP_MODEL="${resolvedModel}"`,
  ];
  if (provider === "openai") {
    lines.push('export OPENAI_API_KEY="sk-..."');
  } else if (provider === "anthropic") {
    lines.push('export ANTHROPIC_API_KEY="sk-ant-..."');
  } else if (provider === "custom") {
    lines.push('export LOREDESK_SLEEP_API_KEY="..."');
  }
  return lines.join("\n");
}

export function parseWebhookEventsInput(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function findSleepLlmCredential(
  response: VaultCredentialsResponse | null,
): VaultSleepLlmCredential | null {
  if (!response) return null;
  for (const item of response.credentials) {
    if (item.kind === "sleep_llm") return item;
  }
  return null;
}

export function findEmbeddingsCredential(
  response: VaultCredentialsResponse | null,
): VaultEmbeddingsApiCredential | null {
  if (!response) return null;
  for (const item of response.credentials) {
    if (item.kind === "embeddings_api") return item;
  }
  return null;
}

export function findWebhooksCredential(
  response: VaultCredentialsResponse | null,
): VaultWebhooksCredential | null {
  if (!response) return null;
  for (const item of response.credentials) {
    if (item.kind === "webhooks") return item;
  }
  return null;
}
