import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDesk } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_BIN = join(REPO_ROOT, "packages/cli/dist/bin.js");
const ACTION_SCRIPT = join(REPO_ROOT, "action/run.mjs");
const MINIMAL_FIXTURE = join(REPO_ROOT, "fixtures/okf/minimal");

function ensureCliBuilt(): void {
  if (!existsSync(CLI_BIN)) {
    execFileSync("pnpm", ["--filter", "loredesk", "build"], { cwd: REPO_ROOT, stdio: "inherit" });
  }
}

function parseGithubOutput(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    result[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return result;
}

function runAction(
  envOverrides: Record<string, string | undefined>,
  extraArgs: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("INPUT_") || key.startsWith("LOREDESK_")) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const res = spawnSync(process.execPath, [ACTION_SCRIPT, ...extraArgs], {
    cwd: env.GITHUB_WORKSPACE ?? REPO_ROOT,
    env,
    encoding: "utf8",
    shell: false,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("GitHub Action OKF import/export e2e", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("imports a repo Markdown folder as one revertible change, reverts it, re-imports, and exports an OKF bundle", async () => {
    ensureCliBuilt();

    const tempRoot = await mkdtemp(join(tmpdir(), "loredesk-gh-action-e2e-"));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));

    const sampleRepo = join(tempRoot, "sample-repo");
    const docsDir = join(sampleRepo, "docs");
    await mkdir(docsDir, { recursive: true });
    await cp(MINIMAL_FIXTURE, docsDir, { recursive: true });

    // 1. Import via action/run.mjs with loredesk-version=local
    const importOutFile = join(tempRoot, "gh-output-import.txt");
    await writeFile(importOutFile, "", "utf8");

    const importRes = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      GITHUB_OUTPUT: importOutFile,
      INPUT_MODE: "import",
      INPUT_PATH: "docs",
      INPUT_DB: "lore.db",
      INPUT_FROM: "okf",
      INPUT_ON_EXISTING: "skip",
      INPUT_ACTOR: "agent:ci",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(importRes.status, `stdout:\n${importRes.stdout}\nstderr:\n${importRes.stderr}`).toBe(0);

    const importOutputs = parseGithubOutput(await readFile(importOutFile, "utf8"));
    expect(importOutputs.change).toMatch(/^c-\d+$/);
    expect(importOutputs.concepts).toBe("2");
    expect(importOutputs.created).toBe("2");
    expect(importOutputs.updated).toBe("0");
    expect(Number(importOutputs.skipped)).toBeGreaterThanOrEqual(0);
    expect(importOutputs.files).toBe("");

    // Verify the import created exactly one change of kind "import" in lore.db
    const dbPath = join(sampleRepo, "lore.db");
    expect(existsSync(dbPath)).toBe(true);

    const deskAfterImport = await openDesk({ path: dbPath });
    try {
      const changes = await deskAfterImport.changes.listChanges({ limit: 50 });
      expect(changes).toHaveLength(1);
      expect(changes[0]?.kind).toBe("import");
      expect(changes[0]?.actor).toBe("agent:ci");
      expect(changes[0]?.id).toBe(importOutputs.change);

      const liveConcepts = await deskAfterImport.changes.listConcepts({});
      expect(liveConcepts.map((c) => c.id).sort()).toEqual(["company/pricing", "overview"]);
    } finally {
      await deskAfterImport.close();
    }

    // 2. Revert the single import change and confirm concepts are gone
    const revertRes = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        "revert",
        importOutputs.change as string,
        "--db=./lore.db",
        "--as=human:ci",
        "--json",
      ],
      {
        cwd: sampleRepo,
        encoding: "utf8",
        shell: false,
      },
    );
    expect(revertRes.status, `stderr:\n${revertRes.stderr}`).toBe(0);

    const deskAfterRevert = await openDesk({ path: dbPath });
    try {
      const liveConcepts = await deskAfterRevert.changes.listConcepts({});
      expect(liveConcepts).toEqual([]);
    } finally {
      await deskAfterRevert.close();
    }

    // 3. Re-import via the action
    const reimportOutFile = join(tempRoot, "gh-output-reimport.txt");
    await writeFile(reimportOutFile, "", "utf8");

    const reimportRes = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      GITHUB_OUTPUT: reimportOutFile,
      INPUT_MODE: "import",
      INPUT_PATH: "docs",
      INPUT_DB: "lore.db",
      INPUT_ACTOR: "agent:ci",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(reimportRes.status, `stderr:\n${reimportRes.stderr}`).toBe(0);
    const reimportOutputs = parseGithubOutput(await readFile(reimportOutFile, "utf8"));
    expect(reimportOutputs.change).toMatch(/^c-\d+$/);
    expect(reimportOutputs.concepts).toBe("2");
    expect(reimportOutputs.created).toBe("2");

    // 4. Idempotent repeat import with on-existing=skip produces empty change id
    const noopOutFile = join(tempRoot, "gh-output-noop.txt");
    await writeFile(noopOutFile, "", "utf8");

    const noopRes = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      GITHUB_OUTPUT: noopOutFile,
      INPUT_MODE: "import",
      INPUT_PATH: "docs",
      INPUT_DB: "lore.db",
      INPUT_ON_EXISTING: "skip",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(noopRes.status, `stderr:\n${noopRes.stderr}`).toBe(0);
    const noopOutputs = parseGithubOutput(await readFile(noopOutFile, "utf8"));
    expect(noopOutputs.change).toBe("");
    expect(noopOutputs.created).toBe("0");
    expect(noopOutputs.updated).toBe("0");

    // 5. Export the desk to "okf" via action/run.mjs
    const exportOutFile = join(tempRoot, "gh-output-export.txt");
    await writeFile(exportOutFile, "", "utf8");

    const exportRes = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      GITHUB_OUTPUT: exportOutFile,
      INPUT_MODE: "export",
      INPUT_PATH: "okf",
      INPUT_DB: "lore.db",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(exportRes.status, `stdout:\n${exportRes.stdout}\nstderr:\n${exportRes.stderr}`).toBe(0);

    const exportOutputs = parseGithubOutput(await readFile(exportOutFile, "utf8"));
    expect(exportOutputs.change).toBe("");
    expect(exportOutputs.concepts).toBe("2");
    expect(exportOutputs.files).toBe("4");

    const exportedDir = join(sampleRepo, "okf");
    expect(existsSync(join(exportedDir, "index.md"))).toBe(true);
    expect(existsSync(join(exportedDir, "log.md"))).toBe(true);
    expect(existsSync(join(exportedDir, "overview.md"))).toBe(true);
    expect(existsSync(join(exportedDir, "company", "pricing.md"))).toBe(true);

    const indexMd = await readFile(join(exportedDir, "index.md"), "utf8");
    expect(indexMd).toContain("company/pricing.md");
    expect(indexMd).toContain("overview.md");
  });

  it("blocks shell/flag/path injection attempts and handles dash-prefixed workspace folders safely", async () => {
    ensureCliBuilt();

    const tempRoot = await mkdtemp(join(tmpdir(), "loredesk-gh-action-sec-"));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));

    const sampleRepo = join(tempRoot, "sample-repo");
    await mkdir(sampleRepo, { recursive: true });

    // Malicious shell-metacharacter paths are treated literally (no shell execution)
    for (const payload of ["$(touch pwned)", "; touch pwned", "`touch pwned`"]) {
      const res = runAction({
        GITHUB_ACTION_PATH: REPO_ROOT,
        GITHUB_WORKSPACE: sampleRepo,
        INPUT_MODE: "import",
        INPUT_PATH: payload,
        INPUT_DB: "lore.db",
        INPUT_LOREDESK_VERSION: "local",
      });
      expect(res.status).not.toBe(0);
      expect(existsSync(join(sampleRepo, "pwned"))).toBe(false);
    }

    // Mode injection
    const badMode = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      INPUT_MODE: "import; touch pwned-mode",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(badMode.status).toBe(1);
    expect(badMode.stderr).toContain("mode");
    expect(existsSync(join(sampleRepo, "pwned-mode"))).toBe(false);

    // Path traversal outside GITHUB_WORKSPACE
    const traversal = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      INPUT_MODE: "import",
      INPUT_PATH: "../outside",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(traversal.status).toBe(1);
    expect(traversal.stderr).toContain("outside GITHUB_WORKSPACE");

    // Flag injection via leading '-'
    const flagInjection = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      INPUT_MODE: "import",
      INPUT_PATH: "--help",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(flagInjection.status).toBe(1);
    expect(flagInjection.stderr).toContain("must not start with '-'");

    // Version injection caught by --preflight before any install step could run
    const versionInjection = runAction(
      {
        GITHUB_ACTION_PATH: REPO_ROOT,
        GITHUB_WORKSPACE: sampleRepo,
        INPUT_MODE: "import",
        INPUT_LOREDESK_VERSION: "latest; touch pwned-ver",
      },
      ["--preflight"],
    );
    expect(versionInjection.status).toBe(1);
    expect(versionInjection.stderr).toContain("loredesk-version");
    expect(existsSync(join(sampleRepo, "pwned-ver"))).toBe(false);

    // Legitimate dash-prefixed folder referenced as "./-notes" works without being parsed as a flag
    const dashDir = join(sampleRepo, "-notes");
    await mkdir(dashDir, { recursive: true });
    await writeFile(
      join(dashDir, "hello.md"),
      "---\ntype: Note\ntitle: Hello\n---\n\nDash folder test.\n",
      "utf8",
    );
    const outFile = join(tempRoot, "gh-output-dash.txt");
    await writeFile(outFile, "", "utf8");

    const dashRes = runAction({
      GITHUB_ACTION_PATH: REPO_ROOT,
      GITHUB_WORKSPACE: sampleRepo,
      GITHUB_OUTPUT: outFile,
      INPUT_MODE: "import",
      INPUT_PATH: "./-notes",
      INPUT_DB: "dash/lore.db",
      INPUT_LOREDESK_VERSION: "local",
    });
    expect(dashRes.status, `stderr:\n${dashRes.stderr}`).toBe(0);
    const dashOutputs = parseGithubOutput(await readFile(outFile, "utf8"));
    expect(dashOutputs.concepts).toBe("1");
    expect(dashOutputs.created).toBe("1");
    expect(existsSync(join(sampleRepo, "dash", "lore.db"))).toBe(true);
  });
});
