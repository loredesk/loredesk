import { gunzipSync, gzipSync } from "node:zlib";
import { LoredeskError } from "../errors.js";
import type { BundleFile } from "./types.js";

const BLOCK_SIZE = 512;

export const DEFAULT_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 10_000;
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface ExtractTarGzOptions {
  /** Maximum compressed `.tar.gz` input size in bytes. Default: 50 MiB. */
  maxArchiveBytes?: number;
  /** Maximum total extracted UTF-8 content bytes across all files. Default: 100 MiB. */
  maxTotalBytes?: number;
  /** Maximum number of extracted regular files. Default: 10,000. */
  maxFiles?: number;
  /** Maximum size in bytes of a single extracted file. Default: 10 MiB. */
  maxFileBytes?: number;
  /** Strip a single common top-level wrapper directory (ignoring OS junk entries). Default: false. */
  stripSingleRootDir?: boolean;
}

function isOsJunkPath(path: string): boolean {
  if (path.startsWith("__MACOSX/") || path === ".DS_Store" || path.endsWith("/.DS_Store")) {
    return true;
  }
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base.startsWith("._");
}

const RESERVED_TOP_LEVEL_NAMESPACES = new Set(["tasks", "projects"]);

/**
 * Strips a single common top-level wrapper directory from archive entries when every
 * non-OS-junk entry lives under the same root folder and that folder looks like an
 * archive wrapper rather than a legitimate single concept namespace (e.g.
 * `my-plan/index.md`, `my-plan/tasks/e01.md` -> `index.md`, `tasks/e01.md`).
 *
 * Only strips `rootDir/` when `rootDir` (case-insensitive) is not a reserved Loredesk
 * top-level namespace (`tasks`, `projects`) and `rootDir/` contains either a root OKF
 * marker file (`index.md` or `log.md`, case-insensitive) or at least one nested
 * subdirectory entry.
 *
 * Returns entries unchanged otherwise (including when there are no non-junk entries,
 * any non-junk entry sits at root depth 0, or non-junk entries span multiple distinct
 * top-level directories). When stripping occurs, OS junk entries (`__MACOSX/`,
 * `.DS_Store`, `._*`) are omitted.
 */
export function stripSingleTopLevelDir<T extends { path: string }>(entries: readonly T[]): T[] {
  const nonJunk = entries.filter((entry) => !isOsJunkPath(entry.path));
  if (nonJunk.length === 0) {
    return [...entries];
  }

  const firstSegments = new Set<string>();
  for (const entry of nonJunk) {
    const slash = entry.path.indexOf("/");
    if (slash <= 0) {
      return [...entries];
    }
    firstSegments.add(entry.path.slice(0, slash));
    if (firstSegments.size > 1) {
      return [...entries];
    }
  }

  if (firstSegments.size !== 1) {
    return [...entries];
  }

  const [rootDir] = firstSegments;
  if (rootDir === undefined) {
    return [...entries];
  }

  if (RESERVED_TOP_LEVEL_NAMESPACES.has(rootDir.toLowerCase())) {
    return [...entries];
  }

  const prefix = `${rootDir}/`;
  const looksLikeBundleRoot = nonJunk.some((entry) => {
    const rel = entry.path.slice(prefix.length);
    const relLower = rel.toLowerCase();
    return relLower === "index.md" || relLower === "log.md" || rel.includes("/");
  });
  if (!looksLikeBundleRoot) {
    return [...entries];
  }

  return nonJunk.map((entry) => ({
    ...entry,
    path: entry.path.slice(prefix.length),
  }));
}

function writeString(buf: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  const count = Math.min(bytes.length, length);
  buf.set(bytes.subarray(0, count), offset);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.trunc(value))
    .toString(8)
    .padStart(length - 1, "0");
  writeString(buf, offset, length - 1, str);
  buf[offset + length - 1] = 0;
}

function splitUstarPath(path: string): { prefix: string; name: string } {
  const normalized = path.replace(/^\/+/, "");
  if (Buffer.byteLength(normalized, "utf8") <= 100) {
    return { prefix: "", name: normalized };
  }
  const slash = normalized.lastIndexOf("/");
  if (slash > 0) {
    const prefix = normalized.slice(0, slash);
    const name = normalized.slice(slash + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { prefix, name };
    }
  }
  throw new LoredeskError("INVALID_INPUT", `Path too long for ustar tar header: ${normalized}`);
}

