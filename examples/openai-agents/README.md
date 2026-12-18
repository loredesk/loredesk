# Loredesk + OpenAI Agents SDK

Connects an [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/) agent (`@openai/agents`) to a Loredesk desk using `MCPServerStreamableHttp` over Streamable HTTP MCP (`/mcp`).

## Prerequisites

- Node.js `>= 22.16`
- A running Loredesk desk (default `http://127.0.0.1:4747`):

```bash
npx loredesk
```

## Install

```bash
cd examples/openai-agents
npm install
```

## Run the smoke check (no API key required)

Connects `MCPServerStreamableHttp`, verifies `orient`, `search`, `read`, and `write` are exposed, creates and updates `notes/openai-agents-smoke` with `expected_version`, reads it back, and searches for it:

```bash
npm run smoke
```

## Run the agent

Requires an `OPENAI_API_KEY` (uses the OpenAI Agents SDK default model unless `LOREDESK_MODEL` is set):

```bash
export OPENAI_API_KEY="sk-..."
npm start
```

You can also run typechecking with:

```bash
npm run typecheck
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOREDESK_URL` | `http://127.0.0.1:4747` | Base URL of the Loredesk server (`/mcp` is appended) |
| `LOREDESK_TOKEN` | *(unset)* | Optional Bearer token (`Authorization: Bearer <token>`) |
| `LOREDESK_ACTOR` | `agent:openai-agents` | Local actor header (`X-Loredesk-Actor`), sent only when `LOREDESK_TOKEN` is unset |
| `LOREDESK_MODEL` | *(SDK default)* | Optional OpenAI model override passed to `new Agent({ model })` |
| `LOREDESK_TOPIC` | `pricing` | Search topic for the example prompt |
| `OPENAI_API_KEY` | *(required for `npm start`)* | OpenAI API key used by `@openai/agents` |

## Remote or token-mode desks

In token mode (`loredesk --require-token` or a non-loopback/remote desk), issue a token on the desk host and export `LOREDESK_URL` and `LOREDESK_TOKEN`:

```bash
npx loredesk connect agent:openai-agents --url https://desk.example.com
export LOREDESK_URL="https://desk.example.com"
export LOREDESK_TOKEN="ld_..."
npm run smoke
```

When `LOREDESK_TOKEN` is set, the client sends `Authorization: Bearer <token>` and omits `X-Loredesk-Actor`.

## Loredesk MCP tools used

- `orient`
- `search`
- `read`
- `write`
- `task_list`
- `task_claim`
- `inbox`
