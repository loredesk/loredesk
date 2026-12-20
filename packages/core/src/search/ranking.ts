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

// --- v0.5.0 configurable blended ranking & explicit cues ---

/** Combined inbound + outbound visible link count at which link salience saturates at 1.0. */
export const LINK_SATURATION_COUNT = 10;

/** Floor on the blended search score multiplier so stale/low-signal matches stay positive. */
export const MIN_BLEND_MULTIPLIER = 0.5;

/** Default age threshold in days after which a concept is flagged as `stale`. */
export const DEFAULT_STALE_AFTER_DAYS = 30;

export interface RankingWeights {
  relevance: number;
  freshness: number;
  salience: number;
  confidence: number;
  stalePenalty: number;
  freshnessHalfLifeDays: number;
  staleAfterDays: number;
}

export type PartialRankingWeights = Partial<RankingWeights>;

export const DEFAULT_RANKING_WEIGHTS: Readonly<RankingWeights> = {
  relevance: 0.65,
  freshness: 0.12,
  salience: 0.11,
  confidence: 0.12,
  stalePenalty: 0.15,
  freshnessHalfLifeDays: 30,
  staleAfterDays: DEFAULT_STALE_AFTER_DAYS,
};

export interface ConceptRankingInput {
  type?: string | null;
  status?: string | null;
  author?: string | null;
  tags?: readonly string[] | null;
  extra?: Readonly<Record<string, unknown>> | null;
  updatedAt?: string | null;
  salience?: number | null;
  reads?: number | null;
  lastReadAt?: string | null;
  linkCount?: number | null;
  now: string;
}

export interface ConceptRankingCues {
  stale: boolean;
  needs_confirmation: boolean;
  verified_at?: string;
}

export interface ConceptRankingEvaluation extends ConceptRankingCues {
  freshness: number;
  salience: number;
  confidence: number;
  signalScore: number;
  multiplier: number;
}

export interface BlendedRankedEntry {
  id: string;
  baseScore: number;
  blendedScore: number;
}

const UNVERIFIED_TAGS: ReadonlySet<string> = new Set([
  "unverified",
  "needs-confirmation",
  "needs-review",
]);

function hasTagLower(tags: readonly string[] | null | undefined, targetLower: string): boolean {
  if (!tags || tags.length === 0) return false;
  for (const tag of tags) {
    if (tag.toLowerCase() === targetLower) return true;
  }
  return false;
}

function hasAnyTagLower(
  tags: readonly string[] | null | undefined,
  targetsLower: ReadonlySet<string>,
): boolean {
  if (!tags || tags.length === 0) return false;
  for (const tag of tags) {
    if (targetsLower.has(tag.toLowerCase())) return true;
  }
  return false;
}

function parseTimestampMs(value: string | null | undefined): number | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function maxValidTimestampMs(
  a: string | null | undefined,
  b: string | null | undefined,
): number | undefined {
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== undefined && bMs !== undefined) return Math.max(aMs, bMs);
  return aMs ?? bMs;
}

function nonNegativeFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Merges optional ranking weight overrides with `DEFAULT_RANKING_WEIGHTS`, guarding invalid values. */
export function resolveRankingWeights(overrides?: PartialRankingWeights): RankingWeights {
  if (!overrides) {
    return { ...DEFAULT_RANKING_WEIGHTS };
  }
  return {
    relevance: nonNegativeFinite(overrides.relevance, DEFAULT_RANKING_WEIGHTS.relevance),
    freshness: nonNegativeFinite(overrides.freshness, DEFAULT_RANKING_WEIGHTS.freshness),
    salience: nonNegativeFinite(overrides.salience, DEFAULT_RANKING_WEIGHTS.salience),
    confidence: nonNegativeFinite(overrides.confidence, DEFAULT_RANKING_WEIGHTS.confidence),
    stalePenalty: nonNegativeFinite(overrides.stalePenalty, DEFAULT_RANKING_WEIGHTS.stalePenalty),
    freshnessHalfLifeDays: positiveFinite(
      overrides.freshnessHalfLifeDays,
      DEFAULT_RANKING_WEIGHTS.freshnessHalfLifeDays,
    ),
    staleAfterDays: nonNegativeFinite(
      overrides.staleAfterDays,
      DEFAULT_RANKING_WEIGHTS.staleAfterDays,
    ),
  };
}

/**
 * Resolves the effective verification timestamp (`verified_at`) for a concept from
 * explicit frontmatter metadata (`extra.verified`, `extra.verified_at`), status,
 * human authorship, and unverified tags.
 */