function createHeaderBlock(path: string, size: number, mtimeSeconds: number): Uint8Array {
  const header = new Uint8Array(BLOCK_SIZE);
  const { prefix, name } = splitUstarPath(path);

  writeString(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSeconds);
  // Checksum field is filled with spaces while computing checksum.
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' = regular file
  writeString(header, 257, 6, "ustar\0");
  writeString(header, 263, 2, "00");
  if (prefix !== "") {
    writeString(header, 345, 155, prefix);
  }

  let checksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    checksum += header[i] ?? 0;
  }
  const checksumStr = checksum.toString(8).padStart(6, "0");
  writeString(header, 148, 6, checksumStr);
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

/**
 * Packs a map of relative UTF-8 files into a gzipped POSIX ustar `.tar.gz` archive.
 * Uses Node's built-in `node:zlib` with zero external tar dependencies.
 */
export function createTarGz(files: ReadonlyMap<string, string>, mtimeIso?: string): Uint8Array {
  const mtimeSeconds =
    mtimeIso !== undefined && !Number.isNaN(Date.parse(mtimeIso))
      ? Math.floor(Date.parse(mtimeIso) / 1000)
      : Math.floor(Date.now() / 1000);

  const chunks: Uint8Array[] = [];
  const sortedPaths = [...files.keys()].sort((a, b) => a.localeCompare(b));

  for (const relPath of sortedPaths) {
    const content = files.get(relPath);
    if (content === undefined) continue;
    const data = Buffer.from(content, "utf8");
    chunks.push(createHeaderBlock(relPath, data.byteLength, mtimeSeconds));
    chunks.push(data);
    const remainder = data.byteLength % BLOCK_SIZE;
    if (remainder !== 0) {
      chunks.push(new Uint8Array(BLOCK_SIZE - remainder));
    }
  }

  // Two 512-byte zero blocks terminate a tar archive.
  chunks.push(new Uint8Array(BLOCK_SIZE * 2));

  const tar = Buffer.concat(chunks);
  return gzipSync(tar);
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readCString(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && block[end] !== 0) {
    end++;
  }
  return Buffer.from(block.subarray(offset, end)).toString("utf8");
}

function readHeaderPathField(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && block[end] !== 0) {
    end++;
  }
  for (let i = end + 1; i < limit; i++) {
    if (block[i] !== 0) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Invalid tar entry path: contains embedded NUL byte",
      );
    }
  }
  return Buffer.from(block.subarray(offset, end)).toString("utf8");
}

function parseOctalField(block: Uint8Array, offset: number, length: number, label: string): number {
  const raw = readCString(block, offset, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new LoredeskError("INVALID_INPUT", `Invalid octal ${label} in tar header`);
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LoredeskError("INVALID_INPUT", `Invalid ${label} in tar header`);
  }
  return value;
}

function verifyHeaderChecksum(header: Uint8Array): void {
  const rawChecksum = readCString(header, 148, 8).trim();
  if (rawChecksum === "" || !/^[0-7]+$/.test(rawChecksum)) {
    throw new LoredeskError("INVALID_INPUT", "Invalid tar header checksum");
  }
  const expected = Number.parseInt(rawChecksum, 8);
  let actual = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    actual += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  if (actual !== expected) {
    throw new LoredeskError("INVALID_INPUT", "Tar header checksum mismatch");
  }
}

