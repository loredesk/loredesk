import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  openDatabase,
  openDesk,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  isJsonContentType,
  isLoopbackHost,
  isLoopbackOrigin,
  isUnspecifiedHost,
  parseHostHeaderHostname,
  resolveAuthMode,
  resolveHttpPrincipal,
  resolvePrincipalAcl,
  startNodeServer,
  startStdioMcp,
} from "./index.js";

describe("@loredesk/server", () => {
  it("exposes /api/v1/health with auth mode on the Hono app", async () => {
    const storage = await openDatabase({ path: ":memory:" });
    const desk = createDesk({ storage });
    try {
      const localApp = createApp({ desk });
      const localRes = await localApp.request("/api/v1/health", {
        headers: { host: "127.0.0.1" },
      });
      expect(localRes.status).toBe(200);
      expect(await localRes.json()).toEqual({ ok: true, db: ":memory:", auth: "local" });

      const tokenApp = createApp({ desk, authMode: "token" });
      const tokenRes = await tokenApp.request("/api/v1/health");
      expect(tokenRes.status).toBe(200);
      expect(await tokenRes.json()).toEqual({ ok: true, db: ":memory:", auth: "token" });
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
});
