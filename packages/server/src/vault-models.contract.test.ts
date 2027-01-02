import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURATED_EMBEDDING_MODELS,
  CURATED_SLEEP_MODELS,
  createDesk,
  createFakeClock,
  DEFAULT_SLEEP_MODELS,
  ErrorEnvelopeSchema,
  LocalVaultStore,
  openDatabase,
  VaultFetchModelsErrorOutputSchema,
  VaultFetchModelsOutputSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { buildVaultModelsRequestUrl, VAULT_MODELS_MAX_BODY_BYTES } from "./rest/vault-models.js";
import {
  createPinnedVaultModelsLookup,
  MAX_VAULT_MODELS_RESPONSE_BYTES,
} from "./rest/vault-models-transport.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function setupVaultServer(
  options: {
    authMode?: "local" | "token" | "public-read";
    allowLocalVault?: boolean;
    env?: Record<string, string | undefined>;
    sleepTestFetch?: typeof globalThis.fetch;
    sleepTestLookup?: (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;
    sleepTestAllowPrivate?: boolean;
    resolveBearerToken?: (
      token: string,
    ) => Promise<{ actor: string; scopes?: string[] } | undefined>;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "loredesk-vault-models-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));

  const clock = createFakeClock("2027-01-02T07:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock });
  cleanups.push(() => desk.close());

  const env: Record<string, string | undefined> = { ...(options.env ?? {}) };
  const vault = new LocalVaultStore({
    vaultPath: join(dir, "vault.enc"),
    homeDir: dir,
    clock,
    disableKeychain: true,
    env,
  });

  const defaultLookup = async (host: string): Promise<{ address: string; family: 4 | 6 }[]> => {
    if (host === "localhost") return [{ address: "127.0.0.1", family: 4 }];
    if (
      host === "api.openai.com" ||
      host === "api.anthropic.com" ||
      host === "gateway.example.com"
    ) {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    if (host === "other.example.com") {
      return [{ address: "93.184.216.35", family: 4 }];
    }
    if (host === "private.internal") {
      return [{ address: "10.0.0.5", family: 4 }];
    }
    if (host === "mixed.example.com") {
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ];
    }
    if (host === "mixed-private.example.com") {
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "192.168.1.10", family: 4 },
      ];
    }
    throw new Error(`ENOTFOUND ${host}`);
  };

  const app = createApp({
    desk,
    authMode: options.authMode ?? "local",
    allowLocalVault: options.allowLocalVault ?? true,
    vault,
    env,
    ...(options.sleepTestFetch !== undefined ? { sleepTestFetch: options.sleepTestFetch } : {}),
    sleepTestLookup: options.sleepTestLookup ?? defaultLookup,
    ...(options.sleepTestAllowPrivate !== undefined
      ? { sleepTestAllowPrivate: options.sleepTestAllowPrivate }
      : {}),
    ...(options.resolveBearerToken !== undefined
      ? { resolveBearerToken: options.resolveBearerToken }
      : {}),
  });

  const localHeaders = {
    host: "127.0.0.1:4747",
    origin: "http://127.0.0.1:4747",
    "content-type": "application/json",
  };

  return { app, desk, vault, env, localHeaders };
}

