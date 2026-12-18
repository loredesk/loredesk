# Cloudflare Worker with Hyperdrive

Loredesk can run on Cloudflare Workers backed by PostgreSQL 17 via Cloudflare Hyperdrive, reusing the exact same Hono application (`createApp({ uiDir: false })`) and core services (`createDesk`) that power the Node server.

This guide covers the Worker adapter architecture, Hyperdrive transaction-pooling invariants, out-of-band schema migrations, configuration, and repeatable CPU benchmarking.

## Architecture

- **Thin Worker adapter** (`packages/server/src/cloud/worker.ts`): `createCloudflareWorker(options)` returns a standard Cloudflare Module Worker (`{ fetch(request, env, ctx) }`).
- **Zero business-logic duplication**: Every request constructs a `Desk` via `createDesk` and delegates to `createApp({ desk, authMode, trustProxy, uiDir: false })`, serving the full REST `/api/v1/*` and Streamable HTTP MCP `/mcp` contracts.
- **No static UI bundle on the API Worker**: `uiDir: false` disables local filesystem static serving; static web UI assets are hosted separately (e.g., Cloudflare Assets / Pages).
- **Default entrypoint**: `packages/server/src/cloud/worker-entry.ts` exports `createCloudflareWorker()` and is referenced by [`wrangler.jsonc`](../wrangler.jsonc).

## Per-request Hyperdrive connection lifecycle

Cloudflare Workers isolates must not share open TCP sockets or database pools across requests. `createCloudflareWorker` enforces the following lifecycle on every `fetch`:

1. **Validate tenant context before touching PostgreSQL**: `resolveTenantId(request, env)` (or `env.LOREDESK_TENANT_ID` when no custom resolver is configured) must return a non-empty, non-whitespace string with no NUL bytes. Missing or invalid tenant context fails closed immediately with HTTP `401 UNAUTHORIZED` without opening a database connection.
   - By default, the adapter never trusts arbitrary unverified HTTP headers. Production multi-tenant deployments pass a verified `resolveTenantId` hook (for example, OAuth/session or signed-subdomain resolution).
2. **Validate runtime configuration**: Confirms `env.HYPERDRIVE?.connectionString` (or `env.LOREDESK_DATABASE_URL` fallback) and `LOREDESK_AUTH_MODE` (`"token"` or `"public-read"`, defaulting to `"token"`; `"local"` is rejected with HTTP `500`).
3. **Open a short-lived per-request `Storage`**: Calls `openPostgresStorage({ connectionString, tenantId, max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 10_000, ... })`. Hyperdrive owns the long-lived upstream connection pool; the Worker holds no global pool.
4. **Always close in `finally`**: `desk.close()` flushes pending read stats and closes the per-request `pg.Pool` in `finally` on both successful responses and thrown errors (preserving any request error).

## Hyperdrive transaction pooling and PostgreSQL RLS

Loredesk Cloud relies on PostgreSQL Row-Level Security (`018_multi_tenant_rls.sql`, `019_oauth.sql`, and `020_cloud_plans.sql`) enforced across all 28 tenant-scoped application tables and 4 Cloud control-plane tables with `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.

- **Runtime database role**: Configure Hyperdrive to connect as a dedicated `NOSUPERUSER NOBYPASSRLS` application role with DML grants (`SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT, UPDATE` on sequences) and no DDL ownership.
- **Transaction-local tenant scoping (`SET LOCAL`)**: Every query and transaction in `PostgresStorage` executes `SELECT set_config('app.tenant_id', $1, true)` inside an explicit `BEGIN ... COMMIT` / `ROLLBACK` transaction. Because `is_local = true`, PostgreSQL automatically clears `app.tenant_id` on transaction end, making it safe to share a single upstream backend across tenants in Hyperdrive transaction-pooling mode.
- **Fail-closed default**: When `app.tenant_id` is unset or empty, RLS policies match zero rows and writes fail `NOT NULL` / `WITH CHECK` checks.
- **Read-after-write consistency**: Writes execute inside explicit transactions against the primary via Hyperdrive without write caching, so subsequent reads on the same pooled connection observe committed changes immediately.
- **No `tenant_id` leakage**: REST and MCP JSON responses never expose `tenant_id`.

## Out-of-band migrations

**Never run schema migrations inside a Cloudflare Worker request handler.**

- `createCloudflareWorker` never invokes `migrate()`. Requests against an unmigrated schema fail with HTTP `500` without attempting DDL.
- Run migrations out-of-band during CI/CD or deploy using a **direct** PostgreSQL connection string (bypassing Hyperdrive) with a migration role that owns the schema:

```bash
./packages/cli/node_modules/.bin/esbuild scripts/migrate-cloud-postgres.ts --bundle --platform=node \
  --format=esm --loader:.sql=text --external:pg-native \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
  | LOREDESK_DATABASE_URL="postgres://<migration-role>:<password>@<pg-host>:5432/<db>" node --no-warnings --input-type=module
