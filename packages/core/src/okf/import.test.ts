import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openDesk } from "../desk.js";
import { buildTestZip } from "../importers/test-zip.js";
import { SearchService } from "../search/search-service.js";
import { createTestDesk, errorCode } from "../testing.js";
import { importBundle, importFiles, walkMarkdownFiles } from "./import.js";
import { createTarGz } from "./tar.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../../../../fixtures/okf");
const ACTOR = "human:patryk";

describe("importBundle (fixtures)", () => {
  it("imports minimal bundle in one change and skips index.md and log.md", async () => {
    const desk = await createTestDesk();
    const res = await importBundle(desk.changes, ACTOR, {
      dir: resolve(FIXTURES_DIR, "minimal"),
    });

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(2);
    expect(res.updated).toBe(0);
    expect(res.unchanged).toBe(0);
    expect(res.concepts).toEqual(["company/pricing", "overview"]);
    expect(res.skipped).toEqual(["index.md", "log.md"]);
    expect(res.warnings).toEqual([]);

    const changes = await desk.storage.all<{ id: number; kind: string; actor: string }>(
      "SELECT id, kind, actor FROM changes",
    );
    expect(changes).toEqual([{ id: 1, kind: "import", actor: ACTOR }]);

    const read = await desk.changes.read({
      ids: ["overview", "company/pricing", "index", "log"],
      with_backlinks: true,
    });
    expect(read.missing).toEqual(["index", "log"]);
    expect(read.concepts).toHaveLength(2);
    const [overview, pricing] = read.concepts;
    expect(overview?.type).toBe("Concept");
    expect(overview?.links).toEqual(["company/pricing"]);
    expect(overview?.backlinks).toEqual(["company/pricing"]);
    expect(pricing?.type).toBe("Policy");
    expect(pricing?.title).toBe("Pricing Policy");
    expect(pricing?.timestamp).toBe("2026-12-01T10:00:00Z");
    expect(pricing?.tags).toEqual(["pricing", "sales"]);

    // One import change means one revert undoes the entire import.
    const reverted = await desk.changes.revert(ACTOR, "c-1");
    expect(reverted.reverted.map((r) => r.id).sort()).toEqual(["company/pricing", "overview"]);
    const afterRevert = await desk.changes.read({ ids: ["overview", "company/pricing"] });
    expect(afterRevert.concepts).toEqual([]);
  });

  it("imports Google-style bundle with references/ and type: Reference", async () => {
    const desk = await createTestDesk();
    const res = await importBundle(desk.changes, ACTOR, {
      dir: resolve(FIXTURES_DIR, "google-style"),
    });

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(4);
    expect(res.sections_updated).toBe(3);
    expect(res.skipped).toEqual(["log.md"]);
    expect(res.warnings).toEqual([]);
    expect(res.concepts).toEqual([
      "concepts/knowledge-graph",
      "guides/authoring",
      "references/bigquery-docs",
      "references/okf-spec",
    ]);

    const read = await desk.changes.read({
      ids: ["references/okf-spec", "references/bigquery-docs"],
    });
    expect(read.concepts.map((c) => c.type)).toEqual(["Reference", "Reference"]);
    expect(read.concepts[0]?.resource).toBe(
      "https://github.com/GoogleCloudPlatform/knowledge-catalog",
    );
    expect(read.concepts[1]?.resource).toBe("https://cloud.google.com/bigquery/docs");
  });

  it("imports edge-cases bundle without errors, preserves extra/non-ASCII, and reports broken links", async () => {
    const desk = await createTestDesk();
    const res = await importBundle(desk.changes, ACTOR, {
      dir: resolve(FIXTURES_DIR, "edge-cases"),
    });

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(5);
    expect(res.skipped).toEqual([]);
    expect(res.concepts).toEqual([
      "notes/empty-body",
      "notes/multilingual",
      "notes/unusual-fields",
      "ops/incidents/2026/outage-db",
      "runbooks/db-failover",
    ]);

    // Warnings list every broken link and ignore links inside code blocks / external URLs.
    const broken = res.warnings.filter((w) => w.code === "BROKEN_LINK");
    expect(broken.map((w) => ({ path: w.path, target: w.target }))).toEqual([
      { path: "notes/multilingual.md", target: "notes/missing-note" },
      { path: "runbooks/db-failover.md", target: "runbooks/does-not-exist" },
      { path: "runbooks/db-failover.md", target: "decisions/2026/adr-999" },
    ]);

    const read = await desk.changes.read({
      ids: [
        "runbooks/db-failover",
        "ops/incidents/2026/outage-db",
        "notes/multilingual",
        "notes/empty-body",
        "notes/unusual-fields",
      ],
    });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));

    const runbook = byId.get("runbooks/db-failover");
    expect(runbook?.type).toBe("Runbook");
    expect(runbook?.extra).toEqual({
      severity: 1,
      automated: false,
      flag_text: "true",
      version_text: "1.0",
      owner_meta: { team: "platform-sre", oncall: ["alice", "bob"] },
      deprecated_at: null,
    });

    const postmortem = byId.get("ops/incidents/2026/outage-db");
    expect(postmortem?.type).toBe("Postmortem");
    expect(postmortem?.body).toContain("Zażółć gęślą jaźń");
    expect(postmortem?.links).toEqual(["runbooks/db-failover"]);

    const multilingual = byId.get("notes/multilingual");
    expect(multilingual?.body).toContain("知識ベース");
    expect(multilingual?.body).toContain("📚 🔗 ✅");

    const stub = byId.get("notes/empty-body");
    expect(stub?.type).toBe("Stub");
    expect(stub?.body).toBe("");
    expect(stub?.extra).toEqual({ placeholder: true });

    const unusual = byId.get("notes/unusual-fields");
    expect(unusual?.title).toBeUndefined();
    expect(unusual?.tags).toEqual([]);
    expect(unusual?.extra).toEqual({
      title: 42,
      tags: "solo",
      custom_list: ["alpha", "beta"],
    });

    // FTS index is populated during import (Polish inflection works).
    const search = new SearchService({ storage: desk.storage });
    const hits = await search.search({ query: "rabat" });
    expect(hits.hits.some((h) => h.id === "ops/incidents/2026/outage-db")).toBe(true);
  });

  it("imports plain-markdown folder with default and configurable type", async () => {
    const desk = await createTestDesk();
    const res = await importBundle(desk.changes, ACTOR, {
      dir: resolve(FIXTURES_DIR, "plain-markdown"),
    });

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(3);
    expect(res.warnings).toEqual([]);
    expect(res.concepts).toEqual([
      "getting-started",
      "notes/ideas/roadmap",
      "notes/meeting-2026-12-10",
    ]);

    const read = await desk.changes.read({ ids: res.concepts });
    expect(read.concepts.every((c) => c.type === "Concept")).toBe(true);
    expect(read.concepts[0]?.body).toContain("# Getting Started");

    // Configurable defaultType
    const desk2 = await createTestDesk();
    const res2 = await importBundle(desk2.changes, ACTOR, {
      dir: resolve(FIXTURES_DIR, "plain-markdown"),
      defaultType: "Note",
    });
    const read2 = await desk2.changes.read({ ids: res2.concepts });
    expect(read2.concepts.every((c) => c.type === "Note")).toBe(true);
  });

  it("throws NOT_FOUND for missing directory", async () => {
    const desk = await createTestDesk();
    expect(
      await errorCode(() =>
        importBundle(desk.changes, ACTOR, { dir: resolve(FIXTURES_DIR, "does-not-exist") }),
      ),
    ).toBe("NOT_FOUND");
  });
});

