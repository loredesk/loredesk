#!/usr/bin/env node
// Documentation & messaging hygiene guard.
// Fails if:
//   (a) README.md or ROADMAP.md mark shipped milestones as planned/upcoming/coming soon.
//   (b) "zero api key" (case-insensitive) appears in README.md, ROADMAP.md,
//       docs/**/*.md, examples/**/*.md, or packages/**/src.
//
// Usage: node scripts/check-docs-sync.mjs

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Matches wording that marks a line or Markdown heading as planned / unshipped. */
export const PLANNED_MARKER_RE =
  /\b(?:planned|upcoming|coming\s+soon|not\s+(?:yet\s+)?shipped|not\s+in\s+v0\.\d+)\b/i;

/** Curated list of milestones already shipped in CHANGELOG.md (through v0.7.4). */
export const SHIPPED_MILESTONE_KEYWORDS = [
  { label: "hybrid search", pattern: /\bhybrid\s+(?:vector\s+)?search\b/i },
  { label: "PostgreSQL", pattern: /\bpostgres(?:ql)?\b/i },
  { label: "Sleep Mode", pattern: /\bsleep\s+mode\b/i },
  { label: "reference sleeper agent", pattern: /\b(?:reference\s+sleeper|loredesk-sleeper)\b/i },
  { label: "OKF diff", pattern: /\b(?:okf\s+(?:page\s+)?diff|page\s+diff)\b/i },
  { label: "rollback", pattern: /\brollback\b/i },
  {
    label: "Settings .tar.gz export",
    pattern: /\b(?:export\s+\.?tar\.gz|\.tar\.gz\s+(?:desk\s+)?(?:backup|export))\b/i,
  },
  { label: "history retention", pattern: /\bhistory\s+retention\b/i },
  { label: "graph modes", pattern: /\bgraph\s+modes?\b/i },
  { label: "graph filter tree", pattern: /\b(?:graph\s+)?filter\s+tree\b/i },
  { label: "ACL body redaction", pattern: /\bacl\s+body\s+redaction\b/i },
  { label: "task_reorder / sort_order", pattern: /\b(?:task_reorder|sort_order)\b/i },
  {
    label: "key vault",
    pattern: /\b(?:key\s+vault|credentials?\s+vault|encrypted\s+local\s+vault)\b/i,
  },
  { label: "base-path / host-chrome hooks", pattern: /\b(?:base-path|host-chrome)\b/i },
  { label: "GitHub webhook receiver", pattern: /\bgithub\s+webhook\s+receiver\b/i },
  { label: "My tasks project filter", pattern: /\bmy\s+tasks\s+project\s+filter\b/i },
];

/** Disallowed "zero API key(s)" phrasing. */
export const ZERO_API_KEY_PATTERN = /\bzero\s+api\s+keys?\b/i;

const TEXT_SOURCE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".md",
  ".json",
  ".html",
  ".css",
  ".txt",
]);

const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git"]);

/**
 * Checks a Markdown file (e.g. README.md or ROADMAP.md) for lines marked as
 * planned/upcoming/coming soon (either inline or inside a planned section)
 * that reference a milestone already shipped in CHANGELOG.md.
 *
 * @param {string} file
 * @param {string} content
 * @returns {Array<{ kind: "shipped-as-planned", file: string, line: number, keyword: string, text: string }>}
 */
