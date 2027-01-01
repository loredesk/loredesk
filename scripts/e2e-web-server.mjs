#!/usr/bin/env node
// Isolated Loredesk server launcher for the deterministic `e2e` Web UI suite.
// Spawns a fresh temporary SQLite desk initialized with the saas-engineering
// template on the ephemeral port chosen by `e2e` (`--port <port>`), and cleans
// up the temporary directory on exit. Never touches ~/.loredesk or 127.0.0.1:4173.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliBinScript = join(rootDir, "packages", "cli", "dist", "bin.js");

function parsePort(argv) {
  const idx = argv.indexOf("--port");
  if (idx === -1 || !argv[idx + 1]) {
    throw new Error("Usage: node scripts/e2e-web-server.mjs --port <port>");
  }
  const port = Number(argv[idx + 1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${argv[idx + 1]}`);
  }
  return port;
}

const port = parsePort(process.argv.slice(2));

/** @type {NodeJS.ProcessEnv} */
const cleanEnv = { ...process.env };
delete cleanEnv.LOREDESK_URL;
delete cleanEnv.LOREDESK_DB;
delete cleanEnv.LOREDESK_TOKEN;
delete cleanEnv.LOREDESK_REMOTE_TOKEN;
delete cleanEnv.LOREDESK_AS;
delete cleanEnv.LOREDESK_TEST_POSTGRES_URL;

if (!existsSync(cliBinScript)) {
  const build = spawnSync("pnpm", ["--filter", "loredesk", "build"], {
    cwd: rootDir,
    env: cleanEnv,
    stdio: "inherit",
  });
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }
}

const tmpDir = await mkdtemp(join(tmpdir(), "loredesk-e2e-web-"));
const dbPath = join(tmpDir, "desk.db");
const vaultPath = join(tmpDir, "vault.enc");
const homeDir = join(tmpDir, "home");
await mkdir(homeDir, { recursive: true });

cleanEnv.LOREDESK_VAULT_PATH = vaultPath;
cleanEnv.LOREDESK_VAULT_DISABLE_KEYCHAIN = "1";
cleanEnv.HOME = homeDir;

const init = spawnSync(
  process.execPath,
  [cliBinScript, "init", "--template", "saas-engineering", "--db", dbPath],
  { cwd: tmpDir, env: cleanEnv, stdio: "inherit" },
);
if (init.status !== 0) {
  await rm(tmpDir, { recursive: true, force: true });
  process.exit(init.status ?? 1);
}

// Sleep begin/apply/end require a host-granted sleeper role; REST cannot grant it.
const grantSleeper = spawnSync(
  process.execPath,
  [cliBinScript, "actor", "add", "agent:e2e-sleeper", "--role", "sleeper", "--db", dbPath],
  { cwd: tmpDir, env: cleanEnv, stdio: "inherit" },
);
if (grantSleeper.status !== 0) {
  await rm(tmpDir, { recursive: true, force: true });
  process.exit(grantSleeper.status ?? 1);
}

const server = spawn(
  process.execPath,
  [cliBinScript, "--db", dbPath, "--host", "127.0.0.1", "--port", String(port)],
  { cwd: tmpDir, env: cleanEnv, stdio: "inherit" },
);

let cleaningUp = false;
async function cleanup(code = 0) {
  if (cleaningUp) return;
  cleaningUp = true;
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        try {
          server.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolveExit(undefined);
      }, 3_000);
      server.once("exit", () => {
        clearTimeout(timer);
        resolveExit(undefined);
      });
    });
  }
  await rm(tmpDir, { recursive: true, force: true });
  process.exit(code);
}

process.on("SIGTERM", () => {
  void cleanup(0);
});
process.on("SIGINT", () => {
  void cleanup(0);
});
server.once("exit", (code) => {
  void cleanup(code ?? 0);
});
