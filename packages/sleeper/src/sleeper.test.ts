import { createDesk, createFakeClock, type Desk, openDatabase } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectSleeperSecrets,
  createLlmProvider,
  createLocalDeskAdapter,
  deterministicProposalId,
  estimateUsageCostUsd,
  formatSleeperRunReport,
  isAnthropicNoTemperatureModel,
  isOpenAiReasoningModel,
  parseStrictJsonObject,
  redactSleeperSecrets,
  resolveProviderConfig,
  runSleepCycle,
  runSleeperCli,
  SleeperConfigError,
  SleeperProviderError,
} from "./index.js";

const DAY_MS = 86_400_000;

function makeOpenAiResponse(jsonContent: unknown, promptTokens = 120, completionTokens = 60) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      model: "gpt-4o-mini",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: typeof jsonContent === "string" ? jsonContent : JSON.stringify(jsonContent),
          },
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("loredesk-sleeper redaction", () => {
  it("redacts API keys, tokens, headers, URL userinfo, and OAuth query params", () => {
    const secrets = collectSleeperSecrets(
      {
        apiKey: "custom-secret-value-1234",
        token: "ld_desk_token_987654321",
        baseUrl:
          "https://alice:superpass123@llm.internal:8080/v1?access_token=tok_abc999&refresh_token=ref_xyz888",
      },
      {
        OPENAI_API_KEY: "sk-proj-OpenAiSecretKey1234567890",
        ANTHROPIC_API_KEY: "sk-ant-api03-AnthropicSecretKey12345",
        GEMINI_API_KEY: "AIzaSyTestGeminiKey1234567890",
        LOREDESK_TOKEN: "ld_env_token_abcdef12345",
      },
    );

    const raw = [
      "OPENAI=sk-proj-OpenAiSecretKey1234567890",
      "ANTHROPIC=sk-ant-api03-AnthropicSecretKey12345",
      "GEMINI=AIzaSyTestGeminiKey1234567890",
      "XAI=xai-secretKeyValue99999",
      "GH=ghp_1234567890abcdef",
      "GHPAT=github_pat_11ABCDEF0123456789",
      "HEADER1=Authorization: Bearer super_bearer_secret_42",
      "HEADER2=x-api-key: another_secret_key_99",
      "DESK=ld_desk_token_987654321",
      "CUSTOM=custom-secret-value-1234",
      "URL=https://alice:superpass123@llm.internal:8080/v1?access_token=tok_abc999&refresh_token=ref_xyz888&id_token=idt_777&client_secret=cs_666&api_key=k_555",
    ].join("\n");

    const redacted = redactSleeperSecrets(raw, secrets);

    for (const forbidden of [
      "sk-proj-OpenAiSecretKey1234567890",
      "sk-ant-api03-AnthropicSecretKey12345",
      "AIzaSyTestGeminiKey1234567890",
      "xai-secretKeyValue99999",
      "ghp_1234567890abcdef",
      "github_pat_11ABCDEF0123456789",
      "super_bearer_secret_42",
      "another_secret_key_99",
      "ld_desk_token_987654321",
      "custom-secret-value-1234",
      "alice:superpass123",
      "superpass123",
      "tok_abc999",
      "ref_xyz888",
      "idt_777",
      "cs_666",
      "k_555",
    ]) {
      expect(redacted).not.toContain(forbidden);
    }

    expect(redacted).toContain("https://[REDACTED]@llm.internal:8080/v1");
    expect(redacted).toContain("access_token=[REDACTED]");
    expect(redacted).toContain("refresh_token=[REDACTED]");
    expect(redacted).toContain("id_token=[REDACTED]");
    expect(redacted).toContain("client_secret=[REDACTED]");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain("x-api-key: [REDACTED]");
  });
});