export function findShippedMarkedAsPlanned(file, content) {
  /** @type {Array<{ kind: "shipped-as-planned", file: string, line: number, keyword: string, text: string }>} */
  const violations = [];
  const lines = content.split(/\r?\n/);

  /** @type {number | null} */
  let plannedSectionLevel = null;
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (/^(?:```|~~~)/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2];
      if (plannedSectionLevel !== null && level <= plannedSectionLevel) {
        plannedSectionLevel = null;
      }
      if (PLANNED_MARKER_RE.test(headingText)) {
        plannedSectionLevel = level;
      }
    }

    const isPlannedContext = plannedSectionLevel !== null || PLANNED_MARKER_RE.test(line);
    if (!isPlannedContext) continue;

    for (const { label, pattern } of SHIPPED_MILESTONE_KEYWORDS) {
      if (pattern.test(line)) {
        violations.push({
          kind: "shipped-as-planned",
          file,
          line: i + 1,
          keyword: label,
          text: trimmed,
        });
      }
    }
  }

  return violations;
}

/**
 * Checks a file for disallowed "zero API key(s)" claims (case-insensitive).
 *
 * @param {string} file
 * @param {string} content
 * @returns {Array<{ kind: "zero-api-key", file: string, line: number, text: string }>}
 */
export function findZeroApiKeyClaims(file, content) {
  /** @type {Array<{ kind: "zero-api-key", file: string, line: number, text: string }>} */
  const violations = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (ZERO_API_KEY_PATTERN.test(line)) {
      violations.push({
        kind: "zero-api-key",
        file,
        line: i + 1,
        text: line.trim(),
      });
    }
  }

  return violations;
}

/**
 * Recursively collects files under `dir` matching `predicate`.
 *
 * @param {string} dir
 * @param {(relPath: string) => boolean} predicate
 * @param {string} rootDir
 * @param {string[]} out
 */
function walkFiles(dir, predicate, rootDir, out) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, predicate, rootDir, out);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
      if (predicate(rel)) {
        out.push(rel);
      }
    }
  }
}

/**
 * Collects all repository-relative file paths checked for "zero API key" claims.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function collectApiKeyScanFiles(rootDir) {
  /** @type {string[]} */
  const files = [];

  for (const topLevel of ["README.md", "ROADMAP.md"]) {
    if (existsSync(join(rootDir, topLevel))) {
      files.push(topLevel);
    }
  }

  walkFiles(join(rootDir, "docs"), (rel) => extname(rel).toLowerCase() === ".md", rootDir, files);

  walkFiles(
    join(rootDir, "examples"),
    (rel) => extname(rel).toLowerCase() === ".md",
    rootDir,
    files,
  );

  const packagesDir = join(rootDir, "packages");
  if (existsSync(packagesDir)) {
    const pkgEntries = readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const pkg of pkgEntries) {
      if (!pkg.isDirectory() || SKIP_DIRS.has(pkg.name)) continue;
      const srcDir = join(packagesDir, pkg.name, "src");
      walkFiles(srcDir, (rel) => TEXT_SOURCE_EXTS.has(extname(rel).toLowerCase()), rootDir, files);
    }
  }

  return files.filter(
    (rel) => rel !== "scripts/check-docs-sync.mjs" && rel !== "scripts/check-docs-sync.test.mjs",
  );
}

/**
 * Runs both docs-sync checks against `rootDir`.
 *
 * @param {string} rootDir
 * @returns {{
 *   ok: boolean,
 *   checkedPlannedFiles: string[],
 *   checkedApiKeyFiles: string[],
 *   violations: Array<
 *     | { kind: "shipped-as-planned", file: string, line: number, keyword: string, text: string }
 *     | { kind: "zero-api-key", file: string, line: number, text: string }
 *   >
 * }}
 */
export function checkDocsSync(rootDir) {
  /** @type {string[]} */
  const checkedPlannedFiles = [];
  /** @type {Array<{ kind: "shipped-as-planned", file: string, line: number, keyword: string, text: string } | { kind: "zero-api-key", file: string, line: number, text: string }>} */
  const violations = [];

  for (const rel of ["README.md", "ROADMAP.md"]) {
    const fullPath = join(rootDir, rel);
    if (!existsSync(fullPath)) continue;
    checkedPlannedFiles.push(rel);
    const content = readFileSync(fullPath, "utf8");
    violations.push(...findShippedMarkedAsPlanned(rel, content));
  }

  const checkedApiKeyFiles = collectApiKeyScanFiles(rootDir);
  for (const rel of checkedApiKeyFiles) {
    const content = readFileSync(join(rootDir, rel), "utf8");
    violations.push(...findZeroApiKeyClaims(rel, content));
  }

  return {
    ok: violations.length === 0,
    checkedPlannedFiles,
    checkedApiKeyFiles,
    violations,
  };
}

function main() {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const result = checkDocsSync(rootDir);

  if (!result.ok) {
    console.error("check-docs-sync: documentation hygiene check failed:\n");
    for (const v of result.violations) {
      if (v.kind === "shipped-as-planned") {
        console.error(
          `  ${v.file}:${v.line} — shipped milestone "${v.keyword}" appears in planned/upcoming context: ${v.text}`,
        );
      } else {
        console.error(
          `  ${v.file}:${v.line} — disallowed "zero API key" claim (use "The core needs no API key. Sleep Mode uses yours."): ${v.text}`,
        );
      }
    }
    console.error(`\n${result.violations.length} violation(s).`);
    process.exit(1);
  }

  console.log(
    `check-docs-sync: ok — ${result.checkedPlannedFiles.length} roadmap doc(s) and ${result.checkedApiKeyFiles.length} file(s) checked.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
