import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  openDatabase,
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookCreateOutputSchema,
  WebhookDeleteOutputSchema,
  WebhookDeliveryBodySchema,
  type WebhookDnsLookup,
  WebhookListOutputSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER } from "../actor.js";
import { createApp } from "../app.js";
import { startNodeServer } from "../node-server.js";
import { WebhookDispatcher, type WebhookFetch } from "./index.js";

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
): Promise<{ url: string; close: () => Promise<void> }> {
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
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/hook`,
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

    // 7. DELETE removes webhook; second DELETE returns 404 NOT_FOUND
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

    const deliveryIds = new Set<string>();
    for (const item of received) {
      expect(item.headers.contentType).toBe("application/json");
      const signature = item.headers.signature;
      const delivery = item.headers.delivery;
      expect(signature).toBeDefined();
      expect(delivery).toBeDefined();
      if (signature === undefined || delivery === undefined) {
        throw new Error("Missing webhook headers");
      }
      deliveryIds.add(delivery);

      // Receiver independently recomputes HMAC-SHA256 over exact raw body
      const recomputed = `sha256=${createHmac("sha256", created.secret).update(item.rawBody, "utf8").digest("hex")}`;
      expect(signature).toBe(recomputed);
      expect(verifyWebhookSignature(created.secret, item.rawBody, signature)).toBe(true);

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

  it("enforces strict per-webhook ordering, exponential backoff retries, moving on after max attempts, and auto-disable", async () => {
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
        maxConsecutiveFailures: 2,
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
    const failSeqs = new Set<number>([1]);
    const fakeFetch: WebhookFetch = async (_url, init) => {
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

    // Now fail 2 consecutive deliveries (seq 4 and seq 5) -> webhook auto-disables; seq 6 is never attempted
    for (const n of [4, 5, 6]) {
      await desk.changes.write("human:owner", {
        id: `notes/item-${n}`,
        type: "Note",
        body: `Item ${n}`,
      });
    }
    failSeqs.add(4);
    failSeqs.add(5);
    failSeqs.add(6);

    // Exhaust seq 4 (4 attempts)
    await dispatcher.tick();
    clock.advance(5_000);
    await dispatcher.tick();
    clock.advance(30_000);
    await dispatcher.tick();
    clock.advance(120_000);
    await dispatcher.tick();
    // Note: on the 4th failure of seq 4, dispatcher moves on and makes attempt 1 of seq 5 in the same tick!
    expect((await desk.webhooks.list("human:owner"))[0]?.consecutive_failures).toBe(1);
    expect((await desk.webhooks.list("human:owner"))[0]?.disabled).toBe(false);

    // Exhaust remaining 3 attempts of seq 5 -> reaches maxConsecutiveFailures (2) -> disabled!
    clock.advance(5_000);
    await dispatcher.tick();
    clock.advance(30_000);
    await dispatcher.tick();
    clock.advance(120_000);
    await dispatcher.tick();

    const summary = (await desk.webhooks.list("human:owner"))[0];
    expect(summary).toBeDefined();
    expect(summary?.disabled).toBe(true);
    expect(summary?.consecutive_failures).toBe(2);
    expect(summary?.disabled_at).toBeDefined();
    expect(summary?.disabled_reason).toContain("Disabled after 2 consecutive failed deliveries");

    // Seq 6 was NEVER attempted after auto-disable
    expect(attemptedSeqs).not.toContain(6);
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
});
