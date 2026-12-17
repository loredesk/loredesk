---
type: Playbook
title: PR Review Checklist
description: Review standards for correctness, tests, docs, compatibility, and constructive feedback.
tags:
  - contributing
  - review
---

Checklist used by `agent:reviewer` and `human:maintainer` before approving any pull request:

1. **Scope and design:** Does the PR solve the linked issue without unrelated refactors or scope creep beyond [Project Overview and Roadmap Principles](../governance/overview-and-roadmap.md)?
2. **Tests:** Includes a regression test that fails before the fix and passes after, covering empty/malformed inputs and exit codes.
3. **Compatibility:** No unannounced breaking CLI flag or output schema changes (see [Semantic Versioning and Deprecation Policy](../releases/versioning-policy.md)).
4. **Docs and changelog:** User-visible changes update CLI help, docs, and the `Unreleased` section of `CHANGELOG.md`.
5. **Tone:** Separate blocking issues (`must fix`) from optional suggestions (`nit`) so first-time contributors have a clear path to merge.
