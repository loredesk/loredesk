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
import type { PaginatedSearchHit, PaginatedSearchOutput, SearchSort } from "../contracts/rest.js";
import { LoredeskError } from "../errors.js";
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
import {
  type BlendedRankedEntry,
  blendSearchScore,
  type ConceptRankingEvaluation,
  DEFAULT_RANK_SALIENCE,
  evaluateConceptRanking,
  type PartialRankingWeights,
  sortBlendedRanked,
} from "./ranking.js";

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

export interface PaginatedSearchInput extends SearchInput {
  status?: ConceptStatus;
  sort?: SearchSort;
  offset?: number;
}

export interface SearchHit {
  id: string;
  type: string;
  title?: string;
  description?: string;
  snippet: string;
  score: number;
  stale?: boolean;
  needs_confirmation?: boolean;
  verified_at?: string;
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
  /** When true, lexical retrievers return all matching visible ids without top-k truncation. */
  unbounded?: boolean;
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
    async retrieve({ terms, filters, limit, unbounded, aclSql, isVisible }) {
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
            if (!unbounded && out.length >= limit) break;
          }
          return out;
        }
        const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
        const limitClause = unbounded ? "" : " LIMIT ?";
        const params: SqlValue[] = [
          stemQuery,
          ...where.params,
          ...(aclSql ? aclSql.params : []),
          exactQuery,
          stemQuery,
          ...(unbounded ? [] : [limit]),
        ];
        const rows = await storage.all<{ id: string }>(
          `SELECT c.id FROM concept_fts f
           JOIN concepts c ON c.id = f.concept_id
           WHERE f.search_tsv @@ to_tsquery('simple', ?) AND ${where.sql}${aclClause}
           ORDER BY ${orderBy}${limitClause}`,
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
          if (!unbounded && out.length >= limit) break;
        }
        return out;
      }
      const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
      const limitClause = unbounded ? "" : " LIMIT ?";
      const params: SqlValue[] = [
        match,
        ...where.params,
        ...(aclSql ? aclSql.params : []),
        ...(unbounded ? [] : [limit]),
      ];
      const rows = await storage.all<{ id: string }>(
        `SELECT c.id FROM concepts_fts f
         JOIN concept_search cs ON cs.rid = f.rowid
         JOIN concepts c ON c.id = cs.concept_id
         WHERE concepts_fts MATCH ? AND ${where.sql}${aclClause}
         ORDER BY bm25(concepts_fts, ${BM25_WEIGHTS}), c.id${limitClause}`,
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
    async retrieve({ terms, filters, limit, unbounded, aclSql, isVisible }) {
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
              if (!unbounded && out.length >= limit) break;
            }
            if (!unbounded && visibleScanned >= scanCap) break;
          }
          return out;
        }
        const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
        const limitClause = unbounded ? "" : " LIMIT ?";
        const rows = await storage.all<{ id: string; full_text: string }>(
          `SELECT c.id, f.full_text FROM concept_fts f
           JOIN concepts c ON c.id = f.concept_id
           WHERE ${likeClause} AND ${where.sql}${aclClause}
           ORDER BY ${orderBy}${limitClause}`,
          [
            ...likeParams,
            ...where.params,
            ...(aclSql ? aclSql.params : []),
            ...rank.params,
            ...(unbounded ? [] : [limit * 2]),
          ],
        );
        const matched = rows
          .filter((row) => {
            if (isVisible && !isVisible(row.id)) return false;
            return trigramCoverage(long, row.full_text) >= TRIGRAM_MIN_COVERAGE;
          })
          .map((r) => r.id);
        return unbounded ? matched : matched.slice(0, limit);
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
            if (!unbounded && out.length >= limit) break;
          }
          if (!unbounded && visibleScanned >= scanCap) break;
        }
        return out;
      }
      const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
      const limitClause = unbounded ? "" : " LIMIT ?";
      const params: SqlValue[] = [
        match,
        ...where.params,
        ...(aclSql ? aclSql.params : []),
        ...(unbounded ? [] : [limit * 2]),
      ];
      const rows = await storage.all<Doc>(
        `SELECT c.id, c.title, c.description, c.tags, c.body FROM concepts_fts_tri f
         JOIN concept_search cs ON cs.rid = f.rowid
         JOIN concepts c ON c.id = cs.concept_id
         WHERE concepts_fts_tri MATCH ? AND ${where.sql}${aclClause}
         ORDER BY bm25(concepts_fts_tri, ${BM25_WEIGHTS}), c.id${limitClause}`,
        params,
      );
      const matched = rows
        .filter((row) => {
          if (isVisible && !isVisible(row.id)) return false;
          const text = docText({ ...row, tags: JSON.parse(row.tags) as string[] }).join("\n");
          return trigramCoverage(long, text) >= TRIGRAM_MIN_COVERAGE;
        })
        .map((r) => r.id);
      return unbounded ? matched : matched.slice(0, limit);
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
  const rank = (scored: { id: string; score: number }[], limit: number, unbounded?: boolean) => {
    const sorted = scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return (unbounded ? sorted : sorted.slice(0, limit)).map((s) => s.id);
  };
  return [
    {
      name: "memory-word",
      async retrieve({ terms, filters, limit, unbounded }) {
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
        return rank(scored, limit, unbounded);
      },
    },
    {
      name: "memory-trigram",
      async retrieve({ terms, filters, limit, unbounded }) {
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
        return rank(scored, limit, unbounded);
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
   * Apply blended freshness, salience, confidence, and staleness ranking (default `true`).
   * Always ignored for `as_of` searches, which use neutral base RRF ordering.
   */
  applyRankingBoost?: boolean;
  /** Optional per-query ranking weight overrides (merged over service defaults). */
  rankingWeights?: PartialRankingWeights;
  /** Optional ACL view; when present with read restrictions, hidden concepts are excluded before top-k. */
  acl?: AclView | null;
}

interface RankingSignalRow {
  id: string;
  type: string;
  status: ConceptStatus;
  author: string | null;
  tags: string;
  extra: string;
  updated_at: string;
  salience: number | null;
  reads: number | null;
  last_read_at: string | null;
  inbound_links?: number | string | null;
  outbound_links?: number | string | null;
}

interface LoadedRankingSignal {
  row: RankingSignalRow;
  linkCount: number;
}

function parseTagsJson(raw: string | null | undefined): string[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseExtraJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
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

function docMatchesLiteral(id: string, doc: SearchDocSnapshot, literalNeedle: string): boolean {
  if (literalNeedle === "") return false;
  if (normalizeText(id).includes(literalNeedle)) return true;
  if (doc.title !== undefined && normalizeText(doc.title).includes(literalNeedle)) return true;
  return false;
}

interface PaginatedDocRow {
  id: string;
  type: string;
  title: string | null;
  description: string | null;
  tags: string;
  body: string;
  status: ConceptStatus;
  updated_at: string;
  version: number;
  reads: number | null;
}

interface PaginatedDocEntry {
  doc: SearchDocSnapshot;
  status: ConceptStatus;
  updated_at: string;
  version: number;
  reads: number;
}

/**
 * Lexical search over two indexes (whole words and trigrams) fused with
 * Reciprocal Rank Fusion and blended with freshness, salience, confidence,
 * and staleness ranking signals. Read-only, so it is not part of ChangeService.
 */
export class SearchService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #lexicalRetrievers: Retriever[];
  readonly #extraRetrievers: Retriever[];
  readonly #retrievers: Retriever[];
  readonly #rankingWeights?: PartialRankingWeights;

  constructor(options: {
    storage: Storage;
    clock?: Clock;
    extraRetrievers?: Retriever[];
    rankingWeights?: PartialRankingWeights;
  }) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? systemClock;
    if (options.rankingWeights !== undefined) {
      this.#rankingWeights = options.rankingWeights;
    }
    this.#lexicalRetrievers = [
      ftsWordRetriever(options.storage),
      ftsTrigramRetriever(options.storage),
    ];
    this.#extraRetrievers = [...(options.extraRetrievers ?? [])];
    this.#retrievers = [...this.#lexicalRetrievers, ...this.#extraRetrievers];
  }

  async search(input: SearchInput, options: SearchOptions = {}): Promise<SearchResult> {
    const excludeDrafts = options.excludeDrafts ?? false;
    const sanitizeDoc = options.sanitizeDoc;
    const applyRankingBoost = options.applyRankingBoost ?? true;
    const effectiveWeights: PartialRankingWeights | undefined =
      this.#rankingWeights !== undefined || options.rankingWeights !== undefined
        ? { ...this.#rankingWeights, ...options.rankingWeights }
        : undefined;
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
    let fallbackConcepts: Map<string, HistoricalConcept> | undefined;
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
          fallbackConcepts = new Map(fallbacks.map((c) => [c.id, c]));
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

    interface CandidateEntry extends BlendedRankedEntry {
      evaluation?: ConceptRankingEvaluation;
    }

    let allFused: CandidateEntry[];
    // Historical `as_of` searches keep neutral base RRF ordering and omit current-state cues.
    if (input.as_of === undefined && fusedMap.size > 0) {
      const now = this.#clock.now();
      const signalIds = fallbackConcepts
        ? [...fusedMap.keys()].filter((id) => !fallbackConcepts.has(id))
        : [...fusedMap.keys()];
      const signals = await this.#loadRankingSignals(signalIds, acl, isVisible, excludeDrafts);
      const entries: CandidateEntry[] = [...fusedMap.entries()].map(([id, baseScore]) => {
        const fb = fallbackConcepts?.get(id);
        let evaluation: ConceptRankingEvaluation;
        if (fb !== undefined) {
          // Public-read fallback concepts (live revision is a draft) never read current
          // `concept_stats`, live `links`, or live draft `extra`: evaluate strictly from
          // the published fallback revision's state with neutral stats and linkCount = 0.
          evaluation = evaluateConceptRanking(
            {
              type: fb.state.type,
              status: fb.state.status,
              author: fb.author,
              tags: fb.state.tags,
              extra: fb.state.extra,
              updatedAt: fb.at,
              salience: DEFAULT_RANK_SALIENCE,
              reads: 0,
              linkCount: 0,
              lastReadAt: null,
              now,
            },
            effectiveWeights,
          );
        } else {
          const loaded = signals.get(id);
          const row = loaded?.row;
          evaluation = evaluateConceptRanking(
            {
              type: row?.type ?? null,
              status: row?.status ?? null,
              author: row?.author ?? null,
              tags: row ? parseTagsJson(row.tags) : null,
              extra: row ? parseExtraJson(row.extra) : null,
              updatedAt: row?.updated_at ?? null,
              salience: row?.salience ?? null,
              reads: row?.reads ?? null,
              linkCount: loaded?.linkCount ?? 0,
              lastReadAt: row?.last_read_at ?? null,
              now,
            },
            effectiveWeights,
          );
        }
        const blendedScore = applyRankingBoost
          ? blendSearchScore(baseScore, evaluation)
          : baseScore;
        return { id, baseScore, blendedScore, evaluation };
      });
      allFused = applyRankingBoost
        ? sortBlendedRanked(entries)
        : entries.sort((a, b) => b.baseScore - a.baseScore || a.id.localeCompare(b.id));
    } else {
      allFused = [...fusedMap.entries()]
        .map(([id, baseScore]) => ({
          id,
          baseScore,
          blendedScore: baseScore,
        }))
        .sort((a, b) => b.baseScore - a.baseScore || a.id.localeCompare(b.id));
    }

    const candidates = sanitizeDoc || aclBodyRedactor ? allFused : allFused.slice(0, limit);
    const docs = await lookup(candidates.map((entry) => entry.id));
    const hits: SearchHit[] = [];
    for (const { id, blendedScore, evaluation } of candidates) {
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
        score: Math.round(blendedScore * 1e6) / 1e6,
      };
      if (doc.title !== undefined) hit.title = doc.title;
      if (doc.description !== undefined) hit.description = doc.description;
      if (evaluation !== undefined) {
        hit.stale = evaluation.stale;
        hit.needs_confirmation = evaluation.needs_confirmation;
        if (evaluation.verified_at !== undefined) {
          hit.verified_at = evaluation.verified_at;
        }
      }
      hits.push(hit);
    }
    return { hits };
  }

  /**
   * Paginated search mode (`paginate=true`): collects all unbounded lexical hits plus
   * literal ID/title substring matches (and existing bounded extra/vector retrievers),
   * deduplicates, applies ACL and redaction BEFORE counting `total`, sorting, and slicing.
   * Rejects `as_of`.
   */
  async searchPaginated(
    input: PaginatedSearchInput,
    options: SearchOptions = {},
  ): Promise<PaginatedSearchOutput> {
    if (input.as_of !== undefined) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Paginated search ('paginate=true') cannot be combined with 'as_of'",
      );
    }
    const excludeDrafts = options.excludeDrafts ?? false;
    const sanitizeDoc = options.sanitizeDoc;
    const applyRankingBoost = options.applyRankingBoost ?? true;
    const effectiveWeights: PartialRankingWeights | undefined =
      this.#rankingWeights !== undefined || options.rankingWeights !== undefined
        ? { ...this.#rankingWeights, ...options.rankingWeights }
        : undefined;
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    const limit = Math.min(
      Math.max(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), 1),
      MAX_SEARCH_LIMIT,
    );
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const sort: SearchSort = input.sort ?? "relevance";

    const terms = parseQuery(input.query);
    if (terms.length === 0) {
      return { hits: [], total: 0, limit, offset, next_offset: null };
    }

    // Anonymous public-read callers only ever see published content.
    let statuses: ConceptStatus[];
    if (excludeDrafts) {
      if (input.status !== undefined && input.status !== "published") {
        return { hits: [], total: 0, limit, offset, next_offset: null };
      }
      statuses = ["published"];
    } else if (input.status !== undefined) {
      statuses = [input.status];
    } else {
      statuses = (input.include_drafts ?? false) ? ["published", "draft"] : ["published"];
    }

    const filters: SearchFilters = {
      statuses,
      tags: input.tags ?? [],
    };
    if (input.type !== undefined) filters.type = input.type;
    if (input.under !== undefined) filters.under = input.under.replace(/\/+$/, "");

    let isVisible: ((id: string) => boolean) | undefined;
    let aclSql: SqlPredicate | undefined;
    let aclBodyRedactor: AclBodyRedactor | undefined;
    if (acl) {
      const visibility = await loadCurrentAclVisibility(this.#storage, acl);
      isVisible = visibility.canReadId;
      if (acl.rules.length <= ACL_SQL_MAX_RULES) {
        aclSql = aclReadableConceptSql(acl, "c.id");
      }
      if (!sanitizeDoc) {
        aclBodyRedactor = await loadCurrentAclBodyRedactor(this.#storage, acl, visibility);
      }
    }

    let fallbackConcepts: Map<string, HistoricalConcept> | undefined;
    let fallbackRetrievers: Retriever[] = [];
    if (excludeDrafts) {
      const rawFallbacks = (await fallbackPublicConcepts(this.#storage)).filter(
        (c) => c.state.status === "published",
      );
      const fallbacks = acl
        ? rawFallbacks.filter((c) => canReadConceptState(acl, c.id, c.state))
        : rawFallbacks;
      if (fallbacks.length > 0) {
        fallbackRetrievers = memoryRetrievers(fallbacks);
        fallbackConcepts = new Map(fallbacks.map((c) => [c.id, c]));
        if (isVisible) {
          const baseVisible = isVisible;
          isVisible = (id) => fallbackConcepts?.has(id) || baseVisible(id);
        }
      }
    }

    const unboundedRequest: RetrievalRequest = {
      query: input.query,
      terms,
      filters,
      limit: CANDIDATES,
      unbounded: true,
      ...(aclSql ? { aclSql } : {}),
      ...(isVisible ? { isVisible } : {}),
    };
    const boundedRequest: RetrievalRequest = {
      query: input.query,
      terms,
      filters,
      limit: CANDIDATES,
      ...(aclSql ? { aclSql } : {}),
      ...(isVisible ? { isVisible } : {}),
    };

    const literalNeedle = normalizeText(input.query.trim());
    const [lexicalLists, extraLists, literalMatches] = await Promise.all([
      Promise.all(
        [...this.#lexicalRetrievers, ...fallbackRetrievers].map((r) =>
          r.retrieve(unboundedRequest),
        ),
      ),
      Promise.all(this.#extraRetrievers.map((r) => r.retrieve(boundedRequest))),
      this.#retrieveLiteralMatches(literalNeedle, filters, aclSql, isVisible, fallbackConcepts),
    ]);

    const rawLists = [...lexicalLists, ...extraLists];
    const lists = isVisible ? rawLists.map((list) => list.filter((id) => isVisible(id))) : rawLists;
    const fusedMap = reciprocalRankFusion(lists);

    // Add literal ID/title substring matches below exact ID and FTS lexical matches.
    const exactIdSet = literalMatches.exactIds;
    literalMatches.literalIds.forEach((id, idx) => {
      if (isVisible && !isVisible(id)) return;
      if (!fusedMap.has(id)) {
        fusedMap.set(id, 1 / (1000 + idx + 1));
      }
    });

    if (fusedMap.size === 0) {
      return { hits: [], total: 0, limit, offset, next_offset: null };
    }

    const allIds = [...fusedMap.keys()];
    const liveIds = fallbackConcepts ? allIds.filter((id) => !fallbackConcepts.has(id)) : allIds;
    const [signals, liveDocs] = await Promise.all([
      this.#loadRankingSignals(liveIds, acl, isVisible, excludeDrafts),
      this.#currentPaginatedDocs(liveIds),
    ]);

    const now = this.#clock.now();
    interface VerifiedCandidate {
      id: string;
      doc: SearchDocSnapshot;
      status: ConceptStatus;
      updated_at: string;
      version: number;
      reads: number;
      isExactId: boolean;
      baseScore: number;
      blendedScore: number;
      evaluation: ConceptRankingEvaluation;
    }

    const verified: VerifiedCandidate[] = [];
    for (const [id, baseScore] of fusedMap.entries()) {
      const fb = fallbackConcepts?.get(id);
      let entry: PaginatedDocEntry | undefined;
      if (fb !== undefined) {
        const fbDoc: SearchDocSnapshot = {
          type: fb.state.type,
          tags: fb.state.tags,
          body: fb.state.body,
        };
        if (fb.state.title !== undefined) fbDoc.title = fb.state.title;
        if (fb.state.description !== undefined) fbDoc.description = fb.state.description;
        entry = {
          doc: fbDoc,
          status: fb.state.status,
          updated_at: fb.at,
          version: fb.version,
          // Neutral reads for public fallback concepts (live revision is a draft).
          reads: 0,
        };
      } else {
        entry = liveDocs.get(id);
      }
      if (!entry) continue;

      const rawDoc = entry.doc;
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
          if (!docMatchesTerms(id, doc, terms) && !docMatchesLiteral(id, doc, literalNeedle)) {
            continue;
          }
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
          if (!docMatchesTerms(id, doc, terms) && !docMatchesLiteral(id, doc, literalNeedle)) {
            continue;
          }
        }
      }

      let evaluation: ConceptRankingEvaluation;
      if (fb !== undefined) {
        evaluation = evaluateConceptRanking(
          {
            type: fb.state.type,
            status: fb.state.status,
            author: fb.author,
            tags: fb.state.tags,
            extra: fb.state.extra,
            updatedAt: fb.at,
            salience: DEFAULT_RANK_SALIENCE,
            reads: 0,
            linkCount: 0,
            lastReadAt: null,
            now,
          },
          effectiveWeights,
        );
      } else {
        const loaded = signals.get(id);
        const row = loaded?.row;
        evaluation = evaluateConceptRanking(
          {
            type: row?.type ?? null,
            status: row?.status ?? null,
            author: row?.author ?? null,
            tags: row ? parseTagsJson(row.tags) : null,
            extra: row ? parseExtraJson(row.extra) : null,
            updatedAt: row?.updated_at ?? null,
            salience: row?.salience ?? null,
            reads: row?.reads ?? null,
            linkCount: loaded?.linkCount ?? 0,
            lastReadAt: row?.last_read_at ?? null,
            now,
          },
          effectiveWeights,
        );
      }
      const isExactId = exactIdSet.has(id);
      const rawBlended = applyRankingBoost ? blendSearchScore(baseScore, evaluation) : baseScore;
      const blendedScore = isExactId ? rawBlended + 1 : rawBlended;

      verified.push({
        id,
        doc,
        status: entry.status,
        updated_at: entry.updated_at,
        version: entry.version,
        reads: entry.reads,
        isExactId,
        baseScore,
        blendedScore,
        evaluation,
      });
    }

    const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    if (sort === "updated") {
      verified.sort((a, b) => cmpStr(b.updated_at, a.updated_at) || cmpStr(a.id, b.id));
    } else if (sort === "title") {
      verified.sort((a, b) => {
        const aKey = (a.doc.title && a.doc.title !== "" ? a.doc.title : a.id).toLowerCase();
        const bKey = (b.doc.title && b.doc.title !== "" ? b.doc.title : b.id).toLowerCase();
        return cmpStr(aKey, bKey) || cmpStr(a.id, b.id);
      });
    } else if (sort === "reads") {
      verified.sort(
        (a, b) => b.reads - a.reads || cmpStr(b.updated_at, a.updated_at) || cmpStr(a.id, b.id),
      );
    } else {
      verified.sort((a, b) => {
        if (a.isExactId !== b.isExactId) return a.isExactId ? -1 : 1;
        if (b.blendedScore !== a.blendedScore) return b.blendedScore - a.blendedScore;
        if (b.baseScore !== a.baseScore) return b.baseScore - a.baseScore;
        return cmpStr(a.id, b.id);
      });
    }

    const total = verified.length;
    const page = verified.slice(offset, offset + limit);
    const hits: PaginatedSearchHit[] = page.map((item) => {
      const hit: PaginatedSearchHit = {
        id: item.id,
        type: item.doc.type,
        snippet: makeSnippet(terms, item.doc.body, item.doc.description),
        score: Math.round(item.blendedScore * 1e6) / 1e6,
        status: item.status,
        updated_at: item.updated_at,
        version: item.version,
        stale: item.evaluation.stale,
        needs_confirmation: item.evaluation.needs_confirmation,
      };
      if (item.doc.title !== undefined) hit.title = item.doc.title;
      if (item.doc.description !== undefined) hit.description = item.doc.description;
      if (item.evaluation.verified_at !== undefined) {
        hit.verified_at = item.evaluation.verified_at;
      }
      return hit;
    });
    const next_offset = offset + hits.length < total ? offset + hits.length : null;
    return { hits, total, limit, offset, next_offset };
  }

  async #retrieveLiteralMatches(
    literalNeedle: string,
    filters: SearchFilters,
    aclSql: SqlPredicate | undefined,
    isVisible: ((id: string) => boolean) | undefined,
    fallbackConcepts: Map<string, HistoricalConcept> | undefined,
  ): Promise<{ exactIds: Set<string>; literalIds: string[] }> {
    const exactIds = new Set<string>();
    if (literalNeedle === "") return { exactIds, literalIds: [] };

    const where = filterSql(this.#storage.dialect, filters);
    const aclClause = aclSql ? ` AND (${aclSql.sql})` : "";
    const idMatches: string[] = [];
    const titleMatches: string[] = [];
    const seen = new Set<string>();

    if (this.#storage.dialect === "postgres") {
      const pattern = `%${escapeLikePattern(literalNeedle)}%`;
      const rows = await this.#storage.all<{ id: string; id_text: string }>(
        `SELECT c.id, f.id_text FROM concept_fts f
         JOIN concepts c ON c.id = f.concept_id
         WHERE (f.id_text LIKE ? ESCAPE '\\' OR f.title_text LIKE ? ESCAPE '\\')
           AND ${where.sql}${aclClause}
         ORDER BY c.id ASC`,
        [pattern, pattern, ...where.params, ...(aclSql ? aclSql.params : [])],
      );
      for (const row of rows) {
        if (isVisible && !isVisible(row.id)) continue;
        seen.add(row.id);
        if (row.id_text === literalNeedle) {
          exactIds.add(row.id);
          idMatches.push(row.id);
        } else if (row.id_text.includes(literalNeedle)) {
          idMatches.push(row.id);
        } else {
          titleMatches.push(row.id);
        }
      }
    } else {
      const rows = await this.#storage.all<{ id: string; title: string | null }>(
        `SELECT c.id, c.title FROM concepts c
         WHERE ${where.sql}${aclClause}
         ORDER BY c.id ASC`,
        [...where.params, ...(aclSql ? aclSql.params : [])],
      );
      for (const row of rows) {
        if (isVisible && !isVisible(row.id)) continue;
        const normId = normalizeText(row.id);
        if (normId === literalNeedle) {
          exactIds.add(row.id);
          idMatches.push(row.id);
          seen.add(row.id);
        } else if (normId.includes(literalNeedle)) {
          idMatches.push(row.id);
          seen.add(row.id);
        } else if (row.title !== null && normalizeText(row.title).includes(literalNeedle)) {
          titleMatches.push(row.id);
          seen.add(row.id);
        }
      }
    }

    if (fallbackConcepts) {
      for (const fb of fallbackConcepts.values()) {
        if (seen.has(fb.id)) continue;
        if (
          !matchesFilters(
            {
              id: fb.id,
              type: fb.state.type,
              tags: fb.state.tags,
              status: fb.state.status,
            },
            filters,
          )
        ) {
          continue;
        }
        const normId = normalizeText(fb.id);
        if (normId === literalNeedle) {
          exactIds.add(fb.id);
          idMatches.push(fb.id);
        } else if (normId.includes(literalNeedle)) {
          idMatches.push(fb.id);
        } else if (
          fb.state.title !== undefined &&
          normalizeText(fb.state.title).includes(literalNeedle)
        ) {
          titleMatches.push(fb.id);
        }
      }
    }

    idMatches.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    titleMatches.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { exactIds, literalIds: [...idMatches, ...titleMatches] };
  }

  async #currentPaginatedDocs(ids: readonly string[]): Promise<Map<string, PaginatedDocEntry>> {
    const out = new Map<string, PaginatedDocEntry>();
    if (ids.length === 0) return out;
    for (let i = 0; i < ids.length; i += SIGNAL_QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SIGNAL_QUERY_CHUNK_SIZE);
      const rows = await this.#storage.all<PaginatedDocRow>(
        `SELECT c.id, c.type, c.title, c.description, c.tags, c.body, c.status, c.updated_at, c.version,
                COALESCE(s.reads, 0) AS reads
         FROM concepts c
         LEFT JOIN concept_stats s ON s.concept_id = c.id
         WHERE c.id IN (${chunk.map(() => "?").join(", ")})`,
        chunk,
      );
      for (const row of rows) {
        const doc: SearchDocSnapshot = {
          type: row.type,
          tags: parseTagsJson(row.tags),
          body: row.body,
        };
        if (row.title !== null) doc.title = row.title;
        if (row.description !== null) doc.description = row.description;
        out.set(row.id, {
          doc,
          status: row.status,
          updated_at: row.updated_at,
          version: row.version,
          reads: Number(row.reads ?? 0),
        });
      }
    }
    return out;
  }

  async #loadRankingSignals(
    ids: readonly string[],
    acl: AclView | null,
    isVisible: ((id: string) => boolean) | undefined,
    excludeDrafts: boolean,
  ): Promise<Map<string, LoadedRankingSignal>> {
    const out = new Map<string, LoadedRankingSignal>();
    if (ids.length === 0) return out;
    const useSqlLinkCounts = acl === null || acl.rules.length <= ACL_SQL_MAX_RULES;
    const srcAclSql =
      acl !== null && useSqlLinkCounts ? aclReadableConceptSql(acl, "l.src") : undefined;
    const dstAclSql =
      acl !== null && useSqlLinkCounts ? aclReadableConceptSql(acl, "l.dst") : undefined;
    const draftInboundClause = excludeDrafts
      ? " AND EXISTS (SELECT 1 FROM concepts lsrc WHERE lsrc.id = l.src AND lsrc.status <> 'draft')"
      : "";
    const draftOutboundClause = excludeDrafts
      ? " AND NOT EXISTS (SELECT 1 FROM concepts ldst WHERE ldst.id = l.dst AND ldst.status = 'draft')"
      : "";
    for (let i = 0; i < ids.length; i += SIGNAL_QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SIGNAL_QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      if (useSqlLinkCounts) {
        const srcAclClause = srcAclSql ? ` AND (${srcAclSql.sql})` : "";
        const dstAclClause = dstAclSql ? ` AND (${dstAclSql.sql})` : "";
        const params: SqlValue[] = [
          ...(srcAclSql ? srcAclSql.params : []),
          ...(dstAclSql ? dstAclSql.params : []),
          ...chunk,
        ];
        const rows = await this.#storage.all<RankingSignalRow>(
          `SELECT c.id, c.type, c.status, c.author, c.tags, c.extra, c.updated_at,
                  s.salience, s.reads, s.last_read_at,
                  (SELECT COUNT(*) FROM links l WHERE l.dst = c.id AND l.src <> c.id${draftInboundClause}${srcAclClause}) AS inbound_links,
                  (SELECT COUNT(*) FROM links l WHERE l.src = c.id AND l.dst <> c.id${draftOutboundClause}${dstAclClause}) AS outbound_links
           FROM concepts c
           LEFT JOIN concept_stats s ON s.concept_id = c.id
           WHERE c.id IN (${placeholders})`,
          params,
        );
        for (const row of rows) {
          const linkCount = Number(row.inbound_links ?? 0) + Number(row.outbound_links ?? 0);
          out.set(row.id, { row, linkCount });
        }
      } else {
        const [rows, linkRows] = await Promise.all([
          this.#storage.all<RankingSignalRow>(
            `SELECT c.id, c.type, c.status, c.author, c.tags, c.extra, c.updated_at,
                    s.salience, s.reads, s.last_read_at
             FROM concepts c
             LEFT JOIN concept_stats s ON s.concept_id = c.id
             WHERE c.id IN (${placeholders})`,
            chunk,
          ),
          this.#storage.all<{ src: string; dst: string }>(
            `SELECT l.src, l.dst FROM links l
             WHERE (l.dst IN (${placeholders}) OR l.src IN (${placeholders}))
               AND l.src <> l.dst${draftInboundClause}${draftOutboundClause}`,
            [...chunk, ...chunk],
          ),
        ]);
        const chunkSet = new Set(chunk);
        const linkCounts = new Map<string, number>();
        for (const link of linkRows) {
          if (chunkSet.has(link.dst) && (!isVisible || isVisible(link.src))) {
            linkCounts.set(link.dst, (linkCounts.get(link.dst) ?? 0) + 1);
          }
          if (chunkSet.has(link.src) && (!isVisible || isVisible(link.dst))) {
            linkCounts.set(link.src, (linkCounts.get(link.src) ?? 0) + 1);
          }
        }
        for (const row of rows) {
          out.set(row.id, { row, linkCount: linkCounts.get(row.id) ?? 0 });
        }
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
