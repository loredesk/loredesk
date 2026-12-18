# Loredesk + LangGraph / LangChain

Connects a [LangGraph](https://www.langchain.com/langgraph) / [LangChain](https://python.langchain.com/) agent (`langchain>=1.0`, `langgraph>=1.0`, `langchain-mcp-adapters>=0.3`) to a Loredesk desk over Streamable HTTP MCP (`/mcp`).

## Prerequisites

- Python `>= 3.11`
- A running Loredesk desk (default `http://127.0.0.1:4747`):

```bash
npx loredesk
```

## Install

```bash
cd examples/langgraph
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Or with [`uv`](https://docs.astral.sh/uv/):

```bash
cd examples/langgraph
uv venv
uv pip install -r requirements.txt
```

## Run the smoke check (no API key required)

Loads Loredesk's MCP tools through `MultiServerMCPClient`, verifies `orient`, `search`, `read`, and `write` are registered, creates and updates `notes/langgraph-smoke` with `expected_version`, reads it back, and searches for it:

```bash
.venv/bin/python smoke.py
```

## Run the agent

Defaults to `LOREDESK_MODEL="openai:gpt-5"`, which requires `OPENAI_API_KEY` (installed via `langchain-openai`; swap `LOREDESK_MODEL` and the provider package if you use Anthropic, Google, etc.):

```bash
export OPENAI_API_KEY="sk-..."
.venv/bin/python agent.py
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOREDESK_URL` | `http://127.0.0.1:4747` | Base URL of the Loredesk server (`/mcp` is appended) |
| `LOREDESK_TOKEN` | *(unset)* | Optional Bearer token (`Authorization: Bearer <token>`) |
| `LOREDESK_ACTOR` | `agent:langgraph` | Local actor header (`X-Loredesk-Actor`), sent only when `LOREDESK_TOKEN` is unset |
| `LOREDESK_MODEL` | `openai:gpt-5` | Model string passed to `create_agent` |
| `LOREDESK_TOPIC` | `pricing` | Search topic for the example prompt |
| `OPENAI_API_KEY` | *(required for `agent.py` with default model)* | API key for the default `openai:gpt-5` provider |

## Remote or token-mode desks

In token mode (`loredesk --require-token` or a non-loopback/remote desk), issue a token on the desk host and set `LOREDESK_URL` and `LOREDESK_TOKEN`:

```bash
npx loredesk connect agent:langgraph --url https://desk.example.com
export LOREDESK_URL="https://desk.example.com"
export LOREDESK_TOKEN="ld_..."
.venv/bin/python smoke.py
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
