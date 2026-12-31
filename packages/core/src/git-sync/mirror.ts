import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type Clock, systemClock } from "../clock.js";
import type { GitSyncRunResult } from "../contracts/git-sync.js";
import { LoredeskError } from "../errors.js";
import { renderBundle } from "../okf/export.js";
import type { Storage } from "../storage/types.js";
import { type GitRunner, runGit } from "./git-runner.js";
import {
  redactGitCredentials,
  validateBundleRelativePath,
  validateCommitMessage,
  validateGitAuthor,
  validateGitBranch,
  validateGitRemoteUrl,
  validateGitSubdir,
} from "./validation.js";

export interface GitSyncMirrorConfig {
  remote_url: string;
  branch: string;
  subdir: string;
  include_drafts: boolean;
  commit_author_name: string;
  commit_author_email: string;
  commit_message: string;
  auth_token: string | null;
  allow_local_remote: boolean;
}

export interface SyncOkfToGitOptions {
  clock?: Clock;
  eventSeq?: number;
  allowPrivate?: boolean;
  allowLocalRemote?: boolean;
  gitRunner?: GitRunner;
  timeoutMs?: number;
}

function isInsideOrEqual(parent: string, child: string): boolean {
  const normParent = resolve(parent);
  const normChild = resolve(child);
  return normChild === normParent || normChild.startsWith(`${normParent}${sep}`);
}

function toPosixRelative(baseDir: string, fullPath: string): string {
  const rel = relative(baseDir, fullPath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

/**
 * Recursively removes files under `currentDir` that are not in `desiredPaths`,
 * skipping `.git` completely, and prunes emptied subdirectories inside `targetDir`.
 */
async function removeStaleFiles(
  targetDir: string,
  currentDir: string,
  repoDir: string,
  desiredPaths: ReadonlySet<string>,
): Promise<number> {
  if (!existsSync(currentDir)) return 0;

  let removed = 0;
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.toLowerCase() === ".git") continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      removed += await removeStaleFiles(targetDir, fullPath, repoDir, desiredPaths);
      const remaining = await readdir(fullPath);
      if (remaining.length === 0 && fullPath !== repoDir && fullPath !== targetDir) {
        await rmdir(fullPath);
      }
    } else {
      const relPosix = toPosixRelative(targetDir, fullPath);
      if (!desiredPaths.has(relPosix)) {
        await unlink(fullPath);
        removed += 1;
      }
    }
  }
  return removed;
}

/**
 * Exports the current OKF bundle via `renderBundle` and mirrors it to the configured Git
 * repository/branch/subdir. Idempotent: returns `status: "noop"` with no empty commit when
 * the exported bundle is unchanged.
 */