```

- Programmatically, deploy scripts can import `migrateCloudPostgres` from `@loredesk/server`.
- `migrateCloudPostgres` opens `openPostgresStorage({ connectionString, max: 1, idleTimeoutMillis: 0, tenantId: null })`, applies all bundled PostgreSQL migrations (`001`–`020`) under an advisory lock (`pg_advisory_xact_lock`), closes the connection in `finally`, and prints `{ "ok": true, "applied": [...], "total": 20 }`. Re-running is an idempotent no-op (`"applied": []`).

## Hosted remote MCP over HTTPS

Browser, desktop, and mobile MCP clients (ChatGPT web, Claude.ai, mobile clients, Slackbot) connect to remote MCP servers over public HTTPS using the Streamable HTTP transport. Loredesk Cloud exposes the exact same MCP tool contract as self-hosted Loredesk at per-desk HTTPS endpoints.

### Per-desk routing

`createCloudflareWorker` supports two fail-closed URL patterns for both MCP (`/mcp`) and REST (`/api/v1/*`):

- **Subdomain routing** (when `cloudDomain` / `LOREDESK_CLOUD_DOMAIN` is set, e.g. `cloud.loredesk.dev`):
  - `https://<desk-slug>.cloud.loredesk.dev/mcp`
  - `https://<desk-slug>.cloud.loredesk.dev/api/v1/*`
- **Path-prefix routing**:
  - `https://cloud.loredesk.dev/desks/<desk-slug>/mcp`
  - `https://cloud.loredesk.dev/desks/<desk-slug>/api/v1/*`

Routing invariants:

- **Strict slug validation**: `<desk-slug>` must match `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$` (lowercase DNS-safe label, 1–63 characters). Invalid characters, uppercase letters, dots, traversal sequences (`..`, `%2e%2e`), multi-level subdomains, and conflicting subdomain/path slugs are rejected with HTTP `400 BAD_REQUEST`.
- **Fail-closed defaults**: When `LOREDESK_CLOUD_DOMAIN` is configured, requests to the bare apex host without `/desks/<desk-slug>/...` or to unrecognized hosts fail closed with HTTP `404 NOT_FOUND` — they never fall back to a shared or static tenant.
- **Pluggable tenant mapping**: Resolved desk slugs map to `tenantId` via `options.resolveDeskTenant` (ready for OAuth / control-plane mapping) or directly to `deskSlug` when no custom mapper is supplied. `tenant_id` is strictly internal to PostgreSQL RLS and never appears in any HTTP or MCP response.

### HTTPS, CORS, and authentication

- **HTTPS enforcement**: Enabled by default (`requireHttps: true` / `LOREDESK_REQUIRE_HTTPS="true"`). Plain `http://` requests are rejected before auth or database access with HTTP `426 Upgrade Required` (`Upgrade: TLS/1.2`). `X-Forwarded-Proto: https` is honored only when `trustProxy` is enabled.
- **CORS for web MCP clients**:
  - `OPTIONS` preflight requests are handled before authentication and before opening any PostgreSQL connection.
  - Allowed methods: `GET, POST, PUT, PATCH, DELETE, OPTIONS`.
  - Allowed headers: `Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID`.
  - Exposed headers: `Mcp-Session-Id, WWW-Authenticate`.
  - Configure `LOREDESK_CORS_ORIGINS` as a comma-separated allowlist (e.g. `https://claude.ai,https://chatgpt.com`) to restrict browser origins without blind origin reflection (`Vary: Origin` is set, and disallowed preflights return `403 FORBIDDEN`).
  - CORS headers are attached to all responses, including `401` and error responses.
- **Fail-closed Bearer authentication**:
  - All `/mcp` and protected `/api/v1/*` requests in `"token"` mode require `Authorization: Bearer <token>`.
  - Both CLI/host actor tokens (`loredesk connect`) and OAuth 2.1 access tokens are accepted on the same desk.
  - Missing or invalid tokens return HTTP `401 UNAUTHORIZED` with an RFC 6750 / RFC 9728 `WWW-Authenticate: Bearer realm="loredesk", resource_metadata="<url>"` header (adding `error="invalid_token"` when a rejected `Authorization` header was supplied).
  - Per-tenant `"public-read"` mode remains strictly isolated per tenant via PostgreSQL RLS.

### OAuth 2.1 for remote MCP

Loredesk Cloud implements the MCP OAuth 2.1 authorization flow (`packages/server/src/cloud/oauth.ts`, PostgreSQL migration `019_oauth.sql`) so browser, desktop, and mobile MCP clients can discover, register, and obtain scoped tokens for a specific desk without manual token copying:

- **Discovery (`.well-known`)**:
  - Served before authentication and before opening any PostgreSQL connection, for subdomain (`https://<desk>.<domain>/...`), path-prefix (`https://<domain>/desks/<desk>/...` and RFC 9728 / RFC 8414 path-insertion `/.well-known/oauth-protected-resource/desks/<desk>/mcp` & `/.well-known/oauth-authorization-server/desks/<desk>`), and single-tenant hosts.
  - `GET /.well-known/oauth-protected-resource` (and `/.well-known/oauth-protected-resource/mcp`) returns RFC 9728 protected resource metadata (`resource`, `authorization_servers`, `bearer_methods_supported: ["header"]`, `scopes_supported`).
  - `GET /.well-known/oauth-authorization-server` returns RFC 8414 authorization server metadata advertising `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, and the per-desk endpoints.
- **Dynamic Client Registration (`POST /oauth/register`, RFC 7591)**:
  - Registers public clients (`token_endpoint_auth_method: "none"`, `response_types: ["code"]`) into RLS-scoped `oauth_clients`.
  - Enforces strict `redirect_uri` validation: `https://` URIs or loopback `http://` (`127.0.0.1`, `localhost`, `[::1]`) only, with `#fragment` and embedded credentials forbidden.
- **Authorization Code + Mandatory PKCE S256 (`GET`/`POST /oauth/authorize`, `POST /oauth/token`)**:
  - Enforces exact byte-for-byte `redirect_uri` matching against registered URIs, `response_type=code` (implicit `token` is rejected), mandatory PKCE `S256` (`plain` and missing challenges are rejected), and RFC 8707 `resource` binding to the desk's canonical MCP endpoint.
  - `authenticateUser` is fail-closed (unconfigured or unauthenticated callers receive HTTP `401`), validates the mapped Loredesk actor (`agent:*` or `human:*`, never `agent:anonymous`), and verifies the actor exists on the desk. Optional `approveConsent` supports interactive approval/denial and scope narrowing.
  - Authorization codes are single-use (`used_at` checked and updated atomically) and short-lived; only SHA-256 digests are persisted in `oauth_codes` and `oauth_tokens` (never plaintext codes or tokens).
- **Refresh token rotation, reuse detection, and revocation (`POST /oauth/token`, `POST /oauth/revoke`)**:
  - Refresh tokens are issued when `offline_access` is granted and belong to a `family_id`.
  - Every `grant_type=refresh_token` exchange atomically rotates the refresh token and issues a fresh access/refresh pair in the same family.
  - Presenting an already-rotated or revoked refresh token triggers immediate reuse detection: the entire `family_id` (including newly issued access and refresh tokens) is revoked in the same committed transaction and the request fails with `400 invalid_grant`.
  - `POST /oauth/revoke` (RFC 7009) revokes an access token or an entire refresh token family.
- **Actor mapping, scope enforcement, and role non-escalation**:
  - Supported scopes are `mcp:read`, `mcp:write`, and `offline_access`. Unknown or privileged-sounding scopes (such as `admin` or `sleeper`) are stripped and never granted.
  - Tokens lacking `mcp:write` can execute read-only MCP tools and safe REST `GET`/`HEAD` requests, while mutating MCP tools and unsafe REST methods fail with `FORBIDDEN`.
  - Every OAuth request runs under the mapped actor's existing desk ACL (`desk.acl.viewFor(actor)`) and host-granted roles (`desk.actors.hasRole`); OAuth scopes never grant roles (such as `sleeper`) or bypass ACL rules.
  - Multi-tenant RLS on `oauth_clients`, `oauth_codes`, and `oauth_tokens` plus canonical `resource` binding prevent cross-desk token use, and `tenant_id` never appears in any OAuth or MCP JSON response.
- **Local mode unchanged**: Local SQLite mode (`loredesk serve` / `loredesk mcp` on loopback) remains 100% login-free and unaffected, and `019_oauth.sql` is a no-op parity stub on SQLite. Existing CLI/host Bearer tokens (`loredesk connect`) continue working alongside OAuth 2.1 access tokens.

### Cloud plans, control-plane RLS, and billing webhooks

Loredesk Cloud supports four plan tiers (`starter`, `premium`, `team`, `enterprise`) with PostgreSQL-only control-plane tables (`020_cloud_plans.sql`), server-side entitlement evaluation (`packages/server/src/cloud/plans.ts`), an isolated control-plane service (`packages/server/src/cloud/control-plane.ts`), and a runtime-configured Stripe-compatible billing adapter (`packages/server/src/cloud/billing.ts`):

- **PostgreSQL control-plane schema (`020_cloud_plans.sql`)**:
  - Creates `cloud_accounts`, `cloud_subscriptions`, `cloud_desks`, and `cloud_billing_events` (paired with a SQLite no-op stub so self-hosted SQLite remains completely unaffected and never runs Cloud billing logic).
  - Enforces strict bidirectional Row-Level Security (`ENABLE`/`FORCE ROW LEVEL SECURITY`) with the `cloud_control_plane_isolation` policy requiring `current_setting('app.control_plane', true) = '1' AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL`:
    - Any tenant session (`app.tenant_id` set) sees zero rows and cannot mutate any control-plane table, even if it sets `app.control_plane = '1'`.
    - Any bare session (neither setting configured) fails closed on both tenant and control-plane tables.
    - A control-plane transaction (`tenantId: null` + transaction-local `set_config('app.control_plane', '1', true)`) can read and write only the 4 control-plane tables and still fails closed on all 28 tenant-scoped data tables.
  - Control-plane DTOs (`CloudAccountDto`, `CloudSubscriptionDto`, `CloudDeskDto`, `CloudAccountWithSubscriptionDto`) never expose internal `tenant_id` values.
- **Server-side plan entitlements (`resolveCloudEntitlements`, `requireEntitlement`, `checkSeatLimit`)**:
  - Plan capabilities: `starter` (base hosted desk), `premium` (`hostedSleep`, `pgvector`), `team` (`hostedSleep`, `pgvector`, `sharedTeamAccess` with optional `seatLimit`), and `enterprise` (`hostedSleep`, `pgvector`, `sharedTeamAccess`, `customAgreement`).
  - Fail-closed lifecycle handling: `trialing` drops paid capabilities to `starter` when `trialEndsAt` is expired or malformed; `past_due` and `canceled` drop paid capabilities to `starter` while keeping desk data accessible (no data loss); `suspended` sets `deskAccessible: false` and blocks Worker HTTP/MCP requests with HTTP `402 ACCOUNT_SUSPENDED` before opening tenant storage. Archived desks return HTTP `403 DESK_ARCHIVED`.
- **Stripe-compatible billing webhooks**:
  - Billing provider Price IDs are strictly runtime-injected via `priceIds` options (no billing amounts or Price IDs are hardcoded in source control).
  - `createStripeBillingProvider` verifies `Stripe-Signature` HMAC-SHA256 signatures using Node's built-in `node:crypto` (`timingSafeEqual`) with timestamp tolerance checks (default `300` s), rejecting missing/invalid signatures and out-of-window timestamps with HTTP `401`.
  - When `billingProvider` is passed to `createCloudflareWorker`, `POST /_cloud/billing/webhook` (configurable via `billingWebhookPath`) verifies, deduplicates (`INSERT INTO cloud_billing_events ... ON CONFLICT (provider, event_id) DO NOTHING`), and applies subscription updates atomically inside a short-lived control-plane transaction (`tenantId: null`, always closed in `finally`).
- **Control-plane desk resolution in the Worker**:
  - Set `useControlPlane: true` (or `LOREDESK_CLOUD_CONTROL_PLANE="true"`) or pass `resolveDeskRuntime` to resolve per-desk slugs to opaque `tnt_<hex>` tenant IDs, enforce suspended (`402`) / archived (`403`) states, and optionally gate endpoints via `requiredEntitlement`. Existing `resolveTenantId`, `resolveDeskTenant`, and `LOREDESK_TENANT_ID` modes remain fully backward compatible.

### Self-hosted behind a tunnel

Self-hosting Loredesk behind a reverse proxy or tunnel (such as Cloudflare Tunnel, Tailscale Funnel, or ngrok) remains supported. Local loopback mode (`authMode: "local"`) is **not** a security boundary:

- The CLI startup banner warns: *"local mode trusts every process on this machine; if you expose this port through a reverse proxy or tunnel, restart with `--require-token`."*
- In local mode, `packages/server` rejects reverse-proxy forwarding headers (`X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `Forwarded`, `CF-Connecting-IP`, etc.) with HTTP `403 FORBIDDEN` instructing you to restart with `--require-token` (or `LOREDESK_REQUIRE_TOKEN=1`) and issue actor tokens via `loredesk connect <actor> --url <public url>`.

## Configuration reference

See [`wrangler.jsonc`](../wrangler.jsonc) for the baseline Worker configuration (`compatibility_flags: ["nodejs_compat"]`, `HYPERDRIVE` binding).

| Binding / Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `HYPERDRIVE` | Yes* | — | Cloudflare Hyperdrive binding (`HYPERDRIVE.connectionString`). |
| `LOREDESK_DATABASE_URL` | Yes* | — | Fallback PostgreSQL URI when `HYPERDRIVE` is not bound (e.g. local tests). |
| `LOREDESK_POSTGRES_SCHEMA` | No | connection default | Optional PostgreSQL schema applied as `search_path`. |
| `LOREDESK_AUTH_MODE` | No | `"token"` | Allowed values: `"token"` or `"public-read"`. `"local"` is rejected with HTTP 500. |
| `LOREDESK_PUBLIC_URL` | No | — | Canonical public base URL used in `"public-read"` mode. |
| `LOREDESK_PUBLIC_RATE_LIMIT` | No | `600` | Anonymous requests/minute cap in `"public-read"` mode (`"0"` disables). |
| `LOREDESK_TRUST_PROXY` | No | `"true"` | Trust `CF-Connecting-IP` / `X-Forwarded-For` behind Cloudflare edge. |
| `LOREDESK_CLOUD_DOMAIN` | No | — | Cloud base hostname enabling per-desk subdomain routing (`https://<desk-slug>.<domain>/mcp`). |
| `LOREDESK_REQUIRE_HTTPS` | No | `"true"` | Enforce HTTPS on all Cloud requests (plain HTTP rejected with `426 Upgrade Required`). Set `"false"` only for local tests. |
| `LOREDESK_CORS_ORIGINS` | No | `"*"` | CORS policy for remote MCP clients: `"*"`, `"none"`, or comma-separated `http(s)` origins (no blind reflection). |
| `LOREDESK_CLOUD_CONTROL_PLANE` | No | `"false"` | Enable PostgreSQL control-plane desk and entitlement resolution (`020_cloud_plans.sql`) for per-desk routes. |
| `LOREDESK_TENANT_ID` | Conditional | — | Static tenant ID when neither per-desk routing nor `resolveTenantId` is configured. |

\* One of `HYPERDRIVE` or `LOREDESK_DATABASE_URL` must be configured.

## Operational checks and CPU budget benchmark

Cloudflare Workers enforce per-invocation CPU time budgets (while wall-clock I/O wait time against PostgreSQL does not count toward CPU time). Two Loredesk workloads dominate JS CPU time and should be measured against real PostgreSQL 17 before rollout:

1. **Large single-transaction `sleep` commit** (`desk.sleep.end({ commit: true })` mixing `rewrite`, `merge` with `mdast` inbound link rewiring, `promote`, `link`, and `archive` ops on a 200-concept / 400-link desk).
2. **Database migrations**, especially `010_content_author`'s TypeScript `afterSql` backfill (`backfillContentAuthorReverts`) on desks with historical revert chains — reinforcing why migrations must always run out-of-band rather than inside a Worker request.

### Running the benchmark

```bash
./packages/cli/node_modules/.bin/esbuild scripts/bench-worker-cpu.ts --bundle --platform=node \
  --format=esm --loader:.sql=text --external:pg-native \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
  | LOREDESK_TEST_POSTGRES_URL="postgres://postgres:postgres@127.0.0.1:5432/loredesk_test" node --no-warnings --input-type=module
```

### Measured PostgreSQL 17 baseline

Measured on local PostgreSQL 17.12 (`linux/x64`, Node `v24.24.0`) via `scripts/bench-worker-cpu.ts` on a 200-concept / 400-link seeded desk (for `sleep commit`) and a 500-concept / 1,500-revision desk with 350 historical reverts (for `010_content_author`):

| Workload | Scale | Wall (ms) | User CPU (ms) | Sys CPU (ms) | Total CPU (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| `sleep commit` (6 rewrite, 3 merge w/ link rewiring, 3 promote, 5 link, 3 archive) | 20 ops | 202.05 | 146.69 | 19.34 | 166.03 |
| `sleep commit` (15 rewrite, 8 merge w/ link rewiring, 7 promote, 12 link, 8 archive) | 50 ops | 480.43 | 275.89 | 48.59 | 324.49 |
| `sleep commit` (30 rewrite, 15 merge w/ link rewiring, 15 promote, 25 link, 15 archive) | 100 ops | 902.07 | 439.72 | 94.47 | 534.19 |
| `migrate` `001`–`018` (empty schema) | 18 migrations | 129.05 | 1.73 | 3.51 | 5.24 |
| `migrate` `010_content_author` (`afterSql` backfill, 350 resolved human reverts) | 500 concepts / 1,500 revs | 182.65 | 58.53 | 17.23 | 75.75 |
| `migrate` `011`–`018` (populated 500-concept desk) | 8 migrations | 64.26 | 1.99 | 0.46 | 2.45 |

### CPU limit analysis & operational mitigations

- **Cloudflare Workers CPU budget**:
  - A 10 ms CPU ceiling is exceeded even by a 20-op `sleep commit` (166 ms CPU) and by `010_content_author` backfill (76 ms CPU), because `mdast` Markdown link extraction/rewiring, diffing, and FTS normalization are synchronous JS work.
  - Under standard Workers CPU limits (30 s default, configurable up to 5 minutes via `limits.cpu_ms` in `wrangler.jsonc`), even a 100-op single-transaction `sleep commit` (~534 ms CPU, ~902 ms wall) sits well below 2% of the 30 s budget with comfortable headroom (~5.3 ms CPU per op).
- **Mitigations**:
  - **Keep migrations strictly out-of-band**: Always run `scripts/migrate-cloud-postgres.ts` during CI/deploy against a direct PostgreSQL connection, never inside a Worker request handler. Large multi-tenant backfills scale linearly with total historical revisions across tenants and belong in deploy jobs.
  - **Bound `sleep commit` batch size**: Loredesk's code default (`DEFAULT_SLEEP_MAX_OPS`) is `200` ops per sleep commit; for Cloud Workers we recommend configuring `sleep.maxOps` to `50`–`100` ops per commit so single-transaction CPU stays sub-second and Hyperdrive transaction-pool checkout duration stays short.
  - **Configure bounded PostgreSQL timeouts**: Set `lockTimeoutMs`, `statementTimeoutMs`, and `connectionTimeoutMillis` on `createCloudflareWorker` so lock contention or slow queries fail fast instead of stalling Worker isolates.
  - **Verify before deploy**: Run the PostgreSQL 17 integration suite (`vitest.postgres.config.ts`) to verify REST `/api/v1`, MCP `/mcp`, non-superuser RLS isolation, per-tenant `public-read` + `acl_body_redaction`, and single-backend transaction-pooling `SET LOCAL` reset behavior.
