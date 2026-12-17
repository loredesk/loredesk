import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_CONTRACTS } from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseToolOutput, REPO_ROOT, type ToolCallResult } from "./helpers.js";

function buildCleanEnv(
  homeDir: string,
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("LOREDESK_")) continue;
    env[key] = value;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

async function connectMcpbServer(
  entryPath: string,
  options: { cwd: string; env: Record<string, string> },
): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath],
    cwd: options.cwd,
    env: options.env,
  });
  const client = new Client({
    name: "mcpb-e2e-client",
    version: "0.1.0",
  });
  await client.connect(transport);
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

describe("Claude Desktop .mcpb bundle e2e", () => {
  let cliVersion = "";
  let unpackRoot = "";
  let entryPath = "";
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    const cliPkg = JSON.parse(
      await readFile(join(REPO_ROOT, "packages/cli/package.json"), "utf8"),
    ) as { version: string };
    cliVersion = cliPkg.version;

    execFileSync("pnpm", ["--filter", "loredesk", "build"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });

    const buildEnv: NodeJS.ProcessEnv = { ...process.env, MCPB_SKIP_BUILD: "1" };
    for (const key of Object.keys(buildEnv)) {
      if (key.startsWith("npm_config_")) delete buildEnv[key];
    }
    execFileSync(process.execPath, [join(REPO_ROOT, "scripts/build-mcpb.mjs")], {
      cwd: REPO_ROOT,
      env: buildEnv,
      stdio: "pipe",
    });

    const bundlePath = join(REPO_ROOT, "mcpb/dist", `loredesk-${cliVersion}.mcpb`);
    expect(existsSync(bundlePath)).toBe(true);

    unpackRoot = await mkdtemp(join(tmpdir(), "loredesk-mcpb-unpack-"));
    execFileSync("unzip", ["-q", bundlePath, "-d", unpackRoot], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });

    entryPath = join(unpackRoot, "server/mcpb-entry.mjs");
    expect(existsSync(entryPath)).toBe(true);
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    if (unpackRoot) {
      await rm(unpackRoot, { recursive: true, force: true });
    }
  });

  it("starts with manifest default env values, creates missing DB parent dirs, and serves MCP tools", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const expectedDir = join(tmpHome, ".loredesk");
    const expectedDb = join(expectedDir, "lore.db");
    expect(existsSync(expectedDir)).toBe(false);

    const { client, close } = await connectMcpbServer(entryPath, {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: expectedDb,
        LOREDESK_AS: "agent:assistant",
      }),
    });
    cleanups.push(close);

    expect(client.getServerVersion()?.version).toBe(cliVersion);

    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("orient");
    for (const contractName of Object.keys(TOOL_CONTRACTS)) {
      expect(toolNames).toContain(contractName);
    }

    const orientOut = parseToolOutput(
      "orient",
      (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(orientOut.actor).toBe("agent:assistant");

    expect((await stat(expectedDir)).isDirectory()).toBe(true);
    expect((await stat(expectedDb)).isFile()).toBe(true);
  });

  it("falls back to default DB path and actor when LOREDESK_DB and LOREDESK_AS are unset", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-unset-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-unset-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const expectedDb = join(tmpHome, ".loredesk", "lore.db");
    expect(existsSync(expectedDb)).toBe(false);

    const { client, close } = await connectMcpbServer(entryPath, {
      cwd: workDir,
      env: buildCleanEnv(tmpHome),
    });
    cleanups.push(close);

    expect(client.getServerVersion()?.version).toBe(cliVersion);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("orient");

    const orientOut = parseToolOutput(
      "orient",
      (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(orientOut.actor).toBe("agent:assistant");
    expect((await stat(expectedDb)).isFile()).toBe(true);
  });

  it("falls back to defaults when env values contain literal unsubstituted user_config placeholders", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-placeholder-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-placeholder-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const expectedDb = join(tmpHome, ".loredesk", "lore.db");
    expect(existsSync(expectedDb)).toBe(false);

    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal MCPB placeholder fallback
    const rawDbPlaceholder = "${user_config.db_path}";
    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal MCPB placeholder fallback
    const rawActorPlaceholder = "${user_config.actor}";

    const { client, close } = await connectMcpbServer(entryPath, {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: rawDbPlaceholder,
        LOREDESK_AS: rawActorPlaceholder,
      }),
    });
    cleanups.push(close);

    expect(client.getServerVersion()?.version).toBe(cliVersion);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("orient");

    const orientOut = parseToolOutput(
      "orient",
      (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(orientOut.actor).toBe("agent:assistant");
    expect((await stat(expectedDb)).isFile()).toBe(true);
    expect(existsSync(join(workDir, rawDbPlaceholder))).toBe(false);
  });

  it("expands a literal HOME placeholder in LOREDESK_DB instead of creating a literal directory in cwd", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-home-placeholder-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-home-placeholder-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const expectedDb = join(tmpHome, ".loredesk", "lore.db");
    expect(existsSync(expectedDb)).toBe(false);

    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal HOME placeholder expansion
    const literalHomeDir = "${HOME}";
    const rawDbPath = `${literalHomeDir}/.loredesk/lore.db`;

    const { client, close } = await connectMcpbServer(entryPath, {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: rawDbPath,
        LOREDESK_AS: "agent:assistant",
      }),
    });
    cleanups.push(close);

    expect(client.getServerVersion()?.version).toBe(cliVersion);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("orient");

    const orientOut = parseToolOutput(
      "orient",
      (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(orientOut.actor).toBe("agent:assistant");
    expect((await stat(expectedDb)).isFile()).toBe(true);
    expect(existsSync(join(workDir, literalHomeDir))).toBe(false);
  });

  it("packs a 512x512 icon.png and declares linux in manifest compatibility.platforms", async () => {
    const iconBytes = await readFile(join(unpackRoot, "icon.png"));
    expect(iconBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(iconBytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(iconBytes.readUInt32BE(16)).toBe(512);
    expect(iconBytes.readUInt32BE(20)).toBe(512);

    const manifest = JSON.parse(await readFile(join(unpackRoot, "manifest.json"), "utf8")) as {
      compatibility?: { platforms?: string[] };
    };
    expect(manifest.compatibility?.platforms).toContain("linux");
  });

  for (const [label, prefix] of [
    ["$HOME/...", "$HOME"],
    ["%USERPROFILE%/...", "%USERPROFILE%"],
  ] as const) {
    it(`expands ${label} in LOREDESK_DB to the home directory`, async () => {
      const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-expand-home-"));
      cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
      const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-expand-cwd-"));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const expectedDb = join(tmpHome, ".loredesk", "lore.db");
      expect(existsSync(expectedDb)).toBe(false);

      const rawDbPath = `${prefix}/.loredesk/lore.db`;
      const { client, close } = await connectMcpbServer(entryPath, {
        cwd: workDir,
        env: buildCleanEnv(tmpHome, {
          LOREDESK_DB: rawDbPath,
          LOREDESK_AS: "agent:assistant",
        }),
      });
      cleanups.push(close);

      expect(client.getServerVersion()?.version).toBe(cliVersion);
      const orientOut = parseToolOutput(
        "orient",
        (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
      );
      expect(orientOut.actor).toBe("agent:assistant");
      expect((await stat(expectedDb)).isFile()).toBe(true);
      expect(existsSync(join(workDir, prefix))).toBe(false);
    });
  }

  it("exits with a friendly error when LOREDESK_DB starts with '-'", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-dash-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-dash-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const result = spawnSync(process.execPath, [entryPath], {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: "-bad.db",
        LOREDESK_AS: "agent:assistant",
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("database path '-bad.db' starts with '-'");
    expect(result.stderr).toContain("use an absolute path instead");
    expect(result.stderr.toLowerCase()).not.toContain("ambiguous");
  });

  it("exits with a friendly error without a stack trace when DB parent path is an existing file", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-file-parent-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-file-parent-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const blockingFile = join(workDir, "not-a-dir");
    await writeFile(blockingFile, "occupied", "utf8");
    const badDbPath = join(blockingFile, "lore.db");

    const result = spawnSync(process.execPath, [entryPath], {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: badDbPath,
        LOREDESK_AS: "agent:assistant",
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot create the parent directory of database");
    expect(result.stderr).toContain(`'${blockingFile}' exists and is not a directory`);
    expect(result.stderr).not.toContain("at async");
  });

  it("names the actual blocking file ancestor when DB parent has nested non-existent segments under a file", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-nested-file-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-nested-file-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const blockingFile = join(workDir, "afile");
    await writeFile(blockingFile, "occupied", "utf8");
    const nestedParent = join(blockingFile, "nested");
    const badDbPath = join(nestedParent, "n.db");

    const result = spawnSync(process.execPath, [entryPath], {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: badDbPath,
        LOREDESK_AS: "agent:assistant",
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(`'${blockingFile}' exists and is not a directory`);
    expect(result.stderr).not.toContain(`'${nestedParent}' exists and is not a directory`);
    expect(result.stderr).not.toContain("at async");
  });

  for (const [label, rawValue] of [
    ["bare ~", "~"],
    ["~/", "~/"],
    ["bare $HOME", "$HOME"],
    ["$HOME/", "$HOME/"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal HOME placeholder expansion
    ["bare ${HOME}", "${HOME}"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal HOME placeholder expansion
    ["${HOME}/", "${HOME}/"],
    ["bare %USERPROFILE%", "%USERPROFILE%"],
    ["lowercase %userprofile%/", "%userprofile%/"],
  ] as const) {
    it(`maps ${label} in LOREDESK_DB to ~/.loredesk/lore.db`, async () => {
      const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-bare-home-"));
      cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
      const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-bare-cwd-"));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const expectedDb = join(tmpHome, ".loredesk", "lore.db");
      expect(existsSync(expectedDb)).toBe(false);

      const { client, close } = await connectMcpbServer(entryPath, {
        cwd: workDir,
        env: buildCleanEnv(tmpHome, {
          LOREDESK_DB: rawValue,
          LOREDESK_AS: "agent:assistant",
        }),
      });
      cleanups.push(close);

      const orientOut = parseToolOutput(
        "orient",
        (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
      );
      expect(orientOut.actor).toBe("agent:assistant");
      expect((await stat(expectedDb)).isFile()).toBe(true);
    });
  }

  it("exits with a friendly one-line error when LOREDESK_DB points to an existing directory", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "loredesk-mcpb-dir-home-"));
    cleanups.push(() => rm(tmpHome, { recursive: true, force: true }));
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-mcpb-dir-cwd-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const result = spawnSync(process.execPath, [entryPath], {
      cwd: workDir,
      env: buildCleanEnv(tmpHome, {
        LOREDESK_DB: workDir,
        LOREDESK_AS: "agent:assistant",
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(`database path '${workDir}' is an existing directory`);
    expect(result.stderr).not.toContain("unable to open database file");
  });
});
