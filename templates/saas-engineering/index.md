---
okf_version: "0.1"
title: SaaS Engineering Desk
description: Multi-agent SaaS engineering desk with agent operating rules, system architecture, ADRs, incident and release runbooks, and a Billing & Usage Metering v2 delivery plan.
---

# SaaS Engineering Desk

Multi-agent SaaS engineering desk with agent operating rules, system architecture, ADRs, incident and release runbooks, and a Billing & Usage Metering v2 delivery plan.

## architecture/

High-level platform topology, service boundaries, data flow, and operational invariants across the SaaS stack.

- [SaaS Platform System Overview](architecture/system-overview.md) — Core services, data plane boundaries, metering pipeline, and links to active ADRs.

## conventions/

Shared engineering rules, agent start-of-session workflows, code review bars, and incident/release protocols.

- [Agent Operating Rules](conventions/agent-rules.md) — Mandatory orient checklist, task claim/handoff workflow, and human-approval boundaries.
- [Coding and Review Standards](conventions/coding-and-review.md) — TypeScript strictness, database migrations, testing expectations, and PR review checklist.
- [Incident and Release Protocol](conventions/incident-and-release.md) — Progressive rollout rings, rollback triggers, and blameless postmortem rules.

## decisions/

Numbered Architecture Decision Records (ADRs) documenting irreversible or cross-cutting platform trade-offs.

- [ADR-001: Organization Isolation Model](decisions/001-tenant-isolation-model.md) — Logical organization scoping, query enforcement, and cross-organization leak prevention.
- [ADR-002: Feature Flags and Progressive Rollouts](decisions/002-feature-flags-and-rollouts.md) — Deterministic flag evaluation, ring-based exposure, and kill-switch guarantees.
- [ADR-003: API Versioning and Deprecation Policy](decisions/003-api-versioning-and-deprecation.md) — Date-stamped API versions, backward-compatibility guarantees, and 180-day sunset windows.

## projects/

Active engineering initiatives with goals, owners, and structured task hierarchies.

- [Billing & Usage Metering v2](projects/billing-v2.md) — Replace nightly batch aggregation with idempotent near-real-time usage metering.

## tasks/

Structured epic, story, implementation, and CTO approval tasks with explicit dependency ordering.

- [Billing & Usage Metering v2](tasks/t-se0001.md)
- [Build idempotent usage metering pipeline](tasks/t-se0002.md)
- [Draft usage ledger schema and isolation review](tasks/t-se0003.md)
- [Implement batched usage event ingestion endpoint](tasks/t-se0004.md)
- [Verify rollout flags and publish Billing v2 release checklist](tasks/t-se0005.md)
- [Approve Billing v2 metering schema and progressive rollout plan](tasks/t-se0006.md)
