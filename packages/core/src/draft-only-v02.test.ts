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

  it("forbids agents from archiving published concepts via write in draft-only mode while allowing draft archiving and human archiving", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });

    const seed = createDesk({ storage, clock, agentWrites: "published" });
    await seed.changes.write("agent:writer", {
      id: "company/agent-published",
      type: "Note",
      title: "Agent Published",
      body: "Published by agent before draft-only mode.",
    });
    await seed.changes.write("human:patryk", {
      id: "company/human-published",
      type: "Policy",
      title: "Human Published",
      body: "Published by human.",
      status: "published",
    });
    await seed.changes.close();

    const desk = createDesk({ storage, clock, agentWrites: "draft" });
    desks.push(desk);

    // Agent attempting to archive a human-authored published concept -> FORBIDDEN
    await expect(
      desk.changes.write("agent:writer", {
        id: "company/human-published",
        type: "Policy",
        body: "Published by human.",
        status: "archived",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);

    // Agent attempting to archive an agent-authored published concept -> FORBIDDEN
    await expect(
      desk.changes.write("agent:writer", {
        id: "company/agent-published",
        type: "Note",
        body: "Published by agent before draft-only mode.",
        status: "archived",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);

    // Both published concepts remain unchanged
    const unchanged = await desk.changes.read({
      ids: ["company/human-published", "company/agent-published"],
    });
    const unchangedById = new Map(unchanged.concepts.map((c) => [c.id, c]));
    expect(unchangedById.get("company/human-published")).toMatchObject({
      status: "published",
      version: 1,
      body: "Published by human.",
    });
    expect(unchangedById.get("company/agent-published")).toMatchObject({
      status: "published",
      version: 1,
      body: "Published by agent before draft-only mode.",
    });

    // Agent may still archive its own draft
    const draft = await desk.changes.write("agent:writer", {
      id: "notes/temp-draft",
      type: "Note",
      body: "Temporary draft.",
    });
    expect(draft.status).toBe("draft");
    const archivedDraft = await desk.changes.write("agent:writer", {
      id: "notes/temp-draft",
      type: "Note",
      body: "Temporary draft.",
      status: "archived",
      expected_version: 1,
    });
    expect(archivedDraft.status).toBe("archived");

    // Human can still archive published concepts
    const humanArchived = await desk.changes.write("human:patryk", {
      id: "company/human-published",
      type: "Policy",
      body: "Published by human.",
      status: "archived",
      expected_version: 1,
    });
    expect(humanArchived.status).toBe("archived");
    expect(humanArchived.version).toBe(2);
  });

  it("forbids agents from deleting published concepts in draft-only mode while allowing draft deletes and human deletes", async () => {
    const { desk } = await openTestDesk({ agentWrites: "draft" });

    await desk.changes.write("human:patryk", {
      id: "company/published-policy",
      type: "Policy",
      title: "Published Policy",
      body: "Important policy.",
      status: "published",
    });
    const draft = await desk.changes.write("agent:writer", {
      id: "notes/agent-draft",
      type: "Note",
      body: "Scratch draft.",
    });
    expect(draft.status).toBe("draft");

    // Agent delete of a published concept -> FORBIDDEN, concept unchanged
    await expect(
      desk.changes.delete("agent:writer", { id: "company/published-policy" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);

    const stillPublished = await desk.changes.read({ ids: ["company/published-policy"] });
    expect(stillPublished.concepts[0]).toMatchObject({
      id: "company/published-policy",
      status: "published",
      version: 1,
    });

    // Agent delete of a draft still works
    const deletedDraft = await desk.changes.delete("agent:writer", { id: "notes/agent-draft" });
    expect(deletedDraft.version).toBe(2);
    const afterDraftDelete = await desk.changes.read({ ids: ["notes/agent-draft"] });
    expect(afterDraftDelete.missing).toEqual(["notes/agent-draft"]);

    // Human delete of a published concept still works
    const deletedPublished = await desk.changes.delete("human:patryk", {
      id: "company/published-policy",
    });
    expect(deletedPublished.version).toBe(2);
    const afterHumanDelete = await desk.changes.read({ ids: ["company/published-policy"] });
    expect(afterHumanDelete.missing).toEqual(["company/published-policy"]);
  });

  it("forbids an agent from directly reverting via id@version to a published revision in draft-only mode", async () => {
    const { desk } = await openTestDesk({ agentWrites: "draft" });

    await desk.changes.write("human:patryk", {
      id: "company/terms",
      type: "Policy",
      title: "Terms",
      body: "Published terms v1.",
      status: "published",
    });
    await desk.changes.write("human:patryk", {
      id: "company/terms",
      type: "Policy",
      title: "Terms",
      body: "Published terms v1.",
      status: "archived",
      expected_version: 1,
    });

    // Direct revert to published v1 by an agent -> FORBIDDEN
    await expect(desk.changes.revert("agent:writer", "company/terms@1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    } satisfies Partial<LoredeskError>);

    const unchanged = await desk.changes.read({ ids: ["company/terms"] });
    expect(unchanged.concepts[0]).toMatchObject({
      status: "archived",
      version: 2,
    });

    // Human can revert via id@version back to published
    const humanReverted = await desk.changes.revert("human:patryk", "company/terms@1");
    expect(humanReverted.reverted).toEqual([{ id: "company/terms", version: 3, deleted: false }]);
    const restored = await desk.changes.read({ ids: ["company/terms"] });
    expect(restored.concepts[0]).toMatchObject({
      status: "published",
      version: 3,
      body: "Published terms v1.",
    });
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

  it.each(["draft", "published"] as const)(
    "preserves declared loredesk.status: draft during importBundle in agentWrites='%s' desks",
    async (agentWrites) => {
      const { desk } = await openTestDesk({ agentWrites });

      const dir = await mkdtemp(join(tmpdir(), `loredesk-import-draft-${agentWrites}-`));
      tempDirs.push(dir);
      await mkdir(join(dir, "notes"), { recursive: true });
      await writeFile(
        join(dir, "notes", "wip.md"),
        `---\ntype: Note\ntitle: Work In Progress\nloredesk:\n  status: draft\n---\n\nDeclared as draft in frontmatter.\n`,
        "utf8",
      );

      const imported = await importBundle(desk.changes, "agent:writer", { dir });
      expect(imported.created).toBe(1);
      expect(imported.concepts).toEqual(["notes/wip"]);

      const read = await desk.changes.read({ ids: ["notes/wip"] });
      expect(read.concepts[0]).toMatchObject({
        id: "notes/wip",
        status: "draft",
        author: "agent:writer",
        body: "Declared as draft in frontmatter.\n",
      });
    },
  );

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

  it("commits sleep retag and merge into human-authored published concepts as draft when protect='human' in draft-only mode", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });

    const seed = createDesk({ storage, clock, agentWrites: "published" });
    await seed.changes.write("human:patryk", {
      id: "company/human-retag",
      type: "Policy",
      title: "Human Retag Policy",
      tags: ["legacy"],
      body: "Human policy body.",
      status: "published",
    });
    await seed.changes.write("human:patryk", {
      id: "company/human-merge-target",
      type: "Policy",
      title: "Human Merge Target",
      body: "Canonical human policy.",
      status: "published",
    });
    await seed.changes.write("agent:writer", {
      id: "company/agent-merge-dup",
      type: "Note",
      title: "Agent Duplicate",
      body: "Duplicate agent note.",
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
    expect(sleep.limits.protect).toBe("human");

    const applied = await draftDesk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "retag",
          id: "company/human-retag",
          tags: ["policy", "reviewed"],
          why: "Normalize tags on human policy",
        },
        {
          op: "merge",
          from: "company/agent-merge-dup",
          into: "company/human-merge-target",
          body: "Canonical human policy with agent details.",
          why: "Fold duplicate agent note into human policy",
        },
      ],
    });
    expect(applied.staged).toBe(2);
    expect(applied.rejected).toEqual([]);
    expect(applied.drafted).toEqual([0, 1]);

    const ended = await draftDesk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Drafted retag and merge targeting human-authored policies.",
    });
    expect(ended.state).toBe("committed");
    expect(ended.applied).toBe(2);
    expect(ended.conflicts).toEqual([]);

    const post = await draftDesk.changes.read({
      ids: [
        "company/human-retag",
        "company/human-merge-target",
        "company/agent-merge-dup",
        ended.report_id as string,
      ],
    });
    const byId = new Map(post.concepts.map((c) => [c.id, c]));
    expect(byId.get("company/human-retag")).toMatchObject({
      status: "draft",
      version: 2,
      tags: ["policy", "reviewed"],
    });
    expect(byId.get("company/human-merge-target")).toMatchObject({
      status: "draft",
      version: 2,
      body: "Canonical human policy with agent details.",
    });
    expect(byId.get("company/agent-merge-dup")).toMatchObject({
      status: "draft",
      version: 2,
      body: "Duplicate agent note.",
      extra: { loredesk: { merged_into: "company/human-merge-target" } },
    });
    expect(byId.get(ended.report_id as string)?.status).toBe("draft");
  });

  it.each(["human", "none"] as const)(
    "applies --agent-writes draft to sleep ops on published concepts when protect='%s'",
    async (protect) => {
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
        id: "company/inbound-md",
        type: "Note",
        title: "Inbound Markdown Link",
        body: "See [old](./agent-merge-src.md) for details.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/inbound-wiki",
        type: "Note",
        title: "Inbound Wikilink",
        body: "See [[company/agent-merge-src]] for details.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/agent-archive",
        type: "Note",
        title: "Agent Archive Target",
        tags: ["keep-me"],
        body: "Obsolete agent note.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/linked-dst",
        type: "Note",
        title: "Linked Dest",
        body: "Reference note.",
      });
      await seed.changes.write("agent:writer", {
        id: "company/linked-src",
        type: "Note",
        title: "Linked Source",
        body: "Links to [dest](./linked-dst.md).",
      });
      await seed.changes.write("human:patryk", {
        id: "company/human-doc",
        type: "Policy",
        title: "Human Doc",
        body: "Original human policy.",
      });
      await seed.changes.close();

      const draftDesk = createDesk({
        storage,
        clock,
        agentWrites: "draft",
        sleep: { protect },
      });
      desks.push(draftDesk);
      await draftDesk.actors.grantRole("agent:night", "sleeper");

      const sleep = await draftDesk.sleep.begin("agent:night");
      expect(sleep.limits.protect).toBe(protect);

      const applied = await draftDesk.sleep.apply("agent:night", {
        sleep_id: sleep.sleep_id,
        ops: [
          // 0: rewrite published agent concept -> drafted
          {
            op: "rewrite",
            id: "company/agent-rewrite",
            expected_version: 1,
            body: "Rewritten during sleep in draft-only mode.",
            why: "tighten prose",
          },
          // 1: retag published agent concept -> drafted
          {
            op: "retag",
            id: "company/agent-retag",
            tags: ["updated"],
            why: "normalize tags",
          },
          // 2: merge published agent concepts with inbound links -> drafted
          {
            op: "merge",
            from: "company/agent-merge-src",
            into: "company/agent-merge-dst",
            body: "Consolidated primary content.",
            why: "deduplicate",
          },
          // 3: archive published agent concept -> drafted (not archived)
          {
            op: "archive",
            id: "company/agent-archive",
            why: "retire obsolete note",
          },
          // 4: link metadata -> unchanged (not drafted)
          {
            op: "link",
            src: "company/linked-src",
            dst: "company/linked-dst",
            weight: 0.9,
            kind: "depends_on",
            why: "boost important link",
          },
          // 5: salience metadata -> unchanged (not drafted)
          {
            op: "salience",
            id: "company/linked-dst",
            value: 0.85,
            why: "frequently referenced",
          },
          // 6: section description -> unchanged (not drafted)
          {
            op: "describe_section",
            path: "company",
            description: "Company knowledge base.",
            why: "summarize section",
          },
          // 7: archive human-authored concept -> HUMAN_PROTECTED if protect="human", drafted if protect="none"
          {
            op: "archive",
            id: "company/human-doc",
            why: "check human protection interaction",
          },
        ],
      });

      if (protect === "human") {
        expect(applied.staged).toBe(7);
        expect(applied.rejected.map((r) => [r.index, r.code])).toEqual([[7, "HUMAN_PROTECTED"]]);
        expect(applied.drafted).toEqual([0, 1, 2, 3]);
      } else {
        expect(applied.staged).toBe(8);
        expect(applied.rejected).toEqual([]);
        expect(applied.drafted).toEqual([0, 1, 2, 3, 7]);
      }

      const ended = await draftDesk.sleep.end("agent:night", {
        sleep_id: sleep.sleep_id,
        commit: true,
        summary: `Draft-only consolidation (protect=${protect}).`,
      });
      expect(ended.state).toBe("committed");
      expect(ended.applied).toBe(protect === "human" ? 7 : 8);
      expect(ended.conflicts).toEqual([]);
      if (!ended.change_id || !ended.report_id) {
        throw new Error("Expected committed change_id and report_id");
      }

      const post = await draftDesk.changes.read({
        ids: [
          "company/agent-rewrite",
          "company/agent-retag",
          "company/agent-merge-src",
          "company/agent-merge-dst",
          "company/inbound-md",
          "company/inbound-wiki",
          "company/agent-archive",
          "company/linked-src",
          "company/linked-dst",
          "company/human-doc",
          ended.report_id,
        ],
      });
      const byId = new Map(post.concepts.map((c) => [c.id, c]));

      expect(byId.get("company/agent-rewrite")).toMatchObject({
        status: "draft",
        version: 2,
        body: "Rewritten during sleep in draft-only mode.",
      });
      expect(byId.get("company/agent-retag")).toMatchObject({
        status: "draft",
        version: 2,
        tags: ["updated"],
      });
      expect(byId.get("company/agent-merge-dst")).toMatchObject({
        status: "draft",
        version: 2,
        body: "Consolidated primary content.",
      });
      expect(byId.get("company/agent-merge-src")).toMatchObject({
        status: "draft",
        version: 2,
        body: "Duplicate content.",
        extra: { loredesk: { merged_into: "company/agent-merge-dst" } },
      });
      expect(byId.get("company/inbound-md")).toMatchObject({
        status: "draft",
        version: 2,
        body: "See [old](./agent-merge-dst.md) for details.",
      });
      expect(byId.get("company/inbound-wiki")).toMatchObject({
        status: "draft",
        version: 2,
        body: "See [[company/agent-merge-dst]] for details.",
      });
      expect(byId.get("company/agent-archive")).toMatchObject({
        status: "draft",
        version: 2,
        tags: ["keep-me"],
        body: "Obsolete agent note.",
      });

      // Link, salience, and describe_section still apply normally without drafting targets
      expect(byId.get("company/linked-src")).toMatchObject({ status: "published", version: 1 });
      expect(byId.get("company/linked-dst")).toMatchObject({ status: "published", version: 1 });
      expect(
        await storage.get<{ weight: number; kind: string | null }>(
          "SELECT weight, kind FROM links WHERE src = 'company/linked-src' AND dst = 'company/linked-dst'",
        ),
      ).toEqual({ weight: 0.9, kind: "depends_on" });
      expect(
        await storage.get<{ salience: number }>(
          "SELECT salience FROM concept_stats WHERE concept_id = 'company/linked-dst'",
        ),
      ).toEqual({ salience: 0.85 });
      expect(
        await storage.get<{ description: string }>(
          "SELECT description FROM sections WHERE path = 'company'",
        ),
      ).toEqual({ description: "Company knowledge base." });

      if (protect === "human") {
        expect(byId.get("company/human-doc")).toMatchObject({ status: "published", version: 1 });
      } else {
        expect(byId.get("company/human-doc")).toMatchObject({
          status: "draft",
          version: 2,
          body: "Original human policy.",
        });
      }

      // Dream journal records the drafted ops including archive
      const journal = byId.get(ended.report_id);
      expect(journal?.status).toBe("draft");
      expect(journal?.body).toContain("## Drafted for human review");
      expect(journal?.body).toContain(
        "- **archive** `company/agent-archive` *(staged as draft for human review)* — retire obsolete note",
      );
      expect(journal?.body).toContain(
        "- **merge** `company/agent-merge-src` → `company/agent-merge-dst` *(staged as draft for human review)* — deduplicate",
      );

      // Single revert by a human restores all concepts, links, salience, and sections cleanly
      await draftDesk.changes.revert("human:patryk", ended.change_id);

      const restored = await draftDesk.changes.read({
        ids: [
          "company/agent-rewrite",
          "company/agent-retag",
          "company/agent-merge-src",
          "company/agent-merge-dst",
          "company/inbound-md",
          "company/inbound-wiki",
          "company/agent-archive",
          "company/human-doc",
          ended.report_id,
        ],
      });
      const restoredById = new Map(restored.concepts.map((c) => [c.id, c]));
      expect(restoredById.get("company/agent-rewrite")).toMatchObject({
        status: "published",
        body: "Original agent body.",
      });
      expect(restoredById.get("company/agent-retag")).toMatchObject({
        status: "published",
        tags: ["old"],
      });
      expect(restoredById.get("company/agent-merge-dst")).toMatchObject({
        status: "published",
        body: "Primary content.",
      });
      expect(restoredById.get("company/agent-merge-src")).toMatchObject({
        status: "published",
        body: "Duplicate content.",
        extra: {},
      });
      expect(restoredById.get("company/inbound-md")).toMatchObject({
        status: "published",
        body: "See [old](./agent-merge-src.md) for details.",
      });
      expect(restoredById.get("company/inbound-wiki")).toMatchObject({
        status: "published",
        body: "See [[company/agent-merge-src]] for details.",
      });
      expect(restoredById.get("company/agent-archive")).toMatchObject({
        status: "published",
        tags: ["keep-me"],
        body: "Obsolete agent note.",
      });
      expect(restoredById.get("company/human-doc")).toMatchObject({
        status: "published",
        body: "Original human policy.",
      });
      expect(restoredById.has(ended.report_id)).toBe(false);
      expect(
        await storage.get<{ weight: number; kind: string | null }>(
          "SELECT weight, kind FROM links WHERE src = 'company/linked-src' AND dst = 'company/linked-dst'",
        ),
      ).toEqual({ weight: 0.5, kind: null });
      expect(
        await storage.get<{ salience: number }>(
          "SELECT salience FROM concept_stats WHERE concept_id = 'company/linked-dst'",
        ),
      ).toEqual({ salience: 0.5 });
      expect(
        await storage.get<{ description: string }>(
          "SELECT description FROM sections WHERE path = 'company'",
        ),
      ).toBeUndefined();
    },
  );

  it("applies --agent-writes draft to sleep even when the sleeper actor is human:*", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });

    const seed = createDesk({ storage, clock, agentWrites: "published" });
    await seed.changes.write("agent:writer", {
      id: "company/note",
      type: "Note",
      title: "Note",
      body: "Original note.",
    });
    await seed.changes.write("agent:writer", {
      id: "company/retire",
      type: "Note",
      title: "Retire",
      body: "Old note.",
    });
    await seed.changes.close();

    const draftDesk = createDesk({
      storage,
      clock,
      agentWrites: "draft",
      sleep: { protect: "none" },
    });
    desks.push(draftDesk);
    await draftDesk.actors.grantRole("human:patryk", "sleeper");

    const sleep = await draftDesk.sleep.begin("human:patryk");
    const applied = await draftDesk.sleep.apply("human:patryk", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/note",
          expected_version: 1,
          body: "Rewritten by human sleeper.",
          why: "clarify",
        },
        {
          op: "archive",
          id: "company/retire",
          why: "obsolete",
        },
      ],
    });
    expect(applied.staged).toBe(2);
    expect(applied.drafted).toEqual([0, 1]);

    const ended = await draftDesk.sleep.end("human:patryk", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Human sleeper run in draft-only mode.",
    });
    expect(ended.state).toBe("committed");

    const post = await draftDesk.changes.read({ ids: ["company/note", "company/retire"] });
    const byId = new Map(post.concepts.map((c) => [c.id, c]));
    expect(byId.get("company/note")).toMatchObject({
      status: "draft",
      version: 2,
      body: "Rewritten by human sleeper.",
    });
    expect(byId.get("company/retire")).toMatchObject({
      status: "draft",
      version: 2,
      body: "Old note.",
    });
  });

  it("keeps default agentWrites='published' sleep behaviour unchanged (published stays published, archive archives)", async () => {
    const { desk } = await openTestDesk({ agentWrites: "published", sleep: { protect: "human" } });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.changes.write("agent:writer", {
      id: "company/rewrite-me",
      type: "Note",
      body: "Original.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/retag-me",
      type: "Note",
      tags: ["a"],
      body: "Retag me.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/merge-src",
      type: "Note",
      body: "Dup.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/merge-dst",
      type: "Note",
      body: "Primary.",
    });
    await desk.changes.write("agent:writer", {
      id: "company/inbound",
      type: "Note",
      body: "Links to [src](./merge-src.md).",
    });
    await desk.changes.write("agent:writer", {
      id: "company/archive-me",
      type: "Note",
      body: "Archive me.",
    });

    const sleep = await desk.sleep.begin("agent:night");
    const applied = await desk.sleep.apply("agent:night", {
      sleep_id: sleep.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/rewrite-me",
          expected_version: 1,
          body: "Updated.",
          why: "refresh",
        },
        {
          op: "retag",
          id: "company/retag-me",
          tags: ["b"],
          why: "clean tags",
        },
        {
          op: "merge",
          from: "company/merge-src",
          into: "company/merge-dst",
          body: "Merged.",
          why: "dedup",
        },
        {
          op: "archive",
          id: "company/archive-me",
          why: "stale",
        },
      ],
    });
    expect(applied.staged).toBe(4);
    expect(applied.rejected).toEqual([]);
    expect(applied.drafted).toBeUndefined();

    const ended = await desk.sleep.end("agent:night", {
      sleep_id: sleep.sleep_id,
      commit: true,
      summary: "Default published-mode sleep.",
    });
    expect(ended.state).toBe("committed");

    const post = await desk.changes.read({
      ids: [
        "company/rewrite-me",
        "company/retag-me",
        "company/merge-src",
        "company/merge-dst",
        "company/inbound",
        "company/archive-me",
      ],
    });
    const byId = new Map(post.concepts.map((c) => [c.id, c]));
    expect(byId.get("company/rewrite-me")).toMatchObject({ status: "published", body: "Updated." });
    expect(byId.get("company/retag-me")).toMatchObject({ status: "published", tags: ["b"] });
    expect(byId.get("company/merge-dst")).toMatchObject({ status: "published", body: "Merged." });
    expect(byId.get("company/merge-src")).toMatchObject({
      status: "archived",
      extra: { loredesk: { merged_into: "company/merge-dst" } },
    });
    expect(byId.get("company/inbound")).toMatchObject({
      status: "published",
      body: "Links to [src](./merge-dst.md).",
    });
    expect(byId.get("company/archive-me")?.status).toBe("archived");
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

  it("forbids agents from creating a new concept with status 'archived' in draft-only mode while allowing humans and default mode", async () => {
    const { desk: draftDesk } = await openTestDesk({ agentWrites: "draft" });

    // Agent creating a new concept with status 'archived' -> FORBIDDEN
    await expect(
      draftDesk.changes.write("agent:writer", {
        id: "company/new-archived",
        type: "Note",
        body: "Should not be created archived by agent.",
        status: "archived",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);
    expect((await draftDesk.changes.read({ ids: ["company/new-archived"] })).missing).toEqual([
      "company/new-archived",
    ]);

    // Human can create a new concept with status 'archived' even in draft-only mode
    const humanCreated = await draftDesk.changes.write("human:patryk", {
      id: "company/human-archived",
      type: "Note",
      body: "Created archived by human.",
      status: "archived",
    });
    expect(humanCreated.status).toBe("archived");

    // Default mode (agentWrites='published') is unaffected
    const { desk: pubDesk } = await openTestDesk({ agentWrites: "published" });
    const agentCreated = await pubDesk.changes.write("agent:writer", {
      id: "company/agent-archived",
      type: "Note",
      body: "Created archived by agent in default mode.",
      status: "archived",
    });
    expect(agentCreated.status).toBe("archived");
  });

  it("captures draft-only mode once at sleep_begin and honours it across desk restarts with different agentWrites", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });

    // Direction 1: begin sleep with agentWrites="published", continue/commit on desk with agentWrites="draft"
    const pubDesk1 = createDesk({ storage, clock, agentWrites: "published" });
    await pubDesk1.actors.grantRole("agent:night", "sleeper");
    await pubDesk1.changes.write("agent:writer", {
      id: "company/policy-a",
      type: "Policy",
      body: "Original policy A.",
      status: "published",
    });
    const sleep1 = await pubDesk1.sleep.begin("agent:night");
    // Internal _draft_only key must NOT leak in the returned packet
    expect("_draft_only" in sleep1.packet).toBe(false);
    const rawPacket1 = await storage.get<{ packet: string }>(
      "SELECT packet FROM sleeps WHERE id = ?",
      [sleep1.sleep_id],
    );
    expect(JSON.parse(rawPacket1?.packet ?? "{}")._draft_only).toBe(false);
    await pubDesk1.changes.close();

    // Reopen desk on the same storage with agentWrites="draft"
    const draftDesk1 = createDesk({ storage, clock, agentWrites: "draft" });
    const apply1 = await draftDesk1.sleep.apply("agent:night", {
      sleep_id: sleep1.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/policy-a",
          expected_version: 1,
          body: "Polished policy A during published-mode sleep.",
          why: "clarify",
        },
      ],
    });
    expect(apply1.staged).toBe(1);
    expect(apply1.drafted).toBeUndefined();
    const end1 = await draftDesk1.sleep.end("agent:night", {
      sleep_id: sleep1.sleep_id,
      commit: true,
      summary: "Published-mode sleep committed on draft-mode desk.",
    });
    expect(end1.state).toBe("committed");
    const after1 = (await draftDesk1.changes.read({ ids: ["company/policy-a"] })).concepts[0];
    expect(after1).toMatchObject({
      status: "published",
      body: "Polished policy A during published-mode sleep.",
    });

    // Direction 2: begin sleep with agentWrites="draft", continue/commit on desk with agentWrites="published"
    await draftDesk1.changes.write("human:patryk", {
      id: "company/policy-b",
      type: "Policy",
      body: "Original policy B.",
      status: "published",
    });
    const sleep2 = await draftDesk1.sleep.begin("agent:night");
    expect("_draft_only" in sleep2.packet).toBe(false);
    const rawPacket2 = await storage.get<{ packet: string }>(
      "SELECT packet FROM sleeps WHERE id = ?",
      [sleep2.sleep_id],
    );
    expect(JSON.parse(rawPacket2?.packet ?? "{}")._draft_only).toBe(true);
    await draftDesk1.changes.close();

    // Reopen desk on the same storage with agentWrites="published" and protect="none"
    // so only draft-only mode can cause the rewrite to become a draft.
    const pubDesk2 = createDesk({
      storage,
      clock,
      agentWrites: "published",
      sleep: { protect: "none" },
    });
    desks.push(pubDesk2);
    // Note: sleep2 was begun with protect="human" on policy-b (human) so let's also test an agent-authored concept
    await pubDesk2.sleep.end("agent:night", {
      sleep_id: sleep2.sleep_id,
      commit: false,
      summary: "abort before testing agent-authored concept",
    });
    await pubDesk2.changes.write("agent:writer", {
      id: "company/agent-policy-c",
      type: "Policy",
      body: "Original agent policy C.",
      status: "published",
    });
    await pubDesk2.changes.close();
    // Remove pubDesk2 from desks array since we will close storage via final desk
    desks.pop();

    const draftDesk2 = createDesk({
      storage,
      clock,
      agentWrites: "draft",
      sleep: { protect: "none" },
    });
    const sleep3 = await draftDesk2.sleep.begin("agent:night");
    expect("_draft_only" in sleep3.packet).toBe(false);
    await draftDesk2.changes.close();

    const pubDesk3 = createDesk({
      storage,
      clock,
      agentWrites: "published",
      sleep: { protect: "none" },
    });
    desks.push(pubDesk3);
    const apply3 = await pubDesk3.sleep.apply("agent:night", {
      sleep_id: sleep3.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/agent-policy-c",
          expected_version: 1,
          body: "Polished policy C during draft-mode sleep.",
          why: "clarify",
        },
      ],
    });
    expect(apply3.staged).toBe(1);
    expect(apply3.drafted).toEqual([0]);
    const end3 = await pubDesk3.sleep.end("agent:night", {
      sleep_id: sleep3.sleep_id,
      commit: true,
      summary: "Draft-mode sleep committed on published-mode desk.",
    });
    expect(end3.state).toBe("committed");
    const after3 = (await pubDesk3.changes.read({ ids: ["company/agent-policy-c"] })).concepts[0];
    expect(after3).toMatchObject({
      status: "draft",
      body: "Polished policy C during draft-mode sleep.",
    });

    // Legacy fallback: a sleep row whose packet JSON lacks _draft_only falls back to current desk setting
    await pubDesk3.changes.write("agent:writer", {
      id: "company/legacy-sleep-doc",
      type: "Policy",
      body: "Legacy doc.",
      status: "published",
    });
    const sleep4 = await pubDesk3.sleep.begin("agent:night");
    const stored4 = await storage.get<{ packet: string }>(
      "SELECT packet FROM sleeps WHERE id = ?",
      [sleep4.sleep_id],
    );
    const stripped = JSON.parse(stored4?.packet ?? "{}") as Record<string, unknown>;
    delete stripped._draft_only;
    await storage.run("UPDATE sleeps SET packet = ? WHERE id = ?", [
      JSON.stringify(stripped),
      sleep4.sleep_id,
    ]);
    await pubDesk3.changes.close();
    desks.pop();

    const draftFallbackDesk = createDesk({
      storage,
      clock,
      agentWrites: "draft",
      sleep: { protect: "none" },
    });
    desks.push(draftFallbackDesk);
    const apply4 = await draftFallbackDesk.sleep.apply("agent:night", {
      sleep_id: sleep4.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/legacy-sleep-doc",
          expected_version: 1,
          body: "Legacy sleep fallback rewrite.",
          why: "clarify",
        },
      ],
    });
    expect(apply4.drafted).toEqual([0]);
    await draftFallbackDesk.sleep.end("agent:night", {
      sleep_id: sleep4.sleep_id,
      commit: true,
      summary: "Legacy fallback sleep",
    });
    const after4 = (await draftFallbackDesk.changes.read({ ids: ["company/legacy-sleep-doc"] }))
      .concepts[0];
    expect(after4?.status).toBe("draft");
  });
});
