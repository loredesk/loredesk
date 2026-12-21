#!/usr/bin/env node
// Packed CLI smoke test: packs `packages/cli` with `npm pack`, installs the tarball
// into a clean temp directory outside the workspace, and exercises CLI + MCP stdio.
//
// Usage: node scripts/ci-pack-smoke.mjs

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPackageDir = join(rootDir, "packages", "cli");

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, label?: string }} options
 * @returns {{ stdout: string, stderr: string }}
 */
function runChecked(command, args, options) {
  const label = options.label ?? `${command} ${args.join(" ")}`;
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `${label} exited with code ${String(res.status)}\n--- stdout ---\n${res.stdout ?? ""}\n--- stderr ---\n${res.stderr ?? ""}`,
    );
  }
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/**
 * Strips pnpm-injected npm_config_* vars so npm commands run cleanly.
 * @returns {NodeJS.ProcessEnv}
 */
function buildCleanNpmEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("npm_config_")) {
      delete env[key];
    }
  }
  env.npm_config_update_notifier = "false";
  return env;
}

/**
 * Builds a clean child environment with Loredesk overrides removed.
 * @returns {NodeJS.ProcessEnv}
 */
function buildCleanCliEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  delete env.LOREDESK_URL;
  delete env.LOREDESK_DB;
  delete env.LOREDESK_TOKEN;
  delete env.LOREDESK_AS;
  delete env.LOREDESK_VAULT_PATH;
  return env;
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function terminateChild(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exited = new Promise((resolveExit) => {
    child.once("exit", () => resolveExit(undefined));
  });

  try {
    child.stdin?.end();
  } catch {
    // Ignore stdin close errors if already destroyed.
  }

  let timer;
  const wait = (ms) =>
    new Promise((resolveWait) => {
      timer = setTimeout(() => resolveWait("timeout"), ms);
    });

  // Give stdin EOF a brief moment to trigger clean shutdown before sending SIGTERM.
  const eofResult = await Promise.race([exited.then(() => "exited"), wait(1_000)]);
  clearTimeout(timer);
  if (eofResult === "exited") {
    return;
  }

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }

  const termResult = await Promise.race([exited.then(() => "exited"), wait(timeoutMs)]);
  clearTimeout(timer);
  if (termResult === "exited") {
    return;
  }

  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }

  const killResult = await Promise.race([exited.then(() => "exited"), wait(2_000)]);
  clearTimeout(timer);
  if (killResult !== "exited") {
    child.unref();
  }
}

/**
 * @param {string} cliBin
 * @param {string} dbPath
 * @param {string} workDir
 * @param {NodeJS.ProcessEnv} cliEnv
 * @param {string} expectedVersion
 */
async function verifyMcpInitialize(cliBin, dbPath, workDir, cliEnv, expectedVersion) {
  const child = spawn(cliBin, ["mcp", "--db", dbPath, "--as", "agent:smoke"], {
    cwd: workDir,
    env: cliEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  let stderrOutput = "";

  try {
    const response = await new Promise((resolveResp, rejectResp) => {
      const timeout = setTimeout(() => {
        rejectResp(
          new Error(
            `Timed out after 15s waiting for MCP initialize response.\n--- stdout ---\n${stdoutBuffer}\n--- stderr ---\n${stderrOutput}`,
          ),
        );
      }, 15_000);

      const cleanupListeners = () => {
        clearTimeout(timeout);
        child.stdout?.removeListener("data", onStdout);
        child.stderr?.removeListener("data", onStderr);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
      };

      /** @param {Buffer} chunk */
      const onStdout = (chunk) => {
        stdoutBuffer += chunk.toString("utf8");
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (parsed && typeof parsed === "object" && parsed.id === 1) {
            cleanupListeners();
            resolveResp(parsed);
            return;
          }
        }
      };

      /** @param {Buffer} chunk */
      const onStderr = (chunk) => {
        stderrOutput += chunk.toString("utf8");
      };

      /** @param {Error} err */
      const onError = (err) => {
        cleanupListeners();
        rejectResp(new Error(`Failed to spawn MCP server: ${err.message}`));
      };

      /** @param {number | null} code @param {NodeJS.Signals | null} signal */
      const onExit = (code, signal) => {
        cleanupListeners();
        rejectResp(
          new Error(
            `MCP server exited early (code=${String(code)}, signal=${String(signal)}).\n--- stdout ---\n${stdoutBuffer}\n--- stderr ---\n${stderrOutput}`,
          ),
        );
      };

      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);
      child.once("error", onError);
      child.once("exit", onExit);

      const request = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: {
            name: "loredesk-ci-pack-smoke",
            version: "1.0.0",
          },
        },
      };
      child.stdin?.write(`${JSON.stringify(request)}\n`);
    });

    const serverInfo = response?.result?.serverInfo;
    assert.equal(
      serverInfo?.name,
      "loredesk",
      `Expected MCP serverInfo.name === "loredesk", got: ${JSON.stringify(response)}`,
    );
    assert.equal(
      serverInfo?.version,
      expectedVersion,
      `Expected MCP serverInfo.version === ${JSON.stringify(expectedVersion)}, got: ${JSON.stringify(response)}`,
    );
  } finally {
    await terminateChild(child);
  }
}

