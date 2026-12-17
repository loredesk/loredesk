---
type: Runbook
title: Release Process Runbook
description: Step-by-step release checklist from changelog audit to signed tag and release notes.
tags:
  - releases
  - runbook
---

Checklist executed by `human:maintainer` before tagging a release:

1. **Freeze milestone scope:** Confirm all blocking `issue` tasks in the active milestone (e.g. [Kestrel CLI v1.4 Release](../projects/kestrel-v1-4.md)) are closed or explicitly deferred.
2. **Audit changelog and SemVer:** Verify version bump matches [Semantic Versioning and Deprecation Policy](versioning-policy.md) and every user-facing PR appears under the new version heading.
3. **Run full verification:** Execute unit tests, integration tests, and clean-package smoke test against a temporary directory.
4. **Tag and publish:** Create a signed annotated tag (`v1.4.0`), push to trigger release artifacts, and publish concise GitHub release notes thanking external contributors.
5. **Post-release check:** Install the published artifact in a fresh shell and verify `--version` and one sample lint run.
