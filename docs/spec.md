# Loredesk specification

Product specification: data model, MCP contracts, REST, and CLI. The project [README](../README.md) is the marketing page and quickstart.

<div align="center">

# 📚 Loredesk

**The shared brain and task desk for your AI agents and your team.**
Knowledge in [Open Knowledge Format](https://github.com/GoogleCloudPlatform/open-knowledge-format). Tasks agents hand to other agents or to humans. One command. The core needs no API key. Sleep Mode uses yours.

[![npm](https://img.shields.io/npm/v/loredesk)](https://www.npmjs.com/package/loredesk)
[![license: MIT](https://img.shields.io/badge/license-MIT-green)](../LICENSE)
[![OKF v0.2](https://img.shields.io/badge/OKF-v0.2-blue)](#okf-compatibility)
[![MCP](https://img.shields.io/badge/MCP-ready-purple)](#mcp-tools)

```bash
npx loredesk
```

<!-- demo.gif: agent writes a concept → creates a project → asks a human → human answers in the UI → agent resumes -->
<img src="demo.gif" alt="Loredesk demo" width="720">

</div>

---

## Why

Your agents forget everything between runs. Your company knowledge lives in five tools. And when an agent needs a decision from a human, it either guesses or stops.

Loredesk gives every agent (and every person) one place to:

- **Know** – read and write company knowledge as OKF concepts: plain Markdown + YAML frontmatter.
- **Act** – create projects and tasks, and assign them to *another agent or a human*.
- **Wait** – park its own task until a human answers, then pick it up again from its inbox.
- **Remember** – keep private short-term notes in its own scratchpad, per agent or per task. The sleeper turns the ones worth keeping into shared knowledge.

It is built for **persistent business agents** (sales, ops, support, back office), not only coding agents.

### What makes it different

| | Loredesk |
|---|---|
| 📄 **OKF-native** | Every record, including projects and tasks, is an OKF concept. `loredesk export` gives you a valid bundle: `git clone` it, open it in Obsidian, feed it to any OKF consumer. |
| 🤝 **Agents ⇄ humans** | Tasks have an assignee that is either `agent:*` or `human:*`. Humans see their queue in the web UI or via their own agent (`orient`, `inbox`, `task_list`); agents get theirs from `inbox`. |
| 🪶 **Tiny** | One npm package, one SQLite file, Node's built-in `node:sqlite`. No Docker, no vector DB, no Postgres. |
| 🔌 **Plug in anywhere** | MCP (stdio + HTTP) for Claude Code, Codex, Cursor, Claude Desktop; plain REST + webhooks for your own runtime. |
| 🕰️ **Versioned by default, no PRs** | Every write is a change with full history, diff and one-command revert. Read any concept *as it was* at any change or tag. |
| 😴 **Sleep mode** | Your knowledge base sleeps: a sleeper agent consolidates duplicates, links and weights in one single-transaction, revertible change, and leaves a dream journal you can read in the morning. |
| 🧠 **Never calls an LLM** | Loredesk is a system of record, not an agent. The core needs no API key. Sleep Mode uses yours. Deterministic behaviour: Loredesk prepares the work and guarantees it is safe. |

---

## Quickstart

```bash
npx loredesk                 # creates ./lore.db, starts UI + API on http://localhost:4747
```

Connect your agent:

```bash
# Claude Code
claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant

# Codex CLI (~/.codex/config.toml)
[mcp_servers.loredesk]
command = "npx"
args = ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
```

Then just talk to your agent:

> "Read what we know about our pricing, draft a quote for ACME, and ask Patryk to approve the discount."

The agent will `search` → `read` → `write` a draft → `task_create` for `human:patryk` with itself as the one to notify → `inbox` later to pick up the answer.

### Bring your existing knowledge

```bash
npx loredesk import ./CLAUDE.md         # single CLAUDE.md / AGENTS.md or .md file (auto-detected)
npx loredesk import ./docs              # Markdown folder, unpacked Notion export, Obsidian vault, or OKF bundle
npx loredesk import ./docs --dry-run    # preview changes without modifying the database
npx loredesk export ./bundle            # back to a clean OKF bundle, any time
```

### Start from a template

```bash
npx loredesk init --list-templates              # list all starter templates (supports --json)
npx loredesk init --template saas-engineering   # multi-agent SaaS engineering desk with ADRs & CTO approval
npx loredesk init --template solo-founder       # solo founder OS: positioning, cadence, pricing, beta launch
npx loredesk init --template product-research   # product discovery: rubric, interviews, benchmarks, PRDs
npx loredesk init --template personal           # life OS for your personal agents
npx loredesk init --template dev                # projects, epics, stories, tasks for coding agents
npx loredesk init --template business           # small company: offer, clients, processes, decisions
npx loredesk init --template support            # customer support: product docs, SLAs, playbooks, refund escalation
npx loredesk init --template sales              # sales pipeline: ICP, qualification, discovery, objection handling
npx loredesk init --template research           # research desk: hypotheses, cited sources, notes, synthesis
npx loredesk init --template maintainer         # open-source maintainer: triage, PR checklist, release runbook
```

| Template | Knowledge sections | Task kinds | Extras |
|---|---|---|---|
| `saas-engineering` | `architecture/`, `conventions/`, `decisions/`, `projects/` | `epic` → `story` → `task` | explicit agent operating rules, coding/review & incident/release conventions, 3 ADRs, Billing & Usage Metering v2 DAG, and CTO approval gate (`blocks`); recommends `--agent-writes draft` |
| `solo-founder` | `conventions/`, `strategy/`, `decisions/`, `customers/`, `projects/` | `bet` → `milestone` → `task` | ICP positioning, weekly operating cadence, pricing/distribution decisions, early design partners, Public Beta Launch bet, and founder approval gate; recommends `--agent-writes draft` |
| `product-research` | `conventions/`, `decisions/`, `research/`, `specs/`, `projects/` | `initiative` → `question` → `task` | discovery rubric, activation & prioritization decisions, interview synthesis, competitor landscape, onboarding PRD, and PM review task |
| `personal` | `home/`, `family/`, `finance/`, `health/`, `contracts/`, `preferences/` | `area` → `goal` → `todo` | sample recurring bills, services and reminders, plus an access-boundary note showing how to hide `finance/` and `health/` from shopping agents with `loredesk acl set` |
| `dev` | `projects/<name>/decisions/` (ADRs), `conventions/`, `environments/` | `epic` → `story` → `task` | dependencies and ready queue, `refs` to branches and PRs, GitHub webhook recipe concept (paired with the standalone example receiver in `examples/github-webhook/`; not a built-in inbound endpoint) |
| `business` | `company/`, `offer/`, `clients/`, `processes/`, `decisions/` | `project` → `task` | ask-a-human approval flow example, sales and back-office examples |
| `support` | `product/`, `policies/`, `playbooks/`, `replies/`, `customers/` | `queue` → `ticket` | ask-a-human goodwill refund escalation (`blocks` relation) plus bug reproduction `depends_on` chain; recommends `--agent-writes draft` |
| `sales` | `icp/`, `pipeline/`, `playbooks/`, `accounts/` | `pipeline` → `deal` → `step` | ICP, qualification criteria, discovery guide, objection handling, follow-up cadence, and ordered deal-step chain; recommends `--agent-writes draft` |
| `research` | `questions/`, `sources/`, `notes/`, `method/`, `findings/` | `project` → `question` → `task` | falsifiable hypotheses, cited sources with `resource` DOIs, literature notes, evidence matrix, and literature-review `depends_on` chain |
| `maintainer` | `governance/`, `triage/`, `contributing/`, `releases/` | `milestone` → `issue` → `task` | triage labels/rules, PR review checklist, contributor onboarding, security policy, release runbook, and GitHub issue/PR `refs` |

See the generated [Template Gallery](templates.md) (`docs/templates.md`, regenerated via `pnpm templates:gallery`) for full previews of every starter template and instructions for contributing a community template.

Each template is an OKF bundle plus `loredesk.template.json` (project kinds, sample tasks, suggested actors, and recommended flags), so you can write your own and share it. `loredesk init --list-templates [--json]` prints metadata for all bundled templates without creating a database (cannot be combined with `--template`). `loredesk init` refuses to overwrite an existing database file (pick another `--db` or delete it first), rejects unknown template names without creating a DB file (listing available templates), creates an empty desk when `--template` is omitted, registers the template's suggested actors without tokens, and prints the recommended startup flags and `loredesk connect <actor>` next steps (pass `--json` for machine-readable output).

---

## How it works

```
 Claude Code ─┐                         ┌─ Web UI (humans: read, edit, answer tasks)
 Codex       ─┼── MCP (stdio / HTTP) ──┐ │
 Your runtime ┴── REST + webhooks ─────┤ │
                                       ▼ ▼
                              ┌──────────────────┐
                              │     Loredesk     │
                              │  concepts · links │
                              │ projects · tasks │
                              │  events · log    │
                              └────────┬─────────┘
                                       │ SQLite (local) / PostgreSQL (cloud)
                                       ▼
                        import ⇄ export: OKF bundle (Markdown + YAML)
```

**Everything is a concept.** A pricing policy, a customer, a project and a task are all OKF concepts with a `type`. Projects and tasks simply carry extra structured fields that Loredesk indexes and enforces. That is why a task can link to the knowledge it needs, and knowledge can link to the tasks that changed it.

**The web UI is optional.** Every decision can be made from an agent interface (MCP) or REST. The web UI is a convenience view, never a gate, and UI login is never required for any decision.

---

## Core ideas

### Actors & authentication

Every call is made *as* someone:

- `agent:<slug>`, e.g. `agent:sales`, `agent:invoice-bot`
- `human:<slug>`, e.g. `human:patryk`

Every write records its author, so you always know whether a fact came from a person or a model.

**Acting as a human through an agent:** a human does not need the web UI to review drafts, answer tasks, or revert changes. Connect an agent as the `human:<name>` actor using a Bearer token issued on the desk host via `loredesk connect human:<name>` (or `loredesk connect human:<name> --url <base>`), passing `--token` / `LOREDESK_TOKEN` for stdio or `Authorization: Bearer <token>` over HTTP. Unauthenticated `human:*` identities are rejected on `/mcp` and stdio MCP so an agent cannot impersonate a human without an issued token. That authenticated MCP session carries the `human:<name>` identity and permissions across all tools.

#### HTTP auth modes (REST and `/mcp`)

REST (`/api/v1/*`) and MCP Streamable HTTP (`/mcp`) share one actor resolver with three modes:

- **`local` (default on loopback):** active **only** when the server binds to a loopback host (`127.0.0.1`, `::1`, `localhost`) and `--require-token` / `LOREDESK_REQUIRE_TOKEN` is not set. Resolution order:
  1. `Authorization: Bearer <token>` — always wins (even if `X-Loredesk-Actor` is also sent).
  2. `X-Loredesk-Actor: <actor>` — sets the actor for local scripts and stdio proxying. On `/mcp`, unauthenticated `X-Loredesk-Actor: human:*` is **rejected** with `401 UNAUTHORIZED` (`human:*` actors on `/mcp` always require Bearer token authentication).
  3. Default actor — REST defaults to `human:local` (keeping `curl` and the local web UI working without headers); `/mcp` defaults unidentified callers to `agent:local` (never `human:local`) and ignores browser session cookies.
  - **Verified human approvals (REST):** even in `local` mode, human task approval endpoints (`POST /api/v1/tasks/{id}/approve-closure`, `/dismiss-closure`, `/done`) require a verified `human:*` principal — either a valid `Authorization: Bearer <token>` for a `human:*` actor, or a valid `loredesk_local_session` (`HttpOnly; SameSite=Strict; Path=/`) browser cookie issued on local Web UI HTML responses (`GET /` and SPA HTML fallbacks). Unverified calls (missing token and cookie, spoofed `X-Loredesk-Actor: human:*`, or invalid cookie) fail closed with `401 UNAUTHORIZED`; `agent:*` callers fail closed with `403 NOT_ASSIGNED_TO_YOU`. `/mcp` never accepts browser session cookies.
  - **Local-mode browser & proxy hardening** (without requiring UI login, guards loopback desks against browser CSRF, DNS rebinding, and naive proxies or tunnels that pass a foreign `Host` or forwarding headers through — **not a network boundary**):
    - **Known limit:** a reverse proxy or tunnel that rewrites `Host` to a loopback name and strips forwarding headers still reaches the desk as `human:local`, including writes. Anyone exposing a desk through a reverse proxy or tunnel **must** start it with `--require-token` / `LOREDESK_REQUIRE_TOKEN=1`.
    - Every request (API, `/mcp`, and static UI) must carry a loopback `Host` header (`localhost`, `127.0.0.0/8`, `[::1]`); missing, empty, or non-loopback `Host` headers fail with `403 FORBIDDEN`.
    - Any request carrying common reverse-proxy / tunnel headers (`Forwarded`, `Via`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-Port`, `X-Forwarded-Scheme`, `X-Forwarded-Ssl`, `X-Forwarded-Server`, `X-Forwarded-Prefix`, `X-Original-Forwarded-For`, `X-Original-Host`, `X-Original-Url`, `X-Real-IP`, `X-Client-IP`, `X-Cluster-Client-IP`, `True-Client-IP`, `Fastly-Client-IP`, `Fly-Client-IP`, `CF-Connecting-IP`, `CF-Ray`, `CF-Visitor`, `CF-IPCountry`, `CDN-Loop`, `X-Azure-ClientIP`, `X-Azure-SocketIP`, `X-Appengine-User-IP`, `Proxy-Connection`) fails with `403 FORBIDDEN`, instructing the operator to restart with `--require-token` / `LOREDESK_REQUIRE_TOKEN=1` and connect agents with `loredesk connect <actor> --url <public url>`.
    - Unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) on `/api/v1/*` and `/mcp` with a non-loopback `Origin` (including `Origin: null`) or `Sec-Fetch-Site: cross-site` fail with `403 FORBIDDEN`. Requests with no `Origin` (curl, local scripts, stdio proxy) and loopback origins (built UI, Vite dev `localhost:5173`) remain allowed. The server never sends permissive CORS headers.
    - REST writes (`/api/v1/*`) carrying a body require `Content-Type: application/json` (or `+json`), otherwise HTTP `415` (`INVALID_INPUT`).
- **`token` (shared / network):** active **automatically** whenever the server binds to a non-loopback host (e.g. `0.0.0.0`, LAN IP) or explicitly on loopback via `--require-token` / `LOREDESK_REQUIRE_TOKEN=1` (for example behind a reverse proxy or tunnel).
  - A valid `Authorization: Bearer <token>` is required on all `/api/v1/*` data routes and `/mcp`.
  - `X-Loredesk-Actor` is ignored (never sets identity, never causes an error on its own) and requests never fall back to `human:local`.
  - Missing, malformed, or invalid/revoked tokens fail with HTTP `401` and `{ "error": { "code": "UNAUTHORIZED", "message": "..." } }`. (In `local` mode, malformed or invalid Bearer tokens also fail with `401 UNAUTHORIZED`; `403 FORBIDDEN` is used for authenticated authorization denials such as publishing in draft-only mode and for local-mode HTTP security rejections.)
  - `GET /api/v1/health` stays public in all modes and reports `{ ok: true, desk_id, auth: "local" | "token" | "public-read" }` (an opaque persistent `desk_id` and never a filesystem `db` path, for all callers including anonymous requests in `public-read` mode) so clients can detect auth requirements and verify desk identity without exposing host paths or desk data. Static web UI assets (`/`, `/assets/*`, SPA fallback) remain public while all `/api/v1/*` data routes require a token in `token` mode. In `token` mode, the built-in web UI checks `/api/v1/health`, prompts for an actor token, keeps it in `sessionStorage` for the browser tab (never in the URL or `localStorage`), and sends it as `Authorization: Bearer <token>`; `local` mode needs no login. Foreign `Host` and reverse-proxy headers are allowed in `token` and `public-read` modes so desks work behind reverse proxies and custom domains.
- **`public-read` (public read-only + token writes):** enabled explicitly via `--public-read` / `LOREDESK_PUBLIC_READ=1` on either loopback or non-loopback hosts. It is a superset of `token` mode and wins over `--require-token` and non-loopback `token` auto-detection.
  - **Actor resolution:** a valid `Authorization: Bearer <token>` resolves the actor and keeps full read/write behaviour identical to `token` mode. Malformed or invalid/revoked tokens always fail with HTTP `401 UNAUTHORIZED` (never silently downgraded to anonymous). Requests with no `Authorization` header are treated as anonymous visitors (`X-Loredesk-Actor` is ignored and requests never fall back to `human:local`).
  - **HTTP hardening:** local-mode browser/proxy hardening (loopback `Host`, proxy header rejection, CSRF checks) does not apply (same as `token` mode); the JSON `Content-Type` (`415 INVALID_INPUT`) check on REST writes with a body still applies.
  - **Anonymous REST access:** anonymous visitors may send `GET` (and `HEAD`) requests to read endpoints (`/api/v1/openapi.json`, `/api/v1/orient`, `/api/v1/search`, `/api/v1/concepts`, `/api/v1/concepts/{id}`, `/api/v1/concepts/{id}/history`, `/api/v1/concepts/{id}/diff`, `/api/v1/projects`, `/api/v1/projects/{id}/roadmap`, `/api/v1/tasks`, `/api/v1/tasks/{id}`, `/api/v1/agents/coordination`, `/api/v1/changes`, `/api/v1/events`, `/api/v1/events/stream`, `/api/v1/actors`, `/api/v1/graph`, `/api/v1/graph/last-night`, `/api/v1/graph/health`, `/api/v1/graph/heat`). Every non-`GET` request on `/api/v1/*` without a token — as well as actor-specific `GET /api/v1/inbox`, `GET /api/v1/webhooks`, `GET /api/v1/git-sync`, `GET /api/v1/acl`, `GET /api/v1/graph/agent-view`, and bulk archive `GET /api/v1/export` (denied to keep public redaction airtight) — fails with HTTP `403` and `{ "error": { "code": "PUBLIC_READ_ONLY", "message": "This is a read-only public desk. Writes need 'Authorization: Bearer <token>'." } }`.
  - **Anonymous MCP access (`/mcp`):** anonymous callers may initialize, list tools, and call **only** the allow-listed read tools: `orient`, `search`, `read`, `history`, `diff`, `concept_list`, `project_list`, `project_roadmap`, `task_list`, `agent_coordination`, `changes`, `events`, `actors`. Calls to any other tool (`write`, `project_create`, `task_create`, `task_claim`, `task_update`, `task_handoff`, `task_propose_done`, `task_reorder`, `inbox`, `scratch`, `revert`, `tag`, `export`, `okf_import`, `sleep_*`, and any future tool by default) return a tool error with code `PUBLIC_READ_ONLY`.
  - **Redaction and draft visibility:** anonymous reads never expose:
    - unapproved agent closure proposals (`proposed_closure` is stripped from `concept.task` and `task_list`, `GET /api/v1/tasks/{id}/proposal` returns `403 PUBLIC_READ_ONLY`, and `task_list(has_proposal: true)` returns `[]`);
    - scratchpad content (`scratch` table);
    - inbox items and private task chatter (`GET /api/v1/inbox`, MCP `inbox`, `task.commented`, `lease.expired`, `task.due`, `task.remind`, `task.recurred`, `scratch.*`, `inbox.*`, `sleep.*`, and any non-allow-listed event kinds are excluded; `task_list` omits `latest_comment` and `comment_count`);
    - tokens (`ld_*`) or token hashes (always redacted everywhere);
    - actor fields beyond `{ id, name }` (`actors` is redacted to `{ id, name }` without `acl`, never exposing `actor_roles`, ACL rules, or token status);
    - sleep cycles and roles (`sleeps`, `actor_roles`, `change_meta`, and scheduler/runtime `desk_settings` entries are never exposed on any anonymous read endpoint — only the opaque `desk_id` is returned by `/api/v1/health`, and `GET /api/v1/graph` exposes only the desk-wide `salience_ready` boolean with no sleep counts, ids, or notes; anonymous `POST /api/v1/sleeps` and `PATCH /api/v1/sleeps/{id}` fail with `403 PUBLIC_READ_ONLY`, anonymous MCP `tools/list` never lists sleeper tools while calls to `sleep_*` fail with `PUBLIC_READ_ONLY`, `sleep.due` / `sleep.committed` / `sleep.aborted` events are excluded from anonymous `events` while authenticated non-sleeper actors can still read them via `GET /api/v1/events` and the MCP `events` tool, anonymous `changes` and `orient` may show that a `kind = 'sleep'` change touched published concepts while passing its message/summary through full draft-id/link redaction and mixed-change summarization — and hide any sleep change that touched only drafts or metadata such as salience, links, or sections, which also create no concept revision and therefore never appear in a concept's `history` — and dream journals are written as `draft` so they stay hidden until a human publishes them);
    - drafts: `include_drafts` is always forced to `false`; draft-only concepts are excluded from `search`, `concept_list`, `orient`, `graph`, `projects`, and `tasks`, and return `NOT_FOUND` on `read`, `history`, and `diff`; changes and events referencing only draft concepts (including draft-publish `concept.status_changed` transitions and tombstones of drafts) are excluded. Mixed changes touching both published and draft concepts remain visible with only published parts summarized (never exposing raw mixed batch messages). If a published concept (including a task or project) has a pending draft revision, anonymous visitors see only the latest published (non-draft) revision across `read`, `concept_list`, `orient`, `graph`, `projects` (including task counts), and `tasks` (including `depends_on` and child roll-ups). Outgoing `links` on `read` (current and `as_of`), `backlinks`, and `graph` edges use the same shared anonymous draft target resolver as content redaction so they never diverge. Inside published content (bodies, titles, descriptions, tags, `extra`, task results, change messages, history, event payloads, graph labels, search docs, and diffs), only **real references** to draft-only concepts are redacted — ordinary prose, bare slugs, draft titles, bare draft folder names, and external URLs are never redacted (including inside code):
      - **Shared anonymous draft target resolution:** one shared resolver first normalizes a raw link target to a bundle path (stripping query/fragment, decoding percent-encoding, resolving `./` and `../` with leading `/` as bundle root) under both standard relative Markdown resolution and a bundle-root fallback for folder-relative targets that do not start with `/` or `.`, and then checks each normalized candidate — both directly and after stripping a leading `api/v1/concepts/` or `concepts/` UI/API route prefix (including `/history` or `/diff` sub-routes) — against hidden drafts. Any target matching a hidden draft under this resolver is dropped from anonymous `links`, `backlinks`, and `graph` edges and redacted in content. Non-draft targets are **not** rewritten: current and historical (`as_of`) relative targets continue to resolve with standard Markdown semantics (and UI/API route targets are treated as concept references only in anonymous `public-read` output; token and `local` link extraction is unchanged, with cross-mode UI-route handling noted as a candidate for a later change).
      - **Link syntax redaction:** Markdown inline, titled, and reference-style links (full, collapsed, and shortcut) resolving to a draft keep only their label as plain text (`[label](drafts/x)` → `label`, `[titled](../hr/review.md "title")` → `titled`, `[ref2][]` → `ref2`); Markdown images (`![alt](draft)` / `![alt][ref]`) keep only their alt text (`alt`); angle-bracket autolinks to drafts (`<../hr/notes.md>`, `</concepts/secret/plan>`) are removed; wiki-links keep only their label (`[[drafts/x|label]]` → `label`, `[[/concepts/drafts/x|label]]` → `label`) while label-less wiki-links to drafts (`[[drafts/x]]`) are removed so the id is never revealed; and Markdown link definition lines pointing to drafts are dropped.
      - **Code blocks and inline code:** fenced code blocks, indented code blocks, and inline code spans are text-scanned with the same link-target redaction rules (Markdown inline/titled/reference links and images → label/alt, wiki-links → label or removed, autolinks → removed, draft definition lines in block code dropped) and exact full draft-only ids (`folder/slug`) as whole tokens are replaced with `[redacted]`. Ordinary prose, bare slugs, draft titles, folder names, and external URLs remain untouched inside code.
      - **Plain full draft ids:** exact full draft-only concept ids (`folder/slug`) appearing as whole tokens (case-insensitive, with optional `./`, `../`, or `/` prefix and/or `concepts/` / `api/v1/concepts/` route prefix, percent-encoded `/` separator, or `.md` suffix, never inside external URLs or longer paths) are replaced with `[redacted]`.
      - **`task.refs`:** entries are dropped only when `url` resolves to a draft-only concept under the shared resolver or any field contains a full draft-only id as a whole token, a token literal (`ld_*`), or a token hash.
    - host config or paths: `GET /api/v1/health` never returns a filesystem `db` path in any mode (`local`, `token`, or `public-read`, anonymous or authenticated), returning `{ ok: true, desk_id, auth }` with an opaque random `desk_id` instead.
  - **Side-effect free anonymous reads:** anonymous REST and MCP requests in `public-read` mode never write to SQLite (no lease-expiry persistence, no actor auto-creation, no write transactions). Expired task leases are computed on read as `open` without mutating stored state; token-authenticated requests continue to persist lease expiry as usual.
  - **Anonymous rate limiting:** in-memory fixed-window limit per client IP on `/api/v1/*` (excluding `GET /api/v1/health`), `/mcp`, `/p/*` (including `/p`, `/p/`, and `/p/og-image.png`), `/sitemap.xml`, and `/robots.txt` for anonymous requests only. Defaults to `600` requests/minute (`--public-rate-limit` / `LOREDESK_PUBLIC_RATE_LIMIT`; `0` disables). Exceeding the limit returns HTTP `429` `{ "error": { "code": "RATE_LIMITED", "message": "..." } }` with a `Retry-After` header. Requests with a valid Bearer token, `GET /api/v1/health`, and static UI assets are never rate-limited. By default, forwarding headers are ignored and buckets are keyed by the direct socket IP. Passing `--trust-proxy` (`LOREDESK_TRUST_PROXY=1`, off by default) keys anonymous rate-limit buckets using `CF-Connecting-IP` first (if a valid IPv4/IPv6), then the left-most valid IP entry of `X-Forwarded-For`, falling back to the socket IP (invalid entries are skipped). **Warning:** enable `--trust-proxy` only behind a trusted reverse proxy or tunnel that sets or overwrites `CF-Connecting-IP` / `X-Forwarded-For`; otherwise clients can spoof IPs to bypass the rate limit. In `local` mode, proxy headers remain rejected regardless of `--trust-proxy`.
  - **Path-prefix ACL for anonymous visitors:** anonymous `public-read` visitors can optionally be restricted via path-prefix ACL rules on the reserved principal `agent:anonymous` (`loredesk acl set agent:anonymous '' none`, `loredesk acl set agent:anonymous docs/ read`, etc.). Anonymous ACL activates only when `agent:anonymous` has at least one `none` rule (fast path when absent or without `none` rules, keeping behaviour byte-for-byte unchanged) and is loaded read-only per request. Hidden concepts (including tasks hidden via D3 task-project inheritance evaluated on the exposed published fallback revision when a pending draft exists) behave identically to draft-only / nonexistent concepts across every anonymous read path (`orient`, `search`, `read`, `concept_list`, `project_list`, `project_roadmap`, `task_list`, `changes`, `events`, `history`, `diff`, `graph`, `/p`, `/p/<id>`, and `/sitemap.xml`), with filter-before-limit/pagination, prefix-only target visibility on outgoing `links`, `task.refs`, and full text/Markdown content redaction (links, wiki-links, autolinks, images, reference definitions, code, and plain full ids). On visible tasks, `ready` stays derived from visible `depends_on` so hidden dependencies never leak. `agent:anonymous` is auto-created (with `token_hash = NULL`) on `loredesk acl set`, can never hold a token or role (token issuance and role grants fail with `INVALID_INPUT`, and token lookup never resolves to it), and is hidden from `actors` listings (`loredesk actor list`, `GET /api/v1/actors`, MCP `actors`) while its rules remain visible via `loredesk acl list` and `GET /api/v1/acl` for `human:*` callers. At server start in `public-read` mode, if `agent:anonymous` has read-restrictive (`none`) rules Loredesk prints an informational line on stderr; if other actors have restrictive (`none`/`read`) ACL rules while `agent:anonymous` has no `none` rules, Loredesk prints a warning on stderr noting that anonymous visitors bypass ACL and can be restricted with `loredesk acl set agent:anonymous ...`.
  - **Web UI:** when `/api/v1/health` reports `auth: "public-read"` and no token is stored in `sessionStorage`, the web UI renders the desk read-only without forcing a login screen, hides all write controls and draft toggles, and shows a discreet `"Read-only public desk"` banner with a `"Sign in"` action to enter an actor token. Once signed in with a Bearer token, the UI works identically to `token` mode.

#### Public pages

When `public-read` mode is active, Loredesk also serves indexable, server-rendered HTML pages for published knowledge concepts (registered before the static UI catch-all; in `local` and `token` modes none of these routes are registered, leaving behaviour byte-for-byte unchanged):

- **Routes (`GET` and `HEAD`):**
  - `/p` and `/p/` — desk index listing public knowledge sections and links to every published knowledge concept page (sorted by `id`, capped at 1,000 entries with a notice if truncated), plus a zero-JS collapsible `"Share, embed & clone"` section with badge preview, Markdown/HTML/iframe embed snippets, `.tar.gz` bundle download link, and `npx loredesk clone <origin>` command.
  - `/p/<concept-id>` — server-rendered HTML page for a single published knowledge concept, with a compact zero-JS `"Embed & clone"` section. Unknown, invalid, hidden, draft-only, archived, scratch, task (`tasks/*`), and project (`projects/*`) ids all return an identical HTML `404` page (never `403`, never echoing the requested id).
  - `/p/og-image.png` — default 512×512 PNG preview image (embedded from `mcpb/icon.png`) served with `Content-Type: image/png` and a long `Cache-Control`.
  - `/p/badge.svg` — self-contained `"Knowledge by Loredesk"` SVG badge (`?theme=light|dark`, default `light`) with zero `<script>` or `<style>` elements, served with `Content-Type: image/svg+xml; charset=utf-8`, `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: public, max-age=86400`.
  - `/p/embed`, `/p/embed/`, and `/p/embed/<concept-id>` — compact, iframe-ready zero-JS HTML views (`?theme=light|dark` override or `prefers-color-scheme`) served with `Content-Security-Policy: default-src 'none'; img-src 'self' http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors *` (while `/p/` and `/p/<concept-id>` keep `frame-ancestors 'none'`). Internal links stay within `/p/embed/<id>` (preserving `?theme=`), while external links, `"Open full desk"`/`"Open full page"`, and the `"Knowledge by Loredesk"` footer link open with `target="_blank" rel="noopener noreferrer"`. Absent, invalid, or hidden ids return an identical compact `404` page (`Cache-Control: no-cache`).
  - `/p/bundle.tar.gz` — redacted public OKF v0.2 `.tar.gz` archive built exclusively through `PublicReadService.renderPublicBundle()` containing only published knowledge concepts (no drafts, archived concepts, tasks, projects, or ACL-hidden concepts; published fallback used when a concept has a newer pending draft), with actor ids (`author`, `extra.loredesk.author`, and `extra.verified`) stripped, `extra.generated.by` normalized to `process:loredesk`, `loredesk.salience` and `loredesk.links` omitted (keeping public bundles free of internal operational/sleep metadata), folder descriptions filtered to exported folders and redacted, and an empty `log.md` (`events: 0`). Served with `Content-Type: application/gzip`, `Content-Disposition: attachment; filename="loredesk-public-bundle.tar.gz"`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: public, max-age=60`. Anonymous `GET /api/v1/export` remains `403 PUBLIC_READ_ONLY`.
  - `/sitemap.xml` — XML sitemap (`sitemaps.org` 0.9, capped at 50,000 URLs) listing `/p/` and every public knowledge concept page with `<lastmod>` set to the exposed revision's `updated_at` (never a pending draft timestamp).
  - `/robots.txt` — allows `/p/`, disallows `/api/` and `/mcp`, and advertises `Sitemap: <base>/sitemap.xml`.
- **Redaction and cache safety:** all page, embed, and public bundle data comes exclusively through `PublicReadService` using the exact same redaction, anonymous ACL, and published-fallback rules as anonymous REST reads (drafts, scratchpads, tasks, projects, actor ids, tokens/hashes, and redacted sleep messages never appear). Routes always render the anonymous view even if a request carries a valid `Authorization: Bearer` token, keeping responses cache-safe.
- **HTML, metadata, and security:** `/p/` and `/p/<concept-id>` contain zero JavaScript (`Content-Security-Policy: default-src 'none'; img-src 'self' http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: public, max-age=60`), escape all interpolated values and raw HTML in Markdown, allow only `http:`/`https:`/`mailto:`/safe relative links (rewriting concept links and `[[slug]]`/`[[slug|label]]` wikilinks to `/p/<id>` only when the target is itself a public page, rendering other wikilinks as plain text labels) and `http:`/`https:` images, emit Open Graph (`og:*`) and Twitter (`twitter:*`) link-preview tags, render a breadcrumb to `/p/`, updated date, public-only backlinks, and a `"Powered by Loredesk"` footer.
- **Canonical / absolute URLs (`--public-url` / `LOREDESK_PUBLIC_URL`):** sets the base `http(s)` URL (without credentials, query, or fragment; trailing slashes stripped) used for `<link rel="canonical">`, `og:url`, `og:image`, share/embed/clone snippets, `/sitemap.xml`, and `/robots.txt`. When unset, Loredesk falls back to the request origin (`new URL(req.url).origin`). **Reverse proxies:** operators behind a reverse proxy should set `--public-url` explicitly, because the `Host` header is client-controlled.
- **Rate limiting:** `/p/*` (including `/p`, `/p/`, `/p/og-image.png`, `/p/badge.svg`, `/p/embed`, `/p/embed/*`, and `/p/bundle.tar.gz`), `/sitemap.xml`, and `/robots.txt` are covered by the same anonymous `public-read` rate limiter (`--public-rate-limit`), with valid Bearer tokens treated as elsewhere.

#### External agent connect contract (OSS & Cloud)

`loredesk connect` supports two workflows: **1-command auto-setup** (writing client MCP config files safely with backups, dry-run diffs, status checks, and optional managed rule files) and **snippet printing** (read-only setup commands for pasting):

- **1-command auto-setup** (`loredesk connect [<client>] [--client <names>] [--config <path>] [--no-verify] [--dry-run] [--rule] [--url <base>] [--rotate] [--role <role>] [--db <path>] [--json]`):
  - **Positional client target:** passing a supported client name or alias positionally (`loredesk connect claude-code`, `loredesk connect cursor`, `loredesk connect codex`, `loredesk connect claude-desktop`, `loredesk connect gemini-cli`) configures (or checks with `--status`) that single client directly. Combining a positional client with `--client` or `--print` fails with an error; passing an unrecognized colon-less positional argument fails with an error listing the supported clients (while `agent:<name>` / `human:<name>` preserves legacy snippet mode when no auto-setup/status flags are given).
  - **Supported clients and config paths:**
    - **Claude Code** (`claude-code`, alias `claude`, default actor `agent:claude-code`): `~/.claude.json` (JSON `mcpServers.loredesk`). Detected if `~/.claude.json` or `~/.claude` exists, or `claude` is on `PATH`.
    - **Cursor** (`cursor`, default actor `agent:cursor`): `<cwd>/.cursor/mcp.json` when present, else `~/.cursor/mcp.json` when `~/.cursor` exists, else `<cwd>/.cursor/mcp.json` when `<cwd>/.cursor` exists, else `~/.cursor/mcp.json` (JSON `mcpServers.loredesk`). Detected if `~/.cursor` or `<cwd>/.cursor` exists, or `cursor` is on `PATH`.
    - **Codex** (`codex`, default actor `agent:codex`): `~/.codex/config.toml` (TOML `[mcp_servers.loredesk]`, validated and merged with pure-TS comment/format preservation). Detected if `~/.codex/config.toml` or `~/.codex` exists, or `codex` is on `PATH`.
    - **Claude Desktop** (`claude-desktop`, default actor `agent:claude-desktop`): macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json` (fallback `~/AppData/Roaming/Claude/claude_desktop_config.json`), Linux/other `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json` (fallback `~/.config/Claude/claude_desktop_config.json`) (JSON `mcpServers.loredesk`). Detected if the config file or its parent `Claude` directory exists.
    - **Gemini CLI** (`gemini-cli`, alias `gemini`, default actor `agent:gemini-cli`): `~/.gemini/settings.json` (JSON `mcpServers.loredesk`). Detected if `~/.gemini/settings.json` or `~/.gemini` exists, or `gemini` is on `PATH`.
  - **Custom config path (`--config <path>`):** overrides the target client's resolved config file path (for both setup and `--status`). Requires exactly one targeted client (e.g. `loredesk connect claude-desktop --config <path>`); rejected when combined with `--print` or when 0 or >1 clients are targeted.
  - **Local vs remote entries:**
    - Without `--url`, writes local stdio entries (`command: "npx"`, `args: ["-y", "loredesk", "mcp", "--as", <actor>, ...]` with `--db <abs>` for non-default DBs) and ensures each actor exists in the desk without issuing tokens.
    - With `--url <base>`, enforces the full database mismatch guard before mutating DB or files, issues/rotates tokens as needed, and writes HTTP entries targeting `<base>/mcp` (`type: "http"` + `url` + `headers.Authorization` for Claude Code and Claude Desktop; `url` + `headers.Authorization` defaulting to `Bearer ${env:LOREDESK_TOKEN}` for Cursor; `url` + `bearer_token_env_var = "LOREDESK_TOKEN"` for Codex; `httpUrl` + `headers.Authorization` defaulting to `Bearer $LOREDESK_TOKEN` for Gemini CLI).
  - **Safe merges, idempotency, and timestamped backups:**
    - Malformed JSON, non-object JSON roots/`mcpServers`, or malformed/duplicate-section TOML files are rejected with a clear error and **never** overwritten.
    - Unrelated JSON keys/servers and unrelated TOML comments, blank lines, ordering, and tables are preserved.
    - Re-running when the entry already matches is a strict no-op (`changed: false`): no file is rewritten and **no backup is created**.
    - Modifying an existing file first copies the original bytes verbatim to `<configPath>.loredesk-backup.<YYYYMMDDTHHMMSSZ>.bak` (appending `-1`, `-2`, ... on collision), then writes atomically via a sibling temp file and `rename()` (preserving file mode for existing files, or `0o600` when creating a new file containing a raw `ld_` token).
  - **Preview (`--dry-run`):** prints unified diffs (`--- <path>` / `+++ <path>`) for every planned config and rule change while writing **nothing**, creating **no backups**, and **not mutating** the database. Diffs redact `Bearer ...` tokens, `ld_*` tokens, and sensitive JSON/TOML string values whose key matches secret/token/api_key/password/auth patterns (while preserving `*_env_var` pointer keys and `$VAR`/`${VAR}`/`${env:VAR}` env placeholders).
  - **Live MCP `initialize` handshake verification (`--no-verify` to skip):**
    - After writing configs in non-dry-run mode, `loredesk connect` performs a live MCP JSON-RPC `initialize` handshake and includes `verification` (`{ status, transport, protocolVersion, serverName, serverVersion, reason }`) in the result (and prints `MCP handshake: OK (...)` plus a restart next-step line in text output).
    - In **local** mode, spawns the compiled CLI binary (`mcp --as <actor> --db <dbPath>`) over stdio (falling back to an in-process `StdioServerTransport` over Node streams when unbuilt in dev), verifies `result.protocolVersion` and `result.serverInfo.name`, sends `notifications/initialized`, and terminates cleanly.
    - In **remote** mode, POSTs `initialize` to `<base>/mcp` (parsing JSON or SSE) when the remote desk database was confirmed; returns `skipped` if the remote server could not be confirmed or if `/mcp` returns HTTP 401 when no bearer token is available.
    - A failed verification sets `ok: false`, writes `error (mcp-verify): <reason>` to stderr, and exits `1`. Pass `--no-verify` to skip verification (`status: "skipped"`, reason `"disabled (--no-verify)"`; `--no-verify` cannot be combined with `--print` or `--status`). `--dry-run` records `verification.status: "skipped"` with reason `"dry-run"`.
  - **Status check (`loredesk connect [<client>] --status [--client <names>] [--config <path>] [--url <base>] [--db <path>] [--json]`):** inspects each client without modifying files or opening the database, reporting `connected`, `outdated` (configured target/mode/db/actor differs from expected), `disconnected`, `not_detected`, or `error` (malformed config), plus `rulePath` and `ruleInstalled`. **Exit code:** returns `0` when all explicitly targeted clients are `connected`, or (without an explicit client) when at least one client is detected and every detected client is `connected`; otherwise returns `1`.
  - **Managed rule injection (`--rule`):** idempotently creates or updates `<!-- loredesk:start -->` ... `<!-- loredesk:end -->` start-of-session instructions (`orient`, `task_claim`, `write`) in `<cwd>/CLAUDE.md` (Claude Code and Claude Desktop, deduplicated), `<cwd>/.cursor/rules/loredesk.mdc` (Cursor, with YAML frontmatter `description` + `alwaysApply: true` on creation), and `<cwd>/AGENTS.md` (Codex and Gemini CLI, deduplicated). Appends cleanly without clobbering existing content, updates only between markers with a timestamped backup on changes, refuses unpaired/duplicate markers, and respects `--dry-run`.
  - **No clients detected:** without `--client` or a positional `<client>`, prints supported clients and suggests `--client <name>` or `--print`, exiting `0` (while `--status` exits `1`).
- **Snippet printing** (`loredesk connect <actor>` or `loredesk connect --print [<actor>]`, defaulting `<actor>` to `agent:assistant` when omitted with `--print`): prints ready-to-paste client snippets for Claude Code, Codex, Cursor, and custom runtimes without editing client config files (preserving the exact `ConnectOutput` JSON shape):
  - **Local stdio** (`loredesk connect <actor>`): ensures the actor exists without issuing a token and prints local stdio snippets (`npx -y loredesk mcp --as <actor>`, appending `--db <absolute path>` when a non-default database is selected).
  - **Network / Cloud** (`loredesk connect <actor> --url <base>`): ensures the actor exists, issues an opaque `ld_*` Bearer token (stored only as a SHA-256 hash) if the actor does not already have one, and prints snippets targeting `<base>/mcp` and `<base>/api/v1/*` with `Authorization: Bearer <token>` (or `LOREDESK_TOKEN`):
    - Claude Code: `claude mcp add --transport http loredesk <base>/mcp --header "Authorization: Bearer <token>"`
    - Codex (`~/.codex/config.toml`): `[mcp_servers.loredesk]` with `url = "<base>/mcp"` and `bearer_token_env_var = "LOREDESK_TOKEN"`
    - Cursor (`mcp.json`): `mcpServers.loredesk` with `url` and `headers.Authorization: "Bearer ${env:LOREDESK_TOKEN}"`
    - Custom runtime: `LOREDESK_URL`, `LOREDESK_TOKEN`, REST `curl` against `/api/v1/orient`, Streamable HTTP at `<base>/mcp`, and stdio proxy `npx -y loredesk mcp --url <base> --token $LOREDESK_TOKEN`.
- Tokens are shown only once at creation. Re-running `loredesk connect <actor> --url <base>` for an actor that already has a token does **not** rotate it; pass `--rotate` to invalidate the old token and issue a new one. Pass `--json` for machine-readable output (`actor`, `mode`, `url`, `mcpUrl`, `token`, `tokenIssued`, `snippets`). Passing an unspecified bind address (`0.0.0.0`, `::`) to `connect --url` emits a warning on stderr; likewise, binding `loredesk serve` to an unspecified host prints `http://<desk-host>:<port>` in the startup banner rather than `0.0.0.0` / `[::]`.
- **Token issuance in OSS vs Cloud:** in OSS, issuing or rotating an actor token for a network connection (`loredesk connect <actor> --url <base> [--rotate]` or `loredesk actor add <id> --print-token`) is a desk-host CLI operation that writes the SHA-256 hash directly to the local database (no web UI involved). There is no remote token issuance endpoint in OSS, so a remote agent cannot issue or rotate tokens itself unless it has shell access on the desk host.
- **Database mismatch guard (`connect --url`):** `connect --url` rejects `--db :memory:` immediately. Before opening writable or creating the local database, `loredesk connect <actor> --url <base>` probes `GET <base>/api/v1/health` with a short timeout and `redirect: "manual"` (only a direct HTTP `200` JSON response with `ok: true` counts; `3xx` redirects, non-`200` statuses, non-Loredesk responses, timeouts, and network errors are inconclusive):
  - If the direct `200` health response reports `desk_id` (true in `local`, `token`, and `public-read` modes for all callers), Loredesk inspects the local database strictly read-only (`node:sqlite` `readOnly: true`, using `immutable=1` when no companion `-wal`/`-shm` exists so no files or timestamps are modified, and resolving symlinks) without running migrations or creating any file. If the local database file is missing (also when the health probe is inconclusive, since `connect --url` never creates a database file), unreadable, lacks a `desk_id`, or has a different `desk_id` than the server (including two different hosts using the same filesystem path, or an actor who already has a token without `--rotate`), it refuses before opening writable or issuing/rotating any token: stdout stays empty, stderr prints an error naming the local path and directing the user to run `connect` on the desk host with `--db <desk-db-path>` (never exposing a server path), and it exits `1`. Equal `desk_id` confirms the desk match.
  - If the direct `200` health response succeeded and a new token is issued (covering older servers whose `/api/v1/health` omits `desk_id`, as well as catching copied database files that share a `desk_id`), Loredesk verifies the token via `GET <base>/api/v1/orient` with `Authorization: Bearer <token>` and `redirect: "manual"` before granting `--role` or printing output. HTTP `2xx` confirms the match; HTTP `401` indicates a database mismatch; any other outcome (`3xx` redirect, `403`/`404`/`5xx`, network error, timeout) is inconclusive (never rolled back, avoiding false `401`s when cross-origin redirects strip `Authorization`). On HTTP `401`, Loredesk conditionally rolls back what this run wrote to the local database inside one `BEGIN IMMEDIATE` transaction (acting only if the actor's current `token_hash` still matches the hash this run wrote: if this run created the actor row and no table references it, deletes the row, otherwise clears `token_hash` to `NULL`; if the actor existed before, restores only its previous `token_hash` without touching `name`, roles, or other columns; if the actor row is missing or its `token_hash` was changed concurrently, skips the rollback and notes on stderr that rollback was skipped and the actor was left as is rather than claiming the local change was rolled back), never deletes any database file (if this run created the local database file, stderr notes that and prints its absolute path so the user may remove it), reports any rollback failure as a separate stderr note without masking the `401` error (and when `--rotate` replaced a previous token and rollback fails, notes in the `401` error that the previous token was already replaced and no longer works and the new token was rejected, so the actor has no working token until `connect` is re-run on the desk host), prints no token/snippets, does not grant `--role`, reports the `401` mismatch on stderr (never printing the token), and exits `1`.
  - Whenever `connect --url` exits `0` without confirming a database match (URL unreachable, timeout, health `3xx`/`5xx`/non-Loredesk, verification inconclusive, or an older server omitting `desk_id` with no new token issued), stdout stays unchanged (so `--json` stays valid JSON) and stderr prints one `note:` explaining that the target desk database could not be verified and pointing to `loredesk connect` on the desk host with `--db` (never printing any token). When the database is confirmed to match (equal health `desk_id`, or `2xx` token verification), no unverified note is printed.
- **Stdio (`loredesk mcp`):**
  - **Proxy mode** (`--url <base>` or auto-discovered running server): sends `Authorization: Bearer` from `--token` / `LOREDESK_TOKEN` (`--as` is optional when a token is provided). When targeting a `token`-mode server (or when `--require-token` / `LOREDESK_REQUIRE_TOKEN=1` is set) without a token, it fails immediately with an actionable error instead of falling back to `X-Loredesk-Actor`.
  - **Embedded mode** (no running server found): if `--require-token` / `LOREDESK_REQUIRE_TOKEN=1` is set, starts the embedded HTTP server in `token` mode and fails startup if no token is provided (no fallback to `--as`). Whenever `--token` / `LOREDESK_TOKEN` is provided in embedded mode, it is validated against the database: unknown/revoked tokens fail startup (closing the embedded server), valid tokens set the MCP actor, and a conflicting `--as` fails startup. Without `--require-token` and without `--token`, `loredesk mcp --as <actor>` runs directly against the local desk unchanged.
- **OSS and Cloud share this exact contract:** OSS and Loredesk Cloud (v0.3) expose the identical MCP tool set, identical permission rules, and the identical `<base>/mcp` + `Authorization: Bearer <token>` connection shape. Cloud issues and rotates actor tokens from both its dashboard and an authenticated management API, so the authenticated API path is sufficient on its own (the dashboard is optional).

#### Decisions that need the desk host CLI

While every desk-level decision (reading, writing, publishing drafts, answering tasks, viewing history/diffs/events, reverting, tagging) is available over MCP, host-level operations require running the `loredesk` CLI on the desk host (never the web UI):

- **Starting the server and setting desk policy** (`loredesk` / `loredesk serve`, `--host`, `--port`, `--db`, `--require-token`, `--public-read`, `--public-rate-limit`, `--public-url`, `--trust-proxy`, `--agent-writes draft|published`, `--sleep-every`, `--sleep-after`, `--sleep-max-ops`, `--sleep-protect human|none`): controls process lifecycle, bind address, auth mode, rate limit, public canonical URL, proxy trust, write policy, and sleep trigger/guardrail configuration.
- **Issuing or rotating actor tokens in OSS** (`loredesk connect <actor> --url <base> [--rotate]`, `loredesk actor add <id> --print-token`): writes the token hash directly to the local SQLite database so unauthenticated remote token issuance is impossible.
- **Granting or revoking actor roles** (`loredesk actor role grant|revoke|list`, or `--role sleeper` on `loredesk actor add` / `loredesk connect`): writes `actor_roles` directly in the local SQLite database; never exposed over REST or MCP. `actor role` commands and `actor add` require `--db` on the desk host and refuse `--url`; `connect --url ... --role sleeper` remains supported and prints a stderr warning naming the local database path that received the role because `--url` only sets the server address in the printed client snippets.
- **Managing path-prefix ACL rules** (`loredesk acl set <actor> <prefix> <none|read|write>`, `loredesk acl unset <actor> <prefix>`, `loredesk acl list [<actor>]`, `loredesk acl redact-bodies [on|off]`): writes `acl` (and the opt-in `acl_body_redaction` toggle in `desk_settings`, off by default) directly in the local SQLite database on the desk host and refuses `--url` (read-only rule inspection is available via `GET /api/v1/acl` and the `acl` field of `actors`; the `acl_body_redaction` setting is host-only and never exposed over REST, MCP, or anonymous `public-read`). Because the host CLI bypasses ACL, the desk owner can never lock themselves out.
- **Configuring the optional desk timezone** (`loredesk timezone`, `loredesk timezone set <IANA>`, `loredesk timezone unset`): reads and writes `desk_settings` key `desk.timezone` directly in the local SQLite database on the desk host and refuses `--url` (not exposed via REST, MCP, or the web UI). Controls how date-only and zoneless task `remind_at`/`due` values and local-calendar recurrence are interpreted; when unset, all task times default to UTC.
- **Managing history retention and events archiving** (`loredesk retention [status|enable|disable|run]`): host-only CLI (`--db` required, refuses `--url`, never exposed over REST, MCP, or the web UI). Off by default (`enabled: false`); stores configuration in `desk_settings` under `retention_config` (`{ enabled, version_days: 30, event_days: 90, archive_dir: null }`) and last applied run summary under `retention_last_run`.
- **Inspecting sleep status** (`loredesk sleep --status [--db <path>] [--json]`): reads recent sleeps, running sleep, last persisted server triggers, and next-due estimate from the local database on the desk host; refuses `--url`.
- **Importing from a local file, folder, or archive** (`loredesk import <path> [--from okf|markdown|agents-md|obsidian|notion|confluence|github] [--on-conflict skip|overwrite | --on-existing update|skip|error] [--prefix <path>] [--dry-run]`): auto-detects `CLAUDE.md`/`AGENTS.md`/`.cursorrules`/`copilot-instructions.md`, single `.md`/`.markdown` files, Markdown folders, unpacked Notion Markdown & CSV exports (and `.zip` archives), Obsidian vaults, and OKF bundles (folders, `.zip`, or `.tar.gz`/`.tgz` archives, auto-stripping a single common top-level wrapper directory) when `--from` is omitted (`--from` overrides auto-detection); defaults to idempotent `--on-existing update` so unchanged re-runs are no-ops and modified files create clean new revisions, while `--on-conflict skip` preserves existing concepts and closed tasks.
- **Exporting to a local directory** (`loredesk export <dir>`): writes an OKF bundle to the desk host filesystem. (Remote agents with a token can still fetch the same OKF bundle as a `.tar.gz` archive via the MCP `export` tool or `GET /api/v1/export`.)

### Path-prefix ACL

Optional per-actor access control stored in `acl(actor, prefix, access)` (migration `015_acl.sql`, primary key `(actor, prefix)`, `REFERENCES actors(id)` with no `ON DELETE CASCADE`):

- **Access levels & matching:** levels are ordered `none` < `read` < `write` (`write` implies `read`). Matching is **segment-wise** on concept ids and **longest matching prefix wins**:
  - `''` (empty string) is the root default row and matches every concept id;
  - `'finance/'` matches `'finance/x'` and deeper (any id starting with `'finance/'`);
  - a prefix without a trailing slash such as `'family/routines'` matches the exact id `'family/routines'` and `'family/routines/...'`, but **not** `'family/routines-old'`.
  - **No matching prefix = full access (`write`):** a desk with an empty `acl` table, or an actor with no rows, behaves byte-for-byte unchanged via a fast path. To restrict an actor to only specific prefixes, add a default deny row (`loredesk acl set <actor> '' none`) plus narrower `read`/`write` rules.
- **Enforcement scope:** ACL is enforced for requests authenticated with a Bearer token (`Authorization: Bearer <token>` in `token`, `public-read`, and `local` modes, and stdio `loredesk mcp` when the actor came from a validated `--token` / `LOREDESK_TOKEN`) **and** for anonymous `public-read` visitors whenever the reserved principal `agent:anonymous` has at least one `none` rule (loaded read-only per request; when `agent:anonymous` has no `none` rule, anonymous `public-read` keeps its unchanged fast path). Requests without a token in `local` mode (`X-Loredesk-Actor` / `human:local`), embedded stdio without `--token`, and all desk-host CLI commands (`import`, `export`, `actor`, `acl`, …) bypass ACL and behave unchanged. In particular, in `local` mode a request with `X-Loredesk-Actor: agent:anonymous` (without a Bearer token) is an unauthenticated local request: it bypasses ACL like any other local actor and is **not** treated as an anonymous `public-read` visitor, so the `agent:anonymous` rules do not restrict it (`local` mode is loopback-only and needs no login). ACL applies to `human:*` token requests just like `agent:*` requests; because the desk-host CLI bypasses ACL, the owner can never lock themselves out.
- **Task project inheritance:** effective access for a task concept is `min(access(task_id), access(project_id))` whenever the task belongs to a project (such as `projects/<slug>`). Current-state D3 task-project visibility skips the `tasks` query entirely when no `none` rule exists, resolves unreadable `project_id`s in SQL when the actor has at most 32 ACL rules, and above 32 rules falls back to loading project-linked tasks and filtering in JavaScript (same results). Tasks without a project use only their own id; projects and all other concepts use their own id.
- **Indistinguishable `none` & error mapping:** ACL checks run before existence, version, lease, draft, and human-protection checks:
  - `none` behaves identically to a nonexistent id across every read and write path (`404 NOT_FOUND`, absent from lists, listed in `read.missing`, identical empty result on `events`/`task_list`/`concept_list`/`search`/`scratch`, and `VERSION_CONFLICT` with `current_version: null` when updating with `expected_version`). Creating a concept with an id that already exists but is hidden returns the exact same error as creating a free id under the same prefix: `NOT_FOUND` under a `none` prefix, `FORBIDDEN` under a `read` prefix, and `INVALID_INPUT` for a D3-hidden task under a writable `tasks/` prefix (never `VERSION_CONFLICT`).
  - `read` without `write` returns `403 FORBIDDEN` on any write, including creating a new id under a `read` prefix (before `INVALID_INPUT` on `tasks/` or `VERSION_CONFLICT`), claiming or updating a read-only task, or reverting a change touching a read-only concept.
- **Filtering, pagination, links, and multi-concept history:**
  - Hidden concepts, tasks, changes, and events are filtered **before** `limit`, pagination cursors (`changes.next_cursor`, `inbox.next_cursor`, `orient.inbox_cursor`), search top-k, and counters/roll-ups (`orient.sections`, `project_list.task_counts`, `task.children`, `graph.total_nodes`, `degree`, `orphan`). For current-state search (`concepts_fts` and `concepts_fts_tri`), when the actor has at most 32 ACL rules, path-prefix and D3 task-project ACL filtering is compiled into a portable SQL predicate and applied inside the `WHERE` clause before `LIMIT`/top-k so hidden matches (ids and bodies) are never loaded into JavaScript; above 32 rules, search falls back to filtering in JavaScript before top-k as before (same results; hidden matches are loaded internally in that fallback).
  - **Target-reference vs concept/source visibility:** outgoing `links` (current and `as_of`) and `task.refs` URLs use **prefix-only** target-reference visibility (the ACL prefix rule of the target id alone, never target existence or D3 project), so a link or ref to a D3-hidden task under a readable `tasks/` prefix is kept identically to a dangling link to a nonexistent `tasks/` id, while links/refs to existing or nonexistent ids under a `none` prefix are omitted identically. Concept/source visibility (**full effective access including D3**) applies to concept reads, lists, search, `backlinks` sources (current and `as_of`), `graph` nodes and edges (`degree`, `orphan` — edges to hidden or nonexistent targets are both dropped), `task_claim` `context` (which expands only readable existing targets), `write.broken_links` and sleep `broken_links` (both D3-hidden and nonexistent targets are reported as broken), and structured event/webhook references (`concept_id`, `depends_on`, `parent`, `blocks`, `project`, `by`, `previous`).
  - Multi-concept changes (`changes`, `orient.recent_changes`, `history`, `diff`, `events`, `log.md`) are filtered per concept (including tombstoned concepts and D3-hidden tasks): a change left with nothing visible is skipped, and mixed-change messages are replaced with a summary of visible concepts only. Reverting a change (`c-<n>`) that touches any hidden concept returns `NOT_FOUND`.
  - `tag` remains allowed regardless of path-prefix ACL because tags are desk-wide change pointers and reveal no concept content.
- **Known limitations (v0.2):**
  - **Activity & `as_of` metadata:** gaps in `c-<n>` / event `seq` numbering and in `inbox.next_cursor` reveal the amount of hidden activity, and `as_of` pointing at a hidden change returns `200` (as if it existed).
  - **Sleeper role and restrictive ACL are mutually exclusive:** letting a sleeper distinguish hidden concepts from missing ones would break the core invariant that hidden concepts behave identically to nonexistent ones, whereas hiding part of the graph causes false `broken_links` and `orphans`. Therefore `loredesk acl set <actor> <prefix> none|read` rejects with `INVALID_INPUT` when `<actor>` holds the `sleeper` role (`write` rules remain allowed), and granting the `sleeper` role (`loredesk actor role grant`, `actor add --role sleeper`, `connect --role sleeper`) rejects with `INVALID_INPUT` when the actor has any `none` or `read` ACL rule. On legacy desks created before this rule where a sleeper already has `none` or `read` ACL rules, `sleep_begin` for that token-authenticated sleeper fails with `FORBIDDEN` (`403`), instructing the host to remove the restrictive rules (`loredesk acl unset`) or revoke the role (`loredesk actor role revoke`).
  - **Body text (opt-in redaction for read-only actors):** by default, concept body text is returned as stored under ACL (only structured fields such as `links`, `backlinks`, `task.refs`, `task.depends_on`, and event payloads are filtered). Desks can opt in on the host via `loredesk acl redact-bodies on` (stored in `desk_settings` under `acl_body_redaction`, off by default; `loredesk acl redact-bodies off` disables it and `loredesk acl redact-bodies` / `loredesk acl list` show its status). When enabled, for token-authenticated actors with ACL rules, every read path returning concept body text or concept `title`/`description`/`resource` (`read` including `as_of`, `search` titles/descriptions/snippets/matching including `as_of`, `diff` body patches and `title`/`description`/`resource` frontmatter changes, `task_list` task bodies/titles/`latest_comment.comment`, `concept_list` and `project_list` titles/descriptions, `task_claim` `context`, and token-authenticated REST/MCP `export` including `as_of` frontmatter `title`/`description`/`resource` and bodies) redacts references to ACL-hidden concept ids (including live and deleted D3-hidden tasks in both current and `as_of` views) in any concept whose effective access for the caller is `read` (not `write`), reusing the same whole-token (`[redacted]`), Markdown-link, wikilink, autolink, image, definition, and code-region rules as anonymous `public-read` redaction (and plain-text whole-token hidden-id redaction for `title`, `description`, and `resource`). Concepts where the caller has `write` access are always returned unchanged (so read-modify-write can never persist `[redacted]`), actors without ACL rules and desk-host CLI commands stay unchanged, and anonymous `public-read` behaviour is unaffected.
  - **Task readiness:** a visible task's `ready` reflects its real readiness (matching `task_claim`), so `ready` may be `false` while `depends_on` is empty when blocked by a hidden dependency.
- **Sleeper, `public-read`, webhooks, and inspection:**
  - **Sleeper:** the `sleeper` role and restrictive (`none`/`read`) ACL rules are mutually exclusive (`INVALID_INPUT` on `acl set ... none|read` for a sleeper or granting `sleeper` with existing `none`/`read` rules; `write` rules stay allowed). On legacy desks where a sleeper already has `none`/`read` rules, `sleep_begin` fails with `FORBIDDEN` for that token-authenticated sleeper. During `sleep_end(commit: true)`, `merge` performs mechanical inbound Markdown-link and wikilink rewrites on the host across all non-draft, non-archived inbound concepts — including read-only and hidden ones — in the same sleep change (skipping drafts/archived concepts and converting rewritten published concepts to `draft` in draft-only mode), without reporting hidden inbound ids back to the sleeper; `sleep_apply` still rejects ops directly targeting hidden (`NOT_FOUND`) or read-only (`FORBIDDEN`) concepts (see *Sleeper tools*).
  - **`public-read`:** anonymous visitors are governed by the existing `public-read` draft redaction **plus** any read-restrictive (`none`) rules set on the reserved principal `agent:anonymous` (`loredesk acl set agent:anonymous <prefix> <none|read>`, which auto-creates `agent:anonymous` with `token_hash = NULL`). `agent:anonymous` can never be issued a token or granted a role (`INVALID_INPUT`), is never resolved by Bearer token auth, and is excluded from `actors` listings (while its rules remain visible to `human:*` callers via `GET /api/v1/acl` and `loredesk acl list`). For anonymous visitors, ACL-hidden concepts (including D3 task-project inheritance evaluated on the shown published/fallback state) behave identically to draft-only / nonexistent concepts across every anonymous read path (`orient`, `search`, `read`, `concept_list`, `project_list`, `task_list`, `changes`, `events`, `history`, `diff`, `graph`, `/p`, `/p/<id>`, `/sitemap.xml`) and are also redacted from published content via the same prefix-only link/wikilink/text redaction rules as drafts (ids of tasks hidden only through D3 task-project inheritance are redacted the same way, including in outgoing `links` and `task.refs`; links written as public-page routes `/p/<id>` or `p/<id>`, including percent-encoded ids, are treated like `concepts/<id>` routes) (anonymous `export` stays denied with `403 PUBLIC_READ_ONLY`, and task `ready` stays derived from visible `depends_on`). When `agent:anonymous` has no `none` rules, anonymous `public-read` runs the unchanged fast path and sees all published concepts; at server start, Loredesk prints an informational line when `agent:anonymous` has `none` rules, or a stderr warning when restrictive ACL rules exist on other actors without `agent:anonymous` restrictions (see *HTTP auth modes*).
  - **Webhooks:** deliveries are filtered at send time using the current ACL of `webhooks.created_by`; events for unreadable concepts are skipped without HTTP (leaving a gap in `seq` that receivers must tolerate), and hidden references are stripped from delivered payloads (see *Webhooks*).
  - **Read-only inspection:** an `agent:*` actor sees only its own ACL rules; `human:*` actors see all rules across all actors. Exposed via `GET /api/v1/acl` (`{ rules: { actor, prefix, access }[] }`) and the `acl` field on `GET /api/v1/actors` / MCP `actors` (no new MCP tool). Anonymous `GET /api/v1/acl` fails with `403 PUBLIC_READ_ONLY`, and anonymous `actors` stays redacted `{ id, name }` without `acl`.
  - **CLI management (desk host `--db` only; refuses `--url`):** `loredesk acl set <actor> <prefix> <none|read|write>`, `loredesk acl unset <actor> <prefix>`, `loredesk acl list [<actor>]`, `loredesk acl redact-bodies [on|off]`. Setting a rule on the reserved `agent:anonymous` principal auto-creates its `actors` row (with no token) if needed so anonymous `public-read` access can be restricted without a prior `actor add`. Only `none` and `read` are accepted for `agent:anonymous`; `write` is rejected with `INVALID_INPUT` because anonymous visitors are read-only. Setting `none` or `read` on an actor holding the `sleeper` role is rejected with `INVALID_INPUT` (`write` rules remain allowed). `loredesk acl redact-bodies [on|off]` inspects or toggles the optional desk-level `acl_body_redaction` setting (default off; also displayed in `loredesk acl list` text output).

### Concept status

`draft` → `published` → `archived`. Agents can be configured to write drafts only (`--agent-writes draft`); humans (or their agent acting as a `human:*` actor) find drafts with `concept_list` and publish them via the `write` tool with `status: "published"`, the web UI, or REST. In draft-only mode, `agent:*` actors cannot publish, create a new concept as `archived`, or archive a currently `published` concept via `write`, cannot delete a `published` concept in core, and cannot bypass the policy by restoring a `published` revision via `revert` (`c-<n>` or `<id>@<version>`) — all fail with `FORBIDDEN` (`human:*` actors are unaffected). Draft-only is a policy on the actor identity, not an authentication boundary: in `local` mode any process on the machine can pick a `human:*` actor, so use `token` mode when the gate must hold against untrusted agents (a token issued for `agent:*` cannot act as `human:*`). Search returns published concepts by default.

**Draft-only coverage of v0.2 paths:**

- **Covered (`write`, `delete`, `revert`):** `agent:*` writes without a `status` default to `draft`; any `agent:*` write resulting in `status: "published"` (including editing an existing published concept without `status: "draft"`) fails with `FORBIDDEN`; any `agent:*` write creating a new concept with `status: "archived"` or setting `status: "archived"` on a currently `published` concept fails with `FORBIDDEN` (archiving an existing draft stays allowed; `human:*` actors can still create or archive published/archived concepts); core `ChangeService.delete` of a `published` concept by an `agent:*` actor fails with `FORBIDDEN` (deleting drafts stays allowed; `human:*` actors can still delete published concepts); and `agent:*` reverts — whether by change id (`c-<n>`) or direct version (`<id>@<version>`) — that would restore a `published` revision fail with `FORBIDDEN` (reverting drafts stays allowed; `human:*` actors are unaffected). As stated above, in `local` mode draft-only is not an authentication boundary — use `token` mode when the gate must hold against untrusted agents.
- **Tasks and projects:** `task_create` and `project_create` by `agent:*` actors create `published` concepts regardless of `--agent-writes`, because tasks and projects are coordination records rather than knowledge drafts.
- **Desk-host import (`loredesk import` / `loredesk init`):** imports write each file's declared `loredesk.status` as-is regardless of the actor or `--agent-writes` (files without `loredesk.status` default to `published`, and files declaring `loredesk.status: draft` stay `draft`), as desk-host operations.
- **Sleep mode:** drafts are read-only during sleep (`DRAFT_PROTECTED` on `rewrite`, `retag`, `salience`, `link`, `merge`, and `archive`), so agent drafts written in draft-only mode are untouched by later sleeps; `promote` and the `SleepReport` dream journal always create `draft` concepts. Whether a sleep cycle runs in draft-only mode (`--agent-writes draft`) is decided once when `sleep_begin` runs and persisted with the sleep cycle so `sleep_apply` and `sleep_end` follow that starting mode even across a desk restart with a different `--agent-writes` setting (falling back to the current desk setting for sleeps started before this change). In draft-only mode, a sleep saves every change to a currently `published` concept as a `draft`, regardless of `--sleep-protect` (`human` or `none`) and regardless of whether the sleeper actor is `agent:*` or `human:*`: `rewrite` and `retag` commit the new revision as `draft`; `merge` commits the target (`into`) as `draft`, rewrites any other `published` concept with inbound Markdown links or wikilinks to `from` as `draft`, and writes `from` as a `draft` revision with unchanged body and `loredesk.merged_into = into` instead of archiving it; `archive` writes a `draft` revision with unchanged body and tags instead of archiving it; `link`, `salience`, and `describe_section` are unchanged (metadata only). Draft protection (`DRAFT_PROTECTED`) and human protection (`HUMAN_PROTECTED` on `archive`/`merge` `from` when `--sleep-protect human`) remain unchanged. A single human `revert` of the sleep change restores everything cleanly, while an `agent:*` actor trying to `revert` that sleep change in draft-only mode still gets `FORBIDDEN` because reverting would restore `published` revisions.


### Task lifecycle

```
            claim (lease)            update state=done
  open ───────────────────▶ claimed ─────────────────▶ done
   ▲  ◀── lease expires / release ──┘   │               │
   │  ◀─────────────────── update state=open (reopen) ──┘
   │                                     ├─ state=cancelled ─▶ cancelled
   │                                     └─ creates subtask with blocks=self ─▶ blocked
   └────── all blocking subtasks done or cancelled ◀───────────────────────────┘
```

- **Claiming is atomic** and leased (default 15 min, extendable). Two agents never work the same task.
- **Reopening `done` tasks:** `task_update(state: "open")` reopens a `done` task back to `open`, clears its stored `result` (and any `proposed_closure`), emits `task.reopened`, and cascades to reopen any chain of `done` ancestor parents in the same transaction; `cancelled` remains strictly terminal.
- **Blocking subtasks** are how an agent asks for help: it creates a task for `human:patryk` with `blocks: <my task>`. Its own task goes to `blocked`. When all blocking tasks are done or cancelled, the waiting task returns to `open` and the original agent gets an event in its `inbox`.

#### Reminders and recurrence

- **Time parsing and optional desk timezone:** task times accept ISO 8601 dates (`YYYY-MM-DD`) and timestamps (`YYYY-MM-DDTHH:MM[:SS[.sss]]` with `Z`, explicit numeric offset `±HH:MM` such as `+01:00` or `-05:00`, or omitted zone). An optional IANA desk timezone (e.g. `Europe/Warsaw`, `America/New_York`, `Asia/Kolkata`) may be configured on the desk host via `loredesk timezone set <IANA>` and is stored in `desk_settings` under key `desk.timezone` (`loredesk timezone unset` removes it; absent or invalid stored values fall back to UTC without crashing the scheduler). When `desk.timezone` is unset, date-only values mean `00:00:00Z` UTC and zoneless timestamps are treated as UTC; when `desk.timezone` is set, date-only values mean `00:00:00` local wall time and zoneless timestamps mean local wall time in that zone. Timestamps with `Z` or an explicit numeric offset always keep their exact UTC instant regardless of `desk.timezone`. DST transitions follow Temporal `"compatible"` semantics: a nonexistent local wall time in a spring-forward gap shifts forward by the gap length (e.g. `02:30` across a `02:00 → 03:00` jump maps to `03:30` local), and an ambiguous local wall time in a fall-back overlap maps to the earlier occurrence. Resulting UTC instants must still fall within the valid 4-digit ISO 8601 year range (`0000..9999`). Invalid dates/formats are rejected on `task_create` and `task_update` (`INVALID_INPUT`, `{ field: "remind_at" }`) for `remind_at`; `due` keeps v0.1 backwards compatibility (arbitrary strings still accepted on `task_create` and OKF import remains lenient, while the scheduler silently skips unparsable stored values). Values are stored verbatim as given; changing `desk.timezone` never rewrites stored values.
- **Scheduler events (`task.remind`, `task.due`) and marker lifecycle:** on every tick (and immediately on `Scheduler.start()` for restart catch-up, regardless of sleep triggers or whether a sleep is running), the in-process scheduler loads `desk.timezone` once per tick inside a `ChangeService` transaction (`actor: null`) and checks unfinished tasks (`state` not `done`/`cancelled`, treating expired claims as unfinished) in deterministic `concept_id` order. When a parsable `remind_at` or `due` instant is `<= now` and has not already been emitted for that `(task, instant)` — including when a `remind_at` or `due` is set to a time already in the past — it emits `task.remind` (`{ title, remind_at, assignee? }`) or `task.due` (`{ title, due, assignee? }`) once on the next scheduler tick and persists the emitted marker in `desk_settings` (`task_time:remind:<task_id>`, `task_time:due:<task_id>`). Both events are delivered to the task's assignee and creator via `inbox` and excluded from anonymous `public-read` views.
  - **Marker cleanup and revert semantics:** markers are operational (not versioned). Both markers for a task are deleted in the same `ChangeService` transaction when the task becomes `done` or `cancelled` (via `task_update` or parent auto-completion) or is tombstoned. Whenever a task's stored `remind_at` changes its timezone-aware parsed instant (identical stored strings always compare equal, falling back to raw string comparison if unparsable or null; including clearing via `task_update`, updating via OKF `import`, or restoring an earlier value via `revert`), `task_time:remind:<id>` is deleted in the same transaction; whenever `due` changes its timezone-aware parsed instant (falling back to raw string comparison if unparsable or null; via OKF `import` or `revert`; `due` is not editable via `task_update`), `task_time:due:<id>` is deleted in the same transaction so `task.due` fires again when the new time is reached (or on the next scheduler tick if already in the past). On each tick the scheduler also prunes any `task_time:*` markers whose task is finished or missing or whose stored marker value no longer matches the task's current `remind_at`/`due` (identical stored strings always match, otherwise compared by timezone-aware parsed instant, falling back to string equality), treating a marker as already fired when it matches the current stored value. Consequently, changing `desk.timezone` never causes an already-emitted reminder for the same stored string to fire again, reverting a finished task back to `open` may emit `task.remind`/`task.due` at most once more if the time has passed (rewriting the marker so it never repeats), and reverting `remind_at`/`due` back to an earlier value allows it to fire once for the restored value.
- **Recurrence (`recur`):** accepts a dependency-free RFC 5545 RRULE subset (optional `RRULE:` prefix, case-insensitive `;`-separated parts): `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY` (sub-daily rejected), `INTERVAL` (integer `1..1000`, default `1`), `COUNT` (integer `1..10000`, mutually exclusive with `UNTIL`), `UNTIL` (date as end of that UTC day `23:59:59.999Z` when `desk.timezone` is unset or end of that local day `23:59:59.999` in `desk.timezone` when set, when `desk.timezone` is unset, a timestamp `UNTIL` must be a UTC timestamp ending in `Z` (zoneless and `±HH:MM` timestamps are rejected, as before); when `desk.timezone` is set, a timestamp `UNTIL` with `Z` or `±HH:MM` keeps its exact instant and a zoneless timestamp `UNTIL` is local wall time in `desk.timezone`), `BYDAY` (`MO..SU` list up to `7` entries without ordinals, `WEEKLY` only), `BYMONTHDAY` (`1..31` or `-31..-1` list up to `62` entries, `MONTHLY` only; months lacking the day are skipped per RFC 5545; `YEARLY` skips Feb 29 in non-leap years), and `WKST=MO` (any other value, out-of-cap numeric/list values, or unknown/duplicate parts are rejected with `INVALID_INPUT`, `{ field: "recur" }`). On `task_create` and `task_update`, any task that has `recur` set after the operation must also have a valid ISO 8601 `due` or `remind_at` anchor (format-based validation; `INVALID_INPUT`, `{ field: "recur" }`). OKF import remains lenient: an invalid or out-of-cap `task.recur` rule is stored verbatim without rejecting the import, and an `INVALID_NAMESPACE` warning is added to the import result.
- **Updating `remind_at` and `recur`:** `task_update` accepts optional `remind_at: string | null` and `recur: string | null` (`null` clears the field; omitting leaves it unchanged; passing `due` to `task_update` / `PATCH /api/v1/tasks/{id}` is rejected with `INVALID_INPUT`), subject to the same assignee, lease, and finished-task rules as `reassign` (`NOT_ASSIGNED_TO_YOU`, `LEASE_HELD`, `INVALID_TRANSITION` on `done`/`cancelled` tasks). A `task_update` that moves a task to `done` or `cancelled` may include `recur: null`, which is applied first so no next occurrence is created; any other `remind_at`/`recur` change in the same call is `INVALID_TRANSITION`. A `task_update` that releases a claimed task (`state: open`) may likewise include `recur: null`, which clears the recurrence rule. Supplying a `remind_at` that parses to the same instant (under `desk.timezone` if configured) as the stored `remind_at` is a no-op (keeps the stored string and marker unchanged); changing `remind_at` to a different instant clears `task_time:remind:<id>` in the same transaction so the reminder fires again when the new time is reached (or on the next scheduler tick if already in the past).
- **Spawning the next occurrence (future catch-up):** when a recurring task newly transitions to `done` via `task_update` (never on `cancelled` or parent auto-completion), Loredesk computes the next occurrence from the scheduled anchor (`due` if valid, else `remind_at`) and skips any occurrences whose real instant is `<= now` so late completions always produce the **first occurrence strictly in the future** relative to completion time (`now`), preventing a flood of overdue tasks (if the regular next occurrence is already `> now`, it is kept). When `desk.timezone` is set and the anchor has no explicit offset (date-only or zoneless timestamp), recurrence is evaluated on the **local calendar and wall-clock** in `desk.timezone` (e.g. daily local `09:00` stays `09:00` local across DST changes, date-only daily stays at local midnight, `WEEKLY;BYDAY` uses local weekdays, and `MONTHLY`/`YEARLY` use local dates) with DST gap/overlap disambiguation applied when converting to real UTC instants for `> now` and `<= UNTIL` checks; anchors with explicit `Z` or numeric offset keep UTC-calendar recurrence. `COUNT` counts created tasks: skipped occurrences do not consume `COUNT`, so the next task stores `COUNT - 1` (series ends when `COUNT <= 1` on the completed task). `UNTIL` ends the series when the chosen future occurrence is after `UNTIL`. Independently of create/update validation (for example, rules imported leniently through OKF with an out-of-cap `INTERVAL` or anchors near year `9999`), if the rule cannot be parsed/evaluated or the next occurrence (or shifted `due`/`remind_at`) falls outside the valid 4-digit UTC year range (`0000-01-01T00:00:00.000Z` through `9999-12-31T23:59:59.999Z`), the series ends cleanly: completion succeeds and no next task is created. Otherwise Loredesk creates exactly one new `open` task in the same `ChangeService` transaction (with the completing actor remaining the change author) carrying over `title`, `body`, `tags`, `extra`, `kind`, `project`, `assignee`, `created_by` (the previous task's creator, i.e. the series creator), `priority`, `refs`, `depends_on`, and `recur`, without carrying `parent`, `blocks`, `result`, lease, or task-scope scratch notes. Both `due` and `remind_at` are shifted by the delta between the anchor and the chosen occurrence (date-only strings stay `YYYY-MM-DD` in the local date when using local-calendar recurrence; under local-calendar recurrence, spawned zoneless local timestamp `due`/`remind_at` values are stored as zoneless local wall-clock timestamps `YYYY-MM-DDTHH:MM:SS` (with `.sss` appended only when milliseconds are non-zero), so every later completion keeps interpreting them in `desk.timezone` and the series stays on the local calendar across DST transitions — including when the stored wall-clock time falls in a DST gap or overlap, where the intended wall-clock value is kept verbatim; all other timestamps — including offset inputs and values spawned without local-calendar recurrence — become ISO UTC `...Z` at the exact shifted UTC instant). When both `due` and `remind_at` are valid, the new `remind_at` preserves its original offset relative to `due` (computed in local wall-clock time when both are local values under `desk.timezone` so wall times stay invariant across DST, otherwise `new due + (old remind_at - old due)`), and if that computed `remind_at` is already `<= now` while the new `due` is in the future (compared using timezone-aware instants), Loredesk pre-records `task_time:remind:<new task id>` in the same transaction so `task.remind` does not fire immediately (while `task.due` still fires when `due` arrives). Only `task.recurred` (`{ title, previous, due?, remind_at?, assignee? }`) is emitted on the new task id (no `task.created` event is emitted for the spawned task; delivered via `inbox`, hidden from anonymous `public-read`).

### Versioning without pull requests

Git-backed knowledge bases make every edit a branch and a PR. Loredesk versions everything automatically instead:

- **Every write is a change.** A change is like a commit: id, author, time, message, and one or more concept revisions. A sleep cycle or an import is a single change touching many concepts.
- **History and diff** for any concept: `loredesk history company/pricing`, `loredesk diff company/pricing 41 57`.
- **Time travel:** `read` and `search` accept `as_of` (a change id, a tag or an ISO date).
- **Revert** a single concept or a whole change, e.g. undo last night's sleep: `loredesk revert c-0193`. A revert is itself a new change, so nothing is ever lost.
- **Tags** mark known-good states: `loredesk tag before-q1-pricing`.
- **Review without PRs:** if you want a gate, agents write `draft` concepts and humans (or their agent acting as `human:*`) publish them via `write` with `status: "published"`, the web UI, or REST. That is the whole workflow.
- Deleting is a tombstone revision, so it can be undone too.

Want git anyway? `export` any change or tag to a bundle, or turn on git sync (roadmap) to mirror every change as a commit. Git becomes a backup, not a workflow.

### Sleep mode

Knowledge written by many agents during the day gets messy: duplicates, orphans, broken links, stale facts, everything weighted the same. Loredesk lets a **sleeper agent** clean it up while nobody is working, the way memory consolidates during sleep.

Loredesk does the bookkeeping, your agent does the thinking:

```
 sleep.due event ─▶ sleeper agent ─▶ sleep_begin ─▶ dream packet (computed by Loredesk, no LLM)
                                         │
                                         ▼
                        agent reasons, then sleep_apply(ops…)   (repeatable)
                                         │
                                         ▼
                        sleep_end ─▶ one transaction (one change) + dream journal concept
                                   (or abort ─▶ nothing happened)
```

**1. Trigger.** `--sleep-every <duration>` (e.g. `30m`, `6h`, `24h`, `7d`) and/or `--sleep-after <N>` (non-sleep changes since the last committed sleep) are evaluated by the in-process scheduler (running in both `loredesk serve` and embedded stdio `loredesk mcp`, default tick every `30s`; both triggers are off by default). When a trigger is met and no sleep is running, the scheduler emits `sleep.due` (`{ reason: "every" | "after", changes_since, last_sleep_at }`) to the `inbox` of actors with the `sleeper` role and to any enabled webhook subscribed to `sleep.due` (or `*`). Logged-in (authenticated) non-sleeper actors can also observe `sleep.due` events in `GET /api/v1/events` and the MCP `events` tool, while anonymous `public-read` excludes all `sleep.*` events. Pending `sleep.due` state is persisted durably in `desk_settings` so restarts never emit duplicates; a new `sleep.due` can fire only after a sleep begins. Only one sleep runs at a time.

**2. Dream packet.** `sleep_begin` returns deterministic candidates computed from the database since the last sleep:

| Candidate | How Loredesk finds it |
|---|---|
| `changed` | concepts and tasks written since the last sleep |
| `near_duplicates` | similar titles (trigram) and overlapping full-text terms |
| `orphans` | no inbound and no outbound links |
| `broken_links` | links to ids that do not exist |
| `hot` | most read / most cited by tasks since the last sleep |
| `stale` | frequently read but not updated for a long time |
| `cold` | low salience, unread for a long time |
| `scratch_candidates` | *(opt-in via `--sleep-reads-scratch`)* non-expired `agent:*` (`agent` or `task` scope) scratch entries not yet promoted to a live concept with the same value hash; omitted completely when disabled |

The agent can also `search` and `read` freely during sleep, e.g. to spot contradictions that only a model can see.

**3. Operations.** `sleep_apply` accepts a list of operations:

| Op | Effect |
|---|---|
| `rewrite` | new body/frontmatter for a concept (e.g. consolidate, fix links, add a *Related* section) |
| `merge` | merge concept A into B: B gets the new body, inbound links to A are rewritten, A is archived with `merged_into` |
| `link` | set `weight` (0–1) and optional `kind` (`supersedes`, `depends_on`, `example_of`, …) on an existing link |
| `salience` | set a concept's importance (0–1) |
| `archive` | archive a concept (never delete) |
| `retag` | replace tags |
| `describe_section` | set the description of a folder, shown in `orient` and `index.md` |
| `promote` | *(opt-in via `--sleep-reads-scratch`)* create a new `draft` concept from a scratch candidate (never overwrites an existing concept; leaves the scratch entry untouched) |
| `propose` | create a new `draft` `SleepProposal` concept under `sleep/proposals/<slug>` (`dedupe`, `contradiction`, or `stale`) for human review without modifying any existing concept |

**4. Commit.** `sleep_end` commits in **one transaction as one change**, so a bad night is undone with a single `revert` (restoring concept bodies, archived concepts, link weights/kinds, salience, and section descriptions, and tombstoning promoted drafts so their scratch candidates may reappear). Any staged op whose target concept (or scratch candidate) changed meanwhile is skipped and reported (`VERSION_CONFLICT` per op, listed in the `sleep_end` result and the dream journal); the remaining ops commit together in that same single change. It also writes a `SleepReport` concept under `sleep/<date>` (adding `-2`, `-3`, … if that id has ever been used in history, including after a revert) with status `draft`, the *dream journal*: what was merged, relinked, promoted (draft id + source actor/key, not the full scratch value), drafted, skipped, and archived, and why. Humans read it with their morning coffee and may publish it if desired.

**Guardrails (enforced by the database, not by prompts):**

- Never deletes, only archives (`merged_into` is stored in `loredesk:` metadata on the archived concept). Everything is revertible (note: tombstone deletion continues to cascade `concept_stats`, which does not affect sleep because sleep never deletes).
- Draft protection: drafts are read-only during sleep (someone's work in progress). Any op that modifies a draft or touches a link whose source or target is a draft (`rewrite`, `retag`, `merge` `from` or `into`, `archive`, `salience`, or `link` with a draft `src` or `dst`) is rejected with `DRAFT_PROTECTED`. The sleep may at most mention drafts in the dream journal summary; `describe_section` is allowed. `promote` only creates **new** `draft` concepts (never modifying or publishing an existing concept), so draft read-only protection is unchanged; once created, a promoted draft is read-only (`DRAFT_PROTECTED`) for all later sleeps until a human publishes or edits it. Draft protection always applies even when `--sleep-protect none` is set.
- Scratchpad privacy (`--sleep-reads-scratch`, default off): without the flag, sleep never queries `scratch`, `scratch_candidates` is absent from the packet, and `promote` ops are rejected with `SCRATCH_NOT_ENABLED`. Even when enabled, only `agent:*` scratch (`agent` and `task` scope) is ever read; `human:*` scratch is never exposed, scratch entries are never modified or deleted, and promoted concepts are always created as `draft` with `content_author` set to the scratch owner (reading a promoted draft — current or `as_of` — returns the scratch owner as `author`, while the `kind = 'sleep'` change itself remains attributed to the sleeper actor).
- Human protection (`--sleep-protect human`, default; `--sleep-protect none` disables only human protection while keeping draft protection): content ops (`rewrite`, `retag`, `merge` target body) on concepts whose content author is a `human:*` actor are written as `draft` revisions for a human to publish via `write`; `archive` and `merge` `from` on human-authored concepts are rejected (`HUMAN_PROTECTED`); `link` and `salience` are allowed. Human protection follows the **content author** across reverts: reverting a change keeps the reverter as the audit change/revision actor (and the `author` returned on read for that revert revision), while preserving the original content author of the restored revision so repeated sleep+revert cycles never lock agent-authored content (and agent reverts never strip human protection).
- Draft-only mode (`--agent-writes draft`): decided once at `sleep_begin` and fixed for the duration of that sleep cycle; regardless of `--sleep-protect` (`human` or `none`) and regardless of whether the sleeper is `agent:*` or `human:*`, every sleep change to a `published` concept is committed as a `draft` for human review (`rewrite` and `retag` targets become `draft`; `merge` writes `into`, any rewritten `published` inbound-linking concepts, and `from` with `loredesk.merged_into` as `draft` instead of archiving `from`; `archive` writes a `draft` revision with unchanged body/tags instead of archiving; `link`, `salience`, and `describe_section` remain unchanged). Human protection (`HUMAN_PROTECTED`) and draft protection (`DRAFT_PROTECTED`) still apply as above.
- Op limits per sleep (`--sleep-max-ops`, default `200`, recorded on each `sleeps` row when the sleep begins); the sleep lease expires and auto-aborts (`sleep.aborted`, `SLEEP_NOT_RUNNING`) if the agent dies mid-way — both lazily on the next sleep call and actively on every scheduler tick.
- Normal writes during sleep are allowed. If a staged op touches a concept that changed meanwhile, that op is skipped and reported (`VERSION_CONFLICT` per op, listed in the `sleep_end` result and the dream journal), and the rest commits together in that same single change.

**How weights are used.** Current-state `search` and `orient` rank concepts with a pure, engine-agnostic blended ranking model in `packages/core/src/search/ranking.ts` (`evaluateConceptRanking`, `blendSearchScore`, `sortBlendedRanked`) combining hybrid RRF (`k = 60`) relevance with freshness, composite salience, confidence/verification state, and a staleness penalty. Weights are configurable via `DeskOptions.ranking` (or per-query `SearchOptions.rankingWeights`) with sane defaults (`DEFAULT_RANKING_WEIGHTS`: `relevance: 0.65`, `freshness: 0.12`, `salience: 0.11`, `confidence: 0.12`, `stalePenalty: 0.15`, `freshnessHalfLifeDays: 30`, `staleAfterDays: 30`):
- **Verification (`verified_at`):** explicit `extra.verified === false` clears verification; valid `extra.verified_at` is used verbatim; `extra.verified === true` uses `updated_at`; otherwise a `published` concept authored by `human:*` without `unverified`, `needs-confirmation`, or `needs-review` tags (case-insensitive) resolves `verified_at = updated_at`.
- **Freshness (`[0, 1]`):** exponential half-life decay (`0.5 ** (ageDays / freshnessHalfLifeDays)`) around `max(verified_at, updated_at)` (falling back to `last_read_at`, or `0.5` when timestamps are absent).
- **Composite salience (`[0, 1]`):** `0.4 × baseSalience + 0.2 × linkSignal + 0.2 × usageSignal + 0.2 × typeSignal`, where `baseSalience = clamp01(concept_stats.salience, 0.5)`, `linkSignal = min(1, log1p(visibleLinks) / log1p(10))` counts visible inbound + outbound non-self links (ACL-filtered and draft-isolated), `usageSignal = min(1, log1p(reads) / log1p(50))`, and `typeSignal` weights `decision` (`1.0`) > `policy`/`architecture`/`adr`/`spec` (`0.7`) > other types (`0.4`).
- **Confidence (`[0, 1]`):** honours explicit `extra.confidence` (number clamped to `[0, 1]`, or `"high"` = `0.95`, `"medium"` = `0.6`, `"low"` = `0.2`); otherwise `draft` = `0.25`, verified (`verified_at` set) = `1.0`, unverified published = `0.45`; capped at `0.35` when `extra.verified === false` or tagged `unverified`/`needs-confirmation`/`needs-review`.
- **Explicit cues (`stale`, `needs_confirmation`, `verified_at`):** `stale` is `true` when `extra.stale === true`, tagged `stale`, or `age(max(verified_at, updated_at)) > staleAfterDays`. `needs_confirmation` is `true` when `extra.needs_confirmation === true`, `extra.verified === false`, tagged `unverified`/`needs-confirmation`/`needs-review`, `status === "draft"`, `confidence < 0.5`, or `stale`.
- **Blended search score:** `multiplier = max(0.5, normRelevance + normSignal × 2 - (stale ? stalePenalty : 0))`, where `normRelevance = relevance / totalWeight` and `normSignal = (freshness × freshnessWeight + salience × salienceWeight + confidence × confidenceWeight) / totalWeight`. Current-state hits are ordered by `blendedScore = baseRRF × multiplier` descending (breaking floating-point ties within `RANK_SCORE_TIE_EPSILON = 1e-12` by `baseScore` descending then `id` ascending) and expose `stale`, `needs_confirmation`, and optional `verified_at`. Passing `applyRankingBoost: false` keeps neutral base RRF order and scores while still emitting cues.
- **Public-read draft fallbacks:** when a concept's live revision is a draft and anonymous `public-read` search or `orient` falls back to its last published revision, current `concept_stats`, live `links`, and live draft `extra` are never read: fallback concepts are evaluated strictly from the published fallback revision's state (`type`, `status`, `author`, `tags`, `extra`, `updatedAt = fallback.at`) with neutral salience (`0.5`), `reads = 0`, `linkCount = 0`, and no `last_read_at`. Live published concepts in `public-read` mode also exclude links to/from draft concepts.
- **`as_of` searches:** keep neutral base RRF ordering and scores and omit `stale`, `needs_confirmation`, and `verified_at` because operational stats and live links are not historically versioned.
- **Link weights in expansion:** current-state `read(with_backlinks)` (including anonymous `public-read`, which continues to exclude drafts) orders `backlinks` by link weight descending (using `MAX(weight)` per source, default `0.5`; for published fallback revisions whose live version is a draft, reconstructing the pre-draft weight from `change_meta` — `before_weight` of the earliest `kind = 'link'` row at or after the source entered draft state if any exists — otherwise `link_meta`, live `links`, or default `0.5`) then source `id` ascending (`as_of` backlinks remain alphabetical). `task_claim` orders expanded `context` concepts (capped at 10) by outgoing link weight descending (default `0.5`) then body link order. Agents see better knowledge first, without anyone hand-curating it.

**OKF stays clean.** Relationships are still plain Markdown links in the body, as OKF requires. `merged_into`, non-default concept `salience`, and non-default outgoing link `weight`/`kind` metadata are exported and round-trip imported in the `loredesk:` frontmatter namespace that other OKF tools ignore (see *OKF compatibility* below).

---

## Data model

SQLite schema used by self-hosted Loredesk. Loredesk Cloud (v0.3) keeps the same logical data model in PostgreSQL, with its own Postgres migration set that uses the same migration ids; the SQLite SQL below is not applied to Postgres unchanged. It is built by add-only numbered SQL migrations in `packages/core/src/storage/migrations/sqlite` (and matching PostgreSQL migrations in `packages/core/src/storage/migrations/postgres`, with optional transactional post-SQL steps in `packages/core/src/storage/migration-steps.ts`): v0.1.0 shipped `001_init` through `006_event_lease_owner`, `007_stats` shipped in v0.1.1 (adding `concept_stats`, `sections`, and `link_meta` with backfill), and v0.2 migrations start at `008_` (`008_sleep` adds `sleeps` and `actor_roles`; `009_sleep_meta` adds `change_meta` for atomic revert of link weights/kinds, salience, and section descriptions; `010_content_author` adds `concept_revisions.content_author` and backfills existing revisions per concept in ascending version order (using each earlier revision's already-resolved `content_author`) so human protection follows content authorship across revert chains: `c-<n>` reverts (`changes.reverts IS NOT NULL`) deterministically restore `(MIN(version) in the reverted change) - 1` (keeping the revert actor when `min_v - 1 == 0`, which deletes a newly created concept as a tombstone); `<id>@<v>` reverts (`changes.reverts IS NULL`) first parse the default `"revert <id>@<v>"` message strictly and use `v` when `v < current version` exists with an identical reconstructed state, otherwise (custom `--log` or failed check) match earlier revisions with an identical reconstructed state (tombstone matching tombstone) and conservatively pick the earliest `human:*` candidate if any exists or the earliest identical candidate otherwise; finally, when no target can be matched (empty candidate set for `<id>@<v>`, or `c-<n>` whose reverted change did not touch the concept, excluding the `min_v - 1 == 0` tombstone), an agent revert with any earlier `human:*` revision on that concept takes the earliest such human author while human reverts and agent-only histories keep the revert actor; `011_scheduler` adds `sleeps.max_ops`, `sleeps.protect`, and `desk_settings` for durable scheduler state and host-side sleep status; `012_sleep_scratch` adds `sleeps.reads_scratch` and `scratch_promotions` for opt-in scratchpad promotion; `013_scratch_promotion_version` adds `scratch_promotions.concept_version` backfilled from the promoted revision so markers stay tied to the promoted incarnation across reverts; `014_webhooks` adds `webhooks` and `webhook_deliveries` for outbound webhook registrations and durable delivery state; `015_acl` adds `acl` for per-actor path-prefix access control; `016_desk_id` populates a persistent random opaque `desk_id` (`desk_<32 lowercase hex chars>`, 128 bits from CSPRNG) in `desk_settings` under key `'desk_id'` via a transactional post-SQL step so migrations do not depend on SQLite-specific SQL randomness — if a migrated database ever lacks the key on writable open, Loredesk lazily creates it race-safely via `INSERT ... ON CONFLICT(key) DO NOTHING` then re-reads, never writing on read-only opens and never carrying `desk_id` in OKF export/import; `017_retention_indexes` adds portable `events_at` (`events(at)`) and `changes_at` (`changes(at)`) indexes for history retention and events archive cutoffs). Pending migrations are applied at open, each in its own `BEGIN IMMEDIATE` transaction that re-checks `schema_migrations`, so concurrent processes apply each migration once; connections use `busy_timeout = 5000` ms and a lock held longer fails with a readable error.

```sql
-- Applied migrations ('001_init', '002_revision_storage', …), recorded on open
CREATE TABLE schema_migrations (
  id          TEXT PRIMARY KEY,
  applied_at  TEXT NOT NULL
);

-- Who acts
CREATE TABLE actors (
  id          TEXT PRIMARY KEY,                 -- 'agent:sales' | 'human:patryk'
  kind        TEXT NOT NULL CHECK (kind IN ('agent','human')),
  name        TEXT NOT NULL,
  token_hash  TEXT,                             -- null in local single-user mode
  created_at  TEXT NOT NULL
);

-- Host-granted per-actor roles (e.g. 'sleeper'); not exposed over REST/MCP write APIs
CREATE TABLE actor_roles (
  actor       TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('sleeper')),
  granted_at  TEXT NOT NULL,
  PRIMARY KEY (actor, role)
);

-- Every OKF concept: knowledge, projects and tasks alike
CREATE TABLE concepts (
  id          TEXT PRIMARY KEY,                 -- OKF concept id = bundle path without .md
  type        TEXT NOT NULL,                    -- the only OKF-required field
  title       TEXT,
  description TEXT,
  resource    TEXT,                             -- URI
  tags        TEXT NOT NULL DEFAULT '[]',       -- JSON array
  timestamp   TEXT,                             -- ISO 8601, OKF 'timestamp'
  extra       TEXT NOT NULL DEFAULT '{}',       -- unknown frontmatter, preserved verbatim
  body        TEXT NOT NULL DEFAULT '',         -- Markdown
  status      TEXT NOT NULL DEFAULT 'published'
              CHECK (status IN ('draft','published','archived')),
  author      TEXT REFERENCES actors(id),
  version     INTEGER NOT NULL DEFAULT 1,       -- optimistic concurrency
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX concepts_type ON concepts(type);

-- A change = one "commit": a single write, an import, a revert or a whole sleep
CREATE TABLE changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- shown as c-<id>
  at          TEXT NOT NULL,
  actor       TEXT REFERENCES actors(id),
  kind        TEXT NOT NULL CHECK (kind IN ('write','import','revert','sleep','task')),
  message     TEXT,
  reverts     INTEGER REFERENCES changes(id)     -- set when kind = 'revert'
);
CREATE INDEX changes_at ON changes(at);

-- Full history, append-only. The concepts table is just the latest revision
CREATE TABLE concept_revisions (
  concept_id     TEXT NOT NULL,
  version        INTEGER NOT NULL,
  change_id      INTEGER NOT NULL REFERENCES changes(id),
  snapshot       TEXT,                             -- JSON frontmatter, incl. project/task fields; NULL = tombstone
  body_hash      TEXT REFERENCES blobs(hash),      -- full body: version 1, every 10th version, repeated content
  body_delta     BLOB,                             -- otherwise: compressed edit script against the previous version
  content_author TEXT REFERENCES actors(id),       -- original content author (preserved across reverts)
  PRIMARY KEY (concept_id, version)
);
CREATE INDEX revisions_change ON concept_revisions(change_id);

-- Content-addressed bodies: each distinct text is stored once, so history stays small
CREATE TABLE blobs (
  hash        TEXT PRIMARY KEY,                 -- sha256 of the uncompressed body
  data        BLOB NOT NULL                     -- gzip
);

-- Named points in history
CREATE TABLE tags (
  name        TEXT PRIMARY KEY,
  change_id   INTEGER NOT NULL REFERENCES changes(id),
  created_by  TEXT,
  created_at  TEXT NOT NULL
);

-- Links parsed from Markdown bodies. dst may not exist: broken links are allowed by OKF
CREATE TABLE links (
  src         TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  dst         TEXT NOT NULL,
  label       TEXT,                             -- anchor text from Markdown
  weight      REAL NOT NULL DEFAULT 0.5,        -- 0..1, set during sleep
  kind        TEXT,                             -- optional: supersedes, depends_on, …
  PRIMARY KEY (src, dst, label)
);
CREATE INDEX links_dst ON links(dst);           -- backlinks

-- Preserves non-default link weight/kind across link removals and concept tombstones
-- so reverting to an earlier revision restores the link's metadata
CREATE TABLE link_meta (
  src         TEXT NOT NULL,
  dst         TEXT NOT NULL,
  weight      REAL NOT NULL DEFAULT 0.5,
  kind        TEXT,
  PRIMARY KEY (src, dst)
);

-- Usage and importance signals for ranking and for the dream packet
CREATE TABLE concept_stats (
  concept_id    TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  reads         INTEGER NOT NULL DEFAULT 0,
  reads_since_sleep INTEGER NOT NULL DEFAULT 0,
  last_read_at  TEXT,
  cited_by_tasks INTEGER NOT NULL DEFAULT 0,
  salience      REAL NOT NULL DEFAULT 0.5      -- 0..1, set during sleep
);

-- Folder/section descriptions shown in orient and regenerated index.md
CREATE TABLE sections (
  path        TEXT PRIMARY KEY,                 -- normalized folder path, e.g. 'company'
  description TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Sleep cycles
CREATE TABLE sleeps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  actor        TEXT NOT NULL REFERENCES actors(id),
  state        TEXT NOT NULL CHECK (state IN ('running','committed','aborted')),
  since_change INTEGER NOT NULL,                -- packet covers changes after this one
  head_change  INTEGER NOT NULL,                -- head change id when packet was computed
  lease_until  TEXT NOT NULL,
  packet       TEXT NOT NULL,                   -- JSON dream packet
  ops          TEXT NOT NULL DEFAULT '[]',      -- staged ops, applied on sleep_end
  change_id    INTEGER REFERENCES changes(id),  -- set on commit
  report_id    TEXT REFERENCES concepts(id),    -- sleep/<date> dream journal
  max_ops       INTEGER NOT NULL DEFAULT 200,   -- staged op cap recorded at sleep_begin
  protect       TEXT NOT NULL DEFAULT 'human' CHECK (protect IN ('human','none')),
  reads_scratch INTEGER NOT NULL DEFAULT 0 CHECK (reads_scratch IN (0, 1)),
  started_at    TEXT NOT NULL,
  ended_at      TEXT
);
CREATE INDEX sleeps_state_id ON sleeps(state, id);

-- Durable key-value settings for persistent desk metadata (`desk_id`), host-side runtime config (e.g. 'desk.timezone', 'retention_config', 'retention_last_run'), and scheduler state
CREATE TABLE desk_settings (
  key          TEXT PRIMARY KEY,                -- e.g. 'desk_id' ('desk_<32 hex>'), 'sleep.config', 'task_time:*', 'retention_config', 'retention_last_run'
  value        TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- Per-change metadata history for atomic revert of link weights/kinds, salience and section descriptions
CREATE TABLE change_meta (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id          INTEGER NOT NULL REFERENCES changes(id),
  kind               TEXT NOT NULL CHECK (kind IN ('link','salience','section')),
  src                TEXT NOT NULL,
  dst                TEXT NOT NULL DEFAULT '',
  before_weight      REAL,
  before_kind        TEXT,
  after_weight       REAL,
  after_kind         TEXT,
  before_salience    REAL,
  after_salience     REAL,
  before_description TEXT,
  after_description  TEXT
);
CREATE INDEX change_meta_change ON change_meta(change_id);

-- Full-text search (BM25). Self-managed: ChangeService indexes text folded to ASCII
-- ('ł' → 'l'), so both indexes are contentless and keyed by a stable search rowid
CREATE TABLE concept_search (
  rid         INTEGER PRIMARY KEY AUTOINCREMENT, -- rowid in both FTS tables
  concept_id  TEXT NOT NULL UNIQUE
);

-- Whole words
CREATE VIRTUAL TABLE concepts_fts USING fts5(
  id, title, description, tags, body,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);

-- Trigrams: partial words, inflections, typos. Fused with concepts_fts by RRF
CREATE VIRTUAL TABLE concepts_fts_tri USING fts5(
  id, title, description, tags, body,
  content='', contentless_delete=1,
  tokenize='trigram remove_diacritics 1'
);

-- Structured side of type: Project. Like tasks, derived from the latest revision
CREATE TABLE projects (
  concept_id  TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','done','archived')),
  owner       TEXT REFERENCES actors(id),
  kinds       TEXT NOT NULL DEFAULT '["task"]'  -- ordered hierarchy, e.g. ["epic","story","task"]
);

-- Structured side of type: Task
CREATE TABLE tasks (
  concept_id  TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  project_id  TEXT REFERENCES projects(concept_id),
  state       TEXT NOT NULL DEFAULT 'open'
              CHECK (state IN ('open','claimed','blocked','done','cancelled')),
  assignee    TEXT REFERENCES actors(id),       -- null = anyone may claim
  created_by  TEXT NOT NULL REFERENCES actors(id),
  kind        TEXT NOT NULL DEFAULT 'task',     -- one of the project's kinds
  parent_id   TEXT REFERENCES tasks(concept_id),-- structure: story under epic, task under story
  blocks      TEXT REFERENCES tasks(concept_id),-- a task waiting for this one (ask-a-human)
  priority    INTEGER NOT NULL DEFAULT 2,       -- 0 urgent … 3 low
  sort_order  INTEGER,                          -- optional explicit ordering rank (non-null ASC, nulls last)
  start_date  TEXT,
  due_at      TEXT,
  remind_at   TEXT,                             -- v0.2: emits task.due / task.remind
  recur       TEXT,                             -- v0.2: RRULE, e.g. FREQ=MONTHLY;BYMONTHDAY=10
  refs        TEXT NOT NULL DEFAULT '[]',       -- JSON: [{type:'pr',url}, {type:'branch',name}, …]
  ready       INTEGER NOT NULL DEFAULT 1,       -- 1 when every dependency is done or cancelled (maintained)
  lease_owner TEXT REFERENCES actors(id),
  lease_until TEXT,
  result      TEXT                              -- Markdown outcome / answer
);
CREATE INDEX tasks_queue ON tasks(assignee, state, ready, priority, due_at);
CREATE INDEX tasks_tree  ON tasks(parent_id);
CREATE INDEX tasks_sort_order ON tasks(project_id, sort_order);

-- Dependencies form a DAG (cycles rejected); drives the ready queue
CREATE TABLE task_deps (
  task_id     TEXT NOT NULL REFERENCES tasks(concept_id) ON DELETE CASCADE,
  depends_on  TEXT NOT NULL REFERENCES tasks(concept_id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
);
CREATE INDEX deps_reverse ON task_deps(depends_on);

-- v0.2: path-prefix permissions per actor. No rows = full access (local single-user mode)
CREATE TABLE acl (
  actor       TEXT NOT NULL REFERENCES actors(id),
  prefix      TEXT NOT NULL,                    -- '' = everything, 'finance/', 'projects/acme/'
  access      TEXT NOT NULL CHECK (access IN ('none','read','write')),
  PRIMARY KEY (actor, prefix)
);                                              -- longest matching prefix wins

-- Everything that happened, the source for inbox, webhooks and log.md
CREATE TABLE events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT, -- inbox cursor
  at          TEXT NOT NULL,
  actor       TEXT,
  kind        TEXT NOT NULL,                     -- see "Events" below
  concept_id  TEXT,
  payload     TEXT NOT NULL DEFAULT '{}',
  lease_owner TEXT                               -- live lease holder on concept_id at event time, if any
);
CREATE INDEX events_at ON events(at);

-- Private short-term memory per actor; outside OKF, not versioned
CREATE TABLE scratch (
  actor       TEXT NOT NULL REFERENCES actors(id),
  scope       TEXT NOT NULL CHECK (scope IN ('agent','task')),
  task_id     TEXT NOT NULL DEFAULT '',         -- '' for agent scope
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,                    -- JSON
  expires_at  TEXT,                             -- null = lives with the task
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (actor, scope, task_id, key)
);
CREATE INDEX scratch_expires ON scratch(expires_at) WHERE expires_at IS NOT NULL;

-- Markers for opt-in scratchpad promotions during sleep (prevents re-proposing unchanged
-- scratch while the promoted incarnation remains live; never exposed to anonymous public-read)
CREATE TABLE scratch_promotions (
  id              INTEGER PRIMARY KEY,
  change_id       INTEGER NOT NULL REFERENCES changes(id),
  actor           TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (scope IN ('agent','task')),
  task_id         TEXT NOT NULL DEFAULT '',
  key             TEXT NOT NULL,
  value_hash      TEXT NOT NULL,
  concept_id      TEXT NOT NULL,
  concept_version INTEGER,                      -- revision version written by the promotion change
  promoted_at     TEXT NOT NULL
);
CREATE INDEX scratch_promotions_lookup ON scratch_promotions(actor, scope, task_id, key, value_hash);
CREATE INDEX scratch_promotions_concept ON scratch_promotions(concept_id);

CREATE TABLE webhooks (
  id                   TEXT PRIMARY KEY,
  url                  TEXT NOT NULL,
  secret               TEXT NOT NULL,            -- HMAC-SHA256 signing secret (returned once at creation)
  kinds                TEXT NOT NULL DEFAULT '["*"]',
  created_by           TEXT NOT NULL REFERENCES actors(id),
  created_at           TEXT NOT NULL,
  disabled             INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  disabled_at          TEXT,
  disabled_reason      TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  last_delivered_seq   INTEGER NOT NULL DEFAULT 0 -- initialised to MAX(events.seq) at registration
);

CREATE TABLE webhook_deliveries (
  id              TEXT PRIMARY KEY,              -- unique delivery id sent in X-Loredesk-Delivery
  webhook_id      TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_seq       INTEGER NOT NULL REFERENCES events(seq),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','delivering','delivered','failed')),
  claimed_at      TEXT,                          -- conditional claim timestamp (reclaimed on stale lease)
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (webhook_id, event_seq)
);
CREATE INDEX webhook_deliveries_due
  ON webhook_deliveries(status, next_attempt_at, webhook_id, event_seq);
CREATE INDEX webhook_deliveries_webhook_seq
  ON webhook_deliveries(webhook_id, event_seq);
```

### Usage stats, link metadata & section descriptions

- **`concept_stats`:** operational usage and importance signals, not historically versioned.
  - **Reads:** every current-state `read` increments `reads` and `reads_since_sleep` and updates `last_read_at` for each concept returned (this includes the task and context concepts returned by `task_claim`). Counts are batched in memory per process and flushed in one transaction within about a second and on shutdown (`Desk.close()` / process `beforeExit`); counter writes are best-effort so a `read` never fails because of counters (for example on a read-only database or under lock contention). Historical `as_of` reads and missing (`NOT_FOUND`) ids are **not** counted. Counting reads never creates a `changes` row, revision, or event, and never bumps a concept's `version` or `updated_at`.
  - **`cited_by_tasks`:** the number of distinct tasks (`tasks.concept_id`) whose Markdown body links to the concept (excluding self-links). Recomputed within the same transaction whenever a task is created, updated, deleted, or reverted, and when a concept is created that existing tasks already link to.
  - **`salience`:** defaults to `0.5` and is updated during sleep (or restored via OKF `import` from `loredesk.salience`). Missing `concept_stats` rows are treated as defaults (`salience = 0.5`, `reads = 0`).
- **Link metadata preservation:** rewriting a concept body diffs `links` rather than wiping them. Links that remain (treating `NULL` and `""` labels as equivalent when matching) keep their existing row (`label`, `weight`, and `kind`) untouched; links that disappear (or belong to a deleted concept) have any non-default `(weight, kind)` snapshotted into `link_meta(src, dst, weight, kind)` first. When a link is added back — including by `revert` after link removal or tombstone deletion — it restores its saved `(weight, kind)` from `link_meta` (or defaults to `0.5` / `NULL`). Non-default `salience` and outgoing link `(weight, kind)` values also round-trip through OKF `export` and `import` via the `loredesk:` frontmatter namespace (see *OKF compatibility* below).
- **`sections`:** stores optional folder descriptions keyed by normalised folder path (no leading or trailing slashes). Returned in `orient` (`sections[].description`) for both top-level and nested folder prefixes, populated from `index.md` on OKF `import` (and by sleep `describe_section`), and written back into `index.md` on OKF `export`. Section descriptions are not versioned concepts, but section description updates made by OKF `import` are recorded as part of the import `changes` row (opening one even when only section descriptions changed, and creating none when descriptions are unchanged).

### Concept ids

- Lowercase path segments `[a-z0-9-_]` joined by `/`, no `.md`: `company/pricing`, `customers/acme`.
- `index` and `log` are reserved names (OKF) and rejected for concepts.
- Projects live under `projects/<slug>`. Tasks get generated ids `tasks/t-<6 chars>`.
- Renaming = new id. Loredesk rewrites inbound links on rename so nothing breaks inside the desk.

### OKF compatibility

Loredesk is an [OKF v0.2](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md) producer and consumer:

- Only `type` is required; `title`, `description`, `resource`, `tags`, and `generated.at` (with v0.1 `timestamp` fallback) map to columns.
- Exported bundles emit `okf_version: "0.2"` in `index.md` and provenance via `generated: { by, at }` instead of legacy top-level `timestamp`.
- OKF v0.2 metadata fields (`generated`, `sources`, `verified`, `status`, `stale_after`, `usage_window`) and any unknown frontmatter keys are stored in `extra` and preserved cleanly across round trips. Per OKF v0.2 §5.2 & §11, a bare `verified: { by, at }` mapping is normalized to a 1-element list `[{ by, at }]` on import and export.
- Backward-compatible OKF v0.1 import fallbacks (§13.1): legacy top-level `timestamp` populates concept timestamps when `generated.at` is absent (`generated.at` takes precedence when both exist), and legacy `# Citations` / `## Citations` Markdown body lists are extracted into structured `sources` entries when frontmatter `sources` is absent (without modifying the body).
- Broken links, missing `index.md` and unknown types never fail an import.
- `export` generates `index.md` (`okf_version: "0.2"`, table of contents by folder) and `log.md` (from `events`, newest first, grouped by `YYYY-MM-DD`).

#### `loredesk.salience` and `loredesk.links` frontmatter

Current-state OKF exports (CLI `export`, MCP `export`, `GET /api/v1/export`, `loredesk push`, and Settings `.tar.gz` export) include non-default concept salience and non-default outgoing link metadata inside the `loredesk:` namespace so bundles round-trip cleanly while keeping relationships as plain Markdown links in the body:

```yaml
loredesk:
  author: agent:sales
  status: published
  version: 3
  salience: 0.82
  links:
    - to: company/pricing
      weight: 0.9
      kind: depends_on
    - to: customers/acme
      weight: 0.2
```

- **Export format & defaults:**
  - `loredesk.salience` is a finite number in `[0, 1]` read from `concept_stats.salience` and emitted **only** when it differs from the default `0.5`.
  - `loredesk.links` is a list of mappings, one per unique outgoing link target `(src, dst)` whose metadata is non-default (`weight !== 0.5` or `kind !== NULL`), sorted deterministically by `to` ascending (code-unit order). Each mapping has `to` (target concept id, required), `weight` (number in `[0, 1]`, omitted when `0.5`), and `kind` (non-empty string, omitted when `NULL`). `loredesk.links` is omitted entirely when no outgoing link has non-default metadata.
  - Computed values always win over any stale `salience` or `links` keys in `extra.loredesk` (stale stored copies are never emitted), and imported `salience`/`links` are never stored into `extra` (`extra.loredesk` keeps only `merged_into`).
  - **ACL & draft visibility:** ACL-filtered exports include only `loredesk.links` entries whose target is readable by the caller (`canReadId(dst)`, covering prefix rules and D3 task-project inheritance) and not a hidden draft (when `includeDrafts: false`). Hidden ids are never leaked through `loredesk.links`.
  - **`as_of` and public bundles:** historical `as_of` exports omit `loredesk.salience` and `loredesk.links` because operational stats and live link metadata are not historically versioned. Anonymous public bundles (`/p/bundle.tar.gz`, rendered by `PublicReadService.renderPublicBundle`) likewise omit `loredesk.salience` and `loredesk.links` so internal operational/sleep signals are not exposed publicly.
- **Import semantics, validation & backward compatibility:**
  - Never fails an import; invalid values produce `INVALID_NAMESPACE` warnings. Non-finite or non-numeric `salience` is ignored; out-of-range `salience` is clamped to `[0, 1]`. Non-list `loredesk.links`, non-mapping entries, or entries with missing/invalid `to` are ignored with a warning. Non-finite or non-numeric `weight` is ignored (keeping the link's existing/default weight); out-of-range `weight` is clamped to `[0, 1]`. Present non-string or blank `kind` is ignored (keeping existing/default kind); explicit `null` clears `kind` to `NULL`. Duplicate `to` entries resolve deterministically (last entry wins) with a warning.
  - `to` accepts an absolute bundle concept id (as exported) as well as a relative Markdown path resolved against the file's folder (e.g. `../company/pricing.md`). With `import --prefix`, any `to` matching an unprefixed in-batch concept id is prefixed automatically (just like task references).
  - Applied **after** all concepts in the batch are written (inside the same atomic, revertible `import` transaction, only for entries already allowed by import ACL checks and not skipped by `onExisting: "skip"`). If `loredesk.links` names a target `to` that is not linked from the concept's body (`links` has no row for `(src, to)`), an `INVALID_NAMESPACE` warning is emitted and the entry is skipped.
  - **Absence & partial update semantics (backward compatibility):** omitting `loredesk.salience` leaves any existing salience unchanged (new concepts get default `0.5`). Omitting `loredesk.links` — or omitting a particular outgoing target from `loredesk.links` — leaves unlisted links' existing metadata untouched, so older OKF v0.1/v0.2 files never reset existing salience or link weights/kinds. When a target **is** listed in `loredesk.links`, the entry describes that target's full metadata: omitted `weight` means `0.5` and omitted `kind` means `NULL`.
  - **Idempotency & counts:** setters (`setSalience` / `setLinkMetadata`) are called only when values actually differ from current storage, so re-importing an unchanged bundle opens no new `changes` row (`created: 0, updated: 0, unchanged: N`). When a concept's content is unchanged but its salience or link metadata changes, it is counted as `updated` (instead of `unchanged`) in both real imports and `dryRun: true` previews, without creating a redundant concept content revision.

Projects and tasks export with namespaced extension fields (`project:` and `task:`, including `kind`, `parent`, `depends_on` and `refs`), so other OKF tools simply ignore them:

```markdown
---
type: Task
title: Approve 12% discount for ACME
description: Sales agent needs a yes/no before sending the quote.
generated:
  by: agent:sales
  at: 2026-12-15T22:40:00Z
tags: [sales, approval]
loredesk:
  author: agent:sales
  status: published
  version: 1
task:
  kind: task
  state: open
  assignee: human:patryk
  project: projects/acme-q1-deal
  blocks: tasks/t-8k2fqa
  priority: 1
  due: 2026-12-17
---

The quote draft is in [ACME quote](../customers/acme/quote-2026-12.md).
Our [discount policy](../company/pricing.md) caps discounts at 10% without approval.
```

---

## MCP tools

Twenty-eight standard tools for every agent, plus three sleeper tools for actors with the `sleeper` role (31 tools total). Every desk decision and its inputs are exposed over MCP so the web UI is always optional.

Every tool definition returned by `tools/list` (over Streamable HTTP `/mcp` and stdio embedded/proxy) includes a human-readable `title` and explicit MCP `annotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint: false`):
- **Read-only (`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`):** `orient`, `search`, `read`, `concept_list`, `project_list`, `project_roadmap`, `task_list`, `agent_coordination`, `inbox`, `history`, `diff`, `changes`, `events`, `actors`, `export`.
- **Non-destructive write (`readOnlyHint: false, destructiveHint: false, openWorldHint: false`):** `write`, `project_create`, `task_create`, `task_claim`, `task_update`, `task_handoff`, `task_propose_done`, `task_reorder` (`idempotentHint: true`; others `idempotentHint: false`), `tag`, `sleep_begin`, `sleep_apply`.
- **Destructive / overwrite / rollback / delete-capable (`readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false`):** `scratch`, `revert`, `sleep_review`, `okf_import`, `sleep_end`.

During MCP initialization, the server returns `instructions` in the `initialize` result for both Streamable HTTP (`/mcp`) and stdio (including embedded and proxy modes), telling agents to start every session with `orient` (workspace context, open tasks, inbox cursor), call `task_claim` before working on a task and keep it updated with `task_update`, and ask a human a question by creating a blocking task with `task_create` assigned to the human and picking up the answer from `inbox`.

`read`, `search`, and `export` also accept `as_of?: string` (change id like `c-193`, a tag, or an ISO date) to read history.

All tools return JSON. Errors are returned as `{ "error": { "code": "...", "message": "..." } }`. Documented domain error codes: `NOT_FOUND`, `ALREADY_EXISTS` (HTTP `409`), `VERSION_CONFLICT`, `CONFLICT`, `LAST_ADMIN`, `EMBEDDINGS_NOT_CONFIGURED`, `LEASE_HELD`, `INVALID_TRANSITION`, `RESERVED_ID`, `INVALID_ID`, `INVALID_ARGUMENT`, `INVALID_INPUT`, `UNAUTHORIZED`, `FORBIDDEN`, `PUBLIC_READ_ONLY`, `RATE_LIMITED`, `NOT_ASSIGNED_TO_YOU`, `NOTHING_TO_CLAIM`, `SLEEP_RUNNING`, `SLEEP_IN_PROGRESS` (HTTP `409`), `SLEEP_NOT_RUNNING`, `SLEEPER_NOT_CONFIGURED` (HTTP `422`), `NOT_SLEEPER`, `NOTHING_TO_DO`, `SCRATCH_QUOTA`, `SCRATCH_NOT_ENABLED`, `PAYLOAD_TOO_LARGE` (HTTP `413`), `INVALID_KIND`, `INVALID_SCHEDULE` (HTTP `400`), `CYCLE_DETECTED`, `NOT_READY`, `VAULT_ERROR` (HTTP `500`), `GIT_SYNC_FAILED` (HTTP `502`). Per-op rejection codes inside `sleep_apply` responses: `OP_LIMIT`, `DRAFT_PROTECTED`, `HUMAN_PROTECTED`, `SCRATCH_NOT_ENABLED`, `NOT_FOUND`, `FORBIDDEN`, `INVALID_INPUT`, `VERSION_CONFLICT`.

### `orient`

Start here. Progressive disclosure, like OKF `index.md`.

```ts
// input
{ }
// output
{
  actor: "agent:sales",
  sections: { path: string; concepts: number; description?: string }[],
  my_open_tasks: TaskSummary[],      // assigned to me, open or claimed by me (unchanged)
  waiting_on: WaitingOnTask[],       // my blocked tasks and their open blockers
  inbox_cursor: number,
  recent_changes: { id: string; title: string; at: string; author: string }[],
  key_concepts?: OrientKeyConcept[],      // top visible knowledge concepts ranked by freshness, salience & confidence
  getting_started?: OrientGettingStarted, // omitted once >= 1 agent AND >= 1 knowledge concept exist
  sleep_brief?: OrientSleepBrief          // omitted when ACL-visible pending_proposals === 0 (always omitted in public-read)
}

type OrientSleepBrief = {
  sleeper_configured: boolean;
  pending_proposals: number;
  safe_proposals: number;
  last_sleep_at: string | null;
  last_sleep_id?: number;
}

type OrientKeyConcept = {
  id: string;
  type: string;
  title?: string;
  updated_at: string;
  score: number;                          // composite signalScore in [0, 1]
  stale: boolean;
  needs_confirmation: boolean;
  verified_at?: string;
}

type BlockerSummary = {
  id: string;
  title?: string;
  state: TaskStateName;
  assignee?: string;
  claimed_by?: string;
}

type WaitingOnTask = TaskSummary & {
  blockers: BlockerSummary[];
}

type OrientGettingStartedNextStep = {
  id: "connect_agent" | "import_docs";
  label: string;
  command: string;
  hint: string;
}

type OrientGettingStarted = {
  connected_agents: number;          // actors with kind = 'agent'
  connected_agent_ids: string[];     // up to 6 agent actor ids, ordered by created_at ASC, id ASC
  imported_docs: number;             // visible non-archived knowledge concepts with provenance metadata
  total_concepts: number;            // visible non-archived concepts excluding Task and Project
  open_blockers: number;             // waiting_on.length
  steps: {
    connect_agent: boolean;          // connected_agents > 0
    import_docs: boolean;            // total_concepts > 0
  };
  next_step: OrientGettingStartedNextStep;
}
```

`sections` lists every folder prefix (both top-level such as `projects` and nested such as `projects/acme`) that contains at least one non-archived concept, sorted by `path`, with `concepts` reporting the subtree count of non-archived concepts under that prefix and optional `description` from `sections`.

`my_open_tasks` is unchanged (open or claimed tasks assigned to or leased by the caller). `waiting_on` lists the actor's `blocked` tasks (assigned to the actor, leased by the actor, or unassigned tasks blocked by an unfinished task the actor created), each with its open (not `done` or `cancelled`) blockers across `blocks`, `depends_on`, and unfinished subtasks, deduplicated and ordered deterministically. Blockers unreadable under path-prefix ACL are omitted completely; anonymous `public-read` calls return `waiting_on: []`.

`key_concepts` surfaces up to 10 (`ORIENT_KEY_CONCEPTS_LIMIT`) visible non-archived knowledge concepts (`type NOT IN ('Task', 'Project')`) ranked by `signalScore` descending (combining freshness, composite salience, confidence, and staleness penalty), then `updated_at` descending, then `id` ascending, with explicit `stale`, `needs_confirmation`, and optional `verified_at` cues. Under path-prefix ACL, both concepts and link counts are strictly ACL-filtered so hidden concepts never appear or shift scores. Anonymous `public-read` calls include only published knowledge concepts and readable published fallback revisions (using neutral fallback stats and `linkCount = 0`).

**First-run `getting_started` (zero-noise rule):** `getting_started` is included **only** while `!(connected_agents > 0 && total_concepts > 0)`. Once a desk has at least one registered agent actor (`kind = 'agent'`) and at least one visible non-archived knowledge concept (`type NOT IN ('Task', 'Project')`), the `getting_started` key is omitted completely so mature desks carry zero extra payload. When `connected_agents === 0`, `next_step` recommends `connect_agent` (`npx loredesk connect`); when `connected_agents > 0 && total_concepts === 0`, `next_step` recommends `import_docs` (`npx loredesk import --from markdown ./docs`). Under path-prefix ACL, `total_concepts` and `imported_docs` count only concepts readable by the caller. Anonymous `public-read` calls (`publicRead.orient()`) **never** return `getting_started`.

**Morning brief `sleep_brief` (zero-noise rule):** `sleep_brief` is included **only** when the caller has at least one ACL-visible pending `SleepProposal` (`pending_proposals > 0`). When `pending_proposals === 0`, `sleep_brief` is omitted completely so clean mornings add zero noise to agent prompts. Anonymous `public-read` calls (`publicRead.orient()`) **always** omit `sleep_brief`.

**Web UI first-run onboarding:** When signed in (local or token mode) and not dismissed (`localStorage["loredesk.onboarding.dismissed"]`), the Knowledge home view (`/`) maps `orient.getting_started` into four states:
- **Empty (`connected_agents === 0 && total_concepts === 0`):** renders the flat `.onboarding-card` checklist (live status strip + Step 1 `npx loredesk connect` + Step 2 `loredesk import` with `Markdown` / `CLAUDE.md` / `GitHub issues` command chips + manual `New concept` / `Skip to Knowledge →` footer) instead of empty placeholder cards.
- **Partial — agents connected, 0 docs (`connected_agents > 0 && total_concepts === 0`):** keeps `.onboarding-card` with Step 1 marked done (listing connected agent IDs) and Step 2 highlighted as active.
- **Partial — docs ready, 0 agents (`connected_agents === 0 && total_concepts > 0`):** shows the normal Knowledge view with a compact, dismissible `.onboarding-banner` offering copyable `npx loredesk connect`.
- **Ready / Dismissed / Read-only:** hides all onboarding chrome and renders only the standard Knowledge view.

While onboarding is active (`!readOnly && !dismissed && orient.getting_started`), the Knowledge page subscribes to `GET /api/v1/events/stream` and also refreshes `orient` every 4 seconds plus on `window` `focus` and `document` `visibilitychange` (so external CLI runs of `loredesk connect` / `loredesk import` against SQLite update the checklist and sidebar Agents list live without manual reload), tearing down all subscriptions and timers immediately once `getting_started` disappears or is dismissed. On `/tasks`, a 0-task writable desk shows a subtle one-line tip for `loredesk import --from github owner/repo`.

### `search`

The way into knowledge (while `orient` is the way into work). Lexical search over two indexes, whole words and trigrams, fused with Reciprocal Rank Fusion (`k = 60`), so inflected languages like Polish and typos still match. Title and description weigh more than body. Current-state search blends the fused RRF score with freshness, composite salience, confidence, and staleness signals (see *How weights are used* above) and returns explicit `stale`, `needs_confirmation`, and optional `verified_at` cues on each hit; `as_of` searches keep neutral base RRF ordering and omit current-state cues.

**Optional hybrid vector search (off by default).** Pure TypeScript with zero native dependencies and no separate vector database. Enable by setting `LOREDESK_EMBEDDING_API_KEY` (OpenAI-compatible `/embeddings` endpoint, default `text-embedding-3-small`), or both `LOREDESK_EMBEDDING_BASE_URL` (HTTPS, or `http://` strictly on loopback hosts for local Ollama/vLLM/LM Studio) and `LOREDESK_EMBEDDING_MODEL`, with optional `LOREDESK_EMBEDDING_DIMENSIONS` and `LOREDESK_EMBEDDING_TIMEOUT_MS`. Little-endian IEEE 754 float32 embeddings and SHA-256 `content_hash` values are stored in `concept_vectors` (`BLOB` on SQLite, `BYTEA` on PostgreSQL; deleted transactionally when concepts are deleted), kept fresh in the background after committed writes, and backfilled on demand via `loredesk embed [--force] [--limit <n>]`. When enabled, the cosine-similarity retriever enforces identical SQL filters and ACL visibility checks before scoring, joins the same RRF (`k = 60`) fusion, and fails open to lexical search on any provider error or invalid vector.

```ts
// input
{ query: string; type?: string; tags?: string[]; under?: string;
  include_drafts?: boolean; limit?: number /* default 10, max 50 */ }
// output
{ hits: { id: string; type: string; title?: string; description?: string;
          snippet: string; score: number;
          stale?: boolean; needs_confirmation?: boolean; verified_at?: string }[] }
```

### `read`

```ts
// input
{ ids: string[] /* max 20 */; with_backlinks?: boolean }
// output
{ concepts: (Concept & { url?: string })[]; missing: string[] }

type Concept = {
  id: string; type: string; title?: string; description?: string;
  resource?: string; tags: string[]; timestamp?: string;
  extra: Record<string, unknown>; body: string;
  status: "draft" | "published" | "archived";
  author?: string; version: number; updated_at: string;
  links: string[]; backlinks?: string[];
  task?: TaskFields; project?: ProjectFields;
}
```

Tasks with children include a `task.children` roll-up: `{ total, by_state, percent_done }`. For current-state reads with `with_backlinks: true`, `backlinks` are ordered by link weight descending (default `0.5`), then source `id` ascending; `as_of` backlinks are ordered by source `id` ascending. Over MCP, when a base URL is known, task concepts (`id.startsWith("tasks/")`) also include a clickable Web UI `url` (`<base>/tasks?selected=<encoded-id>`).

### `write`

Create or update a knowledge concept. Use `project_create` / `task_create` for those types.

Creating a new concept (when `id` does not exist as a live concept — free or previously deleted) whose `id` is in the `tasks/` namespace (`id === "tasks"` or starting with `"tasks/"`) via generic `write` (`PUT /api/v1/concepts/{id}`, MCP `write`, or `ChangeService.writeBatch`) is rejected with `INVALID_INPUT` (`400`, instructing the caller to use `task_create`), regardless of ACL or auth mode (including `local` mode). Updating an existing live task concept via `write` with `expected_version` remains allowed. Internal desk paths (OKF `import`, `loredesk init` templates, `revert`, `task_create`, task recurrence, and sleep `promote`/`merge`) are unaffected. Under ACL, prefix-level `none` (`NOT_FOUND`) and `read` (`FORBIDDEN`) run before the `tasks/` create check; when the `tasks/` prefix is writable, a create attempt on a D3-hidden existing task without `expected_version` returns the same `INVALID_INPUT` as a free `tasks/` id.

```ts
// input
{ id: string; type: string; body: string;
  title?: string; description?: string; resource?: string;
  tags?: string[]; extra?: Record<string, unknown>;
  status?: "draft" | "published" | "archived";
  expected_version?: number;          // omit to create; required to update
  log?: string }                      // one-line change note for log.md
// output
{ id: string; version: number; status: string; broken_links: string[] }
```

Errors: `VERSION_CONFLICT` (returns current version), `RESERVED_ID`, `INVALID_ID`, `INVALID_INPUT` (e.g. creating a new concept under `tasks/`), `NOT_FOUND` (under ACL `none`), `FORBIDDEN` (e.g. ACL `read`, or agent tried to publish or archive a published concept in draft-only mode).

### `concept_list`

List concepts with optional folder, type, and status filters (for example, listing `status: "draft"` concepts awaiting review or browsing a folder).

```ts
// input
{ under?: string; type?: string; status?: "draft" | "published" | "archived";
  include_archived?: boolean; limit?: number /* default 100, max 500 */ }
// output
{ concepts: { id: string; type: string; title?: string; description?: string;
              tags: string[]; status: "draft" | "published" | "archived";
              author?: string; version: number; updated_at: string }[] }
```

### `project_list`

List all projects with live task counts by state (finalising expired leases first).

```ts
// input
{ }
// output
{ projects: { id: string; title?: string; description?: string;
              state: "active" | "done" | "archived"; owner?: string;
              kinds: string[]; updated_at: string;
              task_counts: { open: number; claimed: number; blocked: number;
                             done: number; cancelled: number; total: number } }[] }
```

### `project_create`

```ts
// input
{ slug: string; title: string; goal: string /* Markdown body */;
  owner?: string; tags?: string[];
  kinds?: string[] }      // ordered hierarchy, default ["task"]; e.g. ["epic","story","task"]
                          // or ["area","goal","todo"] for personal life
// output
{ id: "projects/<slug>"; version: 1 }
```

### `project_roadmap`

Return a project planning roadmap with epic schedules (`explicit` vs `derived` rollup from visible descendants), progress (`percent_done`), blockers, overdue counts, timeline window, and unscheduled tasks. Supports the same planning filters as `task_list`.

```ts
// input
{ project: string;                            // projects/<slug>
  status?: "ready" | "in_progress" | "blocked_human" | "waiting" | "done"
         | "open" | "claimed" | "blocked" | "cancelled";
  assignee?: string;                          // exact actor id or prefix 'human:' | 'agent:'
  priority?: 0 | 1 | 2 | 3;
  tag?: string;
  q?: string;                                 // case-insensitive match on id, title, assignee, tags
  overdue?: boolean;
  has_due_date?: boolean;
  due_before?: string;                        // YYYY-MM-DD (inclusive)
  due_after?: string }                        // YYYY-MM-DD (inclusive)
// output
{ project_id: string; title: string; today: string;
  window: { start_date: string | null; end_date: string | null };
  summary: { total_tasks: number; scheduled_count: number; unscheduled_count: number;
             overdue_count: number; due_today_count: number; blocked_on_human_count: number };
  epics: { id: string; title: string; kind: string; state: TaskStateName;
           assignee?: string; priority: 0 | 1 | 2 | 3; tags: string[];
           percent_done: number; blocked_on_human_count: number; overdue_count: number;
           start_date?: string; due_date?: string;
           effective_start_date?: string; effective_due_date?: string;
           schedule_source: "explicit" | "derived" | "none";
           children: RoadmapItem[] }[];
  unscheduled: RoadmapItem[] }
```

ACL & `public-read` isolation: hidden, restricted, or draft-only subtasks are excluded before computing derived epic ranges (`effective_start_date` / `effective_due_date`), `window`, `summary`, `percent_done`, `overdue_count`, and `blocked_on_human_count`. `is_milestone` is `true` on items with a `due_date` and no `start_date`.

Errors: `NOT_FOUND`, `INVALID_SCHEDULE`, `INVALID_INPUT`.

### `task_list`

List tasks with optional filters (finalising expired leases first) so a human's agent or coordinator can inspect tasks beyond its own `inbox`.

```ts
// input
{ project?: string;                           // projects/<slug> or '__none__' for tasks without a project
  assignee?: string;                          // exact actor id, prefix 'human:' | 'agent:', or '__none__' for unassigned
  state?: "open" | "claimed" | "blocked" | "done" | "cancelled";
  status?: "ready" | "in_progress" | "blocked_human" | "waiting" | "done"
         | "open" | "claimed" | "blocked" | "cancelled";
  priority?: 0 | 1 | 2 | 3;
  tag?: string;
  q?: string;                                 // case-insensitive ID-first match across id, title, body, assignee, tags (max 200 chars)
  overdue?: boolean;
  has_due_date?: boolean;
  due_before?: string;                        // YYYY-MM-DD (inclusive)
  due_after?: string;                         // YYYY-MM-DD (inclusive)
  kind?: string; parent?: string; blocks?: string;
  tab?: "needs_you" | "waiting_on_agents" | "created_by_me" | "done" | "all";
  tab_actor?: string;                         // actor id for actor-relative tabs & tab_counts; defaults to authenticated caller
  include_tab_counts?: boolean;               // when true, include tab_counts computed over active filters
  limit?: number /* default 100, max 500 */;
  offset?: number /* zero-based offset, default 0; ignored when cursor is provided */;
  cursor?: string /* opaque cursor from previous next_cursor */ }
// output
{ tasks: { id: string; title?: string; body: string; state: TaskStateName;
           kind: string; assignee?: string; created_by: string;
           project?: string; parent?: string; blocks?: string;
           depends_on: string[]; priority: 0 | 1 | 2 | 3;
           start_date?: string; due?: string; due_date?: string;
           tags: string[];
           schedule?: { effective_start_date?: string; effective_due_date?: string;
                        schedule_source: "explicit" | "derived" | "none";
                        is_overdue: boolean; is_due_today: boolean; days_overdue?: number };
           ready: boolean; lease_owner?: string; lease_until?: string;
           result?: string; proposed_closure?: ProposedClosure;
           updated_at: string; children?: TaskRollup;
           latest_comment?: { seq: number; actor: string; comment: string; at: string };
           comment_count?: number;
           url?: string }[];
  total: number;
  has_more: boolean;
  next_cursor?: string;
  tab_counts?: { needs_you: number; waiting_on_agents: number; created_by_me: number; done: number; all: number } }
```

- **Search (`q`) & `__none__` filters:** `q` (max 200 chars; longer values return `400 INVALID_INPUT`) performs case-insensitive literal substring matching across task ID (normalizing an optional `tasks/` prefix), `title`, ACL-redacted `body`, `assignee`, and `tags`. When `q` is non-empty, results are ranked deterministically ID-first (`exact ID` → `ID prefix` → `ID substring` → `title` → `assignee/tag` → `body`) before existing tie-breakers and pagination slicing. `project: "__none__"` matches tasks without a project (`project_id IS NULL`) and `assignee: "__none__"` matches unassigned tasks.
- **Server-side My tasks tabs (`tab`, `tab_actor`, `include_tab_counts`):** optional parameters filter the task list to a My tasks tab **before** pagination so `total`, `has_more`, `next_cursor`, `offset`, and `cursor` describe that tab's own slice:
  - `needs_you`: `assignee === tab_actor` and active state (`open`, `claimed`, or `blocked`, including tasks with pending `proposed_closure`); ignores any `assignee` query filter (mirroring the Web UI rule).
  - `waiting_on_agents`: `created_by === tab_actor`, `assignee` starts with `agent:`, and active state (`open`, `claimed`, or `blocked`).
  - `created_by_me`: `created_by === tab_actor` (any state).
  - `done`: finished state (`done` or `cancelled`).
  - `all`: all tasks matching the active filters.
  - `tab_actor`: defaults to the authenticated REST principal actor or MCP caller actor when omitted. Calling an actor-relative tab (`needs_you`, `waiting_on_agents`, `created_by_me`) or `include_tab_counts: true` without `tab_actor` when no caller actor is known (e.g. anonymous `public-read` or direct core call without caller actor) fails with `INVALID_INPUT` (`400`); invalid `tab` values also fail with `INVALID_INPUT` (`400`), and malformed `tab_actor` fails with `INVALID_ID` (`400`).
  - `include_tab_counts: true`: adds `tab_counts: { needs_you, waiting_on_agents, created_by_me, done, all }` computed over all ACL/public-read-visible tasks matching the active filters (`project`, `q`, `status`, `state`, `priority`, `tag`, `overdue`, due date range, `kind`, `parent`, `blocks`, `has_proposal`, plus `assignee` for all counts except `needs_you`, which ignores `assignee`). When omitted or `false`, `tab_counts` is omitted from the response so existing callers see the exact same shape.
- **Clickable MCP task `url`:** Over MCP, when a Web UI base URL is known (HTTP `/mcp` resolves from configured `uiBaseUrl` → `publicUrl` → request origin honoring `X-Forwarded-Proto`/`X-Forwarded-Host` when `trustProxy` is enabled; embedded stdio resolves from `uiBaseUrl` → `LOREDESK_PUBLIC_URL` → `LOREDESK_URL` and omits `url` when unset so unreachable URLs are never fabricated), `task_list` items, `task_create`, `task_claim`, `task_update`, `task_handoff`, `task_propose_done` (alongside legacy `ui_url`), and `read` (for `tasks/*`) include `url: "<base>/tasks?selected=<encodeURIComponent(id)>"`.
- **Pagination:** ACL checks and all query filters run before slicing, so `total` always reflects the exact count of matching ACL-visible tasks (never capped at 500). Pass `offset` or the opaque `cursor` returned in `next_cursor` (when `has_more` is `true`; `cursor` takes precedence over `offset`). Malformed cursors fail with `INVALID_INPUT` (`400`).
- **Single-task read (REST):** `GET /api/v1/tasks/{id}` (accepting `tasks/t-xxxxxx` or `t-xxxxxx`) returns a single hydrated `TaskListItem` with the same ACL/redaction, derived schedule, children rollup, dependencies, comment metadata, and `proposed_closure` (stripped for anonymous `public-read`), or `404 NOT_FOUND` if missing/hidden.

**Task schedules (`start_date` / `due_date`) & rollup:**
- Both `start_date` and `due_date` are strict ISO calendar dates (`YYYY-MM-DD`, validated against real calendar dates). When both are set, `start_date <= due_date` is enforced (`400 INVALID_SCHEDULE` otherwise).
- Backward compatibility with `due`: setting `due_date` stores `due_date` and keeps `due` in sync (`due = due_date`); setting `due` (date-only or ISO timestamp) derives `due_date = YYYY-MM-DD` when valid. Providing both `due` and `due_date` with mismatched calendar dates fails with `INVALID_SCHEDULE`.
- Overdue & due-today: evaluated against `today` in the desk timezone (`desk.timezone`, UTC fallback). `done` and `cancelled` tasks are never overdue or due today; `days_overdue` is present (`> 0`) only when `is_overdue` is `true`.
- Derived rollup: when a parent task/epic has no own `start_date`/`due_date` and at least one **ACL-visible** descendant has dates, `schedule.schedule_source` is `"derived"` with `effective_start_date = min(descendant dates)` and `effective_due_date = max(descendant dates)`. Own dates always take precedence (`schedule_source: "explicit"`).

### `task_create`

```ts
// input
{ id?: string;                            // optional explicit id (e.g. 'E02-S04' -> 'tasks/e02-s04')
  on_conflict?: "error" | "skip";         // default 'error' (ALREADY_EXISTS); 'skip' preserves existing task without writing
  title: string; body: string;            // what needs doing, with links to context
  assignee?: string;                      // 'agent:*' | 'human:*' | omitted = anyone
  project?: string;
  kind?: string;                          // must be one of the project's kinds
  parent?: string;                        // epic/story above; its kind must rank higher
  depends_on?: string[];                  // must be done before this one is ready
  blocks?: string;                        // my task that waits for this one
  refs?: { type: string; url?: string; name?: string }[];  // PR, branch, commit, doc…
  priority?: 0 | 1 | 2 | 3;
  sort_order?: number | null;             // optional explicit signed 32-bit integer rank (-2147483648..2147483647; lower sorts first)
  start_date?: string;                    // ISO calendar date YYYY-MM-DD
  due?: string;                           // ISO 8601 date or timestamp (legacy alias)
  due_date?: string;                      // ISO calendar date YYYY-MM-DD (synced with due)
  tags?: string[];
  remind_at?: string;                     // ISO 8601 date (00:00 UTC) or timestamp
  recur?: string }                        // RRULE subset; requires valid due or remind_at
// output
{ id: string; state: TaskStateName; ready: boolean; blocked_parent?: string; created?: boolean; skipped?: boolean; url?: string }
```

Errors: `ALREADY_EXISTS`, `INVALID_ID`, `RESERVED_ID`, `INVALID_INPUT`, `INVALID_KIND`, `INVALID_SCHEDULE`, `CYCLE_DETECTED`, `NOT_FOUND`, `FORBIDDEN`.

**Hierarchy vs dependencies vs blocking** – three different relations, on purpose:

| Relation | Meaning | Effect |
|---|---|---|
| `parent` | structure: this story belongs to that epic | progress rolls up on `read` (`task.children`); an `open` parent auto-completes (`task.done` with `auto: true`) when all children are done or cancelled. A `claimed` parent with a live lease stays `claimed` so the lease holder can finish it with a `result`; explicitly releasing or reassigning it leaves it `open` so another actor can claim and finish it with a `result`, while lease expiry (finalised on writes or current-state reads through `ChangeService`) and unblocking a `blocked` parent auto-complete it if all children are already finished. Attaching a child to a `done` parent via `task_create` or `task_update` is allowed: when the child is unfinished (`open`, `claimed`, or `blocked`), the `done` parent and its chain of `done` ancestors auto-reopen to `open` (`task.reopened` with `{ title, auto: true, by: <child id> }`, clearing stale `result`) and auto-complete again once all children finish; reparenting a finished (`done`/`cancelled`) child to a `done` parent leaves the parent `done`. Attaching to a `cancelled` parent is rejected with `INVALID_TRANSITION`. Under ACL, lifecycle cascades (auto-complete, ancestor reopen, unblock) only mutate related tasks the caller has `write` access to and stop/skip read-only or hidden targets without modifying them |
| `depends_on` | order: do X before Y | Y is not `ready` and never returned by `task_claim` until X is done, cancelled or removed (emits `task.ready`) |
| `blocks` | someone waits for this answer | the waiting task goes to `blocked` and returns to `open` when every task blocking it is done or cancelled |

### `task_claim`

```ts
// input
{ id?: string;                 // omit = next best READY task for me (assignee me or anyone)
  project?: string;            // limit the queue to one project
  kind?: string;               // e.g. only "task", never pick up whole epics
  lease_seconds?: number }     // default 900, max 7200
// output
{ task: Concept & { task: TaskFields };
  context: Concept[];          // up to 10 concepts linked from the task body, ordered by link weight desc then link order
  scratch: Record<string, unknown>;  // task-scoped notes, e.g. state saved before blocking
  url?: string }
```

Errors: `LEASE_HELD`, `NOT_ASSIGNED_TO_YOU`, `NOTHING_TO_CLAIM`, `NOT_READY` (explicit id with unfinished dependencies).

### `task_update`

```ts
// input
{ id: string;
  state?: "open" | "done" | "cancelled";   // 'open' = release a claimed task or reopen a done task
  result?: string;                         // required when state = done
  comment?: string;
  reassign?: string;
  parent?: string | null;
  depends_on_add?: string[]; depends_on_remove?: string[];
  refs_add?: { type: string; url?: string; name?: string }[];
  extend_lease_seconds?: number;
  start_date?: string | null;              // ISO calendar date YYYY-MM-DD, or null to clear
  due_date?: string | null;                // ISO calendar date YYYY-MM-DD (synced with due), or null to clear
  priority?: 0 | 1 | 2 | 3;
  sort_order?: number | null;              // explicit signed 32-bit integer ordering rank (-2147483648..2147483647; lower sorts first), or null to clear
  tags_add?: string[]; tags_remove?: string[];
  remind_at?: string | null;               // ISO 8601 date (00:00 UTC) or timestamp, or null to clear
  recur?: string | null;                   // RRULE subset (requires valid due or remind_at), or null to turn off
  on_behalf_of?: string }                  // human actor id ('human:<slug>') when acting on behalf of the assigned human
// output
{ id: string; state: string; unblocked_parent?: string; url?: string }
```

Transitioning to `done` normally requires the task to be `claimed` (`open` parents still auto-complete when all their children finish; a `claimed` parent with a live lease stays `claimed` until the lease holder finishes it, explicitly releases or reassigns it back to `open`, or its lease expires and triggers auto-completion). Passing `state: "open"` releases a `claimed` task (`task.released`) or reopens a `done` task (`task.reopened`), while `open`, `blocked`, and `cancelled` tasks reject `state: "open"` with `INVALID_TRANSITION` (`cancelled` is strictly terminal). Reopening a `done` task clears its stored `result` and any `proposed_closure` while keeping `assignee` and other fields, emits `task.reopened` (`{ title }`, plus `on_behalf_of` when set), and cascade-reopens its chain of `done` ancestors (stopping at the first ancestor that is not `done`, never reopening `cancelled` tasks, each with `task.reopened` `{ title, auto: true, by: <id> }` in the same transaction); an explicitly reopened parent whose children are all finished stays `open` until a later child completion or move triggers auto-completion again. Reparenting an unfinished (`open`/`claimed`/`blocked`) child to a `done` parent auto-reopens that parent and its `done` ancestors in the same transaction (when reopening and reparenting in the same call, the reopen cascade runs on the new parent only, while the old parent still runs auto-completion if applicable); reparenting a finished (`done`/`cancelled`) child to a `done` parent leaves the parent `done`, and attaching to a `cancelled` parent is rejected with `INVALID_TRANSITION`. When `on_behalf_of` is provided, it must be a valid `human:<slug>` actor id (`INVALID_INPUT` otherwise), ACL enforcement and the recorded change author still use the calling actor (never bypassing ACL or forging the audit author), the task must be assigned to `on_behalf_of` (`NOT_ASSIGNED_TO_YOU` for unassigned tasks or tasks assigned to another actor), any live lease must belong to the caller or `on_behalf_of` (`LEASE_HELD` otherwise), direct `open -> done` completion is allowed with a required non-empty `result` (`INVALID_TRANSITION` if missing/blank or if the task is `blocked`, `done`, or `cancelled`), and `on_behalf_of` is recorded on emitted task event payloads (`task.done`, `task.cancelled`, `task.released`, `task.reopened`, `task.assigned`, `task.commented`). Cancellation is allowed from `open`, `claimed`, or `blocked`, but a task assigned to another actor cannot be marked `done`, `cancelled`, reassigned, or have `remind_at`/`recur` edited (`NOT_ASSIGNED_TO_YOU`). Reassignment and `remind_at`/`recur` edits are allowed by the current assignee or by any actor on an unassigned task, are rejected on `done`/`cancelled` tasks (`INVALID_TRANSITION`) and while another actor holds a live lease (`LEASE_HELD`), and reassignment releases the caller's own live lease back to `open` when reassigning a claimed task to another actor. Schedule dates (`start_date` and `due_date`), `priority`, `tags_add`, and `tags_remove` can be updated via `task_update`; setting `due_date` updates `due` and resets `task_time:due:<id>`, passing `null` clears the date (clearing `due_date` on a recurring task without `remind_at` fails with `INVALID_INPUT`), and `start_date > due_date` fails with `INVALID_SCHEDULE`. Raw `due` cannot be changed via `task_update` (passing `due` to MCP `task_update` or `PATCH /api/v1/tasks/{id}` fails with `INVALID_INPUT`). Changing `remind_at` clears `task_time:remind:<id>` in the same transaction so the reminder fires again when the new time is reached (or on the next scheduler tick if already in the past).

Errors: `INVALID_INPUT`, `INVALID_SCHEDULE`, `INVALID_TRANSITION`, `LEASE_HELD`, `NOT_ASSIGNED_TO_YOU`, `INVALID_KIND`, `CYCLE_DETECTED`, `NOT_FOUND`.

### `agent_coordination`

Return the multi-agent coordination snapshot: active/blocked/stale/idle agents, claimed tasks with inactivity duration and lease expiry detection, stale claims, and cycle-safe multi-hop `waiting_on` dependency chains covering both `blocks` and `depends_on` edges. Strictly enforces caller ACL visibility (and `public-read` redaction for anonymous callers).

```ts
// input
{ stale_after_hours?: number /* default 2, clamped 0.5..168 */;
  project?: string /* optional project slug or 'projects/<slug>' */ }
// output
{ generated_at: string; stale_after_hours: number;
  summary: { active_agents: number; total_agents: number; claimed_tasks: number;
             waiting_chains: number; stale_claims: number };
  agents: { actor_id: string; display_name: string;
            status: "working" | "blocked" | "stale" | "idle";
            last_activity_at: string | null; last_event_kind: string | null;
            last_event_summary: string | null;
            claimed_tasks: ClaimedTaskSnapshot[]; waiting_on_count: number }[];
  stale_claims: ClaimedTaskSnapshot[];
  waiting_chains: { chain_id: string; root_blocker_id: string;
                    root_owner: string | null;
                    root_owner_kind: "human" | "agent" | "unassigned";
                    total_blocked_tasks: number; oldest_wait_seconds: number;
                    has_cycle: boolean; nodes: WaitingChainNode[] }[] }
```

A claimed task is marked `is_stale: true` when either `inactivity_seconds >= stale_after_hours * 3600` (`stale_reason: "inactivity"`) or `lease_until !== null && now > lease_until` (`stale_reason: "lease_expired"`). Agent status precedence is `stale > blocked > working > idle`.

### `task_handoff`

Atomically reassign a task lease to another actor or release it back to the open queue inside a single DB transaction (`BEGIN IMMEDIATE` on SQLite, `SELECT ... FOR UPDATE` on PostgreSQL) with optimistic concurrency guards and zero double-claim window. Unavailable to anonymous `public-read` callers (`PUBLIC_READ_ONLY`).

```ts
// input
{ id: string;
  action: "reassign" | "release";
  to_actor?: string | null;             // required for 'reassign'; null on 'release' clears assignee
  expected_lease_owner?: string | null; // optimistic concurrency guard
  expected_version?: number;            // optional concept version guard
  note?: string;                        // optional handoff context appended as task.commented
  lease_seconds?: number }              // default 900, max 7200
// output
{ id: string; action: "reassign" | "release"; state: TaskStateName;
  previous_lease_owner: string | null; lease_owner: string | null;
  lease_until: string | null; assignee: string | null;
  version: number; updated_at: string; url?: string }
```

- `action: "reassign"` atomically sets `lease_owner = to_actor`, `assignee = to_actor`, `lease_until = now + lease_seconds`, `state = "claimed"`, increments concept version, appends optional `note` as `task.commented`, and emits `task.handed_off` (`{ title, from_actor, to_actor, by, note? }`).
- `action: "release"` atomically clears `lease_owner = null`, `lease_until = null`, sets `state = "open"` (clearing `assignee` when `to_actor === null`), increments concept version, appends optional `note` as `task.commented`, and emits `task.released` (`{ title, previous_owner, by, reason? }`).

Errors: `HANDOFF_CONFLICT` (`409`, with details `{ id, current_lease_owner, current_state, current_version, updated_at }` when `expected_lease_owner` or `expected_version` does not match), `INVALID_ARGUMENT` (`400`), `INVALID_TRANSITION` (`409`, e.g. `done` or `cancelled`), `FORBIDDEN` (`403`), `PUBLIC_READ_ONLY` (`403`), `NOT_FOUND` (`404`).

### `task_propose_done`

Propose closing a task assigned to a `human:*` actor without changing its state or lease. Keeps `task_update(state: "done")` strictly fail-closed (`NOT_ASSIGNED_TO_YOU`) for `agent:*` callers without `on_behalf_of`, while letting agents submit a proposed resolution for 1-click Web UI or CLI approval by the human. Unavailable to anonymous `public-read` callers (`PUBLIC_READ_ONLY`).

```ts
// input
{ id: string;                           // must be assigned to a human:* actor
  result: string;                       // non-empty proposed completion outcome
  comment?: string }                    // optional context note for the human reviewer
// output
{ id: string;
  state: TaskStateName;                 // unchanged (open | claimed | blocked)
  proposed_closure: {
    result: string;
    comment?: string;
    proposed_by: string;
    proposed_at: string;
  };
  version: number;
  cli_hint: string;                     // e.g. "loredesk task approve tasks/t-xxxxxx"
  ui_url: string;                       // e.g. "http://127.0.0.1:4747/tasks?selected=tasks/t-xxxxxx"
  url?: string }                        // e.g. "http://127.0.0.1:4747/tasks?selected=tasks%2Ft-xxxxxx" (omitted when base URL is unknown)
```

- Stores `task.proposed_closure` on a new concept revision without changing `state` or any live lease, and emits `task.done_proposed` (`{ title, proposed_by, assignee, result, comment? }`).
- Humans approve via `POST /api/v1/tasks/{id}/approve-closure` (or `loredesk task approve <id>`), dismiss via `POST /api/v1/tasks/{id}/dismiss-closure` (or `loredesk task dismiss <id>`), or directly complete open/claimed tasks via `POST /api/v1/tasks/{id}/done` (or `loredesk task done <id>`). All three human-only endpoints fail closed with `403 NOT_ASSIGNED_TO_YOU` for `agent:*` actors and `401 UNAUTHORIZED` for unverified `human:*` callers (requiring a valid human Bearer token or local Web UI `loredesk_local_session` browser cookie).

Errors: `INVALID_INPUT` (`400`, empty `result` or task not assigned to `human:*`), `INVALID_TRANSITION` (`409`, task already `done` or `cancelled`), `FORBIDDEN` (`403`), `PUBLIC_READ_ONLY` (`403`), `NOT_FOUND` (`404`).

### `task_reorder`

Atomically assign sequential integer `sort_order` values (`start + index`, default `start = 0`) to an ordered list of tasks or epics inside a single `ChangeService` transaction. Unavailable to anonymous `public-read` callers (`PUBLIC_READ_ONLY`).

```ts
// input
{ task_ids: string[];                   // non-empty list of unique task ids (accepts 'tasks/t-xxxxxx' or 't-xxxxxx')
  start?: number }                      // optional starting signed 32-bit integer sort_order (-2147483648..2147483647, default 0)
// output
{ reordered: {
    id: string;
    sort_order: number;
    version: number;
  }[] }
```

- **Ordering semantics:** `task_list` and `project_roadmap` return `sort_order: number | null` on every task/roadmap node and sort by `sort_order IS NULL ASC, sort_order ASC, priority ASC, due_at IS NULL ASC, due_at ASC, updated_at DESC, id ASC` (explicitly ordered items appear first in ascending `sort_order`, followed by unordered items in existing default order). `task_claim` queue selection keeps `priority`, `due_at`, and `assignee` precedence first and uses `sort_order IS NULL, sort_order` as a tie-breaker before `created_at`.
- **Atomicity & versioning:** verifies every task exists (as a `Task` concept) and the caller has write ACL access before updating any row; if any task is missing or denied, the entire transaction rolls back cleanly. Only tasks whose `sort_order` actually changed receive a new revision and emit `task.reordered` (`{ title, sort_order }`), preserving live leases and all other fields.

Errors: `INVALID_INPUT` (`400`, empty `task_ids`, duplicate task ids, or invalid/out-of-range int32 `start` / `start + task_ids.length - 1`), `FORBIDDEN` (`403`), `PUBLIC_READ_ONLY` (`403`), `NOT_FOUND` (`404`).

### `inbox`

How a persistent agent wakes up and knows what changed since last time.

```ts
// input
{ since?: number /* cursor from orient or previous inbox */; limit?: number }
// output
{ events: {
    seq: number; at: string; kind: EventKind; concept_id: string;
    actor: string; summary: string }[];
  next_cursor: number }
```

You get events for: tasks assigned to you, tasks you hold by a live lease (including events that occurred while you held the lease, even if read after it ends), tasks you created, tasks you blocked on, and comments on any of these. Actors with the `sleeper` role also get `sleep.due`.

### `scratch`

Private short-term memory. Not OKF, not versioned, invisible to other agents. By default the sleeper never reads scratch either; only when the desk host enables `--sleep-reads-scratch` (`LOREDESK_SLEEP_READS_SCRATCH=1`) does `sleep_begin` include non-expired `agent:*` (`agent` and `task` scope) entries as `scratch_candidates` for opt-in `promote` into new `draft` concepts. `human:*` scratch is never included, and promotion never modifies or deletes the underlying scratch entry.

- `agent` scope (default): notes for yourself, expire after 7 days unless you set `ttl`.
- `task` scope (pass `task`): working state that comes back in `task_claim` and remains after the task is marked `done` or `cancelled`, for as long as the task exists (no TTL). Save it before you block on a human, get it back when you resume.

```ts
// input
{ op: "get" | "set" | "list" | "delete";
  key?: string;                 // required for get/set/delete
  value?: unknown;              // JSON, required for set
  ttl?: string;                 // e.g. "2d", "12h"; agent scope only
  task?: string }               // switch to task scope
// output
{ key?: string; value?: unknown; expires_at?: string;
  keys?: { key: string; updated_at: string; expires_at?: string }[];   // for list
  usage: { bytes: number; keys: number; max_bytes: number; max_keys: number } }
```

Errors: `SCRATCH_QUOTA` (default 1 MB and 500 keys per agent), `NOT_FOUND`, `INVALID_ID`, `INVALID_ARGUMENT` (invalid or overflowing `ttl`, `ttl` in task scope, missing or non-JSON-serialisable `value`). A `set` value whose serialized JSON form alone exceeds the byte quota is rejected with `SCRATCH_QUOTA` before `JSON.stringify` materializes it, so oversized strings, arrays, or deeply nested values cannot spike memory or CPU.

### `history`

List revision history of one concept, newest first. Metadata-only sleep ops (`salience`, `link`, `describe_section`) create no concept revision, so they do not appear in a concept's `history` (and anonymous `public-read` may also hide sleep changes that touch only salience, links, or sections from `changes` and `orient`).

```ts
// input
{ id: string }
// output
{ id: string;
  revisions: { version: number; change: string; at: string; actor?: string;
               kind: string; message?: string; deleted: boolean;
               status?: "draft" | "published" | "archived"; title?: string;
               additions?: number; deletions?: number; verified_by?: string }[] }
```

Errors: `NOT_FOUND`.

### `diff`

Frontmatter field changes and a unified Markdown body diff between two versions of a concept.

```ts
// input
{ id: string; from: number; to: number }
// output
{ id: string; from: number; to: number;
  frontmatter: { field: string; from?: unknown; to?: unknown }[];
  patch: string }
```

Errors: `NOT_FOUND`.

### `changes`

List recorded desk changes newest-first with optional filters and cursor pagination.

```ts
// input
{ actor?: string; kind?: "write" | "import" | "revert" | "sleep" | "task";
  before?: string /* change id 'c-<n>' or positive integer */;
  limit?: number /* default 50, max 200 */ }
// output
{ changes: { id: string; at: string; actor?: string;
             kind: "write" | "import" | "revert" | "sleep" | "task";
             message?: string; reverts?: string;
             concepts?: { id: string; version: number }[] }[];
  next_cursor?: string }
```

Errors: `INVALID_ID`.

### `revert`

Undo a whole change (`c-<n>`) or restore a single concept version (`<concept-id>@<version>`) as a new revert change. Nothing is lost from history.

```ts
// input
{ target: string /* 'c-<n>' or '<concept-id>@<version>' */; log?: string;
  expected_version?: number /* optional optimistic concurrency check for '<concept-id>@<version>' */ }
// output
{ change?: string;
  reverted: { id: string; version: number; deleted: boolean }[];
  overwritten: string[] }
```

Errors: `INVALID_ID`, `NOT_FOUND`, `CONFLICT` (when `expected_version` does not match the concept's current latest version), `INVALID_INPUT` (reverting `c-<n>` when a touched concept has `min_v > 1` and its predecessor revision `< min_v` was squashed by history retention; reverting to a specific retained version via `<concept-id>@<version>` remains possible), `FORBIDDEN` (agent tried to restore a `published` revision via `c-<n>` or `<concept-id>@<version>` in `--agent-writes draft` mode).

### `tag`

Create an immutable named tag pointing at the latest change for `as_of` time travel.

```ts
// input
{ name: string }
// output
{ name: string; change: string }
```

Errors: `INVALID_ID` (invalid format or duplicate tag name), `NOT_FOUND` (no changes recorded yet).

### `events`

List recorded desk events newest-first (for example, reading `task.commented` events on a task before deciding). Logged-in (authenticated) non-sleeper actors can see `sleep.due` (and other `sleep.*`) events in `/api/v1/events` and the `events` tool, while anonymous `public-read` excludes all `sleep.*` events.

```ts
// input
{ concept_id?: string; kind?: string; limit?: number /* default 50, max 200 */ }
// output
{ events: { seq: number; at: string; actor?: string; kind: string;
            concept_id?: string; payload: Record<string, unknown> }[] }
```

### `actors`

List registered actors and inspect visible path-prefix ACL rules. Never exposes plaintext tokens or token hashes (reports only `has_token: boolean`). For authenticated `agent:*` callers, `acl` contains only the caller's own rules; for `human:*` callers, `acl` contains all rules on the desk. For anonymous `public-read` callers, actors are redacted to `{ id, name }` and `acl` is omitted.

```ts
// input
{ }
// output
{ actors: { id: string; kind: "agent" | "human"; name: string;
            has_token: boolean; created_at: string }[];
  acl?: { actor: string; prefix: string; access: "none" | "read" | "write" }[] }
```

### `export`

Export the desk as an OKF bundle (`.tar.gz` archive, base64-encoded) without writing to the host disk. Produces the exact same bundle as `GET /api/v1/export`, with the same auth and permissions. Drafts are excluded unless `include_drafts: true`.

```ts
// input
{ as_of?: string; include_drafts?: boolean /* default false */ }
// output
{
  filename: "loredesk-export.tar.gz",
  content_type: "application/gzip",
  encoding: "base64",
  data: string // base64-encoded .tar.gz bytes
}
```

### `okf_import`

Atomically import an OKF bundle (projects, tasks with explicit IDs/hierarchy/dependencies/refs, and knowledge concepts) in a single transaction over MCP. Enforces strict relative POSIX paths, DoS caps (max 500 files, 1 MiB per file, 10 MiB total), ACL write permissions, `mcp:write` OAuth scope, and denies anonymous `public-read` callers (`PUBLIC_READ_ONLY`).

```ts
// input
{
  files: { path: string; content: string }[];       // min 1, max 500 files
  conflict_policy?: "skip_existing" | "overwrite";  // default 'skip_existing' (protects closed tasks/results)
  dry_run?: boolean;                                // default false; previews without writing
  prefix?: string;                                  // optional path prefix
  log?: string;                                     // optional change log message
}
// output
ImportResult
```

Errors: `INVALID_INPUT`, `PAYLOAD_TOO_LARGE`, `FORBIDDEN`, `PUBLIC_READ_ONLY`, `INVALID_ID`.

### `sleep_review`

Review and decide Morning Brief sleep consolidation proposals (`SleepProposal` draft concepts created by `loredesk-sleeper` or `sleep_apply`). Every action shares the exact same state as the `/sleep` Web UI and `/api/v1/sleep/*` REST endpoints so humans can triage proposals entirely through their agent without opening the browser. Unavailable to anonymous `public-read` callers (`PUBLIC_READ_ONLY`).

```ts
// input
{
  action: "list" | "approve" | "reject" | "approve_safe" | "revert";
  // for action = "list"
  status?: "pending" | "all";          // default "pending"
  kind?: "merge" | "conflict" | "promote" | "stale" | "link" | "rewrite" | "archive" | "dedupe" | "contradiction";
  limit?: number;                      // default 50, range 1..200
  // for action = "approve" | "reject" | "revert"
  proposal_id?: string;
  // for action = "approve"
  edited_body?: string;
  edited_title?: string;
  note?: string;
  // for action = "reject"
  reason?: string;
  // for action = "approve_safe"
  proposal_ids?: string[];
  // for action = "revert"
  log?: string;
}
```

**Proposal normalization, safety invariants, and atomicity:**
- **Kind normalization:** `SleepProposeOp` kinds `"dedupe"` and `"contradiction"` normalize to `"merge"` and `"conflict"`; `"merge"`, `"conflict"`, `"promote"`, `"stale"`, `"link"`, `"rewrite"`, and `"archive"` are all supported directly (and `"dedupe"` / `"contradiction"` are accepted as kind filter aliases).
- **Dynamic protection & safety:** `human_protected` is computed dynamically from live target state (`true` if any target concept has `contentAuthorOf(tx, id)` starting with `"human:"` OR `resolveVerifiedAt(...) !== undefined`). `safe` is `true` **only** when the normalized kind is in `["promote", "stale", "link"]` AND `human_protected === false`. `"merge"`, `"conflict"`, `"rewrite"`, and `"archive"` are always `safe: false`.
- **`approve`:** enforces ACL read/write on the proposal and all targets (hidden target → `NOT_FOUND`, read-only → `FORBIDDEN`), rejects non-pending proposals (`INVALID_TRANSITION`), applies target mutations (`merge` updates `merge_into`, rewires inbound links, archives `merge_from` with `superseded_by`; `stale` adds `"stale"` tag + `extra.stale = true`; `promote` creates/updates target; `link` adds link; `rewrite`/`conflict` updates target; `archive` sets status `"archived"`) and marks the proposal `"approved"` with `decision_change_id` **atomically** in one `ChangeService` transaction, and emits `sleep.proposal.approved`.
- **`reject`:** leaves all target concepts untouched, updates only the `SleepProposal` concept (`status: "rejected"`, optional `reject_reason`), and emits `sleep.proposal.rejected`.
- **`approve_safe`:** **never** approves any proposal with `human_protected === true` or `kind === "conflict"` (even if explicitly listed in `proposal_ids`), and in MCP always requires `safe === true`; returns `{ approved, skipped }`.
- **`revert`:** verifies `status === "approved"` and `decision_change_id`, calls `ChangeService.revert(actor, decision_change_id)` to atomically restore all target concepts to their exact pre-approval state, marks the proposal `"reverted"` (with `reverted_at`, `reverted_by`, `revert_change_id`), and emits `sleep.proposal.reverted`.
- **Proposal integrity (#016):** `SleepProposal` concepts and their `extra.proposal` lifecycle metadata belong to the sleep pipeline. A concept counts as a proposal only when its id is recorded in the server-side `sleep_proposal_origins` table (`025_sleep_proposal_origins.sql`), which is filled when a sleep transaction (or an admin/local bundle `import`) creates a `SleepProposal` and backfilled on upgrade for existing proposals whose earliest retained revision came from a `sleep` or `import` change. Regular `write` calls (MCP `write_concept`, REST `PUT`/`PATCH /api/v1/concepts/...`, CLI) that create a `SleepProposal`, turn another concept into one, or modify or delete an existing one fail with `FORBIDDEN`; recreating an id previously used by a proposal through a regular write is also `FORBIDDEN`. Forged proposals stored before the upgrade are never listed, counted, approved, rejected, or reverted (`NOT_FOUND` on direct actions).
- **Merge write ACL (#016):** approving a `merge` proposal also requires write access to every other concept whose inbound links the merge rewrites. If any such concept is read-only for the caller the approval fails with `FORBIDDEN`; if it is hidden it fails with `NOT_FOUND`. The check runs inside the approval transaction, so a failure leaves no partial mutations.
- **Reviewers and draft-only mode (#010):** both `human:*` and `agent:*` actors may review proposals (humans may triage through their agent). However, when the desk runs with `--agent-writes draft`, an `agent:*` caller cannot `approve` (including `approve_safe`) a proposal whose approval would publish content or modify published content: publishing or creating a published concept (`promote`), or modifying, archiving, or rewriting links in a published concept, fails with `FORBIDDEN` before any mutation. Approvals that only touch draft concepts remain allowed for agents, and `human:*` approvals are unaffected.
- **Evidence links and CSP (#003):** `evidence[].href` values are accepted only when they are `http:`, `https:`, or `mailto:` URLs, `#` fragments, or root-relative paths starting with a single `/` (never `//`). Other schemes (`javascript:`, `data:`, `vbscript:`, ...) and values containing whitespace or ASCII control characters are dropped when proposals are read, and the Web UI `Link` component renders any unsafe target as plain text. HTML responses of the Web UI (including the SPA fallback) are served with `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`.
- **ACL isolation:** proposals whose concept or any target concept is unreadable under the caller's path-prefix ACL are never listed, counted, or disclosed (`NOT_FOUND`).

### Sleeper tools

Exposed only to actors with the `sleeper` role persisted in `actor_roles` on the desk host via the desk-host CLI (`loredesk actor role grant <actor> sleeper`, `loredesk actor role revoke <actor> sleeper`, `loredesk actor role list [<actor>]`, or `--role sleeper` on `loredesk actor add` / `loredesk connect`). Role management is never exposed over REST or MCP.

In MCP (`tools/list` over Streamable HTTP `/mcp` and stdio, including stdio proxy mode), the three sleeper tools (`sleep_begin`, `sleep_apply`, `sleep_end`) appear only when the calling actor holds the `sleeper` role. Non-sleeper actors see only the 28 standard tools and receive `NOT_SLEEPER` (`403`) if they invoke a sleeper tool directly; anonymous `public-read` callers never see sleeper tools and receive `PUBLIC_READ_ONLY` (`403`).

#### `sleep_begin`

```ts
// input
{ lease_seconds?: number /* default 1800, range 60..86400 */;
  max_candidates?: number /* per kind, default 25, range 1..200 */ }
// output
{ sleep_id: number;
  since_change: string;                   // 'c-0' or last committed sleep's head_change, e.g. 'c-180'
  packet: {
    changed: CandidateRef[];
    near_duplicates: { a: string; b: string; a_draft: boolean; b_draft: boolean; similarity: number }[];
    orphans: CandidateRef[];
    broken_links: { src: string; dst: string; src_draft: boolean }[];
    hot: CandidateRef[]; stale: CandidateRef[]; cold: CandidateRef[];
    scratch_candidates?: ScratchCandidate[]; // present only when reads_scratch = 1
  };
  limits: { max_ops: number; protect: "human" | "none" };
  reads_scratch: boolean }

type CandidateRef = { id: string; type: string; title?: string; draft: boolean; salience: number;
                      reads_since_sleep: number; updated_at: string }
type ScratchCandidate = { ref: string; actor: string; scope: "agent" | "task"; task_id?: string;
                          key: string; value: string; value_chars: number; updated_at: string }
```

Semantics:

- Runs in one storage transaction (after flushing any buffered read counters). Does not open a `changes` row, does not reset `concept_stats.reads_since_sleep` (resets happen on commit), and emits `sleep.aborted` only when lazily aborting a previously expired sleep.
- **Lease expiry & concurrency:** lazily marks any `running` sleep whose `lease_until <= now` as `aborted` (`ended_at = now`) and emits `sleep.aborted` (the background scheduler also performs this exact cleanup actively on every tick). If any `running` sleep remains (by any actor), fails with `SLEEP_RUNNING` (`409`).
- **Change window & `NOTHING_TO_DO`:** `since_change` is the `head_change` of the last `committed` sleep, or `0` (`c-0`) if none; `head_change` is the current `MAX(changes.id)`. When `reads_scratch = 0` (default), fails with `NOTHING_TO_DO` (`409`) if there is no change with `id` in `(since_change, head_change]` whose `kind <> 'sleep'` (and never reads `scratch`). When `reads_scratch = 1`, pending unpromoted non-expired `agent:*` scratch candidates also count as work so a sleep can promote them even without new concept changes.
- **Limits & per-sleep config:** configured via `--sleep-max-ops` (default `200`), `--sleep-protect human|none` (default `"human"`), and `--sleep-reads-scratch` (default off) and recorded on the `sleeps` row (`max_ops`, `protect`, `reads_scratch`) when the sleep begins so the cycle's behaviour is fixed for its duration; `sleep_begin` returns `limits` and `reads_scratch` from the `sleeps` row. Whether the desk is in draft-only mode (`--agent-writes draft`) is also captured once at `sleep_begin` (stored internally in `sleeps.packet` and omitted from the packet returned to callers) so `sleep_apply` and `sleep_end` keep that mode even across restarts with a different `--agent-writes` setting (falling back to the current desk setting if absent). Beginning a sleep also consumes any pending `sleep.due` marker.
- **Draft visibility in the packet:** draft concepts stay in the dream packet so the sleeper can see them, and every packet entry carries an explicit draft flag (`CandidateRef.draft`, `near_duplicates[].a_draft` / `b_draft`, `broken_links[].src_draft`). Drafts are read-only during sleep (someone's work in progress); the sleep may at most mention them in the dream journal.
- **Path-prefix ACL:** the `sleeper` role and restrictive (`none`/`read`) ACL rules are mutually exclusive (`acl set` and `actor role grant` reject combining them with `INVALID_INPUT`). On legacy desks where a sleeper already holds `none` or `read` ACL rules, token-authenticated `sleep_begin` fails with `FORBIDDEN` (`403`) instructing the host to remove the restrictive rules or revoke the `sleeper` role (only `write` rules or no rules are allowed).

- **Deterministic dream packet** (no LLM calls; identical DB state and `now` produce a byte-identical packet; archived concepts are excluded everywhere; missing `concept_stats` rows default to `salience = 0.5`, `reads = 0`, `reads_since_sleep = 0`, `cited_by_tasks = 0`; every list is truncated to `max_candidates`):
  - `changed`: non-archived existing concepts and tasks with `concept_revisions` in `(since_change, head_change]` excluding changes of `kind = 'sleep'`, ordered by latest `change_id` desc then `id` asc.
  - `near_duplicates`: bounded to pairs of non-archived, non-task concepts where at least one side is in `changed` (up to `200` changed seeds, top `20` candidate partners per FTS index via `concepts_fts_tri` and `concepts_fts`). Similarity combines title character-trigram Jaccard (`0.5`) and `title + description + body` (first `2000` chars) word-set Jaccard (`0.5`), rounded to 3 decimals, threshold `>= 0.5`, canonical `a < b`, deduplicated, ordered by `similarity` desc then `a, b` asc.
  - `orphans`: non-archived, non-task, non-project concepts with no outbound and no inbound `links` rows, ordered by `id` asc.
  - `broken_links`: deduplicated `(src, dst)` links from non-archived `src` concepts whose `dst` does not exist in `concepts`, ordered by `src, dst` asc.
  - `hot`: non-archived concepts with `reads_since_sleep + cited_by_tasks > 0`, ordered by `(reads_since_sleep + cited_by_tasks)` desc then `id` asc.
  - `stale`: non-archived concepts with `reads >= 3` and `updated_at` older than `30` days before `now`, ordered by `reads` desc, `updated_at` asc, `id` asc.
  - `cold`: non-archived concepts with `salience < 0.3`, `(last_read_at IS NULL OR older than 30 days)`, and `updated_at` older than `30` days before `now`, ordered by `salience` asc then `id` asc.
  - `scratch_candidates` *(present only when `reads_scratch = 1`; key omitted completely and `scratch` never queried when `reads_scratch = 0`)*: non-expired `agent:*` scratch entries (`scope` `'agent'` or `'task'`; never `human:*` scratch), ordered deterministically by `updated_at` desc then `actor, scope, task_id, key` asc, capped at `min(max_candidates, 25)` (`SCRATCH_CANDIDATE_LIMIT = 25`), excluding entries already recorded in `scratch_promotions` with an unchanged `value_hash` whose `concept_id` is currently live AND whose current incarnation originated from that promotion revision (`concept_version` / `change_id`, walking through live edits and following unambiguous `revert` revisions — including `c-<n>` revert-of-revert, verified default `"revert <id>@<v>"` messages, and custom `--log` `<id>@<v>` reverts with a unique state-identical earlier incarnation — back to the restored revision's incarnation; if a sleep revert tombstoned the promoted concept and a new concept is later written under the same id, that new incarnation does not match the old promotion so the scratch note is proposed again; if a revert target is ambiguous — e.g. a `<id>@<v>` revert with a custom `--log` whose state-identical earlier live revisions belong to multiple incarnations — or cannot be resolved at all, it starts a distinct new incarnation root so the promotion is treated as not live and the note is not hidden). Each entry includes an opaque deterministic `ref` encoding `(actor, scope, task_id, key)` plus the SHA-256 hash of the stored value, `value` truncated to `1000` characters (`SCRATCH_CANDIDATE_MAX_VALUE_CHARS = 1000`), and `value_chars` (full formatted character length).

Errors: `SLEEP_RUNNING` (`409`), `NOT_SLEEPER` (`403`), `FORBIDDEN` (`403`), `NOTHING_TO_DO` (`409`), `INVALID_ARGUMENT` / `INVALID_INPUT` (`400`).

#### `sleep_apply`

Validates and stages operations in `sleeps.ops`. Nothing becomes visible in concepts, links, stats, or sections until `sleep_end(commit: true)`.

```ts
// input
{ sleep_id: number;
  ops: (
    | { op: "rewrite"; id: string; expected_version: number; body?: string;
        title?: string; description?: string; tags?: string[];
        status?: "draft" | "published" | "archived"; why: string }
    | { op: "merge"; from: string; into: string; body: string; why: string }
    | { op: "link"; src: string; dst: string; weight: number; kind?: string; why?: string }
    | { op: "salience"; id: string; value: number; why?: string }
    | { op: "archive"; id: string; why: string }
    | { op: "retag"; id: string; tags: string[]; why?: string }
    | { op: "describe_section"; path: string; description: string; why?: string }
    | { op: "promote"; scratch_ref: string; id: string; title?: string; type?: string;
        description?: string; tags?: string[]; body?: string; why: string }
    | { op: "propose"; id: string; proposal_kind: "dedupe" | "contradiction" | "stale";
        targets: string[]; title: string; body: string; proposed_body?: string;
        proposed_tags?: string[]; merge_from?: string; merge_into?: string; why: string }
  )[] }
// output
{ staged: number;
  rejected: { index: number; code: string; message: string }[];
  ops_left: number;
  drafted?: number[] }   // 0-based op indexes staged as drafts due to human protection or draft-only mode
```

Semantics:

- **Ownership & lease:** only the sleep's own actor (who must still hold the `sleeper` role: `NOT_SLEEPER` `403` otherwise; another sleeper's sleep returns `FORBIDDEN` `403`). Unknown `sleep_id` returns `NOT_FOUND` (`404`). A sleep whose state is not `running` returns `SLEEP_NOT_RUNNING` (`409`). If the lease expired (`lease_until <= now`), the sleep is marked `aborted`, `sleep.aborted` is emitted, and the call fails with `SLEEP_NOT_RUNNING` (`409`).
- **Op limit:** across the whole sleep cycle, staged ops are capped at `max_ops` (default `200`). Ops beyond the limit are rejected per-op with code `OP_LIMIT` (rejected ops do not consume the budget).
- **Per-op validation & ACL:** invalid ops are reported in `rejected` rather than throwing: unknown concept or non-existent `(src, dst)` link (`NOT_FOUND`), invalid arguments (`INVALID_INPUT`), or `rewrite` `expected_version` mismatch at staging (`VERSION_CONFLICT`). For token-authenticated sleeper calls with ACL rules, ACL checks run before draft/human/version checks: ops targeting (or merging `from`/`into`, linking from `src` or to hidden `dst`, describing a hidden section, or promoting to a hidden id or from a hidden task's scratch) a hidden concept are rejected per-op with `NOT_FOUND`; ops mutating a read-only concept (or read-only `src` link, read-only section, or read-only `promote` target) are rejected per-op with `FORBIDDEN`. Each staged op records the target concept version(s) seen at staging for commit-time conflict detection.
- **Draft protection:** drafts are read-only during sleep (someone's work in progress) and draft protection always stays active even when `protect: "none"`. Every op targeting a draft (`rewrite`, `retag`, `archive`, `salience`, `merge` where `from` or `into` is a draft, and `link` where `src` or `dst` is a draft) is rejected per-op with `DRAFT_PROTECTED`. The sleep may at most mention drafts in the dream journal summary; `describe_section` is allowed. `promote` only creates **new** `draft` concepts and never targets or modifies any existing draft or published concept, so draft read-only protection is unchanged; a promoted draft is then read-only (`DRAFT_PROTECTED`) for all later sleeps until a human publishes or edits it.
- **Scratchpad promotion (`promote`):** requires `reads_scratch = 1` on the running sleep row, otherwise rejected per-op with `SCRATCH_NOT_ENABLED` (without touching `scratch` or consuming `max_ops`). `scratch_ref` must decode to an `agent:*` scratch entry (`INVALID_INPUT` if malformed or non-agent) that currently exists and is non-expired (`NOT_FOUND` otherwise) with an unchanged value hash (`VERSION_CONFLICT` otherwise). `id` must be a valid concept id (`INVALID_INPUT` otherwise) that does not already exist as any live concept (draft, published, or archived) and is not already targeted by another staged `promote` op in the same sleep (`VERSION_CONFLICT`). Promoting a scratch note `(actor, scope, task_id, key, value_hash)` that already has a live promotion from any sleep (using the same live-incarnation rule as `scratch_candidates`) or is already targeted by another staged `promote` op in the same sleep — even under a different concept id or across separate `sleep_apply` calls — is rejected with `VERSION_CONFLICT` (if the note's value changed or its promoted concept was reverted/tombstoned, re-promotion is allowed). Counts against `max_ops` (`OP_LIMIT`). `body` is optional and defaults at commit to the full formatted scratch value (the sleeper may edit/condense it; core never calls an LLM).
- **Consolidation proposals (`propose`):** creates a brand-new `draft` `SleepProposal` concept under `sleep/proposals/` without mutating any existing or human-verified concept. `id` must be a valid concept id starting with `sleep/proposals/` (`INVALID_INPUT` otherwise), must not already exist in `concepts`, and must not already be staged by another `propose` op in the same sleep (`INVALID_INPUT`). `proposal_kind` must be `"dedupe"`, `"contradiction"`, or `"stale"`. `targets` must be unique valid concept ids (`>= 2` for `dedupe`/`contradiction`, `>= 1` for `stale`); every target must currently exist and not be archived (`NOT_FOUND` if missing, archived, or hidden by ACL). Optional `merge_from` and `merge_into` must be distinct ids present in `targets`. When ACL restrictions apply, `id` must be writable (`NOT_FOUND` if hidden, `FORBIDDEN` if read-only) and every target must be readable (`NOT_FOUND` if hidden). Counts against `max_ops` (`OP_LIMIT`) and is always staged with `drafted: false` and `expected_versions: {}`.
- **Human protection (`protect: "human"`):** for concepts whose effective content author (`concept_revisions.content_author`, following revert chains while keeping the reverter as the audit actor) is a `human:*` actor, content ops (`rewrite`, `retag`, and `merge` into a human-authored target) are staged as draft revisions (committed with `status: "draft"` for a human to publish via `write`) and their 0-based indexes are returned in `drafted`; `archive` of a human-authored concept and `merge` `from` a human-authored concept are rejected per-op with `HUMAN_PROTECTED`. `link` and `salience` are allowed.
- **Draft-only mode (`--agent-writes draft`):** using the draft-only mode captured when the sleep began (falling back to the current desk setting for older running sleeps), regardless of `protect` (`human` or `none`) and regardless of whether the sleeper actor is `agent:*` or `human:*`, `rewrite`, `retag`, `merge`, and `archive` ops targeting currently `published` concepts are staged as drafts and their 0-based indexes are included in `drafted` (human-authored `archive` and `merge` `from` are still rejected with `HUMAN_PROTECTED` when `protect: "human"`; `link`, `salience`, `describe_section`, and `promote` are unchanged).

Errors: `NOT_SLEEPER` (`403`), `FORBIDDEN` (`403`), `NOT_FOUND` (`404`), `SLEEP_NOT_RUNNING` (`409`), `INVALID_ID` / `INVALID_INPUT` (`400`).

#### `sleep_end`

```ts
// input
{ sleep_id: number; commit: boolean; summary: string /* Markdown, goes to the dream journal */ }
// output
{ state: "committed" | "aborted"; change_id?: string; report_id?: string;
  applied: number; conflicts: { op_index: number; id: string }[] }
```

Semantics:

- Enforces the same ownership, `sleeper` role, and lease-expiry checks as `sleep_apply`.
- **`commit: false`:** marks the sleep `aborted` (`ended_at = now`), emits `sleep.aborted`, and leaves concepts, links, stats, and sections untouched (`applied: 0`, `conflicts: []`).
- **`commit: true`:** runs in **one `ChangeService` transaction** creating **one `changes` row** (`kind = 'sleep'`, attributed to the sleeper actor):
  - Any staged op whose target concept version changed since staging (or whose target/link vanished) is skipped and listed in `conflicts` (`{ op_index, id }`), while all remaining staged ops commit together in that same change.
  - **`rewrite`:** updates body/title/description/tags (preserving unspecified fields; keeps draft status or writes `draft` if human-protected or if the target is `published` under `--agent-writes draft`).
  - **`merge`:** writes `body` to `into` (as `draft` if human-protected or if `into` is `published` under `--agent-writes draft`), mechanically rewrites inbound Markdown links and wikilinks (`[[slug]]`, `[[slug|label]]`) to `from` on the host across all other non-draft, non-archived concepts (including read-only and hidden concepts, in deterministic order within the same sleep change, without reporting hidden inbound ids back to the sleeper) to point to `into` via `mdast` (without touching code blocks or inline code; rewritten `published` concepts become `draft` under `--agent-writes draft`), and archives `from` with `loredesk.merged_into = into` (or writes `from` as a `draft` revision with unchanged body and `loredesk.merged_into = into` under `--agent-writes draft`; never deletes).
  - **`link`:** updates `links.weight` and optional `links.kind` on existing `(src, dst)` rows and records prior values in `change_meta`.
  - **`salience`:** updates `concept_stats.salience` (`0..1`) and records prior values in `change_meta`.
  - **`archive`:** sets `status = "archived"` (or writes a `draft` revision with unchanged body/tags under `--agent-writes draft`; never deletes).
  - **`retag`:** replaces `tags` (writes `draft` if human-protected or if the target is `published` under `--agent-writes draft`).
  - **`describe_section`:** updates `sections` via `ChangeService` and records prior description in `change_meta`.
  - **`promote`:** re-checks that `id` is still free (no live concept), that the same scratch note `(actor, scope, task_id, key, value_hash)` neither already has a live promotion from any sleep nor has already been promoted earlier in this sleep commit, and that the scratch entry is still non-expired with the same value hash (otherwise skips and lists `{ op_index, id }` in `conflicts`). Creates the new concept with `status = "draft"` (default `type = "Concept"`, default `body` = full formatted scratch value) via `ChangeService` in the same `kind = 'sleep'` change (attributed to the sleeper as change actor, with `concept_revisions.content_author` set to the scratch owner so reading the promoted draft — current or `as_of` — shows the scratch owner as `author`; the audit `actor` on the sleep revision intentionally stays the sleeper, and only the `author` returned on read changes), records the marker (including `concept_version`) in `scratch_promotions`, and leaves the `scratch` entry untouched. Emits no new anonymous-visible events.
  - **`propose`:** re-checks that `id` still does not exist in `concepts` (otherwise skips and records `{ op_index, id }` in `conflicts`). Creates a brand-new draft concept at `id` (`type: "SleepProposal"`, `status: "draft"`, `tags: ["sleep", "proposal", proposal_kind]`, `title`, `body`, and `extra.proposal` storing `{ kind, status: "pending", sleep_id, targets, why, merge_from?, merge_into?, proposed_body?, proposed_tags? }`) inside the same `kind = 'sleep'` transaction without modifying any target concept. Listed in the dream journal under *Proposals for human review* and hidden from anonymous `public-read` callers until published.
  - **Dream journal:** writes a `SleepReport` concept at `sleep/<YYYY-MM-DD>` (appending `-2`, `-3`, … if that id has ever been used in history, including tombstoned/reverted journals) with `status: "draft"` (so it stays hidden from anonymous `public-read` callers until a human publishes it) containing `summary`, applied operations with their `why`, promoted drafts (`id` + source actor/key, not the full scratch value), drafted operations, and skipped conflicts. Committed even when all staged ops conflicted.
  - Updates `sleeps` (`state = 'committed'`, `change_id`, `report_id`, `ended_at`), resets `concept_stats.reads_since_sleep = 0` for all concepts (including any buffered or in-flight pre-commit read counters, while preserving total `reads` and `last_read_at`), and emits `sleep.committed` (`{ sleep_id, change, report_id, applied, conflicts }`).
  - **Atomic revert:** calling `revert` on the sleep's `change_id` (`c-<n>`) restores all modified/archived concepts, tombstones promoted drafts and the dream journal (allowing reverted scratch candidates to reappear in later sleeps — even if a human later creates an unrelated new concept under the same id — while unambiguously reverting the revert restores the promoted incarnation and hides the unchanged note again; an ambiguous or unresolvable revert target treats the promotion as not live so the note is not hidden), and restores exact pre-sleep link weights/kinds, salience scores, and section descriptions from `change_meta` in one transaction.

Errors: `NOT_SLEEPER` (`403`), `FORBIDDEN` (`403`), `NOT_FOUND` (`404`), `SLEEP_NOT_RUNNING` (`409`), `INVALID_ID` / `INVALID_INPUT` (`400`).

---

## Events

`concept.written` · `concept.status_changed` · `change.reverted` · `project.created` · `task.created` · `task.assigned` · `task.claimed` · `task.released` · `task.reopened` · `task.handed_off` · `task.blocked` · `task.unblocked` · `task.commented` · `task.ready` · `task.done` · `task.done_proposed` · `task.closure_approved` · `task.closure_dismissed` · `task.cancelled` · `task.reordered` · `task.due` · `task.remind` · `task.recurred` · `lease.expired` · `sleep.due` · `sleep.committed` · `sleep.aborted` · `sleep.proposal.approved` · `sleep.proposal.rejected` · `sleep.proposal.reverted`

### Webhooks

Outbound webhooks and signed inbound replies are managed over REST and CLI (no MCP tools are added to keep the MCP tool list sharp):

- **Management endpoints & auth (unrestricted human admins only):** only unrestricted `human:*` actors (no read or write ACL restrictions) may call `POST /api/v1/webhooks`, `GET /api/v1/webhooks`, `PATCH /api/v1/webhooks/{id}`, `DELETE /api/v1/webhooks/{id}`, `GET /api/v1/webhooks/{id}/deliveries`, or `POST /api/v1/webhooks/{id}/test`; `agent:*` actors and ACL-restricted humans fail with `403 FORBIDDEN`. All webhook routes set `Cache-Control: no-store`. In `public-read` mode, anonymous calls to all management routes (including `GET`) fail with `403 PUBLIC_READ_ONLY`; webhook URLs and secrets are never exposed anonymously.
  - `POST /api/v1/webhooks` with `{ url, kinds?: string[], secret?: string, channel?: "generic" | "slack" | "discord" | "telegram" | "ntfy" | "email", filter_mode?: "all" | "blocking_human" }` returns HTTP `201` `{ id, url, kinds, channel, filter_mode, created_at, secret }`. `channel` defaults to `"generic"`; `filter_mode` defaults to `"all"`. `kinds` defaults to `["task.created", "task.assigned"]` when `filter_mode` is `"blocking_human"`, and `["*"]` otherwise, accepting `"*"` or exact documented event kinds (unknown or empty lists fail with `400 INVALID_INPUT`). `secret` is generated with cryptographically random bytes if omitted and is returned **only** in this creation response; caller-supplied secrets must be non-whitespace strings of `16`–`512` characters (`400 INVALID_INPUT` otherwise). Slack, Discord, and Telegram channels require `https:` unless `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1` is set. Channel-specific URL rules:
    - `telegram`: `http(s)://.../bot<token>/sendMessage?chat_id=<id|@username>[&message_thread_id=<int>]` (non-empty bot token and `chat_id` required).
    - `ntfy`: `http(s)://[user:pass@|:tk_token@]host/<topic>` (non-empty topic path required, no path traversal).
    - `email`: `smtp://` or `smtps://` URL (`smtp(s)://[user:pass@]host[:port]?from=<addr>&to=<addr1,addr2>[&reply_to=<addr>][&starttls=0|1]`; valid `from`/`to` email addresses without control characters required; `reply_to` may contain `{task_id}` for plus-address substitution).
    Returned `url` values redact Slack (`/services/[REDACTED]`), Discord (`/api/webhooks/<id>/[REDACTED]`), Telegram (`/bot<redacted>/sendMessage` without query params), ntfy (credentials and query params stripped), email (`smtp(s)://host[:port]` with credentials and query params stripped), sensitive query parameters (`token`, `secret`, `api_key`, `key`, `password`, `auth`, `sig`, `signature`, etc.), and URL fragments while keeping clean generic URLs unchanged; raw URLs remain stored in SQLite/PostgreSQL for delivery only. The cursor (`last_delivered_seq`) starts at the current `MAX(events.seq)` so only events after registration are delivered.
  - `GET /api/v1/webhooks` returns `{ webhooks: [{ id, url, kinds, channel, filter_mode, has_secret: true, created_by, created_at, disabled, disabled_at?, disabled_reason?, consecutive_failures, last_error? }] }` — never includes secrets or unredacted Slack/Discord URL tokens.
  - `PATCH /api/v1/webhooks/{id}` with `{ "enabled": true }` (strict schema; any other body fails with `400 INVALID_INPUT`) re-enables a disabled webhook (`disabled = 0`, clears `disabled_at` and `disabled_reason`, resets `consecutive_failures` to `0`). When the webhook is already enabled, this is a strict no-op for delivery state — it does **not** reset `attempts`, retry backoff (`next_attempt_at`), `consecutive_failures`, or pending/failed deliveries. Only when disabled does it reset `failed` and `pending` deliveries back to `pending` with `attempts = 0` and `next_attempt_at = now` and enqueue any matching events emitted while disabled (`events.seq > last_delivered_seq`, respecting `filter_mode`), resuming strict ascending `seq` delivery from the oldest undelivered event without skipping events. Returns HTTP `200` with the webhook summary (no secret), or `404 NOT_FOUND` if unknown.
  - `DELETE /api/v1/webhooks/{id}` removes the registration and its delivery queue rows (`200 { id, deleted: true }`; `404 NOT_FOUND` if unknown).
  - `GET /api/v1/webhooks/{id}/deliveries?limit=50` (`limit` integer `1..200`, default `50`) returns `{ deliveries: [{ id, webhook_id, event_seq, attempts, next_attempt_at, status, last_error?, created_at, updated_at }] }` with all `last_error` strings redacted against both the webhook's signing secret and raw URL secrets (`404 NOT_FOUND` if unknown).
  - `POST /api/v1/webhooks/{id}/test` sends a single signed test payload formatted for the webhook's `channel` (`generic`, `slack`, `discord`, `telegram`, `ntfy`, or `email`) using the exact same SSRF check, IP-pinned HTTP(S) or SMTP(S) transport, timeout, no-redirect policy, and secret/URL redaction as live deliveries, returning HTTP `200` `{ ok, status?, error? }` (`404 NOT_FOUND` if unknown).
- **Channels & `filter_mode`:**
  - **`filter_mode: "blocking_human"`:** enqueues only `task.created` events where `payload.assignee` starts with `"human:"` and `tasks.blocks IS NOT NULL`, or `task.assigned` reassignment events (`"previous" in payload`) where `payload.assignee` starts with `"human:"` and `tasks.blocks IS NOT NULL`. Creation-time `task.assigned` (no `"previous"` key) is skipped so creating a blocking human task produces a single notification.
  - **Payload formats & transports:**
    - `generic`: with `filter_mode: "all"` sends the exact `{ seq, at, kind, actor, concept_id, payload }` JSON envelope (`filter_mode: "blocking_human"` appends ACL-checked `task` metadata).
    - `slack`: sends Slack Incoming Webhook JSON `{ text, blocks }` with escaped mrkdwn, blocking task summary, body excerpt (up to 400 chars, omitted if the creator has read-restrictive ACL rules), and reply hint.
    - `discord`: sends Discord Webhook JSON `{ content, embeds: [{ title, description, color, fields, timestamp }] }`.
    - `telegram`: POSTs `{ chat_id, text, parse_mode: "HTML", message_thread_id? }` to the stripped `/bot<token>/sendMessage` endpoint with HTML-escaped task details and reply instructions. On `2xx`, records `result.message_id` in `webhook_reply_links` for direct reply-to-message correlation.
    - `ntfy`: POSTs plain-text UTF-8 task details with `Title`, `Priority` (`high` for blocking human tasks, else `default`), `Tags`, `X-Loredesk-Task-Id`, and optional `Authorization` (`Bearer tk_...` or `Basic ...` extracted from URL credentials and stripped from the request URL). On `2xx`, records JSON response `id` in `webhook_reply_links`.
    - `email`: sends RFC-5322 plain-text email over a zero-dependency IP-pinned SMTP(S) client (`node:net` + `node:tls` supporting implicit TLS on `smtps://`, opportunistic/enforced STARTTLS on `smtp://`, `AUTH PLAIN` / `AUTH LOGIN`, TLS SNI verification, CR/LF header injection protection, and SMTP dot-stuffing) with `[Loredesk] [tasks/t-xxx] <title>` subject, unique `Message-ID` (`<loredesk.<deliveryId>@<fromDomain>>`), optional `Reply-To` (substituting `{task_id}` with the short `t-xxx` slug), and `X-Loredesk-Task-Id`. On success, records `Message-ID` in `webhook_reply_links` for `In-Reply-To` / `References` correlation.
- **Signed inbound reply callback (`POST /api/v1/webhooks/{id}/reply`):** exempted from Bearer token middleware and authenticated strictly via cryptographic signature over the exact raw request bytes (max `64 KiB`, returning `413 PAYLOAD_TOO_LARGE` if exceeded; `Cache-Control: no-store`):
  - **Strict per-channel verification** (verifier selection is bound strictly to the webhook's registered `channel`, never inferred from request headers; timestamped verifiers enforce a 300s replay window and all checks use constant-time / native crypto verification BEFORE body parsing or task lookups):
    1. `channel: "discord"` — Discord Ed25519 **only**: `X-Signature-Ed25519` (64-byte hex) + `X-Signature-Timestamp` (verified against the 32-byte hex Ed25519 public key stored in `webhooks.secret`; HMAC headers are never accepted)
    2. `channel: "slack"` — Slack `v0=` HMAC **only**: `X-Slack-Signature` (`v0=<hex>`) + `X-Slack-Request-Timestamp`
    3. `channel: "telegram"` — Telegram Bot API secret token **only**: `X-Telegram-Bot-Api-Secret-Token` constant-time match against `webhooks.secret`
    4. `channel: "ntfy"` — Loredesk HMAC (`X-Loredesk-Signature` + `X-Loredesk-Timestamp`) **or** `Authorization: Bearer <secret>` **only**
    5. `channel: "email"` & `channel: "generic"` — Loredesk HMAC **only**: `X-Loredesk-Signature` (`sha256=<hex>`) + `X-Loredesk-Timestamp`
  - Missing/unknown webhook, missing or mismatched signature headers for the webhook's channel, tampered payload, or expired timestamp returns `401 UNAUTHORIZED` (`"Invalid webhook signature"`). Disabled webhooks return `403 FORBIDDEN`.
  - **Channel reply parsing & correlation:**
    - `generic` / `slack` / `discord`: accepts `application/json` (including Discord PING `{ "type": 1 }` -> `200 { "type": 1 }`, or `{ task_id, reply, actor?, action?: "done" | "comment" }`) and `application/x-www-form-urlencoded` (Slack slash command `text="<task_id> <reply>"`, `payload` JSON, or `task_id` + `reply`).
    - `telegram`: accepts `application/json` (native Telegram Update `{ update_id?, message: { chat, text, reply_to_message? } }` or structured `{ task_id, reply }`). Rejects Telegram updates whose `message.chat.id` does not match the webhook's configured `chat_id` with `403 FORBIDDEN`. Correlates `task_id` via (1) `webhook_reply_links` on `reply_to_message.message_id`, (2) `tasks/t-xxx` in `reply_to_message.text`, or (3) leading `tasks/t-xxx <answer>` in `message.text`. Deduplicates by `update_id`.
    - `ntfy`: accepts `application/json` (structured `{ task_id, reply }` or native ntfy message `{ id, title, message, reply_to }`) or `text/plain`. Correlates `task_id` via explicit `task_id`, `X-Loredesk-Task-Id` header, `webhook_reply_links`, `title`, or leading `tasks/t-xxx <answer>` in `message`. Deduplicates by `id`.
    - `email`: accepts `application/json` (`{ task_id?, reply?, text?, to?, subject?, in_reply_to?, references?, message_id?, actor?, action? }`) or raw RFC-5322 email (`message/rfc822` or `text/plain`). Correlates `task_id` via (1) explicit `task_id`, (2) `webhook_reply_links` on `In-Reply-To` / `References`, (3) plus-addressing (`reply+t-xxx@domain` or `reply+tasks-t-xxx@domain`), or (4) `tasks/t-xxx` in `Subject`. Automatically strips quoted email replies (`On ... wrote:`, `>`, `-----Original Message-----`, Outlook headers, `-- ` signatures) and deduplicates by `Message-ID`.
  - **Idempotency / deduplication:** optional `X-Loredesk-Reply-Id` header or channel dedup key (`update_id`, ntfy `id`, email `Message-ID`) is recorded in `webhook_reply_dedup`. Duplicate deliveries return `200 { ok: true, task_id, state, actor, deduplicated: true }` without mutating the task again.
  - Resolves `replyActor = actor ?? webhook.created_by` (must be a `human:*` actor; if overridden, must exist in `actors`; otherwise `403 FORBIDDEN`) and enforces live path-prefix ACL (`desk.acl.viewFor(replyActor)`). For `action: "comment"`, appends a comment; for default `action: "done"`, claims open tasks as `replyActor` and marks them `done` with `result = reply` (unblocking any blocked parent and delivering `task.unblocked` to the waiting agent's inbox). Returns `200 { ok: true, task_id, state, actor, unblocked_parent?, deduplicated? }`.
- **Environment auto-bootstrap:** on startup (`startNodeServer` / `loredesk serve`), `LOREDESK_NOTIFY_SLACK_URL`, `LOREDESK_NOTIFY_DISCORD_URL`, `LOREDESK_NOTIFY_TELEGRAM_URL`, `LOREDESK_NOTIFY_NTFY_URL`, `LOREDESK_NOTIFY_EMAIL_URL`, and `LOREDESK_NOTIFY_WEBHOOK_URL` are idempotently registered as `blocking_human` webhooks (with optional `LOREDESK_NOTIFY_SECRET`) if not already present for that exact URL. URLs and secrets are never logged. See [`docs/notifications.md`](notifications.md) for setup recipes.
- **CLI management (`loredesk webhooks`):** `list`, `add <url> [--channel generic|slack|discord|telegram|ntfy|email] [--filter all|blocking_human] [--kinds k1,k2] [--secret <secret>]` (auto-detects channel from URL when omitted; defaults `--filter` to `blocking_human` for Slack/Discord/Telegram/ntfy/email and `all` for generic), `enable <id>`, `remove <id>`, and `deliveries <id> [--limit N]` (all supporting `--json` with redacted URLs/secrets).
- **Delivery format & signing:** background dispatcher (started/stopped by `startNodeServer`, covering `loredesk serve` and embedded stdio `loredesk mcp`, never in the write request path) POSTs JSON `{ seq, at, kind, actor, concept_id, payload }` (`payload` parsed object; `actor` / `concept_id` `null` when absent) with headers:
  - `Content-Type: application/json`
  - `X-Loredesk-Timestamp: <unix seconds>` (integer Unix seconds from the desk clock at send time, for anti-replay verification)
  - `X-Loredesk-Signature: sha256=<hex HMAC-SHA256 of "${timestamp}.${rawBody}" using the webhook secret>`
  - `X-Loredesk-Event: <kind>`
  - `X-Loredesk-Delivery: <unique delivery id>`

  Delivery is **at-least-once** (retries and process restarts can redeliver the same event); receivers should deduplicate by `seq` (or the `X-Loredesk-Delivery` header id) and **must tolerate gaps in `seq`** (caused by `kinds` filtering, non-matching events, or ACL-skipped events).

  Receiver verification example (Node.js):

  ```js
  import { createHmac, timingSafeEqual } from "node:crypto";

  function verifyLoredeskWebhook({ secret, rawBody, headers, toleranceSeconds = 300 }) {
    const timestampHeader = headers["x-loredesk-timestamp"];
    const signatureHeader = headers["x-loredesk-signature"];
    if (typeof timestampHeader !== "string" || typeof signatureHeader !== "string") {
      return false;
    }
    if (!/^(?:0|[1-9]\d*)$/.test(timestampHeader)) return false;

    const timestamp = Number(timestampHeader);
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > toleranceSeconds) return false;

    const expected = `sha256=${createHmac("sha256", secret)
      .update(`${timestampHeader}.${rawBody}`, "utf8")
      .digest("hex")}`;
    const a = Buffer.from(signatureHeader, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
  ```

- **Ordering, isolation, retries & auto-disable:** each tick atomically enqueues new matching events (`events.seq > last_delivered_seq`) and advances the cursor in one transaction, then claims due deliveries via conditional `UPDATE`. Deliveries for different webhooks run independently under a global concurrency cap so a slow or hanging receiver never blocks deliveries or subsequent ticks for healthy webhooks. Per webhook, events are delivered strictly in ascending `seq` order (never two concurrent deliveries for the same webhook) and later events wait while an earlier delivery is pending retry or in flight. Requests use a `10s` overall timeout; `2xx` marks `delivered` and resets `consecutive_failures`. Failures retry with exponential backoff (`5s`, `30s`, `2m`, `10m`, `1h`, `2h`, `4h`; `8` attempts max), then mark the delivery `failed` and move on. After `3` consecutive exhausted deliveries (roughly a day with the default backoff), the webhook is disabled (`disabled = 1`, `disabled_at`, `disabled_reason`) and can be re-enabled via `PATCH /api/v1/webhooks/{id}`. Delivery state is stored in SQLite and survives restarts.
- **Secret storage:** in local mode, the signing secret is stored in plaintext in the local SQLite file so the background dispatcher can compute HMAC-SHA256 signatures; it is returned only once at creation (`POST /api/v1/webhooks`) and is never returned by `GET /api/v1/webhooks` (list), `PATCH /api/v1/webhooks/{id}`, error responses, or written to logs (any occurrence in delivery error text is redacted). Loredesk Cloud will encrypt stored webhook secrets.
- **SSRF protection:** validated both at registration and on every delivery attempt. Delivery uses an IP-pinned transport exclusively (no unpinned `fetch` path): it resolves DNS and validates every returned address once per attempt, then connects directly to each vetted IP in order while re-checking the pinned IP against the blocklist at connect time inside the custom `lookup`, preserving the original `Host` header and TLS SNI (`servername` for non-IP HTTPS hostnames), so a DNS change between validation and connect cannot redirect to a blocked address. When a connection fails before the request is sent with a connection-level error (`ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`, `EADDRNOTAVAIL`, connect-time `ETIMEDOUT`, etc.), delivery falls back to the next vetted address from the same validation result within the same bounded per-request timeout (e.g. `localhost` resolving `[::1, 127.0.0.1]` against an IPv4-only receiver), recording a failure only if all addresses fail; it never falls back after an established-request timeout, an HTTP error status, or an abort. Only `http:` / `https:` URLs without embedded credentials are permitted. By default, `localhost`, `*.localhost`, `local`, `*.local`, loopback (`127.0.0.0/8`, `::1`), RFC 1918 private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), IPv6 ULA (`fc00::/7`), CGNAT (`100.64.0.0/10`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), unspecified (`0.0.0.0/8`, `::`), multicast/reserved ranges, IPv4-mapped/translated/NAT64 IPv6 forms, and embedded IPv4 addresses inside 6to4 (`2002::/16`) and Teredo (`2001:0000::/32`) IPv6 prefixes are rejected. Set `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1` (off by default; documented in `loredesk --help`) to opt in to loopback and private network targets for local runtimes (link-local/metadata, unspecified, and multicast/reserved remain blocked). Redirects are never followed; any `3xx` response is treated as a failure.
- **Visibility & path-prefix ACL:** webhook deliveries may include draft-related data (events are delivered as authenticated actors see them) because only `human:*` actors can register or manage webhooks. At **send time** (when claiming a delivery, not at enqueue), deliveries are filtered using the current path-prefix ACL of `webhooks.created_by` so ACL changes take effect immediately (including for queued retries). Events whose concept (applying task-project inheritance and tombstone history) is unreadable by `created_by` — or `change.reverted` events touching only unreadable concepts — are skipped without making an HTTP request (marked `delivered` with `last_error = NULL` without counting as failures or disabling the webhook, leaving a gap in `seq` that receivers must tolerate). For visible events, references to hidden concepts are stripped from `payload`; creators with no read-restrictive ACL rows receive unchanged payloads.

#### Example Slack receiver (`examples/slack-receiver`)

Slack notifications and thread-reply completion for blocking human tasks are provided as a standalone, zero-dependency example receiver outside core in [`examples/slack-receiver/`](../examples/slack-receiver/README.md) (not built into Loredesk server, CLI, or MCP):

- Uses Loredesk outbound webhooks (`POST /api/v1/webhooks` subscribed to `task.created`) and the REST API (`GET /api/v1/concepts/{id}`, `POST /api/v1/tasks/claim`, `PATCH /api/v1/tasks/{id}`) without adding any core endpoints or MCP tools.
- Verifies both Loredesk (`X-Loredesk-Timestamp` / `X-Loredesk-Signature`) and Slack (`X-Slack-Request-Timestamp` / `X-Slack-Signature`) HMAC-SHA256 signatures with replay windows, deduplicates at-least-once deliveries and Slack retries in a local JSON state file, escapes Slack mrkdwn control characters in task content, and applies SSRF protection on outbound calls (IP-pinned connections to vetted addresses, no redirects, bounded timeouts and retries; loopback/private targets only with `SLACK_RECEIVER_ALLOW_PRIVATE=1`). In token mode the receiver resolves the `LOREDESK_TOKEN` actor via `GET /api/v1/orient` at startup, requires it to be a `human:*` actor, and posts only blocking tasks assigned to that human.
- When an agent creates an open blocking task for the configured `human:*` actor, the receiver posts it to Slack via `chat.postMessage`; when a human replies in that thread, the receiver claims and completes the task with the reply text as `result`, unblocking the waiting agent's task (`task.unblocked` in its `inbox`).

#### Example GitHub webhook receiver (`examples/github-webhook`)

Inbound GitHub webhook syncing and automatic task completion on PR merge are provided as a standalone, zero-dependency example receiver outside core in [`examples/github-webhook/`](../examples/github-webhook/README.md) (and [`docs/github-webhook.md`](github-webhook.md); not built into Loredesk server, CLI, or MCP):

- Listens on `POST /github/webhook` (`Content-Type: application/json`) and `GET /healthz`, verifying `X-Hub-Signature-256` (`sha256=<HMAC-SHA256>`) over the exact raw request bytes with `crypto.timingSafeEqual` (never accepting SHA-1 `X-Hub-Signature`), enforcing configurable body size limits (`GITHUB_WEBHOOK_MAX_BODY_BYTES`, default 1 MiB), validating `X-GitHub-Event` and `X-GitHub-Delivery`, deduplicating deliveries in an atomic `0600` JSON state file, and applying IP-pinned SSRF protection with redirect rejection on outbound Loredesk REST calls (loopback/private targets only with `GITHUB_WEBHOOK_ALLOW_PRIVATE=1`). In token mode, resolves and verifies the `LOREDESK_TOKEN` actor via `GET /api/v1/orient` at startup.
- Maps `ping` to `200 {"ok":true,"status":"pong"}`, upserts `issues`, `pull_request`, and default-branch (or `GITHUB_PUSH_BRANCHES`) `push` events as deterministic concepts under `github/<owner>/<repo>/...` via `GET` + `PUT /api/v1/concepts/{id}` with `If-Match`, and on `pull_request` close with `merged: true` finds linked Loredesk tasks (`tasks/t-xxxxxx` mentions or PR URL in `task.refs`), claims open tasks (`POST /api/v1/tasks/claim`), and marks them `done` (`PATCH /api/v1/tasks/{id}`) with the PR URL and merge SHA as `result`.

---

## REST API

The same operations over HTTP for your own runtime or scripts.

- **Auth:** `Authorization: Bearer <actor token>` is always honoured, required for all data routes in `token` mode (non-loopback binds or `--require-token` / `LOREDESK_REQUIRE_TOKEN=1`), and required for writes, `inbox`, `export`, `acl`, and `webhooks` in `public-read` mode (`--public-read` / `LOREDESK_PUBLIC_READ=1`). In `public-read` mode, anonymous `GET`/`HEAD` reads on allow-listed endpoints succeed with drafts/scratch/actor metadata redacted, while anonymous writes, `GET /api/v1/inbox`, `GET /api/v1/acl`, `GET /api/v1/webhooks`, and `GET /api/v1/export` return HTTP `403` (`PUBLIC_READ_ONLY`), and anonymous traffic over `--public-rate-limit` returns HTTP `429` (`RATE_LIMITED`) with `Retry-After`. In default loopback `local` mode, REST accepts `X-Loredesk-Actor` (or default `human:local`) when no `Authorization` header is sent — except human task approvals (`approve-closure`, `dismiss-closure`, `done`), which require a verified human Bearer token or the local Web UI `loredesk_local_session` cookie (`401 UNAUTHORIZED` otherwise) — while `/mcp` defaults unidentified callers to `agent:local`, rejects unauthenticated `X-Loredesk-Actor: human:*` with `401 UNAUTHORIZED`, and never accepts browser cookies. All local-mode requests remain subject to local-mode HTTP guards (present loopback `Host`, no rejected reverse-proxy headers, loopback or absent `Origin` and no `Sec-Fetch-Site: cross-site` on unsafe methods — violations return HTTP `403` `FORBIDDEN`; these guards are not a network boundary, so always use `--require-token` / `LOREDESK_REQUIRE_TOKEN=1` behind a reverse proxy or tunnel). Missing, malformed, or invalid tokens return HTTP `401` (`UNAUTHORIZED`).
- **Content-Type:** REST writes (`POST`, `PUT`, `PATCH`, `DELETE`) carrying a request body must use `Content-Type: application/json` (or `+json`), except `POST /api/v1/import` which requires a binary archive media type (`application/gzip`, `application/x-gzip`, or `application/octet-stream`); other media types return HTTP `415` (`INVALID_INPUT`).
- **Request body size:** JSON bodies read by the REST API (`parseJsonBody`, including the local vault credential routes) are capped at **10 MiB** (`10,485,760` bytes), checked on `Content-Length` and while streaming the body, so chunked requests without `Content-Length` are capped too. Larger bodies return HTTP `413` (`PAYLOAD_TOO_LARGE`) without being fully buffered. When OAuth 2.1 endpoints are enabled, every `/oauth/*` request body (`/oauth/register`, `/oauth/token`, `/oauth/authorize` POST, `/oauth/revoke`) is capped at **64 KiB** and larger bodies return HTTP `413` with OAuth error `invalid_request`. Dynamic client registration accepts at most **10** `redirect_uris`, each at most **2048** characters (`400 invalid_redirect_uri` otherwise). `POST /oauth/register` is limited per client IP to **20 requests per 10 minutes**, the other `/oauth/*` endpoints to **120 requests per minute** per client IP (HTTP `429` `temporarily_unavailable` with `Retry-After`), and the desk accepts at most **120** dynamic registrations per rolling hour and keeps at most **1000** dynamically registered clients in `oauth_clients`: when the cap is reached, unused clients (never issued a token and without an unexpired authorization code) are pruned oldest first, and if none can be pruned registration returns HTTP `429` with `Retry-After`. The same limits apply on SQLite and PostgreSQL 17.
- **Public health endpoint:** `GET /api/v1/health` (and alias `GET /api/health`) requires no token and returns `{ ok: true, desk_id, auth: "local" | "token" | "public-read", version }` in all modes (both anonymous and authenticated; never exposes a filesystem `db` path).

| Method | Path | Maps to |
|---|---|---|
| `GET` | `/api/v1/health` | health, version, and auth mode discovery (public; alias `GET /api/health`) |
| `GET` | `/api/system/update?refresh=1` | local version & self-upgrade status (6h cache; `?refresh=1`/`?check=1` bypasses; `403 FORBIDDEN` unless `allowSelfUpgrade: true` on a non-`public-read` server for an unrestricted `human:*` actor; `Cache-Control: no-store`) |
| `POST` | `/api/system/upgrade` | trigger local self-upgrade (`{ target_version? }`, strict semver validation, `execFile` without shell, `202 Accepted` + graceful restart; `400 INVALID_INPUT` for invalid semver / manual install method / up-to-date, `403 FORBIDDEN` when disabled or non-admin, `409 CONFLICT` when already upgrading; `Cache-Control: no-store`) |
| `GET` | `/api/v1/openapi.json` | OpenAPI `3.1.0` schema generated from shared Zod contracts (auth-mode consistent: `401` in `token` mode without token, `200` in `local` and `public-read` modes; never exposes desk data) |
| `GET` | `/api/v1/orient?include_types=` | `orient` (optional `include_types=true` adds sorted distinct visible `concept_types` and `archived_sections`; anonymous `public-read` returns only published `concept_types` and `archived_sections: []`) |
| `GET` | `/api/v1/search?q=&type=&tags=&under=&include_drafts=&status=&sort=&paginate=&offset=&limit=&as_of=` | `search` (without `paginate=true`, byte-for-byte legacy `{ hits }`; with `paginate=true`, returns `{ hits, total, limit, offset, next_offset }` with exact post-ACL/redaction `total`, literal ID/title substring matches, `status`, `sort=relevance\|updated\|title\|reads`, and `status`/`updated_at`/`version` on each hit; rejects `paginate=true` with `as_of`) |
| `GET` | `/api/v1/concepts?under=&type=&status=&include_archived=&sort=&paginate=&offset=&limit=` | `concept_list` (without `paginate=true`, legacy `{ concepts }`; with `paginate=true`, returns `{ concepts, total, limit, offset, next_offset }` with exact post-ACL/redaction `total` and `sort=updated\|title\|reads`; anonymous `public-read` exposes published concepts only) |
| `GET` | `/api/v1/concepts/{id}` | `read` |
| `PUT` | `/api/v1/concepts/{id}` | `write` (`If-Match: <version>`) |
| `GET` | `/api/v1/projects` | `project_list` (with task counts by state) |
| `POST` | `/api/v1/projects` | `project_create` |
| `GET` | `/api/v1/projects/{id}/roadmap?status=&assignee=&priority=&tag=&q=&overdue=&has_due_date=&due_before=&due_after=` | `project_roadmap` (`{id}` accepts `projects/<slug>`, URL-encoded `projects%2F<slug>`, or `<slug>`) |
| `GET` | `/api/v1/tasks?project=&assignee=&state=&status=&priority=&tag=&q=&overdue=&has_due_date=&has_proposal=&due_before=&due_after=&kind=&parent=&blocks=&tab=&tab_actor=&include_tab_counts=&limit=&offset=&cursor=` | `task_list` (paginated `{ tasks, total, has_more, next_cursor?, tab_counts? }` with live lease expiry, `sort_order`, schedules, `proposed_closure`, server-side My tasks tabs, and planning filters) |
| `GET` | `/api/v1/tasks/{id}` | single hydrated `TaskListItem` (`404 NOT_FOUND` if missing or hidden by ACL/draft redaction) |
| `GET` | `/api/v1/tasks/{id}/proposal` | inspect pending closure proposal (`{ id, state, assignee?, proposed_closure }`; denied to anonymous `public-read` with `403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/tasks` | `task_create` (supports `sort_order`, `start_date`, `due_date`, `due`) |
| `POST` | `/api/v1/tasks/claim` | `task_claim` |
| `POST` | `/api/v1/tasks/reorder` | `task_reorder` (transactional batch `sort_order` assignment; denied anonymously with `403 PUBLIC_READ_ONLY`) |
| `PATCH` | `/api/v1/tasks/{id}` | `task_update` (supports `sort_order`, `start_date`, `due_date`, `priority`, `tags_add`, `tags_remove`) |
| `POST` | `/api/v1/tasks/{id}/handoff` | `task_handoff` (atomic reassign or release with optimistic concurrency; `409 HANDOFF_CONFLICT` on stale owner/version) |
| `POST` | `/api/v1/tasks/{id}/propose-closure` | `task_propose_done` (store pending closure proposal on a `human:*` task without changing state) |
| `POST` | `/api/v1/tasks/{id}/approve-closure` | approve pending closure proposal and mark task `done` (verified `human:*` only — Bearer token or local Web UI browser session cookie; fail-closed `401 UNAUTHORIZED` if unverified, `403 NOT_ASSIGNED_TO_YOU` for `agent:*`; optional `{ result?, comment? }`) |
| `POST` | `/api/v1/tasks/{id}/dismiss-closure` | dismiss pending closure proposal without changing task state (verified `human:*` only — Bearer token or local Web UI browser session cookie; fail-closed `401 UNAUTHORIZED` if unverified, `403 NOT_ASSIGNED_TO_YOU` for `agent:*`; optional `{ reason? }`) |
| `POST` | `/api/v1/tasks/{id}/done` | complete an open or claimed task directly (verified `human:*` only — Bearer token or local Web UI browser session cookie; fail-closed `401 UNAUTHORIZED` if unverified, `403 NOT_ASSIGNED_TO_YOU` for `agent:*`; optional `{ result? }`) |
| `GET` | `/api/v1/agents/coordination?stale_after_hours=&project=` | `agent_coordination` (active agents, claimed tasks, stale claims, cycle-safe `waiting_on` chains; ACL & `public-read` filtered) |
| `GET` | `/api/v1/inbox?since=` | `inbox` |
| `POST` | `/api/v1/scratch` | `scratch` |
| `GET` | `/api/v1/concepts/{id}/history` | `history` (revisions of one concept) |
| `GET` | `/api/v1/concepts/{id}/diff?from=&to=` | `diff` (diff between two versions) |
| `GET` | `/api/v1/changes?actor=&kind=&before=&limit=` | `changes` (newest-first; filter by actor, kind; cursor pagination via `before=c-<n>` or positive integer, `limit` 1..200 default 50; returns `{ changes, next_cursor? }`) |
| `POST` | `/api/v1/changes/{target}/revert` | `revert` (undo a whole change `c-<n>` or restore a concept version `{id}@{version}`) |
| `GET` | `/api/v1/events?concept_id=&kind=&limit=` | `events` (recorded events such as task comments and activity) |
| `GET` | `/api/v1/events/stream?types=` | live post-commit SSE event stream (`text/event-stream; charset=utf-8`, `Cache-Control: no-store`; optional comma-separated `types` exact kinds or prefix globs like `concept.written,task.*`; enforces auth, ACL filtering, and anonymous `public-read` redaction) |
| `GET` | `/api/v1/actors` | `actors` (list registered actors + visible `acl` rules; anonymous response redacted to `{ id, name }` without `acl`; never exposes tokens or hashes) |
| `POST` | `/api/v1/actors` | create actor (unrestricted `human:*` admin only; `Cache-Control: no-store`; returns `201`, optional one-time `token` when `issue_token: true`; `409 CONFLICT` on duplicate) |
| `DELETE` | `/api/v1/actors/{id}` | remove or deactivate actor (unrestricted `human:*` admin only; `Cache-Control: no-store`; revokes bearer & OAuth tokens, roles, ACL; hard-deletes if unreferenced else deactivates; `409 LAST_ADMIN` protects last active human admin) |
| `POST` | `/api/v1/actors/{id}/tokens` | issue or rotate bearer token for existing actor (unrestricted `human:*` admin only; `Cache-Control: no-store`; `rotate` defaults `true`, `rotate: false` returns `409 CONFLICT` if active token exists; returns `201` with one-time `token`) |
| `DELETE` | `/api/v1/actors/{id}/tokens` | revoke actor's static bearer token and delete OAuth tokens/codes (unrestricted `human:*` admin only; `Cache-Control: no-store`) |
| `GET` | `/api/v1/acl` | read-only ACL inspection (`{ rules: { actor, prefix, access }[] }`: own rules for `agent:*`, all rules for `human:*`; denied anonymously with `403 PUBLIC_READ_ONLY`; no MCP tool) |
| `POST` | `/api/v1/acl` | create or update path-prefix ACL rule (unrestricted `human:*` admin only; `Cache-Control: no-store`; returns `201` with deterministic URL-safe `id`, `actor`, `prefix`, `access`) |
| `DELETE` | `/api/v1/acl/{id}` | remove path-prefix ACL rule by rule `id` (unrestricted `human:*` admin only; `Cache-Control: no-store`; `404 NOT_FOUND` if unknown or malformed) |
| `POST` | `/api/v1/embed` | trigger on-demand vector embedding reindex (unrestricted `human:*` admin only; `Cache-Control: no-store`; optional `{ limit?, force?, batch_size? }`; returns `503 EMBEDDINGS_NOT_CONFIGURED` when no embedding provider is configured) |
| `POST` | `/api/v1/tags` | `tag` (tag the current state) |
| `POST` | `/api/v1/sleeps` | `sleep_begin` (returns HTTP `201`; sleeper role required) |
| `PATCH` | `/api/v1/sleeps/{id}` | `sleep_apply` (body `{ "ops": [...] }`) or `sleep_end` (body `{ "end": { "commit": true|false, "summary": "..." } }`); sleeper role required |
| `GET` | `/api/v1/sleep/brief?status=&kind=&limit=` | Morning Brief (`sleeper_configured`, `last_run`, `counts`, `proposals`, `recent_decisions`); ACL-filtered, denied anonymously (`403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/sleep/proposals/bulk-approve` | bulk-approve safe proposals (`{ proposal_ids?, only_safe? }`); never approves `human_protected` or `conflict` proposals; denied anonymously (`403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/sleep/proposals/{id}/approve` | atomically approve proposal (`{ body?, edited_body?, title?, edited_title?, note? }`); `{id}` may be URL-encoded (e.g. `sleep%2Fproposals%2F1`); denied anonymously (`403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/sleep/proposals/{id}/reject` | reject proposal without modifying any target concept (`{ reason? }`); denied anonymously (`403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/sleep/proposals/{id}/revert` | atomically revert an approved proposal (`{ log? }`); denied anonymously (`403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/sleep/run` | trigger a local consolidation sleep pass (requires a `human:*` actor or `sleeper` role plus unrestricted full-desk ACL, else `403 FORBIDDEN` checked before config/in-progress; `409 SLEEP_IN_PROGRESS` when a sleep is running, `422 SLEEPER_NOT_CONFIGURED` when unconfigured; strictly redacts all API keys, tokens, Bearer headers, URL userinfo, and sensitive query params from responses and error messages; denied anonymously with `403 PUBLIC_READ_ONLY`) |
| `POST` | `/api/v1/vault/models` | fetch live provider model list for Sleep Mode or Embeddings (`{ purpose, provider, base_url?, api_key?, use_saved_key? }`, strict 16 KiB body cap, `Cache-Control: no-store`, local vault only + unrestricted `human:*` admin + CSRF; validates Base URL and final URL via SSRF policy + `validateEmbeddingBaseUrl()` for embeddings, uses IP-pinned GET transport without redirects, 8s overall timeout, 1 MiB total response limit, max 1 active fetch per actor and purpose (`429 RATE_LIMITED`), reuses only same-purpose/same-provider/same-origin Vault keys (never env keys), maps upstream auth/provider errors to `502` with `error.code` and optional `status_code`, and strips/redacts secrets) |
| `GET` | `/api/v1/export?as_of=&include_drafts=` | `export` (OKF bundle as `.tar.gz`, at any point in history) |
| `POST` | `/api/v1/import?onExisting=&mode=&default_type=&default_status=&log=` | import an OKF `.tar.gz` archive (unrestricted `human:*` admin only; `Cache-Control: no-store`; `Content-Type: application/gzip`, `application/x-gzip`, or `application/octet-stream`; streaming 10 MiB hard limit returning `413 PAYLOAD_TOO_LARGE`; `onExisting=skip\|update\|error` default `update`, `409 VERSION_CONFLICT` on `error`; `mode=merge\|replace` default `merge`, where `replace` tombstones existing concepts not present in the archive inside the same atomic revertible change and reports `deleted` when `> 0`; validates tar checksums, path traversal, symlinks/devices, duplicates, and gzip bombs returning `400 INVALID_INPUT`) |
| `GET` | `/api/v1/graph?center=&depth=&as_of=&folders=&types=&include_archived=&limit=` | nodes and weighted links for the graph views (UI only, not an MCP tool) |
| `GET` | `/api/v1/graph/last-night?sleep_id=&include_archived=&limit=` | concept, salience, and link deltas from the latest committed non-reverted sleep (or `sleep_id`; UI/REST only) |
| `GET` | `/api/v1/graph/health?folders=&types=&include_archived=&limit=&island_max_size=` | graph health diagnostics: orphans, small disconnected islands, and duplicate candidates (UI/REST only) |
| `POST` | `/api/v1/graph/health/fix` | versioned health fixes (`link`, `archive`, `merge_duplicate`) through `ChangeService` (denied anonymously with `403 PUBLIC_READ_ONLY`; UI/REST only) |
| `GET` | `/api/v1/graph/agent-view?actor=&folders=&types=&include_archived=&limit=` | per-concept effective ACL access (`write`/`read`/`none`) and matched prefix for an actor (D7 auth; denied anonymously with `403 PUBLIC_READ_ONLY`; UI/REST only) |
| `GET` | `/api/v1/graph/heat?window=&folders=&types=&include_archived=&limit=` | normalized `0..1` usage heat over `7d`/`30d`/`90d`/`all` combining reads, events, and task citations (UI/REST only) |
| `POST` | `/api/v1/webhooks` | register webhook with optional `channel` (`generic\|slack\|discord`) and `filter_mode` (`all\|blocking_human`) (returns `201` with `secret` once and redacted `url`; unrestricted `human:*` only) |
| `GET` | `/api/v1/webhooks` | list registered webhooks without secrets or unredacted Slack/Discord tokens (unrestricted `human:*` only; denied anonymously) |
| `GET` | `/api/v1/webhooks/{id}/deliveries?limit=` | list recent delivery attempts with secret/URL-redacted errors (`limit` `1..200`, default `50`; unrestricted `human:*` only; denied anonymously) |
| `POST` | `/api/v1/webhooks/{id}/test` | send a signed test delivery using the channel formatter and SSRF-pinned transport (`200 { ok, status?, error? }`; unrestricted `human:*` only) |
| `POST` | `/api/v1/webhooks/{id}/reply` | signed inbound reply callback with strict per-channel verification (`generic`=`X-Loredesk-Signature` HMAC only, `slack`=`X-Slack-Signature` `v0=` HMAC only, `discord`=`X-Signature-Ed25519` Ed25519 only; other headers rejected with `401`; JSON or form-urlencoded; claims/completes or comments on a task under live actor ACL) |
| `PATCH` | `/api/v1/webhooks/{id}` | re-enable webhook (`{ "enabled": true }`; resumes from oldest undelivered `seq`; unrestricted `human:*` only) |
| `DELETE` | `/api/v1/webhooks/{id}` | remove webhook registration (unrestricted `human:*` only) |
| `GET` | `/api/v1/git-sync` | get Git sync (OKF mirror) config and status with masked `has_auth_token` (unrestricted `human:*` only; denied anonymously; `Cache-Control: no-store`) |
| `PUT` | `/api/v1/git-sync` | configure Git sync remote URL, branch, subdir, auth token, author, and publish options (unrestricted `human:*` only; `Cache-Control: no-store`) |
| `POST` | `/api/v1/git-sync/run` | trigger an immediate serialized OKF bundle mirror sync (`200 { status: "ok" \| "noop", commit_sha, files_exported, files_removed, synced_at, event_seq }`, `502 GIT_SYNC_FAILED`; unrestricted `human:*` only) |
| `DELETE` | `/api/v1/git-sync` | disable Git sync and clear stored `auth_token` (unrestricted `human:*` only; `Cache-Control: no-store`) |

MCP over HTTP is served at `/mcp` using the same auth resolver as REST (unless disabled via `--no-mcp` / `LOREDESK_NO_MCP=1`). The pre-built web UI is served at `/` with SPA fallback for client routes (`/concepts/*`, `/tasks`, `/tasks/*`, `/inbox`, `/agents`, `/sleep`, `/projects`, `/projects/*`, `/graph`, `/history`); static assets stay public in all modes. In `token` mode the web UI prompts for an actor token, keeps it in `sessionStorage` for the browser tab, and sends it as `Authorization: Bearer <token>` on API calls; in `public-read` mode without a stored token the web UI renders read-only with a discreet `"Read-only public desk"` banner, hides all write controls and draft toggles, and offers an optional `"Sign in"` flow (`local` mode needs no login).

**Knowledge fluid layout, search & filtering (`/`):** renders full-width across desktop viewports (`>= 1100px`: `minmax(0, 1fr)` knowledge column + `clamp(300px, 20vw, 380px)` right panel for `My open tasks` and `Recent changes`; `<= 1099px`: single column) with single-line section tiles (`.knowledge-sections-grid`, muted parent prefix + bold leaf + non-wrapping tabular count, full path tooltip, `.sr-only` description via `aria-describedby`, default collapse at 12 desktop / 6 mobile `<= 860px`, auto-collapsed to one row under unified results in active mode) and a unified search/filter bar (`/?q=&section=&type=&status=&sort=`, legacy `?under=` rewritten to `section` via `replaceState`, 280ms debounce, `AbortController` + generation counter, `/` shortcut on home, `Enter`, two-step `Escape`, `Browse all concepts`, `Clear filters`, `Load more` page size 25, read-only locked `Published` status).

- **Additive opt-in REST pagination & metadata (no MCP schema changes):**
  - `GET /api/v1/orient?include_types=true` appends `concept_types: string[]` (sorted unique OKF types across all visible concepts, preserving original casing) and `archived_sections: { path, concepts }[]` (folder prefixes containing exclusively archived visible concepts). Anonymous `public-read` callers receive published `concept_types` only and `archived_sections: []`.
  - `GET /api/v1/concepts?paginate=true&under=&type=&status=&include_archived=&sort=updated|title|reads&limit=&offset=` returns `{ concepts, total, limit, offset, next_offset }` (`next_offset` is `null` on the final page). ACL visibility, body/title redaction, and public fallback revisions are applied before counting, sorting, and slicing; anonymous `public-read` returns published concepts only with neutral `reads = 0` for public fallbacks.
  - `GET /api/v1/search?paginate=true&q=&under=&type=&tags=&status=&include_drafts=&sort=relevance|updated|title|reads&limit=&offset=` returns `{ hits, total, limit, offset, next_offset }` where each hit adds `status`, `updated_at`, and `version` from the exposed revision. Collects unbounded lexical word/trigram hits plus literal normalized ID/title substring matches (escaping SQL wildcards; exact ID matches rank first under `relevance`) alongside existing bounded vector hits, deduplicates, and applies ACL and redaction before counting, sorting, and slicing. `status` takes precedence over `include_drafts` for authenticated callers (anonymous `public-read` always restricts to `published`); combining `paginate=true` with `as_of` returns `400 INVALID_INPUT`. Without `paginate=true`, both `/api/v1/concepts` and `/api/v1/search` keep their exact legacy responses.

**Multi-agent coordination & `waiting_on` handoff Web UI (`/agents`):** accessible from the sidebar `Agents` section header (which displays an amber `.nav-badge-warn` stale count badge only when `stale_claims > 0`, with each sidebar agent row linking to `/agents?agent=<actor_id>`) and via keyboard shortcut `g a`. Supports `?view=overview|chains`, `?agent=<actor_id>`, and `?stale_hours=<n>`, built with flat hairline borders (zero `box-shadow`, zero gradients, Light + Dark themes, `1440px` desktop and `390px` mobile responsive with `>= 44px` touch targets and `16px` mobile inputs):
- **Live SSE updates:** subscribes to `GET /api/v1/events/stream?types=task.claimed,task.released,task.handed_off,task.blocked,task.unblocked,task.done,task.assigned,task.commented,concept.written` with a 150ms debounce, preserving scroll position and open inline handoff panels while surfacing an inline `409 HANDOFF_CONFLICT` banner immediately if an open panel's task lease/version changes externally (with 15s polling fallback when offline).
- **Overview & inline atomic handoff:** 4-card flat summary strip (`Active agents`, `Claimed tasks`, `Waiting chains`, `Stale claims`), conditional stale-claim callout strip with 1-click `Handoff` and `Release to queue`, agent status filter strip, agent cards with claimed task rows, zero-modal inline flat Handoff panel (`Transfer to`, optional note, `expected_lease_owner` + `expected_version` optimistic concurrency guards, inline `409 HANDOFF_CONFLICT` banner with `Refresh`), and flat Undo toast.
- **`Waiting chains` view:** `Flow` (horizontal hairline-connected boxes on desktop `> 860px`, vertical stacked cards on mobile `<= 860px`) and `Compact list` modes with `All` / `Blocked on human` / `Agent / Stale` filters and direct `Open blocker ↗` navigation.

**Fast Mobile Inbox (`/tasks`, `/inbox`):** optimized for `390×844` mobile and `1440×900` desktop with flat hairline borders (zero `box-shadow`, zero gradients, Light + Dark themes, `>= 44px` mobile touch targets, `16px` mobile inputs/textareas, zero horizontal overflow). Every unblock decision remains 100% doable through MCP, CLI, or signed webhook replies; the Web UI is an optional fast surface:
- **Routes & deep-link hoisting:** `/tasks` and `/tasks?selected=<id>` are canonical, with mobile-friendly aliases `/inbox`, `/inbox?task=<id>`, `/inbox?selected=<id>`, and `/tasks/<id>` (matching either canonical `tasks/t-...` or short `t-...` IDs). Deep-linked tasks hoist to position 0 of `Needs you` (scrolling to `y = 0` with a `"From notification"` badge); already-resolved deep links open in `Done`/`All` with a calm inline status banner (`Already answered <time> ago by <actor> · "<result>"`).
- **Self-contained inbox cards & 1-tap actions:** `Needs you` sorts by blocking-agent first, priority ASC, and longest-waiting first, with `All` / `Approvals` / `Questions` filter pills and an optional compact `Brief · N` chip when Morning brief proposals are pending. Each card surfaces agent ID, wait-duration urgency (`< 30m` normal, `30m–3h` warn, `> 3h` or `P0` urgent), project & blocking context, 3-line clamped question with inline expandable Markdown & linked concept chips, and 1-tap `Approve` / `Answer` / `Reject` (or `Answer` / `Dismiss` for open questions).
- **Deferred-commit Undo toast & inline reply composer:** 1-tap `Approve`, `Reject`, and `Dismiss` optimistically remove the card and show a flat 4-second Undo toast (cancelling restores the card in place; commits automatically after 4s, on the next action, tab switch, unmount, `pagehide`, or hidden `visibilitychange`). `Answer` opens a flat inline reply composer inside the card with 1-tap quick-reply chips (custom `extra.options`/`choices`/`decisions` when `> 2` choices, plus context-aware defaults) and `Send & unblock`, which commits immediately (`POST /api/v1/tasks/claim` if open + `PATCH /api/v1/tasks/{id} { state: "done", result }`).
- **Server-side tabs, counts & sidebar badge:** each `/tasks` tab queries its own server-filtered slice (`GET /api/v1/tasks?tab=<tab>&tab_actor=<actor>&include_tab_counts=true&limit=100`, with cursor pagination via `Load more` over that tab's slice and `tab_counts` driving tab badges across active filters; anonymous read-only mode requests `tab=all|done` without `tab_actor`). The sidebar `My tasks` badge uses the server `needs_you` count for the acting actor across all projects (`tab=needs_you&tab_actor=<actor>&limit=1` → `total`), matching the unfiltered `Needs you` tab count 1:1 (distinct from `orient().my_open_tasks`, which excludes `blocked` tasks and includes unassigned claims held by the caller, and distinct from Project `Needs human`, which counts project-wide tasks assigned to or blocked on any `human:*`).
- **Inbox zero & desktop context rail:** when `Needs you` is empty (and no undo is pending), renders a calm Inbox zero card with live agent pulse (`blocked` / `working` / `idle`) and 1-tap links to `Projects`, `Knowledge`, and `Morning brief`. At desktop widths (`>= 1180px`), displays a 2-column layout (`minmax(0, 760px)` action stream + `300px` right context rail with selected task Markdown, linked concepts, blocking parent link, copy deep link, activity log, agent pulse, and keyboard shortcuts `j`/`k`/`a`/`r`/`x`/`⌘↵`/`Esc`/`z`).

**Morning brief Web UI (`/sleep`):** accessible directly below `My tasks` in the sidebar (with crescent-moon icon, count badge shown only when `pending > 0`, keyboard shortcut `g s`, and an optional 1-line banner on `/` shown only when `pending_proposals > 0`). Renders three states with flat hairline borders (zero `box-shadow`, zero gradients, Light + Dark themes, 390px mobile responsive):
1. **Pending proposals (`pending > 0`):** summary bar with real `last_run` stats + Dream journal & Graph · Last night links, segmented kind filters, 1-click `Approve` / inline `Edit` (`Save & approve`) / `Reject`, expandable inline diff & evidence (no modals), 1-click `Approve safe (N)`, immediate `Revert` toast, and `j`/`k`/`a`/`r`/`e`/`Space` keyboard shortcuts (ignored while typing in inputs).
2. **Clean morning (`pending === 0 && sleeper_configured`):** calm state card with last sleep stats, Dream journal link, recent decisions with 1-click `Revert`, `View in Graph (Last night)`, and `Run sleep now`.
3. **Unconfigured sleeper (`sleeper_configured === false && pending === 0`):** calm setup card with 2 copyable local CLI setup steps (`LOREDESK_SLEEP_BASE_URL` + `npx loredesk sleep run`), `Check sleeper status`, and `Read Sleep Mode docs`.

**Projects planning Web UI (`/projects/<slug>`):** extends the project detail page with flat hairline planning controls (zero `box-shadow`, zero CSS gradients, Light + Dark themes, desktop `1440px` and mobile `390px` responsive with `>= 44px` touch targets):
1. **TopBar view switcher (`[ Tree | Roadmap | Graph ]`):** switches between `Tree` (`?view=tree`, default) and `Roadmap` (`?view=roadmap`) synchronized with the URL via `history.replaceState`, alongside the existing `Graph` link (`/graph?center=projects/<slug>&depth=2`). `Tree` keeps the two-column layout with `Project stats` (including `Overdue`), `Agents on this project`, and `Project knowledge`; `Roadmap` switches to a full-width single column with a compact summary strip (`Scheduled`, `Overdue`, `Needs human`, `Unscheduled`).
2. **`Collapse all` / `Expand all` & persistence:** toggles all epic/story containers in one click or via `[` (collapse all) and `]` (expand all) keyboard shortcuts (ignored while typing in form inputs), persisting per-project collapse state in `localStorage["loredesk:project-collapse:projects/<slug>"]`. Active filters temporarily auto-expand matching branches without overwriting saved state, restoring it on `Clear filters`.
3. **Shared compact filter bar:** consistent across `Tree` and `Roadmap` with quick search (`title`, `id`, `assignee`, `tags`), `Status` (`Ready`, `In progress`, `Needs human`, `Waiting`, `Done`), `Owner / Agent` (`Humans only`, `Agents only`, plus dynamic unique owners), `Priority` (`P0`–`P3`), `Label` (hidden when project has no tags), `Overdue · N` and `Has due date` toggle pills, live match summary (`Showing X of Y tasks across Z epics`), active filter badge with 1-click `Clear filters`, and a calm empty state card when zero tasks match.
4. **Schedule date chips & flat inline date editor:** displays `JetBrains Mono` dates (`Overdue · Nd`, `Due today`, `MMM DD → MMM DD`, `Due MMM DD`, dashed derived epic/story rollups, or `+ Date` ghost button; static spans and no `+ Date` in read-only mode). Clicking opens a flat anchored inline popover (no modal) with native `<input type="date">` for `Start date` and `Due date`, quick due buttons (`Today`, `+3d`, `+1w`), inline `start_date <= due_date` validation, `Clear`, and `Save` (`PATCH /api/v1/tasks/{id}`). The `Add task` form also includes optional `Start date` and `Due date` fields.
5. **`Roadmap` timeline & `Unscheduled` tray:** backed by `GET /api/v1/projects/{id}/roadmap`, offering `Weeks | Months | Quarters` zoom, a `Today` jump button, vertical `Today` marker, sticky `280px` left hierarchy column (`> 640px`), explicit (solid) vs derived (dashed `(auto)`) epic bars with flat bottom progress fills, status-colored task bars, rotated diamond milestone markers (`due_date` without `start_date`), a collapsible `Unscheduled (N)` card with inline date editing, and an automatic stacked card mini-timeline on mobile (`<= 640px`) with zero horizontal page overflow.

### Headless API sidecar mode, env bootstrap, and admin REST CRUD

Loredesk can run as a headless HTTP sidecar without serving the Web UI or public HTML pages:

- **Headless mode (`--headless` / `LOREDESK_HEADLESS=1`):** disables static Web UI serving (`/` and `/assets/*`), public pages (`/p/*`), `/sitemap.xml`, and `/robots.txt` (even in `public-read` mode or if a `uiDir` exists). Unmatched routes return JSON `{ "error": { "code": "NOT_FOUND", "message": "Not found" } }` with HTTP `404` and `Cache-Control: no-store`. `/api/v1/*` and `/mcp` (unless `--no-mcp` is also set) remain active.
- **Disabling MCP HTTP (`--no-mcp` / `LOREDESK_NO_MCP=1`):** skips registering `/mcp`, returning JSON `404 NOT_FOUND` with `Cache-Control: no-store` on `/mcp` while keeping `/api/v1/*` active.
- **Idempotent env admin bootstrap (`LOREDESK_ADMIN_TOKEN`, `LOREDESK_BOOTSTRAP_ACTOR`):** when `LOREDESK_ADMIN_TOKEN` is set at server startup (`startNodeServer` / `loredesk serve`), Loredesk validates that the token is at least 16 characters long (failing with `INVALID_INPUT` without logging or echoing the token), validates `LOREDESK_BOOTSTRAP_ACTOR` (default `human:admin`, must be a `human:*` actor), and idempotently creates or updates that actor's stored SHA-256 `token_hash` (preserving existing `name` and `created_at`, and skipping the SQL `UPDATE` when the hash already matches). The raw token and its hash are never returned or logged.
- **Admin REST RBAC & caching:** `POST /api/v1/actors`, `DELETE /api/v1/actors/{id}`, `POST /api/v1/actors/{id}/tokens`, `DELETE /api/v1/actors/{id}/tokens`, `POST /api/v1/acl`, `DELETE /api/v1/acl/{id}`, `POST /api/v1/embed`, and `POST /api/v1/import` require an unrestricted `human:*` admin actor with full-desk ACL access (no `none` or `read` ACL restrictions; rules with only `write` access do not restrict admin access, and unauthenticated loopback `local` mode continues to bypass ACL for the desk host). Requests fail before any mutation with `401 UNAUTHORIZED` when unauthenticated in `token` mode, `403 PUBLIC_READ_ONLY` when anonymous in `public-read` mode, and `403 FORBIDDEN` for `agent:*` actors or ACL-restricted `human:*` actors, and always set `Cache-Control: no-store` on both success and error responses. `DELETE /api/v1/actors/{id}` protects the last active `human:*` admin with `409 LAST_ADMIN` (`409 CONFLICT` is returned for duplicate actor creation or `rotate: false` on an existing token, `503 EMBEDDINGS_NOT_CONFIGURED` is returned by `POST /api/v1/embed` when no embedding provider is configured, and `413 PAYLOAD_TOO_LARGE` is returned by `POST /api/v1/import` when the archive exceeds 10 MiB).
- **OpenAPI 3.1.0 discovery (`GET /api/v1/openapi.json`):** generated directly from `@loredesk/core`'s Zod contract schemas via `generateOpenApiSpec()` with zero external dependencies. Active in both normal and `--headless` mode, follows `/api/v1/*` auth rules (`401 UNAUTHORIZED` in `token` mode without a valid bearer token; `200 application/json` in `local` and `public-read` modes), and never exposes desk data.
- **Admin archive import (`POST /api/v1/import`):** accepts a gzipped POSIX ustar `.tar.gz` archive (`Content-Type: application/gzip`, `application/x-gzip`, or `application/octet-stream`; other media types return `415 INVALID_INPUT`) and imports it through `extractTarGz(..., { stripSingleRootDir: true })` + `importFiles`, automatically stripping a single common top-level wrapper directory (ignoring OS junk like `__MACOSX/`, `.DS_Store`, `._*`; leaving paths intact if files exist at depth 0 or multiple distinct top-level directories exist). Supports `mode=merge|replace` (default `merge`): in `merge` mode existing concepts not in the archive are left untouched; in `replace` mode every existing concept not in the imported set is tombstoned via `ChangeService` inside the same atomic, revertible `import` change (deleting tasks before non-task concepts so references stay consistent) and `ImportResult.deleted` is included when `> 0` (omitted when `0`). Enforces a strict **10 MiB** (`10,485,760` bytes) limit both upfront on `Content-Length` and while reading `request.body` chunk-by-chunk (cancelling the reader immediately and returning `413 PAYLOAD_TOO_LARGE` without unbounded buffering). Empty bodies, invalid gzip/tar checksums, path traversal (`../`), absolute paths, backslashes/NUL bytes, symlinks/devices, duplicate paths, or invalid query parameters (`onExisting` outside `skip | update | error`, `mode` outside `merge | replace`, invalid `default_status`) return `400 INVALID_INPUT`. Returns HTTP `200` JSON `ImportResult` with `Cache-Control: no-store` (or `409 VERSION_CONFLICT` when `onExisting=error` encounters an existing concept).
- **Live SSE event stream (`GET /api/v1/events/stream`):** backed by `ChangeService`'s in-process post-commit event bus (`subscribeEvents`, invoked only after SQLite/PostgreSQL transactions commit). Validates auth/RBAC and `?types=` (comma-separated exact event kinds or prefix globs such as `concept.written,task.*`; malformed patterns return `400 INVALID_INPUT`) before opening the stream. Responds with `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store`, `Connection: keep-alive`, and `X-Accel-Buffering: no`, immediately flushes `: connected\n\n`, sends periodic `: keepalive\n\n` comments, and emits frames formatted as `id: <seq>\nevent: <kind>\ndata: <EventItem JSON>\n\n`. Authenticated streams filter every event through `ChangeService.filterEventForAcl` (hiding restricted concepts and sanitizing payloads); anonymous `public-read` streams filter every event through `PublicReadService.filterPublicEvent` (applying the same allow-list, draft exclusion, and redaction rules as `GET /api/v1/events`). Client disconnect (abort signal or stream cancel) always unsubscribes the listener and clears the keepalive timer with zero leaked listeners.
- **Typed HTTP client (`createLoredeskClient`, `LoredeskClientError`):** exported from both `@loredesk/core` and `@loredesk/core/client`, implemented with native `fetch` and zero extra dependencies. Attaches `Authorization: Bearer <token>`, maps Loredesk `{ error: { code, message, details? } }` responses to `LoredeskClientError` (`status`, `code`, `details`), and exposes typed helpers for `health`, `openapi`, `orient`, `search`, `concepts` (`list`, `get`, `write`, `history`, `diff`), `projects`, `tasks` (`list`, `create`, `claim`, `update`), `inbox`, `actors` (`list`, `create`, `delete`, `issueToken`, `revokeTokens`), `acl` (`list`, `create`, `delete`), `embed`, `export`, `import`, and `events` (`list`, `stream` returning `AsyncIterable<EventItem>`).

Concept ids ending in `/history` or `/diff` are valid: `GET /api/v1/concepts/{id}` returns the concept when `{id}` itself is an existing concept (or when `as_of` / `with_backlinks` is passed), and treats trailing `/history` or `/diff` as the history or diff sub-route otherwise (supplying `from` and `to` always selects the diff sub-route; calling `/diff` without `from` and `to` returns `404 NOT_FOUND` when the concept does not exist and `400 INVALID_INPUT` when it does). To unambiguously request a concept's history or diff even when a child concept named `{id}/history` or `{id}/diff` exists, pass `?view=history` or `?view=diff&from=<v1>&to=<v2>` on `GET /api/v1/concepts/{id}`.

### Graph endpoint contract

`GET /api/v1/graph` backs both the Concept side-panel local graph (`center` + `depth` 1–3, default 1) and the full-desk Explore view (no `center`). It is a UI/REST endpoint only and is never exposed as an MCP tool.

- Query parameters: `center` (concept id), `depth` (`1..3`, default `1`), `as_of` (change id `c-<n>`, tag, or ISO date), `folders` (comma-separated top-level folders; `(root)` for root concepts), `types` (comma-separated OKF types), `include_archived` (`boolean`, default `false`), `limit` (`1..10000`, default `2000`).
- Response:

```ts
{
  nodes: {
    id: string;
    title?: string;
    type: string;
    folder: string;               // top-level folder, "" for root concepts
    status: "draft" | "published" | "archived";
    salience: number;             // 0..1 from concept_stats (default 0.5; updated by sleep; current value on as_of)
    reads: number;                // read count from concept_stats (default 0; current value on as_of)
    degree: number;               // incident links in the desk at this point
    orphan: boolean;              // true when degree === 0
    kind?: "task";                // present and "task" only when a row exists in `tasks`; omitted for regular concepts
    project_id?: string | null;   // present only for tasks: full project concept id (e.g. "projects/om-data-plane") or null
    project_title?: string;       // project's `concepts.title` when readable per ACL & draft visibility
  }[];
  edges: {
    source: string;
    target: string;
    weight: number;               // 0..1 (default 0.5)
    kind?: string;
    label?: string;
  }[];
  truncated: boolean;             // true when total_nodes > limit
  total_nodes: number;
  as_of?: string;                 // resolved change id, e.g. "c-42"
  folders: string[];              // all available folders at this point
  types: string[];                // all available types at this point
  salience_ready: boolean;        // desk-wide readiness for the Concept page salience bar
}
```

- **`salience_ready` semantics:** a desk-wide boolean (`false` on fresh desks) that is `true` iff at least 3 committed sleep runs (`SALIENCE_READY_MIN_SLEEPS = 3`) have each effectively updated salience, where a sleep row counts iff:
  1. `sleeps.state = 'committed'` and `sleeps.change_id IS NOT NULL`,
  2. its commit change has at least one `change_meta` row with `kind = 'salience'` whose value actually changed (`before_salience <> after_salience`, treating `NULL` as the default `0.5`), and
  3. its commit change has not been reverted: there is no `changes` row `r` with `r.reverts = sleeps.change_id` (a later revert-of-revert does not re-count the reverted sleep; simple and deterministic).
  Aborted/running sleeps and committed sleeps with no effective salience changes never count. `salience_ready` is identical for every concept and every caller, and `as_of` queries still report the current desk-wide `salience_ready`. Anonymous `public-read` callers evaluate the same desk-wide rule via the same core helper, revealing only this single boolean and no sleep counts, ids, or notes.
- **Concept page salience bar:** the web UI renders the `Salience` bar in the Concept page Properties panel only when `salience_ready === true` and the concept's node is present in the local graph response (displaying the node's salience clamped to `[0, 1]` as a percentage bar and `0.00`–`1.00` value); otherwise the row stays hidden. The Explore graph view is unchanged.

#### Graph modes (`last-night`, `health`, `agent-view`, `heat`)

Five additional REST-only endpoints (never exposed as MCP tools) power the mode switcher on `/graph` (`?mode=last-night|health|agent-view|heat`, omitted for default `explore`):

1. **`GET /api/v1/graph/last-night`:**
   - Query: `sleep_id` (optional positive integer), `include_archived` (`boolean`, default `false`), `limit` (`1..5000`, default `2000`).
   - Selects the latest committed, non-reverted sleep (`sleeps.state = 'committed'`, `change_id IS NOT NULL`, no `changes` row with `reverts = sleeps.change_id`), or the requested `sleep_id` (`404 NOT_FOUND` if missing, uncommitted, or reverted). Returns `sleep: null` with empty `nodes`/`edges` and zeroed `summary` when no `sleep_id` is requested and none exists.
   - Collects concept revisions (`version === 1` → `"added"`, `status === "archived"` → `"archived"`, else `"updated"`) and `change_meta` deltas (`salience` effective changes → `"salience_up"` / `"salience_down"`; `link` changes → `"strengthened"` / `"weakened"` / `"retyped"` / `"added"`).
   - Filters every node, edge (both endpoints must be visible), `report_id`, and `summary` count through caller ACL and anonymous `public-read` draft/title redaction. Never returns `actor`, `packet`, `ops`, or internal sleep notes.

2. **`GET /api/v1/graph/health` and `POST /api/v1/graph/health/fix`:**
   - `GET` query: `folders`, `types`, `include_archived` (default `false`), `limit` (`1..500`, default `100`), `island_max_size` (`2..10`, default `3`).
   - Computes caller-visible `orphans` (degree 0, sorted by `reads DESC, id ASC`), `islands` (connected components of size `2..island_max_size` via `O(V + E)` BFS, ignoring self-loops), and `duplicates` (`O(N)` inverted-index blocking over normalized title, leaf slug, and word tokens of length `>= 3` skipping buckets `> 50` concepts and capping candidate partners at `20` per node, threshold `>= 0.5` with reason `"same_title" | "same_slug" | "similar_title"`), plus `summary: { total_nodes, orphan_count, island_count, island_node_count, duplicate_count }`. Anonymous `public-read` excludes drafts and ACL-hidden concepts and redacts titles.
   - `POST /api/v1/graph/health/fix` (denied anonymously with `403 PUBLIC_READ_ONLY`): discriminated union on `action`, executing every write through `ChangeService.write` (versioned, never hard-deleting, enforcing ACL):
     - `{ action: "link", source, target, label?, message? }` → appends a relative Markdown link to `target` if not already linked (`already_linked` boolean); returns `{ action, change_id, source, target, already_linked }`.
     - `{ action: "archive", id, message? }` → sets `status: "archived"`; returns `{ action, change_id, id }`.
     - `{ action: "merge_duplicate", keep, archive, message? }` → merges unique tags from `archive` into `keep` (if any) and archives `archive` with a pointer link to `keep`; returns `{ action, keep, archive, keep_change_id?, archive_change_id }`.

3. **`GET /api/v1/graph/agent-view`:**
   - Query: `actor` (defaults to caller), `folders`, `types`, `include_archived` (default `false`), `limit` (`1..10000`, default `2000`).
   - Authorization (follows D7): anonymous `public-read` callers fail with `403 PUBLIC_READ_ONLY`; `agent:*` callers may only inspect themselves (`403 FORBIDDEN` for any other actor) and never see `'none'` nodes (`none_count: 0`); `human:*` callers may inspect any registered actor or `agent:anonymous` (`404 NOT_FOUND` for unknown actors), filtered by the caller's own ACL if restricted. For `agent:anonymous`, effective access is clamped to `"read"`/`"none"` and drafts are `"none"`.
   - Returns `{ actor, rules, nodes: { id, title?, type, folder, status, access, matched_prefix }[], summary: { total_nodes, write_count, read_count, none_count }, truncated }`.

4. **`GET /api/v1/graph/heat`:**
   - Query: `window` (`"7d" | "30d" | "90d" | "all"`, default `"30d"`), `folders`, `types`, `include_archived` (default `false`), `limit` (`1..10000`, default `2000`).
   - Scores each caller-visible concept via `effective_reads + window_events * 2 + cited_by_tasks` (where `effective_reads` uses full `reads` when `window === "all"` or `last_read_at >= since`, else `Math.floor(reads * 0.25)`), normalized to `0..1` via `log1p(raw) / log1p(max_raw)` strictly across visible concepts. Anonymous `public-read` excludes drafts, applies anonymous ACL, restricts event counts to allow-listed public event kinds, and redacts titles.
   - Returns `{ window, since?, max_raw, nodes: { id, title?, type, folder, status, heat, reads, window_events, cited_by_tasks, last_read_at? }[], truncated, total_nodes }`.

---

## CLI

```bash
loredesk init [--template <name> | --list-templates] # new desk (empty or from starter template) or list available templates
loredesk                      # serve UI + API + MCP/HTTP (default 127.0.0.1:4747, ./lore.db)
loredesk connect [<client>]   # auto-detect or configure Claude Code, Cursor, Codex, Claude Desktop, Gemini CLI (--config, --no-verify, --client, --status, --dry-run, --rule, --url)
loredesk connect <actor>      # print local stdio snippets (or --print [<actor>]; add --url <base> [--rotate], --role sleeper)
loredesk status               # quick desk status: DB, server, counts, onboarding state, AI clients, next steps
loredesk doctor               # diagnose Node, DB, server, MCP handshake, port, and AI clients (exit 0/1)
loredesk version [--check]    # print version or check npm registry for updates (--check, --json)
loredesk upgrade [<version>]  # upgrade global npm/pnpm install via execFile (or print manual command for npx/docker/source; --yes, --json)
loredesk mcp --as agent:x     # MCP over stdio (or --url <base> --token <token> to proxy)
loredesk import [<path>] [--from okf|markdown|agents-md|obsidian|notion|confluence|github] [--on-conflict skip|overwrite] [--prefix <path>] [--dry-run]  # auto-detects CLAUDE.md/AGENTS.md, single .md, Markdown folders, Notion exports, Obsidian vaults, and OKF bundles (.zip/.tar.gz auto-strip a single root wrapper dir); idempotent re-runs by default
loredesk clone <source> [--force] [--allow-private] [--on-existing skip|update|error]  # clone a public desk URL, GitHub repo/subpath, archive, or OKF dir
loredesk export <dir>         # clean OKF bundle with index.md and log.md
loredesk push --remote <url> [--token <token>] [--db <path>] [--mode merge|replace] [--dry-run] [--connect <tool>] [--json]  # push local desk in memory to any remote Loredesk server
loredesk search <query>       # search concepts (--type, --limit, --as, --db | --url, --json)
loredesk write <id>           # create or update a concept (--title, --body|--file|stdin, --type, --tags, --status)
loredesk actor add <id>       # register actor (--name <display-name>, --print-token, --role sleeper)
loredesk actor list           # list registered actors (including display names)
loredesk actor role grant <actor> sleeper   # grant host-level role (never over REST/MCP)
loredesk actor role revoke <actor> sleeper  # revoke host-level role
loredesk actor role list [<actor>]          # list granted actor roles
loredesk acl set <actor> <prefix> <none|read|write>  # set path-prefix ACL (use '' for root, agent:anonymous for public-read; desk host --db only)
loredesk acl unset <actor> <prefix>         # remove path-prefix ACL rule (desk host --db only)
loredesk acl list [<actor>]                 # list path-prefix ACL rules and body-redaction status (desk host --db only)
loredesk acl redact-bodies [on|off]         # show or toggle optional body redaction for read-only ACL actors (desk host --db only)
loredesk timezone                           # show current desk timezone (default UTC; desk host --db only)
loredesk timezone set <IANA>                # set desk timezone for date-only/zoneless task times, e.g. Europe/Warsaw (desk host --db only)
loredesk timezone unset                     # unset desk timezone, reverting to UTC (desk host --db only)
loredesk tasks --mine         # quick look from the terminal
loredesk agents status [--stale-hours <n>] [--project <slug>] [--json]  # multi-agent coordination snapshot & waiting_on chains
loredesk task handoff <id> [--to <actor> | --release] [--note "..."] [--expect-owner <actor>] [--expect-version <n>] [--json]  # atomic task lease handoff
loredesk task done <id> [--result "..."] [--as human:<name>] [--db <path> | --url <url>] [--json]                                # directly complete an open/claimed task as human:*
loredesk task approve <id> [--result "..."] [--note "..."] [--as human:<name>] [--db <path> | --url <url>] [--json]              # approve a pending closure proposal and mark done
loredesk task dismiss <id> [--reason "..."] [--as human:<name>] [--db <path> | --url <url>] [--json]                             # dismiss a pending closure proposal without closing
loredesk task reorder <id1> <id2> ... [--start <n>] [--as <actor>] [--db <path> | --url <url>] [--json]                          # atomically assign sequential sort_order values to tasks/epics
loredesk history <id>         # revisions of a concept
loredesk diff <id> <v1> <v2>  # what changed
loredesk revert <c-id|id@v>   # undo a change or restore a concept version
loredesk tag <name>           # name the current state
loredesk sleep --status       # recent sleeps, running sleep, persisted triggers, next due, dream journal slugs
loredesk retention [status]   # show history retention & events archive config and last run (desk host --db only)
loredesk retention enable [--version-days <n>] [--event-days <n>] [--archive-dir <dir>]  # enable retention (off by default)
loredesk retention disable    # disable history retention
loredesk retention run [--dry-run | --apply] [--version-days <n>] [--event-days <n>] [--archive-dir <dir>] [--archive-file <path>]  # preview (default --dry-run) or apply retention
```

### Flags and environment variables

CLI flags always override `LOREDESK_*` environment variables:

| Flag | Env var | Default | Meaning |
|---|---|---|---|
| `--db <path>` | `LOREDESK_DB` | `./lore.db` | SQLite database path |
| `--port <port>` | `LOREDESK_PORT` | `4747` | HTTP port |
| `--host <host>` | `LOREDESK_HOST` | `127.0.0.1` | HTTP bind host (non-loopback enables `token` auth automatically) |
| `--auth <mode>` | – | – | Explicit HTTP auth mode (`local`, `token`, or `public-read`; `token` sets `--require-token`, `public-read` sets `--public-read`) |
| `--require-token` | `LOREDESK_REQUIRE_TOKEN` | `0` | Require Bearer token auth even on loopback (for `serve` and `mcp`, e.g. behind a reverse proxy or tunnel) |
| `--public-read` | `LOREDESK_PUBLIC_READ` | `0` | Allow anonymous read-only access (redacted, no drafts/scratch); writes require Bearer tokens (wins over `--require-token` / non-loopback `token`) |
| `--headless` | `LOREDESK_HEADLESS` | `0` | Headless API sidecar mode: disable static Web UI, `/p/*`, `/sitemap.xml`, and `/robots.txt` (returns JSON 404 with `Cache-Control: no-store`) |
| `--no-mcp` | `LOREDESK_NO_MCP` | `0` | Disable MCP Streamable HTTP endpoint at `/mcp` while keeping `/api/v1/*` active |
| `--public-rate-limit <rpm>` | `LOREDESK_PUBLIC_RATE_LIMIT` | `600` | Anonymous requests per minute per client IP in `public-read` mode (`0` disables; covers `/api/v1/*`, `/mcp`, `/p/*`, `/sitemap.xml`, and `/robots.txt`; token requests, `GET /api/v1/health`, and static UI assets are never limited) |
| `--public-url <url>` | `LOREDESK_PUBLIC_URL` | – | Public base URL (`http(s)` without credentials, query, or fragment; trailing slash stripped) for canonical, Open Graph, `/sitemap.xml`, and `/robots.txt` URLs in `public-read` mode; falls back to request origin when unset (set behind a reverse proxy since `Host` is client-controlled) |
| `--trust-proxy` | `LOREDESK_TRUST_PROXY` | `0` | In `public-read` mode, key anonymous rate limits by `CF-Connecting-IP` then left-most valid `X-Forwarded-For` IP (fallback socket IP). Enable **only** behind a trusted reverse proxy/tunnel that sets or overwrites those headers; otherwise clients can spoof IPs to bypass the rate limit |
| `--as <actor>` | `LOREDESK_AS` | – | Actor id (`agent:*` or `human:*`) for local stdio and CLI commands |
| `--agent-writes <mode>` | `LOREDESK_AGENT_WRITES` | `published` | `draft` or `published` |
| `--url <url>` | `LOREDESK_URL` | – | Base server URL for `connect` (checks target desk DB via `/api/v1/health` and verifies newly issued tokens), `status`, `doctor`, `mcp` stdio proxy, `search`, or `write` |
| `--token <token>` | `LOREDESK_TOKEN` | – | Bearer token for `status`, `doctor` (MCP handshake), `mcp` (embedded or proxy), `search`, `write`, and Codex/Cursor/script snippets |
| `--rotate` | – | `false` | Rotate an existing actor's token (with `connect --url`) |
| `--client <names>` | – | auto-detect | Comma-separated client list for `connect` (`claude-code`, `cursor`, `codex`, `claude-desktop`, `gemini-cli`; aliases `claude`, `gemini`) |
| `--config <path>` | – | client default | Override the target client config file path for `connect` (requires a single target client; rejected with `--print`) |
| `--no-verify` | – | `false` | Skip live MCP `initialize` handshake verification after `connect` writes configs (rejected with `--print` or `--status`) |
| `--print` | – | `false` | Print client setup snippets without modifying config files (with `connect`; defaults actor to `agent:assistant` when omitted) |
| `--rule` | – | `false` | Install or update managed Loredesk start-of-session rule markers (`CLAUDE.md`, `.cursor/rules/loredesk.mdc`, `AGENTS.md`) with `connect` |
| `--name <display-name>` | – | actor slug | Display name persisted on `actor add` or `connect` (shown in `actor list` text and `--json` output) |
| `--role <role>` | – | – | Grant a host-level role (e.g. `sleeper`) during `actor add` or `connect` |
| `--type <type>` | – | `Concept` (on `write` create) | Filter by OKF concept type on `search`, or set OKF `type` on `write` (preserves existing `type` on update when omitted) |
| `--limit <n>` | – | `10` | Maximum ranked hits returned by `search` (`1..50`) |
| `--title <title>` | – | – | Concept title for `write` |
| `--body <text>` | – | – | Markdown body for `write` (alternative: `--file <path>` or piped stdin) |
| `--file <path>` | – | – | Read Markdown body for `write` from a UTF-8 file (use `-` for stdin) |
| `--tags <t1,t2,...>` | – | – | Comma-separated tags for `write` |
| `--status <status>` | – | – | Concept status for `write` (`draft`, `published`, or `archived`); boolean switch on `sleep --status` and `connect --status` |
| `--template <name>` | – | – | Starter template for `init` (`business`, `dev`, `maintainer`, `personal`, `product-research`, `research`, `saas-engineering`, `sales`, `solo-founder`, `support`; see `docs/templates.md`) |
| `--list-templates` | – | `false` | List all available starter templates for `init` (human-readable or `--json`) without creating a database; cannot be combined with `--template` |
| `--allow-private` | `LOREDESK_CLONE_ALLOW_PRIVATE` | `0` (off) | Opt-in for `clone` to permit loopback/private HTTP(S) desk targets during local dev/tests; link-local/metadata, unspecified, multicast, and reserved IPs remain blocked |
| `--force` | – | `false` | Allow `clone` to import into a non-empty desk (honoring `--on-existing`), or force reindexing on `embed` |
| `--from <source>` | – | auto-detected | Override auto-detected import source format for `import`: `okf` (folder, `.zip`, or `.tar.gz`/`.tgz`), `markdown` (folder, single `.md`/`.markdown`, or `.zip`), `agents-md` (repo dir or file; `<path>` defaults to `.`), `obsidian`, `notion`, `confluence` (folder or `.zip`), or `github` (`owner/repo`, `github:owner/repo`, `https://github.com/owner/repo`, or local `.json`). When omitted, inspects `<path>` safely (without following symlinks) to detect `CLAUDE.md`/`AGENTS.md`/`.cursorrules`/`copilot-instructions.md`, single Markdown files, `.tar.gz`/`.tgz` archives (`okf`), `.zip` archives (Notion vs OKF vs Markdown, after single-root-dir stripping), Obsidian vaults (`.obsidian/`), unpacked Notion exports (32-hex IDs), OKF bundles (`index.md`/`log.md` or valid concept IDs with `type:`/`loredesk:`/`task:`/`project:` frontmatter), or Markdown folders |
| `--on-conflict <policy>` | – | – (defaults to `--on-existing update`) | Conflict policy for `loredesk import`: `skip` (maps to `onExisting: "skip"`, protecting existing concepts and closed tasks) or `overwrite` (maps to `onExisting: "update"`). Cannot be combined with `--on-existing` (`INVALID_INPUT`) |
| `--on-existing <strategy>` | – | `update` (`import`), `skip` (`clone`) | Conflict policy for existing concepts (`update`, `skip`, or `error`). For `import`, defaults to `update` so re-running is idempotent (unchanged files produce 0 updates/revisions; modified files increment version cleanly); cannot be combined with `--on-conflict` |
| `--prefix <path>` | – | – | Validated concept-id path prefix prepended to every imported concept id, section folder, and matching in-batch task reference (`import`) |
| `--state <state>` | – | `all` | GitHub issue state filter for `import --from github` (`open`, `closed`, or `all`) |
| `--github-token <token>` | `GITHUB_TOKEN` | – | Optional GitHub token for `import --from github` (`--token` and `LOREDESK_TOKEN` are never forwarded to GitHub; public repos work without a token) |
| `--dry-run` | – | `false` (`true` for `retention run`) | Preview `loredesk import` (read-only counts, warnings, and up to 10 sample ids/paths per create/update/skip bucket; zero DB writes), `loredesk connect` (unified diff, zero writes/backups/DB changes), or `loredesk retention run` without writing files or modifying SQLite (default for `retention run`; cannot be combined with `--apply`) |
| `--apply` | – | `false` | Execute `loredesk retention run` (requires retention to be enabled first) |
| `--version-days <n>` | – | `30` | Integer day cutoff (`1..36500`) for squashing non-protected concept revisions to daily points |
| `--event-days <n>` | – | `90` | Integer day cutoff (`1..36500`) for archiving events to JSONL and pruning them from `events` |
| `--archive-dir <dir>` | – | – | Host directory where `loredesk retention run --apply` writes `events-archive-<YYYY-MM-DD>-seq-<first>-<last>.jsonl` |
| `--archive-file <path>` | – | – | Explicit JSONL output path for `loredesk retention run --apply` (overrides `--archive-dir`; never overwrites an existing file) |
| `--json` | – | `false` | Machine-readable JSON output |
| `--sleep-every <duration>` | `LOREDESK_SLEEP_EVERY` | off | Emit `sleep.due` when this duration (e.g. `30m`, `6h`, `24h`, `7d`) has elapsed since the last committed sleep (or desk creation/first tick) |
| `--sleep-after <n>` | `LOREDESK_SLEEP_AFTER` | off | Emit `sleep.due` when at least `N` non-sleep changes have occurred since the last committed sleep |
| `--sleep-max-ops <n>` | `LOREDESK_SLEEP_MAX_OPS` | `200` | Maximum staged ops per sleep cycle (recorded on the `sleeps` row at `sleep_begin`) |
| `--sleep-protect <mode>` | `LOREDESK_SLEEP_PROTECT` | `human` | `human` (default) or `none`; `none` disables only human-author protection while draft protection always stays active |
| `--sleep-reads-scratch` | `LOREDESK_SLEEP_READS_SCRATCH` | `0` (off) | Opt-in: allow the sleeper to read non-expired `agent:*` (`agent` and `task` scope) scratchpads as `scratch_candidates` and stage `promote` ops creating new `draft` concepts; off by default, recorded on each `sleeps` row and persisted for `loredesk sleep --status` |
| – | `LOREDESK_ADMIN_TOKEN` | – | Idempotently bootstrap a `human:*` admin Bearer token at server start (at least 16 chars; stored only as SHA-256 hash, never returned or logged) |
| – | `LOREDESK_BOOTSTRAP_ACTOR` | `human:admin` | Target `human:*` actor id for `LOREDESK_ADMIN_TOKEN` bootstrap |
| – | `LOREDESK_WEBHOOK_ALLOW_PRIVATE` | `0` (off) | Opt-in: permit loopback and private network webhook targets (for local runtimes); link-local/metadata, unspecified, and multicast/reserved targets remain blocked |
| – | `LOREDESK_NOTIFY_SLACK_URL` | – | Idempotently auto-register a `blocking_human` Slack incoming webhook at server start (never logged) |
| – | `LOREDESK_NOTIFY_DISCORD_URL` | – | Idempotently auto-register a `blocking_human` Discord webhook at server start (never logged) |
| – | `LOREDESK_NOTIFY_TELEGRAM_URL` | – | Idempotently auto-register a `blocking_human` Telegram bot webhook at server start (never logged) |
| – | `LOREDESK_NOTIFY_NTFY_URL` | – | Idempotently auto-register a `blocking_human` ntfy notification webhook at server start (never logged) |
| – | `LOREDESK_NOTIFY_EMAIL_URL` | – | Idempotently auto-register a `blocking_human` SMTP email webhook at server start (never logged) |
| – | `LOREDESK_NOTIFY_WEBHOOK_URL` | – | Idempotently auto-register a `blocking_human` generic webhook at server start (never logged) |
| – | `LOREDESK_NOTIFY_SECRET` | – | Optional shared signing secret for `LOREDESK_NOTIFY_*` auto-registered webhooks (never logged) |
| – | `LOREDESK_GIT_SYNC_URL` | – | Optional remote Git URL to configure OKF bundle mirroring on server start (see `docs/git-sync.md`) |
| – | `LOREDESK_GIT_SYNC_BRANCH` | `main` | Target Git branch for OKF bundle mirroring |
| – | `LOREDESK_GIT_SYNC_SUBDIR` | `""` | Optional relative subdirectory inside the mirrored Git repository |
| – | `LOREDESK_GIT_SYNC_TOKEN` | – | Optional HTTPS auth token for Git sync (passed via ephemeral `0o700` `GIT_ASKPASS`; never logged) |
| – | `LOREDESK_GIT_SYNC_ENABLED` | `1` | Enable (`1`/`true`) or disable (`0`/`false`) Git sync when `LOREDESK_GIT_SYNC_URL` is set |
| – | `LOREDESK_GIT_SYNC_INCLUDE_DRAFTS` | `0` | Include `draft` concepts in mirrored Git sync OKF bundles |
| – | `LOREDESK_GIT_SYNC_ALLOW_LOCAL` | `0` | Opt-in: permit `file://` or local filesystem Git remotes |
| – | `LOREDESK_GIT_SYNC_ALLOW_PRIVATE` | `0` | Opt-in: permit loopback/private HTTPS or SSH Git remotes (link-local/metadata remain blocked) |

### Quick status (`loredesk status`)

`loredesk status [--db <path>] [--port <port>] [--host <host>] [--url <url>] [--token <token>] [--json]` prints a fast (<1s locally) non-mutating overview of the desk without ever creating a database file if missing.

- **Modes:** operates in `local` mode (default, inspecting `--db` strictly read-only via `node:sqlite`) or `remote` mode when `--url` / `LOREDESK_URL` is set.
- **Database inspection:** never creates or migrates SQLite files. When a local DB exists and is readable, reads `concepts` count, `tasks` counts (`total`, `open`, `waiting_on`, `blocked`), `actors` count, `connected_agents` count, `desk_id`, `schema_version` (`schema_migrations` count), and computes `onboarding` (`"empty" | "partial" | "ready"`). Corrupt or unreadable databases are reported gracefully without crashing.
- **Server & client detection:** checks explicit `--url`, `<dbPath>.server.json` sidecar, or `http://<probeHost>:<port>/api/v1/health` (`500ms` timeout, `redirect: "error"`, verifying `desk_id` against the local DB when present) and inspects detected local AI clients via `connect --status` (`claude-code`, `cursor`, `codex`, `gemini-cli`).
- **JSON output (`--json`):** `{ version, mode, db, server, counts, onboarding, clients, next_steps }` where `next_steps` lists actionable copy-pasteable commands (`loredesk init`, `loredesk serve`, `loredesk import`, `loredesk connect`) whenever the DB is missing, the server is stopped, the desk is empty, or detected clients are disconnected/outdated. Exits `0` on valid invocations.
- **Secret redaction:** all output (text, `--json`, hints, and stderr) recursively redacts `ld_*` tokens, `Bearer ...` credentials, URL userinfo (`scheme://user:pass@host` → `scheme://user:[REDACTED]@host`, `scheme://user@host` → `scheme://[REDACTED]@host`), sensitive URL query parameters (`token`, `password`, `secret`, `api_key`, `apikey`), and exact values from `--token`, `LOREDESK_TOKEN`, `LOREDESK_ADMIN_TOKEN`, and `GITHUB_TOKEN`.

### Diagnostics (`loredesk doctor`)

`loredesk doctor [--db <path>] [--port <port>] [--host <host>] [--url <url>] [--token <token>] [--json]` runs 6 structured health checks with actionable fix hints and never creates a missing database file:

1. **`node_version`:** verifies Node.js `>= 22.16.0`.
2. **`database`:** in `remote` mode passes automatically; in `local` mode verifies parent directory, non-directory path, file existence, read/write permissions (`R_OK | W_OK`), read-only `PRAGMA quick_check`, `schema_migrations` count, and `desk_id`.
3. **`server`:** probes `GET <target>/api/v1/health` (`1500ms` timeout, `redirect: "error"`), verifying HTTP `200` with `{ ok: true }` and matching `desk_id` in local mode (failing if another Loredesk database is served on that URL).
4. **`mcp`:** when `server` passes, sends a JSON-RPC 2.0 `initialize` `POST` to `<target>/mcp` (`Accept: application/json, text/event-stream`, `redirect: "error"`, with `Authorization: Bearer <token>` when provided), parses JSON or SSE responses, verifies `result.serverInfo`, and surfaces targeted fix hints on HTTP `401` (auth required) or `404` (`--no-mcp`).
5. **`port`:** skipped in `remote` mode; in `local` mode passes when the target port is served by this Loredesk server or free to bind, and fails on `EADDRINUSE` or another Loredesk database occupying the port with a `loredesk serve --port <port+1>` hint.
6. **`clients`:** checks detected AI clients (`claude-code`, `cursor`, `codex`, `gemini-cli`) against the expected local DB or remote `<url>/mcp` target: `fail` if any detected client is `outdated` or `error`, `pass` if all detected clients are `connected`, and `warn` if some detected clients are `disconnected` or none are detected.

- **JSON output (`--json`):** `{ ok, exit_code, version, mode, summary: { pass, warn, fail }, checks: [{ id, name, status, detail, hint? }] }`.
- **Exit codes:** `0` when `summary.fail === 0` (warnings alone still exit `0`), `1` when `summary.fail > 0`.
- **Secret redaction:** applies the same strict recursive redaction as `loredesk status` across stdout, stderr, fix hints, and `--json`.

### Version checks & self-upgrade (`loredesk version --check`, `loredesk upgrade`, `/settings`)

Local self-hosted Loredesk instances can check for new releases on npm (`https://registry.npmjs.org/loredesk/latest`, 6h in-memory cache, 3s timeout, graceful offline fallback) and upgrade in place for global npm/pnpm installs (`npm-global`, `pnpm-global`) while offering copyable manual commands for `npx`, `docker`, and `source` runs (`managed` disables update UI completely).

- **Security & gating:** `allowSelfUpgrade` defaults to `false` in `createApp(...)` and is enabled by default only in local Node server mode (`authMode === "local"`). `GET /api/system/update` and `POST /api/system/upgrade` always set `Cache-Control: no-store`, are protected by local-mode CSRF and JSON `Content-Type` middleware, and return `403 FORBIDDEN` when disabled, in `public-read` mode, for anonymous callers, for `agent:*` actors, for `human:*` actors with restrictive ACL rules, or when an OAuth token lacks the required scope (`mcp:write` for `POST /api/system/upgrade`). Registry fetches set `redirect: "error"`, target and registry versions are validated strictly against `/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/`, concurrent cold-cache upgrades are serialized to return `409 CONFLICT` to losing callers, and package managers run strictly via `node:child_process` `execFile` without `shell: true`.
- **CLI parity:** `loredesk version [--check] [--json]` prints the installed version or queries npm for updates; `loredesk upgrade [<version>] [--to <version> | --target <version> | --version <version>] [--yes] [--json]` runs the same `execFile` upgrade path for `npm-global`/`pnpm-global` or prints `recommended_command` and exits `0` for `npx`/`docker`/`source`/`managed`. During `loredesk serve`, a successful Web UI self-upgrade closes the server gracefully and spawns a detached replacement process preserving CLI flags (`--db`, `--port`, etc.).
- **Web UI (`/settings`):** the sidebar header displays a persistent monospace version badge (`.sidebar-version-badge`, e.g. `v0.6.0`, sourced from `/api/v1/health` and hidden until known) that links to `/settings` when update UI is enabled and renders as a muted non-interactive `<span>` otherwise. In writable `local` mode only, the UI checks `GET /api/system/update` once in the background (hiding all update chrome on `403`/`404` or `install_method: "managed"`), shows a dismissible `.sidebar-update-pill` (`localStorage["loredesk.dismissedUpdateVersion"]`) and a Settings gear button in `.sidebar-actor-row`, and renders the flat **Version & Updates** card at `/settings` with inline confirmation (no modals), active agent claim awareness, 3-step install/restart/reconnect progress polling `/api/v1/health`, post-reload `Updated to vX.Y.Z` banner (`sessionStorage["loredesk.justUpgraded"]`), manual upgrade command blocks, and `EACCES`/offline error recovery. The General tab at `/settings` also renders a flat **Export desk** section that downloads the full OKF bundle from `GET /api/v1/export` as `loredesk-export-YYYY-MM-DD.tar.gz` (using the active Bearer token or `x-loredesk-actor` header, showing inline `role="alert"` errors on failure, and rendering fail-closed with a disabled button for read-only viewers).
- **Local OSS sidebar banner (`OssCloudBanner`) & `/api/v1/health` fields:** `GET /api/v1/health` (and `/api/health`) additionally includes `local_vault: boolean` (`options.allowLocalVault === true`) and, **only** when `auth === "local"` and `local_vault === true`, includes `counts: { okf_pages, tasks }` (published + draft non-task OKF concepts and tasks; omitted in `token`, `public-read`, and hosted instances with `allowLocalVault: false`). In the local writable Web UI (`auth === "local"`, `local_vault === true`, not read-only), a flat, dismissible sidebar card (`OssCloudBanner`, placed between Settings and the actor footer, linking to `https://loredesk.ai`) renders fail-closed only when undismissed (`localStorage["loredesk.oss.cloudBannerDismissed"] !== "1"`), at least 72 hours after first local open (`localStorage["loredesk.oss.firstSeenAt"]`), and the desk has at least 5 OKF pages or 3 tasks.

### Git sync (`loredesk git-sync`)

Optional one-way OKF bundle mirror to a Git repository on publish (see [`docs/git-sync.md`](git-sync.md)). Configuration is stored in the singleton `git_sync_config` table (`024_git_sync.sql`) and exposed via CLI (`loredesk git-sync status | configure | run | disable`), REST (`/api/v1/git-sync`, `/api/v1/git-sync/run`), Web UI (**Settings → General & Updates**), and startup environment variables (`LOREDESK_GIT_SYNC_*`).

- **Publish trigger & coalescing:** `GitSyncDispatcher` polls `hasPendingPublishEvents()` on a background interval (default `1000ms`) and receives immediate `notifyPublish()` hints from REST publish mutations. Syncs trigger on `concept.written` (for non-drafts unless `include_drafts: true`), `concept.status_changed` (to or from `published`, or any transition when `include_drafts: true`), `change.reverted`, `sleep.committed`, `sleep.proposal.approved`, and `sleep.proposal.reverted`. Overlapping triggers and concurrent `syncNow()` calls are serialized and coalesced so at most one Git operation runs at a time while always capturing the latest published state.
- **Bundle fidelity & idempotency:** Exports via `renderBundle()` (preserving `index.md`, `log.md`, and `loredesk.salience` / `loredesk.links` frontmatter), removes stale files inside the target `subdir` without touching `.git` or files outside `subdir`, and returns `status: "noop"` with no empty commit when the exported bundle is unchanged.
- **Auth & security model:** All REST routes require an unrestricted `human:*` admin (denied anonymously with `403 PUBLIC_READ_ONLY`, denied to `agent:*` and ACL-restricted humans with `403 FORBIDDEN`) and set `Cache-Control: no-store`. `auth_token` is write-only (only `has_auth_token: boolean` is returned) and passed via an ephemeral `0o700` `GIT_ASKPASS` helper script in a `0o700` temp directory (never in argv, remote URLs, or `.git/config`). Git runs strictly via `execFile` (never a shell) with `-c protocol.ext.allow=never`, `-c core.hooksPath=/dev/null`, `-c core.symlinks=false`, `-c credential.helper=`, and `-c protocol.file.allow=never` (unless `allow_local_remote: true`). Remote URLs, branch names, subdirs, author fields, and commit messages are strictly validated, and all outputs/errors are scrubbed by `redactGitCredentials()`.

### History retention & events archive (`loredesk retention`)

Optional host-only maintenance (`loredesk retention`, refuses `--url`, never exposed over REST, MCP, or anonymous `public-read`) that bounds SQLite growth without losing significant history. **Off by default** (`enabled: false`): `loredesk retention run --apply` fails with `INVALID_INPUT` until enabled via `loredesk retention enable`, while `loredesk retention run` (defaulting to `--dry-run`) works read-only at any time without modifying the database or writing files.

Configuration is persisted in `desk_settings` under key `retention_config` (`{ enabled: false, version_days: 30, event_days: 90, archive_dir: null }` by default; `version_days` and `event_days` must be integers in `1..36500` (`MAX_RETENTION_DAYS = 36500`), and `archive_dir` must be `null` or a non-empty path without NUL bytes), and the last applied run summary is stored under `retention_last_run`.

- **Version squashing (`> version_days`, default 30 days):**
  - A concept revision is **protected (never removed)** if any of the following holds:
    1. It is the latest/current revision of the concept (`version = MAX(version)`).
    2. Its change timestamp is within the retention window (`changes.at >= version_cutoff`).
    3. It is a `published` revision (`snapshot IS NOT NULL` and `status = 'published'`).
    4. It is a tombstone revision (`snapshot IS NULL`), preserving creation/deletion incarnation boundaries.
    5. Its `change_id` is referenced by `tags(change_id)`, **or** for any tag `T(change_id = tc)` it is the latest revision of that concept with `change_id <= tc` (preserving exact byte-for-byte `as_of(<tag>)` reconstruction for every concept on the desk).
    6. Its `change_id` is referenced by `sleeps(change_id)`, `change_meta(change_id)`, `scratch_promotions(change_id)`, or `changes(reverts)` (both reverted changes and revert changes with `kind = 'revert'`).
  - For revisions strictly older than `version_cutoff`, revisions are grouped per concept per UTC day (`changes.at[0..9]`): each UTC day keeps its **highest-version revision** (the daily retained point) plus every protected revision on that day; all other revisions on that day are initially marked for squashing.
  - **Atomic `change_id` retention closure:** after per-concept classification, if any revision of a `change_id` is kept for any reason (latest, within-window, published, tombstone, daily retained point, tag, sleep, revert, `change_meta`, `scratch_promotions`), all revisions of that `change_id` across every concept it touched are un-squashed (iterated to a fixpoint). Multi-concept changes therefore stay complete for `as_of(c-<n>)` and `revert c-<n>`, and concepts whose squash set becomes empty after closure are not counted as affected.
  - **Delta-chain re-anchoring & revert safety:** after closure, before deleting any squashed revisions of a concept, all bodies of that concept are reconstructed in one forward pass, and every retained delta revision whose delta chain was broken by a deletion is materialized into `blobs` (`INSERT OR IGNORE`) and updated to `body_hash = <sha256>, body_delta = NULL`. Sleep dream-packet revert resolution and `<id>@<v>` reverts handle non-contiguous retained version numbers seamlessly. For `revert c-<n>`, restoring "did not exist" (writing a tombstone) is permitted only when `min_v === 1` (the concept was created in `c-<n>`); if `min_v > 1` and no retained revision with `version < min_v` exists because the predecessor was squashed by history retention, `revert c-<n>` refuses with `INVALID_INPUT` without writing anything (while reverting to any retained version via `<id>@<version>` remains possible).
  - Inside the same transaction, orphaned `changes` rows from squashed revisions with zero remaining references across `concept_revisions`, `tags`, `sleeps`, `change_meta`, `scratch_promotions`, and `changes.reverts`, and orphaned `blobs` rows unreferenced by any `concept_revisions.body_hash`, are pruned.
- **Events archiving (`> event_days`, default 90 days):**
  - Selects events with `events.at < event_cutoff` ordered by `seq ASC`, skipping any event that has an active `webhook_deliveries` row (`status IN ('pending', 'delivering')`, reported as `events_skipped_active_webhooks`).
  - When archivable events exist, requires an archive destination (`--archive-file`, `--archive-dir`, or configured `archive_dir`) and writes a UTF-8 JSONL archive **before** starting the database transaction. Each line is `{ seq, at, actor, kind, concept_id, payload, lease_owner? }` (`payload` parsed as JSON when valid, otherwise raw string; `lease_owner` included only when non-null).
  - The filesystem writer rejects NUL bytes, symlink targets or symlink parent components (`lstat`), and existing target files (never overwriting an existing archive), writes via `fsync` to a temporary file, and publishes atomically (`link`/`unlink`). Default filename in `archive_dir`: `events-archive-<YYYY-MM-DD>-seq-<firstSeq>-<lastSeq>.jsonl`.
  - If archive writing fails, the database transaction never runs and SQLite remains untouched. Once archive writing succeeds, a single transaction applies version squashing, deletes terminal `webhook_deliveries` (`delivered`/`failed`) for the archived `event_seq`s, deletes the archived `events` rows, and records `retention_last_run`.

### Importers (auto-detect & `--from`)

`loredesk import [<path>] [--from <okf|markdown|agents-md|obsidian|notion|confluence|github>] [--on-conflict skip|overwrite | --on-existing update|skip|error] [--prefix <path>] [--state open|closed|all] [--github-token <token>] [--dry-run]` imports from local folders, single files, `.zip` / `.tar.gz` / `.tgz` archives, or GitHub issues as **one atomic, revertible `import` change** through `ChangeService` (default log message `import <source> <label>`). When `--from` is omitted, `detectImportSource` safely inspects `<path>` (rejecting NUL bytes and root symlinks, never following nested symlinks, bounded by depth/entry limits) to select `agents-md` (single `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, or `copilot-instructions.md`), `markdown` (single `.md`/`.markdown`, plain Markdown folder, or non-Notion/non-OKF `.zip`), `obsidian` (root `.obsidian/` directory), `notion` (directory or `.zip` with Notion 32-hex ID suffixes separated by whitespace, `_`, or `-`), or `okf` (`.tar.gz`/`.tgz` archives, `.zip` archives whose single-root-stripped files contain root `index.md`/`log.md` or OKF frontmatter `type:`/`loredesk:`/`task:`/`project:`, or directories with root `index.md`/`log.md` or valid lowercase-hyphenated `.md` files with OKF frontmatter). When importing `.zip` or `.tar.gz`/`.tgz` archives for OKF (CLI `importBundle` and REST `POST /api/v1/import`) as well as `.zip` archives for `markdown` and `obsidian`, a single common top-level wrapper directory is automatically stripped via `stripSingleTopLevelDir` (ignoring macOS junk paths `__MACOSX/`, `.DS_Store`, `._*`), while preserving paths verbatim whenever any non-junk file sits at root depth 0 or multiple distinct top-level directories exist. `loredesk import` defaults to `--on-existing update` (equivalent to `--on-conflict overwrite`), making repeated imports idempotent (`unchanged` files emit no new revisions or change rows, while modified files cleanly update to the next version); passing `--on-conflict skip` preserves existing concepts and already-closed tasks without mutating them (combining `--on-conflict` and `--on-existing` is rejected with `INVALID_INPUT`). No Markdown files are written to disk during conversion.

- **Common rules & provenance:** source paths are deterministically slugified to valid OKF concept IDs (ASCII-folded, lowercased, OKF-reserved `index`/`log` suffixed as `index-page`/`log-page`, collisions resolved deterministically with `-2`, `-3`, … and `ID_COLLISION` warnings). Every external importer attaches `extra.provenance` (`{ source, source_key, source_path?, source_url?, imported_at, source_hash }`, with `source_hash` as `sha256:<64-hex>`). Re-imports match existing concepts by `extra.provenance.source_key` (never creating duplicates even if paths/prefixes change) and compare state ignoring `extra.provenance.imported_at`, so unchanged re-imports produce 0 updates, 0 new revisions, and no change row. Internal links are rewritten to relative `.md` links resolved by `links.ts`; broken links emit `BROKEN_LINK` warnings without failing the import. Binary attachments are not stored: inline embeds become `[attachment: <filename>]` placeholders and each skipped file is reported on stderr (`skipped <path>: <reason>`) and in `--json` (`skipped_sources: [{ path, reason }]`).
- **Prefix (`--prefix <path>`) & dry-run (`--dry-run`):** `--prefix` strips leading/trailing `/`, validates via `validateConceptId` (rejecting empty, invalid, traversal, or reserved `index`/`log` segments), and prepends `<prefix>/` to imported concept IDs, section folders, and matching in-batch task references (`parent`, `blocks`, `depends_on`, `project`). `--dry-run` executes full parsing, prefixing, source-key matching, `onExisting` validation, unchanged detection, and read-only broken-link checking without opening a write transaction or writing any SQLite rows, returning `dry_run: true`, `change: undefined`, accurate counts, and `samples: { create, update, skip }` (up to 10 sorted entries each).
- **Markdown (`--from markdown`):** imports folders of `.md`/`.markdown` files (skipping hidden entries, `__MACOSX`, and `node_modules`), single `.md`/`.markdown` files, or `.zip` archives. Parses YAML frontmatter (preserving unknown keys in `extra`), falls back to leading `# Heading` H1 (removing the redundant H1) or filename for `title`, resolves both `[[wikilinks]]` and relative Markdown links (exact path → relative path → basename → alias, case-insensitive), reports unresolved links as `BROKEN_LINK` warnings rather than dropping them, sanitizes raw HTML/unsafe URLs, and records `extra.provenance` with `source: "markdown"` and `source_key: "markdown:<path>"`.
- **Agent instructions (`--from agents-md`):** `<path>` defaults to `.` when omitted. Scans `CLAUDE.md`, `AGENTS.md`, `README.md` (case-insensitive, skipping hidden dirs and `node_modules`/`dist`/`build`/`coverage`), `.cursor/rules/**/*.{mdc,md}`, `.cursorrules`, and `.github/copilot-instructions.md` (or a single file), never reading `.env*` or arbitrary hidden files. Maps paths to clean deterministic concept IDs (`claude-md`, `agents-md`, `readme`, `cursor-rules/<slug>`, `cursor-rules/cursorrules`, `copilot-instructions`), defaults type to `Guideline` for instruction files and `Concept` for `README.md` (overridable via `--default-type` or frontmatter `type`), preserves `.mdc` frontmatter (`description`, `globs`, `alwaysApply`), adds semantic tags (`agent-instructions` + `claude`/`agents`/`cursor-rules`/`copilot`, or `readme`), resolves links, sanitizes HTML/URLs, and records `extra.provenance` (`source: "agents-md"`).
- **GitHub issues (`--from github`):** imports from `owner/repo`, `github:owner/repo`, `https://github.com/owner/repo`, or a local `.json` array of issue objects. Works without a token for public repositories; optional auth uses `--github-token`, `GITHUB_TOKEN`, or `gh auth token` fallback (`--token` is the Loredesk bearer token and is never forwarded to GitHub, nor is `LOREDESK_TOKEN`). Paginates `GET /repos/{owner}/{repo}/issues` via `Link: rel="next"` (or page increment) up to 2,000 issues by default, follows HTTP redirects manually with same-origin enforcement (max 5 hops, loop detection, refusing cross-origin and opaque redirects), filters out pull requests unless opted in, respects `--state open|closed|all` (default `all`), and surfaces clear `RATE_LIMITED` errors on HTTP 403/429 with reset time and strict secret redaction (never leaking tokens into errors, logs, or concept data). Concept IDs are `github/<owner>/<repo>/issue-<n>`; defaults to `type: Task` (`open` → `open`, `closed` → `done`, `task.refs` pointing to GitHub) or `Concept` when `mode: "concept"`, maps labels to `tags`, links `#<n>` cross-references to other imported issues in the same repo, prepends `Source: [#<n>](<html_url>)`, sanitizes HTML/URLs, and stores `extra.github` + `extra.provenance` (`source_key: "github:<owner>/<repo>#<n>"`, `source_url`, `source_hash`).
- **Obsidian (`--from obsidian`):** converts `.md` notes, mapping YAML `tags`/`tag` and inline `#tags` (outside code/headings/URLs) into OKF `tags`, preserving `aliases`/`alias` and unknown frontmatter keys in `extra`, resolving wikilinks (`[[Note]]`, `[[Note|Label]]`, `[[Note#Heading|Label]]`, `![[Note]]`) by exact path → basename → alias (case-insensitive), recording `extra.provenance`, and skipping `.canvas` and binary attachments.
- **Notion (`--from notion`):** imports Notion "Markdown & CSV" exports (automatically unpacking one level of nested `Export-…-Part-1.zip` archives under one shared resource budget), stripping 32-hex ID suffixes preceded by whitespace, `_`, or `-` (while preserving bare 32-hex names), preserving parent/child hierarchy, extracting leading `# Title` and database row `Key: Value` properties (`Tags` → `tags`, rest → `extra.notion`), converting `.csv` databases (preferring `_all.csv`; skipping individual `.csv` files over 256 columns, 200,000 rows, or 1,000,000 cells into `skipped_sources` without aborting the import) to GFM tables with title-column links to row concepts, recording `extra.provenance`, and skipping `.html` files with a message directing users to Markdown & CSV export.
- **Confluence (`--from confluence`):** imports Confluence Data Center/Server HTML space exports, turning `index.html` into the space home concept (slugified space name, never `index`), building parent paths from `ol#breadcrumbs` (excluding the space root), converting `#main-content` with a built-in safe HTML→Markdown converter (stripping page metadata banners and the `Attachments:` section), rewriting internal `<Title>_<pageId>.html` / `<pageId>.html` links, silently skipping `styles/` and `images/`, reporting `attachments/`, and recording `extra.provenance`.
- **Safety & limits:** folder walks use `lstat` plus `realpath` root containment (rejecting NUL bytes, `..` components, and symlinks as `symlink not followed`); ZIP archives enforce zip-slip (`..`, absolute, Windows drive, NUL, symlink), normalized duplicate-path deduplication (keeping the first copy and reporting later duplicates in `skipped_sources`), duplicate local-header offset skipping (`duplicate local header offset`), declared uncompressed-size verification (`declared size mismatch`, alongside CRC-32 verification), encrypted/unsupported method checks, and bounded deflate `maxOutputLength` zip-bomb checks that charge every inflated byte (including aborted or skipped entries) against one cumulative budget shared across outer and nested part archives; all importers use linear-time sanitization to strip `<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<noscript>`, `<template>`, `<svg>`, `<form>`, `on*` event attributes, `srcdoc`, raw unsafe anchors/autolinks, and unsafe URLs (decoding HTML entities with/without `;` and bounded percent-encoding; rejecting `javascript:`/`data:`/`vbscript:`, protocol-relative `//`, and backslash-containing relative URLs across Markdown links including `[x](<url>)`, HTML, and Notion CSV cells); HTML parsing caps nesting depth at 512 (flattening deeper content) with linear tag closing and iterative traversal/rendering, and HTML→Markdown conversion neutralizes unsafe Markdown links/images and backslash-escapes `<` (`\<`) in text nodes and attribute-derived text outside `<code>`/`<pre>` so entity-encoded HTML/autolinks stay literal CommonMark text. Imported concepts get status `published` by default (matching OKF import, so they appear on `/p` and `/sitemap.xml` under `--public-read`). Resource caps: max 20,000 imported files, 40,000 processed ZIP central-directory entries, 32 MiB per file, 256 MiB total inflated/uncompressed bytes, max directory depth of 32 (`MAX_SOURCE_DEPTH`), and per-CSV caps of 256 columns / 200,000 rows / 1,000,000 cells. See [`docs/importers.md`](importers.md) for per-source examples.

### Cloning a public desk (`loredesk clone`)

`loredesk clone <source> [--force] [--allow-private] [--on-existing skip|update|error] [--db <path>] [--as <actor>] [--json]` imports a public OKF bundle into a local desk as one atomic, revertible `import` change through `ChangeService` with `extra.provenance` attached to every cloned concept:

- **Sources:**
  - Public desk HTTPS URL (e.g. `https://kb.example.com`, `https://kb.example.com/p/`, or direct `https://kb.example.com/p/bundle.tar.gz`). Only `http:`/`https:` without embedded credentials are permitted; base desk URLs reject query/fragment strings, strip trailing `/p` or `/p/` and slashes, and append `/p/bundle.tar.gz`.
  - GitHub repository OKF bundles: `github:owner/repo`, `github:owner/repo@ref`, `github:owner/repo/subpath`, `github:owner/repo@ref/subpath`, `https://github.com/owner/repo`, `https://github.com/owner/repo/tree/<ref>`, and `https://github.com/owner/repo/tree/<ref>/<subpath>`. Resolves to `https://codeload.github.com/<owner>/<repo>/tar.gz/<ref|HEAD>`, strips the single top-level `<repo>-<sha>/` archive prefix, filters to `<subpath>/` when given (failing clearly if the subpath has no Markdown files), keeps `.md` files only, and records `source_url` pointing to GitHub.
  - Local `.tar.gz` or `.tgz` OKF bundle archive.
  - Local OKF bundle directory (walked with `lstat` + `realpath` containment rejecting NUL bytes, unsafe entry names, and escaping symlinks).
- **Non-empty desk protection & provenance:** before writing, `clone` checks `SELECT COUNT(*) AS count FROM concepts`. Empty desks (new or initialized via `loredesk init`) clone without `--force`. Non-empty desks refuse with exit code `1` unless `--force` is passed (which then honors `--on-existing`, defaulting to `skip`). Every imported concept records `extra.provenance` (`{ source: "loredesk-clone", source_key, source_url?, source_path, imported_at, source_hash }`), so re-cloning identical content with `--force --on-existing update` is idempotent (`unchanged > 0`, zero new revisions).
- **Safety & limits:** remote fetches enforce HTTPS and reuse the webhook SSRF validator (`assertSafeWebhookUrl`) to block loopback, private, CGNAT, link-local/metadata, unspecified, multicast, and reserved IPs unless `--allow-private` / `LOREDESK_CLONE_ALLOW_PRIVATE=1` is set (which still keeps link-local/metadata, unspecified, multicast, and reserved IPs blocked). Redirects use `redirect: "manual"` with up to 3 hops, re-validating every redirect `Location` URL before following, plus a 30s timeout and a 50 MiB bounded stream cap. Archive extraction (`extractTarGz`) uses `node:zlib` `gunzipSync` with fail-closed limits (50 MiB compressed, 100 MiB total extracted, 10,000 files, 10 MiB per file), verifies USTAR header checksums, rejects symlinks, hardlinks, devices/FIFOs, path traversal (`..`), absolute paths, backslashes, NUL bytes, and duplicate paths, and skips directories and PAX extended headers safely.

### Pushing a local desk to a remote server (`loredesk push`)

`loredesk push --remote <url> [--token <token> | LOREDESK_REMOTE_TOKEN] [--db <path>] [--mode merge|replace] [--dry-run] [--connect <tool>] [--json]` exports a local SQLite desk purely in memory as an OKF `.tar.gz` archive (including drafts, without creating temporary files on disk or mutating the local database) and uploads it to any remote Loredesk server exposing `POST /api/v1/import`:

- **Flags & modes:**
  - `--remote <url>` (required): base URL of the target Loredesk server (trailing slashes normalized). Uploads to `<remote>/api/v1/import?onExisting=update&mode=<mode>`.
  - `--token <token>` or `LOREDESK_REMOTE_TOKEN`: admin Bearer token for the remote server. Explicit `--token` takes precedence over `LOREDESK_REMOTE_TOKEN`; `push` never falls back to `LOREDESK_TOKEN` so a local desk token is never accidentally sent to a remote server.
  - `--db <path>`: local SQLite database path (default `./lore.db`; fails clearly if the file does not exist instead of creating an empty database).
  - `--mode merge|replace` (default `merge`): `merge` updates matching concepts and keeps other concepts on the remote server; `replace` atomically tombstones existing remote concepts absent from the pushed bundle in the same revertible `import` change.
  - `--dry-run`: validates all flags/URLs and builds the in-memory `.tar.gz` bundle, then prints the summary (`remote`, `endpoint`, `mode`, `pages`, `tasks`, `events`, `archive_bytes`, `archive_size`) without sending any HTTP request or executing `--connect`.
  - `--connect <tool>`: optional (`claude-code | cursor | codex | claude-desktop | gemini-cli | all`). Validated up front and executed only after a successful push (never on `--dry-run` or failed push) to write remote MCP client configuration pointing to `<remote>/mcp`.
  - `--json`: prints machine-readable JSON output.
- **HTTPS & SSRF validation:** rejects non-`http:`/`https:` schemes, embedded credentials (`user:pass@`), query strings, and hash fragments. `http://` is permitted only for explicit loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). Any other host requires `https://` and blocks metadata hostnames (`metadata.google.internal`, `metadata.goog`, `instance-data`) as well as private, CGNAT, link-local, loopback (`127.0.0.0/8` other than `127.0.0.1`), unspecified, multicast, reserved, and IPv4-mapped IPv6 (`::ffff:...`) IP literals. HTTP requests set `redirect: "error"` (preventing redirect-based SSRF and `Authorization` header leakage) and a 60s timeout.
- **Token secrecy:** the push token (both raw and URL-encoded forms) is strictly redacted as `[REDACTED]` from all error messages, server response excerpts, stdout, stderr, `--connect` diffs/errors, and JSON output, and is never included as a field in any output object.

### GitHub Action (`action.yml`)

A composite GitHub Action at the repository root (`action.yml` + zero-dependency `action/run.mjs`) wraps `loredesk import` and `loredesk export` with no new API and no automatic commits or pushes:

- **Inputs:** `mode` (`import` | `export`, required), `path` (default `.` for `import`, `okf` for `export`), `db` (default `lore.db`), `from` (`okf` | `obsidian` | `notion` | `confluence`, default `okf`), `on-existing` (`skip` | `update` | `error`, default `skip`), `default-type`, `include-drafts` (`false` | `true`), `actor` (`^(agent|human):[a-z0-9][a-z0-9-_.]*$`), and `loredesk-version` (default `latest`, strict semver / dist-tag, or `local` for repository development builds).
- **Outputs:** `change` (single revertible import change id, or empty if nothing changed), `concepts`, `created`, `updated`, `skipped`, and `files` (written to `GITHUB_OUTPUT`).
- **Execution & security:** requires Node.js >= 22.16 provided by the caller (no external `uses:` references in `action.yml`), passes all inputs exclusively via `env:` (no `${{ }}` inside `run:`), validates all inputs before installing `loredesk@<version>` into `$RUNNER_TEMP/loredesk-action` with `--no-save --no-audit --no-fund --ignore-scripts`, confines `path` and `db` to `GITHUB_WORKSPACE` (rejecting traversal, symlinks outside the workspace, leading `-`, NUL, and newlines), in `export` mode (including `--preflight`) checks with `lstat` (never following symlinks) that no existing target/ancestor component inside the workspace is a symlink or non-directory and recursively walks any existing export directory to reject nested symlinks (including dangling symlinks) and non-regular entries (FIFOs, sockets, devices), spawns the CLI with `shell: false` using `./<relative>` paths and `--flag=value` options, and guards `GITHUB_OUTPUT` against newline injection. See [`docs/github-action.md`](github-action.md) for workflow examples and security guidance.

---

## Connect your agent runtime

Loredesk does not run agents. Your runtime does, using one of two patterns:

**Poll** – every N seconds call `inbox?since=<cursor>`, then `task_claim` for anything new.

**Push** – register a webhook for `task.assigned` and `task.unblocked`, start a run when it fires.

A persistent agent's loop is always the same:

```
orient → inbox → task_claim → (search / read / write / task_create) → task_update → repeat
```

---

## Reference sleeper: `loredesk-sleeper`

Loredesk core, server, client, and UI never call a model. `loredesk-sleeper` (`packages/sleeper`) is a zero-external-dependency reference agent that uses **only native `fetch()`** with **your own model key** (or a local Ollama / OpenAI-compatible server), and is integrated directly into the CLI as `loredesk sleep run` as well as runnable standalone as `loredesk-sleeper`.

```bash
# Local SQLite desk (default actor: agent:loredesk-sleeper, requires sleeper role)
export OPENAI_API_KEY=...        # or ANTHROPIC_API_KEY, LOREDESK_LLM_BASE_URL, or --provider ollama
loredesk sleep run --db ./lore.db --dry-run
loredesk sleep run --db ./lore.db --json

# Remote HTTP desk
loredesk sleep run --desk http://localhost:4747 --token $SLEEPER_TOKEN --once --dry-run
# Or standalone binary
loredesk-sleeper --desk http://localhost:4747 --token $SLEEPER_TOKEN --once --dry-run
```

### Providers & environment variables

| Provider | Default model | Default base URL | Auth env var |
|---|---|---|---|
| `openai` | `gpt-6-luna` | `https://api.openai.com/v1` | `OPENAI_API_KEY` (or `LOREDESK_LLM_API_KEY`) |
| `anthropic` | `claude-haiku-5-5` | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` (or `LOREDESK_LLM_API_KEY`) |
| `openai-compatible` | required (`LOREDESK_LLM_MODEL` / `--model`) | `LOREDESK_LLM_BASE_URL` / `--base-url` (required) | optional `LOREDESK_LLM_API_KEY` / `OPENAI_API_KEY` |
| `ollama` | `qwen3.5:4b` | `OLLAMA_HOST` or `http://127.0.0.1:11434/v1` | none required |

Auto-detection order when `--provider` is omitted: `LOREDESK_LLM_PROVIDER` → `--base-url` / `LOREDESK_LLM_BASE_URL` (`openai-compatible`) → `ANTHROPIC_API_KEY` (`anthropic`) → `OPENAI_API_KEY` (`openai`) → `OLLAMA_HOST` (`ollama`). When nothing is configured, the sleeper fails fast before opening a sleep cycle with `NO_PROVIDER_CONFIGURED` and actionable setup guidance.

Request parameters: the `openai` provider sends `max_completion_tokens` (never `max_tokens`) and omits `temperature` for OpenAI reasoning models (`o1*`, `o3*`, `o4*`, `gpt-5*`, `gpt-6*`), while other OpenAI-shaped providers default to `max_tokens` with `temperature`; on HTTP `400` responses rejecting `max_tokens`, `max_completion_tokens`, or `temperature`, the client performs bounded parameter fallback (at most 2 retries, each adaptation applied at most once). The `anthropic` provider omits `temperature` for Claude 4.7 and newer models (including `claude-haiku-5-5`, `claude-sonnet-5-6`, and `claude-opus-5-6`) while keeping `temperature` for older models.

### Modes & options

| Option | Default | Meaning |
|---|---|---|
| `--db <path>` | `./lore.db` | Run locally in-process against a SQLite desk (default when `--url`/`--desk` not set) |
| `--url` / `--desk <url>` | `LOREDESK_URL` | Run remotely against a Loredesk HTTP server |
| `--actor` / `--as <actor>` | `agent:loredesk-sleeper` | Sleeper actor id (`LOREDESK_ACTOR` / `LOREDESK_AS`) |
| `--token <token>` | `LOREDESK_TOKEN` | Bearer token of an actor with the `sleeper` role (remote mode) |
| `--provider <name>` | auto from env | `openai` · `anthropic` · `openai-compatible` · `ollama` |
| `--model <id>` | provider default / `LOREDESK_LLM_MODEL` | LLM model id |
| `--base-url <url>` | provider default / `LOREDESK_LLM_BASE_URL` | Custom `http://` or `https://` provider base URL |
| `--api-key <key>` | env | Explicit API key (prefer environment variables) |
| `--focus <passes>` | all 4 passes | Comma-separated subset of `dedupe,contradictions,promote,stale` |
| `--max-items <n>` | `25` | Max candidates inspected per pass (1..200) |
| `--max-cost <usd>` | `0.50` | Estimated USD ceiling per sleep cycle |
| `--max-tokens <n>` | – | Hard token ceiling per sleep cycle |
| `--timeout-ms <ms>` | `30000` | Per-request LLM HTTP timeout (clamped `1000..300000`) |
| `--max-response-bytes <n>` | `524288` | Max LLM HTTP response body size (clamped `1024..10485760`) |
| `--rules <path>` | – | Optional house rules Markdown file (e.g. `SLEEPER.md`) appended to system prompts |
| `--sleep-reads-scratch` | off | Opt-in scratchpad promotion in local `--db` mode |
| `--dry-run` | off | Run all passes, print planned proposals, then `sleep_end(commit: false)` |
| `--once` | default | Run one sleep cycle and exit (`nothing_to_do` exits `0`) |
| `--watch` | off | Continuously poll inbox for `sleep.due` events (non-overlapping) |
| `--interval <dur>` | – | Continuously run on a fixed schedule (e.g. `30m`, `6h`, `24h`, non-overlapping) |
| `--json` | off | Emit structured JSON (`status`, `provider`, `model`, `sleep_id`, `change_id`, `report_id`, `passes`, `totals`, `proposals`, `rejected_ops`, `conflicts`) |

### The 4 consolidation passes

```
resolveProviderConfig (fail fast before touching desk)
  └─ sleep_begin (NOTHING_TO_DO -> exit 0 cleanly)
       ├─ 1. dedupe         near_duplicates + changed/published -> draft SleepProposal (sleep/proposals/dedupe-<hash>)
       ├─ 2. contradictions Decisions + changed/hot/published   -> draft SleepProposal (sleep/proposals/contradiction-<hash>)
       ├─ 3. promote        scratch_candidates (opt-in only)    -> draft promoted concept (op: "promote")
       └─ 4. stale          genuine packet.stale only           -> draft SleepProposal (sleep/proposals/stale-<hash>)
  └─ budget check (max-cost, max-tokens, max-ops) after every LLM call
  └─ sleep_apply (batches of ≤ 20 ops) -> sleep_end(commit: true, summary)
       (or commit: false on --dry-run or on ANY mid-run error, releasing the lease atomically)
```

### Safety & security guarantees

- **Zero overwrites of human-verified concepts:** all 4 passes emit ONLY additive `propose` (`SleepProposal` drafts under `sleep/proposals/`) and opt-in `promote` (new `draft` concepts). Existing published or human-verified concepts are never overwritten or turned into drafts.
- **Idempotent by construction:** deterministic SHA-256 proposal IDs skip already-existing proposals across runs, and committing a sleep immediately resets `changes_since_last_sleep` to `0` so an immediate second run returns `nothing_to_do` with zero LLM calls.
- **Atomic rollback & lease release on error:** provider HTTP errors (`401`/`403` `PROVIDER_AUTH_ERROR`, `429` `PROVIDER_RATE_LIMITED`, `5xx` `PROVIDER_SERVER_ERROR`, timeout `PROVIDER_TIMEOUT`, oversized response `PROVIDER_RESPONSE_TOO_LARGE`, malformed JSON `PROVIDER_INVALID_RESPONSE`, network error `PROVIDER_NETWORK_ERROR`) immediately call `sleep_end(commit: false)` so the desk is 100% unchanged and the sleep lease is released for the next run.
- **No credential forwarding on redirects:** all LLM HTTP calls and remote desk HTTP calls enforce `redirect: "error"` and explicitly reject `301`/`302`/`303`/`307`/`308` responses (`PROVIDER_REDIRECT_BLOCKED`), never forwarding `Authorization` or `x-api-key` headers. Non-`http:`/`https:` URL schemes and embedded URL credentials are rejected with `INVALID_PROVIDER_URL`.
- **Mandatory secret redaction:** API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `LOREDESK_LLM_API_KEY`, `sk-*`, `sk-ant-*`, `sk-proj-*`, `AIza*`, `xai-*`, `ghp_*`, `github_pat_*`), desk tokens (`ld_*`), `Bearer`/`x-api-key` headers, URL userinfo, and OAuth/secret query parameters are scrubbed from stdout, stderr, `--json` output, thrown errors, proposals, and dream journal DB records.

### `SLEEPER.md` example

```markdown
# House rules for the night shift
- Customer concepts (customers/*) are never proposed for merge, only flagged if contradictory.
- Anything tagged `legal` requires explicit legal team sign-off in the proposal body.
- Prefer English titles; keep Polish bodies as they are.
- A pricing concept older than 90 days with high reads → flag as stale with tag `needs-review`.
```

---

## Loredesk Cloud

Hosted Loredesk with the identical REST API, identical MCP tool set, identical permission rules, identical external agent connect contract (`<base>/mcp` and `<base>/api/v1/*` with `Authorization: Bearer <token>`), and identical OKF export. Cloud (v0.3) issues and rotates actor tokens from both its dashboard and an authenticated API — the authenticated API path is sufficient on its own so the dashboard remains optional — and agents switch between self-hosted OSS and Cloud by changing only the URL and token. Your data is never locked in.

**Storage and runtime.** Cloud runs the same Hono server as a Cloudflare Worker and stores all Cloud desks in PostgreSQL, reached through Cloudflare Hyperdrive. Self-hosted Loredesk stays on one SQLite file. Cloud hosts many desks in one shared Postgres schema, isolated per tenant with `tenant_id` and row-level security; `tenant_id` is internal and never appears in the API. Full-text search on Cloud uses PostgreSQL full-text search (`tsvector` with a GIN index) and `pg_trgm` for partial and fuzzy matches, aiming for the same ranking as the SQLite FTS5 indexes. pgvector embeddings for vector similarity (for example, finding near-duplicates during sleep) are a planned capability for Cloud Premium; embeddings are computed outside the core, which only stores and compares vectors, and a local install stays free of native vector dependencies.

Free while in beta. Paid plans later for teams, multiple desks and higher limits.

---

## Roadmap

- [x] v0.1 (released) – SQLite store, automatic versioning (history, diff, revert, as_of), multilingual lexical search, agent scratchpads, task hierarchy (configurable kinds) and dependency DAG with ready queue, MCP tools, REST, actor tokens and external agent connect (`local`, `token`, `--public-read` auth modes, `loredesk connect`), draft-only mode (`--agent-writes draft`), OKF import/export, templates, usage stats & sections, web UI with token login and local/Explore graph with time travel
- [x] v0.2 (released) – Sleep mode protocol (dream packet, ops, dream journal, scratchpad promotion), draft-only coverage of sleep/archive/delete, salience-aware ranking and salience bar, reminders/RRULE recurring tasks and IANA desk timezone (`loredesk timezone`), path-prefix ACL (including anonymous `agent:anonymous`), outbound webhooks + example Slack/GitHub receivers, offline Obsidian/Notion/Confluence importers, public `/p` pages, graph modes (`last-night`, `health` with versioned fixes, `agent-view`, `heat`), and opt-in history retention & JSONL events archive (`loredesk retention`)
- [x] v0.3 (released) – Optional pure-TS hybrid FTS + vector search (`concept_vectors`, RRF fusion, fail-open lexical fallback, `loredesk embed`, zero native deps), PostgreSQL 17 storage backend (`PostgresStorage` with portable SQL dialect and full FTS/`pg_trgm` ranking parity), headless API & OpenAPI 3.1.0 + live SSE, single-tenant OAuth 2.1 & HTTPS/CORS for self-hosted remote MCP, optional ACL body redaction (`loredesk acl redact-bodies`), public desk badges/embeds & `loredesk clone`, and responsive 390px mobile UI
- [x] v0.5 (released) – Zero-friction `loredesk connect` / `loredesk import` / `loredesk doctor` / `loredesk status`, reference Sleep Mode runner (`loredesk-sleeper` & `loredesk sleep run`) with Morning Brief (`/sleep`) and safe `sleep_review`, and Slack/Discord/generic webhook notifications with signed inbound replies
- [x] v0.6 (released) – Projects & Roadmap timeline (`Epic → Story → Task`), `/agents` live coordination & atomic `task_handoff`, 390px mobile inbox, cool-slate dark theme, and Web UI / CLI self-upgrade
- [x] v0.7 (released, through v0.7.4) – Sleep Mode Web UI setup & encrypted local key vault (`AES-256-GCM` in `~/.loredesk/vault.enc`), curated starter desk packs, human task closure approvals (`task_propose_done`, `loredesk task done|approve|dismiss`), `loredesk push`, OKF page diff & 1-click append-only rollback, My tasks R2 split-pane & project filter, GFM Markdown tables, explicit `sort_order` / `task_reorder`, hierarchical Graph `Filter tree` & project clustering, Settings one-click `.tar.gz` desk export, and opt-in base-path / external host-chrome UI embedding hooks
- [x] v0.8 (released, through v0.8.3) – MCP tool titles & annotations across all 31 MCP tools, official Claude Plugin bundle (`plugins/loredesk/`), automated `.mcpb` GitHub Release assets, OKF v0.2 spec support with v0.1 fallback, explicit task IDs with `on_conflict` & transactional MCP `okf_import`, archive root stripping, default `agent:local` MCP actor & verified human approvals, `SECURITY.md`, and npm `--provenance` publishing; v0.8.1: `task_list` pagination with `total` / `has_more` / `next_cursor`, `GET /api/v1/tasks/{id}` and direct `?selected=` loading, server-side ID-first search and filters on `/tasks`, and clickable task `url` in MCP task tools; v0.8.2: reopening `done` tasks with `task_update(state: "open")` (`done` → `open`, `task.reopened`) with cascading reopen of `done` ancestors in the same transaction, and attaching children to a `done` parent via `task_create` / `task_update`, which auto-reopens the parent and its `done` ancestors when the child is unfinished, while `cancelled` stays terminal and is still rejected as a parent; v0.8.3: server-side `My tasks` tabs, counts, and per-tab pagination (`tab`, `tab_actor`, `include_tab_counts` / `tab_counts` on `task_list` and `GET /api/v1/tasks`) so desks with more than 100 tasks no longer lose tasks or show wrong counts, a sidebar `My tasks` badge that matches `Needs you` 1:1, and full pagination of the app shell and project views beyond 200 / 500 tasks
- [x] v0.9 (released, through v0.9.0) – OKF frontmatter export and round-trip import of `loredesk.salience` and link weights/kinds (`loredesk.links`), with backward-compatible OKF v0.1/v0.2 import; additional notifications out of the box: Telegram, ntfy, and email, with reply-to-answer for human tasks (migration `023_notification_channels.sql`); Git sync mirroring an exported OKF bundle to a repo on publish (migration `024_git_sync.sql`); reset of buffered read stats on sleep; and a refreshed light/dark Web UI style

### Non-goals

- Running agents or calling LLMs.
- Being a full project management tool. If you need Gantt charts, use one.
- Inventing a knowledge format. OKF is the format.

---

## Contributing

Issues and PRs welcome. Read [`CONTRIBUTING.md`](../CONTRIBUTING.md) for the contributor workflow and [`AGENTS.md`](../AGENTS.md) if you contribute with a coding agent (you probably do).

## License

[MIT](../LICENSE)
