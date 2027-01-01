import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  canWriteSectionPath,
  effectiveConceptStateAccess,
  effectiveLiveConceptAccess,
  hasWriteRestrictions,
} from "../acl/index.js";
import {
  type ChangeService,
  type ConceptRow,
  type CurrentConcept,
  DEFAULT_CONCEPT_SALIENCE,
  loadState,
} from "../concepts/change-service.js";
import { sameState } from "../concepts/revisions.js";
import type { ConceptState } from "../concepts/types.js";
import { LoredeskError } from "../errors.js";
import { isConceptStatus, parseConceptFile } from "../frontmatter.js";
import { isValidConceptId, parseActorId, RESERVED_SEGMENTS, validateConceptId } from "../ids.js";
import { decodeUtf8 } from "../importers/common.js";
import { sha256Prefixed } from "../importers/provenance.js";
import { readZipWithOneNestedLevel } from "../importers/source.js";
import { extractLinks } from "../links.js";
import { linksOrderColumn } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import type { TaskState } from "../tasks/types.js";
import {
  type ParsedLoredeskLink,
  parseLoredeskMetadata,
  parseLoredeskStatus,
  parseProjectNamespace,
  parseTaskNamespace,
} from "./namespaces.js";
import {
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_TOTAL_BYTES,
  extractTarGz,
  stripSingleTopLevelDir,
} from "./tar.js";
import {
  type BundleFile,
  DEFAULT_CONCEPT_TYPE,
  type ImportBundleOptions,
  type ImportFilesOptions,
  type ImportMode,
  type ImportResult,
  type ImportWarning,
} from "./types.js";
import { extractLegacyCitations, normalizeOkfVerified, parseOkfGenerated } from "./v02.js";

const BROKEN_LINK_CHUNK = 400;
const DRY_RUN_SAMPLE_LIMIT = 10;

interface ParsedEntry {
  id: string;
  path: string;
  state: ConceptState;
  rawContent: string;
  salience?: number;
  linksMeta?: ParsedLoredeskLink[];
}

function remapParsedLinks(
  links: readonly ParsedLoredeskLink[],
  mapTarget: (link: ParsedLoredeskLink) => string,
  path: string,
  warnings: ImportWarning[],
): ParsedLoredeskLink[] {
  const byTarget = new Map<string, ParsedLoredeskLink>();
  for (const link of links) {
    const mapped = mapTarget(link);
    if (byTarget.has(mapped)) {
      warnings.push({
        code: "INVALID_NAMESPACE",
        path,
        message: `Duplicate loredesk.links entry for '${mapped}', using last entry`,
      });
    }
    const next: ParsedLoredeskLink = { to: mapped };
    if (link.resolvedFromPath) next.resolvedFromPath = true;
    if (link.weight !== undefined) next.weight = link.weight;
    if (link.kind !== undefined) next.kind = link.kind;
    byTarget.set(mapped, next);
  }
  return [...byTarget.values()].sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractProvenanceSourceKey(extra: Record<string, unknown>): string | undefined {
  const prov = extra.provenance;
  if (!isPlainRecord(prov)) return undefined;
  return typeof prov.source_key === "string" && prov.source_key !== ""
    ? prov.source_key
    : undefined;
}

function normalizeProvenanceForCompare(
  existingProv: Record<string, unknown>,
  incomingProv: Record<string, unknown>,
): Record<string, unknown> {
  // Align key order to existingProv when key sets match so JSON comparison in sameState is exact.
  const existingKeys = Object.keys(existingProv);
  const incomingKeys = Object.keys(incomingProv);
  if (
    existingKeys.length === incomingKeys.length &&
    existingKeys.every((k) => Object.hasOwn(incomingProv, k))
  ) {
    const out: Record<string, unknown> = {};
    for (const k of existingKeys) {
      out[k] = k === "imported_at" ? existingProv.imported_at : incomingProv[k];
    }
    return out;
  }
  return { ...incomingProv, imported_at: existingProv.imported_at };
}

/**
 * Compares an existing concept state against an incoming imported state, ignoring
 * `extra.provenance.imported_at` so re-importing identical content never creates a
 * new revision or change row.
 */
function isUnchangedImportState(existing: ConceptState, incoming: ConceptState): boolean {
  if (sameState(existing, incoming)) return true;
  const existingProv = existing.extra.provenance;
  const incomingProv = incoming.extra.provenance;
  if (
    isPlainRecord(existingProv) &&
    isPlainRecord(incomingProv) &&
    typeof existingProv.imported_at === "string" &&
    typeof incomingProv.imported_at === "string" &&
    existingProv.imported_at !== incomingProv.imported_at
  ) {
    const normalizedIncoming: ConceptState = {
      ...incoming,
      extra: {
        ...incoming.extra,
        provenance: normalizeProvenanceForCompare(existingProv, incomingProv),
      },
    };
    return sameState(existing, normalizedIncoming);
  }
  return false;
}

function normalizeImportPrefix(rawPrefix: string | undefined): string | undefined {
  if (rawPrefix === undefined) return undefined;
  const stripped = rawPrefix.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (stripped === "") {
    throw new LoredeskError("INVALID_ID", "Import prefix must not be empty", {
      prefix: rawPrefix,
    });
  }
  validateConceptId(stripped);
  return stripped;
}

/** Normalises a relative path to POSIX separators and strips leading `./` or `/`. */
function normalizeRelPath(relPath: string): string {
  return relPath
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "");
}

/**
 * Strictly validates an untrusted bundle-relative POSIX file path (e.g. from MCP `okf_import`).
 * Rejects empty strings, NUL bytes, backslashes, leading `/`, Windows drive prefixes, and `.`/`..` segments.
 */
export function validateImportFilePath(rawPath: string): void {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new LoredeskError("INVALID_INPUT", "Import file path must be a non-empty string", {
      path: rawPath,
    });
  }
  if (rawPath.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Import file path must not contain NUL bytes", {
      path: rawPath,
    });
  }
  if (rawPath.includes("\\")) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Import file path must use POSIX '/' separators: '${rawPath}'`,
      { path: rawPath },
    );
  }
  if (rawPath.startsWith("/")) {
    throw new LoredeskError("INVALID_INPUT", `Import file path must be relative: '${rawPath}'`, {
      path: rawPath,
    });
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Import file path must not contain a drive prefix: '${rawPath}'`,
      { path: rawPath },
    );
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Import file path contains invalid segment '${segment}': '${rawPath}'`,
        { path: rawPath },
      );
    }
  }
}

function isHiddenPath(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.startsWith("."));
}

function isReservedMarkdownPath(relPath: string): boolean {
  const withoutExt = relPath.slice(0, -3);
  return withoutExt.split("/").some((segment) => RESERVED_SEGMENTS.includes(segment));
}

function mdastText(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if ("alt" in node && typeof node.alt === "string") return node.alt;
  if ("children" in node) return node.children.map((child) => mdastText(child as Nodes)).join("");
  return "";
}

function sliceNodeSource(body: string, node: Nodes): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start === "number" && typeof end === "number" && end >= start) {
    return body.slice(start, end);
  }
  return mdastText(node);
}

/**
 * Extracts folder descriptions from a root OKF `index.md` (`## <folder>/` headings
 * followed by prose paragraph(s) before the folder's concept list).
 */
