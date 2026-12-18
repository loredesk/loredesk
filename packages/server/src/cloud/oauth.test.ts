import { createDesk, createFakeClock, openSqliteStorage, type Storage } from "@loredesk/core";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { formatBearerChallenge } from "./cors.js";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  computePkceS256Challenge,
  handleOAuthEndpointRequest,
  hashOAuthSecret,
  normalizeOAuthResource,
  OAUTH_SCOPES,
  resolveOAuthUrls,
  validateRedirectUri,
  verifyPkceS256,
} from "./oauth.js";
import { resolveCloudDeskRoute } from "./routing.js";
import type { WorkerEnv, WorkerStorageConfig } from "./types.js";
import { createCloudflareWorker } from "./worker.js";

describe("OAuth 2.1 pure helpers", () => {
  it("computes SHA-256 hex secret digests deterministically", () => {
    const h1 = hashOAuthSecret("ld_oat_example_secret");
    const h2 = hashOAuthSecret("ld_oat_example_secret");
    const h3 = hashOAuthSecret("ld_oat_other_secret");
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it("computes and verifies PKCE S256 challenges per RFC 7636", () => {
    // RFC 7636 Appendix B official test vector
    const rfcVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const rfcChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(computePkceS256Challenge(rfcVerifier)).toBe(rfcChallenge);
    expect(verifyPkceS256(rfcVerifier, rfcChallenge)).toBe(true);

    // Wrong verifier or challenge fails
    expect(verifyPkceS256(`${rfcVerifier}x`, rfcChallenge)).toBe(false);
    expect(verifyPkceS256(rfcVerifier, `${rfcChallenge.slice(0, -1)}A`)).toBe(false);
    expect(verifyPkceS256(rfcVerifier, "short")).toBe(false);

    // Max-length (128) valid verifier with all RFC 7636 unreserved chars
    const longVerifier = `${"A".repeat(40)}${"z".repeat(40)}${"0".repeat(44)}-._~`;
    expect(longVerifier).toHaveLength(128);
    expect(verifyPkceS256(longVerifier, computePkceS256Challenge(longVerifier))).toBe(true);

    // Too short (<43), too long (>128), or invalid characters rejected
    const tooShort = "a".repeat(42);
    expect(verifyPkceS256(tooShort, computePkceS256Challenge(tooShort))).toBe(false);
    const tooLong = "a".repeat(129);
    expect(verifyPkceS256(tooLong, computePkceS256Challenge(tooLong))).toBe(false);
    const invalidChars = `${"a".repeat(42)}!`;
    expect(verifyPkceS256(invalidChars, computePkceS256Challenge(invalidChars))).toBe(false);
  });

  it("validates redirect_uri strictly (HTTPS, loopback HTTP only, no fragments or unsafe schemes)", () => {
    for (const valid of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://example.com:8443/callback?app=loredesk",
      "http://127.0.0.1/callback",
      "http://127.0.0.1:8787/oauth/cb",
      "http://localhost:3000/cb",
      "http://[::1]:4321/cb",
    ]) {
      expect(validateRedirectUri(valid), valid).toBe(true);
    }

    for (const invalid of [
      "",
      "   ",
      "not-a-url",
      "http://example.com/callback",
      "http://192.168.1.10/callback",
      "http://0.0.0.0:3000/callback",
      "http://127.0.0.2:3000/callback",
      "https://claude.ai/callback#fragment",
      "https://claude.ai/callback#",
      "http://127.0.0.1:8080/cb#frag",
      "javascript:alert(1)",
      "data:text/html,hi",
      "ftp://example.com/cb",
      "https://user:pass@example.com/cb",
      " https://example.com/cb",
      "https://example.com/cb ",
    ]) {
      expect(validateRedirectUri(invalid), invalid).toBe(false);
    }
  });

  it("normalizes RFC 8707 OAuth resource URIs consistently", () => {
    expect(normalizeOAuthResource("https://alpha.cloud.loredesk.dev/mcp")).toBe(
      "https://alpha.cloud.loredesk.dev/mcp",
    );
    expect(normalizeOAuthResource("https://ALPHA.cloud.loredesk.dev:443/mcp/")).toBe(
      "https://alpha.cloud.loredesk.dev/mcp",
    );
    expect(normalizeOAuthResource("https://cloud.loredesk.dev/desks/alpha/mcp///")).toBe(
      "https://cloud.loredesk.dev/desks/alpha/mcp",
    );
    expect(normalizeOAuthResource("https://desk.example.com/")).toBe("https://desk.example.com/");
    expect(normalizeOAuthResource("http://127.0.0.1:8787/mcp/")).toBe("http://127.0.0.1:8787/mcp");

    for (const bad of [
      "",
      "   ",
      "not-a-url",
      "https://alpha.cloud.loredesk.dev/mcp#frag",
      "https://alpha.cloud.loredesk.dev/mcp#",
      "https://user:pass@alpha.cloud.loredesk.dev/mcp",
      "ftp://alpha.cloud.loredesk.dev/mcp",
    ]) {
      expect(normalizeOAuthResource(bad), bad).toBeNull();
    }
  });

  it("resolves canonical OAuth URLs and RFC 9728 / RFC 8414 metadata for subdomain, path-prefix, and single-tenant routes", () => {
    // 1. Subdomain routing
    const subReq = new Request("https://alpha.cloud.loredesk.dev/mcp");
    const subRoute = resolveCloudDeskRoute(subReq, { cloudDomain: "cloud.loredesk.dev" });
    expect(subRoute).toMatchObject({ kind: "desk", deskSlug: "alpha", source: "subdomain" });
    const subUrls = resolveOAuthUrls(subReq, subRoute);
    expect(subUrls).toEqual({
      issuer: "https://alpha.cloud.loredesk.dev",
      resource: "https://alpha.cloud.loredesk.dev/mcp",
      resourceMetadataUrl: "https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://alpha.cloud.loredesk.dev/.well-known/oauth-authorization-server",
    });

    expect(buildProtectedResourceMetadata(subUrls)).toEqual({
      resource: "https://alpha.cloud.loredesk.dev/mcp",
      authorization_servers: ["https://alpha.cloud.loredesk.dev"],
      bearer_methods_supported: ["header"],
      scopes_supported: [...OAUTH_SCOPES],
    });
    expect(
      buildProtectedResourceMetadata(subUrls, {
        authorizationServers: ["https://idp.example.com"],
      }).authorization_servers,
    ).toEqual(["https://idp.example.com"]);

    expect(buildAuthorizationServerMetadata(subUrls)).toEqual({
      issuer: "https://alpha.cloud.loredesk.dev",
      authorization_endpoint: "https://alpha.cloud.loredesk.dev/oauth/authorize",
      token_endpoint: "https://alpha.cloud.loredesk.dev/oauth/token",
      registration_endpoint: "https://alpha.cloud.loredesk.dev/oauth/register",
      revocation_endpoint: "https://alpha.cloud.loredesk.dev/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...OAUTH_SCOPES],
    });

    // 2. Path-prefix routing (including RFC 9728 / RFC 8414 path-insertion routes)
    const pathPrmReq = new Request(
      "https://cloud.loredesk.dev/.well-known/oauth-protected-resource/desks/alpha/mcp",
    );
    const pathPrmRoute = resolveCloudDeskRoute(pathPrmReq, { cloudDomain: "cloud.loredesk.dev" });
    expect(pathPrmRoute).toMatchObject({ kind: "desk", deskSlug: "alpha", source: "path" });
    if (pathPrmRoute.kind === "desk") {
      expect(new URL(pathPrmRoute.rewrittenRequest.url).pathname).toBe(
        "/.well-known/oauth-protected-resource",
      );
    }

    const pathAsReq = new Request(
      "https://cloud.loredesk.dev/.well-known/oauth-authorization-server/desks/alpha",
    );
    const pathAsRoute = resolveCloudDeskRoute(pathAsReq, { cloudDomain: "cloud.loredesk.dev" });
    expect(pathAsRoute).toMatchObject({ kind: "desk", deskSlug: "alpha", source: "path" });
    if (pathAsRoute.kind === "desk") {
      expect(new URL(pathAsRoute.rewrittenRequest.url).pathname).toBe(
        "/.well-known/oauth-authorization-server",
      );
    }

    const pathUrls = resolveOAuthUrls(pathPrmReq, pathPrmRoute);
    expect(pathUrls).toEqual({
      issuer: "https://cloud.loredesk.dev/desks/alpha",
      resource: "https://cloud.loredesk.dev/desks/alpha/mcp",
      resourceMetadataUrl:
        "https://cloud.loredesk.dev/.well-known/oauth-protected-resource/desks/alpha/mcp",
      authorizationServerMetadataUrl:
        "https://cloud.loredesk.dev/desks/alpha/.well-known/oauth-authorization-server",
    });

    expect(buildAuthorizationServerMetadata(pathUrls)).toMatchObject({
      issuer: "https://cloud.loredesk.dev/desks/alpha",
      authorization_endpoint: "https://cloud.loredesk.dev/desks/alpha/oauth/authorize",
      token_endpoint: "https://cloud.loredesk.dev/desks/alpha/oauth/token",
      registration_endpoint: "https://cloud.loredesk.dev/desks/alpha/oauth/register",
      revocation_endpoint: "https://cloud.loredesk.dev/desks/alpha/oauth/revoke",
    });

    // Conflicting subdomain vs path-insertion slug is rejected
    const conflictReq = new Request(
      "https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource/desks/beta/mcp",
    );
    expect(resolveCloudDeskRoute(conflictReq, { cloudDomain: "cloud.loredesk.dev" })).toMatchObject(
      { kind: "error", status: 400 },
    );

    // Invalid slug in path-insertion well-known route is rejected
    const badSlugReq = new Request(
      "https://cloud.loredesk.dev/.well-known/oauth-authorization-server/desks/BadSlug",
    );
    expect(resolveCloudDeskRoute(badSlugReq, { cloudDomain: "cloud.loredesk.dev" })).toMatchObject({
      kind: "error",
      status: 400,
    });

    // 3. Single-tenant routing (with and without publicUrl)
    const singleReq = new Request("https://desk.example.com/mcp");
    const singleRoute = resolveCloudDeskRoute(singleReq);
    expect(singleRoute).toEqual({ kind: "none" });
    expect(resolveOAuthUrls(singleReq, singleRoute)).toEqual({
      issuer: "https://desk.example.com",
      resource: "https://desk.example.com/mcp",
      resourceMetadataUrl: "https://desk.example.com/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://desk.example.com/.well-known/oauth-authorization-server",
    });
    expect(resolveOAuthUrls(singleReq, singleRoute, "https://public.example.com/extra")).toEqual({
      issuer: "https://public.example.com",
      resource: "https://public.example.com/mcp",
      resourceMetadataUrl: "https://public.example.com/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://public.example.com/.well-known/oauth-authorization-server",
    });
  });

  it("formats WWW-Authenticate Bearer challenges with optional resource_metadata", () => {
    const noAuthReq = new Request("https://alpha.cloud.loredesk.dev/mcp");
    const withAuthReq = new Request("https://alpha.cloud.loredesk.dev/mcp", {
      headers: { authorization: "Bearer bad" },
    });
    const metaUrl = "https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource";

    expect(formatBearerChallenge(noAuthReq)).toBe('Bearer realm="loredesk"');
    expect(formatBearerChallenge(withAuthReq)).toBe(
      'Bearer realm="loredesk", error="invalid_token"',
    );
    expect(formatBearerChallenge(noAuthReq, metaUrl)).toBe(
      `Bearer realm="loredesk", resource_metadata="${metaUrl}"`,
    );
    expect(formatBearerChallenge(withAuthReq, metaUrl)).toBe(
      `Bearer realm="loredesk", error="invalid_token", resource_metadata="${metaUrl}"`,
    );
  });

  it("serves .well-known discovery on Cloud Worker before auth/DB and supports oauth.enabled=false", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>();
    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      storageFactory,
    });
    const env: WorkerEnv = {};

    const subPrm = await worker.fetch(
      new Request("https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource"),
      env,
    );
    expect(subPrm.status).toBe(200);
    expect(await subPrm.json()).toEqual({
      resource: "https://alpha.cloud.loredesk.dev/mcp",
      authorization_servers: ["https://alpha.cloud.loredesk.dev"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:read", "mcp:write", "offline_access"],
    });

    const pathPrm = await worker.fetch(
      new Request(
        "https://cloud.loredesk.dev/.well-known/oauth-protected-resource/desks/alpha/mcp",
      ),
      env,
    );
    expect(pathPrm.status).toBe(200);
    expect(await pathPrm.json()).toEqual({
      resource: "https://cloud.loredesk.dev/desks/alpha/mcp",
      authorization_servers: ["https://cloud.loredesk.dev/desks/alpha"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:read", "mcp:write", "offline_access"],
    });

    const pathAs = await worker.fetch(
      new Request("https://cloud.loredesk.dev/desks/alpha/.well-known/oauth-authorization-server"),
      env,
    );
    expect(pathAs.status).toBe(200);
    expect(await pathAs.json()).toMatchObject({
      issuer: "https://cloud.loredesk.dev/desks/alpha",
      token_endpoint: "https://cloud.loredesk.dev/desks/alpha/oauth/token",
    });

    expect(storageFactory).not.toHaveBeenCalled();

    // When oauth.enabled is false, discovery is disabled and 401 omits resource_metadata
    const disabledWorker = createCloudflareWorker({
      oauth: { enabled: false },
      storageFactory,
    });
    const disabledRes = await disabledWorker.fetch(
      new Request("https://cloud.example.com/.well-known/oauth-protected-resource"),
      env,
    );
    expect(disabledRes.status).toBe(401);
    expect(disabledRes.headers.get("www-authenticate")).toBe('Bearer realm="loredesk"');
    expect(storageFactory).not.toHaveBeenCalled();
  });

  it("enforces OAuth scopes on REST and MCP without altering CLI token or local-mode behavior", async () => {
    const storage = openSqliteStorage();
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const desk = createDesk({ storage, clock });
    try {
      const { migrate, loadBundledMigrations } = await import("@loredesk/core");
      await migrate(storage, await loadBundledMigrations(), clock.now);
      const cliActor = await desk.actors.addActor("agent:cli-bot", {
        name: "CLI Bot",
        withToken: true,
      });
      await desk.actors.addActor("agent:oauth-ro", { name: "OAuth RO" });

      const app = createApp({
        desk,
        authMode: "token",
        uiDir: false,
        resourceMetadataUrl: "https://desk.example.com/.well-known/oauth-protected-resource",
        resolveBearerToken: async (token) => {
          if (token === "oauth-read-only-token") {
            return { actor: "agent:oauth-ro", scopes: ["mcp:read"] };
          }
          return undefined;
        },
      });

      // CLI token can write via REST
      const cliWrite = await app.request("/api/v1/concepts/kb/from-cli", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${cliActor.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "Note", title: "CLI Note", body: "Hello from CLI." }),
      });
      expect(cliWrite.status).toBe(201);

      // OAuth read-only token can read via REST
      const roRead = await app.request("/api/v1/concepts/kb/from-cli", {
        headers: { authorization: "Bearer oauth-read-only-token" },
      });
      expect(roRead.status).toBe(200);

      // OAuth read-only token is rejected on REST write with 403 FORBIDDEN
      const roWrite = await app.request("/api/v1/concepts/kb/blocked", {
        method: "PUT",
        headers: {
          authorization: "Bearer oauth-read-only-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "Note", title: "Blocked", body: "No write scope." }),
      });
      expect(roWrite.status).toBe(403);
      expect(await roWrite.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

      // OAuth read-only token can call read tools via MCP, but mutating tools are rejected with FORBIDDEN
      const mcpReadRes = await app.request("/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer oauth-read-only-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "read", arguments: { ids: ["kb/from-cli"] } },
        }),
      });
      expect(mcpReadRes.status).toBe(200);
      const mcpReadJson = (await mcpReadRes.json()) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      expect(mcpReadJson.result.isError).not.toBe(true);
      expect(mcpReadJson.result.content[0]?.text).toContain("Hello from CLI.");

      const mcpWriteRes = await app.request("/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer oauth-read-only-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "write",
            arguments: { id: "kb/mcp-blocked", type: "Note", body: "Blocked write" },
          },
        }),
      });
      expect(mcpWriteRes.status).toBe(200);
      const mcpWriteJson = (await mcpWriteRes.json()) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      expect(mcpWriteJson.result.isError).toBe(true);
      expect(mcpWriteJson.result.content[0]?.text).toContain("FORBIDDEN");

      // Unauthenticated /mcp returns 401 with resource_metadata
      const unauthMcp = await app.request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(unauthMcp.status).toBe(401);
      expect(unauthMcp.headers.get("www-authenticate")).toBe(
        'Bearer realm="loredesk", resource_metadata="https://desk.example.com/.well-known/oauth-protected-resource"',
      );
    } finally {
      await desk.close();
    }
  });

  it("upgrades canonical OAuth origin to https when trustProxy=true and X-Forwarded-Proto starts with https", async () => {
    const proxiedReq = new Request("http://alpha.cloud.loredesk.dev/mcp", {
      headers: { "x-forwarded-proto": "https, http" },
    });
    const route = resolveCloudDeskRoute(proxiedReq, { cloudDomain: "cloud.loredesk.dev" });

    // Default (trustProxy=false) keeps http:
    expect(resolveOAuthUrls(proxiedReq, route)).toMatchObject({
      issuer: "http://alpha.cloud.loredesk.dev",
      resource: "http://alpha.cloud.loredesk.dev/mcp",
    });

    // trustProxy=true upgrades to https:
    expect(resolveOAuthUrls(proxiedReq, route, undefined, true)).toEqual({
      issuer: "https://alpha.cloud.loredesk.dev",
      resource: "https://alpha.cloud.loredesk.dev/mcp",
      resourceMetadataUrl: "https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://alpha.cloud.loredesk.dev/.well-known/oauth-authorization-server",
    });

    // Explicit publicUrl takes precedence over X-Forwarded-Proto
    expect(resolveOAuthUrls(proxiedReq, route, "https://custom.example.com", true).issuer).toBe(
      "https://custom.example.com",
    );

    // Worker passes trustProxy into resolveOAuthUrls for discovery
    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      trustProxy: true,
    });
    const discRes = await worker.fetch(
      new Request("http://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource", {
        headers: { "x-forwarded-proto": "https" },
      }),
      {},
    );
    expect(discRes.status).toBe(200);
    expect(await discRes.json()).toMatchObject({
      resource: "https://alpha.cloud.loredesk.dev/mcp",
      authorization_servers: ["https://alpha.cloud.loredesk.dev"],
    });
  });

  it("enforces oauth_clients.grant_types before issuing or refreshing refresh_token and clamps consent scopes to requestedScopes", async () => {
    const storage = openSqliteStorage();
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const desk = createDesk({ storage, clock });
    try {
      const { migrate, loadBundledMigrations } = await import("@loredesk/core");
      await migrate(storage, await loadBundledMigrations(), clock.now);
      // Create lightweight SQLite OAuth tables for unit testing handleOAuthEndpointRequest.
      await storage.exec(`
        CREATE TABLE oauth_clients (
          client_id TEXT PRIMARY KEY,
          client_name TEXT NOT NULL DEFAULT '',
          redirect_uris TEXT NOT NULL,
          grant_types TEXT NOT NULL,
          response_types TEXT NOT NULL,
          token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
          created_at TEXT NOT NULL
        );
        CREATE TABLE oauth_codes (
          code_hash TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          redirect_uri TEXT NOT NULL,
          scope TEXT NOT NULL,
          resource TEXT NOT NULL,
          code_challenge TEXT NOT NULL,
          code_challenge_method TEXT NOT NULL DEFAULT 'S256',
          expires_at TEXT NOT NULL,
          used_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE oauth_tokens (
          token_hash TEXT PRIMARY KEY,
          token_type TEXT NOT NULL,
          family_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          resource TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          rotated_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL
        );
      `);
      await desk.actors.addActor("agent:oauth-unit", { name: "OAuth Unit" });

      const urls = {
        issuer: "https://alpha.cloud.loredesk.dev",
        resource: "https://alpha.cloud.loredesk.dev/mcp",
        resourceMetadataUrl:
          "https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource",
        authorizationServerMetadataUrl:
          "https://alpha.cloud.loredesk.dev/.well-known/oauth-authorization-server",
      };
      const redirectUri = "https://claude.ai/api/mcp/auth_callback";

      // 1. Register a client with ONLY authorization_code (no refresh_token grant)
      const regRes = await handleOAuthEndpointRequest({
        request: new Request("https://alpha.cloud.loredesk.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "AuthCode Only Client",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code"],
          }),
        }),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
      });
      expect(regRes.status).toBe(201);
      const client = (await regRes.json()) as { client_id: string; grant_types: string[] };
      expect(client.grant_types).toEqual(["authorization_code"]);

      // 2. Authorize requesting mcp:read + offline_access; approveConsent tries to escalate to mcp:write
      const verifier = "unit-verifier-with-plenty-of-length-1234567890abcd";
      const challenge = computePkceS256Challenge(verifier);
      const authUrl = new URL("https://alpha.cloud.loredesk.dev/oauth/authorize");
      authUrl.searchParams.set("client_id", client.client_id);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("scope", "mcp:read offline_access");

      const authRes = await handleOAuthEndpointRequest({
        request: new Request(authUrl.toString()),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
        options: {
          authenticateUser: () => ({ actorId: "agent:oauth-unit" }),
          // Attempt to widen scope beyond requestedScopes with mcp:write
          approveConsent: () => ({
            approved: true,
            scopes: ["mcp:read", "mcp:write", "offline_access"],
          }),
        },
      });
      expect(authRes.status).toBe(302);
      const code = new URL(authRes.headers.get("location") ?? "").searchParams.get("code") ?? "";
      expect(code).toMatch(/^ld_code_/);

      // 3. Exchange code: scope MUST be clamped (no mcp:write), and NO refresh_token issued (client lacks refresh_token grant)
      const tokenRes = await handleOAuthEndpointRequest({
        request: new Request("https://alpha.cloud.loredesk.dev/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: client.client_id,
            redirect_uri: redirectUri,
            code_verifier: verifier,
          }),
        }),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
      });
      expect(tokenRes.status).toBe(200);
      const tokenPayload = (await tokenRes.json()) as {
        access_token: string;
        scope: string;
        refresh_token?: string;
      };
      expect(tokenPayload.scope).toBe("mcp:read offline_access");
      expect(tokenPayload.scope).not.toContain("mcp:write");
      expect(tokenPayload.refresh_token).toBeUndefined();

      // 4. Attempting refresh_token grant with a client that lacks refresh_token in grant_types -> 400 unauthorized_client
      const deniedRefreshRes = await handleOAuthEndpointRequest({
        request: new Request("https://alpha.cloud.loredesk.dev/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: "ld_ort_any_token",
            client_id: client.client_id,
          }),
        }),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
      });
      expect(deniedRefreshRes.status).toBe(400);
      expect(await deniedRefreshRes.json()).toMatchObject({ error: "unauthorized_client" });

      // 5. approveConsent returning disjoint scopes from requestedScopes -> 400 invalid_scope
      const disjointAuthUrl = new URL(authUrl.toString());
      disjointAuthUrl.searchParams.set("scope", "mcp:read");
      const disjointRes = await handleOAuthEndpointRequest({
        request: new Request(disjointAuthUrl.toString()),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
        options: {
          authenticateUser: () => ({ actorId: "agent:oauth-unit" }),
          approveConsent: () => ({ approved: true, scopes: ["mcp:write"] }),
        },
      });
      expect(disjointRes.status).toBe(400);
      expect(await disjointRes.json()).toMatchObject({ error: "invalid_scope" });

      // 6. Client stripped of authorization_code grant is rejected on authorization_code exchange with 400 unauthorized_client
      const authRes2 = await handleOAuthEndpointRequest({
        request: new Request(disjointAuthUrl.toString()),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
        options: {
          authenticateUser: () => ({ actorId: "agent:oauth-unit" }),
        },
      });
      expect(authRes2.status).toBe(302);
      const code2 = new URL(authRes2.headers.get("location") ?? "").searchParams.get("code") ?? "";
      await storage.run("UPDATE oauth_clients SET grant_types = '[]' WHERE client_id = ?", [
        client.client_id,
      ]);
      const deniedCodeExchange = await handleOAuthEndpointRequest({
        request: new Request("https://alpha.cloud.loredesk.dev/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: code2,
            client_id: client.client_id,
            redirect_uri: redirectUri,
            code_verifier: verifier,
          }),
        }),
        env: {},
        storage,
        desk,
        tenantId: "tnt_unit",
        deskSlug: "alpha",
        urls,
      });
      expect(deniedCodeExchange.status).toBe(400);
      expect(await deniedCodeExchange.json()).toMatchObject({ error: "unauthorized_client" });
    } finally {
      await desk.close();
    }
  });
});
