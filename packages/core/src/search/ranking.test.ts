import { describe, expect, it } from "vitest";
import {
  areBaseScoresTied,
  type BlendedRankedEntry,
  blendSearchScore,
  clamp01,
  compareRanked,
  computeConfidenceScore,
  computeFreshnessScore,
  computeSalienceScore,
  DEFAULT_RANK_SALIENCE,
  DEFAULT_RANKING_WEIGHTS,
  DEFAULT_STALE_AFTER_DAYS,
  evaluateConceptRanking,
  LINK_SATURATION_COUNT,
  MIN_BLEND_MULTIPLIER,
  RANK_BOOST_MAX,
  RANK_BOOST_MIN,
  RANK_SCORE_TIE_EPSILON,
  type RankedEntry,
  RECENCY_HALF_LIFE_DAYS,
  RECENCY_WEIGHT,
  rankBoost,
  recencyFactor,
  resolveRankingWeights,
  resolveVerifiedAt,
  SALIENCE_WEIGHT,
  salienceFactor,
  sortBlendedRanked,
  sortRanked,
  USAGE_SATURATION_READS,
  USAGE_WEIGHT,
  usageFactor,
} from "./ranking.js";

const NOW = "2026-12-17T00:00:00.000Z";
const DAY_MS = 86_400_000;

function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

