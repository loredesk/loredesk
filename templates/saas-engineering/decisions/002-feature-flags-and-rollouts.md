---
type: Decision
title: "ADR-002: Feature Flags and Progressive Rollouts"
description: Deterministic flag evaluation, ring-based exposure, and kill-switch guarantees.
tags:
  - adr
  - releases
  - reliability
---

## Status

Accepted.

## Context

Shipping schema and metering changes directly to 100% of customer traffic couples deployment risk with feature release risk. Agents and engineers need a safe way to dark-launch code and roll back instantaneously without waiting for a full redeploy.

## Decision

1. Every user-facing feature or pipeline rewrite (including [Billing & Usage Metering v2](../projects/billing-v2.md)) ships behind a typed boolean or ring flag with a safe default (`false`).
2. Flag evaluation is deterministic by `organization_id` hash so an organization never flickers between old and new code paths across requests.
3. Every flag records an owner, rollout ring, and expiry date; stale flags older than 30 days after 100% rollout must be removed in a cleanup task.

## Consequences

- Rollback during an incident takes seconds by flipping the kill-switch per [Incident and Release Protocol](../conventions/incident-and-release.md).
- Advancing any billing-critical flag beyond internal canary requires explicit sign-off from `human:cto` per [Agent Operating Rules](../conventions/agent-rules.md).
