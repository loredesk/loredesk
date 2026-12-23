#!/usr/bin/env node
// Generates docs/templates.md from templates/*/loredesk.template.json and index.md.
//
// Usage:
//   node scripts/template-gallery.mjs          # regenerate docs/templates.md
//   node scripts/template-gallery.mjs --check  # exit non-zero if docs/templates.md is stale

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST_FILE = "loredesk.template.json";
const GALLERY_REL_PATH = "docs/templates.md";
const TEMPLATES_REL_PATH = "templates";

/**
 * Deterministic ASCII-order comparator so output never varies by OS locale.
 * @param {string} a
 * @param {string} b
 */
function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Recursively lists concept `.md` files relative to `templateDir`, excluding `index.md` and `log.md`.
 * @param {string} templateDir
 * @param {string} [prefix]
 * @returns {string[]}
 */
function collectConceptFiles(templateDir, prefix = "") {
  const dir = prefix ? join(templateDir, prefix) : templateDir;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    compareStrings(a.name, b.name),
  );
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectConceptFiles(templateDir, rel));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      if (rel === "index.md" || rel === "log.md") continue;
      files.push(rel);
    }
  }
  return files;
}

/**
 * Parses `index.md` into top-level knowledge sections (excluding `tasks/`), preserving each
 * concept's title, relative path, and one-line description.
 * @param {string} indexContent
 * @returns {Array<{ folder: string, concepts: Array<{ title: string, path: string, description: string }> }>}
 */
export function parseIndexSections(indexContent) {
  /** @type {Map<string, Array<{ title: string, path: string, description: string }>>} */
  const byTopFolder = new Map();
  let currentFolder = "";

  for (const rawLine of indexContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    const headingMatch = /^##\s+(.+?)\/?\s*$/.exec(line);
    if (headingMatch) {
      currentFolder = headingMatch[1].replace(/^\/+|\/+$/g, "");
      continue;
    }

    const itemMatch = /^-\s+\[([^\]]+)\]\(([^)]+)\)(?:\s+—\s+(.+))?$/.exec(line);
    if (!itemMatch) continue;

    const title = itemMatch[1].trim();
    const conceptPath = itemMatch[2].trim();
    const description = (itemMatch[3] ?? "").trim();

    const topFolder =
      (conceptPath.includes("/") ? conceptPath.split("/")[0] : currentFolder.split("/")[0]) || "";
    if (!topFolder || topFolder === "tasks") continue;

    let list = byTopFolder.get(topFolder);
    if (!list) {
      list = [];
      byTopFolder.set(topFolder, list);
    }
    list.push({ title, path: conceptPath, description });
  }

  return [...byTopFolder.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([folder, concepts]) => ({
      folder,
      concepts: concepts.sort((a, b) => compareStrings(a.path, b.path)),
    }));
}

/**
 * Formats manifest `recommended_flags` (snake_case) into CLI arguments (`--kebab-case`).
 * @param {Record<string, string | boolean | number> | undefined} flags
 * @returns {string[]}
 */
export function formatRecommendedFlags(flags) {
  if (!flags) return [];
  /** @type {string[]} */
  const args = [];
  for (const key of Object.keys(flags).sort(compareStrings)) {
    const value = flags[key];
    if (value === undefined || value === false) continue;
    const flagName = `--${key.replaceAll("_", "-")}`;
    if (value === true) {
      args.push(flagName);
    } else {
      args.push(`${flagName} ${String(value)}`);
    }
  }
  return args;
}

/**
 * Discovers and loads metadata for every starter template under `templates/`.
 * @param {string} rootDir
 */
export function loadTemplates(rootDir) {
  const templatesDir = join(rootDir, TEMPLATES_REL_PATH);
  const dirs = readdirSync(templatesDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory() || entry.name.startsWith(".")) return false;
      return existsSync(join(templatesDir, entry.name, MANIFEST_FILE));
    })
    .map((entry) => entry.name)
    .sort(compareStrings);

  return dirs.map((name) => {
    const dir = join(templatesDir, name);
    const manifestPath = join(dir, MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name !== name) {
      throw new Error(
        `Template manifest name '${String(manifest.name)}' does not match directory '${name}'`,
      );
    }

    const indexPath = join(dir, "index.md");
    const indexContent = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
    const sections = parseIndexSections(indexContent);
    const conceptFiles = collectConceptFiles(dir);
    const taskCount = conceptFiles.filter((file) => file.startsWith("tasks/")).length;

    return {
      name,
      manifest,
      conceptCount: conceptFiles.length,
      taskCount,
      sections,
    };
  });
}

/**
 * Renders the complete Markdown contents of `docs/templates.md`.
 * @param {string} rootDir
 * @returns {string}
 */
