import {
  DEFAULT_EMBEDDING_BASE_URL,
  DEFAULT_SLEEP_BASE_URLS,
  extractUrlOrigin,
  getCuratedVaultModels,
  type LocalVaultStore,
  LoredeskError,
  type PinnedAddress,
  type VaultFetchModelsErrorCode,
  VaultFetchModelsErrorOutputSchema,
  VaultFetchModelsInputSchema,
  VaultFetchModelsOutputSchema,
  type VaultModelFilterMode,
  type VaultModelItem,
  type VaultModelKeySource,
  type VaultModelPurpose,
  type VaultSleepProvider,
  validateEmbeddingBaseUrl,
  validateSleepTestUrl,
  validateVaultEndpointUrlSyntax,
  type WebhookDnsLookup,
} from "@loredesk/core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { readBoundedBodyBytes } from "../bounded-body.js";
import { collectServerSleepSecrets, redactSleepValue } from "./sleep-redact.js";
import {
  executeVaultModelsGet,
  MAX_VAULT_MODELS_RESPONSE_BYTES,
  VaultModelsRedirectError,
  VaultModelsResponseTooLargeError,
  VaultModelsSsrfConnectError,
} from "./vault-models-transport.js";

export const VAULT_MODELS_MAX_BODY_BYTES = 16_384; // 16 KB
export const VAULT_MODELS_TIMEOUT_MS = 8_000;
export const VAULT_MODELS_MAX_ITEMS = 1_000;
export const VAULT_MODELS_MAX_ANTHROPIC_PAGES = 3;

const EMBEDDING_SEGMENT_RE = /(?:^|[-_/.:])(?:bge(?:-m3)?|e5|gte|(?:all-)?minilm)(?:$|[-_/.:])/;
const MEDIA_SEGMENT_RE = /(?:^|[-_/.:])(?:tts|audio|image)(?:$|[-_/.:])/;
const CODEX_SEGMENT_RE = /(?:^|[-_/.:])codex(?:$|[-_/.:])/;
const OPENAI_TEXT_MODEL_RE = /^(?:gpt-|o1|o3|o4)/;

const OBVIOUS_MEDIA_SUBSTRINGS = [
  "whisper",
  "dall-e",
  "gpt-image",
  "chatgpt-image",
  "gpt-live",
  "moderation",
  "realtime",
  "transcribe",
  "sora",
] as const;

const SLEEP_LEGACY_SUBSTRINGS = ["babbage", "davinci"] as const;

const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";

interface RawProviderModel {
  id: string;
  displayName?: string;
  timestampMs?: number;
}

class VaultModelsHttpError extends Error {
  readonly httpStatus: ContentfulStatusCode;
  readonly code: VaultFetchModelsErrorCode;
  readonly upstreamStatus: number | undefined;

