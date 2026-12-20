import {
  createDesk,
  createFakeClock,
  createLoredeskClient,
  ErrorEnvelopeSchema,
  generateOpenApiSpec,
  openDatabase,
  ProjectRoadmapOutputSchema,
  TaskListOutputSchema,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "../../../client/src/index.js";
import { createApp } from "../app.js";
import { createMcpServer } from "../mcp/server.js";

const HUMAN = "human:patryk";
const AGENT = "agent:dev";

interface ToolCallResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function setupServer(options: { authMode?: "local" | "public-read"; now?: string } = {}) {
  const clock = createFakeClock(options.now ?? "2026-12-20T10:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock });
  cleanups.push(() => desk.close());

  const app = createApp({
    desk,
    authMode: options.authMode ?? "local",
  });
  return { desk, app, clock };
}

function appFetch(app: ReturnType<typeof createApp>): typeof globalThis.fetch {
  return (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (!headers.has("host")) {
      headers.set("host", new URL(url).host);
    }
    const req = new Request(url, { ...init, headers });
    return Promise.resolve(app.fetch(req));
  };
}

describe("Issue #150 planning contracts (MCP, REST, OpenAPI 3.1, Clients)", () => {
  it("supports schedules, planning filters, and project_roadmap over MCP", async () => {
    const { desk } = await setupServer();
    const server = createMcpServer({ desk, actor: HUMAN });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "roadmap-mcp-test", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    cleanups.push(async () => {
      await mcp.close();
      await server.close();
    });

    const callOk = async (name: string, args: Record<string, unknown>) => {
      const res = (await mcp.callTool({ name, arguments: args })) as ToolCallResult;
      expect(res.isError, `MCP ${name} failed: ${res.content[0]?.text}`).not.toBe(true);
      return JSON.parse(res.content[0]?.text ?? "{}") as Record<string, unknown>;
    };
    const callErr = async (name: string, args: Record<string, unknown>) => {
      const res = (await mcp.callTool({ name, arguments: args })) as ToolCallResult;
      expect(res.isError).toBe(true);
      return ErrorEnvelopeSchema.parse(JSON.parse(res.content[0]?.text ?? "{}"));
    };

    await callOk("project_create", {
      slug: "om-plane",
      title: "OM Data Plane",
      goal: "Ship planning",
      kinds: ["epic", "story", "task"],
    });

    const epic = await callOk("task_create", {
      title: "E1 Ingestion",
      body: "Epic body",
      project: "projects/om-plane",
      kind: "epic",
    });

    // Invalid schedule rejected with INVALID_SCHEDULE
    const badRange = await callErr("task_create", {
      title: "Bad range",
      body: "",
      project: "projects/om-plane",
      start_date: "2026-12-30",
      due_date: "2026-12-20",
    });
    expect(badRange.error.code).toBe("INVALID_SCHEDULE");

    const t1 = await callOk("task_create", {
      title: "Overdue Kafka fix",
      body: "",
      project: "projects/om-plane",
      parent: epic.id,
      assignee: HUMAN,
      priority: 0,
      start_date: "2026-12-05",
      due_date: "2026-12-17",
      tags: ["kafka"],
    });
    const t2 = await callOk("task_create", {
      title: "Future milestone",
      body: "",
      project: "projects/om-plane",
      parent: epic.id,
      assignee: AGENT,
      due_date: "2027-01-10",
    });

    // Update schedule, priority, and tags via MCP task_update
    await callOk("task_update", {
      id: t2.id,
      due_date: "2027-01-12",
      priority: 1,
      tags_add: ["milestone"],
    });

    // Raw `due` still rejected in task_update
    const rawDueErr = await callErr("task_update", {
      id: t2.id,
      due: "2027-01-15",
    });
    expect(rawDueErr.error.code).toBe("INVALID_INPUT");

    // task_list with planning filters matches zod output schema
    const listRaw = await callOk("task_list", {
      project: "projects/om-plane",
      assignee: "human:",
      overdue: true,
    });
    const listParsed = TaskListOutputSchema.parse(listRaw);
    expect(listParsed.tasks.map((t) => t.id)).toEqual([t1.id]);
    expect(listParsed.tasks[0]?.schedule?.is_overdue).toBe(true);
    expect(listParsed.tasks[0]?.schedule?.days_overdue).toBe(3);

    // project_roadmap matches zod output schema
    const roadmapRaw = await callOk("project_roadmap", { project: "projects/om-plane" });
    const roadmap = ProjectRoadmapOutputSchema.parse(roadmapRaw);
    expect(roadmap.project_id).toBe("projects/om-plane");
    expect(roadmap.window).toEqual({ start_date: "2026-12-05", end_date: "2027-01-12" });
    expect(roadmap.summary.overdue_count).toBe(1);
    expect(roadmap.summary.blocked_on_human_count).toBe(1);
    expect(roadmap.epics[0]?.schedule_source).toBe("derived");
    expect(roadmap.epics[0]?.children.find((c) => c.id === t2.id)?.is_milestone).toBe(true);
  });

  it("supports REST routes, URL id forms, 400 INVALID_SCHEDULE, and typed clients", async () => {
    const { app } = await setupServer();
    const fetchImpl = appFetch(app);
    const headers = {
      host: "127.0.0.1:4747",
      "x-loredesk-actor": HUMAN,
      "content-type": "application/json",
    };

    // Create project + tasks via REST
    const projRes = await app.fetch(
      new Request("http://127.0.0.1:4747/api/v1/projects", {
        method: "POST",
        headers,
        body: JSON.stringify({
          slug: "rest-plan",
          title: "REST Plan",
          goal: "Verify REST",
          kinds: ["epic", "task"],
        }),
      }),
    );
    expect(projRes.status).toBe(201);

    const epicRes = await app.fetch(
      new Request("http://127.0.0.1:4747/api/v1/tasks", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Core Epic",
          body: "",
          project: "projects/rest-plan",
          kind: "epic",
        }),
      }),
    );
    expect(epicRes.status).toBe(201);
    const epic = (await epicRes.json()) as { id: string };

    // Bad calendar date -> 400 INVALID_SCHEDULE
    const badRes = await app.fetch(
      new Request("http://127.0.0.1:4747/api/v1/tasks", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Invalid",
          body: "",
          project: "projects/rest-plan",
          due_date: "2026-02-31",
        }),
      }),
    );
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_SCHEDULE",
    );

    // Typed @loredesk/client works end-to-end
    const pkgClient = createClient({
      baseUrl: "http://127.0.0.1:4747",
      actor: HUMAN,
      fetch: fetchImpl,
    });
    const child = await pkgClient.taskCreate({
      title: "API integration",
      body: "",
      project: "projects/rest-plan",
      parent: epic.id,
      assignee: AGENT,
      start_date: "2026-12-10",
      due_date: "2026-12-25",
      tags: ["api"],
    });
    await pkgClient.taskUpdate({
      id: child.id,
      due_date: "2026-12-30",
      priority: 1,
      tags_add: ["v06"],
    });

    const filteredTasks = await pkgClient.listTasks({
      project: "projects/rest-plan",
      assignee: "agent:",
      priority: 1,
      tag: "v06",
      has_due_date: true,
      due_after: "2026-12-20",
      due_before: "2026-12-31",
    });
    expect(filteredTasks.tasks.map((t) => t.id)).toEqual([child.id]);
    expect(filteredTasks.tasks[0]?.due_date).toBe("2026-12-30");

    // Verify all 3 URL forms for GET /api/v1/projects/{id}/roadmap
    for (const path of [
      "/api/v1/projects/projects/rest-plan/roadmap",
      "/api/v1/projects/projects%2Frest-plan/roadmap",
      "/api/v1/projects/rest-plan/roadmap",
    ]) {
      const res = await app.fetch(
        new Request(`http://127.0.0.1:4747${path}`, { headers: { host: "127.0.0.1:4747" } }),
      );
      expect(res.status, `GET ${path}`).toBe(200);
      const parsed = ProjectRoadmapOutputSchema.parse(await res.json());
      expect(parsed.project_id).toBe("projects/rest-plan");
      expect(parsed.window).toEqual({ start_date: "2026-12-10", end_date: "2026-12-30" });
    }

    // Invalid query date returns 400 INVALID_SCHEDULE
    const badQueryRes = await app.fetch(
      new Request("http://127.0.0.1:4747/api/v1/projects/rest-plan/roadmap?due_before=2026-13-01", {
        headers: { host: "127.0.0.1:4747" },
      }),
    );
    expect(badQueryRes.status).toBe(400);
    expect(((await badQueryRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_SCHEDULE",
    );

    // Typed @loredesk/client projectRoadmap()
    const clientRoadmap = await pkgClient.projectRoadmap("projects/rest-plan", { tag: "v06" });
    expect(clientRoadmap.summary.total_tasks).toBe(1);
    expect(clientRoadmap.epics[0]?.children.map((c) => c.id)).toEqual([child.id]);

    // Core createLoredeskClient projects.roadmap() & tasks.list()
    const coreClient = createLoredeskClient({
      baseUrl: "http://127.0.0.1:4747",
      fetch: fetchImpl,
      headers: { "x-loredesk-actor": HUMAN },
    });
    const coreRoadmap = await coreClient.projects.roadmap("projects/rest-plan", {
      assignee: "agent:",
    });
    expect(coreRoadmap.project_id).toBe("projects/rest-plan");
    expect(coreRoadmap.summary.total_tasks).toBe(1);
  });

  it("documents new endpoints, query params, and schedule schemas in OpenAPI 3.1", () => {
    const spec = generateOpenApiSpec();
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/api/v1/projects/{id}/roadmap"]).toBeDefined();
    expect(spec.components.schemas.ProjectRoadmapOutput).toBeDefined();

    const tasksGet = spec.paths["/api/v1/tasks"]?.get as {
      parameters: Array<{ name: string }>;
    };
    const paramNames = tasksGet.parameters.map((p) => p.name);
    for (const expected of [
      "status",
      "assignee",
      "priority",
      "tag",
      "q",
      "overdue",
      "has_due_date",
      "due_before",
      "due_after",
    ]) {
      expect(paramNames).toContain(expected);
    }

    const updateSchema = spec.components.schemas.RestTaskUpdateBody as {
      properties: Record<string, unknown>;
    };
    for (const field of ["start_date", "due_date", "priority", "tags_add", "tags_remove"]) {
      expect(updateSchema.properties).toHaveProperty(field);
    }

    const createSchema = spec.components.schemas.TaskCreateInput as {
      properties: Record<string, unknown>;
    };
    expect(createSchema.properties).toHaveProperty("start_date");
    expect(createSchema.properties).toHaveProperty("due_date");
  });
});
