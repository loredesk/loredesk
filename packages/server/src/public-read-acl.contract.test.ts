import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  hashActorToken,
  openDatabase,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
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

function normalizeRowValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64");
  }
  return value;
}

function snapshotDatabase(db: DatabaseSync): Record<string, Record<string, unknown>[]> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_stat%' ORDER BY name",
    )
    .all() as { name: string }[];
  const snapshot: Record<string, Record<string, unknown>[]> = {};
  for (const { name } of tables) {
    const escaped = name.replaceAll('"', '""');
    const stmt = db.prepare(`SELECT * FROM "${escaped}"`);
    stmt.setReadBigInts(true);
    const rows = stmt.all() as Record<string, unknown>[];
    snapshot[name] = rows.map((row) => {
      const normalized: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        normalized[k] = normalizeRowValue(v);
      }
      return normalized;
    });
  }
  return snapshot;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function seedDeskForAnonAcl(
  desk: ReturnType<typeof createDesk>,
  clock: ReturnType<typeof createFakeClock>,
) {
  const owner = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
  const writer = await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });

  await desk.projects.projectCreate("human:owner", {
    slug: "public",
    title: "Public Roadmap",
    goal: "Open public project",
  });
  clock.advance(1000);

  await desk.projects.projectCreate("human:owner", {
    slug: "secret",
    title: "Secret Initiative",
    goal: "Confidential internal project",
  });
  clock.advance(1000);

  // Hidden published concept under private/
  await desk.changes.write("human:owner", {
    id: "private/secrets",
    type: "Policy",
    title: "Private Secret Policy",
    body: "Confidential zebraxcl111 linking to [Guide](../docs/guide.md).",
    status: "published",
    log: "write private secrets v1",
  });
  clock.advance(1000);

  await desk.changes.write("human:owner", {
    id: "private/secrets",
    type: "Policy",
    title: "Private Secret Policy v2",
    body: "Confidential zebraxcl222 linking to [Guide](../docs/guide.md).",
    status: "published",
    expected_version: 1,
    log: "update private secrets v2",
  });
  clock.advance(1000);

  // D3-hidden published task in projects/secret
  const hiddenTask = await desk.tasks.taskCreate("human:owner", {
    title: "Hidden Project Task",
    body: "Confidential task delta-d3-uniquexyz linking to [Guide](../docs/guide.md).",
    project: "projects/secret",
  });
  clock.advance(1000);

  // Visible published task in projects/public, depending on D3-hidden task & referencing private/secrets
  const visibleTask = await desk.tasks.taskCreate("human:owner", {
    title: "Public Project Task",
    body: "Public task mentioning private/secrets and [Secret](../private/secrets.md).",
    project: "projects/public",
    depends_on: [hiddenTask.id],
    refs: [
      { type: "doc", url: "../private/secrets.md", name: "Hidden Ref" },
      { type: "task", url: `/${hiddenTask.id}`, name: "D3 Task Ref" },
      { type: "url", url: "https://example.com/public", name: "External Ref" },
    ],
  });
  clock.advance(1000);

  // Published concept with pending draft revision (v1 published -> v2 draft)
  const guideV1 = await desk.changes.write("human:owner", {
    id: "docs/guide",
    type: "Guide",
    title: "Public Guide",
    body: [
      "Welcome to the public guide.",
      "See [Other](./other.md), [Secret](../private/secrets.md), [[private/secrets|Hidden Wiki]],",
      "and plain private/secrets mention.",
    ].join(" "),
    status: "published",
    log: "publish docs guide v1",
  });
  clock.advance(1000);

  await desk.changes.write("human:owner", {
    id: "docs/guide",
    type: "Guide",
    title: "Draft Guide v2",
    body: "Pending draft canary-draft-only-999.",
    status: "draft",
    expected_version: 1,
    log: "draft docs guide v2",
  });
  clock.advance(1000);

  // Pending-draft fallback under D3: published in projects/public, draft moved to projects/secret
  const fallbackVisibleTask = await desk.tasks.taskCreate("human:owner", {
    title: "Fallback Visible Task",
    body: "Published in public project fallback-vis-token.",
    project: "projects/public",
  });
  clock.advance(1000);
  await desk.changes.transact("human:owner", "task", "draft move task to secret", async (scope) => {
    await scope.put(fallbackVisibleTask.id, {
      type: "Task",
      title: "Draft Secret Move",
      tags: [],
      extra: {},
      body: "Draft moved into hidden project.",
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

  // Published concept under hidden prefix with pending draft -> still hidden
  await desk.changes.write("human:owner", {
    id: "private/roadmap",
    type: "Plan",
    title: "Private Roadmap v1",
    body: "Hidden roadmap v1.",
    status: "published",
    log: "publish private roadmap v1",
  });
  clock.advance(1000);
  await desk.changes.write("human:owner", {
    id: "private/roadmap",
    type: "Plan",
    title: "Private Roadmap v2 Draft",
    body: "Hidden roadmap v2 draft.",
    status: "draft",
    expected_version: 1,
    log: "draft private roadmap v2",
  });
  clock.advance(1000);

  // Mixed batch touching both docs/other and private/mixed
  await desk.changes.writeBatch(
    "human:owner",
    [
      {
        id: "docs/other",
        type: "Guide",
        title: "Other Public Guide",
        body: "Links to [Guide](./guide.md).",
        status: "published",
      },
      {
        id: "private/mixed",
        type: "Note",
        title: "Mixed Secret Note",
        body: "Hidden mixed note.",
        status: "published",
      },
    ],
    { log: "MIXED_BATCH_SECRET_MESSAGE_DO_NOT_EXPOSE" },
  );
  clock.advance(1000);

  // Update docs/other to v2 so diff has 2 visible revisions
  await desk.changes.write("human:owner", {
    id: "docs/other",
    type: "Guide",
    title: "Other Public Guide",
    body: "Links to [Guide](./guide.md) and mentions private/secrets.",
    status: "published",
    expected_version: 1,
    log: "update docs other v2",
  });
  clock.advance(1000);

  // Emit a blocked/unblocked event on visibleTask from hiddenTask
  const hiddenBlocker = await desk.tasks.taskCreate("human:owner", {
    title: "Hidden Blocker",
    body: "Blocks public task from secret project.",
    project: "projects/secret",
    blocks: visibleTask.id,
  });
  clock.advance(1000);

  return {
    ownerToken: owner.token ?? "",
    writerToken: writer.token ?? "",
    hiddenTaskId: hiddenTask.id,
    hiddenBlockerId: hiddenBlocker.id,
    visibleTaskId: visibleTask.id,
    fallbackVisibleTaskId: fallbackVisibleTask.id,
    guideV1Change: guideV1.change,
  };
}

describe("public-read anonymous ACL contract (REST, MCP, public pages)", () => {
  it("enforces agent:anonymous ACL across every anonymous REST, MCP, and /p read path (table-driven) without side effects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-public-acl-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "desk.db");
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");

    const storage = await openDatabase({ path: dbPath, clock });
    const desk = createDesk({ storage, clock });
    const seeded = await seedDeskForAnonAcl(desk, clock);

    // Configure allowlist for anonymous visitors
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "docs/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "tasks/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/public", "read");

    const server = await startNodeServer({
      desk,
      dbPath,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { enabled: false },
      stderr: () => {},
    });
    cleanups.push(async () => {
      await server.close();
      await desk.close();
    });

    const mcpClient = new Client({ name: "anon-acl-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`));
    await mcpClient.connect(transport);
    cleanups.push(() => mcpClient.close());

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    cleanups.push(async () => inspectDb.close());
    const dbBefore = snapshotDatabase(inspectDb);

    const forbiddenStrings = [
      "private/secrets",
      "private/roadmap",
      "private/mixed",
      "zebraxcl",
      "delta-d3-uniquexyz",
      "canary-draft-only-999",
      "MIXED_BATCH_SECRET_MESSAGE_DO_NOT_EXPOSE",
      "Secret Initiative",
      "Hidden Project Task",
      "Hidden Blocker",
      ANONYMOUS_ACL_ACTOR,
    ];

    const assertNoLeaks = (label: string, payload: unknown) => {
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      for (const secret of forbiddenStrings) {
        expect(text, `${label} leaked '${secret}'`).not.toContain(secret);
      }
    };

    // Table-driven anonymous REST read paths
    const restCases: {
      name: string;
      path: string;
      assertBody: (body: unknown) => void;
    }[] = [
      {
        name: "GET /api/v1/orient",
        path: "/api/v1/orient",
        assertBody: (body) => {
          const data = body as {
            actor: string;
            sections: { path: string; concepts: number }[];
            recent_changes: { title: string }[];
          };
          expect(data.actor).toBe("anonymous");
          expect(data.sections).toEqual([
            { path: "docs", concepts: 2 },
            { path: "projects", concepts: 1 },
            { path: "tasks", concepts: 2 },
          ]);
        },
      },
      {
        name: "GET /api/v1/search (visible query)",
        path: "/api/v1/search?q=guide",
        assertBody: (body) => {
          const data = body as { hits: { id: string }[] };
          expect(data.hits.map((h) => h.id)).toContain("docs/guide");
          expect(data.hits.map((h) => h.id)).not.toContain("private/secrets");
        },
      },
      {
        name: "GET /api/v1/search (hidden prefix query)",
        path: "/api/v1/search?q=zebraxcl222",
        assertBody: (body) => {
          const data = body as { hits: unknown[] };
          expect(data.hits).toEqual([]);
        },
      },
      {
        name: "GET /api/v1/search (D3 hidden task query)",
        path: "/api/v1/search?q=delta-d3-uniquexyz",
        assertBody: (body) => {
          const data = body as { hits: unknown[] };
          expect(data.hits).toEqual([]);
        },
      },
      {
        name: "GET /api/v1/search (visible fallback task)",
        path: "/api/v1/search?q=fallback-vis-token",
        assertBody: (body) => {
          const data = body as { hits: { id: string }[] };
          expect(data.hits.map((h) => h.id)).toEqual([seeded.fallbackVisibleTaskId]);
        },
      },
      {
        name: "GET /api/v1/concepts",
        path: "/api/v1/concepts",
        assertBody: (body) => {
          const data = body as { concepts: { id: string }[] };
          const ids = data.concepts.map((c) => c.id);
          expect(ids).toContain("docs/guide");
          expect(ids).toContain("docs/other");
          expect(ids).toContain("projects/public");
          expect(ids).toContain(seeded.visibleTaskId);
          expect(ids).toContain(seeded.fallbackVisibleTaskId);
          expect(ids).not.toContain("private/secrets");
          expect(ids).not.toContain("projects/secret");
          expect(ids).not.toContain(seeded.hiddenTaskId);
        },
      },
      {
        name: "GET /api/v1/concepts/docs/guide?with_backlinks=true",
        path: "/api/v1/concepts/docs/guide?with_backlinks=true",
        assertBody: (body) => {
          const data = body as {
            id: string;
            version: number;
            links: string[];
            backlinks: string[];
            body: string;
          };
          expect(data.id).toBe("docs/guide");
          expect(data.version).toBe(1);
          expect(data.links).toEqual(["docs/other"]);
          expect(data.backlinks).toEqual(["docs/other"]);
          expect(data.body).toContain("Hidden Wiki");
        },
      },
      {
        name: `GET /api/v1/concepts/docs/guide?as_of=${seeded.guideV1Change}&with_backlinks=true`,
        path: `/api/v1/concepts/docs/guide?as_of=${seeded.guideV1Change}&with_backlinks=true`,
        assertBody: (body) => {
          const data = body as { id: string; links: string[]; backlinks: string[] };
          expect(data.id).toBe("docs/guide");
          expect(data.links).toEqual(["docs/other"]);
          expect(data.backlinks).toEqual([]);
        },
      },
      {
        name: "GET /api/v1/concepts/docs/other/history",
        path: "/api/v1/concepts/docs/other/history",
        assertBody: (body) => {
          const data = body as { revisions: { version: number; message?: string }[] };
          expect(data.revisions.map((r) => r.version)).toEqual([2, 1]);
          expect(data.revisions[1]?.message).toBeUndefined();
        },
      },
      {
        name: "GET /api/v1/concepts/docs/other/diff?from=1&to=2",
        path: "/api/v1/concepts/docs/other/diff?from=1&to=2",
        assertBody: (body) => {
          const data = body as { id: string; patch: string };
          expect(data.id).toBe("docs/other");
          expect(data.patch).toContain("[redacted]");
        },
      },
      {
        name: "GET /api/v1/projects",
        path: "/api/v1/projects",
        assertBody: (body) => {
          const data = body as { projects: { id: string; task_counts: { total: number } }[] };
          expect(data.projects.map((p) => p.id)).toEqual(["projects/public"]);
          expect(data.projects[0]?.task_counts.total).toBe(2);
        },
      },
      {
        name: "GET /api/v1/tasks",
        path: "/api/v1/tasks",
        assertBody: (body) => {
          const data = body as { tasks: { id: string; parent?: string; depends_on: string[] }[] };
          expect(data.tasks.map((t) => t.id).sort()).toEqual(
            [seeded.fallbackVisibleTaskId, seeded.visibleTaskId].sort(),
          );
          const vis = data.tasks.find((t) => t.id === seeded.visibleTaskId);
          expect(vis?.parent).toBeUndefined();
          expect(vis?.depends_on).toEqual([]);
        },
      },
      {
        name: "GET /api/v1/changes",
        path: "/api/v1/changes",
        assertBody: (body) => {
          const data = body as { changes: { id: string; message?: string }[] };
          expect(data.changes.length).toBeGreaterThan(0);
        },
      },
      {
        name: "GET /api/v1/events",
        path: "/api/v1/events",
        assertBody: (body) => {
          const data = body as {
            events: { kind: string; concept_id?: string; payload: Record<string, unknown> }[];
          };
          expect(data.events.some((e) => e.concept_id === "docs/guide")).toBe(true);
          expect(data.events.some((e) => e.concept_id === "private/secrets")).toBe(false);
          expect(data.events.some((e) => e.concept_id === seeded.hiddenTaskId)).toBe(false);
          const blockedEv = data.events.find(
            (e) => e.kind === "task.blocked" && e.concept_id === seeded.visibleTaskId,
          );
          if (blockedEv) {
            expect(blockedEv.payload.by).toBeUndefined();
          }
          expect(JSON.stringify(data.events)).not.toContain(seeded.hiddenBlockerId);
        },
      },
      {
        name: "GET /api/v1/graph",
        path: "/api/v1/graph",
        assertBody: (body) => {
          const data = body as {
            nodes: { id: string }[];
            edges: { source: string; target: string }[];
          };
          const ids = data.nodes.map((n) => n.id);
          expect(ids).toContain("docs/guide");
          expect(ids).toContain(seeded.fallbackVisibleTaskId);
          expect(ids).not.toContain("private/secrets");
          expect(ids).not.toContain(seeded.hiddenTaskId);
          expect(
            data.edges.some(
              (e) => e.source === "private/secrets" || e.target === "private/secrets",
            ),
          ).toBe(false);
        },
      },
      {
        name: "GET /api/v1/actors",
        path: "/api/v1/actors",
        assertBody: (body) => {
          const data = body as { actors: { id: string; name: string }[] };
          expect(data.actors.map((a) => a.id)).toEqual(["agent:writer", "human:owner"]);
        },
      },
    ];

    for (const tc of restCases) {
      const res = await fetch(`${server.url}${tc.path}`);
      expect(res.status, tc.name).toBe(200);
      const body = (await res.json()) as unknown;
      assertNoLeaks(tc.name, body);
      tc.assertBody(body);
    }

    // Table-driven anonymous MCP read tools
    const mcpCases: {
      name: string;
      args: Record<string, unknown>;
      assertBody: (body: unknown) => void;
    }[] = [
      {
        name: "orient",
        args: {},
        assertBody: (body) => {
          const data = body as { sections: { path: string; concepts: number }[] };
          expect(data.sections).toEqual([
            { path: "docs", concepts: 2 },
            { path: "projects", concepts: 1 },
            { path: "tasks", concepts: 2 },
          ]);
        },
      },
      {
        name: "search",
        args: { query: "zebraxcl222" },
        assertBody: (body) => {
          expect((body as { hits: unknown[] }).hits).toEqual([]);
        },
      },
      {
        name: "read",
        args: {
          ids: ["docs/guide", "private/secrets", seeded.hiddenTaskId, seeded.fallbackVisibleTaskId],
          with_backlinks: true,
        },
        assertBody: (body) => {
          const data = body as { concepts: { id: string }[]; missing: string[] };
          expect(data.concepts.map((c) => c.id)).toEqual([
            "docs/guide",
            seeded.fallbackVisibleTaskId,
          ]);
          expect(data.missing).toEqual(["private/secrets", seeded.hiddenTaskId]);
        },
      },
      {
        name: "concept_list",
        args: {},
        assertBody: (body) => {
          const ids = (body as { concepts: { id: string }[] }).concepts.map((c) => c.id);
          expect(ids).toContain("docs/guide");
          expect(ids).not.toContain("private/secrets");
          expect(ids).not.toContain(seeded.hiddenTaskId);
        },
      },
      {
        name: "project_list",
        args: {},
        assertBody: (body) => {
          const ids = (body as { projects: { id: string }[] }).projects.map((p) => p.id);
          expect(ids).toEqual(["projects/public"]);
        },
      },
      {
        name: "task_list",
        args: {},
        assertBody: (body) => {
          const ids = (body as { tasks: { id: string }[] }).tasks.map((t) => t.id);
          expect(ids.sort()).toEqual([seeded.fallbackVisibleTaskId, seeded.visibleTaskId].sort());
        },
      },
      {
        name: "changes",
        args: {},
        assertBody: (body) => {
          expect((body as { changes: unknown[] }).changes.length).toBeGreaterThan(0);
        },
      },
      {
        name: "events",
        args: {},
        assertBody: (body) => {
          const events = (body as { events: { concept_id?: string }[] }).events;
          expect(events.some((e) => e.concept_id === "private/secrets")).toBe(false);
          expect(events.some((e) => e.concept_id === seeded.hiddenTaskId)).toBe(false);
        },
      },
      {
        name: "history",
        args: { id: "docs/other" },
        assertBody: (body) => {
          const revs = (body as { revisions: { version: number }[] }).revisions;
          expect(revs.map((r) => r.version)).toEqual([2, 1]);
        },
      },
      {
        name: "diff",
        args: { id: "docs/other", from: 1, to: 2 },
        assertBody: (body) => {
          expect((body as { patch: string }).patch).toContain("[redacted]");
        },
      },
      {
        name: "actors",
        args: {},
        assertBody: (body) => {
          const ids = (body as { actors: { id: string }[] }).actors.map((a) => a.id);
          expect(ids).toEqual(["agent:writer", "human:owner"]);
        },
      },
    ];

    for (const tc of mcpCases) {
      const res = (await mcpClient.callTool({
        name: tc.name,
        arguments: tc.args,
      })) as ToolCallResult;
      expect(res.isError, `MCP ${tc.name}`).not.toBe(true);
      const body = parseToolJson(res);
      // For `read`, `missing` echoes the caller's requested ids; check `concepts` for zero leaks.
      assertNoLeaks(
        `MCP ${tc.name}`,
        tc.name === "read" ? (body as { concepts: unknown }).concepts : body,
      );
      tc.assertBody(body);
    }

    // Public SSR pages: /p, /p/<id>, /sitemap.xml
    const indexRes = await fetch(`${server.url}/p`);
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    assertNoLeaks("GET /p", indexHtml);
    expect(indexHtml).toContain("/p/docs/guide");
    expect(indexHtml).toContain("/p/docs/other");

    const guidePageRes = await fetch(`${server.url}/p/docs/guide`);
    expect(guidePageRes.status).toBe(200);
    const guidePageHtml = await guidePageRes.text();
    assertNoLeaks("GET /p/docs/guide", guidePageHtml);
    expect(guidePageHtml).toContain("Public Guide");

    const sitemapRes = await fetch(`${server.url}/sitemap.xml`);
    expect(sitemapRes.status).toBe(200);
    const sitemapXml = await sitemapRes.text();
    assertNoLeaks("GET /sitemap.xml", sitemapXml);
    expect(sitemapXml).toContain("/p/docs/guide");
    expect(sitemapXml).toContain("/p/docs/other");

    // Anonymous export and /api/v1/acl remain denied with 403 PUBLIC_READ_ONLY
    const anonExportRes = await fetch(`${server.url}/api/v1/export`);
    expect(anonExportRes.status).toBe(403);
    expect(((await anonExportRes.json()) as { error: { code: string } }).error.code).toBe(
      "PUBLIC_READ_ONLY",
    );

    const anonMcpExport = (await mcpClient.callTool({
      name: "export",
      arguments: {},
    })) as ToolCallResult;
    expect(anonMcpExport.isError).toBe(true);
    expect((parseToolJson(anonMcpExport) as { error: { code: string } }).error.code).toBe(
      "PUBLIC_READ_ONLY",
    );

    const anonAclRes = await fetch(`${server.url}/api/v1/acl`);
    expect(anonAclRes.status).toBe(403);
    expect(((await anonAclRes.json()) as { error: { code: string } }).error.code).toBe(
      "PUBLIC_READ_ONLY",
    );

    // Authenticated human sees agent:anonymous rules on GET /api/v1/acl, while GET /api/v1/actors excludes agent:anonymous
    const humanAclRes = await fetch(`${server.url}/api/v1/acl`, {
      headers: { authorization: `Bearer ${seeded.ownerToken}` },
    });
    expect(humanAclRes.status).toBe(200);
    const humanAclBody = (await humanAclRes.json()) as {
      rules: { actor: string; prefix: string; access: string }[];
    };
    expect(humanAclBody.rules.some((r) => r.actor === ANONYMOUS_ACL_ACTOR)).toBe(true);

    const humanActorsRes = await fetch(`${server.url}/api/v1/actors`, {
      headers: { authorization: `Bearer ${seeded.ownerToken}` },
    });
    expect(humanActorsRes.status).toBe(200);
    const humanActorsBody = (await humanActorsRes.json()) as {
      actors: { id: string }[];
      acl: { actor: string }[];
    };
    expect(humanActorsBody.actors.map((a) => a.id)).toEqual(["agent:writer", "human:owner"]);
    expect(humanActorsBody.acl.some((r) => r.actor === ANONYMOUS_ACL_ACTOR)).toBe(true);

    // Side-effect free guarantee: anonymous reads must NOT have mutated SQLite
    const dbAfter = snapshotDatabase(inspectDb);
    expect(dbAfter).toEqual(dbBefore);
  });

  it("makes ACL-hidden ids indistinguishable from nonexistent ids across REST, MCP, and /p/<id>", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const seeded = await seedDeskForAnonAcl(desk, clock);
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "docs/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "tasks/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/public", "read");

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { enabled: false },
      stderr: () => {},
    });
    cleanups.push(() => server.close());

    const mcpClient = new Client({ name: "anon-indistinguishable", version: "1.0.0" });
    await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => mcpClient.close());

    const normalize = (value: unknown, id: string) => JSON.stringify(value).replaceAll(id, "<ID>");

    const pairs: { label: string; hiddenId: string; ghostId: string }[] = [
      {
        label: "prefix-hidden concept",
        hiddenId: "private/secrets",
        ghostId: "private/does-not-exist",
      },
      {
        label: "prefix-hidden fallback",
        hiddenId: "private/roadmap",
        ghostId: "docs/does-not-exist",
      },
      { label: "D3-hidden task", hiddenId: seeded.hiddenTaskId, ghostId: "tasks/t-qqqqqq" },
    ];

    for (const { label, hiddenId, ghostId } of pairs) {
      // REST read (current & as_of)
      for (const qs of ["", `?as_of=${seeded.guideV1Change}`]) {
        const rHid = await fetch(`${server.url}/api/v1/concepts/${hiddenId}${qs}`);
        const rGho = await fetch(`${server.url}/api/v1/concepts/${ghostId}${qs}`);
        expect(rHid.status, `${label} REST read${qs}`).toBe(404);
        expect(rGho.status, `${label} REST read${qs}`).toBe(404);
        expect(normalize(await rHid.json(), hiddenId)).toBe(normalize(await rGho.json(), ghostId));
      }

      // REST history
      const hHid = await fetch(`${server.url}/api/v1/concepts/${hiddenId}/history`);
      const hGho = await fetch(`${server.url}/api/v1/concepts/${ghostId}/history`);
      expect(hHid.status, `${label} REST history`).toBe(404);
      expect(hGho.status, `${label} REST history`).toBe(404);
      expect(normalize(await hHid.json(), hiddenId)).toBe(normalize(await hGho.json(), ghostId));

      // REST diff
      const dHid = await fetch(`${server.url}/api/v1/concepts/${hiddenId}/diff?from=1&to=2`);
      const dGho = await fetch(`${server.url}/api/v1/concepts/${ghostId}/diff?from=1&to=2`);
      expect(dHid.status, `${label} REST diff`).toBe(404);
      expect(dGho.status, `${label} REST diff`).toBe(404);
      expect(normalize(await dHid.json(), hiddenId)).toBe(normalize(await dGho.json(), ghostId));

      // REST graph center
      const gHid = await fetch(`${server.url}/api/v1/graph?center=${encodeURIComponent(hiddenId)}`);
      const gGho = await fetch(`${server.url}/api/v1/graph?center=${encodeURIComponent(ghostId)}`);
      expect(gHid.status, `${label} REST graph center`).toBe(404);
      expect(gGho.status, `${label} REST graph center`).toBe(404);
      expect(normalize(await gHid.json(), hiddenId)).toBe(normalize(await gGho.json(), ghostId));

      // REST events?concept_id=
      const eHid = await fetch(
        `${server.url}/api/v1/events?concept_id=${encodeURIComponent(hiddenId)}`,
      );
      const eGho = await fetch(
        `${server.url}/api/v1/events?concept_id=${encodeURIComponent(ghostId)}`,
      );
      expect(eHid.status).toBe(200);
      expect(await eHid.json()).toEqual(await eGho.json());

      // SSR public page /p/<id>: byte-for-byte identical 404 HTML
      const pHid = await fetch(`${server.url}/p/${hiddenId}`);
      const pGho = await fetch(`${server.url}/p/${ghostId}`);
      expect(pHid.status, `${label} /p`).toBe(404);
      expect(pGho.status, `${label} /p`).toBe(404);
      expect(await pHid.text()).toBe(await pGho.text());

      // MCP read / history / diff
      const mReadHid = parseToolJson(
        (await mcpClient.callTool({
          name: "read",
          arguments: { ids: [hiddenId] },
        })) as ToolCallResult,
      );
      const mReadGho = parseToolJson(
        (await mcpClient.callTool({
          name: "read",
          arguments: { ids: [ghostId] },
        })) as ToolCallResult,
      );
      expect(normalize(mReadHid, hiddenId)).toBe(normalize(mReadGho, ghostId));

      const mHistHid = (await mcpClient.callTool({
        name: "history",
        arguments: { id: hiddenId },
      })) as ToolCallResult;
      const mHistGho = (await mcpClient.callTool({
        name: "history",
        arguments: { id: ghostId },
      })) as ToolCallResult;
      expect(mHistHid.isError).toBe(true);
      expect(mHistGho.isError).toBe(true);
      expect(normalize(parseToolJson(mHistHid), hiddenId)).toBe(
        normalize(parseToolJson(mHistGho), ghostId),
      );

      const mDiffHid = (await mcpClient.callTool({
        name: "diff",
        arguments: { id: hiddenId, from: 1, to: 2 },
      })) as ToolCallResult;
      const mDiffGho = (await mcpClient.callTool({
        name: "diff",
        arguments: { id: ghostId, from: 1, to: 2 },
      })) as ToolCallResult;
      expect(mDiffHid.isError).toBe(true);
      expect(mDiffGho.isError).toBe(true);
      expect(normalize(parseToolJson(mDiffHid), hiddenId)).toBe(
        normalize(parseToolJson(mDiffGho), ghostId),
      );
    }
  });

  it("filters before limit & paginates changes/events/concepts accurately over REST and MCP", async () => {
    const clock = createFakeClock("2026-12-17T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "private/", "none");

    for (let i = 1; i <= 3; i++) {
      await desk.changes.write("human:owner", {
        id: `docs/item-${i}`,
        type: "Note",
        title: `Doc ${i}`,
        body: `Visible ${i}`,
        status: "published",
        log: `visible ${i}`,
      });
      clock.advance(1000);
    }
    for (let i = 1; i <= 10; i++) {
      await desk.changes.write("human:owner", {
        id: `private/item-${i}`,
        type: "Note",
        title: `Secret ${i}`,
        body: `Hidden ${i}`,
        status: "published",
        log: `hidden ${i}`,
      });
      clock.advance(1000);
    }

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { enabled: false },
      stderr: () => {},
    });
    cleanups.push(() => server.close());

    const mcpClient = new Client({ name: "anon-pagination", version: "1.0.0" });
    await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => mcpClient.close());

    // REST concepts limit=2 returns 2 older visible items despite 10 newer hidden items
    const conceptsRes = (await (await fetch(`${server.url}/api/v1/concepts?limit=2`)).json()) as {
      concepts: { id: string }[];
    };
    expect(conceptsRes.concepts.map((c) => c.id)).toEqual(["docs/item-3", "docs/item-2"]);

    // REST changes pagination
    const p1 = (await (await fetch(`${server.url}/api/v1/changes?limit=2`)).json()) as {
      changes: { id: string; message?: string }[];
      next_cursor?: string;
    };
    expect(p1.changes.map((c) => c.message)).toEqual(["visible 3", "visible 2"]);
    expect(p1.next_cursor).toBe(p1.changes[1]?.id);

    const p2 = (await (
      await fetch(
        `${server.url}/api/v1/changes?limit=2&before=${encodeURIComponent(p1.next_cursor ?? "")}`,
      )
    ).json()) as {
      changes: { id: string; message?: string }[];
      next_cursor?: string;
    };
    expect(p2.changes.map((c) => c.message)).toEqual(["visible 1"]);
    expect(p2.next_cursor).toBeUndefined();

    // MCP changes pagination matches REST
    const mcpP1 = parseToolJson(
      (await mcpClient.callTool({ name: "changes", arguments: { limit: 2 } })) as ToolCallResult,
    ) as typeof p1;
    expect(mcpP1).toEqual(p1);

    // REST & MCP events limit=2 crosses >3x hidden events
    const evRest = (await (await fetch(`${server.url}/api/v1/events?limit=2`)).json()) as {
      events: { concept_id?: string }[];
    };
    expect(evRest.events.map((e) => e.concept_id)).toEqual(["docs/item-3", "docs/item-2"]);

    const evMcp = parseToolJson(
      (await mcpClient.callTool({ name: "events", arguments: { limit: 2 } })) as ToolCallResult,
    ) as typeof evRest;
    expect(evMcp).toEqual(evRest);
  });

  it("preserves backward-compatible anonymous output when only other actors have ACL rules, and rejects forged agent:anonymous tokens", async () => {
    const clock = createFakeClock("2026-12-17T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await seedDeskForAnonAcl(desk, clock);
    const app = createApp({ desk, authMode: "public-read" });

    const fetchAll = async () => ({
      orient: await (await app.request("http://localhost/api/v1/orient")).json(),
      concepts: await (await app.request("http://localhost/api/v1/concepts")).json(),
      projects: await (await app.request("http://localhost/api/v1/projects")).json(),
      tasks: await (await app.request("http://localhost/api/v1/tasks")).json(),
      changes: await (await app.request("http://localhost/api/v1/changes")).json(),
      events: await (await app.request("http://localhost/api/v1/events")).json(),
      graph: await (await app.request("http://localhost/api/v1/graph")).json(),
      sitemap: await (await app.request("http://localhost/sitemap.xml")).text(),
    });

    const baseline = await fetchAll();

    // Restricting agent:writer leaves anonymous output byte-for-byte identical
    await desk.acl.set("agent:writer", "", "none");
    await desk.acl.set("agent:writer", "docs/", "read");
    expect(await fetchAll()).toEqual(baseline);

    // Defense in depth: even if a token_hash is forced into SQLite for agent:anonymous, HTTP auth rejects it with 401
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "docs/", "read");
    const forgedToken = "ld_forged_http_anonymous_token_9876543210";
    await storage.run("UPDATE actors SET token_hash = ? WHERE id = ?", [
      hashActorToken(forgedToken),
      ANONYMOUS_ACL_ACTOR,
    ]);
    const forgedRes = await app.request("http://localhost/api/v1/orient", {
      headers: { authorization: `Bearer ${forgedToken}` },
    });
    expect(forgedRes.status).toBe(401);
    expect(((await forgedRes.json()) as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    );
  });
});