export function renderTemplateGallery(rootDir) {
  const templates = loadTemplates(rootDir);
  /** @type {string[]} */
  const lines = [
    "<!-- Generated by scripts/template-gallery.mjs. Do not edit by hand; run `pnpm templates:gallery` to regenerate. -->",
    "",
    "# Loredesk Template Gallery",
    "",
    "Starter templates give you a ready-to-use Loredesk desk in one command. Each template is a valid OKF v0.2 bundle with realistic example concepts, a project, sample tasks, suggested actors, and recommended flags.",
    "",
    "```bash",
    "npx loredesk init --template <name>",
    "```",
    "",
    "## Available Templates",
    "",
    "| Template | Title | Concepts | Tasks | Task kinds | Recommended flags |",
    "|---|---|---|---|---|---|",
  ];

  for (const tpl of templates) {
    const kinds = tpl.manifest.project_kinds.map((k) => `\`${k}\``).join(" → ");
    const flags = formatRecommendedFlags(tpl.manifest.recommended_flags);
    const flagCell = flags.length > 0 ? flags.map((f) => `\`${f}\``).join(", ") : "*(defaults)*";
    const anchor = `#${tpl.name}`;
    lines.push(
      `| [\`${tpl.name}\`](${anchor}) | ${tpl.manifest.title} | ${tpl.conceptCount} | ${tpl.taskCount} | ${kinds} | ${flagCell} |`,
    );
  }

  for (const tpl of templates) {
    const flags = formatRecommendedFlags(tpl.manifest.recommended_flags);
    const flagSummary =
      flags.length > 0 ? flags.map((f) => `\`${f}\``).join(", ") : "None (default server settings)";
    const kinds = tpl.manifest.project_kinds.map((k) => `\`${k}\``).join(" → ");
    const actors = tpl.manifest.suggested_actors.map((a) => `\`${a.id}\` (${a.name})`).join(", ");

    lines.push(
      "",
      "---",
      "",
      `<a id="${tpl.name}"></a>`,
      "",
      `## ${tpl.manifest.title} (\`${tpl.name}\`)`,
      "",
      tpl.manifest.description,
      "",
      "```bash",
      `npx loredesk init --template ${tpl.name}`,
      "```",
      "",
      `- **Name:** \`${tpl.name}\``,
      `- **Size:** ${tpl.conceptCount} concepts (${tpl.taskCount} tasks)`,
      `- **Task kinds:** ${kinds}`,
      `- **Suggested actors:** ${actors}`,
      `- **Recommended flags:** ${flagSummary}`,
      "",
      "### Knowledge sections",
      "",
    );

    for (const section of tpl.sections) {
      lines.push(`- **\`${section.folder}/\`**`);
      for (const concept of section.concepts) {
        const desc = concept.description ? ` — ${concept.description}` : "";
        lines.push(`  - [${concept.title}](../templates/${tpl.name}/${concept.path})${desc}`);
      }
    }

    lines.push("", "### Sample tasks", "");
    for (const task of tpl.manifest.sample_tasks) {
      lines.push(`- [${task.title}](../templates/${tpl.name}/${task.id}.md) (\`${task.id}\`)`);
    }
  }

  lines.push(
    "",
    "---",
    "",
    "## Contributing a community template",
    "",
    "Community templates are welcome via pull request:",
    "",
    "1. Create a directory at `templates/<name>/` (lowercase slug matching `^[a-z0-9][a-z0-9-_]*$`) with a `loredesk.template.json` manifest whose `name` matches the directory name.",
    '2. Follow the OKF v0.2 bundle format: an `index.md` (`okf_version: "0.2"`) linking every concept, Markdown concepts with YAML frontmatter and relative links, at least one `Project` concept, and sample tasks under `tasks/` (`type: Task`, `task:` frontmatter block, ids like `tasks/t-xxxxxx` with 6 characters after `t-`, and no path segment named `index` or `log`).',
    "3. Keep all content published (no `loredesk.status: draft`) and strictly fictional—no real personal data, customer data, secrets, API tokens, or placeholder lorem ipsum.",
    "4. Regenerate this gallery page with `pnpm templates:gallery` and verify everything passes (manifest validation, zero import warnings, clean OKF round-trip, and e2e checks) with `pnpm check`.",
    "5. Open a pull request describing the workflow your template models.",
    "",
  );

  return lines.join("\n");
}

/**
 * Checks whether the committed `docs/templates.md` matches the generated output.
 * @param {string} rootDir
 * @returns {{ ok: boolean, galleryPath: string, expected: string, actual: string | null }}
 */
export function checkTemplateGallery(rootDir) {
  const galleryPath = join(rootDir, GALLERY_REL_PATH);
  const expected = renderTemplateGallery(rootDir);
  const actual = existsSync(galleryPath) ? readFileSync(galleryPath, "utf8") : null;
  return {
    ok: actual === expected,
    galleryPath,
    expected,
    actual,
  };
}

function main() {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = new Set(process.argv.slice(2));
  const checkMode = args.has("--check");

  if (checkMode) {
    const result = checkTemplateGallery(rootDir);
    if (!result.ok) {
      console.error(
        `template-gallery: ${GALLERY_REL_PATH} is out of date. Run \`pnpm templates:gallery\` to regenerate it.`,
      );
      process.exit(1);
    }
    console.log(`template-gallery: ok (${GALLERY_REL_PATH} is up to date)`);
    return;
  }

  const galleryPath = join(rootDir, GALLERY_REL_PATH);
  const output = renderTemplateGallery(rootDir);
  writeFileSync(galleryPath, output, "utf8");
  console.log(`template-gallery: wrote ${GALLERY_REL_PATH}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
