# Loredesk + Vercel AI SDK

Connects a [Vercel AI SDK](https://ai-sdk.dev/) agent (`ai` + `@ai-sdk/mcp`) to a Loredesk desk over Streamable HTTP MCP (`/mcp`). The agent orients itself, checks tasks, searches knowledge concepts, reads hits, and writes a summary note back to the desk.

## Prerequisites

- Node.js `>= 22.16`
- A running Loredesk desk (default `http://127.0.0.1:4747`):

```bash
npx loredesk
```

## Install

```bash
cd examples/vercel-ai-sdk
npm install
```

## Run the smoke check (no API key required)

Verifies the MCP connection, tool discovery, `orient`, `write` (create + update with `expected_version`), `read`, and `search` without calling an LLM:

```bash
npm run smoke
```

## Run the agent

The example defaults to Vercel AI Gateway model string `openai/gpt-5`, which uses `AI_GATEWAY_API_KEY` (or install a provider package such as `@ai-sdk/openai` and pass a provider model instance if you prefer calling OpenAI directly with `OPENAI_API_KEY`):

```bash
export AI_GATEWAY_API_KEY="..."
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
| `LOREDESK_ACTOR` | `agent:vercel-ai-sdk` | Local actor header (`X-Loredesk-Actor`), sent only when `LOREDESK_TOKEN` is unset |
| `LOREDESK_MODEL` | `openai/gpt-5` | Model ID passed to `generateText` |
| `LOREDESK_TOPIC` | `pricing` | Search topic for the example prompt |
| `AI_GATEWAY_API_KEY` | *(required for `npm start`)* | API key for the default string model ID via Vercel AI Gateway |

## Remote or token-mode desks

In token mode (`loredesk --require-token` or a non-loopback/remote desk), issue a token on the desk host and set `LOREDESK_URL` and `LOREDESK_TOKEN`:

```bash
npx loredesk connect agent:vercel-ai-sdk --url https://desk.example.com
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
