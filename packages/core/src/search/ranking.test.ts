import { describe, expect, it } from "vitest";
import {
  clamp01,
  DEFAULT_RANK_SALIENCE,
  RANK_BOOST_MAX,
  RANK_BOOST_MIN,
  RECENCY_HALF_LIFE_DAYS,
  RECENCY_WEIGHT,
  rankBoost,
  recencyFactor,
  SALIENCE_WEIGHT,
  salienceFactor,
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
    expect(lowest).toBeGreaterThanOrEqual(RANK_BOOST_MIN);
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
