import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  GraphHealthOutputSchema,
  GraphHeatOutputSchema,
  GraphLastNightOutputSchema,
  GraphOutputSchema,
  hashActorToken,
  openDatabase,
  PUBLIC_READ_ONLY_MESSAGE,
  PUBLIC_READ_TOOLS,
  type PublicReadToolName,
  TOOL_NAMES,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTOR_HEADER, resolveAuthMode } from "./actor.js";
import { createApp } from "./app.js";
import { MCP_SERVER_VERSION } from "./mcp/server.js";
import { startNodeServer } from "./node-server.js";
import {
  createRateLimiter,
  DEFAULT_PUBLIC_RATE_LIMIT,
  normalizeIpCandidate,
} from "./rate-limit.js";

interface ToolCallResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

function normalizeRowValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64");
  }
  return value;
}

function snapshotDatabase(db: DatabaseSync): Record<string, Record<string, unknown>[]> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_stat%' ORDER BY name",
    )
    .all() as { name: string }[];
  const snapshot: Record<string, Record<string, unknown>[]> = {};
  for (const { name } of tables) {
    const escaped = name.replaceAll('"', '""');
    const stmt = db.prepare(`SELECT * FROM "${escaped}"`);
    stmt.setReadBigInts(true);
    const rows = stmt.all() as Record<string, unknown>[];
    snapshot[name] = rows.map((row) => {
      const normalized: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        normalized[k] = normalizeRowValue(v);
      }
      return normalized;
    });
  }
  return snapshot;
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

  it("does not count anonymous REST and MCP reads toward concept_stats, while token reads count", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken } = await seedPublicDesk(desk);
    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const readsOf = async (id: string): Promise<number> => {
      await desk.flushReadStats();
      const row = await storage.get<{ reads: number }>(
        "SELECT reads FROM concept_stats WHERE concept_id = ?",
        [id],
      );
      return row?.reads ?? 0;
    };
    const before = await readsOf("company/pricing");

    const anonRest = await fetch(`${server.url}/api/v1/concepts/company/pricing`);
    expect(anonRest.status).toBe(200);

    const anonClient = new Client({ name: "anon-mcp", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());
    const anonMcp = (await anonClient.callTool({
      name: "read",
      arguments: { ids: ["company/pricing"] },
    })) as ToolCallResult;
    expect(anonMcp.isError).not.toBe(true);
    expect(await readsOf("company/pricing")).toBe(before);

    const tokenRest = await fetch(`${server.url}/api/v1/concepts/company/pricing`, {
      headers: { authorization: `Bearer ${writerToken}` },
    });
    expect(tokenRest.status).toBe(200);
    expect(await readsOf("company/pricing")).toBe(before + 1);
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

    const deskId = await desk.getDeskId();
    // 1. Health exposes opaque desk_id and never exposes db path (anonymous or authenticated)
    const anonHealthRes = await app.request("/api/v1/health", {
      headers: { host: "public.example.com", "x-forwarded-for": "203.0.113.10" },
    });
    expect(anonHealthRes.status).toBe(200);
    const anonHealth = (await anonHealthRes.json()) as Record<string, unknown>;
    expect(anonHealth).toEqual({
      ok: true,
      desk_id: deskId,
      auth: "public-read",
      version: MCP_SERVER_VERSION,
      local_vault: false,
    });
    expect("db" in anonHealth).toBe(false);
    expect("counts" in anonHealth).toBe(false);
    expect(JSON.stringify(anonHealth)).not.toContain("/var/private/company-lore.db");

    const authedHealthRes = await app.request("/api/v1/health", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(authedHealthRes.status).toBe(200);
    const authedHealth = (await authedHealthRes.json()) as Record<string, unknown>;
    expect(authedHealth).toEqual({
      ok: true,
      desk_id: deskId,
      auth: "public-read",
      version: MCP_SERVER_VERSION,
      local_vault: false,
    });
    expect("db" in authedHealth).toBe(false);
    expect("counts" in authedHealth).toBe(false);
    expect(JSON.stringify(authedHealth)).not.toContain("/var/private/company-lore.db");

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
      ["POST", "/api/v1/tasks/reorder", { task_ids: [taskId] }],
      ["PATCH", `/api/v1/tasks/${taskId}`, { comment: "sneaky" }],
      ["POST", `/api/v1/tasks/${taskId}/handoff`, { action: "release" }],
      ["GET", `/api/v1/tasks/${taskId}/proposal`],
      ["POST", `/api/v1/tasks/${taskId}/propose-closure`, { result: "sneaky" }],
      ["POST", `/api/v1/tasks/${taskId}/approve-closure`, {}],
      ["POST", `/api/v1/tasks/${taskId}/dismiss-closure`, {}],
      ["POST", `/api/v1/tasks/${taskId}/done`, {}],
      ["POST", "/api/v1/scratch", { op: "list" }],
      ["POST", "/api/v1/changes/c-1/revert", {}],
      ["POST", "/api/v1/tags", { name: "v1" }],
      ["POST", "/api/v1/sleeps", {}],
      ["GET", "/api/v1/sleep/brief"],
      ["POST", "/api/v1/sleep/proposals/bulk-approve", {}],
      ["POST", "/api/v1/sleep/proposals/sp-101/approve", {}],
      ["POST", "/api/v1/sleep/proposals/sp-101/reject", {}],
      ["POST", "/api/v1/sleep/proposals/sp-101/revert", {}],
      ["POST", "/api/v1/sleep/run", {}],
      ["POST", "/api/v1/webhooks", { url: "https://93.184.216.34/events" }],
      ["GET", "/api/v1/webhooks"],
      ["GET", "/api/v1/webhooks/wh_missing/deliveries"],
      ["POST", "/api/v1/webhooks/wh_missing/test", {}],
      ["PATCH", "/api/v1/webhooks/wh_missing", { enabled: true }],
      ["DELETE", "/api/v1/webhooks/wh_missing"],
      ["GET", "/api/v1/git-sync"],
      ["PUT", "/api/v1/git-sync", { enabled: true, remote_url: "https://example.com/repo.git" }],
      ["POST", "/api/v1/git-sync/run", {}],
      ["DELETE", "/api/v1/git-sync"],
      ["GET", "/api/v1/acl"],
      ["POST", "/api/v1/acl", { actor: "agent:writer", prefix: "", access: "none" }],
      ["DELETE", "/api/v1/acl/invalid"],
      ["POST", "/api/v1/actors", { id: "agent:anon-created" }],
      ["DELETE", "/api/v1/actors/agent:writer"],
      ["POST", "/api/v1/actors/agent:writer/tokens", {}],
      ["DELETE", "/api/v1/actors/agent:writer/tokens"],
      ["POST", "/api/v1/embed", {}],
      ["GET", "/api/v1/graph/agent-view"],
      ["POST", "/api/v1/graph/health/fix", { action: "archive", id: "company/pricing" }],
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

    // 4b. Vault & sleep/test endpoints fail closed with 403 FORBIDDEN (no-store) by default,
    // and return 403 PUBLIC_READ_ONLY for anonymous callers even when allowLocalVault is enabled
    const vaultDeniedRequests: [string, string, unknown?][] = [
      ["POST", "/api/v1/sleep/test", {}],
      ["GET", "/api/v1/vault/status"],
      ["GET", "/api/v1/vault/credentials"],
      [
        "PUT",
        "/api/v1/vault/credentials/sleep_llm",
        { provider: "ollama", base_url: "http://localhost:11434/v1", model: "llama3.1" },
      ],
      ["DELETE", "/api/v1/vault/credentials/sleep_llm"],
      ["DELETE", "/api/v1/vault/credentials/webhook/vwh_missing"],
      ["POST", "/api/v1/vault/credentials/embeddings_api/test", {}],
      ["POST", "/api/v1/vault/credentials/webhook/vwh_missing/test", {}],
      ["POST", "/api/v1/vault/models", { purpose: "sleep", provider: "ollama" }],
    ];
    const appWithVault = createApp({
      desk,
      dbPath: "/var/private/company-lore.db",
      authMode: "public-read",
      allowLocalVault: true,
    });
    for (const [method, path, body] of vaultDeniedRequests) {
      const headers: Record<string, string> = { [ACTOR_HEADER]: "human:owner" };
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      // With default allowLocalVault: false, unsafe anonymous requests are blocked by public-read
      // middleware (403 PUBLIC_READ_ONLY) and GET requests fail closed (403 FORBIDDEN), both with no-store.
      const resDisabled = await app.request(path, init);
      expect(resDisabled.status, `${method} ${path} disabled should return 403`).toBe(403);
      expect(resDisabled.headers.get("cache-control")).toBe("no-store");
      const expectedAnonDisabledCode = method === "GET" ? "FORBIDDEN" : "PUBLIC_READ_ONLY";
      expect(ErrorEnvelopeSchema.parse(await resDisabled.json()).error.code).toBe(
        expectedAnonDisabledCode,
      );

      // Even an authenticated owner token gets 403 FORBIDDEN + no-store when allowLocalVault is false.
      const authedDisabled = await app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${ownerToken}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(authedDisabled.status, `${method} ${path} authed disabled should return 403`).toBe(
        403,
      );
      expect(authedDisabled.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await authedDisabled.json()).error.code).toBe("FORBIDDEN");

      // With allowLocalVault: true, anonymous callers still get 403 PUBLIC_READ_ONLY + no-store.
      const resEnabled = await appWithVault.request(path, init);
      expect(resEnabled.status, `${method} ${path} anon should return 403`).toBe(403);
      expect(resEnabled.headers.get("cache-control")).toBe("no-store");
      const parsedEnabled = ErrorEnvelopeSchema.parse(await resEnabled.json());
      expect(parsedEnabled.error.code).toBe("PUBLIC_READ_ONLY");
      expect(parsedEnabled.error.message).toBe(PUBLIC_READ_ONLY_MESSAGE);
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
      waiting_on: unknown[];
      recent_changes: { id: string; title: string }[];
    };
    expect(orient.actor).toBe("anonymous");
    expect(orient.my_open_tasks).toEqual([]);
    expect(orient.waiting_on).toEqual([]);
    expect("sleep_brief" in orient).toBe(false);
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

    // actors redacted strictly to { id, name } without any acl field
    const actorsRes = await app.request("/api/v1/actors");
    expect(actorsRes.status).toBe(200);
    const actorsBody = (await actorsRes.json()) as {
      actors: Record<string, unknown>[];
      acl?: unknown;
    };
    expect("acl" in actorsBody).toBe(false);
    expect(actorsBody.actors.length).toBeGreaterThanOrEqual(2);
    for (const actor of actorsBody.actors) {
      expect(Object.keys(actor).sort()).toEqual(["id", "name"]);
    }
    expect(actorsBody.actors).toContainEqual({ id: "agent:writer", name: "Writer Bot" });
    expect(JSON.stringify(actorsBody)).not.toContain(writerToken);

    // projects & tasks readable (including paginated GET /api/v1/tasks and single GET /api/v1/tasks/{id})
    expect((await app.request("/api/v1/projects")).status).toBe(200);
    const anonTasksRes = await app.request("/api/v1/tasks?limit=1");
    expect(anonTasksRes.status).toBe(200);
    const anonTasksBody = (await anonTasksRes.json()) as {
      tasks: Record<string, unknown>[];
      total: number;
      has_more: boolean;
      next_cursor?: string;
    };
    expect(anonTasksBody.total).toBe(1);
    expect(anonTasksBody.has_more).toBe(false);
    expect(anonTasksBody.next_cursor).toBeUndefined();
    expect(anonTasksBody.tasks).toHaveLength(1);
    expect((await app.request("/api/v1/tasks?cursor=invalid")).status).toBe(400);

    const anonTaskSingleRes = await app.request(`/api/v1/tasks/${taskId}`);
    expect(anonTaskSingleRes.status).toBe(200);
    const anonTaskSingle = (await anonTaskSingleRes.json()) as Record<string, unknown>;
    expect(anonTaskSingle.id).toBe(taskId);
    expect("proposed_closure" in anonTaskSingle).toBe(false);
    expect("latest_comment" in anonTaskSingle).toBe(false);
    expect("comment_count" in anonTaskSingle).toBe(false);
    expect((await app.request("/api/v1/tasks/tasks/t-aaaaaa")).status).toBe(404);
    expect((await app.request("/api/v1/agents/coordination")).status).toBe(200);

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
    ) as { actor: string; sections: { path: string }[]; waiting_on: unknown[] };
    expect(orient.actor).toBe("anonymous");
    expect(orient.waiting_on).toEqual([]);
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
    ) as { actors: Record<string, unknown>[]; acl?: unknown };
    expect("acl" in actors).toBe(false);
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
      ["task_handoff", { id: taskId, action: "release" }],
      ["task_propose_done", { id: taskId, result: "hi" }],
      ["task_reorder", { task_ids: [taskId] }],
      ["inbox", {}],
      ["scratch", { op: "list" }],
      ["revert", { target: "c-1" }],
      ["tag", { name: "v1" }],
      ["export", {}],
      ["sleep_review", { action: "list" }],
      ["okf_import", { files: [{ path: "notes/x.md", content: "# x" }] }],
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

  it("rate-limits anonymous API/MCP requests with 429 RATE_LIMITED and Retry-After without limiting tokens, health, or static UI", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken } = await seedPublicDesk(desk);

    // Create a minimal static UI directory to verify static assets are never counted
    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-rl-ui-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await writeFile(join(uiDir, "index.html"), "<html><body>OK</body></html>", "utf8");
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "assets", "app.js"), "console.log('ok');", "utf8");

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 3,
      uiDir,
    });

    // Static UI requests (HTML and /assets/*) do not consume the anonymous API rate limit
    for (let i = 0; i < 5; i++) {
      expect((await app.request("/")).status).toBe(200);
      expect((await app.request("/assets/app.js")).status).toBe(200);
    }

    // Many anonymous /api/v1/health requests never 429 and do not consume the API bucket
    const rateLimitDeskId = await desk.getDeskId();
    for (let i = 0; i < 10; i++) {
      const healthRes = await app.request("/api/v1/health");
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        desk_id: rateLimitDeskId,
        auth: "public-read",
        version: MCP_SERVER_VERSION,
        local_vault: false,
      });
    }
    expect((await app.request("/api/v1/health", { method: "HEAD" })).status).toBe(200);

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

    // /api/v1/health and static UI assets are STILL unaffected while anonymous API bucket is exhausted
    for (let i = 0; i < 5; i++) {
      const healthRes = await app.request("/api/v1/health");
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        desk_id: rateLimitDeskId,
        auth: "public-read",
        version: MCP_SERVER_VERSION,
        local_vault: false,
      });
    }
    expect((await app.request("/")).status).toBe(200);
    expect((await app.request("/assets/app.js")).status).toBe(200);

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

  it("defaults anonymous public rate limit to 600 requests/min on the server", async () => {
    expect(DEFAULT_PUBLIC_RATE_LIMIT).toBe(600);

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await seedPublicDesk(desk);

    const defaultApp = createApp({
      desk,
      authMode: "public-read",
      uiDir: false,
    });

    for (let i = 0; i < 600; i++) {
      const res = await defaultApp.request("/api/v1/actors");
      expect(res.status).toBe(200);
    }

    const overLimit = await defaultApp.request("/api/v1/actors");
    expect(overLimit.status).toBe(429);
    const body = ErrorEnvelopeSchema.parse(await overLimit.json());
    expect(body.error.code).toBe("RATE_LIMITED");

    // Health stays 200 even after hitting the default 600 rpm limit
    expect((await defaultApp.request("/api/v1/health")).status).toBe(200);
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

  it("never leaks draft, scratch, inbox, or token markers across any anonymous REST GET route or MCP allow-list tool", async () => {
    const clock = createFakeClock("2026-12-16T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const writer = await desk.actors.addActor("agent:writer", {
      name: "Writer Bot",
      withToken: true,
    });
    const owner = await desk.actors.addActor("human:owner", {
      name: "Desk Owner",
      withToken: true,
    });
    const writerToken = writer.token as string;
    const ownerToken = owner.token as string;
    const writerTokenHash = hashActorToken(writerToken);
    const ownerTokenHash = hashActorToken(ownerToken);

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { enabled: false },
    });
    cleanups.push(() => server.close());

    const authedFetch = (token: string, path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      if (init.body !== undefined && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      return fetch(`${server.url}${path}`, { ...init, headers });
    };

    // Unique markers for every hidden/private data class
    const DRAFT_FOLDER = "secretvaultfolder91";
    const DRAFT_SLUG = "draftconceptid92";
    const DRAFT_ID = `${DRAFT_FOLDER}/${DRAFT_SLUG}`;
    const DRAFT_TITLE = "SecretDraftTitleMarker93";
    const DRAFT_BODY = "SecretDraftBodyMarker94";
    const DRAFT_ONLY_LOG = "DraftOnlyChangeLogMarker95";

    const PENDING_DRAFT_TITLE = "PendingDraftTitleMarker96";
    const PENDING_DRAFT_BODY = "PendingDraftBodyMarker97";
    const PENDING_DRAFT_LOG = "PendingDraftChangeLogMarker98";

    const PRE_PUBLISH_DRAFT_TITLE = "DraftBeforePublishTitle99";
    const PRE_PUBLISH_DRAFT_BODY = "DraftBeforePublishBody100";
    const PRE_PUBLISH_DRAFT_LOG = "DraftBeforePublishLog101";

    const MIXED_CHANGE_LOG = `MixedChangeLogMarker102 touching ${DRAFT_ID} and ${DRAFT_TITLE}`;
    const SCRATCH_AGENT_KEY = "scratch-key-marker103";
    const SCRATCH_AGENT_VAL = "ScratchValueMarker104";
    const SCRATCH_TASK_KEY = "task-scratch-key-marker105";
    const SCRATCH_TASK_VAL = "TaskScratchValueMarker106";
    const INBOX_COMMENT = "InboxCommentMarker107 handoff to owner";
    const WEBHOOK_URL_MARKER = "webhook-target-marker108";
    const WEBHOOK_SECRET_MARKER = "whsec_WebhookSecretMarker109";
    const ACL_PREFIX_MARKER = "acl-secret-prefix-marker110/";

    // 1. Seed published concepts via token-authenticated REST API
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/company/pricing", {
          method: "PUT",
          body: JSON.stringify({
            type: "Policy",
            title: "Pricing Policy",
            body: "Public pricing policy v1.",
            status: "published",
            log: "publish pricing v1",
          }),
        })
      ).status,
    ).toBe(201);

    // 2. Seed draft-only concept with unique markers in folder, id, title, body, and log
    expect(
      (
        await authedFetch(writerToken, `/api/v1/concepts/${DRAFT_ID}`, {
          method: "PUT",
          body: JSON.stringify({
            type: "Note",
            title: DRAFT_TITLE,
            body: `${DRAFT_BODY} referencing [Pricing](../company/pricing.md).`,
            status: "draft",
            log: DRAFT_ONLY_LOG,
          }),
        })
      ).status,
    ).toBe(201);

    // 3. Seed published concept with a pending draft revision (v1 published -> v2 draft)
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/company/handbook", {
          method: "PUT",
          body: JSON.stringify({
            type: "Guide",
            title: "Public Handbook v1",
            body: "Public handbook baseline alpha.",
            status: "published",
            log: "publish handbook v1",
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/company/handbook", {
          method: "PUT",
          body: JSON.stringify({
            type: "Guide",
            title: PENDING_DRAFT_TITLE,
            body: PENDING_DRAFT_BODY,
            status: "draft",
            expected_version: 1,
            log: PENDING_DRAFT_LOG,
          }),
        })
      ).status,
    ).toBe(200);

    // 4. Seed draft-then-published concept (tests draft publish event + hidden v1 history/diff)
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/company/release-notes", {
          method: "PUT",
          body: JSON.stringify({
            type: "Note",
            title: PRE_PUBLISH_DRAFT_TITLE,
            body: PRE_PUBLISH_DRAFT_BODY,
            status: "draft",
            log: PRE_PUBLISH_DRAFT_LOG,
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await authedFetch(ownerToken, "/api/v1/concepts/company/release-notes", {
          method: "PUT",
          body: JSON.stringify({
            type: "Note",
            title: "Public Release Notes",
            body: "Official public release notes.",
            status: "published",
            expected_version: 1,
            log: "publish release notes v2",
          }),
        })
      ).status,
    ).toBe(200);

    // 5. Seed a single atomic mixed change touching BOTH a published concept and a draft concept
    const mixedBatch = await desk.changes.writeBatch(
      "agent:writer",
      [
        {
          id: "company/pricing",
          type: "Policy",
          title: "Pricing Policy",
          body: "Public pricing policy v2 with updated terms.",
          status: "published",
          expected_version: 1,
        },
        {
          id: DRAFT_ID,
          type: "Note",
          title: DRAFT_TITLE,
          body: `${DRAFT_BODY} revised in mixed change.`,
          status: "draft",
          expected_version: 1,
        },
      ],
      { log: MIXED_CHANGE_LOG },
    );
    const mixedChangeId = mixedBatch.change as string;
    expect(mixedChangeId).toMatch(/^c-\d+$/);

    // 6. Seed project and a task referencing the draft (body link, title, refs) + inbox comment + scratch
    expect(
      (
        await authedFetch(ownerToken, "/api/v1/projects", {
          method: "POST",
          body: JSON.stringify({
            slug: "launch-ops",
            title: "Launch Ops",
            goal: "Coordinate public launch.",
            owner: "human:owner",
          }),
        })
      ).status,
    ).toBe(201);

    const taskCreateRes = await authedFetch(writerToken, "/api/v1/tasks", {
      method: "POST",
      body: JSON.stringify({
        title: `Review launch doc ${DRAFT_ID}`,
        body: `Check [Draft Spec](../${DRAFT_ID}.md), [[${DRAFT_ID}|Wiki Draft]], [[${DRAFT_ID}]] and ${DRAFT_ID} before launch.`,
        project: "projects/launch-ops",
        assignee: "human:owner",
        priority: 1,
        refs: [
          { type: "doc", url: `/concepts/${DRAFT_ID}`, name: DRAFT_TITLE },
          { type: "pr", url: "https://github.com/example/loredesk/pull/42", name: "Public PR #42" },
        ],
      }),
    });
    expect(taskCreateRes.status).toBe(201);
    const draftRefTaskId = ((await taskCreateRes.json()) as { id: string }).id;

    // Create v2 of the task (add another ref) + post an inbox comment handoff to human:owner
    expect(
      (
        await authedFetch(writerToken, `/api/v1/tasks/${draftRefTaskId}`, {
          method: "PATCH",
          body: JSON.stringify({
            comment: INBOX_COMMENT,
            refs_add: [{ type: "branch", name: "feat/public-launch" }],
          }),
        })
      ).status,
    ).toBe(200);

    // Seed agent-scoped and task-scoped scratch via token-authenticated API
    expect(
      (
        await authedFetch(writerToken, "/api/v1/scratch", {
          method: "POST",
          body: JSON.stringify({
            op: "set",
            key: SCRATCH_AGENT_KEY,
            value: { secret: SCRATCH_AGENT_VAL },
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await authedFetch(writerToken, "/api/v1/scratch", {
          method: "POST",
          body: JSON.stringify({
            op: "set",
            task: draftRefTaskId,
            key: SCRATCH_TASK_KEY,
            value: { note: SCRATCH_TASK_VAL },
          }),
        })
      ).status,
    ).toBe(200);

    // Seed a webhook registration via human token (must never be exposed anonymously)
    expect(
      (
        await authedFetch(ownerToken, "/api/v1/webhooks", {
          method: "POST",
          body: JSON.stringify({
            url: `https://93.184.216.34/${WEBHOOK_URL_MARKER}`,
            secret: WEBHOOK_SECRET_MARKER,
          }),
        })
      ).status,
    ).toBe(201);

    // Seed an ACL rule (must never be exposed anonymously on GET /api/v1/acl or actors)
    await desk.acl.set("agent:writer", ACL_PREFIX_MARKER, "none");

    // 6b. Seed a published concept under a separate folder containing UI-route, folder-relative,
    // image, autolink, titled, and code-block references to DRAFT_ID for table-driven audit.
    const refMatrixBody = [
      `Folder-relative [Rel Draft](${DRAFT_ID}.md) and UI [UI Draft](/concepts/${DRAFT_ID}?as_of=c-1#top) and encoded [Enc](/concepts/${encodeURIComponent(DRAFT_ID)}).`,
      `Image ![Diagram](../${DRAFT_ID}.md), autolink <../${DRAFT_ID}.md>, titled [Titled](../${DRAFT_ID}.md "secret"), wiki [[/concepts/${DRAFT_ID}|UI Wiki]] and [[/concepts/${DRAFT_ID}]].`,
      `Inline code: \`[in](../${DRAFT_ID}.md) [[${DRAFT_ID}|W]] ${DRAFT_ID}\`.`,
      "",
      "```md",
      `[fenced](../${DRAFT_ID}.md) and [fenced ui](/concepts/${DRAFT_ID})`,
      `[[${DRAFT_ID}]] and ${DRAFT_ID}`,
      "```",
      "",
      `    [indented](../${DRAFT_ID}.md) and [[${DRAFT_ID}|Ind]] and ${DRAFT_ID}`,
    ].join("\n");
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/knowledge/ref-matrix", {
          method: "PUT",
          body: JSON.stringify({
            type: "Guide",
            title: "Reference Matrix",
            body: refMatrixBody,
            status: "published",
            log: "publish reference matrix",
          }),
        })
      ).status,
    ).toBe(201);

    // 6c. Seed published concepts in docs/ and at bundle root containing relative UI/API route links
    // (including ../api/v1/concepts/<draft>, ../concepts/<draft>, ./concepts/<draft>, bare route
    // forms, percent-encoding, query/fragment, and /history & /diff suffixes) to DRAFT_ID.
    const relRouteVariantsBody = [
      `Relative routes: [relapi](../api/v1/concepts/${DRAFT_ID}), [relapi-enc](../api/v1/concepts/${encodeURIComponent(DRAFT_ID)}?as_of=c-1#top), [relapi-hist](../api/v1/concepts/${DRAFT_ID}/history), [relapi-diff](../api/v1/concepts/${DRAFT_ID}/diff?from=1&to=2).`,
      `More relative routes: [relui](../concepts/${DRAFT_ID}), [bareui](concepts/${DRAFT_ID}), [bareapi](api/v1/concepts/${DRAFT_ID}).`,
      `Plain relative API route in code: \`const u = "../api/v1/concepts/${DRAFT_ID}";\`.`,
      "Public link: [Pricing](../company/pricing.md).",
    ].join("\n");
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/docs/variants", {
          method: "PUT",
          body: JSON.stringify({
            type: "Guide",
            title: "Relative Route Variants",
            body: relRouteVariantsBody,
            status: "published",
            log: "publish relative route variants",
          }),
        })
      ).status,
    ).toBe(201);

    const rootVariantsBody = [
      `Root relative routes: [dotui](./concepts/${DRAFT_ID}), [dotapi](./api/v1/concepts/${DRAFT_ID}?as_of=c-1), [bareui](concepts/${DRAFT_ID}), [bareapi](api/v1/concepts/${DRAFT_ID}/history).`,
      "Public link: [Pricing](company/pricing.md).",
    ].join("\n");
    expect(
      (
        await authedFetch(writerToken, "/api/v1/concepts/root-variants", {
          method: "PUT",
          body: JSON.stringify({
            type: "Guide",
            title: "Root Relative Route Variants",
            body: rootVariantsBody,
            status: "published",
            log: "publish root relative route variants",
          }),
        })
      ).status,
    ).toBe(201);

    // Record latest change id for as_of queries
    const authedChanges = (await (
      await authedFetch(ownerToken, "/api/v1/changes?limit=50")
    ).json()) as { changes: { id: string }[] };
    const latestChangeId = authedChanges.changes[0]?.id as string;

    // Sanity-check: confirm token-authenticated reads DO see these markers (so the test genuinely catches leaks)
    expect(await (await authedFetch(ownerToken, `/api/v1/concepts/${DRAFT_ID}`)).text()).toContain(
      DRAFT_BODY,
    );
    expect(
      await (
        await authedFetch(ownerToken, "/api/v1/concepts/company/handbook?view=history")
      ).text(),
    ).toContain(PENDING_DRAFT_TITLE);
    expect(await (await authedFetch(ownerToken, "/api/v1/changes")).text()).toContain(
      MIXED_CHANGE_LOG,
    );
    expect(await (await authedFetch(ownerToken, "/api/v1/inbox")).text()).toContain(INBOX_COMMENT);
    expect(await (await authedFetch(ownerToken, "/api/v1/events")).text()).toContain(INBOX_COMMENT);
    expect(
      await (
        await authedFetch(writerToken, "/api/v1/scratch", {
          method: "POST",
          body: JSON.stringify({ op: "get", key: SCRATCH_AGENT_KEY }),
        })
      ).text(),
    ).toContain(SCRATCH_AGENT_VAL);
    expect(await (await authedFetch(ownerToken, "/api/v1/tasks")).text()).toContain(DRAFT_ID);
    const authedVariants = (await (
      await authedFetch(ownerToken, "/api/v1/concepts/docs/variants")
    ).json()) as { links: string[] };
    expect(authedVariants.links).toContain(`api/v1/concepts/${DRAFT_ID}`);
    expect(authedVariants.links).toContain(`concepts/${DRAFT_ID}`);

    // Every secret marker that must NEVER appear in any anonymous 200 response
    const ALL_SECRET_MARKERS = [
      DRAFT_FOLDER,
      DRAFT_SLUG,
      DRAFT_ID,
      DRAFT_TITLE,
      DRAFT_BODY,
      DRAFT_ONLY_LOG,
      PENDING_DRAFT_TITLE,
      PENDING_DRAFT_BODY,
      PENDING_DRAFT_LOG,
      PRE_PUBLISH_DRAFT_TITLE,
      PRE_PUBLISH_DRAFT_BODY,
      PRE_PUBLISH_DRAFT_LOG,
      "MixedChangeLogMarker102",
      SCRATCH_AGENT_KEY,
      SCRATCH_AGENT_VAL,
      SCRATCH_TASK_KEY,
      SCRATCH_TASK_VAL,
      INBOX_COMMENT,
      WEBHOOK_URL_MARKER,
      WEBHOOK_SECRET_MARKER,
      ACL_PREFIX_MARKER,
      writerToken,
      ownerToken,
      writerTokenHash,
      ownerTokenHash,
    ];
    // For 404/missing responses that echo the caller's own queried draft id, none of the
    // non-id secret markers (title, body, logs, scratch, inbox, tokens/hashes) may appear.
    const NON_ECHOED_SECRET_MARKERS = ALL_SECRET_MARKERS.filter(
      (m) => m !== DRAFT_FOLDER && m !== DRAFT_SLUG && m !== DRAFT_ID,
    );

    const assertNoMarkers = (label: string, text: string, markers: readonly string[]) => {
      for (const marker of markers) {
        expect(text, `${label} leaked marker '${marker}'`).not.toContain(marker);
      }
    };

    // Canonical list of all REST GET routes in Loredesk (allow-listed + explicitly denied)
    const ALL_REST_GET_ROUTE_KEYS = [
      "health",
      "openapi",
      "orient",
      "search",
      "concepts",
      "concepts/{id}",
      "concepts/{id}?view=history",
      "concepts/{id}?view=diff",
      "projects",
      "projects/{id}/roadmap",
      "tasks",
      "tasks/{id}",
      "tasks/proposal",
      "agents/coordination",
      "changes",
      "events",
      "actors",
      "graph",
      "graph/last-night",
      "graph/health",
      "graph/agent-view",
      "graph/heat",
      "inbox",
      "export",
      "webhooks",
      "webhooks/deliveries",
      "git-sync",
      "acl",
      "vault/status",
      "vault/credentials",
      "system/update",
      "public-pages/index",
      "public-pages/concept",
      "public-pages/og-image",
      "public-pages/sitemap",
      "public-pages/robots",
    ] as const;
    type RestGetRouteKey = (typeof ALL_REST_GET_ROUTE_KEYS)[number];

    interface RestLeakCase {
      route: RestGetRouteKey;
      path: string;
      expectedStatus: number;
      /** True only when the path itself embeds DRAFT_ID and the error/missing payload echoes the caller's path. */
      echoesRequestedDraftId?: boolean;
    }

    const restCases: RestLeakCase[] = [
      { route: "health", path: "/api/v1/health", expectedStatus: 200 },
      { route: "openapi", path: "/api/v1/openapi.json", expectedStatus: 200 },
      { route: "orient", path: "/api/v1/orient", expectedStatus: 200 },
      { route: "orient", path: "/api/v1/orient?include_types=true", expectedStatus: 200 },
      // search variations
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(DRAFT_BODY)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?paginate=true&q=${encodeURIComponent(DRAFT_BODY)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?paginate=true&q=${encodeURIComponent(DRAFT_TITLE)}&status=draft`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?paginate=true&q=${encodeURIComponent(PENDING_DRAFT_BODY)}&sort=title&limit=25&offset=0`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(DRAFT_TITLE)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(DRAFT_SLUG)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(PENDING_DRAFT_BODY)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(PRE_PUBLISH_DRAFT_BODY)}&as_of=${latestChangeId}`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(INBOX_COMMENT)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=${encodeURIComponent(SCRATCH_AGENT_VAL)}&include_drafts=true`,
        expectedStatus: 200,
      },
      {
        route: "search",
        path: "/api/v1/search?q=launch&include_drafts=true",
        expectedStatus: 200,
      },
      {
        route: "search",
        path: `/api/v1/search?q=handbook&as_of=${latestChangeId}`,
        expectedStatus: 200,
      },
      // concepts list variations
      { route: "concepts", path: "/api/v1/concepts", expectedStatus: 200 },
      {
        route: "concepts",
        path: "/api/v1/concepts?paginate=true&sort=updated&limit=25&offset=0",
        expectedStatus: 200,
      },
      {
        route: "concepts",
        path: "/api/v1/concepts?paginate=true&sort=title&limit=25&offset=0",
        expectedStatus: 200,
      },
      {
        route: "concepts",
        path: "/api/v1/concepts?paginate=true&sort=reads&limit=25&offset=0",
        expectedStatus: 200,
      },
      { route: "concepts", path: "/api/v1/concepts?status=draft", expectedStatus: 200 },
      {
        route: "concepts",
        path: "/api/v1/concepts?paginate=true&status=draft",
        expectedStatus: 200,
      },
      {
        route: "concepts",
        path: "/api/v1/concepts?paginate=true&status=archived",
        expectedStatus: 200,
      },
      { route: "concepts", path: "/api/v1/concepts?include_archived=true", expectedStatus: 200 },
      {
        route: "concepts",
        path: `/api/v1/concepts?under=${encodeURIComponent(DRAFT_FOLDER)}`,
        expectedStatus: 200,
      },
      // concept read variations (published, pending draft fallback, draft-then-published, task referencing draft, draft-only)
      {
        route: "concepts/{id}",
        path: "/api/v1/concepts/company/pricing?with_backlinks=true",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: "/api/v1/concepts/company/handbook?with_backlinks=true",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: `/api/v1/concepts/company/handbook?as_of=${latestChangeId}&with_backlinks=true`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: "/api/v1/concepts/company/release-notes",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: `/api/v1/concepts/${draftRefTaskId}?with_backlinks=true`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: "/api/v1/concepts/knowledge/ref-matrix?with_backlinks=true",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: `/api/v1/concepts/knowledge/ref-matrix?as_of=${latestChangeId}&with_backlinks=true`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: "/api/v1/concepts/docs/variants?with_backlinks=true",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: `/api/v1/concepts/docs/variants?as_of=${latestChangeId}&with_backlinks=true`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: "/api/v1/concepts/root-variants?with_backlinks=true",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: `/api/v1/concepts/root-variants?as_of=${latestChangeId}&with_backlinks=true`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}",
        path: `/api/v1/concepts/${DRAFT_ID}`,
        expectedStatus: 404,
        echoesRequestedDraftId: true,
      },
      // history variations
      {
        route: "concepts/{id}?view=history",
        path: "/api/v1/concepts/company/handbook?view=history",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=history",
        path: "/api/v1/concepts/company/handbook/history",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=history",
        path: "/api/v1/concepts/company/pricing?view=history",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=history",
        path: "/api/v1/concepts/company/release-notes?view=history",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=history",
        path: `/api/v1/concepts/${draftRefTaskId}?view=history`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=history",
        path: `/api/v1/concepts/${DRAFT_ID}?view=history`,
        expectedStatus: 404,
        echoesRequestedDraftId: true,
      },
      // diff variations
      {
        route: "concepts/{id}?view=diff",
        path: "/api/v1/concepts/company/pricing?view=diff&from=1&to=2",
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=diff",
        path: `/api/v1/concepts/${draftRefTaskId}?view=diff&from=1&to=2`,
        expectedStatus: 200,
      },
      {
        route: "concepts/{id}?view=diff",
        path: "/api/v1/concepts/company/handbook?view=diff&from=1&to=2",
        expectedStatus: 404,
      },
      {
        route: "concepts/{id}?view=diff",
        path: "/api/v1/concepts/company/handbook/diff?from=1&to=2",
        expectedStatus: 404,
      },
      {
        route: "concepts/{id}?view=diff",
        path: "/api/v1/concepts/company/release-notes?view=diff&from=1&to=2",
        expectedStatus: 404,
      },
      {
        route: "concepts/{id}?view=diff",
        path: `/api/v1/concepts/${DRAFT_ID}?view=diff&from=1&to=1`,
        expectedStatus: 404,
        echoesRequestedDraftId: true,
      },
      // projects & tasks
      { route: "projects", path: "/api/v1/projects", expectedStatus: 200 },
      {
        route: "projects/{id}/roadmap",
        path: "/api/v1/projects/projects/launch-ops/roadmap",
        expectedStatus: 200,
      },
      {
        route: "projects/{id}/roadmap",
        path: "/api/v1/projects/launch-ops/roadmap",
        expectedStatus: 200,
      },
      { route: "tasks", path: "/api/v1/tasks", expectedStatus: 200 },
      { route: "tasks", path: "/api/v1/tasks?assignee=human:owner", expectedStatus: 200 },
      { route: "tasks", path: "/api/v1/tasks?limit=1&offset=0", expectedStatus: 200 },
      { route: "tasks/{id}", path: `/api/v1/tasks/${draftRefTaskId}`, expectedStatus: 200 },
      { route: "tasks/{id}", path: "/api/v1/tasks/tasks/t-aaaaaa", expectedStatus: 404 },
      { route: "agents/coordination", path: "/api/v1/agents/coordination", expectedStatus: 200 },
      {
        route: "agents/coordination",
        path: "/api/v1/agents/coordination?stale_after_hours=1&project=launch-ops",
        expectedStatus: 200,
      },
      // changes & events
      { route: "changes", path: "/api/v1/changes?limit=200", expectedStatus: 200 },
      { route: "changes", path: "/api/v1/changes?kind=write", expectedStatus: 200 },
      { route: "events", path: "/api/v1/events?limit=200", expectedStatus: 200 },
      {
        route: "events",
        path: `/api/v1/events?concept_id=${encodeURIComponent(draftRefTaskId)}`,
        expectedStatus: 200,
      },
      {
        route: "events",
        path: "/api/v1/events?concept_id=company/release-notes",
        expectedStatus: 200,
      },
      {
        route: "events",
        path: `/api/v1/events?concept_id=${encodeURIComponent(DRAFT_ID)}`,
        expectedStatus: 200,
      },
      { route: "events", path: "/api/v1/events?kind=task.commented", expectedStatus: 200 },
      { route: "events", path: "/api/v1/events?kind=concept.status_changed", expectedStatus: 200 },
      // actors & graph
      { route: "actors", path: "/api/v1/actors", expectedStatus: 200 },
      { route: "graph", path: "/api/v1/graph", expectedStatus: 200 },
      { route: "graph", path: "/api/v1/graph?include_archived=true", expectedStatus: 200 },
      { route: "graph", path: `/api/v1/graph?as_of=${latestChangeId}`, expectedStatus: 200 },
      { route: "graph", path: "/api/v1/graph?center=company/pricing&depth=3", expectedStatus: 200 },
      {
        route: "graph",
        path: `/api/v1/graph?center=${encodeURIComponent(DRAFT_ID)}`,
        expectedStatus: 404,
        echoesRequestedDraftId: true,
      },
      { route: "graph/last-night", path: "/api/v1/graph/last-night", expectedStatus: 200 },
      {
        route: "graph/last-night",
        path: "/api/v1/graph/last-night?include_archived=true",
        expectedStatus: 200,
      },
      { route: "graph/health", path: "/api/v1/graph/health", expectedStatus: 200 },
      {
        route: "graph/health",
        path: "/api/v1/graph/health?include_archived=true",
        expectedStatus: 200,
      },
      { route: "graph/heat", path: "/api/v1/graph/heat", expectedStatus: 200 },
      { route: "graph/heat", path: "/api/v1/graph/heat?window=all", expectedStatus: 200 },
      // explicitly denied GET routes
      {
        route: "tasks/proposal",
        path: `/api/v1/tasks/${draftRefTaskId}/proposal`,
        expectedStatus: 403,
      },
      { route: "tasks", path: "/api/v1/tasks?has_proposal=true", expectedStatus: 200 },
      { route: "graph/agent-view", path: "/api/v1/graph/agent-view", expectedStatus: 403 },
      { route: "inbox", path: "/api/v1/inbox", expectedStatus: 403 },
      { route: "export", path: "/api/v1/export", expectedStatus: 403 },
      { route: "export", path: "/api/v1/export?include_drafts=true", expectedStatus: 403 },
      { route: "webhooks", path: "/api/v1/webhooks", expectedStatus: 403 },
      {
        route: "webhooks/deliveries",
        path: "/api/v1/webhooks/wh_missing/deliveries",
        expectedStatus: 403,
      },
      { route: "git-sync", path: "/api/v1/git-sync", expectedStatus: 403 },
      { route: "acl", path: "/api/v1/acl", expectedStatus: 403 },
      { route: "vault/status", path: "/api/v1/vault/status", expectedStatus: 403 },
      { route: "vault/credentials", path: "/api/v1/vault/credentials", expectedStatus: 403 },
      { route: "system/update", path: "/api/system/update", expectedStatus: 403 },
      // public pages, og-image, sitemap, robots
      { route: "public-pages/index", path: "/p", expectedStatus: 200 },
      { route: "public-pages/index", path: "/p/", expectedStatus: 200 },
      { route: "public-pages/concept", path: "/p/company/pricing", expectedStatus: 200 },
      { route: "public-pages/concept", path: "/p/company/handbook", expectedStatus: 200 },
      { route: "public-pages/concept", path: "/p/company/release-notes", expectedStatus: 200 },
      { route: "public-pages/concept", path: "/p/knowledge/ref-matrix", expectedStatus: 200 },
      { route: "public-pages/concept", path: "/p/docs/variants", expectedStatus: 200 },
      { route: "public-pages/concept", path: "/p/root-variants", expectedStatus: 200 },
      { route: "public-pages/concept", path: `/p/${DRAFT_ID}`, expectedStatus: 404 },
      { route: "public-pages/concept", path: `/p/${draftRefTaskId}`, expectedStatus: 404 },
      { route: "public-pages/concept", path: "/p/projects/launch-ops", expectedStatus: 404 },
      { route: "public-pages/og-image", path: "/p/og-image.png", expectedStatus: 200 },
      { route: "public-pages/sitemap", path: "/sitemap.xml", expectedStatus: 200 },
      { route: "public-pages/robots", path: "/robots.txt", expectedStatus: 200 },
    ];

    // Sanity check: table must cover every REST GET route in the canonical list
    expect(new Set(restCases.map((c) => c.route))).toEqual(new Set(ALL_REST_GET_ROUTE_KEYS));

    const serverDeskId = await server.desk.getDeskId();
    for (const tc of restCases) {
      const res = await fetch(`${server.url}${tc.path}`);
      expect(res.status, `GET ${tc.path}`).toBe(tc.expectedStatus);
      const bodyText = await res.text();
      assertNoMarkers(
        `REST GET ${tc.path}`,
        bodyText,
        tc.echoesRequestedDraftId ? NON_ECHOED_SECRET_MARKERS : ALL_SECRET_MARKERS,
      );
      if (tc.route === "health") {
        const parsedHealth = JSON.parse(bodyText) as Record<string, unknown>;
        expect(parsedHealth).toEqual({
          ok: true,
          desk_id: serverDeskId,
          auth: "public-read",
          version: MCP_SERVER_VERSION,
          local_vault: false,
        });
        expect("db" in parsedHealth).toBe(false);
        expect("counts" in parsedHealth).toBe(false);
        expect(bodyText).not.toContain(server.dbPath);
      }
      if (tc.route === "graph" && tc.expectedStatus === 200) {
        const parsedGraph = GraphOutputSchema.parse(JSON.parse(bodyText));
        expect(parsedGraph.salience_ready).toBe(false);
      }
    }

    // Verify specific structural guarantees on REST responses
    const anonChangesJson = (await (await fetch(`${server.url}/api/v1/changes`)).json()) as {
      changes: { id: string; message?: string }[];
    };
    const mixedSummary = anonChangesJson.changes.find((c) => c.id === mixedChangeId);
    expect(mixedSummary).toBeDefined();
    expect(mixedSummary?.message).toBe("Pricing Policy");

    const anonTaskConcept = (await (
      await fetch(`${server.url}/api/v1/concepts/${draftRefTaskId}`)
    ).json()) as {
      title: string;
      body: string;
      links: string[];
      task: { refs: { type: string; url?: string; name?: string }[] };
    };
    expect(anonTaskConcept.title).toBe("Review launch doc [redacted]");
    expect(anonTaskConcept.body).toBe(
      "Check Draft Spec, Wiki Draft,  and [redacted] before launch.",
    );
    expect(anonTaskConcept.links).toEqual([]);
    expect(anonTaskConcept.task.refs).toEqual([
      { type: "pr", url: "https://github.com/example/loredesk/pull/42", name: "Public PR #42" },
      { type: "branch", name: "feat/public-launch" },
    ]);

    const anonReleaseEvents = (await (
      await fetch(`${server.url}/api/v1/events?kind=concept.status_changed`)
    ).json()) as { events: unknown[] };
    expect(anonReleaseEvents.events).toEqual([]);

    const anonCommentEvents = (await (
      await fetch(`${server.url}/api/v1/events?kind=task.commented`)
    ).json()) as { events: unknown[] };
    expect(anonCommentEvents.events).toEqual([]);

    // Relative UI/API route links to DRAFT_ID are stripped in REST body, links array, and backlinks (current + as_of)
    for (const suffix of ["?with_backlinks=true", `?as_of=${latestChangeId}&with_backlinks=true`]) {
      const anonVariants = (await (
        await fetch(`${server.url}/api/v1/concepts/docs/variants${suffix}`)
      ).json()) as { body: string; links: string[]; backlinks: string[] };
      expect(anonVariants.links).toEqual(["company/pricing"]);
      expect(anonVariants.backlinks).toEqual([]);
      expect(anonVariants.body).toContain(
        "Relative routes: relapi, relapi-enc, relapi-hist, relapi-diff.",
      );
      expect(anonVariants.body).toContain("More relative routes: relui, bareui, bareapi.");
      expect(anonVariants.body).toContain(
        'Plain relative API route in code: `const u = "[redacted]";`.',
      );
      expect(anonVariants.body).not.toContain(`concepts/${DRAFT_ID}`);
      expect(anonVariants.body).not.toContain(DRAFT_ID);

      const anonRootVariants = (await (
        await fetch(`${server.url}/api/v1/concepts/root-variants${suffix}`)
      ).json()) as { body: string; links: string[]; backlinks: string[] };
      expect(anonRootVariants.links).toEqual(["company/pricing"]);
      expect(anonRootVariants.backlinks).toEqual([]);
      expect(anonRootVariants.body).toContain(
        "Root relative routes: dotui, dotapi, bareui, bareapi.",
      );
      expect(anonRootVariants.body).not.toContain(`concepts/${DRAFT_ID}`);
      expect(anonRootVariants.body).not.toContain(DRAFT_ID);

      const anonPricing = (await (
        await fetch(`${server.url}/api/v1/concepts/company/pricing${suffix}`)
      ).json()) as { backlinks: string[] };
      expect(anonPricing.backlinks).toContain("docs/variants");
      expect(anonPricing.backlinks).toContain("root-variants");
      expect(anonPricing.backlinks).not.toContain(DRAFT_ID);
    }

    // Table-driven anonymous MCP allow-list matrix
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-leak-audit", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    interface McpLeakCase {
      tool: PublicReadToolName;
      args: Record<string, unknown>;
      expectError?: boolean;
      echoesRequestedDraftId?: boolean;
    }

    const mcpCases: McpLeakCase[] = [
      { tool: "orient", args: {} },
      { tool: "search", args: { query: DRAFT_BODY, include_drafts: true } },
      { tool: "search", args: { query: DRAFT_TITLE, include_drafts: true } },
      { tool: "search", args: { query: PENDING_DRAFT_BODY, include_drafts: true } },
      { tool: "search", args: { query: INBOX_COMMENT, include_drafts: true } },
      { tool: "search", args: { query: SCRATCH_AGENT_VAL, include_drafts: true } },
      { tool: "search", args: { query: "launch", include_drafts: true } },
      { tool: "search", args: { query: "handbook", as_of: latestChangeId } },
      {
        tool: "read",
        args: {
          ids: [
            "company/pricing",
            "company/handbook",
            "company/release-notes",
            "knowledge/ref-matrix",
            "docs/variants",
            "root-variants",
            draftRefTaskId,
          ],
          with_backlinks: true,
        },
      },
      {
        tool: "read",
        args: {
          ids: ["company/handbook", "knowledge/ref-matrix", "docs/variants", "root-variants"],
          as_of: latestChangeId,
          with_backlinks: true,
        },
      },
      {
        tool: "read",
        args: { ids: [DRAFT_ID] },
        echoesRequestedDraftId: true,
      },
      { tool: "history", args: { id: "company/handbook" } },
      { tool: "history", args: { id: "company/pricing" } },
      { tool: "history", args: { id: "company/release-notes" } },
      { tool: "history", args: { id: draftRefTaskId } },
      { tool: "history", args: { id: DRAFT_ID }, expectError: true, echoesRequestedDraftId: true },
      { tool: "diff", args: { id: "company/pricing", from: 1, to: 2 } },
      { tool: "diff", args: { id: draftRefTaskId, from: 1, to: 2 } },
      { tool: "diff", args: { id: "company/handbook", from: 1, to: 2 }, expectError: true },
      { tool: "diff", args: { id: "company/release-notes", from: 1, to: 2 }, expectError: true },
      {
        tool: "diff",
        args: { id: DRAFT_ID, from: 1, to: 1 },
        expectError: true,
        echoesRequestedDraftId: true,
      },
      { tool: "concept_list", args: {} },
      { tool: "concept_list", args: { status: "draft" } },
      { tool: "concept_list", args: { include_archived: true } },
      { tool: "concept_list", args: { under: DRAFT_FOLDER } },
      { tool: "project_list", args: {} },
      { tool: "project_roadmap", args: { project: "projects/launch-ops" } },
      { tool: "task_list", args: {} },
      { tool: "task_list", args: { assignee: "human:owner" } },
      { tool: "agent_coordination", args: {} },
      { tool: "agent_coordination", args: { stale_after_hours: 1, project: "launch-ops" } },
      { tool: "changes", args: { limit: 200 } },
      { tool: "events", args: { limit: 200 } },
      { tool: "events", args: { concept_id: draftRefTaskId } },
      { tool: "events", args: { concept_id: DRAFT_ID } },
      { tool: "events", args: { kind: "task.commented" } },
      { tool: "events", args: { kind: "concept.status_changed" } },
      { tool: "actors", args: {} },
    ];

    // Sanity check: table must cover every tool in PUBLIC_READ_TOOLS
    expect(new Set(mcpCases.map((c) => c.tool))).toEqual(new Set(PUBLIC_READ_TOOLS));

    for (const tc of mcpCases) {
      const res = (await anonClient.callTool({
        name: tc.tool,
        arguments: tc.args,
      })) as ToolCallResult;
      if (tc.expectError) {
        expect(res.isError, `MCP ${tc.tool}(${JSON.stringify(tc.args)}) should error`).toBe(true);
      } else {
        expect(res.isError, `MCP ${tc.tool}(${JSON.stringify(tc.args)}) should succeed`).not.toBe(
          true,
        );
      }
      const serialized = JSON.stringify(res);
      assertNoMarkers(
        `MCP ${tc.tool}(${JSON.stringify(tc.args)})`,
        serialized,
        tc.echoesRequestedDraftId ? NON_ECHOED_SECRET_MARKERS : ALL_SECRET_MARKERS,
      );
    }

    // Explicitly verify MCP read structural guarantees for relative route variants (current + as_of)
    for (const args of [
      { ids: ["docs/variants", "root-variants", "company/pricing"], with_backlinks: true },
      {
        ids: ["docs/variants", "root-variants", "company/pricing"],
        as_of: latestChangeId,
        with_backlinks: true,
      },
    ]) {
      const mcpRead = parseToolJson(
        (await anonClient.callTool({ name: "read", arguments: args })) as ToolCallResult,
      ) as {
        concepts: { id: string; body: string; links: string[]; backlinks?: string[] }[];
      };
      const variants = mcpRead.concepts.find((c) => c.id === "docs/variants");
      const rootVariants = mcpRead.concepts.find((c) => c.id === "root-variants");
      const pricing = mcpRead.concepts.find((c) => c.id === "company/pricing");
      expect(variants?.links).toEqual(["company/pricing"]);
      expect(variants?.backlinks).toEqual([]);
      expect(variants?.body).not.toContain(`concepts/${DRAFT_ID}`);
      expect(rootVariants?.links).toEqual(["company/pricing"]);
      expect(rootVariants?.backlinks).toEqual([]);
      expect(rootVariants?.body).not.toContain(`concepts/${DRAFT_ID}`);
      expect(pricing?.backlinks).toContain("docs/variants");
      expect(pricing?.backlinks).toContain("root-variants");
      expect(pricing?.backlinks).not.toContain(DRAFT_ID);
    }
  });

  it("validates IP candidates and keys rate limits per forwarded IP only when trustProxy is enabled", async () => {
    // Unit checks for normalizeIpCandidate
    expect(normalizeIpCandidate("203.0.113.10")).toBe("203.0.113.10");
    expect(normalizeIpCandidate(" 203.0.113.10:54321 ")).toBe("203.0.113.10");
    expect(normalizeIpCandidate("2001:DB8::1")).toBe("2001:db8::1");
    expect(normalizeIpCandidate("[2001:DB8::1]")).toBe("2001:db8::1");
    expect(normalizeIpCandidate("[2001:DB8::1]:8443")).toBe("2001:db8::1");
    expect(normalizeIpCandidate("::ffff:192.0.2.1")).toBe("::ffff:192.0.2.1");
    expect(normalizeIpCandidate("")).toBeUndefined();
    expect(normalizeIpCandidate("unknown")).toBeUndefined();
    expect(normalizeIpCandidate("not-an-ip")).toBeUndefined();
    expect(normalizeIpCandidate("256.0.0.1")).toBeUndefined();
    expect(normalizeIpCandidate("203.0.113.10:99999")).toBeUndefined();
    expect(normalizeIpCandidate("[2001:db8::1]:99999")).toBeUndefined();
    expect(normalizeIpCandidate("[not-ipv6]:443")).toBeUndefined();

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());
    await seedPublicDesk(desk);

    // 1. trustProxy OFF (default): CF-Connecting-IP and X-Forwarded-For are ignored
    const untrustedApp = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 2,
      uiDir: false,
    });
    expect(
      (
        await untrustedApp.request("/api/v1/concepts", {
          headers: { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "198.51.100.2" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await untrustedApp.request("/api/v1/concepts", {
          headers: { "cf-connecting-ip": "198.51.100.3", "x-forwarded-for": "198.51.100.4" },
        })
      ).status,
    ).toBe(200);
    // 3rd request from a different spoofed header STILL hits the shared socket/unknown bucket
    expect(
      (
        await untrustedApp.request("/api/v1/concepts", {
          headers: { "cf-connecting-ip": "198.51.100.5", "x-forwarded-for": "198.51.100.6" },
        })
      ).status,
    ).toBe(429);

    // 2. trustProxy ON: keyed per forwarded IP, CF-Connecting-IP wins over XFF, left-most valid XFF used, invalid falls back
    const trustedServer = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 2,
      trustProxy: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => trustedServer.close());

    // Client A via CF-Connecting-IP (takes precedence over varying XFF)
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "cf-connecting-ip": "198.51.100.10", "x-forwarded-for": "203.0.113.1" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "cf-connecting-ip": "198.51.100.10:443", "x-forwarded-for": "203.0.113.2" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "cf-connecting-ip": "198.51.100.10", "x-forwarded-for": "203.0.113.3" },
        })
      ).status,
    ).toBe(429);

    // Client B via X-Forwarded-For is unaffected by Client A's exhausted bucket;
    // invalid CF-Connecting-IP and invalid leading XFF entry are skipped to pick left-most valid IPv6
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: {
            "cf-connecting-ip": "not-an-ip",
            "x-forwarded-for": "garbage, [2001:DB8::42]:5555, 203.0.113.99",
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "x-forwarded-for": "2001:db8::42, 203.0.113.100" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "x-forwarded-for": "[2001:db8::42]" },
        })
      ).status,
    ).toBe(429);

    // All-invalid headers fall back to the direct socket IP (127.0.0.1)
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "cf-connecting-ip": "bad-cf", "x-forwarded-for": "bad-xff, 999.999.999.999" },
        })
      ).status,
    ).toBe(200);
    expect((await fetch(`${trustedServer.url}/api/v1/concepts`)).status).toBe(200);
    // 3rd request hitting socket IP bucket -> 429
    expect(
      (
        await fetch(`${trustedServer.url}/api/v1/concepts`, {
          headers: { "x-forwarded-for": "still-invalid" },
        })
      ).status,
    ).toBe(429);

    // 3. In local mode, proxy headers remain rejected with 403 FORBIDDEN even if trustProxy is true
    const localApp = createApp({
      desk,
      authMode: "local",
      trustProxy: true,
      uiDir: false,
    });
    const localProxyRes = await localApp.request("/api/v1/concepts", {
      headers: { host: "127.0.0.1:4747", "cf-connecting-ip": "198.51.100.10" },
    });
    expect(localProxyRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await localProxyRes.json()).error.code).toBe("FORBIDDEN");
  });

  it("leaves the SQLite database completely unchanged across every anonymous REST route and MCP tool, even with expired task leases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-readonly-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: dbPath, clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { ownerToken, taskId } = await seedPublicDesk(desk);

    // Seed tasks with leases that will be expired before any anonymous read runs:
    // 1. A leaf task claimed by agent:writer whose lease expires.
    const expiredTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Expired Lease Leaf Task",
      body: "Leaf task whose lease will expire.",
      project: "projects/public-launch",
      assignee: "agent:writer",
      priority: 1,
    });
    await desk.tasks.taskClaim("agent:writer", {
      id: expiredTask.id,
      lease_seconds: 60,
    });

    // 2. A parent epic claimed by agent:writer with a finished child so that
    //    expireExpiredLeases would both expire the claim AND auto-complete the parent.
    await desk.projects.projectCreate("human:owner", {
      slug: "epic-ops",
      title: "Epic Ops",
      goal: "Test parent lease expiry.",
      owner: "human:owner",
      kinds: ["epic", "task"],
    });
    const expiredParent = await desk.tasks.taskCreate("agent:writer", {
      title: "Expired Lease Parent Epic",
      body: "Parent epic with finished child.",
      project: "projects/epic-ops",
      kind: "epic",
      assignee: "agent:writer",
      priority: 1,
    });
    const finishedChild = await desk.tasks.taskCreate("agent:writer", {
      title: "Finished Child Task",
      body: "Already completed.",
      project: "projects/epic-ops",
      parent: expiredParent.id,
      kind: "task",
      assignee: "agent:writer",
    });
    await desk.tasks.taskClaim("agent:writer", {
      id: expiredParent.id,
      lease_seconds: 60,
    });
    await desk.tasks.taskClaim("agent:writer", {
      id: finishedChild.id,
      lease_seconds: 60,
    });
    await desk.tasks.taskUpdate("agent:writer", {
      id: finishedChild.id,
      state: "done",
      result: "Completed before parent lease expired",
    });

    // Advance fake clock past the 60s lease TTL so both claims are expired in DB.
    clock.advance(120_000);

    const server = await startNodeServer({
      desk,
      dbPath,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Open an independent SQLite observer connection to verify PRAGMA data_version + full row snapshot.
    const observer = new DatabaseSync(dbPath);
    cleanups.push(async () => observer.close());

    // Sanity check: both expired tasks are still stored as 'claimed' before anonymous reads.
    expect(
      (
        observer
          .prepare("SELECT state, lease_until FROM tasks WHERE concept_id = ?")
          .get(expiredTask.id) as { state: string; lease_until: string | null }
      ).state,
    ).toBe("claimed");
    expect(
      (
        observer.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'lease.expired'").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);

    await desk.flushReadStats();
    const beforeSnapshot = snapshotDatabase(observer);
    const beforeObserverDataVersion = (
      observer.prepare("PRAGMA data_version").get() as { data_version: number }
    ).data_version;
    const beforeSameConnDataVersion = (
      await storage.get<{ data_version: number }>("PRAGMA data_version")
    )?.data_version;
    const beforeTotalChanges = (await storage.get<{ tc: number }>("SELECT total_changes() AS tc"))
      ?.tc;

    // Also spy on storage write primitives (including transaction/BEGIN IMMEDIATE).
    const runSpy = vi.spyOn(storage, "run");
    const execSpy = vi.spyOn(storage, "exec");
    const txSpy = vi.spyOn(storage, "transaction");

    // Exercise EVERY allow-listed anonymous REST route (GET + HEAD).
    const anonRestPaths = [
      "/api/v1/health",
      "/api/v1/orient",
      "/api/v1/search?q=pricing",
      "/api/v1/concepts",
      "/api/v1/concepts/company/pricing?with_backlinks=true",
      "/api/v1/concepts/company/roadmap?with_backlinks=true",
      `/api/v1/concepts/${expiredTask.id}`,
      `/api/v1/concepts/${expiredParent.id}`,
      "/api/v1/concepts/company/pricing?view=history",
      "/api/v1/concepts/company/pricing?view=diff&from=1&to=1",
      "/api/v1/projects",
      "/api/v1/projects/projects/public-launch/roadmap",
      "/api/v1/projects/epic-ops/roadmap",
      "/api/v1/tasks",
      "/api/v1/tasks?state=open",
      "/api/v1/tasks?state=claimed",
      "/api/v1/agents/coordination",
      "/api/v1/changes",
      "/api/v1/events",
      "/api/v1/actors",
      "/api/v1/graph",
      "/p",
      "/p/",
      "/p/company/pricing",
      "/p/company/roadmap",
      "/p/og-image.png",
      "/sitemap.xml",
      "/robots.txt",
    ];
    for (const path of anonRestPaths) {
      const res = await fetch(`${server.url}${path}`);
      expect(res.status, `GET ${path}`).toBe(200);
    }
    expect(
      (await fetch(`${server.url}/api/v1/concepts/${expiredTask.id}`, { method: "HEAD" })).status,
    ).toBe(200);

    // Verify anonymous responses compute expired leases as 'open' without persisting.
    const anonReadExpired = (await (
      await fetch(`${server.url}/api/v1/concepts/${expiredTask.id}`)
    ).json()) as { task: { state: string; lease_owner?: string; lease_until?: string } };
    expect(anonReadExpired.task.state).toBe("open");
    expect(anonReadExpired.task.lease_owner).toBeUndefined();
    expect(anonReadExpired.task.lease_until).toBeUndefined();

    const anonOpenTasks = (await (await fetch(`${server.url}/api/v1/tasks?state=open`)).json()) as {
      tasks: { id: string; state: string; lease_owner?: string }[];
    };
    const expiredItem = anonOpenTasks.tasks.find((t) => t.id === expiredTask.id);
    expect(expiredItem?.state).toBe("open");
    expect(expiredItem?.lease_owner).toBeUndefined();
    expect(anonOpenTasks.tasks.find((t) => t.id === expiredParent.id)?.state).toBe("open");

    const anonClaimedTasks = (await (
      await fetch(`${server.url}/api/v1/tasks?state=claimed`)
    ).json()) as { tasks: unknown[] };
    expect(anonClaimedTasks.tasks).toEqual([]);

    const anonProjects = (await (await fetch(`${server.url}/api/v1/projects`)).json()) as {
      projects: {
        id: string;
        task_counts: { open: number; claimed: number; done: number; total: number };
      }[];
    };
    const launchProject = anonProjects.projects.find((p) => p.id === "projects/public-launch");
    expect(launchProject?.task_counts.claimed).toBe(0);
    // taskId (open) + expiredTask (effective open) = 2 open
    expect(launchProject?.task_counts.open).toBe(2);
    expect(launchProject?.task_counts.total).toBe(2);
    const epicProject = anonProjects.projects.find((p) => p.id === "projects/epic-ops");
    expect(epicProject?.task_counts.claimed).toBe(0);
    expect(epicProject?.task_counts.open).toBe(1);
    expect(epicProject?.task_counts.done).toBe(1);
    expect(epicProject?.task_counts.total).toBe(2);

    // Exercise EVERY allow-listed anonymous MCP tool.
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-readonly-check", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    const mcpToolCalls: [PublicReadToolName, Record<string, unknown>][] = [
      ["orient", {}],
      ["search", { query: "pricing" }],
      [
        "read",
        { ids: ["company/pricing", expiredTask.id, expiredParent.id], with_backlinks: true },
      ],
      ["concept_list", {}],
      ["project_list", {}],
      ["project_roadmap", { project: "projects/public-launch" }],
      ["task_list", {}],
      ["agent_coordination", {}],
      ["history", { id: "company/pricing" }],
      ["diff", { id: "company/pricing", from: 1, to: 1 }],
      ["changes", {}],
      ["events", {}],
      ["actors", {}],
    ];
    expect(new Set(mcpToolCalls.map(([name]) => name))).toEqual(new Set(PUBLIC_READ_TOOLS));

    for (const [name, args] of mcpToolCalls) {
      const res = (await anonClient.callTool({ name, arguments: args })) as ToolCallResult;
      expect(res.isError, `MCP ${name} should succeed`).not.toBe(true);
    }

    // Assert zero writes or write transactions occurred on any anonymous REST or MCP call.
    expect(runSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();

    const afterObserverDataVersion = (
      observer.prepare("PRAGMA data_version").get() as { data_version: number }
    ).data_version;
    const afterSameConnDataVersion = (
      await storage.get<{ data_version: number }>("PRAGMA data_version")
    )?.data_version;
    const afterTotalChanges = (await storage.get<{ tc: number }>("SELECT total_changes() AS tc"))
      ?.tc;
    await desk.flushReadStats();
    const afterSnapshot = snapshotDatabase(observer);

    expect(afterObserverDataVersion).toBe(beforeObserverDataVersion);
    expect(afterSameConnDataVersion).toBe(beforeSameConnDataVersion);
    expect(afterTotalChanges).toBe(beforeTotalChanges);
    expect(afterSnapshot).toEqual(beforeSnapshot);
    expect(
      (
        observer.prepare("SELECT state FROM tasks WHERE concept_id = ?").get(expiredTask.id) as {
          state: string;
        }
      ).state,
    ).toBe("claimed");
    expect(
      (
        observer.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'lease.expired'").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);

    // Restore spies and verify token-authenticated reads still persist lease expiry as before.
    runSpy.mockRestore();
    execSpy.mockRestore();
    txSpy.mockRestore();

    const authedTasksRes = await fetch(`${server.url}/api/v1/tasks`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(authedTasksRes.status).toBe(200);
    const authedTasks = (await authedTasksRes.json()) as {
      tasks: { id: string; state: string }[];
    };
    expect(authedTasks.tasks.find((t) => t.id === expiredTask.id)?.state).toBe("open");
    // Authenticated expiry also auto-completed expiredParent whose child was already done.
    expect(authedTasks.tasks.find((t) => t.id === expiredParent.id)?.state).toBe("done");
    expect(authedTasks.tasks.find((t) => t.id === taskId)?.state).toBe("open");

    expect(
      observer
        .prepare("SELECT state, lease_owner, lease_until FROM tasks WHERE concept_id = ?")
        .get(expiredTask.id) as {
        state: string;
        lease_owner: string | null;
        lease_until: string | null;
      },
    ).toEqual({ state: "open", lease_owner: null, lease_until: null });
    expect(
      (
        observer.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'lease.expired'").get() as {
          n: number;
        }
      ).n,
    ).toBeGreaterThanOrEqual(2);
    expect(
      (observer.prepare("PRAGMA data_version").get() as { data_version: number }).data_version,
    ).toBeGreaterThan(beforeObserverDataVersion);
    expect((await storage.get<{ tc: number }>("SELECT total_changes() AS tc"))?.tc).toBeGreaterThan(
      beforeTotalChanges ?? 0,
    );
  });

  it("shows the last published version of a published task with a pending draft across tasks, projects, read, concept_list, orient, and graph while hiding draft-only tasks", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const writer = await desk.actors.addActor("agent:writer", {
      name: "Writer Bot",
      withToken: true,
    });
    const owner = await desk.actors.addActor("human:owner", {
      name: "Desk Owner",
      withToken: true,
    });
    const ownerToken = owner.token as string;
    expect(writer.token).toBeDefined();

    await desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard pricing terms.",
      status: "published",
      log: "publish pricing",
    });

    await desk.projects.projectCreate("human:owner", {
      slug: "alpha-launch",
      title: "Alpha Launch",
      goal: "Ship alpha.",
      owner: "human:owner",
      kinds: ["epic", "task"],
    });

    // Parent epic (published)
    const parentTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Alpha Launch Epic",
      body: "Tracks alpha milestones.",
      project: "projects/alpha-launch",
      kind: "epic",
      priority: 1,
    });

    // Published child task that will receive a pending draft v2
    const pendingDraftTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Published Child Task v1",
      body: "Public child checklist linking to [Pricing](../company/pricing.md).",
      project: "projects/alpha-launch",
      parent: parentTask.id,
      kind: "task",
      assignee: "human:owner",
      priority: 1,
    });

    // Dependent published task depending on pendingDraftTask
    const dependentTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Dependent Published Task",
      body: "Runs after the child task completes.",
      project: "projects/alpha-launch",
      kind: "task",
      depends_on: [pendingDraftTask.id],
      priority: 2,
    });

    // Draft-only task (never published), also under projects/alpha-launch and parentTask
    const DRAFT_ONLY_TASK_ID = "tasks/t-drft01";
    const DRAFT_ONLY_TASK_TITLE = "DraftOnlyTaskSecretTitle884";
    const DRAFT_ONLY_TASK_BODY = "DraftOnlyTaskSecretBody885";
    await desk.changes.transact("agent:writer", "task", "create draft-only task", async (scope) => {
      await scope.put(DRAFT_ONLY_TASK_ID, {
        type: "Task",
        title: DRAFT_ONLY_TASK_TITLE,
        tags: [],
        extra: {},
        status: "draft",
        body: DRAFT_ONLY_TASK_BODY,
        task: {
          kind: "task",
          state: "open",
          created_by: "agent:writer",
          project: "projects/alpha-launch",
          parent: parentTask.id,
          depends_on: [],
          priority: 1,
          refs: [],
        },
      });
    });

    // A published task depending on BOTH pendingDraftTask and the draft-only task
    const mixedDepTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Mixed Dep Task",
      body: "Depends on published-with-draft and draft-only tasks.",
      project: "projects/alpha-launch",
      kind: "task",
      depends_on: [pendingDraftTask.id, DRAFT_ONLY_TASK_ID],
      priority: 2,
    });

    // A published blocked task (gets a pending draft) and a published blocker task referencing it via `blocks`
    const blockedTargetTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Blocked Target v1",
      body: "Waiting on blocker decision.",
      project: "projects/alpha-launch",
      kind: "task",
      priority: 2,
    });
    const blockerTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Blocker Decision Task",
      body: "Answers the question for Blocked Target.",
      project: "projects/alpha-launch",
      kind: "task",
      blocks: blockedTargetTask.id,
      priority: 1,
    });
    const BLOCKED_TARGET_DRAFT_TITLE = "BlockedTargetDraftSecretTitle886";
    await desk.changes.write("agent:writer", {
      id: blockedTargetTask.id,
      type: "Task",
      title: BLOCKED_TARGET_DRAFT_TITLE,
      body: "BlockedTargetDraftSecretBody887",
      status: "draft",
      expected_version: 2, // v1 create, v2 transition to blocked
      log: "BlockedTargetDraftSecretLog888",
    });

    // Write pending draft v2 of pendingDraftTask (must NOT hide v1 and must NOT leak v2 markers)
    const PENDING_TASK_TITLE = "PendingTaskDraftSecretTitle881";
    const PENDING_TASK_BODY = "PendingTaskDraftSecretBody882";
    const PENDING_TASK_LOG = "PendingTaskDraftSecretLog883";
    await desk.changes.write("agent:writer", {
      id: pendingDraftTask.id,
      type: "Task",
      title: PENDING_TASK_TITLE,
      body: PENDING_TASK_BODY,
      status: "draft",
      expected_version: 1,
      log: PENDING_TASK_LOG,
    });

    const latestChangeId = (await desk.changes.listChangesPage({ limit: 1 })).changes[0]
      ?.id as string;

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const SECRET_MARKERS = [
      PENDING_TASK_TITLE,
      PENDING_TASK_BODY,
      PENDING_TASK_LOG,
      DRAFT_ONLY_TASK_ID,
      DRAFT_ONLY_TASK_TITLE,
      DRAFT_ONLY_TASK_BODY,
      BLOCKED_TARGET_DRAFT_TITLE,
      "BlockedTargetDraftSecretBody887",
      "BlockedTargetDraftSecretLog888",
    ];
    const assertClean = (label: string, payload: unknown) => {
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      for (const marker of SECRET_MARKERS) {
        expect(text, `${label} leaked '${marker}'`).not.toContain(marker);
      }
    };

    // 1. REST GET /api/v1/tasks
    const restTasks = (await (await fetch(`${server.url}/api/v1/tasks`)).json()) as {
      tasks: {
        id: string;
        title?: string;
        body: string;
        state: string;
        project?: string;
        parent?: string;
        depends_on: string[];
        ready: boolean;
        children?: { total: number; by_state: Record<string, number>; percent_done: number };
      }[];
    };
    assertClean("REST /api/v1/tasks", restTasks);
    const listedPending = restTasks.tasks.find((t) => t.id === pendingDraftTask.id);
    expect(listedPending).toBeDefined();
    expect(listedPending?.title).toBe("Published Child Task v1");
    expect(listedPending?.body).toContain("Public child checklist");
    expect(listedPending?.parent).toBe(parentTask.id);
    expect(listedPending?.project).toBe("projects/alpha-launch");
    expect(restTasks.tasks.find((t) => t.id === DRAFT_ONLY_TASK_ID)).toBeUndefined();

    const listedDep = restTasks.tasks.find((t) => t.id === dependentTask.id);
    expect(listedDep?.depends_on).toEqual([pendingDraftTask.id]);
    expect(listedDep?.ready).toBe(false);

    const listedMixedDep = restTasks.tasks.find((t) => t.id === mixedDepTask.id);
    expect(listedMixedDep?.depends_on).toEqual([pendingDraftTask.id]);
    expect(listedMixedDep?.ready).toBe(false);

    const listedParent = restTasks.tasks.find((t) => t.id === parentTask.id);
    expect(listedParent?.children).toEqual({
      total: 1,
      by_state: { open: 1, claimed: 0, blocked: 0, done: 0, cancelled: 0 },
      percent_done: 0,
    });

    // Filtering by parent returns pendingDraftTask (published v1) and omits draft-only task
    const restChildren = (await (
      await fetch(`${server.url}/api/v1/tasks?parent=${encodeURIComponent(parentTask.id)}`)
    ).json()) as { tasks: { id: string; title?: string }[] };
    assertClean("REST /api/v1/tasks?parent", restChildren);
    expect(restChildren.tasks.map((t) => t.id)).toEqual([pendingDraftTask.id]);
    expect(restChildren.tasks[0]?.title).toBe("Published Child Task v1");

    // Filtering by blocks works when the blocked target has a pending draft
    const restBlockers = (await (
      await fetch(`${server.url}/api/v1/tasks?blocks=${encodeURIComponent(blockedTargetTask.id)}`)
    ).json()) as { tasks: { id: string; blocks?: string }[] };
    assertClean("REST /api/v1/tasks?blocks", restBlockers);
    expect(restBlockers.tasks.map((t) => t.id)).toEqual([blockerTask.id]);
    expect(restBlockers.tasks[0]?.blocks).toBe(blockedTargetTask.id);

    // 2. REST GET /api/v1/projects counts pendingDraftTask and excludes draft-only task
    const restProjects = (await (await fetch(`${server.url}/api/v1/projects`)).json()) as {
      projects: {
        id: string;
        task_counts: { open: number; blocked: number; total: number };
      }[];
    };
    assertClean("REST /api/v1/projects", restProjects);
    const alphaProject = restProjects.projects.find((p) => p.id === "projects/alpha-launch");
    // Open: parentTask + pendingDraftTask + dependentTask + mixedDepTask + blockerTask = 5
    // Blocked: blockedTargetTask = 1; Total = 6 (DRAFT_ONLY_TASK_ID excluded)
    expect(alphaProject?.task_counts.open).toBe(5);
    expect(alphaProject?.task_counts.blocked).toBe(1);
    expect(alphaProject?.task_counts.total).toBe(6);

    // 3. REST GET /api/v1/concepts/{id} (current and as_of)
    for (const suffix of ["", `?as_of=${latestChangeId}`]) {
      const readPending = (await (
        await fetch(`${server.url}/api/v1/concepts/${pendingDraftTask.id}${suffix}`)
      ).json()) as {
        id: string;
        version: number;
        status: string;
        title: string;
        body: string;
        task: { parent?: string; project?: string };
      };
      assertClean(`REST read pendingDraftTask${suffix}`, readPending);
      expect(readPending.version).toBe(1);
      expect(readPending.status).toBe("published");
      expect(readPending.title).toBe("Published Child Task v1");
      expect(readPending.body).toContain("Public child checklist");
      expect(readPending.task.parent).toBe(parentTask.id);
      expect(readPending.task.project).toBe("projects/alpha-launch");

      const readParent = (await (
        await fetch(`${server.url}/api/v1/concepts/${parentTask.id}${suffix}`)
      ).json()) as {
        task: { children?: { total: number; by_state: Record<string, number> } };
      };
      assertClean(`REST read parentTask${suffix}`, readParent);
      expect(readParent.task.children?.total).toBe(1);
      expect(readParent.task.children?.by_state.open).toBe(1);

      const readDep = (await (
        await fetch(`${server.url}/api/v1/concepts/${dependentTask.id}${suffix}`)
      ).json()) as {
        task: { depends_on: string[]; ready: boolean };
      };
      assertClean(`REST read dependentTask${suffix}`, readDep);
      expect(readDep.task.depends_on).toEqual([pendingDraftTask.id]);
      expect(readDep.task.ready).toBe(false);

      const readMixed = (await (
        await fetch(`${server.url}/api/v1/concepts/${mixedDepTask.id}${suffix}`)
      ).json()) as {
        task: { depends_on: string[]; ready: boolean };
      };
      assertClean(`REST read mixedDepTask${suffix}`, readMixed);
      expect(readMixed.task.depends_on).toEqual([pendingDraftTask.id]);
      expect(readMixed.task.ready).toBe(false);

      const readBlocker = (await (
        await fetch(`${server.url}/api/v1/concepts/${blockerTask.id}${suffix}`)
      ).json()) as {
        task: { blocks?: string };
      };
      assertClean(`REST read blockerTask${suffix}`, readBlocker);
      expect(readBlocker.task.blocks).toBe(blockedTargetTask.id);
    }
    expect((await fetch(`${server.url}/api/v1/concepts/${DRAFT_ONLY_TASK_ID}`)).status).toBe(404);

    // 4. REST concept_list, orient, and graph
    const restConcepts = (await (
      await fetch(`${server.url}/api/v1/concepts?under=tasks`)
    ).json()) as {
      concepts: { id: string; title?: string; version: number; status: string }[];
    };
    assertClean("REST /api/v1/concepts", restConcepts);
    const listedConcept = restConcepts.concepts.find((c) => c.id === pendingDraftTask.id);
    expect(listedConcept?.title).toBe("Published Child Task v1");
    expect(listedConcept?.version).toBe(1);
    expect(listedConcept?.status).toBe("published");
    expect(restConcepts.concepts.find((c) => c.id === DRAFT_ONLY_TASK_ID)).toBeUndefined();

    const restOrient = (await (await fetch(`${server.url}/api/v1/orient`)).json()) as {
      sections: { path: string; concepts: number }[];
    };
    assertClean("REST /api/v1/orient", restOrient);
    expect(restOrient.sections.find((s) => s.path === "tasks")?.concepts).toBe(6);

    const restGraph = (await (await fetch(`${server.url}/api/v1/graph`)).json()) as {
      nodes: { id: string; title?: string; status: string }[];
      edges: { source: string; target: string }[];
    };
    assertClean("REST /api/v1/graph", restGraph);
    const graphNode = restGraph.nodes.find((n) => n.id === pendingDraftTask.id);
    expect(graphNode?.title).toBe("Published Child Task v1");
    expect(graphNode?.status).toBe("published");
    expect(restGraph.nodes.find((n) => n.id === DRAFT_ONLY_TASK_ID)).toBeUndefined();
    expect(restGraph.edges).toContainEqual(
      expect.objectContaining({ source: pendingDraftTask.id, target: "company/pricing" }),
    );

    // 5. MCP task_list, project_list, read, concept_list, orient
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-pending-task", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    const mcpTasks = parseToolJson(
      (await anonClient.callTool({ name: "task_list", arguments: {} })) as ToolCallResult,
    ) as {
      tasks: { id: string; title?: string; depends_on: string[]; children?: { total: number } }[];
    };
    assertClean("MCP task_list", mcpTasks);
    expect(mcpTasks.tasks.find((t) => t.id === pendingDraftTask.id)?.title).toBe(
      "Published Child Task v1",
    );
    expect(mcpTasks.tasks.find((t) => t.id === dependentTask.id)?.depends_on).toEqual([
      pendingDraftTask.id,
    ]);
    expect(mcpTasks.tasks.find((t) => t.id === parentTask.id)?.children?.total).toBe(1);
    expect(mcpTasks.tasks.find((t) => t.id === DRAFT_ONLY_TASK_ID)).toBeUndefined();

    const mcpProjects = parseToolJson(
      (await anonClient.callTool({ name: "project_list", arguments: {} })) as ToolCallResult,
    ) as { projects: { id: string; task_counts: { total: number; open: number } }[] };
    assertClean("MCP project_list", mcpProjects);
    expect(
      mcpProjects.projects.find((p) => p.id === "projects/alpha-launch")?.task_counts.total,
    ).toBe(6);

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: {
          ids: [pendingDraftTask.id, parentTask.id, dependentTask.id, DRAFT_ONLY_TASK_ID],
        },
      })) as ToolCallResult,
    ) as { concepts: { id: string; title?: string }[]; missing: string[] };
    expect(mcpRead.missing).toEqual([DRAFT_ONLY_TASK_ID]);
    assertClean("MCP read concepts", mcpRead.concepts);
    expect(mcpRead.concepts.find((c) => c.id === pendingDraftTask.id)?.title).toBe(
      "Published Child Task v1",
    );

    // 6. Token-authenticated callers still see the pending draft and draft-only task
    const authedTasks = (await (
      await fetch(`${server.url}/api/v1/tasks`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { tasks: { id: string; title?: string }[] };
    expect(authedTasks.tasks.find((t) => t.id === pendingDraftTask.id)?.title).toBe(
      PENDING_TASK_TITLE,
    );
    expect(authedTasks.tasks.find((t) => t.id === DRAFT_ONLY_TASK_ID)?.title).toBe(
      DRAFT_ONLY_TASK_TITLE,
    );
  });

  it("omits draft-only concept ids from the links array on anonymous read, consistent with graph and backlinks", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { ownerToken } = await seedPublicDesk(desk);

    // Concept that starts as a draft at an early change and is published later
    await desk.changes.write("agent:writer", {
      id: "company/future-pub",
      type: "Note",
      title: "Future Pub Draft",
      body: "Not published yet.",
      status: "draft",
      log: "draft future-pub",
    });

    // Published concept linking to: published, published-with-pending-draft, draft-only, and draft-before-publish
    await desk.changes.write("agent:writer", {
      id: "company/overview",
      type: "Guide",
      title: "Company Overview",
      body: [
        "See [Pricing](./pricing.md) and [Roadmap](./roadmap.md).",
        "Also internal [Secret Draft](../internal/secret-draft.md) and [Future](./future-pub.md).",
        "Reference link: [Hidden Ref][h].",
        "",
        "[h]: ../internal/secret-draft.md",
      ].join("\n"),
      status: "published",
      log: "publish overview",
    });

    const changeBeforeFuturePub = (await desk.changes.listChangesPage({ limit: 1 })).changes[0]
      ?.id as string;

    // Now publish company/future-pub
    await desk.changes.write("human:owner", {
      id: "company/future-pub",
      type: "Note",
      title: "Future Pub",
      body: "Now published.",
      status: "published",
      expected_version: 1,
      log: "publish future-pub",
    });

    const latestChangeId = (await desk.changes.listChangesPage({ limit: 1 })).changes[0]
      ?.id as string;

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. Current anonymous REST read omits draft-only id from links while keeping published & pending-draft targets
    const anonOverview = (await (
      await fetch(`${server.url}/api/v1/concepts/company/overview`)
    ).json()) as { links: string[]; body: string };
    expect(anonOverview.links).toEqual([
      "company/pricing",
      "company/roadmap",
      "company/future-pub",
    ]);
    expect(anonOverview.links).not.toContain("internal/secret-draft");
    expect(anonOverview.body).not.toContain("internal/secret-draft");
    expect(anonOverview.body).toContain(
      "Also internal Secret Draft and [Future](./future-pub.md).",
    );
    expect(anonOverview.body).toContain("Reference link: Hidden Ref.");
    expect(anonOverview.body).not.toContain("[h]:");

    // 2. Historical anonymous REST read (as_of before future-pub was published) omits BOTH draft-only and not-yet-published targets
    const anonEarlyOverview = (await (
      await fetch(`${server.url}/api/v1/concepts/company/overview?as_of=${changeBeforeFuturePub}`)
    ).json()) as { links: string[] };
    expect(anonEarlyOverview.links).toEqual(["company/pricing", "company/roadmap"]);
    expect(anonEarlyOverview.links).not.toContain("internal/secret-draft");
    expect(anonEarlyOverview.links).not.toContain("company/future-pub");

    // Historical anonymous REST read at latest change omits draft-only id
    const anonLatestOverview = (await (
      await fetch(`${server.url}/api/v1/concepts/company/overview?as_of=${latestChangeId}`)
    ).json()) as { links: string[] };
    expect(anonLatestOverview.links).toEqual([
      "company/pricing",
      "company/roadmap",
      "company/future-pub",
    ]);

    // 3. Anonymous MCP read matches REST (current and as_of)
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-links-check", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/overview"] },
      })) as ToolCallResult,
    ) as { concepts: { id: string; links: string[] }[] };
    expect(mcpRead.concepts[0]?.links).toEqual([
      "company/pricing",
      "company/roadmap",
      "company/future-pub",
    ]);
    expect(mcpRead.concepts[0]?.links).not.toContain("internal/secret-draft");

    const mcpEarlyRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/overview"], as_of: changeBeforeFuturePub },
      })) as ToolCallResult,
    ) as { concepts: { id: string; links: string[] }[] };
    expect(mcpEarlyRead.concepts[0]?.links).toEqual(["company/pricing", "company/roadmap"]);

    // 4. Consistent with graph edges and backlinks
    const anonGraph = (await (await fetch(`${server.url}/api/v1/graph`)).json()) as {
      edges: { source: string; target: string }[];
    };
    const overviewTargets = anonGraph.edges
      .filter((e) => e.source === "company/overview")
      .map((e) => e.target)
      .sort();
    expect(overviewTargets).toEqual(["company/future-pub", "company/pricing", "company/roadmap"]);

    const anonPricing = (await (
      await fetch(`${server.url}/api/v1/concepts/company/pricing?with_backlinks=true`)
    ).json()) as { backlinks: string[] };
    expect(anonPricing.backlinks).toContain("company/overview");
    expect(anonPricing.backlinks).toContain("company/roadmap");
    expect(anonPricing.backlinks).not.toContain("internal/secret-draft");

    // 5. Token-authenticated read still sees all links including draft-only targets
    const authedOverview = (await (
      await fetch(`${server.url}/api/v1/concepts/company/overview`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { links: string[] };
    expect(authedOverview.links).toContain("internal/secret-draft");
  });

  it("preserves published prose, code, and URLs verbatim while stripping only draft link targets, full draft ids, and tokens across REST, MCP, and diff", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken, ownerToken } = await seedPublicDesk(desk);
    const writerTokenHash = hashActorToken(writerToken);

    // Draft-only concepts whose titles ("notes", "review") and folder ("hr") are ordinary words,
    // plus a draft-only concept `drafts/x` for link and exact-id redaction checks.
    await desk.changes.write("agent:writer", {
      id: "hr/notes",
      type: "Note",
      title: "notes",
      body: "Private HR notes draft.",
      status: "draft",
      log: "draft hr notes",
    });
    await desk.changes.write("agent:writer", {
      id: "hr/review",
      type: "Note",
      title: "review",
      body: "Private HR review draft.",
      status: "draft",
      log: "draft hr review",
    });
    await desk.changes.write("agent:writer", {
      id: "drafts/x",
      type: "Note",
      title: "Secret Plan",
      body: "Private draft x.",
      status: "draft",
      log: "draft x",
    });

    // 1. Published concept using draft titles, draft folder names, inline code, fenced code, and URLs
    const verbatimBody = [
      "Please read the notes and review them carefully.",
      "Good notes-taking habits matter for hr teams.",
      "Visit https://example.com/hr/notes and https://company.hr/notes or [HR Portal](https://example.com/hr/notes).",
      'Inline code: `const topic = "notes-taking"; const url = "https://example.com/hr/notes"; const w = "[[notes|review]]";`',
      "",
      "```ts",
      "// read the notes and review them in hr/public",
      'const url = "https://example.com/hr/notes";',
      'const habit = "notes-taking";',
      "```",
    ].join("\n");

    await desk.changes.write("agent:writer", {
      id: "company/prose-guide",
      type: "Guide",
      title: "Notes and review for hr",
      description: "Good notes-taking at https://example.com/hr/notes",
      tags: ["notes", "review", "hr"],
      extra: {
        ref_url: "https://example.com/hr/notes",
        style: "notes-taking",
      },
      body: verbatimBody,
      status: "published",
      log: "publish prose guide",
    });

    // 2. Published concept with two versions containing prose + real draft links + wiki-links + full draft id + token
    const linkedV1 = [
      "Read the notes and review them (notes-taking at https://example.com/hr/notes).",
      "Inline draft link: [secret](drafts/x) and relative [rel secret](../drafts/x.md).",
      "Reference draft link: [ref secret][d], [collapsed secret][], [shortcut secret], and [public pricing][p].",
      "Wiki links: [[drafts/x|secret]], label-less [[drafts/x]], public [[company/pricing|Pricing]].",
      "Code wiki: `[[notes|review]]`",
      "Plain draft id: drafts/x and ../drafts/x.md.",
      "Token leak: ld_secretTokenLiteral1234567890.",
      "",
      "[d]: drafts/x",
      "[collapsed secret]: drafts/x",
      "[shortcut secret]: ../drafts/x.md",
      "[p]: ./pricing.md",
    ].join("\n");

    const expectedV1 = [
      "Read the notes and review them (notes-taking at https://example.com/hr/notes).",
      "Inline draft link: secret and relative rel secret.",
      "Reference draft link: ref secret, collapsed secret, shortcut secret, and [public pricing][p].",
      "Wiki links: secret, label-less , public [[company/pricing|Pricing]].",
      "Code wiki: `[[notes|review]]`",
      "Plain draft id: [redacted] and [redacted].",
      "Token leak: [redacted].",
      "",
      "[p]: ./pricing.md",
    ].join("\n");

    const linkedV2 = [
      "Read the notes and review them (notes-taking at https://example.com/hr/notes).",
      "Inline draft link: [updated secret](drafts/x) and relative [rel secret](../drafts/x.md).",
      "Reference draft link: [ref secret][d], [collapsed secret][], [shortcut secret], and [public pricing][p].",
      "Wiki links: [[drafts/x|updated wiki]], label-less [[drafts/x]], public [[company/pricing|Pricing]].",
      "Code wiki: `[[notes|review]]`",
      "Plain draft id: drafts/x and ../drafts/x.md.",
      "Also read the notes at https://example.com/hr/notes and drafts/x.",
      "",
      "[d]: drafts/x",
      "[collapsed secret]: drafts/x",
      "[shortcut secret]: ../drafts/x.md",
      "[p]: ./pricing.md",
    ].join("\n");

    const expectedV2 = [
      "Read the notes and review them (notes-taking at https://example.com/hr/notes).",
      "Inline draft link: updated secret and relative rel secret.",
      "Reference draft link: ref secret, collapsed secret, shortcut secret, and [public pricing][p].",
      "Wiki links: updated wiki, label-less , public [[company/pricing|Pricing]].",
      "Code wiki: `[[notes|review]]`",
      "Plain draft id: [redacted] and [redacted].",
      "Also read the notes at https://example.com/hr/notes and [redacted].",
      "",
      "[p]: ./pricing.md",
    ].join("\n");

    await desk.changes.write("agent:writer", {
      id: "company/links-guide",
      type: "Guide",
      title: "Links Guide",
      body: linkedV1,
      status: "published",
      log: "publish links guide v1",
    });
    await desk.changes.write("agent:writer", {
      id: "company/links-guide",
      type: "Guide",
      title: "Links Guide",
      body: linkedV2,
      status: "published",
      expected_version: 1,
      log: "publish links guide v2",
    });

    // 3. Task with refs testing that URLs/titles matching draft words survive while real draft/token refs drop
    const refsTask = await desk.tasks.taskCreate("agent:writer", {
      title: "Review notes-taking guide",
      body: "Check https://example.com/hr/notes and [secret](drafts/x).",
      project: "projects/public-launch",
      refs: [
        { type: "doc", url: "https://example.com/hr/notes", name: "Read the notes and review" },
        { type: "doc", url: "/concepts/drafts/x", name: "Draft Link" },
        { type: "note", name: "Mentions drafts/x directly" },
        { type: "secret", name: `token ${writerToken}` },
        { type: "secret", name: `hash ${writerTokenHash}` },
      ],
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Anonymous REST read: prose-guide is 1:1 identical
    const restProse = (await (
      await fetch(`${server.url}/api/v1/concepts/company/prose-guide`)
    ).json()) as {
      title: string;
      description: string;
      tags: string[];
      extra: Record<string, unknown>;
      body: string;
    };
    expect(restProse.body).toBe(verbatimBody);
    expect(restProse.title).toBe("Notes and review for hr");
    expect(restProse.description).toBe("Good notes-taking at https://example.com/hr/notes");
    expect(restProse.tags).toEqual(["notes", "review", "hr"]);
    expect(restProse.extra).toEqual({
      ref_url: "https://example.com/hr/notes",
      style: "notes-taking",
    });

    // Anonymous REST read: links-guide keeps labels, drops draft targets/definitions, redacts plain ids
    const restLinks = (await (
      await fetch(`${server.url}/api/v1/concepts/company/links-guide`)
    ).json()) as { body: string };
    expect(restLinks.body).toBe(expectedV2);

    // Anonymous REST read on task: keeps external URL/title ref, drops draft/token refs
    const restRefsTask = (await (
      await fetch(`${server.url}/api/v1/concepts/${refsTask.id}`)
    ).json()) as {
      title: string;
      body: string;
      task: { refs: { type: string; url?: string; name?: string }[] };
    };
    expect(restRefsTask.title).toBe("Review notes-taking guide");
    expect(restRefsTask.body).toBe("Check https://example.com/hr/notes and secret.");
    expect(restRefsTask.task.refs).toEqual([
      { type: "doc", url: "https://example.com/hr/notes", name: "Read the notes and review" },
    ]);

    // Anonymous REST diff between v1 and v2
    const restDiff = (await (
      await fetch(`${server.url}/api/v1/concepts/company/links-guide?view=diff&from=1&to=2`)
    ).json()) as { patch: string };
    expect(restDiff.patch).not.toContain("drafts/x");
    expect(restDiff.patch).not.toContain("ld_secretTokenLiteral1234567890");
    expect(restDiff.patch).not.toContain("([redacted])");
    expect(restDiff.patch).toContain("-Inline draft link: secret and relative rel secret.");
    expect(restDiff.patch).toContain("+Inline draft link: updated secret and relative rel secret.");
    expect(restDiff.patch).toContain(
      "-Wiki links: secret, label-less , public [[company/pricing|Pricing]].",
    );
    expect(restDiff.patch).toContain(
      "+Wiki links: updated wiki, label-less , public [[company/pricing|Pricing]].",
    );
    expect(restDiff.patch).toContain(
      "+Also read the notes at https://example.com/hr/notes and [redacted].",
    );
    expect(restDiff.patch).toContain("notes-taking at https://example.com/hr/notes");

    // Anonymous MCP read & diff match REST 1:1
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-prose-regression", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/prose-guide", "company/links-guide"] },
      })) as ToolCallResult,
    ) as { concepts: { id: string; body: string }[] };
    expect(mcpRead.concepts.find((c) => c.id === "company/prose-guide")?.body).toBe(verbatimBody);
    expect(mcpRead.concepts.find((c) => c.id === "company/links-guide")?.body).toBe(expectedV2);

    const mcpDiff = parseToolJson(
      (await anonClient.callTool({
        name: "diff",
        arguments: { id: "company/links-guide", from: 1, to: 2 },
      })) as ToolCallResult,
    ) as { patch: string };
    expect(mcpDiff.patch).toBe(restDiff.patch);

    // Sanity check: v1 read via as_of also matches expectedV1 verbatim
    const v1ChangeId = (await desk.changes.history("company/links-guide")).find(
      (h) => h.version === 1,
    )?.change as string;
    const restLinksV1 = (await (
      await fetch(`${server.url}/api/v1/concepts/company/links-guide?as_of=${v1ChangeId}`)
    ).json()) as { body: string };
    expect(restLinksV1.body).toBe(expectedV1);

    // Anonymous search finds published prose containing draft title/folder words without returning drafts
    const searchRes = (await (
      await fetch(`${server.url}/api/v1/search?q=notes-taking&include_drafts=true`)
    ).json()) as { hits: { id: string; snippet?: string }[] };
    expect(searchRes.hits.map((h) => h.id)).toContain("company/prose-guide");
    expect(searchRes.hits.map((h) => h.id)).not.toContain("hr/notes");
    expect(searchRes.hits.map((h) => h.id)).not.toContain("hr/review");
    expect(searchRes.hits.find((h) => h.id === "company/prose-guide")?.snippet).not.toContain(
      "[redacted]",
    );

    // Token-authenticated caller still gets unredacted content and diff
    const authedLinks = (await (
      await fetch(`${server.url}/api/v1/concepts/company/links-guide`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { body: string };
    expect(authedLinks.body).toBe(linkedV2);
  });

  it("filters folder-relative draft targets in anonymous current and as_of links across REST and MCP without changing token reads", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const writer = await desk.actors.addActor("agent:writer", {
      name: "Writer Bot",
      withToken: true,
    });
    const owner = await desk.actors.addActor("human:owner", {
      name: "Desk Owner",
      withToken: true,
    });
    const ownerToken = owner.token as string;
    expect(writer.token).toBeDefined();

    // c-1: knowledge/alpha v1 with folder-relative targets (without leading "/" or "./")
    const c1 = (
      await desk.changes.write("agent:writer", {
        id: "knowledge/alpha",
        type: "Note",
        title: "Alpha",
        body: "Published alpha body links to [secret](secret/draftonly.md) and [pricing](knowledge/pricing.md). ALPHAWORD",
        status: "published",
        log: "publish alpha v1",
      })
    ).change;

    // c-2: draft-only concept secret/draftonly
    const c2 = (
      await desk.changes.write("agent:writer", {
        id: "secret/draftonly",
        type: "Note",
        title: "Draft Only",
        body: "Confidential draft body.",
        status: "draft",
        log: "create secret draftonly",
      })
    ).change;

    // c-3: published knowledge/pricing
    await desk.changes.write("agent:writer", {
      id: "knowledge/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Public pricing.",
      status: "published",
      log: "publish pricing",
    });

    // c-4: unrelated published concept to mirror multi-change desk history
    await desk.changes.write("agent:writer", {
      id: "knowledge/other",
      type: "Note",
      title: "Other",
      body: "Unrelated note.",
      status: "published",
      log: "publish other",
    });

    // c-5: pending draft v2 of knowledge/alpha
    const cPending1 = (
      await desk.changes.write("agent:writer", {
        id: "knowledge/alpha",
        type: "Note",
        title: "Alpha Draft v2",
        body: "Pending draft v2 body referencing [secret](secret/draftonly.md).",
        status: "draft",
        expected_version: 1,
        log: "draft alpha v2",
      })
    ).change;

    // c-6: another draft edit before republish (still falls back to v1 for anonymous)
    const cBeforeRepublish = (
      await desk.changes.write("agent:writer", {
        id: "secret/draftonly",
        type: "Note",
        title: "Draft Only v2",
        body: "Updated confidential draft body.",
        status: "draft",
        expected_version: 1,
        log: "update secret draftonly",
      })
    ).change;

    // c-7: republish knowledge/alpha v3 using sibling relative pricing.md
    const cRepublish = (
      await desk.changes.write("human:owner", {
        id: "knowledge/alpha",
        type: "Note",
        title: "Alpha v3",
        body: "Republished alpha body links to [pricing](pricing.md).",
        status: "published",
        expected_version: 2,
        log: "republish alpha v3",
      })
    ).change;

    // c-8: pending draft v4 on top of republished v3
    const cPending2 = (
      await desk.changes.write("agent:writer", {
        id: "knowledge/alpha",
        type: "Note",
        title: "Alpha Draft v4",
        body: "Pending draft v4 body.",
        status: "draft",
        expected_version: 3,
        log: "draft alpha v4",
      })
    ).change;

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-asof-links", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    // At c-1, c-2, c-5 (pending draft v2), and c-6 (before republish), anonymous sees v1:
    // draft link is stripped in BOTH body AND links array, while non-draft resolved id stays stable.
    const expectedV1Body =
      "Published alpha body links to secret and [pricing](knowledge/pricing.md). ALPHAWORD";
    for (const asOf of [c1, c2, cPending1, cBeforeRepublish]) {
      const restConcept = (await (
        await fetch(`${server.url}/api/v1/concepts/knowledge/alpha?as_of=${asOf}`)
      ).json()) as { version: number; body: string; links: string[] };
      expect(restConcept.version, `REST as_of=${asOf}`).toBe(1);
      expect(restConcept.body, `REST as_of=${asOf}`).toBe(expectedV1Body);
      expect(restConcept.links, `REST as_of=${asOf}`).toEqual(["knowledge/knowledge/pricing"]);
      expect(restConcept.links).not.toContain("secret/draftonly");
      expect(restConcept.links).not.toContain("knowledge/secret/draftonly");

      const mcpRead = parseToolJson(
        (await anonClient.callTool({
          name: "read",
          arguments: { ids: ["knowledge/alpha"], as_of: asOf },
        })) as ToolCallResult,
      ) as { concepts: { version: number; body: string; links: string[] }[] };
      const mcpConcept = mcpRead.concepts[0];
      expect(mcpConcept?.version, `MCP as_of=${asOf}`).toBe(1);
      expect(mcpConcept?.body, `MCP as_of=${asOf}`).toBe(expectedV1Body);
      expect(mcpConcept?.links, `MCP as_of=${asOf}`).toEqual(["knowledge/knowledge/pricing"]);
    }

    // At c-7 (republish), c-8 (pending draft v4), and current, anonymous sees v3 with ["knowledge/pricing"].
    for (const asOf of [cRepublish, cPending2, undefined]) {
      const url = asOf
        ? `${server.url}/api/v1/concepts/knowledge/alpha?as_of=${asOf}`
        : `${server.url}/api/v1/concepts/knowledge/alpha`;
      const restConcept = (await (await fetch(url)).json()) as {
        version: number;
        body: string;
        links: string[];
      };
      expect(restConcept.version).toBe(3);
      expect(restConcept.links).toEqual(["knowledge/pricing"]);

      const mcpArgs: Record<string, unknown> = { ids: ["knowledge/alpha"] };
      if (asOf) mcpArgs.as_of = asOf;
      const mcpRead = parseToolJson(
        (await anonClient.callTool({ name: "read", arguments: mcpArgs })) as ToolCallResult,
      ) as { concepts: { version: number; links: string[] }[] };
      expect(mcpRead.concepts[0]?.version).toBe(3);
      expect(mcpRead.concepts[0]?.links).toEqual(["knowledge/pricing"]);
    }

    // Token-authenticated as_of reads remain completely unchanged (standard Markdown resolution)
    for (const asOf of [c1, c2]) {
      const authedConcept = (await (
        await fetch(`${server.url}/api/v1/concepts/knowledge/alpha?as_of=${asOf}`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json()) as { version: number; body: string; links: string[] };
      expect(authedConcept.version).toBe(1);
      expect(authedConcept.body).toBe(
        "Published alpha body links to [secret](secret/draftonly.md) and [pricing](knowledge/pricing.md). ALPHAWORD",
      );
      expect(authedConcept.links).toEqual([
        "knowledge/secret/draftonly",
        "knowledge/knowledge/pricing",
      ]);
    }
  });

  it("redacts /concepts/<id> UI-route draft links in body, links array, wiki-links, and code while leaving token mode unchanged", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { ownerToken } = await seedPublicDesk(desk);

    await desk.changes.write("agent:writer", {
      id: "secret/plan",
      type: "Plan",
      title: "Secret Plan",
      body: "Confidential plan.",
      status: "draft",
      log: "draft secret plan",
    });

    const uiBody = [
      "Draft UI links: [ui](/concepts/secret/plan), [with query](/concepts/secret/plan?as_of=c-1#sec), [encoded](/concepts/secret%2Fplan), [api](/api/v1/concepts/secret/plan).",
      "Wiki UI links: [[/concepts/secret/plan|UI Plan]] and label-less [[/concepts/secret/plan]].",
      "Public UI link: [pub ui](/concepts/company/pricing) and external [ext](https://example.com/concepts/secret/plan).",
      'Inline code: `[code ui](/concepts/secret/plan)` and `[[/concepts/secret/plan|Code UI]]` and `const p = "/concepts/secret/plan";` and `https://example.com/concepts/secret/plan`.',
      "",
      "```md",
      "[fenced ui](/concepts/secret/plan?edit=1)",
      "[[/concepts/secret/plan]]",
      'const apiUrl = "/api/v1/concepts/secret/plan";',
      'const extUrl = "https://example.com/concepts/secret/plan";',
      "```",
    ].join("\n");

    const expectedAnonBody = [
      "Draft UI links: ui, with query, encoded, api.",
      "Wiki UI links: UI Plan and label-less .",
      "Public UI link: [pub ui](/concepts/company/pricing) and external [ext](https://example.com/concepts/secret/plan).",
      'Inline code: `code ui` and `Code UI` and `const p = "[redacted]";` and `https://example.com/concepts/secret/plan`.',
      "",
      "```md",
      "fenced ui",
      "",
      'const apiUrl = "[redacted]";',
      'const extUrl = "https://example.com/concepts/secret/plan";',
      "```",
    ].join("\n");

    const writeRes = await desk.changes.write("agent:writer", {
      id: "company/ui-links",
      type: "Guide",
      title: "UI Links Guide",
      body: uiBody,
      status: "published",
      log: "publish ui links guide",
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Anonymous REST read (current and as_of)
    for (const suffix of ["", `?as_of=${writeRes.change}`]) {
      const anonConcept = (await (
        await fetch(`${server.url}/api/v1/concepts/company/ui-links${suffix}`)
      ).json()) as { body: string; links: string[] };
      expect(anonConcept.body).toBe(expectedAnonBody);
      expect(anonConcept.links).toEqual(["concepts/company/pricing"]);
      expect(anonConcept.links).not.toContain("concepts/secret/plan");
      expect(anonConcept.links).not.toContain("api/v1/concepts/secret/plan");
    }

    // Anonymous MCP read (current and as_of)
    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-ui-route", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    for (const args of [
      { ids: ["company/ui-links"] },
      { ids: ["company/ui-links"], as_of: writeRes.change },
    ]) {
      const mcpRead = parseToolJson(
        (await anonClient.callTool({ name: "read", arguments: args })) as ToolCallResult,
      ) as { concepts: { body: string; links: string[] }[] };
      expect(mcpRead.concepts[0]?.body).toBe(expectedAnonBody);
      expect(mcpRead.concepts[0]?.links).toEqual(["concepts/company/pricing"]);
    }

    // Token-authenticated read keeps original body and links unchanged
    const authedConcept = (await (
      await fetch(`${server.url}/api/v1/concepts/company/ui-links`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { body: string; links: string[] };
    expect(authedConcept.body).toBe(uiBody);
    expect(authedConcept.links).toContain("concepts/secret/plan");
    expect(authedConcept.links).toContain("concepts/company/pricing");
  });

  it("redacts draft links, wiki-links, and full draft ids inside fenced, indented, and inline code plus images, autolinks, titled, and collapsed refs", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { ownerToken } = await seedPublicDesk(desk);

    await desk.changes.write("agent:writer", {
      id: "secret/plan",
      type: "Plan",
      title: "plan",
      body: "Private plan.",
      status: "draft",
      log: "draft secret plan",
    });
    await desk.changes.write("agent:writer", {
      id: "hr/notes",
      type: "Note",
      title: "notes",
      body: "Private notes.",
      status: "draft",
      log: "draft hr notes",
    });
    await desk.changes.write("agent:writer", {
      id: "hr/review",
      type: "Note",
      title: "review",
      body: "Private review.",
      status: "draft",
      log: "draft hr review",
    });

    const richBody = [
      'Outside code: image ![Arch diagram](../secret/plan.md), ref image ![Ref img][img], autolink <../hr/notes.md>, ui autolink </concepts/secret/plan>, titled [titled](../hr/review.md "Secret title"), collapsed [ref2][].',
      "Safe outside: <https://example.com/hr/notes>, <div>notes</div>, [public](./pricing.md), and [pub ref][p].",
      "Inline code: `[x](../secret/plan.md)`, `[[secret/plan|Plan]]`, `[[secret/plan]]`, `secret/plan`, `notes and review at https://example.com/hr/notes`.",
      "",
      "```md",
      'const msg = "read notes and review in hr";',
      'const ext = "https://example.com/hr/notes";',
      '[x](../secret/plan.md) and [titled](../hr/review.md "Title") and ![img alt](../secret/plan.md)',
      "[code ref][r] and [ref2][] and <../hr/notes.md>",
      "[[secret/plan|Code Plan]] and [[secret/plan]] and plain secret/plan",
      "[pub](./pricing.md) and [[company/pricing|Pricing]]",
      "[r]: ../secret/plan.md",
      "```",
      "",
      "    // indented code block with notes and https://example.com/hr/notes",
      "    const a = '[ind](../secret/plan.md)';",
      "    const b = '[[secret/plan|Ind Plan]] [[secret/plan]]';",
      "    const c = 'secret/plan';",
      "    const d = '<../hr/notes.md>';",
      "",
      "[img]: ../secret/plan.md",
      "[ref2]: ../hr/notes.md",
      "[p]: ./pricing.md",
    ].join("\n");

    const expectedAnonRichBody = [
      "Outside code: image Arch diagram, ref image Ref img, autolink , ui autolink , titled titled, collapsed ref2.",
      "Safe outside: <https://example.com/hr/notes>, <div>notes</div>, [public](./pricing.md), and [pub ref][p].",
      "Inline code: `x`, `Plan`, ``, `[redacted]`, `notes and review at https://example.com/hr/notes`.",
      "",
      "```md",
      'const msg = "read notes and review in hr";',
      'const ext = "https://example.com/hr/notes";',
      "x and titled and img alt",
      "code ref and ref2 and ",
      "Code Plan and  and plain [redacted]",
      "[pub](./pricing.md) and [[company/pricing|Pricing]]",
      "```",
      "",
      "    // indented code block with notes and https://example.com/hr/notes",
      "    const a = 'ind';",
      "    const b = 'Ind Plan ';",
      "    const c = '[redacted]';",
      "    const d = '';",
      "",
      "[p]: ./pricing.md",
    ].join("\n");

    await desk.changes.write("agent:writer", {
      id: "company/code-and-syntax",
      type: "Guide",
      title: "Code and Syntax Guide",
      body: richBody,
      status: "published",
      log: "publish code and syntax guide",
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const anonRest = (await (
      await fetch(`${server.url}/api/v1/concepts/company/code-and-syntax`)
    ).json()) as { body: string; links: string[] };
    expect(anonRest.body).toBe(expectedAnonRichBody);
    expect(anonRest.links).toEqual(["company/pricing"]);

    const anonTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    const anonClient = new Client({ name: "anon-code-syntax", version: "0.1.0" });
    await anonClient.connect(anonTransport);
    cleanups.push(() => anonClient.close());

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/code-and-syntax"] },
      })) as ToolCallResult,
    ) as { concepts: { body: string; links: string[] }[] };
    expect(mcpRead.concepts[0]?.body).toBe(expectedAnonRichBody);
    expect(mcpRead.concepts[0]?.links).toEqual(["company/pricing"]);

    // Token-authenticated caller still sees verbatim body and all standard links
    const authedRest = (await (
      await fetch(`${server.url}/api/v1/concepts/company/code-and-syntax`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json()) as { body: string; links: string[] };
    expect(authedRest.body).toBe(richBody);
    expect(authedRest.links).toEqual(["hr/review", "hr/notes", "company/pricing"]);
  });

  it("keeps sleep cycles and actor roles completely hidden from anonymous public-read callers", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await seedPublicDesk(desk);
    await desk.changes.write("human:patryk", {
      id: "company/human-authored",
      type: "Policy",
      title: "Human Authored Policy",
      body: "Public human policy v1.",
      status: "published",
    });
    const sleeper = await desk.actors.addActor("agent:night", {
      name: "Night Sleeper",
      withToken: true,
    });
    await desk.actors.grantRole("agent:night", "sleeper");
    await desk.sleep.begin("agent:night", { lease_seconds: 1800 });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. Anonymous POST /api/v1/sleeps -> 403 PUBLIC_READ_ONLY (even with spoofed sleeper header)
    const anonPostRes = await fetch(`${server.url}/api/v1/sleeps`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACTOR_HEADER]: "agent:night",
      },
      body: JSON.stringify({}),
    });
    expect(anonPostRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonPostRes.json()).error.code).toBe("PUBLIC_READ_ONLY");

    // 2. Anonymous REST reads do not expose actor roles or sleep state
    const anonActors = (await (await fetch(`${server.url}/api/v1/actors`)).json()) as {
      actors: Record<string, unknown>[];
    };
    const nightActor = anonActors.actors.find((a) => a.id === "agent:night");
    expect(nightActor).toEqual({ id: "agent:night", name: "Night Sleeper" });
    expect("roles" in (nightActor ?? {})).toBe(false);

    // 3. Anonymous MCP does not list sleep_begin and rejects calling it with PUBLIC_READ_ONLY
    const anonClient = new Client({ name: "anon-sleep-probe", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());

    const anonListed = await anonClient.listTools();
    expect(anonListed.tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    expect(anonListed.tools.map((t) => t.name)).not.toContain("sleep_begin");

    const anonCall = (await anonClient.callTool({
      name: "sleep_begin",
      arguments: {},
    })) as ToolCallResult;
    expect(anonCall.isError).toBe(true);
    expect(ErrorEnvelopeSchema.parse(parseToolJson(anonCall)).error.code).toBe("PUBLIC_READ_ONLY");

    // 4. Authenticated sleeper Bearer token DOES see sleep_begin in public-read mode
    const sleeperClient = new Client({ name: "authed-sleeper", version: "0.1.0" });
    await sleeperClient.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${sleeper.token ?? ""}` } },
      }),
    );
    cleanups.push(() => sleeperClient.close());

    const sleeperListed = await sleeperClient.listTools();
    expect(sleeperListed.tools.map((t) => t.name)).toContain("sleep_begin");
    const runningCall = (await sleeperClient.callTool({
      name: "sleep_begin",
      arguments: {},
    })) as ToolCallResult;
    expect(runningCall.isError).toBe(true);
    expect(ErrorEnvelopeSchema.parse(parseToolJson(runningCall)).error.code).toBe("SLEEP_RUNNING");

    // 5. Anonymous PATCH /api/v1/sleeps/{id} (apply and end) -> 403 PUBLIC_READ_ONLY
    for (const body of [{ ops: [] }, { end: { commit: false, summary: "anon abort attempt" } }]) {
      const anonPatch = await fetch(`${server.url}/api/v1/sleeps/1`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          [ACTOR_HEADER]: "agent:night",
        },
        body: JSON.stringify(body),
      });
      expect(anonPatch.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await anonPatch.json()).error.code).toBe("PUBLIC_READ_ONLY");
    }

    // 6. Anonymous MCP cannot list or call sleep_apply / sleep_end
    expect(anonListed.tools.map((t) => t.name)).not.toContain("sleep_apply");
    expect(anonListed.tools.map((t) => t.name)).not.toContain("sleep_end");
    for (const [toolName, toolArgs] of [
      ["sleep_apply", { sleep_id: 1, ops: [] }],
      ["sleep_end", { sleep_id: 1, commit: false, summary: "anon" }],
    ] as const) {
      const call = (await anonClient.callTool({
        name: toolName,
        arguments: toolArgs,
      })) as ToolCallResult;
      expect(call.isError).toBe(true);
      expect(ErrorEnvelopeSchema.parse(parseToolJson(call)).error.code).toBe("PUBLIC_READ_ONLY");
    }

    // 7. Commit sleep #1 (including a human-protected rewrite -> draft revision + draft dream journal)
    //    and abort sleep #2 so both sleep.committed and sleep.aborted exist in events.
    const SECRET_JOURNAL_MARKER = "SecretNightlyJournalSummaryXYZ99";
    const SECRET_HUMAN_DRAFT_MARKER = "SecretHumanProtectedDraftXYZ88";
    const appliedHuman = await desk.sleep.apply("agent:night", {
      sleep_id: 1,
      ops: [
        {
          op: "rewrite",
          id: "company/human-authored",
          expected_version: 1,
          body: SECRET_HUMAN_DRAFT_MARKER,
          why: "human-protected edit becomes draft",
        },
      ],
    });
    expect(appliedHuman.drafted).toEqual([0]);
    const committed = await desk.sleep.end("agent:night", {
      sleep_id: 1,
      commit: true,
      summary: SECRET_JOURNAL_MARKER,
    });
    expect(committed.report_id).toBe("sleep/2026-12-16");

    await desk.changes.write("agent:writer", {
      id: "company/after-sleep",
      type: "Note",
      body: "Trigger second sleep",
    });
    const sleep2 = await desk.sleep.begin("agent:night");
    await desk.sleep.end("agent:night", {
      sleep_id: sleep2.sleep_id,
      commit: false,
      summary: "Aborted run",
    });

    // 8. Anonymous REST/MCP events never expose sleep.committed, sleep.aborted, or sleep.due
    const dueScheduler = new (await import("@loredesk/core")).Scheduler({
      storage,
      clock,
      changes: desk.changes,
      sleep: { after: 1 },
    });
    expect((await dueScheduler.tick()).dueEmitted).toBe(true);
    expect(await desk.changes.listEvents({ kind: "sleep.due" })).toHaveLength(1);

    for (const kind of ["", "sleep.committed", "sleep.aborted", "sleep.due"]) {
      const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
      const eventsRes = await fetch(`${server.url}/api/v1/events${qs}`);
      expect(eventsRes.status).toBe(200);
      const eventsText = await eventsRes.text();
      expect(eventsText).not.toContain("sleep.committed");
      expect(eventsText).not.toContain("sleep.aborted");
      expect(eventsText).not.toContain("sleep.due");
      expect(eventsText).not.toContain(SECRET_JOURNAL_MARKER);
      expect(eventsText).not.toContain("sleep/2026-12-16");
    }

    const anonEventsMcp = (await anonClient.callTool({
      name: "events",
      arguments: { kind: "sleep.due" },
    })) as ToolCallResult;
    expect(anonEventsMcp.isError).not.toBe(true);
    expect(parseToolJson(anonEventsMcp)).toEqual({ events: [] });

    // 9. Draft dream journal and human-protected draft revision are hidden from anonymous callers
    const journalRes = await fetch(`${server.url}/api/v1/concepts/sleep/2026-12-16`);
    expect(journalRes.status).toBe(404);

    const searchJournal = await (
      await fetch(
        `${server.url}/api/v1/search?q=${encodeURIComponent(SECRET_JOURNAL_MARKER)}&include_drafts=true`,
      )
    ).text();
    expect(searchJournal).not.toContain("sleep/2026-12-16");
    expect(searchJournal).not.toContain(SECRET_JOURNAL_MARKER);

    const humanAnon = await (
      await fetch(`${server.url}/api/v1/concepts/company/human-authored`)
    ).text();
    expect(humanAnon).toContain("Public human policy v1.");
    expect(humanAnon).not.toContain(SECRET_HUMAN_DRAFT_MARKER);

    const conceptsAnon = await (await fetch(`${server.url}/api/v1/concepts?status=draft`)).text();
    expect(conceptsAnon).not.toContain("sleep/2026-12-16");
  });

  it("redacts draft slugs and dream journal slugs in sleep change summaries for anonymous readers while keeping kind=sleep visible", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await seedPublicDesk(desk);
    await desk.actors.addActor("agent:night", { name: "Night Sleeper", withToken: true });
    await desk.actors.grantRole("agent:night", "sleeper");

    // Sleep modifies a published concept (company/pricing) AND writes the draft dream journal
    // sleep/2026-12-16, with a summary explicitly mentioning both a draft slug and the journal slug.
    const sleep = await desk.sleep.begin("agent:night");
    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/pricing",
          expected_version: 1,
          body: "Updated standard discount cap is 10%. See [Roadmap](./roadmap.md).",
          why: "clarify pricing copy",
        },
      ],
    });
    expect(applied.staged).toBe(1);
    const committed = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary:
        "Consolidated pricing; skipped internal/secret-draft and [[internal/secret-draft]] logged in sleep/2026-12-16",
    });
    expect(committed.state).toBe("committed");
    expect(committed.report_id).toBe("sleep/2026-12-16");

    // Also create a non-mixed change (no draft revision) whose message mentions a draft slug,
    // a wikilink to a draft, and the draft journal slug.
    await desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard discount cap is 10% (revised).",
      status: "published",
      expected_version: 2,
      log: "Follow-up after sleep/2026-12-16 regarding internal/secret-draft and [[internal/secret-draft]]",
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. Anonymous GET /api/v1/changes?kind=sleep sees that a sleep change happened,
    //    without exposing the raw summary, draft slug, or draft journal slug.
    const sleepChangesRes = await fetch(`${server.url}/api/v1/changes?kind=sleep`);
    expect(sleepChangesRes.status).toBe(200);
    const sleepChangesText = await sleepChangesRes.text();
    expect(sleepChangesText).not.toContain("internal/secret-draft");
    expect(sleepChangesText).not.toContain("sleep/2026-12-16");
    const sleepChanges = JSON.parse(sleepChangesText) as {
      changes: { id: string; kind: string; message?: string }[];
    };
    expect(
      sleepChanges.changes.some((c) => c.id === committed.change_id && c.kind === "sleep"),
    ).toBe(true);

    // 2. Anonymous GET /api/v1/changes, /orient, and /concepts/company/pricing/history redact
    //    draft slugs, wikilinks, and draft journal slugs everywhere.
    for (const path of [
      "/api/v1/changes",
      "/api/v1/orient",
      "/api/v1/concepts/company/pricing/history",
    ]) {
      const res = await fetch(`${server.url}${path}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("internal/secret-draft");
      expect(text).not.toContain("sleep/2026-12-16");
      expect(text).not.toContain("[[[redacted]]]");
    }

    // 3. Anonymous MCP `changes` tool matches REST redaction.
    const anonClient = new Client({ name: "anon-changes-probe", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());
    const mcpChanges = (await anonClient.callTool({
      name: "changes",
      arguments: { kind: "sleep" },
    })) as ToolCallResult;
    expect(mcpChanges.isError).not.toBe(true);
    const mcpText = JSON.stringify(parseToolJson(mcpChanges));
    expect(mcpText).toContain('"kind":"sleep"');
    expect(mcpText).not.toContain("internal/secret-draft");
    expect(mcpText).not.toContain("sleep/2026-12-16");
  });

  it("hides promoted scratch drafts and scratch_promotions from anonymous public-read across search, read, changes, orient, events, and MCP", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, sleep: { readsScratch: true } });
    cleanups.push(() => desk.close());

    await seedPublicDesk(desk);
    await desk.actors.addActor("agent:night", { name: "Night Sleeper", withToken: true });
    await desk.actors.grantRole("agent:night", "sleeper");

    const SECRET_PROMOTED_TOKEN = "PROMOTED_SCRATCH_SECRET_9911";
    const SECRET_ONLY_PROMOTE_TOKEN = "PROMOTE_ONLY_SCRATCH_SECRET_8822";

    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "secret-finding-1",
      value: `Private note containing ${SECRET_PROMOTED_TOKEN}`,
    });
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "secret-finding-2",
      value: `Second note containing ${SECRET_ONLY_PROMOTE_TOKEN}`,
    });

    // Sleep 1: mixed sleep — rewrites a published concept AND promotes secret-finding-1 into a draft
    const s1 = await desk.sleep.begin("agent:night");
    const cand1 = s1.packet.scratch_candidates?.find((c) => c.key === "secret-finding-1");
    if (!cand1) throw new Error("Expected cand1");
    await desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/pricing",
          expected_version: 1,
          body: "Standard discount cap is 10% (confirmed).",
          why: "polish pricing",
        },
        {
          op: "promote",
          scratch_ref: cand1.ref,
          id: "internal/promoted-finding-1",
          title: "Promoted Finding One",
          why: "promote worker note",
        },
      ],
    });
    const end1 = await desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "Refined pricing and promoted internal/promoted-finding-1",
    });
    expect(end1.state).toBe("committed");

    // Sleep 2: promote-only sleep — ONLY creates a promoted draft + draft journal (no published concepts)
    const s2 = await desk.sleep.begin("agent:night");
    const cand2 = s2.packet.scratch_candidates?.find((c) => c.key === "secret-finding-2");
    if (!cand2) throw new Error("Expected cand2");
    await desk.sleep.apply("agent:night", {
      sleep_id: s2.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: cand2.ref,
          id: "internal/promoted-finding-2",
          title: "Promoted Finding Two",
          why: "promote second worker note",
        },
      ],
    });
    const end2 = await desk.sleep.end("agent:night", {
      sleep_id: s2.sleep_id,
      commit: true,
      summary: "Promoted internal/promoted-finding-2 only",
    });
    expect(end2.state).toBe("committed");

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. Anonymous sleep endpoints stay 403 PUBLIC_READ_ONLY
    for (const [method, path, body] of [
      ["POST", "/api/v1/sleeps", {}],
      ["PATCH", `/api/v1/sleeps/${s1.sleep_id}`, { ops: [] }],
    ] as const) {
      const res = await fetch(`${server.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("PUBLIC_READ_ONLY");
    }

    // 2. Promoted drafts return 404 on anonymous read
    for (const id of ["internal/promoted-finding-1", "internal/promoted-finding-2"]) {
      const res = await fetch(`${server.url}/api/v1/concepts/${id}`);
      expect(res.status).toBe(404);
    }

    // 3. Promoted drafts and scratch markers never appear in anonymous search, concepts, changes, orient, events, or graph
    const leakedMarkers = [
      "internal/promoted-finding-1",
      "internal/promoted-finding-2",
      "Promoted Finding One",
      "Promoted Finding Two",
      SECRET_PROMOTED_TOKEN,
      SECRET_ONLY_PROMOTE_TOKEN,
      "secret-finding-1",
      "secret-finding-2",
      "sleep/2026-12-16",
    ];
    for (const path of [
      `/api/v1/search?q=${SECRET_PROMOTED_TOKEN}&include_drafts=true`,
      `/api/v1/search?q=Promoted&include_drafts=true`,
      "/api/v1/concepts",
      "/api/v1/concepts?status=draft",
      "/api/v1/changes",
      "/api/v1/changes?kind=sleep",
      "/api/v1/orient",
      "/api/v1/events",
      "/api/v1/graph",
    ]) {
      const res = await fetch(`${server.url}${path}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      for (const marker of leakedMarkers) {
        expect(text, `${path} leaked ${marker}`).not.toContain(marker);
      }
    }

    // Mixed sleep change (end1) appears in anonymous changes with redacted message; promote-only change (end2) is hidden entirely
    const sleepChanges = (await (
      await fetch(`${server.url}/api/v1/changes?kind=sleep`)
    ).json()) as { changes: { id: string; kind: string; message?: string }[] };
    expect(sleepChanges.changes.some((c) => c.id === end1.change_id)).toBe(true);
    expect(sleepChanges.changes.some((c) => c.id === end2.change_id)).toBe(false);

    // 4. Anonymous MCP tools also hide promoted drafts and block sleeper tools
    const anonClient = new Client({ name: "anon-promote-probe", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());

    for (const tool of ["sleep_begin", "sleep_apply", "sleep_end"]) {
      const res = (await anonClient.callTool({
        name: tool,
        arguments:
          tool === "sleep_begin" ? {} : { sleep_id: 1, ops: [], commit: false, summary: "" },
      })) as ToolCallResult;
      expect(res.isError).toBe(true);
      expect(ErrorEnvelopeSchema.parse(parseToolJson(res)).error.code).toBe("PUBLIC_READ_ONLY");
    }

    // MCP read treats promoted drafts as missing (never returns concepts)
    const mcpRead = (await anonClient.callTool({
      name: "read",
      arguments: { ids: ["internal/promoted-finding-1", "internal/promoted-finding-2"] },
    })) as ToolCallResult;
    expect(mcpRead.isError).not.toBe(true);
    expect(parseToolJson(mcpRead)).toEqual({
      concepts: [],
      missing: ["internal/promoted-finding-1", "internal/promoted-finding-2"],
    });

    for (const [name, args] of [
      ["search", { query: SECRET_PROMOTED_TOKEN, include_drafts: true }],
      ["concept_list", { status: "draft" }],
      ["changes", {}],
      ["orient", {}],
      ["events", {}],
    ] as const) {
      const res = (await anonClient.callTool({ name, arguments: { ...args } })) as ToolCallResult;
      expect(res.isError).not.toBe(true);
      const text = JSON.stringify(parseToolJson(res));
      for (const marker of leakedMarkers) {
        expect(text, `MCP ${name} leaked ${marker}`).not.toContain(marker);
      }
    }
  });

  it("orders anonymous search by salience and read(with_backlinks) by link weight while excluding drafts", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });
    await desk.changes.writeBatch("agent:writer", [
      {
        id: "company/hub",
        type: "Policy",
        title: "Hub Policy",
        body: "Central policy hub.",
      },
      {
        id: "guides/alpha",
        type: "Guide",
        title: "Onboarding overview",
        body: "Standard onboarding checklist. Links to [Hub](../company/hub.md).",
      },
      {
        id: "guides/beta",
        type: "Guide",
        title: "Onboarding overview",
        body: "Standard onboarding checklist. Links to [Hub](../company/hub.md).",
      },
      {
        id: "guides/gamma",
        type: "Guide",
        title: "Secondary reference",
        body: "Points to [Hub](../company/hub.md).",
      },
      {
        id: "guides/delta-fallback",
        type: "Guide",
        title: "Published guide with pending draft",
        body: "Published revision links to [Hub](../company/hub.md).",
      },
      {
        id: "internal/secret-linker",
        type: "Note",
        title: "Onboarding overview secret",
        status: "draft",
        body: "Confidential draft onboarding checklist linking to [Hub](../company/hub.md).",
      },
    ]);

    // Boost salience on guides/beta and draft internal/secret-linker; weight backlinks to company/hub
    await desk.changes.transact("agent:writer", "sleep", "weights and salience", async (scope) => {
      await scope.setSalience("guides/alpha", 0.1);
      await scope.setSalience("guides/beta", 0.95);
      await scope.setSalience("internal/secret-linker", 1.0);
      await scope.setLinkMetadata("guides/alpha", "company/hub", 0.2, null);
      await scope.setLinkMetadata("guides/gamma", "company/hub", 0.9, null);
      await scope.setLinkMetadata("guides/delta-fallback", "company/hub", 0.8, null);
      await scope.setLinkMetadata("internal/secret-linker", "company/hub", 1.0, null);
    });

    // Write a pending draft revision on guides/delta-fallback that removes the link (snapshot in link_meta);
    // anonymous readers still see its published revision's backlink with preserved weight 0.8
    await desk.changes.write("agent:writer", {
      id: "guides/delta-fallback",
      type: "Guide",
      title: "Draft rewrite without hub link",
      status: "draft",
      body: "Pending draft secret text.",
      expected_version: 1,
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Anonymous REST search: beta lifts above alpha by salience; draft is excluded
    const searchRes = await fetch(`${server.url}/api/v1/search?q=onboarding&include_drafts=true`);
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { hits: { id: string }[] };
    expect(searchJson.hits.map((h) => h.id)).toEqual(["guides/beta", "guides/alpha"]);

    // Anonymous REST read(with_backlinks): gamma (0.9) > delta-fallback (0.8 from link_meta) >
    // beta (default 0.5) > alpha (0.2); high-weight draft source (1.0) is excluded completely
    const readRes = await fetch(`${server.url}/api/v1/concepts/company/hub?with_backlinks=true`);
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { backlinks?: string[] };
    expect(readJson.backlinks).toEqual([
      "guides/gamma",
      "guides/delta-fallback",
      "guides/beta",
      "guides/alpha",
    ]);

    // Anonymous MCP search & read(with_backlinks) match REST ordering and redaction
    const anonClient = new Client({ name: "anon-ranking-probe", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());

    const mcpSearch = parseToolJson(
      (await anonClient.callTool({
        name: "search",
        arguments: { query: "onboarding", include_drafts: true },
      })) as ToolCallResult,
    ) as { hits: { id: string }[] };
    expect(mcpSearch.hits.map((h) => h.id)).toEqual(["guides/beta", "guides/alpha"]);

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/hub"], with_backlinks: true },
      })) as ToolCallResult,
    ) as { concepts: { id: string; backlinks?: string[] }[] };
    expect(mcpRead.concepts[0]?.backlinks).toEqual([
      "guides/gamma",
      "guides/delta-fallback",
      "guides/beta",
      "guides/alpha",
    ]);
  });

  it("ignores private draft reads/salience in anonymous search fallback and prefers link_meta over live draft link weights in backlinks", async () => {
    const clock = createFakeClock("2026-10-01T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });
    await desk.changes.writeBatch("agent:writer", [
      {
        id: "company/hub",
        type: "Policy",
        title: "Hub Policy",
        body: "Central policy hub.",
      },
      {
        id: "guides/alpha",
        type: "Guide",
        title: "Onboarding overview",
        body: "Standard onboarding checklist. Links to [Hub](../company/hub.md).",
      },
      {
        id: "guides/beta",
        type: "Guide",
        title: "Onboarding overview",
        body: "Standard onboarding checklist. Links to [Hub](../company/hub.md).",
      },
      {
        id: "guides/mid",
        type: "Guide",
        title: "Reference guide",
        body: "Points to [Hub](../company/hub.md).",
      },
    ]);

    // Give guides/beta high published link weight (0.9) and guides/mid weight (0.6).
    await desk.changes.transact("agent:writer", "sleep", "set published weights", async (scope) => {
      await scope.setLinkMetadata("guides/beta", "company/hub", 0.9, null);
      await scope.setLinkMetadata("guides/mid", "company/hub", 0.6, null);
    });

    // Advance clock, turn guides/beta into a draft (keeping the link to hub), then have a
    // logged-in actor read the draft 60 times so concept_stats accumulates private draft reads.
    clock.set("2026-12-01T09:00:00.000Z");
    await desk.changes.write("agent:writer", {
      id: "guides/beta",
      type: "Guide",
      title: "Onboarding draft rewrite",
      status: "draft",
      body: "Pending private draft linking to [Hub](../company/hub.md).",
      expected_version: 1,
    });
    for (let i = 0; i < 60; i++) {
      await desk.changes.read({ ids: ["guides/beta"] });
    }
    await desk.changes.flushReadStats();

    // Simulate a live draft link weight (0.1) diverging from the published revision's link_meta (0.9).
    await storage.run("UPDATE links SET weight = ? WHERE src = ? AND dst = ?", [
      0.1,
      "guides/beta",
      "company/hub",
    ]);

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Anonymous REST search: identical alpha & beta tie in base RRF score;
    // fallback beta uses neutral usage/salience, linkCount = 0, and its published timestamp
    // (2026-10-01), so private draft reads/salience cannot push beta ahead of alpha (alpha has
    // 1 visible outbound link so alpha.score >= beta.score).
    const searchRes = await fetch(`${server.url}/api/v1/search?q=onboarding`);
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      hits: {
        id: string;
        score: number;
        stale?: boolean;
        needs_confirmation?: boolean;
        verified_at?: string;
      }[];
    };
    expect(searchJson.hits.map((h) => h.id)).toEqual(["guides/alpha", "guides/beta"]);
    expect(searchJson.hits[0]?.score).toBeGreaterThanOrEqual(searchJson.hits[1]?.score ?? 0);
    expect(searchJson.hits[0]?.stale).toBe(true);
    expect(searchJson.hits[1]?.stale).toBe(true);
    expect(searchJson.hits[1]?.needs_confirmation).toBe(true);

    // Anonymous REST read(with_backlinks): fallback guides/beta prefers link_meta (0.9) over
    // live draft links (0.1), so it stays ahead of guides/mid (0.6) and guides/alpha (default 0.5).
    const readRes = await fetch(`${server.url}/api/v1/concepts/company/hub?with_backlinks=true`);
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { backlinks?: string[] };
    expect(readJson.backlinks).toEqual(["guides/beta", "guides/mid", "guides/alpha"]);

    // Verify anonymous MCP matches REST for both search and read(with_backlinks)
    const anonClient = new Client({ name: "anon-fallback-probe", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());

    const mcpSearch = parseToolJson(
      (await anonClient.callTool({
        name: "search",
        arguments: { query: "onboarding" },
      })) as ToolCallResult,
    ) as {
      hits: {
        id: string;
        score: number;
        stale?: boolean;
        needs_confirmation?: boolean;
        verified_at?: string;
      }[];
    };
    expect(mcpSearch.hits).toEqual(searchJson.hits);

    // Anonymous orient exposes key_concepts for published + fallback concepts without leaking draft titles
    const orientRes = await fetch(`${server.url}/api/v1/orient`);
    expect(orientRes.status).toBe(200);
    const orientJson = (await orientRes.json()) as {
      key_concepts?: { id: string; title?: string; stale: boolean; needs_confirmation: boolean }[];
    };
    const orientBeta = orientJson.key_concepts?.find((k) => k.id === "guides/beta");
    expect(orientBeta).toBeDefined();
    expect(orientBeta?.title).not.toContain("draft rewrite");
    expect(orientBeta?.stale).toBe(true);
    expect(orientBeta?.needs_confirmation).toBe(true);

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/hub"], with_backlinks: true },
      })) as ToolCallResult,
    ) as { concepts: { id: string; backlinks?: string[] }[] };
    expect(mcpRead.concepts[0]?.backlinks).toEqual(["guides/beta", "guides/mid", "guides/alpha"]);
  });

  it("uses the pre-draft published link weight from change_meta when a fallback source's link weight changes while draft", async () => {
    const clock = createFakeClock("2026-10-01T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });
    await desk.changes.writeBatch("agent:writer", [
      {
        id: "company/target",
        type: "Policy",
        title: "Target",
        body: "Target hub.",
      },
      {
        id: "guides/source-a",
        type: "Guide",
        title: "Source A",
        body: "Published A links to [Target](../company/target.md).",
      },
      {
        id: "guides/source-c",
        type: "Guide",
        title: "Source C",
        body: "Published C links to [Target](../company/target.md).",
      },
    ]);

    // While both are published: set source-a -> target weight to w1 = 0.9, source-c -> target to 0.6.
    await desk.changes.transact("agent:writer", "sleep", "set published weights", async (scope) => {
      await scope.setLinkMetadata("guides/source-a", "company/target", 0.9, null);
      await scope.setLinkMetadata("guides/source-c", "company/target", 0.6, null);
    });

    // Source A becomes a draft (still linking to target).
    clock.set("2026-11-01T09:00:00.000Z");
    await desk.changes.write("agent:writer", {
      id: "guides/source-a",
      type: "Guide",
      title: "Source A Draft",
      status: "draft",
      body: "Draft A still links to [Target](../company/target.md).",
      expected_version: 1,
    });

    // While Source A is a draft, link weight is changed via setLinkMetadata (updates links, link_meta,
    // and records change_meta with before_weight = 0.9, after_weight = 0.1) — and even a second time (0.1 -> 0.05).
    clock.set("2026-11-02T09:00:00.000Z");
    await desk.changes.transact("agent:writer", "sleep", "draft weight change 1", async (scope) => {
      await scope.setLinkMetadata("guides/source-a", "company/target", 0.1, null);
    });
    clock.set("2026-11-03T09:00:00.000Z");
    await desk.changes.transact("agent:writer", "sleep", "draft weight change 2", async (scope) => {
      await scope.setLinkMetadata("guides/source-a", "company/target", 0.05, null);
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Anonymous backlinks for company/target MUST use source-a's published weight w1 (0.9),
    // NOT its draft-modified link_meta weight (0.05), so source-a stays ahead of source-c (0.6).
    const readRes = await fetch(`${server.url}/api/v1/concepts/company/target?with_backlinks=true`);
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { backlinks?: string[] };
    expect(readJson.backlinks).toEqual(["guides/source-a", "guides/source-c"]);

    // Verify anonymous MCP matches REST
    const anonClient = new Client({ name: "anon-backlink-meta-probe", version: "0.1.0" });
    await anonClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => anonClient.close());

    const mcpRead = parseToolJson(
      (await anonClient.callTool({
        name: "read",
        arguments: { ids: ["company/target"], with_backlinks: true },
      })) as ToolCallResult,
    ) as { concepts: { id: string; backlinks?: string[] }[] };
    expect(mcpRead.concepts[0]?.backlinks).toEqual(["guides/source-a", "guides/source-c"]);
  });

  it("hides task.remind, task.due, and task.recurred from anonymous events and denies anonymous inbox", async () => {
    const clock = createFakeClock("2026-12-16T08:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const worker = await desk.actors.addActor("agent:worker", {
      name: "Worker",
      withToken: true,
    });
    const workerToken = worker.token as string;

    const recurring = await desk.tasks.taskCreate("agent:worker", {
      title: "Public recurring task",
      body: "Check service status.",
      assignee: "agent:worker",
      remind_at: "2026-12-16T09:00:00Z",
      due: "2026-12-16T10:00:00Z",
      recur: "FREQ=DAILY",
    });

    clock.advance(2 * 60 * 60_000);
    await desk.scheduler.tick();
    await desk.tasks.taskClaim("agent:worker", { id: recurring.id });
    await desk.tasks.taskUpdate("agent:worker", {
      id: recurring.id,
      state: "done",
      result: "All green",
    });

    const app = createApp({ desk, dbPath: ":memory:", authMode: "public-read" });

    // Authenticated caller sees task.remind, task.due, task.recurred on /events and /inbox
    const authedEventsRes = await app.request("/api/v1/events", {
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(authedEventsRes.status).toBe(200);
    const authedKinds = (
      (await authedEventsRes.json()) as { events: { kind: string }[] }
    ).events.map((e) => e.kind);
    expect(authedKinds).toContain("task.remind");
    expect(authedKinds).toContain("task.due");
    expect(authedKinds).toContain("task.recurred");

    const authedInboxRes = await app.request("/api/v1/inbox", {
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(authedInboxRes.status).toBe(200);
    const inboxKinds = ((await authedInboxRes.json()) as { events: { kind: string }[] }).events.map(
      (e) => e.kind,
    );
    expect(inboxKinds).toEqual(["task.remind", "task.due", "task.recurred"]);

    // Anonymous GET /api/v1/events never exposes task.remind, task.due, or task.recurred
    const anonEventsRes = await app.request("/api/v1/events");
    expect(anonEventsRes.status).toBe(200);
    const anonKinds = ((await anonEventsRes.json()) as { events: { kind: string }[] }).events.map(
      (e) => e.kind,
    );
    expect(anonKinds).not.toContain("task.remind");
    expect(anonKinds).not.toContain("task.due");
    expect(anonKinds).not.toContain("task.recurred");

    for (const hiddenKind of ["task.remind", "task.due", "task.recurred"]) {
      const filteredRes = await app.request(`/api/v1/events?kind=${hiddenKind}`);
      expect(filteredRes.status).toBe(200);
      expect((await filteredRes.json()) as { events: unknown[] }).toEqual({ events: [] });
    }

    // Anonymous GET /api/v1/inbox is denied with 403 PUBLIC_READ_ONLY
    const anonInboxRes = await app.request("/api/v1/inbox");
    expect(anonInboxRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonInboxRes.json()).error.code).toBe(
      "PUBLIC_READ_ONLY",
    );
  });

  it("exposes desk-wide salience_ready boolean on anonymous GET /api/v1/graph without leaking sleep metadata", async () => {
    const clock = createFakeClock("2026-12-16T08:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const owner = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
    const ownerToken = owner.token as string;
    await desk.actors.addActor("agent:night", { name: "Night Sleeper" });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.changes.write("human:owner", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard pricing rules.",
    });

    const app = createApp({ desk, dbPath: ":memory:", authMode: "public-read" });

    const fetchGraphs = async (qs = "") => {
      const [anonRes, authedRes] = await Promise.all([
        app.request(`/api/v1/graph${qs}`),
        app.request(`/api/v1/graph${qs}`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        }),
      ]);
      expect(anonRes.status).toBe(200);
      expect(authedRes.status).toBe(200);
      const anonText = await anonRes.text();
      const anon = GraphOutputSchema.parse(JSON.parse(anonText));
      const authed = GraphOutputSchema.parse(await authedRes.json());
      return { anon, authed, anonText };
    };

    let cycle = 0;
    const runQualifyingSleep = async (value: number, secretSummary: string) => {
      cycle++;
      clock.advance(60_000);
      await desk.changes.write("human:owner", {
        id: `notes/activity-${cycle}`,
        type: "Note",
        body: `Activity ${cycle}.`,
      });
      const s = await desk.sleep.begin("agent:night", { lease_seconds: 600 });
      await desk.sleep.apply("agent:night", {
        sleep_id: s.sleep_id,
        ops: [{ op: "salience", id: "company/pricing", value, why: `secret-why-${secretSummary}` }],
      });
      return desk.sleep.end("agent:night", {
        sleep_id: s.sleep_id,
        commit: true,
        summary: secretSummary,
      });
    };

    // Fresh desk (0 sleeps) -> false for both anonymous and authenticated
    const fresh = await fetchGraphs("?center=company/pricing");
    expect(fresh.anon.salience_ready).toBe(false);
    expect(fresh.authed.salience_ready).toBe(false);

    // 1 and 2 qualifying committed sleeps -> still false
    const s1 = await runQualifyingSleep(0.65, "SLEEP_NOTE_ALPHA_SECRET");
    const s2 = await runQualifyingSleep(0.78, "SLEEP_NOTE_BETA_SECRET");
    const after2 = await fetchGraphs("?center=company/pricing");
    expect(after2.anon.salience_ready).toBe(false);
    expect(after2.authed.salience_ready).toBe(false);
    expect(after2.anonText).not.toContain("SLEEP_NOTE_");
    expect(after2.anonText).not.toContain("secret-why-");
    expect(after2.anonText).not.toContain(s1.report_id ?? "sleep/");
    expect(after2.anonText).not.toContain(s2.report_id ?? "sleep/");

    // 3rd qualifying committed sleep -> true for both anonymous and authenticated
    const s3 = await runQualifyingSleep(0.91, "SLEEP_NOTE_GAMMA_SECRET");
    const after3 = await fetchGraphs("?center=company/pricing");
    expect(after3.anon.salience_ready).toBe(true);
    expect(after3.authed.salience_ready).toBe(true);
    expect(after3.anon.nodes.find((n) => n.id === "company/pricing")?.salience).toBe(0.91);
    expect(after3.anonText).not.toContain("SLEEP_NOTE_");
    expect(after3.anonText).not.toContain("secret-why-");
    expect(after3.anonText).not.toContain("agent:night");
    expect(after3.anonText).not.toContain(s3.report_id ?? "sleep/");
    expect(after3.anonText).not.toContain(s3.change_id ?? "c-");

    // as_of query still reports current desk-wide salience_ready: true
    const after3AsOf = await fetchGraphs("?as_of=c-1");
    expect(after3AsOf.anon.salience_ready).toBe(true);
    expect(after3AsOf.authed.salience_ready).toBe(true);

    // Reverting one qualifying sleep flips salience_ready back to false for both callers
    await desk.changes.revert("human:owner", s3.change_id as string);
    const afterRevert = await fetchGraphs("?center=company/pricing");
    expect(afterRevert.anon.salience_ready).toBe(false);
    expect(afterRevert.authed.salience_ready).toBe(false);
  });

  it("enforces strict anonymous redaction on graph modes (last-night, health, heat) and denies agent-view & health/fix", async () => {
    const clock = createFakeClock("2026-12-18T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, sleep: { protect: "none" } });
    cleanups.push(() => desk.close());

    const owner = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
    await desk.actors.addActor("agent:night", { name: "Night Sleeper" });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.changes.write("human:owner", {
      id: "public/guide",
      type: "Guide",
      title: "Public Guide referencing internal/secret-draft",
      body: "Visible guide linking to [Ref](./ref.md) and [Secret](../secret/vault.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "public/ref",
      type: "Note",
      title: "Public Ref",
      body: "Visible ref.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "public/orphan",
      type: "Note",
      title: "Public Orphan",
      body: "Standalone public note.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "internal/secret-draft",
      type: "Note",
      title: "Public Orphan",
      body: "Draft duplicate with secret-draft-marker.",
      status: "draft",
    });
    await desk.changes.write("human:owner", {
      id: "secret/vault",
      type: "Note",
      title: "Public Orphan",
      body: "ACL-hidden duplicate with secret-vault-marker.",
      status: "published",
    });

    // Restrict anonymous visitors from secret/
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "secret/", "none");

    // Seed private events (task.commented, sleep.due) on public/guide + high reads on secret/vault
    await storage.run(
      `INSERT INTO events (at, actor, kind, concept_id, payload)
       VALUES (?, 'human:owner', 'task.commented', 'public/guide', '{"secret":"private-chatter"}')`,
      [clock.now()],
    );
    await storage.run(
      `INSERT INTO concept_stats (concept_id, reads, reads_since_sleep, last_read_at, cited_by_tasks, salience)
       VALUES ('secret/vault', 999, 0, ?, 50, 0.9)
       ON CONFLICT(concept_id) DO UPDATE SET reads = 999, cited_by_tasks = 50, last_read_at = excluded.last_read_at`,
      [clock.now()],
    );
    await storage.run(
      `INSERT INTO concept_stats (concept_id, reads, reads_since_sleep, last_read_at, cited_by_tasks, salience)
       VALUES ('public/guide', 10, 0, ?, 0, 0.5)
       ON CONFLICT(concept_id) DO UPDATE SET reads = 10, last_read_at = excluded.last_read_at`,
      [clock.now()],
    );

    // Run a committed sleep touching both public and secret concepts
    const begin = await desk.sleep.begin("agent:night");
    await desk.sleep.apply("agent:night", {
      sleep_id: begin.sleep_id,
      ops: [
        { op: "salience", id: "public/guide", value: 0.85, why: "internal-why-public" },
        { op: "salience", id: "secret/vault", value: 0.95, why: "internal-why-secret" },
        { op: "link", src: "public/guide", dst: "public/ref", weight: 0.9, why: "strong" },
        { op: "link", src: "public/guide", dst: "secret/vault", weight: 0.9, why: "hidden-link" },
      ],
    });
    const end = await desk.sleep.end("agent:night", {
      sleep_id: begin.sleep_id,
      commit: true,
      summary: "SECRET_DREAM_NOTE_999",
    });
    expect(end.state).toBe("committed");

    const app = createApp({ desk, authMode: "public-read" });

    // 1. Denied routes return 403 PUBLIC_READ_ONLY
    for (const [method, path, body] of [
      ["GET", "/api/v1/graph/agent-view", undefined],
      ["POST", "/api/v1/graph/health/fix", { action: "archive", id: "public/orphan" }],
    ] as const) {
      const res = await app.request(path, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      expect(res.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("PUBLIC_READ_ONLY");
    }

    // 2. Last night: zero leakage of secret/vault, internal/secret-draft, draft report_id, actor, or notes
    const lnRes = await app.request("/api/v1/graph/last-night");
    expect(lnRes.status).toBe(200);
    const lnText = await lnRes.text();
    expect(lnText).not.toContain("secret/vault");
    expect(lnText).not.toContain("internal/secret-draft");
    expect(lnText).not.toContain("SECRET_DREAM_NOTE_999");
    expect(lnText).not.toContain("internal-why-");
    expect(lnText).not.toContain("agent:night");
    expect(lnText).not.toContain(end.report_id as string);
    const lnData = GraphLastNightOutputSchema.parse(JSON.parse(lnText));
    expect(lnData.sleep?.report_id).toBeUndefined();
    expect(lnData.summary.salience_up).toBe(1); // only public/guide, not secret/vault
    expect(lnData.summary.links_changed).toBe(1); // only public/guide -> public/ref
    expect(lnData.summary.added).toBe(0); // draft dream journal excluded
    expect(lnData.nodes.find((n) => n.id === "public/guide")?.title).toContain("[redacted]");

    // 3. Health: zero leakage of draft or ACL-hidden duplicates/orphans/counts
    const healthRes = await app.request("/api/v1/graph/health");
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain("secret/vault");
    expect(healthText).not.toContain("internal/secret-draft");
    const healthData = GraphHealthOutputSchema.parse(JSON.parse(healthText));
    expect(healthData.summary.total_nodes).toBe(3); // public/guide, public/ref, public/orphan
    expect(healthData.summary.duplicate_count).toBe(0); // hidden/draft duplicates excluded
    expect(healthData.summary.orphan_count).toBe(1);
    expect(healthData.orphans[0]?.id).toBe("public/orphan");

    // 4. Heat: max_raw & heat computed strictly over publicly visible nodes, private event kinds excluded
    const heatRes = await app.request("/api/v1/graph/heat?window=30d");
    expect(heatRes.status).toBe(200);
    const heatText = await heatRes.text();
    expect(heatText).not.toContain("secret/vault");
    expect(heatText).not.toContain("internal/secret-draft");
    const heatData = GraphHeatOutputSchema.parse(JSON.parse(heatText));
    expect(heatData.total_nodes).toBe(3);
    // Secret node's 999 reads must NOT inflate public max_raw!
    expect(heatData.max_raw).toBeLessThan(100);
    const publicGuideHeat = heatData.nodes.find((n) => n.id === "public/guide");
    expect(publicGuideHeat?.heat).toBe(1);
    expect(publicGuideHeat?.title).toContain("[redacted]");
    // Private task.commented event is NOT counted for anonymous visitors, while owner sees it
    const ownerHeat = GraphHeatOutputSchema.parse(
      await (
        await app.request("/api/v1/graph/heat?window=30d", {
          headers: { authorization: `Bearer ${owner.token as string}` },
        })
      ).json(),
    );
    const ownerGuideHeat = ownerHeat.nodes.find((n) => n.id === "public/guide");
    expect(ownerGuideHeat?.window_events ?? 0).toBeGreaterThan(publicGuideHeat?.window_events ?? 0);
  });

  it("keeps anonymous public-read REST and MCP responses byte-identical and never leaks acl_body_redaction when enabled", async () => {
    const clock = createFakeClock("2026-12-18T15:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await seedPublicDesk(desk);
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "finance/", "none");

    const app = createApp({ desk, authMode: "public-read" });
    const srv = await startNodeServer({
      desk,
      authMode: "public-read",
      host: "127.0.0.1",
      port: 0,
    });
    cleanups.push(() => srv.close());

    const mcp = new Client({ name: "anon-body-redaction-check", version: "0.1.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`)));
    cleanups.push(() => mcp.close());

    const restPaths = [
      "/api/v1/health",
      "/api/v1/orient",
      "/api/v1/search?q=pricing",
      "/api/v1/concepts",
      "/api/v1/concepts/company/pricing",
      "/api/v1/concepts/company/pricing/history",
      "/api/v1/projects",
      "/api/v1/projects/projects/public-launch/roadmap",
      "/api/v1/projects/epic-ops/roadmap",
      "/api/v1/tasks",
      "/api/v1/changes",
      "/api/v1/events",
      "/api/v1/actors",
      "/api/v1/graph",
    ];

    const captureAll = async () => {
      const restSnapshots: Record<string, { status: number; body: string }> = {};
      for (const path of restPaths) {
        const res = await app.request(path);
        const body = await res.text();
        expect(body).not.toContain("acl_body_redaction");
        expect(body).not.toContain("redact_bodies");
        restSnapshots[path] = { status: res.status, body };
      }
      const mcpRead = parseToolJson(
        (await mcp.callTool({
          name: "read",
          arguments: { ids: ["company/pricing"] },
        })) as ToolCallResult,
      );
      const mcpSearch = parseToolJson(
        (await mcp.callTool({ name: "search", arguments: { query: "pricing" } })) as ToolCallResult,
      );
      const mcpTasks = parseToolJson(
        (await mcp.callTool({ name: "task_list", arguments: {} })) as ToolCallResult,
      );
      return { restSnapshots, mcpRead, mcpSearch, mcpTasks };
    };

    const before = await captureAll();
    expect(await desk.acl.setBodyRedaction(true)).toBe(true);
    const after = await captureAll();

    expect(after).toEqual(before);
  });

  it("never exposes getting_started on anonymous REST or MCP orient even on an empty desk (Issue #153)", async () => {
    const clock = createFakeClock("2026-12-19T12:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk, authMode: "public-read" });
    const restRes = await app.request("/api/v1/orient");
    expect(restRes.status).toBe(200);
    const restBody = (await restRes.json()) as Record<string, unknown>;
    expect(restBody.actor).toBe("anonymous");
    expect("getting_started" in restBody).toBe(false);

    const srv = await startNodeServer({
      desk,
      authMode: "public-read",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => srv.close());

    const mcp = new Client({ name: "anon-orient-empty-check", version: "0.1.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`)));
    cleanups.push(() => mcp.close());

    const mcpBody = parseToolJson(
      (await mcp.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    ) as Record<string, unknown>;
    expect(mcpBody.actor).toBe("anonymous");
    expect("getting_started" in mcpBody).toBe(false);
  });

  it("never exposes latest_comment or comment_count on anonymous REST GET /api/v1/tasks or MCP task_list", async () => {
    const clock = createFakeClock("2026-12-22T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:coder", { name: "Coder" });
    const created = await desk.tasks.taskCreate("agent:coder", {
      title: "Public task with private comment chatter",
      body: "Visible public task body",
      assignee: "human:owner",
    });
    await desk.tasks.taskUpdate("agent:coder", {
      id: created.id,
      comment: "PrivateAgentChatter999111",
    });

    const srv = await startNodeServer({
      desk,
      authMode: "public-read",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => srv.close());

    const restRes = await fetch(`${srv.url}/api/v1/tasks`);
    expect(restRes.status).toBe(200);
    const restText = await restRes.text();
    expect(restText).not.toContain("PrivateAgentChatter999111");
    const restTasks = (JSON.parse(restText) as { tasks: Record<string, unknown>[] }).tasks;
    const restItem = restTasks.find((t) => t.id === created.id);
    expect(restItem).toBeDefined();
    expect("latest_comment" in (restItem ?? {})).toBe(false);
    expect("comment_count" in (restItem ?? {})).toBe(false);

    const mcp = new Client({ name: "anon-task-list-comments", version: "0.1.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`)));
    cleanups.push(() => mcp.close());

    const mcpBody = parseToolJson(
      (await mcp.callTool({ name: "task_list", arguments: {} })) as ToolCallResult,
    ) as { tasks: Record<string, unknown>[] };
    expect(JSON.stringify(mcpBody)).not.toContain("PrivateAgentChatter999111");
    const mcpItem = mcpBody.tasks.find((t) => t.id === created.id);
    expect(mcpItem).toBeDefined();
    expect("latest_comment" in (mcpItem ?? {})).toBe(false);
    expect("comment_count" in (mcpItem ?? {})).toBe(false);
  });

  it("anonymous public-read projects sort_order and orders tasks & roadmap by sort_order ASC (nulls last)", async () => {
    const clock = createFakeClock("2026-12-23T09:00:00.000Z");
    const desk = createDesk({
      storage: await openDatabase({ path: ":memory:", clock }),
      clock,
    });
    cleanups.push(() => desk.close());

    await desk.projects.projectCreate("human:owner", {
      slug: "public-ordered",
      title: "Public Ordered",
      goal: "Public epic order",
      kinds: ["epic", "task"],
    });
    const e1 = await desk.tasks.taskCreate("human:owner", {
      title: "[e01] First",
      body: "one",
      project: "projects/public-ordered",
      kind: "epic",
    });
    clock.advance(60_000);
    const e2 = await desk.tasks.taskCreate("human:owner", {
      title: "[e02] Second",
      body: "two",
      project: "projects/public-ordered",
      kind: "epic",
    });
    clock.advance(60_000);
    const eUnordered = await desk.tasks.taskCreate("human:owner", {
      title: "[e99] Unordered urgent",
      body: "urgent",
      project: "projects/public-ordered",
      kind: "epic",
      priority: 0,
    });
    await desk.tasks.taskReorder("human:owner", { task_ids: [e1.id, e2.id], start: 1 });

    const app = createApp({ desk, authMode: "public-read" });

    const tasksRes = await app.request("/api/v1/tasks?project=projects/public-ordered");
    expect(tasksRes.status).toBe(200);
    const tasksBody = (await tasksRes.json()) as {
      tasks: { id: string; sort_order: number | null }[];
    };
    expect(tasksBody.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
      { id: e1.id, sort_order: 1 },
      { id: e2.id, sort_order: 2 },
      { id: eUnordered.id, sort_order: null },
    ]);

    const roadmapRes = await app.request("/api/v1/projects/public-ordered/roadmap");
    expect(roadmapRes.status).toBe(200);
    const roadmapBody = (await roadmapRes.json()) as {
      epics: { id: string; sort_order: number | null }[];
    };
    expect(roadmapBody.epics.map((e) => ({ id: e.id, sort_order: e.sort_order }))).toEqual([
      { id: e1.id, sort_order: 1 },
      { id: e2.id, sort_order: 2 },
      { id: eUnordered.id, sort_order: null },
    ]);

    const conceptRes = await app.request(`/api/v1/concepts/${e1.id}`);
    expect(conceptRes.status).toBe(200);
    const conceptBody = (await conceptRes.json()) as { task?: { sort_order?: number } };
    expect(conceptBody.task?.sort_order).toBe(1);
  });

  it("supports ID-first q search, body search with draft redaction, __none__ filters, and 200-char validation in public-read (Issue #216)", async () => {
    const clock = createFakeClock("2026-12-25T10:00:00.000Z");
    const desk = createDesk({ storage: await openDatabase({ path: ":memory:", clock }), clock });
    cleanups.push(() => desk.close());

    await desk.projects.projectCreate("human:owner", {
      slug: "pub-search",
      title: "Public Search",
      goal: "Public search test",
    });
    // Draft-only concept that must be redacted before q matching in public-read
    await desk.changes.write("human:owner", {
      id: "private/secret-roadmap",
      type: "Note",
      title: "Secret Draft",
      body: "Top secret",
      status: "draft",
    });

    await desk.tasks.taskCreate("human:owner", {
      id: "tasks/t-pubbody",
      title: "Public body match",
      body: "References E02-S04, literal 100% done_now, and [secret](../private/secret-roadmap.md)",
      sort_order: 0,
    });
    await desk.tasks.taskCreate("human:owner", {
      id: "tasks/t-pubtitle",
      title: "Title mentions E02-S04",
      body: "Plain body",
      project: "projects/pub-search",
      assignee: "agent:pub-bot",
      sort_order: 1,
    });
    await desk.tasks.taskCreate("human:owner", {
      id: "E02-S04",
      title: "Exact ID public task",
      body: "Plain body",
      sort_order: 2,
    });

    const app = createApp({ desk, authMode: "public-read" });

    // ID-first ranking on REST GET /api/v1/tasks
    const qRes = await app.request("/api/v1/tasks?q=E02-S04");
    expect(qRes.status).toBe(200);
    const qBody = (await qRes.json()) as { tasks: { id: string }[]; total: number };
    expect(qBody.total).toBe(3);
    expect(qBody.tasks.map((t) => t.id)).toEqual([
      "tasks/e02-s04",
      "tasks/t-pubtitle",
      "tasks/t-pubbody",
    ]);

    // Literal % and _ in body
    const literalRes = await app.request(`/api/v1/tasks?q=${encodeURIComponent("100% done_now")}`);
    expect(literalRes.status).toBe(200);
    const literalBody = (await literalRes.json()) as { tasks: { id: string }[] };
    expect(literalBody.tasks.map((t) => t.id)).toEqual(["tasks/t-pubbody"]);

    // Draft concept id redacted in public body must NOT match q (zero leak)
    const secretRes = await app.request(
      `/api/v1/tasks?q=${encodeURIComponent("private/secret-roadmap")}`,
    );
    expect(secretRes.status).toBe(200);
    const secretBody = (await secretRes.json()) as { tasks: { id: string }[]; total: number };
    expect(secretBody.total).toBe(0);
    expect(secretBody.tasks).toEqual([]);

    // project=__none__ & assignee=__none__
    const noneRes = await app.request("/api/v1/tasks?project=__none__&assignee=__none__");
    expect(noneRes.status).toBe(200);
    const noneBody = (await noneRes.json()) as { tasks: { id: string }[]; total: number };
    expect(noneBody.total).toBe(2);
    expect(noneBody.tasks.map((t) => t.id)).toEqual(["tasks/t-pubbody", "tasks/e02-s04"]);

    // q > 200 chars -> 400 INVALID_INPUT
    const tooLongRes = await app.request(`/api/v1/tasks?q=${"a".repeat(201)}`);
    expect(tooLongRes.status).toBe(400);
    const tooLongBody = (await tooLongRes.json()) as { error: { code: string } };
    expect(tooLongBody.error.code).toBe("INVALID_INPUT");
  });

  it("supports anonymous public-read tab filtering and redacted tab_counts while rejecting missing tab_actor", async () => {
    const clock = createFakeClock("2026-12-21T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.projects.projectCreate("human:owner", {
      slug: "public-proj",
      title: "Public Project",
      goal: "Public goal",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden from anonymous",
    });
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/secret-proj", "none");

    // Public tasks: 1 open assigned to human:owner, 1 done
    await desk.tasks.taskCreate("agent:bot", {
      id: "tasks/t-pubopen",
      title: "Public open human task",
      body: "Visible task",
      project: "projects/public-proj",
      assignee: "human:owner",
    });
    const pubDone = await desk.tasks.taskCreate("human:owner", {
      id: "tasks/t-pubdone",
      title: "Public done task",
      body: "Completed task",
      project: "projects/public-proj",
      assignee: "agent:bot",
    });
    await desk.tasks.taskClaim("agent:bot", { id: pubDone.id });
    await desk.tasks.taskUpdate("agent:bot", { id: pubDone.id, state: "done", result: "Done" });

    // Hidden task in ACL-restricted project (must NEVER appear in anonymous tab_counts or tab lists)
    await desk.tasks.taskCreate("agent:bot", {
      id: "tasks/t-secretopen",
      title: "Hidden secret task",
      body: "Must not leak",
      project: "projects/secret-proj",
      assignee: "human:owner",
    });

    const app = createApp({ desk, authMode: "public-read" });

    // Anonymous tab=done works without tab_actor and excludes hidden tasks
    const doneRes = await app.request("/api/v1/tasks?tab=done");
    expect(doneRes.status).toBe(200);
    const doneBody = (await doneRes.json()) as {
      tasks: { id: string }[];
      total: number;
      tab_counts?: unknown;
    };
    expect(doneBody.total).toBe(1);
    expect(doneBody.tasks.map((t) => t.id)).toEqual(["tasks/t-pubdone"]);
    expect("tab_counts" in doneBody).toBe(false);

    // Anonymous actor-relative tab without tab_actor -> 400 INVALID_INPUT
    const missingActorTab = await app.request("/api/v1/tasks?tab=needs_you");
    expect(missingActorTab.status).toBe(400);
    expect(((await missingActorTab.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_INPUT",
    );

    // Anonymous include_tab_counts without tab_actor -> 400 INVALID_INPUT
    const missingActorCounts = await app.request("/api/v1/tasks?tab=all&include_tab_counts=true");
    expect(missingActorCounts.status).toBe(400);
    expect(((await missingActorCounts.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_INPUT",
    );

    // Anonymous with explicit tab_actor returns strictly redacted public-only tab_counts (no secret-proj leak)
    const redactedCountsRes = await app.request(
      "/api/v1/tasks?tab=all&tab_actor=human%3Aowner&include_tab_counts=true",
    );
    expect(redactedCountsRes.status).toBe(200);
    const redactedBody = (await redactedCountsRes.json()) as {
      tasks: { id: string }[];
      total: number;
      tab_counts: {
        needs_you: number;
        waiting_on_agents: number;
        created_by_me: number;
        done: number;
        all: number;
      };
    };
    expect(redactedBody.total).toBe(2);
    expect(redactedBody.tab_counts).toEqual({
      needs_you: 1,
      waiting_on_agents: 0,
      created_by_me: 1,
      done: 1,
      all: 2,
    });
  });
});
