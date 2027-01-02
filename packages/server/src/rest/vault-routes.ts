import {
  assertSafeWebhookUrl,
  DEFAULT_EMBEDDING_BASE_URL,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_SLEEP_BASE_URLS,
  DEFAULT_SLEEP_MODELS,
  type Desk,
  extractUrlOrigin,
  hasReadRestrictions,
  hasWriteRestrictions,
  type LocalVaultStore,
  LoredeskError,
  mapError,
  maskWebhookUrl,
  PUBLIC_READ_ONLY_MESSAGE,
  parseActorId,
  VaultCredentialsListOutputSchema,
  VaultDeleteCredentialOutputSchema,
  VaultEmbeddingsApiCredentialSchema,
  VaultEmbeddingsTestInputSchema,
  VaultPutEmbeddingsApiInputSchema,
  VaultPutSleepLlmInputSchema,
  VaultPutWebhookInputSchema,
  VaultSleepLlmCredentialSchema,
  type VaultSleepProvider,
  VaultSleepTestInputSchema,
  VaultSleepTestOutputSchema,
  VaultStatusOutputSchema,
  type VaultStoredEmbeddingsApi,
  type VaultStoredSleepLlm,
  VaultWebhookTestOutputSchema,
  VaultWebhookUpsertOutputSchema,
  validateSleepTestUrl,
  type WebhookDnsLookup,
} from "@loredesk/core";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type AuthMode,
  isLoopbackHost,
  type ResolveBearerToken,
  resolveHttpPrincipal,
  resolvePrincipalAcl,
} from "../actor.js";
import { MAX_JSON_BODY_BYTES, readBoundedBodyBytes } from "../bounded-body.js";
import { isLoopbackOrigin } from "../security.js";
import { parseWebhookAllowPrivateEnv } from "../webhooks/index.js";
import { collectServerSleepSecrets, redactSleepSecrets, redactSleepValue } from "./sleep-redact.js";
import { handleVaultModelsPost } from "./vault-models.js";

const PROBE_TIMEOUT_MS = 10_000;

export interface RegisterVaultRoutesOptions {
  desk: Desk;
  authMode: AuthMode;
  defaultActor: string;
  resolveBearerToken?: ResolveBearerToken;
  allowLocalVault?: boolean;
  getVault: () => LocalVaultStore;
  env: Record<string, string | undefined>;
  sleepTestFetch?: typeof globalThis.fetch;
  sleepTestLookup?: WebhookDnsLookup;
  sleepTestAllowPrivate?: boolean;
}

function setNoStore(c: Context): void {
  c.header("Cache-Control", "no-store");
}

function nonEmpty(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new LoredeskError("INVALID_INPUT", "Malformed URL-encoded path parameter");
  }
}

async function parseJsonBody(request: Request, allowEmpty = false): Promise<unknown> {
  const bytes = await readBoundedBodyBytes(request, MAX_JSON_BODY_BYTES, "Request body");
  const text = new TextDecoder().decode(bytes);
  if (text.trim() === "") {
    if (allowEmpty) return {};
    throw new TypeError("Request body must be valid JSON");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("Request body must be valid JSON");
  }
}

function isSameHostOrigin(originHeader: string, request: Request): boolean {
  const trimmed = originHeader.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null") {
    return false;
  }
  let originUrl: URL;
  try {
    originUrl = new URL(trimmed);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return false;
  }

  const rawHost = request.headers.get("host")?.trim();
  let expectedHost: string;
  if (rawHost !== undefined && rawHost !== "") {
    if (/[\s@/?#\\,]/.test(rawHost)) {
      return false;
    }
    try {
      expectedHost = new URL(`${originUrl.protocol}//${rawHost}`).host;
    } catch {
      return false;
    }
  } else {
    try {
      expectedHost = new URL(request.url).host;
    } catch {
      return false;
    }
  }

  return originUrl.host.toLowerCase() === expectedHost.toLowerCase();
}

