import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createClient, type LoredeskClient } from "@loredesk/client";
import {
  ConceptSchema,
  ErrorEnvelopeSchema,
  InboxOutputSchema,
  ListChangesOutputSchema,
  RevertOutputSchema,
  SLEEPER_TOOL_NAMES,
  SleepApplyOutputSchema,
  SleepBeginOutputSchema,
  SleepEndOutputSchema,
  type SleepOp,
  TOOL_NAMES,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  connectPackedMcpStdio,
  type PackedCli,
  packLoredeskCli,
  parseSleeperToolOutput,
  parseToolOutput,
  runNpx,
  startPackedServer,
  type ToolCallResult,
} from "./helpers.js";

const STAGING_ID = "environments/staging";
const CHECKLIST_ID = "guides/deploy-checklist";
const CHECKLIST_DUP_ID = "guides/deploy-checklist-notes";
const ORPHAN_ID = "notes/lonely-note";
const BROKEN_TARGET_ID = "missing/runbook";

const ORIGINAL_CHECKLIST_BODY = [
  "Steps to deploy the backend service safely to production.",
  "Verify database migrations, run smoke tests, and monitor error rates.",
  `Check [staging](../${STAGING_ID}.md) and [missing runbook](../${BROKEN_TARGET_ID}.md).`,
].join(" ");

const ORIGINAL_DUP_BODY = [
  "Steps to deploy the backend service safely to production.",
  "Verify database migrations, run smoke tests, and monitor error rates.",
].join(" ");

const ORIGINAL_ORPHAN_BODY = "Standalone operational reminder with no links.";

const MERGED_CHECKLIST_BODY = [
  "Consolidated steps to deploy the backend service safely to production.",
  "Verify database migrations, run smoke tests, and monitor error rates.",
  `Confirm [staging](../${STAGING_ID}.md) is green before rolling out.`,
].join(" ");

const REWRITTEN_ORPHAN_BODY = `Updated operational reminder linked to [staging](../${STAGING_ID}.md).`;

async function seedDeskConcepts(writer: LoredeskClient): Promise<void> {
  await writer.write({
    id: STAGING_ID,
    type: "Concept",
    title: "Staging Environment",
    tags: ["env"],
    body: "Staging environment configuration and smoke test endpoints.",
    log: "seed staging",
  });
  await writer.write({
    id: CHECKLIST_ID,
    type: "Guide",
    title: "Deploy Checklist",
    tags: ["ops"],
    body: ORIGINAL_CHECKLIST_BODY,
    log: "seed deploy checklist",
  });
  await writer.write({
    id: CHECKLIST_DUP_ID,
    type: "Guide",
    title: "Deploy Checklist Notes",
    tags: ["ops", "duplicate"],
    body: ORIGINAL_DUP_BODY,
    log: "seed near-duplicate checklist",
  });
  await writer.write({
    id: ORPHAN_ID,
    type: "Note",
    title: "Lonely Operational Note",
    tags: ["misc"],
    body: ORIGINAL_ORPHAN_BODY,
    log: "seed orphan note",
  });
}

function buildSleepOps(sectionDescription: string): SleepOp[] {
  return [
    {
      op: "merge",
      from: CHECKLIST_DUP_ID,
      into: CHECKLIST_ID,
      body: MERGED_CHECKLIST_BODY,
      why: "Consolidate near-duplicate deploy checklists and remove broken link",
    },
    {
      op: "link",
      src: CHECKLIST_ID,
      dst: STAGING_ID,
      weight: 0.9,
      kind: "depends_on",
      why: "Deploy checklist strongly depends on staging verification",
    },
    {
      op: "salience",
      id: STAGING_ID,
      value: 0.85,
      why: "Promote frequently referenced staging environment",
    },
    {
      op: "retag",
      id: STAGING_ID,
      tags: ["env", "verified"],
      why: "Mark staging environment as verified during consolidation",
    },
    {
      op: "rewrite",
      id: ORPHAN_ID,
      expected_version: 1,
      body: REWRITTEN_ORPHAN_BODY,
      why: "Connect orphan note to staging environment",
    },
    {
      op: "describe_section",
      path: "guides",
      description: sectionDescription,
      why: "Document the guides section for orient",
    },
  ];
}

