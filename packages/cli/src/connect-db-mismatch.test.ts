import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDesk } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { type ConnectOutput, runCli } from "./index.js";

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

describe("loredesk connect --url database mismatch protection (issue #8)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("refuses connect --url when token-mode server uses a different DB without creating local lore.db", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-desk-"));
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-elsewhere-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbB = join(dirB, "lore.db");

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Explicit --db pointing to dirB (--json)
    const mismatchJson = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(mismatchJson.code).toBe(1);
    expect(mismatchJson.stdout).toBe("");
    expect(mismatchJson.stderr).toContain(resolve(dbA));
    expect(mismatchJson.stderr).toContain(resolve(dbB));
    expect(mismatchJson.stderr).toContain(`--db ${resolve(dbA)}`);
    expect(mismatchJson.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect(existsSync(dbB)).toBe(false);

    // Default ./lore.db from another working directory (text mode)
    const prevCwd = process.cwd();
    process.chdir(dirB);
    try {
      const mismatchCwd = await captureCli(["connect", "agent:y", "--url", server.url], {
        env: {},
      });
      expect(mismatchCwd.code).toBe(1);
      expect(mismatchCwd.stdout).toBe("");
      expect(mismatchCwd.stderr).toContain(resolve(dbA));
      expect(mismatchCwd.stderr).toContain(resolve(dbB));
      expect(mismatchCwd.stderr).toContain("--db");
      expect(mismatchCwd.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
      expect(existsSync(dbB)).toBe(false);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("succeeds with matching --db (including via symlink), prints no warning, and issues a working token", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-same-"));
    const dirLink = await mkdtemp(join(tmpdir(), "loredesk-c8-link-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirLink, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Exact matching --db
    const ok = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbA, "--json"],
      { env: {} },
    );
    expect(ok.code).toBe(0);
    expect(ok.stderr).toBe("");
    const parsed = JSON.parse(ok.stdout) as ConnectOutput;
    expect(parsed.tokenIssued).toBe(true);
    expect(parsed.token).toMatch(/^ld_/);

    const res = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${parsed.token ?? ""}` },
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { actor: string }).toMatchObject({ actor: "agent:y" });

    // Symlink pointing to the same database file must not trigger a false mismatch
    const linkedDb = join(dirLink, "linked.db");
    await symlink(dbA, linkedDb);
    const viaSymlink = await captureCli(
      ["connect", "agent:sym", "--url", server.url, "--db", linkedDb, "--json"],
      { env: {} },
    );
    expect(viaSymlink.code).toBe(0);
    expect(viaSymlink.stderr).toBe("");
    const symParsed = JSON.parse(viaSymlink.stdout) as ConnectOutput;
    expect(symParsed.tokenIssued).toBe(true);
    const symRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${symParsed.token ?? ""}` },
    });
    expect(symRes.status).toBe(200);
  });

  it("refuses mismatch when local or server database is :memory:", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-mem-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    const dbA = join(dirA, "lore.db");
    const dbB = join(dirA, "other.db");

    const fileServer = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => fileServer.close());

    const localMem = await captureCli(
      ["connect", "agent:y", "--url", fileServer.url, "--db", ":memory:", "--json"],
      { env: {} },
    );
    expect(localMem.code).toBe(1);
    expect(localMem.stdout).toBe("");
    expect(localMem.stderr).toContain(":memory:");
    expect(localMem.stderr).toContain(resolve(dbA));
    expect(localMem.stderr).toContain("--db");

    const memServer = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => memServer.close());

    const serverMem = await captureCli(
      ["connect", "agent:y", "--url", memServer.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(serverMem.code).toBe(1);
    expect(serverMem.stdout).toBe("");
    expect(serverMem.stderr).toContain(":memory:");
    expect(serverMem.stderr).toContain(resolve(dbB));
    expect(existsSync(dbB)).toBe(false);
  });

  it("keeps exit 0 and empty stderr when --url is unreachable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-c8-unreachable-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const res = await captureCli(
      ["connect", "agent:y", "--url", "https://desk.example.com", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout) as ConnectOutput;
    expect(parsed.tokenIssued).toBe(true);
    expect(parsed.token).toMatch(/^ld_/);
  });

  it("refuses mismatch against a local-mode server via /api/v1/health db", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-local-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-local-b-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbB = join(dirB, "lore.db");

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const res = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(resolve(dbA));
    expect(res.stderr).toContain(resolve(dbB));
    expect(res.stderr).toContain(`--db ${resolve(dbA)}`);
    expect(res.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect(existsSync(dbB)).toBe(false);
  });

  it("refuses public-read server mismatch via post-issue verification (401) without printing token or granting --role", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-pub-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-pub-b-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbB = join(dirB, "lore.db");

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Mismatch with --role sleeper: rejected with 401, no token on stdout/stderr, role NOT granted
    const mismatch = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--role", "sleeper", "--json"],
      { env: {} },
    );
    expect(mismatch.code).toBe(1);
    expect(mismatch.stdout).toBe("");
    expect(mismatch.stderr).toContain(resolve(dbB));
    expect(mismatch.stderr).toContain(server.url);
    expect(mismatch.stderr).toContain("401");
    expect(mismatch.stderr).toContain("--db");
    expect(mismatch.stderr).toMatch(/may have been written/i);
    expect(mismatch.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // Role must NOT have been granted when verification failed
    const deskB = await openDesk({ path: dbB });
    try {
      expect(await deskB.actors.hasRole("agent:y", "sleeper")).toBe(false);
    } finally {
      await deskB.close();
    }

    // Re-running without --rotate when actor already has a token and db is unknown keeps existing behaviour
    const existingNoRotate = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(existingNoRotate.code).toBe(0);
    const existingParsed = JSON.parse(existingNoRotate.stdout) as ConnectOutput;
    expect(existingParsed.tokenIssued).toBe(false);
    expect(existingParsed.token).toBeNull();

    // Matching DB with public-read server succeeds, grants --role, and token works (200)
    const matching = await captureCli(
      ["connect", "agent:pub-ok", "--url", server.url, "--db", dbA, "--role", "sleeper", "--json"],
      { env: {} },
    );
    expect(matching.code).toBe(0);
    const matchingParsed = JSON.parse(matching.stdout) as ConnectOutput & { role?: string };
    expect(matchingParsed.tokenIssued).toBe(true);
    expect(matchingParsed.token).toMatch(/^ld_/);
    expect(matchingParsed.role).toBe("sleeper");

    const orientRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${matchingParsed.token ?? ""}` },
    });
    expect(orientRes.status).toBe(200);

    const deskA = await openDesk({ path: dbA });
    try {
      expect(await deskA.actors.hasRole("agent:pub-ok", "sleeper")).toBe(true);
    } finally {
      await deskA.close();
    }
  });

  it("does not rotate an existing token in dir B on mismatch, while --rotate on matching db still works", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-rot-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-rot-b-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbB = join(dirB, "lore.db");

    // Pre-create an actor token in dir B
    let originalTokenInB = "";
    const deskBSetup = await openDesk({ path: dbB });
    try {
      const issued = await deskBSetup.actors.issueToken("agent:y");
      originalTokenInB = issued.token ?? "";
    } finally {
      await deskBSetup.close();
    }
    expect(originalTokenInB).toMatch(/^ld_/);

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // --rotate on mismatch must refuse before opening dbB and leave originalTokenInB intact
    const rotateMismatch = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--rotate", "--db", dbB, "--json"],
      { env: {} },
    );
    expect(rotateMismatch.code).toBe(1);
    expect(rotateMismatch.stdout).toBe("");
    expect(rotateMismatch.stderr).toContain(resolve(dbA));
    expect(rotateMismatch.stderr).toContain(resolve(dbB));
    expect(rotateMismatch.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    const deskBCheck = await openDesk({ path: dbB });
    try {
      expect(await deskBCheck.actors.resolveToken(originalTokenInB)).toBe("agent:y");
    } finally {
      await deskBCheck.close();
    }

    // Matching DB: issue then --rotate works end-to-end
    const first = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbA, "--json"],
      { env: {} },
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const firstToken = (JSON.parse(first.stdout) as ConnectOutput).token ?? "";
    expect(firstToken).toMatch(/^ld_/);

    const rotated = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--rotate", "--db", dbA, "--json"],
      { env: {} },
    );
    expect(rotated.code).toBe(0);
    expect(rotated.stderr).toBe("");
    const rotatedParsed = JSON.parse(rotated.stdout) as ConnectOutput;
    expect(rotatedParsed.tokenIssued).toBe(true);
    expect(rotatedParsed.token).toMatch(/^ld_/);
    expect(rotatedParsed.token).not.toBe(firstToken);

    const oldRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${firstToken}` },
    });
    expect(oldRes.status).toBe(401);

    const newRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${rotatedParsed.token ?? ""}` },
    });
    expect(newRes.status).toBe(200);
  });
});
