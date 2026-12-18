import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Clock, systemClock } from "../clock.js";
import { ensureDeskId } from "./desk-id.js";
import { loadBundledMigrations, migrate } from "./migrate.js";
import { normalizeBusyTimeoutMs, openSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";

/**
 * Serializes startup migrations for concurrent same-process `openDatabase()` calls
 * targeting the same file path. Because `node:sqlite` runs `BEGIN IMMEDIATE`
 * synchronously, two connections entering `migrate()` on the same microtask turn
 * would otherwise block the single JS thread in SQLite's `busy_timeout` wait and
 * starve the first connection's `COMMIT`.
 */
const pendingOpenMigrations = new Map<string, Promise<unknown>>();

const MAX_SYMLINK_HOPS = 40;

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function safePercentDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isInMemoryPath(rawPath: string): boolean {
  if (rawPath === ":memory:" || rawPath === "") return true;
  if (!rawPath.startsWith("file:")) return false;
  const withoutScheme = rawPath.slice("file:".length);
  const hashIdx = withoutScheme.indexOf("#");
  const withoutHash = hashIdx === -1 ? withoutScheme : withoutScheme.slice(0, hashIdx);
  const queryIdx = withoutHash.indexOf("?");
  const target = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  if (target === ":memory:" || target === "") return true;
  if (queryIdx !== -1) {
    const params = new URLSearchParams(withoutHash.slice(queryIdx + 1));
    if (params.get("mode") === "memory") return true;
  }
  return false;
}

function fileUriToLocalPath(rawPath: string): string {
  if (!rawPath.startsWith("file:")) return rawPath;
  // SQLite supports relative URIs like `file:desk.db` (no slash after `file:`).
  // `fileURLToPath("file:desk.db")` resolves against `/` instead of cwd, so only
  // delegate absolute `file:/...` URLs to `fileURLToPath`.
  if (rawPath.startsWith("file:/")) {
    try {
      return fileURLToPath(rawPath);
    } catch {
      // Fall through to manual stripping for malformed `file:` URIs.
    }
  }
  const withoutScheme = rawPath.slice("file:".length);
  const hashIdx = withoutScheme.indexOf("#");
  const withoutHash = hashIdx === -1 ? withoutScheme : withoutScheme.slice(0, hashIdx);
  const queryIdx = withoutHash.indexOf("?");
  let target = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  if (/^\/\/localhost\//i.test(target)) {
    target = target.slice("//localhost".length);
  }
  return safePercentDecode(target);
}

function canonicalizePath(absPath: string, hops = 0): string {
  if (hops >= MAX_SYMLINK_HOPS) return absPath;

  // 1. Existing path: resolves the file and all parent directory symlinks.
  try {
    return realpathSync(absPath);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) {
      return absPath;
    }
  }

  // 2. Check whether `absPath` itself is a dangling symlink BEFORE parent canonicalization.
  try {
    if (lstatSync(absPath).isSymbolicLink()) {
      const target = readlinkSync(absPath);
      const parentDir = dirname(absPath);
      let baseDir = parentDir;
      try {
        baseDir = realpathSync(parentDir);
      } catch {
        baseDir = parentDir;
      }
      return canonicalizePath(resolve(baseDir, target), hops + 1);
    }
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) {
      return absPath;
    }
  }

  // 3. Non-existent file under existing or non-existent/symlinked parents:
  //    walk up to the nearest existing ancestor, canonicalize it, then join remaining segments.
  const trailingSegments: string[] = [];
  let current = absPath;
  while (true) {
    const parent = dirname(current);
    if (parent === current) {
      return absPath;
    }
    trailingSegments.push(basename(current));
    current = parent;
    try {
      const realAncestor = realpathSync(current);
      return join(realAncestor, ...trailingSegments.reverse());
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) {
        return absPath;
      }
      // If an intermediate ancestor is itself a dangling symlink, canonicalize it recursively.
      try {
        if (lstatSync(current).isSymbolicLink()) {
          const canonicalAncestor = canonicalizePath(current, hops + 1);
          return join(canonicalAncestor, ...trailingSegments.reverse());
        }
      } catch (lstatError) {
        if (!isErrnoCode(lstatError, "ENOENT")) {
          return absPath;
        }
      }
    }
  }
}

/**
 * Computes the canonical filesystem key used to serialize same-process startup migrations.
 * Returns `undefined` for in-memory or anonymous temporary databases that need no file gate.
 */
export function resolveMigrationGateKey(path: string): string | undefined {
  if (isInMemoryPath(path)) return undefined;
  const absPath = resolve(fileUriToLocalPath(path));
  try {
    return canonicalizePath(absPath);
  } catch {
    return absPath;
  }
}

function withSameProcessFileGate<T>(path: string, op: () => Promise<T>): Promise<T> {
  const key = resolveMigrationGateKey(path);
  if (key === undefined) return op();
  const prev = pendingOpenMigrations.get(key) ?? Promise.resolve();
  const result = prev.then(op, op);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  pendingOpenMigrations.set(key, settled);
  void settled.then(() => {
    if (pendingOpenMigrations.get(key) === settled) {
      pendingOpenMigrations.delete(key);
    }
  });
  return result;
}

export interface OpenDatabaseOptions {
  path?: string;
  clock?: Clock;
  busyTimeoutMs?: number;
}

export type MemoryDatabaseOpener = (options: OpenDatabaseOptions) => Promise<Storage>;

let memoryDatabaseOpenerForTests: MemoryDatabaseOpener | undefined;

/**
 * Registers a test-only opener for in-memory `openDatabase()` calls (`path` omitted or `:memory:`).
 * When unset (production and default SQLite test runs), `openDatabase()` opens SQLite directly.
 */
export function setMemoryDatabaseOpenerForTests(opener: MemoryDatabaseOpener | undefined): void {
  memoryDatabaseOpenerForTests = opener;
}

function isSqliteLockError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("errcode" in error && typeof error.errcode === "number") {
    const primary = error.errcode & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  return error.message.toLowerCase().includes("database is locked");
}

/** Opens a SQLite desk and applies pending migrations (done at every startup). */
export async function openDatabase(options: OpenDatabaseOptions = {}): Promise<Storage> {
  const path = options.path ?? ":memory:";
  if (memoryDatabaseOpenerForTests !== undefined && isInMemoryPath(path)) {
    return memoryDatabaseOpenerForTests(options);
  }
  const busyTimeoutMs = normalizeBusyTimeoutMs(options.busyTimeoutMs);
  const clock = options.clock ?? systemClock;
  let storage: Storage | undefined;
  try {
    const opened = openSqliteStorage({
      ...(options.path === undefined ? {} : { path: options.path }),
      busyTimeoutMs,
    });
    storage = opened;
    const migrations = await loadBundledMigrations();
    await withSameProcessFileGate(path, () => migrate(opened, migrations, () => clock.now()));
    await ensureDeskId(opened, clock);
  } catch (error) {
    if (storage) await storage.close();
    // Node 22.13–22.15 ship node:sqlite without FTS5; say so instead of a bare SQL error.
    if (error instanceof Error && /no such module: fts5/.test(error.message)) {
      throw new Error(
        `This Node.js build (${process.version}) has node:sqlite without FTS5. Loredesk needs Node 22.16+ (or 24+).`,
        { cause: error },
      );
    }
    if (isSqliteLockError(error)) {
      throw new Error(
        `Database ${path} is locked by another process (waited ${busyTimeoutMs} ms). Stop other Loredesk processes or tools using this file (for example an older Loredesk server still running) and try again.`,
        { cause: error },
      );
    }
    throw error;
  }
  return storage;
}
