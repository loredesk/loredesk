# Claude Desktop Extension (.mcpb)

Loredesk can be packaged as a `.mcpb` (MCP Bundle) file for Claude Desktop. The bundle contains the self-contained Loredesk MCP server, SQL migrations, starter templates, and manifest metadata so Claude Desktop can run Loredesk locally over stdio without a separate global install.

> Note: Installing and running the `.mcpb` bundle has not yet been verified manually in Claude Desktop.

## Getting the bundle

### From GitHub Releases

For releases since `v0.8.3`, download `loredesk-<version>.mcpb` directly from the GitHub Releases page.

### From GitHub Actions

The **MCPB bundle** workflow (`.github/workflows/mcpb.yml`) builds the bundle on pull requests, pushes to `main`, `v*` tags, published releases, and manual runs. It uploads the workflow artifact named `loredesk-mcpb`, and on published releases it attaches `loredesk-<version>.mcpb` to the GitHub Release; it is not published to any registry.

### Building from the repository

```bash
pnpm install
node scripts/build-mcpb.mjs
```

The script validates the manifest, packs the bundle, and writes it to:

```text
mcpb/dist/loredesk-<version>.mcpb
```

## Installing in Claude Desktop

1. Open Claude Desktop and go to **Settings → Extensions**, or open the `.mcpb` file directly to trigger Claude Desktop's extension installer.
2. Configure the optional settings if needed:
   - **Database file** (`db_path`): path to the SQLite desk file (an absolute path is recommended). Defaults to `~/.loredesk/lore.db` (`${HOME}/.loredesk/lore.db`). The launcher expands a leading `~/...`, `$HOME/...`, `${HOME}/...`, or `%USERPROFILE%\...` against your home directory (a bare `~`, `$HOME`, `${HOME}`, or `%USERPROFILE%`, with or without a trailing slash, resolves to `~/.loredesk/lore.db`), and creates the database file and any missing parent directories on first start.
   - **Actor** (`actor`): actor id in the form `agent:<name>` or `human:<name>` that this Claude Desktop session acts as. Defaults to `agent:assistant`.

The extension runs Loredesk locally over stdio in default local mode, with no login or token required.

## Node.js runtime

Loredesk requires **Node.js >= 22.16** (`node:sqlite` with FTS5).

Claude Desktop runs `"node"` MCPB servers using its built-in Node.js runtime (bundled with Electron) by default, whose version depends on the Claude Desktop release—for example, a November 2026 report shows built-in Node 24.22.0, while Claude Desktop 0.11.6 in 2025 shipped built-in Node 22.15.0. If **Use built-in Node.js for MCP** is disabled in Claude Desktop settings, it uses your system Node.js instead.

If the server fails to start:

1. Check the Claude Desktop extension logs for the Node.js version or startup error.
2. Update Claude Desktop to a version that ships Node >= 22.16, **or**
3. Disable **Use built-in Node.js for MCP** and ensure a system Node.js >= 22.16 is installed on your `PATH`.