function normalizeAndValidateTarPath(rawPath: string): string {
  if (rawPath.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Invalid tar entry path: contains NUL byte");
  }
  if (rawPath.includes("\\")) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid tar entry path '${rawPath}': backslashes are not allowed`,
    );
  }
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid tar entry path '${rawPath}': absolute paths are not allowed`,
    );
  }

  let normalized = rawPath;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  if (normalized === "" || normalized.endsWith("/")) {
    throw new LoredeskError("INVALID_INPUT", `Invalid tar entry path '${rawPath}'`);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid tar entry path '${rawPath}': path traversal or empty segment is not allowed`,
      );
    }
  }

  return normalized;
}

function resolveLimit(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new LoredeskError("INVALID_INPUT", `Invalid ${name} limit: ${String(value)}`);
  }
  return resolved;
}

/**
 * Extracts regular UTF-8 files from a gzipped POSIX ustar `.tar.gz` archive with
 * fail-closed limits against gzip bombs, path traversal, symlinks/devices, and duplicates.
 */
export function extractTarGz(archive: Uint8Array, options: ExtractTarGzOptions = {}): BundleFile[] {
  const maxArchiveBytes = resolveLimit(
    options.maxArchiveBytes,
    DEFAULT_MAX_ARCHIVE_BYTES,
    "maxArchiveBytes",
  );
  const maxTotalBytes = resolveLimit(
    options.maxTotalBytes,
    DEFAULT_MAX_TOTAL_BYTES,
    "maxTotalBytes",
  );
  const maxFiles = resolveLimit(options.maxFiles, DEFAULT_MAX_FILES, "maxFiles");
  const maxFileBytes = resolveLimit(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES, "maxFileBytes");

  if (archive.byteLength === 0) {
    throw new LoredeskError("INVALID_INPUT", "Archive is empty");
  }
  if (archive.byteLength > maxArchiveBytes) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Archive exceeds maximum compressed size (${maxArchiveBytes} bytes)`,
    );
  }

  // Allow room for tar 512-byte headers, per-file tail padding, and EOF zero blocks
  // while still failing closed on gzip bombs before allocating unbounded memory.
  const maxOutputLength = maxTotalBytes + BLOCK_SIZE * (maxFiles * 2 + 16);
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
    if (code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive exceeds maximum decompressed size (${maxTotalBytes} bytes)`,
      );
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new LoredeskError("INVALID_INPUT", `Invalid gzip archive: ${reason}`);
  }

  if (tar.byteLength === 0) {
    throw new LoredeskError("INVALID_INPUT", "Tar archive is empty");
  }

  const files: BundleFile[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let offset = 0;
  let zeroBlocks = 0;

  while (offset < tar.byteLength) {
    if (offset + BLOCK_SIZE > tar.byteLength) {
      throw new LoredeskError("INVALID_INPUT", "Truncated tar header block");
    }

    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    if (isZeroBlock(header)) {
      zeroBlocks += 1;
      if (zeroBlocks >= 2) {
        break;
      }
      continue;
    }
    zeroBlocks = 0;

    verifyHeaderChecksum(header);

    const size = parseOctalField(header, 124, 12, "size");
    const typeFlagByte = header[156] ?? 0;
    const typeFlag = typeFlagByte === 0 ? "\0" : String.fromCharCode(typeFlagByte);

    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    if (offset + paddedSize > tar.byteLength) {
      throw new LoredeskError("INVALID_INPUT", "Truncated tar entry payload");
    }

    // Directory ('5') and PAX extended headers ('x', 'g') are safely skipped.
    if (typeFlag === "5") {
      if (size > maxFileBytes) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Tar directory entry exceeds maximum size (${maxFileBytes} bytes)`,
        );
      }
      offset += paddedSize;
      continue;
    }
    if (typeFlag === "x" || typeFlag === "g") {
      if (size > maxFileBytes) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Tar PAX header exceeds maximum size (${maxFileBytes} bytes)`,
        );
      }
      offset += paddedSize;
      continue;
    }

    // Only regular files ('0' or '\0') are permitted; reject symlinks, hardlinks, devices, FIFOs, etc.
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Unsupported tar entry type '${typeFlag}' (only regular files are allowed)`,
      );
    }

    const name = readHeaderPathField(header, 0, 100);
    const magic = readCString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? readHeaderPathField(header, 345, 155) : "";
    const rawPath = prefix !== "" ? `${prefix}/${name}` : name;
    const normalizedPath = normalizeAndValidateTarPath(rawPath);

    if (seenPaths.has(normalizedPath)) {
      throw new LoredeskError("INVALID_INPUT", `Duplicate path '${normalizedPath}' in tar archive`);
    }
    seenPaths.add(normalizedPath);

    if (size > maxFileBytes) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Tar entry '${normalizedPath}' exceeds maximum file size (${maxFileBytes} bytes)`,
      );
    }
    if (files.length + 1 > maxFiles) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Tar archive exceeds maximum file count (${maxFiles})`,
      );
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Tar archive exceeds maximum total extracted size (${maxTotalBytes} bytes)`,
      );
    }

    const content = Buffer.from(tar.subarray(offset, offset + size)).toString("utf8");
    files.push({ path: normalizedPath, content });
    offset += paddedSize;
  }

  const output = options.stripSingleRootDir === true ? stripSingleTopLevelDir(files) : files;
  output.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return output;
}
