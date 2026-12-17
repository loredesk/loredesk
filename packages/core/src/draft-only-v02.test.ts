import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "./clock.js";
import { createDesk, type Desk } from "./desk.js";
import type { LoredeskError } from "./errors.js";
import { importBundle } from "./okf/import.js";
import { openDatabase } from "./storage/open.js";

describe("draft-only mode (--agent-writes draft) across v0.2 paths", () => {
  const desks: Desk[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function openTestDesk(options?: {
    startIso?: string;
    agentWrites?: "draft" | "published";
    sleep?: { protect?: "human" | "none"; readsScratch?: boolean };
  }) {
    const clock = createFakeClock(options?.startIso ?? "2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      ...(options?.agentWrites !== undefined ? { agentWrites: options.agentWrites } : {}),
      ...(options?.sleep !== undefined ? { sleep: options.sleep } : {}),
    });
    desks.push(desk);
    return { desk, storage, clock };
  }

  it("enforces draft-only writes for agents while allowing explicit draft edits and human publishing", async () => {
    const { desk } = await openTestDesk({ agentWrites: "draft" });

    // Agent write without status defaults to draft
    const created = await desk.changes.write("agent:writer", {
      id: "company/quote",
      type: "Concept",
      title: "ACME Quote",
      body: "Initial draft quote.",
    });
    expect(created.status).toBe("draft");

    // Agent attempting to publish gets FORBIDDEN
    await expect(
      desk.changes.write("agent:writer", {
        id: "company/quote",
        type: "Concept",
        body: "Published by agent?",
        status: "published",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);

    // Human can publish
    const published = await desk.changes.write("human:patryk", {
      id: "company/quote",
      type: "Concept",
      title: "ACME Quote",
      body: "Approved by Patryk.",
      status: "published",
      expected_version: 1,
    });
    expect(published.status).toBe("published");

    // Agent editing an existing published concept without status preserves published -> FORBIDDEN
    await expect(
      desk.changes.write("agent:writer", {
        id: "company/quote",
        type: "Concept",
        body: "Agent edit without explicit draft status.",
        expected_version: 2,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);

    // Agent editing an existing published concept WITH status: "draft" writes a draft revision
    const redrafted = await desk.changes.write("agent:writer", {
      id: "company/quote",
      type: "Concept",
      body: "Agent proposed revision as draft.",
      status: "draft",
      expected_version: 2,
    });
    expect(redrafted.status).toBe("draft");
    expect(redrafted.version).toBe(3);

    // Human can publish the draft revision again
    const republished = await desk.changes.write("human:patryk", {
      id: "company/quote",
      type: "Concept",
      body: "Agent proposed revision as draft.",
      status: "published",
      expected_version: 3,
    });
    expect(republished.status).toBe("published");
    expect(republished.version).toBe(4);
  });

  it("creates published tasks and projects for agents in draft-only mode (coordination records)", async () => {
    // Documents current behavior: tasks and projects are coordination records, not knowledge drafts.
    const { desk } = await openTestDesk({ agentWrites: "draft" });

    const project = await desk.projects.projectCreate("agent:planner", {
      slug: "q1-launch",
      title: "Q1 Launch",
      goal: "Ship v0.2.",
    });
    const task = await desk.tasks.taskCreate("agent:planner", {
      title: "Review release notes",
      body: "Check changelog before tagging.",
      project: project.id,
      assignee: "human:patryk",
    });

    const read = await desk.changes.read({ ids: [project.id, task.id] });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));
    expect(byId.get(project.id)?.status).toBe("published");
    expect(byId.get(task.id)?.status).toBe("published");
  });

  it("imports files without loredesk status as published via importBundle even for an agent actor in draft-only mode", async () => {
    // Documents current behavior: loredesk import/init is a desk-host CLI operation that
    // writes file statuses as-is (default published) regardless of actor or agentWrites.
    const { desk } = await openTestDesk({ agentWrites: "draft" });

    const dir = await mkdtemp(join(tmpdir(), "loredesk-draft-only-import-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "company"), { recursive: true });
    await writeFile(
      join(dir, "company", "handbook.md"),
      `---\ntype: Policy\ntitle: Company Handbook\n---\n\nImported from local OKF bundle.\n`,
      "utf8",
    );

    const imported = await importBundle(desk.changes, "agent:writer", { dir });
    expect(imported.created).toBe(1);
    expect(imported.concepts).toEqual(["company/handbook"]);

    const read = await desk.changes.read({ ids: ["company/handbook"] });
    expect(read.concepts[0]).toMatchObject({
      id: "company/handbook",
      status: "published",
      author: "agent:writer",
    });
  });

  it("protects agent drafts from sleep ops (DRAFT_PROTECTED) while promote and dream journal create drafts", async () => {
    const { desk } = await openTestDesk({
      agentWrites: "draft",
      sleep: { readsScratch: true },
    });
    await desk.actors.grantRole("agent:night", "sleeper");

    // Human-published concept so we can test link/merge in both directions against an agent draft
    await desk.changes.write("human:patryk", {
      id: "company/published",
      type: "Policy",
      title: "Published Policy",
      body: "References [agent draft](../notes/agent-draft.md).",
      status: "published",
    });

    // Agent write in draft-only mode produces a draft
    const agentDraft = await desk.changes.write("agent:writer", {
      id: "notes/agent-draft",
      type: "Note",
      title: "Agent Draft",
      tags: ["wip"],
      body: "Links to [published](../company/published.md).",
    });
    expect(agentDraft.status).toBe("draft");

    // Agent scratch note to test promote op
    await desk.scratch.scratch("agent:researcher", {
      op: "set",
      key: "retry-guideline",
      value: "Use exponential backoff with jitter for transient HTTP 5xx errors.",
    });

    const sleep = await desk.sleep.begin("agent:night");
    expect(sleep.reads_scratch).toBe(true);
    expect(sleep.packet.changed.find((c) => c.id === "notes/agent-draft")?.draft).toBe(true);
    const candidate = sleep.packet.scratch_candidates?.find((c) => c.key === "retry-guideline");
    expect(candidate).toBeDefined();
    if (!candidate) {
      throw new Error("Expected scratch candidate for retry-guideline");
    }

    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        // 0: rewrite on agent draft -> DRAFT_PROTECTED
        {
          op: "rewrite",
          id: "notes/agent-draft",
          expected_version: 1,
          body: "Rewritten draft.",
          why: "try rewrite draft",
        },
        // 1: retag on agent draft -> DRAFT_PROTECTED
        {
          op: "retag",
          id: "notes/agent-draft",
          tags: ["clean"],
          why: "try retag draft",
        },
        // 2: salience on agent draft -> DRAFT_PROTECTED
        {
          op: "salience",
          id: "notes/agent-draft",
          value: 0.8,
          why: "try salience draft",
        },
        // 3: link from agent draft -> DRAFT_PROTECTED
        {
          op: "link",
          src: "notes/agent-draft",
          dst: "company/published",
          weight: 0.9,
          why: "try link from draft",
        },
        // 4: link to agent draft -> DRAFT_PROTECTED
        {
          op: "link",
          src: "company/published",
          dst: "notes/agent-draft",
          weight: 0.9,
          why: "try link to draft",
        },
        // 5: merge from agent draft -> DRAFT_PROTECTED
        {
          op: "merge",
          from: "notes/agent-draft",
          into: "company/published",
          body: "Merged body.",
          why: "try merge from draft",
        },
        // 6: merge into agent draft -> DRAFT_PROTECTED
        {
          op: "merge",
          from: "company/published",
          into: "notes/agent-draft",
          body: "Merged body.",
          why: "try merge into draft",
        },
        // 7: archive agent draft -> DRAFT_PROTECTED
        {
          op: "archive",
          id: "notes/agent-draft",
          why: "try archive draft",
        },
        // 8: promote from agent scratch -> allowed, creates new draft
        {
          op: "promote",
          scratch_ref: candidate.ref,
          id: "guides/retry-guideline",
          title: "Retry Guideline",
          type: "Guide",
          why: "Promote durable engineering guidance from scratch",
        },
      ],
    });

    expect(applied.staged).toBe(1);
    expect(applied.rejected.map((r) => [r.index, r.code])).toEqual([
      [0, "DRAFT_PROTECTED"],
      [1, "DRAFT_PROTECTED"],
      [2, "DRAFT_PROTECTED"],
      [3, "DRAFT_PROTECTED"],
      [4, "DRAFT_PROTECTED"],
      [5, "DRAFT_PROTECTED"],
      [6, "DRAFT_PROTECTED"],
      [7, "DRAFT_PROTECTED"],
    ]);

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Promoted retry guideline; drafts remained untouched.",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(1);
    expect(ended.report_id).toBe("sleep/2026-12-16");

    const post = await desk.changes.read({
      ids: ["notes/agent-draft", "guides/retry-guideline", ended.report_id as string],
    });
    const byId = new Map(post.concepts.map((c) => [c.id, c]));

    expect(byId.get("notes/agent-draft")).toMatchObject({
      status: "draft",
      version: 1,
      tags: ["wip"],
      body: "Links to [published](../company/published.md).",
    });
    expect(byId.get("guides/retry-guideline")).toMatchObject({
      status: "draft",
      type: "Guide",
      version: 1,
      body: "Use exponential backoff with jitter for transient HTTP 5xx errors.",
    });
    expect(byId.get("sleep/2026-12-16")).toMatchObject({
      type: "SleepReport",
      status: "draft",
    });
  });

  it("commits sleep rewrites of human-authored published concepts as draft when protect='human'", async () => {
    const { desk } = await openTestDesk({
      agentWrites: "draft",
      sleep: { protect: "human" },
    });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.changes.write("human:patryk", {
      id: "company/refund-policy",
      type: "Policy",
      title: "Refund Policy",
      body: "Refunds within 14 days.",
      status: "published",
    });

    const sleep = await desk.sleep.begin("agent:night");
    expect(sleep.limits.protect).toBe("human");

    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/refund-policy",
          expected_version: 1,
          body: "Refunds within 14 days with receipt verification.",
          why: "Clarify receipt requirement",
        },
      ],
    });
    expect(applied.staged).toBe(1);
    expect(applied.rejected).toEqual([]);
    expect(applied.drafted).toEqual([0]);

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Drafted clarification for human-authored refund policy.",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(1);

    const read = await desk.changes.read({
      ids: ["company/refund-policy", ended.report_id as string],
    });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));
    expect(byId.get("company/refund-policy")).toMatchObject({
      status: "draft",
      version: 2,
      body: "Refunds within 14 days with receipt verification.",
    });
    expect(byId.get(ended.report_id as string)?.status).toBe("draft");
  });

  it("known gap: sleep does not apply --agent-writes draft to already-published agent-authored concepts", async () => {
    // Characterization test: records current behavior for a pending product decision, not
    // necessarily the desired end state. SleepService commits directly through ChangeService.transact
    // and does not consult agentWrites, so already-published agent-authored concepts (e.g. written
    // before switching to --agent-writes draft) remain published after sleep rewrite/retag/merge,
    // and can be archived; with protect="none" even human-authored published concepts stay published.

    // Case 1: --agent-writes draft + --sleep-protect human (default)
    {
      const clock = createFakeClock("2026-12-16T09:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });

      const seed = createDesk({ storage, clock, agentWrites: "published" });
      await seed.changes.write("agent:writer", {
        id: "company/agent-rewrite",
        type: "Note",
        title: "Agent Rewrite Target",
        body: "Original agent body.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/agent-retag",
        type: "Note",
        title: "Agent Retag Target",
        tags: ["old"],
        body: "Retag body.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/agent-merge-src",
        type: "Note",
        title: "Agent Merge Source",
        body: "Duplicate content.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/agent-merge-dst",
        type: "Note",
        title: "Agent Merge Dest",
        body: "Primary content.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/agent-archive",
        type: "Note",
        title: "Agent Archive Target",
        body: "Obsolete agent note.",
      });
      await seed.changes.close();

      const draftDesk = createDesk({
        storage,
        clock,
        agentWrites: "draft",
        sleep: { protect: "human" },
      });
      desks.push(draftDesk);
      await draftDesk.actors.grantRole("agent:night", "sleeper");

      const sleep = await draftDesk.sleep.begin("agent:night");
      const applied = await draftDesk.sleep.apply("agent:night", {
        sleep_id: sleep.sleep_id,
        ops: [
          {
            op: "rewrite",
            id: "company/agent-rewrite",
            expected_version: 1,
            body: "Rewritten during sleep in draft-only mode.",
            why: "tighten prose",
          },
          {
            op: "retag",
            id: "company/agent-retag",
            tags: ["updated"],
            why: "normalize tags",
          },
          {
            op: "merge",
            from: "company/agent-merge-src",
            into: "company/agent-merge-dst",
            body: "Consolidated primary content.",
            why: "deduplicate",
          },
          {
            op: "archive",
            id: "company/agent-archive",
            why: "retire obsolete note",
          },
        ],
      });
      expect(applied.staged).toBe(4);
      expect(applied.rejected).toEqual([]);
      expect(applied.drafted).toBeUndefined();

      const ended = await draftDesk.sleep.end("agent:night", {
        sleep_id: sleep.sleep_id,
        commit: true,
        summary: "Consolidation on pre-existing published agent concepts (protect=human).",
      });
      expect(ended.state).toBe("committed");
      expect(ended.applied).toBe(4);

      const post = await draftDesk.changes.read({
        ids: [
          "company/agent-rewrite",
          "company/agent-retag",
          "company/agent-merge-src",
          "company/agent-merge-dst",
          "company/agent-archive",
        ],
      });
      const byId = new Map(post.concepts.map((c) => [c.id, c]));

      expect(byId.get("company/agent-rewrite")).toMatchObject({
        status: "published",
        version: 2,
        body: "Rewritten during sleep in draft-only mode.",
      });
      expect(byId.get("company/agent-retag")).toMatchObject({
        status: "published",
        version: 2,
        tags: ["updated"],
      });
      expect(byId.get("company/agent-merge-dst")).toMatchObject({
        status: "published",
        version: 2,
        body: "Consolidated primary content.",
      });
      expect(byId.get("company/agent-merge-src")?.status).toBe("archived");
      expect(byId.get("company/agent-archive")?.status).toBe("archived");
    }

    // Case 2: --agent-writes draft + --sleep-protect none
    {
      const clock = createFakeClock("2026-12-16T10:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });

      const seed = createDesk({ storage, clock, agentWrites: "published" });
      await seed.changes.write("agent:writer", {
        id: "company/agent-doc",
        type: "Note",
        title: "Agent Doc",
        body: "Original agent text.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/agent-tags",
        type: "Note",
        title: "Agent Tags",
        tags: ["v1"],
        body: "Tagged note.",
      });
      await seed.changes.write("human:patryk", {
        id: "company/human-doc",
        type: "Policy",
        title: "Human Doc",
        body: "Original human text.",
      });
      await seed.changes.close();

      const draftDesk = createDesk({
        storage,
        clock,
        agentWrites: "draft",
        sleep: { protect: "none" },
      });
      desks.push(draftDesk);
      await draftDesk.actors.grantRole("agent:night", "sleeper");

      const sleep = await draftDesk.sleep.begin("agent:night");
      expect(sleep.limits.protect).toBe("none");

      const applied = await draftDesk.sleep.apply("agent:night", {
        sleep_id: sleep.sleep_id,
        ops: [
          {
            op: "rewrite",
            id: "company/agent-doc",
            expected_version: 1,
            body: "Rewritten agent text under protect=none.",
            why: "polish",
          },
          {
            op: "retag",
            id: "company/agent-tags",
            tags: ["v2"],
            why: "update tag",
          },
          {
            op: "rewrite",
            id: "company/human-doc",
            expected_version: 1,
            body: "Rewritten human text under protect=none.",
            why: "polish human doc",
          },
        ],
      });
      expect(applied.staged).toBe(3);
      expect(applied.rejected).toEqual([]);
      expect(applied.drafted).toBeUndefined();

      const ended = await draftDesk.sleep.end("agent:night", {
        sleep_id: sleep.sleep_id,
        commit: true,
        summary: "Consolidation with protect=none in draft-only mode.",
      });
      expect(ended.state).toBe("committed");
      expect(ended.applied).toBe(3);

      const post = await draftDesk.changes.read({
        ids: ["company/agent-doc", "company/agent-tags", "company/human-doc"],
      });
      const byId = new Map(post.concepts.map((c) => [c.id, c]));

      expect(byId.get("company/agent-doc")).toMatchObject({
        status: "published",
        version: 2,
        body: "Rewritten agent text under protect=none.",
      });
      expect(byId.get("company/agent-tags")).toMatchObject({
        status: "published",
        version: 2,
        tags: ["v2"],
      });
      expect(byId.get("company/human-doc")).toMatchObject({
        status: "published",
        version: 2,
        body: "Rewritten human text under protect=none.",
      });
    }
  });

  it("forbids an agent from reverting a committed sleep change that touched published concepts in draft-only mode", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });

    const seed = createDesk({ storage, clock, agentWrites: "published" });
    await seed.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Original published pricing.",
    });
    await seed.changes.close();

    const draftDesk = createDesk({ storage, clock, agentWrites: "draft" });
    desks.push(draftDesk);
    await draftDesk.actors.grantRole("agent:night", "sleeper");

    const sleep = await draftDesk.sleep.begin("agent:night");
    await draftDesk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/pricing",
          expected_version: 1,
          body: "Sleep-rewritten pricing.",
          why: "clarify",
        },
      ],
    });
    const ended = await draftDesk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Rewrote published pricing.",
    });
    expect(ended.state).toBe("committed");
    if (!ended.change_id) {
      throw new Error("Expected committed change_id");
    }

    // Reverting would restore company/pricing's published v1 revision -> FORBIDDEN for agents
    await expect(draftDesk.changes.revert("agent:night", ended.change_id)).rejects.toMatchObject({
      code: "FORBIDDEN",
    } satisfies Partial<LoredeskError>);

    // Human can still revert the sleep change cleanly
    const reverted = await draftDesk.changes.revert("human:patryk", ended.change_id);
    expect(reverted.reverted.find((r) => r.id === "company/pricing")).toMatchObject({
      id: "company/pricing",
      deleted: false,
    });
    const afterRevert = await draftDesk.changes.read({ ids: ["company/pricing"] });
    expect(afterRevert.concepts[0]).toMatchObject({
      status: "published",
      body: "Original published pricing.",
    });
  });

  it("keeps default agentWrites='published' unchanged: agent writes are published", async () => {
    const { desk } = await openTestDesk();
    expect(desk.agentWrites).toBe("published");

    const created = await desk.changes.write("agent:writer", {
      id: "company/overview",
      type: "Concept",
      title: "Overview",
      body: "Published directly by agent.",
    });
    expect(created.status).toBe("published");

    const updated = await desk.changes.write("agent:writer", {
      id: "company/overview",
      type: "Concept",
      body: "Updated directly by agent.",
      expected_version: 1,
    });
    expect(updated.status).toBe("published");

    // Agent can still opt into draft and later publish
    const draft = await desk.changes.write("agent:writer", {
      id: "company/wip",
      type: "Concept",
      body: "Explicit agent draft.",
      status: "draft",
    });
    expect(draft.status).toBe("draft");

    const published = await desk.changes.write("agent:writer", {
      id: "company/wip",
      type: "Concept",
      body: "Now published by agent.",
      status: "published",
      expected_version: 1,
    });
    expect(published.status).toBe("published");
  });
});
