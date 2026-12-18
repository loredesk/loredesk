import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = join(ROOT_DIR, "packages/cli/dist/bin.js");

const EXAMPLES = {
  "vercel-ai-sdk": {
    dir: "examples/vercel-ai-sdk",
    requiredFiles: [
      "package.json",
      "tsconfig.json",
      ".gitignore",
      "README.md",
      "src/config.ts",
      "src/agent.ts",
      "src/smoke.ts",
    ],
    sourceFiles: ["src/config.ts", "src/agent.ts", "src/smoke.ts"],
    tsFiles: ["src/config.ts", "src/agent.ts", "src/smoke.ts"],
    pyFiles: [],
  },
  "openai-agents": {
    dir: "examples/openai-agents",
    requiredFiles: [
      "package.json",
      "tsconfig.json",
      ".gitignore",
      "README.md",
      "src/config.ts",
      "src/agent.ts",
      "src/smoke.ts",
    ],
    sourceFiles: ["src/config.ts", "src/agent.ts", "src/smoke.ts"],
    tsFiles: ["src/config.ts", "src/agent.ts", "src/smoke.ts"],
    pyFiles: [],
  },
  langgraph: {
    dir: "examples/langgraph",
    requiredFiles: [
      "requirements.txt",
      ".gitignore",
      "README.md",
      "config.py",
      "agent.py",
      "smoke.py",
    ],
    sourceFiles: ["config.py", "agent.py", "smoke.py"],
    tsFiles: [],
    pyFiles: ["config.py", "agent.py", "smoke.py"],
  },
  crewai: {
    dir: "examples/crewai",
    requiredFiles: [
      "requirements.txt",
      ".gitignore",
      "README.md",
      "config.py",
      "crew.py",
      "smoke.py",
    ],
    sourceFiles: ["config.py", "crew.py", "smoke.py"],
    tsFiles: [],
    pyFiles: ["config.py", "crew.py", "smoke.py"],
  },
};

function ensureCliBuilt() {
  if (!existsSync(CLI_BIN)) {
    execFileSync("pnpm", ["--filter", "loredesk", "build"], {
      cwd: ROOT_DIR,
      stdio: "inherit",
    });
  }
}

/**
 * Starts a local Loredesk server on a free loopback port against a temp DB.
 * @param {string} dbPath
 * @returns {Promise<{ url: string; stop: () => Promise<void> }>}
 */
