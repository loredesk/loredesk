---
type: Project
title: Billing & Usage Metering v2
description: Replace nightly batch aggregation with idempotent near-real-time usage metering and invoice reconciliation.
tags:
  - billing
  - metering
  - platform
project:
  state: active
  owner: human:cto
  kinds:
    - epic
    - story
    - task
---

## Goal

Replace the legacy nightly usage aggregation script with an idempotent, organization-scoped usage metering pipeline that provides sub-5-minute visibility and zero double-counting on retries.

## Architecture and constraints

- Fits into the metering plane described in [SaaS Platform System Overview](../architecture/system-overview.md).
- Enforces strict organization scoping from [ADR-001: Organization Isolation Model](../decisions/001-tenant-isolation-model.md).
- Rolls out via dark-launch shadow mode and progressive rings per [ADR-002: Feature Flags and Progressive Rollouts](../decisions/002-feature-flags-and-rollouts.md) and [Incident and Release Protocol](../conventions/incident-and-release.md).
- Preserves external usage reporting contracts under [ADR-003: API Versioning and Deprecation Policy](../decisions/003-api-versioning-and-deprecation.md).
