import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  GraphAgentViewOutputSchema,
  GraphHealthFixOutputSchema,
  GraphHealthOutputSchema,
  GraphHeatOutputSchema,
  GraphLastNightOutputSchema,
  openDatabase,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function setupServer(authMode: "local" | "token" | "public-read" = "token") {
  const clock = createFakeClock("2026-12-18T10:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock, sleep: { protect: "none" } });
  cleanups.push(() => desk.close());

  const owner = await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
  const sales = await desk.actors.addActor("agent:sales", { name: "Sales", withToken: true });
  const sleeper = await desk.actors.addActor("agent:sleeper", { name: "Sleeper", withToken: true });
  await desk.actors.grantRole("agent:sleeper", "sleeper");

  const app = createApp({ desk, authMode });
  return {
    desk,
    clock,
    storage,
    app,
    ownerToken: owner.token as string,
    salesToken: sales.token as string,
    sleeperToken: sleeper.token as string,
  };
}

describe("REST graph modes contract tests", () => {
  it("GET /api/v1/graph/last-night returns schema-valid output, handles empty/reverted/unknown sleeps, and enforces ACL", async () => {
    const { desk, app, ownerToken, salesToken } = await setupServer("token");

    // Empty desk -> sleep: null
    const emptyRes = await app.request("/api/v1/graph/last-night", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(emptyRes.status).toBe(200);
    const emptyData = GraphLastNightOutputSchema.parse(await emptyRes.json());
    expect(emptyData.sleep).toBeNull();
    expect(emptyData.nodes).toEqual([]);

    // Invalid sleep_id query param -> 400
    const badParam = await app.request("/api/v1/graph/last-night?sleep_id=abc", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(badParam.status).toBe(400);

    // Seed concepts + sleep
    await desk.changes.write("human:owner", {
      id: "public/guide",
      type: "Guide",
      title: "Public Guide",
      body: "Links to [Ref](./ref.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "public/ref",
      type: "Note",
      title: "Public Ref",
      body: "Ref body.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "secret/plan",
      type: "Plan",
      title: "Secret Plan",
      body: "Confidential.",
      status: "published",
    });

    await desk.acl.set("agent:sales", "secret/", "none");
    await desk.acl.set("agent:sales", "sleep/", "none");

    const begin = await desk.sleep.begin("agent:sleeper");
    await desk.sleep.apply("agent:sleeper", {
      sleep_id: begin.sleep_id,
      ops: [
        { op: "salience", id: "public/guide", value: 0.9, why: "important" },
        { op: "salience", id: "secret/plan", value: 0.1, why: "cold" },
        { op: "link", src: "public/guide", dst: "public/ref", weight: 0.85, kind: "supports" },
      ],
    });
    const end = await desk.sleep.end("agent:sleeper", {
      sleep_id: begin.sleep_id,
      commit: true,
      summary: "Summary",
    });

    const ownerRes = await app.request("/api/v1/graph/last-night", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(ownerRes.status).toBe(200);
    const ownerData = GraphLastNightOutputSchema.parse(await ownerRes.json());
    expect(ownerData.sleep?.id).toBe(begin.sleep_id);
    expect(ownerData.sleep?.report_id).toBe(end.report_id);
    expect(ownerData.summary.salience_up).toBe(1);
    expect(ownerData.summary.salience_down).toBe(1);
    expect(ownerData.summary.links_changed).toBe(1);

    // Restricted sales agent sees zero hidden concepts or report_id
    const salesRes = await app.request("/api/v1/graph/last-night", {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(salesRes.status).toBe(200);
    const salesData = GraphLastNightOutputSchema.parse(await salesRes.json());
    expect(salesData.sleep?.report_id).toBeUndefined();
    expect(salesData.summary.salience_down).toBe(0);
    expect(salesData.nodes.some((n) => n.id === "secret/plan")).toBe(false);
  });

  it("GET /api/v1/graph/health and POST /api/v1/graph/health/fix validate inputs, enforce ACL, and version fixes in history", async () => {
    const { desk, app, ownerToken, salesToken } = await setupServer("token");

    await desk.changes.write("human:owner", {
      id: "docs/orphan",
      type: "Note",
      title: "Billing Rules",
      body: "Orphan body.",
      tags: ["billing"],
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/hub",
      type: "Guide",
      title: "Main Hub",
      body: "See [A](./a.md) and [B](./b.md) and [C](./c.md).",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/a",
      type: "Note",
      title: "Authentication Flow",
      body: "A.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/b",
      type: "Note",
      title: "Database Backups",
      body: "B.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/c",
      type: "Note",
      title: "Incident Runbook",
      body: "C.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "sales/billing-rules",
      type: "Note",
      title: "Billing Rules",
      body: "Duplicate body.",
      tags: ["sales"],
      status: "published",
    });

    await desk.acl.set("agent:sales", "docs/", "read");

    const healthRes = await app.request("/api/v1/graph/health?island_max_size=3", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(healthRes.status).toBe(200);
    const health = GraphHealthOutputSchema.parse(await healthRes.json());
    expect(health.summary.orphan_count).toBe(2);
    expect(health.summary.duplicate_count).toBeGreaterThanOrEqual(1);

    // Invalid island_max_size -> 400
    const badHealth = await app.request("/api/v1/graph/health?island_max_size=99", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(badHealth.status).toBe(400);

    // Read-only agent cannot fix docs/orphan -> 403 FORBIDDEN
    const forbiddenFix = await app.request("/api/v1/graph/health/fix", {
      method: "POST",
      headers: {
        authorization: `Bearer ${salesToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "archive", id: "docs/orphan" }),
    });
    expect(forbiddenFix.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await forbiddenFix.json()).error.code).toBe("FORBIDDEN");

    // Link orphan to hub as human:owner
    const linkRes = await app.request("/api/v1/graph/health/fix", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "link", source: "docs/orphan", target: "docs/hub" }),
    });
    expect(linkRes.status).toBe(200);
    const linkData = GraphHealthFixOutputSchema.parse(await linkRes.json());
    expect(linkData).toMatchObject({ action: "link", already_linked: false });

    // Merge duplicate as human:owner
    const mergeRes = await app.request("/api/v1/graph/health/fix", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        action: "merge_duplicate",
        keep: "docs/orphan",
        archive: "sales/billing-rules",
      }),
    });
    expect(mergeRes.status).toBe(200);
    const mergeData = GraphHealthFixOutputSchema.parse(await mergeRes.json());
    expect(mergeData.action).toBe("merge_duplicate");

    // Verify both fixes are versioned in history
    const histRes = await app.request("/api/v1/concepts/docs/orphan/history", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as { revisions: { version: number }[] };
    expect(hist.revisions.length).toBe(3); // create + link + merge tags

    // Re-check health: 0 orphans left!
    const afterHealth = GraphHealthOutputSchema.parse(
      await (
        await app.request("/api/v1/graph/health", {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json(),
    );
    expect(afterHealth.summary.orphan_count).toBe(0);
    expect(afterHealth.summary.duplicate_count).toBe(0);
  });

  it("GET /api/v1/graph/agent-view enforces full authorization matrix (anonymous 403, agent self ok / other 403, human any ok + agent:anonymous, unknown 404)", async () => {
    const { desk, app, ownerToken, salesToken } = await setupServer("public-read");

    await desk.changes.write("human:owner", {
      id: "public/doc",
      type: "Note",
      title: "Public Doc",
      body: "Visible.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "public/draft",
      type: "Note",
      title: "Draft Doc",
      body: "WIP.",
      status: "draft",
    });
    await desk.changes.write("human:owner", {
      id: "finance/budget",
      type: "Note",
      title: "Budget",
      body: "Private.",
      status: "published",
    });

    await desk.acl.set("agent:sales", "", "read");
    await desk.acl.set("agent:sales", "finance/", "none");

    // 1. Anonymous -> 403 PUBLIC_READ_ONLY
    const anonRes = await app.request("/api/v1/graph/agent-view");
    expect(anonRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonRes.json()).error.code).toBe("PUBLIC_READ_ONLY");

    // 2. Agent self -> 200, none_count === 0
    const agentSelf = await app.request("/api/v1/graph/agent-view", {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(agentSelf.status).toBe(200);
    const agentSelfData = GraphAgentViewOutputSchema.parse(await agentSelf.json());
    expect(agentSelfData.actor).toBe("agent:sales");
    expect(agentSelfData.summary.none_count).toBe(0);
    expect(agentSelfData.nodes.some((n) => n.id === "finance/budget")).toBe(false);

    // 3. Agent requesting another actor -> 403 FORBIDDEN
    const agentOther = await app.request("/api/v1/graph/agent-view?actor=human:owner", {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(agentOther.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await agentOther.json()).error.code).toBe("FORBIDDEN");

    // 4. Human requesting agent:sales -> 200 with none_count === 1
    const humanSales = await app.request("/api/v1/graph/agent-view?actor=agent:sales", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(humanSales.status).toBe(200);
    const humanSalesData = GraphAgentViewOutputSchema.parse(await humanSales.json());
    expect(humanSalesData.summary.none_count).toBe(1);
    expect(humanSalesData.summary.read_count).toBe(2);

    // 5. Human requesting agent:anonymous -> 200 (draft is 'none', published is 'read', never 'write')
    const humanAnon = await app.request(
      `/api/v1/graph/agent-view?actor=${encodeURIComponent(ANONYMOUS_ACL_ACTOR)}`,
      { headers: { authorization: `Bearer ${ownerToken}` } },
    );
    expect(humanAnon.status).toBe(200);
    const humanAnonData = GraphAgentViewOutputSchema.parse(await humanAnon.json());
    expect(humanAnonData.summary.write_count).toBe(0);
    expect(humanAnonData.nodes.find((n) => n.id === "public/draft")?.access).toBe("none");
    expect(humanAnonData.nodes.find((n) => n.id === "public/doc")?.access).toBe("read");

    // 6. Human requesting unknown actor -> 404 NOT_FOUND
    const unknown = await app.request("/api/v1/graph/agent-view?actor=agent:ghost", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(unknown.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await unknown.json()).error.code).toBe("NOT_FOUND");
  });

  it("GET /api/v1/graph/heat validates window and returns normalized heat scores", async () => {
    const { desk, app, ownerToken } = await setupServer("token");

    await desk.changes.write("human:owner", {
      id: "docs/hot",
      type: "Note",
      title: "Hot Doc",
      body: "Popular.",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "docs/cold",
      type: "Note",
      title: "Cold Doc",
      body: "Quiet.",
      status: "published",
    });

    // Generate reads on docs/hot
    await desk.changes.read({ ids: ["docs/hot"] });
    await desk.changes.read({ ids: ["docs/hot"] });
    await desk.flushReadStats();

    const res = await app.request("/api/v1/graph/heat?window=7d", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    const data = GraphHeatOutputSchema.parse(await res.json());
    expect(data.window).toBe("7d");
    expect(data.since).toBeDefined();
    expect(data.nodes[0]?.id).toBe("docs/hot");
    expect(data.nodes[0]?.heat).toBe(1);

    const badWindow = await app.request("/api/v1/graph/heat?window=100y", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(badWindow.status).toBe(400);
  });
});