function providerDisplayName(provider: string): string {
  switch (provider.toLowerCase()) {
    case "openai":
      return "OpenAI";
    case "anthropic":
      return "Anthropic";
    case "ollama":
      return "Ollama";
    default:
      return "provider";
  }
}

function formatSafeUrl(url: URL): string {
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

function formatHttpProbeError(provider: string, status: number, safeBaseUrl: string): string {
  const label = providerDisplayName(provider);
  if (status === 401) {
    return `API key was rejected by ${label} (HTTP 401).`;
  }
  if (status === 403) {
    return `Access denied by ${label} (HTTP 403). Check your API key permissions.`;
  }
  if (status === 404) {
    return `Endpoint not found at ${safeBaseUrl}/models (HTTP 404). Check the Base URL.`;
  }
  if (status === 429) {
    return `Rate limited by ${label} (HTTP 429). Try again shortly.`;
  }
  if (status >= 500) {
    return `${label} returned a server error (HTTP ${status}).`;
  }
  return `Connection failed with HTTP ${status}.`;
}

function formatNetworkProbeError(
  error: unknown,
  provider: string,
  parsedUrl: URL,
  secrets: readonly string[],
): string {
  const safeUrl = formatSafeUrl(parsedUrl);
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  const causeCode =
    error instanceof Error &&
    typeof (error as { cause?: unknown }).cause === "object" &&
    (error as { cause?: { code?: unknown } }).cause !== null
      ? String((error as { cause?: { code?: unknown } }).cause?.code ?? "")
      : "";
  const combined = `${name} ${message} ${causeCode}`.toLowerCase();

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    combined.includes("timed out") ||
    combined.includes("timeout")
  ) {
    return `Connection to ${safeUrl} timed out after 10s.`;
  }
  if (combined.includes("redirect")) {
    return `Connection to ${safeUrl} failed: redirects are blocked for security.`;
  }

  const isLocal = isLoopbackHost(parsedUrl.hostname);
  if (
    isLocal &&
    (combined.includes("econnrefused") ||
      combined.includes("connection refused") ||
      combined.includes("fetch failed"))
  ) {
    if (provider.toLowerCase() === "ollama") {
      return `Could not reach ${safeUrl} — is Ollama running?`;
    }
    return `Could not reach ${safeUrl} — connection refused.`;
  }

  const scrubbed = redactSleepSecrets(message || "network error", secrets);
  return `Could not reach ${safeUrl}: ${scrubbed}`;
}

