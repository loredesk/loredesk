import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildLocalConnectOutput } from "../packages/cli/src/connect.ts";
import {
  checkInstallLinks,
  cursorInstallLink,
  cursorWebInstallLink,
  findUnexpectedInstallLinks,
  SERVER_NAME,
  STDIO_ARGS,
  STDIO_COMMAND,
  vscodeInstallLink,
  vscodeRedirectLink,
} from "./install-links.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_CURSOR_LINK =
  "cursor://anysphere.cursor-deeplink/mcp/install?name=loredesk&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxvcmVkZXNrIiwibWNwIiwiLS1hcyIsImFnZW50OmFzc2lzdGFudCJdfQ%3D%3D";
const EXPECTED_CURSOR_WEB_LINK =
  "https://cursor.com/en/install-mcp?name=loredesk&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxvcmVkZXNrIiwibWNwIiwiLS1hcyIsImFnZW50OmFzc2lzdGFudCJdfQ%3D%3D";
const EXPECTED_VSCODE_LINK =
  "vscode:mcp/install?%7B%22name%22%3A%22loredesk%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loredesk%22%2C%22mcp%22%2C%22--as%22%2C%22agent%3Aassistant%22%5D%7D";
const EXPECTED_INSIDERS_LINK =
  "vscode-insiders:mcp/install?%7B%22name%22%3A%22loredesk%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loredesk%22%2C%22mcp%22%2C%22--as%22%2C%22agent%3Aassistant%22%5D%7D";
const EXPECTED_VSCODE_REDIRECT =
  "https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522loredesk%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522loredesk%2522%252C%2522mcp%2522%252C%2522--as%2522%252C%2522agent%253Aassistant%2522%255D%257D";

