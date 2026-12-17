import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { isLoredeskError } from "../errors.js";
import { importFiles } from "../okf/import.js";
import { openDatabase } from "../storage/open.js";
import {
  type AclAccess,
  type AclRule,
  aclReadableConceptSql,
  aclReadableIdSql,
  canReadTask,
  createAclView,
  loadCurrentAclVisibility,
} from "./index.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeRules(entries: readonly [string, AclAccess][]): AclRule[] {
  return entries.map(([prefix, access]) => ({ actor: "agent:test", prefix, access }));
}

describe("SQL ACL predicate compiler (aclReadableIdSql & aclReadableConceptSql)", () => {
  const candidateIds = [
    "a",
    "a/x",
    "a/b",
    "a/b/c",
    "a/b/c/d",
    "a/b/c-2",
    "a-old",
    "a-old/x",
    "family",
    "family/routines",
    "family/routines/morning",
    "family/routines/a/b",
    "family/routines-old",
    "family/routines-old/x",
    "finance",
    "finance/budget",
    "finance/2026/q1",
    "finance-old/budget",
    "pub",
    "pub/doc",
    "pub/secret",
    "pub/secret/item",
    "pub/secret/ok",
    "pub/secret/ok/child",
    "pub/secret-2/item",
    "projects/open",
    "projects/secret",
    "tasks/t-aaaaaa",
    "other/doc",
  ] as const;

  const ruleCases: readonly { name: string; rules: readonly [string, AclAccess][] }[] = [
    { name: "empty rules", rules: [] },
    { name: "read-only rules (no none)", rules: [["finance/", "read"]] },
    {
      name: "all-deny root '' none",
      rules: [["", "none"]],
    },
    {
      name: "'' none + 'a/' read",
      rules: [
        ["", "none"],
        ["a/", "read"],
      ],
    },
    {
      name: "segment boundary: 'family/routines' none vs 'family/routines-old'",
      rules: [["family/routines", "none"]],
    },
    {
      name: "segment boundary: '' none + 'family/routines' read",
      rules: [
        ["", "none"],
        ["family/routines", "read"],
      ],
    },
    {
      name: "'a' read + 'a/' none (longest prefix wins)",
      rules: [
        ["a", "read"],
        ["a/", "none"],
      ],
    },
    {
      name: "'a' none + 'a/' read (longest prefix wins)",
      rules: [
        ["a", "none"],
        ["a/", "read"],
      ],
    },
    {
      name: "nested none under write with deeper read re-allow",
      rules: [
        ["", "write"],
        ["pub/", "write"],
        ["pub/secret/", "none"],
        ["pub/secret/ok", "read"],
      ],
    },
    {
      name: "write under none with deeper none re-deny",
      rules: [
        ["", "none"],
        ["a/", "read"],
        ["a/b/", "write"],
        ["a/b/c", "none"],
      ],
    },
    {
      name: "trailing-slash exact stem exclusion ('finance/' none allows 'finance')",
      rules: [["finance/", "none"]],
    },
    {
      name: "complex overlapping rules",
      rules: [
        ["", "none"],
        ["finance", "read"],
        ["finance/", "none"],
        ["finance/2026/", "write"],
        ["pub/", "write"],
        ["pub/secret", "none"],
        ["pub/secret/ok", "write"],
        ["projects/open", "read"],
        ["tasks/", "write"],
      ],
    },
  ];

  it("matches acl.canRead(id) in SQLite across all rule sets and candidate ids", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    cleanups.push(() => storage.close());

    await storage.exec("CREATE TEMP TABLE test_ids (id TEXT PRIMARY KEY)");
    for (const id of candidateIds) {
      await storage.run("INSERT INTO test_ids (id) VALUES (?)", [id]);
    }

    for (const tc of ruleCases) {
      const acl = createAclView("agent:test", makeRules(tc.rules));
      const pred = aclReadableIdSql(acl, "id");
      const rows = await storage.all<{ id: string }>(
        `SELECT id FROM test_ids WHERE ${pred.sql} ORDER BY id`,
        pred.params,
      );
      const sqlAllowed = rows.map((r) => r.id);
      const jsAllowed = [...candidateIds].filter((id) => acl.canRead(id)).sort();
      expect(sqlAllowed, `mismatch for rule set: ${tc.name}`).toEqual(jsAllowed);
    }
  });

  it("rejects untrusted SQL column identifiers", () => {
    const acl = createAclView("agent:test", makeRules([["secret/", "none"]]));
    for (const bad of ["", "id; DROP TABLE concepts", "c.id OR 1=1", "1bad", "a.b.c"]) {
      let caught: unknown;
      try {
        aclReadableIdSql(acl, bad);
      } catch (err) {
        caught = err;
      }
      expect(isLoredeskError(caught) && caught.code === "INVALID_ARGUMENT").toBe(true);

      caught = undefined;
      try {
        aclReadableConceptSql(acl, bad);
      } catch (err) {
        caught = err;
      }
      expect(isLoredeskError(caught) && caught.code === "INVALID_ARGUMENT").toBe(true);
    }
  });

  it("aclReadableConceptSql matches canReadTask and loadCurrentAclVisibility.canReadId with D3 projects", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.projects.projectCreate("human:owner", {
      slug: "open",
      title: "Open Project",
      goal: "Visible",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "secret",
      title: "Secret Project",
      goal: "Hidden",
    });
    await desk.changes.write("human:owner", {
      id: "pub/doc",
      type: "Note",
      title: "Public Doc",
      body: "Visible note",
    });
    await desk.changes.write("human:owner", {
      id: "secret/doc",
      type: "Note",
      title: "Secret Doc",
      body: "Hidden note",
    });

    const taskInOpen = await desk.tasks.taskCreate("human:owner", {
      title: "Task in Open",
      body: "Visible task",
      project: "projects/open",
    });
    const taskInSecret = await desk.tasks.taskCreate("human:owner", {
      title: "Task in Secret",
      body: "D3 hidden task",
      project: "projects/secret",
    });
    const taskOwnHidden = await desk.tasks.taskCreate("human:owner", {
      title: "Individually Hidden Task",
      body: "Hidden by own id",
      project: "projects/open",
    });
    const taskNoProject = await desk.tasks.taskCreate("human:owner", {
      title: "Standalone Task",
      body: "No project",
    });

    // OKF-imported project outside `projects/` with a task pointing to it
    await importFiles(desk.changes, "human:owner", [
      {
        path: "finance/custom-proj.md",
        content: [
          "---",
          "type: Project",
          "title: Finance Custom Project",
          "project:",
          "  state: active",
          "  kinds:",
          "    - task",
          "---",
          "Custom project outside projects/",
        ].join("\n"),
      },
      {
        path: "tasks/t-fin001.md",
        content: [
          "---",
          "type: Task",
          "title: Finance Project Task",
          "task:",
          "  kind: task",
          "  state: open",
          "  created_by: human:owner",
          "  project: finance/custom-proj",
          "---",
          "Task in non-projects/ project",
        ].join("\n"),
      },
    ]);

    const taskProjects = new Map<string, string | null>([
      [taskInOpen.id, "projects/open"],
      [taskInSecret.id, "projects/secret"],
      [taskOwnHidden.id, "projects/open"],
      [taskNoProject.id, null],
      ["tasks/t-fin001", "finance/custom-proj"],
    ]);

    const scenarios: readonly { name: string; rules: readonly [string, AclAccess][] }[] = [
      { name: "no rules", rules: [] },
      { name: "read-only rules", rules: [["projects/secret", "read"]] },
      { name: "all-deny '' none", rules: [["", "none"]] },
      {
        name: "hide secret project + individual task + secret/",
        rules: [
          ["secret/", "none"],
          ["projects/secret", "none"],
          [taskOwnHidden.id, "none"],
        ],
      },
      {
        name: "default deny + pub/ read + projects/open read + tasks/ write",
        rules: [
          ["", "none"],
          ["pub/", "read"],
          ["projects/open", "read"],
          ["tasks/", "write"],
        ],
      },
      {
        name: "hide non-projects/ finance/ prefix (hides finance/custom-proj and its task)",
        rules: [["finance/", "none"]],
      },
      {
        name: "hide tasks/ completely while projects/open stays readable",
        rules: [["tasks/", "none"]],
      },
    ];

    const allConceptRows = await storage.all<{ id: string }>("SELECT id FROM concepts ORDER BY id");
    const allIds = allConceptRows.map((r) => r.id);

    for (const scenario of scenarios) {
      const acl = createAclView("agent:test", makeRules(scenario.rules));
      const pred = aclReadableConceptSql(acl, "c.id");
      const sqlVisible = (
        await storage.all<{ id: string }>(
          `SELECT c.id FROM concepts c WHERE ${pred.sql} ORDER BY c.id`,
          pred.params,
        )
      ).map((r) => r.id);

      const vis = await loadCurrentAclVisibility(storage, acl);
      const visVisible = allIds.filter((id) => vis.canReadId(id));
      const directVisible = allIds.filter((id) =>
        taskProjects.has(id) ? canReadTask(acl, id, taskProjects.get(id)) : acl.canRead(id),
      );

      expect(sqlVisible, `sql vs visibility for ${scenario.name}`).toEqual(visVisible);
      expect(sqlVisible, `sql vs direct canReadTask for ${scenario.name}`).toEqual(directVisible);
    }
  });
});

