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
  it("computes and verifies sha256 HMAC signatures over exact raw body", () => {
    const secret = "whsec_test_secret_value";
    const body = JSON.stringify({ seq: 1, kind: "concept.written", payload: { ok: true } });
    const expected = `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

    const signed = signWebhookPayload(secret, body);
    expect(signed).toBe(expected);
    expect(verifyWebhookSignature(secret, body, signed)).toBe(true);
    expect(verifyWebhookSignature(secret, `${body} `, signed)).toBe(false);
    expect(verifyWebhookSignature("wrong-secret", body, signed)).toBe(false);
    expect(verifyWebhookSignature(secret, body, signed.replace("sha256=", "sha1="))).toBe(false);
    expect(verifyWebhookSignature(secret, body, "sha256=deadbeef")).toBe(false);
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

    // Agent actors are forbidden from register, list, remove
    for (const op of [
      () => desk.webhooks.register("agent:bot", { url: "https://hooks.example.com/a" }),
      () => desk.webhooks.list("agent:bot"),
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
});
