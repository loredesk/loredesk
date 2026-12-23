import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@loredesk/client";
import {
  createDesk,
  openDatabase,
  openDesk,
  TaskApproveClosureOutputSchema,
  TaskCompleteHumanOutputSchema,
  TaskDismissClosureOutputSchema,
  TaskReorderOutputSchema,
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

describe("CLI: task done / approve / dismiss (Issue #184)", () => {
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
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-task-"));
    dirs.push(dir);
    return join(dir, "lore.db");
  }

  it("auto-resolves human actor from task assignee and runs approve, dismiss, done locally with history trail", async () => {
    const dbPath = await createTempDb();
    const desk = await openDesk({ path: dbPath });
    await desk.actors.addActor("human:patryk", { name: "Patryk" });
    await desk.actors.addActor("agent:coder", { name: "Coder" });

    const parent = await desk.tasks.taskCreate("agent:coder", {
      title: "Waiting parent task",
      body: "Blocked on approval",
      assignee: "agent:coder",
    });
    const tApprove = await desk.tasks.taskCreate("agent:coder", {
      title: "Approve release notes",
      body: "Check changelog",
      assignee: "human:patryk",
      blocks: parent.id,
    });
    await desk.tasks.taskProposeDone("agent:coder", {
      id: tApprove.id,
      result: "Drafted changelog",
      comment: "Ready to tag",
    });

    const tDismiss = await desk.tasks.taskCreate("agent:coder", {
      title: "Review migration",
      body: "Check migration",
      assignee: "human:patryk",
    });
    await desk.tasks.taskProposeDone("agent:coder", {
      id: tDismiss.id,
      result: "Migration checked",
    });

    const tDone = await desk.tasks.taskCreate("agent:coder", {
      title: "Unassigned manual task",
      body: "Quick fix",
    });
    await desk.close();

    // 1. Approve using short ID, auto-resolving human:patryk from assignee, with --result override and --json
    const approveIo = captureIo();
    const shortApprove = tApprove.id.replace(/^tasks\//, "");
    const code1 = await runCli(
      [
        "task",
        "approve",
        shortApprove,
        "--result",
        "Approved with final edits",
        "--note",
        "LGTM",
        "--db",
        dbPath,
        "--json",
      ],
      approveIo.io,
    );
    expect(code1).toBe(0);
    const approved = TaskApproveClosureOutputSchema.parse(JSON.parse(approveIo.stdout));
    expect(approved).toMatchObject({
      id: tApprove.id,
      state: "done",
      result: "Approved with final edits",
      comment: "LGTM",
      approved_by: "human:patryk",
      proposed_by: "agent:coder",
      unblocked_parent: parent.id,
    });

    // 2. Dismiss with --reason (text output)
    const dismissIo = captureIo();
    const code2 = await runCli(
      ["task", "dismiss", tDismiss.id, "--reason", "Needs unit tests", "--db", dbPath],
      dismissIo.io,
    );
    expect(code2).toBe(0);
    expect(dismissIo.stdout).toContain(`Dismissed closure proposal on ${tDismiss.id}`);
    expect(dismissIo.stdout).toContain("state=open");

    // 3. Done on unassigned task auto-resolves the single registered human:patryk
    const doneIo = captureIo();
    const code3 = await runCli(
      ["task", "done", tDone.id, "--result", "Fixed manually", "--db", dbPath, "--json"],
      doneIo.io,
    );
    expect(code3).toBe(0);
    const doneRes = TaskCompleteHumanOutputSchema.parse(JSON.parse(doneIo.stdout));
    expect(doneRes).toMatchObject({
      id: tDone.id,
      state: "done",
      result: "Fixed manually",
      completed_by: "human:patryk",
    });

    // 4. Verify full revision history & event trail on approved task
    const verifyDesk = await openDesk({ path: dbPath });
    try {
      const history = await verifyDesk.changes.history(tApprove.id);
      expect(history.length).toBe(3); // create -> propose -> approve
      expect(history[0]?.actor).toBe("human:patryk");
      expect(history[1]?.actor).toBe("agent:coder");
      const afterDismiss = await verifyDesk.changes.read({ ids: [tDismiss.id] });
      expect(afterDismiss.concepts[0]?.task?.state).toBe("open");
      expect(afterDismiss.concepts[0]?.task?.proposed_closure).toBeUndefined();
    } finally {
      await verifyDesk.close();
    }
  });

  it("fails clearly on ambiguous multiple humans or --as agent:* in local mode", async () => {
    const dbPath = await createTempDb();
    const desk = await openDesk({ path: dbPath });
    await desk.actors.addActor("human:alice", { name: "Alice" });
    await desk.actors.addActor("human:bob", { name: "Bob" });
    const unassigned = await desk.tasks.taskCreate("human:alice", {
      title: "Ambiguous task",
      body: "No assignee",
    });
    await desk.close();

    // Multiple humans without --as -> error listing candidates
    const ambigIo = captureIo();
    const codeAmbig = await runCli(["task", "done", unassigned.id, "--db", dbPath], ambigIo.io);
    expect(codeAmbig).toBe(1);
    expect(ambigIo.stderr).toContain("human:alice");
    expect(ambigIo.stderr).toContain("human:bob");
    expect(ambigIo.stderr).toContain("--as human:<name>");

    // Explicit --as agent:* -> rejected
    const agentIo = captureIo();
    const codeAgent = await runCli(
      ["task", "done", unassigned.id, "--as", "agent:bot", "--db", dbPath],
      agentIo.io,
    );
    expect(codeAgent).toBe(1);
    expect(agentIo.stderr).toContain("human:*");

    // Explicit --as human:bob succeeds
    const bobIo = captureIo();
    const codeBob = await runCli(
      ["task", "done", unassigned.id, "--as", "human:bob", "--db", dbPath, "--json"],
      bobIo.io,
    );
    expect(codeBob).toBe(0);
    expect(TaskCompleteHumanOutputSchema.parse(JSON.parse(bobIo.stdout)).completed_by).toBe(
      "human:bob",
    );
  });

  it("runs task approve, dismiss, done remotely via --url and LoredeskClient with token auth", async () => {
    const storage = await openDatabase({ path: ":memory:" });
    const desk = createDesk({ storage });
    cleanups.push(() => desk.close());

    const human = await desk.actors.addActor("human:patryk", { name: "Patryk", withToken: true });
    const agent = await desk.actors.addActor("agent:coder", { name: "Coder", withToken: true });

    const t1 = await desk.tasks.taskCreate("agent:coder", {
      title: "Remote approve",
      body: "Body",
      assignee: "human:patryk",
    });
    const t2 = await desk.tasks.taskCreate("agent:coder", {
      title: "Remote dismiss",
      body: "Body",
      assignee: "human:patryk",
    });
    const t3 = await desk.tasks.taskCreate("agent:coder", {
      title: "Remote done",
      body: "Body",
      assignee: "human:patryk",
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // Use LoredeskClient directly for agent proposal + proposal lookup
    const agentClient = createClient({ baseUrl: server.url, token: agent.token as string });
    const proposed1 = await agentClient.proposeTaskClosure(t1.id, {
      result: "PR #184 ready",
      comment: "All checks green",
    });
    expect(proposed1.proposed_closure.result).toBe("PR #184 ready");
    await agentClient.proposeTaskClosure(t2.id, { result: "Draft ready" });

    const fetched = await agentClient.getTaskProposal(t1.id);
    expect(fetched.proposed_closure?.result).toBe("PR #184 ready");

    // CLI remote approve with human token
    const approveIo = captureIo();
    const code1 = await runCli(
      ["task", "approve", t1.id, "--url", server.url, "--token", human.token as string, "--json"],
      approveIo.io,
    );
    expect(code1).toBe(0);
    expect(TaskApproveClosureOutputSchema.parse(JSON.parse(approveIo.stdout))).toMatchObject({
      id: t1.id,
      state: "done",
      result: "PR #184 ready",
      approved_by: "human:patryk",
      proposed_by: "agent:coder",
    });

    // CLI remote dismiss with human token
    const dismissIo = captureIo();
    const code2 = await runCli(
      [
        "task",
        "dismiss",
        t2.id,
        "--reason",
        "Wait for UX review",
        "--url",
        server.url,
        "--token",
        human.token as string,
        "--json",
      ],
      dismissIo.io,
    );
    expect(code2).toBe(0);
    expect(TaskDismissClosureOutputSchema.parse(JSON.parse(dismissIo.stdout))).toMatchObject({
      id: t2.id,
      state: "open",
      dismissed_by: "human:patryk",
      proposed_by: "agent:coder",
    });

    // CLI remote done with agent token is rejected (403 NOT_ASSIGNED_TO_YOU)
    const deniedIo = captureIo();
    const codeDenied = await runCli(
      ["task", "done", t3.id, "--url", server.url, "--token", agent.token as string],
      deniedIo.io,
    );
    expect(codeDenied).toBe(1);
    expect(deniedIo.stderr).toContain("Only human actors");

    // CLI remote done with human token succeeds
    const doneIo = captureIo();
    const code3 = await runCli(
      [
        "task",
        "done",
        t3.id,
        "--result",
        "Closed remotely",
        "--url",
        server.url,
        "--token",
        human.token as string,
        "--json",
      ],
      doneIo.io,
    );
    expect(code3).toBe(0);
    expect(TaskCompleteHumanOutputSchema.parse(JSON.parse(doneIo.stdout))).toMatchObject({
      id: t3.id,
      state: "done",
      result: "Closed remotely",
      completed_by: "human:patryk",
    });
  });

  it("reorders tasks via `loredesk task reorder` locally and remotely, and reports errors cleanly", async () => {
    const dbPath = await createTempDb();
    const desk = await openDesk({ path: dbPath });
    await desk.projects.projectCreate("human:patryk", {
      slug: "cli-order",
      title: "CLI Order",
      goal: "Verify task reorder CLI",
      kinds: ["epic", "task"],
    });
    const e1 = await desk.tasks.taskCreate("human:patryk", {
      title: "[e01] First",
      body: "one",
      project: "projects/cli-order",
      kind: "epic",
    });
    const e2 = await desk.tasks.taskCreate("human:patryk", {
      title: "[e02] Second",
      body: "two",
      project: "projects/cli-order",
      kind: "epic",
    });
    await desk.close();

    // Happy path with --start and --json (using bare short id for e2)
    const okIo = captureIo();
    const shortE2 = e2.id.replace(/^tasks\//, "");
    const okCode = await runCli(
      [
        "task",
        "reorder",
        e1.id,
        shortE2,
        "--start",
        "10",
        "--as",
        "human:patryk",
        "--db",
        dbPath,
        "--json",
      ],
      okIo.io,
    );
    expect(okCode).toBe(0);
    const parsed = TaskReorderOutputSchema.parse(JSON.parse(okIo.stdout));
    expect(parsed).toEqual({
      reordered: [
        { id: e1.id, sort_order: 10, version: 2 },
        { id: e2.id, sort_order: 11, version: 2 },
      ],
    });

    // Error cases: no ids, duplicate ids, missing id
    const emptyIo = captureIo();
    expect(await runCli(["task", "reorder", "--db", dbPath], emptyIo.io)).toBe(1);
    expect(emptyIo.stderr).toContain("Usage: loredesk task reorder");

    const dupIo = captureIo();
    expect(await runCli(["task", "reorder", e1.id, e1.id, "--db", dbPath], dupIo.io)).toBe(1);
    expect(dupIo.stderr).toContain("Duplicate task id");

    const missingIo = captureIo();
    expect(
      await runCli(["task", "reorder", e1.id, "tasks/t-zzzzzz", "--db", dbPath], missingIo.io),
    ).toBe(1);
    expect(missingIo.stderr).toContain("does not exist");

    // Out-of-range int32 --start flags and batch overflow fail cleanly with exit code 1
    const highStartIo = captureIo();
    expect(
      await runCli(
        ["task", "reorder", e1.id, "--start", "2147483648", "--db", dbPath],
        highStartIo.io,
      ),
    ).toBe(1);
    expect(highStartIo.stderr).toContain("signed 32-bit integer");

    const lowStartIo = captureIo();
    expect(
      await runCli(
        ["task", "reorder", e1.id, "--start=-2147483649", "--db", dbPath],
        lowStartIo.io,
      ),
    ).toBe(1);
    expect(lowStartIo.stderr).toContain("signed 32-bit integer");

    const overflowIo = captureIo();
    expect(
      await runCli(
        ["task", "reorder", e1.id, e2.id, "--start", "2147483647", "--db", dbPath],
        overflowIo.io,
      ),
    ).toBe(1);
    expect(overflowIo.stderr).toContain("2147483647");

    // Remote --url reorder
    const remoteDesk = createDesk({ storage: await openDatabase({ path: ":memory:" }) });
    cleanups.push(() => remoteDesk.close());
    const human = await remoteDesk.actors.addActor("human:patryk", {
      name: "Patryk",
      withToken: true,
    });
    const r1 = await remoteDesk.tasks.taskCreate("human:patryk", { title: "R1", body: "1" });
    const r2 = await remoteDesk.tasks.taskCreate("human:patryk", { title: "R2", body: "2" });
    const server = await startNodeServer({
      desk: remoteDesk,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const remoteIo = captureIo();
    const remoteCode = await runCli(
      [
        "task",
        "reorder",
        r2.id,
        r1.id,
        "--url",
        server.url,
        "--token",
        human.token as string,
        "--json",
      ],
      remoteIo.io,
    );
    expect(remoteCode).toBe(0);
    expect(TaskReorderOutputSchema.parse(JSON.parse(remoteIo.stdout))).toEqual({
      reordered: [
        { id: r2.id, sort_order: 0, version: 2 },
        { id: r1.id, sort_order: 1, version: 2 },
      ],
    });
  });
});
