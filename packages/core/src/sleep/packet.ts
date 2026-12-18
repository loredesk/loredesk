import {
  type AclView,
  type AclVisibility,
  hasReadRestrictions,
  loadCurrentAclVisibility,
} from "../acl/index.js";
import { loadRevisionStateKeysUpTo } from "../concepts/revisions.js";
import { LoredeskError } from "../errors.js";
import { DEFAULT_SALIENCE } from "../graph/graph-service.js";
import {
  encodeScratchRef,
  formatScratchValueText,
  hashScratchValue,
  listAgentScratchForSleep,
  type ScratchScope,
  scratchNoteKey,
} from "../scratch/scratch-service.js";
import {
  escapeLikePattern,
  normalizeText,
  parseQuery,
  pgStemTsQuery,
  trigramsOf,
  wordMatchExpression,
} from "../search/query.js";
import type { SqlValue, Storage } from "../storage/types.js";

/** Default maximum candidates returned per dream packet section. */
export const DEFAULT_MAX_CANDIDATES = 25;
export const MIN_MAX_CANDIDATES = 1;
export const MAX_MAX_CANDIDATES = 200;

/** Minimum rounded similarity (0..1) required to report a near-duplicate pair. */
export const NEAR_DUPLICATE_THRESHOLD = 0.5;
/** Maximum candidate partners fetched per changed concept from each FTS index. */
export const NEAR_DUPLICATE_PARTNER_LIMIT = 20;
/** Maximum changed non-task concepts scanned as near-duplicate seeds (bounds worst-case cost). */
export const NEAR_DUPLICATE_SEED_LIMIT = MAX_MAX_CANDIDATES;
/** Maximum characters of concept body used for full-text term overlap scoring. */
export const NEAR_DUPLICATE_MAX_BODY_CHARS = 2000;
/** Maximum unique title trigrams included in a single FTS5 trigram MATCH query. */
const NEAR_DUPLICATE_MAX_FTS_TRIGRAMS = 24;
/** Weight given to title character-trigram Jaccard when combining with full-text Jaccard. */
export const NEAR_DUPLICATE_TITLE_WEIGHT = 0.5;
/** Weight given to title+description+body word-set Jaccard when combining with title Jaccard. */
export const NEAR_DUPLICATE_TEXT_WEIGHT = 0.5;

/** Minimum cumulative reads for a concept to be considered stale. */
export const STALE_MIN_READS = 3;
/** Age in days without updates before a frequently-read concept is considered stale. */
export const STALE_AGE_DAYS = 30;

/** Strict upper bound on salience for a concept to be considered cold. */
export const COLD_MAX_SALIENCE = 0.3;
/** Age in days without reads and without updates before a low-salience concept is cold. */
export const COLD_AGE_DAYS = 30;

/** Default per-sleep op limit (configurable via --sleep-max-ops). */
export const DEFAULT_SLEEP_MAX_OPS = 200;

/** Maximum scratch promotion candidates included in a dream packet when --sleep-reads-scratch is on. */
export const SCRATCH_CANDIDATE_LIMIT = 25;
/** Maximum characters of formatted scratch value returned in each dream packet candidate preview. */
export const SCRATCH_CANDIDATE_MAX_VALUE_CHARS = 1000;

const MS_PER_DAY = 86_400_000;

export interface CandidateRef {
  id: string;
  type: string;
  title?: string;
  draft: boolean;
  salience: number;
  reads_since_sleep: number;
  updated_at: string;
}

export interface NearDuplicateCandidate {
  a: string;
  b: string;
  a_draft: boolean;
  b_draft: boolean;
  similarity: number;
}

export interface BrokenLinkCandidate {
  src: string;
  dst: string;
  src_draft: boolean;
}

export interface ScratchCandidate {
  ref: string;
  actor: string;
  scope: ScratchScope;
  task_id?: string;
  key: string;
  value: string;
  value_chars: number;
  updated_at: string;
}

export interface DreamPacket {
  changed: CandidateRef[];
  near_duplicates: NearDuplicateCandidate[];
  orphans: CandidateRef[];
  broken_links: BrokenLinkCandidate[];
  hot: CandidateRef[];
  stale: CandidateRef[];
  cold: CandidateRef[];
  /** Present only when the sleep has `reads_scratch = 1`. */
  scratch_candidates?: ScratchCandidate[];
}

export interface ComputeDreamPacketInput {
  storage: Storage;
  since_change: number;
  head_change: number;
  /** Current ISO 8601 UTC timestamp from Clock. */
  now: string;
  /** Per-section candidate limit (default 25, range 1..200). */
  max_candidates?: number;
  /** When true, include opt-in agent/task scratch candidates (default false). */
  reads_scratch?: boolean;
  /** Optional precomputed scratch candidates (avoids duplicate reads in SleepService.begin). */
  precomputed_scratch_candidates?: ScratchCandidate[];
  /** Optional path-prefix ACL view for token-authenticated sleeper calls (D1, D5). */
  acl?: AclView | null;
}

interface CandidateRow {
  id: string;
  type: string;
  title: string | null;
  status: string;
  salience: number;
  reads_since_sleep: number;
  updated_at: string;
}

interface BrokenLinkRow {
  src: string;
  dst: string;
  src_status: string;
}

export interface NearDuplicateDoc {
  id: string;
  title: string | null;
  description: string | null;
  body: string;
  status?: string;
}

