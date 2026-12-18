import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  type ChangeSummary,
  type Concept,
  type ConceptListItem,
  createDesk,
  createFakeClock,
  type Desk,
  type DiffResult,
  ErrorEnvelopeSchema,
  type EventItem,
  type GraphResult,
  type InboxResult,
  importFiles,
  type OrientResult,
  openDatabase,
  type ProjectSummary,
  type RandomBytes,
  type ReadResult,
  type ScratchResult,
  type SearchResult,
  SLEEPER_TOOL_CONTRACTS,
  type SleepApplyResult,
  type SleepBeginResult,
  type SleepEndResult,
  type SleeperToolName,
  type SleeperToolOutput,
  type TaskClaimResult,
  type TaskListItem,
  TOOL_CONTRACTS,
  type ToolName,
  type ToolOutput,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER, type AuthMode } from "./actor.js";
import { createApp } from "./app.js";
import { startStdioMcp } from "./mcp/stdio.js";
import { startNodeServer } from "./node-server.js";

const IS_POSTGRES_TEST = process.env.LOREDESK_TEST_DIALECT === "postgres";

interface ToolCallResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

function parseToolJson(result: ToolCallResult): unknown {
  const first = result.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string") {
    throw new Error(`Expected text content, got: ${JSON.stringify(result)}`);
  }
  return JSON.parse(first.text) as unknown;
}

async function callOk<T extends ToolName>(
  client: Client,
  name: T,
  args: Record<string, unknown> = {},
): Promise<ToolOutput<T>> {
  const raw = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  expect(raw.isError, `Expected ${name} to succeed, got ${JSON.stringify(raw)}`).not.toBe(true);
  return TOOL_CONTRACTS[name].output.parse(parseToolJson(raw)) as ToolOutput<T>;
}

async function callSleeperOk<T extends SleeperToolName>(
  client: Client,
  name: T,
  args: Record<string, unknown> = {},
): Promise<SleeperToolOutput<T>> {
  const raw = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  expect(raw.isError, `Expected ${name} to succeed, got ${JSON.stringify(raw)}`).not.toBe(true);
  return SLEEPER_TOOL_CONTRACTS[name].output.parse(parseToolJson(raw)) as SleeperToolOutput<T>;
}

async function callErr(client: Client, name: string, args: Record<string, unknown> = {}) {
  const raw = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  expect(raw.isError, `Expected ${name} to fail, got ${JSON.stringify(raw)}`).toBe(true);
  return ErrorEnvelopeSchema.parse(parseToolJson(raw));
}

function req(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: {
    actor?: string;
    token?: string;
    body?: unknown;
  } = {},
) {
  const headers: Record<string, string> = { host: "127.0.0.1" };
  if (options.actor !== undefined) headers[ACTOR_HEADER] = options.actor;
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  return app.request(path, init);
}

