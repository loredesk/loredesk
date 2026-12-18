import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DESK_ID_PATTERN, readDeskId } from "./desk-id.js";
import { loadBundledMigrations } from "./migrate.js";
import { openDatabase, resolveMigrationGateKey } from "./open.js";
import type { Storage } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function closeAll(storages: readonly Storage[]): Promise<void> {
  await Promise.all(storages.map((s) => s.close()));
}

async function assertAllHealthy(
  storages: readonly Storage[],
  expectedMigrations: readonly string[],
): Promise<void> {
  let sharedDeskId: string | undefined;
  for (const storage of storages) {
    const applied = await storage.all<{ id: string }>(
      "SELECT id FROM schema_migrations ORDER BY id ASC",
    );
    expect(applied.map((row) => row.id)).toEqual(expectedMigrations);

    const deskId = await readDeskId(storage);
    expect(deskId).toMatch(DESK_ID_PATTERN);
    if (sharedDeskId === undefined) {
      sharedDeskId = deskId;
    } else {
      expect(deskId).toBe(sharedDeskId);
    }
  }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("openDatabase same-process migration gate canonicalization", () => {
  it("serializes concurrent opens across symlink + real path on fresh databases", async () => {
    const expectedMigrations = (await loadBundledMigrations()).map((m) => m.id);

    for (let round = 0; round < 6; round++) {
      const dir = await makeTempDir("loredesk-open-symlink-");
      const realDb = join(dir, "desk.db");
      const linkDb = join(dir, "desk-link.db");
      await writeFile(realDb, "");
      await symlink(realDb, linkDb);

      const paths = [linkDb, realDb, linkDb, realDb, linkDb, realDb, linkDb, realDb];
      const storages = await Promise.all(paths.map((path) => openDatabase({ path })));
      try {
        await assertAllHealthy(storages, expectedMigrations);
      } finally {
        await closeAll(storages);
      }
    }
  });

  it("serializes concurrent opens across dangling symlink + real path on fresh databases", async () => {
    const expectedMigrations = (await loadBundledMigrations()).map((m) => m.id);

    for (let round = 0; round < 6; round++) {
      const dir = await makeTempDir("loredesk-open-dangling-");
      const realDb = join(dir, "desk.db");
      const danglingDb = join(dir, "desk-dangling.db");
      // Alternate relative and absolute symlink targets while `realDb` does not yet exist.
      await symlink(round % 2 === 0 ? "desk.db" : realDb, danglingDb);

      const paths = [
        danglingDb,
        realDb,
        danglingDb,
        realDb,
        danglingDb,
        realDb,
        danglingDb,
        realDb,
      ];
      const storages = await Promise.all(paths.map((path) => openDatabase({ path })));
      try {
        await assertAllHealthy(storages, expectedMigrations);
      } finally {
        await closeAll(storages);
      }
    }
  });

  it("serializes concurrent opens across symlinked parent dir + real parent dir on fresh databases", async () => {
    const expectedMigrations = (await loadBundledMigrations()).map((m) => m.id);

    for (let round = 0; round < 6; round++) {
      const dir = await makeTempDir("loredesk-open-parent-");
      const realParent = join(dir, "real-parent");
      const linkParent = join(dir, "link-parent");
      await mkdir(realParent);
      await symlink(realParent, linkParent);

      const realDb = join(realParent, "desk.db");
      const viaLinkDb = join(linkParent, "desk.db");

      const paths = [viaLinkDb, realDb, viaLinkDb, realDb];
      const storages = await Promise.all(paths.map((path) => openDatabase({ path })));
      try {
        await assertAllHealthy(storages, expectedMigrations);
      } finally {
        await closeAll(storages);
      }
    }
  });

  it("serializes concurrent opens mixing file: URLs and plain paths on fresh databases", async () => {
    const expectedMigrations = (await loadBundledMigrations()).map((m) => m.id);

    for (let round = 0; round < 5; round++) {
      const dir = await makeTempDir("loredesk-open-file-uri-");
      const realDb = join(dir, "my desk.db");
      const linkDb = join(dir, "desk-alias.db");
      await symlink(realDb, linkDb);

      const realUrl = pathToFileURL(realDb).href;
      const linkUrlWithQuery = `${pathToFileURL(linkDb).href}?mode=rwc`;

      const paths = [realUrl, realDb, linkUrlWithQuery, linkDb];
      const storages = await Promise.all(paths.map((path) => openDatabase({ path })));
      try {
        await assertAllHealthy(storages, expectedMigrations);
      } finally {
        await closeAll(storages);
      }
    }
  });
});

describe("resolveMigrationGateKey", () => {
  it("leaves in-memory and anonymous paths ungated", () => {
    expect(resolveMigrationGateKey(":memory:")).toBeUndefined();
    expect(resolveMigrationGateKey("")).toBeUndefined();
    expect(resolveMigrationGateKey("file:")).toBeUndefined();
    expect(resolveMigrationGateKey("file::memory:")).toBeUndefined();
    expect(resolveMigrationGateKey("file::memory:?cache=shared")).toBeUndefined();
    expect(resolveMigrationGateKey("file:memdb1?mode=memory&cache=shared")).toBeUndefined();
    expect(resolveMigrationGateKey("file:///tmp/ignored.db?mode=memory")).toBeUndefined();
  });

  it("canonicalizes dangling symlinks, chains, and nested missing parents identically", async () => {
    const dir = await makeTempDir("loredesk-gate-key-");
    const realParent = join(dir, "a", "b", "real-dir");
    const linkParent = join(dir, "link-dir");
    await mkdir(realParent, { recursive: true });
    await symlink(realParent, linkParent);

    // Non-existent file under non-existent subdir inside symlinked parent.
    const nestedViaLink = join(linkParent, "future-sub", "desk.db");
    const nestedViaReal = join(realParent, "future-sub", "desk.db");
    expect(resolveMigrationGateKey(nestedViaLink)).toBe(resolveMigrationGateKey(nestedViaReal));

    // Chained dangling symlinks: link1 -> link2 -> target.db (none exist as regular files).
    const targetDb = join(realParent, "target.db");
    const link2 = join(realParent, "link2.db");
    const link1 = join(realParent, "link1.db");
    await symlink("target.db", link2);
    await symlink("link2.db", link1);
    expect(resolveMigrationGateKey(link1)).toBe(resolveMigrationGateKey(targetDb));
    expect(resolveMigrationGateKey(link2)).toBe(resolveMigrationGateKey(targetDb));

    // Relative dangling symlink accessed via symlinked parent resolves relative to physical parent.
    const siblingTarget = join(dir, "a", "b", "sibling.db");
    const relativeDangling = join(realParent, "rel-dangling.db");
    await symlink("../sibling.db", relativeDangling);
    expect(resolveMigrationGateKey(join(linkParent, "rel-dangling.db"))).toBe(
      resolveMigrationGateKey(siblingTarget),
    );
  });

  it("handles symlink loops and malformed file: URIs without throwing", async () => {
    const dir = await makeTempDir("loredesk-gate-loop-");
    const loopA = join(dir, "loop-a.db");
    const loopB = join(dir, "loop-b.db");
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);

    expect(resolveMigrationGateKey(loopA)).toBe(resolve(loopA));
    expect(resolveMigrationGateKey("file:///tmp/bad%ZZ.db?mode=rwc")).toBe(
      resolve("/tmp/bad%ZZ.db"),
    );
  });
});
