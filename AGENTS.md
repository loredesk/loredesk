# AGENTS.md

Instructions for coding agents (Claude Code, Codex, Cursor, …) working on Loredesk.
Read this file fully before the first change in a session. `docs/spec.md` is the product spec: data model, MCP contracts, REST, CLI. `README.md` is the marketing page and quickstart. When code and the spec disagree, `docs/spec.md` wins unless a task says otherwise. If you change a contract, update `docs/spec.md` in the same change.

---

## What Loredesk is (one paragraph)

A tiny system of record for AI agents and humans: OKF knowledge concepts, projects and tasks in one SQLite file, exposed over MCP, REST and a minimal web UI. Every write is versioned automatically. Loredesk **never calls an LLM**. The only model-calling code in this repo lives in `packages/sleeper` and is optional.

## Golden rules

1. **No LLM calls outside `packages/sleeper`.** No AI SDKs in `packages/core`, `packages/server` or `packages/cli`. A dependency check in CI enforces this.
2. **Every mutation goes through `ChangeService`** inside one transaction: create a `changes` row, write `concept_revisions`, update the `concepts` row, refresh `links` and FTS, append `events`. No other code writes to these tables.
3. **Adapters are thin.** MCP tools, REST routes and CLI commands only validate input, call a core service and map errors. Business logic lives in `packages/core` only.
4. **One schema per contract.** Every tool/route input and output is a zod schema in `packages/core/src/contracts/`. MCP input schemas and REST validation are generated from the same schema. Never hand-write a second copy.
5. **OKF conformance is non-negotiable.** Only `type` is required. Unknown frontmatter keys survive a round trip byte-for-byte in meaning. Broken links, unknown types and a missing `index.md` never fail an import.
6. **Storage interface is async**, even though `node:sqlite` is sync. `PostgresStorage` (PostgreSQL 17 backend) is async and shares the exact same core services.
7. **Small dependencies.** Before adding a package, check if Node or an existing dependency already does it. Justify every new runtime dependency in the PR description.
8. **Nothing is ever hard-deleted** from history. Deletes are tombstone revisions; archives are status changes.
9. **Public-read redaction is mandatory.** Every new read path (REST `GET` endpoint, MCP read tool, or new field in a read response) must have a filtered anonymous version in `packages/core/src/public-read.ts` (or be explicitly denied to anonymous callers) and be covered by the table-driven anonymous contract test in `packages/server/src/public-read.contract.test.ts`.

## Stack

- TypeScript (strict), ESM only, Node **≥ 22.16**.
- Database: `node:sqlite` (`DatabaseSync`), FTS5 with BM25, trigram tokenizer available. Suppress Node's `ExperimentalWarning` for sqlite in the CLI entry point only.
- HTTP: Hono (same app runs on Node and Cloudflare Workers).
- MCP: `@modelcontextprotocol/sdk`, stdio and Streamable HTTP at `/mcp`.
- Validation: zod. YAML: `yaml`. Markdown links: `mdast-util-from-markdown` (no regex parsing of links). Diffs: `diff`.
- Web UI: Preact + Vite, built to static assets and shipped inside the npm package. Users never run a build. Graph views use sigma.js + graphology (WebGL); these two are allowed in `packages/ui` only.
- Tests: vitest. Lint/format: Biome.
- Package manager: pnpm workspaces.

## Repository layout

```
packages/
  core/       domain + services + storage interface + contracts (zod)  ← all logic here
  server/     Hono app: REST routes, MCP (HTTP), static UI, webhooks dispatcher
  cli/        `loredesk` binary: serve, mcp (stdio), import, export, actor, history, diff, revert, tag
  ui/         Preact web UI (concepts, tasks queue for humans, history, dream journal)
  client/     @loredesk/client – typed REST client (used by sleeper, published)
  sleeper/    loredesk-sleeper – reference agent, the ONLY place that calls models
fixtures/
  okf/        sample OKF bundles for golden tests (incl. Google-style and edge cases)
docs/         demo.gif, design notes
```

The published `loredesk` npm package bundles `core`, `server`, `cli` and the built `ui`.

## Commands

```bash
pnpm i
pnpm build:ui         # build the web UI into packages/ui/dist
pnpm --filter loredesk build   # build the npm package (CLI + server + core + UI) into packages/cli/dist
pnpm test             # vitest, all packages
pnpm test:contracts   # MCP + REST contract tests only
pnpm typecheck
pnpm lint             # biome check
pnpm e2e              # builds, runs the real CLI against a temp dir (see below)
pnpm check            # typecheck + lint + test + check:deps + check:docs + e2e  ← run before saying you are done
```

