import {
  ACL_SQL_MAX_RULES,
  type AclBodyRedactor,
  type AclView,
  aclReadableConceptSql,
  canReadConceptState,
  hasReadRestrictions,
  loadCurrentAclBodyRedactor,
  loadCurrentAclVisibility,
  loadHistoricalAclBodyRedactor,
  type SqlPredicate,
} from "../acl/index.js";
import { type Clock, systemClock } from "../clock.js";
import {
  conceptsAt,
  fallbackPublicConcepts,
  type HistoricalConcept,
  publicConceptsAt,
  resolveAsOf,
} from "../concepts/asof.js";
import type { ConceptStatus } from "../frontmatter.js";
import { type Dialect, jsonArrayContains } from "../storage/dialect.js";
import type { SqlValue, Storage } from "../storage/types.js";
import {
  escapeLikePattern,
  makeSnippet,
  normalizeText,
  parseQuery,
  pgExactTsQuery,
  pgStemTsQuery,
  reciprocalRankFusion,
  stemPrefix,
  TRIGRAM_MIN_COVERAGE,
  trigramCoverage,
  trigramMatchExpression,
  trigramsOf,
  wordMatchExpression,
} from "./query.js";
import { DEFAULT_RANK_SALIENCE, type RankedEntry, rankBoost, sortRanked } from "./ranking.js";

export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;
/** Candidates each retriever contributes to the fusion. */
const CANDIDATES = 100;
/** Chunk size for SQL `IN (...)` lookups so normal fused candidate sets run in a single query. */
const SIGNAL_QUERY_CHUNK_SIZE = 500;
/** Title and description weigh more than body (id, title, description, tags, body). */
const FIELD_WEIGHTS = [2, 10, 5, 3, 1] as const;
const BM25_WEIGHTS = FIELD_WEIGHTS.join(", ");
/** PostgreSQL `concept_fts` text columns aligned with `FIELD_WEIGHTS`. */
const PG_TRIGRAM_COLUMNS = [
  "f.id_text",
  "f.title_text",
  "f.description_text",
  "f.tags_text",
  "f.body_text",
] as const;
/** PostgreSQL `ts_rank_cd` weights `{D, C, B, A}` matching `body(1) : tags/id(3) : description(5) : title(10)`. */
const PG_TS_RANK_WEIGHTS = "{0.1,0.3,0.5,1.0}";

/** README `search` input, plus as_of. */
export interface SearchInput {
  query: string;
  type?: string;
  tags?: string[];
  under?: string;
  include_drafts?: boolean;
  limit?: number;
  /** Change id (c-193), tag name or ISO date. */
  as_of?: string;
}

export interface SearchHit {
  id: string;
  type: string;
  title?: string;
  description?: string;
  snippet: string;
  score: number;
}

export interface SearchResult {
  hits: SearchHit[];
}

export interface SearchFilters {
  statuses: ConceptStatus[];
  type?: string;
  tags: string[];
  under?: string;
}

export interface RetrievalRequest {
  query: string;
  /** Normalised query terms. */
  terms: string[];
  filters: SearchFilters;
  limit: number;
  /** Optional portable SQL ACL predicate for alias `c.id`, applied before `LIMIT`. */
  aclSql?: SqlPredicate;
  /** Optional ACL visibility filter applied before top-k truncation (for non-SQL retrievers). */
  isVisible?: (id: string) => boolean;
}

/**
 * One ranked candidate list for the fusion. v0.2 adds a vector retriever here
 * without touching callers.
 */
export interface Retriever {
  readonly name: string;
  /** Concept ids, best first. */
  retrieve(request: RetrievalRequest): Promise<string[]>;
}

interface Doc {
  id: string;
  type: string;
  title: string | null;
  description: string | null;
  tags: string;
  body: string;
  status: ConceptStatus;
}