/** Binary lexicographical comparison matching SQLite's default ORDER BY id ASC. */
function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toCandidateRef(row: CandidateRow): CandidateRef {
  const ref: CandidateRef = {
    id: row.id,
    type: row.type,
    draft: row.status === "draft",
    salience: row.salience,
    reads_since_sleep: row.reads_since_sleep,
    updated_at: row.updated_at,
  };
  if (row.title !== null) ref.title = row.title;
  return ref;
}

function charTrigrams(normalizedText: string): Set<string> {
  const chars = [...normalizedText];
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= chars.length; i++) {
    grams.add(chars.slice(i, i + 3).join(""));
  }
  return grams;
}

function docWordSet(doc: NearDuplicateDoc): Set<string> {
  const combined = [
    doc.title ?? "",
    doc.description ?? "",
    doc.body.slice(0, NEAR_DUPLICATE_MAX_BODY_CHARS),
  ].join(" ");
  const words = normalizeText(combined)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
  return new Set(words);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes deterministic near-duplicate similarity (0..1, rounded to 3 decimals)
 * by combining title character-trigram Jaccard with title+description+body word-set Jaccard.
 */
export function computeNearDuplicateSimilarity(a: NearDuplicateDoc, b: NearDuplicateDoc): number {
  const normTitleA = a.title ? normalizeText(a.title).replace(/\s+/g, " ").trim() : "";
  const normTitleB = b.title ? normalizeText(b.title).replace(/\s+/g, " ").trim() : "";
  const textSim = jaccard(docWordSet(a), docWordSet(b));

  let raw: number;
  if (normTitleA.length === 0 && normTitleB.length === 0) {
    raw = textSim;
  } else {
    let titleSim: number;
    if (normTitleA.length === 0 || normTitleB.length === 0) {
      titleSim = 0;
    } else {
      const gramsA = charTrigrams(normTitleA);
      const gramsB = charTrigrams(normTitleB);
      if (gramsA.size === 0 && gramsB.size === 0) {
        titleSim = normTitleA === normTitleB ? 1 : 0;
      } else {
        titleSim = jaccard(gramsA, gramsB);
      }
    }
    raw = NEAR_DUPLICATE_TITLE_WEIGHT * titleSim + NEAR_DUPLICATE_TEXT_WEIGHT * textSim;
  }

  return Math.round(raw * 1000) / 1000;
}

function boundedTrigramMatchExpression(terms: readonly string[]): string | undefined {
  const grams = [...new Set(terms.flatMap(trigramsOf))].slice(0, NEAR_DUPLICATE_MAX_FTS_TRIGRAMS);
  return grams.length > 0
    ? grams.map((g) => `"${g.replaceAll('"', '""')}"`).join(" OR ")
    : undefined;
}

async function findNearDuplicatePartners(
  storage: Storage,
  seed: NearDuplicateDoc,
  visibility?: AclVisibility,
): Promise<NearDuplicateDoc[]> {
  const partners = new Map<string, NearDuplicateDoc>();

  if (storage.dialect === "postgres") {
    // 1. Trigram search on title terms catches similar titles, inflections and typos.
    if (seed.title) {
      const titleTerms = parseQuery(seed.title).filter((t) => [...t].length >= 3);
      const grams = [...new Set(titleTerms.flatMap(trigramsOf))].slice(
        0,
        NEAR_DUPLICATE_MAX_FTS_TRIGRAMS,
      );
      if (grams.length > 0) {
        const likeClause = `(${grams.map(() => "f.full_text LIKE ? ESCAPE '\\'").join(" OR ")})`;
        const likeParams: SqlValue[] = grams.map((g) => `%${escapeLikePattern(g)}%`);
        const rankExpr = `(${titleTerms.map(() => "public.word_similarity(?, f.title_text)").join(" + ")})`;
        const triRows = visibility
          ? (
              await storage.all<NearDuplicateDoc>(
                `SELECT c.id, c.title, c.description, c.body, c.status
                 FROM concept_fts f
                 JOIN concepts c ON c.id = f.concept_id
                 WHERE ${likeClause}
                   AND c.id <> ?
                   AND c.status <> 'archived'
                   AND c.type <> 'Task'
                   AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
                 ORDER BY ${rankExpr} DESC, c.id ASC`,
                [...likeParams, seed.id, ...titleTerms],
              )
            )
              .filter((row) => visibility.canReadId(row.id))
              .slice(0, NEAR_DUPLICATE_PARTNER_LIMIT)
          : await storage.all<NearDuplicateDoc>(
              `SELECT c.id, c.title, c.description, c.body, c.status
               FROM concept_fts f
               JOIN concepts c ON c.id = f.concept_id
               WHERE ${likeClause}
                 AND c.id <> ?
                 AND c.status <> 'archived'
                 AND c.type <> 'Task'
                 AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
               ORDER BY ${rankExpr} DESC, c.id ASC
               LIMIT ?`,
              [...likeParams, seed.id, ...titleTerms, NEAR_DUPLICATE_PARTNER_LIMIT],
            );
        for (const row of triRows) {
          partners.set(row.id, row);
        }
      }
    }

    // 2. Word search on title + description + capped body catches overlapping full-text terms.
    const wordTerms = parseQuery(
      [
        seed.title ?? "",
        seed.description ?? "",
        seed.body.slice(0, NEAR_DUPLICATE_MAX_BODY_CHARS),
      ].join(" "),
    );
    const stemQuery = pgStemTsQuery(wordTerms);
    if (stemQuery !== undefined) {
      const wordRows = visibility
        ? (
            await storage.all<NearDuplicateDoc>(
              `SELECT c.id, c.title, c.description, c.body, c.status
               FROM concept_fts f
               JOIN concepts c ON c.id = f.concept_id
               WHERE f.search_tsv @@ to_tsquery('simple', ?)
                 AND c.id <> ?
                 AND c.status <> 'archived'
                 AND c.type <> 'Task'
                 AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
               ORDER BY ts_rank_cd('{0.1,0.3,0.5,1.0}', f.search_tsv, to_tsquery('simple', ?), 1) DESC, c.id ASC`,
              [stemQuery, seed.id, stemQuery],
            )
          )
            .filter((row) => visibility.canReadId(row.id))
            .slice(0, NEAR_DUPLICATE_PARTNER_LIMIT)
        : await storage.all<NearDuplicateDoc>(
            `SELECT c.id, c.title, c.description, c.body, c.status
             FROM concept_fts f
             JOIN concepts c ON c.id = f.concept_id
             WHERE f.search_tsv @@ to_tsquery('simple', ?)
               AND c.id <> ?
               AND c.status <> 'archived'
               AND c.type <> 'Task'
               AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
             ORDER BY ts_rank_cd('{0.1,0.3,0.5,1.0}', f.search_tsv, to_tsquery('simple', ?), 1) DESC, c.id ASC
             LIMIT ?`,
            [stemQuery, seed.id, stemQuery, NEAR_DUPLICATE_PARTNER_LIMIT],
          );
      for (const row of wordRows) {
        if (!partners.has(row.id)) partners.set(row.id, row);
      }
    }

    return [...partners.values()].sort((a, b) => compareId(a.id, b.id));
  }

  // 1. Trigram FTS on title terms catches similar titles, inflections and typos.
  if (seed.title) {
    const titleTerms = parseQuery(seed.title).filter((t) => [...t].length >= 3);
    const triMatch = boundedTrigramMatchExpression(titleTerms);
    if (triMatch !== undefined) {
      const triRows = visibility
        ? (
            await storage.all<NearDuplicateDoc>(
              `SELECT c.id, c.title, c.description, c.body, c.status
               FROM concepts_fts_tri f
               JOIN concept_search cs ON cs.rid = f.rowid
               JOIN concepts c ON c.id = cs.concept_id
               WHERE concepts_fts_tri MATCH ?
                 AND c.id <> ?
                 AND c.status <> 'archived'
                 AND c.type <> 'Task'
                 AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
               ORDER BY bm25(concepts_fts_tri), c.id ASC`,
              [triMatch, seed.id],
            )
          )
            .filter((row) => visibility.canReadId(row.id))
            .slice(0, NEAR_DUPLICATE_PARTNER_LIMIT)
        : await storage.all<NearDuplicateDoc>(
            `SELECT c.id, c.title, c.description, c.body, c.status
             FROM concepts_fts_tri f
             JOIN concept_search cs ON cs.rid = f.rowid
             JOIN concepts c ON c.id = cs.concept_id
             WHERE concepts_fts_tri MATCH ?
               AND c.id <> ?
               AND c.status <> 'archived'
               AND c.type <> 'Task'
               AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
             ORDER BY bm25(concepts_fts_tri), c.id ASC
             LIMIT ?`,
            [triMatch, seed.id, NEAR_DUPLICATE_PARTNER_LIMIT],
          );
      for (const row of triRows) {
        partners.set(row.id, row);
      }
    }
  }

  // 2. Word FTS on title + description + capped body catches overlapping full-text terms.
  const wordTerms = parseQuery(
    [
      seed.title ?? "",
      seed.description ?? "",
      seed.body.slice(0, NEAR_DUPLICATE_MAX_BODY_CHARS),
    ].join(" "),
  );
  const wordMatch = wordMatchExpression(wordTerms);
  if (wordMatch !== undefined) {
    const wordRows = visibility
      ? (
          await storage.all<NearDuplicateDoc>(
            `SELECT c.id, c.title, c.description, c.body, c.status
             FROM concepts_fts f
             JOIN concept_search cs ON cs.rid = f.rowid
             JOIN concepts c ON c.id = cs.concept_id
             WHERE concepts_fts MATCH ?
               AND c.id <> ?
               AND c.status <> 'archived'
               AND c.type <> 'Task'
               AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
             ORDER BY bm25(concepts_fts), c.id ASC`,
            [wordMatch, seed.id],
          )
        )
          .filter((row) => visibility.canReadId(row.id))
          .slice(0, NEAR_DUPLICATE_PARTNER_LIMIT)
      : await storage.all<NearDuplicateDoc>(
          `SELECT c.id, c.title, c.description, c.body, c.status
           FROM concepts_fts f
           JOIN concept_search cs ON cs.rid = f.rowid
           JOIN concepts c ON c.id = cs.concept_id
           WHERE concepts_fts MATCH ?
             AND c.id <> ?
             AND c.status <> 'archived'
             AND c.type <> 'Task'
             AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
           ORDER BY bm25(concepts_fts), c.id ASC
           LIMIT ?`,
          [wordMatch, seed.id, NEAR_DUPLICATE_PARTNER_LIMIT],
        );
    for (const row of wordRows) {
      if (!partners.has(row.id)) partners.set(row.id, row);
    }
  }

  return [...partners.values()].sort((a, b) => compareId(a.id, b.id));
}

function validateMaxCandidates(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CANDIDATES;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_MAX_CANDIDATES ||
    value > MAX_MAX_CANDIDATES
  ) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `max_candidates must be an integer between ${MIN_MAX_CANDIDATES} and ${MAX_MAX_CANDIDATES}`,
      { max_candidates: value },
    );
  }
  return value;
}

