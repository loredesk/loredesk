import type { TargetedEvent } from "preact";
import { useEffect, useState } from "preact/hooks";
import { IconCheck, IconMoon } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { OnboardingChecklist } from "../components/OnboardingChecklist.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import {
  formatChangeLabel,
  formatRelativeTimeLong,
  shortPriorityLabel,
  shortTaskId,
  stripMarkdownSnippet,
} from "../lib/format.js";
import { isExternalHostChrome } from "../lib/host-chrome.js";
import {
  readOnboardingDismissed,
  resolveOnboardingViewState,
  writeOnboardingDismissed,
} from "../lib/onboarding.js";
import { conceptHref, navigateTo, sleepHref, tasksHref } from "../lib/router.js";
import type { ConceptListItem, OrientOutput, SearchHit } from "../lib/types.js";

export interface HomePageProps {
  api: ApiClient;
  deskName?: string;
  initialQuery: string;
  initialFolder: string;
  readOnly?: boolean;
  pendingClosuresCount?: number;
  onOrientLoaded?: (orient: OrientOutput) => void;
}

const CONCEPT_SLUG_RE = /^[a-z0-9][a-z0-9-_]*(?:\/[a-z0-9][a-z0-9-_]*)+$/;

function actorPillClass(actorId: string): string {
  if (actorId.startsWith("agent:")) return "actor-pill actor-pill-agent";
  if (actorId.startsWith("human:")) return "actor-pill actor-pill-human";
  return "actor-pill actor-pill-system";
}

