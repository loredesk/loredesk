import {
  createDesk,
  createFakeClock,
  isLoredeskError,
  openDatabase,
  type Storage,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { MAX_JSON_BODY_BYTES } from "./bounded-body.js";
import {
  MAX_OAUTH_CLIENTS,
  MAX_OAUTH_REDIRECT_URI_LENGTH,
  MAX_OAUTH_REDIRECT_URIS,
  MAX_OAUTH_REQUEST_BODY_BYTES,
  OAUTH_REGISTER_HOURLY_LIMIT,
  OAUTH_REGISTER_IP_RATE_LIMIT,
} from "./oauth/index.js";

const opened: Storage[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
});

async function setup(options: { oauth?: boolean; vault?: boolean } = {}) {
  const clock = createFakeClock("2027-01-01T12:00:00.000Z");
  const storage = await openDatabase({ clock });
  opened.push(storage);
  const desk = createDesk({ storage, clock });
  const app = createApp({
    desk,
    authMode: "local",
    uiDir: false,
    allowLocalVault: options.vault ?? false,
    ...(options.oauth ? { oauth: { authenticateUser: () => ({ actorId: "human:owner" }) } } : {}),
  });
  return { app, desk, storage, clock };
}

function chunkedBody(text: string, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

function jsonRequest(url: string, body: string, chunked: boolean, method = "POST"): Request {
  const headers: Record<string, string> = { "content-type": "application/json", host: "localhost" };
  if (chunked) {
    return new Request(url, {
      method,
      headers,
      body: chunkedBody(body),
      duplex: "half",
    });
  }
  return new Request(url, { method, headers, body });
}

describe("Security batch B: bounded REST JSON bodies (#007)", () => {
  for (const chunked of [false, true]) {
    it(`rejects oversized JSON on REST routes with 413 (${chunked ? "chunked" : "Content-Length"})`, async () => {
      const { app } = await setup();
      const big = JSON.stringify({ title: "x".repeat(MAX_JSON_BODY_BYTES + 1024) });
      const res = await app.fetch(jsonRequest("http://localhost/api/v1/tasks", big, chunked));
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "PAYLOAD_TOO_LARGE",
      );
    });

    it(`rejects oversized JSON on vault routes with 413 (${chunked ? "chunked" : "Content-Length"})`, async () => {
      const { app } = await setup({ vault: true });
      const big = JSON.stringify({ api_key: "x".repeat(MAX_JSON_BODY_BYTES + 1024) });
      const res = await app.fetch(
        jsonRequest(
          "http://localhost/api/v1/vault/credentials/embeddings_api",
          big,
          chunked,
          "PUT",
        ),
      );
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "PAYLOAD_TOO_LARGE",
      );
    });
  }

  it("still accepts normal JSON bodies and reports invalid JSON as 400", async () => {
    const { app } = await setup();
    const ok = await app.fetch(
      jsonRequest(
        "http://localhost/api/v1/scratch",
        JSON.stringify({ op: "set", key: "ok", value: { a: 1 } }),
        false,
      ),
    );
    expect(ok.status).toBeLessThan(300);
    const bad = await app.fetch(jsonRequest("http://localhost/api/v1/tasks", "{nope", true));
    expect(bad.status).toBe(400);
  });
});

