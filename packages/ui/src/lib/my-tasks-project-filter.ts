export const NO_PROJECT_FILTER = "__none__";

export type ProjectFilter = string | null;

export interface ProjectFilterTaskLike {
  project?: string | null | undefined;
}

export interface ProjectFilterProjectLike {
  id: string;
  title?: string | null | undefined;
}

export interface ProjectFilterOption {
  value: string;
  label: string;
  count: number;
}

function normalizeTaskProject(project: string | null | undefined): string | null {
  if (typeof project !== "string") return null;
  const trimmed = project.trim();
  return trimmed === "" ? null : trimmed;
}

function extractQueryString(searchOrHref: string): string {
  const withoutHash = searchOrHref.split("#")[0] ?? "";
  const qIndex = withoutHash.indexOf("?");
  if (qIndex >= 0) {
    return withoutHash.slice(qIndex + 1);
  }
  if (withoutHash.startsWith("/") || withoutHash.includes("://")) {
    return "";
  }
  return withoutHash;
}

export function parseProjectFilter(search: string): ProjectFilter {
  const params = new URLSearchParams(extractQueryString(search));
  const raw = params.get("project")?.trim() ?? "";
  return raw === "" ? null : raw;
}

export function serializeProjectFilter(searchOrHref: string, filter: ProjectFilter): string {
  const params = new URLSearchParams(extractQueryString(searchOrHref));
  const normalized = filter === null ? "" : filter.trim();
  if (normalized === "") {
    params.delete("project");
  } else {
    params.set("project", normalized);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function resolveProjectFilterLabel(
  projectId: string,
  projects: readonly ProjectFilterProjectLike[],
): string {
  if (projectId === NO_PROJECT_FILTER) return "(No project)";
  const match = projects.find((p) => p.id === projectId);
  const title = match?.title?.trim();
  if (title) return title;
  const slug = projectId.replace(/^projects\//, "");
  return slug !== "" ? slug : projectId;
}

export function countProjectFilterTotal(tasks: readonly ProjectFilterTaskLike[]): number {
  return tasks.length;
}

export function buildProjectFilterOptions(
  tasks: readonly ProjectFilterTaskLike[],
  projects: readonly ProjectFilterProjectLike[],
): ProjectFilterOption[] {
  const counts = new Map<string, number>();
  let noProjectCount = 0;

  for (const task of tasks) {
    const project = normalizeTaskProject(task.project);
    if (project === null) {
      noProjectCount += 1;
    } else {
      counts.set(project, (counts.get(project) ?? 0) + 1);
    }
  }

  const titleById = new Map<string, string>();
  for (const project of projects) {
    const title = project.title?.trim();
    if (title) {
      titleById.set(project.id, title);
    }
  }

  const options: ProjectFilterOption[] = [];
  for (const [projectId, count] of counts.entries()) {
    const slug = projectId.replace(/^projects\//, "");
    const label = titleById.get(projectId) ?? (slug !== "" ? slug : projectId);
    options.push({ value: projectId, label, count });
  }

  options.sort((a, b) => {
    const byLabel = a.label.localeCompare(b.label);
    if (byLabel !== 0) return byLabel;
    return a.value.localeCompare(b.value);
  });

  if (noProjectCount > 0) {
    options.push({
      value: NO_PROJECT_FILTER,
      label: "(No project)",
      count: noProjectCount,
    });
  }

  return options;
}

export function matchesProjectFilter(task: ProjectFilterTaskLike, filter: ProjectFilter): boolean {
  if (filter === null || filter.trim() === "") return true;
  const project = normalizeTaskProject(task.project);
  if (filter === NO_PROJECT_FILTER) {
    return project === null;
  }
  return project === filter;
}
