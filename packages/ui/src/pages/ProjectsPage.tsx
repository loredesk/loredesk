import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { Link } from "../components/Link.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { formatRelativeTimeLong } from "../lib/format.js";
import { navigateTo, projectHref } from "../lib/router.js";
import type { ProjectSummary } from "../lib/types.js";

export interface ProjectsPageProps {
  api: ApiClient;
  deskName?: string;
  readOnly?: boolean;
}

export function ProjectsPage({ api, deskName = "Loredesk", readOnly = false }: ProjectsPageProps) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [kinds, setKinds] = useState("epic, story, task");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    setCreateError(null);
    const parsedKinds = kinds
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    setCreating(true);
    try {
      const res = await api.createProject({
        slug: slug.trim(),
        title: title.trim(),
        goal: goal.trim() || title.trim(),
        owner: api.actor,
        ...(parsedKinds.length > 0 ? { kinds: parsedKinds } : {}),
      });
      navigateTo(projectHref(res.id));
    } catch (err: unknown) {
      setCreateError(formatApiError(err, { includeCode: true }));
    } finally {
      setCreating(false);
    }
  };

  const projectsCountUnknown = projects.length === 0 && (loading || error !== null);

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={[{ label: deskName, href: "/" }, { label: "Projects" }]}
        actions={
          !readOnly ? (
            <button type="button" class="btn btn-primary" onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? "Cancel" : "New project"}
            </button>
          ) : undefined
        }
      />

      <div class="page-body">
        <div class="stack" style={{ gap: "18px", maxWidth: "1100px" }}>
          <div class="project-header-line" style={{ marginBottom: 0 }}>
            <h1 class="page-title">Projects</h1>
            <span class="muted" style={{ fontSize: "13px" }} data-testid="projects-count">
              {projectsCountUnknown
                ? "– projects"
                : `${projects.length} ${projects.length === 1 ? "project" : "projects"}`}
            </span>
          </div>

          {error && <div class="banner banner-error">{error}</div>}

          {!readOnly && showCreate && (
            <form class="card stack" onSubmit={handleCreate}>
              <strong>Create project</strong>
              {createError && <div class="banner banner-error">{createError}</div>}
              <div class="grid-2">
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="proj-slug">Slug</label>
                  <input
                    id="proj-slug"
                    class="input mono"
                    placeholder="customer-portal-v2"
                    value={slug}
                    onInput={(e) => setSlug(e.currentTarget.value)}
                    required
                  />
                </div>
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="proj-title">Title</label>
                  <input
                    id="proj-title"
                    class="input"
                    placeholder="Customer portal v2"
                    value={title}
                    onInput={(e) => setTitle(e.currentTarget.value)}
                    required
                  />
                </div>
              </div>
              <div class="field" style={{ marginBottom: 0 }}>
                <label for="proj-kinds">Task kinds (highest rank first, comma-separated)</label>
                <input
                  id="proj-kinds"
                  class="input mono"
                  value={kinds}
                  onInput={(e) => setKinds(e.currentTarget.value)}
                />
              </div>
              <div class="field" style={{ marginBottom: 0 }}>
                <label for="proj-goal">Goal (Markdown)</label>
                <textarea
                  id="proj-goal"
                  class="textarea"
                  placeholder="Describe the project goal..."
                  value={goal}
                  onInput={(e) => setGoal(e.currentTarget.value)}
                />
              </div>
              <div class="row">
                <button type="submit" class="btn btn-primary" disabled={creating}>
                  {creating ? "Creating..." : "Create project"}
                </button>
              </div>
            </form>
          )}

          {loading ? (
            <div class="card muted ld-loading-state">
              <TurningPages mode="loop" size={26} />
              <span>Loading projects...</span>
            </div>
          ) : error && projects.length === 0 ? (
            <div class="card muted" data-testid="projects-load-error">
              Could not load projects. See the error above.
            </div>
          ) : projects.length === 0 ? (
            <div class="card muted">
              {readOnly ? "No projects yet." : "No projects yet. Create one above or via an agent."}
            </div>
          ) : (
            <div class="grid-2">
              {projects.map((p) => {
                const activeCount = p.task_counts.total - p.task_counts.cancelled;
                const pct =
                  activeCount > 0 ? Math.round((p.task_counts.done / activeCount) * 100) : 0;
                return (
                  <Link
                    key={p.id}
                    href={projectHref(p.id)}
                    class="card stack"
                    style={{ color: "inherit", textDecoration: "none", gap: "10px" }}
                  >
                    <div class="space-between">
                      <strong style={{ fontSize: "15.5px" }}>{p.title ?? p.id}</strong>
                      <span class={`badge badge-${p.state}`}>{p.state}</span>
                    </div>
                    <div class="space-between muted" style={{ fontSize: "12px" }}>
                      <span class="mono">{p.id}</span>
                      <span class="mono">{p.kinds.join(" → ")}</span>
                    </div>
                    <div class="row" style={{ gap: "10px" }}>
                      <div class="progress-bar" style={{ flex: 1 }}>
                        <div class="progress-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <span class="mono muted" style={{ fontSize: "12px" }}>
                        {pct}%
                      </span>
                    </div>
                    <div class="row" style={{ fontSize: "11.5px", gap: "6px" }}>
                      <span class="badge badge-ready">{p.task_counts.open} open</span>
                      <span class="badge badge-claimed">{p.task_counts.claimed} in progress</span>
                      {p.task_counts.blocked > 0 && (
                        <span class="badge badge-blocked">{p.task_counts.blocked} blocked</span>
                      )}
                      <span class="badge badge-neutral">{p.task_counts.done} done</span>
                    </div>
                    <div class="space-between muted" style={{ fontSize: "11.5px" }}>
                      {p.owner ? <span class="mono">{p.owner}</span> : <span />}
                      <span>Updated {formatRelativeTimeLong(p.updated_at)}</span>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
