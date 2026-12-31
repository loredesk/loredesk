# Git Sync (OKF Mirror)

Loredesk can automatically mirror an exported [OKF v0.2](https://github.com/GoogleCloudPlatform/open-knowledge-format) bundle to a Git repository whenever knowledge is published.

- **One-way mirror on publish:** Loredesk stays the system of record. On publish events (`concept.written` for non-drafts, `concept.status_changed` to/from `published`, `change.reverted`, `sleep.committed`, `sleep.proposal.approved`, `sleep.proposal.reverted`), the background `GitSyncDispatcher` exports the desk via `renderBundle()` and pushes an updated commit to your configured Git repository and branch.
- **Full OKF v0.2 fidelity:** Mirrors concept `.md` files (including `loredesk.salience` and `loredesk.links` frontmatter), `index.md`, and `log.md`.
- **Draft exclusion by default:** Draft concepts are excluded from the exported bundle and draft-only writes do not trigger a sync unless `include_drafts: true` is enabled. Promoting a draft to `published` triggers an automatic mirror sync.
- **Stale file cleanup & subdirectory isolation:** Deleted concepts (and stale files inside the target scope) are removed from the mirror without touching `.git` or any files outside the configured `subdir`.
- **Idempotent no-op commits:** If the exported bundle is byte-for-byte identical to the remote branch, Git sync returns `status: "noop"` and creates no empty commit.
- **Serialized & coalesced:** Overlapping publish events and concurrent manual runs are serialized and coalesced so two Git operations never run concurrently and the final mirror state always reflects the latest published desk state.

---

## Configuration

Git sync can be configured through the **Web UI**, **CLI**, **REST API**, or **environment variables**.

### 1. Web UI

Open **Settings → General & Updates** and use the **Git Sync (OKF Mirror)** card to set:
- **Remote URL** (`https://...`, `ssh://...`, or `git@host:org/repo.git`)
- **Branch** (default `main`)
- **Subdirectory** (optional, e.g. `knowledge/okf`; leave empty to mirror to the repository root)
- **Auth token** (HTTPS personal access token; write-only — never returned after saving)
- **Enable automatic mirror on publish** & **Include draft concepts**
- **Sync now** to run an immediate mirror sync

### 2. CLI (`loredesk git-sync`)

```bash
# Configure and enable Git sync
loredesk git-sync configure \
  --remote https://github.com/org/knowledge-mirror.git \
  --branch main \
  --subdir knowledge/okf \
  --token "$GITHUB_PAT" \
  --enable

# Inspect current config and last sync status (never prints auth_token)
loredesk git-sync status [--json]

# Trigger an immediate mirror sync
loredesk git-sync run [--json]

# Disable Git sync and clear any stored auth token
loredesk git-sync disable [--json]
```

Optional flags for `loredesk git-sync configure`:
- `--clear-token` — remove a previously saved HTTPS auth token
- `--include-drafts` — include `draft` concepts in the mirrored OKF bundle
- `--allow-local` — allow `file://` or local filesystem Git remotes (for local backups or testing)
- `--author-name <name>` / `--author-email <email>` / `--commit-message <msg>` — customize Git commit metadata
- `--db <path>` or `--url <url>` — target a local database file or a running Loredesk HTTP server

### 3. REST API (`/api/v1/git-sync`)

All Git sync endpoints require an **unrestricted `human:*` administrator** (denied anonymously with `403 PUBLIC_READ_ONLY`, denied to `agent:*` actors and ACL-restricted humans with `403 FORBIDDEN`) and always return `Cache-Control: no-store`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/v1/git-sync` | Get masked config & sync status (`has_auth_token`, never `auth_token`) |
| `PUT` | `/api/v1/git-sync` | Configure remote, branch, subdir, auth token, author, and enable/disable |
| `POST` | `/api/v1/git-sync/run` | Trigger an immediate serialized sync (`{ status: "ok" \| "noop", commit_sha, files_exported, files_removed, synced_at, event_seq }`) |
| `DELETE` | `/api/v1/git-sync` | Disable Git sync and clear stored `auth_token` |

### 4. Environment Variables

Set `LOREDESK_GIT_SYNC_URL` before starting `loredesk serve` to configure Git sync automatically at startup:

| Environment Variable | Default | Description |
| --- | --- | --- |
| `LOREDESK_GIT_SYNC_URL` | – | Remote Git URL (enables Git sync unless `LOREDESK_GIT_SYNC_ENABLED=0`) |
| `LOREDESK_GIT_SYNC_BRANCH` | `main` | Target Git branch |
| `LOREDESK_GIT_SYNC_SUBDIR` | `""` | Optional relative subdirectory inside the repository |
| `LOREDESK_GIT_SYNC_TOKEN` | – | HTTPS auth token (passed via ephemeral `GIT_ASKPASS`; never logged) |
| `LOREDESK_GIT_SYNC_ENABLED` | `1` | Enable (`1`/`true`) or disable (`0`/`false`) when URL is set |
| `LOREDESK_GIT_SYNC_INCLUDE_DRAFTS` | `0` | Include `draft` concepts in the mirror |
| `LOREDESK_GIT_SYNC_ALLOW_LOCAL` | `0` | Permit `file://` or local filesystem Git remotes |
| `LOREDESK_GIT_SYNC_ALLOW_PRIVATE` | `0` | Permit loopback/private HTTPS or SSH remotes |
| `LOREDESK_GIT_SYNC_AUTHOR_NAME` | `Loredesk` | Git commit author name |
| `LOREDESK_GIT_SYNC_AUTHOR_EMAIL` | `loredesk@local` | Git commit author email |
| `LOREDESK_GIT_SYNC_COMMIT_MESSAGE` | `chore(okf): sync knowledge bundle` | Git commit message |

---

## Security Model

- **Zero shell interpolation:** Git commands execute strictly via `node:child_process` `execFile("git", [...])` with `--` argument separators — never `exec` or `shell: true`.
- **Hardened Git flags & environment:** Every invocation passes `-c protocol.ext.allow=never`, `-c core.hooksPath=/dev/null`, `-c core.symlinks=false`, `-c credential.helper=`, and (unless local remotes are explicitly enabled) `-c protocol.file.allow=never`, with `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, and sanitized `GIT_*` environment variables. Malicious hooks in a remote repository cannot execute.
- **Ephemeral `GIT_ASKPASS` token passing:** HTTPS auth tokens are never placed in CLI arguments, remote URLs, or `.git/config`. Instead, each invocation writes an ephemeral `0o700` helper script in a `0o700` temp directory, passes the token through `LOREDESK_GIT_ASKPASS_TOKEN` with `GIT_ASKPASS_REQUIRE=force`, and deletes the temp directory in `finally`.
- **Strict input validation:** Rejects option-injection remote URLs (leading `-`), NUL/control characters, Git pseudo-protocols (`ext::`, `fd::`, `git::`), insecure `http://`/`ftp://`, embedded URL credentials (`https://user:pass@...`), loopback/private/link-local/metadata IPs (unless opted in; metadata/link-local remain blocked), invalid branch ref names, and subdir traversal (`..`, absolute paths, `.git`).
- **Mandatory credential redaction:** All stdout, stderr, persisted `last_error`, API responses (`GIT_SYNC_FAILED`), and background error logs pass through `redactGitCredentials()`, scrubbing literal tokens, URL-encoded tokens, Base64 Basic-auth forms, URL userinfo, and `Authorization` headers.
