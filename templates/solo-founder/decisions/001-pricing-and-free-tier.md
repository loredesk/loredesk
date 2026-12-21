---
type: Decision
title: "Decision 001: Pricing and Free Tier"
description: Generous solo free tier paired with a simple Pro subscription and transparent usage limits.
tags:
  - decision
  - monetization
  - pricing
---

## Status

Accepted for [Public Beta Launch](../projects/public-beta-launch.md).

## Context

Our ICP defined in [Positioning and Ideal Customer Profile](../strategy/positioning-and-icp.md) wants to try the product end-to-end before pulling out a card, but complex seat-plus-add-on pricing stalls small-team adoption.

## Decision

1. **Free tier ($0/month):** 1 workspace, up to 3 active checklists, and full local CLI access so solo developers can evaluate without friction.
2. **Pro tier ($29/month flat per workspace):** unlimited checklists, team collaboration, scheduled runs, and webhook alerts—no per-seat tax for small teams.
3. **Design partner perk:** all founding teams in [Early Design Partners](../customers/early-design-partners.md) keep 50% off Pro for their first 12 months.

## Review trigger

Revisit tier boundaries after the first 25 paying workspaces or 90 days post-launch, whichever comes first. Any pricing page copy changes require `human:founder` approval per [Agent Operating Rules](../conventions/agent-rules.md).
