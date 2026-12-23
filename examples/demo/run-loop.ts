// Deterministic replay of the Loredesk business and dev agent-human handoff loops.
// Zero dependencies, Node >= 22.16: node --experimental-strip-types examples/demo/run-loop.ts
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

type RpcResponse = { id?: number; result?: unknown; error?: { message: string } };
type ToolResult = { isError?: boolean; content: { text: string }[] };
type OrientResult = { actor: string; inbox_cursor: number };
type InboxEvent = { kind: string; concept_id: string; summary: string };
type InboxResult = { events: InboxEvent[]; next_cursor: number };
type TaskItem = {
  id: string;
  title?: string;
  state: string;
  assignee?: string;
  blocks?: string;
  result?: string;
};
type TaskClaimResult = { task: { id: string; title?: string } };
type TaskCreateResult = { id: string; state: string; blocked_parent?: string };
type ReadResult = { concepts: { id: string; title?: string }[]; missing: string[] };

const POLL_INTERVAL_MS = 50;
const POLL_TIMEOUT_MS = 15_000;
const REPO_ROOT = resolve(import.meta.dirname, "../..");

interface McpClient {
  call<T = unknown>(name: string, args?: object): Promise<T>;
  close(): Promise<void>;
}

function resolveCliPath(): string {
  const fromEnv = process.env.LOREDESK_CLI?.trim();
  const cliPath = fromEnv ? resolve(fromEnv) : join(REPO_ROOT, "packages/cli/dist/bin.js");
  if (!existsSync(cliPath)) {
    const hint = fromEnv
      ? `LOREDESK_CLI points to a missing file: ${cliPath}`
      : `Built CLI not found at ${cliPath}. Run 'pnpm --filter loredesk build' first or set LOREDESK_CLI.`;
    throw new Error(hint);
  }
  return cliPath;
}

