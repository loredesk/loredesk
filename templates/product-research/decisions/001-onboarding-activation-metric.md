---
type: Decision
title: "Decision 001: Onboarding Activation Metric"
description: Define team activation as completing one real workflow within 7 days of workspace creation.
tags:
  - activation
  - decision
  - metrics
---

## Status

Accepted for [Q2 Activation Discovery](../projects/q2-activation-discovery.md).

## Context

Previous onboarding reports tracked email verification and workspace creation, both of which looked healthy even though 62% of new workspaces went silent before inviting a teammate or completing a real workflow.

## Decision

Adopt a single canonical activation metric across all Q2 research and specs:

- **Activated workspace:** creates or selects a starter workflow and completes at least one real task with a human or agent actor within **7 calendar days** of signup.
- **Leading indicator:** reaches a populated workspace (3+ relevant concepts or starter items) within **10 minutes** of first login.

## Consequences

- Every experiment in [Onboarding Checklist PRD](../specs/onboarding-checklist-prd.md) is measured against 7-day activation rather than signup volume.
- Evidence in [User Interview Synthesis](../research/user-interview-synthesis.md) directly explains why blank workspaces fail the 10-minute leading indicator.
