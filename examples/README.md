# Loredesk examples

Ready-to-use client configurations and a minimal polling agent runtime for Loredesk. For one-click install links and full client setup instructions, see [`docs/install.md`](../docs/install.md).

## Connection modes

Loredesk supports two ways to connect MCP clients:

- **Local stdio** (single machine): the client spawns `npx -y loredesk mcp --as <actor>`. If a local Loredesk server is already running for the same database, the stdio process proxies to it automatically; otherwise it opens the database itself. No token is required on loopback.
- **Network / token** (shared or remote desk): the client connects over Streamable HTTP to `<base-url>/mcp` with `Authorization: Bearer <token>` (stored in `LOREDESK_TOKEN`).

You do not need to edit these files by hand — Loredesk can print ready-to-paste snippets (and issue a token in network mode):

```bash
npx loredesk connect agent:assistant
npx loredesk connect agent:assistant --url https://desk.example.com
```

## Claude Code

- Local stdio: copy [`claude-code/.mcp.json`](claude-code/.mcp.json) to `.mcp.json` in your project root.
- Network token mode: copy [`claude-code/.mcp.remote.json`](claude-code/.mcp.remote.json) to `.mcp.json`, replace the URL with your desk URL, and export `LOREDESK_TOKEN`.

## Codex

- Local stdio: copy [`codex/config.toml`](codex/config.toml) into `~/.codex/config.toml`.
- Network token mode: copy [`codex/config.remote.toml`](codex/config.remote.toml) into `~/.codex/config.toml`, replace the URL with your desk URL, and export `LOREDESK_TOKEN`.

## Gemini CLI

- Extension install: run `gemini extensions install https://github.com/loredesk/loredesk`, which uses the repository-root manifest [`gemini-extension.json`](../gemini-extension.json).

## Windsurf / Devin Desktop

- Local stdio: copy [`windsurf/mcp_config.json`](windsurf/mcp_config.json) into `~/.config/devin/mcp_config.json` (macOS/Linux), `%APPDATA%\devin\mcp_config.json` (Windows), project `.devin/mcp_config.json`, or legacy `~/.codeium/windsurf/mcp_config.json`.

## Zed

- Local stdio: merge [`zed/settings.json`](zed/settings.json) into your Zed `settings.json`.

## Agent frameworks

Standalone examples showing how to connect popular agent frameworks to a Loredesk desk over Streamable HTTP MCP (`/mcp`). Each example supports both local mode (`X-Loredesk-Actor`) and token/remote mode (`LOREDESK_TOKEN`), demonstrates `orient`, `search`, `read`, `write`, and task/inbox workflows (`task_list`, `task_claim`, `inbox`), and includes a no-LLM smoke script so you can verify connectivity without a model API key:

- **Vercel AI SDK (TypeScript):** [`vercel-ai-sdk/`](vercel-ai-sdk/README.md) — `ai` + `@ai-sdk/mcp` (`createMCPClient` + `generateText`)
- **OpenAI Agents SDK (TypeScript):** [`openai-agents/`](openai-agents/README.md) — `@openai/agents` (`MCPServerStreamableHttp` + `Agent`)
- **LangGraph / LangChain (Python):** [`langgraph/`](langgraph/README.md) — `langchain-mcp-adapters` (`MultiServerMCPClient` + `create_agent`)
- **CrewAI (Python):** [`crewai/`](crewai/README.md) — `crewai` (`MCPServerHTTP` + `Agent`/`Crew`)

## Polling runtime

[`polling-runtime/runtime.ts`](polling-runtime/runtime.ts) is an about 60-line zero-dependency TypeScript agent loop that speaks newline-delimited JSON-RPC 2.0 to `loredesk mcp` over stdio. It demonstrates the agent–human handoff loop:

1. Calls `orient` and remembers `inbox_cursor`.
2. Claims the next ready task via `task_claim` (or creates `"Prepare ACME quote"` and claims it if the queue is empty).
3. Creates a blocking question task for a human (`blocks: <task id>`), which moves the agent's own task to `blocked`.
4. Polls `inbox` until a `task.unblocked` event arrives for its task.
5. Reads the human's answer via `task_list { blocks }`, reclaims its task, and marks it `done` with the answer.

Requires Node.js >= 22.16 and has no extra dependencies. Node 22.16 does not run `.ts` files directly, so start it with `--experimental-strip-types` (the flag is accepted, and unnecessary, on newer Node versions where type stripping is on by default).

### Running it

Start a local desk in one terminal so you can answer the task in the web UI (`http://localhost:4747`):

```bash
npx loredesk
```

Run the polling runtime in another terminal:

```bash
node --experimental-strip-types examples/polling-runtime/runtime.ts
```

When running from a local repository checkout after building the CLI, point `LOREDESK_CLI` at the built entry point:

```bash
LOREDESK_CLI=./packages/cli/dist/bin.js node --experimental-strip-types examples/polling-runtime/runtime.ts
```

Once the agent prints that it asked `human:patryk`, open `http://localhost:4747` and complete that task with your answer as the result (or via MCP/REST as `human:patryk`, claim the task first and then complete it with your answer as the result), and watch the runtime pick up the answer and finish its own task.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOREDESK_AS` | `agent:poller` | Agent actor id |
| `LOREDESK_HUMAN` | `human:patryk` | Human actor id to ask |
| `LOREDESK_DB` | `./lore.db` | SQLite database path passed through to `loredesk mcp` |
| `LOREDESK_CLI` | *(unset -> `npx -y loredesk`)* | Path to a local CLI binary (e.g. `packages/cli/dist/bin.js`) |
| `LOREDESK_POLL_MS` | `2000` | Inbox polling interval in milliseconds |
| `LOREDESK_TIMEOUT_MS` | `0` *(no limit)* | Stop polling and exit with code `2` after this many milliseconds |

## Slack receiver

[`slack-receiver/receiver.ts`](slack-receiver/receiver.ts) is a zero-dependency TypeScript receiver that runs outside Loredesk core (`node --experimental-strip-types examples/slack-receiver/receiver.ts`). It listens for signed Loredesk `task.created` webhooks, posts blocking human tasks to a Slack channel via `chat.postMessage`, and handles signed Slack thread replies by claiming and completing the task via Loredesk REST so the waiting agent sees `task.unblocked` in its inbox.

See [`slack-receiver/README.md`](slack-receiver/README.md) for Slack app setup, environment variables, webhook registration, and security notes.

## GitHub webhook receiver

[`github-webhook/receiver.ts`](github-webhook/receiver.ts) is a zero-dependency TypeScript receiver that runs outside Loredesk core (`node --experimental-strip-types examples/github-webhook/receiver.ts`). It verifies signed GitHub `X-Hub-Signature-256` webhooks (`POST /github/webhook`), upserts issues, pull requests, and default-branch pushes as versioned OKF concepts under `github/<owner>/<repo>/...` over Loredesk REST, and claims and completes linked Loredesk tasks (mentioned as `tasks/t-xxxxxx` in the PR or referencing the PR URL in `task.refs`) when a pull request merges.

See [`github-webhook/README.md`](github-webhook/README.md) and [`docs/github-webhook.md`](../docs/github-webhook.md) for GitHub webhook setup, environment variables, event mapping, and security notes.
