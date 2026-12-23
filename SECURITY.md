# Security Policy

## Supported Versions

Security fixes are released for the latest minor release line only:

| Version | Supported |
|---|---|
| `0.7.x` (latest) | Yes |
| `< 0.7.0` | No — please upgrade to the latest `0.7.x` release |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** using GitHub Private Vulnerability Reporting:

**<https://github.com/loredesk/loredesk/security/advisories/new>**

Do **not** open a public GitHub issue, discussion, or pull request for suspected security vulnerabilities.

To help us triage quickly, please include:

- The affected Loredesk version (`loredesk --version`) and Node.js version (`node --version`).
- Deployment mode and relevant flags (`local`, `--require-token`, `--public-read`, `--trust-proxy`, SQLite vs PostgreSQL, MCP stdio vs Streamable HTTP).
- Minimal reproduction steps, request payloads, or a proof of concept.
- Your assessment of the security impact (for example, unauthorized write, ACL/public-read bypass, or secret disclosure).

## Response Timeline

- **Acknowledgement:** within **3 business days** of receiving your report.
- **Triage & initial assessment:** within **7 calendar days**, including confirmation of reproducibility, severity rating, and an initial remediation plan.
- **Target fix timeline by severity:**
  - **Critical** (remote unauthenticated RCE, authentication bypass on token-protected desks, or mass vault/token exfiltration): target fix within **7 days**.
  - **High** (ACL or `--public-read` bypass exposing private/draft concepts, SSRF bypass, path traversal / zip-slip, or stored XSS): target fix within **14 days**.
  - **Medium** (partial information disclosure, CSRF/CORS bypass, or bounded DoS): target fix within **30 days**.
  - **Low** (defense-in-depth hardening or minor info leaks): target fix within **90 days** or the next scheduled minor release.

If a fix takes longer than expected, we will keep you updated through the private GitHub Security Advisory thread.

## Coordinated Disclosure

We follow coordinated vulnerability disclosure:

- Please give maintainers reasonable time (up to **90 days** from initial report, or earlier once a patched version is published) before publicly disclosing technical details or exploit code.
- Once a fix is ready, we will publish a patched npm release, update `CHANGELOG.md`, and publish a GitHub Security Advisory (requesting a CVE when appropriate).
- We are happy to credit reporters in the advisory and release notes unless you prefer to remain anonymous.

## Scope & Security Model

Understanding Loredesk's trust boundaries helps distinguish real security bugs from intended local-first behavior:

### In scope

- **Local-first single SQLite file & PostgreSQL storage:** SQL injection, unsafe file-path handling, symlink traversal, or corruption/unintended access across `--db`, `loredesk import`, `loredesk export`, `GET /api/v1/export`, and `loredesk clone` (zip-slip, gzip-bomb, symlink escape, HTML/Markdown XSS sanitization).
- **Authentication, actor identities & tokens:** Bearer token (`ld_*`, stored as SHA-256 hashes) verification, single-tenant OAuth 2.1 (PKCE `S256`, redirect URI validation, token rotation/revocation, scope clamping), and host-only enforcement of privileged operations (role grants such as `sleeper`, ACL edits, retention, and self-upgrade).
- **`--public-read` mode:** Bypassing read-only enforcement or leaking drafts, scratchpads, tokens, actor metadata beyond `id`/`name`, inbox items, webhooks, ACL rules, or bulk export archives to anonymous callers over REST, MCP, Web UI, or `/p` public HTML pages.
- **Path-prefix ACL:** Bypassing `none`/`read`/`write` rules (including `agent:anonymous`, D3 task-project inheritance, and optional `loredesk acl redact-bodies`) so an unauthorized actor reads, writes, or infers `none`-restricted concepts.
- **Sleep Mode encrypted local vault:** Disclosure or misuse of credentials stored in `~/.loredesk/vault.enc` (`AES-256-GCM`, `0600`, kept outside `lore.db` and excluded from `loredesk clone` / exports), bypassing `allowLocalVault` fail-closed guards, leaking secrets in logs/errors/API responses, or forwarding vault credentials across redirects or changed provider origins.
- **MCP, REST, Web UI & webhooks surface:** Authorization bypasses across MCP stdio and Streamable HTTP (`/mcp`) tools, REST endpoints, outbound webhook SSRF / IP-pinning bypasses, inbound webhook signature verification (`HMAC-SHA256`, Slack `v0=`, Discord Ed25519), and Web UI XSS/CSRF vulnerabilities.

### Out of scope

- **Unauthenticated access in default local loopback mode:** Running `npx loredesk` on `127.0.0.1` without `--require-token` is intentionally login-free for local tools on the same machine, and local actor identities (`--as`, `X-Loredesk-Actor`) are self-asserted. Browser/proxy header checks in local mode are not a network authentication boundary; exposing Loredesk over a network, reverse proxy, or tunnel requires `--require-token` (or binding a non-loopback `--host`) and HTTPS.
- **Compromised local host or direct filesystem access:** Attackers who already have shell or filesystem read access to `lore.db`, `~/.loredesk/vault.enc` plus its keyfile/keychain, or process environment variables.
- **Prompt injection in external agents/LLMs:** Loredesk core never calls an LLM; reasoning decisions made by external agents or models connected over MCP/REST are outside Loredesk's trust boundary (whereas bypasses of Loredesk's own ACL, `--agent-writes draft`, or Sleep Mode guardrails remain in scope).
- **Third-party services and unsupported versions:** Vulnerabilities in third-party LLM providers, MCP clients, reverse proxies, or Loredesk releases older than `0.7.x`.
- **Unverified scanner output or local DoS:** Automated vulnerability scan reports without a concrete, reproducible exploit or security impact, and denial-of-service findings against unprotected local loopback instances.
