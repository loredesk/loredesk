#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 16;

export const ALLOWED_MODES = new Set(["import", "export"]);
export const ALLOWED_FROM = new Set(["okf", "obsidian", "notion", "confluence"]);
export const ALLOWED_ON_EXISTING = new Set(["skip", "update", "error"]);

const ACTOR_RE = /^(agent|human):[a-z0-9][a-z0-9-_.]*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const DIST_TAG_RE = /^[a-z][a-z0-9._-]*$/;
const OUTPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const UNSAFE_CHARS_RE = /[\0\r\n]/;

/**
 * Parses a Node.js version string (e.g. "22.16.0") into numeric major/minor/patch.
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function parseNodeVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(raw).trim());
  if (!match) {
    throw new Error(`Unable to parse Node.js version: '${raw}'`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

/**
 * Verifies the runtime Node.js version is >= 22.16.
 * @param {string} [versionStr]
 */
export function assertSupportedNodeVersion(versionStr = process.versions.node) {
  const { major, minor } = parseNodeVersion(versionStr);
  if (major < MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)) {
    throw new Error(
      `Loredesk requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} (found ${versionStr}). Add an actions/setup-node step (for example, node-version: "22") before this action.`,
    );
  }
}

/**
 * Rejects NUL bytes and line breaks in any input value.
 * @param {string} name
 * @param {string} value
 */
function assertNoControlChars(name, value) {
  if (UNSAFE_CHARS_RE.test(value)) {
    throw new Error(`Invalid input '${name}': must not contain NUL bytes or newlines.`);
  }
}

/**
 * Validates the `loredesk-version` input (strict semver, dist-tag, or "local").
 * @param {string | undefined} raw
 * @returns {string}
 */
export function validateLoredeskVersion(raw) {
  const value = raw === undefined || raw === "" ? "latest" : raw;
  assertNoControlChars("loredesk-version", value);
  if (value === "local") return value;
  if (value.length <= 128 && (SEMVER_RE.test(value) || DIST_TAG_RE.test(value))) {
    return value;
  }
  throw new Error(
    `Invalid input 'loredesk-version': '${value}' (expected a semver like 0.2.1, a dist-tag like latest, or 'local').`,
  );
}

/**
 * Validates an optional `actor` input.
 * @param {string | undefined} raw
 * @returns {string | undefined}
 */
export function validateActor(raw) {
  if (raw === undefined || raw === "") return undefined;
  assertNoControlChars("actor", raw);
  if (!ACTOR_RE.test(raw)) {
    throw new Error(
      `Invalid input 'actor': '${raw}' (expected agent:<slug> or human:<slug> matching ${ACTOR_RE.source}).`,
    );
  }
  return raw;
}

/**
 * Validates an optional `default-type` input.
 * @param {string | undefined} raw
 * @returns {string | undefined}
 */
export function validateDefaultType(raw) {
  if (raw === undefined || raw === "") return undefined;
  assertNoControlChars("default-type", raw);
  if (raw.trim() === "") {
    throw new Error("Invalid input 'default-type': must not be blank.");
  }
  if (raw.startsWith("-")) {
    throw new Error("Invalid input 'default-type': must not start with '-'.");
  }
  return raw;
}

/**
 * Resolves a workspace-confined path and formats a flag-safe relative CLI argument.
 * Rejects leading '-', NUL/newlines, and any path resolving outside workspaceDir.
 * @param {string} workspaceDir
 * @param {string} rawPath
 * @param {string} inputName
 * @param {{ allowWorkspaceRoot?: boolean }} [options]
 * @returns {{ absolute: string, relative: string, cliArg: string }}
 */
