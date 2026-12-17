import { gunzipSync } from "node:zlib";
import {
  type ChangeSummary,
  type Concept,
  type ConceptListItem,
  createDesk,
  createFakeClock,
  type Desk,
  ErrorEnvelopeSchema,
  type EventItem,
  type GraphResult,
  type InboxResult,
  type OrientResult,
  openDatabase,
  type ProjectSummary,
  type ReadResult,
  type ScratchResult,
  type SearchResult,
  type TaskClaimResult,
  type TaskListItem,
  TOOL_CONTRACTS,
  type ToolName,
  type ToolOutput,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER, type AuthMode } from "./actor.js";
import { createApp } from "./app.js";
import { startNodeServer } from "./node-server.js";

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

  // Visible task depending on the hidden task (depends_on & ready must ignore hidden dep)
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

    // 1. GET /api/v1/concepts/{id} (current, with_backlinks, as_of)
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
      expect(depTask.task?.ready).toBe(true);
      expect(depTask.task?.refs).toEqual([
        { type: "pr", url: "https://example.com/pr/42", name: "Public PR" },
      ]);
      // Body text is returned as stored (not rewritten)
      expect(depTask.body).toContain("stays stored as-is");
    }

    // 4. history & diff: hidden concept and D3-hidden task === nonexistent
    for (const [hiddenId, ghostId] of [
      ["finance/budget", "finance/nonexistent"],
      [fx.hiddenTaskId, "tasks/t-aaaaaa"],
    ] as const) {
      const hHidden = await req(app, "GET", `/api/v1/concepts/${hiddenId}/history`, { token: tok });
      const hGhost = await req(app, "GET", `/api/v1/concepts/${ghostId}/history`, { token: tok });
      expect(hHidden.status).toBe(404);
      expect(hHidden.status).toBe(hGhost.status);
      expect(normalizeIdInError(await hHidden.json(), hiddenId)).toEqual(
        normalizeIdInError(await hGhost.json(), ghostId),
      );

      const dHidden = await req(app, "GET", `/api/v1/concepts/${hiddenId}/diff?from=1&to=2`, {
        token: tok,
      });
      const dGhost = await req(app, "GET", `/api/v1/concepts/${ghostId}/diff?from=1&to=2`, {
        token: tok,
      });
      expect(dHidden.status).toBe(404);
      expect(dHidden.status).toBe(dGhost.status);
      expect(normalizeIdInError(await dHidden.json(), hiddenId)).toEqual(
        normalizeIdInError(await dGhost.json(), ghostId),
      );
    }

    // History on visible concept touched by a mixed change omits the raw mixed batch message
    const visibleHistRes = await req(app, "GET", "/api/v1/concepts/notes/public-a/history", {
      token: tok,
    });
    expect(visibleHistRes.status).toBe(200);
    const visibleHistText = await visibleHistRes.text();
    expect(visibleHistText).not.toContain("mixed-secret-batch-msg");
    expect(visibleHistText).not.toContain("finance/budget");

    // 5. orient
    const orient = (await (
      await req(app, "GET", "/api/v1/orient", { token: tok })
    ).json()) as OrientResult;
    expect(orient.sections.map((s) => s.path)).not.toContain("finance");
    expect(orient.sections.map((s) => s.path)).toContain("company");
    expect(orient.my_open_tasks.map((t) => t.id)).not.toContain(fx.hiddenTaskId);
    const depOpen = orient.my_open_tasks.find((t) => t.id === fx.visibleBlockedByDepTaskId);
    expect(depOpen?.ready).toBe(true);
    expect(orient.recent_changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);
    const mixedRecent = orient.recent_changes.find((c) => c.id === fx.mixedChangeId);
    expect(mixedRecent).toBeDefined();
    expect(mixedRecent?.title).not.toContain("finance/budget");
    expect(mixedRecent?.title).not.toContain("mixed-secret-batch-msg");
    expect(JSON.stringify(orient)).not.toContain("finance/budget");
    expect(JSON.stringify(orient)).not.toContain("finance/payroll");
    expect(JSON.stringify(orient)).not.toContain("projects/secret-proj");

    // 6. search (current & as_of)
    for (const asOfParam of ["", `&as_of=${fx.asOfTag}`]) {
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

    // 7. concept_list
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

    // 8. project_list (projects visible per own id; task_counts only over visible tasks)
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

    // 9. task_list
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
    expect(depItem?.ready).toBe(true);

    const tasksInHiddenProj = await (
      await req(app, "GET", "/api/v1/tasks?project=projects/secret-proj", { token: tok })
    ).json();
    const tasksInGhostProj = await (
      await req(app, "GET", "/api/v1/tasks?project=projects/nonexistent", { token: tok })
    ).json();
    expect(tasksInHiddenProj).toEqual(tasksInGhostProj);

    // 10. inbox
    const inbox = (await (
      await req(app, "GET", "/api/v1/inbox?since=0", { token: tok })
    ).json()) as InboxResult;
    expect(inbox.events.map((e) => e.concept_id)).not.toContain(fx.hiddenTaskId);
    expect(inbox.events.map((e) => e.concept_id)).toContain(fx.visibleParentTaskId);

    // 11. changes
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

    // 12. events
    const eventsHiddenConcept = await (
      await req(app, "GET", "/api/v1/events?concept_id=finance/budget", { token: tok })
    ).json();
    const eventsGhostConcept = await (
      await req(app, "GET", "/api/v1/events?concept_id=finance/nonexistent", { token: tok })
    ).json();
    expect(eventsHiddenConcept).toEqual(eventsGhostConcept);
    expect(eventsHiddenConcept).toEqual({ events: [] });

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

    // 13. graph (current & as_of)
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

    // 14. export (current & as_of)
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

    // 15. scratch in task scope: hidden task (even with pre-existing scratch key) === nonexistent task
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

    // orient
    const orient = await callOk(client, "orient");
    expect(orient.sections.map((s) => s.path)).not.toContain("finance");
    expect(orient.my_open_tasks.map((t) => t.id)).not.toContain(fx.hiddenTaskId);
    expect(orient.recent_changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);

    // search (current & as_of)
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
    }

    // read (current & as_of): hidden lands in missing identically to nonexistent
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

    // concept_list
    const conceptsRes = await callOk(client, "concept_list");
    expect(conceptsRes.concepts.map((c) => c.id)).not.toContain("finance/budget");
    expect(conceptsRes.concepts.map((c) => c.id)).not.toContain(fx.hiddenTaskId);

    // project_list
    const projectsRes = await callOk(client, "project_list");
    expect(projectsRes.projects.map((p) => p.id)).toEqual(["projects/public-proj"]);
    expect(projectsRes.projects[0]?.task_counts.total).toBe(4);

    // task_list
    const tasksRes = await callOk(client, "task_list");
    expect(tasksRes.tasks.map((t) => t.id)).not.toContain(fx.hiddenTaskId);
    expect(tasksRes.tasks.map((t) => t.id)).not.toContain(fx.hiddenIndividualTaskId);

    // inbox
    const inboxRes = await callOk(client, "inbox", { since: 0 });
    expect(inboxRes.events.map((e) => e.concept_id)).not.toContain(fx.hiddenTaskId);

    // history & diff: hidden === nonexistent modulo id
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

    // changes
    const changesRes = await callOk(client, "changes", { limit: 200 });
    expect(changesRes.changes.map((c) => c.id)).not.toContain(fx.pureHiddenChangeId);
    const mixed = changesRes.changes.find((c) => c.id === fx.mixedChangeId);
    expect(mixed?.message).not.toContain("mixed-secret-batch-msg");

    // events
    const eventsRes = await callOk(client, "events", { limit: 200 });
    expect(JSON.stringify(eventsRes)).not.toContain("finance/budget");
    expect(JSON.stringify(eventsRes)).not.toContain(fx.hiddenTaskId);

    // export (current & as_of)
    for (const extra of [{}, { as_of: fx.asOfTag }]) {
      const expRes = await callOk(client, "export", extra);
      const files = extractTarGzEntries(Buffer.from(expRes.data, "base64"));
      expect(files.has("company/pricing.md")).toBe(true);
      expect(files.has("finance/budget.md")).toBe(false);
      expect(files.has(`${fx.hiddenTaskId}.md`)).toBe(false);
    }

    // scratch (task scope): hidden === nonexistent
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
    const searchRes = (await (
      await req(app, "GET", "/api/v1/search?q=cobalt-needle&limit=3", { token: tok })
    ).json()) as SearchResult;
    expect(searchRes.hits).toHaveLength(3);
    for (const hit of searchRes.hits) {
      expect(visibleIds).toContain(hit.id);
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
});