describe("POST /api/v1/vault/models contract & security", () => {
  it("enforces allowLocalVault, human-admin ACL, OAuth mcp:write scope, CSRF, and Cache-Control: no-store", async () => {
    // 1. Disabled vault -> 403 FORBIDDEN + no-store
    {
      const { app, localHeaders } = await setupVaultServer({ allowLocalVault: false });
      const res = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("FORBIDDEN");
    }

    // 2. Token mode: agent actor, ACL-restricted human, OAuth read-only token, CSRF headers
    {
      let fetchCalled = false;
      const { app, desk } = await setupVaultServer({
        authMode: "token",
        sleepTestFetch: async () => {
          fetchCalled = true;
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        },
        resolveBearerToken: async (token) => {
          if (token === "oauth-read-only") return { actor: "human:admin", scopes: ["mcp:read"] };
          if (token === "oauth-write") return { actor: "human:admin", scopes: ["mcp:write"] };
          return undefined;
        },
      });

      const admin = await desk.actors.addActor("human:admin", { name: "Admin", withToken: true });
      const restrictedHuman = await desk.actors.addActor("human:limited", {
        name: "Limited",
        withToken: true,
      });
      await desk.acl.set("human:limited", "secrets/", "none");
      const agent = await desk.actors.addActor("agent:bot", { name: "Bot", withToken: true });

      const baseHeaders = {
        host: "desk.example.com",
        origin: "https://desk.example.com",
        "content-type": "application/json",
      };

      // Agent rejected
      const agentRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: { ...baseHeaders, authorization: `Bearer ${agent.token}` },
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(agentRes.status).toBe(403);
      expect(agentRes.headers.get("cache-control")).toBe("no-store");

      // Restricted human rejected
      const restrictedRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: { ...baseHeaders, authorization: `Bearer ${restrictedHuman.token}` },
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(restrictedRes.status).toBe(403);
      expect(restrictedRes.headers.get("cache-control")).toBe("no-store");

      // OAuth without mcp:write rejected
      const readOnlyOauthRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: { ...baseHeaders, authorization: "Bearer oauth-read-only" },
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(readOnlyOauthRes.status).toBe(403);

      // CSRF cross-origin rejected
      const badOriginRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: {
          host: "desk.example.com",
          origin: "https://evil.example.com",
          authorization: `Bearer ${admin.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(badOriginRes.status).toBe(403);

      // CSRF Sec-Fetch-Site: cross-site rejected
      const crossSiteRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "sec-fetch-site": "cross-site",
          authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(crossSiteRes.status).toBe(403);
      expect(fetchCalled).toBe(false);

      // OAuth with mcp:write succeeds
      const okRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: { ...baseHeaders, authorization: "Bearer oauth-write" },
        body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toBe("no-store");
      expect(fetchCalled).toBe(true);
    }
  });

  it("validates strict schema, 16 KB body limit, invalid JSON, unsupported embeddings/anthropic, custom missing base_url, and URL syntax", async () => {
    let fetchCalled = false;
    const { app, localHeaders } = await setupVaultServer({
      sleepTestFetch: async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });

    // Empty body -> 400 INVALID_INPUT
    const emptyRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: "",
    });
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    expect(VaultFetchModelsErrorOutputSchema.parse(await emptyRes.json()).error.code).toBe(
      "INVALID_INPUT",
    );

    // Invalid JSON -> 400 INVALID_INPUT
    const badJsonRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: "{bad",
    });
    expect(badJsonRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await badJsonRes.json()).error.code).toBe(
      "INVALID_INPUT",
    );

    // Strict schema rejects unknown keys (e.g. client trying to pass allowPrivate)
    const extraFieldRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "ollama",
        allowPrivate: true,
      }),
    });
    expect(extraFieldRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await extraFieldRes.json()).error.code).toBe(
      "INVALID_INPUT",
    );

    // Oversized body (> 16 KB) -> 413
    const hugeBody = JSON.stringify({
      purpose: "sleep",
      provider: "custom",
      base_url: "https://gateway.example.com/v1",
      api_key: "a".repeat(VAULT_MODELS_MAX_BODY_BYTES + 100),
    });
    const hugeRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);
    expect(hugeRes.headers.get("cache-control")).toBe("no-store");

    // Anthropic embeddings -> 400 UNSUPPORTED_PROVIDER without network call
    const antEmbRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "embeddings",
        provider: "anthropic",
        api_key: "sk-ant-test-1234",
      }),
    });
    expect(antEmbRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await antEmbRes.json()).error.code).toBe(
      "UNSUPPORTED_PROVIDER",
    );

    // Custom without base_url (sleep & embeddings) -> 400 BASE_URL_REQUIRED (never falls back to OpenAI)
    for (const purpose of ["sleep", "embeddings"] as const) {
      const noUrlRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ purpose, provider: "custom" }),
      });
      expect(noUrlRes.status).toBe(400);
      expect(VaultFetchModelsErrorOutputSchema.parse(await noUrlRes.json()).error.code).toBe(
        "BASE_URL_REQUIRED",
      );
    }

    // Reject query, fragment, embedded credentials in base_url
    for (const badBaseUrl of [
      "https://gateway.example.com/v1?foo=bar",
      "https://gateway.example.com/v1?",
      "https://gateway.example.com/v1#frag",
      "https://gateway.example.com/v1#",
      "https://user:pass@gateway.example.com/v1",
    ]) {
      const badUrlRes = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({
          purpose: "sleep",
          provider: "custom",
          base_url: badBaseUrl,
        }),
      });
      expect(badUrlRes.status, badBaseUrl).toBe(400);
      expect(VaultFetchModelsErrorOutputSchema.parse(await badUrlRes.json()).error.code).toBe(
        "INVALID_INPUT",
      );
    }

    expect(fetchCalled).toBe(false);
  });

  it("normalizes /v1, proxy prefixes, Ollama /api/tags, Anthropic headers & pagination (max 3 pages)", async () => {
    // Pure URL normalization unit assertions
    expect(buildVaultModelsRequestUrl("openai", new URL("https://host")).toString()).toBe(
      "https://host/v1/models",
    );
    expect(buildVaultModelsRequestUrl("openai", new URL("https://host/v1")).toString()).toBe(
      "https://host/v1/models",
    );
    expect(buildVaultModelsRequestUrl("openai", new URL("https://host/v1/")).toString()).toBe(
      "https://host/v1/models",
    );
    expect(
      buildVaultModelsRequestUrl("custom", new URL("https://host/gateway/v1")).toString(),
    ).toBe("https://host/gateway/v1/models");
    expect(buildVaultModelsRequestUrl("custom", new URL("https://host/gateway/")).toString()).toBe(
      "https://host/gateway/v1/models",
    );
    expect(
      buildVaultModelsRequestUrl("ollama", new URL("http://localhost:11434/v1")).toString(),
    ).toBe("http://localhost:11434/api/tags");
    expect(
      buildVaultModelsRequestUrl("ollama", new URL("http://localhost:11434/proxy/v1/")).toString(),
    ).toBe("http://localhost:11434/proxy/api/tags");
    expect(
      buildVaultModelsRequestUrl(
        "anthropic",
        new URL("https://api.anthropic.com/v1"),
        "m_2",
      ).toString(),
    ).toBe("https://api.anthropic.com/v1/models?limit=1000&after_id=m_2");

    // Live adapter requests
    const seenRequests: { url: string; headers: Record<string, string> }[] = [];
    const { app, localHeaders } = await setupVaultServer({
      sleepTestFetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenRequests.push({ url, headers });

        if (url === "https://api.anthropic.com/v1/models?limit=1000") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "claude-sonnet-5-6",
                  display_name: "Claude Sonnet 5.6",
                  created_at: "2026-11-01T00:00:00Z",
                },
              ],
              has_more: true,
              last_id: "cursor_p1",
            }),
            { status: 200 },
          );
        }
        if (url === "https://api.anthropic.com/v1/models?limit=1000&after_id=cursor_p1") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "claude-haiku-5-5",
                  display_name: "Claude Haiku 5.5",
                  created_at: "2026-10-01T00:00:00Z",
                },
              ],
              has_more: true,
              last_id: "cursor_p2",
            }),
            { status: 200 },
          );
        }
        if (url === "https://api.anthropic.com/v1/models?limit=1000&after_id=cursor_p2") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "claude-3-5-haiku-latest",
                  display_name: "Claude 3.5 Haiku",
                  created_at: "2025-01-01T00:00:00Z",
                },
              ],
              has_more: true, // Exceeds 3-page cap -> truncated: true
              last_id: "cursor_p3",
            }),
            { status: 200 },
          );
        }
        if (url === "http://localhost:11434/api/tags") {
          return new Response(
            JSON.stringify({
              models: [
                { name: "gemma4:e2b", modified_at: "2026-12-01T00:00:00Z" },
                { model: "qwen3.5:4b", modified_at: "2026-12-10T00:00:00Z" },
                { name: "nomic-embed-text:latest", modified_at: "2026-12-15T00:00:00Z" },
              ],
            }),
            { status: 200 },
          );
        }
        if (url === "https://gateway.example.com/proxy/v1/models") {
          return new Response(
            JSON.stringify({
              data: [{ id: "my-local-model", created: 1700000000 }],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Anthropic pagination stops at 3 pages and sets truncated: true, curated order preserved
    const antRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "anthropic",
        api_key: "sk-ant-test-key-1234",
      }),
    });
    expect(antRes.status).toBe(200);
    const antOut = VaultFetchModelsOutputSchema.parse(await antRes.json());
    expect(antOut.truncated).toBe(true);
    expect(antOut.total_unfiltered).toBe(3);
    expect(antOut.key_source).toBe("provided");
    expect(antOut.models.map((m) => m.id)).toEqual([
      "claude-haiku-5-5",
      "claude-sonnet-5-6",
      "claude-3-5-haiku-latest",
    ]);
    expect(antOut.models[0]?.display_name).toBe("Claude Haiku 5.5");
    expect(seenRequests).toHaveLength(3);
    expect(seenRequests[0]?.headers["x-api-key"]).toBe("sk-ant-test-key-1234");
    expect(seenRequests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seenRequests[0]?.headers.accept).toBe("application/json");
    expect(seenRequests[0]?.headers.authorization).toBeUndefined();

    // Ollama /v1 -> /api/tags, anonymous, excludes embedding model from Sleep, handles `model` fallback
    seenRequests.length = 0;
    const ollamaRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "ollama",
        base_url: "http://localhost:11434/v1",
      }),
    });
    expect(ollamaRes.status).toBe(200);
    const ollamaOut = VaultFetchModelsOutputSchema.parse(await ollamaRes.json());
    expect(ollamaOut.key_source).toBe("none");
    expect(ollamaOut.total_unfiltered).toBe(3);
    expect(ollamaOut.models.map((m) => m.id)).toEqual(["qwen3.5:4b", "gemma4:e2b"]);
    expect(seenRequests[0]?.headers.authorization).toBeUndefined();

    // Custom proxy prefix without key -> no Authorization header
    seenRequests.length = 0;
    const customRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "custom",
        base_url: "https://gateway.example.com/proxy/v1",
      }),
    });
    expect(customRes.status).toBe(200);
    const customOut = VaultFetchModelsOutputSchema.parse(await customRes.json());
    expect(customOut.key_source).toBe("none");
    expect(customOut.models.map((m) => m.id)).toEqual(["my-local-model"]);
    expect(seenRequests[0]?.headers.authorization).toBeUndefined();
  });

  it("rejects Anthropic has_more: true without last_id as PROVIDER_INVALID_RESPONSE", async () => {
    const { app, localHeaders } = await setupVaultServer({
      sleepTestFetch: async () =>
        new Response(
          JSON.stringify({
            data: [{ id: "claude-haiku-5-5" }],
            has_more: true,
          }),
          { status: 200 },
        ),
    });

    const res = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "anthropic",
        api_key: "sk-ant-key-9999",
      }),
    });
    expect(res.status).toBe(502);
    expect(VaultFetchModelsErrorOutputSchema.parse(await res.json()).error.code).toBe(
      "PROVIDER_INVALID_RESPONSE",
    );
  });

  it("applies Sleep and Embeddings filtering, fallback, deduplication, and deterministic sorting", async () => {
    let payload: unknown = {};
    const { app, localHeaders } = await setupVaultServer({
      sleepTestFetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
    });

    // 1. OpenAI Sleep filtering + curated-first + date-desc + undated ASCII sort
    payload = {
      data: [
        { id: "gpt-6.3-astra", created: 100 },
        { id: "gpt-6-luna", created: 50 },
        { id: "gpt-4o-mini", created: 200 },
        { id: "o3-mini", created: 300 },
        { id: "ft:gpt-6-luna:org:custom:1", created: 250 },
        { id: "gpt-z-undated" },
        { id: "gpt-a-undated" },
        { id: "gpt-6-luna", created: 999 }, // duplicate
        // Excluded OpenAI families:
        { id: "text-embedding-3-small", created: 500 },
        { id: "whisper-1", created: 500 },
        { id: "tts-1-hd", created: 500 },
        { id: "dall-e-3", created: 500 },
        { id: "gpt-image-1", created: 500 },
        { id: "chatgpt-image-latest", created: 500 },
        { id: "gpt-live-preview", created: 500 },
        { id: "omni-moderation-latest", created: 500 },
        { id: "gpt-4o-realtime-preview", created: 500 },
        { id: "gpt-4o-audio-preview", created: 500 },
        { id: "gpt-4o-transcribe", created: 500 },
        { id: "sora-2", created: 500 },
        { id: "babbage-002", created: 500 },
        { id: "davinci-002", created: 500 },
        { id: "o3-deep-research", created: 500 },
        { id: "gpt-5-codex", created: 500 },
        { id: "not-a-gpt-model", created: 500 },
      ],
    };
    const openaiSleepRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "openai",
        api_key: "sk-test-filter-1234",
      }),
    });
    expect(openaiSleepRes.status).toBe(200);
    const openaiSleep = VaultFetchModelsOutputSchema.parse(await openaiSleepRes.json());
    expect(openaiSleep.filter).toBe("matched");
    expect(openaiSleep.total_unfiltered).toBe(24);
    expect(openaiSleep.models.map((m) => m.id)).toEqual([
      "gpt-6-luna",
      "gpt-6.3-astra",
      "o3-mini",
      "ft:gpt-6-luna:org:custom:1",
      "gpt-4o-mini",
      "gpt-a-undated",
      "gpt-z-undated",
    ]);

    // 2. Embeddings segment matching (e5 does not match case5; openai/ prefix supported)
    payload = {
      data: [
        { id: "case5-chat", created: 900 },
        { id: "gateway-chat", created: 900 },
        { id: "intfloat/e5-large-v2", created: 100 },
        { id: "BAAI/bge-m3", created: 200 },
        { id: "thenlper/gte-small", created: 150 },
        { id: "sentence-transformers/all-MiniLM-L6-v2", created: 120 },
        { id: "openai/text-embedding-3-small", created: 300 },
      ],
    };
    const customEmbRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "embeddings",
        provider: "custom",
        base_url: "https://gateway.example.com/v1",
      }),
    });
    expect(customEmbRes.status).toBe(200);
    const customEmb = VaultFetchModelsOutputSchema.parse(await customEmbRes.json());
    expect(customEmb.filter).toBe("matched");
    expect(customEmb.models.map((m) => m.id)).toEqual([
      "openai/text-embedding-3-small",
      "BAAI/bge-m3",
      "thenlper/gte-small",
      "sentence-transformers/all-MiniLM-L6-v2",
      "intfloat/e5-large-v2",
    ]);

    // 3. Embeddings fallback on Custom when 0 embedding-like names exist (drops obvious media)
    payload = {
      data: [
        { id: "whisper-large-v3", created: 300 },
        { id: "my-custom-encoder-v1", created: 200 },
        { id: "alpha-encoder", created: 100 },
      ],
    };
    const fallbackRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "embeddings",
        provider: "custom",
        base_url: "https://gateway.example.com/v1",
      }),
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackOut = VaultFetchModelsOutputSchema.parse(await fallbackRes.json());
    expect(fallbackOut.filter).toBe("fallback");
    expect(fallbackOut.models.map((m) => m.id)).toEqual(["my-custom-encoder-v1", "alpha-encoder"]);

    // 4. OpenAI Embeddings returns empty list (no fallback) when 0 embedding models match
    const openaiEmbEmptyRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "embeddings",
        provider: "openai",
        api_key: "sk-test-empty-emb",
      }),
    });
    expect(openaiEmbEmptyRes.status).toBe(200);
    const openaiEmbEmpty = VaultFetchModelsOutputSchema.parse(await openaiEmbEmptyRes.json());
    expect(openaiEmbEmpty.filter).toBe("matched");
    expect(openaiEmbEmpty.models).toEqual([]);
  });

  it("enforces key rules: fresh key wins, same-purpose/provider/origin Vault key only, never env keys, use_saved_key: false", async () => {
    const authHeadersSeen: (string | undefined)[] = [];
    const { app, vault, localHeaders } = await setupVaultServer({
      env: {
        OPENAI_API_KEY: "sk-env-NEVER-USE-1111",
        ANTHROPIC_API_KEY: "sk-ant-env-NEVER-USE-2222",
        LOREDESK_EMBEDDING_API_KEY: "sk-env-emb-NEVER-USE-3333",
      },
      sleepTestFetch: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        authHeadersSeen.push(headers.authorization ?? headers["x-api-key"]);
        return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }] }), { status: 200 });
      },
    });

    // No saved key yet: env keys are NEVER used -> API_KEY_REQUIRED
    const noKeyRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "sleep", provider: "openai" }),
    });
    expect(noKeyRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await noKeyRes.json()).error.code).toBe(
      "API_KEY_REQUIRED",
    );
    expect(authHeadersSeen).toHaveLength(0);

    // Save sleep OpenAI key in Vault
    await vault.setSleepLlm({
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      model: "gpt-6-luna",
      secret: "sk-vault-sleep-key-5555",
    });

    // 1. Same purpose + same provider + same origin -> uses saved key
    const savedRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "sleep", provider: "openai" }),
    });
    expect(savedRes.status).toBe(200);
    expect(VaultFetchModelsOutputSchema.parse(await savedRes.json()).key_source).toBe("saved");
    expect(authHeadersSeen[0]).toBe("Bearer sk-vault-sleep-key-5555");

    // 2. Fresh api_key wins over saved key
    const freshRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "openai",
        api_key: "sk-fresh-override-key-6666",
      }),
    });
    expect(freshRes.status).toBe(200);
    expect(VaultFetchModelsOutputSchema.parse(await freshRes.json()).key_source).toBe("provided");
    expect(authHeadersSeen[1]).toBe("Bearer sk-fresh-override-key-6666");

    // 3. Purpose separation: sleep saved key is NEVER used for embeddings -> API_KEY_REQUIRED
    const crossPurposeRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "embeddings", provider: "openai" }),
    });
    expect(crossPurposeRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await crossPurposeRes.json()).error.code).toBe(
      "API_KEY_REQUIRED",
    );

    // 4. Provider mismatch with saved sleep key -> SAVED_KEY_MISMATCH for anthropic
    const providerMismatchRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "sleep", provider: "anthropic" }),
    });
    expect(providerMismatchRes.status).toBe(400);
    expect(
      VaultFetchModelsErrorOutputSchema.parse(await providerMismatchRes.json()).error.code,
    ).toBe("SAVED_KEY_MISMATCH");

    // 5. Origin mismatch with saved sleep key -> SAVED_KEY_MISMATCH for openai
    const originMismatchRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "openai",
        base_url: "https://other.example.com/v1",
      }),
    });
    expect(originMismatchRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await originMismatchRes.json()).error.code).toBe(
      "SAVED_KEY_MISMATCH",
    );

    // 6. Custom provider with different saved key sends anonymous request (never sends sleep openai key)
    authHeadersSeen.length = 0;
    const customAnonRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "custom",
        base_url: "https://gateway.example.com/v1",
      }),
    });
    expect(customAnonRes.status).toBe(200);
    expect(VaultFetchModelsOutputSchema.parse(await customAnonRes.json()).key_source).toBe("none");
    expect(authHeadersSeen[0]).toBeUndefined();

    // 7. use_saved_key: false disables saved key -> API_KEY_REQUIRED for openai
    const noSavedRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "openai",
        use_saved_key: false,
      }),
    });
    expect(noSavedRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await noSavedRes.json()).error.code).toBe(
      "API_KEY_REQUIRED",
    );
  });

  it("enforces SSRF policy: loopback allowed, private IP gated by allowPrivate, metadata and mixed DNS always blocked, embeddings HTTPS enforced", async () => {
    const fetchOk = async () =>
      new Response(JSON.stringify({ data: [{ id: "text-embedding-3-small" }], models: [] }), {
        status: 200,
      });

    // Default allowPrivate: false
    const { app, localHeaders } = await setupVaultServer({ sleepTestFetch: fetchOk });

    // Loopback allowed for Ollama and Custom (both sleep and embeddings)
    for (const url of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:11434/v1",
      "http://[::1]:11434/v1",
    ]) {
      const r1 = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ purpose: "sleep", provider: "custom", base_url: url }),
      });
      expect(r1.status, `sleep loopback ${url}`).toBe(200);

      const r2 = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ purpose: "embeddings", provider: "custom", base_url: url }),
      });
      expect(r2.status, `embeddings loopback ${url}`).toBe(200);
    }

    // Private IPs, metadata, mixed DNS answers blocked when allowPrivate: false
    for (const blockedUrl of [
      "http://10.0.0.5:8080/v1",
      "http://192.168.1.5:8080/v1",
      "http://private.internal:8080/v1",
      "http://169.254.169.254/latest/meta-data",
      "http://[fd00:ec2::254]/v1",
      "https://mixed.example.com/v1",
      "https://mixed-private.example.com/v1",
    ]) {
      const res = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ purpose: "sleep", provider: "custom", base_url: blockedUrl }),
      });
      expect(res.status, blockedUrl).toBe(400);
      expect(VaultFetchModelsErrorOutputSchema.parse(await res.json()).error.code).toBe(
        "SSRF_BLOCKED",
      );
    }

    // Embeddings rejects non-loopback HTTP even on public hosts (validateEmbeddingBaseUrl)
    const httpEmbRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "embeddings",
        provider: "custom",
        base_url: "http://gateway.example.com/v1",
      }),
    });
    expect(httpEmbRes.status).toBe(400);
    expect(VaultFetchModelsErrorOutputSchema.parse(await httpEmbRes.json()).error.code).toBe(
      "SSRF_BLOCKED",
    );

    // With allowPrivate: true, private IP is allowed for Sleep, but metadata & mixed metadata remain blocked
    const { app: privApp, localHeaders: privHeaders } = await setupVaultServer({
      sleepTestFetch: fetchOk,
      sleepTestAllowPrivate: true,
    });
    const privOk = await privApp.request("/api/v1/vault/models", {
      method: "POST",
      headers: privHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "custom",
        base_url: "http://10.0.0.5:8080/v1",
      }),
    });
    expect(privOk.status).toBe(200);

    for (const alwaysBlocked of [
      "http://169.254.169.254/v1",
      "http://[fd00:ec2::254]/v1",
      "https://mixed.example.com/v1",
    ]) {
      const res = await privApp.request("/api/v1/vault/models", {
        method: "POST",
        headers: privHeaders,
        body: JSON.stringify({ purpose: "sleep", provider: "custom", base_url: alwaysBlocked }),
      });
      expect(res.status, alwaysBlocked).toBe(400);
      expect(VaultFetchModelsErrorOutputSchema.parse(await res.json()).error.code).toBe(
        "SSRF_BLOCKED",
      );
    }
  });

  it("maps upstream errors (401->502, 403, 404/405, 429, 3xx redirect, timeout, >1 MiB, unreachable) and never leaks secrets to responses or logs", async () => {
    const canarySecret = "sk-proj-CANARY-SECRET-NEVER-LEAK-98765";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => {
      logSpy.mockRestore();
      errSpy.mockRestore();
      warnSpy.mockRestore();
    });

    let responder: () => Promise<Response> = async () => new Response("{}", { status: 200 });
    const { app, localHeaders } = await setupVaultServer({
      sleepTestFetch: async () => responder(),
    });

    const cases: {
      name: string;
      provider?: "openai" | "ollama";
      baseUrl?: string;
      make: () => Promise<Response>;
      expectedHttp: number;
      expectedCode: string;
      expectedStatusCode?: number;
      expectedMsgContains?: string;
    }[] = [
      {
        name: "401 unauthorized",
        make: async () =>
          new Response(JSON.stringify({ error: `Invalid ${canarySecret}` }), { status: 401 }),
        expectedHttp: 502,
        expectedCode: "PROVIDER_UNAUTHORIZED",
        expectedStatusCode: 401,
      },
      {
        name: "403 forbidden",
        make: async () => new Response("forbidden", { status: 403 }),
        expectedHttp: 502,
        expectedCode: "PROVIDER_FORBIDDEN",
        expectedStatusCode: 403,
      },
      {
        name: "404 not found",
        make: async () => new Response("not found", { status: 404 }),
        expectedHttp: 502,
        expectedCode: "PROVIDER_NOT_FOUND",
        expectedStatusCode: 404,
      },
      {
        name: "405 method not allowed",
        make: async () => new Response("method not allowed", { status: 405 }),
        expectedHttp: 502,
        expectedCode: "PROVIDER_NOT_FOUND",
        expectedStatusCode: 405,
      },
      {
        name: "429 rate limited",
        make: async () => new Response("slow down", { status: 429 }),
        expectedHttp: 502,
        expectedCode: "PROVIDER_RATE_LIMITED",
        expectedStatusCode: 429,
      },
      {
        name: "302 redirect",
        make: async () =>
          new Response("", { status: 302, headers: { location: "https://evil.example/steal" } }),
        expectedHttp: 502,
        expectedCode: "PROVIDER_REDIRECT",
        expectedStatusCode: 302,
      },
      {
        name: "timeout",
        make: async () => {
          const err = new Error(`timed out with ${canarySecret}`);
          err.name = "TimeoutError";
          throw err;
        },
        expectedHttp: 504,
        expectedCode: "TIMEOUT",
      },
      {
        name: "oversized response > 1 MiB",
        make: async () =>
          new Response("x".repeat(MAX_VAULT_MODELS_RESPONSE_BYTES + 16), { status: 200 }),
        expectedHttp: 502,
        expectedCode: "RESPONSE_TOO_LARGE",
      },
      {
        name: "ollama unreachable reports safe address",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        make: async () => {
          throw new Error(`ECONNREFUSED ${canarySecret}`);
        },
        expectedHttp: 502,
        expectedCode: "PROVIDER_UNREACHABLE",
        expectedMsgContains:
          "Ollama not reachable at http://127.0.0.1:11434. Check that Ollama is running.",
      },
    ];

    for (const tc of cases) {
      responder = tc.make;
      const res = await app.request("/api/v1/vault/models", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({
          purpose: "sleep",
          provider: tc.provider ?? "openai",
          ...(tc.baseUrl ? { base_url: tc.baseUrl } : {}),
          api_key: canarySecret,
        }),
      });
      const text = await res.text();
      expect(res.status, tc.name).toBe(tc.expectedHttp);
      expect(res.headers.get("cache-control"), tc.name).toBe("no-store");
      expect(text, `${tc.name} leaked canary`).not.toContain(canarySecret);
      const parsed = VaultFetchModelsErrorOutputSchema.parse(JSON.parse(text));
      expect(parsed.error.code, tc.name).toBe(tc.expectedCode);
      if (tc.expectedStatusCode !== undefined) {
        expect(parsed.error.status_code, tc.name).toBe(tc.expectedStatusCode);
      }
      if (tc.expectedMsgContains !== undefined) {
        expect(parsed.error.message, tc.name).toContain(tc.expectedMsgContains);
      }
    }

    // Also verify model IDs and Anthropic display names echoing secrets are dropped from successful responses
    responder = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" },
            { id: `claude-${canarySecret}`, display_name: "Secret ID Model" },
            { id: "claude-sonnet-5-6", display_name: `Leaked ${canarySecret}` },
          ],
          has_more: false,
        }),
        { status: 200 },
      );
    const cleanRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "anthropic",
        api_key: canarySecret,
      }),
    });
    const cleanText = await cleanRes.text();
    expect(cleanRes.status).toBe(200);
    expect(cleanText).not.toContain(canarySecret);
    const cleanOut = VaultFetchModelsOutputSchema.parse(JSON.parse(cleanText));
    expect(cleanOut.models.map((m) => m.id)).toEqual(["claude-haiku-5-5"]);

    const allLogs = [
      ...logSpy.mock.calls.flat(),
      ...errSpy.mock.calls.flat(),
      ...warnSpy.mock.calls.flat(),
    ].join(" ");
    expect(allLogs).not.toContain(canarySecret);
  });

  it("enforces max 1 active fetch per actor and purpose and releases slot on client disconnect", async () => {
    let releaseFirst!: () => void;
    let firstFetchStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      firstFetchStarted = r;
    });

    let callNum = 0;
    const { app, localHeaders } = await setupVaultServer({
      sleepTestFetch: async (_url, init) => {
        callNum += 1;
        if (callNum === 1) {
          firstFetchStarted();
          return await new Promise<Response>((resolve, reject) => {
            releaseFirst = () =>
              resolve(
                new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 }),
              );
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return new Response(JSON.stringify({ models: [{ name: "nomic-embed-text" }] }), {
          status: 200,
        });
      },
    });

    const controller = new AbortController();
    const firstPromise = app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
      signal: controller.signal,
    });

    await firstStarted;

    // Concurrent second request for same actor + purpose -> 429 RATE_LIMITED
    const concurrentSame = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
    });
    expect(concurrentSame.status).toBe(429);
    expect(VaultFetchModelsErrorOutputSchema.parse(await concurrentSame.json()).error.code).toBe(
      "RATE_LIMITED",
    );

    // Different purpose (embeddings) for same actor is allowed concurrently
    const concurrentOtherPurpose = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "embeddings", provider: "ollama" }),
    });
    expect(concurrentOtherPurpose.status).toBe(200);

    // Abort first request -> slot is released immediately so next sleep request succeeds
    controller.abort();
    await Promise.resolve(firstPromise).catch(() => {});
    releaseFirst?.();

    const afterAbort = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({ purpose: "sleep", provider: "ollama" }),
    });
    expect(afterAbort.status).toBe(200);
  });

  it("exercises the real IP-pinned GET transport against a local HTTP server (Host preservation, 3xx block, >1 MiB stream limit, connect-time IP block)", async () => {
    // 1. Connect-time lookup re-check blocks metadata IP even if passed directly
    const blockedLookup = createPinnedVaultModelsLookup(
      { address: "169.254.169.254", family: 4 },
      true,
    );
    await new Promise<void>((resolve) => {
      blockedLookup("example.com", {}, (err) => {
        expect(err).toBeInstanceOf(Error);
        resolve();
      });
    });

    // 2. Real local HTTP server verifying Host header, redirect rejection, and 1 MiB stream cap
    let capturedHost = "";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      capturedHost = String(req.headers.host ?? "");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "local-pinned-model" }] }));
        return;
      }
      if (req.url === "/redirect/v1/models") {
        res.writeHead(302, { location: "http://127.0.0.1/elsewhere" });
        res.end();
        return;
      }
      if (req.url === "/huge/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("a".repeat(MAX_VAULT_MODELS_RESPONSE_BYTES + 1024));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const port = addr.port;

    // Note: sleepTestFetch is NOT passed -> uses real pinned GET transport!
    const { app, localHeaders } = await setupVaultServer({
      sleepTestLookup: async (host) => {
        if (host === "pinned-test.local") {
          return [{ address: "127.0.0.1", family: 4 }];
        }
        throw new Error(`unexpected lookup: ${host}`);
      },
    });

    const okRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "custom",
        base_url: `http://pinned-test.local:${port}/v1`,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(capturedHost).toBe(`pinned-test.local:${port}`);
    const okOut = VaultFetchModelsOutputSchema.parse(await okRes.json());
    expect(okOut.models.map((m) => m.id)).toEqual(["local-pinned-model"]);

    const redirRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "custom",
        base_url: `http://pinned-test.local:${port}/redirect/v1`,
      }),
    });
    expect(redirRes.status).toBe(502);
    expect(VaultFetchModelsErrorOutputSchema.parse(await redirRes.json()).error.code).toBe(
      "PROVIDER_REDIRECT",
    );

    const hugeRes = await app.request("/api/v1/vault/models", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        purpose: "sleep",
        provider: "custom",
        base_url: `http://pinned-test.local:${port}/huge/v1`,
      }),
    });
    expect(hugeRes.status).toBe(502);
    expect(VaultFetchModelsErrorOutputSchema.parse(await hugeRes.json()).error.code).toBe(
      "RESPONSE_TOO_LARGE",
    );
  });

  it("keeps core curated catalog and defaults consistent across Sleep and Embeddings", () => {
    expect(DEFAULT_SLEEP_MODELS).toEqual({
      ollama: "qwen3.5:4b",
      openai: "gpt-6-luna",
      anthropic: "claude-haiku-5-5",
      custom: "",
    });
    expect(CURATED_SLEEP_MODELS.openai[0]?.id).toBe("gpt-6-luna");
    expect(CURATED_SLEEP_MODELS.anthropic[0]?.id).toBe("claude-haiku-5-5");
    expect(CURATED_SLEEP_MODELS.ollama[0]?.id).toBe("qwen3.5:4b");
    expect(CURATED_SLEEP_MODELS.custom).toEqual([]);
    expect(CURATED_EMBEDDING_MODELS.openai[0]?.id).toBe("text-embedding-3-small");
    expect(CURATED_EMBEDDING_MODELS.ollama[0]?.id).toBe("nomic-embed-text");
    expect(CURATED_EMBEDDING_MODELS.custom).toEqual([]);
  });
});