  constructor(
    httpStatus: ContentfulStatusCode,
    code: VaultFetchModelsErrorCode,
    message: string,
    upstreamStatus?: number,
  ) {
    super(message);
    this.name = "VaultModelsHttpError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

function nonEmpty(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function defaultBaseUrlFor(purpose: VaultModelPurpose, provider: VaultSleepProvider): string {
  if (purpose === "sleep") {
    return DEFAULT_SLEEP_BASE_URLS[provider];
  }
  if (provider === "openai") return DEFAULT_EMBEDDING_BASE_URL;
  if (provider === "ollama") return DEFAULT_OLLAMA_BASE_URL;
  return "";
}

/**
 * Normalizes a validated provider Base URL into the model-listing endpoint URL,
 * preserving reverse-proxy path prefixes and never stripping them.
 */
export function buildVaultModelsRequestUrl(
  provider: VaultSleepProvider,
  baseUrl: URL,
  anthropicAfterId?: string,
): URL {
  const target = new URL(baseUrl.toString());
  target.search = "";
  target.hash = "";
  const cleanPath = target.pathname.replace(/\/+$/, "");

  if (provider === "ollama") {
    const stripped = cleanPath.endsWith("/v1") ? cleanPath.slice(0, -3) : cleanPath;
    target.pathname = `${stripped}/api/tags`;
    return target;
  }

  target.pathname = cleanPath.endsWith("/v1") ? `${cleanPath}/models` : `${cleanPath}/v1/models`;
  if (provider === "anthropic") {
    target.searchParams.set("limit", "1000");
    if (anthropicAfterId !== undefined) {
      target.searchParams.set("after_id", anthropicAfterId);
    }
  }
  return target;
}

function formatSafeOllamaAddress(baseUrl: URL): string {
  const cleanPath = baseUrl.pathname.replace(/\/+$/, "");
  const stripped = cleanPath.endsWith("/v1") ? cleanPath.slice(0, -3) : cleanPath;
  return `${baseUrl.origin}${stripped}`;
}

export function isEmbeddingLikeModelId(id: string): boolean {
  const lower = id.toLowerCase();
  if (lower.includes("embed")) return true;
  return EMBEDDING_SEGMENT_RE.test(lower);
}

function isObviousMediaOrModerationModelId(id: string): boolean {
  const lower = id.toLowerCase();
  for (const term of OBVIOUS_MEDIA_SUBSTRINGS) {
    if (lower.includes(term)) return true;
  }
  return MEDIA_SEGMENT_RE.test(lower);
}

function isSleepExcludedModelId(id: string, provider: VaultSleepProvider): boolean {
  if (isEmbeddingLikeModelId(id)) return true;
  if (isObviousMediaOrModerationModelId(id)) return true;
  const lower = id.toLowerCase();
  for (const term of SLEEP_LEGACY_SUBSTRINGS) {
    if (lower.includes(term)) return true;
  }
  if (provider === "openai") {
    if (lower.includes("deep-research")) return true;
    if (CODEX_SEGMENT_RE.test(lower)) return true;
  }
  return false;
}

function isOpenAiSleepWhitelistedModelId(id: string): boolean {
  let lower = id.toLowerCase();
  if (lower.startsWith("ft:")) {
    lower = lower.slice(3);
  }
  if (lower.startsWith("openai/")) {
    lower = lower.slice(7);
  }
  return OPENAI_TEXT_MODEL_RE.test(lower);
}

function ollamaMatchesCatalogId(candidateId: string, catalogId: string): boolean {
  if (candidateId === catalogId) return true;
  const candLower = candidateId.toLowerCase();
  const catLower = catalogId.toLowerCase();
  if (candLower === catLower) return true;
  if (!catLower.includes(":") && candLower === `${catLower}:latest`) return true;
  if (!candLower.includes(":") && `${candLower}:latest` === catLower) return true;
  return false;
}

function curatedRankForModel(
  purpose: VaultModelPurpose,
  provider: VaultSleepProvider,
  modelId: string,
): number {
  const curated = getCuratedVaultModels(purpose, provider);
  for (let i = 0; i < curated.length; i += 1) {
    const entry = curated[i];
    if (!entry) continue;
    if (provider === "ollama") {
      if (ollamaMatchesCatalogId(modelId, entry.id)) return i;
    } else if (modelId === entry.id) {
      return i;
    }
  }
  return Number.POSITIVE_INFINITY;
}

function filterAndSortModels(
  rawModels: readonly RawProviderModel[],
  purpose: VaultModelPurpose,
  provider: VaultSleepProvider,
): { models: VaultModelItem[]; filter: VaultModelFilterMode; truncatedByLimit: boolean } {
  let selected: RawProviderModel[];
  let filter: VaultModelFilterMode = "matched";

  if (purpose === "sleep") {
    selected = rawModels.filter((m) => {
      if (isSleepExcludedModelId(m.id, provider)) return false;
      if (provider === "openai" && !isOpenAiSleepWhitelistedModelId(m.id)) return false;
      return true;
    });
  } else {
    const matched = rawModels.filter((m) => isEmbeddingLikeModelId(m.id));
    if (matched.length > 0) {
      selected = matched;
    } else if ((provider === "custom" || provider === "ollama") && rawModels.length > 0) {
      const nonMedia = rawModels.filter((m) => !isObviousMediaOrModerationModelId(m.id));
      selected = nonMedia.length > 0 ? nonMedia : [...rawModels];
      filter = "fallback";
    } else {
      selected = [];
    }
  }

  const ranked = selected.map((item) => ({
    item,
    rank: curatedRankForModel(purpose, provider, item.id),
  }));

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const ta = a.item.timestampMs;
    const tb = b.item.timestampMs;
    if (ta !== undefined && tb !== undefined && ta !== tb) {
      return tb - ta;
    }
    if (ta !== undefined && tb === undefined) return -1;
    if (ta === undefined && tb !== undefined) return 1;
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });

  const truncatedByLimit = ranked.length > VAULT_MODELS_MAX_ITEMS;
  const slice = truncatedByLimit ? ranked.slice(0, VAULT_MODELS_MAX_ITEMS) : ranked;

  const models: VaultModelItem[] = slice.map(({ item }) => ({
    id: item.id,
    ...(item.displayName !== undefined ? { display_name: item.displayName } : {}),
  }));

  return { models, filter, truncatedByLimit };
}

function isValidModelString(value: string): boolean {
  if (value.length < 1 || value.length > 256) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

function containsKnownSecret(value: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    if (secret.length >= 3 && value.includes(secret)) {
      return true;
    }
  }
  return false;
}

function parseIsoTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseProviderModelsPage(
  provider: VaultSleepProvider,
  rawBody: string,
  allSecrets: readonly string[],
  seenIds: Set<string>,
  collected: RawProviderModel[],
): { hasMore: boolean; lastId?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    throw new VaultModelsHttpError(
      502,
      "PROVIDER_INVALID_RESPONSE",
      "Could not load models. Try again or enter a custom model ID.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VaultModelsHttpError(
      502,
      "PROVIDER_INVALID_RESPONSE",
      "Could not load models. Try again or enter a custom model ID.",
    );
  }

