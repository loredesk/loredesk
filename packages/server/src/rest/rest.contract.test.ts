import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AclListOutputSchema,
  ConceptHistoryOutputSchema,
  ConceptSchema,
  createDesk,
  createFakeClock,
  createLoredeskClient,
  DiffOutputSchema,
  ERROR_HTTP_STATUS,
  ErrorEnvelopeSchema,
  GraphOutputSchema,
  InboxOutputSchema,
  ListActorsOutputSchema,
  ListChangesOutputSchema,
  ListConceptsOutputSchema,
  ListEventsOutputSchema,
  ListProjectsOutputSchema,
  ListTasksOutputSchema,
  MAX_SORT_ORDER,
  MIN_SORT_ORDER,
  OrientOutputSchema,
  openDatabase,
  ProjectCreateOutputSchema,
  RevertOutputSchema,
  ScratchOutputSchema,
  SearchOutputSchema,
  SleepApplyOutputSchema,
  SleepBeginOutputSchema,
  SleepEndOutputSchema,
  TagOutputSchema,
  TaskApproveClosureOutputSchema,
  TaskClaimOutputSchema,
  TaskCompleteHumanOutputSchema,
  TaskCreateOutputSchema,
  TaskDismissClosureOutputSchema,
  TaskListItemSchema,
  TaskProposalResponseSchema,
  TaskProposeDoneOutputSchema,
  TaskUpdateOutputSchema,
  WriteOutputSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER, LOCAL_BROWSER_SESSION_COOKIE } from "../actor.js";
import { createApp } from "../app.js";
import { startNodeServer } from "../node-server.js";
import { PROXY_HEADERS } from "../security.js";

function req(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: {
    actor?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
) {
  const headers: Record<string, string> = { ...options.headers };
  const hasHost = Object.keys(headers).some((key) => key.toLowerCase() === "host");
  if (!hasHost) headers.host = "127.0.0.1";
  if (options.actor !== undefined) headers[ACTOR_HEADER] = options.actor;
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  return app.request(path, init);
}

async function sendRawHttpRequest(
  host: string,
  port: number,
  rawRequest: string,
): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      socket.write(rawRequest);
    });
    socket.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      const head = sep === -1 ? text : text.slice(0, sep);
      const body = sep === -1 ? "" : text.slice(sep + 4);
      const statusLine = head.split("\r\n", 1)[0] ?? "";
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(statusLine);
      if (!match) {
        reject(new Error(`Unexpected HTTP status line: ${statusLine}`));
        return;
      }
      resolve({ status: Number(match[1]), headers: head, body });
    });
    socket.on("error", reject);
  });
}

