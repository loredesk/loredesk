import type { GraphNode } from "./types.js";

export type TreeKey = string;
export type FilterTreeKind =
  "folder" | "task-root" | "task-project" | "task-none" | "root-concepts";
export type TriState = "checked" | "unchecked" | "mixed";
export type GraphColorBy = "project" | "folder";

export interface FilterTreeNode {
  key: TreeKey;
  label: string;
  kind: FilterTreeKind;
  colorKey: string | null;
  count: number;
  children: FilterTreeNode[];
  leafKeys: TreeKey[];
}

export interface FilterTreeResult {
  roots: FilterTreeNode[];
  nodeLeafKeyById: Map<string, TreeKey>;
  allLeafKeys: TreeKey[];
  taskLeafKeys: TreeKey[];
  projectIds: string[];
}

const MAX_FOLDER_DEPTH = 4;
const ROOT_EXCLUDE_TOKEN = "(root)";

/** Returns true when a graph node represents a task (by backend `kind` or legacy `tasks/` path). */
export function isTaskNode(node: Pick<GraphNode, "id" | "folder" | "kind">): boolean {
  return node.kind === "task" || node.folder === "tasks" || node.id.startsWith("tasks/");
}

/**
 * Returns the full project concept id (`projects/<slug>`) a node belongs to, or `null` if none.
 * Tasks resolve via `project_id`; knowledge concepts resolve via the `projects/<slug>` prefix.
 */
export function projectKeyOfNode(
  node: Pick<GraphNode, "id" | "folder" | "kind" | "project_id">,
): string | null {
  if (isTaskNode(node)) {
    const pid = node.project_id?.trim();
    return pid ? pid : null;
  }
  if (node.id.startsWith("projects/")) {
    const parts = node.id.split("/");
    const slug = parts[1];
    if (slug && slug !== "") return `projects/${slug}`;
  }
  return null;
}

function isAlwaysLastKind(kind: FilterTreeKind): boolean {
  return kind === "task-none" || kind === "root-concepts";
}

function compareTreeNodes(a: FilterTreeNode, b: FilterTreeNode): number {
  const aLast = isAlwaysLastKind(a.kind) ? 1 : 0;
  const bLast = isAlwaysLastKind(b.kind) ? 1 : 0;
  if (aLast !== bLast) return aLast - bLast;
  if (b.count !== a.count) return b.count - a.count;
  return a.label.localeCompare(b.label);
}

function folderColorKey(
  folderKey: string,
  hasChildren: boolean,
  colorBy: GraphColorBy,
): string | null {
  if (folderKey === "") return "";
  const parts = folderKey.split("/");
  const top = parts[0] ?? "";
  if (colorBy === "folder") return top;
  if (top === "projects") {
    if (parts.length === 1) return hasChildren ? null : "";
    const slug = parts[1];
    if (slug && slug !== "(root)") return `projects/${slug}`;
    return "";
  }
  return "";
}

interface FolderBucket {
  key: string;
  label: string;
  directIds: string[];
  children: Map<string, FolderBucket>;
}

function getOrCreateFolderBucket(
  rootBuckets: Map<string, FolderBucket>,
  segments: readonly string[],
): FolderBucket {
  let map = rootBuckets;
  let current: FolderBucket | undefined;
  let path = "";
  for (const seg of segments) {
    path = path === "" ? seg : `${path}/${seg}`;
    let bucket = map.get(seg);
    if (!bucket) {
      bucket = { key: path, label: seg, directIds: [], children: new Map() };
      map.set(seg, bucket);
    }
    current = bucket;
    map = bucket.children;
  }
  // Caller guarantees segments.length >= 1.
  return current as FolderBucket;
}

/**
 * Builds the deterministic hierarchical filter tree from loaded graph nodes.
 * - Tasks are grouped under root `tasks` by `project_id` + `(No project)`.
 * - Knowledge concepts are grouped by folder path up to depth 4 (no leaf concept rows).
 * - Folders with both direct concepts and subfolders place direct concepts in a synthetic `(root)` child.
 */
