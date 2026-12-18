# Slack receiver for Loredesk human tasks

[`receiver.ts`](receiver.ts) is a zero-dependency TypeScript bridge that runs **outside Loredesk core** (Node.js >= 22.16). When an agent creates a blocking task assigned to a human, the receiver posts it to Slack; when the human replies in that Slack thread, the receiver claims and completes the task via the Loredesk REST API so the waiting agent wakes up with `task.unblocked` in its inbox.

## How it works

1. An agent parks its own task by creating a blocking question task for a human (`task_create` with `assignee: "human:<name>"` and `blocks: "<agent task id>"`).
2. Loredesk's outbound webhook dispatcher delivers a signed `task.created` event to `POST /loredesk/webhook`.
3. The receiver verifies `X-Loredesk-Timestamp` and `X-Loredesk-Signature`, deduplicates by `seq` / `X-Loredesk-Delivery`, fetches the task via `GET /api/v1/concepts/{id}`, confirms it is an open blocking task for the configured human actor, and calls Slack's `chat.postMessage` API.
4. The receiver records the `(channel, ts) -> task_id` mapping in its local JSON state file.
5. When a human replies in that Slack thread, Slack sends a signed `event_callback` to `POST /slack/events`.
6. The receiver verifies `X-Slack-Request-Timestamp` and `X-Slack-Signature`, deduplicates by `event_id`, claims the task (`POST /api/v1/tasks/claim`), and marks it `done` (`PATCH /api/v1/tasks/{id}`) with the trimmed reply text as `result`.
7. Loredesk unblocks the agent's waiting task and emits `task.unblocked` to the agent's inbox.

## Prerequisites

- Node.js >= 22.16
- A running Loredesk server (`npx loredesk` locally, or a remote desk with a token for your `human:*` actor)
- A Slack app installed in your workspace
- A public HTTPS URL forwarding to this receiver so Slack can deliver Events API callbacks (for example via a reverse proxy, Cloudflare Tunnel, Tailscale Funnel, or ngrok)

## 1. Create the Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App** -> **From scratch**.
2. Under **OAuth & Permissions** -> **Bot Token Scopes**, add:
   - `chat:write` (to post notifications via `chat.postMessage`)
   - `channels:history` (required for `message.channels` events in public channels) and/or `groups:history` (required for `message.groups` events in private channels)
3. Under **Install App**, install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`) -> `SLACK_BOT_TOKEN`.
4. Under **Basic Information** -> **App Credentials**, copy the **Signing Secret** -> `SLACK_SIGNING_SECRET`.
5. Invite the bot to the target channel (`/invite @your-app`) and note the channel ID (e.g. `C0123456789`) -> `SLACK_CHANNEL`.
6. Once the receiver is running and reachable over HTTPS (steps 2–4 below), open **Event Subscriptions**:
   - Turn **Enable Events** on.
   - Set **Request URL** to `https://<your-receiver-host>/slack/events` (the receiver verifies Slack's signature and responds to the `url_verification` challenge automatically).
   - Under **Subscribe to bot events**, add `message.channels` (public channels) and/or `message.groups` (private channels).
   - Save changes (and reinstall if Slack prompts you).

## 2. Expose the receiver to Slack

Slack requires a public **HTTPS** endpoint for Events API delivery (`POST /slack/events`).

- Run the receiver bound to `127.0.0.1:4750` (the default) behind a reverse proxy or HTTPS tunnel that forwards `/slack/events` (and `/healthz` if desired) to `http://127.0.0.1:4750`.
- Keep `/loredesk/webhook` private if Loredesk runs on the same host or private network, or let your reverse proxy expose it over HTTPS as well.
- **Important:** if you expose Loredesk itself over a tunnel or network, always start Loredesk with `--require-token` (`LOREDESK_REQUIRE_TOKEN=1`) and give the receiver a Bearer token (`LOREDESK_TOKEN`) issued via `loredesk connect human:<name> --url <base>`.

## 3. Start the receiver

Set the required environment variables and run `receiver.ts` directly with Node's type stripping:

