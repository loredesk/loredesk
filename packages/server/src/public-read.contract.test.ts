import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  openDatabase,
  PUBLIC_READ_ONLY_MESSAGE,
  PUBLIC_READ_TOOLS,
  TOOL_NAMES,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER, resolveAuthMode } from "./actor.js";
import { createApp } from "./app.js";
import { startNodeServer } from "./node-server.js";
import { createRateLimiter } from "./rate-limit.js";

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

async function seedPublicDesk(desk: ReturnType<typeof createDesk>) {
  const writer = await desk.actors.addActor("agent:writer", {
    name: "Writer Bot",
    withToken: true,
  });
  const owner = await desk.actors.addActor("human:owner", {
    name: "Desk Owner",
    withToken: true,
  });

  // Published concept
  await desk.changes.write("agent:writer", {
    id: "company/pricing",
    type: "Policy",
    title: "Pricing Policy",
    body: "Standard discount cap is 10%. See [Roadmap](./roadmap.md).",
    status: "published",
    log: "publish pricing",
  });

  // Published concept with a pending draft revision (v1 published -> v2 draft)
  await desk.changes.write("agent:writer", {
    id: "company/roadmap",
    type: "Plan",
    title: "Public Roadmap Q1",
    body: "Public milestone alpha. Links to [Pricing](./pricing.md).",
    status: "published",
    log: "publish roadmap v1",
  });
  await desk.changes.write("agent:writer", {
    id: "company/roadmap",
    type: "Plan",
    title: "SECRET Roadmap Q2 Draft",
    body: "Confidential draft zebra-secret-999.",
    status: "draft",
    expected_version: 1,
    log: "draft roadmap v2 secret",
  });

  // Draft-only concept that links to the published concept (must not leak in backlinks/graph/search/list/changes/events)
  await desk.changes.write("agent:writer", {
    id: "internal/secret-draft",
    type: "Note",
    title: "Secret Draft Memo",
    body: "Private draft unicorn-hidden-777 referencing [Pricing](../company/pricing.md).",
    status: "draft",
    log: "write secret draft memo",
  });

  // Project and task
  await desk.projects.projectCreate("human:owner", {
    slug: "public-launch",
    title: "Public Launch",
    goal: "Launch the public desk.",
    owner: "human:owner",
  });
  const task = await desk.tasks.taskCreate("agent:writer", {
    title: "Verify public docs",
    body: "Check [Pricing](../company/pricing.md).",
    project: "projects/public-launch",
    assignee: "human:owner",
    priority: 1,
  });

  // Private scratchpad data (must never be exposed to anonymous callers)
  await desk.scratch.scratch("agent:writer", {
    op: "set",
    key: "api-key-note",
    value: { secret: "scratch-secret-value-4242" },
  });
  await desk.scratch.scratch("agent:writer", {
    op: "set",
    task: task.id,
    key: "resume-state",
    value: { note: "task-scratch-secret-8888" },
  });

  return {
    writerToken: writer.token as string,
    ownerToken: owner.token as string,
    taskId: task.id,
  };
}

