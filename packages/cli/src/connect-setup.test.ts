import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDesk } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_CLIENT_IDS,
  type ConnectOutput,
  type ConnectSetupResult,
  type ConnectStatusReport,
  createConnectEnvironment,
  detectConnectClients,
  formatHelp,
  formatUnifiedDiff,
  isClientDetected,
  LOREDESK_RULE_END,
  LOREDESK_RULE_START,
  mergeCodexLoredeskToml,
  mergeJsonMcpConfig,
  mergeManagedRuleContent,
  parseConnectClients,
  readCodexLoredeskEntry,
  redactConnectSecrets,
  resolveClientConfigPath,
  resolveClientRulePath,
  runCli,
  tryParseConnectClient,
  verifyLocalMcpHandshake,
  verifyRemoteMcpHandshake,
  writeFileAtomicallyWithBackup,
} from "./index.js";

function captureCli(
  argv: string[],
  options: { env?: Record<string, string | undefined>; signal?: AbortSignal } = {},
) {
  let stdout = "";
  let stderr = "";
  const promise = runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return promise.then((code) => ({ code, stdout, stderr }));
}

async function listBackupFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  return entries.filter((name) => name.includes(".loredesk-backup.")).sort();
}

describe("connect-toml: pure-TS TOML validator and merger", () => {
  it("creates [mcp_servers.loredesk] from empty content and reads it back", () => {
    const merged = mergeCodexLoredeskToml("", {
      command: "npx",
      args: ["-y", "loredesk", "mcp", "--as", "agent:codex"],
    });
    expect(merged.changed).toBe(true);
    expect(merged.content).toBe(
      [
        "[mcp_servers.loredesk]",
        'command = "npx"',
        'args = ["-y", "loredesk", "mcp", "--as", "agent:codex"]',
        "",
      ].join("\n"),
    );

    const parsed = readCodexLoredeskEntry(merged.content);
    expect(parsed).toEqual({
      command: "npx",
      args: ["-y", "loredesk", "mcp", "--as", "agent:codex"],
      extraKeys: [],
    });

    // Idempotent re-merge returns changed: false and exact original string
    const second = mergeCodexLoredeskToml(merged.content, {
      command: "npx",
      args: ["-y", "loredesk", "mcp", "--as", "agent:codex"],
    });
    expect(second.changed).toBe(false);
    expect(second.content).toBe(merged.content);
  });

  it("preserves comments, blank lines, key ordering, and unrelated tables byte-for-byte", () => {
    const original = [
      "# Codex user configuration",
      'model = "o3"',
      "approval_policy = 'on-request'",
      "max_tokens = 4_096",
      "enabled = true",
      "",
      "# Existing MCP server",
      "[mcp_servers.filesystem]",
      'command = "npx"',
      "args = [",
      '  "-y",',
      '  "@modelcontextprotocol/server-filesystem",',
      "]",
      'env = { ROOT = "/tmp/work" } # inline table',
      "",
    ].join("\n");

    const appended = mergeCodexLoredeskToml(original, {
      url: "https://desk.example.com/mcp",
      bearer_token_env_var: "LOREDESK_TOKEN",
    });
    expect(appended.changed).toBe(true);
    expect(appended.content.startsWith(original)).toBe(true);
    expect(appended.content).toContain(
      '[mcp_servers.loredesk]\nurl = "https://desk.example.com/mcp"\nbearer_token_env_var = "LOREDESK_TOKEN"\n',
    );

    // Re-running with same desired entry is a strict no-op
    const noop = mergeCodexLoredeskToml(appended.content, {
      url: "https://desk.example.com/mcp",
      bearer_token_env_var: "LOREDESK_TOKEN",
    });
    expect(noop.changed).toBe(false);
    expect(noop.content).toBe(appended.content);

    // Replacing an existing [mcp_servers.loredesk] table in the middle of the file preserves surrounding comments & tables
    const middleFile = [
      "# Top comment",
      'model = "o3"',
      "",
      "# Loredesk section comment",
      "[mcp_servers.loredesk]",
      'url = "https://old.example.com/mcp"',
      'bearer_token_env_var = "LOREDESK_TOKEN"',
      "",
      "# Next server comment",
      "[mcp_servers.other]",
      'command = "other-mcp"',
      'args = ["--stdio"]',
      "",
    ].join("\n");

    const updated = mergeCodexLoredeskToml(middleFile, {
      url: "https://new.example.com/mcp",
      bearer_token_env_var: "LOREDESK_TOKEN",
    });
    expect(updated.changed).toBe(true);
    expect(updated.content).toBe(
      [
        "# Top comment",
        'model = "o3"',
        "",
        "# Loredesk section comment",
        "[mcp_servers.loredesk]",
        'url = "https://new.example.com/mcp"',
        'bearer_token_env_var = "LOREDESK_TOKEN"',
        "",
        "# Next server comment",
        "[mcp_servers.other]",
        'command = "other-mcp"',
        'args = ["--stdio"]',
        "",
      ].join("\n"),
    );
  });

  it("rejects malformed TOML and duplicate [mcp_servers.loredesk] sections", () => {
    const desired = {
      command: "npx",
      args: ["-y", "loredesk", "mcp", "--as", "agent:codex"],
    };

    expect(() => mergeCodexLoredeskToml("[mcp_servers.loredesk\n", desired, "config.toml")).toThrow(
      /unclosed table header/i,
    );
    expect(() => mergeCodexLoredeskToml('model = "unclosed\n', desired, "config.toml")).toThrow(
      /unclosed quoted string/i,
    );
    expect(() => mergeCodexLoredeskToml("model = 'unclosed\n", desired, "config.toml")).toThrow(
      /unclosed literal string/i,
    );
    expect(() => mergeCodexLoredeskToml("not a valid line\n", desired, "config.toml")).toThrow(
      /expected '='/i,
    );
    expect(() => mergeCodexLoredeskToml("key = \n", desired, "config.toml")).toThrow(
      /missing value/i,
    );
    expect(() => mergeCodexLoredeskToml("key = unquoted_bare\n", desired, "config.toml")).toThrow(
      /invalid TOML value/i,
    );
    expect(() =>
      mergeCodexLoredeskToml('args = ["-y", "loredesk"\n', desired, "config.toml"),
    ).toThrow(/unclosed array/i);
    expect(() =>
      mergeCodexLoredeskToml(
        [
          "[mcp_servers.loredesk]",
          'url = "https://a.example.com/mcp"',
          "",
          "[mcp_servers.loredesk]",
          'url = "https://b.example.com/mcp"',
        ].join("\n"),
        desired,
        "config.toml",
      ),
    ).toThrow(/duplicate \[mcp_servers\.loredesk\]/i);
  });

  it("rejects TOML mixing top-level dotted mcp_servers.loredesk keys with a [mcp_servers.loredesk] header", () => {
    const mixedDifferent = [
      'mcp_servers.loredesk.url = "https://old.example.com/mcp"',
      "",
      "[mcp_servers.loredesk]",
      'bearer_token_env_var = "LOREDESK_TOKEN"',
      "",
    ].join("\n");

    // Rejects when desired entry differs
    expect(() =>
      mergeCodexLoredeskToml(
        mixedDifferent,
        {
          command: "npx",
          args: ["-y", "loredesk", "mcp", "--as", "agent:codex"],
        },
        "config.toml",
      ),
    ).toThrow(/inline or dotted 'mcp_servers\.loredesk'/i);

    // Rejects even when combined keys happen to match desired entry
    expect(() =>
      mergeCodexLoredeskToml(
        mixedDifferent,
        {
          url: "https://old.example.com/mcp",
          bearer_token_env_var: "LOREDESK_TOKEN",
        },
        "config.toml",
      ),
    ).toThrow(/inline or dotted 'mcp_servers\.loredesk'/i);

    // Also rejects when dotted key appears under [mcp_servers] after [mcp_servers.loredesk]
    const mixedAfter = [
      "[mcp_servers.loredesk]",
      'url = "https://old.example.com/mcp"',
      "",
      "[mcp_servers]",
      'loredesk.bearer_token_env_var = "LOREDESK_TOKEN"',
      "",
    ].join("\n");

    expect(() =>
      mergeCodexLoredeskToml(
        mixedAfter,
        {
          url: "https://new.example.com/mcp",
          bearer_token_env_var: "LOREDESK_TOKEN",
        },
        "config.toml",
      ),
    ).toThrow(/inline or dotted 'mcp_servers\.loredesk'/i);
  });
});

