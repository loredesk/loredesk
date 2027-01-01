# Loredesk Web UI `e2e` Pilot Suite

Deterministic browser E2E suite powered by [`e2e`](https://github.com/e2e-inc/e2e) and `@e2e-dev/web`, running alongside the existing Playwright smoke script (`scripts/ci-ui-playwright-e2e.mjs`) and Vitest CLI E2E suite (`pnpm e2e`).

## Running in Deterministic CI Mode (No LLM Required)

Every test in `tests/e2e-web/*.e2e.ts` uses only deterministic `screen` locators and `expect` assertions. No LLM provider or API key is required, and `e2e` telemetry is disabled via `E2E_TELEMETRY_DISABLED=1`.

```bash
pnpm --filter loredesk build
pnpm e2e:web
```

`e2e.config.ts` starts `scripts/e2e-web-server.mjs` on an ephemeral loopback port (`127.0.0.1:0`) against a fresh temporary SQLite database (`saas-engineering` template) and temporary encrypted vault, so it never touches a developer's local desk or `127.0.0.1:4173`.

## Optional Local Agentic Mode (Not Used in Public CI)

`e2e` also supports goal-driven `agent.act(...)` / `agent.assert(...)` steps and YAML record/replay cache files under `.e2e/cache/` (replayed deterministically with `pnpm exec e2e run --strict-cache`).

- **Public CI rule:** keep CI suites 100% deterministic (`screen` + `expect`, or committed recordings with `--strict-cache`) so PR checks never depend on an external LLM provider or secret key.
- **Local exploratory runs:** developers who opt in locally can run `e2e explore` or add temporary `agent.act` steps using their own configured provider without modifying the CI gate.
