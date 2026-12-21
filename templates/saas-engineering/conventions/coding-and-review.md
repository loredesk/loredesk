---
type: Convention
title: Coding and Review Standards
description: TypeScript strictness, database migrations, testing expectations, and PR review checklist.
tags:
  - conventions
  - review
  - typescript
---

All production code changes in this workspace meet these baseline standards before merge.

## TypeScript and module hygiene

- Keep `strict: true` enabled across all packages; avoid `any` and type assertions unless backed by runtime schema validation.
- Keep domain logic pure and injectable: accept clocks, storage interfaces, and HTTP clients as parameters so unit tests run deterministically in memory.
- Map internal errors to typed domain error codes at service boundaries; never leak stack traces or SQL text to API callers.

## Database migrations

- Follow expand-and-contract for every schema change so rolling deploys remain backward compatible with the previous build.
- Every table storing customer data must enforce organization scoping per [ADR-001: Organization Isolation Model](../decisions/001-tenant-isolation-model.md).
- Never edit an already-applied migration file; append a new numbered migration instead.

## Testing and PR checklist

- Add unit tests for business logic, integration tests for persistence boundaries, and negative tests for authorization and isolation invariants.
- Guard user-visible behavioral changes behind a flag defined in [ADR-002: Feature Flags and Progressive Rollouts](../decisions/002-feature-flags-and-rollouts.md).
- Verify rollback safety against [Incident and Release Protocol](incident-and-release.md) and confirm handoff rules in [Agent Operating Rules](agent-rules.md).
