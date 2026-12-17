import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { isLoredeskError } from "../errors.js";
import { loadBundledMigrations, migrate } from "../storage/migrate.js";
import { openDatabase } from "../storage/open.js";
import { openSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import {
  assertSafeWebhookUrl,
  classifyIpAddress,
  DEFAULT_WEBHOOK_MAX_CONSECUTIVE_FAILURES,
  isBlockedWebhookIp,
  signWebhookPayload,
  verifyWebhookSignature,
  type WebhookDnsLookup,
} from "./index.js";

const PUBLIC_LOOKUP: WebhookDnsLookup = async (hostname) => {
  if (hostname === "hooks.example.com" || hostname === "public.example.org") {
    return [{ address: "93.184.216.34", family: 4 }];
  }
  if (hostname === "ipv6.example.org") {
    return [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }];
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return [{ address: "127.0.0.1", family: 4 }];
  }
  throw new Error(`ENOTFOUND ${hostname}`);
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("webhook signing", () => {
  it("computes and verifies anti-replay sha256 HMAC signatures over timestamp.rawBody", () => {
    const secret = "whsec_test_secret_value";
    const timestamp = 1_765_879_200;
    const body = JSON.stringify({ seq: 1, kind: "concept.written", payload: { ok: true } });
    const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;

    const signed = signWebhookPayload(secret, timestamp, body);
    expect(signed).toBe(expected);
    expect(signWebhookPayload(secret, String(timestamp), body)).toBe(expected);

    // Within default 300s window (exact, past boundary, future boundary)
    expect(
      verifyWebhookSignature(secret, String(timestamp), body, signed, { nowSeconds: timestamp }),
    ).toBe(true);
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed, { nowSeconds: timestamp + 300 }),
    ).toBe(true);
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed, { nowSeconds: timestamp - 300 }),
    ).toBe(true);

    // Outside default 300s window (stale and far-future rejected)
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed, { nowSeconds: timestamp + 301 }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed, { nowSeconds: timestamp - 301 }),
    ).toBe(false);

    // Custom tolerance respected
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed, {
        nowSeconds: timestamp + 60,
        toleranceSeconds: 30,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed, {
        nowSeconds: timestamp + 60,
        toleranceSeconds: 60,
      }),
    ).toBe(true);

    // Tampered body, timestamp, secret, or malformed inputs rejected
    expect(
      verifyWebhookSignature(secret, timestamp, `${body} `, signed, { nowSeconds: timestamp }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(secret, timestamp + 1, body, signed, { nowSeconds: timestamp + 1 }),
    ).toBe(false);
    expect(
      verifyWebhookSignature("wrong-secret", timestamp, body, signed, { nowSeconds: timestamp }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(secret, timestamp, body, signed.replace("sha256=", "sha1="), {
        nowSeconds: timestamp,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(secret, timestamp, body, "sha256=deadbeef", { nowSeconds: timestamp }),
    ).toBe(false);
    for (const badTs of ["", "not-a-number", "-10", "123.45", `0${timestamp}`]) {
      expect(verifyWebhookSignature(secret, badTs, body, signed, { nowSeconds: timestamp })).toBe(
        false,
      );
    }
  });
});

