---
type: Policy
title: Semantic Versioning and Deprecation Policy
description: SemVer guarantees, deprecation notice windows, and supported release lines.
tags:
  - releases
  - versioning
---

Kestrel CLI adheres to Semantic Versioning (`MAJOR.MINOR.PATCH`):

- **PATCH (`1.4.x`):** Bug fixes, crash fixes, and security patches with zero breaking changes to CLI flags, exit codes, or JSON output keys.
- **MINOR (`1.x.0`):** Backwards-compatible flags, new lint rules (opt-in if noisy), and performance improvements.
- **MAJOR (`x.0.0`):** Breaking CLI or config changes only after at least one minor release emitting a clear deprecation warning on stderr.
- **Supported lines:** Only the latest minor line receives bug fixes; security patches backport to the previous minor line for 6 months (see [Security Reporting Policy](../governance/security-policy.md)).
