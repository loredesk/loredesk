---
type: Spec
title: Onboarding Checklist PRD
description: Scoped requirements, success metrics, and open risks for the guided starter-template onboarding flow.
tags:
  - onboarding
  - prd
  - spec
---

## Problem statement

Only 38% of newly created workspaces reach [Decision 001: Onboarding Activation Metric](../decisions/001-onboarding-activation-metric.md). Qualitative findings in [User Interview Synthesis](../research/user-interview-synthesis.md) and market benchmarks in [Competitor Onboarding Landscape](../research/competitor-landscape.md) show that blank workspaces and unclear first steps cause most day-1 drop-off.

## Proposed scope

Implementing [Decision 002: Prioritize Self-Serve Templates](../decisions/002-prioritize-self-serve-templates.md):

1. **Template picker at setup:** let teams preview and initialize curated starter desks in one command with pre-wired sections, conventions, and sample tasks.
2. **Three-step onboarding checklist:** guide new teams through (a) reviewing their starter conventions, (b) connecting one agent or teammate, and (c) completing one sample task.
3. **One-click dismiss & reset:** allow experienced users to skip the checklist cleanly without nagging modals.

## Success metrics

- Increase 7-day workspace activation from 38% to >= 55% within 30 days of launch.
- Reduce median time to first populated workspace under 5 minutes.

## Non-goals and risks

- **Non-goal:** custom visual template builder (deferred per [Decision 002: Prioritize Self-Serve Templates](../decisions/002-prioritize-self-serve-templates.md)).
- **Risk:** overly verbose starter concepts could feel noisy; keep every starter concept concise and actionable per [Product Discovery Rubric](../conventions/discovery-rubric.md).
