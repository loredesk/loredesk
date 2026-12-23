import { describe, expect, it } from "vitest";
import {
  buildProjectFilterOptions,
  countProjectFilterTotal,
  matchesProjectFilter,
  NO_PROJECT_FILTER,
  parseProjectFilter,
  projectFilterEmptyMessage,
  projectFilterSubline,
  resolveProjectFilterLabel,
  serializeProjectFilter,
} from "./my-tasks-project-filter.js";

describe("my-tasks-project-filter", () => {
  describe("buildProjectFilterOptions & total count", () => {
    it("counts tasks per project, sorts deterministically by label then id, and appends (No project)", () => {
      const tasks = [
        { project: "projects/zeta" },
        { project: "projects/alpha" },
        { project: "projects/alpha" },
        { project: "projects/dup-b" },
        { project: "projects/dup-a" },
        { project: null },
        { project: undefined },
        { project: "   " },
      ];
      const projects = [
        { id: "projects/zeta", title: "Zeta" },
        { id: "projects/alpha", title: "Alpha" },
        { id: "projects/dup-b", title: "Same Name" },
        { id: "projects/dup-a", title: "Same Name" },
        { id: "projects/unused", title: "Unused Project" },
      ];

      const options = buildProjectFilterOptions(tasks, projects);
      expect(options).toEqual([
        { value: "projects/alpha", label: "Alpha", count: 2 },
        { value: "projects/dup-a", label: "Same Name", count: 1 },
        { value: "projects/dup-b", label: "Same Name", count: 1 },
        { value: "projects/zeta", label: "Zeta", count: 1 },
        { value: NO_PROJECT_FILTER, label: "(No project)", count: 3 },
      ]);
      expect(countProjectFilterTotal(tasks)).toBe(8);
    });

    it("omits (No project) when every task has a project", () => {
      const tasks = [{ project: "projects/alpha" }, { project: "projects/beta" }];
      const projects = [
        { id: "projects/alpha", title: "Alpha" },
        { id: "projects/beta", title: "Beta" },
      ];

      expect(buildProjectFilterOptions(tasks, projects)).toEqual([
        { value: "projects/alpha", label: "Alpha", count: 1 },
        { value: "projects/beta", label: "Beta", count: 1 },
      ]);
    });

    it("falls back from missing or blank title to slug/id", () => {
      const tasks = [
        { project: "projects/no-record" },
        { project: "projects/blank-title" },
        { project: "plain-slug" },
      ];
      const projects = [{ id: "projects/blank-title", title: "   " }];

      expect(buildProjectFilterOptions(tasks, projects)).toEqual([
        { value: "projects/blank-title", label: "blank-title", count: 1 },
        { value: "projects/no-record", label: "no-record", count: 1 },
        { value: "plain-slug", label: "plain-slug", count: 1 },
      ]);
      expect(resolveProjectFilterLabel("projects/foo", [])).toBe("foo");
      expect(resolveProjectFilterLabel(NO_PROJECT_FILTER, [])).toBe("(No project)");
    });

    it("returns empty options and zero total for an empty task list", () => {
      expect(buildProjectFilterOptions([], [])).toEqual([]);
      expect(countProjectFilterTotal([])).toBe(0);
    });
  });

  describe("matchesProjectFilter", () => {
    it("matches all tasks when filter is null", () => {
      expect(matchesProjectFilter({ project: "projects/foo" }, null)).toBe(true);
      expect(matchesProjectFilter({ project: null }, null)).toBe(true);
      expect(matchesProjectFilter({}, null)).toBe(true);
    });

    it("matches only uncategorized tasks for NO_PROJECT_FILTER", () => {
      expect(matchesProjectFilter({ project: null }, NO_PROJECT_FILTER)).toBe(true);
      expect(matchesProjectFilter({ project: undefined }, NO_PROJECT_FILTER)).toBe(true);
      expect(matchesProjectFilter({ project: "" }, NO_PROJECT_FILTER)).toBe(true);
      expect(matchesProjectFilter({ project: "projects/foo" }, NO_PROJECT_FILTER)).toBe(false);
    });

    it("matches exact project ids including slashes", () => {
      expect(matchesProjectFilter({ project: "projects/foo" }, "projects/foo")).toBe(true);
      expect(matchesProjectFilter({ project: "projects/foo/bar" }, "projects/foo")).toBe(false);
      expect(matchesProjectFilter({ project: null }, "projects/foo")).toBe(false);
    });
  });

  describe("parseProjectFilter & serializeProjectFilter", () => {
    it("parses empty, __none__, and slashed project ids", () => {
      expect(parseProjectFilter("")).toBeNull();
      expect(parseProjectFilter("?")).toBeNull();
      expect(parseProjectFilter("?project=")).toBeNull();
      expect(parseProjectFilter("?project=%20%20")).toBeNull();
      expect(parseProjectFilter("?project=__none__")).toBe(NO_PROJECT_FILTER);
      expect(parseProjectFilter("?project=projects%2Ffoo")).toBe("projects/foo");
      expect(parseProjectFilter("?task=tasks%2Ft-1&project=projects%2Ffoo")).toBe("projects/foo");
      expect(parseProjectFilter("/tasks?task=x&project=projects%2Ffoo")).toBe("projects/foo");
    });

    it("serializes while preserving other params and removes project when All (null)", () => {
      expect(serializeProjectFilter("", "projects/foo")).toBe("?project=projects%2Ffoo");
      expect(serializeProjectFilter("?task=x", "projects/foo")).toBe(
        "?task=x&project=projects%2Ffoo",
      );
      expect(serializeProjectFilter("?task=x", NO_PROJECT_FILTER)).toBe("?task=x&project=__none__");
      expect(serializeProjectFilter("?task=x&project=projects%2Ffoo", null)).toBe("?task=x");
      expect(serializeProjectFilter("?project=projects%2Ffoo", null)).toBe("");
      expect(serializeProjectFilter("/tasks?task=x&project=projects%2Ffoo", "projects/bar")).toBe(
        "?task=x&project=projects%2Fbar",
      );
    });

    it("round-trips slashed project ids and __none__ losslessly", () => {
      const encoded = serializeProjectFilter("?task=x", "projects/foo/sub");
      expect(parseProjectFilter(encoded)).toBe("projects/foo/sub");
      const noneEncoded = serializeProjectFilter("?task=x", NO_PROJECT_FILTER);
      expect(parseProjectFilter(noneEncoded)).toBe(NO_PROJECT_FILTER);
    });
  });

  describe("projectFilterEmptyMessage", () => {
    it("formats project-scoped messages for needs_you and other tabs", () => {
      expect(projectFilterEmptyMessage("needs_you", "Alpha", false)).toBe(
        "No tasks in Alpha need you",
      );
      expect(projectFilterEmptyMessage("waiting_on_agents", "Alpha", false)).toBe(
        "No matching tasks in Alpha",
      );
      expect(projectFilterEmptyMessage("created_by_me", "Alpha", false)).toBe(
        "No matching tasks in Alpha",
      );
      expect(projectFilterEmptyMessage("done", "Alpha", false)).toBe("No matching tasks in Alpha");
      expect(projectFilterEmptyMessage("all", "Alpha", false)).toBe("No matching tasks in Alpha");
    });

    it("formats unassigned messages when isNoProject is true", () => {
      expect(projectFilterEmptyMessage("needs_you", "(No project)", true)).toBe(
        "No unassigned tasks need you",
      );
      expect(projectFilterEmptyMessage("waiting_on_agents", "(No project)", true)).toBe(
        "No matching unassigned tasks",
      );
      expect(projectFilterEmptyMessage("created_by_me", "(No project)", true)).toBe(
        "No matching unassigned tasks",
      );
      expect(projectFilterEmptyMessage("done", "(No project)", true)).toBe(
        "No matching unassigned tasks",
      );
      expect(projectFilterEmptyMessage("all", "(No project)", true)).toBe(
        "No matching unassigned tasks",
      );
    });
  });

  describe("projectFilterSubline", () => {
    it("shows overall waiting count when filteredWaiting is 0 and unfilteredWaiting > 0", () => {
      const msg = projectFilterSubline({
        label: "Alpha",
        filteredWaiting: 0,
        unfilteredWaiting: 3,
        isNoProject: false,
      });
      expect(msg).toBe("0 waiting in Alpha · 3 waiting overall");
      expect(msg).not.toContain("Inbox zero");
    });

    it("omits overall waiting count when unfilteredWaiting is also 0", () => {
      const msg = projectFilterSubline({
        label: "Alpha",
        filteredWaiting: 0,
        unfilteredWaiting: 0,
        isNoProject: false,
      });
      expect(msg).toBe("0 waiting in Alpha");
      expect(msg).not.toContain("Inbox zero");
    });

    it("uses 'without a project' when isNoProject is true and never mentions Inbox zero", () => {
      const withOverall = projectFilterSubline({
        label: "(No project)",
        filteredWaiting: 0,
        unfilteredWaiting: 2,
        isNoProject: true,
      });
      expect(withOverall).toBe("0 waiting without a project · 2 waiting overall");
      expect(withOverall).not.toContain("Inbox zero");

      const zeroOverall = projectFilterSubline({
        label: "(No project)",
        filteredWaiting: 0,
        unfilteredWaiting: 0,
        isNoProject: true,
      });
      expect(zeroOverall).toBe("0 waiting without a project");
      expect(zeroOverall).not.toContain("Inbox zero");
    });

    it("formats positive filteredWaiting counts without Inbox zero", () => {
      expect(
        projectFilterSubline({
          label: "Alpha",
          filteredWaiting: 2,
          unfilteredWaiting: 5,
          isNoProject: false,
        }),
      ).toBe("2 waiting in Alpha · 5 waiting overall");
      expect(
        projectFilterSubline({
          label: "(No project)",
          filteredWaiting: 1,
          unfilteredWaiting: 1,
          isNoProject: true,
        }),
      ).toBe("1 waiting without a project");
    });
  });
});