describe("REST API contract tests", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("mirrors all 10 tool flows over HTTP plus history, diff, changes, revert, tags, and export .tar.gz", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    // 1. PUT /api/v1/concepts/{id} (create + ETag + If-Match update)
    const put1 = await req(app, "PUT", "/api/v1/concepts/company/pricing", {
      actor: "agent:sales",
      body: {
        type: "Policy",
        title: "Pricing Policy",
        description: "Discount rules",
        tags: ["sales", "pricing"],
        body: "Max 10% discount. Ref [missing](../company/missing.md).",
        log: "initial pricing",
      },
    });
    expect(put1.status).toBe(201);
    expect(put1.headers.get("etag")).toBe('"1"');
    const w1 = WriteOutputSchema.parse(await put1.json());
    expect(w1).toEqual({
      id: "company/pricing",
      version: 1,
      status: "published",
      broken_links: ["company/missing"],
    });

    // Update via If-Match header
    const put2 = await req(app, "PUT", "/api/v1/concepts/company/pricing", {
      actor: "agent:sales",
      headers: { "if-match": '"1"' },
      body: {
        type: "Policy",
        body: "Max 10% discount. Above 10% requires Patryk approval.",
        log: "clarify approval",
      },
    });
    expect(put2.status).toBe(200);
    expect(put2.headers.get("etag")).toBe('"2"');
    const w2 = WriteOutputSchema.parse(await put2.json());
    expect(w2.version).toBe(2);
    expect(w2.broken_links).toEqual([]);

    // POST /api/v1/tags
    const tagRes = await req(app, "POST", "/api/v1/tags", {
      actor: "human:patryk",
      body: { name: "before-q1" },
    });
    expect(tagRes.status).toBe(201);
    expect(TagOutputSchema.parse(await tagRes.json())).toEqual({
      name: "before-q1",
      change: "c-2",
    });

    // 2. GET /api/v1/concepts/{id} (current + as_of + history + diff)
    const getCur = await req(app, "GET", "/api/v1/concepts/company/pricing?with_backlinks=true", {
      actor: "agent:sales",
    });
    expect(getCur.status).toBe(200);
    expect(getCur.headers.get("etag")).toBe('"2"');
    const cCur = ConceptSchema.parse(await getCur.json());
    expect(cCur.version).toBe(2);
    expect(cCur.backlinks).toEqual([]);

    const getOld = await req(app, "GET", "/api/v1/concepts/company/pricing?as_of=c-1", {
      actor: "agent:sales",
    });
    expect(getOld.status).toBe(200);
    expect(ConceptSchema.parse(await getOld.json()).version).toBe(1);

    const histRes = await req(app, "GET", "/api/v1/concepts/company/pricing/history", {
      actor: "agent:sales",
    });
    expect(histRes.status).toBe(200);
    const hist = ConceptHistoryOutputSchema.parse(await histRes.json());
    expect(hist.revisions.map((r) => r.version)).toEqual([2, 1]);

    const diffRes = await req(app, "GET", "/api/v1/concepts/company/pricing/diff?from=1&to=2", {
      actor: "agent:sales",
    });
    expect(diffRes.status).toBe(200);
    const diff = DiffOutputSchema.parse(await diffRes.json());
    expect(diff.patch).toContain("Patryk approval");

    // 3. GET /api/v1/search?q=
    const searchRes = await req(
      app,
      "GET",
      "/api/v1/search?q=discount&type=Policy&tags=sales,pricing&under=company&limit=5",
      { actor: "agent:sales" },
    );
    expect(searchRes.status).toBe(200);
    const search = SearchOutputSchema.parse(await searchRes.json());
    expect(search.hits.map((h) => h.id)).toEqual(["company/pricing"]);

    // 4. POST /api/v1/projects
    const projRes = await req(app, "POST", "/api/v1/projects", {
      actor: "agent:sales",
      body: {
        slug: "acme",
        title: "ACME Deal",
        goal: "Win ACME",
        owner: "human:patryk",
        kinds: ["epic", "task"],
      },
    });
    expect(projRes.status).toBe(201);
    expect(ProjectCreateOutputSchema.parse(await projRes.json())).toEqual({
      id: "projects/acme",
      version: 1,
    });

    // 5. POST /api/v1/tasks
    const tRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "agent:sales",
      body: {
        title: "Prepare quote",
        body: "See [pricing](../company/pricing.md).",
        project: "projects/acme",
        kind: "task",
        assignee: "agent:sales",
        priority: 1,
      },
    });
    expect(tRes.status).toBe(201);
    const t1 = TaskCreateOutputSchema.parse(await tRes.json());

    // 6. POST /api/v1/scratch
    const scratchSet = await req(app, "POST", "/api/v1/scratch", {
      actor: "agent:sales",
      body: { op: "set", key: "step", value: "drafting", task: t1.id },
    });
    expect(scratchSet.status).toBe(200);
    expect(ScratchOutputSchema.parse(await scratchSet.json()).value).toBe("drafting");

    // 7. POST /api/v1/tasks/claim
    const claimRes = await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "agent:sales",
      body: { project: "projects/acme", kind: "task" },
    });
    expect(claimRes.status).toBe(200);
    const claimed = TaskClaimOutputSchema.parse(await claimRes.json());
    expect(claimed.task.id).toBe(t1.id);
    expect(claimed.context.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(claimed.scratch).toEqual({ step: "drafting" });

    // Create blocking task for human
    const blockRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "agent:sales",
      body: {
        title: "Approve 12%",
        body: "Please approve.",
        assignee: "human:patryk",
        blocks: t1.id,
      },
    });
    expect(blockRes.status).toBe(201);
    const blockTask = TaskCreateOutputSchema.parse(await blockRes.json());
    expect(blockTask.blocked_parent).toBe(t1.id);

    // 8. GET /api/v1/orient
    const orientBeforeRes = await req(app, "GET", "/api/v1/orient", { actor: "agent:sales" });
    expect(orientBeforeRes.status).toBe(200);
    const orientBefore = OrientOutputSchema.parse(await orientBeforeRes.json());
    expect(orientBefore.actor).toBe("agent:sales");

    // 9. PATCH /api/v1/tasks/{id}
    await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "human:patryk",
      body: { id: blockTask.id },
    });
    const patchRes = await req(app, "PATCH", `/api/v1/tasks/${blockTask.id}`, {
      actor: "human:patryk",
      body: { state: "done", result: "Approved!" },
    });
    expect(patchRes.status).toBe(200);
    expect(TaskUpdateOutputSchema.parse(await patchRes.json())).toEqual({
      id: blockTask.id,
      state: "done",
      unblocked_parent: t1.id,
    });

    // 10. GET /api/v1/inbox?since=
    const inboxRes = await req(app, "GET", `/api/v1/inbox?since=${orientBefore.inbox_cursor}`, {
      actor: "agent:sales",
    });
    expect(inboxRes.status).toBe(200);
    const inbox = InboxOutputSchema.parse(await inboxRes.json());
    expect(inbox.events.some((e) => e.kind === "task.unblocked" && e.concept_id === t1.id)).toBe(
      true,
    );

    // GET /api/v1/changes + POST /api/v1/changes/{id}/revert
    const changesRes = await req(app, "GET", "/api/v1/changes?actor=agent:sales&kind=write", {
      actor: "human:patryk",
    });
    expect(changesRes.status).toBe(200);
    const changes = ListChangesOutputSchema.parse(await changesRes.json());
    expect(changes.changes.map((ch) => ch.id)).toEqual(["c-2", "c-1"]);

    const revertRes = await req(app, "POST", "/api/v1/changes/c-2/revert", {
      actor: "human:patryk",
      body: { log: "undo c-2" },
    });
    expect(revertRes.status).toBe(200);
    const reverted = RevertOutputSchema.parse(await revertRes.json());
    expect(reverted.reverted).toEqual([{ id: "company/pricing", version: 3, deleted: false }]);

    // GET /api/v1/export?as_of=before-q1 -> valid .tar.gz extractable by GNU tar
    const exportRes = await req(app, "GET", "/api/v1/export?as_of=before-q1", {
      actor: "human:patryk",
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("content-type")).toBe("application/gzip");
    const archiveBytes = new Uint8Array(await exportRes.arrayBuffer());

    const dir = await mkdtemp(join(tmpdir(), "loredesk-export-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const tgzPath = join(dir, "bundle.tar.gz");
    const outDir = join(dir, "extracted");
    await writeFile(tgzPath, archiveBytes);
    execFileSync("mkdir", ["-p", outDir]);
    execFileSync("tar", ["-xzf", tgzPath, "-C", outDir]);

    const indexMd = await readFile(join(outDir, "index.md"), "utf8");
    const logMd = await readFile(join(outDir, "log.md"), "utf8");
    const pricingMd = await readFile(join(outDir, "company/pricing.md"), "utf8");
    expect(indexMd).toContain('okf_version: "0.2"');
    expect(logMd).toContain("# Change Log");
    expect(pricingMd).toContain("Patryk approval");
  });

  it("maps every documented v0.1 error code to the exact HTTP status and envelope", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      agentWrites: "draft",
      scratch: { maxKeys: 1, maxBytes: 64 },
    });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    const assertErr = async (res: Response, expectedCode: keyof typeof ERROR_HTTP_STATUS) => {
      expect(res.status).toBe(ERROR_HTTP_STATUS[expectedCode]);
      const parsed = ErrorEnvelopeSchema.parse(await res.json());
      expect(parsed.error.code).toBe(expectedCode);
      return parsed;
    };

    // RESERVED_ID (400)
    await assertErr(
      await req(app, "PUT", "/api/v1/concepts/company/index", {
        actor: "human:patryk",
        body: { type: "Concept", body: "x" },
      }),
      "RESERVED_ID",
    );

    // INVALID_ID (400)
    await assertErr(
      await req(app, "PUT", "/api/v1/concepts/Bad/ID!", {
        actor: "human:patryk",
        body: { type: "Concept", body: "x" },
      }),
      "INVALID_ID",
    );

    // FORBIDDEN (403)
    await assertErr(
      await req(app, "PUT", "/api/v1/concepts/company/secret", {
        actor: "agent:alpha",
        body: { type: "Concept", body: "x", status: "published" },
      }),
      "FORBIDDEN",
    );

    // FORBIDDEN (403) on revert to published in draft-only mode
    await req(app, "PUT", "/api/v1/concepts/company/policy", {
      actor: "human:patryk",
      body: { type: "Policy", body: "Published", status: "published" },
    });
    await req(app, "PUT", "/api/v1/concepts/company/policy", {
      actor: "human:patryk",
      headers: { "if-match": '"1"' },
      body: { type: "Policy", body: "Archived", status: "archived" },
    });
    await assertErr(
      await req(app, "POST", "/api/v1/changes/company/policy@1/revert", {
        actor: "agent:alpha",
        body: {},
      }),
      "FORBIDDEN",
    );

    // VERSION_CONFLICT (409) via stale If-Match
    await req(app, "PUT", "/api/v1/concepts/company/doc", {
      actor: "human:patryk",
      body: { type: "Concept", body: "v1" },
    });
    const conflict = await assertErr(
      await req(app, "PUT", "/api/v1/concepts/company/doc", {
        actor: "human:patryk",
        headers: { "if-match": "9" },
        body: { type: "Concept", body: "v2" },
      }),
      "VERSION_CONFLICT",
    );
    expect(conflict.error.details?.current_version).toBe(1);

    // NOT_FOUND (404)
    await assertErr(
      await req(app, "GET", "/api/v1/concepts/company/missing", { actor: "human:patryk" }),
      "NOT_FOUND",
    );

    // NOTHING_TO_CLAIM (404)
    await assertErr(
      await req(app, "POST", "/api/v1/tasks/claim", { actor: "agent:alpha" }),
      "NOTHING_TO_CLAIM",
    );

    // INVALID_KIND (400)
    await req(app, "POST", "/api/v1/projects", {
      actor: "human:patryk",
      body: { slug: "dev", title: "Dev", goal: "g", kinds: ["epic", "task"] },
    });
    await assertErr(
      await req(app, "POST", "/api/v1/tasks", {
        actor: "human:patryk",
        body: { title: "Bad", body: "x", project: "projects/dev", kind: "story" },
      }),
      "INVALID_KIND",
    );

    // NOT_ASSIGNED_TO_YOU (403), LEASE_HELD (409), INVALID_TRANSITION (409)
    const tA = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:patryk",
          body: { title: "A", body: "x", assignee: "agent:alpha" },
        })
      ).json(),
    );
    await assertErr(
      await req(app, "POST", "/api/v1/tasks/claim", {
        actor: "agent:beta",
        body: { id: tA.id },
      }),
      "NOT_ASSIGNED_TO_YOU",
    );

    const tOpen = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:patryk",
          body: { title: "Open", body: "x" },
        })
      ).json(),
    );
    await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "agent:alpha",
      body: { id: tOpen.id },
    });
    await assertErr(
      await req(app, "POST", "/api/v1/tasks/claim", {
        actor: "agent:beta",
        body: { id: tOpen.id },
      }),
      "LEASE_HELD",
    );
    await assertErr(
      await req(app, "PATCH", `/api/v1/tasks/${tOpen.id}`, {
        actor: "agent:alpha",
        body: { state: "done" },
      }),
      "INVALID_TRANSITION",
    );

    // NOT_READY (409) and CYCLE_DETECTED (409)
    const tDep = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:patryk",
          body: { title: "Dep", body: "x", depends_on: [tOpen.id] },
        })
      ).json(),
    );
    await assertErr(
      await req(app, "POST", "/api/v1/tasks/claim", {
        actor: "agent:alpha",
        body: { id: tDep.id },
      }),
      "NOT_READY",
    );
    await assertErr(
      await req(app, "PATCH", `/api/v1/tasks/${tOpen.id}`, {
        actor: "agent:alpha",
        body: { depends_on_add: [tDep.id] },
      }),
      "CYCLE_DETECTED",
    );

    // SCRATCH_QUOTA (413)
    await req(app, "POST", "/api/v1/scratch", {
      actor: "agent:alpha",
      body: { op: "set", key: "k1", value: "v1" },
    });
    await assertErr(
      await req(app, "POST", "/api/v1/scratch", {
        actor: "agent:alpha",
        body: { op: "set", key: "k2", value: "v2" },
      }),
      "SCRATCH_QUOTA",
    );

    // Bearer token auth works on REST routes
    const registered = await desk.actors.addActor("agent:rest-token", { withToken: true });
    expect(registered.token).toBeDefined();
    const tokenOrient = await req(app, "GET", "/api/v1/orient", {
      token: registered.token ?? "",
    });
    expect(tokenOrient.status).toBe(200);
    expect(OrientOutputSchema.parse(await tokenOrient.json()).actor).toBe("agent:rest-token");

    // Webhooks validate input (and require human:*); POST/PATCH /api/v1/sleeps require sleeper role
    await assertErr(
      await req(app, "POST", "/api/v1/webhooks", { actor: "human:patryk", body: {} }),
      "INVALID_INPUT",
    );
    await assertErr(
      await req(app, "POST", "/api/v1/webhooks", { actor: "agent:sales", body: {} }),
      "FORBIDDEN",
    );
    await assertErr(
      await req(app, "GET", "/api/v1/nonexistent-route", { actor: "human:patryk" }),
      "NOT_FOUND",
    );
    await assertErr(
      await req(app, "PATCH", "/api/v1/sleeps/1", { actor: "human:patryk", body: { ops: [] } }),
      "NOT_SLEEPER",
    );
    await assertErr(
      await req(app, "POST", "/api/v1/sleeps", { actor: "human:patryk", body: {} }),
      "NOT_SLEEPER",
    );
  });

  it("serves GET /api/v1/graph, list endpoints, id@version revert, and static UI with SPA fallback", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-ui-static-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<!doctype html><div id="app">ok</div>');
    await writeFile(join(uiDir, "assets", "app.js"), "console.log('ui');");

    const app = createApp({ desk, uiDir });

    await req(app, "PUT", "/api/v1/concepts/company/pricing", {
      actor: "human:patryk",
      body: {
        type: "Policy",
        title: "Pricing v1",
        body: "See [ACME](../customers/acme.md).",
      },
    });
    await req(app, "PUT", "/api/v1/concepts/customers/acme", {
      actor: "human:patryk",
      body: {
        type: "Customer",
        title: "ACME",
        body: "Enterprise client.",
      },
    });
    await req(app, "PUT", "/api/v1/concepts/company/pricing", {
      actor: "human:patryk",
      headers: { "if-match": '"1"' },
      body: {
        type: "Policy",
        title: "Pricing v2",
        body: "Updated pricing without links.",
      },
    });
    await req(app, "POST", "/api/v1/projects", {
      actor: "human:patryk",
      body: { slug: "q1", title: "Q1 Plan", goal: "Ship UI", kinds: ["epic", "task"] },
    });
    const createdTask = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "agent:sales",
          body: {
            title: "Approve discount",
            body: "Check [pricing](../company/pricing.md).",
            project: "projects/q1",
            assignee: "human:patryk",
          },
        })
      ).json(),
    );
    await req(app, "PATCH", `/api/v1/tasks/${createdTask.id}`, {
      actor: "human:patryk",
      body: { comment: "Looking into it" },
    });

    // Empty query params on /api/v1/graph match spec URL form cleanly
    const graphAllRes = await req(
      app,
      "GET",
      "/api/v1/graph?center=&depth=&as_of=&folders=&types=",
      { actor: "human:patryk" },
    );
    expect(graphAllRes.status).toBe(200);
    const graphAll = GraphOutputSchema.parse(await graphAllRes.json());
    expect(graphAll.truncated).toBe(false);
    expect(graphAll.salience_ready).toBe(false);
    expect(graphAll.nodes.map((n) => n.id)).toContain("company/pricing");
    expect(graphAll.nodes.map((n) => n.id)).toContain("customers/acme");

    // Local graph + as_of
    const graphAsOfRes = await req(
      app,
      "GET",
      "/api/v1/graph?center=company/pricing&depth=1&as_of=c-2",
      {
        actor: "human:patryk",
      },
    );
    expect(graphAsOfRes.status).toBe(200);
    const graphAsOf = GraphOutputSchema.parse(await graphAsOfRes.json());
    expect(graphAsOf.as_of).toBe("c-2");
    expect(graphAsOf.nodes.map((n) => n.id).sort()).toEqual(["company/pricing", "customers/acme"]);
    expect(graphAsOf.edges).toHaveLength(1);

    // Folders + types filters
    const graphFiltered = GraphOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/graph?folders=customers&types=Customer", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(graphFiltered.nodes.map((n) => n.id)).toEqual(["customers/acme"]);

    // List endpoints
    const conceptsRes = ListConceptsOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts?under=company", { actor: "human:patryk" })
      ).json(),
    );
    expect(conceptsRes.concepts.map((c) => c.id)).toEqual(["company/pricing"]);

    const projectsRes = ListProjectsOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/projects", { actor: "human:patryk" })).json(),
    );
    expect(projectsRes.projects.map((p) => p.id)).toEqual(["projects/q1"]);
    expect(projectsRes.projects[0]?.task_counts.open).toBe(1);

    const tasksRes = ListTasksOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/tasks?project=projects/q1&assignee=human:patryk", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(tasksRes.tasks.map((t) => t.id)).toEqual([createdTask.id]);

    const eventsRes = ListEventsOutputSchema.parse(
      await (
        await req(app, "GET", `/api/v1/events?concept_id=${encodeURIComponent(createdTask.id)}`, {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(eventsRes.events.some((e) => e.kind === "task.commented")).toBe(true);

    const actorsRes = ListActorsOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/actors", { actor: "human:patryk" })).json(),
    );
    expect(actorsRes.actors.map((a) => a.id)).toContain("human:patryk");
    expect(actorsRes.actors.map((a) => a.id)).toContain("agent:sales");

    // Revert concept to specific version (id@version)
    const revVerRes = await req(app, "POST", "/api/v1/changes/company/pricing@1/revert", {
      actor: "human:patryk",
      body: { log: "restore v1" },
    });
    expect(revVerRes.status).toBe(200);
    const revVer = RevertOutputSchema.parse(await revVerRes.json());
    expect(revVer.reverted).toEqual([{ id: "company/pricing", version: 3, deleted: false }]);

    // Static UI & SPA fallback
    const localHostHeaders = { headers: { host: "127.0.0.1" } };
    const rootRes = await app.request("/", localHostHeaders);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    expect(await rootRes.text()).toContain('<div id="app">ok</div>');

    const spaRes = await app.request("/concepts/company/pricing", localHostHeaders);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("content-type")).toContain("text/html");

    const assetRes = await app.request("/assets/app.js", localHostHeaders);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toContain("application/javascript");
    expect(assetRes.headers.get("cache-control")).toContain("immutable");

    const missingAsset = await app.request("/assets/nope.js", localHostHeaders);
    expect(missingAsset.status).toBe(404);

    // Path traversal blocked
    const traversal = await app.request("/../package.json", localHostHeaders);
    expect(traversal.status).toBe(404);
  });

  it("supports concept ids ending in /history and /diff while keeping history and diff routes available", async () => {
    const clock = createFakeClock("2026-12-16T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());
    const app = createApp({ desk });

    // Create concepts whose ids end in /history and /diff (2 versions each).
    for (const id of ["company/history", "company/diff"]) {
      const c1 = await req(app, "PUT", `/api/v1/concepts/${id}`, {
        actor: "human:patryk",
        body: { type: "Note", title: `${id} v1`, body: "Version 1" },
      });
      expect(c1.status).toBe(201);
      const c2 = await req(app, "PUT", `/api/v1/concepts/${id}`, {
        actor: "human:patryk",
        headers: { "if-match": '"1"' },
        body: { type: "Note", title: `${id} v2`, body: "Version 2" },
      });
      expect(c2.status).toBe(200);
    }

    // Normal unencoded GET returns the concept itself, as does encoded slash.
    const histConceptRes = await req(app, "GET", "/api/v1/concepts/company/history", {
      actor: "human:patryk",
    });
    expect(histConceptRes.status).toBe(200);
    expect(histConceptRes.headers.get("etag")).toBe('"2"');
    const histConcept = ConceptSchema.parse(await histConceptRes.json());
    expect(histConcept).toMatchObject({ id: "company/history", version: 2, body: "Version 2" });

    const histEncodedRes = await req(app, "GET", "/api/v1/concepts/company%2Fhistory", {
      actor: "human:patryk",
    });
    expect(histEncodedRes.status).toBe(200);
    expect(ConceptSchema.parse(await histEncodedRes.json()).id).toBe("company/history");

    const histAsOfRes = await req(app, "GET", "/api/v1/concepts/company/history?as_of=c-1", {
      actor: "human:patryk",
    });
    expect(histAsOfRes.status).toBe(200);
    expect(ConceptSchema.parse(await histAsOfRes.json())).toMatchObject({
      id: "company/history",
      version: 1,
      body: "Version 1",
    });

    const diffConceptRes = await req(app, "GET", "/api/v1/concepts/company/diff", {
      actor: "human:patryk",
    });
    expect(diffConceptRes.status).toBe(200);
    expect(diffConceptRes.headers.get("etag")).toBe('"2"');
    const diffConcept = ConceptSchema.parse(await diffConceptRes.json());
    expect(diffConcept).toMatchObject({ id: "company/diff", version: 2, body: "Version 2" });

    const diffEncodedRes = await req(app, "GET", "/api/v1/concepts/company%2Fdiff", {
      actor: "human:patryk",
    });
    expect(diffEncodedRes.status).toBe(200);
    expect(ConceptSchema.parse(await diffEncodedRes.json()).id).toBe("company/diff");

    // History and diff routes remain available for those concepts.
    const histOfHist = ConceptHistoryOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/history/history", { actor: "human:patryk" })
      ).json(),
    );
    expect(histOfHist.id).toBe("company/history");
    expect(histOfHist.revisions.map((r) => r.version)).toEqual([2, 1]);

    const diffOfHist = DiffOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/history/diff?from=1&to=2", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(diffOfHist.id).toBe("company/history");
    expect(diffOfHist.patch).toContain("Version 2");

    const histOfDiff = ConceptHistoryOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/diff/history", { actor: "human:patryk" })
      ).json(),
    );
    expect(histOfDiff.id).toBe("company/diff");
    expect(histOfDiff.revisions.map((r) => r.version)).toEqual([2, 1]);

    const diffOfDiff = DiffOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/diff/diff?from=1&to=2", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(diffOfDiff.id).toBe("company/diff");
    expect(diffOfDiff.patch).toContain("Version 2");

    // When a parent concept `company` also exists:
    // - GET /company/history still returns the concept `company/history`, while ?view=history returns `company`'s revisions.
    // - GET /company/diff still returns the concept `company/diff`, while ?from=&to= and ?view=diff&from=&to= return `company`'s diff.
    await req(app, "PUT", "/api/v1/concepts/company", {
      actor: "human:patryk",
      body: { type: "Note", body: "Company v1" },
    });
    await req(app, "PUT", "/api/v1/concepts/company", {
      actor: "human:patryk",
      headers: { "if-match": '"1"' },
      body: { type: "Note", body: "Company v2" },
    });
    const companyHistConcept = ConceptSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/history", { actor: "human:patryk" })
      ).json(),
    );
    expect(companyHistConcept.id).toBe("company/history");

    const companyHistViaView = ConceptHistoryOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company?view=history", { actor: "human:patryk" })
      ).json(),
    );
    expect(companyHistViaView.id).toBe("company");
    expect(companyHistViaView.revisions.map((r) => r.version)).toEqual([2, 1]);

    const childHistViaView = ConceptHistoryOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/history?view=history", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(childHistViaView.id).toBe("company/history");
    expect(childHistViaView.revisions.map((r) => r.version)).toEqual([2, 1]);

    const companyDiffConcept = ConceptSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/diff", { actor: "human:patryk" })
      ).json(),
    );
    expect(companyDiffConcept.id).toBe("company/diff");
    const companyDiff = DiffOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/diff?from=1&to=2", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(companyDiff.id).toBe("company");
    expect(companyDiff.patch).toContain("Company v2");

    const companyDiffViaView = DiffOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company?view=diff&from=1&to=2", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(companyDiffViaView.id).toBe("company");
    expect(companyDiffViaView.patch).toContain("Company v2");

    const childDiffViaView = DiffOutputSchema.parse(
      await (
        await req(app, "GET", "/api/v1/concepts/company/diff?view=diff&from=1&to=2", {
          actor: "human:patryk",
        })
      ).json(),
    );
    expect(childDiffViaView.id).toBe("company/diff");
    expect(childDiffViaView.patch).toContain("Version 2");

    // Non-existent /history and /diff without from/to both return 404 NOT_FOUND;
    // existing concept without from/to returns 400 INVALID_INPUT.
    for (const path of [
      "/api/v1/concepts/company/missing/history",
      "/api/v1/concepts/company/missing/diff",
      "/api/v1/concepts/company/missing/diff?from=1",
      "/api/v1/concepts/company/missing?view=diff",
      "/api/v1/concepts/company/missing?view=history",
    ]) {
      const res = await req(app, "GET", path, { actor: "human:patryk" });
      expect(res.status).toBe(404);
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("NOT_FOUND");
    }

    await req(app, "PUT", "/api/v1/concepts/company/plain", {
      actor: "human:patryk",
      body: { type: "Note", body: "Plain v1" },
    });
    const existingMissingDiffParams = await req(app, "GET", "/api/v1/concepts/company/plain/diff", {
      actor: "human:patryk",
    });
    expect(existingMissingDiffParams.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await existingMissingDiffParams.json()).error.code).toBe(
      "INVALID_INPUT",
    );

    const existingViewDiffMissingParams = await req(
      app,
      "GET",
      "/api/v1/concepts/company?view=diff",
      { actor: "human:patryk" },
    );
    expect(existingViewDiffMissingParams.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await existingViewDiffMissingParams.json()).error.code).toBe(
      "INVALID_INPUT",
    );

    const badView = await req(app, "GET", "/api/v1/concepts/company?view=unknown", {
      actor: "human:patryk",
    });
    expect(badView.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badView.json()).error.code).toBe("INVALID_INPUT");

    // Live-leased unassigned task events remain visible in GET /api/v1/inbox even after lease expiry + cleanup.
    const created = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:qa",
          body: { title: "Leased inbox check", body: "Work this." },
        })
      ).json(),
    );
    const beforeClaimCursor = OrientOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/orient", { actor: "agent:lh2" })).json(),
    ).inbox_cursor;
    await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "agent:lh2",
      body: { id: created.id, lease_seconds: 1 },
    });
    await req(app, "PATCH", `/api/v1/tasks/${created.id}`, {
      actor: "human:qa",
      body: { comment: "Ping while leased" },
    });
    clock.advance(2_000);
    await desk.tasks.expireLeases();
    await req(app, "PATCH", `/api/v1/tasks/${created.id}`, {
      actor: "human:qa",
      body: { comment: "After expiry" },
    });
    const leasedInbox = InboxOutputSchema.parse(
      await (
        await req(app, "GET", `/api/v1/inbox?since=${beforeClaimCursor}`, { actor: "agent:lh2" })
      ).json(),
    );
    expect(leasedInbox.events.map((e) => [e.kind, e.concept_id])).toEqual([
      ["task.commented", created.id],
      ["lease.expired", created.id],
    ]);
    expect(leasedInbox.events[0]?.summary).toContain("Ping while leased");
    const bystanderInbox = InboxOutputSchema.parse(
      await (
        await req(app, "GET", `/api/v1/inbox?since=${beforeClaimCursor}`, { actor: "agent:other" })
      ).json(),
    );
    expect(bystanderInbox.events).toEqual([]);

    // Claimed parent: reassign/release stays open without result; lease expiry auto-completes on read.
    await req(app, "POST", "/api/v1/projects", {
      actor: "human:qa",
      body: { slug: "parent-qa", title: "Parent QA", goal: "", kinds: ["story", "task"] },
    });
    const p1 = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:qa",
          body: { title: "Parent 1", body: "", project: "projects/parent-qa", kind: "story" },
        })
      ).json(),
    );
    const ch1 = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:qa",
          body: { title: "Child 1", body: "", parent: p1.id },
        })
      ).json(),
    );
    await req(app, "POST", "/api/v1/tasks/claim", { actor: "agent:lh2", body: { id: p1.id } });
    await req(app, "POST", "/api/v1/tasks/claim", { actor: "human:qa", body: { id: ch1.id } });
    await req(app, "PATCH", `/api/v1/tasks/${ch1.id}`, {
      actor: "human:qa",
      body: { state: "done", result: "Child done" },
    });
    const reassigned = TaskUpdateOutputSchema.parse(
      await (
        await req(app, "PATCH", `/api/v1/tasks/${p1.id}`, {
          actor: "agent:lh2",
          body: { reassign: "human:qa" },
        })
      ).json(),
    );
    expect(reassigned).toEqual({ id: p1.id, state: "open" });

    // Lease expiry on a claimed parent whose children are finished auto-completes on GET without a write.
    const p2 = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:qa",
          body: { title: "Parent 2", body: "", project: "projects/parent-qa", kind: "story" },
        })
      ).json(),
    );
    const ch2 = TaskCreateOutputSchema.parse(
      await (
        await req(app, "POST", "/api/v1/tasks", {
          actor: "human:qa",
          body: { title: "Child 2", body: "", parent: p2.id },
        })
      ).json(),
    );
    await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "agent:lh2",
      body: { id: p2.id, lease_seconds: 1 },
    });
    await req(app, "PATCH", `/api/v1/tasks/${ch2.id}`, {
      actor: "human:qa",
      body: { state: "cancelled" },
    });
    clock.advance(2_000);
    const p2Read = ConceptSchema.parse(
      await (await req(app, "GET", `/api/v1/concepts/${p2.id}`, { actor: "human:qa" })).json(),
    );
    expect(p2Read.task?.state).toBe("done");
  });

  it("enforces Bearer token auth in token mode and ignores x-loredesk-actor when Bearer is present", async () => {
    const clock = createFakeClock("2026-12-16T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-ui-token-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<!doctype html><div id="app">ok</div>');
    await writeFile(join(uiDir, "assets", "app.js"), "console.log('ui');");

    const issued = await desk.actors.issueToken("agent:real");
    expect(issued.token).toBeDefined();
    const token = issued.token ?? "";

    // Token mode app
    const tokenApp = createApp({ desk, authMode: "token", uiDir });

    // Health and static UI stay public
    const healthRes = await tokenApp.request("/api/v1/health");
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(healthBody).toMatchObject({ ok: true, desk_id: await desk.getDeskId(), auth: "token" });
    expect(typeof healthBody.version).toBe("string");
    expect("db" in healthBody).toBe(false);
    expect((await tokenApp.request("/")).status).toBe(200);
    expect((await tokenApp.request("/assets/app.js")).status).toBe(200);

    // Missing token -> 401 UNAUTHORIZED (never falls back to human:local)
    const missingRes = await req(tokenApp, "GET", "/api/v1/orient");
    expect(missingRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await missingRes.json()).error.code).toBe("UNAUTHORIZED");

    // Header-only identity -> 401 UNAUTHORIZED (x-loredesk-actor ignored)
    const headerOnlyRes = await req(tokenApp, "GET", "/api/v1/orient", {
      actor: "human:patryk",
    });
    expect(headerOnlyRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await headerOnlyRes.json()).error.code).toBe("UNAUTHORIZED");

    // Even an invalid x-loredesk-actor header still gets 401 (ignored, not 400 INVALID_ID)
    const badHeaderRes = await req(tokenApp, "GET", "/api/v1/orient", {
      actor: "not-a-valid-actor",
    });
    expect(badHeaderRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await badHeaderRes.json()).error.code).toBe("UNAUTHORIZED");

    // Unknown /api/v1/* route without token -> 401 UNAUTHORIZED
    const unknownRes = await req(tokenApp, "GET", "/api/v1/does-not-exist");
    expect(unknownRes.status).toBe(401);

    // Invalid and malformed Authorization headers -> 401 UNAUTHORIZED
    const wrongTokenRes = await req(tokenApp, "GET", "/api/v1/orient", { token: "ld_wrong" });
    expect(wrongTokenRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await wrongTokenRes.json()).error.code).toBe("UNAUTHORIZED");

    const nonBearerRes = await req(tokenApp, "GET", "/api/v1/orient", {
      headers: { authorization: "Basic dXNlcjpwYXNz" },
    });
    expect(nonBearerRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await nonBearerRes.json()).error.code).toBe("UNAUTHORIZED");

    // Valid Bearer token works and ignores conflicting x-loredesk-actor header
    const validRes = await req(tokenApp, "GET", "/api/v1/orient", {
      token,
      actor: "human:spoof",
    });
    expect(validRes.status).toBe(200);
    expect(OrientOutputSchema.parse(await validRes.json()).actor).toBe("agent:real");

    const writeRes = await req(tokenApp, "PUT", "/api/v1/concepts/notes/auth", {
      token,
      actor: "human:spoof",
      body: { type: "Note", body: "Written via token" },
    });
    expect(writeRes.status).toBe(201);
    const concept = ConceptSchema.parse(
      await (await req(tokenApp, "GET", "/api/v1/concepts/notes/auth", { token })).json(),
    );
    expect(concept.author).toBe("agent:real");

    // Local mode still honours x-loredesk-actor and default human:local,
    // AND Bearer token still beats x-loredesk-actor in local mode
    const localApp = createApp({ desk, authMode: "local" });
    expect(
      OrientOutputSchema.parse(await (await req(localApp, "GET", "/api/v1/orient")).json()).actor,
    ).toBe("human:local");
    expect(
      OrientOutputSchema.parse(
        await (await req(localApp, "GET", "/api/v1/orient", { actor: "agent:header" })).json(),
      ).actor,
    ).toBe("agent:header");
    expect(
      OrientOutputSchema.parse(
        await (
          await req(localApp, "GET", "/api/v1/orient", { token, actor: "agent:spoof" })
        ).json(),
      ).actor,
    ).toBe("agent:real");
  });

  it("paginates GET /api/v1/changes with before cursor down to c-1", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    for (let i = 1; i <= 5; i++) {
      await desk.changes.write("human:patryk", {
        id: `notes/n-${i}`,
        type: "Note",
        body: `Note ${i}`,
        log: `write ${i}`,
      });
    }

    const app = createApp({ desk });

    // Page through 2 at a time using next_cursor
    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const qs = new URLSearchParams({ limit: "2" });
      if (before) qs.set("before", before);
      const res = await req(app, "GET", `/api/v1/changes?${qs.toString()}`);
      expect(res.status).toBe(200);
      const page = ListChangesOutputSchema.parse(await res.json());
      seen.push(...page.changes.map((ch) => ch.id));
      if (!page.next_cursor) break;
      before = page.next_cursor;
    }
    expect(seen).toEqual(["c-5", "c-4", "c-3", "c-2", "c-1"]);

    // Numeric `before` cursor is also accepted
    const numRes = await req(app, "GET", "/api/v1/changes?before=3&limit=10");
    expect(numRes.status).toBe(200);
    const numPage = ListChangesOutputSchema.parse(await numRes.json());
    expect(numPage.changes.map((ch) => ch.id)).toEqual(["c-2", "c-1"]);
    expect(numPage.next_cursor).toBeUndefined();

    // Invalid cursor -> 400 INVALID_ID
    const badRes = await req(app, "GET", "/api/v1/changes?before=bad");
    expect(badRes.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badRes.json()).error.code).toBe("INVALID_ID");
  });

  it("blocks local-mode CSRF, non-JSON writes, foreign Host headers, and reverse-proxy headers while keeping token mode working", async () => {
    const clock = createFakeClock("2026-12-16T13:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-ui-sec-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await writeFile(join(uiDir, "index.html"), '<!doctype html><div id="app">ok</div>');

    const localApp = createApp({ desk, authMode: "local", uiDir });

    // --- 1. Local mode CSRF (Origin, Sec-Fetch-Site) & Content-Type ---

    // Foreign Origin + text/plain -> 403 FORBIDDEN and no task created
    const evilCsrf = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        origin: "https://evil.example",
        "content-type": "text/plain",
      },
      body: JSON.stringify({ title: "Pwned", body: "CSRF task" }),
    });
    expect(evilCsrf.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await evilCsrf.json()).error.code).toBe("FORBIDDEN");
    expect(evilCsrf.headers.get("access-control-allow-origin")).toBeNull();
    expect(await desk.tasks.listTasks({})).toHaveLength(0);

    // Origin: null -> 403 FORBIDDEN
    const nullOrigin = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        origin: "null",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Null origin", body: "Nope" }),
    });
    expect(nullOrigin.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await nullOrigin.json()).error.code).toBe("FORBIDDEN");
    expect(await desk.tasks.listTasks({})).toHaveLength(0);

    // Sec-Fetch-Site: cross-site -> 403 FORBIDDEN
    const crossSite = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Cross site", body: "Nope" }),
    });
    expect(crossSite.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await crossSite.json()).error.code).toBe("FORBIDDEN");
    expect(await desk.tasks.listTasks({})).toHaveLength(0);

    // POST JSON body with text/plain and NO Origin -> 415 INVALID_INPUT and no task created
    const wrongContentType = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        "content-type": "text/plain",
      },
      body: JSON.stringify({ title: "Wrong CT", body: "Nope" }),
    });
    expect(wrongContentType.status).toBe(415);
    expect(ErrorEnvelopeSchema.parse(await wrongContentType.json()).error.code).toBe(
      "INVALID_INPUT",
    );
    expect(await desk.tasks.listTasks({})).toHaveLength(0);

    // Loopback Origin + application/json -> 201 works
    const loopbackOriginRes = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        origin: "http://127.0.0.1:4747",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Same origin task", body: "Allowed" }),
    });
    expect(loopbackOriginRes.status).toBe(201);
    expect(loopbackOriginRes.headers.get("access-control-allow-origin")).toBeNull();

    // Vite dev Origin (localhost:5173) + application/json -> 201 works
    const viteOriginRes = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Vite dev task", body: "Allowed" }),
    });
    expect(viteOriginRes.status).toBe(201);

    // No Origin (curl / local script) + application/json -> 201 works
    const noOriginRes = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Curl task", body: "Allowed" }),
    });
    expect(noOriginRes.status).toBe(201);

    // +json media type is accepted
    const plusJsonRes = await localApp.request("/api/v1/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4747",
        "content-type": "application/merge-patch+json; charset=utf-8",
      },
      body: JSON.stringify({ title: "Plus JSON task", body: "Allowed" }),
    });
    expect(plusJsonRes.status).toBe(201);

    // Server never sends permissive CORS headers on preflight OPTIONS
    const optionsRes = await localApp.request("/api/v1/tasks", {
      method: "OPTIONS",
      headers: {
        host: "127.0.0.1:4747",
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });
    expect(optionsRes.headers.get("access-control-allow-origin")).toBeNull();

    // --- 2. Local mode Host check (DNS rebinding) ---

    for (const path of ["/api/v1/orient", "/api/v1/export", "/api/v1/health", "/"]) {
      const evilHost = await localApp.request(path, {
        method: "GET",
        headers: { host: "evil.example:4747" },
      });
      expect(evilHost.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await evilHost.json()).error.code).toBe("FORBIDDEN");
    }

    // Missing Host header in local mode -> 403 FORBIDDEN (no URL fallback)
    for (const path of ["/api/v1/orient", "/api/v1/health", "/"]) {
      const missingHost = await localApp.request(path, { method: "GET" });
      expect(missingHost.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await missingHost.json()).error.code).toBe("FORBIDDEN");
    }

    const emptyHost = await localApp.request("/api/v1/orient", {
      method: "GET",
      headers: { host: "" },
    });
    expect(emptyHost.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await emptyHost.json()).error.code).toBe("FORBIDDEN");

    const subLocalhost = await localApp.request("/api/v1/orient", {
      method: "GET",
      headers: { host: "evil.localhost:4747" },
    });
    expect(subLocalhost.status).toBe(403);

    for (const host of ["localhost:4747", "127.0.0.1:4747", "[::1]:4747"]) {
      const okRes = await localApp.request("/api/v1/orient", {
        method: "GET",
        headers: { host },
      });
      expect(okRes.status).toBe(200);
    }

    // --- 3. Local mode reverse-proxy headers check ---

    for (const header of PROXY_HEADERS) {
      const proxied = await localApp.request("/api/v1/orient", {
        method: "GET",
        headers: { host: "127.0.0.1:4747", [header]: "proxy-trace" },
      });
      expect(proxied.status).toBe(403);
      const err = ErrorEnvelopeSchema.parse(await proxied.json());
      expect(err.error.code).toBe("FORBIDDEN");
      expect(err.error.message).toContain("--require-token");
      expect(err.error.message).toContain("loredesk connect <actor> --url");
    }

    // --- 4. Token mode is unaffected by foreign Host and proxy headers ---

    const issued = await desk.actors.issueToken("agent:proxied");
    const token = issued.token ?? "";
    const tokenApp = createApp({ desk, authMode: "token", uiDir });

    const tokenHostRes = await tokenApp.request("/api/v1/orient", {
      method: "GET",
      headers: {
        host: "desk.example.com",
        "x-forwarded-for": "203.0.113.10",
        authorization: `Bearer ${token}`,
      },
    });
    expect(tokenHostRes.status).toBe(200);
    expect(OrientOutputSchema.parse(await tokenHostRes.json()).actor).toBe("agent:proxied");

    for (const [header, value] of [
      ["x-forwarded-proto", "https"],
      ["via", "1.1 proxy.example.com"],
    ] as const) {
      const withToken = await tokenApp.request("/api/v1/orient", {
        method: "GET",
        headers: {
          host: "desk.example.com",
          [header]: value,
          authorization: `Bearer ${token}`,
        },
      });
      expect(withToken.status).toBe(200);
      expect(OrientOutputSchema.parse(await withToken.json()).actor).toBe("agent:proxied");

      const withoutToken = await tokenApp.request("/api/v1/orient", {
        method: "GET",
        headers: {
          host: "desk.example.com",
          [header]: value,
        },
      });
      expect(withoutToken.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await withoutToken.json()).error.code).toBe("UNAUTHORIZED");
    }
  });

  it("rejects HTTP/1.0 requests without Host on a real loopback server while allowing Host-bearing HTTP/1.0, HTTP/1.1, static UI, and MCP", async () => {
    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-ui-socket-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await writeFile(join(uiDir, "index.html"), '<!doctype html><div id="app">loopback</div>');

    const running = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      uiDir,
      writeDiscovery: false,
    });
    cleanups.push(() => running.close());

    // Raw HTTP/1.0 without Host -> 403 FORBIDDEN
    const noHostRes = await sendRawHttpRequest(
      "127.0.0.1",
      running.port,
      "GET /api/v1/orient HTTP/1.0\r\n\r\n",
    );
    expect(noHostRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(JSON.parse(noHostRes.body)).error.code).toBe("FORBIDDEN");

    // Raw HTTP/1.0 with loopback Host -> 200
    const withHostRes = await sendRawHttpRequest(
      "127.0.0.1",
      running.port,
      "GET /api/v1/orient HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n",
    );
    expect(withHostRes.status).toBe(200);
    expect(OrientOutputSchema.parse(JSON.parse(withHostRes.body)).actor).toBe("human:local");

    // Local UI static "/" works over HTTP/1.1 with Host
    const uiRes = await fetch(`${running.url}/`);
    expect(uiRes.status).toBe(200);
    expect(await uiRes.text()).toContain('<div id="app">loopback</div>');

    // curl-style HTTP/1.1 (Host present, no Origin) works
    const curlStyleRes = await fetch(`${running.url}/api/v1/orient`);
    expect(curlStyleRes.status).toBe(200);
    expect(OrientOutputSchema.parse(await curlStyleRes.json()).actor).toBe("human:local");

    // MCP Streamable HTTP works with Host
    const mcpRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
  });

  it("handles POST /api/v1/sleeps with role enforcement, validation, and concurrency errors", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    // 1. Non-sleeper gets 403 NOT_SLEEPER
    const nonSleeperRes = await req(app, "POST", "/api/v1/sleeps", {
      actor: "agent:regular",
      body: {},
    });
    expect(nonSleeperRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await nonSleeperRes.json()).error.code).toBe("NOT_SLEEPER");

    // 2. Grant sleeper role; empty desk returns 409 NOTHING_TO_DO
    await desk.actors.grantRole("agent:night", "sleeper");
    const emptyRes = await req(app, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
    });
    expect(emptyRes.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(await emptyRes.json()).error.code).toBe("NOTHING_TO_DO");

    // 3. Invalid input returns 400 INVALID_INPUT
    const badLeaseRes = await req(app, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: { lease_seconds: 10 },
    });
    expect(badLeaseRes.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badLeaseRes.json()).error.code).toBe("INVALID_INPUT");

    const badMaxRes = await req(app, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: { max_candidates: 0 },
    });
    expect(badMaxRes.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badMaxRes.json()).error.code).toBe("INVALID_INPUT");

    // 4. Write a concept -> POST /api/v1/sleeps returns 201 with valid dream packet
    await desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "10% discount cap.",
    });

    const okRes = await req(app, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: { lease_seconds: 900, max_candidates: 15 },
    });
    expect(okRes.status).toBe(201);
    const parsed = SleepBeginOutputSchema.parse(await okRes.json());
    expect(parsed.sleep_id).toBe(1);
    expect(parsed.since_change).toBe("c-0");
    expect(parsed.packet.changed.map((c) => c.id)).toEqual(["company/pricing"]);
    expect(parsed.limits).toEqual({ max_ops: 200, protect: "human" });
    expect(parsed.reads_scratch).toBe(false);

    // 5. Concurrent call returns 409 SLEEP_RUNNING
    const conflictRes = await req(app, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: {},
    });
    expect(conflictRes.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(await conflictRes.json()).error.code).toBe("SLEEP_RUNNING");

    // 6. Token mode: requires valid Bearer token for sleeper
    clock.advance(900_000); // expire lease so next begin can succeed
    const tokenApp = createApp({ desk, authMode: "token" });
    const unauthRes = await req(tokenApp, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: {},
    });
    expect(unauthRes.status).toBe(401);

    const nightToken = (await desk.actors.issueToken("agent:night")).token ?? "";
    const tokenOkRes = await req(tokenApp, "POST", "/api/v1/sleeps", {
      token: nightToken,
      body: {},
    });
    expect(tokenOkRes.status).toBe(201);
    const tokenBegun = SleepBeginOutputSchema.parse(await tokenOkRes.json());
    expect(tokenBegun.sleep_id).toBe(2);

    // 7. PATCH /api/v1/sleeps/{id}: apply ops, reject invalid bodies/ids, enforce ownership, commit, and SLEEP_NOT_RUNNING
    const badIdRes = await req(app, "PATCH", "/api/v1/sleeps/abc", {
      actor: "agent:night",
      body: { ops: [] },
    });
    expect(badIdRes.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badIdRes.json()).error.code).toBe("INVALID_ID");

    const badBodyRes = await req(app, "PATCH", `/api/v1/sleeps/${tokenBegun.sleep_id}`, {
      actor: "agent:night",
      body: {},
    });
    expect(badBodyRes.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badBodyRes.json()).error.code).toBe("INVALID_INPUT");

    const unknownSleepRes = await req(app, "PATCH", "/api/v1/sleeps/999", {
      actor: "agent:night",
      body: { ops: [] },
    });
    expect(unknownSleepRes.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await unknownSleepRes.json()).error.code).toBe("NOT_FOUND");

    await desk.actors.grantRole("agent:other-sleeper", "sleeper");
    const forbiddenRes = await req(app, "PATCH", `/api/v1/sleeps/${tokenBegun.sleep_id}`, {
      actor: "agent:other-sleeper",
      body: { ops: [] },
    });
    expect(forbiddenRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await forbiddenRes.json()).error.code).toBe("FORBIDDEN");

    const applyRes = await req(tokenApp, "PATCH", `/api/v1/sleeps/${tokenBegun.sleep_id}`, {
      token: nightToken,
      body: {
        ops: [
          {
            op: "rewrite",
            id: "company/pricing",
            expected_version: 1,
            body: "10% discount cap, refined via REST sleep.",
            why: "clarify cap",
          },
        ],
      },
    });
    expect(applyRes.status).toBe(200);
    expect(SleepApplyOutputSchema.parse(await applyRes.json())).toEqual({
      staged: 1,
      rejected: [],
      ops_left: 199,
    });

    const endRes = await req(tokenApp, "PATCH", `/api/v1/sleeps/${tokenBegun.sleep_id}`, {
      token: nightToken,
      body: { end: { commit: true, summary: "REST sleep commit" } },
    });
    expect(endRes.status).toBe(200);
    const ended = SleepEndOutputSchema.parse(await endRes.json());
    expect(ended).toMatchObject({
      state: "committed",
      report_id: "sleep/2026-12-16",
      applied: 1,
      conflicts: [],
    });

    const afterCommitRes = await req(tokenApp, "PATCH", `/api/v1/sleeps/${tokenBegun.sleep_id}`, {
      token: nightToken,
      body: { ops: [] },
    });
    expect(afterCommitRes.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(await afterCommitRes.json()).error.code).toBe(
      "SLEEP_NOT_RUNNING",
    );

    // 8. Non-admin agents cannot grant roles or create actors over REST (403 on POST /api/v1/actors, 404/405 on nonexistent role routes)
    for (const [method, path] of [
      ["POST", "/api/v1/actors/agent:evil/roles"],
      ["PUT", "/api/v1/actors/agent:evil/roles"],
      ["PATCH", "/api/v1/actors/agent:evil/roles"],
      ["PUT", "/api/v1/actors"],
      ["PATCH", "/api/v1/actors"],
    ] as const) {
      const res = await req(app, method, path, {
        actor: "agent:night",
        body: { id: "agent:evil", role: "sleeper", roles: ["sleeper"] },
      });
      expect([404, 405]).toContain(res.status);
    }
    const agentCreateRes = await req(app, "POST", "/api/v1/actors", {
      actor: "agent:night",
      body: { id: "agent:evil", role: "sleeper" },
    });
    expect(agentCreateRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await agentCreateRes.json()).error.code).toBe("FORBIDDEN");
    expect(await desk.actors.hasRole("agent:evil", "sleeper")).toBe(false);
  });

  it("supports opt-in scratchpad promotion over REST (default off -> SCRATCH_NOT_ENABLED; readsScratch=true -> scratch_candidates + promote)", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");

    // 1. Default desk (readsScratch off)
    const deskOff = createDesk({ storage: await openDatabase({ path: ":memory:", clock }), clock });
    cleanups.push(() => deskOff.close());
    await deskOff.actors.grantRole("agent:night", "sleeper");
    await deskOff.changes.write("agent:worker", { id: "kb/a", type: "Note", body: "A" });
    await deskOff.scratch.scratch("agent:worker", {
      op: "set",
      key: "memo",
      value: "Private note",
    });
    const appOff = createApp({ desk: deskOff });

    const offBeginRes = await req(appOff, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: {},
    });
    expect(offBeginRes.status).toBe(201);
    const offBegun = SleepBeginOutputSchema.parse(await offBeginRes.json());
    expect(offBegun.reads_scratch).toBe(false);
    expect("scratch_candidates" in offBegun.packet).toBe(false);

    const offApplyRes = await req(appOff, "PATCH", `/api/v1/sleeps/${offBegun.sleep_id}`, {
      actor: "agent:night",
      body: {
        ops: [
          {
            op: "promote",
            scratch_ref: "scr_v1_fake",
            id: "kb/promoted",
            why: "should be rejected",
          },
        ],
      },
    });
    expect(offApplyRes.status).toBe(200);
    const offApplied = SleepApplyOutputSchema.parse(await offApplyRes.json());
    expect(offApplied.staged).toBe(0);
    expect(offApplied.rejected).toEqual([
      { index: 0, code: "SCRATCH_NOT_ENABLED", message: expect.any(String) },
    ]);

    // 2. Opt-in desk (readsScratch: true)
    const deskOn = createDesk({
      storage: await openDatabase({ path: ":memory:", clock }),
      clock,
      sleep: { readsScratch: true },
    });
    cleanups.push(() => deskOn.close());
    await deskOn.actors.grantRole("agent:night", "sleeper");
    await deskOn.scratch.scratch("agent:worker", {
      op: "set",
      key: "retry-guide",
      value: "Back off exponentially starting at 1s.",
    });
    const appOn = createApp({ desk: deskOn });

    const onBeginRes = await req(appOn, "POST", "/api/v1/sleeps", {
      actor: "agent:night",
      body: {},
    });
    expect(onBeginRes.status).toBe(201);
    const onBegun = SleepBeginOutputSchema.parse(await onBeginRes.json());
    expect(onBegun.reads_scratch).toBe(true);
    expect(onBegun.packet.scratch_candidates).toHaveLength(1);
    const cand = onBegun.packet.scratch_candidates?.[0];
    if (!cand) throw new Error("Expected scratch candidate");
    expect(cand).toMatchObject({
      actor: "agent:worker",
      scope: "agent",
      key: "retry-guide",
      value: "Back off exponentially starting at 1s.",
    });

    const onApplyRes = await req(appOn, "PATCH", `/api/v1/sleeps/${onBegun.sleep_id}`, {
      actor: "agent:night",
      body: {
        ops: [
          {
            op: "promote",
            scratch_ref: cand.ref,
            id: "guides/retry",
            title: "Retry Guide",
            tags: ["ops"],
            why: "Promote durable worker note",
          },
        ],
      },
    });
    expect(onApplyRes.status).toBe(200);
    expect(SleepApplyOutputSchema.parse(await onApplyRes.json())).toEqual({
      staged: 1,
      rejected: [],
      ops_left: 199,
    });

    const onEndRes = await req(appOn, "PATCH", `/api/v1/sleeps/${onBegun.sleep_id}`, {
      actor: "agent:night",
      body: { end: { commit: true, summary: "Promoted retry guide" } },
    });
    expect(onEndRes.status).toBe(200);
    const onEnded = SleepEndOutputSchema.parse(await onEndRes.json());
    expect(onEnded).toMatchObject({
      state: "committed",
      applied: 1,
      conflicts: [],
    });

    const conceptRes = await req(appOn, "GET", "/api/v1/concepts/guides/retry", {
      actor: "agent:night",
    });
    expect(conceptRes.status).toBe(200);
    expect(await conceptRes.json()).toMatchObject({
      id: "guides/retry",
      status: "draft",
      title: "Retry Guide",
      body: "Back off exponentially starting at 1s.",
      author: "agent:worker",
      version: 1,
    });
  });

  it("supports updating and clearing remind_at and recur via PATCH /api/v1/tasks/{id}", async () => {
    const clock = createFakeClock("2026-12-17T08:00:00.000Z");
    const desk = createDesk({ storage: await openDatabase({ path: ":memory:" }), clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    const createRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "human:patryk",
      body: {
        title: "REST recurring reminder",
        body: "Check billing",
        due: "2026-12-17",
        remind_at: "2026-12-17T10:00:00+01:00",
        recur: "FREQ=DAILY",
      },
    });
    expect(createRes.status).toBe(201);
    const created = TaskCreateOutputSchema.parse(await createRes.json());

    const patchRes = await req(app, "PATCH", `/api/v1/tasks/${created.id}`, {
      actor: "human:patryk",
      body: {
        remind_at: "2026-12-17T05:00:00-05:00",
        recur: "FREQ=MONTHLY;BYMONTHDAY=17",
      },
    });
    expect(patchRes.status).toBe(200);
    expect(TaskUpdateOutputSchema.parse(await patchRes.json())).toEqual({
      id: created.id,
      state: "open",
    });

    const getRes1 = await req(app, "GET", `/api/v1/concepts/${created.id}`, {
      actor: "human:patryk",
    });
    expect(getRes1.status).toBe(200);
    const concept1 = ConceptSchema.parse(await getRes1.json());
    expect(concept1.task?.remind_at).toBe("2026-12-17T05:00:00-05:00");
    expect(concept1.task?.recur).toBe("FREQ=MONTHLY;BYMONTHDAY=17");

    // Validation error returns 400 INVALID_INPUT
    const badRes = await req(app, "PATCH", `/api/v1/tasks/${created.id}`, {
      actor: "human:patryk",
      body: { remind_at: "not-a-timestamp" },
    });
    expect(badRes.status).toBe(400);
    const badErr = ErrorEnvelopeSchema.parse(await badRes.json());
    expect(badErr.error.code).toBe("INVALID_INPUT");

    // Reject due on PATCH /api/v1/tasks/{id} with 400 INVALID_INPUT (both string and null)
    for (const badBody of [
      { due: "2026-12-25" },
      { due: null },
      { due: "2026-12-25", comment: "should not apply" },
    ]) {
      const dueRes = await req(app, "PATCH", `/api/v1/tasks/${created.id}`, {
        actor: "human:patryk",
        body: badBody,
      });
      expect(dueRes.status).toBe(400);
      const dueErr = ErrorEnvelopeSchema.parse(await dueRes.json());
      expect(dueErr.error.code).toBe("INVALID_INPUT");
    }
    const afterDueReject = ConceptSchema.parse(
      await (
        await req(app, "GET", `/api/v1/concepts/${created.id}`, { actor: "human:patryk" })
      ).json(),
    );
    expect(afterDueReject.task?.due).toBe("2026-12-17");

    // Clear remind_at and recur with null
    const clearRes = await req(app, "PATCH", `/api/v1/tasks/${created.id}`, {
      actor: "human:patryk",
      body: { remind_at: null, recur: null },
    });
    expect(clearRes.status).toBe(200);

    const getRes2 = await req(app, "GET", `/api/v1/concepts/${created.id}`, {
      actor: "human:patryk",
    });
    const concept2 = ConceptSchema.parse(await getRes2.json());
    expect(concept2.task?.remind_at).toBeUndefined();
    expect(concept2.task?.recur).toBeUndefined();
  });

  it("exposes GET /api/v1/acl and actors.acl per D7 (agent sees own rules, human sees all; read-only over REST)", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const owner = await desk.actors.addActor("human:owner", { withToken: true });
    const shopper = await desk.actors.addActor("agent:shopper", { withToken: true });
    const reader = await desk.actors.addActor("agent:reader", { withToken: true });
    const unrestricted = await desk.actors.addActor("agent:unrestricted", { withToken: true });

    await desk.acl.set("agent:shopper", "", "none");
    await desk.acl.set("agent:shopper", "home/shopping/", "write");
    await desk.acl.set("agent:reader", "finance/", "read");
    await desk.acl.set("human:owner", "archive/", "read");

    const tokenApp = createApp({ desk, authMode: "token", uiDir: false });

    // Unauthenticated GET /api/v1/acl in token mode -> 401 UNAUTHORIZED
    const unauthRes = await tokenApp.request("/api/v1/acl");
    expect(unauthRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await unauthRes.json()).error.code).toBe("UNAUTHORIZED");

    // Agent sees only its own rules on GET /api/v1/acl and GET /api/v1/actors
    const shopperAcl = AclListOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/acl", {
          headers: { authorization: `Bearer ${shopper.token}` },
        })
      ).json(),
    );
    expect(shopperAcl).toEqual({
      rules: [
        { actor: "agent:shopper", prefix: "", access: "none" },
        { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
      ],
    });

    const shopperActors = ListActorsOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/actors", {
          headers: { authorization: `Bearer ${shopper.token}` },
        })
      ).json(),
    );
    expect(shopperActors.acl).toEqual(shopperAcl.rules);

    // Agent with no rules sees empty []
    const unresAcl = AclListOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/acl", {
          headers: { authorization: `Bearer ${unrestricted.token}` },
        })
      ).json(),
    );
    expect(unresAcl).toEqual({ rules: [] });

    // Other agent sees only its own rules
    const readerAcl = AclListOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/acl", {
          headers: { authorization: `Bearer ${reader.token}` },
        })
      ).json(),
    );
    expect(readerAcl).toEqual({
      rules: [{ actor: "agent:reader", prefix: "finance/", access: "read" }],
    });

    // Human sees all rules across all actors on both GET /api/v1/acl and GET /api/v1/actors
    const ownerAcl = AclListOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/acl", {
          headers: { authorization: `Bearer ${owner.token}` },
        })
      ).json(),
    );
    expect(ownerAcl).toEqual({
      rules: [
        { actor: "agent:reader", prefix: "finance/", access: "read" },
        { actor: "agent:shopper", prefix: "", access: "none" },
        { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
        { actor: "human:owner", prefix: "archive/", access: "read" },
      ],
    });

    const ownerActors = ListActorsOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/actors", {
          headers: { authorization: `Bearer ${owner.token}` },
        })
      ).json(),
    );
    expect(ownerActors.acl).toEqual(ownerAcl.rules);

    // Non-admin agents cannot mutate ACL over REST (403 FORBIDDEN); unsupported methods return 404
    const agentPostAcl = await tokenApp.request("/api/v1/acl", {
      method: "POST",
      headers: {
        authorization: `Bearer ${shopper.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ actor: "agent:reader", prefix: "finance/", access: "none" }),
    });
    expect(agentPostAcl.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await agentPostAcl.json()).error.code).toBe("FORBIDDEN");

    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const res = await tokenApp.request("/api/v1/acl", {
        method,
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ actor: "agent:reader", prefix: "", access: "none" }),
      });
      expect(res.status, `${method} /api/v1/acl`).toBe(404);
    }
  });

  it("returns waiting_on with blockers in GET /api/v1/orient matching OrientOutputSchema (Issue #10)", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    const quoteRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "agent:sales",
      body: {
        title: "Draft quote",
        body: "Draft ACME quote.",
        assignee: "agent:sales",
        priority: 1,
      },
    });
    expect(quoteRes.status).toBe(201);
    const quote = TaskCreateOutputSchema.parse(await quoteRes.json());

    const claimQuote = await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "agent:sales",
      body: { id: quote.id },
    });
    expect(claimQuote.status).toBe(200);

    const askRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "agent:sales",
      body: {
        title: "Approve discount?",
        body: "Please approve 12%.",
        assignee: "human:patryk",
        blocks: quote.id,
      },
    });
    expect(askRes.status).toBe(201);
    const ask = TaskCreateOutputSchema.parse(await askRes.json());

    const orientRes1 = await req(app, "GET", "/api/v1/orient", { actor: "agent:sales" });
    expect(orientRes1.status).toBe(200);
    const orient1 = OrientOutputSchema.parse(await orientRes1.json());
    expect(orient1.my_open_tasks).toEqual([]);
    expect(orient1.waiting_on).toEqual([
      {
        id: quote.id,
        title: "Draft quote",
        state: "blocked",
        kind: "task",
        priority: 1,
        ready: true,
        blockers: [
          {
            id: ask.id,
            title: "Approve discount?",
            state: "open",
            assignee: "human:patryk",
          },
        ],
      },
    ]);

    await req(app, "POST", "/api/v1/tasks/claim", {
      actor: "human:patryk",
      body: { id: ask.id },
    });
    const orientRes2 = await req(app, "GET", "/api/v1/orient", { actor: "agent:sales" });
    expect(orientRes2.status).toBe(200);
    const orient2 = OrientOutputSchema.parse(await orientRes2.json());
    expect(orient2.waiting_on[0]?.blockers).toEqual([
      {
        id: ask.id,
        title: "Approve discount?",
        state: "claimed",
        assignee: "human:patryk",
        claimed_by: "human:patryk",
      },
    ]);

    await req(app, "PATCH", `/api/v1/tasks/${ask.id}`, {
      actor: "human:patryk",
      body: { state: "done", result: "Approved." },
    });
    const orientRes3 = await req(app, "GET", "/api/v1/orient", { actor: "agent:sales" });
    expect(orientRes3.status).toBe(200);
    const orient3 = OrientOutputSchema.parse(await orientRes3.json());
    expect(orient3.waiting_on).toEqual([]);
    expect(orient3.my_open_tasks.map((t) => t.id)).toEqual([quote.id]);
  });

  it("returns orient getting_started on empty/partial desks, omits it on mature desks, and exposes it in OpenAPI + createLoredeskClient (Issue #153)", async () => {
    const clock = createFakeClock("2026-12-19T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    // OpenAPI OrientOutput schema includes optional getting_started
    const openapiRes = await req(app, "GET", "/api/v1/openapi.json", { actor: "human:local" });
    expect(openapiRes.status).toBe(200);
    const openapi = (await openapiRes.json()) as {
      components: { schemas: { OrientOutput: { properties: Record<string, unknown> } } };
    };
    expect(openapi.components.schemas.OrientOutput.properties).toHaveProperty("getting_started");

    // 1. Empty desk -> connect_agent
    const client = createLoredeskClient({
      baseUrl: "http://127.0.0.1",
      headers: { [ACTOR_HEADER]: "human:local", host: "127.0.0.1" },
      fetch: (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return Promise.resolve(app.request(url, init));
      },
    });
    const emptyOrient = OrientOutputSchema.parse(await client.orient());
    expect(emptyOrient.getting_started).toEqual({
      connected_agents: 0,
      connected_agent_ids: [],
      imported_docs: 0,
      total_concepts: 0,
      open_blockers: 0,
      steps: { connect_agent: false, import_docs: false },
      next_step: {
        id: "connect_agent",
        label: "Connect local AI agents",
        command: "npx loredesk connect",
        hint: "Auto-detects Claude Code, Cursor, Codex, and Gemini CLI.",
      },
    });

    // 2A. Partial desk: agent connected, 0 docs -> import_docs
    await desk.actors.addActor("agent:claude-code", { name: "Claude Code" });
    const agentOnlyOrient = OrientOutputSchema.parse(await client.orient());
    expect(agentOnlyOrient.getting_started).toEqual({
      connected_agents: 1,
      connected_agent_ids: ["agent:claude-code"],
      imported_docs: 0,
      total_concepts: 0,
      open_blockers: 0,
      steps: { connect_agent: true, import_docs: false },
      next_step: {
        id: "import_docs",
        label: "Import existing docs or repo rules",
        command: "npx loredesk import --from markdown ./docs",
        hint: "Import Markdown docs, CLAUDE.md (--from agents-md), or GitHub issues, or call write_concept.",
      },
    });

    // 3. Mature desk: agent + concept -> getting_started omitted completely
    await req(app, "PUT", "/api/v1/concepts/docs/welcome", {
      actor: "human:local",
      body: {
        type: "Guide",
        title: "Welcome",
        body: "First concept.",
      },
    });
    const matureRes = await req(app, "GET", "/api/v1/orient", { actor: "human:local" });
    expect(matureRes.status).toBe(200);
    const matureRaw = (await matureRes.json()) as Record<string, unknown>;
    expect("getting_started" in matureRaw).toBe(false);
    expect(OrientOutputSchema.parse(matureRaw).getting_started).toBeUndefined();

    // 2B. Separate desk with docs only (0 agents) -> connect_agent with total_concepts > 0
    const storage2 = await openDatabase({ path: ":memory:", clock });
    const desk2 = createDesk({ storage: storage2, clock });
    cleanups.push(() => desk2.close());
    const app2 = createApp({ desk: desk2 });
    await req(app2, "PUT", "/api/v1/concepts/guides/setup", {
      actor: "human:local",
      body: {
        type: "Guide",
        title: "Setup",
        body: "Imported guide.",
        extra: { provenance: { source: "markdown", imported_at: "2026-12-19T12:00:00.000Z" } },
      },
    });
    const docsOnlyRes = await req(app2, "GET", "/api/v1/orient", { actor: "human:local" });
    expect(docsOnlyRes.status).toBe(200);
    const docsOnlyOrient = OrientOutputSchema.parse(await docsOnlyRes.json());
    expect(docsOnlyOrient.getting_started?.connected_agents).toBe(0);
    expect(docsOnlyOrient.getting_started?.total_concepts).toBe(1);
    expect(docsOnlyOrient.getting_started?.imported_docs).toBe(1);
    expect(docsOnlyOrient.getting_started?.steps).toEqual({
      connect_agent: false,
      import_docs: true,
    });
    expect(docsOnlyOrient.getting_started?.next_step.id).toBe("connect_agent");
  });

  it("exposes stale, needs_confirmation, verified_at cues in REST search & orient and enforces ACL (Issue #156)", async () => {
    const clock = createFakeClock("2026-09-01T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:notes", { name: "Notes Bot" });
    const scopedActor = await desk.actors.addActor("agent:scoped", {
      name: "Scoped Bot",
      withToken: true,
    });
    await desk.acl.set("agent:scoped", "", "none");
    await desk.acl.set("agent:scoped", "pub/", "read");

    await desk.changes.write("agent:notes", {
      id: "pub/old-sla-note",
      type: "Note",
      title: "Support SLA target",
      description: "Legacy support SLA target note",
      body: "Support SLA target is 72 hours for standard tickets.",
    });

    clock.set("2026-12-01T10:00:00.000Z");
    await desk.changes.write("human:owner", {
      id: "pub/new-sla-decision",
      type: "Decision",
      title: "Support SLA decision",
      description: "Approved support SLA target",
      body: "Support SLA target is 4 hours for enterprise and 24 hours for standard tickets.",
    });
    await desk.changes.write("human:owner", {
      id: "secret/sla-internal",
      type: "Decision",
      title: "Internal SLA escalation",
      body: "Hidden SLA escalation referencing [Old SLA](../pub/old-sla-note.md).",
    });

    const app = createApp({ desk, authMode: "token" });

    // REST search validates against SearchOutputSchema, orders verified recent decision #1, and enforces ACL
    const searchRes = await req(app, "GET", "/api/v1/search?q=support+sla+target", {
      token: scopedActor.token as string,
    });
    expect(searchRes.status).toBe(200);
    const searchOut = SearchOutputSchema.parse(await searchRes.json());
    expect(searchOut.hits.map((h) => h.id)).toEqual(["pub/new-sla-decision", "pub/old-sla-note"]);
    expect(searchOut.hits[0]?.stale).toBe(false);
    expect(searchOut.hits[0]?.needs_confirmation).toBe(false);
    expect(searchOut.hits[0]?.verified_at).toBe("2026-12-01T10:00:00.000Z");
    expect(searchOut.hits[1]?.stale).toBe(true);
    expect(searchOut.hits[1]?.needs_confirmation).toBe(true);
    expect(searchOut.hits[1]?.verified_at).toBeUndefined();

    // REST orient validates against OrientOutputSchema, returns key_concepts with cues, and enforces ACL
    const orientRes = await req(app, "GET", "/api/v1/orient", {
      token: scopedActor.token as string,
    });
    expect(orientRes.status).toBe(200);
    const orientOut = OrientOutputSchema.parse(await orientRes.json());
    expect(orientOut.key_concepts?.map((k) => k.id)).toEqual([
      "pub/new-sla-decision",
      "pub/old-sla-note",
    ]);
    expect(orientOut.key_concepts?.[0]?.stale).toBe(false);
    expect(orientOut.key_concepts?.[0]?.needs_confirmation).toBe(false);
    expect(orientOut.key_concepts?.[0]?.verified_at).toBe("2026-12-01T10:00:00.000Z");
    expect(orientOut.key_concepts?.[1]?.stale).toBe(true);
    expect(orientOut.key_concepts?.[1]?.needs_confirmation).toBe(true);
    expect(orientOut.key_concepts?.[1]?.verified_at).toBeUndefined();
  });

  it("enforces full REST lifecycle and security invariants for task closure proposals & human completion (Issue #184)", async () => {
    const clock = createFakeClock("2026-12-21T14:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const owner = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
    const otherHuman = await desk.actors.addActor("human:other", {
      name: "Other",
      withToken: true,
    });
    const agent = await desk.actors.addActor("agent:coder", { name: "Coder", withToken: true });

    const ownerToken = owner.token as string;
    const otherHumanToken = otherHuman.token as string;
    const agentToken = agent.token as string;

    const t1 = await desk.tasks.taskCreate("agent:coder", {
      title: "Approve release notes",
      body: "Check changelog",
      assignee: "human:owner",
    });
    const t2 = await desk.tasks.taskCreate("agent:coder", {
      title: "Verify vault docs",
      body: "Check vault docs",
      assignee: "human:owner",
    });
    const t3 = await desk.tasks.taskCreate("agent:coder", {
      title: "Direct close task",
      body: "Human closes directly",
      assignee: "human:owner",
    });

    const app = createApp({ desk, authMode: "public-read" });

    // 1. Agent proposes closure on t1 and t2
    const proposeRes = await req(app, "POST", `/api/v1/tasks/${t1.id}/propose-closure`, {
      token: agentToken,
      body: { result: "Release notes drafted", comment: "Ready to tag" },
    });
    expect(proposeRes.status).toBe(200);
    const proposed = TaskProposeDoneOutputSchema.parse(await proposeRes.json());
    expect(proposed.state).toBe("open");
    expect(proposed.proposed_closure.result).toBe("Release notes drafted");
    expect(proposed.cli_hint).toBe(`loredesk task approve ${t1.id}`);
    expect(proposed.ui_url).toContain(`/tasks?selected=${t1.id}`);

    await req(app, "POST", `/api/v1/tasks/${t2.id}/propose-closure`, {
      token: agentToken,
      body: { result: "Vault docs checked" },
    });

    // 2. GET /api/v1/tasks/{id}/proposal & GET /api/v1/tasks?has_proposal=true
    const getPropRes = await req(app, "GET", `/api/v1/tasks/${t1.id}/proposal`, {
      token: ownerToken,
    });
    expect(getPropRes.status).toBe(200);
    const getProp = TaskProposalResponseSchema.parse(await getPropRes.json());
    expect(getProp.proposed_closure?.result).toBe("Release notes drafted");

    const listPropRes = await req(app, "GET", "/api/v1/tasks?has_proposal=true", {
      token: ownerToken,
    });
    expect(listPropRes.status).toBe(200);
    const listProp = ListTasksOutputSchema.parse(await listPropRes.json());
    expect(listProp.tasks.map((t) => t.id).sort()).toEqual([t1.id, t2.id].sort());

    // 3. Anonymous callers in public-read mode: denied on proposal + writes, redacted on reads
    const anonGetProp = await req(app, "GET", `/api/v1/tasks/${t1.id}/proposal`);
    expect(anonGetProp.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonGetProp.json()).error.code).toBe("PUBLIC_READ_ONLY");

    for (const suffix of ["propose-closure", "approve-closure", "dismiss-closure", "done"]) {
      const anonWrite = await req(app, "POST", `/api/v1/tasks/${t1.id}/${suffix}`, {
        body: { result: "anon" },
      });
      expect(anonWrite.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await anonWrite.json()).error.code).toBe("PUBLIC_READ_ONLY");
    }

    const anonHasProp = await req(app, "GET", "/api/v1/tasks?has_proposal=true");
    expect(anonHasProp.status).toBe(200);
    expect(ListTasksOutputSchema.parse(await anonHasProp.json()).tasks).toEqual([]);

    const anonConcept = await req(app, "GET", `/api/v1/concepts/${t1.id}`);
    expect(anonConcept.status).toBe(200);
    expect(ConceptSchema.parse(await anonConcept.json()).task?.proposed_closure).toBeUndefined();

    // 4. Security negative: agent token rejected with 403 NOT_ASSIGNED_TO_YOU on approve/dismiss/done
    for (const suffix of ["approve-closure", "dismiss-closure", "done"]) {
      const agentRes = await req(app, "POST", `/api/v1/tasks/${t1.id}/${suffix}`, {
        token: agentToken,
        body: {},
      });
      expect(agentRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await agentRes.json()).error.code).toBe(
        "NOT_ASSIGNED_TO_YOU",
      );
    }

    // 5. Security negative: cross-human rejected with 403 NOT_ASSIGNED_TO_YOU
    for (const suffix of ["approve-closure", "dismiss-closure", "done"]) {
      const crossRes = await req(app, "POST", `/api/v1/tasks/${t1.id}/${suffix}`, {
        token: otherHumanToken,
        body: {},
      });
      expect(crossRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await crossRes.json()).error.code).toBe(
        "NOT_ASSIGNED_TO_YOU",
      );
    }

    // 6. No pending proposal -> 409 INVALID_TRANSITION
    for (const suffix of ["approve-closure", "dismiss-closure"]) {
      const noPropRes = await req(app, "POST", `/api/v1/tasks/${t3.id}/${suffix}`, {
        token: ownerToken,
        body: {},
      });
      expect(noPropRes.status).toBe(409);
      expect(ErrorEnvelopeSchema.parse(await noPropRes.json()).error.code).toBe(
        "INVALID_TRANSITION",
      );
    }

    // 7. Human approves t1 with edited result & comment (also works with empty body on t2 later)
    const approveRes = await req(app, "POST", `/api/v1/tasks/${t1.id}/approve-closure`, {
      token: ownerToken,
      body: { result: "Edited release notes approved", comment: "Ship it" },
    });
    expect(approveRes.status).toBe(200);
    const approved = TaskApproveClosureOutputSchema.parse(await approveRes.json());
    expect(approved).toMatchObject({
      id: t1.id,
      state: "done",
      result: "Edited release notes approved",
      comment: "Ship it",
      approved_by: "human:owner",
      proposed_by: "agent:coder",
    });

    // 8. Already closed -> 409 INVALID_TRANSITION
    for (const suffix of ["propose-closure", "approve-closure", "dismiss-closure", "done"]) {
      const closedRes = await req(app, "POST", `/api/v1/tasks/${t1.id}/${suffix}`, {
        token: suffix === "propose-closure" ? agentToken : ownerToken,
        body: { result: "too late" },
      });
      expect(closedRes.status).toBe(409);
      expect(ErrorEnvelopeSchema.parse(await closedRes.json()).error.code).toBe(
        "INVALID_TRANSITION",
      );
    }

    // 9. Human dismisses t2 with reason -> stays open
    const dismissRes = await req(app, "POST", `/api/v1/tasks/${t2.id}/dismiss-closure`, {
      token: ownerToken,
      body: { reason: "Needs screenshot" },
    });
    expect(dismissRes.status).toBe(200);
    const dismissed = TaskDismissClosureOutputSchema.parse(await dismissRes.json());
    expect(dismissed).toMatchObject({
      id: t2.id,
      state: "open",
      dismissed_by: "human:owner",
      proposed_by: "agent:coder",
    });

    // 10. Human completes t3 directly with /done (empty body -> default "Done")
    const doneRes = await req(app, "POST", `/api/v1/tasks/${t3.id}/done`, {
      token: ownerToken,
    });
    expect(doneRes.status).toBe(200);
    const completed = TaskCompleteHumanOutputSchema.parse(await doneRes.json());
    expect(completed).toMatchObject({
      id: t3.id,
      state: "done",
      result: "Done",
      completed_by: "human:owner",
    });

    // 11. CSRF cross-origin protection in local mode rejects foreign Origin with 403
    const localApp = createApp({ desk, authMode: "local" });
    for (const suffix of ["propose-closure", "approve-closure", "dismiss-closure", "done"]) {
      const csrfRes = await req(localApp, "POST", `/api/v1/tasks/${t2.id}/${suffix}`, {
        actor: "human:owner",
        headers: { origin: "https://evil.example" },
        body: { result: "csrf" },
      });
      expect(csrfRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await csrfRes.json()).error.code).toBe("FORBIDDEN");
    }
  });

  it("supports Issue #191 history line stats, change concepts (ACL-safe), and revert expected_version 409 CONFLICT", async () => {
    const clock = createFakeClock("2026-12-21T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk });

    await desk.changes.write("human:patryk", {
      id: "architecture/local-vault",
      type: "Doc",
      body: "line 1\nline 2",
      extra: { verified_by: "human:patryk" },
      log: "initial spec",
    });
    await desk.changes.write("agent:coder", {
      id: "architecture/local-vault",
      type: "Doc",
      body: "line 1\nline 2 revised\nline 3",
      expected_version: 1,
      log: "coder update",
    });

    // 1. history returns additions, deletions, and verified_by
    const histHttp = await req(
      app,
      "GET",
      "/api/v1/concepts/architecture/local-vault?view=history",
      {
        actor: "human:patryk",
      },
    );
    expect(histHttp.status).toBe(200);
    const historyRes = ConceptHistoryOutputSchema.parse(await histHttp.json());
    expect(historyRes.revisions).toHaveLength(2);
    expect(historyRes.revisions[0]).toMatchObject({
      version: 2,
      actor: "agent:coder",
      additions: 2,
      deletions: 1,
    });
    expect(historyRes.revisions[1]).toMatchObject({
      version: 1,
      actor: "human:patryk",
      additions: 2,
      deletions: 0,
      verified_by: "human:patryk",
    });

    // 2. changes returns touched concepts
    const changesHttp = await req(app, "GET", "/api/v1/changes?limit=10", {
      actor: "human:patryk",
    });
    expect(changesHttp.status).toBe(200);
    const changesRes = ListChangesOutputSchema.parse(await changesHttp.json());
    expect(changesRes.changes[0]?.concepts).toEqual([
      { id: "architecture/local-vault", version: 2 },
    ]);

    // 3. revert with stale expected_version returns HTTP 409 CONFLICT
    const staleRes = await req(app, "POST", "/api/v1/changes/architecture/local-vault@1/revert", {
      actor: "human:patryk",
      body: { log: "stale restore", expected_version: 1 },
    });
    expect(staleRes.status).toBe(409);
    const staleBody = ErrorEnvelopeSchema.parse(await staleRes.json());
    expect(staleBody.error.code).toBe("CONFLICT");
    expect(staleBody.error.details).toMatchObject({
      id: "architecture/local-vault",
      expected_version: 1,
      current_version: 2,
    });

    // 4. revert with matching expected_version appends v3 non-destructively
    const okRes = await req(app, "POST", "/api/v1/changes/architecture/local-vault@1/revert", {
      actor: "human:patryk",
      body: { log: "restore v1", expected_version: 2 },
    });
    expect(okRes.status).toBe(200);
    const okRevert = RevertOutputSchema.parse(await okRes.json());
    expect(okRevert.reverted).toEqual([
      { id: "architecture/local-vault", version: 3, deleted: false },
    ]);

    const afterHistHttp = await req(
      app,
      "GET",
      "/api/v1/concepts/architecture/local-vault?view=history",
      { actor: "human:patryk" },
    );
    const afterHistory = ConceptHistoryOutputSchema.parse(await afterHistHttp.json());
    expect(afterHistory.revisions.map((r) => r.version)).toEqual([3, 2, 1]);

    // 5. Public-read redaction: draft concepts never leak in changes.concepts
    await desk.changes.write("agent:coder", {
      id: "secret/draft-only",
      type: "Doc",
      status: "draft",
      body: "hidden draft",
      log: "draft only",
    });
    const publicApp = createApp({ desk, authMode: "public-read" });
    const pubChangesRes = await req(publicApp, "GET", "/api/v1/changes");
    expect(pubChangesRes.status).toBe(200);
    const pubChanges = ListChangesOutputSchema.parse(await pubChangesRes.json());
    const allPublicConceptIds = pubChanges.changes.flatMap(
      (c) => c.concepts?.map((ref) => ref.id) ?? [],
    );
    expect(allPublicConceptIds).toContain("architecture/local-vault");
    expect(allPublicConceptIds).not.toContain("secret/draft-only");
  });

  it("GET /api/v1/tasks returns latest_comment & comment_count when authenticated, omits them in public-read, and redacts them for read-only ACL", async () => {
    const clock = createFakeClock("2026-12-22T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { token: humanToken } = await desk.actors.addActor("human:patryk", {
      name: "Patryk",
      withToken: true,
    });
    await desk.actors.addActor("agent:coder", { name: "Coder" });
    const { token: readerToken } = await desk.actors.addActor("agent:reader", {
      name: "Reader",
      withToken: true,
    });

    await desk.changes.write("human:patryk", {
      id: "secret/plan",
      type: "Doc",
      title: "Secret Plan",
      body: "Internal only",
    });

    const tNoComment = await desk.tasks.taskCreate("agent:coder", {
      title: "Task without comments",
      body: "Just a body",
      assignee: "human:patryk",
    });
    const tWithComments = await desk.tasks.taskCreate("agent:coder", {
      title: "Task with comments",
      body: "Needs a decision",
      assignee: "human:patryk",
    });
    await desk.tasks.taskUpdate("agent:coder", {
      id: tWithComments.id,
      comment: "Initial probe finished.",
    });
    await desk.tasks.taskUpdate("agent:coder", {
      id: tWithComments.id,
      comment: "Please review secret/plan before shipping.",
    });

    const app = createApp({ desk, authMode: "public-read" });

    // 1. Authenticated GET /api/v1/tasks returns latest_comment and comment_count
    const authRes = await app.request("/api/v1/tasks", {
      headers: { Authorization: `Bearer ${humanToken}` },
    });
    expect(authRes.status).toBe(200);
    const authData = ListTasksOutputSchema.parse(await authRes.json());
    const authWith = authData.tasks.find((t) => t.id === tWithComments.id);
    const authWithout = authData.tasks.find((t) => t.id === tNoComment.id);
    expect(authWithout?.comment_count).toBeUndefined();
    expect(authWithout?.latest_comment).toBeUndefined();
    expect(authWith?.comment_count).toBe(2);
    expect(authWith?.latest_comment).toMatchObject({
      actor: "agent:coder",
      comment: "Please review secret/plan before shipping.",
    });
    expect(typeof authWith?.latest_comment?.seq).toBe("number");
    expect(typeof authWith?.latest_comment?.at).toBe("string");

    // 2. Anonymous public-read GET /api/v1/tasks omits latest_comment and comment_count (deny-by-default)
    const anonRes = await app.request("/api/v1/tasks");
    expect(anonRes.status).toBe(200);
    const anonRaw = await anonRes.text();
    expect(anonRaw).not.toContain("Initial probe finished");
    expect(anonRaw).not.toContain("Please review");
    const anonData = ListTasksOutputSchema.parse(JSON.parse(anonRaw));
    const anonWith = anonData.tasks.find((t) => t.id === tWithComments.id);
    expect(anonWith).toBeDefined();
    expect(anonWith?.comment_count).toBeUndefined();
    expect(anonWith?.latest_comment).toBeUndefined();

    // 3. Read-only ACL actor with body redaction gets hidden concept IDs redacted in latest_comment.comment
    await desk.acl.set("agent:reader", "", "read");
    await desk.acl.set("agent:reader", "secret/", "none");
    await desk.acl.setBodyRedaction(true);

    const readerRes = await app.request("/api/v1/tasks", {
      headers: { Authorization: `Bearer ${readerToken}` },
    });
    expect(readerRes.status).toBe(200);
    const readerData = ListTasksOutputSchema.parse(await readerRes.json());
    const readerWith = readerData.tasks.find((t) => t.id === tWithComments.id);
    expect(readerWith?.comment_count).toBe(2);
    expect(readerWith?.latest_comment?.actor).toBe("agent:coder");
    expect(readerWith?.latest_comment?.comment).not.toContain("secret/plan");
    expect(readerWith?.latest_comment?.comment).toContain("[redacted]");
  });

  it("supports sort_order on POST/PATCH /api/v1/tasks and transactional POST /api/v1/tasks/reorder", async () => {
    const clock = createFakeClock("2026-12-23T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.projects.projectCreate("human:patryk", {
      slug: "rest-order",
      title: "REST Order",
      goal: "Test REST sort_order and reorder",
      kinds: ["epic", "task"],
    });

    const app = createApp({ desk });

    // POST /api/v1/tasks with sort_order
    const r1 = await req(app, "POST", "/api/v1/tasks", {
      actor: "human:patryk",
      body: {
        title: "[e01] First",
        body: "first",
        project: "projects/rest-order",
        kind: "epic",
        sort_order: 20,
      },
    });
    expect(r1.status).toBe(201);
    const t1 = (await r1.json()) as { id: string };

    clock.advance(60_000);
    const r2 = await req(app, "POST", "/api/v1/tasks", {
      actor: "human:patryk",
      body: {
        title: "[e02] Second",
        body: "second",
        project: "projects/rest-order",
        kind: "epic",
        sort_order: 10,
      },
    });
    expect(r2.status).toBe(201);
    const t2 = (await r2.json()) as { id: string };

    // PATCH /api/v1/tasks/{id} to set & clear sort_order
    const patchClear = await req(app, "PATCH", `/api/v1/tasks/${t2.id}`, {
      actor: "human:patryk",
      body: { sort_order: null },
    });
    expect(patchClear.status).toBe(200);

    const listAfterClear = ListTasksOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/tasks?project=projects/rest-order")).json(),
    );
    expect(listAfterClear.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
      { id: t1.id, sort_order: 20 },
      { id: t2.id, sort_order: null },
    ]);

    // POST /api/v1/tasks/reorder happy path
    const reorderRes = await req(app, "POST", "/api/v1/tasks/reorder", {
      actor: "human:patryk",
      body: { task_ids: [t2.id, t1.id], start: 0 },
    });
    expect(reorderRes.status).toBe(200);
    const reorderJson = (await reorderRes.json()) as {
      reordered: { id: string; sort_order: number; version: number }[];
    };
    expect(
      reorderJson.reordered.map((item) => ({ id: item.id, sort_order: item.sort_order })),
    ).toEqual([
      { id: t2.id, sort_order: 0 },
      { id: t1.id, sort_order: 1 },
    ]);

    const listAfterReorder = ListTasksOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/tasks?project=projects/rest-order")).json(),
    );
    expect(listAfterReorder.tasks.map((t) => t.id)).toEqual([t2.id, t1.id]);

    // Validation errors on POST /api/v1/tasks/reorder
    const emptyRes = await req(app, "POST", "/api/v1/tasks/reorder", {
      actor: "human:patryk",
      body: { task_ids: [] },
    });
    expect(emptyRes.status).toBe(400);

    const dupRes = await req(app, "POST", "/api/v1/tasks/reorder", {
      actor: "human:patryk",
      body: { task_ids: [t1.id, t1.id] },
    });
    expect(dupRes.status).toBe(400);

    const missingRes = await req(app, "POST", "/api/v1/tasks/reorder", {
      actor: "human:patryk",
      body: { task_ids: [t1.id, "tasks/t-zzzzzz"] },
    });
    expect(missingRes.status).toBe(404);

    // Signed 32-bit int32 boundary tests on POST /api/v1/tasks
    const minCreateRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "human:patryk",
      body: {
        title: "Min int32",
        body: "min",
        project: "projects/rest-order",
        sort_order: MIN_SORT_ORDER,
      },
    });
    expect(minCreateRes.status).toBe(201);

    const maxCreateRes = await req(app, "POST", "/api/v1/tasks", {
      actor: "human:patryk",
      body: {
        title: "Max int32",
        body: "max",
        project: "projects/rest-order",
        sort_order: MAX_SORT_ORDER,
      },
    });
    expect(maxCreateRes.status).toBe(201);

    for (const badSortOrder of [MAX_SORT_ORDER + 1, MIN_SORT_ORDER - 1]) {
      const badCreate = await req(app, "POST", "/api/v1/tasks", {
        actor: "human:patryk",
        body: {
          title: "Out of range",
          body: "bad",
          project: "projects/rest-order",
          sort_order: badSortOrder,
        },
      });
      expect(badCreate.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badCreate.json()).error.code).toBe("INVALID_INPUT");

      const badPatch = await req(app, "PATCH", `/api/v1/tasks/${t1.id}`, {
        actor: "human:patryk",
        body: { sort_order: badSortOrder },
      });
      expect(badPatch.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badPatch.json()).error.code).toBe("INVALID_INPUT");

      const badReorderStart = await req(app, "POST", "/api/v1/tasks/reorder", {
        actor: "human:patryk",
        body: { task_ids: [t1.id], start: badSortOrder },
      });
      expect(badReorderStart.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badReorderStart.json()).error.code).toBe(
        "INVALID_INPUT",
      );
    }

    // Valid int32 boundary updates via PATCH /api/v1/tasks/{id}
    expect(
      (
        await req(app, "PATCH", `/api/v1/tasks/${t1.id}`, {
          actor: "human:patryk",
          body: { sort_order: MIN_SORT_ORDER },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req(app, "PATCH", `/api/v1/tasks/${t1.id}`, {
          actor: "human:patryk",
          body: { sort_order: MAX_SORT_ORDER },
        })
      ).status,
    ).toBe(200);

    // POST /api/v1/tasks/reorder overflow: start = MAX_SORT_ORDER with 2 tasks -> 400 INVALID_INPUT and zero mutations
    const beforeOverflow = ListTasksOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/tasks?project=projects/rest-order")).json(),
    );
    const overflowReorder = await req(app, "POST", "/api/v1/tasks/reorder", {
      actor: "human:patryk",
      body: { task_ids: [t2.id, t1.id], start: MAX_SORT_ORDER },
    });
    expect(overflowReorder.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await overflowReorder.json()).error.code).toBe(
      "INVALID_INPUT",
    );
    const afterOverflow = ListTasksOutputSchema.parse(
      await (await req(app, "GET", "/api/v1/tasks?project=projects/rest-order")).json(),
    );
    expect(afterOverflow.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual(
      beforeOverflow.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order })),
    );
  });

  it("requires verified human auth (Bearer token or local Web UI browser session cookie) for human approvals in local mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-p0-rest-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const uiDir = join(dir, "ui");
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), "<!doctype html><html><body>Loredesk</body></html>");
    await writeFile(join(uiDir, "assets", "app.js"), "console.log('ok');");

    const clock = createFakeClock("2026-12-23T14:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const humanLocal = await desk.actors.addActor("human:local", {
      name: "Local Human",
      withToken: true,
    });
    const humanToken = humanLocal.token as string;
    await desk.actors.addActor("agent:coder", { name: "Coder" });

    const createProposedTask = async (title: string) => {
      const created = await desk.tasks.taskCreate("agent:coder", {
        title,
        body: `Body for ${title}`,
        assignee: "human:local",
      });
      await desk.tasks.taskProposeDone("agent:coder", {
        id: created.id,
        result: `Proposed result for ${title}`,
      });
      return created;
    };

    const tApproveCookie = await createProposedTask("Approve via cookie");
    const tDismissCookie = await createProposedTask("Dismiss via cookie");
    const tDoneCookie = await desk.tasks.taskCreate("agent:coder", {
      title: "Done via cookie",
      body: "Complete directly",
      assignee: "human:local",
    });

    const tApproveToken = await createProposedTask("Approve via token");
    const tDismissToken = await createProposedTask("Dismiss via token");
    const tDoneToken = await desk.tasks.taskCreate("agent:coder", {
      title: "Done via token",
      body: "Complete directly via token",
      assignee: "human:local",
    });

    const app = createApp({ desk, authMode: "local", uiDir });

    // 1. GET / and SPA fallback emit the HttpOnly SameSite=Strict loredesk_local_session cookie; HEAD and JS assets do not
    const rootRes = await req(app, "GET", "/");
    expect(rootRes.status).toBe(200);
    const setCookie = rootRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    expect(setCookie).toMatch(
      new RegExp(
        `^${LOCAL_BROWSER_SESSION_COOKIE}=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/$`,
      ),
    );
    const validCookieHeader = (setCookie ?? "").split(";")[0] ?? "";

    const spaRes = await req(app, "GET", "/tasks");
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("set-cookie")).toBe(setCookie);

    const headRes = await req(app, "HEAD", "/");
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("set-cookie")).toBeNull();

    const assetRes = await req(app, "GET", "/assets/app.js");
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("set-cookie")).toBeNull();

    // 2. Without Bearer token and without cookie -> 401 UNAUTHORIZED (both default human:local and spoofed X-Loredesk-Actor: human:local)
    for (const suffix of ["approve-closure", "dismiss-closure", "done"]) {
      const noHeadersRes = await req(app, "POST", `/api/v1/tasks/${tApproveCookie.id}/${suffix}`, {
        body: {},
      });
      expect(noHeadersRes.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await noHeadersRes.json()).error.code).toBe("UNAUTHORIZED");

      const spoofedHeaderRes = await req(
        app,
        "POST",
        `/api/v1/tasks/${tApproveCookie.id}/${suffix}`,
        {
          actor: "human:local",
          body: {},
        },
      );
      expect(spoofedHeaderRes.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await spoofedHeaderRes.json()).error.code).toBe(
        "UNAUTHORIZED",
      );

      // Forged / invalid cookie (both wrong value and wrong length) -> 401 UNAUTHORIZED
      for (const badCookie of [
        `${LOCAL_BROWSER_SESSION_COOKIE}=${"0".repeat(64)}`,
        `${LOCAL_BROWSER_SESSION_COOKIE}=forged`,
      ]) {
        const badCookieRes = await req(
          app,
          "POST",
          `/api/v1/tasks/${tApproveCookie.id}/${suffix}`,
          {
            headers: { cookie: badCookie },
            body: {},
          },
        );
        expect(badCookieRes.status).toBe(401);
        expect(ErrorEnvelopeSchema.parse(await badCookieRes.json()).error.code).toBe(
          "UNAUTHORIZED",
        );
      }

      // Agent actor (even with valid browser session cookie) -> 403 NOT_ASSIGNED_TO_YOU
      const agentWithCookieRes = await req(
        app,
        "POST",
        `/api/v1/tasks/${tApproveCookie.id}/${suffix}`,
        {
          actor: "agent:coder",
          headers: { cookie: validCookieHeader },
          body: {},
        },
      );
      expect(agentWithCookieRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await agentWithCookieRes.json()).error.code).toBe(
        "NOT_ASSIGNED_TO_YOU",
      );
    }

    // 3. Valid loredesk_local_session cookie issued by GET / succeeds with 200 OK on all three approval endpoints
    const approveCookieRes = await req(
      app,
      "POST",
      `/api/v1/tasks/${tApproveCookie.id}/approve-closure`,
      {
        headers: { cookie: validCookieHeader },
        body: { comment: "Looks good from browser" },
      },
    );
    expect(approveCookieRes.status).toBe(200);
    expect(TaskApproveClosureOutputSchema.parse(await approveCookieRes.json())).toMatchObject({
      id: tApproveCookie.id,
      state: "done",
      approved_by: "human:local",
    });

    const dismissCookieRes = await req(
      app,
      "POST",
      `/api/v1/tasks/${tDismissCookie.id}/dismiss-closure`,
      {
        headers: { cookie: validCookieHeader },
        body: { reason: "Needs revision" },
      },
    );
    expect(dismissCookieRes.status).toBe(200);
    expect(TaskDismissClosureOutputSchema.parse(await dismissCookieRes.json())).toMatchObject({
      id: tDismissCookie.id,
      state: "open",
      dismissed_by: "human:local",
    });

    const doneCookieRes = await req(app, "POST", `/api/v1/tasks/${tDoneCookie.id}/done`, {
      headers: { cookie: validCookieHeader },
      body: { result: "Completed in local browser" },
    });
    expect(doneCookieRes.status).toBe(200);
    expect(TaskCompleteHumanOutputSchema.parse(await doneCookieRes.json())).toMatchObject({
      id: tDoneCookie.id,
      state: "done",
      completed_by: "human:local",
    });

    // 4. Valid human Bearer token (without cookie) succeeds with 200 OK on all three approval endpoints
    const approveTokenRes = await req(
      app,
      "POST",
      `/api/v1/tasks/${tApproveToken.id}/approve-closure`,
      {
        token: humanToken,
        body: { comment: "Approved via CLI token" },
      },
    );
    expect(approveTokenRes.status).toBe(200);
    expect(TaskApproveClosureOutputSchema.parse(await approveTokenRes.json())).toMatchObject({
      id: tApproveToken.id,
      state: "done",
      approved_by: "human:local",
    });

    const dismissTokenRes = await req(
      app,
      "POST",
      `/api/v1/tasks/${tDismissToken.id}/dismiss-closure`,
      {
        token: humanToken,
        body: { reason: "Dismissed via CLI token" },
      },
    );
    expect(dismissTokenRes.status).toBe(200);
    expect(TaskDismissClosureOutputSchema.parse(await dismissTokenRes.json())).toMatchObject({
      id: tDismissToken.id,
      state: "open",
      dismissed_by: "human:local",
    });

    const doneTokenRes = await req(app, "POST", `/api/v1/tasks/${tDoneToken.id}/done`, {
      token: humanToken,
      body: { result: "Done via CLI token" },
    });
    expect(doneTokenRes.status).toBe(200);
    expect(TaskCompleteHumanOutputSchema.parse(await doneTokenRes.json())).toMatchObject({
      id: tDoneToken.id,
      state: "done",
      completed_by: "human:local",
    });

    // 5. /mcp on the same app ignores the valid loredesk_local_session cookie
    const mcpCookieSpoof = await req(app, "POST", "/mcp", {
      actor: "human:local",
      headers: {
        accept: "application/json, text/event-stream",
        cookie: validCookieHeader,
      },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "rest-test", version: "0.1.0" },
        },
      },
    });
    expect(mcpCookieSpoof.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await mcpCookieSpoof.json()).error.code).toBe("UNAUTHORIZED");

    const mcpCookieOrient = await req(app, "POST", "/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        cookie: validCookieHeader,
      },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "orient", arguments: {} },
      },
    });
    expect(mcpCookieOrient.status).toBe(200);
    const mcpOrientRpc = (await mcpCookieOrient.json()) as {
      result?: { content?: { type: string; text?: string }[] };
    };
    const orientPayload = OrientOutputSchema.parse(
      JSON.parse(mcpOrientRpc.result?.content?.[0]?.text ?? "{}"),
    );
    expect(orientPayload.actor).toBe("agent:local");
  });

  it("supports paginated GET /api/v1/tasks (limit, offset, cursor, total, has_more, next_cursor) and GET /api/v1/tasks/{id} (Issue #215)", async () => {
    const clock = createFakeClock("2026-12-25T10:00:00.000Z");
    const desk = createDesk({ storage: await openDatabase({ path: ":memory:", clock }), clock });
    cleanups.push(() => desk.close());

    await desk.projects.projectCreate("human:local", {
      slug: "paginate-rest",
      title: "Paginate REST",
      goal: "Verify task pagination",
    });
    const createdIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      const created = await desk.tasks.taskCreate("agent:bot", {
        title: `Task ${i}`,
        body: `Body ${i}`,
        project: "projects/paginate-rest",
        sort_order: i,
      });
      createdIds.push(created.id);
    }

    const app = createApp({ desk });

    // Page 1 via limit=3
    const p1Res = await req(app, "GET", "/api/v1/tasks?project=projects/paginate-rest&limit=3");
    expect(p1Res.status).toBe(200);
    const p1 = ListTasksOutputSchema.parse(await p1Res.json());
    expect(p1.total).toBe(7);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeDefined();
    expect(p1.tasks.map((t) => t.id)).toEqual(createdIds.slice(0, 3));

    // Page 2 via cursor
    const p1Cursor = p1.next_cursor;
    expect(p1Cursor).toBeDefined();
    if (!p1Cursor) throw new Error("expected next_cursor on page 1");
    const p2Res = await req(
      app,
      "GET",
      `/api/v1/tasks?project=projects/paginate-rest&limit=3&cursor=${encodeURIComponent(p1Cursor)}`,
    );
    expect(p2Res.status).toBe(200);
    const p2 = ListTasksOutputSchema.parse(await p2Res.json());
    expect(p2.total).toBe(7);
    expect(p2.has_more).toBe(true);
    expect(p2.tasks.map((t) => t.id)).toEqual(createdIds.slice(3, 6));

    // Page 3 via offset
    const p3Res = await req(
      app,
      "GET",
      "/api/v1/tasks?project=projects/paginate-rest&limit=3&offset=6",
    );
    expect(p3Res.status).toBe(200);
    const p3 = ListTasksOutputSchema.parse(await p3Res.json());
    expect(p3.total).toBe(7);
    expect(p3.has_more).toBe(false);
    expect(p3.next_cursor).toBeUndefined();
    expect(p3.tasks.map((t) => t.id)).toEqual(createdIds.slice(6, 7));

    // Malformed cursor -> 400 INVALID_INPUT
    const badCursorRes = await req(app, "GET", "/api/v1/tasks?cursor=bogus");
    expect(badCursorRes.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badCursorRes.json()).error.code).toBe("INVALID_INPUT");

    // GET /api/v1/tasks/{id} (full id and bare short id)
    const targetId = createdIds[5];
    expect(targetId).toBeDefined();
    if (!targetId) throw new Error("expected 6th task id");
    const singleRes = await req(app, "GET", `/api/v1/tasks/${targetId}`);
    expect(singleRes.status).toBe(200);
    const single = TaskListItemSchema.parse(await singleRes.json());
    expect(single.id).toBe(targetId);
    expect(single.title).toBe("Task 5");

    const bareId = targetId.slice("tasks/".length);
    const bareRes = await req(app, "GET", `/api/v1/tasks/${bareId}`);
    expect(bareRes.status).toBe(200);
    expect(TaskListItemSchema.parse(await bareRes.json()).id).toBe(targetId);

    // Missing task -> 404 NOT_FOUND
    const missingRes = await req(app, "GET", "/api/v1/tasks/tasks/t-aaaaaa");
    expect(missingRes.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await missingRes.json()).error.code).toBe("NOT_FOUND");
  });
});
