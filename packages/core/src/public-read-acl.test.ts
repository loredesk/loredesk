import { afterEach, describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "./acl/index.js";
import { createFakeClock } from "./clock.js";
import { createDesk } from "./desk.js";
import { isLoredeskError } from "./errors.js";
import { openDatabase } from "./storage/open.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("PublicReadService anonymous ACL", () => {
  it("keeps byte-for-byte identical output on the fast path when agent:anonymous has no 'none' rules", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:scoped", { name: "Scoped" });

    await desk.changes.write("human:owner", {
      id: "docs/guide",
      type: "Guide",
      title: "Public Guide",
      body: "See [Secret](../private/plan.md) for details.",
      status: "published",
      log: "add guide",
    });
    clock.advance(1000);
    await desk.changes.write("human:owner", {
      id: "private/plan",
      type: "Note",
      title: "Private Plan",
      body: "Confidential plan linking back to [Guide](../docs/guide.md).",
      status: "published",
      log: "add private plan",
    });

    const snapshotAll = async () => ({
      orient: await desk.publicRead.orient(),
      search: await desk.publicRead.search({ query: "plan" }),
      read: await desk.publicRead.read({
        ids: ["docs/guide", "private/plan"],
        with_backlinks: true,
      }),
      concepts: await desk.publicRead.listConcepts(),
      projects: await desk.publicRead.listProjects(),
      tasks: await desk.publicRead.listTasks(),
      changes: await desk.publicRead.listChangesPage(),
      events: await desk.publicRead.listEvents(),
      graph: await desk.publicRead.getGraph(),
      history: await desk.publicRead.history("private/plan"),
      pages: await desk.publicRead.listPublicPages(),
      page: await desk.publicRead.readPublicPage("private/plan"),
    });

    const baseline = await snapshotAll();

    // Restricting another actor does NOT affect anonymous visitors
    await desk.acl.set("agent:scoped", "private/", "none");
    expect(await snapshotAll()).toEqual(baseline);

    // Setting only a 'read' rule on agent:anonymous (no 'none' rule) stays on the fast path
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "docs/", "read");
    expect(await snapshotAll()).toEqual(baseline);
  });

  it("enforces prefix ACL + D3 task-project inheritance + pending-draft fallback + content redaction", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });

    // Configure allowlist for anonymous visitors: docs/, tasks/, projects/public
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "docs/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "tasks/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/public", "read");

    await desk.projects.projectCreate("human:owner", {
      slug: "public",
      title: "Public Project",
      goal: "Public roadmap work.",
      kinds: ["epic", "task"],
    });
    clock.advance(1000);
    await desk.projects.projectCreate("human:owner", {
      slug: "secret",
      title: "Secret Project",
      goal: "Hidden internal work.",
    });
    clock.advance(1000);

    // Hidden published concept under private/
    await desk.changes.write("human:owner", {
      id: "private/secrets",
      type: "Policy",
      title: "Secret Policy",
      body: "Top secret unicornpriv42 linking to [Guide](../docs/guide.md).",
      status: "published",
      log: "write secret policy",
    });
    clock.advance(1000);

    // D3-hidden published task in projects/secret
    const hiddenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Secret Task",
      body: "Hidden task linking to [Guide](../docs/guide.md).",
      project: "projects/secret",
    });
    clock.advance(1000);

    // Visible published task depending on hiddenTask (D3) and having hidden/visible refs
    const hiddenParentTask = await desk.tasks.taskCreate("human:owner", {
      title: "Explicitly Hidden Parent Task",
      body: "Hidden by explicit task-id rule.",
      project: "projects/public",
      kind: "epic",
    });
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, hiddenParentTask.id, "none");
    clock.advance(1000);

    const visibleTask = await desk.tasks.taskCreate("human:owner", {
      title: "Public Task",
      body: "Visible task mentioning private/secrets and [Secret](../private/secrets.md).",
      project: "projects/public",
      depends_on: [hiddenTask.id],
      parent: hiddenParentTask.id,
      refs: [
        { type: "doc", url: "../private/secrets.md", name: "Secret Doc" },
        { type: "doc", url: "../private/ghost.md", name: "Nonexistent Secret" },
        { type: "task", url: `/${hiddenTask.id}`, name: "D3 Task Ref" },
        { type: "task", url: "/tasks/t-aaaaaa", name: "Ghost Task Ref" },
        { type: "url", url: "https://example.com/public", name: "External" },
      ],
    });
    clock.advance(1000);

    // Pending-draft fallback case A: published in projects/public, pending draft moved to projects/secret -> STILL VISIBLE (v1)
    const fbStayVisible = await desk.tasks.taskCreate("human:owner", {
      title: "Fallback Public Task",
      body: "Published in public project zxqvisfb111 linking to [Guide](../docs/guide.md).",
      project: "projects/public",
    });
    clock.advance(1000);
    await desk.changes.transact("human:owner", "task", "draft move to secret", async (scope) => {
      await scope.put(fbStayVisible.id, {
        type: "Task",
        title: "Draft Moved To Secret",
        tags: [],
        extra: {},
        body: "Pending draft moving to secret project.",
        status: "draft",
        task: {
          kind: "task",
          state: "open",
          created_by: "human:owner",
          project: "projects/secret",
          priority: 2,
          depends_on: [],
          refs: [],
        },
      });
    });
    clock.advance(1000);

    // Pending-draft fallback case B: published in projects/secret, pending draft moved to projects/public -> HIDDEN
    const fbStayHidden = await desk.tasks.taskCreate("human:owner", {
      title: "Fallback Secret Task",
      body: "Published in secret project qwphidfb999.",
      project: "projects/secret",
    });
    clock.advance(1000);
    await desk.changes.transact("human:owner", "task", "draft move to public", async (scope) => {
      await scope.put(fbStayHidden.id, {
        type: "Task",
        title: "Draft Moved To Public",
        tags: [],
        extra: {},
        body: "Pending draft moving to public project.",
        status: "draft",
        task: {
          kind: "task",
          state: "open",
          created_by: "human:owner",
          project: "projects/public",
          priority: 2,
          depends_on: [],
          refs: [],
        },
      });
    });
    clock.advance(1000);

    // Visible published concept with rich content redaction cases (links, wikilinks, autolinks, images, refs, code, plain id)
    await desk.changes.write("human:owner", {
      id: "docs/guide",
      type: "Guide",
      title: "Guide referencing private/secrets",
      description: "See private/secrets for internal details",
      tags: ["public", "private/secrets"],
      extra: { secret_ref: "private/secrets", keep: "https://example.com/ok" },
      body: [
        `Visible [Public Task](../${visibleTask.id}) and [D3 Task](../${hiddenTask.id}) and [Ghost Task](../tasks/t-aaaaaa).`,
        'Hidden [Secret Link](../private/secrets.md "title") and [Ghost Secret](../private/nonexistent.md).',
        "Image ![Secret Alt](../private/secrets.md) and ref [Ref Label][sec].",
        "Wiki [[private/secrets|Wiki Label]] and [[private/secrets]] and [[docs/other|Other]].",
        "Autolink <../private/secrets.md> and plain private/secrets and `inline private/secrets [lbl](../private/secrets.md)`.",
        "",
        "```md",
        "[Code Link](../private/secrets.md)",
        "Plain private/secrets inside code",
        "https://example.com/keep",
        "```",
        "",
        "[sec]: ../private/secrets.md",
      ].join("\n"),
      status: "published",
      log: "write guide",
    });
    clock.advance(1000);

    // Mixed batch change touching both visible and ACL-hidden published concepts
    await desk.changes.writeBatch(
      "human:owner",
      [
        {
          id: "docs/other",
          type: "Guide",
          title: "Other Guide",
          body: "Links to [Guide](./guide.md).",
          status: "published",
        },
        {
          id: "private/batch-secret",
          type: "Note",
          title: "Batch Secret",
          body: "Hidden batch item.",
          status: "published",
        },
      ],
      { log: "RAW MIXED SECRET BATCH MESSAGE DO NOT LEAK" },
    );

    // 1. Read + content redaction + F2 links + backlinks
    const readRes = await desk.publicRead.read({
      ids: [
        "docs/guide",
        "private/secrets",
        hiddenTask.id,
        visibleTask.id,
        fbStayVisible.id,
        fbStayHidden.id,
      ],
      with_backlinks: true,
    });
    expect(readRes.concepts.map((c) => c.id)).toEqual([
      "docs/guide",
      visibleTask.id,
      fbStayVisible.id,
    ]);
    expect(readRes.missing).toEqual(["private/secrets", hiddenTask.id, fbStayHidden.id]);

    const guide = readRes.concepts[0];
    expect(guide).toBeDefined();
    expect(guide?.title).toBe("Guide referencing [redacted]");
    expect(guide?.description).toBe("See [redacted] for internal details");
    expect(guide?.tags).toEqual(["public", "[redacted]"]);
    expect(guide?.extra).toEqual({ secret_ref: "[redacted]", keep: "https://example.com/ok" });
    expect(guide?.body).not.toContain("private/secrets");
    expect(guide?.body).not.toContain("private/nonexistent");
    expect(guide?.body).toContain("Secret Link");
    expect(guide?.body).toContain("Secret Alt");
    expect(guide?.body).toContain("Ref Label");
    expect(guide?.body).toContain("Wiki Label");
    expect(guide?.body).toContain("Code Link");
    expect(guide?.body).toContain("https://example.com/keep");
    // Outgoing links drop prefix-hidden ids and D3-hidden task ids; a dangling tasks/* id stays
    expect(guide?.links).toEqual([visibleTask.id, "tasks/t-aaaaaa"]);
    // Backlinks drop hidden sources (private/secrets, hiddenTask) and keep visible ones (docs/other, fbStayVisible)
    expect(guide?.backlinks).toEqual(["docs/other", fbStayVisible.id].sort());

    // Visible task: hidden depends_on and hidden parent stripped; ready computed from visible deps; refs drop D3-hidden task ids
    const visTaskRead = readRes.concepts[1];
    expect(visTaskRead?.task?.depends_on).toEqual([]);
    expect(visTaskRead?.task?.ready).toBe(true);
    expect(visTaskRead?.task?.parent).toBeUndefined();
    expect(visTaskRead?.task?.refs.map((r) => r.name)).toEqual(["Ghost Task Ref", "External"]);

    // Fallback visible task shows v1 published state (public project)
    const fbVisRead = readRes.concepts[2];
    expect(fbVisRead?.title).toBe("Fallback Public Task");
    expect(fbVisRead?.task?.project).toBe("projects/public");

    // 2. Projects & task counts (hidden project omitted; task_counts excludes hidden tasks & includes fbStayVisible)
    const projects = await desk.publicRead.listProjects();
    expect(projects.map((p) => p.id)).toEqual(["projects/public"]);
    expect(projects[0]?.task_counts).toEqual({
      open: 2,
      claimed: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      total: 2,
    });

    // 3. Tasks list
    const tasks = await desk.publicRead.listTasks();
    expect(tasks.map((t) => t.id).sort()).toEqual([fbStayVisible.id, visibleTask.id].sort());
    expect(await desk.publicRead.listTasks({ project: "projects/secret" })).toEqual([]);
    expect(await desk.publicRead.listTasks({ parent: hiddenTask.id })).toEqual([]);
    expect(await desk.publicRead.listTasks({ parent: hiddenParentTask.id })).toEqual([]);

    // 4. Search: finds visible fallback, hides private/secrets and fbStayHidden
    const searchFbVis = await desk.publicRead.search({ query: "zxqvisfb111" });
    expect(searchFbVis.hits.map((h) => h.id)).toEqual([fbStayVisible.id]);
    const searchFbHid = await desk.publicRead.search({ query: "qwphidfb999" });
    expect(searchFbHid.hits).toEqual([]);
    const searchPriv = await desk.publicRead.search({ query: "unicornpriv42" });
    expect(searchPriv.hits).toEqual([]);

    // 5. Graph: excludes hidden nodes & edges; keeps fbStayVisible and its edge to docs/guide; center on hidden throws NOT_FOUND
    const graph = await desk.publicRead.getGraph();
    const graphIds = graph.nodes.map((n) => n.id);
    expect(graphIds).toContain("docs/guide");
    expect(graphIds).toContain("docs/other");
    expect(graphIds).toContain(fbStayVisible.id);
    expect(graphIds).not.toContain("private/secrets");
    expect(graphIds).not.toContain(hiddenTask.id);
    expect(graphIds).not.toContain(fbStayHidden.id);
    expect(graphIds).not.toContain("projects/secret");
    expect(
      graph.edges.some((e) => e.source === fbStayVisible.id && e.target === "docs/guide"),
    ).toBe(true);
    expect(graph.edges.some((e) => e.target === hiddenTask.id || e.source === hiddenTask.id)).toBe(
      false,
    );
    await expect(desk.publicRead.getGraph({ center: "private/secrets" })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Concept 'private/secrets' does not exist",
    });

    // 6. Mixed change message never leaks in orient, listChangesPage, or history
    const orient = await desk.publicRead.orient();
    expect(orient.sections).toEqual([
      { path: "docs", concepts: 2 },
      { path: "projects", concepts: 1 },
      { path: "tasks", concepts: 2 },
    ]);
    expect(JSON.stringify(orient.recent_changes)).not.toContain("RAW MIXED SECRET BATCH MESSAGE");
    expect(orient.recent_changes[0]?.title).toBe("Other Guide");

    const changesPage = await desk.publicRead.listChangesPage();
    expect(JSON.stringify(changesPage)).not.toContain("RAW MIXED SECRET BATCH MESSAGE");
    expect(JSON.stringify(changesPage)).not.toContain("write secret policy");
    expect(changesPage.changes[0]?.message).toBe("Other Guide");

    const otherHistory = await desk.publicRead.history("docs/other");
    expect(otherHistory[0]?.message).toBeUndefined();

    // Hidden history throws exact same NOT_FOUND as nonexistent
    let hiddenHistErr: unknown;
    let ghostHistErr: unknown;
    try {
      await desk.publicRead.history(hiddenTask.id);
    } catch (e) {
      hiddenHistErr = e;
    }
    try {
      await desk.publicRead.history("tasks/t-aaaaaa");
    } catch (e) {
      ghostHistErr = e;
    }
    expect(isLoredeskError(hiddenHistErr) && hiddenHistErr.code === "NOT_FOUND").toBe(true);
    expect(isLoredeskError(ghostHistErr) && ghostHistErr.code === "NOT_FOUND").toBe(true);
    expect((hiddenHistErr as Error).message.replace(hiddenTask.id, "<id>")).toBe(
      (ghostHistErr as Error).message.replace("tasks/t-aaaaaa", "<id>"),
    );

    // 7. Public pages index & readPublicPage
    const pageIndex = await desk.publicRead.listPublicPages();
    expect(pageIndex.pages.map((p) => p.id)).toEqual(["docs/guide", "docs/other"]);
    expect(await desk.publicRead.readPublicPage("private/secrets")).toBeUndefined();
    const guidePage = await desk.publicRead.readPublicPage("docs/guide");
    expect(guidePage?.backlinks.map((b) => b.id)).toEqual(["docs/other"]);
  });

  it("filters before limit and preserves cursor pagination across listConcepts, listChangesPage, and listEvents", async () => {
    const clock = createFakeClock("2026-12-17T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "private/", "none");

    // Create 3 older visible concepts
    for (let i = 1; i <= 3; i++) {
      await desk.changes.write("human:owner", {
        id: `docs/pub-${i}`,
        type: "Note",
        title: `Public ${i}`,
        body: `Body ${i}`,
        status: "published",
        log: `pub change ${i}`,
      });
      clock.advance(1000);
    }

    // Create 12 newer hidden concepts (more than the old 3x over-fetch for limit=2!)
    for (let i = 1; i <= 12; i++) {
      await desk.changes.write("human:owner", {
        id: `private/hid-${i}`,
        type: "Note",
        title: `Hidden ${i}`,
        body: `Secret ${i}`,
        status: "published",
        log: `hidden change ${i}`,
      });
      clock.advance(1000);
    }

    // listConcepts: filter before limit
    const conceptsPage = await desk.publicRead.listConcepts({ limit: 2 });
    expect(conceptsPage.map((c) => c.id)).toEqual(["docs/pub-3", "docs/pub-2"]);

    // listChangesPage: filter before limit + accurate next_cursor pagination
    const page1 = await desk.publicRead.listChangesPage({ limit: 2 });
    expect(page1.changes.map((c) => c.message)).toEqual(["pub change 3", "pub change 2"]);
    expect(page1.next_cursor).toBe(page1.changes[1]?.id);

    const page2 = await desk.publicRead.listChangesPage({ limit: 2, before: page1.next_cursor });
    expect(page2.changes.map((c) => c.message)).toEqual(["pub change 1"]);
    expect(page2.next_cursor).toBeUndefined();

    // listEvents: batch loop filters past >3x hidden events and fills limit
    const events = await desk.publicRead.listEvents({ limit: 2 });
    expect(events.map((e) => e.concept_id)).toEqual(["docs/pub-3", "docs/pub-2"]);
  });

  it("enforces per-revision D3 visibility in history, diff, and as_of read/search/graph", async () => {
    const clock = createFakeClock("2026-12-17T13:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/secret", "none");

    await desk.projects.projectCreate("human:owner", {
      slug: "public",
      title: "Public",
      goal: "Public",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "secret",
      title: "Secret",
      goal: "Secret",
    });

    // v1: task in projects/public (visible)
    const task = await desk.tasks.taskCreate("human:owner", {
      title: "Movable Task v1",
      body: "Visible v1 body movable-token-v1",
      project: "projects/public",
    });
    const cV1 = (await desk.changes.history(task.id))[0]?.change ?? "";
    clock.advance(1000);

    // v2: moved to projects/secret (hidden by D3!)
    await desk.changes.transact("human:owner", "task", "move to secret", async (scope) => {
      await scope.put(task.id, {
        type: "Task",
        title: "Movable Task v2 Secret",
        tags: [],
        extra: {},
        body: "Hidden v2 body movable-token-v2",
        status: "published",
        task: {
          kind: "task",
          state: "open",
          created_by: "human:owner",
          project: "projects/secret",
          priority: 2,
          depends_on: [],
          refs: [],
        },
      });
    });
    const cV2 = (await desk.changes.history(task.id))[0]?.change ?? "";
    clock.advance(1000);

    // v3: moved back to projects/public (visible again)
    await desk.changes.transact("human:owner", "task", "move back to public", async (scope) => {
      await scope.put(task.id, {
        type: "Task",
        title: "Movable Task v3 Public",
        tags: [],
        extra: {},
        body: "Visible v3 body movable-token-v3",
        status: "published",
        task: {
          kind: "task",
          state: "open",
          created_by: "human:owner",
          project: "projects/public",
          priority: 2,
          depends_on: [],
          refs: [],
        },
      });
    });

    // History omits v2 (hidden by D3), keeps v3 and v1
    const hist = await desk.publicRead.history(task.id);
    expect(hist.map((h) => h.version)).toEqual([3, 1]);

    // Diff between v1 and v3 succeeds; diff involving v2 fails with NOT_FOUND
    const diffOk = await desk.publicRead.diff(task.id, 1, 3);
    expect(diffOk.from).toBe(1);
    expect(diffOk.to).toBe(3);
    await expect(desk.publicRead.diff(task.id, 1, 2)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: `${task.id} has no version 2`,
    });

    // as_of at cV1 sees v1; as_of at cV2 hides the task completely across read/search/graph
    const readV1 = await desk.publicRead.read({ ids: [task.id], as_of: cV1 });
    expect(readV1.concepts.map((c) => c.id)).toEqual([task.id]);

    const readV2 = await desk.publicRead.read({ ids: [task.id], as_of: cV2 });
    expect(readV2.concepts).toEqual([]);
    expect(readV2.missing).toEqual([task.id]);

    const searchV2 = await desk.publicRead.search({ query: "movable-token-v2", as_of: cV2 });
    expect(searchV2.hits).toEqual([]);

    const graphV2 = await desk.publicRead.getGraph({ as_of: cV2 });
    expect(graphV2.nodes.map((n) => n.id)).not.toContain(task.id);
  });

  it("never exposes getting_started in publicRead.orient() on empty or partial desks (fast path and ACL path)", async () => {
    const clock = createFakeClock("2026-12-17T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    // Brand-new empty desk: fast path
    const emptyFast = await desk.publicRead.orient();
    expect(emptyFast.actor).toBe("anonymous");
    expect("getting_started" in emptyFast).toBe(false);
    expect(emptyFast.getting_started).toBeUndefined();

    // Partial desk (agent registered, 0 concepts): fast path
    await desk.actors.addActor("agent:claude-code", { name: "Claude Code" });
    const partialFast = await desk.publicRead.orient();
    expect("getting_started" in partialFast).toBe(false);
    expect(partialFast.getting_started).toBeUndefined();

    // Anonymous ACL path
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "private/", "none");
    const partialAcl = await desk.publicRead.orient();
    expect("getting_started" in partialAcl).toBe(false);
    expect(partialAcl.getting_started).toBeUndefined();
  });
});
