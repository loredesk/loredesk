---
okf_version: "0.1"
title: Customer Support Desk
description: Starter customer support desk with product documentation, SLA and refund policies, triage playbooks, reply templates, customer profiles, and an ask-a-human escalation flow.
---

# Customer Support Desk

Starter customer support desk with product documentation, SLA and refund policies, triage playbooks, reply templates, customer profiles, and an ask-a-human escalation flow.

## customers/

- [Harbor Logistics Ltd.](customers/harbor-logistics.md) — Fictional Scale-plan customer reporting CSV export timeouts on quarterly reports.
- [Northstar Bakery Co.](customers/northstar-bakery.md) — Fictional Growth-plan customer requesting a goodwill refund past the 14-day window.

## playbooks/

- [Bug Reproduction and Engineering Escalation](playbooks/bug-reproduction.md) — Steps to capture minimal reproduction details and hand off verified bugs to engineering.
- [Ticket Triage Playbook](playbooks/ticket-triage.md) — Severity classification, tagging, and routing rules for incoming tickets.

## policies/

- [Refund and Credit Policy](policies/refund-policy.md) — Standard 14-day refund rules and approval path for goodwill exceptions.
- [SLA and Escalation Policy](policies/sla-escalation.md) — First-response targets by severity tier and escalation triggers.

## product/

- [Product Features Overview](product/features.md) — Core CloudLedger capabilities, plan tiers, and common configuration answers.
- [Known Issues and Workarounds](product/known-issues.md) — Active product defects with verified customer workarounds.

## projects/

- [Q1 Support Queue](projects/support-queue.md) — Active customer escalations and engineering follow-ups for Q1.

## replies/

- [Initial Ticket Acknowledgement Reply](replies/initial-acknowledgement.md) — Canned first-response template confirming receipt and SLA window.
- [Refund Decision Reply](replies/refund-outcome.md) — Canned response templates for approved refunds, account credits, and declines.

## tasks/

- [Active Customer Escalations](tasks/t-s00001.md)
- [Process refund exception for Northstar Bakery](tasks/t-s00002.md)
- [Approve 30-day goodwill refund for Northstar Bakery](tasks/t-s00003.md)
- [Reproduce CSV export timeout for Harbor Logistics](tasks/t-s00004.md)
- [Send workaround and status update to Harbor Logistics](tasks/t-s00005.md)