function initTemplateDb(cliPath: string, template: string, dbPath: string): void {
  execFileSync(process.execPath, [cliPath, "init", "--template", template, "--db", dbPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function issueActorToken(cliPath: string, dbPath: string, actor: string): string {
  const out = execFileSync(
    process.execPath,
    [cliPath, "actor", "add", actor, "--print-token", "--db", dbPath, "--json"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const parsed = JSON.parse(out) as { token?: string };
  assert.ok(parsed.token, `Expected bearer token when registering ${actor}`);
  return parsed.token;
}

async function openMcpClient(
  cliPath: string,
  dbPath: string,
  actor: string,
  token?: string,
): Promise<McpClient> {
  const args = [cliPath, "mcp", "--as", actor, "--db", dbPath];
  if (token !== undefined) {
    args.push("--token", token);
  }
  const child = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const rl = createInterface({ input: child.stdout });
  const lines = rl[Symbol.asyncIterator]();
  let seq = 0;

  const rpc = async (method: string, params?: unknown): Promise<unknown> => {
    const id = ++seq;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (let next = await lines.next(); !next.done; next = await lines.next()) {
      const msg = JSON.parse(next.value || "{}") as RpcResponse;
      if (msg.id === id) {
        if (msg.error) throw new Error(`${actor} RPC error: ${msg.error.message}`);
        return msg.result;
      }
    }
    throw new Error(`${actor} MCP server closed stdout${stderr ? `\n${stderr.trim()}` : ""}`);
  };

  const clientInfo = { name: "loredesk-demo-replay", version: "0.1.0" };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

  let closed = false;
  return {
    async call<T = unknown>(name: string, args: object = {}): Promise<T> {
      const res = (await rpc("tools/call", { name, arguments: args })) as ToolResult;
      if (res.isError) {
        throw new Error(`${actor} tool '${name}' failed: ${res.content[0]?.text ?? "unknown"}`);
      }
      return JSON.parse(res.content[0]?.text ?? "{}") as T;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      rl.close();
      child.stdin.end();
      if (child.exitCode === null) {
        await Promise.race([
          new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
          sleep(2000).then(() => {
            if (child.exitCode === null) child.kill();
          }),
        ]);
      }
    },
  };
}

async function waitForUnblocked(
  client: McpClient,
  taskId: string,
  startCursor: number,
): Promise<{ event: InboxEvent; cursor: number }> {
  let cursor = startCursor;
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { events, next_cursor } = await client.call<InboxResult>("inbox", { since: cursor });
    cursor = next_cursor;
    const match = events.find((ev) => ev.kind === "task.unblocked" && ev.concept_id === taskId);
    if (match) return { event: match, cursor };
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out after ${POLL_TIMEOUT_MS}ms waiting for task.unblocked on ${taskId}`);
}

async function runBusinessDemo(cliPath: string, demoDir: string): Promise<void> {
  const dbPath = join(demoDir, "business.db");
  initTemplateDb(cliPath, "business", dbPath);
  const ownerToken = issueActorToken(cliPath, dbPath, "human:owner");
  console.log("=== Demo 1: business template (pre-seeded approval handoff) ===");

  const humanAnswer = "Approved - proceed with 12% for 6 months";
  const sales = await openMcpClient(cliPath, dbPath, "agent:sales");
  try {
    const orient = await sales.call<OrientResult>("orient");
    const blockers = await sales.call<{ tasks: TaskItem[] }>("task_list", {
      blocks: "tasks/t-b00002",
    });
    const question = blockers.tasks.find((t) => t.id === "tasks/t-b00003");
    assert.ok(question, "Expected tasks/t-b00003 to block tasks/t-b00002");
    assert.equal(question.state, "open", "Expected tasks/t-b00003 to start open");
    assert.equal(
      question.assignee,
      "human:owner",
      "Expected tasks/t-b00003 to be assigned to human:owner",
    );
    console.log(
      `[agent:sales] Waiting for human:owner on tasks/t-b00003 ... ("${question.title ?? ""}")`,
    );

    const owner = await openMcpClient(cliPath, dbPath, "human:owner", ownerToken);
    try {
      await owner.call("task_claim", { id: "tasks/t-b00003" });
      await owner.call("task_update", {
        id: "tasks/t-b00003",
        state: "done",
        result: humanAnswer,
      });
      console.log(`[human:owner] Answered tasks/t-b00003: ${humanAnswer}`);
    } finally {
      await owner.close();
    }

    const { event } = await waitForUnblocked(sales, "tasks/t-b00002", orient.inbox_cursor);
    console.log(`[agent:sales] Inbox: ${event.kind} on ${event.concept_id}`);

    const answered = await sales.call<{ tasks: TaskItem[] }>("task_list", {
      blocks: "tasks/t-b00002",
    });
    const answerTask = answered.tasks.find((t) => t.id === "tasks/t-b00003");
    assert.equal(answerTask?.state, "done", "Expected tasks/t-b00003 to be done");
    assert.equal(answerTask?.result, humanAnswer, "Expected human:owner answer on tasks/t-b00003");

    await sales.call("task_claim", { id: "tasks/t-b00002" });
    const finalResult = `Sent finalized Q1 quote to ACME (${answerTask.result}).`;
    await sales.call("task_update", {
      id: "tasks/t-b00002",
      state: "done",
      result: finalResult,
    });
    console.log("[agent:sales] Done: tasks/t-b00002");

    const { tasks: salesTasks } = await sales.call<{ tasks: TaskItem[] }>("task_list", {
      assignee: "agent:sales",
    });
    const finishedQuote = salesTasks.find((t) => t.id === "tasks/t-b00002");
    assert.equal(finishedQuote?.state, "done", "Expected tasks/t-b00002 to be done");
    assert.ok(
      finishedQuote?.result?.includes(humanAnswer),
      "Expected tasks/t-b00002 result to include human:owner answer",
    );
  } finally {
    await sales.close();
  }
}

async function runDevDemo(cliPath: string, demoDir: string): Promise<void> {
  const dbPath = join(demoDir, "dev.db");
  initTemplateDb(cliPath, "dev", dbPath);
  const leadToken = issueActorToken(cliPath, dbPath, "human:lead");
  console.log("=== Demo 2: dev template (live agent question) ===");

  const leadAnswer =
    "Keep key globally unique with a PRIMARY KEY on key and a 24h TTL index on created_at.";
  const coder = await openMcpClient(cliPath, dbPath, "agent:coder");
  try {
    const orient = await coder.call<OrientResult>("orient");
    const claimed = await coder.call<TaskClaimResult>("task_claim");
    assert.equal(claimed.task.id, "tasks/t-d00003", "Expected agent:coder to claim tasks/t-d00003");
    console.log(`[agent:coder] Claimed ${claimed.task.id}: ${claimed.task.title ?? ""}`);

    const adr = await coder.call<ReadResult>("read", {
      ids: ["projects/checkout-api/decisions/001-idempotency-keys"],
    });
    assert.equal(adr.concepts.length, 1, "Expected ADR-001 to exist in dev template");

    const created = await coder.call<TaskCreateResult>("task_create", {
      title: "Confirm primary key scope for idempotency_keys",
      body: "Per ADR-001 (projects/checkout-api/decisions/001-idempotency-keys), should key be globally unique or scoped per merchant?",
      assignee: "human:lead",
      project: "projects/checkout-api",
      blocks: claimed.task.id,
      priority: 1,
    });
    assert.equal(
      created.blocked_parent,
      "tasks/t-d00003",
      "Expected question task to block tasks/t-d00003",
    );
    console.log(`[agent:coder] Asked human:lead via ${created.id} (blocks ${claimed.task.id})`);

    const lead = await openMcpClient(cliPath, dbPath, "human:lead", leadToken);
    try {
      await lead.call("task_claim", { id: created.id });
      await lead.call("task_update", {
        id: created.id,
        state: "done",
        result: leadAnswer,
      });
      console.log(`[human:lead] Answered ${created.id}: ${leadAnswer}`);
    } finally {
      await lead.close();
    }

    const { event } = await waitForUnblocked(coder, claimed.task.id, orient.inbox_cursor);
    console.log(`[agent:coder] Inbox: ${event.kind} on ${event.concept_id}`);

    const answered = await coder.call<{ tasks: TaskItem[] }>("task_list", {
      blocks: claimed.task.id,
    });
    const answerTask = answered.tasks.find((t) => t.id === created.id);
    assert.equal(answerTask?.state, "done", `Expected ${created.id} to be done`);
    assert.equal(answerTask?.result, leadAnswer, "Expected human:lead answer on blocking task");

    await coder.call("task_claim", { id: claimed.task.id });
    const finalResult = `Added idempotency_keys migration (${answerTask.result})`;
    await coder.call("task_update", {
      id: claimed.task.id,
      state: "done",
      result: finalResult,
    });
    console.log(`[agent:coder] Done: ${claimed.task.id}`);

    const { tasks: coderTasks } = await coder.call<{ tasks: TaskItem[] }>("task_list", {
      assignee: "agent:coder",
    });
    const finishedMigration = coderTasks.find((t) => t.id === "tasks/t-d00003");
    assert.equal(finishedMigration?.state, "done", "Expected tasks/t-d00003 to be done");
    assert.ok(
      finishedMigration?.result?.includes(leadAnswer),
      "Expected tasks/t-d00003 result to include human:lead answer",
    );
  } finally {
    await coder.close();
  }
}

async function main(): Promise<void> {
  const cliPath = resolveCliPath();
  const demoDir = await mkdtemp(join(tmpdir(), "loredesk-demo-"));
  const keepDir = process.env.KEEP_DEMO_DIR === "1";

  try {
    await runBusinessDemo(cliPath, demoDir);
    await runDevDemo(cliPath, demoDir);
    if (keepDir) {
      console.log(`Kept demo directory: ${demoDir}`);
    }
    console.log("Demo loop OK");
  } finally {
    if (!keepDir) {
      await rm(demoDir, { recursive: true, force: true });
    }
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Demo replay failed: ${message}`);
  process.exit(1);
});
