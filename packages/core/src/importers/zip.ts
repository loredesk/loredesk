import { Buffer } from "node:buffer";
import { crc32, inflateRawSync, constants as zlibConstants } from "node:zlib";
import { LoredeskError } from "../errors.js";
import { trimTrailingChar } from "./common.js";
import {
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_FILES,
  MAX_SOURCE_TOTAL_BYTES,
  type SkippedSourceItem,
  type SourceFile,
  type SourceLimits,
} from "./types.js";

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const EOCD_MIN_SIZE = 22;
const MAX_EOCD_COMMENT = 65_535;
const CENTRAL_DIR_FIXED_SIZE = 46;
const LOCAL_HEADER_FIXED_SIZE = 30;

const FLAG_ENCRYPTED = 0x0001;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const UNIX_MODE_TYPE_MASK = 0o170000;
const UNIX_MODE_SYMLINK = 0o120000;
const UNIX_MODE_DIR = 0o040000;

export interface ZipReadResult {
  files: SourceFile[];
  skipped: SkippedSourceItem[];
  totalBytes: number;
}

export interface ZipReadState {
  fileCount: number;
  totalBytes: number;
  /** Total central-directory entries processed across this archive (and any nested parts). */
  processedEntries?: number;
  /** Maps normalized archive path -> first raw ZIP entry name (for deduplication). */
  seenPaths?: Map<string, string>;
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${Math.round(bytes / (1024 * 1024))} MiB`;
  }
  return `${bytes} bytes`;
}

/**
 * Validates and normalizes a ZIP entry path against zip-slip attacks.
 * Returns `null` when the entry is unsafe (absolute, drive-prefixed, NUL, or `..`).
 */
export function sanitizeArchivePath(rawName: string): { path: string; isDir: boolean } | null {
  if (rawName.includes("\0")) return null;
  const slashNormalized = rawName.replaceAll("\\", "/");
  if (slashNormalized.startsWith("/") || /^[a-zA-Z]:/.test(slashNormalized)) {
    return null;
  }
  const isDir = slashNormalized.endsWith("/");
  const trimmed = trimTrailingChar(slashNormalized, "/");
  const parts = trimmed.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  return { path: clean.join("/"), isDir };
}

function isHiddenOrOsMeta(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.startsWith(".") || segment === "__MACOSX");
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < EOCD_MIN_SIZE) return -1;
  const minOffset = Math.max(0, buf.length - EOCD_MIN_SIZE - MAX_EOCD_COMMENT);
  for (let offset = buf.length - EOCD_MIN_SIZE; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) !== SIG_EOCD) continue;
    const commentLen = buf.readUInt16LE(offset + 20);
    if (offset + EOCD_MIN_SIZE + commentLen === buf.length) {
      return offset;
    }
  }
  return -1;
}

function isMaxOutputError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  return (
    code === "ERR_BUFFER_TOO_LARGE" ||
    error.message.toLowerCase().includes("maxoutputlength") ||
    error.message.toLowerCase().includes("exceeded")
  );
}

/**
 * Minimal, dependency-free ZIP reader built on `node:zlib` and `Buffer`.
 * Supports stored (0) and deflate (8) entries, enforces zip-slip, symlink, and
 * zip-bomb caps, and rejects corrupt or non-ZIP inputs with `INVALID_INPUT`.
 */
export function readZipBytes(
  input: Uint8Array,
  limits: SourceLimits = {},
  state: ZipReadState = { fileCount: 0, totalBytes: 0 },
): ZipReadResult {
  const maxFiles = limits.maxFiles ?? MAX_SOURCE_FILES;
  const maxEntries = limits.maxEntries ?? Math.max(maxFiles * 2, maxFiles);
  const maxFileBytes = limits.maxFileBytes ?? MAX_SOURCE_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_SOURCE_TOTAL_BYTES;
  const seenPaths = state.seenPaths ?? new Map<string, string>();
  state.seenPaths = seenPaths;
  state.processedEntries = state.processedEntries ?? 0;
  // Local header offsets are relative to the current ZIP archive (not shared across nested parts).
  const seenLocalHeaderOffsets = new Map<number, string>();

  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Invalid or corrupt ZIP archive: end of central directory record not found",
    );
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new LoredeskError("INVALID_INPUT", "ZIP64 archives are not supported");
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new LoredeskError("INVALID_INPUT", "Multi-disk ZIP archives are not supported");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Corrupt ZIP archive: central directory out of bounds",
    );
  }

  const files: SourceFile[] = [];
  const skipped: SkippedSourceItem[] = [];

  let offset = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let parsedEntries = 0;
  let stoppedOnEntryLimit = false;

  while (parsedEntries < totalEntries && offset < cdEnd) {
    if (state.processedEntries >= maxEntries) {
      stoppedOnEntryLimit = true;
      const remaining = totalEntries - parsedEntries;
      skipped.push({
        path: "<archive>",
        reason: `archive entry limit exceeded (max ${maxEntries} processed entries; ${remaining} remaining ${remaining === 1 ? "entry" : "entries"} skipped)`,
      });
      break;
    }

    if (offset + CENTRAL_DIR_FIXED_SIZE > cdEnd) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Corrupt ZIP archive: truncated central directory entry",
      );
    }
    if (buf.readUInt32LE(offset) !== SIG_CENTRAL_DIR_HEADER) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Corrupt ZIP archive: invalid central directory signature",
      );
    }

    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const externalAttrs = buf.readUInt32LE(offset + 38);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const entryEnd = offset + CENTRAL_DIR_FIXED_SIZE + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Corrupt ZIP archive: central directory entry exceeds directory bounds",
      );
    }

    const rawName = buf
      .subarray(offset + CENTRAL_DIR_FIXED_SIZE, offset + CENTRAL_DIR_FIXED_SIZE + nameLen)
      .toString("utf8");

    offset = entryEnd;
    parsedEntries++;
    state.processedEntries++;

    // Reject unsafe paths first so zip-slip payloads are always caught and reported.
    const sanitized = sanitizeArchivePath(rawName);
    if (sanitized === null) {
      skipped.push({ path: rawName.replaceAll("\0", ""), reason: "unsafe path" });
      continue;
    }

    const unixType = (externalAttrs >>> 16) & UNIX_MODE_TYPE_MASK;
    if (unixType === UNIX_MODE_SYMLINK) {
      skipped.push({
        path: sanitized.path || rawName,
        reason: "unsafe path (symlink not followed)",
      });
      continue;
    }

    if (sanitized.isDir || unixType === UNIX_MODE_DIR || sanitized.path === "") {
      continue;
    }

    if (isHiddenOrOsMeta(sanitized.path)) {
      continue;
    }

    // Deduplicate after path normalization (`dup.md`, `./dup.md`, `a//dup.md`, `a\dup.md`):
    // keep the first copy under the base path and report later duplicates clearly.
    const firstRawName = seenPaths.get(sanitized.path);
    if (firstRawName !== undefined) {
      skipped.push({
        path: sanitized.path,
        reason: `duplicate path "${rawName}" (same as "${firstRawName}")`,
      });
      continue;
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      skipped.push({ path: sanitized.path, reason: "ZIP64 entry is not supported" });
      continue;
    }

