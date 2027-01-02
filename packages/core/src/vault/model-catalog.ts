import type { VaultModelPurpose, VaultSleepProvider } from "./schemas.js";

export interface CuratedVaultModel {
  readonly id: string;
  readonly label: string;
}

export const CURATED_SLEEP_MODELS: Readonly<
  Record<VaultSleepProvider, readonly CuratedVaultModel[]>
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

export const CURATED_EMBEDDING_MODELS: Readonly<
  Record<"openai" | "ollama" | "custom", readonly CuratedVaultModel[]>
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

export const DEFAULT_EMBEDDING_MODELS: Readonly<Record<"openai" | "ollama" | "custom", string>> = {
  openai: CURATED_EMBEDDING_MODELS.openai[0]?.id ?? "text-embedding-3-small",
  ollama: CURATED_EMBEDDING_MODELS.ollama[0]?.id ?? "nomic-embed-text",
  custom: "",
};

/**
 * Returns the curated recommended models for the given Vault purpose and provider.
 * The first entry in each non-empty list is the provider default.
 */
export function getCuratedVaultModels(
  purpose: VaultModelPurpose,
  provider: string,
): readonly CuratedVaultModel[] {
  const normalized = provider.trim().toLowerCase();
  if (purpose === "sleep") {
    if (
      normalized === "openai" ||
      normalized === "anthropic" ||
      normalized === "ollama" ||
      normalized === "custom"
    ) {
      return CURATED_SLEEP_MODELS[normalized];
    }
    return [];
  }
  if (normalized === "openai" || normalized === "ollama" || normalized === "custom") {
    return CURATED_EMBEDDING_MODELS[normalized];
  }
  return [];
}

/**
 * Returns the default model ID for the given Vault purpose and provider, or `""` when none exists.
 */
export function getDefaultVaultModel(purpose: VaultModelPurpose, provider: string): string {
  return getCuratedVaultModels(purpose, provider)[0]?.id ?? "";
}