## How to verify your own work

You have these feedback loops; use them instead of guessing:

- **Unit/service tests** in `packages/core` for every service method, using an in-memory DB (`:memory:`).
- **Contract tests**: for each MCP tool, a test calls it through a real MCP client against an in-process server and asserts on the zod output schema and error codes from `docs/spec.md`.
- **OKF golden tests**: `import fixtures/okf/<name>` → `export` → structural diff must be empty (frontmatter keys, bodies, file set; `index.md`/`log.md` regenerated are compared separately).
- **Concurrency tests**: two actors racing `task_claim` on one task → exactly one wins; `write` with stale `expected_version` → `VERSION_CONFLICT`.
- **History tests**: write → write → revert → `read(as_of)` returns each state correctly; revert of a multi-concept change restores all of them.
- **e2e**: `pnpm e2e` packs the npm tarball, runs `npx` from it in a temp dir, imports a fixture, drives the MCP stdio server with a scripted client, exports, and checks the bundle.
- **UI**: run `pnpm --filter loredesk build`, start `node packages/cli/dist/bin.js` in a temp dir, and check pages with a browser tool (Playwright MCP if available); browser e2e tests live in `packages/cli/e2e/ui.e2e.test.ts`.

A task is done only when `pnpm check` passes and `docs/spec.md` matches the behaviour.

## Domain conventions

- **Concept ids**: `^[a-z0-9][a-z0-9-_]*(\/[a-z0-9][a-z0-9-_]*)*$`, max 200 chars; no segment named `index` or `log`. Validate in one place (`core/src/ids.ts`).
- **Actor ids**: `agent:<slug>` or `human:<slug>`.
- **Change ids** are shown as `c-<n>`; task ids `tasks/t-<6 chars base32>`; project ids `projects/<slug>`.
- **Time**: ISO 8601 UTC strings everywhere. Inject a `Clock` into services; never call `Date.now()` directly in core (tests control time, leases depend on it).
- **Errors**: throw `LoredeskError(code, message, details?)`. Codes are the ones in `docs/spec.md` (`NOT_FOUND`, `VERSION_CONFLICT`, `LEASE_HELD`, `INVALID_TRANSITION`, `RESERVED_ID`, `INVALID_ID`, `FORBIDDEN`, `NOT_ASSIGNED_TO_YOU`, `NOTHING_TO_CLAIM`, `SLEEP_RUNNING`, `NOT_SLEEPER`, `NOTHING_TO_DO`, `SCRATCH_QUOTA`, `INVALID_KIND`, `CYCLE_DETECTED`, `NOT_READY`). Adding a code means updating `docs/spec.md`.
- **Task state machine** lives in `core/src/tasks/state.ts` as a single transition table. No state checks scattered elsewhere.
- **Three task relations, never merged:** `parent_id` = structure (roll-up), `task_deps` = order (ready queue), `blocks` = someone waiting for an answer. `tasks.ready` is derived data: update it only inside `ChangeService` in the same transaction as the change that affects it.
- **Permissions (v0.2):** every query path goes through one `visibleTo(actor)` filter. Hidden concepts return `NOT_FOUND`, never `FORBIDDEN`.
- **Frontmatter mapping**: OKF fields ↔ columns; Loredesk metadata in `loredesk:`; task fields in `task:`; project fields in `project:`; everything else in `extra`.
- **Migrations**: numbered SQL files in `core/src/storage/migrations/sqlite/` (and matching PostgreSQL files in `core/src/storage/migrations/postgres/`), applied at startup, never edited after release.

## Things not to do

- Do not add an ORM.
- Do not add a native vector database dependency in core (optional pure-TS hybrid vector search already ships without native dependencies).
- Do not make the MCP tool list longer than `docs/spec.md` says. Fewer, sharper tools.
- Do not write Markdown files to disk except in `export`.
- Do not log concept bodies or tokens.
- Do not introduce `git` as a runtime dependency.

## Style

- Functions over classes, except services that hold a storage handle.
- No default exports. Named, explicit types on public functions.
- Comments explain *why*, not *what*.
- Commit messages: Conventional Commits (`feat(core): …`, `fix(mcp): …`).

## When you are unsure

Prefer the smallest change that satisfies `docs/spec.md`. If the spec is ambiguous, write down the assumption in the PR description and in a `// ASSUMPTION:` comment next to the code, then continue.

Loredesk is built by a team of AI agents; see [TEAM.md](TEAM.md) for who does what.