function extractDescriptionsFromRootIndex(content: string): Map<string, string> {
  const out = new Map<string, string>();
  const { body } = parseConceptFile(content).document;
  const tree = fromMarkdown(body);
  let currentSection: string | undefined;
  let collecting = false;
  let paragraphs: string[] = [];

  const flush = () => {
    if (currentSection !== undefined && paragraphs.length > 0) {
      const text = paragraphs.join("\n\n").trim();
      if (text !== "") out.set(currentSection, text);
    }
    paragraphs = [];
    collecting = false;
  };

  for (const node of tree.children) {
    if (node.type === "heading") {
      flush();
      if (node.depth === 2) {
        const text = mdastText(node).trim();
        if (text.endsWith("/")) {
          const folder = text.replace(/^\/+/, "").replace(/\/+$/, "");
          if (isValidConceptId(folder)) {
            currentSection = folder;
            collecting = true;
            continue;
          }
        }
      }
      currentSection = undefined;
    } else if (collecting && node.type === "paragraph") {
      const text = sliceNodeSource(body, node).trim();
      if (text !== "") paragraphs.push(text);
    } else if (collecting) {
      flush();
    }
  }
  flush();
  return out;
}

/**
 * Extracts a folder description from a nested `<folder>/index.md` file (frontmatter
 * `description`, or leading prose paragraph(s) after an optional h1 heading).
 */
function extractDescriptionFromFolderIndex(content: string): string | undefined {
  const { document } = parseConceptFile(content);
  if (document.description !== undefined && document.description.trim() !== "") {
    return document.description.trim();
  }
  const tree = fromMarkdown(document.body);
  const paragraphs: string[] = [];
  for (let i = 0; i < tree.children.length; i++) {
    const node = tree.children[i];
    if (!node) continue;
    if (i === 0 && node.type === "heading" && node.depth === 1) continue;
    if (node.type === "paragraph") {
      const text = sliceNodeSource(document.body, node).trim();
      if (text !== "") paragraphs.push(text);
      continue;
    }
    break;
  }
  const joined = paragraphs.join("\n\n").trim();
  return joined === "" ? undefined : joined;
}

function isWithinRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rootWithSep = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(rootWithSep);
}

/**
 * Walks a directory recursively and reads all `.md` files (excluding hidden files/dirs),
 * sorted deterministically by bundle-relative POSIX path. Rejects NUL bytes, unsafe entry
 * names, and bundles exceeding file/size caps. By default skips symlinks without following
 * them; when `options.rejectEscapingSymlinks` is true, resolves symlinks and rejects any
 * symlink that is dangling or escapes the bundle root.
 */