export function resolveWorkspacePath(workspaceDir, rawPath, inputName, options = {}) {
  assertNoControlChars(inputName, rawPath);
  if (rawPath.trim() === "") {
    throw new Error(`Invalid input '${inputName}': must not be blank.`);
  }
  if (rawPath.startsWith("-")) {
    throw new Error(
      `Invalid input '${inputName}': path must not start with '-' (use './${rawPath}' if a path segment starts with a dash).`,
    );
  }

  const workspaceRoot = resolve(workspaceDir);
  const resolved = resolve(workspaceRoot, rawPath);
  const rel = relative(workspaceRoot, resolved);

  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `Invalid input '${inputName}': '${rawPath}' resolves outside GITHUB_WORKSPACE ('${workspaceRoot}').`,
    );
  }
  if (!options.allowWorkspaceRoot && rel === "") {
    throw new Error(
      `Invalid input '${inputName}': '${rawPath}' resolves to the workspace root directory instead of a file path.`,
    );
  }

  // Always prefix non-root relative paths with "./" so the CLI argument can never start with "-".
  const cliArg = rel === "" ? "." : `.${sep}${rel}`;
  return {
    absolute: resolved,
    relative: rel,
    cliArg,
  };
}

/**
 * Ensures no existing path component or symlink under `workspaceDir` escapes `workspaceDir`.
 * @param {string} workspaceDir
 * @param {string} targetPath
 * @param {string} inputName
 */
export function assertRealpathWithinWorkspace(workspaceDir, targetPath, inputName) {
  const workspaceRoot = resolve(workspaceDir);
  if (!existsSync(workspaceRoot)) return;
  const realWorkspace = realpathSync(workspaceRoot);
  const resolvedTarget = resolve(targetPath);
  const relFromRoot = relative(workspaceRoot, resolvedTarget);
  if (relFromRoot === "" || relFromRoot === ".") return;
  if (relFromRoot === ".." || relFromRoot.startsWith(`..${sep}`) || isAbsolute(relFromRoot)) {
    throw new Error(
      `Invalid input '${inputName}': '${targetPath}' resolves outside GITHUB_WORKSPACE.`,
    );
  }

  let current = workspaceRoot;
  for (const segment of relFromRoot.split(sep)) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        // Remaining segments do not exist yet; every existing ancestor is already verified.
        return;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      let realLinkTarget;
      try {
        realLinkTarget = realpathSync(current);
      } catch {
        throw new Error(
          `Invalid input '${inputName}': '${targetPath}' traverses a dangling symlink inside GITHUB_WORKSPACE.`,
        );
      }
      const linkRel = relative(realWorkspace, realLinkTarget);
      if (linkRel === ".." || linkRel.startsWith(`..${sep}`) || isAbsolute(linkRel)) {
        throw new Error(
          `Invalid input '${inputName}': '${targetPath}' resolves through a symlink outside GITHUB_WORKSPACE.`,
        );
      }
    }
  }
}

/**
 * Ensures an export target path and its entire existing directory tree are safe to write into:
 * - No existing path component inside `workspaceDir` (including the target itself) may be a symlink.
 * - Any existing path component inside `workspaceDir` (including the target itself) must be a regular directory.
 * - If the target directory exists, every entry inside it at any depth must be a regular file or regular directory
 *   (rejecting symlinks, including dangling symlinks, as well as FIFOs, sockets, and devices without following symlinks).
 * - A missing target (or missing intermediate directory under verified ancestors) is allowed because `loredesk export` creates it.
 *
 * @param {string} workspaceDir
 * @param {string} targetPath
 * @param {string} [inputName]
 */
