import { ApiError } from "./api.js";
import type {
  SleepProviderPreset,
  VaultFetchModelsOutput,
  VaultModelItem,
  VaultModelPurpose,
} from "./types.js";
import { formatProviderDisplayName } from "./vault.js";

export interface CuratedModelOption {
  readonly id: string;
  readonly label: string;
}

export const VAULT_SLEEP_MODEL_CATALOG: Readonly<
  Record<SleepProviderPreset, readonly CuratedModelOption[]>
> = {
  openai: [
    { id: "gpt-6-luna", label: "Recommended · fast & low cost" },
    { id: "gpt-6.1-terra", label: "Balanced · efficient writing" },
    { id: "gpt-6.2-sol", label: "Higher quality" },
    { id: "gpt-6.3-astra", label: "Highest quality · higher cost" },
  ],
  anthropic: [
    { id: "claude-haiku-5-5", label: "Recommended · fast & low cost" },
    { id: "claude-sonnet-5-6", label: "Higher quality" },
    { id: "claude-opus-5-6", label: "Highest quality · higher cost" },
  ],
  ollama: [
    { id: "qwen3.5:4b", label: "Recommended · local · balanced" },
    { id: "gemma4:e2b", label: "Local · lightweight" },
    { id: "gemma4:e4b", label: "Local · alternative" },
    { id: "qwen3.5:9b", label: "Local · higher quality" },
  ],
  custom: [],
};

export const VAULT_EMBEDDING_MODEL_CATALOG: Readonly<
  Record<"openai" | "ollama" | "custom", readonly CuratedModelOption[]>
> = {
  openai: [
    { id: "text-embedding-3-small", label: "Recommended · fast & low cost" },
    { id: "text-embedding-3-large", label: "Higher quality" },
  ],
  ollama: [
    { id: "nomic-embed-text", label: "Recommended · local · lightweight" },
    { id: "qwen3-embedding:0.6b", label: "Local · multilingual" },
    { id: "bge-m3", label: "Local · multilingual · long documents" },
    { id: "mxbai-embed-large", label: "Local · large English model" },
  ],
  custom: [],
};

export function getCuratedModelsFor(
  purpose: VaultModelPurpose,
  provider: string,
): readonly CuratedModelOption[] {
  const normalized = provider.trim().toLowerCase();
  if (purpose === "sleep") {
    if (
      normalized === "openai" ||
      normalized === "anthropic" ||
      normalized === "ollama" ||
      normalized === "custom"
    ) {
      return VAULT_SLEEP_MODEL_CATALOG[normalized];
    }
    return [];
  }
  if (normalized === "openai" || normalized === "ollama" || normalized === "custom") {
    return VAULT_EMBEDDING_MODEL_CATALOG[normalized];
  }
  return [];
}

export function getDefaultModelFor(purpose: VaultModelPurpose, provider: string): string {
  return getCuratedModelsFor(purpose, provider)[0]?.id ?? "";
}

/**
 * Matches Ollama model IDs treating a missing tag and `:latest` as equivalent for
 * presentation only (e.g. `nomic-embed-text` and `nomic-embed-text:latest`).
 * Distinct non-latest tags (e.g. `qwen3.5:4b` vs `qwen3.5:9b`) never match.
 */
export function matchOllamaModelId(a: string, b: string): boolean {
  const left = a.trim();
  const right = b.trim();
  if (left === "" || right === "") return false;
  if (left === right) return true;
  const leftLower = left.toLowerCase();
  const rightLower = right.toLowerCase();
  if (leftLower === rightLower) return true;
  if (!leftLower.includes(":") && `${leftLower}:latest` === rightLower) return true;
  if (!rightLower.includes(":") && `${rightLower}:latest` === leftLower) return true;
  return false;
}

export function matchVaultModelId(
  provider: SleepProviderPreset,
  candidateId: string,
  targetId: string,
): boolean {
  if (provider === "ollama") {
    return matchOllamaModelId(candidateId, targetId);
  }
  return candidateId === targetId;
}

