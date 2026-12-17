---
type: Playbook
title: Issue Triage Checklist
description: Steps for verifying reproductions, linking duplicates, and assigning milestone priority.
tags:
  - triage
  - playbook
---

Run through this checklist when `agent:triage` processes a newly opened GitHub issue:

1. **Check for security impact:** If it involves arbitrary file access, injection, or crash-based DoS on untrusted input, follow [Security Reporting Policy](../governance/security-policy.md).
2. **Search existing issues:** Avoid duplicate tracking by checking open and recently closed issues first.
3. **Verify minimal reproduction:** Confirm the exact Kestrel CLI version, OS, input snippet, and exit code; if missing, apply `needs-repro` with a polite prompt (see [Triage Labels and Issue Rules](labels-and-rules.md)).
4. **Assign priority and milestone:** Regressions and crashes on valid input belong in the active milestone ([Kestrel CLI v1.4 Release](../projects/kestrel-v1-4.md)); small, well-scoped enhancements can be curated as `good-first-issue`.
