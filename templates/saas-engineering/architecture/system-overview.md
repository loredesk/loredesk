---
type: Architecture
title: SaaS Platform System Overview
description: Core services, data plane boundaries, metering pipeline, and links to active ADRs.
tags:
  - architecture
  - platform
  - saas
---

This document is the canonical map of the SaaS platform for humans and engineering agents.

## Core components

- **API Gateway & Control Plane:** terminates TLS, authenticates organization API keys, enforces rate limits, and routes versioned requests per [ADR-003: API Versioning and Deprecation Policy](../decisions/003-api-versioning-and-deprecation.md).
- **Application Services:** stateless TypeScript workers executing core product workflows and emitting structured usage events.
- **Primary Relational Store:** shared PostgreSQL cluster with strict row-level organization scoping defined in [ADR-001: Organization Isolation Model](../decisions/001-tenant-isolation-model.md).
- **Usage Metering & Ledger Pipeline:** append-only event ingestion and hourly rollup workers being rebuilt under [Billing & Usage Metering v2](../projects/billing-v2.md).

## Cross-cutting guardrails

- All risky behavior changes ship behind deterministic flags described in [ADR-002: Feature Flags and Progressive Rollouts](../decisions/002-feature-flags-and-rollouts.md).
- Code changes adhere to [Coding and Review Standards](../conventions/coding-and-review.md) and deploy through [Incident and Release Protocol](../conventions/incident-and-release.md).
- Agents must check [Agent Operating Rules](../conventions/agent-rules.md) before modifying shared schemas or rollout gates.
