<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/loredesk-icon-indigo.svg">
  <img src="docs/loredesk-icon-animated.svg" width="64" height="64" alt="Loredesk">
</picture>

# Loredesk

**The shared brain and task desk for your AI agents and your team.**

Knowledge in [Open Knowledge Format](https://github.com/GoogleCloudPlatform/open-knowledge-format). Tasks agents hand to other agents or to humans. One command. Zero API keys.

```bash
npx loredesk
```

</div>

<div align="center">

![Loredesk demo: agents sharing knowledge, humans answering agent questions, and publishing docs](docs/demo.gif)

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

Bring existing knowledge, start from a curated template, or clone a public desk or GitHub OKF repo in one command:

```bash
npx loredesk import ./my-okf-bundle          # any OKF bundle or folder of .md files
npx loredesk export ./bundle                 # back to a clean OKF bundle, any time

npx loredesk init --list-templates           # preview all starter desk templates
npx loredesk init --template saas-engineering
npx loredesk clone https://desk.example.com  # clone a public desk with provenance
npx loredesk clone github:loredesk/loredesk/templates/saas-engineering
```

## Starter Desk Templates

Every template is a valid OKF v0.2 bundle with realistic concepts, section descriptions for `orient()`, a project, sample tasks, suggested actors, and recommended flags (see [docs/templates.md](docs/templates.md) for full previews):

| Template | Best for | Task kinds | Command |
|---|---|---|---|
| `saas-engineering` | Multi-agent SaaS engineering teams (agent rules, ADRs, rollout gates, CTO approval) | `epic` → `story` → `task` | `npx loredesk init --template saas-engineering` |
| `solo-founder` | Solo founders delegating to builder, growth & ops agents with founder gates | `bet` → `milestone` → `task` | `npx loredesk init --template solo-founder` |
| `product-research` | Evidence-driven product discovery, interview synthesis & PRDs | `initiative` → `question` → `task` | `npx loredesk init --template product-research` |
| `dev` | Software engineering repos with coding conventions, ADRs & branch/PR refs | `epic` → `story` → `task` | `npx loredesk init --template dev` |
| `business` | Small companies: offer, clients, processes, decisions & ask-a-human approvals | `project` → `task` | `npx loredesk init --template business` |
| `personal` | Personal life OS with recurring bills, home/health notes & ACL examples | `area` → `goal` → `todo` | `npx loredesk init --template personal` |
| `research` | Academic/technical literature reviews, hypotheses & DOI-cited sources | `project` → `question` → `task` | `npx loredesk init --template research` |
| `maintainer` | Open-source maintainers: triage rules, PR checklists & release runbooks | `milestone` → `issue` → `task` | `npx loredesk init --template maintainer` |
| `sales` | Outbound sales pipelines: ICP, qualification, playbooks & deal steps | `pipeline` → `deal` → `step` | `npx loredesk init --template sales` |
| `support` | Customer support queues: policies, SLAs, playbooks & refund escalations | `queue` → `ticket` | `npx loredesk init --template support` |

## Install in your agent

[Add to Cursor](https://cursor.com/en/install-mcp?name=loredesk&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxvcmVkZXNrIiwibWNwIiwiLS1hcyIsImFnZW50OmFzc2lzdGFudCJdfQ%3D%3D) · [Install in VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522loredesk%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522loredesk%2522%252C%2522mcp%2522%252C%2522--as%2522%252C%2522agent%253Aassistant%2522%255D%257D) · [VS Code Insiders](https://vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522loredesk%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522loredesk%2522%252C%2522mcp%2522%252C%2522--as%2522%252C%2522agent%253Aassistant%2522%255D%257D)

**Recommended:** add `--db /absolute/path/to/lore.db` to the server args so every client opens the same desk; without it the server opens `./lore.db` in the directory the client starts it in (see [docs/install.md](https://github.com/loredesk/loredesk/blob/main/docs/install.md)).

One-click links work when the client is installed on your machine. Gemini CLI: `gemini extensions install https://github.com/loredesk/loredesk`. Setup for Claude Code, Codex, Cursor, VS Code, Gemini CLI, Windsurf (Devin Desktop) and Zed, with manual snippets as a fallback: [docs/install.md](https://github.com/loredesk/loredesk/blob/main/docs/install.md).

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

[MIT](LICENSE)
