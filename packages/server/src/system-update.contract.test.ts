import {
  createDesk,
  ErrorEnvelopeSchema,
  generateOpenApiSpec,
  openDatabase,
  SystemUpdateInfoSchema,
  SystemUpgradeResponseSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTOR_HEADER } from "./actor.js";
import { createApp } from "./app.js";
import {
  compareSemver,
  detectInstallMethod,
  type ExecFileLike,
  isValidSemver,
  recommendedCommandFor,
  SystemUpdateService,
} from "./system-update.js";

function makeRegistryResponse(version: string, status = 200): Response {
  return new Response(JSON.stringify({ version }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("SystemUpdateService & /api/system/update + /api/system/upgrade contracts", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("semver validation and comparison", () => {
    it("accepts strict semver and rejects injection strings", () => {
      expect(isValidSemver("0.6.0")).toBe(true);
      expect(isValidSemver("1.2.3-beta.1")).toBe(true);
      expect(isValidSemver("10.20.30-rc.0")).toBe(true);

      const badValues = [
        "",
        "latest",
        "v0.6.0",
        "0.6.0; rm -rf /",
        "$(whoami)",
        "0.6.0 && id",
        "0.6.0 | cat /etc/passwd",
        "../evil",
        "0.6",
        "0.6.0+build",
        "0.6.0\n0.7.0",
      ];
      for (const bad of badValues) {
        expect(isValidSemver(bad), `expected '${bad}' to be rejected`).toBe(false);
      }
    });

    it("compares semver versions including prereleases", () => {
      expect(compareSemver("0.5.0", "0.6.0")).toBe(-1);
      expect(compareSemver("0.6.0", "0.5.0")).toBe(1);
      expect(compareSemver("0.6.0", "0.6.0")).toBe(0);
      expect(compareSemver("0.6.0-alpha.1", "0.6.0")).toBe(-1);
      expect(compareSemver("0.6.0", "0.6.0-alpha.1")).toBe(1);
      expect(compareSemver("0.6.0-alpha.1", "0.6.0-alpha.2")).toBe(-1);
      expect(compareSemver("0.6.0-alpha.2", "0.6.0-beta.1")).toBe(-1);
      expect(compareSemver("0.6.0-1", "0.6.0-alpha")).toBe(-1);
      expect(compareSemver("0.10.0", "0.9.9")).toBe(1);
    });
  });

  describe("detectInstallMethod", () => {
    it("detects all 6 install methods accurately", () => {
      const noFiles = () => false;
      const emptyRead = () => "";

      // 1. managed
      expect(
        detectInstallMethod({
          env: { LOREDESK_MANAGED: "1" },
          scriptPath: "/usr/local/bin/loredesk",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("managed");
      expect(
        detectInstallMethod({
          env: { LOREDESK_INSTALL_METHOD: "managed" },
          scriptPath: "/usr/local/bin/loredesk",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("managed");

      // 2. docker
      expect(
        detectInstallMethod({
          env: { LOREDESK_DOCKER: "1" },
          scriptPath: "/usr/local/bin/loredesk",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("docker");
      expect(
        detectInstallMethod({
          env: {},
          scriptPath: "/usr/local/bin/loredesk",
          existsSync: (p) => p === "/.dockerenv",
          readFileSync: emptyRead,
        }),
      ).toBe("docker");
      expect(
        detectInstallMethod({
          env: {},
          scriptPath: "/usr/local/bin/loredesk",
          existsSync: (p) => p === "/proc/1/cgroup",
          readFileSync: () => "12:memory:/kubepods/pod123",
        }),
      ).toBe("docker");

      // 3. npx
      expect(
        detectInstallMethod({
          env: {},
          scriptPath: "/home/user/.npm/_npx/abcdef/node_modules/.bin/loredesk",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("npx");
      expect(
        detectInstallMethod({
          env: { npm_command: "exec" },
          scriptPath: "/usr/local/bin/loredesk",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("npx");

      // 4. source
      expect(
        detectInstallMethod({
          env: {},
          scriptPath: "/workspace/loredesk/packages/cli/dist/bin.js",
          existsSync: (p) =>
            p === "/workspace/loredesk/packages/cli" ||
            p === "/workspace/loredesk/pnpm-workspace.yaml",
          readFileSync: emptyRead,
        }),
      ).toBe("source");

      // 5. pnpm-global
      expect(
        detectInstallMethod({
          env: {},
          scriptPath: "/home/user/.local/share/pnpm/global/5/node_modules/loredesk/dist/bin.js",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("pnpm-global");

      // 6. npm-global (default)
      expect(
        detectInstallMethod({
          env: {},
          scriptPath: "/usr/local/lib/node_modules/loredesk/dist/bin.js",
          existsSync: noFiles,
          readFileSync: emptyRead,
        }),
      ).toBe("npm-global");
    });

    it("formats recommended manual commands per install method", () => {
      expect(recommendedCommandFor("npm-global", "0.6.0")).toBe("npm install -g loredesk@0.6.0");
      expect(recommendedCommandFor("pnpm-global", "0.6.0")).toBe("pnpm add -g loredesk@0.6.0");
      expect(recommendedCommandFor("npx", "0.6.0")).toBe("npx loredesk@latest");
      expect(recommendedCommandFor("docker", "0.6.0")).toBe(
        "docker pull ghcr.io/loredesk/loredesk:latest && docker compose up -d",
      );
      expect(recommendedCommandFor("source", "0.6.0")).toBe(
        "git pull && pnpm install && pnpm build",
      );
      expect(recommendedCommandFor("managed", "0.6.0")).toBeNull();
    });
  });

  describe("HTTP authorization & gating", () => {
    async function makeDesk() {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());
      return desk;
    }

    it("returns 403 FORBIDDEN when allowSelfUpgrade is omitted or false", async () => {
      const desk = await makeDesk();
      const appDefault = createApp({ desk, authMode: "local" });
      const appFalse = createApp({ desk, authMode: "local", allowSelfUpgrade: false });

      for (const app of [appDefault, appFalse]) {
        const getRes = await app.request("http://127.0.0.1:4747/api/system/update", {
          headers: { host: "127.0.0.1:4747" },
        });
        expect(getRes.status).toBe(403);
        expect(getRes.headers.get("cache-control")).toBe("no-store");
        expect(ErrorEnvelopeSchema.parse(await getRes.json()).error.code).toBe("FORBIDDEN");

        const postRes = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
          method: "POST",
          headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(postRes.status).toBe(403);
        expect(postRes.headers.get("cache-control")).toBe("no-store");
        expect(ErrorEnvelopeSchema.parse(await postRes.json()).error.code).toBe("FORBIDDEN");
      }
    });

    it("returns 403 FORBIDDEN in public-read mode even if allowSelfUpgrade is true", async () => {
      const desk = await makeDesk();
      const admin = await desk.actors.addActor("human:admin", { withToken: true });
      const app = createApp({
        desk,
        authMode: "public-read",
        allowSelfUpgrade: true,
      });

      const anonGet = await app.request("/api/system/update");
      expect(anonGet.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await anonGet.json()).error.code).toBe("FORBIDDEN");

      const authedGet = await app.request("/api/system/update", {
        headers: { authorization: `Bearer ${admin.token ?? ""}` },
      });
      expect(authedGet.status).toBe(403);

      const postRes = await app.request("/api/system/upgrade", {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token ?? ""}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(postRes.status).toBe(403);
    });

    it("returns 403 FORBIDDEN for agent:* actors and for human:* actors with restricted ACL", async () => {
      const desk = await makeDesk();
      await desk.actors.addActor("human:restricted");
      await desk.acl.set("human:restricted", "secret/", "none");

      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        fetchImpl: async () => makeRegistryResponse("0.6.0"),
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      // Agent actor -> 403
      const agentGet = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747", [ACTOR_HEADER]: "agent:bot" },
      });
      expect(agentGet.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await agentGet.json()).error.code).toBe("FORBIDDEN");

      const agentPost = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4747",
          [ACTOR_HEADER]: "agent:bot",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(agentPost.status).toBe(403);

      // Human actor with restrictive ACL -> 403
      const restrictedGet = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747", [ACTOR_HEADER]: "human:restricted" },
      });
      expect(restrictedGet.status).toBe(403);

      const restrictedPost = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4747",
          [ACTOR_HEADER]: "human:restricted",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(restrictedPost.status).toBe(403);

      // Unrestricted human actor -> 200
      const okGet = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747", [ACTOR_HEADER]: "human:local" },
      });
      expect(okGet.status).toBe(200);
    });

    it("exposes version on both /api/v1/health and /api/health", async () => {
      const desk = await makeDesk();
      const app = createApp({ desk, authMode: "local", version: "0.5.0" });

      for (const path of ["/api/v1/health", "/api/health"]) {
        const res = await app.request(`http://127.0.0.1:4747${path}`, {
          headers: { host: "127.0.0.1:4747" },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body.ok).toBe(true);
        expect(body.version).toBe("0.5.0");
      }
    });
  });

  describe("GET /api/system/update caching, refresh, and offline fallback", () => {
    it("caches registry response for 6h and bypasses cache on ?refresh=1 and ?check=1", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
      let versionToReturn = "0.6.0";
      const fetchSpy = vi.fn(async () => makeRegistryResponse(versionToReturn));

      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        fetchImpl: fetchSpy,
        now: () => nowMs,
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const res1 = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747" },
      });
      expect(res1.status).toBe(200);
      expect(res1.headers.get("cache-control")).toBe("no-store");
      const info1 = SystemUpdateInfoSchema.parse(await res1.json());
      expect(info1.current_version).toBe("0.5.0");
      expect(info1.latest_version).toBe("0.6.0");
      expect(info1.update_available).toBe(true);
      expect(info1.release_url).toBe("https://github.com/loredesk/loredesk/releases/tag/v0.6.0");
      expect(info1.can_self_upgrade).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Within 6h window -> cache hit
      nowMs += 2 * 60 * 60 * 1000;
      versionToReturn = "0.6.1";
      const res2 = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747" },
      });
      const info2 = SystemUpdateInfoSchema.parse(await res2.json());
      expect(info2.latest_version).toBe("0.6.0");
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // ?refresh=1 bypasses cache
      const res3 = await app.request("http://127.0.0.1:4747/api/system/update?refresh=1", {
        headers: { host: "127.0.0.1:4747" },
      });
      const info3 = SystemUpdateInfoSchema.parse(await res3.json());
      expect(info3.latest_version).toBe("0.6.1");
      expect(info3.release_url).toBe("https://github.com/loredesk/loredesk/releases/tag/v0.6.1");
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // ?check=1 also bypasses cache
      versionToReturn = "0.6.2";
      const res4 = await app.request("http://127.0.0.1:4747/api/system/update?check=1", {
        headers: { host: "127.0.0.1:4747" },
      });
      const info4 = SystemUpdateInfoSchema.parse(await res4.json());
      expect(info4.latest_version).toBe("0.6.2");
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      // After 6h TTL expires -> refetches automatically
      nowMs += 6 * 60 * 60 * 1000 + 1;
      versionToReturn = "0.6.3";
      const res5 = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747" },
      });
      const info5 = SystemUpdateInfoSchema.parse(await res5.json());
      expect(info5.latest_version).toBe("0.6.3");
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });

    it("falls back gracefully without 500 when registry is offline or times out", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        fetchImpl: async () => {
          throw new Error("fetch failed: ENOTFOUND registry.npmjs.org");
        },
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const res = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747" },
      });
      expect(res.status).toBe(200);
      const info = SystemUpdateInfoSchema.parse(await res.json());
      expect(info.current_version).toBe("0.5.0");
      expect(info.latest_version).toBeNull();
      expect(info.update_available).toBe(false);
      expect(info.error).toContain("Could not reach npm registry");
    });

    it("passes redirect: 'error' in fetch init when calling the registry", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      const fetchSpy = vi.fn<typeof globalThis.fetch>(async () => makeRegistryResponse("0.6.0"));
      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        fetchImpl: fetchSpy,
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const res = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747" },
      });
      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] ?? [];
      expect(init).toMatchObject({ redirect: "error" });
    });
  });

  describe("POST /api/system/upgrade execution, validation, locking, and errors", () => {
    it("rejects shell injection payloads and invalid semver with HTTP 400", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      const execSpy = vi.fn<ExecFileLike>(async () => ({ stdout: "", stderr: "" }));
      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        fetchImpl: async () => makeRegistryResponse("0.6.0"),
        execFileImpl: execSpy,
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const malicious = ["0.6.0; rm -rf /", "$(whoami)", "0.6.0 && id", "../evil", "latest"];
      for (const target_version of malicious) {
        const res = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
          method: "POST",
          headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
          body: JSON.stringify({ target_version }),
        });
        expect(res.status, `target '${target_version}' should return 400`).toBe(400);
      }
      expect(execSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when already on latest/older version or when can_self_upgrade is false", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      const upToDateSvc = new SystemUpdateService({
        currentVersion: "0.6.0",
        installMethod: "npm-global",
        fetchImpl: async () => makeRegistryResponse("0.6.0"),
      });
      const app1 = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: upToDateSvc,
      });

      const sameRes = await app1.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({ target_version: "0.6.0" }),
      });
      expect(sameRes.status).toBe(400);

      const olderRes = await app1.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({ target_version: "0.5.0" }),
      });
      expect(olderRes.status).toBe(400);

      const npxSvc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npx",
        fetchImpl: async () => makeRegistryResponse("0.6.0"),
      });
      const app2 = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: npxSvc,
      });

      const manualRes = await app2.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({ target_version: "0.6.0" }),
      });
      expect(manualRes.status).toBe(400);
    });

    it("enforces 409 concurrent upgrade lock, runs execFile safely without shell:true, and triggers onRestart", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      let releaseExec!: () => void;
      const execGate = new Promise<void>((r) => {
        releaseExec = r;
      });
      const execSpy = vi.fn<ExecFileLike>(async () => {
        await execGate;
        return { stdout: "added 1 package", stderr: "" };
      });
      const onRestartSpy = vi.fn();

      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        restartDelayMs: 5,
        fetchImpl: async () => makeRegistryResponse("0.6.0"),
        execFileImpl: execSpy,
        onRestart: onRestartSpy,
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const firstRes = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(firstRes.status).toBe(202);
      const upgradeBody = SystemUpgradeResponseSchema.parse(await firstRes.json());
      expect(upgradeBody).toEqual({
        ok: true,
        status: "upgrading",
        from_version: "0.5.0",
        target_version: "0.6.0",
        install_method: "npm-global",
      });

      // Concurrent request while upgrading -> 409 CONFLICT
      const secondRes = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(secondRes.status).toBe(409);
      expect(ErrorEnvelopeSchema.parse(await secondRes.json()).error.code).toBe("CONFLICT");

      // Verify exact binary and args array with NO shell: true
      expect(execSpy).toHaveBeenCalledTimes(1);
      const [file, args, opts] = execSpy.mock.calls[0] ?? [];
      expect(file).toBe("npm");
      expect(args).toEqual(["install", "-g", "loredesk@0.6.0"]);
      expect(opts).not.toHaveProperty("shell", true);

      // Finish execFile -> transitions to restarting and calls onRestart
      releaseExec();
      await svc.waitForActiveUpgrade();
      const statusAfter = await svc.getUpdateInfo();
      expect(statusAfter.status).toBe("restarting");

      await new Promise((r) => setTimeout(r, 25));
      expect(onRestartSpy).toHaveBeenCalledTimes(1);
    });

    it("prevents cold-cache race when two concurrent POST /api/system/upgrade calls await a slow registry fetch", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      let releaseExec!: () => void;
      const execGate = new Promise<void>((r) => {
        releaseExec = r;
      });
      const execSpy = vi.fn<ExecFileLike>(async () => {
        await execGate;
        return { stdout: "added 1 package", stderr: "" };
      });
      const slowFetch = vi.fn<typeof globalThis.fetch>(async () => {
        await new Promise((r) => setTimeout(r, 30));
        return makeRegistryResponse("0.6.0");
      });

      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "npm-global",
        fetchImpl: slowFetch,
        execFileImpl: execSpy,
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const reqInit = {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({}),
      };
      const [resA, resB] = await Promise.all([
        app.request("http://127.0.0.1:4747/api/system/upgrade", reqInit),
        app.request("http://127.0.0.1:4747/api/system/upgrade", reqInit),
      ]);

      const responses = [resA, resB];
      const accepted = responses.filter((r) => r.status === 202);
      const conflicted = responses.filter((r) => r.status === 409);
      expect(accepted).toHaveLength(1);
      expect(conflicted).toHaveLength(1);

      const acceptedBody = SystemUpgradeResponseSchema.parse(await accepted[0]?.json());
      expect(acceptedBody.ok).toBe(true);
      expect(acceptedBody.target_version).toBe("0.6.0");

      const conflictBody = ErrorEnvelopeSchema.parse(await conflicted[0]?.json());
      expect(conflictBody.error.code).toBe("CONFLICT");

      expect(execSpy).toHaveBeenCalledTimes(1);

      releaseExec();
      await svc.waitForActiveUpgrade();
    });

    it("records EACCES failure and updates recommended_command to sudo fallback", async () => {
      const storage = await openDatabase({ path: ":memory:" });
      const desk = createDesk({ storage });
      cleanups.push(() => desk.close());

      const execSpy = vi.fn<ExecFileLike>(async () => {
        const err = new Error(
          "EACCES: permission denied, open '/usr/local/lib/node_modules/loredesk/package.json'",
        ) as Error & { code?: string };
        err.code = "EACCES";
        throw err;
      });

      const svc = new SystemUpdateService({
        currentVersion: "0.5.0",
        installMethod: "pnpm-global",
        fetchImpl: async () => makeRegistryResponse("0.6.0"),
        execFileImpl: execSpy,
      });
      const app = createApp({
        desk,
        authMode: "local",
        allowSelfUpgrade: true,
        systemUpdate: svc,
      });

      const res = await app.request("http://127.0.0.1:4747/api/system/upgrade", {
        method: "POST",
        headers: { host: "127.0.0.1:4747", "content-type": "application/json" },
        body: JSON.stringify({ target_version: "0.6.0" }),
      });
      expect(res.status).toBe(202);
      await svc.waitForActiveUpgrade();

      expect(execSpy).toHaveBeenCalledWith(
        "pnpm",
        ["add", "-g", "loredesk@0.6.0"],
        expect.objectContaining({ timeout: 120_000 }),
      );

      const infoRes = await app.request("http://127.0.0.1:4747/api/system/update", {
        headers: { host: "127.0.0.1:4747" },
      });
      expect(infoRes.status).toBe(200);
      const info = SystemUpdateInfoSchema.parse(await infoRes.json());
      expect(info.status).toBe("failed");
      expect(info.error).toContain("EACCES");
      expect(info.recommended_command).toBe("sudo pnpm add -g loredesk@0.6.0");
    });
  });

  describe("OpenAPI specification", () => {
    it("documents /api/system/update and /api/system/upgrade with schemas", () => {
      const spec = generateOpenApiSpec({ version: "0.5.0" });
      expect(spec.paths["/api/system/update"]?.get).toBeDefined();
      expect(spec.paths["/api/system/upgrade"]?.post).toBeDefined();
      expect(spec.components.schemas.InstallMethod).toBeDefined();
      expect(spec.components.schemas.UpdateStatus).toBeDefined();
      expect(spec.components.schemas.SystemUpdateInfo).toBeDefined();
      expect(spec.components.schemas.SystemUpgradeInput).toBeDefined();
      expect(spec.components.schemas.SystemUpgradeResponse).toBeDefined();
    });
  });
});