interface PromotionRow {
  actor: string;
  scope: ScratchScope;
  task_id: string;
  key: string;
  value_hash: string;
  concept_id: string;
  change_id: number;
  concept_version: number | null;
}

interface IncarnationRevisionRow {
  concept_id: string;
  version: number;
  change_id: number;
  is_tombstone: number;
  kind: string;
  reverts: number | null;
  message: string | null;
}

interface IncarnationOrigin {
  version: number;
  change_id: number;
}

function parseDefaultVersionRevertTarget(
  message: string | null,
  conceptId: string,
): number | undefined {
  if (message === null) return undefined;
  const prefix = `revert ${conceptId}@`;
  if (!message.startsWith(prefix)) return undefined;
  const rawVersion = message.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(rawVersion)) return undefined;
  const version = Number(rawVersion);
  return Number.isSafeInteger(version) ? version : undefined;
}

/**
 * Resolves the originating revision `(version, change_id)` of a concept's current live
 * incarnation by scanning its revisions in ascending version order:
 * - A tombstone (`snapshot IS NULL`) terminates any prior incarnation; the next non-revert
 *   live revision starts a brand-new incarnation rooted at its own version.
 * - Live non-revert edits keep the active incarnation root.
 * - Live `revert` revisions follow the restored revision's incarnation root when unambiguous:
 *   `c-<n>` reverts deterministically resolve `(MIN(version) in reverted change) - 1`;
 *   `<id>@<v>` reverts verify the default `"revert <id>@<v>"` target or fall back to a unique
 *   state-identical earlier incarnation for custom `--log` messages (so revert-of-revert
 *   restores the promoted incarnation while an unrelated human recreation after a sleep revert
 *   starts a new incarnation). When a revert target is ambiguous (state-identical earlier live
 *   revisions belong to multiple incarnations) or cannot be resolved at all (missing target),
 *   the revert starts a distinct new root at its own version instead of inheriting the prior
 *   incarnation, so the promotion is treated as not live and the scratch note is not hidden.
 */
