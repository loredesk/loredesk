import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDesk } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ConnectOutput,
  formatHelp,
  formatStartupBanner,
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
      trustProxy: false,
    });

    const publicFromEnv = parseCliArgs(["serve"], {
      LOREDESK_PUBLIC_READ: "1",
      LOREDESK_PUBLIC_RATE_LIMIT: "60",
      LOREDESK_TRUST_PROXY: "1",
    });
    expect(publicFromEnv.config.publicRead).toBe(true);
    expect(publicFromEnv.config.publicRateLimit).toBe(60);
    expect(publicFromEnv.config.trustProxy).toBe(true);

    const publicFromFlags = parseCliArgs(
      ["serve", "--public-read", "--public-rate-limit", "0", "--trust-proxy"],
      {
        LOREDESK_PUBLIC_RATE_LIMIT: "60",
        LOREDESK_TRUST_PROXY: "0",
      },
    );
    expect(publicFromFlags.config.publicRead).toBe(true);
    expect(publicFromFlags.config.publicRateLimit).toBe(0);
    expect(publicFromFlags.config.trustProxy).toBe(true);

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

  it("includes connect and --require-token in CLI help", () => {
    const help = formatHelp();
    expect(help).toContain("loredesk connect <actor>");
    expect(help).toContain("--require-token");
    expect(help).toContain("LOREDESK_REQUIRE_TOKEN");
    expect(help).toContain("--rotate");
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

    // 1. First connect --url issues a token and normalizes trailing slashes
    const first = await captureCli(
      ["connect", "agent:sales", "--url", "https://desk.example.com///", "--db", dbPath],
      { env: {} },
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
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
    expect(JSON.parse(connectRemote.stdout)).toMatchObject({
      actor: "agent:remote-sleeper",
      mode: "remote",
      tokenIssued: true,
      role: "sleeper",
    });

    // Verify all three roles are persisted in SQLite
    const desk = await openDesk({ path: dbPath });
    try {
      expect(await desk.actors.hasRole("agent:added-sleeper", "sleeper")).toBe(true);
      expect(await desk.actors.hasRole("agent:local-sleeper", "sleeper")).toBe(true);
      expect(await desk.actors.hasRole("agent:remote-sleeper", "sleeper")).toBe(true);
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
});
