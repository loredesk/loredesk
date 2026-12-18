import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANONYMOUS_ACL_ACTOR, createDesk, createFakeClock, openDatabase } from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { startNodeServer } from "./node-server.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("anonymous ACL redaction surfaces (B2 D3 tasks, B3 /p/ routes)", () => {
  it("redacts D3-hidden task ids and /p/ route links on REST, MCP and SSR pages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-anon-redact-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: dbPath, clock });
    const desk = createDesk({ storage, clock });
    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.projects.projectCreate("human:owner", { slug: "pub", title: "Pub", goal: "g" });
    await desk.projects.projectCreate("human:owner", { slug: "hush", title: "Hush", goal: "g" });
    const hidden = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden task",
      body: "hidden",
      project: "projects/hush",
    });
    const visible = await desk.tasks.taskCreate("human:owner", {
      title: "Visible task",
      body: `see ${hidden.id}`,
      project: "projects/pub",
    });
    await desk.changes.write("human:owner", {
      id: "secret/plan",
      type: "Note",
      title: "Secret",
      body: "secret",
      status: "published",
    });
    await desk.changes.write("human:owner", {
      id: "drafts/wip",
      type: "Note",
      title: "Wip",
      body: "draft",
      status: "draft",
    });
    await desk.changes.write("human:owner", {
      id: "public/guide",
      type: "Note",
      title: "Guide",
      description: `Guide mentioning ${hidden.id}`,
      body:
        "Zorblax [[" +
        hidden.id +
        "]] and " +
        hidden.id +
        " and [t](/" +
        hidden.id +
        ")\n\n[ref](/p/secret/plan) [d](/p/drafts/wip) [enc](/p/secret%2Fplan) [rel](p/secret/plan)",
      status: "published",
    });
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "public/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "tasks/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/pub", "read");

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
    const mcp = new Client({ name: "anon", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
    cleanups.push(() => mcp.close());

    const leaks = (label: string, text: string) => {
      expect(text, `${label} D3 task id`).not.toContain(hidden.id);
      expect(text, `${label} secret/plan`).not.toContain("secret/plan");
      expect(text, `${label} secret%2Fplan`).not.toContain("secret%2Fplan");
      expect(text, `${label} drafts/wip`).not.toContain("drafts/wip");
      expect(text, `${label} p/secret`).not.toContain("p/secret");
    };

    for (const path of [
      "/api/v1/concepts/public/guide",
      "/api/v1/concepts/public/guide?with_backlinks=true",
      `/api/v1/concepts/${visible.id}`,
      "/api/v1/tasks?limit=50",
      "/api/v1/search?q=zorblax",
      "/api/v1/concepts?limit=50",
      "/api/v1/graph/last-night",
      "/api/v1/graph/health",
      "/api/v1/graph/heat",
    ]) {
      const res = await fetch(server.url + path);
      expect(res.status, path).toBe(200);
      leaks(`REST ${path}`, await res.text());
    }

    for (const [name, args] of [
      ["read", { ids: ["public/guide", visible.id] }],
      ["search", { query: "zorblax" }],
      ["task_list", {}],
      ["concept_list", {}],
    ] as const) {
      const res = await mcp.callTool({ name, arguments: args as Record<string, unknown> });
      leaks(`MCP ${name}`, JSON.stringify(res));
    }

    const page = await fetch(`${server.url}/p/public/guide`);
    expect(page.status).toBe(200);
    const html = await page.text();
    leaks("SSR /p/public/guide", html);
    expect(html).not.toContain('href="/p/secret');
  });
});
