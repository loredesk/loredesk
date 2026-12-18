import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createFakeClock,
  loadBundledMigrations,
  migrate,
  openDesk,
  openSqliteStorage,
} from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { type ConnectOutput, runCli } from "./index.js";

async function ensureDb(path: string): Promise<void> {
  if (existsSync(path)) return;
  const desk = await openDesk({ path });
  await desk.close();
}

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

  async function startStubHttpServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ): Promise<string> {
    const httpServer = createServer((req, res) => {
      void Promise.resolve(handler(req, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end(err instanceof Error ? err.message : String(err));
        }
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer.once("error", rejectListen);
      httpServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          httpServer.close(() => resolveClose());
        }),
    );
    const addr = httpServer.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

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

    // Explicit --db pointing to missing dbB (--json): refused without creating file or leaking server path
    const mismatchJson = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(mismatchJson.code).toBe(1);
    expect(mismatchJson.stdout).toBe("");
    expect(mismatchJson.stderr).not.toContain(resolve(dbA));
    expect(mismatchJson.stderr).toContain(resolve(dbB));
    expect(mismatchJson.stderr).toContain("--db");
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
      expect(mismatchCwd.stderr).not.toContain(resolve(dbA));
      expect(mismatchCwd.stderr).toContain(resolve(dbB));
      expect(mismatchCwd.stderr).toContain("--db");
      expect(mismatchCwd.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
      expect(existsSync(dbB)).toBe(false);
    } finally {
      process.chdir(prevCwd);
    }

    // Existing distinct DB at dbB (simulates same-path-different-host: two different desks with distinct desk_ids):
    // refused before writing, leaving dbB mtime and directory files completely unchanged
    const distinctDesk = await openDesk({ path: dbB });
    await distinctDesk.close();
    const filesBBefore = (await readdir(dirB)).sort();
    const mtimeBBefore = (await stat(dbB)).mtimeMs;

    const mismatchExisting = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(mismatchExisting.code).toBe(1);
    expect(mismatchExisting.stdout).toBe("");
    expect(mismatchExisting.stderr).not.toContain(resolve(dbA));
    expect(mismatchExisting.stderr).toContain(resolve(dbB));
    expect(mismatchExisting.stderr).toContain("desk_id");
    expect(mismatchExisting.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect((await readdir(dirB)).sort()).toEqual(filesBBefore);
    expect((await stat(dbB)).mtimeMs).toBe(mtimeBBefore);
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
    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbA);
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

    // Symlinked parent directory pointing to the same database file must not trigger a mismatch
    const linkedParent = join(dirLink, "dir-link");
    await symlink(dirA, linkedParent);
    const viaParentLink = await captureCli(
      [
        "connect",
        "agent:parent-sym",
        "--url",
        server.url,
        "--db",
        join(linkedParent, "lore.db"),
        "--json",
      ],
      { env: {} },
    );
    expect(viaParentLink.code).toBe(0);
    expect(viaParentLink.stderr).toBe("");
    const parentParsed = JSON.parse(viaParentLink.stdout) as ConnectOutput;
    expect(parentParsed.tokenIssued).toBe(true);
    const parentRes = await fetch(`${server.url}/api/v1/orient`, {
      headers: { authorization: `Bearer ${parentParsed.token ?? ""}` },
    });
    expect(parentRes.status).toBe(200);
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
    expect(localMem.stderr).not.toContain(resolve(dbA));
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
    expect(serverMem.stderr).toContain(resolve(dbB));
    expect(existsSync(dbB)).toBe(false);
  });

  it("refuses connect --url when the local DB is missing even if --url is unreachable, without creating it (#100)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-c100-missing-unreachable-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const res = await captureCli(
      ["connect", "agent:y", "--url", "https://desk.example.com", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("does not exist");
    expect(res.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect(await readdir(dir)).toEqual([]);
  });

  it("prints unverified note on stderr with exit 0 and valid JSON stdout when --url is unreachable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-c8-unreachable-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbPath);
    const res = await captureCli(
      ["connect", "agent:y", "--url", "https://desk.example.com", "--db", dbPath, "--json"],
      { env: {} },
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("note: could not verify");
    expect(res.stderr).toContain("https://desk.example.com");
    expect(res.stderr).toContain(resolve(dbPath));
    expect(res.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    const parsed = JSON.parse(res.stdout) as ConnectOutput;
    expect(parsed.tokenIssued).toBe(true);
    expect(parsed.token).toMatch(/^ld_/);
  });

  it("refuses mismatch against a local-mode server via /api/v1/health desk_id", async () => {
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
    expect(res.stderr).not.toContain(resolve(dbA));
    expect(res.stderr).toContain(resolve(dbB));
    expect(res.stderr).toContain("--db");
    expect(res.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect(existsSync(dbB)).toBe(false);

    // Existing distinct DB at dbB is also refused before writing and stays unmodified
    const deskB = await openDesk({ path: dbB });
    await deskB.close();
    const filesBBefore = (await readdir(dirB)).sort();
    const mtimeBBefore = (await stat(dbB)).mtimeMs;

    const resExisting = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(resExisting.code).toBe(1);
    expect(resExisting.stdout).toBe("");
    expect(resExisting.stderr).not.toContain(resolve(dbA));
    expect(resExisting.stderr).toContain(resolve(dbB));
    expect((await readdir(dirB)).sort()).toEqual(filesBBefore);
    expect((await stat(dbB)).mtimeMs).toBe(mtimeBBefore);
  });

  it("refuses public-read mismatches before writing anything (missing DB, distinct DB, existing actor with token, and --rotate)", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-pub-a-"));
    const dirBNew = await mkdtemp(join(tmpdir(), "loredesk-c8-pub-bnew-"));
    const dirBExisting = await mkdtemp(join(tmpdir(), "loredesk-c8-pub-bexist-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirBNew, { recursive: true, force: true }));
    cleanups.push(() => rm(dirBExisting, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbBNew = join(dirBNew, "lore.db");
    const dbBExisting = join(dirBExisting, "lore.db");

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. DB did NOT exist before: refused before creating any file
    const mismatchNewDb = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbBNew, "--role", "sleeper", "--json"],
      { env: {} },
    );
    expect(mismatchNewDb.code).toBe(1);
    expect(mismatchNewDb.stdout).toBe("");
    expect(mismatchNewDb.stderr).toContain(resolve(dbBNew));
    expect(mismatchNewDb.stderr).not.toContain(resolve(dbA));
    expect(mismatchNewDb.stderr).toContain(server.url);
    expect(mismatchNewDb.stderr).toContain("--db");
    expect(mismatchNewDb.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect(existsSync(dbBNew)).toBe(false);

    // 2. DB DID exist before with distinct desk_id: prepare actors without and with a token
    let originalToken = "";
    const setupDesk = await openDesk({ path: dbBExisting });
    try {
      await setupDesk.actors.ensureActor("agent:no-tok", { name: "Original NoTok" });
      const issuedExisting = await setupDesk.actors.issueToken("agent:has-tok", {
        name: "Original HasTok",
      });
      originalToken = issuedExisting.token ?? "";
    } finally {
      await setupDesk.close();
    }
    expect(originalToken).toMatch(/^ld_/);

    const filesBefore = (await readdir(dirBExisting)).sort();
    const mtimeBefore = (await stat(dbBExisting)).mtimeMs;

    // 2a. New actor -> refused before writing
    const mismatchCreatedActor = await captureCli(
      [
        "connect",
        "agent:fresh-in-existing",
        "--url",
        server.url,
        "--db",
        dbBExisting,
        "--role",
        "sleeper",
        "--json",
      ],
      { env: {} },
    );
    expect(mismatchCreatedActor.code).toBe(1);
    expect(mismatchCreatedActor.stdout).toBe("");
    expect(mismatchCreatedActor.stderr).not.toContain(resolve(dbA));
    expect(mismatchCreatedActor.stderr).toContain(resolve(dbBExisting));
    expect(mismatchCreatedActor.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // 2b. Actor existed without a token -> refused before writing
    const mismatchNoTok = await captureCli(
      ["connect", "agent:no-tok", "--url", server.url, "--db", dbBExisting, "--json"],
      { env: {} },
    );
    expect(mismatchNoTok.code).toBe(1);
    expect(mismatchNoTok.stdout).toBe("");
    expect(mismatchNoTok.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // 2c. Actor existed with a token and --rotate passed -> refused before rotating
    const mismatchRotate = await captureCli(
      ["connect", "agent:has-tok", "--url", server.url, "--rotate", "--db", dbBExisting, "--json"],
      { env: {} },
    );
    expect(mismatchRotate.code).toBe(1);
    expect(mismatchRotate.stdout).toBe("");
    expect(mismatchRotate.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // 2d. Existing actor with token WITHOUT --rotate -> ALSO caught and refused via desk_id!
    const existingNoRotate = await captureCli(
      ["connect", "agent:has-tok", "--url", server.url, "--db", dbBExisting, "--json"],
      { env: {} },
    );
    expect(existingNoRotate.code).toBe(1);
    expect(existingNoRotate.stdout).toBe("");
    expect(existingNoRotate.stderr).toContain(resolve(dbBExisting));
    expect(existingNoRotate.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // Read-only pre-checks must not have modified dbBExisting or created any files
    expect((await readdir(dirBExisting)).sort()).toEqual(filesBefore);
    expect((await stat(dbBExisting)).mtimeMs).toBe(mtimeBefore);

    const deskBCheck = await openDesk({ path: dbBExisting });
    try {
      expect(await deskBCheck.actors.getActor("agent:fresh-in-existing")).toBeUndefined();
      expect(await deskBCheck.actors.hasRole("agent:fresh-in-existing", "sleeper")).toBe(false);

      const noTokActor = await deskBCheck.actors.getActor("agent:no-tok");
      expect(noTokActor).toBeDefined();
      expect(noTokActor?.has_token).toBe(false);
      expect(noTokActor?.name).toBe("Original NoTok");

      expect(await deskBCheck.actors.resolveToken(originalToken)).toBe("agent:has-tok");
      const hasTokActor = await deskBCheck.actors.getActor("agent:has-tok");
      expect(hasTokActor?.name).toBe("Original HasTok");
    } finally {
      await deskBCheck.close();
    }

    // 3. Matching DB with public-read server succeeds, grants --role, prints no unverified note, and token works (200)
    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbA);
    const matching = await captureCli(
      ["connect", "agent:pub-ok", "--url", server.url, "--db", dbA, "--role", "sleeper", "--json"],
      { env: {} },
    );
    expect(matching.code).toBe(0);
    expect(matching.stderr).not.toContain("note: could not verify");
    const matchingParsed = JSON.parse(matching.stdout) as ConnectOutput & { role?: string };
    expect(matchingParsed.tokenIssued).toBe(true);
    expect(matchingParsed.token).toMatch(/^ld_/);
    expect(matchingParsed.role).toBe("sleeper");

    // Matching DB with public-read server WITHOUT --role produces completely empty stderr (desk_id + 2xx confirm match)
    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbA);
    const matchingNoRole = await captureCli(
      ["connect", "agent:pub-ok-2", "--url", server.url, "--db", dbA, "--json"],
      { env: {} },
    );
    expect(matchingNoRole.code).toBe(0);
    expect(matchingNoRole.stderr).toBe("");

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

    // --rotate on mismatch must refuse before opening dbB writable and leave originalTokenInB intact
    const filesBBefore = (await readdir(dirB)).sort();
    const mtimeBBefore = (await stat(dbB)).mtimeMs;
    const rotateMismatch = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--rotate", "--db", dbB, "--json"],
      { env: {} },
    );
    expect(rotateMismatch.code).toBe(1);
    expect(rotateMismatch.stdout).toBe("");
    expect(rotateMismatch.stderr).not.toContain(resolve(dbA));
    expect(rotateMismatch.stderr).toContain(resolve(dbB));
    expect(rotateMismatch.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    expect((await readdir(dirB)).sort()).toEqual(filesBBefore);
    expect((await stat(dbB)).mtimeMs).toBe(mtimeBBefore);

    const deskBCheck = await openDesk({ path: dbB });
    try {
      expect(await deskBCheck.actors.resolveToken(originalTokenInB)).toBe("agent:y");
    } finally {
      await deskBCheck.close();
    }

    // Matching DB: issue then --rotate works end-to-end
    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbA);
    const first = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbA, "--json"],
      { env: {} },
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const firstToken = (JSON.parse(first.stdout) as ConnectOutput).token ?? "";
    expect(firstToken).toMatch(/^ld_/);

    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbA);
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

  it("treats cross-origin 301/302/307 redirects on /orient and 302 redirect on /health as inconclusive without false 401 or lost rotated tokens", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-redir-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-redir-b-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbB = join(dirB, "lore.db");

    const realServer = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => realServer.close());

    // 1. /api/v1/health returns direct 200 {ok:true, auth:"token"} WITHOUT db,
    //    while /api/v1/orient redirects (301, 302, 307) to another port (realServer on SAME db).
    for (const statusCode of [301, 302, 307] as const) {
      const redirectUrl = await startStubHttpServer((req, res) => {
        if (req.url === "/api/v1/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, auth: "token" }));
          return;
        }
        if (req.url === "/api/v1/orient") {
          res.writeHead(statusCode, { location: `${realServer.url}/api/v1/orient` });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const actorId = `agent:redir-${statusCode}`;
      // #100: connect --url never creates a missing local DB, so pre-create it
      await ensureDb(dbA);
      const issued = await captureCli(
        ["connect", actorId, "--url", redirectUrl, "--db", dbA, "--json"],
        { env: {} },
      );
      expect(issued.code).toBe(0);
      expect(issued.stderr).toContain("note: could not verify");
      expect(issued.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
      const parsed = JSON.parse(issued.stdout) as ConnectOutput;
      expect(parsed.tokenIssued).toBe(true);
      expect(parsed.token).toMatch(/^ld_/);

      // Token must actually work against the real server
      const checkRes = await fetch(`${realServer.url}/api/v1/orient`, {
        headers: { authorization: `Bearer ${parsed.token ?? ""}` },
      });
      expect(checkRes.status).toBe(200);

      // With --rotate, connect must exit 0 and print the newly rotated token (not lose it!)
      // #100: connect --url never creates a missing local DB, so pre-create it
      await ensureDb(dbA);
      const rotated = await captureCli(
        ["connect", actorId, "--url", redirectUrl, "--rotate", "--db", dbA, "--json"],
        { env: {} },
      );
      expect(rotated.code).toBe(0);
      expect(rotated.stderr).toContain("note: could not verify");
      expect(rotated.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
      const rotatedParsed = JSON.parse(rotated.stdout) as ConnectOutput;
      expect(rotatedParsed.tokenIssued).toBe(true);
      expect(rotatedParsed.token).toMatch(/^ld_/);
      expect(rotatedParsed.token).not.toBe(parsed.token);

      const newCheckRes = await fetch(`${realServer.url}/api/v1/orient`, {
        headers: { authorization: `Bearer ${rotatedParsed.token ?? ""}` },
      });
      expect(newCheckRes.status).toBe(200);
    }

    // 2. /api/v1/health 302-redirects to realServer (which uses dbA, different from dbB):
    //    must treat health as inconclusive (not refuse), exit 0 with unverified note.
    const healthRedirectUrl = await startStubHttpServer((req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(302, { location: `${realServer.url}/api/v1/health` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbB);
    const healthRedir = await captureCli(
      ["connect", "agent:health-redir", "--url", healthRedirectUrl, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(healthRedir.code).toBe(0);
    expect(healthRedir.stderr).toContain("note: could not verify");
    expect(healthRedir.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
    const healthRedirParsed = JSON.parse(healthRedir.stdout) as ConnectOutput;
    expect(healthRedirParsed.tokenIssued).toBe(true);
    expect(healthRedirParsed.token).toMatch(/^ld_/);
  });

  it("preserves DB and concurrent writes when another writer runs during 401 verification", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-conc-writer-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          await concurrentDesk.actors.addActor("agent:concurrent-other", {
            name: "Other Writer",
            withToken: false,
          });
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it

    await ensureDb(dbB);

    const result = await captureCli(
      ["connect", "agent:y", "--url", stubUrl, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("401");
    expect(result.stderr).toContain(resolve(dbB));
    // #100: the local DB existed before this run (connect --url never creates it)
    expect(result.stderr).not.toMatch(/created the local database/i);
    expect(result.stderr).not.toMatch(/was removed/i);
    expect(result.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // DB file B must still exist and preserve the concurrent writer's actor; agent:y was rolled back
    expect(existsSync(dbB)).toBe(true);
    const deskCheck = await openDesk({ path: dbB });
    try {
      const other = await deskCheck.actors.getActor("agent:concurrent-other");
      expect(other).toBeDefined();
      expect(other?.name).toBe("Other Writer");
      expect(await deskCheck.actors.getActor("agent:y")).toBeUndefined();
    } finally {
      await deskCheck.close();
    }
  });

  it("leaves concurrently rotated token intact on 401 rollback (new and pre-existing actors)", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-conc-rotate-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    // Pre-create an existing actor with an original token for the --rotate case
    const setupDesk = await openDesk({ path: dbB });
    try {
      await setupDesk.actors.issueToken("agent:existing-y", { name: "Existing Y" });
    } finally {
      await setupDesk.close();
    }

    const rotatedTokens = new Map<string, string>();
    let targetActor = "agent:y";

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          const rotated = await concurrentDesk.actors.rotateToken(targetActor);
          rotatedTokens.set(targetActor, rotated.token ?? "");
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // Case 1: new actor created by this run, concurrently rotated during /orient
    targetActor = "agent:y";
    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbB);
    const resNew = await captureCli(
      ["connect", "agent:y", "--url", stubUrl, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(resNew.code).toBe(1);
    expect(resNew.stdout).toBe("");
    expect(resNew.stderr).toContain("401");
    expect(resNew.stderr).toMatch(/rollback.*skipped.*changed concurrently.*left as is/i);
    expect(resNew.stderr).not.toContain("was rolled back");
    expect(resNew.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // Case 2: pre-existing actor with --rotate, concurrently rotated during /orient
    targetActor = "agent:existing-y";
    const resExisting = await captureCli(
      ["connect", "agent:existing-y", "--url", stubUrl, "--rotate", "--db", dbB, "--json"],
      { env: {} },
    );
    expect(resExisting.code).toBe(1);
    expect(resExisting.stdout).toBe("");
    expect(resExisting.stderr).toContain("401");
    expect(resExisting.stderr).toMatch(/rollback.*skipped.*changed concurrently.*left as is/i);
    expect(resExisting.stderr).not.toContain("was rolled back");
    expect(resExisting.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // Case 3: DB file created by this run, concurrently rotated during /orient — keeps created-DB note too
    const dirFresh = await mkdtemp(join(tmpdir(), "loredesk-c8-conc-rotate-fresh-"));
    cleanups.push(() => rm(dirFresh, { recursive: true, force: true }));
    const dbFresh = join(dirFresh, "lore.db");
    let freshRotatedToken = "";
    const freshStubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbFresh });
        try {
          const rotated = await concurrentDesk.actors.rotateToken("agent:fresh-y");
          freshRotatedToken = rotated.token ?? "";
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it

    await ensureDb(dbFresh);

    const resFresh = await captureCli(
      ["connect", "agent:fresh-y", "--url", freshStubUrl, "--db", dbFresh, "--json"],
      { env: {} },
    );
    expect(resFresh.code).toBe(1);
    expect(resFresh.stdout).toBe("");
    expect(resFresh.stderr).toContain("401");
    expect(resFresh.stderr).toMatch(/rollback.*skipped.*changed concurrently.*left as is/i);
    expect(resFresh.stderr).not.toContain("was rolled back");
    expect(resFresh.stderr).not.toContain(
      `this run created the local database at ${resolve(dbFresh)}`,
    );
    expect(resFresh.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    const freshDeskCheck = await openDesk({ path: dbFresh });
    try {
      expect(freshRotatedToken).toMatch(/^ld_/);
      expect(await freshDeskCheck.actors.resolveToken(freshRotatedToken)).toBe("agent:fresh-y");
    } finally {
      await freshDeskCheck.close();
    }

    const deskCheck = await openDesk({ path: dbB });
    try {
      const tokenNew = rotatedTokens.get("agent:y") ?? "";
      expect(tokenNew).toMatch(/^ld_/);
      expect(await deskCheck.actors.resolveToken(tokenNew)).toBe("agent:y");

      const tokenExisting = rotatedTokens.get("agent:existing-y") ?? "";
      expect(tokenExisting).toMatch(/^ld_/);
      expect(await deskCheck.actors.resolveToken(tokenExisting)).toBe("agent:existing-y");
    } finally {
      await deskCheck.close();
    }
  });

  it("preserves concurrently granted role on the same actor during 401 rollback", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-conc-role-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          await concurrentDesk.actors.grantRole("agent:role-race", "sleeper");
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it

    await ensureDb(dbB);

    const result = await captureCli(
      ["connect", "agent:role-race", "--url", stubUrl, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("401");
    expect(result.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    const deskCheck = await openDesk({ path: dbB });
    try {
      const actor = await deskCheck.actors.getActor("agent:role-race");
      expect(actor).toBeDefined();
      expect(actor?.has_token).toBe(false);
      expect(await deskCheck.actors.hasRole("agent:role-race", "sleeper")).toBe(true);
    } finally {
      await deskCheck.close();
    }
  });

  it("clears token_hash instead of failing with FK error when a row references the new actor during 401 verification", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-fk-ref-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          await concurrentDesk.storage.run(
            "INSERT INTO scratch (actor, scope, task_id, key, value, updated_at) VALUES (?, 'agent', '', 'note', 'hello', '2026-01-01T00:00:00.000Z')",
            ["agent:scratch-race"],
          );
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it

    await ensureDb(dbB);

    const result = await captureCli(
      ["connect", "agent:scratch-race", "--url", stubUrl, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("401");
    expect(result.stderr).not.toMatch(/FOREIGN KEY/i);
    expect(result.stderr).not.toMatch(/could not roll back/i);
    expect(result.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    const deskCheck = await openDesk({ path: dbB });
    try {
      const actor = await deskCheck.actors.getActor("agent:scratch-race");
      expect(actor).toBeDefined();
      expect(actor?.has_token).toBe(false);
      const scratchRow = await deskCheck.storage.get<{ value: string }>(
        "SELECT value FROM scratch WHERE actor = ? AND key = 'note'",
        ["agent:scratch-race"],
      );
      expect(scratchRow?.value).toBe("hello");
    } finally {
      await deskCheck.close();
    }
  });

  it("reports rollback errors separately on stderr without masking the 401 mismatch error", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-rb-err-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          await concurrentDesk.storage.exec(
            "CREATE TRIGGER fail_actor_delete BEFORE DELETE ON actors BEGIN SELECT RAISE(ABORT, 'simulated rollback failure'); END;",
          );
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it

    await ensureDb(dbB);

    const result = await captureCli(
      ["connect", "agent:rb-err", "--url", stubUrl, "--db", dbB, "--json"],
      { env: {} },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `note: could not roll back the token written to ${resolve(dbB)}`,
    );
    expect(result.stderr).toContain("simulated rollback failure");
    expect(result.stderr).toContain("401");
    expect(result.stderr).toContain(`the local rollback in ${resolve(dbB)} failed`);
    expect(result.stderr).not.toContain(`this run created the local database at ${resolve(dbB)}`);
    expect(result.stderr).toContain(stubUrl);
    expect(result.stderr).not.toContain("previous token no longer works");
    expect(result.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
  });

  it("warns on --rotate rollback failure that the previous token was replaced and no working token remains", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-rb-rot-err-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    const setupDesk = await openDesk({ path: dbB });
    let oldToken = "";
    try {
      const issued = await setupDesk.actors.issueToken("agent:rb-rot-err");
      oldToken = issued.token ?? "";
    } finally {
      await setupDesk.close();
    }
    expect(oldToken).toMatch(/^ld_/);

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          await concurrentDesk.storage.exec(
            "CREATE TRIGGER fail_actor_update BEFORE UPDATE ON actors BEGIN SELECT RAISE(ABORT, 'simulated rotate rollback failure'); END;",
          );
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const result = await captureCli(
      ["connect", "agent:rb-rot-err", "--url", stubUrl, "--db", dbB, "--rotate", "--json"],
      { env: {} },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `note: could not roll back the token written to ${resolve(dbB)}`,
    );
    expect(result.stderr).toContain("simulated rotate rollback failure");
    expect(result.stderr).toContain("401");
    expect(result.stderr).toContain(`the local rollback in ${resolve(dbB)} failed`);
    expect(result.stderr).toContain(
      "The previous token no longer works because it was already replaced by the rotation, and the new token was rejected, so this actor currently has no working token until you re-run connect on the desk host.",
    );
    expect(result.stderr).toContain("--rotate");
    expect(result.stderr).toContain(stubUrl);
    expect(result.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    // Verify old token truly no longer resolves in dbB because the rollback failed
    const deskCheck = await openDesk({ path: dbB });
    try {
      expect(await deskCheck.actors.resolveToken(oldToken)).toBeUndefined();
    } finally {
      await deskCheck.close();
    }
  });

  it("omits the previous-token warning on --rotate rollback failure when the existing actor had no prior token", async () => {
    const dirB = await mkdtemp(join(tmpdir(), "loredesk-c8-rb-rot-noprev-"));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));
    const dbB = join(dirB, "lore.db");

    const setupDesk = await openDesk({ path: dbB });
    try {
      await setupDesk.actors.ensureActor("agent:rb-rot-noprev", { name: "No Prior Token" });
    } finally {
      await setupDesk.close();
    }

    const stubUrl = await startStubHttpServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "public-read" }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        const concurrentDesk = await openDesk({ path: dbB });
        try {
          await concurrentDesk.storage.exec(
            "CREATE TRIGGER fail_actor_update BEFORE UPDATE ON actors BEGIN SELECT RAISE(ABORT, 'simulated no-prev rollback failure'); END;",
          );
        } finally {
          await concurrentDesk.close();
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const result = await captureCli(
      ["connect", "agent:rb-rot-noprev", "--url", stubUrl, "--db", dbB, "--rotate", "--json"],
      { env: {} },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `note: could not roll back the token written to ${resolve(dbB)}`,
    );
    expect(result.stderr).toContain("simulated no-prev rollback failure");
    expect(result.stderr).toContain("401");
    expect(result.stderr).toContain(`the local rollback in ${resolve(dbB)} failed`);
    expect(result.stderr).not.toContain("previous token no longer works");
    expect(result.stderr).toContain("--rotate");
    expect(result.stderr).toContain(stubUrl);
    expect(result.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);
  });

  it("prints no unverified note when health confirms matching desk_id even if /orient returns 302 redirect", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c8-confirmed-302-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    const dbA = join(dirA, "lore.db");

    const setupDesk = await openDesk({ path: dbA });
    const deskIdA = await setupDesk.getDeskId();
    await setupDesk.close();

    const stubUrl = await startStubHttpServer((req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: "token", desk_id: deskIdA }));
        return;
      }
      if (req.url === "/api/v1/orient") {
        res.writeHead(302, { location: "https://other.example.com/api/v1/orient" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // #100: connect --url never creates a missing local DB, so pre-create it
    await ensureDb(dbA);
    const result = await captureCli(
      ["connect", "agent:confirmed-redir", "--url", stubUrl, "--db", dbA, "--json"],
      { env: {} },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as ConnectOutput;
    expect(parsed.tokenIssued).toBe(true);
    expect(parsed.token).toMatch(/^ld_/);
  });

  it("refuses pre-016 or unreadable local DB without modifying it when server reports desk_id", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c100-srv-"));
    const dirPre = await mkdtemp(join(tmpdir(), "loredesk-c100-pre016-"));
    const dirBad = await mkdtemp(join(tmpdir(), "loredesk-c100-bad-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirPre, { recursive: true, force: true }));
    cleanups.push(() => rm(dirBad, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbPre = join(dirPre, "lore.db");
    const dbBad = join(dirBad, "lore.db");

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Pre-016 DB (no desk_id row)
    const preStorage = openSqliteStorage({ path: dbPre });
    try {
      const all = await loadBundledMigrations();
      await migrate(
        preStorage,
        all.filter((m) => m.id < "016"),
        createFakeClock().now,
      );
    } finally {
      await preStorage.close();
    }
    const preFilesBefore = (await readdir(dirPre)).sort();
    const preMtimeBefore = (await stat(dbPre)).mtimeMs;

    const preRes = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbPre, "--json"],
      { env: {} },
    );
    expect(preRes.code).toBe(1);
    expect(preRes.stdout).toBe("");
    expect(preRes.stderr).toContain(resolve(dbPre));
    expect(preRes.stderr).not.toContain(resolve(dbA));
    expect((await readdir(dirPre)).sort()).toEqual(preFilesBefore);
    expect((await stat(dbPre)).mtimeMs).toBe(preMtimeBefore);

    // Non-SQLite file
    await writeFile(dbBad, "not a sqlite file", "utf8");
    const badMtimeBefore = (await stat(dbBad)).mtimeMs;
    const badRes = await captureCli(
      ["connect", "agent:y", "--url", server.url, "--db", dbBad, "--json"],
      { env: {} },
    );
    expect(badRes.code).toBe(1);
    expect(badRes.stdout).toBe("");
    expect(badRes.stderr).toContain(resolve(dbBad));
    expect((await stat(dbBad)).mtimeMs).toBe(badMtimeBefore);
  });

  it("still catches a copied DB (same desk_id, separate file) via post-issue 401 verification and rolls back", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "loredesk-c100-copy-a-"));
    const dirCopy = await mkdtemp(join(tmpdir(), "loredesk-c100-copy-b-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirCopy, { recursive: true, force: true }));

    const dbA = join(dirA, "lore.db");
    const dbCopy = join(dirCopy, "lore.db");

    const setup = await openDesk({ path: dbA });
    const deskIdA = await setup.getDeskId();
    await setup.close();
    await copyFile(dbA, dbCopy);

    const server = await startNodeServer({
      dbPath: dbA,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());
    expect(await server.desk.getDeskId()).toBe(deskIdA);

    const res = await captureCli(
      ["connect", "agent:copied", "--url", server.url, "--db", dbCopy, "--json"],
      { env: {} },
    );
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("401");
    expect(res.stderr).toContain("was rolled back");
    expect(res.stderr).not.toMatch(/ld_[A-Za-z0-9_-]+/);

    const checkCopy = await openDesk({ path: dbCopy });
    try {
      expect(await checkCopy.actors.getActor("agent:copied")).toBeUndefined();
    } finally {
      await checkCopy.close();
    }
  });
});
