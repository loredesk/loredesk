import { Buffer } from "node:buffer";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import { LoredeskError } from "../errors.js";
import { isValidConceptId } from "../ids.js";
import { stripSingleTopLevelDir } from "../okf/tar.js";
import { stripNotionIdSuffix } from "./notion.js";
import { readSource } from "./source.js";
import type { ImportFromFormat } from "./types.js";

const DEFAULT_DETECT_MAX_DEPTH = 16;
const DEFAULT_DETECT_MAX_ENTRIES = 500;
const ZIP_DETECT_MAX_FILES = 200;
const MAX_SNIFF_FILES = 5;
const MAX_SNIFF_BYTES = 4096;

const AGENTS_MD_SINGLE_FILES = new Set([
  "claude.md",
  "agents.md",
  ".cursorrules",
  "copilot-instructions.md",
]);

const IGNORED_DIRS = new Set(["node_modules", "__MACOSX"]);

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/);
  return parts[0] !== ".." && !parts.includes("..");
}

function stripExtForNotionCheck(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".markdown")) return name.slice(0, -9);
  if (lower.endsWith(".md")) return name.slice(0, -3);
  if (lower.endsWith(".csv")) {
    const stem = name.slice(0, -4);
    return stem.toLowerCase().endsWith("_all") ? stem.slice(0, -4) : stem;
  }
  return name;
}

function zipPathHasNotionId(relPath: string): boolean {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] ?? "";
    const candidate = i === segments.length - 1 ? stripExtForNotionCheck(seg) : seg;
    if (stripNotionIdSuffix(candidate).notionId !== undefined) {
      return true;
    }
  }
  return false;
}

function hasOkfFrontmatterText(raw: string): boolean {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return false;
  }
  const lines = text.split("\n");
  let foundMarker = false;
  for (let i = 1; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmedEnd = line.trimEnd();
    if (trimmedEnd === "---" || trimmedEnd === "...") {
      return foundMarker;
    }
    if (/^(?:type|loredesk|task|project):(?:\s|$)/.test(line)) {
      foundMarker = true;
    }
  }
  return false;
}

async function hasOkfFrontmatter(filePath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(MAX_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_SNIFF_BYTES, 0);
    if (bytesRead === 0) return false;
    const raw = buf.subarray(0, bytesRead).toString("utf8");
    return hasOkfFrontmatterText(raw);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/**
 * Safely auto-detects the import source format for a local file, directory, `.zip`,
 * or `.tar.gz`/`.tgz` archive without following symlinks or reading unbounded data.
 */
export async function detectImportSource(
  sourcePath: string,
  limits?: { maxDepth?: number; maxEntries?: number },
): Promise<ImportFromFormat> {
  if (sourcePath.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Source path must not contain NUL bytes");
  }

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
    const lowerName = basename(sourcePath).toLowerCase();
    if (AGENTS_MD_SINGLE_FILES.has(lowerName)) {
      return "agents-md";
    }
    if (lowerName.endsWith(".md") || lowerName.endsWith(".markdown")) {
      return "markdown";
    }
    if (lowerName.endsWith(".tar.gz") || lowerName.endsWith(".tgz")) {
      return "okf";
    }
    if (lowerName.endsWith(".zip")) {
      const read = await readSource(sourcePath, { maxFiles: ZIP_DETECT_MAX_FILES });
      const strippedFiles = stripSingleTopLevelDir(read.files);
      for (const file of read.files) {
        if (zipPathHasNotionId(file.path)) {
          return "notion";
        }
      }
      for (const file of strippedFiles) {
        const lower = file.path.toLowerCase();
        if (!file.path.includes("/") && (lower === "index.md" || lower === "log.md")) {
          return "okf";
        }
      }
      const mdFiles = strippedFiles.filter((file) => file.path.toLowerCase().endsWith(".md"));
      for (const file of mdFiles.slice(0, MAX_SNIFF_FILES)) {
        const slice = file.bytes.subarray(0, MAX_SNIFF_BYTES);
        const raw = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("utf8");
        if (hasOkfFrontmatterText(raw)) {
          return "okf";
        }
      }
      return "markdown";
    }
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source path must be a directory, Markdown file, or .zip/.tar.gz archive: ${sourcePath}`,
      { path: sourcePath },
    );
  }

  if (!rootStat.isDirectory()) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Source path must be a directory, Markdown file, or .zip/.tar.gz archive: ${sourcePath}`,
      { path: sourcePath },
    );
  }

  const rootReal = await realpath(sourcePath);

  // Check for a non-symlink `.obsidian` directory at the vault root.
  const obsidianPath = join(sourcePath, ".obsidian");
  try {
    const obsidianStat = await lstat(obsidianPath);
    if (!obsidianStat.isSymbolicLink() && obsidianStat.isDirectory()) {
      const obsidianReal = await realpath(obsidianPath);
      if (isWithinRoot(rootReal, obsidianReal)) {
        return "obsidian";
      }
    }
  } catch {
    // Not an Obsidian vault.
  }

  const maxDepth = limits?.maxDepth ?? DEFAULT_DETECT_MAX_DEPTH;
  const maxEntries = limits?.maxEntries ?? DEFAULT_DETECT_MAX_ENTRIES;

  let entriesSeen = 0;
  let hasNotionHex = false;
  let hasRootOkfMarker = false;
  const mdFiles: { relPath: string; fullPath: string }[] = [];

  const walk = async (currentDir: string, prefix: string, depth: number): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(currentDir);
    } catch {
      return;
    }
    names.sort(comparePaths);
    for (const name of names) {
      if (hasNotionHex || entriesSeen >= maxEntries) return;
      if (name.startsWith(".") || IGNORED_DIRS.has(name) || hasUnsafeEntryName(name)) {
        continue;
      }

      entriesSeen++;
      const fullPath = join(currentDir, name);
      const relPath = prefix === "" ? name : `${prefix}/${name}`;

      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(fullPath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;

      if (info.isDirectory()) {
        let dirReal: string;
        try {
          dirReal = await realpath(fullPath);
        } catch {
          continue;
        }
        if (!isWithinRoot(rootReal, dirReal)) continue;

        if (stripNotionIdSuffix(name).notionId !== undefined) {
          hasNotionHex = true;
          return;
        }
        if (depth < maxDepth) {
          await walk(fullPath, relPath, depth + 1);
        }
        continue;
      }

      if (info.isFile()) {
        let fileReal: string;
        try {
          fileReal = await realpath(fullPath);
        } catch {
          continue;
        }
        if (!isWithinRoot(rootReal, fileReal)) continue;

        const lower = name.toLowerCase();
        if (depth === 0 && (lower === "index.md" || lower === "log.md")) {
          hasRootOkfMarker = true;
        }

        if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".csv")) {
          const stem = stripExtForNotionCheck(name);
          if (stripNotionIdSuffix(stem).notionId !== undefined) {
            hasNotionHex = true;
            return;
          }
        }

        if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
          mdFiles.push({ relPath, fullPath });
        }
      }
    }
  };

  await walk(sourcePath, "", 0);

  if (hasNotionHex) return "notion";
  if (hasRootOkfMarker) return "okf";
  if (mdFiles.length === 0) return "okf";

  for (const entry of mdFiles) {
    if (
      entry.relPath.toLowerCase().endsWith(".markdown") ||
      !isValidConceptId(entry.relPath.slice(0, -3))
    ) {
      return "markdown";
    }
  }

  for (const entry of mdFiles.slice(0, MAX_SNIFF_FILES)) {
    if (await hasOkfFrontmatter(entry.fullPath)) {
      return "okf";
    }
  }

  return "markdown";
}
