import { collectSleeperSecrets, redactSleeperSecrets } from "./redact.js";

export const SLEEPER_PROVIDERS = ["openai", "anthropic", "openai-compatible", "ollama"] as const;
export type SleeperProviderKind = (typeof SLEEPER_PROVIDERS)[number];

export const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;
export const MIN_PROVIDER_TIMEOUT_MS = 1_000;
export const MAX_PROVIDER_TIMEOUT_MS = 300_000;

export const DEFAULT_MAX_RESPONSE_BYTES = 524_288;
export const MIN_MAX_RESPONSE_BYTES = 1_024;
export const MAX_MAX_RESPONSE_BYTES = 10_485_760;

export const DEFAULT_MODELS: Record<SleeperProviderKind, string> = {
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  "openai-compatible": "",
  ollama: "qwen3.5:4b",
};

export const DEFAULT_BASE_URLS: Record<SleeperProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  "openai-compatible": "",
  ollama: "http://127.0.0.1:11434/v1",
};

export type SleeperConfigErrorCode =
  "NO_PROVIDER_CONFIGURED" | "INVALID_PROVIDER_URL" | "MISSING_API_KEY" | "INVALID_CONFIG";

export type SleeperProviderErrorCode =
  | "PROVIDER_REDIRECT_BLOCKED"
  | "PROVIDER_AUTH_ERROR"
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_SERVER_ERROR"
  | "PROVIDER_HTTP_ERROR"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_NETWORK_ERROR"
  | "PROVIDER_RESPONSE_TOO_LARGE"
  | "PROVIDER_INVALID_RESPONSE";

export class SleeperConfigError extends Error {
  readonly code: SleeperConfigErrorCode;

  constructor(code: SleeperConfigErrorCode, message: string) {
    super(message);
    this.name = "SleeperConfigError";
    this.code = code;
  }
}

export class SleeperProviderError extends Error {
  readonly code: SleeperProviderErrorCode;
  readonly status: number | undefined;

  constructor(code: SleeperProviderErrorCode, message: string, status?: number) {
    super(message);
    this.name = "SleeperProviderError";
    this.code = code;
    this.status = status;
  }
}

export interface ResolveProviderOptions {
  provider?: string | undefined;
  model?: string | undefined;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  maxResponseBytes?: number | undefined;
}

export interface ResolvedProviderConfig {
  provider: SleeperProviderKind;
  model: string;
  baseUrl: string;
  apiKey?: string | undefined;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface LlmCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
}

export interface LlmCompletionResponse {
  content: string;
  usage: LlmUsage;
  model: string;
}

