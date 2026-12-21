import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { DiffView } from "../components/DiffView.js";
import { Link } from "../components/Link.js";
import { LocalGraphPanel } from "../components/LocalGraphPanel.js";
import { Markdown } from "../components/Markdown.js";
import { type BreadcrumbItem, TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { formatRelativeTime, formatRelativeTimeLong, formatTimestamp } from "../lib/format.js";
import { conceptHref, graphHref, navigateTo, projectHref, tasksHref } from "../lib/router.js";
import {
  formatSaliencePercent,
  formatSalienceValue,
  shouldShowSalienceBar,
} from "../lib/salience.js";
import type {
  Concept,
  ConceptStatus,
  DiffOutput,
  GraphOutput,
  HistoryEntry,
} from "../lib/types.js";

export interface ConceptPageProps {
  api: ApiClient;
  conceptId: string;
  initialEdit?: boolean;
  initialAsOf?: string;
  isDark?: boolean;
  readOnly?: boolean;
  knownConceptIds?: ReadonlySet<string>;
}

type ConceptMode = "view" | "edit" | "history";

function capitalize(str: string): string {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}

function formatVersionCount(count: number): string {
  return count === 1 ? "1 version" : `All ${count} versions`;
}

export function ConceptPage({
  api,
  conceptId,
  initialEdit = false,
  initialAsOf,
  isDark = false,
  readOnly = false,
  knownConceptIds: knownConceptIdsProp,
}: ConceptPageProps) {
  const [concept, setConcept] = useState<Concept | null>(null);
  const [graphData, setGraphData] = useState<GraphOutput | null>(null);
  const [fetchedKnownIds, setFetchedKnownIds] = useState<ReadonlySet<string> | undefined>(
    undefined,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mode, setMode] = useState<ConceptMode>(!readOnly && initialEdit ? "edit" : "view");
  const [asOf, setAsOf] = useState<string | undefined>(initialAsOf);

  // View as of popover
  const [showAsOfMenu, setShowAsOfMenu] = useState(false);
  const [asOfInput, setAsOfInput] = useState(initialAsOf ?? "");
  const asOfRef = useRef<HTMLDivElement>(null);

  // Edit form state
  const [editTitle, setEditTitle] = useState("");
  const [editType, setEditType] = useState("Concept");
  const [editDescription, setEditDescription] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editStatus, setEditStatus] = useState<ConceptStatus>("published");
  const [editBody, setEditBody] = useState("");
  const [editLog, setEditLog] = useState("");
  const [saving, setSaving] = useState(false);

  // History + diff state (also loaded eagerly for right panel!)
  const [revisions, setRevisions] = useState<HistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [diffFrom, setDiffFrom] = useState<number>(1);
  const [diffTo, setDiffTo] = useState<number>(1);
  const [diffResult, setDiffResult] = useState<DiffOutput | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [reverting, setReverting] = useState(false);

  // Tagging current desk state
  const [showTagForm, setShowTagForm] = useState(false);
  const [tagName, setTagName] = useState("");
  const [tagging, setTagging] = useState(false);

  // Optional inline local graph preview toggle & backlink expansion
  const [showLocalGraph, setShowLocalGraph] = useState(false);
  const [showAllBacklinks, setShowAllBacklinks] = useState(false);

  const syncEditForm = useCallback((c: Concept) => {
    setEditTitle(c.title ?? "");
    setEditType(c.type);
    setEditDescription(c.description ?? "");
    setEditTags(c.tags.join(", "));
    setEditStatus(c.status);
    setEditBody(c.body);
    setEditLog("");
  }, []);

  const loadConcept = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, localGraph] = await Promise.all([
        api.readConcept(conceptId, {
          with_backlinks: true,
          ...(asOf ? { as_of: asOf } : {}),
        }),
        api
          .graph({
            center: conceptId,
            depth: 1,
            limit: 100,
            ...(asOf ? { as_of: asOf } : {}),
          })
          .catch(() => null),
      ]);
      setConcept(data);
      setGraphData(localGraph);
      syncEditForm(data);
    } catch (err: unknown) {
      setConcept(null);
      setGraphData(null);
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoading(false);
    }
  }, [api, conceptId, asOf, syncEditForm]);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await api.history(conceptId);
      setRevisions(res.revisions);
      const latest = res.revisions[0]?.version ?? 1;
      const prev = res.revisions[1]?.version ?? latest;
      setDiffFrom(prev);
      setDiffTo(latest);
      if (latest > prev) {
        setLoadingDiff(true);
        try {
          setDiffResult(await api.diff(conceptId, prev, latest));
        } finally {
          setLoadingDiff(false);
        }
      } else {
        setDiffResult(null);
      }
    } catch {
      setRevisions([]);
      setDiffResult(null);
    } finally {
      setLoadingHistory(false);
    }
  }, [api, conceptId]);

  useEffect(() => {
    setMode(!readOnly && initialEdit ? "edit" : "view");
    setAsOf(initialAsOf);
    setAsOfInput(initialAsOf ?? "");
    setNotice(null);
    setShowTagForm(false);
    setShowAllBacklinks(false);
  }, [conceptId, initialEdit, initialAsOf, readOnly]);

  useEffect(() => {
    void loadConcept();
  }, [loadConcept]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // Non-blocking background lookup of concept IDs when wikilinks are present
  useEffect(() => {
    if (knownConceptIdsProp !== undefined) return;
    const bodyText = concept?.body ?? "";
    if (!bodyText.includes("[[")) return;
    let alive = true;
    const LIMIT = 500;
    api
      .listConcepts({ limit: LIMIT })
      .then((res) => {
        if (!alive) return;
        if (res.concepts.length < LIMIT) {
          setFetchedKnownIds(new Set(res.concepts.map((c) => c.id)));
        }
      })
      .catch(() => {
        // Non-blocking: fall back to default resolved styling
      });
    return () => {
      alive = false;
    };
  }, [api, concept?.body, knownConceptIdsProp]);

  const effectiveKnownConceptIds = knownConceptIdsProp ?? fetchedKnownIds;

  // Close View as of popover on outside click
  useEffect(() => {
    if (!showAsOfMenu) return;
    const onDocClick = (e: MouseEvent) => {
      if (asOfRef.current && !asOfRef.current.contains(e.target as Node)) {
        setShowAsOfMenu(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [showAsOfMenu]);

  // Keyboard shortcut: 'e' toggles edit mode when not focused in an input
  useEffect(() => {
    if (readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "e" && concept && !asOf) {
        e.preventDefault();
        setMode((prev) => (prev === "edit" ? "view" : "edit"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [concept, asOf, readOnly]);

  const handleSave = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!concept) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const parsedTags = editTags
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t !== "");
      const res = await api.writeConcept({
        id: concept.id,
        type: editType.trim() || concept.type,
        body: editBody,
        ...(editTitle.trim() ? { title: editTitle.trim() } : {}),
        ...(editDescription.trim() ? { description: editDescription.trim() } : {}),
        tags: parsedTags,
        status: editStatus,
        expected_version: concept.version,
        ...(editLog.trim() ? { log: editLog.trim() } : {}),
      });
      setNotice(
        res.broken_links.length > 0
          ? `Saved v${res.version} (${res.broken_links.length} broken ${res.broken_links.length === 1 ? "link" : "links"}: ${res.broken_links.join(", ")}).`
          : `Saved v${res.version}.`,
      );
      setMode("view");
      await Promise.all([loadConcept(), loadHistory()]);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setSaving(false);
    }
  };

  const handlePublishDraft = async () => {
    if (concept?.status !== "draft") return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.writeConcept({
        id: concept.id,
        type: concept.type,
        body: concept.body,
        status: "published",
        expected_version: concept.version,
        log: `publish draft ${concept.id}`,
      });
      setNotice(`Published ${concept.id} as v${res.version}.`);
      await Promise.all([loadConcept(), loadHistory()]);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setSaving(false);
    }
  };

  const handleRunDiff = async (from: number, to: number) => {
    setDiffFrom(from);
    setDiffTo(to);
    setLoadingDiff(true);
    setError(null);
    try {
      setDiffResult(await api.diff(conceptId, from, to));
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleRevertVersion = async (version: number) => {
    setReverting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.revert(`${conceptId}@${version}`, `revert ${conceptId} to v${version}`);
      setNotice(
        res.change
          ? `Restored v${version} as change ${res.change}.`
          : `Concept is already identical to v${version}.`,
      );
      setAsOf(undefined);
      await Promise.all([loadConcept(), loadHistory()]);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setReverting(false);
    }
  };

  const handleCreateTag = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = tagName.trim();
    if (!cleaned) return;
    setTagging(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createTag(cleaned);
      setNotice(`Tagged current desk state (${res.change}) as “${res.name}”.`);
      setTagName("");
      setShowTagForm(false);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setTagging(false);
    }
  };

  const breadcrumbs = useMemo<BreadcrumbItem[]>(() => {
    const items: BreadcrumbItem[] = [{ label: "Knowledge", href: "/" }];
    const parts = conceptId.split("/");
    parts.forEach((seg, idx) => {
      if (idx < parts.length - 1) {
        const prefix = parts.slice(0, idx + 1).join("/");
        items.push({ label: seg, href: `/?under=${encodeURIComponent(prefix)}` });
      } else {
        items.push({ label: seg });
      }
    });
    return items;
  }, [conceptId]);

  const graphNode = useMemo(
    () => graphData?.nodes.find((n) => n.id === conceptId),
    [graphData, conceptId],
  );

  const backlinkWeights = useMemo(() => {
    const map = new Map<string, number>();
    if (!graphData) return map;
    for (const edge of graphData.edges) {
      if (edge.target === conceptId) {
        map.set(edge.source, edge.weight);
      }
    }
    return map;
  }, [graphData, conceptId]);

  const applyAsOf = (val?: string) => {
    const trimmed = val?.trim();
    setAsOf(trimmed || undefined);
    setAsOfInput(trimmed || "");
    setShowAsOfMenu(false);
    setMode("view");
    const targetUrl = trimmed
      ? `${conceptHref(conceptId)}?as_of=${encodeURIComponent(trimmed)}`
      : conceptHref(conceptId);
    navigateTo(targetUrl, true);
  };

  const latestRevision = revisions[0];
  const prevVersionForRestore =
    diffFrom < (concept?.version ?? 0)
      ? diffFrom
      : revisions.find((r) => !r.deleted && r.version < (concept?.version ?? 0))?.version;

  const topbarActions = concept ? (
    <>
      {!readOnly && concept.status === "draft" && !asOf && (
        <button
          type="button"
          class="btn btn-success"
          disabled={saving}
          onClick={handlePublishDraft}
        >
          Publish draft
        </button>
      )}
      {concept.task && (
        <Link href={tasksHref(concept.id)} class="btn">
          Open in Tasks
        </Link>
      )}
      {concept.project && (
        <Link href={projectHref(concept.id)} class="btn">
          Open Project
        </Link>
      )}

      <div class="asof-popover-wrap" ref={asOfRef}>
        <button type="button" class="btn" onClick={() => setShowAsOfMenu((v) => !v)}>
          {asOf ? `As of ${asOf}` : "View as of..."}
        </button>
        {showAsOfMenu && (
          <div class="asof-popover" role="dialog" aria-label="View concept as of">
            <div class="field-label">View at change, tag, or ISO date</div>
            <form
              class="row"
              style={{ flexWrap: "nowrap" }}
              onSubmit={(e) => {
                e.preventDefault();
                applyAsOf(asOfInput);
              }}
            >
              <input
                class="input mono"
                style={{ fontSize: "12px" }}
                placeholder="c-42 or tag"
                value={asOfInput}
                onInput={(e) => setAsOfInput(e.currentTarget.value)}
              />
              <button type="submit" class="btn btn-primary btn-sm">
                Go
              </button>
            </form>
            {asOf && (
              <button
                type="button"
                class="btn btn-sm btn-block"
                onClick={() => applyAsOf(undefined)}
              >
                Return to latest
              </button>
            )}
            {revisions.length > 0 && (
              <div class="stack" style={{ gap: "4px", maxHeight: "160px", overflowY: "auto" }}>
                <div class="muted" style={{ fontSize: "11px" }}>
                  Revisions
                </div>
                {revisions.slice(0, 8).map((rev) => (
                  <button
                    key={rev.version}
                    type="button"
                    class={`actor-option-btn${asOf === rev.change ? " active" : ""}`}
                    onClick={() => applyAsOf(rev.change)}
                  >
                    <span class="mono" style={{ fontWeight: 600 }}>
                      v{rev.version} · {rev.change}
                    </span>
                    <span class="muted" style={{ fontSize: "11px" }}>
                      {rev.message ?? rev.kind} · {formatRelativeTime(rev.at)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {!readOnly && !asOf && (
        <button
          type="button"
          class={mode === "edit" ? "btn" : "btn btn-primary"}
          onClick={() => setMode((prev) => (prev === "edit" ? "view" : "edit"))}
        >
          {mode === "edit" ? "Cancel edit" : "Edit"}
        </button>
      )}
    </>
  ) : undefined;

  if (loading) {
    return (
      <div class="page-body-flush">
        <TopBar breadcrumbs={breadcrumbs} />
        <div class="page-body">
          <div class="card muted ld-loading-state">
            <TurningPages mode="loop" size={26} />
            <span>Loading {conceptId}...</span>
          </div>
        </div>
      </div>
    );
  }

  if (!concept) {
    return (
      <div class="page-body-flush">
        <TopBar breadcrumbs={breadcrumbs} />
        <div class="page-body stack">
          <div class="banner banner-error">{error ?? `Concept ${conceptId} not found`}</div>
          <Link href="/">← Back to Knowledge</Link>
        </div>
      </div>
    );
  }

  const extraEntries = Object.entries(concept.extra);

  return (
    <div class="page-body-flush">
      <TopBar breadcrumbs={breadcrumbs} actions={topbarActions} />

      <div class="concept-page-wrap">
        {/* Main left column: reading view, edit form, or full history */}
        <div class="concept-main-col">
          <div class={mode === "view" ? "concept-reading-measure" : ""}>
            {asOf && (
              <div class="banner banner-warn space-between" style={{ marginBottom: "16px" }}>
                <span>
                  Viewing historical snapshot as of <strong class="mono">{asOf}</strong> (v
                  {concept.version}).
                </span>
                <button type="button" class="btn btn-sm" onClick={() => applyAsOf(undefined)}>
                  Return to latest
                </button>
              </div>
            )}

            {error && (
              <div class="banner banner-error" role="alert" style={{ marginBottom: "14px" }}>
                {error}
              </div>
            )}
            {notice && (
              <div class="banner banner-success" role="status" style={{ marginBottom: "14px" }}>
                {notice}
              </div>
            )}

            {mode === "view" && (
              <>
                <div class="concept-meta-strip">
                  <span class="badge badge-policy">{concept.type}</span>
                  <span class={`badge badge-${concept.status}`}>{capitalize(concept.status)}</span>
                  <span class="mono">{concept.id}</span>
                  <span>·</span>
                  <span>
                    <span class="mono">v{concept.version}</span>
                    {concept.author && (
                      <>
                        {" "}
                        by <span class="mono">{concept.author}</span>
                      </>
                    )}
                    , {formatRelativeTimeLong(concept.updated_at)}
                  </span>
                </div>

                <h1 class="concept-title">{concept.title ?? concept.id}</h1>

                {concept.description && <p class="concept-description">{concept.description}</p>}

                {concept.tags.length > 0 && (
                  <div class="concept-tags-row">
                    {concept.tags.map((tag) => (
                      <span key={tag} class="tag-chip">
                        {tag}
                      </span>
                    ))}
                  </div>
                )}

                <hr class="concept-divider" />

                <Markdown
                  source={concept.body}
                  conceptId={concept.id}
                  {...(effectiveKnownConceptIds !== undefined
                    ? { knownConceptIds: effectiveKnownConceptIds }
                    : {})}
                />
              </>
            )}

            {!readOnly && mode === "edit" && (
              <form class="stack" onSubmit={handleSave}>
                <div class="space-between">
                  <h2 style={{ margin: 0, fontSize: "18px" }}>
                    Editing <span class="mono">{concept.id}</span>
                  </h2>
                  <span class="muted" style={{ fontSize: "12px" }}>
                    Current v{concept.version}
                  </span>
                </div>

                <div class="grid-2">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-title">Title</label>
                    <input
                      id="edit-title"
                      class="input"
                      value={editTitle}
                      onInput={(e) => setEditTitle(e.currentTarget.value)}
                    />
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-type">Type</label>
                    <input
                      id="edit-type"
                      class="input"
                      value={editType}
                      onInput={(e) => setEditType(e.currentTarget.value)}
                      required
                    />
                  </div>
                </div>

                <div class="grid-2">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-desc">Description</label>
                    <input
                      id="edit-desc"
                      class="input"
                      value={editDescription}
                      onInput={(e) => setEditDescription(e.currentTarget.value)}
                    />
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-tags">Tags (comma-separated)</label>
                    <input
                      id="edit-tags"
                      class="input mono"
                      value={editTags}
                      onInput={(e) => setEditTags(e.currentTarget.value)}
                    />
                  </div>
                </div>

                <div class="grid-2">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-status">Status</label>
                    <select
                      id="edit-status"
                      class="select"
                      value={editStatus}
                      onChange={(e) => setEditStatus(e.currentTarget.value as ConceptStatus)}
                    >
                      <option value="published">published</option>
                      <option value="draft">draft</option>
                      <option value="archived">archived</option>
                    </select>
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-log">Change note (optional)</label>
                    <input
                      id="edit-log"
                      class="input"
                      placeholder="What changed?"
                      value={editLog}
                      onInput={(e) => setEditLog(e.currentTarget.value)}
                    />
                  </div>
                </div>

                <div class="editor-split">
                  <div class="field" style={{ marginBottom: 0 }}>
                    <label for="edit-body">Markdown</label>
                    <textarea
                      id="edit-body"
                      class="textarea textarea-mono"
                      style={{ minHeight: "300px" }}
                      value={editBody}
                      onInput={(e) => setEditBody(e.currentTarget.value)}
                    />
                  </div>
                  <div class="field" style={{ marginBottom: 0 }}>
                    <span class="field-label">Preview</span>
                    <div class="editor-preview">
                      <Markdown
                        source={editBody}
                        conceptId={concept.id}
                        {...(effectiveKnownConceptIds !== undefined
                          ? { knownConceptIds: effectiveKnownConceptIds }
                          : {})}
                      />
                    </div>
                  </div>
                </div>

                <div class="row">
                  <button type="submit" class="btn btn-primary" disabled={saving}>
                    {saving ? "Saving..." : `Save (v${concept.version + 1})`}
                  </button>
                  <button
                    type="button"
                    class="btn"
                    onClick={() => {
                      syncEditForm(concept);
                      setMode("view");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {mode === "history" && (
              <div class="stack" style={{ gap: "16px" }}>
                <div class="space-between">
                  <h2 style={{ margin: 0, fontSize: "18px" }}>
                    {formatVersionCount(revisions.length)} of <span class="mono">{concept.id}</span>
                  </h2>
                  <button type="button" class="btn btn-sm" onClick={() => setMode("view")}>
                    ← Back to concept
                  </button>
                </div>

                {loadingHistory ? (
                  <div class="muted ld-loading-state">
                    <TurningPages mode="loop" size={24} />
                    <span>Loading revision history...</span>
                  </div>
                ) : (
                  <>
                    {revisions.length > 1 && (
                      <div class="row">
                        <label class="row" style={{ fontSize: "12.5px" }}>
                          <span>Compare</span>
                          <select
                            class="select"
                            style={{ width: "auto" }}
                            value={diffFrom}
                            onChange={(e) =>
                              void handleRunDiff(Number(e.currentTarget.value), diffTo)
                            }
                          >
                            {revisions.map((r) => (
                              <option key={r.version} value={r.version}>
                                v{r.version} ({r.change})
                              </option>
                            ))}
                          </select>
                        </label>
                        <span>→</span>
                        <select
                          class="select"
                          style={{ width: "auto" }}
                          value={diffTo}
                          onChange={(e) =>
                            void handleRunDiff(diffFrom, Number(e.currentTarget.value))
                          }
                        >
                          {revisions.map((r) => (
                            <option key={r.version} value={r.version}>
                              v{r.version} ({r.change})
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {loadingDiff && (
                      <div class="muted ld-loading-state">
                        <TurningPages mode="loop" size={24} />
                        <span>Computing diff...</span>
                      </div>
                    )}
                    {diffResult && !loadingDiff && <DiffView diff={diffResult} />}

                    <div class="card" style={{ padding: "4px 14px" }}>
                      {revisions.map((rev) => (
                        <div key={rev.version} class="list-item">
                          <div class="space-between">
                            <div class="row">
                              <strong class="mono">v{rev.version}</strong>
                              <span class="badge badge-neutral mono">{rev.change}</span>
                              <span class="badge badge-neutral">{rev.kind}</span>
                              {rev.deleted ? (
                                <span class="badge badge-danger">deleted</span>
                              ) : (
                                rev.status && (
                                  <span class={`badge badge-${rev.status}`}>{rev.status}</span>
                                )
                              )}
                            </div>
                            <div class="row">
                              {rev.version > 1 && (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  onClick={() => void handleRunDiff(rev.version - 1, rev.version)}
                                >
                                  Diff
                                </button>
                              )}
                              {!readOnly && !rev.deleted && rev.version !== concept.version && (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={reverting}
                                  onClick={() => void handleRevertVersion(rev.version)}
                                >
                                  Restore v{rev.version}
                                </button>
                              )}
                            </div>
                          </div>
                          <div class="space-between muted" style={{ fontSize: "12px" }}>
                            <span>
                              <span class="mono">{rev.actor ?? "system"}</span>
                              {rev.message ? ` — ${rev.message}` : ""}
                            </span>
                            <span>{formatTimestamp(rev.at)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right sidebar (~320px): Properties, Linked from, History, Diff, Actions */}
        <aside class="concept-side-col">
          {/* Properties */}
          <section class="concept-side-section">
            <div class="concept-side-heading">
              <span>Properties</span>
            </div>
            <div class="prop-list">
              <div class="prop-row">
                <span class="prop-key">Type</span>
                <span class="prop-val">{concept.type}</span>
              </div>
              {concept.author && (
                <div class="prop-row">
                  <span class="prop-key">Author</span>
                  <span class="prop-val mono">{concept.author}</span>
                </div>
              )}
              {graphNode && (
                <>
                  <div class="prop-row">
                    <span class="prop-key">Reads</span>
                    <span class="prop-val">{graphNode.reads}</span>
                  </div>
                  {shouldShowSalienceBar(graphData, graphNode) && (
                    <div class="prop-row">
                      <span class="prop-key">Salience</span>
                      <span class="salience-bar-row">
                        <span class="salience-track">
                          <span
                            class="salience-fill"
                            style={{
                              width: formatSaliencePercent(graphNode.salience),
                            }}
                          />
                        </span>
                        <span class="mono" style={{ fontSize: "12px" }}>
                          {formatSalienceValue(graphNode.salience)}
                        </span>
                      </span>
                    </div>
                  )}
                </>
              )}
              {concept.resource && (
                <div class="prop-row">
                  <span class="prop-key">Resource</span>
                  <span class="prop-val mono">{concept.resource}</span>
                </div>
              )}
              {concept.timestamp && (
                <div class="prop-row">
                  <span class="prop-key">Timestamp</span>
                  <span class="prop-val mono">{concept.timestamp}</span>
                </div>
              )}
              {extraEntries.map(([key, value]) => (
                <div key={key} class="prop-row">
                  <span class="prop-key mono">{key}</span>
                  <span class="prop-val mono">
                    {typeof value === "string" ? value : JSON.stringify(value)}
                  </span>
                </div>
              ))}
            </div>

            {concept.task && (
              <div
                class="prop-list"
                style={{ borderTop: "1px solid var(--border)", paddingTop: "10px" }}
              >
                <div class="prop-row">
                  <span class="prop-key">Task state</span>
                  <span class="prop-val">{concept.task.state}</span>
                </div>
                <div class="prop-row">
                  <span class="prop-key">Assignee</span>
                  <span class="prop-val mono">{concept.task.assignee ?? "anyone"}</span>
                </div>
                {concept.task.project && (
                  <div class="prop-row">
                    <span class="prop-key">Project</span>
                    <Link href={projectHref(concept.task.project)} class="prop-val mono">
                      {concept.task.project}
                    </Link>
                  </div>
                )}
              </div>
            )}

            {concept.project && (
              <div
                class="prop-list"
                style={{ borderTop: "1px solid var(--border)", paddingTop: "10px" }}
              >
                <div class="prop-row">
                  <span class="prop-key">Project</span>
                  <span class="prop-val">{concept.project.state}</span>
                </div>
                <div class="prop-row">
                  <span class="prop-key">Kinds</span>
                  <span class="prop-val mono">{concept.project.kinds.join(" → ")}</span>
                </div>
              </div>
            )}
          </section>

          {/* Backlinks: Linked from N */}
          <section class="concept-side-section">
            <div class="concept-side-heading">
              <span>Linked from {concept.backlinks?.length ?? 0}</span>
              <Link href={graphHref({ center: concept.id, depth: 2 })} style={{ fontSize: "12px" }}>
                Graph →
              </Link>
            </div>
            {concept.backlinks && concept.backlinks.length > 0 ? (
              <div class="stack" style={{ gap: "4px" }}>
                {(showAllBacklinks ? concept.backlinks : concept.backlinks.slice(0, 5)).map(
                  (id) => {
                    const weight = backlinkWeights.get(id);
                    const rightLabel = id.startsWith("tasks/")
                      ? "task"
                      : weight !== undefined
                        ? weight.toFixed(1)
                        : "";
                    return (
                      <div key={id} class="backlink-row">
                        <Link
                          href={conceptHref(id)}
                          class="mono"
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {id}
                        </Link>
                        {rightLabel && <span class="backlink-weight">{rightLabel}</span>}
                      </div>
                    );
                  },
                )}
                {concept.backlinks.length > 5 && (
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    style={{
                      padding: "1px 0",
                      fontSize: "11.5px",
                      color: "var(--accent-link)",
                      justifyContent: "flex-start",
                    }}
                    onClick={() => setShowAllBacklinks((v) => !v)}
                  >
                    {showAllBacklinks
                      ? "Show fewer"
                      : `Show all ${concept.backlinks.length} backlinks`}
                  </button>
                )}
              </div>
            ) : (
              <div class="muted" style={{ fontSize: "12px" }}>
                No concepts link here yet.
              </div>
            )}

            <div class="space-between" style={{ fontSize: "12px", alignItems: "flex-start" }}>
              {concept.links.length > 0 ? (
                <details style={{ fontSize: "12px", minWidth: 0 }}>
                  <summary class="muted" style={{ cursor: "pointer" }}>
                    Outbound ({concept.links.length})
                  </summary>
                  <div class="stack" style={{ gap: "4px", marginTop: "6px" }}>
                    {concept.links.map((id) => (
                      <Link key={id} href={conceptHref(id)} class="mono">
                        {id}
                      </Link>
                    ))}
                  </div>
                </details>
              ) : (
                <span />
              )}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                style={{ padding: "0", fontSize: "12px" }}
                onClick={() => setShowLocalGraph((v) => !v)}
              >
                {showLocalGraph ? "Hide mini graph" : "Mini graph"}
              </button>
            </div>
            {showLocalGraph && (
              <div>
                <LocalGraphPanel
                  api={api}
                  conceptId={concept.id}
                  isDark={isDark}
                  onNavigate={(id) => navigateTo(conceptHref(id))}
                />
              </div>
            )}
          </section>

          {/* History card list */}
          <section class="concept-side-section">
            <div class="concept-side-heading">
              <span>History</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                style={{ padding: 0, fontSize: "12px", color: "var(--accent-link)" }}
                onClick={() => setMode((prev) => (prev === "history" ? "view" : "history"))}
              >
                {formatVersionCount(revisions.length || concept.version)}
              </button>
            </div>

            {revisions.length > 0 ? (
              <div class="history-card-list">
                {revisions.slice(0, 3).map((rev) => {
                  const isCurrent = rev.version === diffTo;
                  return (
                    <button
                      key={rev.version}
                      type="button"
                      class={`history-card-item${isCurrent ? " active" : ""}`}
                      onClick={() => {
                        if (rev.version > 1) {
                          void handleRunDiff(rev.version - 1, rev.version);
                        }
                      }}
                    >
                      <span class="history-ver">v{rev.version}</span>
                      <span>
                        <div class="history-msg">{rev.message || rev.kind}</div>
                        <div class="history-sub">
                          {rev.actor ?? "system"} · {rev.change} · {formatRelativeTime(rev.at)}
                        </div>
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div class="muted" style={{ fontSize: "12px" }}>
                v{concept.version}
              </div>
            )}
          </section>

          {/* Compact Diff + Restore / Tag actions */}
          {diffResult && (
            <section class="concept-side-section">
              <div class="concept-side-heading">
                <span>
                  Diff v{diffResult.from} → v{diffResult.to}
                </span>
              </div>
              <DiffView
                diff={diffResult}
                compact
                maxLines={4}
                onShowFullDiff={() => setMode("history")}
              />
            </section>
          )}

          {!readOnly && (
            <div class="stack" style={{ gap: "8px" }}>
              <div class="row">
                {prevVersionForRestore !== undefined && !asOf && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={reverting}
                    onClick={() => void handleRevertVersion(prevVersionForRestore)}
                  >
                    {reverting ? "Restoring..." : `Restore v${prevVersionForRestore}`}
                  </button>
                )}
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={Boolean(asOf)}
                  title={
                    asOf
                      ? "Tags apply to the current desk state (return to latest first)"
                      : "Tag the current desk state"
                  }
                  onClick={() => setShowTagForm((v) => !v)}
                >
                  Tag current state
                </button>
              </div>

              {showTagForm && !asOf && (
                <form
                  class="card stack"
                  style={{ padding: "10px", gap: "8px" }}
                  onSubmit={handleCreateTag}
                >
                  <div class="muted" style={{ fontSize: "11.5px" }}>
                    Tags the current desk state
                    {latestRevision ? ` (${latestRevision.change})` : ""}.
                  </div>
                  <div class="row" style={{ flexWrap: "nowrap" }}>
                    <input
                      class="input mono"
                      style={{ fontSize: "12px", padding: "5px 8px" }}
                      placeholder="e.g. before-q2"
                      aria-label="Tag name"
                      value={tagName}
                      onInput={(e) => setTagName(e.currentTarget.value)}
                      required
                    />
                    <button
                      type="submit"
                      class="btn btn-primary btn-sm"
                      disabled={tagging || tagName.trim() === ""}
                    >
                      {tagging ? "..." : "Tag"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
