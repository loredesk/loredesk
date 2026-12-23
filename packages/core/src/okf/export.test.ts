import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseConceptFile } from "../frontmatter.js";
import { InboxService } from "../tasks/inbox-service.js";
import { ProjectService } from "../tasks/project-service.js";
import { TaskService } from "../tasks/task-service.js";
import { createTestDesk, errorCode } from "../testing.js";
import { exportBundle, renderBundle } from "./export.js";
import { importBundle, importFiles, walkMarkdownFiles } from "./import.js";
import { DEFAULT_CONCEPT_TYPE, OKF_VERSION } from "./types.js";
import { parseOkfGenerated } from "./v02.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../../../../fixtures/okf");
const ACTOR = "human:patryk";

interface StructuralDiff {
  missingFiles: string[];
  extraFiles: string[];
  fileDiffs: { path: string; reason: string }[];
}

/**
 * Compares two OKF bundle file lists structurally (ignoring regenerated index.md and
 * log.md, and allowing Loredesk's added `loredesk:` namespace on external fixtures).
 */
function structuralDiff(
  original: readonly { path: string; content: string }[],
  exported: readonly { path: string; content: string }[],
  defaultType = DEFAULT_CONCEPT_TYPE,
): StructuralDiff {
  const isConcept = (p: string) => p !== "index.md" && p !== "log.md";
  const origMap = new Map(
    original.filter((f) => isConcept(f.path)).map((f) => [f.path, f.content]),
  );
  const expMap = new Map(exported.filter((f) => isConcept(f.path)).map((f) => [f.path, f.content]));

  const missingFiles = [...origMap.keys()].filter((p) => !expMap.has(p)).sort();
  const extraFiles = [...expMap.keys()].filter((p) => !origMap.has(p)).sort();
  const fileDiffs: { path: string; reason: string }[] = [];

  for (const [path, origText] of origMap) {
    const expText = expMap.get(path);
    if (expText === undefined) continue;
    const orig = parseConceptFile(origText).document;
    const exp = parseConceptFile(expText).document;

    const expectedType = orig.type ?? defaultType;
    if (exp.type !== expectedType) {
      fileDiffs.push({ path, reason: `type: ${exp.type} !== ${expectedType}` });
    }
    for (const key of ["title", "description", "resource"] as const) {
      if (exp[key] !== orig[key]) {
        fileDiffs.push({ path, reason: `${key}: ${String(exp[key])} !== ${String(orig[key])}` });
      }
    }
    if (exp.timestamp !== undefined) {
      fileDiffs.push({
        path,
        reason: `unexpected legacy timestamp emitted: ${exp.timestamp}`,
      });
    }
    const expExtraComparable: Record<string, unknown> = { ...exp.extra };
    if (orig.timestamp !== undefined && orig.extra.generated === undefined) {
      const migrated = parseOkfGenerated(expExtraComparable.generated);
      if (!migrated || migrated.at !== orig.timestamp) {
        fileDiffs.push({
          path,
          reason: `timestamp ${orig.timestamp} did not migrate to generated.at`,
        });
      }
      delete expExtraComparable.generated;
    }
    if (JSON.stringify(exp.tags) !== JSON.stringify(orig.tags)) {
      fileDiffs.push({ path, reason: `tags differ` });
    }
    if (
      JSON.stringify(expExtraComparable) !== JSON.stringify(orig.extra) ||
      JSON.stringify(Object.keys(expExtraComparable)) !== JSON.stringify(Object.keys(orig.extra))
    ) {
      fileDiffs.push({ path, reason: `extra frontmatter keys or values differ` });
    }
    if (exp.body !== orig.body) {
      fileDiffs.push({ path, reason: `body differs` });
    }
    if (
      orig.project !== undefined &&
      JSON.stringify(exp.project) !== JSON.stringify(orig.project)
    ) {
      fileDiffs.push({ path, reason: `project namespace differs` });
    }
    if (orig.task !== undefined && JSON.stringify(exp.task) !== JSON.stringify(orig.task)) {
      fileDiffs.push({ path, reason: `task namespace differs` });
    }
  }

  return { missingFiles, extraFiles, fileDiffs };
}

