import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@loredesk/client";
import { ErrorEnvelopeSchema, TOOL_NAMES } from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type PackedCli,
  packLoredeskCli,
  parseToolOutput,
  runNpx,
  startPackedServer,
  type ToolCallResult,
} from "./helpers.js";

const MCP_INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "token-e2e-probe", version: "0.1.0" },
  },
});

async function expectUnauthorized(res: Response): Promise<void> {
  expect(res.status).toBe(401);
  const parsed = ErrorEnvelopeSchema.parse(await res.json());
  expect(parsed.error.code).toBe("UNAUTHORIZED");
}

describe("loredesk token auth mode e2e (packed CLI)", () => {
  let packed: PackedCli | undefined;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    packed = await packLoredeskCli("loredesk-token-e2e-pack-");
  }, 180_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    await packed?.cleanup();
  });

  it("enforces Bearer token auth on REST and MCP HTTP endpoints when started with --require-token", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-token-e2e-work-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "token.db");

    // Seed desk with business template and issue a token for an actor via packed CLI
    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const actorOut = runNpx(
      packed.tarball,
      ["actor", "add", "agent:token-e2e", "--print-token", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const actorJson = JSON.parse(actorOut) as { id: string; token?: string };
    expect(actorJson.id).toBe("agent:token-e2e");
    expect(actorJson.token).toMatch(/^ld_/);
    const validToken = actorJson.token as string;

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
      extraArgs: ["--require-token"],
    });
    cleanups.push(() => server.stop());

    expect(server.banner).toContain("Auth:     token (Bearer token required)");

    // Health endpoint stays unauthenticated and reports opaque desk_id + auth mode (never db path)
    const healthRes = await fetch(`${server.url}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    const tokenHealth = (await healthRes.json()) as Record<string, unknown>;
    expect(tokenHealth).toMatchObject({ ok: true, auth: "token" });
    expect(tokenHealth.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);
    expect("db" in tokenHealth).toBe(false);

    // 1. REST without Authorization (including with spoofed X-Loredesk-Actor) -> 401 UNAUTHORIZED
    await expectUnauthorized(await fetch(`${server.url}/api/v1/concepts`));
    await expectUnauthorized(await fetch(`${server.url}/api/v1/tasks`));
    await expectUnauthorized(
      await fetch(`${server.url}/api/v1/orient`, {
        headers: { "x-loredesk-actor": "human:owner" },
      }),
    );

    // 2. REST with wrong or malformed Authorization header -> 401 UNAUTHORIZED
    await expectUnauthorized(
      await fetch(`${server.url}/api/v1/concepts`, {
        headers: { authorization: "Bearer ld_wrong_token_value" },
      }),
    );
    await expectUnauthorized(
      await fetch(`${server.url}/api/v1/tasks`, {
        headers: { authorization: "Bearer ld_wrong_token_value" },
      }),
    );
    await expectUnauthorized(
      await fetch(`${server.url}/api/v1/concepts`, {
        headers: { authorization: "Basic dXNlcjpwYXNz" },
      }),
    );

    // 3. REST with valid Bearer token -> 200 and expected data; Bearer wins over X-Loredesk-Actor
    const conceptsRes = await fetch(`${server.url}/api/v1/concepts`, {
      headers: { authorization: `Bearer ${validToken}` },
    });
    expect(conceptsRes.status).toBe(200);
    const conceptsBody = (await conceptsRes.json()) as { concepts: { id: string }[] };
    expect(conceptsBody.concepts.map((c) => c.id)).toContain("company/pricing-policy");

    const tasksRes = await fetch(`${server.url}/api/v1/tasks`, {
      headers: { authorization: `Bearer ${validToken}` },
    });
    expect(tasksRes.status).toBe(200);
    const tasksBody = (await tasksRes.json()) as { tasks: { id: string }[] };
    expect(tasksBody.tasks.map((t) => t.id)).toContain("tasks/t-b00003");

    const orientRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: {
        authorization: `Bearer ${validToken}`,
        "x-loredesk-actor": "human:owner",
      },
    });
    expect(orientRes.status).toBe(200);
    expect((await orientRes.json()) as { actor: string }).toMatchObject({
      actor: "agent:token-e2e",
    });

    const authedClient = createClient({ baseUrl: server.url, token: validToken });
    const clientConcepts = await authedClient.listConcepts();
    expect(clientConcepts.concepts.map((c) => c.id)).toContain("company/pricing-policy");

    // 4. MCP HTTP endpoint (/mcp) enforces the exact same Bearer token rules
    const mcpHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    await expectUnauthorized(
      await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: MCP_INITIALIZE_BODY,
      }),
    );
    await expectUnauthorized(
      await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: { ...mcpHeaders, authorization: "Bearer ld_wrong_token_value" },
        body: MCP_INITIALIZE_BODY,
      }),
    );

    const mcpTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${validToken}` },
      },
    });
    const mcpClient = new Client({ name: "token-e2e-mcp-http", version: "0.1.0" });
    await mcpClient.connect(mcpTransport);
    cleanups.push(() => mcpClient.close());

    const tools = await mcpClient.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);

    const mcpOrient = parseToolOutput(
      "orient",
      (await mcpClient.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(mcpOrient.actor).toBe("agent:token-e2e");

    const mcpConcepts = parseToolOutput(
      "concept_list",
      (await mcpClient.callTool({ name: "concept_list", arguments: {} })) as ToolCallResult,
    );
    expect(mcpConcepts.concepts.map((c) => c.id)).toContain("company/pricing-policy");

    // 5. Web UI behaviour in token mode without a token:
    // Static SPA shell (GET /) is served without requiring Authorization (HTTP 200 HTML),
    // because registerStaticUi does not enforce token auth on static assets. However, all
    // data endpoints (/api/v1/* except /api/v1/health) still reject unauthenticated requests
    // with 401 UNAUTHORIZED, so no desk content is accessible without a valid token
    // (the browser UI prompts for a Bearer token before fetching desk data).
    const uiRes = await fetch(`${server.url}/`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-type")).toContain("text/html");
    expect(await uiRes.text()).toContain('<div id="app">');
    await expectUnauthorized(await fetch(`${server.url}/api/v1/orient`));
  });

  it("activates token mode via LOREDESK_REQUIRE_TOKEN=1 environment variable", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-token-env-e2e-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "token-env.db");

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: { ...packed.npxEnv, LOREDESK_REQUIRE_TOKEN: "1" },
    });
    cleanups.push(() => server.stop());

    expect(server.banner).toContain("Auth:     token (Bearer token required)");

    const healthRes = await fetch(`${server.url}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    const envHealth = (await healthRes.json()) as Record<string, unknown>;
    expect(envHealth).toMatchObject({ ok: true, auth: "token" });
    expect(envHealth.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);
    expect("db" in envHealth).toBe(false);

    await expectUnauthorized(await fetch(`${server.url}/api/v1/concepts`));
  });

  it("serves anonymous read-only access with --public-read while requiring Bearer tokens for writes", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-public-read-e2e-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "public-read.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const actorOut = runNpx(
      packed.tarball,
      ["actor", "add", "agent:pub-writer", "--print-token", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const actorJson = JSON.parse(actorOut) as { id: string; token?: string };
    const validToken = actorJson.token as string;

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
      extraArgs: ["--public-read"],
    });
    cleanups.push(() => server.stop());

    expect(server.banner).toContain(
      "Auth:     public-read (anonymous read-only; writes require Bearer token)",
    );

    // Health shows auth: "public-read" and opaque desk_id without db for both anonymous and valid token
    const anonHealth = (await (await fetch(`${server.url}/api/v1/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(anonHealth).toMatchObject({ ok: true, auth: "public-read" });
    expect(anonHealth.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);
    expect("db" in anonHealth).toBe(false);

    const authedHealth = (await (
      await fetch(`${server.url}/api/v1/health`, {
        headers: { authorization: `Bearer ${validToken}` },
      })
    ).json()) as Record<string, unknown>;
    expect(authedHealth).toEqual({
      ok: true,
      desk_id: anonHealth.desk_id,
      auth: "public-read",
      version: anonHealth.version,
      local_vault: anonHealth.local_vault,
    });
    expect(typeof authedHealth.version).toBe("string");
    expect("db" in authedHealth).toBe(false);
    expect("counts" in authedHealth).toBe(false);

    // Anonymous read -> 200
    const anonConceptsRes = await fetch(`${server.url}/api/v1/concepts`);
    expect(anonConceptsRes.status).toBe(200);
    const anonConcepts = (await anonConceptsRes.json()) as { concepts: { id: string }[] };
    expect(anonConcepts.concepts.map((c) => c.id)).toContain("company/pricing-policy");

    // Anonymous write -> 403 PUBLIC_READ_ONLY
    const anonWriteRes = await fetch(`${server.url}/api/v1/concepts/company/anon-attempt`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "Note", body: "Should fail" }),
    });
    expect(anonWriteRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonWriteRes.json()).error.code).toBe(
      "PUBLIC_READ_ONLY",
    );

    // Token write -> 201 (both published and draft)
    const tokenWriteRes = await fetch(`${server.url}/api/v1/concepts/company/public-note`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${validToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "Note",
        title: "Published Public Note",
        body: "Visible publicly.",
        status: "published",
      }),
    });
    expect(tokenWriteRes.status).toBe(201);

    const tokenDraftRes = await fetch(`${server.url}/api/v1/concepts/internal/private-draft`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${validToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "Note",
        title: "Private Draft",
        body: "Must remain hidden from anonymous visitors.",
        status: "draft",
      }),
    });
    expect(tokenDraftRes.status).toBe(201);

    // Anonymous sees published concept, never sees draft
    expect((await fetch(`${server.url}/api/v1/concepts/company/public-note`)).status).toBe(200);
    expect((await fetch(`${server.url}/api/v1/concepts/internal/private-draft`)).status).toBe(404);
  });
});
