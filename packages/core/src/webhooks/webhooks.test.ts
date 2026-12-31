import { createHmac, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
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
  detectWebhookChannel,
  escapeTelegramHtml,
  extractTaskIdFromPlusAddress,
  extractTaskIdFromText,
  extractWebhookUrlSecrets,
  formatEmailDelivery,
  formatEmailTestDelivery,
  formatNtfyDelivery,
  formatNtfyTestDelivery,
  formatTelegramHtml,
  formatTelegramTestHtml,
  formatWebhookDeliveryBody,
  formatWebhookTestBody,
  isBlockedWebhookIp,
  parseRawRfc5322Email,
  redactWebhookSecret,
  redactWebhookUrl,
  signSlackWebhookPayload,
  signWebhookPayload,
  stripQuotedEmailReply,
  TELEGRAM_SECRET_TOKEN_HEADER,
  validateChannelWebhookUrl,
  verifyBearerSecret,
  verifyDiscordInteractionSignature,
  verifySlackWebhookSignature,
  verifyTelegramSecretToken,
  verifyWebhookSignature,
  type WebhookDnsLookup,
  webhookUrlCheckOptionsForChannel,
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

    // 6to4 (2002::/16) decoded by embedded IPv4 in g1, g2
    expect(classifyIpAddress("2002:7f00:0001::")).toBe("loopback"); // 127.0.0.1
    expect(classifyIpAddress("2002:a9fe:a9fe::")).toBe("link_local"); // 169.254.169.254
    expect(classifyIpAddress("2002:0a00:0001::")).toBe("private"); // 10.0.0.1
    expect(classifyIpAddress("2002:c0a8:0101::")).toBe("private"); // 192.168.1.1
    expect(classifyIpAddress("2002:6440:0001::")).toBe("cgnat"); // 100.64.0.1
    expect(classifyIpAddress("2002:0000:0000::")).toBe("unspecified"); // 0.0.0.0
    expect(classifyIpAddress("2002:c000:0201::")).toBe("public"); // 192.0.2.1
    expect(classifyIpAddress("2002:5db8:d822::")).toBe("public"); // 93.184.216.34

    // Teredo (2001:0000::/32) decoded by client IPv4 in g6, g7 XOR 0xffffffff
    expect(classifyIpAddress("2001:0:4136:e378:8000:63bf:80ff:fffe")).toBe("loopback"); // ~127.0.0.1
    expect(classifyIpAddress("2001:0::80ff:fffe")).toBe("loopback"); // ~127.0.0.1
    expect(classifyIpAddress("2001:0:4136:e378:8000:63bf:f5ff:fffe")).toBe("private"); // ~10.0.0.1
    expect(classifyIpAddress("2001:0:4136:e378:8000:63bf:5601:5601")).toBe("link_local"); // ~169.254.169.254
    expect(classifyIpAddress("2001:0:4136:e378:8000:63bf:a247:27dd")).toBe("public"); // ~93.184.216.34
    expect(classifyIpAddress("2001:0:4136:e378:8000:63bf:3fff:fdfe")).toBe("public"); // ~192.0.2.1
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
      "http://[2002:7f00:1::]/hook",
      "http://[2002:a9fe:a9fe::]/hook",
      "http://[2002:0a00:0001::]/hook",
      "http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/hook",
      "http://[2001:0:4136:e378:8000:63bf:f5ff:fffe]/hook",
      "http://[2001:0:4136:e378:8000:63bf:5601:5601]/hook",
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

    // Public 6to4 and Teredo literals are allowed
    await expect(
      assertSafeWebhookUrl("http://[2002:c000:0201::]/hook", { lookup: PUBLIC_LOOKUP }),
    ).resolves.toBeDefined();
    await expect(
      assertSafeWebhookUrl("http://[2001:0:4136:e378:8000:63bf:a247:27dd]/hook", {
        lookup: PUBLIC_LOOKUP,
      }),
    ).resolves.toBeDefined();

    // Link-local 6to4/Teredo remain blocked even with allowPrivate=true
    expect(isBlockedWebhookIp("2002:a9fe:a9fe::", true)).toBe(true);
    expect(isBlockedWebhookIp("2001:0:4136:e378:8000:63bf:5601:5601", true)).toBe(true);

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

  it("enforces custom secret minimum length (16) and rejects 6to4/Teredo blocked URLs at registration", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: PUBLIC_LOOKUP },
    });
    cleanups.push(() => desk.close());

    // Secrets shorter than 16 chars, whitespace-only, or > 512 chars are rejected
    for (const badSecret of ["", "short", "a".repeat(15), " ".repeat(20), "x".repeat(513)]) {
      await expect(
        desk.webhooks.register("human:owner", {
          url: "https://hooks.example.com/events",
          secret: badSecret,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    // 16-char and 512-char secrets succeed
    const minSecret = "a".repeat(16);
    const createdMin = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/events",
      secret: minSecret,
    });
    expect(createdMin.secret).toBe(minSecret);

    const maxSecret = "b".repeat(512);
    const createdMax = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/events",
      secret: maxSecret,
    });
    expect(createdMax.secret).toBe(maxSecret);

    // Blocked 6to4 and Teredo URL literals are rejected at registration
    await expect(
      desk.webhooks.register("human:owner", { url: "http://[2002:7f00:1::]/hook" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      desk.webhooks.register("human:owner", {
        url: "http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/hook",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("treats enable() on an already-enabled webhook as a strict no-op for delivery state", async () => {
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

    const created = await desk.webhooks.register("human:owner", {
      url: "https://hooks.example.com/events",
    });

    await desk.changes.write("human:owner", {
      id: "notes/e1",
      type: "Note",
      body: "Event 1 (exhausts to bump consecutive_failures to 1)",
    });
    await desk.changes.write("human:owner", {
      id: "notes/e2",
      type: "Note",
      body: "Event 2 (stays pending in backoff)",
    });
    expect(await desk.webhooks.enqueueNewEvents()).toBe(2);

    // Exhaust event 1 (2 attempts -> failed, consecutive_failures = 1, still enabled)
    let claimed = await desk.webhooks.claimDueDeliveries();
    const attempt1 = claimed[0];
    if (!attempt1) throw new Error("Expected claimed delivery for event 1 attempt 1");
    await desk.webhooks.recordDeliveryFailure(attempt1.deliveryId, created.id, "HTTP 500");
    clock.advance(30_000);
    claimed = await desk.webhooks.claimDueDeliveries();
    const attempt2 = claimed[0];
    if (!attempt2) throw new Error("Expected claimed delivery for event 1 attempt 2");
    const exhausted = await desk.webhooks.recordDeliveryFailure(
      attempt2.deliveryId,
      created.id,
      "HTTP 500",
    );
    expect(exhausted.status).toBe("failed");
    expect(exhausted.webhookDisabled).toBe(false);

    // Fail event 2 once -> pending in backoff (attempts = 1, next_attempt_at = now + 30s)
    claimed = await desk.webhooks.claimDueDeliveries();
    const ev2Attempt1 = claimed[0];
    if (!ev2Attempt1) throw new Error("Expected claimed delivery for event 2 attempt 1");
    const retryRes = await desk.webhooks.recordDeliveryFailure(
      ev2Attempt1.deliveryId,
      created.id,
      "HTTP 503",
    );
    expect(retryRes.status).toBe("pending");
    expect(retryRes.attempts).toBe(1);
    const expectedNextAttemptAt = retryRes.nextAttemptAt;
    expect(expectedNextAttemptAt).toBeDefined();

    // Advance slightly (still before backoff expires) and call enable() on already-enabled webhook
    clock.advance(5_000);
    const summary = await desk.webhooks.enable("human:owner", created.id);
    expect(summary.disabled).toBe(false);
    expect(summary.consecutive_failures).toBe(1);
    expect(summary.last_error).toBe("HTTP 503");

    const deliveries = await desk.webhooks.listDeliveries(created.id);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]).toMatchObject({ status: "failed", attempts: 2 });
    expect(deliveries[1]).toMatchObject({
      status: "pending",
      attempts: 1,
      next_attempt_at: expectedNextAttemptAt,
      last_error: "HTTP 503",
    });
  });
});

describe("webhook channels, redaction, signatures, SSRF, and blocking_human filter", () => {
  const CHANNEL_LOOKUP: WebhookDnsLookup = async (hostname) => {
    if (
      hostname === "hooks.slack.com" ||
      hostname === "hooks.slack-gov.com" ||
      hostname === "discord.com" ||
      hostname === "discordapp.com" ||
      hostname === "canary.discord.com" ||
      hostname === "hooks.example.com"
    ) {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    if (hostname === "rebind-private.example.com") {
      return [{ address: "10.0.0.5", family: 4 }];
    }
    if (hostname === "rebind-meta.example.com") {
      return [{ address: "169.254.169.254", family: 4 }];
    }
    throw new Error(`ENOTFOUND ${hostname}`);
  };

  it("detects channels and redacts Slack, Discord, query secrets, and fragments while keeping clean generic URLs unchanged", () => {
    expect(detectWebhookChannel("https://hooks.slack.com/services/T123/B456/secretToken99")).toBe(
      "slack",
    );
    expect(
      detectWebhookChannel("https://hooks.slack-gov.com/services/T123/B456/secretToken99"),
    ).toBe("slack");
    expect(
      detectWebhookChannel("https://discord.com/api/webhooks/123456789/superSecretDiscordToken"),
    ).toBe("discord");
    expect(
      detectWebhookChannel(
        "https://canary.discord.com/api/v10/webhooks/123456789/superSecretDiscordToken",
      ),
    ).toBe("discord");
    expect(
      detectWebhookChannel("https://discordapp.com/api/webhooks/123456789/superSecretDiscordToken"),
    ).toBe("discord");
    expect(detectWebhookChannel("https://hooks.example.com/events")).toBe("generic");

    // Clean generic URL preserved byte-for-byte
    expect(redactWebhookUrl("https://hooks.example.com/events")).toBe(
      "https://hooks.example.com/events",
    );
    expect(redactWebhookUrl("https://hooks.example.com/events?env=prod#frag")).toBe(
      "https://hooks.example.com/events?env=prod",
    );

    // Sensitive query params redacted & fragment stripped
    expect(
      redactWebhookUrl(
        "https://hooks.example.com/events?env=prod&token=tok_abc123&api_key=key_xyz&sig=s1#frag",
      ),
    ).toBe(
      "https://hooks.example.com/events?env=prod&token=[REDACTED]&api_key=[REDACTED]&sig=[REDACTED]",
    );

    // Slack masking (standard /services/... and custom path)
    expect(
      redactWebhookUrl("https://hooks.slack.com/services/T11111/B22222/secretSlackToken999"),
    ).toBe("https://hooks.slack.com/services/[REDACTED]");
    expect(redactWebhookUrl("https://relay.example.com/custom-slack-path", "slack")).toBe(
      "https://relay.example.com/[REDACTED]",
    );

    // Discord masking (/api/webhooks/<id>/... and /api/v10/webhooks/<id>/... and custom path)
    expect(
      redactWebhookUrl("https://discord.com/api/webhooks/987654321/discordSecretTokenXYZ"),
    ).toBe("https://discord.com/api/webhooks/987654321/[REDACTED]");
    expect(
      redactWebhookUrl("https://discord.com/api/v10/webhooks/987654321/discordSecretTokenXYZ"),
    ).toBe("https://discord.com/api/webhooks/987654321/[REDACTED]");
    expect(redactWebhookUrl("https://relay.example.com/custom-discord", "discord")).toBe(
      "https://relay.example.com/[REDACTED]",
    );

    // extractWebhookUrlSecrets + redactWebhookSecret scrub both signing secret and URL secrets
    const slackUrl =
      "https://hooks.slack.com/services/T99999/B88888/slackSecretToken12345?token=qtok_999";
    const extracted = extractWebhookUrlSecrets(slackUrl);
    expect(extracted).toContain("slackSecretToken12345");
    expect(extracted).toContain("qtok_999");
    const scrubbed = redactWebhookSecret(
      `POST ${slackUrl} failed with secret whsec_mysecret_123456 and token slackSecretToken12345`,
      "whsec_mysecret_123456",
      slackUrl,
    );
    expect(scrubbed).not.toContain("whsec_mysecret_123456");
    expect(scrubbed).not.toContain("slackSecretToken12345");
    expect(scrubbed).not.toContain("qtok_999");
    expect(scrubbed).toContain("[REDACTED]");
  });

  it("enforces SSRF checks for *.local, private/loopback/metadata/IPv4-mapped IPv6/DNS-to-private, and HTTPS on Slack/Discord", async () => {
    const blockedUrls = [
      "https://mybox.local/hook",
      "https://local/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/hook",
      "https://rebind-private.example.com/hook",
      "https://rebind-meta.example.com/hook",
    ];
    for (const url of blockedUrls) {
      await expect(
        assertSafeWebhookUrl(url, { allowPrivate: false, lookup: CHANNEL_LOOKUP }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    // requireHttps rejects http: when !allowPrivate, permits when allowPrivate=true
    await expect(
      assertSafeWebhookUrl("http://hooks.slack.com/services/T1/B2/secret", {
        allowPrivate: false,
        requireHttps: true,
        lookup: CHANNEL_LOOKUP,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    const allowedLocal = await assertSafeWebhookUrl("http://127.0.0.1:8080/slack", {
      allowPrivate: true,
      requireHttps: true,
      lookup: CHANNEL_LOOKUP,
    });
    expect(allowedLocal.addresses).toEqual([{ address: "127.0.0.1", family: 4 }]);
  });

  it("verifies Slack v0= HMAC and Discord Ed25519 signatures with 300s replay window", () => {
    const nowSeconds = 1_765_879_500;
    const rawBody = JSON.stringify({ task_id: "tasks/t-abc123", reply: "Approved" });

    // Slack v0=
    const slackSecret = "slack_signing_secret_0123456789";
    const slackSig = signSlackWebhookPayload(slackSecret, nowSeconds, rawBody);
    expect(slackSig).toMatch(/^v0=[0-9a-f]{64}$/);
    expect(
      verifySlackWebhookSignature(slackSecret, String(nowSeconds), rawBody, slackSig, {
        nowSeconds,
      }),
    ).toBe(true);
    expect(
      verifySlackWebhookSignature(slackSecret, String(nowSeconds), `${rawBody} `, slackSig, {
        nowSeconds,
      }),
    ).toBe(false);
    expect(
      verifySlackWebhookSignature(slackSecret, String(nowSeconds - 301), rawBody, slackSig, {
        nowSeconds,
      }),
    ).toBe(false);
    expect(
      verifySlackWebhookSignature(
        slackSecret,
        String(nowSeconds - 301),
        rawBody,
        signSlackWebhookPayload(slackSecret, nowSeconds - 301, rawBody),
        { nowSeconds },
      ),
    ).toBe(false);
    expect(
      verifySlackWebhookSignature(
        slackSecret,
        String(nowSeconds + 301),
        rawBody,
        signSlackWebhookPayload(slackSecret, nowSeconds + 301, rawBody),
        { nowSeconds },
      ),
    ).toBe(false);

    // Discord Ed25519
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const rawPubKeyHex = spkiDer.subarray(spkiDer.length - 32).toString("hex");
    expect(rawPubKeyHex).toHaveLength(64);

    const tsStr = String(nowSeconds);
    const sigHex = cryptoSign(null, Buffer.from(`${tsStr}${rawBody}`, "utf8"), privateKey).toString(
      "hex",
    );
    expect(
      verifyDiscordInteractionSignature(rawPubKeyHex, tsStr, rawBody, sigHex, { nowSeconds }),
    ).toBe(true);
    expect(
      verifyDiscordInteractionSignature(rawPubKeyHex, tsStr, `${rawBody}!`, sigHex, { nowSeconds }),
    ).toBe(false);

    const staleTs = String(nowSeconds - 301);
    const staleSigHex = cryptoSign(
      null,
      Buffer.from(`${staleTs}${rawBody}`, "utf8"),
      privateKey,
    ).toString("hex");
    expect(
      verifyDiscordInteractionSignature(rawPubKeyHex, staleTs, rawBody, staleSigHex, {
        nowSeconds,
      }),
    ).toBe(false);
    expect(
      verifyDiscordInteractionSignature("not-hex", tsStr, rawBody, sigHex, { nowSeconds }),
    ).toBe(false);
  });

  it("formats generic, Slack, and Discord delivery and test payloads cleanly", () => {
    const event = {
      seq: 42,
      at: "2026-12-18T12:00:00.000Z",
      kind: "task.created",
      actor: "agent:sales",
      concept_id: "tasks/t-abc123",
      payload: { title: "Approve 15% discount & <!channel>", assignee: "human:owner" },
    };
    const longBody = "A".repeat(500);
    const task = {
      id: "tasks/t-abc123",
      title: "Approve 15% discount & <!channel>",
      assignee: "human:owner",
      blocks: "tasks/t-parent1",
      blocked_title: "Prepare ACME Quote",
      created_by: "agent:sales",
      project_id: "projects/sales",
      body_excerpt: longBody,
      state: "open",
    };

    // Generic filter_mode=all preserves exact legacy envelope (no task field)
    const genericAll = JSON.parse(
      formatWebhookDeliveryBody("generic", event, { filterMode: "all", task }),
    ) as Record<string, unknown>;
    expect(Object.keys(genericAll).sort()).toEqual([
      "actor",
      "at",
      "concept_id",
      "kind",
      "payload",
      "seq",
    ]);

    // Generic filter_mode=blocking_human includes task metadata
    const genericBlocking = JSON.parse(
      formatWebhookDeliveryBody("generic", event, { filterMode: "blocking_human", task }),
    ) as { task?: { id: string; blocks: string } };
    expect(genericBlocking.task?.id).toBe("tasks/t-abc123");
    expect(genericBlocking.task?.blocks).toBe("tasks/t-parent1");

    // Slack escapes mrkdwn, includes blocks, truncates body excerpt <= 400 chars
    const slackPayload = JSON.parse(
      formatWebhookDeliveryBody("slack", event, { filterMode: "blocking_human", task }),
    ) as { text: string; blocks: { type: string; text?: { text: string } }[] };
    expect(slackPayload.text).toContain("tasks/t-abc123");
    expect(slackPayload.text).toContain("&amp;");
    expect(slackPayload.text).not.toContain("<!channel>");
    expect(slackPayload.blocks.length).toBeGreaterThanOrEqual(3);
    const bodyBlock = slackPayload.blocks.find((b) => b.text?.text.startsWith("AAA"));
    expect(bodyBlock?.text?.text.length).toBeLessThanOrEqual(400);

    // Discord has content + embeds with title, description, color, fields, timestamp
    const discordPayload = JSON.parse(
      formatWebhookDeliveryBody("discord", event, { filterMode: "blocking_human", task }),
    ) as {
      content: string;
      embeds: {
        title: string;
        description: string;
        color: number;
        fields: { name: string; value: string }[];
        timestamp: string;
      }[];
    };
    expect(discordPayload.content).toContain("tasks/t-abc123");
    expect(discordPayload.embeds).toHaveLength(1);
    expect(discordPayload.embeds[0]?.title).toContain("Approve 15% discount");
    expect(discordPayload.embeds[0]?.timestamp).toBe(event.at);
    expect(discordPayload.embeds[0]?.fields.some((f) => f.name === "Blocks")).toBe(true);

    // Test payloads
    expect(JSON.parse(formatWebhookTestBody("generic", "wh_1", event.at))).toMatchObject({
      type: "webhook.test",
      webhook_id: "wh_1",
    });
    expect(JSON.parse(formatWebhookTestBody("slack", "wh_1", event.at))).toHaveProperty("blocks");
    expect(JSON.parse(formatWebhookTestBody("discord", "wh_1", event.at))).toHaveProperty("embeds");
  });

  it("filters blocking_human webhooks on create and reassignment without duplicate notifications on create", async () => {
    const clock = createFakeClock("2026-12-18T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: CHANNEL_LOOKUP },
    });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { withToken: true });
    await desk.actors.addActor("agent:builder", { withToken: true });

    // Slack webhook with blocking_human filter defaults kinds to [task.created, task.assigned]
    const wh = await desk.webhooks.register("human:owner", {
      url: "https://hooks.slack.com/services/T001/B002/superSecretToken999",
      channel: "slack",
      filter_mode: "blocking_human",
    });
    expect(wh.channel).toBe("slack");
    expect(wh.filter_mode).toBe("blocking_human");
    expect(wh.kinds).toEqual(["task.created", "task.assigned"]);
    expect(wh.url).toBe("https://hooks.slack.com/services/[REDACTED]");

    // Reject plain HTTP on Slack/Discord when allowPrivate is false
    await expect(
      desk.webhooks.register("human:owner", {
        url: "http://hooks.slack.com/services/T001/B002/superSecretToken999",
        channel: "slack",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Parent task owned by agent
    const parent = await desk.tasks.taskCreate("agent:builder", {
      title: "Ship release",
      body: "Blocked on approval.",
      assignee: "agent:builder",
    });

    // 1. Non-blocking human task -> NOT enqueued
    await desk.tasks.taskCreate("agent:builder", {
      title: "Read weekly notes",
      body: "Non-blocking.",
      assignee: "human:owner",
    });

    // 2. Blocking task assigned to agent -> NOT enqueued
    const agentBlocker = await desk.tasks.taskCreate("agent:builder", {
      title: "Check CI bot",
      body: "Agent blocker.",
      assignee: "agent:builder",
      blocks: parent.id,
    });

    // 3. Blocking task created directly with human assignee -> enqueued ONCE (not duplicated by creation task.assigned!)
    const humanBlocker = await desk.tasks.taskCreate("agent:builder", {
      title: "Approve production deploy",
      body: "Need human sign-off for prod.",
      assignee: "human:owner",
      blocks: parent.id,
    });

    expect(await desk.webhooks.enqueueNewEvents()).toBe(1);
    const claimed1 = await desk.webhooks.claimDueDeliveries();
    expect(claimed1).toHaveLength(1);
    expect(claimed1[0]?.event.kind).toBe("task.created");
    expect(claimed1[0]?.event.concept_id).toBe(humanBlocker.id);
    expect(claimed1[0]?.taskContext).toMatchObject({
      id: humanBlocker.id,
      title: "Approve production deploy",
      assignee: "human:owner",
      blocks: parent.id,
      blocked_title: "Ship release",
      body_excerpt: "Need human sign-off for prod.",
    });
    const firstClaimed = claimed1[0];
    if (!firstClaimed) throw new Error("Expected first claimed delivery");
    await desk.webhooks.recordDeliverySuccess(firstClaimed.deliveryId, wh.id);

    // 4. Reassigning an existing blocking task from agent to human -> enqueues task.assigned ONCE
    await desk.tasks.taskUpdate("agent:builder", {
      id: agentBlocker.id,
      reassign: "human:owner",
    });
    expect(await desk.webhooks.enqueueNewEvents()).toBe(1);
    const claimed2 = await desk.webhooks.claimDueDeliveries();
    expect(claimed2).toHaveLength(1);
    expect(claimed2[0]?.event.kind).toBe("task.assigned");
    expect(claimed2[0]?.event.concept_id).toBe(agentBlocker.id);
    expect(claimed2[0]?.taskContext?.blocks).toBe(parent.id);
  });

  it("omits body_excerpt and hidden blocked_title in taskContext when creator has ACL restrictions", async () => {
    const clock = createFakeClock("2026-12-18T11:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: CHANNEL_LOOKUP },
    });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:restricted", { withToken: true });
    await desk.actors.addActor("agent:builder", { withToken: true });
    await desk.projects.projectCreate("human:restricted", {
      slug: "secret",
      title: "Secret Project",
      goal: "Hidden",
    });
    await desk.acl.set("human:restricted", "projects/secret", "none");

    await desk.webhooks.register("human:restricted", {
      url: "https://hooks.slack.com/services/T1/B2/secretToken1234",
      channel: "slack",
      filter_mode: "blocking_human",
    });

    const hiddenParent = await desk.tasks.taskCreate("agent:builder", {
      title: "Top Secret Launch",
      body: "Hidden parent",
      project: "projects/secret",
      assignee: "agent:builder",
    });
    await desk.tasks.taskCreate("agent:builder", {
      title: "Public ask",
      body: "Sensitive body text that must be omitted under ACL restrictions",
      assignee: "human:restricted",
      blocks: hiddenParent.id,
    });

    expect(await desk.webhooks.enqueueNewEvents()).toBe(1);
    const claimed = await desk.webhooks.claimDueDeliveries();
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.taskContext?.blocks).toBeNull();
    expect(claimed[0]?.taskContext?.blocked_title).toBeUndefined();
    expect(claimed[0]?.taskContext?.body_excerpt).toBeUndefined();
  });
});

describe("Telegram, ntfy, and email notification channels", () => {
  const NOTIF_LOOKUP: WebhookDnsLookup = async (hostname) => {
    if (
      hostname === "api.telegram.org" ||
      hostname === "ntfy.sh" ||
      hostname === "smtp.example.com"
    ) {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    if (hostname === "private-smtp.internal") {
      return [{ address: "10.0.0.25", family: 4 }];
    }
    if (hostname === "metadata-smtp.internal") {
      return [{ address: "169.254.169.254", family: 4 }];
    }
    return PUBLIC_LOOKUP(hostname);
  };

  it("detects channels, validates channel-specific URLs, and blocks SSRF on smtp(s)://", async () => {
    expect(
      detectWebhookChannel("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=-1001"),
    ).toBe("telegram");
    expect(detectWebhookChannel("https://ntfy.sh/loredesk-alerts")).toBe("ntfy");
    expect(
      detectWebhookChannel("smtps://user:pass@smtp.example.com:465?from=a@b.com&to=c@d.com"),
    ).toBe("email");
    expect(detectWebhookChannel("smtp://smtp.example.com:587?from=a@b.com&to=c@d.com")).toBe(
      "email",
    );

    // Valid Telegram, ntfy, and email URLs pass SSRF + channel validation
    const tg = await assertSafeWebhookUrl(
      "https://api.telegram.org/bot123456:ABC-DEF/sendMessage?chat_id=-10012345&message_thread_id=7",
      webhookUrlCheckOptionsForChannel("telegram", { lookup: NOTIF_LOOKUP }),
    );
    expect(() => validateChannelWebhookUrl("telegram", tg.url)).not.toThrow();

    const ntfy = await assertSafeWebhookUrl(
      "https://:tk_secretToken123@ntfy.sh/ops-alerts",
      webhookUrlCheckOptionsForChannel("ntfy", { lookup: NOTIF_LOOKUP }),
    );
    expect(() => validateChannelWebhookUrl("ntfy", ntfy.url)).not.toThrow();

    const mail = await assertSafeWebhookUrl(
      "smtps://mailer:s3cr3t@smtp.example.com:465?from=bot@example.com&to=alice@example.com,bob@example.com&reply_to=reply%2B%7Btask_id%7D@example.com&starttls=1",
      webhookUrlCheckOptionsForChannel("email", { lookup: NOTIF_LOOKUP }),
    );
    expect(mail.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(() => validateChannelWebhookUrl("email", mail.url)).not.toThrow();

    // SSRF on smtp(s):// blocks private and metadata IPs
    await expect(
      assertSafeWebhookUrl(
        "smtp://private-smtp.internal:587?from=a@b.com&to=c@d.com",
        webhookUrlCheckOptionsForChannel("email", { allowPrivate: false, lookup: NOTIF_LOOKUP }),
      ),
    ).rejects.toThrow(/blocked/i);

    await expect(
      assertSafeWebhookUrl(
        "smtps://metadata-smtp.internal:465?from=a@b.com&to=c@d.com",
        webhookUrlCheckOptionsForChannel("email", { allowPrivate: true, lookup: NOTIF_LOOKUP }),
      ),
    ).rejects.toThrow(/blocked/i);

    // Invalid Telegram URLs
    expect(() =>
      validateChannelWebhookUrl(
        "telegram",
        new URL("https://api.telegram.org/sendMessage?chat_id=1"),
      ),
    ).toThrow(/bot<token>\/sendMessage/i);
    expect(() =>
      validateChannelWebhookUrl(
        "telegram",
        new URL("https://api.telegram.org/bot123:ABC/sendMessage"),
      ),
    ).toThrow(/chat_id/i);
    expect(() =>
      validateChannelWebhookUrl(
        "telegram",
        new URL("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=1&message_thread_id=abc"),
      ),
    ).toThrow(/message_thread_id/i);

    // Invalid ntfy URLs
    expect(() => validateChannelWebhookUrl("ntfy", new URL("https://ntfy.sh/"))).toThrow(/topic/i);
    expect(() =>
      validateChannelWebhookUrl(
        "ntfy",
        new URL("https://ntfy.sh/%2e%2e/secret"),
        "https://ntfy.sh/%2e%2e/secret",
      ),
    ).toThrow(/traversal/i);
    expect(() =>
      validateChannelWebhookUrl(
        "ntfy",
        new URL("https://ntfy.sh/a/../secret"),
        "https://ntfy.sh/a/../secret",
      ),
    ).toThrow(/traversal/i);

    // Invalid email URLs
    expect(() =>
      validateChannelWebhookUrl("email", new URL("smtp://smtp.example.com:587?to=c@d.com")),
    ).toThrow(/from/i);
    expect(() =>
      validateChannelWebhookUrl("email", new URL("smtp://smtp.example.com:587?from=a@b.com")),
    ).toThrow(/to/i);
    expect(() =>
      validateChannelWebhookUrl(
        "email",
        new URL("smtp://smtp.example.com:587?from=a@b.com&to=c@d.com&starttls=maybe"),
      ),
    ).toThrow(/starttls/i);
    expect(() =>
      validateChannelWebhookUrl(
        "email",
        new URL("smtp://smtp.example.com:587?from=a@b.com%0d%0aBcc:evil@x.com&to=c@d.com"),
      ),
    ).toThrow(/from/i);
  });

  it("redacts Telegram bot tokens, ntfy tokens, and SMTP passwords in URLs and error messages", () => {
    const tgUrl =
      "https://api.telegram.org/bot999111:AAH_superSecretBotToken/sendMessage?chat_id=-10042";
    expect(redactWebhookUrl(tgUrl, "telegram")).toBe(
      "https://api.telegram.org/bot<redacted>/sendMessage",
    );
    const tgSecrets = extractWebhookUrlSecrets(tgUrl);
    expect(tgSecrets).toContain("999111:AAH_superSecretBotToken");
    expect(
      redactWebhookSecret("Error calling bot999111:AAH_superSecretBotToken", undefined, tgUrl),
    ).not.toContain("AAH_superSecretBotToken");

    const ntfyUrl = "https://:tk_ntfyTopSecret999@ntfy.sh/my-alerts?auth=extraSecret";
    expect(redactWebhookUrl(ntfyUrl, "ntfy")).toBe("https://ntfy.sh/my-alerts");
    expect(
      redactWebhookSecret("401 for tk_ntfyTopSecret999 and extraSecret", undefined, ntfyUrl),
    ).toBe("401 for [REDACTED] and [REDACTED]");

    const smtpUrl = "smtps://mailer:smtpSuperPass777@smtp.example.com:465?from=a@b.com&to=c@d.com";
    expect(redactWebhookUrl(smtpUrl, "email")).toBe("smtps://smtp.example.com:465");
    expect(redactWebhookSecret("AUTH failed with smtpSuperPass777", undefined, smtpUrl)).toBe(
      "AUTH failed with [REDACTED]",
    );
  });

  it("verifies Telegram secret tokens and Bearer secrets in constant time", () => {
    expect(TELEGRAM_SECRET_TOKEN_HEADER).toBe("x-telegram-bot-api-secret-token");
    expect(verifyTelegramSecretToken("my_tg_secret_1234", "my_tg_secret_1234")).toBe(true);
    expect(verifyTelegramSecretToken("my_tg_secret_1234", "wrong_secret_1234")).toBe(false);
    expect(verifyTelegramSecretToken("", "")).toBe(false);
    expect(verifyTelegramSecretToken("my_tg_secret_1234", "")).toBe(false);

    expect(verifyBearerSecret("ntfy_secret_token", "Bearer ntfy_secret_token")).toBe(true);
    expect(verifyBearerSecret("ntfy_secret_token", "bearer ntfy_secret_token")).toBe(true);
    expect(verifyBearerSecret("ntfy_secret_token", "Basic ntfy_secret_token")).toBe(false);
    expect(verifyBearerSecret("ntfy_secret_token", "Bearer wrong")).toBe(false);
    expect(verifyBearerSecret("", "Bearer ")).toBe(false);
  });

  it("formats Telegram HTML, ntfy plain-text + headers, and Email subject + body safely", () => {
    const ev = {
      seq: 7,
      at: "2026-12-20T10:00:00.000Z",
      kind: "task.created",
      actor: "agent:builder",
      concept_id: "tasks/t-abc123",
      payload: { assignee: "human:alice" },
    };
    const task = {
      id: "tasks/t-abc123",
      title: "Approve <prod> & staging deploy — v2",
      assignee: "human:alice",
      blocks: "tasks/t-parent1",
      blocked_title: "Ship release",
      created_by: "agent:builder",
      project_id: "projects/launch",
      body_excerpt: "Confirm <tag> & checksum before release.",
      state: "open",
    };

    expect(escapeTelegramHtml("<b>&</b>")).toBe("&lt;b&gt;&amp;&lt;/b&gt;");
    const tgHtml = formatTelegramHtml(ev, task);
    expect(tgHtml).toContain("<b>Approve &lt;prod&gt; &amp; staging deploy");
    expect(tgHtml).toContain("<code>tasks/t-abc123</code>");
    expect(tgHtml).toContain("human:alice");
    expect(tgHtml).toContain("agent:builder");
    expect(tgHtml).toContain("<code>tasks/t-parent1</code>");
    expect(tgHtml).toContain("<code>projects/launch</code>");
    expect(tgHtml).toContain("Confirm &lt;tag&gt; &amp; checksum");
    expect(tgHtml).toContain("Reply directly to this message or send <code>tasks/t-abc123");
    expect(formatTelegramTestHtml("wh_test", ev.at)).toContain("<code>wh_test</code>");

    const ntfy = formatNtfyDelivery(ev, { filterMode: "blocking_human", task });
    expect(ntfy.headers["Content-Type"]).toBe("text/plain; charset=utf-8");
    expect(ntfy.headers.Priority).toBe("high");
    expect(ntfy.headers["X-Loredesk-Task-Id"]).toBe("tasks/t-abc123");
    expect(ntfy.headers.Tags).toContain("loredesk");
    // Title must be HTTP-header-safe ASCII (no Unicode em-dash causing ERR_INVALID_CHAR)
    expect(ntfy.headers.Title).not.toMatch(/[^\x20-\x7e]/);
    expect(ntfy.body).toContain("Task: tasks/t-abc123");
    expect(ntfy.body).toContain("Blocks: Ship release (tasks/t-parent1)");

    const ntfyDefault = formatNtfyDelivery(
      { ...ev, kind: "concept.written", concept_id: "docs/a" },
      { filterMode: "all", task: null },
    );
    expect(ntfyDefault.headers.Priority).toBe("default");
    expect(formatNtfyTestDelivery("wh_test", ev.at).headers.Title).toBe("Loredesk webhook test");

    const email = formatEmailDelivery(ev, { filterMode: "blocking_human", task });
    expect(email.subject).toBe("[Loredesk] [tasks/t-abc123] Approve <prod> & staging deploy — v2");
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.text).toContain("Task: tasks/t-abc123");
    expect(email.text).toContain("Reply directly to this email");
    expect(formatEmailTestDelivery("wh_test", ev.at).subject).toContain("wh_test");

    // Generic wrappers also support all 6 channels
    expect(JSON.parse(formatWebhookDeliveryBody("telegram", ev, { task })).parse_mode).toBe("HTML");
    expect(formatWebhookDeliveryBody("ntfy", ev, { task })).toContain("tasks/t-abc123");
    expect(JSON.parse(formatWebhookDeliveryBody("email", ev, { task })).subject).toContain(
      "tasks/t-abc123",
    );
    expect(JSON.parse(formatWebhookTestBody("telegram", "wh_1", ev.at)).parse_mode).toBe("HTML");
    expect(formatWebhookTestBody("ntfy", "wh_1", ev.at)).toContain("wh_1");
    expect(JSON.parse(formatWebhookTestBody("email", "wh_1", ev.at)).subject).toContain("wh_1");
  });

  it("parses reply task IDs, plus addresses, quoted email replies, and raw RFC-5322 emails", () => {
    expect(extractTaskIdFromText("Re: [Loredesk] [TASKS/T-AbC99] Deploy?")).toBe("tasks/t-abc99");
    expect(extractTaskIdFromText("No task here")).toBeNull();

    expect(extractTaskIdFromPlusAddress("reply+t-xyz123@inbound.example.com")).toBe(
      "tasks/t-xyz123",
    );
    expect(extractTaskIdFromPlusAddress("Loredesk <reply+tasks-t-XYZ9@example.com>")).toBe(
      "tasks/t-xyz9",
    );
    expect(extractTaskIdFromPlusAddress("alice@example.com")).toBeNull();

    // Gmail single-line & wrapped 2-line quotes + > lines + signature
    expect(
      stripQuotedEmailReply(
        "Approved, ship it!\n\nOn Tue, Dec 31, 2026 at 10:00 AM Bot <bot@example.com> wrote:\n> Task: tasks/t-1\n> Please confirm",
      ),
    ).toBe("Approved, ship it!");

    expect(
      stripQuotedEmailReply(
        "Yes, go ahead.\n\nOn Tue, Dec 31, 2026 at 10:00 AM\nLoredesk <bot@example.com> wrote:\n> Old body",
      ),
    ).toBe("Yes, go ahead.");

    // Outlook Original Message & From:/Sent: headers & signature
    expect(
      stripQuotedEmailReply(
        "LGTM.\n\n-----Original Message-----\nFrom: bot@example.com\nSent: Tuesday\nBody",
      ),
    ).toBe("LGTM.");

    expect(
      stripQuotedEmailReply(
        "Use option B.\n\nFrom: Bot <bot@example.com>\nSent: Today\nSubject: Hi",
      ),
    ).toBe("Use option B.");

    expect(stripQuotedEmailReply("Done!\n\n-- \nAlice\nVP Engineering")).toBe("Done!");

    // Raw RFC-5322 email with folded Subject and multipart/alternative
    const rawMultipart = [
      "From: Alice <alice@example.com>",
      "To: reply+t-abc123@inbound.example.com",
      "Subject: Re: [Loredesk] [tasks/t-abc123]",
      " Approve production release",
      "Message-ID: <reply-99@mail.example.com>",
      "In-Reply-To: <loredesk.whd_1@example.com>",
      "References: <root@example.com> <loredesk.whd_1@example.com>",
      'Content-Type: multipart/alternative; boundary="bnd42"',
      "",
      "--bnd42",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Ship v1.0 now!",
      "",
      "On Dec 31, 2026 Bot wrote:",
      "> Please approve",
      "--bnd42",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Ship v1.0 now!</p>",
      "--bnd42--",
    ].join("\r\n");

    const parsed = parseRawRfc5322Email(rawMultipart);
    expect(parsed.from).toBe("Alice <alice@example.com>");
    expect(parsed.to).toBe("reply+t-abc123@inbound.example.com");
    expect(parsed.subject).toBe("Re: [Loredesk] [tasks/t-abc123] Approve production release");
    expect(parsed.messageId).toBe("<reply-99@mail.example.com>");
    expect(parsed.inReplyTo).toBe("<loredesk.whd_1@example.com>");
    expect(parsed.references).toEqual(["<root@example.com>", "<loredesk.whd_1@example.com>"]);
    expect(stripQuotedEmailReply(parsed.text)).toBe("Ship v1.0 now!");
  });

  it("stores, upserts, and queries webhook_reply_links and webhook_reply_dedup", async () => {
    const clock = createFakeClock("2026-12-20T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({
      storage,
      clock,
      webhooks: { lookup: NOTIF_LOOKUP },
    });
    cleanups.push(() => desk.close());

    const wh = await desk.webhooks.register("human:alice", {
      url: "https://api.telegram.org/bot123456:ABC-DEF/sendMessage?chat_id=-10099",
      channel: "telegram",
      filter_mode: "blocking_human",
    });

    expect(await desk.webhooks.lookupReplyLink(wh.id, "4201")).toBeNull();
    await desk.webhooks.recordReplyLink(wh.id, "tasks/t-first", "4201");
    expect(await desk.webhooks.lookupReplyLink(wh.id, "4201")).toBe("tasks/t-first");

    // Upsert updates existing mapping cleanly
    await desk.webhooks.recordReplyLink(wh.id, "tasks/t-second", "4201");
    expect(await desk.webhooks.lookupReplyLink(wh.id, "4201")).toBe("tasks/t-second");

    // Dedup records are idempotent
    expect(await desk.webhooks.hasReplyDedup(wh.id, "telegram:update:77")).toBeNull();
    await desk.webhooks.recordReplyDedup(wh.id, "telegram:update:77", "tasks/t-second");
    await desk.webhooks.recordReplyDedup(wh.id, "telegram:update:77", "tasks/t-other");
    expect(await desk.webhooks.hasReplyDedup(wh.id, "telegram:update:77")).toEqual({
      task_id: "tasks/t-second",
    });
  });
});
