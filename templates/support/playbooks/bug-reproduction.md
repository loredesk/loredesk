---
type: Playbook
title: Bug Reproduction and Engineering Escalation
description: Steps to capture minimal reproduction details and hand off verified bugs to engineering.
tags:
  - playbooks
  - engineering
---

Before escalating a suspected product bug to engineering, assemble a complete packet:

1. Record account tier, workspace ID, browser/API client version, and exact UTC timestamp of the failure.
2. Reproduce the issue in a sandbox workspace with the smallest possible dataset.
3. Capture HTTP status code, request ID, and error message (never copy customer passwords or API keys into notes).
4. Cross-check [Known Issues and Workarounds](../product/known-issues.md); if it matches an active issue, attach the customer impact count and send the verified workaround instead of opening a duplicate bug.
