---
type: Policy
title: Security Reporting Policy
description: Private vulnerability disclosure channel, response targets, and coordinated advisory process.
tags:
  - governance
  - security
---

Do **not** open public GitHub issues for suspected security vulnerabilities:

- **Reporting channel:** Email `security@kestrel-cli.example.com` or submit a private GitHub Security Advisory on `https://github.com/example/kestrel-cli`.
- **Acknowledgement SLA:** Confirm receipt within 48 hours and provide an initial severity assessment within 5 business days.
- **Coordinated disclosure:** Prepare a minimal patch on a private fork, run the release checklist in [Release Process Runbook](../releases/release-runbook.md), and publish the advisory simultaneously with the patched release.
- **Agent boundary:** `agent:triage` must never copy exploit payloads or private reporter details into public issue comments; escalate immediately to `human:maintainer`.
