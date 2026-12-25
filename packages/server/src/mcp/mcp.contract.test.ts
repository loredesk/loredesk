import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  generateMcpTools,
  generateSleeperMcpTools,
  openDatabase,
  openDesk,
  SleepApplyOutputSchema,
  SleepBeginOutputSchema,
  SleepEndOutputSchema,
  TOOL_CONTRACTS,
  type ToolName,
  type ToolOutput,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER, LOCAL_BROWSER_SESSION_COOKIE } from "../actor.js";
import { discoveryFilePath } from "../discovery.js";
import { startNodeServer } from "../node-server.js";
import { resolveMcpUiBaseUrl } from "./http.js";
import { createMcpServer, MCP_SERVER_INSTRUCTIONS } from "./server.js";
import { createMcpProxyServer, startStdioMcp } from "./stdio.js";

interface ToolCallResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

function parseToolJson(result: ToolCallResult): unknown {
  const first = result.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string") {
    throw new Error(`Expected text content, got: ${JSON.stringify(result)}`);
  }
  return JSON.parse(first.text) as unknown;
}

async function callOk<T extends ToolName>(
  client: Client,
  name: T,
  args: Record<string, unknown> = {},
): Promise<ToolOutput<T>> {
  const raw = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  expect(raw.isError, `Expected ${name} to succeed, got ${JSON.stringify(raw)}`).not.toBe(true);
  return TOOL_CONTRACTS[name].output.parse(parseToolJson(raw)) as ToolOutput<T>;
}

async function callErr(client: Client, name: string, args: Record<string, unknown> = {}) {
  const raw = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  expect(raw.isError, `Expected ${name} to fail, got ${JSON.stringify(raw)}`).toBe(true);
  return ErrorEnvelopeSchema.parse(parseToolJson(raw));
}