export function filterSql(
  dialect: Dialect,
  filters: SearchFilters,
): { sql: string; params: SqlValue[] } {
  const clauses = [`c.status IN (${filters.statuses.map(() => "?").join(", ")})`];
  const params: SqlValue[] = [...filters.statuses];
  if (filters.type !== undefined) {
    clauses.push("c.type = ?");
    params.push(filters.type);
  }
  for (const tag of filters.tags) {
    clauses.push(jsonArrayContains(dialect, "c.tags", "?"));
    params.push(tag);
  }
  if (filters.under !== undefined) {
    clauses.push("(c.id = ? OR substr(c.id, 1, ?) = ?)");
    params.push(filters.under, filters.under.length + 1, `${filters.under}/`);
  }
  return { sql: clauses.join(" AND "), params };
}

function matchesFilters(
  doc: { id: string; type: string; tags: string[]; status: ConceptStatus },
  f: SearchFilters,
): boolean {
  return (
    f.statuses.includes(doc.status) &&
    (f.type === undefined || doc.type === f.type) &&
    f.tags.every((t) => doc.tags.includes(t)) &&
    (f.under === undefined || doc.id === f.under || doc.id.startsWith(`${f.under}/`))
  );
}

function docText(doc: {
  id: string;
  title?: string | null;
  description?: string | null;
  tags: string[];
  body: string;
}): string[] {
  return [doc.id, doc.title ?? "", doc.description ?? "", doc.tags.join(" "), doc.body].map(
    normalizeText,
  );
}

function pgTrigramRankExpr(terms: readonly string[]): { sql: string; params: SqlValue[] } {
  const parts: string[] = [];
  const params: SqlValue[] = [];
  for (const term of terms) {
    const fieldExprs = PG_TRIGRAM_COLUMNS.map((col, idx) => {
      params.push(term);
      // Subtract 0.2 floor to discard pg_trgm single-letter leading-space padding coincidences
      // (e.g. `"approval"` vs `"alpha"` = 1/9) while keeping 3-char interior matches (>= 0.25).
      return `${FIELD_WEIGHTS[idx]} * GREATEST(public.word_similarity(?, ${col}) - 0.2, 0)`;
    });
    parts.push(`(${fieldExprs.join(" + ")})`);
  }
  // Logarithmic document-length normalization mirrors `ts_rank_cd(..., 1)` and SQLite FTS5 BM25
  // so focused shorter documents rank ahead of longer documents with equal trigram similarity.
  return { sql: `(${parts.join(" + ")}) / (1.0 + ln(1.0 + length(f.full_text)))`, params };
}

/** Whole-word index (unicode61 / PostgreSQL `simple` tsvector, diacritics removed) with stem prefixes for inflection. */
export function ftsWordRetriever(storage: Storage): Retriever {
  return {
    name: "fts-word",
    async retrieve({ terms, filters, limit, aclSql, isVisible }) {
      if (storage.dialect === "postgres") {
        const exactQuery = pgExactTsQuery(terms);
        const stemQuery = pgStemTsQuery(terms);
        if (exactQuery === undefined || stemQuery === undefined) return [];
        const where = filterSql(storage.dialect, filters);
        const orderBy = `(
          ts_rank_cd('${PG_TS_RANK_WEIGHTS}', f.search_tsv, to_tsquery('simple', ?), 1)
          + ts_rank_cd('${PG_TS_RANK_WEIGHTS}', f.search_tsv, to_tsquery('simple', ?), 1)
        ) DESC, c.id ASC`;
        if (isVisible && !aclSql) {
          const rows = await storage.all<{ id: string }>(
            `SELECT c.id FROM concept_fts f
             JOIN concepts c ON c.id = f.concept_id
             WHERE f.search_tsv @@ to_tsquery('simple', ?) AND ${where.sql}
             ORDER BY ${orderBy}`,
            [stemQuery, ...where.params, exactQuery, stemQuery],
          );
          const out: string[] = [];
          for (const row of rows) {
            if (!isVisible(row.id)) continue;
            out.push(row.id);
            if (out.length >= limit) break;
          }
          return out;
        }
        const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
        const params: SqlValue[] = [
          stemQuery,
          ...where.params,
          ...(aclSql ? aclSql.params : []),
          exactQuery,
          stemQuery,
          limit,
        ];
        const rows = await storage.all<{ id: string }>(
          `SELECT c.id FROM concept_fts f
           JOIN concepts c ON c.id = f.concept_id
           WHERE f.search_tsv @@ to_tsquery('simple', ?) AND ${where.sql}${aclClause}
           ORDER BY ${orderBy} LIMIT ?`,
          params,
        );
        const ids = rows.map((r) => r.id);
        return isVisible ? ids.filter((id) => isVisible(id)) : ids;
      }
      const match = wordMatchExpression(terms);
      if (match === undefined) return [];
      const where = filterSql(storage.dialect, filters);
      if (isVisible && !aclSql) {
        const rows = await storage.all<{ id: string }>(
          `SELECT c.id FROM concepts_fts f
           JOIN concept_search cs ON cs.rid = f.rowid
           JOIN concepts c ON c.id = cs.concept_id
           WHERE concepts_fts MATCH ? AND ${where.sql}
           ORDER BY bm25(concepts_fts, ${BM25_WEIGHTS}), c.id`,
          [match, ...where.params],
        );
        const out: string[] = [];
        for (const row of rows) {
          if (!isVisible(row.id)) continue;
          out.push(row.id);
          if (out.length >= limit) break;
        }
        return out;
      }
      const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
      const params: SqlValue[] = [match, ...where.params, ...(aclSql ? aclSql.params : []), limit];
      const rows = await storage.all<{ id: string }>(
        `SELECT c.id FROM concepts_fts f
         JOIN concept_search cs ON cs.rid = f.rowid
         JOIN concepts c ON c.id = cs.concept_id
         WHERE concepts_fts MATCH ? AND ${where.sql}${aclClause}
         ORDER BY bm25(concepts_fts, ${BM25_WEIGHTS}), c.id LIMIT ?`,
        params,
      );
      const ids = rows.map((r) => r.id);
      return isVisible ? ids.filter((id) => isVisible(id)) : ids;
    },
  };
}

