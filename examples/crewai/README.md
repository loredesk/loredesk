# Loredesk + CrewAI

Connects a [CrewAI](https://docs.crewai.com/) agent (`crewai>=1.15`) to a Loredesk desk using `MCPServerHTTP` over Streamable HTTP MCP (`/mcp`).

## Prerequisites

- Python `>= 3.10, < 3.14`
- A running Loredesk desk (default `http://127.0.0.1:4747`):

```bash
npx loredesk
```

## Install

```bash
cd examples/crewai
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Or with [`uv`](https://docs.astral.sh/uv/):

```bash
cd examples/crewai
uv venv
uv pip install -r requirements.txt
```

## Run the smoke check (no API key required)

`smoke.py` uses CrewAI's built-in `crewai.mcp.client.MCPClient` and `HTTPTransport` (the same Streamable HTTP client that backs `MCPServerHTTP`) so it exercises the live MCP connection without calling an LLM. It lists tools, checks `orient`, `search`, `read`, and `write`, creates and updates `notes/crewai-smoke` with `expected_version`, reads it back, and searches for it:

```bash
.venv/bin/python smoke.py
```

## Run the crew

Requires an `OPENAI_API_KEY` (CrewAI's default provider; set `LOREDESK_MODEL` or CrewAI's `MODEL` env var to use another provider):

```bash
export OPENAI_API_KEY="sk-..."
.venv/bin/python crew.py
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOREDESK_URL` | `http://127.0.0.1:4747` | Base URL of the Loredesk server (`/mcp` is appended) |
| `LOREDESK_TOKEN` | *(unset)* | Optional Bearer token (`Authorization: Bearer <token>`) |
| `LOREDESK_ACTOR` | `agent:crewai` | Local actor header (`X-Loredesk-Actor`), sent only when `LOREDESK_TOKEN` is unset |
| `LOREDESK_MODEL` | *(CrewAI default)* | Optional model override passed as `Agent(llm=...)` |
| `LOREDESK_TOPIC` | `pricing` | Search topic for the example task |
| `OPENAI_API_KEY` | *(required for `crew.py` with default model)* | OpenAI API key used by CrewAI |

## Remote or token-mode desks

In token mode (`loredesk --require-token` or a non-loopback/remote desk), issue a token on the desk host and set `LOREDESK_URL` and `LOREDESK_TOKEN`:

```bash
npx loredesk connect agent:crewai --url https://desk.example.com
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
