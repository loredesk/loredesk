import { describe, expect, it } from "vitest";
import {
  areBaseScoresTied,
  clamp01,
  compareRanked,
  DEFAULT_RANK_SALIENCE,
  RANK_BOOST_MAX,
  RANK_BOOST_MIN,
  RANK_SCORE_TIE_EPSILON,
  type RankedEntry,
  RECENCY_HALF_LIFE_DAYS,
  RECENCY_WEIGHT,
  rankBoost,
  recencyFactor,
  SALIENCE_WEIGHT,
  salienceFactor,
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
