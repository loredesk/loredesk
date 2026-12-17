import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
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
  ErrorEnvelopeSchema,
  openDatabase,
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WebhookCreateOutputSchema,
  WebhookDeleteOutputSchema,
  WebhookDeliveryBodySchema,
  type WebhookDnsLookup,
  WebhookListOutputSchema,
  WebhookSummarySchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTOR_HEADER } from "../actor.js";
import { createApp } from "../app.js";
import { startNodeServer } from "../node-server.js";
import {
  createPinnedWebhookLookup,
  createPinnedWebhookTransport,
  WebhookDispatcher,
  type WebhookFetch,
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

    // 4. Invalid URL, SSRF URL, unknown kinds rejected with 400 INVALID_INPUT
    for (const payload of [
      { url: "ftp://hooks.example.com/a" },
      { url: "http://127.0.0.1:8080/hook" },
      { url: "http://169.254.169.254/latest/meta-data/" },
      { url: "https://hooks.example.com/a", kinds: ["unknown.kind"] },
      { url: "https://hooks.example.com/a", kinds: [] },
      { url: "https://hooks.example.com/a", secret: "" },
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

    const fetchedUrls: { url: string; redirect: RequestInit["redirect"] }[] = [];
    const fakeFetch: WebhookFetch = async (url, init) => {
      fetchedUrls.push({ url, redirect: init.redirect });
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:9999/secret" },
      });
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
      fetch: fakeFetch,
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

    // Rebind target must NOT have been fetched at all
    expect(fetchedUrls).toEqual([
      { url: "https://hooks.example.com/redirect", redirect: "manual" },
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
    const fakeFetch: WebhookFetch = async (_url, init) => {
      const headers = init.headers as Record<string, string>;
      const ts = headers[WEBHOOK_TIMESTAMP_HEADER];
      if (ts) observedTimestamps.push(ts);
      const body = JSON.parse(String(init.body)) as { seq: number };
      attemptedSeqs.push(body.seq);
      return new Response(null, { status: failSeqs.has(body.seq) ? 500 : 200 });
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      fetch: fakeFetch,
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
    const fakeFetch: WebhookFetch = async (_url, init) => {
      if (statusToReturn === 200) {
        deliveredBodies.push(JSON.parse(String(init.body)));
      }
      return new Response(null, { status: statusToReturn });
    };

    // Process 1: register webhook, write concept, first attempt fails (503) -> pending retry
    const server1 = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      clock,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { lookup: PUBLIC_LOOKUP, fetch: fakeFetch, enabled: false },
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
      webhooks: { lookup: PUBLIC_LOOKUP, fetch: fakeFetch, enabled: false },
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

    const slowFetch: WebhookFetch = (_url, init) =>
      new Promise<Response>((resolve, reject) => {
        receiverStarted();
        const onAbort = () => reject(new Error("aborted"));
        init.signal?.addEventListener("abort", onAbort, { once: true });
        releaseReceiver = () => {
          init.signal?.removeEventListener("abort", onAbort);
          resolve(new Response("ok", { status: 200 }));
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
        fetch: slowFetch,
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

    const flakyFetch: WebhookFetch = (url, init) => {
      if (url.endsWith("/error")) {
        return Promise.reject(new Error("connect ECONNREFUSED"));
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("AbortError")), {
          once: true,
        });
      });
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      fetch: flakyFetch,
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
      const flakyFetch: WebhookFetch = (_url, init) => {
        if (failureMode === "timeout") {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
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
          fetch: flakyFetch,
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
              secret: "   ",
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

    const fakeFetch: WebhookFetch = async (_url, init) => {
      if (shouldFail) {
        return new Response(null, { status: 500 });
      }
      const rawBody = String(init.body);
      const parsed = WebhookDeliveryBodySchema.parse(JSON.parse(rawBody));
      const headers = init.headers as Record<string, string>;
      deliveredSeqs.push(parsed.seq);
      deliveredSnapshots.push({
        seq: parsed.seq,
        rawBody,
        timestamp: headers[WEBHOOK_TIMESTAMP_HEADER] ?? "",
        signature: headers[WEBHOOK_SIGNATURE_HEADER] ?? "",
        sentAtSeconds: Math.floor(Date.parse(clock.now()) / 1000),
      });
      return new Response("ok", { status: 200 });
    };

    const dispatcher = new WebhookDispatcher({
      webhooks: desk.webhooks,
      clock,
      fetch: fakeFetch,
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
});
