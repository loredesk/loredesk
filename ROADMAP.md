# Roadmap

This page summarizes what has shipped in Loredesk through **v0.9.0** (see [CHANGELOG.md](CHANGELOG.md)) and what is planned next. It follows the [Roadmap section of the specification](docs/spec.md#roadmap). Planned items are not available yet, and their order or scope can change. Loredesk does not attach dates to planned work.

## Shipped (v0.1 – v0.9.0)

All of the capabilities below are shipped and available in [`loredesk`](https://www.npmjs.com/package/loredesk) (`npx loredesk`):

### v0.1.x (released)

- SQLite store (`node:sqlite`) with automatic versioning: history, diff, revert, and `as_of` reads.
- Multilingual lexical search (FTS5 BM25 + trigram) and agent scratchpads.
- Task hierarchy with configurable kinds, and a dependency DAG with a ready queue.
- The agent–human loop: an agent creates a blocking task for a human and picks up the answer from its `inbox`.
- MCP server (stdio and Streamable HTTP) and REST API.
- Actor tokens and external agent connect: `local`, `token`, and `--public-read` auth modes, plus `loredesk connect`.
- Draft-only mode for agents (`--agent-writes draft`), OKF import/export, starter templates, usage stats/sections, and optional Web UI with local and Explore graphs.

### v0.2.x (released)

- **Sleep Mode protocol & dream journal:** deterministic dream packets, consolidation ops, draft/human-edit protection, opt-in scratchpad promotion, and atomic single-change rollback.
- **Salience-aware ranking** as a search tie-breaker, link weights in backlinks and `task_claim` context, and concept-page salience bar gated on real sleep data.
- **Reminders, due events, RRULE recurring tasks, and optional IANA desk timezones** (`loredesk timezone`).
- **Path-prefix ACL** for token-authenticated actors and anonymous `--public-read` visitors (`agent:anonymous`), plus indexable public HTML pages (`/p`, `/sitemap.xml`, `/robots.txt`).
- **Outbound webhooks** with anti-replay HMAC-SHA256 signatures and IP-pinned SSRF protection, plus standalone Slack and GitHub webhook receiver examples in `examples/`.
- **Offline importers** (`loredesk import --from obsidian|notion|confluence`), one-click MCP install links, Gemini CLI extension, Claude Desktop `.mcpb` bundle, composite GitHub Action (`action.yml`), and standalone agent framework examples.
- **Graph modes:** `last-night`, `health` (orphans, islands, duplicates with versioned fixes), `agent-view`, and usage `heat`.
- **Opt-in history retention & JSONL events archive** (`loredesk retention`).

### v0.3.0 (released)

- **Hybrid search:** optional pure-TypeScript hybrid FTS + vector search with RRF fusion and fail-open lexical fallback (`loredesk embed`, zero native dependencies).
- **PostgreSQL 17 storage backend:** `PostgresStorage` over `pg` with portable SQL dialect, PostgreSQL migrations, and full FTS + `pg_trgm` ranking parity alongside SQLite.
- **Headless API & HTTP sidecar:** `--headless`, `--no-mcp`, `--auth`, `LOREDESK_ADMIN_TOKEN`, admin REST CRUD, OpenAPI 3.1.0 (`/api/v1/openapi.json`), typed zero-dependency TypeScript client (`createLoredeskClient`), streaming OKF `.tar.gz` import (`POST /api/v1/import`), and live ACL-filtered SSE (`/api/v1/events/stream`).
- **Self-hosted remote MCP over HTTPS & OAuth 2.1:** single-tenant OAuth 2.1 authorization server (PKCE `S256`, RFC 9728/8414/7591 discovery) and HTTPS/CORS helpers.
- **Optional ACL body redaction** (`loredesk acl redact-bodies`).
- **Public desk badges, iframe embeds, and `loredesk clone`**, plus MCP `initialize` instructions, `waiting_on` in `orient`, CLI `search`/`write`, and responsive 390px mobile Web UI.

### v0.5.0 (released)

- **Zero-friction onboarding & diagnostics:** 1-command `loredesk connect` auto-setup (Claude Code, Cursor, Codex, Gemini CLI), `loredesk import` for Markdown folders, `CLAUDE.md`/`AGENTS.md`, Obsidian provenance, and GitHub issues, first-run `orient` (`getting_started`) & live SSE UI refresh, and `loredesk doctor` / `loredesk status`.
- **Reference Sleep Mode runner & Morning Brief:** `loredesk-sleeper` engine and `loredesk sleep run` (bring your own provider/API key or local Ollama), salience/freshness/confidence ranking, and the Morning Brief Web UI (`/sleep`) + `sleep_review` safe approval and atomic revert flow.
- **Webhook notifications & signed inbound replies:** Slack, Discord, and generic webhooks with `blocking_human` filtering and cryptographically verified inbound replies (`POST /api/v1/webhooks/:id/reply`).

### v0.6.0 (released)

- **Projects & Roadmap:** `Epic → Story → Task` hierarchy with collapse-all epics, project filters, schedule metadata, and the Roadmap timeline view.
- **Multi-agent coordination & handoffs:** live `/agents` SSE coordination view, atomic `task_handoff`, and `waiting_on` dependency chains.
- **Fast 390px Mobile Inbox** with 1-tap approvals and agent answers, cool-slate Dark Mode redesign, and **Web UI & CLI self-upgrade** (`loredesk version --check`, `loredesk upgrade`, `/settings` Version & Updates).

### v0.7.0 – v0.7.4 (released)

- **Sleep Mode Web UI setup & encrypted local key vault:** inline Morning Brief setup and Settings → Credentials / Vault (`AES-256-GCM` in `~/.loredesk/vault.enc` outside `lore.db`, OS Keychain / keyfile fallback, write-only masked API, OpenAI `max_completion_tokens` & reasoning-model compatibility).
- **Curated starter desk packs** (`saas-engineering`, `solo-founder`, `product-research`) and hardened `loredesk clone`.
- **Human task closure flow:** `loredesk task done|approve|dismiss`, MCP `task_propose_done`, and Web UI Pending closures with 1-click approval.
- **OKF page diff & 1-click append-only rollback** (agent vs human revisions) and **`loredesk push`** for remote OKF desk push.
- **My tasks R2 overhaul:** collapsible per-card comments, full-width split-pane with Activity rail, compact **My tasks project filter**, and updated sidebar navigation.
- **GFM Markdown tables** in the Web UI, **explicit task & epic ordering (`sort_order` / `task_reorder`)**, **hierarchical Graph `Filter tree` & project clustering** (`Color by: Project | Folder`), **one-click `Export .tar.gz` desk backup** in Settings (`GET /api/v1/export`, fail-closed in `--public-read`), and **opt-in base-path & external host-chrome UI meta hooks** for embedding the Web UI under a subpath or external shell.

### v0.8.0 – v0.8.3 (released)

- **MCP tool titles & annotations:** human-readable `title` and MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 31 MCP tools (28 standard + 3 sleeper) on HTTP `/mcp` and stdio `tools/list`.
- **Official Claude Plugin bundle (`plugins/loredesk/`) & automated `.mcpb` GitHub Release assets:** Claude Plugin Directory bundle with `.claude-plugin/plugin.json`, version-pinned `.mcp.json`, `skills/loredesk/SKILL.md`, `README.md`, and `LICENSE`, plus automated `loredesk-<version>.mcpb` release attachments for Claude Desktop.
- **OKF v0.2 specification support:** full OKF v0.2 export/import with automatic OKF v0.1 import fallback.
- **Explicit task IDs, transactional MCP `okf_import`, and archive root stripping:** optional `id` + `on_conflict: "error" | "skip"` in `task_create`, transactional `okf_import` MCP tool (`dry_run`, default `skip_existing`, SQLite + PostgreSQL), automatic single root folder stripping for `.zip`/`.tar.gz` imports, and `loredesk import --on-conflict skip|overwrite`.
- **Security & release hardening:** default `agent:local` MCP actor (blocking unverified `human:*` spoofing with `401`), verified human task approvals, `SECURITY.md`, and npm `--provenance` publishing.
- **Task pagination, search & filters (v0.8.1):** `task_list` pagination (`offset` / `cursor`) with `total`, `has_more`, and `next_cursor` for desks with more than 500 tasks, `GET /api/v1/tasks/{id}`, direct `/tasks?selected=<id>` loading without falling back to another task, server-side ID-first search and Project / Status / Assignee / Priority filters on `/tasks`, and clickable task `url` values in MCP task tools.
- **Reopening done tasks (v0.8.2):** reopening `done` tasks with `task_update(state: "open")` (`done` → `open`, `task.reopened`) with cascading reopen of `done` ancestors in the same transaction, and attaching children to a `done` parent via `task_create` / `task_update`, which auto-reopens the parent and its `done` ancestors when the child is unfinished, while `cancelled` stays terminal and is still rejected as a parent.
- **Server-side My tasks tabs & counts (v0.8.3):** optional `tab`, `tab_actor`, and `include_tab_counts` (`tab_counts`) on `task_list` / `GET /api/v1/tasks`, applied before pagination, so the **My tasks** tabs, their counts, and per-tab **Load more** stay correct beyond 100 tasks; the sidebar **My tasks** badge matches the `Needs you` tab 1:1 (including `blocked` tasks assigned to you); the app shell and project views paginate through all tasks instead of stopping at 200 / 500. Also updated npm `homepage` / description and MCP Registry `websiteUrl` to `https://loredesk.ai`.

### v0.9.0 (released)

- **OKF frontmatter export of salience and link weights/kinds:** preserve `concept_stats.salience` and `link_meta` weights/kinds in exported OKF bundles.
- **Additional notification channels out of the box:** Telegram, ntfy, and email notifications with reply-to-answer for human tasks
- **Git sync:** automatically mirror an exported OKF bundle to a Git repository on publish (CI import/export already ships via `action.yml`).
- **Light & dark Web UI style refresh:** calm editorial styling for both themes, without changing UX or layout.

## Planned (not shipped yet)

There are currently no planned open items from the specification roadmap. See [GitHub issues](https://github.com/loredesk/loredesk/issues) for further work.

## Help wanted

Comment on an open issue before starting so a maintainer can confirm the approach:

- Open [`good first issue`](https://github.com/loredesk/loredesk/labels/good%20first%20issue) issues
- Open [`help wanted`](https://github.com/loredesk/loredesk/labels/help%20wanted) issues

## Propose an idea

Open a [feature request](https://github.com/loredesk/loredesk/issues/new?template=feature_request.yml) and describe the problem and your proposed change. Search [existing issues](https://github.com/loredesk/loredesk/issues) first. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.

## Feature ideas

Ideas we are exploring, not commitments. Nothing here is scheduled or assigned to a version, and an idea can change or be dropped. This section is separate from the items listed above.

### 1. Numbers and time series, with a simple stats engine

**Why:** we want to run this project's own P&L in Loredesk, recording costs and revenue over time and computing simple statistics from them. The same store would hold other numbers, such as GitHub stars, npm downloads, signups or experiment results. It has to be very flexible: no fixed set of metrics, units or dimensions.

**Sketch:**

- **User-defined metrics (series):** any name, unit or currency, and optional tags or dimensions, for example `category=infra` or `channel=x`. A series can optionally belong to a project.
- **Data points:** a timestamp, a value, and an optional note or source. A point can link to a concept or a task, so a number stays connected to the knowledge behind it.
- **Agent-first:** every definition, write and query is possible through MCP, for example `metric_define`, `metric_record` and `metric_query`, with matching REST endpoints under `/api/v1`. Everything can be done without the UI.
- **Stats:** sum, count, average, min and max; grouping by period (day, week, month) and by tag; running totals; period-over-period change; and simple derived series, such as revenue − costs = P&L, or ratios such as LTV/CAC.
- **Same change model:** defining a metric, recording a point or correcting one is part of a change, so values are auditable and revertible, and readable `as_of` a change, like concepts today.
- **Public-read:** a series is private or published. On a `--public-read` desk, anonymous visitors see only published series and their points, under the same redaction rules as drafts.
- **Optional UI:** a small, read-only chart.

**Open design question: compute in the database or in an engine?** The recommended direction is a hybrid: push basic aggregates and grouping down to SQLite SQL, and compute median, percentiles and derived formulas in a small TypeScript layer.

**Other open questions:**

- Are metric definitions concepts (versioned, linkable, part of the OKF export) or separate tables?
- Do dimensions live on the series, on each point, or both?
- Which time zone and week start define day, week and month buckets?
- Are values in different currencies kept as recorded, or converted? Exchange rates would themselves be a series.
- How does recording stay idempotent, so a retried write does not double-count?
- Should there be bulk import, for example from CSV?
- How do time-series revisions fit OKF export and git sync?

Have another idea? Anyone can propose ideas and upvote them in [GitHub Discussions → Ideas](https://github.com/loredesk/loredesk/discussions/categories/ideas); [GitHub issues](https://github.com/loredesk/loredesk/issues/new?template=feature_request.yml) stay for concrete feature requests.
