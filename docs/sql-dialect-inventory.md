# SQLite Dialect Inventory

This document catalogs every SQLite-specific SQL construct, schema DDL detail, and runtime database assumption across Loredesk. It serves as the implementation checklist for PostgreSQL support (#61, #62, #63, #64) while keeping SQLite behavior unchanged.

> **Status (after #61, #62, #63 & #64):** All SQLite-to-PostgreSQL dialect incompatibilities — including full-text/trigram search and multi-tenant Row-Level Security — are resolved. #61 shipped `PostgresStorage` (`pg.Pool`, `?` -> `$n` translation, `int8` safe-integer parsing, `RETURNING id` + savepoint-guarded fallback, pooled transactions/savepoints, and bundled PostgreSQL migrations `001`..`017`). #62 added portable dialect helpers (`packages/core/src/storage/dialect.ts`: `jsonExtractText`, `jsonArrayElements`, `jsonArrayContains`, `likeInsensitive`, `linksOrderColumn`, `stringPosition`, `utf8ByteLength`, `sumInt`), rewrote `INSERT OR IGNORE` to `ON CONFLICT DO NOTHING`, `GROUP BY` / `SELECT DISTINCT` queries, `links.ord` ordering, `recordReadStatsBatch` `BIGINT` casts, and the `task_deps` recursive CTE, and runs the full `packages/core` and `packages/server` test suites against PostgreSQL 17 in CI (`vitest.postgres.config.ts`). #63 implemented PostgreSQL full-text search (`concept_fts` with `simple` `tsvector` + GIN `ts_rank_cd` and `pg_trgm` GIN + `public.word_similarity` in `003_search_trigram.sql`, `fts-index.ts`, `query.ts`, `search-service.ts`, and `sleep/packet.ts`), re-enabled all FTS/search/sleep/ACL/public-read tests on PostgreSQL, and added the cross-engine golden corpus ranking parity suite (`search-parity.test.ts`). #64 added PostgreSQL multi-tenant `tenant_id` columns, composite tenant-scoped primary/unique/foreign keys and secondary btree indexes, and `ENABLE`/`FORCE ROW LEVEL SECURITY` fail-closed `tenant_isolation` policies across all 25 application tables (`018_multi_tenant_rls.sql`, paired with a no-op SQLite parity stub), transaction-local `set_config('app.tenant_id', $1, true)` (`SET LOCAL app.tenant_id`) in `PostgresStorage`, and the `onConflictTarget()` dialect helper in `packages/core/src/storage/dialect.ts` so every explicit `ON CONFLICT (...)` clause prepends `tenant_id` on PostgreSQL.

## Audit Scope

Inspected all runtime code and SQL migrations (excluding unit/contract tests):

- `packages/core/src/**/*.ts`
- `packages/core/src/storage/migrations/sqlite/001_init.sql` through `017_retention_indexes.sql`
- `packages/server/src/**/*.ts` — **0 direct SQL queries** (thin HTTP/MCP adapters over `@loredesk/core` services)
- `packages/cli/src/**/*.ts` — **only portable SQL** (`SELECT`, `UPDATE`, `DELETE` with `?` placeholders in `packages/cli/src/connect.ts:164-200`; comment at line 143 mentions `BEGIN IMMEDIATE`)

---

## Summary Matrix

| Category | Runtime Sites | Migrations | Status | Primary PostgreSQL Strategy |
| --- | --- | --- | --- | --- |
| `rowid` (`links` + FTS5) | 15 | 1 (`003`) | Resolved (#61/#62/#63) | `linksOrderColumn()` (`ord` on PG, `rowid` on SQLite); PostgreSQL `concept_fts` keyed directly by `concept_id` (#63) |
| `json_each` / `json_extract` | 22 (1 `json_each`, 21 `json_extract` occurrences on 20 lines) | 1 (`003`) | Resolved (#62/#63) | `jsonExtractText()`, `jsonArrayElements()`, `jsonArrayContains()` (`::jsonb` `->>` / `#>>` / `jsonb_array_elements_text()`) + `003` backfill (#63) |
| `INSERT OR IGNORE` | 7 | 2 (`007`) | Resolved (#61/#62) | Portable `INSERT INTO ... ON CONFLICT DO NOTHING` |
| `LIKE` semantics | 4 | 0 | Resolved (#62) | `likeInsensitive()` (`LIKE` on SQLite, `ILIKE` on PG) with explicit `ESCAPE` support |
| `lastInsertRowid` | 2 callers + `Storage` | — | Resolved (#61/#62) | `RETURNING id` in `openChange` and `PostgresStorage.run()` (with savepoint-guarded fallback for `id`-less tables) |
| FTS5 (`MATCH`, `bm25`, virtual tables) | 10 + `open.ts` | 2 (`001`, `003`) | Resolved (#63) | PostgreSQL `concept_fts`: `simple` `tsvector` + GIN (`ts_rank_cd`) and `pg_trgm` + GIN (`public.word_similarity`) |
| SQLite-only scalar/aggregate functions | 7 (5 `instr`, 2 `CAST AS BLOB`) | 1 (`group_concat` in `003`) | Resolved (#62/#63) | `stringPosition()` (`strpos`), `utf8ByteLength()` (`octet_length`), `sumInt()` (`CAST(COALESCE(SUM(...), 0) AS BIGINT)`), `string_agg()` in `003` (#63) |
| `GROUP BY` / `SELECT DISTINCT` strictness | 4 failing (2 `GROUP BY`, 2 `SELECT DISTINCT`) + 2 PK-covered `GROUP BY` | 0 | Resolved (#62) | Included LEFT JOIN columns in `GROUP BY`; rewrote `SELECT DISTINCT ... ORDER BY` to `GROUP BY ... ORDER BY MIN(...)` |
| `?` placeholders -> `$1..$n` | All parameterized queries | — | Resolved (#61) | Lexer-based `?` -> `$n` rewriter in `PostgresStorage` (`postgres-sql.ts`) |
| `PRAGMA` & direct `DatabaseSync` | 2 files (`sqlite.ts`, `desk-id.ts`) | — | Resolved (#61) | `pg.Pool` connection setup (`lock_timeout`, `statement_timeout`); `desk-id.ts` file reader remains SQLite-only |
| Transactions (`BEGIN IMMEDIATE`, `SAVEPOINT`, aborted state) | `sqlite.ts` | — | Resolved (#61) | Dedicated `PoolClient` per transaction; serialized `SAVEPOINT`s; savepoint-guarded `RETURNING id` probe |
| Data types (`INTEGER` bools, `BLOB`, `REAL`, `BIGINT`, collation) | Broad | `001`, `002`, `007`, `008`, `009`, `012` | Resolved (#61/#62) | `BYTEA`, `DOUBLE PRECISION`, `GENERATED BY DEFAULT AS IDENTITY`, `COLLATE "C"`, `int8` parser, explicit `CAST(? AS BIGINT)` in `VALUES` CTE, collation-safe `task_deps` recursive CTE |
| Error codes (`errcode`, SQLite messages) | `open.ts`, `desk-id.ts` | — | Resolved (#61) | SQLite `errcode` isolated to SQLite opener; PostgreSQL SQLSTATE (`42703`, etc.) handled in `PostgresStorage` |
| Multi-tenant `tenant_id`, RLS & `ON CONFLICT (...)` | All explicit `ON CONFLICT` upserts + `PostgresStorage` | `018` | Resolved (#64) | `018_multi_tenant_rls.sql` adds `tenant_id`, composite PK/UNIQUE/FK/btree indexes, and `FORCE ROW LEVEL SECURITY` (`tenant_isolation`) on all 25 tables; `PostgresStorage` applies transaction-local `set_config('app.tenant_id', $1, true)` (`SET LOCAL app.tenant_id`); `onConflictTarget()` prepends `tenant_id` on PostgreSQL |

---

## 1. `rowid`

### Why it is SQLite-specific

SQLite automatically gives every non-`WITHOUT ROWID` table an implicit 64-bit integer `rowid` column (used for insertion-order sorting and fast row deletion) and requires `rowid` as the join/delete key for FTS5 virtual tables. PostgreSQL has no `rowid` column (and `ctid` is a physical tuple pointer that changes across `UPDATE` and `VACUUM`, so it is unsafe as a stable order or key).

Additionally, two `links` queries combine `SELECT DISTINCT` with `ORDER BY l.rowid`. PostgreSQL rejects any `SELECT DISTINCT` whose `ORDER BY` expression does not appear in the `SELECT` list (`ERROR: for SELECT DISTINCT, ORDER BY expressions must appear in select list`).

### Exact Locations

**`links.rowid` (9 sites):**

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/concepts/change-service.ts` | `ExistingLinkRow` (L204) | `rowid: number;` |
| `packages/core/src/concepts/change-service.ts` | `setLinkMetadata` (L742) | `SELECT weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY rowid LIMIT 1` |
| `packages/core/src/concepts/change-service.ts` | `revert` (L1246) | `SELECT weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY rowid LIMIT 1` |
| `packages/core/src/concepts/change-service.ts` | `readConcepts` (L2121) | `SELECT dst FROM links WHERE src = ? ORDER BY rowid` |
| `packages/core/src/concepts/change-service.ts` | `syncLinks` (L2282) | `SELECT rowid, dst, label, weight, kind FROM links WHERE src = ? ORDER BY rowid` |
| `packages/core/src/concepts/change-service.ts` | `syncLinks` (L2295) | `DELETE FROM links WHERE rowid = ?` |
| `packages/core/src/concepts/change-service.ts` | `brokenLinks` (L2552-2553) | `SELECT DISTINCT l.dst FROM links l LEFT JOIN concepts c ON c.id = l.dst WHERE l.src = ? AND c.id IS NULL ORDER BY l.rowid` |
| `packages/core/src/public-read.ts` | `PublicReadService.#readWithAcl` (L2120) | `SELECT dst FROM links WHERE src = ? ORDER BY rowid` |
| `packages/core/src/okf/import.ts` | `collectBrokenLinks` (L311-315) | `SELECT DISTINCT l.src, l.dst FROM links l ... ORDER BY l.src, l.rowid` |
| `packages/core/src/graph/graph-service.ts` | `GraphService.#loadCurrent` (L510) | `SELECT src, dst, label, weight, kind FROM links ORDER BY rowid` |
| `packages/core/src/graph/graph-service.ts` | `GraphService.#loadAsOf` (L616) | `SELECT src, dst, label, weight, kind FROM links ORDER BY rowid` |

**FTS5 `rowid` (6 runtime sites + 1 migration):**

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/search/fts-index.ts` | `indexConcept` (L28) | `DELETE FROM ${table} WHERE rowid = ?` |
| `packages/core/src/search/fts-index.ts` | `indexConcept` (L48) | `INSERT INTO ${table} (rowid, id, title, description, tags, body) VALUES (?, ?, ?, ?, ?, ?)` |
| `packages/core/src/search/search-service.ts` | `ftsWordRetriever` (L160, L178) | `JOIN concept_search cs ON cs.rid = f.rowid` |
| `packages/core/src/search/search-service.ts` | `ftsTrigramRetriever` (L202, L232) | `JOIN concept_search cs ON cs.rid = f.rowid` |
| `packages/core/src/sleep/packet.ts` | `findNearDuplicatePartners` (L253, L269, L301, L317) | `JOIN concept_search cs ON cs.rid = f.rowid` |
| `packages/core/src/storage/migrations/sqlite/003_search_trigram.sql` | Backfill (L12) | `INSERT INTO concepts_fts_tri (rowid, id, title, description, tags, body) ...` |

### PostgreSQL Strategy for #61

1. **`links` ordering & deletion**:
   - In the PostgreSQL `links` table, add an explicit ordering key (`ord BIGINT GENERATED BY DEFAULT AS IDENTITY NOT NULL`, indexed or unique) or add a cross-engine migration adding a position column.
   - Replace `DELETE FROM links WHERE rowid = ?` in `syncLinks` with deletion by `ord` (or by `(src, dst, label)` once `label` is normalized to `NOT NULL DEFAULT ''` — see Section 12).
   - Rewrite the two `SELECT DISTINCT ... ORDER BY l.rowid` queries (`brokenLinks` and `collectBrokenLinks`) to `GROUP BY l.dst ORDER BY MIN(l.ord)` / `GROUP BY l.src, l.dst ORDER BY l.src, MIN(l.ord)` so they satisfy PostgreSQL's `SELECT DISTINCT` rules while preserving document link order.
2. **FTS5 `rowid`**:
   - Eliminated completely when the PostgreSQL search backend indexes concepts directly by `concept_id TEXT PRIMARY KEY` (see Section 6).

---

## 2. `json_*` (`json_each`, `json_extract`)

### Why it is SQLite-specific

SQLite's JSON1 functions (`json_each(json_text)` table-valued function and `json_extract(json_text, '$.path')` with JSONPath strings) do not exist in PostgreSQL. PostgreSQL operates on `json` / `jsonb` types using operators (`->`, `->>`, `#>>`, `?`) and set-returning functions (`jsonb_array_elements_text()`).

Also note an important semantic subtlety with `json_extract`: in SQLite, `json_extract('{"task": null}', '$.task')` returns SQL `NULL`, whereas in PostgreSQL `'{"task": null}'::jsonb -> 'task'` returns JSONB `'null'::jsonb` (which is `IS NOT NULL` in SQL!). Checks like `json_extract(r.snapshot, '$.task') IS NOT NULL` must guard against JSON `null` (`jsonb_typeof(...) <> 'null'` or `->> 'task' IS NOT NULL`).

### Exact Locations

**`json_each` (1 runtime site + 1 migration):**

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/search/search-service.ts` | `filterSql` (L115) | `EXISTS (SELECT 1 FROM json_each(c.tags) WHERE json_each.value = ?)` |
| `packages/core/src/storage/migrations/sqlite/003_search_trigram.sql` | Backfill (L14) | `(SELECT COALESCE(group_concat(value, ' '), '') FROM json_each(c.tags))` |

**`json_extract` (21 runtime occurrences on 20 lines):**

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/concepts/asof.ts` | `publicConceptAt` (L162, L179) | `COALESCE(json_extract(r.snapshot, '$.status'), 'published') <> 'draft'` |
| `packages/core/src/concepts/asof.ts` | `publicConceptsAt` (L206) | `COALESCE(json_extract(snapshot, '$.status'), 'published') <> 'draft'` |
| `packages/core/src/graph/graph-service.ts` | `GraphService.#loadAsOf` (L549) | `COALESCE(json_extract(snapshot, '$.status'), 'published') <> 'draft'` |
| `packages/core/src/tasks/inbox-service.ts` | `InboxService.inbox` (L255) | `(e.kind = 'lease.expired' AND json_extract(e.payload, '$.owner') = ?)` |
| `packages/core/src/public-read.ts` | `publicRevisionSql` (L153, L163) | `COALESCE(json_extract(${alias}.snapshot, '$.status'), 'published') <> 'draft'` / `p2.snapshot` |
| `packages/core/src/public-read.ts` | `CONCEPT_HAS_PUBLIC_REVISION_SQL` (L204) | `COALESCE(json_extract(r.snapshot, '$.status'), 'published') <> 'draft'` |
| `packages/core/src/public-read.ts` | `loadRedactionContext` (L906, L911) | `json_extract(snapshot, '$.status')` (`<> 'draft'` and `= 'draft'`) |
| `packages/core/src/public-read.ts` | `loadRedactionContext` (L922, L925, L926, L931) | `json_extract(r.snapshot, '$.task.project')`, `json_extract(r.snapshot, '$.task') IS NOT NULL`, `json_extract(r.snapshot, '$.status')`, `json_extract(r2.snapshot, '$.status')` |
| `packages/core/src/public-read.ts` | `createPublicConceptAclChecker` (L1085) | `COALESCE(json_extract(snapshot, '$.status'), 'published') <> 'draft'` |
| `packages/core/src/public-read.ts` | `classifyPublicChangesForAcl` (L1188) | `COALESCE(json_extract(snapshot, '$.status'), 'published') <> 'draft'` |
| `packages/core/src/public-read.ts` | `PublicReadService.#readWithAcl` (`getAsOfDraftCtx`, L1873) | `json_extract(snapshot, '$.status') = 'draft'` |
| `packages/core/src/public-read.ts` | `PublicReadService.listEvents` (L2808, L2809 [2 occurrences]) | `json_extract(e.payload, '$.status') = 'draft'`, `json_extract(e.payload, '$.from') = 'draft'`, `json_extract(e.payload, '$.to') = 'draft'` |
| `packages/core/src/public-read.ts` | `PublicReadService.listEvents` (L2928) | `COALESCE(json_extract(snapshot, '$.status'), 'published') <> 'draft'` |

### PostgreSQL Strategy for #61

- Keep `TEXT` columns containing JSON (or migrate PostgreSQL columns `concepts.tags`, `concept_revisions.snapshot`, `events.payload` to `JSONB` with `pg` returning strings or parsed JSON consistently — keeping `TEXT` avoids breaking `JSON.parse()` callers in core unless normalized in `PostgresStorage`).
- Route JSON predicates through a small dialect SQL helper (rather than regex-rewriting arbitrary SQL):
  - `json_extract(col, '$.key')` -> `(col::jsonb ->> 'key')`
  - `json_extract(col, '$.task.project')` -> `(col::jsonb #>> '{task,project}')`
  - `json_extract(col, '$.task') IS NOT NULL` -> `(col::jsonb -> 'task' IS NOT NULL AND jsonb_typeof(col::jsonb -> 'task') <> 'null')`
  - `EXISTS (SELECT 1 FROM json_each(c.tags) WHERE json_each.value = ?)` -> `EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.tags::jsonb) AS t(value) WHERE t.value = $n)` (or `jsonb_exists(c.tags::jsonb, $n)`, avoiding the `?` operator so it never collides with `?` placeholder rewriting).
- Optionally add expression GIN/B-tree indexes in PostgreSQL (e.g. `CREATE INDEX concepts_tags_gin ON concepts USING GIN ((tags::jsonb))`).

---

## 3. `INSERT OR` (`INSERT OR IGNORE` / `INSERT OR REPLACE`)

### Why it is SQLite-specific

SQLite's `INSERT OR IGNORE` / `INSERT OR REPLACE` conflict-resolution clause is non-standard SQL and is a syntax error in PostgreSQL.

Audit finding: there are **0 occurrences of `INSERT OR REPLACE`** (or `OR ABORT` / `OR FAIL` / `OR ROLLBACK`) anywhere in runtime code or migrations; all 9 occurrences are `INSERT OR IGNORE`. Notably, the codebase already uses portable `INSERT INTO ... ON CONFLICT (...) DO NOTHING` (`desk-id.ts`, `webhook-service.ts`) and `ON CONFLICT (...) DO UPDATE SET ... = excluded.*` (14+ sites across core), both of which work identically in SQLite 3.24+ and PostgreSQL 9.5+.

### Exact Locations

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/concepts/structured.ts` | `ensureActor` (L62) | `INSERT OR IGNORE INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)` |
| `packages/core/src/concepts/change-service.ts` | `syncLinks` (L2312) | `INSERT OR IGNORE INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?)` |
| `packages/core/src/concepts/change-service.ts` | `syncLinks` (L2316) | `INSERT OR IGNORE INTO links (src, dst, label) VALUES (?, ?, ?)` |
| `packages/core/src/concepts/change-service.ts` | `putConcept` (L2495) | `INSERT OR IGNORE INTO concept_stats (concept_id) VALUES (?)` |
| `packages/core/src/actors.ts` | `ActorService.grantRole` (L335) | `INSERT OR IGNORE INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, NULL, ?)` |
| `packages/core/src/actors.ts` | `ActorService.grantRole` (L338) | `INSERT OR IGNORE INTO actor_roles (actor, role, granted_at) VALUES (?, ?, ?)` |
| `packages/core/src/retention/retention-service.ts` | `RetentionService.run` (L743) | `INSERT OR IGNORE INTO blobs (hash, data) VALUES (?, ?)` |
| `packages/core/src/storage/migrations/sqlite/007_stats.sql` | Backfill (L32) | `INSERT OR IGNORE INTO concept_stats (concept_id, cited_by_tasks) SELECT ...` |
| `packages/core/src/storage/migrations/sqlite/007_stats.sql` | Backfill (L44) | `INSERT OR IGNORE INTO link_meta (src, dst, weight, kind) SELECT ...` |

### PostgreSQL Strategy for #61

- Replace all 7 runtime `INSERT OR IGNORE INTO <table> (...) VALUES (...)` statements with standard `INSERT INTO <table> (...) VALUES (...) ON CONFLICT DO NOTHING`. This works unchanged on both SQLite and PostgreSQL with zero runtime dialect branching.
- In PostgreSQL schema/migration equivalents of `007_stats.sql`, use `ON CONFLICT (concept_id) DO NOTHING` and `ON CONFLICT (src, dst) DO NOTHING`.
- Note: `ON CONFLICT DO NOTHING` suppresses only unique/PK violations (not `NOT NULL`/`CHECK`/`FOREIGN KEY` violations, which `INSERT OR IGNORE` also silently ignores in SQLite). None of the 9 call sites rely on ignoring FK/CHECK errors.

---

## 4. `LIKE` (Case-Insensitivity & Escaping)

### Why it is SQLite-specific

- **Case sensitivity**: SQLite `LIKE` is **case-insensitive for ASCII characters** by default (`PRAGMA case_sensitive_like = OFF`). PostgreSQL `LIKE` is **case-sensitive** (while `ILIKE` is case-insensitive).
- **Escape character**: SQLite `LIKE` has **no default escape character** unless `ESCAPE` is specified. PostgreSQL `LIKE` treats `\` as the default escape character (`standard_conforming_strings = on` does not change `LIKE`'s default `\` escape).

### Exact Locations

| File | Symbol / Location | SQL Snippet | Notes |
| --- | --- | --- | --- |
| `packages/core/src/tasks/inbox-service.ts` | `InboxService.inbox` (L249) | `e.kind LIKE 'task.%'` | Literal prefix; event kinds are always lowercase |
| `packages/core/src/tasks/inbox-service.ts` | `InboxService.inbox` (L315) | `e.kind LIKE 'task.%'` | Literal prefix; event kinds are always lowercase |
| `packages/core/src/scratch/scratch-service.ts` | `listAgentScratchForSleep` (L309) | `actor LIKE 'agent:%'` | Literal prefix; actor ids are validated lowercase (`agent:<slug>`) |
| `packages/core/src/scratch/scratch-service.ts` | `getAgentScratchEntryForSleep` (L334) | `actor LIKE 'agent:%'` | Literal prefix; actor ids are validated lowercase (`agent:<slug>`) |

Note: Elsewhere in core, prefix matching already avoids `LIKE` intentionally:
- `packages/core/src/tasks/reminder-markers.ts:33` uses ASCII range comparison (`key >= 'task_due:' AND key < 'task_due;'`) to avoid `_` wildcard ambiguity (requires `C` collation in PostgreSQL — see Section 11).
- `packages/core/src/acl/sql.ts:87,91`, `packages/core/src/concepts/change-service.ts:1574`, `packages/core/src/search/search-service.ts:119`, and `packages/core/src/public-read.ts:2171,3152-3153` use `substr(...)`.

### PostgreSQL Strategy for #61

- All 4 existing `LIKE` clauses match constant lowercase prefixes containing neither `_` nor `\` against validated lowercase columns (`e.kind`, `scratch.actor`), so they work identically under PostgreSQL `LIKE`.
- To eliminate even theoretical divergence (or index-selectivity issues under non-`C` locales), they can optionally be rewritten to `substr(e.kind, 1, 5) = 'task.'` and `substr(actor, 1, 6) = 'agent:'`. Any future user-input `LIKE` must pass an explicit `ESCAPE` clause and choose `LIKE` vs `ILIKE` explicitly.

---

## 5. `lastInsertRowid`

### Why it is SQLite-specific

`Storage.run()` returns `{ changes: number; lastInsertRowid: number }`. SQLite exposes the `rowid` of the most recent `INSERT` automatically via `sqlite3_last_insert_rowid()`. PostgreSQL does not return a rowid from `INSERT` (system OIDs were removed in PostgreSQL 12); `node-postgres` (`pg`) returns `rowCount` only unless the statement includes a `RETURNING <col>` clause (or a follow-up `SELECT LASTVAL()` is executed on the same session).

### Exact Locations

| File | Symbol / Location | Usage |
| --- | --- | --- |
| `packages/core/src/storage/types.ts` | `RunResult` (L5) | `lastInsertRowid: number;` |
| `packages/core/src/storage/sqlite.ts` | `runSync` (L56) | `return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };` |
| `packages/core/src/concepts/change-service.ts` | `openChange` (L2355-2359) | `const { lastInsertRowid } = await tx.run("INSERT INTO changes (...) VALUES (...)", ...)` |
| `packages/core/src/search/fts-index.ts` | `indexConcept` (L37) | `(await tx.run("INSERT INTO concept_search (concept_id) VALUES (?)", [id])).lastInsertRowid` |

Note: `packages/core/src/sleep/sleep-service.ts:560-566` already uses `tx.get("INSERT INTO sleeps (...) VALUES (...) RETURNING id, reads_scratch", ...)` — portable across SQLite 3.35+ and PostgreSQL.

### PostgreSQL Strategy for #61

1. **In core services**: Change `openChange` in `change-service.ts` to use `tx.get<{ id: number }>("INSERT INTO changes (...) VALUES (...) RETURNING id", ...)` (matching `sleep-service.ts`). `concept_search` is only used by SQLite FTS5 and is bypassed by the PostgreSQL search backend.
2. **In `PostgresStorage.run()`** (for `Storage` contract compliance, including `packages/core/src/storage/contract.ts`):
   - When executing an `INSERT` without an existing `RETURNING` clause, either run inside a session that checks `LASTVAL()` after a successful `INSERT` (catching SQLSTATE `55000` "lastval is not yet defined in this session" -> `0`, note: must use a savepoint if inside an open transaction so `55000` does not abort the transaction!) or inspect the target table / append `RETURNING` when an identity column is known.
   - Note: `SELECT LASTVAL()` only works safely inside an explicit transaction if protected by a savepoint or if called only when `rowCount > 0` on tables known to have an identity sequence; appending `RETURNING *` (or querying `pg_attribute` metadata cached per table) avoids error-path savepoints entirely and returns the exact inserted PK value cleanly.

---

## 6. FTS5 (Virtual Tables, Tokenizers, `MATCH`, `bm25`, `snippet`, Startup Check)

### Why it is SQLite-specific

SQLite FTS5 (`CREATE VIRTUAL TABLE ... USING fts5(...)`, `content=''`, `contentless_delete=1`, `unicode61`, `trigram`, `MATCH`, `bm25(...)`) is an extension built into SQLite / Node 22.16+'s `node:sqlite`. PostgreSQL has its own full-text search (`tsvector` / `tsquery` / `ts_rank_cd`) and trigram module (`pg_trgm`).

### Exact Locations

**Schema / Migrations:**

| File | Location | Construct |
| --- | --- | --- |
| `packages/core/src/storage/migrations/sqlite/001_init.sql` | L71-80 | `concept_search` rid-mapping table + `CREATE VIRTUAL TABLE concepts_fts USING fts5(id, title, description, tags, body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2')` |
| `packages/core/src/storage/migrations/sqlite/003_search_trigram.sql` | L4-15 | `CREATE VIRTUAL TABLE concepts_fts_tri USING fts5(..., content='', contentless_delete=1, tokenize='trigram remove_diacritics 1')` + backfill via `rowid`, `group_concat`, `json_each` |

**Indexing:**

| File | Symbol / Location | Construct |
| --- | --- | --- |
| `packages/core/src/search/fts-index.ts` | `FTS_COLUMNS`, `FTS_TABLES`, `indexConcept` (L12-52) | Maintains `concept_search`, `concepts_fts`, and `concepts_fts_tri` via `DELETE/INSERT ... rowid` |

**Querying (`MATCH` and `bm25`):**

| File | Symbol / Location | Construct |
| --- | --- | --- |
| `packages/core/src/search/search-service.ts` | `ftsWordRetriever` (L150-188) | `WHERE concepts_fts MATCH ?`, `ORDER BY bm25(concepts_fts, 2, 10, 5, 3, 1)` |
| `packages/core/src/search/search-service.ts` | `ftsTrigramRetriever` (L191-248) | `WHERE concepts_fts_tri MATCH ?`, `ORDER BY bm25(concepts_fts_tri, 2, 10, 5, 3, 1)` |
| `packages/core/src/sleep/packet.ts` | `findNearDuplicatePartners` (L250-279) | `WHERE concepts_fts_tri MATCH ?`, `ORDER BY bm25(concepts_fts_tri), c.id ASC` |
| `packages/core/src/sleep/packet.ts` | `findNearDuplicatePartners` (L298-327) | `WHERE concepts_fts MATCH ?`, `ORDER BY bm25(concepts_fts), c.id ASC` |

**`snippet()`:**
- **Not used in SQL.** Search snippets are generated purely in TypeScript via `makeSnippet()` in `packages/core/src/search/query.ts` (invoked at `packages/core/src/search/search-service.ts:539`), so snippet rendering is already 100% portable.

**Startup check:**

| File | Symbol / Location | Construct |
| --- | --- | --- |
| `packages/core/src/storage/open.ts` | `openDatabase` (L205-211) | Matches `/no such module: fts5/` to emit a Node 22.16+ diagnostic error |

### PostgreSQL Implementation (Resolved in #63)

1. **Schema (`packages/core/src/storage/migrations/postgres/003_search_trigram.sql`)**:
   - Serializes `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;` under `pg_advisory_xact_lock(hashtext('loredesk_extension_pg_trgm'))` so parallel isolated-schema test workers never race on `pg_extension`.
   - Creates `concept_fts` keyed by `concept_id TEXT COLLATE "C" PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE` storing folded/lowercased `id_text`, `title_text`, `description_text`, `tags_text`, `body_text`, `full_text`, and `search_tsv TSVECTOR` (weighted `A` = title, `B` = description, `C` = tags + id, `D` = body under the `'simple'` config).
   - Creates `GIN (search_tsv)` and `GIN (full_text public.gin_trgm_ops)` indexes and performs an idempotent `ON CONFLICT (concept_id) DO NOTHING` backfill from `concepts`.
2. **Indexing (`packages/core/src/search/fts-index.ts`)**:
   - Upserts normalized/diacritic-folded text and weighted `search_tsv` into `concept_fts` while maintaining `concept_search` parity with SQLite (`DELETE` on tombstone/null).
3. **Word & Trigram Retrievers (`packages/core/src/search/query.ts`, `packages/core/src/search/search-service.ts`)**:
   - `ftsWordRetriever` matches `f.search_tsv @@ to_tsquery('simple', ?)` using `pgStemTsQuery(terms)` and orders by `ts_rank_cd('{0.1,0.3,0.5,1.0}', f.search_tsv, to_tsquery('simple', exact), 1) + ts_rank_cd('{0.1,0.3,0.5,1.0}', f.search_tsv, to_tsquery('simple', stem), 1) DESC, c.id ASC` (2x exact-match boost, preserving `title > description > tags/id > body` field weights and SQL/JS ACL filtering).
   - `ftsTrigramRetriever` filters candidates via `f.full_text LIKE ?` (escaped via `escapeLikePattern`) against the `public.gin_trgm_ops` index, ranks by field-weighted `public.word_similarity` with logarithmic length normalization, and applies the identical TypeScript `trigramCoverage(...) >= TRIGRAM_MIN_COVERAGE` post-filter and `limit * 2` scan cap.
   - `reciprocalRankFusion` and pure-TS salience/recency/usage tie-breaking (`ranking.ts`) are shared unchanged across engines.
4. **Sleep near-duplicate candidate lookup (`packages/core/src/sleep/packet.ts`)**:
   - `findNearDuplicatePartners` queries `concept_fts` via bounded trigram `LIKE` + `public.word_similarity` on `title_text` and `search_tsv @@ to_tsquery('simple', ?)` + `ts_rank_cd` on full-text terms, respecting `visibility` and `NEAR_DUPLICATE_PARTNER_LIMIT`.
5. **Cross-engine parity verification (`packages/core/src/search/search-parity.test.ts`)**:
   - Golden corpus covering Polish diacritics, inflection, English docs, field-weight contrast, tags, multi-word queries, substrings, typos, filters, and salience tie-breaking runs on both SQLite and PostgreSQL with explicit parity thresholds.

---

## 7. Other SQLite-Specific Functions & SQL Semantics

### `instr(haystack, needle)` (SQLite-only -> PostgreSQL `strpos(haystack, needle)`)

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/tasks/inbox-service.ts` | `InboxService.orient` (L392) | `SELECT id FROM concepts WHERE instr(id, '/') > 0 AND status <> 'archived'` |
| `packages/core/src/public-read.ts` | `PublicReadService.orient` (L1671, L1673) | `SELECT substr(id, 1, instr(id, '/') - 1) AS path, COUNT(*) AS concepts FROM concepts WHERE instr(id, '/') > 0 AND status = 'published'` |
| `packages/core/src/public-read.ts` | `PublicReadService.orient` (L1734) | `SELECT id FROM concepts WHERE instr(id, '/') > 0 AND status = 'published'` |
| `packages/core/src/sleep/sleep-service.ts` | `SleepService.sleepEnd` (L937) | `AND instr(body, '[[') > 0` |

**PostgreSQL strategy**:
- For existence checks (`instr(col, '/') > 0` and `instr(body, '[[') > 0`), PostgreSQL supports `strpos(col, '/') > 0` or portable `col LIKE '%/%'` / `col LIKE '%[[%'` (neither `/` nor `[` is a `LIKE` wildcard in either SQLite or PostgreSQL!).
- For `substr(id, 1, instr(id, '/') - 1)` in `public-read.ts:1671`, use `split_part(id, '/', 1)` or `substr(id, 1, strpos(id, '/') - 1)` in PostgreSQL (or fetch `id` and compute `folderOf(id)` in TypeScript, as the ACL branch on line 1734 already does).

### `LENGTH(CAST(col AS BLOB))` (SQLite-only -> PostgreSQL `octet_length(col)`)

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/scratch/scratch-service.ts` | `queryUsage` (L177) | `COALESCE(SUM(LENGTH(CAST(key AS BLOB)) + LENGTH(CAST(value AS BLOB))), 0) AS bytes` |
| `packages/core/src/scratch/scratch-service.ts` | `ScratchService.scratch` (L500) | `SELECT LENGTH(CAST(key AS BLOB)) + LENGTH(CAST(value AS BLOB)) AS bytes` |

**Why it is SQLite-specific**: PostgreSQL has no `BLOB` data type (`CAST(key AS BLOB)` is a syntax/type error) and `LENGTH(bytea)` / `octet_length(text)` is how UTF-8 byte length is measured in PostgreSQL.

**PostgreSQL strategy**: Replace with `octet_length(key) + octet_length(value)` via dialect helper (or compute byte size in TypeScript when querying/updating scratch rows, since per-actor scratch keys are capped at `DEFAULT_SCRATCH_MAX_KEYS = 200`).

### `group_concat(expr, sep)` (SQLite-only -> PostgreSQL `string_agg(expr, sep)`)

| File | Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/storage/migrations/sqlite/003_search_trigram.sql` | L14 | `(SELECT COALESCE(group_concat(value, ' '), '') FROM json_each(c.tags))` |

**PostgreSQL strategy**: Only used in the FTS5 trigram backfill migration; replaced by `string_agg(value, ' ')` if needed or superseded by the PostgreSQL search index migration.

### `GROUP BY` Functional-Dependency Strictness

| File | Symbol / Location | SQL Snippet |
| --- | --- | --- |
| `packages/core/src/sleep/packet.ts` | `computeDreamPacket` (`changedRows`, L682, L706) | `SELECT c.id, c.type, c.title, c.status, COALESCE(cs.salience, ?), COALESCE(cs.reads_since_sleep, 0), c.updated_at FROM concepts c ... LEFT JOIN concept_stats cs ON cs.concept_id = c.id ... GROUP BY c.id` |
| `packages/core/src/sleep/packet.ts` | `computeDreamPacket` (`near_duplicates` `seedRows`, L727, L745) | `SELECT c.id, c.title, c.description, c.body, c.status FROM concepts c JOIN concept_revisions r ... JOIN changes ch ... GROUP BY c.id` |

**Why it fails in PostgreSQL**: PostgreSQL infers functional dependency for columns of `concepts` from `GROUP BY c.id` (since `c.id` is `concepts`'s primary key), **but does not infer functional dependency across the nullable side of a `LEFT JOIN`**. Selecting `cs.salience` and `cs.reads_since_sleep` in the 2 `changedRows` queries (L682, L706) without including `cs.concept_id` (or `cs.salience, cs.reads_since_sleep`) in `GROUP BY` fails with `ERROR: column "cs.salience" must appear in the GROUP BY clause or be used in an aggregate function`. By contrast, the 2 `near_duplicates` `seedRows` queries (L727, L745) select only `c.*` columns with no `LEFT JOIN` columns, so PostgreSQL's primary-key functional dependency on `concepts(id)` already covers them without changes.

**PostgreSQL strategy**: Change `GROUP BY c.id` to `GROUP BY c.id, cs.salience, cs.reads_since_sleep` on the 2 `changedRows` queries (L682, L706 — valid in both SQLite and PostgreSQL, zero behavior change). Keep the 2 `seedRows` queries (L727, L745) as-is (covered by PK functional dependency).

### Already-Portable Expressions Verified During Audit

- **`substr(str, start, len)`** (`change-service.ts:1574`, `search-service.ts:119`, `acl/sql.ts:87,91`, `public-read.ts:1671,2171,3152-3153`): PostgreSQL natively implements 1-based `substr(text, int, int)` with identical behavior for positive start/length.
- **Boolean expressions in `ORDER BY`** (`task-service.ts:818,941,951`, `inbox-service.ts:437` — e.g. `ORDER BY t.priority ASC, t.due_at IS NULL ASC, t.due_at ASC`): SQLite evaluates `IS NULL` to `0`/`1` (`0 < 1`); PostgreSQL evaluates it to `boolean` (`false < true`), producing identical `NULLS LAST` ordering in both engines.
- **`INSERT ... ON CONFLICT (...) DO UPDATE SET ... = excluded.*`** and **`ON CONFLICT (...) DO NOTHING`**: Supported identically in both SQLite 3.24+ and PostgreSQL 9.5+.

---

## 8. Parameter Placeholders (`?` -> `$1, $2, ...`)

### Why it is SQLite-specific

All runtime queries across `packages/core/src` and `packages/cli/src/connect.ts` use positional `?` placeholders. PostgreSQL's wire protocol (`pg`) requires numbered `$1`, `$2`, ... placeholders.

### PostgreSQL Strategy for #61

- Implement a small, single-pass SQL tokenizer in `PostgresStorage` that rewrites `?` to `$1`, `$2`, ... **only** when outside:
  - single-quoted string literals (`'...'`, respecting `''` escapes)
  - double-quoted identifiers (`"..."`, respecting `""` escapes)
  - PostgreSQL dollar-quoted literals (`$$...$$`, `$tag$...$tag$`)
  - line comments (`-- ... \n`) and block comments (`/* ... */`)
- Avoid using PostgreSQL's JSONB `?` existence operator in queries passed through the rewriter (use `jsonb_exists(doc, key)` or `jsonb_array_elements_text(...)` instead).
- Verify parameter count matches placeholder count and cache rewritten SQL strings in a bounded LRU map if profiling warrants it.

---

## 9. `PRAGMA` Statements & Direct `node:sqlite` Usage

### Exact Locations

| File | Symbol / Location | SQLite-Specific Code |
| --- | --- | --- |
| `packages/core/src/storage/sqlite.ts` | `openSqliteStorage` (L30-34) | `new DatabaseSync(path)`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = ${busyTimeoutMs}`, `PRAGMA journal_mode = WAL` |
| `packages/core/src/storage/desk-id.ts` | `queryDeskIdReadOnly`, `readDeskIdFromFile` (L3, L86-173) | `new DatabaseSync(location, { readOnly: true })`, `PRAGMA busy_timeout = 1000`, `?immutable=1` URI, `-wal`/`-shm` companion checks |
| `packages/core/src/storage/open.ts` | `openDatabase` (L189-221) | Always calls `openSqliteStorage()` and checks SQLite lock/FTS5 errors |

### PostgreSQL Strategy for #61

- PostgreSQL enforces foreign keys and uses WAL unconditionally; no `PRAGMA` equivalent is needed.
- Configure `lock_timeout` and `statement_timeout` via `pg.Pool` connection options or `on("connect")` session setup.
- Keep `readDeskIdFromFile()` in `desk-id.ts` as a SQLite-file-only helper (CLI local-file inspection). For PostgreSQL URLs, read `desk_id` via `readDeskId(storage)` over `Storage`.
- Introduce a backend-dispatching database opener (or `openPostgresStorage` + `openDatabase` option) without altering existing SQLite startup behavior.

---

## 10. Transactions, Locking & Savepoints

### Exact Locations

- `packages/core/src/storage/sqlite.ts`:
  - `openSqliteStorage` (L40-47): single-connection JS FIFO promise queue `enqueue()`
  - `txHandle().transaction` (L78-90): `SAVEPOINT sp_N`, `RELEASE sp_N`, `ROLLBACK TO sp_N` + `RELEASE sp_N`
  - `transaction` (L107-119): `BEGIN IMMEDIATE`, `COMMIT`, `if (db.isTransaction) ROLLBACK`
- `packages/cli/src/connect.ts` (L143): doc comment referring to `BEGIN IMMEDIATE`

### Why it is SQLite-specific & PostgreSQL Strategy for #61

1. **`BEGIN IMMEDIATE`**: SQLite-only syntax that acquires a `RESERVED` write lock immediately to prevent deadlocks when upgrading a read transaction to a write transaction. PostgreSQL uses `BEGIN` (or `BEGIN ISOLATION LEVEL ...`).
2. **Savepoints**: PostgreSQL supports standard `SAVEPOINT sp_N`, `RELEASE SAVEPOINT sp_N`, and `ROLLBACK TO SAVEPOINT sp_N` (matching `sqlite.ts`'s nested `tx.transaction()` semantics tested in `packages/core/src/storage/contract.ts`).
3. **Connection affinity**: Inside `PostgresStorage.transaction(fn)`, check out a single `PoolClient` from `pg.Pool`, run all `tx.*` calls sequentially on that client, and release it in `finally`. Never run `tx.*` calls across different pool clients.
4. **Concurrency & isolation**:
   - In `SqliteStorage`, `enqueue()` serializes all transactions on one handle so concurrent read-modify-write transactions never lose updates.
   - In `PostgresStorage`, concurrent `storage.transaction()` calls on a connection pool can overlap unless serialized (e.g., via `SELECT ... FOR UPDATE`, advisory locks, or `SERIALIZABLE` with retry). `packages/core/src/storage/contract.ts` verifies that overlapping `transaction()` calls do not lose updates or leak uncommitted writes; `PostgresStorage` should ensure clean isolation semantics (either via transaction serialization / `SERIALIZABLE` retry or documented locking strategy).
5. **Aborted transaction state (`25P02`)**: Unlike SQLite, PostgreSQL marks the entire transaction aborted after *any* SQL error; subsequent statements fail with `25P02` until `ROLLBACK` or `ROLLBACK TO SAVEPOINT`. Core code must never swallow a SQL error inside `tx` without wrapping it in a nested `tx.transaction(...)` savepoint.

---

## 11. Data Types, Collations & Return Types

### `INTEGER` Booleans (`0` / `1`)

- Columns: `tasks.ready` (`001_init.sql:104`), `sleeps.reads_scratch` (`012_sleep_scratch.sql:4`), `webhooks.disabled` (`014_webhooks.sql:11`).
- Computed flags: `CASE WHEN ... THEN 1 ELSE 0 END` (`public-read.ts:1123,1699`).
- **PostgreSQL strategy**: Keep these columns as `INTEGER` (or `SMALLINT`) with `CHECK (... IN (0, 1))` in PostgreSQL rather than `BOOLEAN`. This keeps all SQL (`WHERE disabled = 0`, `WHERE ready = 1`) and TypeScript checks (`=== 1`) 100% compatible with zero churn.

### `BLOB` vs `BYTEA`

- Columns: `blobs.data` (`002_revision_storage.sql:11`), `concept_revisions.body_delta` (`002_revision_storage.sql:15`).
- Read/write sites: `packages/core/src/concepts/revisions.ts` (`L166, L193`), `packages/core/src/retention/retention-service.ts` (`L743`).
- **PostgreSQL strategy**: Map `BLOB` to `BYTEA` in PostgreSQL DDL. `pg` accepts `Uint8Array` / `Buffer` as bind parameters and returns `Buffer` (which is a subclass of `Uint8Array`), so `gunzipSync()` and `instanceof Uint8Array` checks work unchanged.

### `REAL` Precision (`float4` vs `float8`)

- Columns: `links.weight` (`001_init.sql:60`), `concept_stats.salience` (`007_stats.sql:11`), `link_meta.weight` (`007_stats.sql:26`), `change_meta.{before_weight,after_weight,before_salience,after_salience}` (`009_sleep_meta.sql:12-17`).
- **Why it matters**: SQLite `REAL` is 64-bit IEEE-754 (`float8`), whereas PostgreSQL `REAL` is 32-bit (`float4`), causing rounding drift (e.g., `0.7` -> `0.699999988079071`) that breaks equality comparisons such as `COALESCE(before_salience, 0.5) <> COALESCE(after_salience, 0.5)`.
- **PostgreSQL strategy**: Map every `REAL` column to `DOUBLE PRECISION` (`float8`).

### `BIGINT` (`int8`) Aggregate Return Types

- In PostgreSQL, `COUNT(*)`, `COUNT(DISTINCT ...)`, and `SUM(integer)` return `bigint` (`int8`, OID `20`). By default, `node-postgres` parses `int8` as a JavaScript **`string`** (`"42"` instead of `42`).
- Affected sites: `COUNT(*)` / `SUM(...)` queries in `change-service.ts`, `scheduler.ts`, `graph-modes.ts`, `scratch-service.ts`, `public-read.ts`, `sleep-service.ts`, `retention-service.ts`.
- **PostgreSQL strategy**: Configure a custom `int8` type parser on the `pg` client/pool (`Number(val)` for values within `Number.MAX_SAFE_INTEGER`) so counts, sums, and identity IDs arrive as JS `number`s matching `SqlValue` and existing TypeScript row interfaces.

### `TEXT` Timestamps & Binary (`C`) Collation

- All timestamps are ISO-8601 UTC `TEXT` strings compared lexicographically. Keep as `TEXT` in PostgreSQL.
- **Collation warning**: SQLite sorts `TEXT` by UTF-8 byte order (`BINARY`), which code explicitly relies on:
  - `packages/core/src/sleep/packet.ts:148` (`compareId`: binary lexicographical order matching `ORDER BY id ASC`)
  - `packages/core/src/tasks/reminder-markers.ts:33` (`key >= 'task_due:' AND key < 'task_due;'` relying on ASCII `':' (58) < ';' (59)`)
- Under locale collations such as `en_US.UTF-8`, punctuation and mixed-case ordering differs from ASCII byte order!
- **PostgreSQL strategy**: Create PostgreSQL databases/schemas with `C` (or `C.UTF-8`) collation, or attach `COLLATE "C"` to `TEXT` keys/columns used in range queries and deterministic ordering.

---

## 12. Migration-by-Migration Schema & DDL Audit (`001` .. `018`)

Because SQLite migrations are immutable after release (Golden Rule / `AGENTS.md`), PostgreSQL in #61 should have its own PostgreSQL migration set (bundled via the same static `.sql` text import mechanism introduced in `packages/core/src/storage/bundled-migrations.ts`) that reaches the exact same logical schema while sharing `MIGRATION_STEPS` (`010_content_author`, `016_desk_id`).

| Migration | Portable As-Is? | SQLite-Specific Constructs | PostgreSQL Equivalent |
| --- | --- | --- | --- |
| `001_init.sql` | No | `INTEGER PRIMARY KEY AUTOINCREMENT` (`changes.id`, `concept_search.rid`, `events.seq`); nullable `links.label` inside `PRIMARY KEY (src, dst, label)`; `REAL` (`links.weight`); `CREATE VIRTUAL TABLE concepts_fts USING fts5(...)` | `INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY` (or `BIGINT ...`); `links.label TEXT NOT NULL DEFAULT ''` + `ord BIGINT GENERATED BY DEFAULT AS IDENTITY NOT NULL`; `DOUBLE PRECISION`; `tsvector` + GIN table/index |
| `002_revision_storage.sql` | No | `BLOB` (`blobs.data`, `concept_revisions.body_delta`) | `BYTEA` |
| `003_search_trigram.sql` | No | `CREATE VIRTUAL TABLE concepts_fts_tri USING fts5(... tokenize='trigram ...')`; backfill using `rowid`, `group_concat`, `json_each` | `CREATE EXTENSION IF NOT EXISTS pg_trgm;` + GIN `gin_trgm_ops` index |
| `004_task_deps.sql` | Yes | None (`CREATE TABLE`, `ON DELETE CASCADE`, `CREATE INDEX`) | Identical |
| `005_scratch.sql` | Yes | None (partial index `WHERE expires_at IS NOT NULL` is standard in PG) | Identical |
| `006_event_lease_owner.sql` | Yes | None (`ALTER TABLE events ADD COLUMN lease_owner TEXT`) | Identical |
| `007_stats.sql` | No | `REAL` (`concept_stats.salience`, `link_meta.weight`); `INSERT OR IGNORE` (L32, L44) | `DOUBLE PRECISION`; `INSERT INTO ... ON CONFLICT (...) DO NOTHING` |
| `008_sleep.sql` | No | `id INTEGER PRIMARY KEY AUTOINCREMENT` (`sleeps`) | `id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY` |
| `009_sleep_meta.sql` | No | `id INTEGER PRIMARY KEY AUTOINCREMENT` (`change_meta`); `REAL` (4 columns) | `id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`; `DOUBLE PRECISION` |
| `010_content_author.sql` | Yes | None (programmatic `afterSql` step `backfillContentAuthorReverts` uses portable SQL only) | Identical |
| `011_scheduler.sql` | Yes | None (`ALTER TABLE ... ADD COLUMN ... CHECK`, `CREATE TABLE desk_settings`) | Identical |
| `012_sleep_scratch.sql` | No | `scratch_promotions.id INTEGER PRIMARY KEY` relies on SQLite implicit rowid auto-increment (`sleep-service.ts:1117` omits `id` on `INSERT`) | `id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY` |
| `013_scratch_promotion_version.sql` | Yes | None (`ALTER TABLE`, correlated `UPDATE`) | Identical |
| `014_webhooks.sql` | Yes | None (`CREATE TABLE`, `UNIQUE`, `CHECK`, `CREATE INDEX`) | Identical |
| `015_acl.sql` | Yes | None (`CREATE TABLE acl`) | Identical |
| `016_desk_id.sql` | Yes | None (`SELECT 1;` + programmatic `afterSql` step `populateDeskId` using `ON CONFLICT(key) DO NOTHING`) | Identical |
| `017_retention_indexes.sql` | Yes | None (`CREATE INDEX IF NOT EXISTS`) | Identical |
| `018_multi_tenant_rls.sql` | No | SQLite stays single-tenant (`SELECT 1;` parity stub) | Adds `tenant_id`, composite tenant-scoped PK/UNIQUE/FK/btree indexes, and `ENABLE`/`FORCE ROW LEVEL SECURITY` (`tenant_isolation` fail-closed policy) on all 25 application tables |

**Critical `001_init.sql` gotcha — `links.label` in `PRIMARY KEY`**:
In SQLite, `PRIMARY KEY (src, dst, label)` allows `label` to be `NULL` (SQLite allows `NULL` in non-`WITHOUT ROWID` primary keys). PostgreSQL automatically marks every `PRIMARY KEY` column `NOT NULL` and rejects `NULL` inserts with `23502` (`not_null_violation`). Because `syncLinks` (`change-service.ts:2290`) already treats `NULL` and `""` as equivalent, PostgreSQL DDL should declare `label TEXT NOT NULL DEFAULT ''` and ensure inserts always pass `link.label ?? ""`.

---

## 13. Error Codes & Error Inspection

### Exact Locations

| File | Symbol / Location | SQLite Error Check |
| --- | --- | --- |
| `packages/core/src/storage/open.ts` | `isSqliteLockError` (L179-186) | `error.errcode & 0xff` in `{5, 6}` (`SQLITE_BUSY`, `SQLITE_LOCKED`) or message contains `"database is locked"` |
| `packages/core/src/storage/open.ts` | `openDatabase` (L206-211) | `/no such module: fts5/` |
| `packages/core/src/storage/desk-id.ts` | `isNoSuchTableError` (L73-75) | `/no such table:\s*desk_settings/i` |
| `packages/core/src/storage/desk-id.ts` | `isReadonlySqliteError` (L77-84) | `error.errcode & 0xff` in `{8, 14}` (`SQLITE_READONLY`, `SQLITE_CANTOPEN`) or message regex |
| `packages/core/src/concepts/change-service.ts` | `flushReadStats` (L512) | Catches and swallows best-effort write errors (comment cites `readonly DB, SQLITE_BUSY, closed`) |

### PostgreSQL SQLSTATE Mapping for #61

PostgreSQL drivers (`pg`) attach a 5-character SQLSTATE string on `error.code` rather than SQLite's numeric `error.errcode`:

| Condition | SQLite (`errcode & 0xff` / message) | PostgreSQL (`error.code` SQLSTATE) |
| --- | --- | --- |
| Unique / PK violation | `19` (`SQLITE_CONSTRAINT_UNIQUE` / `PRIMARYKEY`) | `23505` (`unique_violation`) |
| Foreign key violation | `19` (`SQLITE_CONSTRAINT_FOREIGNKEY`) | `23503` (`foreign_key_violation`) |
| Check constraint violation | `19` (`SQLITE_CONSTRAINT_CHECK`) | `23514` (`check_violation`) |
| Not-null violation | `19` (`SQLITE_CONSTRAINT_NOTNULL`) | `23502` (`not_null_violation`) |
| Lock / busy / deadlock / serialization conflict | `5` (`SQLITE_BUSY`), `6` (`SQLITE_LOCKED`) | `55P03` (`lock_not_available`), `40P01` (`deadlock_detected`), `40001` (`serialization_failure`) |
| Undefined table | `"no such table: ..."` | `42P01` (`undefined_table`) |
| Read-only database / transaction | `8` (`SQLITE_READONLY`) | `25006` (`read_only_sql_transaction`) |
| Aborted transaction (PG-only) | N/A | `25P02` (`in_failed_sql_transaction`) |

Keep SQLite `errcode` checks isolated in the SQLite opener/adapter and add corresponding PostgreSQL SQLSTATE translation inside the PostgreSQL storage/opener module.

---

## 14. Multi-Tenant `tenant_id`, Fail-Closed RLS & `onConflictTarget` (#64)

### Schema & Fail-Closed RLS (`018_multi_tenant_rls.sql`)

- **PostgreSQL (`packages/core/src/storage/migrations/postgres/018_multi_tenant_rls.sql`)**:
  - Adds `tenant_id TEXT COLLATE "C" NOT NULL` to all 25 application tables (every table except `schema_migrations`), backfilling pre-existing rows with `'default'` during the migration and then switching each column `DEFAULT` to `NULLIF(current_setting('app.tenant_id', true), '')` so subsequent inserts fail closed whenever `app.tenant_id` is unset or empty.
  - Rebuilds all primary keys, unique constraints, foreign keys (preserving `ON DELETE CASCADE`), and secondary btree indexes with `tenant_id` as the leading column so multiple tenants can use identical concept, actor, project, task, tag, scratch, and webhook IDs without collisions. Existing `concept_fts` GIN indexes stay intact.
  - Applies `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and a fail-closed `tenant_isolation` policy (`FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')) WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))`) on all 25 tables.
- **SQLite (`packages/core/src/storage/migrations/sqlite/018_multi_tenant_rls.sql`)**:
  - Clean no-op parity stub (`SELECT 1;`) keeping local SQLite desks single-tenant while maintaining 1:1 migration numbering across engines.

### Transaction-Scoped `SET LOCAL app.tenant_id` in `PostgresStorage`

- `openPostgresStorage({ tenantId })` (`packages/core/src/storage/postgres.ts`) defaults `tenantId` to `"default"` for single-tenant compatibility, accepts a non-empty NUL-free tenant string, or accepts `null` (skipping tenant scoping for admin DDL handles and fail-closed tests).
- Whenever `tenantId !== null`, every statement (`run`, `all`, `get`, `exec`) and explicit `transaction()` runs inside `BEGIN ... COMMIT/ROLLBACK` on a checked-out `PoolClient` after executing `SELECT set_config('app.tenant_id', $1, true)` (transaction-scoped `SET LOCAL app.tenant_id`). Because the setting is transaction-local (`is_local = true`), it clears automatically when the transaction ends and cannot leak across pooled connections; clients whose `BEGIN`/`set_config` or `ROLLBACK` fails are destroyed rather than returned to the pool.

### `onConflictTarget` Dialect Helper (`packages/core/src/storage/dialect.ts`)

- Because PostgreSQL prefixes every primary key and unique constraint with `tenant_id`, explicit `ON CONFLICT (<cols>)` clauses in SQLite-style upserts fail on PostgreSQL unless `tenant_id` is included in the arbiter index specification.
- `onConflictTarget(dialect, ...columns)` renders `(<col1>, ...)` on SQLite and `(tenant_id, <col1>, ...)` on PostgreSQL. All explicit `ON CONFLICT (...) DO UPDATE` / `DO NOTHING` upserts in `@loredesk/core` route through `onConflictTarget()` so core services stay dialect-neutral and never expose `tenant_id` in SQL filters or returned DTOs.

---

## Recommended Implementation Order for #61

1. **Dialect-neutral quick wins (safe for both SQLite & PG)**:
   - Replace the 7 runtime `INSERT OR IGNORE` calls with `INSERT ... ON CONFLICT DO NOTHING`.
   - Switch `openChange` to `INSERT INTO changes (...) VALUES (...) RETURNING id`.
   - Fix `GROUP BY c.id, cs.salience, cs.reads_since_sleep` in `sleep/packet.ts`.
   - Normalize `links.label` to `""` (never `NULL`).
2. **PostgreSQL storage adapter (`PostgresStorage`)**:
   - Implement `Storage` over `pg.Pool` with `?` -> `$n` rewriter, `int8` parser, `PoolClient`-bound transactions + `SAVEPOINT`s, and `lastInsertRowid` support.
   - Run `defineStorageContractTests("postgres", ...)` from `packages/core/src/storage/contract.ts` against a real PostgreSQL instance.
3. **PostgreSQL schema & dialect helpers**:
   - Add bundled PostgreSQL migrations (`001`..`017` equivalents using `BYTEA`, `DOUBLE PRECISION`, `GENERATED BY DEFAULT AS IDENTITY`, `links.ord`, `C` collation, `tsvector` + `pg_trgm`).
   - Extract thin dialect helpers for JSON queries (`json_extract` / `json_each`), `links` ordering/broken-link queries, `instr()`, and scratch byte-length (`octet_length()`).
4. **PostgreSQL search & sleep candidate backend**:
   - Wire `pgWordRetriever`, `pgTrigramRetriever`, `indexConcept` (PG variant), and `findNearDuplicatePartners` (PG variant) into `Desk`.
