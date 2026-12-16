# Roadmap

This page summarizes where Loredesk is and what is planned next. It follows the [Roadmap section of the specification](docs/spec.md#roadmap). Planned items are not available yet, and their order or scope can change. Loredesk does not attach dates to planned work.

## v0.1 (released)

[v0.1.0](https://github.com/loredesk/loredesk/releases/tag/v0.1.0) is released and available on npm as [`loredesk`](https://www.npmjs.com/package/loredesk). It ships:

- SQLite store with automatic versioning: history, diff, revert and `as_of` reads.
- Multilingual lexical search and agent scratchpads.
- Task hierarchy with configurable kinds, and a dependency DAG with a ready queue.
- The agent–human loop: an agent creates a blocking task for a human, and picks up the answer from its `inbox`.
- 21 MCP tools (stdio and HTTP) and a REST API.
- Actor tokens and external agent connect: `local` and `token` auth modes, and `loredesk connect`.
- Draft-only mode for agents (`--agent-writes draft`): agents write drafts and a human publishes them.
- OKF import and export, and starter templates.
- Optional web UI with token login in `token` mode, local graph and Explore graph with time travel.

See the [release notes](https://github.com/loredesk/loredesk/releases/tag/v0.1.0) for details and known limitations.

## v0.2 (planned)

Nothing in this section is shipped yet.

- **Sleep mode:** dream packet, sleep operations, the dream journal and scratchpad promotion. A sleeper agent cleans up knowledge while nobody is working, and all of one sleep's changes land as one revertible change.
- **Optional hybrid vector search** and **salience-aware ranking**.
- **History retention.**
- **Reminders and recurring tasks.**
- **Path-prefix ACL.**
- **Webhooks** and the **GitHub webhook recipe** (documentation plus an example receiver in `examples/`).
- **Graph modes:** last night's sleep on the graph, health (orphans, islands, duplicates) with fixes, agent view through ACL, and usage heat.

## v0.3 (planned)

- **Loredesk Cloud** on Cloudflare (D1), with the same REST API, MCP tools, permission rules and OKF export as the self-hosted version.

## Later (planned, not assigned to a version)

The specification lists these roadmap items without a version:

- Notifications out of the box: Telegram, ntfy and email, with reply-to-answer for human tasks.
- Reference sleeper agent (`npx loredesk-sleeper`, bring your own model key).
- Git sync: mirror the bundle to a repo on every publish.
- Postgres adapter.

## Up next / help wanted

These open issues are labelled `good first issue`. Comment on an issue before starting, so a maintainer can confirm the approach.

- [#7 UI: sidebar and content are cut off at 390 px viewport width](https://github.com/loredesk/loredesk/issues/7)
- [#8 CLI: connect --url can issue a token for the wrong database, which later fails with 401 and no warning](https://github.com/loredesk/loredesk/issues/8)
- [#9 MCP: server does not send instructions in initialize](https://github.com/loredesk/loredesk/issues/9)
- [#10 orient does not show tasks the agent is waiting on (blocked tasks)](https://github.com/loredesk/loredesk/issues/10)
- [#11 Docs: link LICENSE and CONTRIBUTING.md from README.md and docs/spec.md](https://github.com/loredesk/loredesk/issues/11)

More: issues labelled [`good first issue`](https://github.com/loredesk/loredesk/labels/good%20first%20issue) or [`help wanted`](https://github.com/loredesk/loredesk/labels/help%20wanted).

## Propose an idea

Open a [feature request](https://github.com/loredesk/loredesk/issues/new?template=feature_request.yml) and describe the problem and your proposed change. Search [existing issues](https://github.com/loredesk/loredesk/issues) first. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.
