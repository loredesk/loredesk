---
type: Guide
title: GitHub Webhook Recipe
description: Design note for closing tasks automatically when linked PRs merge.
tags:
  - conventions
  - github
  - webhooks
---

Pattern for keeping Loredesk tasks synced with GitHub pull requests:

- When a coding agent opens a PR, it attaches `{ type: "pr", url: "...", name: "#42" }` to the task's `refs` and cites `tasks/t-xxxxxx` in the PR body (see [Git Workflow and PR Checklist](git-workflow.md)).
- A lightweight GitHub webhook receiver listens for `pull_request` (`action: "closed"`, `merged: true`), finds the matching task in [Checkout API](../projects/checkout-api.md), claims the task, and then marks it `done` with the merge commit SHA as `result`.
- Completing that task automatically flips any dependent downstream tasks to `ready` in the queue.

> **Note:** Loredesk does not build an inbound GitHub webhook endpoint into core; instead, a zero-dependency example receiver lives in `examples/github-webhook/` (documented in `docs/github-webhook.md` and `examples/github-webhook/README.md`). You can also track branch and PR links in `task.refs` and close tasks manually by claiming them and setting `state: "done"` via MCP `task_update` or REST `PATCH /api/v1/tasks/{id}`.
