import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk, type Desk } from "../desk.js";
import { openDatabase } from "../storage/open.js";
import { ORIENT_KEY_CONCEPTS_LIMIT } from "../tasks/inbox-service.js";

const DAY_MS = 86_400_000;
const BENCHMARK_NOW = "2026-12-20T12:00:00.000Z";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

interface ContradictionCase {
  query: string;
  oldNoteId: string;
  decisionId: string;
  oldTitle: string;
  oldDesc: string;
  oldBody: string;
  decisionTitle: string;
  decisionDesc: string;
  decisionBody: string;
  ageDaysOld: number;
  ageDaysDecision: number;
}

const CONTRADICTION_CASES: readonly ContradictionCase[] = [
  {
    query: "session timeout",
    oldNoteId: "notes/a-legacy-session-timeout",
    decisionId: "decisions/z-session-timeout",
    oldTitle: "Session timeout policy",
    oldDesc: "Session timeout policy guidelines for web clients",
    oldBody:
      "Session timeout policy allows 24 hour idle session timeout across dashboard and API tokens.",
    decisionTitle: "Session timeout decision",
    decisionDesc: "Updated session timeout standard",
    decisionBody:
      "Idle session timeout is capped at 2 hours for security compliance. Supersedes legacy 24 hour note.",
    ageDaysOld: 120,
    ageDaysDecision: 3,
  },
  {
    query: "database backup retention",
    oldNoteId: "notes/a-old-backup-retention",
    decisionId: "decisions/z-backup-retention",
    oldTitle: "Database backup retention",
    oldDesc: "Database backup retention schedule and archive notes",
    oldBody:
      "Database backup retention keeps nightly snapshots for 7 days only to save disk space.",
    decisionTitle: "Database backup retention plan",
    decisionDesc: "Approved backup retention policy",
    decisionBody:
      "Production database backup retention is 35 days with encrypted point-in-time recovery.",
    ageDaysOld: 140,
    ageDaysDecision: 5,
  },
  {
    query: "enterprise discount threshold",
    oldNoteId: "notes/a-old-discount-threshold",
    decisionId: "decisions/z-discount-threshold",
    oldTitle: "Enterprise discount threshold",
    oldDesc: "Enterprise discount threshold approval rules",
    oldBody:
      "Enterprise discount threshold permits reps to grant up to 25% off without finance review.",
    decisionTitle: "Enterprise discount cap",
    decisionDesc: "Approved discount threshold rules",
    decisionBody:
      "Enterprise discount threshold above 10% requires explicit CFO sign-off before sending proposals.",
    ageDaysOld: 110,
    ageDaysDecision: 2,
  },
  {
    query: "deployment freeze window",
    oldNoteId: "notes/a-old-deployment-freeze",
    decisionId: "decisions/z-deployment-freeze",
    oldTitle: "Deployment freeze window",
    oldDesc: "Deployment freeze window calendar and release policy",
    oldBody: "Deployment freeze window starts every Thursday at noon through Monday morning.",
    decisionTitle: "Deployment freeze schedule",
    decisionDesc: "Updated deployment freeze policy",
    decisionBody:
      "Deployment freeze window applies only on Friday afternoons and public holidays; continuous delivery runs Monday to Friday morning.",
    ageDaysOld: 95,
    ageDaysDecision: 4,
  },
  {
    query: "api rate limit quota",
    oldNoteId: "notes/a-old-rate-limit",
    decisionId: "decisions/z-rate-limit",
    oldTitle: "API rate limit quota",
    oldDesc: "API rate limit quota defaults for public endpoints",
    oldBody:
      "API rate limit quota defaults to 1000 requests per minute per IP without burst throttling.",
    decisionTitle: "Public API rate limits",
    decisionDesc: "Approved API rate limit quota",
    decisionBody:
      "API rate limit quota is 120 requests per minute per IP with sliding-window burst protection.",
    ageDaysOld: 135,
    ageDaysDecision: 6,
  },
  {
    query: "incident severity paging",
    oldNoteId: "notes/a-old-incident-paging",
    decisionId: "decisions/z-incident-paging",
    oldTitle: "Incident severity paging",
    oldDesc: "Incident severity paging escalation matrix",
    oldBody: "Incident severity paging wakes on-call engineers for SEV-1, SEV-2, and SEV-3 alerts.",
    decisionTitle: "On-call paging rules",
    decisionDesc: "Updated incident severity paging",
    decisionBody:
      "Incident severity paging wakes on-call engineers only for SEV-1 and customer-facing SEV-2 outages; SEV-3 routes to business-hours triage.",
    ageDaysOld: 100,
    ageDaysDecision: 1,
  },
];