async function connectInMemory(
  desk: ReturnType<typeof createDesk>,
  actor: string,
  options: { authenticated?: boolean; scopes?: readonly string[]; uiBaseUrl?: string } = {},
): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    desk,
    actor,
    ...(options.authenticated !== undefined ? { authenticated: options.authenticated } : {}),
    ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
    ...(options.uiBaseUrl !== undefined ? { uiBaseUrl: options.uiBaseUrl } : {}),
  });
  const client = new Client({ name: "contract-test", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function extractTarGzEntries(archive: Uint8Array): Map<string, string> {
  const tar = gunzipSync(archive);
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = Buffer.from(header.subarray(0, 100)).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = Buffer.from(header.subarray(345, 500)).toString("utf8").replace(/\0.*$/, "");
    const fullPath = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const rawSize = Buffer.from(header.subarray(124, 136))
      .toString("utf8")
      .replace(/\0.*$/, "")
      .trim();
    const size = Number.parseInt(rawSize, 8);
    offset += 512;
    files.set(fullPath, Buffer.from(tar.subarray(offset, offset + size)).toString("utf8"));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

describe("MCP contract tests", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("exposes all 21 tools matching the contract snapshot and validates every tool output", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const sales = await connectInMemory(desk, "agent:sales");
    cleanups.push(() => sales.close());
    const patryk = await connectInMemory(desk, "human:patryk");
    cleanups.push(() => patryk.close());

    // Tool discovery matches generated contracts 1:1
    const listed = await sales.client.listTools();
    expect(listed.tools).toEqual(generateMcpTools());

    // 1. write
    const w1 = await callOk(sales.client, "write", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      description: "Discount caps and standard rates",
      tags: ["sales", "pricing"],
      body: "Standard discounts up to 10%. See [missing](../company/missing.md).",
      log: "initial pricing policy",
    });
    expect(w1).toEqual({
      id: "company/pricing",
      version: 1,
      status: "published",
      broken_links: ["company/missing"],
    });

    const w2 = await callOk(sales.client, "write", {
      id: "company/pricing",
      type: "Policy",
      body: "Standard discounts up to 10%. Anything above needs approval.",
      expected_version: 1,
      log: "remove broken link",
    });
    expect(w2.version).toBe(2);
    expect(w2.broken_links).toEqual([]);

    // 2. read (current + as_of + missing)
    const r1 = await callOk(sales.client, "read", {
      ids: ["company/pricing", "company/does-not-exist"],
      with_backlinks: true,
    });
    expect(r1.concepts).toHaveLength(1);
    expect(r1.concepts[0]?.version).toBe(2);
    expect(r1.missing).toEqual(["company/does-not-exist"]);

    const rPast = await callOk(sales.client, "read", {
      ids: ["company/pricing"],
      as_of: "c-1",
    });
    expect(rPast.concepts[0]?.version).toBe(1);

    // 3. search
    const s1 = await callOk(sales.client, "search", {
      query: "discount",
      type: "Policy",
      tags: ["pricing"],
      under: "company",
      limit: 5,
    });
    expect(s1.hits.map((h) => h.id)).toEqual(["company/pricing"]);

    // 4. project_create
    const p1 = await callOk(sales.client, "project_create", {
      slug: "acme-q1",
      title: "ACME Q1 Deal",
      goal: "Close the ACME contract.",
      owner: "human:patryk",
      kinds: ["epic", "story", "task"],
      tags: ["acme"],
    });
    expect(p1).toEqual({ id: "projects/acme-q1", version: 1 });

    // 5. task_create (hierarchy + dependency + link to context)
    const epic = await callOk(sales.client, "task_create", {
      title: "Prepare ACME proposal",
      body: "Coordinate proposal work.",
      project: "projects/acme-q1",
      kind: "epic",
    });
    expect(epic.state).toBe("open");
    expect(epic.ready).toBe(true);

    const t1 = await callOk(sales.client, "task_create", {
      title: "Draft ACME quote",
      body: "Follow [pricing](../company/pricing.md).",
      project: "projects/acme-q1",
      kind: "task",
      parent: epic.id,
      assignee: "agent:sales",
      priority: 1,
      refs: [{ type: "doc", name: "quote-v1" }],
    });
    expect(t1.ready).toBe(true);

    // 6. scratch (agent scope + task scope)
    const scSet = await callOk(sales.client, "scratch", {
      op: "set",
      key: "draft_step",
      value: { discount: 12 },
      task: t1.id,
    });
    expect(scSet.key).toBe("draft_step");
    expect(scSet.usage.keys).toBe(1);

    const scGet = await callOk(sales.client, "scratch", {
      op: "get",
      key: "draft_step",
      task: t1.id,
    });
    expect(scGet.value).toEqual({ discount: 12 });

    const scList = await callOk(sales.client, "scratch", {
      op: "list",
      task: t1.id,
    });
    expect(scList.keys?.map((k) => k.key)).toEqual(["draft_step"]);

    // 7. task_claim (returns task, linked context, and task-scoped scratch)
    const claimed = await callOk(sales.client, "task_claim", {
      project: "projects/acme-q1",
      kind: "task",
      lease_seconds: 900,
    });
    expect(claimed.task.id).toBe(t1.id);
    expect(claimed.context.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(claimed.scratch).toEqual({ draft_step: { discount: 12 } });

    // Create blocking subtask for human:patryk
    const approval = await callOk(sales.client, "task_create", {
      title: "Approve 12% discount",
      body: "Need sign-off for ACME.",
      assignee: "human:patryk",
      blocks: t1.id,
      priority: 0,
    });
    expect(approval.blocked_parent).toBe(t1.id);

    // 8. orient (for human:patryk)
    const patrykOrient = await callOk(patryk.client, "orient", {});
    expect(patrykOrient.actor).toBe("human:patryk");
    expect(patrykOrient.my_open_tasks.map((t) => t.id)).toContain(approval.id);
    expect(patrykOrient.sections.some((s) => s.path === "company")).toBe(true);

    // 9. task_update (human answers blocking task -> unblocks agent's task)
    const salesOrientBefore = await callOk(sales.client, "orient", {});
    await callOk(patryk.client, "task_claim", { id: approval.id });
    const updated = await callOk(patryk.client, "task_update", {
      id: approval.id,
      state: "done",
      result: "Approved at 12%.",
      comment: "Looks good",
    });
    expect(updated).toEqual({
      id: approval.id,
      state: "done",
      unblocked_parent: t1.id,
    });

    // 10. inbox (agent sees task.unblocked)
    const inbox = await callOk(sales.client, "inbox", {
      since: salesOrientBefore.inbox_cursor,
    });
    expect(inbox.events.some((e) => e.kind === "task.unblocked" && e.concept_id === t1.id)).toBe(
      true,
    );

    // Delete scratch entry
    const scDel = await callOk(sales.client, "scratch", {
      op: "delete",
      key: "draft_step",
      task: t1.id,
    });
    expect(scDel.usage.keys).toBe(0);
  });

  it("returns every documented v0.1 error code through a real MCP client", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      agentWrites: "draft",
      scratch: { maxKeys: 1, maxBytes: 64 },
    });
    cleanups.push(() => desk.close());

    const agentA = await connectInMemory(desk, "agent:alpha");
    cleanups.push(() => agentA.close());
    const agentB = await connectInMemory(desk, "agent:beta");
    cleanups.push(() => agentB.close());
    const human = await connectInMemory(desk, "human:patryk");
    cleanups.push(() => human.close());

    // RESERVED_ID
    const reserved = await callErr(human.client, "write", {
      id: "company/index",
      type: "Concept",
      body: "nope",
    });
    expect(reserved.error.code).toBe("RESERVED_ID");

    // INVALID_ID
    const invalidId = await callErr(human.client, "write", {
      id: "Invalid/ID!",
      type: "Concept",
      body: "nope",
    });
    expect(invalidId.error.code).toBe("INVALID_ID");

    // FORBIDDEN (agent publishing in draft-only mode)
    const forbidden = await callErr(agentA.client, "write", {
      id: "company/secret",
      type: "Concept",
      body: "try publish",
      status: "published",
    });
    expect(forbidden.error.code).toBe("FORBIDDEN");

    // VERSION_CONFLICT (includes current_version)
    await callOk(human.client, "write", {
      id: "company/doc",
      type: "Concept",
      body: "v1",
    });
    const conflict = await callErr(human.client, "write", {
      id: "company/doc",
      type: "Concept",
      body: "v2",
      expected_version: 99,
    });
    expect(conflict.error.code).toBe("VERSION_CONFLICT");
    expect(conflict.error.details?.current_version).toBe(1);

    // NOTHING_TO_CLAIM
    const nothing = await callErr(agentA.client, "task_claim", {});
    expect(nothing.error.code).toBe("NOTHING_TO_CLAIM");

    // NOT_FOUND
    const notFound = await callErr(agentA.client, "task_update", {
      id: "tasks/t-aaaaaa",
      comment: "hi",
    });
    expect(notFound.error.code).toBe("NOT_FOUND");

    // INVALID_KIND
    await callOk(human.client, "project_create", {
      slug: "dev",
      title: "Dev",
      goal: "Build",
      kinds: ["epic", "task"],
    });
    const badKind = await callErr(human.client, "task_create", {
      title: "Wrong kind",
      body: "x",
      project: "projects/dev",
      kind: "story",
    });
    expect(badKind.error.code).toBe("INVALID_KIND");

    // NOT_ASSIGNED_TO_YOU + LEASE_HELD + INVALID_TRANSITION
    const tA = await callOk(human.client, "task_create", {
      title: "Task A",
      body: "For alpha",
      assignee: "agent:alpha",
    });
    const notAssigned = await callErr(agentB.client, "task_claim", { id: tA.id });
    expect(notAssigned.error.code).toBe("NOT_ASSIGNED_TO_YOU");

    const tOpen = await callOk(human.client, "task_create", {
      title: "Open task",
      body: "Anyone",
    });
    await callOk(agentA.client, "task_claim", { id: tOpen.id });
    const leaseHeld = await callErr(agentB.client, "task_claim", { id: tOpen.id });
    expect(leaseHeld.error.code).toBe("LEASE_HELD");

    const badTransition = await callErr(agentA.client, "task_update", {
      id: tOpen.id,
      state: "done",
    });
    expect(badTransition.error.code).toBe("INVALID_TRANSITION");

    // NOT_READY + CYCLE_DETECTED
    const tDep = await callOk(human.client, "task_create", {
      title: "Dependent task",
      body: "Waits on Open task",
      depends_on: [tOpen.id],
    });
    const notReady = await callErr(agentA.client, "task_claim", { id: tDep.id });
    expect(notReady.error.code).toBe("NOT_READY");

    const cycle = await callErr(agentA.client, "task_update", {
      id: tOpen.id,
      depends_on_add: [tDep.id],
    });
    expect(cycle.error.code).toBe("CYCLE_DETECTED");

    // SCRATCH_QUOTA
    await callOk(agentA.client, "scratch", { op: "set", key: "k1", value: "v1" });
    const quota = await callErr(agentA.client, "scratch", { op: "set", key: "k2", value: "v2" });
    expect(quota.error.code).toBe("SCRATCH_QUOTA");

    // INVALID_INPUT (zod schema error)
    const invalidInput = await callErr(agentA.client, "search", {
      query: "x",
      limit: 500,
    });
    expect(invalidInput.error.code).toBe("INVALID_INPUT");
  });

  it("serves Streamable HTTP at /mcp with X-Loredesk-Actor and Bearer token auth", async () => {
    const running = await startNodeServer({ dbPath: ":memory:", port: 0, writeDiscovery: false });
    cleanups.push(() => running.close());

    // Connect with X-Loredesk-Actor header
    const transport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { [ACTOR_HEADER]: "agent:http-bot" } },
    });
    const client = new Client({ name: "http-test", version: "0.1.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());

    const orient = await callOk(client, "orient", {});
    expect(orient.actor).toBe("agent:http-bot");

    const written = await callOk(client, "write", {
      id: "notes/http",
      type: "Note",
      body: "Written via Streamable HTTP",
    });
    expect(written.version).toBe(1);

    // Connect with Bearer token
    const registered = await running.desk.actors.addActor("agent:token-bot", { withToken: true });
    const tokenTransport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${registered.token}` } },
    });
    const tokenClient = new Client({ name: "token-test", version: "0.1.0" });
    await tokenClient.connect(tokenTransport);
    cleanups.push(() => tokenClient.close());

    const tokenOrient = await callOk(tokenClient, "orient", {});
    expect(tokenOrient.actor).toBe("agent:token-bot");

    // Invalid actor header returns 400 INVALID_ID
    const badActorRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACTOR_HEADER]: "invalid-actor",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badActorRes.status).toBe(400);
    expect((await badActorRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "INVALID_ID" },
    });

    // Invalid Bearer token returns 401 UNAUTHORIZED
    const badTokenRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ld_nope",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badTokenRes.status).toBe(401);
    expect((await badTokenRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "UNAUTHORIZED" },
    });

    // Bearer token beats x-loredesk-actor even in local mode
    const spoofTransport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${registered.token}`,
          [ACTOR_HEADER]: "human:spoof",
        },
      },
    });
    const spoofClient = new Client({ name: "spoof-test", version: "0.1.0" });
    await spoofClient.connect(spoofTransport);
    cleanups.push(() => spoofClient.close());
    expect((await callOk(spoofClient, "orient", {})).actor).toBe("agent:token-bot");
  });

  it("enforces token mode on /mcp for --require-token and non-loopback binds and requires tokens in stdio proxy", async () => {
    // 1. Loopback server with requireToken: true
    const tokenServer = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      writeDiscovery: false,
    });
    cleanups.push(() => tokenServer.close());
    expect(tokenServer.authMode).toBe("token");

    // 2. Non-loopback bind automatically enters token mode
    const netServer = await startNodeServer({
      dbPath: ":memory:",
      host: "0.0.0.0",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => netServer.close());
    expect(netServer.authMode).toBe("token");

    const netBaseUrl = `http://127.0.0.1:${netServer.port}`;
    const netHealth = await fetch(`${netBaseUrl}/api/v1/health`);
    expect(netHealth.status).toBe(200);
    expect(await netHealth.json()).toMatchObject({ ok: true, auth: "token" });

    // Both servers reject missing token and header-only identity on /mcp with 401 UNAUTHORIZED
    for (const baseUrl of [tokenServer.url, netBaseUrl]) {
      const noAuth = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(noAuth.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await noAuth.json()).error.code).toBe("UNAUTHORIZED");

      const headerOnly = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [ACTOR_HEADER]: "agent:spoof",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(headerOnly.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await headerOnly.json()).error.code).toBe("UNAUTHORIZED");
    }

    // Valid Bearer token maps to token's actor even when x-loredesk-actor names someone else
    const issued = await tokenServer.desk.actors.issueToken("agent:remote");
    const token = issued.token ?? "";

    const httpTransport = new StreamableHTTPClientTransport(new URL(`${tokenServer.url}/mcp`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${token}`,
          [ACTOR_HEADER]: "human:spoof",
        },
      },
    });
    const httpClient = new Client({ name: "remote-http", version: "0.1.0" });
    await httpClient.connect(httpTransport);
    cleanups.push(() => httpClient.close());
    expect((await callOk(httpClient, "orient", {})).actor).toBe("agent:remote");

    // Stdio proxy without token fails clearly with an actionable message
    const [, sFailTransport] = InMemoryTransport.createLinkedPair();
    await expect(
      startStdioMcp({
        url: tokenServer.url,
        actor: "agent:remote",
        transport: sFailTransport,
      }),
    ).rejects.toThrow(/requires an actor token.*loredesk connect agent:remote --url/i);

    // Stdio proxy with invalid token fails clearly without leaking the token
    const [, sBadTransport] = InMemoryTransport.createLinkedPair();
    const badToken = "ld_secret_wrong_token_12345";
    let badErr: Error | undefined;
    try {
      await startStdioMcp({
        url: tokenServer.url,
        token: badToken,
        transport: sBadTransport,
      });
    } catch (error) {
      badErr = error as Error;
    }
    expect(badErr).toBeInstanceOf(Error);
    expect(badErr?.message).toMatch(/401|Unauthorized/i);
    expect(badErr?.message).not.toContain(badToken);

    // Stdio proxy with valid token works (even without --as!)
    const [cOkTransport, sOkTransport] = InMemoryTransport.createLinkedPair();
    const handle = await startStdioMcp({
      url: tokenServer.url,
      token,
      transport: sOkTransport,
    });
    cleanups.push(() => handle.close());
    expect(handle.mode).toBe("proxy");

    const proxyClient = new Client({ name: "proxy-token-client", version: "0.1.0" });
    await proxyClient.connect(cOkTransport);
    cleanups.push(() => proxyClient.close());
    const orient = await callOk(proxyClient, "orient", {});
    expect(orient.actor).toBe("agent:remote");
  });

  it("single-writer stdio proxies to an existing server and only starts embedded when none exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-stdio-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // 1. No server running -> first stdio starts embedded server
    const [c1Transport, s1Transport] = InMemoryTransport.createLinkedPair();
    const h1 = await startStdioMcp({
      actor: "agent:first",
      dbPath,
      transport: s1Transport,
    });
    cleanups.push(() => h1.close());
    expect(h1.mode).toBe("embedded");

    const c1 = new Client({ name: "stdio-1", version: "0.1.0" });
    await c1.connect(c1Transport);
    cleanups.push(() => c1.close());

    await callOk(c1, "write", {
      id: "shared/fact",
      type: "Note",
      body: "From embedded first agent",
    });

    // 2. Second stdio against the same dbPath discovers the embedded server and proxies over HTTP
    const [c2Transport, s2Transport] = InMemoryTransport.createLinkedPair();
    const h2 = await startStdioMcp({
      actor: "agent:second",
      dbPath,
      transport: s2Transport,
    });
    cleanups.push(() => h2.close());
    expect(h2.mode).toBe("proxy");
    expect(h2.serverUrl).toBe(h1.serverUrl);

    const c2 = new Client({ name: "stdio-2", version: "0.1.0" });
    await c2.connect(c2Transport);
    cleanups.push(() => c2.close());

    const orient2 = await callOk(c2, "orient", {});
    expect(orient2.actor).toBe("agent:second");

    const read2 = await callOk(c2, "read", { ids: ["shared/fact"] });
    expect(read2.concepts[0]?.body).toBe("From embedded first agent");

    // Writes from proxied second agent are immediately visible to the first agent
    await callOk(c2, "write", {
      id: "shared/from-proxy",
      type: "Note",
      body: "Written through HTTP proxy",
    });
    const read1 = await callOk(c1, "read", { ids: ["shared/from-proxy"] });
    expect(read1.concepts[0]?.author).toBe("agent:second");
  });

  it("blocks cross-origin, cross-site, and proxy-header POST requests on /mcp in local mode", async () => {
    const running = await startNodeServer({ dbPath: ":memory:", port: 0, writeDiscovery: false });
    cleanups.push(() => running.close());

    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    // Foreign Origin -> 403 FORBIDDEN
    const foreignOrigin = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: payload,
    });
    expect(foreignOrigin.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await foreignOrigin.json()).error.code).toBe("FORBIDDEN");
    expect(foreignOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // Origin: null -> 403 FORBIDDEN
    const nullOrigin = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "null",
      },
      body: payload,
    });
    expect(nullOrigin.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await nullOrigin.json()).error.code).toBe("FORBIDDEN");

    // Sec-Fetch-Site: cross-site -> 403 FORBIDDEN
    const crossSite = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: payload,
    });
    expect(crossSite.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await crossSite.json()).error.code).toBe("FORBIDDEN");

    // X-Forwarded-For -> 403 FORBIDDEN mentioning --require-token
    const proxied = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: payload,
    });
    expect(proxied.status).toBe(403);
    const proxiedErr = ErrorEnvelopeSchema.parse(await proxied.json());
    expect(proxiedErr.error.code).toBe("FORBIDDEN");
    expect(proxiedErr.error.message).toContain("--require-token");
  });

  it("enforces requireToken and resolves --token in embedded and proxy stdio modes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-stdio-token-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // Pre-create an actor with a token in the DB
    const setupDesk = await openDesk({ path: dbPath });
    let goodToken: string;
    try {
      const issued = await setupDesk.actors.issueToken("agent:token-owner");
      goodToken = issued.token ?? "";
      expect(goodToken).toMatch(/^ld_/);
    } finally {
      await setupDesk.close();
    }

    // 1. Embedded stdio with requireToken and no token fails (no fallback to --as)
    const [, s1] = InMemoryTransport.createLinkedPair();
    await expect(
      startStdioMcp({
        dbPath,
        actor: "agent:token-owner",
        requireToken: true,
        transport: s1,
      }),
    ).rejects.toThrow(/requires an actor token/i);

    // 2. Embedded stdio with bad token fails cleanly, does not leak token, and closes embedded server
    const [, s2] = InMemoryTransport.createLinkedPair();
    const badToken = "ld_bad_embedded_secret_999";
    let badErr: Error | undefined;
    try {
      await startStdioMcp({
        dbPath,
        token: badToken,
        requireToken: true,
        transport: s2,
      });
    } catch (error) {
      badErr = error as Error;
    }
    expect(badErr).toBeInstanceOf(Error);
    expect(badErr?.message).toMatch(/401|Unauthorized/i);
    expect(badErr?.message).not.toContain(badToken);

    // Discovery file must have been cleaned up when embedded server closed on failure
    const sidecar = discoveryFilePath(dbPath);
    if (sidecar) {
      const { existsSync } = await import("node:fs");
      expect(existsSync(sidecar)).toBe(false);
    }

    // 3. Embedded stdio with good token and mismatching --as fails and closes embedded server
    const [, s3] = InMemoryTransport.createLinkedPair();
    await expect(
      startStdioMcp({
        dbPath,
        actor: "agent:someone-else",
        token: goodToken,
        requireToken: true,
        transport: s3,
      }),
    ).rejects.toThrow(/does not match|mismatch/i);

    // 4. Embedded stdio with good token and requireToken succeeds as token's actor and exposes token auth in health
    const [c4, s4] = InMemoryTransport.createLinkedPair();
    const handle = await startStdioMcp({
      dbPath,
      token: goodToken,
      requireToken: true,
      transport: s4,
    });
    cleanups.push(() => handle.close());
    expect(handle.mode).toBe("embedded");

    const client = new Client({ name: "embedded-token-client", version: "0.1.0" });
    await client.connect(c4);
    cleanups.push(() => client.close());
    const orient = await callOk(client, "orient", {});
    expect(orient.actor).toBe("agent:token-owner");

    // Embedded HTTP server reports auth: "token" in /api/v1/health and rejects unauthenticated requests
    const healthRes = await fetch(`${handle.serverUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, auth: "token" });

    const unauthRes = await fetch(`${handle.serverUrl}/api/v1/orient`);
    expect(unauthRes.status).toBe(401);

    await client.close();
    await handle.close();

    // 4b. Embedded stdio with good token (without requireToken) + matching --as succeeds as token's actor
    const [c4b, s4b] = InMemoryTransport.createLinkedPair();
    const handle4b = await startStdioMcp({
      dbPath,
      actor: "agent:token-owner",
      token: goodToken,
      transport: s4b,
    });
    cleanups.push(() => handle4b.close());
    expect(handle4b.mode).toBe("embedded");
    const client4b = new Client({ name: "embedded-token-local-client", version: "0.1.0" });
    await client4b.connect(c4b);
    cleanups.push(() => client4b.close());
    expect((await callOk(client4b, "orient", {})).actor).toBe("agent:token-owner");
    await client4b.close();
    await handle4b.close();

    // 5. Proxy mode with requireToken against a local-mode server without token also fails
    const localServer = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => localServer.close());
    const [, s5] = InMemoryTransport.createLinkedPair();
    await expect(
      startStdioMcp({
        url: localServer.url,
        actor: "agent:local",
        requireToken: true,
        transport: s5,
      }),
    ).rejects.toThrow(/requires an actor token/i);
  });

  it("supports all decision/history/listing MCP tools with exact REST parity and no token leaks", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const running = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => running.close());

    // Issue a token for an actor to verify `actors` never leaks token or token_hash
    const issued = await running.desk.actors.issueToken("human:patryk");
    const secretToken = issued.token ?? "";
    expect(secretToken).toMatch(/^ld_/);
    const tokenRow = await running.desk.storage.get<{ token_hash: string | null }>(
      "SELECT token_hash FROM actors WHERE id = ?",
      ["human:patryk"],
    );
    const tokenHash = tokenRow?.token_hash ?? "";
    expect(tokenHash.length).toBeGreaterThan(10);

    const patryk = await connectInMemory(running.desk, "human:patryk");
    cleanups.push(() => patryk.close());
    const sales = await connectInMemory(running.desk, "agent:sales");
    cleanups.push(() => sales.close());

    // Seed concepts, draft, archived, project, hierarchy of tasks, blocking task, comments
    await callOk(sales.client, "write", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing v1",
      body: "Cap 10%.",
      log: "initial pricing",
    });
    clock.advance(60_000);
    await callOk(sales.client, "write", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing v2",
      body: "Cap 12% with approval.",
      expected_version: 1,
      log: "raise cap",
    });
    await callOk(sales.client, "write", {
      id: "company/draft-proposal",
      type: "Proposal",
      title: "Draft Proposal",
      status: "draft",
      body: "Needs review.",
    });
    await callOk(patryk.client, "write", {
      id: "company/old-policy",
      type: "Policy",
      title: "Old Policy",
      status: "archived",
      body: "Retired.",
    });

    await callOk(patryk.client, "project_create", {
      slug: "q1",
      title: "Q1 Plan",
      goal: "Ship Q1",
      owner: "human:patryk",
      kinds: ["epic", "task"],
    });
    const epic = await callOk(patryk.client, "task_create", {
      title: "Q1 Epic",
      body: "Parent epic",
      project: "projects/q1",
      kind: "epic",
    });
    const child = await callOk(sales.client, "task_create", {
      title: "Child work",
      body: "Do work",
      project: "projects/q1",
      kind: "task",
      parent: epic.id,
      assignee: "agent:sales",
    });
    const blocker = await callOk(sales.client, "task_create", {
      title: "Approve quote",
      body: "Approve?",
      project: "projects/q1",
      kind: "task",
      assignee: "human:patryk",
      blocks: child.id,
    });
    await callOk(sales.client, "task_update", {
      id: blocker.id,
      comment: "Customer asked for quick turnaround",
    });

    const restGet = async (path: string) => {
      const res = await fetch(`${running.url}${path}`, {
        headers: { [ACTOR_HEADER]: "human:patryk" },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as unknown;
    };

    // 1. concept_list (filters: status=draft, under, type, include_archived, limit) + REST parity
    const draftsMcp = await callOk(patryk.client, "concept_list", {
      under: "company",
      status: "draft",
    });
    expect(draftsMcp.concepts.map((c) => c.id)).toEqual(["company/draft-proposal"]);
    expect(draftsMcp).toEqual(await restGet("/api/v1/concepts?under=company&status=draft"));

    const archivedIncluded = await callOk(patryk.client, "concept_list", {
      under: "company",
      include_archived: true,
    });
    expect(archivedIncluded.concepts.map((c) => c.id)).toContain("company/old-policy");

    // 2. project_list + REST parity
    const projectsMcp = await callOk(patryk.client, "project_list", {});
    expect(projectsMcp.projects.map((p) => p.id)).toEqual(["projects/q1"]);
    expect(projectsMcp).toEqual(await restGet("/api/v1/projects"));

    // 3. task_list filters (project, assignee, state, kind, parent, blocks, limit) + REST parity
    const tasksByAssignee = await callOk(patryk.client, "task_list", {
      project: "projects/q1",
      assignee: "human:patryk",
      state: "open",
      kind: "task",
      blocks: child.id,
      limit: 10,
    });
    expect(tasksByAssignee.tasks.map((t) => t.id)).toEqual([blocker.id]);
    expect(tasksByAssignee).toEqual(
      await restGet(
        `/api/v1/tasks?project=projects/q1&assignee=human:patryk&state=open&kind=task&blocks=${encodeURIComponent(child.id)}&limit=10`,
      ),
    );

    const tasksByParent = await callOk(patryk.client, "task_list", { parent: epic.id });
    expect(tasksByParent.tasks.map((t) => t.id)).toEqual([child.id]);

    // 4. events (read task comments before deciding) + REST parity
    const eventsMcp = await callOk(patryk.client, "events", {
      concept_id: blocker.id,
      kind: "task.commented",
      limit: 10,
    });
    expect(eventsMcp.events).toHaveLength(1);
    expect(eventsMcp.events[0]?.payload).toMatchObject({
      comment: "Customer asked for quick turnaround",
    });
    expect(eventsMcp).toEqual(
      await restGet(
        `/api/v1/events?concept_id=${encodeURIComponent(blocker.id)}&kind=task.commented&limit=10`,
      ),
    );

    // 5. history + REST parity
    const historyMcp = await callOk(patryk.client, "history", { id: "company/pricing" });
    expect(historyMcp.revisions.map((r) => r.version)).toEqual([2, 1]);
    expect(historyMcp).toEqual(await restGet("/api/v1/concepts/company/pricing?view=history"));

    // 6. diff + REST parity
    const diffMcp = await callOk(patryk.client, "diff", {
      id: "company/pricing",
      from: 1,
      to: 2,
    });
    expect(diffMcp.patch).toContain("Cap 12%");
    expect(diffMcp).toEqual(
      await restGet("/api/v1/concepts/company/pricing?view=diff&from=1&to=2"),
    );

    // 7. changes (filters + cursor pagination) + REST parity
    const changesPage1 = await callOk(patryk.client, "changes", {
      actor: "agent:sales",
      kind: "write",
      limit: 2,
    });
    expect(changesPage1.changes).toHaveLength(2);
    expect(changesPage1.next_cursor).toBeDefined();
    expect(changesPage1).toEqual(
      await restGet("/api/v1/changes?actor=agent:sales&kind=write&limit=2"),
    );
    const changesPage2 = await callOk(patryk.client, "changes", {
      actor: "agent:sales",
      kind: "write",
      before: changesPage1.next_cursor,
      limit: 2,
    });
    expect(changesPage2.changes).toHaveLength(1);
    expect(changesPage2).toEqual(
      await restGet(
        `/api/v1/changes?actor=agent:sales&kind=write&before=${encodeURIComponent(changesPage1.next_cursor ?? "")}&limit=2`,
      ),
    );

    // 8. tag + as_of lookup
    const tagged = await callOk(patryk.client, "tag", { name: "before-revert" });
    expect(tagged.name).toBe("before-revert");
    expect(tagged.change).toMatch(/^c-\d+$/);

    // 9. revert (by id@version and by c-<n>, with log)
    const rev1 = await callOk(patryk.client, "revert", {
      target: "company/pricing@1",
      log: "restore v1",
    });
    expect(rev1.reverted).toEqual([{ id: "company/pricing", version: 3, deleted: false }]);
    const readAfterRevert = await callOk(patryk.client, "read", { ids: ["company/pricing"] });
    expect(readAfterRevert.concepts[0]?.body).toBe("Cap 10%.");
    const readAtTag = await callOk(patryk.client, "read", {
      ids: ["company/pricing"],
      as_of: "before-revert",
    });
    expect(readAtTag.concepts[0]?.body).toBe("Cap 12% with approval.");

    // Revert the revert by change id
    const rev2 = await callOk(patryk.client, "revert", { target: rev1.change ?? "" });
    expect(rev2.reverted).toEqual([{ id: "company/pricing", version: 4, deleted: false }]);

    // 10. actors: matches REST and NEVER leaks token or token_hash
    const rawActorsResult = (await patryk.client.callTool({
      name: "actors",
      arguments: {},
    })) as ToolCallResult;
    const rawActorsText = rawActorsResult.content?.[0]?.text ?? "";
    expect(rawActorsText).not.toContain(secretToken);
    expect(rawActorsText).not.toContain(tokenHash);
    expect(rawActorsText).not.toContain("token_hash");

    const actorsMcp = await callOk(patryk.client, "actors", {});
    expect(actorsMcp).toEqual(await restGet("/api/v1/actors"));
    const patrykEntry = actorsMcp.actors.find((a) => a.id === "human:patryk");
    expect(patrykEntry).toMatchObject({ id: "human:patryk", kind: "human", has_token: true });
    expect(Object.keys(patrykEntry ?? {}).sort()).toEqual([
      "created_at",
      "has_token",
      "id",
      "kind",
      "name",
    ]);
  });

  it("enforces draft-only mode across write and revert over MCP (humans can still publish/revert)", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, agentWrites: "draft" });
    cleanups.push(() => desk.close());

    const agent = await connectInMemory(desk, "agent:writer");
    cleanups.push(() => agent.close());
    const human = await connectInMemory(desk, "human:patryk");
    cleanups.push(() => human.close());

    // Agent writes a draft; trying to publish via write fails with FORBIDDEN
    const draft = await callOk(agent.client, "write", {
      id: "company/policy",
      type: "Policy",
      body: "Draft v1",
    });
    expect(draft.status).toBe("draft");

    const writePubErr = await callErr(agent.client, "write", {
      id: "company/policy",
      type: "Policy",
      body: "Draft v1",
      status: "published",
      expected_version: 1,
    });
    expect(writePubErr.error.code).toBe("FORBIDDEN");

    // Human finds draft via concept_list and publishes via write
    const pendingDrafts = await callOk(human.client, "concept_list", { status: "draft" });
    expect(pendingDrafts.concepts.map((c) => c.id)).toEqual(["company/policy"]);

    const published = await callOk(human.client, "write", {
      id: "company/policy",
      type: "Policy",
      body: "Published v2",
      status: "published",
      expected_version: 1,
    });
    expect(published.status).toBe("published");

    // Human archives it in c-3
    await callOk(human.client, "write", {
      id: "company/policy",
      type: "Policy",
      body: "Published v2",
      status: "archived",
      expected_version: 2,
    });

    // Agent cannot bypass draft-only mode via revert (neither id@version nor change id)
    const revVerErr = await callErr(agent.client, "revert", { target: "company/policy@2" });
    expect(revVerErr.error.code).toBe("FORBIDDEN");

    const revChangeErr = await callErr(agent.client, "revert", { target: "c-3" });
    expect(revChangeErr.error.code).toBe("FORBIDDEN");

    // Agent CAN still revert draft-only edits that remain in draft status
    await callOk(agent.client, "write", {
      id: "company/scratch-doc",
      type: "Note",
      body: "draft 1",
    });
    await callOk(agent.client, "write", {
      id: "company/scratch-doc",
      type: "Note",
      body: "draft 2",
      expected_version: 1,
    });
    const draftRev = await callOk(agent.client, "revert", { target: "company/scratch-doc@1" });
    expect(draftRev.reverted).toEqual([{ id: "company/scratch-doc", version: 3, deleted: false }]);

    // Human can revert the published concept back to v2
    const humanRev = await callOk(human.client, "revert", { target: "company/policy@2" });
    expect(humanRev.reverted).toEqual([{ id: "company/policy", version: 4, deleted: false }]);
    const restored = await callOk(human.client, "read", { ids: ["company/policy"] });
    expect(restored.concepts[0]?.status).toBe("published");
  });

  it("attributes revert and tag to the Bearer token actor in token mode over HTTP and stdio proxy", async () => {
    const running = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      writeDiscovery: false,
    });
    cleanups.push(() => running.close());

    const humanIssued = await running.desk.actors.issueToken("human:patryk");
    const humanToken = humanIssued.token ?? "";

    // Seed two versions directly
    await running.desk.changes.write("agent:sales", {
      id: "company/doc",
      type: "Note",
      body: "v1",
    });
    await running.desk.changes.write("agent:sales", {
      id: "company/doc",
      type: "Note",
      body: "v2",
      expected_version: 1,
    });

    // 1. Streamable HTTP /mcp with Bearer token (and spoofed X-Loredesk-Actor)
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${humanToken}`,
          [ACTOR_HEADER]: "agent:spoof",
        },
      },
    });
    const httpClient = new Client({ name: "token-decision-http", version: "0.1.0" });
    await httpClient.connect(httpTransport);
    cleanups.push(() => httpClient.close());

    const tagged = await callOk(httpClient, "tag", { name: "approved-v2" });
    expect(tagged).toEqual({ name: "approved-v2", change: "c-2" });
    const tagRow = await running.desk.storage.get<{ created_by: string | null }>(
      "SELECT created_by FROM tags WHERE name = ?",
      ["approved-v2"],
    );
    expect(tagRow?.created_by).toBe("human:patryk");

    // 2. Stdio proxy with Bearer token exposes all 21 tools and attributes revert to token actor
    const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
    const proxyHandle = await startStdioMcp({
      url: running.url,
      token: humanToken,
      transport: sTransport,
    });
    cleanups.push(() => proxyHandle.close());

    const proxyClient = new Client({ name: "token-decision-proxy", version: "0.1.0" });
    await proxyClient.connect(cTransport);
    cleanups.push(() => proxyClient.close());

    const proxyTools = await proxyClient.listTools();
    expect(proxyTools.tools).toEqual(generateMcpTools());

    const rev = await callOk(proxyClient, "revert", {
      target: "company/doc@1",
      log: "revert via token proxy",
    });
    expect(rev.change).toBe("c-3");

    const changes = await callOk(proxyClient, "changes", { kind: "revert", limit: 5 });
    expect(changes.changes[0]).toMatchObject({
      id: "c-3",
      actor: "human:patryk",
      kind: "revert",
      message: "revert via token proxy",
    });
  });

  it("exports the exact same OKF tar.gz bundle as GET /api/v1/export across default, include_drafts, and as_of", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const running = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => running.close());

    const patryk = await connectInMemory(running.desk, "human:patryk");
    cleanups.push(() => patryk.close());

    // c-1: published pricing v1
    await callOk(patryk.client, "write", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard cap 10%.",
      log: "v1 pricing",
    });
    const tsAfterC1 = clock.now();
    await callOk(patryk.client, "tag", { name: "release-1" });

    // c-2: update pricing to v2
    clock.advance(60_000);
    await callOk(patryk.client, "write", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard cap 12% with approval.",
      expected_version: 1,
      log: "v2 pricing",
    });

    // c-3: draft concept (excluded by default)
    clock.advance(60_000);
    await callOk(patryk.client, "write", {
      id: "company/secret-draft",
      type: "Proposal",
      title: "Secret Draft",
      status: "draft",
      body: "Not ready for publishing.",
    });

    const fetchRestExport = async (query = ""): Promise<Buffer> => {
      const res = await fetch(`${running.url}/api/v1/export${query}`, {
        headers: { [ACTOR_HEADER]: "human:patryk" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/gzip");
      return Buffer.from(await res.arrayBuffer());
    };

    // 1. Default export (excludes drafts) matches REST byte-for-byte
    const mcpDefault = await callOk(patryk.client, "export", {});
    expect(mcpDefault.filename).toBe("loredesk-export.tar.gz");
    expect(mcpDefault.content_type).toBe("application/gzip");
    expect(mcpDefault.encoding).toBe("base64");
    const mcpDefaultBytes = Buffer.from(mcpDefault.data, "base64");
    const restDefaultBytes = await fetchRestExport();
    expect(mcpDefaultBytes.equals(restDefaultBytes)).toBe(true);

    const defaultFiles = extractTarGzEntries(mcpDefaultBytes);
    expect(defaultFiles.has("index.md")).toBe(true);
    expect(defaultFiles.has("log.md")).toBe(true);
    expect(defaultFiles.get("company/pricing.md")).toContain("Standard cap 12% with approval.");
    expect(defaultFiles.has("company/secret-draft.md")).toBe(false);

    // 2. include_drafts: false explicitly excludes drafts and matches REST byte-for-byte
    const mcpNoDrafts = await callOk(patryk.client, "export", { include_drafts: false });
    const restNoDraftsBytes = await fetchRestExport("?include_drafts=false");
    expect(Buffer.from(mcpNoDrafts.data, "base64").equals(restNoDraftsBytes)).toBe(true);
    expect(
      extractTarGzEntries(Buffer.from(mcpNoDrafts.data, "base64")).has("company/secret-draft.md"),
    ).toBe(false);

    // 3. include_drafts: true includes drafts and matches REST byte-for-byte
    const mcpWithDrafts = await callOk(patryk.client, "export", { include_drafts: true });
    const restWithDraftsBytes = await fetchRestExport("?include_drafts=true");
    const mcpWithDraftsBytes = Buffer.from(mcpWithDrafts.data, "base64");
    expect(mcpWithDraftsBytes.equals(restWithDraftsBytes)).toBe(true);
    const withDraftsFiles = extractTarGzEntries(mcpWithDraftsBytes);
    expect(withDraftsFiles.get("company/secret-draft.md")).toContain("Not ready for publishing.");

    // 4. as_of by change id, tag name, and ISO date all match REST byte-for-byte
    for (const asOf of ["c-1", "release-1", tsAfterC1]) {
      const mcpAsOf = await callOk(patryk.client, "export", { as_of: asOf });
      const restAsOfBytes = await fetchRestExport(`?as_of=${encodeURIComponent(asOf)}`);
      const mcpAsOfBytes = Buffer.from(mcpAsOf.data, "base64");
      expect(mcpAsOfBytes.equals(restAsOfBytes)).toBe(true);
      const asOfFiles = extractTarGzEntries(mcpAsOfBytes);
      expect(asOfFiles.get("company/pricing.md")).toContain("Standard cap 10%.");
      expect(asOfFiles.has("company/secret-draft.md")).toBe(false);
    }

    // 5. Unknown as_of tag returns NOT_FOUND error envelope
    const unknownAsOf = await callErr(patryk.client, "export", { as_of: "no-such-tag" });
    expect(unknownAsOf.error.code).toBe("NOT_FOUND");
  });

  it("requires a valid Bearer token for MCP export in token mode (401 without token)", async () => {
    const clock = createFakeClock("2026-12-16T11:00:00.000Z");
    const running = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      clock,
      requireToken: true,
      writeDiscovery: false,
    });
    cleanups.push(() => running.close());

    await running.desk.changes.write("human:patryk", {
      id: "company/secret",
      type: "Policy",
      body: "Confidential pricing.",
    });

    const issued = await running.desk.actors.issueToken("agent:remote");
    const token = issued.token ?? "";

    // 1. Direct HTTP POST /mcp tools/call export without token -> 401 UNAUTHORIZED, no bundle leaked
    const callExportBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "export", arguments: {} },
    });

    const noAuthRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: callExportBody,
    });
    expect(noAuthRes.status).toBe(401);
    const noAuthJson = await noAuthRes.json();
    expect(ErrorEnvelopeSchema.parse(noAuthJson).error.code).toBe("UNAUTHORIZED");
    expect(JSON.stringify(noAuthJson)).not.toContain("loredesk-export.tar.gz");

    // 2. Spoofed X-Loredesk-Actor without Bearer token -> 401 UNAUTHORIZED
    const spoofRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        [ACTOR_HEADER]: "human:patryk",
      },
      body: callExportBody,
    });
    expect(spoofRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await spoofRes.json()).error.code).toBe("UNAUTHORIZED");

    // 3. Valid Bearer token over Streamable HTTP /mcp succeeds and matches authenticated REST export
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${token}` },
      },
    });
    const httpClient = new Client({ name: "token-export-http", version: "0.1.0" });
    await httpClient.connect(httpTransport);
    cleanups.push(() => httpClient.close());

    const mcpExport = await callOk(httpClient, "export", {});
    const restRes = await fetch(`${running.url}/api/v1/export`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(restRes.status).toBe(200);
    const restBytes = Buffer.from(await restRes.arrayBuffer());
    expect(Buffer.from(mcpExport.data, "base64").equals(restBytes)).toBe(true);
  });

  it("gates sleep_begin behind the sleeper role in MCP tools/list and tools/call (in-memory, HTTP, and stdio proxy)", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const running = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => running.close());

    await running.desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard 10% cap.",
    });
    await running.desk.actors.grantRole("agent:night", "sleeper");

    const standardTools = generateMcpTools();
    const sleeperTools = generateSleeperMcpTools();

    // 1. In-memory: non-sleeper sees 21 tools and gets NOT_SLEEPER when calling sleep_begin
    const regular = await connectInMemory(running.desk, "agent:regular");
    cleanups.push(() => regular.close());
    expect((await regular.client.listTools()).tools).toEqual(standardTools);
    const notSleeperErr = await callErr(regular.client, "sleep_begin", {});
    expect(notSleeperErr.error.code).toBe("NOT_SLEEPER");

    // 2. In-memory: sleeper sees 21 + sleeper tools and can call sleep_begin
    const night = await connectInMemory(running.desk, "agent:night");
    cleanups.push(() => night.close());
    expect((await night.client.listTools()).tools).toEqual([...standardTools, ...sleeperTools]);

    const rawBegin = (await night.client.callTool({
      name: "sleep_begin",
      arguments: { lease_seconds: 600, max_candidates: 10 },
    })) as ToolCallResult;
    expect(rawBegin.isError).not.toBe(true);
    const begun = SleepBeginOutputSchema.parse(parseToolJson(rawBegin));
    expect(begun.sleep_id).toBe(1);
    expect(begun.since_change).toBe("c-0");
    expect(begun.reads_scratch).toBe(false);
    expect(begun.packet.changed.map((c) => c.id)).toEqual(["company/pricing"]);

    // Second call while running -> SLEEP_RUNNING
    const runningErr = await callErr(night.client, "sleep_begin", {});
    expect(runningErr.error.code).toBe("SLEEP_RUNNING");

    // 3. Streamable HTTP /mcp & stdio proxy forward sleeper tool visibility accurately
    const [proxySleeperClientTx, proxySleeperServerTx] = InMemoryTransport.createLinkedPair();
    const proxySleeperHandle = await startStdioMcp({
      url: running.url,
      actor: "agent:night",
      transport: proxySleeperServerTx,
    });
    cleanups.push(() => proxySleeperHandle.close());
    const proxySleeperClient = new Client({ name: "proxy-sleeper", version: "0.1.0" });
    await proxySleeperClient.connect(proxySleeperClientTx);
    cleanups.push(() => proxySleeperClient.close());
    expect((await proxySleeperClient.listTools()).tools.map((t) => t.name)).toContain(
      "sleep_begin",
    );

    const [proxyRegularClientTx, proxyRegularServerTx] = InMemoryTransport.createLinkedPair();
    const proxyRegularHandle = await startStdioMcp({
      url: running.url,
      actor: "agent:regular",
      transport: proxyRegularServerTx,
    });
    cleanups.push(() => proxyRegularHandle.close());
    const proxyRegularClient = new Client({ name: "proxy-regular", version: "0.1.0" });
    await proxyRegularClient.connect(proxyRegularClientTx);
    cleanups.push(() => proxyRegularClient.close());
    expect((await proxyRegularClient.listTools()).tools.map((t) => t.name)).not.toContain(
      "sleep_begin",
    );
    const proxyDenied = await callErr(proxyRegularClient, "sleep_begin", {});
    expect(proxyDenied.error.code).toBe("NOT_SLEEPER");
    const proxyApplyDenied = await callErr(proxyRegularClient, "sleep_apply", {
      sleep_id: 1,
      ops: [],
    });
    expect(proxyApplyDenied.error.code).toBe("NOT_SLEEPER");
    const proxyEndDenied = await callErr(proxyRegularClient, "sleep_end", {
      sleep_id: 1,
      commit: false,
      summary: "nope",
    });
    expect(proxyEndDenied.error.code).toBe("NOT_SLEEPER");

    // 4. Sleeper completes full sleep_apply + sleep_end lifecycle over MCP
    const rawApply = (await night.client.callTool({
      name: "sleep_apply",
      arguments: {
        sleep_id: begun.sleep_id,
        ops: [
          {
            op: "rewrite",
            id: "company/pricing",
            expected_version: 1,
            body: "Standard 10% cap, updated by sleeper.",
            why: "clarify",
          },
          { op: "salience", id: "company/pricing", value: 0.85, why: "key policy" },
        ],
      },
    })) as ToolCallResult;
    expect(rawApply.isError).not.toBe(true);
    const applied = SleepApplyOutputSchema.parse(parseToolJson(rawApply));
    expect(applied).toEqual({ staged: 2, rejected: [], ops_left: 198 });

    const rawEnd = (await night.client.callTool({
      name: "sleep_end",
      arguments: {
        sleep_id: begun.sleep_id,
        commit: true,
        summary: "MCP sleep commit",
      },
    })) as ToolCallResult;
    expect(rawEnd.isError).not.toBe(true);
    const ended = SleepEndOutputSchema.parse(parseToolJson(rawEnd));
    expect(ended).toMatchObject({
      state: "committed",
      report_id: "sleep/2026-12-16",
      applied: 2,
      conflicts: [],
    });

    // 5. Never via MCP: no role management tools exist for regular or sleeper actors
    const regularNames = (await regular.client.listTools()).tools.map((t) => t.name);
    const sleeperNames = (await night.client.listTools()).tools.map((t) => t.name);
    expect(regularNames.some((n) => n.includes("role"))).toBe(false);
    expect(sleeperNames.some((n) => n.includes("role"))).toBe(false);
    expect(sleeperNames).toContain("sleep_apply");
    expect(sleeperNames).toContain("sleep_end");

    for (const fakeTool of ["role_grant", "actor_role_grant", "grant_role", "actor_roles"]) {
      const regErr = await callErr(regular.client, fakeTool, {
        actor: "agent:regular",
        role: "sleeper",
      });
      expect(regErr.error.code).toBe("NOT_FOUND");
      const nightErr = await callErr(night.client, fakeTool, {
        actor: "agent:regular",
        role: "sleeper",
      });
      expect(nightErr.error.code).toBe("NOT_FOUND");
    }
    expect(await running.desk.actors.hasRole("agent:regular", "sleeper")).toBe(false);
  });

  it("supports scratchpad promotion over MCP (default off -> SCRATCH_NOT_ENABLED; embedded stdio with readsScratch=true -> scratch_candidates + promote)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-mcp-scratch-promote-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // Seed sleeper role and agent scratch on disk
    const setupDesk = await openDesk({ path: dbPath });
    await setupDesk.actors.grantRole("agent:night", "sleeper");
    await setupDesk.scratch.scratch("agent:worker", {
      op: "set",
      key: "deploy-checklist",
      value: "Always run smoke tests after migration.",
    });
    await setupDesk.scratch.scratch("human:patryk", {
      op: "set",
      key: "human-private",
      value: "Never expose to sleeper.",
    });
    await setupDesk.close();

    // 1. Default embedded stdio (readsScratch off): NOTHING_TO_DO when only scratch exists
    const [clientOffTransport, serverOffTransport] = InMemoryTransport.createLinkedPair();
    const offHandle = await startStdioMcp({
      actor: "agent:night",
      dbPath,
      transport: serverOffTransport,
    });
    cleanups.push(() => offHandle.close());
    const offClient = new Client({ name: "sleeper-off", version: "0.1.0" });
    await offClient.connect(clientOffTransport);
    cleanups.push(() => offClient.close());

    const offBeginErr = await callErr(offClient, "sleep_begin", {});
    expect(offBeginErr.error.code).toBe("NOTHING_TO_DO");

    await offClient.close();
    await offHandle.close();

    // 2. Embedded stdio with sleep: { readsScratch: true }
    const [clientOnTransport, serverOnTransport] = InMemoryTransport.createLinkedPair();
    const onHandle = await startStdioMcp({
      actor: "agent:night",
      dbPath,
      sleep: { readsScratch: true },
      transport: serverOnTransport,
    });
    cleanups.push(() => onHandle.close());
    const onClient = new Client({ name: "sleeper-on", version: "0.1.0" });
    await onClient.connect(clientOnTransport);
    cleanups.push(() => onClient.close());

    const rawBegun = (await onClient.callTool({
      name: "sleep_begin",
      arguments: {},
    })) as ToolCallResult;
    expect(rawBegun.isError).not.toBe(true);
    const begun = SleepBeginOutputSchema.parse(parseToolJson(rawBegun));
    expect(begun.reads_scratch).toBe(true);
    expect(begun.packet.scratch_candidates).toHaveLength(1);
    const cand = begun.packet.scratch_candidates?.[0];
    if (!cand) throw new Error("Expected scratch candidate");
    expect(cand.actor).toBe("agent:worker");
    expect(cand.key).toBe("deploy-checklist");

    const rawApplied = (await onClient.callTool({
      name: "sleep_apply",
      arguments: {
        sleep_id: begun.sleep_id,
        ops: [
          {
            op: "promote",
            scratch_ref: cand.ref,
            id: "ops/deploy-checklist",
            title: "Deploy Checklist",
            why: "Shared ops note from agent scratch",
          },
        ],
      },
    })) as ToolCallResult;
    expect(rawApplied.isError).not.toBe(true);
    const applied = SleepApplyOutputSchema.parse(parseToolJson(rawApplied));
    expect(applied).toEqual({ staged: 1, rejected: [], ops_left: 199 });

    const rawEnded = (await onClient.callTool({
      name: "sleep_end",
      arguments: {
        sleep_id: begun.sleep_id,
        commit: true,
        summary: "Promoted deploy checklist draft.",
      },
    })) as ToolCallResult;
    expect(rawEnded.isError).not.toBe(true);
    const ended = SleepEndOutputSchema.parse(parseToolJson(rawEnded));
    expect(ended).toMatchObject({ state: "committed", applied: 1, conflicts: [] });

    const readOut = await callOk(onClient, "read", { ids: ["ops/deploy-checklist"] });
    expect(readOut.concepts[0]).toMatchObject({
      id: "ops/deploy-checklist",
      status: "draft",
      body: "Always run smoke tests after migration.",
    });
  });

  it("supports updating and clearing remind_at and recur via MCP task_update", async () => {
    const clock = createFakeClock("2026-12-17T08:00:00.000Z");
    const desk = await openDesk({ path: ":memory:", clock });
    cleanups.push(() => desk.close());

    const conn = await connectInMemory(desk, "human:patryk");
    cleanups.push(() => conn.close());

    const created = await callOk(conn.client, "task_create", {
      title: "MCP recurring reminder",
      body: "Check status",
      due: "2026-12-17",
      remind_at: "2026-12-17T09:00:00Z",
      recur: "FREQ=DAILY",
    });

    // Update remind_at (with explicit offset) and recur via MCP
    const updated = await callOk(conn.client, "task_update", {
      id: created.id,
      remind_at: "2026-12-17T10:30:00+01:00",
      recur: "FREQ=WEEKLY",
    });
    expect(updated).toEqual({ id: created.id, state: "open" });

    const read1 = await callOk(conn.client, "read", { ids: [created.id] });
    expect(read1.concepts[0]?.task?.remind_at).toBe("2026-12-17T10:30:00+01:00");
    expect(read1.concepts[0]?.task?.recur).toBe("FREQ=WEEKLY");

    // Invalid remind_at / recur map to INVALID_INPUT
    const badRemind = await callErr(conn.client, "task_update", {
      id: created.id,
      remind_at: "sometime tomorrow",
    });
    expect(badRemind.error.code).toBe("INVALID_INPUT");

    const badRecur = await callErr(conn.client, "task_update", {
      id: created.id,
      recur: "FREQ=HOURLY",
    });
    expect(badRecur.error.code).toBe("INVALID_INPUT");

    // Reject due on MCP task_update with INVALID_INPUT (both string and null)
    for (const badDueArgs of [
      { id: created.id, due: "2026-12-25" },
      { id: created.id, due: null },
      { id: created.id, due: "2026-12-25", comment: "should not apply" },
    ]) {
      const badDue = await callErr(conn.client, "task_update", badDueArgs);
      expect(badDue.error.code).toBe("INVALID_INPUT");
    }
    const readAfterDueReject = await callOk(conn.client, "read", { ids: [created.id] });
    expect(readAfterDueReject.concepts[0]?.task?.due).toBe("2026-12-17");

    // Clear both via null
    await callOk(conn.client, "task_update", {
      id: created.id,
      remind_at: null,
      recur: null,
    });
    const read2 = await callOk(conn.client, "read", { ids: [created.id] });
    expect(read2.concepts[0]?.task?.remind_at).toBeUndefined();
    expect(read2.concepts[0]?.task?.recur).toBeUndefined();
  });

  it("exposes visible ACL rules on the MCP actors tool per D7 (agent sees own, human sees all)", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const desk = await openDesk({ path: ":memory:", clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { withToken: true });
    await desk.actors.addActor("agent:shopper", { withToken: true });
    await desk.actors.addActor("agent:reader", { withToken: true });
    await desk.acl.set("agent:shopper", "", "none");
    await desk.acl.set("agent:shopper", "home/shopping/", "write");
    await desk.acl.set("agent:reader", "finance/", "read");

    const shopperConn = await connectInMemory(desk, "agent:shopper");
    cleanups.push(() => shopperConn.close());
    const ownerConn = await connectInMemory(desk, "human:owner");
    cleanups.push(() => ownerConn.close());

    const shopperActors = await callOk(shopperConn.client, "actors", {});
    expect(shopperActors.acl).toEqual([
      { actor: "agent:shopper", prefix: "", access: "none" },
      { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
    ]);

    const ownerActors = await callOk(ownerConn.client, "actors", {});
    expect(ownerActors.acl).toEqual([
      { actor: "agent:reader", prefix: "finance/", access: "read" },
      { actor: "agent:shopper", prefix: "", access: "none" },
      { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
    ]);
  });

  it("returns waiting_on with blockers in MCP orient for blocked tasks (Issue #10)", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const sales = await connectInMemory(desk, "agent:sales");
    cleanups.push(() => sales.close());
    const patryk = await connectInMemory(desk, "human:patryk");
    cleanups.push(() => patryk.close());

    const quote = await callOk(sales.client, "task_create", {
      title: "Draft quote",
      body: "Draft ACME quote.",
      assignee: "agent:sales",
      priority: 1,
    });
    await callOk(sales.client, "task_claim", { id: quote.id });
    const ask = await callOk(sales.client, "task_create", {
      title: "Approve discount?",
      body: "Please approve 12%.",
      assignee: "human:patryk",
      blocks: quote.id,
    });

    const orientBlocked = await callOk(sales.client, "orient", {});
    expect(orientBlocked.my_open_tasks).toEqual([]);
    expect(orientBlocked.waiting_on).toEqual([
      {
        id: quote.id,
        title: "Draft quote",
        state: "blocked",
        kind: "task",
        priority: 1,
        ready: true,
        blockers: [
          {
            id: ask.id,
            title: "Approve discount?",
            state: "open",
            assignee: "human:patryk",
          },
        ],
      },
    ]);

    await callOk(patryk.client, "task_claim", { id: ask.id });
    const orientClaimed = await callOk(sales.client, "orient", {});
    expect(orientClaimed.waiting_on[0]?.blockers).toEqual([
      {
        id: ask.id,
        title: "Approve discount?",
        state: "claimed",
        assignee: "human:patryk",
        claimed_by: "human:patryk",
      },
    ]);

    await callOk(patryk.client, "task_update", {
      id: ask.id,
      state: "done",
      result: "Approved.",
    });
    const orientUnblocked = await callOk(sales.client, "orient", {});
    expect(orientUnblocked.waiting_on).toEqual([]);
    expect(orientUnblocked.my_open_tasks.map((t) => t.id)).toEqual([quote.id]);
  });

  it("returns MCP_SERVER_INSTRUCTIONS on initialize over Streamable HTTP /mcp (Issue #9)", async () => {
    const running = await startNodeServer({ dbPath: ":memory:", port: 0, writeDiscovery: false });
    cleanups.push(() => running.close());

    const transport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { [ACTOR_HEADER]: "agent:http-instructions" } },
    });
    const client = new Client({ name: "http-instructions-test", version: "0.1.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());

    expect(client.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);

    const listed = await client.listTools();
    const registeredNames = new Set(listed.tools.map((t) => t.name));
    for (const match of MCP_SERVER_INSTRUCTIONS.matchAll(/`([a-z0-9_]+)`/g)) {
      expect(registeredNames.has(match[1] ?? "")).toBe(true);
    }
  });

  it("returns MCP_SERVER_INSTRUCTIONS on initialize over the stdio proxy (Issue #9)", async () => {
    const running = await startNodeServer({ dbPath: ":memory:", port: 0, writeDiscovery: false });
    cleanups.push(() => running.close());

    // Direct createMcpProxyServer over InMemoryTransport against a live server
    const [directClientTransport, directServerTransport] = InMemoryTransport.createLinkedPair();
    const proxy = await createMcpProxyServer({
      serverUrl: running.url,
      actor: "agent:proxy-direct",
    });
    cleanups.push(() => proxy.close());
    await proxy.server.connect(directServerTransport);

    const directClient = new Client({ name: "proxy-direct-test", version: "0.1.0" });
    await directClient.connect(directClientTransport);
    cleanups.push(() => directClient.close());
    expect(directClient.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);

    // startStdioMcp in proxy mode over InMemoryTransport against the same live server
    const [stdioClientTransport, stdioServerTransport] = InMemoryTransport.createLinkedPair();
    const handle = await startStdioMcp({
      url: running.url,
      actor: "agent:proxy-stdio",
      transport: stdioServerTransport,
    });
    cleanups.push(() => handle.close());
    expect(handle.mode).toBe("proxy");

    const stdioClient = new Client({ name: "proxy-stdio-test", version: "0.1.0" });
    await stdioClient.connect(stdioClientTransport);
    cleanups.push(() => stdioClient.close());
    expect(stdioClient.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);
  });

  it("returns getting_started in MCP orient on empty/partial desks and omits it on mature desks (Issue #153)", async () => {
    const clock = createFakeClock("2026-12-19T12:15:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const human = await connectInMemory(desk, "human:local");
    cleanups.push(() => human.close());

    // 1. Empty desk
    const empty = await callOk(human.client, "orient", {});
    expect(empty.getting_started).toEqual({
      connected_agents: 0,
      connected_agent_ids: [],
      imported_docs: 0,
      total_concepts: 0,
      open_blockers: 0,
      steps: { connect_agent: false, import_docs: false },
      next_step: {
        id: "connect_agent",
        label: "Connect local AI agents",
        command: "npx loredesk connect",
        hint: "Auto-detects Claude Code, Cursor, Codex, and Gemini CLI.",
      },
    });

    // 2. Partial desk (agent registered, 0 docs)
    await desk.actors.addActor("agent:cursor", { name: "Cursor" });
    const partial = await callOk(human.client, "orient", {});
    expect(partial.getting_started?.connected_agents).toBe(1);
    expect(partial.getting_started?.connected_agent_ids).toEqual(["agent:cursor"]);
    expect(partial.getting_started?.steps).toEqual({ connect_agent: true, import_docs: false });
    expect(partial.getting_started?.next_step.id).toBe("import_docs");

    // 3. Mature desk (agent + concept) -> getting_started omitted completely
    await callOk(human.client, "write", {
      id: "guides/start",
      type: "Guide",
      title: "Start",
      body: "Hello desk.",
    });
    const rawMature = (await human.client.callTool({
      name: "orient",
      arguments: {},
    })) as ToolCallResult;
    const parsedMature = parseToolJson(rawMature) as Record<string, unknown>;
    expect("getting_started" in parsedMature).toBe(false);
    const validatedMature = TOOL_CONTRACTS.orient.output.parse(parsedMature);
    expect(validatedMature.getting_started).toBeUndefined();
  });

  it("exposes stale, needs_confirmation, and verified_at cues in MCP search & orient and enforces ACL (Issue #156)", async () => {
    const clock = createFakeClock("2026-09-01T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:notes", { name: "Notes Bot" });
    await desk.actors.addActor("agent:scoped", { name: "Scoped Bot" });
    await desk.acl.set("agent:scoped", "", "none");
    await desk.acl.set("agent:scoped", "pub/", "read");

    // Older contradicting note (> 30 days stale)
    await desk.changes.write("agent:notes", {
      id: "pub/old-token-ttl",
      type: "Note",
      title: "Token expiry policy",
      description: "Legacy token expiry notes",
      body: "Token expiry policy sets session tokens to expire after 30 days.",
    });

    // Advance 90 days and write a verified recent decision + a hidden secret decision
    clock.set("2026-12-01T10:00:00.000Z");
    await desk.changes.write("human:owner", {
      id: "pub/new-token-ttl",
      type: "Decision",
      title: "Token expiry decision",
      description: "Updated token expiry standard",
      body: "Token expiry is 12 hours for all interactive sessions.",
    });
    await desk.changes.write("human:owner", {
      id: "secret/internal-token-ttl",
      type: "Decision",
      title: "Secret token expiry decision",
      body: "Confidential token expiry override linking to [Old](../pub/old-token-ttl.md).",
    });

    const owner = await connectInMemory(desk, "human:owner", { authenticated: true });
    const scoped = await connectInMemory(desk, "agent:scoped", { authenticated: true });
    cleanups.push(() => owner.close());
    cleanups.push(() => scoped.close());

    // MCP search: verified recent decision outranks older contradicting note with explicit cues
    const scopedSearch = await callOk(scoped.client, "search", { query: "token expiry policy" });
    expect(scopedSearch.hits.map((h) => h.id)).toEqual(["pub/new-token-ttl", "pub/old-token-ttl"]);
    expect(scopedSearch.hits[0]?.stale).toBe(false);
    expect(scopedSearch.hits[0]?.needs_confirmation).toBe(false);
    expect(scopedSearch.hits[0]?.verified_at).toBe("2026-12-01T10:00:00.000Z");
    expect(scopedSearch.hits[1]?.stale).toBe(true);
    expect(scopedSearch.hits[1]?.needs_confirmation).toBe(true);
    expect(scopedSearch.hits[1]?.verified_at).toBeUndefined();

    // MCP orient: key_concepts exposes ranked visible concepts with cues and excludes hidden concepts
    const scopedOrient = await callOk(scoped.client, "orient", {});
    expect(scopedOrient.key_concepts?.map((k) => k.id)).toEqual([
      "pub/new-token-ttl",
      "pub/old-token-ttl",
    ]);
    expect(scopedOrient.key_concepts?.[0]?.stale).toBe(false);
    expect(scopedOrient.key_concepts?.[0]?.needs_confirmation).toBe(false);
    expect(scopedOrient.key_concepts?.[0]?.verified_at).toBe("2026-12-01T10:00:00.000Z");
    expect(scopedOrient.key_concepts?.[1]?.stale).toBe(true);
    expect(scopedOrient.key_concepts?.[1]?.needs_confirmation).toBe(true);
    expect(scopedOrient.key_concepts?.[1]?.verified_at).toBeUndefined();

    // Unrestricted owner sees secret/internal-token-ttl in orient.key_concepts
    const ownerOrient = await callOk(owner.client, "orient", {});
    expect(ownerOrient.key_concepts?.map((k) => k.id)).toContain("secret/internal-token-ttl");
  });

  it("supports task_propose_done over HTTP & in-memory MCP, enforces mcp:write scope, and keeps task_update strictly fail-closed (Issue #184)", async () => {
    const clock = createFakeClock("2026-12-21T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:patryk", { name: "Patryk" });
    const agent = await desk.actors.addActor("agent:coder", { name: "Coder", withToken: true });
    const created = await desk.tasks.taskCreate("agent:coder", {
      title: "Sign off v0.7.1 release notes",
      body: "Verify changelog",
      assignee: "human:patryk",
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const httpClient = new Client({ name: "http-agent", version: "0.1.0" });
    await httpClient.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${agent.token as string}` } },
      }),
    );
    cleanups.push(() => httpClient.close());

    // 1. Fail-closed regression: agent:* calling task_update(state: "done") on human:* task without on_behalf_of -> NOT_ASSIGNED_TO_YOU
    const deniedDone = await callErr(httpClient, "task_update", {
      id: created.id,
      state: "done",
      result: "Attempted direct close",
    });
    expect(deniedDone.error.code).toBe("NOT_ASSIGNED_TO_YOU");

    // 2. task_propose_done succeeds, leaves state open, and builds ui_url from the HTTP request origin
    const proposed = await callOk(httpClient, "task_propose_done", {
      id: created.id,
      result: "Drafted changelog; 148 tests pass.",
      comment: "Ready to tag",
    });
    expect(proposed.id).toBe(created.id);
    expect(proposed.state).toBe("open");
    expect(proposed.proposed_closure).toEqual({
      result: "Drafted changelog; 148 tests pass.",
      comment: "Ready to tag",
      proposed_by: "agent:coder",
      proposed_at: "2026-12-21T12:00:00.000Z",
    });
    expect(proposed.cli_hint).toBe(`loredesk task approve ${created.id}`);
    expect(proposed.ui_url).toBe(`${server.url}/tasks?selected=${created.id}`);

    // 3. task_list(has_proposal: true) exposes proposed_closure
    const listed = await callOk(httpClient, "task_list", { has_proposal: true });
    expect(listed.tasks.map((t) => t.id)).toEqual([created.id]);
    expect(listed.tasks[0]?.proposed_closure).toEqual(proposed.proposed_closure);

    // 4. Read-only OAuth scope cannot call task_propose_done (requires mcp:write)
    const readOnlyAgent = await connectInMemory(desk, "agent:coder", {
      authenticated: true,
      scopes: ["mcp:read"],
    });
    cleanups.push(() => readOnlyAgent.close());
    const scopeDenied = await callErr(readOnlyAgent.client, "task_propose_done", {
      id: created.id,
      result: "Should be blocked by scope",
    });
    expect(scopeDenied.error.code).toBe("FORBIDDEN");

    // 5. Existing on_behalf_of behavior (#179) still works when explicitly provided and clears proposed_closure
    const doneOnBehalf = await callOk(httpClient, "task_update", {
      id: created.id,
      state: "done",
      result: "Confirmed verbally by Patryk",
      on_behalf_of: "human:patryk",
    });
    expect(doneOnBehalf.state).toBe("done");
    const afterRead = await callOk(httpClient, "read", { ids: [created.id] });
    expect(afterRead.concepts[0]?.task?.proposed_closure).toBeUndefined();
  });

  it("supports sort_order on task_create/task_update and transactional task_reorder via MCP", async () => {
    const clock = createFakeClock("2026-12-23T09:00:00.000Z");
    const desk = await createDesk({
      storage: await openDatabase({ path: ":memory:", clock }),
      clock,
    });
    cleanups.push(() => desk.close());

    await desk.projects.projectCreate("human:patryk", {
      slug: "mcp-order",
      title: "MCP Order",
      goal: "Verify MCP ordering",
      kinds: ["epic", "task"],
    });

    const { client, close } = await connectInMemory(desk, "agent:planner", {
      authenticated: true,
      scopes: ["mcp:read", "mcp:write"],
    });
    cleanups.push(close);

    const e1 = await callOk(client, "task_create", {
      title: "[e01] First",
      body: "first",
      project: "projects/mcp-order",
      kind: "epic",
      sort_order: 5,
    });
    clock.advance(60_000);
    const e2 = await callOk(client, "task_create", {
      title: "[e02] Second",
      body: "second",
      project: "projects/mcp-order",
      kind: "epic",
    });

    // Set sort_order via task_update
    await callOk(client, "task_update", { id: e2.id, sort_order: 1 });
    const list1 = await callOk(client, "task_list", { project: "projects/mcp-order" });
    expect(list1.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
      { id: e2.id, sort_order: 1 },
      { id: e1.id, sort_order: 5 },
    ]);

    // Batch reorder via task_reorder
    const reordered = await callOk(client, "task_reorder", {
      task_ids: [e1.id, e2.id],
      start: 0,
    });
    expect(reordered).toEqual({
      reordered: [
        { id: e1.id, sort_order: 0, version: 2 },
        { id: e2.id, sort_order: 1, version: 2 },
      ],
    });

    const list2 = await callOk(client, "task_list", { project: "projects/mcp-order" });
    expect(list2.tasks.map((t) => t.id)).toEqual([e1.id, e2.id]);

    // Clear sort_order via task_update(null)
    await callOk(client, "task_update", { id: e1.id, sort_order: null });
    const list3 = await callOk(client, "task_list", { project: "projects/mcp-order" });
    expect(list3.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
      { id: e2.id, sort_order: 1 },
      { id: e1.id, sort_order: null },
    ]);

    // Read-only OAuth scope cannot call task_reorder
    const readOnly = await connectInMemory(desk, "agent:planner", {
      authenticated: true,
      scopes: ["mcp:read"],
    });
    cleanups.push(readOnly.close);
    const denied = await callErr(readOnly.client, "task_reorder", { task_ids: [e1.id, e2.id] });
    expect(denied.error.code).toBe("FORBIDDEN");
  });

  it("defaults unidentified HTTP /mcp callers to agent:local, rejects unauthenticated human:* on /mcp and stdio, and ignores browser session cookies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-p0-mcp-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const uiDir = join(dir, "ui");
    const dbPath = join(dir, "lore.db");
    const embeddedDbPath = join(dir, "embedded.db");

    const clock = createFakeClock("2026-12-23T12:00:00.000Z");
    const desk = await openDesk({ path: dbPath, clock });
    const humanLocal = await desk.actors.addActor("human:local", {
      name: "Local Human",
      withToken: true,
    });
    const humanPatryk = await desk.actors.addActor("human:patryk", {
      name: "Patryk",
      withToken: true,
    });
    const humanLocalTask = await desk.tasks.taskCreate("agent:planner", {
      title: "Human approval required",
      body: "Confirm release checklist",
      assignee: "human:local",
    });
    await desk.tasks.taskClaim("human:local", { id: humanLocalTask.id });
    const patrykTask = await desk.tasks.taskCreate("agent:planner", {
      title: "Patryk sign-off",
      body: "Approve deployment",
      assignee: "human:patryk",
    });

    await mkdir(uiDir, { recursive: true });
    await writeFile(join(uiDir, "index.html"), "<!doctype html><html><body>UI</body></html>");

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      uiDir,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Fetch a real local browser session cookie from GET /
    const uiRes = await fetch(`${server.url}/`);
    expect(uiRes.status).toBe(200);
    const setCookie = uiRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${LOCAL_BROWSER_SESSION_COOKIE}=`);
    const cookiePair = setCookie.split(";")[0] ?? "";

    // 1. Unidentified HTTP /mcp caller (no Authorization, no X-Loredesk-Actor) resolves to agent:local, NOT human:local
    const anonMcpClient = new Client({ name: "unidentified-mcp", version: "0.1.0" });
    await anonMcpClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonMcpClient.close());

    const anonOrient = await callOk(anonMcpClient, "orient", {});
    expect(anonOrient.actor).toBe("agent:local");

    // 2. Unidentified HTTP /mcp caller cannot complete/approve a task assigned to human:local
    const deniedUpdate = await callErr(anonMcpClient, "task_update", {
      id: humanLocalTask.id,
      state: "done",
      result: "Attempted unauthorized close",
    });
    expect(deniedUpdate.error.code).toBe("NOT_ASSIGNED_TO_YOU");

    // 3. Unauthenticated X-Loredesk-Actor: human:* on /mcp is rejected with HTTP 401 UNAUTHORIZED
    for (const spoofedHuman of ["human:local", "human:patryk"]) {
      const spoofRes = await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          [ACTOR_HEADER]: spoofedHuman,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "spoof", version: "0.1.0" },
          },
        }),
      });
      expect(spoofRes.status).toBe(401);
      expect(spoofRes.headers.get("www-authenticate")).toBeTruthy();
      expect(ErrorEnvelopeSchema.parse(await spoofRes.json()).error.code).toBe("UNAUTHORIZED");
    }

    // 4. /mcp ignores a valid loredesk_local_session cookie (still resolves unidentified to agent:local and rejects human:*)
    const cookieMcpClient = new Client({ name: "cookie-mcp", version: "0.1.0" });
    await cookieMcpClient.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { cookie: cookiePair } },
      }),
    );
    cleanups.push(() => cookieMcpClient.close());
    expect((await callOk(cookieMcpClient, "orient", {})).actor).toBe("agent:local");

    const cookieSpoofHuman = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        cookie: cookiePair,
        [ACTOR_HEADER]: "human:local",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "cookie-spoof", version: "0.1.0" },
        },
      }),
    });
    expect(cookieSpoofHuman.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await cookieSpoofHuman.json()).error.code).toBe(
      "UNAUTHORIZED",
    );

    // 5. Valid human Bearer token CAN resolve as human:* and complete their assigned task
    const humanClient = new Client({ name: "authed-human-mcp", version: "0.1.0" });
    await humanClient.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: {
          headers: { authorization: `Bearer ${humanPatryk.token as string}` },
        },
      }),
    );
    cleanups.push(() => humanClient.close());

    expect((await callOk(humanClient, "orient", {})).actor).toBe("human:patryk");
    await callOk(humanClient, "task_claim", { id: patrykTask.id });
    const completed = await callOk(humanClient, "task_update", {
      id: patrykTask.id,
      state: "done",
      result: "Approved by Patryk via Bearer token",
    });
    expect(completed.state).toBe("done");

    const humanLocalClient = new Client({ name: "authed-human-local-mcp", version: "0.1.0" });
    await humanLocalClient.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: {
          headers: { authorization: `Bearer ${humanLocal.token as string}` },
        },
      }),
    );
    cleanups.push(() => humanLocalClient.close());
    expect((await callOk(humanLocalClient, "orient", {})).actor).toBe("human:local");
    const completedLocal = await callOk(humanLocalClient, "task_update", {
      id: humanLocalTask.id,
      state: "done",
      result: "Approved by human:local via Bearer token",
    });
    expect(completedLocal.state).toBe("done");

    // 6. createMcpProxyServer and startStdioMcp reject actor: "human:local" without token (proxy & embedded modes)
    await expect(
      createMcpProxyServer({
        serverUrl: server.url,
        actor: "human:local",
      }),
    ).rejects.toThrow(/requires an actor token.*loredesk connect human:local/i);

    const [, proxyFailTransport] = InMemoryTransport.createLinkedPair();
    await expect(
      startStdioMcp({
        url: server.url,
        actor: "human:local",
        transport: proxyFailTransport,
      }),
    ).rejects.toThrow(/requires an actor token.*loredesk connect human:local/i);

    const [, embeddedFailTransport] = InMemoryTransport.createLinkedPair();
    await expect(
      startStdioMcp({
        dbPath: embeddedDbPath,
        actor: "human:local",
        port: 1,
        transport: embeddedFailTransport,
      }),
    ).rejects.toThrow(/requires an actor token.*loredesk connect human:local/i);
  });

  it("supports task_create explicit id, on_conflict='error'|'skip' over MCP (Issue #211 Part 1)", async () => {
    const clock = createFakeClock("2026-12-24T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const agent = await connectInMemory(desk, "agent:planner");
    cleanups.push(() => agent.close());

    const created = await callOk(agent.client, "task_create", {
      id: "E02-S04",
      title: "Explicit MCP Story",
      body: "Original body",
      assignee: "agent:planner",
    });
    expect(created).toEqual({
      id: "tasks/e02-s04",
      state: "open",
      ready: true,
      created: true,
      skipped: false,
    });

    // Claim and complete the task with a result
    await callOk(agent.client, "task_claim", { id: created.id });
    await callOk(agent.client, "task_update", {
      id: created.id,
      state: "done",
      result: "Completed cleanly",
    });

    // Collision with default on_conflict='error' -> ALREADY_EXISTS
    const collision = await callErr(agent.client, "task_create", {
      id: "tasks/E02-S04",
      title: "Duplicate",
      body: "Duplicate body",
    });
    expect(collision.error.code).toBe("ALREADY_EXISTS");

    // Idempotent on_conflict='skip' -> preserves done state & result
    const skipped = await callOk(agent.client, "task_create", {
      id: "E02-S04",
      on_conflict: "skip",
      title: "Should not overwrite",
      body: "Should not overwrite",
    });
    expect(skipped).toEqual({
      id: "tasks/e02-s04",
      state: "done",
      ready: true,
      created: false,
      skipped: true,
    });

    const readBack = await callOk(agent.client, "read", { ids: ["tasks/e02-s04"] });
    expect(readBack.concepts[0]?.title).toBe("Explicit MCP Story");
    expect(readBack.concepts[0]?.task?.state).toBe("done");
    expect(readBack.concepts[0]?.task?.result).toBe("Completed cleanly");
  });

  it("supports transactional okf_import over MCP with conflict_policy, dry_run, ACL, public-read, OAuth scopes, and DoS/path guards (Issue #211 Part 2)", async () => {
    const clock = createFakeClock("2026-12-24T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("agent:importer", { name: "Importer", withToken: true });
    await desk.actors.addActor("agent:viewer", { name: "Viewer", withToken: true });
    await desk.acl.set("agent:viewer", "", "read");

    const bundleFiles = [
      {
        path: "projects/roadmap.md",
        content: [
          "---",
          "type: Project",
          "title: Roadmap Q1",
          "project:",
          "  state: active",
          "  owner: agent:importer",
          "  kinds: [epic, story, task]",
          "---",
          "",
          "Deliver Q1 goals. See [Architecture](../docs/arch.md).",
        ].join("\n"),
      },
      {
        path: "docs/arch.md",
        content: [
          "---",
          "type: Architecture",
          "title: System Architecture",
          "tags: [core]",
          "---",
          "",
          "Core design doc.",
        ].join("\n"),
      },
      {
        path: "tasks/e01.md",
        content: [
          "---",
          "type: Task",
          "title: Epic 1",
          "task:",
          "  kind: epic",
          "  state: open",
          "  project: projects/roadmap",
          "  assignee: agent:importer",
          "  priority: 1",
          "---",
          "",
          "Top-level epic.",
        ].join("\n"),
      },
      {
        path: "tasks/e01-s01.md",
        content: [
          "---",
          "type: Task",
          "title: Story 1",
          "task:",
          "  kind: story",
          "  state: open",
          "  project: projects/roadmap",
          "  parent: tasks/e01",
          "  assignee: agent:importer",
          "  refs:",
          "    - type: doc",
          "      name: arch",
          "---",
          "",
          "Depends on [Architecture](../docs/arch.md).",
        ].join("\n"),
      },
      {
        path: "tasks/e01-s02.md",
        content: [
          "---",
          "type: Task",
          "title: Story 2",
          "task:",
          "  kind: story",
          "  state: open",
          "  project: projects/roadmap",
          "  parent: tasks/e01",
          "  depends_on: [tasks/e01-s01]",
          "---",
          "",
          "Wait for Story 1 and see [Missing](../docs/missing.md).",
        ].join("\n"),
      },
    ];

    const importer = await connectInMemory(desk, "agent:importer", { authenticated: true });
    cleanups.push(() => importer.close());

    // 1. dry_run=true previews creates and broken links with ZERO DB writes
    const dryRes = await callOk(importer.client, "okf_import", {
      files: bundleFiles,
      dry_run: true,
    });
    expect(dryRes.dry_run).toBe(true);
    expect(dryRes.created).toBe(5);
    expect(dryRes.updated).toBe(0);
    expect(
      dryRes.warnings.some((w) => w.code === "BROKEN_LINK" && w.target === "docs/missing"),
    ).toBe(true);
    expect(await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM concepts")).toEqual({
      n: 0,
    });
    expect(await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM changes")).toEqual({ n: 0 });

    // 2. Real transactional import creates project, tasks (hierarchy + deps + refs), and concepts in one change
    const imported = await callOk(importer.client, "okf_import", {
      files: bundleFiles,
      log: "initial roadmap import",
    });
    expect(imported.change).toBe("c-1");
    expect(imported.created).toBe(5);
    expect(imported.updated).toBe(0);

    const readBundle = await callOk(importer.client, "read", {
      ids: ["projects/roadmap", "docs/arch", "tasks/e01", "tasks/e01-s01", "tasks/e01-s02"],
    });
    const byId = new Map(readBundle.concepts.map((c) => [c.id, c]));
    expect(byId.get("projects/roadmap")?.links).toEqual(["docs/arch"]);
    expect(byId.get("tasks/e01-s01")?.task?.parent).toBe("tasks/e01");
    expect(byId.get("tasks/e01-s01")?.task?.refs).toEqual([{ type: "doc", name: "arch" }]);
    expect(byId.get("tasks/e01-s02")?.task?.depends_on).toEqual(["tasks/e01-s01"]);
    expect(byId.get("tasks/e01-s02")?.task?.ready).toBe(false);

    // 3. Complete Story 1, then re-import with default conflict_policy='skip_existing' -> preserves closed task & result
    await callOk(importer.client, "task_claim", { id: "tasks/e01-s01" });
    await callOk(importer.client, "task_update", {
      id: "tasks/e01-s01",
      state: "done",
      result: "Story 1 shipped",
    });

    const reimportSkip = await callOk(importer.client, "okf_import", {
      files: [
        {
          path: "tasks/e01-s01.md",
          content: [
            "---",
            "type: Task",
            "title: Clobbered Story 1",
            "task:",
            "  kind: story",
            "  state: open",
            "  project: projects/roadmap",
            "---",
            "",
            "Should be skipped.",
          ].join("\n"),
        },
        {
          path: "docs/new-note.md",
          content: "---\ntype: Note\ntitle: New Note\n---\n\nFresh content.\n",
        },
      ],
    });
    expect(reimportSkip.created).toBe(1);
    expect(reimportSkip.updated).toBe(0);
    expect(reimportSkip.skipped).toContain("tasks/e01-s01.md");

    const s1AfterSkip = (await callOk(importer.client, "read", { ids: ["tasks/e01-s01"] }))
      .concepts[0];
    expect(s1AfterSkip?.task?.state).toBe("done");
    expect(s1AfterSkip?.task?.result).toBe("Story 1 shipped");
    expect(s1AfterSkip?.title).toBe("Story 1");

    // 4. conflict_policy='overwrite' updates existing concept
    const reimportOverwrite = await callOk(importer.client, "okf_import", {
      files: [
        {
          path: "docs/arch.md",
          content: "---\ntype: Architecture\ntitle: System Architecture v2\n---\n\nUpdated body.\n",
        },
      ],
      conflict_policy: "overwrite",
    });
    expect(reimportOverwrite.updated).toBe(1);
    const archAfter = (await callOk(importer.client, "read", { ids: ["docs/arch"] })).concepts[0];
    expect(archAfter?.title).toBe("System Architecture v2");
    expect(archAfter?.body.trim()).toBe("Updated body.");

    // 5. ACL rejection for read-only/viewer actor (both real and dry_run=true)
    const viewer = await connectInMemory(desk, "agent:viewer", { authenticated: true });
    cleanups.push(() => viewer.close());
    const viewerRealErr = await callErr(viewer.client, "okf_import", {
      files: [{ path: "docs/forbidden.md", content: "---\ntype: Note\n---\n\nNope" }],
    });
    expect(viewerRealErr.error.code).toBe("FORBIDDEN");
    const viewerDryErr = await callErr(viewer.client, "okf_import", {
      files: [{ path: "docs/forbidden.md", content: "---\ntype: Note\n---\n\nNope" }],
      dry_run: true,
    });
    expect(viewerDryErr.error.code).toBe("FORBIDDEN");

    // 6. OAuth read-only scope (mcp:read without mcp:write) -> FORBIDDEN
    const readScope = await connectInMemory(desk, "agent:importer", {
      authenticated: true,
      scopes: ["mcp:read"],
    });
    cleanups.push(() => readScope.close());
    const scopeErr = await callErr(readScope.client, "okf_import", {
      files: [{ path: "docs/scoped.md", content: "---\ntype: Note\n---\n\nNope" }],
    });
    expect(scopeErr.error.code).toBe("FORBIDDEN");

    // 7. Anonymous public-read caller -> PUBLIC_READ_ONLY
    const pubServer = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => pubServer.close());
    const anonClient = new Client({ name: "anon-okf-import", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${pubServer.url}/mcp`)));
    cleanups.push(() => anonClient.close());
    const pubErr = await callErr(anonClient, "okf_import", {
      files: [{ path: "docs/anon.md", content: "---\ntype: Note\n---\n\nNope" }],
    });
    expect(pubErr.error.code).toBe("PUBLIC_READ_ONLY");

    // 8. Path traversal & invalid paths -> INVALID_INPUT
    for (const badPath of ["../escape.md", "/abs.md", "a\\b.md", "C:drive.md", "a/./b.md"]) {
      const pathErr = await callErr(importer.client, "okf_import", {
        files: [{ path: badPath, content: "---\ntype: Note\n---\n\nBad" }],
      });
      expect(pathErr.error.code, `Expected INVALID_INPUT for ${badPath}`).toBe("INVALID_INPUT");
    }

    // 9. DoS caps: > 500 files and > 1 MiB single file -> PAYLOAD_TOO_LARGE
    const tooManyFiles = Array.from({ length: 501 }, (_, i) => ({
      path: `notes/n${i}.md`,
      content: "---\ntype: Note\n---\n\nok",
    }));
    const countErr = await callErr(importer.client, "okf_import", { files: tooManyFiles });
    expect(countErr.error.code).toBe("PAYLOAD_TOO_LARGE");

    const oversizedFile = {
      path: "notes/huge.md",
      content: "x".repeat(1 * 1024 * 1024 + 1),
    };
    const sizeErr = await callErr(importer.client, "okf_import", { files: [oversizedFile] });
    expect(sizeErr.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("exposes valid titles and MCP tool annotations on tools/list across HTTP /mcp, stdio embedded, and stdio proxy (Issue #213)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-annotations-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const expectedReadOnly = new Set([
      "orient",
      "search",
      "read",
      "concept_list",
      "project_list",
      "project_roadmap",
      "task_list",
      "agent_coordination",
      "inbox",
      "history",
      "diff",
      "changes",
      "events",
      "actors",
      "export",
    ]);
    const expectedDestructive = new Set([
      "okf_import",
      "revert",
      "scratch",
      "sleep_review",
      "sleep_end",
    ]);
    const expectedNonDestructiveWrite = new Set([
      "write",
      "project_create",
      "task_create",
      "task_claim",
      "task_update",
      "task_handoff",
      "task_propose_done",
      "task_reorder",
      "tag",
      "sleep_begin",
      "sleep_apply",
    ]);

    function assertAnnotatedTools(
      tools: Awaited<ReturnType<Client["listTools"]>>["tools"],
      expectedCount: number,
    ) {
      expect(tools).toHaveLength(expectedCount);
      for (const tool of tools) {
        expect(tool.name.length).toBeLessThanOrEqual(64);
        expect(typeof tool.title).toBe("string");
        expect(tool.title?.trim().length).toBeGreaterThan(0);
        expect(tool.annotations).toBeDefined();
        expect(tool.annotations?.title).toBe(tool.title);
        expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
        expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
        expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
        expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
        expect(tool.annotations?.openWorldHint).toBe(false);

        if (expectedReadOnly.has(tool.name)) {
          expect(tool.annotations?.readOnlyHint).toBe(true);
          expect(tool.annotations?.destructiveHint).toBe(false);
          expect(tool.annotations?.idempotentHint).toBe(true);
        } else if (expectedDestructive.has(tool.name)) {
          expect(tool.annotations?.readOnlyHint).toBe(false);
          expect(tool.annotations?.destructiveHint).toBe(true);
          expect(tool.annotations?.idempotentHint).toBe(false);
        } else {
          expect(expectedNonDestructiveWrite.has(tool.name)).toBe(true);
          expect(tool.annotations?.readOnlyHint).toBe(false);
          expect(tool.annotations?.destructiveHint).toBe(false);
          expect(tool.annotations?.idempotentHint).toBe(tool.name === "task_reorder");
        }
      }
    }

    // 1. Stdio embedded (starts embedded HTTP server on 127.0.0.1:0)
    const [cEmbeddedTransport, sEmbeddedTransport] = InMemoryTransport.createLinkedPair();
    const embeddedHandle = await startStdioMcp({
      actor: "agent:annot-embedded",
      dbPath,
      transport: sEmbeddedTransport,
    });
    cleanups.push(() => embeddedHandle.close());
    expect(embeddedHandle.mode).toBe("embedded");

    const embeddedClient = new Client({ name: "annot-embedded", version: "0.8.0" });
    await embeddedClient.connect(cEmbeddedTransport);
    cleanups.push(() => embeddedClient.close());
    const embeddedListed = await embeddedClient.listTools();
    expect(embeddedListed.tools).toEqual(generateMcpTools());
    assertAnnotatedTools(embeddedListed.tools, 28);

    // 2. Stdio proxy (discovers and proxies to the embedded HTTP server)
    const [cProxyTransport, sProxyTransport] = InMemoryTransport.createLinkedPair();
    const proxyHandle = await startStdioMcp({
      actor: "agent:annot-proxy",
      dbPath,
      transport: sProxyTransport,
    });
    cleanups.push(() => proxyHandle.close());
    expect(proxyHandle.mode).toBe("proxy");

    const proxyClient = new Client({ name: "annot-proxy", version: "0.8.0" });
    await proxyClient.connect(cProxyTransport);
    cleanups.push(() => proxyClient.close());
    const proxyListed = await proxyClient.listTools();
    expect(proxyListed.tools).toEqual(generateMcpTools());
    assertAnnotatedTools(proxyListed.tools, 28);

    // 3. Streamable HTTP /mcp (standard + sleeper actor)
    const httpServer = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => httpServer.close());
    await httpServer.desk.actors.grantRole("agent:sleeper-bot", "sleeper");

    const httpStandardClient = new Client({ name: "annot-http-std", version: "0.8.0" });
    await httpStandardClient.connect(
      new StreamableHTTPClientTransport(new URL(`${httpServer.url}/mcp`), {
        requestInit: { headers: { [ACTOR_HEADER]: "agent:annot-http" } },
      }),
    );
    cleanups.push(() => httpStandardClient.close());
    const httpStdListed = await httpStandardClient.listTools();
    expect(httpStdListed.tools).toEqual(generateMcpTools());
    assertAnnotatedTools(httpStdListed.tools, 28);

    const httpSleeperClient = new Client({ name: "annot-http-sleeper", version: "0.8.0" });
    await httpSleeperClient.connect(
      new StreamableHTTPClientTransport(new URL(`${httpServer.url}/mcp`), {
        requestInit: { headers: { [ACTOR_HEADER]: "agent:sleeper-bot" } },
      }),
    );
    cleanups.push(() => httpSleeperClient.close());
    const httpSleeperListed = await httpSleeperClient.listTools();
    expect(httpSleeperListed.tools).toEqual([...generateMcpTools(), ...generateSleeperMcpTools()]);
    assertAnnotatedTools(httpSleeperListed.tools, 31);
  });

  it("paginates task_list via MCP with limit, cursor, offset, total, has_more, and next_cursor (Issue #215)", async () => {
    const clock = createFakeClock("2026-12-25T10:00:00.000Z");
    const desk = createDesk({ storage: await openDatabase({ path: ":memory:", clock }), clock });
    cleanups.push(() => desk.close());

    const createdIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const created = await desk.tasks.taskCreate("agent:mcp-pager", {
        title: `MCP Task ${i}`,
        body: `Body ${i}`,
        sort_order: i,
      });
      createdIds.push(created.id);
    }

    const conn = await connectInMemory(desk, "agent:mcp-pager");
    cleanups.push(() => conn.close());

    // tools/list preserves task_list title and annotations
    const listedTools = await conn.client.listTools();
    const taskListTool = listedTools.tools.find((t) => t.name === "task_list");
    expect(taskListTool?.title).toBe("List Tasks");
    expect(taskListTool?.annotations).toEqual({
      title: "List Tasks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const p1 = await callOk(conn.client, "task_list", { limit: 2 });
    expect(p1.total).toBe(6);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeDefined();
    expect(p1.tasks.map((t) => t.id)).toEqual(createdIds.slice(0, 2));

    const p2 = await callOk(conn.client, "task_list", { limit: 2, cursor: p1.next_cursor });
    expect(p2.total).toBe(6);
    expect(p2.has_more).toBe(true);
    expect(p2.tasks.map((t) => t.id)).toEqual(createdIds.slice(2, 4));

    const p3 = await callOk(conn.client, "task_list", { limit: 2, offset: 4 });
    expect(p3.total).toBe(6);
    expect(p3.has_more).toBe(false);
    expect(p3.next_cursor).toBeUndefined();
    expect(p3.tasks.map((t) => t.id)).toEqual(createdIds.slice(4, 6));

    const badErr = await callErr(conn.client, "task_list", { cursor: "bad-cursor" });
    expect(badErr.error.code).toBe("INVALID_INPUT");
  });

  it("attaches clickable Web UI url across MCP task tools and read(tasks/*) across HTTP, publicUrl base-path, public-read, trustProxy, and stdio (Issue #216)", async () => {
    // 1. resolveMcpUiBaseUrl precedence: uiBaseUrl > publicUrl > request origin (with trustProxy)
    const proxiedReq = new Request("http://127.0.0.1:4747/mcp", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "desk.example.com:8443",
      },
    });
    expect(resolveMcpUiBaseUrl(proxiedReq, {})).toBe("http://127.0.0.1:4747");
    expect(resolveMcpUiBaseUrl(proxiedReq, { trustProxy: true })).toBe(
      "https://desk.example.com:8443",
    );
    expect(
      resolveMcpUiBaseUrl(proxiedReq, {
        publicUrl: "https://example.com/desks/acme/",
        trustProxy: true,
      }),
    ).toBe("https://example.com/desks/acme");
    expect(
      resolveMcpUiBaseUrl(proxiedReq, {
        uiBaseUrl: "https://ui.example.com/custom/",
        publicUrl: "https://example.com/desks/acme",
      }),
    ).toBe("https://ui.example.com/custom");

    // 2. HTTP MCP local: resolves from incoming request origin across all task tools + read
    const clock = createFakeClock("2026-12-25T10:00:00.000Z");
    const localDesk = createDesk({
      storage: await openDatabase({ path: ":memory:", clock }),
      clock,
    });
    const localServer = await startNodeServer({ desk: localDesk, host: "127.0.0.1", port: 0 });
    cleanups.push(() => localServer.close());

    const localClient = new Client({ name: "http-local-url-test", version: "0.1.0" });
    await localClient.connect(
      new StreamableHTTPClientTransport(new URL(`${localServer.url}/mcp`), {
        requestInit: { headers: { [ACTOR_HEADER]: "agent:coder" } },
      }),
    );
    cleanups.push(() => localClient.close());

    await localDesk.changes.write("agent:coder", {
      id: "company/readme",
      type: "Note",
      title: "Readme",
      body: "Non-task concept",
    });

    const created = await callOk(localClient, "task_create", {
      id: "E02-S04",
      title: "Clickable task",
      body: "Task details",
    });
    const expectedLocalUrl = `${localServer.url}/tasks?selected=${encodeURIComponent(created.id)}`;
    expect(created.url).toBe(expectedLocalUrl);

    const listed = await callOk(localClient, "task_list", { q: "E02-S04" });
    expect(listed.tasks[0]?.url).toBe(expectedLocalUrl);

    const readRes = await callOk(localClient, "read", {
      ids: [created.id, "company/readme"],
    });
    const readTask = readRes.concepts.find((c) => c.id === created.id);
    const readNote = readRes.concepts.find((c) => c.id === "company/readme");
    expect(readTask?.url).toBe(expectedLocalUrl);
    expect(readNote?.url).toBeUndefined();

    const claimed = await callOk(localClient, "task_claim", { id: created.id });
    expect(claimed.url).toBe(expectedLocalUrl);

    const handedOff = await callOk(localClient, "task_handoff", {
      id: created.id,
      action: "reassign",
      to_actor: "agent:reviewer",
    });
    expect(handedOff.url).toBe(expectedLocalUrl);

    const released = await callOk(localClient, "task_handoff", {
      id: created.id,
      action: "release",
      to_actor: null,
    });
    expect(released.url).toBe(expectedLocalUrl);

    const updated = await callOk(localClient, "task_update", {
      id: created.id,
      comment: "Checking URL",
    });
    expect(updated.url).toBe(expectedLocalUrl);

    const humanTask = await callOk(localClient, "task_create", {
      title: "Human approval task",
      body: "Approve me",
      assignee: "human:patryk",
    });
    const proposed = await callOk(localClient, "task_propose_done", {
      id: humanTask.id,
      result: "Ready for approval",
    });
    expect(proposed.ui_url).toBe(`${localServer.url}/tasks?selected=${humanTask.id}`);
    expect(proposed.url).toBe(
      `${localServer.url}/tasks?selected=${encodeURIComponent(humanTask.id)}`,
    );

    // 3. HTTP MCP with configured publicUrl including base-path prefix + anonymous public-read
    const pubDesk = createDesk({ storage: await openDatabase({ path: ":memory:", clock }), clock });
    const pubTask = await pubDesk.tasks.taskCreate("human:owner", {
      id: "tasks/t-eheyks",
      title: "Public base-path task",
      body: "Visible publicly",
    });
    const pubBase = "https://example.com/desks/acme";
    const pubServer = await startNodeServer({
      desk: pubDesk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicUrl: pubBase,
    });
    cleanups.push(() => pubServer.close());

    const anonClient = new Client({ name: "http-anon-url-test", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${pubServer.url}/mcp`)));
    cleanups.push(() => anonClient.close());

    const expectedPubUrl = `${pubBase}/tasks?selected=${encodeURIComponent(pubTask.id)}`;
    const anonList = await callOk(anonClient, "task_list", { q: "eheyks" });
    expect(anonList.tasks[0]?.url).toBe(expectedPubUrl);

    const anonRead = await callOk(anonClient, "read", { ids: [pubTask.id] });
    expect(anonRead.concepts[0]?.url).toBe(expectedPubUrl);

    // 4. Embedded stdio MCP without LOREDESK_PUBLIC_URL / LOREDESK_URL: url is cleanly omitted (never fabricated)
    const savedPublicUrl = process.env.LOREDESK_PUBLIC_URL;
    const savedUrl = process.env.LOREDESK_URL;
    delete process.env.LOREDESK_PUBLIC_URL;
    delete process.env.LOREDESK_URL;
    try {
      const dir1 = await mkdtemp(join(tmpdir(), "loredesk-stdio-nourl-"));
      cleanups.push(() => rm(dir1, { recursive: true, force: true }));
      const db1 = join(dir1, "lore.db");
      const [cT1, sT1] = InMemoryTransport.createLinkedPair();
      const stdio1 = await startStdioMcp({
        dbPath: db1,
        actor: "agent:stdio-bot",
        port: 1, // avoid discovering any unrelated server
        transport: sT1,
      });
      cleanups.push(() => stdio1.close());
      const stdioClient1 = new Client({ name: "stdio-nourl", version: "0.1.0" });
      await stdioClient1.connect(cT1);
      cleanups.push(() => stdioClient1.close());

      const sCreated = await callOk(stdioClient1, "task_create", {
        title: "Stdio no URL",
        body: "No fabricated URL",
      });
      expect(sCreated.url).toBeUndefined();

      const sList = await callOk(stdioClient1, "task_list", {});
      expect(sList.tasks[0]?.url).toBeUndefined();

      // 5. Embedded stdio MCP with LOREDESK_PUBLIC_URL set: url is populated with base path
      process.env.LOREDESK_PUBLIC_URL = "https://kb.example.com/team";
      const dir2 = await mkdtemp(join(tmpdir(), "loredesk-stdio-puburl-"));
      cleanups.push(() => rm(dir2, { recursive: true, force: true }));
      const db2 = join(dir2, "lore.db");
      const [cT2, sT2] = InMemoryTransport.createLinkedPair();
      const stdio2 = await startStdioMcp({
        dbPath: db2,
        actor: "agent:stdio-bot",
        port: 1,
        transport: sT2,
      });
      cleanups.push(() => stdio2.close());
      const stdioClient2 = new Client({ name: "stdio-puburl", version: "0.1.0" });
      await stdioClient2.connect(cT2);
      cleanups.push(() => stdioClient2.close());

      const sCreated2 = await callOk(stdioClient2, "task_create", {
        id: "tasks/t-std123",
        title: "Stdio with public URL",
        body: "Populated URL",
      });
      expect(sCreated2.url).toBe("https://kb.example.com/team/tasks?selected=tasks%2Ft-std123");
    } finally {
      if (savedPublicUrl !== undefined) {
        process.env.LOREDESK_PUBLIC_URL = savedPublicUrl;
      } else {
        delete process.env.LOREDESK_PUBLIC_URL;
      }
      if (savedUrl !== undefined) {
        process.env.LOREDESK_URL = savedUrl;
      } else {
        delete process.env.LOREDESK_URL;
      }
    }
  });
});
