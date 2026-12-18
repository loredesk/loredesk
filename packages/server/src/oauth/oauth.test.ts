import { createDesk, createFakeClock, openDatabase, type Storage } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import {
  applyCorsResponseHeaders,
  CORS_ALLOW_HEADERS,
  CORS_ALLOW_METHODS,
  CORS_EXPOSE_HEADERS,
  formatBearerChallenge,
  handleCorsPreflight,
  isHttpsRequest,
  parseCorsOrigins,
} from "./cors.js";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  computePkceS256Challenge,
  hashOAuthSecret,
  normalizeOAuthResource,
  OAUTH_SCOPES,
  resolveOAuthUrls,
  validateRedirectUri,
  verifyPkceS256,
} from "./oauth.js";

const opened: Storage[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) {
    await s.close();
  }
});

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
    expect(normalizeOAuthResource("https://desk.example.com/mcp")).toBe(
      "https://desk.example.com/mcp",
    );
    expect(normalizeOAuthResource("https://DESK.example.com:443/mcp/")).toBe(
      "https://desk.example.com/mcp",
    );
    expect(normalizeOAuthResource("https://desk.example.com/")).toBe("https://desk.example.com/");
    expect(normalizeOAuthResource("http://127.0.0.1:8787/mcp///")).toBe(
      "http://127.0.0.1:8787/mcp",
    );

    for (const bad of [
      "",
      "   ",
      "not-a-url",
      "https://desk.example.com/mcp#frag",
      "https://desk.example.com/mcp#",
      "https://user:pass@desk.example.com/mcp",
      "ftp://desk.example.com/mcp",
    ]) {
      expect(normalizeOAuthResource(bad), bad).toBeNull();
    }
  });

  it("resolves canonical single-tenant OAuth URLs, including X-Forwarded-Proto upgrade when trustProxy is true", () => {
    const directReq = new Request("https://desk.example.com/mcp");
    const directUrls = resolveOAuthUrls(directReq);
    expect(directUrls).toEqual({
      issuer: "https://desk.example.com",
      resource: "https://desk.example.com/mcp",
      resourceMetadataUrl: "https://desk.example.com/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://desk.example.com/.well-known/oauth-authorization-server",
      authorizationEndpoint: "https://desk.example.com/oauth/authorize",
      tokenEndpoint: "https://desk.example.com/oauth/token",
      registrationEndpoint: "https://desk.example.com/oauth/register",
      revocationEndpoint: "https://desk.example.com/oauth/revoke",
    });

    expect(buildProtectedResourceMetadata(directUrls)).toEqual({
      resource: "https://desk.example.com/mcp",
      authorization_servers: ["https://desk.example.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: [...OAUTH_SCOPES],
    });
    expect(
      buildProtectedResourceMetadata(directUrls, {
        authorizationServers: ["https://idp.example.com"],
      }).authorization_servers,
    ).toEqual(["https://idp.example.com"]);

    expect(buildAuthorizationServerMetadata(directUrls)).toEqual({
      issuer: "https://desk.example.com",
      authorization_endpoint: "https://desk.example.com/oauth/authorize",
      token_endpoint: "https://desk.example.com/oauth/token",
      registration_endpoint: "https://desk.example.com/oauth/register",
      revocation_endpoint: "https://desk.example.com/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...OAUTH_SCOPES],
    });

    // Review polish #1: X-Forwarded-Proto: https upgrades origin scheme ONLY when trustProxy is true and publicUrl is unset
    const proxiedReq = new Request("http://desk.example.com/mcp", {
      headers: { "x-forwarded-proto": "https, http" },
    });
    expect(resolveOAuthUrls(proxiedReq)).toMatchObject({
      issuer: "http://desk.example.com",
      resource: "http://desk.example.com/mcp",
    });
    expect(resolveOAuthUrls(proxiedReq, { trustProxy: false })).toMatchObject({
      issuer: "http://desk.example.com",
      resource: "http://desk.example.com/mcp",
    });
    expect(resolveOAuthUrls(proxiedReq, { trustProxy: true })).toEqual({
      issuer: "https://desk.example.com",
      resource: "https://desk.example.com/mcp",
      resourceMetadataUrl: "https://desk.example.com/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://desk.example.com/.well-known/oauth-authorization-server",
      authorizationEndpoint: "https://desk.example.com/oauth/authorize",
      tokenEndpoint: "https://desk.example.com/oauth/token",
      registrationEndpoint: "https://desk.example.com/oauth/register",
      revocationEndpoint: "https://desk.example.com/oauth/revoke",
    });

    // Explicit publicUrl takes precedence over request URL and X-Forwarded-Proto
    expect(
      resolveOAuthUrls(proxiedReq, {
        publicUrl: "https://public.example.com/extra",
        trustProxy: true,
      }),
    ).toEqual({
      issuer: "https://public.example.com",
      resource: "https://public.example.com/mcp",
      resourceMetadataUrl: "https://public.example.com/.well-known/oauth-protected-resource",
      authorizationServerMetadataUrl:
        "https://public.example.com/.well-known/oauth-authorization-server",
      authorizationEndpoint: "https://public.example.com/oauth/authorize",
      tokenEndpoint: "https://public.example.com/oauth/token",
      registrationEndpoint: "https://public.example.com/oauth/register",
      revocationEndpoint: "https://public.example.com/oauth/revoke",
    });
  });

  it("handles HTTPS detection, CORS config parsing, preflight, and WWW-Authenticate formatting", () => {
    const httpsReq = new Request("https://desk.example.com/mcp");
    const plainReq = new Request("http://desk.example.com/mcp");
    const proxiedReq = new Request("http://desk.example.com/mcp", {
      headers: { "x-forwarded-proto": "https" },
    });

    expect(isHttpsRequest(httpsReq)).toBe(true);
    expect(isHttpsRequest(plainReq)).toBe(false);
    expect(isHttpsRequest(proxiedReq)).toBe(false);
    expect(isHttpsRequest(proxiedReq, { trustProxy: false })).toBe(false);
    expect(isHttpsRequest(proxiedReq, { trustProxy: true })).toBe(true);

    expect(parseCorsOrigins(undefined)).toEqual({ mode: "wildcard" });
    expect(parseCorsOrigins("*")).toEqual({ mode: "wildcard" });
    expect(parseCorsOrigins("none")).toEqual({ mode: "disabled" });
    expect(parseCorsOrigins([])).toEqual({ mode: "disabled" });
    expect(parseCorsOrigins("not-a-url")).toBe("invalid");
    expect(parseCorsOrigins("https://claude.ai/path")).toBe("invalid");

    const allowlist = parseCorsOrigins("https://claude.ai, https://chatgpt.com");
    expect(allowlist).not.toBe("invalid");
    if (allowlist === "invalid") return;

    const okPreflight = handleCorsPreflight(
      new Request("https://desk.example.com/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://claude.ai" },
      }),
      allowlist,
    );
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(okPreflight.headers.get("access-control-allow-methods")).toBe(CORS_ALLOW_METHODS);
    expect(okPreflight.headers.get("access-control-allow-headers")).toBe(CORS_ALLOW_HEADERS);
    expect(okPreflight.headers.get("access-control-expose-headers")).toBe(CORS_EXPOSE_HEADERS);
    expect(okPreflight.headers.get("vary")).toContain("Origin");

    const blockedPreflight = handleCorsPreflight(
      new Request("https://desk.example.com/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example" },
      }),
      allowlist,
    );
    expect(blockedPreflight.status).toBe(403);
    expect(blockedPreflight.headers.get("access-control-allow-origin")).toBeNull();

    const metaUrl = "https://desk.example.com/.well-known/oauth-protected-resource";
    const withAuthReq = new Request("https://desk.example.com/mcp", {
      headers: { authorization: "Bearer bad", origin: "https://chatgpt.com" },
    });
    expect(formatBearerChallenge(httpsReq)).toBe('Bearer realm="loredesk"');
    expect(formatBearerChallenge(withAuthReq)).toBe(
      'Bearer realm="loredesk", error="invalid_token"',
    );
    expect(formatBearerChallenge(httpsReq, metaUrl)).toBe(
      `Bearer realm="loredesk", resource_metadata="${metaUrl}"`,
    );
    expect(formatBearerChallenge(withAuthReq, metaUrl)).toBe(
      `Bearer realm="loredesk", error="invalid_token", resource_metadata="${metaUrl}"`,
    );

    const wrapped401 = applyCorsResponseHeaders(
      withAuthReq,
      new Response(JSON.stringify({ error: { code: "UNAUTHORIZED" } }), { status: 401 }),
      allowlist,
      metaUrl,
    );
    expect(wrapped401.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");
    expect(wrapped401.headers.get("www-authenticate")).toBe(
      `Bearer realm="loredesk", error="invalid_token", resource_metadata="${metaUrl}"`,
    );
  });

  it("enforces oauth_clients.grant_types before issuing or refreshing refresh tokens (review polish #2)", async () => {
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const storage = await openDatabase({ clock });
    opened.push(storage);
    const desk = createDesk({ storage, clock });
    await desk.actors.addActor("agent:client-check", { name: "Client Check" });

    const app = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      oauth: {
        authenticateUser: () => ({ actorId: "agent:client-check" }),
      },
    });

    // Register a client with grant_types: ["authorization_code"] ONLY (no "refresh_token")
    const regRes = await app.fetch(
      new Request("https://desk.example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "AuthCode Only Client",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          grant_types: ["authorization_code"],
        }),
      }),
    );
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // Authorize with offline_access requested
    const verifier = "auth-code-only-verifier-1234567890-abcdefghijk";
    const challenge = computePkceS256Challenge(verifier);
    const authUrl = new URL("https://desk.example.com/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    authUrl.searchParams.set("scope", "mcp:read offline_access");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", "https://desk.example.com/mcp");

    const authRes = await app.fetch(new Request(authUrl));
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get("location") ?? "").searchParams.get("code");
    expect(code).toBeTruthy();

    // Exchange code -> MUST NOT issue refresh_token because client grant_types lacks "refresh_token"
    const tokenRes = await app.fetch(
      new Request("https://desk.example.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code ?? "",
          client_id: clientId,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          code_verifier: verifier,
          resource: "https://desk.example.com/mcp",
        }),
      }),
    );
    expect(tokenRes.status).toBe(200);
    const tokenPayload = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      scope: string;
    };
    expect(tokenPayload.access_token).toMatch(/^ld_oat_/);
    expect(tokenPayload.refresh_token).toBeUndefined();
    expect(tokenPayload.scope).toBe("mcp:read");

    // Seed a refresh token row for that client directly and verify grant_type=refresh_token is still rejected with unauthorized_client
    const seededRefresh = "ld_ort_seeded_disallowed_refresh_token";
    await storage.run(
      `INSERT INTO oauth_tokens (
        token_hash, token_type, family_id, client_id, actor_id, scope, resource,
        expires_at, rotated_at, revoked_at, created_at
      ) VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      [
        hashOAuthSecret(seededRefresh),
        "fam-seeded",
        clientId,
        "agent:client-check",
        "mcp:read offline_access",
        "https://desk.example.com/mcp",
        "2027-01-18T12:00:00.000Z",
        clock.now(),
      ],
    );

    const refreshRes = await app.fetch(
      new Request("https://desk.example.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: seededRefresh,
          client_id: clientId,
        }),
      }),
    );
    expect(refreshRes.status).toBe(400);
    expect(await refreshRes.json()).toMatchObject({ error: "unauthorized_client" });
  });

  it("clamps approveConsent decision.scopes to the intersection with requestedScopes (review polish #3)", async () => {
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const storage = await openDatabase({ clock });
    opened.push(storage);
    const desk = createDesk({ storage, clock });
    await desk.actors.addActor("agent:consent-check", { name: "Consent Check" });

    let consentScopes: readonly string[] = ["mcp:read", "mcp:write", "offline_access"];
    const app = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      oauth: {
        authenticateUser: () => ({ actorId: "agent:consent-check" }),
        approveConsent: () => ({ approved: true, scopes: consentScopes }),
      },
    });

    const regRes = await app.fetch(
      new Request("https://desk.example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Consent Clamp Client",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        }),
      }),
    );
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // Request ONLY mcp:read while consent hook tries to widen to mcp:read + mcp:write + offline_access
    const verifier = "consent-clamp-verifier-1234567890-abcdefghijkl";
    const challenge = computePkceS256Challenge(verifier);
    const authUrl = new URL("https://desk.example.com/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    authUrl.searchParams.set("scope", "mcp:read");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const authRes = await app.fetch(new Request(authUrl));
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get("location") ?? "").searchParams.get("code");

    const tokenRes = await app.fetch(
      new Request("https://desk.example.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code ?? "",
          client_id: clientId,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          code_verifier: verifier,
        }),
      }),
    );
    expect(tokenRes.status).toBe(200);
    const tokenPayload = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      scope: string;
    };
    expect(tokenPayload.scope).toBe("mcp:read");
    expect(tokenPayload.refresh_token).toBeUndefined();

    // Disjoint consent scopes (hook returns only mcp:write when only mcp:read was requested) -> 400 invalid_scope
    consentScopes = ["mcp:write"];
    const disjointRes = await app.fetch(new Request(authUrl));
    expect(disjointRes.status).toBe(400);
    expect(await disjointRes.json()).toMatchObject({ error: "invalid_scope" });
  });

  it("enforces OAuth scopes on REST and MCP without altering CLI token or local-mode behavior", async () => {
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const storage = await openDatabase({ clock });
    opened.push(storage);
    const desk = createDesk({ storage, clock });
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
  });
});