/** Trigram index for partial words and typos; weak matches are dropped. */
export function ftsTrigramRetriever(storage: Storage): Retriever {
  return {
    name: "fts-trigram",
    async retrieve({ terms, filters, limit, aclSql, isVisible }) {
      const long = terms.filter((t) => [...t].length >= 3);
      if (storage.dialect === "postgres") {
        const grams = [...new Set(long.flatMap(trigramsOf))];
        if (grams.length === 0) return [];
        const where = filterSql(storage.dialect, filters);
        const likeClause = `(${grams.map(() => "f.full_text LIKE ? ESCAPE '\\'").join(" OR ")})`;
        const likeParams: SqlValue[] = grams.map((g) => `%${escapeLikePattern(g)}%`);
        const rank = pgTrigramRankExpr(long);
        const orderBy = `${rank.sql} DESC, c.id ASC`;
        if (isVisible && !aclSql) {
          const rows = await storage.all<{ id: string; full_text: string }>(
            `SELECT c.id, f.full_text FROM concept_fts f
             JOIN concepts c ON c.id = f.concept_id
             WHERE ${likeClause} AND ${where.sql}
             ORDER BY ${orderBy}`,
            [...likeParams, ...where.params, ...rank.params],
          );
          const out: string[] = [];
          let visibleScanned = 0;
          const scanCap = limit * 2;
          for (const row of rows) {
            if (!isVisible(row.id)) continue;
            visibleScanned++;
            if (trigramCoverage(long, row.full_text) >= TRIGRAM_MIN_COVERAGE) {
              out.push(row.id);
              if (out.length >= limit) break;
            }
            if (visibleScanned >= scanCap) break;
          }
          return out;
        }
        const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
        const rows = await storage.all<{ id: string; full_text: string }>(
          `SELECT c.id, f.full_text FROM concept_fts f
           JOIN concepts c ON c.id = f.concept_id
           WHERE ${likeClause} AND ${where.sql}${aclClause}
           ORDER BY ${orderBy} LIMIT ?`,
          [
            ...likeParams,
            ...where.params,
            ...(aclSql ? aclSql.params : []),
            ...rank.params,
            limit * 2,
          ],
        );
        return rows
          .filter((row) => {
            if (isVisible && !isVisible(row.id)) return false;
            return trigramCoverage(long, row.full_text) >= TRIGRAM_MIN_COVERAGE;
          })
          .slice(0, limit)
          .map((r) => r.id);
      }
      const match = trigramMatchExpression(long);
      if (match === undefined) return [];
      const where = filterSql(storage.dialect, filters);
      if (isVisible && !aclSql) {
        const rows = await storage.all<Doc>(
          `SELECT c.id, c.title, c.description, c.tags, c.body FROM concepts_fts_tri f
           JOIN concept_search cs ON cs.rid = f.rowid
           JOIN concepts c ON c.id = cs.concept_id
           WHERE concepts_fts_tri MATCH ? AND ${where.sql}
           ORDER BY bm25(concepts_fts_tri, ${BM25_WEIGHTS}), c.id`,
          [match, ...where.params],
        );
        const out: string[] = [];
        let visibleScanned = 0;
        const scanCap = limit * 2;
        for (const row of rows) {
          if (!isVisible(row.id)) continue;
          visibleScanned++;
          const text = docText({ ...row, tags: JSON.parse(row.tags) as string[] }).join("\n");
          if (trigramCoverage(long, text) >= TRIGRAM_MIN_COVERAGE) {
            out.push(row.id);
            if (out.length >= limit) break;
          }
          if (visibleScanned >= scanCap) break;
        }
        return out;
      }
      const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
      const params: SqlValue[] = [
        match,
        ...where.params,
        ...(aclSql ? aclSql.params : []),
        limit * 2,
      ];
      const rows = await storage.all<Doc>(
        `SELECT c.id, c.title, c.description, c.tags, c.body FROM concepts_fts_tri f
         JOIN concept_search cs ON cs.rid = f.rowid
         JOIN concepts c ON c.id = cs.concept_id
         WHERE concepts_fts_tri MATCH ? AND ${where.sql}${aclClause}
         ORDER BY bm25(concepts_fts_tri, ${BM25_WEIGHTS}), c.id LIMIT ?`,
        params,
      );
      return rows
        .filter((row) => {
          if (isVisible && !isVisible(row.id)) return false;
          const text = docText({ ...row, tags: JSON.parse(row.tags) as string[] }).join("\n");
          return trigramCoverage(long, text) >= TRIGRAM_MIN_COVERAGE;
        })
        .slice(0, limit)
        .map((r) => r.id);
    },
  };
}