export async function walkMarkdownFiles(
  dir: string,
  options: { rejectEscapingSymlinks?: boolean } = {},
): Promise<BundleFile[]> {
  if (dir.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Directory path must not contain NUL bytes");
  }

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(dir);
  } catch {
    throw new LoredeskError("NOT_FOUND", `Directory does not exist: ${dir}`, { dir });
  }
  if (!info.isDirectory()) {
    throw new LoredeskError("NOT_FOUND", `Path is not a directory: ${dir}`, { dir });
  }

  const rootReal = await realpath(dir);
  const visitedDirs = new Set<string>([rootReal]);
  const files: BundleFile[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  const visit = async (currentDir: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        entry.name === ".." ||
        entry.name === "." ||
        entry.name.includes("\0") ||
        entry.name.includes("/") ||
        entry.name.includes("\\")
      ) {
        throw new LoredeskError("INVALID_INPUT", `Unsafe directory entry name: ${entry.name}`);
      }
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(currentDir, entry.name);
      const relPath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const entryLstat = await lstat(fullPath);

      let targetPath = fullPath;
      let targetStat = entryLstat;
      if (entryLstat.isSymbolicLink()) {
        if (!options.rejectEscapingSymlinks) continue;
        let resolvedTarget: string;
        try {
          resolvedTarget = await realpath(fullPath);
        } catch {
          throw new LoredeskError("INVALID_INPUT", `Symlink escapes bundle root: ${relPath}`);
        }
        if (!isWithinRoot(resolvedTarget, rootReal)) {
          throw new LoredeskError("INVALID_INPUT", `Symlink escapes bundle root: ${relPath}`);
        }
        targetPath = resolvedTarget;
        targetStat = await stat(resolvedTarget);
      }

      if (targetStat.isDirectory()) {
        const dirReal = entryLstat.isSymbolicLink() ? targetPath : await realpath(targetPath);
        if (!isWithinRoot(dirReal, rootReal)) {
          throw new LoredeskError("INVALID_INPUT", `Symlink escapes bundle root: ${relPath}`);
        }
        if (visitedDirs.has(dirReal)) continue;
        visitedDirs.add(dirReal);
        await visit(targetPath, relPath);
      } else if (targetStat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        fileCount += 1;
        if (fileCount > DEFAULT_MAX_FILES) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Bundle exceeds maximum file count (${DEFAULT_MAX_FILES})`,
          );
        }
        if (totalBytes + targetStat.size > DEFAULT_MAX_TOTAL_BYTES) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Bundle exceeds maximum total size (${DEFAULT_MAX_TOTAL_BYTES} bytes)`,
          );
        }
        const content = await readFile(targetPath, "utf8");
        totalBytes += Buffer.byteLength(content, "utf8");
        if (totalBytes > DEFAULT_MAX_TOTAL_BYTES) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Bundle exceeds maximum total size (${DEFAULT_MAX_TOTAL_BYTES} bytes)`,
          );
        }
        files.push({ path: relPath, content });
      }
    }
  };
  await visit(dir, "");
  return files;
}

/**
 * Orders task entries so referenced tasks (parent, blocks, depends_on) are inserted
 * before tasks that reference them. Any cycle edges are dropped with warnings so the
 * import never fails.
 */
function orderTaskEntries(
  tasks: readonly ParsedEntry[],
  existingTaskIds: ReadonlySet<string>,
  warnings: ImportWarning[],
): ParsedEntry[] {
  const byId = new Map<string, ParsedEntry>();
  for (const entry of tasks) byId.set(entry.id, entry);
  const allTasks = new Set<string>([...existingTaskIds, ...byId.keys()]);

  // First strip references to tasks that do not exist anywhere (or self-references).
  for (const entry of tasks) {
    const task = entry.state.task;
    if (!task) continue;
    for (const field of ["parent", "blocks"] as const) {
      const target = task[field];
      if (target === undefined) continue;
      if (target === entry.id || !allTasks.has(target)) {
        warnings.push({
          code: "INVALID_NAMESPACE",
          path: entry.path,
          message: `task.${field} target '${target}' is missing or self-referential, ignored`,
        });
        delete task[field];
      }
    }
    const keptDeps: string[] = [];
    for (const dep of task.depends_on) {
      if (dep === entry.id || !allTasks.has(dep)) {
        warnings.push({
          code: "INVALID_NAMESPACE",
          path: entry.path,
          message: `task.depends_on target '${dep}' is missing or self-referential, ignored`,
        });
      } else {
        keptDeps.push(dep);
      }
    }
    task.depends_on = keptDeps;
  }

  // Kahn's topological sort over in-batch references (parent, blocks, depends_on).
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const entry of tasks) {
    inDegree.set(entry.id, 0);
    outgoing.set(entry.id, []);
  }
  const inBatchRefs = (task: TaskState): string[] => {
    const refs = new Set<string>();
    if (task.parent && byId.has(task.parent)) refs.add(task.parent);
    if (task.blocks && byId.has(task.blocks)) refs.add(task.blocks);
    for (const dep of task.depends_on) {
      if (byId.has(dep)) refs.add(dep);
    }
    return [...refs];
  };
  for (const entry of tasks) {
    if (!entry.state.task) continue;
    for (const target of inBatchRefs(entry.state.task)) {
      outgoing.get(target)?.push(entry.id);
      inDegree.set(entry.id, (inDegree.get(entry.id) ?? 0) + 1);
    }
  }

  const queue = tasks
    .filter((t) => (inDegree.get(t.id) ?? 0) === 0)
    .map((t) => t.id)
    .sort();
  const ordered: ParsedEntry[] = [];
  const placed = new Set<string>();

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    const entry = byId.get(id);
    if (!entry) continue;
    ordered.push(entry);
    placed.add(id);
    for (const next of outgoing.get(id) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  // Any remaining tasks are part of a reference cycle; drop unplaced refs so they still import.
  const remaining = tasks.filter((t) => !placed.has(t.id)).sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of remaining) {
    const task = entry.state.task;
    if (task) {
      for (const field of ["parent", "blocks"] as const) {
        const target = task[field];
        if (target && byId.has(target) && !placed.has(target)) {
          warnings.push({
            code: "INVALID_NAMESPACE",
            path: entry.path,
            message: `Cyclic task.${field} reference to '${target}' dropped during import`,
          });
          delete task[field];
        }
      }
      const safeDeps: string[] = [];
      for (const dep of task.depends_on) {
        if (byId.has(dep) && !placed.has(dep)) {
          warnings.push({
            code: "INVALID_NAMESPACE",
            path: entry.path,
            message: `Cyclic task.depends_on reference to '${dep}' dropped during import`,
          });
        } else {
          safeDeps.push(dep);
        }
      }
      task.depends_on = safeDeps;
    }
    ordered.push(entry);
    placed.add(entry.id);
  }
  return ordered;
}

async function loadExistingImportState(db: Storage): Promise<{
  existingConcepts: Set<string>;
  existingIdBySourceKey: Map<string, string>;
  existingProjects: Set<string>;
  existingTasks: Set<string>;
}> {
  const conceptRows = await db.all<{ id: string; extra: string }>(
    "SELECT id, extra FROM concepts ORDER BY id ASC",
  );
  const existingConcepts = new Set<string>();
  const existingIdBySourceKey = new Map<string, string>();

  for (const row of conceptRows) {
    existingConcepts.add(row.id);
    try {
      const parsedExtra = JSON.parse(row.extra) as unknown;
      if (isPlainRecord(parsedExtra)) {
        const sourceKey = extractProvenanceSourceKey(parsedExtra);
        if (sourceKey !== undefined && !existingIdBySourceKey.has(sourceKey)) {
          existingIdBySourceKey.set(sourceKey, row.id);
        }
      }
    } catch {
      // Ignore malformed extra JSON on existing rows.
    }
  }

  const existingProjects = new Set(
    (await db.all<{ concept_id: string }>("SELECT concept_id FROM projects")).map(
      (r) => r.concept_id,
    ),
  );
  const existingTasks = new Set(
    (await db.all<{ concept_id: string }>("SELECT concept_id FROM tasks")).map((r) => r.concept_id),
  );

  return { existingConcepts, existingIdBySourceKey, existingProjects, existingTasks };
}

function applySourceKeyMatching(
  entries: ParsedEntry[],
  existingIdBySourceKey: ReadonlyMap<string, string>,
  warnings: ImportWarning[],
): void {
  if (existingIdBySourceKey.size === 0) return;

  const exactMatchingIds = new Set<string>();
  for (const entry of entries) {
    const sourceKey = extractProvenanceSourceKey(entry.state.extra);
    if (sourceKey === undefined || existingIdBySourceKey.get(sourceKey) === entry.id) {
      exactMatchingIds.add(entry.id);
    }
  }

  const claimedIds = new Set<string>();
  const idRemap = new Map<string, string>();

  for (const entry of entries) {
    const sourceKey = extractProvenanceSourceKey(entry.state.extra);
    const matchedId = sourceKey !== undefined ? existingIdBySourceKey.get(sourceKey) : undefined;
    if (
      matchedId !== undefined &&
      !claimedIds.has(matchedId) &&
      (matchedId === entry.id || !exactMatchingIds.has(matchedId))
    ) {
      if (matchedId !== entry.id) {
        idRemap.set(entry.id, matchedId);
        entry.id = matchedId;
      }
      claimedIds.add(matchedId);
    } else {
      claimedIds.add(entry.id);
    }
  }

  if (idRemap.size > 0) {
    for (const entry of entries) {
      if (entry.linksMeta !== undefined && entry.linksMeta.length > 0) {
        entry.linksMeta = remapParsedLinks(
          entry.linksMeta,
          (link) => idRemap.get(link.to) ?? link.to,
          entry.path,
          warnings,
        );
      }
      const task = entry.state.task;
      if (!task) continue;
      if (task.parent !== undefined) {
        const mapped = idRemap.get(task.parent);
        if (mapped !== undefined) task.parent = mapped;
      }
      if (task.blocks !== undefined) {
        const mapped = idRemap.get(task.blocks);
        if (mapped !== undefined) task.blocks = mapped;
      }
      if (task.project !== undefined) {
        const mapped = idRemap.get(task.project);
        if (mapped !== undefined) task.project = mapped;
      }
      if (task.depends_on.length > 0) {
        task.depends_on = [...new Set(task.depends_on.map((d) => idRemap.get(d) ?? d))].sort();
      }
    }
  }
}

async function orderReplaceDeletions(
  db: Storage,
  existingConcepts: ReadonlySet<string>,
  existingTasks: ReadonlySet<string>,
  keepIds: ReadonlySet<string>,
): Promise<string[]> {
  const toDeleteTasks: string[] = [];
  const toDeleteOther: string[] = [];
  for (const id of existingConcepts) {
    if (keepIds.has(id)) continue;
    if (existingTasks.has(id)) {
      toDeleteTasks.push(id);
    } else {
      toDeleteOther.push(id);
    }
  }
  toDeleteTasks.sort();
  toDeleteOther.sort();

  if (toDeleteTasks.length <= 1) {
    return [...toDeleteTasks, ...toDeleteOther];
  }

  // Delete tasks that reference other tasks (parent_id/blocks) before the referenced tasks.
  const taskSet = new Set(toDeleteTasks);
  const refsByTask = new Map<string, string[]>();
  const referencedByCount = new Map<string, number>();
  for (const id of toDeleteTasks) {
    refsByTask.set(id, []);
    referencedByCount.set(id, 0);
  }

  for (let i = 0; i < toDeleteTasks.length; i += BROKEN_LINK_CHUNK) {
    const chunk = toDeleteTasks.slice(i, i + BROKEN_LINK_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await db.all<{
      concept_id: string;
      parent_id: string | null;
      blocks: string | null;
    }>(
      `SELECT concept_id, parent_id, blocks FROM tasks WHERE concept_id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      const targets = new Set<string>();
      if (row.parent_id && row.parent_id !== row.concept_id && taskSet.has(row.parent_id)) {
        targets.add(row.parent_id);
      }
      if (row.blocks && row.blocks !== row.concept_id && taskSet.has(row.blocks)) {
        targets.add(row.blocks);
      }
      for (const target of targets) {
        refsByTask.get(row.concept_id)?.push(target);
        referencedByCount.set(target, (referencedByCount.get(target) ?? 0) + 1);
      }
    }
  }

  const queue = toDeleteTasks.filter((id) => (referencedByCount.get(id) ?? 0) === 0).sort();
  const orderedTasks: string[] = [];
  const placed = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    orderedTasks.push(id);
    placed.add(id);
    for (const target of refsByTask.get(id) ?? []) {
      const nextCount = (referencedByCount.get(target) ?? 0) - 1;
      referencedByCount.set(target, nextCount);
      if (nextCount === 0) {
        queue.push(target);
        queue.sort();
      }
    }
  }
  for (const id of toDeleteTasks) {
    if (!placed.has(id)) orderedTasks.push(id);
  }
  return [...orderedTasks, ...toDeleteOther];
}

