import { createFakeClock, type FakeClock } from "./clock.js";
import { ChangeService } from "./concepts/change-service.js";
import { openDatabase } from "./storage/open.js";
import type { Storage } from "./storage/types.js";

export interface TestDesk {
  storage: Storage;
  clock: FakeClock;
  changes: ChangeService;
}

/** True when running under the PostgreSQL Vitest harness (`vitest.postgres.config.ts`). */
export function isPostgresTestDialect(): boolean {
  return process.env.LOREDESK_TEST_DIALECT === "postgres";
}

/** In-memory desk with a fake clock, for tests. */
export async function createTestDesk(start = "2026-12-01T09:00:00.000Z"): Promise<TestDesk> {
  const clock = createFakeClock(start);
  const storage = await openDatabase({ path: ":memory:", clock });
  return { storage, clock, changes: new ChangeService({ storage, clock }) };
}

/** Runs fn and returns the LoredeskError code it throws, or undefined. */
export async function errorCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return (error as { code?: string }).code ?? "UNKNOWN";
  }
  return undefined;
}