async function startCliServer(dbPath) {
  ensureCliBuilt();
  const child = spawn(process.execPath, [CLI_BIN, "--db", dbPath, "--port", "0"], {
    cwd: ROOT_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const stop = async () => {
    if (exited) return;
    child.kill("SIGTERM");
    await new Promise((resolveStop) => {
      const timer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
        resolveStop(undefined);
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveStop(undefined);
      });
    });
  };

  try {
    const url = await new Promise((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(
          new Error(`Timed out waiting for CLI server.\nstdout:\n${stdout}\nstderr:\n${stderr}`),
        );
      }, 15_000);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
        if (match?.[1] && stdout.includes("Press Ctrl+C to stop.")) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(
          new Error(
            `CLI server exited early (${String(code)}).\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      });
    });

    return { url, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * Sends a JSON-RPC request/notification over Streamable HTTP POST /mcp and parses JSON or SSE.
 * @param {string} mcpUrl
 * @param {Record<string, string>} headers
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ status: number; message: Record<string, any> | null }>}
 */
async function postMcp(mcpUrl, headers, body) {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });

  const rawText = await response.text();
  if (!rawText.trim()) {
    return { status: response.status, message: null };
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLines = rawText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const lastData = dataLines.at(-1);
    return {
      status: response.status,
      message: lastData ? JSON.parse(lastData) : null,
    };
  }

  return {
    status: response.status,
    message: JSON.parse(rawText),
  };
}

/**
 * Extracts Loredesk MCP tool names referenced in an example's README and source files.
 * @param {string} exampleDir
 * @param {string[]} sourceFiles
 * @returns {Set<string>}
 */
function extractReferencedTools(exampleDir, sourceFiles) {
  const found = new Set();

  const readme = readFileSync(join(ROOT_DIR, exampleDir, "README.md"), "utf8");
  const toolsSection = readme.split(/^## Loredesk MCP tools used\s*$/m)[1] ?? "";
  for (const match of toolsSection.matchAll(/^- `([a-z][a-z0-9_]*)`\s*$/gm)) {
    if (match[1]) found.add(match[1]);
  }

  for (const rel of sourceFiles) {
    const src = readFileSync(join(ROOT_DIR, exampleDir, rel), "utf8");

    // Explicit smoke-script tool invocations and required-tool lists.
    for (const match of src.matchAll(
      /(?:callJsonTool(?:<[^>]+>)?|call_json_tool)\(\s*\w+\s*,\s*["']([a-z][a-z0-9_]*)["']/g,
    )) {
      if (match[1]) found.add(match[1]);
    }
    for (const match of src.matchAll(/by_name\[["']([a-z][a-z0-9_]*)["']\]/g)) {
      if (match[1]) found.add(match[1]);
    }
    for (const match of src.matchAll(
      /\b((?:task|project|concept|sleep)_(?!id\b)[a-z][a-z0-9_]*)\b/g,
    )) {
      if (match[1]) found.add(match[1]);
    }
  }

  return found;
}

describe("agent framework examples (#58)", () => {
  /** @type {Array<() => Promise<void>>} */
  const cleanups = [];

  afterAll(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("includes all required files for each standalone example and links them from examples/README.md", () => {
    const indexReadme = readFileSync(join(ROOT_DIR, "examples/README.md"), "utf8");
    expect(indexReadme).toContain("## Agent frameworks");

    for (const [name, spec] of Object.entries(EXAMPLES)) {
      expect(indexReadme).toContain(`${name}/README.md`);
      for (const rel of spec.requiredFiles) {
        const fullPath = join(ROOT_DIR, spec.dir, rel);
        expect(existsSync(fullPath), `Missing required file: ${spec.dir}/${rel}`).toBe(true);
      }
    }
  });

  it("keeps examples outside pnpm-workspace.yaml", () => {
    const workspaceYaml = readFileSync(join(ROOT_DIR, "pnpm-workspace.yaml"), "utf8");
    expect(workspaceYaml).toContain("packages/*");
    expect(workspaceYaml).not.toMatch(/examples/);
  });

  it("declares valid private package.json and strict tsconfig.json for TypeScript examples", () => {
    const vercelPkg = JSON.parse(
      readFileSync(join(ROOT_DIR, "examples/vercel-ai-sdk/package.json"), "utf8"),
    );
    expect(vercelPkg.private).toBe(true);
    expect(vercelPkg.type).toBe("module");
    expect(vercelPkg.dependencies).toMatchObject({
      ai: "^7.1.14",
      "@ai-sdk/mcp": "^2.0.119",
      zod: "^4.1.8",
    });
    expect(vercelPkg.devDependencies).toHaveProperty("typescript");
    expect(vercelPkg.devDependencies).toHaveProperty("@types/node");
    expect(vercelPkg.scripts).toHaveProperty("start");
    expect(vercelPkg.scripts).toHaveProperty("smoke");
    expect(vercelPkg.scripts).toHaveProperty("typecheck");

    const openaiPkg = JSON.parse(
      readFileSync(join(ROOT_DIR, "examples/openai-agents/package.json"), "utf8"),
    );
    expect(openaiPkg.private).toBe(true);
    expect(openaiPkg.type).toBe("module");
    expect(openaiPkg.dependencies).toMatchObject({
      "@openai/agents": "^0.23.2",
      zod: "^4.0.0",
    });
    expect(openaiPkg.devDependencies).toHaveProperty("typescript");
    expect(openaiPkg.devDependencies).toHaveProperty("@types/node");
    expect(openaiPkg.scripts).toHaveProperty("start");
    expect(openaiPkg.scripts).toHaveProperty("smoke");
    expect(openaiPkg.scripts).toHaveProperty("typecheck");

    for (const dir of ["examples/vercel-ai-sdk", "examples/openai-agents"]) {
      const tsconfig = JSON.parse(readFileSync(join(ROOT_DIR, dir, "tsconfig.json"), "utf8"));
      expect(tsconfig.compilerOptions).toMatchObject({
        strict: true,
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2023",
        noEmit: true,
      });
    }
  });

  it("parses all TypeScript example sources cleanly via typescript.transpileModule", () => {
    for (const spec of Object.values(EXAMPLES)) {
      for (const rel of spec.tsFiles) {
        const fullPath = join(ROOT_DIR, spec.dir, rel);
        const source = readFileSync(fullPath, "utf8");
        const result = ts.transpileModule(source, {
          fileName: fullPath,
          reportDiagnostics: true,
          compilerOptions: {
            module: ts.ModuleKind.NodeNext,
            target: ts.ScriptTarget.ES2023,
          },
        });
        const errors = (result.diagnostics ?? []).filter(
          (diag) => diag.category === ts.DiagnosticCategory.Error,
        );
        expect(errors, `TS parse errors in ${spec.dir}/${rel}`).toEqual([]);
      }
    }
  });

  it("compiles all Python example sources with python3 -m py_compile", {
    timeout: 30_000,
  }, async () => {
    const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      console.warn("Skipping Python py_compile check: python3 is not available on PATH.");
      return;
    }

    const pycacheDir = await mkdtemp(join(tmpdir(), "loredesk-example-pycache-"));
    cleanups.push(() => rm(pycacheDir, { recursive: true, force: true }));

    const pyFiles = Object.values(EXAMPLES).flatMap((spec) =>
      spec.pyFiles.map((rel) => join(ROOT_DIR, spec.dir, rel)),
    );
    expect(pyFiles.length).toBeGreaterThan(0);

    const compile = spawnSync("python3", ["-m", "py_compile", ...pyFiles], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      env: {
        ...process.env,
        PYTHONPYCACHEPREFIX: pycacheDir,
      },
    });
    expect(compile.status, `py_compile failed:\n${compile.stderr}`).toBe(0);
  });

  it("verifies referenced MCP tool names and runs live HTTP /mcp contract check", {
    timeout: 30_000,
  }, async () => {
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-framework-contract-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const dbPath = join(workDir, "lore.db");
    const server = await startCliServer(dbPath);
    cleanups.push(() => server.stop());

    const mcpUrl = `${server.url}/mcp`;
    const headers = { "X-Loredesk-Actor": "agent:framework-examples-test" };

    // 1. Initialize handshake
    const init = await postMcp(mcpUrl, headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "framework-examples-test", version: "0.1.0" },
      },
    });
    expect(init.status).toBe(200);
    expect(init.message?.result?.serverInfo?.name).toBe("loredesk");

    const initialized = await postMcp(mcpUrl, headers, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect([200, 202, 204]).toContain(initialized.status);

    // 2. List tools and check every tool referenced in all four examples exists on the server
    const listed = await postMcp(mcpUrl, headers, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(listed.status).toBe(200);
    /** @type {Array<{ name: string }>} */
    const tools = listed.message?.result?.tools ?? [];
    const liveToolNames = new Set(tools.map((t) => t.name));

    for (const coreTool of [
      "orient",
      "search",
      "read",
      "write",
      "task_list",
      "task_claim",
      "inbox",
    ]) {
      expect(liveToolNames.has(coreTool), `Live server missing expected tool: ${coreTool}`).toBe(
        true,
      );
    }

    for (const [name, spec] of Object.entries(EXAMPLES)) {
      const referenced = extractReferencedTools(spec.dir, spec.sourceFiles);
      expect(referenced.size, `No tools extracted for example ${name}`).toBeGreaterThan(0);
      for (const req of ["orient", "search", "read", "write"]) {
        expect(referenced.has(req), `Example ${name} should reference ${req}`).toBe(true);
      }
      for (const toolName of referenced) {
        expect(
          liveToolNames.has(toolName),
          `Example ${name} references unknown MCP tool "${toolName}"`,
        ).toBe(true);
      }
    }

    // 3. Live tool contract check: orient -> write (create + update) -> read -> search -> error envelope
    let rpcId = 3;
    const callTool = async (name, args) => {
      const res = await postMcp(mcpUrl, headers, {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      const toolResult = res.message?.result;
      expect(toolResult).toBeDefined();
      const text = toolResult?.content?.[0]?.text;
      expect(typeof text).toBe("string");
      return {
        isError: toolResult?.isError === true,
        data: JSON.parse(text),
      };
    };

    const oriented = await callTool("orient", {});
    expect(oriented.isError).toBe(false);
    expect(oriented.data.actor).toBe("agent:framework-examples-test");
    expect(Array.isArray(oriented.data.sections)).toBe(true);

    const conceptId = "notes/framework-contract-check";
    const created = await callTool("write", {
      id: conceptId,
      type: "note",
      title: "Framework contract check",
      body: "Created over Streamable HTTP MCP.",
    });
    expect(created.isError).toBe(false);
    expect(created.data.id).toBe(conceptId);
    expect(created.data.version).toBe(1);

    const updated = await callTool("write", {
      id: conceptId,
      type: "note",
      title: "Framework contract check",
      body: "Updated over Streamable HTTP MCP with expected_version.",
      expected_version: 1,
    });
    expect(updated.isError).toBe(false);
    expect(updated.data.version).toBe(2);

    const readBack = await callTool("read", { ids: [conceptId] });
    expect(readBack.isError).toBe(false);
    expect(readBack.data.concepts).toHaveLength(1);
    expect(readBack.data.concepts[0].version).toBe(2);
    expect(readBack.data.concepts[0].body).toContain("expected_version");

    const searched = await callTool("search", { query: "framework-contract-check" });
    expect(searched.isError).toBe(false);
    expect(searched.data.hits.some((hit) => hit.id === conceptId)).toBe(true);

    const conflict = await callTool("write", {
      id: conceptId,
      type: "note",
      body: "Stale write should fail.",
      expected_version: 1,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data.error?.code).toBe("VERSION_CONFLICT");
  });
});