describe("webhook SSRF guard", () => {
  it("classifies IPv4 and IPv6 addresses accurately", () => {
    expect(classifyIpAddress("93.184.216.34")).toBe("public");
    expect(classifyIpAddress("1.1.1.1")).toBe("public");
    expect(classifyIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe("public");

    expect(classifyIpAddress("127.0.0.1")).toBe("loopback");
    expect(classifyIpAddress("127.255.255.254")).toBe("loopback");
    expect(classifyIpAddress("::1")).toBe("loopback");
    expect(classifyIpAddress("::ffff:127.0.0.1")).toBe("loopback");

    expect(classifyIpAddress("10.0.0.1")).toBe("private");
    expect(classifyIpAddress("172.16.0.1")).toBe("private");
    expect(classifyIpAddress("172.31.255.254")).toBe("private");
    expect(classifyIpAddress("192.168.1.1")).toBe("private");
    expect(classifyIpAddress("fc00::1")).toBe("private");
    expect(classifyIpAddress("fd12:3456::1")).toBe("private");
    expect(classifyIpAddress("::ffff:10.0.0.1")).toBe("private");
    expect(classifyIpAddress("::ffff:192.168.1.1")).toBe("private");

    expect(classifyIpAddress("100.64.0.1")).toBe("cgnat");
    expect(classifyIpAddress("100.127.255.254")).toBe("cgnat");
    expect(classifyIpAddress("::ffff:100.64.0.1")).toBe("cgnat");

    expect(classifyIpAddress("169.254.169.254")).toBe("link_local");
    expect(classifyIpAddress("169.254.0.1")).toBe("link_local");
    expect(classifyIpAddress("fe80::1")).toBe("link_local");
    expect(classifyIpAddress("fe80::1%eth0")).toBe("link_local");
    expect(classifyIpAddress("::ffff:169.254.169.254")).toBe("link_local");

    expect(classifyIpAddress("0.0.0.0")).toBe("unspecified");
    expect(classifyIpAddress("0.1.2.3")).toBe("unspecified");
    expect(classifyIpAddress("::")).toBe("unspecified");
    expect(classifyIpAddress("::ffff:0.0.0.0")).toBe("unspecified");

    expect(classifyIpAddress("224.0.0.1")).toBe("multicast");
    expect(classifyIpAddress("ff02::1")).toBe("multicast");
    expect(classifyIpAddress("240.0.0.1")).toBe("reserved");
    expect(classifyIpAddress("255.255.255.255")).toBe("reserved");
  });

  it("rejects non-http(s) protocols, credentials, localhost, and blocked literal IPs by default", async () => {
    const blockedUrls = [
      "ftp://hooks.example.com/events",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "gopher://hooks.example.com/1",
      "not-a-url",
      "https://hooks.example.com/with space",
      "https://user:pass@hooks.example.com/hook",
      "https://user@hooks.example.com/hook",
      "https://@hooks.example.com/hook",
      "http://localhost/hook",
      "http://LOCALHOST:8080/hook",
      "http://localhost./hook",
      "http://api.localhost/hook",
      "http://127.0.0.1/hook",
      "http://127.0.0.2:4000/hook",
      "http://127.1/hook",
      "http://2130706433/hook",
      "http://0x7f000001/hook",
      "http://10.0.0.1/hook",
      "http://172.16.0.1/hook",
      "http://172.31.255.1/hook",
      "http://192.168.1.10/hook",
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0/hook",
      "http://100.64.0.1/hook",
      "http://224.0.0.1/hook",
      "http://240.0.0.1/hook",
      "http://255.255.255.255/hook",
      "http://[::1]:8080/hook",
      "http://[::]/hook",
      "http://[fc00::1]/hook",
      "http://[fd00::1]/hook",
      "http://[fe80::1]/hook",
      "http://[ff02::1]/hook",
      "http://[::ffff:127.0.0.1]/hook",
      "http://[::ffff:10.0.0.1]/hook",
      "http://[::ffff:169.254.169.254]/hook",
      "http://[::ffff:192.168.0.1]/hook",
      "http://[64:ff9b::169.254.169.254]/hook",
    ];

    for (const url of blockedUrls) {
      await expect(
        assertSafeWebhookUrl(url, { lookup: PUBLIC_LOOKUP }),
        `Expected SSRF rejection for ${url}`,
      ).rejects.toThrow();
    }
  });

  it("rejects DNS hostnames resolving to any private, loopback, link-local, or empty address", async () => {
    const cases: { name: string; lookup: WebhookDnsLookup }[] = [
      {
        name: "resolves to loopback",
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      },
      {
        name: "resolves to RFC1918 private",
        lookup: async () => [{ address: "10.1.2.3", family: 4 }],
      },
      {
        name: "resolves to cloud metadata",
        lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      },
      {
        name: "resolves to IPv6 ULA",
        lookup: async () => [{ address: "fd00::1234", family: 6 }],
      },
      {
        name: "resolves to mixed public + private",
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "192.168.1.5", family: 4 },
        ],
      },
      {
        name: "resolves to empty",
        lookup: async () => [],
      },
      {
        name: "DNS lookup throws",
        lookup: async () => {
          throw new Error("EAI_AGAIN");
        },
      },
    ];

    for (const tc of cases) {
      await expect(
        assertSafeWebhookUrl("https://evil.example.com/hook", { lookup: tc.lookup }),
        tc.name,
      ).rejects.toThrow();
    }
  });

  it("allows public URLs and permits loopback/private only with allowPrivate opt-in", async () => {
    const okPublic = await assertSafeWebhookUrl("https://hooks.example.com/events", {
      lookup: PUBLIC_LOOKUP,
    });
    expect(okPublic.url.href).toBe("https://hooks.example.com/events");

    const okIpv6 = await assertSafeWebhookUrl("https://ipv6.example.org/events", {
      lookup: PUBLIC_LOOKUP,
    });
    expect(okIpv6.addresses[0]?.address).toBe("2606:2800:220:1:248:1893:25c8:1946");

    // Loopback & private permitted only when allowPrivate is true
    for (const url of [
      "http://127.0.0.1:8080/hook",
      "http://[::1]:8080/hook",
      "http://localhost:8080/hook",
      "http://10.0.0.5/hook",
      "http://192.168.1.10/hook",
      "http://[fd00::1]/hook",
    ]) {
      await expect(
        assertSafeWebhookUrl(url, { allowPrivate: true, lookup: PUBLIC_LOOKUP }),
      ).resolves.toBeDefined();
    }

    // Link-local/metadata, unspecified, multicast, and credentials remain blocked even with allowPrivate
    expect(isBlockedWebhookIp("169.254.169.254", true)).toBe(true);
    expect(isBlockedWebhookIp("fe80::1", true)).toBe(true);
    expect(isBlockedWebhookIp("0.0.0.0", true)).toBe(true);
    expect(isBlockedWebhookIp("::", true)).toBe(true);
    expect(isBlockedWebhookIp("224.0.0.1", true)).toBe(true);
    await expect(
      assertSafeWebhookUrl("http://169.254.169.254/latest/meta-data/", {
        allowPrivate: true,
        lookup: PUBLIC_LOOKUP,
      }),
    ).rejects.toThrow();
    await expect(
      assertSafeWebhookUrl("http://user:pass@127.0.0.1:8080/hook", {
        allowPrivate: true,
        lookup: PUBLIC_LOOKUP,
      }),
    ).rejects.toThrow();
  });
});

