---
type: Research
title: Competitor Onboarding Landscape
description: Teardown of self-serve setup patterns, starter templates, and time-to-value across comparable tools.
tags:
  - benchmarks
  - competitive
  - research
---

Structured teardown of three comparable collaborative workspace and workflow tools evaluated for [Q2 Activation Discovery](../projects/q2-activation-discovery.md).

## Observed patterns

| Archetype | First-run experience | Median time to first value | Notable weakness |
|---|---|---|---|
| Blank-canvas wiki | Empty sidebar + 6-step modal tour | 18+ minutes | Tour dismissed immediately; high day-1 bounce |
| Role-template workspace | 3 curated starter packs selectable at init | 3-4 minutes | Some templates feel generic without realistic tasks |
| Import-first assistant | Prompts immediate file upload or repo link | 5-8 minutes | Great for existing teams, intimidating for brand-new setups |

## Takeaways for our flow

- Offering 3 opinionated role packs plus a 1-command clone/import option covers both greenfield teams and teams bringing existing docs.
- Pairs with [User Interview Synthesis](user-interview-synthesis.md) to support [Decision 002: Prioritize Self-Serve Templates](../decisions/002-prioritize-self-serve-templates.md) and [Onboarding Checklist PRD](../specs/onboarding-checklist-prd.md).
