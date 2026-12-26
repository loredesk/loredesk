# Loredesk Plugin for Claude

Loredesk connects Claude to a shared, versioned knowledge base and task desk stored in a single local SQLite file over the Model Context Protocol (MCP). It helps Claude and your team store [Open Knowledge Format (OKF)](https://github.com/GoogleCloudPlatform/open-knowledge-format) concepts, track projects and tasks, coordinate agent–human approvals, and inspect or revert every change.

The core needs no API key. The local MCP server makes no external network requests and operates strictly on the configured SQLite database file on your machine.

## Local Files & Runtime

- **Database file:** reads and writes `./lore.db` in the active workspace by default (or the path configured in `db_path`), creating the SQLite file automatically on first use.
- **Launch command:** starts the version-pinned CLI via `npx -y loredesk@0.8.2 mcp` over stdio.
- **Requirements:** Node.js >= 22.16.

## Configuration (`userConfig`)

- **`db_path`** (optional, default `./lore.db`): Path to the local Loredesk SQLite database file.
- **`actor`** (optional, default `agent:claude`): Actor identifier attributed to concept revisions, tasks, and comments created during the session.

## License & Source

Released under the [MIT License](LICENSE). Source code, documentation, and issue tracker are available at [github.com/loredesk/loredesk](https://github.com/loredesk/loredesk).
