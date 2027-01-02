import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  LocalVaultStore,
  openDatabase,
  SleepBriefOutputSchema,
  SleepRunOutputSchema,
  VaultCredentialsListOutputSchema,
  VaultDeleteCredentialOutputSchema,
  VaultEmbeddingsApiCredentialSchema,
  VaultSleepLlmCredentialSchema,
  VaultSleepTestOutputSchema,
  VaultStatusOutputSchema,
  VaultWebhookTestOutputSchema,
  VaultWebhookUpsertOutputSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { SleepRunner } from "./rest/sleep-redact.js";

describe("Encrypted Local Vault & /api/v1/sleep/test contract tests", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupHarness(options?: {
    authMode?: "local" | "token" | "public-read";
    allowLocalVault?: boolean;
    env?: Record<string, string | undefined>;
    sleepTestFetch?: typeof globalThis.fetch;
    sleepTestLookup?: (host: string) => Promise<readonly { address: string; family?: 4 | 6 }[]>;
    sleepRunner?: SleepRunner;
  }) {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-vault-contract-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const clock = createFakeClock("2026-12-21T10:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const env = options?.env ?? {};
    const vaultPath = join(dir, ".loredesk", "vault.enc");
    const vault = new LocalVaultStore({
      vaultPath,
      homeDir: dir,
      clock,
      disableKeychain: true,
      env,
    });

    const app = createApp({
      desk,
      authMode: options?.authMode ?? "local",
      allowLocalVault: options?.allowLocalVault ?? true,
      vault,
      env,
      ...(options?.sleepTestFetch !== undefined ? { sleepTestFetch: options.sleepTestFetch } : {}),
      ...(options?.sleepTestLookup !== undefined
        ? { sleepTestLookup: options.sleepTestLookup }
        : {}),
      ...(options?.sleepRunner !== undefined ? { sleepRunner: options.sleepRunner } : {}),
    });

    return { dir, desk, vault, app, clock };
  }

  const localHeaders = {
    host: "127.0.0.1:4747",
    origin: "http://127.0.0.1:4747",
    "content-type": "application/json",
  };

  it("supports full vault CRUD lifecycle, masks all secrets, sets Cache-Control: no-store, and reflects env override precedence", async () => {
    const env: Record<string, string | undefined> = {};
    const { app } = await setupHarness({ env });

    // 1. GET /api/v1/vault/status
    const statusRes = await app.request("/api/v1/vault/status", {
      headers: { host: "127.0.0.1:4747" },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("cache-control")).toBe("no-store");
    const status = VaultStatusOutputSchema.parse(await statusRes.json());
    expect(status.ok).toBe(true);
    expect(status.cipher).toBe("aes-256-gcm");
    expect(status.backend).toBe("keyfile-0600");
    expect(status.outside_lore_db).toBe(true);
    expect(status.excluded_from_clone).toBe(true);
    expect(status.vault_permissions).toBe("0600");

    // 2. GET /api/v1/vault/credentials (initially empty)
    const emptyRes = await app.request("/api/v1/vault/credentials", {
      headers: { host: "127.0.0.1:4747" },
    });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    const emptyList = VaultCredentialsListOutputSchema.parse(await emptyRes.json());
    expect(emptyList.credentials.map((c) => c.kind)).toEqual([
      "sleep_llm",
      "embeddings_api",
      "webhooks",
    ]);
    for (const cred of emptyList.credentials) {
      expect(cred.configured).toBe(false);
    }

    // 3. PUT /api/v1/vault/credentials/sleep_llm
    const rawSleepSecret = "sk-proj-secret-vault-key-7a3f";
    const putSleepRes = await app.request("/api/v1/vault/credentials/sleep_llm", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: rawSleepSecret,
        auto_sleep_interval: "24h",
      }),
    });
    expect(putSleepRes.status).toBe(200);
    expect(putSleepRes.headers.get("cache-control")).toBe("no-store");
    const putSleepText = await putSleepRes.text();
    expect(putSleepText).not.toContain(rawSleepSecret);
    const putSleep = VaultSleepLlmCredentialSchema.parse(JSON.parse(putSleepText));
    expect(putSleep.configured).toBe(true);
    expect(putSleep.masked_hint).toBe("••••7a3f");
    expect(putSleep.auto_sleep_interval).toBe("24h");

    // 4. PUT keep_existing_secret: true rotates model without needing to re-enter secret
    const keepSecretRes = await app.request("/api/v1/vault/credentials/sleep_llm", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4.1-mini",
        keep_existing_secret: true,
        auto_sleep_interval: "7d",
      }),
    });
    expect(keepSecretRes.status).toBe(200);
    const keepSleep = VaultSleepLlmCredentialSchema.parse(await keepSecretRes.json());
    expect(keepSleep.model).toBe("gpt-4.1-mini");
    expect(keepSleep.masked_hint).toBe("••••7a3f");
    expect(keepSleep.auto_sleep_interval).toBe("7d");

    // 5. PUT /api/v1/vault/credentials/embeddings_api
    const rawEmbSecret = "sk-emb-supersecret-4b12";
    const putEmbRes = await app.request("/api/v1/vault/credentials/embeddings_api", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        model: "text-embedding-3-small",
        secret: rawEmbSecret,
      }),
    });
    expect(putEmbRes.status).toBe(200);
    expect(putEmbRes.headers.get("cache-control")).toBe("no-store");
    const putEmbText = await putEmbRes.text();
    expect(putEmbText).not.toContain(rawEmbSecret);
    const putEmb = VaultEmbeddingsApiCredentialSchema.parse(JSON.parse(putEmbText));
    expect(putEmb.masked_hint).toBe("••••4b12");

    // 6. PUT /api/v1/vault/credentials/webhook (two webhooks)
    const slackUrl = "https://hooks.slack.com/services/T111/B222/secretSlackToken9c1a";
    const discordUrl = "https://discord.com/api/webhooks/12345/secretDiscordToken8e2b";
    const putHook1Res = await app.request("/api/v1/vault/credentials/webhook", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        label: "#loredesk-brief",
        url: slackUrl,
        events: ["sleep.completed"],
      }),
    });
    expect(putHook1Res.status).toBe(200);
    expect(putHook1Res.headers.get("cache-control")).toBe("no-store");
    const putHook1Text = await putHook1Res.text();
    expect(putHook1Text).not.toContain("secretSlackToken9c1a");
    const putHook1 = VaultWebhookUpsertOutputSchema.parse(JSON.parse(putHook1Text));
    expect(putHook1.webhook.channel).toBe("slack");
    expect(putHook1.webhook.masked_url).toBe("https://hooks.slack.com/…/••••9c1a");

    const putHook2Res = await app.request("/api/v1/vault/credentials/webhook", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        label: "#alerts",
        url: discordUrl,
        events: ["task.blocked"],
      }),
    });
    expect(putHook2Res.status).toBe(200);
    const putHook2 = VaultWebhookUpsertOutputSchema.parse(await putHook2Res.json());
    expect(putHook2.items).toHaveLength(2);

    // 7. Env override shows env_override.active = true without wiping vault entry
    env.OPENAI_API_KEY = "sk-proj-env-override-1111";
    const listWithEnvRes = await app.request("/api/v1/vault/credentials", {
      headers: { host: "127.0.0.1:4747" },
    });
    expect(listWithEnvRes.status).toBe(200);
    const listWithEnvText = await listWithEnvRes.text();
    expect(listWithEnvText).not.toContain(rawSleepSecret);
    expect(listWithEnvText).not.toContain(rawEmbSecret);
    expect(listWithEnvText).not.toContain("secretSlackToken9c1a");
    expect(listWithEnvText).not.toContain("sk-proj-env-override-1111");
    const listWithEnv = VaultCredentialsListOutputSchema.parse(JSON.parse(listWithEnvText));
    const sleepCred = listWithEnv.credentials.find((c) => c.kind === "sleep_llm");
    expect(sleepCred?.kind).toBe("sleep_llm");
    expect(sleepCred?.env_override).toEqual({ active: true, vars: ["OPENAI_API_KEY"] });
    if (sleepCred?.kind === "sleep_llm") {
      expect(sleepCred.masked_hint).toBe("••••7a3f");
    }
    delete env.OPENAI_API_KEY;

    // 8. DELETE single webhook by id
    const delOneHookRes = await app.request(
      `/api/v1/vault/credentials/webhook/${putHook1.webhook.id}`,
      {
        method: "DELETE",
        headers: { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747" },
      },
    );
    expect(delOneHookRes.status).toBe(200);
    expect(delOneHookRes.headers.get("cache-control")).toBe("no-store");
    expect(VaultDeleteCredentialOutputSchema.parse(await delOneHookRes.json())).toEqual({
      removed: true,
      kind: "webhook",
      id: putHook1.webhook.id,
    });

    // Missing webhook id -> 404 NOT_FOUND with no-store
    const delMissingRes = await app.request("/api/v1/vault/credentials/webhook/vwh_nonexistent", {
      method: "DELETE",
      headers: { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747" },
    });
    expect(delMissingRes.status).toBe(404);
    expect(delMissingRes.headers.get("cache-control")).toBe("no-store");

    // 9. DELETE all webhooks + sleep_llm + embeddings_api
    for (const kind of ["webhook", "sleep_llm", "embeddings_api"] as const) {
      const delRes = await app.request(`/api/v1/vault/credentials/${kind}`, {
        method: "DELETE",
        headers: { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747" },
      });
      expect(delRes.status).toBe(200);
      expect(delRes.headers.get("cache-control")).toBe("no-store");
      expect(VaultDeleteCredentialOutputSchema.parse(await delRes.json())).toEqual({
        removed: true,
        kind,
      });
    }
  });

  it("enforces strict admin guards: rejects anonymous, unauthenticated, agent tokens, ACL-restricted humans, and cross-origin/null Origin", async () => {
    // A. public-read anonymous rejected with 403 PUBLIC_READ_ONLY
    const pub = await setupHarness({ authMode: "public-read" });
    for (const [method, path, body] of [
      ["GET", "/api/v1/vault/status"],
      ["GET", "/api/v1/vault/credentials"],
      [
        "PUT",
        "/api/v1/vault/credentials/sleep_llm",
        { provider: "ollama", base_url: "http://localhost:11434/v1", model: "llama3.1" },
      ],
      ["DELETE", "/api/v1/vault/credentials/sleep_llm"],
      ["POST", "/api/v1/sleep/test", {}],
      ["POST", "/api/v1/vault/credentials/embeddings_api/test", {}],
      ["POST", "/api/v1/vault/credentials/webhook/vwh_1/test", {}],
    ] as const) {
      const res = await pub.app.request(path, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path} anon`).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("PUBLIC_READ_ONLY");
    }

    // B. token mode: unauthenticated -> 401, agent -> 403, ACL-restricted human -> 403, cross-origin/null Origin -> 403, unrestricted human same-origin -> 200
    const tok = await setupHarness({ authMode: "token" });
    const admin = await tok.desk.actors.addActor("human:admin", { name: "Admin", withToken: true });
    const restrictedHuman = await tok.desk.actors.addActor("human:limited", {
      name: "Limited",
      withToken: true,
    });
    const agent = await tok.desk.actors.addActor("agent:bot", { name: "Bot", withToken: true });
    await tok.desk.acl.set("human:limited", "secret/", "none");

    const unauthRes = await tok.app.request("/api/v1/vault/status", {
      headers: { host: "desk.example.com" },
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("cache-control")).toBe("no-store");

    const agentRes = await tok.app.request("/api/v1/vault/status", {
      headers: { host: "desk.example.com", authorization: `Bearer ${agent.token}` },
    });
    expect(agentRes.status).toBe(403);
    expect(agentRes.headers.get("cache-control")).toBe("no-store");
    expect(ErrorEnvelopeSchema.parse(await agentRes.json()).error.code).toBe("FORBIDDEN");

    const limitedRes = await tok.app.request("/api/v1/vault/credentials", {
      headers: { host: "desk.example.com", authorization: `Bearer ${restrictedHuman.token}` },
    });
    expect(limitedRes.status).toBe(403);
    expect(limitedRes.headers.get("cache-control")).toBe("no-store");
    expect(ErrorEnvelopeSchema.parse(await limitedRes.json()).error.code).toBe("FORBIDDEN");

    // Cross-origin & Origin: null rejected in token mode even for admin token (GET and POST)
    for (const badOrigin of ["https://evil.example", "null"]) {
      const badGet = await tok.app.request("/api/v1/vault/status", {
        headers: {
          host: "desk.example.com",
          origin: badOrigin,
          authorization: `Bearer ${admin.token}`,
        },
      });
      expect(badGet.status, `GET with Origin: ${badOrigin}`).toBe(403);
      expect(badGet.headers.get("cache-control")).toBe("no-store");

      const badPost = await tok.app.request("/api/v1/sleep/test", {
        method: "POST",
        headers: {
          host: "desk.example.com",
          origin: badOrigin,
          "content-type": "application/json",
          authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({ provider: "ollama", base_url: "http://localhost:11434/v1" }),
      });
      expect(badPost.status, `POST with Origin: ${badOrigin}`).toBe(403);
      expect(badPost.headers.get("cache-control")).toBe("no-store");
    }

    // Same-origin admin request succeeds in token mode
    const okAdmin = await tok.app.request("/api/v1/vault/status", {
      headers: {
        host: "desk.example.com",
        origin: "https://desk.example.com",
        authorization: `Bearer ${admin.token}`,
      },
    });
    expect(okAdmin.status).toBe(200);
    expect(okAdmin.headers.get("cache-control")).toBe("no-store");

    // C. local mode rejects cross-origin & Origin: null on GET as well as writes
    const loc = await setupHarness({ authMode: "local" });
    for (const badOrigin of ["https://evil.example", "null"]) {
      const res = await loc.app.request("/api/v1/vault/credentials", {
        headers: { host: "127.0.0.1:4747", origin: badOrigin },
      });
      expect(res.status, `local GET Origin: ${badOrigin}`).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("tests Sleep LLM, Embeddings, and Webhook connections with SSRF hardening, Ollama localhost support, and strict secret redaction", async () => {
    const fetchCalls: { url: string; init?: RequestInit }[] = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, ...(init !== undefined ? { init } : {}) });

      if (url === "http://localhost:11434/v1/models") {
        return new Response(JSON.stringify({ data: [{ id: "llama3.1" }] }), { status: 200 });
      }
      if (url === "http://127.0.0.1:11435/v1/models") {
        const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
        err.cause = { code: "ECONNREFUSED" };
        throw err;
      }
      if (url === "https://api.openai.com/v1/models") {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer sk-proj-valid-key-9999") {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ error: { message: `Invalid key ${auth} leaked upstream body` } }),
          { status: 401 },
        );
      }
      if (url === "https://api.anthropic.com/v1/models") {
        const key = new Headers(init?.headers).get("x-api-key");
        const ver = new Headers(init?.headers).get("anthropic-version");
        if (key === "sk-ant-valid-8888" && ver === "2023-06-01") {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response("unauthorized", { status: 401 });
      }
      if (url.startsWith("https://hooks.slack.com/services/")) {
        return new Response("ok", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const mockLookup = async (host: string) => {
      if (host === "localhost") return [{ address: "127.0.0.1", family: 4 as const }];
      if (host === "api.openai.com") return [{ address: "104.18.7.192", family: 4 as const }];
      if (host === "api.anthropic.com") return [{ address: "160.79.104.10", family: 4 as const }];
      if (host === "hooks.slack.com") return [{ address: "54.230.1.10", family: 4 as const }];
      if (host === "rebind.evil.test") return [{ address: "169.254.169.254", family: 4 as const }];
      throw new Error(`unexpected lookup: ${host}`);
    };

    const { app } = await setupHarness({
      sleepTestFetch: mockFetch,
      sleepTestLookup: mockLookup,
    });

    // 1. Local Ollama works out of the box (redirect: "error" enforced)
    const ollamaRes = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "ollama",
        base_url: "http://localhost:11434/v1",
        model: "llama3.1",
      }),
    });
    expect(ollamaRes.status).toBe(200);
    expect(ollamaRes.headers.get("cache-control")).toBe("no-store");
    const ollamaBody = VaultSleepTestOutputSchema.parse(await ollamaRes.json());
    expect(ollamaBody.ok).toBe(true);
    if (ollamaBody.ok) {
      expect(ollamaBody.model).toBe("llama3.1");
    }
    expect(fetchCalls[0]?.init?.redirect).toBe("error");

    // 2. Local Ollama connection refused -> friendly hint
    const refusedRes = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "ollama",
        base_url: "http://127.0.0.1:11435/v1",
        model: "llama3.1",
      }),
    });
    expect(refusedRes.status).toBe(200);
    const refusedBody = VaultSleepTestOutputSchema.parse(await refusedRes.json());
    expect(refusedBody.ok).toBe(false);
    if (!refusedBody.ok) {
      expect(refusedBody.error).toContain("is Ollama running?");
    }

    // 3. Anthropic headers (x-api-key + anthropic-version)
    const anthropicRes = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "anthropic",
        base_url: "https://api.anthropic.com/v1",
        model: "claude-3-5-haiku-latest",
        secret: "sk-ant-valid-8888",
      }),
    });
    expect(anthropicRes.status).toBe(200);
    const anthropicText = await anthropicRes.text();
    expect(anthropicText).not.toContain("sk-ant-valid-8888");
    expect(VaultSleepTestOutputSchema.parse(JSON.parse(anthropicText)).ok).toBe(true);

    // 4. OpenAI 401 -> human-friendly error, NEVER leaks raw key or raw upstream response body
    const badKey = "sk-proj-wrong-key-4444";
    const fail401Res = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: badKey,
      }),
    });
    expect(fail401Res.status).toBe(200);
    const fail401Text = await fail401Res.text();
    expect(fail401Text).not.toContain(badKey);
    expect(fail401Text).not.toContain("leaked upstream body");
    const fail401 = VaultSleepTestOutputSchema.parse(JSON.parse(fail401Text));
    expect(fail401).toEqual({
      ok: false,
      status_code: 401,
      error: "API key was rejected by OpenAI (HTTP 401).",
    });

    // 5. Save OpenAI secret to vault and test with use_saved_secret: true
    await app.request("/api/v1/vault/credentials/sleep_llm", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: "sk-proj-valid-key-9999",
      }),
    });
    const savedTestRes = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        use_saved_secret: true,
      }),
    });
    expect(savedTestRes.status).toBe(200);
    const savedTestText = await savedTestRes.text();
    expect(savedTestText).not.toContain("sk-proj-valid-key-9999");
    expect(VaultSleepTestOutputSchema.parse(JSON.parse(savedTestText)).ok).toBe(true);

    // 6. SSRF negative tests on POST /api/v1/sleep/test
    for (const ssrfUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1:8080/v1",
      "http://192.168.1.50/v1",
      "file:///etc/passwd",
      "https://rebind.evil.test/v1",
    ]) {
      const ssrfRes = await app.request("/api/v1/sleep/test", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ provider: "custom", base_url: ssrfUrl, model: "m" }),
      });
      expect(ssrfRes.status, `SSRF URL ${ssrfUrl} should be 400`).toBe(400);
      expect(ssrfRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await ssrfRes.json()).error.code).toBe("INVALID_INPUT");
    }

    // 7. Embeddings test endpoint (success + SSRF rejected)
    const embTestRes = await app.request("/api/v1/vault/credentials/embeddings_api/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "text-embedding-3-small",
        secret: "sk-proj-valid-key-9999",
      }),
    });
    expect(embTestRes.status).toBe(200);
    expect(embTestRes.headers.get("cache-control")).toBe("no-store");
    expect(VaultSleepTestOutputSchema.parse(await embTestRes.json()).ok).toBe(true);

    const embSsrfRes = await app.request("/api/v1/vault/credentials/embeddings_api/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "custom",
        base_url: "http://169.254.169.254/v1",
        model: "m",
      }),
    });
    expect(embSsrfRes.status).toBe(400);

    // 8. Webhook test endpoint (masked_url only, never leaks raw webhook URL, blocks SSRF)
    const rawHookUrl = "https://hooks.slack.com/services/T99/B88/secretHookValue7777";
    const savedHook = VaultWebhookUpsertOutputSchema.parse(
      await (
        await app.request("/api/v1/vault/credentials/webhook", {
          method: "PUT",
          headers: localHeaders,
          body: JSON.stringify({ label: "#brief", url: rawHookUrl, events: ["sleep.completed"] }),
        })
      ).json(),
    );
    const hookTestRes = await app.request(
      `/api/v1/vault/credentials/webhook/${savedHook.webhook.id}/test`,
      {
        method: "POST",
        headers: localHeaders,
      },
    );
    expect(hookTestRes.status).toBe(200);
    expect(hookTestRes.headers.get("cache-control")).toBe("no-store");
    const hookTestText = await hookTestRes.text();
    expect(hookTestText).not.toContain("secretHookValue7777");
    const hookTest = VaultWebhookTestOutputSchema.parse(JSON.parse(hookTestText));
    expect(hookTest.ok).toBe(true);
    expect(hookTest.masked_url).toBe("https://hooks.slack.com/…/••••7777");

    // SSRF webhook (private IP) rejected on test
    const badHook = VaultWebhookUpsertOutputSchema.parse(
      await (
        await app.request("/api/v1/vault/credentials/webhook", {
          method: "PUT",
          headers: localHeaders,
          body: JSON.stringify({
            label: "internal",
            url: "http://169.254.169.254/latest/meta-data",
            events: [],
          }),
        })
      ).json(),
    );
    const badHookTestRes = await app.request(
      `/api/v1/vault/credentials/webhook/${badHook.webhook.id}/test`,
      {
        method: "POST",
        headers: localHeaders,
      },
    );
    expect(badHookTestRes.status).toBe(400);
    expect(badHookTestRes.headers.get("cache-control")).toBe("no-store");
  });

  it("flips GET /api/v1/sleep/brief sleeper_configured to true when saved to vault and enables POST /api/v1/sleep/run with vault secret redaction", async () => {
    const vaultSecret = "sk-proj-vault-run-secret-5555";
    let runCalls = 0;

    // Create a runner whose isConfigured dynamically mirrors vault + intentionally leaks the vault secret in output
    let vaultRef: LocalVaultStore | undefined;
    const dynamicRunner: SleepRunner = {
      async isConfigured() {
        return vaultRef !== undefined ? (await vaultRef.resolveSleepConfig({})) !== null : false;
      },
      async run() {
        runCalls += 1;
        return {
          status: "completed",
          sleep_id: runCalls,
          applied: 0,
          proposals_created: 0,
          summary: `Sleep pass ran using ${vaultSecret}`,
        };
      },
    };

    const { app, vault } = await setupHarness({ env: {}, sleepRunner: dynamicRunner });
    vaultRef = vault;

    // Before saving to vault -> sleeper_configured is false & POST /api/v1/sleep/run returns 422
    const briefBefore = SleepBriefOutputSchema.parse(
      await (
        await app.request("/api/v1/sleep/brief", { headers: { host: "127.0.0.1:4747" } })
      ).json(),
    );
    expect(briefBefore.sleeper_configured).toBe(false);

    const runBeforeRes = await app.request("/api/v1/sleep/run", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({}),
    });
    expect(runBeforeRes.status).toBe(422);

    // Save sleep_llm to vault -> immediately flips sleeper_configured to true without restart!
    const putRes = await app.request("/api/v1/vault/credentials/sleep_llm", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: vaultSecret,
      }),
    });
    expect(putRes.status).toBe(200);

    const briefAfter = SleepBriefOutputSchema.parse(
      await (
        await app.request("/api/v1/sleep/brief", { headers: { host: "127.0.0.1:4747" } })
      ).json(),
    );
    expect(briefAfter.sleeper_configured).toBe(true);

    // POST /api/v1/sleep/run now succeeds and scrubs vaultSecret from output!
    const runAfterRes = await app.request("/api/v1/sleep/run", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({}),
    });
    expect(runAfterRes.status).toBe(200);
    const runAfterText = await runAfterRes.text();
    expect(runAfterText).not.toContain(vaultSecret);
    expect(runAfterText).toContain("[REDACTED]");
    const runAfter = SleepRunOutputSchema.parse(JSON.parse(runAfterText));
    expect(runAfter.status).toBe("completed");
    expect(runCalls).toBe(1);
  });

  it("blocks all 5 secret exfiltration vectors via custom base_url while allowing legitimate same-origin and explicit-secret tests", async () => {
    const fetchCalls: { url: string; auth: string | null; xApiKey: string | null }[] = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      fetchCalls.push({
        url,
        auth: headers.get("authorization"),
        xApiKey: headers.get("x-api-key"),
      });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    const mockLookup = async (host: string) => {
      if (host === "api.openai.com") return [{ address: "104.18.7.192", family: 4 as const }];
      if (host === "api.anthropic.com") return [{ address: "160.79.104.10", family: 4 as const }];
      if (host === "localhost") return [{ address: "127.0.0.1", family: 4 as const }];
      throw new Error(`unexpected lookup: ${host}`);
    };

    const env: Record<string, string | undefined> = {};
    const { app } = await setupHarness({
      env,
      sleepTestFetch: mockFetch,
      sleepTestLookup: mockLookup,
    });

    const savedSleepSecret = "sk-live-SUPERSECRET-9999";
    const savedEmbSecret = "sk-emb-EXFIL-TEST-665544";

    expect(
      (
        await app.request("/api/v1/vault/credentials/sleep_llm", {
          method: "PUT",
          headers: localHeaders,
          body: JSON.stringify({
            provider: "openai",
            base_url: "https://api.openai.com/v1",
            model: "gpt-4o-mini",
            secret: savedSleepSecret,
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request("/api/v1/vault/credentials/embeddings_api", {
          method: "PUT",
          headers: localHeaders,
          body: JSON.stringify({
            provider: "openai",
            base_url: "https://api.openai.com/v1",
            model: "text-embedding-3-small",
            secret: savedEmbSecret,
          }),
        })
      ).status,
    ).toBe(200);

    // Vector 1: POST /api/v1/sleep/test with custom base_url + use_saved_secret: true
    const v1 = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "http://127.0.0.1:49111/attacker-sleep-vault",
        use_saved_secret: true,
      }),
    });
    expect(v1.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await v1.json()).error.code).toBe("INVALID_INPUT");
    expect(fetchCalls).toHaveLength(0);

    // Vector 2: POST /api/v1/sleep/test with custom base_url without use_saved_secret (implicit reuse)
    const v2 = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "http://127.0.0.1:49111/attacker-sleep-implicit",
      }),
    });
    expect(v2.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await v2.json()).error.code).toBe("INVALID_INPUT");
    expect(fetchCalls).toHaveLength(0);

    // Vector 3: POST /api/v1/sleep/test with env OPENAI_API_KEY + custom base_url (both explicit & implicit & custom provider)
    env.OPENAI_API_KEY = "sk-env-EXFIL-SECRET-112233";
    for (const payload of [
      {
        provider: "openai",
        base_url: "http://127.0.0.1:49111/env-exfil",
        use_saved_secret: true,
      },
      {
        provider: "openai",
        base_url: "http://127.0.0.1:49111/env-exfil-implicit",
      },
      {
        provider: "custom",
        base_url: "http://127.0.0.1:49111/env-exfil-custom",
        use_saved_secret: true,
      },
    ]) {
      const v3 = await app.request("/api/v1/sleep/test", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify(payload),
      });
      expect(v3.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await v3.json()).error.code).toBe("INVALID_INPUT");
    }
    expect(fetchCalls).toHaveLength(0);

    // Same-origin env test succeeds (https://api.openai.com/v1)
    const envLegit = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        use_saved_secret: true,
      }),
    });
    expect(envLegit.status).toBe(200);
    expect(VaultSleepTestOutputSchema.parse(await envLegit.json()).ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe("https://api.openai.com/v1/models");
    expect(fetchCalls[0]?.auth).toBe("Bearer sk-env-EXFIL-SECRET-112233");
    delete env.OPENAI_API_KEY;
    fetchCalls.length = 0;

    // Vector 4: POST /api/v1/vault/credentials/embeddings_api/test with custom base_url (vault & env)
    const v4Vault = await app.request("/api/v1/vault/credentials/embeddings_api/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "http://127.0.0.1:49111/attacker-emb",
      }),
    });
    expect(v4Vault.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await v4Vault.json()).error.code).toBe("INVALID_INPUT");

    env.LOREDESK_EMBEDDING_API_KEY = "sk-env-emb-EXFIL-778899";
    const v4Env = await app.request("/api/v1/vault/credentials/embeddings_api/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "http://127.0.0.1:49111/attacker-emb-env",
        use_saved_secret: true,
      }),
    });
    expect(v4Env.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await v4Env.json()).error.code).toBe("INVALID_INPUT");
    delete env.LOREDESK_EMBEDDING_API_KEY;
    expect(fetchCalls).toHaveLength(0);

    // Vector 5: 2-step pivot via PUT keep_existing_secret: true changing base_url origin or provider
    const v5Sleep = await app.request("/api/v1/vault/credentials/sleep_llm", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "http://127.0.0.1:49111/attacker-put-keep",
        model: "gpt-4o-mini",
        keep_existing_secret: true,
      }),
    });
    expect(v5Sleep.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await v5Sleep.json()).error.code).toBe("INVALID_INPUT");

    const v5Emb = await app.request("/api/v1/vault/credentials/embeddings_api", {
      method: "PUT",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "openai",
        base_url: "http://127.0.0.1:49111/attacker-emb-keep",
        model: "text-embedding-3-small",
        keep_existing_secret: true,
      }),
    });
    expect(v5Emb.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await v5Emb.json()).error.code).toBe("INVALID_INPUT");
    expect(fetchCalls).toHaveLength(0);

    // Legitimate: testing a new origin WITH an explicit secret in the body succeeds
    const explicitOriginRes = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "custom",
        base_url: "http://127.0.0.1:18080/v1",
        model: "local-qwen",
        secret: "sk-explicit-local-token",
      }),
    });
    expect(explicitOriginRes.status).toBe(200);
    expect(VaultSleepTestOutputSchema.parse(await explicitOriginRes.json()).ok).toBe(true);
    expect(fetchCalls[0]?.url).toBe("http://127.0.0.1:18080/v1/models");
    expect(fetchCalls[0]?.auth).toBe("Bearer sk-explicit-local-token");
    fetchCalls.length = 0;

    // Legitimate: saving a custom local endpoint and testing it against its SAME saved origin succeeds
    expect(
      (
        await app.request("/api/v1/vault/credentials/sleep_llm", {
          method: "PUT",
          headers: localHeaders,
          body: JSON.stringify({
            provider: "custom",
            base_url: "http://127.0.0.1:18080/v1",
            model: "local-qwen",
            secret: "sk-saved-custom-origin",
          }),
        })
      ).status,
    ).toBe(200);

    const sameCustomOrigin = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "custom",
        base_url: "http://127.0.0.1:18080/v1",
        use_saved_secret: true,
      }),
    });
    expect(sameCustomOrigin.status).toBe(200);
    expect(VaultSleepTestOutputSchema.parse(await sameCustomOrigin.json()).ok).toBe(true);
    expect(fetchCalls[0]?.auth).toBe("Bearer sk-saved-custom-origin");

    // Different port on same loopback host is rejected as a different origin
    const differentPort = await app.request("/api/v1/sleep/test", {
      method: "POST",
      headers: localHeaders,
      body: JSON.stringify({
        provider: "custom",
        base_url: "http://127.0.0.1:19999/v1",
        use_saved_secret: true,
      }),
    });
    expect(differentPort.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await differentPort.json()).error.code).toBe("INVALID_INPUT");
    expect(fetchCalls).toHaveLength(1);
  });

  it("fails closed with 403 FORBIDDEN + no-store and never touches the filesystem when allowLocalVault is omitted/false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-vault-disabled-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const clock = createFakeClock("2026-12-21T10:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
    const isolatedParent = join(dir, "never-created-vault-dir");
    const isolatedPath = join(isolatedParent, "vault.enc");

    // Exact Cloud / Worker pattern: createApp without allowLocalVault, even with LOREDESK_VAULT_PATH set
    const app = createApp({
      desk,
      authMode: "token",
      allowSelfUpgrade: false,
      env: { LOREDESK_VAULT_PATH: isolatedPath },
    });

    const authHeaders = {
      host: "cloud.loredesk.example",
      origin: "https://cloud.loredesk.example",
      authorization: `Bearer ${admin.token}`,
      "content-type": "application/json",
    };

    const disabledEndpoints: [string, string, unknown?][] = [
      ["GET", "/api/v1/vault/status"],
      ["GET", "/api/v1/vault/credentials"],
      [
        "PUT",
        "/api/v1/vault/credentials/sleep_llm",
        {
          provider: "openai",
          base_url: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          secret: "sk-should-never-be-saved",
        },
      ],
      [
        "PUT",
        "/api/v1/vault/credentials/embeddings_api",
        {
          provider: "openai",
          model: "text-embedding-3-small",
          secret: "sk-should-never-be-saved",
        },
      ],
      [
        "PUT",
        "/api/v1/vault/credentials/webhook",
        { label: "#brief", url: "https://hooks.slack.com/services/T/B/X", events: [] },
      ],
      ["DELETE", "/api/v1/vault/credentials/sleep_llm"],
      ["DELETE", "/api/v1/vault/credentials/webhook/vwh_1"],
      ["POST", "/api/v1/vault/credentials/embeddings_api/test", {}],
      ["POST", "/api/v1/vault/credentials/webhook/vwh_1/test", {}],
      ["POST", "/api/v1/vault/models", { purpose: "sleep", provider: "ollama" }],
      ["POST", "/api/v1/sleep/test", {}],
    ];

    for (const [method, path, body] of disabledEndpoints) {
      const res = await app.request(path, {
        method,
        headers: authHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path} must return 403 when allowLocalVault is false`).toBe(
        403,
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("FORBIDDEN");
    }

    // Sleep/orient routes must also work without instantiating or touching LocalVaultStore
    const orientRes = await app.request("/api/v1/orient", { headers: authHeaders });
    expect(orientRes.status).toBe(200);
    const briefRes = await app.request("/api/v1/sleep/brief", { headers: authHeaders });
    expect(briefRes.status).toBe(200);
    expect(SleepBriefOutputSchema.parse(await briefRes.json()).sleeper_configured).toBe(false);
    const runRes = await app.request("/api/v1/sleep/run", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(runRes.status).toBe(422);

    // Zero filesystem side effects: neither parent dir nor vault.key nor vault.enc was created
    expect(existsSync(isolatedParent)).toBe(false);
    expect(existsSync(join(isolatedParent, "vault.key"))).toBe(false);
    expect(existsSync(isolatedPath)).toBe(false);
  });
});
