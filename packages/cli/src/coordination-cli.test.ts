import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentCoordinationOutputSchema,
  createDesk,
  openDatabase,
  openDesk,
  TaskHandoffOutputSchema,
} from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";

function captureIo(env: Record<string, string | undefined> = {}) {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
      env,
    },
    get stdout() {
      return out;
    },
    get stderr() {
      return err;
    },
  };
}

describe("CLI: agents status & task handoff", () => {
  const dirs: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createTempDb(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-coord-"));
    dirs.push(dir);
    return join(dir, "lore.db");
  }

  it("runs `loredesk agents status` and `loredesk task handoff` against a local SQLite DB", async () => {
    const dbPath = await createTempDb();
    const desk = await openDesk({ path: dbPath });
    await desk.actors.addActor("human:patryk", { name: "Patryk" });
    await desk.actors.addActor("agent:researcher", { name: "researcher" });
    await desk.actors.addActor("agent:kowal", { name: "kowal" });
    await desk.projects.projectCreate("human:patryk", {
      slug: "v06",
      title: "v0.6",
      goal: "Coordination",
    });
    const task = await desk.tasks.taskCreate("human:patryk", {
      title: "CLI handoff task",
      body: "Test body",
      project: "projects/v06",
    });
    const claimed = await desk.tasks.taskClaim("agent:researcher", { id: task.id });
    await desk.close();

    // 1. loredesk agents status --json
    const statusJson = captureIo();
    const code1 = await runCli(
      ["agents", "status", "--db", dbPath, "--stale-hours", "2", "--project", "v06", "--json"],
      statusJson.io,
    );
    expect(code1).toBe(0);
    const parsedStatus = AgentCoordinationOutputSchema.parse(JSON.parse(statusJson.stdout));
    expect(parsedStatus.summary.claimed_tasks).toBe(1);
    expect(
      parsedStatus.agents.find((a) => a.actor_id === "agent:researcher")?.claimed_tasks,
    ).toHaveLength(1);

    // 2. loredesk agents status (text)
    const statusText = captureIo();
    const code2 = await runCli(["agents", "status", "--db", dbPath], statusText.io);
    expect(code2).toBe(0);
    expect(statusText.stdout).toContain("agent:researcher");

    // 3. loredesk task handoff --to agent:kowal --expect-owner agent:researcher --expect-version <v> --json
    const handoffIo = captureIo();
    const shortId = task.id.replace(/^tasks\//, "");
    const code3 = await runCli(
      [
        "task",
        "handoff",
        shortId,
        "--to",
        "agent:kowal",
        "--note",
        "Handing off via CLI",
        "--expect-owner",
        "agent:researcher",
        "--expect-version",
        String(claimed.task.version),
        "--as",
        "human:patryk",
        "--db",
        dbPath,
        "--json",
      ],
      handoffIo.io,
    );
    expect(code3).toBe(0);
    const handed = TaskHandoffOutputSchema.parse(JSON.parse(handoffIo.stdout));
    expect(handed.lease_owner).toBe("agent:kowal");
    expect(handed.previous_lease_owner).toBe("agent:researcher");

    // 4. Stale --expect-owner returns non-zero exit with HANDOFF_CONFLICT
    const conflictIo = captureIo();
    const code4 = await runCli(
      [
        "task",
        "handoff",
        shortId,
        "--release",
        "--expect-owner",
        "agent:researcher",
        "--as",
        "human:patryk",
        "--db",
        dbPath,
      ],
      conflictIo.io,
    );
    expect(code4).toBe(1);
    expect(conflictIo.stderr).toContain("HANDOFF_CONFLICT");

    // 5. loredesk task handoff --release
    const releaseIo = captureIo();
    const code5 = await runCli(
      [
        "task",
        "handoff",
        task.id,
        "--release",
        "--note",
        "Back to queue",
        "--expect-owner",
        "agent:kowal",
        "--as",
        "human:patryk",
        "--db",
        dbPath,
        "--json",
      ],
      releaseIo.io,
    );
    expect(code5).toBe(0);
    const released = TaskHandoffOutputSchema.parse(JSON.parse(releaseIo.stdout));
    expect(released.state).toBe("open");
    expect(released.lease_owner).toBeNull();
  });

  it("supports remote --url and --token for `loredesk agents status` and `loredesk task handoff`", async () => {
    const storage = await openDatabase({});
    const desk = createDesk({ storage });
    const patryk = await desk.actors.addActor("human:patryk", {
      name: "Patryk",
      withToken: true,
    });
    await desk.actors.addActor("agent:researcher", { name: "researcher" });
    await desk.actors.addActor("agent:kowal", { name: "kowal" });
    const task = await desk.tasks.taskCreate("human:patryk", {
      title: "Remote handoff task",
      body: "Remote test",
    });
    await desk.tasks.taskClaim("agent:researcher", { id: task.id });

    const server = await startNodeServer({
      desk,
      authMode: "token",
      port: 0,
      host: "127.0.0.1",
      uiDir: false,
    });
    cleanups.push(async () => {
      await server.close();
      await desk.close();
    });

    const token = patryk.token as string;
    const statusIo = captureIo();
    const code1 = await runCli(
      ["agents", "status", "--url", server.url, "--token", token, "--json"],
      statusIo.io,
    );
    expect(code1).toBe(0);
    const snap = AgentCoordinationOutputSchema.parse(JSON.parse(statusIo.stdout));
    expect(snap.summary.claimed_tasks).toBe(1);

    const handoffIo = captureIo();
    const code2 = await runCli(
      [
        "task",
        "handoff",
        task.id,
        "--to",
        "agent:kowal",
        "--note",
        "Remote handoff",
        "--expect-owner",
        "agent:researcher",
        "--url",
        server.url,
        "--token",
        token,
        "--json",
      ],
      handoffIo.io,
    );
    expect(code2).toBe(0);
    const handed = TaskHandoffOutputSchema.parse(JSON.parse(handoffIo.stdout));
    expect(handed.lease_owner).toBe("agent:kowal");
  });
});
