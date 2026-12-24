import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphService } from "../graph/graph-service.js";
import { createTarGz } from "../okf/tar.js";
import { createTestDesk } from "../testing.js";
import {
  convertNotion,
  convertObsidian,
  detectImportSource,
  importFrom,
  readSource,
  stripNotionIdSuffix,
} from "./index.js";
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
    expect(welcome?.extra).toEqual({
      custom_priority: "high",
      provenance: {
        source: "obsidian",
        source_key: "obsidian:Welcome.md",
        source_path: "Welcome.md",
        imported_at: expect.any(String),
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
    });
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
      provenance: {
        source: "obsidian",
        source_key: "obsidian:Architecture.md",
        source_path: "Architecture.md",
        imported_at: expect.any(String),
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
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
    expect(auth?.extra).toEqual({
      notion: { Status: "In Progress", Owner: "Alex" },
      provenance: {
        source: "notion",
        source_key:
          "notion:Sprint Board 22222222222222222222222222222222/Harden Auth Flow 33333333333333333333333333333333.md",
        source_path:
          "Sprint Board 22222222222222222222222222222222/Harden Auth Flow 33333333333333333333333333333333.md",
        imported_at: expect.any(String),
        source_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
    });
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

  it("keeps first copy under base id and reports normalized duplicate ZIP paths in skipped_sources", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-zipdup-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const zip = buildTestZip([
      { name: "dup.md", data: "# Dup\n\nFirst root version.\n" },
      { name: "./dup.md", data: "# Dup\n\nSecond root duplicate.\n" },
      { name: "a/dup.md", data: "# Nested Dup\n\nFirst nested version.\n" },
      { name: "a//dup.md", data: "# Nested Dup\n\nDouble slash duplicate.\n" },
      { name: "a\\dup.md", data: "# Nested Dup\n\nBackslash duplicate.\n" },
    ]);
    const zipPath = join(dir, "dups.zip");
    await writeFile(zipPath, zip);

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, { source: "obsidian", path: zipPath });
    expect(res.concepts).toEqual(["a/dup", "dup"]);
    expect(res.warnings).toEqual([]);
    expect(res.skipped_sources).toEqual([
      { path: "a/dup.md", reason: 'duplicate path "a//dup.md" (same as "a/dup.md")' },
      { path: "a/dup.md", reason: 'duplicate path "a\\dup.md" (same as "a/dup.md")' },
      { path: "dup.md", reason: 'duplicate path "./dup.md" (same as "dup.md")' },
    ]);

    const read = await desk.changes.read({ ids: ["dup", "a/dup"] });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));
    expect(byId.get("dup")?.body).toContain("First root version.");
    expect(byId.get("dup")?.body).not.toContain("Second root duplicate.");
    expect(byId.get("a/dup")?.body).toContain("First nested version.");
  });

  it("handles 10,000 nested <div> elements in Confluence imports without crashing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-conf-deep-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const deepHtml = `<html><head><title>ENG : Deep Page</title></head><body><div id="main-content">${"<div>".repeat(10_000)}<p>Reached bottom safely</p>${"</div>".repeat(10_000)}</div></body></html>`;
    await writeFile(join(dir, "Deep_42.html"), deepHtml);

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, { source: "confluence", path: dir });
    expect(res.concepts).toEqual(["deep-page"]);
    const read = await desk.changes.read({ ids: ["deep-page"] });
    expect(read.concepts[0]?.body).toContain("Reached bottom safely");
  });

  it("neutralizes obfuscated URLs, raw unsafe anchors, and unsafe Notion CSV cells across all importers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-url-sec-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    // 1. Obsidian
    const obsDir = join(dir, "obs");
    await mkdir(obsDir);
    await writeFile(
      join(obsDir, "Links.md"),
      [
        "[js](javascript:alert(1))",
        "[angle](<javascript:alert(1)>)",
        "[nosemi](&#106avascript:alert(1))",
        "[hex](&#x6a;avascript:alert(1))",
        "[pct](%6a%61%76%61%73%63%72%69%70%74%3aalert(1))",
        "[proto](//evil.example)",
        "[bs](/\\evil.example)",
        "[pctbs](/%255cevil.example)",
        '<a href="javascript:alert(1)">RawAnchor</a>',
        '<a href="&#106avascript:alert(1)">RawEntity</a>',
        "[safe](https://example.com/ok)",
      ].join("\n"),
    );

    const obsDesk = await createTestDesk();
    await importFrom(obsDesk.changes, ACTOR, { source: "obsidian", path: obsDir });
    const obsBody = (await obsDesk.changes.read({ ids: ["links"] })).concepts[0]?.body ?? "";
    expect(obsBody).toContain(
      "js\nangle\nnosemi\nhex\npct\nproto\nbs\npctbs\nRawAnchor\nRawEntity",
    );
    expect(obsBody).not.toContain("js)");
    expect(obsBody).not.toContain("javascript:");
    expect(obsBody).not.toContain("evil.example");
    expect(obsBody).toContain("[safe](https://example.com/ok)");

    // 2. Notion (page + CSV database)
    const notionDir = join(dir, "notion");
    await mkdir(notionDir);
    await writeFile(
      join(notionDir, "Page 0123456789abcdef0123456789abcdef.md"),
      [
        "# Page",
        "",
        "[js](javascript:alert(1)) [angle](<&#106avascript:alert(1)>) [proto](//evil.example) [bs](/\\evil.example)",
        '<a href="javascript:alert(1)">RawNotion</a>',
        "[ok](https://example.com)",
      ].join("\n"),
    );
    await writeFile(
      join(notionDir, "DB 11111111111111111111111111111111.csv"),
      [
        "Name,Notes",
        '"Item 1","[x](javascript:alert(1)) | C:\\dir | <script>alert(1)</script><img src=x onerror=alert(1)> | <a href=""javascript:alert(1)"">raw</a> | <javascript:alert(1)> | [ok](https://example.com)"',
      ].join("\n"),
    );

    const notionDesk = await createTestDesk();
    await importFrom(notionDesk.changes, ACTOR, { source: "notion", path: notionDir });
    const notionPage = (await notionDesk.changes.read({ ids: ["page"] })).concepts[0]?.body ?? "";
    expect(notionPage).toContain("js angle proto bs\nRawNotion\n[ok](https://example.com)");
    expect(notionPage).not.toContain("js)");
    expect(notionPage).not.toContain("javascript:");
    expect(notionPage).not.toContain("evil.example");

    const notionDb = (await notionDesk.changes.read({ ids: ["db"] })).concepts[0]?.body ?? "";
    expect(notionDb).not.toContain("<script");
    expect(notionDb).not.toContain("onerror");
    expect(notionDb).not.toContain("javascript:");
    expect(notionDb).not.toContain("<img");
    expect(notionDb).toContain("C:\\\\dir");
    expect(notionDb).toContain("\\|");
    expect(notionDb).toContain("[ok](https://example.com)");
    expect(notionDb).toContain("raw");

    // 3. Confluence
    const confDir = join(dir, "conf");
    await mkdir(confDir);
    await writeFile(
      join(confDir, "Security_99.html"),
      `<html><head><title>ENG : Security</title></head><body><div id="main-content">
        <p><a href="&#106avascript:alert(1)">NoSemi</a></p>
        <p><a href="%6aavascript:alert(1)">Pct</a></p>
        <p><a href="//evil.example">Proto</a></p>
        <p><a href="/\\evil.example">BS</a></p>
        <p><a href="https://example.com/safe">Safe</a></p>
      </div></body></html>`,
    );

    const confDesk = await createTestDesk();
    await importFrom(confDesk.changes, ACTOR, { source: "confluence", path: confDir });
    const confBody = (await confDesk.changes.read({ ids: ["security"] })).concepts[0]?.body ?? "";
    expect(confBody).toContain("NoSemi");
    expect(confBody).toContain("Pct");
    expect(confBody).toContain("Proto");
    expect(confBody).toContain("BS");
    expect(confBody).toContain("[Safe](https://example.com/safe)");
    expect(confBody).not.toContain("javascript:");
    expect(confBody).not.toContain("evil.example");
  });

  it("strips Notion 32-hex suffixes with space, underscore, and hyphen separators while preserving bare 32-hex names", () => {
    const hex = "0123456789abcdef0123456789abcdef";
    const upperHex = "ABCDEF0123456789ABCDEF0123456789";

    expect(stripNotionIdSuffix(`Setup Guide ${hex}`)).toEqual({
      clean: "Setup Guide",
      notionId: hex,
    });
    expect(stripNotionIdSuffix(`Setup_Guide_${hex}`)).toEqual({
      clean: "Setup_Guide",
      notionId: hex,
    });
    expect(stripNotionIdSuffix(`setup-guide-${upperHex}`)).toEqual({
      clean: "setup-guide",
      notionId: upperHex.toLowerCase(),
    });
    expect(stripNotionIdSuffix(`Setup Guide  __-- ${hex}`)).toEqual({
      clean: "Setup Guide",
      notionId: hex,
    });

    // Bare 32-hex or separator-only prefix must never be stripped.
    expect(stripNotionIdSuffix(hex)).toEqual({ clean: hex });
    expect(stripNotionIdSuffix(`---${hex}`)).toEqual({ clean: `---${hex}` });
    expect(stripNotionIdSuffix(`___${hex}`)).toEqual({ clean: `___${hex}` });
    expect(stripNotionIdSuffix(`   ${hex}`)).toEqual({ clean: hex });
    // UUIDs with hyphens inside are not 32 contiguous hex chars.
    expect(stripNotionIdSuffix("Export-12345678-1234-1234-1234-123456789abc")).toEqual({
      clean: "Export-12345678-1234-1234-1234-123456789abc",
    });
  });

  it("enforces readSource maxDepth and skips deeply nested directories cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-maxdepth-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, "a", "b", "c"), { recursive: true });
    await writeFile(join(dir, "root.md"), "# Root\n");
    await writeFile(join(dir, "a", "level1.md"), "# Level 1\n");
    await writeFile(join(dir, "a", "b", "level2.md"), "# Level 2\n");
    await writeFile(join(dir, "a", "b", "c", "level3.md"), "# Level 3\n");

    const read = await readSource(dir, { maxDepth: 2 });
    expect(read.files.map((f) => f.path)).toEqual(["a/b/level2.md", "a/level1.md", "root.md"]);
    expect(read.skipped).toEqual([
      { path: "a/b/c", reason: "directory depth limit exceeded (max 2)" },
    ]);
  });

  it("auto-detects import sources across single files, folders, zips, and rejects symlinks", async () => {
    const base = await mkdtemp(join(tmpdir(), "loredesk-detect-"));
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const hex = "0123456789abcdef0123456789abcdef";

    // Single agent instruction files
    const claudePath = join(base, "CLAUDE.md");
    const agentsPath = join(base, "AGENTS.md");
    const cursorRulesPath = join(base, ".cursorrules");
    const copilotPath = join(base, "copilot-instructions.md");
    await writeFile(claudePath, "# Claude\n");
    await writeFile(agentsPath, "# Agents\n");
    await writeFile(cursorRulesPath, "Always test.\n");
    await writeFile(copilotPath, "# Copilot\n");
    expect(await detectImportSource(claudePath)).toBe("agents-md");
    expect(await detectImportSource(agentsPath)).toBe("agents-md");
    expect(await detectImportSource(cursorRulesPath)).toBe("agents-md");
    expect(await detectImportSource(copilotPath)).toBe("agents-md");

    // Plain single .md and .markdown files
    const plainMd = join(base, "notes.md");
    const plainMarkdown = join(base, "guide.markdown");
    await writeFile(plainMd, "# Notes\n");
    await writeFile(plainMarkdown, "# Guide\n");
    expect(await detectImportSource(plainMd)).toBe("markdown");
    expect(await detectImportSource(plainMarkdown)).toBe("markdown");

    // Unsupported single file extension
    const txtPath = join(base, "readme.txt");
    await writeFile(txtPath, "plain text");
    await expect(detectImportSource(txtPath)).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Missing path and NUL byte
    await expect(detectImportSource(join(base, "does-not-exist"))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(detectImportSource(`${base}\0bad`)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    // Zip files: Notion vs Markdown
    const notionZipPath = join(base, "notion.zip");
    await writeFile(notionZipPath, buildTestZip([{ name: `Home_${hex}.md`, data: "# Home\n" }]));
    expect(await detectImportSource(notionZipPath)).toBe("notion");

    const mdZipPath = join(base, "docs.zip");
    await writeFile(mdZipPath, buildTestZip([{ name: "Guide.md", data: "# Guide\n" }]));
    expect(await detectImportSource(mdZipPath)).toBe("markdown");

    // Markdown folder (uppercase / spaces / no frontmatter)
    const mdDir = join(base, "md-folder");
    await mkdir(mdDir);
    await writeFile(join(mdDir, "Getting Started.md"), "# Getting Started\n");
    expect(await detectImportSource(mdDir)).toBe("markdown");

    // Markdown folder with lowercase concept-id filenames but NO OKF frontmatter
    const plainLowerDir = join(base, "plain-lower");
    await mkdir(plainLowerDir);
    await writeFile(join(plainLowerDir, "overview.md"), "# Overview\n\nNo frontmatter here.\n");
    expect(await detectImportSource(plainLowerDir)).toBe("markdown");

    // Notion export folders (space, underscore, hyphen 32-hex)
    for (const [label, fileName] of [
      ["space", `Handbook ${hex}.md`],
      ["underscore", `Handbook_${hex}.md`],
      ["hyphen", `handbook-${hex}.md`],
    ] as const) {
      const notionDir = join(base, `notion-${label}`);
      await mkdir(notionDir);
      await writeFile(join(notionDir, fileName), "# Handbook\n");
      expect(await detectImportSource(notionDir)).toBe("notion");
    }

    // Obsidian vault (.obsidian directory)
    const obsDir = join(base, "obs-vault");
    await mkdir(join(obsDir, ".obsidian"), { recursive: true });
    await writeFile(join(obsDir, "Welcome.md"), "# Welcome\n");
    expect(await detectImportSource(obsDir)).toBe("obsidian");

    // OKF bundle with index.md
    const okfIndexDir = join(base, "okf-index");
    await mkdir(okfIndexDir);
    await writeFile(join(okfIndexDir, "index.md"), "# Index\n");
    await writeFile(join(okfIndexDir, "pricing.md"), "---\ntype: Policy\n---\nBody\n");
    expect(await detectImportSource(okfIndexDir)).toBe("okf");

    // OKF bundle without index.md, detected via type: frontmatter
    const okfFmDir = join(base, "okf-fm");
    await mkdir(okfFmDir);
    await writeFile(join(okfFmDir, "pricing.md"), "---\ntype: Policy\ntitle: Pricing\n---\nBody\n");
    expect(await detectImportSource(okfFmDir)).toBe("okf");

    // Symlink root rejection
    const linkPath = join(base, "symlink-docs");
    await symlink(mdDir, linkPath);
    await expect(detectImportSource(linkPath)).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Wrapped OKF .zip (via index.md and via OKF frontmatter) and .tar.gz / .tgz -> "okf"
    const okfZipIndexPath = join(base, "okf-wrapped-index.zip");
    await writeFile(
      okfZipIndexPath,
      buildTestZip([
        { name: "my-plan/index.md", data: "# Plan Index\n" },
        { name: "my-plan/concepts/arch.md", data: "# Arch\n" },
      ]),
    );
    expect(await detectImportSource(okfZipIndexPath)).toBe("okf");

    const okfZipFmPath = join(base, "okf-wrapped-fm.zip");
    await writeFile(
      okfZipFmPath,
      buildTestZip([
        {
          name: "my-plan/tasks/e01.md",
          data: "---\ntask:\n  state: open\n---\n\nTask body.\n",
        },
      ]),
    );
    expect(await detectImportSource(okfZipFmPath)).toBe("okf");

    const okfTarGzPath = join(base, "my-plan.tar.gz");
    await writeFile(
      okfTarGzPath,
      createTarGz(new Map([["my-plan/concepts/arch.md", "---\ntype: Concept\n---\n\nHi\n"]])),
    );
    expect(await detectImportSource(okfTarGzPath)).toBe("okf");

    const okfTgzPath = join(base, "my-plan.tgz");
    await writeFile(
      okfTgzPath,
      createTarGz(new Map([["my-plan/concepts/arch.md", "---\ntype: Concept\n---\n\nHi\n"]])),
    );
    expect(await detectImportSource(okfTgzPath)).toBe("okf");
  });

  it("strips single root wrapper directory for markdown .zip imports and preserves internal links", async () => {
    const base = await mkdtemp(join(tmpdir(), "loredesk-md-zip-wrap-"));
    cleanups.push(() => rm(base, { recursive: true, force: true }));

    const zipPath = join(base, "my-notes.zip");
    await writeFile(
      zipPath,
      buildTestZip([
        { name: "my-notes/guide.md", data: "# Guide\n\nSee [Ref](sub/ref.md).\n" },
        { name: "my-notes/sub/ref.md", data: "# Ref\n\nBack to [Guide](../guide.md).\n" },
        { name: "__MACOSX/my-notes/._guide.md", data: "junk" },
      ]),
    );

    const desk = await createTestDesk();
    const res = await importFrom(desk.changes, ACTOR, {
      source: "markdown",
      path: zipPath,
    });
    expect(res.created).toBe(2);
    expect(res.concepts).toEqual(["guide", "sub/ref"]);
    expect(res.warnings.filter((w) => w.code === "BROKEN_LINK")).toEqual([]);

    const read = await desk.changes.read({ ids: ["guide", "sub/ref"] });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));
    expect(byId.get("guide")?.links).toEqual(["sub/ref"]);
    expect(byId.get("sub/ref")?.links).toEqual(["guide"]);
  });
});
