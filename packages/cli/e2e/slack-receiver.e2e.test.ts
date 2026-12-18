import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { signWebhookPayload } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafeOutboundUrl,
  loadConfigFromEnv,
  type ReceiverLogger,
  resolveTokenActor,
  startReceiver,
  validateOutboundUrlSyntax,
} from "../../../examples/slack-receiver/receiver.js";

interface RecordedSlackMessage {
  authHeader: string | undefined;
  channel: string;
  text: string;
  blocks?: unknown[];
  returnedTs: string;
}

interface MockSlackServer {
  readonly url: string;
  readonly messages: RecordedSlackMessage[];
  close(): Promise<void>;
}

const SILENT_LOGGER: ReceiverLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function signSlackRequest(signingSecret: string, timestamp: number, rawBody: string): string {
  const digest = createHmac("sha256", signingSecret)
    .update(`v0:${String(timestamp)}:${rawBody}`, "utf8")
    .digest("hex");
  return `v0=${digest}`;
}

async function startMockSlackServer(): Promise<MockSlackServer> {
  const messages: RecordedSlackMessage[] = [];
  let msgCounter = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, "utf8"));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

      if (req.method === "POST" && pathname === "/api/chat.postMessage") {
        const parsed = JSON.parse(rawBody) as {
          channel: string;
          text: string;
          blocks?: unknown[];
        };
        msgCounter += 1;
        const ts = `1700000000.${String(msgCounter).padStart(6, "0")}`;
        const record: RecordedSlackMessage = {
          authHeader:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          channel: parsed.channel,
          text: parsed.text,
          returnedTs: ts,
        };
        if (parsed.blocks !== undefined) {
          record.blocks = parsed.blocks;
        }
        messages.push(record);
        const body = JSON.stringify({ ok: true, channel: parsed.channel, ts });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body, "utf8")),
        });
        res.end(body);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.once("listening", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
    server.listen(0, "127.0.0.1");
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/api`,
    messages,
    close: async () => {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await sleep(intervalMs);
  }
  const finalValue = await check();
  if (finalValue !== undefined) return finalValue;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function readReceiverStateThreads(
  statePath: string,
): Promise<Record<string, string> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as {
      threads?: Record<string, string>;
    };
    return parsed.threads;
  } catch {
    return undefined;
  }
}

describe("examples/slack-receiver", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupHarness(options?: { slackAllowedUsers?: string[]; slackTeamId?: string }) {
    const prevAllowPrivate = process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE;
    process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE = "1";
    cleanups.push(async () => {
      if (prevAllowPrivate === undefined) {
        delete process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE;
      } else {
        process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE = prevAllowPrivate;
      }
    });

    const dir = await mkdtemp(join(tmpdir(), "loredesk-slack-e2e-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const dbPath = join(dir, "lore.db");
    const statePath = join(dir, "slack-state.json");
    const webhookSecret = "whsec_e2e_test_signing_secret_0123456789";
    const slackBotToken = "xoxb-e2e-test-token";
    const slackSigningSecret = "slack_e2e_signing_secret_9876543210";
    const slackChannel = "C0123456789";

    const slack = await startMockSlackServer();
    cleanups.push(() => slack.close());

    const deskServer = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { tickIntervalMs: 50 },
    });
    cleanups.push(() => deskServer.close());

    const receiver = await startReceiver(
      {
        loredeskUrl: deskServer.url,
        loredeskActor: "human:local",
        loredeskWebhookSecret: webhookSecret,
        slackBotToken,
        slackSigningSecret,
        slackChannel,
        slackApiUrl: slack.url,
        host: "127.0.0.1",
        port: 0,
        statePath,
        allowPrivate: true,
        ...(options?.slackAllowedUsers !== undefined
          ? { slackAllowedUsers: options.slackAllowedUsers }
          : {}),
        ...(options?.slackTeamId !== undefined ? { slackTeamId: options.slackTeamId } : {}),
      },
      { logger: SILENT_LOGGER },
    );
    cleanups.push(() => receiver.close());

    const registerRes = await fetch(`${deskServer.url}/api/v1/webhooks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "human:local",
      },
      body: JSON.stringify({
        url: `${receiver.url}/loredesk/webhook`,
        kinds: ["task.created"],
        secret: webhookSecret,
      }),
    });
    expect(registerRes.status).toBe(201);

    return {
      deskServer,
      receiver,
      slack,
      statePath,
      webhookSecret,
      slackBotToken,
      slackSigningSecret,
      slackChannel,
    };
  }

  it("posts blocking human tasks to Slack, completes them on thread reply, and unblocks the agent", async () => {
    const {
      deskServer,
      receiver,
      slack,
      statePath,
      slackBotToken,
      slackSigningSecret,
      slackChannel,
    } = await setupHarness();

    // Agent orient cursor before creating tasks.
    const orientRes = await fetch(`${deskServer.url}/api/v1/orient`, {
      headers: { "X-Loredesk-Actor": "agent:sales" },
    });
    expect(orientRes.status).toBe(200);
    const orient = (await orientRes.json()) as { inbox_cursor: number };

    // Agent creates its own task and claims it.
    const ownCreateRes = await fetch(`${deskServer.url}/api/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "agent:sales",
      },
      body: JSON.stringify({
        title: "Prepare ACME quote",
        body: "Draft the quote and get discount approval.",
        assignee: "agent:sales",
      }),
    });
    expect(ownCreateRes.status).toBe(201);
    const ownTask = (await ownCreateRes.json()) as { id: string };

    const claimOwnRes = await fetch(`${deskServer.url}/api/v1/tasks/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "agent:sales",
      },
      body: JSON.stringify({ id: ownTask.id }),
    });
    expect(claimOwnRes.status).toBe(200);

    // Non-blocking human task -> should NOT trigger Slack.
    const nonBlockingRes = await fetch(`${deskServer.url}/api/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "agent:sales",
      },
      body: JSON.stringify({
        title: "Review quarterly notes",
        body: "No agent is blocked on this.",
        assignee: "human:local",
      }),
    });
    expect(nonBlockingRes.status).toBe(201);

    // Agent-assigned blocking task -> should NOT trigger Slack.
    const agentOwn2Res = await fetch(`${deskServer.url}/api/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "agent:sales",
      },
      body: JSON.stringify({
        title: "Check legal template",
        body: "Secondary task.",
        assignee: "agent:sales",
      }),
    });
    expect(agentOwn2Res.status).toBe(201);
    const agentOwn2 = (await agentOwn2Res.json()) as { id: string };

    const agentBlockingRes = await fetch(`${deskServer.url}/api/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "agent:sales",
      },
      body: JSON.stringify({
        title: "Ask legal bot",
        body: "Agent-to-agent block.",
        assignee: "agent:legal",
        blocks: agentOwn2.id,
      }),
    });
    expect(agentBlockingRes.status).toBe(201);

    // Blocking task for human:local (with Slack mrkdwn special chars to verify escaping).
    const askRes = await fetch(`${deskServer.url}/api/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Actor": "agent:sales",
      },
      body: JSON.stringify({
        title: "Approve 12% discount for ACME & <!channel>?",
        body: "Check <@U999> discount policy and reply with yes/no.",
        assignee: "human:local",
        blocks: ownTask.id,
      }),
    });
    expect(askRes.status).toBe(201);
    const askTask = (await askRes.json()) as { id: string };

    // Wait for the single Slack notification.
    const posted = await waitFor(() =>
      slack.messages.length === 1 ? slack.messages[0] : undefined,
    );
    expect(slack.messages).toHaveLength(1);
    expect(posted.authHeader).toBe(`Bearer ${slackBotToken}`);
    expect(posted.channel).toBe(slackChannel);
    expect(posted.text).toContain(askTask.id);
    expect(posted.text).toContain(ownTask.id);
    expect(posted.text).toContain("Approve 12% discount for ACME &amp; &lt;!channel&gt;?");
    expect(posted.text).toContain("&lt;@U999&gt;");
    expect(posted.text).not.toContain("<!channel>");
    expect(posted.text).not.toContain("<@U999>");
    expect(posted.text).toContain("Reply in this thread to answer and complete this task.");

    // Verify mapping was persisted in state file.
    const threadKey = `${slackChannel}:${posted.returnedTs}`;
    const mappedTaskId = await waitFor(
      async () => (await readReceiverStateThreads(statePath))?.[threadKey],
    );
    expect(mappedTaskId).toBe(askTask.id);

    // Helper to send signed Slack event_callback payloads.
    const postSlackEvent = async (bodyObj: Record<string, unknown>, tsOverride?: number) => {
      const rawBody = JSON.stringify(bodyObj);
      const ts = tsOverride ?? Math.floor(Date.now() / 1000);
      const sig = signSlackRequest(slackSigningSecret, ts, rawBody);
      return fetch(`${receiver.url}/slack/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Slack-Request-Timestamp": String(ts),
          "X-Slack-Signature": sig,
        },
        body: rawBody,
      });
    };

    // Ignored Slack events before the real reply:
    // 1. Unknown thread reply
    const unknownThreadRes = await postSlackEvent({
      type: "event_callback",
      event_id: "Ev_unknown_thread",
      event: {
        type: "message",
        channel: slackChannel,
        user: "U_HUMAN",
        text: "Hello unknown thread",
        ts: "1700000099.000002",
        thread_ts: "1700000099.000001",
      },
    });
    expect(unknownThreadRes.status).toBe(200);

    // 2. Bot message in the real thread
    const botMsgRes = await postSlackEvent({
      type: "event_callback",
      event_id: "Ev_bot_msg",
      event: {
        type: "message",
        channel: slackChannel,
        bot_id: "B_BOT",
        text: "Automated bot reply",
        ts: "1700000001.000002",
        thread_ts: posted.returnedTs,
      },
    });
    expect(botMsgRes.status).toBe(200);

    // 3. Top-level message (no thread_ts or thread_ts === ts)
    const topLevelRes = await postSlackEvent({
      type: "event_callback",
      event_id: "Ev_top_level",
      event: {
        type: "message",
        channel: slackChannel,
        user: "U_HUMAN",
        text: "Top-level chatter",
        ts: posted.returnedTs,
        thread_ts: posted.returnedTs,
      },
    });
    expect(topLevelRes.status).toBe(200);

    // 4. Subtype message (message_changed) in the real thread
    const subtypeRes = await postSlackEvent({
      type: "event_callback",
      event_id: "Ev_subtype",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: slackChannel,
        user: "U_HUMAN",
        text: "Edited",
        ts: "1700000001.000003",
        thread_ts: posted.returnedTs,
      },
    });
    expect(subtypeRes.status).toBe(200);

    // Verify task is still open after all ignored messages.
    const stillOpenConcept = (await (
      await fetch(`${deskServer.url}/api/v1/concepts/${askTask.id}`, {
        headers: { "X-Loredesk-Actor": "human:local" },
      })
    ).json()) as { task: { state: string } };
    expect(stillOpenConcept.task.state).toBe("open");

    // Bad Slack signature and stale timestamp -> 401 and task unchanged.
    const replyPayload = {
      type: "event_callback",
      event_id: "Ev_real_reply",
      event: {
        type: "message",
        channel: slackChannel,
        user: "U_HUMAN",
        text: "  Approved — go ahead with 12% discount.  ",
        ts: "1700000002.000001",
        thread_ts: posted.returnedTs,
      },
    };
    const replyRaw = JSON.stringify(replyPayload);
    const nowSec = Math.floor(Date.now() / 1000);

    const badSlackSigRes = await fetch(`${receiver.url}/slack/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Slack-Request-Timestamp": String(nowSec),
        "X-Slack-Signature": "v0=deadbeef",
      },
      body: replyRaw,
    });
    expect(badSlackSigRes.status).toBe(401);

    const staleSlackTsRes = await postSlackEvent(replyPayload, nowSec - 600);
    expect(staleSlackTsRes.status).toBe(401);

    const unchangedAfter401 = (await (
      await fetch(`${deskServer.url}/api/v1/concepts/${askTask.id}`, {
        headers: { "X-Loredesk-Actor": "human:local" },
      })
    ).json()) as { task: { state: string } };
    expect(unchangedAfter401.task.state).toBe("open");

    // Valid Slack thread reply -> completes the task and unblocks the agent.
    const validReplyRes = await postSlackEvent(replyPayload);
    expect(validReplyRes.status).toBe(200);

    // Slack retry of the exact same event_id -> 200 duplicate, no error, no double-complete.
    const retryReplyRes = await fetch(`${receiver.url}/slack/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Slack-Request-Timestamp": String(nowSec),
        "X-Slack-Signature": signSlackRequest(slackSigningSecret, nowSec, replyRaw),
        "X-Slack-Retry-Num": "1",
        "X-Slack-Retry-Reason": "http_timeout",
      },
      body: replyRaw,
    });
    expect(retryReplyRes.status).toBe(200);
    expect((await retryReplyRes.json()) as { status: string }).toMatchObject({
      status: "duplicate",
    });

    // Verify task is done with trimmed reply text as result via GET /api/v1/tasks?blocks=.
    const blockedListRes = await fetch(
      `${deskServer.url}/api/v1/tasks?blocks=${encodeURIComponent(ownTask.id)}`,
      { headers: { "X-Loredesk-Actor": "agent:sales" } },
    );
    expect(blockedListRes.status).toBe(200);
    const blockedList = (await blockedListRes.json()) as {
      tasks: { id: string; state: string; result?: string }[];
    };
    const completedAsk = blockedList.tasks.find((t) => t.id === askTask.id);
    expect(completedAsk?.state).toBe("done");
    expect(completedAsk?.result).toBe("Approved — go ahead with 12% discount.");

    // Verify agent's inbox shows `task.unblocked` for its task.
    const inboxRes = await fetch(`${deskServer.url}/api/v1/inbox?since=${orient.inbox_cursor}`, {
      headers: { "X-Loredesk-Actor": "agent:sales" },
    });
    expect(inboxRes.status).toBe(200);
    const inbox = (await inboxRes.json()) as {
      events: { kind: string; concept_id: string }[];
    };
    expect(
      inbox.events.some((ev) => ev.kind === "task.unblocked" && ev.concept_id === ownTask.id),
    ).toBe(true);

    // Ensure non-blocking and agent-assigned tasks still did not produce extra Slack messages.
    expect(slack.messages).toHaveLength(1);
  });

  it("enforces signatures, url_verification, deduplication, body limits, HTTP methods, and SSRF checks", async () => {
    const { deskServer, receiver, slack, webhookSecret, slackSigningSecret } = await setupHarness();

    // Health endpoint and routing checks.
    const healthRes = await fetch(`${receiver.url}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const notFoundRes = await fetch(`${receiver.url}/unknown`);
    expect(notFoundRes.status).toBe(404);

    const wrongMethodLoredesk = await fetch(`${receiver.url}/loredesk/webhook`, { method: "GET" });
    expect(wrongMethodLoredesk.status).toBe(405);

    const wrongMethodSlack = await fetch(`${receiver.url}/slack/events`, { method: "GET" });
    expect(wrongMethodSlack.status).toBe(405);

    const nowSec = Math.floor(Date.now() / 1000);

    // Slack url_verification: invalid signature -> 401; valid signature -> 200 with challenge.
    const challengeBody = JSON.stringify({
      type: "url_verification",
      challenge: "challenge_token_xyz_123",
    });

    const badChallengeRes = await fetch(`${receiver.url}/slack/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Slack-Request-Timestamp": String(nowSec),
        "X-Slack-Signature": "v0=invalid",
      },
      body: challengeBody,
    });
    expect(badChallengeRes.status).toBe(401);

    const goodChallengeRes = await fetch(`${receiver.url}/slack/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Slack-Request-Timestamp": String(nowSec),
        "X-Slack-Signature": signSlackRequest(slackSigningSecret, nowSec, challengeBody),
      },
      body: challengeBody,
    });
    expect(goodChallengeRes.status).toBe(200);
    expect(await goodChallengeRes.json()).toEqual({ challenge: "challenge_token_xyz_123" });

    // Create a blocking human task directly in the desk so we can test manual webhook deliveries.
    const own = await deskServer.desk.tasks.taskCreate("agent:ops", {
      title: "Deploy release",
      body: "Waiting for approval.",
      assignee: "agent:ops",
    });
    await deskServer.desk.tasks.taskClaim("agent:ops", { id: own.id });
    const ask = await deskServer.desk.tasks.taskCreate("agent:ops", {
      title: "Approve deploy?",
      body: "Ready to ship v1.",
      assignee: "human:local",
      blocks: own.id,
    });

    // Wait for the real Loredesk webhook dispatcher to deliver it once.
    await waitFor(() => (slack.messages.length === 1 ? slack.messages[0] : undefined));
    expect(slack.messages).toHaveLength(1);

    // Loredesk webhook with bad signature / stale timestamp -> 401 and no Slack call.
    const manualEventBody = JSON.stringify({
      seq: 999_001,
      at: new Date().toISOString(),
      kind: "task.created",
      actor: "agent:ops",
      concept_id: ask.id,
      payload: {},
    });

    const badLoredeskSig = await fetch(`${receiver.url}/loredesk/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Timestamp": String(nowSec),
        "X-Loredesk-Signature": "sha256=0000000000",
        "X-Loredesk-Delivery": "whd_bad_sig",
      },
      body: manualEventBody,
    });
    expect(badLoredeskSig.status).toBe(401);

    const staleTs = nowSec - 600;
    const staleLoredeskSig = await fetch(`${receiver.url}/loredesk/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Timestamp": String(staleTs),
        "X-Loredesk-Signature": signWebhookPayload(webhookSecret, staleTs, manualEventBody),
        "X-Loredesk-Delivery": "whd_stale_ts",
      },
      body: manualEventBody,
    });
    expect(staleLoredeskSig.status).toBe(401);
    expect(slack.messages).toHaveLength(1);

    // Duplicate Loredesk delivery (same seq sent twice) -> only ONE additional Slack message.
    const dupBody = JSON.stringify({
      seq: 999_002,
      at: new Date().toISOString(),
      kind: "task.created",
      actor: "agent:ops",
      concept_id: ask.id,
      payload: {},
    });
    const dupSig = signWebhookPayload(webhookSecret, nowSec, dupBody);

    const firstDup = await fetch(`${receiver.url}/loredesk/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Timestamp": String(nowSec),
        "X-Loredesk-Signature": dupSig,
        "X-Loredesk-Delivery": "whd_dup_a",
      },
      body: dupBody,
    });
    expect(firstDup.status).toBe(200);
    expect(slack.messages).toHaveLength(2);

    const secondDup = await fetch(`${receiver.url}/loredesk/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Loredesk-Timestamp": String(nowSec),
        "X-Loredesk-Signature": dupSig,
        "X-Loredesk-Delivery": "whd_dup_b",
      },
      body: dupBody,
    });
    expect(secondDup.status).toBe(200);
    expect((await secondDup.json()) as { status: string }).toMatchObject({ status: "duplicate" });
    expect(slack.messages).toHaveLength(2);

    // Oversized body (> 256 KiB) -> 413 on both endpoints.
    const oversized = "x".repeat(260 * 1024);
    const oversizedLoredesk = await fetch(`${receiver.url}/loredesk/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversized,
    });
    expect(oversizedLoredesk.status).toBe(413);

    const oversizedSlack = await fetch(`${receiver.url}/slack/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversized,
    });
    expect(oversizedSlack.status).toBe(413);

    // SSRF protection checks.
    expect(() =>
      validateOutboundUrlSyntax("http://127.0.0.1:4747", {
        allowPrivate: false,
        requireHttps: false,
        label: "LOREDESK_URL",
      }),
    ).toThrow(/loopback/i);
    expect(() =>
      validateOutboundUrlSyntax("http://slack.com/api", {
        allowPrivate: false,
        requireHttps: true,
        label: "SLACK_API_URL",
      }),
    ).toThrow(/https/i);
    await expect(
      assertSafeOutboundUrl("https://metadata.example.test/api", {
        allowPrivate: true,
        requireHttps: true,
        label: "SLACK_API_URL",
        lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toThrow(/link_local/i);
  });

  it("enforces allowed users / team id, handles pre-claimed and already-done tasks, and runs under strip-types", async () => {
    const { deskServer, receiver, slack, statePath, slackSigningSecret, slackChannel } =
      await setupHarness({
        slackAllowedUsers: ["U_ALLOWED"],
        slackTeamId: "T_EXPECTED",
      });

    const own = await deskServer.desk.tasks.taskCreate("agent:ops", {
      title: "Run migration",
      body: "Waiting for DBA approval.",
      assignee: "agent:ops",
    });
    await deskServer.desk.tasks.taskClaim("agent:ops", { id: own.id });
    const ask = await deskServer.desk.tasks.taskCreate("agent:ops", {
      title: "Approve migration?",
      body: "Confirm maintenance window.",
      assignee: "human:local",
      blocks: own.id,
    });

    const posted = await waitFor(() =>
      slack.messages.length === 1 ? slack.messages[0] : undefined,
    );
    // Wait until the receiver has persisted the thread mapping before sending replies.
    const mappedTaskId = await waitFor(
      async () =>
        (await readReceiverStateThreads(statePath))?.[`${slackChannel}:${posted.returnedTs}`],
    );
    expect(mappedTaskId).toBe(ask.id);

    // Pre-claim the task as human:local before Slack reply arrives.
    await deskServer.desk.tasks.taskClaim("human:local", { id: ask.id });

    const sendReply = async (opts: {
      eventId: string;
      user: string;
      teamId: string;
      text: string;
    }) => {
      const body = JSON.stringify({
        type: "event_callback",
        team_id: opts.teamId,
        event_id: opts.eventId,
        event: {
          type: "message",
          channel: slackChannel,
          user: opts.user,
          text: opts.text,
          ts: `1700000100.${opts.eventId}`,
          thread_ts: posted.returnedTs,
        },
      });
      const ts = Math.floor(Date.now() / 1000);
      return fetch(`${receiver.url}/slack/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Slack-Request-Timestamp": String(ts),
          "X-Slack-Signature": signSlackRequest(slackSigningSecret, ts, body),
        },
        body,
      });
    };

    // Wrong team_id -> ignored.
    expect(
      (await sendReply({ eventId: "Ev_team", user: "U_ALLOWED", teamId: "T_OTHER", text: "nope" }))
        .status,
    ).toBe(200);
    // Disallowed user -> ignored.
    expect(
      (await sendReply({ eventId: "Ev_user", user: "U_OTHER", teamId: "T_EXPECTED", text: "nope" }))
        .status,
    ).toBe(200);

    const stillClaimed = (await (
      await fetch(`${deskServer.url}/api/v1/concepts/${ask.id}`, {
        headers: { "X-Loredesk-Actor": "human:local" },
      })
    ).json()) as { task: { state: string } };
    expect(stillClaimed.task.state).toBe("claimed");

    // Allowed user & matching team completes the pre-claimed task.
    const okRes = await sendReply({
      eventId: "Ev_allowed",
      user: "U_ALLOWED",
      teamId: "T_EXPECTED",
      text: "Window approved for 02:00 UTC.",
    });
    expect(okRes.status).toBe(200);

    const doneConcept = (await (
      await fetch(`${deskServer.url}/api/v1/concepts/${ask.id}`, {
        headers: { "X-Loredesk-Actor": "human:local" },
      })
    ).json()) as { task: { state: string; result?: string } };
    expect(doneConcept.task.state).toBe("done");
    expect(doneConcept.task.result).toBe("Window approved for 02:00 UTC.");

    // Another message in the same thread after completion returns 200 without error.
    const lateRes = await sendReply({
      eventId: "Ev_late",
      user: "U_ALLOWED",
      teamId: "T_EXPECTED",
      text: "Thanks!",
    });
    expect(lateRes.status).toBe(200);

    // Direct execution via `node --experimental-strip-types` fails fast on missing env vars.
    const receiverScript = resolve(
      import.meta.dirname,
      "../../../examples/slack-receiver/receiver.ts",
    );
    const cliCheck = spawnSync(process.execPath, ["--experimental-strip-types", receiverScript], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    expect(cliCheck.status).toBe(1);
    expect(cliCheck.stderr).toContain("LOREDESK_WEBHOOK_SECRET");
    expect(cliCheck.stderr).toContain("SLACK_BOT_TOKEN");
    expect(cliCheck.stderr).toContain("SLACK_SIGNING_SECRET");
    expect(cliCheck.stderr).toContain("SLACK_CHANNEL");
  });

  it("resolves the token actor in token mode and rejects mismatched or non-human tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-slack-token-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const deskServer = await startNodeServer({
      dbPath: join(dir, "lore.db"),
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => deskServer.close());
    const human = await deskServer.desk.actors.issueToken("human:patryk");
    const agent = await deskServer.desk.actors.issueToken("agent:sales");
    expect(human.token).toBeDefined();
    expect(agent.token).toBeDefined();

    const base = {
      loredeskUrl: deskServer.url,
      loredeskWebhookSecret: "whsec_e2e_test_signing_secret_0123456789",
      slackBotToken: "xoxb-e2e-test-token",
      slackSigningSecret: "slack_e2e_signing_secret_9876543210",
      slackChannel: "C0123456789",
      slackApiUrl: "https://slack.com/api",
      host: "127.0.0.1",
      port: 0,
      statePath: join(dir, "state.json"),
      allowPrivate: true,
    };
    const resolved = await resolveTokenActor({ ...base, loredeskToken: human.token as string });
    expect(resolved.loredeskActor).toBe("human:patryk");
    await expect(
      resolveTokenActor({
        ...base,
        loredeskToken: human.token as string,
        loredeskActor: "human:other",
      }),
    ).rejects.toThrow(/does not match/);
    await expect(
      resolveTokenActor({ ...base, loredeskToken: agent.token as string }),
    ).rejects.toThrow(/human:\*/);
    await expect(
      resolveTokenActor({ ...base, loredeskToken: "ld_invalid_token_value" }),
    ).rejects.toThrow(/HTTP 401/);
    // Without a token the config is returned unchanged (local mode default actor applies).
    expect(await resolveTokenActor({ ...base, loredeskActor: "human:local" })).toMatchObject({
      loredeskActor: "human:local",
    });
  });

  it("fails fast when SLACK_ALLOWED_USERS or SLACK_TEAM_ID is set but yields no IDs", () => {
    const required = {
      LOREDESK_WEBHOOK_SECRET: "whsec_e2e_test_signing_secret_0123456789",
      SLACK_BOT_TOKEN: "xoxb-e2e-test-token",
      SLACK_SIGNING_SECRET: "slack_e2e_signing_secret_9876543210",
      SLACK_CHANNEL: "C0123456789",
    };
    for (const value of [",", " , ", ",,,", "\t"]) {
      expect(() => loadConfigFromEnv({ ...required, SLACK_ALLOWED_USERS: value })).toThrow(
        /Invalid SLACK_ALLOWED_USERS/,
      );
    }
    for (const value of [" ", "\t"]) {
      expect(() => loadConfigFromEnv({ ...required, SLACK_TEAM_ID: value })).toThrow(
        /Invalid SLACK_TEAM_ID/,
      );
    }
    // Unset or empty values keep the allowlists disabled; valid lists are parsed and trimmed.
    expect(loadConfigFromEnv({ ...required }).slackAllowedUsers).toBeUndefined();
    expect(
      loadConfigFromEnv({ ...required, SLACK_ALLOWED_USERS: "" }).slackAllowedUsers,
    ).toBeUndefined();
    expect(
      loadConfigFromEnv({ ...required, SLACK_ALLOWED_USERS: " U01, ,U02," }).slackAllowedUsers,
    ).toEqual(["U01", "U02"]);
    expect(loadConfigFromEnv({ ...required, SLACK_TEAM_ID: " T01 " }).slackTeamId).toBe("T01");

    // The CLI entry point exits 1 with the variable name and without starting the server.
    const receiverScript = resolve(
      import.meta.dirname,
      "../../../examples/slack-receiver/receiver.ts",
    );
    const run = spawnSync(process.execPath, ["--experimental-strip-types", receiverScript], {
      env: { PATH: process.env.PATH ?? "", ...required, SLACK_ALLOWED_USERS: " , " },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Invalid SLACK_ALLOWED_USERS");
  });
});