/**
 * The same two retrievers over concepts held in memory, for search `as_of` a
 * past state (the FTS indexes only cover the current state).
 */
export function memoryRetrievers(concepts: readonly HistoricalConcept[]): Retriever[] {
  const docs = concepts.map((c) => ({
    id: c.id,
    type: c.state.type,
    tags: c.state.tags,
    status: c.state.status,
    fields: docText({
      id: c.id,
      title: c.state.title ?? null,
      description: c.state.description ?? null,
      tags: c.state.tags,
      body: c.state.body,
    }),
  }));
  const rank = (scored: { id: string; score: number }[], limit: number) =>
    scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((s) => s.id);
  return [
    {
      name: "memory-word",
      async retrieve({ terms, filters, limit }) {
        const scored = docs
          .filter((d) => matchesFilters(d, filters))
          .map((d) => {
            let score = 0;
            d.fields.forEach((field, i) => {
              const tokens = field.split(/[^\p{L}\p{N}]+/u);
              for (const term of terms) {
                const stem = stemPrefix(term);
                for (const token of tokens) {
                  if (token === term) score += 2 * (FIELD_WEIGHTS[i] ?? 1);
                  else if (stem !== undefined && token.startsWith(stem))
                    score += FIELD_WEIGHTS[i] ?? 1;
                }
              }
            });
            return { id: d.id, score };
          });
        return rank(scored, limit);
      },
    },
    {
      name: "memory-trigram",
      async retrieve({ terms, filters, limit }) {
        const long = terms.filter((t) => [...t].length >= 3);
        if (long.length === 0) return [];
        const scored = docs
          .filter((d) => matchesFilters(d, filters))
          .map((d) => {
            if (trigramCoverage(long, d.fields.join("\n")) < TRIGRAM_MIN_COVERAGE)
              return { id: d.id, score: 0 };
            const score = d.fields.reduce(
              (sum, field, i) => sum + trigramCoverage(long, field) * (FIELD_WEIGHTS[i] ?? 1),
              0,
            );
            return { id: d.id, score };
          });
        return rank(scored, limit);
      },
    },
  ];
}

