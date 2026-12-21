---
type: Convention
title: Incident and Release Protocol
description: Progressive rollout rings, rollback triggers, and blameless postmortem rules.
tags:
  - conventions
  - incidents
  - releases
---

Production changes roll out in measured stages with explicit rollback criteria.

## Progressive rollout rings

1. **Internal canary (0% external):** enabled only for internal workspaces via [ADR-002: Feature Flags and Progressive Rollouts](../decisions/002-feature-flags-and-rollouts.md).
2. **Design partners (5%):** observe p99 latency, error rate, and ledger reconciliation for 24 hours.
3. **General availability (25% -> 100%):** advance only when error budget burn stays below 1% of the 30-day budget.

## Automatic rollback triggers

Roll back immediately (flip kill-switch flag first, then revert deployment if schema-safe) when any of the following hold for 5 consecutive minutes:

- Elevated 5xx rate above 0.5% on any tier-1 endpoint.
- Cross-organization authorization failure or data scoping anomaly violating [ADR-001: Organization Isolation Model](../decisions/001-tenant-isolation-model.md).
- Usage metering lag exceeding 15 minutes or duplicate invoice line items in [Billing & Usage Metering v2](../projects/billing-v2.md).

## Blameless postmortems

- Publish a postmortem concept within 48 hours for any SEV-1 or SEV-2 incident, linking the root cause, detection gap, and follow-up tasks.
- Every postmortem must produce at least one concrete prevention task assigned in Loredesk rather than vague action items.
