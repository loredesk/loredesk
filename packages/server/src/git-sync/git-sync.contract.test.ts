import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFakeClock, openDesk } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningNodeServer, startNodeServer } from "../node-server.js";

const execFileAsync = promisify(execFile);

const servers: RunningNodeServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function rawGit(args: readonly string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
  });
  return stdout;
}

async function createBareRepo(): Promise<string> {
  const dir = await makeTempDir("loredesk-srv-git-bare-");
  await rawGit(["init", "--bare", "-b", "main", dir]);
  return dir;
}

async function cloneBareRepo(bareDir: string): Promise<string> {
  const checkoutDir = await makeTempDir("loredesk-srv-git-check-");
  await rawGit(["clone", "--branch", "main", bareDir, checkoutDir]);
  return checkoutDir;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

describe("Git Sync REST API & background dispatcher", () => {
  it("enforces unrestricted human admin auth (403 PUBLIC_READ_ONLY anonymous, 403 FORBIDDEN agent & ACL-restricted human)", async () => {
    const desk = await openDesk({ clock: createFakeClock("2026-12-31T10:00:00.000Z") });
    const admin = await desk.actors.createActor("human:admin", { name: "Admin", withToken: true });
    const restrictedHuman = await desk.actors.createActor("human:limited", {
      name: "Limited",
      withToken: true,
    });
    const agent = await desk.actors.createActor("agent:worker", {
      name: "Worker",
      withToken: true,
    });
    await desk.acl.set("human:limited", "secret/", "none");

    const server = await startNodeServer({
      desk,
      port: 0,
      publicRead: true,
      uiDir: false,
      webhooks: { enabled: false },
      gitSync: { enabled: false },
    });
    servers.push(server);

    const request = (method: string, path: string, token?: string, body?: unknown) =>
      fetch(`${server.url}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Anonymous in public-read -> 403 PUBLIC_READ_ONLY
    for (const [method, path, body] of [
      ["GET", "/api/v1/git-sync", undefined],
      ["PUT", "/api/v1/git-sync", { enabled: false }],
      ["POST", "/api/v1/git-sync/run", {}],
      ["DELETE", "/api/v1/git-sync", undefined],
    ] as const) {
      const res = await request(method, path, undefined, body);
      expect(res.status, `anon ${method} ${path}`).toBe(403);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("PUBLIC_READ_ONLY");
    }

    // Agent -> 403 FORBIDDEN
    for (const [method, path, body] of [
      ["GET", "/api/v1/git-sync", undefined],
      ["PUT", "/api/v1/git-sync", { enabled: false }],
      ["POST", "/api/v1/git-sync/run", {}],
      ["DELETE", "/api/v1/git-sync", undefined],
    ] as const) {
      const res = await request(method, path, agent.token, body);
      expect(res.status, `agent ${method} ${path}`).toBe(403);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("FORBIDDEN");
    }

    // ACL-restricted human -> 403 FORBIDDEN
    for (const [method, path, body] of [
      ["GET", "/api/v1/git-sync", undefined],
      ["PUT", "/api/v1/git-sync", { enabled: false }],
      ["POST", "/api/v1/git-sync/run", {}],
      ["DELETE", "/api/v1/git-sync", undefined],
    ] as const) {
      const res = await request(method, path, restrictedHuman.token, body);
      expect(res.status, `limited human ${method} ${path}`).toBe(403);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("FORBIDDEN");
    }

    // Unrestricted human admin -> 200 with Cache-Control: no-store
    const okRes = await request("GET", "/api/v1/git-sync", admin.token);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const summary = (await okRes.json()) as { enabled: boolean; has_auth_token: boolean };
    expect(summary.enabled).toBe(false);
    expect(summary.has_auth_token).toBe(false);
  });

  it("masks auth_token across PUT, GET, clear_auth_token, and DELETE", async () => {
    const desk = await openDesk({ clock: createFakeClock("2026-12-31T10:00:00.000Z") });
    const admin = await desk.actors.createActor("human:admin", { name: "Admin", withToken: true });
    const server = await startNodeServer({
      desk,
      port: 0,
      requireToken: true,
      uiDir: false,
      webhooks: { enabled: false },
      gitSync: { enabled: false },
    });
    servers.push(server);

    const tokenSecret = "ghp_restContractSecretToken_112233";
    const headers = {
      authorization: `Bearer ${admin.token}`,
      "content-type": "application/json",
    };

    const putRes = await fetch(`${server.url}/api/v1/git-sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        remote_url: "https://github.com/org/knowledge.git",
        branch: "main",
        subdir: "okf",
        auth_token: tokenSecret,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(tokenSecret);
    const putJson = JSON.parse(putText) as Record<string, unknown>;
    expect(putJson.has_auth_token).toBe(true);
    expect("auth_token" in putJson).toBe(false);

    const getRes = await fetch(`${server.url}/api/v1/git-sync`, {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(tokenSecret);
    const getJson = JSON.parse(getText) as Record<string, unknown>;
    expect(getJson.has_auth_token).toBe(true);
    expect("auth_token" in getJson).toBe(false);

    // Clear token explicitly
    const clearRes = await fetch(`${server.url}/api/v1/git-sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ clear_auth_token: true }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as { has_auth_token: boolean; enabled: boolean };
    expect(clearJson.has_auth_token).toBe(false);
    expect(clearJson.enabled).toBe(true);

    // Re-set token then DELETE -> disables and clears token
    await fetch(`${server.url}/api/v1/git-sync`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ auth_token: tokenSecret }),
    });
    const delRes = await fetch(`${server.url}/api/v1/git-sync`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { enabled: boolean; has_auth_token: boolean };
    expect(delJson.enabled).toBe(false);
    expect(delJson.has_auth_token).toBe(false);
  });

  it("supports manual POST /api/v1/git-sync/run (ok then noop) and automatic background mirroring on REST publish", async () => {
    const bareDir = await createBareRepo();
    const desk = await openDesk({
      clock: createFakeClock("2026-12-31T10:00:00.000Z"),
      gitSync: { allowLocalRemote: true },
    });
    const admin = await desk.actors.createActor("human:admin", { name: "Admin", withToken: true });
    const server = await startNodeServer({
      desk,
      port: 0,
      requireToken: true,
      uiDir: false,
      webhooks: { enabled: false },
      gitSync: { enabled: true, tickIntervalMs: 100, allowLocalRemote: true },
    });
    servers.push(server);

    const authHeaders = {
      authorization: `Bearer ${admin.token}`,
      "content-type": "application/json",
    };

    // Configure git sync via REST
    const cfgRes = await fetch(`${server.url}/api/v1/git-sync`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        enabled: true,
        remote_url: bareDir,
        branch: "main",
        allow_local_remote: true,
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 1. Manual run on empty desk -> exports index.md + log.md (status: "ok")
    const run1Res = await fetch(`${server.url}/api/v1/git-sync/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(run1Res.status).toBe(200);
    const run1 = (await run1Res.json()) as { status: string; commit_sha: string | null };
    expect(run1.status).toBe("ok");
    expect(run1.commit_sha).toMatch(/^[0-9a-f]{40}$/);

    // 2. Second manual run with no changes -> status: "noop"
    const run2Res = await fetch(`${server.url}/api/v1/git-sync/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(run2Res.status).toBe(200);
    const run2 = (await run2Res.json()) as { status: string; commit_sha: string | null };
    expect(run2.status).toBe("noop");
    expect(run2.commit_sha).toBe(run1.commit_sha);

    // 3. Publish a new concept via REST -> background GitSyncDispatcher automatically mirrors it!
    const writeRes = await fetch(`${server.url}/api/v1/concepts/guides/auto-mirror`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        type: "Guide",
        title: "Auto Mirror",
        body: "Published over REST and mirrored automatically.",
        status: "published",
      }),
    });
    expect(writeRes.status).toBe(201);

    await waitFor(async () => {
      const statusRes = await fetch(`${server.url}/api/v1/git-sync`, {
        headers: { authorization: `Bearer ${admin.token}` },
      });
      const status = (await statusRes.json()) as {
        last_commit_sha: string | null;
        last_sync_status: string | null;
      };
      return status.last_sync_status === "ok" && status.last_commit_sha !== run1.commit_sha;
    });

    await server.gitSyncDispatcher.whenIdle();

    const checkout = await cloneBareRepo(bareDir);
    expect(existsSync(join(checkout, "guides/auto-mirror.md"))).toBe(true);
    const content = await readFile(join(checkout, "guides/auto-mirror.md"), "utf8");
    expect(content).toContain("Published over REST and mirrored automatically.");
  });
});
