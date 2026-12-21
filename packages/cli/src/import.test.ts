import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

describe("loredesk CLI zero-flag import auto-detection, idempotency, and security", () => {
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

  it("imports single CLAUDE.md and AGENTS.md files without --from", async () => {
    const base = await makeTempDir("loredesk-zero-agents-");
    const dbPath = join(base, "lore.db");
    const claudeFile = join(base, "CLAUDE.md");
    const agentsFile = join(base, "AGENTS.md");
    await writeFile(claudeFile, "# Claude Guidelines\n\nAlways run checks.\n");
    await writeFile(agentsFile, "# Agent Rules\n\nKeep adapters thin.\n");

    const res1 = await captureCli(["import", claudeFile, "--db", dbPath, "--json"]);
    expect(res1.code).toBe(0);
    const json1 = JSON.parse(res1.stdout) as { concepts: string[]; created: number };
    expect(json1.created).toBe(1);
    expect(json1.concepts).toEqual(["claude-md"]);

    const res2 = await captureCli(["import", agentsFile, "--db", dbPath, "--json"]);
    expect(res2.code).toBe(0);
    const json2 = JSON.parse(res2.stdout) as { concepts: string[]; created: number };
    expect(json2.created).toBe(1);
    expect(json2.concepts).toEqual(["agents-md"]);

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: ["claude-md", "agents-md"] });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("claude-md")?.type).toBe("Guideline");
      expect(byId.get("claude-md")?.tags).toContain("agent-instructions");
      expect(byId.get("agents-md")?.type).toBe("Guideline");
      expect(byId.get("agents-md")?.tags).toContain("agents");
    } finally {
      await desk.close();
    }
  });

  it("imports single regular .md files (with and without frontmatter) without --from", async () => {
    const base = await makeTempDir("loredesk-zero-single-md-");
    const dbPath = join(base, "lore.db");
    const plainFile = join(base, "Quick Note.md");
    const fmFile = join(base, "Architecture Note.md");
    await writeFile(plainFile, "# Quick Note\n\nPlain markdown body.\n");
    await writeFile(
      fmFile,
      "---\ntype: Decision\ntitle: Core Architecture\ntags: [arch, core]\nowner: platform\n---\nDecision details.\n",
    );

    const res1 = await captureCli(["import", plainFile, "--db", dbPath, "--json"]);
    expect(res1.code).toBe(0);
    expect(JSON.parse(res1.stdout)).toMatchObject({
      concepts: ["quick-note"],
      created: 1,
    });

    const res2 = await captureCli(["import", fmFile, "--db", dbPath, "--json"]);
    expect(res2.code).toBe(0);
    expect(JSON.parse(res2.stdout)).toMatchObject({
      concepts: ["architecture-note"],
      created: 1,
    });

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: ["quick-note", "architecture-note"] });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("quick-note")?.title).toBe("Quick Note");
      expect(byId.get("quick-note")?.body).toContain("Plain markdown body.");
      expect(byId.get("architecture-note")?.type).toBe("Decision");
      expect(byId.get("architecture-note")?.title).toBe("Core Architecture");
      expect(byId.get("architecture-note")?.tags).toEqual(["arch", "core"]);
      expect(byId.get("architecture-note")?.extra).toMatchObject({ owner: "platform" });
    } finally {
      await desk.close();
    }
  });

  it("imports nested Markdown directories with relative links, %20 spaces, and untouched external/code links", async () => {
    const base = await makeTempDir("loredesk-zero-md-dir-");
    const docsDir = join(base, "docs");
    const dbPath = join(base, "lore.db");
    await mkdir(join(docsDir, "Guides"), { recursive: true });
    await writeFile(
      join(docsDir, "Overview.md"),
      [
        "# Overview",
        "",
        "Read [Setup Guide](Guides/Setup%20Guide.md) and [External](https://example.com/docs).",
        "",
        "Inline code stays raw: `[not a link](Guides/Setup%20Guide.md)`.",
        "",
        "```md",
        "[fenced link](Guides/Setup%20Guide.md)",
        "```",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(docsDir, "Guides", "Setup Guide.md"),
      "# Setup Guide\n\nBack to [Overview](../Overview.md).\n",
    );

    const res = await captureCli(["import", docsDir, "--db", dbPath, "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      concepts: string[];
      created: number;
      warnings: { code: string }[];
    };
    expect(parsed.created).toBe(2);
    expect(parsed.concepts).toEqual(["guides/setup-guide", "overview"]);
    expect(parsed.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: ["overview", "guides/setup-guide"] });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      const overview = byId.get("overview");
      expect(overview?.links).toEqual(["guides/setup-guide"]);
      expect(overview?.body).toContain("[External](https://example.com/docs)");
      expect(overview?.body).toContain("`[not a link](Guides/Setup%20Guide.md)`");
      expect(overview?.body).toContain("[fenced link](Guides/Setup%20Guide.md)");
      expect(byId.get("guides/setup-guide")?.links).toEqual(["overview"]);
    } finally {
      await desk.close();
    }
  });

  it("auto-detects and imports unpacked Notion exports with space, underscore, and hyphen 32-hex IDs", async () => {
    const base = await makeTempDir("loredesk-zero-notion-");
    const notionDir = join(base, "notion-export");
    const dbPath = join(base, "lore.db");
    const id1 = "0123456789abcdef0123456789abcdef";
    const id2 = "11111111111111111111111111111111";
    const id3 = "22222222222222222222222222222222";
    const id4 = "33333333333333333333333333333333";

    await mkdir(join(notionDir, `Team_Wiki_${id2}`), { recursive: true });
    await writeFile(
      join(notionDir, `Engineering Handbook ${id1}.md`),
      [
        "# Engineering Handbook",
        "",
        `See [Setup Guide](Team_Wiki_${id2}/Setup_Guide_${id3}.md) and [Deploy](Team_Wiki_${id2}/deploy-runbook-${id4}.md).`,
        "",
      ].join("\n"),
    );
    await writeFile(
      join(notionDir, `Team_Wiki_${id2}`, `Setup_Guide_${id3}.md`),
      `# Setup Guide\n\nBack to [Handbook](../Engineering%20Handbook%20${id1}.md).\n`,
    );
    await writeFile(
      join(notionDir, `Team_Wiki_${id2}`, `deploy-runbook-${id4}.md`),
      `# Deploy Runbook\n\nFollow [Setup](Setup_Guide_${id3}.md).\n`,
    );

    const res = await captureCli(["import", notionDir, "--db", dbPath, "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      concepts: string[];
      created: number;
      warnings: { code: string }[];
    };
    expect(parsed.created).toBe(3);
    expect(parsed.concepts).toEqual([
      "engineering-handbook",
      "team_wiki/deploy-runbook",
      "team_wiki/setup_guide",
    ]);
    expect(parsed.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: parsed.concepts });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("engineering-handbook")?.links).toEqual([
        "team_wiki/setup_guide",
        "team_wiki/deploy-runbook",
      ]);
      expect(byId.get("team_wiki/setup_guide")?.links).toEqual(["engineering-handbook"]);
      expect(byId.get("team_wiki/deploy-runbook")?.links).toEqual(["team_wiki/setup_guide"]);
    } finally {
      await desk.close();
    }
  });

  it("supports --dry-run (zero DB writes) and idempotent zero-flag re-runs with version bumps only on changes", async () => {
    const base = await makeTempDir("loredesk-zero-idempotent-");
    const docsDir = join(base, "docs");
    const dbPath = join(base, "lore.db");
    await mkdir(docsDir);
    await writeFile(join(docsDir, "Alpha.md"), "# Alpha\n\nOriginal alpha.\n");
    await writeFile(join(docsDir, "Beta.md"), "# Beta\n\nOriginal beta.\n");
    await writeFile(join(docsDir, "logo.png"), "PNG");

    // 1. Dry-run text + JSON verify 0 DB writes and accurate create/update/unchanged/skip counts
    const dryText = await captureCli(["import", docsDir, "--dry-run", "--db", dbPath]);
    expect(dryText.code).toBe(0);
    expect(dryText.stdout).toContain("2 create, 0 update, 0 unchanged, 1 skip");
    expect(dryText.stdout).toContain("(dry run — no changes written)");

    const dryJson = await captureCli(["import", docsDir, "--dry-run", "--json", "--db", dbPath]);
    expect(dryJson.code).toBe(0);
    expect(JSON.parse(dryJson.stdout)).toMatchObject({
      dry_run: true,
      created: 2,
      updated: 0,
      unchanged: 0,
      skipped_sources: [{ path: "logo.png", reason: "attachment (binary files are not imported)" }],
    });

    const deskBefore = await openDesk({ path: dbPath });
    try {
      expect(await deskBefore.storage.all("SELECT id FROM concepts")).toEqual([]);
      expect(await deskBefore.storage.all("SELECT id FROM changes")).toEqual([]);
    } finally {
      await deskBefore.close();
    }

    // 2. First real import
    const first = await captureCli(["import", docsDir, "--db", dbPath]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("2 created, 0 updated, 0 unchanged, 0 skipped");

    // 3. Second real import without --on-existing: strictly idempotent
    const secondJson = await captureCli(["import", docsDir, "--db", dbPath, "--json"]);
    expect(secondJson.code).toBe(0);
    const parsedSecond = JSON.parse(secondJson.stdout) as {
      created: number;
      updated: number;
      unchanged: number;
      change?: string;
    };
    expect(parsedSecond.created).toBe(0);
    expect(parsedSecond.updated).toBe(0);
    expect(parsedSecond.unchanged).toBe(2);
    expect(parsedSecond.change).toBeUndefined();

    // 4. Modify one file, dry-run shows 0 create, 1 update, 1 unchanged, 1 skip
    await writeFile(join(docsDir, "Alpha.md"), "# Alpha\n\nUpdated alpha content.\n");
    const dryUpdate = await captureCli(["import", docsDir, "--dry-run", "--db", dbPath]);
    expect(dryUpdate.code).toBe(0);
    expect(dryUpdate.stdout).toContain("0 create, 1 update, 1 unchanged, 1 skip");

    // 5. Real re-run updates only the modified file and increments version cleanly to 2
    const third = await captureCli(["import", docsDir, "--db", dbPath, "--json"]);
    expect(third.code).toBe(0);
    const parsedThird = JSON.parse(third.stdout) as {
      created: number;
      updated: number;
      unchanged: number;
      change?: string;
    };
    expect(parsedThird.created).toBe(0);
    expect(parsedThird.updated).toBe(1);
    expect(parsedThird.unchanged).toBe(1);
    expect(parsedThird.change).toBe("c-2");

    const deskAfter = await openDesk({ path: dbPath });
    try {
      const read = await deskAfter.changes.read({ ids: ["alpha", "beta"] });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("alpha")?.version).toBe(2);
      expect(byId.get("alpha")?.body).toContain("Updated alpha content.");
      expect(byId.get("beta")?.version).toBe(1);
    } finally {
      await deskAfter.close();
    }
  });

  it("enforces security boundaries: root symlink rejection, nested symlink skipping, .. link containment, malformed YAML, and empty files", async () => {
    const base = await makeTempDir("loredesk-zero-sec-");
    const outsideDir = join(base, "outside");
    const docsDir = join(base, "docs");
    const rootLink = join(base, "docs-symlink");
    const dbPath = join(base, "lore.db");
    await mkdir(outsideDir);
    await mkdir(docsDir);

    const secretMarker = "TOP_SECRET_OUTSIDE_CONTENT_NEVER_IMPORT";
    await writeFile(join(outsideDir, "secret.md"), `# Secret\n\n${secretMarker}\n`);
    await symlink(docsDir, rootLink);

    // 1. Symlink root path rejected with exit code 1
    const symRoot = await captureCli(["import", rootLink, "--db", dbPath]);
    expect(symRoot.code).toBe(1);
    expect(symRoot.stderr.toLowerCase()).toContain("symlink");

    // 2. Symlink inside source dir pointing outside is skipped (secret never imported)
    await symlink(join(outsideDir, "secret.md"), join(docsDir, "leaked.md"));
    // 3. `..` path traversal in relative link never escapes source root
    await writeFile(
      join(docsDir, "Traversal.md"),
      "# Traversal\n\nTry [escape](../../outside/secret.md) and [ok](Empty.md).\n",
    );
    // 4. Malformed YAML frontmatter + empty file handled safely without crashing or code execution
    await writeFile(
      join(docsDir, "Malformed.md"),
      "---\ntitle: [unclosed: yaml: {:\n---\nBody with <script>globalThis.__importPwn = 1</script>.\n",
    );
    await writeFile(join(docsDir, "Empty.md"), "");

    const res = await captureCli(["import", docsDir, "--db", dbPath, "--json"]);
    expect(res.code).toBe(0);
    expect((globalThis as Record<string, unknown>).__importPwn).toBeUndefined();

    const parsed = JSON.parse(res.stdout) as {
      concepts: string[];
      skipped_sources: { path: string; reason: string }[];
      warnings: { code: string; path: string }[];
    };
    expect(parsed.concepts).toEqual(["empty", "malformed", "traversal"]);
    expect(parsed.skipped_sources).toEqual([{ path: "leaked.md", reason: "symlink not followed" }]);
    expect(parsed.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "INVALID_FRONTMATTER", path: "Malformed.md" }),
      ]),
    );

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: parsed.concepts });
      const serialized = JSON.stringify(read.concepts);
      expect(serialized).not.toContain(secretMarker);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("malformed")?.body).not.toContain("<script");
      expect(byId.get("traversal")?.body).not.toContain("../../");
      expect(byId.get("traversal")?.links).toContain("empty");
      expect(byId.get("empty")?.title).toBe("Empty");
    } finally {
      await desk.close();
    }
  });
});