  const obj = parsed as Record<string, unknown>;
  const items = provider === "ollama" ? obj.models : obj.data;
  if (!Array.isArray(items)) {
    throw new VaultModelsHttpError(
      502,
      "PROVIDER_INVALID_RESPONSE",
      "Could not load models. Try again or enter a custom model ID.",
    );
  }

  for (const entry of items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;

    let rawId: string | undefined;
    let rawDisplayName: string | undefined;
    let timestampMs: number | undefined;

    if (provider === "ollama") {
      rawId =
        nonEmpty(typeof rec.name === "string" ? rec.name : undefined) ??
        nonEmpty(typeof rec.model === "string" ? rec.model : undefined);
      timestampMs = parseIsoTimestampMs(rec.modified_at);
    } else if (provider === "anthropic") {
      rawId = nonEmpty(typeof rec.id === "string" ? rec.id : undefined);
      rawDisplayName = nonEmpty(
        typeof rec.display_name === "string" ? rec.display_name : undefined,
      );
      timestampMs = parseIsoTimestampMs(rec.created_at);
    } else {
      rawId = nonEmpty(typeof rec.id === "string" ? rec.id : undefined);
      if (typeof rec.created === "number" && Number.isFinite(rec.created)) {
        timestampMs = rec.created * 1000;
      }
    }

    if (rawId === undefined || !isValidModelString(rawId)) continue;

    // Never allow any model ID or display_name containing a secret or modified by redaction.
    if (containsKnownSecret(rawId, allSecrets) || redactSleepValue(rawId, allSecrets) !== rawId) {
      continue;
    }

    let safeDisplayName: string | undefined;
    if (rawDisplayName !== undefined) {
      if (containsKnownSecret(rawDisplayName, allSecrets)) {
        continue;
      }
      if (
        isValidModelString(rawDisplayName) &&
        redactSleepValue(rawDisplayName, allSecrets) === rawDisplayName
      ) {
        safeDisplayName = rawDisplayName;
      }
    }

    if (seenIds.has(rawId)) continue;
    seenIds.add(rawId);

    collected.push({
      id: rawId,
      ...(safeDisplayName !== undefined ? { displayName: safeDisplayName } : {}),
      ...(timestampMs !== undefined ? { timestampMs } : {}),
    });
  }

  if (provider === "anthropic") {
    const hasMore = obj.has_more === true;
    const lastId = nonEmpty(typeof obj.last_id === "string" ? obj.last_id : undefined);
    if (hasMore && lastId === undefined) {
      throw new VaultModelsHttpError(
        502,
        "PROVIDER_INVALID_RESPONSE",
        "Could not load models. Try again or enter a custom model ID.",
      );
    }
    return { hasMore, ...(lastId !== undefined ? { lastId } : {}) };
  }