export function assertSafeExportTarget(workspaceDir, targetPath, inputName = "path") {
  const workspaceRoot = resolve(workspaceDir);
  const resolvedTarget = resolve(targetPath);
  const relFromRoot = relative(workspaceRoot, resolvedTarget);
  if (relFromRoot === ".." || relFromRoot.startsWith(`..${sep}`) || isAbsolute(relFromRoot)) {
    throw new Error(
      `Invalid input '${inputName}': '${targetPath}' resolves outside GITHUB_WORKSPACE.`,
    );
  }

  if (relFromRoot === "" || relFromRoot === ".") {
    let rootLstat;
    try {
      rootLstat = lstatSync(workspaceRoot);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        return;
      }
      throw err;
    }
    let rootStat = rootLstat;
    if (rootLstat.isSymbolicLink()) {
      try {
        rootStat = statSync(workspaceRoot);
      } catch {
        throw new Error(
          `Invalid input '${inputName}': '.' resolves to a dangling workspace symlink.`,
        );
      }
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Invalid input '${inputName}': '.' exists and is not a directory.`);
    }
  } else {
    let current = workspaceRoot;
    for (const segment of relFromRoot.split(sep)) {
      current = join(current, segment);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
          // Remaining segments do not exist yet; export will create them safely.
          return;
        }
        throw err;
      }
      const relPath = relative(workspaceRoot, current);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Invalid input '${inputName}': export target component '${relPath}' is a symlink (symlinks are not allowed in export targets).`,
        );
      }
      if (!stat.isDirectory()) {
        throw new Error(
          `Invalid input '${inputName}': export target '${relPath}' exists and is not a directory.`,
        );
      }
    }
  }

  // Target directory exists and is a regular directory; walk it without following symlinks.
  const stack = [resolvedTarget];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;
    const names = readdirSync(currentDir).sort();
    for (const name of names) {
      const entryPath = join(currentDir, name);
      const stat = lstatSync(entryPath);
      const relPath = relative(workspaceRoot, entryPath);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Invalid input '${inputName}': export target contains symlink '${relPath}' (symlinks are not allowed in export targets).`,
        );
      }
      if (stat.isDirectory()) {
        stack.push(entryPath);
      } else if (!stat.isFile()) {
        throw new Error(
          `Invalid input '${inputName}': export target contains non-regular entry '${relPath}' (only regular files and directories are allowed).`,
        );
      }
    }
  }
}

/**
 * Parses and validates all action inputs from environment variables.
 * @param {Record<string, string | undefined>} env
 */
export function parseInputs(env) {
  const workspaceRaw = env.GITHUB_WORKSPACE;
  if (workspaceRaw === undefined || workspaceRaw === "") {
    throw new Error("GITHUB_WORKSPACE environment variable must be set.");
  }
  assertNoControlChars("GITHUB_WORKSPACE", workspaceRaw);
  const workspaceDir = resolve(workspaceRaw);

  const modeRaw = env.INPUT_MODE;
  if (modeRaw === undefined || modeRaw === "") {
    throw new Error("Missing required input 'mode' (expected 'import' or 'export').");
  }
  assertNoControlChars("mode", modeRaw);
  if (!ALLOWED_MODES.has(modeRaw)) {
    throw new Error(`Invalid input 'mode': '${modeRaw}' (expected 'import' or 'export').`);
  }
  const mode = /** @type {"import" | "export"} */ (modeRaw);

  const fromRaw = env.INPUT_FROM;
  const from = fromRaw === undefined || fromRaw === "" ? "okf" : fromRaw;
  assertNoControlChars("from", from);
  if (!ALLOWED_FROM.has(from)) {
    throw new Error(
      `Invalid input 'from': '${from}' (expected 'okf', 'obsidian', 'notion', or 'confluence').`,
    );
  }

  const onExistingRaw = env.INPUT_ON_EXISTING;
  const onExisting = onExistingRaw === undefined || onExistingRaw === "" ? "skip" : onExistingRaw;
  assertNoControlChars("on-existing", onExisting);
  if (!ALLOWED_ON_EXISTING.has(onExisting)) {
    throw new Error(
      `Invalid input 'on-existing': '${onExisting}' (expected 'skip', 'update', or 'error').`,
    );
  }

  const includeDraftsRaw = env.INPUT_INCLUDE_DRAFTS;
  const includeDraftsStr =
    includeDraftsRaw === undefined || includeDraftsRaw === "" ? "false" : includeDraftsRaw;
  assertNoControlChars("include-drafts", includeDraftsStr);
  if (includeDraftsStr !== "true" && includeDraftsStr !== "false") {
    throw new Error(
      `Invalid input 'include-drafts': '${includeDraftsStr}' (expected 'true' or 'false').`,
    );
  }
  const includeDrafts = includeDraftsStr === "true";

  const defaultType = validateDefaultType(env.INPUT_DEFAULT_TYPE);
  const actor = validateActor(env.INPUT_ACTOR);
  const loredeskVersion = validateLoredeskVersion(env.INPUT_LOREDESK_VERSION);

  const defaultPath = mode === "import" ? "." : "okf";
  const pathRaw =
    env.INPUT_PATH === undefined || env.INPUT_PATH === "" ? defaultPath : env.INPUT_PATH;
  const targetPath = resolveWorkspacePath(workspaceDir, pathRaw, "path", {
    allowWorkspaceRoot: true,
  });

  const dbRaw = env.INPUT_DB === undefined || env.INPUT_DB === "" ? "lore.db" : env.INPUT_DB;
  // SQLite treats ":memory:" as an in-memory database, but the action passes db as "./:<path>"
  // so it would silently become a regular file named ":memory:" in the workspace.
  if (dbRaw === ":memory:" || dbRaw === "./:memory:") {
    throw new Error(
      "Invalid input 'db': ':memory:' is not supported by the GitHub Action (it would create a file named ':memory:'). Use a file path inside GITHUB_WORKSPACE, e.g. 'lore.db'.",
    );
  }
  const dbPath = resolveWorkspacePath(workspaceDir, dbRaw, "db", {
    allowWorkspaceRoot: false,
  });

  return {
    workspaceDir,
    mode,
    path: targetPath,
    db: dbPath,
    from,
    onExisting,
    defaultType,
    includeDrafts,
    actor,
    loredeskVersion,
  };
}

/**
 * Builds the CLI argv array (without the executable or script path).
 * Options use `--flag=value` and paths use `.` or `./<relative>` to prevent flag injection.
 * @param {ReturnType<typeof parseInputs>} inputs
 * @returns {string[]}
 */
export function buildCliArgs(inputs) {
  if (inputs.mode === "import") {
    const args = [
      "import",
      inputs.path.cliArg,
      `--db=${inputs.db.cliArg}`,
      `--from=${inputs.from}`,
      `--on-existing=${inputs.onExisting}`,
    ];
    if (inputs.defaultType !== undefined) {
      args.push(`--default-type=${inputs.defaultType}`);
    }
    if (inputs.actor !== undefined) {
      args.push(`--as=${inputs.actor}`);
    }
    args.push("--json");
    return args;
  }

  const args = ["export", inputs.path.cliArg, `--db=${inputs.db.cliArg}`];
  if (inputs.includeDrafts) {
    args.push("--include-drafts");
  }
  if (inputs.actor !== undefined) {
    args.push(`--as=${inputs.actor}`);
  }
  args.push("--json");
  return args;
}

/**
 * Resolves the path to the Loredesk CLI entrypoint script (`dist/bin.js`).
 * @param {ReturnType<typeof parseInputs>} inputs
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function resolveCliBinPath(inputs, env) {
  if (inputs.loredeskVersion === "local") {
    const actionRoot =
      env.GITHUB_ACTION_PATH && env.GITHUB_ACTION_PATH !== ""
        ? resolve(env.GITHUB_ACTION_PATH)
        : resolve(dirname(fileURLToPath(import.meta.url)), "..");
    return join(actionRoot, "packages", "cli", "dist", "bin.js");
  }
  if (!env.RUNNER_TEMP || env.RUNNER_TEMP === "") {
    throw new Error(
      "RUNNER_TEMP environment variable must be set when using a published loredesk-version.",
    );
  }
  return join(
    resolve(env.RUNNER_TEMP),
    "loredesk-action",
    "node_modules",
    "loredesk",
    "dist",
    "bin.js",
  );
}

/**
 * Maps CLI JSON output into GitHub Action output key/value strings.
 * @param {"import" | "export"} mode
 * @param {unknown} payload
 * @returns {Record<string, string>}
 */
export function extractActionOutputs(mode, payload) {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Unexpected Loredesk CLI JSON output: expected an object.");
  }
  const data = /** @type {Record<string, unknown>} */ (payload);

  if (mode === "import") {
    if (!Array.isArray(data.concepts) || !Array.isArray(data.skipped)) {
      throw new Error("Unexpected Loredesk import JSON output: missing concepts or skipped list.");
    }
    if (typeof data.created !== "number" || typeof data.updated !== "number") {
      throw new Error("Unexpected Loredesk import JSON output: missing created or updated counts.");
    }
    const change = data.change === undefined || data.change === null ? "" : String(data.change);
    return {
      change,
      concepts: String(data.concepts.length),
      created: String(data.created),
      updated: String(data.updated),
      skipped: String(data.skipped.length),
      files: "",
    };
  }

  if (typeof data.concepts !== "number" || !Array.isArray(data.files)) {
    throw new Error("Unexpected Loredesk export JSON output: missing concepts or files list.");
  }
  return {
    change: "",
    concepts: String(data.concepts),
    created: "",
    updated: "",
    skipped: "",
    files: String(data.files.length),
  };
}

/**
 * Formats key/value pairs for GITHUB_OUTPUT while rejecting newline or NUL injection.
 * @param {Record<string, string>} outputs
 * @returns {string}
 */
export function formatGithubOutputs(outputs) {
  const lines = [];
  for (const [key, rawValue] of Object.entries(outputs)) {
    if (!OUTPUT_KEY_RE.test(key)) {
      throw new Error(`Invalid output key: '${key}'.`);
    }
    const value = String(rawValue);
    if (UNSAFE_CHARS_RE.test(value)) {
      throw new Error(`Refusing to write output '${key}': value contains NUL or newline.`);
    }
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Formats a short one-line log summary for the action run.
 * @param {ReturnType<typeof parseInputs>} inputs
 * @param {Record<string, string>} outputs
 * @param {Record<string, unknown>} rawPayload
 * @returns {string}
 */
export function formatSummary(inputs, outputs, rawPayload) {
  if (inputs.mode === "import") {
    const changeText = outputs.change ? ` (${outputs.change})` : " (no changes)";
    const warnings = Array.isArray(rawPayload.warnings) ? rawPayload.warnings.length : 0;
    const warningText = warnings > 0 ? `, ${warnings} warning(s)` : "";
    return `Imported ${outputs.concepts} concept(s) (${outputs.created} created, ${outputs.updated} updated, ${outputs.skipped} skipped${warningText}) from ${inputs.path.cliArg} into ${inputs.db.cliArg}${changeText}.`;
  }
  return `Exported ${outputs.concepts} concept(s) (${outputs.files} file(s)) from ${inputs.db.cliArg} to ${inputs.path.cliArg}.`;
}

/**
 * Main entrypoint for the GitHub Action runner script.
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), env = process.env) {
  try {
    assertSupportedNodeVersion();
    const inputs = parseInputs(env);
    assertRealpathWithinWorkspace(inputs.workspaceDir, inputs.path.absolute, "path");
    assertRealpathWithinWorkspace(inputs.workspaceDir, inputs.db.absolute, "db");
    if (inputs.mode === "export") {
      assertSafeExportTarget(inputs.workspaceDir, inputs.path.absolute, "path");
    }

    if (argv.includes("--preflight")) {
      return 0;
    }

    const cliBin = resolveCliBinPath(inputs, env);
    if (!existsSync(cliBin)) {
      if (inputs.loredeskVersion === "local") {
        throw new Error(
          `Local Loredesk CLI build not found at '${cliBin}'. Build it first with 'pnpm --filter loredesk build', or use a published npm version (default: 'latest').`,
        );
      }
      throw new Error(
        `Installed Loredesk CLI not found at '${cliBin}'. Ensure the install step completed successfully.`,
      );
    }

    if (inputs.mode === "import") {
      // Ensure the parent directory for a nested workspace db path exists before `loredesk import` creates the SQLite file.
      const dbParent = dirname(inputs.db.absolute);
      if (!existsSync(dbParent)) {
        assertRealpathWithinWorkspace(inputs.workspaceDir, dbParent, "db");
        mkdirSync(dbParent, { recursive: true });
      }
    } else if (!existsSync(inputs.db.absolute)) {
      throw new Error(
        `Database file not found at '${inputs.db.cliArg}' (resolved: '${inputs.db.absolute}').`,
      );
    }

    const cliArgs = buildCliArgs(inputs);
    const result = spawnSync(process.execPath, [cliBin, ...cliArgs], {
      cwd: inputs.workspaceDir,
      encoding: "utf8",
      shell: false,
    });

    if (result.stderr) {
      process.stderr.write(result.stderr);
    }
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      return result.status ?? 1;
    }

    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse Loredesk CLI JSON output: ${reason}`);
    }

    const outputs = extractActionOutputs(inputs.mode, parsed);
    const formattedOutputs = formatGithubOutputs(outputs);
    if (env.GITHUB_OUTPUT && env.GITHUB_OUTPUT !== "") {
      appendFileSync(env.GITHUB_OUTPUT, formattedOutputs, "utf8");
    }

    process.stdout.write(`${formatSummary(inputs, outputs, parsed)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const exitCode = main();
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
