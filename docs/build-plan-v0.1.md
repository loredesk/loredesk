# Loredesk v0.1 – build plan

Note (2026-12-16): the product specification lives in `docs/spec.md`. `README.md` is the marketing page and quickstart. Where this plan says the README must stay true or be updated for a contract, that means `docs/spec.md`.


Goal of v0.1: `npx loredesk` works end to end, for a personal, a business and a dev desk. An agent in Claude Code can orient, search, read, write versioned knowledge, create projects and tasks for agents or humans, claim them, block on a human and pick up the answer from its inbox. A human can do their part in the web UI. Everything round-trips to a valid OKF bundle.

Out of scope for v0.1: sleep mode, webhooks, multi-user tokens, cloud. The schema for those arrives with v0.2 migrations.

Each task below is sized for one coding-agent session. Every task ends with `pnpm check` green and the README still true. Tasks inside a milestone can run in parallel only where marked ∥.

---

## M0 – Scaffold (½ day)

**T0.1 Monorepo skeleton**
pnpm workspace with `core`, `server`, `cli`, `ui`, `client`, `sleeper` (empty placeholder), strict TS, ESM, Biome, vitest, `pnpm check` script, GitHub Actions running `pnpm check` on Node 22 and 24.
*Done when:* CI is green on an empty test per package; `packages/sleeper` is excluded from the published `loredesk` package.

**T0.2 Dependency guard**
CI script that fails if any package other than `sleeper` depends (directly or transitively) on known AI SDKs (`@anthropic-ai/*`, `openai`, `ai`, `@google/genai`, `langchain*`).
*Done when:* adding `openai` to `core` fails CI.

---

## M1 – Storage and versioned concepts (2–3 days)

**T1.1 Storage layer and migrations**
Async `Storage` interface (`run`, `all`, `get`, `transaction`), `node:sqlite` implementation, migration runner, migration `001_init.sql` with `actors`, `changes`, `concepts`, `concept_revisions`, `tags`, `links`, `concepts_fts`, `projects`, `tasks`, `events`. `Clock` interface with real and fake implementations.
*Done when:* fresh DB migrates; re-running is a no-op; FTS5 query works in a test.

**T1.2 Ids and frontmatter mapping** ∥
`ids.ts` (validation, reserved names, task id generator), `frontmatter.ts` (OKF fields ↔ columns, `loredesk:`/`task:`/`project:` namespaces, `extra` passthrough).
*Done when:* property tests show parse → serialize keeps all unknown keys; reserved ids rejected.

**T1.3 Link extraction** ∥
Parse Markdown with `mdast-util-from-markdown`, resolve relative links to concept ids, ignore external URLs, keep anchor text as `label`.
*Done when:* tests cover `../a/b.md`, `./c.md`, links with anchors and titles, external links, links inside code blocks (ignored).

**T1.4 ChangeService: write and read**
`write` (create/update with `expected_version`, status, author), `read` (by ids, backlinks), FTS sync, link refresh, event append, all in one transaction.
*Done when:* `VERSION_CONFLICT` on stale version; links and backlinks correct after edits; FTS finds updated text and not removed text.

**T1.5 History, diff, revert, tags, as_of**
`history(id)`, `diff(id, v1, v2)` (unified diff of body + frontmatter changes), `revert(change)` and `revert(id@version)` as new changes, tombstone deletes, `tag(name)`, `as_of` resolution (change id, tag, ISO date) for `read` and `search`.
Revision storage is scale-ready from day one: body stored once per distinct content hash in a `blobs` table (gzip), a full snapshot every 10th version and only diffs in between.
*Done when:* the history test scenario from AGENTS.md passes, including reverting a multi-concept change; a test with 1000 small edits to one concept keeps history under 5% of the naive full-snapshot size.

**T1.6 Search (lexical, multilingual)**
Two FTS5 indexes over title, description, tags and body: `unicode61 remove_diacritics 2` for whole words and `trigram` for partial matches, so Polish inflection (`rabat`, `rabatu`, `rabaty`) and typos still hit. Scores fused with Reciprocal Rank Fusion; title and description weighted above body. Filters (`type`, `tags`, `under`, `include_drafts`), snippets, `limit`. A `Retriever` interface so v0.2 can add a vector retriever into the same fusion without touching callers.
*Done when:* tests assert ordering and filters, drafts hidden by default, and a Polish fixture finds `rabatu` for query `rabat` and `faktura` for `faktury`.

---

## M2 – Projects, tasks, inbox (2 days)