export function resolveVerifiedAt(
  input: Pick<ConceptRankingInput, "status" | "author" | "tags" | "extra" | "updatedAt">,
): string | undefined {
  if (input.extra?.verified === false) return undefined;
  const rawVerifiedAt = input.extra?.verified_at;
  if (typeof rawVerifiedAt === "string" && parseTimestampMs(rawVerifiedAt) !== undefined) {
    return rawVerifiedAt;
  }
  const hasValidUpdatedAt =
    typeof input.updatedAt === "string" && parseTimestampMs(input.updatedAt) !== undefined;
  if (input.extra?.verified === true && hasValidUpdatedAt) {
    return input.updatedAt as string;
  }
  if (
    input.status === "published" &&
    typeof input.author === "string" &&
    input.author.startsWith("human:") &&
    !hasAnyTagLower(input.tags, UNVERIFIED_TAGS) &&
    hasValidUpdatedAt
  ) {
    return input.updatedAt as string;
  }
  return undefined;
}

/**
 * Exponential freshness score in `(0, 1]` around `max(verifiedAt, updatedAt)`
 * (falling back to `lastReadAt`, or `0.5` when timestamps are absent/invalid).
 */
export function computeFreshnessScore(
  updatedAt: string | null | undefined,
  verifiedAt: string | null | undefined,
  lastReadAt: string | null | undefined,
  now: string,
  halfLifeDays = DEFAULT_RANKING_WEIGHTS.freshnessHalfLifeDays,
): number {
  const nowMs = parseTimestampMs(now);
  if (nowMs === undefined) return 0.5;
  const refMs = maxValidTimestampMs(verifiedAt, updatedAt) ?? parseTimestampMs(lastReadAt);
  if (refMs === undefined) return 0.5;
  const ageDays = Math.max(0, (nowMs - refMs) / MS_PER_DAY);
  const safeHalfLife = positiveFinite(halfLifeDays, DEFAULT_RANKING_WEIGHTS.freshnessHalfLifeDays);
  return 0.5 ** (ageDays / safeHalfLife);
}

/**
 * Composite salience score in `[0, 1]` combining stored salience (40%), visible
 * link connectivity (20%), read usage (20%), and concept type importance (20%).
 */
export function computeSalienceScore(input: {
  salience?: number | null;
  linkCount?: number | null;
  reads?: number | null;
  type?: string | null;
}): number {
  const baseSalience = clamp01(input.salience, DEFAULT_RANK_SALIENCE);
  const linkCount =
    typeof input.linkCount === "number" && Number.isFinite(input.linkCount) && input.linkCount > 0
      ? input.linkCount
      : 0;
  const linkSignal =
    linkCount > 0 ? Math.min(1, Math.log1p(linkCount) / Math.log1p(LINK_SATURATION_COUNT)) : 0;
  const reads =
    typeof input.reads === "number" && Number.isFinite(input.reads) && input.reads > 0
      ? input.reads
      : 0;
  const usageSignal =
    reads > 0 ? Math.min(1, Math.log1p(reads) / Math.log1p(USAGE_SATURATION_READS)) : 0;
  const typeLower = (input.type ?? "").toLowerCase();
  const typeSignal =
    typeLower === "decision"
      ? 1.0
      : typeLower === "policy" ||
          typeLower === "architecture" ||
          typeLower === "adr" ||
          typeLower === "spec"
        ? 0.7
        : 0.4;
  return clamp01(0.4 * baseSalience + 0.2 * linkSignal + 0.2 * usageSignal + 0.2 * typeSignal);
}

/**
 * Confidence score in `[0, 1]` derived from explicit `extra.confidence`, draft
 * status, verification state, and unverified/needs-review tags.
 */
export function computeConfidenceScore(input: {
  status?: string | null;
  extra?: Readonly<Record<string, unknown>> | null;
  tags?: readonly string[] | null;
  verifiedAt?: string | null;
}): number {
  const rawConfidence = input.extra?.confidence;
  let score: number | undefined;
  if (typeof rawConfidence === "number" && Number.isFinite(rawConfidence)) {
    score = clamp01(rawConfidence);
  } else if (typeof rawConfidence === "string") {
    const normalized = rawConfidence.trim().toLowerCase();
    if (normalized === "high") score = 0.95;
    else if (normalized === "medium") score = 0.6;
    else if (normalized === "low") score = 0.2;
  }
  if (score === undefined) {
    if (input.status === "draft") {
      score = 0.25;
    } else if (input.verifiedAt !== undefined && input.verifiedAt !== null) {
      score = 1.0;
    } else {
      score = 0.45;
    }
  }
  if (input.extra?.verified === false || hasAnyTagLower(input.tags, UNVERIFIED_TAGS)) {
    score = Math.min(score, 0.35);
  }
  return score;
}

