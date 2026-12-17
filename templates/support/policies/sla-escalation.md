---
type: Policy
title: SLA and Escalation Policy
description: First-response targets by severity tier and escalation triggers.
tags:
  - policies
  - sla
---

Response targets measured during support coverage hours (Mon–Fri, 08:00–20:00 UTC):

- **P1 (Outage / data loss):** First response within 30 minutes; page on-call engineering immediately.
- **P2 (Major workflow degraded, no workaround):** First response within 2 hours; escalate to engineering if unresolved after 4 hours.
- **P3 (Degraded feature with workaround or billing dispute):** First response within 8 business hours.
- **P4 (How-to question or feature request):** First response within 1 business day.

Always acknowledge receipt using [Initial Ticket Acknowledgement Reply](../replies/initial-acknowledgement.md) and classify tickets per [Ticket Triage Playbook](../playbooks/ticket-triage.md).