async function main() {
  const cliPkg = JSON.parse(await readFile(join(cliPackageDir, "package.json"), "utf8"));
  const cliVersion = cliPkg.version;
  assert.equal(
    typeof cliVersion === "string" && cliVersion.length > 0,
    true,
    "packages/cli/package.json must have a non-empty version",
  );

  if (process.env.LOREDESK_PACK_SMOKE_SKIP_BUILD !== "1") {
    console.log("pack-smoke: building loredesk CLI package...");
    runChecked("pnpm", ["--filter", "loredesk", "build"], {
      cwd: rootDir,
      env: process.env,
    });
  } else {
    console.log("pack-smoke: skipping build (LOREDESK_PACK_SMOKE_SKIP_BUILD=1)");
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), "loredesk-pack-smoke-"));
  const packDir = join(tmpRoot, "pack");
  const installDir = join(tmpRoot, "install");
  const workDir = join(tmpRoot, "work");

  try {
    await mkdir(packDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    const npmEnv = buildCleanNpmEnv();

    console.log("pack-smoke: packing packages/cli...");
    const packResult = runChecked("npm", ["pack", "--json", "--pack-destination", packDir], {
      cwd: cliPackageDir,
      env: npmEnv,
    });

    let tarballName = null;
    try {
      const parsed = JSON.parse(packResult.stdout);
      if (Array.isArray(parsed) && typeof parsed[0]?.filename === "string") {
        tarballName = parsed[0].filename;
      }
    } catch {
      // Fallback to directory scan below if prepack emitted non-JSON output.
    }

    if (!tarballName) {
      const entries = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
      assert.equal(
        entries.length,
        1,
        `Expected 1 tarball in ${packDir}, found: ${entries.join(", ")}`,
      );
      tarballName = entries[0];
    }

    const tarballPath = join(packDir, tarballName);
    const tarballStat = await stat(tarballPath);
    assert.ok(tarballStat.size > 0, `Expected non-empty tarball at ${tarballPath}`);

    console.log(`pack-smoke: installing ${tarballName} into isolated temp directory...`);
    runChecked("npm", ["init", "-y"], {
      cwd: installDir,
      env: npmEnv,
    });
    runChecked("npm", ["install", "--no-audit", "--no-fund", tarballPath], {
      cwd: installDir,
      env: npmEnv,
    });

    const cliBin = join(
      installDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "loredesk.cmd" : "loredesk",
    );
    const cliEnv = buildCleanCliEnv();
    const dbPath = join(workDir, "smoke.db");

    // (a) loredesk --version
    console.log("pack-smoke: checking --version...");
    const versionOut = runChecked(cliBin, ["--version"], {
      cwd: workDir,
      env: cliEnv,
      label: "loredesk --version",
    });
    assert.ok(
      versionOut.stdout.includes(cliVersion),
      `Expected --version output to include ${JSON.stringify(cliVersion)}, got: ${JSON.stringify(versionOut.stdout)}`,
    );

    // (b) loredesk init --template saas-engineering --db <dbPath>
    console.log("pack-smoke: initializing saas-engineering desk...");
    runChecked(cliBin, ["init", "--template", "saas-engineering", "--db", dbPath], {
      cwd: workDir,
      env: cliEnv,
      label: "loredesk init",
    });
    const dbStat = await stat(dbPath);
    assert.ok(dbStat.size > 0, `Expected initialized DB at ${dbPath} with size > 0`);

    // (c) loredesk tasks + loredesk task handoff (saas-engineering seeds human:cto)
    console.log("pack-smoke: listing tasks and running task handoff...");
    const tasksOut = runChecked(cliBin, ["tasks", "--db", dbPath, "--as", "human:cto", "--json"], {
      cwd: workDir,
      env: cliEnv,
      label: "loredesk tasks",
    });
    const tasksJson = JSON.parse(tasksOut.stdout);
    assert.ok(
      Array.isArray(tasksJson.tasks) && tasksJson.tasks.length > 0,
      `Expected non-empty tasks array, got: ${tasksOut.stdout}`,
    );
    const firstTaskId = tasksJson.tasks[0]?.id;
    assert.equal(
      typeof firstTaskId === "string" && firstTaskId.length > 0,
      true,
      `Expected first task to have a non-empty id, got: ${JSON.stringify(tasksJson.tasks[0])}`,
    );

    const handoffOut = runChecked(
      cliBin,
      [
        "task",
        "handoff",
        firstTaskId,
        "--to",
        "agent:smoke",
        "--db",
        dbPath,
        "--as",
        "human:cto",
        "--json",
      ],
      {
        cwd: workDir,
        env: cliEnv,
        label: "loredesk task handoff",
      },
    );
    const handoffJson = JSON.parse(handoffOut.stdout);
    assert.ok(
      handoffJson && typeof handoffJson === "object",
      `Expected valid JSON object from task handoff, got: ${handoffOut.stdout}`,
    );
    assert.equal(handoffJson.id, firstTaskId);
    assert.equal(handoffJson.lease_owner, "agent:smoke");

    // (d) loredesk mcp initialize handshake
    console.log("pack-smoke: verifying MCP stdio initialize handshake...");
    await verifyMcpInitialize(cliBin, dbPath, workDir, cliEnv, cliVersion);

    console.log(
      `pack-smoke: ok (v${cliVersion}) — tarball install, --version, init, tasks, handoff (${firstTaskId}), MCP initialize`,
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(
    `pack-smoke: failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
  process.exit(1);
});
