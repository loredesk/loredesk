import type { GraphMode } from "./types.js";

const VALID_GRAPH_MODES = new Set<string>(["last-night", "health", "agent-view", "heat"]);
const BASE_PATH_META_SELECTOR = 'meta[name="loredesk-base-path"]';

let cachedBasePath: string | null = null;

function normalizeBasePath(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  // Reject ASCII control characters, backslashes, and parent-directory traversal.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars in mount base path
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  if (trimmed.includes("\\") || trimmed.includes("..")) return "";
  // Must start with a single "/" (rejects protocol-relative "//" and schemes like "http:" or "javascript:").
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "";
  return trimmed.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}

/**
 * Returns the normalized mount base path from `<meta name="loredesk-base-path">`,
 * or `""` when absent, empty, root `"/"`, or invalid. Lazily read once and cached.
 */
export function getBasePath(): string {
  if (cachedBasePath !== null) return cachedBasePath;
  if (typeof document === "undefined" || typeof document.querySelector !== "function") {
    return "";
  }
  const meta = document.querySelector(BASE_PATH_META_SELECTOR);
  cachedBasePath = normalizeBasePath(meta?.getAttribute("content"));
  return cachedBasePath;
}

/** Resets the cached base path (for tests). */
export function resetBasePathCache(): void {
  cachedBasePath = null;
}

/**
 * Prefixes an app-relative path with the configured mount base path when set.
 * Leaves external URLs, protocol-relative URLs, relative paths, and already-prefixed paths unchanged.
 */
export function withBasePath(path: string): string {
  const base = getBasePath();
  if (base === "" || !path.startsWith("/") || path.startsWith("//")) {
    return path;
  }
  if (
    path === base ||
    path.startsWith(`${base}/`) ||
    path.startsWith(`${base}?`) ||
    path.startsWith(`${base}#`)
  ) {
    return path;
  }
  return `${base}${path}`;
}

/**
 * Removes the configured mount base path prefix from a location pathname.
 * Returns `"/"` when the pathname matches the base path itself.
 */
export function stripBasePath(pathname: string): string {
  const base = getBasePath();
  if (base === "") return pathname;
  if (pathname === base) return "/";
  if (pathname.startsWith(`${base}/`)) {
    const rest = pathname.slice(base.length);
    return rest === "" ? "/" : rest;
  }
  return pathname;
}

export type SettingsTab = "general" | "credentials";

export type ConceptTab = "view" | "history";

export type Route =
  | { page: "home"; query: string; folder: string }
  | {
      page: "concept";
      id: string;
      edit: boolean;
      asOf?: string;
      tab?: ConceptTab;
      from?: number;
      to?: number;
    }
  | { page: "tasks"; selected?: string }
  | { page: "projects" }
  | { page: "project"; slug: string; id: string }
  | {
      page: "graph";
      limit?: number;
      asOf?: string;
      center?: string;
      depth?: number;
      select?: string;
      mode?: GraphMode;
    }
  | { page: "history" }
  | { page: "sleep" }
  | { page: "settings"; tab?: SettingsTab }
  | {
      page: "agents";
      view?: "overview" | "chains";
      agent?: string;
      staleHours?: number;
    };

