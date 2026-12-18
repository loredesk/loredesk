# GitHub Action (OKF Import / Export)

The Loredesk GitHub Action wraps the existing `loredesk import` and `loredesk export` CLI commands so repositories can sync Markdown or OKF folders with a Loredesk SQLite desk in CI — with no new API, no LLM calls, and no automatic commits or pushes.

- **Import (`mode: import`):** imports an OKF bundle or Markdown folder (or an Obsidian, Notion, or Confluence folder/`.zip` via `from`) from the repository into a SQLite desk as **one atomic, revertible `import` change** (`loredesk revert <change>` undoes the entire import).
- **Export (`mode: export`):** exports a SQLite desk to a clean OKF bundle (`index.md`, `log.md`, and concept Markdown files) inside the repository, ready to commit, inspect in pull requests, or open directly in Obsidian.

> **Marketplace status:** Publishing this action to the GitHub Marketplace requires repository owner approval. Until published to the Marketplace, reference it directly by repository ref (for example `loredesk/loredesk@<tag-or-sha>`).

---

## Requirements

- **Node.js >= 22.16** must be installed before calling this action. The composite action intentionally does not invoke external actions such as `actions/setup-node`; add `actions/setup-node` in your workflow first (the action checks the Node version and fails with instructions if Node is older than 22.16).
- **Published CLI by default:** by default (`loredesk-version: latest`), the action installs the published `loredesk` npm package into `$RUNNER_TEMP/loredesk-action` with `--no-save --no-audit --no-fund --ignore-scripts`. External users should use `"latest"` or pin an explicit npm semver version (e.g. `0.2.1`).
- **`loredesk-version: local` (development only):** runs `packages/cli/dist/bin.js` from the action's own checkout when it has already been built (`pnpm --filter loredesk build`). It does not run a build and is intended only for developing and testing the Loredesk repository itself.

---

## Usage examples

### Import a Markdown / OKF folder into a desk

```yaml
name: Import docs into Loredesk

on:
  push:
    branches: [main]
    paths:
      - "docs/**"

permissions:
  contents: read

jobs:
  import-okf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Import docs folder
        id: loredesk-import
        uses: loredesk/loredesk@<ref>
        with:
          mode: import
          path: docs
          db: lore.db
          from: okf
          on-existing: update
          actor: agent:ci
          loredesk-version: latest

      - name: Print import summary
        env:
          CHANGE_ID: ${{ steps.loredesk-import.outputs.change }}
          CONCEPTS: ${{ steps.loredesk-import.outputs.concepts }}
        run: |
          echo "Imported ${CONCEPTS} concept(s); change=${CHANGE_ID}"
```

If `lore.db` does not exist yet, `loredesk import` creates it automatically (including any missing parent directory inside the workspace). If the import needs to be rolled back later, run `loredesk revert <change> --db lore.db`.

### Export a desk to an OKF bundle and commit changes

The action **never commits, pushes, or opens pull requests**; it only writes files inside the workspace. Add your own git or pull-request step if you want exported files committed back to the repository:

```yaml
name: Export Loredesk desk to OKF

on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * *"

permissions:
  contents: write

jobs:
  export-okf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Export OKF bundle
        id: loredesk-export
        uses: loredesk/loredesk@<ref>
        with:
          mode: export
          path: okf
          db: lore.db
          include-drafts: "false"

      - name: Commit exported bundle
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add okf
          if ! git diff --cached --quiet; then
            git commit -m "chore(okf): export desk bundle"
            git push
          fi
```

---

## Inputs

