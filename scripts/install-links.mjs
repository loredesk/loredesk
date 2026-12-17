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

function cursorQuery() {
  const payload = JSON.stringify({ command: STDIO_COMMAND, args: STDIO_ARGS });
  const encoded = encodeURIComponent(Buffer.from(payload, "utf8").toString("base64"));
  return `name=${encodeURIComponent(SERVER_NAME)}&config=${encoded}`;
}

/**
 * Builds the Cursor one-click MCP install deeplink.
 * @returns {string}
 */
export function cursorInstallLink() {
  return `cursor://anysphere.cursor-deeplink/mcp/install?${cursorQuery()}`;
}

/**
 * Builds the Cursor HTTPS web install link (clickable on GitHub and other web pages).
 * @returns {string}
 */
export function cursorWebInstallLink() {
  return `https://cursor.com/en/install-mcp?${cursorQuery()}`;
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

const INSTALL_LINK_RE =
  /(?:https?:\/\/cursor\.com\/(?:[a-zA-Z0-9-]+\/)?install-mcp\?|cursor:\/\/anysphere\.cursor-deeplink\/|(?<![\w-])vscode(?:-insiders)?:mcp\/install\?|https?:\/\/vscode\.dev\/redirect\?url=vscode)[^\s)`"'<>]*/g;

/**
 * Finds any Cursor or VS Code MCP install links in `content` that do not exactly match
 * one of the generated install links.
 * @param {string} file
 * @param {string} content
 * @returns {Array<{ file: string, url: string }>}
 */
export function findUnexpectedInstallLinks(file, content) {
  const allowed = new Set([
    cursorWebInstallLink(),
    cursorInstallLink(),
    vscodeInstallLink("vscode"),
    vscodeInstallLink("vscode-insiders"),
    vscodeRedirectLink("vscode"),
    vscodeRedirectLink("vscode-insiders"),
  ]);

  const unexpected = [];
  for (const match of content.matchAll(INSTALL_LINK_RE)) {
    // Sentence punctuation right after a bare link (e.g. "...install-mcp?config=xyz.") is not part of the link.
    const url = match[0].replace(/[.,;:!?]+$/, "");
    if (!allowed.has(url)) {
      unexpected.push({ file, url });
    }
  }
  return unexpected;
}

/**
 * Checks that README.md and docs/install.md contain every expected generated install link
 * and no stale or unexpected install links.
 * @param {string} rootDir
 * @returns {Array<{ kind: "missing", file: string, label: string, url: string } | { kind: "unexpected", file: string, url: string }>}
 */
export function checkInstallLinks(rootDir) {
  const cursorWeb = cursorWebInstallLink();
  const vscode = vscodeInstallLink("vscode");
  const insiders = vscodeInstallLink("vscode-insiders");
  const vscodeRedirect = vscodeRedirectLink("vscode");
  const insidersRedirect = vscodeRedirectLink("vscode-insiders");

  const expectations = [
    {
      file: "README.md",
      links: [
        { label: "Cursor (web)", url: cursorWeb },
        { label: "VS Code redirect", url: vscodeRedirect },
        { label: "VS Code Insiders redirect", url: insidersRedirect },
      ],
    },
    {
      file: "docs/install.md",
      links: [
        { label: "Cursor (web)", url: cursorWeb },
        { label: "VS Code", url: vscode },
        { label: "VS Code Insiders", url: insiders },
        { label: "VS Code redirect", url: vscodeRedirect },
        { label: "VS Code Insiders redirect", url: insidersRedirect },
      ],
    },
  ];

  const issues = [];
  for (const { file, links } of expectations) {
    const content = readFileSync(join(rootDir, file), "utf8");
    for (const { label, url } of links) {
      if (!content.includes(url)) {
        issues.push({ kind: "missing", file, label, url });
      }
    }
    for (const item of findUnexpectedInstallLinks(file, content)) {
      issues.push({ kind: "unexpected", ...item });
    }
  }
  return issues;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const issues = checkInstallLinks(rootDir);
    if (issues.length > 0) {
      for (const item of issues) {
        if (item.kind === "unexpected") {
          console.error(`unexpected install link in ${item.file}: ${item.url}`);
        } else {
          console.error(`missing ${item.label} link in ${item.file}: ${item.url}`);
        }
      }
      process.exit(1);
    }
    console.log("install links OK");
    return;
  }

  console.log(`Cursor (web): ${cursorWebInstallLink()}`);
  console.log(`Cursor (deeplink): ${cursorInstallLink()}`);
  console.log(`VS Code: ${vscodeInstallLink("vscode")}`);
  console.log(`VS Code Insiders: ${vscodeInstallLink("vscode-insiders")}`);
  console.log(`VS Code (web redirect): ${vscodeRedirectLink("vscode")}`);
  console.log(`VS Code Insiders (web redirect): ${vscodeRedirectLink("vscode-insiders")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
