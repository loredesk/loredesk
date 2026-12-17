---
type: Playbook
title: Ticket Triage Playbook
description: Severity classification, tagging, and routing rules for incoming tickets.
tags:
  - playbooks
  - triage
---

Every incoming ticket is processed by `agent:triage` in four steps:

1. **Identify the account:** Link the customer concept under `customers/` and note their plan tier from [Product Features Overview](../product/features.md).
2. **Assign severity:** Apply [SLA and Escalation Policy](../policies/sla-escalation.md) (P1–P4) based on actual customer impact rather than subject-line urgency.
3. **Check known issues:** Match symptoms against [Known Issues and Workarounds](../product/known-issues.md) before opening a reproduction task.
4. **Route cleanly:** Send billing exceptions to `agent:support` (with `human:lead` approval when required by [Refund and Credit Policy](../policies/refund-policy.md)) and unverified defects through [Bug Reproduction and Engineering Escalation](bug-reproduction.md).
