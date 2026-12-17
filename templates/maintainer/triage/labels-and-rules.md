---
type: Policy
title: Triage Labels and Issue Rules
description: Canonical label taxonomy, severity definitions, and duplicate/stale issue rules.
tags:
  - triage
  - labels
---

Every open issue carries one kind label and zero or more workflow labels:

- **Kind labels:** `bug` (confirmed incorrect behavior), `enhancement` (new capability aligned with [Project Overview and Roadmap Principles](../governance/overview-and-roadmap.md)), `docs` (documentation gap or typo).
- **Workflow labels:** `needs-repro` (missing minimal config/command), `good-first-issue` (self-contained with clear acceptance criteria per [Contributor Onboarding and Good-First-Issue Guide](../contributing/onboarding-guide.md)), `breaking` (deferred to next major version).
- **Duplicates:** Link the canonical issue, explain why they share root cause, and close cleanly without dismissing the reporter.
- **Security reports filed publicly:** Redact details if possible, notify `human:maintainer` immediately, and redirect the reporter to [Security Reporting Policy](../governance/security-policy.md).
