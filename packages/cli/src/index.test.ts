import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { createTarGz, openDesk } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ConnectOutput,
  formatHelp,
  formatStartupBanner,
  normalizeCloneBundleUrl,
  parseCliArgs,
  runCli,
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

describe("loredesk CLI", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("parses flags with LOREDESK_* env var fallbacks and flag precedence", () => {
    const fromEnv = parseCliArgs(["serve"], {
      LOREDESK_DB: "/tmp/env.db",
      LOREDESK_PORT: "5555",
      LOREDESK_HOST: "0.0.0.0",
      LOREDESK_AS: "agent:env",
      LOREDESK_AGENT_WRITES: "draft",
      LOREDESK_URL: "http://127.0.0.1:5555",
      LOREDESK_TOKEN: "ld_abc",
      LOREDESK_REQUIRE_TOKEN: "1",
    });
    expect(fromEnv.config).toEqual({
      dbPath: "/tmp/env.db",
      port: 5555,
      host: "0.0.0.0",
      actor: "agent:env",
      agentWrites: "draft",
      url: "http://127.0.0.1:5555",
      token: "ld_abc",
      requireToken: true,
      publicRead: false,
      publicRateLimit: 600,
      publicUrl: undefined,
      trustProxy: false,
      headless: false,
      noMcp: false,
      sleep: {
        maxOps: 200,
        protect: "human",
        readsScratch: false,
      },
    });

    const publicFromEnv = parseCliArgs(["serve"], {
      LOREDESK_PUBLIC_READ: "1",
      LOREDESK_PUBLIC_RATE_LIMIT: "60",
      LOREDESK_PUBLIC_URL: "https://docs.example.com/",
      LOREDESK_TRUST_PROXY: "1",
    });
    expect(publicFromEnv.config.publicRead).toBe(true);
    expect(publicFromEnv.config.publicRateLimit).toBe(60);
    expect(publicFromEnv.config.publicUrl).toBe("https://docs.example.com");
    expect(publicFromEnv.config.trustProxy).toBe(true);

    const publicFromFlags = parseCliArgs(
      [
        "serve",
        "--public-read",
        "--public-rate-limit",
        "0",
        "--public-url",
        "https://kb.example.com/desk///",
        "--trust-proxy",
      ],
      {
        LOREDESK_PUBLIC_RATE_LIMIT: "60",
        LOREDESK_PUBLIC_URL: "https://docs.example.com",
        LOREDESK_TRUST_PROXY: "0",
      },
    );
    expect(publicFromFlags.config.publicRead).toBe(true);
    expect(publicFromFlags.config.publicRateLimit).toBe(0);
    expect(publicFromFlags.config.publicUrl).toBe("https://kb.example.com/desk");
    expect(publicFromFlags.config.trustProxy).toBe(true);

    expect(() => parseCliArgs(["serve", "--public-url", "ftp://docs.example.com"])).toThrow(
      /Invalid --public-url/,
    );
    expect(() => parseCliArgs(["serve", "--public-url", "https://docs.example.com?a=1"])).toThrow(
      /Invalid --public-url/,
    );
    expect(() => parseCliArgs(["serve", "--public-url", "https://docs.example.com#top"])).toThrow(
      /Invalid --public-url/,
    );
    expect(() =>
      parseCliArgs(["serve", "--public-url", "https://user:pass@docs.example.com"]),
    ).toThrow(/Invalid --public-url/);
    expect(() => parseCliArgs(["serve", "--public-url", ""])).toThrow(/Invalid --public-url/);
    expect(() => parseCliArgs(["serve"], { LOREDESK_PUBLIC_URL: "not-a-url" })).toThrow(
      /Invalid --public-url/,
    );
    expect(() => parseCliArgs(["serve"], { LOREDESK_TRUST_PROXY: "maybe" })).toThrow(
      /Invalid LOREDESK_TRUST_PROXY/,
    );
    expect(() => parseCliArgs(["serve", "--public-rate-limit=-5"])).toThrow(
      /Invalid --public-rate-limit/,
    );
    expect(() => parseCliArgs(["serve"], { LOREDESK_PUBLIC_RATE_LIMIT: "-5" })).toThrow(
      /Invalid --public-rate-limit/,
    );
    expect(() => parseCliArgs(["serve", "--public-rate-limit", "fast"])).toThrow(
      /Invalid --public-rate-limit/,
    );
    expect(formatHelp()).toContain("--public-read");
    expect(formatHelp()).toContain("--public-rate-limit");
    expect(formatHelp()).toContain("--public-url");
    expect(formatHelp()).toContain("default 600");
    expect(formatHelp()).toContain("--trust-proxy");

    const overridden = parseCliArgs(
      [
        "mcp",
        "--db",
        "./flag.db",
        "--port",
        "4848",
        "--as",
        "agent:flag",
        "--agent-writes",
        "published",
      ],
      {
        LOREDESK_DB: "/tmp/env.db",
        LOREDESK_PORT: "5555",
        LOREDESK_AS: "agent:env",
        LOREDESK_AGENT_WRITES: "draft",
      },
    );
    expect(overridden.command).toBe("mcp");
    expect(overridden.config.dbPath).toBe("./flag.db");
    expect(overridden.config.port).toBe(4848);
    expect(overridden.config.actor).toBe("agent:flag");
    expect(overridden.config.agentWrites).toBe("published");
  });

  it("formats startup banner with auth mode, local proxy warning, and unspecified bind host guidance", () => {
    const localBanner = formatStartupBanner({
      url: "http://127.0.0.1:4747",
      host: "127.0.0.1",
      dbPath: "/tmp/lore.db",
      firstRun: true,
      agentWrites: "published",
      authMode: "local",
    });
    expect(localBanner).toContain("listening on http://127.0.0.1:4747");
    expect(localBanner).toContain("Web UI:   http://127.0.0.1:4747");
    expect(localBanner).toContain("REST API: http://127.0.0.1:4747/api/v1");
    expect(localBanner).toContain("MCP HTTP: http://127.0.0.1:4747/mcp");
    expect(localBanner).toContain("/tmp/lore.db (created)");
    expect(localBanner).toContain("Auth:     local");
    expect(localBanner).toContain("Warning:");
    expect(localBanner).toContain("reverse proxy or tunnel");
    expect(localBanner).toContain("--require-token");
    expect(localBanner).toContain(
      "claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant",
    );

    const anyIpv4Banner = formatStartupBanner({
      url: "http://0.0.0.0:4747",
      host: "0.0.0.0",
      dbPath: "/tmp/lore.db",
      firstRun: false,
      agentWrites: "published",
      authMode: "token",
      lanAddresses: ["192.168.1.50"],
    });
    expect(anyIpv4Banner).toContain("listening on http://<desk-host>:4747");
    expect(anyIpv4Banner).toContain("Web UI:   http://<desk-host>:4747");
    expect(anyIpv4Banner).toContain("REST API: http://<desk-host>:4747/api/v1");
    expect(anyIpv4Banner).toContain("MCP HTTP: http://<desk-host>:4747/mcp");
    expect(anyIpv4Banner).not.toContain("http://0.0.0.0");
    expect(anyIpv4Banner).toContain("Auth:     token");
    expect(anyIpv4Banner).toContain("Warning:");
    expect(anyIpv4Banner).toContain("non-loopback");
    expect(anyIpv4Banner).toContain(
      "loredesk connect agent:assistant --url http://<desk-host>:4747",
    );
    expect(anyIpv4Banner).toContain("Substitute <desk-host>");
    expect(anyIpv4Banner).toContain("192.168.1.50");

    const anyIpv6Banner = formatStartupBanner({
      url: "http://[::]:4747",
      host: "::",
      dbPath: "/tmp/lore.db",
      firstRun: false,
      agentWrites: "published",
      authMode: "token",
      lanAddresses: [],
    });
    expect(anyIpv6Banner).toContain("listening on http://<desk-host>:4747");
    expect(anyIpv6Banner).toContain("Web UI:   http://<desk-host>:4747");
    expect(anyIpv6Banner).toContain("REST API: http://<desk-host>:4747/api/v1");
    expect(anyIpv6Banner).toContain("MCP HTTP: http://<desk-host>:4747/mcp");
    expect(anyIpv6Banner).not.toContain("http://[::]");
    expect(anyIpv6Banner).toContain(
      "loredesk connect agent:assistant --url http://<desk-host>:4747",
    );
    expect(anyIpv6Banner).toContain("Substitute <desk-host>");

    const concreteRemoteBanner = formatStartupBanner({
      url: "http://192.168.1.50:4747",
      host: "192.168.1.50",
      dbPath: "/tmp/lore.db",
      firstRun: false,
      agentWrites: "published",
      authMode: "token",
    });
    expect(concreteRemoteBanner).toContain("listening on http://192.168.1.50:4747");
    expect(concreteRemoteBanner).toContain("Web UI:   http://192.168.1.50:4747");
    expect(concreteRemoteBanner).toContain("REST API: http://192.168.1.50:4747/api/v1");
    expect(concreteRemoteBanner).toContain("MCP HTTP: http://192.168.1.50:4747/mcp");
    expect(concreteRemoteBanner).toContain(
      "loredesk connect agent:assistant --url http://192.168.1.50:4747",
    );

    const publicReadBanner = formatStartupBanner({
      url: "http://0.0.0.0:4747",
      host: "0.0.0.0",
      dbPath: "/tmp/lore.db",
      firstRun: false,
      agentWrites: "published",
      authMode: "public-read",
      lanAddresses: ["192.168.1.50"],
    });
    expect(publicReadBanner).toContain(
      "Auth:     public-read (anonymous read-only; writes require Bearer token)",
    );
    expect(publicReadBanner).toContain("public-read mode allows anonymous reads");
    expect(publicReadBanner).toContain(
      "loredesk connect agent:assistant --url http://<desk-host>:4747",
    );
  });

  it("runs import, actor add, tasks --mine, history, diff, tag, revert, and export", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const fixtureDir = resolve(process.cwd(), "fixtures/okf/minimal");

    // import using LOREDESK_DB env var
    const imp = await captureCli(["import", fixtureDir, "--as", "human:patryk"], {
      env: { LOREDESK_DB: dbPath },
    });
    expect(imp.code).toBe(0);
    expect(imp.stdout).toContain("Imported");

    // actor add --print-token + actor list
    const actorAdd = await captureCli([
      "actor",
      "add",
      "agent:sales",
      "--print-token",
      "--db",
      dbPath,
    ]);
    expect(actorAdd.code).toBe(0);
    expect(actorAdd.stdout).toContain("Added actor agent:sales");
    expect(actorAdd.stdout).toMatch(/Token: ld_/);

    const actorList = await captureCli(["actor", "list", "--db", dbPath]);
    expect(actorList.code).toBe(0);
    expect(actorList.stdout).toContain("agent:sales");

    // Write two versions of a concept + create a task for human:patryk
    const desk = await openDesk({ path: dbPath });
    try {
      await desk.changes.write("agent:sales", {
        id: "company/discounts",
        type: "Policy",
        title: "Discounts",
        body: "Max 10% discount.",
        log: "v1 discounts",
      });
      await desk.changes.write("agent:sales", {
        id: "company/discounts",
        type: "Policy",
        title: "Discount Policy",
        body: "Max 10% discount.\nAbove 10% needs approval.",
        expected_version: 1,
        log: "v2 approval rule",
      });
      await desk.tasks.taskCreate("agent:sales", {
        title: "Approve ACME discount",
        body: "Please approve 12%.",
        assignee: "human:patryk",
        priority: 1,
      });
    } finally {
      await desk.close();
    }

    // tasks --mine
    const tasksRes = await captureCli(["tasks", "--mine", "--db", dbPath, "--as", "human:patryk"]);
    expect(tasksRes.code).toBe(0);
    expect(tasksRes.stdout).toContain("Approve ACME discount");

    // history
    const histRes = await captureCli(["history", "company/discounts", "--db", dbPath]);
    expect(histRes.code).toBe(0);
    expect(histRes.stdout).toContain("v2");
    expect(histRes.stdout).toContain("v1");

    // diff
    const diffRes = await captureCli(["diff", "company/discounts", "1", "2", "--db", dbPath]);
    expect(diffRes.code).toBe(0);
    expect(diffRes.stdout).toContain("title:");
    expect(diffRes.stdout).toContain("Above 10% needs approval.");

    // tag
    const tagRes = await captureCli([
      "tag",
      "before-revert",
      "--db",
      dbPath,
      "--as",
      "human:patryk",
    ]);
    expect(tagRes.code).toBe(0);
    expect(tagRes.stdout).toContain("as before-revert");

    // revert
    const revertRes = await captureCli([
      "revert",
      "company/discounts@1",
      "--db",
      dbPath,
      "--as",
      "human:patryk",
    ]);
    expect(revertRes.code).toBe(0);
    expect(revertRes.stdout).toContain("Reverted company/discounts@1");

    // export (as of tag before-revert)
    const exportDir = join(dir, "exported");
    const exportRes = await captureCli([
      "export",
      exportDir,
      "--as-of",
      "before-revert",
      "--db",
      dbPath,
    ]);
    expect(exportRes.code).toBe(0);
    expect(exportRes.stdout).toContain("Exported");
    expect(await readFile(join(exportDir, "index.md"), "utf8")).toContain('okf_version: "0.1"');
    expect(await readFile(join(exportDir, "company/discounts.md"), "utf8")).toContain(
      "Above 10% needs approval.",
    );
  });

  it("serves HTTP on ephemeral port, prints startup banner, and shuts down cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-serve-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const ac = new AbortController();

    let stdout = "";
    let stderr = "";
    const runPromise = runCli(["--db", dbPath, "--port", "0"], {
      stdout: (chunk) => {
        stdout += chunk;
        if (stdout.includes("Press Ctrl+C to stop.")) {
          ac.abort();
        }
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
      signal: ac.signal,
    });

    const code = await runPromise;
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("(created)");
    expect(stdout).toContain("claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant");
  });

  it("prints <desk-host> placeholder across all banner URLs when serving on 0.0.0.0 or ::", async () => {
    for (const host of ["0.0.0.0", "::"]) {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-serve-any-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const dbPath = join(dir, "lore.db");
      const ac = new AbortController();

      let stdout = "";
      let stderr = "";
      const code = await runCli(["--db", dbPath, "--host", host, "--port", "0"], {
        stdout: (chunk) => {
          stdout += chunk;
          if (stdout.includes("Press Ctrl+C to stop.")) {
            ac.abort();
          }
        },
        stderr: (chunk) => {
          stderr += chunk;
        },
        signal: ac.signal,
      });

      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout).not.toContain("http://0.0.0.0");
      expect(stdout).not.toContain("http://[::]");
      expect(stdout).toMatch(/listening on http:\/\/<desk-host>:\d+/);
      expect(stdout).toMatch(/Web UI:\s+http:\/\/<desk-host>:\d+/);
      expect(stdout).toMatch(/REST API:\s+http:\/\/<desk-host>:\d+\/api\/v1/);
      expect(stdout).toMatch(/MCP HTTP:\s+http:\/\/<desk-host>:\d+\/mcp/);
      expect(stdout).toMatch(/loredesk connect agent:assistant --url http:\/\/<desk-host>:\d+/);
      expect(stdout).toContain("Substitute <desk-host>");
    }
  });

  it("fails cleanly when mcp is missing --as or --require-token has no token", async () => {
    const res = await captureCli(["mcp"], { env: {} });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("--as");

    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-mcp-req-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const reqTokenRes = await captureCli(
      ["mcp", "--require-token", "--as", "agent:x", "--db", dbPath],
      { env: {} },
    );
    expect(reqTokenRes.code).toBe(1);
    expect(reqTokenRes.stderr).toContain("requires an actor token");
  });

  it("includes connect and --require-token in CLI help", async () => {
    const help = formatHelp();
    expect(help).toContain("loredesk connect <actor>");
    expect(help).toContain("--require-token");
    expect(help).toContain("LOREDESK_REQUIRE_TOKEN");
    expect(help).toContain("LOREDESK_WEBHOOK_ALLOW_PRIVATE");
    expect(help).toContain("--rotate");

    const cliHelp = await captureCli(["--help"], { env: {} });
    expect(cliHelp.code).toBe(0);
    expect(cliHelp.stdout).toContain("LOREDESK_WEBHOOK_ALLOW_PRIVATE");
  });

  it("loredesk connect prints local stdio snippets without issuing a token and includes custom --db", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-connect-local-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "custom.db");

    // Local connect with custom --db
    const res = await captureCli(["connect", "agent:sales", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const absDb = resolve(dbPath);
    expect(res.stdout).toContain(
      `claude mcp add loredesk -- npx -y loredesk mcp --as agent:sales --db ${absDb}`,
    );
    expect(res.stdout).toContain(
      `codex mcp add loredesk -- npx -y loredesk mcp --as agent:sales --db ${absDb}`,
    );
    expect(res.stdout).toContain(
      JSON.stringify({
        mcpServers: {
          loredesk: {
            command: "npx",
            args: ["-y", "loredesk", "mcp", "--as", "agent:sales", "--db", absDb],
          },
        },
      }),
    );
    expect(res.stdout).toContain("loredesk connect agent:sales --url");

    // Actor was created without issuing a token
    const desk = await openDesk({ path: dbPath });
    try {
      const actor = await desk.actors.getActor("agent:sales");
      expect(actor?.id).toBe("agent:sales");
      expect(actor?.has_token).toBe(false);
    } finally {
      await desk.close();
    }

    // --json shape for local mode
    const jsonRes = await captureCli(["connect", "agent:sales", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as ConnectOutput;
    expect(parsed).toEqual({
      actor: "agent:sales",
      mode: "local",
      url: null,
      mcpUrl: null,
      token: null,
      tokenIssued: false,
      snippets: {
        claudeCode: `claude mcp add loredesk -- npx -y loredesk mcp --as agent:sales --db ${absDb}`,
        codex: `codex mcp add loredesk -- npx -y loredesk mcp --as agent:sales --db ${absDb}`,
        cursor: JSON.stringify({
          mcpServers: {
            loredesk: {
              command: "npx",
              args: ["-y", "loredesk", "mcp", "--as", "agent:sales", "--db", absDb],
            },
          },
        }),
        custom: `npx -y loredesk mcp --as agent:sales --db ${absDb}`,
      },
    });

    // Default ./lore.db omits --db from snippets
    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      const defaultRes = await captureCli(["connect", "agent:default", "--json"], { env: {} });
      expect(defaultRes.code).toBe(0);
      const defaultParsed = JSON.parse(defaultRes.stdout) as ConnectOutput;
      expect(defaultParsed.snippets.claudeCode).toBe(
        "claude mcp add loredesk -- npx -y loredesk mcp --as agent:default",
      );
      expect(defaultParsed.snippets.codex).toBe(
        "codex mcp add loredesk -- npx -y loredesk mcp --as agent:default",
      );
      expect(defaultParsed.snippets.cursor).toBe(
        '{"mcpServers":{"loredesk":{"command":"npx","args":["-y","loredesk","mcp","--as","agent:default"]}}}',
      );
      expect(defaultParsed.snippets.custom).toBe("npx -y loredesk mcp --as agent:default");
    } finally {
      process.chdir(prevCwd);
    }

    // --rotate without --url fails clearly
    const badRotate = await captureCli(["connect", "agent:sales", "--rotate", "--db", dbPath], {
      env: {},
    });
    expect(badRotate.code).toBe(1);
    expect(badRotate.stderr).toContain("--rotate requires --url");
  });

  it("loredesk connect --url issues token once, avoids silent rotation, rotates with --rotate, and works end-to-end", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-connect-remote-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    // #100: connect --url never creates a missing local DB, so create it first.
    await captureCli(["actor", "list", "--db", dbPath], { env: {} });

    // 1. First connect --url issues a token and normalizes trailing slashes
    const first = await captureCli(
      ["connect", "agent:sales", "--url", "https://desk.example.com///", "--db", dbPath],
      { env: {} },
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toContain("note: could not verify");
    expect(first.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    const tokenMatch = /Token: (ld_[A-Za-z0-9_-]+)/.exec(first.stdout);
    expect(tokenMatch?.[1]).toBeDefined();
    const firstToken = tokenMatch?.[1] ?? "";

    expect(first.stdout).toContain(`export LOREDESK_TOKEN=${firstToken}`);
    expect(first.stdout).toContain(
      `claude mcp add --transport http loredesk https://desk.example.com/mcp --header "Authorization: Bearer ${firstToken}"`,
    );
    expect(first.stdout).toContain(
      '[mcp_servers.loredesk]\n  url = "https://desk.example.com/mcp"\n  bearer_token_env_var = "LOREDESK_TOKEN"',
    );
    expect(first.stdout).toContain(
      `{"mcpServers":{"loredesk":{"url":"https://desk.example.com/mcp","headers":{"Authorization":"Bearer \${env:LOREDESK_TOKEN}"}}}}`,
    );
    expect(first.stdout).toContain("export LOREDESK_URL=https://desk.example.com");
    expect(first.stdout).toContain(
      'curl -H "Authorization: Bearer $LOREDESK_TOKEN" https://desk.example.com/api/v1/orient',
    );
    expect(first.stdout).toContain(
      "npx -y loredesk mcp --url https://desk.example.com --token $LOREDESK_TOKEN",
    );

    // 2. Second connect --url WITHOUT --rotate does NOT rotate; old token stays valid
    const second = await captureCli(
      ["connect", "agent:sales", "--url", "https://desk.example.com", "--db", dbPath],
      { env: {} },
    );
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("already has a token");
    expect(second.stdout).toContain("--rotate");
    expect(second.stdout).toContain(
      'claude mcp add --transport http loredesk https://desk.example.com/mcp --header "Authorization: Bearer <token>"',
    );
    expect(second.stdout).not.toContain(firstToken);

    const secondJson = await captureCli(
      ["connect", "agent:sales", "--url", "https://desk.example.com/", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(secondJson.code).toBe(0);
    const secondParsed = JSON.parse(secondJson.stdout) as ConnectOutput;
    expect(secondParsed).toMatchObject({
      actor: "agent:sales",
      mode: "remote",
      url: "https://desk.example.com",
      mcpUrl: "https://desk.example.com/mcp",
      token: null,
      tokenIssued: false,
    });
    expect(secondParsed.snippets.claudeCode).toBe(
      'claude mcp add --transport http loredesk https://desk.example.com/mcp --header "Authorization: Bearer <token>"',
    );
    expect(secondParsed.snippets.codex).toBe(
      '[mcp_servers.loredesk]\nurl = "https://desk.example.com/mcp"\nbearer_token_env_var = "LOREDESK_TOKEN"',
    );
    expect(secondParsed.snippets.cursor).toBe(
      `{"mcpServers":{"loredesk":{"url":"https://desk.example.com/mcp","headers":{"Authorization":"Bearer \${env:LOREDESK_TOKEN}"}}}}`,
    );

    // Verify firstToken is still valid in DB
    const deskCheck = await openDesk({ path: dbPath });
    try {
      expect(await deskCheck.actors.resolveToken(firstToken)).toBe("agent:sales");
    } finally {
      await deskCheck.close();
    }

    // 3. Connect WITH --rotate invalidates old token and returns new token in --json
    const rotated = await captureCli(
      [
        "connect",
        "agent:sales",
        "--url",
        "https://desk.example.com",
        "--rotate",
        "--db",
        dbPath,
        "--json",
      ],
      { env: {} },
    );
    expect(rotated.code).toBe(0);
    const rotatedParsed = JSON.parse(rotated.stdout) as ConnectOutput;
    expect(rotatedParsed.tokenIssued).toBe(true);
    expect(rotatedParsed.token).toMatch(/^ld_/);
    expect(rotatedParsed.token).not.toBe(firstToken);
    const secondToken = rotatedParsed.token ?? "";

    // Verify against a real token-mode server: old token rejected (401), new token accepted (200)
    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const oldRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${firstToken}` },
    });
    expect(oldRes.status).toBe(401);

    const newRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${secondToken}` },
    });
    expect(newRes.status).toBe(200);
    expect((await newRes.json()) as { actor: string }).toMatchObject({ actor: "agent:sales" });

    // 4. connect --url with unspecified bind host (0.0.0.0 or ::) warns on stderr
    const warnIpv4 = await captureCli(
      ["connect", "agent:sales", "--url", "http://0.0.0.0:4747", "--db", dbPath],
      { env: {} },
    );
    expect(warnIpv4.code).toBe(0);
    expect(warnIpv4.stderr).toContain("0.0.0.0");
    expect(warnIpv4.stderr).toMatch(/warning:/i);

    const warnIpv6 = await captureCli(
      ["connect", "agent:sales", "--url", "http://[::]:4747", "--db", dbPath],
      { env: {} },
    );
    expect(warnIpv6.code).toBe(0);
    expect(warnIpv6.stderr).toContain("::");
    expect(warnIpv6.stderr).toMatch(/warning:/i);
  });

  it("manages actor roles on the desk host via actor role grant/revoke/list and --role on actor add and connect", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-roles-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    expect(formatHelp()).toContain("actor role grant");
    expect(formatHelp()).toContain("--role");

    // 1. actor role grant + list (with and without actor) + revoke
    const grant = await captureCli(
      ["actor", "role", "grant", "agent:night", "sleeper", "--db", dbPath],
      {
        env: {},
      },
    );
    expect(grant.code).toBe(0);
    expect(grant.stdout).toContain("Granted role sleeper to agent:night");

    const listActor = await captureCli(
      ["actor", "role", "list", "agent:night", "--db", dbPath, "--json"],
      {
        env: {},
      },
    );
    expect(listActor.code).toBe(0);
    expect(JSON.parse(listActor.stdout)).toEqual({ actor: "agent:night", roles: ["sleeper"] });

    const listAll = await captureCli(["actor", "role", "list", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(listAll.code).toBe(0);
    expect(JSON.parse(listAll.stdout)).toMatchObject({
      roles: [{ actor: "agent:night", role: "sleeper" }],
    });

    const revoke = await captureCli(
      ["actor", "role", "revoke", "agent:night", "sleeper", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(revoke.code).toBe(0);
    expect(JSON.parse(revoke.stdout)).toEqual({
      actor: "agent:night",
      role: "sleeper",
      revoked: true,
    });

    const listAfterRevoke = await captureCli(
      ["actor", "role", "list", "agent:night", "--db", dbPath],
      {
        env: {},
      },
    );
    expect(listAfterRevoke.code).toBe(0);
    expect(listAfterRevoke.stdout).toContain("No roles granted");

    // 2. actor add --role sleeper (--print-token + --json)
    const addWithRole = await captureCli(
      [
        "actor",
        "add",
        "agent:added-sleeper",
        "--print-token",
        "--role",
        "sleeper",
        "--db",
        dbPath,
        "--json",
      ],
      { env: {} },
    );
    expect(addWithRole.code).toBe(0);
    const addParsed = JSON.parse(addWithRole.stdout) as {
      id: string;
      roles: string[];
      token: string;
    };
    expect(addParsed.id).toBe("agent:added-sleeper");
    expect(addParsed.roles).toEqual(["sleeper"]);
    expect(addParsed.token).toMatch(/^ld_/);

    // 3. connect --role sleeper (local and remote --url)
    const connectLocal = await captureCli(
      ["connect", "agent:local-sleeper", "--role", "sleeper", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(connectLocal.code).toBe(0);
    expect(connectLocal.stderr).toBe("");
    expect(JSON.parse(connectLocal.stdout)).toMatchObject({
      actor: "agent:local-sleeper",
      mode: "local",
      role: "sleeper",
    });

    const connectRemote = await captureCli(
      [
        "connect",
        "agent:remote-sleeper",
        "--url",
        "https://desk.example.com",
        "--role",
        "sleeper",
        "--db",
        dbPath,
        "--json",
      ],
      { env: {} },
    );
    expect(connectRemote.code).toBe(0);
    expect(connectRemote.stderr).toContain(
      `warning: role sleeper granted to agent:remote-sleeper on the local desk at ${resolve(dbPath)}; --url only sets the server address in the printed client snippets`,
    );
    expect(JSON.parse(connectRemote.stdout)).toMatchObject({
      actor: "agent:remote-sleeper",
      mode: "remote",
      tokenIssued: true,
      role: "sleeper",
    });

    // Text mode connect --url --role sleeper also warns on stderr; connect --url without --role does not
    const connectRemoteText = await captureCli(
      [
        "connect",
        "agent:remote-sleeper-text",
        "--url",
        "https://desk.example.com",
        "--role",
        "sleeper",
        "--db",
        dbPath,
      ],
      { env: {} },
    );
    expect(connectRemoteText.code).toBe(0);
    expect(connectRemoteText.stderr).toContain(
      `warning: role sleeper granted to agent:remote-sleeper-text on the local desk at ${resolve(dbPath)}; --url only sets the server address in the printed client snippets`,
    );

    const connectRemoteNoRole = await captureCli(
      ["connect", "agent:remote-regular", "--url", "https://desk.example.com", "--db", dbPath],
      { env: {} },
    );
    expect(connectRemoteNoRole.code).toBe(0);
    expect(connectRemoteNoRole.stderr).not.toContain("warning: role");
    expect(connectRemoteNoRole.stderr).toContain("note: could not verify");
    expect(connectRemoteNoRole.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // Verify granted roles are persisted in SQLite
    const desk = await openDesk({ path: dbPath });
    try {
      expect(await desk.actors.hasRole("agent:added-sleeper", "sleeper")).toBe(true);
      expect(await desk.actors.hasRole("agent:local-sleeper", "sleeper")).toBe(true);
      expect(await desk.actors.hasRole("agent:remote-sleeper", "sleeper")).toBe(true);
      expect(await desk.actors.hasRole("agent:remote-sleeper-text", "sleeper")).toBe(true);
      expect(await desk.actors.hasRole("agent:remote-regular", "sleeper")).toBe(false);
    } finally {
      await desk.close();
    }

    // 4. Unknown role fails cleanly without side-effects
    const badRole = await captureCli(
      ["actor", "role", "grant", "agent:evil", "admin", "--db", dbPath],
      { env: {} },
    );
    expect(badRole.code).toBe(1);
    expect(badRole.stderr).toContain("INVALID_ARGUMENT");

    const badConnectRole = await captureCli(
      ["connect", "agent:evil", "--role", "admin", "--db", dbPath],
      { env: {} },
    );
    expect(badConnectRole.code).toBe(1);
    expect(badConnectRole.stderr).toContain("INVALID_ARGUMENT");
  });

  it("refuses --url on actor role commands and actor add without touching any local DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-role-url-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "must-not-exist.db");

    const cases: string[][] = [
      [
        "actor",
        "role",
        "grant",
        "agent:night",
        "sleeper",
        "--url",
        "http://127.0.0.1:4747",
        "--db",
        dbPath,
      ],
      [
        "actor",
        "role",
        "revoke",
        "agent:night",
        "sleeper",
        "--url",
        "http://127.0.0.1:4747",
        "--db",
        dbPath,
      ],
      ["actor", "role", "list", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["actor", "role", "list", "agent:night", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      [
        "actor",
        "add",
        "agent:night",
        "--role",
        "sleeper",
        "--url",
        "http://127.0.0.1:4747",
        "--db",
        dbPath,
      ],
      ["actor", "add", "agent:plain", "--url", "http://127.0.0.1:4747", "--db", dbPath],
    ];

    for (const argv of cases) {
      const res = await captureCli(argv, { env: {} });
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/--db.*--url is not supported/i);
    }

    // Also refuses when LOREDESK_URL is set via env
    const envUrlRes = await captureCli(
      ["actor", "role", "grant", "agent:night", "sleeper", "--db", dbPath],
      { env: { LOREDESK_URL: "http://127.0.0.1:4747" } },
    );
    expect(envUrlRes.code).toBe(1);
    expect(envUrlRes.stderr).toMatch(/--db.*--url is not supported/i);

    // Must not have created or touched any local DB file
    await expect(readFile(dbPath)).rejects.toThrow();
  });

  it("parses --sleep-every, --sleep-after, --sleep-max-ops, --sleep-protect, --sleep-reads-scratch with env vars and rejects invalid values", () => {
    const defaults = parseCliArgs(["serve"], {});
    expect(defaults.config.sleep).toEqual({
      maxOps: 200,
      protect: "human",
      readsScratch: false,
    });

    const fromEnv = parseCliArgs(["serve"], {
      LOREDESK_SLEEP_EVERY: "24h",
      LOREDESK_SLEEP_AFTER: "150",
      LOREDESK_SLEEP_MAX_OPS: "50",
      LOREDESK_SLEEP_PROTECT: "none",
      LOREDESK_SLEEP_READS_SCRATCH: "1",
    });
    expect(fromEnv.config.sleep).toEqual({
      every: "24h",
      after: 150,
      maxOps: 50,
      protect: "none",
      readsScratch: true,
    });

    const overridden = parseCliArgs(
      [
        "serve",
        "--sleep-every",
        "6h",
        "--sleep-after",
        "25",
        "--sleep-max-ops",
        "100",
        "--sleep-protect",
        "human",
        "--sleep-reads-scratch",
      ],
      {
        LOREDESK_SLEEP_EVERY: "24h",
        LOREDESK_SLEEP_AFTER: "150",
        LOREDESK_SLEEP_MAX_OPS: "50",
        LOREDESK_SLEEP_PROTECT: "none",
        LOREDESK_SLEEP_READS_SCRATCH: "0",
      },
    );
    expect(overridden.config.sleep).toEqual({
      every: "6h",
      after: 25,
      maxOps: 100,
      protect: "human",
      readsScratch: true,
    });

    for (const badArgv of [
      ["serve", "--sleep-every", "0m"],
      ["serve", "--sleep-every", "30"],
      ["serve", "--sleep-every", "1.5h"],
      ["serve", "--sleep-after", "0"],
      ["serve", "--sleep-after", "-5"],
      ["serve", "--sleep-after", "many"],
      ["serve", "--sleep-max-ops", "0"],
      ["serve", "--sleep-max-ops", "-1"],
      ["serve", "--sleep-protect", "strict"],
    ]) {
      expect(() => parseCliArgs(badArgv, {})).toThrow();
    }
    expect(() => parseCliArgs(["serve"], { LOREDESK_SLEEP_READS_SCRATCH: "maybe" })).toThrow(
      /LOREDESK_SLEEP_READS_SCRATCH/,
    );

    const help = formatHelp();
    expect(help).toContain("loredesk sleep --status");
    expect(help).toContain("--sleep-every");
    expect(help).toContain("--sleep-after");
    expect(help).toContain("--sleep-max-ops");
    expect(help).toContain("--sleep-protect");
    expect(help).toContain("--sleep-reads-scratch");
  });

  it("runs loredesk sleep --status on local DB (text and JSON) and refuses --url without touching any DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-sleep-status-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const untouchedDb = join(dir, "untouched.db");

    // 1. Refuses --url without creating or touching any DB
    const urlRefused = await captureCli(
      ["sleep", "--status", "--url", "http://127.0.0.1:4747", "--db", untouchedDb],
      { env: {} },
    );
    expect(urlRefused.code).toBe(1);
    expect(urlRefused.stderr).toMatch(/--db.*--url is not supported/i);
    await expect(readFile(untouchedDb)).rejects.toThrow();

    // 2. Requires --status flag
    const missingFlag = await captureCli(["sleep", "--db", dbPath], { env: {} });
    expect(missingFlag.code).toBe(1);
    expect(missingFlag.stderr).toContain("Usage: loredesk sleep --status");

    // 3. Start a server with triggers so settings are persisted, run a sleep, then inspect --status
    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
      sleep: { every: "24h", after: 5, maxOps: 80, protect: "none", readsScratch: true },
    });
    await server.desk.actors.grantRole("agent:night", "sleeper");
    await server.desk.changes.write("agent:writer", {
      id: "kb/a",
      type: "Note",
      body: "Note A",
    });
    const s1 = await server.desk.sleep.begin("agent:night");
    await server.desk.sleep.apply("agent:night", {
      sleep_id: s1.sleep_id,
      ops: [{ op: "salience", id: "kb/a", value: 0.8 }],
    });
    const ended = await server.desk.sleep.end("agent:night", {
      sleep_id: s1.sleep_id,
      commit: true,
      summary: "Nightly test sleep",
    });
    // Write 2 more changes after the committed sleep
    await server.desk.changes.write("agent:writer", {
      id: "kb/b",
      type: "Note",
      body: "Note B",
    });
    await server.desk.changes.write("agent:writer", {
      id: "kb/c",
      type: "Note",
      body: "Note C",
    });
    await server.close();

    const jsonStatus = await captureCli(["sleep", "--status", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(jsonStatus.code).toBe(0);
    const parsed = JSON.parse(jsonStatus.stdout) as {
      running: unknown;
      recent_sleeps: {
        id: number;
        state: string;
        actor: string;
        ops_count: number;
        head_change: string;
        report_id?: string;
        limits: { max_ops: number; protect: string };
        reads_scratch: boolean;
      }[];
      changes_since_last_sleep: number;
      triggers: {
        persisted: boolean;
        every: string | null;
        after: number | null;
        max_ops: number;
        protect: string;
        reads_scratch: boolean;
      };
      next_due: { due_now: boolean; at: string | null; changes_remaining: number | null };
    };
    expect(parsed.running).toBeNull();
    expect(parsed.changes_since_last_sleep).toBe(2);
    expect(parsed.triggers).toMatchObject({
      persisted: true,
      every: "24h",
      after: 5,
      max_ops: 80,
      protect: "none",
      reads_scratch: true,
    });
    expect(parsed.next_due.changes_remaining).toBe(3);
    expect(parsed.next_due.at).not.toBeNull();
    expect(parsed.recent_sleeps).toHaveLength(1);
    expect(parsed.recent_sleeps[0]).toMatchObject({
      id: s1.sleep_id,
      state: "committed",
      actor: "agent:night",
      ops_count: 1,
      report_id: ended.report_id,
      limits: { max_ops: 80, protect: "none" },
      reads_scratch: true,
    });

    const textStatus = await captureCli(["sleep", "--status", "--db", dbPath], { env: {} });
    expect(textStatus.code).toBe(0);
    expect(textStatus.stdout).toContain("Running: no");
    expect(textStatus.stdout).toContain("every 24h, after 5 changes");
    expect(textStatus.stdout).toContain("reads_scratch=on");
    expect(textStatus.stdout).toContain("in 3 change(s)");
    expect(textStatus.stdout).toContain("agent:night");
    expect(textStatus.stdout).toContain("ops=1");
    expect(textStatus.stdout).toContain(`journal=${ended.report_id}`);
  });

  it("manages path-prefix ACL on the desk host via acl set/unset/list including '' root prefix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-acl-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    expect(formatHelp()).toContain("acl set <actor> <prefix> <none|read|write>");
    expect(formatHelp()).toContain("acl set agent:x '' none");
    expect(formatHelp()).toContain("acl unset");
    expect(formatHelp()).toContain("acl list");

    // Register actors first
    expect(
      (await captureCli(["actor", "add", "agent:shopper", "--db", dbPath], { env: {} })).code,
    ).toBe(0);
    expect(
      (await captureCli(["actor", "add", "agent:reader", "--db", dbPath], { env: {} })).code,
    ).toBe(0);

    // 1. Empty list before setting rules
    const emptyList = await captureCli(["acl", "list", "--db", dbPath], { env: {} });
    expect(emptyList.code).toBe(0);
    expect(emptyList.stdout).toContain("No ACL rules configured");

    // 2. Set empty-string '' root rule, folder prefix, and upsert
    const setRoot = await captureCli(
      ["acl", "set", "agent:shopper", "", "none", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(setRoot.code).toBe(0);
    expect(JSON.parse(setRoot.stdout)).toEqual({
      actor: "agent:shopper",
      prefix: "",
      access: "none",
    });

    const setFolder = await captureCli(
      ["acl", "set", "agent:shopper", "home/shopping/", "read", "--db", dbPath],
      { env: {} },
    );
    expect(setFolder.code).toBe(0);
    expect(setFolder.stdout).toContain("Set ACL agent:shopper home/shopping/ -> read");

    // Upsert same prefix to write
    const upsertFolder = await captureCli(
      ["acl", "set", "agent:shopper", "home/shopping/", "write", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(upsertFolder.code).toBe(0);
    expect(JSON.parse(upsertFolder.stdout)).toEqual({
      actor: "agent:shopper",
      prefix: "home/shopping/",
      access: "write",
    });

    expect(
      (
        await captureCli(["acl", "set", "agent:reader", "finance/", "read", "--db", dbPath], {
          env: {},
        })
      ).code,
    ).toBe(0);

    // 3. List all and list for specific actor (text + json)
    const listAllJson = await captureCli(["acl", "list", "--db", dbPath, "--json"], { env: {} });
    expect(listAllJson.code).toBe(0);
    expect(JSON.parse(listAllJson.stdout)).toEqual({
      rules: [
        { actor: "agent:reader", prefix: "finance/", access: "read" },
        { actor: "agent:shopper", prefix: "", access: "none" },
        { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
      ],
    });

    const listActorJson = await captureCli(
      ["acl", "list", "agent:shopper", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(listActorJson.code).toBe(0);
    expect(JSON.parse(listActorJson.stdout)).toEqual({
      actor: "agent:shopper",
      rules: [
        { actor: "agent:shopper", prefix: "", access: "none" },
        { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
      ],
    });

    const listText = await captureCli(["acl", "list", "agent:shopper", "--db", dbPath], {
      env: {},
    });
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain("agent:shopper\t''\tnone");
    expect(listText.stdout).toContain("agent:shopper\thome/shopping/\twrite");

    // 4. Unset root '' rule and verify NOT_FOUND on second unset
    const unsetRoot = await captureCli(
      ["acl", "unset", "agent:shopper", "", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(unsetRoot.code).toBe(0);
    expect(JSON.parse(unsetRoot.stdout)).toEqual({
      actor: "agent:shopper",
      prefix: "",
      removed: true,
    });

    const unsetMissing = await captureCli(["acl", "unset", "agent:shopper", "", "--db", dbPath], {
      env: {},
    });
    expect(unsetMissing.code).toBe(1);
    expect(unsetMissing.stderr).toContain("NOT_FOUND");

    // 5. Validation errors: unknown actor, invalid access, invalid prefix
    const unknownActor = await captureCli(
      ["acl", "set", "agent:missing", "finance/", "none", "--db", dbPath],
      { env: {} },
    );
    expect(unknownActor.code).toBe(1);
    expect(unknownActor.stderr).toContain("NOT_FOUND");

    const badAccess = await captureCli(
      ["acl", "set", "agent:shopper", "finance/", "admin", "--db", dbPath],
      { env: {} },
    );
    expect(badAccess.code).toBe(1);
    expect(badAccess.stderr).toContain("INVALID_ARGUMENT");

    const badPrefix = await captureCli(
      ["acl", "set", "agent:shopper", "/finance", "none", "--db", dbPath],
      { env: {} },
    );
    expect(badPrefix.code).toBe(1);
    expect(badPrefix.stderr).toContain("INVALID_ID");
  });

  it("auto-creates reserved agent:anonymous on acl set, refuses tokens/roles, and excludes it from actor list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-anon-acl-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "anon.db");
    const missingDbPath = join(dir, "must-not-create.db");

    // 1. loredesk acl set agent:anonymous '' none auto-creates the principal without prior actor add
    const setRoot = await captureCli(
      ["acl", "set", "agent:anonymous", "", "none", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(setRoot.code).toBe(0);
    expect(JSON.parse(setRoot.stdout)).toEqual({
      actor: "agent:anonymous",
      prefix: "",
      access: "none",
    });

    const setDocs = await captureCli(
      ["acl", "set", "agent:anonymous", "docs/", "read", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(setDocs.code).toBe(0);

    // 2. Rules remain visible via loredesk acl list
    const aclList = await captureCli(["acl", "list", "--db", dbPath, "--json"], { env: {} });
    expect(aclList.code).toBe(0);
    expect(JSON.parse(aclList.stdout)).toEqual({
      rules: [
        { actor: "agent:anonymous", prefix: "", access: "none" },
        { actor: "agent:anonymous", prefix: "docs/", access: "read" },
      ],
    });

    // 3. agent:anonymous is excluded from loredesk actor list
    await captureCli(["actor", "add", "human:owner", "--db", dbPath], { env: {} });
    const actorList = await captureCli(["actor", "list", "--db", dbPath, "--json"], { env: {} });
    expect(actorList.code).toBe(0);
    const listedActors = (JSON.parse(actorList.stdout) as { actors: { id: string }[] }).actors;
    expect(listedActors.map((a) => a.id)).toEqual(["human:owner"]);

    // 4. Token issuance and role grants are refused with INVALID_INPUT
    const addWithToken = await captureCli(
      ["actor", "add", "agent:anonymous", "--print-token", "--db", dbPath],
      { env: {} },
    );
    expect(addWithToken.code).toBe(1);
    expect(addWithToken.stderr).toContain("INVALID_INPUT");
    expect(addWithToken.stderr).toContain("cannot have a token");

    const connectRemote = await captureCli(
      ["connect", "agent:anonymous", "--url", "http://127.0.0.1:4747", "--db", missingDbPath],
      { env: {} },
    );
    expect(connectRemote.code).toBe(1);
    expect(connectRemote.stderr).toContain("INVALID_INPUT");
    expect(connectRemote.stderr).toContain("cannot have a token");
    await expect(readFile(missingDbPath)).rejects.toThrow();

    const grantRole = await captureCli(
      ["actor", "role", "grant", "agent:anonymous", "sleeper", "--db", dbPath],
      { env: {} },
    );
    expect(grantRole.code).toBe(1);
    expect(grantRole.stderr).toContain("INVALID_INPUT");
  });

  it("refuses --url and LOREDESK_URL on acl commands without touching any local DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-acl-url-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "must-not-exist.db");

    const cases: string[][] = [
      [
        "acl",
        "set",
        "agent:x",
        "finance/",
        "none",
        "--url",
        "http://127.0.0.1:4747",
        "--db",
        dbPath,
      ],
      ["acl", "set", "agent:x", "", "none", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["acl", "unset", "agent:x", "finance/", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["acl", "list", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["acl", "list", "agent:x", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["acl", "redact-bodies", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["acl", "redact-bodies", "on", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["acl", "redact-bodies", "off", "--url", "http://127.0.0.1:4747", "--db", dbPath],
    ];

    for (const argv of cases) {
      const res = await captureCli(argv, { env: {} });
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/--db.*--url is not supported/i);
    }

    const envUrlRes = await captureCli(["acl", "list", "--db", dbPath], {
      env: { LOREDESK_URL: "http://127.0.0.1:4747" },
    });
    expect(envUrlRes.code).toBe(1);
    expect(envUrlRes.stderr).toMatch(/--db.*--url is not supported/i);

    await expect(readFile(dbPath)).rejects.toThrow();
  });

  it("manages acl redact-bodies [on|off] on the desk host and enforces sleeper/ACL mutual exclusion via CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-acl-93-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    expect(formatHelp()).toContain("acl redact-bodies [on|off]");

    // 1. Default status is off
    const statusOff = await captureCli(["acl", "redact-bodies", "--db", dbPath], { env: {} });
    expect(statusOff.code).toBe(0);
    expect(statusOff.stdout).toContain("off (default)");

    const statusOffJson = await captureCli(["acl", "redact-bodies", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(statusOffJson.code).toBe(0);
    expect(JSON.parse(statusOffJson.stdout)).toEqual({ redact_bodies: false });

    const listOff = await captureCli(["acl", "list", "--db", dbPath], { env: {} });
    expect(listOff.code).toBe(0);
    expect(listOff.stdout).toContain("Body redaction: off (default)");

    // 2. Toggle on and verify status + acl list text output + json
    const setOn = await captureCli(["acl", "redact-bodies", "on", "--db", dbPath], { env: {} });
    expect(setOn.code).toBe(0);
    expect(setOn.stdout).toContain("Set ACL body redaction to on");

    const statusOnJson = await captureCli(["acl", "redact-bodies", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(statusOnJson.code).toBe(0);
    expect(JSON.parse(statusOnJson.stdout)).toEqual({ redact_bodies: true });

    const listOn = await captureCli(["acl", "list", "--db", dbPath], { env: {} });
    expect(listOn.code).toBe(0);
    expect(listOn.stdout).toContain("Body redaction: on");

    // 3. Toggle off and validate bad argument
    const setOffJson = await captureCli(["acl", "redact-bodies", "off", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(setOffJson.code).toBe(0);
    expect(JSON.parse(setOffJson.stdout)).toEqual({ redact_bodies: false });

    const badArg = await captureCli(["acl", "redact-bodies", "maybe", "--db", dbPath], {
      env: {},
    });
    expect(badArg.code).toBe(1);
    expect(badArg.stderr).toContain("expected 'on' or 'off'");

    // 4. Sleeper + restrictive ACL mutual exclusion via CLI
    expect(
      (
        await captureCli(["actor", "add", "agent:night", "--role", "sleeper", "--db", dbPath], {
          env: {},
        })
      ).code,
    ).toBe(0);

    const sleeperNone = await captureCli(
      ["acl", "set", "agent:night", "finance/", "none", "--db", dbPath],
      { env: {} },
    );
    expect(sleeperNone.code).toBe(1);
    expect(sleeperNone.stderr).toContain("INVALID_INPUT");

    const sleeperRead = await captureCli(
      ["acl", "set", "agent:night", "readonly/", "read", "--db", dbPath],
      { env: {} },
    );
    expect(sleeperRead.code).toBe(1);
    expect(sleeperRead.stderr).toContain("INVALID_INPUT");

    const sleeperWrite = await captureCli(
      ["acl", "set", "agent:night", "notes/", "write", "--db", dbPath],
      { env: {} },
    );
    expect(sleeperWrite.code).toBe(0);

    // Actor with restrictive ACL cannot be granted sleeper via role grant, actor add --role, or connect --role
    expect(
      (await captureCli(["actor", "add", "agent:scoped", "--db", dbPath], { env: {} })).code,
    ).toBe(0);
    expect(
      (
        await captureCli(["acl", "set", "agent:scoped", "finance/", "none", "--db", dbPath], {
          env: {},
        })
      ).code,
    ).toBe(0);

    const grantBlocked = await captureCli(
      ["actor", "role", "grant", "agent:scoped", "sleeper", "--db", dbPath],
      { env: {} },
    );
    expect(grantBlocked.code).toBe(1);
    expect(grantBlocked.stderr).toContain("INVALID_INPUT");

    const addRoleBlocked = await captureCli(
      ["actor", "add", "agent:scoped", "--print-token", "--role", "sleeper", "--db", dbPath],
      { env: {} },
    );
    expect(addRoleBlocked.code).toBe(1);
    expect(addRoleBlocked.stderr).toContain("INVALID_INPUT");
    expect(addRoleBlocked.stdout).toBe("");

    // Confirm actor add --print-token --role sleeper did NOT issue a token before rejecting
    const actorsJson = await captureCli(["actor", "list", "--db", dbPath, "--json"], { env: {} });
    const scopedActor = (
      JSON.parse(actorsJson.stdout) as { actors: { id: string; has_token: boolean }[] }
    ).actors.find((a) => a.id === "agent:scoped");
    expect(scopedActor?.has_token).toBe(false);

    const connectRoleBlocked = await captureCli(
      ["connect", "agent:scoped", "--role", "sleeper", "--db", dbPath],
      { env: {} },
    );
    expect(connectRoleBlocked.code).toBe(1);
    expect(connectRoleBlocked.stderr).toContain("INVALID_INPUT");
  });

  it("manages desk timezone on the desk host via timezone [set <IANA> | unset] with --json and validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-tz-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    expect(formatHelp()).toContain("loredesk timezone");
    expect(formatHelp()).toContain("timezone set <IANA>");
    expect(formatHelp()).toContain("timezone unset");

    // Initially unset -> UTC (default)
    const showDefault = await captureCli(["timezone", "--db", dbPath], { env: {} });
    expect(showDefault.code).toBe(0);
    expect(showDefault.stdout.trim()).toBe("UTC (default)");

    const showDefaultJson = await captureCli(["timezone", "--db", dbPath, "--json"], { env: {} });
    expect(showDefaultJson.code).toBe(0);
    expect(JSON.parse(showDefaultJson.stdout)).toEqual({ timezone: null, effective: "UTC" });

    // Set Europe/Warsaw
    const setRes = await captureCli(["timezone", "set", "Europe/Warsaw", "--db", dbPath], {
      env: {},
    });
    expect(setRes.code).toBe(0);
    expect(setRes.stdout).toContain("Europe/Warsaw");

    const showSet = await captureCli(["timezone", "--db", dbPath], { env: {} });
    expect(showSet.code).toBe(0);
    expect(showSet.stdout.trim()).toBe("Europe/Warsaw");

    const showSetJson = await captureCli(["timezone", "--db", dbPath, "--json"], { env: {} });
    expect(showSetJson.code).toBe(0);
    expect(JSON.parse(showSetJson.stdout)).toEqual({
      timezone: "Europe/Warsaw",
      effective: "Europe/Warsaw",
    });

    // Update to Asia/Kolkata with --json
    const setKolkata = await captureCli(
      ["timezone", "set", "Asia/Kolkata", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(setKolkata.code).toBe(0);
    expect(JSON.parse(setKolkata.stdout)).toEqual({
      timezone: "Asia/Kolkata",
      effective: "Asia/Kolkata",
    });

    // Unset reverts to UTC default
    const unsetJson = await captureCli(["timezone", "unset", "--db", dbPath, "--json"], {
      env: {},
    });
    expect(unsetJson.code).toBe(0);
    expect(JSON.parse(unsetJson.stdout)).toEqual({
      timezone: null,
      effective: "UTC",
      removed: true,
    });

    // Idempotent second unset
    const unsetAgain = await captureCli(["timezone", "unset", "--db", dbPath], { env: {} });
    expect(unsetAgain.code).toBe(0);
    expect(unsetAgain.stdout).toContain("UTC");

    const afterUnset = await captureCli(["timezone", "--db", dbPath], { env: {} });
    expect(afterUnset.code).toBe(0);
    expect(afterUnset.stdout.trim()).toBe("UTC (default)");

    // Invalid timezones exit non-zero with readable errors and do not create a new DB
    const untouchedDb = join(dir, "untouched.db");
    for (const argv of [
      ["timezone", "set", "+01:00", "--db", untouchedDb],
      ["timezone", "set", "Mars/Olympus", "--db", untouchedDb],
      ["timezone", "set", "", "--db", untouchedDb],
      ["timezone", "set", "--db", untouchedDb],
      ["timezone", "set", "Europe/Warsaw", "extra", "--db", untouchedDb],
      ["timezone", "unset", "extra", "--db", untouchedDb],
      ["timezone", "bogus", "--db", untouchedDb],
    ]) {
      const bad = await captureCli(argv, { env: {} });
      expect(bad.code).toBe(1);
      expect(bad.stderr.trim().length).toBeGreaterThan(0);
    }
    await expect(readFile(untouchedDb)).rejects.toThrow();
  });

  it("refuses --url and LOREDESK_URL on timezone commands without touching any local DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-tz-url-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "must-not-exist.db");

    const cases: string[][] = [
      ["timezone", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["timezone", "set", "Europe/Warsaw", "--url", "http://127.0.0.1:4747", "--db", dbPath],
      ["timezone", "unset", "--url", "http://127.0.0.1:4747", "--db", dbPath],
    ];

    for (const argv of cases) {
      const res = await captureCli(argv, { env: {} });
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/--db.*--url is not supported/i);
    }

    const envUrlRes = await captureCli(["timezone", "--db", dbPath], {
      env: { LOREDESK_URL: "http://127.0.0.1:4747" },
    });
    expect(envUrlRes.code).toBe(1);
    expect(envUrlRes.stderr).toMatch(/--db.*--url is not supported/i);

    await expect(readFile(dbPath)).rejects.toThrow();
  });

  it("rejects leading-dash --db and LOREDESK_DB values with a friendly one-line error without creating files", async () => {
    const cases: {
      argv: string[];
      env: Record<string, string | undefined>;
      expectedName: string;
    }[] = [
      { argv: ["tasks", "--db", "-x"], env: {}, expectedName: "-x" },
      { argv: ["tasks", "--db=-x"], env: {}, expectedName: "-x" },
      { argv: ["tasks", "--db", "-"], env: {}, expectedName: "-" },
      { argv: ["tasks"], env: { LOREDESK_DB: "-x" }, expectedName: "-x" },
    ];

    for (const c of cases) {
      const res = await captureCli(c.argv, { env: c.env });
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr.trim().split("\n")).toHaveLength(1);
      expect(res.stderr).toContain("must not start with '-'");
      expect(res.stderr).toContain("./-");
      expect(res.stderr).toContain("directory separator");
      expect(res.stderr).not.toContain("--db=<path>");
      expect(res.stderr.toLowerCase()).not.toContain("ambiguous");
      expect(existsSync(resolve(c.expectedName))).toBe(false);
    }

    // Paths with a directory prefix or separator remain allowed
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-dash-ok-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dashInDir = join(dir, "-desk.db");
    const ok = await captureCli(["tasks", `--db=${dashInDir}`], { env: {} });
    expect(ok.code).toBe(0);
    expect(existsSync(dashInDir)).toBe(true);

    expect(parseCliArgs(["tasks", "--db=./-x"], {}).config.dbPath).toBe("./-x");
    expect(parseCliArgs(["tasks", "--db", "./-x"], {}).config.dbPath).toBe("./-x");
    expect(parseCliArgs(["tasks", "--db=-dir/lore.db"], {}).config.dbPath).toBe("-dir/lore.db");

    // Non-DB commands (help, version) are unaffected even when LOREDESK_DB starts with '-'
    const helpRes = await captureCli(["--help"], { env: { LOREDESK_DB: "-x" } });
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("Usage:");
    const verRes = await captureCli(["--version"], { env: { LOREDESK_DB: "-x" } });
    expect(verRes.code).toBe(0);
  });

  it("prints a friendly one-line error when --db or LOREDESK_DB has a missing or non-directory parent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-db-parent-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    // Missing parent directory via --db and LOREDESK_DB
    const missingParent = join(dir, "missing", "nested");
    const missingDb = join(missingParent, "lore.db");
    for (const [argv, env] of [
      [["tasks", "--db", missingDb], {}],
      [["tasks"], { LOREDESK_DB: missingDb }],
      [["serve", "--db", missingDb], {}],
      [["mcp", "--as", "agent:x", "--db", missingDb], {}],
    ] as [string[], Record<string, string | undefined>][]) {
      const res = await captureCli(argv, { env });
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr.trim().split("\n")).toHaveLength(1);
      expect(res.stderr).toContain(missingDb);
      expect(res.stderr).toContain(`parent directory '${missingParent}' does not exist`);
      expect(res.stderr.toLowerCase()).not.toContain("unable to open database file");
    }
    expect(existsSync(join(dir, "missing"))).toBe(false);

    // File as direct parent and file as higher ancestor
    const blockingFile = join(dir, "afile");
    await writeFile(blockingFile, "occupied", "utf8");
    for (const badDb of [join(blockingFile, "lore.db"), join(blockingFile, "nested", "n.db")]) {
      const res = await captureCli(["tasks", "--db", badDb], { env: {} });
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr.trim().split("\n")).toHaveLength(1);
      expect(res.stderr).toContain(badDb);
      expect(res.stderr).toContain(`'${blockingFile}' exists and is not a directory`);
      expect(res.stderr.toLowerCase()).not.toContain("unable to open database file");
    }

    // Existing directory passed as DB path
    const dirAsDb = await captureCli(["tasks", "--db", dir], { env: {} });
    expect(dirAsDb.code).toBe(1);
    expect(dirAsDb.stderr.trim().split("\n")).toHaveLength(1);
    expect(dirAsDb.stderr).toContain(dir);
    expect(dirAsDb.stderr).toContain("is a directory");

    // :memory: and non-DB commands (help, version) remain unaffected
    const memRes = await captureCli(["tasks", "--db", ":memory:"], { env: {} });
    expect(memRes.code).toBe(0);
    const helpRes = await captureCli(["--help", "--db", missingDb], { env: {} });
    expect(helpRes.code).toBe(0);
    const verRes = await captureCli(["--version", "--db", missingDb], { env: {} });
    expect(verRes.code).toBe(0);
  });

  it("supports import --from obsidian|notion|confluence (folder and .zip) and rejects unknown --from", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-importers-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const obsidianFixture = resolve(process.cwd(), "fixtures/importers/obsidian-vault");

    // Unknown --from fails with a friendly error.
    const badFrom = await captureCli(["import", obsidianFixture, "--from", "roam", "--db", dbPath]);
    expect(badFrom.code).toBe(1);
    expect(badFrom.stderr).toContain("Invalid --from value");
    expect(badFrom.stderr).toContain("obsidian, notion, confluence");

    // --from obsidian --json returns ImportResult + skipped_sources array.
    const obsJson = await captureCli([
      "import",
      obsidianFixture,
      "--from",
      "obsidian",
      "--db",
      dbPath,
      "--as",
      "human:patryk",
      "--json",
    ]);
    expect(obsJson.code).toBe(0);
    const parsedObs = JSON.parse(obsJson.stdout) as {
      change: string;
      concepts: string[];
      created: number;
      skipped_sources: { path: string; reason: string }[];
    };
    expect(parsedObs.change).toBe("c-1");
    expect(parsedObs.created).toBe(4);
    expect(parsedObs.concepts).toEqual([
      "architecture",
      "guides/api-guide",
      "projects/roadmap",
      "welcome",
    ]);
    expect(parsedObs.skipped_sources).toEqual([
      { path: "Board.canvas", reason: "Obsidian .canvas file is not imported" },
      { path: "assets/diagram.png", reason: "attachment (binary files are not imported)" },
    ]);

    // Text mode prints summary to stdout and skipped lines to stderr.
    const dbTextPath = join(dir, "text.db");
    const obsText = await captureCli([
      "import",
      obsidianFixture,
      "--from",
      "obsidian",
      "--db",
      dbTextPath,
    ]);
    expect(obsText.code).toBe(0);
    expect(obsText.stdout).toContain("Imported 4 concept(s)");
    expect(obsText.stderr).toContain("skipped assets/diagram.png: attachment");

    // Build a minimal Notion .zip archive in temp dir and import with --from notion --json.
    const makeZip = (files: { name: string; data: string }[]): Uint8Array => {
      const localParts: Buffer[] = [];
      const cdParts: Buffer[] = [];
      let offset = 0;
      for (const f of files) {
        const raw = Buffer.from(f.data, "utf8");
        const name = Buffer.from(f.name, "utf8");
        const compressed = deflateRawSync(raw);
        const crc = crc32(raw) >>> 0;
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(8, 8);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(compressed.byteLength, 18);
        lh.writeUInt32LE(raw.byteLength, 22);
        lh.writeUInt16LE(name.byteLength, 26);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE((3 << 8) | 20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(compressed.byteLength, 20);
        cd.writeUInt32LE(raw.byteLength, 24);
        cd.writeUInt16LE(name.byteLength, 28);
        cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
        cd.writeUInt32LE(offset, 42);
        localParts.push(lh, name, compressed);
        cdParts.push(cd, name);
        offset += lh.byteLength + name.byteLength + compressed.byteLength;
      }
      const cdBuf = Buffer.concat(cdParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(files.length, 8);
      eocd.writeUInt16LE(files.length, 10);
      eocd.writeUInt32LE(cdBuf.byteLength, 12);
      eocd.writeUInt32LE(offset, 16);
      return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
    };

    const notionZipPath = join(dir, "notion-export.zip");
    await writeFile(
      notionZipPath,
      makeZip([
        {
          name: "Team Wiki 0123456789abcdef0123456789abcdef.md",
          data: "# Team Wiki\n\nSee [Runbook](Team%20Wiki%200123456789abcdef0123456789abcdef/Runbook%2011111111111111111111111111111111.md).\n",
        },
        {
          name: "Team Wiki 0123456789abcdef0123456789abcdef/Runbook 11111111111111111111111111111111.md",
          data: "# Runbook\n\nRestart carefully.\n",
        },
        {
          name: "Team Wiki 0123456789abcdef0123456789abcdef/diagram.png",
          data: "PNG",
        },
      ]),
    );

    const notionDbPath = join(dir, "notion.db");
    const notionRes = await captureCli([
      "import",
      notionZipPath,
      "--from",
      "notion",
      "--db",
      notionDbPath,
      "--json",
    ]);
    expect(notionRes.code).toBe(0);
    const parsedNotion = JSON.parse(notionRes.stdout) as {
      change: string;
      concepts: string[];
      skipped_sources: { path: string; reason: string }[];
    };
    expect(parsedNotion.change).toBe("c-1");
    expect(parsedNotion.concepts).toEqual(["team-wiki", "team-wiki/runbook"]);
    expect(parsedNotion.skipped_sources).toEqual([
      {
        path: "Team Wiki 0123456789abcdef0123456789abcdef/diagram.png",
        reason: "attachment (binary files are not imported)",
      },
    ]);

    // Reverting c-1 undoes the entire Notion import.
    const rev = await captureCli(["revert", "c-1", "--db", notionDbPath]);
    expect(rev.code).toBe(0);
    const desk = await openDesk({ path: notionDbPath });
    try {
      const read = await desk.changes.read({ ids: ["team-wiki", "team-wiki/runbook"] });
      expect(read.concepts).toEqual([]);
    } finally {
      await desk.close();
    }
  });

  it("normalizes clone bundle URLs and rejects invalid protocols, credentials, and base queries/fragments", () => {
    expect(normalizeCloneBundleUrl("https://kb.example.com")).toBe(
      "https://kb.example.com/p/bundle.tar.gz",
    );
    expect(normalizeCloneBundleUrl("https://kb.example.com/")).toBe(
      "https://kb.example.com/p/bundle.tar.gz",
    );
    expect(normalizeCloneBundleUrl("https://kb.example.com/p")).toBe(
      "https://kb.example.com/p/bundle.tar.gz",
    );
    expect(normalizeCloneBundleUrl("https://kb.example.com/p/")).toBe(
      "https://kb.example.com/p/bundle.tar.gz",
    );
    expect(normalizeCloneBundleUrl("https://kb.example.com/team/p/")).toBe(
      "https://kb.example.com/team/p/bundle.tar.gz",
    );
    expect(normalizeCloneBundleUrl("http://127.0.0.1:4747/p/bundle.tar.gz")).toBe(
      "http://127.0.0.1:4747/p/bundle.tar.gz",
    );
    expect(normalizeCloneBundleUrl("https://kb.example.com/snapshots/v1.tgz")).toBe(
      "https://kb.example.com/snapshots/v1.tgz",
    );

    expect(() => normalizeCloneBundleUrl("")).toThrow(/empty/i);
    expect(() => normalizeCloneBundleUrl("ftp://kb.example.com/p/bundle.tar.gz")).toThrow(
      /http: or https:/i,
    );
    expect(() => normalizeCloneBundleUrl("file:///etc/passwd")).toThrow(/http: or https:/i);
    expect(() => normalizeCloneBundleUrl("https://user:pass@kb.example.com")).toThrow(
      /credentials/i,
    );
    expect(() => normalizeCloneBundleUrl("https://kb.example.com/p/?a=1")).toThrow(
      /query string or fragment/i,
    );
    expect(() => normalizeCloneBundleUrl("https://kb.example.com#frag")).toThrow(
      /query string or fragment/i,
    );
  });

  it("clones from a live public-read HTTP server (base, /p/, /p/bundle.tar.gz), local .tar.gz, and local dir with redaction and --on-existing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-clone-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    // Seed a source desk with published, pending-draft fallback, draft-only, task, and project
    const sourceDbPath = join(dir, "source.db");
    const sourceDesk = await openDesk({ path: sourceDbPath });
    cleanups.push(() => sourceDesk.close());

    await sourceDesk.actors.addActor("agent:secret-author", {
      name: "Secret Author",
      withToken: true,
    });
    await sourceDesk.changes.write("agent:secret-author", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard discount cap is 10%.",
      status: "published",
    });
    await sourceDesk.changes.write("agent:secret-author", {
      id: "company/roadmap",
      type: "Plan",
      title: "Public Roadmap v1",
      body: "Public Q1 milestone.",
      status: "published",
    });
    await sourceDesk.changes.write("agent:secret-author", {
      id: "company/roadmap",
      type: "Plan",
      title: "DRAFT_CANARY_TITLE",
      body: "DRAFT_CANARY_BODY",
      status: "draft",
      expected_version: 1,
    });
    await sourceDesk.changes.write("agent:secret-author", {
      id: "internal/secret-draft",
      type: "Note",
      title: "Secret Draft",
      body: "Never exported.",
      status: "draft",
    });
    await sourceDesk.projects.projectCreate("human:owner", {
      slug: "launch",
      title: "Launch",
      goal: "Private project",
    });
    await sourceDesk.tasks.taskCreate("agent:secret-author", {
      title: "Private task",
      body: "Private task body",
      project: "projects/launch",
    });

    const server = await startNodeServer({
      desk: sourceDesk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. Clone via base URL (--json)
    const dbFromBase = join(dir, "from-base.db");
    const baseRes = await captureCli([
      "clone",
      server.url,
      "--allow-private",
      "--db",
      dbFromBase,
      "--as",
      "human:cloner",
      "--json",
    ]);
    expect(baseRes.code).toBe(0);
    const parsedBase = JSON.parse(baseRes.stdout) as {
      source: string;
      change: string;
      concepts: string[];
      created: number;
    };
    expect(parsedBase.source).toBe(`${server.url}/p/bundle.tar.gz`);
    expect(parsedBase.change).toBe("c-1");
    expect(parsedBase.concepts).toEqual(["company/pricing", "company/roadmap"]);
    expect(parsedBase.created).toBe(2);

    // Verify redaction in cloned DB
    const clonedDesk = await openDesk({ path: dbFromBase });
    cleanups.push(() => clonedDesk.close());
    const clonedRead = await clonedDesk.changes.read({
      ids: ["company/pricing", "company/roadmap", "internal/secret-draft", "projects/launch"],
    });
    expect(clonedRead.concepts.map((c) => c.id)).toEqual(["company/pricing", "company/roadmap"]);
    expect(clonedRead.missing).toEqual(["internal/secret-draft", "projects/launch"]);
    const clonedRoadmap = clonedRead.concepts.find((c) => c.id === "company/roadmap");
    expect(clonedRoadmap?.title).toBe("Public Roadmap v1");
    expect(clonedRoadmap?.body).toBe("Public Q1 milestone.");
    expect(clonedRoadmap?.author).toBe("human:cloner");

    // 2. Re-cloning with --on-existing skip / update / error
    const skipRes = await captureCli([
      "clone",
      `${server.url}/p/`,
      "--allow-private",
      "--force",
      "--db",
      dbFromBase,
      "--json",
    ]);
    expect(skipRes.code).toBe(0);
    const parsedSkip = JSON.parse(skipRes.stdout) as { created: number; updated: number };
    expect(parsedSkip.created).toBe(0);
    expect(parsedSkip.updated).toBe(0);

    const errExisting = await captureCli([
      "clone",
      `${server.url}/p/bundle.tar.gz`,
      "--allow-private",
      "--force",
      "--db",
      dbFromBase,
      "--on-existing",
      "error",
    ]);
    expect(errExisting.code).toBe(1);
    expect(errExisting.stderr).toMatch(/already exists/i);

    await sourceDesk.changes.write("agent:secret-author", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy v2",
      body: "Standard discount cap is 15%.",
      status: "published",
      expected_version: 1,
    });
    const updateRes = await captureCli([
      "clone",
      `${server.url}/p/bundle.tar.gz`,
      "--allow-private",
      "--force",
      "--db",
      dbFromBase,
      "--on-existing",
      "update",
      "--json",
    ]);
    expect(updateRes.code).toBe(0);
    const parsedUpdate = JSON.parse(updateRes.stdout) as { updated: number };
    expect(parsedUpdate.updated).toBe(1);

    // 3. Clone from local .tar.gz file
    const localTarPath = join(dir, "local-bundle.tar.gz");
    await writeFile(
      localTarPath,
      createTarGz(
        new Map([
          ["guides/start.md", "---\ntype: Guide\ntitle: Start Here\n---\n\nWelcome!\n"],
          ["index.md", "---\nokf_version: '0.1'\ntitle: Index\n---\n\n# Index\n"],
        ]),
        "2026-12-16T00:00:00Z",
      ),
    );
    const dbFromTar = join(dir, "from-tar.db");
    const tarRes = await captureCli(["clone", localTarPath, "--db", dbFromTar]);
    expect(tarRes.code).toBe(0);
    expect(tarRes.stdout).toContain("Cloned 1 concept(s) (1 created, 0 updated");

    // 4. Clone from local OKF bundle directory
    const exportDir = join(dir, "exported-dir");
    const expRes = await captureCli(["export", exportDir, "--db", dbFromTar]);
    expect(expRes.code).toBe(0);
    const dbFromDir = join(dir, "from-dir.db");
    const dirRes = await captureCli(["clone", exportDir, "--db", dbFromDir, "--json"]);
    expect(dirRes.code).toBe(0);
    expect((JSON.parse(dirRes.stdout) as { concepts: string[] }).concepts).toEqual([
      "guides/start",
    ]);

    // 5. Error cases: missing arg, missing file, bad archive, HTTP 404, bad URL
    expect((await captureCli(["clone"])).code).toBe(1);
    expect(
      (await captureCli(["clone", join(dir, "does-not-exist.tar.gz"), "--db", dbFromTar])).code,
    ).toBe(1);
    const badTarPath = join(dir, "corrupt.tar.gz");
    await writeFile(badTarPath, "not a tar archive", "utf8");
    const badTarRes = await captureCli(["clone", badTarPath, "--db", join(dir, "bad.db")]);
    expect(badTarRes.code).toBe(1);
    expect(existsSync(join(dir, "bad.db"))).toBe(false);

    const notFoundUrlRes = await captureCli([
      "clone",
      `${server.url}/missing.tar.gz`,
      "--allow-private",
      "--db",
      join(dir, "notfound.db"),
    ]);
    expect(notFoundUrlRes.code).toBe(1);
    expect(notFoundUrlRes.stderr).toContain("HTTP 404");
    expect(existsSync(join(dir, "notfound.db"))).toBe(false);

    expect(formatHelp()).toContain("loredesk clone <source>");
  });

  it("documents `loredesk embed` in help and reports disabled cleanly when unconfigured", async () => {
    expect(formatHelp()).toContain("loredesk embed");

    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-embed-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const res = await captureCli(["embed", "--db", dbPath], { env: {} });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("LOREDESK_EMBEDDING_API_KEY");
    expect(res.stderr).toContain("LOREDESK_EMBEDDING_BASE_URL");
  });

  it("displays waiting_on blocked tasks and blockers in `loredesk tasks` text and --json output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-tasks-waiting-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    let quoteId = "";
    let askId = "";
    const desk = await openDesk({ path: dbPath });
    try {
      const quote = await desk.tasks.taskCreate("agent:sales", {
        title: "Draft quote",
        body: "Prepare quote for ACME.",
        assignee: "agent:sales",
        priority: 1,
        due: "2026-12-20",
      });
      quoteId = quote.id;
      await desk.tasks.taskClaim("agent:sales", { id: quote.id });
      const ask = await desk.tasks.taskCreate("agent:sales", {
        title: "Approve discount?",
        body: "Approve 12% discount.",
        assignee: "human:patryk",
        blocks: quote.id,
      });
      askId = ask.id;
      await desk.tasks.taskClaim("human:patryk", { id: ask.id });
    } finally {
      await desk.close();
    }

    // Only waiting_on (no open tasks): must NOT print "No open tasks"
    const textOnlyWaiting = await captureCli(["tasks", "--db", dbPath, "--as", "agent:sales"]);
    expect(textOnlyWaiting.code).toBe(0);
    expect(textOnlyWaiting.stdout).not.toContain("No open tasks");
    expect(textOnlyWaiting.stdout).toBe(
      [
        "Waiting on:",
        `${quoteId}  [p1 blocked]  task  Draft quote due:2026-12-20`,
        `  <- ${askId} [claimed] Approve discount? (assignee: human:patryk) (claimed by: human:patryk)`,
        "",
      ].join("\n"),
    );

    // JSON output includes tasks and waiting_on
    const jsonRes = await captureCli(["tasks", "--db", dbPath, "--as", "agent:sales", "--json"]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      actor: string;
      tasks: unknown[];
      waiting_on: {
        id: string;
        title: string;
        state: string;
        blockers: {
          id: string;
          title: string;
          state: string;
          assignee?: string;
          claimed_by?: string;
        }[];
      }[];
    };
    expect(parsed.actor).toBe("agent:sales");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.waiting_on).toEqual([
      {
        id: quoteId,
        title: "Draft quote",
        state: "blocked",
        kind: "task",
        priority: 1,
        ready: true,
        due: "2026-12-20",
        blockers: [
          {
            id: askId,
            title: "Approve discount?",
            state: "claimed",
            assignee: "human:patryk",
            claimed_by: "human:patryk",
          },
        ],
      },
    ]);

    // When actor also has an open task, prints blank line between open tasks and "Waiting on:"
    const desk2 = await openDesk({ path: dbPath });
    let openId = "";
    try {
      const openTask = await desk2.tasks.taskCreate("human:patryk", {
        title: "Follow up on renewal",
        body: "",
        assignee: "agent:sales",
        priority: 2,
      });
      openId = openTask.id;
    } finally {
      await desk2.close();
    }

    const textBoth = await captureCli(["tasks", "--db", dbPath, "--as", "agent:sales"]);
    expect(textBoth.code).toBe(0);
    expect(textBoth.stdout).toBe(
      [
        `${openId}  [p2 open]  task  Follow up on renewal`,
        "",
        "Waiting on:",
        `${quoteId}  [p1 blocked]  task  Draft quote due:2026-12-20`,
        `  <- ${askId} [claimed] Approve discount? (assignee: human:patryk) (claimed by: human:patryk)`,
        "",
      ].join("\n"),
    );
  });

  it("parses --headless, LOREDESK_HEADLESS, --no-mcp, LOREDESK_NO_MCP, and --auth flags", () => {
    const fromFlags = parseCliArgs(["serve", "--headless", "--no-mcp", "--auth", "token"], {});
    expect(fromFlags.config.headless).toBe(true);
    expect(fromFlags.config.noMcp).toBe(true);
    expect(fromFlags.config.requireToken).toBe(true);
    expect(fromFlags.config.publicRead).toBe(false);

    const fromEnv = parseCliArgs(["serve"], {
      LOREDESK_HEADLESS: "1",
      LOREDESK_NO_MCP: "true",
    });
    expect(fromEnv.config.headless).toBe(true);
    expect(fromEnv.config.noMcp).toBe(true);

    const authPublicRead = parseCliArgs(["serve", "--auth", "public-read"], {});
    expect(authPublicRead.config.publicRead).toBe(true);
    expect(authPublicRead.config.requireToken).toBe(false);

    const authLocal = parseCliArgs(["serve", "--auth", "local"], {});
    expect(authLocal.config.requireToken).toBe(false);
    expect(authLocal.config.publicRead).toBe(false);

    expect(() => parseCliArgs(["serve", "--auth", "bogus"], {})).toThrow(/Invalid --auth value/);
    expect(() => parseCliArgs(["serve"], { LOREDESK_HEADLESS: "maybe" })).toThrow(
      /Invalid LOREDESK_HEADLESS/,
    );
    expect(() => parseCliArgs(["serve"], { LOREDESK_NO_MCP: "maybe" })).toThrow(
      /Invalid LOREDESK_NO_MCP/,
    );

    const help = formatHelp();
    expect(help).toContain("--headless");
    expect(help).toContain("--no-mcp");
    expect(help).toContain("--auth");
    expect(help).toContain("LOREDESK_ADMIN_TOKEN");
    expect(help).toContain("LOREDESK_BOOTSTRAP_ACTOR");

    const headlessBanner = formatStartupBanner({
      url: "http://127.0.0.1:4747",
      host: "127.0.0.1",
      dbPath: "/tmp/lore.db",
      firstRun: true,
      agentWrites: "published",
      authMode: "token",
      headless: true,
      mcp: false,
    });
    expect(headlessBanner).not.toContain("Web UI:");
    expect(headlessBanner).not.toContain("MCP HTTP:");
    expect(headlessBanner).toContain("headless");
    expect(headlessBanner).toContain("REST API: http://127.0.0.1:4747/api/v1");
  });

  it("bootstraps admin token from LOREDESK_ADMIN_TOKEN in headless serve without logging the secret", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-headless-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const adminSecret = "ld_cli_headless_super_secret_token_999";

    // Test startNodeServer directly with headless + no-mcp + LOREDESK_ADMIN_TOKEN
    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      headless: true,
      mcp: false,
      writeDiscovery: false,
      env: {
        LOREDESK_ADMIN_TOKEN: adminSecret,
        LOREDESK_BOOTSTRAP_ACTOR: "human:sidecar-admin",
      },
    });
    cleanups.push(() => server.close());

    const rootRes = await fetch(`${server.url}/`);
    expect(rootRes.status).toBe(404);
    expect(rootRes.headers.get("cache-control")).toBe("no-store");

    const mcpRes = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(mcpRes.status).toBe(404);

    const createActorRes = await fetch(`${server.url}/api/v1/actors`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "agent:sidecar-worker", issue_token: true }),
    });
    expect(createActorRes.status).toBe(201);
    expect(createActorRes.headers.get("cache-control")).toBe("no-store");

    await server.close();

    // Test CLI serve command: verify banner omits UI URL and NEVER prints LOREDESK_ADMIN_TOKEN
    const ac = new AbortController();
    let stdout = "";
    let stderr = "";
    const cliPromise = runCli(
      ["serve", "--db", dbPath, "--port", "0", "--headless", "--no-mcp", "--auth", "token"],
      {
        stdout: (chunk) => {
          stdout += chunk;
          if (stdout.includes("Press Ctrl+C to stop.")) {
            ac.abort();
          }
        },
        stderr: (chunk) => {
          stderr += chunk;
        },
        env: {
          LOREDESK_ADMIN_TOKEN: adminSecret,
          LOREDESK_BOOTSTRAP_ACTOR: "human:sidecar-admin",
        },
        signal: ac.signal,
      },
    );

    const exitCode = await cliPromise;
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain("Web UI:");
    expect(stdout).not.toContain("MCP HTTP:");
    expect(stdout).not.toContain(adminSecret);
    expect(stderr).not.toContain(adminSecret);
  });
});