describe("importFiles edge cases", () => {
  it("is idempotent on repeated import and supports update/skip/error strategies", async () => {
    const desk = await createTestDesk();
    const files = [{ path: "a.md", content: "---\ntype: Note\n---\nHello\n" }];

    const first = await importFiles(desk.changes, ACTOR, files);
    expect(first.change).toBe("c-1");
    expect(first.created).toBe(1);

    // Identical re-import creates no change.
    const second = await importFiles(desk.changes, ACTOR, files);
    expect(second.change).toBeUndefined();
    expect(second.unchanged).toBe(1);
    expect(second.updated).toBe(0);

    // onExisting: "skip" keeps existing concept untouched.
    const updatedFiles = [{ path: "a.md", content: "---\ntype: Note\n---\nUpdated\n" }];
    const skipped = await importFiles(desk.changes, ACTOR, updatedFiles, { onExisting: "skip" });
    expect(skipped.change).toBeUndefined();
    expect(skipped.skipped).toEqual(["a.md"]);
    expect(skipped.warnings.map((w) => w.code)).toEqual(["SKIPPED_EXISTING"]);

    // onExisting: "error" throws VERSION_CONFLICT.
    expect(
      await errorCode(() =>
        importFiles(desk.changes, ACTOR, updatedFiles, { onExisting: "error" }),
      ),
    ).toBe("VERSION_CONFLICT");

    // Default onExisting: "update" bumps version in one import change.
    const updated = await importFiles(desk.changes, ACTOR, updatedFiles);
    expect(updated.change).toBe("c-2");
    expect(updated.updated).toBe(1);
    const { concepts } = await desk.changes.read({ ids: ["a"] });
    expect(concepts[0]?.version).toBe(2);
    expect(concepts[0]?.body).toBe("Updated\n");
  });

  it("handles malformed frontmatter, missing type, reserved nested files, and invalid paths", async () => {
    const desk = await createTestDesk();
    const res = await importFiles(desk.changes, ACTOR, [
      { path: "index.md", content: "# Root index" },
      { path: "folder/index.md", content: "# Nested index" },
      { path: "folder/log.md", content: "# Nested log" },
      { path: ".git/config.md", content: "ignored" },
      { path: "image.png", content: "binary" },
      { path: "Bad Name.md", content: "# Spaces" },
      { path: "bad-yaml.md", content: "---\n: : [\n---\nBody\n" },
      { path: "no-type.md", content: "---\ntitle: Missing Type\n---\nBody\n" },
    ]);

    expect(res.concepts).toEqual(["bad-yaml", "no-type"]);
    expect(res.skipped).toEqual([
      ".git/config.md",
      "Bad Name.md",
      "folder/index.md",
      "folder/log.md",
      "image.png",
      "index.md",
    ]);
    expect(res.warnings.map((w) => w.code).sort()).toEqual([
      "INVALID_FRONTMATTER",
      "INVALID_ID",
      "MISSING_TYPE",
    ]);

    const read = await desk.changes.read({ ids: ["bad-yaml", "no-type"] });
    expect(read.concepts[0]?.type).toBe("Concept");
    expect(read.concepts[0]?.body).toBe("---\n: : [\n---\nBody\n");
    expect(read.concepts[1]?.type).toBe("Concept");
    expect(read.concepts[1]?.title).toBe("Missing Type");
  });

  it("imports projects and tasks in dependency order and recovers from cyclic/missing refs", async () => {
    const desk = await createTestDesk();
    const res = await importFiles(desk.changes, ACTOR, [
      {
        path: "tasks/t-aaaaaa.md",
        content: `---
type: Task
title: Child depending on later id
loredesk:
  status: published
task:
  kind: task
  state: open
  project: projects/alpha
  parent: tasks/t-zzzzzz
  depends_on:
    - tasks/t-mmmmmm
  priority: 1
---

Child task body.
`,
      },
      {
        path: "tasks/t-mmmmmm.md",
        content: `---
type: Task
title: Dependency task
task:
  kind: task
  state: open
  project: projects/alpha
  parent: tasks/t-zzzzzz
---

Dependency body.
`,
      },
      {
        path: "tasks/t-zzzzzz.md",
        content: `---
type: Task
title: Parent epic
task:
  kind: epic
  state: open
  project: projects/alpha
---

Epic body.
`,
      },
      {
        path: "projects/alpha.md",
        content: `---
type: Project
title: Alpha
project:
  state: active
  owner: human:patryk
  kinds:
    - epic
    - task
---

Goal of Alpha.
`,
      },
      {
        path: "tasks/t-cycaaa.md",
        content: `---
type: Task
title: Cycle A
task:
  depends_on:
    - tasks/t-cycbbb
  project: projects/missing
---

Cycle A.
`,
      },
      {
        path: "tasks/t-cycbbb.md",
        content: `---
type: Task
title: Cycle B
task:
  depends_on:
    - tasks/t-cycaaa
---

Cycle B.
`,
      },
    ]);

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(6);

    const read = await desk.changes.read({
      ids: ["projects/alpha", "tasks/t-zzzzzz", "tasks/t-aaaaaa"],
    });
    expect(read.concepts[0]?.project).toEqual({
      state: "active",
      owner: "human:patryk",
      kinds: ["epic", "task"],
    });
    expect(read.concepts[1]?.task?.children?.total).toBe(2);
    expect(read.concepts[2]?.task?.depends_on).toEqual(["tasks/t-mmmmmm"]);
    expect(read.concepts[2]?.task?.ready).toBe(false);

    // Cycle and missing project emitted INVALID_NAMESPACE warnings without failing import.
    expect(
      res.warnings.filter((w) => w.code === "INVALID_NAMESPACE").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("opens an import change when only section descriptions change and excludes consumed index.md from skipped", async () => {
    const desk = await createTestDesk();

    // 1. Import only section descriptions (root index.md + nested folder/index.md).
    const first = await importFiles(desk.changes, ACTOR, [
      {
        path: "index.md",
        content: "# Knowledge Index\n\n## company/\n\nPolicies and strategy.\n",
      },
      {
        path: "ops/index.md",
        content: "---\ndescription: Runbooks and procedures.\n---\n",
      },
      {
        path: "empty/index.md",
        content: "# Empty folder index without description\n",
      },
    ]);
    expect(first.change).toBe("c-1");
    expect(first.concepts).toEqual([]);
    expect(first.sections_updated).toBe(2);
    // Consumed index.md files are not skipped; unconsumed index.md stays skipped.
    expect(first.skipped).toEqual(["empty/index.md"]);

    const changes1 = await desk.storage.all<{ id: number; kind: string; actor: string }>(
      "SELECT id, kind, actor FROM changes ORDER BY id",
    );
    expect(changes1).toEqual([{ id: 1, kind: "import", actor: ACTOR }]);

    // 2. Re-importing identical descriptions creates no new change.
    const second = await importFiles(desk.changes, ACTOR, [
      {
        path: "index.md",
        content: "# Knowledge Index\n\n## company/\n\nPolicies and strategy.\n",
      },
      {
        path: "ops/index.md",
        content: "---\ndescription: Runbooks and procedures.\n---\n",
      },
    ]);
    expect(second.change).toBeUndefined();
    expect(second.sections_updated).toBeUndefined();
    expect(second.skipped).toEqual([]);

    // 3. onExisting: "skip" keeps existing descriptions untouched and creates no change.
    const skippedRes = await importFiles(
      desk.changes,
      ACTOR,
      [
        {
          path: "ops/index.md",
          content: "---\ndescription: Different description.\n---\n",
        },
      ],
      { onExisting: "skip" },
    );
    expect(skippedRes.change).toBeUndefined();
    expect(skippedRes.sections_updated).toBeUndefined();

    // 4. Updating a section description opens a new import change and returns its id.
    const third = await importFiles(desk.changes, ACTOR, [
      {
        path: "ops/index.md",
        content: "---\ndescription: Updated runbooks and on-call procedures.\n---\n",
      },
    ]);
    expect(third.change).toBe("c-2");
    expect(third.sections_updated).toBe(1);
    expect(third.skipped).toEqual([]);

    const stored = await desk.storage.get<{ description: string }>(
      "SELECT description FROM sections WHERE path = 'ops'",
    );
    expect(stored?.description).toBe("Updated runbooks and on-call procedures.");

    await desk.changes.close();
    await desk.storage.close();
  });

  it("warns on out-of-cap or invalid task.recur rules while storing them verbatim", async () => {
    const desk = await createTestDesk();
    const res = await importFiles(desk.changes, ACTOR, [
      {
        path: "tasks/t-capcnt.md",
        content: `---
type: Task
title: Over-cap count
task:
  due: '2026-12-17'
  recur: 'FREQ=DAILY;COUNT=99999'
---
`,
      },
      {
        path: "tasks/t-capint.md",
        content: `---
type: Task
title: Over-cap interval
task:
  due: '2026-12-17'
  recur: 'FREQ=DAILY;INTERVAL=1001'
---
`,
      },
      {
        path: "tasks/t-badrec.md",
        content: `---
type: Task
title: Unsupported freq
task:
  due: '2026-12-17'
  recur: 'FREQ=HOURLY'
---
`,
      },
      {
        path: "tasks/t-okrec1.md",
        content: `---
type: Task
title: Valid recurrence
task:
  due: '2026-12-17'
  recur: 'FREQ=WEEKLY;BYDAY=MO,FR'
---
`,
      },
    ]);

    expect(res.created).toBe(4);
    expect(res.concepts).toEqual([
      "tasks/t-badrec",
      "tasks/t-capcnt",
      "tasks/t-capint",
      "tasks/t-okrec1",
    ]);

    const read = await desk.changes.read({ ids: res.concepts });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));
    expect(byId.get("tasks/t-capcnt")?.task?.recur).toBe("FREQ=DAILY;COUNT=99999");
    expect(byId.get("tasks/t-capint")?.task?.recur).toBe("FREQ=DAILY;INTERVAL=1001");
    expect(byId.get("tasks/t-badrec")?.task?.recur).toBe("FREQ=HOURLY");
    expect(byId.get("tasks/t-okrec1")?.task?.recur).toBe("FREQ=WEEKLY;BYDAY=MO,FR");

    expect(res.warnings).toHaveLength(3);
    expect(res.warnings.map((w) => [w.code, w.path])).toEqual([
      ["INVALID_NAMESPACE", "tasks/t-badrec.md"],
      ["INVALID_NAMESPACE", "tasks/t-capcnt.md"],
      ["INVALID_NAMESPACE", "tasks/t-capint.md"],
    ]);
    expect(res.warnings[0]?.message).toContain("task.recur");
    expect(res.warnings[1]?.message).toContain("COUNT");
    expect(res.warnings[2]?.message).toContain("INTERVAL");

    await desk.changes.close();
    await desk.storage.close();
  });

  it("attaches extra.provenance and keeps re-imports idempotent when only imported_at changes", async () => {
    const desk = await createTestDesk();
    const files = [
      {
        path: "guides/start.md",
        content: "---\ntype: Guide\ntitle: Start Here\n---\n\nHello cloned world.\n",
      },
    ];

    const first = await importFiles(desk.changes, ACTOR, files, {
      provenance: {
        source: "loredesk-clone",
        keyPrefix: "https://desk.example.com/p/bundle.tar.gz",
        sourceUrl: "https://desk.example.com/p/bundle.tar.gz",
        sourcePath: "templates/starter",
        importedAt: "2026-12-20T00:00:00.000Z",
      },
    });
    expect(first.change).toBe("c-1");
    expect(first.created).toBe(1);
    expect(first.updated).toBe(0);
    expect(first.unchanged).toBe(0);

    const read1 = await desk.changes.read({ ids: ["guides/start"] });
    const prov = read1.concepts[0]?.extra.provenance as Record<string, unknown> | undefined;
    expect(prov).toBeDefined();
    expect(prov?.source).toBe("loredesk-clone");
    expect(prov?.source_key).toBe("https://desk.example.com/p/bundle.tar.gz#guides/start");
    expect(prov?.source_url).toBe("https://desk.example.com/p/bundle.tar.gz");
    expect(prov?.source_path).toBe("templates/starter/guides/start.md");
    expect(prov?.imported_at).toBe("2026-12-20T00:00:00.000Z");
    expect(String(prov?.source_hash)).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Re-importing identical content with a newer importedAt must be 100% idempotent.
    const second = await importFiles(desk.changes, ACTOR, files, {
      onExisting: "update",
      provenance: {
        source: "loredesk-clone",
        keyPrefix: "https://desk.example.com/p/bundle.tar.gz",
        sourceUrl: "https://desk.example.com/p/bundle.tar.gz",
        sourcePath: "templates/starter",
        importedAt: "2026-12-21T12:34:56.000Z",
      },
    });
    expect(second.change).toBeUndefined();
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(1);

    const read2 = await desk.changes.read({ ids: ["guides/start"] });
    expect(read2.concepts[0]?.version).toBe(1);

    await desk.changes.close();
    await desk.storage.close();
  });

  it("walkMarkdownFiles skips symlinks by default, rejects escaping/dangling symlinks when enabled, and rejects NUL bytes", async () => {
    expect(await errorCode(() => walkMarkdownFiles("/tmp/bad\0path"))).toBe("INVALID_INPUT");

    const base = await mkdtemp(join(tmpdir(), "loredesk-walk-sec-"));
    try {
      const outside = join(base, "outside.md");
      await writeFile(outside, "---\ntype: Concept\n---\n\nSecret\n", "utf8");

      const bundleDir = join(base, "bundle");
      await mkdir(bundleDir, { recursive: true });
      await writeFile(join(bundleDir, "ok.md"), "---\ntype: Concept\n---\n\nOk\n", "utf8");
      await symlink(outside, join(bundleDir, "escape.md"));

      // Default mode skips escaping symlinks without leaking outside content.
      expect(await walkMarkdownFiles(bundleDir)).toEqual([
        { path: "ok.md", content: "---\ntype: Concept\n---\n\nOk\n" },
      ]);

      // Strict mode rejects escaping symlinks with INVALID_INPUT.
      await expect(walkMarkdownFiles(bundleDir, { rejectEscapingSymlinks: true })).rejects.toThrow(
        /Symlink escapes bundle root/,
      );
      expect(
        await errorCode(() => walkMarkdownFiles(bundleDir, { rejectEscapingSymlinks: true })),
      ).toBe("INVALID_INPUT");

      // Dangling symlinks are also skipped by default and rejected in strict mode.
      await symlink(join(base, "missing.md"), join(bundleDir, "dangling.md"));
      expect(await walkMarkdownFiles(bundleDir)).toEqual([
        { path: "ok.md", content: "---\ntype: Concept\n---\n\nOk\n" },
      ]);
      await expect(walkMarkdownFiles(bundleDir, { rejectEscapingSymlinks: true })).rejects.toThrow(
        /Symlink escapes bundle root/,
      );
      expect(
        await errorCode(() => walkMarkdownFiles(bundleDir, { rejectEscapingSymlinks: true })),
      ).toBe("INVALID_INPUT");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("supports mode='merge' vs mode='replace' with dryRun, task FK ordering, and atomic revert", async () => {
    const desk = await openDesk({ path: ":memory:" });

    // Seed existing concepts, a project, and parent/child tasks.
    await desk.changes.write(ACTOR, {
      id: "keep/doc",
      type: "Concept",
      title: "Keep v1",
      body: "Original kept doc.",
    });
    await desk.changes.write(ACTOR, {
      id: "stale/doc",
      type: "Concept",
      title: "Stale Doc",
      body: "Should be removed in replace mode.",
    });
    const proj = await desk.projects.projectCreate(ACTOR, {
      slug: "oldproj",
      title: "Old Project",
      goal: "Legacy",
      kinds: ["epic", "task"],
    });
    const parentTask = await desk.tasks.taskCreate(ACTOR, {
      title: "Parent task",
      body: "Old parent task",
      project: proj.id,
      kind: "epic",
    });
    const childTask = await desk.tasks.taskCreate(ACTOR, {
      title: "Child task",
      body: "Old child task",
      project: proj.id,
      kind: "task",
      parent: parentTask.id,
    });

    // Invalid mode throws INVALID_INPUT.
    expect(
      await errorCode(() =>
        importFiles(desk.changes, ACTOR, [], {
          mode: "wipe" as unknown as "merge",
        }),
      ),
    ).toBe("INVALID_INPUT");

    const incomingFiles = [
      {
        path: "keep/doc.md",
        content: "---\ntype: Concept\ntitle: Keep v2\n---\n\nLinks to [stale](../stale/doc.md).\n",
      },
      {
        path: "fresh/doc.md",
        content: "---\ntype: Concept\ntitle: Fresh Doc\n---\n\nBrand new.\n",
      },
    ];

    // Default merge mode preserves stale concepts and omits `deleted`.
    const mergeDry = await importFiles(desk.changes, ACTOR, incomingFiles, {
      mode: "merge",
      dryRun: true,
    });
    expect(mergeDry.deleted).toBeUndefined();
    expect(mergeDry.created).toBe(1);
    expect(mergeDry.updated).toBe(1);
    expect(mergeDry.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);

    // Replace dry-run computes `deleted`, excludes deleted concepts from knownIds for broken links, and does not mutate DB.
    const replaceDry = await importFiles(desk.changes, ACTOR, incomingFiles, {
      mode: "replace",
      dryRun: true,
    });
    expect(replaceDry.dry_run).toBe(true);
    expect(replaceDry.deleted).toBe(4);
    expect(replaceDry.created).toBe(1);
    expect(replaceDry.updated).toBe(1);
    expect(replaceDry.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([
      expect.objectContaining({ path: "keep/doc.md", target: "stale/doc" }),
    ]);
    // Verify DB untouched after dryRun.
    expect((await desk.changes.read({ ids: ["stale/doc", childTask.id] })).concepts).toHaveLength(
      2,
    );

    // Real replace mode tombstones stale concepts (tasks before project/non-tasks) in one atomic change.
    const replaced = await importFiles(desk.changes, ACTOR, incomingFiles, {
      mode: "replace",
    });
    expect(replaced.change).toBeDefined();
    expect(replaced.created).toBe(1);
    expect(replaced.updated).toBe(1);
    expect(replaced.unchanged).toBe(0);
    expect(replaced.deleted).toBe(4);
    expect(replaced.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([
      expect.objectContaining({ path: "keep/doc.md", target: "stale/doc" }),
    ]);

    const afterReplace = await desk.changes.listConcepts({ include_archived: true, limit: 100 });
    expect(afterReplace.map((c) => c.id).sort()).toEqual(["fresh/doc", "keep/doc"]);

    // Atomic revert of the replace change restores all tombstoned concepts and undoes created/updated ones.
    const reverted = await desk.changes.revert(ACTOR, replaced.change as string);
    expect(reverted.reverted.length).toBe(6);

    const afterRevert = await desk.changes.listConcepts({ include_archived: true, limit: 100 });
    expect(afterRevert.map((c) => c.id).sort()).toEqual(
      [childTask.id, "keep/doc", parentTask.id, proj.id, "stale/doc"].sort(),
    );
    expect((await desk.changes.read({ ids: ["keep/doc"] })).concepts[0]?.title).toBe("Keep v1");

    // Replace mode with an empty bundle still opens a change cleanly to tombstone all remaining concepts.
    const wiped = await importFiles(desk.changes, ACTOR, [], { mode: "replace" });
    expect(wiped.change).toBeDefined();
    expect(wiped.created).toBe(0);
    expect(wiped.updated).toBe(0);
    expect(wiped.unchanged).toBe(0);
    expect(wiped.deleted).toBe(5);
    expect(await desk.changes.listConcepts({ include_archived: true, limit: 100 })).toEqual([]);

    // Re-running replace with empty bundle when DB is already empty omits `deleted` and opens no change.
    const noop = await importFiles(desk.changes, ACTOR, [], { mode: "replace" });
    expect(noop.change).toBeUndefined();
    expect(noop.deleted).toBeUndefined();

    await desk.close();
  });

  it("importBundle supports wrapped .zip and .tar.gz archives, stripping a single root folder and keeping links intact", async () => {
    const base = await mkdtemp(join(tmpdir(), "loredesk-bundle-archives-"));
    try {
      const indexMd = "# My Plan\n";
      const taskMd = [
        "---",
        "type: Task",
        "title: Build Architecture",
        "task:",
        "  state: open",
        "---",
        "",
        "Implements [Architecture](../concepts/arch.md).",
        "",
      ].join("\n");
      const archMd = [
        "---",
        "type: Concept",
        "title: Architecture",
        "---",
        "",
        "Tracked in [E01](../tasks/e01.md).",
        "",
      ].join("\n");

      // 1. Wrapped .zip archive (including macOS junk)
      const zipPath = join(base, "my-plan.zip");
      await writeFile(
        zipPath,
        buildTestZip([
          { name: "my-plan/index.md", data: indexMd },
          { name: "my-plan/tasks/e01.md", data: taskMd },
          { name: "my-plan/concepts/arch.md", data: archMd },
          { name: "__MACOSX/my-plan/._index.md", data: "junk" },
          { name: ".DS_Store", data: "junk" },
        ]),
      );

      const deskZip = await createTestDesk();
      const resZip = await importBundle(deskZip.changes, ACTOR, { dir: zipPath });
      expect(resZip.created).toBe(2);
      expect(resZip.concepts).toEqual(["concepts/arch", "tasks/e01"]);
      expect(resZip.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);
      const readZip = await deskZip.changes.read({ ids: ["tasks/e01", "concepts/arch"] });
      const zipById = new Map(readZip.concepts.map((c) => [c.id, c]));
      expect(zipById.get("tasks/e01")?.links).toEqual(["concepts/arch"]);
      expect(zipById.get("concepts/arch")?.links).toEqual(["tasks/e01"]);

      // 2. Wrapped .tar.gz archive (including macOS junk)
      const tgzPath = join(base, "my-plan.tar.gz");
      await writeFile(
        tgzPath,
        createTarGz(
          new Map([
            ["my-plan/index.md", indexMd],
            ["my-plan/tasks/e01.md", taskMd],
            ["my-plan/concepts/arch.md", archMd],
            ["__MACOSX/my-plan/._index.md", "junk"],
            [".DS_Store", "junk"],
          ]),
          "2026-12-20T00:00:00.000Z",
        ),
      );

      const deskTgz = await createTestDesk();
      const resTgz = await importBundle(deskTgz.changes, ACTOR, { dir: tgzPath });
      expect(resTgz.created).toBe(2);
      expect(resTgz.concepts).toEqual(["concepts/arch", "tasks/e01"]);
      expect(resTgz.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);
      const readTgz = await deskTgz.changes.read({ ids: ["tasks/e01", "concepts/arch"] });
      const tgzById = new Map(readTgz.concepts.map((c) => [c.id, c]));
      expect(tgzById.get("tasks/e01")?.links).toEqual(["concepts/arch"]);
      expect(tgzById.get("concepts/arch")?.links).toEqual(["tasks/e01"]);

      // 3. Multi-root .zip archive: paths must NOT be stripped
      const multiZipPath = join(base, "multi-root.zip");
      await writeFile(
        multiZipPath,
        buildTestZip([
          { name: "tasks/e01.md", data: taskMd },
          { name: "concepts/arch.md", data: archMd },
        ]),
      );
      const deskMulti = await createTestDesk();
      const resMulti = await importBundle(deskMulti.changes, ACTOR, { dir: multiZipPath });
      expect(resMulti.concepts).toEqual(["concepts/arch", "tasks/e01"]);
      expect(resMulti.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);

      // 4. Depth-0 file alongside a folder in .zip: paths must NOT be stripped
      const depthZeroZipPath = join(base, "depth-zero.zip");
      await writeFile(
        depthZeroZipPath,
        buildTestZip([
          { name: "overview.md", data: "---\ntype: Concept\n---\n\nRoot overview.\n" },
          { name: "my-plan/concepts/arch.md", data: "---\ntype: Concept\n---\n\nNested.\n" },
        ]),
      );
      const deskDepth0 = await createTestDesk();
      const resDepth0 = await importBundle(deskDepth0.changes, ACTOR, { dir: depthZeroZipPath });
      expect(resDepth0.concepts).toEqual(["my-plan/concepts/arch", "overview"]);

      // 5. Symlinked archive path is rejected with INVALID_INPUT
      const linkZip = join(base, "link.zip");
      await symlink(zipPath, linkZip);
      expect(await errorCode(() => importBundle(deskZip.changes, ACTOR, { dir: linkZip }))).toBe(
        "INVALID_INPUT",
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
