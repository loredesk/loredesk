# Notifications & Reply-to-Answer

Loredesk includes out-of-the-box outbound notifications and cryptographically verified **reply-to-answer** callbacks for human tasks across **Slack**, **Discord**, **Telegram**, **ntfy**, **Email (SMTP)**, and **generic JSON webhooks** — with zero external runtime dependencies.

When an AI agent creates a blocking task assigned to a `human:*` actor (`filter_mode: "blocking_human"`), Loredesk sends a notification to your configured channel. Replying through the signed callback (`POST /api/v1/webhooks/{id}/reply`) claims and completes the task with your answer as `result`, automatically unblocking the waiting agent's parent task and posting `task.unblocked` to its inbox.

---

## Quick Setup via Environment Variables

Set any of these environment variables before starting `loredesk serve` to idempotently auto-register `blocking_human` notification channels (URLs and secrets are never logged):

| Environment Variable | Channel | URL Format |
| --- | --- | --- |
| `LOREDESK_NOTIFY_SLACK_URL` | `slack` | `https://hooks.slack.com/services/T.../B.../...` |
| `LOREDESK_NOTIFY_DISCORD_URL` | `discord` | `https://discord.com/api/webhooks/<id>/<token>` |
| `LOREDESK_NOTIFY_TELEGRAM_URL` | `telegram` | `https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>` |
| `LOREDESK_NOTIFY_NTFY_URL` | `ntfy` | `https://[:tk_token@]ntfy.sh/<topic>` |
| `LOREDESK_NOTIFY_EMAIL_URL` | `email` | `smtps://user:pass@smtp.example.com:465?from=bot@example.com&to=you@example.com` |
| `LOREDESK_NOTIFY_WEBHOOK_URL` | `generic` | `https://hooks.example.com/loredesk` |
| `LOREDESK_NOTIFY_SECRET` | all | Optional shared signing/verification secret (16–512 chars) |

You can also manage channels via CLI (`loredesk webhooks add|list|deliveries|enable|remove`) or REST (`POST /api/v1/webhooks`).

---

## Channel Guides

### 1. Telegram

**Register via CLI:**
```bash
loredesk webhooks add \
  "https://api.telegram.org/bot123456:ABC-DEF/sendMessage?chat_id=-1001234567890" \
  --channel telegram \
  --filter blocking_human
```
Optional query parameter: `&message_thread_id=42` for Telegram forum topics.

**Enable direct reply-to-answer:**
Save the generated `secret` from registration and register Loredesk's reply endpoint as your bot's webhook with Telegram's `secret_token`:
```bash
curl -X POST "https://api.telegram.org/bot123456:ABC-DEF/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://your-loredesk.example.com/api/v1/webhooks/<webhook_id>/reply",
    "secret_token": "<webhook_secret>"
  }'
```
- **Verification:** `X-Telegram-Bot-Api-Secret-Token` (constant-time match against `secret`) **plus** `message.chat.id` verification against the configured `chat_id` (other chats are rejected with `403 FORBIDDEN`).
- **Correlation:** reply directly to the bot's notification message (matched via `webhook_reply_links` on `reply_to_message.message_id`), quote a message containing `tasks/t-xxx`, or send `tasks/t-xxx <your answer>`.
- **Deduplication:** duplicate Telegram `update_id` deliveries return `200 { ok: true, ..., deduplicated: true }`.

---

### 2. ntfy

**Register via CLI:**
```bash
# Public or self-hosted ntfy with access token (tk_... -> Authorization: Bearer)
loredesk webhooks add "https://:tk_your_token@ntfy.sh/loredesk-alerts" \
  --channel ntfy \
  --filter blocking_human

# Or with Basic auth (username:password -> Authorization: Basic)
loredesk webhooks add "https://user:pass@ntfy.example.com/loredesk-alerts" \
  --channel ntfy \
  --filter blocking_human
```
Loredesk sends plain-text UTF-8 notifications with `Title`, `Priority: high` (for blocking human tasks), `Tags`, and `X-Loredesk-Task-Id`.

**Reply-to-answer:**
POST to `/api/v1/webhooks/<webhook_id>/reply` authenticated with either:
- `Authorization: Bearer <webhook_secret>`, **or**
- `X-Loredesk-Timestamp` + `X-Loredesk-Signature` HMAC-SHA256.

