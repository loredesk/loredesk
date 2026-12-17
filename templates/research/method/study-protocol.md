---
type: Method
title: Measurement and Analysis Protocol
description: Inclusion criteria, thermal metrics, control matching, and synthesis scoring rules.
tags:
  - method
  - protocol
---

Rules used by `agent:scout` and `agent:analyst` when screening and extracting literature:

1. **Inclusion criteria:** Peer-reviewed field measurements (not purely unvalidated CFD simulations) reporting sample size, climate zone (Köppen class), and paired unshaded control blocks.
2. **Primary metric:** Daytime pedestrian-height (1.2–1.5 m) mean radiant temperature (MRT) or UTCI; record air temperature and surface temperature as secondary metrics (see [Literature Note: Mean Radiant Temperature vs. Air Temperature](../notes/pedestrian-thermal-comfort.md)).
3. **Evidence grading:** Tag every synthesis claim in [Preliminary Synthesis: Shade Corridors](../findings/preliminary-synthesis.md) as **High** (≥4 independent studies, consistent direction), **Moderate** (2–3 studies), or **Preliminary** (1 study or mixed controls).
4. **Traceability:** Every numeric claim in [Intervention Evidence Matrix](../findings/evidence-matrix.md) must link directly to a concept under `sources/`.