async function seedBenchmarkDesk(): Promise<Desk> {
  const clock = createFakeClock(BENCHMARK_NOW);
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock });

  await desk.actors.addActor("human:architect", { name: "Lead Architect" });
  await desk.actors.addActor("agent:notes", { name: "Notes Bot" });

  // 1. Seed older contradicting notes (95-140 days old, agent-authored, unverified)
  for (const tc of CONTRADICTION_CASES) {
    clock.set(new Date(Date.parse(BENCHMARK_NOW) - tc.ageDaysOld * DAY_MS).toISOString());
    await desk.changes.write("agent:notes", {
      id: tc.oldNoteId,
      type: "Note",
      title: tc.oldTitle,
      description: tc.oldDesc,
      tags: ["legacy"],
      body: tc.oldBody,
    });
  }

  // 2. Seed background concepts (~30 docs across sections: stale, unverified, and fresh guides)
  clock.set(new Date(Date.parse(BENCHMARK_NOW) - 75 * DAY_MS).toISOString());
  await desk.changes.writeBatch(
    "agent:notes",
    Array.from({ length: 15 }, (_, i) => ({
      id: `ops/stale-runbook-${String(i).padStart(2, "0")}`,
      type: "Note",
      title: `Legacy operations runbook ${i}`,
      description: `Older ops checklist for subsystem ${i}`,
      tags: i % 3 === 0 ? ["stale", "ops"] : ["ops"],
      body: `Historical procedure for service ${i} covering monitoring, backup checks, and session diagnostics.`,
    })),
  );

  clock.set(new Date(Date.parse(BENCHMARK_NOW) - 10 * DAY_MS).toISOString());
  await desk.changes.writeBatch(
    "agent:notes",
    Array.from({ length: 12 }, (_, i) => ({
      id: `guides/topic-guide-${String(i).padStart(2, "0")}`,
      type: "Guide",
      title: `Platform guide ${i}`,
      description: `Reference guide for component ${i}`,
      tags: i % 4 === 0 ? ["needs-confirmation", "platform"] : ["platform"],
      extra: i % 5 === 0 ? { verified: false } : {},
      body: `Component ${i} follows [Session Decision](../decisions/z-session-timeout.md) and [Backup Decision](../decisions/z-backup-retention.md).`,
    })),
  );

  // 3. Seed verified recent decisions (1-6 days old, human-authored, linked from guides)
  for (const tc of CONTRADICTION_CASES) {
    clock.set(new Date(Date.parse(BENCHMARK_NOW) - tc.ageDaysDecision * DAY_MS).toISOString());
    await desk.changes.write("human:architect", {
      id: tc.decisionId,
      type: "Decision",
      title: tc.decisionTitle,
      description: tc.decisionDesc,
      tags: ["approved"],
      body: `${tc.decisionBody} See [Platform Guide](../guides/topic-guide-00.md).`,
    });
  }

  // Add explicit high-salience & read usage on a few decisions and hubs
  clock.set(BENCHMARK_NOW);
  await desk.changes.transact("agent:notes", "sleep", "set benchmark salience", async (scope) => {
    for (const tc of CONTRADICTION_CASES) {
      await scope.setSalience(tc.decisionId, 0.85);
      await scope.setSalience(tc.oldNoteId, 0.3);
    }
  });
  for (let i = 0; i < 15; i++) {
    await desk.changes.read({
      ids: [
        "decisions/z-session-timeout",
        "decisions/z-backup-retention",
        "decisions/z-discount-threshold",
      ],
    });
  }
  await desk.flushReadStats();

  // Total concepts: 6 old notes + 6 decisions + 15 stale runbooks + 12 guides = 39+ concepts;
  // add 5 architecture specs to bring the benchmark desk to 44 concepts.
  await desk.changes.writeBatch("human:architect", [
    {
      id: "architecture/storage-engine",
      type: "Architecture",
      title: "Storage engine parity",
      description: "SQLite and PostgreSQL storage parity rules",
      body: "Storage abstraction supports node:sqlite and PostgreSQL 17 with identical ranking.",
    },
    {
      id: "architecture/auth-model",
      type: "Architecture",
      title: "Authentication and ACL model",
      description: "Token auth and path-prefix access control",
      body: "Every read path enforces prefix ACL rules and public-read redaction.",
    },
    {
      id: "architecture/search-pipeline",
      type: "Spec",
      title: "Hybrid search pipeline",
      description: "FTS word, trigram, and optional vector RRF fusion",
      body: "Search blends lexical RRF relevance with freshness, salience, and confidence.",
    },
    {
      id: "security/secret-hygiene",
      type: "Policy",
      title: "Secret hygiene policy",
      description: "Preventing credential leaks in public desks",
      extra: { needs_confirmation: true },
      body: "Never store bearer tokens or private keys in concept bodies.",
    },
    {
      id: "sales/pricing-tiers",
      type: "Policy",
      title: "Pricing tiers overview",
      description: "Self-hosted and cloud plan structure",
      body: "See [Discount Decision](../decisions/z-discount-threshold.md) for discount caps.",
    },
  ]);

  return desk;
}

