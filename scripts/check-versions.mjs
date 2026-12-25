#!/usr/bin/env node
// Release version and manifest hygiene check.
// Verifies that all published manifests and CLI_VERSION stay in sync with packages/cli/package.json.
//
// Usage: node scripts/check-versions.mjs

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @param {string} relPath
 * @param {string[]} errors
 * @returns {Record<string, unknown> | null}
 */
function readJsonFile(relPath, errors) {
  const fullPath = join(rootDir, relPath);
  let raw;
  try {
    raw = readFileSync(fullPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`${relPath}: failed to read file (${message})`);
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`${relPath}: invalid JSON (${message})`);
    return null;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push(`${relPath}: expected a JSON object at the top level`);
    return null;
  }

  return /** @type {Record<string, unknown>} */ (parsed);
}

function main() {
  /** @type {string[]} */
  const errors = [];

  const cliPkg = readJsonFile("packages/cli/package.json", errors);
  const cliVersion =
    cliPkg && typeof cliPkg.version === "string" && cliPkg.version.trim().length > 0
      ? cliPkg.version.trim()
      : null;

  if (!cliVersion) {
    errors.push("packages/cli/package.json: `version` must be a non-empty string");
    for (const err of errors) {
      console.error(`check-versions: ${err}`);
    }
    process.exit(1);
  }

  const rootPkg = readJsonFile("package.json", errors);
  if (rootPkg && rootPkg.version !== cliVersion) {
    errors.push(
      `package.json: version ${JSON.stringify(rootPkg.version)} !== ${JSON.stringify(cliVersion)}`,
    );
  }

  const serverJson = readJsonFile("server.json", errors);
  if (serverJson) {
    if (serverJson.version !== cliVersion) {
      errors.push(
        `server.json: version ${JSON.stringify(serverJson.version)} !== ${JSON.stringify(cliVersion)}`,
      );
    }
    if (!Array.isArray(serverJson.packages) || serverJson.packages.length === 0) {
      errors.push("server.json: `packages` must be a non-empty array");
    } else {
      for (const [index, entry] of serverJson.packages.entries()) {
        const pkgVersion =
          entry && typeof entry === "object"
            ? /** @type {Record<string, unknown>} */ (entry).version
            : undefined;
        if (pkgVersion !== cliVersion) {
          errors.push(
            `server.json: packages[${index}].version ${JSON.stringify(pkgVersion)} !== ${JSON.stringify(cliVersion)}`,
          );
        }
      }
    }
  }

  const mcpbManifest = readJsonFile("mcpb/manifest.json", errors);
  if (mcpbManifest && mcpbManifest.version !== cliVersion) {
    errors.push(
      `mcpb/manifest.json: version ${JSON.stringify(mcpbManifest.version)} !== ${JSON.stringify(cliVersion)}`,
    );
  }

  const geminiExtension = readJsonFile("gemini-extension.json", errors);
  if (geminiExtension && geminiExtension.version !== cliVersion) {
    errors.push(
      `gemini-extension.json: version ${JSON.stringify(geminiExtension.version)} !== ${JSON.stringify(cliVersion)}`,
    );
  }

  const claudePlugin = readJsonFile("plugins/loredesk/.claude-plugin/plugin.json", errors);
  if (claudePlugin && claudePlugin.version !== cliVersion) {
    errors.push(
      `plugins/loredesk/.claude-plugin/plugin.json: version ${JSON.stringify(claudePlugin.version)} !== ${JSON.stringify(cliVersion)}`,
    );
  }

  const claudePluginMcp = readJsonFile("plugins/loredesk/.mcp.json", errors);
  if (claudePluginMcp) {
    const servers =
      claudePluginMcp.mcpServers &&
      typeof claudePluginMcp.mcpServers === "object" &&
      !Array.isArray(claudePluginMcp.mcpServers)
        ? /** @type {Record<string, unknown>} */ (claudePluginMcp.mcpServers)
        : null;
    const loredeskServer =
      servers?.loredesk && typeof servers.loredesk === "object" && !Array.isArray(servers.loredesk)
        ? /** @type {Record<string, unknown>} */ (servers.loredesk)
        : null;
    const args = Array.isArray(loredeskServer?.args) ? loredeskServer.args : null;
    const expectedPinned = `loredesk@${cliVersion}`;
    if (loredeskServer?.command !== "npx" || !args || args[0] !== "-y") {
      errors.push(
        `plugins/loredesk/.mcp.json: expected mcpServers.loredesk to run npx -y ${expectedPinned} mcp`,
      );
    } else if (args[1] !== expectedPinned) {
      errors.push(
        `plugins/loredesk/.mcp.json: pinned package ${JSON.stringify(args[1])} !== ${JSON.stringify(expectedPinned)}`,
      );
    }
  }

  const glamaJson = readJsonFile("glama.json", errors);
  if (glamaJson) {
    if (typeof glamaJson.$schema !== "string" || glamaJson.$schema.trim().length === 0) {
      errors.push("glama.json: `$schema` must be a non-empty string");
    }
    if (
      !Array.isArray(glamaJson.maintainers) ||
      glamaJson.maintainers.length === 0 ||
      !glamaJson.maintainers.every((m) => typeof m === "string" && m.trim().length > 0)
    ) {
      errors.push("glama.json: `maintainers` must be a non-empty array of non-empty strings");
    }
    if (Object.hasOwn(glamaJson, "version") && glamaJson.version !== cliVersion) {
      errors.push(
        `glama.json: version ${JSON.stringify(glamaJson.version)} !== ${JSON.stringify(cliVersion)}`,
      );
    }
  }

  const cliTsRelPath = "packages/cli/src/cli.ts";
  try {
    const cliTs = readFileSync(join(rootDir, cliTsRelPath), "utf8");
    const match = /export\s+const\s+CLI_VERSION\s*=\s*"([^"]+)"/.exec(cliTs);
    if (!match?.[1]) {
      errors.push(`${cliTsRelPath}: could not find \`export const CLI_VERSION = "..."\``);
    } else if (match[1] !== cliVersion) {
      errors.push(
        `${cliTsRelPath}: CLI_VERSION ${JSON.stringify(match[1])} !== ${JSON.stringify(cliVersion)}`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`${cliTsRelPath}: failed to read file (${message})`);
  }

  if (errors.length > 0) {
    console.error("check-versions: release version / manifest check failed:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `check-versions: ok (v${cliVersion}) — package.json, packages/cli/package.json, server.json, mcpb/manifest.json, gemini-extension.json, plugins/loredesk/.claude-plugin/plugin.json, plugins/loredesk/.mcp.json, glama.json, packages/cli/src/cli.ts`,
  );
}

main();
