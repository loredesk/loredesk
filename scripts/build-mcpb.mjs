#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MCPB_CLI_PKG = "@anthropic-ai/mcpb@2.1.2";
const isWindows = process.platform === "win32";
const pnpmBin = isWindows ? "pnpm.cmd" : "pnpm";
const npxBin = isWindows ? "npx.cmd" : "npx";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = join(repoRoot, "packages", "cli");
const cliDistDir = join(cliDir, "dist");
const mcpbDir = join(repoRoot, "mcpb");
const distDir = join(mcpbDir, "dist");
const stageDir = join(distDir, "stage");
const stageServerDir = join(stageDir, "server");

/**
 * Runs a command synchronously with inherited stdio and exits on failure.
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
function runOrFail(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: isWindows,
  });
  if (result.error) {
    console.error(`Failed to run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const cliPkg = JSON.parse(await readFile(join(cliDir, "package.json"), "utf8"));
const manifest = JSON.parse(await readFile(join(mcpbDir, "manifest.json"), "utf8"));

if (typeof cliPkg.version !== "string" || cliPkg.version.length === 0) {
  console.error("packages/cli/package.json is missing a valid version.");
  process.exit(1);
}

if (manifest.version !== cliPkg.version) {
  console.error(
    `Version mismatch: mcpb/manifest.json has "${manifest.version}", expected "${cliPkg.version}" from packages/cli/package.json.`,
  );
  process.exit(1);
}

const version = cliPkg.version;

if (process.env.MCPB_SKIP_BUILD !== "1") {
  runOrFail(pnpmBin, ["--filter", "loredesk", "build"], repoRoot);
}

await rm(stageDir, { recursive: true, force: true });
await mkdir(stageServerDir, { recursive: true });

await copyFile(join(mcpbDir, "manifest.json"), join(stageDir, "manifest.json"));
await copyFile(join(repoRoot, "docs", "logo.png"), join(stageDir, "icon.png"));
await copyFile(join(repoRoot, "LICENSE"), join(stageDir, "LICENSE"));
await copyFile(join(repoRoot, "README.md"), join(stageDir, "README.md"));
await writeFile(
  join(stageDir, "package.json"),
  `${JSON.stringify(
    {
      name: "loredesk-mcpb",
      private: true,
      type: "module",
      version,
    },
    null,
    2,
  )}\n`,
  "utf8",
);

await cp(cliDistDir, stageServerDir, { recursive: true });
await copyFile(join(mcpbDir, "server", "mcpb-entry.mjs"), join(stageServerDir, "mcpb-entry.mjs"));

const outputPath = join(distDir, `loredesk-${version}.mcpb`);
await rm(outputPath, { force: true });

runOrFail(npxBin, ["-y", MCPB_CLI_PKG, "validate", join(stageDir, "manifest.json")], repoRoot);
runOrFail(npxBin, ["-y", MCPB_CLI_PKG, "pack", stageDir, outputPath], repoRoot);
runOrFail(npxBin, ["-y", MCPB_CLI_PKG, "info", outputPath], repoRoot);

const { size } = await stat(outputPath);
console.log(`Built MCPB bundle: ${outputPath} (${size} bytes)`);
