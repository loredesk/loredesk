import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type Clock, systemClock } from "../clock.js";
import { LoredeskError } from "../errors.js";
import { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_MODEL } from "../search/embeddings.js";
import { detectWebhookChannel } from "../webhooks/signing.js";
import {
  validateChannelWebhookUrl,
  validateWebhookUrlSyntax,
  webhookUrlCheckOptionsForChannel,
} from "../webhooks/ssrf.js";
import { decryptVaultPayload, encryptVaultPayload, maskSecret, maskWebhookUrl } from "./crypto.js";
import {
  atomicWriteOwnerOnlyFile,
  formatVaultPathHint,
  type ResolvedMasterKey,
  resolveVaultMasterKey,
  type VaultExecFileFn,
} from "./key-backend.js";
import {
  type VaultAutoSleepInterval,
  type VaultCredentialMutationKind,
  type VaultCredentialsListOutput,
  type VaultDeleteCredentialOutput,
  type VaultEmbeddingsApiCredential,
  type VaultEnvOverride,
  type VaultMaskedWebhookItem,
  type VaultPayload,
  VaultPayloadSchema,
  type VaultPutEmbeddingsApiInput,
  VaultPutEmbeddingsApiInputSchema,
  type VaultPutSleepLlmInput,
  VaultPutSleepLlmInputSchema,
  type VaultPutWebhookInput,
  VaultPutWebhookInputSchema,
  type VaultSleepLlmCredential,
  type VaultSleepProvider,
  type VaultStatusOutput,
  type VaultStoredEmbeddingsApi,
  type VaultStoredSleepLlm,
  type VaultStoredWebhook,
  type VaultWebhookChannel,
  type VaultWebhooksCredential,
  type VaultWebhookUpsertOutput,
} from "./schemas.js";
import { validateVaultEndpointUrlSyntax } from "./ssrf.js";

export const DEFAULT_SLEEP_BASE_URLS: Readonly<Record<VaultSleepProvider, string>> = {
  ollama: "http://localhost:11434/v1",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  custom: "",
};

export const DEFAULT_SLEEP_MODELS: Readonly<Record<VaultSleepProvider, string>> = {
  ollama: "llama3.1",
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
  custom: "gpt-4o-mini",
};

const SLEEP_ENV_VARS = [
  "LOREDESK_SLEEP_PROVIDER",
  "LOREDESK_SLEEP_BASE_URL",
  "LOREDESK_SLEEP_MODEL",
  "LOREDESK_SLEEP_API_KEY",
  "LOREDESK_LLM_PROVIDER",
  "LOREDESK_LLM_BASE_URL",
  "LOREDESK_LLM_MODEL",
  "LOREDESK_LLM_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OLLAMA_HOST",
] as const;

const EMBEDDINGS_ENV_VARS = [
  "LOREDESK_EMBEDDING_API_KEY",
  "LOREDESK_EMBEDDINGS_API_KEY",
  "LOREDESK_EMBEDDING_BASE_URL",
  "LOREDESK_EMBEDDINGS_BASE_URL",
  "LOREDESK_EMBEDDING_MODEL",
] as const;

const WEBHOOK_ENV_VARS = [
  "LOREDESK_NOTIFY_SLACK_URL",
  "LOREDESK_NOTIFY_DISCORD_URL",
  "LOREDESK_NOTIFY_TELEGRAM_URL",
  "LOREDESK_NOTIFY_NTFY_URL",
  "LOREDESK_NOTIFY_EMAIL_URL",
  "LOREDESK_NOTIFY_WEBHOOK_URL",
  "LOREDESK_NOTIFY_SECRET",
] as const;

export interface LocalVaultStoreOptions {
  /** Override path to the encrypted vault file (defaults to `LOREDESK_VAULT_PATH` or `~/.loredesk/vault.enc`). */
  vaultPath?: string;
  /** Default environment map used for vault path, key resolution, and env override detection. */
  env?: Record<string, string | undefined>;
  /** Injectable clock for timestamps (defaults to `systemClock`). */
  clock?: Clock;
  /** Override platform for testing OS keychain selection. */
  platform?: NodeJS.Platform;
  /** Override OS keychain account name (defaults to `"default"`). */
  account?: string;
  /** Skip OS keychain lookup/store (useful in CI/headless tests). */
  disableKeychain?: boolean;
  /** Injectable subprocess runner for OS keychain commands. */
  execFileImpl?: VaultExecFileFn;
  /** Injectable random bytes generator for tests. */
  randomBytesImpl?: (size: number) => Buffer;
  /** Override home directory for path resolution and `~` hints in tests. */
  homeDir?: string;
}