**T2.1 Actors and project service**
Local single-user mode: actors created on first use from `--as`. `project_create`, project fields mapped into the concept.
*Done when:* project appears as `type: Project` concept and in `projects` table.

**T2.2 Task state machine**
Transition table (`open`, `claimed`, `blocked`, `done`, `cancelled`), `task_create` (incl. `blocks` → parent goes `blocked`), `task_claim` (explicit id or next best: assignee me or null, priority, due), leases with expiry check on every read path, `task_update` (release, done with required `result`, cancel, comment, reassign, extend lease), unblocking parents when all blocking subtasks are done.
*Done when:* concurrency test (two claimers) and the full "agent asks human" scenario pass with a fake clock.

**T2.3 Inbox and orient**
`inbox(since)` with the relevance rules from the README (assigned to me, created by me, blocked on, comments), `orient` (sections with counts from top-level folders, my open tasks, cursor, recent changes).
*Done when:* scenario test: agent creates blocking task for human → human completes → agent's inbox shows `task.unblocked` once.

**T2.4 task_claim context**
Return concepts linked from the task body (read for the caller), capped at 10, ordered by link position.
*Done when:* test with a task linking three concepts and one broken link.

**T2.5 Task hierarchy with configurable kinds**
`projects.kinds` (ordered list, default `["task"]`), `tasks.kind` and `tasks.parent_id`. A child's kind must rank lower than its parent's (`INVALID_KIND` otherwise). Roll-up: `read` of a parent returns child counts by state and percent done; a parent auto-completes when all children are done or cancelled (event `task.done` with `auto: true`). `task_claim` accepts `kind` and `project` filters so a coding agent asks only for leaf `task`s. Exported in `task:` frontmatter as `kind` and `parent`.
*Done when:* an epic → 2 stories → 5 tasks fixture rolls up correctly, wrong-order kinds are rejected, and the queue never hands out an epic when filtered by `kind: task`.

**T2.6 Dependencies and the ready queue**
`task_deps` table, `depends_on` in `task_create` and `task_update` (add/remove), cycle detection on insert (`CYCLE_DETECTED`), `tasks.ready` maintained in the same transaction when a dependency is done, cancelled or removed (event `task.ready`). `task_claim` without id returns only ready tasks; with an explicit id on an unready task it fails with `NOT_READY`. `refs` field stored and exported (no GitHub integration yet).
*Done when:* a diamond-shaped DAG (A → B, A → C, B+C → D) releases tasks in the right order to three racing claimers, and a cycle is rejected without partial writes.

These three relations stay separate on purpose: `parent` is structure, `depends_on` is order, `blocks` is someone waiting for an answer. Tests cover a task that has all three.

**T2.7 Agent scratchpad (short-term memory)**
Table `scratch(actor, scope, task_id, key, value, expires_at, updated_at)`, outside OKF, not versioned, visible only to its owner (and to the sleeper role in v0.2, opt-in). Two scopes: `agent` (default TTL 7 days) and `task` (lives with the task; returned by `task_claim` so a resumed agent gets its working state back). Quotas per actor: 1 MB and 500 keys, error `SCRATCH_QUOTA`. Expired rows purged lazily on access and by a periodic sweep. New MCP tool `scratch({ op: get|set|list|delete, key?, value?, ttl?, task? })`, the 10th tool; README updated.
*Done when:* the "agent asks human" scenario stores working state in task scope before blocking and gets it back on `task_claim`; another actor cannot read it; quota and TTL tests pass with the fake clock.

---

## M3 – OKF import/export (1–2 days) ∥ with M2

**T3.1 Fixtures**
`fixtures/okf/`: a minimal bundle, a Google-style bundle (`references/`, `type: Reference`), an edge-case bundle (unknown types, extra keys, broken links, no `index.md`, nested folders, non-ASCII bodies), a plain Markdown folder without frontmatter.

**T3.2 Import**
Walk a directory, skip `index.md`/`log.md` content as concepts, default `type: Concept` for files without frontmatter (configurable), one `import` change for the whole bundle, report of warnings.
*Done when:* all fixtures import without errors; warnings list broken links.

**T3.3 Export**
Write concepts as files, regenerate `index.md` (by folder, with section descriptions) and `log.md` (from events, newest first, `YYYY-MM-DD` headings), set `okf_version: "0.1"` on root index, `--as-of` support, optional `--include-drafts`.
*Done when:* golden round-trip tests are empty diffs for every fixture.

---

## M4 – Interfaces (2–3 days)