function parseRootIndexFrontmatter(markdown: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!match?.[1]) throw new Error("index.md is missing YAML frontmatter");
  return parse(match[1]) as Record<string, unknown>;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "loredesk-okf-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("OKF golden round-trip tests", () => {
  const fixtureNames = ["minimal", "google-style", "edge-cases", "plain-markdown"] as const;

  it("covers every directory under fixtures/okf/", async () => {
    const entries = await readdir(FIXTURES_DIR, { withFileTypes: true });
    const actual = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    expect(actual).toEqual([...fixtureNames].sort());
  });

  for (const name of fixtureNames) {
    it(`round-trips fixture '${name}' with an empty structural diff`, async () => {
      const fixtureDir = resolve(FIXTURES_DIR, name);
      const originalFiles = await walkMarkdownFiles(fixtureDir);

      await withTempDir(async (tempRoot) => {
        const exportDir1 = join(tempRoot, "export-1");
        const exportDir2 = join(tempRoot, "export-2");

        // 1. Import fixture -> Export
        const desk1 = await createTestDesk("2026-12-16T09:00:00.000Z");
        const imp1 = await importBundle(desk1.changes, ACTOR, { dir: fixtureDir });
        const exp1 = await exportBundle(desk1.storage, {
          dir: exportDir1,
          clock: desk1.clock,
        });

        expect(exp1.concepts).toBe(imp1.concepts.length);
        expect(exp1.files).toContain("index.md");
        expect(exp1.files).toContain("log.md");

        const exportedFiles1 = await walkMarkdownFiles(exportDir1);
        const diff1 = structuralDiff(originalFiles, exportedFiles1);
        expect(diff1).toEqual({ missingFiles: [], extraFiles: [], fileDiffs: [] });

        // 2. Verify regenerated index.md and log.md separately.
        const indexText = await readFile(join(exportDir1, "index.md"), "utf8");
        const indexMeta = parseRootIndexFrontmatter(indexText);
        expect(indexMeta.okf_version).toBe(OKF_VERSION);
        expect(indexText).toContain('okf_version: "0.2"');
        for (const id of imp1.concepts) {
          expect(indexText).toContain(`(${id}.md)`);
        }

        const logText = await readFile(join(exportDir1, "log.md"), "utf8");
        expect(logText).toContain("# Change Log");
        expect(logText).toContain("## 2026-12-16");
        expect(logText).toContain("**concept.written**");

        // 3. Second round-trip (export1 -> import2 -> export2) is byte-for-byte identical on concept files.
        const desk2 = await createTestDesk("2026-12-16T10:00:00.000Z");
        await importBundle(desk2.changes, ACTOR, { dir: exportDir1 });
        await exportBundle(desk2.storage, { dir: exportDir2, clock: desk2.clock });
        const exportedFiles2 = await walkMarkdownFiles(exportDir2);

        const conceptFiles1 = exportedFiles1.filter(
          (f) => f.path !== "index.md" && f.path !== "log.md",
        );
        const conceptFiles2 = exportedFiles2.filter(
          (f) => f.path !== "index.md" && f.path !== "log.md",
        );
        expect(conceptFiles2).toEqual(conceptFiles1);
      });
    });
  }
});