function extractTarGzEntries(archive: Uint8Array): Map<string, string> {
  const tar = gunzipSync(archive);
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = Buffer.from(header.subarray(0, 100)).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = Buffer.from(header.subarray(345, 500)).toString("utf8").replace(/\0.*$/, "");
    const fullPath = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const rawSize = Buffer.from(header.subarray(124, 136))
      .toString("utf8")
      .replace(/\0.*$/, "")
      .trim();
    const size = Number.parseInt(rawSize, 8);
    offset += 512;
    files.set(fullPath, Buffer.from(tar.subarray(offset, offset + size)).toString("utf8"));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Replaces a target id in a JSON-serializable error body with a placeholder for modulo-id comparison. */
function normalizeIdInError(body: unknown, id: string): unknown {
  return JSON.parse(JSON.stringify(body).split(id).join("<ID>")) as unknown;
}

function requireToken(actor: { token?: string }): string {
  if (!actor.token) throw new Error("Expected issued actor token");
  return actor.token;
}

async function parseErr(res: Response) {
  return ErrorEnvelopeSchema.parse(await res.json());
}

interface Fixture {
  desk: Desk;
  app: ReturnType<typeof createApp>;
  clock: ReturnType<typeof createFakeClock>;
  ownerToken: string;
  restrictedToken: string;
  unrestrictedToken: string;
  hiddenTaskId: string;
  hiddenIndividualTaskId: string;
  visibleParentTaskId: string;
  visibleDoneChildId: string;
  hiddenChildId: string;
  visibleBlockedByDepTaskId: string;
  visibleClaimTaskId: string;
  mixedChangeId: string;
  pureHiddenChangeId: string;
  asOfTag: string;
}

async function seedAclFixture(authMode: AuthMode = "token"): Promise<Fixture> {
  const clock = createFakeClock("2026-12-16T09:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock });

  const owner = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
  const restricted = await desk.actors.addActor("agent:restricted", {
    name: "Restricted Agent",
    withToken: true,
  });
  const unrestricted = await desk.actors.addActor("agent:unrestricted", {
    name: "Unrestricted Agent",
    withToken: true,
  });

  // Section descriptions (including a hidden folder)
  await desk.changes.setSectionDescription("finance", "Confidential finance folder", "human:owner");
  await desk.changes.setSectionDescription("company", "Company docs", "human:owner");
  clock.advance(1000);

  // Visible read-only concept under company/
  await desk.changes.write("human:owner", {
    id: "company/pricing",
    type: "Policy",
    title: "Pricing Policy",
    body: "Standard pricing quartz-shared-token tiers.",
    log: "create company pricing",
  });
  clock.advance(1000);

  // Visible writable concept linking to company/pricing
  await desk.changes.write("human:owner", {
    id: "notes/public-a",
    type: "Note",
    title: "Public Note A",
    body: "References [Pricing](../company/pricing.md) and quartz-shared-token.",
    log: "create public note a",
  });
  clock.advance(1000);

  // Hidden concept under finance/ (v1) linking to company/pricing
  await desk.changes.write("human:owner", {
    id: "finance/budget",
    type: "Plan",
    title: "Secret Budget Q1",
    body: "Confidential ambervault999 and quartz-shared-token linking [Pricing](../company/pricing.md).",
    log: "create secret budget v1",
  });
  clock.advance(1000);

  // Hidden concept under finance/ (v2) so history & diff have 2 versions
  await desk.changes.write("human:owner", {
    id: "finance/budget",
    type: "Plan",
    title: "Secret Budget Q1 Revised",
    body: "Confidential ambervault999 v2 and quartz-shared-token linking [Pricing](../company/pricing.md).",
    expected_version: 1,
    log: "update secret budget v2",
  });
  clock.advance(1000);

  // Hidden sibling concept
  await desk.changes.write("human:owner", {
    id: "finance/payroll",
    type: "Plan",
    title: "Secret Payroll",
    body: "Payroll ambervault999 and quartz-shared-token.",
    log: "create secret payroll",
  });
  clock.advance(1000);

  // Projects: one visible, one hidden
  await desk.projects.projectCreate("human:owner", {
    slug: "public-proj",
    title: "Public Project",
    goal: "Visible project goal",
    kinds: ["epic", "task"],
  });
  clock.advance(1000);

  await desk.projects.projectCreate("human:owner", {
    slug: "secret-proj",
    title: "Secret Project",
    goal: "Hidden project cobaltvault888",
  });
  clock.advance(1000);

  // Task inside hidden project (assigned to agent:restricted so orient/inbox would include it without ACL)
  const hiddenTask = await desk.tasks.taskCreate("human:owner", {
    title: "Secret Project Task",
    body: "Task inside cobaltvault888 linking [Pricing](../company/pricing.md).",
    project: "projects/secret-proj",
    assignee: "agent:restricted",
    priority: 1,
  });
  clock.advance(1000);

  // Update hidden task so it has v2 for history/diff and an extra inbox event
  await desk.tasks.taskUpdate("human:owner", {
    id: hiddenTask.id,
    comment: "Secret comment on hidden task",
  });
  await desk.changes.write("human:owner", {
    id: hiddenTask.id,
    type: "Task",
    title: "Secret Project Task v2",
    body: "Updated cobaltvault888 body.",
    expected_version: 1,
    log: "edit hidden task body",
  });
  clock.advance(1000);

  // Pre-seed task-scoped scratch for agent:restricted on the hidden task BEFORE applying ACL
  await desk.scratch.scratch("agent:restricted", {
    op: "set",
    task: hiddenTask.id,
    key: "pre_acl_note",
    value: { secret: "should-not-leak" },
  });
  clock.advance(1000);

  // Visible project tasks: parent + visible done child + hidden child (individually hidden by task id)
  const visibleParent = await desk.tasks.taskCreate("human:owner", {
    title: "Public Epic",
    body: "Visible epic in public project.",
    project: "projects/public-proj",
    kind: "epic",
    assignee: "agent:restricted",
    priority: 2,
  });
  clock.advance(1000);

  const visibleDoneChild = await desk.tasks.taskCreate("human:owner", {
    title: "Visible Child Done",
    body: "Visible child task.",
    project: "projects/public-proj",
    parent: visibleParent.id,
    kind: "task",
  });
  clock.advance(1000);

  // Individually hidden child task inside the VISIBLE project (tests project_list task_counts & parent children roll-up).
  // Created before completing visibleDoneChild so visibleParent does not auto-complete.
  const hiddenIndividualTask = await desk.tasks.taskCreate("human:owner", {
    title: "Hidden Child Open",
    body: "Open hidden child task.",
    project: "projects/public-proj",
    parent: visibleParent.id,
    kind: "task",
  });
  clock.advance(1000);

  await desk.tasks.taskClaim("human:owner", { id: visibleDoneChild.id });
  await desk.tasks.taskUpdate("human:owner", {
    id: visibleDoneChild.id,
    state: "done",
    result: "Finished visible child",
  });
  clock.advance(1000);

  // Visible task depending on the hidden task (depends_on hides hidden dep, ready stays real)
  // and with a ref pointing to finance/budget + a visible ref
  const visibleBlockedByDep = await desk.tasks.taskCreate("human:owner", {
    title: "Visible Task With Hidden Dep",
    body: "Body referencing [Budget](../finance/budget.md) stays stored as-is.",
    project: "projects/public-proj",
    assignee: "agent:restricted",
    depends_on: [hiddenTask.id],
    refs: [
      { type: "doc", url: "/finance/budget", name: "Secret Budget" },
      { type: "pr", url: "https://example.com/pr/42", name: "Public PR" },
    ],
  });
  clock.advance(1000);

  // Visible task linking to BOTH hidden finance/budget and visible company/pricing for task_claim context
  const visibleClaimTask = await desk.tasks.taskCreate("human:owner", {
    title: "Claimable Task With Context",
    body: "Check [Budget](../finance/budget.md) and [Pricing](../company/pricing.md).",
    project: "projects/public-proj",
    assignee: "agent:restricted",
  });
  clock.advance(1000);

  // Visible concept linking ONLY to finance/budget (hidden) vs one linking ONLY to finance/nonexistent (nonexistent)
  // Plus a pair linking to company/pricing + hidden vs company/pricing + nonexistent
  await desk.changes.write("human:owner", {
    id: "notes/links-only-hidden",
    type: "Note",
    title: "Links Only Hidden",
    body: "See [Budget](../finance/budget.md).",
    log: "create links only hidden",
  });
  await desk.changes.write("human:owner", {
    id: "notes/links-only-ghost",
    type: "Note",
    title: "Links Only Ghost",
    body: "See [Ghost](../finance/nonexistent.md).",
    log: "create links only ghost",
  });
  await desk.changes.write("human:owner", {
    id: "notes/links-mixed-hidden",
    type: "Note",
    title: "Links Mixed Hidden",
    body: "See [Pricing](../company/pricing.md) and [Budget](../finance/budget.md).",
    log: "create links mixed hidden",
  });
  await desk.changes.write("human:owner", {
    id: "notes/links-mixed-ghost",
    type: "Note",
    title: "Links Mixed Ghost",
    body: "See [Pricing](../company/pricing.md) and [Ghost](../finance/nonexistent.md).",
    log: "create links mixed ghost",
  });
  clock.advance(1000);

  // Tag v1 before later mutations so as_of reads/searches/graphs/exports have a stable historical snapshot
  const asOfTag = "v1";
  await desk.changes.tag("human:owner", asOfTag);
  clock.advance(1000);

  // Mixed multi-concept change (touches visible notes/public-a AND hidden finance/budget)
  const mixedBatch = await desk.changes.writeBatch(
    "human:owner",
    [
      {
        id: "notes/public-a",
        type: "Note",
        title: "Public Note A v2",
        body: "Updated [Pricing](../company/pricing.md) and quartz-shared-token.",
        expected_version: 1,
      },
      {
        id: "finance/budget",
        type: "Plan",
        title: "Secret Budget Q1 v3",
        body: "Confidential ambervault999 v3.",
        expected_version: 2,
      },
    ],
    { log: "mixed-secret-batch-msg touching finance/budget" },
  );
  clock.advance(1000);

  // Purely hidden multi-concept change
  const pureHiddenBatch = await desk.changes.writeBatch(
    "human:owner",
    [
      {
        id: "finance/budget",
        type: "Plan",
        title: "Secret Budget Q1 v4",
        body: "Confidential ambervault999 v4.",
        expected_version: 3,
      },
      {
        id: "finance/payroll",
        type: "Plan",
        title: "Secret Payroll v2",
        body: "Payroll ambervault999 v2.",
        expected_version: 1,
      },
    ],
    { log: "pure-hidden-batch-msg finance/budget finance/payroll" },
  );
  clock.advance(1000);

  // Revert the purely hidden change (should be skipped in events & changes)
  if (!pureHiddenBatch.change) throw new Error("expected pureHiddenBatch.change");
  await desk.changes.revert("human:owner", pureHiddenBatch.change, {
    log: "revert pure hidden batch",
  });
  clock.advance(1000);

  // Revert the mixed change (change.reverted event must keep only notes/public-a, drop finance/budget)
  if (!mixedBatch.change) throw new Error("expected mixedBatch.change");
  await desk.changes.revert("human:owner", mixedBatch.change, {
    log: "revert mixed batch touching finance/budget",
  });
  clock.advance(1000);

  // Apply ACL rules for agent:restricted:
  // '' write, 'finance/' none, 'company/' read, 'projects/secret-proj' none, plus individual hidden child task
  await desk.acl.set("agent:restricted", "", "write");
  await desk.acl.set("agent:restricted", "finance/", "none");
  await desk.acl.set("agent:restricted", "company/", "read");
  await desk.acl.set("agent:restricted", "projects/secret-proj", "none");
  await desk.acl.set("agent:restricted", hiddenIndividualTask.id, "none");

  const app = createApp({ desk, authMode });

  return {
    desk,
    app,
    clock,
    ownerToken: requireToken(owner),
    restrictedToken: requireToken(restricted),
    unrestrictedToken: requireToken(unrestricted),
    hiddenTaskId: hiddenTask.id,
    hiddenIndividualTaskId: hiddenIndividualTask.id,
    visibleParentTaskId: visibleParent.id,
    visibleDoneChildId: visibleDoneChild.id,
    hiddenChildId: hiddenIndividualTask.id,
    visibleBlockedByDepTaskId: visibleBlockedByDep.id,
    visibleClaimTaskId: visibleClaimTask.id,
    mixedChangeId: mixedBatch.change,
    pureHiddenChangeId: pureHiddenBatch.change,
    asOfTag,
  };
}

describe("ACL read enforcement contract tests (REST & MCP)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("enforces hidden = nonexistent on every REST read path (current and as_of)", async () => {
    const fx = await seedAclFixture("token");
    cleanups.push(() => fx.desk.close());
    const { app, restrictedToken: tok } = fx;

    // hidden = nonexistent: GET /api/v1/concepts/{id} (current, with_backlinks, as_of)
    for (const suffix of ["", "?with_backlinks=true", `?as_of=${fx.asOfTag}`]) {
      const hiddenConcept = await req(app, "GET", `/api/v1/concepts/finance/budget${suffix}`, {
        token: tok,
      });
      const ghostConcept = await req(app, "GET", `/api/v1/concepts/finance/nonexistent${suffix}`, {
        token: tok,
      });
      expect(hiddenConcept.status).toBe(404);
      expect(hiddenConcept.status).toBe(ghostConcept.status);
      expect(normalizeIdInError(await hiddenConcept.json(), "finance/budget")).toEqual(
        normalizeIdInError(await ghostConcept.json(), "finance/nonexistent"),
      );

      // Hidden project
      const hiddenProj = await req(app, "GET", `/api/v1/concepts/projects/secret-proj${suffix}`, {
        token: tok,
      });
      const ghostProj = await req(app, "GET", `/api/v1/concepts/projects/nonexistent${suffix}`, {
        token: tok,
      });
      expect(hiddenProj.status).toBe(404);
      expect(normalizeIdInError(await hiddenProj.json(), "projects/secret-proj")).toEqual(
        normalizeIdInError(await ghostProj.json(), "projects/nonexistent"),
      );

      // Task hidden via D3 (project_id = projects/secret-proj)
      const hiddenTask = await req(app, "GET", `/api/v1/concepts/${fx.hiddenTaskId}${suffix}`, {
        token: tok,
      });
      const ghostTask = await req(app, "GET", `/api/v1/concepts/tasks/t-aaaaaa${suffix}`, {
        token: tok,
      });
      expect(hiddenTask.status).toBe(404);
      expect(normalizeIdInError(await hiddenTask.json(), fx.hiddenTaskId)).toEqual(
        normalizeIdInError(await ghostTask.json(), "tasks/t-aaaaaa"),
      );
    }

    // 2. Outgoing links & backlinks (current and as_of): link to hidden === link to nonexistent
    for (const suffix of ["", `?as_of=${fx.asOfTag}`]) {
      const mixedHidden = (await (
        await req(app, "GET", `/api/v1/concepts/notes/links-mixed-hidden${suffix}`, { token: tok })
      ).json()) as Concept;
      const mixedGhost = (await (
        await req(app, "GET", `/api/v1/concepts/notes/links-mixed-ghost${suffix}`, { token: tok })
      ).json()) as Concept;
      expect(mixedHidden.links).toEqual(["company/pricing"]);
      expect(mixedHidden.links).toEqual(mixedGhost.links);

      const pricing = (await (
        await req(
          app,
          "GET",
          `/api/v1/concepts/company/pricing?with_backlinks=true${suffix ? `&as_of=${fx.asOfTag}` : ""}`,
          { token: tok },
        )
      ).json()) as Concept;
      expect(pricing.backlinks).toContain("notes/public-a");
      expect(pricing.backlinks).not.toContain("finance/budget");
      expect(pricing.backlinks).not.toContain(fx.hiddenTaskId);
    }

    // 3. Task context & children roll-up on read (current & as_of)
    for (const suffix of ["", `?as_of=${fx.asOfTag}`]) {
      const parent = (await (
        await req(app, "GET", `/api/v1/concepts/${fx.visibleParentTaskId}${suffix}`, { token: tok })
      ).json()) as Concept;
      expect(parent.task?.children).toEqual({
        total: 1,
        by_state: { open: 0, claimed: 0, blocked: 0, done: 1, cancelled: 0 },
        percent_done: 100,
      });

      const depTask = (await (
        await req(app, "GET", `/api/v1/concepts/${fx.visibleBlockedByDepTaskId}${suffix}`, {
          token: tok,
        })
      ).json()) as Concept;
      expect(depTask.task?.depends_on).toEqual([]);
      expect(depTask.task?.ready).toBe(false);
      expect(depTask.task?.refs).toEqual([
        { type: "pr", url: "https://example.com/pr/42", name: "Public PR" },
      ]);
      // Body text is returned as stored (not rewritten)
      expect(depTask.body).toContain("stays stored as-is");
    }

    // hidden = nonexistent: GET /api/v1/concepts/{id}/history, ?view=history, /diff, ?view=diff
    for (const [hiddenId, ghostId] of [
      ["finance/budget", "finance/nonexistent"],
      [fx.hiddenTaskId, "tasks/t-aaaaaa"],
    ] as const) {
      for (const [hPathHidden, hPathGhost] of [
        [`/api/v1/concepts/${hiddenId}/history`, `/api/v1/concepts/${ghostId}/history`],
        [`/api/v1/concepts/${hiddenId}?view=history`, `/api/v1/concepts/${ghostId}?view=history`],
      ] as const) {
        const hHidden = await req(app, "GET", hPathHidden, { token: tok });
        const hGhost = await req(app, "GET", hPathGhost, { token: tok });
        expect(hHidden.status).toBe(404);
        expect(hHidden.status).toBe(hGhost.status);
        expect(normalizeIdInError(await hHidden.json(), hiddenId)).toEqual(
          normalizeIdInError(await hGhost.json(), ghostId),
        );
      }

      for (const [dPathHidden, dPathGhost] of [
        [
          `/api/v1/concepts/${hiddenId}/diff?from=1&to=2`,
          `/api/v1/concepts/${ghostId}/diff?from=1&to=2`,
        ],
        [
          `/api/v1/concepts/${hiddenId}?view=diff&from=1&to=2`,
          `/api/v1/concepts/${ghostId}?view=diff&from=1&to=2`,
        ],
      ] as const) {
        const dHidden = await req(app, "GET", dPathHidden, { token: tok });
        const dGhost = await req(app, "GET", dPathGhost, { token: tok });
        expect(dHidden.status).toBe(404);
        expect(dHidden.status).toBe(dGhost.status);
        expect(normalizeIdInError(await dHidden.json(), hiddenId)).toEqual(
          normalizeIdInError(await dGhost.json(), ghostId),
        );
      }
    }

    // History on visible concept touched by a mixed change omits the raw mixed batch message
    const visibleHistRes = await req(app, "GET", "/api/v1/concepts/notes/public-a/history", {
      token: tok,
    });
    expect(visibleHistRes.status).toBe(200);
    const visibleHistText = await visibleHistRes.text();
    expect(visibleHistText).not.toContain("mixed-secret-batch-msg");
    expect(visibleHistText).not.toContain("finance/budget");

    // hidden = nonexistent: GET /api/v1/orient
    const orient = (await (
      await req(app, "GET", "/api/v1/orient", { token: tok })
    ).json()) as OrientResult;
    expect(orient.sections.map((s) => s.path)).not.toContain("finance");
    expect(orient.sections.map((s) => s.path)).toContain("company");
    expect(orient.my_open_tasks.map((t) => t.id)).not.toContain(fx.hiddenTaskId);
    const depOpen = orient.my_open_tasks.find((t) => t.id === fx.visibleBlockedByDepTaskId);
    expect(depOpen?.ready).toBe(false);
    expect(orient.recent_changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);
    const mixedRecent = orient.recent_changes.find((c) => c.id === fx.mixedChangeId);
    expect(mixedRecent).toBeDefined();
    expect(mixedRecent?.title).not.toContain("finance/budget");
    expect(mixedRecent?.title).not.toContain("mixed-secret-batch-msg");
    expect(JSON.stringify(orient)).not.toContain("finance/budget");
    expect(JSON.stringify(orient)).not.toContain("finance/payroll");
    expect(JSON.stringify(orient)).not.toContain("projects/secret-proj");

    // hidden = nonexistent: GET /api/v1/search (current & as_of)
    // Deferred to #63 (PostgreSQL FTS) — skip current-state FTS search on Postgres, keep as_of search active.
    const searchAsOfParams = IS_POSTGRES_TEST
      ? [`&as_of=${fx.asOfTag}`]
      : ["", `&as_of=${fx.asOfTag}`];
    for (const asOfParam of searchAsOfParams) {
      const hiddenTerm = (await (
        await req(app, "GET", `/api/v1/search?q=ambervault999${asOfParam}`, {
          token: tok,
        })
      ).json()) as SearchResult;
      const ghostTerm = (await (
        await req(app, "GET", `/api/v1/search?q=xylophoneghost000${asOfParam}`, {
          token: tok,
        })
      ).json()) as SearchResult;
      expect(hiddenTerm).toEqual(ghostTerm);
      expect(hiddenTerm.hits).toEqual([]);

      const hiddenProjTerm = (await (
        await req(app, "GET", `/api/v1/search?q=cobaltvault888${asOfParam}`, {
          token: tok,
        })
      ).json()) as SearchResult;
      expect(hiddenProjTerm.hits).toEqual([]);

      const shared = (await (
        await req(app, "GET", `/api/v1/search?q=quartz-shared-token${asOfParam}`, { token: tok })
      ).json()) as SearchResult;
      expect(shared.hits.map((h) => h.id)).toContain("company/pricing");
      expect(shared.hits.map((h) => h.id)).toContain("notes/public-a");
      expect(shared.hits.map((h) => h.id)).not.toContain("finance/budget");
      expect(shared.hits.map((h) => h.id)).not.toContain("finance/payroll");

      const underHidden = (await (
        await req(app, "GET", `/api/v1/search?q=quartz-shared-token&under=finance${asOfParam}`, {
          token: tok,
        })
      ).json()) as SearchResult;
      const underGhost = (await (
        await req(
          app,
          "GET",
          `/api/v1/search?q=quartz-shared-token&under=nonexistent${asOfParam}`,
          {
            token: tok,
          },
        )
      ).json()) as SearchResult;
      expect(underHidden).toEqual(underGhost);
    }

    // hidden = nonexistent: GET /api/v1/concepts (concept_list)
    const allConcepts = (
      (await (await req(app, "GET", "/api/v1/concepts", { token: tok })).json()) as {
        concepts: ConceptListItem[];
      }
    ).concepts;
    const conceptIds = allConcepts.map((c) => c.id);
    expect(conceptIds).toContain("company/pricing");
    expect(conceptIds).toContain("notes/public-a");
    expect(conceptIds).not.toContain("finance/budget");
    expect(conceptIds).not.toContain("finance/payroll");
    expect(conceptIds).not.toContain("projects/secret-proj");
    expect(conceptIds).not.toContain(fx.hiddenTaskId);
    expect(conceptIds).not.toContain(fx.hiddenIndividualTaskId);

    const listUnderHidden = await (
      await req(app, "GET", "/api/v1/concepts?under=finance", { token: tok })
    ).json();
    const listUnderGhost = await (
      await req(app, "GET", "/api/v1/concepts?under=nonexistent", { token: tok })
    ).json();
    expect(listUnderHidden).toEqual(listUnderGhost);

    // hidden = nonexistent: GET /api/v1/projects (project_list)
    const projects = (
      (await (await req(app, "GET", "/api/v1/projects", { token: tok })).json()) as {
        projects: ProjectSummary[];
      }
    ).projects;
    expect(projects.map((p) => p.id)).toEqual(["projects/public-proj"]);
    // public-proj has 5 tasks total, 1 of which is hiddenIndividualTaskId => 4 visible tasks (3 open + 1 done)
    expect(projects[0]?.task_counts).toEqual({
      open: 3,
      claimed: 0,
      blocked: 0,
      done: 1,
      cancelled: 0,
      total: 4,
    });

    // hidden = nonexistent: GET /api/v1/tasks (task_list)
    const tasks = (
      (await (await req(app, "GET", "/api/v1/tasks", { token: tok })).json()) as {
        tasks: TaskListItem[];
      }
    ).tasks;
    const taskIds = tasks.map((t) => t.id);
    expect(taskIds).not.toContain(fx.hiddenTaskId);
    expect(taskIds).not.toContain(fx.hiddenIndividualTaskId);
    const parentItem = tasks.find((t) => t.id === fx.visibleParentTaskId);
    expect(parentItem?.children).toEqual({
      total: 1,
      by_state: { open: 0, claimed: 0, blocked: 0, done: 1, cancelled: 0 },
      percent_done: 100,
    });
    const depItem = tasks.find((t) => t.id === fx.visibleBlockedByDepTaskId);
    expect(depItem?.depends_on).toEqual([]);
    expect(depItem?.ready).toBe(false);

    const tasksInHiddenProj = await (
      await req(app, "GET", "/api/v1/tasks?project=projects/secret-proj", { token: tok })
    ).json();
    const tasksInGhostProj = await (
      await req(app, "GET", "/api/v1/tasks?project=projects/nonexistent", { token: tok })
    ).json();
    expect(tasksInHiddenProj).toEqual(tasksInGhostProj);

    // hidden = nonexistent: GET /api/v1/inbox
    const inbox = (await (
      await req(app, "GET", "/api/v1/inbox?since=0", { token: tok })
    ).json()) as InboxResult;
    expect(inbox.events.map((e) => e.concept_id)).not.toContain(fx.hiddenTaskId);
    expect(inbox.events.map((e) => e.concept_id)).toContain(fx.visibleParentTaskId);

    // hidden = nonexistent: GET /api/v1/changes
    const changesBody = (await (
      await req(app, "GET", "/api/v1/changes?limit=200", { token: tok })
    ).json()) as { changes: ChangeSummary[] };
    expect(changesBody.changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);
    const mixedChange = changesBody.changes.find((c) => c.id === fx.mixedChangeId);
    expect(mixedChange).toBeDefined();
    expect(mixedChange?.message).not.toContain("mixed-secret-batch-msg");
    expect(mixedChange?.message).not.toContain("finance/budget");
    expect(JSON.stringify(changesBody)).not.toContain("finance/budget");
    expect(JSON.stringify(changesBody)).not.toContain("finance/payroll");

    // hidden = nonexistent: GET /api/v1/events (concept_id & kind+concept_id)
    const eventsHiddenConcept = await (
      await req(app, "GET", "/api/v1/events?concept_id=finance/budget", { token: tok })
    ).json();
    const eventsGhostConcept = await (
      await req(app, "GET", "/api/v1/events?concept_id=finance/nonexistent", { token: tok })
    ).json();
    expect(eventsHiddenConcept).toEqual(eventsGhostConcept);
    expect(eventsHiddenConcept).toEqual({ events: [] });

    const eventsHiddenKindConcept = await (
      await req(app, "GET", "/api/v1/events?kind=concept.written&concept_id=finance/budget", {
        token: tok,
      })
    ).json();
    const eventsGhostKindConcept = await (
      await req(app, "GET", "/api/v1/events?kind=concept.written&concept_id=finance/nonexistent", {
        token: tok,
      })
    ).json();
    expect(eventsHiddenKindConcept).toEqual(eventsGhostKindConcept);
    expect(eventsHiddenKindConcept).toEqual({ events: [] });

    const eventsHiddenTask = await (
      await req(app, "GET", `/api/v1/events?concept_id=${encodeURIComponent(fx.hiddenTaskId)}`, {
        token: tok,
      })
    ).json();
    const eventsGhostTask = await (
      await req(app, "GET", "/api/v1/events?concept_id=tasks%2Ft-aaaaaa", { token: tok })
    ).json();
    expect(eventsHiddenTask).toEqual(eventsGhostTask);

    const allEvents = (
      (await (await req(app, "GET", "/api/v1/events?limit=200", { token: tok })).json()) as {
        events: EventItem[];
      }
    ).events;
    const allEventsJson = JSON.stringify(allEvents);
    expect(allEventsJson).not.toContain("finance/budget");
    expect(allEventsJson).not.toContain("finance/payroll");
    expect(allEventsJson).not.toContain("projects/secret-proj");
    expect(allEventsJson).not.toContain(fx.hiddenTaskId);
    expect(allEventsJson).not.toContain(fx.hiddenIndividualTaskId);
    // Mixed change revert event survives with only notes/public-a
    const revertEvents = allEvents.filter((e) => e.kind === "change.reverted");
    expect(revertEvents.length).toBe(1);
    expect(revertEvents[0]?.payload.concepts).toEqual(["notes/public-a"]);

    // hidden = nonexistent: GET /api/v1/graph (current & as_of)
    for (const asOfParam of ["", `&as_of=${fx.asOfTag}`]) {
      const gHidden = await req(app, "GET", `/api/v1/graph?center=finance/budget${asOfParam}`, {
        token: tok,
      });
      const gGhost = await req(app, "GET", `/api/v1/graph?center=finance/nonexistent${asOfParam}`, {
        token: tok,
      });
      expect(gHidden.status).toBe(404);
      expect(normalizeIdInError(await gHidden.json(), "finance/budget")).toEqual(
        normalizeIdInError(await gGhost.json(), "finance/nonexistent"),
      );

      const gHiddenTask = await req(
        app,
        "GET",
        `/api/v1/graph?center=${encodeURIComponent(fx.hiddenTaskId)}${asOfParam}`,
        { token: tok },
      );
      const gGhostTask = await req(
        app,
        "GET",
        `/api/v1/graph?center=tasks%2Ft-aaaaaa${asOfParam}`,
        {
          token: tok,
        },
      );
      expect(gHiddenTask.status).toBe(404);
      expect(normalizeIdInError(await gHiddenTask.json(), fx.hiddenTaskId)).toEqual(
        normalizeIdInError(await gGhostTask.json(), "tasks/t-aaaaaa"),
      );

      const fullGraph = (await (
        await req(app, "GET", `/api/v1/graph${asOfParam ? `?as_of=${fx.asOfTag}` : ""}`, {
          token: tok,
        })
      ).json()) as GraphResult;
      const nodeIds = fullGraph.nodes.map((n) => n.id);
      expect(nodeIds).not.toContain("finance/budget");
      expect(nodeIds).not.toContain("finance/payroll");
      expect(nodeIds).not.toContain("projects/secret-proj");
      expect(nodeIds).not.toContain(fx.hiddenTaskId);
      expect(fullGraph.folders).not.toContain("finance");

      // Node linking ONLY to hidden concept looks identical (degree 0, orphan true) to node linking ONLY to nonexistent
      const onlyHiddenNode = fullGraph.nodes.find((n) => n.id === "notes/links-only-hidden");
      const onlyGhostNode = fullGraph.nodes.find((n) => n.id === "notes/links-only-ghost");
      expect(onlyHiddenNode?.degree).toBe(0);
      expect(onlyHiddenNode?.orphan).toBe(true);
      expect(onlyHiddenNode?.degree).toBe(onlyGhostNode?.degree);
      expect(onlyHiddenNode?.orphan).toBe(onlyGhostNode?.orphan);
    }

    // hidden = nonexistent: GET /api/v1/export (current & as_of)
    for (const suffix of ["", `?as_of=${fx.asOfTag}`]) {
      const expRes = await req(app, "GET", `/api/v1/export${suffix}`, { token: tok });
      expect(expRes.status).toBe(200);
      const files = extractTarGzEntries(new Uint8Array(await expRes.arrayBuffer()));
      expect(files.has("company/pricing.md")).toBe(true);
      expect(files.has("notes/public-a.md")).toBe(true);
      expect(files.has("finance/budget.md")).toBe(false);
      expect(files.has("finance/payroll.md")).toBe(false);
      expect(files.has("projects/secret-proj.md")).toBe(false);
      expect(files.has(`${fx.hiddenTaskId}.md`)).toBe(false);
      expect(files.has(`${fx.hiddenIndividualTaskId}.md`)).toBe(false);

      const indexMd = files.get("index.md") ?? "";
      expect(indexMd).not.toContain("finance/");
      expect(indexMd).not.toContain("projects/secret-proj");
      expect(indexMd).not.toContain(fx.hiddenTaskId);

      const logMd = files.get("log.md") ?? "";
      expect(logMd).not.toContain("finance/budget");
      expect(logMd).not.toContain("finance/payroll");
      expect(logMd).not.toContain("projects/secret-proj");
      expect(logMd).not.toContain(fx.hiddenTaskId);

      const depTaskMd = files.get(`${fx.visibleBlockedByDepTaskId}.md`) ?? "";
      expect(depTaskMd).not.toContain(fx.hiddenTaskId);
    }

    // hidden = nonexistent: POST /api/v1/scratch (task scope get/set/delete/list)
    for (const opBody of [
      { op: "get", key: "pre_acl_note" },
      { op: "set", key: "new_key", value: { ok: true } },
      { op: "delete", key: "pre_acl_note" },
    ]) {
      const sHidden = await req(app, "POST", "/api/v1/scratch", {
        token: tok,
        body: { ...opBody, task: fx.hiddenTaskId },
      });
      const sGhost = await req(app, "POST", "/api/v1/scratch", {
        token: tok,
        body: { ...opBody, task: "tasks/t-aaaaaa" },
      });
      expect(sHidden.status).toBe(404);
      expect(sHidden.status).toBe(sGhost.status);
      expect(normalizeIdInError(await sHidden.json(), fx.hiddenTaskId)).toEqual(
        normalizeIdInError(await sGhost.json(), "tasks/t-aaaaaa"),
      );
    }
    const listHiddenScratch = await req(app, "POST", "/api/v1/scratch", {
      token: tok,
      body: { op: "list", task: fx.hiddenTaskId },
    });
    const listGhostScratch = await req(app, "POST", "/api/v1/scratch", {
      token: tok,
      body: { op: "list", task: "tasks/t-aaaaaa" },
    });
    expect(listHiddenScratch.status).toBe(200);
    const listHiddenScratchBody = (await listHiddenScratch.json()) as ScratchResult;
    const listGhostScratchBody = (await listGhostScratch.json()) as ScratchResult;
    expect(listHiddenScratchBody).toEqual(listGhostScratchBody);
    expect(listHiddenScratchBody.keys).toEqual([]);

    // 16. task_claim returned context excludes hidden linked concepts
    const claimRes = await req(app, "POST", "/api/v1/tasks/claim", {
      token: tok,
      body: { id: fx.visibleClaimTaskId },
    });
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as TaskClaimResult;
    expect(claimed.task.links).toEqual(["company/pricing"]);
    expect(claimed.context.map((c) => c.id)).toEqual(["company/pricing"]);
  });

  it("enforces hidden = nonexistent on every MCP read tool over token-authenticated HTTP /mcp", async () => {
    const fx = await seedAclFixture("token");
    cleanups.push(() => fx.desk.close());

    const server = await startNodeServer({
      desk: fx.desk,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
    });
    cleanups.push(() => server.close());

    const client = new Client({ name: "acl-mcp-test", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${fx.restrictedToken}` } },
    });
    await client.connect(transport);
    cleanups.push(() => client.close());

    // hidden = nonexistent: MCP orient
    const orient = await callOk(client, "orient");
    expect(orient.sections.map((s) => s.path)).not.toContain("finance");
    expect(orient.my_open_tasks.map((t) => t.id)).not.toContain(fx.hiddenTaskId);
    expect(orient.recent_changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);

    // hidden = nonexistent: MCP search (current & as_of, term & under filter)
    for (const extra of [{}, { as_of: fx.asOfTag }]) {
      const hiddenSearch = await callOk(client, "search", {
        query: "ambervault999",
        ...extra,
      });
      const ghostSearch = await callOk(client, "search", {
        query: "xylophoneghost000",
        ...extra,
      });
      expect(hiddenSearch).toEqual(ghostSearch);
      expect(hiddenSearch.hits).toEqual([]);

      const underHiddenSearch = await callOk(client, "search", {
        query: "quartz-shared-token",
        under: "finance",
        ...extra,
      });
      const underGhostSearch = await callOk(client, "search", {
        query: "quartz-shared-token",
        under: "nonexistent",
        ...extra,
      });
      expect(underHiddenSearch).toEqual(underGhostSearch);
      expect(underHiddenSearch.hits).toEqual([]);
    }

    // hidden = nonexistent: MCP read (current & as_of, with_backlinks)
    for (const extra of [{}, { as_of: fx.asOfTag }]) {
      const rHidden = (await callOk(client, "read", {
        ids: ["company/pricing", "finance/budget", fx.hiddenTaskId],
        with_backlinks: true,
        ...extra,
      })) as ReadResult;
      const rGhost = (await callOk(client, "read", {
        ids: ["company/pricing", "finance/nonexistent", "tasks/t-aaaaaa"],
        with_backlinks: true,
        ...extra,
      })) as ReadResult;
      expect(rHidden.missing).toEqual(["finance/budget", fx.hiddenTaskId]);
      expect(rGhost.missing).toEqual(["finance/nonexistent", "tasks/t-aaaaaa"]);
      expect(rHidden.concepts).toEqual(rGhost.concepts);
      expect(rHidden.concepts[0]?.backlinks).not.toContain("finance/budget");
    }

    // hidden = nonexistent: MCP concept_list
    const conceptsRes = await callOk(client, "concept_list");
    expect(conceptsRes.concepts.map((c) => c.id)).not.toContain("finance/budget");
    expect(conceptsRes.concepts.map((c) => c.id)).not.toContain(fx.hiddenTaskId);
    const mcpListUnderHidden = await callOk(client, "concept_list", { under: "finance" });
    const mcpListUnderGhost = await callOk(client, "concept_list", { under: "nonexistent" });
    expect(mcpListUnderHidden).toEqual(mcpListUnderGhost);
    expect(mcpListUnderHidden.concepts).toEqual([]);

    // hidden = nonexistent: MCP project_list
    const projectsRes = await callOk(client, "project_list");
    expect(projectsRes.projects.map((p) => p.id)).toEqual(["projects/public-proj"]);
    expect(projectsRes.projects[0]?.task_counts.total).toBe(4);

    // hidden = nonexistent: MCP task_list (all, project=, parent=, blocks=)
    const tasksRes = await callOk(client, "task_list");
    expect(tasksRes.tasks.map((t) => t.id)).not.toContain(fx.hiddenTaskId);
    expect(tasksRes.tasks.map((t) => t.id)).not.toContain(fx.hiddenIndividualTaskId);
    expect(await callOk(client, "task_list", { project: "projects/secret-proj" })).toEqual(
      await callOk(client, "task_list", { project: "projects/nonexistent" }),
    );
    expect(await callOk(client, "task_list", { parent: fx.hiddenTaskId })).toEqual(
      await callOk(client, "task_list", { parent: "tasks/t-aaaaaa" }),
    );
    expect(await callOk(client, "task_list", { blocks: fx.hiddenTaskId })).toEqual(
      await callOk(client, "task_list", { blocks: "tasks/t-aaaaaa" }),
    );

    // hidden = nonexistent: MCP inbox
    const inboxRes = await callOk(client, "inbox", { since: 0 });
    expect(inboxRes.events.map((e) => e.concept_id)).not.toContain(fx.hiddenTaskId);

    // hidden = nonexistent: MCP history & diff
    const hHidden = await callErr(client, "history", { id: "finance/budget" });
    const hGhost = await callErr(client, "history", { id: "finance/nonexistent" });
    expect(normalizeIdInError(hHidden, "finance/budget")).toEqual(
      normalizeIdInError(hGhost, "finance/nonexistent"),
    );

    const dHidden = await callErr(client, "diff", { id: fx.hiddenTaskId, from: 1, to: 2 });
    const dGhost = await callErr(client, "diff", { id: "tasks/t-aaaaaa", from: 1, to: 2 });
    expect(normalizeIdInError(dHidden, fx.hiddenTaskId)).toEqual(
      normalizeIdInError(dGhost, "tasks/t-aaaaaa"),
    );

    // hidden = nonexistent: MCP changes
    const changesRes = await callOk(client, "changes", { limit: 200 });
    expect(changesRes.changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);
    const mixed = changesRes.changes.find((c) => c.id === fx.mixedChangeId);
    expect(mixed?.message).not.toContain("mixed-secret-batch-msg");

    // hidden = nonexistent: MCP events (all, concept_id, kind+concept_id)
    const eventsRes = await callOk(client, "events", { limit: 200 });
    expect(JSON.stringify(eventsRes)).not.toContain("finance/budget");
    expect(JSON.stringify(eventsRes)).not.toContain(fx.hiddenTaskId);
    expect(
      await callOk(client, "events", { kind: "concept.written", concept_id: "finance/budget" }),
    ).toEqual(
      await callOk(client, "events", {
        kind: "concept.written",
        concept_id: "finance/nonexistent",
      }),
    );
    expect(await callOk(client, "events", { concept_id: fx.hiddenTaskId })).toEqual(
      await callOk(client, "events", { concept_id: "tasks/t-aaaaaa" }),
    );

    // hidden = nonexistent: MCP export (current & as_of)
    for (const extra of [{}, { as_of: fx.asOfTag }]) {
      const expRes = await callOk(client, "export", extra);
      const files = extractTarGzEntries(Buffer.from(expRes.data, "base64"));
      expect(files.has("company/pricing.md")).toBe(true);
      expect(files.has("finance/budget.md")).toBe(false);
      expect(files.has(`${fx.hiddenTaskId}.md`)).toBe(false);
    }

    // hidden = nonexistent: MCP scratch (task scope get/set/list/delete)
    const scGetHidden = await callErr(client, "scratch", {
      op: "get",
      key: "pre_acl_note",
      task: fx.hiddenTaskId,
    });
    const scGetGhost = await callErr(client, "scratch", {
      op: "get",
      key: "pre_acl_note",
      task: "tasks/t-aaaaaa",
    });
    expect(normalizeIdInError(scGetHidden, fx.hiddenTaskId)).toEqual(
      normalizeIdInError(scGetGhost, "tasks/t-aaaaaa"),
    );
    const scSetHidden = await callErr(client, "scratch", {
      op: "set",
      key: "k",
      value: 1,
      task: fx.hiddenTaskId,
    });
    const scSetGhost = await callErr(client, "scratch", {
      op: "set",
      key: "k",
      value: 1,
      task: "tasks/t-aaaaaa",
    });
    expect(normalizeIdInError(scSetHidden, fx.hiddenTaskId)).toEqual(
      normalizeIdInError(scSetGhost, "tasks/t-aaaaaa"),
    );
    const scListHidden = await callOk(client, "scratch", {
      op: "list",
      task: fx.hiddenTaskId,
    });
    const scListGhost = await callOk(client, "scratch", {
      op: "list",
      task: "tasks/t-aaaaaa",
    });
    expect(scListHidden).toEqual(scListGhost);
    expect(scListHidden.keys).toEqual([]);

    // task_claim returned context
    const claimRes = await callOk(client, "task_claim", { id: fx.visibleClaimTaskId });
    expect(claimRes.task.links).toEqual(["company/pricing"]);
    expect(claimRes.context.map((c) => c.id)).toEqual(["company/pricing"]);
  });

  it("filters BEFORE limit and pagination cursors for search, concept_list, task_list, changes, and events", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    const agent = await desk.actors.addActor("agent:limited", {
      name: "Limited",
      withToken: true,
    });
    const tok = requireToken(agent);

    // Create 4 older visible concepts + 10 newer hidden concepts (all matching search term "cobalt-needle")
    // Hidden concepts have the term in title AND body so they outrank visible concepts in BM25!
    await desk.projects.projectCreate("human:owner", {
      slug: "hidden-proj",
      title: "Hidden Project",
      goal: "Hidden",
    });
    clock.advance(1000);

    // Older hidden change at the very bottom (to verify next_cursor becomes undefined when only hidden changes remain)
    await desk.changes.write("human:owner", {
      id: "finance/oldest-hidden",
      type: "Note",
      title: "cobalt-needle oldest",
      body: "cobalt-needle hidden bottom",
      log: "oldest hidden",
    });
    clock.advance(1000);

    const visibleIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const id = `notes/vis-${i}`;
      visibleIds.push(id);
      await desk.changes.write("human:owner", {
        id,
        type: "Note",
        title: `Visible Note ${i}`,
        body: `Body containing cobalt-needle item ${i}.`,
        log: `write visible ${i}`,
      });
      clock.advance(1000);
    }

    // 4 visible lower-priority tasks
    const visibleTaskIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const t = await desk.tasks.taskCreate("human:owner", {
        title: `Visible Task ${i}`,
        body: "Visible task body",
        priority: 3,
      });
      visibleTaskIds.push(t.id);
      clock.advance(1000);
    }

    // 6 higher-priority hidden tasks (under hidden project)
    for (let i = 1; i <= 6; i++) {
      await desk.tasks.taskCreate("human:owner", {
        title: `Hidden Urgent Task ${i}`,
        body: "Hidden urgent body",
        project: "projects/hidden-proj",
        priority: 0,
      });
      clock.advance(1000);
    }

    // 10 newer hidden concepts (higher BM25 & newer updated_at & newer changes & newer events!)
    for (let i = 1; i <= 10; i++) {
      await desk.changes.write("human:owner", {
        id: `finance/hid-${i}`,
        type: "Note",
        title: `cobalt-needle cobalt-needle Hidden ${i}`,
        body: `cobalt-needle cobalt-needle hidden body ${i}`,
        log: `write hidden ${i}`,
      });
      clock.advance(1000);
    }

    await desk.acl.set("agent:limited", "", "write");
    await desk.acl.set("agent:limited", "finance/", "none");
    await desk.acl.set("agent:limited", "projects/hidden-proj", "none");

    const app = createApp({ desk, authMode: "token" });

    // 1. search limit=3 returns 3 visible hits (not 0 despite 10 higher-scoring hidden hits!)
    // Deferred to #63 (PostgreSQL FTS)
    if (!IS_POSTGRES_TEST) {
      const searchRes = (await (
        await req(app, "GET", "/api/v1/search?q=cobalt-needle&limit=3", { token: tok })
      ).json()) as SearchResult;
      expect(searchRes.hits).toHaveLength(3);
      for (const hit of searchRes.hits) {
        expect(visibleIds).toContain(hit.id);
      }
    }

    // 2. concept_list limit=3 returns 3 visible concepts (not 0 despite 10 newer hidden concepts!)
    const listRes = (await (
      await req(app, "GET", "/api/v1/concepts?limit=3", { token: tok })
    ).json()) as { concepts: ConceptListItem[] };
    expect(listRes.concepts).toHaveLength(3);
    for (const c of listRes.concepts) {
      expect(c.id.startsWith("finance/")).toBe(false);
      expect(c.id).not.toBe("projects/hidden-proj");
    }

    // 3. task_list limit=2 returns 2 visible tasks (not 0 despite 6 higher-priority hidden tasks!)
    const taskListRes = (await (
      await req(app, "GET", "/api/v1/tasks?limit=2", { token: tok })
    ).json()) as { tasks: TaskListItem[] };
    expect(taskListRes.tasks).toHaveLength(2);
    for (const t of taskListRes.tasks) {
      expect(visibleTaskIds).toContain(t.id);
    }

    // 4. changes pagination: 8 visible changes (4 notes + 4 tasks), with 10 hidden above and 2 hidden below
    const page1 = (await (
      await req(app, "GET", "/api/v1/changes?limit=3", { token: tok })
    ).json()) as { changes: ChangeSummary[]; next_cursor?: string };
    expect(page1.changes).toHaveLength(3);
    expect(page1.next_cursor).toBe(page1.changes[2]?.id);

    const page2 = (await (
      await req(app, "GET", `/api/v1/changes?limit=3&before=${page1.next_cursor}`, { token: tok })
    ).json()) as { changes: ChangeSummary[]; next_cursor?: string };
    expect(page2.changes).toHaveLength(3);
    expect(page2.next_cursor).toBe(page2.changes[2]?.id);

    const page3 = (await (
      await req(app, "GET", `/api/v1/changes?limit=3&before=${page2.next_cursor}`, { token: tok })
    ).json()) as { changes: ChangeSummary[]; next_cursor?: string };
    expect(page3.changes).toHaveLength(2);
    // Even though 2 older hidden changes exist below page 3, next_cursor MUST be undefined!
    expect(page3.next_cursor).toBeUndefined();

    // 5. events limit=3 returns 3 visible events (not 0 despite 10 newer hidden events!)
    const eventsRes = (await (
      await req(app, "GET", "/api/v1/events?limit=3", { token: tok })
    ).json()) as { events: EventItem[] };
    expect(eventsRes.events).toHaveLength(3);
    for (const e of eventsRes.events) {
      expect(e.concept_id?.startsWith("finance/")).not.toBe(true);
    }
  });

  it("preserves byte-for-byte responses for no-ACL actors and local-mode requests without tokens (D1)", async () => {
    const clock = createFakeClock("2026-12-16T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    const restricted = await desk.actors.addActor("agent:restricted", {
      name: "Restricted",
      withToken: true,
    });
    const unrestricted = await desk.actors.addActor("agent:unrestricted", {
      name: "Unrestricted",
      withToken: true,
    });

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Goal",
    });
    clock.advance(1000);
    await desk.changes.write("human:owner", {
      id: "company/doc",
      type: "Note",
      title: "Company Doc",
      body: "Links [Budget](../finance/budget.md) shared-fastpath-term.",
      log: "write company doc",
    });
    clock.advance(1000);
    await desk.changes.write("human:owner", {
      id: "finance/budget",
      type: "Plan",
      title: "Budget",
      body: "Private shared-fastpath-term linking [Doc](../company/doc.md).",
      log: "write budget",
    });
    clock.advance(1000);
    const task = await desk.tasks.taskCreate("human:owner", {
      title: "Secret Task",
      body: "In secret project",
      project: "projects/secret-proj",
      assignee: "agent:restricted",
    });

    const tokenApp = createApp({ desk, authMode: "token" });
    const localApp = createApp({ desk, authMode: "local" });

    const snapshotAll = async (
      app: ReturnType<typeof createApp>,
      auth: { token?: string; actor?: string },
    ) => ({
      orient: await (await req(app, "GET", "/api/v1/orient", auth)).json(),
      search: await (await req(app, "GET", "/api/v1/search?q=shared-fastpath-term", auth)).json(),
      concepts: await (await req(app, "GET", "/api/v1/concepts", auth)).json(),
      doc: await (
        await req(app, "GET", "/api/v1/concepts/company/doc?with_backlinks=true", auth)
      ).json(),
      budget: await (await req(app, "GET", "/api/v1/concepts/finance/budget", auth)).json(),
      projects: await (await req(app, "GET", "/api/v1/projects", auth)).json(),
      tasks: await (await req(app, "GET", "/api/v1/tasks", auth)).json(),
      inbox: await (await req(app, "GET", "/api/v1/inbox?since=0", auth)).json(),
      changes: await (await req(app, "GET", "/api/v1/changes", auth)).json(),
      events: await (await req(app, "GET", "/api/v1/events", auth)).json(),
      graph: await (await req(app, "GET", "/api/v1/graph", auth)).json(),
      history: await (
        await req(app, "GET", "/api/v1/concepts/finance/budget/history", auth)
      ).json(),
    });

    // Capture baseline BEFORE any ACL rules exist
    const restrictedToken = requireToken(restricted);
    const unrestrictedToken = requireToken(unrestricted);
    const unrestrictedBefore = await snapshotAll(tokenApp, { token: unrestrictedToken });
    const localRestrictedBefore = await snapshotAll(localApp, { actor: "agent:restricted" });

    // Now add restrictive ACL rules ONLY for agent:restricted
    await desk.acl.set("agent:restricted", "", "write");
    await desk.acl.set("agent:restricted", "finance/", "none");
    await desk.acl.set("agent:restricted", "projects/secret-proj", "none");

    // 1. Unrestricted actor (no ACL rules) sees byte-for-byte identical responses
    const unrestrictedAfter = await snapshotAll(tokenApp, { token: unrestrictedToken });
    expect(unrestrictedAfter).toEqual(unrestrictedBefore);

    // 2. Local mode WITHOUT token for agent:restricted (X-Loredesk-Actor) bypasses ACL (D1)
    const localRestrictedAfter = await snapshotAll(localApp, { actor: "agent:restricted" });
    expect(localRestrictedAfter).toEqual(localRestrictedBefore);

    // 3. Local mode WITH Bearer token for agent:restricted DOES enforce ACL (D1)
    const localWithTokenBudget = await req(localApp, "GET", "/api/v1/concepts/finance/budget", {
      token: restrictedToken,
    });
    expect(localWithTokenBudget.status).toBe(404);
    const localWithTokenTask = await req(localApp, "GET", `/api/v1/concepts/${task.id}`, {
      token: restrictedToken,
    });
    expect(localWithTokenTask.status).toBe(404);

    // 4. public-read mode: Bearer token enforces ACL (D1), anonymous still unaffected by actor ACL (D6)
    const publicApp = createApp({ desk, authMode: "public-read" });
    const pubWithToken = await req(publicApp, "GET", "/api/v1/concepts/finance/budget", {
      token: restrictedToken,
    });
    expect(pubWithToken.status).toBe(404);
    const pubAnon = await req(publicApp, "GET", "/api/v1/concepts/finance/budget");
    expect(pubAnon.status).toBe(200);
  });

  it("strips hidden task ids from event payloads, inbox summaries, task filters, and hides deleted hidden-project tasks", async () => {
    const clock = createFakeClock("2026-12-16T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    const restricted = await desk.actors.addActor("agent:restricted", {
      name: "Restricted",
      withToken: true,
    });
    const tok = requireToken(restricted);

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden",
    });
    clock.advance(1000);

    // Visible waiting task, blocked by an individually hidden blocker task
    const waitingTask = await desk.tasks.taskCreate("human:owner", {
      title: "Waiting Visible Task",
      body: "Waiting for answer",
      assignee: "agent:restricted",
    });
    clock.advance(1000);

    const hiddenBlocker = await desk.tasks.taskCreate("human:owner", {
      title: "Secret Blocker Task",
      body: "Blocks visible task",
      blocks: waitingTask.id,
      project: "projects/secret-proj",
    });
    clock.advance(1000);

    // Finish the hidden blocker -> emits task.unblocked on waitingTask with payload.by = hiddenBlocker.id
    await desk.tasks.taskClaim("human:owner", { id: hiddenBlocker.id });
    await desk.tasks.taskUpdate("human:owner", {
      id: hiddenBlocker.id,
      state: "done",
      result: "Secret answer",
    });
    clock.advance(1000);

    // Create a hidden-project task, then delete it (tombstone) so it is no longer in `tasks` table
    const deletedSecretTask = await desk.tasks.taskCreate("human:owner", {
      title: "Ephemeral Secret Task",
      body: "Will be deleted",
      project: "projects/secret-proj",
    });
    clock.advance(1000);
    await desk.changes.delete("human:owner", {
      id: deletedSecretTask.id,
      log: "delete secret task",
    });
    clock.advance(1000);

    // Apply ACL hiding projects/secret-proj
    await desk.acl.set("agent:restricted", "", "write");
    await desk.acl.set("agent:restricted", "projects/secret-proj", "none");

    const app = createApp({ desk, authMode: "token" });

    // Events on waitingTask exist, but `by` referencing hiddenBlocker.id is stripped
    const waitingEvents = (
      (await (
        await req(app, "GET", `/api/v1/events?concept_id=${encodeURIComponent(waitingTask.id)}`, {
          token: tok,
        })
      ).json()) as { events: EventItem[] }
    ).events;
    const blockedEv = waitingEvents.find((e) => e.kind === "task.blocked");
    const unblockedEv = waitingEvents.find((e) => e.kind === "task.unblocked");
    expect(blockedEv).toBeDefined();
    expect(unblockedEv).toBeDefined();
    expect(blockedEv?.payload.by).toBeUndefined();
    expect(unblockedEv?.payload.by).toBeUndefined();
    expect(JSON.stringify(waitingEvents)).not.toContain(hiddenBlocker.id);

    // Inbox summaries for waitingTask must not mention hiddenBlocker.id
    const inboxRes = (await (
      await req(app, "GET", "/api/v1/inbox?since=0", { token: tok })
    ).json()) as InboxResult;
    expect(JSON.stringify(inboxRes)).not.toContain(hiddenBlocker.id);
    expect(JSON.stringify(inboxRes)).not.toContain(deletedSecretTask.id);

    // task_list filtered by parent=<hidden> or blocks=<hidden> returns [] identical to nonexistent
    const byHiddenParent = await (
      await req(app, "GET", `/api/v1/tasks?parent=${encodeURIComponent(hiddenBlocker.id)}`, {
        token: tok,
      })
    ).json();
    const byGhostParent = await (
      await req(app, "GET", "/api/v1/tasks?parent=tasks%2Ft-aaaaaa", { token: tok })
    ).json();
    expect(byHiddenParent).toEqual(byGhostParent);
    expect(byHiddenParent).toEqual({ tasks: [] });

    const byHiddenBlocks = await (
      await req(app, "GET", `/api/v1/tasks?blocks=${encodeURIComponent(hiddenBlocker.id)}`, {
        token: tok,
      })
    ).json();
    const byGhostBlocks = await (
      await req(app, "GET", "/api/v1/tasks?blocks=tasks%2Ft-aaaaaa", { token: tok })
    ).json();
    expect(byHiddenBlocks).toEqual(byGhostBlocks);
    expect(byHiddenBlocks).toEqual({ tasks: [] });

    // Deleted hidden-project task still behaves identically to nonexistent in history, diff, events, changes
    const delHist = await req(app, "GET", `/api/v1/concepts/${deletedSecretTask.id}/history`, {
      token: tok,
    });
    const ghostHist = await req(app, "GET", "/api/v1/concepts/tasks/t-aaaaaa/history", {
      token: tok,
    });
    expect(delHist.status).toBe(404);
    expect(normalizeIdInError(await delHist.json(), deletedSecretTask.id)).toEqual(
      normalizeIdInError(await ghostHist.json(), "tasks/t-aaaaaa"),
    );

    const delDiff = await req(
      app,
      "GET",
      `/api/v1/concepts/${deletedSecretTask.id}/diff?from=1&to=2`,
      { token: tok },
    );
    const ghostDiff = await req(app, "GET", "/api/v1/concepts/tasks/t-aaaaaa/diff?from=1&to=2", {
      token: tok,
    });
    expect(delDiff.status).toBe(404);
    expect(normalizeIdInError(await delDiff.json(), deletedSecretTask.id)).toEqual(
      normalizeIdInError(await ghostDiff.json(), "tasks/t-aaaaaa"),
    );

    const allEventsText = await (
      await req(app, "GET", "/api/v1/events?limit=200", { token: tok })
    ).text();
    expect(allEventsText).not.toContain(deletedSecretTask.id);
    expect(allEventsText).not.toContain(hiddenBlocker.id);

    const allChangesText = await (
      await req(app, "GET", "/api/v1/changes?limit=200", { token: tok })
    ).text();
    expect(allChangesText).not.toContain("delete secret task");
    expect(allChangesText).not.toContain("Ephemeral Secret Task");
  });

  it("enforces D3/D4 write ACL on all REST and MCP write paths (hidden === nonexistent, read-only => FORBIDDEN)", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const owner = await desk.actors.addActor("human:owner", { withToken: true });
    const restricted = await desk.actors.addActor("agent:restricted", { withToken: true });
    const tasksHiddenActor = await desk.actors.addActor("agent:no-tasks", { withToken: true });
    const tasksReadActor = await desk.actors.addActor("agent:ro-tasks", { withToken: true });
    const humanRestricted = await desk.actors.addActor("human:limited", { withToken: true });
    const unrestricted = await desk.actors.addActor("agent:unrestricted", { withToken: true });

    const tok = requireToken(restricted);
    const noTasksTok = requireToken(tasksHiddenActor);
    const roTasksTok = requireToken(tasksReadActor);
    const humanTok = requireToken(humanRestricted);
    const openTok = requireToken(unrestricted);

    // Seed concepts: writable (notes/), read-only (readonly/), hidden (finance/)
    await desk.changes.write("human:owner", {
      id: "notes/writable",
      type: "Note",
      title: "Writable Note",
      body: "Initial writable body",
      log: "create writable",
    });
    const roWrite = await desk.changes.write("human:owner", {
      id: "readonly/policy",
      type: "Policy",
      title: "Readonly Policy",
      body: "Initial readonly body",
      log: "create readonly",
    });
    const hiddenWrite = await desk.changes.write("human:owner", {
      id: "finance/budget",
      type: "Note",
      title: "Secret Budget",
      body: "Confidential Q4 numbers",
      log: "create secret budget",
    });
    // Multi-concept change touching one writable + one hidden concept
    const mixedChange = await desk.changes.writeBatch(
      "human:owner",
      [
        {
          id: "notes/writable",
          type: "Note",
          title: "Writable Note",
          body: "Updated in mixed change",
          expected_version: 1,
        },
        {
          id: "finance/budget",
          type: "Note",
          title: "Secret Budget",
          body: "Updated secret in mixed change",
          expected_version: 1,
        },
      ],
      { log: "mixed batch" },
    );
    // Single-concept change on readonly/policy for revert => FORBIDDEN
    const roChange2 = await desk.changes.write("human:owner", {
      id: "readonly/policy",
      type: "Policy",
      title: "Readonly Policy",
      body: "Updated readonly body",
      expected_version: roWrite.version,
      log: "update readonly",
    });

    // Projects: writable, read-only, hidden
    await desk.projects.projectCreate("human:owner", {
      slug: "public-proj",
      title: "Public Project",
      goal: "Visible & writable",
      kinds: ["epic", "task"],
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "ro-proj",
      title: "Readonly Project",
      goal: "Visible but read-only",
      kinds: ["epic", "task"],
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden project",
      kinds: ["epic", "task"],
    });

    // Tasks across all visibility/writability buckets:
    // - hiddenProjTask: priority 0 (highest in queue!), claimed by human:owner (so LEASE_HELD would trigger if ACL ran late)
    const hiddenProjTask = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden Project Task",
      body: "Secret task",
      project: "projects/secret-proj",
      kind: "epic",
      priority: 0,
    });
    await desk.tasks.taskClaim("human:owner", { id: hiddenProjTask.id });

    // - hiddenProjOpenTask: priority 0, open & ready (claim-next MUST skip it!)
    const hiddenProjOpenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden Project Open Task",
      body: "Open secret task",
      project: "projects/secret-proj",
      priority: 0,
    });

    // - roProjTask: priority 0, open & ready (claim-next MUST skip it; specific claim/update => FORBIDDEN!)
    const roProjTask = await desk.tasks.taskCreate("human:owner", {
      title: "Readonly Project Task",
      body: "Read-only task",
      project: "projects/ro-proj",
      priority: 0,
    });

    // - roProjClaimedTask: claimed by human:owner so we verify FORBIDDEN beats LEASE_HELD
    const roProjClaimedTask = await desk.tasks.taskCreate("human:owner", {
      title: "Readonly Project Claimed Task",
      body: "Claimed read-only task",
      project: "projects/ro-proj",
      priority: 1,
    });
    await desk.tasks.taskClaim("human:owner", { id: roProjClaimedTask.id });

    // - publicTask: priority 2, open & ready (claim-next MUST land on this!)
    const publicTask = await desk.tasks.taskCreate("human:owner", {
      title: "Public Task",
      body: "Writable task",
      project: "projects/public-proj",
      priority: 2,
    });

    // - visibleBlocker blocking hiddenProjOpenTask -> finishing visibleBlocker must NOT return unblocked_parent=hiddenProjOpenTask
    const visibleBlocker = await desk.tasks.taskCreate("human:owner", {
      title: "Visible Blocker",
      body: "Blocks a hidden task",
      project: "projects/public-proj",
      blocks: hiddenProjOpenTask.id,
      priority: 3,
    });

    // Set ACL rules:
    // restricted: finance/ none, projects/secret-proj none, readonly/ read, projects/ro-proj read
    await desk.acl.set("agent:restricted", "finance/", "none");
    await desk.acl.set("agent:restricted", "projects/secret-proj", "none");
    await desk.acl.set("agent:restricted", "readonly/", "read");
    await desk.acl.set("agent:restricted", "projects/ro-proj", "read");

    await desk.acl.set("agent:no-tasks", "tasks/", "none");
    await desk.acl.set("agent:ro-tasks", "tasks/", "read");
    await desk.acl.set("human:limited", "finance/", "none");
    await desk.acl.set("human:limited", "readonly/", "read");

    const srv = await startNodeServer({ desk, authMode: "token", host: "127.0.0.1", port: 0 });
    cleanups.push(() => srv.close());
    const app = createApp({ desk, authMode: "token" });

    const mcpTransport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tok}` } },
    });
    const mcp = new Client({ name: "acl-write-test", version: "0.0.1" });
    await mcp.connect(mcpTransport);
    cleanups.push(() => mcp.close());

    // --- 1. write (create & update) ---
    // 1a. Create on existing hidden id => NOT_FOUND (never VERSION_CONFLICT), identical to nonexistent under hidden prefix
    const restCreateHidden = await req(app, "PUT", "/api/v1/concepts/finance/budget", {
      token: tok,
      body: { type: "Note", body: "Attempt overwrite" },
    });
    const restCreateHiddenGhost = await req(app, "PUT", "/api/v1/concepts/finance/nonexistent", {
      token: tok,
      body: { type: "Note", body: "Attempt create under none" },
    });
    expect(restCreateHidden.status).toBe(404);
    expect(restCreateHiddenGhost.status).toBe(404);
    const restCreateHiddenBody = await parseErr(restCreateHidden);
    expect(restCreateHiddenBody.error.code).toBe("NOT_FOUND");
    expect(normalizeIdInError(restCreateHiddenBody, "finance/budget")).toEqual(
      normalizeIdInError(await parseErr(restCreateHiddenGhost), "finance/nonexistent"),
    );

    const mcpCreateHidden = await callErr(mcp, "write", {
      id: "finance/budget",
      type: "Note",
      body: "Attempt overwrite",
    });
    const mcpCreateHiddenGhost = await callErr(mcp, "write", {
      id: "finance/nonexistent",
      type: "Note",
      body: "Attempt create under none",
    });
    expect(mcpCreateHidden.error.code).toBe("NOT_FOUND");
    expect(normalizeIdInError(mcpCreateHidden, "finance/budget")).toEqual(
      normalizeIdInError(mcpCreateHiddenGhost, "finance/nonexistent"),
    );

    // 1b. Update with expected_version on existing hidden id => identical to nonexistent id (VERSION_CONFLICT, current_version: null)
    const restUpdHidden = await req(app, "PUT", "/api/v1/concepts/finance/budget", {
      token: tok,
      body: { type: "Note", body: "Attempt update", expected_version: 99 },
    });
    const restUpdGhost = await req(app, "PUT", "/api/v1/concepts/notes/nonexistent", {
      token: tok,
      body: { type: "Note", body: "Attempt update", expected_version: 99 },
    });
    expect(restUpdHidden.status).toBe(restUpdGhost.status);
    expect(restUpdHidden.status).toBe(409);
    const restUpdHiddenJson = await parseErr(restUpdHidden);
    expect(restUpdHiddenJson.error.details).toEqual({
      id: "finance/budget",
      current_version: null,
    });
    expect(normalizeIdInError(restUpdHiddenJson, "finance/budget")).toEqual(
      normalizeIdInError(await parseErr(restUpdGhost), "notes/nonexistent"),
    );

    // 1c. Create/update on hidden D3 task concept id via write (F1 + D4):
    // tasks/ is writable, so creating without expected_version returns INVALID_INPUT identically to a free tasks/ id.
    const restCreateHiddenTask = await req(app, "PUT", `/api/v1/concepts/${hiddenProjTask.id}`, {
      token: tok,
      body: { type: "Task", body: "Attempt create" },
    });
    const restCreateFreeTask = await req(app, "PUT", "/api/v1/concepts/tasks/t-free99", {
      token: tok,
      body: { type: "Task", body: "Attempt create" },
    });
    expect(restCreateHiddenTask.status).toBe(400);
    expect(restCreateFreeTask.status).toBe(400);
    const restCreateHiddenTaskErr = await parseErr(restCreateHiddenTask);
    const restCreateFreeTaskErr = await parseErr(restCreateFreeTask);
    expect(restCreateHiddenTaskErr.error.code).toBe("INVALID_INPUT");
    expect(normalizeIdInError(restCreateHiddenTaskErr, hiddenProjTask.id)).toEqual(
      normalizeIdInError(restCreateFreeTaskErr, "tasks/t-free99"),
    );

    const restUpdHiddenTask = await req(app, "PUT", `/api/v1/concepts/${hiddenProjTask.id}`, {
      token: tok,
      body: { type: "Task", body: "Attempt update", expected_version: 1 },
    });
    const restUpdGhostTask = await req(app, "PUT", "/api/v1/concepts/tasks/t-aaaaaa", {
      token: tok,
      body: { type: "Task", body: "Attempt update", expected_version: 1 },
    });
    expect(restUpdHiddenTask.status).toBe(restUpdGhostTask.status);
    expect(normalizeIdInError(await parseErr(restUpdHiddenTask), hiddenProjTask.id)).toEqual(
      normalizeIdInError(await parseErr(restUpdGhostTask), "tasks/t-aaaaaa"),
    );

    // 1d. Write on read-only prefix & D3 read-only task => FORBIDDEN (BEFORE VERSION_CONFLICT!)
    const restRoCreate = await req(app, "PUT", "/api/v1/concepts/readonly/new-doc", {
      token: tok,
      body: { type: "Note", body: "Denied create" },
    });
    expect(restRoCreate.status).toBe(403);
    expect((await parseErr(restRoCreate)).error.code).toBe("FORBIDDEN");

    const restRoStale = await req(app, "PUT", "/api/v1/concepts/readonly/policy", {
      token: tok,
      body: { type: "Policy", body: "Denied stale update", expected_version: 999 },
    });
    expect(restRoStale.status).toBe(403);
    expect((await parseErr(restRoStale)).error.code).toBe("FORBIDDEN");

    const restRoTaskWrite = await req(app, "PUT", `/api/v1/concepts/${roProjTask.id}`, {
      token: tok,
      body: { type: "Task", body: "Denied task write", expected_version: 999 },
    });
    expect(restRoTaskWrite.status).toBe(403);
    expect((await parseErr(restRoTaskWrite)).error.code).toBe("FORBIDDEN");

    const mcpRoUpdate = await callErr(mcp, "write", {
      id: "readonly/policy",
      type: "Policy",
      body: "Denied",
      expected_version: 999,
    });
    expect(mcpRoUpdate.error.code).toBe("FORBIDDEN");

    // 1e. Writing content linking to a hidden id is allowed; broken_links & subsequent read treat it identically to a nonexistent id
    const writeLinkHidden = await callOk(mcp, "write", {
      id: "notes/links-to-hidden-write",
      type: "Note",
      body: "See [Secret](../finance/budget.md) and [Writable](./writable.md).",
    });
    const writeLinkGhost = await callOk(mcp, "write", {
      id: "notes/links-to-ghost-write",
      type: "Note",
      body: "See [Ghost](../finance/nonexistent.md) and [Writable](./writable.md).",
    });
    expect(writeLinkHidden.broken_links).toEqual(["finance/budget"]);
    expect(writeLinkGhost.broken_links).toEqual(["finance/nonexistent"]);

    const readLinkHidden = await callOk(mcp, "read", { ids: ["notes/links-to-hidden-write"] });
    const readLinkGhost = await callOk(mcp, "read", { ids: ["notes/links-to-ghost-write"] });
    expect(readLinkHidden.concepts[0]?.links).toEqual(["notes/writable"]);
    expect(readLinkHidden.concepts[0]?.links).toEqual(readLinkGhost.concepts[0]?.links);

    // 1f. Core delete: hidden => NOT_FOUND, read-only => FORBIDDEN (before VERSION_CONFLICT)
    const restrictedAcl = await desk.acl.viewFor("agent:restricted");
    await expect(
      desk.changes.delete(
        "agent:restricted",
        { id: "finance/budget", expected_version: 999 },
        { acl: restrictedAcl },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      desk.changes.delete(
        "agent:restricted",
        { id: hiddenProjTask.id, expected_version: 999 },
        { acl: restrictedAcl },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      desk.changes.delete(
        "agent:restricted",
        { id: "readonly/policy", expected_version: 999 },
        { acl: restrictedAcl },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      desk.changes.delete(
        "agent:restricted",
        { id: roProjTask.id, expected_version: 999 },
        { acl: restrictedAcl },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // --- 2. project_create ---
    const restProjHidden = await req(app, "POST", "/api/v1/projects", {
      token: tok,
      body: { slug: "secret-proj", title: "Dup", goal: "Should not reveal existence" },
    });
    expect(restProjHidden.status).toBe(404);
    expect((await parseErr(restProjHidden)).error.code).toBe("NOT_FOUND");

    const restProjRo = await req(app, "POST", "/api/v1/projects", {
      token: tok,
      body: { slug: "ro-proj", title: "RO", goal: "Should forbid before VERSION_CONFLICT" },
    });
    expect(restProjRo.status).toBe(403);
    expect((await parseErr(restProjRo)).error.code).toBe("FORBIDDEN");

    const mcpProjHidden = await callErr(mcp, "project_create", {
      slug: "secret-proj",
      title: "Dup",
      goal: "Hidden",
    });
    expect(mcpProjHidden.error.code).toBe("NOT_FOUND");
    const mcpProjRo = await callErr(mcp, "project_create", {
      slug: "ro-proj",
      title: "RO",
      goal: "RO",
    });
    expect(mcpProjRo.error.code).toBe("FORBIDDEN");

    // --- 3. task_create ---
    // 3a. Hidden project === nonexistent project
    const tcHiddenProj = await req(app, "POST", "/api/v1/tasks", {
      token: tok,
      body: { title: "T", body: "B", project: "projects/secret-proj" },
    });
    const tcGhostProj = await req(app, "POST", "/api/v1/tasks", {
      token: tok,
      body: { title: "T", body: "B", project: "projects/does-not-exist" },
    });
    expect(tcHiddenProj.status).toBe(tcGhostProj.status);
    expect(tcHiddenProj.status).toBe(404);
    expect(normalizeIdInError(await tcHiddenProj.json(), "projects/secret-proj")).toEqual(
      normalizeIdInError(await tcGhostProj.json(), "projects/does-not-exist"),
    );

    // 3b. Read-only project => FORBIDDEN (even with invalid kind)
    const tcRoProj = await req(app, "POST", "/api/v1/tasks", {
      token: tok,
      body: { title: "T", body: "B", project: "projects/ro-proj", kind: "bogus" },
    });
    expect(tcRoProj.status).toBe(403);
    expect((await parseErr(tcRoProj)).error.code).toBe("FORBIDDEN");

    // 3c. Hidden parent, depends_on, blocks === nonexistent task
    for (const [field, hiddenVal, ghostVal] of [
      ["parent", hiddenProjTask.id, "tasks/t-aaaaaa"],
      ["depends_on", [hiddenProjTask.id], ["tasks/t-aaaaaa"]],
      ["blocks", hiddenProjTask.id, "tasks/t-aaaaaa"],
    ] as const) {
      const rHidden = await req(app, "POST", "/api/v1/tasks", {
        token: tok,
        body: { title: "T", body: "B", project: "projects/public-proj", [field]: hiddenVal },
      });
      const rGhost = await req(app, "POST", "/api/v1/tasks", {
        token: tok,
        body: { title: "T", body: "B", project: "projects/public-proj", [field]: ghostVal },
      });
      expect(rHidden.status).toBe(rGhost.status);
      expect(rHidden.status).toBe(404);
      expect(normalizeIdInError(await rHidden.json(), hiddenProjTask.id)).toEqual(
        normalizeIdInError(await rGhost.json(), "tasks/t-aaaaaa"),
      );
    }

    // 3d. blocks targeting read-only claimed task => FORBIDDEN (before LEASE_HELD)
    const tcBlocksRo = await callErr(mcp, "task_create", {
      title: "T",
      body: "B",
      project: "projects/public-proj",
      blocks: roProjClaimedTask.id,
    });
    expect(tcBlocksRo.error.code).toBe("FORBIDDEN");

    // 3e. tasks/ = none => NOT_FOUND; tasks/ = read => FORBIDDEN
    const tcNoTasks = await req(app, "POST", "/api/v1/tasks", {
      token: noTasksTok,
      body: { title: "T", body: "B" },
    });
    expect(tcNoTasks.status).toBe(404);
    expect((await parseErr(tcNoTasks)).error.code).toBe("NOT_FOUND");

    const tcRoTasks = await req(app, "POST", "/api/v1/tasks", {
      token: roTasksTok,
      body: { title: "T", body: "B" },
    });
    expect(tcRoTasks.status).toBe(403);
    expect((await parseErr(tcRoTasks)).error.code).toBe("FORBIDDEN");

    // --- 4. task_claim ---
    // 4a. Specific hidden task (claimed by owner!) => NOT_FOUND identical to nonexistent (never LEASE_HELD)
    const claimHidden = await req(app, "POST", "/api/v1/tasks/claim", {
      token: tok,
      body: { id: hiddenProjTask.id },
    });
    const claimGhost = await req(app, "POST", "/api/v1/tasks/claim", {
      token: tok,
      body: { id: "tasks/t-aaaaaa" },
    });
    expect(claimHidden.status).toBe(claimGhost.status);
    expect(claimHidden.status).toBe(404);
    expect(normalizeIdInError(await claimHidden.json(), hiddenProjTask.id)).toEqual(
      normalizeIdInError(await claimGhost.json(), "tasks/t-aaaaaa"),
    );

    // 4b. Specific read-only task (claimed by owner!) => FORBIDDEN (before LEASE_HELD)
    const claimRo = await callErr(mcp, "task_claim", { id: roProjClaimedTask.id });
    expect(claimRo.error.code).toBe("FORBIDDEN");

    // 4c. Claim-next skips priority-0 hidden & read-only tasks and claims priority-2 publicTask
    const claimNext = await callOk(mcp, "task_claim", {});
    expect(claimNext.task.id).toBe(publicTask.id);

    // 4d. Claim-next filtered to hidden or read-only project => NOTHING_TO_CLAIM (identical to nonexistent project)
    const claimNextHiddenProj = await req(app, "POST", "/api/v1/tasks/claim", {
      token: tok,
      body: { project: "projects/secret-proj" },
    });
    const claimNextGhostProj = await req(app, "POST", "/api/v1/tasks/claim", {
      token: tok,
      body: { project: "projects/does-not-exist" },
    });
    expect(claimNextHiddenProj.status).toBe(claimNextGhostProj.status);
    expect(await claimNextHiddenProj.json()).toEqual(await claimNextGhostProj.json());

    // 4e. Actor with tasks/ = none or tasks/ = read gets NOTHING_TO_CLAIM on claim-next
    const claimNextNoTasks = await req(app, "POST", "/api/v1/tasks/claim", {
      token: noTasksTok,
      body: {},
    });
    expect((await parseErr(claimNextNoTasks)).error.code).toBe("NOTHING_TO_CLAIM");
    const claimNextRoTasks = await req(app, "POST", "/api/v1/tasks/claim", {
      token: roTasksTok,
      body: {},
    });
    expect((await parseErr(claimNextRoTasks)).error.code).toBe("NOTHING_TO_CLAIM");

    // --- 5. task_update ---
    // 5a. Hidden task (claimed by owner!) => NOT_FOUND identical to nonexistent (never LEASE_HELD / INVALID_TRANSITION)
    const updHidden = await req(app, "PATCH", `/api/v1/tasks/${hiddenProjTask.id}`, {
      token: tok,
      body: { state: "done", result: "nope" },
    });
    const updGhost = await req(app, "PATCH", "/api/v1/tasks/tasks/t-aaaaaa", {
      token: tok,
      body: { state: "done", result: "nope" },
    });
    expect(updHidden.status).toBe(updGhost.status);
    expect(updHidden.status).toBe(404);
    expect(normalizeIdInError(await updHidden.json(), hiddenProjTask.id)).toEqual(
      normalizeIdInError(await updGhost.json(), "tasks/t-aaaaaa"),
    );

    // 5b. Read-only project task (claimed by owner!) => FORBIDDEN (before LEASE_HELD / INVALID_TRANSITION)
    const updRo = await callErr(mcp, "task_update", {
      id: roProjClaimedTask.id,
      state: "done",
      result: "nope",
    });
    expect(updRo.error.code).toBe("FORBIDDEN");

    // 5c. Hidden parent & depends_on_add in task_update => NOT_FOUND identical to nonexistent
    const updHiddenParent = await req(app, "PATCH", `/api/v1/tasks/${publicTask.id}`, {
      token: tok,
      body: { parent: hiddenProjTask.id },
    });
    const updGhostParent = await req(app, "PATCH", `/api/v1/tasks/${publicTask.id}`, {
      token: tok,
      body: { parent: "tasks/t-aaaaaa" },
    });
    expect(updHiddenParent.status).toBe(updGhostParent.status);
    expect(normalizeIdInError(await updHiddenParent.json(), hiddenProjTask.id)).toEqual(
      normalizeIdInError(await updGhostParent.json(), "tasks/t-aaaaaa"),
    );

    const updHiddenDep = await callErr(mcp, "task_update", {
      id: publicTask.id,
      depends_on_add: [hiddenProjTask.id],
    });
    const updGhostDep = await callErr(mcp, "task_update", {
      id: publicTask.id,
      depends_on_add: ["tasks/t-aaaaaa"],
    });
    expect(normalizeIdInError(updHiddenDep, hiddenProjTask.id)).toEqual(
      normalizeIdInError(updGhostDep, "tasks/t-aaaaaa"),
    );

    // 5d. Finishing visibleBlocker unblocks hiddenProjOpenTask internally but omits unblocked_parent
    await callOk(mcp, "task_claim", { id: visibleBlocker.id });
    const doneVisibleBlocker = await callOk(mcp, "task_update", {
      id: visibleBlocker.id,
      state: "done",
      result: "Finished",
    });
    expect(doneVisibleBlocker.unblocked_parent).toBeUndefined();

    // --- 6. revert (c-<n> and <id>@<v>) ---
    // 6a. Single hidden change & multi-concept change touching a hidden concept => NOT_FOUND identical to nonexistent change
    for (const target of [hiddenWrite.change, mixedChange.change ?? "c-0"]) {
      const revHidden = await req(app, "POST", `/api/v1/changes/${target}/revert`, {
        token: tok,
        body: {},
      });
      const revGhost = await req(app, "POST", "/api/v1/changes/c-999999/revert", {
        token: tok,
        body: {},
      });
      expect(revHidden.status).toBe(revGhost.status);
      expect(revHidden.status).toBe(404);
      expect(normalizeIdInError(await revHidden.json(), target)).toEqual(
        normalizeIdInError(await revGhost.json(), "c-999999"),
      );
    }

    // 6b. <id>@<v> for hidden concept and hidden D3 task => NOT_FOUND identical to nonexistent
    const revVerHidden = await callErr(mcp, "revert", { target: "finance/budget@1" });
    const revVerGhost = await callErr(mcp, "revert", { target: "notes/nonexistent@1" });
    expect(normalizeIdInError(revVerHidden, "finance/budget@1")).toEqual(
      normalizeIdInError(revVerGhost, "notes/nonexistent@1"),
    );

    const revTaskVerHidden = await callErr(mcp, "revert", { target: `${hiddenProjTask.id}@1` });
    const revTaskVerGhost = await callErr(mcp, "revert", { target: "tasks/t-aaaaaa@1" });
    expect(normalizeIdInError(revTaskVerHidden, `${hiddenProjTask.id}@1`)).toEqual(
      normalizeIdInError(revTaskVerGhost, "tasks/t-aaaaaa@1"),
    );

    // 6c. Read-only concept revert (both c-<n> and <id>@<v>) => FORBIDDEN
    const revRoChange = await req(app, "POST", `/api/v1/changes/${roChange2.change}/revert`, {
      token: tok,
      body: {},
    });
    expect(revRoChange.status).toBe(403);
    expect((await parseErr(revRoChange)).error.code).toBe("FORBIDDEN");

    const revRoVer = await callErr(mcp, "revert", { target: "readonly/policy@1" });
    expect(revRoVer.error.code).toBe("FORBIDDEN");

    // --- 7. scratch task scope set/delete on hidden task => NOT_FOUND identical to nonexistent ---
    const scrSetHidden = await req(app, "POST", "/api/v1/scratch", {
      token: tok,
      body: { op: "set", task: hiddenProjTask.id, key: "note", value: "v" },
    });
    const scrSetGhost = await req(app, "POST", "/api/v1/scratch", {
      token: tok,
      body: { op: "set", task: "tasks/t-aaaaaa", key: "note", value: "v" },
    });
    expect(scrSetHidden.status).toBe(scrSetGhost.status);
    expect(scrSetHidden.status).toBe(404);
    expect(normalizeIdInError(await scrSetHidden.json(), hiddenProjTask.id)).toEqual(
      normalizeIdInError(await scrSetGhost.json(), "tasks/t-aaaaaa"),
    );

    const scrDelHidden = await callErr(mcp, "scratch", {
      op: "delete",
      task: hiddenProjTask.id,
      key: "note",
    });
    const scrDelGhost = await callErr(mcp, "scratch", {
      op: "delete",
      task: "tasks/t-aaaaaa",
      key: "note",
    });
    expect(normalizeIdInError(scrDelHidden, hiddenProjTask.id)).toEqual(
      normalizeIdInError(scrDelGhost, "tasks/t-aaaaaa"),
    );

    // --- 8. tag remains allowed (documented assumption) ---
    const tagRes = await callOk(mcp, "tag", { name: "restricted-tag" });
    expect(tagRes.name).toBe("restricted-tag");

    // --- 9. D10 (human:* with token) & D1 (local mode without token vs with token) & unrestricted actor ---
    const humanHiddenWrite = await req(app, "PUT", "/api/v1/concepts/finance/budget", {
      token: humanTok,
      body: { type: "Note", body: "Denied human" },
    });
    expect(humanHiddenWrite.status).toBe(404);
    const humanRoWrite = await req(app, "PUT", "/api/v1/concepts/readonly/policy", {
      token: humanTok,
      body: { type: "Policy", body: "Denied human" },
    });
    expect(humanRoWrite.status).toBe(403);

    // Local mode: without token bypasses ACL; with Bearer token enforces ACL
    const localApp = createApp({ desk, authMode: "local" });
    const localWithTok = await req(localApp, "PUT", "/api/v1/concepts/readonly/policy", {
      token: tok,
      body: { type: "Policy", body: "Blocked with token" },
    });
    expect(localWithTok.status).toBe(403);
    const localNoTok = await req(localApp, "PUT", "/api/v1/concepts/readonly/policy", {
      actor: "agent:restricted",
      body: { type: "Policy", body: "Allowed without token in local mode", expected_version: 2 },
    });
    expect(localNoTok.status).toBe(200);

    // Unrestricted actor (no ACL rules) can write everywhere as before
    const openWrite = await req(app, "PUT", "/api/v1/concepts/finance/new-ok", {
      token: openTok,
      body: { type: "Note", body: "Unrestricted write" },
    });
    expect(openWrite.status).toBe(201);
    expect(owner.id).toBe("human:owner");
  });

  it("enforces sleeper/ACL mutual exclusion, rejects legacy restricted sleepers on sleep_begin with FORBIDDEN, and rewires read-only/hidden inbound links on host during merge (REST and MCP)", async () => {
    const clock = createFakeClock("2026-10-01T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      sleep: { readsScratch: true, protect: "none" },
    });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { withToken: true });
    const sleeper = await desk.actors.addActor("agent:sleeper", { withToken: true });
    const openSleeper = await desk.actors.addActor("agent:open-sleeper", { withToken: true });
    await desk.actors.grantRole("agent:sleeper", "sleeper");
    await desk.actors.grantRole("agent:open-sleeper", "sleeper");
    const sleeperTok = requireToken(sleeper);
    const openSleeperTok = requireToken(openSleeper);

    // --- Seed old concepts (>30 days before 2026-12-17) for stale and cold sections ---
    await desk.changes.write("human:owner", {
      id: "finance/stale-secret",
      type: "Note",
      title: "Stale Secret",
      body: "Old secret doc",
    });
    await desk.changes.write("human:owner", {
      id: "notes/stale-public",
      type: "Note",
      title: "Stale Public",
      body: "Old public doc",
    });
    await desk.changes.write("human:owner", {
      id: "finance/cold-secret",
      type: "Note",
      title: "Cold Secret",
      body: "Cold secret doc",
    });
    await desk.changes.write("human:owner", {
      id: "notes/cold-public",
      type: "Note",
      title: "Cold Public",
      body: "Cold public doc",
    });
    // Mark stale docs as frequently read (reads >= 3) and cold docs as low salience (< 0.3)
    for (let i = 0; i < 4; i++) {
      await desk.changes.read({ ids: ["finance/stale-secret", "notes/stale-public"] });
    }
    await desk.flushReadStats();
    await storage.run(
      `INSERT INTO concept_stats (concept_id, salience) VALUES ('finance/cold-secret', 0.1)
       ON CONFLICT(concept_id) DO UPDATE SET salience = 0.1`,
    );
    await storage.run(
      `INSERT INTO concept_stats (concept_id, salience) VALUES ('notes/cold-public', 0.15)
       ON CONFLICT(concept_id) DO UPDATE SET salience = 0.15`,
    );

    // Advance 45 days so stale/cold concepts exceed 30-day age threshold
    clock.advance(45 * 86_400_000);

    // --- Seed near-duplicates, orphans, broken_links, hot, scratch_candidates, and read-only concepts ---
    await desk.changes.write("human:owner", {
      id: "finance/dup-secret",
      type: "Note",
      title: "Retry Policy Guide",
      body: "Exponential backoff retry policy for outbound HTTP webhooks and requests.",
    });
    await desk.changes.write("human:owner", {
      id: "notes/dup-a",
      type: "Note",
      title: "Retry Policy Guide",
      body: "Exponential backoff retry policy for outbound HTTP webhooks and requests.",
    });
    await desk.changes.write("human:owner", {
      id: "notes/dup-b",
      type: "Note",
      title: "Retry Policy Guide Copy",
      body: "Exponential backoff retry policy for outbound HTTP webhooks and requests.",
    });

    // Hidden concept linking to notes/a-orphan-public: notes/a-orphan-public has NO visible inbound links so it IS an orphan for restricted sleeper.
    // Also add hidden finance/a-orphan-secret (alphabetically first) so max_candidates=2 verifies filter-before-limit on orphans.
    await desk.changes.write("human:owner", {
      id: "finance/a-orphan-secret",
      type: "Note",
      title: "Hidden Orphan",
      body: "No links at all",
    });
    await desk.changes.write("human:owner", {
      id: "notes/a-orphan-public",
      type: "Note",
      title: "Public Orphan",
      body: "No outbound links here",
    });
    await desk.changes.write("human:owner", {
      id: "finance/secret-linker",
      type: "Note",
      title: "Secret Linker",
      body: "Links to [Orphan](../notes/a-orphan-public.md) and [Missing](../missing/hidden-src-broken.md).",
    });

    // Visible concept linking to hidden finance/dup-secret (must appear in broken_links!) + to notes/dup-a (valid)
    await desk.changes.write("human:owner", {
      id: "notes/links-to-secret",
      type: "Note",
      title: "Links To Secret",
      body: "See [Secret](../finance/dup-secret.md), [Missing](../notes/missing-one.md), and [DupA](./dup-a.md).",
    });

    // Read-only concept linking to notes/dup-a (merge of dup-a -> dup-b must NOT rewrite readonly/ref-to-dup!)
    await desk.changes.write("human:owner", {
      id: "readonly/ref-to-dup",
      type: "Policy",
      title: "Readonly Ref",
      body: "References [DupA](../notes/dup-a.md).",
    });
    await desk.changes.write("human:owner", {
      id: "finance/ref-to-dup",
      type: "Note",
      title: "Hidden Ref",
      body: "References [DupA](../notes/dup-a.md).",
    });
    await desk.changes.write("human:owner", {
      id: "notes/ref-to-dup",
      type: "Note",
      title: "Writable Ref",
      body: "References [DupA](./dup-a.md).",
    });

    // Hidden draft (to verify NOT_FOUND beats DRAFT_PROTECTED!)
    await desk.changes.write("human:owner", {
      id: "finance/secret-draft",
      type: "Note",
      title: "Secret Draft",
      body: "Hidden draft",
      status: "draft",
    });

    // Hot: read finance/dup-secret 10 times and notes/dup-a 2 times
    for (let i = 0; i < 10; i++) {
      await desk.changes.read({ ids: ["finance/dup-secret"] });
    }
    for (let i = 0; i < 2; i++) {
      await desk.changes.read({ ids: ["notes/dup-a"] });
    }
    await desk.flushReadStats();

    // Scratch candidates: one on hidden task (D3), one on visible task, one agent-scoped
    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Proj",
      goal: "Hidden",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "public-proj",
      title: "Public Proj",
      goal: "Visible",
    });
    const secretTask = await desk.tasks.taskCreate("human:owner", {
      title: "Secret Task",
      body: "Cites [ColdPublic](../notes/cold-public.md)",
      project: "projects/secret-proj",
    });
    const publicTask = await desk.tasks.taskCreate("human:owner", {
      title: "Public Task",
      body: "Public task body",
      project: "projects/public-proj",
    });
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      task: secretTask.id,
      key: "secret-note",
      value: "Secret scratch note",
    });
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      task: publicTask.id,
      key: "public-note",
      value: "Public scratch note",
    });
    await desk.scratch.scratch("agent:worker", {
      op: "set",
      key: "agent-note",
      value: "Agent scratch note",
    });

    // Restrictive ACL rules (none/read) are rejected for an actor holding the sleeper role;
    // write rules remain allowed.
    await expect(desk.acl.set("agent:sleeper", "finance/", "none")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.acl.set("agent:sleeper", "readonly/", "read")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.acl.set("agent:sleeper", "notes/", "write")).resolves.toEqual({
      actor: "agent:sleeper",
      prefix: "notes/",
      access: "write",
    });

    // Granting sleeper to an actor with restrictive ACL is also rejected.
    await desk.actors.addActor("agent:acl-first");
    await desk.acl.set("agent:acl-first", "finance/", "none");
    await expect(desk.actors.grantRole("agent:acl-first", "sleeper")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    const srv = await startNodeServer({ desk, authMode: "token", host: "127.0.0.1", port: 0 });
    cleanups.push(() => srv.close());
    const app = createApp({ desk, authMode: "token" });

    // --- 1. A sleeper with only `write` rules can begin a sleep cleanly ---
    const beginCleanRes = await req(app, "POST", "/api/v1/sleeps", {
      token: sleeperTok,
      body: { max_candidates: 25 },
    });
    expect(beginCleanRes.status).toBe(201);
    const begun = (await beginCleanRes.json()) as SleepBeginResult;

    // --- 2. Simulate a legacy desk where restrictive ACL rows exist on `agent:sleeper` ---
    await storage.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
      "agent:sleeper",
      "finance/",
      "none",
    ]);
    await storage.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
      "agent:sleeper",
      "projects/secret-proj",
      "none",
    ]);
    await storage.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
      "agent:sleeper",
      "readonly/",
      "read",
    ]);

    const agentScratchCandidate = begun.packet.scratch_candidates?.find(
      (s) => s.key === "agent-note",
    );
    expect(agentScratchCandidate).toBeDefined();

    // --- 3. REST PATCH /api/v1/sleeps/{id} (sleep_apply): hidden => NOT_FOUND, read-only => FORBIDDEN ---
    const applyRes = await req(app, "PATCH", `/api/v1/sleeps/${begun.sleep_id}`, {
      token: sleeperTok,
      body: {
        ops: [
          // 0: rewrite hidden draft => NOT_FOUND (BEFORE DRAFT_PROTECTED / VERSION_CONFLICT!)
          { op: "rewrite", id: "finance/secret-draft", expected_version: 99, body: "x", why: "w" },
          // 1: rewrite read-only => FORBIDDEN (BEFORE VERSION_CONFLICT!)
          { op: "rewrite", id: "readonly/ref-to-dup", expected_version: 99, body: "x", why: "w" },
          // 2: merge from hidden => NOT_FOUND
          { op: "merge", from: "finance/dup-secret", into: "notes/dup-a", body: "m", why: "w" },
          // 3: merge into hidden => NOT_FOUND
          { op: "merge", from: "notes/dup-a", into: "finance/dup-secret", body: "m", why: "w" },
          // 4: merge from read-only => FORBIDDEN
          { op: "merge", from: "readonly/ref-to-dup", into: "notes/dup-a", body: "m", why: "w" },
          // 5: merge into read-only => FORBIDDEN
          { op: "merge", from: "notes/dup-a", into: "readonly/ref-to-dup", body: "m", why: "w" },
          // 6: link from hidden src => NOT_FOUND
          { op: "link", src: "finance/secret-linker", dst: "notes/a-orphan-public", weight: 0.8 },
          // 7: link to hidden dst => NOT_FOUND
          { op: "link", src: "notes/links-to-secret", dst: "finance/dup-secret", weight: 0.8 },
          // 8: link from read-only src => FORBIDDEN
          { op: "link", src: "readonly/ref-to-dup", dst: "notes/dup-a", weight: 0.8 },
          // 9: salience on hidden => NOT_FOUND
          { op: "salience", id: "finance/dup-secret", value: 0.9 },
          // 10: salience on read-only => FORBIDDEN
          { op: "salience", id: "readonly/ref-to-dup", value: 0.9 },
          // 11: archive hidden => NOT_FOUND
          { op: "archive", id: "finance/dup-secret", why: "w" },
          // 12: archive read-only => FORBIDDEN
          { op: "archive", id: "readonly/ref-to-dup", why: "w" },
          // 13: retag hidden => NOT_FOUND
          { op: "retag", id: "finance/dup-secret", tags: ["x"] },
          // 14: retag read-only => FORBIDDEN
          { op: "retag", id: "readonly/ref-to-dup", tags: ["x"] },
          // 15: describe_section hidden => NOT_FOUND
          { op: "describe_section", path: "finance", description: "Finance" },
          // 16: describe_section read-only => FORBIDDEN
          { op: "describe_section", path: "readonly", description: "RO" },
          // 17: promote into hidden existing id => NOT_FOUND (NEVER VERSION_CONFLICT!)
          {
            op: "promote",
            scratch_ref: agentScratchCandidate?.ref ?? "",
            id: "finance/dup-secret",
            why: "w",
          },
          // 18: promote into read-only prefix => FORBIDDEN
          {
            op: "promote",
            scratch_ref: agentScratchCandidate?.ref ?? "",
            id: "readonly/new-promoted",
            why: "w",
          },
          // 19: valid merge on writable concepts (notes/dup-a -> notes/dup-b)
          {
            op: "merge",
            from: "notes/dup-a",
            into: "notes/dup-b",
            body: "Merged public retry guide.",
            why: "dedup writable",
          },
        ],
      },
    });
    expect(applyRes.status).toBe(200);
    const applied = (await applyRes.json()) as SleepApplyResult;
    expect(applied.staged).toBe(1);
    expect(applied.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "NOT_FOUND"],
      [1, "FORBIDDEN"],
      [2, "NOT_FOUND"],
      [3, "NOT_FOUND"],
      [4, "FORBIDDEN"],
      [5, "FORBIDDEN"],
      [6, "NOT_FOUND"],
      [7, "NOT_FOUND"],
      [8, "FORBIDDEN"],
      [9, "NOT_FOUND"],
      [10, "FORBIDDEN"],
      [11, "NOT_FOUND"],
      [12, "FORBIDDEN"],
      [13, "NOT_FOUND"],
      [14, "FORBIDDEN"],
      [15, "NOT_FOUND"],
      [16, "FORBIDDEN"],
      [17, "NOT_FOUND"],
      [18, "FORBIDDEN"],
    ]);

    // --- 4. Commit via REST PATCH end: host rewrites inbound links in writable, read-only, AND hidden concepts ---
    const endRes = await req(app, "PATCH", `/api/v1/sleeps/${begun.sleep_id}`, {
      token: sleeperTok,
      body: { end: { commit: true, summary: "Consolidated public docs." } },
    });
    expect(endRes.status).toBe(200);
    const ended = (await endRes.json()) as SleepEndResult;
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(1);
    expect(JSON.stringify(ended)).not.toContain("finance/ref-to-dup");
    expect(JSON.stringify(ended)).not.toContain("readonly/ref-to-dup");

    const afterRefs = await desk.changes.read({
      ids: ["notes/ref-to-dup", "readonly/ref-to-dup", "finance/ref-to-dup"],
    });
    const byId = new Map(afterRefs.concepts.map((c) => [c.id, c]));
    expect(byId.get("notes/ref-to-dup")?.body).toContain("dup-b");
    expect(byId.get("readonly/ref-to-dup")?.body).toContain("dup-b");
    expect(byId.get("finance/ref-to-dup")?.body).toContain("dup-b");

    // --- 5. Legacy sleeper with restrictive ACL fails sleep_begin with FORBIDDEN over REST & MCP ---
    await desk.changes.write("human:owner", {
      id: "finance/new-after-sleep",
      type: "Note",
      title: "New Secret",
      body: "Created after first sleep",
    });
    await desk.changes.write("human:owner", {
      id: "notes/new-after-sleep",
      type: "Note",
      title: "New Public",
      body: "Created after first sleep",
    });

    const legacyRestBegin = await req(app, "POST", "/api/v1/sleeps", {
      token: sleeperTok,
      body: {},
    });
    expect(legacyRestBegin.status).toBe(403);
    const legacyRestErr = await parseErr(legacyRestBegin);
    expect(legacyRestErr.error.code).toBe("FORBIDDEN");
    expect(legacyRestErr.error.message).toMatch(/acl unset.*actor role revoke/i);

    const restrictedMcp = new Client({ name: "sleeper-restricted", version: "0.0.1" });
    await restrictedMcp.connect(
      new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${sleeperTok}` } },
      }),
    );
    cleanups.push(() => restrictedMcp.close());

    const legacyMcpBegin = await callErr(restrictedMcp, "sleep_begin", {});
    expect(legacyMcpBegin.error.code).toBe("FORBIDDEN");
    expect(legacyMcpBegin.error.message).toMatch(/acl unset.*actor role revoke/i);

    // Unrestricted sleeper (no ACL rows) still sees finance/* and can stage ops on it
    const openMcp = new Client({ name: "sleeper-open", version: "0.0.1" });
    await openMcp.connect(
      new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${openSleeperTok}` } },
      }),
    );
    cleanups.push(() => openMcp.close());

    const openBegin = await callSleeperOk(openMcp, "sleep_begin", {});
    expect(openBegin.packet.changed.map((c) => c.id)).toContain("finance/new-after-sleep");
    const openApply = await callSleeperOk(openMcp, "sleep_apply", {
      sleep_id: openBegin.sleep_id,
      ops: [{ op: "archive", id: "finance/new-after-sleep", why: "ok for unrestricted" }],
    });
    expect(openApply.staged).toBe(1);
    expect(openApply.rejected).toEqual([]);
    await callSleeperOk(openMcp, "sleep_end", {
      sleep_id: openBegin.sleep_id,
      commit: false,
      summary: "abort",
    });
  });

  it("hidden = nonexistent: tombstoned hidden concepts/tasks, changes actor filter, orient/inbox cursors, and deleted-task scratch (REST & MCP)", async () => {
    const clock = createFakeClock("2026-12-16T14:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:secret-only", { name: "Secret Only" });
    const restricted = await desk.actors.addActor("agent:restricted", {
      name: "Restricted",
      withToken: true,
    });
    const tok = requireToken(restricted);

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden",
    });
    clock.advance(1000);

    // Visible concept so orient has at least one section and visible cursor
    await desk.changes.write("human:owner", {
      id: "notes/visible-doc",
      type: "Note",
      title: "Visible Doc",
      body: "Visible content",
      log: "create visible doc",
    });
    clock.advance(1000);

    // Hidden-prefix concept created (v1, v2) and then tombstoned (v3) by agent:secret-only
    await desk.changes.write("agent:secret-only", {
      id: "finance/tombstoned",
      type: "Note",
      title: "Tombstoned Secret v1",
      body: "Hidden body v1",
      log: "secret-only v1",
    });
    clock.advance(1000);
    await desk.changes.write("agent:secret-only", {
      id: "finance/tombstoned",
      type: "Note",
      title: "Tombstoned Secret v2",
      body: "Hidden body v2",
      expected_version: 1,
      log: "secret-only v2",
    });
    clock.advance(1000);
    await desk.changes.delete("agent:secret-only", {
      id: "finance/tombstoned",
      log: "secret-only delete",
    });
    clock.advance(1000);

    // Hidden-project task with pre-existing task-scoped scratch, then deleted (tombstoned)
    const deletedSecretTask = await desk.tasks.taskCreate("agent:secret-only", {
      title: "Deleted Secret Task",
      body: "Inside hidden project",
      project: "projects/secret-proj",
      assignee: "agent:restricted",
    });
    clock.advance(1000);
    await desk.scratch.scratch("agent:restricted", {
      op: "set",
      task: deletedSecretTask.id,
      key: "orphaned_secret_note",
      value: { leaked: false },
    });
    clock.advance(1000);
    await desk.changes.delete("agent:secret-only", {
      id: deletedSecretTask.id,
      log: "delete hidden project task",
    });
    clock.advance(1000);

    await desk.acl.set("agent:restricted", "finance/", "none");
    await desk.acl.set("agent:restricted", "projects/secret-proj", "none");

    const srv = await startNodeServer({ desk, authMode: "token", host: "127.0.0.1", port: 0 });
    cleanups.push(() => srv.close());
    const app = createApp({ desk, authMode: "token" });

    const mcp = new Client({ name: "acl-edge-audit", version: "0.1.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${tok}` } },
      }),
    );
    cleanups.push(() => mcp.close());

    // hidden = nonexistent: tombstoned hidden-prefix concept & tombstoned D3-hidden task (history & diff, REST & MCP)
    for (const [hiddenId, ghostId] of [
      ["finance/tombstoned", "finance/nonexistent"],
      [deletedSecretTask.id, "tasks/t-aaaaaa"],
    ] as const) {
      const restHistHidden = await req(app, "GET", `/api/v1/concepts/${hiddenId}/history`, {
        token: tok,
      });
      const restHistGhost = await req(app, "GET", `/api/v1/concepts/${ghostId}/history`, {
        token: tok,
      });
      expect(restHistHidden.status).toBe(404);
      expect(normalizeIdInError(await restHistHidden.json(), hiddenId)).toEqual(
        normalizeIdInError(await restHistGhost.json(), ghostId),
      );

      const restDiffHidden = await req(
        app,
        "GET",
        `/api/v1/concepts/${hiddenId}/diff?from=1&to=2`,
        { token: tok },
      );
      const restDiffGhost = await req(app, "GET", `/api/v1/concepts/${ghostId}/diff?from=1&to=2`, {
        token: tok,
      });
      expect(restDiffHidden.status).toBe(404);
      expect(normalizeIdInError(await restDiffHidden.json(), hiddenId)).toEqual(
        normalizeIdInError(await restDiffGhost.json(), ghostId),
      );

      const mcpHistHidden = await callErr(mcp, "history", { id: hiddenId });
      const mcpHistGhost = await callErr(mcp, "history", { id: ghostId });
      expect(normalizeIdInError(mcpHistHidden, hiddenId)).toEqual(
        normalizeIdInError(mcpHistGhost, ghostId),
      );

      const mcpDiffHidden = await callErr(mcp, "diff", { id: hiddenId, from: 1, to: 2 });
      const mcpDiffGhost = await callErr(mcp, "diff", { id: ghostId, from: 1, to: 2 });
      expect(normalizeIdInError(mcpDiffHidden, hiddenId)).toEqual(
        normalizeIdInError(mcpDiffGhost, ghostId),
      );
    }

    // hidden = nonexistent: scratch on tombstoned hidden-project task (get/list/delete, REST & MCP)
    for (const opBody of [
      { op: "get", key: "orphaned_secret_note" },
      { op: "delete", key: "orphaned_secret_note" },
    ]) {
      const sHidden = await req(app, "POST", "/api/v1/scratch", {
        token: tok,
        body: { ...opBody, task: deletedSecretTask.id },
      });
      const sGhost = await req(app, "POST", "/api/v1/scratch", {
        token: tok,
        body: { ...opBody, task: "tasks/t-aaaaaa" },
      });
      expect(sHidden.status).toBe(404);
      expect(normalizeIdInError(await sHidden.json(), deletedSecretTask.id)).toEqual(
        normalizeIdInError(await sGhost.json(), "tasks/t-aaaaaa"),
      );

      const mcpSHidden = await callErr(mcp, "scratch", { ...opBody, task: deletedSecretTask.id });
      const mcpSGhost = await callErr(mcp, "scratch", { ...opBody, task: "tasks/t-aaaaaa" });
      expect(normalizeIdInError(mcpSHidden, deletedSecretTask.id)).toEqual(
        normalizeIdInError(mcpSGhost, "tasks/t-aaaaaa"),
      );
    }
    const restListDeleted = await (
      await req(app, "POST", "/api/v1/scratch", {
        token: tok,
        body: { op: "list", task: deletedSecretTask.id },
      })
    ).json();
    const restListGhost = await (
      await req(app, "POST", "/api/v1/scratch", {
        token: tok,
        body: { op: "list", task: "tasks/t-aaaaaa" },
      })
    ).json();
    expect(restListDeleted).toEqual(restListGhost);
    expect((restListDeleted as ScratchResult).keys).toEqual([]);
    expect(await callOk(mcp, "scratch", { op: "list", task: deletedSecretTask.id })).toEqual(
      await callOk(mcp, "scratch", { op: "list", task: "tasks/t-aaaaaa" }),
    );

    // hidden = nonexistent: changes actor filter (actor with only hidden changes === nonexistent actor)
    const restChangesSecretActor = await (
      await req(app, "GET", "/api/v1/changes?actor=agent:secret-only", { token: tok })
    ).json();
    const restChangesGhostActor = await (
      await req(app, "GET", "/api/v1/changes?actor=agent:nonexistent", { token: tok })
    ).json();
    expect(restChangesSecretActor).toEqual(restChangesGhostActor);
    expect(restChangesSecretActor).toEqual({ changes: [] });

    expect(await callOk(mcp, "changes", { actor: "agent:secret-only" })).toEqual(
      await callOk(mcp, "changes", { actor: "agent:nonexistent" }),
    );

    // hidden = nonexistent: orient inbox_cursor & sections counts, and inbox next_cursor do NOT advance on hidden writes
    const orientBefore = (await (
      await req(app, "GET", "/api/v1/orient", { token: tok })
    ).json()) as OrientResult;
    const inboxBefore = (await (
      await req(app, "GET", "/api/v1/inbox?since=0", { token: tok })
    ).json()) as InboxResult;
    const mcpOrientBefore = await callOk(mcp, "orient");
    const mcpInboxBefore = await callOk(mcp, "inbox", { since: 0 });

    // Append new hidden concept and hidden task assigned to agent:restricted
    await desk.changes.write("agent:secret-only", {
      id: "finance/new-hidden-after-cursor",
      type: "Note",
      title: "Hidden Later",
      body: "Should not move cursor or section counts",
    });
    await desk.tasks.taskCreate("agent:secret-only", {
      title: "Hidden Task Later",
      body: "Assigned to restricted but in hidden project",
      project: "projects/secret-proj",
      assignee: "agent:restricted",
    });

    const orientAfter = (await (
      await req(app, "GET", "/api/v1/orient", { token: tok })
    ).json()) as OrientResult;
    const inboxAfter = (await (
      await req(app, "GET", "/api/v1/inbox?since=0", { token: tok })
    ).json()) as InboxResult;
    const mcpOrientAfter = await callOk(mcp, "orient");
    const mcpInboxAfter = await callOk(mcp, "inbox", { since: 0 });

    expect(orientAfter).toEqual(orientBefore);
    expect(inboxAfter).toEqual(inboxBefore);
    expect(mcpOrientAfter).toEqual(mcpOrientBefore);
    expect(mcpInboxAfter).toEqual(mcpInboxBefore);
    expect(orientAfter.sections).toEqual([{ path: "notes", concepts: 1 }]);
  });

  it("backwards compatibility: empty acl table vs unrelated-actor ACL rules produce deep-equal REST+MCP reads and writes, and local mode without token ignores ACL (REST, HTTP MCP, stdio MCP)", async () => {
    const makeDeterministicRandom = (): RandomBytes => {
      let counter = 1;
      return (size: number) => {
        const bytes = new Uint8Array(size);
        for (let i = 0; i < size; i++) {
          bytes[i] = (counter * 31 + i * 17) & 0xff;
        }
        counter += 1;
        return bytes;
      };
    };

    const seedDeterministicDesk = async (withUnrelatedAcl: boolean) => {
      const clock = createFakeClock("2026-12-16T15:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock, random: makeDeterministicRandom() });

      await desk.actors.addActor("human:owner", { name: "Owner" });
      const caller = await desk.actors.addActor("agent:caller", {
        name: "Caller",
        withToken: true,
      });
      await desk.actors.addActor("agent:unrelated", { name: "Unrelated" });

      await desk.projects.projectCreate("human:owner", {
        slug: "alpha",
        title: "Alpha Project",
        goal: "Shared goal",
      });
      clock.advance(1000);
      await desk.changes.write("human:owner", {
        id: "company/policy",
        type: "Policy",
        title: "Company Policy",
        body: "Compat searchterm linking [Budget](../finance/budget.md).",
        log: "create policy",
      });
      clock.advance(1000);
      await desk.changes.write("human:owner", {
        id: "finance/budget",
        type: "Plan",
        title: "Finance Budget v1",
        body: "Compat searchterm v1 linking [Policy](../company/policy.md).",
        log: "create budget v1",
      });
      clock.advance(1000);
      await desk.changes.write("human:owner", {
        id: "finance/budget",
        type: "Plan",
        title: "Finance Budget v2",
        body: "Compat searchterm v2 linking [Policy](../company/policy.md).",
        expected_version: 1,
        log: "update budget v2",
      });
      clock.advance(1000);
      const task = await desk.tasks.taskCreate("human:owner", {
        title: "Alpha Task",
        body: "Check [Budget](../finance/budget.md).",
        project: "projects/alpha",
        assignee: "agent:caller",
      });
      clock.advance(1000);
      await desk.scratch.scratch("agent:caller", {
        op: "set",
        task: task.id,
        key: "note1",
        value: { step: 1 },
      });
      clock.advance(1000);

      if (withUnrelatedAcl) {
        await desk.acl.set("agent:unrelated", "finance/", "none");
        await desk.acl.set("agent:unrelated", "projects/alpha", "none");
        await desk.acl.set("agent:unrelated", "company/", "read");
      }

      const srv = await startNodeServer({ desk, authMode: "token", host: "127.0.0.1", port: 0 });
      const app = createApp({ desk, authMode: "token" });
      const token = requireToken(caller);
      const mcp = new Client({ name: "compat-client", version: "0.1.0" });
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );

      return {
        desk,
        clock,
        srv,
        app,
        mcp,
        token,
        taskId: task.id,
        async close() {
          await mcp.close();
          await srv.close();
          await desk.close();
        },
      };
    };

    const runFullSuite = async (env: Awaited<ReturnType<typeof seedDeterministicDesk>>) => {
      const { app, mcp, token, taskId, clock } = env;

      // 1. All REST read paths
      const restReads = {
        orient: await (await req(app, "GET", "/api/v1/orient", { token })).json(),
        search: await (await req(app, "GET", "/api/v1/search?q=searchterm", { token })).json(),
        concepts: await (await req(app, "GET", "/api/v1/concepts", { token })).json(),
        conceptBudget: await (
          await req(app, "GET", "/api/v1/concepts/finance/budget?with_backlinks=true", { token })
        ).json(),
        history: await (
          await req(app, "GET", "/api/v1/concepts/finance/budget/history", { token })
        ).json(),
        diff: await (
          await req(app, "GET", "/api/v1/concepts/finance/budget/diff?from=1&to=2", { token })
        ).json(),
        projects: await (await req(app, "GET", "/api/v1/projects", { token })).json(),
        tasks: await (await req(app, "GET", "/api/v1/tasks", { token })).json(),
        inbox: await (await req(app, "GET", "/api/v1/inbox?since=0", { token })).json(),
        changes: await (await req(app, "GET", "/api/v1/changes", { token })).json(),
        events: await (await req(app, "GET", "/api/v1/events", { token })).json(),
        graph: await (await req(app, "GET", "/api/v1/graph", { token })).json(),
        exportFiles: [
          ...extractTarGzEntries(
            new Uint8Array(
              await (await req(app, "GET", "/api/v1/export", { token })).arrayBuffer(),
            ),
          ).entries(),
        ].sort(([a], [b]) => a.localeCompare(b)),
        scratchGet: await (
          await req(app, "POST", "/api/v1/scratch", {
            token,
            body: { op: "get", task: taskId, key: "note1" },
          })
        ).json(),
        scratchList: await (
          await req(app, "POST", "/api/v1/scratch", {
            token,
            body: { op: "list", task: taskId },
          })
        ).json(),
        actors: await (await req(app, "GET", "/api/v1/actors", { token })).json(),
      };

      // 2. All MCP read tools
      const mcpExport = await callOk(mcp, "export");
      const mcpReads = {
        orient: await callOk(mcp, "orient"),
        search: await callOk(mcp, "search", { query: "searchterm" }),
        read: await callOk(mcp, "read", {
          ids: ["company/policy", "finance/budget", taskId],
          with_backlinks: true,
        }),
        concept_list: await callOk(mcp, "concept_list"),
        project_list: await callOk(mcp, "project_list"),
        task_list: await callOk(mcp, "task_list"),
        inbox: await callOk(mcp, "inbox", { since: 0 }),
        history: await callOk(mcp, "history", { id: "finance/budget" }),
        diff: await callOk(mcp, "diff", { id: "finance/budget", from: 1, to: 2 }),
        changes: await callOk(mcp, "changes"),
        events: await callOk(mcp, "events"),
        exportFiles: [...extractTarGzEntries(Buffer.from(mcpExport.data, "base64")).entries()].sort(
          ([a], [b]) => a.localeCompare(b),
        ),
        scratchGet: await callOk(mcp, "scratch", { op: "get", task: taskId, key: "note1" }),
        scratchList: await callOk(mcp, "scratch", { op: "list", task: taskId }),
        actors: await callOk(mcp, "actors"),
      };

      // 3. Set of REST + MCP writes
      clock.advance(1000);
      const restWriteRes = await (
        await req(app, "PUT", "/api/v1/concepts/finance/new-rest", {
          token,
          body: { type: "Note", title: "Rest Write", body: "Written via REST" },
        })
      ).json();
      clock.advance(1000);
      const mcpWriteRes = await callOk(mcp, "write", {
        id: "company/new-mcp",
        type: "Policy",
        title: "MCP Write",
        body: "Written via MCP",
      });
      clock.advance(1000);
      const restProjRes = await (
        await req(app, "POST", "/api/v1/projects", {
          token,
          body: { slug: "beta", title: "Beta", goal: "Beta goal" },
        })
      ).json();
      clock.advance(1000);
      const mcpTaskRes = await callOk(mcp, "task_create", {
        title: "Beta Task",
        body: "Task in beta",
        project: "projects/beta",
      });
      clock.advance(1000);
      const mcpClaimRes = await callOk(mcp, "task_claim", { id: taskId });
      clock.advance(1000);
      const restTaskUpdRes = await (
        await req(app, "PATCH", `/api/v1/tasks/${encodeURIComponent(taskId)}`, {
          token,
          body: { state: "done", result: "Completed" },
        })
      ).json();
      clock.advance(1000);
      const mcpScratchSetRes = await callOk(mcp, "scratch", {
        op: "set",
        key: "agent_k",
        value: { ok: true },
      });
      clock.advance(1000);
      const mcpTagRes = await callOk(mcp, "tag", { name: "compat-v1" });
      clock.advance(1000);
      const mcpRevertRes = await callOk(mcp, "revert", { target: "finance/budget@1" });

      return {
        restReads,
        mcpReads,
        writes: {
          restWriteRes,
          mcpWriteRes,
          restProjRes,
          mcpTaskRes,
          mcpClaimRes,
          restTaskUpdRes,
          mcpScratchSetRes,
          mcpTagRes,
          mcpRevertRes,
        },
      };
    };

    const emptyAclDesk = await seedDeterministicDesk(false);
    cleanups.push(() => emptyAclDesk.close());
    const unrelatedAclDesk = await seedDeterministicDesk(true);
    cleanups.push(() => unrelatedAclDesk.close());

    const emptyOut = await runFullSuite(emptyAclDesk);
    const unrelatedOut = await runFullSuite(unrelatedAclDesk);
    expect(unrelatedOut).toEqual(emptyOut);

    // (b) Local mode without token ignores ACL rows of the actor across REST, HTTP /mcp, and embedded stdio MCP
    const tmpDir = mkdtempSync(join(tmpdir(), "loredesk-acl-local-"));
    cleanups.push(async () => {
      rmSync(tmpDir, { recursive: true, force: true });
    });
    const dbPath = join(tmpDir, "lore.db");
    const localClock = createFakeClock("2026-12-16T16:00:00.000Z");
    const fileStorage = await openDatabase({ path: dbPath, clock: localClock });
    const fileDesk = createDesk({ storage: fileStorage, clock: localClock });

    await fileDesk.actors.addActor("human:local", { name: "Local Human" });
    const localAgent = await fileDesk.actors.addActor("agent:local-restricted", {
      name: "Local Restricted",
      withToken: true,
    });
    const localAgentToken = requireToken(localAgent);
    await fileDesk.changes.write("human:local", {
      id: "finance/private-note",
      type: "Note",
      title: "Private Note",
      body: "Visible in local mode without token",
    });
    await fileDesk.acl.set("human:local", "finance/", "none");
    await fileDesk.acl.set("agent:local-restricted", "finance/", "none");

    // REST & HTTP /mcp in local mode
    const localSrv = await startNodeServer({
      desk: fileDesk,
      authMode: "local",
      host: "127.0.0.1",
      port: 0,
      writeDiscovery: false,
    });

    // Default human:local without headers ignores ACL
    const restDefault = await fetch(`${localSrv.url}/api/v1/concepts/finance/private-note`);
    expect(restDefault.status).toBe(200);

    // X-Loredesk-Actor without token ignores ACL on REST
    const restHeader = await fetch(`${localSrv.url}/api/v1/concepts/finance/private-note`, {
      headers: { [ACTOR_HEADER]: "agent:local-restricted" },
    });
    expect(restHeader.status).toBe(200);

    // X-Loredesk-Actor without token ignores ACL on HTTP /mcp
    const httpMcpNoTok = new Client({ name: "local-http-mcp-notok", version: "0.1.0" });
    await httpMcpNoTok.connect(
      new StreamableHTTPClientTransport(new URL(`${localSrv.url}/mcp`), {
        requestInit: { headers: { [ACTOR_HEADER]: "agent:local-restricted" } },
      }),
    );
    const httpNoTokRead = await callOk(httpMcpNoTok, "read", { ids: ["finance/private-note"] });
    expect(httpNoTokRead.concepts.map((c) => c.id)).toEqual(["finance/private-note"]);
    await httpMcpNoTok.close();

    // Bearer token in local mode DOES enforce ACL on HTTP /mcp
    const httpMcpWithTok = new Client({ name: "local-http-mcp-tok", version: "0.1.0" });
    await httpMcpWithTok.connect(
      new StreamableHTTPClientTransport(new URL(`${localSrv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${localAgentToken}` } },
      }),
    );
    const httpWithTokRead = await callOk(httpMcpWithTok, "read", { ids: ["finance/private-note"] });
    expect(httpWithTokRead.concepts).toEqual([]);
    expect(httpWithTokRead.missing).toEqual(["finance/private-note"]);
    await httpMcpWithTok.close();

    await localSrv.close();
    await fileDesk.close();

    // Embedded stdio MCP without --token ignores ACL; with --token enforces ACL (D1)
    const [stdioClientNoTokTx, stdioServerNoTokTx] = InMemoryTransport.createLinkedPair();
    const stdioNoTokHandle = await startStdioMcp({
      dbPath,
      actor: "agent:local-restricted",
      transport: stdioServerNoTokTx,
    });
    const stdioNoTokClient = new Client({ name: "stdio-notok", version: "0.1.0" });
    await stdioNoTokClient.connect(stdioClientNoTokTx);
    const stdioNoTokRead = await callOk(stdioNoTokClient, "read", {
      ids: ["finance/private-note"],
    });
    expect(stdioNoTokRead.concepts.map((c) => c.id)).toEqual(["finance/private-note"]);
    await stdioNoTokClient.close();
    await stdioNoTokHandle.close();

    const [stdioClientTokTx, stdioServerTokTx] = InMemoryTransport.createLinkedPair();
    const stdioTokHandle = await startStdioMcp({
      dbPath,
      token: localAgentToken,
      transport: stdioServerTokTx,
    });
    const stdioTokClient = new Client({ name: "stdio-tok", version: "0.1.0" });
    await stdioTokClient.connect(stdioClientTokTx);
    const stdioTokRead = await callOk(stdioTokClient, "read", { ids: ["finance/private-note"] });
    expect(stdioTokRead.concepts).toEqual([]);
    expect(stdioTokRead.missing).toEqual(["finance/private-note"]);
    await stdioTokClient.close();
    await stdioTokHandle.close();
  });

  it("keeps task ready consistent with hidden dependencies across reads, export, and claim", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:boss", { name: "Boss" });
    const ops = await desk.actors.addActor("agent:ops", { name: "Ops", withToken: true });
    const opsToken = requireToken(ops);

    await desk.projects.projectCreate("human:boss", {
      slug: "acme-q1-deal",
      title: "Acme Q1 Deal",
      goal: "Confidential deal tracking",
    });
    clock.advance(1000);

    const hiddenDep = await desk.tasks.taskCreate("human:boss", {
      title: "Finalize deal terms",
      body: "Secret prerequisite in hidden project.",
      project: "projects/acme-q1-deal",
      assignee: "human:boss",
    });
    clock.advance(1000);

    const visibleTask = await desk.tasks.taskCreate("human:boss", {
      title: "Provision customer environment",
      body: "Wait until deal prerequisite is complete.",
      assignee: "agent:ops",
      depends_on: [hiddenDep.id],
    });
    clock.advance(1000);

    await desk.changes.tag("human:boss", "before-dep-done");
    await desk.acl.set("agent:ops", "projects/acme-q1-deal", "none");

    const app = createApp({ desk, authMode: "token" });
    const srv = await startNodeServer({
      desk,
      authMode: "token",
      host: "127.0.0.1",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => srv.close());

    const client = new Client({ name: "ops-hidden-dep-mcp", version: "0.1.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${opsToken}` } },
      }),
    );
    cleanups.push(() => client.close());

    // While hiddenDep is open: ready is false and depends_on is [] everywhere.
    const restOrientBefore = (await (
      await req(app, "GET", "/api/v1/orient", { token: opsToken })
    ).json()) as OrientResult;
    expect(restOrientBefore.my_open_tasks.map((t) => t.id)).toEqual([visibleTask.id]);
    expect(restOrientBefore.my_open_tasks[0]?.ready).toBe(false);

    const mcpOrientBefore = await callOk(client, "orient");
    expect(mcpOrientBefore.my_open_tasks.map((t) => t.id)).toEqual([visibleTask.id]);
    expect(mcpOrientBefore.my_open_tasks[0]?.ready).toBe(false);

    const restListBefore = (
      (await (await req(app, "GET", "/api/v1/tasks", { token: opsToken })).json()) as {
        tasks: TaskListItem[];
      }
    ).tasks;
    expect(restListBefore.map((t) => t.id)).toEqual([visibleTask.id]);
    expect(restListBefore[0]?.ready).toBe(false);
    expect(restListBefore[0]?.depends_on).toEqual([]);

    const mcpListBefore = await callOk(client, "task_list");
    expect(mcpListBefore.tasks.map((t) => t.id)).toEqual([visibleTask.id]);
    expect(mcpListBefore.tasks[0]?.ready).toBe(false);
    expect(mcpListBefore.tasks[0]?.depends_on).toEqual([]);

    for (const suffix of ["", "?as_of=before-dep-done"]) {
      const restRead = (await (
        await req(app, "GET", `/api/v1/concepts/${visibleTask.id}${suffix}`, { token: opsToken })
      ).json()) as Concept;
      expect(restRead.task?.ready).toBe(false);
      expect(restRead.task?.depends_on).toEqual([]);
    }

    for (const extra of [{}, { as_of: "before-dep-done" }]) {
      const mcpRead = await callOk(client, "read", { ids: [visibleTask.id], ...extra });
      expect(mcpRead.concepts).toHaveLength(1);
      expect(mcpRead.concepts[0]?.task?.ready).toBe(false);
      expect(mcpRead.concepts[0]?.task?.depends_on).toEqual([]);
    }

    for (const suffix of ["", "?as_of=before-dep-done"]) {
      const expRes = await req(app, "GET", `/api/v1/export${suffix}`, { token: opsToken });
      expect(expRes.status).toBe(200);
      const files = extractTarGzEntries(new Uint8Array(await expRes.arrayBuffer()));
      expect(files.has(`${hiddenDep.id}.md`)).toBe(false);
      const taskMd = files.get(`${visibleTask.id}.md`) ?? "";
      expect(taskMd).not.toBe("");
      expect(taskMd).not.toContain("depends_on");
      expect(taskMd).not.toContain(hiddenDep.id);
    }

    // Explicit claim => NOT_READY; claim-next => NOTHING_TO_CLAIM (REST & MCP).
    const restExplicitClaim = await req(app, "POST", "/api/v1/tasks/claim", {
      token: opsToken,
      body: { id: visibleTask.id },
    });
    expect(restExplicitClaim.status).toBe(409);
    expect((await parseErr(restExplicitClaim)).error.code).toBe("NOT_READY");

    const mcpExplicitClaim = await callErr(client, "task_claim", { id: visibleTask.id });
    expect(mcpExplicitClaim.error.code).toBe("NOT_READY");

    const restClaimNext = await req(app, "POST", "/api/v1/tasks/claim", {
      token: opsToken,
      body: {},
    });
    expect(restClaimNext.status).toBe(404);
    expect((await parseErr(restClaimNext)).error.code).toBe("NOTHING_TO_CLAIM");

    const mcpClaimNext = await callErr(client, "task_claim", {});
    expect(mcpClaimNext.error.code).toBe("NOTHING_TO_CLAIM");

    // Once the hidden dependency finishes, visibleTask becomes ready:true and claimable,
    // while historical as_of=before-dep-done still reports ready:false and depends_on:[].
    clock.advance(1000);
    await desk.tasks.taskClaim("human:boss", { id: hiddenDep.id });
    await desk.tasks.taskUpdate("human:boss", {
      id: hiddenDep.id,
      state: "done",
      result: "Deal signed",
    });

    const restOrientAfter = (await (
      await req(app, "GET", "/api/v1/orient", { token: opsToken })
    ).json()) as OrientResult;
    expect(restOrientAfter.my_open_tasks[0]?.id).toBe(visibleTask.id);
    expect(restOrientAfter.my_open_tasks[0]?.ready).toBe(true);

    const mcpOrientAfter = await callOk(client, "orient");
    expect(mcpOrientAfter.my_open_tasks[0]?.id).toBe(visibleTask.id);
    expect(mcpOrientAfter.my_open_tasks[0]?.ready).toBe(true);

    const restListAfter = (
      (await (await req(app, "GET", "/api/v1/tasks", { token: opsToken })).json()) as {
        tasks: TaskListItem[];
      }
    ).tasks;
    expect(restListAfter[0]?.id).toBe(visibleTask.id);
    expect(restListAfter[0]?.ready).toBe(true);
    expect(restListAfter[0]?.depends_on).toEqual([]);

    const mcpListAfter = await callOk(client, "task_list");
    expect(mcpListAfter.tasks[0]?.id).toBe(visibleTask.id);
    expect(mcpListAfter.tasks[0]?.ready).toBe(true);
    expect(mcpListAfter.tasks[0]?.depends_on).toEqual([]);

    const restReadAfter = (await (
      await req(app, "GET", `/api/v1/concepts/${visibleTask.id}`, { token: opsToken })
    ).json()) as Concept;
    expect(restReadAfter.task?.ready).toBe(true);
    expect(restReadAfter.task?.depends_on).toEqual([]);

    const mcpReadAfter = await callOk(client, "read", { ids: [visibleTask.id] });
    expect(mcpReadAfter.concepts[0]?.task?.ready).toBe(true);
    expect(mcpReadAfter.concepts[0]?.task?.depends_on).toEqual([]);

    // Historical read before hiddenDep finished still computes real historical ready: false.
    const restReadAsOfBefore = (await (
      await req(app, "GET", `/api/v1/concepts/${visibleTask.id}?as_of=before-dep-done`, {
        token: opsToken,
      })
    ).json()) as Concept;
    expect(restReadAsOfBefore.task?.ready).toBe(false);
    expect(restReadAsOfBefore.task?.depends_on).toEqual([]);

    const mcpReadAsOfBefore = await callOk(client, "read", {
      ids: [visibleTask.id],
      as_of: "before-dep-done",
    });
    expect(mcpReadAsOfBefore.concepts[0]?.task?.ready).toBe(false);
    expect(mcpReadAsOfBefore.concepts[0]?.task?.depends_on).toEqual([]);

    // Claim-next now succeeds and returns ready:true, depends_on:[].
    const claimed = await callOk(client, "task_claim", {});
    expect(claimed.task.id).toBe(visibleTask.id);
    expect(claimed.task.task.state).toBe("claimed");
    expect(claimed.task.task.ready).toBe(true);
    expect(claimed.task.task.depends_on).toEqual([]);
  });

  it("treats links to D3-hidden tasks and prefix-hidden concepts identically to nonexistent targets across REST and MCP (F2)", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    const agent = await desk.actors.addActor("agent:f2", { withToken: true });
    const tok = agent.token ?? "";

    // Prefix rule hides secret/ and projects/secret (leaving tasks/ and pub/ readable & writable).
    await desk.acl.set("agent:f2", "secret/", "none");
    await desk.acl.set("agent:f2", "projects/secret", "none");

    await desk.projects.projectCreate("human:owner", {
      slug: "secret",
      title: "Secret Project",
      goal: "Hidden project",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open",
      title: "Open Project",
      goal: "Visible project",
    });
    await desk.changes.write("human:owner", {
      id: "pub/anchor",
      type: "Note",
      title: "Anchor",
      body: "Visible anchor linking to [Target](./target-backlinks.md).",
    });
    await desk.changes.write("human:owner", {
      id: "pub/target-backlinks",
      type: "Note",
      title: "Backlinks Target",
      body: "Visible target for backlink checks.",
    });

    // Five targets:
    // (a) existing task hidden only via D3 (its project is hidden; tasks/ prefix is readable)
    const d3Task = await desk.tasks.taskCreate("human:owner", {
      title: "D3 Hidden Task",
      body: "Hidden task linking to [Target](../pub/target-backlinks.md).",
      project: "projects/secret",
    });
    // (b) nonexistent task id under the same readable tasks/ prefix
    const nonexistentTaskId = "tasks/t-qqqqqq";
    // (c) existing concept hidden by prefix (secret/ => none)
    await desk.changes.write("human:owner", {
      id: "secret/doc",
      type: "Note",
      title: "Secret Doc",
      body: "Hidden prefix concept linking to [Target](../pub/target-backlinks.md).",
    });
    // (d) nonexistent concept under that same hidden prefix
    const nonexistentSecretId = "secret/ghost";
    // (e) nonexistent concept under a readable prefix
    const nonexistentPubId = "pub/ghost";

    // One visible concept linking to all five targets + pub/anchor
    const allTargetsBody = [
      "See [Anchor](./anchor.md),",
      `[A](../${d3Task.id}.md),`,
      `[B](../${nonexistentTaskId}.md),`,
      "[C](../secret/doc.md),",
      `[D](../${nonexistentSecretId}.md),`,
      `[E](./ghost.md).`,
    ].join(" ");
    await desk.changes.write("human:owner", {
      id: "pub/all-links",
      type: "Note",
      title: "All Links",
      body: allTargetsBody,
    });

    // Single-target visible concepts so graph degree/orphan can be compared pairwise
    await desk.changes.write("human:owner", {
      id: "pub/link-a",
      type: "Note",
      title: "Link A",
      body: `Only [A](../${d3Task.id}.md).`,
    });
    await desk.changes.write("human:owner", {
      id: "pub/link-b",
      type: "Note",
      title: "Link B",
      body: `Only [B](../${nonexistentTaskId}.md).`,
    });
    await desk.changes.write("human:owner", {
      id: "pub/link-c",
      type: "Note",
      title: "Link C",
      body: "Only [C](../secret/doc.md).",
    });
    await desk.changes.write("human:owner", {
      id: "pub/link-d",
      type: "Note",
      title: "Link D",
      body: `Only [D](../${nonexistentSecretId}.md).`,
    });
    await desk.changes.write("human:owner", {
      id: "pub/link-e",
      type: "Note",
      title: "Link E",
      body: "Only [E](./ghost.md).",
    });

    // Visible claimable task linking to all 5 targets + pub/anchor, plus refs to all 5 targets
    const claimAllTask = await desk.tasks.taskCreate("human:owner", {
      title: "Claim All Links",
      body: [
        "Context:",
        "[Anchor](../pub/anchor.md),",
        `[A](../${d3Task.id}.md),`,
        `[B](../${nonexistentTaskId}.md),`,
        "[C](../secret/doc.md),",
        `[D](../${nonexistentSecretId}.md),`,
        `[E](../${nonexistentPubId}.md).`,
      ].join(" "),
      project: "projects/open",
      assignee: "agent:f2",
      refs: [
        { type: "doc", url: `/${d3Task.id}`, name: "Ref A" },
        { type: "doc", url: `/${nonexistentTaskId}`, name: "Ref B" },
        { type: "doc", url: "/secret/doc", name: "Ref C" },
        { type: "doc", url: `/${nonexistentSecretId}`, name: "Ref D" },
        { type: "doc", url: `/${nonexistentPubId}`, name: "Ref E" },
      ],
    });
    const claimPairA = await desk.tasks.taskCreate("human:owner", {
      title: "Claim Pair A",
      body: `See [A](../${d3Task.id}.md) and [Anchor](../pub/anchor.md).`,
      project: "projects/open",
      assignee: "agent:f2",
    });
    const claimPairB = await desk.tasks.taskCreate("human:owner", {
      title: "Claim Pair B",
      body: `See [B](../${nonexistentTaskId}.md) and [Anchor](../pub/anchor.md).`,
      project: "projects/open",
      assignee: "agent:f2",
    });
    const claimPairC = await desk.tasks.taskCreate("human:owner", {
      title: "Claim Pair C",
      body: "See [C](../secret/doc.md) and [Anchor](../pub/anchor.md).",
      project: "projects/open",
      assignee: "agent:f2",
    });
    const claimPairD = await desk.tasks.taskCreate("human:owner", {
      title: "Claim Pair D",
      body: `See [D](../${nonexistentSecretId}.md) and [Anchor](../pub/anchor.md).`,
      project: "projects/open",
      assignee: "agent:f2",
    });

    clock.advance(1000);
    await desk.changes.tag("human:owner", "f2-v1");
    clock.advance(1000);
    // Unrelated later write so as_of=f2-v1 exercises historical reconstruction.
    await desk.changes.write("human:owner", {
      id: "pub/later",
      type: "Note",
      title: "Later",
      body: "Written after tag.",
    });

    const app = createApp({ desk, authMode: "token" });
    const server = await startNodeServer({ desk, host: "127.0.0.1", port: 0, authMode: "token" });
    cleanups.push(() => server.close());
    const mcp = new Client({ name: "acl-f2-test", version: "0.0.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${tok}` } },
      }),
    );
    cleanups.push(() => mcp.close());

    // 1. read.links & task.refs & backlinks (current and as_of, REST and MCP)
    const expectedAllLinks = ["pub/anchor", d3Task.id, nonexistentTaskId, nonexistentPubId];
    for (const asOf of [undefined, "f2-v1"] as const) {
      const q = asOf ? `?as_of=${asOf}` : "";
      const qAnd = asOf ? `&as_of=${asOf}` : "";
      const mcpAsOf = asOf ? { as_of: asOf } : {};

      // REST read.links: (a) and (b) both kept; (c) and (d) both omitted; (e) kept
      const restAll = (await (
        await req(app, "GET", `/api/v1/concepts/pub/all-links${q}`, { token: tok })
      ).json()) as Concept;
      expect(restAll.links).toEqual(expectedAllLinks);

      const restA = (await (
        await req(app, "GET", `/api/v1/concepts/pub/link-a${q}`, { token: tok })
      ).json()) as Concept;
      const restB = (await (
        await req(app, "GET", `/api/v1/concepts/pub/link-b${q}`, { token: tok })
      ).json()) as Concept;
      const restC = (await (
        await req(app, "GET", `/api/v1/concepts/pub/link-c${q}`, { token: tok })
      ).json()) as Concept;
      const restD = (await (
        await req(app, "GET", `/api/v1/concepts/pub/link-d${q}`, { token: tok })
      ).json()) as Concept;
      const restE = (await (
        await req(app, "GET", `/api/v1/concepts/pub/link-e${q}`, { token: tok })
      ).json()) as Concept;
      expect(restA.links).toEqual([d3Task.id]);
      expect(restB.links).toEqual([nonexistentTaskId]);
      expect(restC.links).toEqual([]);
      expect(restD.links).toEqual([]);
      expect(restE.links).toEqual([nonexistentPubId]);

      // REST task.refs: same prefix-only parity ((a)/(b)/(e) kept; (c)/(d) dropped)
      const restClaimTask = (await (
        await req(app, "GET", `/api/v1/concepts/${claimAllTask.id}${q}`, { token: tok })
      ).json()) as Concept;
      expect(restClaimTask.task?.refs).toEqual([
        { type: "doc", url: `/${d3Task.id}`, name: "Ref A" },
        { type: "doc", url: `/${nonexistentTaskId}`, name: "Ref B" },
        { type: "doc", url: `/${nonexistentPubId}`, name: "Ref E" },
      ]);

      // REST direct read of all 5 targets => 404 NOT_FOUND ((a)===(b), (c)===(d))
      for (const [hiddenId, ghostId] of [
        [d3Task.id, nonexistentTaskId],
        ["secret/doc", nonexistentSecretId],
      ] as const) {
        const rHidden = await req(app, "GET", `/api/v1/concepts/${hiddenId}${q}`, { token: tok });
        const rGhost = await req(app, "GET", `/api/v1/concepts/${ghostId}${q}`, { token: tok });
        expect(rHidden.status).toBe(404);
        expect(rGhost.status).toBe(404);
        expect(normalizeIdInError(await parseErr(rHidden), hiddenId)).toEqual(
          normalizeIdInError(await parseErr(rGhost), ghostId),
        );
      }

      // REST backlinks: sources (a) D3-hidden task and (c) prefix-hidden concept are BOTH omitted
      const restBacklinks = (await (
        await req(app, "GET", `/api/v1/concepts/pub/target-backlinks?with_backlinks=true${qAnd}`, {
          token: tok,
        })
      ).json()) as Concept;
      expect(restBacklinks.backlinks).toEqual(["pub/anchor"]);

      // MCP read.links, direct read missing, task.refs, and backlinks
      const mcpBatch = await callOk(mcp, "read", {
        ids: [
          "pub/all-links",
          "pub/link-a",
          "pub/link-b",
          "pub/link-c",
          "pub/link-d",
          "pub/link-e",
          "pub/target-backlinks",
          claimAllTask.id,
          d3Task.id,
          nonexistentTaskId,
          "secret/doc",
          nonexistentSecretId,
          nonexistentPubId,
        ],
        with_backlinks: true,
        ...mcpAsOf,
      });
      const byId = new Map(mcpBatch.concepts.map((c) => [c.id, c]));
      expect(byId.get("pub/all-links")?.links).toEqual(expectedAllLinks);
      expect(byId.get("pub/link-a")?.links).toEqual([d3Task.id]);
      expect(byId.get("pub/link-b")?.links).toEqual([nonexistentTaskId]);
      expect(byId.get("pub/link-c")?.links).toEqual([]);
      expect(byId.get("pub/link-d")?.links).toEqual([]);
      expect(byId.get("pub/link-e")?.links).toEqual([nonexistentPubId]);
      expect(byId.get("pub/target-backlinks")?.backlinks).toEqual(["pub/anchor"]);
      expect(byId.get(claimAllTask.id)?.task?.refs).toEqual([
        { type: "doc", url: `/${d3Task.id}`, name: "Ref A" },
        { type: "doc", url: `/${nonexistentTaskId}`, name: "Ref B" },
        { type: "doc", url: `/${nonexistentPubId}`, name: "Ref E" },
      ]);
      expect(mcpBatch.missing).toEqual([
        d3Task.id,
        nonexistentTaskId,
        "secret/doc",
        nonexistentSecretId,
        nonexistentPubId,
      ]);
    }

    // 2. Graph degree/orphan of linking nodes and targets (current and as_of)
    for (const asOf of [undefined, "f2-v1"] as const) {
      const q = asOf ? `?as_of=${asOf}` : "";
      const qAnd = asOf ? `&as_of=${asOf}` : "";
      const graph = (await (
        await req(app, "GET", `/api/v1/graph${q}`, { token: tok })
      ).json()) as GraphResult;
      const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

      // None of (a)-(e) appear as nodes or edge endpoints
      for (const tid of [
        d3Task.id,
        nonexistentTaskId,
        "secret/doc",
        nonexistentSecretId,
        nonexistentPubId,
      ]) {
        expect(nodeById.has(tid)).toBe(false);
        expect(graph.edges.some((e) => e.source === tid || e.target === tid)).toBe(false);
      }

      // Pairwise linking nodes: (a) === (b), (c) === (d), and (e) all have degree 0, orphan true
      for (const lid of ["pub/link-a", "pub/link-b", "pub/link-c", "pub/link-d", "pub/link-e"]) {
        expect(nodeById.get(lid)?.degree).toBe(0);
        expect(nodeById.get(lid)?.orphan).toBe(true);
      }
      // pub/all-links has degree 1 (only pub/anchor) and pub/target-backlinks has degree 1 (only pub/anchor)
      expect(nodeById.get("pub/all-links")?.degree).toBe(1);
      expect(nodeById.get("pub/all-links")?.orphan).toBe(false);
      expect(nodeById.get("pub/target-backlinks")?.degree).toBe(1);
      expect(nodeById.get("pub/target-backlinks")?.orphan).toBe(false);

      // Centered graph on (a) vs (b) and (c) vs (d): identical 404 NOT_FOUND
      for (const [hiddenId, ghostId] of [
        [d3Task.id, nonexistentTaskId],
        ["secret/doc", nonexistentSecretId],
      ] as const) {
        const gHidden = await req(
          app,
          "GET",
          `/api/v1/graph?center=${encodeURIComponent(hiddenId)}${qAnd}`,
          { token: tok },
        );
        const gGhost = await req(
          app,
          "GET",
          `/api/v1/graph?center=${encodeURIComponent(ghostId)}${qAnd}`,
          { token: tok },
        );
        expect(gHidden.status).toBe(404);
        expect(gGhost.status).toBe(404);
        expect(normalizeIdInError(await parseErr(gHidden), hiddenId)).toEqual(
          normalizeIdInError(await parseErr(gGhost), ghostId),
        );
      }
    }

    // 3. write.broken_links (REST PUT and MCP write)
    const restWriteAll = await req(app, "PUT", "/api/v1/concepts/pub/write-all-rest", {
      token: tok,
      body: { type: "Note", title: "Write All REST", body: allTargetsBody },
    });
    expect(restWriteAll.status).toBe(201);
    const restWriteAllJson = (await restWriteAll.json()) as { broken_links: string[] };
    expect(restWriteAllJson.broken_links).toEqual([
      d3Task.id,
      nonexistentTaskId,
      "secret/doc",
      nonexistentSecretId,
      nonexistentPubId,
    ]);

    const mcpWriteAll = await callOk(mcp, "write", {
      id: "pub/write-all-mcp",
      type: "Note",
      title: "Write All MCP",
      body: allTargetsBody,
    });
    expect(mcpWriteAll.broken_links).toEqual([
      d3Task.id,
      nonexistentTaskId,
      "secret/doc",
      nonexistentSecretId,
      nonexistentPubId,
    ]);

    // 4. export (current and as_of, REST and MCP)
    for (const asOf of [undefined, "f2-v1"] as const) {
      const q = asOf ? `?as_of=${asOf}` : "";
      const restExpRes = await req(app, "GET", `/api/v1/export${q}`, { token: tok });
      expect(restExpRes.status).toBe(200);
      const restFiles = extractTarGzEntries(new Uint8Array(await restExpRes.arrayBuffer()));

      const mcpExpRes = await callOk(mcp, "export", asOf ? { as_of: asOf } : {});
      const mcpFiles = extractTarGzEntries(Buffer.from(mcpExpRes.data, "base64"));

      for (const files of [restFiles, mcpFiles]) {
        for (const tid of [
          d3Task.id,
          nonexistentTaskId,
          "secret/doc",
          nonexistentSecretId,
          nonexistentPubId,
        ]) {
          expect(files.has(`${tid}.md`)).toBe(false);
        }
        const indexMd = files.get("index.md") ?? "";
        const logMd = files.get("log.md") ?? "";
        expect(indexMd).not.toContain(d3Task.id);
        expect(indexMd).not.toContain("secret/doc");
        expect(logMd).not.toContain(d3Task.id);
        expect(logMd).not.toContain("secret/doc");

        // Task refs exported in frontmatter keep (a)/(b)/(e) and omit (c)/(d)
        const claimTaskMd = files.get(`${claimAllTask.id}.md`) ?? "";
        const claimTaskFrontmatter = claimTaskMd.split("---")[1] ?? "";
        expect(claimTaskFrontmatter).toContain(`/${d3Task.id}`);
        expect(claimTaskFrontmatter).toContain(`/${nonexistentTaskId}`);
        expect(claimTaskFrontmatter).toContain(`/${nonexistentPubId}`);
        expect(claimTaskFrontmatter).not.toContain("/secret/doc");
        expect(claimTaskFrontmatter).not.toContain(`/${nonexistentSecretId}`);
      }
    }

    // 5. Sleeper role is incompatible with restrictive ACL (legacy sleeper fails sleep_begin with FORBIDDEN)
    await expect(desk.actors.grantRole("agent:f2", "sleeper")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    // 6. task_claim context & links (REST and MCP)
    const checkClaim = (claimed: TaskClaimResult, expectedLinks: string[]) => {
      expect(claimed.task.links).toEqual(expectedLinks);
      expect(claimed.context.map((c) => c.id)).toEqual(["pub/anchor"]);
    };

    // REST claim on claimAllTask + pairwise (a)/(b) and (c)/(d)
    const restClaimAll = (await (
      await req(app, "POST", "/api/v1/tasks/claim", { token: tok, body: { id: claimAllTask.id } })
    ).json()) as TaskClaimResult;
    checkClaim(restClaimAll, expectedAllLinks);

    const restClaimA = (await (
      await req(app, "POST", "/api/v1/tasks/claim", { token: tok, body: { id: claimPairA.id } })
    ).json()) as TaskClaimResult;
    const restClaimB = (await (
      await req(app, "POST", "/api/v1/tasks/claim", { token: tok, body: { id: claimPairB.id } })
    ).json()) as TaskClaimResult;
    checkClaim(restClaimA, [d3Task.id, "pub/anchor"]);
    checkClaim(restClaimB, [nonexistentTaskId, "pub/anchor"]);

    const restClaimC = (await (
      await req(app, "POST", "/api/v1/tasks/claim", { token: tok, body: { id: claimPairC.id } })
    ).json()) as TaskClaimResult;
    const restClaimD = (await (
      await req(app, "POST", "/api/v1/tasks/claim", { token: tok, body: { id: claimPairD.id } })
    ).json()) as TaskClaimResult;
    checkClaim(restClaimC, ["pub/anchor"]);
    checkClaim(restClaimD, ["pub/anchor"]);

    // Release tasks so MCP task_claim can claim the same tasks cleanly
    for (const tid of [
      claimAllTask.id,
      claimPairA.id,
      claimPairB.id,
      claimPairC.id,
      claimPairD.id,
    ]) {
      await desk.tasks.taskUpdate("agent:f2", { id: tid, state: "open" });
    }

    const mcpClaimAll = await callOk(mcp, "task_claim", { id: claimAllTask.id });
    checkClaim(mcpClaimAll as unknown as TaskClaimResult, expectedAllLinks);
    const mcpClaimA = await callOk(mcp, "task_claim", { id: claimPairA.id });
    const mcpClaimB = await callOk(mcp, "task_claim", { id: claimPairB.id });
    checkClaim(mcpClaimA as unknown as TaskClaimResult, [d3Task.id, "pub/anchor"]);
    checkClaim(mcpClaimB as unknown as TaskClaimResult, [nonexistentTaskId, "pub/anchor"]);
    const mcpClaimC = await callOk(mcp, "task_claim", { id: claimPairC.id });
    const mcpClaimD = await callOk(mcp, "task_claim", { id: claimPairD.id });
    checkClaim(mcpClaimC as unknown as TaskClaimResult, ["pub/anchor"]);
    checkClaim(mcpClaimD as unknown as TaskClaimResult, ["pub/anchor"]);
  });

  it("rejects creating new concepts under tasks/ via generic write/PUT across REST, MCP, and batch writes (F1)", async () => {
    const clock = createFakeClock("2026-12-17T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    const d3Agent = await desk.actors.addActor("agent:d3-writer", { withToken: true });
    const roTasksAgent = await desk.actors.addActor("agent:ro-tasks", { withToken: true });
    const noTasksAgent = await desk.actors.addActor("agent:no-tasks", { withToken: true });
    const d3Tok = d3Agent.token ?? "";
    const roTok = roTasksAgent.token ?? "";
    const noTok = noTasksAgent.token ?? "";

    // agent:d3-writer can write tasks/, cannot see projects/secret
    await desk.acl.set("agent:d3-writer", "projects/secret", "none");
    // agent:ro-tasks has read-only on tasks/ AND hidden projects/secret (FORBIDDEN must win before INVALID_INPUT)
    await desk.acl.set("agent:ro-tasks", "tasks/", "read");
    await desk.acl.set("agent:ro-tasks", "projects/secret", "none");
    // agent:no-tasks has none on tasks/ (NOT_FOUND must win before INVALID_INPUT)
    await desk.acl.set("agent:no-tasks", "tasks/", "none");

    await desk.projects.projectCreate("human:owner", {
      slug: "secret",
      title: "Secret Project",
      goal: "Hidden",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open",
      title: "Open Project",
      goal: "Visible",
    });
    const hiddenD3Task = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden D3 Task",
      body: "Secret work",
      project: "projects/secret",
    });
    const visibleTask = await desk.tasks.taskCreate("human:owner", {
      title: "Visible Task",
      body: "Initial body",
      project: "projects/open",
    });
    const deletedTask = await desk.tasks.taskCreate("human:owner", {
      title: "To Be Deleted",
      body: "Will be tombstoned",
      project: "projects/open",
    });
    await desk.changes.delete("human:owner", { id: deletedTask.id });

    // --- 1. Local mode (no ACL, no token): REST & MCP reject new tasks/ creates ---
    const localApp = createApp({ desk, authMode: "local" });
    const localServer = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      authMode: "local",
    });
    cleanups.push(() => localServer.close());
    const localMcp = new Client({ name: "acl-f1-local", version: "0.0.0" });
    await localMcp.connect(
      new StreamableHTTPClientTransport(new URL(`${localServer.url}/mcp`), {
        requestInit: { headers: { [ACTOR_HEADER]: "human:owner" } },
      }),
    );
    cleanups.push(() => localMcp.close());

    for (const badId of ["tasks/t-new", "tasks", deletedTask.id]) {
      const restRes = await req(localApp, "PUT", `/api/v1/concepts/${badId}`, {
        actor: "human:owner",
        body: { type: "Task", body: "Should fail" },
      });
      expect(restRes.status).toBe(400);
      const restErr = await parseErr(restRes);
      expect(restErr.error.code).toBe("INVALID_INPUT");
      expect(restErr.error.message).toContain("task_create");

      const mcpErr = await callErr(localMcp, "write", {
        id: badId,
        type: "Task",
        body: "Should fail",
      });
      expect(mcpErr.error.code).toBe("INVALID_INPUT");
      expect(mcpErr.error.message).toContain("task_create");
    }

    // Batch write rejects atomically when any item creates a new concept under tasks/
    await expect(
      desk.changes.writeBatch("human:owner", [
        { id: "notes/batch-ok", type: "Note", body: "Should roll back" },
        { id: "tasks/t-batch1", type: "Task", body: "Should fail" },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await desk.changes.read({ ids: ["notes/batch-ok"] })).missing).toEqual([
      "notes/batch-ok",
    ]);

    // Updating an existing visible task via REST PUT & MCP write still works
    const restUpdateVis = await req(localApp, "PUT", `/api/v1/concepts/${visibleTask.id}`, {
      actor: "human:owner",
      body: { type: "Task", title: "Visible Task", body: "Updated via REST", expected_version: 1 },
    });
    expect(restUpdateVis.status).toBe(200);
    expect(((await restUpdateVis.json()) as { version: number }).version).toBe(2);

    const mcpUpdateVis = await callOk(localMcp, "write", {
      id: visibleTask.id,
      type: "Task",
      title: "Visible Task",
      body: "Updated via MCP",
      expected_version: 2,
    });
    expect(mcpUpdateVis.version).toBe(3);
    const readVis = await desk.changes.read({ ids: [visibleTask.id] });
    expect(readVis.concepts[0]?.body).toBe("Updated via MCP");
    expect(readVis.concepts[0]?.task?.project).toBe("projects/open");

    // Non-task concepts (including sibling prefix "tasks-notes/a") create & update unchanged
    const restNonTask = await req(localApp, "PUT", "/api/v1/concepts/tasks-notes/a", {
      actor: "human:owner",
      body: { type: "Note", body: "Allowed sibling prefix" },
    });
    expect(restNonTask.status).toBe(201);
    const mcpNonTask = await callOk(localMcp, "write", {
      id: "tasks-notes/a",
      type: "Note",
      body: "Updated sibling prefix",
      expected_version: 1,
    });
    expect(mcpNonTask.version).toBe(2);

    // --- 2. Token mode with ACL: hidden D3 task === free tasks/t-new across REST & MCP ---
    const tokenApp = createApp({ desk, authMode: "token" });
    const tokenServer = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      authMode: "token",
    });
    cleanups.push(() => tokenServer.close());
    const connectTokenMcp = async (name: string, token: string): Promise<Client> => {
      const client = new Client({ name, version: "0.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${tokenServer.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      cleanups.push(() => client.close());
      return client;
    };
    const d3Mcp = await connectTokenMcp("acl-f1-d3", d3Tok);
    const roMcp = await connectTokenMcp("acl-f1-ro", roTok);
    const noMcp = await connectTokenMcp("acl-f1-no", noTok);

    // 2a. Writable tasks/ prefix: hidden D3 task and free tasks/t-new both return IDENTICAL INVALID_INPUT (no expected_version)
    const restD3Create = await req(tokenApp, "PUT", `/api/v1/concepts/${hiddenD3Task.id}`, {
      token: d3Tok,
      body: { type: "Task", body: "Create probe" },
    });
    const restFreeCreate = await req(tokenApp, "PUT", "/api/v1/concepts/tasks/t-new", {
      token: d3Tok,
      body: { type: "Task", body: "Create probe" },
    });
    expect(restD3Create.status).toBe(400);
    expect(restFreeCreate.status).toBe(400);
    const restD3CreateRaw = await restD3Create.text();
    const restFreeCreateRaw = await restFreeCreate.text();
    expect(restD3CreateRaw.split(hiddenD3Task.id).join("<ID>")).toBe(
      restFreeCreateRaw.split("tasks/t-new").join("<ID>"),
    );
    const restD3CreateErr = ErrorEnvelopeSchema.parse(JSON.parse(restD3CreateRaw));
    const restFreeCreateErr = ErrorEnvelopeSchema.parse(JSON.parse(restFreeCreateRaw));
    expect(restD3CreateErr.error.code).toBe("INVALID_INPUT");
    expect(restD3CreateErr.error.message).toContain("task_create");
    expect(normalizeIdInError(restD3CreateErr, hiddenD3Task.id)).toEqual(
      normalizeIdInError(restFreeCreateErr, "tasks/t-new"),
    );

    const mcpD3CreateRaw = (await d3Mcp.callTool({
      name: "write",
      arguments: {
        id: hiddenD3Task.id,
        type: "Task",
        body: "Create probe",
      },
    })) as ToolCallResult;
    const mcpFreeCreateRaw = (await d3Mcp.callTool({
      name: "write",
      arguments: {
        id: "tasks/t-new",
        type: "Task",
        body: "Create probe",
      },
    })) as ToolCallResult;
    expect(mcpD3CreateRaw.isError).toBe(true);
    expect(mcpFreeCreateRaw.isError).toBe(true);
    expect((mcpD3CreateRaw.content?.[0]?.text ?? "").split(hiddenD3Task.id).join("<ID>")).toBe(
      (mcpFreeCreateRaw.content?.[0]?.text ?? "").split("tasks/t-new").join("<ID>"),
    );
    const mcpD3Create = ErrorEnvelopeSchema.parse(parseToolJson(mcpD3CreateRaw));
    const mcpFreeCreate = ErrorEnvelopeSchema.parse(parseToolJson(mcpFreeCreateRaw));
    expect(mcpD3Create.error.code).toBe("INVALID_INPUT");
    expect(normalizeIdInError(mcpD3Create, hiddenD3Task.id)).toEqual(
      normalizeIdInError(mcpFreeCreate, "tasks/t-new"),
    );

    // With expected_version: hidden D3 task and free tasks/t-new both return IDENTICAL VERSION_CONFLICT (current_version: null)
    const restD3Upd = await req(tokenApp, "PUT", `/api/v1/concepts/${hiddenD3Task.id}`, {
      token: d3Tok,
      body: { type: "Task", body: "Update probe", expected_version: 1 },
    });
    const restFreeUpd = await req(tokenApp, "PUT", "/api/v1/concepts/tasks/t-new", {
      token: d3Tok,
      body: { type: "Task", body: "Update probe", expected_version: 1 },
    });
    expect(restD3Upd.status).toBe(409);
    expect(restFreeUpd.status).toBe(409);
    expect(restD3Upd.status).toBe(restFreeUpd.status);
    const restD3UpdRaw = await restD3Upd.text();
    const restFreeUpdRaw = await restFreeUpd.text();
    expect(restD3UpdRaw.split(hiddenD3Task.id).join("<ID>")).toBe(
      restFreeUpdRaw.split("tasks/t-new").join("<ID>"),
    );
    const restD3UpdErr = ErrorEnvelopeSchema.parse(JSON.parse(restD3UpdRaw));
    expect(restD3UpdErr.error.code).toBe("VERSION_CONFLICT");
    const mcpD3Upd = await callErr(d3Mcp, "write", {
      id: hiddenD3Task.id,
      type: "Task",
      body: "Update probe",
      expected_version: 1,
    });
    const mcpFreeUpd = await callErr(d3Mcp, "write", {
      id: "tasks/t-new",
      type: "Task",
      body: "Update probe",
      expected_version: 1,
    });
    expect(mcpD3Upd.error.code).toBe("VERSION_CONFLICT");
    expect(normalizeIdInError(mcpD3Upd, hiddenD3Task.id)).toEqual(
      normalizeIdInError(mcpFreeUpd, "tasks/t-new"),
    );

    // Updating a visible writable task under ACL still works
    const restAclVisUpd = await req(tokenApp, "PUT", `/api/v1/concepts/${visibleTask.id}`, {
      token: d3Tok,
      body: { type: "Task", title: "Visible Task", body: "Updated under ACL", expected_version: 3 },
    });
    expect(restAclVisUpd.status).toBe(200);
    expect(((await restAclVisUpd.json()) as { version: number }).version).toBe(4);

    // 2b. Read-only tasks/ prefix: FORBIDDEN runs BEFORE INVALID_INPUT (and hides D3 existence)
    for (const targetId of [hiddenD3Task.id, "tasks/t-new", visibleTask.id]) {
      const restRo = await req(tokenApp, "PUT", `/api/v1/concepts/${targetId}`, {
        token: roTok,
        body: { type: "Task", body: "Denied" },
      });
      expect(restRo.status).toBe(403);
      expect((await parseErr(restRo)).error.code).toBe("FORBIDDEN");

      const mcpRo = await callErr(roMcp, "write", { id: targetId, type: "Task", body: "Denied" });
      expect(mcpRo.error.code).toBe("FORBIDDEN");
    }

    // 2c. None tasks/ prefix: NOT_FOUND runs BEFORE INVALID_INPUT (both hidden D3 and free get NOT_FOUND)
    for (const targetId of [hiddenD3Task.id, "tasks/t-new"]) {
      const restNo = await req(tokenApp, "PUT", `/api/v1/concepts/${targetId}`, {
        token: noTok,
        body: { type: "Task", body: "Denied" },
      });
      expect(restNo.status).toBe(404);
      expect((await parseErr(restNo)).error.code).toBe("NOT_FOUND");

      const mcpNo = await callErr(noMcp, "write", { id: targetId, type: "Task", body: "Denied" });
      expect(mcpNo.error.code).toBe("NOT_FOUND");
    }

    // --- 3. Internal desk paths (OKF import & revert) still create/restore tasks under tasks/ ---
    const imported = await importFiles(desk.changes, "human:owner", [
      {
        path: "tasks/t-imp001.md",
        content: [
          "---",
          "type: Task",
          "title: Imported Task",
          "task:",
          "  kind: task",
          "  state: open",
          "  created_by: human:owner",
          "  project: projects/open",
          "---",
          "Imported via OKF bundle.",
        ].join("\n"),
      },
    ]);
    expect(imported.created).toBe(1);
    expect(imported.concepts).toContain("tasks/t-imp001");
    const importedRead = await desk.changes.read({ ids: ["tasks/t-imp001"] });
    expect(importedRead.concepts[0]?.task?.project).toBe("projects/open");

    // Reverting tombstoned task restores it cleanly
    const reverted = await desk.changes.revert("human:owner", `${deletedTask.id}@1`);
    expect(reverted.reverted).toHaveLength(1);
    expect((await desk.changes.read({ ids: [deletedTask.id] })).concepts).toHaveLength(1);
  });

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(IS_POSTGRES_TEST)(
    "enforces SQL-level search ACL over REST and MCP under heavy hidden matches while leaving local and public-read modes unaffected (#93)",
    async () => {
      const clock = createFakeClock("2026-12-17T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      await desk.actors.addActor("human:owner");
      const scoped = await desk.actors.addActor("agent:scoped", { withToken: true });
      const denied = await desk.actors.addActor("agent:denied", { withToken: true });
      const scopedTok = requireToken(scoped);
      const deniedTok = requireToken(denied);

      await desk.projects.projectCreate("human:owner", {
        slug: "hidden-proj",
        title: "Hidden Project",
        goal: "Confidential obsidian-search-key",
      });
      await desk.projects.projectCreate("human:owner", {
        slug: "open-proj",
        title: "Open Project",
        goal: "Public obsidian-search-key",
      });
      const hiddenD3Task = await desk.tasks.taskCreate("human:owner", {
        title: "Hidden D3 Task obsidian-search-key",
        body: "Must not appear in search.",
        project: "projects/hidden-proj",
      });
      const visibleTask = await desk.tasks.taskCreate("human:owner", {
        title: "Visible Task obsidian-search-key",
        body: "Visible task in open project.",
        project: "projects/open-proj",
      });

      const hiddenBatch = Array.from({ length: 60 }, (_, i) => ({
        id: `secret/match-${String(i).padStart(2, "0")}`,
        type: "Policy",
        title: `Obsidian-search-key strong ${i}`,
        description: `Obsidian-search-key strong ${i}`,
        body: `Obsidian-search-key repeated obsidian-search-key ${i}.`,
      }));
      await desk.changes.writeBatch("human:owner", [
        ...hiddenBatch,
        {
          id: "pub/visible-doc",
          type: "Note",
          title: "General public doc",
          body: "Mentions obsidian-search-key once.",
        },
      ]);

      await desk.acl.set("agent:scoped", "", "none");
      await desk.acl.set("agent:scoped", "pub/", "read");
      await desk.acl.set("agent:scoped", "projects/open-proj", "read");
      await desk.acl.set("agent:scoped", "tasks/", "read");
      await desk.acl.set("agent:denied", "", "none");

      const tokenApp = createApp({ desk, authMode: "token" });
      const tokenServer = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        authMode: "token",
      });
      cleanups.push(() => tokenServer.close());

      const connectMcp = async (name: string, token: string): Promise<Client> => {
        const client = new Client({ name, version: "0.0.0" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${tokenServer.url}/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${token}` } },
          }),
        );
        cleanups.push(() => client.close());
        return client;
      };
      const scopedMcp = await connectMcp("acl-search-scoped", scopedTok);
      const deniedMcp = await connectMcp("acl-search-denied", deniedTok);

      // 1. Token REST + MCP: returns only visible concepts & open-project task, never secret/ or D3-hidden task
      const restScoped = (await (
        await req(tokenApp, "GET", "/api/v1/search?q=obsidian-search-key&limit=20", {
          token: scopedTok,
        })
      ).json()) as SearchResult;
      const mcpScoped = await callOk(scopedMcp, "search", {
        query: "obsidian-search-key",
        limit: 20,
      });
      expect(restScoped.hits.map((h) => h.id)).toEqual(mcpScoped.hits.map((h) => h.id));
      const visibleIds = new Set(restScoped.hits.map((h) => h.id));
      expect(visibleIds).toEqual(
        new Set(["pub/visible-doc", "projects/open-proj", visibleTask.id]),
      );
      expect(visibleIds.has(hiddenD3Task.id)).toBe(false);

      // 2. Negative case: all-deny actor gets empty hits on REST & MCP
      const restDenied = (await (
        await req(tokenApp, "GET", "/api/v1/search?q=obsidian-search-key&limit=20", {
          token: deniedTok,
        })
      ).json()) as SearchResult;
      const mcpDenied = await callOk(deniedMcp, "search", {
        query: "obsidian-search-key",
        limit: 20,
      });
      expect(restDenied.hits).toEqual([]);
      expect(mcpDenied.hits).toEqual([]);

      // 3. Local mode without token is unaffected and sees secret/ matches
      const localApp = createApp({ desk, authMode: "local" });
      const localRes = (await (
        await req(localApp, "GET", "/api/v1/search?q=obsidian-search-key&limit=10", {
          actor: "human:owner",
        })
      ).json()) as SearchResult;
      expect(localRes.hits).toHaveLength(10);
      expect(localRes.hits.some((h) => h.id.startsWith("secret/match-"))).toBe(true);

      // 4. Anonymous public-read mode bypasses ACL and remains unaffected
      const publicApp = createApp({ desk, authMode: "public-read" });
      const publicRes = (await (
        await req(publicApp, "GET", "/api/v1/search?q=obsidian-search-key&limit=10")
      ).json()) as SearchResult;
      expect(publicRes.hits).toHaveLength(10);
      expect(publicRes.hits.some((h) => h.id.startsWith("secret/match-"))).toBe(true);
    },
  );

  it("handles >11,000 ACL rules without SQLite variable-limit errors across REST and MCP (#93)", async () => {
    const clock = createFakeClock("2026-12-17T12:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    const largeActor = await desk.actors.addActor("agent:large-acl", { withToken: true });
    const smallActor = await desk.actors.addActor("agent:small-acl", { withToken: true });
    const largeTok = requireToken(largeActor);
    const smallTok = requireToken(smallActor);

    await desk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Visible large-acl-needle",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "hidden-proj",
      title: "Hidden Project",
      goal: "Secret large-acl-needle",
    });
    const visibleTask = await desk.tasks.taskCreate("human:owner", {
      title: "Visible Task large-acl-needle",
      body: "Visible task body.",
      project: "projects/open-proj",
    });
    const hiddenD3Task = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden D3 Task large-acl-needle",
      body: "Hidden by D3 project.",
      project: "projects/hidden-proj",
    });
    const hiddenOwnTask = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden Own-Id Task large-acl-needle",
      body: "Hidden by own id.",
      project: "projects/open-proj",
    });
    await desk.changes.writeBatch("human:owner", [
      {
        id: "pub/visible-doc",
        type: "Note",
        title: "Visible Doc",
        body: "Contains large-acl-needle for search.",
      },
      {
        id: "secret/hidden-doc",
        type: "Note",
        title: "Hidden Doc",
        body: "Contains large-acl-needle confidential.",
      },
    ]);

    // Small-rule control actor (5 rules <= ACL_SQL_MAX_RULES)
    await desk.acl.set("agent:small-acl", "", "none");
    await desk.acl.set("agent:small-acl", "pub/", "read");
    await desk.acl.set("agent:small-acl", "projects/open-proj", "read");
    await desk.acl.set("agent:small-acl", "tasks/", "read");
    await desk.acl.set("agent:small-acl", hiddenOwnTask.id, "none");

    // Large-rule actor (>11,000 rules: same 5 base rules + 11,002 x/rI read rules)
    await desk.storage.transaction(async (tx) => {
      const baseEntries: [string, string][] = [
        ["", "none"],
        ["pub/", "read"],
        ["projects/open-proj", "read"],
        ["tasks/", "read"],
        [hiddenOwnTask.id, "none"],
      ];
      for (const [prefix, access] of baseEntries) {
        await tx.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
          "agent:large-acl",
          prefix,
          access,
        ]);
      }
      const totalExtra = 11_002;
      const chunkSize = 500;
      for (let start = 0; start < totalExtra; start += chunkSize) {
        const end = Math.min(start + chunkSize, totalExtra);
        const placeholders: string[] = [];
        const params: string[] = [];
        for (let i = start; i < end; i++) {
          placeholders.push("(?, ?, ?)");
          params.push("agent:large-acl", `x/r${i}`, "read");
        }
        await tx.run(
          `INSERT INTO acl (actor, prefix, access) VALUES ${placeholders.join(", ")}`,
          params,
        );
      }
    });

    const tokenApp = createApp({ desk, authMode: "token" });
    const tokenServer = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      authMode: "token",
    });
    cleanups.push(() => tokenServer.close());

    const connectMcp = async (name: string, token: string): Promise<Client> => {
      const client = new Client({ name, version: "0.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${tokenServer.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      cleanups.push(() => client.close());
      return client;
    };
    const largeMcp = await connectMcp("acl-large-mcp", largeTok);
    const smallMcp = await connectMcp("acl-small-mcp", smallTok);

    // 1. REST GET /api/v1/tasks
    const largeTasksRes = await req(tokenApp, "GET", "/api/v1/tasks", { token: largeTok });
    const smallTasksRes = await req(tokenApp, "GET", "/api/v1/tasks", { token: smallTok });
    expect(largeTasksRes.status).toBe(200);
    expect(smallTasksRes.status).toBe(200);
    const largeTasks = (await largeTasksRes.json()) as { tasks: { id: string }[] };
    const smallTasks = (await smallTasksRes.json()) as { tasks: { id: string }[] };
    expect(largeTasks.tasks.map((t) => t.id)).toEqual([visibleTask.id]);
    expect(largeTasks.tasks.map((t) => t.id)).toEqual(smallTasks.tasks.map((t) => t.id));

    // 2. REST GET /api/v1/search (Deferred to #63 PostgreSQL FTS)
    let largeSearch: SearchResult | undefined;
    if (!IS_POSTGRES_TEST) {
      const largeSearchRes = await req(
        tokenApp,
        "GET",
        "/api/v1/search?q=large-acl-needle&limit=20",
        {
          token: largeTok,
        },
      );
      const smallSearchRes = await req(
        tokenApp,
        "GET",
        "/api/v1/search?q=large-acl-needle&limit=20",
        {
          token: smallTok,
        },
      );
      expect(largeSearchRes.status).toBe(200);
      expect(smallSearchRes.status).toBe(200);
      largeSearch = (await largeSearchRes.json()) as SearchResult;
      const smallSearch = (await smallSearchRes.json()) as SearchResult;
      expect(largeSearch).toEqual(smallSearch);
      const searchIds = new Set(largeSearch.hits.map((h) => h.id));
      expect(searchIds).toEqual(new Set(["pub/visible-doc", "projects/open-proj", visibleTask.id]));
      expect(searchIds.has("secret/hidden-doc")).toBe(false);
      expect(searchIds.has("projects/hidden-proj")).toBe(false);
      expect(searchIds.has(hiddenD3Task.id)).toBe(false);
      expect(searchIds.has(hiddenOwnTask.id)).toBe(false);
    }

    // 3. REST GET /api/v1/concepts/<visible id> (200) and hidden id (404)
    const largeConceptRes = await req(tokenApp, "GET", "/api/v1/concepts/pub/visible-doc", {
      token: largeTok,
    });
    const smallConceptRes = await req(tokenApp, "GET", "/api/v1/concepts/pub/visible-doc", {
      token: smallTok,
    });
    expect(largeConceptRes.status).toBe(200);
    expect(smallConceptRes.status).toBe(200);
    expect(await largeConceptRes.json()).toEqual(await smallConceptRes.json());

    const largeHiddenRes = await req(tokenApp, "GET", "/api/v1/concepts/secret/hidden-doc", {
      token: largeTok,
    });
    expect(largeHiddenRes.status).toBe(404);

    // 4. REST GET /api/v1/orient
    const largeOrientRes = await req(tokenApp, "GET", "/api/v1/orient", { token: largeTok });
    const smallOrientRes = await req(tokenApp, "GET", "/api/v1/orient", { token: smallTok });
    expect(largeOrientRes.status).toBe(200);
    expect(smallOrientRes.status).toBe(200);
    const largeOrient = (await largeOrientRes.json()) as Record<string, unknown>;
    const smallOrient = (await smallOrientRes.json()) as Record<string, unknown>;
    const largeOrientJson = JSON.stringify(largeOrient);
    expect(largeOrientJson).toContain("pub");
    expect(largeOrientJson).not.toContain("secret/hidden-doc");
    expect(largeOrientJson).not.toContain("projects/hidden-proj");
    expect(largeOrientJson).not.toContain(hiddenD3Task.id);
    expect(largeOrientJson).not.toContain(hiddenOwnTask.id);
    expect(largeOrient.actor).toBe("agent:large-acl");
    expect(smallOrient.actor).toBe("agent:small-acl");
    expect({ ...largeOrient, actor: "<actor>" }).toEqual({ ...smallOrient, actor: "<actor>" });

    // 5. MCP search (Deferred to #63 PostgreSQL FTS)
    if (!IS_POSTGRES_TEST && largeSearch !== undefined) {
      const largeMcpSearch = (await callOk(largeMcp, "search", {
        query: "large-acl-needle",
        limit: 20,
      })) as SearchResult;
      const smallMcpSearch = (await callOk(smallMcp, "search", {
        query: "large-acl-needle",
        limit: 20,
      })) as SearchResult;
      expect(largeMcpSearch).toEqual(smallMcpSearch);
      expect(largeMcpSearch.hits.map((h) => h.id)).toEqual(largeSearch.hits.map((h) => h.id));
    }
  });

  it("enforces optional ACL body redaction for read-only concepts across REST and MCP while keeping write-access concepts and default-off mode unchanged (issue #93 point 5)", async () => {
    const clock = createFakeClock("2026-12-18T14:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { withToken: true });
    const mixedActor = await desk.actors.addActor("agent:mixed-redact", { withToken: true });
    const openActor = await desk.actors.addActor("agent:open-redact", { withToken: true });
    const mixedTok = requireToken(mixedActor);
    const openTok = requireToken(openActor);

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "ro-proj",
      title: "RO Project",
      goal: "Read-only",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Writable",
    });

    await desk.changes.write("human:owner", {
      id: "finance/secret-plan",
      type: "Note",
      title: "Secret Plan",
      body: "Top secret plan.",
    });
    const hiddenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden D3 Task",
      body: "Secret task",
      project: "projects/secret-proj",
    });

    const v1Body = `NeedleRedact93 see finance/secret-plan, [Plan](../finance/secret-plan.md), [[finance/secret-plan|Alias]], and ${hiddenTask.id}.`;
    await desk.changes.write("human:owner", {
      id: "pub/ro-doc",
      type: "Note",
      title: "RO Doc",
      body: v1Body,
    });
    await desk.changes.write("human:owner", {
      id: "notes/rw-doc",
      type: "Note",
      title: "RW Doc",
      body: v1Body,
    });
    const roTask = await desk.tasks.taskCreate("human:owner", {
      title: "RO Task",
      body: `Task body referencing finance/secret-plan and ${hiddenTask.id}.`,
      project: "projects/ro-proj",
    });
    const rwTask = await desk.tasks.taskCreate("human:owner", {
      title: "RW Task",
      body: `Claimable task linking [RO](../pub/ro-doc.md), [RW](../notes/rw-doc.md), and finance/secret-plan.`,
      project: "projects/open-proj",
      assignee: "agent:mixed-redact",
    });

    clock.advance(1000);
    await desk.changes.tag("human:owner", "redact-v1");
    clock.advance(1000);

    const v2Body = `${v1Body}\nUpdate mentioning finance/secret-plan and ${hiddenTask.id}.`;
    await desk.changes.write("human:owner", {
      id: "pub/ro-doc",
      type: "Note",
      title: "RO Doc",
      body: v2Body,
      expected_version: 1,
    });
    await desk.changes.write("human:owner", {
      id: "notes/rw-doc",
      type: "Note",
      title: "RW Doc",
      body: v2Body,
      expected_version: 1,
    });

    await desk.acl.set("agent:mixed-redact", "finance/", "none");
    await desk.acl.set("agent:mixed-redact", "projects/secret-proj", "none");
    await desk.acl.set("agent:mixed-redact", "pub/", "read");
    await desk.acl.set("agent:mixed-redact", "projects/ro-proj", "read");

    const app = createApp({ desk, authMode: "token" });
    const srv = await startNodeServer({ desk, authMode: "token", host: "127.0.0.1", port: 0 });
    cleanups.push(() => srv.close());
    const mixedMcp = new Client({ name: "mixed-redact-mcp", version: "0.0.1" });
    await mixedMcp.connect(
      new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${mixedTok}` } },
      }),
    );
    cleanups.push(() => mixedMcp.close());

    // 1. Default OFF: REST and MCP return read-only body unchanged
    const offRest = (await (
      await req(app, "GET", "/api/v1/concepts/pub/ro-doc", { token: mixedTok })
    ).json()) as Concept;
    expect(offRest.body).toBe(v2Body);
    const offMcp = (await callOk(mixedMcp, "read", { ids: ["pub/ro-doc"] })) as ReadResult;
    expect(offMcp.concepts[0]?.body).toBe(v2Body);

    // 2. Enable acl_body_redaction
    await desk.acl.setBodyRedaction(true);

    // 2a. REST & MCP read (current and as_of)
    for (const asOf of [undefined, "redact-v1"] as const) {
      const q = asOf ? `?as_of=${asOf}` : "";
      const roRest = (await (
        await req(app, "GET", `/api/v1/concepts/pub/ro-doc${q}`, { token: mixedTok })
      ).json()) as Concept;
      const rwRest = (await (
        await req(app, "GET", `/api/v1/concepts/notes/rw-doc${q}`, { token: mixedTok })
      ).json()) as Concept;
      expect(roRest.body).toContain("[redacted]");
      expect(roRest.body).not.toContain("finance/secret-plan");
      expect(roRest.body).not.toContain(hiddenTask.id);
      expect(roRest.body).toContain("Plan");
      expect(roRest.body).toContain("Alias");
      expect(rwRest.body).toBe(asOf ? v1Body : v2Body);

      const mcpRead = (await callOk(mixedMcp, "read", {
        ids: ["pub/ro-doc", "notes/rw-doc"],
        ...(asOf ? { as_of: asOf } : {}),
      })) as ReadResult;
      expect(mcpRead.concepts.find((c) => c.id === "pub/ro-doc")?.body).toBe(roRest.body);
      expect(mcpRead.concepts.find((c) => c.id === "notes/rw-doc")?.body).toBe(rwRest.body);
    }

    // Unrestricted token actor still sees unredacted pub/ro-doc
    const openRest = (await (
      await req(app, "GET", "/api/v1/concepts/pub/ro-doc", { token: openTok })
    ).json()) as Concept;
    expect(openRest.body).toBe(v2Body);

    // 2b. REST & MCP search
    // Deferred to #63 (PostgreSQL FTS)
    if (!IS_POSTGRES_TEST) {
      const restSearch = (await (
        await req(app, "GET", "/api/v1/search?q=NeedleRedact93&limit=10", { token: mixedTok })
      ).json()) as SearchResult;
      const mcpSearch = (await callOk(mixedMcp, "search", {
        query: "NeedleRedact93",
        limit: 10,
      })) as SearchResult;
      for (const res of [restSearch, mcpSearch]) {
        const roHit = res.hits.find((h) => h.id === "pub/ro-doc");
        const rwHit = res.hits.find((h) => h.id === "notes/rw-doc");
        expect(roHit?.snippet).toContain("[redacted]");
        expect(roHit?.snippet).not.toContain("finance/secret-plan");
        expect(roHit?.snippet).not.toContain(hiddenTask.id);
        expect(rwHit?.snippet).toContain("finance/secret-plan");
      }
    }

    // 2c. REST & MCP diff
    const restDiff = (await (
      await req(app, "GET", "/api/v1/concepts/pub/ro-doc/diff?from=1&to=2", { token: mixedTok })
    ).json()) as DiffResult;
    const mcpDiff = (await callOk(mixedMcp, "diff", {
      id: "pub/ro-doc",
      from: 1,
      to: 2,
    })) as DiffResult;
    for (const d of [restDiff, mcpDiff]) {
      expect(d.patch).toContain("[redacted]");
      expect(d.patch).not.toContain("finance/secret-plan");
      expect(d.patch).not.toContain(hiddenTask.id);
    }
    const rwRestDiff = (await (
      await req(app, "GET", "/api/v1/concepts/notes/rw-doc/diff?from=1&to=2", { token: mixedTok })
    ).json()) as DiffResult;
    expect(rwRestDiff.patch).toContain("finance/secret-plan");

    // 2d. REST & MCP task_list
    const restTasks = (
      (await (await req(app, "GET", "/api/v1/tasks", { token: mixedTok })).json()) as {
        tasks: TaskListItem[];
      }
    ).tasks;
    const mcpTasks = ((await callOk(mixedMcp, "task_list", {})) as { tasks: TaskListItem[] }).tasks;
    for (const tasks of [restTasks, mcpTasks]) {
      const roListed = tasks.find((t) => t.id === roTask.id);
      const rwListed = tasks.find((t) => t.id === rwTask.id);
      expect(roListed?.body).toContain("[redacted]");
      expect(roListed?.body).not.toContain("finance/secret-plan");
      expect(roListed?.body).not.toContain(hiddenTask.id);
      expect(rwListed?.body).toContain("finance/secret-plan");
    }

    // 2e. REST & MCP task_claim context
    const restClaim = (await (
      await req(app, "POST", "/api/v1/tasks/claim", {
        token: mixedTok,
        body: { id: rwTask.id },
      })
    ).json()) as TaskClaimResult;
    expect(restClaim.task.body).toContain("finance/secret-plan");
    expect(restClaim.context.find((c) => c.id === "pub/ro-doc")?.body).toContain("[redacted]");
    expect(restClaim.context.find((c) => c.id === "pub/ro-doc")?.body).not.toContain(
      "finance/secret-plan",
    );
    expect(restClaim.context.find((c) => c.id === "notes/rw-doc")?.body).toBe(v2Body);

    await desk.tasks.taskUpdate("agent:mixed-redact", { id: rwTask.id, state: "open" });
    const mcpClaim = (await callOk(mixedMcp, "task_claim", {
      id: rwTask.id,
    })) as unknown as TaskClaimResult;
    expect(mcpClaim.context.find((c) => c.id === "pub/ro-doc")?.body).not.toContain(
      "finance/secret-plan",
    );
    expect(mcpClaim.context.find((c) => c.id === "notes/rw-doc")?.body).toBe(v2Body);

    // 2f. REST & MCP export
    const restExpRes = await req(app, "GET", "/api/v1/export", { token: mixedTok });
    expect(restExpRes.status).toBe(200);
    const restFiles = extractTarGzEntries(new Uint8Array(await restExpRes.arrayBuffer()));
    const mcpExpRes = (await callOk(mixedMcp, "export", {})) as { data: string };
    const mcpFiles = extractTarGzEntries(Buffer.from(mcpExpRes.data, "base64"));
    for (const files of [restFiles, mcpFiles]) {
      const roMd = files.get("pub/ro-doc.md") ?? "";
      const rwMd = files.get("notes/rw-doc.md") ?? "";
      expect(roMd).toContain("[redacted]");
      expect(roMd).not.toContain("finance/secret-plan");
      expect(roMd).not.toContain(hiddenTask.id);
      expect(rwMd).toContain("finance/secret-plan");
      expect(rwMd).toContain(hiddenTask.id);
    }
  });

  it("redacts deleted D3-hidden tasks with as_of and title/description/resource for read-only concepts across REST and MCP", async () => {
    const clock = createFakeClock("2026-12-18T14:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { withToken: true });
    const mixedActor = await desk.actors.addActor("agent:mixed-r1", { withToken: true });
    const mixedTok = requireToken(mixedActor);

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "ro-proj",
      title: "RO Project",
      goal: "Read-only",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Writable",
    });

    await desk.changes.write("human:owner", {
      id: "finance/secret-plan",
      type: "Note",
      title: "Secret Plan",
      body: "Confidential.",
    });
    const deletedHiddenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Soon Deleted D3 Task",
      body: "Hidden task body",
      project: "projects/secret-proj",
    });

    const titleText = `R1TitleAnchor about finance/secret-plan and ${deletedHiddenTask.id}`;
    const descText = `Summary citing finance/secret-plan and ${deletedHiddenTask.id}`;
    const resText = `concepts/${deletedHiddenTask.id}`;
    const bodyText = `Body mentioning ${deletedHiddenTask.id} and [[${deletedHiddenTask.id}]].`;

    await desk.changes.write("human:owner", {
      id: "pub/ro-meta",
      type: "Note",
      title: titleText,
      description: descText,
      resource: resText,
      body: bodyText,
    });
    await desk.changes.write("human:owner", {
      id: "notes/rw-meta",
      type: "Note",
      title: titleText,
      description: descText,
      resource: resText,
      body: bodyText,
    });
    const roTask = await desk.tasks.taskCreate("human:owner", {
      title: `RO task title citing ${deletedHiddenTask.id}`,
      body: "Neutral body.",
      project: "projects/ro-proj",
    });
    const rwTask = await desk.tasks.taskCreate("human:owner", {
      title: `RW task title citing ${deletedHiddenTask.id}`,
      body: "Links [RO](../pub/ro-meta.md) and [RW](../notes/rw-meta.md).",
      project: "projects/open-proj",
      assignee: "agent:mixed-r1",
    });

    // Delete the D3-hidden task and tag after deletion
    await desk.changes.delete("human:owner", { id: deletedHiddenTask.id });
    clock.advance(1000);
    await desk.changes.tag("human:owner", "after-d3-delete");

    await desk.acl.set("agent:mixed-r1", "finance/", "none");
    await desk.acl.set("agent:mixed-r1", "projects/secret-proj", "none");
    await desk.acl.set("agent:mixed-r1", "pub/", "read");
    await desk.acl.set("agent:mixed-r1", "projects/ro-proj", "read");
    await desk.acl.setBodyRedaction(true);

    const app = createApp({ desk, authMode: "token" });
    const srv = await startNodeServer({ desk, authMode: "token", host: "127.0.0.1", port: 0 });
    cleanups.push(() => srv.close());
    const mixedMcp = new Client({ name: "mixed-r1-mcp", version: "0.0.1" });
    await mixedMcp.connect(
      new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${mixedTok}` } },
      }),
    );
    cleanups.push(() => mixedMcp.close());

    const deletedSuffix = deletedHiddenTask.id.slice("tasks/t-".length);

    // 1. REST & MCP read with as_of after deleting the D3-hidden task
    const roRest = (await (
      await req(app, "GET", "/api/v1/concepts/pub/ro-meta?as_of=after-d3-delete", {
        token: mixedTok,
      })
    ).json()) as Concept;
    const rwRest = (await (
      await req(app, "GET", "/api/v1/concepts/notes/rw-meta?as_of=after-d3-delete", {
        token: mixedTok,
      })
    ).json()) as Concept;
    const mcpRead = (await callOk(mixedMcp, "read", {
      ids: ["pub/ro-meta", "notes/rw-meta"],
      as_of: "after-d3-delete",
    })) as ReadResult;

    for (const ro of [roRest, mcpRead.concepts.find((c) => c.id === "pub/ro-meta")]) {
      expect(ro?.title).toContain("[redacted]");
      expect(ro?.title).not.toContain("finance/secret-plan");
      expect(ro?.title).not.toContain(deletedHiddenTask.id);
      expect(ro?.description).toContain("[redacted]");
      expect(ro?.description).not.toContain("finance/secret-plan");
      expect(ro?.description).not.toContain(deletedHiddenTask.id);
      expect(ro?.resource).toBe("[redacted]");
      expect(ro?.body).toContain("[redacted]");
      expect(ro?.body).not.toContain(deletedHiddenTask.id);
    }
    for (const rw of [rwRest, mcpRead.concepts.find((c) => c.id === "notes/rw-meta")]) {
      expect(rw?.title).toBe(titleText);
      expect(rw?.description).toBe(descText);
      expect(rw?.resource).toBe(resText);
      expect(rw?.body).toBe(bodyText);
    }

    // 2. REST & MCP search with as_of: snippet from description redacted, probe returns no ro hit
    const restSearch = (await (
      await req(app, "GET", "/api/v1/search?q=R1TitleAnchor&as_of=after-d3-delete&limit=10", {
        token: mixedTok,
      })
    ).json()) as SearchResult;
    const mcpSearch = (await callOk(mixedMcp, "search", {
      query: "R1TitleAnchor",
      as_of: "after-d3-delete",
      limit: 10,
    })) as SearchResult;
    for (const res of [restSearch, mcpSearch]) {
      const roHit = res.hits.find((h) => h.id === "pub/ro-meta");
      const rwHit = res.hits.find((h) => h.id === "notes/rw-meta");
      expect(roHit?.title).not.toContain(deletedHiddenTask.id);
      expect(roHit?.description).not.toContain(deletedHiddenTask.id);
      expect(roHit?.snippet).toContain("[redacted]");
      expect(roHit?.snippet).not.toContain(deletedHiddenTask.id);
      expect(roHit?.snippet).not.toContain("finance/secret-plan");
      expect(rwHit?.title).toBe(titleText);
      expect(rwHit?.description).toBe(descText);
    }

    const restProbe = (await (
      await req(app, "GET", `/api/v1/search?q=${deletedSuffix}&as_of=after-d3-delete&limit=10`, {
        token: mixedTok,
      })
    ).json()) as SearchResult;
    const mcpProbe = (await callOk(mixedMcp, "search", {
      query: deletedSuffix,
      as_of: "after-d3-delete",
      limit: 10,
    })) as SearchResult;
    for (const probe of [restProbe, mcpProbe]) {
      expect(probe.hits.some((h) => h.id === "pub/ro-meta")).toBe(false);
      expect(probe.hits.some((h) => h.id === roTask.id)).toBe(false);
      expect(probe.hits.some((h) => h.id === "notes/rw-meta")).toBe(true);
    }

    // 3. REST & MCP export with as_of after deleting D3-hidden task
    const restExpRes = await req(app, "GET", "/api/v1/export?as_of=after-d3-delete", {
      token: mixedTok,
    });
    expect(restExpRes.status).toBe(200);
    const restFiles = extractTarGzEntries(new Uint8Array(await restExpRes.arrayBuffer()));
    const mcpExpRes = (await callOk(mixedMcp, "export", { as_of: "after-d3-delete" })) as {
      data: string;
    };
    const mcpFiles = extractTarGzEntries(Buffer.from(mcpExpRes.data, "base64"));
    for (const files of [restFiles, mcpFiles]) {
      const roMd = files.get("pub/ro-meta.md") ?? "";
      const rwMd = files.get("notes/rw-meta.md") ?? "";
      expect(roMd).toContain("[redacted]");
      expect(roMd).not.toContain("finance/secret-plan");
      expect(roMd).not.toContain(deletedHiddenTask.id);
      expect(rwMd).toContain("finance/secret-plan");
      expect(rwMd).toContain(deletedHiddenTask.id);
    }

    // 4. task_list title and task_claim context metadata
    const mcpTasks = ((await callOk(mixedMcp, "task_list", {})) as { tasks: TaskListItem[] }).tasks;
    expect(mcpTasks.find((t) => t.id === roTask.id)?.title).toBe("RO task title citing [redacted]");
    expect(mcpTasks.find((t) => t.id === rwTask.id)?.title).toContain(deletedHiddenTask.id);

    const mcpClaim = (await callOk(mixedMcp, "task_claim", {
      id: rwTask.id,
    })) as unknown as TaskClaimResult;
    const ctxRo = mcpClaim.context.find((c) => c.id === "pub/ro-meta");
    const ctxRw = mcpClaim.context.find((c) => c.id === "notes/rw-meta");
    expect(ctxRo?.title).not.toContain(deletedHiddenTask.id);
    expect(ctxRo?.description).not.toContain(deletedHiddenTask.id);
    expect(ctxRo?.resource).toBe("[redacted]");
    expect(ctxRw?.title).toBe(titleText);
    expect(ctxRw?.description).toBe(descText);
    expect(ctxRw?.resource).toBe(resText);
  });
});