describe("loredesk-sleeper provider config and HTTP adapter", () => {
  it("throws NO_PROVIDER_CONFIGURED with actionable guidance when no LLM is configured", () => {
    expect(() => resolveProviderConfig({}, {})).toThrowError(SleeperConfigError);
    try {
      resolveProviderConfig({}, {});
    } catch (err) {
      expect(err).toBeInstanceOf(SleeperConfigError);
      const ce = err as SleeperConfigError;
      expect(ce.code).toBe("NO_PROVIDER_CONFIGURED");
      expect(ce.message).toContain("OPENAI_API_KEY");
      expect(ce.message).toContain("ANTHROPIC_API_KEY");
      expect(ce.message).toContain("LOREDESK_LLM_BASE_URL");
      expect(ce.message).toContain("--provider ollama");
    }
  });

  it("auto-detects providers from env in priority order", () => {
    expect(resolveProviderConfig({}, { OPENAI_API_KEY: "sk-test123456" })).toMatchObject({
      provider: "openai",
      model: "gpt-6-luna",
      baseUrl: "https://api.openai.com/v1",
    });

    expect(
      resolveProviderConfig(
        {},
        { ANTHROPIC_API_KEY: "sk-ant-test12345", OPENAI_API_KEY: "sk-test123456" },
      ),
    ).toMatchObject({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      baseUrl: "https://api.anthropic.com",
    });

    expect(
      resolveProviderConfig(
        {},
        { LOREDESK_LLM_BASE_URL: "http://127.0.0.1:8000/v1", LOREDESK_LLM_MODEL: "qwen2.5" },
      ),
    ).toMatchObject({
      provider: "openai-compatible",
      model: "qwen2.5",
      baseUrl: "http://127.0.0.1:8000/v1",
    });

    expect(resolveProviderConfig({}, { OLLAMA_HOST: "http://127.0.0.1:11434" })).toMatchObject({
      provider: "ollama",
      model: "qwen3.5:4b",
      baseUrl: "http://127.0.0.1:11434/v1",
    });

    expect(() =>
      resolveProviderConfig(
        { provider: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1" },
        {},
      ),
    ).toThrowError(new SleeperConfigError("INVALID_CONFIG", "Model is required."));
  });

  it("rejects non-http(s) URL schemes and embedded URL credentials with redacted error", () => {
    for (const badUrl of [
      "file:///etc/passwd",
      "data:text/plain,hello",
      "javascript:alert(1)",
      "ftp://example.com/v1",
    ]) {
      expect(() =>
        resolveProviderConfig({ provider: "openai-compatible", baseUrl: badUrl }, {}),
      ).toThrowError(SleeperConfigError);
      try {
        resolveProviderConfig({ provider: "openai-compatible", baseUrl: badUrl }, {});
      } catch (err) {
        expect((err as SleeperConfigError).code).toBe("INVALID_PROVIDER_URL");
      }
    }

    try {
      resolveProviderConfig(
        {
          provider: "openai-compatible",
          baseUrl: "https://user:topsecretpassword@example.com/v1",
        },
        {},
      );
      expect.unreachable("Should have thrown INVALID_PROVIDER_URL");
    } catch (err) {
      expect(err).toBeInstanceOf(SleeperConfigError);
      expect((err as SleeperConfigError).code).toBe("INVALID_PROVIDER_URL");
      expect((err as SleeperConfigError).message).not.toContain("topsecretpassword");
      expect((err as SleeperConfigError).message).toContain("[REDACTED]");
    }
  });

  it("formats requests and parses responses for OpenAI, Anthropic, OpenAI-compatible, and Ollama", async () => {
    // 1. OpenAI
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const openaiConfig = resolveProviderConfig(
      { provider: "openai", apiKey: "sk-openai-secret-1111" },
      {},
    );
    const openai = createLlmProvider(openaiConfig, {
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return makeOpenAiResponse({ ok: true }, 100, 50);
      },
    });
    const res1 = await openai.completeJson({ system: "sys", user: "usr" });
    expect(capturedUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect(capturedInit?.redirect).toBe("error");
    const openAiHeaders = (capturedInit?.headers ?? {}) as Record<string, string>;
    expect(openAiHeaders.authorization).toBe("Bearer sk-openai-secret-1111");
    expect(JSON.parse(String(capturedInit?.body))).toMatchObject({
      model: "gpt-6-luna",
      response_format: { type: "json_object" },
    });
    expect(res1.usage.prompt_tokens).toBe(100);
    expect(res1.usage.completion_tokens).toBe(50);

    // 2. Anthropic
    const anthropicConfig = resolveProviderConfig(
      { provider: "anthropic", apiKey: "sk-ant-secret-2222" },
      {},
    );
    const anthropic = createLlmProvider(anthropicConfig, {
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            id: "msg_1",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: '{"duplicates":[]}' }],
            usage: { input_tokens: 200, output_tokens: 40 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const res2 = await anthropic.completeJson({ system: "sys", user: "usr" });
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedInit?.redirect).toBe("error");
    const anthropicHeaders = (capturedInit?.headers ?? {}) as Record<string, string>;
    expect(anthropicHeaders["x-api-key"]).toBe("sk-ant-secret-2222");
    expect(anthropicHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(res2.content).toBe('{"duplicates":[]}');
    expect(res2.usage.prompt_tokens).toBe(200);
    expect(res2.usage.completion_tokens).toBe(40);

    // 3. Ollama (no API key, $0 cost)
    const ollamaConfig = resolveProviderConfig({ provider: "ollama" }, {});
    const ollama = createLlmProvider(ollamaConfig, {
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return makeOpenAiResponse({ stale: [] }, 500, 200);
      },
    });
    const res3 = await ollama.completeJson({ system: "sys", user: "usr" });
    expect(capturedUrl).toBe("http://127.0.0.1:11434/v1/chat/completions");
    const ollamaHeaders = (capturedInit?.headers ?? {}) as Record<string, string>;
    expect(ollamaHeaders.authorization).toBeUndefined();
    expect(res3.usage.estimated_cost_usd).toBe(0);
  });

  it("blocks HTTP redirects (301/302/307/308 and fetch redirect error) and never forwards credentials", async () => {
    for (const status of [301, 302, 307, 308]) {
      let callCount = 0;
      const cfg = resolveProviderConfig(
        {
          provider: "openai-compatible",
          baseUrl: "https://llm.example.test/v1",
          model: "custom-model",
          apiKey: "sk-never-forward-me-9999",
        },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          callCount += 1;
          expect(init?.redirect).toBe("error");
          return new Response("", {
            status,
            headers: { location: "https://evil.example.test/steal" },
          });
        },
      });
      await expect(provider.completeJson({ system: "s", user: "u" })).rejects.toMatchObject({
        code: "PROVIDER_REDIRECT_BLOCKED",
      });
      expect(callCount).toBe(1);
    }

    // Also test native fetch redirect: "error" TypeError path
    const anthropicCfg = resolveProviderConfig(
      { provider: "anthropic", apiKey: "sk-ant-never-forward-8888" },
      {},
    );
    const provider = createLlmProvider(anthropicCfg, {
      fetch: async () => {
        throw new TypeError("fetch failed: unexpected redirect");
      },
    });
    await expect(provider.completeJson({ system: "s", user: "u" })).rejects.toMatchObject({
      code: "PROVIDER_REDIRECT_BLOCKED",
    });
  });

  it("maps HTTP errors, timeouts, network errors, oversized responses, and invalid JSON with secret redaction", async () => {
    const secret = "sk-proj-UltraSecretApiKey55555";
    const cfg = resolveProviderConfig(
      {
        provider: "openai",
        apiKey: secret,
        timeoutMs: 1000,
        maxResponseBytes: 1024,
      },
      {},
    );

    // Status mappings (401, 403, 429, 500, 503, 400) + secret scrubbing in response body
    const cases: [number, string][] = [
      [401, "PROVIDER_AUTH_ERROR"],
      [403, "PROVIDER_AUTH_ERROR"],
      [429, "PROVIDER_RATE_LIMITED"],
      [500, "PROVIDER_SERVER_ERROR"],
      [503, "PROVIDER_SERVER_ERROR"],
      [400, "PROVIDER_HTTP_ERROR"],
    ];
    for (const [status, expectedCode] of cases) {
      const p = createLlmProvider(cfg, {
        fetch: async () =>
          new Response(
            JSON.stringify({ error: { message: `Bad key ${secret} Bearer ${secret}` } }),
            { status },
          ),
      });
      try {
        await p.completeJson({ system: "s", user: "u" });
        expect.unreachable(`Expected error for status ${status}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SleeperProviderError);
        const pe = err as SleeperProviderError;
        expect(pe.code).toBe(expectedCode);
        expect(pe.message).not.toContain(secret);
      }
    }

    // Timeout / abort
    const timeoutProvider = createLlmProvider(cfg, {
      fetch: async () => {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      },
    });
    await expect(timeoutProvider.completeJson({ system: "s", user: "u" })).rejects.toMatchObject({
      code: "PROVIDER_TIMEOUT",
    });

    // Network error with secret scrubbed
    const netProvider = createLlmProvider(cfg, {
      fetch: async () => {
        throw new Error(`ECONNREFUSED with key ${secret}`);
      },
    });
    try {
      await netProvider.completeJson({ system: "s", user: "u" });
      expect.unreachable("Expected network error");
    } catch (err) {
      expect((err as SleeperProviderError).code).toBe("PROVIDER_NETWORK_ERROR");
      expect((err as SleeperProviderError).message).not.toContain(secret);
    }

    // Oversized response body (> 1024 bytes)
    const bigBody = JSON.stringify({ choices: [{ message: { content: "x".repeat(4096) } }] });
    const bigProvider = createLlmProvider(cfg, {
      fetch: async () => new Response(bigBody, { status: 200 }),
    });
    await expect(bigProvider.completeJson({ system: "s", user: "u" })).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });

    // Non-JSON response
    const nonJsonProvider = createLlmProvider(cfg, {
      fetch: async () => new Response("<html>gateway error</html>", { status: 200 }),
    });
    await expect(nonJsonProvider.completeJson({ system: "s", user: "u" })).rejects.toMatchObject({
      code: "PROVIDER_INVALID_RESPONSE",
    });

    // Malformed / non-object JSON in parseStrictJsonObject
    expect(() => parseStrictJsonObject("not json")).toThrowError(SleeperProviderError);
    expect(() => parseStrictJsonObject("[1,2,3]")).toThrowError(SleeperProviderError);
    expect(parseStrictJsonObject('```json\n{"ok":true}\n```')).toEqual({ ok: true });
  });

  it("identifies OpenAI reasoning models and formats token/temperature parameters per provider", async () => {
    for (const model of [
      "o1",
      "o1-mini",
      "o3-mini",
      "o4-mini",
      "gpt-5",
      "gpt-5-mini",
      "gpt-6.2-sol",
      "openai/o3-mini",
      "OPENAI/GPT-6.2-SOL",
    ]) {
      expect(isOpenAiReasoningModel(model)).toBe(true);
    }
    for (const model of ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "claude-sonnet-4-5", "llama3.2"]) {
      expect(isOpenAiReasoningModel(model)).toBe(false);
    }

    // OpenAI sends max_completion_tokens (never max_tokens) and omits temperature
    // for all four curated GPT-6 models and other reasoning models; gpt-4o keeps temperature: 0.
    for (const reasoningModel of [
      "gpt-6-luna",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "gpt-5",
      "o1",
      "o3-mini",
      "o4-mini",
    ]) {
      let capturedBody: Record<string, unknown> | undefined;
      const cfg = resolveProviderConfig(
        { provider: "openai", model: reasoningModel, apiKey: "sk-openai-reasoning-1111" },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return makeOpenAiResponse({ ok: true });
        },
      });
      await provider.completeJson({ system: "sys", user: "usr", maxTokens: 1024 });
      expect(capturedBody?.max_completion_tokens).toBe(1024);
      expect(capturedBody).not.toHaveProperty("max_tokens");
      expect(capturedBody).not.toHaveProperty("temperature");
      expect(capturedBody?.response_format).toEqual({ type: "json_object" });
    }

    {
      let capturedBody: Record<string, unknown> | undefined;
      const cfg = resolveProviderConfig(
        { provider: "openai", model: "gpt-4o", apiKey: "sk-openai-gpt4o-2222" },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return makeOpenAiResponse({ ok: true });
        },
      });
      await provider.completeJson({ system: "sys", user: "usr", maxTokens: 1024 });
      expect(capturedBody?.max_completion_tokens).toBe(1024);
      expect(capturedBody).not.toHaveProperty("max_tokens");
      expect(capturedBody?.temperature).toBe(0);
      expect(capturedBody?.response_format).toEqual({ type: "json_object" });
    }

    // OpenAI-compatible keeps max_tokens and temperature by default
    {
      let capturedBody: Record<string, unknown> | undefined;
      const cfg = resolveProviderConfig(
        {
          provider: "openai-compatible",
          baseUrl: "https://compat.example.test/v1",
          model: "gpt-6.2-sol",
          apiKey: "sk-compat-3333",
        },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return makeOpenAiResponse({ ok: true });
        },
      });
      await provider.completeJson({ system: "sys", user: "usr", maxTokens: 1024 });
      expect(capturedBody?.max_tokens).toBe(1024);
      expect(capturedBody).not.toHaveProperty("max_completion_tokens");
      expect(capturedBody?.temperature).toBe(0);
      expect(capturedBody?.response_format).toEqual({ type: "json_object" });
    }
  });

  it("omits temperature for Claude 4.7+ models while preserving it for older saved Claude models", async () => {
    for (const newerModel of [
      "claude-opus-4-7",
      "claude-sonnet-4-7-20260501",
      "claude-haiku-5-5",
      "claude-sonnet-5-6",
      "claude-opus-5-6",
      "anthropic/claude-opus-5-6",
      "claude-4.7-sonnet",
    ]) {
      expect(isAnthropicNoTemperatureModel(newerModel), newerModel).toBe(true);
      let capturedBody: Record<string, unknown> | undefined;
      const cfg = resolveProviderConfig(
        { provider: "anthropic", model: newerModel, apiKey: "sk-ant-test-newer-1111" },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "msg_1",
              model: newerModel,
              content: [{ type: "text", text: '{"ok":true}' }],
              usage: { input_tokens: 100, output_tokens: 20 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      await provider.completeJson({ system: "sys", user: "usr", temperature: 0.2 });
      expect(capturedBody).not.toHaveProperty("temperature");
      expect(capturedBody?.model).toBe(newerModel);
    }

    for (const olderModel of [
      "claude-3-5-haiku-latest",
      "claude-3-5-sonnet-20241022",
      "claude-3-7-sonnet-20250219",
      "claude-sonnet-4-20250514",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-opus-4-6",
    ]) {
      expect(isAnthropicNoTemperatureModel(olderModel), olderModel).toBe(false);
      let capturedBody: Record<string, unknown> | undefined;
      const cfg = resolveProviderConfig(
        { provider: "anthropic", model: olderModel, apiKey: "sk-ant-test-older-2222" },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "msg_2",
              model: olderModel,
              content: [{ type: "text", text: '{"ok":true}' }],
              usage: { input_tokens: 100, output_tokens: 20 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      await provider.completeJson({ system: "sys", user: "usr" });
      expect(capturedBody?.temperature).toBe(0);
    }
  });

  it("estimates usage costs accurately for new GPT-6 and Claude 5.x models including long-context tiers and legacy entries", () => {
    // OpenAI GPT-6 short context (<= 272k input tokens)
    expect(estimateUsageCostUsd("openai", "gpt-6-luna", 100_000, 0)).toBe(0.01);
    expect(estimateUsageCostUsd("openai", "gpt-6-luna", 0, 100_000)).toBe(0.05);
    expect(estimateUsageCostUsd("openai", "gpt-6.1-terra", 100_000, 100_000)).toBe(0.6);
    expect(estimateUsageCostUsd("openai", "gpt-6.2-sol", 100_000, 100_000)).toBe(1.2);
    expect(estimateUsageCostUsd("openai", "gpt-6.3-astra", 100_000, 100_000)).toBe(4.8);

    // OpenAI GPT-6 long context (> 272k input tokens)
    expect(estimateUsageCostUsd("openai", "gpt-6-luna", 1_000_000, 0)).toBe(0.2);
    expect(estimateUsageCostUsd("openai", "gpt-6-luna", 300_000, 100_000)).toBe(0.135);
    expect(estimateUsageCostUsd("openai", "gpt-6.3-astra", 300_000, 100_000)).toBe(10.8);

    // Anthropic Claude 5.x (including claude-opus-5-6 matched BEFORE generic /^claude-opus/)
    expect(estimateUsageCostUsd("anthropic", "claude-haiku-5-5", 50_000, 50_000)).toBe(0.03);
    expect(estimateUsageCostUsd("anthropic", "claude-haiku-5-5", 200_000, 100_000)).toBe(0.35);
    expect(estimateUsageCostUsd("anthropic", "claude-sonnet-5-6", 100_000, 100_000)).toBe(1.2);
    expect(estimateUsageCostUsd("anthropic", "claude-opus-5-6", 100_000, 100_000)).toBe(2.4);

    // Legacy entries preserved
    expect(estimateUsageCostUsd("openai", "gpt-4o-mini", 1_000_000, 1_000_000)).toBe(0.75);
    expect(estimateUsageCostUsd("anthropic", "claude-3-5-haiku-latest", 1_000_000, 1_000_000)).toBe(
      4.8,
    );
    expect(estimateUsageCostUsd("anthropic", "claude-opus-4-1", 100_000, 100_000)).toBe(9);
    expect(estimateUsageCostUsd("ollama", "qwen3.5:4b", 1_000_000, 1_000_000)).toBe(0);
  });

  it("performs bounded 400 parameter adaptation for max_completion_tokens, max_tokens, and temperature", async () => {
    // 1. Endpoint rejecting max_completion_tokens -> retries with max_tokens and succeeds
    {
      const bodies: Record<string, unknown>[] = [];
      const cfg = resolveProviderConfig(
        { provider: "openai", model: "gpt-4o", apiKey: "sk-adapt-1111" },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bodies.push(body);
          if (bodies.length === 1) {
            return new Response(
              JSON.stringify({
                error: { message: "Unsupported parameter: 'max_completion_tokens'" },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return makeOpenAiResponse({ ok: true });
        },
      });
      const res = await provider.completeJson({ system: "s", user: "u", maxTokens: 512 });
      expect(res.content).toBe('{"ok":true}');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({ max_completion_tokens: 512, temperature: 0 });
      expect(bodies[0]).not.toHaveProperty("max_tokens");
      expect(bodies[1]).toMatchObject({
        max_tokens: 512,
        temperature: 0,
        response_format: { type: "json_object" },
      });
      expect(bodies[1]).not.toHaveProperty("max_completion_tokens");
    }

    // 2. Compatible endpoint rejecting max_tokens -> retries with max_completion_tokens and succeeds
    {
      const bodies: Record<string, unknown>[] = [];
      const cfg = resolveProviderConfig(
        {
          provider: "openai-compatible",
          baseUrl: "https://compat.example.test/v1",
          model: "gpt-5",
          apiKey: "sk-adapt-2222",
        },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bodies.push(body);
          if (bodies.length === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  message:
                    "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
                },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return makeOpenAiResponse({ ok: true });
        },
      });
      const res = await provider.completeJson({ system: "s", user: "u", maxTokens: 768 });
      expect(res.content).toBe('{"ok":true}');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({ max_tokens: 768, temperature: 0 });
      expect(bodies[0]).not.toHaveProperty("max_completion_tokens");
      expect(bodies[1]).toMatchObject({
        max_completion_tokens: 768,
        temperature: 0,
        response_format: { type: "json_object" },
      });
      expect(bodies[1]).not.toHaveProperty("max_tokens");
    }

    // 3. Endpoint rejecting temperature -> retries without temperature and succeeds
    {
      const bodies: Record<string, unknown>[] = [];
      const cfg = resolveProviderConfig(
        {
          provider: "openai-compatible",
          baseUrl: "https://compat.example.test/v1",
          model: "o3-mini",
          apiKey: "sk-adapt-3333",
        },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bodies.push(body);
          if (bodies.length === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  message:
                    "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
                },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return makeOpenAiResponse({ ok: true });
        },
      });
      const res = await provider.completeJson({ system: "s", user: "u", maxTokens: 600 });
      expect(res.content).toBe('{"ok":true}');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({ max_tokens: 600, temperature: 0 });
      expect(bodies[1]).toMatchObject({
        max_tokens: 600,
        response_format: { type: "json_object" },
      });
      expect(bodies[1]).not.toHaveProperty("temperature");
    }

    // 4. Repeated parameter rejection stops after bounded attempts (<= 3 fetches) and throws
    {
      let calls = 0;
      const cfg = resolveProviderConfig(
        {
          provider: "openai-compatible",
          baseUrl: "https://compat.example.test/v1",
          model: "custom-model",
          apiKey: "sk-adapt-bounded-4444",
        },
        {},
      );
      const provider = createLlmProvider(cfg, {
        fetch: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response(
              JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens'" } }),
              { status: 400 },
            );
          }
          if (calls === 2) {
            return new Response(
              JSON.stringify({ error: { message: "Unsupported value: 'temperature'" } }),
              { status: 400 },
            );
          }
          return new Response(
            JSON.stringify({
              error: { message: "Unsupported parameter: 'max_completion_tokens'" },
            }),
            { status: 400 },
          );
        },
      });
      await expect(provider.completeJson({ system: "s", user: "u" })).rejects.toMatchObject({
        code: "PROVIDER_HTTP_ERROR",
        status: 400,
      });
      expect(calls).toBeLessThanOrEqual(3);
    }

    // 5. Non-parameter 400, 401, 500 do exactly 1 fetch and never leak the API key
    const secret = "sk-proj-NoRetrySecretKey77777";
    const noRetryCfg = resolveProviderConfig(
      { provider: "openai", model: "gpt-4o", apiKey: secret },
      {},
    );
    const noRetryCases: [number, string, string][] = [
      [400, "PROVIDER_HTTP_ERROR", `Malformed JSON payload for key ${secret}`],
      [401, "PROVIDER_AUTH_ERROR", `Invalid API key ${secret} with max_completion_tokens`],
      [500, "PROVIDER_SERVER_ERROR", `Upstream failure ${secret} near temperature`],
    ];
    for (const [status, expectedCode, msg] of noRetryCases) {
      let calls = 0;
      const p = createLlmProvider(noRetryCfg, {
        fetch: async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: { message: msg } }), { status });
        },
      });
      try {
        await p.completeJson({ system: "s", user: "u" });
        expect.unreachable(`Expected status ${status} to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(SleeperProviderError);
        const pe = err as SleeperProviderError;
        expect(pe.code).toBe(expectedCode);
        expect(pe.message).not.toContain(secret);
      }
      expect(calls).toBe(1);
    }
  });
});

