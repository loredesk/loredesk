import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { LoredeskError } from "../errors.js";
import {
  type EventsArchiveWriter,
  validateRetentionPath,
  type WriteEventsArchiveInput,
  type WriteEventsArchiveResult,
} from "./types.js";

function isNodeError(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

/** Builds the default deterministic JSONL archive filename for a contiguous/ordered event batch. */
export function defaultEventsArchiveFilename(
  now: string,
  firstSeq: number,
  lastSeq: number,
): string {
  const datePart = now.slice(0, 10);
  return `events-archive-${datePart}-seq-${firstSeq}-${lastSeq}.jsonl`;
}

/** Resolves the target file path for an events archive batch. */
export function resolveEventsArchivePath(input: WriteEventsArchiveInput): string {
  const archiveFile =
    input.archiveFile !== undefined
      ? validateRetentionPath(input.archiveFile, "archive_file")
      : null;
  if (archiveFile !== null) {
    return resolve(archiveFile);
  }
  const archiveDir =
    input.archiveDir !== undefined ? validateRetentionPath(input.archiveDir, "archive_dir") : null;
  if (archiveDir !== null) {
    const firstSeq = input.events[0]?.seq ?? 0;
    const lastSeq = input.events.at(-1)?.seq ?? 0;
    const filename = defaultEventsArchiveFilename(input.now, firstSeq, lastSeq);
    return join(resolve(archiveDir), filename);
  }
  throw new LoredeskError(
    "INVALID_INPUT",
    "Archive destination is required to archive old events (set archive_dir or pass archive_file).",
  );
}

/**
 * Verifies no existing path component (parent or target) is a symlink, every existing
 * parent component is a directory, and the target file does not already exist.
 */
async function assertSafeNewArchiveTarget(resolvedTarget: string): Promise<void> {
  if (resolvedTarget.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Archive path must not contain NUL bytes");
  }

  const parentDir = dirname(resolvedTarget);
  const root = parse(parentDir).root;
  const relParent = relative(root, parentDir);
  const segments = relParent === "" ? [] : relParent.split(sep).filter((s) => s.length > 0);

  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive path must not traverse a symlink: ${current}`,
        { path: current },
      );
    }
    if (!stat.isDirectory()) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive parent path is not a directory: ${current}`,
        { path: current },
      );
    }
  }

  try {
    const targetStat = await lstat(resolvedTarget);
    if (targetStat.isSymbolicLink()) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive path must not be a symlink: ${resolvedTarget}`,
        { path: resolvedTarget },
      );
    }
    throw new LoredeskError(
      "INVALID_INPUT",
      `Archive file already exists and will not be overwritten: ${resolvedTarget}`,
      { path: resolvedTarget },
    );
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
}

/**
 * Writes archived events as UTF-8 JSONL to a newly created file via fsync + atomic link/unlink
 * so existing archives are never overwritten and partial files are never left behind on failure.
 */
export const writeEventsArchiveFile: EventsArchiveWriter = async (
  input: WriteEventsArchiveInput,
): Promise<WriteEventsArchiveResult> => {
  const targetPath = resolveEventsArchivePath(input);
  await assertSafeNewArchiveTarget(targetPath);

  const parentDir = dirname(targetPath);
  await mkdir(parentDir, { recursive: true });

  const parentStat = await lstat(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Archive parent path must be a non-symlink directory: ${parentDir}`,
      { path: parentDir },
    );
  }

  const content =
    input.events.length > 0 ? `${input.events.map((ev) => JSON.stringify(ev)).join("\n")}\n` : "";
  const buffer = Buffer.from(content, "utf8");
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;

  let fh: Awaited<ReturnType<typeof open>> | undefined;
  let published = false;
  try {
    fh = await open(tmpPath, "wx", 0o600);
    await fh.writeFile(buffer);
    await fh.sync();
    await fh.close();
    fh = undefined;

    try {
      await link(tmpPath, targetPath);
      published = true;
    } catch (error) {
      if (isNodeError(error, "EEXIST")) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Archive file already exists and will not be overwritten: ${targetPath}`,
          { path: targetPath },
        );
      }
      if (isNodeError(error, "ENOTSUP") || isNodeError(error, "EPERM")) {
        // Filesystems without hard links: re-check target absence then atomically rename.
        try {
          await lstat(targetPath);
          throw new LoredeskError(
            "INVALID_INPUT",
            `Archive file already exists and will not be overwritten: ${targetPath}`,
            { path: targetPath },
          );
        } catch (statErr) {
          if (!isNodeError(statErr, "ENOENT")) {
            throw statErr;
          }
        }
        await rename(tmpPath, targetPath);
        published = true;
      } else {
        throw error;
      }
    }

    if (published) {
      // Remove temp name when hard-linked; ignore ENOENT when rename fallback moved it.
      await unlink(tmpPath).catch((err) => {
        if (!isNodeError(err, "ENOENT")) throw err;
      });
    }
  } catch (error) {
    if (fh !== undefined) {
      await fh.close().catch(() => {});
    }
    if (!published) {
      await unlink(tmpPath).catch(() => {});
    }
    throw error;
  }

  return {
    path: targetPath,
    count: input.events.length,
    bytes: buffer.byteLength,
  };
};
