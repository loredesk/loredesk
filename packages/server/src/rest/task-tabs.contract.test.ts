import {
  createDesk,
  createFakeClock,
  createLoredeskClient,
  importFiles,
  ListTasksOutputSchema,
  openDatabase,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER } from "../actor.js";
import { createApp } from "../app.js";
import { callTool } from "../mcp/dispatch.js";

describe("REST & MCP server-side task tabs and tab_counts", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("filters tabs, returns accurate tab_counts over >100 tasks, falls back to caller actor, and rejects invalid tabs", async () => {
    const clock = createFakeClock("2026-12-21T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const human = "human:patryk";
    const agent = "agent:coder";

    await desk.projects.projectCreate(human, {
      slug: "om",
      title: "OM Data Plane",
      goal: "Data plane",
    });
    await desk.projects.projectCreate(human, {
      slug: "core",
      title: "Core",
      goal: "Core work",
    });

    // Older active tasks: 12 needs_you (7 om, 5 core; incl. 1 blocked) + 4 waiting_on_agents (3 om, 1 core)
    const olderFiles: Array<{ path: string; content: string }> = [];
    for (let i = 0; i < 12; i++) {
      const n = String(i).padStart(2, "0");
      const project = i < 7 ? "projects/om" : "projects/core";
      const state = i === 0 ? "blocked" : "open";
      olderFiles.push({
        path: `tasks/t-ny${n}.md`,
        content: `---\ntype: Task\ntitle: "Needs You ${n}"\ntask:\n  kind: task\n  state: ${state}\n  created_by: ${agent}\n  assignee: ${human}\n  project: ${project}\n  priority: 2\n---\n\nNeeds decision ${n}.\n`,
      });
    }
    for (let i = 0; i < 4; i++) {
      const project = i < 3 ? "projects/om" : "projects/core";
      olderFiles.push({
        path: `tasks/t-wa0${i}.md`,
        content: `---\ntype: Task\ntitle: "Waiting Agent ${i}"\ntask:\n  kind: task\n  state: open\n  created_by: ${human}\n  assignee: ${agent}\n  project: ${project}\n  priority: 2\n---\n\nAgent task ${i}.\n`,
      });
    }
    await importFiles(desk.changes, agent, olderFiles);

    // 140 newer done tasks (80 om, 60 core)
    clock.advance(60 * 60 * 1000);
    const doneFiles = Array.from({ length: 140 }, (_, i) => {
      const n = String(i).padStart(3, "0");
      const project = i < 80 ? "projects/om" : "projects/core";
      return {
        path: `tasks/t-dn${n}.md`,
        content: `---\ntype: Task\ntitle: "Done ${n}"\ntask:\n  kind: task\n  state: done\n  created_by: ${agent}\n  assignee: ${agent}\n  project: ${project}\n  priority: 2\n  result: Done\n---\n\nDone ${n}.\n`,
      };
    });
    await importFiles(desk.changes, agent, doneFiles);

    const app = createApp({ desk });

    // 1. Existing callers without new params get no tab_counts key
    const plainRes = await app.request("/api/v1/tasks?limit=100", {
      headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
    });
    expect(plainRes.status).toBe(200);
    const plainBody = (await plainRes.json()) as Record<string, unknown>;
    expect(plainBody.total).toBe(156);
    expect("tab_counts" in plainBody).toBe(false);

    // 2. REST with tab=needs_you & include_tab_counts=true (omitting tab_actor -> falls back to principal actor)
    const needsYouRes = await app.request(
      "/api/v1/tasks?tab=needs_you&include_tab_counts=true&limit=5",
      {
        headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
      },
    );
    expect(needsYouRes.status).toBe(200);
    const needsYouBody = ListTasksOutputSchema.parse(await needsYouRes.json());
    expect(needsYouBody.total).toBe(12);
    expect(needsYouBody.tasks).toHaveLength(5);
    expect(needsYouBody.has_more).toBe(true);
    expect(needsYouBody.next_cursor).toBeDefined();
    expect(needsYouBody.tab_counts).toEqual({
      needs_you: 12,
      waiting_on_agents: 4,
      created_by_me: 4,
      done: 140,
      all: 156,
    });

    // Follow cursor for next page of needs_you
    const page2Res = await app.request(
      `/api/v1/tasks?tab=needs_you&include_tab_counts=true&limit=10&cursor=${encodeURIComponent(needsYouBody.next_cursor ?? "")}`,
      {
        headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
      },
    );
    expect(page2Res.status).toBe(200);
    const page2Body = ListTasksOutputSchema.parse(await page2Res.json());
    expect(page2Body.tasks).toHaveLength(7);
    expect(page2Body.has_more).toBe(false);
    expect(page2Body.total).toBe(12);

    // 3. Project filter + assignee ignored for needs_you count
    const omAssigneeRes = await app.request(
      `/api/v1/tasks?project=${encodeURIComponent("projects/om")}&assignee=${encodeURIComponent(agent)}&tab=waiting_on_agents&tab_actor=${encodeURIComponent(human)}&include_tab_counts=true`,
      {
        headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
      },
    );
    expect(omAssigneeRes.status).toBe(200);
    const omAssigneeBody = ListTasksOutputSchema.parse(await omAssigneeRes.json());
    expect(omAssigneeBody.total).toBe(3);
    expect(omAssigneeBody.tasks).toHaveLength(3);
    expect(omAssigneeBody.tab_counts).toEqual({
      needs_you: 7, // assignee=agent:coder ignored for needs_you!
      waiting_on_agents: 3,
      created_by_me: 3,
      done: 80,
      all: 83,
    });

    // 4. Invalid tab rejected with 400 INVALID_INPUT
    const badTabRes = await app.request("/api/v1/tasks?tab=nonexistent", {
      headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
    });
    expect(badTabRes.status).toBe(400);
    const badTabBody = (await badTabRes.json()) as { error: { code: string } };
    expect(badTabBody.error.code).toBe("INVALID_INPUT");

    // 5. Invalid tab_actor rejected with 400 INVALID_ID
    const badActorRes = await app.request("/api/v1/tasks?tab=needs_you&tab_actor=bad-actor", {
      headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
    });
    expect(badActorRes.status).toBe(400);
    const badActorBody = (await badActorRes.json()) as { error: { code: string } };
    expect(badActorBody.error.code).toBe("INVALID_ID");

    // 6. Core HTTP client forwards tab, tab_actor, include_tab_counts and returns tab_counts
    const client = createLoredeskClient({
      baseUrl: "http://127.0.0.1",
      headers: { host: "127.0.0.1", [ACTOR_HEADER]: human },
      fetch: async (input, init) =>
        app.request(input instanceof Request ? input : new Request(input, init)),
    });
    const clientRes = await client.tasks.list({
      tab: "needs_you",
      tab_actor: human,
      include_tab_counts: true,
      limit: 50,
    });
    expect(clientRes.total).toBe(12);
    expect(clientRes.tasks).toHaveLength(12);
    expect(clientRes.tab_counts?.needs_you).toBe(12);
    expect(clientRes.tab_counts?.done).toBe(140);

    // 7. MCP task_list falls back to caller actor when tab_actor is omitted
    const mcpRes = ListTasksOutputSchema.parse(
      await callTool(desk, human, "task_list", {
        tab: "needs_you",
        include_tab_counts: true,
      }),
    );
    expect(mcpRes.total).toBe(12);
    expect(mcpRes.tasks).toHaveLength(12);
    expect(mcpRes.tab_counts?.needs_you).toBe(12);
  });
});