describe("exportBundle features", () => {
  it("regenerates index.md by folder with section descriptions and okf_version 0.2", async () => {
    const desk = await createTestDesk();
    await importBundle(desk.changes, ACTOR, { dir: resolve(FIXTURES_DIR, "google-style") });

    const bundle = await renderBundle(desk.storage, {
      title: "Cloud Desk",
      description: "Internal cloud knowledge catalog.",
      sectionDescriptions: {
        concepts: "Core domain concepts.",
        "references/": "External documentation and specs.",
      },
      clock: desk.clock,
    });

    const index = bundle.files.get("index.md") ?? "";
    expect(parseRootIndexFrontmatter(index)).toEqual({
      okf_version: "0.2",
      title: "Cloud Desk",
      description: "Internal cloud knowledge catalog.",
    });
    expect(index).toContain("## concepts/\n\nCore domain concepts.\n");
    expect(index).toContain("## guides/\n\n- [Authoring OKF Concepts](guides/authoring.md)");
    expect(index).toContain("## references/\n\nExternal documentation and specs.\n");
    // Folder sections appear in alphabetical order.
    expect(index.indexOf("## concepts/")).toBeLessThan(index.indexOf("## guides/"));
    expect(index.indexOf("## guides/")).toBeLessThan(index.indexOf("## references/"));
  });

  it("regenerates log.md newest first with YYYY-MM-DD headings", async () => {
    const desk = await createTestDesk("2026-12-01T10:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "v1\n",
    });

    desk.clock.set("2026-12-02T14:30:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "v2\n",
      expected_version: 1,
    });

    desk.clock.set("2026-12-05T08:15:00.000Z");
    await desk.changes.write("agent:sales", {
      id: "customers/acme",
      type: "Customer",
      title: "ACME",
      body: "Customer profile.\n",
    });

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const log = bundle.files.get("log.md") ?? "";

    const h5 = log.indexOf("## 2026-12-05");
    const h2 = log.indexOf("## 2026-12-02");
    const h1 = log.indexOf("## 2026-12-01");
    expect(h5).toBeGreaterThan(0);
    expect(h2).toBeGreaterThan(h5);
    expect(h1).toBeGreaterThan(h2);
    expect(log).toContain("`08:15:00Z` **concept.written** [customers/acme](customers/acme.md)");
    expect(log).toContain("`14:30:00Z` **concept.written** [company/pricing](company/pricing.md)");
  });

  it("supports asOf (change id, tag, ISO date, and date before first change)", async () => {
    const desk = await createTestDesk("2026-12-01T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing v1",
      body: "10% max discount.\n",
    });
    await desk.changes.tag(ACTOR, "v1-release");

    desk.clock.set("2026-12-03T12:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing v2",
      body: "15% max discount.\n",
      expected_version: 1,
    });
    await desk.changes.write(ACTOR, {
      id: "company/refunds",
      type: "Policy",
      title: "Refunds",
      body: "30 days.\n",
    });

    // asOf by change id
    const atC1 = await renderBundle(desk.storage, { asOf: "c-1", clock: desk.clock });
    expect(atC1.asOfChange).toBe("c-1");
    expect(atC1.concepts).toBe(1);
    expect(atC1.files.has("company/refunds.md")).toBe(false);
    expect(parseConceptFile(atC1.files.get("company/pricing.md") ?? "").document.body).toBe(
      "10% max discount.\n",
    );
    expect(atC1.files.get("log.md")).toContain("## 2026-12-01");
    expect(atC1.files.get("log.md")).not.toContain("## 2026-12-03");

    // asOf by tag
    const atTag = await renderBundle(desk.storage, { asOf: "v1-release", clock: desk.clock });
    expect(atTag.asOfChange).toBe("c-1");
    expect(atTag.concepts).toBe(1);

    // asOf by ISO date (same timestamp c-2 vs c-3: c-2 only has pricing v2, not refunds)
    const atC2 = await renderBundle(desk.storage, { asOf: "c-2", clock: desk.clock });
    expect(atC2.concepts).toBe(1);
    expect(atC2.files.has("company/refunds.md")).toBe(false);
    expect(atC2.files.get("log.md")).not.toContain("company/refunds");
    expect(parseConceptFile(atC2.files.get("company/pricing.md") ?? "").document.body).toBe(
      "15% max discount.\n",
    );

    const atDate = await renderBundle(desk.storage, { asOf: "2026-12-01", clock: desk.clock });
    expect(atDate.asOfChange).toBe("c-1");
    expect(atDate.concepts).toBe(1);

    // Date before first change yields empty concept list, valid index.md and log.md.
    const beforeAll = await renderBundle(desk.storage, { asOf: "2026-11-01", clock: desk.clock });
    expect(beforeAll.asOfChange).toBeUndefined();
    expect(beforeAll.concepts).toBe(0);
    expect(beforeAll.events).toBe(0);
    expect(parseRootIndexFrontmatter(beforeAll.files.get("index.md") ?? "").okf_version).toBe(
      "0.2",
    );
    expect(beforeAll.files.get("log.md")).toContain("No events recorded.");

    // Unknown asOf throws NOT_FOUND.
    expect(
      await errorCode(() => renderBundle(desk.storage, { asOf: "c-999", clock: desk.clock })),
    ).toBe("NOT_FOUND");
  });

  it("excludes drafts by default and includes them when includeDrafts is true", async () => {
    const desk = await createTestDesk("2026-12-01T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/published",
      type: "Policy",
      title: "Published Policy",
      body: "Public.\n",
      status: "published",
    });
    await desk.changes.write("agent:sales", {
      id: "company/secret-draft",
      type: "Policy",
      title: "Draft Policy",
      body: "Not ready yet.\n",
      status: "draft",
    });

    const withoutDrafts = await renderBundle(desk.storage, { clock: desk.clock });
    expect(withoutDrafts.concepts).toBe(1);
    expect(withoutDrafts.files.has("company/published.md")).toBe(true);
    expect(withoutDrafts.files.has("company/secret-draft.md")).toBe(false);
    expect(withoutDrafts.files.get("index.md")).not.toContain("company/secret-draft");
    expect(withoutDrafts.files.get("log.md")).not.toContain("company/secret-draft");

    const withDrafts = await renderBundle(desk.storage, {
      includeDrafts: true,
      clock: desk.clock,
    });
    expect(withDrafts.concepts).toBe(2);
    expect(withDrafts.files.has("company/secret-draft.md")).toBe(true);
    expect(withDrafts.files.get("index.md")).toContain(
      "- [Draft Policy](company/secret-draft.md) *(draft)*",
    );
    expect(withDrafts.files.get("log.md")).toContain("company/secret-draft");
    const draftDoc = parseConceptFile(
      withDrafts.files.get("company/secret-draft.md") ?? "",
    ).document;
    expect(draftDoc.loredesk?.status).toBe("draft");

    // Draft at c-2, published at c-3: asOf c-2 respects includeDrafts too.
    desk.clock.set("2026-12-02T10:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/secret-draft",
      type: "Policy",
      body: "Ready now.\n",
      status: "published",
      expected_version: 1,
    });
    const asOfDraft = await renderBundle(desk.storage, { asOf: "c-2", clock: desk.clock });
    expect(asOfDraft.files.has("company/secret-draft.md")).toBe(false);
    const asOfDraftIncluded = await renderBundle(desk.storage, {
      asOf: "c-2",
      includeDrafts: true,
      clock: desk.clock,
    });
    expect(asOfDraftIncluded.files.has("company/secret-draft.md")).toBe(true);
  });

  it("renders deleted concepts cleanly in log.md without broken links", async () => {
    const desk = await createTestDesk("2026-12-01T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "notes/temp",
      type: "Note",
      title: "Temp",
      body: "Temporary.\n",
    });
    desk.clock.set("2026-12-02T09:00:00.000Z");
    await desk.changes.delete(ACTOR, { id: "notes/temp" });

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    expect(bundle.concepts).toBe(0);
    const log = bundle.files.get("log.md") ?? "";
    expect(log).toContain("`notes/temp`");
    expect(log).not.toContain("[notes/temp](notes/temp.md)");
    expect(log).toContain("deleted");
  });

  it("round-trips projects and tasks with hierarchy, dependencies and refs", async () => {
    const desk1 = await createTestDesk("2026-12-10T09:00:00.000Z");
    const projects = new ProjectService({ changes: desk1.changes });
    const tasks = new TaskService({ changes: desk1.changes });

    await projects.projectCreate(ACTOR, {
      slug: "q1-launch",
      title: "Q1 Launch",
      goal: "Ship v0.1 cleanly.\n",
      owner: ACTOR,
      kinds: ["epic", "story", "task"],
    });
    const epic = await tasks.taskCreate(ACTOR, {
      title: "OKF Support",
      body: "Implement import and export.\n",
      project: "projects/q1-launch",
      kind: "epic",
    });
    const t1 = await tasks.taskCreate("agent:dev", {
      title: "Build import",
      body: "See [Q1 Launch](../projects/q1-launch.md).\n",
      project: "projects/q1-launch",
      kind: "task",
      parent: epic.id,
      assignee: "agent:dev",
      priority: 1,
      due: "2026-12-18",
      refs: [{ type: "branch", name: "feat/okf-import" }],
    });
    const t2 = await tasks.taskCreate("agent:dev", {
      title: "Build export",
      body: "Depends on import.\n",
      project: "projects/q1-launch",
      kind: "task",
      parent: epic.id,
      depends_on: [t1.id],
      priority: 2,
    });

    await withTempDir(async (dir) => {
      const export1Dir = join(dir, "exp1");
      const export2Dir = join(dir, "exp2");
      await exportBundle(desk1.storage, { dir: export1Dir, clock: desk1.clock });

      const desk2 = await createTestDesk("2026-12-11T09:00:00.000Z");
      const imp = await importBundle(desk2.changes, ACTOR, { dir: export1Dir });
      expect(imp.warnings).toEqual([]);
      expect(imp.created).toBe(4);

      const read2 = await desk2.changes.read({
        ids: ["projects/q1-launch", epic.id, t1.id, t2.id],
      });
      const byId = new Map(read2.concepts.map((c) => [c.id, c]));
      expect(byId.get("projects/q1-launch")?.project).toEqual({
        state: "active",
        owner: ACTOR,
        kinds: ["epic", "story", "task"],
      });
      expect(byId.get(epic.id)?.task?.children?.total).toBe(2);
      expect(byId.get(t1.id)?.task?.refs).toEqual([{ type: "branch", name: "feat/okf-import" }]);
      expect(byId.get(t2.id)?.task?.depends_on).toEqual([t1.id]);
      expect(byId.get(t2.id)?.task?.ready).toBe(false);

      await exportBundle(desk2.storage, { dir: export2Dir, clock: desk2.clock });
      const files1 = await walkMarkdownFiles(export1Dir);
      const files2 = await walkMarkdownFiles(export2Dir);
      expect(structuralDiff(files1, files2)).toEqual({
        missingFiles: [],
        extraFiles: [],
        fileDiffs: [],
      });
    });
  });

  it("round-trips section descriptions through OKF import, orient, and export", async () => {
    // 1. google-style fixture carries section descriptions in root index.md.
    const desk1 = await createTestDesk("2026-12-16T09:00:00.000Z");
    await importBundle(desk1.changes, ACTOR, { dir: resolve(FIXTURES_DIR, "google-style") });

    const inbox1 = new InboxService({
      storage: desk1.storage,
      clock: desk1.clock,
      changes: desk1.changes,
    });
    const oriented1 = await inbox1.orient(ACTOR);
    expect(oriented1.sections).toEqual([
      { path: "concepts", concepts: 1, description: "Core domain definitions." },
      { path: "guides", concepts: 1, description: "Practical how-to guides." },
      {
        path: "references",
        concepts: 2,
        description: "External specifications and vendor documentation.",
      },
    ]);

    // Export without explicit sectionDescriptions uses stored descriptions from DB.
    const rendered1 = await renderBundle(desk1.storage, { clock: desk1.clock });
    const exportedIndex1 = rendered1.files.get("index.md") ?? "";
    expect(exportedIndex1).toContain("## concepts/\n\nCore domain definitions.\n");
    expect(exportedIndex1).toContain("## guides/\n\nPractical how-to guides.\n");
    expect(exportedIndex1).toContain(
      "## references/\n\nExternal specifications and vendor documentation.\n",
    );

    // 2. Re-importing the exported files (plus a nested folder/index.md) preserves descriptions.
    const desk2 = await createTestDesk("2026-12-16T10:00:00.000Z");
    const filesForDesk2 = [
      ...[...rendered1.files.entries()].map(([path, content]) => ({ path, content })),
      {
        path: "ops/index.md",
        content: "---\ntitle: Operations\ndescription: Runbooks and on-call procedures.\n---\n",
      },
      {
        path: "ops/runbook.md",
        content: "---\ntype: Runbook\ntitle: DB Failover\n---\nSteps.\n",
      },
    ];
    await importFiles(desk2.changes, ACTOR, filesForDesk2);

    const inbox2 = new InboxService({
      storage: desk2.storage,
      clock: desk2.clock,
      changes: desk2.changes,
    });
    const oriented2 = await inbox2.orient(ACTOR);
    expect(oriented2.sections).toEqual([
      { path: "concepts", concepts: 1, description: "Core domain definitions." },
      { path: "guides", concepts: 1, description: "Practical how-to guides." },
      { path: "ops", concepts: 1, description: "Runbooks and on-call procedures." },
      {
        path: "references",
        concepts: 2,
        description: "External specifications and vendor documentation.",
      },
    ]);

    const rendered2 = await renderBundle(desk2.storage, { clock: desk2.clock });
    expect(rendered2.files.get("index.md")).toContain(
      "## ops/\n\nRunbooks and on-call procedures.\n",
    );
  });
});
