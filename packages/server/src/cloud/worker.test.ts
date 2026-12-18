import type { Storage } from "@loredesk/core";
import { describe, expect, it, vi } from "vitest";
import type { AuthMode } from "../actor.js";
import { createStripeBillingProvider } from "./billing.js";
import type { CloudDeskRuntimeResolution } from "./control-plane.js";
import { migrateCloudPostgres } from "./migrate.js";
import { resolveCloudEntitlements } from "./plans.js";
import type { WorkerEnv, WorkerStorageConfig } from "./types.js";
import { createCloudflareWorker } from "./worker.js";

const FAKE_DESK_ID = "desk_0123456789abcdef0123456789abcdef";

function createMockStorage(overrides: Partial<Storage> = {}): {
  storage: Storage;
  closeSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  const closeSpy = vi.fn<() => Promise<void>>(async () => {});
  const storage: Storage = {
    dialect: "postgres",
    run: async () => ({ changes: 0, lastInsertRowid: 0 }),
    all: async () => [],
    get: async <T>(sql: string) => {
      if (sql.includes("desk_settings")) {
        return { value: FAKE_DESK_ID } as T;
      }
      return undefined;
    },
    exec: async () => {},
    transaction: async <T>(fn: (tx: Storage) => Promise<T>) => fn(storage),
    close: closeSpy,
    ...overrides,
  };
  return { storage, closeSpy };
}

