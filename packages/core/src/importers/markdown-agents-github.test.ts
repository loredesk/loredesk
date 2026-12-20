import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isLoredeskError } from "../errors.js";
import { createTestDesk } from "../testing.js";
import {
  type GitHubIssueRecord,
  importFrom,
  parseGitHubRepoRef,
  redactSecrets,
  sha256Prefixed,
} from "./index.js";

const ACTOR = "human:patryk";
const FIXTURES_DIR = resolve(import.meta.dirname, "../../../../fixtures/importers");

describe("Markdown, agents-md, Obsidian provenance, GitHub issues & dry-run importers", () => {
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

  describe("markdown folder & file importer", () => {
    it("imports nested folders, frontmatter, H1 fallback, wikilinks + relative links, broken links, provenance, idempotency, prefix, and dry-run", async () => {
      const root = await makeTempDir("loredesk-md-");
      await mkdir(join(root, "guides"), { recursive: true });
      await mkdir(join(root, ".git"), { recursive: true });
      await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
      await mkdir(join(root, "assets"), { recursive: true });

      await writeFile(join(root, ".git", "HEAD.md"), "# Ignored Git\n");
      await writeFile(join(root, "node_modules", "pkg", "README.md"), "# Ignored Dep\n");
      await writeFile(join(root, "assets", "chart.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

      await writeFile(
        join(root, "Intro.md"),
        [
          "---",
          "type: Overview",
          "tags: [docs, intro]",
          "aliases: [Home Page]",
          "owner: docs-team",
          "---",
          "# Welcome Heading",
          "",
          "Read [[API Guide|the API]] and [Setup](./guides/Setup.markdown#install).",
          "Also see [[Missing Topic]] and [Ghost](./missing-doc.md).",
          "Embed: ![[chart.png]]",
          "<script>alert(1)</script>[bad](javascript:alert(1))",
        ].join("\n"),
      );

      await writeFile(
        join(root, "guides", "API Guide.md"),
        [
          "# REST API Guide",
          "",
          "Back to [[Home Page]] or [Intro](../Intro.md).",
          "Inline code stays: `[[NotALink]]`.",
        ].join("\n"),
      );

      await writeFile(
        join(root, "guides", "Setup.markdown"),
        "Plain body without H1 or frontmatter.\n",
      );

      const desk = await createTestDesk();

      // 1. Dry-run writes 0 DB rows and returns accurate samples + warnings.
      const dry = await importFrom(desk.changes, ACTOR, {
        source: "markdown",
        path: root,
        prefix: "docs/imported",
        dryRun: true,
        importedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(dry.dry_run).toBe(true);
      expect(dry.change).toBeUndefined();
      expect(dry.created).toBe(3);
      expect(dry.updated).toBe(0);
      expect(dry.unchanged).toBe(0);
      expect(dry.concepts).toEqual([
        "docs/imported/guides/api-guide",
        "docs/imported/guides/setup",
        "docs/imported/intro",
      ]);
      expect(dry.samples).toEqual({
        create: [
          "docs/imported/guides/api-guide",
          "docs/imported/guides/setup",
          "docs/imported/intro",
        ],
        update: [],
        skip: ["assets/chart.png"],
      });
      expect(dry.warnings.filter((w) => w.code === "BROKEN_LINK").map((w) => w.target)).toEqual([
        "docs/imported/missing-topic",
        "docs/imported/missing-doc",
      ]);

      // Verify zero DB rows written under dry-run.
      expect(await desk.storage.all("SELECT id FROM concepts")).toEqual([]);
      expect(await desk.storage.all("SELECT id FROM changes")).toEqual([]);
      expect(await desk.storage.all("SELECT id FROM actors")).toEqual([]);

      // 2. Real import with --prefix.
      const first = await importFrom(desk.changes, ACTOR, {
        source: "markdown",
        path: root,
        prefix: "docs/imported",
        importedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(first.dry_run).toBeUndefined();
      expect(first.samples).toBeUndefined();
      expect(first.change).toBe("c-1");
      expect(first.created).toBe(3);
      expect(first.updated).toBe(0);
      expect(first.unchanged).toBe(0);
      expect(first.skipped_sources).toEqual([
        { path: "assets/chart.png", reason: "attachment (binary files are not imported)" },
      ]);
      expect(first.warnings.filter((w) => w.code === "BROKEN_LINK").map((w) => w.target)).toEqual([
        "docs/imported/missing-topic",
        "docs/imported/missing-doc",
      ]);

      const read = await desk.changes.read({ ids: first.concepts });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      const intro = byId.get("docs/imported/intro");
      expect(intro?.type).toBe("Overview");
      expect(intro?.title).toBe("Welcome Heading");
      expect(intro?.tags).toEqual(["docs", "intro"]);
      expect(intro?.body).not.toContain("# Welcome Heading");
      expect(intro?.body).not.toContain("<script>");
      expect(intro?.body).not.toContain("javascript:");
      expect(intro?.body).toContain("[attachment: chart.png]");
      expect(intro?.links).toEqual([
        "docs/imported/guides/api-guide",
        "docs/imported/guides/setup",
        "docs/imported/missing-topic",
        "docs/imported/missing-doc",
      ]);
      expect(intro?.extra.owner).toBe("docs-team");
      expect(intro?.extra.provenance).toEqual({
        source: "markdown",
        source_key: "markdown:Intro.md",
        source_path: "Intro.md",
        imported_at: "2026-01-01T00:00:00.000Z",
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });

      const apiGuide = byId.get("docs/imported/guides/api-guide");
      expect(apiGuide?.title).toBe("REST API Guide");
      expect(apiGuide?.links).toEqual(["docs/imported/intro"]);

      const setup = byId.get("docs/imported/guides/setup");
      expect(setup?.title).toBe("Setup");

      // 3. Idempotent 2nd run with a DIFFERENT importedAt timestamp -> 0 creates, 0 updates, no change row!
      const second = await importFrom(desk.changes, ACTOR, {
        source: "markdown",
        path: root,
        prefix: "docs/imported",
        importedAt: "2026-02-02T12:00:00.000Z",
      });
      expect(second.change).toBeUndefined();
      expect(second.created).toBe(0);
      expect(second.updated).toBe(0);
      expect(second.unchanged).toBe(3);

      // Existing imported_at was preserved on unchanged concepts.
      const introAfterSecond = (await desk.changes.read({ ids: ["docs/imported/intro"] }))
        .concepts[0];
      expect(
        (introAfterSecond?.extra.provenance as { imported_at?: string } | undefined)?.imported_at,
      ).toBe("2026-01-01T00:00:00.000Z");

      // 4. Editing 1 file causes exactly 1 update (and updates imported_at on that concept only).
      await writeFile(
        join(root, "guides", "Setup.markdown"),
        "# Updated Setup\n\nNew instructions.\n",
      );
      const dryAfterEdit = await importFrom(desk.changes, ACTOR, {
        source: "markdown",
        path: root,
        prefix: "docs/imported",
        dryRun: true,
        importedAt: "2026-03-03T15:00:00.000Z",
      });
      expect(dryAfterEdit.created).toBe(0);
      expect(dryAfterEdit.updated).toBe(1);
      expect(dryAfterEdit.unchanged).toBe(2);
      expect(dryAfterEdit.samples?.update).toEqual(["docs/imported/guides/setup"]);

      const third = await importFrom(desk.changes, ACTOR, {
        source: "markdown",
        path: root,
        prefix: "docs/imported",
        importedAt: "2026-03-03T15:00:00.000Z",
      });
      expect(third.change).toBe("c-2");
      expect(third.created).toBe(0);
      expect(third.updated).toBe(1);
      expect(third.unchanged).toBe(2);

      const setupUpdated = (await desk.changes.read({ ids: ["docs/imported/guides/setup"] }))
        .concepts[0];
      expect(setupUpdated?.title).toBe("Updated Setup");
      expect(
        (setupUpdated?.extra.provenance as { imported_at?: string } | undefined)?.imported_at,
      ).toBe("2026-03-03T15:00:00.000Z");
    });

    it("supports importing a single .md file directly", async () => {
      const root = await makeTempDir("loredesk-single-md-");
      const filePath = join(root, "Runbook.md");
      await writeFile(filePath, "# Incident Runbook\n\nFollow the checklist.\n");

      const desk = await createTestDesk();
      const res = await importFrom(desk.changes, ACTOR, {
        source: "markdown",
        path: filePath,
      });
      expect(res.created).toBe(1);
      expect(res.concepts).toEqual(["runbook"]);
      const concept = (await desk.changes.read({ ids: ["runbook"] })).concepts[0];
      expect(concept?.title).toBe("Incident Runbook");
      expect(concept?.body).toContain("Follow the checklist.");
    });
  });

  describe("agents-md importer", () => {
    it("scans CLAUDE.md, AGENTS.md, README.md, .cursor/rules/*.mdc, .cursorrules, and .github/copilot-instructions.md with provenance, idempotency, prefix, and dry-run", async () => {
      const repoDir = await makeTempDir("loredesk-agents-md-");
      await mkdir(join(repoDir, "packages", "app"), { recursive: true });
      await mkdir(join(repoDir, ".cursor", "rules", "nested"), { recursive: true });
      await mkdir(join(repoDir, ".github"), { recursive: true });
      await mkdir(join(repoDir, "node_modules", "dep"), { recursive: true });
      await mkdir(join(repoDir, "dist"), { recursive: true });

      // Must NOT be read:
      await writeFile(join(repoDir, ".env"), "SECRET_KEY=super_secret_value\n");
      await writeFile(join(repoDir, ".env.local"), "GITHUB_TOKEN=ghp_1234567890abcdef\n");
      await writeFile(join(repoDir, "node_modules", "dep", "README.md"), "# Dep\n");
      await writeFile(join(repoDir, "dist", "AGENTS.md"), "# Built\n");

      // Should be scanned:
      await writeFile(join(repoDir, "CLAUDE.md"), "# Claude Rules\n\nSee [Agents](./AGENTS.md).\n");
      await writeFile(
        join(repoDir, "AGENTS.md"),
        "---\ntags: [team-policy]\n---\n# Agent Guidelines\n\nFollow tests.\n",
      );
      await writeFile(join(repoDir, "README.md"), "# Project Overview\n\nWelcome.\n");
      await writeFile(
        join(repoDir, "packages", "app", "CLAUDE.md"),
        "# App Claude Notes\n\nLocal package rules.\n",
      );
      await writeFile(
        join(repoDir, ".cursor", "rules", "nested", "ts-style.mdc"),
        [
          "---",
          "description: TypeScript strict conventions",
          "globs: ['**/*.ts']",
          "alwaysApply: true",
          "---",
          "# TS Style",
          "",
          "Always use strict mode.",
        ].join("\n"),
      );
      await writeFile(join(repoDir, ".cursorrules"), "Prefer small pure functions.\n");
      await writeFile(
        join(repoDir, ".github", "copilot-instructions.md"),
        "# Copilot Guide\n\nKeep PRs focused.\n",
      );

      const desk = await createTestDesk();

      // Dry-run first
      const dry = await importFrom(desk.changes, ACTOR, {
        source: "agents-md",
        path: repoDir,
        prefix: "repo",
        dryRun: true,
      });
      expect(dry.dry_run).toBe(true);
      expect(dry.created).toBe(7);
      expect(await desk.storage.all("SELECT id FROM concepts")).toEqual([]);

      // Real import
      const res = await importFrom(desk.changes, ACTOR, {
        source: "agents-md",
        path: repoDir,
        prefix: "repo",
        importedAt: "2026-04-01T00:00:00.000Z",
      });
      expect(res.change).toBe("c-1");
      expect(res.created).toBe(7);
      expect(res.concepts).toEqual([
        "repo/agents-md",
        "repo/claude-md",
        "repo/copilot-instructions",
        "repo/cursor-rules/cursorrules",
        "repo/cursor-rules/nested/ts-style",
        "repo/packages/app/claude-md",
        "repo/readme",
      ]);

      const read = await desk.changes.read({ ids: res.concepts });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      expect(byId.get("repo/claude-md")?.type).toBe("Guideline");
      expect(byId.get("repo/claude-md")?.tags).toEqual(["agent-instructions", "claude"]);
      expect(byId.get("repo/claude-md")?.links).toEqual(["repo/agents-md"]);

      expect(byId.get("repo/agents-md")?.type).toBe("Guideline");
      expect(byId.get("repo/agents-md")?.tags).toEqual([
        "agent-instructions",
        "agents",
        "team-policy",
      ]);

      expect(byId.get("repo/readme")?.type).toBe("Concept");
      expect(byId.get("repo/readme")?.tags).toEqual(["readme"]);

      const mdc = byId.get("repo/cursor-rules/nested/ts-style");
      expect(mdc?.type).toBe("Guideline");
      expect(mdc?.description).toBe("TypeScript strict conventions");
      expect(mdc?.tags).toEqual(["agent-instructions", "cursor-rules"]);
      expect(mdc?.extra.globs).toEqual(["**/*.ts"]);
      expect(mdc?.extra.alwaysApply).toBe(true);
      expect(mdc?.extra.provenance).toEqual({
        source: "agents-md",
        source_key: "agents-md:.cursor/rules/nested/ts-style.mdc",
        source_path: ".cursor/rules/nested/ts-style.mdc",
        imported_at: "2026-04-01T00:00:00.000Z",
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });

      expect(byId.get("repo/cursor-rules/cursorrules")?.tags).toEqual([
        "agent-instructions",
        "cursor-rules",
      ]);
      expect(byId.get("repo/copilot-instructions")?.tags).toEqual([
        "agent-instructions",
        "copilot",
      ]);

      // Ensure .env secrets were never read or stored.
      const allBodies = read.concepts.map((c) => c.body).join("\n");
      expect(allBodies).not.toContain("super_secret_value");
      expect(allBodies).not.toContain("ghp_1234567890abcdef");

      // Idempotent 2nd run with later importedAt -> 0 updates, no change row.
      const second = await importFrom(desk.changes, ACTOR, {
        source: "agents-md",
        path: repoDir,
        prefix: "repo",
        importedAt: "2026-05-01T00:00:00.000Z",
      });
      expect(second.change).toBeUndefined();
      expect(second.created).toBe(0);
      expect(second.updated).toBe(0);
      expect(second.unchanged).toBe(7);

      // Re-importing with a different prefix reuses existing concepts by provenance source_key (no duplicates).
      const reimportDifferentPrefix = await importFrom(desk.changes, ACTOR, {
        source: "agents-md",
        path: repoDir,
        prefix: "other-prefix",
        importedAt: "2026-06-01T00:00:00.000Z",
      });
      expect(reimportDifferentPrefix.created).toBe(0);
      expect(reimportDifferentPrefix.updated).toBe(0);
      expect(reimportDifferentPrefix.unchanged).toBe(7);
      expect((await desk.storage.all("SELECT id FROM concepts")).length).toBe(7);
    });
  });

  describe("Obsidian provenance & dry-run", () => {
    it("supports dry-run, provenance metadata, and idempotent re-import across different timestamps", async () => {
      const desk = await createTestDesk();
      const vaultDir = resolve(FIXTURES_DIR, "obsidian-vault");

      const dry = await importFrom(desk.changes, ACTOR, {
        source: "obsidian",
        path: vaultDir,
        dryRun: true,
        importedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(dry.dry_run).toBe(true);
      expect(dry.created).toBe(4);
      expect(dry.samples?.create).toEqual([
        "architecture",
        "guides/api-guide",
        "projects/roadmap",
        "welcome",
      ]);
      expect(await desk.storage.all("SELECT id FROM concepts")).toEqual([]);

      const first = await importFrom(desk.changes, ACTOR, {
        source: "obsidian",
        path: vaultDir,
        importedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(first.created).toBe(4);
      const welcome = (await desk.changes.read({ ids: ["welcome"] })).concepts[0];
      expect(welcome?.extra.provenance).toEqual({
        source: "obsidian",
        source_key: "obsidian:Welcome.md",
        source_path: "Welcome.md",
        imported_at: "2026-01-01T00:00:00.000Z",
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });

      const second = await importFrom(desk.changes, ACTOR, {
        source: "obsidian",
        path: vaultDir,
        importedAt: "2026-09-09T09:09:09.000Z",
      });
      expect(second.change).toBeUndefined();
      expect(second.created).toBe(0);
      expect(second.updated).toBe(0);
      expect(second.unchanged).toBe(4);
    });
  });

  describe("GitHub issues importer", () => {
    function makeMockIssue(
      num: number,
      overrides: Partial<GitHubIssueRecord> = {},
    ): GitHubIssueRecord {
      return {
        number: num,
        title: `Issue number ${num}`,
        body:
          num === 2
            ? "Relates to #1 and https://example.com/#1 and `#1`."
            : `Details for issue ${num}.`,
        state: num % 3 === 0 ? "closed" : "open",
        html_url: `https://github.com/acme/widgets/issues/${num}`,
        labels:
          num % 2 === 0 ? [{ name: "bug" }, { name: "priority/high" }] : [{ name: "enhancement" }],
        user: { login: "octocat" },
        assignees: [{ login: "maintainer" }],
        milestone: { title: "v1.0" },
        created_at: "2026-01-10T10:00:00Z",
        updated_at: "2026-01-11T10:00:00Z",
        closed_at: num % 3 === 0 ? "2026-01-12T10:00:00Z" : null,
        ...overrides,
      };
    }

    it("imports 125 paginated issues across 2 pages, filters PRs, maps tasks/labels/refs/cross-links, and stays idempotent", async () => {
      const desk = await createTestDesk();

      // Page 1: 95 real issues + 5 PRs (total 100 items on page 1)
      const page1Items: GitHubIssueRecord[] = [];
      for (let i = 1; i <= 95; i++) page1Items.push(makeMockIssue(i));
      for (let i = 1001; i <= 1005; i++) {
        page1Items.push(
          makeMockIssue(i, {
            title: `PR ${i}`,
            pull_request: { url: `https://api.github.com/repos/acme/widgets/pulls/${i}` },
          }),
        );
      }
      // Page 2: 30 real issues (total 125 real issues)
      const page2Items: GitHubIssueRecord[] = [];
      for (let i = 96; i <= 125; i++) page2Items.push(makeMockIssue(i));

      const seenUrls: string[] = [];
      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        seenUrls.push(url);
        const pageParam = new URL(url).searchParams.get("page");
        if (pageParam === "1") {
          return new Response(JSON.stringify(page1Items), {
            status: 200,
            headers: {
              "content-type": "application/json",
              link: '<https://api.github.com/repos/acme/widgets/issues?state=all&per_page=100&page=2&sort=created&direction=asc>; rel="next"',
            },
          });
        }
        if (pageParam === "2") {
          return new Response(JSON.stringify(page2Items), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("[]", { status: 200 });
      };

      const first = await importFrom(desk.changes, ACTOR, {
        source: "github",
        path: "acme/widgets",
        importedAt: "2026-02-01T00:00:00.000Z",
        github: { fetch: mockFetch, useGhCli: false },
      });

      expect(seenUrls).toHaveLength(2);
      expect(first.change).toBe("c-1");
      expect(first.created).toBe(125);
      expect(first.updated).toBe(0);
      expect(first.unchanged).toBe(0);
      expect(first.concepts).toHaveLength(125);
      expect(first.concepts).not.toContain("github/acme/widgets/issue-1001");

      const sampleRead = await desk.changes.read({
        ids: [
          "github/acme/widgets/issue-1",
          "github/acme/widgets/issue-2",
          "github/acme/widgets/issue-3",
          "github/acme/widgets/issue-125",
        ],
      });
      const byId = new Map(sampleRead.concepts.map((c) => [c.id, c]));

      const issue1 = byId.get("github/acme/widgets/issue-1");
      expect(issue1?.type).toBe("Task");
      expect(issue1?.task?.state).toBe("open");
      expect(issue1?.tags).toEqual(["enhancement"]);
      expect(issue1?.resource).toBe("https://github.com/acme/widgets/issues/1");
      expect(issue1?.task?.refs).toEqual([
        {
          type: "github",
          url: "https://github.com/acme/widgets/issues/1",
          name: "acme/widgets#1",
        },
      ]);
      expect(issue1?.body).toContain("Source: [#1](https://github.com/acme/widgets/issues/1)");
      expect(issue1?.extra.provenance).toEqual({
        source: "github",
        source_key: "github:acme/widgets#1",
        source_url: "https://github.com/acme/widgets/issues/1",
        imported_at: "2026-02-01T00:00:00.000Z",
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });

      // Cross-reference #1 linked cleanly, while URL fragment and inline code stay untouched.
      const issue2 = byId.get("github/acme/widgets/issue-2");
      expect(issue2?.tags).toEqual(["bug", "priority/high"]);
      expect(issue2?.links).toEqual(["github/acme/widgets/issue-1"]);
      expect(issue2?.body).toContain("[#1](./issue-1.md)");
      expect(issue2?.body).toContain("https://example.com/#1");
      expect(issue2?.body).toContain("`#1`");

      // Closed issue -> task.state === "done"
      const issue3 = byId.get("github/acme/widgets/issue-3");
      expect(issue3?.task?.state).toBe("done");

      expect(byId.get("github/acme/widgets/issue-125")?.title).toBe("Issue number 125");

      // Idempotent 2nd run -> 0 updates, 0 creates, no change row.
      const second = await importFrom(desk.changes, ACTOR, {
        source: "github",
        path: "https://github.com/acme/widgets",
        importedAt: "2026-03-01T00:00:00.000Z",
        github: { fetch: mockFetch, useGhCli: false },
      });
      expect(second.change).toBeUndefined();
      expect(second.created).toBe(0);
      expect(second.updated).toBe(0);
      expect(second.unchanged).toBe(125);

      // Modify 1 issue -> exactly 1 update, no duplicate!
      page1Items[0] = makeMockIssue(1, {
        title: "Issue number 1 (edited)",
        state: "closed",
        closed_at: "2026-03-02T00:00:00Z",
      });
      const third = await importFrom(desk.changes, ACTOR, {
        source: "github",
        path: "github:acme/widgets",
        importedAt: "2026-03-02T00:00:00.000Z",
        github: { fetch: mockFetch, useGhCli: false },
      });
      expect(third.change).toBe("c-2");
      expect(third.created).toBe(0);
      expect(third.updated).toBe(1);
      expect(third.unchanged).toBe(124);
      const updated1 = (await desk.changes.read({ ids: ["github/acme/widgets/issue-1"] }))
        .concepts[0];
      expect(updated1?.title).toBe("Issue number 1 (edited)");
      expect(updated1?.task?.state).toBe("done");
    });

    it("supports state filter (open/closed/all) and concept mode", async () => {
      const desk = await createTestDesk();
      let capturedUrl = "";
      const mockFetch: typeof globalThis.fetch = async (input) => {
        capturedUrl = String(input);
        return new Response(JSON.stringify([makeMockIssue(7, { state: "open" })]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const res = await importFrom(desk.changes, ACTOR, {
        source: "github",
        path: "acme/widgets",
        github: { state: "open", mode: "concept", fetch: mockFetch, useGhCli: false },
      });
      expect(capturedUrl).toContain("state=open");
      expect(res.concepts).toEqual(["github/acme/widgets/issue-7"]);
      const concept = (await desk.changes.read({ ids: ["github/acme/widgets/issue-7"] }))
        .concepts[0];
      expect(concept?.type).toBe("Concept");
      expect(concept?.task).toBeUndefined();
    });

    it("handles HTTP 403/429 rate limits clearly and never leaks secret tokens in errors or stored data", async () => {
      const desk = await createTestDesk();
      const secretToken = "ghp_SUPERSECRETTOKENVALUE1234567890";

      const rateLimitFetch: typeof globalThis.fetch = async (_input, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        expect(auth).toBe(`Bearer ${secretToken}`);
        return new Response(
          JSON.stringify({
            message: `API rate limit exceeded for token ${secretToken} (Bearer ${secretToken})`,
          }),
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "1800000000",
            },
          },
        );
      };

      let caught: unknown;
      try {
        await importFrom(desk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          github: { token: secretToken, fetch: rateLimitFetch, useGhCli: false },
        });
      } catch (err) {
        caught = err;
      }

      expect(isLoredeskError(caught) ? caught.code : undefined).toBe("RATE_LIMITED");
      const message = (caught as Error).message;
      expect(message).toContain("rate limit");
      expect(message).toContain("2027-01-15T08:00:00.000Z");
      expect(message).not.toContain(secretToken);

      // Also verify 429 with Retry-After and dry-run never leaks tokens.
      const retryAfterFetch: typeof globalThis.fetch = async () =>
        new Response("Too many requests", {
          status: 429,
          headers: { "retry-after": "60" },
        });
      let caught429: unknown;
      try {
        await importFrom(desk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          dryRun: true,
          github: { token: secretToken, fetch: retryAfterFetch, useGhCli: false },
        });
      } catch (err) {
        caught429 = err;
      }
      expect(isLoredeskError(caught429) ? caught429.code : undefined).toBe("RATE_LIMITED");
      expect((caught429 as Error).message).toContain("Retry after 60s");
      expect((caught429 as Error).message).not.toContain(secretToken);

      // Verify redactSecrets helper directly across all supported patterns.
      const redacted = redactSecrets(
        "ghp_abc123 github_pat_xyz987 gho_111 ghu_222 ghs_333 ld_token_abc Bearer my-bearer-secret custom-secret",
        ["custom-secret"],
      );
      expect(redacted).not.toContain("ghp_abc123");
      expect(redacted).not.toContain("github_pat_xyz987");
      expect(redacted).not.toContain("gho_111");
      expect(redacted).not.toContain("ghu_222");
      expect(redacted).not.toContain("ghs_333");
      expect(redacted).not.toContain("ld_token_abc");
      expect(redacted).not.toContain("my-bearer-secret");
      expect(redacted).not.toContain("custom-secret");
      expect(sha256Prefixed("hello")).toMatch(/^sha256:[0-9a-f]{64}$/);
    });

    it("imports GitHub issues from a local JSON file fixture with state filtering", async () => {
      const dir = await makeTempDir("loredesk-gh-json-");
      const jsonPath = join(dir, "issues.json");
      await writeFile(
        jsonPath,
        JSON.stringify([
          makeMockIssue(10, { state: "open" }),
          makeMockIssue(11, { state: "closed" }),
          makeMockIssue(12, { pull_request: { url: "https://api.github.com/pulls/12" } }),
        ]),
      );

      const desk = await createTestDesk();
      const openOnly = await importFrom(desk.changes, ACTOR, {
        source: "github",
        path: jsonPath,
        github: { state: "open" },
      });
      expect(openOnly.concepts).toEqual(["github/acme/widgets/issue-10"]);
      expect(openOnly.created).toBe(1);

      const all = await importFrom(desk.changes, ACTOR, {
        source: "github",
        path: jsonPath,
        github: { state: "all" },
      });
      expect(all.concepts).toEqual([
        "github/acme/widgets/issue-10",
        "github/acme/widgets/issue-11",
      ]);
      expect(all.created).toBe(1);
      expect(all.unchanged).toBe(1);
    });

    it("enforces manual same-origin redirects, blocks cross-origin/loop/>5-hop/opaque redirects, and redacts tokens", async () => {
      const secretToken = "ghp_REDIRECTSECRETTOKEN9876543210";

      // 1. Cross-origin 302 to https://evil.example/issues is rejected, evil URL never fetched,
      //    redirect: "manual" is always passed, and token never appears in error message.
      const crossOriginDesk = await createTestDesk();
      const crossOriginCalls: { url: string; redirect: string | undefined }[] = [];
      const crossOriginFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        crossOriginCalls.push({ url, redirect: init?.redirect });
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://evil.example/issues?leak=${secretToken}`,
          },
        });
      };

      let crossErr: unknown;
      try {
        await importFrom(crossOriginDesk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          github: { token: secretToken, fetch: crossOriginFetch, useGhCli: false },
        });
      } catch (err) {
        crossErr = err;
      }

      expect(isLoredeskError(crossErr) ? crossErr.code : undefined).toBe("INVALID_INPUT");
      expect((crossErr as Error).message).toContain("refusing cross-origin redirect");
      expect((crossErr as Error).message).not.toContain(secretToken);
      expect(crossOriginCalls).toHaveLength(1);
      expect(crossOriginCalls[0]?.redirect).toBe("manual");
      expect(crossOriginCalls.some((c) => c.url.includes("evil.example"))).toBe(false);

      // 2. Same-origin redirect (relative and absolute) is followed successfully with redirect: "manual".
      const sameOriginDesk = await createTestDesk();
      const sameOriginCalls: { url: string; redirect: string | undefined }[] = [];
      const sameOriginFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        sameOriginCalls.push({ url, redirect: init?.redirect });
        if (sameOriginCalls.length === 1) {
          return new Response(null, {
            status: 301,
            headers: { location: "/repos/acme/widgets-renamed/issues?state=all&page=1" },
          });
        }
        if (sameOriginCalls.length === 2) {
          return new Response(null, {
            status: 307,
            headers: {
              location: "https://api.github.com/repos/acme/widgets-final/issues?state=all&page=1",
            },
          });
        }
        return new Response(JSON.stringify([makeMockIssue(42)]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const sameOriginRes = await importFrom(sameOriginDesk.changes, ACTOR, {
        source: "github",
        path: "acme/widgets",
        github: { token: secretToken, fetch: sameOriginFetch, useGhCli: false },
      });
      expect(sameOriginRes.created).toBe(1);
      expect(sameOriginRes.concepts).toEqual(["github/acme/widgets/issue-42"]);
      expect(sameOriginCalls).toHaveLength(3);
      expect(sameOriginCalls.every((c) => c.redirect === "manual")).toBe(true);
      expect(sameOriginCalls[1]?.url).toBe(
        "https://api.github.com/repos/acme/widgets-renamed/issues?state=all&page=1",
      );
      expect(sameOriginCalls[2]?.url).toBe(
        "https://api.github.com/repos/acme/widgets-final/issues?state=all&page=1",
      );

      // 3. >5 same-origin redirect hops fail cleanly without leaking the token.
      const tooManyDesk = await createTestDesk();
      let hopCount = 0;
      const tooManyHopsFetch: typeof globalThis.fetch = async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        hopCount++;
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://api.github.com/repos/acme/widgets/issues?hop=${hopCount}&tok=${secretToken}`,
          },
        });
      };

      let hopsErr: unknown;
      try {
        await importFrom(tooManyDesk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          github: { token: secretToken, fetch: tooManyHopsFetch, useGhCli: false },
        });
      } catch (err) {
        hopsErr = err;
      }
      expect(isLoredeskError(hopsErr) ? hopsErr.code : undefined).toBe("INVALID_INPUT");
      expect((hopsErr as Error).message).toMatch(/maximum redirect hops/i);
      expect((hopsErr as Error).message).not.toContain(secretToken);
      // Initial request + 5 followed hops = 6 fetches; 6th redirect is rejected before 7th fetch.
      expect(hopCount).toBe(6);

      // 4. Redirect loop (A -> B -> A) is detected and rejected cleanly.
      const loopDesk = await createTestDesk();
      let loopCalls = 0;
      let firstUrl = "";
      const loopFetch: typeof globalThis.fetch = async (input, init) => {
        expect(init?.redirect).toBe("manual");
        loopCalls++;
        const url = String(input);
        if (loopCalls === 1) {
          firstUrl = url;
          return new Response(null, {
            status: 302,
            headers: { location: "https://api.github.com/repos/acme/widgets/issues?step=b" },
          });
        }
        return new Response(null, {
          status: 302,
          headers: { location: firstUrl },
        });
      };

      let loopErr: unknown;
      try {
        await importFrom(loopDesk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          github: { token: secretToken, fetch: loopFetch, useGhCli: false },
        });
      } catch (err) {
        loopErr = err;
      }
      expect(isLoredeskError(loopErr) ? loopErr.code : undefined).toBe("INVALID_INPUT");
      expect((loopErr as Error).message).toMatch(/redirect loop/i);
      expect((loopErr as Error).message).not.toContain(secretToken);
      expect(loopCalls).toBe(2);

      // 5. Missing Location header and opaque redirect (type: "opaqueredirect", status: 0) fail cleanly.
      const missingLocDesk = await createTestDesk();
      let missingErr: unknown;
      try {
        await importFrom(missingLocDesk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          github: {
            token: secretToken,
            fetch: async () => new Response(null, { status: 302 }),
            useGhCli: false,
          },
        });
      } catch (err) {
        missingErr = err;
      }
      expect(isLoredeskError(missingErr) ? missingErr.code : undefined).toBe("INVALID_INPUT");
      expect((missingErr as Error).message).toMatch(/missing a Location header/i);
      expect((missingErr as Error).message).not.toContain(secretToken);

      const opaqueDesk = await createTestDesk();
      let opaqueErr: unknown;
      try {
        await importFrom(opaqueDesk.changes, ACTOR, {
          source: "github",
          path: "acme/widgets",
          github: {
            token: secretToken,
            fetch: async () =>
              ({
                type: "opaqueredirect",
                status: 0,
                ok: false,
                headers: new Headers(),
              }) as unknown as Response,
            useGhCli: false,
          },
        });
      } catch (err) {
        opaqueErr = err;
      }
      expect(isLoredeskError(opaqueErr) ? opaqueErr.code : undefined).toBe("INVALID_INPUT");
      expect((opaqueErr as Error).message).toMatch(/opaque redirect/i);
      expect((opaqueErr as Error).message).not.toContain(secretToken);
    });
  });

  describe("security checks", () => {
    it("blocks symlinks escaping import root in both markdown and agents-md imports", async () => {
      const base = await makeTempDir("loredesk-sec-sym-");
      const outside = join(base, "outside");
      const mdRoot = join(base, "md-root");
      const agentsRoot = join(base, "agents-root");
      await mkdir(outside);
      await mkdir(mdRoot);
      await mkdir(join(agentsRoot, ".cursor", "rules"), { recursive: true });
      await mkdir(join(agentsRoot, ".github"), { recursive: true });

      await writeFile(join(outside, "secret.md"), "# Top Secret\n");
      await writeFile(join(mdRoot, "ok.md"), "# Safe\n");
      await symlink(join(outside, "secret.md"), join(mdRoot, "escaped.md"));
      await symlink(outside, join(mdRoot, "escaped-dir"));

      await writeFile(join(agentsRoot, "CLAUDE.md"), "# Safe Claude\n");
      await symlink(join(outside, "secret.md"), join(agentsRoot, "AGENTS.md"));
      await symlink(join(outside, "secret.md"), join(agentsRoot, ".cursor", "rules", "evil.mdc"));
      await symlink(
        join(outside, "secret.md"),
        join(agentsRoot, ".github", "copilot-instructions.md"),
      );

      const mdDesk = await createTestDesk();
      const mdRes = await importFrom(mdDesk.changes, ACTOR, { source: "markdown", path: mdRoot });
      expect(mdRes.concepts).toEqual(["ok"]);
      expect(mdRes.skipped_sources).toEqual([
        { path: "escaped-dir", reason: "symlink not followed" },
        { path: "escaped.md", reason: "symlink not followed" },
      ]);

      const agentsDesk = await createTestDesk();
      const agentsRes = await importFrom(agentsDesk.changes, ACTOR, {
        source: "agents-md",
        path: agentsRoot,
      });
      expect(agentsRes.concepts).toEqual(["claude-md"]);
      expect(agentsRes.skipped_sources).toEqual([
        { path: ".cursor/rules/evil.mdc", reason: "symlink not followed" },
        { path: ".github/copilot-instructions.md", reason: "symlink not followed" },
        { path: "AGENTS.md", reason: "symlink not followed" },
      ]);
    });

    it("rejects path traversal and invalid inputs in --prefix and GitHub repo references", async () => {
      const root = await makeTempDir("loredesk-sec-prefix-");
      await writeFile(join(root, "note.md"), "# Note\n");
      const desk = await createTestDesk();

      for (const badPrefix of ["../escape", "a/../b", "index", "docs/log", "/", "UPPER/case"]) {
        await expect(
          importFrom(desk.changes, ACTOR, {
            source: "markdown",
            path: root,
            prefix: badPrefix,
          }),
        ).rejects.toThrow();
      }

      for (const badRepo of [
        "../evil",
        "owner/..",
        "owner/repo?foo=bar",
        "https://user:pass@github.com/owner/repo",
        "https://evil.example/owner/repo",
        "https://github.com/owner/repo/issues/1",
        "owner/repo#frag",
        "just-one-segment",
      ]) {
        expect(() => parseGitHubRepoRef(badRepo)).toThrow();
      }
    });
  });
});
