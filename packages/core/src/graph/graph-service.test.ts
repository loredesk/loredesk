import { afterEach, describe, expect, it, vi } from "vitest";
import { createAclView } from "../acl/index.js";
import { createFakeClock } from "../clock.js";
import { GraphOutputSchema } from "../contracts/rest.js";
import { createDesk, type Desk } from "../desk.js";
import { openDatabase } from "../storage/open.js";
import { isSalienceReady, SALIENCE_READY_MIN_SLEEPS } from "./graph-service.js";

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
        await tx.run(
          "INSERT INTO links (src, dst, label, weight) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
          [`${srcFolder}/n-${i}`, `${dstFolder}/n-${targetIndex}`, "ref", 0.3 + (i % 7) * 0.1],
        );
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

  it("sets salience_ready iff >= 3 non-reverted committed sleeps effectively updated salience", async () => {
    const { desk, clock, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.actors.addActor("agent:night", { name: "Night Sleeper" });
    await desk.actors.grantRole("agent:night", "sleeper");

    await desk.changes.write("human:patryk", {
      id: "company/alpha",
      type: "Policy",
      title: "Alpha",
      body: "Alpha policy.",
    });
    await desk.changes.write("human:patryk", {
      id: "company/beta",
      type: "Policy",
      title: "Beta",
      body: "Beta policy.",
    });

    expect(SALIENCE_READY_MIN_SLEEPS).toBe(3);

    // 0 sleeps -> false
    expect(await isSalienceReady(storage)).toBe(false);
    expect((await desk.graph.getGraph()).salience_ready).toBe(false);

    // Helper to run a real sleep cycle via SleepService (writes a non-sleep note first so there is work)
    let cycle = 0;
    const runSleep = async (
      ops: Parameters<typeof desk.sleep.apply>[1]["ops"],
      commit: boolean,
      summary: string,
    ) => {
      cycle++;
      clock.advance(60_000);
      await desk.changes.write("human:patryk", {
        id: `notes/work-${cycle}`,
        type: "Note",
        body: `Work note ${cycle}.`,
      });
      const started = await desk.sleep.begin("agent:night", { lease_seconds: 600 });
      if (ops.length > 0) {
        const applied = await desk.sleep.apply("agent:night", {
          sleep_id: started.sleep_id,
          ops,
        });
        expect(applied.rejected).toEqual([]);
      }
      return desk.sleep.end("agent:night", {
        sleep_id: started.sleep_id,
        commit,
        summary,
      });
    };

    // Aborted sleep with staged salience op does not count
    await runSleep([{ op: "salience", id: "company/alpha", value: 0.9 }], false, "aborted sleep");
    expect(await isSalienceReady(storage)).toBe(false);

    // Committed sleep without any salience ops (e.g. describe_section -> change_meta kind='section') does not count
    await runSleep(
      [{ op: "describe_section", path: "company", description: "Company policies." }],
      true,
      "section description only sleep",
    );
    expect(await isSalienceReady(storage)).toBe(false);

    // Committed sleep with a no-op salience op (setting default 0.5 -> 0.5) does not count
    await runSleep(
      [{ op: "salience", id: "company/alpha", value: 0.5 }],
      true,
      "noop salience 0.5 -> 0.5",
    );
    expect(await isSalienceReady(storage)).toBe(false);

    // Running sleep with staged salience op does not count while still running
    cycle++;
    clock.advance(60_000);
    await desk.changes.write("human:patryk", {
      id: `notes/work-${cycle}`,
      type: "Note",
      body: `Work note ${cycle}.`,
    });
    const running = await desk.sleep.begin("agent:night", { lease_seconds: 600 });
    await desk.sleep.apply("agent:night", {
      sleep_id: running.sleep_id,
      ops: [{ op: "salience", id: "company/alpha", value: 0.7 }],
    });
    expect(await isSalienceReady(storage)).toBe(false);
    // Commit this 1st qualifying sleep (changes two concepts, still counts as 1 sleep run)
    await desk.sleep.apply("agent:night", {
      sleep_id: running.sleep_id,
      ops: [{ op: "salience", id: "company/beta", value: 0.6 }],
    });
    const sleep1 = await desk.sleep.end("agent:night", {
      sleep_id: running.sleep_id,
      commit: true,
      summary: "qualifying sleep 1",
    });
    expect(sleep1.change_id).toBeDefined();
    expect(await isSalienceReady(storage)).toBe(false);
    expect((await desk.graph.getGraph()).salience_ready).toBe(false);

    // No-op salience op on non-default value (0.7 -> 0.7) does not count
    await runSleep(
      [{ op: "salience", id: "company/alpha", value: 0.7 }],
      true,
      "noop salience 0.7 -> 0.7",
    );
    expect(await isSalienceReady(storage)).toBe(false);

    // 2nd qualifying committed sleep -> still false
    const sleep2 = await runSleep(
      [{ op: "salience", id: "company/alpha", value: 0.8 }],
      true,
      "qualifying sleep 2",
    );
    expect(sleep2.change_id).toBeDefined();
    expect(await isSalienceReady(storage)).toBe(false);
    expect((await desk.graph.getGraph({ center: "company/alpha" })).salience_ready).toBe(false);

    // 3rd qualifying committed sleep -> true
    const sleep3 = await runSleep(
      [{ op: "salience", id: "company/alpha", value: 0.92 }],
      true,
      "qualifying sleep 3",
    );
    expect(sleep3.change_id).toBeDefined();
    expect(await isSalienceReady(storage)).toBe(true);

    const localGraph = await desk.graph.getGraph({ center: "company/alpha" });
    expect(localGraph.salience_ready).toBe(true);
    expect(localGraph.nodes.find((n) => n.id === "company/alpha")?.salience).toBe(0.92);

    // Desk-wide signal: same value on other concepts and on as_of queries (even c-0 / c-1)
    expect((await desk.graph.getGraph({ center: "company/beta" })).salience_ready).toBe(true);
    expect((await desk.graph.getGraph({ as_of: "c-1" })).salience_ready).toBe(true);
    expect((await desk.graph.getGraph({ as_of: "2026-01-01" })).salience_ready).toBe(true);

    // Reverting one qualifying sleep commit drops readiness back to false
    const revertRes = await desk.changes.revert("human:patryk", sleep3.change_id as string);
    expect(revertRes.change).toBeDefined();
    expect(await isSalienceReady(storage)).toBe(false);
    expect((await desk.graph.getGraph({ center: "company/alpha" })).salience_ready).toBe(false);
    // Salience itself was also restored to pre-sleep3 value
    expect(
      (await desk.graph.getGraph({ center: "company/alpha" })).nodes.find(
        (n) => n.id === "company/alpha",
      )?.salience,
    ).toBe(0.8);

    // Reverting the revert does NOT re-count the reverted sleep (simple & deterministic)
    await desk.changes.revert("human:patryk", revertRes.change as string);
    expect(await isSalienceReady(storage)).toBe(false);

    // A new 4th qualifying committed sleep restores readiness to true
    await runSleep(
      [{ op: "salience", id: "company/beta", value: 0.75 }],
      true,
      "qualifying sleep 4",
    );
    expect(await isSalienceReady(storage)).toBe(true);
    expect((await desk.graph.getGraph()).salience_ready).toBe(true);
  });

  it("treats NULL before_salience/after_salience in change_meta as default 0.5", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");
    const now = "2026-12-16T09:00:00.000Z";
    await desk.actors.addActor("agent:night", { name: "Night" });

    // Seed 3 committed sleeps with explicit change_meta NULL handling:
    // sleep 1: before=NULL (0.5), after=0.5 -> does NOT count
    // sleep 2: before=NULL (0.5), after=0.8 -> counts (#1)
    // sleep 3: before=0.8, after=NULL (0.5) -> counts (#2)
    // sleep 4: committed with NULL change_id -> does NOT count
    // sleep 5: before=0.2, after=0.9 -> counts (#3)
    const insertSleepWithMeta = async (
      beforeSalience: number | null,
      afterSalience: number | null,
      withChangeId = true,
    ) => {
      let changeId: number | null = null;
      if (withChangeId) {
        const ch = await storage.run(
          "INSERT INTO changes (at, actor, kind, message) VALUES (?, 'agent:night', 'sleep', 'meta test')",
          [now],
        );
        changeId = Number(ch.lastInsertRowid);
        await storage.run(
          `INSERT INTO change_meta (change_id, kind, src, dst, before_salience, after_salience)
           VALUES (?, 'salience', 'company/x', '', ?, ?)`,
          [changeId, beforeSalience, afterSalience],
        );
      }
      await storage.run(
        `INSERT INTO sleeps (actor, state, since_change, head_change, lease_until, packet, ops, change_id, started_at, ended_at)
         VALUES ('agent:night', 'committed', 0, 0, ?, '{}', '[]', ?, ?, ?)`,
        [now, changeId, now, now],
      );
    };

    await insertSleepWithMeta(null, 0.5);
    await insertSleepWithMeta(null, 0.8);
    await insertSleepWithMeta(0.8, null);
    await insertSleepWithMeta(null, 0.9, false);
    expect(await isSalienceReady(storage)).toBe(false);

    await insertSleepWithMeta(0.2, 0.9);
    expect(await isSalienceReady(storage)).toBe(true);
  });

  it("populates kind, project_id, and project_title on task nodes and omits them on regular concepts", async () => {
    const { desk } = await setup("2026-12-16T09:00:00.000Z");

    await desk.changes.write("human:patryk", {
      id: "company/overview",
      type: "Concept",
      title: "Overview",
      body: "Company overview.",
    });
    await desk.projects.projectCreate("human:patryk", {
      slug: "om-data-plane",
      title: "OM Data Plane",
      goal: "Build data plane",
      owner: "human:patryk",
      kinds: ["task"],
    });
    const taskWithProject = await desk.tasks.taskCreate("human:patryk", {
      title: "Provision Kafka",
      body: "Set up brokers.",
      project: "projects/om-data-plane",
      priority: 1,
    });
    const taskWithoutProject = await desk.tasks.taskCreate("human:patryk", {
      title: "Standalone chore",
      body: "No project attached.",
      priority: 2,
    });

    const graph = await desk.graph.getGraph();
    expect(() => GraphOutputSchema.parse(graph)).not.toThrow();

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));

    // Regular concept omits kind, project_id, project_title
    const regular = byId.get("company/overview");
    expect(regular).toBeDefined();
    expect("kind" in (regular ?? {})).toBe(false);
    expect("project_id" in (regular ?? {})).toBe(false);
    expect("project_title" in (regular ?? {})).toBe(false);

    // Project concept itself is a regular concept, not a task
    const projNode = byId.get("projects/om-data-plane");
    expect(projNode).toBeDefined();
    expect("kind" in (projNode ?? {})).toBe(false);
    expect("project_id" in (projNode ?? {})).toBe(false);

    // Task with project returns kind: "task", project_id, project_title
    expect(byId.get(taskWithProject.id)).toMatchObject({
      kind: "task",
      project_id: "projects/om-data-plane",
      project_title: "OM Data Plane",
    });

    // Task without project returns kind: "task", project_id: null, and omits project_title
    const orphanTask = byId.get(taskWithoutProject.id);
    expect(orphanTask).toMatchObject({
      kind: "task",
      project_id: null,
    });
    expect("project_title" in (orphanTask ?? {})).toBe(false);
  });

  it("loads all concepts and task metadata in a single SQL query (no N+1 per task)", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.projects.projectCreate("human:patryk", {
      slug: "alpha",
      title: "Alpha Project",
      goal: "Alpha",
      owner: "human:patryk",
      kinds: ["task"],
    });
    for (let i = 0; i < 15; i++) {
      await desk.tasks.taskCreate("human:patryk", {
        title: `Task ${i}`,
        body: `Body ${i}`,
        ...(i % 3 !== 0 ? { project: "projects/alpha" } : {}),
        priority: 2,
      });
    }

    const spy = vi.spyOn(storage, "all");
    const graph = await desk.graph.getGraph();
    expect(graph.nodes.filter((n) => n.kind === "task")).toHaveLength(15);

    const conceptQueries = spy.mock.calls.filter(([sql]) => sql.includes("FROM concepts c"));
    const taskQueries = spy.mock.calls.filter(
      ([sql]) => sql.includes("FROM tasks") || sql.includes("JOIN tasks"),
    );
    expect(conceptQueries).toHaveLength(1);
    expect(taskQueries).toHaveLength(1);
    spy.mockRestore();
  });

  it("enforces ACL visibility for project_id and project_title on task nodes (including as_of)", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.projects.projectCreate("human:patryk", {
      slug: "public-proj",
      title: "Public Project",
      goal: "Public",
      owner: "human:patryk",
      kinds: ["task"],
    });
    await desk.projects.projectCreate("human:patryk", {
      slug: "secret-proj",
      title: "Top Secret Project Title",
      goal: "Secret",
      owner: "human:patryk",
      kinds: ["task"],
    });

    const publicTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Public task",
      body: "Visible.",
      project: "projects/public-proj",
    });
    // Create a task initially without a project (c-N), then link it in `tasks` to secret-proj
    // to verify as_of omits project_title when the actor can read the historical task but NOT its project.
    const movedTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Moved task",
      body: "Initially unprojected.",
    });
    const changesBeforeMove = await desk.changes.listChanges({ limit: 1 });
    const asOfBeforeMove = changesBeforeMove[0]?.id as string;

    await storage.run("UPDATE tasks SET project_id = ? WHERE concept_id = ?", [
      "projects/secret-proj",
      movedTask.id,
    ]);

    const acl = createAclView("agent:limited", [
      { actor: "agent:limited", prefix: "projects/secret-proj", access: "none" },
    ]);

    // Live graph: D3 hides tasks in projects/secret-proj; public task keeps project_title
    const liveGraph = await desk.graph.getGraph({}, { acl });
    const liveById = new Map(liveGraph.nodes.map((n) => [n.id, n]));
    expect(liveById.get(publicTask.id)).toMatchObject({
      kind: "task",
      project_id: "projects/public-proj",
      project_title: "Public Project",
    });
    expect(liveById.has("projects/secret-proj")).toBe(false);
    expect(liveById.has(movedTask.id)).toBe(false);

    // Historical as_of: actor can read movedTask (snapshot had no project), but cannot read projects/secret-proj
    // -> kind is preserved while project_id is nulled and project_title is strictly omitted.
    const historicalGraph = await desk.graph.getGraph({ as_of: asOfBeforeMove }, { acl });
    const histById = new Map(historicalGraph.nodes.map((n) => [n.id, n]));
    const histMoved = histById.get(movedTask.id);
    expect(histMoved).toMatchObject({
      kind: "task",
      project_id: null,
    });
    expect(histMoved?.project_title).toBeUndefined();
    expect("project_title" in (histMoved ?? {})).toBe(false);
  });

  it("nulls project_id and omits project_title when excludeDrafts is true and the project concept is a draft", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.projects.projectCreate("human:patryk", {
      slug: "stealth",
      title: "Stealth Draft Project",
      goal: "Unpublished",
      owner: "human:patryk",
      kinds: ["task"],
    });
    // Mark project concept as draft while its task remains published
    await storage.run("UPDATE concepts SET status = 'draft' WHERE id = ?", ["projects/stealth"]);

    const task = await desk.tasks.taskCreate("human:patryk", {
      title: "Published task under draft project",
      body: "Work item.",
      project: "projects/stealth",
    });

    // Authenticated (excludeDrafts: false) sees project_id and project_title
    const authed = await desk.graph.getGraph();
    expect(authed.nodes.find((n) => n.id === task.id)).toMatchObject({
      kind: "task",
      project_id: "projects/stealth",
      project_title: "Stealth Draft Project",
    });

    // excludeDrafts: true nulls project_id and omits project_title while keeping task metadata
    const noDrafts = await desk.graph.getGraph({}, { excludeDrafts: true });
    const taskNoDrafts = noDrafts.nodes.find((n) => n.id === task.id);
    expect(taskNoDrafts).toMatchObject({
      kind: "task",
      project_id: null,
    });
    expect(taskNoDrafts?.project_title).toBeUndefined();
    expect("project_title" in (taskNoDrafts ?? {})).toBe(false);
  });

  it("redacts project_id and project_title in getGraph with as_of when ACL denies project access", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.projects.projectCreate("human:patryk", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Open",
      owner: "human:patryk",
      kinds: ["task"],
    });
    await desk.projects.projectCreate("human:patryk", {
      slug: "restricted-proj",
      title: "Restricted Project",
      goal: "Restricted",
      owner: "human:patryk",
      kinds: ["task"],
    });

    const openTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Open task",
      body: "Visible in open-proj.",
      project: "projects/open-proj",
    });
    const reassignedTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Reassigned task",
      body: "Originally in open-proj, later moved to restricted-proj.",
      project: "projects/open-proj",
    });
    const changesBeforeMove = await desk.changes.listChanges({ limit: 1 });
    const asOfBeforeMove = changesBeforeMove[0]?.id as string;

    await storage.run("UPDATE tasks SET project_id = ? WHERE concept_id = ?", [
      "projects/restricted-proj",
      reassignedTask.id,
    ]);

    const acl = createAclView("agent:reader", [
      { actor: "agent:reader", prefix: "projects/restricted-proj", access: "none" },
    ]);

    const graph = await desk.graph.getGraph({ as_of: asOfBeforeMove }, { acl });
    expect(() => GraphOutputSchema.parse(graph)).not.toThrow();

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.get(openTask.id)).toMatchObject({
      kind: "task",
      project_id: "projects/open-proj",
      project_title: "Open Project",
    });

    const redacted = byId.get(reassignedTask.id);
    expect(redacted).toMatchObject({
      kind: "task",
      project_id: null,
    });
    expect(redacted?.project_title).toBeUndefined();
    expect("project_title" in (redacted ?? {})).toBe(false);
  });

  it("redacts project_id and project_title for draft projects across as_of and draft-fallback paths", async () => {
    const { desk, storage } = await setup("2026-12-16T09:00:00.000Z");

    await desk.projects.projectCreate("human:patryk", {
      slug: "draft-proj",
      title: "Draft Project Title",
      goal: "Internal draft",
      owner: "human:patryk",
      kinds: ["task"],
    });
    await storage.run("UPDATE concepts SET status = 'draft' WHERE id = ?", ["projects/draft-proj"]);

    const task = await desk.tasks.taskCreate("human:patryk", {
      title: "Task in draft project",
      body: "Published task.",
      project: "projects/draft-proj",
    });
    const latestChanges = await desk.changes.listChanges({ limit: 1 });
    const asOfLatest = latestChanges[0]?.id as string;

    // Historical as_of with excludeDrafts: false still exposes project_id & project_title
    const asOfAuthed = await desk.graph.getGraph({ as_of: asOfLatest });
    expect(asOfAuthed.nodes.find((n) => n.id === task.id)).toMatchObject({
      kind: "task",
      project_id: "projects/draft-proj",
      project_title: "Draft Project Title",
    });

    // Historical as_of with excludeDrafts: true nulls project_id and omits project_title
    const asOfNoDrafts = await desk.graph.getGraph({ as_of: asOfLatest }, { excludeDrafts: true });
    expect(() => GraphOutputSchema.parse(asOfNoDrafts)).not.toThrow();
    const asOfTask = asOfNoDrafts.nodes.find((n) => n.id === task.id);
    expect(asOfTask).toMatchObject({
      kind: "task",
      project_id: null,
    });
    expect(asOfTask?.project_title).toBeUndefined();
    expect("project_title" in (asOfTask ?? {})).toBe(false);

    // Draft-fallback path in #loadCurrent: live task concept becomes a draft while an earlier
    // published revision remains publicly visible -> still nulls project_id and omits project_title.
    await storage.run("UPDATE concepts SET status = 'draft' WHERE id = ?", [task.id]);
    const fallbackGraph = await desk.graph.getGraph({}, { excludeDrafts: true });
    expect(() => GraphOutputSchema.parse(fallbackGraph)).not.toThrow();
    const fallbackTask = fallbackGraph.nodes.find((n) => n.id === task.id);
    expect(fallbackTask).toMatchObject({
      kind: "task",
      project_id: null,
    });
    expect(fallbackTask?.project_title).toBeUndefined();
    expect("project_title" in (fallbackTask ?? {})).toBe(false);
  });
});
