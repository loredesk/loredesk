# GitHub Webhook Recipe

Loredesk does not embed a GitHub webhook endpoint in core. Instead, [`examples/github-webhook/receiver.ts`](../examples/github-webhook/receiver.ts) provides a standalone, zero-dependency TypeScript receiver (Node.js >= 22.16) that bridges GitHub webhooks to Loredesk's REST API:

- Syncs GitHub **issues**, **pull requests**, and **default-branch pushes** into versioned OKF knowledge concepts (`github/<owner>/<repo>/...`).
- Automatically **completes linked Loredesk tasks** when a pull request merges — unblocking any downstream dependent tasks in the ready queue.

For the full environment variable reference and endpoint details, see [`examples/github-webhook/README.md`](../examples/github-webhook/README.md).

---

## How tasks link to pull requests

The receiver closes linked tasks whenever a `pull_request` event arrives with `action: "closed"` and `merged: true`. Link a task to a PR in either (or both) of two ways:

1. **Cite the task ID in the PR title or body** (recommended, O(1) lookup):
   Include `tasks/t-xxxxxx` anywhere in the pull request title or description, for example:

   ```markdown
   Closes tasks/t-d00004
   ```

2. **Attach the PR URL to `task.refs`:**
   When a coding agent opens a PR, record it on the task via MCP `task_update` or REST `PATCH /api/v1/tasks/{id}`:

   ```json
   {
     "refs_add": [
       {
         "type": "pr",
         "url": "https://github.com/acme/checkout-api/pull/42",
         "name": "#42"
       }
     ]
   }
   ```

When the PR merges, the receiver:

1. Updates `github/<owner>/<repo>/pulls/<number>` to state `merged` (recording the merge commit SHA).
2. Resolves every linked task (up to 20 tasks per PR; ref URL matching scans up to 50 tasks interleaved fairly across `open` and `claimed` states).
3. For each open, claimable task, calls `POST /api/v1/tasks/claim` followed by `PATCH /api/v1/tasks/{id}` with:
   ```json
   {
     "state": "done",
     "result": "Merged in https://github.com/acme/checkout-api/pull/42 (<merge_commit_sha>)"
   }
   ```
4. Logs and skips tasks that are already `done`/`cancelled`, missing, blocked, assigned to a different actor (`NOT_ASSIGNED_TO_YOU`), or currently leased by another actor (`LEASE_HELD`) — so one unclaimable task never causes GitHub deliveries to fail forever.

> **Tip:** To let `agent:github` close tasks automatically on merge, either leave tasks unassigned after opening the PR or release the coding agent's lease (`task_update` with `state: "open"`). If a task is assigned specifically to another actor, Loredesk enforces `NOT_ASSIGNED_TO_YOU` and the receiver skips it safely.

---

## Quick setup

### 1. Start the receiver

Against a local Loredesk desk (`npx loredesk`):

```bash
export GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export LOREDESK_URL="http://127.0.0.1:4747"
export LOREDESK_ACTOR="agent:github"
export GITHUB_WEBHOOK_ALLOW_PRIVATE=1
export GITHUB_ALLOWED_REPOS="acme/checkout-api"

node --experimental-strip-types examples/github-webhook/receiver.ts
```

Against a remote desk in `token` mode (issue a token with `loredesk connect agent:github --url https://desk.example.com`):

```bash
export GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export LOREDESK_URL="https://desk.example.com"
export LOREDESK_TOKEN="ld_..."
export GITHUB_ALLOWED_REPOS="acme/checkout-api"

node --experimental-strip-types examples/github-webhook/receiver.ts
```

### 2. Expose `/github/webhook` over HTTPS

Bind the receiver to `127.0.0.1:4751` (default) behind a reverse proxy or HTTPS tunnel (Caddy, nginx, Cloudflare Tunnel, Tailscale Funnel) forwarding `POST /github/webhook` to `http://127.0.0.1:4751/github/webhook`.

### 3. Add the webhook in GitHub

Under **Repository Settings -> Webhooks -> Add webhook**:

1. **Payload URL:** `https://<your-host>/github/webhook`
2. **Content type:** `application/json` (required)
3. **Secret:** the `GITHUB_WEBHOOK_SECRET` value
4. **Events:** select **Issues**, **Pull requests**, and **Pushes**

GitHub immediately sends a `ping` event and expects `200 {"ok":true,"status":"pong"}`.

---

## Event-to-desk mapping

| Event | Trigger | Concept / Task action |
| --- | --- | --- |
| `ping` | Webhook setup / test | `200 {"ok":true,"status":"pong"}`, no desk write |
| `issues` | `opened`, `reopened`, `edited`, `closed` | Upserts `github/<owner>/<repo>/issues/<number>` (`type: "github-issue"`). Optional task creation on `opened` via `GITHUB_CREATE_ISSUE_TASKS=1` + `GITHUB_TASK_ASSIGNEE` |
| `pull_request` | `opened`, `reopened`, `edited`, `synchronize`, `closed` | Upserts `github/<owner>/<repo>/pulls/<number>` (`type: "github-pull-request"`). On `closed` with `merged: true`, claims and completes linked Loredesk tasks |
| `push` | Default branch (or `GITHUB_PUSH_BRANCHES`), ignoring tags and branch deletes | Upserts `github/<owner>/<repo>/pushes/<sha12>` (`type: "github-push"`) |
| Other events | Any | `200 {"ok":true,"status":"ignored"}` |

Concept updates use optimistic concurrency (`GET /api/v1/concepts/{id}` followed by `PUT /api/v1/concepts/{id}` with `If-Match: "<version>"`) and retry on `409 VERSION_CONFLICT`.

---

## Security model

- **Raw-byte HMAC-SHA256 verification:** checks `X-Hub-Signature-256` with `crypto.timingSafeEqual` over the exact `Buffer` received before parsing JSON. Never accepts SHA-1 `X-Hub-Signature`.
- **Fail-fast startup validation:** refuses to start if `GITHUB_WEBHOOK_SECRET` is missing, if allowlist variables (`GITHUB_ALLOWED_REPOS`, `GITHUB_PUSH_BRANCHES`) are set but empty (e.g. `","`), if `LOREDESK_URL` violates SSRF rules, or if `LOREDESK_ACTOR` does not match `LOREDESK_TOKEN` via `GET /api/v1/orient`.
- **Body and content-type hardening:** rejects non-`application/json` with `415`, enforces `GITHUB_WEBHOOK_MAX_BODY_BYTES` (default 1 MiB) with `413` + `Connection: close`, and neutralizes control characters and raw HTML angle brackets in untrusted GitHub text.
- **Outbound SSRF protection:** IP-pinned `node:http`/`node:https` requests with DNS validation per attempt, redirect rejection (`3xx` fails), bounded timeouts/retries, and private/loopback blocking unless `GITHUB_WEBHOOK_ALLOW_PRIVATE=1` is set explicitly.
- **Idempotency without silent data loss:** `X-GitHub-Delivery` IDs and `issueTasks` (`<owner>/<repo>#<number>` -> task ID) mappings are persisted atomically (`0600`, each bounded to 5,000 entries); deliveries are recorded only after desk writes succeed, so transient failures return `502` and GitHub redeliveries retry cleanly. Optional `GITHUB_CREATE_ISSUE_TASKS=1` task creation also checks the desk (via concept backlinks and a bounded `task.refs` scan across all task states) before creating, preventing duplicates even on new delivery IDs or after state file loss.
