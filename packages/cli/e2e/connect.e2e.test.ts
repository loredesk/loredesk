import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectSetupResult } from "../src/connect-setup.js";
import { readCodexLoredeskEntry } from "../src/connect-toml.js";
import { packLoredeskCli, runNpxResult } from "./helpers.js";

async function listBackupFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  return entries.filter((name) => name.includes(".loredesk-backup.")).sort();
}

describe("loredesk connect packed CLI e2e", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("runs positional connect for claude-code (--dry-run), claude-desktop (live MCP verify), cursor (--no-verify), and codex (TOML preserve + idempotent)", async () => {
    const packed = await packLoredeskCli("loredesk-e2e-connect-");
    cleanups.push(() => packed.cleanup());

    const rootDir = await mkdtemp(join(tmpdir(), "loredesk-e2e-connect-work-"));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));

    const workDir = join(rootDir, "work");
    const isolatedHome = join(rootDir, "home");
    const isolatedXdg = join(rootDir, "xdg-config");
    const isolatedBin = join(rootDir, "bin");
    await mkdir(workDir, { recursive: true });
    await mkdir(isolatedHome, { recursive: true });
    await mkdir(isolatedXdg, { recursive: true });
    await mkdir(isolatedBin, { recursive: true });

    // Expose only node/npm/npx/sh on PATH so host AI client binaries are never detected.
    await symlink(process.execPath, join(isolatedBin, "node"));
    for (const cmd of ["npx", "npm", "sh"]) {
      for (const dir of (process.env.PATH ?? "").split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, cmd);
        if (existsSync(candidate)) {
          await symlink(candidate, join(isolatedBin, cmd));
          break;
        }
      }
    }

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...packed.npxEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      XDG_CONFIG_HOME: isolatedXdg,
      PATH: isolatedBin,
    };
    delete isolatedEnv.LOREDESK_URL;
    delete isolatedEnv.LOREDESK_TOKEN;
    delete isolatedEnv.LOREDESK_DB;

    const dbPath = join(workDir, "desk.db");
    const absDb = resolve(dbPath);

    // 1. `loredesk connect claude-code --dry-run` -> diff output, no file written, DB untouched
    const dryRes = runNpxResult(
      packed.tarball,
      ["connect", "claude-code", "--dry-run", "--db", dbPath],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(dryRes.status, dryRes.stderr).toBe(0);
    expect(dryRes.stdout).toContain(`+++ ${join(isolatedHome, ".claude.json")}`);
    expect(dryRes.stdout).toContain('"loredesk": {');
    expect(dryRes.stdout).toContain("MCP handshake: skipped (dry-run)");
    expect(existsSync(join(isolatedHome, ".claude.json"))).toBe(false);
    expect(existsSync(dbPath)).toBe(false);

    // 2. `loredesk connect claude-desktop` -> writes config in isolated XDG_CONFIG_HOME and passes live MCP initialize handshake
    const desktopConfigPath = join(isolatedXdg, "Claude", "claude_desktop_config.json");
    const desktopRes = runNpxResult(
      packed.tarball,
      ["connect", "claude-desktop", "--db", dbPath, "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(desktopRes.status, desktopRes.stderr).toBe(0);
    const desktopJson = JSON.parse(desktopRes.stdout) as ConnectSetupResult;
    expect(desktopJson.ok).toBe(true);
    expect(desktopJson.clients).toHaveLength(1);
    expect(desktopJson.clients[0]?.client).toBe("claude-desktop");
    expect(desktopJson.clients[0]?.action).toBe("created");
    expect(desktopJson.clients[0]?.configPath).toBe(desktopConfigPath);
    expect(desktopJson.verification?.status).toBe("ok");
    expect(desktopJson.verification?.transport).toBe("stdio");
    expect(desktopJson.verification?.protocolVersion).toBeTruthy();
    expect(desktopJson.verification?.serverName).toBe("loredesk");

    const desktopParsed = JSON.parse(await readFile(desktopConfigPath, "utf8")) as {
      mcpServers: { loredesk: { command: string; args: string[] } };
    };
    expect(desktopParsed.mcpServers.loredesk).toEqual({
      command: "npx",
      args: ["-y", "loredesk", "mcp", "--as", "agent:claude-desktop", "--db", absDb],
    });

    // Also verify `--config <path>` with `claude-desktop`
    const overrideConfigPath = join(workDir, "override", "claude_desktop_config.json");
    const overrideRes = runNpxResult(
      packed.tarball,
      ["connect", "claude-desktop", "--config", overrideConfigPath, "--db", dbPath, "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(overrideRes.status, overrideRes.stderr).toBe(0);
    const overrideJson = JSON.parse(overrideRes.stdout) as ConnectSetupResult;
    expect(overrideJson.clients[0]?.configPath).toBe(overrideConfigPath);
    expect(overrideJson.verification?.status).toBe("ok");
    expect(existsSync(overrideConfigPath)).toBe(true);

    // 3. `loredesk connect cursor --no-verify` -> writes config and skips handshake verification
    const cursorRes = runNpxResult(
      packed.tarball,
      ["connect", "cursor", "--no-verify", "--db", dbPath, "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(cursorRes.status, cursorRes.stderr).toBe(0);
    const cursorJson = JSON.parse(cursorRes.stdout) as ConnectSetupResult;
    expect(cursorJson.ok).toBe(true);
    expect(cursorJson.clients[0]?.client).toBe("cursor");
    expect(cursorJson.clients[0]?.action).toBe("created");
    expect(cursorJson.verification).toEqual({
      status: "skipped",
      transport: null,
      protocolVersion: null,
      serverName: null,
      serverVersion: null,
      reason: "disabled (--no-verify)",
    });
    expect(existsSync(join(isolatedHome, ".cursor", "mcp.json"))).toBe(true);

    // 4. `loredesk connect codex` -> preserves existing TOML comments/tables, verifies live handshake, idempotent on second run
    const codexDir = join(isolatedHome, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    const origCodex = [
      "# Codex personal config",
      'model = "o3"',
      "",
      "# Existing server",
      "[mcp_servers.docs]",
      'command = "docs-mcp"',
      'args = ["--stdio"]',
      "",
    ].join("\n");
    await writeFile(codexPath, origCodex, "utf8");

    const codexFirst = runNpxResult(
      packed.tarball,
      ["connect", "codex", "--db", dbPath, "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(codexFirst.status, codexFirst.stderr).toBe(0);
    const codexFirstJson = JSON.parse(codexFirst.stdout) as ConnectSetupResult;
    expect(codexFirstJson.ok).toBe(true);
    expect(codexFirstJson.clients[0]?.action).toBe("updated");
    expect(codexFirstJson.clients[0]?.backupPath).not.toBeNull();
    expect(codexFirstJson.verification?.status).toBe("ok");
    expect(codexFirstJson.verification?.transport).toBe("stdio");

    const codexAfter = await readFile(codexPath, "utf8");
    expect(codexAfter.startsWith(origCodex)).toBe(true);
    expect(readCodexLoredeskEntry(codexAfter)).toEqual({
      command: "npx",
      args: ["-y", "loredesk", "mcp", "--as", "agent:codex", "--db", absDb],
      extraKeys: [],
    });

    const backupsAfterFirst = await listBackupFiles(codexDir);
    expect(backupsAfterFirst).toHaveLength(1);

    // Idempotent second run: unchanged and NO additional backup
    const codexSecond = runNpxResult(
      packed.tarball,
      ["connect", "codex", "--db", dbPath, "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(codexSecond.status, codexSecond.stderr).toBe(0);
    const codexSecondJson = JSON.parse(codexSecond.stdout) as ConnectSetupResult;
    expect(codexSecondJson.ok).toBe(true);
    expect(codexSecondJson.clients[0]?.action).toBe("unchanged");
    expect(codexSecondJson.clients[0]?.changed).toBe(false);
    expect(codexSecondJson.clients[0]?.backupPath).toBeNull();
    expect(codexSecondJson.verification?.status).toBe("ok");
    expect(await listBackupFiles(codexDir)).toEqual(backupsAfterFirst);
  });
});
