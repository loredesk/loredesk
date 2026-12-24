import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { LoredeskError } from "../errors.js";
import { stripSingleTopLevelDir } from "../okf/tar.js";
import {
  MAX_SOURCE_DEPTH,
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_FILES,
  MAX_SOURCE_TOTAL_BYTES,
  type ReadSourceResult,
  type SkippedSourceItem,
  type SourceFile,
  type SourceLimits,
} from "./types.js";
import { readZipBytes, type ZipReadState } from "./zip.js";

const AGENTS_MD_FILENAMES = new Set(["claude.md", "agents.md", "readme.md"]);
const AGENTS_MD_IGNORED_DIRS = new Set(["node_modules", "dist", "build", "coverage", "__MACOSX"]);

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareSkipped(a: SkippedSourceItem, b: SkippedSourceItem): number {
  const byPath = comparePaths(a.path, b.path);
  return byPath !== 0 ? byPath : comparePaths(a.reason, b.reason);
}

function stripZipExtension(name: string): string {
  return name.toLowerCase().endsWith(".zip") ? name.slice(0, -4) : name;
}

function stripMarkdownExtension(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".markdown")) return name.slice(0, -9);
  if (lower.endsWith(".md")) return name.slice(0, -3);
  return name;
}

function isMarkdownExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

function assertSafeSourcePathInput(sourcePath: string): void {
  if (sourcePath.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Source path must not contain NUL bytes");
  }
}

function hasUnsafeEntryName(name: string): boolean {
  return (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("\0") ||
    name.includes("/") ||
    name.includes("\\")
  );
}

function hasUnsafeRelativePath(relPath: string): boolean {
  if (relPath.includes("\0")) return true;
  for (const seg of relPath.split("/")) {
    if (seg === "..") return true;
  }
  return false;
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/);
  return parts[0] !== ".." && !parts.includes("..");
}

interface WalkBudget {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  fileCount: number;
  totalBytes: number;
}

async function readContainedFile(
  rootReal: string,
  fullPath: string,
  relPath: string,
  budget: WalkBudget,
  files: SourceFile[],
  skipped: SkippedSourceItem[],
): Promise<void> {
  if (hasUnsafeRelativePath(relPath)) {
    skipped.push({ path: relPath, reason: "unsafe path" });
    return;
  }

  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(fullPath);
  } catch {
    return;
  }

  if (info.isSymbolicLink()) {
    skipped.push({ path: relPath, reason: "symlink not followed" });
    return;
  }

  if (!info.isFile()) {
    skipped.push({ path: relPath, reason: "unsupported file type" });
    return;
  }

  let fileReal: string;
  try {
    fileReal = await realpath(fullPath);
  } catch {
    skipped.push({ path: relPath, reason: "path resolution failed" });
    return;
  }
  if (!isWithinRoot(rootReal, fileReal)) {
    skipped.push({ path: relPath, reason: "path escapes source root" });
    return;
  }

  if (budget.fileCount >= budget.maxFiles) {
    skipped.push({
      path: relPath,
      reason: `file count limit exceeded (max ${budget.maxFiles})`,
    });
    return;
  }

  if (info.size > budget.maxFileBytes) {
    skipped.push({
      path: relPath,
      reason: `file exceeds max size (${Math.round(budget.maxFileBytes / (1024 * 1024))} MiB)`,
    });
    return;
  }

  if (budget.totalBytes + info.size > budget.maxTotalBytes) {
    skipped.push({
      path: relPath,
      reason: `source exceeds max total size (${Math.round(budget.maxTotalBytes / (1024 * 1024))} MiB)`,
    });
    return;
  }

  const content = await readFile(fullPath);
  if (content.byteLength > budget.maxFileBytes) {
    skipped.push({
      path: relPath,
      reason: `file exceeds max size (${Math.round(budget.maxFileBytes / (1024 * 1024))} MiB)`,
    });
    return;
  }
  if (budget.totalBytes + content.byteLength > budget.maxTotalBytes) {
    skipped.push({
      path: relPath,
      reason: `source exceeds max total size (${Math.round(budget.maxTotalBytes / (1024 * 1024))} MiB)`,
    });
    return;
  }

  budget.fileCount++;
  budget.totalBytes += content.byteLength;
  files.push({
    path: relPath,
    bytes: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
  });
}

