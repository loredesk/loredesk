#!/usr/bin/env node
// Single source of truth for one-click MCP install links.
//
// Usage:
//   node scripts/install-links.mjs          # print all generated links
//   node scripts/install-links.mjs --check  # verify README.md and docs/install.md contain them

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SERVER_NAME = "loredesk";
export const STDIO_COMMAND = "npx";
export const STDIO_ARGS = ["-y", "loredesk", "mcp", "--as", "agent:assistant"];

/**
 * Builds the Cursor one-click MCP install deeplink.
 * @returns {string}
 */
export function cursorInstallLink() {
  const payload = JSON.stringify({ command: STDIO_COMMAND, args: STDIO_ARGS });
  const encoded = encodeURIComponent(Buffer.from(payload, "utf8").toString("base64"));
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(SERVER_NAME)}&config=${encoded}`;
}

/**
 * Builds the VS Code (or VS Code Insiders) one-click MCP install URI.
 * @param {"vscode" | "vscode-insiders"} [scheme]
 * @returns {string}
 */
export function vscodeInstallLink(scheme = "vscode") {
  const payload = JSON.stringify({
    name: SERVER_NAME,
    command: STDIO_COMMAND,
    args: STDIO_ARGS,
  });
  return `${scheme}:mcp/install?${encodeURIComponent(payload)}`;
}

/**
 * Wraps a VS Code install URI in the vscode.dev web redirect so it is clickable on web pages.
 * @param {"vscode" | "vscode-insiders"} [scheme]
 * @returns {string}
 */
export function vscodeRedirectLink(scheme = "vscode") {
  return `https://vscode.dev/redirect?url=${encodeURIComponent(vscodeInstallLink(scheme))}`;
}

/**
 * Checks that README.md and docs/install.md contain every expected generated install link.
 * @param {string} rootDir
 * @returns {Array<{ file: string, label: string, url: string }>}
 */
export function checkInstallLinks(rootDir) {
  const cursor = cursorInstallLink();
  const vscode = vscodeInstallLink("vscode");
  const insiders = vscodeInstallLink("vscode-insiders");
  const vscodeRedirect = vscodeRedirectLink("vscode");
  const insidersRedirect = vscodeRedirectLink("vscode-insiders");

  const expectations = [
    {
      file: "README.md",
      links: [
        { label: "Cursor", url: cursor },
        { label: "VS Code redirect", url: vscodeRedirect },
        { label: "VS Code Insiders redirect", url: insidersRedirect },
      ],
    },
    {
      file: "docs/install.md",
      links: [
        { label: "Cursor", url: cursor },
        { label: "VS Code", url: vscode },
        { label: "VS Code Insiders", url: insiders },
        { label: "VS Code redirect", url: vscodeRedirect },
        { label: "VS Code Insiders redirect", url: insidersRedirect },
      ],
    },
  ];

  const missing = [];
  for (const { file, links } of expectations) {
    const content = readFileSync(join(rootDir, file), "utf8");
    for (const { label, url } of links) {
      if (!content.includes(url)) {
        missing.push({ file, label, url });
      }
    }
  }
  return missing;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const missing = checkInstallLinks(rootDir);
    if (missing.length > 0) {
      for (const item of missing) {
        console.error(`missing ${item.label} link in ${item.file}: ${item.url}`);
      }
      process.exit(1);
    }
    console.log("install links OK");
    return;
  }

  console.log(`Cursor: ${cursorInstallLink()}`);
  console.log(`VS Code: ${vscodeInstallLink("vscode")}`);
  console.log(`VS Code Insiders: ${vscodeInstallLink("vscode-insiders")}`);
  console.log(`VS Code (web redirect): ${vscodeRedirectLink("vscode")}`);
  console.log(`VS Code Insiders (web redirect): ${vscodeRedirectLink("vscode-insiders")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