async function pollForSleepDue<T extends { kind: string }>(
  fetchEvents: () => Promise<T[]>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await fetchEvents();
    const due = events.find((e) => e.kind === "sleep.due");
    if (due) return due;
    await delay(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for sleep.due event in inbox`);
}

function encodeConceptPath(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

describe("loredesk sleep cycle e2e (packed CLI: MCP and REST)", () => {
  let packed: PackedCli | undefined;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    packed = await packLoredeskCli("loredesk-sleep-e2e-pack-");
  }, 180_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    await packed?.cleanup();
  });

  it("runs a full sleep cycle and atomic revert over MCP (stdio sleeper + HTTP human reviewer)", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-sleep-mcp-e2e-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "sleep-mcp.db");
    const sleeperActor = "agent:sleeper-mcp";
    const sectionDescription = "Operational deployment guides (MCP sleep)";

    // 1. Register sleeper actor with the sleeper role on the desk host via packed CLI
    const actorOut = runNpx(
      packed.tarball,
      ["actor", "add", sleeperActor, "--role", "sleeper", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const actorJson = JSON.parse(actorOut) as { id: string; roles?: string[] };
    expect(actorJson.id).toBe(sleeperActor);
    expect(actorJson.roles).toEqual(["sleeper"]);

    const reviewerOut = runNpx(
      packed.tarball,
      ["actor", "add", "human:reviewer", "--print-token", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const reviewerJson = JSON.parse(reviewerOut) as { id: string; token?: string };
    expect(reviewerJson.id).toBe("human:reviewer");
    expect(reviewerJson.token).toBeTruthy();
    const reviewerToken = reviewerJson.token as string;

    // 2. Seed concepts as a normal agent, then restart server with --sleep-after so startup tick fires sleep.due
    const seedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    cleanups.push(() => seedServer.stop());
    await seedDeskConcepts(createClient({ baseUrl: seedServer.url, actor: "agent:writer" }));
    await seedServer.stop();

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
      extraArgs: ["--sleep-after", "3"],
    });
    cleanups.push(() => server.stop());

    // 3. Connect sleeper over MCP stdio (proxies to live server in local mode)
    const { client: sleeperMcp, close: closeSleeperMcp } = await connectPackedMcpStdio(
      packed.tarball,
      ["--as", sleeperActor, "--db", dbPath],
      { cwd: workDir, env: packed.npxEnv, clientName: "e2e-sleeper-mcp" },
    );
    cleanups.push(closeSleeperMcp);

    // Sleeper tools appear in tools/list for the sleeper role
    const sleeperTools = await sleeperMcp.listTools();
    expect(sleeperTools.tools.map((t) => t.name)).toEqual([...TOOL_NAMES, ...SLEEPER_TOOL_NAMES]);

    // 4. Verify sleep.due arrives in sleeper inbox and NOT in non-sleeper inboxes
    const dueEvent = await pollForSleepDue(async () => {
      const inbox = parseToolOutput(
        "inbox",
        (await sleeperMcp.callTool({ name: "inbox", arguments: { since: 0 } })) as ToolCallResult,
      );
      return inbox.events;
    });
    expect(dueEvent.kind).toBe("sleep.due");

    const writerClient = createClient({ baseUrl: server.url, actor: "agent:writer" });
    const reviewerClient = createClient({ baseUrl: server.url, actor: "human:reviewer" });
    const writerInbox = await writerClient.inbox({ since: 0 });
    expect(writerInbox.events.some((e) => e.kind === "sleep.due")).toBe(false);
    const reviewerInbox = await reviewerClient.inbox({ since: 0 });
    expect(reviewerInbox.events.some((e) => e.kind === "sleep.due")).toBe(false);

    // 5. sleep_begin over MCP and assert dream packet shape & non-empty candidates
    const begun = parseSleeperToolOutput(
      "sleep_begin",
      (await sleeperMcp.callTool({ name: "sleep_begin", arguments: {} })) as ToolCallResult,
    );
    expect(begun.since_change).toBe("c-0");
    expect(begun.limits).toEqual({ max_ops: 200, protect: "human" });
    expect(begun.reads_scratch).toBe(false);
    expect(begun.packet.changed.map((c) => c.id)).toEqual(
      expect.arrayContaining([STAGING_ID, CHECKLIST_ID, CHECKLIST_DUP_ID, ORPHAN_ID]),
    );
    expect(begun.packet.near_duplicates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          a: CHECKLIST_ID,
          b: CHECKLIST_DUP_ID,
          a_draft: false,
          b_draft: false,
        }),
      ]),
    );
    expect(begun.packet.broken_links).toEqual(
      expect.arrayContaining([{ src: CHECKLIST_ID, dst: BROKEN_TARGET_ID, src_draft: false }]),
    );
    expect(begun.packet.orphans.map((o) => o.id)).toContain(ORPHAN_ID);

    // 6. sleep_apply ops over MCP
    const ops = buildSleepOps(sectionDescription);
    const applied = parseSleeperToolOutput(
      "sleep_apply",
      (await sleeperMcp.callTool({
        name: "sleep_apply",
        arguments: { sleep_id: begun.sleep_id, ops },
      })) as ToolCallResult,
    );
    expect(applied.staged).toBe(ops.length);
    expect(applied.rejected).toEqual([]);
    expect(applied.ops_left).toBe(200 - ops.length);

    // 7. sleep_end commit=true over MCP
    const summary =
      "Nightly MCP consolidation: merged deploy guides, linked orphan, rated staging.";
    const ended = parseSleeperToolOutput(
      "sleep_end",
      (await sleeperMcp.callTool({
        name: "sleep_end",
        arguments: { sleep_id: begun.sleep_id, commit: true, summary },
      })) as ToolCallResult,
    );
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(ops.length);
    expect(ended.conflicts).toEqual([]);
    expect(ended.change_id).toMatch(/^c-\d+$/);
    expect(ended.report_id).toMatch(/^sleep\/\d{4}-\d{2}-\d{2}(?:-\d+)?$/);
    const sleepChangeId = ended.change_id as string;
    const reportId = ended.report_id as string;

    // 8. Assert exactly ONE new change of kind 'sleep'
    const sleepChanges = parseToolOutput(
      "changes",
      (await sleeperMcp.callTool({
        name: "changes",
        arguments: { kind: "sleep" },
      })) as ToolCallResult,
    );
    expect(sleepChanges.changes).toHaveLength(1);
    expect(sleepChanges.changes[0]).toMatchObject({
      id: sleepChangeId,
      actor: sleeperActor,
      kind: "sleep",
    });

    // 9. Assert dream journal concept exists as a draft and lists applied ops
    const journalRead = parseToolOutput(
      "read",
      (await sleeperMcp.callTool({
        name: "read",
        arguments: { ids: [reportId] },
      })) as ToolCallResult,
    );
    expect(journalRead.missing).toEqual([]);
    expect(journalRead.concepts).toHaveLength(1);
    const journal = journalRead.concepts[0];
    expect(journal).toMatchObject({
      id: reportId,
      type: "SleepReport",
      status: "draft",
    });
    expect(journal?.body).toContain(summary);
    expect(journal?.body).toContain(CHECKLIST_ID);
    expect(journal?.body).toContain(CHECKLIST_DUP_ID);
    expect(journal?.body).toContain(STAGING_ID);
    expect(journal?.body).toContain(ORPHAN_ID);
    expect(journal?.body).toContain("guides");

    // 10. Verify all consolidation effects are visible
    const postSleepRead = parseToolOutput(
      "read",
      (await sleeperMcp.callTool({
        name: "read",
        arguments: { ids: [CHECKLIST_ID, CHECKLIST_DUP_ID, STAGING_ID, ORPHAN_ID] },
      })) as ToolCallResult,
    );
    const byId = new Map(postSleepRead.concepts.map((c) => [c.id, c]));
    expect(byId.get(CHECKLIST_ID)?.body).toBe(MERGED_CHECKLIST_BODY);
    expect(byId.get(CHECKLIST_DUP_ID)?.status).toBe("archived");
    expect(byId.get(CHECKLIST_DUP_ID)?.extra.loredesk).toMatchObject({ merged_into: CHECKLIST_ID });
    expect(byId.get(STAGING_ID)?.tags).toEqual(["env", "verified"]);
    expect(byId.get(ORPHAN_ID)?.body).toBe(REWRITTEN_ORPHAN_BODY);

    const postSleepOrient = parseToolOutput(
      "orient",
      (await sleeperMcp.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(postSleepOrient.sections.find((s) => s.path === "guides")?.description).toBe(
      sectionDescription,
    );

    const postSleepGraph = await reviewerClient.graph();
    const postEdge = postSleepGraph.edges.find(
      (e) => e.source === CHECKLIST_ID && e.target === STAGING_ID,
    );
    expect(postEdge).toMatchObject({ weight: 0.9, kind: "depends_on" });
    const postStagingNode = postSleepGraph.nodes.find((n) => n.id === STAGING_ID);
    expect(postStagingNode?.salience).toBeCloseTo(0.85, 5);

    // 11. Revert that single sleep change over MCP as a human and verify every effect is undone
    const humanTransport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${reviewerToken}` } },
    });
    const humanMcp = new Client({ name: "e2e-human-reviewer-mcp", version: "0.1.0" });
    await humanMcp.connect(humanTransport);
    cleanups.push(() => humanMcp.close());

    // Non-sleeper human sees only the 21 standard tools (no sleeper tools)
    const humanTools = await humanMcp.listTools();
    expect(humanTools.tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);

    const reverted = parseToolOutput(
      "revert",
      (await humanMcp.callTool({
        name: "revert",
        arguments: { target: sleepChangeId, log: "undo MCP sleep cycle" },
      })) as ToolCallResult,
    );
    expect(reverted.change).toMatch(/^c-\d+$/);

    const revertChanges = parseToolOutput(
      "changes",
      (await humanMcp.callTool({
        name: "changes",
        arguments: { kind: "revert" },
      })) as ToolCallResult,
    );
    expect(revertChanges.changes).toHaveLength(1);
    expect(revertChanges.changes[0]).toMatchObject({
      id: reverted.change,
      actor: "human:reviewer",
      kind: "revert",
    });

    const postRevertRead = parseToolOutput(
      "read",
      (await humanMcp.callTool({
        name: "read",
        arguments: { ids: [CHECKLIST_ID, CHECKLIST_DUP_ID, STAGING_ID, ORPHAN_ID, reportId] },
      })) as ToolCallResult,
    );
    expect(postRevertRead.missing).toEqual([reportId]);
    const revertedById = new Map(postRevertRead.concepts.map((c) => [c.id, c]));
    expect(revertedById.get(CHECKLIST_ID)?.body).toBe(ORIGINAL_CHECKLIST_BODY);
    expect(revertedById.get(CHECKLIST_DUP_ID)?.status).toBe("published");
    expect(revertedById.get(CHECKLIST_DUP_ID)?.extra.loredesk).toBeUndefined();
    expect(revertedById.get(STAGING_ID)?.tags).toEqual(["env"]);
    expect(revertedById.get(ORPHAN_ID)?.body).toBe(ORIGINAL_ORPHAN_BODY);

    const postRevertOrient = parseToolOutput(
      "orient",
      (await humanMcp.callTool({ name: "orient", arguments: {} })) as ToolCallResult,
    );
    expect(postRevertOrient.sections.find((s) => s.path === "guides")?.description).toBeUndefined();

    const postRevertGraph = await reviewerClient.graph();
    const revertedEdge = postRevertGraph.edges.find(
      (e) => e.source === CHECKLIST_ID && e.target === STAGING_ID,
    );
    expect(revertedEdge?.weight).toBeCloseTo(0.5, 5);
    expect(revertedEdge?.kind).toBeUndefined();
    const revertedStagingNode = postRevertGraph.nodes.find((n) => n.id === STAGING_ID);
    expect(revertedStagingNode?.salience).toBeCloseTo(0.5, 5);
  });

  it("runs a full sleep cycle and atomic revert over REST (/api/v1/sleeps)", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-sleep-rest-e2e-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "sleep-rest.db");
    const sleeperActor = "agent:sleeper-rest";
    const sectionDescription = "Operational deployment guides (REST sleep)";

    // 1. Add sleeper actor and grant the sleeper role via `loredesk actor role grant`
    runNpx(packed.tarball, ["actor", "add", sleeperActor, "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const grantOut = runNpx(
      packed.tarball,
      ["actor", "role", "grant", sleeperActor, "sleeper", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    expect(JSON.parse(grantOut)).toMatchObject({ actor: sleeperActor, role: "sleeper" });

    // 2. Seed concepts as a normal agent, then restart server with --sleep-after so startup tick fires sleep.due
    const seedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    cleanups.push(() => seedServer.stop());
    await seedDeskConcepts(createClient({ baseUrl: seedServer.url, actor: "agent:writer" }));
    await seedServer.stop();

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
      extraArgs: ["--sleep-after", "3"],
    });
    cleanups.push(() => server.stop());

    const sleeperHeaders = {
      "content-type": "application/json",
      "x-loredesk-actor": sleeperActor,
    };

    // 3. Verify sleep.due arrives in sleeper REST inbox and NOT in non-sleeper inboxes
    const dueEvent = await pollForSleepDue(async () => {
      const res = await fetch(`${server.url}/api/v1/inbox?since=0`, {
        headers: { "x-loredesk-actor": sleeperActor },
      });
      expect(res.status).toBe(200);
      return InboxOutputSchema.parse(await res.json()).events;
    });
    expect(dueEvent.kind).toBe("sleep.due");

    for (const nonSleeper of ["agent:writer", "human:reviewer"]) {
      const res = await fetch(`${server.url}/api/v1/inbox?since=0`, {
        headers: { "x-loredesk-actor": nonSleeper },
      });
      expect(res.status).toBe(200);
      const parsed = InboxOutputSchema.parse(await res.json());
      expect(parsed.events.some((e) => e.kind === "sleep.due")).toBe(false);
    }

    // 4. POST /api/v1/sleeps -> 201 with non-empty dream packet
    const beginRes = await fetch(`${server.url}/api/v1/sleeps`, {
      method: "POST",
      headers: sleeperHeaders,
      body: JSON.stringify({}),
    });
    expect(beginRes.status).toBe(201);
    const begun = SleepBeginOutputSchema.parse(await beginRes.json());
    expect(begun.since_change).toBe("c-0");
    expect(begun.limits).toEqual({ max_ops: 200, protect: "human" });
    expect(begun.reads_scratch).toBe(false);
    expect(begun.packet.changed.map((c) => c.id)).toEqual(
      expect.arrayContaining([STAGING_ID, CHECKLIST_ID, CHECKLIST_DUP_ID, ORPHAN_ID]),
    );
    expect(begun.packet.near_duplicates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          a: CHECKLIST_ID,
          b: CHECKLIST_DUP_ID,
          a_draft: false,
          b_draft: false,
        }),
      ]),
    );
    expect(begun.packet.broken_links).toEqual(
      expect.arrayContaining([{ src: CHECKLIST_ID, dst: BROKEN_TARGET_ID, src_draft: false }]),
    );
    expect(begun.packet.orphans.map((o) => o.id)).toContain(ORPHAN_ID);

    // 5. PATCH /api/v1/sleeps/{id} with { ops: [...] }
    const ops = buildSleepOps(sectionDescription);
    const applyRes = await fetch(`${server.url}/api/v1/sleeps/${begun.sleep_id}`, {
      method: "PATCH",
      headers: sleeperHeaders,
      body: JSON.stringify({ ops }),
    });
    expect(applyRes.status).toBe(200);
    const applied = SleepApplyOutputSchema.parse(await applyRes.json());
    expect(applied.staged).toBe(ops.length);
    expect(applied.rejected).toEqual([]);
    expect(applied.ops_left).toBe(200 - ops.length);

    // 6. PATCH /api/v1/sleeps/{id} with { end: { commit: true, summary } }
    const summary =
      "Nightly REST consolidation: merged deploy guides, linked orphan, rated staging.";
    const endRes = await fetch(`${server.url}/api/v1/sleeps/${begun.sleep_id}`, {
      method: "PATCH",
      headers: sleeperHeaders,
      body: JSON.stringify({ end: { commit: true, summary } }),
    });
    expect(endRes.status).toBe(200);
    const ended = SleepEndOutputSchema.parse(await endRes.json());
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(ops.length);
    expect(ended.conflicts).toEqual([]);
    expect(ended.change_id).toMatch(/^c-\d+$/);
    expect(ended.report_id).toMatch(/^sleep\/\d{4}-\d{2}-\d{2}(?:-\d+)?$/);
    const sleepChangeId = ended.change_id as string;
    const reportId = ended.report_id as string;

    // 7. GET /api/v1/changes?kind=sleep -> exactly ONE sleep change
    const changesRes = await fetch(`${server.url}/api/v1/changes?kind=sleep`, {
      headers: { "x-loredesk-actor": "human:reviewer" },
    });
    expect(changesRes.status).toBe(200);
    const sleepChanges = ListChangesOutputSchema.parse(await changesRes.json());
    expect(sleepChanges.changes).toHaveLength(1);
    expect(sleepChanges.changes[0]).toMatchObject({
      id: sleepChangeId,
      actor: sleeperActor,
      kind: "sleep",
    });

    // 8. GET /api/v1/concepts/{report_id} -> draft dream journal listing applied ops
    const journalRes = await fetch(`${server.url}/api/v1/concepts/${encodeConceptPath(reportId)}`, {
      headers: { "x-loredesk-actor": "human:reviewer" },
    });
    expect(journalRes.status).toBe(200);
    const journal = ConceptSchema.parse(await journalRes.json());
    expect(journal).toMatchObject({
      id: reportId,
      type: "SleepReport",
      status: "draft",
    });
    expect(journal.body).toContain(summary);
    expect(journal.body).toContain(CHECKLIST_ID);
    expect(journal.body).toContain(CHECKLIST_DUP_ID);
    expect(journal.body).toContain(STAGING_ID);
    expect(journal.body).toContain(ORPHAN_ID);
    expect(journal.body).toContain("guides");

    // 9. Verify all consolidation effects are visible via REST
    const reviewerClient = createClient({ baseUrl: server.url, actor: "human:reviewer" });
    expect((await reviewerClient.readConcept(CHECKLIST_ID)).body).toBe(MERGED_CHECKLIST_BODY);
    const mergedDup = await reviewerClient.readConcept(CHECKLIST_DUP_ID);
    expect(mergedDup.status).toBe("archived");
    expect(mergedDup.extra.loredesk).toMatchObject({ merged_into: CHECKLIST_ID });
    expect((await reviewerClient.readConcept(STAGING_ID)).tags).toEqual(["env", "verified"]);
    expect((await reviewerClient.readConcept(ORPHAN_ID)).body).toBe(REWRITTEN_ORPHAN_BODY);
    expect(
      (await reviewerClient.orient()).sections.find((s) => s.path === "guides")?.description,
    ).toBe(sectionDescription);

    const postSleepGraph = await reviewerClient.graph();
    const postEdge = postSleepGraph.edges.find(
      (e) => e.source === CHECKLIST_ID && e.target === STAGING_ID,
    );
    expect(postEdge).toMatchObject({ weight: 0.9, kind: "depends_on" });
    expect(postSleepGraph.nodes.find((n) => n.id === STAGING_ID)?.salience).toBeCloseTo(0.85, 5);

    // 10. POST /api/v1/changes/{c-n}/revert as a human and verify everything is undone in one revert change
    const revertRes = await fetch(
      `${server.url}/api/v1/changes/${encodeURIComponent(sleepChangeId)}/revert`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-loredesk-actor": "human:reviewer",
        },
        body: JSON.stringify({ log: "undo REST sleep cycle" }),
      },
    );
    expect(revertRes.status).toBe(200);
    const reverted = RevertOutputSchema.parse(await revertRes.json());
    expect(reverted.change).toMatch(/^c-\d+$/);

    const revertChanges = await reviewerClient.changes({ kind: "revert" });
    expect(revertChanges.changes).toHaveLength(1);
    expect(revertChanges.changes[0]).toMatchObject({
      id: reverted.change,
      actor: "human:reviewer",
      kind: "revert",
    });

    // Dream journal tombstoned -> 404 NOT_FOUND
    const journalAfterRevertRes = await fetch(
      `${server.url}/api/v1/concepts/${encodeConceptPath(reportId)}`,
      { headers: { "x-loredesk-actor": "human:reviewer" } },
    );
    expect(journalAfterRevertRes.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await journalAfterRevertRes.json()).error.code).toBe(
      "NOT_FOUND",
    );

    // All concept, section, link, and salience changes restored
    expect((await reviewerClient.readConcept(CHECKLIST_ID)).body).toBe(ORIGINAL_CHECKLIST_BODY);
    const restoredDup = await reviewerClient.readConcept(CHECKLIST_DUP_ID);
    expect(restoredDup.status).toBe("published");
    expect(restoredDup.extra.loredesk).toBeUndefined();
    expect((await reviewerClient.readConcept(STAGING_ID)).tags).toEqual(["env"]);
    expect((await reviewerClient.readConcept(ORPHAN_ID)).body).toBe(ORIGINAL_ORPHAN_BODY);
    expect(
      (await reviewerClient.orient()).sections.find((s) => s.path === "guides")?.description,
    ).toBeUndefined();

    const postRevertGraph = await reviewerClient.graph();
    const revertedEdge = postRevertGraph.edges.find(
      (e) => e.source === CHECKLIST_ID && e.target === STAGING_ID,
    );
    expect(revertedEdge?.weight).toBeCloseTo(0.5, 5);
    expect(revertedEdge?.kind).toBeUndefined();
    expect(postRevertGraph.nodes.find((n) => n.id === STAGING_ID)?.salience).toBeCloseTo(0.5, 5);
  });

  it("drives Morning Brief proposals end-to-end across sleep_apply propose, orient.sleep_brief, REST /api/v1/sleep/*, and MCP sleep_review", async () => {
    if (!packed) throw new Error("Packed CLI not initialized");
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-sleep-brief-e2e-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "lore.db");

    runNpx(packed.tarball, ["actor", "add", "agent:sleeper", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    runNpx(
      packed.tarball,
      ["actor", "role", "grant", "agent:sleeper", "sleeper", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    cleanups.push(() => server.stop());

    const writer = createClient({ baseUrl: server.url, actor: "agent:writer" });
    const human = createClient({ baseUrl: server.url, actor: "human:reviewer" });
    const sleeper = createClient({ baseUrl: server.url, actor: "agent:sleeper" });

    await writer.write({
      id: "legacy/v01-doc",
      type: "Guide",
      title: "v0.1 Guide",
      body: "Old v0.1 guide.",
      status: "published",
    });
    await human.write({
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Starter: 1 seat.",
      status: "published",
    });
    await writer.write({
      id: "billing/plans-old",
      type: "Policy",
      title: "Old Plans",
      body: "Starter: 3 seats.",
      status: "published",
    });

    // Clean morning -> orient omits sleep_brief
    const cleanOrient = await human.orient();
    expect("sleep_brief" in cleanOrient).toBe(false);

    // Sleeper commits 2 proposals (1 safe stale, 1 human-protected dedupe)
    const begun = await sleeper.sleepBegin();
    await sleeper.sleepApply({
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "propose",
          id: "sleep/proposals/stale-v01",
          proposal_kind: "stale",
          targets: ["legacy/v01-doc"],
          title: "Flag legacy/v01-doc stale",
          body: "Unverified legacy guide.",
          why: "Superseded by v0.4",
        },
        {
          op: "propose",
          id: "sleep/proposals/dedupe-pricing",
          proposal_kind: "dedupe",
          targets: ["billing/plans-old", "company/pricing"],
          merge_from: "billing/plans-old",
          merge_into: "company/pricing",
          title: "Merge billing/plans-old into company/pricing",
          body: "Duplicate pricing docs.",
          proposed_body: "Starter: 1 seat.\nTeam: 10 seats.",
          why: "Both pages define seat tiers",
        },
      ],
    });
    await sleeper.sleepEnd({
      sleep_id: begun.sleep_id,
      commit: true,
      summary: "Created 2 Morning Brief proposals.",
    });

    // orient now reports sleep_brief with 2 pending (1 safe)
    const morningOrient = await human.orient();
    expect(morningOrient.sleep_brief).toMatchObject({
      pending_proposals: 2,
      safe_proposals: 1,
      last_sleep_id: begun.sleep_id,
    });

    // REST bulk-approve approves only safe stale proposal, skips human-protected merge
    const bulk = await human.bulkApproveSleepProposals({ only_safe: true });
    expect(bulk.approved.map((a) => a.proposal_id)).toEqual(["sleep/proposals/stale-v01"]);
    expect(bulk.skipped).toEqual([
      { proposal_id: "sleep/proposals/dedupe-pricing", reason: "human_protected" },
    ]);
    expect((await human.readConcept("legacy/v01-doc")).tags).toContain("stale");

    // REST approve with edit on the human-protected merge, then revert via REST
    const approvedMerge = await human.approveSleepProposal("sleep/proposals/dedupe-pricing", {
      edited_body: "Starter: 1 seat.\nTeam: 12 seats.",
    });
    expect(approvedMerge.status).toBe("approved");
    expect((await human.readConcept("company/pricing")).body).toBe(
      "Starter: 1 seat.\nTeam: 12 seats.",
    );
    expect((await human.readConcept("billing/plans-old")).status).toBe("archived");

    // Once 0 pending remain, orient omits sleep_brief again
    const clearedOrient = await human.orient();
    expect("sleep_brief" in clearedOrient).toBe(false);

    // Revert restores exact pre-approval state
    const reverted = await human.revertSleepProposal("sleep/proposals/dedupe-pricing");
    expect(reverted.status).toBe("reverted");
    expect((await human.readConcept("company/pricing")).body).toBe("Starter: 1 seat.");
    expect((await human.readConcept("billing/plans-old")).status).toBe("published");
  });
});
