# GitHub webhook receiver for Loredesk

[`receiver.ts`](receiver.ts) is a zero-dependency TypeScript receiver that runs **outside Loredesk core** (Node.js >= 22.16). It verifies signed GitHub webhooks (`POST /github/webhook`), syncs GitHub issues, pull requests, and default-branch pushes into a Loredesk desk as versioned OKF concepts over REST, and automatically completes linked Loredesk tasks when a pull request merges.

## Design scope

- **Desk writes are knowledge concepts:** `issues`, `pull_request`, and `push` events upsert deterministic concepts under `github/<owner>/<repo>/...` via `PUT /api/v1/concepts/{id}` (using `GET` + `If-Match` for updates).
- **Task automation focuses on PR merges:** when a pull request is closed with `merged: true`, the receiver finds linked Loredesk tasks — either mentioned as `tasks/t-xxxxxx` in the PR title/body or referencing the PR URL in `task.refs` — claims each open task, and marks it `done` with `"Merged in <pr url> (<merge sha>)"`.
- **Issue-to-task creation is opt-in:** by default, opening a GitHub issue writes only the knowledge concept (`github/<owner>/<repo>/issues/<number>`) so noisy issue trackers do not flood your task queue. Set `GITHUB_CREATE_ISSUE_TASKS=1` (and optionally `GITHUB_TASK_ASSIGNEE`) if you also want a Loredesk task created on `issues.opened`.

## How it works

1. GitHub sends a signed `application/json` webhook delivery to `POST /github/webhook`.
2. The receiver enforces `Content-Type: application/json`, reads the exact raw bytes up to `GITHUB_WEBHOOK_MAX_BODY_BYTES` (default 1 MiB), and verifies `X-Hub-Signature-256` (`sha256=<HMAC-SHA256(secret, rawBody)>`) with `crypto.timingSafeEqual` before parsing JSON.
3. The receiver validates `X-GitHub-Event` and `X-GitHub-Delivery`, coalesces concurrent duplicates, and checks the local JSON state file to skip already-processed deliveries.
4. For `ping`, it replies `200 {"ok":true,"status":"pong"}` without writing to Loredesk.
5. For all other events, if `GITHUB_ALLOWED_REPOS` is configured and `repository.full_name` is not allowed (case-insensitive), it records the delivery and returns `200 {"ok":true,"status":"ignored"}`.
6. Matching `issues`, `pull_request`, and `push` events upsert concepts in Loredesk via REST; merged PRs also claim and complete linked tasks (`POST /api/v1/tasks/claim`, `PATCH /api/v1/tasks/{id}`).
7. The delivery ID is recorded only after the desk writes succeed (or the event is intentionally ignored), so a failed write returns `502` and GitHub can redeliver safely.

## Prerequisites

- Node.js >= 22.16
- A running Loredesk server (`npx loredesk` locally, or a remote desk with a Bearer token)
- A public HTTPS URL forwarding to this receiver so GitHub can deliver webhooks (for example via a reverse proxy, Cloudflare Tunnel, Tailscale Funnel, or ngrok)

## 1. Start the receiver

### Local desk (loopback, tokenless mode)

Start Loredesk locally (`npx loredesk`), then start the receiver with `GITHUB_WEBHOOK_ALLOW_PRIVATE=1` (required whenever `LOREDESK_URL` targets loopback or a private network):

```bash
export GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export LOREDESK_URL="http://127.0.0.1:4747"
export LOREDESK_ACTOR="agent:github"
export GITHUB_WEBHOOK_ALLOW_PRIVATE=1
export GITHUB_ALLOWED_REPOS="your-org/your-repo"

node --experimental-strip-types examples/github-webhook/receiver.ts
```

### Remote desk (token mode)

Issue a token for the receiver actor on the desk host (`loredesk connect agent:github --url https://desk.example.com`) and omit `GITHUB_WEBHOOK_ALLOW_PRIVATE` when `LOREDESK_URL` is public:

```bash
export GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export LOREDESK_URL="https://desk.example.com"
export LOREDESK_TOKEN="ld_..."
export GITHUB_ALLOWED_REPOS="your-org/your-repo"

node --experimental-strip-types examples/github-webhook/receiver.ts
```

In token mode, the receiver calls `GET /api/v1/orient` at startup to verify the token and resolve its actor (and fails fast if an explicit `LOREDESK_ACTOR` does not match).

## 2. Configure the GitHub webhook

In your GitHub repository (or organization) **Settings -> Webhooks -> Add webhook**:

