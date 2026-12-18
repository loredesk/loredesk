# Roadmap

This page summarizes where Loredesk is and what is planned next. It follows the [Roadmap section of the specification](docs/spec.md#roadmap). Planned items are not available yet, and their order or scope can change. Loredesk does not attach dates to planned work.

## v0.1 (released)

[v0.1.0](https://github.com/loredesk/loredesk/releases/tag/v0.1.0) is released and available on npm as [`loredesk`](https://www.npmjs.com/package/loredesk). It ships:

- SQLite store with automatic versioning: history, diff, revert and `as_of` reads.
- Multilingual lexical search and agent scratchpads.
- Task hierarchy with configurable kinds, and a dependency DAG with a ready queue.
- The agent–human loop: an agent creates a blocking task for a human, and picks up the answer from its `inbox`.
- 21 MCP tools (stdio and HTTP) and a REST API.
- Actor tokens and external agent connect: `local` and `token` auth modes, and `loredesk connect`.
- Draft-only mode for agents (`--agent-writes draft`): agents write drafts and a human publishes them.
- OKF import and export, and starter templates.
- Optional web UI with token login in `token` mode, local graph and Explore graph with time travel.

See the [release notes](https://github.com/loredesk/loredesk/releases/tag/v0.1.0) for details and known limitations.

## v0.2 (shipping in 0.2.0)

v0.2.0 is published to npm when the `v0.2.0` tag is created; until then `npx loredesk` installs v0.1.x. See the [v0.2.0 release notes](docs/releases/v0.2.0.md), including *Upgrading from 0.1.x* and *Behavior changes*. It ships:

- **Sleep mode:** dream packet, sleep operations, the dream journal and opt-in scratchpad promotion. A sleeper agent cleans up knowledge while nobody is working, and all of one sleep's changes land as one revertible change.
- **Draft-only mode** covering sleep, archive and delete.
- **Salience-aware ranking** as a search tie-breaker, and link weights in backlinks and `task_claim` context.
- **Reminders and recurring tasks** (`remind_at`, RRULE `recur`, `task.remind` / `task.due` / `task.recurred` events).
- **Path-prefix ACL** for token-authenticated actors.
- **Outbound webhooks** with signed deliveries and SSRF protection, and the **GitHub webhook recipe** concept in the `dev` template.

### Planned from the original v0.2 scope, not in v0.2.0

- **Optional hybrid vector search.**
- **History retention.**
- **Graph modes:** last night's sleep on the graph, health (orphans, islands, duplicates) with fixes, agent view through ACL, and usage heat.
- An **example GitHub webhook receiver** in `examples/`.
- **OKF export** of salience and link weights/kinds.

## v0.3 (planned)

- **Loredesk Cloud** on Cloudflare Workers and PostgreSQL (via Hyperdrive), with the same REST API, MCP tools, permission rules and OKF export as the self-hosted version. Self-hosted Loredesk stays on one SQLite file.
  - Many desks in one shared Postgres schema, isolated per tenant.
  - PostgreSQL full-text search with ranking on par with the self-hosted SQLite search.
  - Planned capability for Cloud Premium: pgvector embeddings for vector similarity.
- **ACL body redaction** (in v0.2 only structured fields are filtered).

## Later (planned, not assigned to a version)

The specification lists these roadmap items without a version:

- Notifications out of the box: Telegram, ntfy and email, with reply-to-answer for human tasks.
- Reference sleeper agent (`npx loredesk-sleeper`, bring your own model key).
- Git sync: mirror the bundle to a repo on every publish.
- Self-hosted Postgres adapter.

## Up next / help wanted

These open issues are labelled `good first issue`. Comment on an issue before starting, so a maintainer can confirm the approach.

- [#7 UI: sidebar and content are cut off at 390 px viewport width](https://github.com/loredesk/loredesk/issues/7)
- [#8 CLI: connect --url can issue a token for the wrong database, which later fails with 401 and no warning](https://github.com/loredesk/loredesk/issues/8)
- [#9 MCP: server does not send instructions in initialize](https://github.com/loredesk/loredesk/issues/9)
- [#10 orient does not show tasks the agent is waiting on (blocked tasks)](https://github.com/loredesk/loredesk/issues/10)
- [#11 Docs: link LICENSE and CONTRIBUTING.md from README.md and docs/spec.md](https://github.com/loredesk/loredesk/issues/11)

More: issues labelled [`good first issue`](https://github.com/loredesk/loredesk/labels/good%20first%20issue) or [`help wanted`](https://github.com/loredesk/loredesk/labels/help%20wanted).

## Propose an idea

Open a [feature request](https://github.com/loredesk/loredesk/issues/new?template=feature_request.yml) and describe the problem and your proposed change. Search [existing issues](https://github.com/loredesk/loredesk/issues) first. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.

## Feature ideas

Ideas we are exploring, not commitments. Nothing here is scheduled or assigned to a version, and an idea can change or be dropped. This section is separate from the planned items above.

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