describe("public-read auth mode contract tests", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("resolveAuthMode prioritizes publicRead over requireToken and non-loopback host", () => {
    expect(resolveAuthMode({ host: "127.0.0.1", publicRead: true })).toBe("public-read");
    expect(resolveAuthMode({ host: "0.0.0.0", publicRead: true })).toBe("public-read");
    expect(resolveAuthMode({ host: "127.0.0.1", requireToken: true, publicRead: true })).toBe(
      "public-read",
    );
    expect(resolveAuthMode({ host: "0.0.0.0", requireToken: true, publicRead: true })).toBe(
      "public-read",
    );
    expect(resolveAuthMode({ host: "0.0.0.0", authMode: "public-read" })).toBe("public-read");
    // Unchanged behavior when publicRead is false/omitted
    expect(resolveAuthMode({ host: "127.0.0.1" })).toBe("local");
    expect(resolveAuthMode({ host: "127.0.0.1", requireToken: true })).toBe("token");
    expect(resolveAuthMode({ host: "0.0.0.0" })).toBe("token");
  });

  it("enforces anonymous read-only REST access, token writes, 401 on invalid tokens, and redaction", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken, ownerToken, taskId } = await seedPublicDesk(desk);
    const app = createApp({
      desk,
      dbPath: "/var/private/company-lore.db",
      authMode: "public-read",
    });

    // 1. Health hides db path for anonymous, exposes it for valid Bearer token
    const anonHealthRes = await app.request("/api/v1/health", {
      headers: { host: "public.example.com", "x-forwarded-for": "203.0.113.10" },
    });
    expect(anonHealthRes.status).toBe(200);
    const anonHealth = (await anonHealthRes.json()) as Record<string, unknown>;
    expect(anonHealth).toEqual({ ok: true, auth: "public-read" });
    expect("db" in anonHealth).toBe(false);

    const authedHealthRes = await app.request("/api/v1/health", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(authedHealthRes.status).toBe(200);
    expect(await authedHealthRes.json()).toEqual({
      ok: true,
      db: "/var/private/company-lore.db",
      auth: "public-read",
    });

    // 2. Non-loopback Host and proxy headers are allowed; non-JSON Content-Type still gets 415
    const badCtRes = await app.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "public.example.com",
        "x-forwarded-for": "203.0.113.10",
        "content-type": "text/plain",
      },
      body: "not json",
    });
    expect(badCtRes.status).toBe(415);

    // 3. Invalid or malformed Bearer token -> 401 UNAUTHORIZED (never downgraded to anonymous)
    for (const badAuth of ["Bearer ld_invalid_token", "Basic dXNlcjpwYXNz"]) {
      const res = await app.request("/api/v1/concepts", {
        headers: { authorization: badAuth },
      });
      expect(res.status).toBe(401);
      const parsed = ErrorEnvelopeSchema.parse(await res.json());
      expect(parsed.error.code).toBe("UNAUTHORIZED");
    }

    // 4. Every anonymous write + inbox + export -> 403 PUBLIC_READ_ONLY (even with spoofed X-Loredesk-Actor)
    const deniedRequests: [string, string, unknown?][] = [
      ["PUT", "/api/v1/concepts/company/new", { type: "Note", body: "hi" }],
      ["POST", "/api/v1/projects", { slug: "p2", title: "P2", goal: "g" }],
      ["POST", "/api/v1/tasks", { title: "T", body: "b" }],
      ["POST", "/api/v1/tasks/claim", {}],
      ["PATCH", `/api/v1/tasks/${taskId}`, { comment: "sneaky" }],
      ["POST", "/api/v1/scratch", { op: "list" }],
      ["POST", "/api/v1/changes/c-1/revert", {}],
      ["POST", "/api/v1/tags", { name: "v1" }],
      ["GET", "/api/v1/inbox"],
      ["GET", "/api/v1/export"],
    ];

    for (const [method, path, body] of deniedRequests) {
      const headers: Record<string, string> = { [ACTOR_HEADER]: "human:owner" };
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await app.request(path, init);
      expect(res.status, `${method} ${path} should return 403`).toBe(403);
      const parsed = ErrorEnvelopeSchema.parse(await res.json());
      expect(parsed.error.code).toBe("PUBLIC_READ_ONLY");
      expect(parsed.error.message).toBe(PUBLIC_READ_ONLY_MESSAGE);
    }

    // 5. Anonymous GET & HEAD reads succeed and redact drafts, scratch, and actor metadata
    const headRes = await app.request("/api/v1/concepts/company/pricing", { method: "HEAD" });
    expect(headRes.status).toBe(200);

    // orient
    const orientRes = await app.request("/api/v1/orient", {
      headers: { [ACTOR_HEADER]: "human:owner" },
    });
    expect(orientRes.status).toBe(200);
    const orient = (await orientRes.json()) as {
      actor: string;
      sections: { path: string; concepts: number }[];
      my_open_tasks: unknown[];
      recent_changes: { id: string; title: string }[];
    };
    expect(orient.actor).toBe("anonymous");
    expect(orient.my_open_tasks).toEqual([]);
    expect(orient.sections.map((s) => s.path)).not.toContain("internal");
    expect(orient.sections.find((s) => s.path === "company")?.concepts).toBe(2);
    expect(JSON.stringify(orient)).not.toContain("secret");
    expect(JSON.stringify(orient)).not.toContain("SECRET");

    // search (ignores include_drafts=true)
    const searchDraftRes = await app.request("/api/v1/search?q=unicorn&include_drafts=true");
    expect(searchDraftRes.status).toBe(200);
    expect(((await searchDraftRes.json()) as { hits: unknown[] }).hits).toEqual([]);

    const searchPendingDraftRes = await app.request("/api/v1/search?q=zebra&include_drafts=true");
    expect(searchPendingDraftRes.status).toBe(200);
    expect(((await searchPendingDraftRes.json()) as { hits: unknown[] }).hits).toEqual([]);

    // Published v1 of concept with pending draft v2 is still searchable
    const searchPublishedFallbackRes = await app.request("/api/v1/search?q=milestone");
    expect(searchPublishedFallbackRes.status).toBe(200);
    const fallbackHits = ((await searchPublishedFallbackRes.json()) as { hits: { id: string }[] })
      .hits;
    expect(fallbackHits.map((h) => h.id)).toContain("company/roadmap");

    // concept_list
    const listAllRes = await app.request("/api/v1/concepts");
    expect(listAllRes.status).toBe(200);
    const listAll = (
      (await listAllRes.json()) as {
        concepts: { id: string; status: string; version: number; title?: string }[];
      }
    ).concepts;
    expect(listAll.map((c) => c.id)).not.toContain("internal/secret-draft");
    const roadmapItem = listAll.find((c) => c.id === "company/roadmap");
    expect(roadmapItem).toBeDefined();
    expect(roadmapItem?.status).toBe("published");
    expect(roadmapItem?.version).toBe(1);
    expect(roadmapItem?.title).toBe("Public Roadmap Q1");

    const listDraftsRes = await app.request("/api/v1/concepts?status=draft");
    expect(listDraftsRes.status).toBe(200);
    expect(((await listDraftsRes.json()) as { concepts: unknown[] }).concepts).toEqual([]);

    // read (draft-only -> 404, published with pending draft -> v1, backlinks omit draft-only)
    const readDraftRes = await app.request("/api/v1/concepts/internal/secret-draft");
    expect(readDraftRes.status).toBe(404);

    const readRoadmapRes = await app.request("/api/v1/concepts/company/roadmap");
    expect(readRoadmapRes.status).toBe(200);
    const roadmap = (await readRoadmapRes.json()) as {
      version: number;
      status: string;
      title: string;
      body: string;
    };
    expect(roadmap.version).toBe(1);
    expect(roadmap.status).toBe("published");
    expect(roadmap.title).toBe("Public Roadmap Q1");
    expect(roadmap.body).not.toContain("zebra-secret-999");

    const readPricingRes = await app.request(
      "/api/v1/concepts/company/pricing?with_backlinks=true",
    );
    expect(readPricingRes.status).toBe(200);
    const pricing = (await readPricingRes.json()) as { backlinks: string[] };
    expect(pricing.backlinks).not.toContain("internal/secret-draft");
    expect(pricing.backlinks).toContain("company/roadmap");

    // history & diff
    expect((await app.request("/api/v1/concepts/internal/secret-draft?view=history")).status).toBe(
      404,
    );
    expect(
      (await app.request("/api/v1/concepts/internal/secret-draft?view=diff&from=1&to=1")).status,
    ).toBe(404);

    const roadmapHistoryRes = await app.request("/api/v1/concepts/company/roadmap?view=history");
    expect(roadmapHistoryRes.status).toBe(200);
    const roadmapRevs = ((await roadmapHistoryRes.json()) as { revisions: { version: number }[] })
      .revisions;
    expect(roadmapRevs.map((r) => r.version)).toEqual([1]);

    // Diff referencing draft v2 returns 404
    expect(
      (await app.request("/api/v1/concepts/company/roadmap?view=diff&from=1&to=2")).status,
    ).toBe(404);

    // changes & events exclude draft-only and pending draft writes
    const changesText = await (await app.request("/api/v1/changes")).text();
    expect(changesText).not.toContain("secret draft");
    expect(changesText).not.toContain("draft roadmap v2 secret");
    expect(changesText).toContain("publish pricing");

    const eventsText = await (await app.request("/api/v1/events")).text();
    expect(eventsText).not.toContain("internal/secret-draft");
    expect(eventsText).not.toContain('"status":"draft"');
    expect(eventsText).not.toContain("scratch-secret");

    // graph excludes draft-only node, folder, and edges; shows published v1 for roadmap
    const graphRes = await app.request("/api/v1/graph");
    expect(graphRes.status).toBe(200);
    const graph = (await graphRes.json()) as {
      nodes: { id: string; status: string; title?: string }[];
      edges: { source: string; target: string }[];
      folders: string[];
    };
    expect(graph.nodes.map((n) => n.id)).not.toContain("internal/secret-draft");
    expect(graph.folders).not.toContain("internal");
    expect(graph.edges.some((e) => e.source === "internal/secret-draft")).toBe(false);
    const graphRoadmap = graph.nodes.find((n) => n.id === "company/roadmap");
    expect(graphRoadmap?.status).toBe("published");
    expect(graphRoadmap?.title).toBe("Public Roadmap Q1");
    expect((await app.request("/api/v1/graph?center=internal/secret-draft")).status).toBe(404);

    // actors redacted strictly to { id, name }
    const actorsRes = await app.request("/api/v1/actors");
    expect(actorsRes.status).toBe(200);
    const actorsBody = (await actorsRes.json()) as { actors: Record<string, unknown>[] };
    expect(actorsBody.actors.length).toBeGreaterThanOrEqual(2);
    for (const actor of actorsBody.actors) {
      expect(Object.keys(actor).sort()).toEqual(["id", "name"]);
    }
    expect(actorsBody.actors).toContainEqual({ id: "agent:writer", name: "Writer Bot" });
    expect(JSON.stringify(actorsBody)).not.toContain(writerToken);

    // projects & tasks readable
    expect((await app.request("/api/v1/projects")).status).toBe(200);
    expect((await app.request("/api/v1/tasks")).status).toBe(200);

    // 6. Authenticated Bearer token keeps full access (writes + drafts + full actors + inbox + scratch)
    const writeRes = await app.request("/api/v1/concepts/company/authed-note", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${writerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "Note",
        title: "Authed Note",
        body: "Written with Bearer token.",
      }),
    });
    expect(writeRes.status).toBe(201);

    const authedDraftRes = await app.request("/api/v1/concepts/internal/secret-draft", {
      headers: { authorization: `Bearer ${writerToken}` },
    });
    expect(authedDraftRes.status).toBe(200);

    const authedActorsRes = await app.request("/api/v1/actors", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(authedActorsRes.status).toBe(200);
    const authedActors = (await authedActorsRes.json()) as {
      actors: { id: string; kind: string; has_token: boolean; created_at: string }[];
    };
    expect(authedActors.actors.find((a) => a.id === "agent:writer")?.has_token).toBe(true);

    const authedInboxRes = await app.request("/api/v1/inbox", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(authedInboxRes.status).toBe(200);

    const authedExportRes = await app.request("/api/v1/export", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(authedExportRes.status).toBe(200);
  });

  it("allows only allow-listed read tools for anonymous MCP HTTP callers and blocks writes/scratch/inbox/export", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken, taskId } = await seedPublicDesk(desk);
    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Invalid token on /mcp fails with HTTP 401
    const badMcpRes = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer ld_bogus_token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "bad-probe", version: "0.1.0" },
        },
      }),
    });
    expect(badMcpRes.status).toBe(401);

    // Anonymous MCP client connects, lists tools, and calls allow-listed read tools
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-mcp", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    const listed = await anonClient.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);

    // Every allow-listed read tool succeeds and redacts properly
    const orient = parseToolJson(
      (await anonClient.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    ) as { actor: string; sections: { path: string }[] };
    expect(orient.actor).toBe("anonymous");
    expect(orient.sections.map((s) => s.path)).not.toContain("internal");

    const search = parseToolJson(
      (await anonClient.callTool({
        name: "search",
        arguments: { query: "unicorn", include_drafts: true },
      })) as ToolCallResult,
    ) as { hits: unknown[] };
    expect(search.hits).toEqual([]);

    const read = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: {
          ids: ["company/pricing", "company/roadmap", "internal/secret-draft"],
          with_backlinks: true,
        },
      })) as ToolCallResult,
    ) as { concepts: { id: string; version: number; backlinks?: string[] }[]; missing: string[] };
    expect(read.missing).toEqual(["internal/secret-draft"]);
    expect(read.concepts.find((c) => c.id === "company/roadmap")?.version).toBe(1);
    expect(read.concepts.find((c) => c.id === "company/pricing")?.backlinks).not.toContain(
      "internal/secret-draft",
    );

    const actors = parseToolJson(
      (await anonClient.callTool({ name: "actors", arguments: {} })) as ToolCallResult,
    ) as { actors: Record<string, unknown>[] };
    for (const a of actors.actors) {
      expect(Object.keys(a).sort()).toEqual(["id", "name"]);
    }

    const conceptList = parseToolJson(
      (await anonClient.callTool({
        name: "concept_list",
        arguments: { status: "draft" },
      })) as ToolCallResult,
    ) as { concepts: unknown[] };
    expect(conceptList.concepts).toEqual([]);

    expect(
      ((await anonClient.callTool({ name: "project_list", arguments: {} })) as ToolCallResult)
        .isError,
    ).not.toBe(true);
    expect(
      ((await anonClient.callTool({ name: "task_list", arguments: {} })) as ToolCallResult).isError,
    ).not.toBe(true);
    expect(
      (
        (await anonClient.callTool({
          name: "history",
          arguments: { id: "company/pricing" },
        })) as ToolCallResult
      ).isError,
    ).not.toBe(true);
    expect(
      (
        (await anonClient.callTool({
          name: "diff",
          arguments: { id: "company/pricing", from: 1, to: 1 },
        })) as ToolCallResult
      ).isError,
    ).not.toBe(true);
    expect(
      ((await anonClient.callTool({ name: "changes", arguments: {} })) as ToolCallResult).isError,
    ).not.toBe(true);
    expect(
      ((await anonClient.callTool({ name: "events", arguments: {} })) as ToolCallResult).isError,
    ).not.toBe(true);

    // Every non-allow-listed tool (plus future/sleeper tools) returns PUBLIC_READ_ONLY
    const deniedTools: [string, Record<string, unknown>][] = [
      ["write", { id: "company/x", type: "Note", body: "hi" }],
      ["project_create", { slug: "x", title: "X", goal: "g" }],
      ["task_create", { title: "X", body: "b" }],
      ["task_claim", {}],
      ["task_update", { id: taskId, comment: "hi" }],
      ["inbox", {}],
      ["scratch", { op: "list" }],
      ["revert", { target: "c-1" }],
      ["tag", { name: "v1" }],
      ["export", {}],
      ["sleep_begin", {}],
      ["future_tool_xyz", {}],
    ];
    for (const [toolName, args] of deniedTools) {
      expect(PUBLIC_READ_TOOLS).not.toContain(toolName);
      const res = (await anonClient.callTool({
        name: toolName,
        arguments: args,
      })) as ToolCallResult;
      expect(res.isError, `Expected anonymous ${toolName} to error`).toBe(true);
      const env = ErrorEnvelopeSchema.parse(parseToolJson(res));
      expect(env.error.code).toBe("PUBLIC_READ_ONLY");
    }

    // Authenticated MCP client with Bearer token can write and use scratch
    const authedTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${writerToken}` } },
    });
    const authedClient = new Client({ name: "authed-mcp", version: "0.1.0" });
    await authedClient.connect(authedTransport);
    cleanups.push(() => authedClient.close());

    const writeRes = (await authedClient.callTool({
      name: "write",
      arguments: { id: "company/mcp-written", type: "Note", body: "Created via token MCP." },
    })) as ToolCallResult;
    expect(writeRes.isError).not.toBe(true);

    const scratchRes = (await authedClient.callTool({
      name: "scratch",
      arguments: { op: "get", key: "api-key-note" },
    })) as ToolCallResult;
    expect(scratchRes.isError).not.toBe(true);
    expect(JSON.stringify(parseToolJson(scratchRes))).toContain("scratch-secret-value-4242");
  });

  it("rate-limits anonymous API/MCP requests with 429 RATE_LIMITED and Retry-After without limiting tokens or static UI", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken } = await seedPublicDesk(desk);

    // Create a minimal static UI directory to verify static assets are never counted
    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-rl-ui-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await writeFile(join(uiDir, "index.html"), "<html><body>OK</body></html>", "utf8");

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 3,
      uiDir,
    });

    // Static UI requests do not consume the anonymous API rate limit
    for (let i = 0; i < 5; i++) {
      const uiRes = await app.request("/");
      expect(uiRes.status).toBe(200);
    }

    // 3 anonymous API requests succeed (even with varying X-Forwarded-For, which is ignored)
    for (let i = 0; i < 3; i++) {
      const res = await app.request("/api/v1/concepts", {
        headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
      });
      expect(res.status).toBe(200);
    }

    // 4th anonymous request returns 429 RATE_LIMITED with Retry-After
    const limitedRes = await app.request("/api/v1/concepts", {
      headers: { "x-forwarded-for": "198.51.100.99" },
    });
    expect(limitedRes.status).toBe(429);
    const retryAfter = Number(limitedRes.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    const limitedBody = ErrorEnvelopeSchema.parse(await limitedRes.json());
    expect(limitedBody.error.code).toBe("RATE_LIMITED");

    // Static UI is STILL unaffected while anonymous API bucket is exhausted
    expect((await app.request("/")).status).toBe(200);

    // Valid Bearer token requests are NEVER rate-limited
    for (let i = 0; i < 5; i++) {
      const authedRes = await app.request("/api/v1/concepts", {
        headers: { authorization: `Bearer ${writerToken}` },
      });
      expect(authedRes.status).toBe(200);
    }

    // Advancing the fake clock past the 60s window resets the anonymous bucket
    clock.advance(60_000);
    expect((await app.request("/api/v1/concepts")).status).toBe(200);

    // Rate limit 0 disables limiting completely
    const unlimitedApp = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 0,
      uiDir: false,
    });
    for (let i = 0; i < 10; i++) {
      expect((await unlimitedApp.request("/api/v1/concepts")).status).toBe(200);
    }
  });

  it("prunes expired buckets in createRateLimiter to keep memory bounded", () => {
    let nowMs = 1_000_000;
    const limiter = createRateLimiter({
      limit: 2,
      windowMs: 60_000,
      now: () => nowMs,
      maxBuckets: 5,
    });

    for (let i = 0; i < 5; i++) {
      expect(limiter.consume(`10.0.0.${i}`).allowed).toBe(true);
    }
    expect(limiter.size).toBe(5);

    // Advance past window -> next consume prunes expired entries
    nowMs += 61_000;
    expect(limiter.consume("10.0.0.99").allowed).toBe(true);
    expect(limiter.size).toBe(1);
  });
});