- **Payload URL:** `https://<your-receiver-host>/github/webhook`
- **Content type:** **`application/json`** (required — `application/x-www-form-urlencoded` is rejected with HTTP `415`)
- **Secret:** the exact value of `GITHUB_WEBHOOK_SECRET`
- **SSL verification:** Enable SSL verification
- **Which events would you like to trigger this webhook?** Select **Let me select individual events** and check:
  - **Issues**
  - **Pull requests**
  - **Pushes**
- Click **Add webhook**. GitHub sends a `ping` delivery; the receiver responds `200 {"ok":true,"status":"pong"}`.

## Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GITHUB_WEBHOOK_SECRET` | **Yes** | — | Shared webhook secret used to verify `X-Hub-Signature-256` |
| `LOREDESK_URL` | No | `http://127.0.0.1:4747` | Base URL of the Loredesk server (validated at startup against SSRF rules) |
| `LOREDESK_TOKEN` | No | *(unset)* | Bearer token for the receiver actor (required in `token` mode; overrides `X-Loredesk-Actor`) |
| `LOREDESK_ACTOR` | No | `agent:github` *(when `LOREDESK_TOKEN` is unset)*; resolved from `GET /api/v1/orient` *(when `LOREDESK_TOKEN` is set)* | Actor ID (`agent:<slug>` or `human:<slug>`) written to desk history. When set alongside `LOREDESK_TOKEN`, must match the token's actor or startup fails |
| `GITHUB_WEBHOOK_HOST` | No | `127.0.0.1` | Bind host for the receiver HTTP server |
| `GITHUB_WEBHOOK_PORT` | No | `4751` | Bind port for the receiver HTTP server |
| `GITHUB_WEBHOOK_STATE` | No | `./.loredesk-github-webhook.json` | JSON state file storing processed `X-GitHub-Delivery` IDs and `issueTasks` mappings |
| `GITHUB_WEBHOOK_ALLOW_PRIVATE` | No | `0` *(off)* | Set to `1` (`true`/`yes`) to allow loopback/private `LOREDESK_URL` targets |
| `GITHUB_WEBHOOK_MAX_BODY_BYTES` | No | `1048576` *(1 MiB)* | Maximum accepted request body size in bytes (1 to 26,214,400 / 25 MiB) |
| `GITHUB_ALLOWED_REPOS` | No | *(all repos)* | Optional comma-separated list of allowed `owner/repo` values (case-insensitive). If set but yields zero valid entries (e.g. `","`), startup fails |
| `GITHUB_PUSH_BRANCHES` | No | *(repository `default_branch` only)* | Optional comma-separated list of branch names to record on `push` events. If set but yields zero valid entries, startup fails |
| `GITHUB_CREATE_ISSUE_TASKS` | No | `0` *(off)* | Set to `1` (`true`/`yes`) to also create a Loredesk task on `issues.opened` |
| `GITHUB_TASK_ASSIGNEE` | No | *(unset)* | Optional actor ID (`agent:<slug>` or `human:<slug>`) assigned to tasks created when `GITHUB_CREATE_ISSUE_TASKS=1` |

## Endpoints

- `POST /github/webhook` — receives signed GitHub webhook deliveries (`Content-Type: application/json`).
- `GET /healthz` — returns `200 {"ok":true}` without exposing secrets.
- Wrong methods return `405` with an `Allow` header; other paths return `404`.

## Event mapping

Owner and repository names are normalized deterministically into valid lowercase OKF concept ID segments (`[a-z0-9-_]`, capped at 60 characters with a hash suffix if truncated, and `gh-`-prefixed if equal to the reserved OKF names `index` or `log`).

| GitHub event | Actions / filter | Loredesk effect |
| --- | --- | --- |
| `ping` | *(any)* | Returns `200 {"ok":true,"status":"pong"}`; no desk write |
| `issues` | `opened`, `reopened`, `edited`, `closed` | Upserts concept `github/<owner>/<repo>/issues/<number>` (`type: "github-issue"`, title, link, state, author, labels, sanitized body excerpt). Other actions return `200 ignored`. When `GITHUB_CREATE_ISSUE_TASKS=1`, `opened` also creates a task |
| `pull_request` | `opened`, `reopened`, `edited`, `synchronize`, `closed` | Upserts concept `github/<owner>/<repo>/pulls/<number>` (`type: "github-pull-request"`). When `action: "closed"` and `merged: true`, finds linked Loredesk tasks (`tasks/t-xxxxxx` in PR title/body or PR URL in `task.refs`), claims open tasks, and completes them with `"Merged in <pr url> (<merge sha>)"`. Closed unmerged PRs only update the concept |
| `push` | Branch pushes matching `repository.default_branch` (or `GITHUB_PUSH_BRANCHES`); ignores tag pushes and deleted branches | Upserts concept `github/<owner>/<repo>/pushes/<after sha first 12>` (`type: "github-push"`) with branch, pusher, compare link, commit count, and bounded commit list |
| *(any other)* | *(any)* | Returns `200 {"ok":true,"status":"ignored"}` |