  return { hasMore: false };
}

function mapUpstreamStatusError(status: number): VaultModelsHttpError {
  if (status === 401) {
    return new VaultModelsHttpError(
      502,
      "PROVIDER_UNAUTHORIZED",
      "Invalid API key (401). Check the key and try again.",
      401,
    );
  }
  if (status === 403) {
    return new VaultModelsHttpError(
      502,
      "PROVIDER_FORBIDDEN",
      "Access denied (403). Check the key's permissions.",
      403,
    );
  }
  if (status === 404 || status === 405) {
    return new VaultModelsHttpError(
      502,
      "PROVIDER_NOT_FOUND",
      "Model listing is not available at this address. Check the Base URL or enter a custom model ID.",
      status,
    );
  }
  if (status === 429) {
    return new VaultModelsHttpError(
      502,
      "PROVIDER_RATE_LIMITED",
      "Too many requests (429). Try again shortly or enter a custom model ID.",
      429,
    );
  }
  if (status >= 300 && status < 400) {
    return new VaultModelsHttpError(
      502,
      "PROVIDER_REDIRECT",
      "Provider redirect blocked. Check the Base URL.",
      status,
    );
  }
  return new VaultModelsHttpError(
    502,
    "PROVIDER_ERROR",
    "Could not load models. Try again or enter a custom model ID.",
    status,
  );
}

function abortReasonToError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim() !== "") return new Error(reason);
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReasonToError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonToError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isTimeoutError(error: unknown, timeoutSignal: AbortSignal): boolean {
  if (timeoutSignal.aborted) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError";
}

function classifySleepUrlValidationError(err: unknown): VaultModelsHttpError {
  if (err instanceof LoredeskError) {
    const msg = err.message.toLowerCase();
    if (msg.includes("failed to resolve") || msg.includes("resolved to no addresses")) {
      return new VaultModelsHttpError(
        502,
        "PROVIDER_UNREACHABLE",
        "Could not load models. Try again or enter a custom model ID.",
      );
    }
    return new VaultModelsHttpError(
      400,
      "SSRF_BLOCKED",
      "URL blocked by SSRF policy. Check the Base URL.",
    );
  }
  return new VaultModelsHttpError(
    400,
    "SSRF_BLOCKED",
    "URL blocked by SSRF policy. Check the Base URL.",
  );
}

export interface HandleVaultModelsDeps {
  getVault: () => LocalVaultStore;
  env: Record<string, string | undefined>;
  requireVaultAdmin: (c: Context, requireWriteScope: boolean) => Promise<string>;
  redactAndRespondError: (
    c: Context,
    error: unknown,
    extraSecrets?: readonly string[],
  ) => Promise<Response>;
  sleepTestFetch?: typeof globalThis.fetch;
  sleepTestLookup?: WebhookDnsLookup;
  sleepTestAllowPrivate?: boolean;
  /** Per-app in-flight fetch slots keyed by `${actor}\0${purpose}` (max 1 active per key). */
  inFlightSlots: Set<string>;
}