describe("connect-setup unit helpers", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("parses client names and aliases and rejects unknown clients", () => {
    expect(CONNECT_CLIENT_IDS).toEqual([
      "claude-code",
      "cursor",
      "codex",
      "claude-desktop",
      "gemini-cli",
    ]);
    expect(parseConnectClients("claude,cursor,codex,claude-desktop,gemini")).toEqual([
      "claude-code",
      "cursor",
      "codex",
      "claude-desktop",
      "gemini-cli",
    ]);
    expect(parseConnectClients("claude-code, claude, gemini-cli")).toEqual([
      "claude-code",
      "gemini-cli",
    ]);
    expect(tryParseConnectClient("claude-desktop")).toBe("claude-desktop");
    expect(tryParseConnectClient("  CLAUDE ")).toBe("claude-code");
    expect(tryParseConnectClient("gemini")).toBe("gemini-cli");
    expect(tryParseConnectClient("agent:assistant")).toBeNull();
    expect(tryParseConnectClient("unknown")).toBeNull();
    expect(tryParseConnectClient("   ")).toBeNull();
    expect(() => parseConnectClients("unknown-ide")).toThrow(/Unknown --client/);
    expect(() => parseConnectClients("")).toThrow(/Invalid --client/);
    expect(() => parseConnectClients("claude,")).toThrow(/Invalid --client/);
  });

  it("resolves Claude Desktop config paths across darwin, win32, and linux and detects via file or parent dir", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-cd-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-cd-cwd-"));
    const tempXdg = join(tempHome, "custom-xdg");
    const tempAppData = join(tempHome, "CustomAppData");
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const darwinEnv = createConnectEnvironment({
      env: { HOME: tempHome, PATH: "" },
      cwd: tempCwd,
      platform: "darwin",
    });
    expect(resolveClientConfigPath("claude-desktop", darwinEnv)).toBe(
      join(tempHome, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    );

    const winWithAppData = createConnectEnvironment({
      env: { USERPROFILE: tempHome, APPDATA: tempAppData, PATH: "" },
      cwd: tempCwd,
      platform: "win32",
    });
    expect(resolveClientConfigPath("claude-desktop", winWithAppData)).toBe(
      join(tempAppData, "Claude", "claude_desktop_config.json"),
    );

    const winFallback = createConnectEnvironment({
      env: { USERPROFILE: tempHome, APPDATA: "   ", PATH: "" },
      cwd: tempCwd,
      platform: "win32",
    });
    expect(resolveClientConfigPath("claude-desktop", winFallback)).toBe(
      join(tempHome, "AppData", "Roaming", "Claude", "claude_desktop_config.json"),
    );

    const linuxWithXdg = createConnectEnvironment({
      env: { HOME: tempHome, XDG_CONFIG_HOME: tempXdg, PATH: "" },
      cwd: tempCwd,
      platform: "linux",
    });
    const linuxXdgConfig = join(tempXdg, "Claude", "claude_desktop_config.json");
    expect(resolveClientConfigPath("claude-desktop", linuxWithXdg)).toBe(linuxXdgConfig);

    const linuxFallback = createConnectEnvironment({
      env: { HOME: tempHome, PATH: "" },
      cwd: tempCwd,
      platform: "linux",
    });
    expect(resolveClientConfigPath("claude-desktop", linuxFallback)).toBe(
      join(tempHome, ".config", "Claude", "claude_desktop_config.json"),
    );

    expect(resolveClientRulePath("claude-desktop", linuxWithXdg)).toBe(join(tempCwd, "CLAUDE.md"));
    expect(isClientDetected("claude-desktop", linuxWithXdg)).toBe(false);

    // Creating parent Claude directory detects Claude Desktop
    await mkdir(join(tempXdg, "Claude"), { recursive: true });
    expect(isClientDetected("claude-desktop", linuxWithXdg)).toBe(true);
  });

  it("resolves Cursor config path precedence and detects clients via files, dirs, or PATH", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-cs-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-cs-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const env = createConnectEnvironment({
      env: { HOME: tempHome, PATH: "" },
      cwd: tempCwd,
      findInPath: (cmd) => cmd === "gemini",
    });

    // Nothing on disk except gemini on PATH
    const initial = detectConnectClients(env);
    expect(initial.find((c) => c.client === "gemini-cli")?.detected).toBe(true);
    expect(initial.find((c) => c.client === "cursor")?.detected).toBe(false);
    // Default fallback when neither ~/.cursor nor <cwd>/.cursor exists -> ~/.cursor/mcp.json
    expect(resolveClientConfigPath("cursor", env)).toBe(join(tempHome, ".cursor", "mcp.json"));

    // Create <cwd>/.cursor directory -> uses <cwd>/.cursor/mcp.json
    await mkdir(join(tempCwd, ".cursor"), { recursive: true });
    expect(resolveClientConfigPath("cursor", env)).toBe(join(tempCwd, ".cursor", "mcp.json"));

    // Create <homeDir>/.cursor directory (no <cwd>/.cursor/mcp.json yet) -> prefers <homeDir>/.cursor/mcp.json
    await mkdir(join(tempHome, ".cursor"), { recursive: true });
    expect(resolveClientConfigPath("cursor", env)).toBe(join(tempHome, ".cursor", "mcp.json"));

    // Create <cwd>/.cursor/mcp.json -> workspace mcp.json takes top priority
    await writeFile(join(tempCwd, ".cursor", "mcp.json"), "{}\n", "utf8");
    expect(resolveClientConfigPath("cursor", env)).toBe(join(tempCwd, ".cursor", "mcp.json"));
  });

  it("safely merges JSON configs and rejects malformed JSON or invalid shapes", () => {
    const desired = { command: "npx", args: ["-y", "loredesk", "mcp", "--as", "agent:cursor"] };
    const existing = JSON.stringify(
      {
        theme: "dark",
        mcpServers: {
          other: { command: "other-cmd", args: [] },
        },
      },
      null,
      2,
    );

    const merged = mergeJsonMcpConfig(existing, desired, { filePath: "mcp.json" });
    expect(merged.changed).toBe(true);
    const parsed = JSON.parse(merged.content) as Record<string, unknown>;
    expect(parsed.theme).toBe("dark");
    expect(parsed.mcpServers).toEqual({
      other: { command: "other-cmd", args: [] },
      loredesk: desired,
    });

    // Idempotent re-merge
    const second = mergeJsonMcpConfig(merged.content, desired, { filePath: "mcp.json" });
    expect(second.changed).toBe(false);
    expect(second.content).toBe(merged.content);

    // Rejects malformed JSON, non-object root, non-object mcpServers
    expect(() => mergeJsonMcpConfig("{broken", desired, { filePath: "mcp.json" })).toThrow(
      /Invalid JSON/,
    );
    expect(() => mergeJsonMcpConfig("[]", desired, { filePath: "mcp.json" })).toThrow(
      /Invalid JSON root/,
    );
    expect(() =>
      mergeJsonMcpConfig('{"mcpServers": "nope"}', desired, { filePath: "mcp.json" }),
    ).toThrow(/Invalid 'mcpServers'/);
  });

  it("formats unified diffs cleanly", () => {
    const diff = formatUnifiedDiff("/tmp/test.json", '{\n  "a": 1\n}\n', '{\n  "a": 2\n}\n');
    expect(diff).toContain("--- /tmp/test.json");
    expect(diff).toContain("+++ /tmp/test.json");
    expect(diff).toContain('-  "a": 1');
    expect(diff).toContain('+  "a": 2');
    expect(formatUnifiedDiff("/tmp/test.json", "same\n", "same\n")).toBe("");
  });

  it("manages rule markers idempotently and rejects unpaired markers", () => {
    const createdMd = mergeManagedRuleContent(undefined, {
      filePath: "CLAUDE.md",
      cursorMdc: false,
    });
    expect(createdMd.changed).toBe(true);
    expect(createdMd.content).toContain(LOREDESK_RULE_START);
    expect(createdMd.content).toContain(LOREDESK_RULE_END);
    expect(createdMd.content).toContain("orient");
    expect(createdMd.content).toContain("task_claim");
    expect(createdMd.content).toContain("write");

    const createdMdc = mergeManagedRuleContent(undefined, {
      filePath: "loredesk.mdc",
      cursorMdc: true,
    });
    expect(createdMdc.changed).toBe(true);
    expect(createdMdc.content).toContain("alwaysApply: true");
    expect(createdMdc.content).toContain("description:");

    // Unpaired markers rejected
    expect(() =>
      mergeManagedRuleContent(`# Docs\n${LOREDESK_RULE_START}\norphan\n`, {
        filePath: "CLAUDE.md",
        cursorMdc: false,
      }),
    ).toThrow(/Malformed Loredesk rule markers/);
    expect(() =>
      mergeManagedRuleContent(`# Docs\n${LOREDESK_RULE_END}\n${LOREDESK_RULE_START}\n`, {
        filePath: "CLAUDE.md",
        cursorMdc: false,
      }),
    ).toThrow(/appears before/);
  });
});

