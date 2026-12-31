import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { openDesk } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function execCli(
  argv: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    env: { ...process.env, ...env },
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe("loredesk git-sync CLI", () => {
  it("configures, reports status without leaking token, runs mirror sync, and disables", async () => {
    const workDir = await makeTempDir("loredesk-cli-gitsync-");
    const dbPath = join(workDir, "lore.db");
    const bareDir = join(workDir, "mirror.git");
    await execFileAsync("git", ["init", "--bare", "-b", "main", bareDir]);

    const desk = await openDesk({ path: dbPath });
    await desk.changes.write("human:local", {
      id: "kb/cli-test",
      type: "Note",
      title: "CLI Test",
      body: "Mirrored via CLI.",
    });
    await desk.close();

    const secretToken = "ghp_cliSecretTokenNeverPrinted_424242";
    const cfg = await execCli([
      "git-sync",
      "configure",
      "--db",
      dbPath,
      "--remote",
      bareDir,
      "--branch",
      "main",
      "--subdir",
      "bundle",
      "--token",
      secretToken,
      "--allow-local",
      "--enable",
      "--json",
    ]);
    expect(cfg.code).toBe(0);
    expect(cfg.stdout).not.toContain(secretToken);
    const cfgJson = JSON.parse(cfg.stdout) as {
      enabled: boolean;
      has_auth_token: boolean;
      subdir: string;
    };
    expect(cfgJson.enabled).toBe(true);
    expect(cfgJson.has_auth_token).toBe(true);
    expect(cfgJson.subdir).toBe("bundle");

    const status = await execCli(["git-sync", "status", "--db", dbPath]);
    expect(status.code).toBe(0);
    expect(status.stdout).not.toContain(secretToken);
    expect(status.stdout).toContain("Auth token:    configured");

    const run1 = await execCli(["git-sync", "run", "--db", dbPath, "--json"]);
    expect(run1.code).toBe(0);
    const run1Json = JSON.parse(run1.stdout) as { status: string; commit_sha: string | null };
    expect(run1Json.status).toBe("ok");
    expect(run1Json.commit_sha).toMatch(/^[0-9a-f]{40}$/);

    const checkoutDir = join(workDir, "checkout");
    await execFileAsync("git", ["clone", "--branch", "main", bareDir, checkoutDir]);
    expect(existsSync(join(checkoutDir, "bundle/kb/cli-test.md"))).toBe(true);

    const run2 = await execCli(["git-sync", "run", "--db", dbPath, "--json"]);
    expect(run2.code).toBe(0);
    const run2Json = JSON.parse(run2.stdout) as { status: string };
    expect(run2Json.status).toBe("noop");

    const disabled = await execCli(["git-sync", "disable", "--db", dbPath, "--json"]);
    expect(disabled.code).toBe(0);
    const disabledJson = JSON.parse(disabled.stdout) as {
      enabled: boolean;
      has_auth_token: boolean;
    };
    expect(disabledJson.enabled).toBe(false);
    expect(disabledJson.has_auth_token).toBe(false);
  });
});
