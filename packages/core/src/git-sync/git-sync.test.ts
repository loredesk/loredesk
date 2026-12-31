import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { type Desk, openDesk } from "../desk.js";
import { isLoredeskError } from "../errors.js";
import { parseConceptFile } from "../frontmatter.js";
import {
  redactGitCredentials,
  runGit,
  validateGitBranch,
  validateGitRemoteUrl,
  validateGitSubdir,
} from "./index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openedDesks: Desk[] = [];

afterEach(async () => {
  for (const desk of openedDesks.splice(0)) {
    await desk.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function rawGit(args: readonly string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    encoding: "utf8",
  });
  return stdout;
}

async function createBareRepo(defaultBranch = "main"): Promise<string> {
  const dir = await makeTempDir("loredesk-git-bare-");
  await rawGit(["init", "--bare", "-b", defaultBranch, dir]);
  return dir;
}

async function cloneBareRepo(bareDir: string, branch = "main"): Promise<string> {
  const checkoutDir = await makeTempDir("loredesk-git-check-");
  await rawGit(["clone", "--branch", branch, bareDir, checkoutDir]);
  return checkoutDir;
}

async function commitCount(bareDir: string, branch = "main"): Promise<number> {
  const out = await rawGit(["rev-list", "--count", `refs/heads/${branch}`], bareDir);
  return Number.parseInt(out.trim(), 10);
}

async function createTestDesk(options?: {
  allowLocalRemote?: boolean;
  allowPrivate?: boolean;
}): Promise<{ desk: Desk; clock: ReturnType<typeof createFakeClock> }> {
  const clock = createFakeClock("2026-12-31T10:00:00.000Z");
  const desk = await openDesk({
    clock,
    gitSync: {
      allowLocalRemote: options?.allowLocalRemote ?? false,
      allowPrivate: options?.allowPrivate ?? false,
    },
  });
  openedDesks.push(desk);
  return { desk, clock };
}

describe("GitSyncService & OKF mirror", () => {
  it("mirrors published concepts (with loredesk.salience & loredesk.links), index.md, and log.md to a bare repo", async () => {
    const bareDir = await createBareRepo();
    const { desk, clock } = await createTestDesk();

    await desk.gitSync.configure("human:alice", {
      enabled: true,
      remote_url: bareDir,
      branch: "main",
      allow_local_remote: true,
    });

    await desk.changes.write("human:alice", {
      id: "company/overview",
      type: "Policy",
      title: "Overview",
      body: "See [Pricing](pricing.md).",
    });
    clock.advance(1_000);
    await desk.changes.write("human:alice", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Standard pricing tiers.",
    });

    // Set non-default salience & link metadata to verify PR #230 frontmatter survives mirror export.
    await desk.storage.run(
      "UPDATE concept_stats SET salience = 0.85 WHERE concept_id = 'company/overview'",
    );
    await desk.storage.run(
      "UPDATE links SET weight = 0.9, kind = 'references' WHERE src = 'company/overview' AND dst = 'company/pricing'",
    );

    const pending = await desk.gitSync.hasPendingPublishEvents();
    expect(pending.pending).toBe(true);

    const result = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(result.status).toBe("ok");
    expect(result.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.files_exported).toBe(4); // index.md, log.md, company/overview.md, company/pricing.md
    expect(result.files_removed).toBe(0);

    const checkout = await cloneBareRepo(bareDir);
    expect(existsSync(join(checkout, "index.md"))).toBe(true);
    expect(existsSync(join(checkout, "log.md"))).toBe(true);
    expect(existsSync(join(checkout, "company/overview.md"))).toBe(true);
    expect(existsSync(join(checkout, "company/pricing.md"))).toBe(true);

    const overviewRaw = await readFile(join(checkout, "company/overview.md"), "utf8");
    const parsed = parseConceptFile(overviewRaw);
    expect(parsed.document.loredesk).toMatchObject({
      salience: 0.85,
      links: [{ to: "company/pricing", weight: 0.9, kind: "references" }],
    });

    const summary = await desk.gitSync.getConfig();
    expect(summary.last_sync_status).toBe("ok");
    expect(summary.last_commit_sha).toBe(result.commit_sha);
    expect(summary.last_error).toBeNull();
    expect(summary.consecutive_failures).toBe(0);
  });

  it("excludes drafts when include_drafts is false and triggers sync upon promotion to published", async () => {
    const bareDir = await createBareRepo();
    const { desk, clock } = await createTestDesk();

    await desk.changes.write("human:alice", {
      id: "kb/public-doc",
      type: "Note",
      title: "Public Doc",
      body: "Published knowledge.",
      status: "published",
    });

    await desk.gitSync.configure("human:alice", {
      enabled: true,
      remote_url: bareDir,
      branch: "main",
      include_drafts: false,
      allow_local_remote: true,
    });

    // Initial manual sync exports the published concept.
    const first = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(first.status).toBe("ok");

    // Writing a draft concept must NOT mark pending publish events and must NOT appear in mirror.
    clock.advance(1_000);
    await desk.changes.write("human:alice", {
      id: "kb/secret-draft",
      type: "Note",
      title: "Secret Draft",
      body: "Work in progress.",
      status: "draft",
    });

    const pendingAfterDraft = await desk.gitSync.hasPendingPublishEvents();
    expect(pendingAfterDraft.pending).toBe(false);

    // Even if forced, draft is absent from the mirrored bundle.
    const forced = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(forced.status).toBe("noop");
    const checkoutBefore = await cloneBareRepo(bareDir);
    expect(existsSync(join(checkoutBefore, "kb/public-doc.md"))).toBe(true);
    expect(existsSync(join(checkoutBefore, "kb/secret-draft.md"))).toBe(false);

    // Promoting draft -> published triggers pending publish event and mirrors it.
    clock.advance(1_000);
    await desk.changes.write("human:alice", {
      id: "kb/secret-draft",
      type: "Note",
      title: "Secret Draft",
      body: "Now ready for publication.",
      status: "published",
      expected_version: 1,
    });

    const pendingAfterPromote = await desk.gitSync.hasPendingPublishEvents();
    expect(pendingAfterPromote.pending).toBe(true);

    const promoted = await desk.gitSync.syncNow({ onlyIfPending: true });
    expect(promoted.status).toBe("ok");

    const checkoutAfter = await cloneBareRepo(bareDir);
    expect(existsSync(join(checkoutAfter, "kb/secret-draft.md"))).toBe(true);
  });

  it("removes stale files when a concept is deleted or unpublished while isolating configured subdir and preserving root files", async () => {
    const bareDir = await createBareRepo();

    // Seed the remote repo with a root README.md and an old stale file inside knowledge/okf/.
    const seedDir = await makeTempDir("loredesk-git-seed-");
    await rawGit(["clone", bareDir, seedDir]);
    await rawGit(["checkout", "-B", "main"], seedDir);
    await writeFile(join(seedDir, "README.md"), "# Repo Root\n", "utf8");
    await mkdir(join(seedDir, "knowledge/okf/stale-dir"), { recursive: true });
    await writeFile(join(seedDir, "knowledge/okf/stale-dir/old.md"), "old", "utf8");
    await rawGit(["add", "-A"], seedDir);
    await rawGit(
      ["-c", "user.name=Seed", "-c", "user.email=seed@local", "commit", "-m", "initial"],
      seedDir,
    );
    await rawGit(["push", "origin", "HEAD:refs/heads/main"], seedDir);

    const { desk, clock } = await createTestDesk();
    await desk.gitSync.configure("human:alice", {
      enabled: true,
      remote_url: bareDir,
      branch: "main",
      subdir: "knowledge/okf",
      allow_local_remote: true,
    });

    await desk.changes.write("human:alice", {
      id: "docs/keep",
      type: "Note",
      title: "Keep",
      body: "Keep me.",
    });
    await desk.changes.write("human:alice", {
      id: "docs/remove-me",
      type: "Note",
      title: "Remove Me",
      body: "Will be deleted.",
    });
    await desk.changes.write("human:alice", {
      id: "docs/archive-me",
      type: "Note",
      title: "Archive Me",
      body: "Will be archived.",
    });

    const first = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(first.status).toBe("ok");
    expect(first.files_removed).toBe(1); // knowledge/okf/stale-dir/old.md

    const check1 = await cloneBareRepo(bareDir);
    expect(await readFile(join(check1, "README.md"), "utf8")).toBe("# Repo Root\n");
    expect(existsSync(join(check1, "knowledge/okf/stale-dir/old.md"))).toBe(false);
    expect(existsSync(join(check1, "knowledge/okf/docs/keep.md"))).toBe(true);
    expect(existsSync(join(check1, "knowledge/okf/docs/remove-me.md"))).toBe(true);

    // Delete docs/remove-me, unpublish (demote to draft) docs/archive-me -> both stale .md files removed!
    clock.advance(1_000);
    await desk.changes.delete("human:alice", { id: "docs/remove-me" });
    clock.advance(1_000);
    await desk.changes.write("human:alice", {
      id: "docs/archive-me",
      type: "Note",
      title: "Archive Me",
      body: "Demoted back to draft.",
      status: "draft",
      expected_version: 1,
    });

    const second = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(second.status).toBe("ok");
    expect(second.files_removed).toBe(2);

    const check2 = await cloneBareRepo(bareDir);
    expect(await readFile(join(check2, "README.md"), "utf8")).toBe("# Repo Root\n");
    expect(existsSync(join(check2, ".git"))).toBe(true);
    expect(existsSync(join(check2, "knowledge/okf/docs/keep.md"))).toBe(true);
    expect(existsSync(join(check2, "knowledge/okf/docs/remove-me.md"))).toBe(false);
    expect(existsSync(join(check2, "knowledge/okf/docs/archive-me.md"))).toBe(false);
  });

  it("is idempotent: unchanged bundle returns status noop and creates no empty commit", async () => {
    const bareDir = await createBareRepo();
    const { desk } = await createTestDesk();

    await desk.gitSync.configure("human:alice", {
      enabled: true,
      remote_url: bareDir,
      branch: "main",
      allow_local_remote: true,
    });
    await desk.changes.write("human:alice", {
      id: "kb/idempotent",
      type: "Note",
      title: "Idempotent",
      body: "Same content.",
    });

    const first = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(first.status).toBe("ok");
    expect(await commitCount(bareDir)).toBe(1);

    const second = await desk.gitSync.syncNow({ actor: "human:alice" });
    expect(second.status).toBe("noop");
    expect(second.commit_sha).toBe(first.commit_sha);
    expect(second.files_removed).toBe(0);
    expect(await commitCount(bareDir)).toBe(1);
  });

  it("serializes and coalesces 6 concurrent syncNow calls and concurrent publishes cleanly", async () => {
    const bareDir = await createBareRepo();
    const { desk, clock } = await createTestDesk();

    await desk.gitSync.configure("human:alice", {
      enabled: true,
      remote_url: bareDir,
      branch: "main",
      allow_local_remote: true,
    });

    await desk.changes.write("human:alice", {
      id: "kb/item-0",
      type: "Note",
      title: "Item 0",
      body: "Initial item.",
    });

    // Fire 6 overlapping syncNow calls while also writing more concepts mid-flight.
    const syncPromises: Promise<unknown>[] = [
      desk.gitSync.syncNow({ actor: "human:alice" }),
      desk.gitSync.syncNow({ actor: "human:alice" }),
      desk.gitSync.syncNow({ actor: "human:alice" }),
    ];

    for (let i = 1; i <= 3; i += 1) {
      clock.advance(1_000);
      await desk.changes.write("human:alice", {
        id: `kb/item-${i}`,
        type: "Note",
        title: `Item ${i}`,
        body: `Body ${i}`,
      });
      syncPromises.push(desk.gitSync.syncNow({ actor: "human:alice" }));
    }

    await Promise.all(syncPromises);

    // Ensure one final check if writes raced the coalesced window; then verify repo has all 4 items.
    await desk.gitSync.syncNow({ onlyIfPending: true });

    const checkout = await cloneBareRepo(bareDir);
    for (let i = 0; i <= 3; i += 1) {
      expect(existsSync(join(checkout, `kb/item-${i}.md`))).toBe(true);
    }
    const cfg = await desk.gitSync.getConfig();
    expect(cfg.last_error).toBeNull();
    expect(cfg.consecutive_failures).toBe(0);
  });

  describe("security hardening", () => {
    it("rejects option-injection URLs, dangerous pseudo-protocols, embedded credentials, private IPs, and disallowed local remotes", () => {
      const badUrls = [
        "",
        "   ",
        "--upload-pack=touch /tmp/pwn",
        "-u/tmp/x",
        "ext::sh -c id",
        "EXT::sh -c id",
        "fd::3",
        "git::https://github.com/org/repo.git",
        "http://github.com/org/repo.git",
        "ftp://example.com/repo.git",
        "https://github.com/org/repo.git\n--upload-pack=id",
        "https://github.com/org/repo.git\0bad",
        "https://user:secret@github.com/org/repo.git",
        "https://token@github.com/org/repo.git",
        "https://127.0.0.1/repo.git",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/repo.git",
        "https://localhost/repo.git",
        "file:///tmp/local-repo.git",
        "/tmp/local-repo.git",
      ];

      for (const bad of badUrls) {
        expect(() => validateGitRemoteUrl(bad), `should reject '${bad}'`).toThrow();
      }

      // Valid public HTTPS, SSH, SCP
      expect(validateGitRemoteUrl("https://github.com/org/repo.git").kind).toBe("https");
      expect(validateGitRemoteUrl("ssh://git@github.com/org/repo.git").kind).toBe("ssh");
      expect(validateGitRemoteUrl("git@github.com:org/repo.git").kind).toBe("scp");

      // Private allowed only when allowPrivate is true (metadata stays blocked!)
      expect(validateGitRemoteUrl("https://127.0.0.1/repo.git", { allowPrivate: true }).kind).toBe(
        "https",
      );
      expect(() =>
        validateGitRemoteUrl("https://169.254.169.254/repo.git", { allowPrivate: true }),
      ).toThrow();

      // Local allowed only when allowLocalRemote is true (option injection still blocked!)
      expect(validateGitRemoteUrl("/tmp/repo.git", { allowLocalRemote: true }).kind).toBe("local");
      expect(validateGitRemoteUrl("file:///tmp/repo.git", { allowLocalRemote: true }).kind).toBe(
        "local",
      );
      expect(() => validateGitRemoteUrl("-u/tmp/x", { allowLocalRemote: true })).toThrow();
      expect(() => validateGitRemoteUrl("ext::sh -c id", { allowLocalRemote: true })).toThrow();
    });

    it("rejects invalid branch names and subdir traversals", () => {
      for (const badBranch of [
        "",
        "-main",
        "/main",
        "main/",
        ".main",
        "main.",
        "a..b",
        "a//b",
        "a@{b}",
        "foo.lock",
        "a/foo.lock/b",
        "feat bad",
        "feat~1",
        "feat^2",
        "feat:bad",
        "feat?bad",
        "feat*bad",
        "feat[0]",
        "a\\b",
        "@",
      ]) {
        expect(() => validateGitBranch(badBranch), `branch '${badBranch}'`).toThrow();
      }
      expect(validateGitBranch("main")).toBe("main");
      expect(validateGitBranch("okf/mirror-v2")).toBe("okf/mirror-v2");

      for (const badSubdir of [
        "../escape",
        "docs/../escape",
        "/abs/path",
        "C:/windows/path",
        ".git",
        ".GIT",
        "docs/.git/hooks",
        "docs/./sub",
        "docs\\sub",
        "docs//sub",
        "docs\0bad",
      ]) {
        expect(() => validateGitSubdir(badSubdir), `subdir '${badSubdir}'`).toThrow();
      }
      expect(validateGitSubdir("")).toBe("");
      expect(validateGitSubdir("knowledge/okf/")).toBe("knowledge/okf");
    });

    it("prevents malicious repository hooks from executing via core.hooksPath=/dev/null", async () => {
      const repoDir = await makeTempDir("loredesk-git-hook-");
      const markerFile = join(repoDir, "pwned-marker.txt");

      await rawGit(["init", "-b", "main", repoDir]);
      const preCommitPath = join(repoDir, ".git/hooks/pre-commit");
      await writeFile(preCommitPath, `#!/bin/sh\necho PWNED > "${markerFile}"\nexit 1\n`, {
        encoding: "utf8",
        mode: 0o755,
      });
      await chmod(preCommitPath, 0o755);

      await writeFile(join(repoDir, "hello.md"), "# Hello\n", "utf8");
      await runGit(["add", "hello.md"], { cwd: repoDir, allowLocalRemote: true });
      await runGit(
        ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "test"],
        { cwd: repoDir, allowLocalRemote: true },
      );

      expect(existsSync(markerFile)).toBe(false);
    });

    it("never leaks auth_token in last_error, thrown errors, or getConfig()", async () => {
      const secretToken = "ghp_superSecretTokenValue_9876543210";
      const { desk } = await createTestDesk({ allowPrivate: true });

      // Custom gitRunner that echoes the token in an error message to test redaction end-to-end.
      const leakyDesk = await openDesk({
        clock: createFakeClock("2026-12-31T12:00:00.000Z"),
        gitSync: {
          allowPrivate: true,
          gitRunner: async () => {
            const b64 = Buffer.from(`x-access-token:${secretToken}`, "utf8").toString("base64");
            throw new Error(
              `remote: failed for https://x-access-token:${secretToken}@github.com/org/repo.git Authorization: Basic ${b64} token=${encodeURIComponent(secretToken)}`,
            );
          },
        },
      });
      openedDesks.push(leakyDesk);

      const configured = await leakyDesk.gitSync.configure("human:alice", {
        enabled: true,
        remote_url: "https://github.com/org/repo.git",
        auth_token: secretToken,
      });
      expect(configured.has_auth_token).toBe(true);
      expect(JSON.stringify(configured)).not.toContain(secretToken);
      expect("auth_token" in configured).toBe(false);

      let caught: unknown;
      try {
        await leakyDesk.gitSync.syncNow({ actor: "human:alice" });
      } catch (err) {
        caught = err;
      }
      expect(isLoredeskError(caught)).toBe(true);
      if (isLoredeskError(caught)) {
        expect(caught.code).toBe("GIT_SYNC_FAILED");
        expect(caught.message).not.toContain(secretToken);
        expect(caught.message).toContain("[REDACTED]");
      }

      const afterFail = await leakyDesk.gitSync.getConfig();
      expect(afterFail.last_sync_status).toBe("error");
      expect(afterFail.consecutive_failures).toBe(1);
      expect(afterFail.last_error).not.toBeNull();
      expect(afterFail.last_error).not.toContain(secretToken);
      expect(afterFail.last_error).toContain("[REDACTED]");
      expect(JSON.stringify(afterFail)).not.toContain(secretToken);

      // Direct redactGitCredentials check
      const scrubbed = redactGitCredentials(
        `https://u:p@example.com Authorization: Bearer ${secretToken}`,
        [secretToken],
      );
      expect(scrubbed).not.toContain(secretToken);
      expect(scrubbed).not.toContain("u:p@");

      // Also verify agent actors cannot configure or disable git sync
      await expect(
        desk.gitSync.configure("agent:bot", { remote_url: "https://github.com/org/repo.git" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(desk.gitSync.disable("agent:bot")).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });
});
