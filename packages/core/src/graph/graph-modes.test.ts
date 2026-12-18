import { afterEach, describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "../acl/index.js";
import { createFakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import { onConflictTarget } from "../storage/dialect.js";
import { openDatabase } from "../storage/open.js";
import { relativeConceptLink } from "./graph-modes.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeDesk(now = "2026-12-18T10:00:00.000Z") {
  const clock = createFakeClock(now);
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock, sleep: { protect: "none" } });
  cleanups.push(() => desk.close());
  return { desk, clock, storage };
}

async function seedSleepRunner(desk: Desk) {
  await desk.actors.addActor("human:owner", { name: "Owner" });
  await desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
  await desk.actors.grantRole("agent:sleeper", "sleeper");
}

describe("relativeConceptLink", () => {
  it("computes clean relative markdown paths across folders and root", () => {
    expect(relativeConceptLink("company/pricing", "company/roadmap")).toBe("./roadmap.md");
    expect(relativeConceptLink("company/pricing", "product/features")).toBe(
      "../product/features.md",
    );
    expect(relativeConceptLink("overview", "company/pricing")).toBe("./company/pricing.md");
    expect(relativeConceptLink("company/pricing", "overview")).toBe("../overview.md");
    expect(relativeConceptLink("a/b/c", "a/d/e")).toBe("../d/e.md");
  });
});