export function HomePage({
  api,
  deskName = "Loredesk",
  initialQuery,
  initialFolder,
  readOnly = false,
  pendingClosuresCount = 0,
  onOrientLoaded,
}: HomePageProps) {
  const [orient, setOrient] = useState<OrientOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() =>
    readOnboardingDismissed(),
  );

  const [query, setQuery] = useState(initialQuery);
  const [includeDrafts, setIncludeDrafts] = useState(true);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  const [selectedFolder, setSelectedFolder] = useState(initialFolder);
  const [folderConcepts, setFolderConcepts] = useState<ConceptListItem[] | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [loadingFolder, setLoadingFolder] = useState(false);

  const [showNewConcept, setShowNewConcept] = useState(false);
  const [newId, setNewId] = useState("");
  const [newType, setNewType] = useState("Concept");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newStatus, setNewStatus] = useState<"published" | "draft">("published");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    setSelectedFolder(initialFolder);
  }, [initialFolder]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .orient()
      .then((data) => {
        if (!active) return;
        setOrient(data);
        onOrientLoaded?.(data);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(formatApiError(err, { includeCode: true }));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, onOrientLoaded]);

  const externalHostChrome = isExternalHostChrome();
  const liveOnboardingActive =
    !readOnly && !externalHostChrome && !onboardingDismissed && Boolean(orient?.getting_started);

  useEffect(() => {
    if (!liveOnboardingActive) return;
    let active = true;
    let inFlight = false;

    const refresh = () => {
      if (!active || inFlight) return;
      inFlight = true;
      api
        .orient()
        .then((data) => {
          if (!active) return;
          setOrient(data);
          onOrientLoaded?.(data);
        })
        .catch(() => {
          // Ignore transient background refresh errors while waiting for CLI setup
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const unsubscribe = api.subscribeEvents({
      onEvent: refresh,
    });
    const timer = setInterval(refresh, 4000);
    const onFocus = () => refresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refresh();
      }
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      active = false;
      unsubscribe();
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [api, liveOnboardingActive, onOrientLoaded]);

  const onboardingState = resolveOnboardingViewState(orient, {
    readOnly,
    dismissed: onboardingDismissed,
  });

  const handleDismissOnboarding = () => {
    setOnboardingDismissed(true);
    writeOnboardingDismissed(true);
  };

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === "") {
      setHits(null);
      setSearchError(null);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      setSearching(true);
      setSearchError(null);
      api
        .search({
          query: trimmed,
          include_drafts: readOnly ? false : includeDrafts,
          ...(selectedFolder ? { under: selectedFolder } : {}),
          limit: 25,
        })
        .then((res) => {
          if (active) setHits(res.hits);
        })
        .catch((err: unknown) => {
          if (active) {
            setHits(null);
            setSearchError(formatApiError(err, { includeCode: true }));
          }
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, query, includeDrafts, readOnly, selectedFolder]);

  useEffect(() => {
    if (!selectedFolder) {
      setFolderConcepts(null);
      return;
    }
    let active = true;
    setLoadingFolder(true);
    setFolderError(null);
    api
      .listConcepts({ under: selectedFolder, limit: 100 })
      .then((res) => {
        if (active) setFolderConcepts(res.concepts);
      })
      .catch((err: unknown) => {
        if (active) {
          setFolderConcepts(null);
          setFolderError(formatApiError(err, { includeCode: true }));
        }
      })
      .finally(() => {
        if (active) setLoadingFolder(false);
      });
    return () => {
      active = false;
    };
  }, [api, selectedFolder]);

  const handleCreateConcept = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    setCreateError(null);
    const id = newId.trim();
    if (!id) {
      setCreateError("Concept ID is required (e.g. company/pricing)");
      return;
    }
    setCreating(true);
    try {
      await api.writeConcept({
        id,
        type: newType.trim() || "Concept",
        ...(newTitle.trim() ? { title: newTitle.trim() } : {}),
        body: newBody,
        status: newStatus,
        log: `create ${id} from UI`,
      });
      navigateTo(conceptHref(id));
    } catch (err: unknown) {
      setCreateError(formatApiError(err, { includeCode: true }));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={
          selectedFolder
            ? [
                { label: deskName, href: "/" },
                { label: "Knowledge", href: "/" },
                { label: selectedFolder },
              ]
            : [{ label: deskName, href: "/" }, { label: "Knowledge" }]
        }
        actions={
          !readOnly ? (
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => setShowNewConcept((v) => !v)}
            >
              {showNewConcept ? "Cancel" : "New concept"}
            </button>
          ) : undefined
        }
      />

      <div class="page-body">
        <div class="stack" style={{ gap: "18px", maxWidth: "1140px" }}>
          <div class="project-header-line" style={{ marginBottom: 0 }}>
            <h1 class="page-title">Knowledge</h1>
            {!readOnly && !externalHostChrome && (
              <span class="muted" style={{ fontSize: "13px" }}>
                Acting as <span class="mono">{orient?.actor ?? api.actor}</span>
              </span>
            )}
          </div>

          {error && <div class="banner banner-error">{error}</div>}

          {!readOnly && pendingClosuresCount > 0 && (
            <section
              class="brief-home-banner"
              role="status"
              aria-label="Pending task closures"
              data-testid="home-pending-closures-banner"
            >
              <span class="brief-home-banner-main">
                <IconCheck size={15} />
                <span>
                  <strong>Pending closures</strong>{" "}
                  <span class="nav-badge">{pendingClosuresCount}</span>
                  {" · "}
                  {pendingClosuresCount === 1
                    ? "1 task waiting for your approval"
                    : `${pendingClosuresCount} tasks waiting for your approval`}
                </span>
              </span>
              <Link href="/tasks" class="btn btn-sm">
                Review →
              </Link>
            </section>
          )}

          {!readOnly && orient?.sleep_brief && orient.sleep_brief.pending_proposals > 0 && (
            <section
              class="brief-home-banner"
              role="status"
              aria-label="Morning brief pending proposals"
              data-testid="home-sleep-brief-banner"
            >
              <span class="brief-home-banner-main">
                <IconMoon size={15} />
                <span>
                  Last night&apos;s sleep left{" "}
                  <strong>{orient.sleep_brief.pending_proposals}</strong>{" "}
                  {orient.sleep_brief.pending_proposals === 1 ? "proposal" : "proposals"} waiting
                </span>
              </span>
              <Link href={sleepHref()} class="brief-home-banner-link">
                Review Morning brief →
              </Link>
            </section>
          )}

          {!readOnly && showNewConcept && (
            <form class="card stack" onSubmit={handleCreateConcept}>
              <strong>New concept</strong>
              {createError && <div class="banner banner-error">{createError}</div>}
              <div class="grid-2">
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-id">Concept ID</label>
                  <input
                    id="new-concept-id"
                    class="input mono"
                    placeholder="company/pricing"
                    value={newId}
                    onInput={(e) => setNewId(e.currentTarget.value)}
                    required
                  />
                </div>
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-type">OKF Type</label>
                  <input
                    id="new-concept-type"
                    class="input"
                    placeholder="Concept"
                    value={newType}
                    onInput={(e) => setNewType(e.currentTarget.value)}
                    required
                  />
                </div>
              </div>
              <div class="grid-2">
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-title">Title</label>
                  <input
                    id="new-concept-title"
                    class="input"
                    placeholder="Pricing policy"
                    value={newTitle}
                    onInput={(e) => setNewTitle(e.currentTarget.value)}
                  />
                </div>
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-status">Status</label>
                  <select
                    id="new-concept-status"
                    class="select"
                    value={newStatus}
                    onChange={(e) => setNewStatus(e.currentTarget.value as "published" | "draft")}
                  >
                    <option value="published">published</option>
                    <option value="draft">draft</option>
                  </select>
                </div>
              </div>
              <div class="field" style={{ marginBottom: 0 }}>
                <label for="new-concept-body">Body (Markdown)</label>
                <textarea
                  id="new-concept-body"
                  class="textarea textarea-mono"
                  placeholder="Write knowledge in Markdown..."
                  value={newBody}
                  onInput={(e) => setNewBody(e.currentTarget.value)}
                />
              </div>
              <div class="row">
                <button type="submit" class="btn btn-primary" disabled={creating}>
                  {creating ? "Saving..." : "Create concept"}
                </button>
              </div>
            </form>
          )}

          {externalHostChrome && <div data-host-onboarding-slot="" class="host-onboarding-slot" />}

          {!externalHostChrome &&
          (onboardingState === "empty" || onboardingState === "partial_no_docs") &&
          orient?.getting_started ? (
            <OnboardingChecklist
              viewState={onboardingState}
              gettingStarted={orient.getting_started}
              onDismiss={handleDismissOnboarding}
              onNewConcept={() => setShowNewConcept(true)}
            />
          ) : (
            <>
              {!externalHostChrome &&
                onboardingState === "partial_no_agents" &&
                orient?.getting_started && (
                  <OnboardingChecklist
                    viewState="partial_no_agents"
                    gettingStarted={orient.getting_started}
                    onDismiss={handleDismissOnboarding}
                    onNewConcept={() => setShowNewConcept(true)}
                  />
                )}

              {/* Active search results header (only rendered when a query is active) */}
              {query.trim() !== "" && (
                <div
                  class="card stack"
                  style={{ padding: "14px 16px" }}
                  data-testid="home-search-results"
                >
                  <div class="space-between" style={{ gap: "10px", flexWrap: "wrap" }}>
                    <div class="row" style={{ gap: "8px" }}>
                      <strong>
                        Results for “{query.trim()}”
                        {hits !== null && !searching ? ` (${hits.length})` : ""}
                      </strong>
                      {selectedFolder && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => setSelectedFolder("")}
                        >
                          Folder: {selectedFolder}/ ×
                        </button>
                      )}
                    </div>
                    <div class="row" style={{ gap: "10px" }}>
                      {!readOnly && (
                        <label class="row" style={{ fontSize: "12.5px", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={includeDrafts}
                            onChange={(e) => setIncludeDrafts(e.currentTarget.checked)}
                          />
                          Include drafts
                        </label>
                      )}
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setQuery("");
                          navigateTo(
                            selectedFolder ? `/?under=${encodeURIComponent(selectedFolder)}` : "/",
                          );
                        }}
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  {searching && <div class="muted">Searching...</div>}
                  {searchError && !searching && (
                    <div class="banner banner-error" role="alert" data-testid="home-search-error">
                      Search failed. {searchError}
                    </div>
                  )}
                  {hits !== null && !searching && (
                    <div>
                      {hits.length === 0 ? (
                        <div class="muted">No matching concepts.</div>
                      ) : (
                        <div>
                          {hits.map((hit) => (
                            <div key={hit.id} class="list-item">
                              <div class="space-between">
                                <Link href={conceptHref(hit.id)} style={{ fontWeight: 600 }}>
                                  {hit.title ?? hit.id}
                                </Link>
                                <span class="badge badge-policy">{hit.type}</span>
                              </div>
                              <div class="mono muted" style={{ fontSize: "12px" }}>
                                {hit.id}
                              </div>
                              {hit.snippet && (
                                <div style={{ fontSize: "13px", color: "var(--ink-secondary)" }}>
                                  {stripMarkdownSnippet(hit.snippet)}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div class="home-grid">
                {/* Left: Knowledge sections + selected folder */}
                <div class="stack" style={{ gap: "16px" }}>
                  <div class="card stack">
                    <div class="space-between">
                      <strong>Sections</strong>
                      <span class="muted" style={{ fontSize: "12px" }}>
                        {orient ? orient.sections.length : "–"} section
                        {(orient?.sections.length ?? 0) === 1 ? "" : "s"}
                      </span>
                    </div>
                    {loading && !orient ? (
                      <div class="muted ld-loading-state">
                        <TurningPages mode="loop" size={24} />
                        <span>Loading desk...</span>
                      </div>
                    ) : !orient && error ? (
                      <div class="muted" data-testid="home-sections-error">
                        Could not load sections. See the error above.
                      </div>
                    ) : orient && orient.sections.length === 0 ? (
                      <div class="muted">
                        {readOnly
                          ? "No published sections yet."
                          : "No sections yet. Import an OKF bundle or create your first concept."}
                      </div>
                    ) : (
                      <div class="grid-3">
                        {orient?.sections.map((section) => (
                          <button
                            key={section.path}
                            type="button"
                            class={`section-card${selectedFolder === section.path ? " selected" : ""}`}
                            onClick={() =>
                              setSelectedFolder((prev) =>
                                prev === section.path ? "" : section.path,
                              )
                            }
                          >
                            <div class="space-between">
                              <span class="mono" style={{ fontWeight: 600 }}>
                                {section.path}/
                              </span>
                              <span class="badge badge-neutral mono">{section.concepts}</span>
                            </div>
                            {section.description && (
                              <div class="muted" style={{ fontSize: "12px", marginTop: "5px" }}>
                                {section.description}
                              </div>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {selectedFolder && (
                    <div class="card stack">
                      <div class="space-between">
                        <strong>
                          Concepts in <span class="mono">{selectedFolder}/</span>
                        </strong>
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => setSelectedFolder("")}
                        >
                          Close
                        </button>
                      </div>
                      {loadingFolder ? (
                        <div class="muted ld-loading-state">
                          <TurningPages mode="loop" size={24} />
                          <span>Loading concepts...</span>
                        </div>
                      ) : folderError ? (
                        <div
                          class="banner banner-error"
                          role="alert"
                          data-testid="home-folder-error"
                        >
                          Could not load concepts. {folderError}
                        </div>
                      ) : !folderConcepts || folderConcepts.length === 0 ? (
                        <div class="muted">No concepts in this section.</div>
                      ) : (
                        <div>
                          {folderConcepts.map((c) => (
                            <div key={c.id} class="list-item">
                              <div class="space-between">
                                <Link href={conceptHref(c.id)} style={{ fontWeight: 600 }}>
                                  {c.title ?? c.id}
                                </Link>
                                <div class="row" style={{ gap: "6px" }}>
                                  <span class="badge badge-policy">{c.type}</span>
                                  <span class={`badge badge-${c.status}`}>{c.status}</span>
                                </div>
                              </div>
                              <div class="space-between muted" style={{ fontSize: "12px" }}>
                                <span class="mono">{c.id}</span>
                                <span class="mono">v{c.version}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Right: My open tasks (when signed in) + Recent changes */}
                <div class="stack" style={{ gap: "16px" }}>
                  {!readOnly && (
                    <div class="card stack">
                      <div class="space-between">
                        <strong>My open tasks</strong>
                        <Link href="/tasks" style={{ fontSize: "12px" }}>
                          Open queue →
                        </Link>
                      </div>
                      {!orient && error ? (
                        <div class="muted" style={{ fontSize: "13px" }}>
                          Could not load tasks. See the error above.
                        </div>
                      ) : orient && orient.my_open_tasks.length > 0 ? (
                        <div>
                          {orient.my_open_tasks.slice(0, 6).map((t) => (
                            <div key={t.id} class="list-item">
                              <div class="space-between">
                                <Link href={tasksHref(t.id)} style={{ fontWeight: 600 }}>
                                  {t.title ?? t.id}
                                </Link>
                                <div class="row" style={{ gap: "5px" }}>
                                  <span class={`badge badge-p${t.priority}`}>
                                    {shortPriorityLabel(t.priority)}
                                  </span>
                                  <span class={`badge badge-${t.state}`}>{t.state}</span>
                                </div>
                              </div>
                              <div class="mono muted" style={{ fontSize: "11.5px" }}>
                                {shortTaskId(t.id)}
                                {t.project ? ` · ${t.project}` : ""}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div class="muted" style={{ fontSize: "13px" }}>
                          No open tasks assigned to {orient?.actor ?? api.actor}.
                        </div>
                      )}
                    </div>
                  )}

                  <div class="card stack">
                    <div class="space-between">
                      <strong>Recent changes</strong>
                      <Link href="/history" style={{ fontSize: "12px" }}>
                        All history →
                      </Link>
                    </div>
                    {!orient && error ? (
                      <div
                        class="muted"
                        style={{ fontSize: "13px" }}
                        data-testid="home-changes-error"
                      >
                        Could not load recent changes. See the error above.
                      </div>
                    ) : orient && orient.recent_changes.length > 0 ? (
                      <div>
                        {orient.recent_changes.map((ch) => {
                          const formatted = formatChangeLabel({ kind: "write", message: ch.title });
                          const targetId =
                            formatted.targetId ??
                            (CONCEPT_SLUG_RE.test(ch.title.trim()) ? ch.title.trim() : undefined);
                          const href = targetId
                            ? targetId.startsWith("tasks/")
                              ? tasksHref(targetId)
                              : conceptHref(targetId)
                            : "/history";
                          const slugDisplay = targetId
                            ? targetId.startsWith("tasks/")
                              ? shortTaskId(targetId)
                              : targetId
                            : ch.id;
                          return (
                            <div key={ch.id} class="list-item">
                              <div class="space-between" style={{ gap: "8px" }}>
                                <Link href={href} class="recent-change-link">
                                  {formatted.title}
                                </Link>
                                <span
                                  class="mono muted"
                                  style={{ fontSize: "11.5px", flexShrink: 0 }}
                                >
                                  {slugDisplay}
                                </span>
                              </div>
                              <div
                                class="space-between muted"
                                style={{ fontSize: "11.5px", marginTop: "4px" }}
                              >
                                <span class={actorPillClass(ch.author)}>{ch.author}</span>
                                <span>{formatRelativeTimeLong(ch.at)}</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div class="muted" style={{ fontSize: "13px" }}>
                        No changes recorded yet.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
