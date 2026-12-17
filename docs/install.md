# Installing Loredesk in MCP clients

Loredesk connects to any MCP client over local stdio with:

```bash
npx -y loredesk mcp --as agent:assistant
```

- **Node.js >= 22.16** is required.
- **`--as` is required**: it names the actor for the session (for example `agent:assistant`). Without `--as` (or `LOREDESK_AS`), `loredesk mcp` exits with `Missing actor: pass --as agent:<name> (or set LOREDESK_AS)`.
- **Database location**: in local stdio mode, Loredesk opens `./lore.db` relative to the working directory the client starts it in. Pass `--db /absolute/path/to/lore.db` to pin a specific desk, or run `npx loredesk connect agent:assistant --db /path/to/lore.db` to print ready-to-paste snippets with that path.
- **No login on loopback**: local loopback mode needs no token or login. For a shared or remote desk over HTTP with Bearer token auth, run `npx loredesk connect <actor> --url <base-url>` and see [`examples/README.md`](../examples/README.md).

## One-click install (Cursor, VS Code, VS Code Insiders)

- [Add to Cursor](https://cursor.com/en/install-mcp?name=loredesk&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxvcmVkZXNrIiwibWNwIiwiLS1hcyIsImFnZW50OmFzc2lzdGFudCJdfQ%3D%3D)
- [Install in VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522loredesk%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522loredesk%2522%252C%2522mcp%2522%252C%2522--as%2522%252C%2522agent%253Aassistant%2522%255D%257D)
- [Install in VS Code Insiders](https://vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522loredesk%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522loredesk%2522%252C%2522mcp%2522%252C%2522--as%2522%252C%2522agent%253Aassistant%2522%255D%257D)

**Recommended: pin the database with `--db /absolute/path/to/lore.db`.** The one-click links and the snippets below start the server without `--db`, so it opens `./lore.db` in the client's working directory. Append `"--db", "/absolute/path/to/lore.db"` to `args` so every client opens the same desk:

```json
{
  "mcpServers": {
    "loredesk": {
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant", "--db", "/absolute/path/to/lore.db"]
    }
  }
}
```

Or run `npx loredesk connect agent:assistant --db /absolute/path/to/lore.db` to print ready-to-paste client snippets with that path.

One-click links only work when the client is already installed on your machine, and the client will ask you to confirm before adding the server.

The links above use HTTPS wrappers (`https://cursor.com/en/install-mcp` and `https://vscode.dev/redirect?url=...`) because many web pages (including GitHub) do not make custom URL schemes clickable. Direct protocol URIs if you open them from a browser, terminal, or launcher:

- Cursor: `cursor://anysphere.cursor-deeplink/mcp/install?name=loredesk&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxvcmVkZXNrIiwibWNwIiwiLS1hcyIsImFnZW50OmFzc2lzdGFudCJdfQ%3D%3D`
- VS Code: `vscode:mcp/install?%7B%22name%22%3A%22loredesk%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loredesk%22%2C%22mcp%22%2C%22--as%22%2C%22agent%3Aassistant%22%5D%7D`
- VS Code Insiders: `vscode-insiders:mcp/install?%7B%22name%22%3A%22loredesk%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loredesk%22%2C%22mcp%22%2C%22--as%22%2C%22agent%3Aassistant%22%5D%7D`

### Manual fallback: Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (user):

```json
{
  "mcpServers": {
    "loredesk": {
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
    }
  }
}
```

### Manual fallback: VS Code

For new Copilot configurations, add a portable `mcpServers` entry to `~/.copilot/mcp-config.json` (or `$COPILOT_HOME/mcp-config.json`) for your user, or `.mcp.json` in the workspace root:

```json
{
  "mcpServers": {
    "loredesk": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
    }
  }
}
```

Legacy alternative: existing editor-managed `.vscode/mcp.json` or user profile `mcp.json` files use the `servers` format of the deprecated Local harness (scheduled for removal in February 2027):

```json
{
  "servers": {
    "loredesk": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
    }
  }
}
```

## Claude Code

```bash
claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant
```

Or copy [`examples/claude-code/.mcp.json`](../examples/claude-code/.mcp.json) to `.mcp.json` in your project root.

## Codex

```bash
codex mcp add loredesk -- npx -y loredesk mcp --as agent:assistant
```

Or add [`examples/codex/config.toml`](../examples/codex/config.toml) to `~/.codex/config.toml` (or project `.codex/config.toml`):

```toml
[mcp_servers.loredesk]
command = "npx"
args = ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
```

## Gemini CLI

Install the extension directly from GitHub (requires `git`):

```bash
gemini extensions install https://github.com/loredesk/loredesk
```

The extension manifest lives at [`gemini-extension.json`](../gemini-extension.json) in the repository root because Gemini CLI loads `gemini-extension.json` from the root of the installed extension. Restart Gemini CLI after installing and verify the server with `/mcp`.

Manual alternative: add the same `mcpServers` entry to `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "loredesk": {
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
    }
  }
}
```

## Windsurf / Devin Desktop

Windsurf was renamed to **Devin Desktop** on 2026-06-02. Paste [`examples/windsurf/mcp_config.json`](../examples/windsurf/mcp_config.json) into:

- `~/.config/devin/mcp_config.json` (macOS/Linux) or `%APPDATA%\devin\mcp_config.json` (Windows)
- `.devin/mcp_config.json` for project scope
- `~/.codeium/windsurf/mcp_config.json` for legacy Windsurf editor discovery (same `mcpServers` format)

```json
{
  "mcpServers": {
    "loredesk": {
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant"]
    }
  }
}
```

## Zed

Open your Zed settings (`zed: open settings file`) and add the `context_servers` entry from [`examples/zed/settings.json`](../examples/zed/settings.json):

```json
{
  "context_servers": {
    "loredesk": {
      "command": "npx",
      "args": ["-y", "loredesk", "mcp", "--as", "agent:assistant"],
      "env": {}
    }
  }
}
```

Check **Settings → AI → MCP Servers** to confirm the server indicator turns green.

## Troubleshooting

- **Node.js >= 22.16 on `PATH`**: GUI apps (Cursor, VS Code, Devin Desktop, Zed) do not always inherit shell profiles from `nvm`, `fnm`, or `volta`. Make sure a Node.js >= 22.16 `npx` binary is on the `PATH` visible to GUI apps, or use an absolute path to `npx`.
- **`Missing actor`**: `loredesk mcp` requires an actor id. Verify `--as agent:<name>` is included in `args` (or `LOREDESK_AS` is set in `env`).
- **Unexpected database location**: because `./lore.db` is resolved relative to the client's working directory, pass `--db /absolute/path/to/lore.db` in `args` if you want all clients to share one desk.

## Sources

- Cursor MCP install links: <https://cursor.com/docs/mcp/install-links>
- VS Code MCP servers & configuration: <https://code.visualstudio.com/api/extension-guides/ai/mcp> and <https://code.visualstudio.com/docs/agents/reference/mcp-configuration>
- Gemini CLI extensions reference & releasing: <https://geminicli.com/docs/extensions/reference/> and <https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/releasing.md>
- Windsurf / Devin Desktop MCP configuration: <https://docs.devin.ai/desktop/devin-local/customizations>, <https://docs.devin.ai/cli/extensibility/mcp/configuration>, <https://docs.devin.ai/windsurf/plugins/cascade/mcp>, <https://docs.devin.ai/desktop/devin-desktop-faq>
- Zed MCP configuration: <https://zed.dev/docs/ai/mcp>
- Codex MCP configuration: <https://developers.openai.com/codex/mcp>
- Ready-to-use config snippets and remote/token setup: [`examples/README.md`](../examples/README.md)
