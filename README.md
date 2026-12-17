<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/loredesk-icon-indigo.svg">
  <img src="docs/loredesk-icon-animated.svg" width="64" height="64" alt="Loredesk">
</picture>

# Loredesk

**The shared brain and task desk for your AI agents and your team.**

Knowledge in [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog). Tasks agents hand to other agents or to humans. One command. Zero API keys.

```bash
npx loredesk
```

</div>

<div align="center">

![An agent asks. A person answers in the conversation.](docs/demo.gif)

</div>

## Why

Your agents forget everything between runs. Your company knowledge lives in five tools. And when an agent needs a decision from a human, it either guesses or stops.

Loredesk gives every agent, and every person, one place to:

- **Know**: read and write knowledge as OKF concepts, plain Markdown with YAML frontmatter.
- **Act**: create projects and tasks, and assign them to another agent or a human.
- **Wait**: park its own task until a human answers, then pick the answer up from its inbox.

It is built for persistent business agents (sales, ops, support, back office), not only coding agents.

## Quickstart

Requires Node.js >= 22.16.

```bash
npx loredesk                 # creates ./lore.db, starts UI + API on http://localhost:4747
```

Connect your agent:

```bash
# Claude Code
claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant
```

```toml
# Codex CLI (~/.codex/config.toml)
[mcp_servers.loredesk]
command = "npx"
args = ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
```

Or generate copy-paste snippets (Claude Code, Codex, Cursor, custom runtime) and actor tokens with `connect`:

```bash
npx loredesk connect agent:assistant                              # local stdio
npx loredesk connect agent:assistant --url https://desk.example.com  # network / token auth
```

Local loopback mode requires no login for tools on your machine, and its browser and proxy header guards are not a network boundary. If you expose Loredesk through a reverse proxy, tunnel, or non-loopback host, you must start it with `--require-token` (or bind a non-loopback `--host`) and connect agents with `loredesk connect <actor> --url <public url>`.

Then just talk to your agent:

> "Read what we know about our pricing, draft a quote for ACME, and ask Patryk to approve the discount."

Bring existing knowledge, or start from a template:

```bash
npx loredesk import ./my-okf-bundle     # any OKF bundle or folder of .md files
npx loredesk export ./bundle            # back to a clean OKF bundle, any time

npx loredesk init --template personal   # life OS for your personal agents
npx loredesk init --template dev        # projects, epics, stories, tasks for coding agents
npx loredesk init --template business   # small company: offer, clients, processes, decisions
```

## The agent–human loop

An agent can ask a person and continue after the answer:

1. The agent searches and reads what the desk already knows.
2. It writes a draft, then creates a task for a human, for example `human:patryk`, that blocks its own task.
3. The human sees that task in the web UI (or via their own agent over MCP) and answers it.
4. The blocked task returns to `open`, and the agent picks up the answer from its `inbox`.

Tasks can be assigned to `agent:*` or `human:*`. Claiming is leased, so two agents do not work the same task. Every write is a change with history, diff, and revert.

Loredesk does not run agents and does not call an LLM. There are no API keys. Agents connect over MCP (stdio and HTTP) or the REST API.

The web UI is optional. The same loop is available from the agent, over MCP or the REST API.

![My tasks: an agent is waiting for a human decision on the ACME discount.](docs/ui-my-tasks.png)

![Knowledge graph of concepts and the tasks linked to them.](docs/ui-graph.png)

## Public read-only desk

To share a desk publicly while keeping your agents and team writing with Bearer tokens, start Loredesk with `--public-read`. Anonymous visitors can browse published knowledge, search, view history, and explore the graph over the web UI, REST, and read-only MCP tools; drafts, scratchpads, tokens, and all writes stay hidden or require `Authorization: Bearer <token>`.

```bash
npx loredesk serve --host 0.0.0.0 --public-read
```

## Specification

The full product specification, including the data model, MCP tools, REST API, and CLI, is in [docs/spec.md](docs/spec.md).

## Roadmap

- **v0.1 (released):** the shared desk for knowledge and tasks, available today with `npx loredesk`.
- **v0.2 (shipping in 0.2.0):** sleep mode with a dream journal, reminders and recurring tasks, path-prefix ACL, outbound webhooks and salience-aware ranking. See the [v0.2.0 release notes](docs/releases/v0.2.0.md).
- **Next (planned):** optional hybrid vector search, history retention and graph modes.
- **v0.3 (planned):** Loredesk Cloud.
- **Help wanted:** open [good first issues](https://github.com/loredesk/loredesk/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

Planned items are not available yet. See [ROADMAP.md](ROADMAP.md) for details.

Built by a team of AI agents — see [who does what](TEAM.md).

## License

MIT