describe("Issue #156 ranking benchmark (before vs after)", () => {
  let desk: Desk;

  beforeEach(async () => {
    desk = await seedBenchmarkDesk();
  });

  afterEach(async () => {
    await desk.close();
  });

  it("AC1: verified recent decisions outrank older contradicting notes and strictly improve top-1 & MRR", async () => {
    let beforeTop1 = 0;
    let afterTop1 = 0;
    let beforeRRSum = 0;
    let afterRRSum = 0;

    for (const tc of CONTRADICTION_CASES) {
      const before = await desk.search.search(
        { query: tc.query, limit: 25 },
        { applyRankingBoost: false },
      );
      const after = await desk.search.search(
        { query: tc.query, limit: 25 },
        { applyRankingBoost: true },
      );

      const beforeIds = before.hits.map((h) => h.id);
      const afterIds = after.hits.map((h) => h.id);

      const beforeRank = beforeIds.indexOf(tc.decisionId);
      const afterRank = afterIds.indexOf(tc.decisionId);
      expect(beforeRank, `decision missing before for "${tc.query}"`).toBeGreaterThanOrEqual(0);
      expect(
        afterRank,
        `decision not #1 after for "${tc.query}": ${JSON.stringify(afterIds.slice(0, 5))}`,
      ).toBe(0);

      if (beforeRank === 0) beforeTop1++;
      if (afterRank === 0) afterTop1++;
      beforeRRSum += 1 / (beforeRank + 1);
      afterRRSum += 1 / (afterRank + 1);

      // Decision strictly precedes contradicting old note after ranking
      const oldIdx = afterIds.indexOf(tc.oldNoteId);
      expect(oldIdx, `old note missing after for "${tc.query}"`).toBeGreaterThan(0);
      expect(afterRank).toBeLessThan(oldIdx);
    }

    const beforeMrr = beforeRRSum / CONTRADICTION_CASES.length;
    const afterMrr = afterRRSum / CONTRADICTION_CASES.length;

    expect(afterTop1).toBe(CONTRADICTION_CASES.length);
    expect(afterMrr).toBe(1);
    expect(afterTop1).toBeGreaterThan(beforeTop1);
    expect(afterMrr).toBeGreaterThan(beforeMrr);
  });

  it("AC2: search hits and orient.key_concepts expose explicit stale, needs_confirmation, and verified_at cues", async () => {
    const searchRes = await desk.search.search({ query: "session timeout", limit: 25 });
    const decisionHit = searchRes.hits.find((h) => h.id === "decisions/z-session-timeout");
    const oldNoteHit = searchRes.hits.find((h) => h.id === "notes/a-legacy-session-timeout");

    expect(decisionHit).toBeDefined();
    expect(decisionHit?.stale).toBe(false);
    expect(decisionHit?.needs_confirmation).toBe(false);
    expect(decisionHit?.verified_at).toBeDefined();

    expect(oldNoteHit).toBeDefined();
    expect(oldNoteHit?.stale).toBe(true);
    expect(oldNoteHit?.needs_confirmation).toBe(true);
    expect(oldNoteHit?.verified_at).toBeUndefined();

    // Explicit extra.needs_confirmation flag
    const secRes = await desk.search.search({ query: "secret hygiene" });
    const secHit = secRes.hits.find((h) => h.id === "security/secret-hygiene");
    expect(secHit?.stale).toBe(false);
    expect(secHit?.needs_confirmation).toBe(true);

    // Explicit tag needs-confirmation & extra.verified = false
    const guideRes = await desk.search.search({ query: "platform guide 0", limit: 10 });
    const guide0 = guideRes.hits.find((h) => h.id === "guides/topic-guide-00");
    expect(guide0?.needs_confirmation).toBe(true);
    expect(guide0?.verified_at).toBeUndefined();

    // orient.key_concepts ranks top verified fresh decisions first with explicit cues
    const orient = await desk.inbox.orient("human:architect");
    expect(orient.key_concepts).toBeDefined();
    expect(orient.key_concepts?.length).toBe(ORIENT_KEY_CONCEPTS_LIMIT);
    const topIds = orient.key_concepts?.map((k) => k.id) ?? [];
    expect(topIds).toContain("decisions/z-session-timeout");
    expect(topIds).toContain("decisions/z-backup-retention");
    expect(topIds).toContain("decisions/z-discount-threshold");
    // None of the 95-140 day old contradicting notes displace top 10 verified concepts
    for (const tc of CONTRADICTION_CASES) {
      expect(topIds).not.toContain(tc.oldNoteId);
    }
    for (const kc of orient.key_concepts ?? []) {
      expect(typeof kc.stale).toBe("boolean");
      expect(typeof kc.needs_confirmation).toBe("boolean");
      expect(kc.score).toBeGreaterThan(0);
    }
  });

  it("AC3: blended ranking introduces no search latency regression > 20% on benchmark", async () => {
    const queries = [
      ...CONTRADICTION_CASES.map((tc) => tc.query),
      "storage engine parity",
      "platform guide component",
      "secret hygiene policy",
      "legacy operations runbook",
    ];
    const expectedTop1 = new Map(CONTRADICTION_CASES.map((tc) => [tc.query, tc.decisionId]));

    // Warm-up both paths so statement caches and JIT tiers stabilize.
    for (let i = 0; i < 10; i++) {
      for (const query of queries) {
        const before = await desk.search.search({ query, limit: 10 }, { applyRankingBoost: false });
        const after = await desk.search.search({ query, limit: 10 }, { applyRankingBoost: true });
        if (i === 0) {
          expect(before.hits.length, `empty before hits for "${query}"`).toBeGreaterThan(0);
          expect(after.hits.length, `empty after hits for "${query}"`).toBeGreaterThan(0);
          const wantTop1 = expectedTop1.get(query);
          if (wantTop1 !== undefined) {
            expect(after.hits[0]?.id, `blended top-1 mismatch for "${query}"`).toBe(wantTop1);
          }
        }
      }
    }

    // Interleaved ABBA/BAAB pairs per query across independent rounds; taking the median of
    // per-round ratios resists isolated GC/scheduler/DB spikes while still catching real >20% regressions.
    const rounds = 9;
    const roundRatios: number[] = [];
    const roundBeforeMs: number[] = [];
    const roundAfterMs: number[] = [];

    for (let round = 0; round < rounds; round++) {
      let beforeMs = 0;
      let afterMs = 0;
      const order: readonly boolean[] =
        round % 2 === 0 ? [false, true, true, false] : [true, false, false, true];

      for (const query of queries) {
        const wantTop1 = expectedTop1.get(query);
        for (const applyRankingBoost of order) {
          const start = performance.now();
          const res = await desk.search.search({ query, limit: 10 }, { applyRankingBoost });
          const elapsed = performance.now() - start;

          if (applyRankingBoost) {
            afterMs += elapsed;
          } else {
            beforeMs += elapsed;
          }

          expect(
            res.hits.length,
            `empty hits during benchmark for "${query}" (boost=${String(applyRankingBoost)})`,
          ).toBeGreaterThan(0);
          if (applyRankingBoost && wantTop1 !== undefined) {
            expect(res.hits[0]?.id, `blended top-1 mismatch for "${query}"`).toBe(wantTop1);
          }
        }
      }

      roundBeforeMs.push(beforeMs);
      roundAfterMs.push(afterMs);
      roundRatios.push((afterMs - beforeMs) / beforeMs);
    }

    const medianRegression = median(roundRatios);
    const medianBefore = median(roundBeforeMs);
    const medianAfter = median(roundAfterMs);
    expect(
      medianRegression,
      `Search latency regression ${(medianRegression * 100).toFixed(2)}% (median before=${medianBefore.toFixed(2)}ms, after=${medianAfter.toFixed(2)}ms; round ratios=${roundRatios.map((r) => `${(r * 100).toFixed(1)}%`).join(", ")})`,
    ).toBeLessThanOrEqual(0.2);
  });
});
