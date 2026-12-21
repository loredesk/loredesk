---
type: Decision
title: "ADR-003: API Versioning and Deprecation Policy"
description: Date-stamped API versions, backward-compatibility guarantees, and 180-day sunset windows.
tags:
  - adr
  - api
  - compatibility
---

## Status

Accepted.

## Context

External customer integrations depend on predictable REST and webhook contracts exposed by [SaaS Platform System Overview](../architecture/system-overview.md). Silent field renames or unannounced removals break customer automations and erode trust.

## Decision

1. Public API routes stay additive within a major version (`/v1`), and breaking behavioral changes require an explicit date-stamped `API-Version: YYYY-MM-DD` header opt-in.
2. Additive fields are safe without a version bump; removing fields, narrowing accepted values, or changing error semantics requires a 180-day deprecation window with `Deprecation` and `Sunset` response headers.
3. Usage reporting endpoints introduced in [Billing & Usage Metering v2](../projects/billing-v2.md) will expose idempotency keys and versioned schemas from day one.

## Consequences

- Customers can upgrade integrations on their own schedule with automated sunset warnings.
- Review agents verify backward compatibility on every API pull request per [Coding and Review Standards](../conventions/coding-and-review.md).
