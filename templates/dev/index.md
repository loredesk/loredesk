---
okf_version: "0.2"
title: Software Engineering Desk
description: Starter engineering desk with conventions, environments, checkout-api ADRs, and an epic/story/task DAG.
---

# Software Engineering Desk

Starter engineering desk with conventions, environments, checkout-api ADRs, and an epic/story/task DAG.

## conventions/

- [Coding Standards](conventions/coding-standards.md) — TypeScript, testing, and error-handling conventions for coding agents.
- [Git Workflow and PR Checklist](conventions/git-workflow.md) — Branch naming, task references, and review rules.
- [GitHub Webhook Recipe](conventions/github-webhook-recipe.md) — Design note for closing tasks automatically when linked PRs merge.

## environments/

- [Local Development Environment](environments/local.md) — Ports, test database setup, and daily commands.
- [Staging Environment](environments/staging.md) — Staging deployment pipeline, smoke tests, and rollback procedure.

## projects/

- [Checkout API](projects/checkout-api.md) — Core payments and webhook service.

## projects/checkout-api/

- [Checkout API Runbook](projects/checkout-api/runbook.md) — Operational checks and incident recovery steps.

## projects/checkout-api/decisions/

- [ADR-001: Client-Supplied Idempotency Keys](projects/checkout-api/decisions/001-idempotency-keys.md) — Require Idempotency-Key headers on all mutating charge endpoints.
- [ADR-002: Outbound Webhook Retry Policy](projects/checkout-api/decisions/002-webhook-retries.md) — Exponential backoff and dead-letter queue for payment webhooks.

## tasks/

- [Idempotent Checkout Payments](tasks/t-d00001.md)
- [Implement idempotency middleware and storage](tasks/t-d00002.md)
- [Add idempotency_keys table migration](tasks/t-d00003.md)
- [Wire idempotency middleware into POST /charges](tasks/t-d00004.md)
- [Write concurrent replay integration tests](tasks/t-d00005.md)
- [Verify staging rollout and review PR #42](tasks/t-d00006.md)
