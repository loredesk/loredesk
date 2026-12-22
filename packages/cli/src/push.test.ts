import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesk, createFakeClock, openDatabase, openDesk } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "./cli.js";
import { redactToken, resolvePushToken, runPush, validatePushRemoteUrl } from "./push.js";

function createTestIo(overrides: Partial<CliIo> = {}) {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: {},
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

async function seedLocalDesk(dbPath: string): Promise<{ taskId: string }> {
  const desk = await openDesk({ path: dbPath });
  try {
    await desk.changes.write("human:patryk", {
      id: "company/overview",
      type: "Concept",
      title: "Company Overview",
      tags: ["core"],
      body: "Local published concept.",
    });
    await desk.changes.write("human:patryk", {
      id: "notes/secret-draft",
      type: "Note",
      title: "Draft Note",
      status: "draft",
      body: "Draft concept included in push.",
    });
    const task = await desk.tasks.taskCreate("human:patryk", {
      title: "Follow up on launch",
      body: "Verify remote sync works.",
    });
    return { taskId: task.id };
  } finally {
    await desk.close();
  }
}

async function startMockHttpServer(
  handler: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("loredesk push", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("validatePushRemoteUrl & SSRF protection", () => {
    it("accepts valid https remotes and normalizes trailing slashes and subpaths", () => {
      expect(validatePushRemoteUrl("https://desk.example.com/", "merge")).toEqual({
        baseUrl: "https://desk.example.com",
        importUrl: "https://desk.example.com/api/v1/import?onExisting=update&mode=merge",
        mcpUrl: "https://desk.example.com/mcp",
      });

      expect(validatePushRemoteUrl("  https://desk.example.com/sub///  ", "replace")).toEqual({
        baseUrl: "https://desk.example.com/sub",
        importUrl: "https://desk.example.com/sub/api/v1/import?onExisting=update&mode=replace",
        mcpUrl: "https://desk.example.com/sub/mcp",
      });
    });

    it("allows both http:// and https:// for explicit loopback hosts", () => {
      for (const raw of [
        "http://localhost:4747",
        "https://localhost:4747",
        "http://127.0.0.1:4747/",
        "https://127.0.0.1:4747",
        "http://[::1]:4747",
        "https://[::1]:4747/",
      ]) {
        const res = validatePushRemoteUrl(raw, "merge");
        expect(res.importUrl).toMatch(/\/api\/v1\/import\?onExisting=update&mode=merge$/);
        expect(res.mcpUrl).toMatch(/\/mcp$/);
      }
    });

    it("rejects insecure http:// for any non-loopback host", () => {
      expect(() => validatePushRemoteUrl("http://desk.example.com")).toThrow(
        /https:\/\/ is required for remote hosts/,
      );
      expect(() => validatePushRemoteUrl("http://127.0.0.2:4747")).toThrow(
        /https:\/\/ is required for remote hosts/,
      );
      expect(() => validatePushRemoteUrl("http://10.0.0.1:4747")).toThrow(
        /https:\/\/ is required for remote hosts/,
      );
    });

    it("blocks private, link-local, metadata, unspecified, reserved, multicast, and IPv4-mapped IPv6 targets", () => {
      const blockedUrls = [
        // IPv4 non-public ranges
        "https://0.0.0.0",
        "https://0.1.2.3",
        "https://10.0.0.1",
        "https://100.64.0.1",
        "https://127.0.0.2",
        "https://169.254.169.254",
        "https://172.16.0.1",
        "https://172.31.255.254",
        "https://192.168.1.1",
        "https://192.0.0.1",
        "https://198.18.0.1",
        "https://224.0.0.1",
        "https://240.0.0.1",
        // IPv6 non-public ranges
        "https://[::]",
        "https://[fc00::1]",
        "https://[fd12:3456::1]",
        "https://[fe80::1]",
        "https://[ff02::1]",
        // IPv4-mapped IPv6 (dotted and hex-normalized)
        "https://[::ffff:169.254.169.254]",
        "https://[::ffff:a9fe:a9fe]",
        "https://[::ffff:10.0.0.1]",
        "https://[::ffff:a00:1]",
        "https://[::ffff:127.0.0.1]",
        "https://[::ffff:7f00:1]",
        // Metadata hostnames
        "https://metadata.google.internal",
        "https://metadata.goog",
        "https://instance-data",
        "https://sub.metadata.google.internal",
      ];

      for (const bad of blockedUrls) {
        expect(() => validatePushRemoteUrl(bad), `expected ${bad} to be rejected`).toThrow();
      }
    });

    it("rejects empty, malformed, non-http(s) schemes, embedded credentials, query strings, and hash fragments", () => {
      const invalidUrls = [
        "",
        "   ",
        "not a url",
        "file:///etc/passwd",
        "ftp://desk.example.com",
        "javascript:alert(1)",
        "data:text/plain,hello",
        "https://user:pass@desk.example.com",
        "https://user@desk.example.com",
        "https://@desk.example.com",
        "https://desk.example.com?foo=bar",
        "https://desk.example.com/?",
        "https://desk.example.com#section",
        "https://desk.example.com/#",
      ];

      for (const bad of invalidUrls) {
        expect(() => validatePushRemoteUrl(bad), `expected '${bad}' to be rejected`).toThrow();
      }
    });
  });

  describe("token resolution, redaction, and upfront validation", () => {
    it("resolves token strictly from explicit --token or LOREDESK_REMOTE_TOKEN (never LOREDESK_TOKEN)", () => {
      expect(resolvePushToken(undefined, { LOREDESK_TOKEN: "ld_local_only" })).toBeUndefined();
      expect(
        resolvePushToken(undefined, {
          LOREDESK_TOKEN: "ld_local_only",
          LOREDESK_REMOTE_TOKEN: "  ld_remote_env  ",
        }),
      ).toBe("ld_remote_env");
      expect(
        resolvePushToken("ld_cli_flag", {
          LOREDESK_REMOTE_TOKEN: "ld_remote_env",
        }),
      ).toBe("ld_cli_flag");
      expect(resolvePushToken(undefined, { LOREDESK_REMOTE_TOKEN: "   " })).toBeUndefined();
    });

    it("redacts raw and URL-encoded tokens from strings", () => {
      const secret = "ld_sec+ret/with=chars";
      const encoded = encodeURIComponent(secret);
      const text = `raw=${secret} enc=${encoded} again=${secret}`;
      const redacted = redactToken(text, secret);
      expect(redacted).toBe("raw=[REDACTED] enc=[REDACTED] again=[REDACTED]");
      expect(redacted).not.toContain(secret);
      expect(redacted).not.toContain(encoded);
    });

    it("fails fast on invalid --mode, invalid --connect, and missing --db without creating a DB", async () => {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-push-validate-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const missingDb = join(dir, "does-not-exist.db");

      // Invalid --mode fails even in --dry-run
      const badMode = createTestIo();
      const modeCode = await runCli(
        [
          "push",
          "--remote",
          "https://desk.example.com",
          "--db",
          missingDb,
          "--mode",
          "bogus",
          "--dry-run",
        ],
        badMode.io,
      );
      expect(modeCode).toBe(1);
      expect(badMode.getStderr()).toContain("Invalid --mode");
      expect(existsSync(missingDb)).toBe(false);

      // Invalid --connect fails even in --dry-run
      const badConnect = createTestIo();
      const connectCode = await runCli(
        [
          "push",
          "--remote",
          "https://desk.example.com",
          "--db",
          missingDb,
          "--connect",
          "vim",
          "--dry-run",
        ],
        badConnect.io,
      );
      expect(connectCode).toBe(1);
      expect(badConnect.getStderr()).toContain("Invalid --connect");
      expect(badConnect.getStderr()).toContain("claude-code");
      expect(existsSync(missingDb)).toBe(false);

      // Missing --db fails clearly without creating an empty database
      const missingRun = createTestIo();
      const missingCode = await runCli(
        ["push", "--remote", "https://desk.example.com", "--db", missingDb, "--dry-run"],
        missingRun.io,
      );
      expect(missingCode).toBe(1);
      expect(missingRun.getStderr()).toContain("Database file does not exist");
      expect(existsSync(missingDb)).toBe(false);
    });
  });

  describe("in-memory export and --dry-run", () => {
    it("exports purely in memory without temp files, does not mutate DB, makes 0 HTTP calls, and skips --connect", async () => {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-push-dry-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const dbPath = join(dir, "local.db");
      const fakeHome = join(dir, "home");
      await seedLocalDesk(dbPath);

      const filesBefore = (await readdir(dir)).sort();
      const dbBefore = await stat(dbPath);
      const dbDeskBefore = await openDesk({ path: dbPath });
      const conceptsBefore = await dbDeskBefore.changes.listConcepts({
        include_archived: true,
        limit: 100,
      });
      await dbDeskBefore.close();

      let fetchCalls = 0;
      const stubFetch: typeof globalThis.fetch = async () => {
        fetchCalls++;
        throw new Error("fetch must not be called in --dry-run");
      };

      // JSON dry-run
      const jsonRun = createTestIo({
        env: { HOME: fakeHome },
        fetch: stubFetch,
      });
      const jsonCode = await runCli(
        [
          "push",
          "--remote",
          "https://desk.example.com/",
          "--db",
          dbPath,
          "--mode",
          "replace",
          "--dry-run",
          "--connect",
          "cursor",
          "--json",
        ],
        jsonRun.io,
      );
      expect(jsonCode).toBe(0);
      expect(fetchCalls).toBe(0);

      const payload = JSON.parse(jsonRun.getStdout()) as Record<string, unknown>;
      expect(payload).toMatchObject({
        dry_run: true,
        remote: "https://desk.example.com",
        endpoint: "https://desk.example.com/api/v1/import?onExisting=update&mode=replace",
        mode: "replace",
        pages: 3, // 2 concepts + 1 task concept
        tasks: 1,
      });
      expect(typeof payload.events).toBe("number");
      expect(typeof payload.archive_bytes).toBe("number");
      expect(payload.archive_bytes as number).toBeGreaterThan(0);
      expect(typeof payload.archive_size).toBe("string");

      // Human-readable dry-run
      const textRun = createTestIo({
        env: { HOME: fakeHome },
        fetch: stubFetch,
      });
      const textCode = await runCli(
        ["push", "--remote", "https://desk.example.com", "--db", dbPath, "--dry-run"],
        textRun.io,
      );
      expect(textCode).toBe(0);
      expect(fetchCalls).toBe(0);
      expect(textRun.getStdout()).toContain("Dry run");
      expect(textRun.getStdout()).toContain("https://desk.example.com");
      expect(textRun.getStdout()).toContain("3 page(s)");
      expect(textRun.getStdout()).toContain("1 task(s)");

      // No temp files created in dir, no MCP config written in fakeHome, DB unchanged
      const filesAfter = (await readdir(dir)).sort();
      expect(filesAfter).toEqual(filesBefore);
      expect(existsSync(fakeHome)).toBe(false);

      const dbAfter = await stat(dbPath);
      expect(dbAfter.size).toBe(dbBefore.size);
      const dbDeskAfter = await openDesk({ path: dbPath });
      const conceptsAfter = await dbDeskAfter.changes.listConcepts({
        include_archived: true,
        limit: 100,
      });
      await dbDeskAfter.close();
      expect(conceptsAfter.map((c) => c.id)).toEqual(conceptsBefore.map((c) => c.id));
    });
  });

  describe("integration with real Loredesk server (merge, replace, --connect)", () => {
    it("pushes local desk to a real startNodeServer in merge and replace modes", async () => {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-push-int-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const localDb = join(dir, "local.db");
      const { taskId } = await seedLocalDesk(localDb);

      // Start a real remote Loredesk server in token auth mode
      const clock = createFakeClock("2026-12-22T10:00:00.000Z");
      const remoteStorage = await openDatabase({ path: ":memory:", clock });
      const remoteDesk = createDesk({ storage: remoteStorage, clock });
      cleanups.push(() => remoteDesk.close());

      const admin = await remoteDesk.actors.addActor("human:admin", { withToken: true });
      const adminToken = admin.token as string;

      // Seed a remote-only concept + remote-only task
      await remoteDesk.changes.write("human:admin", {
        id: "remote/existing-only",
        type: "Concept",
        title: "Remote Only",
        body: "Pre-existing remote concept.",
      });
      const remoteTask = await remoteDesk.tasks.taskCreate("human:admin", {
        title: "Remote Stale Task",
        body: "Should stay in merge and disappear in replace.",
      });

      const server = await startNodeServer({
        desk: remoteDesk,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        headless: true,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => server.close());

      // 1. Push in merge mode using LOREDESK_REMOTE_TOKEN
      const mergeRun = createTestIo({
        env: {
          LOREDESK_TOKEN: "ld_wrong_local_token_must_be_ignored",
          LOREDESK_REMOTE_TOKEN: adminToken,
        },
      });
      const mergeCode = await runCli(
        ["push", "--remote", server.url, "--db", localDb, "--mode", "merge", "--json"],
        mergeRun.io,
      );
      expect(mergeCode).toBe(0);
      expect(mergeRun.getStdout()).not.toContain(adminToken);

      const mergeJson = JSON.parse(mergeRun.getStdout()) as {
        dry_run: boolean;
        mode: string;
        pages: number;
        tasks: number;
        import: { created: number; deleted?: number; concepts: string[] };
      };
      expect(mergeJson.dry_run).toBe(false);
      expect(mergeJson.mode).toBe("merge");
      expect(mergeJson.pages).toBe(3);
      expect(mergeJson.tasks).toBe(1);
      expect(mergeJson.import.created).toBe(3);
      expect(mergeJson.import.deleted).toBeUndefined();

      // Verify concepts, draft, and task arrived AND remote-only records were kept
      const afterMerge = await remoteDesk.changes.listConcepts({
        include_archived: true,
        limit: 100,
      });
      expect(afterMerge.map((c) => c.id).sort()).toEqual(
        [
          "company/overview",
          "notes/secret-draft",
          "remote/existing-only",
          remoteTask.id,
          taskId,
        ].sort(),
      );

      // 2. Push in replace mode -> tombstones remote-only concept and remote-only task
      const replaceRun = createTestIo({
        env: { LOREDESK_REMOTE_TOKEN: adminToken },
      });
      const replaceCode = await runCli(
        ["push", "--remote", server.url, "--db", localDb, "--mode", "replace", "--json"],
        replaceRun.io,
      );
      expect(replaceCode).toBe(0);
      expect(replaceRun.getStdout()).not.toContain(adminToken);

      const replaceJson = JSON.parse(replaceRun.getStdout()) as {
        mode: string;
        import: { deleted?: number; unchanged: number; change?: string };
      };
      expect(replaceJson.mode).toBe("replace");
      expect(replaceJson.import.deleted).toBe(2);
      expect(replaceJson.import.change).toBeDefined();

      const afterReplace = await remoteDesk.changes.listConcepts({
        include_archived: true,
        limit: 100,
      });
      expect(afterReplace.map((c) => c.id).sort()).toEqual(
        ["company/overview", "notes/secret-draft", taskId].sort(),
      );
    });

    it("runs --connect cursor and --connect all after successful push, never prints token, and skips on failure", async () => {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-push-connect-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const localDb = join(dir, "local.db");
      await seedLocalDesk(localDb);

      const clock = createFakeClock("2026-12-22T10:00:00.000Z");
      const remoteStorage = await openDatabase({ path: ":memory:", clock });
      const remoteDesk = createDesk({ storage: remoteStorage, clock });
      cleanups.push(() => remoteDesk.close());

      const admin = await remoteDesk.actors.addActor("human:admin", { withToken: true });
      const adminToken = admin.token as string;

      const server = await startNodeServer({
        desk: remoteDesk,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        headless: true,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => server.close());

      // Failed push (wrong token -> 401) must NOT run --connect
      const failHome = join(dir, "home-fail");
      const failRun = createTestIo({ env: { HOME: failHome } });
      const failCode = await runCli(
        [
          "push",
          "--remote",
          server.url,
          "--token",
          "ld_invalid_token_123456",
          "--db",
          localDb,
          "--connect",
          "cursor",
        ],
        failRun.io,
      );
      expect(failCode).toBe(1);
      expect(failRun.getStderr()).toContain("401");
      expect(failRun.getStderr()).not.toContain("ld_invalid_token_123456");
      expect(existsSync(failHome)).toBe(false);

      // Successful push with --connect cursor
      const cursorHome = join(dir, "home-cursor");
      const cursorRun = createTestIo({ env: { HOME: cursorHome } });
      const cursorCode = await runCli(
        [
          "push",
          "--remote",
          server.url,
          "--token",
          adminToken,
          "--db",
          localDb,
          "--connect",
          "cursor",
          "--json",
        ],
        cursorRun.io,
      );
      expect(cursorCode).toBe(0);
      expect(cursorRun.getStdout()).not.toContain(adminToken);
      expect(cursorRun.getStderr()).not.toContain(adminToken);

      const cursorJson = JSON.parse(cursorRun.getStdout()) as {
        connect?: {
          mcpUrl: string;
          ok: boolean;
          clients: Array<Record<string, unknown>>;
        };
      };
      expect(cursorJson.connect?.ok).toBe(true);
      expect(cursorJson.connect?.mcpUrl).toBe(`${server.url}/mcp`);
      expect(cursorJson.connect?.clients).toHaveLength(1);
      expect(cursorJson.connect?.clients[0]?.client).toBe("cursor");
      expect("token" in (cursorJson.connect?.clients[0] ?? {})).toBe(false);

      const cursorConfigPath = join(cursorHome, ".cursor", "mcp.json");
      expect(existsSync(cursorConfigPath)).toBe(true);
      const cursorConfig = JSON.parse(await readFile(cursorConfigPath, "utf8")) as {
        mcpServers: { loredesk: { url: string; headers?: { Authorization?: string } } };
      };
      expect(cursorConfig.mcpServers.loredesk.url).toBe(`${server.url}/mcp`);

      // Successful push with --connect all writes configs for all supported clients
      const allHome = join(dir, "home-all");
      const allRun = createTestIo({ env: { HOME: allHome } });
      const allCode = await runCli(
        [
          "push",
          "--remote",
          server.url,
          "--token",
          adminToken,
          "--db",
          localDb,
          "--connect",
          "all",
        ],
        allRun.io,
      );
      expect(allCode).toBe(0);
      expect(allRun.getStdout()).not.toContain(adminToken);
      expect(allRun.getStderr()).not.toContain(adminToken);
      expect(allRun.getStdout()).toContain(`${server.url}/mcp`);
      expect(existsSync(join(allHome, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(allHome, ".codex", "config.toml"))).toBe(true);
      const codexToml = await readFile(join(allHome, ".codex", "config.toml"), "utf8");
      expect(codexToml).toContain(`${server.url}/mcp`);
    });
  });

  describe("mock HTTP server error handling and strict token secrecy", () => {
    it("handles 401, 403, 413, 500, and redirects while strictly redacting echoed secrets", async () => {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-push-mock-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const localDb = join(dir, "local.db");
      await seedLocalDesk(localDb);

      const secretToken = "ld_super+secret/token=999";
      const encodedSecret = encodeURIComponent(secretToken);

      let nextStatus = 401;
      let nextBody = "";
      let nextHeaders: Record<string, string> = { "content-type": "application/json" };

      const mock = await startMockHttpServer((req, _body, res) => {
        expect(req.method).toBe("POST");
        expect(req.headers.authorization).toBe(`Bearer ${secretToken}`);
        expect(req.headers["content-type"]).toBe("application/gzip");
        res.writeHead(nextStatus, nextHeaders);
        res.end(nextBody);
      });
      cleanups.push(() => mock.close());

      // 401 echoing raw + encoded secret token
      nextStatus = 401;
      nextBody = JSON.stringify({
        error: {
          code: "UNAUTHORIZED",
          message: `Bad token ${secretToken} and encoded ${encodedSecret}`,
        },
      });
      const res401 = createTestIo();
      const code401 = await runCli(
        ["push", "--remote", mock.url, "--token", secretToken, "--db", localDb],
        res401.io,
      );
      expect(code401).toBe(1);
      expect(res401.getStderr()).toContain("401");
      expect(res401.getStderr()).toContain("LOREDESK_REMOTE_TOKEN");
      expect(res401.getStderr()).toContain("[REDACTED]");
      expect(res401.getStderr()).not.toContain(secretToken);
      expect(res401.getStderr()).not.toContain(encodedSecret);
      expect(res401.getStdout()).toBe("");

      // Direct runPush error message must also be redacted
      await expect(
        runPush({ remote: mock.url, token: secretToken, dbPath: localDb }),
      ).rejects.toThrow(/\[REDACTED\]/);
      try {
        await runPush({ remote: mock.url, token: secretToken, dbPath: localDb });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain(secretToken);
        expect(msg).not.toContain(encodedSecret);
      }

      // 403
      nextStatus = 403;
      nextBody = JSON.stringify({
        error: { code: "FORBIDDEN", message: `Denied for ${secretToken}` },
      });
      const res403 = createTestIo();
      const code403 = await runCli(
        ["push", "--remote", mock.url, "--token", secretToken, "--db", localDb],
        res403.io,
      );
      expect(code403).toBe(1);
      expect(res403.getStderr()).toContain("403");
      expect(res403.getStderr()).toContain("LOREDESK_REMOTE_TOKEN");
      expect(res403.getStderr()).not.toContain(secretToken);

      // 413 Payload Too Large
      nextStatus = 413;
      nextBody = JSON.stringify({
        error: { code: "PAYLOAD_TOO_LARGE", message: "Archive too large" },
      });
      const res413 = createTestIo();
      const code413 = await runCli(
        ["push", "--remote", mock.url, "--token", secretToken, "--db", localDb],
        res413.io,
      );
      expect(code413).toBe(1);
      expect(res413.getStderr()).toContain("413");
      expect(res413.getStderr()).toContain("Payload Too Large");
      expect(res413.getStderr()).not.toContain(secretToken);

      // 500 echoing raw + encoded secret token in plain text body
      nextStatus = 500;
      nextHeaders = { "content-type": "text/plain" };
      nextBody = `Internal failure with bearer ${secretToken} (${encodedSecret})`;
      const res500 = createTestIo();
      const code500 = await runCli(
        ["push", "--remote", mock.url, "--token", secretToken, "--db", localDb],
        res500.io,
      );
      expect(code500).toBe(1);
      expect(res500.getStderr()).toContain("500");
      expect(res500.getStderr()).toContain("[REDACTED]");
      expect(res500.getStderr()).not.toContain(secretToken);
      expect(res500.getStderr()).not.toContain(encodedSecret);

      // 302 redirect is rejected because redirect: "error" is enforced
      nextStatus = 302;
      nextHeaders = { location: "https://evil.example.com/steal" };
      nextBody = "";
      const res302 = createTestIo();
      const code302 = await runCli(
        ["push", "--remote", mock.url, "--token", secretToken, "--db", localDb],
        res302.io,
      );
      expect(code302).toBe(1);
      expect(res302.getStderr()).not.toContain(secretToken);

      // 200 OK echoing token inside warnings must still be redacted in JSON and text stdout
      nextStatus = 200;
      nextHeaders = { "content-type": "application/json" };
      nextBody = JSON.stringify({
        change: "c-1",
        concepts: ["company/overview"],
        created: 1,
        updated: 0,
        unchanged: 0,
        skipped: [],
        warnings: [
          {
            code: "INVALID_FRONTMATTER",
            path: "company/overview.md",
            message: `echoed ${secretToken}`,
          },
        ],
      });
      const res200 = createTestIo();
      const code200 = await runCli(
        ["push", "--remote", mock.url, "--token", secretToken, "--db", localDb, "--json"],
        res200.io,
      );
      expect(code200).toBe(0);
      expect(res200.getStdout()).toContain("[REDACTED]");
      expect(res200.getStdout()).not.toContain(secretToken);
      expect(res200.getStdout()).not.toContain(encodedSecret);
    });
  });
});
