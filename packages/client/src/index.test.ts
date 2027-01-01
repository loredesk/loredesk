import { gunzipSync } from "node:zlib";
import { createFakeClock } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { createClient, type LoredeskClientError } from "./index.js";

describe("@loredesk/client", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("drives the full Loredesk REST API with typed contracts", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const sales = createClient({ baseUrl: server.url, actor: "agent:sales" });
    const patryk = sales.as("human:patryk");

    const localHealth = await sales.health();
    expect(localHealth).toMatchObject({
      ok: true,
      desk_id: await server.desk.getDeskId(),
      auth: "local",
    });
    expect(typeof localHealth.version).toBe("string");
    expect("db" in localHealth).toBe(false);

    // Write + update (If-Match) + conflict
    const w1 = await sales.write({
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      tags: ["sales"],
      body: "Up to 10% discount.",
    });
    expect(w1.version).toBe(1);

    await expect(
      sales.write({
        id: "company/pricing",
        type: "Policy",
        body: "Stale update",
        expected_version: 99,
      }),
    ).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 409,
      code: "VERSION_CONFLICT",
      details: { id: "company/pricing", current_version: 1 },
    } satisfies Partial<LoredeskClientError>);

    const w2 = await sales.write({
      id: "company/pricing",
      type: "Policy",
      body: "Up to 10% discount without approval.",
      expected_version: 1,
      log: "clarify rule",
    });
    expect(w2.version).toBe(2);

    // Read, search, history, diff, tag, changes, revert
    const concept = await sales.readConcept("company/pricing", { with_backlinks: true });
    expect(concept.version).toBe(2);
    expect(concept.backlinks).toEqual([]);

    const hits = await sales.search({ query: "discount", type: "Policy", tags: ["sales"] });
    expect(hits.hits.map((h) => h.id)).toEqual(["company/pricing"]);

    const hist = await sales.history("company/pricing");
    expect(hist.revisions.map((r) => r.version)).toEqual([2, 1]);

    const diff = await sales.diff("company/pricing", 1, 2);
    expect(diff.patch).toContain("without approval");

    const tag = await patryk.tag("v1-pricing");
    expect(tag).toEqual({ name: "v1-pricing", change: "c-2" });

    // Project, tasks, scratch, claim, block/unblock, inbox, orient
    const proj = await sales.projectCreate({
      slug: "acme",
      title: "ACME",
      goal: "Close deal",
      kinds: ["epic", "task"],
    });
    expect(proj.id).toBe("projects/acme");

    const t1 = await sales.taskCreate({
      title: "Send quote",
      body: "Use [pricing](../company/pricing.md).",
      project: "projects/acme",
      assignee: "agent:sales",
    });
    await sales.scratch({ op: "set", key: "draft", value: { pct: 12 }, task: t1.id });
    const claimed = await sales.taskClaim({ project: "projects/acme", kind: "task" });
    expect(claimed.task.id).toBe(t1.id);
    expect(claimed.context.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(claimed.scratch).toEqual({ draft: { pct: 12 } });

    const orientBefore = await sales.orient();
    const ask = await sales.taskCreate({
      title: "Approve 12%",
      body: "Yes or no?",
      assignee: "human:patryk",
      blocks: t1.id,
    });
    expect(ask.blocked_parent).toBe(t1.id);

    await patryk.taskClaim({ id: ask.id });
    const done = await patryk.taskUpdate({ id: ask.id, state: "done", result: "Yes" });
    expect(done.unblocked_parent).toBe(t1.id);

    const inbox = await sales.inbox({ since: orientBefore.inbox_cursor });
    expect(inbox.events.some((e) => e.kind === "task.unblocked")).toBe(true);

    const changes = await patryk.changes({ actor: "agent:sales", kind: "write" });
    expect(changes.changes.map((c) => c.id)).toEqual(["c-2", "c-1"]);

    const rev = await patryk.revert("c-2");
    expect(rev.reverted[0]?.version).toBe(3);

    // Graph and list endpoints via client
    const graph = await patryk.graph({ folders: ["company"] });
    expect(graph.nodes.map((n) => n.id)).toEqual(["company/pricing"]);

    const concepts = await patryk.listConcepts({ under: "company" });
    expect(concepts.concepts.map((c) => c.id)).toEqual(["company/pricing"]);

    const projects = await patryk.listProjects();
    expect(projects.projects.map((p) => p.id)).toEqual(["projects/acme"]);

    const tasks = await patryk.listTasks({ project: "projects/acme" });
    expect(tasks.tasks.map((t) => t.id)).toContain(t1.id);

    const events = await patryk.listEvents({ concept_id: t1.id });
    expect(events.events.length).toBeGreaterThan(0);

    const actors = await patryk.listActors();
    expect(actors.actors.map((a) => a.id)).toContain("agent:sales");

    // Export tar.gz
    const tgz = await patryk.exportTarGz({ as_of: "v1-pricing" });
    const tar = gunzipSync(tgz).toString("utf8");
    expect(tar).toContain("index.md");
    expect(tar).toContain("company/pricing.md");
    expect(tar).toContain("without approval");
  });

  it("authenticates with bearer token and rejects unauthenticated requests in token mode", async () => {
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      requireToken: true,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    expect(server.authMode).toBe("token");
    const anon = createClient({ baseUrl: server.url, actor: "agent:spoof" });
    const tokenHealth = await anon.health();
    expect(tokenHealth).toMatchObject({
      ok: true,
      desk_id: await server.desk.getDeskId(),
      auth: "token",
    });
    expect(typeof tokenHealth.version).toBe("string");
    expect("db" in tokenHealth).toBe(false);
    await expect(anon.orient()).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 401,
      code: "UNAUTHORIZED",
    } satisfies Partial<LoredeskClientError>);

    const actor = await server.desk.actors.addActor("agent:sleeper", { withToken: true });
    const client = createClient({ baseUrl: server.url, token: actor.token ?? "" });
    const orient = await client.orient();
    expect(orient.actor).toBe("agent:sleeper");

    // sleepBegin enforces sleeper role and returns typed SleepBeginOutput once granted
    await expect(client.sleepBegin()).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 403,
      code: "NOT_SLEEPER",
    } satisfies Partial<LoredeskClientError>);

    await server.desk.actors.grantRole("agent:sleeper", "sleeper");
    await client.write({ id: "company/pricing", type: "Policy", title: "Pricing", body: "10%." });
    const begun = await client.sleepBegin({ lease_seconds: 900, max_candidates: 10 });
    expect(begun.sleep_id).toBe(1);
    expect(begun.since_change).toBe("c-0");
    expect(begun.packet.changed.map((c) => c.id)).toEqual(["company/pricing"]);

    const applied = await client.sleepApply({
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/pricing",
          expected_version: 1,
          body: "10% discount cap via client.",
          why: "clarify",
        },
        { op: "salience", id: "company/pricing", value: 0.8 },
      ],
    });
    expect(applied).toEqual({ staged: 2, rejected: [], ops_left: 198 });

    const ended = await client.sleepEnd({
      sleep_id: begun.sleep_id,
      commit: true,
      summary: "Client sleep commit",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(2);
    expect(ended.conflicts).toEqual([]);
    expect(ended.report_id).toMatch(/^sleep\/\d{4}-\d{2}-\d{2}$/);
  });

  it("reaches history and diff of a concept even when child concepts named /history or /diff exist", async () => {
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const client = createClient({ baseUrl: server.url, actor: "human:patryk" });
    await client.write({ id: "b", type: "Note", body: "b v1" });
    await client.write({ id: "b", type: "Note", body: "b v2", expected_version: 1 });
    await client.write({ id: "b/history", type: "Note", body: "child history v1" });
    await client.write({
      id: "b/history",
      type: "Note",
      body: "child history v2",
      expected_version: 1,
    });
    await client.write({ id: "b/diff", type: "Note", body: "child diff v1" });
    await client.write({ id: "b/diff", type: "Note", body: "child diff v2", expected_version: 1 });

    expect((await client.readConcept("b/history")).body).toBe("child history v2");
    expect((await client.readConcept("b/diff")).body).toBe("child diff v2");

    const bHistory = await client.history("b");
    expect(bHistory.id).toBe("b");
    expect(bHistory.revisions.map((r) => r.version)).toEqual([2, 1]);

    const childHistory = await client.history("b/history");
    expect(childHistory.id).toBe("b/history");
    expect(childHistory.revisions.map((r) => r.version)).toEqual([2, 1]);

    const bDiff = await client.diff("b", 1, 2);
    expect(bDiff.id).toBe("b");
    expect(bDiff.patch).toContain("b v2");

    const childDiff = await client.diff("b/diff", 1, 2);
    expect(childDiff.id).toBe("b/diff");
    expect(childDiff.patch).toContain("child diff v2");
  });

  it("supports typed scratch_candidates and promote ops via LoredeskClient", async () => {
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      sleep: { readsScratch: true },
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    await server.desk.actors.grantRole("agent:sleeper", "sleeper");
    const worker = createClient({ baseUrl: server.url, actor: "agent:worker" });
    const sleeper = worker.as("agent:sleeper");

    await worker.scratch({ op: "set", key: "retry-tip", value: "Always cap retries at 5." });

    const begun = await sleeper.sleepBegin();
    expect(begun.reads_scratch).toBe(true);
    expect(begun.packet.scratch_candidates).toHaveLength(1);
    const cand = begun.packet.scratch_candidates?.[0];
    if (!cand) throw new Error("Expected scratch candidate");

    const applied = await sleeper.sleepApply({
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: cand.ref,
          id: "guides/retries",
          title: "Retries",
          why: "Promote worker note",
        },
      ],
    });
    expect(applied).toEqual({ staged: 1, rejected: [], ops_left: 199 });

    const ended = await sleeper.sleepEnd({
      sleep_id: begun.sleep_id,
      commit: true,
      summary: "Promoted retries guide",
    });
    expect(ended).toMatchObject({ state: "committed", applied: 1, conflicts: [] });

    const draft = await sleeper.readConcept("guides/retries");
    expect(draft).toMatchObject({
      id: "guides/retries",
      status: "draft",
      title: "Retries",
      body: "Always cap retries at 5.",
    });
  });

  it("supports Morning Brief & sleep review methods on LoredeskClient", async () => {
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      writeDiscovery: false,
      sleepRunner: {
        isConfigured: () => true,
        async run() {
          return {
            status: "completed",
            sleep_id: 1,
            applied: 1,
            proposals_created: 2,
            summary: "Ran local sleeper.",
          };
        },
      },
    });
    cleanups.push(() => server.close());

    await server.desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
    await server.desk.actors.grantRole("agent:sleeper", "sleeper");
    await server.desk.changes.write("agent:worker", {
      id: "docs/old",
      type: "Guide",
      title: "Old Guide",
      body: "Legacy guide.",
      status: "published",
    });
    await server.desk.changes.write("human:patryk", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Starter: 1 seat.",
      status: "published",
    });
    await server.desk.changes.transact(
      "agent:sleeper",
      "sleep",
      "seed sleep proposal",
      async (scope) => {
        await scope.put("sleep/proposals/stale-1", {
          type: "SleepProposal",
          tags: [],
          title: "Mark docs/old stale",
          status: "draft",
          body: "Old guide",
          extra: {
            proposal: {
              kind: "stale",
              status: "pending",
              sleep_id: 1,
              targets: ["docs/old"],
              why: "Outdated guide",
            },
          },
        });
      },
    );
    await server.desk.changes.transact(
      "agent:sleeper",
      "sleep",
      "seed sleep proposal",
      async (scope) => {
        await scope.put("sleep/proposals/rewrite-1", {
          type: "SleepProposal",
          tags: [],
          title: "Update pricing",
          status: "draft",
          body: "Pricing update",
          extra: {
            proposal: {
              kind: "rewrite",
              status: "pending",
              sleep_id: 1,
              targets: ["company/pricing"],
              proposed_body: "Starter: 1 seat.\nTeam: 10 seats.",
              why: "Add team tier",
            },
          },
        });
      },
    );

    const client = createClient({ baseUrl: server.url, actor: "human:patryk" });

    const brief = await client.sleepBrief();
    expect(brief.sleeper_configured).toBe(true);
    expect(brief.counts.pending).toBe(2);
    expect(brief.counts.safe_pending).toBe(1);

    // Bulk approve safe -> approves stale-1, skips human-protected rewrite-1
    const bulk = await client.bulkApproveSleepProposals({ only_safe: true });
    expect(bulk.approved.map((a) => a.proposal_id)).toEqual(["sleep/proposals/stale-1"]);
    expect(bulk.skipped).toEqual([
      { proposal_id: "sleep/proposals/rewrite-1", reason: "human_protected" },
    ]);

    // Revert approved slashed proposal
    const reverted = await client.revertSleepProposal("sleep/proposals/stale-1");
    expect(reverted.status).toBe("reverted");

    // Approve slashed proposal with edited body
    const approved = await client.approveSleepProposal("sleep/proposals/rewrite-1", {
      edited_body: "Starter: 1 seat.\nTeam: 15 seats.",
      note: "Updated cap",
    });
    expect(approved.status).toBe("approved");
    expect((await client.readConcept("company/pricing")).body).toBe(
      "Starter: 1 seat.\nTeam: 15 seats.",
    );

    // Reject another proposal
    await server.desk.changes.transact(
      "agent:sleeper",
      "sleep",
      "seed sleep proposal",
      async (scope) => {
        await scope.put("sp-reject-client", {
          type: "SleepProposal",
          tags: [],
          title: "Archive docs/old",
          status: "draft",
          body: "Archive",
          extra: {
            proposal: {
              kind: "archive",
              status: "pending",
              sleep_id: 1,
              targets: ["docs/old"],
              why: "Not needed",
            },
          },
        });
      },
    );
    const rejected = await client.rejectSleepProposal("sp-reject-client", {
      reason: "Keep for now",
    });
    expect(rejected.status).toBe("rejected");

    // Run sleep now
    const runRes = await client.runSleep({});
    expect(runRes).toMatchObject({ status: "completed", proposals_created: 2 });
  });

  it("supports getAgentCoordination and handoffTask with 409 HANDOFF_CONFLICT mapping", async () => {
    const clock = createFakeClock("2026-12-20T09:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const owner = createClient({ baseUrl: server.url, actor: "human:owner" });
    const a1 = owner.as("agent:alpha");
    await server.desk.actors.addActor("agent:alpha", { name: "alpha" });
    await server.desk.actors.addActor("agent:beta", { name: "beta" });

    const created = await owner.taskCreate({
      title: "Client handoff test",
      body: "Body",
    });
    const claimed = await a1.taskClaim({ id: created.id });

    const snap = await owner.getAgentCoordination({ stale_after_hours: 2 });
    expect(snap.summary.claimed_tasks).toBe(1);
    expect(snap.agents.find((a) => a.actor_id === "agent:alpha")?.claimed_tasks).toHaveLength(1);

    await expect(
      owner.handoffTask(created.id, {
        action: "reassign",
        to_actor: "agent:beta",
        expected_lease_owner: "agent:wrong",
      }),
    ).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 409,
      code: "HANDOFF_CONFLICT",
    } satisfies Partial<LoredeskClientError>);

    const handed = await owner.handoffTask(created.id, {
      action: "reassign",
      to_actor: "agent:beta",
      expected_lease_owner: "agent:alpha",
      expected_version: claimed.task.version,
      note: "Transfer via client",
    });
    expect(handed.lease_owner).toBe("agent:beta");

    const released = await owner.handoffTask(created.id, {
      action: "release",
      to_actor: null,
      expected_lease_owner: "agent:beta",
      expected_version: handed.version,
    });
    expect(released.state).toBe("open");
    expect(released.lease_owner).toBeNull();
  });

  it("supports taskReorder and sort_order via LoredeskClient", async () => {
    const clock = createFakeClock("2026-12-23T09:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const client = createClient({ baseUrl: server.url, actor: "human:patryk" });
    await client.projectCreate({
      slug: "client-order",
      title: "Client Order",
      goal: "Test taskReorder on client",
      kinds: ["epic", "task"],
    });

    const e1 = await client.taskCreate({
      title: "[e01] One",
      body: "one",
      project: "projects/client-order",
      kind: "epic",
    });
    clock.advance(10_000);
    const e2 = await client.taskCreate({
      title: "[e02] Two",
      body: "two",
      project: "projects/client-order",
      kind: "epic",
    });
    clock.advance(10_000);
    const e3 = await client.taskCreate({
      title: "[e03] Three",
      body: "three",
      project: "projects/client-order",
      kind: "epic",
    });

    const res = await client.taskReorder({ task_ids: [e1.id, e2.id, e3.id], start: 1 });
    expect(res).toEqual({
      reordered: [
        { id: e1.id, sort_order: 1, version: 2 },
        { id: e2.id, sort_order: 2, version: 2 },
        { id: e3.id, sort_order: 3, version: 2 },
      ],
    });

    const listed = await client.listTasks({ project: "projects/client-order" });
    expect(listed.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
      { id: e1.id, sort_order: 1 },
      { id: e2.id, sort_order: 2 },
      { id: e3.id, sort_order: 3 },
    ]);
  });

  it("supports explicit id/on_conflict on taskCreate and transactional okfImport via LoredeskClient (Issue #211)", async () => {
    const clock = createFakeClock("2026-12-24T13:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const agent = createClient({ baseUrl: server.url, actor: "agent:planner" });

    const created = await agent.taskCreate({
      id: "E02-S04",
      title: "Client explicit story",
      body: "Story body",
      assignee: "agent:planner",
    });
    expect(created).toEqual({
      id: "tasks/e02-s04",
      state: "open",
      ready: true,
      created: true,
      skipped: false,
    });

    await expect(
      agent.taskCreate({
        id: "tasks/E02-S04",
        title: "Duplicate",
        body: "Duplicate",
      }),
    ).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 409,
      code: "ALREADY_EXISTS",
    } satisfies Partial<LoredeskClientError>);

    await agent.taskClaim({ id: created.id });
    await agent.taskUpdate({ id: created.id, state: "done", result: "Shipped" });

    const skipped = await agent.taskCreate({
      id: "E02-S04",
      on_conflict: "skip",
      title: "Ignored",
      body: "Ignored",
    });
    expect(skipped).toEqual({
      id: "tasks/e02-s04",
      state: "done",
      ready: true,
      created: false,
      skipped: true,
    });

    const dry = await agent.okfImport({
      files: [{ path: "docs/imported.md", content: "---\ntype: Note\ntitle: Imported\n---\n\nHi" }],
      dry_run: true,
    });
    expect(dry.dry_run).toBe(true);
    expect(dry.created).toBe(1);

    const imp = await agent.okfImport({
      files: [
        { path: "docs/imported.md", content: "---\ntype: Note\ntitle: Imported\n---\n\nHi" },
        {
          path: "tasks/e02-s04.md",
          content: "---\ntype: Task\ntitle: Clobber\ntask:\n  state: open\n---\n\nNo",
        },
      ],
    });
    expect(imp.created).toBe(1);
    expect(imp.skipped).toContain("tasks/e02-s04.md");
    expect((await agent.readConcept("docs/imported")).title).toBe("Imported");

    await expect(
      agent.okfImport({
        files: [{ path: "../evil.md", content: "# bad" }],
      }),
    ).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 400,
      code: "INVALID_INPUT",
    } satisfies Partial<LoredeskClientError>);
  });

  it("supports paginated listTasks (cursor/offset/total/has_more/next_cursor) and getTask via LoredeskClient (Issue #215)", async () => {
    const clock = createFakeClock("2026-12-25T10:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const client = createClient({ baseUrl: server.url, actor: "agent:pager" });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const created = await client.taskCreate({
        title: `Client Page Task ${i}`,
        body: `Body ${i}`,
        sort_order: i,
      });
      ids.push(created.id);
    }

    const p1 = await client.listTasks({ limit: 2 });
    expect(p1.total).toBe(5);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeDefined();
    expect(p1.tasks.map((t) => t.id)).toEqual(ids.slice(0, 2));

    const p2 = await client.listTasks({ limit: 2, cursor: p1.next_cursor });
    expect(p2.total).toBe(5);
    expect(p2.has_more).toBe(true);
    expect(p2.tasks.map((t) => t.id)).toEqual(ids.slice(2, 4));

    const p3 = await client.listTasks({ limit: 2, offset: 4 });
    expect(p3.total).toBe(5);
    expect(p3.has_more).toBe(false);
    expect(p3.next_cursor).toBeUndefined();
    expect(p3.tasks.map((t) => t.id)).toEqual(ids.slice(4, 5));

    const targetId = ids[4];
    expect(targetId).toBeDefined();
    if (!targetId) throw new Error("expected 5th task id");
    const fetched = await client.getTask(targetId);
    expect(fetched.id).toBe(targetId);
    expect(fetched.title).toBe("Client Page Task 4");

    await expect(client.getTask("tasks/t-aaaaaa")).rejects.toMatchObject({
      name: "LoredeskClientError",
      status: 404,
      code: "NOT_FOUND",
    } satisfies Partial<LoredeskClientError>);
  });

  it("forwards tab, tab_actor, and include_tab_counts on listTasks via LoredeskClient", async () => {
    const clock = createFakeClock("2026-12-25T12:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      port: 0,
      clock,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    const human = createClient({ baseUrl: server.url, actor: "human:patryk" });
    const agent = createClient({ baseUrl: server.url, actor: "agent:worker" });

    await agent.taskCreate({
      title: "Needs human review",
      body: "Please approve",
      assignee: "human:patryk",
    });
    await human.taskCreate({
      title: "Delegated to worker",
      body: "Run migration",
      assignee: "agent:worker",
    });

    const res = await human.listTasks({
      tab: "needs_you",
      tab_actor: "human:patryk",
      include_tab_counts: true,
    });
    expect(res.total).toBe(1);
    expect(res.tasks).toHaveLength(1);
    expect(res.tasks[0]?.title).toBe("Needs human review");
    expect(res.tab_counts).toEqual({
      needs_you: 1,
      waiting_on_agents: 1,
      created_by_me: 1,
      done: 0,
      all: 2,
    });
  });
});
