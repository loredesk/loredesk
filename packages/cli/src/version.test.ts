import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_SERVER_VERSION } from "@loredesk/server";
import { describe, expect, it } from "vitest";
import { CLI_VERSION } from "./cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PKG_PATH = resolve(HERE, "../package.json");
const SERVER_JSON_PATH = resolve(HERE, "../../../server.json");
const MCPB_MANIFEST_PATH = resolve(HERE, "../../../mcpb/manifest.json");
const GEMINI_EXTENSION_JSON_PATH = resolve(HERE, "../../../gemini-extension.json");

describe("version consistency", () => {
  it("keeps CLI_VERSION, MCP_SERVER_VERSION, packages/cli/package.json, and server.json in sync", async () => {
    const cliPkg = JSON.parse(await readFile(CLI_PKG_PATH, "utf8")) as { version: string };
    const serverJson = JSON.parse(await readFile(SERVER_JSON_PATH, "utf8")) as {
      version: string;
      packages: { version: string }[];
    };

    expect(CLI_VERSION).toBe(cliPkg.version);
    expect(serverJson.version).toBe(cliPkg.version);
    expect(serverJson.packages[0]?.version).toBe(cliPkg.version);
    expect(MCP_SERVER_VERSION).toBe(cliPkg.version);
  });

  it("keeps mcpb/manifest.json version and entry_point in sync", async () => {
    const cliPkg = JSON.parse(await readFile(CLI_PKG_PATH, "utf8")) as { version: string };
    const manifest = JSON.parse(await readFile(MCPB_MANIFEST_PATH, "utf8")) as {
      version: string;
      server: { entry_point: string };
    };

    expect(manifest.version).toBe(cliPkg.version);
    expect(manifest.server.entry_point).toBe("server/mcpb-entry.mjs");
  });

  it("keeps gemini-extension.json version in sync with packages/cli/package.json", async () => {
    const cliPkg = JSON.parse(await readFile(CLI_PKG_PATH, "utf8")) as { version: string };
    const geminiExtensionJson = JSON.parse(await readFile(GEMINI_EXTENSION_JSON_PATH, "utf8")) as {
      version: string;
    };

    expect(geminiExtensionJson.version).toBe(cliPkg.version);
  });
});