function normalizeSleepEnvProvider(raw: string | undefined): VaultSleepProvider | undefined {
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

function assertOriginMatchesForSecretReuse(
  requestedOrigin: string | null,
  allowedOrigin: string | null,
  message: string,
): void {
  if (requestedOrigin === null || allowedOrigin === null || requestedOrigin !== allowedOrigin) {
    throw new LoredeskError("INVALID_INPUT", message);
  }
}

function resolveSleepTestSecret(params: {
  submittedSecret: string | undefined;
  useSavedSecret: boolean | undefined;
  provider: VaultSleepProvider;
  baseUrl: string;
  env: Record<string, string | undefined>;
  storedSleep: VaultStoredSleepLlm | null;
}): string | undefined {
  const { submittedSecret, useSavedSecret, provider, baseUrl, env, storedSleep } = params;
  if (submittedSecret !== undefined) {
    return submittedSecret;
  }
  if (useSavedSecret === false || provider === "ollama") {
    return undefined;
  }

  const requestedOrigin = extractUrlOrigin(baseUrl);
  const envProvider = normalizeSleepEnvProvider(
    env.LOREDESK_SLEEP_PROVIDER ?? env.LOREDESK_LLM_PROVIDER,
  );
  const envBaseUrl = nonEmpty(env.LOREDESK_SLEEP_BASE_URL) ?? nonEmpty(env.LOREDESK_LLM_BASE_URL);
  const envGenericKey = nonEmpty(env.LOREDESK_SLEEP_API_KEY) ?? nonEmpty(env.LOREDESK_LLM_API_KEY);
  const envOpenAiKey = nonEmpty(env.OPENAI_API_KEY);
  const envAnthropicKey = nonEmpty(env.ANTHROPIC_API_KEY);

  const originError =
    "Cannot reuse configured API key with a different provider or base_url origin; supply an explicit secret in the request body.";

  if (envGenericKey !== undefined) {
    if (envProvider !== undefined && envProvider !== provider) {
      if (useSavedSecret === true) {
        throw new LoredeskError("INVALID_INPUT", originError);
      }
    } else {
      const allowedOrigin =
        envBaseUrl !== undefined
          ? extractUrlOrigin(envBaseUrl)
          : provider === "openai"
            ? extractUrlOrigin(DEFAULT_SLEEP_BASE_URLS.openai)
            : provider === "anthropic"
              ? extractUrlOrigin(DEFAULT_SLEEP_BASE_URLS.anthropic)
              : null;
      assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
      return envGenericKey;
    }
  } else if (provider === "openai" && envOpenAiKey !== undefined) {
    const allowedOrigin =
      envBaseUrl !== undefined
        ? extractUrlOrigin(envBaseUrl)
        : extractUrlOrigin(DEFAULT_SLEEP_BASE_URLS.openai);
    assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
    return envOpenAiKey;
  } else if (provider === "anthropic" && envAnthropicKey !== undefined) {
    const allowedOrigin =
      envBaseUrl !== undefined
        ? extractUrlOrigin(envBaseUrl)
        : extractUrlOrigin(DEFAULT_SLEEP_BASE_URLS.anthropic);
    assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
    return envAnthropicKey;
  } else if (provider === "custom" && envOpenAiKey !== undefined && envBaseUrl !== undefined) {
    const allowedOrigin = extractUrlOrigin(envBaseUrl);
    assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
    return envOpenAiKey;
  } else if (
    provider === "custom" &&
    envOpenAiKey !== undefined &&
    envBaseUrl === undefined &&
    useSavedSecret === true &&
    storedSleep?.provider !== "custom"
  ) {
    throw new LoredeskError("INVALID_INPUT", originError);
  }

  const storedSecret = nonEmpty(storedSleep?.secret);
  if (storedSleep !== null && storedSecret !== undefined) {
    if (storedSleep.provider === provider) {
      const allowedOrigin = extractUrlOrigin(storedSleep.base_url);
      assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
      return storedSecret;
    }
    if (useSavedSecret === true) {
      throw new LoredeskError("INVALID_INPUT", originError);
    }
  }

  return undefined;
}

function resolveEmbeddingsTestSecret(params: {
  candidateSecret: string | undefined;
  useSavedSecret: boolean | undefined;
  provider: string;
  baseUrl: string;
  env: Record<string, string | undefined>;
  storedEmb: VaultStoredEmbeddingsApi | null;
}): string | undefined {
  const { candidateSecret, useSavedSecret, provider, baseUrl, env, storedEmb } = params;
  if (candidateSecret !== undefined) {
    return candidateSecret;
  }
  const normalizedProvider = provider.trim().toLowerCase();
  if (useSavedSecret === false || normalizedProvider === "ollama") {
    return undefined;
  }

  const requestedOrigin = extractUrlOrigin(baseUrl);
  const envEmbKey =
    nonEmpty(env.LOREDESK_EMBEDDING_API_KEY) ?? nonEmpty(env.LOREDESK_EMBEDDINGS_API_KEY);
  const envEmbBaseUrl =
    nonEmpty(env.LOREDESK_EMBEDDING_BASE_URL) ?? nonEmpty(env.LOREDESK_EMBEDDINGS_BASE_URL);
  const originError =
    "Cannot reuse configured embeddings API key with a different provider or base_url origin; supply an explicit secret in the request body.";

  if (envEmbKey !== undefined) {
    const allowedOrigin =
      envEmbBaseUrl !== undefined
        ? extractUrlOrigin(envEmbBaseUrl)
        : normalizedProvider === "openai"
          ? extractUrlOrigin(DEFAULT_EMBEDDING_BASE_URL)
          : normalizedProvider === "anthropic"
            ? extractUrlOrigin(DEFAULT_SLEEP_BASE_URLS.anthropic)
            : null;
    assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
    return envEmbKey;
  }

  const storedSecret = nonEmpty(storedEmb?.secret);
  if (storedEmb !== null && storedSecret !== undefined) {
    if (storedEmb.provider.trim().toLowerCase() === normalizedProvider) {
      const allowedOrigin = extractUrlOrigin(storedEmb.base_url ?? DEFAULT_EMBEDDING_BASE_URL);
      assertOriginMatchesForSecretReuse(requestedOrigin, allowedOrigin, originError);
      return storedSecret;
    }
    if (useSavedSecret === true) {
      throw new LoredeskError("INVALID_INPUT", originError);
    }
  }

  return undefined;
}

/**
 * Registers `/api/v1/vault/*` and `/api/v1/sleep/test` routes with strict local-admin,
 * ACL, CSRF/Origin, Cache-Control: no-store, SSRF, and secret-redaction enforcement.
 * Fails closed with 403 FORBIDDEN when `allowLocalVault` is not explicitly enabled.
 */
export function registerVaultRoutes(app: Hono, options: RegisterVaultRoutesOptions): void {
  if (options.allowLocalVault !== true) {
    const denyLocalVault = (c: Context): Response => {
      setNoStore(c);
      const mapped = mapError(
        new LoredeskError("FORBIDDEN", "Local vault is disabled on this server instance."),
      );
      return c.json(mapped.body, mapped.status as ContentfulStatusCode);
    };
    app.all("/api/v1/vault", denyLocalVault);
    app.all("/api/v1/vault/*", denyLocalVault);
    app.all("/api/v1/sleep/test", denyLocalVault);
    return;
  }

  const { desk, authMode, defaultActor, getVault, env } = options;
  const fetchImpl = options.sleepTestFetch ?? globalThis.fetch;
  const inFlightModelFetches = new Set<string>();
  const actorOptions = {
    authMode,
    defaultActor,
    ...(options.resolveBearerToken !== undefined
      ? { resolveBearerToken: options.resolveBearerToken }
      : {}),
  };

  const redactAndRespondError = async (
    c: Context,
    error: unknown,
    extraSecrets: readonly string[] = [],
  ): Promise<Response> => {
    setNoStore(c);
    const mapped = mapError(error);
    if (
      error instanceof LoredeskError &&
      (error.code === "PUBLIC_READ_ONLY" || error.code === "UNAUTHORIZED")
    ) {
      return c.json(mapped.body, mapped.status as ContentfulStatusCode);
    }
    let vaultSecrets: string[] = [];
    try {
      vaultSecrets = await getVault().collectVaultSecrets(env);
    } catch {
      vaultSecrets = [];
    }
    const allSecrets = collectServerSleepSecrets(env, [...vaultSecrets, ...extraSecrets]);
    return c.json(redactSleepValue(mapped.body, allSecrets), mapped.status as ContentfulStatusCode);
  };

  const requireVaultAdmin = async (c: Context, requireWriteScope: boolean): Promise<string> => {
    setNoStore(c);

    // Enforce Origin / Sec-Fetch-Site CSRF protection on every vault and test endpoint.
    const secFetchSite = c.req.raw.headers.get("sec-fetch-site");
    if (secFetchSite !== null && secFetchSite.trim().toLowerCase() === "cross-site") {
      throw new LoredeskError("FORBIDDEN", "Cross-site request rejected for vault endpoint.");
    }
    const origin = c.req.raw.headers.get("origin");
    if (origin !== null) {
      const validOrigin =
        authMode === "local" ? isLoopbackOrigin(origin) : isSameHostOrigin(origin, c.req.raw);
      if (!validOrigin) {
        throw new LoredeskError("FORBIDDEN", "Cross-origin request rejected for vault endpoint.");
      }
    }

    const principal = await resolveHttpPrincipal(c.req.raw, desk, actorOptions);
    if (principal.kind === "anonymous") {
      throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
    }
    if (parseActorId(principal.actor).kind !== "human") {
      throw new LoredeskError(
        "FORBIDDEN",
        "Only human administrators can access or modify local vault credentials.",
        { actor: principal.actor },
      );
    }
    const acl = await resolvePrincipalAcl(principal, desk);
    if (hasReadRestrictions(acl) || hasWriteRestrictions(acl)) {
      throw new LoredeskError(
        "FORBIDDEN",
        "Accessing local vault credentials requires unrestricted full-desk ACL access.",
        { actor: principal.actor },
      );
    }
    if (principal.scopes !== undefined) {
      if (requireWriteScope && !principal.scopes.includes("mcp:write")) {
        throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:write' scope");
      }
      if (
        !requireWriteScope &&
        !principal.scopes.includes("mcp:read") &&
        !principal.scopes.includes("mcp:write")
      ) {
        throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:read' scope");
      }
    }

    return principal.actor;
  };

  // GET /api/v1/vault/status
  app.get("/api/v1/vault/status", async (c) => {
    setNoStore(c);
    try {
      await requireVaultAdmin(c, false);
      const status = await getVault().getStatus(env);
      return c.json(VaultStatusOutputSchema.parse(status), 200);
    } catch (error) {
      return redactAndRespondError(c, error);
    }
  });

  // GET /api/v1/vault/credentials
  app.get("/api/v1/vault/credentials", async (c) => {
    setNoStore(c);
    try {
      await requireVaultAdmin(c, false);
      const list = await getVault().listCredentials(env);
      return c.json(VaultCredentialsListOutputSchema.parse(list), 200);
    } catch (error) {
      return redactAndRespondError(c, error);
    }
  });

  // POST /api/v1/vault/models
  app.post("/api/v1/vault/models", async (c) =>
    handleVaultModelsPost(c, {
      getVault,
      env,
      requireVaultAdmin,
      redactAndRespondError,
      ...(options.sleepTestFetch !== undefined ? { sleepTestFetch: options.sleepTestFetch } : {}),
      ...(options.sleepTestLookup !== undefined
        ? { sleepTestLookup: options.sleepTestLookup }
        : {}),
      ...(options.sleepTestAllowPrivate !== undefined
        ? { sleepTestAllowPrivate: options.sleepTestAllowPrivate }
        : {}),
      inFlightSlots: inFlightModelFetches,
    }),
  );

  // POST /api/v1/vault/credentials/embeddings_api/test
  app.post("/api/v1/vault/credentials/embeddings_api/test", async (c) => {
    setNoStore(c);
    let candidateSecret: string | undefined;
    try {
      await requireVaultAdmin(c, true);
      const body = VaultEmbeddingsTestInputSchema.parse(await parseJsonBody(c.req.raw, true));
      candidateSecret = nonEmpty(body.secret);

      const vault = getVault();
      const [resolved, storedEmb] = await Promise.all([
        vault.resolveEmbeddingsConfig(env),
        vault.getEmbeddingsApiForTest(env),
      ]);
      const provider = nonEmpty(body.provider) ?? resolved?.provider ?? "openai";
      const baseUrl = nonEmpty(body.base_url) ?? resolved?.baseUrl ?? DEFAULT_EMBEDDING_BASE_URL;
      const model = nonEmpty(body.model) ?? resolved?.model ?? DEFAULT_EMBEDDING_MODEL;

      const effectiveSecret = resolveEmbeddingsTestSecret({
        candidateSecret,
        useSavedSecret: body.use_saved_secret,
        provider,
        baseUrl,
        env,
        storedEmb,
      });

      const { url: parsedUrl } = await validateSleepTestUrl(baseUrl, {
        ...(options.sleepTestAllowPrivate !== undefined
          ? { allowPrivate: options.sleepTestAllowPrivate }
          : {}),
        ...(options.sleepTestLookup !== undefined ? { lookup: options.sleepTestLookup } : {}),
      });

      const vaultSecrets = await vault.collectVaultSecrets(env);
      const allSecrets = collectServerSleepSecrets(env, [
        ...vaultSecrets,
        ...(effectiveSecret !== undefined ? [effectiveSecret] : []),
      ]);

      if (provider.toLowerCase() !== "ollama" && effectiveSecret === undefined) {
        return c.json(
          VaultSleepTestOutputSchema.parse({
            ok: false,
            error: `API key is required to test ${providerDisplayName(provider)} embeddings.`,
          }),
          200,
        );
      }

      const safeBaseUrl = formatSafeUrl(parsedUrl);
      const probeUrl = `${safeBaseUrl}/models`;
      const headers: Record<string, string> = { accept: "application/json" };
      if (effectiveSecret !== undefined) {
        headers.authorization = `Bearer ${effectiveSecret}`;
      }

      const started = performance.now();
      let response: Response;
      try {
        response = await fetchImpl(probeUrl, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
      } catch (fetchErr) {
        return c.json(
          VaultSleepTestOutputSchema.parse({
            ok: false,
            error: redactSleepSecrets(
              formatNetworkProbeError(fetchErr, provider, parsedUrl, allSecrets),
              allSecrets,
            ),
          }),
          200,
        );
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      if (response.ok) {
        return c.json(
          VaultSleepTestOutputSchema.parse({
            ok: true,
            model,
            latency_ms: latencyMs,
          }),
          200,
        );
      }

      const friendly = formatHttpProbeError(provider, response.status, safeBaseUrl);
      return c.json(
        VaultSleepTestOutputSchema.parse({
          ok: false,
          status_code: response.status,
          error: redactSleepSecrets(friendly, allSecrets),
        }),
        200,
      );
    } catch (error) {
      return redactAndRespondError(
        c,
        error,
        candidateSecret !== undefined ? [candidateSecret] : [],
      );
    }
  });

  // POST /api/v1/vault/credentials/webhook/:id/test
  app.post("/api/v1/vault/credentials/webhook/:id/test", async (c) => {
    setNoStore(c);
    try {
      await requireVaultAdmin(c, true);
      const id = decodePathParam(c.req.param("id"));
      const vault = getVault();
      const target = await vault.getWebhookForTest(id, env);
      const maskedUrl = maskWebhookUrl(target.url);

      const allowPrivate =
        options.sleepTestAllowPrivate ??
        desk.webhooks.allowPrivate ??
        parseWebhookAllowPrivateEnv(env.LOREDESK_WEBHOOK_ALLOW_PRIVATE);

      const { url: parsedUrl } = await assertSafeWebhookUrl(target.url, {
        allowPrivate,
        ...(options.sleepTestLookup !== undefined ? { lookup: options.sleepTestLookup } : {}),
      });

      const vaultSecrets = await vault.collectVaultSecrets(env);
      const allSecrets = collectServerSleepSecrets(env, [...vaultSecrets, target.url]);

      const payload = JSON.stringify({
        event: "webhook.test",
        channel: target.channel,
        label: target.label,
        timestamp: desk.clock.now(),
        text: `Loredesk webhook test (${target.label})`,
      });

      const started = performance.now();
      let response: Response;
      try {
        response = await fetchImpl(parsedUrl.toString(), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "loredesk-vault-webhook-test/1",
          },
          body: payload,
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
      } catch (fetchErr) {
        const reason = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
        const safeErr = reason.toLowerCase().includes("redirect")
          ? "Webhook endpoint attempted a redirect, which is blocked for security."
          : `Could not deliver test webhook to ${maskedUrl}: ${redactSleepSecrets(reason, allSecrets)}`;
        return c.json(
          VaultWebhookTestOutputSchema.parse({
            ok: false,
            id: target.id,
            masked_url: maskedUrl,
            error: redactSleepSecrets(safeErr, allSecrets),
          }),
          200,
        );
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      if (response.ok) {
        return c.json(
          VaultWebhookTestOutputSchema.parse({
            ok: true,
            id: target.id,
            masked_url: maskedUrl,
            status_code: response.status,
            latency_ms: latencyMs,
          }),
          200,
        );
      }

      return c.json(
        VaultWebhookTestOutputSchema.parse({
          ok: false,
          id: target.id,
          masked_url: maskedUrl,
          status_code: response.status,
          error: redactSleepSecrets(
            `Webhook target ${maskedUrl} responded with HTTP ${response.status}.`,
            allSecrets,
          ),
        }),
        200,
      );
    } catch (error) {
      return redactAndRespondError(c, error);
    }
  });

  // PUT /api/v1/vault/credentials/:kind
  app.put("/api/v1/vault/credentials/:kind", async (c) => {
    setNoStore(c);
    let submittedSecret: string | undefined;
    try {
      await requireVaultAdmin(c, true);
      const kind = decodePathParam(c.req.param("kind"));
      const rawBody = await parseJsonBody(c.req.raw);
      if (typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody)) {
        const rec = rawBody as Record<string, unknown>;
        if (typeof rec.secret === "string") submittedSecret = nonEmpty(rec.secret);
        else if (typeof rec.url === "string") submittedSecret = nonEmpty(rec.url);
      }

      const vault = getVault();
      if (kind === "sleep_llm") {
        const input = VaultPutSleepLlmInputSchema.parse(rawBody);
        const result = await vault.setSleepLlm(input, env);
        return c.json(VaultSleepLlmCredentialSchema.parse(result), 200);
      }
      if (kind === "embeddings_api") {
        const input = VaultPutEmbeddingsApiInputSchema.parse(rawBody);
        const result = await vault.setEmbeddingsApi(input, env);
        return c.json(VaultEmbeddingsApiCredentialSchema.parse(result), 200);
      }
      if (kind === "webhook") {
        const input = VaultPutWebhookInputSchema.parse(rawBody);
        const result = await vault.upsertWebhook(input, env);
        return c.json(VaultWebhookUpsertOutputSchema.parse(result), 200);
      }
      throw new LoredeskError(
        "INVALID_INPUT",
        `Unknown vault credential kind '${kind}' (expected 'sleep_llm', 'embeddings_api', or 'webhook')`,
      );
    } catch (error) {
      return redactAndRespondError(
        c,
        error,
        submittedSecret !== undefined ? [submittedSecret] : [],
      );
    }
  });

  // DELETE /api/v1/vault/credentials/webhook/:id
  app.delete("/api/v1/vault/credentials/webhook/:id", async (c) => {
    setNoStore(c);
    try {
      await requireVaultAdmin(c, true);
      const id = decodePathParam(c.req.param("id"));
      const result = await getVault().removeWebhook(id, env);
      return c.json(VaultDeleteCredentialOutputSchema.parse(result), 200);
    } catch (error) {
      return redactAndRespondError(c, error);
    }
  });

  // DELETE /api/v1/vault/credentials/:kind
  app.delete("/api/v1/vault/credentials/:kind", async (c) => {
    setNoStore(c);
    try {
      await requireVaultAdmin(c, true);
      const kind = decodePathParam(c.req.param("kind"));
      if (kind !== "sleep_llm" && kind !== "embeddings_api" && kind !== "webhook") {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Unknown vault credential kind '${kind}' (expected 'sleep_llm', 'embeddings_api', or 'webhook')`,
        );
      }
      const result = await getVault().removeCredential(kind, env);
      return c.json(VaultDeleteCredentialOutputSchema.parse(result), 200);
    } catch (error) {
      return redactAndRespondError(c, error);
    }
  });

  // POST /api/v1/sleep/test
  app.post("/api/v1/sleep/test", async (c) => {
    setNoStore(c);
    let submittedSecret: string | undefined;
    try {
      await requireVaultAdmin(c, true);
      const body = VaultSleepTestInputSchema.parse(await parseJsonBody(c.req.raw, true));
      submittedSecret = nonEmpty(body.secret);

      const vault = getVault();
      const [resolved, storedSleep] = await Promise.all([
        vault.resolveSleepConfig(env),
        vault.getSleepLlmForTest(env),
      ]);

      const provider: VaultSleepProvider = body.provider ?? resolved?.provider ?? "openai";
      const resolvedMatches =
        resolved !== null && (body.provider === undefined || resolved.provider === provider);
      const baseUrl =
        nonEmpty(body.base_url) ??
        (resolvedMatches ? resolved.baseUrl : undefined) ??
        DEFAULT_SLEEP_BASE_URLS[provider];
      const model =
        nonEmpty(body.model) ??
        (resolvedMatches ? nonEmpty(resolved.model) : undefined) ??
        nonEmpty(DEFAULT_SLEEP_MODELS[provider]);

      if (!baseUrl || baseUrl.trim() === "") {
        throw new LoredeskError("INVALID_INPUT", "Provider base_url is required");
      }
      if (model === undefined) {
        throw new LoredeskError("INVALID_INPUT", "Model is required.");
      }

      const effectiveSecret = resolveSleepTestSecret({
        submittedSecret,
        useSavedSecret: body.use_saved_secret,
        provider,
        baseUrl,
        env,
        storedSleep,
      });

      const { url: parsedUrl } = await validateSleepTestUrl(baseUrl, {
        ...(options.sleepTestAllowPrivate !== undefined
          ? { allowPrivate: options.sleepTestAllowPrivate }
          : {}),
        ...(options.sleepTestLookup !== undefined ? { lookup: options.sleepTestLookup } : {}),
      });

      const vaultSecrets = await vault.collectVaultSecrets(env);
      const allSecrets = collectServerSleepSecrets(env, [
        ...vaultSecrets,
        ...(effectiveSecret !== undefined ? [effectiveSecret] : []),
      ]);

      if ((provider === "openai" || provider === "anthropic") && effectiveSecret === undefined) {
        return c.json(
          VaultSleepTestOutputSchema.parse({
            ok: false,
            error: `API key is required to test ${providerDisplayName(provider)}.`,
          }),
          200,
        );
      }

      const safeBaseUrl = formatSafeUrl(parsedUrl);
      const probeUrl = `${safeBaseUrl}/models`;
      const headers: Record<string, string> = { accept: "application/json" };
      if (provider === "anthropic") {
        if (effectiveSecret !== undefined) {
          headers["x-api-key"] = effectiveSecret;
        }
        headers["anthropic-version"] = "2023-06-01";
      } else if (effectiveSecret !== undefined) {
        headers.authorization = `Bearer ${effectiveSecret}`;
      }

      const started = performance.now();
      let response: Response;
      try {
        response = await fetchImpl(probeUrl, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
      } catch (fetchErr) {
        return c.json(
          VaultSleepTestOutputSchema.parse({
            ok: false,
            error: redactSleepSecrets(
              formatNetworkProbeError(fetchErr, provider, parsedUrl, allSecrets),
              allSecrets,
            ),
          }),
          200,
        );
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      if (response.ok) {
        return c.json(
          VaultSleepTestOutputSchema.parse({
            ok: true,
            model,
            latency_ms: latencyMs,
          }),
          200,
        );
      }

      const friendly = formatHttpProbeError(provider, response.status, safeBaseUrl);
      return c.json(
        VaultSleepTestOutputSchema.parse({
          ok: false,
          status_code: response.status,
          error: redactSleepSecrets(friendly, allSecrets),
        }),
        200,
      );
    } catch (error) {
      return redactAndRespondError(
        c,
        error,
        submittedSecret !== undefined ? [submittedSecret] : [],
      );
    }
  });
}
