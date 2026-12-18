import { randomBytes } from "node:crypto";
import { afterAll, afterEach } from "vitest";
import { systemClock } from "../packages/core/src/clock.js";
import { ensureDeskId } from "../packages/core/src/storage/desk-id.js";
import { getBundledPostgresMigrations, migrate } from "../packages/core/src/storage/migrate.js";
import {
  type OpenDatabaseOptions,
  setMemoryDatabaseOpenerForTests,
} from "../packages/core/src/storage/open.js";
import { openPostgresStorage } from "../packages/core/src/storage/postgres.js";
import type { Storage } from "../packages/core/src/storage/types.js";

const rawUrl = process.env.LOREDESK_TEST_POSTGRES_URL?.trim();
if (!rawUrl) {
  throw new Error(
    "LOREDESK_TEST_POSTGRES_URL must be set when running vitest.postgres.config.ts (e.g. postgres://postgres:postgres@127.0.0.1:5432/loredesk_test)",
  );
}
const connectionString = rawUrl;

process.env.LOREDESK_TEST_DIALECT = "postgres";

const runId = randomBytes(4).toString("hex");
let schemaSeq = 0;

let adminStorage: Storage | undefined;
const activeSchemas = new Set<string>();
const activeStorages = new Set<Storage>();

function getAdminStorage(): Storage {
  if (adminStorage === undefined) {
    adminStorage = openPostgresStorage({ connectionString, max: 2, tenantId: null });
  }
  return adminStorage;
}

async function dropSchema(schema: string): Promise<void> {
  if (!activeSchemas.delete(schema)) return;
  await getAdminStorage().exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
}

async function openIsolatedPostgresDatabase(options: OpenDatabaseOptions): Promise<Storage> {
  const schema = `ld_t_${runId}_${++schemaSeq}`;
  const clock = options.clock ?? systemClock;
  const admin = getAdminStorage();

  await admin.exec(`CREATE SCHEMA "${schema}"`);
  activeSchemas.add(schema);

  const raw = openPostgresStorage({
    connectionString,
    schema,
    max: 2,
  });

  try {
    await migrate(raw, getBundledPostgresMigrations(), () => clock.now());
    await ensureDeskId(raw, clock);
  } catch (error) {
    await raw.close().catch(() => {});
    await dropSchema(schema).catch(() => {});
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  const wrapped: Storage = {
    dialect: raw.dialect,
    run: (sql, params) => raw.run(sql, params),
    all: (sql, params) => raw.all(sql, params),
    get: (sql, params) => raw.get(sql, params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => raw.transaction(fn),
    close: () => {
      if (closePromise !== undefined) return closePromise;
      closePromise = (async () => {
        activeStorages.delete(wrapped);
        try {
          await raw.close();
        } finally {
          await dropSchema(schema);
        }
      })();
      return closePromise;
    },
  };

  activeStorages.add(wrapped);
  return wrapped;
}

setMemoryDatabaseOpenerForTests(openIsolatedPostgresDatabase);

afterEach(async () => {
  const remaining = [...activeStorages];
  await Promise.all(remaining.map((storage) => storage.close().catch(() => {})));
});

afterAll(async () => {
  const remaining = [...activeStorages];
  await Promise.all(remaining.map((storage) => storage.close().catch(() => {})));
  for (const schema of [...activeSchemas]) {
    await dropSchema(schema).catch(() => {});
  }
  if (adminStorage !== undefined) {
    const admin = adminStorage;
    adminStorage = undefined;
    await admin.close();
  }
});