**T4.1 Contracts**
zod schemas for all 10 tools exactly as in the README, error mapping table, JSON Schema generation for MCP.
*Done when:* a test compares generated tool list and input schemas to a checked-in snapshot.

**T4.2 MCP server** (stdio + Streamable HTTP at `/mcp`)
Thin adapters over core, actor from `--as` (stdio) or header (HTTP, local mode). Single writer: `loredesk mcp` (stdio) does not open the database itself when a server is running; it proxies to it over HTTP, and only starts an embedded server when none is found. Ten agents never fight over the SQLite write lock.
*Done when:* contract tests for every tool and every documented error code pass through a real MCP client.

**T4.3 REST API** ∥
Hono routes from the README table (v0.1 subset: no webhooks, no sleeps), `If-Match` for writes, export as `.tar.gz`.
*Done when:* contract tests mirror the MCP ones over HTTP.

**T4.4 CLI**
`loredesk` (serve), `mcp`, `import`, `export`, `actor add`, `tasks --mine`, `history`, `diff`, `revert`, `tag`. Flags and `LOREDESK_*` env vars. Friendly first-run output with the `claude mcp add` line printed.
*Done when:* `pnpm e2e` passes.

**T4.5 Client package** ∥
`@loredesk/client`: typed REST client generated from contracts. Used by e2e and later by the sleeper.

---

## M5 – Web UI (2–3 days) ∥ with M4 after T4.3

Minimal, fast, keyboard-friendly. Four screens:

1. **Home** – sections from `orient`, search box, recent changes.
2. **Concept** – rendered Markdown, frontmatter panel, backlinks, history with diff, revert button, edit (textarea + preview is enough for v0.1), publish draft.
3. **My tasks** (human queue) – tasks assigned to the current human, answer form (writes `result` + `done`), comment, reassign.
4. **Projects** – list and project page with its tasks by state.
5. **Graph** – two views over one endpoint, `GET /api/v1/graph?center=&depth=&as_of=&folders=&types=` (nodes with type, folder, salience, reads; edges with weight and kind; capped at 2,000 nodes with a `truncated` flag):
   - *Local graph* in the concept side panel: 1–2 hops around the open concept, click to navigate. This is the functional one.
   - *Explore*: the whole desk colored by folder, node size by salience, line width by link weight, orphans as dashed rings, filters, and an `as_of` time slider with play that replays how the base grew. This is the launch GIF.
   Rendering with sigma.js + graphology (WebGL), in `packages/ui` only. No MCP tool for the graph: agents use `read` with backlinks and `search`.

*Done when:* a human can complete the "agent asks human" scenario entirely in the UI; the Explore graph renders 5,000 nodes from a generated fixture at interactive frame rates and the time slider replays a fixture's history; checked with a browser tool.

---

## M6 – Launch readiness (1–2 days)

**T6.1 Packaging** – single `loredesk` npm package with built UI, `bin`, Node engines field, cold `npx` start under 3 s on a laptop.
**T6.2 Demo** – scripted demo (seed bundle + Claude Code session script) and `docs/demo.gif` for the README.
**T6.3 Examples** – `examples/`: Claude Code setup, Codex setup, a 50-line polling runtime in TypeScript.
**T6.4 Repo hygiene** – LICENSE (MIT), CONTRIBUTING, issue templates, `good first issue` labels on 5 small tasks, GitHub topics (`mcp`, `okf`, `ai-agents`, `knowledge-base`, `sqlite`).
**T6.6 Templates**
`loredesk init --template personal|dev|business`. Each template is an OKF bundle in `templates/<name>/` plus `loredesk.template.json` (project kinds, sample tasks, suggested actors, recommended flags). `personal`: `home/`, `family/`, `finance/`, `health/`, `contracts/`, `preferences/`, kinds `area → goal → todo`, sample recurring items written as plain tasks with a note (recurrence arrives in v0.2). `dev`: `conventions/`, `environments/`, one sample project with ADRs, kinds `epic → story → task`, a small DAG. `business`: `company/`, `offer/`, `clients/`, `processes/`, `decisions/`, an approval flow example.
*Done when:* each template inits, imports and passes the OKF round-trip test; README demo uses `personal` or `business`, a second short demo uses `dev`.

**T6.5 Release** – tag `v0.1.0`, npm publish, GitHub release notes, launch post draft (X, HN "Show HN", r/LocalLLaMA, Polish dev communities).

---

## Scale guardrails (decided now, built across v0.1 and v0.2)