describe("createCloudflareWorker", () => {
  it("fails closed with HTTP 401 when tenantId is missing, empty, whitespace-only, or contains NUL without opening storage", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>();
    const worker = createCloudflareWorker({ storageFactory });

    const invalidEnvs: WorkerEnv[] = [
      { HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" } },
      {
        HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
        LOREDESK_TENANT_ID: "",
      },
      {
        HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
        LOREDESK_TENANT_ID: "   ",
      },
      {
        HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
        LOREDESK_TENANT_ID: "\t\n",
      },
      {
        HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
        LOREDESK_TENANT_ID: "t\0a",
      },
    ];

    for (const env of invalidEnvs) {
      const res = await worker.fetch(new Request("https://cloud.example.com/api/v1/health"), env);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: {
          code: "UNAUTHORIZED",
          message: "Missing or invalid tenant context.",
        },
      });
    }

    // Also verify invalid values returned from resolveTenantId fail closed before storageFactory runs.
    for (const badTenant of [null, undefined, "", "   ", "t\0a"]) {
      const resolverWorker = createCloudflareWorker({
        resolveTenantId: () => badTenant,
        storageFactory,
      });
      const res = await resolverWorker.fetch(
        new Request("https://cloud.example.com/api/v1/health"),
        { HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" } },
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: {
          code: "UNAUTHORIZED",
          message: "Missing or invalid tenant context.",
        },
      });
    }

    expect(storageFactory).not.toHaveBeenCalled();
  });

  it("returns HTTP 500 when neither HYPERDRIVE nor LOREDESK_DATABASE_URL is configured", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>();
    const worker = createCloudflareWorker({ storageFactory });

    const res = await worker.fetch(new Request("https://cloud.example.com/api/v1/health"), {
      LOREDESK_TENANT_ID: "tenant-a",
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: {
        code: "INTERNAL",
        message: "PostgreSQL connection string (HYPERDRIVE binding) is not configured.",
      },
    });
    expect(storageFactory).not.toHaveBeenCalled();
  });

  it("returns HTTP 500 when LOREDESK_AUTH_MODE is invalid (e.g. 'local' or unknown)", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>();
    const worker = createCloudflareWorker({ storageFactory });

    for (const badMode of ["local", "invalid", "none"]) {
      const res = await worker.fetch(new Request("https://cloud.example.com/api/v1/health"), {
        HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
        LOREDESK_TENANT_ID: "tenant-a",
        LOREDESK_AUTH_MODE: badMode as unknown as AuthMode,
      });

      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("INTERNAL");
    }

    expect(storageFactory).not.toHaveBeenCalled();
  });

  it("passes max: 1 and idleTimeoutMillis: 0 by default and always closes storage on success", async () => {
    const capturedConfigs: WorkerStorageConfig[] = [];
    const closeSpies: ReturnType<typeof vi.fn<() => Promise<void>>>[] = [];

    const worker = createCloudflareWorker({
      lockTimeoutMs: 5_000,
      statementTimeoutMs: 15_000,
      storageFactory: (config) => {
        capturedConfigs.push(config);
        const { storage, closeSpy } = createMockStorage();
        closeSpies.push(closeSpy);
        return storage;
      },
    });

    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://hyperdrive@127.0.0.1:5432/loredesk" },
      LOREDESK_DATABASE_URL: "postgres://fallback@127.0.0.1:5432/loredesk",
      LOREDESK_POSTGRES_SCHEMA: "cloud_prod",
      LOREDESK_TENANT_ID: "tenant-alpha",
    };

    const res = await worker.fetch(new Request("https://cloud.example.com/api/v1/health"), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      desk_id: FAKE_DESK_ID,
      auth: "token",
    });

    expect(capturedConfigs).toEqual([
      {
        connectionString: "postgres://hyperdrive@127.0.0.1:5432/loredesk",
        tenantId: "tenant-alpha",
        max: 1,
        idleTimeoutMillis: 0,
        connectionTimeoutMillis: 10_000,
        schema: "cloud_prod",
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 15_000,
      },
    ]);
    expect(closeSpies).toHaveLength(1);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
  });

  it("always closes storage in finally when request handling throws while preserving the thrown error", async () => {
    const { storage, closeSpy } = createMockStorage();
    // Passing an invalid publicUrl causes createApp -> normalizePublicUrl to throw synchronously
    // after storage has already been opened, exercising the finally cleanup path.
    const worker = createCloudflareWorker({
      publicUrl: "not-a-valid-url",
      storageFactory: () => storage,
    });

    await expect(
      worker.fetch(new Request("https://cloud.example.com/api/v1/health"), {
        LOREDESK_DATABASE_URL: "postgres://fallback@127.0.0.1:5432/loredesk",
        LOREDESK_TENANT_ID: "tenant-err",
      }),
    ).rejects.toThrow();

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves the original error even if storage.close() also rejects during error cleanup", async () => {
    const closeSpy = vi.fn<() => Promise<void>>(async () => {
      throw new Error("close failure should not mask original error");
    });
    const { storage } = createMockStorage({ close: closeSpy });

    const worker = createCloudflareWorker({
      publicUrl: "not-a-valid-url",
      storageFactory: () => storage,
    });

    await expect(
      worker.fetch(new Request("https://cloud.example.com/api/v1/health"), {
        HYPERDRIVE: { connectionString: "postgres://hyperdrive@127.0.0.1:5432/loredesk" },
        LOREDESK_TENANT_ID: "tenant-err-2",
      }),
    ).rejects.toThrow(/public.?url|invalid url/i);

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces suspended (402), archived (403), and requiredEntitlement (402) before opening tenant storage without leaking tenant_id", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>(
      () => createMockStorage().storage,
    );
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    const runtimes: Record<string, CloudDeskRuntimeResolution> = {
      suspended: {
        tenantId: "tnt_secret_suspended",
        deskSlug: "suspended",
        accountId: "acct_1",
        deskId: "cdesk_1",
        deskStatus: "active",
        plan: "premium",
        subscriptionStatus: "suspended",
        entitlements: resolveCloudEntitlements({ plan: "premium", status: "suspended" }),
      },
      deskdown: {
        tenantId: "tnt_secret_deskdown",
        deskSlug: "deskdown",
        accountId: "acct_1",
        deskId: "cdesk_2",
        deskStatus: "suspended",
        plan: "premium",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "premium", status: "active" }),
      },
      archived: {
        tenantId: "tnt_secret_archived",
        deskSlug: "archived",
        accountId: "acct_1",
        deskId: "cdesk_3",
        deskStatus: "archived",
        plan: "team",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "team", status: "active" }),
      },
      starter: {
        tenantId: "tnt_secret_starter",
        deskSlug: "starter",
        accountId: "acct_2",
        deskId: "cdesk_4",
        deskStatus: "active",
        plan: "starter",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "starter", status: "active" }),
      },
      premium: {
        tenantId: "tnt_secret_premium",
        deskSlug: "premium",
        accountId: "acct_3",
        deskId: "cdesk_5",
        deskStatus: "active",
        plan: "premium",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "premium", status: "active" }),
      },
    };

    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      resolveDeskRuntime: (slug) => runtimes[slug] ?? null,
      requiredEntitlement: (req) =>
        new URL(req.url).pathname.startsWith("/api/v1/sleeps") ? "hostedSleep" : null,
      storageFactory,
    });

    // Suspended subscription -> 402 ACCOUNT_SUSPENDED, zero tenant_id leak, tenant storage not opened
    const suspRes = await worker.fetch(
      new Request("https://suspended.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(suspRes.status).toBe(402);
    const suspText = await suspRes.text();
    expect(suspText).not.toContain("tenant_id");
    expect(suspText).not.toContain("tnt_secret_suspended");
    expect(JSON.parse(suspText)).toMatchObject({ error: { code: "ACCOUNT_SUSPENDED" } });

    // Suspended desk -> 402 ACCOUNT_SUSPENDED
    const deskDownRes = await worker.fetch(
      new Request("https://deskdown.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(deskDownRes.status).toBe(402);
    const deskDownText = await deskDownRes.text();
    expect(deskDownText).not.toContain("tenant_id");
    expect(deskDownText).not.toContain("tnt_secret_deskdown");
    expect(JSON.parse(deskDownText)).toMatchObject({ error: { code: "ACCOUNT_SUSPENDED" } });

    // Archived desk -> 403 DESK_ARCHIVED
    const archRes = await worker.fetch(
      new Request("https://archived.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(archRes.status).toBe(403);
    const archText = await archRes.text();
    expect(archText).not.toContain("tenant_id");
    expect(archText).not.toContain("tnt_secret_archived");
    expect(JSON.parse(archText)).toMatchObject({ error: { code: "DESK_ARCHIVED" } });

    // Starter hitting hostedSleep-gated path -> 402 PLAN_UPGRADE_REQUIRED
    const gatedRes = await worker.fetch(
      new Request("https://starter.cloud.loredesk.dev/api/v1/sleeps", { method: "POST" }),
      env,
    );
    expect(gatedRes.status).toBe(402);
    const gatedText = await gatedRes.text();
    expect(gatedText).not.toContain("tenant_id");
    expect(gatedText).not.toContain("tnt_secret_starter");
    expect(JSON.parse(gatedText)).toMatchObject({ error: { code: "PLAN_UPGRADE_REQUIRED" } });

    expect(storageFactory).not.toHaveBeenCalled();

    // Starter on non-gated path -> passes through to tenant storage
    const starterHealth = await worker.fetch(
      new Request("https://starter.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(starterHealth.status).toBe(200);
    expect(storageFactory).toHaveBeenCalledTimes(1);
    expect(storageFactory).toHaveBeenLastCalledWith(
      expect.objectContaining({ tenantId: "tnt_secret_starter" }),
    );

    // Premium on gated path -> allowed past entitlement gate
    const premiumRes = await worker.fetch(
      new Request("https://premium.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(premiumRes.status).toBe(200);
    expect(storageFactory).toHaveBeenCalledTimes(2);
    expect(storageFactory).toHaveBeenLastCalledWith(
      expect.objectContaining({ tenantId: "tnt_secret_premium" }),
    );
  });

  it("rejects non-POST methods (405) and invalid signatures (401) on the billing webhook endpoint", async () => {
    const closeSpy = vi.fn<() => Promise<void>>(async () => {});
    const cpStorage = createMockStorage({ close: closeSpy }).storage;
    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      billingProvider: createStripeBillingProvider({ webhookSecret: "whsec_unit_test" }),
      controlPlaneStorageFactory: () => cpStorage,
    });
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    const getRes = await worker.fetch(
      new Request("https://cloud.loredesk.dev/_cloud/billing/webhook", { method: "GET" }),
      env,
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const badSigRes = await worker.fetch(
      new Request("https://cloud.loredesk.dev/_cloud/billing/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=bad" },
        body: "{}",
      }),
      env,
    );
    expect(badSigRes.status).toBe(401);
    expect(await badSigRes.json()).toMatchObject({ error: { code: "INVALID_SIGNATURE" } });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("migrateCloudPostgres", () => {
  it("rejects empty or whitespace-only connectionString with RangeError", async () => {
    await expect(migrateCloudPostgres({ connectionString: "" })).rejects.toThrow(RangeError);
    await expect(migrateCloudPostgres({ connectionString: "   \t\n  " })).rejects.toThrow(
      RangeError,
    );
  });
});

describe("Cloud per-desk routing, HTTPS enforcement, CORS, WWW-Authenticate, and #131 follow-ups", () => {
  it("validates DNS-safe desk slugs strictly", async () => {
    const { isValidDeskSlug, parseDeskSlug } = await import("./routing.js");

    for (const valid of ["a", "0", "alpha", "team-1", "a".repeat(63), "my-cloud-desk-42"]) {
      expect(isValidDeskSlug(valid)).toBe(true);
      expect(parseDeskSlug(valid)).toBe(valid);
    }

    for (const invalid of [
      "",
      "-alpha",
      "alpha-",
      "Alpha",
      "team_1",
      "team.1",
      "..",
      "%2e%2e",
      "alpha/beta",
      "alpha beta",
      "a\0b",
      "a".repeat(64),
    ]) {
      expect(isValidDeskSlug(invalid)).toBe(false);
      expect(parseDeskSlug(invalid)).toBeNull();
    }
  });

  it("resolves subdomain and path-prefix desk routes and fails closed on invalid/conflicting/apex hosts", async () => {
    const seenConfigs: WorkerStorageConfig[] = [];
    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      storageFactory: (cfg) => {
        seenConfigs.push(cfg);
        return createMockStorage().storage;
      },
    });
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    // Subdomain routing -> deskSlug = "alpha"
    const subRes = await worker.fetch(
      new Request("https://alpha.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(subRes.status).toBe(200);
    expect(seenConfigs.at(-1)?.tenantId).toBe("alpha");

    // Path-prefix routing on apex host -> deskSlug = "beta"
    const pathRes = await worker.fetch(
      new Request("https://cloud.loredesk.dev/desks/beta/api/v1/health"),
      env,
    );
    expect(pathRes.status).toBe(200);
    expect(seenConfigs.at(-1)?.tenantId).toBe("beta");

    // Matching subdomain + path-prefix succeeds
    const bothRes = await worker.fetch(
      new Request("https://gamma.cloud.loredesk.dev/desks/gamma/api/v1/health"),
      env,
    );
    expect(bothRes.status).toBe(200);
    expect(seenConfigs.at(-1)?.tenantId).toBe("gamma");

    // Conflicting subdomain + path-prefix fails closed with 400
    const conflictRes = await worker.fetch(
      new Request("https://alpha.cloud.loredesk.dev/desks/beta/api/v1/health"),
      env,
    );
    expect(conflictRes.status).toBe(400);

    // Invalid slug in path (uppercase, percent-encoded slash, hyphen, empty, multi-level subdomain) fails closed with 400
    for (const badUrl of [
      "https://cloud.loredesk.dev/desks/Alpha/api/v1/health",
      "https://cloud.loredesk.dev/desks/alpha%2fbeta/api/v1/health",
      "https://cloud.loredesk.dev/desks/-bad/api/v1/health",
      "https://cloud.loredesk.dev/desks/",
      "https://a.b.cloud.loredesk.dev/api/v1/health",
    ]) {
      const res = await worker.fetch(new Request(badUrl), env);
      expect(res.status, badUrl).toBe(400);
    }

    // Traversal segment normalized by WHATWG URL to apex still fails closed with 404
    const traversalRes = await worker.fetch(
      new Request("https://cloud.loredesk.dev/desks/%2e%2e/api/v1/health"),
      env,
    );
    expect(traversalRes.status).toBe(404);

    // Bare apex without /desks/<slug> or unknown host fails closed with 404 (never falls back to LOREDESK_TENANT_ID)
    const apexRes = await worker.fetch(new Request("https://cloud.loredesk.dev/api/v1/health"), {
      ...env,
      LOREDESK_TENANT_ID: "should-not-be-used",
    });
    expect(apexRes.status).toBe(404);

    const unknownHostRes = await worker.fetch(
      new Request("https://evil.example.com/api/v1/health"),
      { ...env, LOREDESK_TENANT_ID: "should-not-be-used" },
    );
    expect(unknownHostRes.status).toBe(404);
  });

  it("supports custom resolveDeskTenant mapper for per-desk routes", async () => {
    const seenConfigs: WorkerStorageConfig[] = [];
    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      resolveDeskTenant: (slug) => (slug === "acme" ? "tenant_acme_001" : null),
      storageFactory: (cfg) => {
        seenConfigs.push(cfg);
        return createMockStorage().storage;
      },
    });
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    const ok = await worker.fetch(
      new Request("https://acme.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(ok.status).toBe(200);
    expect(seenConfigs[0]?.tenantId).toBe("tenant_acme_001");

    const denied = await worker.fetch(
      new Request("https://unknown.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe(
      'Bearer realm="loredesk", resource_metadata="https://unknown.cloud.loredesk.dev/.well-known/oauth-protected-resource"',
    );
    expect(denied.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("enforces HTTPS by default, honors X-Forwarded-Proto only when trustProxy is true, and supports opt-out", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>(
      () => createMockStorage().storage,
    );
    const worker = createCloudflareWorker({ storageFactory });
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
      LOREDESK_TENANT_ID: "tenant-https",
    };

    // Plain HTTP rejected with 426 Upgrade Required before opening storage
    const plainRes = await worker.fetch(new Request("http://cloud.example.com/api/v1/health"), env);
    expect(plainRes.status).toBe(426);
    expect(plainRes.headers.get("upgrade")).toBe("TLS/1.2");
    expect(plainRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(storageFactory).not.toHaveBeenCalled();

    // X-Forwarded-Proto: https allowed when trustProxy is true (default)
    const proxiedOk = await worker.fetch(
      new Request("http://cloud.example.com/api/v1/health", {
        headers: { "x-forwarded-proto": "https" },
      }),
      env,
    );
    expect(proxiedOk.status).toBe(200);

    // X-Forwarded-Proto: https rejected when trustProxy is false
    const untrustedWorker = createCloudflareWorker({ trustProxy: false, storageFactory });
    const proxiedRejected = await untrustedWorker.fetch(
      new Request("http://cloud.example.com/api/v1/health", {
        headers: { "x-forwarded-proto": "https" },
      }),
      env,
    );
    expect(proxiedRejected.status).toBe(426);

    // Explicit opt-out requireHttps: false allows plain HTTP for local tests
    const localTestWorker = createCloudflareWorker({ requireHttps: false, storageFactory });
    const optOutOk = await localTestWorker.fetch(
      new Request("http://127.0.0.1:8787/api/v1/health"),
      env,
    );
    expect(optOutOk.status).toBe(200);
  });

  it("handles CORS OPTIONS preflight before auth/DB and enforces strict origin allowlists without blind reflection", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>(
      () => createMockStorage().storage,
    );
    const worker = createCloudflareWorker({
      corsOrigins: ["https://claude.ai", "https://chatgpt.com"],
      storageFactory,
    });
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    // Allowed origin preflight -> 204 before auth/DB
    const preflightOk = await worker.fetch(
      new Request("https://alpha.cloud.loredesk.dev/mcp", {
        method: "OPTIONS",
        headers: {
          origin: "https://claude.ai",
          "access-control-request-method": "POST",
          "access-control-request-headers": "Authorization, Content-Type, Mcp-Session-Id",
        },
      }),
      env,
    );
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(preflightOk.headers.get("vary")).toContain("Origin");
    expect(preflightOk.headers.get("access-control-allow-methods")).toContain("POST");
    expect(preflightOk.headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(preflightOk.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(preflightOk.headers.get("access-control-allow-headers")).toContain("Mcp-Session-Id");
    expect(preflightOk.headers.get("access-control-allow-headers")).toContain(
      "MCP-Protocol-Version",
    );
    expect(preflightOk.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
    expect(preflightOk.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    expect(storageFactory).not.toHaveBeenCalled();

    // Disallowed origin preflight -> 403 with Vary: Origin and NO Access-Control-Allow-Origin
    const preflightBlocked = await worker.fetch(
      new Request("https://alpha.cloud.loredesk.dev/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example" },
      }),
      env,
    );
    expect(preflightBlocked.status).toBe(403);
    expect(preflightBlocked.headers.get("access-control-allow-origin")).toBeNull();
    expect(preflightBlocked.headers.get("vary")).toContain("Origin");

    // 401 response includes WWW-Authenticate and allowed CORS origin, but never reflects disallowed origin
    const unauthAllowed = await worker.fetch(
      new Request("https://cloud.loredesk.dev/api/v1/health", {
        headers: { origin: "https://chatgpt.com", authorization: "Bearer bad-token" },
      }),
      env,
    );
    expect(unauthAllowed.status).toBe(401);
    expect(unauthAllowed.headers.get("www-authenticate")).toBe(
      'Bearer realm="loredesk", error="invalid_token", resource_metadata="https://cloud.loredesk.dev/.well-known/oauth-protected-resource"',
    );
    expect(unauthAllowed.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");
    expect(unauthAllowed.headers.get("vary")).toContain("Origin");

    const unauthDisallowed = await worker.fetch(
      new Request("https://cloud.loredesk.dev/api/v1/health", {
        headers: { origin: "https://evil.example" },
      }),
      env,
    );
    expect(unauthDisallowed.status).toBe(401);
    expect(unauthDisallowed.headers.get("www-authenticate")).toBe(
      'Bearer realm="loredesk", resource_metadata="https://cloud.loredesk.dev/.well-known/oauth-protected-resource"',
    );
    expect(unauthDisallowed.headers.get("access-control-allow-origin")).toBeNull();
    expect(unauthDisallowed.headers.get("vary")).toContain("Origin");
  });

  it("rejects 'local' and unknown values in options.authMode with HTTP 500 without opening storage", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>();
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
      LOREDESK_TENANT_ID: "tenant-a",
    };

    for (const badMode of ["local", "invalid", ""]) {
      const worker = createCloudflareWorker({
        authMode: badMode as unknown as AuthMode,
        storageFactory,
      });
      const res = await worker.fetch(new Request("https://cloud.example.com/api/v1/health"), env);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: {
          code: "INTERNAL",
          message: "Invalid authMode: expected 'token' or 'public-read'.",
        },
      });
    }

    expect(storageFactory).not.toHaveBeenCalled();
  });

  it("migrateCloudPostgres preserves the original migration error even if storage.close() also rejects", async () => {
    const closeSpy = vi.fn<() => Promise<void>>(async () => {
      throw new Error("close failure must not mask migration failure");
    });
    const { storage } = createMockStorage({
      transaction: async () => {
        throw new Error("boom during migration");
      },
      close: closeSpy,
    });

    await expect(
      migrateCloudPostgres({
        connectionString: "postgres://user:pass@localhost:5432/db",
        storageFactory: () => storage,
      }),
    ).rejects.toThrow("boom during migration");

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces suspended (402), archived (403), and requiredEntitlement (402) before opening tenant storage without leaking tenant_id", async () => {
    const storageFactory = vi.fn<(config: WorkerStorageConfig) => Storage>(
      () => createMockStorage().storage,
    );
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    const runtimes: Record<string, CloudDeskRuntimeResolution> = {
      suspended: {
        tenantId: "tnt_secret_suspended",
        deskSlug: "suspended",
        accountId: "acct_1",
        deskId: "cdesk_1",
        deskStatus: "active",
        plan: "premium",
        subscriptionStatus: "suspended",
        entitlements: resolveCloudEntitlements({ plan: "premium", status: "suspended" }),
      },
      deskdown: {
        tenantId: "tnt_secret_deskdown",
        deskSlug: "deskdown",
        accountId: "acct_1",
        deskId: "cdesk_2",
        deskStatus: "suspended",
        plan: "premium",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "premium", status: "active" }),
      },
      archived: {
        tenantId: "tnt_secret_archived",
        deskSlug: "archived",
        accountId: "acct_1",
        deskId: "cdesk_3",
        deskStatus: "archived",
        plan: "team",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "team", status: "active" }),
      },
      starter: {
        tenantId: "tnt_secret_starter",
        deskSlug: "starter",
        accountId: "acct_2",
        deskId: "cdesk_4",
        deskStatus: "active",
        plan: "starter",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "starter", status: "active" }),
      },
      premium: {
        tenantId: "tnt_secret_premium",
        deskSlug: "premium",
        accountId: "acct_3",
        deskId: "cdesk_5",
        deskStatus: "active",
        plan: "premium",
        subscriptionStatus: "active",
        entitlements: resolveCloudEntitlements({ plan: "premium", status: "active" }),
      },
    };

    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      resolveDeskRuntime: (slug) => runtimes[slug] ?? null,
      requiredEntitlement: (req) =>
        new URL(req.url).pathname.startsWith("/api/v1/sleeps") ? "hostedSleep" : null,
      storageFactory,
    });

    // Suspended subscription -> 402 ACCOUNT_SUSPENDED, zero tenant_id leak, tenant storage not opened
    const suspRes = await worker.fetch(
      new Request("https://suspended.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(suspRes.status).toBe(402);
    const suspText = await suspRes.text();
    expect(suspText).not.toContain("tenant_id");
    expect(suspText).not.toContain("tnt_secret_suspended");
    expect(JSON.parse(suspText)).toMatchObject({ error: { code: "ACCOUNT_SUSPENDED" } });

    // Suspended desk -> 402 ACCOUNT_SUSPENDED
    const deskDownRes = await worker.fetch(
      new Request("https://deskdown.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(deskDownRes.status).toBe(402);
    const deskDownText = await deskDownRes.text();
    expect(deskDownText).not.toContain("tenant_id");
    expect(deskDownText).not.toContain("tnt_secret_deskdown");
    expect(JSON.parse(deskDownText)).toMatchObject({ error: { code: "ACCOUNT_SUSPENDED" } });

    // Archived desk -> 403 DESK_ARCHIVED
    const archRes = await worker.fetch(
      new Request("https://archived.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(archRes.status).toBe(403);
    const archText = await archRes.text();
    expect(archText).not.toContain("tenant_id");
    expect(archText).not.toContain("tnt_secret_archived");
    expect(JSON.parse(archText)).toMatchObject({ error: { code: "DESK_ARCHIVED" } });

    // Starter hitting hostedSleep-gated path -> 402 PLAN_UPGRADE_REQUIRED
    const gatedRes = await worker.fetch(
      new Request("https://starter.cloud.loredesk.dev/api/v1/sleeps", { method: "POST" }),
      env,
    );
    expect(gatedRes.status).toBe(402);
    const gatedText = await gatedRes.text();
    expect(gatedText).not.toContain("tenant_id");
    expect(gatedText).not.toContain("tnt_secret_starter");
    expect(JSON.parse(gatedText)).toMatchObject({ error: { code: "PLAN_UPGRADE_REQUIRED" } });

    expect(storageFactory).not.toHaveBeenCalled();

    // Starter on non-gated path -> passes through to tenant storage
    const starterHealth = await worker.fetch(
      new Request("https://starter.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(starterHealth.status).toBe(200);
    expect(storageFactory).toHaveBeenCalledTimes(1);
    expect(storageFactory).toHaveBeenLastCalledWith(
      expect.objectContaining({ tenantId: "tnt_secret_starter" }),
    );

    // Premium on gated path -> allowed past entitlement gate
    const premiumRes = await worker.fetch(
      new Request("https://premium.cloud.loredesk.dev/api/v1/health"),
      env,
    );
    expect(premiumRes.status).toBe(200);
    expect(storageFactory).toHaveBeenCalledTimes(2);
    expect(storageFactory).toHaveBeenLastCalledWith(
      expect.objectContaining({ tenantId: "tnt_secret_premium" }),
    );
  });

  it("rejects non-POST methods (405) and invalid signatures (401) on the billing webhook endpoint", async () => {
    const closeSpy = vi.fn<() => Promise<void>>(async () => {});
    const cpStorage = createMockStorage({ close: closeSpy }).storage;
    const worker = createCloudflareWorker({
      cloudDomain: "cloud.loredesk.dev",
      billingProvider: createStripeBillingProvider({ webhookSecret: "whsec_unit_test" }),
      controlPlaneStorageFactory: () => cpStorage,
    });
    const env: WorkerEnv = {
      HYPERDRIVE: { connectionString: "postgres://user:pass@localhost:5432/db" },
    };

    const getRes = await worker.fetch(
      new Request("https://cloud.loredesk.dev/_cloud/billing/webhook", { method: "GET" }),
      env,
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const badSigRes = await worker.fetch(
      new Request("https://cloud.loredesk.dev/_cloud/billing/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=bad" },
        body: "{}",
      }),
      env,
    );
    expect(badSigRes.status).toBe(401);
    expect(await badSigRes.json()).toMatchObject({ error: { code: "INVALID_SIGNATURE" } });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