function decodeSegments(raw: string): string {
  return raw
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

function encodeSegments(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function parseRoute(pathname: string, search: string): Route {
  const params = new URLSearchParams(search);
  const clean = stripBasePath(pathname).replace(/\/+$/, "") || "/";

  if (clean === "/tasks") {
    const selected = (params.get("selected") ?? params.get("task") ?? "").trim() || undefined;
    return selected ? { page: "tasks", selected } : { page: "tasks" };
  }

  if (clean.startsWith("/tasks/")) {
    const id = decodeSegments(clean.slice("/tasks/".length)).trim();
    return id !== "" ? { page: "tasks", selected: id } : { page: "tasks" };
  }

  if (clean === "/inbox") {
    const selected = (params.get("task") ?? params.get("selected") ?? "").trim() || undefined;
    return selected ? { page: "tasks", selected } : { page: "tasks" };
  }

  if (clean.startsWith("/inbox/")) {
    const id = decodeSegments(clean.slice("/inbox/".length)).trim();
    return id !== "" ? { page: "tasks", selected: id } : { page: "tasks" };
  }

  if (clean === "/projects") {
    return { page: "projects" };
  }

  if (clean.startsWith("/projects/")) {
    const slug = decodeSegments(clean.slice("/projects/".length));
    if (slug !== "") {
      return { page: "project", slug, id: `projects/${slug}` };
    }
    return { page: "projects" };
  }

  if (clean === "/graph") {
    const rawLimit = params.get("limit");
    const limit = rawLimit && /^\d+$/.test(rawLimit) ? Number.parseInt(rawLimit, 10) : undefined;
    const asOf = params.get("as_of") ?? undefined;
    const center = params.get("center") ?? undefined;
    const select = params.get("select") ?? undefined;
    const rawDepth = params.get("depth");
    const depth = rawDepth && /^[123]$/.test(rawDepth) ? Number.parseInt(rawDepth, 10) : undefined;
    const rawMode = params.get("mode");
    const mode = rawMode && VALID_GRAPH_MODES.has(rawMode) ? (rawMode as GraphMode) : undefined;
    const out: Route = { page: "graph" };
    if (limit !== undefined) out.limit = limit;
    if (asOf) out.asOf = asOf;
    if (center) out.center = center;
    if (depth !== undefined) out.depth = depth;
    if (select) out.select = select;
    if (mode !== undefined) out.mode = mode;
    return out;
  }

  if (clean === "/history") {
    return { page: "history" };
  }

  if (clean === "/sleep") {
    return { page: "sleep" };
  }

  if (clean === "/settings") {
    const rawTab = params.get("tab")?.trim().toLowerCase();
    if (rawTab === "credentials" || rawTab === "general") {
      return { page: "settings", tab: rawTab };
    }
    return { page: "settings" };
  }

  if (clean === "/agents") {
    const rawView = params.get("view")?.trim();
    const view = rawView === "chains" || rawView === "overview" ? rawView : undefined;
    const agent = params.get("agent")?.trim() || undefined;
    const rawStale = params.get("stale_hours")?.trim();
    const parsedStale = rawStale ? Number(rawStale) : Number.NaN;
    const staleHours =
      Number.isFinite(parsedStale) && parsedStale >= 0.5 && parsedStale <= 168
        ? parsedStale
        : undefined;
    const out: Route = { page: "agents" };
    if (view !== undefined) out.view = view;
    if (agent !== undefined) out.agent = agent;
    if (staleHours !== undefined) out.staleHours = staleHours;
    return out;
  }

  if (clean.startsWith("/concepts/")) {
    const id = decodeSegments(clean.slice("/concepts/".length));
    if (id !== "") {
      const asOf = params.get("as_of") ?? undefined;
      const rawTab = params.get("tab")?.trim().toLowerCase();
      const tab: ConceptTab | undefined =
        rawTab === "history" || rawTab === "view" ? rawTab : undefined;
      const rawFrom = params.get("from")?.trim();
      const from =
        rawFrom && /^\d+$/.test(rawFrom) && Number.parseInt(rawFrom, 10) >= 1
          ? Number.parseInt(rawFrom, 10)
          : undefined;
      const rawTo = params.get("to")?.trim();
      const to =
        rawTo && /^\d+$/.test(rawTo) && Number.parseInt(rawTo, 10) >= 1
          ? Number.parseInt(rawTo, 10)
          : undefined;
      const out: Route = { page: "concept", id, edit: params.get("edit") === "1" };
      if (asOf) out.asOf = asOf;
      if (tab !== undefined) out.tab = tab;
      if (from !== undefined) out.from = from;
      if (to !== undefined) out.to = to;
      return out;
    }
  }

  return {
    page: "home",
    query: params.get("q") ?? "",
    folder: params.get("under") ?? "",
  };
}

export function conceptHref(
  id: string,
  opts?: { edit?: boolean; tab?: ConceptTab; from?: number; to?: number; asOf?: string },
): string {
  const base = `/concepts/${encodeSegments(id)}`;
  if (!opts) return base;
  const qs = new URLSearchParams();
  if (opts.edit) qs.set("edit", "1");
  if (opts.asOf) qs.set("as_of", opts.asOf);
  if (opts.tab === "history") qs.set("tab", "history");
  if (opts.from !== undefined && Number.isInteger(opts.from) && opts.from >= 1) {
    qs.set("from", String(opts.from));
  }
  if (opts.to !== undefined && Number.isInteger(opts.to) && opts.to >= 1) {
    qs.set("to", String(opts.to));
  }
  const q = qs.toString();
  return q ? `${base}?${q}` : base;
}

export function projectHref(projectId: string): string {
  const slug = projectId.startsWith("projects/") ? projectId.slice("projects/".length) : projectId;
  return `/projects/${encodeSegments(slug)}`;
}

export interface TasksHrefOptions {
  q?: string | null | undefined;
  project?: string | null | undefined;
  state?: string | null | undefined;
  assignee?: string | null | undefined;
  priority?: number | string | null | undefined;
  tab?: string | null | undefined;
}

export function tasksHref(selectedTaskId?: string, opts?: TasksHrefOptions): string {
  const qs = new URLSearchParams();
  if (selectedTaskId) qs.set("selected", selectedTaskId);
  const q = opts?.q?.trim();
  if (q) qs.set("q", q);
  const project = opts?.project?.trim();
  if (project) qs.set("project", project);
  const state = opts?.state?.trim();
  if (state) qs.set("state", state);
  const assignee = opts?.assignee?.trim();
  if (assignee) qs.set("assignee", assignee);
  if (
    opts?.priority !== undefined &&
    opts?.priority !== null &&
    String(opts.priority).trim() !== ""
  ) {
    qs.set("priority", String(opts.priority).trim());
  }
  const tab = opts?.tab?.trim();
  if (tab) qs.set("tab", tab);
  const query = qs.toString();
  return query ? `/tasks?${query}` : "/tasks";
}

export function inboxHref(selectedTaskId?: string): string {
  return selectedTaskId ? `/inbox?task=${encodeURIComponent(selectedTaskId)}` : "/inbox";
}

export function sleepHref(): string {
  return "/sleep";
}

export function settingsHref(tab?: SettingsTab): string {
  return tab === "credentials" ? "/settings?tab=credentials" : "/settings";
}

export function agentsHref(opts?: {
  view?: "overview" | "chains";
  agent?: string;
  staleHours?: number;
}): string {
  const qs = new URLSearchParams();
  if (opts?.view && opts.view !== "overview") qs.set("view", opts.view);
  if (opts?.agent) qs.set("agent", opts.agent);
  if (opts?.staleHours !== undefined && opts.staleHours !== 2) {
    qs.set("stale_hours", String(opts.staleHours));
  }
  const q = qs.toString();
  return q ? `/agents?${q}` : "/agents";
}

export function graphHref(opts?: {
  center?: string;
  depth?: number;
  asOf?: string;
  select?: string;
  mode?: GraphMode;
}): string {
  const qs = new URLSearchParams();
  if (opts?.center) qs.set("center", opts.center);
  if (opts?.depth !== undefined) qs.set("depth", String(opts.depth));
  if (opts?.asOf) qs.set("as_of", opts.asOf);
  if (opts?.select) qs.set("select", opts.select);
  if (opts?.mode && opts.mode !== "explore") qs.set("mode", opts.mode);
  const q = qs.toString();
  return q ? `/graph?${q}` : "/graph";
}

export function navigateTo(path: string, replace = false): void {
  const target = withBasePath(path);
  if (replace) {
    window.history.replaceState(null, "", target);
  } else {
    window.history.pushState(null, "", target);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * Resolves a relative Markdown link from `fromConceptId` to a Loredesk concept id,
 * or returns undefined for external URLs and pure anchor links.
 */
export function resolveMarkdownConceptLink(
  href: string,
  fromConceptId?: string,
): string | undefined {
  const trimmed = href.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("#") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    trimmed.startsWith("//")
  ) {
    return undefined;
  }
  const withoutFragment = trimmed.split("#")[0]?.split("?")[0] ?? "";
  if (withoutFragment === "") return undefined;

  const baseParts = fromConceptId ? fromConceptId.split("/").slice(0, -1) : [];
  const rawParts = withoutFragment.startsWith("/")
    ? withoutFragment.slice(1).split("/")
    : [...baseParts, ...withoutFragment.split("/")];

  const resolved: string[] = [];
  for (const part of rawParts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  if (resolved.length === 0) return undefined;
  const last = resolved[resolved.length - 1];
  if (last?.endsWith(".md")) {
    resolved[resolved.length - 1] = last.slice(0, -3);
  }
  const id = resolved.join("/");
  return id === "" ? undefined : id;
}