export async function syncOkfToGit(
  storage: Storage,
  config: GitSyncMirrorConfig,
  options: SyncOkfToGitOptions = {},
): Promise<GitSyncRunResult> {
  const clock = options.clock ?? systemClock;
  const git = options.gitRunner ?? runGit;
  const allowLocalRemote = options.allowLocalRemote ?? config.allow_local_remote;
  const allowPrivate = options.allowPrivate ?? false;

  const validatedRemote = validateGitRemoteUrl(config.remote_url, {
    allowLocalRemote,
    allowPrivate,
  });
  const branch = validateGitBranch(config.branch);
  const subdir = validateGitSubdir(config.subdir);
  const author = validateGitAuthor(config.commit_author_name, config.commit_author_email);
  const commitMessage = validateCommitMessage(config.commit_message);

  const authToken = validatedRemote.kind === "https" ? config.auth_token : null;
  const rendered = await renderBundle(storage, {
    includeDrafts: config.include_drafts,
    clock,
  });

  const sortedPaths = [...rendered.files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const desiredPaths = new Set<string>();
  for (const relPath of sortedPaths) {
    validateBundleRelativePath(relPath);
    desiredPaths.add(relPath);
  }

  const workDir = await mkdtemp(join(tmpdir(), "loredesk-git-sync-"));
  await chmod(workDir, 0o700);
  const repoDir = join(workDir, "repo");

  const runOpts = (cwd?: string) => ({
    ...(cwd !== undefined ? { cwd } : {}),
    authToken,
    allowLocalRemote,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  try {
    try {
      await git(
        [
          "clone",
          "--depth",
          "1",
          "--single-branch",
          "--branch",
          branch,
          "--",
          validatedRemote.url,
          repoDir,
        ],
        runOpts(workDir),
      );
    } catch (cloneError) {
      // Remote may be empty or branch may not exist yet; verify reachability via ls-remote.
      let lsRemote: { stdout: string; stderr: string };
      try {
        lsRemote = await git(
          ["ls-remote", "--heads", "--", validatedRemote.url, branch],
          runOpts(workDir),
        );
      } catch (lsError) {
        const msg =
          lsError instanceof Error ? lsError.message : "Failed to reach Git remote repository";
        throw new Error(redactGitCredentials(msg, [config.auth_token]));
      }

      if (lsRemote.stdout.trim() !== "") {
        // Branch exists remotely, so clone failed for a genuine reason (e.g. auth/network/corrupt).
        const msg = cloneError instanceof Error ? cloneError.message : "Failed to clone Git remote";
        throw new Error(redactGitCredentials(msg, [config.auth_token]));
      }

      // Reachable remote where the target branch does not exist yet: initialize a fresh branch.
      await rm(repoDir, { recursive: true, force: true });
      await mkdir(repoDir, { recursive: true, mode: 0o700 });
      try {
        await git(["init", "-b", branch], runOpts(repoDir));
      } catch {
        await git(["init"], runOpts(repoDir));
        await git(["checkout", "-B", branch], runOpts(repoDir));
      }
      await git(["remote", "add", "origin", "--", validatedRemote.url], runOpts(repoDir));
    }

    const targetDir = subdir !== "" ? resolve(repoDir, subdir) : resolve(repoDir);
    if (!isInsideOrEqual(repoDir, targetDir)) {
      throw new LoredeskError("INVALID_INPUT", "Git subdir resolves outside the repository root");
    }
    const gitDir = resolve(repoDir, ".git");
    if (isInsideOrEqual(gitDir, targetDir)) {
      throw new LoredeskError("INVALID_INPUT", "Git subdir must not target .git metadata");
    }

    await mkdir(targetDir, { recursive: true });
    const filesRemoved = await removeStaleFiles(
      targetDir,
      targetDir,
      resolve(repoDir),
      desiredPaths,
    );

    for (const relPath of sortedPaths) {
      const content = rendered.files.get(relPath);
      if (content === undefined) continue;
      const dest = resolve(targetDir, relPath);
      if (!dest.startsWith(`${targetDir}${sep}`)) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Bundle file path escapes target directory: '${relPath}'`,
        );
      }
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content, "utf8");
    }

    const scopePath = subdir !== "" ? subdir : ".";
    const status = await git(
      ["status", "--porcelain", "--untracked-files=all", "--", scopePath],
      runOpts(repoDir),
    );

    const syncedAt = clock.now();
    const eventSeq = options.eventSeq ?? 0;

    if (status.stdout.trim() === "") {
      let headSha: string | null = null;
      try {
        const rev = await git(["rev-parse", "--verify", "HEAD"], runOpts(repoDir));
        const trimmedSha = rev.stdout.trim();
        headSha = trimmedSha !== "" ? trimmedSha : null;
      } catch {
        headSha = null;
      }
      return {
        status: "noop",
        commit_sha: headSha,
        files_exported: sortedPaths.length,
        files_removed: 0,
        synced_at: syncedAt,
        event_seq: eventSeq,
      };
    }

    await git(["add", "-A", "--", scopePath], runOpts(repoDir));
    await git(
      [
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "commit",
        "-m",
        commitMessage,
        "--",
      ],
      runOpts(repoDir),
    );
    const revResult = await git(["rev-parse", "HEAD"], runOpts(repoDir));
    const commitSha = revResult.stdout.trim();
    await git(["push", "--", "origin", `HEAD:refs/heads/${branch}`], runOpts(repoDir));

    return {
      status: "ok",
      commit_sha: commitSha,
      files_exported: sortedPaths.length,
      files_removed: filesRemoved,
      synced_at: syncedAt,
      event_seq: eventSeq,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