Supported payload formats:
- **Plain text:** `Content-Type: text/plain` with body `tasks/t-abc123 Ship it!` (or `X-Loredesk-Task-Id: tasks/t-abc123` header with body `Ship it!`).
- **JSON (native ntfy or structured):** `{ "id": "msg_1", "title": "Re: tasks/t-abc123", "message": "Ship it!" }` or `{ "task_id": "tasks/t-abc123", "reply": "Ship it!" }`.
- **Deduplication:** duplicate ntfy `id` values (or `X-Loredesk-Reply-Id`) return `deduplicated: true`.

---

### 3. Email (SMTP + Reply-to-Answer)

Loredesk ships a zero-dependency IP-pinned SMTP(S) client built directly on Node's `node:net` and `node:tls`:
- `smtps://` — implicit TLS (default port `465`, SNI + certificate verification enabled).
- `smtp://` — default port `587`, automatically upgrades via `STARTTLS` when advertised (`starttls=1` requires STARTTLS; `starttls=0` disables it for local plaintext relays).
- Supports `AUTH PLAIN` and `AUTH LOGIN` from URL credentials.

**Register via CLI:**
```bash
loredesk webhooks add \
  "smtps://mailer:app_password@smtp.example.com:465?from=loredesk@example.com&to=you@example.com&reply_to=reply%2B%7Btask_id%7D@inbound.example.com" \
  --channel email \
  --filter blocking_human
```
- `{task_id}` in `reply_to` is automatically replaced with the task's short slug (e.g. `reply+t-abc123@inbound.example.com`).
- Each outbound email includes a unique `Message-ID` (`<loredesk.<deliveryId>@<fromDomain>>`), subject `[Loredesk] [tasks/t-xxx] <title>`, and `X-Loredesk-Task-Id`.

**Inbound reply bridge:**
Forward inbound email replies from your mail server, local milter, or inbound mail relay to `POST /api/v1/webhooks/<webhook_id>/reply` signed with `X-Loredesk-Timestamp` + `X-Loredesk-Signature` (HMAC-SHA256):
- Accepts **`application/json`** (`{ in_reply_to, references, to, subject, text, message_id }`) or raw **`message/rfc822` / `text/plain`** RFC-5322 messages.
- **Correlation priority:** (1) explicit `task_id`, (2) `In-Reply-To` / `References` matched against outbound `Message-ID` in `webhook_reply_links`, (3) plus-addressing (`reply+t-xxx@domain` or `reply+tasks-t-xxx@domain`), (4) `tasks/t-xxx` in `Subject`.
- Automatically strips quoted reply blocks (`On ... wrote:`, `>`, `-----Original Message-----`, Outlook `From:/Sent:` blocks, and `-- ` signatures).
- Deduplicates by `Message-ID` (or `X-Loredesk-Reply-Id`).

---

### 4. Slack & Discord

- **Slack:** register `https://hooks.slack.com/services/...` (`channel: "slack"`). Inbound replies verify `X-Slack-Signature` (`v0=...`) + `X-Slack-Request-Timestamp` and accept `application/json` or `application/x-www-form-urlencoded` (`text="tasks/t-xxx <answer>"`).
- **Discord:** register `https://discord.com/api/webhooks/<id>/<token>` (`channel: "discord"`), passing your Discord application's 32-byte hex Ed25519 public key as `secret` for inbound interactions (`X-Signature-Ed25519` + `X-Signature-Timestamp`, including `{ "type": 1 }` PING handling).

---

## Security & SSRF Notes

- **Per-channel signature isolation:** `POST /api/v1/webhooks/{id}/reply` binds the verifier strictly to the webhook's registered `channel` — cross-channel headers are always rejected with `401 UNAUTHORIZED`.
- **IP-pinned SSRF protection:** both HTTP(S) and SMTP(S) targets resolve DNS and validate every returned IP against Loredesk's private/link-local/metadata blocklist at registration **and** before every delivery attempt, pinning the socket directly to the vetted IP. Set `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1` only when intentionally targeting local/LAN relays (link-local and metadata ranges remain blocked).
- **Zero secret leaks:** Telegram `/bot<token>/`, ntfy tokens, SMTP credentials, and query parameters are redacted in `GET /api/v1/webhooks`, delivery errors, CLI output, and `loredesk doctor` diagnostics.
