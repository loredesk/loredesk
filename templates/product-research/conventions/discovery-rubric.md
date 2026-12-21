---
type: Convention
title: Product Discovery Rubric
description: Confidence scoring, sample-size expectations, and criteria for moving from discovery to specification.
tags:
  - conventions
  - discovery
  - rubric
---

Every finding, decision, and spec in this desk is evaluated against a simple three-level evidence bar.

## Evidence confidence levels

- **Low (exploratory):** 1-2 anecdotes or competitor screenshots; suitable for framing a discovery question, not committing engineering weeks.
- **Medium (directional):** 5+ consistent user interviews or a clear funnel drop-off cohort; sufficient to draft a prototype or scoped PRD.
- **High (validated):** behavioral cohort metrics corroborated by qualitative interviews (such as [User Interview Synthesis](../research/user-interview-synthesis.md)) and benchmarked against [Competitor Onboarding Landscape](../research/competitor-landscape.md).

## Graduation gate to PRD

Before marking a PRD like [Onboarding Checklist PRD](../specs/onboarding-checklist-prd.md) ready for PM review:

1. State the exact metric targeted from [Decision 001: Onboarding Activation Metric](../decisions/001-onboarding-activation-metric.md).
2. Cite at least two independent evidence links supporting the chosen approach over alternatives.
3. List explicit non-goals, rollout risks, and falsifiable success criteria for a 14-day post-launch check.
