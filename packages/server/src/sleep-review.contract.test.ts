import {
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  generateOpenApiSpec,
  openDatabase,
  SleepApproveOutputSchema,
  SleepApproveSafeOutputSchema,
  SleepBriefOutputSchema,
  SleepRejectOutputSchema,
  SleepRevertOutputSchema,
  SleepRunOutputSchema,
  TOOL_CONTRACTS,
} from "@loredesk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER } from "./actor.js";
import { createApp } from "./app.js";
import { createMcpServer } from "./mcp/server.js";
import {
  collectServerSleepSecrets,
  redactSleepSecrets,
  type SleepRunner,
} from "./rest/sleep-redact.js";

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

describe("Morning Brief & sleep_review contract tests", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function seedProposals(desk: ReturnType<typeof createDesk>) {
    await desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
    await desk.actors.grantRole("agent:sleeper", "sleeper");
    const writer = await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });
    const owner = await desk.actors.addActor("human:patryk", { name: "Patryk", withToken: true });

    await desk.changes.write("agent:writer", {
      id: "legacy/v01-doc",
      type: "Guide",
      title: "Legacy v0.1",
      body: "Old v0.1 instructions.",
      status: "published",
    });
    await desk.changes.write("human:patryk", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Starter: 1 seat.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "secret/board-plan",
      type: "Plan",
      title: "Board Plan",
      body: "Confidential plan.",
      status: "published",
    });

    // Simple ID safe proposal
    await desk.changes.transact("agent:sleeper", "sleep", "seed sleep proposal", async (scope) => {
      await scope.put("sp-101", {
        type: "SleepProposal",
        title: "Mark legacy/v01-doc stale",
        tags: ["sleep", "proposal", "stale"],
        status: "draft",
        body: "Unverified for 120 days.",
        extra: {
          proposal: {
            kind: "stale",
            status: "pending",
            sleep_id: 1,
            targets: ["legacy/v01-doc"],
            why: "Superseded by v0.4 guide.",
          },
        },
      });
    });

    // Path-slashed ID proposal targeting human-authored concept
    await desk.changes.transact("agent:sleeper", "sleep", "seed sleep proposal", async (scope) => {
      await scope.put("sleep/proposals/1", {
        type: "SleepProposal",
        title: "Update company/pricing wording",
        tags: ["sleep", "proposal", "rewrite"],
        status: "draft",
        body: "Clarify seat tiers.",
        extra: {
          proposal: {
            kind: "rewrite",
            status: "pending",
            sleep_id: 1,
            targets: ["company/pricing"],
            proposed_body: "Starter: 1 seat.\nTeam: up to 10 seats.",
            why: "Clarify Team tier cap.",
          },
        },
      });
    });

    // Secret-targeted proposal for ACL isolation tests
    await desk.changes.transact("agent:sleeper", "sleep", "seed sleep proposal", async (scope) => {
      await scope.put("sleep/proposals/secret-1", {
        type: "SleepProposal",
        title: "Flag secret board plan stale",
        tags: ["sleep", "proposal", "stale"],
        status: "draft",
        body: "Old board plan.",
        extra: {
          proposal: {
            kind: "stale",
            status: "pending",
            sleep_id: 1,
            targets: ["secret/board-plan"],
            why: "Outdated quarter.",
          },
        },
      });
    });

    return {
      writerToken: writer.token as string,
      ownerToken: owner.token as string,
    };
  }

  it("exposes REST /api/v1/sleep/* routes with simple & URL-encoded IDs, bulk-approve ordering, and OpenAPI 3.1 docs", async () => {
    const clock = createFakeClock("2026-12-20T04:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await seedProposals(desk);

    const app = createApp({ desk, env: {} });

    // OpenAPI 3.1 includes all 6 /api/v1/sleep/* paths
    const spec = generateOpenApiSpec();
    expect(spec.paths["/api/v1/sleep/brief"]).toBeDefined();
    expect(spec.paths["/api/v1/sleep/proposals/bulk-approve"]).toBeDefined();
    expect(spec.paths["/api/v1/sleep/proposals/{id}/approve"]).toBeDefined();
    expect(spec.paths["/api/v1/sleep/proposals/{id}/reject"]).toBeDefined();
    expect(spec.paths["/api/v1/sleep/proposals/{id}/revert"]).toBeDefined();
    expect(spec.paths["/api/v1/sleep/run"]).toBeDefined();

    const localHeaders = (extra: Record<string, string> = {}) => ({
      host: "127.0.0.1:4747",
      [ACTOR_HEADER]: "human:patryk",
      ...extra,
    });

    // GET /api/v1/sleep/brief
    const briefRes = await app.request("/api/v1/sleep/brief", {
      headers: localHeaders(),
    });
    expect(briefRes.status).toBe(200);
    const brief = SleepBriefOutputSchema.parse(await briefRes.json());
    expect(brief.sleeper_configured).toBe(false);
    expect(brief.counts.pending).toBe(3);
    expect(brief.counts.safe_pending).toBe(2);

    // POST /api/v1/sleep/proposals/bulk-approve does NOT collide with :id routes
    const bulkRes = await app.request("/api/v1/sleep/proposals/bulk-approve", {
      method: "POST",
      headers: localHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ proposal_ids: ["sp-101", "sleep/proposals/1"], only_safe: true }),
    });
    expect(bulkRes.status).toBe(200);
    const bulk = SleepApproveSafeOutputSchema.parse(await bulkRes.json());
    expect(bulk.approved.map((a) => a.proposal_id)).toEqual(["sp-101"]);
    expect(bulk.skipped).toEqual([{ proposal_id: "sleep/proposals/1", reason: "human_protected" }]);

    // POST /api/v1/sleep/proposals/:id/approve with URL-encoded slashed ID
    const approveRes = await app.request(
      `/api/v1/sleep/proposals/${encodeURIComponent("sleep/proposals/1")}/approve`,
      {
        method: "POST",
        headers: localHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ body: "Starter: 1 seat.\nTeam: 12 seats.", note: "Edited in UI" }),
      },
    );
    expect(approveRes.status).toBe(200);
    const approved = SleepApproveOutputSchema.parse(await approveRes.json());
    expect(approved.proposal_id).toBe("sleep/proposals/1");
    expect(approved.status).toBe("approved");
    expect((await desk.changes.read({ ids: ["company/pricing"] })).concepts[0]?.body).toBe(
      "Starter: 1 seat.\nTeam: 12 seats.",
    );

    // POST /api/v1/sleep/proposals/:id/revert with URL-encoded slashed ID
    const revertRes = await app.request(
      `/api/v1/sleep/proposals/${encodeURIComponent("sleep/proposals/1")}/revert`,
      {
        method: "POST",
        headers: localHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({}),
      },
    );
    expect(revertRes.status).toBe(200);
    const reverted = SleepRevertOutputSchema.parse(await revertRes.json());
    expect(reverted.status).toBe("reverted");
    expect((await desk.changes.read({ ids: ["company/pricing"] })).concepts[0]?.body).toBe(
      "Starter: 1 seat.",
    );

    // POST /api/v1/sleep/proposals/:id/reject with URL-encoded slashed ID
    const rejectRes = await app.request(
      `/api/v1/sleep/proposals/${encodeURIComponent("sleep/proposals/secret-1")}/reject`,
      {
        method: "POST",
        headers: localHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ reason: "Still accurate" }),
      },
    );
    expect(rejectRes.status).toBe(200);
    const rejected = SleepRejectOutputSchema.parse(await rejectRes.json());
    expect(rejected.status).toBe("rejected");
    expect(rejected.proposal.reject_reason).toBe("Still accurate");
  });

  it("shares state 1:1 between MCP sleep_review and REST, and enforces ACL isolation", async () => {
    const clock = createFakeClock("2026-12-20T04:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const { writerToken } = await seedProposals(desk);
    await desk.acl.set("agent:writer", "secret/", "none");

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({ desk, actor: "agent:writer", authenticated: true });
    const client = new Client({ name: "sleep-review-mcp-test", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    // MCP orient shows sleep_brief with only ACL-visible proposals (2, not 3)
    const orientRaw = (await client.callTool({ name: "orient", arguments: {} })) as ToolCallResult;
    expect(orientRaw.isError).not.toBe(true);
    const orientOut = TOOL_CONTRACTS.orient.output.parse(parseToolJson(orientRaw));
    expect(orientOut.sleep_brief?.pending_proposals).toBe(2);
    expect(orientOut.sleep_brief?.safe_proposals).toBe(1);

    // MCP sleep_review list omits secret proposal
    const listRaw = (await client.callTool({
      name: "sleep_review",
      arguments: { action: "list" },
    })) as ToolCallResult;
    expect(listRaw.isError).not.toBe(true);
    const listOut = SleepBriefOutputSchema.parse(parseToolJson(listRaw));
    expect(listOut.proposals.map((p) => p.id)).not.toContain("sleep/proposals/secret-1");

    // MCP sleep_review approve on hidden secret proposal -> NOT_FOUND
    const hiddenErrRaw = (await client.callTool({
      name: "sleep_review",
      arguments: { action: "approve", proposal_id: "sleep/proposals/secret-1" },
    })) as ToolCallResult;
    expect(hiddenErrRaw.isError).toBe(true);
    expect(ErrorEnvelopeSchema.parse(parseToolJson(hiddenErrRaw)).error.code).toBe("NOT_FOUND");

    // MCP sleep_review approve_safe approves sp-101 and skips human-protected sleep/proposals/1
    const safeRaw = (await client.callTool({
      name: "sleep_review",
      arguments: { action: "approve_safe" },
    })) as ToolCallResult;
    expect(safeRaw.isError).not.toBe(true);
    const safeOut = SleepApproveSafeOutputSchema.parse(parseToolJson(safeRaw));
    expect(safeOut.approved.map((a) => a.proposal_id)).toEqual(["sp-101"]);
    expect(safeOut.skipped).toEqual([
      { proposal_id: "sleep/proposals/1", reason: "human_protected" },
    ]);

    // REST sees the exact same updated state (sp-101 is no longer pending)
    const app = createApp({ desk, authMode: "token" });
    const restBriefRes = await app.request("/api/v1/sleep/brief", {
      headers: { authorization: `Bearer ${writerToken}` },
    });
    expect(restBriefRes.status).toBe(200);
    const restBrief = SleepBriefOutputSchema.parse(await restBriefRes.json());
    expect(restBrief.proposals.map((p) => p.id)).toEqual(["sleep/proposals/1"]);

    // MCP revert unwinds sp-101
    const revertRaw = (await client.callTool({
      name: "sleep_review",
      arguments: { action: "revert", proposal_id: "sp-101" },
    })) as ToolCallResult;
    expect(revertRaw.isError).not.toBe(true);
    const revertOut = SleepRevertOutputSchema.parse(parseToolJson(revertRaw));
    expect(revertOut.status).toBe("reverted");
  });

  it("handles POST /api/v1/sleep/run 422 unconfigured, 409 SLEEP_IN_PROGRESS, and strict secret redaction", async () => {
    const clock = createFakeClock("2026-12-20T04:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());
    await desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
    await desk.actors.grantRole("agent:sleeper", "sleeper");
    await desk.changes.write("agent:sleeper", {
      id: "company/note",
      type: "Note",
      body: "Initial note.",
    });

    const localJsonHeaders = {
      host: "127.0.0.1:4747",
      [ACTOR_HEADER]: "human:patryk",
      "content-type": "application/json",
    };

    // 1. Unconfigured -> 422 SLEEPER_NOT_CONFIGURED
    const unconfiguredApp = createApp({ desk, env: {} });
    const unconfRes = await unconfiguredApp.request("/api/v1/sleep/run", {
      method: "POST",
      headers: localJsonHeaders,
      body: JSON.stringify({}),
    });
    expect(unconfRes.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(await unconfRes.json()).error.code).toBe(
      "SLEEPER_NOT_CONFIGURED",
    );

    // 2. Configured runner leaking secrets in BOTH error and success -> strictly redacted!
    const secretEnv = {
      OPENAI_API_KEY: "sk-proj-supersecretkey9999",
      LOREDESK_SLEEP_BASE_URL:
        "https://user:topsecretpass@llm.example.com/v1?api_key=myapikey123&token=tok987",
    };

    const leakyErrorRunner: SleepRunner = {
      isConfigured: () => true,
      async run() {
        throw new Error(
          "Provider failed: Authorization: Bearer eyJ_secret_bearer_token_123 " +
            "url=https://user:topsecretpass@llm.example.com/v1?access_token=acc123&refresh_token=ref456&id_token=idt789&client_secret=csec000&apikey=ak555&secret=shhh111&password=pw222 " +
            "key=sk-proj-supersecretkey9999 sk-ant-othersecret42",
        );
      },
    };
    const errorApp = createApp({ desk, env: secretEnv, sleepRunner: leakyErrorRunner });
    const errRes = await errorApp.request("/api/v1/sleep/run", {
      method: "POST",
      headers: localJsonHeaders,
      body: JSON.stringify({}),
    });
    expect(errRes.status).toBe(500);
    const errText = await errRes.text();
    for (const secret of [
      "sk-proj-supersecretkey9999",
      "sk-ant-othersecret42",
      "eyJ_secret_bearer_token_123",
      "topsecretpass",
      "myapikey123",
      "tok987",
      "acc123",
      "ref456",
      "idt789",
      "csec000",
      "ak555",
      "shhh111",
      "pw222",
    ]) {
      expect(errText).not.toContain(secret);
    }
    expect(errText).toContain("[REDACTED]");

    const leakySuccessRunner: SleepRunner = {
      isConfigured: () => true,
      async run() {
        return {
          status: "completed",
          sleep_id: 1,
          applied: 0,
          proposals_created: 1,
          summary:
            "Ran with Bearer my_bearer_999 and sk-live-secret9999 and https://alice:pass123@host/v1?token=abc999",
        };
      },
    };
    const okApp = createApp({ desk, env: secretEnv, sleepRunner: leakySuccessRunner });
    const okRes = await okApp.request("/api/v1/sleep/run", {
      method: "POST",
      headers: localJsonHeaders,
      body: JSON.stringify({}),
    });
    expect(okRes.status).toBe(200);
    const okBody = SleepRunOutputSchema.parse(await okRes.json());
    expect(okBody.summary).not.toContain("my_bearer_999");
    expect(okBody.summary).not.toContain("sk-live-secret9999");
    expect(okBody.summary).not.toContain("pass123");
    expect(okBody.summary).not.toContain("abc999");

    // 3. Running sleep in DB -> 409 SLEEP_IN_PROGRESS
    await desk.sleep.begin("agent:sleeper");
    const busyRes = await okApp.request("/api/v1/sleep/run", {
      method: "POST",
      headers: localJsonHeaders,
      body: JSON.stringify({}),
    });
    expect(busyRes.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(await busyRes.json()).error.code).toBe("SLEEP_IN_PROGRESS");
  });

  it("enforces human-or-sleeper role and unrestricted full-desk ACL on POST /api/v1/sleep/run", async () => {
    const clock = createFakeClock("2026-12-20T04:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const limitedAgent = await desk.actors.addActor("agent:limited", {
      name: "Limited Agent",
      withToken: true,
    });
    const workerAgent = await desk.actors.addActor("agent:worker", {
      name: "Worker Agent",
      withToken: true,
    });
    const limitedHuman = await desk.actors.addActor("human:limited", {
      name: "Limited Human",
      withToken: true,
    });
    const ownerHuman = await desk.actors.addActor("human:owner", {
      name: "Owner Human",
      withToken: true,
    });
    const sleeperAgent = await desk.actors.addActor("agent:sleeper", {
      name: "Sleeper Agent",
      withToken: true,
    });
    await desk.actors.grantRole("agent:sleeper", "sleeper");
    await desk.acl.set("agent:limited", "secret/", "none");
    await desk.acl.set("human:limited", "secret/", "none");

    let runCalls = 0;
    const spyRunner: SleepRunner = {
      isConfigured: () => true,
      async run() {
        runCalls += 1;
        return {
          status: "completed",
          sleep_id: runCalls,
          applied: 0,
          proposals_created: 0,
          summary: "Spy sleep pass completed.",
        };
      },
    };

    const app = createApp({ desk, authMode: "token", sleepRunner: spyRunner });
    const unconfiguredApp = createApp({ desk, authMode: "token", env: {} });

    const postRun = (targetApp: ReturnType<typeof createApp>, token: string) =>
      targetApp.request("/api/v1/sleep/run", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });

    // Unauthorized callers get 403 FORBIDDEN on both configured and unconfigured servers
    for (const deniedToken of [
      limitedAgent.token as string,
      workerAgent.token as string,
      limitedHuman.token as string,
    ]) {
      const res = await postRun(app, deniedToken);
      expect(res.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("FORBIDDEN");

      const unconfRes = await postRun(unconfiguredApp, deniedToken);
      expect(unconfRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await unconfRes.json()).error.code).toBe("FORBIDDEN");
    }
    expect(runCalls).toBe(0);

    // Unrestricted human -> 200, runner called
    const humanRes = await postRun(app, ownerHuman.token as string);
    expect(humanRes.status).toBe(200);
    expect(SleepRunOutputSchema.parse(await humanRes.json()).status).toBe("completed");
    expect(runCalls).toBe(1);

    // Unrestricted sleeper-role agent -> 200, runner called
    const sleeperRes = await postRun(app, sleeperAgent.token as string);
    expect(sleeperRes.status).toBe(200);
    expect(SleepRunOutputSchema.parse(await sleeperRes.json()).status).toBe("completed");
    expect(runCalls).toBe(2);

    // Authorization still runs before SLEEP_IN_PROGRESS
    await desk.changes.write("human:owner", {
      id: "company/note",
      type: "Note",
      body: "Triggerable change.",
    });
    await desk.sleep.begin("agent:sleeper");
    for (const deniedToken of [
      limitedAgent.token as string,
      workerAgent.token as string,
      limitedHuman.token as string,
    ]) {
      const busyDeniedRes = await postRun(app, deniedToken);
      expect(busyDeniedRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await busyDeniedRes.json()).error.code).toBe("FORBIDDEN");
    }
    expect(runCalls).toBe(2);
  });

  it("redacts non-prefixed secrets from XAI_API_KEY, LOREDESK_ADMIN_TOKEN, and GITHUB_TOKEN", () => {
    const xaiSecret = "opaque-xai-secret-value-111";
    const adminSecret = "opaque-admin-token-value-222";
    const githubSecret = "opaque-github-token-value-333";

    const secrets = collectServerSleepSecrets({
      XAI_API_KEY: xaiSecret,
      LOREDESK_ADMIN_TOKEN: adminSecret,
      GITHUB_TOKEN: githubSecret,
    });

    const leaked = `Provider error with ${xaiSecret}, admin ${adminSecret}, and github ${githubSecret}`;
    const redacted = redactSleepSecrets(leaked, secrets);

    expect(redacted).not.toContain(xaiSecret);
    expect(redacted).not.toContain(adminSecret);
    expect(redacted).not.toContain(githubSecret);
    expect(redacted).toBe(
      "Provider error with [REDACTED], admin [REDACTED], and github [REDACTED]",
    );
  });
});
