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
import { createStripeBillingProvider, signStripeWebhookPayload } from "./billing.js";
import { createCloudControlPlane } from "./control-plane.js";
import { migrateCloudPostgres } from "./migrate.js";
import { computePkceS256Challenge, hashOAuthSecret } from "./oauth.js";
import { checkSeatLimit, hasCloudEntitlement } from "./plans.js";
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
      expect(migResult.total).toBe(20);
      expect(migResult.applied).toHaveLength(20);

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

      // Out-of-band migration applies all 20 bundled PostgreSQL migrations.
      const clock = createFakeClock("2026-12-18T10:00:00.000Z");
      const firstRun = await migrateCloudPostgres({ connectionString, schema, clock });
      expect(firstRun.total).toBe(20);
      expect(firstRun.applied).toHaveLength(20);
      expect(firstRun.applied[0]).toBe("001_init");
      expect(firstRun.applied[19]).toBe("020_cloud_plans");

      // Second run is a strict idempotent no-op.
      const secondRun = await migrateCloudPostgres({ connectionString, schema, clock });
      expect(secondRun).toEqual({ applied: [], total: 20 });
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
      expect(noTokenRes.headers.get("www-authenticate")).toBe(
        'Bearer realm="loredesk", resource_metadata="https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource"',
      );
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
        'Bearer realm="loredesk", error="invalid_token", resource_metadata="https://cloud.loredesk.dev/.well-known/oauth-protected-resource/desks/alpha/mcp"',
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

    it("supports full OAuth 2.1 flow for remote MCP (discovery, DCR, PKCE S256, hashed storage, SDK client, role non-escalation/ACL/scopes, refresh rotation + reuse detection, cross-desk rejection, CLI coexistence)", async () => {
      const schema = await createMigratedSchema();
      const clock = createFakeClock("2026-12-18T16:00:00.000Z");

      // Seed actors, ACL, and concepts on desk "alpha" and desk "beta".
      const cliTokenAlpha = await seedActorToken(schema, "alpha", "human:owner", "Alpha Owner");
      await seedActorToken(schema, "beta", "human:owner", "Beta Owner");

      const alphaSeedStorage = openPostgresStorage({
        connectionString: getRlsConnectionString(),
        schema,
        tenantId: "alpha",
        max: 1,
        idleTimeoutMillis: 0,
      });
      const alphaSeedDesk = createDesk({ storage: alphaSeedStorage, clock });
      try {
        await alphaSeedDesk.actors.addActor("agent:oauth-worker", { name: "OAuth Worker" });
        await alphaSeedDesk.actors.addActor("agent:oauth-readonly", { name: "OAuth ReadOnly" });
        await alphaSeedDesk.changes.write("human:owner", {
          id: "public/readme",
          type: "Guide",
          title: "Alpha Public Readme",
          body: "Public alpha docs visible to OAuth clients.",
        });
        await alphaSeedDesk.changes.write("human:owner", {
          id: "secret/payroll",
          type: "Policy",
          title: "Alpha Secret Payroll",
          body: "Confidential payroll numbers.",
        });
        await alphaSeedDesk.acl.set("agent:oauth-worker", "secret/", "none");
        await alphaSeedDesk.acl.set("agent:oauth-worker", "public/", "write");
        await alphaSeedDesk.acl.set("agent:oauth-readonly", "secret/", "none");
        await alphaSeedDesk.acl.set("agent:oauth-readonly", "public/", "read");
      } finally {
        await alphaSeedDesk.close();
      }

      const worker = createCloudflareWorker({
        cloudDomain: "cloud.loredesk.dev",
        corsOrigins: ["https://claude.ai", "https://chatgpt.com"],
        clock,
        oauth: {
          authenticateUser: (ctx) => {
            const actorHeader = ctx.request.headers.get("x-test-user-actor");
            if (!actorHeader) return null;
            return { actorId: actorHeader, subject: `sub:${actorHeader}` };
          },
          approveConsent: (ctx) => {
            if (ctx.request.headers.get("x-test-deny-consent") === "1") {
              return { approved: false, errorDescription: "User denied access" };
            }
            const forcedScope = ctx.request.headers.get("x-test-grant-scope");
            if (forcedScope) {
              return { approved: true, scopes: forcedScope.split(" ") };
            }
            return { approved: true };
          },
        },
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
          return worker.fetch(new Request(baseReq, { headers }), env, createNoopCtx());
        };

      // 1. Unauthenticated /mcp -> 401 with WWW-Authenticate resource_metadata + CORS
      const unauthSub = await worker.fetch(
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
      expect(unauthSub.status).toBe(401);
      expect(unauthSub.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
      expect(unauthSub.headers.get("www-authenticate")).toBe(
        'Bearer realm="loredesk", resource_metadata="https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource"',
      );

      // 2. Fetch .well-known/oauth-protected-resource -> .well-known/oauth-authorization-server (subdomain + path-prefix)
      const subPrm = await expectJsonWithoutTenantId<{
        resource: string;
        authorization_servers: string[];
        bearer_methods_supported: string[];
        scopes_supported: string[];
      }>(
        await worker.fetch(
          new Request("https://alpha.cloud.loredesk.dev/.well-known/oauth-protected-resource", {
            headers: { origin: "https://claude.ai" },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(subPrm).toEqual({
        resource: "https://alpha.cloud.loredesk.dev/mcp",
        authorization_servers: ["https://alpha.cloud.loredesk.dev"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:read", "mcp:write", "offline_access"],
      });

      const subAs = await expectJsonWithoutTenantId<{
        issuer: string;
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint: string;
        revocation_endpoint: string;
        code_challenge_methods_supported: string[];
      }>(
        await worker.fetch(
          new Request(`${subPrm.authorization_servers[0]}/.well-known/oauth-authorization-server`),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(subAs.issuer).toBe("https://alpha.cloud.loredesk.dev");
      expect(subAs.authorization_endpoint).toBe("https://alpha.cloud.loredesk.dev/oauth/authorize");
      expect(subAs.token_endpoint).toBe("https://alpha.cloud.loredesk.dev/oauth/token");
      expect(subAs.registration_endpoint).toBe("https://alpha.cloud.loredesk.dev/oauth/register");
      expect(subAs.revocation_endpoint).toBe("https://alpha.cloud.loredesk.dev/oauth/revoke");
      expect(subAs.code_challenge_methods_supported).toEqual(["S256"]);

      // Path-prefix discovery
      const pathPrm = await expectJsonWithoutTenantId<{
        resource: string;
        authorization_servers: string[];
      }>(
        await worker.fetch(
          new Request(
            "https://cloud.loredesk.dev/.well-known/oauth-protected-resource/desks/alpha/mcp",
          ),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(pathPrm.resource).toBe("https://cloud.loredesk.dev/desks/alpha/mcp");
      expect(pathPrm.authorization_servers).toEqual(["https://cloud.loredesk.dev/desks/alpha"]);

      const pathAs = await expectJsonWithoutTenantId<{
        issuer: string;
        token_endpoint: string;
      }>(
        await worker.fetch(
          new Request(
            "https://cloud.loredesk.dev/.well-known/oauth-authorization-server/desks/alpha",
          ),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(pathAs.issuer).toBe("https://cloud.loredesk.dev/desks/alpha");
      expect(pathAs.token_endpoint).toBe("https://cloud.loredesk.dev/desks/alpha/oauth/token");

      // 3. DCR (POST /oauth/register): reject bad redirect_uris, accept https:// and http://127.0.0.1
      for (const badRedirectUri of [
        "http://evil.example.com/cb",
        "https://claude.ai/cb#frag",
        "javascript:alert(1)",
      ]) {
        const badDcr = await expectJsonWithoutTenantId<{ error: string }>(
          await worker.fetch(
            new Request(subAs.registration_endpoint, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                client_name: "Bad Client",
                redirect_uris: [badRedirectUri],
              }),
            }),
            env,
            createNoopCtx(),
          ),
          400,
        );
        expect(badDcr.error).toBe("invalid_redirect_uri");
      }

      const redirectUri = "https://claude.ai/api/mcp/auth_callback";
      const loopbackRedirectUri = "http://127.0.0.1:43210/callback";
      const dcr = await expectJsonWithoutTenantId<{
        client_id: string;
        client_name: string;
        redirect_uris: string[];
        token_endpoint_auth_method: string;
      }>(
        await worker.fetch(
          new Request(subAs.registration_endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_name: "Claude Remote MCP",
              redirect_uris: [redirectUri, loopbackRedirectUri],
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      expect(dcr.client_id).toMatch(/^ld_client_/);
      expect(dcr.redirect_uris).toEqual([redirectUri, loopbackRedirectUri]);
      expect(dcr.token_endpoint_auth_method).toBe("none");

      // 4. /oauth/authorize validation + PKCE S256 + code exchange + replay/wrong verifier rejection
      const verifier1 = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4y5z6";
      const challenge1 = computePkceS256Challenge(verifier1);

      const buildAuthorizeUrl = (overrides: Record<string, string | undefined>): string => {
        const u = new URL(subAs.authorization_endpoint);
        const defaults: Record<string, string | undefined> = {
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: "mcp:read mcp:write offline_access admin sleeper",
          resource: subPrm.resource,
          code_challenge: challenge1,
          code_challenge_method: "S256",
          state: "xyz-state-1",
          ...overrides,
        };
        for (const [k, v] of Object.entries(defaults)) {
          if (v !== undefined) u.searchParams.set(k, v);
        }
        return u.toString();
      };

      // Reject response_type=token
      const implicitRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(buildAuthorizeUrl({ response_type: "token" }), {
            headers: { "x-test-user-actor": "agent:oauth-worker" },
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(implicitRes.error).toBe("unsupported_response_type");

      // Reject plain or missing PKCE
      for (const pkceBad of [
        { code_challenge_method: "plain" },
        { code_challenge_method: undefined },
        { code_challenge: undefined },
      ]) {
        const res = await expectJsonWithoutTenantId<{ error: string }>(
          await worker.fetch(
            new Request(buildAuthorizeUrl(pkceBad), {
              headers: { "x-test-user-actor": "agent:oauth-worker" },
            }),
            env,
            createNoopCtx(),
          ),
          400,
        );
        expect(res.error).toBe("invalid_request");
      }

      // Reject unregistered redirect_uri (400 JSON without redirecting)
      const badRedirectRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(buildAuthorizeUrl({ redirect_uri: "https://evil.example/cb" }), {
            headers: { "x-test-user-actor": "agent:oauth-worker" },
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(badRedirectRes.error).toBe("invalid_request");

      // Reject wrong resource
      const badResourceRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(buildAuthorizeUrl({ resource: "https://beta.cloud.loredesk.dev/mcp" }), {
            headers: { "x-test-user-actor": "agent:oauth-worker" },
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(badResourceRes.error).toBe("invalid_target");

      // Unauthenticated user fails closed with 401
      const unauthUserRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(new Request(buildAuthorizeUrl({})), env, createNoopCtx()),
        401,
      );
      expect(unauthUserRes.error).toBe("unauthorized");

      // Valid authorize -> 302 redirect with single-use code + state
      const authzRes = await worker.fetch(
        new Request(buildAuthorizeUrl({}), {
          headers: { "x-test-user-actor": "agent:oauth-worker" },
        }),
        env,
        createNoopCtx(),
      );
      expect(authzRes.status).toBe(302);
      expect(authzRes.headers.get("cache-control")).toBe("no-store");
      const redirectLocation = new URL(authzRes.headers.get("location") as string);
      expect(`${redirectLocation.origin}${redirectLocation.pathname}`).toBe(redirectUri);
      expect(redirectLocation.searchParams.get("state")).toBe("xyz-state-1");
      const authCode1 = redirectLocation.searchParams.get("code") as string;
      expect(authCode1).toMatch(/^ld_code_/);

      // Wrong code_verifier fails with 400 invalid_grant
      const wrongVerifierRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(subAs.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: authCode1,
              client_id: dcr.client_id,
              redirect_uri: redirectUri,
              code_verifier: "wrong-verifier-that-is-at-least-43-characters-long-xxxx",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(wrongVerifierRes.error).toBe("invalid_grant");

      // Correct code_verifier succeeds and strips unknown scopes ("admin", "sleeper")
      const tokenRes1Raw = await worker.fetch(
        new Request(subAs.token_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: authCode1,
            client_id: dcr.client_id,
            redirect_uri: redirectUri,
            code_verifier: verifier1,
            resource: subPrm.resource,
          }),
        }),
        env,
        createNoopCtx(),
      );
      expect(tokenRes1Raw.headers.get("cache-control")).toBe("no-store");
      const token1 = await expectJsonWithoutTenantId<{
        access_token: string;
        token_type: string;
        expires_in: number;
        scope: string;
        refresh_token: string;
      }>(tokenRes1Raw, 200);
      expect(token1.token_type).toBe("Bearer");
      expect(token1.access_token).toMatch(/^ld_oat_/);
      expect(token1.refresh_token).toMatch(/^ld_ort_/);
      expect(token1.scope).toBe("mcp:read mcp:write offline_access");
      expect(token1.scope).not.toContain("admin");
      expect(token1.scope).not.toContain("sleeper");

      // Code replay fails with 400 invalid_grant
      const replayRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(subAs.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: authCode1,
              client_id: dcr.client_id,
              redirect_uri: redirectUri,
              code_verifier: verifier1,
            }),
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(replayRes.error).toBe("invalid_grant");

      // 5. Verify ONLY SHA-256 hashes are stored in oauth_codes and oauth_tokens (zero plaintext)
      const inspectStorage = openPostgresStorage({
        connectionString: getRlsConnectionString(),
        schema,
        tenantId: "alpha",
        max: 1,
        idleTimeoutMillis: 0,
      });
      openedStorages.push(inspectStorage);
      const codeRows = await inspectStorage.all<Record<string, unknown>>(
        "SELECT code_hash, used_at FROM oauth_codes",
      );
      const tokenRows = await inspectStorage.all<Record<string, unknown>>(
        "SELECT token_hash, token_type FROM oauth_tokens",
      );
      const serializedDb = JSON.stringify({ codeRows, tokenRows });
      expect(serializedDb).not.toContain(authCode1);
      expect(serializedDb).not.toContain(token1.access_token);
      expect(serializedDb).not.toContain(token1.refresh_token);
      expect(codeRows.map((r) => r.code_hash)).toContain(hashOAuthSecret(authCode1));
      expect(tokenRows.map((r) => r.token_hash)).toContain(hashOAuthSecret(token1.access_token));
      expect(tokenRows.map((r) => r.token_hash)).toContain(hashOAuthSecret(token1.refresh_token));

      // 6 & 7a. Connect SDK Client with OAuth access_token -> write & read as agent:oauth-worker,
      // verify role non-escalation (no sleeper tools) and ACL enforcement (secret/ hidden)
      const workerClient = new Client({ name: "oauth-mcp-client", version: "1.0.0" });
      const workerTransport = new StreamableHTTPClientTransport(
        new URL("https://alpha.cloud.loredesk.dev/mcp"),
        {
          fetch: makeWorkerFetch("https://claude.ai"),
          requestInit: { headers: { authorization: `Bearer ${token1.access_token}` } },
        },
      );
      await workerClient.connect(workerTransport);
      try {
        const listed = await workerClient.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain("write");
        expect(names).toContain("read");
        expect(names).not.toContain("sleep_begin");
        expect(names).not.toContain("sleep_apply");
        expect(names).not.toContain("sleep_end");

        // Attempting to invoke a sleeper tool directly is denied with NOT_SLEEPER (never escalated by OAuth)
        const sleeperAttempt = await workerClient.callTool({
          name: "sleep_begin",
          arguments: {},
        });
        expect(sleeperAttempt.isError).toBe(true);
        const sleeperText =
          (sleeperAttempt.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect(sleeperText).toContain("NOT_SLEEPER");

        // Write under public/ executes as agent:oauth-worker
        const writeRes = await workerClient.callTool({
          name: "write",
          arguments: {
            id: "public/oauth-note",
            type: "Note",
            title: "OAuth Note",
            body: "Written via OAuth 2.1 MCP client.",
          },
        });
        expect(writeRes.isError).not.toBe(true);
        const writeText = (writeRes.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect(writeText).not.toContain('"tenant_id"');
        expect(JSON.parse(writeText)).toMatchObject({ id: "public/oauth-note", version: 1 });

        // Read confirms author = agent:oauth-worker and ACL hides secret/payroll
        const readRes = await workerClient.callTool({
          name: "read",
          arguments: { ids: ["public/oauth-note", "secret/payroll"] },
        });
        expect(readRes.isError).not.toBe(true);
        const readPayload = JSON.parse(
          (readRes.content as { type: string; text?: string }[])[0]?.text ?? "{}",
        ) as { concepts: { id: string; author: string }[]; missing: string[] };
        expect(readPayload.concepts).toEqual([
          expect.objectContaining({ id: "public/oauth-note", author: "agent:oauth-worker" }),
        ]);
        expect(readPayload.missing).toEqual(["secret/payroll"]);
      } finally {
        await workerClient.close();
      }

      // 7b. Read-only OAuth token (scope="mcp:read"): read succeeds, write fails with FORBIDDEN
      const roVerifier = "r0r1r2r3r4r5r6r7r8r9a0a1a2a3a4a5a6a7a8a9b0b1b2b3b4";
      const roAuthz = await worker.fetch(
        new Request(
          buildAuthorizeUrl({
            scope: "mcp:read",
            code_challenge: computePkceS256Challenge(roVerifier),
          }),
          {
            headers: {
              "x-test-user-actor": "agent:oauth-readonly",
              "x-test-grant-scope": "mcp:read",
            },
          },
        ),
        env,
        createNoopCtx(),
      );
      expect(roAuthz.status).toBe(302);
      const roCode = new URL(roAuthz.headers.get("location") as string).searchParams.get(
        "code",
      ) as string;
      const roToken = await expectJsonWithoutTenantId<{
        access_token: string;
        scope: string;
        refresh_token?: string;
      }>(
        await worker.fetch(
          new Request(subAs.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: roCode,
              client_id: dcr.client_id,
              redirect_uri: redirectUri,
              code_verifier: roVerifier,
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(roToken.scope).toBe("mcp:read");
      expect(roToken.refresh_token).toBeUndefined();

      const roClient = new Client({ name: "oauth-ro-client", version: "1.0.0" });
      const roTransport = new StreamableHTTPClientTransport(
        new URL("https://alpha.cloud.loredesk.dev/mcp"),
        {
          fetch: makeWorkerFetch("https://claude.ai"),
          requestInit: { headers: { authorization: `Bearer ${roToken.access_token}` } },
        },
      );
      await roClient.connect(roTransport);
      try {
        const roRead = await roClient.callTool({
          name: "read",
          arguments: { ids: ["public/readme"] },
        });
        expect(roRead.isError).not.toBe(true);

        const roWrite = await roClient.callTool({
          name: "write",
          arguments: {
            id: "public/should-fail",
            type: "Note",
            title: "Denied",
            body: "No write scope.",
          },
        });
        expect(roWrite.isError).toBe(true);
        const roWriteText = (roWrite.content as { type: string; text?: string }[])[0]?.text ?? "";
        expect(roWriteText).toContain("FORBIDDEN");
      } finally {
        await roClient.close();
      }

      // 8. Refresh token rotation + reuse detection (revoking entire family)
      const refreshed = await expectJsonWithoutTenantId<{
        access_token: string;
        refresh_token: string;
        token_type: string;
        scope: string;
      }>(
        await worker.fetch(
          new Request(subAs.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: token1.refresh_token,
              client_id: dcr.client_id,
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(refreshed.access_token).not.toBe(token1.access_token);
      expect(refreshed.refresh_token).not.toBe(token1.refresh_token);

      // Fresh rotated access_token works on /mcp
      const freshCheck = await worker.fetch(
        new Request("https://alpha.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${refreshed.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(freshCheck.status).toBe(200);

      // Presenting the OLD (already rotated) refresh_token triggers reuse detection -> 400 invalid_grant
      // AND revokes the entire token family immediately!
      const reuseRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(subAs.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: token1.refresh_token,
              client_id: dcr.client_id,
            }),
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(reuseRes.error).toBe("invalid_grant");

      // Both the newly issued access_token AND the newly issued refresh_token are now revoked!
      const revokedAccessRes = await worker.fetch(
        new Request("https://alpha.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${refreshed.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(revokedAccessRes.status).toBe(401);

      const revokedRefreshRes = await expectJsonWithoutTenantId<{ error: string }>(
        await worker.fetch(
          new Request(subAs.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshed.refresh_token,
              client_id: dcr.client_id,
            }),
          }),
          env,
          createNoopCtx(),
        ),
        400,
      );
      expect(revokedRefreshRes.error).toBe("invalid_grant");

      // 9. Cross-desk rejection: valid alpha OAuth token fails with 401 on desk beta
      const crossDeskRes = await worker.fetch(
        new Request("https://beta.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${roToken.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(crossDeskRes.status).toBe(401);

      // 10. Revocation endpoint works + existing CLI Bearer token continues working seamlessly alongside OAuth
      const revokeRes = await expectJsonWithoutTenantId<{ ok: boolean }>(
        await worker.fetch(
          new Request(subAs.revocation_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              token: roToken.access_token,
              client_id: dcr.client_id,
            }),
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(revokeRes.ok).toBe(true);

      const postRevokeRes = await worker.fetch(
        new Request("https://alpha.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${roToken.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(postRevokeRes.status).toBe(401);

      // Existing CLI Bearer token on desk alpha still works seamlessly for full read/write
      const cliCheck = await expectJsonWithoutTenantId<{ id: string; title: string }>(
        await worker.fetch(
          new Request("https://alpha.cloud.loredesk.dev/api/v1/concepts/public/oauth-note", {
            headers: { authorization: `Bearer ${cliTokenAlpha}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(cliCheck.title).toBe("OAuth Note");
    });

    it("enforces Cloud plans, control-plane RLS, server-side entitlements, suspension, and idempotent Stripe webhooks end-to-end on PG 17", async () => {
      const schema = await createMigratedSchema();
      const clock = createFakeClock("2026-06-01T12:00:00.000Z");
      const webhookSecret = "whsec_pg17_e2e_billing_secret";

      const billingProvider = createStripeBillingProvider({
        webhookSecret,
        priceIds: {
          starter: "price_e2e_starter",
          premium: "price_e2e_premium",
          team: "price_e2e_team",
          enterprise: "price_e2e_enterprise",
        },
      });

      const cpStorage = openPostgresStorage({
        connectionString: getRlsConnectionString(),
        schema,
        tenantId: null,
        max: 2,
      });
      openedStorages.push(cpStorage);
      const controlPlane = createCloudControlPlane({ storage: cpStorage, clock });

      // 1. Signup two isolated accounts with desks; verify zero tenant_id / tenantId leaks in DTOs
      const signupA = await controlPlane.signupAccount({
        email: "  Alice@Example.COM  ",
        displayName: "Alice",
        deskSlug: "alice-desk",
        deskDisplayName: "Alice Desk",
      });
      expect(signupA.account.email).toBe("alice@example.com");
      expect(signupA.account.subscription.plan).toBe("starter");
      expect(signupA.account.subscription.status).toBe("active");
      expect(signupA.account.entitlements).toMatchObject({
        effectivePlan: "starter",
        deskAccessible: true,
        hostedSleep: false,
        pgvector: false,
        sharedTeamAccess: false,
        customAgreement: false,
      });
      expect(signupA.desk?.deskSlug).toBe("alice-desk");
      expect(JSON.stringify(signupA)).not.toContain("tenant_id");
      expect(JSON.stringify(signupA)).not.toContain("tenantId");

      const signupB = await controlPlane.signupAccount({
        email: "bob@example.com",
        displayName: "Bob",
        deskSlug: "bob-desk",
        deskDisplayName: "Bob Desk",
      });
      expect(JSON.stringify(signupB)).not.toContain("tenant_id");
      expect(JSON.stringify(signupB)).not.toContain("tenantId");

      // Cross-account isolation on control plane
      expect(
        (await controlPlane.listDesksForAccount(signupA.account.id)).map((d) => d.deskSlug),
      ).toEqual(["alice-desk"]);
      expect(
        (await controlPlane.listDesksForAccount(signupB.account.id)).map((d) => d.deskSlug),
      ).toEqual(["bob-desk"]);
      await expect(
        controlPlane.updateDeskStatus({
          accountId: signupA.account.id,
          deskSlug: "bob-desk",
          status: "archived",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Resolve opaque internal tenant IDs and seed actors + knowledge in both desks
      const runtimeA = await controlPlane.resolveDeskRuntime("alice-desk");
      const runtimeB = await controlPlane.resolveDeskRuntime("bob-desk");
      expect(runtimeA?.tenantId).toMatch(/^tnt_[0-9a-f]{32}$/);
      expect(runtimeB?.tenantId).toMatch(/^tnt_[0-9a-f]{32}$/);
      expect(runtimeA?.tenantId).not.toBe(runtimeB?.tenantId);

      const tokenA = await seedActorToken(schema, runtimeA?.tenantId ?? "", "human:alice", "Alice");
      const tokenB = await seedActorToken(schema, runtimeB?.tenantId ?? "", "human:bob", "Bob");

      const worker = createCloudflareWorker({
        cloudDomain: "cloud.loredesk.dev",
        useControlPlane: true,
        billingProvider,
        clock,
        requiredEntitlement: (req) =>
          req.headers.get("x-require-feature") === "hostedSleep" ? "hostedSleep" : null,
      });

      const env: WorkerEnv = {
        HYPERDRIVE: { connectionString: getRlsConnectionString() },
        LOREDESK_POSTGRES_SCHEMA: schema,
        LOREDESK_AUTH_MODE: "token",
      };

      // Write a concept into Alice's desk and Bob's desk over HTTP
      const writeA = await expectJsonWithoutTenantId<{ id: string; version: number }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            method: "PUT",
            headers: {
              authorization: `Bearer ${tokenA}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              type: "Note",
              title: "Alice Permanent Knowledge",
              body: "Must survive downgrades and cancellations.",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );
      expect(writeA.version).toBe(1);

      await expectJsonWithoutTenantId<{ id: string }>(
        await worker.fetch(
          new Request("https://bob-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            method: "PUT",
            headers: {
              authorization: `Bearer ${tokenB}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              type: "Note",
              title: "Bob Isolated Knowledge",
              body: "Strictly isolated from Alice.",
            }),
          }),
          env,
          createNoopCtx(),
        ),
        201,
      );

      // Starter plan is blocked from hostedSleep-gated endpoint with 402 PLAN_UPGRADE_REQUIRED
      const starterBlocked = await expectJsonWithoutTenantId<{ error: { code: string } }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/api/v1/health", {
            headers: { "x-require-feature": "hostedSleep" },
          }),
          env,
          createNoopCtx(),
        ),
        402,
      );
      expect(starterBlocked.error.code).toBe("PLAN_UPGRADE_REQUIRED");

      // 2. Trial -> Expired trial fail-closed -> Stripe webhook activation & upgrades
      const trialEndIso = "2026-06-10T12:00:00.000Z";
      const trialingA = await controlPlane.updatePlan({
        accountId: signupA.account.id,
        plan: "premium",
        status: "trialing",
        trialEndsAt: trialEndIso,
      });
      expect(hasCloudEntitlement(trialingA.entitlements, "hostedSleep")).toBe(true);
      expect(hasCloudEntitlement(trialingA.entitlements, "pgvector")).toBe(true);
      expect(hasCloudEntitlement(trialingA.entitlements, "sharedTeamAccess")).toBe(false);

      // During active trial, hostedSleep-gated route succeeds
      const trialAllowed = await worker.fetch(
        new Request("https://alice-desk.cloud.loredesk.dev/api/v1/health", {
          headers: { "x-require-feature": "hostedSleep" },
        }),
        env,
        createNoopCtx(),
      );
      expect(trialAllowed.status).toBe(200);

      // Advance clock past trialEndsAt -> fail closed to starter capabilities (desk still accessible)
      clock.set("2026-06-11T00:00:00.000Z");
      const expiredAccount = await controlPlane.getAccount(signupA.account.id);
      expect(expiredAccount?.entitlements.effectivePlan).toBe("starter");
      expect(expiredAccount?.entitlements.trialExpired).toBe(true);
      expect(expiredAccount?.entitlements.deskAccessible).toBe(true);
      expect(expiredAccount?.entitlements.hostedSleep).toBe(false);

      const expiredBlocked = await worker.fetch(
        new Request("https://alice-desk.cloud.loredesk.dev/api/v1/health", {
          headers: { "x-require-feature": "hostedSleep" },
        }),
        env,
        createNoopCtx(),
      );
      expect(expiredBlocked.status).toBe(402);

      // 3. Stripe webhook ingestion via Worker endpoint (bad sig 401, stale timestamp 401, valid sig 200, duplicate idempotent)
      const nowSec = Math.floor(Date.parse(clock.now()) / 1000);
      const webhookUrl = "https://cloud.loredesk.dev/_cloud/billing/webhook";

      async function sendStripeWebhook(
        payload: unknown,
        opts: { timestampSeconds?: number; secret?: string } = {},
      ): Promise<Response> {
        const rawBody = JSON.stringify(payload);
        const sig = signStripeWebhookPayload({
          rawBody,
          webhookSecret: opts.secret ?? webhookSecret,
          timestampSeconds: opts.timestampSeconds ?? nowSec,
        });
        return worker.fetch(
          new Request(webhookUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "stripe-signature": sig,
            },
            body: rawBody,
          }),
          env,
          createNoopCtx(),
        );
      }

      const upgradePayload = {
        id: "evt_e2e_checkout_team",
        type: "checkout.session.completed",
        data: {
          object: {
            client_reference_id: signupA.account.id,
            customer: "cus_e2e_alice",
            subscription: "sub_e2e_alice",
            payment_status: "paid",
            metadata: { price_id: "price_e2e_team", seat_limit: "5" },
          },
        },
      };

      // Invalid signature -> 401
      const badSig = await sendStripeWebhook(upgradePayload, { secret: "whsec_wrong" });
      expect(badSig.status).toBe(401);

      // Stale timestamp (> 300s) -> 401
      const staleSig = await sendStripeWebhook(upgradePayload, {
        timestampSeconds: nowSec - 600,
      });
      expect(staleSig.status).toBe(401);

      // Valid webhook upgrades Alice to active Team plan with seatLimit 5
      const okHook = await expectJsonWithoutTenantId<{
        ok: boolean;
        duplicate: boolean;
        applied: boolean;
        eventId: string;
        eventType: string;
      }>(await sendStripeWebhook(upgradePayload), 200);
      expect(okHook).toEqual({
        ok: true,
        duplicate: false,
        applied: true,
        eventId: "evt_e2e_checkout_team",
        eventType: "checkout.session.completed",
      });

      // Duplicate delivery of the exact same event_id is a strict idempotent no-op
      const dupHook = await expectJsonWithoutTenantId<{
        ok: boolean;
        duplicate: boolean;
        applied: boolean;
      }>(await sendStripeWebhook(upgradePayload), 200);
      expect(dupHook).toMatchObject({ ok: true, duplicate: true, applied: false });
      expect(await controlPlane.hasProcessedBillingEvent("stripe", "evt_e2e_checkout_team")).toBe(
        true,
      );

      const teamAcct = await controlPlane.getAccountByProviderCustomerId("cus_e2e_alice");
      expect(teamAcct?.subscription.plan).toBe("team");
      expect(teamAcct?.subscription.status).toBe("active");
      expect(teamAcct?.subscription.seatLimit).toBe(5);
      expect(teamAcct?.entitlements).toMatchObject({
        effectivePlan: "team",
        hostedSleep: true,
        pgvector: true,
        sharedTeamAccess: true,
        customAgreement: false,
      });
      expect(teamAcct).not.toBeNull();
      if (!teamAcct) throw new Error("expected teamAcct");
      expect(checkSeatLimit(teamAcct.entitlements, 5).allowed).toBe(true);
      expect(checkSeatLimit(teamAcct.entitlements, 6).allowed).toBe(false);

      // Upgrade to Enterprise via customer.subscription.updated webhook
      await expectJsonWithoutTenantId(
        await sendStripeWebhook({
          id: "evt_e2e_sub_enterprise",
          type: "customer.subscription.updated",
          data: {
            object: {
              id: "sub_e2e_alice",
              customer: "cus_e2e_alice",
              status: "active",
              trial_end: null,
              cancel_at_period_end: false,
              items: { data: [{ price: { id: "price_e2e_enterprise" }, quantity: 20 }] },
            },
          },
        }),
        200,
      );
      const entAcct = await controlPlane.getAccount(signupA.account.id);
      expect(entAcct?.entitlements).toMatchObject({
        effectivePlan: "enterprise",
        hostedSleep: true,
        pgvector: true,
        sharedTeamAccess: true,
        customAgreement: true,
        seatLimit: 20,
      });

      // 4. Cancellation / downgrade preserves desk data while dropping paid entitlements
      await expectJsonWithoutTenantId(
        await sendStripeWebhook({
          id: "evt_e2e_sub_deleted",
          type: "customer.subscription.deleted",
          data: {
            object: {
              id: "sub_e2e_alice",
              customer: "cus_e2e_alice",
            },
          },
        }),
        200,
      );
      const canceledAcct = await controlPlane.getAccount(signupA.account.id);
      expect(canceledAcct?.subscription.status).toBe("canceled");
      expect(canceledAcct?.entitlements.effectivePlan).toBe("starter");
      expect(canceledAcct?.entitlements.hostedSleep).toBe(false);
      expect(canceledAcct?.entitlements.deskAccessible).toBe(true);

      // Desk data is 100% preserved after cancellation!
      const preservedRead = await expectJsonWithoutTenantId<{
        id: string;
        title: string;
        body: string;
      }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            headers: { authorization: `Bearer ${tokenA}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(preservedRead.title).toBe("Alice Permanent Knowledge");
      expect(preservedRead.body).toContain("Must survive downgrades");

      // 5. Suspension blocks HTTP & MCP with 402 ACCOUNT_SUSPENDED while Bob's desk remains unaffected
      await expectJsonWithoutTenantId(
        await sendStripeWebhook({
          id: "evt_e2e_sub_suspended",
          type: "customer.subscription.updated",
          data: {
            object: {
              id: "sub_e2e_alice",
              customer: "cus_e2e_alice",
              status: "unpaid",
            },
          },
        }),
        200,
      );

      const suspRest = await expectJsonWithoutTenantId<{ error: { code: string } }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            headers: { authorization: `Bearer ${tokenA}` },
          }),
          env,
          createNoopCtx(),
        ),
        402,
      );
      expect(suspRest.error.code).toBe("ACCOUNT_SUSPENDED");

      const suspMcp = await expectJsonWithoutTenantId<{ error: { code: string } }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/mcp", {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokenA}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          }),
          env,
          createNoopCtx(),
        ),
        402,
      );
      expect(suspMcp.error.code).toBe("ACCOUNT_SUSPENDED");

      // Bob's desk is completely unaffected and isolated
      const bobRead = await expectJsonWithoutTenantId<{ title: string }>(
        await worker.fetch(
          new Request("https://bob-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            headers: { authorization: `Bearer ${tokenB}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(bobRead.title).toBe("Bob Isolated Knowledge");

      // Reactivating via invoice.paid restores HTTP & MCP access cleanly
      await expectJsonWithoutTenantId(
        await sendStripeWebhook({
          id: "evt_e2e_invoice_paid",
          type: "invoice.paid",
          data: {
            object: {
              customer: "cus_e2e_alice",
              subscription: "sub_e2e_alice",
              lines: { data: [{ price: { id: "price_e2e_premium" } }] },
            },
          },
        }),
        200,
      );

      const restoredRead = await expectJsonWithoutTenantId<{ title: string }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            headers: { authorization: `Bearer ${tokenA}` },
          }),
          env,
          createNoopCtx(),
        ),
        200,
      );
      expect(restoredRead.title).toBe("Alice Permanent Knowledge");

      const restoredMcp = await worker.fetch(
        new Request("https://alice-desk.cloud.loredesk.dev/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenA}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        createNoopCtx(),
      );
      expect(restoredMcp.status).toBe(200);

      // Archiving Alice's desk returns 403 DESK_ARCHIVED
      await controlPlane.updateDeskStatus({
        accountId: signupA.account.id,
        deskSlug: "alice-desk",
        status: "archived",
      });
      const archivedRes = await expectJsonWithoutTenantId<{ error: { code: string } }>(
        await worker.fetch(
          new Request("https://alice-desk.cloud.loredesk.dev/api/v1/concepts/kb/plan-note", {
            headers: { authorization: `Bearer ${tokenA}` },
          }),
          env,
          createNoopCtx(),
        ),
        403,
      );
      expect(archivedRes.error.code).toBe("DESK_ARCHIVED");
    });
  },
);