async function resolveConceptIncarnationOrigin(
  storage: Storage,
  conceptId: string,
  revs: readonly IncarnationRevisionRow[],
): Promise<IncarnationOrigin | undefined> {
  const minVersionByChange = new Map<number, number>();
  const revByVersion = new Map<number, IncarnationRevisionRow>();
  let maxVersionTargetRevert: number | undefined;

  for (const rev of revs) {
    if (!minVersionByChange.has(rev.change_id)) {
      minVersionByChange.set(rev.change_id, rev.version);
    }
    revByVersion.set(rev.version, rev);
    if (rev.is_tombstone === 0 && rev.kind === "revert" && rev.reverts === null) {
      maxVersionTargetRevert = rev.version;
    }
  }

  const stateKeys =
    maxVersionTargetRevert !== undefined
      ? await loadRevisionStateKeysUpTo(storage, conceptId, maxVersionTargetRevert)
      : undefined;

  const rootByVersion = new Map<number, number>();
  const rootsByStateKey = new Map<string, Set<number>>();
  let currentRoot: number | undefined;

  for (const rev of revs) {
    if (rev.is_tombstone === 1) {
      currentRoot = undefined;
      continue;
    }

    if (rev.kind === "revert") {
      let resolvedRoot: number | undefined;
      if (rev.reverts !== null) {
        const minV = minVersionByChange.get(rev.reverts);
        if (minV !== undefined && minV > 1) {
          let prevV: number | undefined;
          for (const v of rootByVersion.keys()) {
            if (v < minV && (prevV === undefined || v > prevV)) {
              prevV = v;
            }
          }
          if (prevV !== undefined) {
            resolvedRoot = rootByVersion.get(prevV);
          }
        }
      } else if (stateKeys?.has(rev.version)) {
        const key = stateKeys.get(rev.version) ?? null;
        const parsedTarget = parseDefaultVersionRevertTarget(rev.message, conceptId);
        if (
          parsedTarget !== undefined &&
          parsedTarget < rev.version &&
          rootByVersion.has(parsedTarget) &&
          stateKeys.get(parsedTarget) === key
        ) {
          resolvedRoot = rootByVersion.get(parsedTarget);
        } else if (key !== null) {
          const candidateRoots = rootsByStateKey.get(key);
          if (candidateRoots !== undefined && candidateRoots.size === 1) {
            resolvedRoot = candidateRoots.values().next().value;
          }
        }
      }
      // Ambiguous or unresolvable revert targets start a distinct new root at `rev.version`
      // rather than inheriting the pre-revert incarnation so notes are never hidden on ambiguity.
      currentRoot = resolvedRoot ?? rev.version;
    } else {
      currentRoot = currentRoot ?? rev.version;
    }

    rootByVersion.set(rev.version, currentRoot);
    if (stateKeys?.has(rev.version)) {
      const key = stateKeys.get(rev.version) ?? null;
      if (key !== null) {
        let roots = rootsByStateKey.get(key);
        if (!roots) {
          roots = new Set();
          rootsByStateKey.set(key, roots);
        }
        roots.add(currentRoot);
      }
    }
  }

  if (currentRoot === undefined) return undefined;
  const originRev = revByVersion.get(currentRoot);
  return originRev ? { version: originRev.version, change_id: originRev.change_id } : undefined;
}

