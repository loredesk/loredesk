import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDesk } from "@loredesk/core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "./helpers.js";

const BIN_PATH = join(REPO_ROOT, "packages/cli/dist/bin.js");

function runBuiltCli(args: string[], options: { cwd: string; homeDir: string }): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    XDG_CONFIG_HOME: join(options.homeDir, ".config"),
  };
  delete env.LOREDESK_DB;
  delete env.LOREDESK_URL;
  delete env.LOREDESK_TOKEN;
  delete env.LOREDESK_AS;
  return execFileSync(process.execPath, [BIN_PATH, ...args], {
    cwd: options.cwd,
    env,
    encoding: "utf8",
  });
}

describe("loredesk import e2e (compiled CLI binary)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(() => {
    execFileSync("pnpm", ["--filter", "loredesk", "build"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
  }, 60_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeIsolatedWorkspace(prefix: string): Promise<{
    root: string;
    homeDir: string;
    workDir: string;
    dbPath: string;
  }> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const homeDir = join(root, "home");
    const workDir = join(root, "work");
    await mkdir(homeDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    return { root, homeDir, workDir, dbPath: join(root, "lore.db") };
  }

  it("imports a single CLAUDE.md file via zero-flag auto-detection", async () => {
    const { homeDir, workDir, dbPath } = await makeIsolatedWorkspace("loredesk-e2e-claude-");
    const claudeFile = join(workDir, "CLAUDE.md");
    await writeFile(claudeFile, "# Project Instructions\n\nFollow docs/spec.md strictly.\n");

    const stdout = runBuiltCli(
      ["import", claudeFile, "--db", dbPath, "--as", "human:e2e", "--json"],
      { cwd: workDir, homeDir },
    );

    const parsed = JSON.parse(stdout) as {
      change: string;
      created: number;
      updated: number;
      unchanged: number;
      concepts: string[];
    };
    expect(parsed.change).toBe("c-1");
    expect(parsed.created).toBe(1);
    expect(parsed.updated).toBe(0);
    expect(parsed.unchanged).toBe(0);
    expect(parsed.concepts).toEqual(["claude-md"]);

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: ["claude-md"] });
      expect(read.concepts).toHaveLength(1);
      expect(read.concepts[0]?.type).toBe("Guideline");
      expect(read.concepts[0]?.title).toBe("Project Instructions");
      expect(read.concepts[0]?.tags).toContain("agent-instructions");
      expect(read.concepts[0]?.body).toContain("Follow docs/spec.md strictly.");
    } finally {
      await desk.close();
    }
  });

  it("handles unpacked Notion export --dry-run, clean slugs + rewritten links, idempotent re-run, and modified-file update", async () => {
    const { homeDir, workDir, dbPath } = await makeIsolatedWorkspace("loredesk-e2e-notion-");
    const notionDir = join(workDir, "notion-export");
    const id1 = "0123456789abcdef0123456789abcdef";
    const id2 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const id3 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    await mkdir(join(notionDir, `Playbooks_${id2}`), { recursive: true });
    const homeFile = join(notionDir, `Engineering Wiki ${id1}.md`);
    const incidentFile = join(notionDir, `Playbooks_${id2}`, `incident-response-${id3}.md`);

    await writeFile(
      homeFile,
      `# Engineering Wiki\n\nSee [Incident Response](Playbooks_${id2}/incident-response-${id3}.md).\n`,
    );
    await writeFile(
      incidentFile,
      `# Incident Response\n\nReturn to [Wiki](../Engineering%20Wiki%20${id1}.md).\n`,
    );

    // 1. --dry-run does not write to the DB
    const dryOut = runBuiltCli(
      ["import", notionDir, "--dry-run", "--db", dbPath, "--as", "human:e2e", "--json"],
      { cwd: workDir, homeDir },
    );
    const dryJson = JSON.parse(dryOut) as {
      dry_run: boolean;
      change?: string;
      created: number;
      concepts: string[];
    };
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.change).toBeUndefined();
    expect(dryJson.created).toBe(2);
    expect(dryJson.concepts).toEqual(["engineering-wiki", "playbooks/incident-response"]);

    const deskBefore = await openDesk({ path: dbPath });
    try {
      expect(await deskBefore.storage.all("SELECT id FROM concepts")).toEqual([]);
      expect(await deskBefore.storage.all("SELECT id FROM changes")).toEqual([]);
    } finally {
      await deskBefore.close();
    }

    // 2. Real import creates clean slugs and rewrites internal links
    const firstOut = runBuiltCli(
      ["import", notionDir, "--db", dbPath, "--as", "human:e2e", "--json"],
      { cwd: workDir, homeDir },
    );
    const firstJson = JSON.parse(firstOut) as {
      change: string;
      created: number;
      updated: number;
      unchanged: number;
      concepts: string[];
      warnings: { code: string }[];
    };
    expect(firstJson.change).toBe("c-1");
    expect(firstJson.created).toBe(2);
    expect(firstJson.updated).toBe(0);
    expect(firstJson.unchanged).toBe(0);
    expect(firstJson.concepts).toEqual(["engineering-wiki", "playbooks/incident-response"]);
    expect(firstJson.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);

    const deskAfterFirst = await openDesk({ path: dbPath });
    try {
      const read = await deskAfterFirst.changes.read({
        ids: ["engineering-wiki", "playbooks/incident-response"],
      });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("engineering-wiki")?.links).toEqual(["playbooks/incident-response"]);
      expect(byId.get("playbooks/incident-response")?.links).toEqual(["engineering-wiki"]);
    } finally {
      await deskAfterFirst.close();
    }

    // 3. Idempotent re-run produces created: 0, updated: 0, unchanged: 2, no change
    const secondOut = runBuiltCli(
      ["import", notionDir, "--db", dbPath, "--as", "human:e2e", "--json"],
      { cwd: workDir, homeDir },
    );
    const secondJson = JSON.parse(secondOut) as {
      change?: string;
      created: number;
      updated: number;
      unchanged: number;
    };
    expect(secondJson.created).toBe(0);
    expect(secondJson.updated).toBe(0);
    expect(secondJson.unchanged).toBe(2);
    expect(secondJson.change).toBeUndefined();

    // 4. Modified file re-run updates only the changed file and bumps version to 2
    await writeFile(
      incidentFile,
      `# Incident Response\n\nUpdated steps. Return to [Wiki](../Engineering%20Wiki%20${id1}.md).\n`,
    );
    const thirdOut = runBuiltCli(
      ["import", notionDir, "--db", dbPath, "--as", "human:e2e", "--json"],
      { cwd: workDir, homeDir },
    );
    const thirdJson = JSON.parse(thirdOut) as {
      change: string;
      created: number;
      updated: number;
      unchanged: number;
    };
    expect(thirdJson.change).toBe("c-2");
    expect(thirdJson.created).toBe(0);
    expect(thirdJson.updated).toBe(1);
    expect(thirdJson.unchanged).toBe(1);

    const deskAfterThird = await openDesk({ path: dbPath });
    try {
      const read = await deskAfterThird.changes.read({
        ids: ["engineering-wiki", "playbooks/incident-response"],
      });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("playbooks/incident-response")?.version).toBe(2);
      expect(byId.get("playbooks/incident-response")?.body).toContain("Updated steps.");
      expect(byId.get("engineering-wiki")?.version).toBe(1);
    } finally {
      await deskAfterThird.close();
    }
  });
});
