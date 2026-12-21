---
type: Decision
title: "ADR-001: Organization Isolation Model"
description: Logical organization scoping, query enforcement, and cross-organization leak prevention.
tags:
  - adr
  - architecture
  - security
---

## Status

Accepted.

## Context

Our multi-organization SaaS platform hosts hundreds of customer workspaces on a shared relational database cluster as described in [SaaS Platform System Overview](../architecture/system-overview.md). Dedicated databases per customer are too expensive for self-serve plans, yet a single missing `WHERE` clause would cause a severe data leak.

## Decision

1. Every customer-scoped table carries a non-null `organization_id` column indexed as the leading key on composite lookups.
2. Application queries execute through a scoped repository context that binds `organization_id` from verified authentication claims and enables database row-level security policies as defense in depth.
3. Background jobs and metering aggregators in [Billing & Usage Metering v2](../projects/billing-v2.md) must carry explicit organization context on every event payload and reject unscoped records.

## Consequences

- Cross-organization queries are impossible through standard repositories and require an explicit audited admin path.
- Integration test suites must include two-organization isolation tests on every new endpoint per [Coding and Review Standards](../conventions/coding-and-review.md).
