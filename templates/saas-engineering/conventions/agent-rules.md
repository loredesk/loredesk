---
type: Convention
title: Agent Operating Rules
description: Mandatory orient checklist, task claim/handoff workflow, and human-approval boundaries for engineering agents.
tags:
  - agent-rules
  - conventions
  - workflow
---

Every engineering agent (`agent:architect`, `agent:coder`, `agent:reviewer`) follows these operating rules on every session.

## Start-of-session orient checklist

1. Call `orient` and read `inbox` to inspect active tasks, newly unblocked work, and recent platform decisions.
2. Read [SaaS Platform System Overview](../architecture/system-overview.md) and the relevant project brief before proposing schema or API changes.
3. Check [Coding and Review Standards](coding-and-review.md) and [Incident and Release Protocol](incident-and-release.md) before writing code or release plans.

## Claim and handoff workflow

- Only claim `open` tasks whose `ready` flag is `true`; never bypass `depends_on` prerequisites.
- Attach branch and pull request `refs` to the claimed task as soon as work starts.
- When handing off work between agents (for example `agent:coder` to `agent:reviewer`), summarize verification evidence and edge cases in the task body or handoff note.
- Write new architecture notes and ADRs as drafts under `--agent-writes draft` so `human:cto` can review before publishing.

## Human-approval boundaries

Agents must create an approval task assigned to `human:cto` (blocking the downstream rollout task) before:

- Shipping irreversible database schema migrations or changing isolation boundaries in [ADR-001: Organization Isolation Model](../decisions/001-tenant-isolation-model.md).
- Enabling a breaking or billing-impacting feature flag past internal canary per [ADR-002: Feature Flags and Progressive Rollouts](../decisions/002-feature-flags-and-rollouts.md).
- Publishing a new API version or deprecating an existing endpoint per [ADR-003: API Versioning and Deprecation Policy](../decisions/003-api-versioning-and-deprecation.md).
