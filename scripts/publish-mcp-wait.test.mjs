import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "publish-mcp.yml");

function extractWaitStepRunScript(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const stepIdx = lines.findIndex((line) =>
    /^\s*-\s+name:\s+Wait for npm package version\s*$/.test(line),
  );
  if (stepIdx === -1) {
    throw new Error("Could not find 'Wait for npm package version' step in publish-mcp.yml");
  }

  let runIdx = -1;
  for (let i = stepIdx + 1; i < lines.length; i++) {
    if (/^\s*-\s+name:/.test(lines[i])) break;
    if (/^\s*run:\s*\|\s*$/.test(lines[i])) {
      runIdx = i;
      break;
    }
  }
  if (runIdx === -1) {
    throw new Error("Could not find 'run: |' block in Wait for npm package version step");
  }

  let blockIndent = -1;
  const scriptLines = [];
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      scriptLines.push("");
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (blockIndent === -1) {
      blockIndent = indent;
    } else if (indent < blockIndent) {
      break;
    }
    scriptLines.push(line.slice(blockIndent));
  }

  while (scriptLines.length > 0 && scriptLines[scriptLines.length - 1] === "") {
    scriptLines.pop();
  }
  return `${scriptLines.join("\n")}\n`;
}

function extractCondenseSnippet(runScript) {
  const startMarker = 'err_code=""';
  const endMarker = 'last_err="(empty stderr)"';
  const startIdx = runScript.indexOf(startMarker);
  const endMarkerIdx = runScript.indexOf(endMarker, startIdx);
  if (startIdx === -1 || endMarkerIdx === -1) {
    throw new Error("Could not locate npm error-condensing block in wait step script");
  }
  const fiIdx = runScript.indexOf("\n", endMarkerIdx);
  const closingFiIdx = runScript.indexOf("fi", fiIdx);
  if (closingFiIdx === -1) {
    throw new Error("Could not locate closing fi for npm error-condensing block");
  }
  const lineStart = runScript.lastIndexOf("\n", startIdx) + 1;
  const lineEnd = runScript.indexOf("\n", closingFiIdx);
  const snippet = runScript.slice(lineStart, lineEnd === -1 ? runScript.length : lineEnd);
  return `set -euo pipefail\nerr_file="$1"\n${snippet}\nprintf '%s\\n' "$last_err"\n`;
}

describe("publish-mcp npm wait error condensing", () => {
  const workflowText = readFileSync(WORKFLOW_PATH, "utf8");
  const fullWaitScript = extractWaitStepRunScript(workflowText);
  const condenseScript = extractCondenseSnippet(fullWaitScript);
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  function runCondense(stderrContent) {
    const dir = mkdtempSync(join(tmpdir(), "loredesk-publish-mcp-"));
    tempDirs.push(dir);
    const errFile = join(dir, "stderr.txt");
    writeFileSync(errFile, stderrContent, "utf8");
    const out = execFileSync("bash", ["-c", condenseScript, "--", errFile], {
      encoding: "utf8",
    });
    return out.replace(/\n$/, "");
  }

  it("passes bash -n syntax validation for the extracted wait step and condensing snippet", () => {
    execFileSync("bash", ["-n"], { input: fullWaitScript, encoding: "utf8" });
    execFileSync("bash", ["-n"], { input: condenseScript, encoding: "utf8" });
  });

  it("skips syscall and errno lines in modern npm error output to pick the meaningful message", () => {
    const stderr = [
      "npm error code EAI_AGAIN",
      "npm error syscall getaddrinfo",
      "npm error errno EAI_AGAIN",
      "npm error request to https://registry.npmjs.org/loredesk failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org",
      "npm error A complete log of this run can be found in: /home/runner/.npm/_logs/debug.log",
      "",
    ].join("\n");

    expect(runCondense(stderr)).toBe(
      "EAI_AGAIN request to https://registry.npmjs.org/loredesk failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org",
    );
  });

  it("skips syscall and errno lines in legacy npm ERR! output", () => {
    const stderr = [
      "npm ERR! code ENOTFOUND",
      "npm ERR! syscall getaddrinfo",
      "npm ERR! errno ENOTFOUND",
      "npm ERR! network request to https://registry.npmjs.org/loredesk failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org",
      "npm ERR! network This is a problem related to network connectivity.",
      "",
    ].join("\n");

    expect(runCondense(stderr)).toBe(
      "ENOTFOUND network request to https://registry.npmjs.org/loredesk failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org",
    );
  });

  it("handles CRLF line endings without leaving carriage returns", () => {
    const stderr = [
      "npm error code ECONNRESET",
      "npm error syscall read",
      "npm error errno -104",
      "npm error request to https://registry.npmjs.org/loredesk failed, reason: read ECONNRESET",
      "",
    ].join("\r\n");

    const result = runCondense(stderr);
    expect(result).toBe(
      "ECONNRESET request to https://registry.npmjs.org/loredesk failed, reason: read ECONNRESET",
    );
    expect(result).not.toContain("\r");
  });

  it("falls back sensibly when all npm message lines are syscall/errno lines", () => {
    const withCode = [
      "npm error code ECONNRESET",
      "npm error syscall read",
      "npm error errno -104",
    ].join("\n");
    expect(runCondense(withCode)).toBe("ECONNRESET syscall read");

    const withoutCode = ["npm ERR! syscall connect", "npm ERR! errno ECONNREFUSED"].join("\n");
    expect(runCondense(withoutCode)).toBe("syscall connect");
  });

  it("picks the first meaningful message when no npm code line is present", () => {
    const stderr = [
      "npm error syscall getaddrinfo",
      "npm error errno EAI_AGAIN",
      "npm error network timeout while contacting registry",
    ].join("\n");
    expect(runCondense(stderr)).toBe("network timeout while contacting registry");
  });

  it("keeps standard E404 messages and handles empty or whitespace-only stderr", () => {
    const e404 = [
      "npm error code E404",
      "npm error 404 Not Found - GET https://registry.npmjs.org/loredesk - Not found",
      "npm error 404",
    ].join("\n");
    expect(runCondense(e404)).toBe(
      "E404 404 Not Found - GET https://registry.npmjs.org/loredesk - Not found",
    );

    expect(runCondense("")).toBe("(empty stderr)");
    expect(runCondense("   \r\n\t\r\n")).toBe("(empty stderr)");
  });
});
