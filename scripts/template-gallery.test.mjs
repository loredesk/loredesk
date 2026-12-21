import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkTemplateGallery, loadTemplates, renderTemplateGallery } from "./template-gallery.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(rootDir, "scripts/template-gallery.mjs");

describe("template gallery generator", () => {
  /** @type {Array<() => Promise<void>>} */
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("keeps committed docs/templates.md up to date (--check passes)", () => {
    const check = checkTemplateGallery(rootDir);
    expect(check.ok).toBe(true);

    const cli = spawnSync(process.execPath, [scriptPath, "--check"], {
      cwd: rootDir,
      encoding: "utf8",
    });
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("docs/templates.md is up to date");
  });

  it("lists every template directory with its title, description, init command, and sample tasks", () => {
    const templateDirs = readdirSync(join(rootDir, "templates"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    expect(templateDirs).toEqual([
      "business",
      "dev",
      "maintainer",
      "personal",
      "product-research",
      "research",
      "saas-engineering",
      "sales",
      "solo-founder",
      "support",
    ]);

    const templates = loadTemplates(rootDir);
    expect(templates.map((t) => t.name)).toEqual(templateDirs);

    const gallery = readFileSync(join(rootDir, "docs/templates.md"), "utf8");
    for (const tpl of templates) {
      expect(gallery).toContain(`## ${tpl.manifest.title} (\`${tpl.name}\`)`);
      expect(gallery).toContain(tpl.manifest.description);
      expect(gallery).toContain(`npx loredesk init --template ${tpl.name}`);
      for (const task of tpl.manifest.sample_tasks) {
        expect(gallery).toContain(task.title);
      }
      expect(tpl.sections.length).toBeGreaterThan(0);
      for (const section of tpl.sections) {
        expect(gallery).toContain(`**\`${section.folder}/\`**`);
      }
    }
    expect(gallery).toContain("## Contributing a community template");
  });

  it("produces deterministic output across repeated runs", () => {
    const first = renderTemplateGallery(rootDir);
    const second = renderTemplateGallery(rootDir);
    expect(first).toBe(second);
  });

  it("detects stale docs/templates.md in check mode", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "loredesk-gallery-stale-"));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));

    await cp(join(rootDir, "templates"), join(tempRoot, "templates"), { recursive: true });
    await cp(join(rootDir, "docs/templates.md"), join(tempRoot, "docs/templates.md"));
    expect(checkTemplateGallery(tempRoot).ok).toBe(true);

    await writeFile(join(tempRoot, "docs/templates.md"), "# Stale gallery\n", "utf8");
    expect(checkTemplateGallery(tempRoot).ok).toBe(false);
    expect(existsSync(join(tempRoot, "docs/templates.md"))).toBe(true);
  });
});