export function buildFilterTree(
  nodes: readonly GraphNode[],
  colorBy: GraphColorBy,
): FilterTreeResult {
  const nodeLeafKeyById = new Map<string, TreeKey>();
  const projectIdSet = new Set<string>();

  const taskNodes: GraphNode[] = [];
  const conceptNodes: GraphNode[] = [];

  for (const node of nodes) {
    const pk = projectKeyOfNode(node);
    if (pk !== null) projectIdSet.add(pk);
    if (isTaskNode(node)) {
      taskNodes.push(node);
    } else {
      conceptNodes.push(node);
    }
  }

  const roots: FilterTreeNode[] = [];
  const taskLeafKeys: TreeKey[] = [];

  // 1. Tasks root grouped by project_id + (No project)
  if (taskNodes.length > 0) {
    const projectGroups = new Map<
      string,
      { key: TreeKey; projectId: string; title: string | undefined; count: number }
    >();
    let noProjectCount = 0;

    for (const task of taskNodes) {
      const pid = task.project_id?.trim();
      if (pid) {
        const key = `tasks#${pid}`;
        nodeLeafKeyById.set(task.id, key);
        const existing = projectGroups.get(pid);
        const candidateTitle = task.project_title?.trim();
        if (existing) {
          existing.count += 1;
          if (!existing.title && candidateTitle) existing.title = candidateTitle;
        } else {
          projectGroups.set(pid, {
            key,
            projectId: pid,
            title: candidateTitle || undefined,
            count: 1,
          });
        }
      } else {
        nodeLeafKeyById.set(task.id, "tasks#none");
        noProjectCount += 1;
      }
    }

    const taskChildren: FilterTreeNode[] = [];
    for (const group of projectGroups.values()) {
      taskChildren.push({
        key: group.key,
        label: group.title || group.projectId.replace(/^projects\//, ""),
        kind: "task-project",
        colorKey: colorBy === "project" ? group.projectId : "tasks",
        count: group.count,
        children: [],
        leafKeys: [group.key],
      });
    }
    if (noProjectCount > 0) {
      taskChildren.push({
        key: "tasks#none",
        label: "(No project)",
        kind: "task-none",
        colorKey: colorBy === "project" ? "" : "tasks",
        count: noProjectCount,
        children: [],
        leafKeys: ["tasks#none"],
      });
    }

    taskChildren.sort(compareTreeNodes);
    for (const child of taskChildren) {
      taskLeafKeys.push(child.key);
    }

    roots.push({
      key: "tasks",
      label: "tasks",
      kind: "task-root",
      colorKey: colorBy === "folder" ? "tasks" : null,
      count: taskNodes.length,
      children: taskChildren,
      leafKeys: [...taskLeafKeys],
    });
  }

  // 2. Knowledge concepts grouped by folder path (max depth 4)
  const rootConceptIds: string[] = [];
  const existingFolderPaths = new Set<string>();
  const slashedConcepts: Array<{ node: GraphNode; parts: string[] }> = [];

  for (const node of conceptNodes) {
    if (!node.id.includes("/")) {
      rootConceptIds.push(node.id);
      continue;
    }
    const parts = node.id.split("/");
    slashedConcepts.push({ node, parts });
    const dirParts = parts.slice(0, -1).slice(0, MAX_FOLDER_DEPTH);
    let acc = "";
    for (const seg of dirParts) {
      acc = acc === "" ? seg : `${acc}/${seg}`;
      existingFolderPaths.add(acc);
    }
  }

  const rootBuckets = new Map<string, FolderBucket>();
  for (const { node, parts } of slashedConcepts) {
    const folderSegments =
      parts.length <= MAX_FOLDER_DEPTH && existingFolderPaths.has(node.id)
        ? parts.slice(0, MAX_FOLDER_DEPTH)
        : parts.slice(0, -1).slice(0, MAX_FOLDER_DEPTH);
    const bucket = getOrCreateFolderBucket(rootBuckets, folderSegments);
    bucket.directIds.push(node.id);
  }

  const materializeBucket = (bucket: FolderBucket): FilterTreeNode => {
    const childNodes: FilterTreeNode[] = [];
    for (const childBucket of bucket.children.values()) {
      childNodes.push(materializeBucket(childBucket));
    }

    const hasSubfolders = childNodes.length > 0;
    if (hasSubfolders && bucket.directIds.length > 0) {
      const rootChildKey = `${bucket.key}/(root)`;
      for (const id of bucket.directIds) {
        nodeLeafKeyById.set(id, rootChildKey);
      }
      childNodes.push({
        key: rootChildKey,
        label: "(root)",
        kind: "root-concepts",
        colorKey: folderColorKey(rootChildKey, false, colorBy),
        count: bucket.directIds.length,
        children: [],
        leafKeys: [rootChildKey],
      });
    } else if (!hasSubfolders) {
      for (const id of bucket.directIds) {
        nodeLeafKeyById.set(id, bucket.key);
      }
    }

    childNodes.sort(compareTreeNodes);
    const count = hasSubfolders
      ? childNodes.reduce((sum, c) => sum + c.count, 0)
      : bucket.directIds.length;
    const leafKeys = hasSubfolders ? childNodes.flatMap((c) => c.leafKeys) : [bucket.key];

    return {
      key: bucket.key,
      label: bucket.label,
      kind: "folder",
      colorKey: folderColorKey(bucket.key, hasSubfolders, colorBy),
      count,
      children: childNodes,
      leafKeys,
    };
  };

  for (const bucket of rootBuckets.values()) {
    roots.push(materializeBucket(bucket));
  }

  if (rootConceptIds.length > 0) {
    for (const id of rootConceptIds) {
      nodeLeafKeyById.set(id, "");
    }
    roots.push({
      key: "",
      label: "(root)",
      kind: "root-concepts",
      colorKey: "",
      count: rootConceptIds.length,
      children: [],
      leafKeys: [""],
    });
  }

  roots.sort(compareTreeNodes);
  const allLeafKeys = roots.flatMap((r) => r.leafKeys);
  const projectIds = [...projectIdSet].sort((a, b) => a.localeCompare(b));

  return {
    roots,
    nodeLeafKeyById,
    allLeafKeys,
    taskLeafKeys,
    projectIds,
  };
}

/**
 * Default expanded tree keys:
 * - `tasks` root always expanded when it has children
 * - other roots expanded when `children.length > 0 && children.length <= 8`
 * - levels >= 2 collapsed
 */
export function getDefaultExpandedKeys(roots: readonly FilterTreeNode[]): Set<TreeKey> {
  const expanded = new Set<TreeKey>();
  for (const root of roots) {
    if (root.children.length === 0) continue;
    if (root.kind === "task-root" || root.children.length <= 8) {
      expanded.add(root.key);
    }
  }
  return expanded;
}

/** Computes the tri-state (`checked`, `unchecked`, or `mixed`) of any tree node from excluded leaf keys. */
export function getNodeTriState(
  node: FilterTreeNode,
  excludedKeys: ReadonlySet<TreeKey>,
): TriState {
  if (node.leafKeys.length === 0) {
    return excludedKeys.has(node.key) ? "unchecked" : "checked";
  }
  let excludedCount = 0;
  for (const key of node.leafKeys) {
    if (excludedKeys.has(key)) excludedCount += 1;
  }
  if (excludedCount === 0) return "checked";
  if (excludedCount === node.leafKeys.length) return "unchecked";
  return "mixed";
}

/**
 * Toggles a tree node:
 * - `checked` -> exclude all leafKeys in subtree
 * - `unchecked` or `mixed` -> include all leafKeys in subtree
 */
export function toggleTreeNode(
  node: FilterTreeNode,
  excludedKeys: ReadonlySet<TreeKey>,
): Set<TreeKey> {
  const state = getNodeTriState(node, excludedKeys);
  const next = new Set(excludedKeys);
  if (state === "checked") {
    for (const key of node.leafKeys) next.add(key);
  } else {
    for (const key of node.leafKeys) next.delete(key);
  }
  return next;
}

/** Returns true when `excludedKeys` isolates exactly this branch (and at least one other leaf exists). */
export function isOnlyBranch(
  node: FilterTreeNode,
  allLeafKeys: readonly TreeKey[],
  excludedKeys: ReadonlySet<TreeKey>,
): boolean {
  if (node.leafKeys.length === 0 || allLeafKeys.length <= node.leafKeys.length) return false;
  const branchSet = new Set(node.leafKeys);
  for (const key of allLeafKeys) {
    const excluded = excludedKeys.has(key);
    if (branchSet.has(key)) {
      if (excluded) return false;
    } else if (!excluded) {
      return false;
    }
  }
  return true;
}

/** Isolates a branch (`Only`), or resets to all included when the branch is already isolated. */
export function toggleOnlyBranch(
  node: FilterTreeNode,
  allLeafKeys: readonly TreeKey[],
  excludedKeys: ReadonlySet<TreeKey>,
): Set<TreeKey> {
  if (isOnlyBranch(node, allLeafKeys, excludedKeys)) {
    return new Set<TreeKey>();
  }
  const branchSet = new Set(node.leafKeys);
  const next = new Set<TreeKey>();
  for (const key of allLeafKeys) {
    if (!branchSet.has(key)) next.add(key);
  }
  return next;
}

/** Case-insensitive search across label and key, keeping matching subtrees and their ancestors. */
export function filterTreeNodes(roots: readonly FilterTreeNode[], query: string): FilterTreeNode[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...roots];

  const visit = (node: FilterTreeNode): FilterTreeNode | null => {
    const selfMatch = node.label.toLowerCase().includes(q) || node.key.toLowerCase().includes(q);
    if (selfMatch) return node;
    if (node.children.length === 0) return null;
    const matchedChildren: FilterTreeNode[] = [];
    for (const child of node.children) {
      const m = visit(child);
      if (m) matchedChildren.push(m);
    }
    if (matchedChildren.length === 0) return null;
    return {
      ...node,
      children: matchedChildren,
    };
  };

  const out: FilterTreeNode[] = [];
  for (const root of roots) {
    const m = visit(root);
    if (m) out.push(m);
  }
  return out;
}

/** Serializes excluded leaf keys into a deterministic URL `?exclude=` value (`""` -> `"(root)"`). */
export function serializeExcludeParam(excludedKeys: ReadonlySet<TreeKey>): string | null {
  if (excludedKeys.size === 0) return null;
  const tokens = [...excludedKeys]
    .map((key) => (key === "" ? ROOT_EXCLUDE_TOKEN : key))
    .sort((a, b) => a.localeCompare(b));
  return tokens.join(",");
}

/** Parses a URL `?exclude=` value back into a Set of excluded leaf keys (`"(root)"` -> `""`). */
export function parseExcludeParam(raw: string | null): Set<TreeKey> {
  const out = new Set<TreeKey>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    let decoded = trimmed;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      decoded = trimmed;
    }
    out.add(decoded === ROOT_EXCLUDE_TOKEN ? "" : decoded);
  }
  return out;
}
