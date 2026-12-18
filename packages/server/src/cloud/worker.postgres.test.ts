import { randomBytes } from "node:crypto";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  openPostgresStorage,
  type Storage,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { migrateCloudPostgres } from "./migrate.js";
import type { CloudflareWorkerHandler, WorkerEnv, WorkerExecutionContext } from "./types.js";
import { createCloudflareWorker } from "./worker.js";

const connectionString = process.env.LOREDESK_TEST_POSTGRES_URL?.trim() || "";

const RLS_TEST_ROLE = "loredesk_rls_test";
const RLS_TEST_PASSWORD = "loredesk_rls_test_pw";

function buildRoleConnectionString(baseUrl: string, role: string, password: string): string {
  const url = new URL(baseUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function createNoopCtx(): WorkerExecutionContext {
  return {
    waitUntil(_promise: Promise<unknown>) {},
    passThroughOnException() {},
  };
}

function assertNoTenantIdInJson(value: unknown, path = "$"): void {
  if (value === null || value === undefined || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoTenantIdInJson(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    expect(key, `unexpected tenant_id leaked in JSON at ${path}.${key}`).not.toBe("tenant_id");
    assertNoTenantIdInJson(nested, `${path}.${key}`);
  }
}

async function expectJsonWithoutTenantId<T>(res: Response, expectedStatus = 200): Promise<T> {
  expect(res.status).toBe(expectedStatus);
  const raw = await res.text();
  expect(raw).not.toContain('"tenant_id"');
  const parsed = JSON.parse(raw) as T;
  assertNoTenantIdInJson(parsed);
  return parsed;
}

async function callWorkerMcpRpc<T>(
  worker: CloudflareWorkerHandler,
  env: WorkerEnv,
  method: string,
  params: Record<string, unknown>,
  options: { token?: string; tenantHeader?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.tenantHeader !== undefined) {
    headers["x-test-tenant"] = options.tenantHeader;
  }

  const req = new Request("https://cloud.loredesk.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  const res = await worker.fetch(req, env, createNoopCtx());
  const envelope = await expectJsonWithoutTenantId<{ result?: T; error?: unknown }>(res, 200);
  expect(envelope.error).toBeUndefined();
  expect(envelope.result).toBeDefined();
  return envelope.result as T;
}

async function callWorkerMcpTool<T>(
  worker: CloudflareWorkerHandler,
  env: WorkerEnv,
  name: string,
  args: Record<string, unknown>,
  options: { token?: string; tenantHeader?: string } = {},
): Promise<T> {
  const result = await callWorkerMcpRpc<{
    isError?: boolean;
    content?: { type: string; text?: string }[];
  }>(worker, env, "tools/call", { name, arguments: args }, options);
  expect(result.isError).not.toBe(true);
  const text = result.content?.[0]?.text;
  expect(typeof text).toBe("string");
  expect(text).not.toContain('"tenant_id"');
  const payload = JSON.parse(text as string) as T;
  assertNoTenantIdInJson(payload);
  return payload;
}

describe.skipIf(!connectionString)(
  "Cloudflare Worker + Hyperdrive adapter on PostgreSQL 17 (non-superuser RLS)",
  () => {
    const runId = randomBytes(6).toString("hex");
    let schemaSeq = 0;
    const createdSchemas: string[] = [];
    const openedStorages: Storage[] = [];
    let adminStorage: Storage | undefined;
    let roleEnsured = false;

    function getAdminStorage(): Storage {
      if (adminStorage === undefined) {
        adminStorage = openPostgresStorage({
          connectionString,
          max: 2,
          tenantId: null,
        });
      }
      return adminStorage;
    }

    function getRlsConnectionString(): string {
      return buildRoleConnectionString(connectionString, RLS_TEST_ROLE, RLS_TEST_PASSWORD);
    }

    async function ensureRlsRole(): Promise<void> {
      if (roleEnsured) return;
      const admin = getAdminStorage();
      await admin.transaction(async (tx) => {
        await tx.get("SELECT pg_advisory_xact_lock(hashtext('loredesk_rls_test_role'))");
        await tx.exec(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RLS_TEST_ROLE}') THEN
              CREATE ROLE ${RLS_TEST_ROLE}
                LOGIN PASSWORD '${RLS_TEST_PASSWORD}'
                NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
            ELSE
              ALTER ROLE ${RLS_TEST_ROLE}
                WITH LOGIN PASSWORD '${RLS_TEST_PASSWORD}'
                NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
            END IF;
          END $$;
        `);
        await tx.exec(`
          DO $$
          BEGIN
            IF NOT has_schema_privilege('${RLS_TEST_ROLE}', 'public', 'USAGE') THEN
              GRANT USAGE ON SCHEMA public TO ${RLS_TEST_ROLE};
            END IF;
          END $$;
        `);
      });
      roleEnsured = true;
    }

    async function createEmptySchema(): Promise<string> {
      await ensureRlsRole();
      const admin = getAdminStorage();
      const schema = `ld_cf_worker_${runId}_${++schemaSeq}`;
      await admin.exec(`CREATE SCHEMA "${schema}"`);
      createdSchemas.push(schema);
      await admin.exec(`GRANT USAGE ON SCHEMA "${schema}" TO ${RLS_TEST_ROLE}`);
      return schema;
    }

    async function createMigratedSchema(): Promise<string> {
      const schema = await createEmptySchema();
      const clock = createFakeClock("2026-12-18T00:00:00.000Z");
      const migResult = await migrateCloudPostgres({
        connectionString,
        schema,
        clock,
      });
      expect(migResult.total).toBe(18);
      expect(migResult.applied).toHaveLength(18);

      const admin = getAdminStorage();
      await admin.exec(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${RLS_TEST_ROLE}`,
      );
      await admin.exec(
        `GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${RLS_TEST_ROLE}`,
      );
      return schema;
    }

    async function seedActorToken(
      schema: string,
      tenantId: string,
      actorId: string,
      name: string,
    ): Promise<string> {
      const storage = openPostgresStorage({
        connectionString: getRlsConnectionString(),
        schema,
        tenantId,
        max: 1,
        idleTimeoutMillis: 0,
      });
      const desk = createDesk({
        storage,
        clock: createFakeClock("2026-12-18T10:00:00.000Z"),
      });
      try {
        const added = await desk.actors.addActor(actorId, { name, withToken: true });
        return added.token as string;
      } finally {
        await desk.close();
      }
    }

    afterEach(async () => {
      for (const storage of openedStorages.splice(0)) {
        await storage.close().catch(() => {});
      }
    });

    afterAll(async () => {
      if (adminStorage !== undefined) {
        for (const schema of createdSchemas.splice(0)) {
          await adminStorage.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
        }
        await adminStorage.close();
        adminStorage = undefined;
      }
    });

    it("applies out-of-band migrations idempotently and never runs migrations inside Worker requests", async () => {
      const schema = await createEmptySchema();
      const worker = createCloudflareWorker({
        clock: createFakeClock("2026-12-18T10:00:00.000Z"),
      });

      // Unmigrated schema must fail when hit through the Worker and must NOT create schema_migrations.
      const unmigratedEnv: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
        LOREDESK_TENANT_ID: "tenant-unmigrated",
      };
      const failRes = await worker.fetch(
        new Request("https://cloud.loredesk.test/api/v1/health"),
        unmigratedEnv,
        createNoopCtx(),
      );
      expect(failRes.status).toBe(500);

      const checkStorage = openPostgresStorage({
        connectionString,
        schema,
        max: 1,
        tenantId: null,
      });
      openedStorages.push(checkStorage);
      const tableCheck = await checkStorage.get<{ exists: string | null }>(
        `SELECT to_regclass('"${schema}".schema_migrations')::text AS exists`,
      );
      expect(tableCheck?.exists ?? null).toBeNull();

      // Out-of-band migration applies all 18 bundled PostgreSQL migrations.
      const clock = createFakeClock("2026-12-18T10:00:00.000Z");
      const firstRun = await migrateCloudPostgres({ connectionString, schema, clock });
      expect(firstRun.total).toBe(18);
      expect(firstRun.applied).toHaveLength(18);
      expect(firstRun.applied[0]).toBe("001_init");
      expect(firstRun.applied[17]).toBe("018_multi_tenant_rls");

      // Second run is a strict idempotent no-op.
      const secondRun = await migrateCloudPostgres({ connectionString, schema, clock });
      expect(secondRun).toEqual({ applied: [], total: 18 });
    });

    it("serves full REST /api/v1 contract through worker.fetch over Hyperdrive binding without leaking tenant_id", async () => {
      const schema = await createMigratedSchema();
      const tenantId = "worker-rest-tenant";
      const token = await seedActorToken(schema, tenantId, "human:owner", "Owner");
      const worker = createCloudflareWorker({
        clock: createFakeClock("2026-12-18T11:00:00.000Z"),
      });
      const env: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
        LOREDESK_TENANT_ID: tenantId,
        LOREDESK_AUTH_MODE: "token",
      };
      const authHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      // Health succeeds without Bearer token and omits tenant_id.
      const health = await expectJsonWithoutTenantId<{
        ok: boolean;
        desk_id: string;
        auth: string;
      }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/health"),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(health.ok).toBe(true);
      expect(health.auth).toBe("token");
      expect(health.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);

      // Token auth rejects missing and invalid Bearer tokens.
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts"),
          env,
          createNoopCtx(),
        ),
        401,
      );
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts", {
            headers: { authorization: "Bearer invalid-token" },
          }),
          env,
          createNoopCtx(),
        ),
        401,
      );

      // Create concepts (including a link for graph verification).
      const createdTarget = await expectJsonWithoutTenantId<{ id: string; version: number }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/guides/onboarding", {
            method: "PUT",
            headers: authHeaders,
            body: JSON.stringify({
              type: "Guide",
              title: "Onboarding Runbook",
              body: "Welcome guide covering hyperdrive reconciliation checkpoints.",
              tags: ["ops"],
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      expect(createdTarget).toEqual({
        id: "guides/onboarding",
        version: 1,
        status: "published",
        broken_links: [],
      });

      const createdMain = await expectJsonWithoutTenantId<{ id: string; version: number }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/guides/architecture", {
            method: "PUT",
            headers: authHeaders,
            body: JSON.stringify({
              type: "Guide",
              title: "Architecture Overview",
              body: "Edge worker architecture referencing [Onboarding](./onboarding.md) and quartzbeacon.",
              tags: ["architecture"],
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      expect(createdMain.version).toBe(1);

      // Read concept
      const readRes = await expectJsonWithoutTenantId<{
        id: string;
        version: number;
        title: string;
        body: string;
      }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/guides/architecture", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(readRes.title).toBe("Architecture Overview");
      expect(readRes.body).toContain("quartzbeacon");

      // Update concept with If-Match
      const updated = await expectJsonWithoutTenantId<{ id: string; version: number }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/guides/architecture", {
            method: "PUT",
            headers: { ...authHeaders, "if-match": '"1"' },
            body: JSON.stringify({
              type: "Guide",
              title: "Architecture Overview v2",
              body: "Updated edge worker architecture referencing [Onboarding](./onboarding.md) and quartzbeacon.",
              tags: ["architecture"],
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(updated.version).toBe(2);

      // FTS search (exact) + trigram search (typo tolerance)
      const ftsSearch = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/search?q=quartzbeacon", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(ftsSearch.hits.map((h) => h.id)).toContain("guides/architecture");

      const trigramSearch = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/search?q=reconcilition", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(trigramSearch.hits.map((h) => h.id)).toContain("guides/onboarding");

      // Project create + list
      const project = await expectJsonWithoutTenantId<{ id: string }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/projects", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              slug: "cloud-launch",
              title: "Cloud Launch",
              goal: "Ship Cloudflare Worker adapter",
              owner: "human:owner",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      expect(project.id).toBe("projects/cloud-launch");

      // Task create + list
      const task = await expectJsonWithoutTenantId<{ id: string }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/tasks", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              title: "Verify Hyperdrive pooling",
              body: "Confirm SET LOCAL isolation.",
              project: "projects/cloud-launch",
              assignee: "human:owner",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      expect(task.id).toMatch(/^tasks\/t-/);

      const tasks = await expectJsonWithoutTenantId<{ tasks: { id: string; title: string }[] }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/tasks", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(tasks.tasks.map((t) => ({ id: t.id, title: t.title }))).toEqual([
        { id: task.id, title: "Verify Hyperdrive pooling" },
      ]);

      // Links / Graph
      const graph = await expectJsonWithoutTenantId<{
        nodes: { id: string }[];
        edges: { source: string; target: string }[];
      }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/graph", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(graph.nodes.map((n) => n.id)).toContain("guides/architecture");
      expect(graph.edges).toContainEqual(
        expect.objectContaining({ source: "guides/architecture", target: "guides/onboarding" }),
      );

      // Scratch set + get
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/scratch", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              op: "set",
              key: "check-key",
              value: { ready: true },
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      const scratchGet = await expectJsonWithoutTenantId<{ value: { ready: boolean } }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/scratch", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              op: "get",
              key: "check-key",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(scratchGet.value).toEqual({ ready: true });

      // Revert creation change of a disposable concept (tombstone delete via versioned revert)
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/temp/disposable", {
            method: "PUT",
            headers: authHeaders,
            body: JSON.stringify({
              type: "Note",
              title: "Disposable",
              body: "To be tombstoned via revert.",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      const changes = await expectJsonWithoutTenantId<{ changes: { id: string }[] }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/changes?limit=1", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      const latestChangeId = changes.changes[0]?.id as string;
      expect(latestChangeId).toMatch(/^c-\d+$/);

      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request(`https://cloud.loredesk.test/api/v1/changes/${latestChangeId}/revert`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ log: "tombstone disposable" }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/temp/disposable", {
            headers: { authorization: `Bearer ${token}` },
          }),
          env,
          createNoopCtx(),
        ),
        404,
      );
    });

    it("serves full MCP /mcp contract (initialize, tools/list, tools/call) through worker.fetch without leaking tenant_id", async () => {
      const schema = await createMigratedSchema();
      const tenantId = "worker-mcp-tenant";
      const token = await seedActorToken(schema, tenantId, "agent:mcp-bot", "MCP Bot");
      const worker = createCloudflareWorker({
        clock: createFakeClock("2026-12-18T11:30:00.000Z"),
      });
      const env: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
        LOREDESK_TENANT_ID: tenantId,
      };

      const initResult = await callWorkerMcpRpc<{ serverInfo: { name: string } }>(
        worker,
        env,
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "worker-test-client", version: "1.0.0" },
        },
        { token },
      );
      expect(initResult.serverInfo.name).toBe("loredesk");

      const toolsResult = await callWorkerMcpRpc<{ tools: { name: string }[] }>(
        worker,
        env,
        "tools/list",
        {},
        { token },
      );
      const toolNames = toolsResult.tools.map((t) => t.name);
      expect(toolNames).toContain("write");
      expect(toolNames).toContain("read");
      expect(toolNames).toContain("search");
      expect(toolNames).toContain("task_create");
      expect(toolNames).toContain("task_list");

      const written = await callWorkerMcpTool<{ id: string; version: number }>(
        worker,
        env,
        "write",
        {
          id: "mcp/edge-guide",
          type: "Guide",
          title: "MCP Edge Guide",
          body: "Stateless MCP over Cloudflare Workers with nebulaanchor keyword.",
        },
        { token },
      );
      expect(written.id).toBe("mcp/edge-guide");
      expect(written.version).toBe(1);

      const readRes = await callWorkerMcpTool<{ concepts: { id: string; body: string }[] }>(
        worker,
        env,
        "read",
        { ids: ["mcp/edge-guide"] },
        { token },
      );
      expect(readRes.concepts).toHaveLength(1);
      expect(readRes.concepts[0]?.body).toContain("nebulaanchor");

      const searchRes = await callWorkerMcpTool<{ hits: { id: string }[] }>(
        worker,
        env,
        "search",
        { query: "nebulaanchor" },
        { token },
      );
      expect(searchRes.hits.map((h) => h.id)).toEqual(["mcp/edge-guide"]);

      const taskCreated = await callWorkerMcpTool<{ id: string }>(
        worker,
        env,
        "task_create",
        {
          title: "MCP Worker Task",
          body: "Verify task creation via /mcp.",
        },
        { token },
      );
      expect(taskCreated.id).toMatch(/^tasks\/t-/);

      const taskList = await callWorkerMcpTool<{ tasks: { id: string; title: string }[] }>(
        worker,
        env,
        "task_list",
        {},
        { token },
      );
      expect(taskList.tasks.map((t) => ({ id: t.id, title: t.title }))).toEqual([
        { id: taskCreated.id, title: "MCP Worker Task" },
      ]);
    });

    it("enforces strict 2-tenant isolation across REST and MCP through a single worker.fetch instance", async () => {
      const schema = await createMigratedSchema();
      const tokenA = await seedActorToken(schema, "tenant-alpha", "human:owner", "Alpha Owner");
      const tokenB = await seedActorToken(schema, "tenant-beta", "human:owner", "Beta Owner");

      const worker = createCloudflareWorker({
        resolveTenantId: (req) => req.headers.get("x-test-tenant"),
        clock: createFakeClock("2026-12-18T12:00:00.000Z"),
      });
      const env: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
      };

      // Fail closed with 401 when resolved tenantId is missing, empty, or whitespace.
      for (const badHeader of [undefined, "", "   "]) {
        const headers: Record<string, string> = { authorization: `Bearer ${tokenA}` };
        if (badHeader !== undefined) headers["x-test-tenant"] = badHeader;
        const res = await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts", { headers }),
          env,
          createNoopCtx(),
        );
        expect(res.status).toBe(401);
      }

      // Cross-tenant Bearer token rejected with 401.
      const crossTokenRes = await worker.fetch(
        new Request("https://cloud.loredesk.test/api/v1/concepts", {
          headers: {
            authorization: `Bearer ${tokenB}`,
            "x-test-tenant": "tenant-alpha",
          },
        }),
        env,
        createNoopCtx(),
      );
      expect(crossTokenRes.status).toBe(401);

      // Both tenants create a concept with the identical ID "shared-concept" and identical task title.
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/shared-concept", {
            method: "PUT",
            headers: {
              authorization: `Bearer ${tokenA}`,
              "x-test-tenant": "tenant-alpha",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              type: "Note",
              title: "Alpha Shared Concept",
              body: "Alpha exclusive body zephyrquantum.",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/shared-concept", {
            method: "PUT",
            headers: {
              authorization: `Bearer ${tokenB}`,
              "x-test-tenant": "tenant-beta",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              type: "Note",
              title: "Beta Shared Concept",
              body: "Beta exclusive body obsidianvelvet.",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );

      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/tasks", {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokenA}`,
              "x-test-tenant": "tenant-alpha",
              "content-type": "application/json",
            },
            body: JSON.stringify({ title: "Shared Task Title", body: "Alpha task body" }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/tasks", {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokenB}`,
              "x-test-tenant": "tenant-beta",
              "content-type": "application/json",
            },
            body: JSON.stringify({ title: "Shared Task Title", body: "Beta task body" }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );

      // REST read & search isolation
      const readA = await expectJsonWithoutTenantId<{ title: string; body: string }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/shared-concept", {
            headers: { authorization: `Bearer ${tokenA}`, "x-test-tenant": "tenant-alpha" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      const readB = await expectJsonWithoutTenantId<{ title: string; body: string }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/shared-concept", {
            headers: { authorization: `Bearer ${tokenB}`, "x-test-tenant": "tenant-beta" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      expect(readA.title).toBe("Alpha Shared Concept");
      expect(readA.body).toContain("zephyrquantum");
      expect(readB.title).toBe("Beta Shared Concept");
      expect(readB.body).toContain("obsidianvelvet");

      const searchACross = await expectJsonWithoutTenantId<{ hits: unknown[] }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/search?q=obsidianvelvet", {
            headers: { authorization: `Bearer ${tokenA}`, "x-test-tenant": "tenant-alpha" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      expect(searchACross.hits).toEqual([]);

      // Update + archive on Tenant A must leave Tenant B's "shared-concept" untouched.
      await expectJsonWithoutTenantId(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/shared-concept", {
            method: "PUT",
            headers: {
              authorization: `Bearer ${tokenA}`,
              "x-test-tenant": "tenant-alpha",
              "content-type": "application/json",
              "if-match": '"1"',
            },
            body: JSON.stringify({
              type: "Note",
              title: "Alpha Shared Concept Archived",
              status: "archived",
              body: "Archived in Tenant A only.",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );

      const readBAfterAUpdate = await expectJsonWithoutTenantId<{
        version: number;
        status: string;
        body: string;
      }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/shared-concept", {
            headers: { authorization: `Bearer ${tokenB}`, "x-test-tenant": "tenant-beta" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      expect(readBAfterAUpdate.version).toBe(1);
      expect(readBAfterAUpdate.status).toBe("published");
      expect(readBAfterAUpdate.body).toContain("obsidianvelvet");

      // MCP read/search/task_list isolation
      const mcpReadB = await callWorkerMcpTool<{ concepts: { id: string; body: string }[] }>(
        worker,
        env,
        "read",
        { ids: ["shared-concept"] },
        { token: tokenB, tenantHeader: "tenant-beta" },
      );
      expect(mcpReadB.concepts[0]?.body).toContain("obsidianvelvet");

      const mcpSearchBCross = await callWorkerMcpTool<{ hits: unknown[] }>(
        worker,
        env,
        "search",
        { query: "zephyrquantum" },
        { token: tokenB, tenantHeader: "tenant-beta" },
      );
      expect(mcpSearchBCross.hits).toEqual([]);

      const mcpTasksA = await callWorkerMcpTool<{ tasks: { body: string }[] }>(
        worker,
        env,
        "task_list",
        {},
        { token: tokenA, tenantHeader: "tenant-alpha" },
      );
      const mcpTasksB = await callWorkerMcpTool<{ tasks: { body: string }[] }>(
        worker,
        env,
        "task_list",
        {},
        { token: tokenB, tenantHeader: "tenant-beta" },
      );
      expect(mcpTasksA.tasks.map((t) => t.body)).toEqual(["Alpha task body"]);
      expect(mcpTasksB.tasks.map((t) => t.body)).toEqual(["Beta task body"]);
    });

    it("enforces per-tenant public-read and acl_body_redaction isolation through worker.fetch", async () => {
      const schema = await createMigratedSchema();
      const clock = createFakeClock("2026-12-18T12:30:00.000Z");

      // Seed Tenant A (with anonymous secret ACL + acl_body_redaction=true) and Tenant B (redaction=false).
      for (const cfg of [
        {
          tenantId: "pub-tenant-a",
          prefix: "Alpha",
          keyword: "alphapublictoken",
          secretId: "secret/alpha-vault",
          uniqueId: "public/alpha-only",
          enableRedaction: true,
        },
        {
          tenantId: "pub-tenant-b",
          prefix: "Beta",
          keyword: "betapublictoken",
          secretId: "secret/beta-vault",
          uniqueId: "public/beta-only",
          enableRedaction: false,
        },
      ]) {
        const storage = openPostgresStorage({
          connectionString: getRlsConnectionString(),
          schema,
          tenantId: cfg.tenantId,
          max: 1,
          idleTimeoutMillis: 0,
        });
        const desk = createDesk({ storage, clock });
        try {
          await desk.actors.addActor("human:owner", { name: `${cfg.prefix} Owner` });
          await desk.changes.write("human:owner", {
            id: "public/handbook",
            type: "Guide",
            title: `${cfg.prefix} Handbook`,
            description: `${cfg.prefix} summary referencing ${cfg.secretId}`,
            status: "published",
            body: `${cfg.prefix} public ${cfg.keyword}. See [[${cfg.secretId}]].`,
          });
          await desk.changes.write("human:owner", {
            id: cfg.uniqueId,
            type: "Guide",
            title: `${cfg.prefix} Only`,
            status: "published",
            body: `${cfg.prefix} exclusive content.`,
          });
          await desk.changes.write("human:owner", {
            id: cfg.secretId,
            type: "Note",
            title: `${cfg.prefix} Secret`,
            status: "published",
            body: `${cfg.prefix} secret payload.`,
          });
          if (cfg.enableRedaction) {
            await desk.acl.set(ANONYMOUS_ACL_ACTOR, "secret/", "none");
            await desk.acl.setBodyRedaction(true);
          } else {
            await desk.acl.setBodyRedaction(false);
          }
        } finally {
          await desk.close();
        }
      }

      const worker = createCloudflareWorker({
        resolveTenantId: (req) => req.headers.get("x-test-tenant"),
        publicRateLimit: 0,
        clock,
      });
      const env: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
        LOREDESK_AUTH_MODE: "public-read",
      };

      // Anonymous REST GET on Tenant A sees redacted handbook and hides secret + Tenant B concepts.
      const anonConceptsA = await expectJsonWithoutTenantId<{ concepts: { id: string }[] }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts", {
            headers: { "x-test-tenant": "pub-tenant-a" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      const idsA = anonConceptsA.concepts.map((c) => c.id);
      expect(idsA).toContain("public/handbook");
      expect(idsA).toContain("public/alpha-only");
      expect(idsA).not.toContain("secret/alpha-vault");
      expect(idsA).not.toContain("public/beta-only");
      expect(idsA).not.toContain("secret/beta-vault");

      const anonHandbookA = await expectJsonWithoutTenantId<{
        description?: string;
        body: string;
      }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/public/handbook", {
            headers: { "x-test-tenant": "pub-tenant-a" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      expect(anonHandbookA.body).toContain("alphapublictoken");
      expect(anonHandbookA.body).not.toContain("secret/alpha-vault");
      expect(anonHandbookA.description).not.toContain("secret/alpha-vault");
      expect(anonHandbookA.body).not.toContain("betapublictoken");

      // Anonymous REST GET on Tenant B sees only Tenant B's public concepts (unredacted since Tenant B has redaction off).
      const anonHandbookB = await expectJsonWithoutTenantId<{ body: string }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/public/handbook", {
            headers: { "x-test-tenant": "pub-tenant-b" },
          }),
          env,
          createNoopCtx(),
        ),
      );
      expect(anonHandbookB.body).toContain("betapublictoken");
      expect(anonHandbookB.body).toContain("secret/beta-vault");
      expect(anonHandbookB.body).not.toContain("alphapublictoken");

      // Anonymous MCP read enforces the exact same per-tenant + redaction isolation.
      const mcpAnonA = await callWorkerMcpTool<{
        concepts: { id: string; body: string }[];
        missing: string[];
      }>(
        worker,
        env,
        "read",
        { ids: ["public/handbook", "secret/alpha-vault", "public/beta-only"] },
        { tenantHeader: "pub-tenant-a" },
      );
      expect(mcpAnonA.concepts.map((c) => c.id)).toEqual(["public/handbook"]);
      expect(mcpAnonA.concepts[0]?.body).not.toContain("secret/alpha-vault");
      expect(mcpAnonA.missing).toEqual(["secret/alpha-vault", "public/beta-only"]);

      // Anonymous writes are rejected with 403 PUBLIC_READ_ONLY on both REST and MCP.
      const anonWriteRest = await expectJsonWithoutTenantId<{ error: { code: string } }>(
        await worker.fetch(
          new Request("https://cloud.loredesk.test/api/v1/concepts/public/unauthorized", {
            method: "PUT",
            headers: {
              "x-test-tenant": "pub-tenant-a",
              "content-type": "application/json",
            },
            body: JSON.stringify({ type: "Note", title: "Nope", body: "Nope" }),
          }),
          env,
          createNoopCtx(),
        ),
        403,
      );
      expect(anonWriteRest.error.code).toBe("PUBLIC_READ_ONLY");

      const anonWriteMcp = await callWorkerMcpRpc<{
        isError?: boolean;
        content?: { type: string; text?: string }[];
      }>(
        worker,
        env,
        "tools/call",
        {
          name: "write",
          arguments: { id: "public/nope", type: "Note", body: "Blocked" },
        },
        { tenantHeader: "pub-tenant-a" },
      );
      expect(anonWriteMcp.isError).toBe(true);
      expect(anonWriteMcp.content?.[0]?.text).toContain("PUBLIC_READ_ONLY");
    });

    it("verifies Hyperdrive transaction-pooling SET LOCAL isolation, reset on COMMIT/ROLLBACK, and read-after-write on a single backend pid", async () => {
      const schema = await createMigratedSchema();
      const sharedPool = openPostgresStorage({
        connectionString: getRlsConnectionString(),
        schema,
        max: 1,
        tenantId: null,
      });
      openedStorages.push(sharedPool);

      const pids: number[] = [];
      const at = "2026-12-18T13:00:00.000Z";

      // Confirm we are running as NOSUPERUSER NOBYPASSRLS.
      const roleInfo = await sharedPool.get<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>("SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
      expect(roleInfo).toEqual({
        current_user: RLS_TEST_ROLE,
        rolsuper: false,
        rolbypassrls: false,
      });

      // Tx 1 (Tenant A): write an actor and concept, then immediately read it back in the same tx.
      await sharedPool.transaction(async (tx) => {
        const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pids.push(pidRow?.pid as number);

        await tx.get("SELECT set_config('app.tenant_id', ?, true)", ["pool-tenant-a"]);
        await tx.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
          "human:alice",
          "human",
          "Alice A",
          at,
        ]);
        await tx.run(
          `INSERT INTO concepts (id, type, title, body, status, author, version, created_at, updated_at)
           VALUES (?, 'Note', 'Tenant A Note', 'alpha-pool-body', 'published', 'human:alice', 1, ?, ?)`,
          ["shared/doc", at, at],
        );

        const immediate = await tx.get<{ title: string }>(
          "SELECT title FROM concepts WHERE id = ?",
          ["shared/doc"],
        );
        expect(immediate?.title).toBe("Tenant A Note");
      });

      // Immediately after COMMIT on the exact same backend connection:
      // current_setting('app.tenant_id', true) must be empty/unset and queries fail closed with 0 rows.
      await sharedPool.transaction(async (tx) => {
        const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pids.push(pidRow?.pid as number);

        const setting = await tx.get<{ val: string | null }>(
          "SELECT current_setting('app.tenant_id', true) AS val",
        );
        expect(setting?.val ?? "").toBe("");

        const rows = await tx.all<{ id: string }>("SELECT id FROM concepts");
        expect(rows).toEqual([]);
      });

      // Tx 3 (Tenant B on same backend): cannot see Tenant A's rows, writes its own "shared/doc",
      // and sees only Tenant B's row immediately.
      await sharedPool.transaction(async (tx) => {
        const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pids.push(pidRow?.pid as number);

        await tx.get("SELECT set_config('app.tenant_id', ?, true)", ["pool-tenant-b"]);
        expect(await tx.all("SELECT id FROM concepts")).toEqual([]);

        await tx.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
          "human:bob",
          "human",
          "Bob B",
          at,
        ]);
        await tx.run(
          `INSERT INTO concepts (id, type, title, body, status, author, version, created_at, updated_at)
           VALUES (?, 'Note', 'Tenant B Note', 'beta-pool-body', 'published', 'human:bob', 1, ?, ?)`,
          ["shared/doc", at, at],
        );
      });

      // Tx 4 (Tenant A on same backend): immediate write-then-read visibility of Tx 1 + new write,
      // never seeing Tenant B's data.
      await sharedPool.transaction(async (tx) => {
        const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pids.push(pidRow?.pid as number);

        await tx.get("SELECT set_config('app.tenant_id', ?, true)", ["pool-tenant-a"]);
        const rows = await tx.all<{ id: string; title: string }>(
          "SELECT id, title FROM concepts ORDER BY id",
        );
        expect(rows).toEqual([{ id: "shared/doc", title: "Tenant A Note" }]);

        await tx.run("UPDATE concepts SET title = ? WHERE id = ?", [
          "Tenant A Updated",
          "shared/doc",
        ]);
      });

      // Tx 5 (Tenant A): verify immediate read-after-write from Tx 4 on the same pooled connection.
      await sharedPool.transaction(async (tx) => {
        const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pids.push(pidRow?.pid as number);

        await tx.get("SELECT set_config('app.tenant_id', ?, true)", ["pool-tenant-a"]);
        const row = await tx.get<{ title: string }>("SELECT title FROM concepts WHERE id = ?", [
          "shared/doc",
        ]);
        expect(row?.title).toBe("Tenant A Updated");
      });

      // Tx 6 (Tenant B): verify Tenant B still sees its own original title, then ROLLBACK a tenant-scoped tx.
      await expect(
        sharedPool.transaction(async (tx) => {
          const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          pids.push(pidRow?.pid as number);

          await tx.get("SELECT set_config('app.tenant_id', ?, true)", ["pool-tenant-b"]);
          const row = await tx.get<{ title: string }>("SELECT title FROM concepts WHERE id = ?", [
            "shared/doc",
          ]);
          expect(row?.title).toBe("Tenant B Note");
          throw new Error("intentional rollback");
        }),
      ).rejects.toThrow("intentional rollback");

      // Tx 7 (unset tenant after ROLLBACK): app.tenant_id must be empty/unset and fail closed with 0 rows.
      await sharedPool.transaction(async (tx) => {
        const pidRow = await tx.get<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        pids.push(pidRow?.pid as number);

        const setting = await tx.get<{ val: string | null }>(
          "SELECT current_setting('app.tenant_id', true) AS val",
        );
        expect(setting?.val ?? "").toBe("");

        const rows = await tx.all<{ id: string }>("SELECT id FROM concepts");
        expect(rows).toEqual([]);
      });

      // Assert every single transaction ran on the exact same PostgreSQL backend process.
      expect(pids.length).toBe(7);
      expect(new Set(pids).size).toBe(1);
    });

    it("serves hosted remote MCP over HTTPS via subdomain and path-prefix with SDK StreamableHTTPClientTransport, CORS, WWW-Authenticate, and 2-desk RLS isolation", async () => {
      const schema = await createMigratedSchema();
      const tokenAlpha = await seedActorToken(schema, "alpha", "agent:alpha-bot", "Alpha Bot");
      const tokenBeta = await seedActorToken(schema, "beta", "agent:beta-bot", "Beta Bot");

      const worker = createCloudflareWorker({
        cloudDomain: "cloud.loredesk.dev",
        corsOrigins: ["https://claude.ai", "https://chatgpt.com"],
        clock: createFakeClock("2026-12-18T15:00:00.000Z"),
      });
      const env: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
      };

      const makeWorkerFetch =
        (origin = "https://claude.ai"): typeof fetch =>
        async (input, init) => {
          const baseReq = input instanceof Request ? input : new Request(input, init);
          const headers = new Headers(baseReq.headers);
          headers.set("origin", origin);
          const req = new Request(baseReq, { headers });
          return worker.fetch(req, env, createNoopCtx());
        };

      // 1. Plain HTTP rejected with 426 Upgrade Required before auth/DB
      const httpRes = await worker.fetch(
        new Request("http://alpha.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            origin: "https://claude.ai",
            authorization: `Bearer ${tokenAlpha}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(httpRes.status).toBe(426);
      expect(httpRes.headers.get("access-control-allow-origin")).toBe("https://claude.ai");

      // 2. X-Forwarded-Proto: https honored when trustProxy is true (default), rejected when trustProxy is false
      const untrustedWorker = createCloudflareWorker({
        cloudDomain: "cloud.loredesk.dev",
        trustProxy: false,
      });
      const untrustedHttp = await untrustedWorker.fetch(
        new Request("http://alpha.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: { "x-forwarded-proto": "https" },
        }),
        env,
        createNoopCtx(),
      );
      expect(untrustedHttp.status).toBe(426);

      // 3. CORS OPTIONS preflight succeeds before auth with required MCP headers
      const preflightRes = await worker.fetch(
        new Request("https://alpha.cloud.loredesk.dev/mcp", {
          method: "OPTIONS",
          headers: {
            origin: "https://chatgpt.com",
            "access-control-request-method": "POST",
            "access-control-request-headers": "Authorization, Content-Type, Mcp-Session-Id",
          },
        }),
        env,
        createNoopCtx(),
      );
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");
      expect(preflightRes.headers.get("access-control-allow-headers")).toContain("Mcp-Session-Id");
      expect(preflightRes.headers.get("access-control-allow-headers")).toContain(
        "MCP-Protocol-Version",
      );
      expect(preflightRes.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
      expect(preflightRes.headers.get("vary")).toContain("Origin");

      // 4. Token enforcement: missing and wrong tokens fail closed with 401 + WWW-Authenticate + CORS
      const noTokenRes = await worker.fetch(
        new Request("https://alpha.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            origin: "https://claude.ai",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(noTokenRes.status).toBe(401);
      expect(noTokenRes.headers.get("www-authenticate")).toBe('Bearer realm="loredesk"');
      expect(noTokenRes.headers.get("access-control-allow-origin")).toBe("https://claude.ai");

      const wrongTokenRes = await worker.fetch(
        new Request("https://cloud.loredesk.dev/desks/alpha/mcp", {
          method: "POST",
          headers: {
            origin: "https://claude.ai",
            authorization: `Bearer ${tokenBeta}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(wrongTokenRes.status).toBe(401);
      expect(wrongTokenRes.headers.get("www-authenticate")).toBe(
        'Bearer realm="loredesk", error="invalid_token"',
      );
      expect(wrongTokenRes.headers.get("access-control-allow-origin")).toBe("https://claude.ai");

      // 5. E2E SDK Client over HTTPS subdomain (https://alpha.cloud.loredesk.dev/mcp)
      const alphaSubClient = new Client({ name: "remote-subdomain-client", version: "1.0.0" });
      const alphaSubTransport = new StreamableHTTPClientTransport(
        new URL("https://alpha.cloud.loredesk.dev/mcp"),
        {
          fetch: makeWorkerFetch("https://claude.ai"),
          requestInit: { headers: { authorization: `Bearer ${tokenAlpha}` } },
        },
      );
      await alphaSubClient.connect(alphaSubTransport);
      try {
        const listed = await alphaSubClient.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain("write");
        expect(names).toContain("read");
        expect(names).toContain("search");
        expect(names).toContain("task_create");

        const writeResult = await alphaSubClient.callTool({
          name: "write",
          arguments: {
            id: "cloud/alpha-secret",
            type: "Guide",
            title: "Alpha Remote MCP Secret",
            body: "Confidential alphaonlymarker payload written over remote HTTPS MCP.",
          },
        });
        expect(writeResult.isError).not.toBe(true);
        const writeText = (writeResult.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect(writeText).not.toContain('"tenant_id"');
        expect(JSON.parse(writeText)).toMatchObject({ id: "cloud/alpha-secret", version: 1 });
      } finally {
        await alphaSubClient.close();
      }

      // 6. E2E SDK Client over HTTPS path-prefix (https://cloud.loredesk.dev/desks/alpha/mcp) reads & searches the same desk
      const alphaPathClient = new Client({ name: "remote-path-client", version: "1.0.0" });
      const alphaPathTransport = new StreamableHTTPClientTransport(
        new URL("https://cloud.loredesk.dev/desks/alpha/mcp"),
        {
          fetch: makeWorkerFetch("https://chatgpt.com"),
          requestInit: { headers: { authorization: `Bearer ${tokenAlpha}` } },
        },
      );
      await alphaPathClient.connect(alphaPathTransport);
      try {
        const searchResult = await alphaPathClient.callTool({
          name: "search",
          arguments: { query: "alphaonlymarker" },
        });
        expect(searchResult.isError).not.toBe(true);
        const searchText =
          (searchResult.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect(searchText).not.toContain('"tenant_id"');
        expect(
          (JSON.parse(searchText) as { hits: { id: string }[] }).hits.map((h) => h.id),
        ).toEqual(["cloud/alpha-secret"]);
      } finally {
        await alphaPathClient.close();
      }

      // 7. Strict 2-desk / 2-tenant isolation: Beta desk client cannot read, search, or overwrite Alpha's concept
      const betaClient = new Client({ name: "remote-beta-client", version: "1.0.0" });
      const betaTransport = new StreamableHTTPClientTransport(
        new URL("https://beta.cloud.loredesk.dev/mcp"),
        {
          fetch: makeWorkerFetch("https://claude.ai"),
          requestInit: { headers: { authorization: `Bearer ${tokenBeta}` } },
        },
      );
      await betaClient.connect(betaTransport);
      try {
        const betaSearch = await betaClient.callTool({
          name: "search",
          arguments: { query: "alphaonlymarker" },
        });
        const betaSearchText =
          (betaSearch.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect((JSON.parse(betaSearchText) as { hits: unknown[] }).hits).toEqual([]);

        const betaRead = await betaClient.callTool({
          name: "read",
          arguments: { ids: ["cloud/alpha-secret"] },
        });
        const betaReadText = (betaRead.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect((JSON.parse(betaReadText) as { concepts: unknown[] }).concepts).toEqual([]);

        // Beta can write its own concept with the same ID without touching Alpha's row
        const betaWrite = await betaClient.callTool({
          name: "write",
          arguments: {
            id: "cloud/alpha-secret",
            type: "Guide",
            title: "Beta Independent Concept",
            body: "Beta tenant owns its own independent namespace.",
          },
        });
        expect(betaWrite.isError).not.toBe(true);
        const betaWriteText =
          (betaWrite.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect(JSON.parse(betaWriteText)).toMatchObject({ id: "cloud/alpha-secret", version: 1 });
      } finally {
        await betaClient.close();
      }

      // Confirm Alpha's original concept is completely untouched
      const alphaVerify = await callWorkerMcpTool<{ concepts: { id: string; title: string }[] }>(
        worker,
        env,
        "read",
        { ids: ["cloud/alpha-secret"] },
        { token: tokenAlpha },
      ).catch(() => null);
      // Note: callWorkerMcpTool targets https://cloud.loredesk.test/mcp (not alpha.cloud.loredesk.dev), so verify via subdomain fetch:
      expect(alphaVerify).toBeNull();
      const verifyReq = new Request(
        "https://alpha.cloud.loredesk.dev/api/v1/concepts/cloud/alpha-secret",
        {
          headers: { authorization: `Bearer ${tokenAlpha}` },
        },
      );
      const verifyBody = await expectJsonWithoutTenantId<{ title: string }>(
        await worker.fetch(verifyReq, env, createNoopCtx()),
        200,
      );
      expect(verifyBody.title).toBe("Alpha Remote MCP Secret");
    });
  },
);
