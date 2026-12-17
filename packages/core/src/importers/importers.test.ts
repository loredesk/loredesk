import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphService } from "../graph/graph-service.js";
import { createTestDesk } from "../testing.js";
import { convertNotion, convertObsidian, importFrom } from "./index.js";
import { buildTestZip } from "./test-zip.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../../../../fixtures/importers");
const ACTOR = "human:patryk";

describe("importers (Obsidian, Notion, Confluence)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("imports Obsidian vault fixture with preserved wikilinks, tags, frontmatter, idempotency, and revert", async () => {
    const desk = await createTestDesk();
    const vaultDir = resolve(FIXTURES_DIR, "obsidian-vault");

    const res = await importFrom(desk.changes, ACTOR, {
      source: "obsidian",
      path: vaultDir,
    });

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(4);
    expect(res.updated).toBe(0);
    expect(res.unchanged).toBe(0);
    expect(res.concepts).toEqual([
      "architecture",
      "guides/api-guide",
      "projects/roadmap",
      "welcome",
    ]);
    expect(res.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);
    expect(res.skipped_sources).toEqual([
      { path: "Board.canvas", reason: "Obsidian .canvas file is not imported" },
      { path: "assets/diagram.png", reason: "attachment (binary files are not imported)" },
    ]);

    // Verify single `import` change row with expected default log message.
    const changes = await desk.storage.all<{ id: number; kind: string; message: string }>(
      "SELECT id, kind, message FROM changes",
    );
    expect(changes).toEqual([{ id: 1, kind: "import", message: "import obsidian obsidian-vault" }]);

    const read = await desk.changes.read({ ids: res.concepts, with_backlinks: true });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));

    const welcome = byId.get("welcome");
    expect(welcome?.title).toBe("Welcome to Acme Vault");
    expect(welcome?.tags).toEqual(["handbook", "overview", "onboarding", "team/core"]);
    expect(welcome?.extra).toEqual({ custom_priority: "high" });
    expect(welcome?.links).toEqual(["architecture", "guides/api-guide", "projects/roadmap"]);
    expect(welcome?.body).toContain("[attachment: diagram.png]");
    expect(welcome?.body).toContain("[[NotALink]] and #not-a-tag");
    expect(welcome?.body).toContain("`[[AlsoNotALink]]`");

    const arch = byId.get("architecture");
    expect(arch?.title).toBe("Architecture");
    expect(arch?.tags).toEqual(["engineering", "architecture"]);
    expect(arch?.extra).toEqual({
      aliases: ["SysDesign", "Core Architecture"],
      owner: "platform-team",
    });
    expect(arch?.links).toEqual(["welcome"]);

    const roadmap = byId.get("projects/roadmap");
    expect(roadmap?.tags).toEqual(["planning", "q1", "roadmap"]);
    expect(roadmap?.links).toEqual(["guides/api-guide"]);
    expect(roadmap?.body).toContain("[attachment: diagram.png]");

    const apiGuide = byId.get("guides/api-guide");
    expect(apiGuide?.type).toBe("Guide");
    expect(apiGuide?.title).toBe("REST & MCP API Guide");
    expect(apiGuide?.links).toEqual(["architecture"]);

    // Verify links exist in graph query API.
    const graph = new GraphService({ storage: desk.storage });
    const graphRes = await graph.getGraph({});
    expect(graphRes.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "welcome", target: "architecture" }),
        expect.objectContaining({ source: "welcome", target: "guides/api-guide" }),
        expect.objectContaining({ source: "welcome", target: "projects/roadmap" }),
        expect.objectContaining({ source: "projects/roadmap", target: "guides/api-guide" }),
      ]),
    );

    // Idempotency: importing the same source again creates 0, updates 0, unchanged = 4, no new change.
    const second = await importFrom(desk.changes, ACTOR, {
      source: "obsidian",
      path: vaultDir,
    });
    expect(second.change).toBeUndefined();
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(4);

    // One revert undoes the entire import.
    const reverted = await desk.changes.revert(ACTOR, "c-1");
    expect(reverted.reverted.map((r) => r.id).sort()).toEqual(res.concepts);
    const afterRevert = await desk.changes.read({ ids: res.concepts });
    expect(afterRevert.concepts).toEqual([]);
  });

  it("reports unresolved Obsidian wikilinks as BROKEN_LINK warnings without failing import", async () => {
    const desk = await createTestDesk();
    const converted = convertObsidian([
      { path: "Note.md", bytes: new TextEncoder().encode("Link to [[Missing Page]] here.\n") },
    ]);
    const res = await importFrom(desk.changes, ACTOR, {
      source: "obsidian",
      path: await (async () => {
        const dir = await mkdtemp(join(tmpdir(), "loredesk-obs-broken-"));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        await writeFile(join(dir, "Note.md"), "Link to [[Missing Page]] here.\n");
        return dir;
      })(),
    });
    expect(converted.files).toHaveLength(1);
    expect(res.concepts).toEqual(["note"]);
    expect(res.warnings).toEqual([
      expect.objectContaining({ code: "BROKEN_LINK", target: "missing-page" }),
    ]);
  });

  it("imports Notion fixture folder with stripped hex ids, CSV tables, row links, properties, idempotency, and revert", async () => {
    const desk = await createTestDesk();
    const notionDir = resolve(FIXTURES_DIR, "notion-export");

    const res = await importFrom(desk.changes, ACTOR, {
      source: "notion",
      path: notionDir,
    });

    expect(res.change).toBe("c-1");
    expect(res.created).toBe(5);
    expect(res.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);
    expect(res.concepts).toEqual([
      "engineering-handbook",
      "engineering-handbook/onboarding-checklist",
      "sprint-board",
      "sprint-board/document-api",
      "sprint-board/harden-auth-flow",
    ]);
    expect(res.skipped_sources).toEqual([
      {
        path: "Engineering Handbook 0123456789abcdef0123456789abcdef/logo.png",
        reason: "attachment (binary files are not imported)",
      },
    ]);

    const read = await desk.changes.read({ ids: res.concepts });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));

    const handbook = byId.get("engineering-handbook");
    expect(handbook?.title).toBe("Engineering Handbook");
    expect(handbook?.body).not.toMatch(/^# Engineering Handbook/m);
    expect(handbook?.links).toEqual(["engineering-handbook/onboarding-checklist", "sprint-board"]);
    expect(handbook?.body).toContain("https://www.notion.so/acme/public-roadmap");
    expect(handbook?.body).toContain("[attachment: logo.png]");

    const auth = byId.get("sprint-board/harden-auth-flow");
    expect(auth?.title).toBe("Harden Auth Flow");
    expect(auth?.tags).toEqual(["security", "auth"]);
    expect(auth?.extra).toEqual({ notion: { Status: "In Progress", Owner: "Alex" } });
    expect(auth?.links).toEqual(["engineering-handbook"]);

    const board = byId.get("sprint-board");
    expect(board?.title).toBe("Sprint Board");
    expect(board?.links).toEqual(["sprint-board/harden-auth-flow", "sprint-board/document-api"]);
    expect(board?.body).toContain("Covers OAuth, tokens \\| sessions");
    expect(board?.body).toContain('Line one Line two with "quotes"');

    // Idempotency
    const second = await importFrom(desk.changes, ACTOR, {
      source: "notion",
      path: notionDir,
    });
    expect(second.change).toBeUndefined();
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(5);

    // Revert
    await desk.changes.revert(ACTOR, "c-1");
    const afterRevert = await desk.changes.read({ ids: res.concepts });
    expect(afterRevert.concepts).toEqual([]);
  });

  it("handles Notion _all.csv precedence, HTML export skip reason, and nested Part-1.zip archives", async () => {
    const converted = convertNotion([
      { path: "Page.html", bytes: new TextEncoder().encode("<html></html>") },
      {
        path: "Tasks 0123456789abcdef0123456789abcdef.csv",
        bytes: new TextEncoder().encode("Name\nA\n"),
      },
      {
        path: "Tasks 0123456789abcdef0123456789abcdef_all.csv",
        bytes: new TextEncoder().encode("Name,Extra\nA,1\nB,2\n"),
      },
    ]);
    expect(converted.files.map((f) => f.path)).toEqual(["tasks.md"]);
    expect(converted.files[0]?.content).toContain("| B | 2 |");
    expect(converted.skipped).toEqual([
      {
        path: "Page.html",
        reason: "Notion HTML export is not supported, export as Markdown & CSV",
      },
      {
        path: "Tasks 0123456789abcdef0123456789abcdef.csv",
        reason: "superseded by _all.csv variant",
      },
    ]);

    // Nested Part-1.zip import via importFrom
    const dir = await mkdtemp(join(tmpdir(), "loredesk-notion-zip-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const part1 = buildTestZip([
      {
        name: "Home 0123456789abcdef0123456789abcdef.md",
        data: "# Home\n\nSee [Child](Home%200123456789abcdef0123456789abcdef/Child%2011111111111111111111111111111111.md).\n",
      },
      {
        name: "Home 0123456789abcdef0123456789abcdef/Child 11111111111111111111111111111111.md",
        data: "# Child\n\nHello from nested zip.\n",
      },
    ]);
    const outerZip = buildTestZip([{ name: "Export-123-Part-1.zip", data: part1, method: 0 }]);
    const zipPath = join(dir, "notion-export.zip");
    await writeFile(zipPath, outerZip);

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, { source: "notion", path: zipPath });
    expect(res.concepts).toEqual(["home", "home/child"]);
    expect(res.warnings).toEqual([]);
    const read = await desk.changes.read({ ids: ["home"] });
    expect(read.concepts[0]?.links).toEqual(["home/child"]);
  });

  it("imports Confluence space fixture with breadcrumbs, pageId links, HTML sanitization, idempotency, and revert", async () => {
    const desk = await createTestDesk();
    const spaceDir = resolve(FIXTURES_DIR, "confluence-space");

    const res = await importFrom(desk.changes, ACTOR, {
      source: "confluence",
      path: spaceDir,
    });

    expect((globalThis as Record<string, unknown>).__pwned).toBeUndefined();
    expect(res.change).toBe("c-1");
    expect(res.created).toBe(4);
    expect(res.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);
    expect(res.concepts).toEqual(["architecture", "architecture/auth-design", "eng", "runbooks"]);
    expect(res.skipped_sources).toEqual([
      {
        path: "ENG/attachments/1001/system-diagram.png",
        reason: "attachment (binary files are not imported)",
      },
    ]);

    const read = await desk.changes.read({ ids: res.concepts });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));

    const home = byId.get("eng");
    expect(home?.title).toBe("Engineering Home");
    expect(home?.links).toEqual(["architecture", "runbooks"]);

    const arch = byId.get("architecture");
    expect(arch?.title).toBe("Architecture");
    expect(arch?.links).toEqual(["architecture/auth-design"]);
    expect(arch?.body).toContain("[attachment: system-diagram.png]");
    expect(arch?.body).toContain("| Service | Role |");
    expect(arch?.body).toContain("```ts\nconst ok = true;\n```");
    expect(arch?.body).not.toContain("__pwned");
    expect(arch?.body).not.toContain("javascript:");
    expect(arch?.body).not.toContain("Created by Admin");
    expect(arch?.body).not.toContain("Attachments:");

    const auth = byId.get("architecture/auth-design");
    expect(auth?.title).toBe("Auth Design");
    expect(auth?.tags).toEqual(["security", "auth"]);
    expect(auth?.links).toEqual(["architecture", "runbooks"]);
    expect(auth?.body).toContain("[OAuth 2.1](https://example.com/oauth)");

    const runbooks = byId.get("runbooks");
    expect(runbooks?.links).toEqual(["architecture/auth-design"]);
    expect(runbooks?.body).toContain("> Always verify backups");

    // Verify Confluence edges in GraphService as well.
    const graph = new GraphService({ storage: desk.storage });
    const graphRes = await graph.getGraph({});
    expect(graphRes.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "eng", target: "architecture" }),
        expect.objectContaining({ source: "architecture", target: "architecture/auth-design" }),
        expect.objectContaining({ source: "architecture/auth-design", target: "architecture" }),
        expect.objectContaining({ source: "runbooks", target: "architecture/auth-design" }),
      ]),
    );

    // Idempotency
    const second = await importFrom(desk.changes, ACTOR, {
      source: "confluence",
      path: spaceDir,
    });
    expect(second.change).toBeUndefined();
    expect(second.unchanged).toBe(4);

    // Revert
    await desk.changes.revert(ACTOR, "c-1");
    expect((await desk.changes.read({ ids: res.concepts })).concepts).toEqual([]);
  });

  it("imports a Confluence .zip archive with custom defaultType and log message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-conf-zip-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const zip = buildTestZip([
      {
        name: "DOCS/index.html",
        data: "<html><head><title>DOCS : Docs Home</title></head><body><div id='main-content'><a href='Guide_10.html'>Guide</a></div></body></html>",
      },
      {
        name: "DOCS/Guide_10.html",
        data: "<html><head><title>DOCS : Guide</title></head><body><ol id='breadcrumbs'><li><a href='index.html'>Docs Home</a></li></ol><div id='main-content'><p>Body</p></div></body></html>",
      },
    ]);
    const zipPath = join(dir, "confluence.zip");
    await writeFile(zipPath, zip);

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, {
      source: "confluence",
      path: zipPath,
      defaultType: "WikiPage",
      log: "custom confluence import",
    });
    expect(res.concepts).toEqual(["docs", "guide"]);
    expect(res.warnings).toEqual([]);
    const read = await desk.changes.read({ ids: ["docs", "guide"] });
    expect(read.concepts.every((c) => c.type === "WikiPage")).toBe(true);
    expect(read.concepts[0]?.links).toEqual(["guide"]);
    const changes = await desk.storage.all<{ message: string }>("SELECT message FROM changes");
    expect(changes).toEqual([{ message: "custom confluence import" }]);
  });

  it("never follows symlinks in folder imports and reports them as skipped", async () => {
    const base = await mkdtemp(join(tmpdir(), "loredesk-symlink-"));
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const outsideDir = join(base, "outside");
    const vaultDir = join(base, "vault");
    await mkdir(outsideDir);
    await mkdir(vaultDir);
    await writeFile(join(outsideDir, "secret.md"), "TOP SECRET");
    await writeFile(join(vaultDir, "safe.md"), "# Safe Note\n");
    await symlink(join(outsideDir, "secret.md"), join(vaultDir, "linked-secret.md"));

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, { source: "obsidian", path: vaultDir });
    expect(res.concepts).toEqual(["safe"]);
    expect(res.skipped_sources).toEqual([
      { path: "linked-secret.md", reason: "symlink not followed" },
    ]);
  });

  it("resolves id collisions deterministically and avoids reserved segments (index/log)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-collision-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "Café.md"), "# Cafe 1\n");
    await writeFile(join(dir, "Cafe.md"), "# Cafe 2\n");
    await writeFile(join(dir, "index.md"), "# Index Note\n");
    await writeFile(join(dir, "log.md"), "# Log Note\n");

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, { source: "obsidian", path: dir });
    expect(res.concepts).toEqual(["cafe", "cafe-2", "index-page", "log-page"]);
    expect(res.warnings).toEqual([
      expect.objectContaining({ code: "ID_COLLISION", path: "Café.md" }),
    ]);
  });

  it("skips malicious zip-slip entries when importing a zip via importFrom", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-zipslip-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const zip = buildTestZip([
      { name: "../outside.md", data: "evil" },
      { name: "/abs.md", data: "evil" },
      { name: "C:\\win.md", data: "evil" },
      { name: "sym.md", data: "/etc/passwd", externalAttrs: 0o120777 << 16 },
      { name: "Good.md", data: "# Good\n\nSafe body.\n" },
    ]);
    const zipPath = join(dir, "vault.zip");
    await writeFile(zipPath, zip);

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, { source: "obsidian", path: zipPath });
    expect(res.concepts).toEqual(["good"]);
    expect(res.skipped_sources).toHaveLength(4);
    for (const item of res.skipped_sources) {
      expect(item.reason).toContain("unsafe path");
    }
  });
});