/**
 * Evaluates freshness, salience, confidence, explicit cues (`stale`,
 * `needs_confirmation`, `verified_at`), standalone `signalScore` (for `orient`),
 * and search relevance `multiplier` (for `search`).
 */
export function evaluateConceptRanking(
  input: ConceptRankingInput,
  weights?: PartialRankingWeights,
): ConceptRankingEvaluation {
  const w = resolveRankingWeights(weights);
  const verifiedAt = resolveVerifiedAt(input);
  const freshness = computeFreshnessScore(
    input.updatedAt,
    verifiedAt,
    input.lastReadAt,
    input.now,
    w.freshnessHalfLifeDays,
  );
  const salience = computeSalienceScore({
    salience: input.salience ?? null,
    linkCount: input.linkCount ?? null,
    reads: input.reads ?? null,
    type: input.type ?? null,
  });
  const confidence = computeConfidenceScore({
    status: input.status ?? null,
    extra: input.extra ?? null,
    tags: input.tags ?? null,
    verifiedAt: verifiedAt ?? null,
  });

  const nowMs = parseTimestampMs(input.now);
  const refMs = maxValidTimestampMs(verifiedAt, input.updatedAt);
  const agedOut =
    nowMs !== undefined && refMs !== undefined && (nowMs - refMs) / MS_PER_DAY > w.staleAfterDays;
  const stale = input.extra?.stale === true || hasTagLower(input.tags, "stale") || agedOut;

  const needs_confirmation =
    input.extra?.needs_confirmation === true ||
    input.extra?.verified === false ||
    hasAnyTagLower(input.tags, UNVERIFIED_TAGS) ||
    input.status === "draft" ||
    confidence < 0.5 ||
    stale;

  const signalWeightSum = w.freshness + w.salience + w.confidence;
  const rawSignal =
    signalWeightSum > 0
      ? (w.freshness * freshness + w.salience * salience + w.confidence * confidence) /
        signalWeightSum
      : 0.5;
  const signalScore = clamp01(rawSignal - (stale ? w.stalePenalty : 0));

  const totalWeight = w.relevance + signalWeightSum;
  const normRelevance = totalWeight > 0 ? w.relevance / totalWeight : 1;
  const normSignal =
    totalWeight > 0
      ? (w.freshness * freshness + w.salience * salience + w.confidence * confidence) / totalWeight
      : 0;
  const multiplier = Math.max(
    MIN_BLEND_MULTIPLIER,
    normRelevance + normSignal * 2 - (stale ? w.stalePenalty : 0),
  );

  const evaluation: ConceptRankingEvaluation = {
    freshness,
    salience,
    confidence,
    stale,
    needs_confirmation,
    signalScore,
    multiplier,
  };
  if (verifiedAt !== undefined) {
    evaluation.verified_at = verifiedAt;
  }
  return evaluation;
}

/** Applies the evaluated concept ranking multiplier to a base hybrid RRF score. */
export function blendSearchScore(
  baseScore: number,
  evaluation: Pick<ConceptRankingEvaluation, "multiplier">,
): number {
  return baseScore * evaluation.multiplier;
}

/**
 * Sorts blended search entries by `blendedScore` descending (with `RANK_SCORE_TIE_EPSILON`
 * relative tolerance), breaking ties by `baseScore` descending and then `id` ascending.
 */
export function sortBlendedRanked<T extends BlendedRankedEntry>(entries: readonly T[]): T[] {
  const byBlended = [...entries].sort(
    (a, b) =>
      b.blendedScore - a.blendedScore || b.baseScore - a.baseScore || a.id.localeCompare(b.id),
  );
  const result: T[] = [];
  let i = 0;
  while (i < byBlended.length) {
    const head = byBlended[i] as T;
    let j = i + 1;
    while (
      j < byBlended.length &&
      areBaseScoresTied(head.blendedScore, (byBlended[j] as T).blendedScore)
    ) {
      j++;
    }
    if (j - i === 1) {
      result.push(head);
    } else {
      const group = byBlended.slice(i, j);
      group.sort((a, b) => b.baseScore - a.baseScore || a.id.localeCompare(b.id));
      let k = 0;
      while (k < group.length) {
        const baseHead = group[k] as T;
        let m = k + 1;
        while (
          m < group.length &&
          areBaseScoresTied(baseHead.baseScore, (group[m] as T).baseScore)
        ) {
          m++;
        }
        if (m - k === 1) {
          result.push(baseHead);
        } else {
          const baseGroup = group.slice(k, m);
          baseGroup.sort((a, b) => a.id.localeCompare(b.id));
          result.push(...baseGroup);
        }
        k = m;
      }
    }
    i = j;
  }
  return result;
}
