---
type: Policy
title: Agent Access Boundaries
description: Privacy rules for which agents should see sensitive folders.
tags:
  - preferences
  - privacy
  - acl
---

Intended access boundaries for personal agents:

- `human:owner` — full read and write access to all folders.
- `agent:assistant` — read/write across household planning, with `--agent-writes draft` so edits wait for review.
- `agent:shopping` — should only read `preferences/`, `home/`, and `family/routines`, and must **not** see `finance/` or `health/`.

> **Note (v0.2 path-prefix ACL):** Loredesk v0.2 enforces path-prefix ACL (`acl(actor, prefix, access)`) for token-authenticated requests (`--require-token` or remote `loredesk connect --url`), hiding `none` prefixes with `NOT_FOUND`. To enforce the boundaries above on the desk host, run:
>
> ```bash
> loredesk acl set agent:shopping '' none
> loredesk acl set agent:shopping preferences/ read
> loredesk acl set agent:shopping home/ read
> loredesk acl set agent:shopping family/routines read
> ```
>
> Or, to hide only specific folders while keeping full access elsewhere:
>
> ```bash
> loredesk acl set agent:shopping finance/ none
> loredesk acl set agent:shopping health/ none
> ```
>
> Inspect rules with `loredesk acl list agent:shopping` and remove one with `loredesk acl unset agent:shopping finance/`. Start Loredesk with `--agent-writes draft` if you also want to review agent edits before publishing.

See [Shopping Preferences](shopping.md) for what `agent:shopping` needs.
