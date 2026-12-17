import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SLEEPER_TOOL_CONTRACTS,
  type SleeperToolName,
  type SleeperToolOutput,
  TOOL_CONTRACTS,
  type ToolName,
  type ToolOutput,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect } from "vitest";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");

export interface ToolCallResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

export function parseToolOutput<T extends ToolName>(
  name: T,
  result: ToolCallResult,
): ToolOutput<T> {
  expect(result.isError, `Tool ${name} returned error: ${JSON.stringify(result)}`).not.toBe(true);
  const first = result.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string") {
    throw new Error(`Unexpected tool output: ${JSON.stringify(result)}`);
  }
  return TOOL_CONTRACTS[name].output.parse(JSON.parse(first.text) as unknown) as ToolOutput<T>;
}

export function parseSleeperToolOutput<T extends SleeperToolName>(
  name: T,
  result: ToolCallResult,
): SleeperToolOutput<T> {
  expect(result.isError, `Sleeper tool ${name} returned error: ${JSON.stringify(result)}`).not.toBe(
    true,
  );
  const first = result.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string") {
    throw new Error(`Unexpected sleeper tool output: ${JSON.stringify(result)}`);
  }
  return SLEEPER_TOOL_CONTRACTS[name].output.parse(
    JSON.parse(first.text) as unknown,
  ) as SleeperToolOutput<T>;
}

export function createIsolatedNpxEnv(npmCache: string): NodeJS.ProcessEnv {
  const npxEnv: NodeJS.ProcessEnv = { ...process.env };
  // Remove pnpm-injected npm_config_* vars that emit warnings under npm/npx.
  for (const key of Object.keys(npxEnv)) {
    if (key.startsWith("npm_config_")) delete npxEnv[key];
  }
  npxEnv.npm_config_cache = npmCache;
  npxEnv.npm_config_update_notifier = "false";
  return npxEnv;
}

export interface PackedCli {
  tarball: string;
  tmpRoot: string;
  npmCache: string;
  npxEnv: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

export async function packLoredeskCli(prefix = "loredesk-e2e-pack-"): Promise<PackedCli> {
  const tmpRoot = await mkdtemp(join(tmpdir(), prefix));
  const packDir = join(tmpRoot, "pack");
  const npmCache = join(tmpRoot, "npm-cache");
  await mkdir(packDir, { recursive: true });
  await mkdir(npmCache, { recursive: true });

  try {
    execFileSync("pnpm", ["--filter", "loredesk", "build"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    execFileSync("pnpm", ["--filter", "loredesk", "pack", "--pack-destination", packDir], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    const packedFiles = (await readdir(packDir)).filter((f) => f.endsWith(".tgz"));
    if (packedFiles.length !== 1 || !packedFiles[0]) {
      throw new Error(`Expected 1 packed tarball in ${packDir}, found: ${packedFiles.join(", ")}`);
    }
    const tarball = join(packDir, packedFiles[0]);

    const npxEnv = createIsolatedNpxEnv(npmCache);

    return {
      tarball,
      tmpRoot,
      npmCache,
      npxEnv,
      cleanup: () => rm(tmpRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(tmpRoot, { recursive: true, force: true });
    throw error;
  }
}

export function runNpx(
  tarball: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): string {
  return execFileSync("npx", ["--yes", "--package", tarball, "loredesk", ...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
  });
}

export function runNpxResult(
  tarball: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("npx", ["--yes", "--package", tarball, "loredesk", ...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export interface StartedServer {
  url: string;
  banner: string;
  stop: () => Promise<void>;
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

export async function startPackedServer(
  tarball: string,
  dbPath: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; extraArgs?: string[] },
): Promise<StartedServer> {
  const extraArgs = options.extraArgs ?? [];
  const child: ChildProcess = spawn(
    "npx",
    ["--yes", "--package", tarball, "loredesk", "--db", dbPath, "--port", "0", ...extraArgs],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );

  let childExited = false;
  child.once("exit", () => {
    childExited = true;
  });

  const waitForGroupGone = async (pgid: number, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (childExited && !isProcessGroupAlive(pgid)) {
        return true;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    return childExited && !isProcessGroupAlive(pgid);
  };

  const killGroup = async (): Promise<void> => {
    const pgid = child.pid;
    if (pgid === undefined) {
      if (!childExited) child.kill("SIGTERM");
      return;
    }
    if (childExited && !isProcessGroupAlive(pgid)) return;
    signalProcessGroup(pgid, "SIGTERM");
    const exitedCleanly = await waitForGroupGone(pgid, 10_000);
    if (!exitedCleanly) {
      signalProcessGroup(pgid, "SIGKILL");
      await waitForGroupGone(pgid, 2_000);
    }
  };

  let stdout = "";
  let stderr = "";
  let url: string;
  try {
    url = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(
          new Error(
            `Timed out waiting for server startup.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      }, 20_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
        if (match?.[1] && stdout.includes("Press Ctrl+C to stop.")) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(
          new Error(
            `Server exited early with code ${String(code)}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      });
    });
  } catch (error) {
    await killGroup();
    throw error;
  }

  let stopped = false;
  return {
    url,
    banner: stdout,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await killGroup();
    },
  };
}

export async function connectPackedMcpStdio(
  tarball: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; clientName?: string },
): Promise<{ client: Client; close: () => Promise<void> }> {
  const stdioTransport = new StdioClientTransport({
    command: "npx",
    args: ["--yes", "--package", tarball, "loredesk", "mcp", ...args],
    cwd: options.cwd,
    env: options.env as Record<string, string>,
  });
  const client = new Client({
    name: options.clientName ?? "e2e-mcp-client",
    version: "0.1.0",
  });
  await client.connect(stdioTransport);
  let closed = false;
  return {
    client,
    close: async () => {
      if (closed) return;
      closed = true;
      await client.close();
    },
  };
}
