/**
 * Engine-agnostic salience, recency, and usage ranking tie-breaker for search results.
 *
 * Kept pure (no SQL, no I/O). The combined boost stays in the reachable range
 * `[RANK_BOOST_MIN, RANK_BOOST_MAX]` (`[0.874, 1.15]`), and is applied **only** as a
 * tie-breaker between results whose base RRF scores are equal within floating-point
 * tolerance (`RANK_SCORE_TIE_EPSILON`). A stronger lexical match never drops below a
 * weaker one regardless of salience, recency, or usage.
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

/**
 * Exact reachable minimum of the combined boost:
 * `(1 - SALIENCE_WEIGHT) * (1 - RECENCY_WEIGHT) * 1 = 0.92 * 0.95 * 1 = 0.874`.
 */
export const RANK_BOOST_MIN = 0.874;

/**
 * Hard upper clamp on the combined boost (clamps raw max `1.08 * 1.05 * 1.06 = 1.20204`).
 * Reachable combined boost range is `[RANK_BOOST_MIN, RANK_BOOST_MAX]` (`[0.874, 1.15]`).
 */
export const RANK_BOOST_MAX = 1.15;

/**
 * Relative floating-point tolerance for treating two base RRF scores as equal:
 * `|a - b| <= RANK_SCORE_TIE_EPSILON * max(|a|, |b|)`.
 */
export const RANK_SCORE_TIE_EPSILON = 1e-12;

export interface RankedEntry {
  id: string;
  baseScore: number;
  boost: number;
}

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
 * Combined tie-breaker boost in the reachable range `[RANK_BOOST_MIN, RANK_BOOST_MAX]`
 * (`[0.874, 1.15]`): `clamp(salienceFactor * recencyFactor * usageFactor, 0.874, 1.15)`.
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

/**
 * Returns `true` when two base RRF scores are equal within relative floating-point tolerance
 * (`|a - b| <= RANK_SCORE_TIE_EPSILON * max(|a|, |b|)`).
 */
export function areBaseScoresTied(a: number, b: number): boolean {
  const diff = Math.abs(a - b);
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return diff <= RANK_SCORE_TIE_EPSILON * scale;
}

/**
 * Pairwise comparator enforcing lexical dominance:
 * 1. Base RRF score descending whenever scores differ beyond `RANK_SCORE_TIE_EPSILON`.
 * 2. Tie-breaker boost descending within equal base scores.
 * 3. Concept id ascending as the final deterministic tie-break.
 *
 * Note: Because relative epsilon tie detection is not transitive across chains of near-ties,
 * `compareRanked` is NOT a strict weak ordering and must not be passed to `Array.prototype.sort`.
 * Always use `sortRanked` for sorting.
 */
export function compareRanked(a: RankedEntry, b: RankedEntry): number {
  if (!areBaseScoresTied(a.baseScore, b.baseScore)) {
    return b.baseScore - a.baseScore;
  }
  if (a.boost !== b.boost) {
    return b.boost - a.boost;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Sorts ranked search entries by base RRF score descending; within each contiguous group of
 * equal base scores (within `RANK_SCORE_TIE_EPSILON` of the group head), orders by boost
 * descending and then id ascending.
 *
 * Grouping after an exact base-score sort keeps strict weak ordering and guarantees that for
 * non-negative base scores, if `a.baseScore > b.baseScore` (not tied), `a` always precedes `b`
 * regardless of boost values.
 */
export function sortRanked<T extends RankedEntry>(entries: readonly T[]): T[] {
  const byBase = [...entries].sort((a, b) => b.baseScore - a.baseScore || a.id.localeCompare(b.id));
  const result: T[] = [];
  let i = 0;
  while (i < byBase.length) {
    const head = byBase[i] as T;
    let j = i + 1;
    while (j < byBase.length && areBaseScoresTied(head.baseScore, (byBase[j] as T).baseScore)) {
      j++;
    }
    if (j - i === 1) {
      result.push(head);
    } else {
      const group = byBase.slice(i, j);
      group.sort((a, b) => (a.boost !== b.boost ? b.boost - a.boost : a.id.localeCompare(b.id)));
      result.push(...group);
    }
    i = j;
  }
  return result;
}
