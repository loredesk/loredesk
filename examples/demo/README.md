# Loredesk Scripted Demo

This folder contains a scripted demo of the core Loredesk handoff loop — **an agent asks a human, the human answers, and the agent finishes its task** — offline, with no LLM calls and no API key needed for the automated replay. The core needs no API key. Sleep Mode uses yours.

> **Note:** `docs/demo.gif` in the project README is a separate visual recording. The files here provide repeatable Claude Code session scripts and a deterministic replay script you can run locally.

## Seed bundles

Instead of duplicating sample data, this demo reuses two built-in Loredesk starter templates directly via `loredesk init --template <name>`:

1. **`business` (main demo seed)** — `loredesk init --template business`
   - Starts mid-handoff: `agent:sales` already opened a blocking approval question (`tasks/t-b00003`, *"Approve 12% discount for ACME Q1 quote"*, assigned to `human:owner`) that blocks `tasks/t-b00002` (*"Send finalized Q1 quote to ACME"*, currently `blocked`).
   - Session script: [`claude-code-session-business.md`](claude-code-session-business.md)
2. **`dev` (short live-question demo seed)** — `loredesk init --template dev`
   - Starts with a ready engineering task: `agent:coder` claims `tasks/t-d00003` (*"Add idempotency_keys table migration"*), reads ADR-001, and asks `human:lead` a new blocking question live via `task_create`.
   - Session script: [`claude-code-session-dev.md`](claude-code-session-dev.md)

## Automated deterministic replay

[`run-loop.ts`](run-loop.ts) replays **both** the `business` and `dev` loops end-to-end against the built Loredesk CLI over stdio MCP (`loredesk mcp --as <actor>`). It uses zero external dependencies, requires Node.js >= 22.16, and needs no LLM or API keys.

First build the CLI (if you haven't already):

```bash
pnpm --filter loredesk build
```

Then run the replay from the repository root:

```bash
node --experimental-strip-types examples/demo/run-loop.ts
```

Optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOREDESK_CLI` | `packages/cli/dist/bin.js` | Path to a built Loredesk CLI entry point |
| `KEEP_DEMO_DIR` | *(unset)* | Set to `1` to keep the temporary demo directory and SQLite databases after the run |

On success, the script prints a line-by-line actor transcript for both demos, prints `Demo loop OK`, and exits with code `0`.

## Interactive Claude Code sessions

To walk through the same loops interactively with Claude Code and the Loredesk Web UI:

- **Main demo (`business`):** [`claude-code-session-business.md`](claude-code-session-business.md)
- **Live question demo (`dev`):** [`claude-code-session-dev.md`](claude-code-session-dev.md)