export interface ResolvedVaultSleepConfig {
  provider: VaultSleepProvider;
  baseUrl: string;
  model: string;
  apiKey?: string;
  autoSleepInterval: VaultAutoSleepInterval;
  source: "env" | "vault";
  overriddenByEnv: boolean;
  envVars: string[];
}

export interface ResolvedVaultEmbeddingsConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  source: "env" | "vault";
  overriddenByEnv: boolean;
  envVars: string[];
}

function nonEmpty(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Extracts the normalized URL origin (`scheme://host[:port]`) for origin-bound secret reuse checks.
 * Returns `null` when the URL is invalid or has an opaque (`"null"`) origin.
 */
export function extractUrlOrigin(rawUrl: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (trimmed === "") return null;
  try {
    const origin = new URL(trimmed).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function activeEnvVars(
  env: Record<string, string | undefined>,
  names: readonly string[],
): string[] {
  const active: string[] = [];
  for (const name of names) {
    if (nonEmpty(env[name]) !== undefined) {
      active.push(name);
    }
  }
  return active;
}

function normalizeOllamaHost(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  }
  if (!trimmed.includes("://")) {
    return `http://${trimmed}/v1`;
  }
  return trimmed;
}

function normalizeSleepProviderFromEnv(raw: string | undefined): VaultSleepProvider | undefined {
  const trimmed = nonEmpty(raw)?.toLowerCase();
  if (trimmed === undefined) return undefined;
  if (
    trimmed === "ollama" ||
    trimmed === "openai" ||
    trimmed === "anthropic" ||
    trimmed === "custom"
  ) {
    return trimmed;
  }
  if (trimmed === "openai-compatible") return "custom";
  return undefined;
}

function providerRequiresSecret(provider: VaultSleepProvider | null): boolean {
  if (provider === null) return true;
  return provider === "openai" || provider === "anthropic";
}

function embeddingsProviderRequiresSecret(provider: string | null): boolean {
  if (provider === null) return true;
  return provider.toLowerCase() !== "ollama";
}

function maskWebhookTailHint(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    const lastSegment = segments[segments.length - 1];
    return maskSecret(lastSegment ?? parsed.pathname);
  } catch {
    return maskSecret(trimmed);
  }
}

function toMaskedWebhookItem(item: VaultStoredWebhook): VaultMaskedWebhookItem {
  return {
    id: item.id,
    label: item.label,
    channel: item.channel,
    masked_url: maskWebhookUrl(item.url),
    masked_hint: maskWebhookTailHint(item.url),
    events: [...item.events],
    updated_at: item.updated_at,
  };
}

/**
 * Resolves the default encrypted vault path (`LOREDESK_VAULT_PATH` or `~/.loredesk/vault.enc`).
 */
export function resolveDefaultVaultPath(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  homeDir: string = homedir(),
): string {
  const fromEnv = nonEmpty(env.LOREDESK_VAULT_PATH);
  if (fromEnv !== undefined) {
    return resolve(fromEnv);
  }
  return resolve(join(homeDir, ".loredesk", "vault.enc"));
}

/**
 * Encrypted local credentials vault stored outside `lore.db` (default `~/.loredesk/vault.enc`,
 * permissions `0600`) and completely excluded from OKF exports and `loredesk clone`.
 */
export class LocalVaultStore {
  readonly vaultPath: string;
  readonly #defaultEnv: Record<string, string | undefined>;
  readonly #clock: Clock;
  readonly #platform: NodeJS.Platform | undefined;
  readonly #account: string | undefined;
  readonly #disableKeychain: boolean | undefined;
  readonly #execFileImpl: VaultExecFileFn | undefined;
  readonly #randomBytesImpl: ((size: number) => Buffer) | undefined;
  readonly #homeDir: string;

  constructor(options: LocalVaultStoreOptions = {}) {
    this.#defaultEnv = options.env ?? (typeof process !== "undefined" ? process.env : {});
    this.#homeDir = options.homeDir ?? homedir();
    this.vaultPath =
      options.vaultPath !== undefined
        ? resolve(options.vaultPath)
        : resolveDefaultVaultPath(this.#defaultEnv, this.#homeDir);
    this.#clock = options.clock ?? systemClock;
    this.#platform = options.platform;
    this.#account = options.account;
    this.#disableKeychain = options.disableKeychain;
    this.#execFileImpl = options.execFileImpl;
    this.#randomBytesImpl = options.randomBytesImpl;
  }

  #resolveEnv(
    envOverride?: Record<string, string | undefined>,
  ): Record<string, string | undefined> {
    return envOverride ?? this.#defaultEnv;
  }

  async #resolveKey(env: Record<string, string | undefined>): Promise<ResolvedMasterKey> {
    return resolveVaultMasterKey({
      vaultPath: this.vaultPath,
      env,
      homeDir: this.#homeDir,
      ...(this.#platform !== undefined ? { platform: this.#platform } : {}),
      ...(this.#account !== undefined ? { account: this.#account } : {}),
      ...(this.#disableKeychain !== undefined ? { disableKeychain: this.#disableKeychain } : {}),
      ...(this.#execFileImpl !== undefined ? { execFileImpl: this.#execFileImpl } : {}),
      ...(this.#randomBytesImpl !== undefined ? { randomBytesImpl: this.#randomBytesImpl } : {}),
    });
  }

  async #readPayload(
    env: Record<string, string | undefined>,
  ): Promise<{ payload: VaultPayload; exists: boolean }> {
    let rawText: string;
    try {
      rawText = await readFile(this.vaultPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return { payload: { version: 1 }, exists: false };
      }
      throw new LoredeskError("VAULT_ERROR", "Failed to read encrypted local vault file");
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(rawText) as unknown;
    } catch {
      throw new LoredeskError("VAULT_ERROR", "Encrypted local vault file is not valid JSON");
    }

    const master = await this.#resolveKey(env);
    const plaintext = decryptVaultPayload(envelope, master.key);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(plaintext) as unknown;
    } catch {
      throw new LoredeskError("VAULT_ERROR", "Decrypted local vault payload is corrupted");
    }

    const validated = VaultPayloadSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new LoredeskError(
        "VAULT_ERROR",
        "Decrypted local vault payload failed schema validation",
      );
    }
    return { payload: validated.data, exists: true };
  }

  async #writePayload(
    payload: VaultPayload,
    env: Record<string, string | undefined>,
  ): Promise<void> {
    const master = await this.#resolveKey(env);
    const envelope = encryptVaultPayload(JSON.stringify(payload), master.key);
    await atomicWriteOwnerOnlyFile(
      this.vaultPath,
      `${JSON.stringify(envelope, null, 2)}\n`,
      this.#homeDir,
    );
  }

  #buildSleepCredentialView(
    payload: VaultPayload,
    env: Record<string, string | undefined>,
  ): VaultSleepLlmCredential {
    const vars = activeEnvVars(env, SLEEP_ENV_VARS);
    const envOverride: VaultEnvOverride = { active: vars.length > 0, vars };
    const stored = payload.sleep_llm;
    const resolved = this.#computeResolvedSleepConfig(payload, env, vars);

    if (stored !== undefined) {
      return {
        kind: "sleep_llm",
        configured: true,
        stored_in_vault: true,
        provider: resolved?.provider ?? stored.provider,
        base_url: resolved?.baseUrl ?? stored.base_url,
        model: resolved?.model ?? stored.model,
        requires_secret: providerRequiresSecret(resolved?.provider ?? stored.provider),
        masked_hint: maskSecret(stored.secret),
        auto_sleep_interval: stored.auto_sleep_interval ?? "manual",
        updated_at: stored.updated_at,
        env_override: envOverride,
      };
    }

    if (resolved !== null) {
      return {
        kind: "sleep_llm",
        configured: true,
        stored_in_vault: false,
        provider: resolved.provider,
        base_url: resolved.baseUrl,
        model: resolved.model,
        requires_secret: providerRequiresSecret(resolved.provider),
        masked_hint: null,
        auto_sleep_interval: resolved.autoSleepInterval,
        updated_at: null,
        env_override: envOverride,
      };
    }

    return {
      kind: "sleep_llm",
      configured: false,
      stored_in_vault: false,
      provider: null,
      base_url: null,
      model: null,
      requires_secret: true,
      masked_hint: null,
      auto_sleep_interval: null,
      updated_at: null,
      env_override: envOverride,
    };
  }

  #buildEmbeddingsCredentialView(
    payload: VaultPayload,
    env: Record<string, string | undefined>,
  ): VaultEmbeddingsApiCredential {
    const vars = activeEnvVars(env, EMBEDDINGS_ENV_VARS);
    const envOverride: VaultEnvOverride = { active: vars.length > 0, vars };
    const stored = payload.embeddings_api;
    const resolved = this.#computeResolvedEmbeddingsConfig(payload, env, vars);

    if (stored !== undefined) {
      return {
        kind: "embeddings_api",
        configured: true,
        stored_in_vault: true,
        provider: resolved?.provider ?? stored.provider,
        base_url: resolved?.baseUrl ?? stored.base_url ?? DEFAULT_EMBEDDING_BASE_URL,
        model: resolved?.model ?? stored.model,
        requires_secret: embeddingsProviderRequiresSecret(resolved?.provider ?? stored.provider),
        masked_hint: maskSecret(stored.secret),
        updated_at: stored.updated_at,
        env_override: envOverride,
      };
    }

    if (resolved !== null) {
      return {
        kind: "embeddings_api",
        configured: true,
        stored_in_vault: false,
        provider: resolved.provider,
        base_url: resolved.baseUrl,
        model: resolved.model,
        requires_secret: embeddingsProviderRequiresSecret(resolved.provider),
        masked_hint: null,
        updated_at: null,
        env_override: envOverride,
      };
    }

    return {
      kind: "embeddings_api",
      configured: false,
      stored_in_vault: false,
      provider: null,
      base_url: null,
      model: null,
      requires_secret: true,
      masked_hint: null,
      updated_at: null,
      env_override: envOverride,
    };
  }

  #buildWebhooksCredentialView(
    payload: VaultPayload,
    env: Record<string, string | undefined>,
  ): VaultWebhooksCredential {
    const vars = activeEnvVars(env, WEBHOOK_ENV_VARS);
    const envOverride: VaultEnvOverride = { active: vars.length > 0, vars };
    const items = (payload.webhooks ?? []).map(toMaskedWebhookItem);
    return {
      kind: "webhooks",
      configured: items.length > 0 || envOverride.active,
      items,
      env_override: envOverride,
    };
  }

  #computeResolvedSleepConfig(
    payload: VaultPayload,
    env: Record<string, string | undefined>,
    envVars: string[],
  ): ResolvedVaultSleepConfig | null {
    const stored = payload.sleep_llm;
    const envProvider = normalizeSleepProviderFromEnv(
      env.LOREDESK_SLEEP_PROVIDER ?? env.LOREDESK_LLM_PROVIDER,
    );
    const envBaseUrl = nonEmpty(env.LOREDESK_SLEEP_BASE_URL) ?? nonEmpty(env.LOREDESK_LLM_BASE_URL);
    const envModel = nonEmpty(env.LOREDESK_SLEEP_MODEL) ?? nonEmpty(env.LOREDESK_LLM_MODEL);
    const envGenericKey =
      nonEmpty(env.LOREDESK_SLEEP_API_KEY) ?? nonEmpty(env.LOREDESK_LLM_API_KEY);
    const envAnthropicKey = nonEmpty(env.ANTHROPIC_API_KEY);
    const envOpenAiKey = nonEmpty(env.OPENAI_API_KEY);
    const envOllamaHost = nonEmpty(env.OLLAMA_HOST);

    let provider: VaultSleepProvider | undefined;
    let source: "env" | "vault" = "vault";

    if (envProvider !== undefined) {
      provider = envProvider;
      source = "env";
    } else if (envBaseUrl !== undefined) {
      provider = "custom";
      source = "env";
    } else if (envAnthropicKey !== undefined) {
      provider = "anthropic";
      source = "env";
    } else if (envOpenAiKey !== undefined) {
      provider = "openai";
      source = "env";
    } else if (envOllamaHost !== undefined) {
      provider = "ollama";
      source = "env";
    } else if (stored !== undefined) {
      provider = stored.provider;
      source = envVars.length > 0 ? "env" : "vault";
    }

    if (provider === undefined) {
      return null;
    }

    const vaultMatchesProvider = stored !== undefined && stored.provider === provider;

    let apiKey: string | undefined = envGenericKey;
    if (apiKey === undefined) {
      if (provider === "anthropic") apiKey = envAnthropicKey;
      else if (provider === "openai") apiKey = envOpenAiKey;
      else if (provider === "custom") apiKey = envOpenAiKey;
    }
    if (apiKey === undefined && vaultMatchesProvider) {
      apiKey = nonEmpty(stored.secret);
    }

    let baseUrl: string | undefined = envBaseUrl;
    if (baseUrl === undefined && provider === "ollama" && envOllamaHost !== undefined) {
      baseUrl = normalizeOllamaHost(envOllamaHost);
    }
    if (baseUrl === undefined && vaultMatchesProvider) {
      baseUrl = nonEmpty(stored.base_url);
    }
    if (baseUrl === undefined) {
      baseUrl = DEFAULT_SLEEP_BASE_URLS[provider];
    }

    const model =
      envModel ??
      (vaultMatchesProvider ? nonEmpty(stored.model) : undefined) ??
      DEFAULT_SLEEP_MODELS[provider];

    const autoSleepInterval: VaultAutoSleepInterval = stored?.auto_sleep_interval ?? "manual";

    return {
      provider,
      baseUrl,
      model,
      ...(apiKey !== undefined ? { apiKey } : {}),
      autoSleepInterval,
      source,
      overriddenByEnv: envVars.length > 0,
      envVars,
    };
  }

  #computeResolvedEmbeddingsConfig(
    payload: VaultPayload,
    env: Record<string, string | undefined>,
    envVars: string[],
  ): ResolvedVaultEmbeddingsConfig | null {
    const stored = payload.embeddings_api;
    const envApiKey =
      nonEmpty(env.LOREDESK_EMBEDDING_API_KEY) ?? nonEmpty(env.LOREDESK_EMBEDDINGS_API_KEY);
    const envBaseUrl =
      nonEmpty(env.LOREDESK_EMBEDDING_BASE_URL) ?? nonEmpty(env.LOREDESK_EMBEDDINGS_BASE_URL);
    const envModel = nonEmpty(env.LOREDESK_EMBEDDING_MODEL);

    const hasEnvConfig =
      envApiKey !== undefined || (envBaseUrl !== undefined && envModel !== undefined);
    if (!hasEnvConfig && stored === undefined) {
      return null;
    }

    const provider =
      stored?.provider ??
      (envBaseUrl !== undefined && envApiKey === undefined ? "custom" : "openai");
    const baseUrl = envBaseUrl ?? stored?.base_url ?? DEFAULT_EMBEDDING_BASE_URL;
    const model = envModel ?? stored?.model ?? DEFAULT_EMBEDDING_MODEL;
    const apiKey = envApiKey ?? nonEmpty(stored?.secret);

    return {
      provider,
      baseUrl,
      model,
      ...(apiKey !== undefined ? { apiKey } : {}),
      source: hasEnvConfig ? "env" : "vault",
      overriddenByEnv: envVars.length > 0,
      envVars,
    };
  }

  /**
   * Returns vault encryption metadata, active master-key backend, and storage guarantees.
   */
  async getStatus(envOverride?: Record<string, string | undefined>): Promise<VaultStatusOutput> {
    const env = this.#resolveEnv(envOverride);
    const master = await this.#resolveKey(env);
    return {
      ok: true,
      cipher: "aes-256-gcm",
      backend: master.backend,
      backend_label: master.backendLabel,
      vault_path_hint: formatVaultPathHint(this.vaultPath, this.#homeDir),
      vault_permissions: "0600",
      outside_lore_db: true,
      excluded_from_clone: true,
      locked: false,
    };
  }

  /**
   * Lists metadata and masked hints for all credential slots (`sleep_llm`, `embeddings_api`, `webhooks`).
   * Never returns raw secrets or raw webhook URLs.
   */
  async listCredentials(
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultCredentialsListOutput> {
    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);
    return {
      credentials: [
        this.#buildSleepCredentialView(payload, env),
        this.#buildEmbeddingsCredentialView(payload, env),
        this.#buildWebhooksCredentialView(payload, env),
      ],
    };
  }

  /**
   * Saves or rotates the Sleep Mode LLM credential in the encrypted local vault.
   */
  async setSleepLlm(
    rawInput: VaultPutSleepLlmInput,
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultSleepLlmCredential> {
    const input = VaultPutSleepLlmInputSchema.parse(rawInput);
    const parsedUrl = validateVaultEndpointUrlSyntax(input.base_url, "Provider base URL");
    const normalizedBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;

    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);

    const suppliedSecret = nonEmpty(input.secret);
    const existingStored = payload.sleep_llm;
    const existingSecret = nonEmpty(existingStored?.secret);
    let finalSecret: string | undefined;

    if (input.provider === "ollama") {
      finalSecret = suppliedSecret;
    } else if (suppliedSecret !== undefined) {
      finalSecret = suppliedSecret;
    } else if (input.keep_existing_secret === true && existingSecret !== undefined) {
      const existingOrigin =
        existingStored !== undefined ? extractUrlOrigin(existingStored.base_url) : null;
      const nextOrigin = extractUrlOrigin(normalizedBaseUrl);
      if (
        existingStored === undefined ||
        input.provider !== existingStored.provider ||
        existingOrigin === null ||
        nextOrigin === null ||
        existingOrigin !== nextOrigin
      ) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Changing provider or base_url origin requires supplying a new API key; stored secrets cannot be reused across providers or origins.",
        );
      }
      finalSecret = existingSecret;
    } else {
      finalSecret = undefined;
    }

    if (providerRequiresSecret(input.provider) && finalSecret === undefined) {
      throw new LoredeskError("INVALID_INPUT", `Provider '${input.provider}' requires an API key`);
    }

    const nextPayload: VaultPayload = {
      ...payload,
      version: 1,
      sleep_llm: {
        provider: input.provider,
        base_url: normalizedBaseUrl,
        model: input.model,
        ...(finalSecret !== undefined ? { secret: finalSecret } : {}),
        auto_sleep_interval:
          input.auto_sleep_interval ?? payload.sleep_llm?.auto_sleep_interval ?? "manual",
        updated_at: this.#clock.now(),
      },
    };

    await this.#writePayload(nextPayload, env);
    return this.#buildSleepCredentialView(nextPayload, env);
  }

  /**
   * Saves or rotates the Embeddings API credential in the encrypted local vault.
   */
  async setEmbeddingsApi(
    rawInput: VaultPutEmbeddingsApiInput,
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultEmbeddingsApiCredential> {
    const input = VaultPutEmbeddingsApiInputSchema.parse(rawInput);
    const rawBaseUrl = input.base_url ?? DEFAULT_EMBEDDING_BASE_URL;
    const parsedUrl = validateVaultEndpointUrlSyntax(rawBaseUrl, "Embeddings base URL");
    const normalizedBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;

    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);

    const suppliedSecret = nonEmpty(input.secret);
    const existingStored = payload.embeddings_api;
    const existingSecret = nonEmpty(existingStored?.secret);
    let finalSecret: string | undefined;

    if (suppliedSecret !== undefined) {
      finalSecret = suppliedSecret;
    } else if (input.keep_existing_secret === true && existingSecret !== undefined) {
      const existingOrigin =
        existingStored !== undefined
          ? extractUrlOrigin(existingStored.base_url ?? DEFAULT_EMBEDDING_BASE_URL)
          : null;
      const nextOrigin = extractUrlOrigin(normalizedBaseUrl);
      if (
        existingStored === undefined ||
        input.provider.trim().toLowerCase() !== existingStored.provider.trim().toLowerCase() ||
        existingOrigin === null ||
        nextOrigin === null ||
        existingOrigin !== nextOrigin
      ) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Changing embeddings provider or base_url origin requires supplying a new API key; stored secrets cannot be reused across providers or origins.",
        );
      }
      finalSecret = existingSecret;
    } else {
      finalSecret = undefined;
    }

    if (embeddingsProviderRequiresSecret(input.provider) && finalSecret === undefined) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Embeddings provider '${input.provider}' requires an API key`,
      );
    }

    const nextPayload: VaultPayload = {
      ...payload,
      version: 1,
      embeddings_api: {
        provider: input.provider,
        base_url: normalizedBaseUrl,
        model: input.model,
        ...(finalSecret !== undefined ? { secret: finalSecret } : {}),
        updated_at: this.#clock.now(),
      },
    };

    await this.#writePayload(nextPayload, env);
    return this.#buildEmbeddingsCredentialView(nextPayload, env);
  }

  /**
   * Creates or updates a masked outbound webhook credential in the encrypted local vault.
   */
  async upsertWebhook(
    rawInput: VaultPutWebhookInput,
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultWebhookUpsertOutput> {
    const input = VaultPutWebhookInputSchema.parse(rawInput);
    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);
    const existingList = payload.webhooks ?? [];

    const existingIndex =
      input.id !== undefined ? existingList.findIndex((item) => item.id === input.id) : -1;
    const existingItem = existingIndex >= 0 ? existingList[existingIndex] : undefined;

    const keepExisting = input.keep_existing_url === true || input.keep_existing_secret === true;
    const rawUrl = nonEmpty(input.url) ?? (keepExisting ? existingItem?.url : undefined);
    if (rawUrl === undefined) {
      throw new LoredeskError("INVALID_INPUT", "Webhook URL is required");
    }

    const channel: VaultWebhookChannel =
      input.channel ?? existingItem?.channel ?? detectWebhookChannel(rawUrl);

    if (channel === "email" || channel === "ntfy" || channel === "telegram") {
      const checkOpts = webhookUrlCheckOptionsForChannel(channel, { allowPrivate: true });
      const parsed = validateWebhookUrlSyntax(rawUrl, true, false, {
        ...(checkOpts.allowedProtocols !== undefined
          ? { allowedProtocols: checkOpts.allowedProtocols }
          : {}),
        ...(checkOpts.allowCredentials !== undefined
          ? { allowCredentials: checkOpts.allowCredentials }
          : {}),
      });
      validateChannelWebhookUrl(channel, parsed, rawUrl);
    } else {
      validateVaultEndpointUrlSyntax(rawUrl, "Webhook URL");
    }

    const id =
      existingItem?.id ??
      input.id ??
      `vwh_${(this.#randomBytesImpl ?? randomBytes)(8).toString("hex")}`;

    const nextItem: VaultStoredWebhook = {
      id,
      label: input.label,
      channel,
      url: rawUrl,
      events: input.events ?? existingItem?.events ?? [],
      updated_at: this.#clock.now(),
    };

    const nextWebhooks = [...existingList];
    if (existingIndex >= 0) {
      nextWebhooks[existingIndex] = nextItem;
    } else {
      nextWebhooks.push(nextItem);
    }

    const nextPayload: VaultPayload = {
      ...payload,
      version: 1,
      webhooks: nextWebhooks,
    };

    await this.#writePayload(nextPayload, env);
    const view = this.#buildWebhooksCredentialView(nextPayload, env);
    return {
      ...view,
      webhook: toMaskedWebhookItem(nextItem),
    };
  }

  /**
   * Removes an entire credential slot (`sleep_llm`, `embeddings_api`, or all `webhook` entries).
   * Never mutates process environment variables.
   */
  async removeCredential(
    kind: VaultCredentialMutationKind,
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultDeleteCredentialOutput> {
    const env = this.#resolveEnv(envOverride);
    const { payload, exists } = await this.#readPayload(env);

    let removed = false;
    const nextPayload: VaultPayload = { ...payload, version: 1 };

    if (kind === "sleep_llm") {
      if (nextPayload.sleep_llm !== undefined) {
        delete nextPayload.sleep_llm;
        removed = true;
      }
    } else if (kind === "embeddings_api") {
      if (nextPayload.embeddings_api !== undefined) {
        delete nextPayload.embeddings_api;
        removed = true;
      }
    } else if (kind === "webhook") {
      if (nextPayload.webhooks !== undefined && nextPayload.webhooks.length > 0) {
        nextPayload.webhooks = [];
        removed = true;
      }
    }

    if (exists && removed) {
      await this.#writePayload(nextPayload, env);
    }
    return { removed, kind };
  }

  /**
   * Removes a single webhook entry by id from the encrypted local vault.
   */
  async removeWebhook(
    id: string,
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultDeleteCredentialOutput> {
    const trimmedId = id.trim();
    const env = this.#resolveEnv(envOverride);
    const { payload, exists } = await this.#readPayload(env);
    const existingList = payload.webhooks ?? [];
    const nextList = existingList.filter((item) => item.id !== trimmedId);
    if (nextList.length === existingList.length) {
      throw new LoredeskError("NOT_FOUND", `Vault webhook '${trimmedId}' not found`, {
        id: trimmedId,
      });
    }

    if (exists) {
      await this.#writePayload({ ...payload, version: 1, webhooks: nextList }, env);
    }
    return { removed: true, kind: "webhook", id: trimmedId };
  }

  /**
   * Internal helper used by server-side Sleep LLM connection tests to enforce origin-bound secret reuse.
   * Never expose the return value directly in API responses.
   */
  async getSleepLlmForTest(
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultStoredSleepLlm | null> {
    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);
    return payload.sleep_llm !== undefined ? { ...payload.sleep_llm } : null;
  }

  /**
   * Internal helper used by server-side Embeddings API connection tests to enforce origin-bound secret reuse.
   * Never expose the return value directly in API responses.
   */
  async getEmbeddingsApiForTest(
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultStoredEmbeddingsApi | null> {
    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);
    return payload.embeddings_api !== undefined ? { ...payload.embeddings_api } : null;
  }

  /**
   * Internal helper used by server-side webhook test probes. Never expose the return value directly in API responses.
   */
  async getWebhookForTest(
    id: string,
    envOverride?: Record<string, string | undefined>,
  ): Promise<VaultStoredWebhook> {
    const trimmedId = id.trim();
    const env = this.#resolveEnv(envOverride);
    const { payload } = await this.#readPayload(env);
    const found = (payload.webhooks ?? []).find((item) => item.id === trimmedId);
    if (found === undefined) {
      throw new LoredeskError("NOT_FOUND", `Vault webhook '${trimmedId}' not found`, {
        id: trimmedId,
      });
    }
    return { ...found, events: [...found.events] };
  }

  /**
   * Resolves effective Sleep Mode configuration with strict precedence: environment variables ALWAYS override vault values.
   */
  async resolveSleepConfig(
    envOverride?: Record<string, string | undefined>,
  ): Promise<ResolvedVaultSleepConfig | null> {
    const env = this.#resolveEnv(envOverride);
    const vars = activeEnvVars(env, SLEEP_ENV_VARS);
    const { payload } = await this.#readPayload(env);
    return this.#computeResolvedSleepConfig(payload, env, vars);
  }

  /**
   * Resolves effective Embeddings API configuration with strict precedence: environment variables ALWAYS override vault values.
   */
  async resolveEmbeddingsConfig(
    envOverride?: Record<string, string | undefined>,
  ): Promise<ResolvedVaultEmbeddingsConfig | null> {
    const env = this.#resolveEnv(envOverride);
    const vars = activeEnvVars(env, EMBEDDINGS_ENV_VARS);
    const { payload } = await this.#readPayload(env);
    return this.#computeResolvedEmbeddingsConfig(payload, env, vars);
  }

  /**
   * Collects all raw secret strings and webhook URLs stored in the vault for redaction in logs and HTTP responses.
   */
  async collectVaultSecrets(envOverride?: Record<string, string | undefined>): Promise<string[]> {
    const env = this.#resolveEnv(envOverride);
    let payload: VaultPayload;
    try {
      payload = (await this.#readPayload(env)).payload;
    } catch {
      return [];
    }

    const secrets = new Set<string>();
    const add = (value: string | undefined): void => {
      const trimmed = nonEmpty(value);
      if (trimmed !== undefined && trimmed.length >= 3) {
        secrets.add(trimmed);
      }
    };

    add(payload.sleep_llm?.secret);
    add(payload.embeddings_api?.secret);
    for (const wh of payload.webhooks ?? []) {
      add(wh.url);
      try {
        const parsed = new URL(wh.url);
        const segments = parsed.pathname.split("/").filter((s) => s.length >= 6);
        for (const seg of segments) {
          add(seg);
        }
      } catch {
        // Ignore malformed URLs
      }
    }

    return [...secrets].sort((a, b) => b.length - a.length);
  }
}
