import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { ChangeService } from "../concepts/change-service.js";
import { sameState } from "../concepts/revisions.js";
import type { ConceptState } from "../concepts/types.js";
import { LoredeskError } from "../errors.js";
import { isConceptStatus, parseConceptFile } from "../frontmatter.js";
import { isValidConceptId, parseActorId, RESERVED_SEGMENTS } from "../ids.js";
import { linksOrderColumn } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import type { TaskState } from "../tasks/types.js";
import { parseLoredeskStatus, parseProjectNamespace, parseTaskNamespace } from "./namespaces.js";
import {
  type BundleFile,
  DEFAULT_CONCEPT_TYPE,
  type ImportBundleOptions,
  type ImportFilesOptions,
  type ImportResult,
  type ImportWarning,
} from "./types.js";

const BROKEN_LINK_CHUNK = 400;

interface ParsedEntry {
  id: string;
  path: string;
  state: ConceptState;
}

/** Normalises a relative path to POSIX separators and strips leading `./` or `/`. */
function normalizeRelPath(relPath: string): string {
  return relPath
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "");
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

/**
 * Walks a directory recursively and reads all `.md` files (excluding hidden files/dirs),
 * sorted deterministically by bundle-relative POSIX path.
 */
export async function walkMarkdownFiles(dir: string): Promise<BundleFile[]> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(dir);
  } catch {
    throw new LoredeskError("NOT_FOUND", `Directory does not exist: ${dir}`, { dir });
  }
  if (!info.isDirectory()) {
    throw new LoredeskError("NOT_FOUND", `Path is not a directory: ${dir}`, { dir });
  }

  const files: BundleFile[] = [];
  const visit = async (currentDir: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(currentDir, entry.name);
      const relPath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(fullPath, relPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const content = await readFile(fullPath, "utf8");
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

/**
 * Imports an in-memory collection of Markdown files into the desk as a single `import`
 * change. Skips `index.md` and `log.md`, preserves unknown frontmatter keys, and reports
 * warnings (including broken links) without failing on malformed OKF files.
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

  const warnings: ImportWarning[] = [];
  const skipped: string[] = [];
  const parsed: ParsedEntry[] = [];
  const seenIds = new Set<string>();
  const rootSectionDescriptions = new Map<string, string>();
  const nestedSectionDescriptions = new Map<string, string>();

  const sortedFiles = [...files].sort((a, b) =>
    normalizeRelPath(a.path).localeCompare(normalizeRelPath(b.path)),
  );

  for (const file of sortedFiles) {
    const relPath = normalizeRelPath(file.path);
    if (relPath === "" || isHiddenPath(relPath) || !relPath.toLowerCase().endsWith(".md")) {
      skipped.push(relPath);
      continue;
    }
    if (isReservedMarkdownPath(relPath)) {
      const lower = relPath.toLowerCase();
      let consumed = false;
      if (lower === "index.md") {
        const extracted = extractDescriptionsFromRootIndex(file.content);
        if (extracted.size > 0) {
          consumed = true;
          for (const [folder, desc] of extracted) {
            rootSectionDescriptions.set(folder, desc);
          }
        }
      } else if (lower.endsWith("/index.md")) {
        const folder = relPath.slice(0, -"/index.md".length);
        if (isValidConceptId(folder)) {
          const desc = extractDescriptionFromFolderIndex(file.content);
          if (desc !== undefined) {
            consumed = true;
            nestedSectionDescriptions.set(folder, desc);
          }
        }
      }
      if (!consumed) skipped.push(relPath);
      continue;
    }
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
    const extra: Record<string, unknown> = { ...doc.extra };
    if (
      doc.loredesk &&
      typeof doc.loredesk.merged_into === "string" &&
      doc.loredesk.merged_into.trim() !== ""
    ) {
      extra.loredesk = { merged_into: doc.loredesk.merged_into };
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
    if (doc.timestamp !== undefined) state.timestamp = doc.timestamp;
    if (doc.project !== undefined) {
      state.project = parseProjectNamespace(doc.project, relPath, warnings);
    }
    if (doc.task !== undefined) {
      state.task = parseTaskNamespace(doc.task, actor, relPath, warnings);
    }
    parsed.push({ id, path: relPath, state });
  }

  const sectionDescriptions = new Map<string, string>(nestedSectionDescriptions);
  // Root index.md is the canonical exported form, so its section descriptions take precedence.
  for (const [folder, desc] of rootSectionDescriptions) {
    sectionDescriptions.set(folder, desc);
  }
  const logMessage =
    options.log ??
    (parsed.length === 0 && sectionDescriptions.size > 0
      ? `import ${sectionDescriptions.size} section description(s)`
      : `import ${parsed.length} concept(s)`);

  return changes.transact(actor, "import", logMessage, async (scope) => {
    const existingConcepts = new Set(
      (await scope.tx.all<{ id: string }>("SELECT id FROM concepts")).map((r) => r.id),
    );
    const existingProjects = new Set(
      (await scope.tx.all<{ concept_id: string }>("SELECT concept_id FROM projects")).map(
        (r) => r.concept_id,
      ),
    );
    const existingTasks = new Set(
      (await scope.tx.all<{ concept_id: string }>("SELECT concept_id FROM tasks")).map(
        (r) => r.concept_id,
      ),
    );

    const activeEntries: ParsedEntry[] = [];
    for (const entry of parsed) {
      if (existingConcepts.has(entry.id)) {
        if (onExisting === "error") {
          const current = await scope.load(entry.id);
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

    const allProjects = new Set<string>(existingProjects);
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

    const orderedEntries = [...nonTasks, ...orderTaskEntries(taskEntries, existingTasks, warnings)];

    const importedIds: string[] = [];
    const pathById = new Map<string, string>();
    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const entry of orderedEntries) {
      const current = await scope.load(entry.id);
      if (current) {
        if (sameState(current.state, entry.state)) {
          unchanged++;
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
    if (sectionsUpdated > 0) out.sections_updated = sectionsUpdated;
    const changeId = scope.change();
    if (changeId !== undefined) out.change = changeId;
    return out;
  });
}

/**
 * Walks a directory on disk and imports all OKF/Markdown concepts as a single `import` change.
 */
export async function importBundle(
  changes: ChangeService,
  actor: string,
  options: ImportBundleOptions,
): Promise<ImportResult> {
  const files = await walkMarkdownFiles(options.dir);
  const { dir, ...rest } = options;
  const label = basename(dir) || dir;
  return importFiles(changes, actor, files, {
    ...rest,
    log: options.log ?? `import ${label}`,
  });
}