/**
 * Returns the set of canonical scratch note keys (`scratchNoteKey`) that currently have a
 * live promotion across any sleep: a `scratch_promotions` row whose `concept_id` is still live
 * in `concepts` and whose current live incarnation originated from that promotion revision
 * (`change_id`, and `concept_version` when recorded).
 */
export async function loadLiveScratchPromotions(storage: Storage): Promise<Set<string>> {
  const promotedRows = await storage.all<PromotionRow>(
    `SELECT sp.actor, sp.scope, sp.task_id, sp.key, sp.value_hash,
            sp.concept_id, sp.change_id, sp.concept_version
     FROM scratch_promotions sp
     JOIN concepts c ON c.id = sp.concept_id`,
  );

  const livePromotions = new Set<string>();
  if (promotedRows.length === 0) return livePromotions;

  const revRows = await storage.all<IncarnationRevisionRow>(
    `SELECT r.concept_id, r.version, r.change_id,
            CASE WHEN r.snapshot IS NULL THEN 1 ELSE 0 END AS is_tombstone,
            ch.kind, ch.reverts, ch.message
     FROM concept_revisions r
     JOIN changes ch ON ch.id = r.change_id
     WHERE r.concept_id IN (
       SELECT DISTINCT sp.concept_id
       FROM scratch_promotions sp
       JOIN concepts c ON c.id = sp.concept_id
     )
     ORDER BY r.concept_id ASC, r.version ASC`,
  );

  const revsByConcept = new Map<string, IncarnationRevisionRow[]>();
  for (const rev of revRows) {
    let list = revsByConcept.get(rev.concept_id);
    if (!list) {
      list = [];
      revsByConcept.set(rev.concept_id, list);
    }
    list.push(rev);
  }

  const originByConcept = new Map<string, IncarnationOrigin>();
  for (const [conceptId, revs] of revsByConcept) {
    const origin = await resolveConceptIncarnationOrigin(storage, conceptId, revs);
    if (origin !== undefined) {
      originByConcept.set(conceptId, origin);
    }
  }

  for (const row of promotedRows) {
    const origin = originByConcept.get(row.concept_id);
    if (
      origin !== undefined &&
      origin.change_id === row.change_id &&
      (row.concept_version === null || origin.version === row.concept_version)
    ) {
      livePromotions.add(scratchNoteKey(row));
    }
  }

  return livePromotions;
}

/**
 * Computes deterministic scratchpad promotion candidates from non-expired `agent:*` scratch
 * entries, excluding entries whose promoted concept is still live in the same incarnation
 * started by that promotion (including revert-of-revert restorations) with an unchanged value hash.
 * Only called when `reads_scratch` is enabled.
 */
export async function loadScratchCandidates(
  storage: Storage,
  now: string,
  limit = SCRATCH_CANDIDATE_LIMIT,
  acl?: AclView | null,
): Promise<ScratchCandidate[]> {
  const effectiveLimit = Math.max(0, Math.min(limit, SCRATCH_CANDIDATE_LIMIT));
  if (effectiveLimit === 0) return [];

  const scratchRows = await listAgentScratchForSleep(storage, now);
  if (scratchRows.length === 0) return [];

  const restrictedAcl = hasReadRestrictions(acl) ? acl : null;
  const visibility = restrictedAcl
    ? await loadCurrentAclVisibility(storage, restrictedAcl)
    : undefined;
  const livePromotions = await loadLiveScratchPromotions(storage);

  const candidates: ScratchCandidate[] = [];
  for (const row of scratchRows) {
    if (
      visibility &&
      row.scope === "task" &&
      row.task_id !== "" &&
      !visibility.canReadId(row.task_id)
    ) {
      continue;
    }
    const valueHash = hashScratchValue(row.value);
    const markerKey = scratchNoteKey({
      actor: row.actor,
      scope: row.scope,
      task_id: row.task_id,
      key: row.key,
      value_hash: valueHash,
    });
    if (livePromotions.has(markerKey)) continue;

    const fullText = formatScratchValueText(row.value);
    const truncated =
      fullText.length > SCRATCH_CANDIDATE_MAX_VALUE_CHARS
        ? fullText.slice(0, SCRATCH_CANDIDATE_MAX_VALUE_CHARS)
        : fullText;
    const candidate: ScratchCandidate = {
      ref: encodeScratchRef({
        actor: row.actor,
        scope: row.scope,
        task_id: row.task_id,
        key: row.key,
        value_hash: valueHash,
      }),
      actor: row.actor,
      scope: row.scope,
      key: row.key,
      value: truncated,
      value_chars: fullText.length,
      updated_at: row.updated_at,
    };
    if (row.scope === "task" && row.task_id !== "") {
      candidate.task_id = row.task_id;
    }
    candidates.push(candidate);
    if (candidates.length >= effectiveLimit) break;
  }

  return candidates;
}