describe("Security batch B: OAuth body limits (#002, #005)", () => {
  const routes: Array<{ path: string; contentType: string }> = [
    { path: "/oauth/register", contentType: "application/json" },
    { path: "/oauth/token", contentType: "application/x-www-form-urlencoded" },
    { path: "/oauth/authorize", contentType: "application/x-www-form-urlencoded" },
    { path: "/oauth/revoke", contentType: "application/x-www-form-urlencoded" },
  ];
  for (const route of routes) {
    for (const chunked of [false, true]) {
      it(`returns 413 for oversized ${route.path} body (${chunked ? "chunked" : "Content-Length"})`, async () => {
        const { app, storage } = await setup({ oauth: true });
        const padding = "a".repeat(MAX_OAUTH_REQUEST_BODY_BYTES + 10);
        const body =
          route.contentType === "application/json"
            ? JSON.stringify({ redirect_uris: ["https://example.com/cb"], padding })
            : `grant_type=authorization_code&code=${padding}`;
        const req = chunked
          ? new Request(`http://localhost${route.path}`, {
              method: "POST",
              headers: { "content-type": route.contentType, host: "localhost" },
              body: chunkedBody(body, 16 * 1024),
              duplex: "half",
            })
          : new Request(`http://localhost${route.path}`, {
              method: "POST",
              headers: { "content-type": route.contentType, host: "localhost" },
              body,
            });
        const res = await app.fetch(req);
        expect(res.status).toBe(413);
        expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
        const row = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_clients");
        expect(Number(row?.n ?? 0)).toBe(0);
      });
    }
  }

  it("accepts a registration body just under the 64 KiB limit", async () => {
    const { app } = await setup({ oauth: true });
    const base = { redirect_uris: ["https://example.com/cb"], client_name: "" };
    const overhead = JSON.stringify({ ...base, padding: "" }).length;
    const body = JSON.stringify({
      ...base,
      padding: "y".repeat(MAX_OAUTH_REQUEST_BODY_BYTES - overhead),
    });
    expect(new TextEncoder().encode(body).byteLength).toBe(MAX_OAUTH_REQUEST_BODY_BYTES);
    const res = await app.fetch(
      new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", host: "localhost" },
        body,
      }),
    );
    expect(res.status).toBe(201);
  });
});

async function register(app: ReturnType<typeof createApp>, payload: unknown): Promise<Response> {
  return app.request(
    new Request("http://localhost/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", host: "localhost" },
      body: JSON.stringify(payload),
    }),
  );
}

