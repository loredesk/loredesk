import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import { openDatabase } from "../storage/open.js";

describe("GraphService and read-only list queries", () => {
  const desks: Desk[] = [];

  async function setup(start = "2026-12-16T09:00:00.000Z") {
    const clock = createFakeClock(start);
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    desks.push(desk);
    return { desk, clock, storage };
  }

  afterEach(async () => {
    while (desks.length > 0) {
      await desks.pop()?.close();
    }
  });

  it("returns whole-desk graph with folders, types, weights, kinds, and orphan flags", async () => {
    const { desk, storage } = await setup();

    await desk.changes.write("human:patryk", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "See [ACME](../customers/acme.md) and [missing](../company/ghost.md).",
    });
    await desk.changes.write("human:patryk", {
      id: "customers/acme",
      type: "Customer",
      title: "ACME",
      body: "Big customer.",
    });
    await desk.changes.write("human:patryk", {
      id: "notes/orphan",
      type: "Note",
      title: "Orphan Note",
      body: "No links in or out. Broken [link](./nope.md).",
    });
    await desk.changes.write("human:patryk", {
      id: "readme-root",
      type: "Note",
      title: "Root Note",
      body: "Top-level concept.",
    });
    await desk.changes.write("human:patryk", {
      id: "company/old",
      type: "Policy",
      title: "Old Policy",
      body: "Archived.",
      status: "archived",
    });

    // Update link weight & kind directly to simulate sleep weights.
    await storage.run(
      "UPDATE links SET weight = 0.9, kind = 'references' WHERE src = ? AND dst = ?",
      ["company/pricing", "customers/acme"],
    );

    const graph = await desk.graph.getGraph();
    expect(graph.truncated).toBe(false);
    expect(graph.total_nodes).toBe(4);
    expect(graph.folders).toEqual(["", "company", "customers", "notes"]);
    expect(graph.types).toEqual(["Customer", "Note", "Policy"]);

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.has("company/old")).toBe(false);
    expect(byId.get("company/pricing")).toMatchObject({
      type: "Policy",
      folder: "company",
      salience: 0.5,
      reads: 0,
      degree: 1,
      orphan: false,
    });
    expect(byId.get("customers/acme")).toMatchObject({
      folder: "customers",
      degree: 1,
      orphan: false,
    });
    expect(byId.get("notes/orphan")).toMatchObject({
      folder: "notes",
      degree: 0,
      orphan: true,
    });
    expect(byId.get("readme-root")).toMatchObject({
      folder: "",
      degree: 0,
      orphan: true,
    });

    // Broken links are excluded from graph edges; valid link keeps weight and kind.
    expect(graph.edges).toEqual([
      {
        source: "company/pricing",
        target: "customers/acme",
        weight: 0.9,
        kind: "references",
        label: "ACME",
      },
    ]);

    // Folders and types filters
    const filtered = await desk.graph.getGraph({ folders: ["company"], types: ["Policy"] });
    expect(filtered.nodes.map((n) => n.id)).toEqual(["company/pricing"]);
    expect(filtered.edges).toEqual([]);
    // Orphan flag still reflects full desk links, not the filtered subgraph.
    expect(filtered.nodes[0]?.orphan).toBe(false);

    // include_archived
    const withArchived = await desk.graph.getGraph({ include_archived: true });
    expect(withArchived.nodes.some((n) => n.id === "company/old")).toBe(true);
  });

  it("returns local 1-hop and 2-hop neighborhood around a center concept", async () => {
    const { desk } = await setup();

    // Chain: a -> b -> c -> d, plus inbound x -> a
    await desk.changes.write("human:patryk", {
      id: "k/x",
      type: "Note",
      body: "Points to [a](./a.md).",
    });
    await desk.changes.write("human:patryk", {
      id: "k/a",
      type: "Note",
      body: "Points to [b](./b.md).",
    });
    await desk.changes.write("human:patryk", {
      id: "k/b",
      type: "Note",
      body: "Points to [c](./c.md).",
    });
    await desk.changes.write("human:patryk", {
      id: "k/c",
      type: "Note",
      body: "Points to [d](./d.md).",
    });
    await desk.changes.write("human:patryk", {
      id: "k/d",
      type: "Note",
      body: "Leaf.",
    });

    const hop1 = await desk.graph.getGraph({ center: "k/a", depth: 1 });
    expect(hop1.nodes.map((n) => n.id).sort()).toEqual(["k/a", "k/b", "k/x"]);
    expect(hop1.edges).toHaveLength(2);

    const hop2 = await desk.graph.getGraph({ center: "k/a", depth: 2 });
    expect(hop2.nodes.map((n) => n.id).sort()).toEqual(["k/a", "k/b", "k/c", "k/x"]);
    expect(hop2.edges).toHaveLength(3);

    await expect(desk.graph.getGraph({ center: "k/missing" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("replays graph growth over history with as_of", async () => {
    const { desk, clock } = await setup("2026-12-01T10:00:00.000Z");

    // c-1: first concept
    await desk.changes.write("human:patryk", {
      id: "company/alpha",
      type: "Concept",
      title: "Alpha",
      body: "First note.",
    });
    clock.advance(60_000);

    // c-2: second concept linking to alpha
    await desk.changes.write("human:patryk", {
      id: "company/beta",
      type: "Concept",
      title: "Beta",
      body: "Links to [Alpha](./alpha.md).",
    });
    clock.advance(60_000);

    // c-3: third concept + edit alpha to link to gamma
    await desk.changes.write("human:patryk", {
      id: "customers/gamma",
      type: "Customer",
      title: "Gamma",
      body: "Customer record.",
    });
    clock.advance(60_000);

    // c-4: update alpha to link to gamma
    await desk.changes.write("human:patryk", {
      id: "company/alpha",
      type: "Concept",
      title: "Alpha v2",
      body: "Now links to [Gamma](../customers/gamma.md).",
      expected_version: 1,
    });
    clock.advance(60_000);

    // c-5: delete beta
    await desk.changes.delete("human:patryk", { id: "company/beta" });

    const at0 = await desk.graph.getGraph({ as_of: "2026-11-30" });
    expect(at0.nodes).toEqual([]);
    expect(at0.as_of).toBe("c-0");

    const at1 = await desk.graph.getGraph({ as_of: "c-1" });
    expect(at1.as_of).toBe("c-1");
    expect(at1.nodes.map((n) => n.id)).toEqual(["company/alpha"]);
    expect(at1.nodes[0]?.orphan).toBe(true);
    expect(at1.edges).toEqual([]);

    const at2 = await desk.graph.getGraph({ as_of: "c-2" });
    expect(at2.nodes.map((n) => n.id).sort()).toEqual(["company/alpha", "company/beta"]);
    expect(at2.edges).toEqual([
      { source: "company/beta", target: "company/alpha", weight: 0.5, label: "Alpha" },
    ]);

    const at4 = await desk.graph.getGraph({ as_of: "c-4" });
    expect(at4.nodes.map((n) => n.id).sort()).toEqual([
      "company/alpha",
      "company/beta",
      "customers/gamma",
    ]);
    expect(at4.edges).toHaveLength(2);

    const at5 = await desk.graph.getGraph({ as_of: "c-5" });
    expect(at5.nodes.map((n) => n.id).sort()).toEqual(["company/alpha", "customers/gamma"]);
    expect(at5.edges).toEqual([
      { source: "company/alpha", target: "customers/gamma", weight: 0.5, label: "Gamma" },
    ]);
  });

  it("caps at 2,000 nodes by default with truncated flag and supports 5,000 nodes with explicit limit", async () => {
    const { desk, storage } = await setup();

    // Fast bulk seed of 5,000 concepts + ~5,000 links inside one transaction
    const folders = ["company", "customers", "products", "processes", "decisions"];
    const types = ["Concept", "Policy", "Customer", "Reference", "Decision"];
    const now = "2026-12-16T09:00:00.000Z";
    await storage.transaction(async (tx) => {
      await tx.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
        "human:seed",
        "human",
        "seed",
        now,
      ]);
      for (let i = 0; i < 5000; i++) {
        const folder = folders[i % folders.length] ?? "company";
        const type = types[i % types.length] ?? "Concept";
        const id = `${folder}/n-${i}`;
        await tx.run(
          `INSERT INTO concepts (id, type, title, tags, extra, body, status, author, version, created_at, updated_at)
           VALUES (?, ?, ?, '[]', '{}', '', 'published', 'human:seed', 1, ?, ?)`,
          [id, type, `Node ${i}`, now, now],
        );
      }
      for (let i = 1; i < 4500; i++) {
        const srcFolder = folders[i % folders.length] ?? "company";
        const targetIndex = Math.floor(i / 2);
        const dstFolder = folders[targetIndex % folders.length] ?? "company";
        await tx.run("INSERT OR IGNORE INTO links (src, dst, label, weight) VALUES (?, ?, ?, ?)", [
          `${srcFolder}/n-${i}`,
          `${dstFolder}/n-${targetIndex}`,
          "ref",
          0.3 + (i % 7) * 0.1,
        ]);
      }
    });

    const capped = await desk.graph.getGraph();
    expect(capped.truncated).toBe(true);
    expect(capped.total_nodes).toBe(5000);
    expect(capped.nodes).toHaveLength(2000);
    const kept = new Set(capped.nodes.map((n) => n.id));
    for (const edge of capped.edges) {
      expect(kept.has(edge.source)).toBe(true);
      expect(kept.has(edge.target)).toBe(true);
    }

    const full = await desk.graph.getGraph({ limit: 5000 });
    expect(full.truncated).toBe(false);
    expect(full.total_nodes).toBe(5000);
    expect(full.nodes).toHaveLength(5000);
    expect(full.nodes.filter((n) => n.orphan).length).toBeGreaterThan(0);
    expect(full.edges.length).toBeGreaterThan(4000);
  });

  it("lists concepts, projects, tasks (with lease expiry), and events", async () => {
    const { desk, clock } = await setup("2026-12-16T09:00:00.000Z");

    await desk.changes.write("agent:sales", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Body",
      status: "draft",
    });
    await desk.projects.projectCreate("agent:sales", {
      slug: "acme",
      title: "ACME Deal",
      goal: "Close ACME",
      owner: "human:patryk",
      kinds: ["epic", "task"],
    });
    const t1 = await desk.tasks.taskCreate("agent:sales", {
      title: "Prepare quote",
      body: "Draft quote",
      project: "projects/acme",
      assignee: "agent:sales",
      priority: 1,
    });
    await desk.tasks.taskClaim("agent:sales", { id: t1.id, lease_seconds: 60 });
    await desk.tasks.taskUpdate("agent:sales", { id: t1.id, comment: "Working on it" });

    const concepts = await desk.changes.listConcepts({ under: "company" });
    expect(concepts.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(concepts[0]?.status).toBe("draft");

    const projects = await desk.projects.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      id: "projects/acme",
      title: "ACME Deal",
      task_counts: { open: 0, claimed: 1, blocked: 0, done: 0, cancelled: 0, total: 1 },
    });

    const tasksClaimed = await desk.tasks.listTasks({ project: "projects/acme" });
    expect(tasksClaimed).toHaveLength(1);
    expect(tasksClaimed[0]?.state).toBe("claimed");
    expect(tasksClaimed[0]?.lease_owner).toBe("agent:sales");

    // Advance past lease expiry: listTasks and listProjects must evaluate expired lease as open
    clock.advance(120_000);
    const tasksExpired = await desk.tasks.listTasks({ project: "projects/acme" });
    expect(tasksExpired[0]?.state).toBe("open");
    expect(tasksExpired[0]?.lease_owner).toBeUndefined();

    const projectsAfterExpiry = await desk.projects.listProjects();
    expect(projectsAfterExpiry[0]?.task_counts).toMatchObject({ open: 1, claimed: 0, total: 1 });

    const events = await desk.changes.listEvents({ concept_id: t1.id, kind: "task.commented" });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ comment: "Working on it" });
  });

  it("returns real salience and reads from concept_stats (and defaults when missing)", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.changes.write("human:patryk", {
      id: "company/hot",
      type: "Policy",
      title: "Hot Policy",
      body: "Frequently read.",
    });
    await desk.changes.write("human:patryk", {
      id: "company/cold",
      type: "Policy",
      title: "Cold Policy",
      body: "Rarely read.",
    });
    await desk.changes.write("human:patryk", {
      id: "company/no-stats",
      type: "Policy",
      title: "No Stats",
      body: "Missing concept_stats row.",
    });

    // Simulate sleep salience update + real read calls.
    await storage.run("UPDATE concept_stats SET salience = 0.92 WHERE concept_id = ?", [
      "company/hot",
    ]);
    await storage.run("UPDATE concept_stats SET salience = 0.15 WHERE concept_id = ?", [
      "company/cold",
    ]);
    await storage.run("DELETE FROM concept_stats WHERE concept_id = ?", ["company/no-stats"]);

    await desk.changes.read({ ids: ["company/hot"] });
    await desk.changes.read({ ids: ["company/hot"] });
    await desk.changes.read({ ids: ["company/hot"] });
    await desk.flushReadStats();

    const graph = await desk.graph.getGraph();
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.get("company/hot")).toMatchObject({ salience: 0.92, reads: 3 });
    expect(byId.get("company/cold")).toMatchObject({ salience: 0.15, reads: 0 });
    expect(byId.get("company/no-stats")).toMatchObject({ salience: 0.5, reads: 0 });

    // Highest salience sorts first when truncating.
    const top1 = await desk.graph.getGraph({ limit: 1 });
    expect(top1.nodes[0]?.id).toBe("company/hot");

    // as_of reflects current stats for surviving concepts and defaults for concepts deleted later.
    await desk.changes.delete("human:patryk", { id: "company/cold" });
    const atC3 = await desk.graph.getGraph({ as_of: "c-3" });
    const asOfById = new Map(atC3.nodes.map((n) => [n.id, n]));
    expect(asOfById.get("company/hot")).toMatchObject({ salience: 0.92, reads: 3 });
    expect(asOfById.get("company/cold")).toMatchObject({ salience: 0.5, reads: 0 });
  });
});
