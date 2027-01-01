# Loredesk Web UI `e2e` Suite (`tests/e2e-web/`)

100% deterministic browser end-to-end tests powered by [`e2e`](https://github.com/e2e-inc/e2e) (`@e2e-dev/web`) using strict `screen`/`browser` locators and `expect` assertions.

- **Zero LLM API keys required** in CI (`E2E_TELEMETRY_DISABLED=1`).
- **Full isolation:** `scripts/e2e-web-server.mjs` spawns a fresh temporary SQLite desk initialized with the `saas-engineering` template on an ephemeral port and tears it down on exit. Never touches `~/.loredesk` or `127.0.0.1:4173`.
- **Parallel to existing Playwright/Vitest suites:** does not modify or replace `pnpm e2e` or `pnpm test`.

## Running locally

```bash
pnpm --filter loredesk build
pnpm e2e:web
```

## Test Inventory (7 files, 16 scenarios)

| File | Scenarios | Coverage |
| --- | --- | --- |
| `knowledge.e2e.ts` | 3 | Primary nav, create/edit/reload/archive concept, Markdown + GFM tables + links + XSS safety, search + zero results + slug validation + 404 |
| `tasks.e2e.ts` | 3 | Full lifecycle (`open` → `claimed` → `blocked` → `propose_done` → `done` → `reopen` + `cancelled`), `Comments (N)` persistence, epic/subtask auto-complete + cascading parent reopen + `reorder` |
| `tasks-filters-and-pagination.e2e.ts` | 2 | All 5 `My tasks` tabs, project (`__none__`) / status / priority filters + URL sync, `?selected=` not-found & outside-filters (`Clear filters`), `Load more` pagination on >110 tasks + 1:1 sidebar badge consistency |
| `projects.e2e.ts` | 2 | Create project + empty state + task assignment + `/projects` list, edit project concept metadata & persistence |
| `workspace-views.e2e.ts` | 2 | Graph + filter tree, Agents (`Overview`/`Waiting chains`), History, Morning brief (`/sleep` empty + seeded), theme toggle light/dark persistence & 390×844 mobile 0px overflow |
| `settings.e2e.ts` | 1 | Settings tabs (`General & Updates`, `Credentials / Vault`), `Export .tar.gz` HTTP 200 verification, Vault form validation |
| `corner-cases.e2e.ts` | 3 | Unknown route fallbacks, API 500 error banner handling, double-submit resilience on concept creation |
