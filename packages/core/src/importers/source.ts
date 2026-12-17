import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { LoredeskError } from "../errors.js";
import {
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_FILES,
  MAX_SOURCE_TOTAL_BYTES,
  type ReadSourceResult,
  type SkippedSourceItem,
  type SourceFile,
  type SourceLimits,
} from "./types.js";
import { readZipBytes, type ZipReadState } from "./zip.js";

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

/**
 * Reads a local folder or `.zip` archive into an in-memory list of POSIX-relative files,
 * enforcing symlink, zip-slip, file-count, and size limits.
 *
 * For Notion's "Export-...-Part-1.zip" pattern (a zip whose only top-level files are `.zip`
 * archives), unpacks exactly one level of nested zips under the same resource budget.
 */
export async function readSource(
  sourcePath: string,
  limits: SourceLimits = {},
): Promise<ReadSourceResult> {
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
    if (rootStat.size > maxTotalBytes) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive exceeds max size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB): ${sourcePath}`,
      );
    }
    const raw = await readFile(sourcePath);
    const label = stripZipExtension(basename(sourcePath)) || sourcePath;
    return readZipWithOneNestedLevel(raw, label, {
      ...limits,
      maxFiles,
      maxFileBytes,
      maxTotalBytes,
    });
  }

  if (!rootStat.isDirectory()) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source path must be a directory or .zip archive: ${sourcePath}`,
      { path: sourcePath },
    );
  }

  const files: SourceFile[] = [];
  const skipped: SkippedSourceItem[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  const walk = async (currentDir: string, prefix: string): Promise<void> => {
    const names = await readdir(currentDir);
    names.sort(comparePaths);
    for (const name of names) {
      // Skip hidden files/folders (.obsidian, .trash, .git, .DS_Store) silently.
      if (name.startsWith(".") || name === "__MACOSX") continue;

      const fullPath = join(currentDir, name);
      const relPath = prefix === "" ? name : `${prefix}/${name}`;
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        skipped.push({ path: relPath, reason: "symlink not followed" });
        continue;
      }

      if (info.isDirectory()) {
        await walk(fullPath, relPath);
        continue;
      }

      if (!info.isFile()) {
        skipped.push({ path: relPath, reason: "unsupported file type" });
        continue;
      }

      if (fileCount >= maxFiles) {
        skipped.push({
          path: relPath,
          reason: `file count limit exceeded (max ${maxFiles})`,
        });
        continue;
      }

      if (info.size > maxFileBytes) {
        skipped.push({
          path: relPath,
          reason: `file exceeds max size (${Math.round(maxFileBytes / (1024 * 1024))} MiB)`,
        });
        continue;
      }

      if (totalBytes + info.size > maxTotalBytes) {
        skipped.push({
          path: relPath,
          reason: `source exceeds max total size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB)`,
        });
        continue;
      }

      const content = await readFile(fullPath);
      if (content.byteLength > maxFileBytes) {
        skipped.push({
          path: relPath,
          reason: `file exceeds max size (${Math.round(maxFileBytes / (1024 * 1024))} MiB)`,
        });
        continue;
      }
      if (totalBytes + content.byteLength > maxTotalBytes) {
        skipped.push({
          path: relPath,
          reason: `source exceeds max total size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB)`,
        });
        continue;
      }

      fileCount++;
      totalBytes += content.byteLength;
      files.push({
        path: relPath,
        bytes: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
      });
    }
  };

  await walk(sourcePath, "");
  files.sort((a, b) => comparePaths(a.path, b.path));
  skipped.sort(compareSkipped);
  const label = basename(sourcePath) || sourcePath;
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
