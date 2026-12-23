import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  DESK_ID_PATTERN,
  openDatabase,
  openDesk,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  DEFAULT_LOCAL_ACTOR,
  DEFAULT_MCP_ACTOR,
  findRunningServerInfo,
  formatLocalBrowserSessionCookie,
  hasValidBrowserSessionCookie,
  isJsonContentType,
  isLoopbackHost,
  isLoopbackOrigin,
  isUnspecifiedHost,
  isVerifiedHumanPrincipal,
  LOCAL_BROWSER_SESSION_COOKIE,
  MCP_SERVER_VERSION,
  parseCookieValue,
  parseHostHeaderHostname,
  probeServerInfo,
  resolveAuthMode,
  resolveHttpPrincipal,
  resolvePrincipalAcl,
  startNodeServer,
  startStdioMcp,
  writeServerDiscovery,
} from "./index.js";

describe("@loredesk/server", () => {
  it("exposes /api/v1/health with opaque desk_id and auth mode (never db path) in all modes", async () => {
    const storage = await openDatabase({ path: ":memory:" });
    const desk = createDesk({ storage });
    try {
      const deskId = await desk.getDeskId();
      expect(deskId).toMatch(DESK_ID_PATTERN);
      const issued = await desk.actors.issueToken("human:owner");
      const token = issued.token ?? "";
      const secretPath = "/home/secret-user/private/company-lore.db";

      const localApp = createApp({ desk, dbPath: secretPath });
      const localRes = await localApp.request("/api/v1/health", {
        headers: { host: "127.0.0.1" },
      });
      expect(localRes.status).toBe(200);
      const localBody = (await localRes.json()) as Record<string, unknown>;
      expect(localBody).toEqual({
        ok: true,
        desk_id: deskId,
        auth: "local",
        version: MCP_SERVER_VERSION,
        local_vault: false,
      });
      expect("db" in localBody).toBe(false);
      expect("counts" in localBody).toBe(false);

      const tokenApp = createApp({ desk, dbPath: secretPath, authMode: "token" });
      const tokenRes = await tokenApp.request("/api/v1/health");
      expect(tokenRes.status).toBe(200);
      const tokenBody = (await tokenRes.json()) as Record<string, unknown>;
      expect(tokenBody).toEqual({
        ok: true,
        desk_id: deskId,
        auth: "token",
        version: MCP_SERVER_VERSION,
        local_vault: false,
      });
      expect("db" in tokenBody).toBe(false);
      expect("counts" in tokenBody).toBe(false);

      const publicApp = createApp({ desk, dbPath: secretPath, authMode: "public-read" });
      const pubAnonRes = await publicApp.request("/api/v1/health");
      expect(pubAnonRes.status).toBe(200);
      const pubAnonBody = (await pubAnonRes.json()) as Record<string, unknown>;
      expect(pubAnonBody).toEqual({
        ok: true,
        desk_id: deskId,
        auth: "public-read",
        version: MCP_SERVER_VERSION,
        local_vault: false,
      });
      expect("db" in pubAnonBody).toBe(false);
      expect("counts" in pubAnonBody).toBe(false);

      const pubAuthedRes = await publicApp.request("/api/v1/health", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pubAuthedRes.status).toBe(200);
      const pubAuthedBody = (await pubAuthedRes.json()) as Record<string, unknown>;
      expect(pubAuthedBody).toEqual({
        ok: true,
        desk_id: deskId,
        auth: "public-read",
        version: MCP_SERVER_VERSION,
        local_vault: false,
      });
      expect("db" in pubAuthedBody).toBe(false);
      expect("counts" in pubAuthedBody).toBe(false);
    } finally {
      await desk.close();
    }
  });

  it("exposes local_vault and local-only counts on /api/v1/health", async () => {
    const storage = await openDatabase({ path: ":memory:" });
    const desk = createDesk({ storage });
    try {
      const deskId = await desk.getDeskId();
      await desk.changes.write("human:local", {
        id: "guides/published-1",
        type: "Note",
        body: "Published page",
        status: "published",
      });
      await desk.changes.write("human:local", {
        id: "guides/draft-1",
        type: "Note",
        body: "Draft page",
        status: "draft",
      });
      await desk.changes.write("human:local", {
        id: "guides/archived-1",
        type: "Note",
        body: "Archived page",
        status: "archived",
      });
      await desk.tasks.taskCreate("human:local", {
        title: "First task",
        body: "Task details",
      });

      // Local mode + allowLocalVault: true -> local_vault: true and counts present
      // (published + draft non-task concepts = 2 notes; task concepts and archived excluded; tasks = 1)
      const localVaultApp = createApp({ desk, authMode: "local", allowLocalVault: true });
      const localVaultRes = await localVaultApp.request("/api/v1/health", {
        headers: { host: "127.0.0.1" },
      });
      expect(localVaultRes.status).toBe(200);
      expect(await localVaultRes.json()).toEqual({
        ok: true,
        desk_id: deskId,
        auth: "local",
        version: MCP_SERVER_VERSION,
        local_vault: true,
        counts: { okf_pages: 2, tasks: 1 },
      });

      // Local mode + allowLocalVault: false -> local_vault: false, counts absent
      const localNoVaultApp = createApp({ desk, authMode: "local", allowLocalVault: false });
      const localNoVaultRes = await localNoVaultApp.request("/api/v1/health", {
        headers: { host: "127.0.0.1" },
      });
      expect(localNoVaultRes.status).toBe(200);
      const localNoVaultBody = (await localNoVaultRes.json()) as Record<string, unknown>;
      expect(localNoVaultBody.local_vault).toBe(false);
      expect("counts" in localNoVaultBody).toBe(false);

      // Token mode even with allowLocalVault: true -> local_vault: true, counts absent
      const tokenVaultApp = createApp({ desk, authMode: "token", allowLocalVault: true });
      const tokenVaultRes = await tokenVaultApp.request("/api/v1/health");
      expect(tokenVaultRes.status).toBe(200);
      const tokenVaultBody = (await tokenVaultRes.json()) as Record<string, unknown>;
      expect(tokenVaultBody.local_vault).toBe(true);
      expect("counts" in tokenVaultBody).toBe(false);

      // Public-read mode even with allowLocalVault: true -> local_vault: true, counts absent
      const publicVaultApp = createApp({ desk, authMode: "public-read", allowLocalVault: true });
      const publicVaultRes = await publicVaultApp.request("/api/v1/health");
      expect(publicVaultRes.status).toBe(200);
      const publicVaultBody = (await publicVaultRes.json()) as Record<string, unknown>;
      expect(publicVaultBody.local_vault).toBe(true);
      expect("counts" in publicVaultBody).toBe(false);
    } finally {
      await desk.close();
    }
  });

  it("classifies loopback vs non-loopback hosts and resolves auth mode safely", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.1.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);

    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("[::]")).toBe(false);
    expect(isLoopbackHost("192.168.1.50")).toBe(false);
    expect(isLoopbackHost("10.0.0.5")).toBe(false);
    expect(isLoopbackHost("desk.example.com")).toBe(false);

    expect(resolveAuthMode({ host: "127.0.0.1" })).toBe("local");
    expect(resolveAuthMode({ host: "::1" })).toBe("local");
    expect(resolveAuthMode({ host: "localhost" })).toBe("local");
    expect(resolveAuthMode({ host: "127.0.0.1", requireToken: true })).toBe("token");
    expect(resolveAuthMode({ host: "0.0.0.0" })).toBe("token");
    expect(resolveAuthMode({ host: "192.168.1.50" })).toBe("token");
    expect(resolveAuthMode({ host: "0.0.0.0", authMode: "local" })).toBe("token");
  });

  it("classifies unspecified bind hosts, Host headers, loopback Origins, and JSON content-types", () => {
    expect(isUnspecifiedHost("0.0.0.0")).toBe(true);
    expect(isUnspecifiedHost("::")).toBe(true);
    expect(isUnspecifiedHost("[::]")).toBe(true);
    expect(isUnspecifiedHost("0:0:0:0:0:0:0:0")).toBe(true);
    expect(isUnspecifiedHost("127.0.0.1")).toBe(false);
    expect(isUnspecifiedHost("192.168.1.50")).toBe(false);
    expect(isUnspecifiedHost("desk.example.com")).toBe(false);

    expect(parseHostHeaderHostname("localhost:4747")).toBe("localhost");
    expect(parseHostHeaderHostname("127.0.0.1:4747")).toBe("127.0.0.1");
    expect(parseHostHeaderHostname("[::1]:4747")).toBe("[::1]");
    expect(parseHostHeaderHostname("evil.example")).toBe("evil.example");
    expect(parseHostHeaderHostname("")).toBeNull();
    expect(parseHostHeaderHostname("localhost@evil.example")).toBeNull();
    expect(parseHostHeaderHostname("localhost, evil.example")).toBeNull();

    expect(isLoopbackOrigin("http://127.0.0.1:4747")).toBe(true);
    expect(isLoopbackOrigin("http://localhost:5173")).toBe(true);
    expect(isLoopbackOrigin("http://[::1]:4747")).toBe(true);
    expect(isLoopbackOrigin("https://evil.example")).toBe(false);
    expect(isLoopbackOrigin("http://sub.localhost:5173")).toBe(false);
    expect(isLoopbackOrigin("null")).toBe(false);
    expect(isLoopbackOrigin("")).toBe(false);

    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonContentType("application/merge-patch+json")).toBe(true);
    expect(isJsonContentType("text/plain")).toBe(false);
    expect(isJsonContentType("application/x-www-form-urlencoded")).toBe(false);
    expect(isJsonContentType(null)).toBe(false);
  });
});