async function prepareOrderedEntries(
  parsed: ParsedEntry[],
  existingConcepts: ReadonlySet<string>,
  existingIdBySourceKey: ReadonlyMap<string, string>,
  existingProjects: ReadonlySet<string>,
  existingTasks: ReadonlySet<string>,
  onExisting: "update" | "skip" | "error",
  mode: ImportMode,
  loadConcept: (id: string) => Promise<CurrentConcept | undefined>,
  skipped: string[],
  warnings: ImportWarning[],
): Promise<{ orderedEntries: ParsedEntry[]; keepIds: Set<string> }> {
  applySourceKeyMatching(parsed, existingIdBySourceKey, warnings);

  const keepIds = new Set<string>(parsed.map((entry) => entry.id));

  const activeEntries: ParsedEntry[] = [];
  for (const entry of parsed) {
    if (existingConcepts.has(entry.id)) {
      if (onExisting === "error") {
        const current = await loadConcept(entry.id);
        throw new LoredeskError("VERSION_CONFLICT", `${entry.id} already exists`, {
          id: entry.id,
          current_version: current?.row.version ?? 1,
        });
      }
      if (onExisting === "skip") {
        skipped.push(entry.path);
        warnings.push({
          code: "SKIPPED_EXISTING",
          path: entry.path,
          message: `Skipped '${entry.id}' because it already exists`,
        });
        continue;
      }
    }
    activeEntries.push(entry);
  }

  const nonTasks = activeEntries.filter((entry) => entry.state.task === undefined);
  const taskEntries = activeEntries.filter((entry) => entry.state.task !== undefined);

  const effectiveExistingProjects =
    mode === "replace"
      ? new Set<string>([...existingProjects].filter((id) => keepIds.has(id)))
      : existingProjects;
  const effectiveExistingTasks =
    mode === "replace"
      ? new Set<string>([...existingTasks].filter((id) => keepIds.has(id)))
      : existingTasks;

  const allProjects = new Set<string>(effectiveExistingProjects);
  for (const entry of nonTasks) {
    if (entry.state.project !== undefined) allProjects.add(entry.id);
  }
  for (const entry of taskEntries) {
    const projectId = entry.state.task?.project;
    if (projectId !== undefined && !allProjects.has(projectId)) {
      warnings.push({
        code: "INVALID_NAMESPACE",
        path: entry.path,
        message: `task.project '${projectId}' does not exist, ignored`,
      });
      if (entry.state.task) delete entry.state.task.project;
    }
  }

  return {
    orderedEntries: [
      ...nonTasks,
      ...orderTaskEntries(taskEntries, effectiveExistingTasks, warnings),
    ],
    keepIds,
  };
}