describe("Mode 1: Last night's sleep (getLastNight)", () => {
  it("returns sleep: null and zero summary when no committed sleep exists", async () => {
    const { desk } = await makeDesk();
    const res = await desk.graph.getLastNight();
    expect(res).toEqual({
      sleep: null,
      nodes: [],
      edges: [],
      truncated: false,
      total_nodes: 0,
      summary: {
        added: 0,
        updated: 0,
        archived: 0,
        salience_up: 0,
        salience_down: 0,
        links_changed: 0,
      },
    });
    await expect(desk.graph.getLastNight({ sleep_id: 99 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("reports added, updated, archived, salience deltas, and link changes from the latest non-reverted sleep", async () => {
    const { desk } = await makeDesk();
    await seedSleepRunner(desk);

    await desk.changes.write("human:owner", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "See [Roadmap](./roadmap.md) and [Legacy](./legacy.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "company/roadmap",
      type: "Plan",
      title: "Roadmap",
      body: "See [Pricing](./pricing.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "company/legacy",
      type: "Note",
      title: "Legacy Note",
      body: "Old info.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "secret/memo",
      type: "Note",
      title: "Secret Memo",
      body: "Private note.",
      status: "published",
    });

    const begin = await desk.sleep.begin("agent:sleeper");
    await desk.sleep.apply("agent:sleeper", {
      sleep_id: begin.sleep_id,
      ops: [
        {
          op: "rewrite",
          id: "company/pricing",
          expected_version: 1,
          body: "Updated pricing. See [Roadmap](./roadmap.md) and [Legacy](./legacy.md).",
          why: "refresh pricing",
        },
        { op: "archive", id: "company/legacy", why: "deprecated" },
        { op: "salience", id: "company/roadmap", value: 0.85, why: "high usage" },
        { op: "salience", id: "secret/memo", value: 0.2, why: "low usage" },
        {
          op: "link",
          src: "company/pricing",
          dst: "company/roadmap",
          weight: 0.9,
          kind: "references",
          why: "strong coupling",
        },
        {
          op: "link",
          src: "company/roadmap",
          dst: "company/pricing",
          weight: 0.2,
          why: "weak backlink",
        },
      ],
    });
    const end = await desk.sleep.end("agent:sleeper", {
      sleep_id: begin.sleep_id,
      commit: true,
      summary: "Nightly consolidation.",
    });
    expect(end.state).toBe("committed");

    const full = await desk.graph.getLastNight();
    expect(full.sleep).not.toBeNull();
    expect(full.sleep?.id).toBe(begin.sleep_id);
    expect(full.sleep?.change_id).toBe(end.change_id);
    expect(full.sleep?.report_id).toBe(end.report_id);
    // Must never expose actor, packet, ops
    expect("actor" in (full.sleep as object)).toBe(false);
    expect("packet" in (full.sleep as object)).toBe(false);
    expect("ops" in (full.sleep as object)).toBe(false);

    const byId = new Map(full.nodes.map((n) => [n.id, n]));
    expect(byId.get("company/pricing")?.action).toBe("updated");
    expect(byId.get("company/legacy")?.action).toBe("archived");
    expect(byId.get("company/roadmap")?.action).toBe("salience_up");
    expect(byId.get("company/roadmap")?.salience_delta).toBeCloseTo(0.35, 3);
    expect(byId.get("secret/memo")?.action).toBe("salience_down");
    expect(byId.get(end.report_id as string)?.action).toBe("added");

    expect(full.edges).toHaveLength(2);
    expect(
      full.edges.find((e) => e.source === "company/pricing" && e.target === "company/roadmap")
        ?.action,
    ).toBe("strengthened");
    expect(
      full.edges.find((e) => e.source === "company/roadmap" && e.target === "company/pricing")
        ?.action,
    ).toBe("weakened");

    expect(full.summary).toEqual({
      added: 1, // dream journal
      updated: 1,
      archived: 1,
      salience_up: 1,
      salience_down: 1,
      links_changed: 2,
    });

    // ACL filtering hides secret/memo and sleep/ report
    await desk.actors.addActor("agent:reader", { name: "Reader" });
    await desk.acl.set("agent:reader", "secret/", "none");
    await desk.acl.set("agent:reader", "sleep/", "none");
    const readerAcl = await desk.acl.viewFor("agent:reader");
    const restricted = await desk.graph.getLastNight({}, { acl: readerAcl });
    expect(restricted.sleep?.report_id).toBeUndefined();
    expect(restricted.nodes.some((n) => n.id === "secret/memo")).toBe(false);
    expect(restricted.nodes.some((n) => n.id.startsWith("sleep/"))).toBe(false);
    expect(restricted.summary).toEqual({
      added: 0,
      updated: 1,
      archived: 1,
      salience_up: 1,
      salience_down: 0,
      links_changed: 2,
    });

    // Reverting the sleep causes getLastNight() to return sleep: null and sleep_id to 404
    await desk.changes.revert("human:owner", end.change_id as string);
    const afterRevert = await desk.graph.getLastNight();
    expect(afterRevert.sleep).toBeNull();
    expect(afterRevert.nodes).toEqual([]);
    await expect(desk.graph.getLastNight({ sleep_id: begin.sleep_id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("Mode 2: Health analysis & fixes (getHealth, applyHealthFix)", () => {
  it("detects orphans, small islands, and duplicates accurately", async () => {
    const { desk } = await makeDesk();
    await desk.actors.addActor("human:owner", { name: "Owner" });

    // Main component of size 4 (NOT an island when island_max_size = 3)
    await desk.changes.write("human:owner", {
      id: "main/a",
      type: "Note",
      title: "Architecture Overview",
      body: "See [B](./b.md) and [C](./c.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "main/b",
      type: "Note",
      title: "Backend Services",
      body: "See [D](./d.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "main/c",
      type: "Note",
      title: "Frontend App",
      body: "Client UI.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "main/d",
      type: "Note",
      title: "Database Schema",
      body: "Tables.",
      status: "published",
    });

    // Island of size 2
    await desk.changes.write("human:owner", {
      id: "island/one",
      type: "Note",
      title: "Island One",
      body: "Links to [Two](./two.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "island/two",
      type: "Note",
      title: "Island Two",
      body: "Links back to [One](./one.md).",
      status: "published",
    });

    // Orphans + duplicates (same_title, same_slug, similar_title)
    await desk.changes.write("human:owner", {
      id: "sales/pricing-policy",
      type: "Policy",
      title: "Enterprise Pricing Policy",
      body: "Sales copy.",
      tags: ["sales"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "ops/pricing-policy",
      type: "Policy",
      title: "Regional Rates",
      body: "Ops copy with same slug.",
      tags: ["ops"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "hr/handbook",
      type: "Policy",
      title: "Enterprise Pricing Policy",
      body: "Duplicate title.",
      tags: ["hr", "shared"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "legal/pricing-guide",
      type: "Policy",
      title: "Enterprise Pricing Policy Guide",
      body: "Similar title.",
      status: "published",
    });

    // Self-loop should still count as orphan
    await desk.changes.write("human:owner", {
      id: "solo/loop",
      type: "Note",
      title: "Self Loop",
      body: "Points to [self](./loop.md).",
      status: "published",
    });

    const health = await desk.graph.getHealth({ island_max_size: 3 });
    expect(health.summary.total_nodes).toBe(11);
    expect(health.summary.orphan_count).toBe(5);
    expect(health.orphans.map((o) => o.id)).toContain("solo/loop");
    expect(health.summary.island_count).toBe(1);
    expect(health.summary.island_node_count).toBe(2);
    expect(health.islands[0]).toMatchObject({
      id: "island/one",
      size: 2,
    });

    const dupReasons = new Map(health.duplicates.map((d) => [`${d.a}|${d.b}`, d.reason]));
    expect(dupReasons.get("hr/handbook|sales/pricing-policy")).toBe("same_title");
    expect(dupReasons.get("ops/pricing-policy|sales/pricing-policy")).toBe("same_slug");
    expect(dupReasons.get("legal/pricing-guide|sales/pricing-policy")).toBe("similar_title");
  });

  it("applies link, archive, and merge_duplicate fixes via ChangeService with ACL checks", async () => {
    const { desk } = await makeDesk();
    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:limited", { name: "Limited" });
    await desk.acl.set("agent:limited", "locked/", "read");
    await desk.acl.set("agent:limited", "hidden/", "none");

    await desk.changes.write("human:owner", {
      id: "docs/orphan",
      type: "Note",
      title: "Orphan Doc",
      body: "Needs a link.",
      tags: ["doc"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/hub",
      type: "Note",
      title: "Main Hub",
      body: "Central concept.",
      tags: ["hub"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/dupe",
      type: "Note",
      title: "Orphan Doc",
      body: "Duplicate content.",
      tags: ["extra-tag", "doc"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "locked/policy",
      type: "Policy",
      title: "Locked",
      body: "Read only.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "hidden/secret",
      type: "Note",
      title: "Hidden",
      body: "Top secret.",
      status: "published",
    });

    const limitedAcl = await desk.acl.viewFor("agent:limited");

    // ACL enforcement: read-only source -> FORBIDDEN, hidden target -> NOT_FOUND
    await expect(
      desk.graph.applyHealthFix(
        "agent:limited",
        { action: "link", source: "locked/policy", target: "docs/hub" },
        { acl: limitedAcl },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      desk.graph.applyHealthFix(
        "agent:limited",
        { action: "link", source: "docs/orphan", target: "hidden/secret" },
        { acl: limitedAcl },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Self-link rejected
    await expect(
      desk.graph.applyHealthFix("human:owner", {
        action: "link",
        source: "docs/orphan",
        target: "docs/orphan",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Action 1: link
    const link1 = await desk.graph.applyHealthFix("human:owner", {
      action: "link",
      source: "docs/orphan",
      target: "docs/hub",
    });
    expect(link1).toMatchObject({
      action: "link",
      source: "docs/orphan",
      target: "docs/hub",
      already_linked: false,
    });
    const orphanRead = await desk.changes.read({ ids: ["docs/orphan"] });
    expect(orphanRead.concepts[0]?.links).toContain("docs/hub");
    expect(orphanRead.concepts[0]?.version).toBe(2);

    // Second link is idempotent
    const link2 = await desk.graph.applyHealthFix("human:owner", {
      action: "link",
      source: "docs/orphan",
      target: "docs/hub",
    });
    expect(link2).toMatchObject({ action: "link", already_linked: true });

    // Action 2: merge_duplicate (merges tags + archives duplicate)
    const merged = await desk.graph.applyHealthFix("human:owner", {
      action: "merge_duplicate",
      keep: "docs/orphan",
      archive: "docs/dupe",
    });
    expect(merged.action).toBe("merge_duplicate");
    if (merged.action === "merge_duplicate") {
      expect(merged.keep_change_id).toBeDefined();
      expect(merged.archive_change_id).toBeDefined();
    }
    const afterMerge = await desk.changes.read({ ids: ["docs/orphan", "docs/dupe"] });
    const kept = afterMerge.concepts.find((c) => c.id === "docs/orphan");
    const archivedDupe = afterMerge.concepts.find((c) => c.id === "docs/dupe");
    expect(kept?.tags).toEqual(["doc", "extra-tag"]);
    expect(archivedDupe?.status).toBe("archived");
    expect(archivedDupe?.links).toContain("docs/orphan");

    // Action 3: archive (never hard-deletes; history preserved)
    const arch = await desk.graph.applyHealthFix("human:owner", {
      action: "archive",
      id: "docs/hub",
    });
    expect(arch.action).toBe("archive");
    const hubHist = await desk.changes.history("docs/hub");
    expect(hubHist.length).toBe(2);
    expect(hubHist[0]?.status).toBe("archived");
  });
});

describe("Mode 3: Agent view through ACL (getAgentView)", () => {
  it("enforces D7 authorization, D3 task inheritance, and agent:anonymous semantics", async () => {
    const { desk } = await makeDesk();
    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:sales", { name: "Sales Bot" });
    await desk.actors.addActor("agent:ops", { name: "Ops Bot" });

    await desk.changes.write("human:owner", {
      id: "public/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Public.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "public/wip",
      type: "Note",
      title: "WIP Draft",
      body: "Draft.",
      status: "draft",
    });
    await desk.changes.write("human:owner", {
      id: "finance/payroll",
      type: "Note",
      title: "Payroll",
      body: "Confidential.",
      status: "published",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Confidential",
    });
    const secretTask = await desk.tasks.taskCreate("human:owner", {
      title: "Secret Task",
      body: "Task under secret project.",
      project: "projects/secret-proj",
    });

    await desk.acl.set("agent:sales", "", "read");
    await desk.acl.set("agent:sales", "public/", "write");
    await desk.acl.set("agent:sales", "finance/", "none");
    await desk.acl.set("agent:sales", "projects/secret-proj", "none");

    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "finance/", "none");

    // 1. Human inspects agent:sales
    const humanSales = await desk.graph.getAgentView("human:owner", { actor: "agent:sales" });
    expect(humanSales.actor).toBe("agent:sales");
    expect(humanSales.rules).toHaveLength(4);
    const salesById = new Map(humanSales.nodes.map((n) => [n.id, n]));
    expect(salesById.get("public/pricing")).toMatchObject({
      access: "write",
      matched_prefix: "public/",
    });
    expect(salesById.get("finance/payroll")).toMatchObject({
      access: "none",
      matched_prefix: "finance/",
    });
    // D3 task-project inheritance: task inherits 'none' from projects/secret-proj
    expect(salesById.get(secretTask.id)).toMatchObject({
      access: "none",
      matched_prefix: "projects/secret-proj",
    });
    expect(humanSales.summary.none_count).toBe(3); // finance/payroll, projects/secret-proj, secretTask

    // 2. Human inspects agent:anonymous (never 'write', drafts are 'none')
    const humanAnon = await desk.graph.getAgentView("human:owner", { actor: ANONYMOUS_ACL_ACTOR });
    const anonById = new Map(humanAnon.nodes.map((n) => [n.id, n]));
    expect(anonById.get("public/pricing")?.access).toBe("read");
    expect(anonById.get("public/wip")?.access).toBe("none");
    expect(anonById.get("finance/payroll")?.access).toBe("none");
    expect(humanAnon.summary.write_count).toBe(0);

    // 3. Unknown actor returns NOT_FOUND for humans
    await expect(
      desk.graph.getAgentView("human:owner", { actor: "agent:does-not-exist" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 4. Agent inspecting itself only sees readable nodes (none_count: 0)
    const salesAcl = await desk.acl.viewFor("agent:sales");
    const selfView = await desk.graph.getAgentView("agent:sales", {}, { callerAcl: salesAcl });
    expect(selfView.actor).toBe("agent:sales");
    expect(selfView.summary.none_count).toBe(0);
    expect(selfView.nodes.some((n) => n.id === "finance/payroll")).toBe(false);
    expect(selfView.nodes.some((n) => n.id === secretTask.id)).toBe(false);

    // 5. Agent requesting ANY other actor gets 403 FORBIDDEN (even if nonexistent)
    await expect(
      desk.graph.getAgentView("agent:sales", { actor: "agent:ops" }, { callerAcl: salesAcl }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      desk.graph.getAgentView(
        "agent:sales",
        { actor: "agent:nonexistent" },
        { callerAcl: salesAcl },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("Mode 4: Usage heat (getHeat)", () => {
  it("computes window-aware normalized heat scores and respects ACL", async () => {
    const { desk, clock, storage } = await makeDesk("2026-12-01T10:00:00.000Z");
    await desk.actors.addActor("human:owner", { name: "Owner" });

    await desk.changes.write("human:owner", {
      id: "docs/old-hot",
      type: "Note",
      title: "Old Hot",
      body: "Read a long time ago.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/recent-hot",
      type: "Note",
      title: "Recent Hot",
      body: "Read recently.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/cold",
      type: "Note",
      title: "Cold",
      body: "Never read.",
      status: "published",
    });

    // Seed old stats on 2026-12-01 (40 days before final clock)
    await storage.run(
      `INSERT INTO concept_stats (concept_id, reads, reads_since_sleep, last_read_at, cited_by_tasks, salience)
       VALUES (?, 40, 0, ?, 0, 0.5)
       ON CONFLICT ${onConflictTarget(storage.dialect, "concept_id")} DO UPDATE SET reads = 40, last_read_at = excluded.last_read_at`,
      ["docs/old-hot", "2026-12-01T10:00:00.000Z"],
    );

    // Advance 40 days to 2027-01-10
    clock.advance(40 * 86_400_000);
    await storage.run(
      `INSERT INTO concept_stats (concept_id, reads, reads_since_sleep, last_read_at, cited_by_tasks, salience)
       VALUES (?, 20, 0, ?, 3, 0.5)
       ON CONFLICT ${onConflictTarget(storage.dialect, "concept_id")} DO UPDATE SET reads = 20, last_read_at = excluded.last_read_at, cited_by_tasks = 3`,
      ["docs/recent-hot", clock.now()],
    );
    await desk.changes.write("human:owner", {
      id: "docs/recent-hot",
      type: "Note",
      title: "Recent Hot",
      body: "Updated recently.",
      expected_version: 1,
      status: "published",
    });

    const heat7d = await desk.graph.getHeat({ window: "7d" });
    expect(heat7d.window).toBe("7d");
    expect(heat7d.since).toBeDefined();
    // In 7d window, old-hot's 40 reads decay to floor(40 * 0.25) = 10, while recent-hot has 20 + 2*1 + 3 = 25
    expect(heat7d.nodes[0]?.id).toBe("docs/recent-hot");
    expect(heat7d.nodes[0]?.heat).toBe(1);
    const old7d = heat7d.nodes.find((n) => n.id === "docs/old-hot");
    expect(old7d && old7d.heat < 1).toBe(true);

    const heatAll = await desk.graph.getHeat({ window: "all" });
    expect(heatAll.since).toBeUndefined();
    // In "all" window, old-hot has full 40 + 2*1 = 42 > recent-hot's 20 + 2*2 + 3 = 27
    expect(heatAll.nodes[0]?.id).toBe("docs/old-hot");
    expect(heatAll.nodes[0]?.heat).toBe(1);
  });
});

describe("5000-node performance benchmark across all 4 graph modes", () => {
  it("runs last-night, health, agent-view, and heat quickly on a 5000-node desk", async () => {
    const { desk, clock, storage } = await makeDesk("2026-12-18T10:00:00.000Z");
    const N = 5000;
    const now = clock.now();

    await storage.transaction(async (tx) => {
      await tx.run(
        "INSERT INTO actors (id, kind, name, created_at) VALUES ('human:owner', 'human', 'Owner', ?)",
        [now],
      );
      await tx.run(
        "INSERT INTO actors (id, kind, name, created_at) VALUES ('agent:bot', 'agent', 'Bot', ?)",
        [now],
      );
      await tx.run(
        "INSERT INTO acl (actor, prefix, access) VALUES ('agent:bot', '', 'read'), ('agent:bot', 'folder0/', 'write'), ('agent:bot', 'folder9/', 'none')",
      );

      // Seed 1 initial change + 1 committed sleep change
      await tx.run(
        "INSERT INTO changes (id, at, actor, kind, message) VALUES (1, ?, 'human:owner', 'import', 'seed 5000')",
        [now],
      );
      await tx.run(
        "INSERT INTO changes (id, at, actor, kind, message) VALUES (2, ?, 'agent:bot', 'sleep', 'nightly sleep')",
        [now],
      );
      await tx.run(
        `INSERT INTO sleeps (id, actor, state, since_change, head_change, lease_until, packet, ops, change_id, started_at, ended_at)
         VALUES (1, 'agent:bot', 'committed', 0, 1, ?, '{}', '[]', 2, ?, ?)`,
        [now, now, now],
      );

      for (let i = 0; i < N; i++) {
        const folder = `folder${i % 10}`;
        const id = `${folder}/concept-${String(i).padStart(4, "0")}`;
        // Include a few exact duplicate titles and common words ("guide") to test O(N) bucketing
        const title = i < 6 ? `Duplicate Topic ${i % 3}` : `Guide Topic ${i} Overview`;
        await tx.run(
          `INSERT INTO concepts (id, type, title, tags, extra, status, body, version, created_at, updated_at)
           VALUES (?, 'Note', ?, '[]', '{}', 'published', 'body', 1, ?, ?)`,
          [id, title, now, now],
        );
        await tx.run(
          `INSERT INTO concept_stats (concept_id, reads, reads_since_sleep, last_read_at, cited_by_tasks, salience)
           VALUES (?, ?, 0, ?, ?, 0.5)`,
          [id, i % 50, now, i % 5 === 0 ? 1 : 0],
        );
      }

      // Connect nodes 0..4499 into one large component, leave 4500..4599 as 50 size-2 islands, and 4600..4999 as 400 orphans
      for (let i = 0; i < 4499; i++) {
        const src = `folder${i % 10}/concept-${String(i).padStart(4, "0")}`;
        const dst = `folder${(i + 1) % 10}/concept-${String(i + 1).padStart(4, "0")}`;
        await tx.run("INSERT INTO links (src, dst, weight) VALUES (?, ?, 0.5)", [src, dst]);
      }
      for (let i = 4500; i < 4600; i += 2) {
        const src = `folder${i % 10}/concept-${String(i).padStart(4, "0")}`;
        const dst = `folder${(i + 1) % 10}/concept-${String(i + 1).padStart(4, "0")}`;
        await tx.run("INSERT INTO links (src, dst, weight) VALUES (?, ?, 0.5)", [src, dst]);
      }

      // Seed 100 sleep salience changes + 50 sleep link changes + 500 events
      for (let i = 0; i < 100; i++) {
        const id = `folder${i % 10}/concept-${String(i).padStart(4, "0")}`;
        await tx.run(
          `INSERT INTO change_meta (change_id, kind, src, dst, before_salience, after_salience)
           VALUES (2, 'salience', ?, '', 0.5, ?)`,
          [id, i % 2 === 0 ? 0.8 : 0.3],
        );
      }
      for (let i = 0; i < 50; i++) {
        const src = `folder${i % 10}/concept-${String(i).padStart(4, "0")}`;
        const dst = `folder${(i + 1) % 10}/concept-${String(i + 1).padStart(4, "0")}`;
        await tx.run(
          `INSERT INTO change_meta (change_id, kind, src, dst, before_weight, after_weight)
           VALUES (2, 'link', ?, ?, 0.5, 0.85)`,
          [src, dst],
        );
      }
      for (let i = 0; i < 500; i++) {
        const id = `folder${i % 10}/concept-${String(i).padStart(4, "0")}`;
        await tx.run(
          `INSERT INTO events (at, actor, kind, concept_id, payload)
           VALUES (?, 'human:owner', 'concept.written', ?, '{}')`,
          [now, id],
        );
      }
    });

    const t0 = performance.now();
    const lastNight = await desk.graph.getLastNight();
    const t1 = performance.now();
    const health = await desk.graph.getHealth({ limit: 500 });
    const t2 = performance.now();
    const agentView = await desk.graph.getAgentView("human:owner", {
      actor: "agent:bot",
      limit: 5000,
    });
    const t3 = performance.now();
    const heat = await desk.graph.getHeat({ window: "30d", limit: 5000 });
    const t4 = performance.now();

    // Correctness assertions on 5000-node desk
    expect(lastNight.summary.salience_up).toBe(50);
    expect(lastNight.summary.salience_down).toBe(50);
    expect(lastNight.summary.links_changed).toBe(50);

    expect(health.summary.total_nodes).toBe(5000);
    expect(health.summary.orphan_count).toBe(400);
    expect(health.summary.island_count).toBe(50);
    expect(health.summary.island_node_count).toBe(100);
    expect(health.summary.duplicate_count).toBeGreaterThanOrEqual(3);

    expect(agentView.summary).toEqual({
      total_nodes: 5000,
      write_count: 500,
      read_count: 4000,
      none_count: 500,
    });

    expect(heat.total_nodes).toBe(5000);
    expect(heat.nodes[0]?.heat).toBe(1);

    // Performance budget: each mode well under 2000ms
    expect(t1 - t0).toBeLessThan(2000);
    expect(t2 - t1).toBeLessThan(2000);
    expect(t3 - t2).toBeLessThan(2000);
    expect(t4 - t3).toBeLessThan(2000);
  }, 30_000);
});