describe("loredesk connect CLI auto-setup, --status, --dry-run, --rule, --print", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("documents auto-setup flags in help while preserving 'loredesk connect <actor>'", () => {
    const help = formatHelp();
    expect(help).toContain("loredesk connect <actor>");
    expect(help).toContain("claude-desktop");
    expect(help).toContain("--client");
    expect(help).toContain("--config");
    expect(help).toContain("--no-verify");
    expect(help).toContain("--print");
    expect(help).toContain("--rule");
    expect(help).toContain("--dry-run");
    expect(help).toContain("--status");
  });

  it("prints helpful guidance when no clients are detected and exits 0 (while --status exits 1)", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-none-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-none-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const env = { HOME: tempHome, PATH: "" };

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const connectRes = await captureCli(["connect", "--db", dbPath], { env });
      expect(connectRes.code).toBe(0);
      expect(connectRes.stdout).toContain("claude-code");
      expect(connectRes.stdout).toContain("cursor");
      expect(connectRes.stdout).toContain("codex");
      expect(connectRes.stdout).toContain("claude-desktop");
      expect(connectRes.stdout).toContain("gemini-cli");
      expect(connectRes.stdout).toContain("--client");
      expect(connectRes.stdout).toContain("--print");
      expect(existsSync(dbPath)).toBe(false);

      const statusRes = await captureCli(["connect", "--status", "--json"], { env });
      expect(statusRes.code).toBe(1);
      const report = JSON.parse(statusRes.stdout) as ConnectStatusReport;
      expect(report.ok).toBe(false);
      expect(report.clients.every((c) => c.status === "not_detected")).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("auto-detects and configures all 4 clients, preserves unrelated configs/comments, creates backups, and is idempotent", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-all-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-all-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "custom.db");
    const absDb = resolve(dbPath);
    const env = { HOME: tempHome, PATH: "" };

    // Pre-populate existing configs for all 4 clients with unrelated keys/servers/comments
    const claudePath = join(tempHome, ".claude.json");
    const origClaude = `${JSON.stringify({ customFlag: true, mcpServers: { github: { command: "gh-mcp", args: [] } } }, null, 2)}\n`;
    await writeFile(claudePath, origClaude, "utf8");

    const cursorDir = join(tempHome, ".cursor");
    await mkdir(cursorDir, { recursive: true });
    const cursorPath = join(cursorDir, "mcp.json");
    const origCursor = `${JSON.stringify({ mcpServers: { postgres: { command: "pg-mcp", args: [] } } }, null, 2)}\n`;
    await writeFile(cursorPath, origCursor, "utf8");

    const codexDir = join(tempHome, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    const origCodex = [
      "# User Codex settings",
      'model = "o3"',
      "",
      "# Keep this server",
      "[mcp_servers.docs]",
      'command = "docs-mcp"',
      'args = ["--local"]',
      "",
    ].join("\n");
    await writeFile(codexPath, origCodex, "utf8");

    const geminiDir = join(tempHome, ".gemini");
    await mkdir(geminiDir, { recursive: true });
    const geminiPath = join(geminiDir, "settings.json");
    const origGemini = `${JSON.stringify({ theme: "Default", mcpServers: { search: { command: "s", args: [] } } }, null, 2)}\n`;
    await writeFile(geminiPath, origGemini, "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      // Status before connect: all detected & disconnected -> exit 1
      const statusBefore = await captureCli(["connect", "--status", "--db", dbPath, "--json"], {
        env,
      });
      expect(statusBefore.code).toBe(1);
      const reportBefore = JSON.parse(statusBefore.stdout) as ConnectStatusReport;
      expect(reportBefore.clients).toHaveLength(5);
      const detectedBefore = reportBefore.clients.filter((c) => c.detected);
      expect(detectedBefore).toHaveLength(4);
      expect(detectedBefore.every((c) => c.status === "disconnected")).toBe(true);
      expect(reportBefore.clients.find((c) => c.client === "claude-desktop")?.status).toBe(
        "not_detected",
      );

      // Run 1-command auto-setup
      const firstRun = await captureCli(["connect", "--db", dbPath, "--json"], { env });
      expect(firstRun.code).toBe(0);
      expect(firstRun.stderr).toBe("");
      const firstResult = JSON.parse(firstRun.stdout) as ConnectSetupResult;
      expect(firstResult.ok).toBe(true);
      expect(firstResult.clients).toHaveLength(4);
      expect(firstResult.clients.every((c) => c.action === "updated" && c.changed)).toBe(true);
      expect(firstResult.clients.every((c) => c.backupPath !== null)).toBe(true);

      // Verify backups contain exact original bytes
      for (const [client, orig] of [
        ["claude-code", origClaude],
        ["cursor", origCursor],
        ["codex", origCodex],
        ["gemini-cli", origGemini],
      ] as const) {
        const outcome = firstResult.clients.find((c) => c.client === client);
        expect(outcome?.backupPath).toMatch(/\.loredesk-backup\.\d{8}T\d{6}Z(?:-\d+)?\.bak$/);
        const backupBytes = await readFile(outcome?.backupPath ?? "", "utf8");
        expect(backupBytes).toBe(orig);
      }

      // Verify JSON configs preserved unrelated keys and added loredesk
      const claudeJson = JSON.parse(await readFile(claudePath, "utf8")) as {
        customFlag: boolean;
        mcpServers: Record<string, unknown>;
      };
      expect(claudeJson.customFlag).toBe(true);
      expect(claudeJson.mcpServers.github).toEqual({ command: "gh-mcp", args: [] });
      expect(claudeJson.mcpServers.loredesk).toEqual({
        command: "npx",
        args: ["-y", "loredesk", "mcp", "--as", "agent:claude-code", "--db", absDb],
      });

      const cursorJson = JSON.parse(await readFile(cursorPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(cursorJson.mcpServers.postgres).toEqual({ command: "pg-mcp", args: [] });
      expect(cursorJson.mcpServers.loredesk).toEqual({
        command: "npx",
        args: ["-y", "loredesk", "mcp", "--as", "agent:cursor", "--db", absDb],
      });

      const geminiJson = JSON.parse(await readFile(geminiPath, "utf8")) as {
        theme: string;
        mcpServers: Record<string, unknown>;
      };
      expect(geminiJson.theme).toBe("Default");
      expect(geminiJson.mcpServers.search).toEqual({ command: "s", args: [] });
      expect(geminiJson.mcpServers.loredesk).toEqual({
        command: "npx",
        args: ["-y", "loredesk", "mcp", "--as", "agent:gemini-cli", "--db", absDb],
      });

      // Verify Codex TOML preserved comments and unrelated server verbatim
      const codexContent = await readFile(codexPath, "utf8");
      expect(codexContent.startsWith(origCodex)).toBe(true);
      expect(readCodexLoredeskEntry(codexContent)).toEqual({
        command: "npx",
        args: ["-y", "loredesk", "mcp", "--as", "agent:codex", "--db", absDb],
        extraKeys: [],
      });

      // Verify all 4 default actors were registered in the DB without tokens
      const desk = await openDesk({ path: dbPath });
      try {
        for (const actorId of [
          "agent:claude-code",
          "agent:cursor",
          "agent:codex",
          "agent:gemini-cli",
        ]) {
          const actor = await desk.actors.getActor(actorId);
          expect(actor?.id).toBe(actorId);
          expect(actor?.has_token).toBe(false);
        }
      } finally {
        await desk.close();
      }

      // Status after connect: all detected connected -> exit 0
      const statusAfter = await captureCli(["connect", "--status", "--db", dbPath, "--json"], {
        env,
      });
      expect(statusAfter.code).toBe(0);
      const reportAfter = JSON.parse(statusAfter.stdout) as ConnectStatusReport;
      const detectedAfter = reportAfter.clients.filter((c) => c.detected);
      expect(detectedAfter).toHaveLength(4);
      expect(detectedAfter.every((c) => c.status === "connected")).toBe(true);

      // Status against a different DB -> all detected outdated -> exit 1
      const otherDb = join(tempCwd, "other.db");
      const statusOutdated = await captureCli(["connect", "--status", "--db", otherDb, "--json"], {
        env,
      });
      expect(statusOutdated.code).toBe(1);
      const reportOutdated = JSON.parse(statusOutdated.stdout) as ConnectStatusReport;
      const detectedOutdated = reportOutdated.clients.filter((c) => c.detected);
      expect(detectedOutdated).toHaveLength(4);
      expect(detectedOutdated.every((c) => c.status === "outdated")).toBe(true);

      // Idempotent second run: unchanged, NO new backups created
      const homeBackupsBefore = await listBackupFiles(tempHome);
      const cursorBackupsBefore = await listBackupFiles(cursorDir);
      const codexBackupsBefore = await listBackupFiles(codexDir);
      const geminiBackupsBefore = await listBackupFiles(geminiDir);

      const secondRun = await captureCli(["connect", "--db", dbPath, "--json"], { env });
      expect(secondRun.code).toBe(0);
      const secondResult = JSON.parse(secondRun.stdout) as ConnectSetupResult;
      expect(secondResult.clients.every((c) => c.action === "unchanged" && !c.changed)).toBe(true);
      expect(secondResult.clients.every((c) => c.backupPath === null)).toBe(true);

      expect(await listBackupFiles(tempHome)).toEqual(homeBackupsBefore);
      expect(await listBackupFiles(cursorDir)).toEqual(cursorBackupsBefore);
      expect(await listBackupFiles(codexDir)).toEqual(codexBackupsBefore);
      expect(await listBackupFiles(geminiDir)).toEqual(geminiBackupsBefore);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("supports --dry-run with unified diffs, zero writes, zero backups, and zero DB mutations", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-dry-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-dry-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const env = { HOME: tempHome, PATH: "" };

    const claudePath = join(tempHome, ".claude.json");
    const origClaude = '{\n  "keep": 1\n}\n';
    await writeFile(claudePath, origClaude, "utf8");

    const codexDir = join(tempHome, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    const origCodex = 'model = "o3"\n';
    await writeFile(codexPath, origCodex, "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const res = await captureCli(["connect", "--dry-run", "--rule", "--db", dbPath], { env });
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain(`--- ${claudePath}`);
      expect(res.stdout).toContain(`+++ ${claudePath}`);
      expect(res.stdout).toContain(`--- ${codexPath}`);
      expect(res.stdout).toContain(`+++ ${codexPath}`);
      expect(res.stdout).toContain('+    "loredesk": {');
      expect(res.stdout).toContain('-  "keep": 1');
      expect(res.stdout).toContain("+[mcp_servers.loredesk]");
      expect(res.stdout).toContain(`+++ ${join(tempCwd, "CLAUDE.md")}`);
      expect(res.stdout).toContain(`+++ ${join(tempCwd, "AGENTS.md")}`);

      // Verify NOTHING was written, NO backups created, and DB was NOT created
      expect(await readFile(claudePath, "utf8")).toBe(origClaude);
      expect(await readFile(codexPath, "utf8")).toBe(origCodex);
      expect(await listBackupFiles(tempHome)).toEqual([]);
      expect(await listBackupFiles(codexDir)).toEqual([]);
      expect(existsSync(join(tempCwd, "CLAUDE.md"))).toBe(false);
      expect(existsSync(join(tempCwd, "AGENTS.md"))).toBe(false);
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("refuses to overwrite malformed JSON/TOML configs and reports error in --status", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-bad-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-bad-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const env = { HOME: tempHome, PATH: "" };

    const claudePath = join(tempHome, ".claude.json");
    const badJson = "{ not valid json";
    await writeFile(claudePath, badJson, "utf8");

    const codexDir = join(tempHome, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    const badToml = "[mcp_servers.loredesk\nbroken = true\n";
    await writeFile(codexPath, badToml, "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const setupRes = await captureCli(["connect", "--client", "claude,codex", "--db", dbPath], {
        env,
      });
      expect(setupRes.code).toBe(1);
      expect(setupRes.stderr).toContain("Invalid JSON");
      expect(setupRes.stderr).toContain("Invalid TOML");

      // Malformed files MUST remain untouched with zero backups
      expect(await readFile(claudePath, "utf8")).toBe(badJson);
      expect(await readFile(codexPath, "utf8")).toBe(badToml);
      expect(await listBackupFiles(tempHome)).toEqual([]);
      expect(await listBackupFiles(codexDir)).toEqual([]);

      // --status reports error for both and exits 1
      const statusRes = await captureCli(
        ["connect", "--status", "--client", "claude,codex", "--json"],
        { env },
      );
      expect(statusRes.code).toBe(1);
      const report = JSON.parse(statusRes.stdout) as ConnectStatusReport;
      expect(report.clients.every((c) => c.status === "error")).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("handles --rule create, append, idempotent re-run, update between markers, deduplication, and unpaired marker errors", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-rule-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-rule-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const env = { HOME: tempHome, PATH: "" };

    // Existing CLAUDE.md without markers (should append cleanly with backup)
    const claudeMdPath = join(tempCwd, "CLAUDE.md");
    const origClaudeMd = "# Existing Project Guide\n\nKeep this intact.\n";
    await writeFile(claudeMdPath, origClaudeMd, "utf8");

    // Existing AGENTS.md with outdated managed block (should update only between markers)
    const agentsMdPath = join(tempCwd, "AGENTS.md");
    const outdatedAgentsMd = [
      "# Team Agents",
      "",
      LOREDESK_RULE_START,
      "Old stale instructions",
      LOREDESK_RULE_END,
      "",
      "## Footer",
      "Do not touch footer.",
      "",
    ].join("\n");
    await writeFile(agentsMdPath, outdatedAgentsMd, "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const res1 = await captureCli(
        ["connect", "--client", "claude,cursor,codex,gemini", "--rule", "--db", dbPath, "--json"],
        { env },
      );
      expect(res1.code).toBe(0);
      const parsed1 = JSON.parse(res1.stdout) as ConnectSetupResult;
      // 4 clients -> 3 deduplicated rule files (CLAUDE.md, .cursor/rules/loredesk.mdc, AGENTS.md)
      expect(parsed1.rules).toHaveLength(3);
      const agentsRule = parsed1.rules.find((r) => r.path === agentsMdPath);
      expect(agentsRule?.clients).toEqual(["codex", "gemini-cli"]);
      expect(agentsRule?.action).toBe("updated");
      expect(agentsRule?.backupPath).not.toBeNull();

      // Verify CLAUDE.md appended without clobbering
      const newClaudeMd = await readFile(claudeMdPath, "utf8");
      expect(newClaudeMd.startsWith(origClaudeMd)).toBe(true);
      expect(newClaudeMd).toContain(LOREDESK_RULE_START);
      expect(newClaudeMd).toContain(LOREDESK_RULE_END);

      // Verify AGENTS.md updated strictly between markers
      const newAgentsMd = await readFile(agentsMdPath, "utf8");
      expect(newAgentsMd).toContain("# Team Agents");
      expect(newAgentsMd).toContain("Do not touch footer.");
      expect(newAgentsMd).not.toContain("Old stale instructions");
      expect(newAgentsMd).toContain("orient");

      // Verify Cursor .mdc created with frontmatter
      const cursorMdcPath = join(tempCwd, ".cursor", "rules", "loredesk.mdc");
      const cursorMdc = await readFile(cursorMdcPath, "utf8");
      expect(cursorMdc).toContain("alwaysApply: true");
      expect(cursorMdc).toContain(LOREDESK_RULE_START);

      // Verify --status sees ruleInstalled: true for all 4 clients
      const statusRes = await captureCli(
        ["connect", "--status", "--client", "claude,cursor,codex,gemini", "--db", dbPath, "--json"],
        { env },
      );
      expect(statusRes.code).toBe(0);
      const statusReport = JSON.parse(statusRes.stdout) as ConnectStatusReport;
      expect(statusReport.clients.every((c) => c.status === "connected" && c.ruleInstalled)).toBe(
        true,
      );

      // Idempotent re-run: zero rule writes, zero new backups
      const cwdBackupsBefore = await listBackupFiles(tempCwd);
      const res2 = await captureCli(
        ["connect", "--client", "claude,cursor,codex,gemini", "--rule", "--db", dbPath, "--json"],
        { env },
      );
      expect(res2.code).toBe(0);
      const parsed2 = JSON.parse(res2.stdout) as ConnectSetupResult;
      expect(parsed2.rules.every((r) => r.action === "unchanged" && !r.changed)).toBe(true);
      expect(await listBackupFiles(tempCwd)).toEqual(cwdBackupsBefore);

      // Unpaired marker in CLAUDE.md fails cleanly without overwriting
      const brokenRule = `# Broken\n${LOREDESK_RULE_START}\nmissing end\n`;
      await writeFile(claudeMdPath, brokenRule, "utf8");
      const badRuleRes = await captureCli(
        ["connect", "--client", "claude", "--rule", "--db", dbPath],
        { env },
      );
      expect(badRuleRes.code).toBe(1);
      expect(badRuleRes.stderr).toContain("Malformed Loredesk rule markers");
      expect(await readFile(claudeMdPath, "utf8")).toBe(brokenRule);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("supports remote --url auto-setup with token auth, 0o600 permissions, idempotency, --rotate, and DB mismatch guard", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-rem-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-rem-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const wrongDbPath = join(tempCwd, "wrong.db");
    const env = { HOME: tempHome, PATH: "" };

    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      // Mismatch DB is rejected BEFORE creating any client config files
      const mismatch = await captureCli(
        ["connect", "--client", "claude", "--url", server.url, "--db", wrongDbPath],
        { env },
      );
      expect(mismatch.code).toBe(1);
      expect(mismatch.stderr).toContain("does not exist");
      expect(existsSync(join(tempHome, ".claude.json"))).toBe(false);

      // Matching DB: configure all 4 clients against remote token-mode server
      const res = await captureCli(
        [
          "connect",
          "--client",
          "claude,cursor,codex,gemini",
          "--url",
          server.url,
          "--db",
          dbPath,
          "--json",
        ],
        { env },
      );
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout) as ConnectSetupResult;
      expect(parsed.ok).toBe(true);
      expect(parsed.mode).toBe("remote");
      expect(parsed.mcpUrl).toBe(`${server.url}/mcp`);
      expect(parsed.clients).toHaveLength(4);

      const claudeOutcome = parsed.clients.find((c) => c.client === "claude-code");
      const cursorOutcome = parsed.clients.find((c) => c.client === "cursor");
      const codexOutcome = parsed.clients.find((c) => c.client === "codex");
      const geminiOutcome = parsed.clients.find((c) => c.client === "gemini-cli");

      expect(claudeOutcome?.token).toMatch(/^ld_/);
      expect(cursorOutcome?.token).toMatch(/^ld_/);
      expect(codexOutcome?.token).toMatch(/^ld_/);
      expect(geminiOutcome?.token).toMatch(/^ld_/);

      // Verify exact remote config shapes
      const claudeCfg = JSON.parse(await readFile(join(tempHome, ".claude.json"), "utf8")) as {
        mcpServers: { loredesk: Record<string, unknown> };
      };
      expect(claudeCfg.mcpServers.loredesk).toEqual({
        type: "http",
        url: `${server.url}/mcp`,
        headers: { Authorization: `Bearer ${claudeOutcome?.token ?? ""}` },
      });

      // Newly created file with raw ld_ token has 0o600 permissions on POSIX
      if (process.platform !== "win32") {
        const claudeMode = (await stat(join(tempHome, ".claude.json"))).mode & 0o777;
        expect(claudeMode).toBe(0o600);
      }

      const cursorCfg = JSON.parse(
        await readFile(join(tempHome, ".cursor", "mcp.json"), "utf8"),
      ) as { mcpServers: { loredesk: Record<string, unknown> } };
      expect(cursorCfg.mcpServers.loredesk).toEqual({
        url: `${server.url}/mcp`,
        headers: { Authorization: `Bearer ${cursorOutcome?.token ?? ""}` },
      });

      const codexToml = await readFile(join(tempHome, ".codex", "config.toml"), "utf8");
      expect(readCodexLoredeskEntry(codexToml)).toEqual({
        url: `${server.url}/mcp`,
        bearer_token_env_var: "LOREDESK_TOKEN",
        extraKeys: [],
      });

      const geminiCfg = JSON.parse(
        await readFile(join(tempHome, ".gemini", "settings.json"), "utf8"),
      ) as { mcpServers: { loredesk: Record<string, unknown> } };
      expect(geminiCfg.mcpServers.loredesk).toEqual({
        httpUrl: `${server.url}/mcp`,
        headers: { Authorization: `Bearer ${geminiOutcome?.token ?? ""}` },
      });

      // Verify issued token works against the live token-mode server
      const orientRes = await fetch(`${server.url}/api/v1/orient`, {
        headers: { authorization: `Bearer ${claudeOutcome?.token ?? ""}` },
      });
      expect(orientRes.status).toBe(200);

      // --status --url reports all 4 detected clients connected (exit 0)
      const statusOk = await captureCli(["connect", "--status", "--url", server.url, "--json"], {
        env,
      });
      expect(statusOk.code).toBe(0);
      const statusReport = JSON.parse(statusOk.stdout) as ConnectStatusReport;
      const detectedOk = statusReport.clients.filter((c) => c.detected);
      expect(detectedOk).toHaveLength(4);
      expect(detectedOk.every((c) => c.status === "connected")).toBe(true);

      // --status without --url (expects local) reports all 4 detected outdated (exit 1)
      const statusLocal = await captureCli(["connect", "--status", "--json"], { env });
      expect(statusLocal.code).toBe(1);
      const statusLocalReport = JSON.parse(statusLocal.stdout) as ConnectStatusReport;
      const detectedLocal = statusLocalReport.clients.filter((c) => c.detected);
      expect(detectedLocal).toHaveLength(4);
      expect(detectedLocal.every((c) => c.status === "outdated")).toBe(true);

      // Re-run WITHOUT --rotate preserves existing raw token in configs and creates no backup
      const rerun = await captureCli(
        [
          "connect",
          "--client",
          "claude,cursor,codex,gemini",
          "--url",
          server.url,
          "--db",
          dbPath,
          "--json",
        ],
        { env },
      );
      expect(rerun.code).toBe(0);
      const rerunParsed = JSON.parse(rerun.stdout) as ConnectSetupResult;
      expect(rerunParsed.clients.every((c) => c.action === "unchanged" && !c.changed)).toBe(true);
      expect(await listBackupFiles(tempHome)).toEqual([]);

      // Re-run WITH --rotate issues new token, updates Claude config, and creates backup
      const rotated = await captureCli(
        [
          "connect",
          "--client",
          "claude",
          "--url",
          server.url,
          "--rotate",
          "--db",
          dbPath,
          "--json",
        ],
        { env },
      );
      expect(rotated.code).toBe(0);
      const rotatedParsed = JSON.parse(rotated.stdout) as ConnectSetupResult;
      const newClaude = rotatedParsed.clients[0];
      expect(newClaude?.action).toBe("updated");
      expect(newClaude?.rotated).toBe(true);
      expect(newClaude?.backupPath).not.toBeNull();
      expect(newClaude?.token).toMatch(/^ld_/);
      expect(newClaude?.token).not.toBe(claudeOutcome?.token);

      // Old token rejected (401), rotated token accepted (200)
      const oldCheck = await fetch(`${server.url}/api/v1/orient`, {
        headers: { authorization: `Bearer ${claudeOutcome?.token ?? ""}` },
      });
      expect(oldCheck.status).toBe(401);
      const newCheck = await fetch(`${server.url}/api/v1/orient`, {
        headers: { authorization: `Bearer ${newClaude?.token ?? ""}` },
      });
      expect(newCheck.status).toBe(200);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("supports --print (defaulting to agent:assistant) and preserves legacy 'loredesk connect <actor>' snippet mode", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-print-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-print-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const env = { HOME: tempHome, PATH: "" };

    // Create a ~/.claude.json so we can verify --print and legacy mode never touch it
    const claudePath = join(tempHome, ".claude.json");
    await writeFile(claudePath, '{"untouched":true}\n', "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      // `loredesk connect --print` defaults to agent:assistant
      const printDefault = await captureCli(["connect", "--print", "--db", dbPath, "--json"], {
        env,
      });
      expect(printDefault.code).toBe(0);
      const parsedDefault = JSON.parse(printDefault.stdout) as ConnectOutput;
      expect(parsedDefault.actor).toBe("agent:assistant");
      expect(parsedDefault.mode).toBe("local");
      expect(parsedDefault.snippets.claudeCode).toContain("--as agent:assistant");

      // `loredesk connect --print agent:custom`
      const printCustom = await captureCli(
        ["connect", "--print", "agent:custom", "--db", dbPath, "--json"],
        { env },
      );
      expect(printCustom.code).toBe(0);
      const parsedCustom = JSON.parse(printCustom.stdout) as ConnectOutput;
      expect(parsedCustom.actor).toBe("agent:custom");

      // Legacy `loredesk connect agent:legacy` (no auto-setup flags)
      const legacy = await captureCli(["connect", "agent:legacy", "--db", dbPath, "--json"], {
        env,
      });
      expect(legacy.code).toBe(0);
      const parsedLegacy = JSON.parse(legacy.stdout) as ConnectOutput;
      expect(parsedLegacy.actor).toBe("agent:legacy");
      expect(parsedLegacy.mode).toBe("local");

      // Verify ~/.claude.json was never modified
      expect(await readFile(claudePath, "utf8")).toBe('{"untouched":true}\n');
      expect(await listBackupFiles(tempHome)).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("checks --status exit codes for explicit --client subsets", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-sub-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-sub-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "lore.db");
    const env = { HOME: tempHome, PATH: "" };

    // Both claude and codex detected, only claude configured
    await writeFile(join(tempHome, ".claude.json"), "{}\n", "utf8");
    await mkdir(join(tempHome, ".codex"), { recursive: true });
    await writeFile(join(tempHome, ".codex", "config.toml"), 'model = "o3"\n', "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const setupClaude = await captureCli(["connect", "--client", "claude", "--db", dbPath], {
        env,
      });
      expect(setupClaude.code).toBe(0);

      // All detected: codex is disconnected -> exit 1
      const statusAll = await captureCli(["connect", "--status", "--db", dbPath], { env });
      expect(statusAll.code).toBe(1);

      // Explicit --client claude: connected -> exit 0
      const statusClaude = await captureCli(
        ["connect", "--status", "--client", "claude", "--db", dbPath],
        { env },
      );
      expect(statusClaude.code).toBe(0);

      // Explicit --client claude,codex: codex disconnected -> exit 1
      const statusBoth = await captureCli(
        ["connect", "--status", "--client", "claude,codex", "--db", dbPath],
        { env },
      );
      expect(statusBoth.code).toBe(1);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("preserves existing file mode on update and creates numbered backup on timestamp collision", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-perm-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-perm-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath1 = join(tempCwd, "one.db");
    const dbPath2 = join(tempCwd, "two.db");
    const env = { HOME: tempHome, PATH: "" };

    const claudePath = join(tempHome, ".claude.json");
    await writeFile(claudePath, '{"a":1}\n', "utf8");
    if (process.platform !== "win32") {
      await chmod(claudePath, 0o600);
    }

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const first = await captureCli(["connect", "--client", "claude", "--db", dbPath1], { env });
      expect(first.code).toBe(0);
      if (process.platform !== "win32") {
        expect((await stat(claudePath)).mode & 0o777).toBe(0o600);
      }

      const second = await captureCli(["connect", "--client", "claude", "--db", dbPath2], { env });
      expect(second.code).toBe(0);

      const backups = await listBackupFiles(tempHome);
      expect(backups).toHaveLength(2);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("redacts raw tokens and Bearer secrets in --dry-run (text and --json) and omits clients[].token", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-redact-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-redact-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const existingLdToken = "ld_existing_secret_abc123XYZ";
    const existingOtherBearer = "sk_other_bearer_secret_987";
    const cliLdToken = "ld_explicit_cli_secret_456";
    const envLdToken = "ld_env_secret_789";
    const envCustomToken = "custom_non_ld_bearer_secret_555";

    const claudePath = join(tempHome, ".claude.json");
    const origClaude = `${JSON.stringify(
      {
        mcpServers: {
          other: {
            type: "http",
            url: "https://other.example.com/mcp",
            headers: {
              Authorization: `Bearer ${existingOtherBearer}`,
            },
          },
          loredesk: {
            type: "http",
            url: "https://old.example.com/mcp",
            headers: {
              Authorization: `Bearer ${existingLdToken}`,
            },
          },
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(claudePath, origClaude, "utf8");

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      // 1. Existing ~/.claude.json with Bearer ld_... + explicit --token in --dry-run (text)
      const cliText = await captureCli(
        [
          "connect",
          "--client",
          "claude",
          "--dry-run",
          "--url",
          "https://new.example.com",
          "--token",
          cliLdToken,
        ],
        { env: { HOME: tempHome, PATH: "" } },
      );
      expect(cliText.code).toBe(0);
      expect(cliText.stdout).toContain("Bearer [REDACTED]");
      expect(cliText.stdout).not.toContain(existingLdToken);
      expect(cliText.stdout).not.toContain(cliLdToken);
      expect(cliText.stdout).not.toContain(existingOtherBearer);
      expect(cliText.stderr).not.toContain(existingLdToken);
      expect(cliText.stderr).not.toContain(cliLdToken);

      // 2. Existing ~/.claude.json with Bearer ld_... + explicit --token in --dry-run (--json)
      const cliJson = await captureCli(
        [
          "connect",
          "--client",
          "claude",
          "--dry-run",
          "--url",
          "https://new.example.com",
          "--token",
          cliLdToken,
          "--json",
        ],
        { env: { HOME: tempHome, PATH: "" } },
      );
      expect(cliJson.code).toBe(0);
      expect(cliJson.stdout).not.toContain(existingLdToken);
      expect(cliJson.stdout).not.toContain(cliLdToken);
      expect(cliJson.stdout).not.toContain(existingOtherBearer);
      const parsedCliJson = JSON.parse(cliJson.stdout) as ConnectSetupResult;
      expect(parsedCliJson.clients[0]?.token).toBeNull();
      expect(parsedCliJson.clients[0]?.diff).toContain("Bearer [REDACTED]");

      // 3. Explicit LOREDESK_TOKEN env var (ld_ token) in --dry-run (text & --json)
      const envText = await captureCli(
        ["connect", "--client", "claude", "--dry-run", "--url", "https://new.example.com"],
        { env: { HOME: tempHome, PATH: "", LOREDESK_TOKEN: envLdToken } },
      );
      expect(envText.code).toBe(0);
      expect(envText.stdout).toContain("Bearer [REDACTED]");
      expect(envText.stdout).not.toContain(existingLdToken);
      expect(envText.stdout).not.toContain(envLdToken);

      const envJson = await captureCli(
        [
          "connect",
          "--client",
          "claude",
          "--dry-run",
          "--url",
          "https://new.example.com",
          "--json",
        ],
        { env: { HOME: tempHome, PATH: "", LOREDESK_TOKEN: envLdToken } },
      );
      expect(envJson.code).toBe(0);
      expect(envJson.stdout).not.toContain(existingLdToken);
      expect(envJson.stdout).not.toContain(envLdToken);
      const parsedEnvJson = JSON.parse(envJson.stdout) as ConnectSetupResult;
      expect(parsedEnvJson.clients[0]?.token).toBeNull();
      expect(parsedEnvJson.clients[0]?.diff).toContain("Bearer [REDACTED]");

      // 4. Non-ld_ secret via LOREDESK_TOKEN in --dry-run (text & --json)
      const customText = await captureCli(
        ["connect", "--client", "claude", "--dry-run", "--url", "https://new.example.com"],
        { env: { HOME: tempHome, PATH: "", LOREDESK_TOKEN: envCustomToken } },
      );
      expect(customText.code).toBe(0);
      expect(customText.stdout).toContain("Bearer [REDACTED]");
      expect(customText.stdout).not.toContain(envCustomToken);
      expect(customText.stdout).not.toContain(existingLdToken);

      const customJson = await captureCli(
        [
          "connect",
          "--client",
          "claude",
          "--dry-run",
          "--url",
          "https://new.example.com",
          "--json",
        ],
        { env: { HOME: tempHome, PATH: "", LOREDESK_TOKEN: envCustomToken } },
      );
      expect(customJson.code).toBe(0);
      expect(customJson.stdout).not.toContain(envCustomToken);
      expect(customJson.stdout).not.toContain(existingLdToken);
      const parsedCustomJson = JSON.parse(customJson.stdout) as ConnectSetupResult;
      expect(parsedCustomJson.clients[0]?.token).toBeNull();

      // 5. Unchanged --dry-run --json with matching existing token still omits clients[].token
      const unchangedJson = await captureCli(
        [
          "connect",
          "--client",
          "claude",
          "--dry-run",
          "--url",
          "https://old.example.com",
          "--token",
          existingLdToken,
          "--json",
        ],
        { env: { HOME: tempHome, PATH: "" } },
      );
      expect(unchangedJson.code).toBe(0);
      expect(unchangedJson.stdout).not.toContain(existingLdToken);
      const parsedUnchanged = JSON.parse(unchangedJson.stdout) as ConnectSetupResult;
      expect(parsedUnchanged.clients[0]?.action).toBe("unchanged");
      expect(parsedUnchanged.clients[0]?.token).toBeNull();

      // 6. Local --dry-run diffing away an existing Bearer ld_... entry redacts the deleted token
      const localDryText = await captureCli(["connect", "--client", "claude", "--dry-run"], {
        env: { HOME: tempHome, PATH: "" },
      });
      expect(localDryText.code).toBe(0);
      expect(localDryText.stdout).toContain("Bearer [REDACTED]");
      expect(localDryText.stdout).not.toContain(existingLdToken);
      expect(localDryText.stdout).not.toContain(existingOtherBearer);

      // Helper preserves env placeholders while redacting raw secrets and standalone ld_ tokens
      expect(
        redactConnectSecrets(
          `"Authorization": "Bearer \${LOREDESK_TOKEN}"\n"token": "ld_standalone_999"\n"other": "old_field"\n`,
        ),
      ).toBe(
        `"Authorization": "Bearer \${LOREDESK_TOKEN}"\n"token": "[REDACTED]"\n"other": "old_field"\n`,
      );
    } finally {
      process.chdir(prevCwd);
    }
  });

  it.skipIf(process.platform === "win32")(
    "tightens existing 0o644 file to 0o600 when writing a secret and sets 0o600 on backups containing secrets",
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "loredesk-c151-mode-"));
      cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

      // 1. Existing 0o644 file without secret -> updated with containsSecret: true -> both file and backup become 0o600
      const targetPath = join(tempDir, "claude.json");
      const origPlain = Buffer.from('{"theme":"dark"}\n', "utf8");
      await writeFile(targetPath, origPlain, { mode: 0o644 });
      await chmod(targetPath, 0o644);
      expect((await stat(targetPath)).mode & 0o777).toBe(0o644);

      const res1 = await writeFileAtomicallyWithBackup({
        filePath: targetPath,
        content: '{"headers":{"Authorization":"Bearer ld_secret_123"}}\n',
        existed: true,
        originalBytes: origPlain,
        originalMode: 0o644,
        containsSecret: true,
      });
      expect((await stat(targetPath)).mode & 0o777).toBe(0o600);
      expect(res1.backupPath).not.toBeNull();
      expect((await stat(res1.backupPath ?? "")).mode & 0o777).toBe(0o600);

      // 2. Existing 0o644 file WITH a Bearer/ld_ secret -> updated with containsSecret: false -> backup is still 0o600
      const secretFilePath = join(tempDir, "secret-before.json");
      const origWithSecret = Buffer.from(
        '{"headers":{"Authorization":"Bearer ld_prior_secret_456"}}\n',
        "utf8",
      );
      await writeFile(secretFilePath, origWithSecret, { mode: 0o644 });
      await chmod(secretFilePath, 0o644);

      const res2 = await writeFileAtomicallyWithBackup({
        filePath: secretFilePath,
        content: '{"command":"npx"}\n',
        existed: true,
        originalBytes: origWithSecret,
        originalMode: 0o644,
        containsSecret: false,
      });
      expect(res2.backupPath).not.toBeNull();
      expect((await stat(res2.backupPath ?? "")).mode & 0o777).toBe(0o600);
      expect((await stat(secretFilePath)).mode & 0o777).toBe(0o644);

      // 3. Existing 0o644 file with non-ld_ Bearer secret -> backup is still 0o600
      const bearerFilePath = join(tempDir, "bearer-before.json");
      const origWithBearer = Buffer.from(
        '{"headers":{"Authorization":"Bearer custom_secret_token"}}\n',
        "utf8",
      );
      await writeFile(bearerFilePath, origWithBearer, { mode: 0o644 });
      await chmod(bearerFilePath, 0o644);

      const res3 = await writeFileAtomicallyWithBackup({
        filePath: bearerFilePath,
        content: '{"command":"npx"}\n',
        existed: true,
        originalBytes: origWithBearer,
        originalMode: 0o644,
        containsSecret: false,
      });
      expect(res3.backupPath).not.toBeNull();
      expect((await stat(res3.backupPath ?? "")).mode & 0o777).toBe(0o600);

      // 4. End-to-end CLI: existing 0o644 ~/.claude.json tightened to 0o600 after writing remote token
      const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c151-e2e-mode-home-"));
      const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c151-e2e-mode-cwd-"));
      cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
      cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

      const claudePath = join(tempHome, ".claude.json");
      await writeFile(claudePath, '{"existing":true}\n', { mode: 0o644 });
      await chmod(claudePath, 0o644);
      expect((await stat(claudePath)).mode & 0o777).toBe(0o644);

      const dbPath = join(tempCwd, "lore.db");
      const server = await startNodeServer({
        dbPath,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        uiDir: false,
        writeDiscovery: false,
      });
      cleanups.push(() => server.close());

      const prevCwd = process.cwd();
      process.chdir(tempCwd);
      try {
        const res = await captureCli(
          ["connect", "--client", "claude", "--url", server.url, "--db", dbPath, "--json"],
          { env: { HOME: tempHome, PATH: "" } },
        );
        expect(res.code).toBe(0);
        const parsed = JSON.parse(res.stdout) as ConnectSetupResult;
        expect(parsed.clients[0]?.action).toBe("updated");
        expect(parsed.clients[0]?.backupPath).not.toBeNull();
        expect((await stat(claudePath)).mode & 0o777).toBe(0o600);
        expect((await stat(parsed.clients[0]?.backupPath ?? "")).mode & 0o777).toBe(0o600);
      } finally {
        process.chdir(prevCwd);
      }
    },
  );

  it("supports positional client targeting, --config, --no-verify, live MCP initialize verification, and error guards", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c189-pos-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c189-pos-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const dbPath = join(tempCwd, "desk.db");
    const absDb = resolve(dbPath);
    const customConfigPath = join(tempCwd, "custom", "claude_desktop_config.json");
    const xdgConfigHome = join(tempHome, "xdg");
    const env = { HOME: tempHome, XDG_CONFIG_HOME: xdgConfigHome, PATH: "" };

    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      // 1. Positional dry-run: prints diff, writes nothing, marks verification skipped (dry-run)
      const dryRes = await captureCli(
        ["connect", "claude-code", "--dry-run", "--db", dbPath, "--json"],
        { env },
      );
      expect(dryRes.code).toBe(0);
      expect(dryRes.stderr).toBe("");
      const dryJson = JSON.parse(dryRes.stdout) as ConnectSetupResult;
      expect(dryJson.ok).toBe(true);
      expect(dryJson.clients).toHaveLength(1);
      expect(dryJson.clients[0]?.client).toBe("claude-code");
      expect(dryJson.clients[0]?.action).toBe("planned_create");
      expect(dryJson.verification).toEqual({
        status: "skipped",
        transport: null,
        protocolVersion: null,
        serverName: null,
        serverVersion: null,
        reason: "dry-run",
      });
      expect(existsSync(join(tempHome, ".claude.json"))).toBe(false);
      expect(existsSync(dbPath)).toBe(false);

      // 2. Positional claude-desktop with --config <path>: creates config + runs live MCP initialize verification
      const desktopRes = await captureCli(
        ["connect", "claude-desktop", "--config", customConfigPath, "--db", dbPath, "--json"],
        { env },
      );
      expect(desktopRes.code, desktopRes.stderr).toBe(0);
      expect(desktopRes.stderr).toBe("");
      const desktopJson = JSON.parse(desktopRes.stdout) as ConnectSetupResult;
      expect(desktopJson.ok).toBe(true);
      expect(desktopJson.clients).toHaveLength(1);
      expect(desktopJson.clients[0]?.client).toBe("claude-desktop");
      expect(desktopJson.clients[0]?.actor).toBe("agent:claude-desktop");
      expect(desktopJson.clients[0]?.configPath).toBe(resolve(customConfigPath));
      expect(desktopJson.clients[0]?.action).toBe("created");
      expect(desktopJson.verification?.status).toBe("ok");
      expect(desktopJson.verification?.transport).toBe("stdio");
      expect(desktopJson.verification?.protocolVersion).toBeTruthy();
      expect(desktopJson.verification?.serverName).toBeTruthy();

      const writtenDesktop = JSON.parse(await readFile(customConfigPath, "utf8")) as {
        mcpServers: { loredesk: { command: string; args: string[] } };
      };
      expect(writtenDesktop.mcpServers.loredesk).toEqual({
        command: "npx",
        args: ["-y", "loredesk", "mcp", "--as", "agent:claude-desktop", "--db", absDb],
      });

      // Positional --status with --config checks the custom path
      const desktopStatus = await captureCli(
        [
          "connect",
          "claude-desktop",
          "--status",
          "--config",
          customConfigPath,
          "--db",
          dbPath,
          "--json",
        ],
        { env },
      );
      expect(desktopStatus.code).toBe(0);
      const desktopStatusJson = JSON.parse(desktopStatus.stdout) as ConnectStatusReport;
      expect(desktopStatusJson.clients).toHaveLength(1);
      expect(desktopStatusJson.clients[0]?.status).toBe("connected");
      expect(desktopStatusJson.clients[0]?.configPath).toBe(resolve(customConfigPath));

      // Idempotent second run on claude-desktop --config: unchanged, no backup created
      const desktopSecond = await captureCli(
        ["connect", "claude-desktop", "--config", customConfigPath, "--db", dbPath],
        { env },
      );
      expect(desktopSecond.code).toBe(0);
      expect(desktopSecond.stdout).toContain("unchanged");
      expect(desktopSecond.stdout).toContain("MCP handshake: OK");
      expect(desktopSecond.stdout).toContain("Next step: restart Claude Desktop");
      expect(await listBackupFiles(join(tempCwd, "custom"))).toEqual([]);

      // 3. Positional cursor with --no-verify: skips verification cleanly
      const cursorRes = await captureCli(
        ["connect", "cursor", "--no-verify", "--db", dbPath, "--json"],
        { env },
      );
      expect(cursorRes.code).toBe(0);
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

      // 4. Positional codex: writes TOML + runs live verification
      const codexRes = await captureCli(["connect", "codex", "--db", dbPath, "--json"], { env });
      expect(codexRes.code, codexRes.stderr).toBe(0);
      const codexJson = JSON.parse(codexRes.stdout) as ConnectSetupResult;
      expect(codexJson.ok).toBe(true);
      expect(codexJson.clients[0]?.client).toBe("codex");
      expect(codexJson.verification?.status).toBe("ok");

      // 5. Validation errors: unknown client, positional + --client, positional + --print, --config errors, --no-verify errors
      const unknownRes = await captureCli(["connect", "vscode"], { env });
      expect(unknownRes.code).toBe(1);
      expect(unknownRes.stderr).toContain("Unknown client 'vscode'");
      expect(unknownRes.stderr).toContain("claude-desktop");
      expect(unknownRes.stderr).toContain("agent:<name>");

      const bothClientRes = await captureCli(["connect", "claude-code", "--client", "cursor"], {
        env,
      });
      expect(bothClientRes.code).toBe(1);
      expect(bothClientRes.stderr).toContain(
        "Cannot specify both a positional client and --client.",
      );

      const posPrintRes = await captureCli(["connect", "claude-code", "--print"], { env });
      expect(posPrintRes.code).toBe(1);
      expect(posPrintRes.stderr).toContain("--print");

      const configPrintRes = await captureCli(
        ["connect", "--print", "--config", customConfigPath],
        {
          env,
        },
      );
      expect(configPrintRes.code).toBe(1);
      expect(configPrintRes.stderr).toContain("--print");

      const configMultiRes = await captureCli(
        ["connect", "--client", "claude,cursor", "--config", customConfigPath],
        { env },
      );
      expect(configMultiRes.code).toBe(1);
      expect(configMultiRes.stderr).toContain("--config requires a single target client");

      const configZeroRes = await captureCli(["connect", "--config", customConfigPath], {
        env: { HOME: join(tempHome, "empty-home"), PATH: "" },
      });
      expect(configZeroRes.code).toBe(1);
      expect(configZeroRes.stderr).toContain("--config requires a single target client");

      const noVerifyPrintRes = await captureCli(["connect", "--print", "--no-verify"], { env });
      expect(noVerifyPrintRes.code).toBe(1);
      expect(noVerifyPrintRes.stderr).toContain("--no-verify");

      const noVerifyStatusRes = await captureCli(["connect", "--status", "--no-verify"], { env });
      expect(noVerifyStatusRes.code).toBe(1);
      expect(noVerifyStatusRes.stderr).toContain("--no-verify");
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("verifies local in-process fallback and remote HTTP MCP initialize handshakes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "loredesk-c189-verify-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const dbPath = join(tempDir, "lore.db");

    // 1. Local in-process fallback (simulating unbuilt src/ when dist/bin.js does not exist)
    const inProc = await verifyLocalMcpHandshake({
      actor: "agent:claude-desktop",
      dbPath,
      binPath: null,
    });
    expect(inProc.status).toBe("ok");
    expect(inProc.transport).toBe("stdio");
    expect(inProc.protocolVersion).toBeTruthy();
    expect(inProc.serverName).toBe("loredesk");
    expect(inProc.reason).toBeNull();

    // 2. Remote HTTP verification against a live token-mode server
    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const issued = await server.desk.actors.issueToken("agent:claude-desktop");
    expect(issued.token).toMatch(/^ld_/);

    // Without token -> 401 -> skipped
    const skipped = await verifyRemoteMcpHandshake({
      mcpUrl: `${server.url}/mcp`,
    });
    expect(skipped.status).toBe("skipped");
    expect(skipped.transport).toBe("http");
    expect(skipped.reason).toContain("no bearer token");

    // With valid token -> ok
    const ok = await verifyRemoteMcpHandshake({
      mcpUrl: `${server.url}/mcp`,
      token: issued.token,
    });
    expect(ok.status).toBe("ok");
    expect(ok.transport).toBe("http");
    expect(ok.protocolVersion).toBeTruthy();
    expect(ok.serverName).toBe("loredesk");

    // With invalid token -> 401 -> failed
    const bad = await verifyRemoteMcpHandshake({
      mcpUrl: `${server.url}/mcp`,
      token: "ld_invalid_token_value",
    });
    expect(bad.status).toBe("failed");
    expect(bad.transport).toBe("http");
    expect(bad.reason).toContain("HTTP 401");
  });

  it("redacts unrelated API keys/tokens/secrets in JSON and TOML diffs while keeping files untouched and preserving *_env_var and env placeholders", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "loredesk-c189-secrets-home-"));
    const tempCwd = await mkdtemp(join(tmpdir(), "loredesk-c189-secrets-cwd-"));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true }));
    cleanups.push(() => rm(tempCwd, { recursive: true, force: true }));

    const openaiKey = "sk-proj-supersecret-openai-99999";
    const githubTok = "ghp_supersecretgithubtoken123456";
    const apiSecret = "api_secret_value_abc123";
    const xApiKey = "x_api_key_secret_xyz789";
    const dbPassword = "hunter2_secret_password";
    const clientSecret = "oauth_client_secret_4242";

    const claudePath = join(tempHome, ".claude.json");
    const origClaude = `${JSON.stringify(
      {
        mcpServers: {
          openai: {
            command: "npx",
            args: ["-y", "openai-mcp"],
            env: {
              OPENAI_API_KEY: openaiKey,
              GITHUB_TOKEN: githubTok,
              API_SECRET: apiSecret,
              KEEP_PLACEHOLDER_1: "$OPENAI_API_KEY",
              KEEP_PLACEHOLDER_2: `\${GITHUB_TOKEN}`,
              KEEP_PLACEHOLDER_3: `\${env:API_SECRET}`,
            },
            headers: {
              "x-api-key": xApiKey,
            },
            password: dbPassword,
            client_secret: clientSecret,
          },
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(claudePath, origClaude, "utf8");

    const codexDir = join(tempHome, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    const origCodex = [
      "[mcp_servers.other]",
      'url = "https://other.example.com/mcp"',
      'bearer_token_env_var = "LOREDESK_TOKEN"',
      `env = { OPENAI_API_KEY = "${openaiKey}", GITHUB_TOKEN = '${githubTok}' }`,
      `client_secret = "${clientSecret}"`,
      `password = '${dbPassword}'`,
      "",
    ].join("\n");
    await writeFile(codexPath, origCodex, "utf8");

    const env = { HOME: tempHome, PATH: "" };
    const prevCwd = process.cwd();
    process.chdir(tempCwd);
    try {
      const jsonDry = await captureCli(["connect", "claude-code", "--dry-run"], { env });
      expect(jsonDry.code).toBe(0);
      for (const secret of [openaiKey, githubTok, apiSecret, xApiKey, dbPassword, clientSecret]) {
        expect(jsonDry.stdout).not.toContain(secret);
      }
      expect(await readFile(claudePath, "utf8")).toBe(origClaude);

      const tomlDry = await captureCli(["connect", "codex", "--dry-run"], { env });
      expect(tomlDry.code).toBe(0);
      for (const secret of [openaiKey, githubTok, clientSecret, dbPassword]) {
        expect(tomlDry.stdout).not.toContain(secret);
      }
      expect(await readFile(codexPath, "utf8")).toBe(origCodex);

      // Direct unit check on redactConnectSecrets for JSON + TOML + env placeholders + *_env_var
      const sample = [
        '  "OPENAI_API_KEY": "sk-live-secret-1",',
        '  "GITHUB_TOKEN": "ghp_secret_2",',
        '  "API_SECRET": "sec_3",',
        '  "x-api-key": "key_4",',
        '  "password": "pw_5",',
        '  "client_secret": "cs_6",',
        '  "OPENAI_API_KEY": "$OPENAI_API_KEY",',
        `  "GITHUB_TOKEN": "\${GITHUB_TOKEN}",`,
        `  "API_SECRET": "\${env:API_SECRET}",`,
        'bearer_token_env_var = "LOREDESK_TOKEN"',
        'OPENAI_API_KEY = "sk-toml-secret-7"',
        "GITHUB_TOKEN = 'ghp_toml_secret_8'",
      ].join("\n");
      const redacted = redactConnectSecrets(sample);
      expect(redacted).toContain('"OPENAI_API_KEY": "[REDACTED]"');
      expect(redacted).toContain('"GITHUB_TOKEN": "[REDACTED]"');
      expect(redacted).toContain('"API_SECRET": "[REDACTED]"');
      expect(redacted).toContain('"x-api-key": "[REDACTED]"');
      expect(redacted).toContain('"password": "[REDACTED]"');
      expect(redacted).toContain('"client_secret": "[REDACTED]"');
      expect(redacted).toContain('"OPENAI_API_KEY": "$OPENAI_API_KEY"');
      expect(redacted).toContain(`"GITHUB_TOKEN": "\${GITHUB_TOKEN}"`);
      expect(redacted).toContain(`"API_SECRET": "\${env:API_SECRET}"`);
      expect(redacted).toContain('bearer_token_env_var = "LOREDESK_TOKEN"');
      expect(redacted).toContain('OPENAI_API_KEY = "[REDACTED]"');
      expect(redacted).toContain("GITHUB_TOKEN = '[REDACTED]'");
      expect(redacted).not.toContain("sk-live-secret-1");
      expect(redacted).not.toContain("sk-toml-secret-7");
      expect(redacted).not.toContain("ghp_toml_secret_8");
    } finally {
      process.chdir(prevCwd);
    }
  });
});
