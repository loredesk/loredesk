import {
  AgentCoordinationOutputSchema,
  createDesk,
  createFakeClock,
  createLoredeskClient,
  ErrorEnvelopeSchema,
  LoredeskClientError,
  openDatabase,
  TaskHandoffOutputSchema,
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

describe("Multi-agent coordination & atomic handoff contracts (REST, MCP, OpenAPI, ACL, publicRead, SSE)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startServer(authMode: "local" | "token" | "public-read") {
    const clock = createFakeClock("2026-12-20T08:00:00.000Z");
    const storage = await openDatabase({ clock });
    const desk = createDesk({ storage, clock });
    const patryk = await desk.actors.addActor("human:patryk", {
      name: "Patryk",
      withToken: true,
    });
    const researcher = await desk.actors.addActor("agent:researcher", {
      name: "researcher",
      withToken: true,
    });
    const kowal = await desk.actors.addActor("agent:kowal", {
      name: "kowal",
      withToken: true,
    });
    const observer = await desk.actors.addActor("agent:observer", {
      name: "observer",
      withToken: true,
    });

    const server = await startNodeServer({
      desk,
      authMode,
      port: 0,
      host: "127.0.0.1",
      uiDir: false,
    });
    cleanups.push(async () => {
      await server.close();
      await desk.close();
    });

    return { desk, clock, server, patryk, researcher, kowal, observer };
  }

  it("exposes REST, MCP, OpenAPI 3.1, and createLoredeskClient contracts with 409 HANDOFF_CONFLICT", async () => {
    const { desk, clock, server, patryk } = await startServer("token");
    const token = patryk.token as string;
    const client = createLoredeskClient({ baseUrl: server.url, token });

    // OpenAPI 3.1 includes both new paths and schemas
    const specRes = await fetch(`${server.url}/api/v1/openapi.json`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };
    expect(spec.paths["/api/v1/agents/coordination"]).toBeDefined();
    expect(spec.paths["/api/v1/tasks/{id}/handoff"]).toBeDefined();
    expect(spec.components.schemas.AgentCoordinationOutput).toBeDefined();
    expect(spec.components.schemas.RestTaskHandoffBody).toBeDefined();
    expect(spec.components.schemas.TaskHandoffOutput).toBeDefined();

    // Seed stale claim + waiting chain
    await desk.projects.projectCreate("human:patryk", {
      slug: "v06",
      title: "v0.6",
      goal: "Ship coordination",
    });
    const task = await desk.tasks.taskCreate("human:patryk", {
      title: "Audit WAL locks",
      body: "Check contention",
      project: "projects/v06",
      priority: 1,
    });
    const claimed = await desk.tasks.taskClaim("agent:researcher", {
      id: task.id,
      lease_seconds: 7200,
    });
    const waitingTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Downstream waiting task",
      body: "Needs schema approval",
      project: "projects/v06",
      assignee: "agent:kowal",
    });
    await desk.tasks.taskCreate("agent:kowal", {
      title: "Approve schema",
      body: "Waiting on Patryk",
      project: "projects/v06",
      assignee: "human:patryk",
      blocks: waitingTask.id,
    });

    clock.advance(3 * 3600 * 1000); // 3h inactivity -> stale

    // createLoredeskClient agents.coordination
    const snap = await client.agents.coordination({ stale_after_hours: 2 });
    expect(snap.summary.stale_claims).toBe(1);
    expect(snap.summary.waiting_chains).toBe(1);
    expect(snap.stale_claims[0]?.id).toBe(task.id);

    // 409 HANDOFF_CONFLICT via client
    await expect(
      client.tasks.handoff(task.id, {
        action: "reassign",
        to_actor: "agent:kowal",
        expected_lease_owner: "agent:nobody",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(LoredeskClientError);
      if (!(err instanceof LoredeskClientError)) return false;
      expect(err.status).toBe(409);
      expect(err.code).toBe("HANDOFF_CONFLICT");
      expect(err.details?.current_lease_owner).toBe("agent:researcher");
      return true;
    });

    // Valid handoff via client
    const handed = await client.tasks.handoff(task.id, {
      action: "reassign",
      to_actor: "agent:kowal",
      expected_lease_owner: "agent:researcher",
      expected_version: claimed.task.version,
      note: "Take over WAL audit",
    });
    expect(handed.lease_owner).toBe("agent:kowal");
    expect(handed.previous_lease_owner).toBe("agent:researcher");

    // MCP client: agent_coordination & task_handoff
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    const mcp = new Client({ name: "coord-test", version: "0.1.0" });
    await mcp.connect(transport);
    cleanups.push(() => mcp.close());

    const mcpSnapRaw = (await mcp.callTool({
      name: "agent_coordination",
      arguments: { stale_after_hours: 2 },
    })) as ToolCallResult;
    expect(mcpSnapRaw.isError).not.toBe(true);
    const mcpSnap = AgentCoordinationOutputSchema.parse(parseToolJson(mcpSnapRaw));
    expect(mcpSnap.summary.claimed_tasks).toBe(1);

    const mcpReleaseRaw = (await mcp.callTool({
      name: "task_handoff",
      arguments: {
        id: task.id,
        action: "release",
        to_actor: null,
        expected_lease_owner: "agent:kowal",
        expected_version: handed.version,
        note: "Return to queue",
      },
    })) as ToolCallResult;
    expect(mcpReleaseRaw.isError).not.toBe(true);
    const mcpReleased = TaskHandoffOutputSchema.parse(parseToolJson(mcpReleaseRaw));
    expect(mcpReleased.state).toBe("open");
    expect(mcpReleased.lease_owner).toBeNull();
  });

  it("enforces ACL and publicRead isolation across REST, MCP, and live SSE task.handed_off / task.released", async () => {
    const { desk, server, patryk, observer } = await startServer("public-read");
    const patrykToken = patryk.token as string;
    const observerToken = observer.token as string;

    await desk.projects.projectCreate("human:patryk", {
      slug: "public-work",
      title: "Public Work",
      goal: "Open",
    });
    await desk.projects.projectCreate("human:patryk", {
      slug: "private-work",
      title: "Private Work",
      goal: "Hidden",
    });

    const pubTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Public handoff task",
      body: "Visible",
      project: "projects/public-work",
    });
    const privTask = await desk.tasks.taskCreate("human:patryk", {
      title: "SECRET private handoff task",
      body: "Classified",
      project: "projects/private-work",
    });
    await desk.tasks.taskClaim("agent:researcher", { id: pubTask.id });
    await desk.tasks.taskClaim("agent:researcher", { id: privTask.id });

    // Hide private-work from observer and anonymous, and make public-work read-only for observer
    await desk.acl.set("agent:observer", "projects/private-work", "none");
    await desk.acl.set("agent:observer", "projects/public-work", "read");
    await desk.acl.set("agent:anonymous", "projects/private-work", "none");

    // 1. Anonymous REST: GET /api/v1/agents/coordination succeeds without secret; POST handoff is 403 PUBLIC_READ_ONLY
    const anonCoordRes = await fetch(`${server.url}/api/v1/agents/coordination`);
    expect(anonCoordRes.status).toBe(200);
    const anonCoordText = await anonCoordRes.text();
    expect(anonCoordText).not.toContain("SECRET private");
    expect(anonCoordText).not.toContain(privTask.id);
    const anonCoord = AgentCoordinationOutputSchema.parse(JSON.parse(anonCoordText));
    expect(anonCoord.summary.claimed_tasks).toBe(1);

    const anonHandoffRes = await fetch(`${server.url}/api/v1/tasks/${pubTask.id}/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "release" }),
    });
    expect(anonHandoffRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonHandoffRes.json()).error.code).toBe(
      "PUBLIC_READ_ONLY",
    );

    // 2. Observer (read-only on public-work, none on private-work): gets 403 FORBIDDEN on public task, 404 NOT_FOUND on private task
    const obsPubHandoff = await fetch(`${server.url}/api/v1/tasks/${pubTask.id}/handoff`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${observerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "release" }),
    });
    expect(obsPubHandoff.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await obsPubHandoff.json()).error.code).toBe("FORBIDDEN");

    const obsPrivHandoff = await fetch(`${server.url}/api/v1/tasks/${privTask.id}/handoff`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${observerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "release" }),
    });
    expect(obsPrivHandoff.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await obsPrivHandoff.json()).error.code).toBe("NOT_FOUND");

    // 3. Live SSE stream delivers task.handed_off & task.released for public task, NEVER for private task, and strips private notes for anonymous
    const abortAnon = new AbortController();
    const abortObs = new AbortController();
    cleanups.push(() => {
      abortAnon.abort();
      abortObs.abort();
    });

    const sseUrl = `${server.url}/api/v1/events/stream?types=task.handed_off,task.released`;
    const [anonStreamRes, obsStreamRes] = await Promise.all([
      fetch(sseUrl, { signal: abortAnon.signal }),
      fetch(sseUrl, {
        headers: { authorization: `Bearer ${observerToken}` },
        signal: abortObs.signal,
      }),
    ]);
    expect(anonStreamRes.status).toBe(200);
    expect(obsStreamRes.status).toBe(200);

    const readEvents = async (res: Response, expectedCount: number): Promise<string[]> => {
      const reader = res.body?.getReader();
      if (!reader) return [];
      const decoder = new TextDecoder();
      let buf = "";
      const frames: string[] = [];
      try {
        while (frames.length < expectedCount) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop() ?? "";
          for (const part of parts) {
            if (part.includes("data:")) frames.push(part);
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return frames;
    };

    const anonFramesPromise = readEvents(anonStreamRes, 2);
    const obsFramesPromise = readEvents(obsStreamRes, 2);

    // Wait briefly for SSE subscriptions to attach
    await new Promise((r) => setTimeout(r, 50));

    // Mutate private task first (must NOT be delivered to either observer or anonymous!)
    await fetch(`${server.url}/api/v1/tasks/${privTask.id}/handoff`, {
      method: "POST",
      headers: { authorization: `Bearer ${patrykToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "reassign",
        to_actor: "agent:kowal",
        note: "PRIVATE-NOTE-XYZ",
      }),
    });

    // Mutate public task twice (reassign -> task.handed_off, then release -> task.released)
    await fetch(`${server.url}/api/v1/tasks/${pubTask.id}/handoff`, {
      method: "POST",
      headers: { authorization: `Bearer ${patrykToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "reassign",
        to_actor: "agent:kowal",
        note: "SECRET-HANDOFF-NOTE-123",
      }),
    });
    await fetch(`${server.url}/api/v1/tasks/${pubTask.id}/handoff`, {
      method: "POST",
      headers: { authorization: `Bearer ${patrykToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "release",
        to_actor: null,
        note: "SECRET-RELEASE-REASON-456",
      }),
    });

    const [anonFrames, obsFrames] = await Promise.all([anonFramesPromise, obsFramesPromise]);
    const anonJoined = anonFrames.join("\n");
    const obsJoined = obsFrames.join("\n");

    expect(anonJoined).toContain("event: task.handed_off");
    expect(anonJoined).toContain("event: task.released");
    expect(anonJoined).not.toContain(privTask.id);
    expect(anonJoined).not.toContain("PRIVATE-NOTE-XYZ");
    // Anonymous public-read must not expose private handoff notes or release reasons
    expect(anonJoined).not.toContain("SECRET-HANDOFF-NOTE-123");
    expect(anonJoined).not.toContain("SECRET-RELEASE-REASON-456");

    expect(obsJoined).toContain("event: task.handed_off");
    expect(obsJoined).toContain("event: task.released");
    expect(obsJoined).not.toContain(privTask.id);
    expect(obsJoined).not.toContain("PRIVATE-NOTE-XYZ");
  });

  it("rejects anonymous GET /api/v1/agents/coordination with 401 in token mode", async () => {
    const clock = createFakeClock("2026-12-20T08:00:00.000Z");
    const storage = await openDatabase({ clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const app = createApp({ desk, authMode: "token", uiDir: false });
    const res = await app.request("/api/v1/agents/coordination");
    expect(res.status).toBe(401);
  });
});