async function collectBrokenLinks(
  tx: Storage,
  importedIds: readonly string[],
  pathById: ReadonlyMap<string, string>,
  warnings: ImportWarning[],
): Promise<void> {
  const ordCol = linksOrderColumn(tx.dialect);
  for (let i = 0; i < importedIds.length; i += BROKEN_LINK_CHUNK) {
    const chunk = importedIds.slice(i, i + BROKEN_LINK_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await tx.all<{ src: string; dst: string }>(
      `SELECT l.src, l.dst
       FROM links l
       LEFT JOIN concepts c ON c.id = l.dst
       WHERE l.src IN (${placeholders}) AND c.id IS NULL
       GROUP BY l.src, l.dst
       ORDER BY l.src, MIN(l.${ordCol})`,
      chunk,
    );
    for (const row of rows) {
      warnings.push({
        code: "BROKEN_LINK",
        path: pathById.get(row.src) ?? `${row.src}.md`,
        target: row.dst,
        message: `Broken link from ${row.src} to ${row.dst}`,
      });
    }
  }
}

function collectBrokenLinksReadOnly(
  orderedEntries: readonly ParsedEntry[],
  knownIds: ReadonlySet<string>,
  warnings: ImportWarning[],
): void {
  const sorted = [...orderedEntries].sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of sorted) {
    const seenTargets = new Set<string>();
    for (const link of extractLinks(entry.state.body, entry.id)) {
      if (seenTargets.has(link.dst)) continue;
      seenTargets.add(link.dst);
      if (!knownIds.has(link.dst)) {
        warnings.push({
          code: "BROKEN_LINK",
          path: entry.path,
          target: link.dst,
          message: `Broken link from ${entry.id} to ${link.dst}`,
        });
      }
    }
  }
}

/**
 * Imports an in-memory collection of Markdown files into the desk as a single `import`
 * change. Skips `index.md` and `log.md`, preserves unknown frontmatter keys, supports
 * optional `--prefix`, provenance `source_key` idempotency, read-only `dryRun`, and
 * reports warnings (including broken links) without failing on malformed OKF files.
 */