export interface LlmProvider {
  readonly config: ResolvedProviderConfig;
  completeJson(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export interface CreateLlmProviderOptions {
  fetch?: typeof globalThis.fetch | undefined;
  secrets?: readonly string[] | undefined;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const OPENAI_REASONING_MODEL_RE = /^(?:openai\/)?(?:o1|o3|o4|gpt-5|gpt-6)/i;

export function isOpenAiReasoningModel(model: string): boolean {
  return OPENAI_REASONING_MODEL_RE.test(model.trim());
}

/**
 * Claude 4.7 and newer models reject non-default `temperature` values on Anthropic's Messages API.
 * Returns true when `temperature` must be omitted from the request payload.
 */
export function isAnthropicNoTemperatureModel(model: string): boolean {
  const lower = model
    .trim()
    .toLowerCase()
    .replace(/^anthropic\//, "");
  if (!lower.startsWith("claude-")) return false;
  const match = /^claude-(?:(?:haiku|sonnet|opus)-)?(\d+)(?:[.-](\d+))?(?:$|[-_/.:])/.exec(lower);
  if (!match) return false;
  const major = Number.parseInt(match[1] ?? "", 10);
  const rawMinor = match[2];
  // Distinguish 1-2 digit minor versions (e.g. 4-7, 5-5) from 8-digit YYYYMMDD date stamps.
  const minor = rawMinor !== undefined && rawMinor.length <= 2 ? Number.parseInt(rawMinor, 10) : 0;
  if (!Number.isFinite(major)) return false;
  return major > 4 || (major === 4 && minor >= 7);
}

type ParamAdaptation = "max_tokens_to_completion" | "max_completion_to_tokens" | "drop_temperature";

const MAX_PARAM_ADAPTATION_RETRIES = 2;

const PARAM_REJECTION_TERMS =
  "(?:unsupported|unsupported_parameter|unsupported_value|unknown|unknown_parameter|unrecognized|not\\s+supported|does\\s+not\\s+support|not\\s+permitted|invalid|extra|extra_forbidden)";

function buildParamRejectionPatterns(paramName: string): readonly [RegExp, RegExp] {
  return [
    new RegExp(`\\b${PARAM_REJECTION_TERMS}\\b[\\s\\S]{0,160}\\b${paramName}\\b`, "i"),
    new RegExp(`\\b${paramName}\\b[\\s\\S]{0,160}\\b${PARAM_REJECTION_TERMS}\\b`, "i"),
  ];
}

const MAX_TOKENS_REJECTION_PATTERNS = buildParamRejectionPatterns("max_tokens");
const MAX_COMPLETION_TOKENS_REJECTION_PATTERNS =
  buildParamRejectionPatterns("max_completion_tokens");
const TEMPERATURE_REJECTION_PATTERNS = buildParamRejectionPatterns("temperature");

function matchesParamRejection(texts: readonly string[], patterns: readonly RegExp[]): boolean {
  return texts.some((text) => patterns.some((pattern) => pattern.test(text)));
}

function adaptOpenAiPayloadForBadRequest(
  payload: Record<string, unknown>,
  rawBody: string,
  applied: Set<ParamAdaptation>,
): boolean {
  const snippet = extractErrorSnippet(rawBody);
  const errorTexts = snippet !== "" && snippet !== rawBody ? [snippet, rawBody] : [rawBody];
  let adapted = false;

  const tokenLimitAdapted =
    applied.has("max_tokens_to_completion") || applied.has("max_completion_to_tokens");

  if (
    !tokenLimitAdapted &&
    "max_tokens" in payload &&
    matchesParamRejection(errorTexts, MAX_TOKENS_REJECTION_PATTERNS)
  ) {
    const maxTokens = payload.max_tokens;
    delete payload.max_tokens;
    payload.max_completion_tokens = maxTokens;
    applied.add("max_tokens_to_completion");
    adapted = true;
  } else if (
    !tokenLimitAdapted &&
    "max_completion_tokens" in payload &&
    matchesParamRejection(errorTexts, MAX_COMPLETION_TOKENS_REJECTION_PATTERNS)
  ) {
    const maxCompletionTokens = payload.max_completion_tokens;
    delete payload.max_completion_tokens;
    payload.max_tokens = maxCompletionTokens;
    applied.add("max_completion_to_tokens");
    adapted = true;
  }

  if (
    !applied.has("drop_temperature") &&
    "temperature" in payload &&
    matchesParamRejection(errorTexts, TEMPERATURE_REJECTION_PATTERNS)
  ) {
    delete payload.temperature;
    applied.add("drop_temperature");
    adapted = true;
  }

  return adapted;
}

interface ModelPricingEntry {
  match: RegExp;
  input: number;
  output: number;
  longContextThreshold?: number;
  longContextInput?: number;
  longContextOutput?: number;
}

// Approximate USD per 1M tokens for budget guardrails (with long-context tier thresholds).
const MODEL_PRICING_PER_MILLION: readonly ModelPricingEntry[] = [
  {
    match: /^gpt-6-luna\b/i,
    input: 0.1,
    output: 0.5,
    longContextThreshold: 272_000,
    longContextInput: 0.2,
    longContextOutput: 0.75,
  },
  {
    match: /^gpt-6\.1-terra\b/i,
    input: 1.0,
    output: 5.0,
    longContextThreshold: 272_000,
    longContextInput: 2.0,
    longContextOutput: 7.5,
  },
  {
    match: /^gpt-6\.2-sol\b/i,
    input: 2.0,
    output: 10.0,
    longContextThreshold: 272_000,
    longContextInput: 4.0,
    longContextOutput: 15.0,
  },
  {
    match: /^gpt-6\.3-astra\b/i,
    input: 8.0,
    output: 40.0,
    longContextThreshold: 272_000,
    longContextInput: 16.0,
    longContextOutput: 60.0,
  },
  {
    match: /^claude-haiku-5-5\b/i,
    input: 0.1,
    output: 0.5,
    longContextThreshold: 100_000,
    longContextInput: 0.5,
    longContextOutput: 2.5,
  },
  { match: /^claude-sonnet-5-6\b/i, input: 2.0, output: 10.0 },
  { match: /^claude-opus-5-6\b/i, input: 4.0, output: 20.0 },
  { match: /^gpt-4o-mini\b/i, input: 0.15, output: 0.6 },
  { match: /^gpt-4o\b/i, input: 2.5, output: 10.0 },
  { match: /^gpt-4\.1-mini\b/i, input: 0.4, output: 1.6 },
  { match: /^gpt-4\.1-nano\b/i, input: 0.1, output: 0.4 },
  { match: /^gpt-4\.1\b/i, input: 2.0, output: 8.0 },
  { match: /^claude-sonnet-4/i, input: 3.0, output: 15.0 },
  { match: /^claude-3-5-sonnet/i, input: 3.0, output: 15.0 },
  { match: /^claude-3-5-haiku/i, input: 0.8, output: 4.0 },
  { match: /^claude-opus/i, input: 15.0, output: 75.0 },
];

export function estimateUsageCostUsd(
  provider: SleeperProviderKind,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  if (provider === "ollama") return 0;
  const safePrompt = Math.max(0, Number.isFinite(promptTokens) ? promptTokens : 0);
  const safeCompletion = Math.max(0, Number.isFinite(completionTokens) ? completionTokens : 0);
  const matchedPricing = MODEL_PRICING_PER_MILLION.find((p) => p.match.test(model));
  const useLongContext =
    matchedPricing !== undefined &&
    matchedPricing.longContextThreshold !== undefined &&
    safePrompt > matchedPricing.longContextThreshold &&
    matchedPricing.longContextInput !== undefined &&
    matchedPricing.longContextOutput !== undefined;
  const inputRate = useLongContext
    ? (matchedPricing.longContextInput ?? matchedPricing.input)
    : (matchedPricing?.input ?? 1.0);
  const outputRate = useLongContext
    ? (matchedPricing.longContextOutput ?? matchedPricing.output)
    : (matchedPricing?.output ?? 3.0);
  const usd = (safePrompt / 1_000_000) * inputRate + (safeCompletion / 1_000_000) * outputRate;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

function isProviderKind(value: string): value is SleeperProviderKind {
  return (SLEEPER_PROVIDERS as readonly string[]).includes(value);
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function clampBoundedInt(
  raw: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new SleeperConfigError(
      "INVALID_CONFIG",
      `Invalid ${label}: expected a positive number (got ${String(raw)})`,
    );
  }
  return Math.min(Math.max(Math.trunc(raw), min), max);
}

function normalizeOllamaBaseUrl(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  }
  // If user passed e.g. "127.0.0.1:11434", only prepend http:// when it has no scheme at all.
  if (!trimmed.includes("://")) {
    return `http://${trimmed}/v1`;
  }
  return trimmed;
}

export function validateProviderBaseUrl(rawUrl: string, secrets: readonly string[] = []): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SleeperConfigError(
      "INVALID_PROVIDER_URL",
      `Invalid provider base URL '${redactSleeperSecrets(trimmed, secrets)}' (expected http:// or https:// URL)`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SleeperConfigError(
      "INVALID_PROVIDER_URL",
      `Unsupported provider URL scheme '${parsed.protocol}' in '${redactSleeperSecrets(trimmed, secrets)}' (only http: and https: are allowed)`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SleeperConfigError(
      "INVALID_PROVIDER_URL",
      `Provider base URL '${redactSleeperSecrets(trimmed, secrets)}' must not contain embedded credentials; pass credentials via API key environment variables or --api-key`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Resolves and validates the LLM provider configuration from explicit options and environment
 * variables before opening a sleep cycle.
 */
export function resolveProviderConfig(
  options: ResolveProviderOptions = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedProviderConfig {
  const secrets = collectSleeperSecrets({ apiKey: options.apiKey, baseUrl: options.baseUrl }, env);

  const explicitProvider = nonEmpty(options.provider);
  const envProvider = nonEmpty(env.LOREDESK_LLM_PROVIDER);
  const explicitBaseUrl = nonEmpty(options.baseUrl);
  const envBaseUrl = nonEmpty(env.LOREDESK_LLM_BASE_URL);
  const envAnthropicKey = nonEmpty(env.ANTHROPIC_API_KEY);
  const envOpenAiKey = nonEmpty(env.OPENAI_API_KEY);
  const envGenericKey = nonEmpty(env.LOREDESK_LLM_API_KEY);
  const envOllamaHost = nonEmpty(env.OLLAMA_HOST);

  let provider: SleeperProviderKind;
  if (explicitProvider !== undefined) {
    const normalized = explicitProvider.toLowerCase();
    if (!isProviderKind(normalized)) {
      throw new SleeperConfigError(
        "INVALID_CONFIG",
        `Unknown LLM provider '${explicitProvider}' (expected one of: ${SLEEPER_PROVIDERS.join(", ")})`,
      );
    }
    provider = normalized;
  } else if (envProvider !== undefined) {
    const normalized = envProvider.toLowerCase();
    if (!isProviderKind(normalized)) {
      throw new SleeperConfigError(
        "INVALID_CONFIG",
        `Unknown LOREDESK_LLM_PROVIDER '${envProvider}' (expected one of: ${SLEEPER_PROVIDERS.join(", ")})`,
      );
    }
    provider = normalized;
  } else if (explicitBaseUrl !== undefined || envBaseUrl !== undefined) {
    provider = "openai-compatible";
  } else if (envAnthropicKey !== undefined) {
    provider = "anthropic";
  } else if (envOpenAiKey !== undefined) {
    provider = "openai";
  } else if (envOllamaHost !== undefined) {
    provider = "ollama";
  } else {
    throw new SleeperConfigError(
      "NO_PROVIDER_CONFIGURED",
      "No LLM provider configured. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, LOREDESK_LLM_BASE_URL, or pass --provider ollama (supported providers: openai, anthropic, openai-compatible, ollama).",
    );
  }

  let apiKey: string | undefined = nonEmpty(options.apiKey) ?? envGenericKey;
  if (apiKey === undefined) {
    if (provider === "anthropic") apiKey = envAnthropicKey;
    else if (provider === "openai") apiKey = envOpenAiKey;
    else if (provider === "openai-compatible") apiKey = envOpenAiKey;
  }

  if ((provider === "openai" || provider === "anthropic") && apiKey === undefined) {
    const expectedVar = provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
    throw new SleeperConfigError(
      "MISSING_API_KEY",
      `Provider '${provider}' requires an API key. Set ${expectedVar} (or LOREDESK_LLM_API_KEY) or pass --api-key.`,
    );
  }

  let rawBaseUrl: string | undefined = explicitBaseUrl ?? envBaseUrl;
  if (rawBaseUrl === undefined) {
    if (provider === "ollama") {
      rawBaseUrl = envOllamaHost ? normalizeOllamaBaseUrl(envOllamaHost) : DEFAULT_BASE_URLS.ollama;
    } else if (provider === "openai-compatible") {
      throw new SleeperConfigError(
        "INVALID_PROVIDER_URL",
        "Provider 'openai-compatible' requires --base-url or LOREDESK_LLM_BASE_URL.",
      );
    } else {
      rawBaseUrl = DEFAULT_BASE_URLS[provider];
    }
  } else if (provider === "ollama" && !rawBaseUrl.includes("://")) {
    rawBaseUrl = normalizeOllamaBaseUrl(rawBaseUrl);
  }

  const baseUrl = validateProviderBaseUrl(rawBaseUrl, secrets);
  const model =
    nonEmpty(options.model) ??
    nonEmpty(env.LOREDESK_LLM_MODEL) ??
    nonEmpty(DEFAULT_MODELS[provider]);
  if (model === undefined) {
    throw new SleeperConfigError("INVALID_CONFIG", "Model is required.");
  }

  const timeoutMs = clampBoundedInt(
    options.timeoutMs,
    DEFAULT_PROVIDER_TIMEOUT_MS,
    MIN_PROVIDER_TIMEOUT_MS,
    MAX_PROVIDER_TIMEOUT_MS,
    "timeoutMs",
  );
  const maxResponseBytes = clampBoundedInt(
    options.maxResponseBytes,
    DEFAULT_MAX_RESPONSE_BYTES,
    MIN_MAX_RESPONSE_BYTES,
    MAX_MAX_RESPONSE_BYTES,
    "maxResponseBytes",
  );

  return {
    provider,
    model,
    baseUrl,
    ...(apiKey !== undefined ? { apiKey } : {}),
    timeoutMs,
    maxResponseBytes,
  };
}

function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const haystacks = [error.message];
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    haystacks.push(cause.message);
  } else if (typeof cause === "string") {
    haystacks.push(cause);
  }
  return haystacks.some((msg) => /redirect/i.test(msg));
}

function isTimeoutOrAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError";
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  providerLabel: string,
): Promise<string> {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore stream cancellation error.
      }
      throw new SleeperProviderError(
        "PROVIDER_RESPONSE_TOO_LARGE",
        `${providerLabel} response Content-Length (${declared} bytes) exceeds limit (${maxBytes} bytes)`,
        res.status,
      );
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new SleeperProviderError(
              "PROVIDER_RESPONSE_TOO_LARGE",
              `${providerLabel} response exceeded maximum size (${maxBytes} bytes)`,
              res.status,
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  }

  const text = await res.text();
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > maxBytes) {
    throw new SleeperProviderError(
      "PROVIDER_RESPONSE_TOO_LARGE",
      `${providerLabel} response (${byteLength} bytes) exceeded maximum size (${maxBytes} bytes)`,
      res.status,
    );
  }
  return text;
}

function buildEndpointUrl(config: ResolvedProviderConfig): string {
  const cleanBase = config.baseUrl.replace(/\/+$/, "");
  if (config.provider === "anthropic") {
    if (cleanBase.endsWith("/v1/messages")) return cleanBase;
    if (cleanBase.endsWith("/v1")) return `${cleanBase}/messages`;
    return `${cleanBase}/v1/messages`;
  }
  if (cleanBase.endsWith("/chat/completions")) return cleanBase;
  return `${cleanBase}/chat/completions`;
}

function extractErrorSnippet(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed === "") return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const err = parsed.error;
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
      return err.message.slice(0, 300);
    }
    if (typeof parsed.message === "string") {
      return parsed.message.slice(0, 300);
    }
  } catch {
    // Plain text error body.
  }
  return trimmed.slice(0, 300);
}

function toNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function parseProviderPayload(
  config: ResolvedProviderConfig,
  rawText: string,
  secrets: readonly string[],
): LlmCompletionResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      redactSleeperSecrets(
        `Provider '${config.provider}' returned non-JSON response body`,
        secrets,
      ),
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      `Provider '${config.provider}' returned an unexpected JSON payload`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  const responseModel =
    typeof obj.model === "string" && obj.model.trim() !== "" ? obj.model : config.model;

  if (config.provider === "anthropic") {
    const blocks = obj.content;
    if (!Array.isArray(blocks)) {
      throw new SleeperProviderError(
        "PROVIDER_INVALID_RESPONSE",
        "Anthropic response is missing a 'content' array",
      );
    }
    const textParts: string[] = [];
    for (const block of blocks) {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "text" &&
        typeof (block as Record<string, unknown>).text === "string"
      ) {
        textParts.push((block as Record<string, unknown>).text as string);
      }
    }
    const content = textParts.join("\n").trim();
    if (content === "") {
      throw new SleeperProviderError(
        "PROVIDER_INVALID_RESPONSE",
        "Anthropic response contained no text content",
      );
    }
    const rawUsage = (obj.usage ?? {}) as Record<string, unknown>;
    const promptTokens = toNonNegInt(rawUsage.input_tokens);
    const completionTokens = toNonNegInt(rawUsage.output_tokens);
    return {
      content,
      model: responseModel,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        estimated_cost_usd: estimateUsageCostUsd(
          config.provider,
          responseModel,
          promptTokens,
          completionTokens,
        ),
      },
    };
  }

  // OpenAI / OpenAI-compatible / Ollama chat completions shape
  const choices = obj.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      `Provider '${config.provider}' response is missing 'choices'`,
    );
  }
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  const message = firstChoice?.message as Record<string, unknown> | undefined;
  const rawContent = message?.content;
  let content = "";
  if (typeof rawContent === "string") {
    content = rawContent.trim();
  } else if (Array.isArray(rawContent)) {
    content = rawContent
      .map((part) =>
        part &&
        typeof part === "object" &&
        typeof (part as Record<string, unknown>).text === "string"
          ? ((part as Record<string, unknown>).text as string)
          : "",
      )
      .join("\n")
      .trim();
  }
  if (content === "") {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      `Provider '${config.provider}' returned empty message content`,
    );
  }
  const rawUsage = (obj.usage ?? {}) as Record<string, unknown>;
  const promptTokens = toNonNegInt(rawUsage.prompt_tokens);
  const completionTokens = toNonNegInt(rawUsage.completion_tokens);
  return {
    content,
    model: responseModel,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: toNonNegInt(rawUsage.total_tokens) || promptTokens + completionTokens,
      estimated_cost_usd: estimateUsageCostUsd(
        config.provider,
        responseModel,
        promptTokens,
        completionTokens,
      ),
    },
  };
}

