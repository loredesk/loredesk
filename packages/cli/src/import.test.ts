import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDesk } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs, runCli } from "./index.js";

function captureCli(
  argv: string[],
  options: {
    env?: Record<string, string | undefined>;
    fetch?: typeof globalThis.fetch;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const promise = runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  return promise.then((code) => ({ code, stdout, stderr }));
}

describe("loredesk CLI import (--from markdown, agents-md, github, --prefix, --dry-run)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it("imports --from markdown with --prefix and --dry-run (text and --json)", async () => {
    const base = await makeTempDir("loredesk-cli-md-");
    const docsDir = join(base, "docs");
    const dbPath = join(base, "lore.db");
    await mkdir(docsDir);
    await writeFile(join(docsDir, "Guide.md"), "# User Guide\n\nSee [[Notes]].\n");
    await writeFile(join(docsDir, "Notes.md"), "# Notes\n\nHelpful context.\n");

    // 1. Dry-run text output
    const dryText = await captureCli([
      "import",
      docsDir,
      "--from",
      "markdown",
      "--prefix",
      "kb/docs",
      "--dry-run",
      "--db",
      dbPath,
    ]);
    expect(dryText.code).toBe(0);
    expect(dryText.stdout).toContain("(dry run — no changes written)");
    expect(dryText.stdout).toContain("2 create, 0 update, 0 unchanged");
    expect(dryText.stdout).toContain("kb/docs/guide");

    // 2. Dry-run JSON output
    const dryJson = await captureCli([
      "import",
      docsDir,
      "--from",
      "markdown",
      "--prefix",
      "kb/docs",
      "--dry-run",
      "--json",
      "--db",
      dbPath,
    ]);
    expect(dryJson.code).toBe(0);
    const parsedDry = JSON.parse(dryJson.stdout) as {
      dry_run: boolean;
      change?: string;
      created: number;
      samples: { create: string[]; update: string[]; skip: string[] };
    };
    expect(parsedDry.dry_run).toBe(true);
    expect(parsedDry.change).toBeUndefined();
    expect(parsedDry.created).toBe(2);
    expect(parsedDry.samples.create).toEqual(["kb/docs/guide", "kb/docs/notes"]);

    // Verify 0 DB concepts/changes written by dry-run
    const deskBefore = await openDesk({ path: dbPath });
    try {
      expect(await deskBefore.storage.all("SELECT id FROM concepts")).toEqual([]);
      expect(await deskBefore.storage.all("SELECT id FROM changes")).toEqual([]);
    } finally {
      await deskBefore.close();
    }

    // 3. Real import
    const real = await captureCli([
      "import",
      docsDir,
      "--from",
      "markdown",
      "--prefix",
      "kb/docs",
      "--json",
      "--db",
      dbPath,
    ]);
    expect(real.code).toBe(0);
    const parsedReal = JSON.parse(real.stdout) as {
      change: string;
      created: number;
      concepts: string[];
    };
    expect(parsedReal.change).toBe("c-1");
    expect(parsedReal.created).toBe(2);
    expect(parsedReal.concepts).toEqual(["kb/docs/guide", "kb/docs/notes"]);
  });

  it("imports --from agents-md both with an explicit path and defaulting to '.'", async () => {
    const base = await makeTempDir("loredesk-cli-agents-");
    const repoDir = join(base, "repo");
    const dbExplicit = join(base, "explicit.db");
    const dbCwd = join(base, "cwd.db");
    await mkdir(join(repoDir, ".cursor", "rules"), { recursive: true });
    await writeFile(join(repoDir, "CLAUDE.md"), "# Claude Instructions\n\nBe concise.\n");
    await writeFile(join(repoDir, "AGENTS.md"), "# Agents\n\nFollow spec.\n");
    await writeFile(
      join(repoDir, ".cursor", "rules", "style.mdc"),
      "---\ndescription: Style rules\n---\nUse Biome.\n",
    );

    // With explicit path
    const explicitRes = await captureCli([
      "import",
      repoDir,
      "--from",
      "agents-md",
      "--json",
      "--db",
      dbExplicit,
    ]);
    expect(explicitRes.code).toBe(0);
    const explicitJson = JSON.parse(explicitRes.stdout) as { concepts: string[]; created: number };
    expect(explicitJson.created).toBe(3);
    expect(explicitJson.concepts).toEqual(["agents-md", "claude-md", "cursor-rules/style"]);

    // Without explicit path (defaults to ".")
    const prevCwd = process.cwd();
    process.chdir(repoDir);
    try {
      const defaultRes = await captureCli([
        "import",
        "--from",
        "agents-md",
        "--json",
        "--db",
        dbCwd,
      ]);
      expect(defaultRes.code).toBe(0);
      const defaultJson = JSON.parse(defaultRes.stdout) as { concepts: string[]; created: number };
      expect(defaultJson.created).toBe(3);
      expect(defaultJson.concepts).toEqual(["agents-md", "claude-md", "cursor-rules/style"]);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("imports --from github from local JSON fixture with --state and never leaks tokens", async () => {
    const base = await makeTempDir("loredesk-cli-gh-");
    const jsonPath = join(base, "issues.json");
    const dbPath = join(base, "lore.db");
    const loredeskToken = "ld_secret_loredesk_token_should_never_leak";
    const ghToken = "ghp_secret_github_token_should_never_leak";

    await writeFile(
      jsonPath,
      JSON.stringify([
        {
          number: 1,
          title: "Open Bug",
          body: "Fix the bug.",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/1",
          labels: [{ name: "bug" }],
        },
        {
          number: 2,
          title: "Closed Issue",
          body: "Already fixed in #1.",
          state: "closed",
          html_url: "https://github.com/acme/demo/issues/2",
          labels: [{ name: "done" }],
        },
      ]),
    );

    const res = await captureCli(
      [
        "import",
        jsonPath,
        "--from",
        "github",
        "--state",
        "open",
        "--github-token",
        ghToken,
        "--json",
        "--db",
        dbPath,
      ],
      {
        env: {
          ...process.env,
          LOREDESK_TOKEN: loredeskToken,
        },
      },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain(loredeskToken);
    expect(res.stdout).not.toContain(ghToken);
    expect(res.stderr).not.toContain(loredeskToken);
    expect(res.stderr).not.toContain(ghToken);

    const parsed = JSON.parse(res.stdout) as { concepts: string[]; created: number };
    expect(parsed.created).toBe(1);
    expect(parsed.concepts).toEqual(["github/acme/demo/issue-1"]);

    // Verify stored concept contains zero tokens.
    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: ["github/acme/demo/issue-1"] });
      const serialized = JSON.stringify(read.concepts);
      expect(serialized).not.toContain(loredeskToken);
      expect(serialized).not.toContain(ghToken);
    } finally {
      await desk.close();
    }

    // Verify LOREDESK_TOKEN in env does NOT populate explicitToken or githubToken.
    const parsedFromEnv = parseCliArgs(["import", "acme/demo", "--from", "github"], {
      LOREDESK_TOKEN: loredeskToken,
    });
    expect(parsedFromEnv.config.token).toBe(loredeskToken);
    expect(parsedFromEnv.flags.explicitToken).toBeUndefined();
    expect(parsedFromEnv.flags.githubToken).toBeUndefined();

    // Invalid --state is rejected cleanly.
    const badState = await captureCli([
      "import",
      jsonPath,
      "--from",
      "github",
      "--state",
      "invalid",
      "--db",
      dbPath,
    ]);
    expect(badState.code).toBe(1);
    expect(badState.stderr).toContain("Invalid --state value");
  });

  it("never forwards CLI --token (Loredesk bearer) to GitHub API requests", async () => {
    const base = await makeTempDir("loredesk-cli-gh-token-");
    const dbPath = join(base, "lore.db");
    const loredeskToken = "ld_secret_bearer_token_must_never_reach_github";
    const ghToken = "ghp_explicit_github_token_1234567890";

    const recordedHeaders: Headers[] = [];
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      recordedHeaders.push(new Headers(init?.headers));
      return new Response(
        JSON.stringify([
          {
            number: 7,
            title: "Public Issue",
            body: "No Loredesk token allowed.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/7",
            labels: [{ name: "security" }],
          },
        ]),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    const prevGithubToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const envWithoutGithubToken: Record<string, string | undefined> = { ...process.env };
    delete envWithoutGithubToken.GITHUB_TOKEN;

    try {
      // 1. Passing --token ld_secret... with GITHUB_TOKEN unset sends NO Authorization header at all.
      const res = await captureCli(
        [
          "import",
          "acme/demo",
          "--from",
          "github",
          "--token",
          loredeskToken,
          "--json",
          "--db",
          dbPath,
        ],
        {
          env: envWithoutGithubToken,
          fetch: mockFetch,
        },
      );

      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain(loredeskToken);
      expect(res.stderr).not.toContain(loredeskToken);
      expect(recordedHeaders.length).toBeGreaterThan(0);
      for (const headers of recordedHeaders) {
        const auth = headers.get("authorization");
        expect(auth).toBeNull();
        expect(auth ?? "").not.toContain("ld_");
      }

      // 2. Passing --github-token alongside --token forwards ONLY --github-token.
      recordedHeaders.length = 0;
      const resWithGhToken = await captureCli(
        [
          "import",
          "acme/demo",
          "--from",
          "github",
          "--token",
          loredeskToken,
          "--github-token",
          ghToken,
          "--json",
          "--db",
          dbPath,
        ],
        {
          env: envWithoutGithubToken,
          fetch: mockFetch,
        },
      );

      expect(resWithGhToken.code).toBe(0);
      expect(recordedHeaders.length).toBeGreaterThan(0);
      for (const headers of recordedHeaders) {
        const auth = headers.get("authorization");
        expect(auth).toBe(`Bearer ${ghToken}`);
        expect(auth).not.toContain("ld_");
      }
    } finally {
      if (prevGithubToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = prevGithubToken;
      }
    }
  });
});