export interface SearchDocSnapshot {
  type: string;
  title?: string;
  description?: string;
  tags: string[];
  body: string;
}

export interface SearchOptions {
  excludeDrafts?: boolean;
  /**
   * Optional per-doc sanitizer applied before post-redaction match verification and
   * snippet generation (used by `PublicReadService` to strip draft references).
   */
  sanitizeDoc?: (id: string, doc: SearchDocSnapshot) => SearchDocSnapshot;
  /**
   * Apply salience × recency × usage tie-breaker between equal base RRF scores (default `true`).
   * Always ignored for `as_of` searches, which use neutral ordering (`boost = 1.0`).
   */
  applyRankingBoost?: boolean;
  /** Optional ACL view; when present with read restrictions, hidden concepts are excluded before top-k. */
  acl?: AclView | null;
}

interface RankingSignalRow {
  id: string;
  updated_at: string;
  salience: number | null;
  reads: number | null;
  last_read_at: string | null;
}

function docMatchesTerms(id: string, doc: SearchDocSnapshot, terms: readonly string[]): boolean {
  const fields = docText({
    id,
    title: doc.title ?? null,
    description: doc.description ?? null,
    tags: doc.tags,
    body: doc.body,
  });
  for (const field of fields) {
    const tokens = field.split(/[^\p{L}\p{N}]+/u);
    for (const term of terms) {
      const stem = stemPrefix(term);
      for (const token of tokens) {
        if (token === term) return true;
        if (stem !== undefined && token.startsWith(stem)) return true;
      }
    }
  }
  const long = terms.filter((t) => [...t].length >= 3);
  if (long.length > 0 && trigramCoverage(long, fields.join("\n")) >= TRIGRAM_MIN_COVERAGE) {
    return true;
  }
  return false;
}

/**
 * Lexical search over two indexes (whole words and trigrams) fused with
 * Reciprocal Rank Fusion, using salience × recency × usage strictly as a
 * tie-breaker among equal base RRF scores. Read-only, so it is not part of ChangeService.
 */
