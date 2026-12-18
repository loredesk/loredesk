import { randomBytes } from "node:crypto";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  type Desk,
  getBundledPostgresMigrations,
  migrate,
  openPostgresStorage,
  type Storage,
} from "@loredesk/core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";

const connectionString = process.env.LOREDESK_TEST_POSTGRES_URL?.trim() || "";

const RLS_TEST_ROLE = "loredesk_rls_test";
const RLS_TEST_PASSWORD = "loredesk_rls_test_pw";

function buildRoleConnectionString(baseUrl: string, role: string, password: string): string {
  const url = new URL(baseUrl);
  url.username = role;
  url.password = password;
  return url.toString();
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

async function callMcpTool<T>(
  app: ReturnType<typeof createApp>,
  name: string,
  args: Record<string, unknown>,
  token?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  const res = await app.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const envelope = await expectJsonWithoutTenantId<{
    result?: { isError?: boolean; content?: { type: string; text?: string }[] };
    error?: unknown;
  }>(res, 200);
  expect(envelope.error).toBeUndefined();
  expect(envelope.result?.isError).not.toBe(true);
  const text = envelope.result?.content?.[0]?.text;
  expect(typeof text).toBe("string");
  expect(text).not.toContain('"tenant_id"');
  const payload = JSON.parse(text as string) as T;
  assertNoTenantIdInJson(payload);
  return payload;
}

describe.skipIf(!connectionString)(
  "HTTP & MCP PostgreSQL multi-tenant RLS isolation (non-superuser)",
  () => {
    const runId = randomBytes(6).toString("hex");
    let schemaSeq = 0;
    const createdSchemas: string[] = [];
    const openedDesks: Desk[] = [];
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
        await tx.exec(`GRANT USAGE ON SCHEMA public TO ${RLS_TEST_ROLE}`);
      });
      roleEnsured = true;
    }

    async function createMigratedTenantSchema(): Promise<string> {
      await ensureRlsRole();
      const admin = getAdminStorage();
      const schema = `ld_http_rls_${runId}_${++schemaSeq}`;
      await admin.exec(`CREATE SCHEMA "${schema}"`);
      createdSchemas.push(schema);

      const schemaAdmin = openPostgresStorage({
        connectionString,
        schema,
        max: 2,
        tenantId: null,
      });
      try {
        const clock = createFakeClock("2026-12-18T00:00:00.000Z");
        const migrations = getBundledPostgresMigrations();
        expect(migrations).toHaveLength(19);
        await migrate(schemaAdmin, migrations, () => clock.now());
      } finally {
        await schemaAdmin.close();
      }

      await admin.exec(`GRANT USAGE ON SCHEMA "${schema}" TO ${RLS_TEST_ROLE}`);
      await admin.exec(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${RLS_TEST_ROLE}`,
      );
      await admin.exec(
        `GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${RLS_TEST_ROLE}`,
      );
      return schema;
    }

    function createTenantDesk(schema: string, tenantId: string): { desk: Desk; storage: Storage } {
      const rlsConnectionString = buildRoleConnectionString(
        connectionString,
        RLS_TEST_ROLE,
        RLS_TEST_PASSWORD,
      );
      const storage = openPostgresStorage({
        connectionString: rlsConnectionString,
        schema,
        tenantId,
        max: 4,
      });
      openedStorages.push(storage);
      const clock = createFakeClock("2026-12-18T10:00:00.000Z");
      const desk = createDesk({ storage, clock });
      openedDesks.push(desk);
      return { desk, storage };
    }

    afterEach(async () => {
      for (const desk of openedDesks.splice(0)) {
        await desk.close().catch(() => {});
      }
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

    async function seedTwoTenantApps() {
      const schema = await createMigratedTenantSchema();
      const { desk: deskA, storage: storageA } = createTenantDesk(schema, "http-tenant-a");
      const { desk: deskB, storage: storageB } = createTenantDesk(schema, "http-tenant-b");

      // Verify both storages connect as the non-superuser NOBYPASSRLS role.
      for (const storage of [storageA, storageB]) {
        const roleInfo = await storage.get<{
          current_user: string;
          rolsuper: boolean;
          rolbypassrls: boolean;
        }>(
          `SELECT current_user, rolsuper, rolbypassrls
           FROM pg_roles
           WHERE rolname = current_user`,
        );
        expect(roleInfo).toEqual({
          current_user: RLS_TEST_ROLE,
          rolsuper: false,
          rolbypassrls: false,
        });
      }

      const deskIdA = await deskA.getDeskId();
      const deskIdB = await deskB.getDeskId();
      expect(deskIdA).not.toBe(deskIdB);

      // Register identical actor IDs with distinct Bearer tokens in both tenants.
      const ownerA = await deskA.actors.addActor("human:owner", {
        name: "Alpha Owner",
        withToken: true,
      });
      const ownerB = await deskB.actors.addActor("human:owner", {
        name: "Beta Owner",
        withToken: true,
      });
      const readerA = await deskA.actors.addActor("agent:reader", {
        name: "Alpha Reader",
        withToken: true,
      });
      const readerB = await deskB.actors.addActor("agent:reader", {
        name: "Beta Reader",
        withToken: true,
      });

      const ownerTokenA = ownerA.token as string;
      const ownerTokenB = ownerB.token as string;
      const readerTokenA = readerA.token as string;
      const readerTokenB = readerB.token as string;
      expect(ownerTokenA).toBeTruthy();
      expect(ownerTokenB).toBeTruthy();
      expect(readerTokenA).toBeTruthy();
      expect(readerTokenB).toBeTruthy();

      // Seed Tenant A: overlapping ID, tenant-unique public concept, ACL-hidden concept, draft, project + task.
      await deskA.changes.write("human:owner", {
        id: "public/handbook",
        type: "Guide",
        title: "Alpha Public Handbook",
        description: "Tenant A handbook referencing secret/vault-alpha",
        status: "published",
        body: "Alpha keyword alphazephyr. See [[secret/vault-alpha]] and [Alpha Only](./alpha-only.md).",
      });
      await deskA.changes.write("human:owner", {
        id: "public/alpha-only",
        type: "Guide",
        title: "Alpha Exclusive Guide",
        status: "published",
        body: "Tenant A exclusive token cobaltlumina linking to [Handbook](./handbook.md).",
      });
      await deskA.changes.write("human:owner", {
        id: "secret/vault-alpha",
        type: "Note",
        title: "Alpha Secret Vault",
        status: "published",
        body: "Top secret alpha payload obsidiankestrel.",
      });
      await deskA.changes.write("human:owner", {
        id: "drafts/alpha-draft",
        type: "Note",
        title: "Alpha Draft Memo",
        status: "draft",
        body: "Unpublished alpha draft indigocascade.",
      });
      await deskA.projects.projectCreate("human:owner", {
        slug: "launch",
        title: "Alpha Launch Project",
        goal: "Ship Tenant A launch",
        owner: "human:owner",
      });
      const taskA = await deskA.tasks.taskCreate("human:owner", {
        title: "Alpha Launch Task",
        body: "Verify Tenant A launch checklist.",
        project: "projects/launch",
        assignee: "human:owner",
      });

      // Seed Tenant B: overlapping ID, tenant-unique public concept, secret concept, draft, project + task.
      await deskB.changes.write("human:owner", {
        id: "public/handbook",
        type: "Guide",
        title: "Beta Public Handbook",
        description: "Tenant B handbook referencing secret/vault-beta",
        status: "published",
        body: "Beta keyword betavortex. See [[secret/vault-beta]] and [Beta Only](./beta-only.md).",
      });
      await deskB.changes.write("human:owner", {
        id: "public/beta-only",
        type: "Guide",
        title: "Beta Exclusive Guide",
        status: "published",
        body: "Tenant B exclusive token saffronprism linking to [Handbook](./handbook.md).",
      });
      await deskB.changes.write("human:owner", {
        id: "secret/vault-beta",
        type: "Note",
        title: "Beta Secret Vault",
        status: "published",
        body: "Top secret beta payload vermilionquartz.",
      });
      await deskB.changes.write("human:owner", {
        id: "drafts/beta-draft",
        type: "Note",
        title: "Beta Draft Memo",
        status: "draft",
        body: "Unpublished beta draft crimsonhalcyon.",
      });
      await deskB.projects.projectCreate("human:owner", {
        slug: "launch",
        title: "Beta Launch Project",
        goal: "Ship Tenant B launch",
        owner: "human:owner",
      });
      const taskB = await deskB.tasks.taskCreate("human:owner", {
        title: "Beta Launch Task",
        body: "Verify Tenant B launch checklist.",
        project: "projects/launch",
        assignee: "human:owner",
      });

      // Configure ACL and enable acl_body_redaction on Tenant A ONLY.
      await deskA.acl.set("agent:reader", "public/", "read");
      await deskA.acl.set("agent:reader", "secret/", "none");
      await deskA.acl.set(ANONYMOUS_ACL_ACTOR, "secret/", "none");
      await deskA.acl.setBodyRedaction(true);

      await deskB.acl.set("agent:reader", "public/", "read");
      await deskB.acl.set("agent:reader", "secret/", "none");
      await deskB.acl.setBodyRedaction(false);

      expect(await deskA.acl.getBodyRedaction()).toBe(true);
      expect(await deskB.acl.getBodyRedaction()).toBe(false);

      const appA = createApp({
        desk: deskA,
        authMode: "public-read",
        publicRateLimit: 0,
        uiDir: false,
      });
      const appB = createApp({
        desk: deskB,
        authMode: "public-read",
        publicRateLimit: 0,
        uiDir: false,
      });

      return {
        appA,
        appB,
        deskIdA,
        deskIdB,
        ownerTokenA,
        ownerTokenB,
        readerTokenA,
        readerTokenB,
        taskA,
        taskB,
      };
    }

    it("strictly isolates authenticated REST endpoints across tenants without leaking tenant_id", async () => {
      const {
        appA,
        appB,
        deskIdA,
        deskIdB,
        ownerTokenA,
        ownerTokenB,
        readerTokenA,
        readerTokenB,
        taskA,
        taskB,
      } = await seedTwoTenantApps();

      // Health exposes distinct desk_id per tenant and never leaks tenant_id.
      const healthA = await expectJsonWithoutTenantId<{ desk_id: string }>(
        await appA.request("/api/v1/health"),
      );
      const healthB = await expectJsonWithoutTenantId<{ desk_id: string }>(
        await appB.request("/api/v1/health"),
      );
      expect(healthA.desk_id).toBe(deskIdA);
      expect(healthB.desk_id).toBe(deskIdB);

      // Cross-tenant Bearer tokens are rejected with 401 on the opposite tenant.
      expect(
        (
          await appA.request("/api/v1/concepts", {
            headers: { authorization: `Bearer ${ownerTokenB}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await appB.request("/api/v1/concepts", {
            headers: { authorization: `Bearer ${ownerTokenA}` },
          })
        ).status,
      ).toBe(401);

      // GET /api/v1/concepts
      const conceptsA = await expectJsonWithoutTenantId<{ concepts: { id: string }[] }>(
        await appA.request("/api/v1/concepts", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const conceptsB = await expectJsonWithoutTenantId<{ concepts: { id: string }[] }>(
        await appB.request("/api/v1/concepts", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      const conceptIdsA = conceptsA.concepts.map((c) => c.id);
      const conceptIdsB = conceptsB.concepts.map((c) => c.id);
      expect(conceptIdsA).toContain("public/handbook");
      expect(conceptIdsA).toContain("public/alpha-only");
      expect(conceptIdsA).toContain("secret/vault-alpha");
      expect(conceptIdsA).not.toContain("public/beta-only");
      expect(conceptIdsA).not.toContain("secret/vault-beta");
      expect(conceptIdsA).not.toContain("drafts/beta-draft");

      expect(conceptIdsB).toContain("public/handbook");
      expect(conceptIdsB).toContain("public/beta-only");
      expect(conceptIdsB).toContain("secret/vault-beta");
      expect(conceptIdsB).not.toContain("public/alpha-only");
      expect(conceptIdsB).not.toContain("secret/vault-alpha");
      expect(conceptIdsB).not.toContain("drafts/alpha-draft");

      // GET /api/v1/concepts/:id (overlapping ID, cross-tenant 404, and tenant-scoped acl_body_redaction)
      const handbookA = await expectJsonWithoutTenantId<{ title?: string; body: string }>(
        await appA.request("/api/v1/concepts/public/handbook", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const handbookB = await expectJsonWithoutTenantId<{ title?: string; body: string }>(
        await appB.request("/api/v1/concepts/public/handbook", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      expect(handbookA.title).toBe("Alpha Public Handbook");
      expect(handbookA.body).toContain("alphazephyr");
      expect(handbookA.body).not.toContain("betavortex");
      expect(handbookB.title).toBe("Beta Public Handbook");
      expect(handbookB.body).toContain("betavortex");
      expect(handbookB.body).not.toContain("alphazephyr");

      // Cross-tenant unique IDs return 404 NOT_FOUND.
      await expectJsonWithoutTenantId(
        await appA.request("/api/v1/concepts/public/beta-only", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
        404,
      );
      await expectJsonWithoutTenantId(
        await appB.request("/api/v1/concepts/public/alpha-only", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
        404,
      );

      // Read-only actor sees acl_body_redaction applied on Tenant A only, not Tenant B.
      const readerHandbookA = await expectJsonWithoutTenantId<{
        description?: string;
        body: string;
      }>(
        await appA.request("/api/v1/concepts/public/handbook", {
          headers: { authorization: `Bearer ${readerTokenA}` },
        }),
      );
      const readerHandbookB = await expectJsonWithoutTenantId<{
        description?: string;
        body: string;
      }>(
        await appB.request("/api/v1/concepts/public/handbook", {
          headers: { authorization: `Bearer ${readerTokenB}` },
        }),
      );
      expect(readerHandbookA.body).toContain("alphazephyr");
      expect(readerHandbookA.body).not.toContain("secret/vault-alpha");
      expect(readerHandbookA.description).not.toContain("secret/vault-alpha");
      expect(readerHandbookB.body).toContain("betavortex");
      expect(readerHandbookB.body).toContain("secret/vault-beta");

      // GET /api/v1/search (own terms hit, cross-tenant terms return empty)
      const searchA = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await appA.request("/api/v1/search?q=alphazephyr", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const searchACross = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await appA.request("/api/v1/search?q=betavortex", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const searchB = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await appB.request("/api/v1/search?q=betavortex", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      const searchBCross = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await appB.request("/api/v1/search?q=alphazephyr", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      expect(searchA.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(searchACross.hits).toEqual([]);
      expect(searchB.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(searchBCross.hits).toEqual([]);

      // GET /api/v1/tasks
      const tasksA = await expectJsonWithoutTenantId<{ tasks: { id: string; title?: string }[] }>(
        await appA.request("/api/v1/tasks", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const tasksB = await expectJsonWithoutTenantId<{ tasks: { id: string; title?: string }[] }>(
        await appB.request("/api/v1/tasks", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      expect(tasksA.tasks.map((t) => ({ id: t.id, title: t.title }))).toEqual([
        { id: taskA.id, title: "Alpha Launch Task" },
      ]);
      expect(tasksB.tasks.map((t) => ({ id: t.id, title: t.title }))).toEqual([
        { id: taskB.id, title: "Beta Launch Task" },
      ]);

      // GET /api/v1/graph
      const graphA = await expectJsonWithoutTenantId<{ nodes: { id: string }[] }>(
        await appA.request("/api/v1/graph", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const graphB = await expectJsonWithoutTenantId<{ nodes: { id: string }[] }>(
        await appB.request("/api/v1/graph", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      expect(graphA.nodes.map((n) => n.id)).toContain("public/alpha-only");
      expect(graphA.nodes.map((n) => n.id)).toContain("secret/vault-alpha");
      expect(graphA.nodes.map((n) => n.id)).not.toContain("public/beta-only");
      expect(graphA.nodes.map((n) => n.id)).not.toContain("secret/vault-beta");

      expect(graphB.nodes.map((n) => n.id)).toContain("public/beta-only");
      expect(graphB.nodes.map((n) => n.id)).toContain("secret/vault-beta");
      expect(graphB.nodes.map((n) => n.id)).not.toContain("public/alpha-only");
      expect(graphB.nodes.map((n) => n.id)).not.toContain("secret/vault-alpha");

      // GET /api/v1/orient
      const orientA = await expectJsonWithoutTenantId<Record<string, unknown>>(
        await appA.request("/api/v1/orient", {
          headers: { authorization: `Bearer ${ownerTokenA}` },
        }),
      );
      const orientB = await expectJsonWithoutTenantId<Record<string, unknown>>(
        await appB.request("/api/v1/orient", {
          headers: { authorization: `Bearer ${ownerTokenB}` },
        }),
      );
      expect(JSON.stringify(orientA)).toContain("Alpha");
      expect(JSON.stringify(orientA)).not.toContain("Beta");
      expect(JSON.stringify(orientB)).toContain("Beta");
      expect(JSON.stringify(orientB)).not.toContain("Alpha");
    });

    it("strictly isolates anonymous public-read REST endpoints (including acl_body_redaction) without leaking existence or tenant_id", async () => {
      const { appA, appB } = await seedTwoTenantApps();

      // Anonymous GET /api/v1/concepts
      const anonConceptsA = await expectJsonWithoutTenantId<{ concepts: { id: string }[] }>(
        await appA.request("/api/v1/concepts"),
      );
      const anonConceptsB = await expectJsonWithoutTenantId<{ concepts: { id: string }[] }>(
        await appB.request("/api/v1/concepts"),
      );
      const anonIdsA = anonConceptsA.concepts.map((c) => c.id);
      const anonIdsB = anonConceptsB.concepts.map((c) => c.id);

      // Tenant A anonymous hides secret/vault-alpha (ACL none) and drafts, and sees zero Tenant B concepts.
      expect(anonIdsA).toContain("public/handbook");
      expect(anonIdsA).toContain("public/alpha-only");
      expect(anonIdsA).not.toContain("secret/vault-alpha");
      expect(anonIdsA).not.toContain("drafts/alpha-draft");
      expect(anonIdsA).not.toContain("public/beta-only");
      expect(anonIdsA).not.toContain("secret/vault-beta");
      expect(anonIdsA).not.toContain("drafts/beta-draft");

      // Tenant B anonymous sees its own published concepts and zero Tenant A public or redacted concepts.
      expect(anonIdsB).toContain("public/handbook");
      expect(anonIdsB).toContain("public/beta-only");
      expect(anonIdsB).toContain("secret/vault-beta");
      expect(anonIdsB).not.toContain("drafts/beta-draft");
      expect(anonIdsB).not.toContain("public/alpha-only");
      expect(anonIdsB).not.toContain("secret/vault-alpha");
      expect(anonIdsB).not.toContain("drafts/alpha-draft");

      // Anonymous GET /api/v1/concepts/:id
      const anonHandbookA = await expectJsonWithoutTenantId<{
        title?: string;
        description?: string;
        body: string;
      }>(await appA.request("/api/v1/concepts/public/handbook"));
      const anonHandbookB = await expectJsonWithoutTenantId<{
        title?: string;
        description?: string;
        body: string;
      }>(await appB.request("/api/v1/concepts/public/handbook"));

      expect(anonHandbookA.title).toBe("Alpha Public Handbook");
      expect(anonHandbookA.body).toContain("alphazephyr");
      expect(anonHandbookA.body).not.toContain("secret/vault-alpha");
      expect(anonHandbookA.description).not.toContain("secret/vault-alpha");
      expect(anonHandbookA.body).not.toContain("betavortex");

      expect(anonHandbookB.title).toBe("Beta Public Handbook");
      expect(anonHandbookB.body).toContain("betavortex");
      expect(anonHandbookB.body).toContain("secret/vault-beta");
      expect(anonHandbookB.body).not.toContain("alphazephyr");
      expect(anonHandbookB.body).not.toContain("secret/vault-alpha");

      // Cross-tenant existence probing must return 404 NOT_FOUND in both directions
      // (both public and ACL-redacted concepts).
      await expectJsonWithoutTenantId(
        await appB.request("/api/v1/concepts/public/alpha-only"),
        404,
      );
      await expectJsonWithoutTenantId(
        await appB.request("/api/v1/concepts/secret/vault-alpha"),
        404,
      );
      await expectJsonWithoutTenantId(
        await appB.request("/api/v1/concepts/drafts/alpha-draft"),
        404,
      );

      await expectJsonWithoutTenantId(await appA.request("/api/v1/concepts/public/beta-only"), 404);
      await expectJsonWithoutTenantId(
        await appA.request("/api/v1/concepts/secret/vault-beta"),
        404,
      );
      await expectJsonWithoutTenantId(
        await appA.request("/api/v1/concepts/secret/vault-alpha"),
        404,
      );
      await expectJsonWithoutTenantId(
        await appA.request("/api/v1/concepts/drafts/beta-draft"),
        404,
      );

      // Anonymous GET /api/v1/search
      for (const query of ["alphazephyr", "cobaltlumina", "obsidiankestrel", "indigocascade"]) {
        const res = await expectJsonWithoutTenantId<{ hits: unknown[] }>(
          await appB.request(`/api/v1/search?q=${query}&include_drafts=true`),
        );
        expect(res.hits, `Tenant B anonymous search for ${query} must be empty`).toEqual([]);
      }
      for (const query of [
        "betavortex",
        "saffronprism",
        "vermilionquartz",
        "crimsonhalcyon",
        "obsidiankestrel",
        "indigocascade",
      ]) {
        const res = await expectJsonWithoutTenantId<{ hits: unknown[] }>(
          await appA.request(`/api/v1/search?q=${query}&include_drafts=true`),
        );
        expect(res.hits, `Tenant A anonymous search for ${query} must be empty`).toEqual([]);
      }

      const anonSearchOwnA = await expectJsonWithoutTenantId<{
        hits: { id: string; snippet?: string; description?: string }[];
      }>(await appA.request("/api/v1/search?q=alphazephyr"));
      expect(anonSearchOwnA.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(JSON.stringify(anonSearchOwnA)).not.toContain("secret/vault-alpha");

      const anonSearchOwnB = await expectJsonWithoutTenantId<{ hits: { id: string }[] }>(
        await appB.request("/api/v1/search?q=betavortex"),
      );
      expect(anonSearchOwnB.hits.map((h) => h.id)).toEqual(["public/handbook"]);

      // Anonymous GET /api/v1/graph
      const anonGraphA = await expectJsonWithoutTenantId<{ nodes: { id: string }[] }>(
        await appA.request("/api/v1/graph"),
      );
      const anonGraphB = await expectJsonWithoutTenantId<{ nodes: { id: string }[] }>(
        await appB.request("/api/v1/graph"),
      );
      const anonGraphIdsA = anonGraphA.nodes.map((n) => n.id);
      const anonGraphIdsB = anonGraphB.nodes.map((n) => n.id);

      expect(anonGraphIdsA).toContain("public/handbook");
      expect(anonGraphIdsA).toContain("public/alpha-only");
      expect(anonGraphIdsA).not.toContain("secret/vault-alpha");
      expect(anonGraphIdsA).not.toContain("public/beta-only");
      expect(anonGraphIdsA).not.toContain("secret/vault-beta");

      expect(anonGraphIdsB).toContain("public/handbook");
      expect(anonGraphIdsB).toContain("public/beta-only");
      expect(anonGraphIdsB).toContain("secret/vault-beta");
      expect(anonGraphIdsB).not.toContain("public/alpha-only");
      expect(anonGraphIdsB).not.toContain("secret/vault-alpha");

      // Centering graph on the other tenant's concept returns 404.
      await expectJsonWithoutTenantId(
        await appB.request("/api/v1/graph?center=public/alpha-only"),
        404,
      );
      await expectJsonWithoutTenantId(
        await appB.request("/api/v1/graph?center=secret/vault-alpha"),
        404,
      );
      await expectJsonWithoutTenantId(
        await appA.request("/api/v1/graph?center=public/beta-only"),
        404,
      );

      // Anonymous GET /api/v1/tasks
      const anonTasksA = await expectJsonWithoutTenantId<{ tasks: { title?: string }[] }>(
        await appA.request("/api/v1/tasks"),
      );
      const anonTasksB = await expectJsonWithoutTenantId<{ tasks: { title?: string }[] }>(
        await appB.request("/api/v1/tasks"),
      );
      expect(anonTasksA.tasks.map((t) => t.title)).toEqual(["Alpha Launch Task"]);
      expect(anonTasksB.tasks.map((t) => t.title)).toEqual(["Beta Launch Task"]);

      // Anonymous GET /api/v1/orient
      const anonOrientA = await expectJsonWithoutTenantId<{
        actor: string;
        sections: { path: string }[];
      }>(await appA.request("/api/v1/orient"));
      const anonOrientB = await expectJsonWithoutTenantId<{
        actor: string;
        sections: { path: string }[];
      }>(await appB.request("/api/v1/orient"));
      expect(anonOrientA.actor).toBe("anonymous");
      expect(anonOrientB.actor).toBe("anonymous");
      expect(JSON.stringify(anonOrientA)).not.toContain("Beta");
      expect(JSON.stringify(anonOrientA)).not.toContain("secret/vault-alpha");
      expect(JSON.stringify(anonOrientB)).not.toContain("Alpha");
      expect(JSON.stringify(anonOrientB)).not.toContain("secret/vault-alpha");
    });

    it("strictly isolates MCP Streamable HTTP POST /mcp tool calls across tenants without leaking tenant_id", async () => {
      const { appA, appB, ownerTokenA, ownerTokenB, readerTokenA, readerTokenB } =
        await seedTwoTenantApps();

      // Cross-tenant Bearer token fails HTTP auth on /mcp with 401.
      const crossMcpRes = await appA.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerTokenB}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "orient", arguments: {} },
        }),
      });
      await expectJsonWithoutTenantId(crossMcpRes, 401);

      // Authenticated MCP read
      const mcpReadAuthA = await callMcpTool<{
        concepts: { id: string; title?: string; body: string }[];
        missing: string[];
      }>(
        appA,
        "read",
        { ids: ["public/handbook", "secret/vault-alpha", "public/beta-only", "secret/vault-beta"] },
        ownerTokenA,
      );
      expect(mcpReadAuthA.concepts.map((c) => c.id)).toEqual([
        "public/handbook",
        "secret/vault-alpha",
      ]);
      expect(mcpReadAuthA.concepts[0]?.title).toBe("Alpha Public Handbook");
      expect(mcpReadAuthA.missing).toEqual(["public/beta-only", "secret/vault-beta"]);

      const mcpReadAuthB = await callMcpTool<{
        concepts: { id: string; title?: string; body: string }[];
        missing: string[];
      }>(
        appB,
        "read",
        {
          ids: ["public/handbook", "secret/vault-beta", "public/alpha-only", "secret/vault-alpha"],
        },
        ownerTokenB,
      );
      expect(mcpReadAuthB.concepts.map((c) => c.id)).toEqual([
        "public/handbook",
        "secret/vault-beta",
      ]);
      expect(mcpReadAuthB.concepts[0]?.title).toBe("Beta Public Handbook");
      expect(mcpReadAuthB.missing).toEqual(["public/alpha-only", "secret/vault-alpha"]);

      // Authenticated read-only actor honors tenant-scoped acl_body_redaction over MCP too.
      const mcpReadReaderA = await callMcpTool<{
        concepts: { id: string; body: string }[];
        missing: string[];
      }>(appA, "read", { ids: ["public/handbook", "secret/vault-alpha"] }, readerTokenA);
      expect(mcpReadReaderA.concepts.map((c) => c.id)).toEqual(["public/handbook"]);
      expect(mcpReadReaderA.concepts[0]?.body).not.toContain("secret/vault-alpha");
      expect(mcpReadReaderA.missing).toEqual(["secret/vault-alpha"]);

      const mcpReadReaderB = await callMcpTool<{
        concepts: { id: string; body: string }[];
        missing: string[];
      }>(appB, "read", { ids: ["public/handbook", "secret/vault-beta"] }, readerTokenB);
      expect(mcpReadReaderB.concepts.map((c) => c.id)).toEqual(["public/handbook"]);
      expect(mcpReadReaderB.concepts[0]?.body).toContain("secret/vault-beta");
      expect(mcpReadReaderB.missing).toEqual(["secret/vault-beta"]);

      // Anonymous MCP read (public-read mode)
      const mcpReadAnonA = await callMcpTool<{
        concepts: { id: string; title?: string; body: string }[];
        missing: string[];
      }>(appA, "read", {
        ids: ["public/handbook", "secret/vault-alpha", "public/beta-only", "secret/vault-beta"],
      });
      expect(mcpReadAnonA.concepts.map((c) => c.id)).toEqual(["public/handbook"]);
      expect(mcpReadAnonA.concepts[0]?.title).toBe("Alpha Public Handbook");
      expect(mcpReadAnonA.concepts[0]?.body).not.toContain("secret/vault-alpha");
      expect(mcpReadAnonA.missing).toEqual([
        "secret/vault-alpha",
        "public/beta-only",
        "secret/vault-beta",
      ]);

      const mcpReadAnonB = await callMcpTool<{
        concepts: { id: string; title?: string; body: string }[];
        missing: string[];
      }>(appB, "read", {
        ids: ["public/handbook", "public/alpha-only", "secret/vault-alpha"],
      });
      expect(mcpReadAnonB.concepts.map((c) => c.id)).toEqual(["public/handbook"]);
      expect(mcpReadAnonB.concepts[0]?.title).toBe("Beta Public Handbook");
      expect(mcpReadAnonB.concepts[0]?.body).toContain("betavortex");
      expect(mcpReadAnonB.missing).toEqual(["public/alpha-only", "secret/vault-alpha"]);

      // Authenticated and anonymous MCP search
      const mcpSearchAuthA = await callMcpTool<{ hits: { id: string }[] }>(
        appA,
        "search",
        { query: "alphazephyr" },
        ownerTokenA,
      );
      const mcpSearchAuthACross = await callMcpTool<{ hits: { id: string }[] }>(
        appA,
        "search",
        { query: "betavortex" },
        ownerTokenA,
      );
      const mcpSearchAuthB = await callMcpTool<{ hits: { id: string }[] }>(
        appB,
        "search",
        { query: "betavortex" },
        ownerTokenB,
      );
      const mcpSearchAuthBCross = await callMcpTool<{ hits: { id: string }[] }>(
        appB,
        "search",
        { query: "alphazephyr" },
        ownerTokenB,
      );
      expect(mcpSearchAuthA.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(mcpSearchAuthACross.hits).toEqual([]);
      expect(mcpSearchAuthB.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(mcpSearchAuthBCross.hits).toEqual([]);

      const mcpSearchAnonA = await callMcpTool<{ hits: { id: string }[] }>(appA, "search", {
        query: "alphazephyr",
      });
      const mcpSearchAnonACross = await callMcpTool<{ hits: { id: string }[] }>(appA, "search", {
        query: "betavortex",
      });
      const mcpSearchAnonB = await callMcpTool<{ hits: { id: string }[] }>(appB, "search", {
        query: "betavortex",
      });
      const mcpSearchAnonBCross = await callMcpTool<{ hits: { id: string }[] }>(appB, "search", {
        query: "alphazephyr",
      });
      const mcpSearchAnonBRedactedA = await callMcpTool<{ hits: { id: string }[] }>(
        appB,
        "search",
        { query: "obsidiankestrel" },
      );
      expect(mcpSearchAnonA.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(mcpSearchAnonACross.hits).toEqual([]);
      expect(mcpSearchAnonB.hits.map((h) => h.id)).toEqual(["public/handbook"]);
      expect(mcpSearchAnonBCross.hits).toEqual([]);
      expect(mcpSearchAnonBRedactedA.hits).toEqual([]);

      // Authenticated MCP task_list and orient
      const mcpTasksA = await callMcpTool<{ tasks: { title?: string }[] }>(
        appA,
        "task_list",
        {},
        ownerTokenA,
      );
      const mcpTasksB = await callMcpTool<{ tasks: { title?: string }[] }>(
        appB,
        "task_list",
        {},
        ownerTokenB,
      );
      expect(mcpTasksA.tasks.map((t) => t.title)).toEqual(["Alpha Launch Task"]);
      expect(mcpTasksB.tasks.map((t) => t.title)).toEqual(["Beta Launch Task"]);

      const mcpOrientA = await callMcpTool<Record<string, unknown>>(
        appA,
        "orient",
        {},
        ownerTokenA,
      );
      const mcpOrientB = await callMcpTool<Record<string, unknown>>(
        appB,
        "orient",
        {},
        ownerTokenB,
      );
      expect(JSON.stringify(mcpOrientA)).toContain("Alpha");
      expect(JSON.stringify(mcpOrientA)).not.toContain("Beta");
      expect(JSON.stringify(mcpOrientB)).toContain("Beta");
      expect(JSON.stringify(mcpOrientB)).not.toContain("Alpha");
    });
  },
);