/**
 * Creates a zero-dependency LLM HTTP client using ONLY native `fetch()`.
 * Never follows HTTP redirects (`redirect: "error"`) and redacts all secrets from errors.
 */
export function createLlmProvider(
  config: ResolvedProviderConfig,
  options: CreateLlmProviderOptions = {},
): LlmProvider {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const secrets = [
    ...collectSleeperSecrets({ apiKey: config.apiKey, baseUrl: config.baseUrl }),
    ...(options.secrets ?? []),
  ];
  const endpointUrl = buildEndpointUrl(config);
  const safeEndpointLabel = redactSleeperSecrets(endpointUrl, secrets);

  return {
    config,
    async completeJson(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      let payload: Record<string, unknown>;

      if (config.provider === "anthropic") {
        if (config.apiKey) {
          headers["x-api-key"] = config.apiKey;
        }
        headers["anthropic-version"] = "2023-06-01";
        payload = {
          model: config.model,
          max_tokens: request.maxTokens ?? 2048,
          ...(isAnthropicNoTemperatureModel(config.model)
            ? {}
            : { temperature: request.temperature ?? 0 }),
          system: request.system,
          messages: [{ role: "user", content: request.user }],
        };
      } else {
        if (config.apiKey) {
          headers.authorization = `Bearer ${config.apiKey}`;
        }
        const maxTokens = request.maxTokens ?? 2048;
        const isOpenAi = config.provider === "openai";
        payload = {
          model: config.model,
          ...(isOpenAi && isOpenAiReasoningModel(config.model)
            ? {}
            : { temperature: request.temperature ?? 0 }),
          ...(isOpenAi ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
          response_format: { type: "json_object" },
        };
      }

      const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
      const signal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal;

      const appliedAdaptations = new Set<ParamAdaptation>();
      let adaptationRetries = 0;

      while (true) {
        let res: Response;
        try {
          res = await fetchFn(endpointUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            redirect: "error",
            signal,
          });
        } catch (error) {
          if (isRedirectFetchError(error)) {
            throw new SleeperProviderError(
              "PROVIDER_REDIRECT_BLOCKED",
              redactSleeperSecrets(
                `Refused HTTP redirect from provider '${config.provider}' at ${safeEndpointLabel} to protect API credentials`,
                secrets,
              ),
            );
          }
          if (isTimeoutOrAbortError(error, signal)) {
            throw new SleeperProviderError(
              "PROVIDER_TIMEOUT",
              redactSleeperSecrets(
                `Request to provider '${config.provider}' timed out after ${config.timeoutMs}ms`,
                secrets,
              ),
            );
          }
          const detail = error instanceof Error ? error.message : String(error);
          throw new SleeperProviderError(
            "PROVIDER_NETWORK_ERROR",
            redactSleeperSecrets(
              `Network error calling provider '${config.provider}' (${safeEndpointLabel}): ${detail}`,
              secrets,
            ),
          );
        }

        if (REDIRECT_STATUSES.has(res.status)) {
          try {
            await res.body?.cancel();
          } catch {
            // Ignore cancellation error.
          }
          throw new SleeperProviderError(
            "PROVIDER_REDIRECT_BLOCKED",
            redactSleeperSecrets(
              `Refused HTTP ${res.status} redirect from provider '${config.provider}' at ${safeEndpointLabel} to protect API credentials`,
              secrets,
            ),
            res.status,
          );
        }

        const bodyText = await readBoundedResponseText(
          res,
          config.maxResponseBytes,
          config.provider,
        );

        if (!res.ok) {
          if (
            res.status === 400 &&
            config.provider !== "anthropic" &&
            adaptationRetries < MAX_PARAM_ADAPTATION_RETRIES &&
            adaptOpenAiPayloadForBadRequest(payload, bodyText, appliedAdaptations)
          ) {
            adaptationRetries += 1;
            continue;
          }

          const snippet = redactSleeperSecrets(extractErrorSnippet(bodyText), secrets);
          const suffix = snippet !== "" ? `: ${snippet}` : "";
          if (res.status === 401 || res.status === 403) {
            throw new SleeperProviderError(
              "PROVIDER_AUTH_ERROR",
              redactSleeperSecrets(
                `Provider '${config.provider}' authentication failed (HTTP ${res.status})${suffix}`,
                secrets,
              ),
              res.status,
            );
          }
          if (res.status === 429) {
            throw new SleeperProviderError(
              "PROVIDER_RATE_LIMITED",
              redactSleeperSecrets(
                `Provider '${config.provider}' rate limit exceeded (HTTP 429)${suffix}`,
                secrets,
              ),
              res.status,
            );
          }
          if (res.status >= 500) {
            throw new SleeperProviderError(
              "PROVIDER_SERVER_ERROR",
              redactSleeperSecrets(
                `Provider '${config.provider}' server error (HTTP ${res.status})${suffix}`,
                secrets,
              ),
              res.status,
            );
          }
          throw new SleeperProviderError(
            "PROVIDER_HTTP_ERROR",
            redactSleeperSecrets(
              `Provider '${config.provider}' returned HTTP ${res.status}${suffix}`,
              secrets,
            ),
            res.status,
          );
        }

        return parseProviderPayload(config, bodyText, secrets);
      }
    },
  };
}
