/**
 * Engine-agnostic salience, recency, and usage ranking boost for search results.
 *
 * Kept pure (no SQL, no I/O) and tightly bounded in `[RANK_BOOST_MIN, RANK_BOOST_MAX]`
 * so lexical relevance (BM25 + trigram RRF) remains dominant while high-salience,
 * recent, and frequently read concepts break ties and lift cleanly among comparable matches.
 */

const MS_PER_DAY = 86_400_000;

/** Default salience assumed when a concept has no `concept_stats` row (neutral). */
export const DEFAULT_RANK_SALIENCE = 0.5;

/**
 * Maximum symmetric shift from salience (±8%): `1 + 0.08 * (clamp01(salience) - 0.5) * 2`.
 * Largest individual signal because salience is an explicit importance judgment from sleep.
 */
export const SALIENCE_WEIGHT = 0.08;

/**
 * Half-life in days for the recency exponential decay around `max(updated_at, last_read_at)`.
 * Matches the 30-day stale/cold window used in the dream packet (`sleep/packet.ts`).
 */
export const RECENCY_HALF_LIFE_DAYS = 30;

/**
 * Maximum symmetric shift from recency (±5%): `1 + 0.05 * (decay - 0.5) * 2`.
 * Exact neutral (`1.0`) at `age = RECENCY_HALF_LIFE_DAYS` (30 days); kept smallest so
 * desks with uniform default salience and no usage stay close to v0.1 lexical ordering.
 */
export const RECENCY_WEIGHT = 0.05;

/**
 * Maximum positive lift from read usage (+6%): `1 + 0.06 * min(1, log1p(reads) / log1p(50))`.
 * Strictly non-negative (`1.0` at `reads = 0`) so unread concepts are never penalized.
 */
export const USAGE_WEIGHT = 0.06;

/** Read count at which the logarithmic usage lift saturates at `1 + USAGE_WEIGHT`. */
export const USAGE_SATURATION_READS = 50;

/** Hard lower bound on the combined multiplicative ranking boost. */
export const RANK_BOOST_MIN = 0.85;

/** Hard upper bound on the combined multiplicative ranking boost. */
export const RANK_BOOST_MAX = 1.15;

export interface RankBoostInput {
  /** Concept salience in `[0, 1]` (defaults to `DEFAULT_RANK_SALIENCE = 0.5`). */
  salience?: number | null;
  /** Cumulative current-state read count (defaults to `0`). */
  reads?: number | null;
  /** ISO 8601 UTC timestamp of the most recent read, if any. */
  lastReadAt?: string | null;
  /** ISO 8601 UTC timestamp of the latest revision, if available. */
  updatedAt?: string | null;
  /** Current ISO 8601 UTC timestamp from the injected `Clock`. */
  now: string;
}

/** Clamps a finite number into `[0, 1]`, falling back to `fallback` for non-finite inputs. */
export function clamp01(
  value: number | null | undefined,
  fallback = DEFAULT_RANK_SALIENCE,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Salience multiplier in `[1 - SALIENCE_WEIGHT, 1 + SALIENCE_WEIGHT]`.
 * Neutral (`1.0`) when `salience === 0.5` (or missing).
 */
export function salienceFactor(salience: number | null | undefined): number {
  const s = clamp01(salience, DEFAULT_RANK_SALIENCE);
  return 1 + SALIENCE_WEIGHT * (s - 0.5) * 2;
}

/**
 * Recency multiplier in `[1 - RECENCY_WEIGHT, 1 + RECENCY_WEIGHT]` using exponential
 * half-life decay on the age of `max(updatedAt, lastReadAt)` relative to `now`.
 * Neutral (`1.0`) at `age === RECENCY_HALF_LIFE_DAYS` or when timestamps are absent/invalid.
 */
export function recencyFactor(
  updatedAt: string | null | undefined,
  lastReadAt: string | null | undefined,
  now: string,
): number {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) return 1;
  const updatedMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  const lastReadMs = lastReadAt ? Date.parse(lastReadAt) : Number.NaN;
  let refMs: number;
  if (!Number.isNaN(updatedMs) && !Number.isNaN(lastReadMs)) {
    refMs = Math.max(updatedMs, lastReadMs);
  } else if (!Number.isNaN(updatedMs)) {
    refMs = updatedMs;
  } else if (!Number.isNaN(lastReadMs)) {
    refMs = lastReadMs;
  } else {
    return 1;
  }
  const ageDays = Math.max(0, nowMs - refMs) / MS_PER_DAY;
  const decay = 0.5 ** (ageDays / RECENCY_HALF_LIFE_DAYS);
  return 1 + RECENCY_WEIGHT * (decay - 0.5) * 2;
}

/**
 * Usage multiplier in `[1, 1 + USAGE_WEIGHT]` based on log-saturated read count.
 * Neutral (`1.0`) when `reads <= 0` (or missing).
 */
export function usageFactor(reads: number | null | undefined): number {
  if (typeof reads !== "number" || !Number.isFinite(reads) || reads <= 0) return 1;
  const ratio = Math.min(1, Math.log1p(reads) / Math.log1p(USAGE_SATURATION_READS));
  return 1 + USAGE_WEIGHT * ratio;
}

/**
 * Combined multiplicative ranking boost clamped to `[RANK_BOOST_MIN, RANK_BOOST_MAX]`:
 * `clamp(salienceFactor * recencyFactor * usageFactor, RANK_BOOST_MIN, RANK_BOOST_MAX)`.
 */
export function rankBoost(input: RankBoostInput): number {
  const raw =
    salienceFactor(input.salience) *
    recencyFactor(input.updatedAt, input.lastReadAt, input.now) *
    usageFactor(input.reads);
  if (raw <= RANK_BOOST_MIN) return RANK_BOOST_MIN;
  if (raw >= RANK_BOOST_MAX) return RANK_BOOST_MAX;
  return raw;
}