## Security notes

- **SHA-256 signature verification over raw bytes:** `X-Hub-Signature-256` is verified with `crypto.timingSafeEqual` over the exact raw `Buffer` received on the wire, before inspecting other headers or parsing JSON. Legacy SHA-1 `X-Hub-Signature` is never accepted.
- **Strict request limits & media type:** only `Content-Type: application/json` is accepted (`415` otherwise). Bodies exceeding `GITHUB_WEBHOOK_MAX_BODY_BYTES` are rejected with `413` and `Connection: close`.
- **Untrusted text neutralization:** control characters are stripped, raw `<` / `>` angle brackets are escaped, URLs are validated to `http:` / `https:`, and titles, descriptions, labels, and commit lists are length-bounded.
- **Outbound SSRF protection:** outbound calls to `LOREDESK_URL` allow only `http:` / `https:` without embedded credentials, never follow redirects (`3xx` fails and is not retried), enforce `AbortController` timeouts and bounded retries, resolve DNS once per attempt, and connect via IP-pinned `node:http`/`node:https` sockets (blocking loopback, RFC 1918/ULA private, CGNAT, link-local/metadata, unspecified, multicast/reserved, and embedded IPv4-in-IPv6 ranges unless `GITHUB_WEBHOOK_ALLOW_PRIVATE=1`, which still keeps link-local/metadata, unspecified, and multicast/reserved blocked).
- **No secret leakage:** secrets are read only from environment variables, validated at startup (naming variable names only), redacted from logs, and never echoed in HTTP responses. Payload bodies are never logged.

## Idempotency and state file

- Processed `X-GitHub-Delivery` IDs and `issueTasks` (`<owner>/<repo>#<number>` -> task ID) mappings are stored in `GITHUB_WEBHOOK_STATE` (written atomically via temp file + rename with `0600` permissions, serialized write queue, each bounded to the most recent 5,000 entries).
- Concurrent requests with the same delivery ID (or the same issue key during task creation) are coalesced behind in-memory per-key locks.
- Deliveries are recorded only after Loredesk writes succeed (or the event is intentionally ignored). Failed desk writes return `502`, allowing GitHub to redeliver. Because concept IDs are deterministic (and unchanged writes are no-ops in Loredesk) and already-done tasks are skipped cleanly, retries after partial success never create duplicates or unnecessary concept versions.
- When `GITHUB_CREATE_ISSUE_TASKS=1`, issue-to-task creation is idempotent even across different `X-GitHub-Delivery` IDs, crashes after task creation, or state file loss: the receiver checks `issueTasks` first, then checks the desk via issue-concept backlinks (O(1)) and a bounded `task.refs` scan across all task states (`open`, `claimed`, `blocked`, `done`, `cancelled`) before creating a new task, recording any discovered task ID in `issueTasks`.

## Limitations

- **Per-instance state:** the JSON deduplication file is local to one receiver process. Running multiple replicas behind a load balancer without shared storage could process the same delivery more than once (concept writes remain safe because IDs are deterministic and unchanged writes are no-ops, and issue task creation checks the desk before creating, though simultaneous uncoordinated replicas could still race on task creation).
- **Bounded `task.refs` scan:** on PR merge, tasks mentioned directly as `tasks/t-xxxxxx` in the PR title/body are always checked; scanning additional tasks by matching `task.refs` URL inspects up to 50 tasks total (interleaved fairly across `open` and `claimed` states so a large open backlog cannot starve claimed tasks) to stay well within GitHub's webhook timeout. On `issues.opened` with `GITHUB_CREATE_ISSUE_TASKS=1`, receiver-created tasks are found in O(1) via concept backlinks even beyond 50 tasks, while tasks linked only via `task.refs` use the same 50-task bounded scan across all task states.
- **Task ownership:** tasks already claimed by another actor (`LEASE_HELD`), assigned exclusively to another actor (`NOT_ASSIGNED_TO_YOU`), blocked (`INVALID_TRANSITION`), or waiting on dependencies (`NOT_READY`) are logged and skipped rather than failing the webhook delivery. Tasks already claimed by the receiver actor itself are completed directly.
