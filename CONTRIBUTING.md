# Contributing to Loredesk

Thanks for your interest in Loredesk, the shared brain and task desk for AI agents and humans. Bug reports, ideas, documentation fixes and code contributions are welcome.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).

## Ways to contribute

- **Report a bug**: open a [bug report](https://github.com/loredesk/loredesk/issues/new?template=bug_report.yml).
- **Propose a change**: open a [feature request](https://github.com/loredesk/loredesk/issues/new?template=feature_request.yml).
- **Report a security vulnerability**: see [SECURITY.md](SECURITY.md) to report privately via GitHub Security Advisories — please do not open a public issue.
- **See what is shipped and planned**: read the [roadmap](ROADMAP.md) and [CHANGELOG.md](CHANGELOG.md).
- **Pick up a task**: look for issues labelled [`good first issue`](https://github.com/loredesk/loredesk/labels/good%20first%20issue) or [`help wanted`](https://github.com/loredesk/loredesk/labels/help%20wanted).
- **Improve the docs**: fixes to `README.md`, `docs/spec.md` or this file are welcome.

Before opening an issue, search [existing issues](https://github.com/loredesk/loredesk/issues) for duplicates. For bugs, include the exact commands, what you expected, what happened, the Loredesk version, `node --version` and your operating system. Remove secrets, tokens and private knowledge content before posting.

For larger changes, wait for feedback from a maintainer before starting work. If your proposal changes a contract (data model, MCP tools, REST API or CLI), say so in the issue.

## Development setup

- Node.js **>= 22.16**
- [pnpm](https://pnpm.io/) (pinned to `pnpm@10.34.6`; `corepack enable` picks it up)

```bash
git clone https://github.com/loredesk/loredesk.git
cd loredesk
pnpm install
pnpm check
```

### Commands

| Command | What it does |
|---|---|
| `pnpm check` | Everything CI runs: `typecheck`, `lint`, `test`, `check:deps`, `check:docs` and `e2e` |
| `pnpm typecheck` | TypeScript type checking for the root and all packages |
| `pnpm lint` | `biome check .` (lint and format check) |
| `pnpm format` | `biome check --write .` (applies safe fixes and formatting) |
| `pnpm test` | `vitest run` for all packages and `scripts/` |
| `pnpm test:contracts` | MCP and REST contract tests only |
| `pnpm e2e` | End-to-end tests: packs the npm tarball and runs the real CLI, MCP and browser UI |
| `pnpm check:deps` | Fails if any package other than `packages/sleeper` depends on a known AI SDK |
| `pnpm check:docs` | Fails if `README.md`/`ROADMAP.md` list shipped features as planned or claim "zero API keys" |
| `pnpm build:ui` | Builds the web UI into `packages/ui/dist` |
| `pnpm --filter loredesk build` | Builds the `loredesk` npm package into `packages/cli/dist` |

The browser e2e tests need Chrome or Chromium installed (for example `/usr/bin/google-chrome`). Set `LOREDESK_E2E_CHROME` to use another binary, or `LOREDESK_E2E_SKIP_BROWSER=1` to skip them.

## Repository layout

```
packages/
  core/       domain logic, services, storage interface and contracts
  server/     Hono app: REST, MCP over HTTP, static UI
  cli/        the `loredesk` binary and e2e tests
  ui/         Preact web UI
  client/     @loredesk/client, typed REST client
  sleeper/    loredesk-sleeper reference agent
fixtures/okf/ sample OKF bundles used by tests
templates/    starter templates for `loredesk init --template`
examples/     MCP client setups and a scripted demo
docs/         spec.md (product specification), design-system.md, brand assets
```

## Working on a pull request

1. Comment on the issue you want to work on, so maintainers can confirm the approach.
2. Fork the repository and create a branch from `main`.
3. Make a focused change and add or update tests for behaviour you change.
4. If you change behaviour described in `docs/spec.md`, update `docs/spec.md` in the same pull request.
5. Run `pnpm check` and make sure it passes.
6. Open a pull request against `main` and fill in the pull request template.

Guidelines:

- Read [`AGENTS.md`](AGENTS.md) before changing code. If you contribute with a coding agent, it should read it too.
- **Loredesk never calls an LLM.** Do not add AI SDKs outside `packages/sleeper`; `pnpm check:deps` enforces this.
- Keep dependencies small. Justify every new runtime dependency in the pull request description.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages, for example `fix(core): …` or `docs: …`.

## Continuous integration

Every pull request runs the `CI` workflow: `pnpm install --frozen-lockfile` and `pnpm check` on Node 22 and Node 24, PostgreSQL 17 contract tests, `npm pack` smoke tests, headless Playwright Web UI E2E, and security & release hygiene (`check-versions`, `check-docs-sync`, `pnpm audit`, and `gitleaks`).

Publishing a GitHub Release runs `.github/workflows/publish-npm.yml` to verify the release tag, run `pnpm check`, build `packages/cli`, and publish `loredesk` to npm with `--provenance` (also runnable manually via `workflow_dispatch` with `dry_run: true` by default).
