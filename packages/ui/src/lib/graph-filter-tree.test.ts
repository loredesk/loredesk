import { describe, expect, it } from "vitest";
import {
  buildFilterTree,
  type FilterTreeNode,
  filterTreeNodes,
  getDefaultExpandedKeys,
  getNodeTriState,
  isOnlyBranch,
  isTaskNode,
  parseExcludeParam,
  projectKeyOfNode,
  serializeExcludeParam,
  toggleOnlyBranch,
  toggleTreeNode,
} from "./graph-filter-tree.js";
import type { GraphNode } from "./types.js";

function makeNode(overrides: Partial<GraphNode> & { id: string }): GraphNode {
  const slash = overrides.id.indexOf("/");
  const folder = overrides.folder ?? (slash === -1 ? "" : overrides.id.slice(0, slash));
  return {
    type: "Concept",
    folder,
    status: "published",
    salience: 0.5,
    reads: 1,
    degree: 1,
    orphan: false,
    ...overrides,
  };
}

function findNode(roots: readonly FilterTreeNode[], key: string): FilterTreeNode | undefined {
  for (const node of roots) {
    if (node.key === key) return node;
    const hit = findNode(node.children, key);
    if (hit) return hit;
  }
  return undefined;
}

describe("graph-filter-tree", () => {
  it("groups a 512-node desk (38 projects, 473 tasks, 1 sleep) with exact counts and sorting", () => {
    const projectSpecs: Array<{ slug: string; title: string; docs: number; tasks: number }> = [
      { slug: "loredesk", title: "Loredesk", docs: 12, tasks: 168 },
      { slug: "om-data-plane", title: "OM Data Plane", docs: 9, tasks: 112 },
      { slug: "cezar", title: "Cezar", docs: 7, tasks: 74 },
      { slug: "aitl", title: "AITL", docs: 5, tasks: 41 },
      { slug: "open-mercato-site", title: "Open Mercato Site", docs: 5, tasks: 23 },
    ];
    const noProjectTasks = 55; // 168 + 112 + 74 + 41 + 23 + 55 = 473

    const nodes: GraphNode[] = [];
    for (const p of projectSpecs) {
      nodes.push(makeNode({ id: `projects/${p.slug}`, title: p.title, type: "Project" }));
      for (let i = 1; i < p.docs; i++) {
        nodes.push(makeNode({ id: `projects/${p.slug}/doc-${i}`, title: `Doc ${i}` }));
      }
      for (let i = 0; i < p.tasks; i++) {
        nodes.push(
          makeNode({
            id: `tasks/t-${p.slug}-${i}`,
            type: "Task",
            kind: "task",
            project_id: `projects/${p.slug}`,
            project_title: p.title,
          }),
        );
      }
    }
    for (let i = 0; i < noProjectTasks; i++) {
      nodes.push(
        makeNode({
          id: `tasks/t-none-${i}`,
          type: "Task",
          kind: "task",
          project_id: null,
        }),
      );
    }
    nodes.push(makeNode({ id: "sleep/dream-2026-12-23", type: "Report", title: "Dream journal" }));

    expect(nodes).toHaveLength(512);

    const tree = buildFilterTree(nodes, "project");
    expect(tree.roots.map((r) => [r.key, r.count])).toEqual([
      ["tasks", 473],
      ["projects", 38],
      ["sleep", 1],
    ]);

    const tasksRoot = findNode(tree.roots, "tasks");
    expect(tasksRoot?.kind).toBe("task-root");
    expect(tasksRoot?.colorKey).toBeNull();
    const childSum = tasksRoot?.children.reduce((sum, c) => sum + c.count, 0);
    expect(childSum).toBe(473);
    // Sorted count desc, with (No project) ALWAYS last despite having 55 > 41 and 23
    expect(tasksRoot?.children.map((c) => [c.label, c.count])).toEqual([
      ["Loredesk", 168],
      ["OM Data Plane", 112],
      ["Cezar", 74],
      ["AITL", 41],
      ["Open Mercato Site", 23],
      ["(No project)", 55],
    ]);
    expect(tasksRoot?.children[tasksRoot.children.length - 1]).toMatchObject({
      key: "tasks#none",
      kind: "task-none",
      colorKey: "",
    });

    const projectsRoot = findNode(tree.roots, "projects");
    expect(projectsRoot?.colorKey).toBeNull();
    expect(projectsRoot?.children.map((c) => [c.key, c.count])).toEqual([
      ["projects/loredesk", 12],
      ["projects/om-data-plane", 9],
      ["projects/cezar", 7],
      ["projects/aitl", 5],
      ["projects/open-mercato-site", 5],
    ]);
    expect(projectsRoot?.children[0]?.colorKey).toBe("projects/loredesk");
    expect(tree.projectIds).toEqual([
      "projects/aitl",
      "projects/cezar",
      "projects/loredesk",
      "projects/om-data-plane",
      "projects/open-mercato-site",
    ]);

    // Every node maps to a valid leaf key
    expect(tree.nodeLeafKeyById.size).toBe(512);
    const leafSet = new Set(tree.allLeafKeys);
    for (const leafKey of tree.nodeLeafKeyById.values()) {
      expect(leafSet.has(leafKey)).toBe(true);
    }
  });

  it("creates synthetic (root) only when a folder has both direct concepts and subfolders, folds depth > 4, and omits leaf concepts", () => {
    const nodes: GraphNode[] = [
      // Root-level concept without '/'
      makeNode({ id: "readme" }),
      // Folder with direct concepts only -> NO synthetic (root)
      makeNode({ id: "notes/a" }),
      makeNode({ id: "notes/b" }),
      // Folder with both direct concepts AND subfolders -> synthetic (root)
      makeNode({ id: "projects/loredesk" }),
      makeNode({ id: "projects/loredesk/README" }),
      makeNode({ id: "projects/loredesk/decisions/adr-1" }),
      makeNode({ id: "projects/loredesk/decisions/adr-2" }),
      // Deep path (> 4 levels) folds into level 4 ("a/b/c/d")
      makeNode({ id: "a/b/c/d/e/f/deep-doc" }),
      makeNode({ id: "a/b/c/d/shallow-doc" }),
    ];

    const tree = buildFilterTree(nodes, "project");

    // Root-level (root) is always sorted last
    expect(tree.roots[tree.roots.length - 1]).toMatchObject({
      key: "",
      label: "(root)",
      kind: "root-concepts",
      count: 1,
    });

    // No leaf concept rows exist anywhere in the tree
    expect(findNode(tree.roots, "notes/a")).toBeUndefined();
    expect(findNode(tree.roots, "projects/loredesk/README")).toBeUndefined();
    expect(findNode(tree.roots, "projects/loredesk/decisions/adr-1")).toBeUndefined();

    // notes has no subfolders -> no synthetic (root)
    const notesNode = findNode(tree.roots, "notes");
    expect(notesNode?.children).toEqual([]);
    expect(notesNode?.count).toBe(2);

    // projects/loredesk has direct concepts (projects/loredesk + README) AND subfolder decisions
    const loredesk = findNode(tree.roots, "projects/loredesk");
    expect(loredesk?.count).toBe(4);
    expect(loredesk?.children.map((c) => [c.key, c.label, c.count, c.colorKey])).toEqual([
      ["projects/loredesk/decisions", "decisions", 2, "projects/loredesk"],
      ["projects/loredesk/(root)", "(root)", 2, "projects/loredesk"],
    ]);
    expect(tree.nodeLeafKeyById.get("projects/loredesk")).toBe("projects/loredesk/(root)");
    expect(tree.nodeLeafKeyById.get("projects/loredesk/README")).toBe("projects/loredesk/(root)");

    // Depth > 4 folded into level 4 ("a/b/c/d")
    const level4 = findNode(tree.roots, "a/b/c/d");
    expect(level4?.count).toBe(2);
    expect(level4?.children).toEqual([]);
    expect(tree.nodeLeafKeyById.get("a/b/c/d/e/f/deep-doc")).toBe("a/b/c/d");
    expect(tree.nodeLeafKeyById.get("a/b/c/d/shallow-doc")).toBe("a/b/c/d");
  });

  it("computes tri-state and handles checked -> unchecked, unchecked -> checked, and mixed -> checked transitions", () => {
    const nodes: GraphNode[] = [
      makeNode({ id: "tasks/t-1", kind: "task", project_id: "projects/a", project_title: "A" }),
      makeNode({ id: "tasks/t-2", kind: "task", project_id: "projects/b", project_title: "B" }),
      makeNode({ id: "sleep/s-1" }),
    ];
    const tree = buildFilterTree(nodes, "project");
    const tasksRoot = findNode(tree.roots, "tasks") as FilterTreeNode;
    const taskA = findNode(tree.roots, "tasks#projects/a") as FilterTreeNode;

    // Initially all checked
    let excluded = new Set<string>();
    expect(getNodeTriState(tasksRoot, excluded)).toBe("checked");

    // Unchecking one child makes parent mixed
    excluded = toggleTreeNode(taskA, excluded);
    expect(getNodeTriState(taskA, excluded)).toBe("unchecked");
    expect(getNodeTriState(tasksRoot, excluded)).toBe("mixed");

    // Clicking mixed parent selects ALL children (mixed -> checked)
    excluded = toggleTreeNode(tasksRoot, excluded);
    expect(getNodeTriState(tasksRoot, excluded)).toBe("checked");
    expect(getNodeTriState(taskA, excluded)).toBe("checked");
    expect(excluded.size).toBe(0);

    // Clicking checked parent unchecks all children
    excluded = toggleTreeNode(tasksRoot, excluded);
    expect(getNodeTriState(tasksRoot, excluded)).toBe("unchecked");
    expect(excluded.has("tasks#projects/a")).toBe(true);
    expect(excluded.has("tasks#projects/b")).toBe(true);
    expect(excluded.has("sleep")).toBe(false);

    // Clicking unchecked parent re-checks all children
    excluded = toggleTreeNode(tasksRoot, excluded);
    expect(getNodeTriState(tasksRoot, excluded)).toBe("checked");
    expect(excluded.size).toBe(0);
  });

  it("supports Only isolation and resets on second Only click", () => {
    const nodes: GraphNode[] = [
      makeNode({ id: "tasks/t-1", kind: "task", project_id: "projects/a", project_title: "A" }),
      makeNode({ id: "tasks/t-2", kind: "task", project_id: "projects/b", project_title: "B" }),
      makeNode({ id: "projects/a/doc" }),
      makeNode({ id: "sleep/s-1" }),
    ];
    const tree = buildFilterTree(nodes, "project");
    const taskA = findNode(tree.roots, "tasks#projects/a") as FilterTreeNode;

    let excluded = new Set<string>();
    expect(isOnlyBranch(taskA, tree.allLeafKeys, excluded)).toBe(false);

    // First Only isolates taskA
    excluded = toggleOnlyBranch(taskA, tree.allLeafKeys, excluded);
    expect(isOnlyBranch(taskA, tree.allLeafKeys, excluded)).toBe(true);
    expect(excluded.has("tasks#projects/a")).toBe(false);
    expect(excluded.has("tasks#projects/b")).toBe(true);
    expect(excluded.has("projects/a")).toBe(true);
    expect(excluded.has("sleep")).toBe(true);

    // Second Only on the same branch resets everything
    excluded = toggleOnlyBranch(taskA, tree.allLeafKeys, excluded);
    expect(excluded.size).toBe(0);
    expect(isOnlyBranch(taskA, tree.allLeafKeys, excluded)).toBe(false);
  });

  it("computes default expanded keys: tasks always expanded, roots <= 8 expanded, > 8 collapsed, depth >= 2 collapsed", () => {
    const nodes: GraphNode[] = [
      // 10 task projects -> tasks STILL expanded despite > 8 children
      ...Array.from({ length: 10 }, (_, i) =>
        makeNode({
          id: `tasks/t-${i}`,
          kind: "task",
          project_id: `projects/p${i}`,
        }),
      ),
      // Small root with 3 subfolders + depth-2 nested subfolder -> root expanded, depth-2 collapsed
      makeNode({ id: "company/sub1/deep/doc" }),
      makeNode({ id: "company/sub2/doc" }),
      makeNode({ id: "company/sub3/doc" }),
      // Large root with 9 subfolders (> 8) -> collapsed by default
      ...Array.from({ length: 9 }, (_, i) => makeNode({ id: `archive/y${i}/doc` })),
      // Leaf root -> not in expanded
      makeNode({ id: "sleep/dream-1" }),
    ];

    const tree = buildFilterTree(nodes, "project");
    const expanded = getDefaultExpandedKeys(tree.roots);

    expect(expanded.has("tasks")).toBe(true);
    expect(expanded.has("company")).toBe(true);
    expect(expanded.has("company/sub1")).toBe(false);
    expect(expanded.has("archive")).toBe(false);
    expect(expanded.has("sleep")).toBe(false);
  });

  it("serializes and parses ?exclude= URL parameter including root '' key and special characters", () => {
    expect(serializeExcludeParam(new Set())).toBeNull();
    expect(parseExcludeParam(null).size).toBe(0);

    const original = new Set(["", "tasks#projects/cezar", "projects/loredesk/(root)"]);
    const serialized = serializeExcludeParam(original);
    expect(serialized).toBe("(root),projects/loredesk/(root),tasks#projects/cezar");

    const parsed = parseExcludeParam(serialized);
    expect(parsed).toEqual(original);

    // Also decodes percent-encoded strings directly
    const fromEncoded = parseExcludeParam("tasks%23projects%2Fcezar,projects%2Faitl,%28root%29");
    expect(fromEncoded).toEqual(new Set(["tasks#projects/cezar", "projects/aitl", ""]));
  });

  it("filters tree nodes case-insensitively by label or key while preserving matching subtrees and ancestors", () => {
    const nodes: GraphNode[] = [
      makeNode({ id: "projects/loredesk/decisions/adr-1" }),
      makeNode({ id: "projects/loredesk/specs/spec-1" }),
      makeNode({ id: "projects/cezar/README" }),
      makeNode({
        id: "tasks/t-1",
        kind: "task",
        project_id: "projects/cezar",
        project_title: "Cezar Platform",
      }),
      makeNode({ id: "sleep/dream-1" }),
    ];

    const tree = buildFilterTree(nodes, "project");

    // Matching by label/key keeps ancestors and matching children (projects count 3 > tasks count 1)
    const byCezar = filterTreeNodes(tree.roots, "CEZAR");
    expect(byCezar.map((r) => r.key)).toEqual(["projects", "tasks"]);
    expect(byCezar[0]?.children.map((c) => c.key)).toEqual(["projects/cezar"]);
    expect(byCezar[1]?.children.map((c) => c.key)).toEqual(["tasks#projects/cezar"]);

    // Matching a parent node preserves its full subtree
    const byLoredesk = filterTreeNodes(tree.roots, "loredesk");
    const projRoot = findNode(byLoredesk, "projects");
    const lore = findNode(byLoredesk, "projects/loredesk");
    expect(projRoot?.children.map((c) => c.key)).toEqual(["projects/loredesk"]);
    expect(lore?.children.map((c) => c.key).sort()).toEqual([
      "projects/loredesk/decisions",
      "projects/loredesk/specs",
    ]);

    // Non-matching query returns empty array
    expect(filterTreeNodes(tree.roots, "nonexistent-xyz")).toEqual([]);
  });

  it("identifies task nodes and project keys consistently", () => {
    expect(isTaskNode({ id: "tasks/t-1", folder: "tasks" })).toBe(true);
    expect(isTaskNode({ id: "custom/item", folder: "custom", kind: "task" })).toBe(true);
    expect(isTaskNode({ id: "projects/alpha", folder: "projects" })).toBe(false);

    expect(
      projectKeyOfNode({
        id: "tasks/t-1",
        folder: "tasks",
        kind: "task",
        project_id: "projects/alpha",
      }),
    ).toBe("projects/alpha");
    expect(
      projectKeyOfNode({ id: "tasks/t-2", folder: "tasks", kind: "task", project_id: null }),
    ).toBeNull();
    expect(projectKeyOfNode({ id: "projects/alpha/spec", folder: "projects" })).toBe(
      "projects/alpha",
    );
    expect(projectKeyOfNode({ id: "projects/alpha", folder: "projects" })).toBe("projects/alpha");
    expect(projectKeyOfNode({ id: "company/policy", folder: "company" })).toBeNull();
  });
});