```bash
export LOREDESK_URL="http://127.0.0.1:4747"
export LOREDESK_ACTOR="human:patryk"          # or omit for human:local in local mode
export LOREDESK_WEBHOOK_SECRET="whsec_..."    # secret returned when registering the webhook
export SLACK_BOT_TOKEN="xoxb-..."
export SLACK_SIGNING_SECRET="..."
export SLACK_CHANNEL="C0123456789"
# Required only when LOREDESK_URL (or SLACK_API_URL) targets loopback/private networks:
export SLACK_RECEIVER_ALLOW_PRIVATE=1

node --experimental-strip-types examples/slack-receiver/receiver.ts
```

For a remote desk in token mode (no `SLACK_RECEIVER_ALLOW_PRIVATE` needed when both `LOREDESK_URL` and `SLACK_API_URL` are public HTTPS URLs):

```bash
export LOREDESK_URL="https://desk.example.com"
export LOREDESK_TOKEN="ld_..."
export LOREDESK_ACTOR="human:patryk"          # optional filter; recommended on multi-human desks
export LOREDESK_WEBHOOK_SECRET="whsec_..."
export SLACK_BOT_TOKEN="xoxb-..."
export SLACK_SIGNING_SECRET="..."
export SLACK_CHANNEL="C0123456789"
export SLACK_ALLOWED_USERS="U0123456789"      # optional comma-separated Slack user ID allowlist
export SLACK_TEAM_ID="T0123456789"            # optional Slack workspace ID check

node --experimental-strip-types examples/slack-receiver/receiver.ts
```

## 4. Register the Loredesk outbound webhook

Webhooks are registered over REST by a `human:*` actor. For a local desk delivering to `http://127.0.0.1:4750/loredesk/webhook`, start Loredesk with `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1` so the dispatcher is allowed to call loopback targets:

```bash
LOREDESK_WEBHOOK_ALLOW_PRIVATE=1 npx loredesk
```

Then register the webhook subscribed to `task.created`:

```bash
curl -sS -X POST http://127.0.0.1:4747/api/v1/webhooks \
  -H "Content-Type: application/json" \
  -H "X-Loredesk-Actor: human:patryk" \
  -d '{
    "url": "http://127.0.0.1:4750/loredesk/webhook",
    "kinds": ["task.created"]
  }'
```

(In token mode, replace `-H "X-Loredesk-Actor: ..."` with `-H "Authorization: Bearer $LOREDESK_TOKEN"`.)

Copy the one-time `secret` from the `201` response into `LOREDESK_WEBHOOK_SECRET` (or supply your own 16–512 character `secret` in the JSON body) and start the receiver.

## Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `LOREDESK_URL` | No | `http://127.0.0.1:4747` | Base URL of the Loredesk server |
| `LOREDESK_TOKEN` | No | *(unset)* | Bearer token for a `human:*` actor (required in `token` mode; overrides `X-Loredesk-Actor`) |
| `LOREDESK_ACTOR` | No | `human:local` *(when `LOREDESK_TOKEN` is unset)*; the token's actor *(when `LOREDESK_TOKEN` is set, resolved at startup via `GET /api/v1/orient`)* | Human actor ID used as `X-Loredesk-Actor` in local mode and to filter `task.assignee`. With `LOREDESK_TOKEN`, the token must belong to a `human:*` actor and an explicit `LOREDESK_ACTOR` must match it, otherwise startup fails |
| `LOREDESK_WEBHOOK_SECRET` | **Yes** | — | HMAC-SHA256 signing secret from `POST /api/v1/webhooks` |
| `SLACK_BOT_TOKEN` | **Yes** | — | Slack bot token (`xoxb-...`) with `chat:write` scope |
| `SLACK_SIGNING_SECRET` | **Yes** | — | Slack app signing secret for verifying `POST /slack/events` |
| `SLACK_CHANNEL` | **Yes** | — | Target Slack channel ID (e.g. `C0123456789`) |
| `SLACK_API_URL` | No | `https://slack.com/api` | Slack Web API base URL (must be `https://` unless `SLACK_RECEIVER_ALLOW_PRIVATE=1`) |
| `SLACK_ALLOWED_USERS` | No | *(all non-bot users)* | Optional comma-separated list of Slack user IDs allowed to complete tasks. If set but no IDs remain after trimming (e.g. `","`), startup fails instead of allowing everyone |
| `SLACK_TEAM_ID` | No | *(any workspace)* | Optional Slack workspace (`team_id`) check for `event_callback` payloads |
| `SLACK_RECEIVER_HOST` | No | `127.0.0.1` | Bind host for the receiver HTTP server |
| `SLACK_RECEIVER_PORT` | No | `4750` | Bind port for the receiver HTTP server |
| `SLACK_RECEIVER_STATE` | No | `./.loredesk-slack-receiver.json` | JSON state file storing thread mappings and deduplication history |
| `SLACK_RECEIVER_ALLOW_PRIVATE` | No | `0` *(off)* | Set to `1` to allow loopback/private outbound targets (and `http://` Slack mock URLs in tests) |

