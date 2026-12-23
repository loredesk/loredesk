import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkDocsSync,
  findShippedMarkedAsPlanned,
  findZeroApiKeyClaims,
} from "./check-docs-sync.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(rootDir, "scripts/check-docs-sync.mjs");

describe("docs sync hygiene guard", () => {
  /** @type {Array<() => Promise<void>>} */
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("passes on the current repository (API and CLI)", () => {
    const result = checkDocsSync(rootDir);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedPlannedFiles).toEqual(["README.md", "ROADMAP.md"]);
    expect(result.checkedApiKeyFiles.length).toBeGreaterThan(10);

    const cli = spawnSync(process.execPath, [scriptPath], {
      cwd: rootDir,
      encoding: "utf8",
    });
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("check-docs-sync: ok");
  });

  it.each([
    ["hybrid search", "- **Next (planned):** optional hybrid vector search"],
    ["PostgreSQL", "- **Upcoming:** PostgreSQL 17 backend support"],
    ["PostgreSQL", "- **Coming soon:** Self-hosted Postgres adapter"],
    ["Sleep Mode", "- **Planned:** Sleep Mode with automated dream journal"],
    ["reference sleeper agent", "- **Upcoming:** reference sleeper agent (`loredesk-sleeper`)"],
    ["OKF diff", "- **Coming soon:** OKF diff between agent and human revisions"],
    ["rollback", "- **Planned:** 1-click append-only rollback"],
    ["Settings .tar.gz export", "- **Upcoming:** Settings Export .tar.gz desk backup"],
    ["history retention", "- **Next (planned):** history retention and events archive"],
    ["graph modes", "- **Planned:** graph modes (health, heat, agent-view)"],
    ["graph filter tree", "- **Coming soon:** hierarchical Graph Filter tree"],
    ["ACL body redaction", "- **Planned:** ACL body redaction for read-only actors"],
    ["task_reorder / sort_order", "- **Upcoming:** explicit sort_order and task_reorder"],
    ["key vault", "- **Coming soon:** encrypted local key vault for credentials"],
    ["base-path / host-chrome hooks", "- **Planned:** base-path and host-chrome UI hooks"],
    ["My tasks project filter", "- **Upcoming:** My tasks project filter"],
  ])("flags shipped milestone %s when marked as planned/upcoming/coming soon", (keyword, line) => {
    const violations = findShippedMarkedAsPlanned("README.md", line);
    expect(violations.some((v) => v.keyword === keyword)).toBe(true);
  });

  it("flags shipped milestones listed inside a Planned or Upcoming heading section", () => {
    const doc = [
      "## Shipped",
      "- PostgreSQL 17 storage backend and hybrid search are released.",
      "",
      "## Later (planned, not assigned to a version)",
      "- Self-hosted Postgres adapter.",
      "- Reference sleeper agent (`loredesk-sleeper`).",
      "- OKF diff and 1-click rollback.",
      "",
      "## Help wanted",
      "- Open issues for PostgreSQL or Sleep Mode docs improvements.",
    ].join("\n");

    const violations = findShippedMarkedAsPlanned("ROADMAP.md", doc);
    expect(violations.map((v) => ({ line: v.line, keyword: v.keyword }))).toEqual([
      { line: 5, keyword: "PostgreSQL" },
      { line: 6, keyword: "reference sleeper agent" },
      { line: 7, keyword: "OKF diff" },
      { line: 7, keyword: "rollback" },
    ]);
  });

  it("allows shipped milestones in released sections, genuinely unshipped items, and code blocks", () => {
    const doc = [
      "## Shipped (v0.1 – v0.7.4)",
      "- Hybrid search, PostgreSQL 17, Sleep Mode, key vault, OKF diff, rollback, Export .tar.gz, sort_order, task_reorder, Filter tree, and base-path hooks.",
      "",
      "## Planned (not shipped yet)",
      "- OKF frontmatter export of salience and link weights/kinds.",
      "- Additional notification channels out of the box: Telegram, ntfy, email.",
      "- Git sync: mirror an exported OKF bundle to a Git repository on publish.",
      "```md",
      "- Planned: PostgreSQL and Sleep Mode example inside a fenced code block",
      "```",
    ].join("\n");

    expect(findShippedMarkedAsPlanned("ROADMAP.md", doc)).toEqual([]);
  });

  it("flags case-insensitive 'zero api key' claims and allows accurate wording", () => {
    const bad = [
      "One command. Zero API keys.",
      "Runs offline with zero api key required.",
      "ZERO API KEYS needed.",
    ].join("\n");

    expect(findZeroApiKeyClaims("README.md", bad).map((v) => v.line)).toEqual([1, 2, 3]);

    const good = [
      "One command. The core needs no API key. Sleep Mode uses yours.",
      "Import directly into a Loredesk desk — offline, with no API key needed.",
      "Runs 100% offline — no API key required.",
    ].join("\n");

    expect(findZeroApiKeyClaims("README.md", good)).toEqual([]);
  });

  it("scans README.md, ROADMAP.md, docs/**/*.md, examples/**/*.md, and packages/**/src", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "loredesk-docs-sync-"));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));

    await mkdir(join(tempRoot, "docs/nested"), { recursive: true });
    await mkdir(join(tempRoot, "examples/demo"), { recursive: true });
    await mkdir(join(tempRoot, "packages/ui/src"), { recursive: true });

    await writeFile(
      join(tempRoot, "README.md"),
      "The core needs no API key. Sleep Mode uses yours.\n- **Upcoming:** hybrid search\n",
      "utf8",
    );
    await writeFile(join(tempRoot, "ROADMAP.md"), "## Planned\n- Git sync\n", "utf8");
    await writeFile(
      join(tempRoot, "docs/nested/guide.md"),
      "Works offline with Zero API keys.\n",
      "utf8",
    );
    await writeFile(
      join(tempRoot, "examples/demo/README.md"),
      "Replay with zero API key setup.\n",
      "utf8",
    );
    await writeFile(
      join(tempRoot, "packages/ui/src/copy.ts"),
      'export const TAGLINE = "One command. Zero API keys.";\n',
      "utf8",
    );

    const result = checkDocsSync(tempRoot);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => ({ kind: v.kind, file: v.file, line: v.line }))).toEqual([
      { kind: "shipped-as-planned", file: "README.md", line: 2 },
      { kind: "zero-api-key", file: "docs/nested/guide.md", line: 1 },
      { kind: "zero-api-key", file: "examples/demo/README.md", line: 1 },
      { kind: "zero-api-key", file: "packages/ui/src/copy.ts", line: 1 },
    ]);
  });
});