export function findMatchingCuratedModelId(
  purpose: VaultModelPurpose,
  provider: SleepProviderPreset,
  modelId: string,
): string | null {
  const trimmed = modelId.trim();
  if (trimmed === "") return null;
  const curated = getCuratedModelsFor(purpose, provider);
  for (const item of curated) {
    if (matchVaultModelId(provider, trimmed, item.id)) {
      return item.id;
    }
  }
  return null;
}

/**
 * Filters provider-returned models to exclude duplicates already listed in Recommended,
 * preserving server ordering.
 */
export function dedupeProviderModels(
  recommended: readonly CuratedModelOption[],
  providerModels: readonly VaultModelItem[],
  provider: SleepProviderPreset,
): VaultModelItem[] {
  const out: VaultModelItem[] = [];
  const seen = new Set<string>();
  for (const item of providerModels) {
    if (seen.has(item.id)) continue;
    const inRecommended = recommended.some((rec) => matchVaultModelId(provider, item.id, rec.id));
    if (inRecommended) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function formatSafeOllamaAddress(rawBaseUrl: string): string {
  const candidate = rawBaseUrl.trim() || "http://localhost:11434/v1";
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "http://localhost:11434";
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const stripped = cleanPath.endsWith("/v1") ? cleanPath.slice(0, -3) : cleanPath;
    return `${parsed.origin}${stripped}`;
  } catch {
    return "http://localhost:11434";
  }
}

export function formatVaultModelFetchSuccess(
  response: VaultFetchModelsOutput,
  provider: SleepProviderPreset,
): string {
  if (response.models.length === 0) {
    if (provider === "ollama") {
      return "No matching models installed in Ollama. Pull a model or enter a custom model ID.";
    }
    return "No matching models found. Enter a custom model ID.";
  }

  if (response.filter === "fallback") {
    return "No embedding-specific model names found. Showing other models from provider; choose a model that supports embeddings.";
  }

  const count = response.models.length;
  const providerName = formatProviderDisplayName(provider);
  const noun = count === 1 ? "model" : "models";
  const savedSuffix = response.key_source === "saved" ? " using your saved key" : "";
  return `Loaded ${count} ${noun} from ${providerName}${savedSuffix}`;
}

export function formatVaultModelFetchError(
  error: unknown,
  provider: SleepProviderPreset,
  baseUrl: string,
): string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      return "You don't have access to the vault.";
    }
    switch (error.code) {
      case "PROVIDER_UNAUTHORIZED":
        return "Invalid API key (401). Check the key and try again.";
      case "PROVIDER_FORBIDDEN":
        return "Access denied (403). Check the key's permissions.";
      case "API_KEY_REQUIRED":
        return "Enter an API key to fetch models.";
      case "SAVED_KEY_MISMATCH":
        return "Saved key belongs to a different provider or address. Enter a new API key.";
      case "BASE_URL_REQUIRED":
        return "Enter a Base URL to fetch models.";
      case "TIMEOUT":
        return "Timed out after 8s. Try again or enter a custom model ID.";
      case "SSRF_BLOCKED":
        return "URL blocked by SSRF policy. Check the Base URL.";
      case "PROVIDER_REDIRECT":
        return "Provider redirect blocked. Check the Base URL.";
      case "PROVIDER_NOT_FOUND":
        return "Model listing is not available at this address. Check the Base URL or enter a custom model ID.";
      case "PROVIDER_RATE_LIMITED":
      case "RATE_LIMITED":
        return "Too many requests (429). Try again shortly or enter a custom model ID.";
      case "PROVIDER_UNREACHABLE":
        if (provider === "ollama") {
          return `Ollama not reachable at ${formatSafeOllamaAddress(baseUrl)}. Check that Ollama is running.`;
        }
        return "Could not load models. Try again or enter a custom model ID.";
      default:
        if (error.statusCode === 401) {
          return "Invalid API key (401). Check the key and try again.";
        }
        if (error.statusCode === 403) {
          return "Access denied (403). Check the key's permissions.";
        }
        if (error.statusCode === 404 || error.statusCode === 405) {
          return "Model listing is not available at this address. Check the Base URL or enter a custom model ID.";
        }
        if (error.statusCode === 429) {
          return "Too many requests (429). Try again shortly or enter a custom model ID.";
        }
        return "Could not load models. Try again or enter a custom model ID.";
    }
  }
  return "Could not load models. Try again or enter a custom model ID.";
}
