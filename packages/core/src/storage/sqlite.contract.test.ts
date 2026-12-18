import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { defineStorageContractTests } from "./contract.js";
import { openSqliteStorage } from "./sqlite.js";

defineStorageContractTests("sqlite:memory", () => openSqliteStorage());

let tempDir = "";
let dbSeq = 0;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "loredesk-sqlite-contract-"));
});

afterAll(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

defineStorageContractTests("sqlite:file", () =>
  openSqliteStorage({ path: join(tempDir, `contract-${++dbSeq}.db`) }),
);
