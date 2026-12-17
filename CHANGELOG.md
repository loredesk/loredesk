# Changelog

All notable changes to Loredesk are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Claude Desktop `.mcpb` bundle (manifest, build script `scripts/build-mcpb.mjs`, CI workflow artifact `"loredesk-mcpb"`; nothing is published or attached to releases).

### Changed

- CI: the `publish-mcp` workflow now waits (retrying every 30 s for up to 30 min) until the `server.json` version is visible on npm before publishing to the MCP Registry, and fails with a readable error on timeout.
- CI: the `publish-mcp` wait step now captures and logs `npm view` stderr on retry and timeout, passes `--fetch-retries=0 --fetch-timeout=30000`, removes the duplicated version consistency check, and documents the npm-first release order (#96).
- Tests: the upgrade e2e test (`packages/cli/e2e/upgrade.e2e.test.ts`) checks that the published `loredesk@0.1.0` / `0.1.1` versions are reachable on npm before downloading them, and fails quickly with a readable `npm registry unreachable` error instead of hanging when the registry cannot be reached.
- Tests: the upgrade e2e test now uses `--fetch-retries=1` with bounded process timeouts (45 s preflight, 50 s pack) and makes `preflightedVersions` required in `fetchPublishedTarball` (#97).
- Claude Desktop `.mcpb` bundle: added `linux` to `compatibility.platforms`, switched the bundled icon to the 512×512 `mcpb/icon.png`, expanded leading `~`, `$HOME`, `${HOME}`, and `%USERPROFILE%` in `LOREDESK_DB`, passed `--as=` / `--db=` unambiguously, and added friendly errors for leading-`-` paths and non-directory parent paths (#99).

## [0.2.0] - 2026-12-17

### Added

- Sleep storage and roles: migration `008_sleep.sql` adds `sleeps` (with `head_change`) and `actor_roles`.
- Sleeper role stored per actor in the database via the core `ActorService` role API (`grantRole`, `revokeRole`, `hasRole`, `listRoles`, `listAllRoles`), managed on the desk host only via `loredesk actor role grant|revoke|list` and `--role sleeper` on `loredesk actor add` / `loredesk connect` (never over REST or MCP).
- Deterministic dream packet computation for sleep cycles (`changed`, `near_duplicates`, `orphans`, `broken_links`, `hot`, `stale`, `cold`), with explicit draft flags (`draft`, `a_draft`, `b_draft`, `src_draft`) on all packet items.
- `sleep_begin`, `sleep_apply`, and `sleep_end` over MCP (restricted to actors with the `sleeper` role), REST `POST /api/v1/sleeps` and `PATCH /api/v1/sleeps/{id}`, and `@loredesk/client`.
- All seven sleep consolidation operations (`rewrite`, `merge` with `mdast` inbound link rewriting and `loredesk.merged_into` archiving, `link`, `salience`, `archive`, `retag`, `describe_section`) with op limits (`OP_LIMIT`), draft protection (`DRAFT_PROTECTED`), human-edit protection (`HUMAN_PROTECTED` / draft revisions), lease-expiry auto-abort (`SLEEP_NOT_RUNNING`, `sleep.aborted`), and per-op commit conflict skipping (`VERSION_CONFLICT`).
- Single-transaction `kind = 'sleep'` commits writing a draft `SleepReport` dream journal at `sleep/<YYYY-MM-DD>` (with `-2`, `-3`, … suffixes if taken), resetting `concept_stats.reads_since_sleep`, and emitting `sleep.committed`.
- Migration `009_sleep_meta.sql` (`change_meta`) recording before/after link weights/kinds, salience, and section descriptions so `revert c-<n>` atomically restores pre-sleep metadata alongside concept revisions.
- Deterministic in-process scheduler (`packages/core/src/scheduler/`) with injectable clock, active cleanup of expired sleep leases (`sleep.aborted`), and durable `sleep.due` trigger evaluation (`--sleep-every <duration>`, `--sleep-after <N>`, default off; deduplicated across restarts via `desk_settings`).
- `sleep.due` inbox delivery for actors holding the `sleeper` role (excluded from non-sleeper inboxes and anonymous `public-read` events).
- Sleep CLI flags and environment variables: `--sleep-every` (`LOREDESK_SLEEP_EVERY`), `--sleep-after` (`LOREDESK_SLEEP_AFTER`), `--sleep-max-ops` (`LOREDESK_SLEEP_MAX_OPS`, default `200`), and `--sleep-protect human|none` (`LOREDESK_SLEEP_PROTECT`, default `human`), wired into both `loredesk serve` and embedded stdio `loredesk mcp`, with limits recorded on each `sleeps` row (migration `011_scheduler.sql`).
- Host-side `loredesk sleep --status [--db <path>] [--json]` showing recent sleeps, running sleep state, last persisted triggers, and next-due estimate (refuses `--url`).
- Opt-in scratchpad promotion during sleep (`--sleep-reads-scratch` / `LOREDESK_SLEEP_READS_SCRATCH`, default off), recorded per sleep in migration `012_sleep_scratch.sql` (`sleeps.reads_scratch` and `scratch_promotions`), returned as `reads_scratch` on `sleep_begin` (MCP `sleep_begin`, REST `POST /api/v1/sleeps`, and `@loredesk/client`), and displayed in `loredesk sleep --status`.
- When `reads_scratch = 1`, `sleep_begin` includes deterministic `scratch_candidates` from non-expired `agent:*` (`agent` and `task` scope; never `human:*`) scratch entries not yet promoted to a live concept with an unchanged value hash, and counts pending scratch candidates as work for `NOTHING_TO_DO`; when off, `scratch` is never queried and `scratch_candidates` is omitted.
- New `promote` sleep op (`sleep_apply`, REST `PATCH /api/v1/sleeps/{id}`, MCP sleeper tools, and `@loredesk/client`) creating new `draft` concepts inside the single `kind = 'sleep'` commit (sleeper as change actor, scratch owner as `concept_revisions.content_author`, scratch entry left intact, promoted drafts listed in the dream journal by id + source actor/key without the full scratch value, rejected with `SCRATCH_NOT_ENABLED` when disabled and `VERSION_CONFLICT` if the target id already exists, and tombstoned cleanly on single revert so candidates can reappear).
- Task reminders, due events, and recurrence: strict ISO 8601 `remind_at` (including explicit numeric offsets such as `+01:00`/`-05:00`) and dependency-free RFC 5545 RRULE subset (`DAILY`/`WEEKLY`/`MONTHLY`/`YEARLY`, `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`, `BYMONTHDAY`, `WKST=MO`) validation on `task_create` and `task_update` (`INVALID_INPUT`, with `remind_at: null` / `recur: null` clearing on `task_update`), scheduler emission of `task.remind` and `task.due` once per `(task, instant)` with startup catch-up and durable `desk_settings` markers (`task_time:remind:<id>`, `task_time:due:<id>`) cleaned up on completion/cancellation/auto-completion/change/revert and pruned on ticks, automatic single-transaction next-occurrence spawning with future-occurrence catch-up (skipping overdue occurrences `<= now` without consuming `COUNT`) and `task.recurred` on recurring task completion, and `inbox` delivery + human-readable summaries (excluded from anonymous `public-read`).
- Salience-aware search tie-breaker (`packages/core/src/search/ranking.ts`): engine-agnostic ordering (`sortRanked`) orders current-state search results by base RRF score descending (keeping reported hit scores as base RRF), breaking ties strictly among results with equal base RRF scores (within `1e-12` relative tolerance) by a `salience × recency × usage` boost in `[0.874, 1.15]` (neutral at `salience = 0.5`, `reads = 0`, 30-day recency half-life) and then `id` ascending. A stronger lexical match never drops below a weaker one; public-read draft fallbacks use neutral salience (`0.5`), neutral usage (`reads = 0`, no `last_read_at`), and their published revision's timestamp; historical `as_of` searches remain neutral (`1.0`).
- Search order differs from v0.1 only among results with base RRF scores equal within 1e-12 relative tolerance (including when concepts have different ages at default salience and zero reads); `as_of` search keeps the v0.1 order. The salience bar on the concept page stays hidden.
- Outbound webhooks (`014_webhooks.sql` adding `webhooks` and `webhook_deliveries`): REST management endpoints `POST /api/v1/webhooks` (returns `secret` once), `GET /api/v1/webhooks` (lists without secrets), `PATCH /api/v1/webhooks/{id}` (re-enable with `{ "enabled": true }`, resuming from the oldest undelivered `seq`), and `DELETE /api/v1/webhooks/{id}`, restricted to `human:*` actors (`403 FORBIDDEN` for agents, `403 PUBLIC_READ_ONLY` anonymously in `public-read` mode; no MCP tools added).
- Background webhook dispatcher (`packages/server/src/webhooks/`, started/stopped by `startNodeServer` for both `loredesk serve` and embedded stdio `loredesk mcp`, never in the write path) delivering anti-replay signed JSON payloads (`X-Loredesk-Timestamp`, `X-Loredesk-Signature: sha256=<hmac of "${timestamp}.${rawBody}">`, `X-Loredesk-Event`, `X-Loredesk-Delivery`) for matching event kinds (including `sleep.due` and `task.*`) with strict per-webhook `seq` ordering, exponential backoff retries, auto-disable after 3 consecutive exhausted deliveries, conditional claim locking, and persistence across restarts.
- Webhook SSRF protection at registration, delivery, and connect time (resolving DNS once per attempt, validating every resolved address, IP-pinning the HTTP(S) connection with a connect-time blocklist check in `lookup`, and preserving `Host` and TLS SNI): rejects non-`http(s)` protocols, embedded credentials, `localhost`/`*.localhost`, loopback, RFC 1918/ULA private, CGNAT, link-local/cloud metadata, unspecified, multicast/reserved, and IPv4-mapped IPv6 targets, never follows `3xx` redirects, and provides opt-in `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1` (off by default) for local runtimes.
- Path-prefix ACL (`015_acl.sql` adding `acl(actor, prefix, access)`): segment-wise longest-prefix matching (`none` < `read` < `write`, `''` default row, no matching prefix = full access with a zero-overhead fast path) enforced on Bearer-token-authenticated REST, HTTP `/mcp`, and stdio `--token` requests (including `human:*`; local mode without a token, embedded stdio without a token, anonymous `public-read`, and desk-host CLI bypass ACL), with task-project inheritance (`min(task, project)`), `none` indistinguishable from nonexistent (`NOT_FOUND` on reads/creates before existence/version/lease checks, filter-before-limit/pagination/counters, hidden links/backlinks treated as nonexistent/broken, per-concept multi-concept change filtering) and `read`-only writes returning `FORBIDDEN`, sleeper dream packet filtering and per-op `NOT_FOUND`/`FORBIDDEN` rejections, send-time creator ACL filtering on webhook deliveries (skipping hidden events with `seq` gaps and stripping hidden refs), stderr startup warning when `--public-read` is enabled alongside restrictive ACL rules, read-only inspection via `GET /api/v1/acl` and `actors.acl` (denied/redacted anonymously), and desk-host CLI management (`loredesk acl set|unset|list`, refusing `--url`).

### Changed

- Drafts are now strictly read-only during sleep: `rewrite`, `retag`, `salience`, and `link` ops whose source or target is a draft are rejected with `DRAFT_PROTECTED` (alongside `merge`, `archive`, and publish), and `merge` inbound link rewiring skips drafts.
- Sleep human-edit protection uses the effective content author (`concept_revisions.content_author`, `contentAuthorOf`): a revert keeps the reverter as the audit actor while carrying over the content author of the restored revision across revert chains, including revert revisions written before the upgrade (backfilled by migration `010_content_author` with conservative resolution toward human protection for ambiguous pre-upgrade `<id>@<version>` reverts and unmatched agent reverts on concepts with earlier human revisions). So restoring an earlier revision preserves whether its content counts as human-authored: repeated sleep + human-revert cycles no longer lock agent-authored content, and reverting back to human-authored content keeps it protected.
- Sleep `merge` now also rewires inbound wikilinks (`[[slug]]` and `[[slug|label]]`) outside code blocks and inline code, in addition to Markdown links.
- Current-state `read(with_backlinks)` (including anonymous `public-read`, which continues to exclude drafts and prefers `link_meta` over live draft links for published fallback revisions) now orders backlinks by link weight descending (default `0.5`) then source `id` ascending, and `task_claim` orders expanded `context` concepts (still capped at 10) by outgoing link weight descending then body link order.
- Draft-only mode (`--agent-writes draft`) now makes sleep save changes to published concepts as drafts regardless of `--sleep-protect`; `archive` and `merge` sources become drafts instead of archived; `merge` inbound link rewrites become drafts.
- Outbound webhook dispatcher now uses the IP-pinned transport exclusively (removed unpinned `fetch` option), falls back in order across vetted resolved addresses on pre-connect errors (e.g. `::1` → `127.0.0.1`) within a single bounded request timeout, and delivers per webhook independently under a global concurrency cap so a slow or hanging receiver never blocks healthy webhooks.
- Caller-supplied webhook signing secrets must be at least 16 characters (16–512 characters; `400 INVALID_INPUT` otherwise), and `loredesk --help` now documents `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1`.
- Generic `write` (`PUT /api/v1/concepts/{id}`, MCP `write`, and `ChangeService.writeBatch`) can no longer create new concepts under `tasks/` (`id === "tasks"` or `tasks/...`); callers receive `400 INVALID_INPUT` directing them to `task_create` (updating existing live tasks with `expected_version` and internal desk paths such as OKF `import`, `revert`, recurrence, and sleep are unchanged).

### Fixed

- Draft-only mode (`--agent-writes draft`): `agent:*` actors can no longer archive a currently `published` concept via `write` or delete a `published` concept via core `ChangeService.delete` (both now fail with `FORBIDDEN`; archiving/deleting drafts and `human:*` operations remain allowed).
- Public-read redaction now applies full draft-id and draft-link/wikilink redaction to change messages and summaries (including `kind = 'sleep'` changes visible to anonymous readers) across `changes`, `orient`, and `history`.
- CLI `actor role grant|revoke|list`, `actor add`, and `sleep --status` now refuse `--url` with a clear error before touching any local database.
- Regression test for atomic rollback on mid-commit `sleep_end` failures (rolling back revisions, change rows, `change_meta`, dream journal, `reads_since_sleep`, and events while leaving the sleep row cleanly `running` for retry or abort).
- Promoting the same scratch note twice within one sleep under different concept ids is now rejected with `VERSION_CONFLICT` at `sleep_apply` time (including across separate `sleep_apply` calls) and skipped as a conflict at `sleep_end` commit time.
- Migration `013_scratch_promotion_version.sql` records `scratch_promotions.concept_version` (backfilled from `concept_revisions`) so reverting a sleep promotion and later creating a new concept under the same id no longer hides the scratch candidate, while live promoted concepts (including edits and revert-of-revert restorations) still keep unchanged notes hidden.
- Promoting a scratch note that already has a live promotion from any prior sleep (even under a new concept id) is now rejected with `VERSION_CONFLICT` at `sleep_apply` time and skipped in `conflicts` at `sleep_end` commit time, while still allowing re-promotion after the note's value changes or the promoted concept is reverted/tombstoned.
- Ambiguous `<id>@<v>` reverts with custom `--log` messages (where state-identical earlier live revisions belong to multiple incarnations) and unresolvable/missing revert targets now start a distinct incarnation root instead of inheriting the prior incarnation, treating the promotion as not live so the scratch note is not hidden.
- Reading a promoted draft (current and `as_of`, across core, MCP, REST, and UI) now shows the scratch owner (`content_author`) as `author` instead of the sleeper actor, while revert revisions keep the reverter as `author`.
- On a promoted sleep revision, the audit `actor` intentionally stays the sleeper; only the `author` returned on read changes to the scratch owner (the content author).
- Dream journal id allocation (`sleep/<YYYY-MM-DD>`) now treats any id present in `concept_revisions` as used, so reverting a sleep and running another sleep on the same day allocates `-2`, `-3`, … instead of reusing a tombstoned id.
- Reworded `sleep.due` inbox summaries for natural phrasing (e.g. `"Sleep is due (after: 3 changes since the desk was created, with no sleep yet)"` and `"Sleep is due (after: 3 changes since the last sleep at <timestamp>)"`).
- Sleep draft-only mode (`--agent-writes draft`) is now captured once at `sleep_begin` and applied consistently by `sleep_apply` and `sleep_end` even if the desk restarts with a different setting.
- Draft-only mode (`--agent-writes draft`): `agent:*` writes can no longer create a new concept directly with `status: "archived"` (now fails with `FORBIDDEN`; `human:*` actors and default mode are unaffected).
- Anonymous `public-read` backlinks for fallback sources (concepts with a pending draft over a published revision) now use the link weight as of the source's published fallback revision (reconstructed from `change_meta` when link metadata changed after that revision) instead of the draft's updated `link_meta` weight.
- Webhook SSRF IPv6 classification now decodes 6to4 (`2002::/16`) and Teredo (`2001:0000::/32`) embedded IPv4 addresses so loopback, private, and link-local/metadata targets encoded in those ranges are rejected.
- `PATCH /api/v1/webhooks/{id}` with `{ "enabled": true }` on an already-enabled webhook is now a strict no-op for delivery state (preserving `attempts`, retry backoff `next_attempt_at`, and `consecutive_failures`).
- npm package bin path normalized (`"dist/bin.js"`), removing the "bin script name was invalid" warning on publish/pack.
- Web UI: counters on the Projects and Tasks pages show an unknown marker instead of 0 when the list could not be loaded (e.g. after HTTP 429).
- `server.json`: the `--as` argument description presents `agent:assistant` as an example value the user can change.
- Concurrent processes opening the same database for the first time (fresh desk or first start after upgrading) no longer fail with `table ... already exists` / `duplicate column name` (migrations re-check `schema_migrations` inside their `BEGIN IMMEDIATE` transaction), and a database held by another process past the busy timeout now fails with a readable `is locked by another process` error.

## [0.1.1] - 2026-12-17

### Added

- Public read-only desk: `--public-read` (`LOREDESK_PUBLIC_READ=1`). Anonymous visitors can read published knowledge over the web UI, REST `GET` and the read-only MCP tools; anonymous writes, `inbox` and `export` return `403 PUBLIC_READ_ONLY`. Actors with a Bearer token read and write as before. Health reports `auth: "public-read"`. (#16)
- Anonymous reads are rate limited per client IP: `--public-rate-limit <rpm>` (default 600, `0` disables); over the limit returns `429 RATE_LIMITED` with `Retry-After`. Token requests, `GET /api/v1/health`, and static UI assets are exempt.
- `--trust-proxy` (`LOREDESK_TRUST_PROXY=1`), off by default: key the anonymous rate limit by `CF-Connecting-IP`, then the left-most valid `X-Forwarded-For` entry. Enable it only behind a trusted proxy.
- The web UI in public-read mode shows a "Read-only public desk" banner without a token and hides write controls.
- Usage stats and sections: migration `007_stats.sql` adds `concept_stats` (reads, last read, cited-by-tasks, plus counters and columns reserved for a future release), `sections` (folder descriptions) and `link_meta` (preserved link weight and kind). The migration only adds tables and backfills; it is safe on a 0.1.0 database. (#15)
- Current-state reads are counted in `concept_stats` (batched, best-effort; `as_of` reads and missing ids are not counted). The graph reports real `reads`; `salience` is a column reserved for a future release and currently stays at its default value. `orient` returns section descriptions, including nested folders.
- Link weight and kind are preserved across rewrites and restored on re-add or revert.
- `mcpName` (`io.github.loredesk/loredesk`) in the `loredesk` package for the official MCP Registry, and `server.json`.

### Fixed

- Public-read hardening from review: drafts, scratchpads, inbox items, tokens and actor fields beyond id and name are hidden from anonymous callers; published tasks with a pending draft stay visible with their published content; anonymous reads do not write to the database; published prose is not altered by redaction, and only real references to drafts (link targets and full draft ids) are redacted.
- Web UI shows `Too many requests, retry in Ns` (from `Retry-After`) instead of `Connection error` on HTTP `429 RATE_LIMITED` responses, and hides the placeholder salience bar on the concept page.

### Documentation

- ROADMAP, TEAM.md and a pointer from feature ideas to GitHub Discussions.

## [0.1.0] - 2026-12-16

Initial release.