async function readSingleFileSource(
  sourcePath: string,
  rootStat: Awaited<ReturnType<typeof lstat>>,
  maxFileBytes: number,
  maxTotalBytes: number,
  label: string,
): Promise<ReadSourceResult> {
  if (rootStat.size > maxFileBytes) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `File exceeds max size (${Math.round(maxFileBytes / (1024 * 1024))} MiB): ${sourcePath}`,
    );
  }
  if (rootStat.size > maxTotalBytes) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source exceeds max total size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB): ${sourcePath}`,
    );
  }
  const content = await readFile(sourcePath);
  if (content.byteLength > maxFileBytes) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `File exceeds max size (${Math.round(maxFileBytes / (1024 * 1024))} MiB): ${sourcePath}`,
    );
  }
  if (content.byteLength > maxTotalBytes) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source exceeds max total size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB): ${sourcePath}`,
    );
  }
  const fileName = basename(sourcePath);
  return {
    files: [
      {
        path: fileName,
        bytes: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
      },
    ],
    skipped: [],
    label,
  };
}

/**
 * Reads a local folder, single `.md`/`.markdown` file, or `.zip` archive into an
 * in-memory list of POSIX-relative files, enforcing symlink, realpath containment,
 * zip-slip, file-count, and size limits.
 *
 * For Notion's "Export-...-Part-1.zip" pattern (a zip whose only top-level files are `.zip`
 * archives), unpacks exactly one level of nested zips under the same resource budget.
 */
export async function readSource(
  sourcePath: string,
  limits: SourceLimits = {},
): Promise<ReadSourceResult> {
  assertSafeSourcePathInput(sourcePath);
  const maxFiles = limits.maxFiles ?? MAX_SOURCE_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_SOURCE_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_SOURCE_TOTAL_BYTES;
  const maxDepth = limits.maxDepth ?? MAX_SOURCE_DEPTH;

  let rootStat: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStat = await lstat(sourcePath);
  } catch {
    throw new LoredeskError("NOT_FOUND", `Source path does not exist: ${sourcePath}`, {
      path: sourcePath,
    });
  }

  if (rootStat.isSymbolicLink()) {
    throw new LoredeskError("INVALID_INPUT", `Source path must not be a symlink: ${sourcePath}`, {
      path: sourcePath,
    });
  }

  if (rootStat.isFile()) {
    if (isMarkdownExtension(sourcePath)) {
      const label = stripMarkdownExtension(basename(sourcePath)) || basename(sourcePath);
      return readSingleFileSource(sourcePath, rootStat, maxFileBytes, maxTotalBytes, label);
    }
    if (rootStat.size > maxTotalBytes) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive exceeds max size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB): ${sourcePath}`,
      );
    }
    const raw = await readFile(sourcePath);
    const label = stripZipExtension(basename(sourcePath)) || sourcePath;
    const result = readZipWithOneNestedLevel(raw, label, {
      ...limits,
      maxFiles,
      maxFileBytes,
      maxTotalBytes,
    });
    if (limits.stripSingleRootDir === true) {
      const stripped = stripSingleTopLevelDir(result.files);
      stripped.sort((a, b) => comparePaths(a.path, b.path));
      return { ...result, files: stripped };
    }
    return result;
  }

  if (!rootStat.isDirectory()) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source path must be a directory, Markdown file, or .zip archive: ${sourcePath}`,
      { path: sourcePath },
    );
  }

  const rootReal = await realpath(sourcePath);
  const files: SourceFile[] = [];
  const skipped: SkippedSourceItem[] = [];
  const budget: WalkBudget = {
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
    fileCount: 0,
    totalBytes: 0,
  };

  const walk = async (currentDir: string, prefix: string, depth: number): Promise<void> => {
    const names = await readdir(currentDir);
    names.sort(comparePaths);
    for (const name of names) {
      // Skip hidden files/folders (.obsidian, .trash, .git, .DS_Store), __MACOSX, and node_modules silently.
      if (name.startsWith(".") || name === "__MACOSX" || name === "node_modules") continue;
      const relPath = prefix === "" ? name : `${prefix}/${name}`;
      if (hasUnsafeEntryName(name) || hasUnsafeRelativePath(relPath)) {
        skipped.push({ path: relPath, reason: "unsafe path" });
        continue;
      }

      const fullPath = join(currentDir, name);
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        skipped.push({ path: relPath, reason: "symlink not followed" });
        continue;
      }

      if (info.isDirectory()) {
        if (depth >= maxDepth) {
          skipped.push({
            path: relPath,
            reason: `directory depth limit exceeded (max ${maxDepth})`,
          });
          continue;
        }
        let dirReal: string;
        try {
          dirReal = await realpath(fullPath);
        } catch {
          skipped.push({ path: relPath, reason: "path resolution failed" });
          continue;
        }
        if (!isWithinRoot(rootReal, dirReal)) {
          skipped.push({ path: relPath, reason: "path escapes source root" });
          continue;
        }
        await walk(fullPath, relPath, depth + 1);
        continue;
      }

      await readContainedFile(rootReal, fullPath, relPath, budget, files, skipped);
    }
  };

  await walk(sourcePath, "", 0);
  files.sort((a, b) => comparePaths(a.path, b.path));
  skipped.sort(compareSkipped);
  const label = basename(resolve(sourcePath)) || sourcePath;
  return { files, skipped, label };
}

