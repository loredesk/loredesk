---
type: Convention
title: Agent Operating Rules
description: How research and synthesis agents orient, separate evidence from opinion, and escalate scope decisions to the PM.
tags:
  - agent-rules
  - conventions
  - discovery
---

Product discovery succeeds when every recommendation traces directly to user evidence rather than hunches.

## Orient and evidence workflow

1. Call `orient` and inspect `inbox` to review open discovery questions and recent product decisions.
2. Read [Product Discovery Rubric](discovery-rubric.md) and the active brief in [Q2 Activation Discovery](../projects/q2-activation-discovery.md) before starting a research task.
3. Always link claims in specs back to primary findings such as [User Interview Synthesis](../research/user-interview-synthesis.md) or [Competitor Onboarding Landscape](../research/competitor-landscape.md).

## Agent roles

- **`agent:researcher`:** gathers structured market teardowns, funnel cohort observations, and interview notes without jumping prematurely to UI solutions.
- **`agent:synthesizer`:** distills raw evidence into decision memos and updates PRDs like [Onboarding Checklist PRD](../specs/onboarding-checklist-prd.md), clearly flagging low-confidence assumptions.

## PM decision boundaries

`human:pm` owns final prioritization and scope sign-off:

- Changing North Star or activation definitions in [Decision 001: Onboarding Activation Metric](../decisions/001-onboarding-activation-metric.md).
- Re-ordering roadmap bets established in [Decision 002: Prioritize Self-Serve Templates](../decisions/002-prioritize-self-serve-templates.md).
- Approving a PRD for engineering handoff via an explicit PM review task.