export async function importFiles(
  changes: ChangeService,
  actor: string,
  files: readonly BundleFile[],
  options: ImportFilesOptions = {},
): Promise<ImportResult> {
  parseActorId(actor);
  const defaultType = (options.defaultType ?? DEFAULT_CONCEPT_TYPE).trim();
  if (defaultType === "") {
    throw new LoredeskError("INVALID_ID", "defaultType must be a non-empty string");
  }
  const defaultStatus = options.defaultStatus ?? "published";
  if (!isConceptStatus(defaultStatus)) {
    throw new LoredeskError("INVALID_ID", `Invalid defaultStatus '${String(defaultStatus)}'`);
  }
  const onExisting = options.onExisting ?? "update";
  const mode: ImportMode = options.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid mode '${String(mode)}': expected 'merge' or 'replace'`,
      { mode },
    );
  }
  const prefix = normalizeImportPrefix(options.prefix);

  if (options.strictPaths === true) {
    for (const file of files) {
      validateImportFilePath(file.path);
    }
  }

  const warnings: ImportWarning[] = [];
  const skipped: string[] = [];
  const parsed: ParsedEntry[] = [];
  const seenIds = new Set<string>();
  const unprefixedBatchIds = new Set<string>();
  const rootSectionDescriptions = new Map<string, string>();
  const nestedSectionDescriptions = new Map<string, string>();

  const sortedFiles = [...files].sort((a, b) =>
    normalizeRelPath(a.path).localeCompare(normalizeRelPath(b.path)),
  );

  for (const file of sortedFiles) {
    const rawRelPath = normalizeRelPath(file.path);
    if (
      rawRelPath === "" ||
      isHiddenPath(rawRelPath) ||
      !rawRelPath.toLowerCase().endsWith(".md")
    ) {
      skipped.push(prefix ? `${prefix}/${rawRelPath}` : rawRelPath);
      continue;
    }
    if (isReservedMarkdownPath(rawRelPath)) {
      const lower = rawRelPath.toLowerCase();
      let consumed = false;
      if (lower === "index.md") {
        const extracted = extractDescriptionsFromRootIndex(file.content);
        if (extracted.size > 0) {
          consumed = true;
          for (const [folder, desc] of extracted) {
            const targetFolder = prefix ? `${prefix}/${folder}` : folder;
            if (isValidConceptId(targetFolder)) {
              rootSectionDescriptions.set(targetFolder, desc);
            }
          }
        }
      } else if (lower.endsWith("/index.md")) {
        const rawFolder = rawRelPath.slice(0, -"/index.md".length);
        const targetFolder = prefix ? `${prefix}/${rawFolder}` : rawFolder;
        if (isValidConceptId(targetFolder)) {
          const desc = extractDescriptionFromFolderIndex(file.content);
          if (desc !== undefined) {
            consumed = true;
            nestedSectionDescriptions.set(targetFolder, desc);
          }
        }
      }
      if (!consumed) skipped.push(prefix ? `${prefix}/${rawRelPath}` : rawRelPath);
      continue;
    }

    const relPath = prefix ? `${prefix}/${rawRelPath}` : rawRelPath;
    const unprefixedId = rawRelPath.slice(0, -3);
    const id = relPath.slice(0, -3);
    // ASSUMPTION: files whose relative path is not a valid OKF concept id (e.g. uppercase
    // or spaces) are skipped with an INVALID_ID warning rather than silently renamed.
    if (!isValidConceptId(id)) {
      skipped.push(relPath);
      warnings.push({
        code: "INVALID_ID",
        path: relPath,
        message: `Skipped '${relPath}': not a valid concept id`,
      });
      continue;
    }
    if (seenIds.has(id)) {
      skipped.push(relPath);
      warnings.push({
        code: "INVALID_ID",
        path: relPath,
        message: `Skipped duplicate concept id '${id}'`,
      });
      continue;
    }
    seenIds.add(id);
    unprefixedBatchIds.add(unprefixedId);

    const result = parseConceptFile(file.content);
    for (const msg of result.warnings) {
      warnings.push({ code: "INVALID_FRONTMATTER", path: relPath, message: msg });
    }
    const doc = result.document;
    let type = doc.type;
    if (type === undefined) {
      type = defaultType;
      if (result.hasFrontmatter) {
        warnings.push({
          code: "MISSING_TYPE",
          path: relPath,
          message: `Frontmatter is missing 'type', defaulted to '${defaultType}'`,
        });
      }
    }

    const status = parseLoredeskStatus(doc.loredesk, defaultStatus, relPath, warnings);
    const loredeskMeta = parseLoredeskMetadata(doc.loredesk, id, relPath, warnings);
    const extra: Record<string, unknown> = { ...doc.extra };
    if (
      doc.loredesk &&
      typeof doc.loredesk.merged_into === "string" &&
      doc.loredesk.merged_into.trim() !== ""
    ) {
      extra.loredesk = { merged_into: doc.loredesk.merged_into };
    }

    // OKF v0.2 Breaking Change #2 fallback (§13.1): extract legacy `# Citations` / `## Citations` list when `sources` is absent.
    if (extra.sources === undefined) {
      const legacySources = extractLegacyCitations(doc.body);
      if (legacySources.length > 0) {
        extra.sources = legacySources;
      }
    }

    // OKF v0.2 §5.2 & §11 MUST rule: normalize a bare `verified: { by, at }` mapping into a 1-element list.
    if (isPlainRecord(extra.verified)) {
      const normalizedVerified = normalizeOkfVerified(extra.verified);
      if (normalizedVerified !== undefined) {
        extra.verified = normalizedVerified;
      }
    }

    const state: ConceptState = {
      type,
      tags: doc.tags,
      extra,
      status,
      body: doc.body,
    };
    if (doc.title !== undefined) state.title = doc.title;
    if (doc.description !== undefined) state.description = doc.description;
    if (doc.resource !== undefined) state.resource = doc.resource;

    // OKF v0.2 Breaking Change #1 (§13.1): `generated.at` takes precedence over legacy `timestamp`.
    const generated = parseOkfGenerated(extra.generated);
    if (generated?.at !== undefined) {
      state.timestamp = generated.at;
    } else if (doc.timestamp !== undefined) {
      state.timestamp = doc.timestamp;
    }
    if (doc.project !== undefined) {
      state.project = parseProjectNamespace(doc.project, relPath, warnings);
    }
    if (doc.task !== undefined) {
      state.task = parseTaskNamespace(doc.task, actor, relPath, warnings);
    }
    const entry: ParsedEntry = { id, path: relPath, state, rawContent: file.content };
    if (loredeskMeta.salience !== undefined) entry.salience = loredeskMeta.salience;
    if (loredeskMeta.links !== undefined) entry.linksMeta = loredeskMeta.links;
    parsed.push(entry);
  }

  // Prefix in-batch task references (parent, blocks, depends_on, project) and bare concept-id
  // loredesk.links targets when matching an unprefixed in-batch id. Path-resolved targets were
  // already resolved against the final prefixed concept id and must not be prefixed again.
  if (prefix !== undefined) {
    for (const entry of parsed) {
      if (entry.linksMeta !== undefined && entry.linksMeta.length > 0) {
        entry.linksMeta = remapParsedLinks(
          entry.linksMeta,
          (link) => {
            if (link.resolvedFromPath || !unprefixedBatchIds.has(link.to)) return link.to;
            const prefixedTarget = `${prefix}/${link.to}`;
            return isValidConceptId(prefixedTarget) ? prefixedTarget : link.to;
          },
          entry.path,
          warnings,
        );
      }
      const task = entry.state.task;
      if (!task) continue;
      for (const field of ["parent", "blocks", "project"] as const) {
        const ref = task[field];
        if (ref !== undefined && unprefixedBatchIds.has(ref)) {
          const prefixedRef = `${prefix}/${ref}`;
          if (isValidConceptId(prefixedRef)) {
            task[field] = prefixedRef;
          }
        }
      }
      if (task.depends_on.length > 0) {
        task.depends_on = [
          ...new Set(
            task.depends_on.map((dep) => {
              if (!unprefixedBatchIds.has(dep)) return dep;
              const prefixedDep = `${prefix}/${dep}`;
              return isValidConceptId(prefixedDep) ? prefixedDep : dep;
            }),
          ),
        ].sort();
      }
    }
  } else {
    for (const entry of parsed) {
      if (entry.linksMeta !== undefined && entry.linksMeta.length > 1) {
        entry.linksMeta.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
      }
    }
  }

  const sectionDescriptions = new Map<string, string>(nestedSectionDescriptions);
  // Root index.md is the canonical exported form, so its section descriptions take precedence.
  for (const [folder, desc] of rootSectionDescriptions) {
    sectionDescriptions.set(folder, desc);
  }

  const acl = hasWriteRestrictions(options.acl) ? options.acl : null;
  if (acl !== null) {
    if (!acl.rules.some((r) => r.access === "write") && !acl.canWrite("a")) {
      throw new LoredeskError("FORBIDDEN", "Write access denied for import");
    }
    for (const entry of parsed) {
      if (effectiveConceptStateAccess(acl, entry.id, entry.state) !== "write") {
        throw new LoredeskError("FORBIDDEN", `Write access denied for '${entry.id}'`, {
          id: entry.id,
        });
      }
    }
    for (const folder of sectionDescriptions.keys()) {
      if (!canWriteSectionPath(acl, folder)) {
        throw new LoredeskError("FORBIDDEN", `Write access denied for section '${folder}'`, {
          path: folder,
        });
      }
    }
  }

  const attachProvenance = (entries: readonly ParsedEntry[], defaultImportedAt: string): void => {
    const provenance = options.provenance;
    if (provenance === undefined) return;
    const importedAt = provenance.importedAt ?? defaultImportedAt;
    const cleanSourcePath = provenance.sourcePath?.replace(/^\/+|\/+$/g, "");
    for (const entry of entries) {
      entry.state.extra.provenance = {
        source: provenance.source,
        source_key: `${provenance.keyPrefix}#${entry.id}`,
        ...(provenance.sourceUrl !== undefined ? { source_url: provenance.sourceUrl } : {}),
        source_path:
          cleanSourcePath && cleanSourcePath !== ""
            ? `${cleanSourcePath}/${entry.path}`
            : entry.path,
        imported_at: importedAt,
        source_hash: sha256Prefixed(entry.rawContent),
      };
    }
  };

  if (options.dryRun === true) {
    return changes.readOnly(async (db, now) => {
      attachProvenance(parsed, now);
      const loadReadOnly = async (id: string): Promise<CurrentConcept | undefined> => {
        const row = await db.get<ConceptRow>("SELECT * FROM concepts WHERE id = ?", [id]);
        return row ? { row, state: await loadState(db, row) } : undefined;
      };

      const { existingConcepts, existingIdBySourceKey, existingProjects, existingTasks } =
        await loadExistingImportState(db);

      const { orderedEntries, keepIds } = await prepareOrderedEntries(
        parsed,
        existingConcepts,
        existingIdBySourceKey,
        existingProjects,
        existingTasks,
        onExisting,
        mode,
        loadReadOnly,
        skipped,
        warnings,
      );

      if (acl !== null) {
        for (const entry of orderedEntries) {
          if (effectiveConceptStateAccess(acl, entry.id, entry.state) !== "write") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${entry.id}'`, {
              id: entry.id,
            });
          }
          if (existingConcepts.has(entry.id)) {
            const currentAccess = await effectiveLiveConceptAccess(db, acl, entry.id);
            if (currentAccess !== "write") {
              throw new LoredeskError("FORBIDDEN", `Write access denied for '${entry.id}'`, {
                id: entry.id,
              });
            }
          }
        }
      }

      const importedIds: string[] = [];
      const createIds: string[] = [];
      const updateIds: string[] = [];
      const unchangedIds = new Set<string>();
      let created = 0;
      let updated = 0;
      let unchanged = 0;

      for (const entry of orderedEntries) {
        const current = await loadReadOnly(entry.id);
        if (current) {
          if (isUnchangedImportState(current.state, entry.state)) {
            unchanged++;
            unchangedIds.add(entry.id);
          } else {
            updated++;
            updateIds.push(entry.id);
          }
        } else {
          created++;
          createIds.push(entry.id);
        }
        importedIds.push(entry.id);
      }

      const ordCol = linksOrderColumn(db.dialect);
      for (const entry of orderedEntries) {
        const isUnchangedContent = unchangedIds.has(entry.id);
        let metaChanged = false;

        if (isUnchangedContent && entry.salience !== undefined) {
          const statRow = await db.get<{ salience: number }>(
            "SELECT salience FROM concept_stats WHERE concept_id = ?",
            [entry.id],
          );
          const currentSalience = statRow?.salience ?? DEFAULT_CONCEPT_SALIENCE;
          if (entry.salience !== currentSalience) {
            metaChanged = true;
          }
        }

        if (entry.linksMeta !== undefined && entry.linksMeta.length > 0) {
          if (isUnchangedContent) {
            for (const link of entry.linksMeta) {
              const existingLinks = await db.all<{ weight: number; kind: string | null }>(
                `SELECT weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY ${ordCol} ASC`,
                [entry.id, link.to],
              );
              if (existingLinks.length === 0) {
                warnings.push({
                  code: "INVALID_NAMESPACE",
                  path: entry.path,
                  message: `loredesk.links target '${link.to}' is not linked from the body, ignored`,
                });
                continue;
              }
              const first = existingLinks[0];
              if (!first) continue;
              const targetWeight = link.weight ?? first.weight;
              const targetKind = link.kind !== undefined ? link.kind : first.kind;
              if (
                existingLinks.some((row) => row.weight !== targetWeight || row.kind !== targetKind)
              ) {
                metaChanged = true;
              }
            }
          } else {
            const bodyDsts = new Set(extractLinks(entry.state.body, entry.id).map((l) => l.dst));
            for (const link of entry.linksMeta) {
              if (!bodyDsts.has(link.to)) {
                warnings.push({
                  code: "INVALID_NAMESPACE",
                  path: entry.path,
                  message: `loredesk.links target '${link.to}' is not linked from the body, ignored`,
                });
              }
            }
          }
        }

        if (metaChanged && isUnchangedContent) {
          unchangedIds.delete(entry.id);
          unchanged--;
          updated++;
          updateIds.push(entry.id);
        }
      }

      const toDelete =
        mode === "replace"
          ? await orderReplaceDeletions(db, existingConcepts, existingTasks, keepIds)
          : [];
      const deleted = toDelete.length;

      let sectionsUpdated = 0;
      if (sectionDescriptions.size > 0) {
        const existingSectionRows = await db.all<{ path: string; description: string }>(
          "SELECT path, description FROM sections",
        );
        const existingSections = new Map(existingSectionRows.map((r) => [r.path, r.description]));
        for (const [folder, desc] of sectionDescriptions) {
          const prev = existingSections.get(folder);
          if (onExisting === "skip" && prev !== undefined) continue;
          const cleanDesc = desc.trim();
          if (cleanDesc === "") {
            if (prev !== undefined) sectionsUpdated++;
          } else if (prev !== cleanDesc) {
            sectionsUpdated++;
          }
        }
      }

      const knownIds = new Set<string>(
        mode === "replace" ? [...keepIds, ...importedIds] : [...existingConcepts, ...importedIds],
      );
      collectBrokenLinksReadOnly(orderedEntries, knownIds, warnings);

      const sortedSkipped = skipped.sort();
      const out: ImportResult = {
        concepts: importedIds.sort(),
        created,
        updated,
        unchanged,
        skipped: sortedSkipped,
        warnings,
        dry_run: true,
        samples: {
          create: createIds.sort().slice(0, DRY_RUN_SAMPLE_LIMIT),
          update: updateIds.sort().slice(0, DRY_RUN_SAMPLE_LIMIT),
          skip: sortedSkipped.slice(0, DRY_RUN_SAMPLE_LIMIT),
        },
      };
      if (deleted > 0) out.deleted = deleted;
      if (sectionsUpdated > 0) out.sections_updated = sectionsUpdated;
      return out;
    });
  }

  const logMessage =
    options.log ??
    (parsed.length === 0 && sectionDescriptions.size > 0
      ? `import ${sectionDescriptions.size} section description(s)`
      : `import ${parsed.length} concept(s)`);

  return changes.transact(actor, "import", logMessage, async (scope) => {
    attachProvenance(parsed, scope.now);
    const { existingConcepts, existingIdBySourceKey, existingProjects, existingTasks } =
      await loadExistingImportState(scope.tx);

    const { orderedEntries, keepIds } = await prepareOrderedEntries(
      parsed,
      existingConcepts,
      existingIdBySourceKey,
      existingProjects,
      existingTasks,
      onExisting,
      mode,
      scope.load,
      skipped,
      warnings,
    );

    if (acl !== null) {
      for (const entry of orderedEntries) {
        if (effectiveConceptStateAccess(acl, entry.id, entry.state) !== "write") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${entry.id}'`, {
            id: entry.id,
          });
        }
        if (existingConcepts.has(entry.id)) {
          const currentAccess = await effectiveLiveConceptAccess(scope.tx, acl, entry.id);
          if (currentAccess !== "write") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${entry.id}'`, {
              id: entry.id,
            });
          }
        }
      }
    }

    const importedIds: string[] = [];
    const pathById = new Map<string, string>();
    const unchangedIds = new Set<string>();
    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const entry of orderedEntries) {
      const current = await scope.load(entry.id);
      if (current) {
        if (isUnchangedImportState(current.state, entry.state)) {
          unchanged++;
          unchangedIds.add(entry.id);
          importedIds.push(entry.id);
          pathById.set(entry.id, entry.path);
          continue;
        }
        await scope.put(entry.id, entry.state);
        updated++;
      } else {
        await scope.put(entry.id, entry.state);
        created++;
      }
      importedIds.push(entry.id);
      pathById.set(entry.id, entry.path);
    }

    const toDelete =
      mode === "replace"
        ? await orderReplaceDeletions(scope.tx, existingConcepts, existingTasks, keepIds)
        : [];
    for (const id of toDelete) {
      await scope.put(id, null);
    }
    const deleted = toDelete.length;

    // Apply loredesk.salience and loredesk.links after all concepts in the batch are
    // written so all links rows exist. Only call setters when values actually differ so
    // re-imports remain idempotent and open no change on no-ops.
    const ordCol = linksOrderColumn(scope.tx.dialect);
    for (const entry of orderedEntries) {
      let metaChanged = false;

      if (entry.salience !== undefined) {
        const statRow = await scope.tx.get<{ salience: number }>(
          "SELECT salience FROM concept_stats WHERE concept_id = ?",
          [entry.id],
        );
        const currentSalience = statRow?.salience ?? DEFAULT_CONCEPT_SALIENCE;
        if (entry.salience !== currentSalience) {
          const applied = await scope.setSalience(entry.id, entry.salience);
          if (applied) metaChanged = true;
        }
      }

      if (entry.linksMeta !== undefined && entry.linksMeta.length > 0) {
        for (const link of entry.linksMeta) {
          const existingLinks = await scope.tx.all<{ weight: number; kind: string | null }>(
            `SELECT weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY ${ordCol} ASC`,
            [entry.id, link.to],
          );
          if (existingLinks.length === 0) {
            warnings.push({
              code: "INVALID_NAMESPACE",
              path: entry.path,
              message: `loredesk.links target '${link.to}' is not linked from the body, ignored`,
            });
            continue;
          }
          const first = existingLinks[0];
          if (!first) continue;
          const targetWeight = link.weight ?? first.weight;
          const targetKind = link.kind !== undefined ? link.kind : first.kind;
          const differs = existingLinks.some(
            (row) => row.weight !== targetWeight || row.kind !== targetKind,
          );
          if (differs) {
            const applied = await scope.setLinkMetadata(
              entry.id,
              link.to,
              targetWeight,
              targetKind,
            );
            if (applied) metaChanged = true;
          }
        }
      }

      if (metaChanged && unchangedIds.has(entry.id)) {
        unchangedIds.delete(entry.id);
        unchanged--;
        updated++;
      }
    }

    let sectionsUpdated = 0;
    if (sectionDescriptions.size > 0) {
      const existingSections =
        onExisting === "skip"
          ? new Set(
              (await scope.tx.all<{ path: string }>("SELECT path FROM sections")).map(
                (r) => r.path,
              ),
            )
          : undefined;
      for (const [folder, desc] of sectionDescriptions) {
        if (existingSections?.has(folder)) continue;
        if (await scope.setSectionDescription(folder, desc)) {
          sectionsUpdated++;
        }
      }
    }

    await collectBrokenLinks(scope.tx, importedIds, pathById, warnings);

    const out: ImportResult = {
      concepts: importedIds.sort(),
      created,
      updated,
      unchanged,
      skipped: skipped.sort(),
      warnings,
    };
    if (deleted > 0) out.deleted = deleted;
    if (sectionsUpdated > 0) out.sections_updated = sectionsUpdated;
    const changeId = scope.change();
    if (changeId !== undefined) out.change = changeId;
    return out;
  });
}

