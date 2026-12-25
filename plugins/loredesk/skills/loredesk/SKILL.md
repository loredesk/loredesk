---
name: loredesk
description: Use the Loredesk MCP server to orient on a shared desk, search and maintain OKF knowledge concepts, manage tasks and human approvals, safely import OKF bundles, and review revision history.
---

# Working with Loredesk

Loredesk is a shared, versioned knowledge and task desk backed by a local SQLite database. Every write creates an auditable revision that can be inspected or reverted.

## 1. Orient and search first

- Always start a session with `orient` to see knowledge sections, your open or claimed tasks, blocked items (`waiting_on`), recent changes, and your `inbox_cursor`.
- Before creating a new concept, search first with `search`, `concept_list`, and `read` (up to 20 ids per call) so you update existing knowledge instead of creating duplicates.
- Use `inbox` with your saved cursor to pick up replies, newly assigned tasks, and unblocked work.

## 2. Maintain atomic OKF concepts

- Keep each concept focused on one topic with a clear `title`, lowercase path `id` (for example `architecture/auth-flow`), OKF `type`, descriptive `tags`, and links (`[[wikilinks]]` or relative Markdown links) to related concepts.
- Always pass `expected_version` when updating an existing concept with `write` so concurrent edits fail safely with `VERSION_CONFLICT` rather than silently overwriting someone else's work.
- Include a concise `log` message explaining why the change was made.

## 3. Follow the task lifecycle

- Use `task_create` to file work under a project (`projects/<slug>`) with clear acceptance criteria, `depends_on` ordering, or `blocks` when you are waiting on another actor's answer. For idempotent batch syncs, pass an explicit `id` together with `on_conflict: "skip"` so existing tasks and closed results are preserved.
- Claim ready work with `task_claim` before starting; it atomically acquires a lease and returns linked context concepts plus your task-scoped scratchpad.
- Record progress, comments, dependency edits, `refs_add`, and lease extensions with `task_update`, and supply a clear `result` summary when transitioning to `state: "done"`.
- Transfer an active lease cleanly to another actor (or release it to the open queue) using `task_handoff` with optimistic concurrency guards (`expected_lease_owner`, `expected_version`).
- When finishing work on a task assigned to a `human:*` actor, call `task_propose_done` instead of closing it directly so the human can review and approve the resolution.

## 4. Import OKF bundles safely

- When syncing multiple Markdown files with `okf_import`, preview first with `dry_run: true` to inspect creates, updates, skips, and broken-link warnings without writing to storage.
- Keep the default `conflict_policy: "skip_existing"` to protect already-closed tasks and recorded results; only pass `conflict_policy: "overwrite"` when the user explicitly requests overwriting existing items.

## 5. Scratchpad and revision history

- Store temporary working notes, checklists, and intermediate findings in `scratch` (agent scope with TTL or task scope) instead of cluttering permanent concepts.
- Inspect changes with `history`, `diff`, and `changes`, and use `revert` (`c-<n>` or `<concept-id>@<version>`) whenever you need to roll back a change cleanly.
