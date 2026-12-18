import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "../acl/index.js";
import { createFakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import { DESK_ID_PATTERN, ensureDeskId, readDeskId } from "./desk-id.js";
import { getBundledPostgresMigrations, migrate } from "./migrate.js";
import { openPostgresStorage } from "./postgres.js";
import type { Storage } from "./types.js";

const connectionString = process.env.LOREDESK_TEST_POSTGRES_URL?.trim();

const RLS_TEST_ROLE = "loredesk_rls_test";
const RLS_TEST_PASSWORD = "loredesk_rls_test_pw";

const EXPECTED_TENANT_TABLES = [
  "acl",
  "actor_roles",
  "actors",
  "blobs",
  "change_meta",
  "changes",
  "concept_fts",
  "concept_revisions",
  "concept_search",
  "concept_stats",
  "concepts",
  "desk_settings",
  "events",
  "link_meta",
  "links",
  "oauth_clients",
  "oauth_codes",
  "oauth_tokens",
  "projects",
  "scratch",
  "scratch_promotions",
  "sections",
  "sleeps",
  "tags",
  "task_deps",
  "tasks",
  "webhook_deliveries",
  "webhooks",
] as const;

const EXPECTED_CONTROL_PLANE_TABLES = [
  "cloud_accounts",
  "cloud_billing_events",
  "cloud_desks",
  "cloud_subscriptions",
] as const;

const EXPECTED_ALL_TABLES = [...EXPECTED_TENANT_TABLES, ...EXPECTED_CONTROL_PLANE_TABLES].sort();

function buildNonSuperuserUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.username = RLS_TEST_ROLE;
  url.password = RLS_TEST_PASSWORD;
  return url.toString();
}

function assertNoTenantIdLeak(value: unknown, label = "DTO"): void {
  const serialized = JSON.stringify(value);
  expect(serialized, `Unexpected 'tenant_id' leaked in ${label}`).not.toContain("tenant_id");
}

function createDeterministicRandom(seed: number): (bytes: number) => Uint8Array {
  let counter = seed;
  return (bytes: number): Uint8Array => {
    const out = new Uint8Array(bytes);
    out.fill(counter++ & 0xff);
    return out;
  };
}

describe("PostgresStorage tenantId validation", () => {
  it("rejects empty or NUL-containing tenantId values", () => {
    expect(() => openPostgresStorage({ tenantId: "" })).toThrow(RangeError);
    expect(() => openPostgresStorage({ tenantId: "bad\0tenant" })).toThrow(RangeError);
  });
});