| Input | Required | Default | Modes | Description |
|---|---|---|---|---|
| `mode` | Yes | – | `import`, `export` | Operation to run: `import` or `export`. |
| `path` | No | `.` (`import`) / `okf` (`export`) | Both | Workspace-relative (or workspace-contained) path. For `import`, the Markdown/OKF folder (or `.zip` for `obsidian`, `notion`, `confluence`). For `export`, the output bundle directory. |
| `db` | No | `lore.db` | Both | SQLite desk file path inside `GITHUB_WORKSPACE`. Created automatically on `import` if missing; must exist on `export`. `:memory:` is rejected with an error. |
| `from` | No | `okf` | `import` | Import source format: `okf`, `obsidian`, `notion`, or `confluence`. |
| `on-existing` | No | `skip` | `import` | Behaviour when a concept id already exists: `skip`, `update`, or `error`. |
| `default-type` | No | – | `import` | Default OKF `type` assigned to files without a frontmatter `type` (CLI defaults to `Concept`). |
| `include-drafts` | No | `false` | `export` | Set to `"true"` to include draft concepts in the exported OKF bundle (`"true"` or `"false"`). |
| `actor` | No | – | Both | Optional actor id passed as `--as` (must match `^(agent\|human):[a-z0-9][a-z0-9-_.]*$`). |
| `loredesk-version` | No | `latest` | Both | Published npm version (strict semver, e.g. `0.2.1` or `1.2.3-rc.1`) or dist-tag (e.g. `latest`, `next`) of `loredesk`. Also accepts `local` for repository development builds only. |

Mode-irrelevant inputs are ignored when valid, and rejected if their values are invalid.

---

## Outputs

| Output | Description |
|---|---|
| `change` | Single import change id (e.g. `c-1`), or empty string if nothing changed (or in `export` mode). |
| `concepts` | Number of concepts imported (`import`) or exported (`export`). |
| `created` | Number of newly created concepts (`import` only; empty in `export` mode). |
| `updated` | Number of existing concepts updated (`import` only; empty in `export` mode). |
| `skipped` | Number of skipped files (`import` only; empty in `export` mode). |
| `files` | Number of files written to the OKF bundle (`export` only; empty in `import` mode). |

---

## Permissions

- **`contents: read`** is sufficient to run the action itself (importing from a checked-out repo or exporting into the workspace for inspection/artifact upload).
- **`contents: write`** (or `pull-requests: write`) is only needed if you add a subsequent step that commits, pushes, or opens a PR with the exported files or updated desk.

---

## Security notes

- **No shell interpolation of inputs:** `action.yml` passes every input strictly through step `env:` variables (`INPUT_*`) and never interpolates `${{ inputs.* }}` inside any `run:` script.
- **Strict input validation before install:** `action/run.mjs` validates the Node version and all inputs (including strict semver/dist-tag validation for `loredesk-version`, enum checks, actor format, and control-character checks) before `npm install` runs.
- **No external action dependencies & safe npm install:** `action.yml` references no third-party actions and installs the published CLI with `--no-save --no-audit --no-fund --ignore-scripts` and a quoted package spec into `$RUNNER_TEMP/loredesk-action`.
- **Workspace confinement:** `path` and `db` are resolved relative to `GITHUB_WORKSPACE` and rejected if they escape the workspace via `..`, absolute paths outside the workspace, or symlinks pointing outside the workspace (including dangling symlinks).
- **Export target symlink & non-directory rejection:** in `export` mode (including `--preflight`), `action/run.mjs` verifies with `lstat` (never following symlinks) that no existing component of the export target path inside `GITHUB_WORKSPACE` is a symlink, rejects any existing target or ancestor that is not a regular directory (e.g. a regular file, FIFO, socket, or device), and recursively walks any existing export directory to reject nested symlinks (including dangling symlinks) or non-regular entries at any depth before `loredesk export` runs. Import walks do not follow symlinks inside the source folder.
- **Flag-injection and shell-injection prevention:** values starting with `-` and values containing NUL/newlines are rejected; paths are passed as `.` or `./<relative>`, options use `--flag=value`, and the CLI is spawned with `child_process.spawnSync` using an argv array and `shell: false`. Outputs written to `GITHUB_OUTPUT` reject newlines and NUL bytes.
- **No git side effects:** the action never runs `git`, never commits, and never pushes.
- **`pull_request` vs `pull_request_target`:** do **not** run this action on `pull_request_target` after checking out untrusted fork code. Use `pull_request` with `contents: read` when validating or previewing untrusted pull requests.