describe("ranking factors", () => {
  it("clamp01 bounds values and falls back on non-finite input", () => {
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(0)).toBe(0);
    expect(clamp01(0.42)).toBe(0.42);
    expect(clamp01(1)).toBe(1);
    expect(clamp01(2.5)).toBe(1);
    expect(clamp01(undefined)).toBe(DEFAULT_RANK_SALIENCE);
    expect(clamp01(null)).toBe(DEFAULT_RANK_SALIENCE);
    expect(clamp01(Number.NaN)).toBe(DEFAULT_RANK_SALIENCE);
    expect(clamp01(Number.POSITIVE_INFINITY)).toBe(DEFAULT_RANK_SALIENCE);
  });

  it("is neutral at default salience (0.5), zero reads, and half-life age or missing timestamps", () => {
    expect(salienceFactor(0.5)).toBe(1);
    expect(salienceFactor(undefined)).toBe(1);
    expect(salienceFactor(null)).toBe(1);

    expect(usageFactor(0)).toBe(1);
    expect(usageFactor(-10)).toBe(1);
    expect(usageFactor(undefined)).toBe(1);
    expect(usageFactor(null)).toBe(1);

    expect(recencyFactor(null, null, NOW)).toBe(1);
    expect(recencyFactor(undefined, undefined, NOW)).toBe(1);
    expect(recencyFactor(daysAgo(RECENCY_HALF_LIFE_DAYS), null, NOW)).toBeCloseTo(1, 10);

    expect(
      rankBoost({
        salience: 0.5,
        reads: 0,
        lastReadAt: null,
        updatedAt: daysAgo(RECENCY_HALF_LIFE_DAYS),
        now: NOW,
      }),
    ).toBeCloseTo(1, 10);

    expect(
      rankBoost({
        salience: 0.5,
        reads: 0,
        lastReadAt: null,
        updatedAt: null,
        now: NOW,
      }),
    ).toBe(1);
  });

  it("enforces individual factor bounds and overall [RANK_BOOST_MIN, RANK_BOOST_MAX] clamp", () => {
    expect(salienceFactor(0)).toBeCloseTo(1 - SALIENCE_WEIGHT, 10);
    expect(salienceFactor(-5)).toBeCloseTo(1 - SALIENCE_WEIGHT, 10);
    expect(salienceFactor(1)).toBeCloseTo(1 + SALIENCE_WEIGHT, 10);
    expect(salienceFactor(5)).toBeCloseTo(1 + SALIENCE_WEIGHT, 10);

    expect(recencyFactor(NOW, null, NOW)).toBeCloseTo(1 + RECENCY_WEIGHT, 10);
    // Future timestamps clamp age to 0
    expect(recencyFactor(daysAgo(-10), null, NOW)).toBeCloseTo(1 + RECENCY_WEIGHT, 10);
    expect(recencyFactor(daysAgo(10_000), null, NOW)).toBeCloseTo(1 - RECENCY_WEIGHT, 10);

    expect(usageFactor(USAGE_SATURATION_READS)).toBeCloseTo(1 + USAGE_WEIGHT, 10);
    expect(usageFactor(USAGE_SATURATION_READS * 100)).toBeCloseTo(1 + USAGE_WEIGHT, 10);

    const lowest = rankBoost({
      salience: 0,
      reads: 0,
      lastReadAt: null,
      updatedAt: daysAgo(10_000),
      now: NOW,
    });
    expect(RANK_BOOST_MIN).toBeCloseTo((1 - SALIENCE_WEIGHT) * (1 - RECENCY_WEIGHT), 10);
    expect(lowest).toBeGreaterThanOrEqual(RANK_BOOST_MIN);
    expect(lowest).toBeCloseTo(RANK_BOOST_MIN, 10);
    expect(lowest).toBeLessThan(1);

    // Combining max salience, fresh recency, and saturated usage exceeds 1.15 raw and clamps to RANK_BOOST_MAX
    const highest = rankBoost({
      salience: 1,
      reads: 10_000,
      lastReadAt: NOW,
      updatedAt: NOW,
      now: NOW,
    });
    expect(highest).toBe(RANK_BOOST_MAX);
  });

  it("is strictly monotonic in salience across [0, 1]", () => {
    const saliences = [0, 0.2, 0.5, 0.8, 1];
    const boosts = saliences.map((salience) =>
      rankBoost({
        salience,
        reads: 0,
        lastReadAt: null,
        updatedAt: daysAgo(RECENCY_HALF_LIFE_DAYS),
        now: NOW,
      }),
    );
    for (let i = 1; i < boosts.length; i++) {
      expect(boosts[i]).toBeGreaterThan(boosts[i - 1] as number);
    }
  });

  it("is monotonic in reads up to saturation and flat thereafter", () => {
    const counts = [0, 1, 5, 15, USAGE_SATURATION_READS];
    const boosts = counts.map((reads) =>
      rankBoost({
        salience: 0.5,
        reads,
        lastReadAt: null,
        updatedAt: daysAgo(RECENCY_HALF_LIFE_DAYS),
        now: NOW,
      }),
    );
    for (let i = 1; i < boosts.length; i++) {
      expect(boosts[i]).toBeGreaterThan(boosts[i - 1] as number);
    }
    const beyond = rankBoost({
      salience: 0.5,
      reads: USAGE_SATURATION_READS * 20,
      lastReadAt: null,
      updatedAt: daysAgo(RECENCY_HALF_LIFE_DAYS),
      now: NOW,
    });
    expect(beyond).toBeCloseTo(boosts[boosts.length - 1] as number, 10);
  });

  it("is monotonic in recency and uses max(updatedAt, lastReadAt)", () => {
    const ages = [365, 90, 30, 7, 0];
    const boosts = ages.map((age) =>
      rankBoost({
        salience: 0.5,
        reads: 0,
        lastReadAt: null,
        updatedAt: daysAgo(age),
        now: NOW,
      }),
    );
    for (let i = 1; i < boosts.length; i++) {
      expect(boosts[i]).toBeGreaterThan(boosts[i - 1] as number);
    }

    // Reading an old concept recently refreshes its recency signal via max(updatedAt, lastReadAt)
    const staleUnread = recencyFactor(daysAgo(120), null, NOW);
    const staleRecentlyRead = recencyFactor(daysAgo(120), daysAgo(1), NOW);
    const freshRecentlyReadOlder = recencyFactor(daysAgo(1), daysAgo(120), NOW);
    expect(staleRecentlyRead).toBeGreaterThan(staleUnread);
    expect(staleRecentlyRead).toBeCloseTo(freshRecentlyReadOlder, 10);
  });
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("tie-breaker comparator and sorter", () => {
  it("breaks exact and floating-point-equivalent base-score ties by boost desc then id asc", () => {
    // Different floating-point addition orders of identical RRF rank sums
    const scoreA = 1 / 61 + 1 / 62 + 1 / 65;
    const scoreB = 1 / 65 + 1 / 61 + 1 / 62;
    expect(areBaseScoresTied(scoreA, scoreB)).toBe(true);

    const entries: RankedEntry[] = [
      { id: "c/low", baseScore: scoreA, boost: RANK_BOOST_MIN },
      { id: "a/mid-1", baseScore: scoreB, boost: 1.0 },
      { id: "b/mid-2", baseScore: scoreA, boost: 1.0 },
      { id: "d/high", baseScore: scoreB, boost: RANK_BOOST_MAX },
    ];
    const sorted = sortRanked(entries);
    expect(sorted.map((e) => e.id)).toEqual(["d/high", "a/mid-1", "b/mid-2", "c/low"]);
    // Does not mutate input array
    expect(entries.map((e) => e.id)).toEqual(["c/low", "a/mid-1", "b/mid-2", "d/high"]);
  });

  it("never lets boost reorder entries with distinct base scores", () => {
    // Adjacent RRF ranks (1 vs 2) differ by ~1.6%, well above RANK_SCORE_TIE_EPSILON
    const strong: RankedEntry = { id: "z/strong", baseScore: 2 / 61, boost: RANK_BOOST_MIN };
    const weak: RankedEntry = { id: "a/weak", baseScore: 2 / 62, boost: RANK_BOOST_MAX };
    expect(areBaseScoresTied(strong.baseScore, weak.baseScore)).toBe(false);
    expect(compareRanked(strong, weak)).toBeLessThan(0);
    expect(compareRanked(weak, strong)).toBeGreaterThan(0);
    expect(sortRanked([weak, strong]).map((e) => e.id)).toEqual(["z/strong", "a/weak"]);
  });

  it("proves for random entries that base(A) > base(B) always places A before B for any boosts", () => {
    const rand = mulberry32(0x20261217);
    const trials = 200;
    const size = 25;

    for (let trial = 0; trial < trials; trial++) {
      // Build a pool of distinct base scores plus intentional exact/floating-point ties
      const basePool = Array.from({ length: 8 }, () => 1 / (60 + Math.floor(rand() * 100) + 1));
      const entries: RankedEntry[] = Array.from({ length: size }, (_, idx) => {
        const pick = basePool[Math.floor(rand() * basePool.length)] ?? 0.01;
        // Occasionally inject sub-epsilon jitter or a completely independent score
        const mode = rand();
        const baseScore =
          mode < 0.35
            ? pick
            : mode < 0.5
              ? pick * (1 + (rand() - 0.5) * RANK_SCORE_TIE_EPSILON * 0.5)
              : rand() * 0.1 + 1e-6;
        // Use boosts far wider than [0.874, 1.15] to prove magnitude cannot cross base scores
        const boost = 0.001 + rand() * 1000;
        return { id: `doc/${String(idx).padStart(2, "0")}`, baseScore, boost };
      });

      // Pairwise comparator invariant
      for (const a of entries) {
        for (const b of entries) {
          if (a.baseScore > b.baseScore && !areBaseScoresTied(a.baseScore, b.baseScore)) {
            expect(compareRanked(a, b)).toBeLessThan(0);
            expect(compareRanked(b, a)).toBeGreaterThan(0);
          }
        }
      }

      // Full sortRanked invariant
      const sorted = sortRanked(entries);
      expect(sorted.length).toBe(entries.length);
      for (let i = 0; i < sorted.length; i++) {
        const a = sorted[i] as RankedEntry;
        for (let j = i + 1; j < sorted.length; j++) {
          const b = sorted[j] as RankedEntry;
          if (!areBaseScoresTied(a.baseScore, b.baseScore)) {
            expect(a.baseScore).toBeGreaterThan(b.baseScore);
          }
        }
      }
    }
  });
});

describe("v0.5.0 blended ranking & explicit cues", () => {
  it("resolves ranking weights with sane defaults and guards invalid overrides", () => {
    expect(resolveRankingWeights()).toEqual(DEFAULT_RANKING_WEIGHTS);
    expect(
      resolveRankingWeights({
        relevance: 0.5,
        freshness: 0.2,
        salience: 0.15,
        confidence: 0.15,
        stalePenalty: 0.25,
        freshnessHalfLifeDays: 14,
        staleAfterDays: 45,
      }),
    ).toEqual({
      relevance: 0.5,
      freshness: 0.2,
      salience: 0.15,
      confidence: 0.15,
      stalePenalty: 0.25,
      freshnessHalfLifeDays: 14,
      staleAfterDays: 45,
    });

    // Invalid overrides fall back to defaults
    expect(
      resolveRankingWeights({
        relevance: -1,
        freshness: Number.NaN,
        salience: Number.POSITIVE_INFINITY,
        confidence: -0.2,
        stalePenalty: -0.5,
        freshnessHalfLifeDays: 0,
        staleAfterDays: -5,
      }),
    ).toEqual(DEFAULT_RANKING_WEIGHTS);
  });

  it("resolves verified_at across explicit flags, timestamps, human authorship, and unverified tags", () => {
    // Explicit verified: false always clears verification
    expect(
      resolveVerifiedAt({
        status: "published",
        author: "human:patryk",
        extra: { verified: false, verified_at: "2026-12-10T00:00:00.000Z" },
        updatedAt: NOW,
      }),
    ).toBeUndefined();

    // Explicit valid verified_at takes precedence
    expect(
      resolveVerifiedAt({
        status: "published",
        author: "agent:bot",
        extra: { verified_at: "2026-12-12T00:00:00.000Z" },
        updatedAt: daysAgo(50),
      }),
    ).toBe("2026-12-12T00:00:00.000Z");

    // Explicit verified: true uses updatedAt
    expect(
      resolveVerifiedAt({
        status: "published",
        author: "agent:bot",
        extra: { verified: true },
        updatedAt: "2026-12-11T00:00:00.000Z",
      }),
    ).toBe("2026-12-11T00:00:00.000Z");

    // Human-authored published concept without unverified tags resolves verified_at = updatedAt
    expect(
      resolveVerifiedAt({
        status: "published",
        author: "human:patryk",
        tags: ["architecture", "core"],
        updatedAt: NOW,
      }),
    ).toBe(NOW);

    // Unverified tags (case-insensitive) suppress implicit human verification
    for (const tag of ["unverified", "Needs-Confirmation", "NEEDS-REVIEW"]) {
      expect(
        resolveVerifiedAt({
          status: "published",
          author: "human:patryk",
          tags: [tag],
          updatedAt: NOW,
        }),
      ).toBeUndefined();
    }

    // Drafts or agent-authored concepts without explicit verification are unverified
    expect(
      resolveVerifiedAt({
        status: "draft",
        author: "human:patryk",
        updatedAt: NOW,
      }),
    ).toBeUndefined();
    expect(
      resolveVerifiedAt({
        status: "published",
        author: "agent:writer",
        updatedAt: NOW,
      }),
    ).toBeUndefined();
  });

  it("computes freshness from max(verifiedAt, updatedAt), falling back to lastReadAt or 0.5", () => {
    expect(computeFreshnessScore(NOW, null, null, NOW, 30)).toBeCloseTo(1, 10);
    expect(computeFreshnessScore(daysAgo(30), null, null, NOW, 30)).toBeCloseTo(0.5, 10);
    expect(computeFreshnessScore(daysAgo(60), null, null, NOW, 30)).toBeCloseTo(0.25, 10);

    // Recent verification refreshes an old updatedAt
    expect(computeFreshnessScore(daysAgo(90), NOW, null, NOW, 30)).toBeCloseTo(1, 10);

    // Falls back to lastReadAt when updatedAt & verifiedAt are absent
    expect(computeFreshnessScore(null, null, daysAgo(30), NOW, 30)).toBeCloseTo(0.5, 10);
    expect(computeFreshnessScore(null, null, null, NOW, 30)).toBe(0.5);
  });

  it("computes composite salience from stored salience, link count, reads, and type", () => {
    const note = computeSalienceScore({ salience: 0.5, linkCount: 0, reads: 0, type: "Note" });
    const policy = computeSalienceScore({ salience: 0.5, linkCount: 0, reads: 0, type: "Policy" });
    const decision = computeSalienceScore({
      salience: 0.5,
      linkCount: 0,
      reads: 0,
      type: "Decision",
    });
    expect(decision).toBeGreaterThan(policy);
    expect(policy).toBeGreaterThan(note);

    // Policy/Architecture/ADR/Spec share 0.7 type signal
    for (const type of ["policy", "Architecture", "ADR", "spec"]) {
      expect(computeSalienceScore({ salience: 0.5, linkCount: 0, reads: 0, type })).toBeCloseTo(
        policy,
        10,
      );
    }

    // Link connectivity saturates at LINK_SATURATION_COUNT
    const linked = computeSalienceScore({
      salience: 0.5,
      linkCount: LINK_SATURATION_COUNT,
      reads: 0,
      type: "Note",
    });
    const overLinked = computeSalienceScore({
      salience: 0.5,
      linkCount: LINK_SATURATION_COUNT * 10,
      reads: 0,
      type: "Note",
    });
    expect(linked).toBeGreaterThan(note);
    expect(overLinked).toBeCloseTo(linked, 10);

    // Saturated max reaches 1.0
    expect(
      computeSalienceScore({
        salience: 1,
        linkCount: LINK_SATURATION_COUNT,
        reads: USAGE_SATURATION_READS,
        type: "Decision",
      }),
    ).toBeCloseTo(1, 10);
  });

  it("computes confidence from explicit extra.confidence, verification, status, and unverified caps", () => {
    expect(computeConfidenceScore({ extra: { confidence: 0.82 } })).toBeCloseTo(0.82, 10);
    expect(computeConfidenceScore({ extra: { confidence: "HIGH" } })).toBeCloseTo(0.95, 10);
    expect(computeConfidenceScore({ extra: { confidence: "medium" } })).toBeCloseTo(0.6, 10);
    expect(computeConfidenceScore({ extra: { confidence: "low" } })).toBeCloseTo(0.2, 10);

    expect(computeConfidenceScore({ status: "draft" })).toBeCloseTo(0.25, 10);
    expect(computeConfidenceScore({ status: "published", verifiedAt: NOW })).toBeCloseTo(1.0, 10);
    expect(computeConfidenceScore({ status: "published", verifiedAt: null })).toBeCloseTo(0.45, 10);

    // Explicit verified: false or unverified tags cap confidence at 0.35 even with high extra.confidence
    expect(
      computeConfidenceScore({
        status: "published",
        extra: { confidence: "high", verified: false },
      }),
    ).toBeCloseTo(0.35, 10);
    expect(
      computeConfidenceScore({
        status: "published",
        extra: { confidence: 0.9 },
        tags: ["needs-review"],
      }),
    ).toBeCloseTo(0.35, 10);
  });

  it("evaluates cues, stale penalty, and multiplier floor accurately", () => {
    const verifiedDecision = evaluateConceptRanking({
      type: "Decision",
      status: "published",
      author: "human:patryk",
      updatedAt: NOW,
      salience: 0.8,
      reads: 20,
      linkCount: 5,
      now: NOW,
    });
    expect(verifiedDecision.stale).toBe(false);
    expect(verifiedDecision.needs_confirmation).toBe(false);
    expect(verifiedDecision.verified_at).toBe(NOW);
    expect(verifiedDecision.multiplier).toBeGreaterThan(1.1);

    const staleOldNote = evaluateConceptRanking({
      type: "Note",
      status: "published",
      author: "agent:bot",
      updatedAt: daysAgo(DEFAULT_STALE_AFTER_DAYS + 30),
      salience: 0.2,
      reads: 0,
      linkCount: 0,
      now: NOW,
    });
    expect(staleOldNote.stale).toBe(true);
    expect(staleOldNote.needs_confirmation).toBe(true);
    expect("verified_at" in staleOldNote).toBe(false);
    expect(staleOldNote.signalScore).toBeLessThan(verifiedDecision.signalScore);
    expect(staleOldNote.multiplier).toBeLessThan(verifiedDecision.multiplier);
    expect(staleOldNote.multiplier).toBeGreaterThanOrEqual(MIN_BLEND_MULTIPLIER);

    // Huge stalePenalty clamps multiplier to MIN_BLEND_MULTIPLIER
    const heavilyPenalized = evaluateConceptRanking(
      {
        type: "Note",
        status: "draft",
        extra: { stale: true },
        updatedAt: daysAgo(90),
        now: NOW,
      },
      { stalePenalty: 2.0 },
    );
    expect(heavilyPenalized.multiplier).toBe(MIN_BLEND_MULTIPLIER);
    expect(heavilyPenalized.signalScore).toBe(0);

    // blendSearchScore multiplies baseScore by evaluation.multiplier
    expect(blendSearchScore(0.03, verifiedDecision)).toBeCloseTo(
      0.03 * verifiedDecision.multiplier,
      10,
    );
  });

  it("sortBlendedRanked orders by blendedScore desc, then baseScore desc, then id asc with epsilon tolerance", () => {
    const s1 = 1 / 61 + 1 / 62;
    const s2 = 1 / 62 + 1 / 61;
    const entries: BlendedRankedEntry[] = [
      { id: "c/low", baseScore: 0.03, blendedScore: 0.02 },
      { id: "b/tie-low-base", baseScore: 0.02, blendedScore: s1 },
      { id: "a/tie-high-base", baseScore: 0.03, blendedScore: s2 },
      { id: "d/tie-high-base-2", baseScore: 0.03, blendedScore: s1 },
      { id: "z/top", baseScore: 0.025, blendedScore: 0.04 },
    ];
    const sorted = sortBlendedRanked(entries);
    expect(sorted.map((e) => e.id)).toEqual([
      "z/top",
      "a/tie-high-base",
      "d/tie-high-base-2",
      "b/tie-low-base",
      "c/low",
    ]);
  });
});