describe("loadCurrentAclVisibility optimization and fast path", () => {
  it("matches the full-scan algorithm across scenarios and skips DB queries when no rule has access 'none'", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.projects.projectCreate("human:owner", {
      slug: "open",
      title: "Open",
      goal: "Open",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "hidden",
      title: "Hidden",
      goal: "Hidden",
    });
    const tOpen = await desk.tasks.taskCreate("human:owner", {
      title: "Open task",
      body: "Visible",
      project: "projects/open",
    });
    const tHiddenProj = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden project task",
      body: "D3 hidden",
      project: "projects/hidden",
    });
    const tNoProj = await desk.tasks.taskCreate("human:owner", {
      title: "Standalone task",
      body: "No project",
    });
    await importFiles(desk.changes, "human:owner", [
      {
        path: "finance/proj.md",
        content: "---\ntype: Project\nproject:\n  state: active\n  kinds: [task]\n---\nFinance\n",
      },
      {
        path: "tasks/t-fin999.md",
        content:
          "---\ntype: Task\ntask:\n  kind: task\n  state: open\n  created_by: human:owner\n  project: finance/proj\n---\nFin task\n",
      },
    ]);

    const allIds = (await storage.all<{ id: string }>("SELECT id FROM concepts ORDER BY id")).map(
      (r) => r.id,
    );

    const legacyHiddenIds = async (acl: ReturnType<typeof createAclView>): Promise<string[]> => {
      const taskRows = await storage.all<{ concept_id: string; project_id: string }>(
        "SELECT concept_id, project_id FROM tasks WHERE project_id IS NOT NULL",
      );
      const hiddenTasks = new Set<string>();
      for (const row of taskRows) {
        if (!canReadTask(acl, row.concept_id, row.project_id)) {
          hiddenTasks.add(row.concept_id);
        }
      }
      return allIds.filter((id) => !acl.canRead(id) || hiddenTasks.has(id));
    };

    const allSpy = vi.spyOn(storage, "all");
    const getSpy = vi.spyOn(storage, "get");

    // Fast path: empty rules and read/write-only rules execute ZERO DB queries
    for (const fastRules of [
      [] as readonly [string, AclAccess][],
      [["projects/hidden", "read"]] as readonly [string, AclAccess][],
      [
        ["", "read"],
        ["pub/", "write"],
      ] as readonly [string, AclAccess][],
    ]) {
      allSpy.mockClear();
      getSpy.mockClear();
      const acl = createAclView("agent:fast", makeRules(fastRules));
      const vis = await loadCurrentAclVisibility(storage, acl);
      expect(allSpy).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();
      expect(vis.hiddenTaskIds.size).toBe(0);
      expect(allIds.filter((id) => vis.isHiddenId(id))).toEqual([]);
    }

    // Restrictive rules: queries tasks with SQL predicate, returns only D3-hidden tasks,
    // and produces the exact same hidden set as the legacy algorithm
    const restrictiveRuleSets: readonly (readonly [string, AclAccess][])[] = [
      [["", "none"]],
      [["projects/hidden", "none"]],
      [
        ["projects/hidden", "none"],
        [tOpen.id, "none"],
      ],
      [
        ["", "none"],
        ["tasks/", "write"],
        ["projects/open", "read"],
      ],
      [["finance/", "none"]],
      [[tNoProj.id, "none"]],
    ];

    for (const rules of restrictiveRuleSets) {
      const acl = createAclView("agent:restricted", makeRules(rules));
      const expectedHidden = await legacyHiddenIds(acl);

      allSpy.mockClear();
      getSpy.mockClear();
      const vis = await loadCurrentAclVisibility(storage, acl);
      expect(allSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).not.toHaveBeenCalled();
      const [sql] = allSpy.mock.calls[0] ?? [];
      expect(sql).toContain("FROM tasks WHERE project_id IS NOT NULL AND NOT (");
      // Never returns tasks from readable projects in the SQL result
      const returnedRows = (await allSpy.mock.results[0]?.value) as { concept_id: string }[];
      if (acl.canRead("projects/open")) {
        expect(returnedRows.map((r) => r.concept_id)).not.toContain(tOpen.id);
      }
      if (!acl.canRead("projects/hidden")) {
        expect(returnedRows.map((r) => r.concept_id)).toContain(tHiddenProj.id);
      }
      expect(allIds.filter((id) => vis.isHiddenId(id))).toEqual(expectedHidden);
    }

    allSpy.mockRestore();
    getSpy.mockRestore();
  });
});