/**
 * Computes the deterministic dream packet for changes in `(since_change, head_change]`.
 * Purely SQL + TypeScript (no LLM calls). Identical DB state and `now` always produce
 * a byte-identical packet.
 *
 * When `acl` has read restrictions (D5), every packet section (`changed`, `near_duplicates`,
 * `orphans`, `broken_links`, `hot`, `stale`, `cold`, `scratch_candidates`) is filtered to
 * readable concepts before applying `max_candidates`, and links from visible concepts to
 * hidden concepts are reported in `broken_links` identically to links to nonexistent concepts.
 */
export async function computeDreamPacket(input: ComputeDreamPacketInput): Promise<DreamPacket> {
  const { storage, since_change: sinceChange, head_change: headChange, now } = input;
  const maxCandidates = validateMaxCandidates(input.max_candidates);
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) {
    throw new LoredeskError("INVALID_ARGUMENT", `Invalid ISO timestamp: '${now}'`, { now });
  }
  const staleCutoff = new Date(nowMs - STALE_AGE_DAYS * MS_PER_DAY).toISOString();
  const coldCutoff = new Date(nowMs - COLD_AGE_DAYS * MS_PER_DAY).toISOString();
  const restrictedAcl = hasReadRestrictions(input.acl) ? input.acl : null;
  const visibility = restrictedAcl
    ? await loadCurrentAclVisibility(storage, restrictedAcl)
    : undefined;

  // 1. changed: non-archived existing concepts & tasks with revisions in (since_change, head_change]
  //    excluding changes of kind 'sleep'.
  const changedRows = visibility
    ? (
        await storage.all<CandidateRow>(
          `SELECT
             c.id,
             c.type,
             c.title,
             c.status,
             COALESCE(cs.salience, ?) AS salience,
             COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
             c.updated_at
           FROM concepts c
           JOIN concept_revisions r ON r.concept_id = c.id
           JOIN changes ch ON ch.id = r.change_id
           LEFT JOIN concept_stats cs ON cs.concept_id = c.id
           WHERE c.status <> 'archived'
             AND r.change_id > ?
             AND r.change_id <= ?
             AND ch.kind <> 'sleep'
           GROUP BY c.id, c.type, c.title, c.status, c.updated_at, cs.salience, cs.reads_since_sleep
           ORDER BY MAX(r.change_id) DESC, c.id ASC`,
          [DEFAULT_SALIENCE, sinceChange, headChange],
        )
      )
        .filter((row) => visibility.canReadId(row.id))
        .slice(0, maxCandidates)
    : await storage.all<CandidateRow>(
        `SELECT
           c.id,
           c.type,
           c.title,
           c.status,
           COALESCE(cs.salience, ?) AS salience,
           COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
           c.updated_at
         FROM concepts c
         JOIN concept_revisions r ON r.concept_id = c.id
         JOIN changes ch ON ch.id = r.change_id
         LEFT JOIN concept_stats cs ON cs.concept_id = c.id
         WHERE c.status <> 'archived'
           AND r.change_id > ?
           AND r.change_id <= ?
           AND ch.kind <> 'sleep'
         GROUP BY c.id, c.type, c.title, c.status, c.updated_at, cs.salience, cs.reads_since_sleep
         ORDER BY MAX(r.change_id) DESC, c.id ASC
         LIMIT ?`,
        [DEFAULT_SALIENCE, sinceChange, headChange, maxCandidates],
      );

  // 2. near_duplicates: bounded to pairs where at least one side is a changed non-task concept.
  //    Seed count is capped independently of maxCandidates so small limits still find top pairs.
  const seedRows = visibility
    ? (
        await storage.all<NearDuplicateDoc>(
          `SELECT c.id, c.title, c.description, c.body, c.status
           FROM concepts c
           JOIN concept_revisions r ON r.concept_id = c.id
           JOIN changes ch ON ch.id = r.change_id
           WHERE c.status <> 'archived'
             AND c.type <> 'Task'
             AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
             AND r.change_id > ?
             AND r.change_id <= ?
             AND ch.kind <> 'sleep'
           GROUP BY c.id, c.title, c.description, c.body, c.status
           ORDER BY MAX(r.change_id) DESC, c.id ASC`,
          [sinceChange, headChange],
        )
      )
        .filter((row) => visibility.canReadId(row.id))
        .slice(0, NEAR_DUPLICATE_SEED_LIMIT)
    : await storage.all<NearDuplicateDoc>(
        `SELECT c.id, c.title, c.description, c.body, c.status
         FROM concepts c
         JOIN concept_revisions r ON r.concept_id = c.id
         JOIN changes ch ON ch.id = r.change_id
         WHERE c.status <> 'archived'
           AND c.type <> 'Task'
           AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
           AND r.change_id > ?
           AND r.change_id <= ?
           AND ch.kind <> 'sleep'
         GROUP BY c.id, c.title, c.description, c.body, c.status
         ORDER BY MAX(r.change_id) DESC, c.id ASC
         LIMIT ?`,
        [sinceChange, headChange, NEAR_DUPLICATE_SEED_LIMIT],
      );

  const pairMap = new Map<string, NearDuplicateCandidate>();
  for (const seed of seedRows) {
    const partners = await findNearDuplicatePartners(storage, seed, visibility);
    for (const partner of partners) {
      const seedFirst = compareId(seed.id, partner.id) < 0;
      const a = seedFirst ? seed.id : partner.id;
      const b = seedFirst ? partner.id : seed.id;
      const aDraft = (seedFirst ? seed.status : partner.status) === "draft";
      const bDraft = (seedFirst ? partner.status : seed.status) === "draft";
      const key = `${a}\0${b}`;
      if (pairMap.has(key)) continue;
      const similarity = computeNearDuplicateSimilarity(seed, partner);
      if (similarity >= NEAR_DUPLICATE_THRESHOLD) {
        pairMap.set(key, { a, b, a_draft: aDraft, b_draft: bDraft, similarity });
      }
    }
  }
  const nearDuplicates = [...pairMap.values()]
    .sort((x, y) => y.similarity - x.similarity || compareId(x.a, y.a) || compareId(x.b, y.b))
    .slice(0, maxCandidates);

  // 3. orphans: non-archived, non-task, non-project concepts with no outbound or visible inbound links.
  let orphanRows: CandidateRow[];
  if (!visibility) {
    orphanRows = await storage.all<CandidateRow>(
      `SELECT
         c.id,
         c.type,
         c.title,
         c.status,
         COALESCE(cs.salience, ?) AS salience,
         COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
         c.updated_at
       FROM concepts c
       LEFT JOIN concept_stats cs ON cs.concept_id = c.id
       WHERE c.status <> 'archived'
         AND c.type <> 'Task'
         AND c.type <> 'Project'
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.concept_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = c.id)
         AND NOT EXISTS (SELECT 1 FROM links l WHERE l.dst = c.id)
       ORDER BY c.id ASC
       LIMIT ?`,
      [DEFAULT_SALIENCE, maxCandidates],
    );
  } else {
    const [candidates, inboundLinks] = await Promise.all([
      storage.all<CandidateRow>(
        `SELECT
           c.id,
           c.type,
           c.title,
           c.status,
           COALESCE(cs.salience, ?) AS salience,
           COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
           c.updated_at
         FROM concepts c
         LEFT JOIN concept_stats cs ON cs.concept_id = c.id
         WHERE c.status <> 'archived'
           AND c.type <> 'Task'
           AND c.type <> 'Project'
           AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.concept_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.concept_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = c.id)
         ORDER BY c.id ASC`,
        [DEFAULT_SALIENCE],
      ),
      storage.all<{ src: string; dst: string }>("SELECT DISTINCT src, dst FROM links"),
    ]);
    const hasVisibleInbound = new Set<string>();
    for (const link of inboundLinks) {
      if (visibility.canReadId(link.src)) {
        hasVisibleInbound.add(link.dst);
      }
    }
    orphanRows = candidates
      .filter((row) => visibility.canReadId(row.id) && !hasVisibleInbound.has(row.id))
      .slice(0, maxCandidates);
  }

  // 4. broken_links: links from visible non-archived concepts whose dst does not exist or is hidden.
  const brokenLinkRows: BrokenLinkRow[] = visibility
    ? (
        await storage.all<BrokenLinkRow & { dst_exists: string | null }>(
          `SELECT DISTINCT l.src, l.dst, src_c.status AS src_status, dst_c.id AS dst_exists
           FROM links l
           JOIN concepts src_c ON src_c.id = l.src
           LEFT JOIN concepts dst_c ON dst_c.id = l.dst
           WHERE src_c.status <> 'archived'
           ORDER BY l.src ASC, l.dst ASC`,
        )
      )
        .filter(
          (row) =>
            visibility.canReadId(row.src) &&
            (row.dst_exists === null || !visibility.canReadId(row.dst)),
        )
        .slice(0, maxCandidates)
    : await storage.all<BrokenLinkRow>(
        `SELECT DISTINCT l.src, l.dst, src_c.status AS src_status
         FROM links l
         JOIN concepts src_c ON src_c.id = l.src
         LEFT JOIN concepts dst_c ON dst_c.id = l.dst
         WHERE src_c.status <> 'archived'
           AND dst_c.id IS NULL
         ORDER BY l.src ASC, l.dst ASC
         LIMIT ?`,
        [maxCandidates],
      );

  // 5. hot: non-archived concepts with reads_since_sleep + visible cited_by_tasks > 0.
  let hotRows: CandidateRow[];
  if (!visibility) {
    hotRows = await storage.all<CandidateRow>(
      `SELECT
         c.id,
         c.type,
         c.title,
         c.status,
         COALESCE(cs.salience, ?) AS salience,
         COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
         c.updated_at
       FROM concepts c
       JOIN concept_stats cs ON cs.concept_id = c.id
       WHERE c.status <> 'archived'
         AND (cs.reads_since_sleep + cs.cited_by_tasks) > 0
       ORDER BY (cs.reads_since_sleep + cs.cited_by_tasks) DESC, c.id ASC
       LIMIT ?`,
      [DEFAULT_SALIENCE, maxCandidates],
    );
  } else {
    const [rawHot, taskLinks] = await Promise.all([
      storage.all<CandidateRow>(
        `SELECT
           c.id,
           c.type,
           c.title,
           c.status,
           COALESCE(cs.salience, ?) AS salience,
           COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
           c.updated_at
         FROM concepts c
         JOIN concept_stats cs ON cs.concept_id = c.id
         WHERE c.status <> 'archived'
           AND (cs.reads_since_sleep + cs.cited_by_tasks) > 0`,
        [DEFAULT_SALIENCE],
      ),
      storage.all<{ src: string; dst: string }>(
        `SELECT DISTINCT l.src, l.dst
         FROM links l
         JOIN tasks t ON t.concept_id = l.src
         WHERE l.src <> l.dst`,
      ),
    ]);
    const visibleCitations = new Map<string, number>();
    for (const link of taskLinks) {
      if (!visibility.canReadId(link.src)) continue;
      visibleCitations.set(link.dst, (visibleCitations.get(link.dst) ?? 0) + 1);
    }
    hotRows = rawHot
      .filter((row) => {
        if (!visibility.canReadId(row.id)) return false;
        return row.reads_since_sleep + (visibleCitations.get(row.id) ?? 0) > 0;
      })
      .sort((a, b) => {
        const scoreA = a.reads_since_sleep + (visibleCitations.get(a.id) ?? 0);
        const scoreB = b.reads_since_sleep + (visibleCitations.get(b.id) ?? 0);
        return scoreB - scoreA || compareId(a.id, b.id);
      })
      .slice(0, maxCandidates);
  }

  // 6. stale: non-archived concepts with reads >= STALE_MIN_READS and updated_at older than STALE_AGE_DAYS.
  const staleRows = visibility
    ? (
        await storage.all<CandidateRow>(
          `SELECT
             c.id,
             c.type,
             c.title,
             c.status,
             COALESCE(cs.salience, ?) AS salience,
             COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
             c.updated_at
           FROM concepts c
           JOIN concept_stats cs ON cs.concept_id = c.id
           WHERE c.status <> 'archived'
             AND cs.reads >= ?
             AND c.updated_at < ?
           ORDER BY cs.reads DESC, c.updated_at ASC, c.id ASC`,
          [DEFAULT_SALIENCE, STALE_MIN_READS, staleCutoff],
        )
      )
        .filter((row) => visibility.canReadId(row.id))
        .slice(0, maxCandidates)
    : await storage.all<CandidateRow>(
        `SELECT
           c.id,
           c.type,
           c.title,
           c.status,
           COALESCE(cs.salience, ?) AS salience,
           COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
           c.updated_at
         FROM concepts c
         JOIN concept_stats cs ON cs.concept_id = c.id
         WHERE c.status <> 'archived'
           AND cs.reads >= ?
           AND c.updated_at < ?
         ORDER BY cs.reads DESC, c.updated_at ASC, c.id ASC
         LIMIT ?`,
        [DEFAULT_SALIENCE, STALE_MIN_READS, staleCutoff, maxCandidates],
      );

  // 7. cold: non-archived concepts with salience < COLD_MAX_SALIENCE, unread (or last_read_at older
  //    than COLD_AGE_DAYS), and updated_at older than COLD_AGE_DAYS.
  const coldRows = visibility
    ? (
        await storage.all<CandidateRow>(
          `SELECT
             c.id,
             c.type,
             c.title,
             c.status,
             COALESCE(cs.salience, ?) AS salience,
             COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
             c.updated_at
           FROM concepts c
           LEFT JOIN concept_stats cs ON cs.concept_id = c.id
           WHERE c.status <> 'archived'
             AND COALESCE(cs.salience, ?) < ?
             AND (cs.last_read_at IS NULL OR cs.last_read_at < ?)
             AND c.updated_at < ?
           ORDER BY COALESCE(cs.salience, ?) ASC, c.id ASC`,
          [
            DEFAULT_SALIENCE,
            DEFAULT_SALIENCE,
            COLD_MAX_SALIENCE,
            coldCutoff,
            coldCutoff,
            DEFAULT_SALIENCE,
          ],
        )
      )
        .filter((row) => visibility.canReadId(row.id))
        .slice(0, maxCandidates)
    : await storage.all<CandidateRow>(
        `SELECT
           c.id,
           c.type,
           c.title,
           c.status,
           COALESCE(cs.salience, ?) AS salience,
           COALESCE(cs.reads_since_sleep, 0) AS reads_since_sleep,
           c.updated_at
         FROM concepts c
         LEFT JOIN concept_stats cs ON cs.concept_id = c.id
         WHERE c.status <> 'archived'
           AND COALESCE(cs.salience, ?) < ?
           AND (cs.last_read_at IS NULL OR cs.last_read_at < ?)
           AND c.updated_at < ?
         ORDER BY COALESCE(cs.salience, ?) ASC, c.id ASC
         LIMIT ?`,
        [
          DEFAULT_SALIENCE,
          DEFAULT_SALIENCE,
          COLD_MAX_SALIENCE,
          coldCutoff,
          coldCutoff,
          DEFAULT_SALIENCE,
          maxCandidates,
        ],
      );

  const packet: DreamPacket = {
    changed: changedRows.map(toCandidateRef),
    near_duplicates: nearDuplicates,
    orphans: orphanRows.map(toCandidateRef),
    broken_links: brokenLinkRows.map((row) => ({
      src: row.src,
      dst: row.dst,
      src_draft: row.src_status === "draft",
    })),
    hot: hotRows.map(toCandidateRef),
    stale: staleRows.map(toCandidateRef),
    cold: coldRows.map(toCandidateRef),
  };

  if (input.reads_scratch === true) {
    packet.scratch_candidates =
      input.precomputed_scratch_candidates ??
      (await loadScratchCandidates(
        storage,
        now,
        Math.min(maxCandidates, SCRATCH_CANDIDATE_LIMIT),
        restrictedAcl,
      ));
  }

  return packet;
}
