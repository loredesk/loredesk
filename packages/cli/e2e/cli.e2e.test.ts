import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createClient } from "@loredesk/client";
import { parseConceptFile, TOOL_NAMES } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectPackedMcpStdio,
  packLoredeskCli,
  parseToolOutput,
  REPO_ROOT,
  runNpx,
  runNpxResult,
  startPackedServer,
  type ToolCallResult,
} from "./helpers.js";

describe("loredesk packed CLI e2e", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("packs npm tarball, runs npx in a temp dir, imports fixture, drives MCP stdio + REST client, and exports OKF bundle", async () => {
    const packed = await packLoredeskCli("loredesk-e2e-");
    cleanups.push(() => packed.cleanup());

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-e2e-work-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    await mkdir(workDir, { recursive: true });

    const { tarball, npxEnv } = packed;
    const dbPath = join(workDir, "lore.db");
    const fixtureDir = join(REPO_ROOT, "fixtures/okf/minimal");

    // 2. Verify CLI version via npx in isolated temp dir
    const versionOut = runNpx(tarball, ["--version"], { cwd: workDir, env: npxEnv });
    expect(versionOut.trim()).toBe("0.5.0");

    // 2b. Verify bundled templates ship in the npm tarball via `loredesk init --template dev`
    const initDbPath = join(workDir, "dev-template.db");
    const initOut = runNpx(tarball, ["init", "--template", "dev", "--db", initDbPath, "--json"], {
      cwd: workDir,
      env: npxEnv,
    });
    const initJson = JSON.parse(initOut) as {
      template: string;
      conceptsImported: number;
      actorsAdded: { id: string; name: string }[];
      warnings: unknown[];
    };
    expect(initJson.template).toBe("dev");
    expect(initJson.conceptsImported).toBeGreaterThanOrEqual(10);
    expect(initJson.warnings).toEqual([]);
    expect(initJson.actorsAdded.map((a) => a.id)).toContain("agent:coder");

    // 3. Start packed HTTP server (first run) and verify friendly banner prints claude mcp add
    const server = await startPackedServer(tarball, dbPath, { cwd: workDir, env: npxEnv });
    cleanups.push(() => server.stop());
    expect(server.banner).toContain("(created)");
    expect(server.banner).toContain(
      "claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant",
    );

    // Stop briefly to run offline CLI import against the fresh DB, then restart server
    await server.stop();

    const importOut = runNpx(tarball, ["import", fixtureDir, "--db", dbPath, "--as", "human:e2e"], {
      cwd: workDir,
      env: npxEnv,
    });
    expect(importOut).toContain("Imported 2 concept(s)");

    // Restart HTTP server against the populated DB
    const liveServer = await startPackedServer(tarball, dbPath, { cwd: workDir, env: npxEnv });
    cleanups.push(() => liveServer.stop());
    expect(liveServer.banner).toContain("(opened)");

    // 4. Exercise @loredesk/client over REST and verify the bundled static Web UI is served
    const uiRoot = await fetch(`${liveServer.url}/`);
    expect(uiRoot.status).toBe(200);
    expect(uiRoot.headers.get("content-type")).toContain("text/html");
    const uiHtml = await uiRoot.text();
    expect(uiHtml).toContain('<div id="app">');
    const scriptMatch = /src="(\/assets\/[^"]+\.js)"/.exec(uiHtml);
    expect(scriptMatch?.[1]).toBeDefined();
    const assetRes = await fetch(`${liveServer.url}${scriptMatch?.[1] ?? ""}`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toContain("application/javascript");
    const spaRes = await fetch(`${liveServer.url}/concepts/company/pricing`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("content-type")).toContain("text/html");

    const restClient = createClient({ baseUrl: liveServer.url, actor: "human:e2e" });
    const health = await restClient.health();
    expect(health).toMatchObject({ ok: true, auth: "local" });
    expect(health.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);
    expect("db" in health).toBe(false);
    const graphOut = await restClient.graph();
    expect(graphOut.nodes.map((n) => n.id)).toContain("company/pricing");
    const pricing = await restClient.readConcept("company/pricing");
    expect(pricing.id).toBe("company/pricing");

    const proj = await restClient.projectCreate({
      slug: "e2e-project",
      title: "E2E Project",
      goal: "Verify full interface stack",
      kinds: ["epic", "task"],
    });
    expect(proj.id).toBe("projects/e2e-project");

    const task = await restClient.taskCreate({
      title: "Review pricing for e2e",
      body: "Check [pricing](../company/pricing.md).",
      project: "projects/e2e-project",
      assignee: "agent:e2e",
    });

    // 5. Drive the packed MCP stdio server with a real MCP client (proxies to liveServer!)
    const { client: mcpClient, close: closeMcp } = await connectPackedMcpStdio(
      tarball,
      ["--as", "agent:e2e", "--db", dbPath],
      { cwd: workDir, env: npxEnv },
    );
    cleanups.push(closeMcp);

    const tools = await mcpClient.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);

    const orientOut = parseToolOutput(
      "orient",
      (await mcpClient.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(orientOut.actor).toBe("agent:e2e");
    expect(orientOut.my_open_tasks.map((t) => t.id)).toContain(task.id);

    const writeOut = parseToolOutput(
      "write",
      (await mcpClient.callTool({
        name: "write",
        arguments: {
          id: "e2e/note",
          type: "Note",
          title: "E2E Note",
          body: "Created over MCP stdio proxy. Links to [pricing](../company/pricing.md).",
          log: "e2e note",
        },
      })) as ToolCallResult,
    );
    expect(writeOut).toEqual({
      id: "e2e/note",
      version: 1,
      status: "published",
      broken_links: [],
    });

    // Claim and finish the task over MCP stdio
    const claimed = parseToolOutput(
      "task_claim",
      (await mcpClient.callTool({
        name: "task_claim",
        arguments: { id: task.id },
      })) as ToolCallResult,
    );
    expect(claimed.context.map((c) => c.id)).toEqual(["company/pricing"]);

    const finished = parseToolOutput(
      "task_update",
      (await mcpClient.callTool({
        name: "task_update",
        arguments: { id: task.id, state: "done", result: "Pricing reviewed." },
      })) as ToolCallResult,
    );
    expect(finished.state).toBe("done");

    await closeMcp();

    // Verify REST client immediately sees the MCP stdio writes (single-writer proxy)
    const noteViaRest = await restClient.readConcept("e2e/note");
    expect(noteViaRest.author).toBe("agent:e2e");
    expect(noteViaRest.body).toContain("Created over MCP stdio proxy");

    // Verify REST tar.gz export contains the new note
    const tgz = await restClient.exportTarGz();
    expect(gunzipSync(tgz).toString("utf8")).toContain("e2e/note.md");

    await liveServer.stop();

    // 6. Run CLI history, tag, actor add, tasks --mine, and export via npx
    const histOut = runNpx(tarball, ["history", "e2e/note", "--db", dbPath], {
      cwd: workDir,
      env: npxEnv,
    });
    expect(histOut).toContain("v1");
    expect(histOut).toContain("agent:e2e");

    const tagOut = runNpx(tarball, ["tag", "e2e-complete", "--db", dbPath, "--as", "human:e2e"], {
      cwd: workDir,
      env: npxEnv,
    });
    expect(tagOut).toContain("as e2e-complete");

    const actorOut = runNpx(
      tarball,
      ["actor", "add", "agent:ci", "--print-token", "--db", dbPath],
      { cwd: workDir, env: npxEnv },
    );
    expect(actorOut).toMatch(/Token: ld_/);

    const connectOut = runNpx(
      tarball,
      [
        "connect",
        "agent:e2e-remote",
        "--url",
        "https://desk.example.com/",
        "--db",
        dbPath,
        "--json",
      ],
      { cwd: workDir, env: npxEnv },
    );
    const connectJson = JSON.parse(connectOut) as {
      actor: string;
      mode: string;
      mcpUrl: string;
      token: string | null;
      tokenIssued: boolean;
    };
    expect(connectJson.actor).toBe("agent:e2e-remote");
    expect(connectJson.mode).toBe("remote");
    expect(connectJson.mcpUrl).toBe("https://desk.example.com/mcp");
    expect(connectJson.tokenIssued).toBe(true);
    expect(connectJson.token).toMatch(/^ld_/);

    const exportDir = join(workDir, "exported");
    const exportOut = runNpx(tarball, ["export", exportDir, "--db", dbPath], {
      cwd: workDir,
      env: npxEnv,
    });
    expect(exportOut).toContain("Exported");

    // 7. Verify exported OKF bundle
    const indexMd = await readFile(join(exportDir, "index.md"), "utf8");
    const logMd = await readFile(join(exportDir, "log.md"), "utf8");
    const exportedNote = await readFile(join(exportDir, "e2e/note.md"), "utf8");
    const exportedPricing = await readFile(join(exportDir, "company/pricing.md"), "utf8");

    expect(indexMd).toContain('okf_version: "0.1"');
    expect(indexMd).toContain("e2e/note.md");
    expect(indexMd).toContain("company/pricing.md");
    expect(logMd).toContain("# Change Log");

    const parsedNote = parseConceptFile(exportedNote);
    expect(parsedNote.document.type).toBe("Note");
    expect(parsedNote.document.title).toBe("E2E Note");
    expect(parsedNote.document.body).toContain("Created over MCP stdio proxy");

    const parsedPricing = parseConceptFile(exportedPricing);
    expect(parsedPricing.document.type).toBeDefined();
  });

  it("runs loredesk status --json and loredesk doctor --json in an isolated environment", async () => {
    const packed = await packLoredeskCli("loredesk-e2e-diag-");
    cleanups.push(() => packed.cleanup());

    const rootDir = await mkdtemp(join(tmpdir(), "loredesk-e2e-diag-work-"));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));

    const workDir = join(rootDir, "work");
    const isolatedHome = join(rootDir, "home");
    const isolatedBin = join(rootDir, "bin");
    await mkdir(workDir, { recursive: true });
    await mkdir(isolatedHome, { recursive: true });
    await mkdir(isolatedBin, { recursive: true });

    // Expose only node/npm/npx/sh on PATH so host AI client binaries are never detected.
    await symlink(process.execPath, join(isolatedBin, "node"));
    for (const cmd of ["npx", "npm", "sh"]) {
      for (const dir of (process.env.PATH ?? "").split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, cmd);
        if (existsSync(candidate)) {
          await symlink(candidate, join(isolatedBin, cmd));
          break;
        }
      }
    }

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...packed.npxEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      PATH: isolatedBin,
    };
    delete isolatedEnv.LOREDESK_URL;
    delete isolatedEnv.LOREDESK_TOKEN;
    delete isolatedEnv.LOREDESK_DB;

    const missingDb = join(workDir, "missing.db");

    // 1. Missing DB: status exits 0 and never creates the DB file; doctor exits 1 and never creates it.
    const missingStatusRes = runNpxResult(
      packed.tarball,
      ["status", "--db", missingDb, "--port", "0", "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(missingStatusRes.status, missingStatusRes.stderr).toBe(0);
    expect(existsSync(missingDb)).toBe(false);
    const missingStatus = JSON.parse(missingStatusRes.stdout) as {
      mode: string;
      db: { exists: boolean };
      server: { running: boolean };
      onboarding: string;
      clients: { detected: number };
      next_steps: { command: string }[];
    };
    expect(missingStatus.mode).toBe("local");
    expect(missingStatus.db.exists).toBe(false);
    expect(missingStatus.server.running).toBe(false);
    expect(missingStatus.onboarding).toBe("empty");
    expect(missingStatus.clients.detected).toBe(0);
    expect(missingStatus.next_steps.some((s) => s.command.includes("loredesk init"))).toBe(true);

    const missingDoctorRes = runNpxResult(
      packed.tarball,
      ["doctor", "--db", missingDb, "--port", "0", "--json"],
      { cwd: workDir, env: isolatedEnv },
    );
    expect(missingDoctorRes.status).toBe(1);
    expect(existsSync(missingDb)).toBe(false);
    const missingDoctor = JSON.parse(missingDoctorRes.stdout) as {
      ok: boolean;
      exit_code: number;
      checks: { id: string; status: string }[];
    };
    expect(missingDoctor.ok).toBe(false);
    expect(missingDoctor.exit_code).toBe(1);
    expect(missingDoctor.checks.find((c) => c.id === "database")?.status).toBe("fail");

    // 2. Live server + DB: status shows running & doctor passes (exit 0; clients warn does not fail).
    const liveDb = join(workDir, "live.db");
    const liveServer = await startPackedServer(packed.tarball, liveDb, {
      cwd: workDir,
      env: isolatedEnv,
    });
    cleanups.push(() => liveServer.stop());

    const liveStatusRes = runNpxResult(packed.tarball, ["status", "--db", liveDb, "--json"], {
      cwd: workDir,
      env: isolatedEnv,
    });
    expect(liveStatusRes.status, liveStatusRes.stderr).toBe(0);
    const liveStatus = JSON.parse(liveStatusRes.stdout) as {
      db: { exists: boolean; readable: boolean };
      server: { running: boolean; url: string; desk_id_match: boolean };
    };
    expect(liveStatus.db.exists).toBe(true);
    expect(liveStatus.db.readable).toBe(true);
    expect(liveStatus.server.running).toBe(true);
    expect(liveStatus.server.url).toBe(liveServer.url);
    expect(liveStatus.server.desk_id_match).toBe(true);

    const liveDoctorRes = runNpxResult(packed.tarball, ["doctor", "--db", liveDb, "--json"], {
      cwd: workDir,
      env: isolatedEnv,
    });
    expect(liveDoctorRes.status, liveDoctorRes.stderr).toBe(0);
    const liveDoctor = JSON.parse(liveDoctorRes.stdout) as {
      ok: boolean;
      exit_code: number;
      summary: { pass: number; warn: number; fail: number };
      checks: { id: string; status: string }[];
    };
    expect(liveDoctor.ok).toBe(true);
    expect(liveDoctor.exit_code).toBe(0);
    expect(liveDoctor.summary.fail).toBe(0);
    expect(liveDoctor.checks.find((c) => c.id === "node_version")?.status).toBe("pass");
    expect(liveDoctor.checks.find((c) => c.id === "database")?.status).toBe("pass");
    expect(liveDoctor.checks.find((c) => c.id === "server")?.status).toBe("pass");
    expect(liveDoctor.checks.find((c) => c.id === "mcp")?.status).toBe("pass");
    expect(liveDoctor.checks.find((c) => c.id === "port")?.status).toBe("pass");
    expect(liveDoctor.checks.find((c) => c.id === "clients")?.status).toBe("warn");
  });
});