describe("WebhookService core behavior & migration 014", () => {
  it("014_webhooks migrates cleanly on an existing pre-014 database", async () => {
    const s: Storage = openSqliteStorage();
    cleanups.push(() => s.close());
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const all = await loadBundledMigrations();

    const pre014 = all.filter((m) => m.id < "014");
    expect(pre014.length).toBeGreaterThan(0);
    await migrate(s, pre014, clock.now);

    // Seed an actor and an event on the pre-014 DB
    await s.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "human:patryk",
      "human",
      "patryk",
      clock.now(),
    ]);
    await s.run(
      "INSERT INTO events (at, actor, kind, concept_id, payload) VALUES (?, ?, ?, ?, ?)",
      [clock.now(), "human:patryk", "concept.written", "company/pricing", "{}"],
    );

    const upTo014 = all.filter((m) => m.id < "015");
    const applied = await migrate(s, upTo014, clock.now);
    expect(applied).toEqual(["014_webhooks"]);
    expect(await migrate(s, upTo014, clock.now)).toEqual([]);

    const tables = (
      await s.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    expect(tables).toContain("webhooks");
    expect(tables).toContain("webhook_deliveries");

    // Registering a webhook on the migrated DB starts cursor at existing MAX(events.seq)
    const desk = createDesk({
      storage: s,
      clock,
      webhooks: { lookup: PUBLIC_LOOKUP },
    });
    const created = await desk.webhooks.register("human:patryk", {
      url: "https://hooks.example.com/events",
    });
    expect(created.id).toMatch(/^wh_[0-9a-f]{24}$/);
    expect(created.secret).toMatch(/^whsec_/);

    // Pre-existing event must NOT be enqueued
    expect(await desk.webhooks.enqueueNewEvents()).toBe(0);
    expect(await desk.webhooks.listDeliveries(created.id)).toEqual([]);
  });

  it("enforces human-only access, returns secret once, validates kinds, and prevents double-claiming", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: PUBLIC_LOOKUP },
    });
    cleanups.push(() => desk.close());

    // Agent actors are forbidden from register, list, enable, remove
    for (const op of [
      () => desk.webhooks.register("agent:bot", { url: "https://hooks.example.com/a" }),
      () => desk.webhooks.list("agent:bot"),
      () => desk.webhooks.enable("agent:bot", "wh_missing"),
      () => desk.webhooks.remove("agent:bot", "wh_missing"),
    ]) {
      try {
        await op();
        expect.unreachable("Expected FORBIDDEN");
      } catch (err) {
        expect(isLoredeskError(err)).toBe(true);
        if (isLoredeskError(err)) expect(err.code).toBe("FORBIDDEN");
      }
    }

    // Unknown kind and empty kinds rejected
    await expect(
      desk.webhooks.register("human:owner", {
        url: "https://hooks.example.com/a",
        kinds: ["bogus.event"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      desk.webhooks.register("human:owner", {
        url: "https://hooks.example.com/a",
        kinds: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Registration returns secret once; list never returns it
    const created = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/events",
      kinds: ["concept.written", "concept.written"],
      secret: "super-secret-value-xyz",
    });
    expect(created.kinds).toEqual(["concept.written"]);
    expect(created.secret).toBe("super-secret-value-xyz");

    const listed = await desk.webhooks.list("human:owner");
    expect(listed).toHaveLength(1);
    expect("secret" in (listed[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(JSON.stringify(listed)).not.toContain("super-secret-value-xyz");

    // Write an event and verify atomic claim prevents concurrent double-claim
    await desk.changes.write("human:owner", {
      id: "company/note",
      type: "Note",
      body: "Hello",
    });
    expect(await desk.webhooks.enqueueNewEvents()).toBe(1);

    const [claim1, claim2] = await Promise.all([
      desk.webhooks.claimDueDeliveries(),
      desk.webhooks.claimDueDeliveries(),
    ]);
    expect(claim1.length + claim2.length).toBe(1);

    // Before lease expiry, another claim returns nothing
    clock.advance(30_000);
    expect(await desk.webhooks.claimDueDeliveries()).toEqual([]);

    // Past claim lease expiry (60s), stale 'delivering' row is reclaimed
    clock.advance(35_000);
    const reclaimed = await desk.webhooks.claimDueDeliveries();
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]?.event.kind).toBe("concept.written");

    // Removing deletes webhook and cascades deliveries; second remove returns NOT_FOUND
    expect(await desk.webhooks.remove("human:owner", created.id)).toEqual({
      id: created.id,
      deleted: true,
    });
    expect(await desk.webhooks.listDeliveries(created.id)).toEqual([]);
    await expect(desk.webhooks.remove("human:owner", created.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("redacts webhook signing secrets from stored last_error and disabled_reason", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        maxAttempts: 1,
        maxConsecutiveFailures: 1,
      },
    });
    cleanups.push(() => desk.close());

    const secret = "whsec_core_secret_must_never_leak_abc123";
    const created = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/events",
      secret,
    });

    await desk.changes.write("human:owner", {
      id: "company/redact-test",
      type: "Note",
      body: "Trigger failure",
    });
    expect(await desk.webhooks.enqueueNewEvents()).toBe(1);
    const claimed = await desk.webhooks.claimDueDeliveries();
    expect(claimed).toHaveLength(1);
    const first = claimed[0];
    if (!first) throw new Error("Expected claimed delivery");

    const outcome = await desk.webhooks.recordDeliveryFailure(
      first.deliveryId,
      first.webhookId,
      `Upstream failed echoing secret ${secret} in diagnostics`,
    );
    expect(outcome.webhookDisabled).toBe(true);

    const listed = await desk.webhooks.list("human:owner");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.last_error).toContain("[REDACTED]");
    expect(listed[0]?.disabled_reason).toContain("[REDACTED]");
    expect(JSON.stringify(listed)).not.toContain(secret);

    const deliveries = await desk.webhooks.listDeliveries(created.id);
    expect(deliveries[0]?.last_error).toContain("[REDACTED]");
    expect(JSON.stringify(deliveries)).not.toContain(secret);
  });

  it("auto-disables after default 3 consecutive exhausted deliveries and resumes all undelivered events on enable()", async () => {
    expect(DEFAULT_WEBHOOK_MAX_CONSECUTIVE_FAILURES).toBe(3);

    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: {
        lookup: PUBLIC_LOOKUP,
        maxAttempts: 1,
      },
    });
    cleanups.push(() => desk.close());

    // Pre-existing task so we can emit a pure `task.commented` (non-matching) event later
    const existingTask = await desk.tasks.taskCreate("human:owner", {
      title: "Pre-existing task",
      body: "Used for non-matching comment event",
    });

    const created = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/events",
      kinds: ["concept.written"],
    });

    // Write 4 matching events: 1-3 exhaust and disable; 4 remains pending
    for (const n of [1, 2, 3, 4]) {
      await desk.changes.write("human:owner", {
        id: `notes/ev-${n}`,
        type: "Note",
        body: `Event ${n}`,
      });
    }
    expect(await desk.webhooks.enqueueNewEvents()).toBe(4);

    for (let i = 0; i < 3; i++) {
      const claimed = await desk.webhooks.claimDueDeliveries();
      expect(claimed).toHaveLength(1);
      const item = claimed[0];
      if (!item) throw new Error("Expected claimed delivery");
      const res = await desk.webhooks.recordDeliveryFailure(
        item.deliveryId,
        item.webhookId,
        "HTTP 500",
      );
      expect(res.webhookDisabled).toBe(i === 2);
    }

    const disabledSummary = (await desk.webhooks.list("human:owner"))[0];
    expect(disabledSummary?.disabled).toBe(true);
    expect(disabledSummary?.consecutive_failures).toBe(3);

    // Emit more matching + non-matching events while disabled
    await desk.changes.write("human:owner", {
      id: "notes/ev-5",
      type: "Note",
      body: "Created while disabled",
    });
    await desk.tasks.taskUpdate("human:owner", {
      id: existingTask.id,
      comment: "Non-matching task.commented while disabled",
    });
    await desk.changes.write("human:owner", {
      id: "notes/ev-6",
      type: "Note",
      body: "Also created while disabled",
    });

    // While disabled, enqueueNewEvents skips this webhook
    expect(await desk.webhooks.enqueueNewEvents()).toBe(0);

    // Re-enable as human: resets failed + pending deliveries and catches up events while disabled
    clock.advance(60_000);
    const reenabled = await desk.webhooks.enable("human:owner", created.id);
    expect(reenabled.disabled).toBe(false);
    expect(reenabled.disabled_at).toBeUndefined();
    expect(reenabled.disabled_reason).toBeUndefined();
    expect(reenabled.consecutive_failures).toBe(0);
    expect("secret" in (reenabled as unknown as Record<string, unknown>)).toBe(false);

    // Idempotent when already enabled
    const reenabledAgain = await desk.webhooks.enable("human:owner", created.id);
    expect(reenabledAgain.disabled).toBe(false);

    const deliveries = await desk.webhooks.listDeliveries(created.id);
    // Events 1, 2, 3, 4, 5, 6 (matching concept.written only; task.commented filtered out)
    expect(deliveries).toHaveLength(6);
    expect(deliveries.every((d) => d.status === "pending" && d.attempts === 0)).toBe(true);
    expect(deliveries.every((d) => d.next_attempt_at === clock.now())).toBe(true);
    expect(deliveries.map((d) => d.event_seq)).toEqual(
      [...deliveries.map((d) => d.event_seq)].sort((a, b) => a - b),
    );

    // Unknown id throws NOT_FOUND
    await expect(desk.webhooks.enable("human:owner", "wh_missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("normalizes resolved IP addresses and infers family in assertSafeWebhookUrl", async () => {
    const res = await assertSafeWebhookUrl("https://hooks.example.com/events", {
      lookup: async () => [
        { address: " 93.184.216.34 " },
        { address: "[2606:2800:220:1:248:1893:25c8:1946]" },
      ],
    });
    expect(res.addresses).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
  });
});
