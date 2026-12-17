import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createClient } from "@loredesk/client";
import type { SleepStatus } from "@loredesk/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createIsolatedNpxEnv,
  type PackedCli,
  packLoredeskCli,
  REPO_ROOT,
  runNpx,
  startPackedServer,
} from "./helpers.js";

const PUBLISHED_VERSIONS = ["0.1.0", "0.1.1"] as const;
const MIGRATION_FILE_RE = /^\d{3}_[a-z0-9_]+\.sql$/;

async function listExpectedMigrationIds(): Promise<string[]> {
  const migrationsDir = join(REPO_ROOT, "packages/core/src/storage/migrations");
  const files = await readdir(migrationsDir);
  return files
    .filter((name) => MIGRATION_FILE_RE.test(name))
    .map((name) => name.slice(0, -".sql".length))
    .sort();
}

async function fetchPublishedTarball(
  version: string,
  destRoot: string,
): Promise<{ tarball: string; npxEnv: NodeJS.ProcessEnv }> {
  const packDir = join(destRoot, `pack-${version}`);
  const npmCache = join(destRoot, `npm-cache-${version}`);
  await mkdir(packDir, { recursive: true });
  await mkdir(npmCache, { recursive: true });

  const npxEnv = createIsolatedNpxEnv(npmCache);
  const spec = `loredesk@${version}`;

  try {
    execFileSync("npm", ["pack", spec, "--pack-destination", packDir], {
      cwd: destRoot,
      env: npxEnv,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    const detail =
      error instanceof Error
        ? `${error.message}${
            "stderr" in error && error.stderr ? `\nstderr: ${String(error.stderr)}` : ""
          }`
        : String(error);
    throw new Error(
      `Failed to fetch published tarball ${spec} from the npm registry (check network access): ${detail}`,
    );
  }

  const tarballs = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
  if (tarballs.length !== 1 || !tarballs[0]) {
    throw new Error(`Expected 1 tarball for ${spec} in ${packDir}, found: ${tarballs.join(", ")}`);
  }

  return {
    tarball: join(packDir, tarballs[0]),
    npxEnv,
  };
}

describe("loredesk upgrade e2e (published releases -> current 0.2.0)", () => {
  let currentPacked: PackedCli | undefined;
  let expectedMigrations: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    expectedMigrations = await listExpectedMigrationIds();
    expect(expectedMigrations).toContain("015_acl");
    currentPacked = await packLoredeskCli("loredesk-upgrade-e2e-pack-");
  }, 180_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    await currentPacked?.cleanup();
  });

  for (const oldVersion of PUBLISHED_VERSIONS) {
    it(`upgrades a database created and populated by loredesk@${oldVersion} cleanly to 0.2.0`, async () => {
      if (!currentPacked) throw new Error("Expected current packed CLI in beforeAll");

      const workDir = await mkdtemp(join(tmpdir(), `loredesk-upgrade-${oldVersion}-`));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const oldPkg = await fetchPublishedTarball(oldVersion, workDir);
      const dbPath = join(workDir, "lore.db");

      // 1. Confirm the fetched tarball runs the expected legacy CLI version
      const oldVersionOut = runNpx(oldPkg.tarball, ["--version"], {
        cwd: workDir,
        env: oldPkg.npxEnv,
      });
      expect(oldVersionOut.trim()).toBe(oldVersion);

      // 2. Initialize a DB with the old version using the bundled `dev` template
      const initOut = runNpx(
        oldPkg.tarball,
        ["init", "--template", "dev", "--db", dbPath, "--json"],
        { cwd: workDir, env: oldPkg.npxEnv },
      );
      const initJson = JSON.parse(initOut) as {
        template: string;
        conceptsImported: number;
      };
      expect(initJson.template).toBe("dev");
      expect(initJson.conceptsImported).toBeGreaterThanOrEqual(10);

      // 3. Start the OLD server and populate concepts (2 revisions), a project, and a task via REST
      const oldServer = await startPackedServer(oldPkg.tarball, dbPath, {
        cwd: workDir,
        env: oldPkg.npxEnv,
      });
      cleanups.push(() => oldServer.stop());

      const legacyConceptId = "upgrade/legacy-note";
      const putV1 = await fetch(`${oldServer.url}/api/v1/concepts/${legacyConceptId}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-loredesk-actor": "human:legacy",
        },
        body: JSON.stringify({
          type: "Note",
          title: "Legacy Release Note",
          tags: ["upgrade", oldVersion],
          body: `Initial concept written under loredesk@${oldVersion}.`,
          log: `create under ${oldVersion}`,
        }),
      });
      expect(putV1.status).toBe(201);
      const v1Body = (await putV1.json()) as { id: string; version: number };
      expect(v1Body).toMatchObject({ id: legacyConceptId, version: 1 });

      const putV2 = await fetch(`${oldServer.url}/api/v1/concepts/${legacyConceptId}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-loredesk-actor": "human:legacy",
          "if-match": '"1"',
        },
        body: JSON.stringify({
          type: "Note",
          title: "Legacy Release Note",
          tags: ["upgrade", oldVersion, "revised"],
          body: `Updated concept body under loredesk@${oldVersion}.`,
          log: `revise under ${oldVersion}`,
        }),
      });
      expect(putV2.status).toBe(200);
      const v2Body = (await putV2.json()) as { id: string; version: number };
      expect(v2Body).toMatchObject({ id: legacyConceptId, version: 2 });

      const projRes = await fetch(`${oldServer.url}/api/v1/projects`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-loredesk-actor": "human:legacy",
        },
        body: JSON.stringify({
          slug: "legacy-migration",
          title: "Legacy Migration Project",
          goal: `Verify upgrade path from ${oldVersion}`,
          kinds: ["epic", "task"],
        }),
      });
      expect(projRes.status).toBe(201);
      const projBody = (await projRes.json()) as { id: string };
      expect(projBody.id).toBe("projects/legacy-migration");

      const taskRes = await fetch(`${oldServer.url}/api/v1/tasks`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-loredesk-actor": "human:legacy",
        },
        body: JSON.stringify({
          title: `Verify ${oldVersion} upgrade`,
          body: `Check [legacy note](../${legacyConceptId}.md) after upgrading.`,
          project: "projects/legacy-migration",
          assignee: "agent:coder",
        }),
      });
      expect(taskRes.status).toBe(201);
      const taskBody = (await taskRes.json()) as { id: string };
      expect(taskBody.id).toMatch(/^tasks\/t-[a-z0-9]+$/);
      const legacyTaskId = taskBody.id;

      await oldServer.stop();

      // 4. Open the same DB with the CURRENT packed 0.2.0 CLI and verify full upgrade
      const newServer = await startPackedServer(currentPacked.tarball, dbPath, {
        cwd: workDir,
        env: currentPacked.npxEnv,
      });
      cleanups.push(() => newServer.stop());
      expect(newServer.banner).toContain("Loredesk v0.2.0");
      expect(newServer.banner).toContain("(opened)");

      const humanClient = createClient({ baseUrl: newServer.url, actor: "human:upgrader" });
      const agentClient = createClient({ baseUrl: newServer.url, actor: "agent:coder" });

      // Health & orient
      const health = await humanClient.health();
      expect(health).toMatchObject({ ok: true, auth: "local", db: dbPath });

      const orient = await agentClient.orient();
      expect(orient.actor).toBe("agent:coder");
      expect(orient.sections.map((s) => s.path)).toContain("upgrade");
      expect(orient.my_open_tasks.map((t) => t.id)).toContain(legacyTaskId);
      expect(orient.recent_changes.length).toBeGreaterThan(0);

      // Old concept and template concept intact
      const conceptBeforeWrite = await humanClient.readConcept(legacyConceptId);
      expect(conceptBeforeWrite.id).toBe(legacyConceptId);
      expect(conceptBeforeWrite.version).toBe(2);
      expect(conceptBeforeWrite.title).toBe("Legacy Release Note");
      expect(conceptBeforeWrite.tags).toEqual(["upgrade", oldVersion, "revised"]);
      expect(conceptBeforeWrite.body).toBe(`Updated concept body under loredesk@${oldVersion}.`);
      expect(conceptBeforeWrite.author).toBe("human:legacy");

      const templateConcept = await humanClient.readConcept("conventions/coding-standards");
      expect(templateConcept.id).toBe("conventions/coding-standards");
      expect(templateConcept.version).toBe(1);

      // Old project and task intact
      const taskList = await humanClient.listTasks({ project: "projects/legacy-migration" });
      const upgradedTask = taskList.tasks.find((t) => t.id === legacyTaskId);
      expect(upgradedTask).toMatchObject({
        id: legacyTaskId,
        title: `Verify ${oldVersion} upgrade`,
        project: "projects/legacy-migration",
        assignee: "agent:coder",
        state: "open",
      });

      const taskConcept = await humanClient.readConcept(legacyTaskId);
      expect(taskConcept.body).toContain(legacyConceptId);

      // Old revisions still present in concept history
      const history = await humanClient.history(legacyConceptId);
      expect(history.revisions.map((r) => r.version)).toEqual([2, 1]);
      expect(history.revisions[0]).toMatchObject({
        version: 2,
        actor: "human:legacy",
        message: `revise under ${oldVersion}`,
      });
      expect(history.revisions[1]).toMatchObject({
        version: 1,
        actor: "human:legacy",
        message: `create under ${oldVersion}`,
      });

      // New write under 0.2.0 succeeds and increments version
      const writeV3 = await humanClient.write({
        id: legacyConceptId,
        type: "Note",
        title: "Legacy Release Note",
        tags: ["upgrade", oldVersion, "v0.2.0"],
        body: `Upgraded and edited under loredesk@0.2.0 (from ${oldVersion}).`,
        expected_version: 2,
        log: "post-upgrade edit",
      });
      expect(writeV3).toMatchObject({
        id: legacyConceptId,
        version: 3,
        status: "published",
        broken_links: [],
      });

      const conceptAfterWrite = await humanClient.readConcept(legacyConceptId);
      expect(conceptAfterWrite.version).toBe(3);
      expect(conceptAfterWrite.author).toBe("human:upgrader");
      expect(conceptAfterWrite.body).toContain("loredesk@0.2.0");

      const historyAfterWrite = await humanClient.history(legacyConceptId);
      expect(historyAfterWrite.revisions.map((r) => r.version)).toEqual([3, 2, 1]);

      await newServer.stop();

      // 5. Inspect upgraded SQLite DB read-only via node:sqlite
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        const appliedRows = db
          .prepare("SELECT id FROM schema_migrations ORDER BY id ASC")
          .all() as { id: string }[];
        const appliedIds = appliedRows.map((row) => row.id);
        expect(appliedIds).toEqual(expectedMigrations);

        const tableRows = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name: string }[];
        const tableNames = new Set(tableRows.map((row) => row.name));
        expect(tableNames.has("sleeps")).toBe(true);
        expect(tableNames.has("acl")).toBe(true);
        expect(tableNames.has("webhooks")).toBe(true);
      } finally {
        db.close();
      }

      // 6. Verify `loredesk sleep --status --db <db> --json` succeeds on the upgraded DB
      const sleepStatusOut = runNpx(
        currentPacked.tarball,
        ["sleep", "--status", "--db", dbPath, "--json"],
        { cwd: workDir, env: currentPacked.npxEnv },
      );
      const sleepStatus = JSON.parse(sleepStatusOut) as SleepStatus;
      expect(sleepStatus.running).toBeNull();
      expect(sleepStatus.recent_sleeps).toEqual([]);
      expect(sleepStatus.changes_since_last_sleep).toBeGreaterThan(0);
      expect(sleepStatus.triggers.persisted).toBe(true);
      expect(sleepStatus.triggers.max_ops).toBe(200);
      expect(sleepStatus.triggers.protect).toBe("human");
      expect(sleepStatus.next_due).toEqual({
        due_now: false,
        at: null,
        changes_remaining: null,
      });
    }, 120_000);
  }

  it("concurrent first start after upgrade", async () => {
    if (!currentPacked) throw new Error("Expected current packed CLI in beforeAll");
    const packed = currentPacked;

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-upgrade-concurrent-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const oldPkg = await fetchPublishedTarball("0.1.1", workDir);
    const dbPath = join(workDir, "lore.db");

    runNpx(oldPkg.tarball, ["init", "--template", "dev", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: oldPkg.npxEnv,
    });

    // Warm the packed CLI cache so the 4 spawned processes race on the database rather than npm extraction.
    runNpx(packed.tarball, ["--version"], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const runConcurrentCli = () =>
      new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        stdout: string;
        stderr: string;
      }>((resolveRun, rejectRun) => {
        const child = spawn(
          "npx",
          ["--yes", "--package", packed.tarball, "loredesk", "actor", "list", "--db", dbPath],
          {
            cwd: workDir,
            env: packed.npxEnv,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.once("error", rejectRun);
        child.once("close", (code, signal) => {
          resolveRun({ code, signal, stdout, stderr });
        });
      });

    const results = await Promise.all(Array.from({ length: 4 }, () => runConcurrentCli()));
    for (const [idx, res] of results.entries()) {
      expect(
        res.code,
        `Process ${idx} exited with code ${String(res.code)} (signal ${String(res.signal)}).\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      ).toBe(0);
    }

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const appliedRows = db.prepare("SELECT id FROM schema_migrations ORDER BY id ASC").all() as {
        id: string;
      }[];
      expect(appliedRows.map((row) => row.id)).toEqual(expectedMigrations);
    } finally {
      db.close();
    }
  }, 120_000);
});