describe("scheduler integration in node server and embedded stdio MCP", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("starts scheduler in startNodeServer, persists trigger config, fires triggers, and stops on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-srv-sched-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const clock = createFakeClock("2026-12-16T08:00:00.000Z");

    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      sleep: { after: 1, every: "12h", maxOps: 75, protect: "none" },
      schedulerTickMs: 25,
    });
    expect(server.desk.scheduler.isRunning()).toBe(true);

    await server.desk.changes.write("agent:writer", {
      id: "kb/trigger",
      type: "Note",
      body: "Trigger one change",
    });

    // Wait for background tick to fire sleep.due
    await new Promise((r) => setTimeout(r, 80));
    const dueEvents = await server.desk.changes.listEvents({ kind: "sleep.due" });
    expect(dueEvents).toHaveLength(1);
    expect(dueEvents[0]?.payload).toMatchObject({ reason: "after", changes_since: 1 });

    // Trigger config is persisted for host-side `loredesk sleep --status`
    const status = await server.desk.sleep.getStatus();
    expect(status.triggers).toMatchObject({
      persisted: true,
      every: "12h",
      after: 1,
      max_ops: 75,
      protect: "none",
    });

    await server.close();
    expect(server.desk.scheduler.isRunning()).toBe(false);
  });

  it("runs scheduler in embedded stdio MCP mode and delivers sleep.due to sleeper inbox", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-stdio-sched-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // Pre-seed sleeper role and one non-sleep change so --sleep-after 1 fires in embedded stdio mode
    const seedDesk = await openDesk({ path: dbPath });
    await seedDesk.actors.grantRole("agent:night", "sleeper");
    await seedDesk.changes.write("agent:writer", {
      id: "kb/seed",
      type: "Note",
      body: "Seed change",
    });
    await seedDesk.close();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = await startStdioMcp({
      actor: "agent:night",
      dbPath,
      sleep: { after: 1 },
      schedulerTickMs: 25,
      transport: serverTransport,
    });
    cleanups.push(() => handle.close());
    expect(handle.mode).toBe("embedded");

    const client = new Client({ name: "embedded-sleeper", version: "0.1.0" });
    await client.connect(clientTransport);
    cleanups.push(() => client.close());

    // Wait for embedded scheduler tick to emit sleep.due
    await new Promise((r) => setTimeout(r, 90));

    const inboxRes = await client.callTool({ name: "inbox", arguments: {} });
    const text = (inboxRes.content as { type: string; text: string }[])[0]?.text ?? "{}";
    const parsed = JSON.parse(text) as { events: { kind: string; summary: string }[] };
    expect(parsed.events.some((e) => e.kind === "sleep.due")).toBe(true);
  });

  it("resolves AclView strictly per D1 (Bearer token only; null for anonymous, local-header, or no rules)", async () => {
    const desk = await openDesk({ path: ":memory:" });
    cleanups.push(() => desk.close());

    const restricted = await desk.actors.addActor("agent:restricted", { withToken: true });
    const unrestricted = await desk.actors.addActor("agent:unrestricted", { withToken: true });
    await desk.acl.set("agent:restricted", "finance/", "none");

    // Anonymous principal -> null
    expect(await resolvePrincipalAcl({ kind: "anonymous" }, desk)).toBeNull();

    // Local mode without Bearer token (X-Loredesk-Actor) -> authenticated: false -> null
    const localHeaderPrincipal = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/api/v1/concepts", {
        headers: { "x-loredesk-actor": "agent:restricted" },
      }),
      desk,
      { authMode: "local" },
    );
    expect(localHeaderPrincipal).toEqual({
      kind: "actor",
      actor: "agent:restricted",
      authenticated: false,
    });
    expect(await resolvePrincipalAcl(localHeaderPrincipal, desk)).toBeNull();

    // Local mode WITH Bearer token -> authenticated: true -> AclView enforced (D1)
    const localTokenPrincipal = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/api/v1/concepts", {
        headers: { authorization: `Bearer ${restricted.token}` },
      }),
      desk,
      { authMode: "local" },
    );
    expect(localTokenPrincipal).toEqual({
      kind: "actor",
      actor: "agent:restricted",
      authenticated: true,
    });
    const view = await resolvePrincipalAcl(localTokenPrincipal, desk);
    expect(view).not.toBeNull();
    expect(view?.canRead("finance/tax")).toBe(false);
    expect(view?.canWrite("company/about")).toBe(true);

    // Token mode WITH Bearer token for actor with no ACL rows -> null fast path
    const fastPathPrincipal = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/api/v1/concepts", {
        headers: { authorization: `Bearer ${unrestricted.token}` },
      }),
      desk,
      { authMode: "token" },
    );
    expect(await resolvePrincipalAcl(fastPathPrincipal, desk)).toBeNull();
  });

  it("emits a D6 stderr warning at server start only when public-read is on and none/read ACL rows exist", async () => {
    const desk = await openDesk({ path: ":memory:" });
    cleanups.push(() => desk.close());
    await desk.actors.addActor("agent:bot");

    const runWith = async (opts: {
      publicRead?: boolean;
      authMode?: "local" | "token" | "public-read";
    }) => {
      let stderr = "";
      const srv = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        uiDir: false,
        writeDiscovery: false,
        webhooks: { enabled: false },
        stderr: (chunk) => {
          stderr += chunk;
        },
        ...opts,
      });
      await srv.close();
      return stderr;
    };

    // 1. public-read with no ACL rows -> no warning
    expect(await runWith({ publicRead: true })).toBe("");

    // 2. public-read with only 'write' ACL row -> no warning
    await desk.acl.set("agent:bot", "public/", "write");
    expect(await runWith({ publicRead: true })).toBe("");

    // 3. public-read with 'read' ACL row -> warning on stderr
    await desk.acl.set("agent:bot", "internal/", "read");
    const readWarn = await runWith({ publicRead: true });
    expect(readWarn).toMatch(/warning:.*public-read.*ACL/i);

    // 4. token or local mode with restrictive ACL -> no warning
    expect(await runWith({ authMode: "token" })).toBe("");
    expect(await runWith({ authMode: "local" })).toBe("");

    // 5. public-read with 'none' ACL row on another actor (none on agent:anonymous) -> warning mentioning loredesk acl set agent:anonymous
    await desk.acl.unset("agent:bot", "internal/");
    await desk.acl.set("agent:bot", "finance/", "none");
    const noneWarn = await runWith({ publicRead: true });
    expect(noneWarn).toMatch(/warning:.*public-read.*ACL/i);
    expect(noneWarn).toContain("loredesk acl set agent:anonymous");

    // 6. public-read with read-restrictive ACL on agent:anonymous -> informational line (not a warning)
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "finance/", "none");
    const anonInfo = await runWith({ publicRead: true });
    expect(anonInfo).toBe(
      "public-read: anonymous visitors are restricted by ACL rules of 'agent:anonymous'.\n",
    );
    expect(anonInfo).not.toMatch(/warning:/i);
  });

  it("discovery matches servers by desk_id across all modes and refuses to proxy to a different DB without modifying files", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-disc-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-disc-b-"));
    const dirMissing = await mkdtemp(join(tmpdir(), "loredesk-disc-missing-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    cleanups.push(() => rm(dirMissing, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbB = join(dirB, "lore.db");
    const dbMissing = join(dirMissing, "lore.db");

    // Pre-create a distinct closed DB at dbB
    const deskBSetup = await openDesk({ path: dbB });
    const deskBId = await deskBSetup.getDeskId();
    await deskBSetup.close();

    // Start a public-read server on dbA (verifies desk_id discovery works in public-read too)
    const serverA = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      webhooks: { enabled: false },
    });
    cleanups.push(() => serverA.close());
    const deskAId = await serverA.desk.getDeskId();
    expect(deskAId).not.toBe(deskBId);

    // 1. Same DB matches via sidecar AND via port probe
    expect(await probeServerInfo(serverA.url, dbA)).toEqual({
      ok: true,
      desk_id: deskAId,
      auth: "public-read",
    });
    expect(await findRunningServerInfo({ dbPath: dbA })).toEqual({
      url: serverA.url,
      auth: "public-read",
    });
    expect(await findRunningServerInfo({ dbPath: dbA, port: serverA.port })).toEqual({
      url: serverA.url,
      auth: "public-read",
    });

    // 2. Different DB (dbB) must NOT match via port probe or via stale sidecar, and dbB stays untouched
    const filesBBefore = (await readdir(dirB)).sort();
    const mtimeBBefore = (await stat(dbB)).mtimeMs;
    expect(await probeServerInfo(serverA.url, dbB)).toBeUndefined();
    expect(await findRunningServerInfo({ dbPath: dbB, port: serverA.port })).toBeUndefined();
    expect((await readdir(dirB)).sort()).toEqual(filesBBefore);
    expect((await stat(dbB)).mtimeMs).toBe(mtimeBBefore);

    // Write a stale sidecar next to dbB pointing to serverA's URL -> still refused because desk_id differs
    await writeServerDiscovery(dbB, {
      url: serverA.url,
      pid: process.pid,
      db: dbB,
      auth: "public-read",
    });
    expect(await findRunningServerInfo({ dbPath: dbB, port: serverA.port })).toBeUndefined();
    expect((await stat(dbB)).mtimeMs).toBe(mtimeBBefore);

    // 3. Missing local DB must NOT match or create any file
    expect(await probeServerInfo(serverA.url, dbMissing)).toBeUndefined();
    expect(await findRunningServerInfo({ dbPath: dbMissing, port: serverA.port })).toBeUndefined();
    expect(existsSync(dbMissing)).toBe(false);

    // 4. :memory: must NOT match a running server on port
    expect(await probeServerInfo(serverA.url, ":memory:")).toBeUndefined();
    expect(await findRunningServerInfo({ dbPath: ":memory:", port: serverA.port })).toBeUndefined();

    // 5. Stdio MCP targeting dbB with serverA's port must NOT proxy to serverA (starts embedded on dbB)
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const stdioB = await startStdioMcp({
      actor: "agent:other",
      dbPath: dbB,
      port: serverA.port,
      transport: serverTransport,
    });
    cleanups.push(() => stdioB.close());
    expect(stdioB.mode).toBe("embedded");
    expect(stdioB.serverUrl).not.toBe(serverA.url);
  });

  it("validates browser session cookies, isVerifiedHumanPrincipal, and rejectUnauthenticatedHuman in resolveHttpPrincipal", async () => {
    const desk = await openDesk({ path: ":memory:" });
    cleanups.push(() => desk.close());

    const human = await desk.actors.addActor("human:patryk", { withToken: true });
    const agent = await desk.actors.addActor("agent:coder", { withToken: true });
    const secret = "0123456789abcdef0123456789abcdef";

    // Cookie parsing & formatting helpers
    expect(DEFAULT_LOCAL_ACTOR).toBe("human:local");
    expect(DEFAULT_MCP_ACTOR).toBe("agent:local");
    expect(formatLocalBrowserSessionCookie(secret)).toBe(
      `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/`,
    );
    expect(parseCookieValue(null, LOCAL_BROWSER_SESSION_COOKIE)).toBeUndefined();
    expect(parseCookieValue("other=1; foo=bar", LOCAL_BROWSER_SESSION_COOKIE)).toBeUndefined();
    expect(
      parseCookieValue(
        `other=1; ${LOCAL_BROWSER_SESSION_COOKIE}=${secret}; trailing=2`,
        LOCAL_BROWSER_SESSION_COOKIE,
      ),
    ).toBe(secret);

    // hasValidBrowserSessionCookie handles missing, mismatched, and different-length values without throwing
    expect(hasValidBrowserSessionCookie(new Request("http://127.0.0.1/"), secret)).toBe(false);
    expect(
      hasValidBrowserSessionCookie(
        new Request("http://127.0.0.1/", {
          headers: { cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=short` },
        }),
        secret,
      ),
    ).toBe(false);
    expect(
      hasValidBrowserSessionCookie(
        new Request("http://127.0.0.1/", {
          headers: {
            cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=ffffffffffffffffffffffffffffffff`,
          },
        }),
        secret,
      ),
    ).toBe(false);
    expect(
      hasValidBrowserSessionCookie(
        new Request("http://127.0.0.1/", {
          headers: { cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}` },
        }),
        undefined,
      ),
    ).toBe(false);
    expect(
      hasValidBrowserSessionCookie(
        new Request("http://127.0.0.1/", {
          headers: { cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}` },
        }),
        secret,
      ),
    ).toBe(true);

    // isVerifiedHumanPrincipal matrix
    expect(isVerifiedHumanPrincipal({ kind: "anonymous" })).toBe(false);
    expect(
      isVerifiedHumanPrincipal({ kind: "actor", actor: "agent:coder", authenticated: true }),
    ).toBe(false);
    expect(
      isVerifiedHumanPrincipal({
        kind: "actor",
        actor: "agent:coder",
        authenticated: false,
        browserSession: true,
      }),
    ).toBe(false);
    expect(
      isVerifiedHumanPrincipal({ kind: "actor", actor: "human:local", authenticated: false }),
    ).toBe(false);
    expect(
      isVerifiedHumanPrincipal({
        kind: "actor",
        actor: "human:local",
        authenticated: false,
        browserSession: false,
      }),
    ).toBe(false);
    expect(
      isVerifiedHumanPrincipal({
        kind: "actor",
        actor: "human:local",
        authenticated: false,
        browserSession: true,
      }),
    ).toBe(true);
    expect(
      isVerifiedHumanPrincipal({ kind: "actor", actor: "human:patryk", authenticated: true }),
    ).toBe(true);

    // resolveHttpPrincipal with browserSessionSecret in local mode
    const noCookiePrincipal = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/api/v1/orient"),
      desk,
      { authMode: "local", browserSessionSecret: secret },
    );
    expect(noCookiePrincipal).toEqual({
      kind: "actor",
      actor: "human:local",
      authenticated: false,
    });
    expect("browserSession" in noCookiePrincipal).toBe(false);
    expect(isVerifiedHumanPrincipal(noCookiePrincipal)).toBe(false);

    const validCookiePrincipal = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/api/v1/orient", {
        headers: { cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}` },
      }),
      desk,
      { authMode: "local", browserSessionSecret: secret },
    );
    expect(validCookiePrincipal).toEqual({
      kind: "actor",
      actor: "human:local",
      authenticated: false,
      browserSession: true,
    });
    expect(isVerifiedHumanPrincipal(validCookiePrincipal)).toBe(true);

    const validCookieHeaderHuman = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/api/v1/orient", {
        headers: {
          cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}`,
          "x-loredesk-actor": "human:patryk",
        },
      }),
      desk,
      { authMode: "local", browserSessionSecret: secret },
    );
    expect(validCookieHeaderHuman).toEqual({
      kind: "actor",
      actor: "human:patryk",
      authenticated: false,
      browserSession: true,
    });
    expect(isVerifiedHumanPrincipal(validCookieHeaderHuman)).toBe(true);

    // Cookie is ignored in token / public-read modes
    await expect(
      resolveHttpPrincipal(
        new Request("http://127.0.0.1/api/v1/orient", {
          headers: { cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}` },
        }),
        desk,
        { authMode: "token", browserSessionSecret: secret },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(
      await resolveHttpPrincipal(
        new Request("http://127.0.0.1/api/v1/orient", {
          headers: { cookie: `${LOCAL_BROWSER_SESSION_COOKIE}=${secret}` },
        }),
        desk,
        { authMode: "public-read", browserSessionSecret: secret },
      ),
    ).toEqual({ kind: "anonymous" });

    // rejectUnauthenticatedHuman (used by /mcp)
    await expect(
      resolveHttpPrincipal(
        new Request("http://127.0.0.1/mcp", {
          headers: { "x-loredesk-actor": "human:local" },
        }),
        desk,
        { authMode: "local", defaultActor: DEFAULT_MCP_ACTOR, rejectUnauthenticatedHuman: true },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await expect(
      resolveHttpPrincipal(new Request("http://127.0.0.1/mcp"), desk, {
        authMode: "local",
        defaultActor: DEFAULT_LOCAL_ACTOR,
        rejectUnauthenticatedHuman: true,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(
      await resolveHttpPrincipal(new Request("http://127.0.0.1/mcp"), desk, {
        authMode: "local",
        defaultActor: DEFAULT_MCP_ACTOR,
        rejectUnauthenticatedHuman: true,
      }),
    ).toEqual({ kind: "actor", actor: "agent:local", authenticated: false });

    expect(
      await resolveHttpPrincipal(
        new Request("http://127.0.0.1/mcp", {
          headers: { "x-loredesk-actor": "agent:coder" },
        }),
        desk,
        { authMode: "local", defaultActor: DEFAULT_MCP_ACTOR, rejectUnauthenticatedHuman: true },
      ),
    ).toEqual({ kind: "actor", actor: "agent:coder", authenticated: false });

    // Valid human Bearer token still succeeds with rejectUnauthenticatedHuman: true
    const authedHuman = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/mcp", {
        headers: { authorization: `Bearer ${human.token}` },
      }),
      desk,
      { authMode: "local", defaultActor: DEFAULT_MCP_ACTOR, rejectUnauthenticatedHuman: true },
    );
    expect(authedHuman).toEqual({
      kind: "actor",
      actor: "human:patryk",
      authenticated: true,
    });
    expect(isVerifiedHumanPrincipal(authedHuman)).toBe(true);

    // Valid agent Bearer token is NOT a verified human principal
    const authedAgent = await resolveHttpPrincipal(
      new Request("http://127.0.0.1/mcp", {
        headers: { authorization: `Bearer ${agent.token}` },
      }),
      desk,
      { authMode: "local", defaultActor: DEFAULT_MCP_ACTOR, rejectUnauthenticatedHuman: true },
    );
    expect(isVerifiedHumanPrincipal(authedAgent)).toBe(false);
  });
});
