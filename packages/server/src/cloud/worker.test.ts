import type { Storage } from "@loredesk/core";
import { describe, expect, it, vi } from "vitest";
import type { AuthMode } from "../actor.js";
import { migrateCloudPostgres } from "./migrate.js";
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
});

describe("migrateCloudPostgres", () => {
  it("rejects empty or whitespace-only connectionString with RangeError", async () => {
    await expect(migrateCloudPostgres({ connectionString: "" })).rejects.toThrow(RangeError);
    await expect(migrateCloudPostgres({ connectionString: "   \t\n  " })).rejects.toThrow(
      RangeError,
    );
  });
});
