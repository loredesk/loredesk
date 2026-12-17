---
type: Reference
title: Known Issues and Workarounds
description: Active product defects with verified customer workarounds.
tags:
  - product
  - bugs
---

Active issues confirmed by engineering with customer-safe workarounds:

- **CSV export timeout above 100,000 rows (KI-104):** Synchronous exports over 100,000 rows can time out after 60 seconds. Workaround: split exports into monthly date ranges or trigger an asynchronous export via **Reports -> Scheduled Exports**.
- **Stale SSO group mapping (KI-109):** Role changes in an identity provider take up to 15 minutes to reflect unless the user signs out and back in.

When a customer hits a new or worsening symptom, follow [Bug Reproduction and Engineering Escalation](../playbooks/bug-reproduction.md).