/**
 * Safely scans a repository directory or single instruction file for agent instructions
 * (`CLAUDE.md`, `AGENTS.md`, `README.md`, `.cursor/rules/**\/*.{mdc,md}`, `.cursorrules`,
 * and `.github/copilot-instructions.md`).
 *
 * Uses `lstat` and `realpath` containment on every checked directory and file; never follows
 * symlinks and never reads `.env*` or arbitrary hidden files.
 */
export async function readAgentsMdSource(
  sourcePath: string,
  limits: SourceLimits = {},
): Promise<ReadSourceResult> {
  assertSafeSourcePathInput(sourcePath);
  const maxFiles = limits.maxFiles ?? MAX_SOURCE_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_SOURCE_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_SOURCE_TOTAL_BYTES;

  let rootStat: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStat = await lstat(sourcePath);
  } catch {
    throw new LoredeskError("NOT_FOUND", `Source path does not exist: ${sourcePath}`, {
      path: sourcePath,
    });
  }

  if (rootStat.isSymbolicLink()) {
    throw new LoredeskError("INVALID_INPUT", `Source path must not be a symlink: ${sourcePath}`, {
      path: sourcePath,
    });
  }

  if (rootStat.isFile()) {
    const label = basename(sourcePath) || sourcePath;
    return readSingleFileSource(sourcePath, rootStat, maxFileBytes, maxTotalBytes, label);
  }

  if (!rootStat.isDirectory()) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source path must be a directory or instruction file: ${sourcePath}`,
      { path: sourcePath },
    );
  }

  const rootReal = await realpath(sourcePath);
  const files: SourceFile[] = [];
  const skipped: SkippedSourceItem[] = [];
  const budget: WalkBudget = {
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
    fileCount: 0,
    totalBytes: 0,
  };

  // (a) Walk non-hidden, non-ignored directories for CLAUDE.md, AGENTS.md, README.md.
  const walkInstructionFiles = async (currentDir: string, prefix: string): Promise<void> => {
    const names = await readdir(currentDir);
    names.sort(comparePaths);
    for (const name of names) {
      if (name.startsWith(".") || AGENTS_MD_IGNORED_DIRS.has(name)) continue;
      const relPath = prefix === "" ? name : `${prefix}/${name}`;
      if (hasUnsafeEntryName(name) || hasUnsafeRelativePath(relPath)) {
        skipped.push({ path: relPath, reason: "unsafe path" });
        continue;
      }

      const fullPath = join(currentDir, name);
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        skipped.push({ path: relPath, reason: "symlink not followed" });
        continue;
      }

      if (info.isDirectory()) {
        let dirReal: string;
        try {
          dirReal = await realpath(fullPath);
        } catch {
          skipped.push({ path: relPath, reason: "path resolution failed" });
          continue;
        }
        if (!isWithinRoot(rootReal, dirReal)) {
          skipped.push({ path: relPath, reason: "path escapes source root" });
          continue;
        }
        await walkInstructionFiles(fullPath, relPath);
        continue;
      }

      if (AGENTS_MD_FILENAMES.has(name.toLowerCase())) {
        await readContainedFile(rootReal, fullPath, relPath, budget, files, skipped);
      }
    }
  };

  const verifySafeSubdir = async (fullPath: string, relPath: string): Promise<boolean> => {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(fullPath);
    } catch {
      return false;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path: relPath, reason: "symlink not followed" });
      return false;
    }
    if (!info.isDirectory()) return false;
    let dirReal: string;
    try {
      dirReal = await realpath(fullPath);
    } catch {
      skipped.push({ path: relPath, reason: "path resolution failed" });
      return false;
    }
    if (!isWithinRoot(rootReal, dirReal)) {
      skipped.push({ path: relPath, reason: "path escapes source root" });
      return false;
    }
    return true;
  };

  const walkCursorRules = async (currentDir: string, prefix: string): Promise<void> => {
    const names = await readdir(currentDir);
    names.sort(comparePaths);
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const relPath = `${prefix}/${name}`;
      if (hasUnsafeEntryName(name) || hasUnsafeRelativePath(relPath)) {
        skipped.push({ path: relPath, reason: "unsafe path" });
        continue;
      }

      const fullPath = join(currentDir, name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        skipped.push({ path: relPath, reason: "symlink not followed" });
        continue;
      }

      if (info.isDirectory()) {
        let dirReal: string;
        try {
          dirReal = await realpath(fullPath);
        } catch {
          skipped.push({ path: relPath, reason: "path resolution failed" });
          continue;
        }
        if (!isWithinRoot(rootReal, dirReal)) {
          skipped.push({ path: relPath, reason: "path escapes source root" });
          continue;
        }
        await walkCursorRules(fullPath, relPath);
        continue;
      }

      const lower = name.toLowerCase();
      if (lower.endsWith(".mdc") || lower.endsWith(".md")) {
        await readContainedFile(rootReal, fullPath, relPath, budget, files, skipped);
      }
    }
  };

  await walkInstructionFiles(sourcePath, "");

  // (b) .cursor/rules/**/*.mdc and .cursor/rules/**/*.md
  const cursorDir = join(sourcePath, ".cursor");
  if (await verifySafeSubdir(cursorDir, ".cursor")) {
    const cursorRulesDir = join(cursorDir, "rules");
    if (await verifySafeSubdir(cursorRulesDir, ".cursor/rules")) {
      await walkCursorRules(cursorRulesDir, ".cursor/rules");
    }
  }

  // (c) .cursorrules at root
  const cursorRulesFile = join(sourcePath, ".cursorrules");
  await readContainedFile(rootReal, cursorRulesFile, ".cursorrules", budget, files, skipped);

  // (d) .github/copilot-instructions.md
  const githubDir = join(sourcePath, ".github");
  if (await verifySafeSubdir(githubDir, ".github")) {
    const copilotFile = join(githubDir, "copilot-instructions.md");
    await readContainedFile(
      rootReal,
      copilotFile,
      ".github/copilot-instructions.md",
      budget,
      files,
      skipped,
    );
  }

  files.sort((a, b) => comparePaths(a.path, b.path));
  skipped.sort(compareSkipped);
  const label = basename(resolve(sourcePath)) || sourcePath;
  return { files, skipped, label };
}

/**
 * Unpacks a ZIP buffer and, when its top level contains only nested `.zip` files
 * (Notion's multi-part export layout), unpacks exactly one nested level.
 */
export function readZipWithOneNestedLevel(
  bytes: Uint8Array,
  label: string,
  limits: SourceLimits = {},
): ReadSourceResult {
  // Share ONE cumulative budget (file count, total bytes, processed entries) across the
  // outer archive and any nested Notion part archives so nesting cannot double the caps.
  const sharedState: ZipReadState = {
    fileCount: 0,
    totalBytes: 0,
    processedEntries: 0,
    seenPaths: new Map<string, string>(),
  };
  const outer = readZipBytes(bytes, limits, sharedState);
  const isNestedZipContainer =
    outer.files.length > 0 &&
    outer.files.every((f) => !f.path.includes("/") && f.path.toLowerCase().endsWith(".zip"));

  if (!isNestedZipContainer) {
    outer.skipped.sort(compareSkipped);
    return { files: outer.files, skipped: outer.skipped, label };
  }

  // Outer `.zip` part filenames don't collide with inner file paths; reset only `seenPaths`
  // while keeping cumulative `fileCount`, `totalBytes`, and `processedEntries`.
  sharedState.seenPaths = new Map<string, string>();
  const mergedFiles: SourceFile[] = [];
  const mergedSkipped: SkippedSourceItem[] = [...outer.skipped];

  for (const part of outer.files) {
    const inner = readZipBytes(part.bytes, limits, sharedState);
    for (const f of inner.files) mergedFiles.push(f);
    for (const s of inner.skipped) mergedSkipped.push(s);
  }

  mergedFiles.sort((a, b) => comparePaths(a.path, b.path));
  mergedSkipped.sort(compareSkipped);
  return { files: mergedFiles, skipped: mergedSkipped, label };
}
