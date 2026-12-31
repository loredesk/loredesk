import { execFileSync } from "node:child_process";
import { createHmac, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import {
  createDesk,
  createFakeClock,
  DISCORD_SIGNATURE_HEADER,
  DISCORD_TIMESTAMP_HEADER,
  ErrorEnvelopeSchema,
  generateOpenApiSpec,
  openDatabase,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  signSlackWebhookPayload,
  signWebhookPayload,
  TELEGRAM_SECRET_TOKEN_HEADER,
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WebhookCreateOutputSchema,
  WebhookDeleteOutputSchema,
  WebhookDeliveryBodySchema,
  WebhookDeliveryListOutputSchema,
  type WebhookDnsLookup,
  WebhookListOutputSchema,
  WebhookReplyOutputSchema,
  WebhookSummarySchema,
  WebhookTestOutputSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTOR_HEADER } from "../actor.js";
import { createApp } from "../app.js";
import {
  bootstrapNotifyWebhooksFromEnv,
  type StartNodeServerWebhookOptions,
  startNodeServer,
} from "../node-server.js";
import {
  createPinnedWebhookLookup,
  createPinnedWebhookTransport,
  type SmtpEmailRequest,
  type SmtpTransport,
  WebhookDispatcher,
  type WebhookDispatcherOptions,
  type WebhookTransport,
} from "./index.js";

const PUBLIC_LOOKUP: WebhookDnsLookup = async (hostname) => {
  if (hostname === "hooks.example.com" || hostname === "rebind.example.com") {
    return [{ address: "93.184.216.34", family: 4 }];
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return [{ address: "127.0.0.1", family: 4 }];
  }
  throw new Error(`ENOTFOUND ${hostname}`);
};

interface ReceivedWebhook {
  rawBody: string;
  json: unknown;
  headers: Record<string, string | undefined>;
}

async function startLocalReceiver(
  handler: (req: IncomingMessage, rawBody: string, res: ServerResponse) => void | Promise<void>,
  host = "127.0.0.1",
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      void Promise.resolve(handler(req, rawBody, res)).catch(() => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const hostForUrl = host.includes(":") ? `[${host}]` : host;
  return {
    url: `http://${hostForUrl}:${addr.port}/hook`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

describe("webhooks REST contracts and dispatcher", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("enforces REST CRUD contracts, secret returned once, human-only auth, and input validation", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, webhooks: { lookup: PUBLIC_LOOKUP } });
    cleanups.push(() => desk.close());

    const human = await desk.actors.addActor("human:patryk", { withToken: true });
    const agent = await desk.actors.addActor("agent:sales", { withToken: true });

    const localApp = createApp({ desk, authMode: "local" });
    const tokenApp = createApp({ desk, authMode: "token" });

    // 1. Agent actor gets 403 FORBIDDEN in both local and token modes
    for (const [app, headers] of [
      [localApp, { [ACTOR_HEADER]: "agent:sales", host: "127.0.0.1" }],
      [tokenApp, { authorization: `Bearer ${agent.token}` }],
    ] as const) {
      const postRes = await app.request("/api/v1/webhooks", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ url: "https://hooks.example.com/a" }),
      });
      expect(postRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await postRes.json()).error.code).toBe("FORBIDDEN");

      const getRes = await app.request("/api/v1/webhooks", { headers });
      expect(getRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await getRes.json()).error.code).toBe("FORBIDDEN");

      // PATCH checks human-only auth BEFORE parsing body (invalid body still gets 403 FORBIDDEN)
      const patchRes = await app.request("/api/v1/webhooks/wh_abc", {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(patchRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await patchRes.json()).error.code).toBe("FORBIDDEN");

      const delRes = await app.request("/api/v1/webhooks/wh_abc", { method: "DELETE", headers });
      expect(delRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await delRes.json()).error.code).toBe("FORBIDDEN");
    }

    // 2. Unauthenticated token mode gets 401 UNAUTHORIZED
    expect((await tokenApp.request("/api/v1/webhooks")).status).toBe(401);

    // 3. Invalid Content-Type gets 415 INVALID_INPUT
    const badCt = await localApp.request("/api/v1/webhooks", {
      method: "POST",
      headers: { host: "127.0.0.1", "content-type": "text/plain" },
      body: JSON.stringify({ url: "https://hooks.example.com/a" }),
    });
    expect(badCt.status).toBe(415);

    // 4. Invalid URL, SSRF URL (incl. 6to4/Teredo), unknown kinds, and short/invalid secrets rejected with 400 INVALID_INPUT
    for (const payload of [
      { url: "ftp://hooks.example.com/a" },
      { url: "http://127.0.0.1:8080/hook" },
      { url: "http://169.254.169.254/latest/meta-data/" },
      { url: "http://[2002:7f00:1::]/hook" },
      { url: "http://[2002:a9fe:a9fe::]/hook" },
      { url: "http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/hook" },
      { url: "https://hooks.example.com/a", kinds: ["unknown.kind"] },
      { url: "https://hooks.example.com/a", kinds: [] },
      { url: "https://hooks.example.com/a", secret: "" },
      { url: "https://hooks.example.com/a", secret: "too-short-15chr" },
      { url: "https://hooks.example.com/a", secret: " ".repeat(20) },
      { url: "https://hooks.example.com/a", secret: "x".repeat(513) },
    ]) {
      const res = await tokenApp.request("/api/v1/webhooks", {
        method: "POST",
        headers: {
          authorization: `Bearer ${human.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("INVALID_INPUT");
    }

    // 5. Human creates webhook -> 201 with secret returned once
    const createRes = await tokenApp.request("/api/v1/webhooks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        url: "https://hooks.example.com/events",
        kinds: ["task.created", "sleep.due"],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = WebhookCreateOutputSchema.parse(await createRes.json());
    expect(created.secret).toMatch(/^whsec_/);
    expect(created.kinds).toEqual(["task.created", "sleep.due"]);

    // 6. GET /api/v1/webhooks lists without secret
    const listRes = await tokenApp.request("/api/v1/webhooks", {
      headers: { authorization: `Bearer ${human.token}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.secret);
    const listed = WebhookListOutputSchema.parse(JSON.parse(listText));
    expect(listed.webhooks).toHaveLength(1);
    expect(listed.webhooks[0]).toMatchObject({
      id: created.id,
      url: "https://hooks.example.com/events",
      kinds: ["task.created", "sleep.due"],
      created_by: "human:patryk",
      disabled: false,
      consecutive_failures: 0,
    });

    // 7. PATCH /api/v1/webhooks/{id} validates strict body, returns 404 for unknown id, and is idempotent when enabled
    for (const badPatch of [
      { enabled: false },
      {},
      { enabled: true, extra: 1 },
      { enabled: "true" },
    ]) {
      const badRes = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${human.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(badPatch),
      });
      expect(badRes.status, JSON.stringify(badPatch)).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badRes.json()).error.code).toBe("INVALID_INPUT");
    }

    const patchMissing = await tokenApp.request("/api/v1/webhooks/wh_missing", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(patchMissing.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await patchMissing.json()).error.code).toBe("NOT_FOUND");

    const patchOk = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(patchOk.status).toBe(200);
    const patchText = await patchOk.text();
    expect(patchText).not.toContain(created.secret);
    expect(WebhookSummarySchema.parse(JSON.parse(patchText))).toMatchObject({
      id: created.id,
      disabled: false,
      consecutive_failures: 0,
    });

    // 8. DELETE removes webhook; second DELETE returns 404 NOT_FOUND
    const delRes = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${human.token}` },
    });
    expect(delRes.status).toBe(200);
    expect(WebhookDeleteOutputSchema.parse(await delRes.json())).toEqual({
      id: created.id,
      deleted: true,
    });

    const delAgain = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${human.token}` },
    });
    expect(delAgain.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await delAgain.json()).error.code).toBe("NOT_FOUND");
  });

  it("delivers signed events to a real local HTTP receiver with kind filters and sleep.due support", async () => {
    const received: ReceivedWebhook[] = [];
    const receiver = await startLocalReceiver((req, rawBody, res) => {
      received.push({
        rawBody,
        json: JSON.parse(rawBody),
        headers: {
          contentType: req.headers["content-type"],
          timestamp: req.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] as string | undefined,
          signature: req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] as string | undefined,
          event: req.headers[WEBHOOK_EVENT_HEADER.toLowerCase()] as string | undefined,
          delivery: req.headers[WEBHOOK_DELIVERY_HEADER.toLowerCase()] as string | undefined,
        },
      });
      res.statusCode = 200;
      res.end("ok");
    });
    cleanups.push(() => receiver.close());

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      clock,
      sleep: { after: 1 },
      uiDir: false,
      writeDiscovery: false,
      webhooks: {
        allowPrivate: true,
        lookup: PUBLIC_LOOKUP,
        enabled: false, // Drive ticks deterministically
      },
    });
    cleanups.push(() => server.close());

    // Event before registration must NOT be delivered
    await server.desk.changes.write("human:local", {
      id: "company/before",
      type: "Note",
      body: "Pre-existing",
    });

    const regRes = await fetch(`${server.url}/api/v1/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: receiver.url,
        kinds: ["task.created", "sleep.due"],
      }),
    });
    expect(regRes.status).toBe(201);
    const created = WebhookCreateOutputSchema.parse(await regRes.json());

    // Non-matching event (concept.written) + matching events (task.created, sleep.due)
    await server.desk.changes.write("human:local", {
      id: "company/ignored",
      type: "Note",
      body: "Ignored by kind filter",
    });
    await server.desk.tasks.taskCreate("human:local", {
      title: "Check webhook",
      body: "Verify signed payload",
      assignee: "agent:sales",
    });
    const schedTick = await server.desk.scheduler.tick();
    expect(schedTick.dueEmitted).toBe(true);

    const tick = await server.webhookDispatcher.tick();
    expect(tick.enqueued).toBe(2);
    expect(tick.delivered).toBe(2);
    expect(received).toHaveLength(2);

    const expectedTimestamp = String(Math.floor(Date.parse(clock.now()) / 1000));
    const nowSeconds = Number(expectedTimestamp);
    const deliveryIds = new Set<string>();
    for (const item of received) {
      expect(item.headers.contentType).toBe("application/json");
      const timestamp = item.headers.timestamp;
      const signature = item.headers.signature;
      const delivery = item.headers.delivery;
      expect(timestamp).toBe(expectedTimestamp);
      expect(signature).toBeDefined();
      expect(delivery).toBeDefined();
      if (timestamp === undefined || signature === undefined || delivery === undefined) {
        throw new Error("Missing webhook headers");
      }
      deliveryIds.add(delivery);

      // Receiver independently recomputes HMAC-SHA256 over `${timestamp}.${rawBody}`
      const recomputed = `sha256=${createHmac("sha256", created.secret)
        .update(`${timestamp}.${item.rawBody}`, "utf8")
        .digest("hex")}`;
      expect(signature).toBe(recomputed);
      expect(
        verifyWebhookSignature(created.secret, timestamp, item.rawBody, signature, { nowSeconds }),
      ).toBe(true);

      const parsed = WebhookDeliveryBodySchema.parse(item.json);
      expect(item.headers.event).toBe(parsed.kind);
    }
    expect(deliveryIds.size).toBe(2);

    const first = WebhookDeliveryBodySchema.parse(received[0]?.json);
    const second = WebhookDeliveryBodySchema.parse(received[1]?.json);
    expect(first.kind).toBe("task.created");
    expect(first.actor).toBe("human:local");
    expect(first.concept_id).toMatch(/^tasks\/t-/);
    expect(second.kind).toBe("sleep.due");
    expect(second.actor).toBeNull();
    expect(second.concept_id).toBeNull();
    expect(second.payload).toMatchObject({ reason: "after" });
    expect(second.seq).toBeGreaterThan(first.seq);
  });

  it("blocks DNS rebinding at delivery time and never follows 3xx redirects", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });

    let dnsResult: { address: string; family: 4 | 6 }[] = [{ address: "93.184.216.34", family: 4 }];
    const dynamicLookup: WebhookDnsLookup = async () => dnsResult;

    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: dynamicLookup },
    });
    cleanups.push(() => desk.close());

    const whRebind = await desk.webhooks.register("human:owner", {
      url: "https://rebind.example.com/hook",
    });
    const whRedirect = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/redirect",
    });

    const deliveredTargets: { url: string; pinnedAddress: string }[] = [];
    const fakeTransport: WebhookTransport = async (req) => {
      deliveredTargets.push({ url: req.url.href, pinnedAddress: req.pinnedAddress.address });
      return { status: 302 };
    };

    // Simulate DNS rebinding of rebind.example.com to cloud metadata after registration
    dnsResult = [{ address: "169.254.169.254", family: 4 }];
    // Allow hooks.example.com to still resolve publicly for the redirect check
    const deliveryLookup: WebhookDnsLookup = async (hostname) => {
      if (hostname === "rebind.example.com") return dnsResult;
      return [{ address: "93.184.216.34", family: 4 }];
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      transport: fakeTransport,
      lookup: deliveryLookup,
    });

    await desk.changes.write("human:owner", {
      id: "company/test",
      type: "Note",
      body: "Trigger event",
    });

    const tick = await dispatcher.tick();
    expect(tick.enqueued).toBe(2);
    expect(tick.delivered).toBe(0);
    expect(tick.retrying).toBe(2);

    // Rebind target must NOT have been sent to transport at all
    expect(deliveredTargets).toEqual([
      { url: "https://hooks.example.com/redirect", pinnedAddress: "93.184.216.34" },
    ]);

    const rebindDeliveries = await desk.webhooks.listDeliveries(whRebind.id);
    expect(rebindDeliveries[0]?.last_error).toContain("link_local");

    const redirectDeliveries = await desk.webhooks.listDeliveries(whRedirect.id);
    expect(redirectDeliveries[0]?.last_error).toContain("Redirect not followed (HTTP 302)");
  });

  it("enforces strict per-webhook ordering, exponential backoff retries, moving on after max attempts, and auto-disable after 3 consecutive failures", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const backoffMs = [5_000, 30_000, 120_000];
    const desk = createDesk({
      storage,
      clock,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        backoffMs,
        maxAttempts: 4,
      },
    });
    cleanups.push(() => desk.close());

    const wh = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/ordered",
    });

    // Write 3 events (seq 1, 2, 3)
    for (const n of [1, 2, 3]) {
      await desk.changes.write("human:owner", {
        id: `notes/item-${n}`,
        type: "Note",
        body: `Item ${n}`,
      });
    }

    const attemptedSeqs: number[] = [];
    const observedTimestamps: string[] = [];
    const failSeqs = new Set<number>([1]);
    const fakeTransport: WebhookTransport = async (req) => {
      const ts = req.headers[WEBHOOK_TIMESTAMP_HEADER];
      if (ts) observedTimestamps.push(ts);
      const body = JSON.parse(req.body) as { seq: number };
      attemptedSeqs.push(body.seq);
      return { status: failSeqs.has(body.seq) ? 500 : 200 };
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      transport: fakeTransport,
      lookup: PUBLIC_LOOKUP,
    });

    // Attempt 1 on seq 1 fails -> seq 2 and 3 MUST NOT be delivered while seq 1 is retrying
    await dispatcher.tick();
    expect(attemptedSeqs).toEqual([1]);

    // Before 5s backoff expires, nothing is attempted
    clock.advance(4_000);
    await dispatcher.tick();
    expect(attemptedSeqs).toEqual([1]);

    // At +5s -> attempt 2 on seq 1 fails -> backoff 30s
    clock.advance(1_000);
    await dispatcher.tick();
    expect(attemptedSeqs).toEqual([1, 1]);
    // Fresh timestamp is computed at send time for retries
    expect(Number(observedTimestamps[1])).toBe(Number(observedTimestamps[0]) + 5);

    // Before +30s -> nothing
    clock.advance(29_000);
    await dispatcher.tick();
    expect(attemptedSeqs).toEqual([1, 1]);

    // At +30s -> attempt 3 on seq 1 fails -> backoff 120s
    clock.advance(1_000);
    await dispatcher.tick();
    expect(attemptedSeqs).toEqual([1, 1, 1]);

    // At +120s -> attempt 4 (maxAttempts) on seq 1 permanently fails, then moves on to seq 2 and 3 which succeed!
    clock.advance(120_000);
    await dispatcher.tick();
    expect(attemptedSeqs).toEqual([1, 1, 1, 1, 2, 3]);

    const deliveriesAfterRecovery = await desk.webhooks.listDeliveries(wh.id);
    expect(deliveriesAfterRecovery.map((d) => [d.event_seq, d.status, d.attempts])).toEqual([
      [1, "failed", 4],
      [2, "delivered", 1],
      [3, "delivered", 1],
    ]);
    // Successful delivery reset consecutive_failures back to 0
    expect((await desk.webhooks.list("human:owner"))[0]?.consecutive_failures).toBe(0);

    // Now fail 3 consecutive deliveries (seq 4, 5, 6) -> webhook auto-disables (default 3); seq 7 is never attempted
    for (const n of [4, 5, 6, 7]) {
      await desk.changes.write("human:owner", {
        id: `notes/item-${n}`,
        type: "Note",
        body: `Item ${n}`,
      });
    }
    failSeqs.add(4);
    failSeqs.add(5);
    failSeqs.add(6);
    failSeqs.add(7);

    // Exhaust seq 4 (4 attempts); on 4th failure, dispatcher moves on and makes attempt 1 of seq 5
    await dispatcher.tick();
    clock.advance(5_000);
    await dispatcher.tick();
    clock.advance(30_000);
    await dispatcher.tick();
    clock.advance(120_000);
    await dispatcher.tick();
    expect((await desk.webhooks.list("human:owner"))[0]?.consecutive_failures).toBe(1);
    expect((await desk.webhooks.list("human:owner"))[0]?.disabled).toBe(false);

    // Exhaust remaining 3 attempts of seq 5; on 4th failure, dispatcher makes attempt 1 of seq 6
    clock.advance(5_000);
    await dispatcher.tick();
    clock.advance(30_000);
    await dispatcher.tick();
    clock.advance(120_000);
    await dispatcher.tick();
    expect((await desk.webhooks.list("human:owner"))[0]?.consecutive_failures).toBe(2);
    expect((await desk.webhooks.list("human:owner"))[0]?.disabled).toBe(false);

    // Exhaust remaining 3 attempts of seq 6 -> reaches default maxConsecutiveFailures (3) -> disabled!
    clock.advance(5_000);
    await dispatcher.tick();
    clock.advance(30_000);
    await dispatcher.tick();
    clock.advance(120_000);
    await dispatcher.tick();

    const summary = (await desk.webhooks.list("human:owner"))[0];
    expect(summary).toBeDefined();
    expect(summary?.disabled).toBe(true);
    expect(summary?.consecutive_failures).toBe(3);
    expect(summary?.disabled_at).toBeDefined();
    expect(summary?.disabled_reason).toContain("Disabled after 3 consecutive failed deliveries");

    // Seq 7 was NEVER attempted after auto-disable
    expect(attemptedSeqs).not.toContain(7);
  });

  it("persists delivery state across server restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-wh-restart-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    let statusToReturn = 503;
    const deliveredBodies: unknown[] = [];
    const fakeTransport: WebhookTransport = async (req) => {
      if (statusToReturn === 200) {
        deliveredBodies.push(JSON.parse(req.body));
      }
      return { status: statusToReturn };
    };

    // Process 1: register webhook, write concept, first attempt fails (503) -> pending retry
    const server1 = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { lookup: PUBLIC_LOOKUP, transport: fakeTransport, enabled: false },
    });
    const wh = await server1.desk.webhooks.register("human:local", {
      url: "https://hooks.example.com/persist",
    });
    await server1.desk.changes.write("human:local", {
      id: "company/restart-test",
      type: "Note",
      body: "Must survive restart",
    });
    const tick1 = await server1.webhookDispatcher.tick();
    expect(tick1.retrying).toBe(1);
    expect(deliveredBodies).toHaveLength(0);
    await server1.close();

    // Process 2: advance clock past 5s backoff, receiver now returns 200
    clock.advance(5_000);
    statusToReturn = 200;
    const server2 = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { lookup: PUBLIC_LOOKUP, transport: fakeTransport, enabled: false },
    });
    cleanups.push(() => server2.close());

    const tick2 = await server2.webhookDispatcher.tick();
    expect(tick2.delivered).toBe(1);
    expect(deliveredBodies).toHaveLength(1);
    expect((await server2.desk.webhooks.listDeliveries(wh.id))[0]).toMatchObject({
      status: "delivered",
      attempts: 2,
    });
  });

  it("does not block writes when a receiver is slow or hanging", async () => {
    let releaseReceiver: (() => void) | undefined;
    let receiverStarted!: () => void;
    const receiverStartedPromise = new Promise<void>((resolve) => {
      receiverStarted = resolve;
    });

    const slowTransport: WebhookTransport = (req) =>
      new Promise((resolve, reject) => {
        receiverStarted();
        const onAbort = () => reject(new Error("aborted"));
        req.signal.addEventListener("abort", onAbort, { once: true });
        releaseReceiver = () => {
          req.signal.removeEventListener("abort", onAbort);
          resolve({ status: 200 });
        };
      });

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        transport: slowTransport,
        requestTimeoutMs: 30_000,
        enabled: false,
      },
    });
    cleanups.push(() => server.close());

    const wh = await server.desk.webhooks.register("human:local", {
      url: "https://hooks.example.com/slow",
    });

    // Write 1 triggers an event; start background delivery which will hang in slowFetch
    const write1 = await fetch(`${server.url}/api/v1/concepts/notes/first`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "Note", body: "First" }),
    });
    expect(write1.status).toBe(201);

    const tickPromise = server.webhookDispatcher.tick();
    await receiverStartedPromise;

    // While delivery 1 is hanging, Write 2 must complete immediately without waiting!
    const write2Start = Date.now();
    const write2 = await fetch(`${server.url}/api/v1/concepts/notes/second`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "Note", body: "Second" }),
    });
    expect(write2.status).toBe(201);
    expect(Date.now() - write2Start).toBeLessThan(1_000);

    // Delivery 1 is still in 'delivering' state
    expect((await server.desk.webhooks.listDeliveries(wh.id))[0]?.status).toBe("delivering");

    // Release the slow receiver so delivery completes cleanly
    releaseReceiver?.();
    await tickPromise;
    expect((await server.desk.webhooks.listDeliveries(wh.id))[0]?.status).toBe("delivered");
  });

  it("handles per-request timeouts and network errors without crashing the dispatcher", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, webhooks: { lookup: PUBLIC_LOOKUP } });
    cleanups.push(() => desk.close());

    const whTimeout = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/timeout",
    });
    const whErr = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/error",
    });

    const flakyTransport: WebhookTransport = (req) => {
      if (req.url.pathname.endsWith("/error")) {
        return Promise.reject(new Error("connect ECONNREFUSED"));
      }
      return new Promise((_resolve, reject) => {
        req.signal.addEventListener("abort", () => reject(new Error("AbortError")), {
          once: true,
        });
      });
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      transport: flakyTransport,
      lookup: PUBLIC_LOOKUP,
      requestTimeoutMs: 40,
    });

    await desk.changes.write("human:owner", {
      id: "notes/flaky",
      type: "Note",
      body: "Draft note",
      status: "draft",
    });

    const tick = await dispatcher.tick();
    expect(tick.enqueued).toBe(2);
    expect(tick.retrying).toBe(2);

    const timeoutDelivery = (await desk.webhooks.listDeliveries(whTimeout.id))[0];
    expect(timeoutDelivery?.last_error).toContain("Request timed out after 40ms");

    const errDelivery = (await desk.webhooks.listDeliveries(whErr.id))[0];
    expect(errDelivery?.last_error).toContain("connect ECONNREFUSED");

    const stop = dispatcher.start({ tickIntervalMs: 500 });
    expect(dispatcher.isRunning()).toBe(true);
    stop();
    expect(dispatcher.isRunning()).toBe(false);
  });

  it("honours LOREDESK_WEBHOOK_ALLOW_PRIVATE=1 env var in startNodeServer", async () => {
    const prev = process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE;
    try {
      delete process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE;
      const serverOff = await startNodeServer({
        dbPath: ":memory:",
        host: "127.0.0.1",
        port: 0,
        uiDir: false,
        writeDiscovery: false,
        webhooks: { enabled: false },
      });
      cleanups.push(() => serverOff.close());

      const blocked = await fetch(`${serverOff.url}/api/v1/webhooks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "http://127.0.0.1:9999/hook" }),
      });
      expect(blocked.status).toBe(400);

      process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE = "1";
      const serverOn = await startNodeServer({
        dbPath: ":memory:",
        host: "127.0.0.1",
        port: 0,
        uiDir: false,
        writeDiscovery: false,
        webhooks: { enabled: false },
      });
      cleanups.push(() => serverOn.close());

      const allowed = await fetch(`${serverOn.url}/api/v1/webhooks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "http://127.0.0.1:9999/hook" }),
      });
      expect(allowed.status).toBe(201);
    } finally {
      if (prev === undefined) {
        delete process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE;
      } else {
        process.env.LOREDESK_WEBHOOK_ALLOW_PRIVATE = prev;
      }
    }
  });

  it("never leaks caller-supplied webhook secret in GET, DELETE, errors, delivery failures, auto-disable, or console logs", async () => {
    const distinctiveSecret = "whsec_distinctive_secret_DO_NOT_LEAK_9f8e7d6c5b4a";
    const capturedLogs: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        capturedLogs.push(
          args
            .map((arg) => {
              if (typeof arg === "string") return arg;
              if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ""}`;
              try {
                return JSON.stringify(arg);
              } catch {
                return String(arg);
              }
            })
            .join(" "),
        );
      }),
    );

    try {
      const clock = createFakeClock("2026-12-16T10:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });

      let rebindToLoopback = false;
      const lookup: WebhookDnsLookup = async (hostname) => {
        if (hostname === "hooks.example.com") {
          return rebindToLoopback
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }];
        }
        throw new Error(`ENOTFOUND ${hostname}`);
      };

      const desk = createDesk({
        storage,
        clock,
        webhooks: {
          lookup,
          allowPrivate: false,
          backoffMs: [1_000],
          maxAttempts: 2,
          maxConsecutiveFailures: 2,
        },
      });
      const human = await desk.actors.addActor("human:owner", { withToken: true });
      const agent = await desk.actors.addActor("agent:bot", { withToken: true });

      let failureMode: "network_echo_secret" | "timeout" = "network_echo_secret";
      const flakyTransport: WebhookTransport = (req) => {
        if (failureMode === "timeout") {
          return new Promise((_resolve, reject) => {
            req.signal.addEventListener(
              "abort",
              () => reject(new Error(`aborted with ${distinctiveSecret}`)),
              { once: true },
            );
          });
        }
        return Promise.reject(new Error(`ECONNREFUSED secret=${distinctiveSecret}`));
      };

      const server = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        authMode: "token",
        uiDir: false,
        writeDiscovery: false,
        webhooks: {
          allowPrivate: false,
          lookup,
          transport: flakyTransport,
          requestTimeoutMs: 25,
          enabled: false,
        },
      });
      cleanups.push(async () => {
        await server.close();
        await desk.close();
      });

      const humanAuth = { authorization: `Bearer ${human.token}` };
      const agentAuth = { authorization: `Bearer ${agent.token}` };

      // 1. Error responses with the secret present in the request body must NEVER echo the secret
      const errorChecks: { name: string; status: number; response: Response }[] = [
        {
          name: "403 FORBIDDEN for agent",
          status: 403,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...agentAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              secret: distinctiveSecret,
            }),
          }),
        },
        {
          name: "415 bad Content-Type",
          status: 415,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "text/plain" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              secret: distinctiveSecret,
            }),
          }),
        },
        {
          name: "400 invalid URL protocol with secret",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "ftp://hooks.example.com/events",
              secret: distinctiveSecret,
            }),
          }),
        },
        {
          name: "400 SSRF URL with secret",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "http://127.0.0.1:9999/hook",
              secret: distinctiveSecret,
            }),
          }),
        },
        {
          name: "400 unknown kinds with secret",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              kinds: ["not.a.real.event"],
              secret: distinctiveSecret,
            }),
          }),
        },
        {
          name: "400 empty kinds with secret",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              kinds: [],
              secret: distinctiveSecret,
            }),
          }),
        },
        {
          name: "400 whitespace-only secret",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              secret: " ".repeat(20),
            }),
          }),
        },
        {
          name: "400 too-short secret (< 16 chars)",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              secret: "short-secret-15",
            }),
          }),
        },
        {
          name: "400 oversized secret containing distinctive marker",
          status: 400,
          response: await fetch(`${server.url}/api/v1/webhooks`, {
            method: "POST",
            headers: { ...humanAuth, "content-type": "application/json" },
            body: JSON.stringify({
              url: "https://hooks.example.com/events",
              secret: `${distinctiveSecret}${"x".repeat(520)}`,
            }),
          }),
        },
        {
          name: "404 NOT_FOUND on delete",
          status: 404,
          response: await fetch(`${server.url}/api/v1/webhooks/wh_missing`, {
            method: "DELETE",
            headers: humanAuth,
          }),
        },
      ];

      for (const check of errorChecks) {
        expect(check.response.status, check.name).toBe(check.status);
        const bodyText = await check.response.text();
        expect(bodyText, check.name).not.toContain(distinctiveSecret);
      }

      // 2. Register with distinctive secret -> returned ONCE in 201 creation response
      const createRes = await fetch(`${server.url}/api/v1/webhooks`, {
        method: "POST",
        headers: { ...humanAuth, "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://hooks.example.com/events",
          secret: distinctiveSecret,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = WebhookCreateOutputSchema.parse(await createRes.json());
      expect(created.secret).toBe(distinctiveSecret);

      // 3. GET list body never contains the secret
      const listInitialText = await (
        await fetch(`${server.url}/api/v1/webhooks`, { headers: humanAuth })
      ).text();
      expect(listInitialText).not.toContain(distinctiveSecret);

      // 4. Failing deliveries: network error echoing secret, timeout, SSRF rebind, and auto-disable
      await desk.changes.write("human:owner", {
        id: "notes/fail-1",
        type: "Note",
        body: "First failing event",
      });
      await desk.changes.write("human:owner", {
        id: "notes/fail-2",
        type: "Note",
        body: "Second failing event",
      });

      // Attempt 1 of event 1: network error echoing secret
      failureMode = "network_echo_secret";
      await server.webhookDispatcher.tick();
      const listAfterNetErr = await (
        await fetch(`${server.url}/api/v1/webhooks`, { headers: humanAuth })
      ).text();
      expect(listAfterNetErr).not.toContain(distinctiveSecret);
      expect(listAfterNetErr).toContain("[REDACTED]");

      // Attempt 2 of event 1 (maxAttempts=2): timeout -> permanently fails event 1, then starts event 2
      clock.advance(1_000);
      failureMode = "timeout";
      await server.webhookDispatcher.tick();
      const listAfterTimeout = await (
        await fetch(`${server.url}/api/v1/webhooks`, { headers: humanAuth })
      ).text();
      expect(listAfterTimeout).not.toContain(distinctiveSecret);

      // Attempt 2 of event 2: SSRF rejection at delivery -> triggers auto-disable (consecutive_failures=2)
      clock.advance(1_000);
      rebindToLoopback = true;
      await server.webhookDispatcher.tick();
      const listAfterDisableText = await (
        await fetch(`${server.url}/api/v1/webhooks`, { headers: humanAuth })
      ).text();
      expect(listAfterDisableText).not.toContain(distinctiveSecret);
      const listAfterDisable = WebhookListOutputSchema.parse(JSON.parse(listAfterDisableText));
      expect(listAfterDisable.webhooks[0]?.disabled).toBe(true);
      expect(listAfterDisable.webhooks[0]?.disabled_reason).toContain("loopback");

      // Also verify auto-disable when the final failing error echoes the secret
      rebindToLoopback = false;
      failureMode = "network_echo_secret";
      const createRes2 = await fetch(`${server.url}/api/v1/webhooks`, {
        method: "POST",
        headers: { ...humanAuth, "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://hooks.example.com/events",
          secret: distinctiveSecret,
        }),
      });
      expect(createRes2.status).toBe(201);
      const created2 = WebhookCreateOutputSchema.parse(await createRes2.json());
      await desk.changes.write("human:owner", {
        id: "notes/fail-3",
        type: "Note",
        body: "Third failing event",
      });
      await desk.changes.write("human:owner", {
        id: "notes/fail-4",
        type: "Note",
        body: "Fourth failing event",
      });
      await server.webhookDispatcher.tick();
      clock.advance(1_000);
      await server.webhookDispatcher.tick();
      clock.advance(1_000);
      await server.webhookDispatcher.tick();
      const listAfterSecretDisableText = await (
        await fetch(`${server.url}/api/v1/webhooks`, { headers: humanAuth })
      ).text();
      expect(listAfterSecretDisableText).not.toContain(distinctiveSecret);
      const listAfterSecretDisable = WebhookListOutputSchema.parse(
        JSON.parse(listAfterSecretDisableText),
      );
      const secondSummary = listAfterSecretDisable.webhooks.find((w) => w.id === created2.id);
      expect(secondSummary?.disabled).toBe(true);
      expect(secondSummary?.disabled_reason).toContain("[REDACTED]");

      // 5. PATCH re-enable and DELETE responses never contain the secret
      const patchText = await (
        await fetch(`${server.url}/api/v1/webhooks/${created.id}`, {
          method: "PATCH",
          headers: { ...humanAuth, "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      ).text();
      expect(patchText).not.toContain(distinctiveSecret);

      const delText = await (
        await fetch(`${server.url}/api/v1/webhooks/${created.id}`, {
          method: "DELETE",
          headers: humanAuth,
        })
      ).text();
      expect(delText).not.toContain(distinctiveSecret);

      // 6. Close server and assert NO console.* call ever contained the secret
      await server.close();
      await desk.close();
      expect(capturedLogs.join("\n")).not.toContain(distinctiveSecret);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("prevents DNS rebinding TOCTOU against a real local HTTP receiver when allowPrivate=false", async () => {
    const received: ReceivedWebhook[] = [];
    const receiver = await startLocalReceiver((req, rawBody, res) => {
      received.push({
        rawBody,
        json: rawBody ? JSON.parse(rawBody) : null,
        headers: { host: req.headers.host },
      });
      res.statusCode = 200;
      res.end("ok");
    });
    cleanups.push(() => receiver.close());

    let lookupCalls = 0;
    const rebindingLookup: WebhookDnsLookup = async (hostname) => {
      expect(hostname).toBe("rebind.test");
      lookupCalls += 1;
      // 1st lookup (registration) returns a public IP; subsequent lookups rebind to 127.0.0.1.
      if (lookupCalls === 1) {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      return [{ address: "127.0.0.1", family: 4 }];
    };

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      webhooks: {
        allowPrivate: false,
        lookup: rebindingLookup,
        enabled: false,
      },
    });
    cleanups.push(() => server.close());

    // Registration succeeds because 1st lookup returned 93.184.216.34
    const regRes = await fetch(`${server.url}/api/v1/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `http://rebind.test:${receiver.port}/hook` }),
    });
    expect(regRes.status).toBe(201);
    const created = WebhookCreateOutputSchema.parse(await regRes.json());
    expect(lookupCalls).toBe(1);

    await server.desk.changes.write("human:local", {
      id: "company/rebind-check",
      type: "Note",
      body: "Must not reach 127.0.0.1",
    });

    const tick = await server.webhookDispatcher.tick();
    expect(tick.enqueued).toBe(1);
    expect(tick.delivered).toBe(0);
    expect(tick.retrying).toBe(1);
    expect(lookupCalls).toBe(2);
    expect(received).toHaveLength(0);

    const deliveries = await server.desk.webhooks.listDeliveries(created.id);
    expect(deliveries[0]?.last_error).toContain("loopback");
  });

  it("pins HTTP delivery to the validated IP while preserving Host header, handles multiple addresses, and never follows 3xx redirects", async () => {
    const received: {
      url: string | undefined;
      host: string | undefined;
      timestamp: string | undefined;
      signature: string | undefined;
      rawBody: string;
    }[] = [];
    let redirectHits = 0;

    const receiver = await startLocalReceiver((req, rawBody, res) => {
      if (req.url === "/redirect") {
        res.statusCode = 302;
        res.setHeader("Location", `http://127.0.0.1:${receiver.port}/redirected`);
        res.end();
        return;
      }
      if (req.url === "/redirected") {
        redirectHits += 1;
        res.statusCode = 200;
        res.end("should never be called");
        return;
      }
      received.push({
        url: req.url,
        host: req.headers.host,
        timestamp: req.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] as string | undefined,
        signature: req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] as string | undefined,
        rawBody,
      });
      res.statusCode = 200;
      res.end("ok");
    });
    cleanups.push(() => receiver.close());

    let pinnedLookupCalls = 0;
    const pinnedLookup: WebhookDnsLookup = async (hostname) => {
      if (hostname === "pinned.test") {
        pinnedLookupCalls += 1;
        // Must only be called once for registration and once per delivery attempt (never twice during connect).
        if (pinnedLookupCalls > 2) {
          throw new Error("Unexpected extra DNS lookup during pinned delivery");
        }
        return [{ address: "127.0.0.1", family: 4 }];
      }
      if (hostname === "multi.test") {
        return [
          { address: "127.0.0.1", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ];
      }
      throw new Error(`ENOTFOUND ${hostname}`);
    };

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const server = await startNodeServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      webhooks: {
        allowPrivate: true,
        lookup: pinnedLookup,
        enabled: false,
      },
    });
    cleanups.push(() => server.close());

    const whPinned = await server.desk.webhooks.register("human:local", {
      url: `http://pinned.test:${receiver.port}/hook?source=pin`,
    });
    const whMulti = await server.desk.webhooks.register("human:local", {
      url: `http://multi.test:${receiver.port}/multi`,
    });
    const whRedirect = await server.desk.webhooks.register("human:local", {
      url: `http://multi.test:${receiver.port}/redirect`,
    });

    await server.desk.changes.write("human:local", {
      id: "company/pinned-test",
      type: "Note",
      body: "Verify pinned delivery",
    });

    const tick = await server.webhookDispatcher.tick();
    expect(tick.enqueued).toBe(3);
    expect(tick.delivered).toBe(2);
    expect(tick.retrying).toBe(1);
    expect(pinnedLookupCalls).toBe(2);
    expect(redirectHits).toBe(0);

    const nowSeconds = Math.floor(Date.parse(clock.now()) / 1000);
    const pinnedHit = received.find((r) => r.url === "/hook?source=pin");
    expect(pinnedHit).toBeDefined();
    expect(pinnedHit?.host).toBe(`pinned.test:${receiver.port}`);
    expect(
      verifyWebhookSignature(
        whPinned.secret,
        pinnedHit?.timestamp ?? "",
        pinnedHit?.rawBody ?? "",
        pinnedHit?.signature ?? "",
        { nowSeconds },
      ),
    ).toBe(true);

    const multiHit = received.find((r) => r.url === "/multi");
    expect(multiHit).toBeDefined();
    expect(multiHit?.host).toBe(`multi.test:${receiver.port}`);
    expect(
      verifyWebhookSignature(
        whMulti.secret,
        multiHit?.timestamp ?? "",
        multiHit?.rawBody ?? "",
        multiHit?.signature ?? "",
        { nowSeconds },
      ),
    ).toBe(true);

    const redirectDeliveries = await server.desk.webhooks.listDeliveries(whRedirect.id);
    expect(redirectDeliveries[0]?.last_error).toContain("Redirect not followed (HTTP 302)");
  });

  it("supports IPv6 pinned addresses and literal IPv6 webhook URLs with bracketed Host headers", async () => {
    const received: { url: string | undefined; host: string | undefined }[] = [];
    let receiver: { url: string; port: number; close: () => Promise<void> };
    try {
      receiver = await startLocalReceiver((req, _rawBody, res) => {
        received.push({ url: req.url, host: req.headers.host });
        res.statusCode = 200;
        res.end("ok");
      }, "::1");
    } catch (error) {
      // Skip only on environments where IPv6 loopback is disabled in the kernel.
      const code = (error as { code?: string }).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return;
      throw error;
    }
    cleanups.push(() => receiver.close());

    const ipv6Lookup: WebhookDnsLookup = async (hostname) => {
      if (hostname === "pinned6.test") {
        return [{ address: "::1", family: 6 }];
      }
      throw new Error(`ENOTFOUND ${hostname}`);
    };

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { allowPrivate: true, lookup: ipv6Lookup },
    });
    cleanups.push(() => desk.close());

    await desk.webhooks.register("human:owner", {
      url: `http://pinned6.test:${receiver.port}/by-name`,
    });
    await desk.webhooks.register("human:owner", {
      url: `http://[::1]:${receiver.port}/by-literal`,
    });

    await desk.changes.write("human:owner", {
      id: "company/ipv6-test",
      type: "Note",
      body: "Verify IPv6 pinning",
    });

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      allowPrivate: true,
      lookup: ipv6Lookup,
    });
    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(2);

    expect(received).toContainEqual({
      url: "/by-name",
      host: `pinned6.test:${receiver.port}`,
    });
    expect(received).toContainEqual({
      url: "/by-literal",
      host: `[::1]:${receiver.port}`,
    });
  });

  it("pins HTTPS delivery to the validated IP while preserving Host and TLS SNI (servername)", async () => {
    const certDir = await mkdtemp(join(tmpdir(), "loredesk-wh-tls-"));
    cleanups.push(() => rm(certDir, { recursive: true, force: true }));

    const keyPath = join(certDir, "key.pem");
    const certPath = join(certDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=pinned.test",
        "-addext",
        "subjectAltName=DNS:pinned.test",
      ],
      { stdio: "ignore" },
    );
    const key = await readFile(keyPath, "utf8");
    const cert = await readFile(certPath, "utf8");

    let observedSni: string | undefined;
    let observedHost: string | undefined;
    let observedTimestamp: string | undefined;
    let observedSignature: string | undefined;
    let observedBody = "";

    const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
      observedSni = (req.socket as TLSSocket).servername || undefined;
      observedHost = req.headers.host;
      observedTimestamp = req.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] as string | undefined;
      observedSignature = req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] as string | undefined;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        observedBody = Buffer.concat(chunks).toString("utf8");
        res.statusCode = 200;
        res.end("ok");
      });
    });

    await new Promise<void>((resolve, reject) => {
      httpsServer.once("error", reject);
      httpsServer.listen(0, "127.0.0.1", () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          httpsServer.close(() => resolve());
          httpsServer.closeAllConnections?.();
        }),
    );
    const tlsPort = (httpsServer.address() as AddressInfo).port;

    let lookupCalls = 0;
    const tlsLookup: WebhookDnsLookup = async (hostname) => {
      expect(hostname).toBe("pinned.test");
      lookupCalls += 1;
      if (lookupCalls > 2) {
        throw new Error("Unexpected extra DNS lookup during HTTPS pinned delivery");
      }
      return [{ address: "127.0.0.1", family: 4 }];
    };

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { allowPrivate: true, lookup: tlsLookup },
    });
    cleanups.push(() => desk.close());

    const created = await desk.webhooks.register("human:owner", {
      url: `https://pinned.test:${tlsPort}/tls-hook`,
    });

    await desk.changes.write("human:owner", {
      id: "company/tls-test",
      type: "Note",
      body: "Verify HTTPS SNI pinning",
    });

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      allowPrivate: true,
      lookup: tlsLookup,
      transport: createPinnedWebhookTransport({ ca: cert }),
    });

    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(1);
    expect(lookupCalls).toBe(2);
    expect(observedSni).toBe("pinned.test");
    expect(observedHost).toBe(`pinned.test:${tlsPort}`);
    expect(
      verifyWebhookSignature(
        created.secret,
        observedTimestamp ?? "",
        observedBody,
        observedSignature ?? "",
        { nowSeconds: Math.floor(Date.parse(clock.now()) / 1000) },
      ),
    ).toBe(true);
  });

  it("enforces requestTimeoutMs and aborts cleanly over the real pinned node:http transport", async () => {
    const hangingSockets: ServerResponse[] = [];
    const receiver = await startLocalReceiver((_req, _rawBody, res) => {
      // Hold response open until server closes to force a client-side request timeout.
      hangingSockets.push(res);
    });
    cleanups.push(async () => {
      for (const res of hangingSockets) {
        if (!res.writableEnded) res.end();
      }
      await receiver.close();
    });

    const pinnedLookup: WebhookDnsLookup = async () => [{ address: "127.0.0.1", family: 4 }];
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { allowPrivate: true, lookup: pinnedLookup },
    });
    cleanups.push(() => desk.close());

    const created = await desk.webhooks.register("human:owner", {
      url: `http://slow-pinned.test:${receiver.port}/hang`,
    });
    await desk.changes.write("human:owner", {
      id: "company/timeout-pinned",
      type: "Note",
      body: "Trigger real socket timeout",
    });

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      allowPrivate: true,
      lookup: pinnedLookup,
      requestTimeoutMs: 50,
    });

    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(0);
    expect(tick.retrying).toBe(1);

    const deliveries = await desk.webhooks.listDeliveries(created.id);
    expect(deliveries[0]?.last_error).toContain("Request timed out after 50ms");
  });

  it("enforces connect-time SSRF blocklist check inside the pinned transport lookup", async () => {
    const runLookup = (
      address: string,
      family: 4 | 6,
      allowPrivate: boolean,
      all: boolean,
    ): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const lookup = createPinnedWebhookLookup({ address, family }, allowPrivate);
        lookup("target.test", all ? { all: true } : {}, (err, addr, fam) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(all ? addr : { address: addr, family: fam });
        });
      });

    // Blocked link-local/cloud metadata IP is rejected regardless of allowPrivate
    await expect(runLookup("169.254.169.254", 4, false, false)).rejects.toThrow(/link_local/);
    await expect(runLookup("169.254.169.254", 4, false, true)).rejects.toThrow(/link_local/);
    await expect(runLookup("169.254.169.254", 4, true, false)).rejects.toThrow(/link_local/);
    await expect(runLookup("169.254.169.254", 4, true, true)).rejects.toThrow(/link_local/);

    // Loopback is rejected when allowPrivate=false, allowed when allowPrivate=true
    await expect(runLookup("127.0.0.1", 4, false, false)).rejects.toThrow(/loopback/);
    await expect(runLookup("127.0.0.1", 4, false, true)).rejects.toThrow(/loopback/);
    await expect(runLookup("127.0.0.1", 4, true, false)).resolves.toEqual({
      address: "127.0.0.1",
      family: 4,
    });
    await expect(runLookup("127.0.0.1", 4, true, true)).resolves.toEqual([
      { address: "127.0.0.1", family: 4 },
    ]);

    // Public IP is allowed when allowPrivate=false
    await expect(runLookup("93.184.216.34", 4, false, false)).resolves.toEqual({
      address: "93.184.216.34",
      family: 4,
    });

    // End-to-end through createPinnedWebhookTransport against a real local receiver
    let hits = 0;
    const receiver = await startLocalReceiver((_req, _rawBody, res) => {
      hits += 1;
      res.statusCode = 200;
      res.end("ok");
    });
    cleanups.push(() => receiver.close());

    const transport = createPinnedWebhookTransport();
    const controller = new AbortController();

    // Blocked metadata pinned address fails at connect time before touching the network
    await expect(
      transport({
        url: new URL(`http://meta.test:${receiver.port}/hook`),
        pinnedAddress: { address: "169.254.169.254", family: 4 },
        allowPrivate: true,
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: controller.signal,
      }),
    ).rejects.toThrow(/link_local/);

    // Loopback pinned address fails when allowPrivate=false and never reaches the receiver
    await expect(
      transport({
        url: new URL(`http://local.test:${receiver.port}/hook`),
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        allowPrivate: false,
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: controller.signal,
      }),
    ).rejects.toThrow(/loopback/);
    expect(hits).toBe(0);

    // Loopback pinned address succeeds when allowPrivate=true
    const okRes = await transport({
      url: new URL(`http://local.test:${receiver.port}/hook`),
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      allowPrivate: true,
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    expect(okRes.status).toBe(200);
    expect(hits).toBe(1);
  });

  it("re-enables a disabled webhook via PATCH /api/v1/webhooks/{id} and resumes from the oldest undelivered seq without skipping events", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        backoffMs: [1_000],
        maxAttempts: 2,
      },
    });
    cleanups.push(() => desk.close());

    const human = await desk.actors.addActor("human:owner", { withToken: true });
    const agent = await desk.actors.addActor("agent:bot", { withToken: true });

    let shouldFail = false;
    const deliveredSeqs: number[] = [];
    const deliveredSnapshots: {
      seq: number;
      rawBody: string;
      timestamp: string;
      signature: string;
      sentAtSeconds: number;
    }[] = [];

    const fakeTransport: WebhookTransport = async (req) => {
      if (shouldFail) {
        return { status: 500 };
      }
      const rawBody = req.body;
      const parsed = WebhookDeliveryBodySchema.parse(JSON.parse(rawBody));
      deliveredSeqs.push(parsed.seq);
      deliveredSnapshots.push({
        seq: parsed.seq,
        rawBody,
        timestamp: req.headers[WEBHOOK_TIMESTAMP_HEADER] ?? "",
        signature: req.headers[WEBHOOK_SIGNATURE_HEADER] ?? "",
        sentAtSeconds: Math.floor(Date.parse(clock.now()) / 1000),
      });
      return { status: 200 };
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      transport: fakeTransport,
      lookup: PUBLIC_LOOKUP,
    });

    const tokenApp = createApp({ desk, authMode: "token" });
    const publicApp = createApp({ desk, authMode: "public-read" });

    // Pre-existing task so we can emit a pure `task.commented` (non-matching) event while disabled
    const existingTask = await desk.tasks.taskCreate("human:owner", {
      title: "Pre-existing task",
      body: "Used for non-matching comment event",
    });

    // Register webhook subscribing to concept.written only
    const createRes = await tokenApp.request("/api/v1/webhooks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        url: "https://hooks.example.com/resume",
        kinds: ["concept.written"],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = WebhookCreateOutputSchema.parse(await createRes.json());

    // Event 1 succeeds (starts after pre-existing task events)
    await desk.changes.write("human:owner", {
      id: "notes/e1",
      type: "Note",
      body: "Event 1",
    });
    await dispatcher.tick();
    expect(deliveredSeqs).toHaveLength(1);
    const firstSeq = deliveredSeqs[0];
    if (firstSeq === undefined) throw new Error("Expected first delivered seq");

    // Receiver starts failing; write events 2, 3, 4, 5 (all enqueued; 2-4 will exhaust and disable, 5 stays pending)
    shouldFail = true;
    for (const n of [2, 3, 4, 5]) {
      await desk.changes.write("human:owner", {
        id: `notes/e${n}`,
        type: "Note",
        body: `Event ${n}`,
      });
    }

    // Exhaust events 2, 3, 4 (maxAttempts=2, default maxConsecutiveFailures=3)
    await dispatcher.tick(); // e2 attempt 1
    clock.advance(1_000);
    await dispatcher.tick(); // e2 attempt 2 (failed #1) + e3 attempt 1
    clock.advance(1_000);
    await dispatcher.tick(); // e3 attempt 2 (failed #2) + e4 attempt 1
    clock.advance(1_000);
    await dispatcher.tick(); // e4 attempt 2 (failed #3 -> auto-disabled!)

    const disabledList = WebhookListOutputSchema.parse(
      await (
        await tokenApp.request("/api/v1/webhooks", {
          headers: { authorization: `Bearer ${human.token}` },
        })
      ).json(),
    );
    expect(disabledList.webhooks[0]).toMatchObject({
      id: created.id,
      disabled: true,
      consecutive_failures: 3,
    });
    expect(disabledList.webhooks[0]?.disabled_at).toBeDefined();
    expect(disabledList.webhooks[0]?.disabled_reason).toContain(
      "Disabled after 3 consecutive failed deliveries",
    );

    // Emit more events WHILE disabled (2 matching concept.written + 1 non-matching task.commented)
    await desk.changes.write("human:owner", {
      id: "notes/e6",
      type: "Note",
      body: "Created while disabled 1",
    });
    await desk.tasks.taskUpdate("human:owner", {
      id: existingTask.id,
      comment: "Ignored task.commented while disabled",
    });
    await desk.changes.write("human:owner", {
      id: "notes/e8",
      type: "Note",
      body: "Created while disabled 2",
    });

    // Ticking while disabled delivers nothing
    shouldFail = false;
    clock.advance(10_000);
    const disabledTick = await dispatcher.tick();
    expect(disabledTick.attempted).toBe(0);
    expect(deliveredSeqs).toEqual([firstSeq]);

    // Auth & validation checks on PATCH /api/v1/webhooks/{id}
    const anonPatch = await publicApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", [ACTOR_HEADER]: "human:owner" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(anonPatch.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonPatch.json()).error.code).toBe("PUBLIC_READ_ONLY");

    const agentPatch = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${agent.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(agentPatch.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await agentPatch.json()).error.code).toBe("FORBIDDEN");

    const badBodyPatch = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(badBodyPatch.status).toBe(400);
    expect(ErrorEnvelopeSchema.parse(await badBodyPatch.json()).error.code).toBe("INVALID_INPUT");

    const missingPatch = await tokenApp.request("/api/v1/webhooks/wh_does_not_exist", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(missingPatch.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(await missingPatch.json()).error.code).toBe("NOT_FOUND");

    // Re-enable as human -> 200 with summary (no secret)
    const reenableRes = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(reenableRes.status).toBe(200);
    const reenableText = await reenableRes.text();
    expect(reenableText).not.toContain(created.secret);
    const summary = WebhookSummarySchema.parse(JSON.parse(reenableText));
    expect(summary.disabled).toBe(false);
    expect(summary.disabled_at).toBeUndefined();
    expect(summary.disabled_reason).toBeUndefined();
    expect(summary.consecutive_failures).toBe(0);

    // Tick now resumes strictly from oldest undelivered seq (+1, +2, +3, +4, +5, +7; +6 is task.commented) — no skipped matching events, firstSeq NOT redelivered
    const resumedTick = await dispatcher.tick();
    expect(resumedTick.delivered).toBe(6);
    expect(deliveredSeqs).toEqual([
      firstSeq,
      firstSeq + 1,
      firstSeq + 2,
      firstSeq + 3,
      firstSeq + 4,
      firstSeq + 5,
      firstSeq + 7,
    ]);

    // Every resumed delivery has a valid anti-replay timestamp & HMAC signature
    for (const snap of deliveredSnapshots) {
      expect(
        verifyWebhookSignature(created.secret, snap.timestamp, snap.rawBody, snap.signature, {
          nowSeconds: snap.sentAtSeconds,
        }),
      ).toBe(true);
    }
  });

  it("falls back to the next vetted IP address on pre-connect errors with the real pinned transport, and records failure when all refuse", async () => {
    const received: {
      url: string | undefined;
      host: string | undefined;
      timestamp: string | undefined;
      signature: string | undefined;
      rawBody: string;
    }[] = [];

    // Real HTTP receiver listening ONLY on 127.0.0.1 (not ::1)
    const receiver = await startLocalReceiver((req, rawBody, res) => {
      received.push({
        url: req.url,
        host: req.headers.host,
        timestamp: req.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] as string | undefined,
        signature: req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] as string | undefined,
        rawBody,
      });
      res.statusCode = 200;
      res.end("ok");
    }, "127.0.0.1");
    cleanups.push(() => receiver.close());

    // Bind and immediately close a temporary server to get an unused port where both ::1 and 127.0.0.1 refuse
    const closedReceiver = await startLocalReceiver((_req, _rawBody, res) => {
      res.statusCode = 200;
      res.end("ok");
    }, "127.0.0.1");
    const closedPort = closedReceiver.port;
    await closedReceiver.close();

    // Lookup returns ::1 FIRST, then 127.0.0.1 (the classic localhost IPv6-first dual-stack case)
    const dualStackLookup: WebhookDnsLookup = async (hostname) => {
      if (hostname === "localhost") {
        return [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ];
      }
      throw new Error(`ENOTFOUND ${hostname}`);
    };

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { allowPrivate: true, lookup: dualStackLookup },
    });
    cleanups.push(() => desk.close());

    const whOk = await desk.webhooks.register("human:owner", {
      url: `http://localhost:${receiver.port}/fallback`,
    });
    const whAllRefuse = await desk.webhooks.register("human:owner", {
      url: `http://localhost:${closedPort}/refused`,
    });

    await desk.changes.write("human:owner", {
      id: "company/fallback-test",
      type: "Note",
      body: "Verify ::1 -> 127.0.0.1 fallback",
    });

    // Uses the REAL default pinned transport (no transport override)
    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      allowPrivate: true,
      lookup: dualStackLookup,
    });

    const tick = await dispatcher.tick();
    expect(tick.enqueued).toBe(2);
    expect(tick.delivered).toBe(1);
    expect(tick.retrying).toBe(1);

    // Fallback succeeded against 127.0.0.1 with original Host header and valid signature
    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe("/fallback");
    expect(received[0]?.host).toBe(`localhost:${receiver.port}`);
    expect(
      verifyWebhookSignature(
        whOk.secret,
        received[0]?.timestamp ?? "",
        received[0]?.rawBody ?? "",
        received[0]?.signature ?? "",
        { nowSeconds: Math.floor(Date.parse(clock.now()) / 1000) },
      ),
    ).toBe(true);

    // When ALL addresses refuse, delivery is recorded as a single failed attempt in retry backoff
    const refusedDeliveries = await desk.webhooks.listDeliveries(whAllRefuse.id);
    expect(refusedDeliveries).toHaveLength(1);
    expect(refusedDeliveries[0]?.status).toBe("pending");
    expect(refusedDeliveries[0]?.attempts).toBe(1);
    expect(refusedDeliveries[0]?.last_error).toBeDefined();
  });

  it("does not fall back to another address after an HTTP error status or timeout of an established request", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const multiLookup: WebhookDnsLookup = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ];
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: multiLookup },
    });
    cleanups.push(() => desk.close());

    const whHttpErr = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/http-500",
    });
    const whTimeout = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/established-timeout",
    });
    const whConnectFallback = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/connect-fallback",
    });

    const attemptedIps: Record<string, string[]> = {
      "/http-500": [],
      "/established-timeout": [],
      "/connect-fallback": [],
    };
    const transport: WebhookTransport = (req) => {
      attemptedIps[req.url.pathname]?.push(req.pinnedAddress.address);
      if (req.url.pathname === "/http-500") {
        return Promise.resolve({ status: 500 });
      }
      if (req.url.pathname === "/established-timeout") {
        return new Promise((_resolve, reject) => {
          req.signal.addEventListener("abort", () => reject(new Error("Request timed out")), {
            once: true,
          });
        });
      }
      if (req.pinnedAddress.address === "93.184.216.34") {
        const err = new Error("connect EHOSTUNREACH") as NodeJS.ErrnoException;
        err.code = "EHOSTUNREACH";
        return Promise.reject(err);
      }
      return Promise.resolve({ status: 200 });
    };

    await desk.changes.write("human:owner", {
      id: "company/no-fallback-check",
      type: "Note",
      body: "Verify fallback boundaries",
    });

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      lookup: multiLookup,
      transport,
      requestTimeoutMs: 40,
    });
    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(1);
    expect(tick.retrying).toBe(2);

    // HTTP 500 and established request timeout MUST NOT try the second address
    expect(attemptedIps["/http-500"]).toEqual(["93.184.216.34"]);
    expect(attemptedIps["/established-timeout"]).toEqual(["93.184.216.34"]);
    // Pre-connect EHOSTUNREACH falls back to the second vetted address
    expect(attemptedIps["/connect-fallback"]).toEqual(["93.184.216.34", "93.184.216.35"]);

    expect((await desk.webhooks.listDeliveries(whHttpErr.id))[0]?.attempts).toBe(1);
    expect((await desk.webhooks.listDeliveries(whTimeout.id))[0]?.last_error).toContain(
      "Request timed out after 40ms",
    );
    expect((await desk.webhooks.listDeliveries(whConnectFallback.id))[0]?.status).toBe("delivered");
  });

  it("disallows any unpinned fetch delivery path at both type and runtime level", async () => {
    // Compile-time assertions: neither WebhookDispatcherOptions nor StartNodeServerWebhookOptions accepts `fetch`.
    type AssertFalse<T extends false> = T;
    const _noDispatcherFetch: AssertFalse<
      "fetch" extends keyof WebhookDispatcherOptions ? true : false
    > = false;
    const _noServerWebhookFetch: AssertFalse<
      "fetch" extends keyof StartNodeServerWebhookOptions ? true : false
    > = false;
    expect(_noDispatcherFetch).toBe(false);
    expect(_noServerWebhookFetch).toBe(false);

    // Runtime check: default transport connects to the pinned address returned by lookup
    // even for an `.invalid` hostname that cannot resolve via real DNS, and ignores any cast `fetch` key.
    const receivedHosts: string[] = [];
    const receiver = await startLocalReceiver((req, _rawBody, res) => {
      receivedHosts.push(req.headers.host ?? "");
      res.statusCode = 200;
      res.end("ok");
    }, "127.0.0.1");
    cleanups.push(() => receiver.close());

    const pinnedLookup: WebhookDnsLookup = async (hostname) => {
      if (hostname === "unpinned-proof.invalid") {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      throw new Error(`ENOTFOUND ${hostname}`);
    };

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { allowPrivate: true, lookup: pinnedLookup },
    });
    cleanups.push(() => desk.close());

    await desk.webhooks.register("human:owner", {
      url: `http://unpinned-proof.invalid:${receiver.port}/hook`,
    });
    await desk.changes.write("human:owner", {
      id: "company/pinned-only",
      type: "Note",
      body: "Always uses pinned transport",
    });

    let rogueFetchCalled = false;
    const optionsWithRogueFetch = {
      webhooks: desk.webhooks,
      clock,
      allowPrivate: true,
      lookup: pinnedLookup,
      fetch: () => {
        rogueFetchCalled = true;
        return Promise.reject(new Error("unpinned fetch must never be called"));
      },
    } as unknown as WebhookDispatcherOptions;

    const dispatcher = new WebhookDispatcher(optionsWithRogueFetch);
    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(1);
    expect(rogueFetchCalled).toBe(false);
    expect(receivedHosts).toEqual([`unpinned-proof.invalid:${receiver.port}`]);
  });

  it("isolates webhooks so a hanging receiver never delays deliveries to healthy webhooks while keeping per-webhook seq ordering and concurrency cap", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: PUBLIC_LOOKUP },
    });
    cleanups.push(() => desk.close());

    const whHanging = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/hanging-a",
    });
    const whHealthy = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/healthy-b",
    });

    let hangingStarted!: () => void;
    const hangingStartedPromise = new Promise<void>((resolve) => {
      hangingStarted = resolve;
    });
    let releaseHanging: (() => void) | undefined;
    const healthyDeliveredSeqs: number[] = [];
    let healthyInFlight = 0;
    let maxHealthyConcurrent = 0;
    let totalInFlight = 0;
    let maxTotalConcurrent = 0;

    const transport: WebhookTransport = (req) => {
      totalInFlight += 1;
      maxTotalConcurrent = Math.max(maxTotalConcurrent, totalInFlight);

      if (req.url.pathname === "/hanging-a") {
        return new Promise((resolve, reject) => {
          hangingStarted();
          const onAbort = () => {
            totalInFlight -= 1;
            reject(new Error("aborted"));
          };
          req.signal.addEventListener("abort", onAbort, { once: true });
          releaseHanging = () => {
            req.signal.removeEventListener("abort", onAbort);
            totalInFlight -= 1;
            resolve({ status: 200 });
          };
        });
      }

      healthyInFlight += 1;
      maxHealthyConcurrent = Math.max(maxHealthyConcurrent, healthyInFlight);
      const parsed = JSON.parse(req.body) as { seq: number };
      return new Promise((resolve) => {
        setTimeout(() => {
          healthyDeliveredSeqs.push(parsed.seq);
          healthyInFlight -= 1;
          totalInFlight -= 1;
          resolve({ status: 200 });
        }, 5);
      });
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      lookup: PUBLIC_LOOKUP,
      transport,
      requestTimeoutMs: 30_000,
      concurrency: 2,
    });
    cleanups.push(async () => {
      dispatcher.stop();
    });

    // Emit two initial events
    await desk.changes.write("human:owner", { id: "notes/iso-1", type: "Note", body: "One" });
    await desk.changes.write("human:owner", { id: "notes/iso-2", type: "Note", body: "Two" });

    // Start background polling with short tick interval
    const stop = dispatcher.start({ tickIntervalMs: 15 });
    await hangingStartedPromise;

    // Wait for healthy webhook B to deliver BOTH events 1 and 2 while A is STILL hanging
    const waitUntil = async (predicate: () => Promise<boolean>, timeoutMs = 2_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("Timed out waiting for condition");
    };

    await waitUntil(async () => {
      const bDeliveries = await desk.webhooks.listDeliveries(whHealthy.id);
      return bDeliveries.length === 2 && bDeliveries.every((d) => d.status === "delivered");
    });

    // Assert A's first delivery is STILL 'delivering' while B's deliveries are 'delivered'
    const aDeliveriesMid = await desk.webhooks.listDeliveries(whHanging.id);
    expect(aDeliveriesMid[0]?.status).toBe("delivering");
    expect(aDeliveriesMid[1]?.status).toBe("pending");

    // Emit a 3rd event WHILE A is STILL hanging; next background tick must NOT be blocked by A!
    await desk.changes.write("human:owner", { id: "notes/iso-3", type: "Note", body: "Three" });

    await waitUntil(async () => {
      const bDeliveries = await desk.webhooks.listDeliveries(whHealthy.id);
      return bDeliveries.length === 3 && bDeliveries.every((d) => d.status === "delivered");
    });

    // Emit a 4th event while A is STILL hanging and verify direct `await dispatcher.tick()` also
    // resolves immediately for healthy webhook B without waiting for A.
    await desk.changes.write("human:owner", { id: "notes/iso-4", type: "Note", body: "Four" });
    const directTick = await dispatcher.tick();
    expect(directTick.delivered).toBeGreaterThanOrEqual(0);
    await waitUntil(async () => {
      const bDeliveries = await desk.webhooks.listDeliveries(whHealthy.id);
      return bDeliveries.length === 4 && bDeliveries.every((d) => d.status === "delivered");
    });

    // A's delivery 1 is STILL 'delivering' while B has delivered all 4 in strict ascending seq order
    expect((await desk.webhooks.listDeliveries(whHanging.id))[0]?.status).toBe("delivering");
    expect(healthyDeliveredSeqs).toEqual([1, 2, 3, 4]);
    // Strict single-flight per webhook and global concurrency cap honoured
    expect(maxHealthyConcurrent).toBe(1);
    expect(maxTotalConcurrent).toBeLessThanOrEqual(2);

    // Release hanging receiver A and stop cleanly
    releaseHanging?.();
    await waitUntil(async () => {
      const aDeliveries = await desk.webhooks.listDeliveries(whHanging.id);
      return aDeliveries[0]?.status === "delivered";
    });
    stop();
  });

  it("keeps delivery backoff and failure state untouched on PATCH enabled:true for an already-enabled webhook", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        backoffMs: [30_000],
        maxAttempts: 2,
        maxConsecutiveFailures: 3,
      },
    });
    cleanups.push(() => desk.close());

    const human = await desk.actors.addActor("human:owner", { withToken: true });
    const tokenApp = createApp({ desk, authMode: "token" });

    const createRes = await tokenApp.request("/api/v1/webhooks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        url: "https://hooks.example.com/backoff",
        secret: "a-16-char-secret",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = WebhookCreateOutputSchema.parse(await createRes.json());

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      lookup: PUBLIC_LOOKUP,
      transport: async () => ({ status: 503 }),
    });

    await desk.changes.write("human:owner", { id: "notes/b1", type: "Note", body: "One" });
    await desk.changes.write("human:owner", { id: "notes/b2", type: "Note", body: "Two" });

    // Exhaust event 1 (2 attempts -> consecutive_failures = 1, still enabled) and fail event 2 once (in backoff)
    await dispatcher.tick(); // b1 attempt 1
    clock.advance(30_000);
    await dispatcher.tick(); // b1 attempt 2 (failed, consecutive_failures=1) + b2 attempt 1 (pending, next_attempt_at=+30s)

    const beforeDeliveries = await desk.webhooks.listDeliveries(created.id);
    expect(beforeDeliveries[0]).toMatchObject({ status: "failed", attempts: 2 });
    expect(beforeDeliveries[1]).toMatchObject({ status: "pending", attempts: 1 });
    const expectedNextAttemptAt = beforeDeliveries[1]?.next_attempt_at;
    expect(expectedNextAttemptAt).toBe("2026-12-16T10:01:00.000Z");

    // Advance 5s (still inside backoff) and PATCH {"enabled": true} on the ALREADY ENABLED webhook
    clock.advance(5_000);
    const patchRes = await tokenApp.request(`/api/v1/webhooks/${created.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${human.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(patchRes.status).toBe(200);
    const patchSummary = WebhookSummarySchema.parse(await patchRes.json());
    expect(patchSummary.disabled).toBe(false);
    expect(patchSummary.consecutive_failures).toBe(1);

    // Delivery state (attempts, next_attempt_at, failed row) must be completely unchanged!
    const afterDeliveries = await desk.webhooks.listDeliveries(created.id);
    expect(afterDeliveries[0]).toMatchObject({ status: "failed", attempts: 2 });
    expect(afterDeliveries[1]).toMatchObject({
      status: "pending",
      attempts: 1,
      next_attempt_at: expectedNextAttemptAt,
    });
  });

  it("filters webhook deliveries at send time by creator ACL (D8): skips hidden events with seq gap, strips payload refs, reacts to ACL changes between enqueue and send, and keeps no-ACL creators unchanged", async () => {
    const clock = createFakeClock("2026-12-17T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        backoffMs: [30_000],
        maxAttempts: 3,
        maxConsecutiveFailures: 2,
      },
    });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:restricted", { withToken: true });
    await desk.actors.addActor("human:open", { withToken: true });

    // Pre-create projects before registering webhooks
    await desk.projects.projectCreate("human:open", {
      slug: "public-proj",
      title: "Public Proj",
      goal: "Visible",
    });
    await desk.projects.projectCreate("human:open", {
      slug: "secret-proj",
      title: "Secret Proj",
      goal: "Hidden",
    });

    // Apply initial ACL on human:restricted (human:open has NO ACL rows)
    await desk.acl.set("human:restricted", "finance/", "none");
    await desk.acl.set("human:restricted", "projects/secret-proj", "none");

    const whRestricted = await desk.webhooks.register("human:restricted", {
      url: "https://hooks.example.com/restricted",
      secret: "restricted-secret-16",
    });
    const whOpen = await desk.webhooks.register("human:open", {
      url: "https://hooks.example.com/open",
      secret: "open-secret-16ch",
    });

    const receivedRestricted: Array<{
      seq: number;
      kind: string;
      concept_id: string | null;
      payload: Record<string, unknown>;
    }> = [];
    const receivedOpen: Array<{
      seq: number;
      kind: string;
      concept_id: string | null;
      payload: Record<string, unknown>;
    }> = [];
    let failRestrictedRetryConcept = false;

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      lookup: PUBLIC_LOOKUP,
      transport: async (opts) => {
        const parsed = WebhookDeliveryBodySchema.parse(JSON.parse(opts.body));
        if (opts.url.pathname === "/restricted") {
          if (failRestrictedRetryConcept && parsed.concept_id === "notes/will-hide-on-retry") {
            return { status: 500 };
          }
          receivedRestricted.push({
            seq: parsed.seq,
            kind: parsed.kind,
            concept_id: parsed.concept_id,
            payload: parsed.payload,
          });
        } else {
          receivedOpen.push({
            seq: parsed.seq,
            kind: parsed.kind,
            concept_id: parsed.concept_id,
            payload: parsed.payload,
          });
        }
        return { status: 200 };
      },
    });

    // --- 1. Hidden concept, hidden-project task, deleted hidden-project task, and visible concept ---
    const hiddenConceptWrite = await desk.changes.write("human:open", {
      id: "finance/budget",
      type: "Note",
      body: "Secret numbers",
    });
    const visibleConceptWrite = await desk.changes.write("human:open", {
      id: "notes/public",
      type: "Note",
      body: "Public note",
    });
    // D3 task under hidden project, then deleted (tombstone)
    const deletedSecretTask = await desk.tasks.taskCreate("human:open", {
      title: "Secret Ephemeral Task",
      body: "Hidden by D3",
      project: "projects/secret-proj",
    });
    await desk.changes.delete("human:open", { id: deletedSecretTask.id });

    // Visible task blocked & unblocked by a hidden-project task -> payload.by must be stripped for restricted, preserved for open!
    const visibleTask = await desk.tasks.taskCreate("human:open", {
      title: "Visible Waiting Task",
      body: "Public",
      project: "projects/public-proj",
    });
    const hiddenBlocker = await desk.tasks.taskCreate("human:open", {
      title: "Hidden Blocker Task",
      body: "Secret",
      project: "projects/secret-proj",
      blocks: visibleTask.id,
    });
    await desk.tasks.taskClaim("human:open", { id: hiddenBlocker.id });
    await desk.tasks.taskUpdate("human:open", {
      id: hiddenBlocker.id,
      state: "done",
      result: "Secret answer",
    });

    // Mixed change reverted (touches notes/public + finance/budget) -> restricted gets only notes/public in concepts
    const mixedBatch = await desk.changes.writeBatch("human:open", [
      {
        id: "notes/public",
        type: "Note",
        body: "Public v2",
        expected_version: visibleConceptWrite.version,
      },
      {
        id: "finance/budget",
        type: "Note",
        body: "Secret v2",
        expected_version: hiddenConceptWrite.version,
      },
    ]);
    await desk.changes.revert("human:open", mixedBatch.change ?? "c-0");

    // Hidden-only change reverted -> skipped completely for restricted
    await desk.changes.revert("human:open", hiddenConceptWrite.change);

    await dispatcher.tick();

    // Restricted receiver MUST NOT see finance/budget, deletedSecretTask, or hiddenBlocker anywhere
    expect(receivedRestricted.some((e) => e.concept_id === "finance/budget")).toBe(false);
    expect(receivedRestricted.some((e) => e.concept_id === deletedSecretTask.id)).toBe(false);
    expect(receivedRestricted.some((e) => e.concept_id === hiddenBlocker.id)).toBe(false);
    expect(JSON.stringify(receivedRestricted)).not.toContain("finance/budget");
    expect(JSON.stringify(receivedRestricted)).not.toContain(deletedSecretTask.id);
    expect(JSON.stringify(receivedRestricted)).not.toContain(hiddenBlocker.id);

    // Restricted receiver DOES see notes/public and visibleTask, with a seq gap before notes/public
    const openPublicEv = receivedOpen.find(
      (e) => e.kind === "concept.written" && e.concept_id === "notes/public",
    );
    const openSecretEv = receivedOpen.find(
      (e) => e.kind === "concept.written" && e.concept_id === "finance/budget",
    );
    const restrictedPublicEv = receivedRestricted.find(
      (e) => e.kind === "concept.written" && e.concept_id === "notes/public",
    );
    expect(openSecretEv).toBeDefined();
    expect(openPublicEv).toBeDefined();
    expect(restrictedPublicEv).toBeDefined();
    expect(restrictedPublicEv?.seq).toBe(openPublicEv?.seq);
    // Receiver sees seq gap: finance/budget seq < notes/public seq and is absent
    expect((openSecretEv?.seq ?? 0) < (restrictedPublicEv?.seq ?? 0)).toBe(true);
    expect(receivedRestricted.some((e) => e.seq === openSecretEv?.seq)).toBe(false);

    // Payload references stripped for restricted, preserved unchanged for no-ACL open creator
    const restrictedBlocked = receivedRestricted.find(
      (e) => e.kind === "task.blocked" && e.concept_id === visibleTask.id,
    );
    const openBlocked = receivedOpen.find(
      (e) => e.kind === "task.blocked" && e.concept_id === visibleTask.id,
    );
    expect(restrictedBlocked).toBeDefined();
    expect(restrictedBlocked?.payload.by).toBeUndefined();
    expect(openBlocked?.payload.by).toBe(hiddenBlocker.id);

    const restrictedUnblocked = receivedRestricted.find(
      (e) => e.kind === "task.unblocked" && e.concept_id === visibleTask.id,
    );
    const openUnblocked = receivedOpen.find(
      (e) => e.kind === "task.unblocked" && e.concept_id === visibleTask.id,
    );
    expect(restrictedUnblocked).toBeDefined();
    expect(restrictedUnblocked?.payload.by).toBeUndefined();
    expect(openUnblocked?.payload.by).toBe(hiddenBlocker.id);

    // Mixed revert: restricted sees only ["notes/public"]; hidden-only revert skipped completely
    const restrictedReverts = receivedRestricted.filter((e) => e.kind === "change.reverted");
    const openReverts = receivedOpen.filter((e) => e.kind === "change.reverted");
    expect(openReverts).toHaveLength(2);
    expect(restrictedReverts).toHaveLength(1);
    expect(restrictedReverts[0]?.payload.concepts).toEqual(["notes/public"]);

    // Skipped deliveries are marked 'delivered' with no last_error and 0 attempts; webhook stays healthy
    const restrictedDeliveries = await desk.webhooks.listDeliveries(whRestricted.id);
    const skippedRow = restrictedDeliveries.find((d) => d.event_seq === openSecretEv?.seq);
    expect(skippedRow).toMatchObject({ status: "delivered", attempts: 0 });
    expect(skippedRow?.last_error).toBeUndefined();
    const summaries = await desk.webhooks.list("human:restricted");
    const restrictedSummary = summaries.find((w) => w.id === whRestricted.id);
    expect(restrictedSummary?.disabled).toBe(false);
    expect(restrictedSummary?.consecutive_failures).toBe(0);

    // --- 2. ACL changed BETWEEN enqueue and send takes effect immediately ---
    await desk.changes.write("human:open", {
      id: "notes/will-hide-before-send",
      type: "Note",
      body: "Visible at enqueue time",
    });
    await desk.changes.write("human:open", {
      id: "notes/stays-visible",
      type: "Note",
      body: "Always visible",
    });
    // Enqueue ONLY (do not send yet)
    await desk.webhooks.enqueueNewEvents();
    // Now hide notes/will-hide-before-send BEFORE sending
    await desk.acl.set("human:restricted", "notes/will-hide-before-send", "none");

    receivedRestricted.length = 0;
    receivedOpen.length = 0;
    await dispatcher.tick();

    expect(receivedRestricted.map((e) => e.concept_id)).toEqual(["notes/stays-visible"]);
    expect(receivedOpen.map((e) => e.concept_id)).toEqual([
      "notes/will-hide-before-send",
      "notes/stays-visible",
    ]);

    // --- 3. ACL changed DURING retry backoff takes effect on retry without failing/disabling ---
    failRestrictedRetryConcept = true;
    await desk.changes.write("human:open", {
      id: "notes/will-hide-on-retry",
      type: "Note",
      body: "Fails attempt 1, then hidden before retry",
    });
    await desk.changes.write("human:open", {
      id: "notes/after-retry-skip",
      type: "Note",
      body: "Delivered right after retry is skipped",
    });

    receivedRestricted.length = 0;
    await dispatcher.tick(); // attempt 1 fails with HTTP 500 -> enters backoff
    expect(receivedRestricted).toEqual([]);

    // Restrict the concept BEFORE retry fires
    await desk.acl.set("human:restricted", "notes/will-hide-on-retry", "none");
    clock.advance(30_000);
    await dispatcher.tick(); // retry is skipped via ACL without HTTP; next event delivered!

    expect(receivedRestricted.map((e) => e.concept_id)).toEqual(["notes/after-retry-skip"]);
    const afterSummaries = await desk.webhooks.list("human:restricted");
    const afterRestricted = afterSummaries.find((w) => w.id === whRestricted.id);
    expect(afterRestricted?.disabled).toBe(false);
    expect(afterRestricted?.consecutive_failures).toBe(0);
    expect(whOpen.id).toBeTruthy();
  });
});

describe("Issue #158: webhook channels, deliveries, test endpoint, signed inbound replies, ACL, and env bootstrap", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  const CHANNEL_LOOKUP: WebhookDnsLookup = async (hostname) => {
    if (
      hostname === "hooks.slack.com" ||
      hostname === "discord.com" ||
      hostname === "hooks.example.com"
    ) {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    if (hostname === "localhost" || hostname === "127.0.0.1") {
      return [{ address: "127.0.0.1", family: 4 }];
    }
    throw new Error(`ENOTFOUND ${hostname}`);
  };

  it("delivers Slack, Discord, and generic blocking_human payloads with HMAC verification and redacts URLs/secrets across GET, deliveries, test, and errors", async () => {
    const clock = createFakeClock("2026-12-18T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: CHANNEL_LOOKUP, maxAttempts: 2, backoffMs: [5_000] },
    });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    await desk.actors.addActor("agent:ops", { withToken: true });
    const token = admin.token as string;

    const captured: {
      url: string;
      headers: Record<string, string>;
      body: string;
    }[] = [];
    let forceTestRedirect: number | null = null;
    let forceErrorWithUrlAndSecret = false;

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      lookup: CHANNEL_LOOKUP,
      transport: async (req) => {
        if (forceErrorWithUrlAndSecret) {
          throw new Error(`Upstream rejected ${req.url.href} with secret slack_sign_secret_123456`);
        }
        if (forceTestRedirect !== null) {
          return { status: forceTestRedirect };
        }
        captured.push({ url: req.url.href, headers: req.headers, body: req.body });
        return { status: 200 };
      },
    });

    const app = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      webhookTestSender: (target) => dispatcher.sendTest(target),
    });

    const slackSecret = "slack_sign_secret_123456";
    const discordSecret = "discord_sign_secret_1234";
    const genericSecret = "generic_sign_secret_1234";
    const rawSlackUrl =
      "https://hooks.slack.com/services/T11111/B22222/secretSlackToken999?token=qsec_1234";
    const rawDiscordUrl = "https://discord.com/api/webhooks/777888999/secretDiscordTokenXYZ";
    const rawGenericUrl = "https://hooks.example.com/events?api_key=gkey_9999";

    const createOne = async (payload: Record<string, unknown>) => {
      const res = await app.request("/api/v1/webhooks", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return WebhookCreateOutputSchema.parse(await res.json());
    };

    const whSlack = await createOne({
      url: rawSlackUrl,
      channel: "slack",
      filter_mode: "blocking_human",
      secret: slackSecret,
    });
    const whDiscord = await createOne({
      url: rawDiscordUrl,
      channel: "discord",
      filter_mode: "blocking_human",
      secret: discordSecret,
    });
    const whGeneric = await createOne({
      url: rawGenericUrl,
      channel: "generic",
      filter_mode: "blocking_human",
      secret: genericSecret,
    });

    // Registration responses return redacted URLs
    expect(whSlack.url).toBe("https://hooks.slack.com/services/[REDACTED]?token=[REDACTED]");
    expect(whDiscord.url).toBe("https://discord.com/api/webhooks/777888999/[REDACTED]");
    expect(whGeneric.url).toBe("https://hooks.example.com/events?api_key=[REDACTED]");

    // GET /api/v1/webhooks redacts URLs and never leaks secrets
    const listRes = await app.request("/api/v1/webhooks", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listText = await listRes.text();
    expect(listText).not.toContain("secretSlackToken999");
    expect(listText).not.toContain("qsec_1234");
    expect(listText).not.toContain("secretDiscordTokenXYZ");
    expect(listText).not.toContain("gkey_9999");
    expect(listText).not.toContain(slackSecret);
    expect(listText).not.toContain(discordSecret);
    expect(listText).not.toContain(genericSecret);
    const listed = WebhookListOutputSchema.parse(JSON.parse(listText));
    expect(listed.webhooks.every((w) => w.has_secret === true)).toBe(true);

    // Create blocking human task -> all 3 channels receive formatted, signed deliveries
    const parent = await desk.tasks.taskCreate("agent:ops", {
      title: "Deploy v2",
      body: "Waiting for approval.",
      assignee: "agent:ops",
    });
    await desk.tasks.taskClaim("agent:ops", { id: parent.id });
    const blocker = await desk.tasks.taskCreate("agent:ops", {
      title: "Approve prod deploy?",
      body: "Verify checklist before prod push.",
      assignee: "human:admin",
      blocks: parent.id,
    });

    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(3);
    expect(captured).toHaveLength(3);

    const nowSec = Math.floor(Date.parse(clock.now()) / 1000);
    const slackCap = captured.find((c) => c.url.includes("hooks.slack.com"));
    const discordCap = captured.find((c) => c.url.includes("discord.com"));
    const genericCap = captured.find((c) => c.url.includes("hooks.example.com"));
    if (!slackCap || !discordCap || !genericCap) {
      throw new Error("Expected deliveries for all 3 webhook channels");
    }

    expect(
      verifyWebhookSignature(
        slackSecret,
        slackCap.headers[WEBHOOK_TIMESTAMP_HEADER] ?? "",
        slackCap.body,
        slackCap.headers[WEBHOOK_SIGNATURE_HEADER] ?? "",
        { nowSeconds: nowSec },
      ),
    ).toBe(true);
    expect(JSON.parse(slackCap.body)).toMatchObject({
      text: expect.stringContaining(blocker.id),
      blocks: expect.any(Array),
    });

    expect(
      verifyWebhookSignature(
        discordSecret,
        discordCap.headers[WEBHOOK_TIMESTAMP_HEADER] ?? "",
        discordCap.body,
        discordCap.headers[WEBHOOK_SIGNATURE_HEADER] ?? "",
        { nowSeconds: nowSec },
      ),
    ).toBe(true);
    expect(JSON.parse(discordCap.body)).toMatchObject({
      content: expect.stringContaining(blocker.id),
      embeds: [expect.objectContaining({ title: "Approve prod deploy?" })],
    });

    expect(
      verifyWebhookSignature(
        genericSecret,
        genericCap.headers[WEBHOOK_TIMESTAMP_HEADER] ?? "",
        genericCap.body,
        genericCap.headers[WEBHOOK_SIGNATURE_HEADER] ?? "",
        { nowSeconds: nowSec },
      ),
    ).toBe(true);
    expect(JSON.parse(genericCap.body)).toMatchObject({
      kind: "task.created",
      concept_id: blocker.id,
      task: expect.objectContaining({ id: blocker.id, blocks: parent.id }),
    });

    // POST /api/v1/webhooks/:id/test: success, redirects (301/302/307/308), and error redaction
    const okTestRes = await app.request(`/api/v1/webhooks/${whSlack.id}/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(okTestRes.status).toBe(200);
    expect(WebhookTestOutputSchema.parse(await okTestRes.json())).toEqual({
      ok: true,
      status: 200,
    });

    for (const redirectCode of [301, 302, 307, 308]) {
      forceTestRedirect = redirectCode;
      const rRes = await app.request(`/api/v1/webhooks/${whDiscord.id}/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(rRes.status).toBe(200);
      expect(WebhookTestOutputSchema.parse(await rRes.json())).toMatchObject({
        ok: false,
        status: redirectCode,
        error: expect.stringContaining(`Redirect not followed (HTTP ${redirectCode})`),
      });
    }
    forceTestRedirect = null;

    // Force transport error echoing raw URL + secret -> test AND delivery logs redact both!
    forceErrorWithUrlAndSecret = true;
    const errTestRes = await app.request(`/api/v1/webhooks/${whSlack.id}/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(errTestRes.status).toBe(200);
    const errTestBody = await errTestRes.text();
    expect(errTestBody).not.toContain("secretSlackToken999");
    expect(errTestBody).not.toContain("qsec_1234");
    expect(errTestBody).not.toContain(slackSecret);
    expect(WebhookTestOutputSchema.parse(JSON.parse(errTestBody))).toMatchObject({
      ok: false,
      error: expect.stringContaining("[REDACTED]"),
    });

    // Trigger another blocking task while failing to verify GET /api/v1/webhooks/:id/deliveries redacts errors
    await desk.tasks.taskCreate("agent:ops", {
      title: "Second approval",
      body: "Will fail delivery.",
      assignee: "human:admin",
      blocks: parent.id,
    });
    await dispatcher.tick();
    const delivRes = await app.request(`/api/v1/webhooks/${whSlack.id}/deliveries?limit=10`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delivRes.status).toBe(200);
    const delivText = await delivRes.text();
    expect(delivText).not.toContain("secretSlackToken999");
    expect(delivText).not.toContain("qsec_1234");
    expect(delivText).not.toContain(slackSecret);
    const delivs = WebhookDeliveryListOutputSchema.parse(JSON.parse(delivText));
    expect(delivs.deliveries.length).toBeGreaterThanOrEqual(2);
    expect(delivs.deliveries.some((d) => d.last_error?.includes("[REDACTED]"))).toBe(true);
  });

  it("handles signed inbound POST /api/v1/webhooks/:id/reply (Loredesk HMAC, Slack v0= JSON & form, Discord Ed25519 PING & reply) with strict auth, disabled, size, and ACL enforcement", async () => {
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: CHANNEL_LOOKUP },
    });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:admin", { withToken: true });
    await desk.actors.addActor("human:readonly", { withToken: true });
    await desk.actors.addActor("human:hidden", { withToken: true });
    await desk.actors.addActor("agent:worker", { withToken: true });
    await desk.acl.set("human:readonly", "", "read");
    await desk.acl.set("human:hidden", "tasks/", "none");

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const discordPubKeyHex = spkiDer.subarray(spkiDer.length - 32).toString("hex");

    const loredeskSecret = "whsec_loredesk_reply_secret_01";
    const slackSecret = "slack_reply_signing_secret_02";

    const whGeneric = await desk.webhooks.register("human:admin", {
      url: "https://hooks.example.com/generic",
      secret: loredeskSecret,
    });
    const whSlack = await desk.webhooks.register("human:admin", {
      url: "https://hooks.slack.com/services/T1/B2/secretTokenABC",
      channel: "slack",
      filter_mode: "blocking_human",
      secret: slackSecret,
    });
    const whDiscord = await desk.webhooks.register("human:admin", {
      url: "https://discord.com/api/webhooks/111222333/discordSecretABC",
      channel: "discord",
      filter_mode: "blocking_human",
      secret: discordPubKeyHex,
    });

    // Use public-read mode to prove reply endpoint works WITHOUT Bearer token via cryptographic signature!
    const app = createApp({ desk, authMode: "public-read", publicRateLimit: 0, uiDir: false });
    const nowSec = Math.floor(Date.parse(clock.now()) / 1000);

    // 1. Unsigned / invalid / tampered / replay / unknown webhook -> 401
    for (const reqInit of [
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task_id: "tasks/t-1", reply: "hi" }),
      },
      {
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
          [WEBHOOK_SIGNATURE_HEADER]: "sha256=deadbeef",
        },
        body: JSON.stringify({ task_id: "tasks/t-1", reply: "hi" }),
      },
      {
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec - 301),
          [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(
            loredeskSecret,
            nowSec - 301,
            JSON.stringify({ task_id: "tasks/t-1", reply: "hi" }),
          ),
        },
        body: JSON.stringify({ task_id: "tasks/t-1", reply: "hi" }),
      },
    ]) {
      const res = await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
        method: "POST",
        ...reqInit,
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    const unknownRes = await app.request("/api/v1/webhooks/wh_missing/reply", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(loredeskSecret, nowSec, "{}"),
      },
      body: "{}",
    });
    expect(unknownRes.status).toBe(401);

    // 2. Oversized body (> 64 KiB) -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = "x".repeat(65 * 1024);
    const hugeRes = await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(loredeskSecret, nowSec, hugeBody),
      },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);

    // 3. Loredesk HMAC reply: comment + done unblocks parent and delivers task.unblocked to waiting agent inbox!
    const orientBefore = await desk.inbox.orient("agent:worker");
    const parent1 = await desk.tasks.taskCreate("agent:worker", {
      title: "Build report",
      body: "Waiting for human answer.",
      assignee: "agent:worker",
    });
    await desk.tasks.taskClaim("agent:worker", { id: parent1.id });
    const ask1 = await desk.tasks.taskCreate("agent:worker", {
      title: "Which region?",
      body: "EU or US?",
      assignee: "human:admin",
      blocks: parent1.id,
    });

    // Comment action
    const commentBody = JSON.stringify({
      task_id: ask1.id,
      reply: "Checking with finance first",
      action: "comment",
    });
    const commentRes = await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(loredeskSecret, nowSec, commentBody),
      },
      body: commentBody,
    });
    expect(commentRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await commentRes.json())).toEqual({
      ok: true,
      task_id: ask1.id,
      state: "open",
      actor: "human:admin",
    });

    // ACL enforcement on reply: restricted read-only human -> 403, hidden human -> 404, agent actor -> 403, unknown human -> 403
    for (const [actorId, expectedStatus] of [
      ["human:readonly", 403],
      ["human:hidden", 404],
      ["agent:worker", 403],
      ["human:ghost", 403],
    ] as const) {
      const aclBody = JSON.stringify({ task_id: ask1.id, reply: "Denied", actor: actorId });
      const aclRes = await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
          [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(loredeskSecret, nowSec, aclBody),
        },
        body: aclBody,
      });
      expect(aclRes.status, `actor ${actorId}`).toBe(expectedStatus);
    }

    // Done action -> claims open task, marks done, unblocks parent, agent inbox receives task.unblocked!
    const doneBody = JSON.stringify({ task_id: ask1.id, reply: "Use EU region." });
    const doneRes = await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(loredeskSecret, nowSec, doneBody),
      },
      body: doneBody,
    });
    expect(doneRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await doneRes.json())).toEqual({
      ok: true,
      task_id: ask1.id,
      state: "done",
      actor: "human:admin",
      unblocked_parent: parent1.id,
    });
    const workerInbox = await desk.inbox.inbox("agent:worker", {
      since: orientBefore.inbox_cursor,
    });
    expect(
      workerInbox.events.some((ev) => ev.kind === "task.unblocked" && ev.concept_id === parent1.id),
    ).toBe(true);

    // 4. Slack v0= form-urlencoded slash command reply + JSON reply
    const parent2 = await desk.tasks.taskCreate("agent:worker", {
      title: "Send invoice",
      body: "Blocked on PO.",
      assignee: "agent:worker",
    });
    await desk.tasks.taskClaim("agent:worker", { id: parent2.id });
    const ask2 = await desk.tasks.taskCreate("agent:worker", {
      title: "Provide PO number",
      body: "Need PO #.",
      assignee: "human:admin",
      blocks: parent2.id,
    });
    const slackFormBody = new URLSearchParams({
      command: "/loredesk",
      text: `${ask2.id} PO-2026-9988 approved`,
    }).toString();
    const slackFormRes = await app.request(`/api/v1/webhooks/${whSlack.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        [SLACK_TIMESTAMP_HEADER]: String(nowSec),
        [SLACK_SIGNATURE_HEADER]: signSlackWebhookPayload(slackSecret, nowSec, slackFormBody),
      },
      body: slackFormBody,
    });
    expect(slackFormRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await slackFormRes.json())).toEqual({
      ok: true,
      task_id: ask2.id,
      state: "done",
      actor: "human:admin",
      unblocked_parent: parent2.id,
    });

    // 5. Discord Ed25519 PING ({ type: 1 }) & signed task reply
    const signDiscord = (body: string) =>
      cryptoSign(null, Buffer.from(`${String(nowSec)}${body}`, "utf8"), privateKey).toString("hex");

    const pingBody = JSON.stringify({ type: 1 });
    const pingRes = await app.request(`/api/v1/webhooks/${whDiscord.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [DISCORD_TIMESTAMP_HEADER]: String(nowSec),
        [DISCORD_SIGNATURE_HEADER]: signDiscord(pingBody),
      },
      body: pingBody,
    });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ type: 1 });

    const parent3 = await desk.tasks.taskCreate("agent:worker", {
      title: "Publish post",
      body: "Blocked on copy review.",
      assignee: "agent:worker",
    });
    await desk.tasks.taskClaim("agent:worker", { id: parent3.id });
    const ask3 = await desk.tasks.taskCreate("agent:worker", {
      title: "Approve copy?",
      body: "Draft ready.",
      assignee: "human:admin",
      blocks: parent3.id,
    });
    const discordReplyBody = JSON.stringify({ task_id: ask3.id, reply: "Looks great, ship it!" });
    const discordReplyRes = await app.request(`/api/v1/webhooks/${whDiscord.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [DISCORD_TIMESTAMP_HEADER]: String(nowSec),
        [DISCORD_SIGNATURE_HEADER]: signDiscord(discordReplyBody),
      },
      body: discordReplyBody,
    });
    expect(discordReplyRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await discordReplyRes.json())).toEqual({
      ok: true,
      task_id: ask3.id,
      state: "done",
      actor: "human:admin",
      unblocked_parent: parent3.id,
    });

    // 6. Disabled webhook -> 403 FORBIDDEN even with valid signature
    await storage.run("UPDATE webhooks SET disabled = 1 WHERE id = ?", [whGeneric.id]);
    const disabledBody = JSON.stringify({ task_id: ask1.id, reply: "Too late" });
    const disabledRes = await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(loredeskSecret, nowSec, disabledBody),
      },
      body: disabledBody,
    });
    expect(disabledRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await disabledRes.json()).error.code).toBe("FORBIDDEN");
  });

  it("rejects cross-channel cryptographic signature algorithm confusion on POST /api/v1/webhooks/:id/reply", async () => {
    const clock = createFakeClock("2026-12-18T13:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: CHANNEL_LOOKUP },
    });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:admin", { withToken: true });
    await desk.actors.addActor("agent:worker", { withToken: true });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const discordPubKeyHex = spkiDer.subarray(spkiDer.length - 32).toString("hex");

    const slackSecret = "slack_reply_signing_secret_02";
    const genericSecret = "whsec_generic_reply_secret_03";

    const whDiscord = await desk.webhooks.register("human:admin", {
      url: "https://discord.com/api/webhooks/111222333/discordSecretABC",
      channel: "discord",
      filter_mode: "blocking_human",
      secret: discordPubKeyHex,
    });
    const whSlack = await desk.webhooks.register("human:admin", {
      url: "https://hooks.slack.com/services/T1/B2/secretTokenABC",
      channel: "slack",
      filter_mode: "blocking_human",
      secret: slackSecret,
    });
    const whSlackWithPubKeySecret = await desk.webhooks.register("human:admin", {
      url: "https://hooks.slack.com/services/T1/B2/secretTokenDEF",
      channel: "slack",
      filter_mode: "blocking_human",
      secret: discordPubKeyHex,
    });
    const whGeneric = await desk.webhooks.register("human:admin", {
      url: "https://hooks.example.com/generic",
      channel: "generic",
      secret: genericSecret,
    });
    const whGenericWithPubKeySecret = await desk.webhooks.register("human:admin", {
      url: "https://hooks.example.com/generic-ed",
      channel: "generic",
      secret: discordPubKeyHex,
    });

    const app = createApp({ desk, authMode: "public-read", publicRateLimit: 0, uiDir: false });
    const nowSec = Math.floor(Date.parse(clock.now()) / 1000);
    const signDiscord = (body: string) =>
      cryptoSign(null, Buffer.from(`${String(nowSec)}${body}`, "utf8"), privateKey).toString("hex");

    const parent = await desk.tasks.taskCreate("agent:worker", {
      title: "Ship release",
      body: "Blocked on security sign-off.",
      assignee: "agent:worker",
    });
    await desk.tasks.taskClaim("agent:worker", { id: parent.id });
    const openTask = await desk.tasks.taskCreate("agent:worker", {
      title: "Approve deployment?",
      body: "Please review and approve.",
      assignee: "human:admin",
      blocks: parent.id,
    });

    const replyBody = JSON.stringify({ task_id: openTask.id, reply: "Forged approval" });

    const assertRejectedAndTaskUntouched = async (
      webhookId: string,
      headers: Record<string, string>,
      label: string,
    ) => {
      const res = await app.request(`/api/v1/webhooks/${webhookId}/reply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        body: replyBody,
      });
      expect(res.status, label).toBe(401);
      expect(res.headers.get("cache-control"), label).toBe("no-store");
      const err = ErrorEnvelopeSchema.parse(await res.json());
      expect(err.error.code, label).toBe("UNAUTHORIZED");
      expect(err.error.message, label).toBe("Invalid webhook signature");

      const readRes = await desk.changes.read({ ids: [openTask.id] });
      expect(readRes.concepts[0]?.task?.state, `${label} task state`).toBe("open");
    };

    // 1. Discord webhook + valid HMAC-SHA256 signed with the public key hex via X-Loredesk-Signature -> 401
    await assertRejectedAndTaskUntouched(
      whDiscord.id,
      {
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(discordPubKeyHex, nowSec, replyBody),
      },
      "discord + X-Loredesk-Signature",
    );

    // 2. Discord webhook + valid Slack v0= HMAC signed with the public key hex via X-Slack-Signature -> 401
    await assertRejectedAndTaskUntouched(
      whDiscord.id,
      {
        [SLACK_TIMESTAMP_HEADER]: String(nowSec),
        [SLACK_SIGNATURE_HEADER]: signSlackWebhookPayload(discordPubKeyHex, nowSec, replyBody),
      },
      "discord + X-Slack-Signature",
    );

    // 3. Slack webhook + valid X-Loredesk-Signature (signed with its secret) -> 401
    await assertRejectedAndTaskUntouched(
      whSlack.id,
      {
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(slackSecret, nowSec, replyBody),
      },
      "slack + X-Loredesk-Signature",
    );

    // 4. Slack webhook + X-Signature-Ed25519 headers (both mismatched and matching pubkey secret) -> 401
    await assertRejectedAndTaskUntouched(
      whSlack.id,
      {
        [DISCORD_TIMESTAMP_HEADER]: String(nowSec),
        [DISCORD_SIGNATURE_HEADER]: signDiscord(replyBody),
      },
      "slack + X-Signature-Ed25519",
    );
    await assertRejectedAndTaskUntouched(
      whSlackWithPubKeySecret.id,
      {
        [DISCORD_TIMESTAMP_HEADER]: String(nowSec),
        [DISCORD_SIGNATURE_HEADER]: signDiscord(replyBody),
      },
      "slack (pubkey secret) + valid X-Signature-Ed25519",
    );

    // 5. Generic webhook + valid X-Slack-Signature (signed with its secret) -> 401
    await assertRejectedAndTaskUntouched(
      whGeneric.id,
      {
        [SLACK_TIMESTAMP_HEADER]: String(nowSec),
        [SLACK_SIGNATURE_HEADER]: signSlackWebhookPayload(genericSecret, nowSec, replyBody),
      },
      "generic + X-Slack-Signature",
    );

    // 6. Generic webhook + X-Signature-Ed25519 headers (both mismatched and matching pubkey secret) -> 401
    await assertRejectedAndTaskUntouched(
      whGeneric.id,
      {
        [DISCORD_TIMESTAMP_HEADER]: String(nowSec),
        [DISCORD_SIGNATURE_HEADER]: signDiscord(replyBody),
      },
      "generic + X-Signature-Ed25519",
    );
    await assertRejectedAndTaskUntouched(
      whGenericWithPubKeySecret.id,
      {
        [DISCORD_TIMESTAMP_HEADER]: String(nowSec),
        [DISCORD_SIGNATURE_HEADER]: signDiscord(replyBody),
      },
      "generic (pubkey secret) + valid X-Signature-Ed25519",
    );
  });

  it("enforces unrestricted human admin ACL on all webhook management routes and validates OpenAPI 3.1 contract + env bootstrap", async () => {
    const clock = createFakeClock("2026-12-18T14:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: CHANNEL_LOOKUP },
    });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    const restricted = await desk.actors.addActor("human:restricted", { withToken: true });
    const agent = await desk.actors.addActor("agent:bot", { withToken: true });
    await desk.acl.set("human:restricted", "finance/", "read");

    const wh = await desk.webhooks.register("human:admin", {
      url: "https://hooks.example.com/ops",
    });

    const app = createApp({ desk, authMode: "token", uiDir: false });

    const mgmtRequests: [string, string, unknown?][] = [
      ["POST", "/api/v1/webhooks", { url: "https://hooks.example.com/new" }],
      ["GET", "/api/v1/webhooks"],
      ["PATCH", `/api/v1/webhooks/${wh.id}`, { enabled: true }],
      ["DELETE", `/api/v1/webhooks/${wh.id}`],
      ["GET", `/api/v1/webhooks/${wh.id}/deliveries`],
      ["POST", `/api/v1/webhooks/${wh.id}/test`, {}],
    ];

    for (const [label, tok] of [
      ["agent", agent.token as string],
      ["restricted human", restricted.token as string],
    ] as const) {
      for (const [method, path, body] of mgmtRequests) {
        const headers: Record<string, string> = { Authorization: `Bearer ${tok}` };
        const init: RequestInit = { method, headers };
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        const res = await app.request(path, init);
        expect(res.status, `${label} ${method} ${path}`).toBe(403);
        expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("FORBIDDEN");
      }
    }

    // Idempotent env bootstrap (Slack, Discord, generic) with LOREDESK_NOTIFY_SECRET
    const envVars = {
      LOREDESK_NOTIFY_SLACK_URL: "https://hooks.slack.com/services/T9/B8/secretEnvSlack999",
      LOREDESK_NOTIFY_DISCORD_URL: "https://discord.com/api/webhooks/555666/secretEnvDiscord999",
      LOREDESK_NOTIFY_WEBHOOK_URL: "https://hooks.example.com/notify-env",
      LOREDESK_NOTIFY_SECRET: "shared_env_notify_secret_1234",
    };
    const firstBoot = await bootstrapNotifyWebhooksFromEnv(desk, "human:admin", envVars);
    expect(firstBoot).toBe(3);
    const secondBoot = await bootstrapNotifyWebhooksFromEnv(desk, "human:admin", envVars);
    expect(secondBoot).toBe(0);

    const allListed = await desk.webhooks.list("human:admin");
    expect(allListed.some((w) => w.channel === "slack" && w.filter_mode === "blocking_human")).toBe(
      true,
    );
    expect(
      allListed.some((w) => w.channel === "discord" && w.filter_mode === "blocking_human"),
    ).toBe(true);

    // OpenAPI 3.1 contract check
    const spec = generateOpenApiSpec();
    expect(spec.paths["/api/v1/webhooks/{id}/deliveries"]).toBeDefined();
    expect(spec.paths["/api/v1/webhooks/{id}/test"]).toBeDefined();
    expect(spec.paths["/api/v1/webhooks/{id}/reply"]).toBeDefined();
    expect(spec.components.schemas.WebhookChannel).toBeDefined();
    expect(spec.components.schemas.WebhookFilterMode).toBeDefined();
    expect(spec.components.schemas.WebhookDelivery).toBeDefined();
    expect(spec.components.schemas.WebhookDeliveryListOutput).toBeDefined();
    expect(spec.components.schemas.WebhookTestOutput).toBeDefined();
    expect(spec.components.schemas.WebhookReplyInput).toBeDefined();
    expect(spec.components.schemas.WebhookReplyOutput).toBeDefined();
    expect(admin.token).toBeTruthy();
  });

  it("delivers Telegram, ntfy, and Email notifications and supports reply-to-answer with correlation, auth isolation, and dedup", async () => {
    const clock = createFakeClock("2026-12-20T15:00:00.000Z");
    const nowSec = Math.floor(Date.parse(clock.now()) / 1000);
    const notifLookup: WebhookDnsLookup = async (hostname) => {
      if (
        hostname === "api.telegram.org" ||
        hostname === "ntfy.sh" ||
        hostname === "smtp.example.com" ||
        hostname === "hooks.slack.com" ||
        hostname === "discord.com" ||
        hostname === "hooks.example.com"
      ) {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      return PUBLIC_LOOKUP(hostname);
    };

    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: notifLookup },
    });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    await desk.actors.addActor("agent:builder", { withToken: true });

    const httpCalls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const smtpCalls: SmtpEmailRequest[] = [];

    const mockHttpTransport: WebhookTransport = async (req) => {
      httpCalls.push({ url: req.url.href, headers: { ...req.headers }, body: req.body });
      if (req.url.hostname === "api.telegram.org") {
        return {
          status: 200,
          body: JSON.stringify({ ok: true, result: { message_id: 9001 } }),
        };
      }
      if (req.url.hostname === "ntfy.sh") {
        return {
          status: 200,
          body: JSON.stringify({ id: "ntfyMsg777", topic: "loredesk-ops" }),
        };
      }
      return { status: 200, body: JSON.stringify({ ok: true }) };
    };

    const mockSmtpTransport: SmtpTransport = async (req) => {
      smtpCalls.push(req);
      return { status: 250, messageId: req.messageId };
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      lookup: notifLookup,
      transport: mockHttpTransport,
      smtpTransport: mockSmtpTransport,
    });

    const app = createApp({
      desk,
      authMode: "token",
      uiDir: false,
      webhookTestSender: (target) => dispatcher.sendTest(target),
    });

    const authHeaders = {
      Authorization: `Bearer ${admin.token}`,
      "Content-Type": "application/json",
    };

    // 1. Register Telegram, ntfy, and Email webhooks via REST
    const tgRegRes = await app.request("/api/v1/webhooks", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://api.telegram.org/bot123456:TG_SECRET_TOKEN/sendMessage?chat_id=-100999&message_thread_id=12",
        channel: "telegram",
        filter_mode: "blocking_human",
        secret: "tg_reply_secret_token_12345",
      }),
    });
    expect(tgRegRes.status).toBe(201);
    const whTg = WebhookCreateOutputSchema.parse(await tgRegRes.json());
    expect(whTg.url).toBe("https://api.telegram.org/bot<redacted>/sendMessage");

    const ntfyRegRes = await app.request("/api/v1/webhooks", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://:tk_ntfySecretToken@ntfy.sh/loredesk-ops",
        channel: "ntfy",
        filter_mode: "blocking_human",
        secret: "ntfy_reply_secret_123456",
      }),
    });
    expect(ntfyRegRes.status).toBe(201);
    const whNtfy = WebhookCreateOutputSchema.parse(await ntfyRegRes.json());
    expect(whNtfy.url).toBe("https://ntfy.sh/loredesk-ops");

    const emailRegRes = await app.request("/api/v1/webhooks", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "smtps://mailer:smtpPass123@smtp.example.com:465?from=bot@example.com&to=admin@example.com&reply_to=reply%2B%7Btask_id%7D@inbound.example.com",
        channel: "email",
        filter_mode: "blocking_human",
        secret: "email_reply_secret_123456",
      }),
    });
    expect(emailRegRes.status).toBe(201);
    const whEmail = WebhookCreateOutputSchema.parse(await emailRegRes.json());
    expect(whEmail.url).toBe("smtps://smtp.example.com:465");

    // GET /api/v1/webhooks never exposes secrets, bot tokens, ntfy tokens, or SMTP passwords
    const listRes = await app.request("/api/v1/webhooks", {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    const listText = await listRes.text();
    expect(listText).not.toContain("TG_SECRET_TOKEN");
    expect(listText).not.toContain("tk_ntfySecretToken");
    expect(listText).not.toContain("smtpPass123");
    expect(listText).not.toContain("tg_reply_secret_token_12345");
    expect(WebhookListOutputSchema.parse(JSON.parse(listText)).webhooks).toHaveLength(3);

    // POST /api/v1/webhooks/:id/test succeeds for all 3 new channels
    for (const wh of [whTg, whNtfy, whEmail]) {
      const testRes = await app.request(`/api/v1/webhooks/${wh.id}/test`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(testRes.status).toBe(200);
      expect(WebhookTestOutputSchema.parse(await testRes.json()).ok).toBe(true);
    }
    httpCalls.length = 0;
    smtpCalls.length = 0;

    // 2. Create blocking human task -> dispatcher delivers to Telegram, ntfy, and Email and stores reply links
    const parentTask = await desk.tasks.taskCreate("agent:builder", {
      title: "Launch v2",
      body: "Parent task",
      assignee: "agent:builder",
    });
    await desk.tasks.taskClaim("agent:builder", { id: parentTask.id });

    const tgTask = await desk.tasks.taskCreate("agent:builder", {
      title: "Approve Telegram deploy?",
      body: "Please confirm.",
      assignee: "human:admin",
      blocks: parentTask.id,
    });

    const tick = await dispatcher.tick();
    expect(tick.delivered).toBe(3);

    // Verify Telegram delivery
    const tgReq = httpCalls.find((c) => c.url.includes("api.telegram.org"));
    expect(tgReq?.url).toBe("https://api.telegram.org/bot123456:TG_SECRET_TOKEN/sendMessage");
    const tgBody = JSON.parse(tgReq?.body ?? "{}") as Record<string, unknown>;
    expect(tgBody.chat_id).toBe("-100999");
    expect(tgBody.message_thread_id).toBe(12);
    expect(tgBody.parse_mode).toBe("HTML");
    expect(String(tgBody.text)).toContain(tgTask.id);
    expect(await desk.webhooks.lookupReplyLink(whTg.id, "9001")).toBe(tgTask.id);

    // Verify ntfy delivery
    const ntfyReq = httpCalls.find((c) => c.url.includes("ntfy.sh"));
    expect(ntfyReq?.url).toBe("https://ntfy.sh/loredesk-ops");
    expect(ntfyReq?.headers.Authorization).toBe("Bearer tk_ntfySecretToken");
    expect(ntfyReq?.headers.Priority).toBe("high");
    expect(ntfyReq?.headers["X-Loredesk-Task-Id"]).toBe(tgTask.id);
    expect(await desk.webhooks.lookupReplyLink(whNtfy.id, "ntfyMsg777")).toBe(tgTask.id);

    // Verify Email delivery
    expect(smtpCalls).toHaveLength(1);
    const sentMail = smtpCalls[0];
    expect(sentMail?.from).toBe("bot@example.com");
    expect(sentMail?.to).toEqual(["admin@example.com"]);
    expect(sentMail?.replyTo).toBe(
      `reply+${tgTask.id.replace(/^tasks\//, "")}@inbound.example.com`,
    );
    expect(sentMail?.subject).toContain(tgTask.id);
    const outboundMessageId = sentMail?.messageId ?? "";
    expect(await desk.webhooks.lookupReplyLink(whEmail.id, outboundMessageId)).toBe(tgTask.id);

    // 3. Telegram inbound reply: wrong chat_id rejected 403
    const wrongChatRes = await app.request(`/api/v1/webhooks/${whTg.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [TELEGRAM_SECRET_TOKEN_HEADER]: whTg.secret,
      },
      body: JSON.stringify({
        update_id: 500,
        message: {
          message_id: 9002,
          chat: { id: -999999 },
          text: "Hijack attempt",
          reply_to_message: { message_id: 9001 },
        },
      }),
    });
    expect(wrongChatRes.status).toBe(403);

    // Telegram inbound reply: valid reply_to_message correlation via webhook_reply_links
    const tgReplyPayload = JSON.stringify({
      update_id: 501,
      message: {
        message_id: 9003,
        chat: { id: -100999 },
        text: "Approved from Telegram!",
        reply_to_message: { message_id: 9001 },
      },
    });
    const tgReplyRes = await app.request(`/api/v1/webhooks/${whTg.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [TELEGRAM_SECRET_TOKEN_HEADER]: whTg.secret,
      },
      body: tgReplyPayload,
    });
    expect(tgReplyRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await tgReplyRes.json())).toMatchObject({
      ok: true,
      task_id: tgTask.id,
      state: "done",
      actor: "human:admin",
      unblocked_parent: parentTask.id,
    });

    // Duplicate Telegram update_id returns 200 deduplicated: true without re-mutating
    const tgDupRes = await app.request(`/api/v1/webhooks/${whTg.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [TELEGRAM_SECRET_TOKEN_HEADER]: whTg.secret,
      },
      body: tgReplyPayload,
    });
    expect(tgDupRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await tgDupRes.json())).toEqual({
      ok: true,
      task_id: tgTask.id,
      state: "done",
      actor: "human:admin",
      deduplicated: true,
    });

    // 4. ntfy inbound replies: Bearer auth (native JSON + dedup) and HMAC auth (text/plain)
    const ntfyTask1 = await desk.tasks.taskCreate("agent:builder", {
      title: "ntfy task 1",
      body: "Answer via ntfy JSON",
      assignee: "human:admin",
    });
    const ntfyJsonPayload = JSON.stringify({
      id: "ntfy_in_1",
      title: `Re: ${ntfyTask1.id}`,
      message: "Confirmed via ntfy Bearer!",
    });
    const ntfyJsonRes = await app.request(`/api/v1/webhooks/${whNtfy.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${whNtfy.secret}`,
      },
      body: ntfyJsonPayload,
    });
    expect(ntfyJsonRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await ntfyJsonRes.json())).toMatchObject({
      ok: true,
      task_id: ntfyTask1.id,
      state: "done",
    });

    // Duplicate ntfy message id is deduplicated
    const ntfyDupRes = await app.request(`/api/v1/webhooks/${whNtfy.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${whNtfy.secret}`,
      },
      body: ntfyJsonPayload,
    });
    expect(ntfyDupRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await ntfyDupRes.json()).deduplicated).toBe(true);

    // ntfy text/plain with HMAC auth and leading task id
    const ntfyTask2 = await desk.tasks.taskCreate("agent:builder", {
      title: "ntfy task 2",
      body: "Answer via ntfy text/plain",
      assignee: "human:admin",
    });
    const ntfyPlainBody = `${ntfyTask2.id} Shipped via plain text!`;
    const ntfyPlainRes = await app.request(`/api/v1/webhooks/${whNtfy.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(whNtfy.secret, nowSec, ntfyPlainBody),
      },
      body: ntfyPlainBody,
    });
    expect(ntfyPlainRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await ntfyPlainRes.json())).toMatchObject({
      ok: true,
      task_id: ntfyTask2.id,
      state: "done",
    });

    // 5. Email inbound replies: In-Reply-To correlation (JSON) + plus-address raw RFC-5322 + quote stripping + dedup
    const emailTask1 = await desk.tasks.taskCreate("agent:builder", {
      title: "Email task 1",
      body: "Answer via In-Reply-To",
      assignee: "human:admin",
    });
    await desk.webhooks.recordReplyLink(whEmail.id, emailTask1.id, "<loredesk.out1@example.com>");

    const emailJsonBody = JSON.stringify({
      message_id: "<reply-email-1@mail.example.com>",
      in_reply_to: "<loredesk.out1@example.com>",
      text: "Looks great, approved!\n\nOn Dec 20, 2026 Bot <bot@example.com> wrote:\n> Original prompt",
    });
    const emailJsonRes = await app.request(`/api/v1/webhooks/${whEmail.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(whEmail.secret, nowSec, emailJsonBody),
      },
      body: emailJsonBody,
    });
    expect(emailJsonRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await emailJsonRes.json())).toMatchObject({
      ok: true,
      task_id: emailTask1.id,
      state: "done",
    });
    const readEmailTask1 = await desk.changes.read({ ids: [emailTask1.id] });
    expect(readEmailTask1.concepts[0]?.task?.result).toBe("Looks great, approved!");

    // Duplicate email Message-ID is deduplicated
    const emailDupRes = await app.request(`/api/v1/webhooks/${whEmail.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(whEmail.secret, nowSec, emailJsonBody),
      },
      body: emailJsonBody,
    });
    expect(emailDupRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await emailDupRes.json()).deduplicated).toBe(true);

    // Raw RFC-5322 email correlated via +task_id subaddress
    const emailTask2 = await desk.tasks.taskCreate("agent:builder", {
      title: "Email task 2",
      body: "Answer via plus address",
      assignee: "human:admin",
    });
    const rawRfc5322 = [
      "From: Admin <admin@example.com>",
      `To: reply+${emailTask2.id.replace(/^tasks\//, "")}@inbound.example.com`,
      "Subject: Re: Quick question",
      "Message-ID: <reply-raw-2@mail.example.com>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Use PostgreSQL 17.",
      "",
      "-- ",
      "Admin Signature",
    ].join("\r\n");
    const emailRawRes = await app.request(`/api/v1/webhooks/${whEmail.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "message/rfc822",
        [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(whEmail.secret, nowSec, rawRfc5322),
      },
      body: rawRfc5322,
    });
    expect(emailRawRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await emailRawRes.json())).toMatchObject({
      ok: true,
      task_id: emailTask2.id,
      state: "done",
    });
    const readEmailTask2 = await desk.changes.read({ ids: [emailTask2.id] });
    expect(readEmailTask2.concepts[0]?.task?.result).toBe("Use PostgreSQL 17.");

    // 6. Cross-channel signature confusion rejection across all 6 channels
    const whGeneric = await desk.webhooks.register("human:admin", {
      url: "https://hooks.example.com/cross-generic",
      channel: "generic",
      secret: "cross_generic_secret_1234",
    });
    const dummyBody = JSON.stringify({ task_id: tgTask.id, reply: "confused" });

    // Telegram rejects HMAC and Bearer
    expect(
      (
        await app.request(`/api/v1/webhooks/${whTg.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
            [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(whTg.secret, nowSec, dummyBody),
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/v1/webhooks/${whTg.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${whTg.secret}`,
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);

    // ntfy rejects Telegram secret header and Slack HMAC
    expect(
      (
        await app.request(`/api/v1/webhooks/${whNtfy.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TELEGRAM_SECRET_TOKEN_HEADER]: whNtfy.secret,
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/v1/webhooks/${whNtfy.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [SLACK_TIMESTAMP_HEADER]: String(nowSec),
            [SLACK_SIGNATURE_HEADER]: signSlackWebhookPayload(whNtfy.secret, nowSec, dummyBody),
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);

    // Email rejects Bearer and Telegram secret header
    expect(
      (
        await app.request(`/api/v1/webhooks/${whEmail.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${whEmail.secret}`,
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/v1/webhooks/${whEmail.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TELEGRAM_SECRET_TOKEN_HEADER]: whEmail.secret,
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);

    // Generic rejects Telegram secret header and Bearer
    expect(
      (
        await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TELEGRAM_SECRET_TOKEN_HEADER]: whGeneric.secret,
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/v1/webhooks/${whGeneric.id}/reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${whGeneric.secret}`,
          },
          body: dummyBody,
        })
      ).status,
    ).toBe(401);

    // 7. Env bootstrap registers LOREDESK_NOTIFY_TELEGRAM_URL, LOREDESK_NOTIFY_NTFY_URL, LOREDESK_NOTIFY_EMAIL_URL idempotently
    const bootEnv = {
      LOREDESK_NOTIFY_TELEGRAM_URL:
        "https://api.telegram.org/bot555:ENV_TG_SECRET/sendMessage?chat_id=-100555",
      LOREDESK_NOTIFY_NTFY_URL: "https://:tk_envNtfySecret@ntfy.sh/env-topic",
      LOREDESK_NOTIFY_EMAIL_URL:
        "smtps://envuser:envpass@smtp.example.com:465?from=env@example.com&to=you@example.com",
      LOREDESK_NOTIFY_SECRET: "shared_env_all_channels_1234",
    };
    expect(await bootstrapNotifyWebhooksFromEnv(desk, "human:admin", bootEnv)).toBe(3);
    expect(await bootstrapNotifyWebhooksFromEnv(desk, "human:admin", bootEnv)).toBe(0);
  });
});