## Endpoints

- `POST /loredesk/webhook` — receives signed Loredesk outbound webhook deliveries.
- `POST /slack/events` — receives signed Slack Events API requests (`url_verification` and `event_callback`).
- `GET /healthz` — returns `200 {"ok":true}` without exposing secrets.
- All other paths return `404`; wrong methods return `405`.

## Behaviour and security notes

- **Strict signature & replay verification:**
  - `/loredesk/webhook` verifies `X-Loredesk-Timestamp` (within 300 s) and `X-Loredesk-Signature` (`sha256=<HMAC-SHA256(secret, "${timestamp}.${rawBody}")>`) using `crypto.timingSafeEqual`.
  - `/slack/events` verifies `X-Slack-Request-Timestamp` (within 300 s) and `X-Slack-Signature` (`v0=<HMAC-SHA256(signingSecret, "v0:${timestamp}:${rawBody}")>`) using `crypto.timingSafeEqual`, including on `url_verification` requests.
- **Request size limits:** request bodies larger than 256 KiB are rejected with HTTP `413`.
- **mrkdwn escaping:** task title, IDs, and body excerpts (truncated to 1,500 characters) have `&`, `<`, and `>` escaped so task content cannot inject `<!channel>`, `<@U...>`, or clickable links into Slack.
- **Reply filtering & idempotency:** only human thread replies (`thread_ts` present and `thread_ts !== ts`, no `subtype`, no `bot_id`, non-empty trimmed text capped at 4,000 characters) in a tracked thread complete tasks. Duplicate Loredesk deliveries (`seq` / `X-Loredesk-Delivery`) and Slack retries (`event_id`) are deduplicated in the atomically persisted state file (`0600` permissions, bounded to the most recent 5,000 entries). Tasks that are already `done`, `cancelled`, or missing return `200` without failing.
- **Outbound SSRF protection:** outbound calls to `LOREDESK_URL` and `SLACK_API_URL` allow only `http:` / `https:` without embedded credentials, never follow redirects (any `3xx` response from the `node:http` / `node:https` request is treated as a failure and is not retried), use bounded `AbortController` timeouts and bounded retries, and resolve DNS once per attempt, then connect only to the vetted IP addresses (IP-pinned `node:http`/`node:https` request with a custom `lookup`, preserving `Host` and TLS SNI, falling back to the next vetted address only if the connection fails before a response), blocking loopback, RFC 1918 private, CGNAT (`100.64/10`), ULA (`fc00::/7`), link-local/metadata (`169.254/16`, `fe80::/10`), unspecified, multicast/reserved, and IPv4-mapped/transition IPv6 targets. Setting `SLACK_RECEIVER_ALLOW_PRIVATE=1` opts in to loopback, RFC 1918/ULA private, and CGNAT targets (and `http:` for `SLACK_API_URL` in local tests) while link-local/metadata, unspecified, and multicast/reserved addresses remain blocked.
- **No secret leakage:** tokens and signing secrets are read only from environment variables, validated at startup (naming missing variable names only), and redacted from error logs and HTTP responses.
- **Identity of replies:** the answer is written as the receiver's human actor (`LOREDESK_ACTOR` / the token's actor), not as a per-Slack-user Loredesk actor. Use `SLACK_ALLOWED_USERS` to limit which Slack users may answer. The first valid reply in the thread completes the task; later replies in the same thread are ignored.