export async function handleVaultModelsPost(
  c: Context,
  deps: HandleVaultModelsDeps,
): Promise<Response> {
  c.header("Cache-Control", "no-store");

  let actor: string;
  try {
    actor = await deps.requireVaultAdmin(c, true);
  } catch (error) {
    return deps.redactAndRespondError(c, error);
  }

  let rawBodyBytes: Uint8Array;
  try {
    rawBodyBytes = await readBoundedBodyBytes(
      c.req.raw,
      VAULT_MODELS_MAX_BODY_BYTES,
      "Request body",
    );
  } catch (error) {
    if (error instanceof LoredeskError && error.code === "PAYLOAD_TOO_LARGE") {
      return deps.redactAndRespondError(c, error);
    }
    return respondModelsError(c, 400, "INVALID_INPUT", "Invalid request body.", undefined, []);
  }

  const rawText = new TextDecoder().decode(rawBodyBytes);
  if (rawText.trim() === "") {
    return respondModelsError(c, 400, "INVALID_INPUT", "Invalid request body.", undefined, []);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch {
    return respondModelsError(c, 400, "INVALID_INPUT", "Invalid request body.", undefined, []);
  }

  const parsedInput = VaultFetchModelsInputSchema.safeParse(parsedJson);
  if (!parsedInput.success) {
    return respondModelsError(
      c,
      400,
      "INVALID_INPUT",
      "Invalid request parameters.",
      undefined,
      [],
    );
  }

  const input = parsedInput.data;
  const { purpose, provider } = input;
  const providedKey = nonEmpty(input.api_key);
  const useSavedKey = input.use_saved_key !== false;

  const vault = deps.getVault();
  let vaultSecrets: string[] = [];
  try {
    vaultSecrets = await vault.collectVaultSecrets(deps.env);
  } catch {
    vaultSecrets = [];
  }
  const allSecrets = collectServerSleepSecrets(deps.env, [
    ...vaultSecrets,
    ...(providedKey !== undefined ? [providedKey] : []),
  ]);

  if (purpose === "embeddings" && provider === "anthropic") {
    return respondModelsError(
      c,
      400,
      "UNSUPPORTED_PROVIDER",
      "Anthropic does not support embeddings.",
      undefined,
      allSecrets,
    );
  }

  const slotKey = `${actor}\0${purpose}`;
  if (deps.inFlightSlots.has(slotKey)) {
    return respondModelsError(
      c,
      429,
      "RATE_LIMITED",
      "Too many requests (429). Try again shortly or enter a custom model ID.",
      undefined,
      allSecrets,
    );
  }

  deps.inFlightSlots.add(slotKey);
  let slotReleased = false;
  const releaseSlot = () => {
    if (!slotReleased) {
      slotReleased = true;
      deps.inFlightSlots.delete(slotKey);
    }
  };

  const clientSignal = c.req.raw.signal;
  const onClientAbort = () => {
    releaseSlot();
  };
  if (clientSignal.aborted) {
    releaseSlot();
    return respondModelsError(
      c,
      504,
      "TIMEOUT",
      "Timed out after 8s. Try again or enter a custom model ID.",
      undefined,
      allSecrets,
    );
  }
  clientSignal.addEventListener("abort", onClientAbort, { once: true });

  const timeoutSignal = AbortSignal.timeout(VAULT_MODELS_TIMEOUT_MS);
  const operationSignal = AbortSignal.any([timeoutSignal, clientSignal]);

  try {
    // Load stored vault credential ONLY for the requested purpose (never env, never cross-purpose).
    const storedSleep = purpose === "sleep" ? await vault.getSleepLlmForTest(deps.env) : null;
    const storedEmb =
      purpose === "embeddings" ? await vault.getEmbeddingsApiForTest(deps.env) : null;

    const storedProviderMatches =
      purpose === "sleep"
        ? storedSleep !== null && storedSleep.provider === provider
        : storedEmb !== null && storedEmb.provider.trim().toLowerCase() === provider;
    const storedBaseUrl =
      purpose === "sleep" ? nonEmpty(storedSleep?.base_url) : nonEmpty(storedEmb?.base_url);
    const storedSecret =
      purpose === "sleep" ? nonEmpty(storedSleep?.secret) : nonEmpty(storedEmb?.secret);

    const rawBaseUrl =
      nonEmpty(input.base_url) ??
      (storedProviderMatches ? storedBaseUrl : undefined) ??
      nonEmpty(defaultBaseUrlFor(purpose, provider));

    if (rawBaseUrl === undefined) {
      throw new VaultModelsHttpError(400, "BASE_URL_REQUIRED", "Enter a Base URL to fetch models.");
    }

    // Strict Base URL syntax check: http(s), no whitespace, no credentials, no query/fragment.
    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = validateVaultEndpointUrlSyntax(rawBaseUrl, "Base URL");
    } catch (syntaxErr) {
      const msg = syntaxErr instanceof Error ? syntaxErr.message.toLowerCase() : "";
      if (msg.includes("protocol")) {
        throw new VaultModelsHttpError(
          400,
          "SSRF_BLOCKED",
          "URL blocked by SSRF policy. Check the Base URL.",
        );
      }
      throw new VaultModelsHttpError(400, "INVALID_INPUT", "Invalid Base URL.");
    }

    if (
      parsedBaseUrl.search !== "" ||
      parsedBaseUrl.hash !== "" ||
      rawBaseUrl.includes("?") ||
      rawBaseUrl.includes("#")
    ) {
      throw new VaultModelsHttpError(
        400,
        "INVALID_INPUT",
        "Base URL must not include a query string or fragment.",
      );
    }

    if (purpose === "embeddings") {
      try {
        validateEmbeddingBaseUrl(rawBaseUrl);
      } catch {
        throw new VaultModelsHttpError(
          400,
          "SSRF_BLOCKED",
          "URL blocked by SSRF policy. Check the Base URL.",
        );
      }
    }

    // Resolve key strictly from provided api_key or same-purpose/same-provider/same-origin Vault key.
    let effectiveKey: string | undefined;
    let keySource: VaultModelKeySource = "none";

    if (providedKey !== undefined) {
      effectiveKey = providedKey;
      keySource = "provided";
    } else if (useSavedKey && storedSecret !== undefined) {
      const requestedOrigin = extractUrlOrigin(rawBaseUrl);
      const savedOrigin = extractUrlOrigin(
        storedBaseUrl ?? (purpose === "embeddings" ? DEFAULT_EMBEDDING_BASE_URL : ""),
      );
      const originMatches =
        requestedOrigin !== null && savedOrigin !== null && requestedOrigin === savedOrigin;

      if (storedProviderMatches && originMatches) {
        effectiveKey = storedSecret;
        keySource = "saved";
      } else if (provider === "openai" || provider === "anthropic") {
        throw new VaultModelsHttpError(
          400,
          "SAVED_KEY_MISMATCH",
          "Saved key belongs to a different provider or address. Enter a new API key.",
        );
      }
    } else if (provider === "openai" || provider === "anthropic") {
      throw new VaultModelsHttpError(400, "API_KEY_REQUIRED", "Enter an API key to fetch models.");
    }

    const allowPrivate = deps.sleepTestAllowPrivate ?? false;
    const validateOpts = {
      allowPrivate,
      ...(deps.sleepTestLookup !== undefined ? { lookup: deps.sleepTestLookup } : {}),
    };

    // Validate base URL via SSRF policy (with overall timeout & abort).
    try {
      await raceWithSignal(validateSleepTestUrl(rawBaseUrl, validateOpts), operationSignal);
    } catch (err) {
      if (isTimeoutError(err, timeoutSignal)) {
        throw new VaultModelsHttpError(
          504,
          "TIMEOUT",
          "Timed out after 8s. Try again or enter a custom model ID.",
        );
      }
      throw classifySleepUrlValidationError(err);
    }

    const headers: Record<string, string> = { accept: "application/json" };
    if (provider === "anthropic") {
      headers["anthropic-version"] = "2023-06-01";
      if (effectiveKey !== undefined) {
        headers["x-api-key"] = effectiveKey;
      }
    } else if (effectiveKey !== undefined) {
      headers.authorization = `Bearer ${effectiveKey}`;
    }

    const collected: RawProviderModel[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let remainingBytes = MAX_VAULT_MODELS_RESPONSE_BYTES;
    let truncatedByPages = false;
    let afterId: string | undefined;
    const maxPages = provider === "anthropic" ? VAULT_MODELS_MAX_ANTHROPIC_PAGES : 1;

    for (let page = 1; page <= maxPages; page += 1) {
      const requestUrl = buildVaultModelsRequestUrl(provider, parsedBaseUrl, afterId);

      // Validate final request URL and obtain pinned addresses.
      let addresses: readonly PinnedAddress[];
      try {
        const validated = await raceWithSignal(
          validateSleepTestUrl(requestUrl.toString(), validateOpts),
          operationSignal,
        );
        addresses = validated.addresses;
      } catch (err) {
        if (isTimeoutError(err, timeoutSignal)) {
          throw new VaultModelsHttpError(
            504,
            "TIMEOUT",
            "Timed out after 8s. Try again or enter a custom model ID.",
          );
        }
        throw classifySleepUrlValidationError(err);
      }

      let response: { status: number; body: string; bytesRead: number };
      try {
        response = await executeVaultModelsGet({
          url: requestUrl,
          addresses,
          allowPrivate,
          headers,
          maxBytes: remainingBytes,
          signal: operationSignal,
          ...(deps.sleepTestFetch !== undefined ? { fetchImpl: deps.sleepTestFetch } : {}),
        });
      } catch (err) {
        if (err instanceof VaultModelsRedirectError) {
          throw new VaultModelsHttpError(
            502,
            "PROVIDER_REDIRECT",
            "Provider redirect blocked. Check the Base URL.",
            err.statusCode,
          );
        }
        if (err instanceof VaultModelsResponseTooLargeError) {
          throw new VaultModelsHttpError(
            502,
            "RESPONSE_TOO_LARGE",
            "Could not load models. Try again or enter a custom model ID.",
          );
        }
        if (err instanceof VaultModelsSsrfConnectError) {
          throw new VaultModelsHttpError(
            400,
            "SSRF_BLOCKED",
            "URL blocked by SSRF policy. Check the Base URL.",
          );
        }
        if (isTimeoutError(err, timeoutSignal)) {
          throw new VaultModelsHttpError(
            504,
            "TIMEOUT",
            "Timed out after 8s. Try again or enter a custom model ID.",
          );
        }
        throw new VaultModelsHttpError(
          502,
          "PROVIDER_UNREACHABLE",
          provider === "ollama"
            ? `Ollama not reachable at ${formatSafeOllamaAddress(parsedBaseUrl)}. Check that Ollama is running.`
            : "Could not load models. Try again or enter a custom model ID.",
        );
      }

      remainingBytes -= response.bytesRead;
      if (remainingBytes < 0) {
        throw new VaultModelsHttpError(
          502,
          "RESPONSE_TOO_LARGE",
          "Could not load models. Try again or enter a custom model ID.",
        );
      }

      if (response.status < 200 || response.status >= 300) {
        throw mapUpstreamStatusError(response.status);
      }

      const pageMeta = parseProviderModelsPage(
        provider,
        response.body,
        allSecrets,
        seenIds,
        collected,
      );

      if (!pageMeta.hasMore) {
        break;
      }

      if (page === maxPages) {
        truncatedByPages = true;
        break;
      }

      const nextCursor = pageMeta.lastId;
      if (nextCursor === undefined || seenCursors.has(nextCursor)) {
        throw new VaultModelsHttpError(
          502,
          "PROVIDER_INVALID_RESPONSE",
          "Could not load models. Try again or enter a custom model ID.",
        );
      }
      seenCursors.add(nextCursor);
      afterId = nextCursor;
    }

    const totalUnfiltered = collected.length;
    const { models, filter, truncatedByLimit } = filterAndSortModels(collected, purpose, provider);

    const payload = VaultFetchModelsOutputSchema.parse(
      redactSleepValue(
        {
          ok: true as const,
          purpose,
          provider,
          models,
          total_unfiltered: totalUnfiltered,
          filter,
          truncated: truncatedByLimit || truncatedByPages,
          key_source: keySource,
        },
        allSecrets,
      ),
    );

    return c.json(payload, 200);
  } catch (err) {
    if (err instanceof VaultModelsHttpError) {
      return respondModelsError(
        c,
        err.httpStatus,
        err.code,
        err.message,
        err.upstreamStatus,
        allSecrets,
      );
    }
    return respondModelsError(
      c,
      502,
      "PROVIDER_ERROR",
      "Could not load models. Try again or enter a custom model ID.",
      undefined,
      allSecrets,
    );
  } finally {
    clientSignal.removeEventListener("abort", onClientAbort);
    releaseSlot();
  }
}

function respondModelsError(
  c: Context,
  httpStatus: ContentfulStatusCode,
  code: VaultFetchModelsErrorCode,
  message: string,
  statusCode: number | undefined,
  secrets: readonly string[],
): Response {
  c.header("Cache-Control", "no-store");
  const body = VaultFetchModelsErrorOutputSchema.parse(
    redactSleepValue(
      {
        ok: false as const,
        error: {
          code,
          message,
          ...(statusCode !== undefined ? { status_code: statusCode } : {}),
        },
      },
      secrets,
    ),
  );
  return c.json(body, httpStatus);
}
