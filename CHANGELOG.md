# Changelog

All notable changes to Loredesk are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - Unreleased

### Added

- Sleep storage and roles: migration `008_sleep.sql` adds `sleeps` (with `head_change`) and `actor_roles`.
- Sleeper role stored per actor in the database via the core `ActorService` role API (`grantRole`, `revokeRole`, `hasRole`, `listRoles`, `listAllRoles`), managed on the desk host only via `loredesk actor role grant|revoke|list` and `--role sleeper` on `loredesk actor add` / `loredesk connect` (never over REST or MCP).
- Deterministic dream packet computation for sleep cycles (`changed`, `near_duplicates`, `orphans`, `broken_links`, `hot`, `stale`, `cold`), with explicit draft flags (`draft`, `a_draft`, `b_draft`, `src_draft`) on all packet items.
- `sleep_begin`, `sleep_apply`, and `sleep_end` over MCP (restricted to actors with the `sleeper` role), REST `POST /api/v1/sleeps` and `PATCH /api/v1/sleeps/{id}`, and `@loredesk/client`.
- All seven sleep consolidation operations (`rewrite`, `merge` with `mdast` inbound link rewriting and `loredesk.merged_into` archiving, `link`, `salience`, `archive`, `retag`, `describe_section`) with op limits (`OP_LIMIT`), draft protection (`DRAFT_PROTECTED`), human-edit protection (`HUMAN_PROTECTED` / draft revisions), lease-expiry auto-abort (`SLEEP_NOT_RUNNING`, `sleep.aborted`), and per-op commit conflict skipping (`VERSION_CONFLICT`).
- Single-transaction `kind = 'sleep'` commits writing a draft `SleepReport` dream journal at `sleep/<YYYY-MM-DD>` (with `-2`, `-3`, … suffixes if taken), resetting `concept_stats.reads_since_sleep`, and emitting `sleep.committed`.
- Migration `009_sleep_meta.sql` (`change_meta`) recording before/after link weights/kinds, salience, and section descriptions so `revert c-<n>` atomically restores pre-sleep metadata alongside concept revisions.

## [0.1.2] - Unreleased

### Fixed

- npm package bin path normalized (`"dist/bin.js"`), removing the "bin script name was invalid" warning on publish/pack.
- Web UI: counters on the Projects and Tasks pages show an unknown marker instead of 0 when the list could not be loaded (e.g. after HTTP 429).
- `server.json`: the `--as` argument description presents `agent:assistant` as an example value the user can change.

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