export class SearchService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #retrievers: Retriever[];

  constructor(options: { storage: Storage; clock?: Clock; extraRetrievers?: Retriever[] }) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? systemClock;
    this.#retrievers = [
      ftsWordRetriever(options.storage),
      ftsTrigramRetriever(options.storage),
      ...(options.extraRetrievers ?? []),
    ];
  }

  async search(input: SearchInput, options: SearchOptions = {}): Promise<SearchResult> {
    const excludeDrafts = options.excludeDrafts ?? false;
    const sanitizeDoc = options.sanitizeDoc;
    const applyRankingBoost = options.applyRankingBoost ?? true;
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    const terms = parseQuery(input.query);
    if (terms.length === 0) return { hits: [] };
    const limit = Math.min(
      Math.max(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), 1),
      MAX_SEARCH_LIMIT,
    );
    // ASSUMPTION: archived concepts never appear in search; include_drafts adds drafts
    // (ignored when excludeDrafts is set for anonymous public-read callers).
    const includeDrafts = excludeDrafts ? false : (input.include_drafts ?? false);
    const filters: SearchFilters = {
      statuses: includeDrafts ? ["published", "draft"] : ["published"],
      tags: input.tags ?? [],
    };
    if (input.type !== undefined) filters.type = input.type;
    // ASSUMPTION: under matches the concept with that id and everything below it.
    if (input.under !== undefined) filters.under = input.under.replace(/\/+$/, "");
    const request: RetrievalRequest = { query: input.query, terms, filters, limit: CANDIDATES };

    let retrievers = this.#retrievers;
    let lookup: (ids: string[]) => Promise<Map<string, SearchDocSnapshot>>;
    let fallbackUpdatedAt: Map<string, string> | undefined;
    let isVisible: ((id: string) => boolean) | undefined;
    let aclBodyRedactor: AclBodyRedactor | undefined;
    if (input.as_of !== undefined) {
      const changeId = await resolveAsOf(this.#storage, input.as_of);
      const rawPast = excludeDrafts
        ? await publicConceptsAt(this.#storage, changeId)
        : await conceptsAt(this.#storage, changeId);
      const past = acl ? rawPast.filter((c) => canReadConceptState(acl, c.id, c.state)) : rawPast;
      if (!sanitizeDoc && acl) {
        aclBodyRedactor = await loadHistoricalAclBodyRedactor(
          this.#storage,
          acl,
          rawPast,
          changeId,
        );
      }
      retrievers = memoryRetrievers(past);
      const byId = new Map(past.map((c) => [c.id, c.state]));
      lookup = async () => byId;
    } else {
      if (acl) {
        const visibility = await loadCurrentAclVisibility(this.#storage, acl);
        isVisible = visibility.canReadId;
        if (acl.rules.length <= ACL_SQL_MAX_RULES) {
          request.aclSql = aclReadableConceptSql(acl, "c.id");
        }
        request.isVisible = isVisible;
        if (!sanitizeDoc) {
          aclBodyRedactor = await loadCurrentAclBodyRedactor(this.#storage, acl, visibility);
        }
      }
      if (excludeDrafts) {
        const rawFallbacks = (await fallbackPublicConcepts(this.#storage)).filter(
          (c) => c.state.status === "published",
        );
        const fallbacks = acl
          ? rawFallbacks.filter((c) => canReadConceptState(acl, c.id, c.state))
          : rawFallbacks;
        if (fallbacks.length > 0) {
          retrievers = [...this.#retrievers, ...memoryRetrievers(fallbacks)];
          const fallbackById = new Map(fallbacks.map((c) => [c.id, c.state]));
          if (isVisible) {
            // Visible published fallbacks already passed `canReadConceptState` on their
            // exposed revision (even if a pending draft moved a task into a hidden project).
            const baseVisible = isVisible;
            isVisible = (id) => fallbackById.has(id) || baseVisible(id);
          }
          fallbackUpdatedAt = new Map(fallbacks.map((c) => [c.id, c.at]));
          lookup = async (ids) => {
            const currentIds = ids.filter((id) => !fallbackById.has(id));
            const map = await this.#currentDocs(currentIds);
            for (const id of ids) {
              const fb = fallbackById.get(id);
              if (fb) map.set(id, fb);
            }
            return map;
          };
        } else {
          lookup = (ids) => this.#currentDocs(ids);
        }
      } else {
        lookup = (ids) => this.#currentDocs(ids);
      }
    }

    const rawLists = await Promise.all(retrievers.map((r) => r.retrieve(request)));
    const lists = isVisible ? rawLists.map((list) => list.filter((id) => isVisible(id))) : rawLists;
    const fusedMap = reciprocalRankFusion(lists);
    let rankedEntries: RankedEntry[];
    // Historical `as_of` searches use neutral boost (1.0) because `concept_stats` are not versioned.
    if (input.as_of === undefined && applyRankingBoost && fusedMap.size > 0) {
      const now = this.#clock.now();
      const signalIds = fallbackUpdatedAt
        ? [...fusedMap.keys()].filter((id) => !fallbackUpdatedAt.has(id))
        : [...fusedMap.keys()];
      const signals = await this.#loadRankingSignals(signalIds);
      rankedEntries = [...fusedMap.entries()].map(([id, baseScore]) => {
        const fallbackAt = fallbackUpdatedAt?.get(id);
        if (fallbackAt !== undefined) {
          // Public-read fallback concepts (live revision is a draft) never read current
          // `concept_stats`: private draft reads and unversioned salience must not shift
          // public order. Use neutral salience (0.5), neutral usage (reads 0, no last_read_at),
          // and recency from the published revision's timestamp (`fallbackAt`).
          return {
            id,
            baseScore,
            boost: rankBoost({
              salience: DEFAULT_RANK_SALIENCE,
              reads: 0,
              lastReadAt: null,
              updatedAt: fallbackAt,
              now,
            }),
          };
        }
        const signal = signals.get(id);
        return {
          id,
          baseScore,
          boost: rankBoost({
            salience: signal?.salience ?? null,
            reads: signal?.reads ?? null,
            lastReadAt: signal?.last_read_at ?? null,
            updatedAt: signal?.updated_at ?? null,
            now,
          }),
        };
      });
    } else {
      rankedEntries = [...fusedMap.entries()].map(([id, baseScore]) => ({
        id,
        baseScore,
        boost: 1,
      }));
    }
    const allFused = sortRanked(rankedEntries);
    const candidates = sanitizeDoc || aclBodyRedactor ? allFused : allFused.slice(0, limit);
    const docs = await lookup(candidates.map((entry) => entry.id));
    const hits: SearchHit[] = [];
    for (const { id, baseScore } of candidates) {
      if (hits.length >= limit) break;
      const rawDoc = docs.get(id);
      if (!rawDoc) continue;
      let doc = rawDoc;
      if (sanitizeDoc) {
        doc = sanitizeDoc(id, rawDoc);
        const tagsChanged =
          doc.tags.length !== rawDoc.tags.length ||
          doc.tags.some((t, idx) => t !== rawDoc.tags[idx]);
        if (
          doc.body !== rawDoc.body ||
          doc.title !== rawDoc.title ||
          doc.description !== rawDoc.description ||
          tagsChanged
        ) {
          if (!docMatchesTerms(id, doc, terms)) continue;
        }
      } else if (aclBodyRedactor?.isReadOnlyLive(id)) {
        const redactedBody = aclBodyRedactor.redactBody(rawDoc.body, id);
        const redactedTitle =
          rawDoc.title !== undefined ? aclBodyRedactor.redactText(rawDoc.title) : undefined;
        const redactedDescription =
          rawDoc.description !== undefined
            ? aclBodyRedactor.redactText(rawDoc.description)
            : undefined;
        if (
          redactedBody !== rawDoc.body ||
          redactedTitle !== rawDoc.title ||
          redactedDescription !== rawDoc.description
        ) {
          doc = { ...rawDoc, body: redactedBody };
          if (redactedTitle !== undefined) doc.title = redactedTitle;
          if (redactedDescription !== undefined) doc.description = redactedDescription;
          if (!docMatchesTerms(id, doc, terms)) continue;
        }
      }
      const hit: SearchHit = {
        id,
        type: doc.type,
        snippet: makeSnippet(terms, doc.body, doc.description),
        score: Math.round(baseScore * 1e6) / 1e6,
      };
      if (doc.title !== undefined) hit.title = doc.title;
      if (doc.description !== undefined) hit.description = doc.description;
      hits.push(hit);
    }
    return { hits };
  }

  async #loadRankingSignals(ids: readonly string[]): Promise<Map<string, RankingSignalRow>> {
    const out = new Map<string, RankingSignalRow>();
    if (ids.length === 0) return out;
    for (let i = 0; i < ids.length; i += SIGNAL_QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SIGNAL_QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = await this.#storage.all<RankingSignalRow>(
        `SELECT c.id, c.updated_at, s.salience, s.reads, s.last_read_at
         FROM concepts c
         LEFT JOIN concept_stats s ON s.concept_id = c.id
         WHERE c.id IN (${placeholders})`,
        chunk,
      );
      for (const row of rows) {
        out.set(row.id, row);
      }
    }
    return out;
  }

  async #currentDocs(ids: string[]): Promise<Map<string, SearchDocSnapshot>> {
    const out = new Map<string, SearchDocSnapshot>();
    if (ids.length === 0) return out;
    const rows = await this.#storage.all<Doc>(
      `SELECT id, type, title, description, tags, body FROM concepts WHERE id IN (${ids.map(() => "?").join(", ")})`,
      ids,
    );
    for (const row of rows) {
      const doc: SearchDocSnapshot = {
        type: row.type,
        tags: JSON.parse(row.tags) as string[],
        body: row.body,
      };
      if (row.title !== null) doc.title = row.title;
      if (row.description !== null) doc.description = row.description;
      out.set(row.id, doc);
    }
    return out;
  }
}