    // Reject overlapping central-directory entries pointing at the same local header offset
    // (classic CPU/byte amplification bomb): keep the first entry even if it fails inflation.
    const firstAtOffset = seenLocalHeaderOffsets.get(localHeaderOffset);
    if (firstAtOffset !== undefined) {
      skipped.push({
        path: sanitized.path,
        reason: `duplicate local header offset (same as "${firstAtOffset}")`,
      });
      continue;
    }
    seenLocalHeaderOffsets.set(localHeaderOffset, rawName);

    if ((flags & FLAG_ENCRYPTED) !== 0) {
      skipped.push({ path: sanitized.path, reason: "encrypted entry is not supported" });
      continue;
    }

    if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
      skipped.push({
        path: sanitized.path,
        reason: `unsupported compression method (${method})`,
      });
      continue;
    }

    if (state.fileCount >= maxFiles) {
      skipped.push({
        path: sanitized.path,
        reason: `file count limit exceeded (max ${maxFiles})`,
      });
      continue;
    }

    if (state.totalBytes >= maxTotalBytes) {
      skipped.push({
        path: sanitized.path,
        reason: `source exceeds max total size (${formatByteLimit(maxTotalBytes)})`,
      });
      continue;
    }

    if (uncompressedSize > maxFileBytes) {
      skipped.push({
        path: sanitized.path,
        reason: `file exceeds max size (${formatByteLimit(maxFileBytes)})`,
      });
      continue;
    }

    if (state.totalBytes + uncompressedSize > maxTotalBytes) {
      skipped.push({
        path: sanitized.path,
        reason: `source exceeds max total size (${formatByteLimit(maxTotalBytes)})`,
      });
      continue;
    }

    if (localHeaderOffset + LOCAL_HEADER_FIXED_SIZE > cdOffset) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Corrupt ZIP archive: local file header out of bounds for '${sanitized.path}'`,
      );
    }
    if (buf.readUInt32LE(localHeaderOffset) !== SIG_LOCAL_FILE_HEADER) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Corrupt ZIP archive: invalid local file header for '${sanitized.path}'`,
      );
    }

    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + LOCAL_HEADER_FIXED_SIZE + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Corrupt ZIP archive: compressed data out of bounds for '${sanitized.path}'`,
      );
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;

    if (method === METHOD_STORED) {
      if (compressed.byteLength !== uncompressedSize) {
        skipped.push({
          path: sanitized.path,
          reason: `declared size mismatch (expected ${uncompressedSize} bytes, got ${compressed.byteLength})`,
        });
        continue;
      }
      if (compressed.byteLength > maxFileBytes) {
        skipped.push({
          path: sanitized.path,
          reason: `file exceeds max size (${formatByteLimit(maxFileBytes)})`,
        });
        continue;
      }
      if (state.totalBytes + compressed.byteLength > maxTotalBytes) {
        skipped.push({
          path: sanitized.path,
          reason: `source exceeds max total size (${formatByteLimit(maxTotalBytes)})`,
        });
        continue;
      }
      data = Buffer.from(compressed);
      state.totalBytes += data.byteLength;
    } else {
      const remainingTotal = maxTotalBytes - state.totalBytes;
      const effectiveMax = Math.min(maxFileBytes, remainingTotal);
      if (effectiveMax <= 0) {
        skipped.push({
          path: sanitized.path,
          reason:
            remainingTotal <= 0
              ? `source exceeds max total size (${formatByteLimit(maxTotalBytes)})`
              : `file exceeds max size (${formatByteLimit(maxFileBytes)})`,
        });
        continue;
      }
      // Enforce both the remaining budget and the declared uncompressedSize (+1 so 0-byte files
      // satisfy Node's `maxOutputLength >= 1` requirement and 1-byte overflows are still detected).
      const inflateCap = Math.min(effectiveMax, uncompressedSize + 1);
      const chunkSize = Math.max(
        zlibConstants.Z_MIN_CHUNK,
        Math.min(zlibConstants.Z_DEFAULT_CHUNK, inflateCap),
      );
      try {
        data = inflateRawSync(compressed, { maxOutputLength: inflateCap, chunkSize });
      } catch (error) {
        if (isMaxOutputError(error)) {
          // Charge aborted inflation bytes against the global budget so repeated bombs exhaust it.
          const charged = Math.min(remainingTotal, Math.max(inflateCap + 1, chunkSize));
          state.totalBytes += charged;
          const reason =
            uncompressedSize < effectiveMax
              ? "declared size mismatch (exceeds declared uncompressed size, possible zip bomb)"
              : remainingTotal < maxFileBytes
                ? `source exceeds max total size (${formatByteLimit(maxTotalBytes)})`
                : "file exceeds max uncompressed size (possible zip bomb)";
          skipped.push({ path: sanitized.path, reason });
          continue;
        }
        throw new LoredeskError(
          "INVALID_INPUT",
          `Corrupt ZIP archive: failed to decompress '${sanitized.path}'`,
        );
      }

      // Count every inflated byte against the global budget, even if the entry is skipped below.
      state.totalBytes += data.byteLength;

      if (data.byteLength !== uncompressedSize) {
        skipped.push({
          path: sanitized.path,
          reason:
            data.byteLength > uncompressedSize
              ? "declared size mismatch (exceeds declared uncompressed size, possible zip bomb)"
              : `declared size mismatch (expected ${uncompressedSize} bytes, got ${data.byteLength})`,
        });
        continue;
      }
    }

    const actualCrc = crc32(data) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Corrupt ZIP archive: CRC-32 mismatch for '${sanitized.path}'`,
      );
    }

    state.fileCount++;
    seenPaths.set(sanitized.path, rawName);
    files.push({
      path: sanitized.path,
      bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    });
  }

  if (!stoppedOnEntryLimit && parsedEntries !== totalEntries) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Corrupt ZIP archive: central directory entry count mismatch",
    );
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, skipped, totalBytes: state.totalBytes };
}