describe("install links", () => {
  it("generates the exact Cursor deeplink and round-trips its config", () => {
    const link = cursorInstallLink();
    expect(link).toBe(EXPECTED_CURSOR_LINK);

    const parsed = new URL(link);
    expect(parsed.searchParams.get("name")).toBe(SERVER_NAME);
    const rawConfigParam = link.split("&config=")[1];
    const decodedJson = Buffer.from(decodeURIComponent(rawConfigParam), "base64").toString("utf8");
    expect(JSON.parse(decodedJson)).toEqual({
      command: STDIO_COMMAND,
      args: STDIO_ARGS,
    });
  });

  it("generates the exact Cursor HTTPS install link and round-trips its config", () => {
    const link = cursorWebInstallLink();
    expect(link).toBe(EXPECTED_CURSOR_WEB_LINK);

    const parsed = new URL(link);
    expect(parsed.searchParams.get("name")).toBe(SERVER_NAME);
    const rawConfigParam = link.split("&config=")[1];
    const decodedJson = Buffer.from(decodeURIComponent(rawConfigParam), "base64").toString("utf8");
    expect(JSON.parse(decodedJson)).toEqual({
      command: STDIO_COMMAND,
      args: STDIO_ARGS,
    });
  });

  it("generates the exact VS Code and Insiders links and round-trips their payloads", () => {
    const vscodeLink = vscodeInstallLink("vscode");
    const insidersLink = vscodeInstallLink("vscode-insiders");
    expect(vscodeLink).toBe(EXPECTED_VSCODE_LINK);
    expect(insidersLink).toBe(EXPECTED_INSIDERS_LINK);

    for (const link of [vscodeLink, insidersLink]) {
      const query = link.slice(link.indexOf("?") + 1);
      expect(JSON.parse(decodeURIComponent(query))).toEqual({
        name: SERVER_NAME,
        command: STDIO_COMMAND,
        args: STDIO_ARGS,
      });
    }
  });

  it("generates web redirect links that decode back to the VS Code links", () => {
    const vscodeRedirect = vscodeRedirectLink("vscode");
    const insidersRedirect = vscodeRedirectLink("vscode-insiders");
    expect(vscodeRedirect).toBe(EXPECTED_VSCODE_REDIRECT);

    expect(new URL(vscodeRedirect).searchParams.get("url")).toBe(vscodeInstallLink("vscode"));
    expect(new URL(insidersRedirect).searchParams.get("url")).toBe(
      vscodeInstallLink("vscode-insiders"),
    );
  });

  it("matches stdio command and args across client config examples and gemini-extension.json", () => {
    const claudeConfig = JSON.parse(
      readFileSync(join(ROOT, "examples/claude-code/.mcp.json"), "utf8"),
    );
    expect(claudeConfig.mcpServers[SERVER_NAME].command).toBe(STDIO_COMMAND);
    expect(claudeConfig.mcpServers[SERVER_NAME].args).toEqual(STDIO_ARGS);

    const codexToml = readFileSync(join(ROOT, "examples/codex/config.toml"), "utf8");
    const commandMatch = codexToml.match(/^command\s*=\s*(".*")$/m);
    const argsMatch = codexToml.match(/^args\s*=\s*(\[.*\])$/m);
    expect(commandMatch).not.toBeNull();
    expect(argsMatch).not.toBeNull();
    expect(JSON.parse(commandMatch[1])).toBe(STDIO_COMMAND);
    expect(JSON.parse(argsMatch[1])).toEqual(STDIO_ARGS);

    const windsurfConfig = JSON.parse(
      readFileSync(join(ROOT, "examples/windsurf/mcp_config.json"), "utf8"),
    );
    expect(windsurfConfig.mcpServers[SERVER_NAME].command).toBe(STDIO_COMMAND);
    expect(windsurfConfig.mcpServers[SERVER_NAME].args).toEqual(STDIO_ARGS);

    const zedConfig = JSON.parse(readFileSync(join(ROOT, "examples/zed/settings.json"), "utf8"));
    expect(zedConfig.context_servers[SERVER_NAME].command).toBe(STDIO_COMMAND);
    expect(zedConfig.context_servers[SERVER_NAME].args).toEqual(STDIO_ARGS);

    const geminiManifest = JSON.parse(readFileSync(join(ROOT, "gemini-extension.json"), "utf8"));
    expect(geminiManifest.name).toBe(SERVER_NAME);
    expect(typeof geminiManifest.version).toBe("string");
    expect(geminiManifest.version.length).toBeGreaterThan(0);
    expect(geminiManifest.mcpServers[SERVER_NAME].command).toBe(STDIO_COMMAND);
    expect(geminiManifest.mcpServers[SERVER_NAME].args).toEqual(STDIO_ARGS);
  });

  it("matches the local stdio config printed by loredesk connect", () => {
    const { snippets } = buildLocalConnectOutput({ actor: "agent:assistant" });
    const cursorConfig = JSON.parse(snippets.cursor);

    expect(cursorConfig.mcpServers.loredesk.command).toBe(STDIO_COMMAND);
    expect(cursorConfig.mcpServers.loredesk.args).toEqual(STDIO_ARGS);
    expect(snippets.custom).toBe("npx -y loredesk mcp --as agent:assistant");
  });

  it("keeps README.md and docs/install.md in sync with the generated links", () => {
    expect(checkInstallLinks(ROOT)).toEqual([]);

    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const installDoc = readFileSync(join(ROOT, "docs/install.md"), "utf8");

    for (const content of [readme, installDoc]) {
      expect(content).toContain(cursorWebInstallLink());
      expect(content).toContain(vscodeRedirectLink("vscode"));
      expect(content).toContain(vscodeRedirectLink("vscode-insiders"));
    }

    expect(readme).not.toContain("cursor://");
    expect(installDoc).toContain(cursorInstallLink());
    expect(installDoc).toContain(vscodeInstallLink("vscode"));
    expect(installDoc).toContain(vscodeInstallLink("vscode-insiders"));
  });

  it("detects stale or unexpected install links in markdown content", () => {
    const validMarkdown = [
      `[Add to Cursor](${cursorWebInstallLink()})`,
      `[VS Code](${vscodeRedirectLink("vscode")})`,
      `[Insiders](${vscodeRedirectLink("vscode-insiders")})`,
      `Direct: \`${cursorInstallLink()}\` \`${vscodeInstallLink("vscode")}\` \`${vscodeInstallLink("vscode-insiders")}\``,
      "Docs: `https://vscode.dev/redirect?url=...` and <https://cursor.com/docs/mcp/install-links>",
    ].join("\n");

    expect(findUnexpectedInstallLinks("docs/install.md", validMarkdown)).toEqual([]);

    const staleCursorWeb = "https://cursor.com/en/install-mcp?name=loredesk&config=c3RhbGU%3D";
    const staleCursorNoLocale = "https://cursor.com/install-mcp?name=loredesk&config=c3RhbGU%3D";
    const staleCursorDeeplink =
      "cursor://anysphere.cursor-deeplink/mcp/install?name=loredesk&config=c3RhbGU%3D";
    const staleVscode = "vscode:mcp/install?%7B%22name%22%3A%22stale%22%7D";
    const staleInsiders = "vscode-insiders:mcp/install?%7B%22name%22%3A%22stale%22%7D";
    const staleRedirect = "https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3Fstale";

    const staleMarkdown = [
      `[Add to Cursor](${cursorWebInstallLink()})`,
      `[Old Cursor](${staleCursorWeb})`,
      `[Old Cursor no locale](${staleCursorNoLocale})`,
      `Old deeplink: \`${staleCursorDeeplink}\``,
      `Old VS Code: \`${staleVscode}\` and \`${staleInsiders}\``,
      `[Old redirect](${staleRedirect})`,
    ].join("\n");

    expect(findUnexpectedInstallLinks("README.md", staleMarkdown)).toEqual([
      { file: "README.md", url: staleCursorWeb },
      { file: "README.md", url: staleCursorNoLocale },
      { file: "README.md", url: staleCursorDeeplink },
      { file: "README.md", url: staleVscode },
      { file: "README.md", url: staleInsiders },
      { file: "README.md", url: staleRedirect },
    ]);
  });

  it("ignores sentence punctuation after a valid install link", () => {
    const cursor = cursorWebInstallLink();
    const vscode = vscodeRedirectLink("vscode");
    const content = [
      `Install it from ${cursor}.`,
      `Use ${cursor}, or ${vscode}; see also ${vscode}: done!`,
      `Really? ${cursor}?`,
    ].join("\n");
    expect(findUnexpectedInstallLinks("docs/install.md", content)).toEqual([]);

    const stale = "https://cursor.com/en/install-mcp?name=loredesk&config=c3RhbGU%3D";
    expect(findUnexpectedInstallLinks("README.md", `Old link: ${stale}.`)).toEqual([
      { file: "README.md", url: stale },
    ]);
  });

  it("reports stale extra install links from checkInstallLinks", () => {
    const tmp = mkdtempSync(join(tmpdir(), "loredesk-install-links-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      const staleLink = "https://cursor.com/en/install-mcp?name=loredesk&config=stale";
      const readme = `${readFileSync(join(ROOT, "README.md"), "utf8")}\n[Stale](${staleLink})\n`;
      const installDoc = readFileSync(join(ROOT, "docs/install.md"), "utf8");
      writeFileSync(join(tmp, "README.md"), readme, "utf8");
      writeFileSync(join(tmp, "docs/install.md"), installDoc, "utf8");

      expect(checkInstallLinks(tmp)).toEqual([
        { kind: "unexpected", file: "README.md", url: staleLink },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