/**
 * Walks a directory or unpacks a `.zip` / `.tar.gz` / `.tgz` archive on disk and imports
 * all OKF/Markdown concepts as a single `import` change.
 */
export async function importBundle(
  changes: ChangeService,
  actor: string,
  options: ImportBundleOptions,
): Promise<ImportResult> {
  if (options.dir.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Bundle path must not contain NUL bytes");
  }

  let entryStat: Awaited<ReturnType<typeof lstat>>;
  try {
    entryStat = await lstat(options.dir);
  } catch {
    throw new LoredeskError("NOT_FOUND", `Directory does not exist: ${options.dir}`, {
      dir: options.dir,
    });
  }

  if (entryStat.isSymbolicLink()) {
    throw new LoredeskError("INVALID_INPUT", `Bundle path must not be a symlink: ${options.dir}`, {
      dir: options.dir,
    });
  }

  const { dir, ...rest } = options;
  const label = basename(dir) || dir;
  let files: BundleFile[];

  if (entryStat.isFile()) {
    const lowerName = basename(dir).toLowerCase();
    if (lowerName.endsWith(".zip")) {
      if (entryStat.size > DEFAULT_MAX_ARCHIVE_BYTES) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Archive exceeds maximum compressed size (${DEFAULT_MAX_ARCHIVE_BYTES} bytes)`,
        );
      }
      const raw = await readFile(dir);
      if (raw.byteLength > DEFAULT_MAX_ARCHIVE_BYTES) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Archive exceeds maximum compressed size (${DEFAULT_MAX_ARCHIVE_BYTES} bytes)`,
        );
      }
      const unpacked = readZipWithOneNestedLevel(raw, label, {
        maxFiles: DEFAULT_MAX_FILES,
        maxFileBytes: DEFAULT_MAX_FILE_BYTES,
        maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
      });
      const stripped = stripSingleTopLevelDir(unpacked.files);
      files = [];
      for (const file of stripped) {
        if (!file.path.toLowerCase().endsWith(".md")) continue;
        files.push({ path: file.path, content: decodeUtf8(file.bytes) });
      }
    } else if (lowerName.endsWith(".tar.gz") || lowerName.endsWith(".tgz")) {
      if (entryStat.size > DEFAULT_MAX_ARCHIVE_BYTES) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Archive exceeds maximum compressed size (${DEFAULT_MAX_ARCHIVE_BYTES} bytes)`,
        );
      }
      const raw = await readFile(dir);
      if (raw.byteLength > DEFAULT_MAX_ARCHIVE_BYTES) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Archive exceeds maximum compressed size (${DEFAULT_MAX_ARCHIVE_BYTES} bytes)`,
        );
      }
      files = extractTarGz(raw, {
        maxArchiveBytes: DEFAULT_MAX_ARCHIVE_BYTES,
        stripSingleRootDir: true,
      });
    } else {
      files = await walkMarkdownFiles(dir);
    }
  } else {
    files = await walkMarkdownFiles(dir);
  }

  return importFiles(changes, actor, files, {
    ...rest,
    log: options.log ?? `import ${label}`,
  });
}
