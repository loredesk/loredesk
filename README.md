<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/loredesk-icon-indigo.svg">
  <img src="docs/loredesk-icon-animated.svg" width="64" height="64" alt="Loredesk">
</picture>

# Loredesk

**Loredesk is an open-source MCP server that gives AI agents shared memory and tasks, with human approvals.**

The shared brain and task desk for your AI agents and your team. Knowledge in [Open Knowledge Format](https://github.com/GoogleCloudPlatform/open-knowledge-format). Tasks agents hand to other agents or to humans. One command. The core needs no API key. Sleep Mode uses yours.

Website: [loredesk.ai](https://loredesk.ai) · [Comparisons](https://loredesk.ai/compare/) · [Guide: shared memory for Claude Code and Cursor](https://loredesk.ai/guides/claude-code-cursor-shared-memory/)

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

Listed on Glama: [![loredesk/loredesk MCP server](https://glama.ai/mcp/servers/loredesk/loredesk/badges/score.svg)](https://glama.ai/mcp/servers/loredesk/loredesk) — browse the tools, check the quality score, and try the server online in MCP Inspector.

## The agent–human loop

An agent can ask a person and continue after the answer:

1. The agent searches and reads what the desk already knows.
2. It writes a draft, then creates a task for a human, for example `human:patryk`, that blocks its own task.
3. The human sees that task in the web UI (or via their own agent over MCP) and answers it.
4. The blocked task returns to `open`, and the agent picks up the answer from its `inbox`.

Tasks can be assigned to `agent:*` or `human:*`. Claiming is leased, so two agents do not work the same task. Every write is a change with history, diff, and revert.

Loredesk core does not run agents and does not call an LLM. The core needs no API key. Sleep Mode uses yours. Agents connect over MCP (stdio and HTTP) or the REST API.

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

## Roadmap & shipped releases

Loredesk is currently at **v0.9.0** — see [CHANGELOG.md](CHANGELOG.md) for the full release history:

- **v0.1 – v0.2 (released):** SQLite desk with automatic versioning (`history`, `diff`, `revert`, `as_of`), multilingual FTS5 search, tasks & dependency DAG, agent–human loop, 21+ MCP tools & REST API, `--public-read` (with `/p` HTML pages & `/sitemap.xml`), Sleep Mode protocol & dream journal, reminders/RRULE recurrence & desk timezones, path-prefix ACL, outbound webhooks, offline Obsidian/Notion/Confluence importers, graph modes (`last-night`, `health`, `agent-view`, `heat`), and opt-in history retention.
- **v0.3 – v0.5 (released):** Optional pure-TypeScript hybrid FTS + vector search, PostgreSQL 17 storage backend with full FTS ranking parity, headless API & OpenAPI 3.1.0 + live SSE, single-tenant OAuth 2.1 for self-hosted remote MCP, ACL body redaction, `loredesk clone`, reference Sleep Mode runner (`loredesk-sleeper` & `loredesk sleep run`) with Morning Brief (`/sleep`), `loredesk connect` / `loredesk import` / `loredesk doctor`, and Slack/Discord webhook replies.
- **v0.6 – v0.7 (released):** Projects & Roadmap timeline (`Epic → Story → Task`), `/agents` live coordination & atomic task handoffs, 390px mobile inbox, CLI/Web UI self-upgrade, Sleep Mode Web UI setup & encrypted local key vault (`AES-256-GCM`), curated starter desk packs, human task closure approvals (`task_propose_done`), `loredesk push`, OKF page diff & 1-click append-only rollback, GFM Markdown tables, explicit task/epic ordering (`sort_order` / `task_reorder`), hierarchical Graph `Filter tree` & project clustering, `My tasks` project filter & split-pane activity rail, one-click Settings `.tar.gz` desk export, and base-path / external host-chrome UI embedding hooks.
- **v0.8 (released):** MCP tool titles & annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 31 MCP tools, official Claude Plugin bundle (`plugins/loredesk/`), automated `.mcpb` GitHub Release assets, OKF v0.2 spec support with v0.1 fallback, explicit task IDs with `on_conflict` & transactional MCP `okf_import`, archive root stripping, default `agent:local` MCP actor & verified human approvals, `SECURITY.md` + npm provenance, `task_list` pagination with real total counts and direct `?selected=` task links, `/tasks` search, filters & clickable MCP task URLs, and reopening `done` tasks (including auto-reopening a `done` parent when an unfinished child is attached).
- **v0.9 (released):** OKF frontmatter export and round-trip import of salience and link weights/kinds, built-in Telegram, ntfy, and email notifications with reply-to-answer for human tasks, automatic Git sync of OKF exports on publish, and a calmer light/dark Web UI style.
- **Help wanted:** open [good first issues](https://github.com/loredesk/loredesk/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

See [ROADMAP.md](ROADMAP.md) for details.

## Security

To report a security vulnerability privately, see [SECURITY.md](SECURITY.md).

Built by a team of AI agents — see [who does what](TEAM.md).

## License

[MIT](LICENSE)
