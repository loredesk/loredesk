import { describe, expect, it } from "vitest";
import {
  createEmbeddingProviderFromEnv,
  DEFAULT_EMBEDDING_MODEL,
  OpenAiCompatibleEmbeddingProvider,
  redactEmbeddingSecret,
  validateEmbeddingBaseUrl,
} from "./embeddings.js";

describe("embedding provider and URL validation", () => {
  describe("validateEmbeddingBaseUrl", () => {
    it("accepts https URLs and strips trailing slashes", () => {
      expect(validateEmbeddingBaseUrl("https://api.openai.com/v1///")).toBe(
        "https://api.openai.com/v1",
      );
      expect(validateEmbeddingBaseUrl("https://openrouter.ai/api/v1/")).toBe(
        "https://openrouter.ai/api/v1",
      );
    });

    it("accepts http strictly for loopback hosts", () => {
      expect(validateEmbeddingBaseUrl("http://localhost:11434/v1/")).toBe(
        "http://localhost:11434/v1",
      );
      expect(validateEmbeddingBaseUrl("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
      expect(validateEmbeddingBaseUrl("http://[::1]:11434/v1/")).toBe("http://[::1]:11434/v1");
    });

    it("rejects remote http, non-http(s) protocols, embedded credentials, and invalid URLs", () => {
      expect(() => validateEmbeddingBaseUrl("http://example.com/v1")).toThrow(/loopback/i);
      expect(() => validateEmbeddingBaseUrl("http://192.168.1.50:11434/v1")).toThrow(/loopback/i);
      expect(() => validateEmbeddingBaseUrl("ftp://example.com/v1")).toThrow(/protocol/i);
      expect(() => validateEmbeddingBaseUrl("https://user:pass@api.openai.com/v1")).toThrow(
        /credentials/i,
      );
      expect(() => validateEmbeddingBaseUrl("https://api.openai.com/v1?x=1")).toThrow(/query/i);
      expect(() => validateEmbeddingBaseUrl("not-a-url")).toThrow(/Invalid embedding base URL/);
      expect(() => validateEmbeddingBaseUrl("   ")).toThrow(/empty/i);
    });
  });

  describe("redactEmbeddingSecret", () => {
    it("redacts explicit secrets, Bearer tokens, and sk- keys", () => {
      const secret = "my-custom-secret-token-999";
      const text = `Auth failed for ${secret}, Authorization: Bearer abc.def_123, key sk-proj-1234567890abcdef`;
      const redacted = redactEmbeddingSecret(text, secret);
      expect(redacted).not.toContain(secret);
      expect(redacted).not.toContain("abc.def_123");
      expect(redacted).not.toContain("sk-proj-1234567890abcdef");
      expect(redacted).toContain("[REDACTED]");
    });
  });

  describe("OpenAiCompatibleEmbeddingProvider", () => {
    it("sends POST /embeddings with Authorization header, dimensions, and sorts out-of-order responses by index", async () => {
      const calls: { url: string; init: RequestInit | undefined }[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1, 0] },
              { index: 0, embedding: [1, 0, 0] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const provider = new OpenAiCompatibleEmbeddingProvider({
        apiKey: "sk-test-secret-12345678",
        model: "text-embedding-3-small",
        baseUrl: "https://api.openai.com/v1/",
        dimensions: 3,
        fetch: mockFetch,
      });

      const vectors = await provider.embed(["first", "second"]);
      expect(vectors).toEqual([
        [1, 0, 0],
        [0, 1, 0],
      ]);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://api.openai.com/v1/embeddings");
      expect(calls[0]?.init?.method).toBe("POST");
      const headers = calls[0]?.init?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer sk-test-secret-12345678");
      expect(headers["content-type"]).toBe("application/json");
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
        model: "text-embedding-3-small",
        input: ["first", "second"],
        dimensions: 3,
      });

      // Empty input short-circuits without hitting fetch.
      expect(await provider.embed([])).toEqual([]);
      expect(calls).toHaveLength(1);
    });

    it("omits Authorization header for keyless local providers", async () => {
      let seenHeaders: Record<string, string> | undefined;
      const provider = new OpenAiCompatibleEmbeddingProvider({
        baseUrl: "http://localhost:11434/v1",
        model: "nomic-embed-text",
        fetch: async (_url, init) => {
          seenHeaders = init?.headers as Record<string, string>;
          return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5] }] }), {
            status: 200,
          });
        },
      });

      expect(await provider.embed(["hello"])).toEqual([[0.5, 0.5]]);
      expect(seenHeaders?.authorization).toBeUndefined();
    });

    it("redacts API keys from both HTTP error bodies and network error messages", async () => {
      const secret = "sk-live-supersecretkey987654";
      const httpProvider = new OpenAiCompatibleEmbeddingProvider({
        apiKey: secret,
        fetch: async () =>
          new Response(`Invalid API key provided: ${secret} (Bearer ${secret})`, { status: 401 }),
      });

      let httpErr: unknown;
      try {
        await httpProvider.embed(["test"]);
      } catch (err) {
        httpErr = err;
      }
      expect(httpErr).toBeInstanceOf(Error);
      expect((httpErr as Error).message).toContain("HTTP 401");
      expect((httpErr as Error).message).not.toContain(secret);
      expect((httpErr as Error).message).toContain("[REDACTED]");

      const netProvider = new OpenAiCompatibleEmbeddingProvider({
        apiKey: secret,
        fetch: async () => {
          throw new Error(`connect ECONNREFUSED using key ${secret}`);
        },
      });

      let netErr: unknown;
      try {
        await netProvider.embed(["test"]);
      } catch (err) {
        netErr = err;
      }
      expect(netErr).toBeInstanceOf(Error);
      expect((netErr as Error).message).not.toContain(secret);
      expect((netErr as Error).message).toContain("[REDACTED]");
    });

    it("enforces timeoutMs and caller AbortSignal", async () => {
      const slowFetch: typeof fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(init.signal.reason ?? new Error("aborted"));
            return;
          }
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });

      const timedProvider = new OpenAiCompatibleEmbeddingProvider({
        apiKey: "sk-test-timeout-12345678",
        timeoutMs: 25,
        fetch: slowFetch,
      });
      await expect(timedProvider.embed(["slow"])).rejects.toThrow(/Embedding request failed/);

      const controller = new AbortController();
      const abortProvider = new OpenAiCompatibleEmbeddingProvider({
        apiKey: "sk-test-abort-12345678",
        timeoutMs: 10_000,
        fetch: slowFetch,
      });
      controller.abort(new Error("caller cancelled"));
      await expect(abortProvider.embed(["cancel"], { signal: controller.signal })).rejects.toThrow(
        /Embedding request failed/,
      );
    });

    it("rejects malformed or inconsistent embedding responses", async () => {
      const badPayloads = [
        { notData: [] },
        { data: [] },
        { data: [{ index: 0, embedding: [] }] },
        { data: [{ index: 0, embedding: [1, "bad"] }] },
        { data: [{ index: 0, embedding: [1, Number.NaN] }] },
        { data: [{ index: 5, embedding: [1, 2] }] },
        {
          data: [
            { index: 0, embedding: [1, 2] },
            { index: 1, embedding: [1, 2, 3] },
          ],
        },
      ];

      for (const payload of badPayloads) {
        const texts = Array.isArray(payload.data) && payload.data.length === 2 ? ["a", "b"] : ["a"];
        const provider = new OpenAiCompatibleEmbeddingProvider({
          apiKey: "sk-test-bad-12345678",
          fetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
        });
        await expect(provider.embed(texts)).rejects.toThrow(/Invalid embedding response/);
      }
    });
  });

  describe("createEmbeddingProviderFromEnv", () => {
    it("is off by default when env vars are missing or incomplete", () => {
      expect(createEmbeddingProviderFromEnv({})).toBeUndefined();
      expect(
        createEmbeddingProviderFromEnv({
          LOREDESK_EMBEDDING_BASE_URL: "http://localhost:11434/v1",
        }),
      ).toBeUndefined();
      expect(
        createEmbeddingProviderFromEnv({ LOREDESK_EMBEDDING_MODEL: "nomic-embed-text" }),
      ).toBeUndefined();
    });

    it("enables with LOREDESK_EMBEDDING_API_KEY and optional dimensions/timeout", () => {
      const provider = createEmbeddingProviderFromEnv({
        LOREDESK_EMBEDDING_API_KEY: "sk-test-env-12345678",
        LOREDESK_EMBEDDING_DIMENSIONS: "256",
        LOREDESK_EMBEDDING_TIMEOUT_MS: "5000",
      });
      expect(provider).toBeDefined();
      expect(provider?.model).toBe(DEFAULT_EMBEDDING_MODEL);
      expect(provider?.dimensions).toBe(256);
    });

    it("enables keyless with local LOREDESK_EMBEDDING_BASE_URL + LOREDESK_EMBEDDING_MODEL", () => {
      const provider = createEmbeddingProviderFromEnv({
        LOREDESK_EMBEDDING_BASE_URL: "http://127.0.0.1:11434/v1",
        LOREDESK_EMBEDDING_MODEL: "nomic-embed-text",
      });
      expect(provider).toBeDefined();
      expect(provider?.model).toBe("nomic-embed-text");
    });

    it("rejects remote insecure http:// base URLs", () => {
      expect(() =>
        createEmbeddingProviderFromEnv({
          LOREDESK_EMBEDDING_BASE_URL: "http://remote.example.com/v1",
          LOREDESK_EMBEDDING_MODEL: "nomic-embed-text",
        }),
      ).toThrow(/loopback/i);
    });
  });
});