Benchmark on a 2-core machine with `node:sqlite`: 100k concepts of ~2 KB and 500k revisions → ~1.2 GB database, full-text search p50 ~1 ms / p95 ~2 ms, ~3,400 versioned write transactions per second. SQLite is not the bottleneck; history size and agent context are.

| Risk | Decision | When |
|---|---|---|
| History grows fastest | content-hash dedupe, snapshot every 10 versions + diffs | v0.1 (T1.5) |
| Many agents, one writer | WAL, `busy_timeout`, stdio MCP proxies to the running server | v0.1 (T4.2) |
| Agents drown in context | `orient` progressive disclosure, hard result limits, ranking by salience | v0.1 limits, v0.2 salience |
| History retention | drafts and intermediate versions older than 30 days squashed to daily points; tags and published versions kept forever | v0.2 |
| Events table | 90 days in DB, older archived to a file (R2 in cloud) | v0.2 |
| Dream packet cost | computed only for changes since the last sleep, never the whole base | v0.2 |
| Cloud size | many Cloud desks in one shared PostgreSQL database, isolated per tenant (originally planned as one D1 database per desk; superseded, see `docs/spec.md`) | v0.3 |
| Beyond one SQLite | Postgres adapter behind the async `Storage` interface when a single desk passes ~10 GB of live data or needs writers on many machines | later |

---

## Next: v0.2 (sleep and hybrid search), for orientation only

1. Migrations starting at `007_` (`007_stats.sql` for `concept_stats`, `sections`, `link_meta`; `008_+` for `sleeps`, `webhooks`, `acl`, `embeddings_queue`; `001_init`..`006_event_lease_owner` shipped in v0.1 and `links.weight`/`kind` are already in `001_init.sql`).
2. Usage tracking (reads, task citations) and ranking `lexical RRF × salience × recency × usage`.
3. Dream packet computation (trigram near-duplicates, orphans, broken links, hot, stale, cold).
4. `sleep_begin` / `sleep_apply` / `sleep_end`, guardrails, dream journal concept, `sleep.due` triggers.
5. Sleeper sees scratchpads (opt-in) and promotes recurring notes into draft concepts; retention and events archive from the table above.
6. **Hybrid search, optional:** `sqlite-vec` loaded into `node:sqlite` (verified: 100k × 384-dim vectors, brute-force kNN ~35 ms). Pluggable `Embedder`: `@loredesk/embed-local` (multilingual model via transformers.js, no API key, off by default) or an API embedder with your key. Embeddings computed by a background queue, so writes stay fast; concepts without a vector fall back to lexical. Vector results join the same RRF fusion. In the cloud the same interface maps to Cloudflare Vectorize. Core still never calls an LLM.
7. Webhooks with HMAC signatures, actor tokens, `--agent-writes draft`.
8. `loredesk-sleeper` reference agent with `--dry-run` and budget cap; second GIF for the README.
9. **Time:** `remind_at` and `recur` (RRULE) on tasks. A scheduler inside the server (no LLM) emits `task.remind` and `task.due`, and on completion of a recurring task creates the next occurrence (`task.recurred`), carrying over body, assignee and task-scope scratch if asked. Timezone per desk.
10. **Path-prefix ACL:** `acl(actor, prefix, access)` with longest-prefix-wins, enforced in core for every read, search, write, export and inbox event. `personal` template ships rules that hide `finance/` and `health/` from non-owner agents. Tests: an actor without access gets `NOT_FOUND` (not `FORBIDDEN`) so it cannot probe for hidden ids.
11. **Notifications:** first-party webhook recipes for Telegram and ntfy with reply-to-answer for human tasks (the reply becomes `task_update` with `result`), so humans can live on their phone instead of the web UI.
12. **GitHub recipe for `dev`:** webhook receiver that matches PRs to tasks via `refs` or a `tasks/t-xxxxxx` mention and marks them done on merge.
13. **Graph modes that do work, not just look good:**
    - *Last night*: the sleep change drawn on the graph (merged nodes collapsing, new and reweighted links, archived nodes fading), each with its `why`, plus Undo per operation.
    - *Health*: orphans, islands, broken links and near-duplicate pairs highlighted, each with "fix" or "hand to the sleeper" (creates a task).
    - *Agent view*: pick an actor, see only what its ACL lets it read. The fastest way to check that the shopping agent can't see `finance/`.
    - *Usage*: heat by reads and task citations over a period, to find load-bearing knowledge and dead weight.

---

## Rough total

v0.1: about 12–16 focused days of agent-assisted work (hierarchy, dependencies and templates add ~2 days), critical path M1 → M2 → M4 → M6.