describe.skipIf(!connectionString)("PostgreSQL 17 multi-tenant RLS isolation", () => {
  const runId = randomBytes(6).toString("hex");
  let schemaSeq = 0;
  const createdSchemas: string[] = [];
  const openedDesks: Desk[] = [];
  const openedStorages: Storage[] = [];
  let adminStorage: Storage | undefined;
  let roleEnsured = false;

  function requireConnectionString(): string {
    if (!connectionString) {
      throw new Error("LOREDESK_TEST_POSTGRES_URL must be set");
    }
    return connectionString;
  }

  function getAdminStorage(): Storage {
    if (adminStorage === undefined) {
      adminStorage = openPostgresStorage({
        connectionString: requireConnectionString(),
        tenantId: null,
        max: 2,
      });
    }
    return adminStorage;
  }

  async function ensureRlsTestRole(): Promise<void> {
    if (roleEnsured) return;
    const admin = getAdminStorage();
    await admin.transaction(async (tx) => {
      await tx.get("SELECT pg_advisory_xact_lock(hashtext('loredesk_rls_test_role'))");
      await tx.exec(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RLS_TEST_ROLE}') THEN
            CREATE ROLE ${RLS_TEST_ROLE}
              LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
              PASSWORD '${RLS_TEST_PASSWORD}';
          ELSE
            ALTER ROLE ${RLS_TEST_ROLE}
              WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
              PASSWORD '${RLS_TEST_PASSWORD}';
          END IF;
        END $$;
      `);
    });
    roleEnsured = true;
  }

  async function createIsolatedRlsSchema(): Promise<string> {
    const admin = getAdminStorage();
    const schema = `ld_rls_${runId}_${++schemaSeq}`;
    await admin.exec(`CREATE SCHEMA "${schema}"`);
    createdSchemas.push(schema);

    const schemaAdmin = openPostgresStorage({
      connectionString: requireConnectionString(),
      schema,
      tenantId: null,
      max: 2,
    });
    try {
      const clock = createFakeClock("2026-12-18T00:00:00.000Z");
      const pgMigrations = getBundledPostgresMigrations();
      expect(pgMigrations).toHaveLength(20);
      const applied = await migrate(schemaAdmin, pgMigrations, () => clock.now());
      expect(applied).toHaveLength(20);
    } finally {
      await schemaAdmin.close();
    }

    await ensureRlsTestRole();
    await admin.exec(`
      GRANT USAGE ON SCHEMA "${schema}", public TO ${RLS_TEST_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${RLS_TEST_ROLE};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${RLS_TEST_ROLE};
    `);

    return schema;
  }

  function openTenantStorage(schema: string, tenantId: string | null, max = 4): Storage {
    const storage = openPostgresStorage({
      connectionString: buildNonSuperuserUrl(requireConnectionString()),
      schema,
      tenantId,
      max,
    });
    openedStorages.push(storage);
    return storage;
  }

  function openTenantDesk(
    schema: string,
    tenantId: string,
    options: {
      clock?: ReturnType<typeof createFakeClock>;
      deterministicSeed?: number;
      max?: number;
    } = {},
  ): { desk: Desk; storage: Storage; clock: ReturnType<typeof createFakeClock> } {
    const storage = openPostgresStorage({
      connectionString: buildNonSuperuserUrl(requireConnectionString()),
      schema,
      tenantId,
      max: options.max ?? 4,
    });
    const clock = options.clock ?? createFakeClock("2026-12-18T12:00:00.000Z");
    const random =
      options.deterministicSeed !== undefined
        ? createDeterministicRandom(options.deterministicSeed)
        : undefined;
    const desk = createDesk({
      storage,
      clock,
      ...(random !== undefined ? { random } : {}),
      webhooks: {
        allowPrivate: true,
        lookup: async () => [{ address: "127.0.0.1", family: 4 as const }],
      },
    });
    openedDesks.push(desk);
    return { desk, storage, clock };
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
      const admin = adminStorage;
      for (const schema of createdSchemas.splice(0)) {
        await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      }
      adminStorage = undefined;
      await admin.close().catch(() => {});
    }
  });

  it("Test 1: connects as a non-superuser role without BYPASSRLS", async () => {
    const schema = await createIsolatedRlsSchema();
    const tenantStorage = openTenantStorage(schema, "tenant-role-check");

    const roleInfo = await tenantStorage.get<{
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
  });

  it("Test 2: schema completeness audit confirms all 28 tenant tables and 4 control-plane tables have FORCE RLS and isolation policies", async () => {
    const schema = await createIsolatedRlsSchema();
    const tenantStorage = openTenantStorage(schema, "tenant-audit");

    const tables = await tenantStorage.all<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = current_schema()
         AND table_type = 'BASE TABLE'
         AND table_name <> 'schema_migrations'
       ORDER BY table_name ASC`,
    );
    expect(tables).toHaveLength(32);
    expect(tables.map((r) => r.table_name)).toEqual(EXPECTED_ALL_TABLES);

    const columns = await tenantStorage.all<{
      table_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT table_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name <> 'schema_migrations'
         AND column_name = 'tenant_id'
       ORDER BY table_name ASC`,
    );
    const controlPlaneSet = new Set<string>(EXPECTED_CONTROL_PLANE_TABLES);
    const tenantColumns = columns.filter((col) => !controlPlaneSet.has(col.table_name));
    expect(tenantColumns).toHaveLength(28);
    expect(tenantColumns.map((r) => r.table_name)).toEqual([...EXPECTED_TENANT_TABLES]);
    for (const col of tenantColumns) {
      expect(col.data_type, `${col.table_name}.tenant_id must be text`).toBe("text");
      expect(col.is_nullable, `${col.table_name}.tenant_id must be NOT NULL`).toBe("NO");
    }

    const rlsFlags = await tenantStorage.all<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema()
         AND c.relkind = 'r'
         AND c.relname <> 'schema_migrations'
       ORDER BY c.relname ASC`,
    );
    expect(rlsFlags).toHaveLength(32);
    expect(rlsFlags.map((r) => r.relname)).toEqual(EXPECTED_ALL_TABLES);
    for (const row of rlsFlags) {
      expect(row.relrowsecurity, `${row.relname} must enable RLS`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} must force RLS`).toBe(true);
    }

    const policies = await tenantStorage.all<{
      tablename: string;
      policyname: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, policyname, cmd, qual, with_check
       FROM pg_policies
       WHERE schemaname = current_schema()
       ORDER BY tablename ASC, policyname ASC`,
    );
    expect(policies).toHaveLength(32);
    const tenantPolicies = policies.filter((p) => !controlPlaneSet.has(p.tablename));
    const controlPlanePolicies = policies.filter((p) => controlPlaneSet.has(p.tablename));

    expect(tenantPolicies).toHaveLength(28);
    expect(tenantPolicies.map((r) => r.tablename)).toEqual([...EXPECTED_TENANT_TABLES]);
    for (const policy of tenantPolicies) {
      expect(policy.policyname).toBe("tenant_isolation");
      expect(policy.cmd).toBe("ALL");
      expect(policy.qual).toContain("app.tenant_id");
      expect(policy.with_check).toContain("app.tenant_id");
    }

    expect(controlPlanePolicies).toHaveLength(4);
    expect(controlPlanePolicies.map((r) => r.tablename)).toEqual([
      ...EXPECTED_CONTROL_PLANE_TABLES,
    ]);
    for (const policy of controlPlanePolicies) {
      expect(policy.policyname).toBe("cloud_control_plane_isolation");
      expect(policy.cmd).toBe("ALL");
      expect(policy.qual).toContain("app.control_plane");
      expect(policy.qual).toContain("app.tenant_id");
      expect(policy.with_check).toContain("app.control_plane");
      expect(policy.with_check).toContain("app.tenant_id");
    }
  });

  it("Test 3: fails closed when app.tenant_id is unset (tenantId: null) or empty string ('')", async () => {
    const schema = await createIsolatedRlsSchema();
    const tenantA = openTenantStorage(schema, "tenant-a");
    const unsetStorage = openTenantStorage(schema, null);

    await tenantA.run(
      "INSERT INTO actors (id, kind, name, created_at) VALUES (?, 'human', 'Alice', ?)",
      ["human:alice", "2026-12-18T12:00:00.000Z"],
    );
    await tenantA.run("INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)", [
      "secret_flag",
      "tenant-a-value",
      "2026-12-18T12:00:00.000Z",
    ]);

    // Case A: PostgresStorage with tenantId: null (unset app.tenant_id)
    expect(await unsetStorage.all("SELECT id FROM actors")).toEqual([]);
    expect(await unsetStorage.all("SELECT key, value FROM desk_settings")).toEqual([]);

    await expect(
      unsetStorage.run(
        "INSERT INTO actors (id, kind, name, created_at) VALUES (?, 'human', 'Ghost', ?)",
        ["human:ghost", "2026-12-18T12:00:00.000Z"],
      ),
    ).rejects.toThrow();

    const unsetUpdate = await unsetStorage.run(
      "UPDATE desk_settings SET value = 'tampered' WHERE key = ?",
      ["secret_flag"],
    );
    expect(unsetUpdate.changes).toBe(0);

    const unsetDelete = await unsetStorage.run("DELETE FROM desk_settings WHERE key = ?", [
      "secret_flag",
    ]);
    expect(unsetDelete.changes).toBe(0);

    // Case B: Raw pg Client explicitly setting set_config('app.tenant_id', '', true)
    const rawClient = new Client({
      connectionString: buildNonSuperuserUrl(requireConnectionString()),
      options: `-c search_path="${schema}"`,
    });
    await rawClient.connect();
    try {
      await rawClient.query("BEGIN");
      await rawClient.query("SELECT set_config('app.tenant_id', '', true)");

      const selActors = await rawClient.query("SELECT id FROM actors");
      expect(selActors.rows).toEqual([]);
      const selSettings = await rawClient.query("SELECT key, value FROM desk_settings");
      expect(selSettings.rows).toEqual([]);

      await rawClient.query("SAVEPOINT sp_empty_insert");
      await expect(
        rawClient.query(
          "INSERT INTO actors (id, kind, name, created_at) VALUES ($1, 'human', 'Empty', $2)",
          ["human:empty", "2026-12-18T12:00:00.000Z"],
        ),
      ).rejects.toThrow();
      await rawClient.query("ROLLBACK TO SAVEPOINT sp_empty_insert");
      await rawClient.query("RELEASE SAVEPOINT sp_empty_insert");

      const emptyUpdate = await rawClient.query(
        "UPDATE desk_settings SET value = 'tampered' WHERE key = $1",
        ["secret_flag"],
      );
      expect(emptyUpdate.rowCount).toBe(0);

      const emptyDelete = await rawClient.query("DELETE FROM desk_settings WHERE key = $1", [
        "secret_flag",
      ]);
      expect(emptyDelete.rowCount).toBe(0);

      await rawClient.query("ROLLBACK");
    } finally {
      await rawClient.end();
    }

    // Tenant A's data remains completely untouched.
    const surviving = await tenantA.get<{ value: string }>(
      "SELECT value FROM desk_settings WHERE key = ?",
      ["secret_flag"],
    );
    expect(surviving).toEqual({ value: "tenant-a-value" });
  });

  it("Test 4: identical IDs across Tenant A and Tenant B coexist without collision and leak zero tenant_id properties", async () => {
    const schema = await createIsolatedRlsSchema();
    const {
      desk: deskA,
      storage: storageA,
      clock: clockA,
    } = openTenantDesk(schema, "tenant-a", {
      clock: createFakeClock("2026-12-18T12:00:00.000Z"),
      deterministicSeed: 77,
    });
    const {
      desk: deskB,
      storage: storageB,
      clock: clockB,
    } = openTenantDesk(schema, "tenant-b", {
      clock: createFakeClock("2026-12-18T12:00:00.000Z"),
      deterministicSeed: 77,
    });

    // ensureDeskId (same desk_settings key 'desk_id', independent per tenant)
    const deskIdA = await ensureDeskId(storageA, clockA);
    const deskIdB = await ensureDeskId(storageB, clockB);
    expect(deskIdA).toMatch(DESK_ID_PATTERN);
    expect(deskIdB).toMatch(DESK_ID_PATTERN);
    expect(deskIdA).not.toBe(deskIdB);
    expect(await readDeskId(storageA)).toBe(deskIdA);
    expect(await readDeskId(storageB)).toBe(deskIdB);

    // Actors: identical 'agent:shared' (and 'human:owner' for human-only operations)
    const ownerA = await deskA.actors.addActor("human:owner", { name: "Owner A", withToken: true });
    const ownerB = await deskB.actors.addActor("human:owner", { name: "Owner B", withToken: true });
    const sharedActorA = await deskA.actors.addActor("agent:shared", {
      name: "Shared Agent A",
      withToken: true,
    });
    const sharedActorB = await deskB.actors.addActor("agent:shared", {
      name: "Shared Agent B",
      withToken: true,
    });
    assertNoTenantIdLeak(ownerA, "ownerA");
    assertNoTenantIdLeak(ownerB, "ownerB");
    assertNoTenantIdLeak(sharedActorA, "sharedActorA");
    assertNoTenantIdLeak(sharedActorB, "sharedActorB");

    const actorsListA = await deskA.actors.listActors();
    const actorsListB = await deskB.actors.listActors();
    assertNoTenantIdLeak(actorsListA, "actorsListA");
    assertNoTenantIdLeak(actorsListB, "actorsListB");
    expect(actorsListA.find((a) => a.id === "agent:shared")?.name).toBe("Shared Agent A");
    expect(actorsListB.find((a) => a.id === "agent:shared")?.name).toBe("Shared Agent B");
    expect(await deskA.actors.resolveToken(sharedActorA.token ?? "")).toBe("agent:shared");
    expect(await deskA.actors.resolveToken(sharedActorB.token ?? "")).toBeUndefined();
    expect(await deskB.actors.resolveToken(sharedActorB.token ?? "")).toBe("agent:shared");
    expect(await deskB.actors.resolveToken(sharedActorA.token ?? "")).toBeUndefined();

    // Concept 'kb/shared-doc'
    const writeA = await deskA.changes.write("agent:shared", {
      id: "kb/shared-doc",
      type: "Note",
      title: "Alpha Shared Doc",
      body: "Body belonging to Tenant A.",
    });
    const writeB = await deskB.changes.write("agent:shared", {
      id: "kb/shared-doc",
      type: "Note",
      title: "Beta Shared Doc",
      body: "Body belonging to Tenant B.",
    });
    assertNoTenantIdLeak(writeA, "writeA");
    assertNoTenantIdLeak(writeB, "writeB");

    const readA = await deskA.changes.read({ ids: ["kb/shared-doc"] });
    const readB = await deskB.changes.read({ ids: ["kb/shared-doc"] });
    assertNoTenantIdLeak(readA, "readA");
    assertNoTenantIdLeak(readB, "readB");
    expect(readA.concepts).toHaveLength(1);
    expect(readA.concepts[0]?.title).toBe("Alpha Shared Doc");
    expect(readA.concepts[0]?.body).toBe("Body belonging to Tenant A.");
    expect(readB.concepts).toHaveLength(1);
    expect(readB.concepts[0]?.title).toBe("Beta Shared Doc");
    expect(readB.concepts[0]?.body).toBe("Body belonging to Tenant B.");

    // Project 'projects/shared-proj'
    const projA = await deskA.projects.projectCreate("human:owner", {
      slug: "shared-proj",
      title: "Alpha Shared Project",
      goal: "Goal for Tenant A",
      owner: "human:owner",
    });
    const projB = await deskB.projects.projectCreate("human:owner", {
      slug: "shared-proj",
      title: "Beta Shared Project",
      goal: "Goal for Tenant B",
      owner: "human:owner",
    });
    assertNoTenantIdLeak(projA, "projA");
    assertNoTenantIdLeak(projB, "projB");
    expect(projA.id).toBe("projects/shared-proj");
    expect(projB.id).toBe("projects/shared-proj");

    const listProjA = await deskA.projects.listProjects();
    const listProjB = await deskB.projects.listProjects();
    assertNoTenantIdLeak(listProjA, "listProjA");
    assertNoTenantIdLeak(listProjB, "listProjB");
    expect(listProjA.map((p) => p.title)).toEqual(["Alpha Shared Project"]);
    expect(listProjB.map((p) => p.title)).toEqual(["Beta Shared Project"]);

    // Task under 'projects/shared-proj' (identical generated ID with same deterministic seed)
    const taskA = await deskA.tasks.taskCreate("human:owner", {
      title: "Alpha Shared Task",
      body: "Task details A",
      project: "projects/shared-proj",
      assignee: "agent:shared",
    });
    const taskB = await deskB.tasks.taskCreate("human:owner", {
      title: "Beta Shared Task",
      body: "Task details B",
      project: "projects/shared-proj",
      assignee: "agent:shared",
    });
    assertNoTenantIdLeak(taskA, "taskA");
    assertNoTenantIdLeak(taskB, "taskB");
    expect(taskA.id).toBe(taskB.id);

    const listTasksA = await deskA.tasks.listTasks({});
    const listTasksB = await deskB.tasks.listTasks({});
    assertNoTenantIdLeak(listTasksA, "listTasksA");
    assertNoTenantIdLeak(listTasksB, "listTasksB");
    expect(listTasksA.map((t) => t.title)).toEqual(["Alpha Shared Task"]);
    expect(listTasksB.map((t) => t.title)).toEqual(["Beta Shared Task"]);

    // Scratch key 'shared-key'
    const scratchSetA = await deskA.scratch.scratch("agent:shared", {
      op: "set",
      key: "shared-key",
      value: { owner: "alpha" },
    });
    const scratchSetB = await deskB.scratch.scratch("agent:shared", {
      op: "set",
      key: "shared-key",
      value: { owner: "beta" },
    });
    assertNoTenantIdLeak(scratchSetA, "scratchSetA");
    assertNoTenantIdLeak(scratchSetB, "scratchSetB");

    const scratchGetA = await deskA.scratch.scratch("agent:shared", {
      op: "get",
      key: "shared-key",
    });
    const scratchGetB = await deskB.scratch.scratch("agent:shared", {
      op: "get",
      key: "shared-key",
    });
    assertNoTenantIdLeak(scratchGetA, "scratchGetA");
    assertNoTenantIdLeak(scratchGetB, "scratchGetB");
    expect(scratchGetA.value).toEqual({ owner: "alpha" });
    expect(scratchGetB.value).toEqual({ owner: "beta" });

    // Tag 'v1'
    const tagA = await deskA.changes.tag("human:owner", "v1");
    const tagB = await deskB.changes.tag("human:owner", "v1");
    assertNoTenantIdLeak(tagA, "tagA");
    assertNoTenantIdLeak(tagB, "tagB");
    expect(tagA.name).toBe("v1");
    expect(tagB.name).toBe("v1");

    const asOfTagA = await deskA.changes.read({ ids: ["kb/shared-doc"], as_of: "v1" });
    const asOfTagB = await deskB.changes.read({ ids: ["kb/shared-doc"], as_of: "v1" });
    assertNoTenantIdLeak(asOfTagA, "asOfTagA");
    assertNoTenantIdLeak(asOfTagB, "asOfTagB");
    expect(asOfTagA.concepts[0]?.title).toBe("Alpha Shared Doc");
    expect(asOfTagB.concepts[0]?.title).toBe("Beta Shared Doc");

    // ACL rule on 'kb/'
    const aclSetA = await deskA.acl.set("agent:shared", "kb/", "read");
    const aclSetB = await deskB.acl.set("agent:shared", "kb/", "write");
    assertNoTenantIdLeak(aclSetA, "aclSetA");
    assertNoTenantIdLeak(aclSetB, "aclSetB");

    const aclListA = await deskA.acl.list();
    const aclListB = await deskB.acl.list();
    assertNoTenantIdLeak(aclListA, "aclListA");
    assertNoTenantIdLeak(aclListB, "aclListB");
    expect(aclListA).toEqual([{ actor: "agent:shared", prefix: "kb/", access: "read" }]);
    expect(aclListB).toEqual([{ actor: "agent:shared", prefix: "kb/", access: "write" }]);

    // Webhook via WebhookService (identical deterministic webhook IDs)
    const whA = await deskA.webhooks.register("human:owner", {
      url: "http://127.0.0.1:19001/alpha",
      kinds: ["*"],
    });
    const whB = await deskB.webhooks.register("human:owner", {
      url: "http://127.0.0.1:19002/beta",
      kinds: ["*"],
    });
    assertNoTenantIdLeak(whA, "whA");
    assertNoTenantIdLeak(whB, "whB");
    expect(whA.id).toBe(whB.id);

    const whListA = await deskA.webhooks.list("human:owner");
    const whListB = await deskB.webhooks.list("human:owner");
    assertNoTenantIdLeak(whListA, "whListA");
    assertNoTenantIdLeak(whListB, "whListB");
    expect(whListA.map((w) => w.url)).toEqual(["http://127.0.0.1:19001/alpha"]);
    expect(whListB.map((w) => w.url)).toEqual(["http://127.0.0.1:19002/beta"]);
  });

  it("Test 5: enforces full cross-tenant isolation across all core services", async () => {
    const schema = await createIsolatedRlsSchema();
    const clockA = createFakeClock("2026-12-18T12:00:00.000Z");
    const clockB = createFakeClock("2026-12-18T12:00:00.000Z");
    const { desk: deskA } = openTenantDesk(schema, "tenant-alpha", {
      clock: clockA,
      deterministicSeed: 31,
    });
    const { desk: deskB } = openTenantDesk(schema, "tenant-beta", {
      clock: clockB,
      deterministicSeed: 31,
    });

    await deskA.actors.addActor("human:owner", { name: "Alpha Owner" });
    await deskA.actors.addActor("agent:worker", { name: "Alpha Worker" });
    await deskA.actors.grantRole("agent:sleeper", "sleeper");

    await deskB.actors.addActor("human:owner", { name: "Beta Owner" });
    await deskB.actors.addActor("agent:worker", { name: "Beta Worker" });
    await deskB.actors.grantRole("agent:sleeper", "sleeper");

    // 1. ChangeService: write, read, listConcepts, history, diff, revert, delete
    await deskA.changes.write("human:owner", {
      id: "kb/versioned",
      type: "Guide",
      title: "Alpha Doc V1",
      body: "Alpha version one body.",
    });
    await deskA.changes.write("human:owner", {
      id: "kb/versioned",
      type: "Guide",
      title: "Alpha Doc V2",
      body: "Alpha version two body.",
      expected_version: 1,
    });
    await deskA.changes.write("human:owner", {
      id: "kb/alpha-only",
      type: "Note",
      title: "Alpha Unique Concept",
      body: "Unique alpha content.",
    });

    await deskB.changes.write("human:owner", {
      id: "kb/versioned",
      type: "Guide",
      title: "Beta Doc V1",
      body: "Beta version one body.",
    });
    await deskB.changes.write("human:owner", {
      id: "kb/versioned",
      type: "Guide",
      title: "Beta Doc V2",
      body: "Beta version two body.",
      expected_version: 1,
    });
    await deskB.changes.write("human:owner", {
      id: "kb/beta-only",
      type: "Note",
      title: "Beta Unique Concept",
      body: "Unique beta content.",
    });

    // Cross-tenant read misses other tenant's unique concept
    const crossReadA = await deskA.changes.read({ ids: ["kb/versioned", "kb/beta-only"] });
    const crossReadB = await deskB.changes.read({ ids: ["kb/versioned", "kb/alpha-only"] });
    assertNoTenantIdLeak(crossReadA, "crossReadA");
    assertNoTenantIdLeak(crossReadB, "crossReadB");
    expect(crossReadA.concepts.map((c) => c.id)).toEqual(["kb/versioned"]);
    expect(crossReadA.concepts[0]?.title).toBe("Alpha Doc V2");
    expect(crossReadA.missing).toEqual(["kb/beta-only"]);
    expect(crossReadB.concepts.map((c) => c.id)).toEqual(["kb/versioned"]);
    expect(crossReadB.concepts[0]?.title).toBe("Beta Doc V2");
    expect(crossReadB.missing).toEqual(["kb/alpha-only"]);

    // listConcepts isolation
    const listA = await deskA.changes.listConcepts({});
    const listB = await deskB.changes.listConcepts({});
    assertNoTenantIdLeak(listA, "listA");
    assertNoTenantIdLeak(listB, "listB");
    expect(listA.map((c) => c.id)).toContain("kb/alpha-only");
    expect(listA.map((c) => c.id)).not.toContain("kb/beta-only");
    expect(listB.map((c) => c.id)).toContain("kb/beta-only");
    expect(listB.map((c) => c.id)).not.toContain("kb/alpha-only");

    // history isolation
    const histA = await deskA.changes.history("kb/versioned");
    const histB = await deskB.changes.history("kb/versioned");
    assertNoTenantIdLeak(histA, "histA");
    assertNoTenantIdLeak(histB, "histB");
    expect(histA.map((h) => h.title)).toEqual(["Alpha Doc V2", "Alpha Doc V1"]);
    expect(histB.map((h) => h.title)).toEqual(["Beta Doc V2", "Beta Doc V1"]);
    await expect(deskA.changes.history("kb/beta-only")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // diff isolation
    const diffA = await deskA.changes.diff("kb/versioned", 1, 2);
    const diffB = await deskB.changes.diff("kb/versioned", 1, 2);
    assertNoTenantIdLeak(diffA, "diffA");
    assertNoTenantIdLeak(diffB, "diffB");
    expect(diffA.patch).toContain("Alpha version two");
    expect(diffA.patch).not.toContain("Beta");
    expect(diffB.patch).toContain("Beta version two");
    expect(diffB.patch).not.toContain("Alpha");
    await expect(deskA.changes.diff("kb/beta-only", 1, 2)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // revert isolation: reverting A's kb/versioned@1 leaves B's kb/versioned at V2
    const revertA = await deskA.changes.revert("human:owner", "kb/versioned@1");
    assertNoTenantIdLeak(revertA, "revertA");
    expect((await deskA.changes.read({ ids: ["kb/versioned"] })).concepts[0]?.title).toBe(
      "Alpha Doc V1",
    );
    expect((await deskB.changes.read({ ids: ["kb/versioned"] })).concepts[0]?.title).toBe(
      "Beta Doc V2",
    );

    // delete isolation: deleting A's kb/versioned leaves B's kb/versioned intact
    const deleteA = await deskA.changes.delete("human:owner", { id: "kb/versioned" });
    assertNoTenantIdLeak(deleteA, "deleteA");
    expect((await deskA.changes.read({ ids: ["kb/versioned"] })).missing).toEqual(["kb/versioned"]);
    expect((await deskB.changes.read({ ids: ["kb/versioned"] })).concepts[0]?.title).toBe(
      "Beta Doc V2",
    );

    // 2. GraphService (links / neighbors / backlinks) + SearchService (exact tsvector + pg_trgm fuzzy)
    await deskA.changes.write("human:owner", {
      id: "kb/hub",
      type: "Guide",
      title: "Alpha Quantum Telemetry Hub",
      description: "Alpha telemetry operations reference",
      body: "Links to [Alpha Leaf](alpha-leaf.md) and [Secret Vault](../secret/vault.md) with keyword alphazephyr.",
    });
    await deskA.changes.write("human:owner", {
      id: "kb/alpha-leaf",
      type: "Guide",
      title: "Alpha Quantum Telemetry Handbook",
      description: "Alpha telemetry operations reference guide",
      body: "Alpha telemetry operations reference handbook with keyword alphazephyr and [Hub](hub.md).",
    });
    await deskA.changes.write("human:owner", {
      id: "kb/alpha-source",
      type: "Note",
      title: "Alpha Source",
      body: "Backlinks into [Hub](hub.md).",
    });
    await deskA.changes.write("human:owner", {
      id: "secret/vault",
      type: "Note",
      title: "Alpha Secret Vault",
      body: "Top secret alpha credentials.",
    });

    await deskB.changes.write("human:owner", {
      id: "kb/hub",
      type: "Guide",
      title: "Beta Nebula Cryptography Hub",
      description: "Beta cryptography operations reference",
      body: "Links to [Beta Leaf](beta-leaf.md) and [Secret Vault](../secret/vault.md) with keyword betavortex.",
    });
    await deskB.changes.write("human:owner", {
      id: "kb/beta-leaf",
      type: "Guide",
      title: "Beta Nebula Cryptography Handbook",
      description: "Beta cryptography operations reference guide",
      body: "Beta cryptography operations reference handbook with keyword betavortex and [Hub](hub.md).",
    });
    await deskB.changes.write("human:owner", {
      id: "kb/beta-source",
      type: "Note",
      title: "Beta Source",
      body: "Backlinks into [Hub](hub.md).",
    });
    await deskB.changes.write("human:owner", {
      id: "secret/vault",
      type: "Note",
      title: "Beta Secret Vault",
      body: "Top secret beta credentials.",
    });
    // Decoy doc in Tenant B with overlapping telemetry text (without the word "Alpha"),
    // proving cross-tenant near-duplicate candidates never leak into Tenant A's dream packet.
    await deskB.changes.write("human:owner", {
      id: "kb/beta-decoy-telemetry",
      type: "Guide",
      title: "Quantum Telemetry Hub Reference",
      description: "Telemetry operations reference guide",
      body: "Quantum telemetry operations reference decoy inside Tenant B.",
    });

    // SearchService: exact tsvector word search
    const exactA = await deskA.search.search({ query: "alphazephyr" });
    const exactACross = await deskA.search.search({ query: "betavortex" });
    const exactB = await deskB.search.search({ query: "betavortex" });
    const exactBCross = await deskB.search.search({ query: "alphazephyr" });
    assertNoTenantIdLeak(exactA, "exactA");
    assertNoTenantIdLeak(exactB, "exactB");
    expect(exactA.hits.map((h) => h.id)).toContain("kb/hub");
    expect(exactACross.hits).toEqual([]);
    expect(exactB.hits.map((h) => h.id)).toContain("kb/hub");
    expect(exactBCross.hits).toEqual([]);

    // SearchService: pg_trgm fuzzy/typo search (misspelled so simple tsvector cannot match)
    const fuzzyA = await deskA.search.search({ query: "alphazephir" });
    const fuzzyACross = await deskA.search.search({ query: "betavortax" });
    const fuzzyB = await deskB.search.search({ query: "betavortax" });
    const fuzzyBCross = await deskB.search.search({ query: "alphazephir" });
    assertNoTenantIdLeak(fuzzyA, "fuzzyA");
    assertNoTenantIdLeak(fuzzyB, "fuzzyB");
    expect(fuzzyA.hits.map((h) => h.id)).toContain("kb/hub");
    expect(fuzzyACross.hits).toEqual([]);
    expect(fuzzyB.hits.map((h) => h.id)).toContain("kb/hub");
    expect(fuzzyBCross.hits).toEqual([]);

    // GraphService: full graph, local neighbors, and read links/backlinks
    const graphA = await deskA.graph.getGraph();
    const graphB = await deskB.graph.getGraph();
    assertNoTenantIdLeak(graphA, "graphA");
    assertNoTenantIdLeak(graphB, "graphB");
    expect(graphA.nodes.map((n) => n.id)).toContain("kb/alpha-leaf");
    expect(graphA.nodes.map((n) => n.id)).not.toContain("kb/beta-leaf");
    expect(graphB.nodes.map((n) => n.id)).toContain("kb/beta-leaf");
    expect(graphB.nodes.map((n) => n.id)).not.toContain("kb/alpha-leaf");

    const neighborsA = await deskA.graph.getGraph({ center: "kb/hub", depth: 1 });
    const neighborsB = await deskB.graph.getGraph({ center: "kb/hub", depth: 1 });
    assertNoTenantIdLeak(neighborsA, "neighborsA");
    assertNoTenantIdLeak(neighborsB, "neighborsB");
    const neighborIdsA = neighborsA.nodes.map((n) => n.id);
    const neighborIdsB = neighborsB.nodes.map((n) => n.id);
    expect(neighborIdsA).toContain("kb/alpha-leaf");
    expect(neighborIdsA).toContain("kb/alpha-source");
    expect(neighborIdsA).not.toContain("kb/beta-leaf");
    expect(neighborIdsA).not.toContain("kb/beta-source");
    expect(neighborIdsB).toContain("kb/beta-leaf");
    expect(neighborIdsB).toContain("kb/beta-source");
    expect(neighborIdsB).not.toContain("kb/alpha-leaf");
    expect(neighborIdsB).not.toContain("kb/alpha-source");

    const hubWithBacklinksA = await deskA.changes.read({ ids: ["kb/hub"], with_backlinks: true });
    const hubWithBacklinksB = await deskB.changes.read({ ids: ["kb/hub"], with_backlinks: true });
    assertNoTenantIdLeak(hubWithBacklinksA, "hubWithBacklinksA");
    assertNoTenantIdLeak(hubWithBacklinksB, "hubWithBacklinksB");
    expect(hubWithBacklinksA.concepts[0]?.links).toContain("kb/alpha-leaf");
    expect(hubWithBacklinksA.concepts[0]?.links).not.toContain("kb/beta-leaf");
    expect(hubWithBacklinksA.concepts[0]?.backlinks).toContain("kb/alpha-source");
    expect(hubWithBacklinksA.concepts[0]?.backlinks).not.toContain("kb/beta-source");
    expect(hubWithBacklinksB.concepts[0]?.links).toContain("kb/beta-leaf");
    expect(hubWithBacklinksB.concepts[0]?.links).not.toContain("kb/alpha-leaf");
    expect(hubWithBacklinksB.concepts[0]?.backlinks).toContain("kb/beta-source");
    expect(hubWithBacklinksB.concepts[0]?.backlinks).not.toContain("kb/alpha-source");

    // 3. ProjectService & TaskService isolation
    await deskA.projects.projectCreate("human:owner", {
      slug: "ops",
      title: "Alpha Ops",
      goal: "Run alpha ops",
      owner: "human:owner",
    });
    await deskB.projects.projectCreate("human:owner", {
      slug: "ops",
      title: "Beta Ops",
      goal: "Run beta ops",
      owner: "human:owner",
    });
    const taskA = await deskA.tasks.taskCreate("human:owner", {
      title: "Alpha Ops Task",
      body: "Alpha task body",
      project: "projects/ops",
      assignee: "agent:worker",
    });
    const taskB = await deskB.tasks.taskCreate("human:owner", {
      title: "Beta Ops Task",
      body: "Beta task body",
      project: "projects/ops",
      assignee: "agent:worker",
    });
    expect(taskA.id).toBe(taskB.id);

    const claimedA = await deskA.tasks.taskClaim("agent:worker", { id: taskA.id });
    assertNoTenantIdLeak(claimedA, "claimedA");
    expect(claimedA.task.title).toBe("Alpha Ops Task");
    await deskA.tasks.taskUpdate("agent:worker", {
      id: taskA.id,
      state: "done",
      result: "alpha completed",
    });

    // Tenant B's task with the exact same ID is still open and claimable
    const claimedB = await deskB.tasks.taskClaim("agent:worker", { id: taskB.id });
    assertNoTenantIdLeak(claimedB, "claimedB");
    expect(claimedB.task.title).toBe("Beta Ops Task");
    expect(claimedB.task.task.state).toBe("claimed");

    const projListA = await deskA.projects.listProjects();
    const projListB = await deskB.projects.listProjects();
    assertNoTenantIdLeak(projListA, "projListA");
    assertNoTenantIdLeak(projListB, "projListB");
    expect(projListA.map((p) => p.title)).toEqual(["Alpha Ops"]);
    expect(projListB.map((p) => p.title)).toEqual(["Beta Ops"]);

    // 4. ScratchService isolation (set / get / list / delete)
    await deskA.scratch.scratch("agent:worker", {
      op: "set",
      key: "memo",
      value: { secret: "alpha-memo" },
    });
    await deskB.scratch.scratch("agent:worker", {
      op: "set",
      key: "memo",
      value: { secret: "beta-memo" },
    });
    await deskB.scratch.scratch("agent:worker", {
      op: "set",
      key: "beta-only-key",
      value: { secret: "beta-only" },
    });

    const scratchListA = await deskA.scratch.scratch("agent:worker", { op: "list" });
    const scratchListB = await deskB.scratch.scratch("agent:worker", { op: "list" });
    assertNoTenantIdLeak(scratchListA, "scratchListA");
    assertNoTenantIdLeak(scratchListB, "scratchListB");
    expect(scratchListA.keys?.map((k) => k.key)).toEqual(["memo"]);
    expect(scratchListB.keys?.map((k) => k.key).sort()).toEqual(["beta-only-key", "memo"]);

    // Deleting 'memo' in A leaves B's 'memo' intact
    await deskA.scratch.scratch("agent:worker", { op: "delete", key: "memo" });
    await expect(
      deskA.scratch.scratch("agent:worker", { op: "get", key: "memo" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await deskB.scratch.scratch("agent:worker", { op: "get", key: "memo" })).value).toEqual(
      { secret: "beta-memo" },
    );

    // 5. SleepService isolation (sleepStart / begin dream packet including near_duplicates)
    const sleepA = await deskA.sleep.begin("agent:sleeper", {});
    const sleepB = await deskB.sleep.begin("agent:sleeper", {});
    assertNoTenantIdLeak(sleepA, "sleepA");
    assertNoTenantIdLeak(sleepB, "sleepB");

    expect(sleepA.packet.near_duplicates.length).toBeGreaterThan(0);
    expect(sleepB.packet.near_duplicates.length).toBeGreaterThan(0);
    expect(JSON.stringify(sleepA.packet)).not.toContain("kb/beta-");
    expect(JSON.stringify(sleepA.packet)).not.toContain("betavortex");
    expect(JSON.stringify(sleepB.packet)).not.toContain("kb/alpha-");
    expect(JSON.stringify(sleepB.packet)).not.toContain("alphazephyr");

    // Verify A's near_duplicates contains its own pair and NOT B's decoy telemetry doc
    expect(
      sleepA.packet.near_duplicates.some(
        (pair) =>
          (pair.a === "kb/hub" && pair.b === "kb/alpha-leaf") ||
          (pair.a === "kb/alpha-leaf" && pair.b === "kb/hub"),
      ),
    ).toBe(true);
    for (const pair of sleepA.packet.near_duplicates) {
      expect(pair.a).not.toContain("beta");
      expect(pair.b).not.toContain("beta");
    }
    expect(
      sleepB.packet.near_duplicates.some(
        (pair) =>
          (pair.a === "kb/hub" && pair.b === "kb/beta-leaf") ||
          (pair.a === "kb/beta-leaf" && pair.b === "kb/hub"),
      ),
    ).toBe(true);
    for (const pair of sleepB.packet.near_duplicates) {
      expect(pair.a).not.toContain("alpha");
      expect(pair.b).not.toContain("alpha");
    }

    const sleepEndA = await deskA.sleep.end("agent:sleeper", {
      sleep_id: sleepA.sleep_id,
      commit: false,
      summary: "end alpha sleep",
    });
    const sleepEndB = await deskB.sleep.end("agent:sleeper", {
      sleep_id: sleepB.sleep_id,
      commit: false,
      summary: "end beta sleep",
    });
    assertNoTenantIdLeak(sleepEndA, "sleepEndA");
    assertNoTenantIdLeak(sleepEndB, "sleepEndB");

    // 6. WebhookService isolation
    const whA = await deskA.webhooks.register("human:owner", {
      url: "http://127.0.0.1:19101/alpha-events",
      kinds: ["*"],
    });
    const whB = await deskB.webhooks.register("human:owner", {
      url: "http://127.0.0.1:19102/beta-events",
      kinds: ["*"],
    });

    // Emit post-registration events in each tenant (register() initializes
    // last_delivered_seq to the current event head).
    await deskA.changes.write("human:owner", {
      id: "kb/webhook-ping-alpha",
      type: "Note",
      title: "Alpha Webhook Ping",
      body: "Post-registration event for Tenant A webhook delivery.",
    });
    await deskB.changes.write("human:owner", {
      id: "kb/webhook-ping-beta",
      type: "Note",
      title: "Beta Webhook Ping",
      body: "Post-registration event for Tenant B webhook delivery.",
    });

    expect(await deskA.webhooks.enqueueNewEvents()).toBeGreaterThan(0);
    expect(await deskB.webhooks.enqueueNewEvents()).toBeGreaterThan(0);

    const delivA = await deskA.webhooks.listDeliveries(whA.id);
    const delivB = await deskB.webhooks.listDeliveries(whB.id);
    assertNoTenantIdLeak(delivA, "delivA");
    assertNoTenantIdLeak(delivB, "delivB");
    expect(delivA.length).toBeGreaterThan(0);
    expect(delivB.length).toBeGreaterThan(0);
    expect(delivA.every((d) => d.webhook_id === whA.id)).toBe(true);
    expect(delivB.every((d) => d.webhook_id === whB.id)).toBe(true);
    const seqsA = new Set(delivA.map((d) => d.event_seq));
    const seqsB = new Set(delivB.map((d) => d.event_seq));
    expect(delivA.every((d) => !seqsB.has(d.event_seq))).toBe(true);
    expect(delivB.every((d) => !seqsA.has(d.event_seq))).toBe(true);

    const claimedDelivA = await deskA.webhooks.claimDueDeliveries();
    const claimedDelivB = await deskB.webhooks.claimDueDeliveries();
    assertNoTenantIdLeak(claimedDelivA, "claimedDelivA");
    assertNoTenantIdLeak(claimedDelivB, "claimedDelivB");
    expect(claimedDelivA.map((c) => c.event.concept_id)).toEqual(["kb/webhook-ping-alpha"]);
    expect(claimedDelivB.map((c) => c.event.concept_id)).toEqual(["kb/webhook-ping-beta"]);

    // Removing Tenant A's webhook leaves Tenant B's webhook and deliveries intact
    await deskA.webhooks.remove("human:owner", whA.id);
    expect(await deskA.webhooks.list("human:owner")).toEqual([]);
    expect((await deskB.webhooks.list("human:owner")).map((w) => w.url)).toEqual([
      "http://127.0.0.1:19102/beta-events",
    ]);

    // 7. AclService & PublicReadService (including acl_body_redaction) isolation
    await deskA.acl.set("agent:worker", "kb/", "read");
    await deskA.acl.set("agent:worker", "secret/", "none");
    await deskA.acl.set(ANONYMOUS_ACL_ACTOR, "kb/", "read");
    await deskA.acl.set(ANONYMOUS_ACL_ACTOR, "secret/", "none");
    await deskA.acl.setBodyRedaction(true);

    await deskB.acl.set("agent:worker", "kb/", "read");
    await deskB.acl.set("agent:worker", "secret/", "none");
    await deskB.acl.setBodyRedaction(false);

    expect(await deskA.acl.getBodyRedaction()).toBe(true);
    expect(await deskB.acl.getBodyRedaction()).toBe(false);

    // Authenticated ACL read with acl_body_redaction=true (A) vs false (B)
    const workerAclA = await deskA.acl.viewFor("agent:worker");
    const workerAclB = await deskB.acl.viewFor("agent:worker");
    const aclReadA = await deskA.changes.read({ ids: ["kb/hub"] }, { acl: workerAclA });
    const aclReadB = await deskB.changes.read({ ids: ["kb/hub"] }, { acl: workerAclB });
    assertNoTenantIdLeak(aclReadA, "aclReadA");
    assertNoTenantIdLeak(aclReadB, "aclReadB");
    expect(aclReadA.concepts[0]?.body).not.toContain("secret/vault");
    expect(aclReadB.concepts[0]?.body).toContain("secret/vault");

    // PublicReadService isolation (orient, listConcepts, read, search, getGraph)
    const pubOrientA = await deskA.publicRead.orient();
    const pubOrientB = await deskB.publicRead.orient();
    assertNoTenantIdLeak(pubOrientA, "pubOrientA");
    assertNoTenantIdLeak(pubOrientB, "pubOrientB");
    expect(JSON.stringify(pubOrientA)).not.toContain("Beta");
    expect(JSON.stringify(pubOrientB)).not.toContain("Alpha");

    const pubListA = await deskA.publicRead.listConcepts();
    const pubListB = await deskB.publicRead.listConcepts();
    assertNoTenantIdLeak(pubListA, "pubListA");
    assertNoTenantIdLeak(pubListB, "pubListB");
    expect(pubListA.map((c) => c.id)).not.toContain("secret/vault");
    expect(pubListA.map((c) => c.id)).not.toContain("kb/beta-leaf");
    expect(pubListB.map((c) => c.id)).toContain("secret/vault");
    expect(pubListB.map((c) => c.id)).not.toContain("kb/alpha-leaf");

    const pubReadA = await deskA.publicRead.read({ ids: ["kb/hub", "secret/vault"] });
    const pubReadB = await deskB.publicRead.read({ ids: ["kb/hub", "secret/vault"] });
    assertNoTenantIdLeak(pubReadA, "pubReadA");
    assertNoTenantIdLeak(pubReadB, "pubReadB");
    expect(pubReadA.missing).toEqual(["secret/vault"]);
    expect(pubReadA.concepts[0]?.body).not.toContain("secret/vault");
    expect(pubReadB.missing).toEqual([]);
    expect(pubReadB.concepts.find((c) => c.id === "kb/hub")?.body).toContain("secret/vault");

    const pubSearchA = await deskA.publicRead.search({ query: "alphazephyr" });
    const pubSearchACross = await deskA.publicRead.search({ query: "betavortex" });
    const pubSearchB = await deskB.publicRead.search({ query: "betavortex" });
    assertNoTenantIdLeak(pubSearchA, "pubSearchA");
    assertNoTenantIdLeak(pubSearchB, "pubSearchB");
    expect(pubSearchA.hits.length).toBeGreaterThan(0);
    expect(pubSearchACross.hits).toEqual([]);
    expect(pubSearchB.hits.length).toBeGreaterThan(0);

    const pubGraphA = await deskA.publicRead.getGraph();
    const pubGraphB = await deskB.publicRead.getGraph();
    assertNoTenantIdLeak(pubGraphA, "pubGraphA");
    assertNoTenantIdLeak(pubGraphB, "pubGraphB");
    expect(pubGraphA.nodes.map((n) => n.id)).not.toContain("kb/beta-leaf");
    expect(pubGraphB.nodes.map((n) => n.id)).not.toContain("kb/alpha-leaf");
  });

  it("Test 6: pool isolation under interleaved concurrent reads, writes, and transactions with max: 2", async () => {
    const schema = await createIsolatedRlsSchema();
    const storageA = openTenantStorage(schema, "tenant-pool-a", 2);
    const storageB = openTenantStorage(schema, "tenant-pool-b", 2);
    const unsetStorage = openTenantStorage(schema, null, 2);

    const iterations = 25;
    const ops: Promise<void>[] = [];

    for (let i = 0; i < iterations; i++) {
      const key = `pool-key-${String(i).padStart(2, "0")}`;

      ops.push(
        (async () => {
          await storageA.transaction(async (tx) => {
            const setting = await tx.get<{ tid: string }>(
              "SELECT current_setting('app.tenant_id', true) AS tid",
            );
            expect(setting?.tid).toBe("tenant-pool-a");
            await tx.run("INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)", [
              key,
              `alpha-${i}`,
              "2026-12-18T12:00:00.000Z",
            ]);
            const rows = await tx.all<{ key: string; value: string }>(
              "SELECT key, value FROM desk_settings WHERE key = ?",
              [key],
            );
            expect(rows).toEqual([{ key, value: `alpha-${i}` }]);
          });
          const readBack = await storageA.get<{ value: string }>(
            "SELECT value FROM desk_settings WHERE key = ?",
            [key],
          );
          expect(readBack).toEqual({ value: `alpha-${i}` });
          await storageA.run("UPDATE desk_settings SET value = ? WHERE key = ?", [
            `alpha-updated-${i}`,
            key,
          ]);
        })(),
      );

      ops.push(
        (async () => {
          await storageB.transaction(async (tx) => {
            const setting = await tx.get<{ tid: string }>(
              "SELECT current_setting('app.tenant_id', true) AS tid",
            );
            expect(setting?.tid).toBe("tenant-pool-b");
            await tx.run("INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)", [
              key,
              `beta-${i}`,
              "2026-12-18T12:00:00.000Z",
            ]);
            const rows = await tx.all<{ key: string; value: string }>(
              "SELECT key, value FROM desk_settings WHERE key = ?",
              [key],
            );
            expect(rows).toEqual([{ key, value: `beta-${i}` }]);
          });
          const readBack = await storageB.get<{ value: string }>(
            "SELECT value FROM desk_settings WHERE key = ?",
            [key],
          );
          expect(readBack).toEqual({ value: `beta-${i}` });
          await storageB.run("UPDATE desk_settings SET value = ? WHERE key = ?", [
            `beta-updated-${i}`,
            key,
          ]);
        })(),
      );

      if (i % 5 === 0) {
        ops.push(
          (async () => {
            const visibleToUnset = await unsetStorage.all(
              "SELECT key, value FROM desk_settings WHERE key = ?",
              [key],
            );
            expect(visibleToUnset).toEqual([]);
          })(),
        );
      }
    }

    await Promise.all(ops);

    const allA = await storageA.all<{ key: string; value: string }>(
      "SELECT key, value FROM desk_settings WHERE key LIKE 'pool-key-%' ORDER BY key ASC",
    );
    const allB = await storageB.all<{ key: string; value: string }>(
      "SELECT key, value FROM desk_settings WHERE key LIKE 'pool-key-%' ORDER BY key ASC",
    );
    const allUnset = await unsetStorage.all<{ key: string; value: string }>(
      "SELECT key, value FROM desk_settings WHERE key LIKE 'pool-key-%'",
    );

    expect(allA).toHaveLength(iterations);
    expect(allB).toHaveLength(iterations);
    expect(allUnset).toEqual([]);
    for (let i = 0; i < iterations; i++) {
      const expectedKey = `pool-key-${String(i).padStart(2, "0")}`;
      expect(allA[i]).toEqual({ key: expectedKey, value: `alpha-updated-${i}` });
      expect(allB[i]).toEqual({ key: expectedKey, value: `beta-updated-${i}` });
    }
  });

  it("Test 7: strict bidirectional RLS isolation between tenant sessions and control-plane sessions", async () => {
    const schema = await createIsolatedRlsSchema();
    const tenantStorage = openTenantStorage(schema, "tenant-isolated-a");
    const controlStorage = openTenantStorage(schema, null);
    const ts = "2026-12-18T12:00:00.000Z";

    // Seed tenant data under tenant-isolated-a
    await tenantStorage.run(
      "INSERT INTO actors (id, kind, name, created_at) VALUES (?, 'human', 'Tenant Alice', ?)",
      ["human:alice", ts],
    );
    await tenantStorage.run("INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)", [
      "secret_key",
      "tenant-only-secret",
      ts,
    ]);

    // Seed control-plane rows using a control-plane transaction (app.control_plane = '1', app.tenant_id unset)
    await controlStorage.transaction(async (tx) => {
      await tx.get("SELECT set_config('app.control_plane', '1', true)");
      await tx.run(
        `INSERT INTO cloud_accounts (id, email, display_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        ["acct_rls_1", "owner@example.com", "Owner", ts, ts],
      );
      await tx.run(
        `INSERT INTO cloud_subscriptions (id, account_id, plan, status, created_at, updated_at)
         VALUES (?, ?, 'premium', 'active', ?, ?)`,
        ["sub_rls_1", "acct_rls_1", ts, ts],
      );
      await tx.run(
        `INSERT INTO cloud_desks (id, account_id, desk_slug, tenant_id, display_name, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        ["cdesk_rls_1", "acct_rls_1", "acme", "tenant-isolated-a", "Acme Desk", ts, ts],
      );
      await tx.run(
        `INSERT INTO cloud_billing_events (provider, event_id, event_type, account_id, payload_sha256, processed_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["stripe", "evt_rls_1", "customer.subscription.updated", "acct_rls_1", "a".repeat(64), ts],
      );
    });

    // 1. Bare session (neither app.tenant_id nor app.control_plane) sees 0 rows and cannot mutate control-plane tables
    for (const tbl of EXPECTED_CONTROL_PLANE_TABLES) {
      expect(await controlStorage.all(`SELECT * FROM ${tbl}`)).toEqual([]);
    }
    await expect(
      controlStorage.run(
        `INSERT INTO cloud_accounts (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)`,
        ["acct_bare", "bare@example.com", ts, ts],
      ),
    ).rejects.toThrow();

    // 2. Tenant session (app.tenant_id set) sees 0 rows and cannot insert/update/delete ANY of the 4 control-plane tables,
    //    even if it attempts to set app.control_plane = '1' within the same transaction!
    for (const tbl of EXPECTED_CONTROL_PLANE_TABLES) {
      expect(await tenantStorage.all(`SELECT * FROM ${tbl}`)).toEqual([]);
    }

    await tenantStorage.transaction(async (tx) => {
      await tx.get("SELECT set_config('app.control_plane', '1', true)");

      for (const tbl of EXPECTED_CONTROL_PLANE_TABLES) {
        expect(await tx.all(`SELECT * FROM ${tbl}`)).toEqual([]);
      }

      // INSERT fails closed on all 4 control-plane tables
      await expect(
        tx.transaction(async (sp) => {
          await sp.run(
            `INSERT INTO cloud_accounts (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)`,
            ["acct_evil", "evil@example.com", ts, ts],
          );
        }),
      ).rejects.toThrow();

      await expect(
        tx.transaction(async (sp) => {
          await sp.run(
            `INSERT INTO cloud_subscriptions (id, account_id, plan, status, created_at, updated_at)
             VALUES (?, ?, 'enterprise', 'active', ?, ?)`,
            ["sub_evil", "acct_rls_1", ts, ts],
          );
        }),
      ).rejects.toThrow();

      await expect(
        tx.transaction(async (sp) => {
          await sp.run(
            `INSERT INTO cloud_desks (id, account_id, desk_slug, tenant_id, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'active', ?, ?)`,
            ["cdesk_evil", "acct_rls_1", "evil", "tnt_evil", ts, ts],
          );
        }),
      ).rejects.toThrow();

      await expect(
        tx.transaction(async (sp) => {
          await sp.run(
            `INSERT INTO cloud_billing_events (provider, event_id, event_type, account_id, payload_sha256, processed_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            ["stripe", "evt_evil", "invoice.paid", "acct_rls_1", "b".repeat(64), ts],
          );
        }),
      ).rejects.toThrow();

      // UPDATE and DELETE affect 0 rows on all 4 control-plane tables
      expect(
        (
          await tx.run("UPDATE cloud_accounts SET display_name = 'Tampered' WHERE id = ?", [
            "acct_rls_1",
          ])
        ).changes,
      ).toBe(0);
      expect(
        (
          await tx.run("UPDATE cloud_subscriptions SET plan = 'enterprise' WHERE id = ?", [
            "sub_rls_1",
          ])
        ).changes,
      ).toBe(0);
      expect(
        (await tx.run("UPDATE cloud_desks SET status = 'archived' WHERE id = ?", ["cdesk_rls_1"]))
          .changes,
      ).toBe(0);
      expect(
        (
          await tx.run("DELETE FROM cloud_billing_events WHERE provider = ? AND event_id = ?", [
            "stripe",
            "evt_rls_1",
          ])
        ).changes,
      ).toBe(0);
    });

    // 3. Control-plane session (app.control_plane = '1', app.tenant_id unset) reads/writes control-plane tables,
    //    AND sees 0 rows / fails closed on ALL 28 tenant-scoped data tables!
    await controlStorage.transaction(async (tx) => {
      await tx.get("SELECT set_config('app.control_plane', '1', true)");

      const acct = await tx.get<{ id: string; display_name: string }>(
        "SELECT id, display_name FROM cloud_accounts WHERE id = ?",
        ["acct_rls_1"],
      );
      expect(acct).toEqual({ id: "acct_rls_1", display_name: "Owner" });

      // All 28 tenant tables return 0 rows under control-plane session
      for (const tbl of EXPECTED_TENANT_TABLES) {
        expect(
          await tx.all(`SELECT * FROM ${tbl}`),
          `control-plane must see 0 rows in ${tbl}`,
        ).toEqual([]);
      }

      // Writing to tenant tables fails closed
      await expect(
        tx.transaction(async (sp) => {
          await sp.run(
            "INSERT INTO actors (id, kind, name, created_at) VALUES (?, 'human', 'Ghost', ?)",
            ["human:ghost", ts],
          );
        }),
      ).rejects.toThrow();

      expect(
        (await tx.run("UPDATE desk_settings SET value = 'tampered' WHERE key = ?", ["secret_key"]))
          .changes,
      ).toBe(0);
      expect(
        (await tx.run("DELETE FROM desk_settings WHERE key = ?", ["secret_key"])).changes,
      ).toBe(0);
    });

    // Verify original tenant data is completely intact
    expect(
      await tenantStorage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
        "secret_key",
      ]),
    ).toEqual({ value: "tenant-only-secret" });
  });
});