describe("Security batch B: redirect_uris limits (#024)", () => {
  it("rejects more than 10 redirect_uris with 400", async () => {
    const { app, storage } = await setup({ oauth: true });
    const uris = Array.from(
      { length: MAX_OAUTH_REDIRECT_URIS + 1 },
      (_, i) => `https://example.com/cb/${i}`,
    );
    const res = await register(app, { redirect_uris: uris });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    const row = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_clients");
    expect(Number(row?.n ?? 0)).toBe(0);
  });

  it("rejects a redirect_uri longer than 2048 characters with 400", async () => {
    const { app } = await setup({ oauth: true });
    const long = `https://example.com/${"a".repeat(MAX_OAUTH_REDIRECT_URI_LENGTH)}`;
    const res = await register(app, { redirect_uris: [long] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
  });

  it("accepts exactly 10 redirect_uris and a 2048-character redirect_uri", async () => {
    const { app } = await setup({ oauth: true });
    const uris = Array.from(
      { length: MAX_OAUTH_REDIRECT_URIS },
      (_, i) => `https://example.com/cb/${i}`,
    );
    expect((await register(app, { redirect_uris: uris })).status).toBe(201);
    const prefix = "https://example.com/";
    const exact = prefix + "b".repeat(MAX_OAUTH_REDIRECT_URI_LENGTH - prefix.length);
    expect(exact.length).toBe(MAX_OAUTH_REDIRECT_URI_LENGTH);
    expect((await register(app, { redirect_uris: [exact] })).status).toBe(201);
  });
});

describe("Security batch B: registration rate limit and oauth_clients cap (#013)", () => {
  it("rate limits POST /oauth/register per IP with 429 and Retry-After", async () => {
    const { app } = await setup({ oauth: true });
    for (let i = 0; i < OAUTH_REGISTER_IP_RATE_LIMIT; i++) {
      const res = await register(app, { redirect_uris: ["https://example.com/cb"] });
      expect(res.status).toBe(201);
    }
    const limited = await register(app, { redirect_uris: ["https://example.com/cb"] });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await limited.json()) as { error: string }).error).toBe("temporarily_unavailable");
  });

  it("enforces the durable hourly registration limit with 429", async () => {
    const { storage, clock } = await setup({ oauth: true });
    const now = clock.now();
    for (let i = 0; i < OAUTH_REGISTER_HOURLY_LIMIT; i++) {
      await storage.run(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
         VALUES (?, '', '[]', '[]', '[]', 'none', ?)`,
        [`ld_client_seed${i}`, now],
      );
    }
    const { handleOAuthEndpointRequest, resolveOAuthUrls } = await import("./oauth/index.js");
    const desk = createDesk({ storage, clock });
    const res = await handleOAuthEndpointRequest({
      request: new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", host: "localhost" },
        body: JSON.stringify({ redirect_uris: ["https://example.com/cb"] }),
      }),
      storage,
      desk,
      urls: resolveOAuthUrls(new Request("http://localhost/oauth/register")),
    });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("caps oauth_clients rows, pruning unused clients but keeping clients with tokens", async () => {
    const { storage, clock } = await setup({ oauth: true });
    const { handleOAuthEndpointRequest, resolveOAuthUrls } = await import("./oauth/index.js");
    const desk = createDesk({ storage, clock });
    await desk.actors.addActor("agent:cap", { name: "Cap" });
    const old = new Date(Date.parse(clock.now()) - 48 * 60 * 60_000).toISOString();
    // One old client that obtained a token, the rest old and unused.
    for (let i = 0; i < MAX_OAUTH_CLIENTS; i++) {
      await storage.run(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
         VALUES (?, '', '[]', '[]', '[]', 'none', ?)`,
        [`ld_client_cap${String(i).padStart(5, "0")}`, old],
      );
    }
    await storage.run(
      `INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, actor_id, scope, resource, expires_at, created_at)
       VALUES ('h1', 'access', 'f1', 'ld_client_cap00000', 'agent:cap', 'mcp:read', 'http://localhost/mcp', ?, ?)`,
      [new Date(Date.parse(clock.now()) + 3600_000).toISOString(), old],
    );
    const call = () =>
      handleOAuthEndpointRequest({
        request: new Request("http://localhost/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json", host: "localhost" },
          body: JSON.stringify({ redirect_uris: ["https://example.com/cb"] }),
        }),
        storage,
        desk,
        urls: resolveOAuthUrls(new Request("http://localhost/oauth/register")),
      });
    const res = await call();
    expect(res.status).toBe(201);
    const count = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_clients");
    expect(Number(count?.n)).toBe(MAX_OAUTH_CLIENTS);
    const kept = await storage.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = 'ld_client_cap00000'",
    );
    expect(Number(kept?.n)).toBe(1);
  });

  it("returns 429 when the client cap is reached and every client is in use", async () => {
    const { storage, clock } = await setup({ oauth: true });
    const { handleOAuthEndpointRequest, resolveOAuthUrls } = await import("./oauth/index.js");
    const desk = createDesk({ storage, clock });
    await desk.actors.addActor("agent:cap", { name: "Cap" });
    const old = new Date(Date.parse(clock.now()) - 48 * 60 * 60_000).toISOString();
    for (let i = 0; i < MAX_OAUTH_CLIENTS; i++) {
      const id = `ld_client_used${String(i).padStart(5, "0")}`;
      await storage.run(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
         VALUES (?, '', '[]', '[]', '[]', 'none', ?)`,
        [id, old],
      );
      await storage.run(
        `INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, actor_id, scope, resource, expires_at, created_at)
         VALUES (?, 'access', ?, ?, 'agent:cap', 'mcp:read', 'http://localhost/mcp', ?, ?)`,
        [
          `hash${i}`,
          `fam${i}`,
          id,
          new Date(Date.parse(clock.now()) + 3600_000).toISOString(),
          old,
        ],
      );
    }
    const res = await handleOAuthEndpointRequest({
      request: new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", host: "localhost" },
        body: JSON.stringify({ redirect_uris: ["https://example.com/cb"] }),
      }),
      storage,
      desk,
      urls: resolveOAuthUrls(new Request("http://localhost/oauth/register")),
    });
    expect(res.status).toBe(429);
    const count = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_clients");
    expect(Number(count?.n)).toBe(MAX_OAUTH_CLIENTS);
  });
});

describe("Security batch B: scratch size check before serialization (#032)", () => {
  async function scratchSetup(maxBytes?: number) {
    const clock = createFakeClock("2027-01-01T12:00:00.000Z");
    const storage = await openDatabase({ clock });
    opened.push(storage);
    const desk = createDesk({ storage, clock });
    return { desk, storage, maxBytes };
  }

  async function codeOf(fn: () => Promise<unknown>): Promise<string> {
    try {
      await fn();
      return "ok";
    } catch (error) {
      return isLoredeskError(error) ? error.code : String(error);
    }
  }

  it("rejects oversized strings, huge arrays and deep nesting with SCRATCH_QUOTA", async () => {
    const { desk } = await scratchSetup();
    const actor = "agent:scratch-b";
    expect(
      await codeOf(() =>
        desk.scratch.scratch(actor, { op: "set", key: "s", value: "x".repeat(2 * 1024 * 1024) }),
      ),
    ).toBe("SCRATCH_QUOTA");
    expect(
      await codeOf(() =>
        desk.scratch.scratch(actor, {
          op: "set",
          key: "a",
          value: Array.from({ length: 400_000 }, (_, i) => i),
        }),
      ),
    ).toBe("SCRATCH_QUOTA");
    let deep: unknown = "leaf";
    for (let i = 0; i < 600_000; i++) deep = [deep];
    const started = Date.now();
    expect(
      await codeOf(() => desk.scratch.scratch(actor, { op: "set", key: "d", value: deep })),
    ).toBe("SCRATCH_QUOTA");
    expect(Date.now() - started).toBeLessThan(5_000);
    const rows = await desk.scratch.scratch(actor, { op: "list" });
    expect(rows.keys ?? []).toHaveLength(0);
  });

  it("rejects escaped-heavy strings whose serialized size exceeds the quota", async () => {
    const { desk } = await scratchSetup();
    // Each newline serializes as two characters, so 600k newlines exceed 1 MiB once escaped.
    expect(
      await codeOf(() =>
        desk.scratch.scratch("agent:scratch-b", {
          op: "set",
          key: "n",
          value: "\n".repeat(600_000),
        }),
      ),
    ).toBe("SCRATCH_QUOTA");
  });

  it("keeps normal scratch values, unicode and boundary sizes working", async () => {
    const { desk } = await scratchSetup();
    const actor = "agent:scratch-b";
    const set = await desk.scratch.scratch(actor, {
      op: "set",
      key: "ok",
      value: { text: "zażółć gęślą jaźń 😀", nested: [1, true, null, { a: "\u0001" }] },
    });
    expect(set.key).toBe("ok");
    // Exactly 1 MiB serialized (quotes + 1-byte key) fits the default quota.
    const key = "k";
    const fitting = "e".repeat(1024 * 1024 - 2 - key.length);
    const ok = await desk.scratch.scratch("agent:scratch-boundary", {
      op: "set",
      key,
      value: fitting,
    });
    expect(ok.usage.bytes).toBe(1024 * 1024);
    expect(
      await codeOf(() =>
        desk.scratch.scratch("agent:scratch-boundary-2", {
          op: "set",
          key,
          value: `${fitting}e`,
        }),
      ),
    ).toBe("SCRATCH_QUOTA");
  });

  it("still reports circular and non-serialisable values as INVALID_ARGUMENT", async () => {
    const { desk } = await scratchSetup();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      await codeOf(() =>
        desk.scratch.scratch("agent:scratch-b", { op: "set", key: "c", value: circular }),
      ),
    ).toBe("INVALID_ARGUMENT");
    expect(
      await codeOf(() =>
        desk.scratch.scratch("agent:scratch-b", { op: "set", key: "b", value: 1n }),
      ),
    ).toBe("INVALID_ARGUMENT");
  });

  it("rejects oversized scratch over REST with 413", async () => {
    const { desk } = await scratchSetup();
    const app = createApp({ desk, authMode: "local", uiDir: false });
    const res = await app.fetch(
      new Request("http://localhost/api/v1/scratch", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "localhost",
          "x-loredesk-actor": "agent:scratch-b",
        },
        body: JSON.stringify({ op: "set", key: "big", value: "x".repeat(1024 * 1024 + 10) }),
      }),
    );
    expect(res.status).toBe(413);
  });
});