describe("loredesk-sleeper runner and 4 passes on a seeded desk", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  async function seedTestDesk() {
    const clock = createFakeClock("2026-10-01T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      sleep: { readsScratch: true },
    });
    desks.push(desk);
    await desk.actors.grantRole("agent:sleeper", "sleeper");

    // 1. Frequently read concept that will become stale after 45 days
    await desk.changes.write("human:alice", {
      id: "runbooks/db-failover",
      type: "Guide",
      title: "Database Failover Runbook",
      tags: ["ops", "db"],
      body: "Failover procedure for Postgres 14 cluster.",
      status: "published",
    });
    for (let i = 0; i < 4; i++) {
      await desk.changes.read({ ids: ["runbooks/db-failover"] });
    }
    await desk.flushReadStats();

    // Advance 45 days so runbooks/db-failover is genuinely stale (>= 30 days & >= 3 reads)
    clock.advance(45 * DAY_MS);

    // 2. Human-verified near-duplicate guides
    await desk.changes.write("human:alice", {
      id: "guides/deploy-prod",
      type: "Guide",
      title: "Production Deploy Checklist",
      tags: ["ops"],
      body: "Run migrations, verify staging health check, deploy release tag, and watch error logs.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "guides/deploy-production-notes",
      type: "Guide",
      title: "Production Deploy Checklist Notes",
      tags: ["ops"],
      body: "Run migrations, verify staging health check, deploy release tag, and watch error logs closely.",
      status: "published",
    });

    // 3. Human-verified conflicting decisions
    await desk.changes.write("human:alice", {
      id: "decisions/auth-jwt",
      type: "Decision",
      title: "Use Stateless JWT for API Auth",
      tags: ["security"],
      body: "All API endpoints must authenticate strictly using stateless signed JWT tokens.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "decisions/auth-sessions",
      type: "Decision",
      title: "Use Server-Side Sessions for API Auth",
      tags: ["security"],
      body: "All API endpoints must use opaque Redis server-side session cookies; JWT tokens are forbidden.",
      status: "published",
    });

    // 4. Agent scratchpad note for promote pass
    await desk.scratch.scratch("agent:research", {
      op: "set",
      key: "retry-backoff",
      value: "Use exponential backoff starting at 200ms with full jitter for webhook retries.",
    });

    return { desk, clock };
  }

  function createMockPassFetch(secretToEcho = "") {
    let calls = 0;
    const fetchFn: typeof globalThis.fetch = async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[];
      };
      const sys = body.messages[0]?.content ?? "";
      const usr = body.messages[1]?.content ?? "";

      if (sys.includes("duplicate or near-duplicate")) {
        return makeOpenAiResponse({
          duplicates: [
            {
              merge_from: "guides/deploy-production-notes",
              merge_into: "guides/deploy-prod",
              title: "Merge duplicate production deploy guides",
              rationale: `Both concepts cover the exact same deploy steps. ${secretToEcho}`.trim(),
              proposed_body: "Unified production deploy checklist.",
              why: "Duplicate deploy checklists",
            },
          ],
        });
      }
      if (sys.includes("contradictions or conflicting")) {
        return makeOpenAiResponse({
          contradictions: [
            {
              targets: ["decisions/auth-jwt", "decisions/auth-sessions"],
              title: "Conflicting API authentication architecture",
              summary: "One decision mandates stateless JWTs while the other forbids them.",
              resolution: "Archive the superseded decision and document the active auth model.",
              why: "Direct contradiction on API authentication",
            },
          ],
        });
      }
      if (sys.includes("scratchpad notes")) {
        const refMatch = /"ref":"([^"]+)"/.exec(usr);
        const ref = refMatch?.[1] ?? "";
        return makeOpenAiResponse({
          promotions: ref
            ? [
                {
                  scratch_ref: ref,
                  id: "guides/webhook-retry-backoff",
                  title: "Webhook Retry Backoff",
                  type: "Guide",
                  tags: ["webhooks", "reliability"],
                  body: "Use exponential backoff starting at 200ms with full jitter for webhook retries.",
                  why: "Durable retry policy discovered during research",
                },
              ]
            : [],
        });
      }
      if (sys.includes("not been updated recently")) {
        return makeOpenAiResponse({
          stale: [
            {
              id: "runbooks/db-failover",
              title: "Review outdated Postgres 14 failover runbook",
              rationale: "References Postgres 14 and has not been updated despite high reads.",
              suggested_action: "Verify failover steps against the current database version.",
              proposed_tags: ["stale", "needs-review"],
              why: "Frequently read runbook has gone stale",
            },
          ],
        });
      }
      return makeOpenAiResponse({});
    };
    return { fetchFn, getCalls: () => calls };
  }

  it("supports dry-run without mutating the desk, then commits all 4 passes without overwriting human-verified concepts, and is idempotent", async () => {
    const { desk } = await seedTestDesk();
    const adapter = createLocalDeskAdapter(desk, "agent:sleeper");
    const secret = "sk-proj-LeakedByQuirkyModel123456";
    const mock = createMockPassFetch(secret);

    const beforeChanges = await desk.changes.listChanges({ limit: 100 });

    // 1. Dry-run: proposes all 4 ops, leaves desk completely unchanged, releases lease
    const dryResult = await runSleepCycle({
      adapter,
      providerOptions: { provider: "openai", apiKey: secret },
      env: {},
      fetch: mock.fetchFn,
      dryRun: true,
    });
    expect(dryResult.status).toBe("dry_run");
    expect(dryResult.totals.proposed).toBe(4);
    expect(dryResult.totals.applied).toBe(0);
    expect(dryResult.passes.map((p) => `${p.pass}:${p.proposed}`)).toEqual([
      "dedupe:1",
      "contradictions:1",
      "promote:1",
      "stale:1",
    ]);
    // Secret echoed by LLM must be redacted in dry-run result and report text!
    const dryJson = JSON.stringify(dryResult);
    expect(dryJson).not.toContain(secret);
    expect(formatSleeperRunReport(dryResult)).not.toContain(secret);

    const afterDryChanges = await desk.changes.listChanges({ limit: 100 });
    expect(afterDryChanges.length).toBe(beforeChanges.length);
    expect((await desk.sleep.getStatus()).running).toBeNull();

    // 2. Real committed run
    const committed = await runSleepCycle({
      adapter,
      providerOptions: { provider: "openai", apiKey: secret },
      env: {},
      fetch: mock.fetchFn,
    });
    expect(committed.status).toBe("committed");
    expect(committed.change_id).toMatch(/^c-\d+$/);
    expect(committed.report_id).toMatch(/^sleep\/\d{4}-\d{2}-\d{2}/);
    expect(committed.totals.applied).toBe(4);
    expect(committed.conflicts).toEqual([]);
    expect(committed.rejected_ops).toEqual([]);

    // Verify all 3 draft SleepProposal concepts + 1 promoted draft concept exist
    const dedupeId = deterministicProposalId("dedupe", [
      "guides/deploy-prod",
      "guides/deploy-production-notes",
    ]);
    const contraId = deterministicProposalId("contradiction", [
      "decisions/auth-jwt",
      "decisions/auth-sessions",
    ]);
    const staleId = deterministicProposalId("stale", ["runbooks/db-failover"]);

    if (!committed.report_id) throw new Error("Expected report_id");
    const created = await desk.changes.read({
      ids: [dedupeId, contraId, staleId, "guides/webhook-retry-backoff", committed.report_id],
    });
    expect(created.missing).toEqual([]);
    for (const c of created.concepts) {
      expect(c.status).toBe("draft");
      // Secret MUST NOT exist in DB records (neither proposals nor dream journal)!
      expect(c.body).not.toContain(secret);
      expect(JSON.stringify(c.extra)).not.toContain(secret);
    }

    // Verify ZERO direct overwrites of human-verified/published concepts!
    const verifiedIds = [
      "guides/deploy-prod",
      "guides/deploy-production-notes",
      "decisions/auth-jwt",
      "decisions/auth-sessions",
      "runbooks/db-failover",
    ];
    const verifiedAfter = await desk.changes.read({ ids: verifiedIds });
    expect(verifiedAfter.concepts).toHaveLength(verifiedIds.length);
    for (const c of verifiedAfter.concepts) {
      expect(c.version).toBe(1);
      expect(c.status).toBe("published");
      expect(c.author).toBe("human:alice");
    }

    // 3. Idempotency: immediate second run returns nothing_to_do with 0 LLM calls
    const callsBeforeSecond = mock.getCalls();
    const second = await runSleepCycle({
      adapter,
      providerOptions: { provider: "openai", apiKey: secret },
      env: {},
      fetch: mock.fetchFn,
    });
    expect(second.status).toBe("nothing_to_do");
    expect(mock.getCalls()).toBe(callsBeforeSecond);

    // 4. Subsequent run after an unrelated change skips already-existing deterministic proposals
    await desk.changes.write("human:alice", {
      id: "notes/unrelated-update",
      type: "Note",
      title: "Unrelated Note",
      body: "Just a fresh note to trigger another sleep cycle.",
      status: "published",
    });
    const third = await runSleepCycle({
      adapter,
      providerOptions: { provider: "openai", apiKey: secret },
      env: {},
      fetch: mock.fetchFn,
    });
    expect(third.status).toBe("committed");
    expect(third.totals.proposed).toBe(0);
    expect(third.totals.skipped_existing).toBe(3); // dedupe, contradiction, stale all skipped
  });

  it("aborts sleep and releases lease leaving desk 100% unchanged when provider fails mid-run", async () => {
    const { desk } = await seedTestDesk();
    const adapter = createLocalDeskAdapter(desk, "agent:sleeper");
    const secret = "sk-ant-MidRunFailureSecret99999";
    const beforeChanges = await desk.changes.listChanges({ limit: 100 });

    let callIndex = 0;
    const failingFetch: typeof globalThis.fetch = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return makeOpenAiResponse({ duplicates: [] });
      }
      // 2nd pass returns HTTP 500 echoing the secret
      return new Response(`Internal error for ${secret}`, { status: 500 });
    };

    try {
      await runSleepCycle({
        adapter,
        providerOptions: { provider: "openai", apiKey: secret },
        env: {},
        fetch: failingFetch,
      });
      expect.unreachable("Should have thrown PROVIDER_SERVER_ERROR");
    } catch (err) {
      expect(err).toBeInstanceOf(SleeperProviderError);
      expect((err as SleeperProviderError).code).toBe("PROVIDER_SERVER_ERROR");
      expect((err as SleeperProviderError).message).not.toContain(secret);
    }

    // Desk is 100% unchanged and sleep lease is released!
    expect((await desk.changes.listChanges({ limit: 100 })).length).toBe(beforeChanges.length);
    expect((await desk.sleep.getStatus()).running).toBeNull();

    // Resumable on the very next run with a healthy provider!
    const recovery = await runSleepCycle({
      adapter,
      providerOptions: { provider: "openai", apiKey: secret },
      env: {},
      fetch: createMockPassFetch().fetchFn,
    });
    expect(recovery.status).toBe("committed");
    expect(recovery.totals.applied).toBe(4);
  });

  it("aborts cleanly when LLM returns malformed JSON or wrong top-level schema", async () => {
    const { desk } = await seedTestDesk();
    const adapter = createLocalDeskAdapter(desk, "agent:sleeper");

    await expect(
      runSleepCycle({
        adapter,
        providerOptions: { provider: "openai", apiKey: "sk-test-json-1111" },
        env: {},
        fetch: async () => makeOpenAiResponse("{broken json"),
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_INVALID_RESPONSE" });
    expect((await desk.sleep.getStatus()).running).toBeNull();

    // Wrong top-level schema (missing 'duplicates' array)
    await expect(
      runSleepCycle({
        adapter,
        providerOptions: { provider: "openai", apiKey: "sk-test-json-1111" },
        env: {},
        fetch: async () => makeOpenAiResponse({ wrong_key: [] }),
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_INVALID_RESPONSE" });
    expect((await desk.sleep.getStatus()).running).toBeNull();
  });

  it("enforces maxTokens, maxCostUsd, and maxItems budget limits cleanly", async () => {
    const { desk } = await seedTestDesk();
    const adapter = createLocalDeskAdapter(desk, "agent:sleeper");

    let calls = 0;
    const budgetFetch: typeof globalThis.fetch = async () => {
      calls += 1;
      // 1st call consumes 500 tokens -> exceeds maxTokens: 400 so remaining passes skip!
      return makeOpenAiResponse({ duplicates: [] }, 300, 200);
    };

    const res = await runSleepCycle({
      adapter,
      providerOptions: { provider: "openai", apiKey: "sk-budget-test-1234" },
      env: {},
      fetch: budgetFetch,
      maxTokens: 400,
      maxItems: 2,
      dryRun: true,
    });
    expect(res.status).toBe("dry_run");
    expect(calls).toBe(1);
    expect(res.totals.budget_reached).toBe(true);
    expect(res.passes[0]?.inspected).toBeLessThanOrEqual(2);
    expect(res.passes[1]?.skipped_reason).toBe("budget_reached");
  });

  it("standalone CLI redacts secrets from stderr on config/provider errors", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSleeperCli(
      ["--provider", "openai-compatible", "--base-url", "https://u:supersecret999@bad.host/v1"],
      {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: { OPENAI_API_KEY: "sk-env-secret-00000" },
      },
    );
    expect(code).toBe(1);
    const stderr = err.join("");
    expect(stderr).toContain("INVALID_PROVIDER_URL");
    expect(stderr).not.toContain("supersecret999");
    expect(stderr).not.toContain("sk-env-secret-00000");
  });
});
