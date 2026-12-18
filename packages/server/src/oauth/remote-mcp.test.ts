import { createDesk, createFakeClock, openDatabase, type Storage } from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { computePkceS256Challenge, hashOAuthSecret } from "./oauth.js";

const opened: Storage[] = [];
afterEach(async () => {
  for (const storage of opened.splice(0)) {
    await storage.close();
  }
});

const BASE_ORIGIN = "https://desk.example.com";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

function createInProcessFetch(app: ReturnType<typeof createApp>): typeof fetch {
  return async (input, init) => app.fetch(new Request(input, init));
}

async function connectMcpClient(
  app: ReturnType<typeof createApp>,
  accessToken?: string,
  origin = BASE_ORIGIN,
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    fetch: createInProcessFetch(app),
    ...(accessToken !== undefined
      ? { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }
      : {}),
  });
  const client = new Client({ name: "loredesk-oauth-e2e", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

describe("Single-tenant remote MCP over HTTPS + OAuth 2.1 end-to-end", () => {
  it("completes full discovery -> DCR -> PKCE S256 -> MCP tools -> role/ACL non-escalation -> refresh rotation & reuse revocation -> revoke -> CLI coexistence", async () => {
    const clock = createFakeClock("2026-12-18T14:00:00.000Z");
    const storage = await openDatabase({ clock });
    opened.push(storage);
    const desk = createDesk({ storage, clock });

    const cliBot = await desk.actors.addActor("agent:cli-writer", {
      name: "CLI Writer",
      withToken: true,
    });
    await desk.actors.addActor("human:alice", { name: "Alice" });
    await desk.actors.addActor("agent:restricted", { name: "Restricted Agent" });

    // Seed concepts and ACL rules for non-escalation verification
    await desk.changes.write("human:alice", {
      id: "public/guide",
      type: "Guide",
      title: "Public Guide",
      body: "Visible to everyone.",
    });
    await desk.changes.write("human:alice", {
      id: "secret/payroll",
      type: "Policy",
      title: "Payroll",
      body: "Confidential payroll data.",
    });
    await desk.acl.set("agent:restricted", "secret/", "none");
    await desk.acl.set("agent:restricted", "public/", "read");

    let currentSessionActor: string | null = "human:alice";
    let consentApproved = true;

    const app = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      requireHttps: true,
      trustProxy: true,
      corsOrigins: ["https://claude.ai", "https://chatgpt.com"],
      oauth: {
        accessTokenTtlSeconds: 600,
        refreshTokenTtlSeconds: 3600,
        codeTtlSeconds: 120,
        authenticateUser: () =>
          currentSessionActor !== null ? { actorId: currentSessionActor } : null,
        approveConsent: () =>
          consentApproved
            ? { approved: true }
            : { approved: false, errorDescription: "User declined access." },
      },
    });

    // 1. Unauthenticated /mcp returns 401 with RFC 9728 resource_metadata + allowed CORS headers
    const unauthRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          origin: "https://claude.ai",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    const wwwAuth = unauthRes.headers.get("www-authenticate");
    expect(wwwAuth).toBe(
      `Bearer realm="loredesk", resource_metadata="${BASE_ORIGIN}/.well-known/oauth-protected-resource"`,
    );
    expect(unauthRes.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(unauthRes.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

    // 2. RFC 9728 Protected Resource Metadata discovery (both root and /mcp suffix)
    const prmRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/.well-known/oauth-protected-resource`),
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
      scopes_supported: string[];
    };
    expect(prm).toEqual({
      resource: `${BASE_ORIGIN}/mcp`,
      authorization_servers: [BASE_ORIGIN],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:read", "mcp:write", "offline_access"],
    });

    const prmMcpRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/.well-known/oauth-protected-resource/mcp`),
    );
    expect(prmMcpRes.status).toBe(200);
    expect(await prmMcpRes.json()).toEqual(prm);

    // 3. RFC 8414 Authorization Server Metadata discovery
    const asRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/.well-known/oauth-authorization-server`),
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      revocation_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta).toMatchObject({
      issuer: BASE_ORIGIN,
      authorization_endpoint: `${BASE_ORIGIN}/oauth/authorize`,
      token_endpoint: `${BASE_ORIGIN}/oauth/token`,
      registration_endpoint: `${BASE_ORIGIN}/oauth/register`,
      revocation_endpoint: `${BASE_ORIGIN}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
    });

    // 4. Dynamic Client Registration (RFC 7591)
    const badDcrRes = await app.fetch(
      new Request(asMeta.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Bad Client",
          redirect_uris: ["http://evil.example/cb"],
        }),
      }),
    );
    expect(badDcrRes.status).toBe(400);
    expect(await badDcrRes.json()).toMatchObject({ error: "invalid_redirect_uri" });

    const dcrRes = await app.fetch(
      new Request(asMeta.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude Desktop",
          redirect_uris: [REDIRECT_URI, "http://127.0.0.1:43210/cb"],
        }),
      }),
    );
    expect(dcrRes.status).toBe(201);
    const clientMeta = (await dcrRes.json()) as {
      client_id: string;
      redirect_uris: string[];
      token_endpoint_auth_method: string;
    };
    expect(clientMeta.client_id).toMatch(/^ld_client_/);
    expect(clientMeta.token_endpoint_auth_method).toBe("none");

    // 5. Authorize endpoint guardrails: reject PKCE plain, implicit response_type=token, wrong resource, unauthenticated, consent denied
    const verifier = "e2e-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
    const challenge = computePkceS256Challenge(verifier);

    const buildAuthUrl = (overrides: Record<string, string | undefined> = {}) => {
      const u = new URL(asMeta.authorization_endpoint);
      const base: Record<string, string | undefined> = {
        response_type: "code",
        client_id: clientMeta.client_id,
        redirect_uri: REDIRECT_URI,
        scope: "mcp:read mcp:write offline_access",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: prm.resource,
        state: "state-xyz",
        ...overrides,
      };
      for (const [k, v] of Object.entries(base)) {
        if (v !== undefined) u.searchParams.set(k, v);
      }
      return u;
    };

    expect(
      (await app.fetch(new Request(buildAuthUrl({ code_challenge_method: "plain" })))).status,
    ).toBe(400);
    expect((await app.fetch(new Request(buildAuthUrl({ response_type: "token" })))).status).toBe(
      400,
    );
    expect(
      (await app.fetch(new Request(buildAuthUrl({ resource: "https://other.example.com/mcp" }))))
        .status,
    ).toBe(400);

    currentSessionActor = null;
    expect((await app.fetch(new Request(buildAuthUrl()))).status).toBe(401);

    currentSessionActor = "human:alice";
    consentApproved = false;
    const deniedRes = await app.fetch(new Request(buildAuthUrl()));
    expect(deniedRes.status).toBe(302);
    const deniedLoc = new URL(deniedRes.headers.get("location") ?? "");
    expect(deniedLoc.searchParams.get("error")).toBe("access_denied");
    expect(deniedLoc.searchParams.get("state")).toBe("state-xyz");

    // 6. Successful authorization code issuance
    consentApproved = true;
    const authRes = await app.fetch(new Request(buildAuthUrl()));
    expect(authRes.status).toBe(302);
    const callbackUrl = new URL(authRes.headers.get("location") ?? "");
    const code = callbackUrl.searchParams.get("code") ?? "";
    expect(code).toMatch(/^ld_code_/);
    expect(callbackUrl.searchParams.get("state")).toBe("state-xyz");

    // Verify ONLY SHA-256 hash is stored in oauth_codes (never plaintext code)
    const codeRow = await storage.get<{ code_hash: string }>(
      "SELECT code_hash FROM oauth_codes WHERE code_hash = ?",
      [hashOAuthSecret(code)],
    );
    expect(codeRow?.code_hash).toBe(hashOAuthSecret(code));
    const plaintextCodeRow = await storage.get<{ code_hash: string }>(
      "SELECT code_hash FROM oauth_codes WHERE code_hash = ?",
      [code],
    );
    expect(plaintextCodeRow).toBeUndefined();

    // Wrong code_verifier is rejected without consuming code
    const wrongVerifierRes = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientMeta.client_id,
          redirect_uri: REDIRECT_URI,
          code_verifier: `${verifier}wrong`,
          resource: prm.resource,
        }),
      }),
    );
    expect(wrongVerifierRes.status).toBe(400);

    // 7. Token exchange succeeds and stores ONLY SHA-256 hashes
    const tokenRes = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientMeta.client_id,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          resource: prm.resource,
        }),
      }),
    );
    expect(tokenRes.status).toBe(200);
    const tokens1 = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
      scope: string;
    };
    expect(tokens1.token_type).toBe("Bearer");
    expect(tokens1.expires_in).toBe(600);
    expect(tokens1.access_token).toMatch(/^ld_oat_/);
    expect(tokens1.refresh_token).toMatch(/^ld_ort_/);

    // Replay of authorization code fails
    const replayCodeRes = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientMeta.client_id,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
        }),
      }),
    );
    expect(replayCodeRes.status).toBe(400);
    expect(await replayCodeRes.json()).toMatchObject({ error: "invalid_grant" });

    // Confirm plaintext access/refresh tokens never appear in DB
    const allTokenHashes = await storage.all<{ token_hash: string }>(
      "SELECT token_hash FROM oauth_tokens",
    );
    expect(allTokenHashes.map((r) => r.token_hash)).toContain(
      hashOAuthSecret(tokens1.access_token),
    );
    expect(allTokenHashes.map((r) => r.token_hash)).toContain(
      hashOAuthSecret(tokens1.refresh_token),
    );
    expect(allTokenHashes.map((r) => r.token_hash)).not.toContain(tokens1.access_token);
    expect(allTokenHashes.map((r) => r.token_hash)).not.toContain(tokens1.refresh_token);

    // 8. Drive real @modelcontextprotocol/sdk StreamableHTTPClientTransport with the OAuth Bearer token
    const mcpClient = await connectMcpClient(app, tokens1.access_token);
    try {
      const tools = await mcpClient.listTools();
      expect(tools.tools.map((t) => t.name)).toContain("write");
      expect(tools.tools.map((t) => t.name)).toContain("read");

      // Write as mapped actor human:alice
      const writeResult = await mcpClient.callTool({
        name: "write",
        arguments: {
          id: "notes/from-oauth",
          type: "Note",
          title: "OAuth Note",
          body: "Created over remote MCP with OAuth 2.1.",
        },
      });
      expect(writeResult.isError).not.toBe(true);
      const written = await desk.changes.read({ ids: ["notes/from-oauth"] });
      expect(written.concepts[0]?.author).toBe("human:alice");

      // Role non-escalation: human:alice does NOT hold sleeper role, so sleep_begin fails with NOT_SLEEPER
      const sleepResult = await mcpClient.callTool({
        name: "sleep_begin",
        arguments: {},
      });
      expect(sleepResult.isError).toBe(true);
      expect(JSON.stringify(sleepResult.content)).toContain("NOT_SLEEPER");
    } finally {
      await mcpClient.close();
    }

    // 9. ACL non-escalation: OAuth token for agent:restricted with mcp:write still respects ACL rules
    currentSessionActor = "agent:restricted";
    const aclVerifier = "acl-pkce-verifier-0123456789-abcdefghijklmnop";
    const aclAuthRes = await app.fetch(
      new Request(
        buildAuthUrl({
          code_challenge: computePkceS256Challenge(aclVerifier),
          scope: "mcp:read mcp:write",
        }),
      ),
    );
    const aclCode =
      new URL(aclAuthRes.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const aclTokenRes = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: aclCode,
          client_id: clientMeta.client_id,
          redirect_uri: REDIRECT_URI,
          code_verifier: aclVerifier,
        }),
      }),
    );
    const aclTokens = (await aclTokenRes.json()) as { access_token: string };

    const restrictedClient = await connectMcpClient(app, aclTokens.access_token);
    try {
      // Cannot read secret/payroll (hidden -> missing, never leaked)
      const secretRead = await restrictedClient.callTool({
        name: "read",
        arguments: { ids: ["secret/payroll", "public/guide"] },
      });
      expect(secretRead.isError).not.toBe(true);
      const readText = JSON.stringify(secretRead.content);
      expect(readText).toContain("Visible to everyone.");
      expect(readText).not.toContain("Confidential payroll data.");

      // Cannot write public/guide (read-only ACL -> FORBIDDEN even with mcp:write OAuth scope)
      const blockedWrite = await restrictedClient.callTool({
        name: "write",
        arguments: {
          id: "public/guide",
          type: "Guide",
          body: "Attempted escalation",
          expected_version: 1,
        },
      });
      expect(blockedWrite.isError).toBe(true);
      expect(JSON.stringify(blockedWrite.content)).toContain("FORBIDDEN");
    } finally {
      await restrictedClient.close();
    }

    // 10. Refresh token rotation and reuse detection revoking the entire family
    const rotateRes = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens1.refresh_token,
          client_id: clientMeta.client_id,
          resource: prm.resource,
        }),
      }),
    );
    expect(rotateRes.status).toBe(200);
    const tokens2 = (await rotateRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(tokens2.access_token).not.toBe(tokens1.access_token);
    expect(tokens2.refresh_token).not.toBe(tokens1.refresh_token);

    // New access token works
    const checkRotatedOk = await app.fetch(
      new Request(`${BASE_ORIGIN}/api/v1/concepts/notes/from-oauth`, {
        headers: { authorization: `Bearer ${tokens2.access_token}` },
      }),
    );
    expect(checkRotatedOk.status).toBe(200);

    // Presenting the OLD rotated refresh token triggers family-wide revocation!
    const reuseRes = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens1.refresh_token,
          client_id: clientMeta.client_id,
        }),
      }),
    );
    expect(reuseRes.status).toBe(400);
    expect(await reuseRes.json()).toMatchObject({ error: "invalid_grant" });

    // Both the newest access token AND newest refresh token in the family are now revoked
    const checkRevokedAccess = await app.fetch(
      new Request(`${BASE_ORIGIN}/api/v1/concepts/notes/from-oauth`, {
        headers: { authorization: `Bearer ${tokens2.access_token}` },
      }),
    );
    expect(checkRevokedAccess.status).toBe(401);

    const checkRevokedRefresh = await app.fetch(
      new Request(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens2.refresh_token,
          client_id: clientMeta.client_id,
        }),
      }),
    );
    expect(checkRevokedRefresh.status).toBe(400);

    // 11. RFC 7009 token revocation (revokes ACL token and returns 200 for unknown tokens too)
    const revokeRes = await app.fetch(
      new Request(asMeta.revocation_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: aclTokens.access_token,
          client_id: clientMeta.client_id,
        }),
      }),
    );
    expect(revokeRes.status).toBe(200);

    const afterRevokeRes = await app.fetch(
      new Request(`${BASE_ORIGIN}/api/v1/concepts/public/guide`, {
        headers: { authorization: `Bearer ${aclTokens.access_token}` },
      }),
    );
    expect(afterRevokeRes.status).toBe(401);

    const revokeUnknownRes = await app.fetch(
      new Request(asMeta.revocation_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "ld_oat_nonexistent" }),
      }),
    );
    expect(revokeUnknownRes.status).toBe(200);

    // 12. CLI Bearer token coexistence works on both REST and MCP
    const cliClient = await connectMcpClient(app, cliBot.token);
    try {
      const cliRead = await cliClient.callTool({
        name: "read",
        arguments: { ids: ["notes/from-oauth"] },
      });
      expect(cliRead.isError).not.toBe(true);
      expect(JSON.stringify(cliRead.content)).toContain("Created over remote MCP with OAuth 2.1.");
    } finally {
      await cliClient.close();
    }
  });

  it("enforces requireHttps, trustProxy X-Forwarded-Proto, CORS allowlist/preflight, and preserves login-free local mode", async () => {
    const clock = createFakeClock("2026-12-18T15:00:00.000Z");
    const storage = await openDatabase({ clock });
    opened.push(storage);
    const desk = createDesk({ storage, clock });

    // 1. requireHttps + trustProxy: true + CORS allowlist
    const proxiedApp = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      requireHttps: true,
      trustProxy: true,
      corsOrigins: ["https://claude.ai"],
      oauth: {},
    });

    // Plain HTTP rejected with 426 Upgrade Required
    const plainRes = await proxiedApp.fetch(new Request("http://desk.example.com/api/v1/health"));
    expect(plainRes.status).toBe(426);
    expect(plainRes.headers.get("upgrade")).toBe("TLS/1.2");
    expect(await plainRes.json()).toMatchObject({ error: { code: "HTTPS_REQUIRED" } });

    // X-Forwarded-Proto: https allowed when trustProxy: true, AND upgrades .well-known issuer to https://
    const proxiedDiscovery = await proxiedApp.fetch(
      new Request("http://desk.example.com/.well-known/oauth-protected-resource", {
        headers: { "x-forwarded-proto": "https", origin: "https://claude.ai" },
      }),
    );
    expect(proxiedDiscovery.status).toBe(200);
    expect(proxiedDiscovery.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(await proxiedDiscovery.json()).toMatchObject({
      resource: "https://desk.example.com/mcp",
      authorization_servers: ["https://desk.example.com"],
    });

    // CORS preflight: allowed origin -> 204, disallowed origin -> 403 without reflection
    const preflightOk = await proxiedApp.fetch(
      new Request("https://desk.example.com/mcp", {
        method: "OPTIONS",
        headers: {
          origin: "https://claude.ai",
          "access-control-request-method": "POST",
          "access-control-request-headers": "Authorization, Content-Type, Mcp-Session-Id",
        },
      }),
    );
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(preflightOk.headers.get("access-control-allow-headers")).toContain("Mcp-Session-Id");
    expect(preflightOk.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

    const preflightDenied = await proxiedApp.fetch(
      new Request("https://desk.example.com/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(preflightDenied.status).toBe(403);
    expect(preflightDenied.headers.get("access-control-allow-origin")).toBeNull();

    // 2. trustProxy: false ignores X-Forwarded-Proto
    const strictApp = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      requireHttps: true,
      trustProxy: false,
    });
    const spoofedProto = await strictApp.fetch(
      new Request("http://desk.example.com/api/v1/health", {
        headers: { "x-forwarded-proto": "https" },
      }),
    );
    expect(spoofedProto.status).toBe(426);

    // 3. Default local mode createApp({ desk }) stays 100% login-free with no OAuth routes or CORS headers
    const localApp = createApp({ desk, uiDir: false });
    const localHealth = await localApp.fetch(
      new Request("http://127.0.0.1:4321/api/v1/health", {
        headers: { host: "127.0.0.1:4321" },
      }),
    );
    expect(localHealth.status).toBe(200);
    expect(localHealth.headers.get("access-control-allow-origin")).toBeNull();
    expect(await localHealth.json()).toMatchObject({ ok: true, auth: "local" });

    const localWrite = await localApp.fetch(
      new Request("http://127.0.0.1:4321/api/v1/concepts/local/free", {
        method: "PUT",
        headers: { host: "127.0.0.1:4321", "content-type": "application/json" },
        body: JSON.stringify({ type: "Note", title: "Local", body: "Zero auth needed." }),
      }),
    );
    expect(localWrite.status).toBe(201);

    const localWellKnown = await localApp.fetch(
      new Request("http://127.0.0.1:4321/.well-known/oauth-protected-resource", {
        headers: { host: "127.0.0.1:4321" },
      }),
    );
    expect(localWellKnown.status).toBe(404);
  });
});
