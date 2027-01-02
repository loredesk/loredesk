import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ActorPill } from "../components/ActorPill.js";
import { DiffView } from "../components/DiffView.js";
import { Link } from "../components/Link.js";
import { LocalGraphPanel } from "../components/LocalGraphPanel.js";
import { Markdown } from "../components/Markdown.js";
import { type BreadcrumbItem, TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import {
  formatConceptTypeLabel,
  formatRelativeTime,
  formatRelativeTimeLong,
} from "../lib/format.js";
import {
  type ConceptTab,
  conceptHref,
  graphHref,
  navigateTo,
  projectHref,
  tasksHref,
  withBasePath,
} from "../lib/router.js";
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
  initialTab?: ConceptTab;
  initialFrom?: number;
  initialTo?: number;
  isDark?: boolean;
  readOnly?: boolean;
  knownConceptIds?: ReadonlySet<string>;
}

type ConceptMode = "view" | "edit" | "history";
type DiffDisplayMode = "unified" | "split";

function formatVersionCount(count: number): string {
  return count === 1 ? "1 version" : `All ${count} versions`;
}

function resolveInitialMode(
  readOnly: boolean,
  initialEdit: boolean,
  initialTab?: ConceptTab,
): ConceptMode {
  if (!readOnly && initialEdit) return "edit";
  if (initialTab === "history") return "history";
  return "view";
}

function replaceUrlSilently(url: string): void {
  if (typeof window !== "undefined" && window.history?.replaceState) {
    window.history.replaceState(null, "", withBasePath(url));
  }
}

export function ConceptPage({
  api,
  conceptId,
  initialEdit = false,
  initialAsOf,
  initialTab,
  initialFrom,
  initialTo,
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
  const [mode, setMode] = useState<ConceptMode>(() =>
    resolveInitialMode(readOnly, initialEdit, initialTab),
  );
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

  // History + diff state (loaded eagerly for topbar count & right sidebar)
  const [revisions, setRevisions] = useState<HistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<number>(initialTo ?? 1);
  const [diffFrom, setDiffFrom] = useState<number>(initialFrom ?? 1);
  const [diffTo, setDiffTo] = useState<number>(initialTo ?? 1);
  const [diffMode, setDiffMode] = useState<DiffDisplayMode>("unified");
  const [diffResult, setDiffResult] = useState<DiffOutput | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  // Inline rollback state (zero modals, zero window.confirm)
  const [confirmRestoreVersion, setConfirmRestoreVersion] = useState<number | null>(null);
  const [reverting, setReverting] = useState(false);
  const [restoredNotice, setRestoredNotice] = useState<{
    fromVersion: number;
    newVersion: number;
  } | null>(null);
  const [conflictState, setConflictState] = useState<{
    currentVersion?: number;
  } | null>(null);

  // Responsive viewport detection for Split -> Unified fallback (< 860px)
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(max-width: 860px)").matches;
  });

  // Tagging current desk state
  const [showTagForm, setShowTagForm] = useState(false);
  const [tagName, setTagName] = useState("");
  const [tagging, setTagging] = useState(false);

  // Optional inline local graph preview toggle & backlink expansion
  const [showLocalGraph, setShowLocalGraph] = useState(false);
  const [showAllBacklinks, setShowAllBacklinks] = useState(false);

  const initialFromRef = useRef(initialFrom);
  const initialToRef = useRef(initialTo);
  initialFromRef.current = initialFrom;
  initialToRef.current = initialTo;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 860px)");
    const onChange = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
    setIsMobileViewport(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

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

  const loadHistory = useCallback(
    async (opts?: { preferredFrom?: number; preferredTo?: number; syncUrl?: boolean }) => {
      setLoadingHistory(true);
      try {
        const res = await api.history(conceptId);
        const revs = res.revisions;
        setRevisions(revs);
        const latest = revs[0]?.version ?? 1;

        if (revs.length <= 1) {
          setSelectedVersion(latest);
          setDiffFrom(latest);
          setDiffTo(latest);
          setDiffResult(null);
          return;
        }

        const versionSet = new Set(revs.map((r) => r.version));
        const reqFrom = opts?.preferredFrom ?? initialFromRef.current;
        const reqTo = opts?.preferredTo ?? initialToRef.current;

        let targetFrom = revs[1]?.version ?? latest;
        let targetTo = latest;
        let nextSelected = latest;

        if (
          reqFrom !== undefined &&
          reqTo !== undefined &&
          versionSet.has(reqFrom) &&
          versionSet.has(reqTo)
        ) {
          targetFrom = reqFrom;
          targetTo = reqTo;
          const oldestVersion = revs[revs.length - 1]?.version;
          nextSelected =
            reqFrom === oldestVersion && reqTo === latest && revs.length > 2 ? reqFrom : reqTo;
        } else if (reqTo !== undefined && versionSet.has(reqTo)) {
          const idx = revs.findIndex((r) => r.version === reqTo);
          const prev = revs[idx + 1];
          if (prev) {
            targetFrom = prev.version;
            targetTo = reqTo;
            nextSelected = reqTo;
          } else {
            targetFrom = reqTo;
            targetTo = latest;
            nextSelected = reqTo;
          }
        }

        setSelectedVersion(nextSelected);
        setDiffFrom(targetFrom);
        setDiffTo(targetTo);
        if (opts?.syncUrl) {
          replaceUrlSilently(
            conceptHref(conceptId, { tab: "history", from: targetFrom, to: targetTo }),
          );
        }

        setLoadingDiff(true);
        try {
          setDiffResult(await api.diff(conceptId, targetFrom, targetTo));
        } finally {
          setLoadingDiff(false);
        }
      } catch {
        setRevisions([]);
        setDiffResult(null);
      } finally {
        setLoadingHistory(false);
      }
    },
    [api, conceptId],
  );

  useEffect(() => {
    setMode(resolveInitialMode(readOnly, initialEdit, initialTab));
    setAsOf(initialAsOf);
    setAsOfInput(initialAsOf ?? "");
    setNotice(null);
    setRestoredNotice(null);
    setConflictState(null);
    setConfirmRestoreVersion(null);
    setShowTagForm(false);
    setShowAllBacklinks(false);
  }, [conceptId, initialEdit, initialAsOf, initialTab, readOnly]);

  useEffect(() => {
    void loadConcept();
  }, [loadConcept]);

  useEffect(() => {
    void loadHistory({
      ...(initialFrom !== undefined ? { preferredFrom: initialFrom } : {}),
      ...(initialTo !== undefined ? { preferredTo: initialTo } : {}),
    });
  }, [loadHistory, initialFrom, initialTo]);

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

  const handleRunDiff = useCallback(
    async (from: number, to: number, updateUrl = false) => {
      setDiffFrom(from);
      setDiffTo(to);
      if (updateUrl) {
        replaceUrlSilently(conceptHref(conceptId, { tab: "history", from, to }));
      }
      setLoadingDiff(true);
      setError(null);
      try {
        setDiffResult(await api.diff(conceptId, from, to));
      } catch (err: unknown) {
        setError(formatApiError(err, { includeCode: true }));
      } finally {
        setLoadingDiff(false);
      }
    },
    [api, conceptId],
  );

  const switchToView = useCallback(() => {
    setMode("view");
    setConfirmRestoreVersion(null);
    setConflictState(null);
    replaceUrlSilently(conceptHref(conceptId, asOf ? { asOf } : undefined));
  }, [conceptId, asOf]);

  const switchToHistory = useCallback(
    (opts?: { from?: number; to?: number; confirmRestore?: number }) => {
      setAsOf(undefined);
      setMode("history");
      setConflictState(null);
      setConfirmRestoreVersion(opts?.confirmRestore ?? null);
      const from = opts?.from ?? diffFrom;
      const to = opts?.to ?? diffTo;
      if (revisions.length > 1) {
        replaceUrlSilently(conceptHref(conceptId, { tab: "history", from, to }));
        if (opts?.from !== undefined && opts?.to !== undefined) {
          void handleRunDiff(opts.from, opts.to, false);
        }
      } else {
        replaceUrlSilently(conceptHref(conceptId, { tab: "history" }));
      }
    },
    [conceptId, diffFrom, diffTo, revisions.length, handleRunDiff],
  );

  const handleSelectRevision = useCallback(
    (version: number) => {
      setSelectedVersion(version);
      setConfirmRestoreVersion(null);
      setConflictState(null);
      const latest = revisions[0]?.version ?? version;
      const idx = revisions.findIndex((r) => r.version === version);
      const prev = idx >= 0 ? revisions[idx + 1] : undefined;
      const nextFrom = prev ? prev.version : version;
      const nextTo = prev ? version : latest;
      void handleRunDiff(nextFrom, nextTo, true);
    },
    [revisions, handleRunDiff],
  );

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
      replaceUrlSilently(conceptHref(conceptId));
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

  const latestVersion = revisions[0]?.version ?? concept?.version ?? 1;

  const handleConfirmRestore = async (targetVersion: number) => {
    setReverting(true);
    setError(null);
    setNotice(null);
    setRestoredNotice(null);
    setConflictState(null);
    try {
      const res = await api.revert(
        `${conceptId}@${targetVersion}`,
        `revert ${conceptId} to v${targetVersion}`,
        { expected_version: latestVersion },
      );
      setConfirmRestoreVersion(null);
      setAsOf(undefined);
      if (res.change) {
        const newVersion =
          res.reverted.find((r) => r.id === conceptId)?.version ?? latestVersion + 1;
        setRestoredNotice({ fromVersion: targetVersion, newVersion });
        await Promise.all([
          loadConcept(),
          loadHistory({
            preferredFrom: latestVersion,
            preferredTo: newVersion,
            syncUrl: true,
          }),
        ]);
      } else {
        setNotice(`Concept is already identical to v${targetVersion}.`);
        await Promise.all([loadConcept(), loadHistory({ syncUrl: mode === "history" })]);
      }
    } catch (err: unknown) {
      if (
        err instanceof ApiError &&
        (err.status === 409 || err.code === "CONFLICT" || err.code === "VERSION_CONFLICT")
      ) {
        const rawCurrent = err.details?.current_version;
        const currentVersion =
          typeof rawCurrent === "number" && Number.isInteger(rawCurrent) ? rawCurrent : undefined;
        setConfirmRestoreVersion(null);
        setConflictState(currentVersion !== undefined ? { currentVersion } : {});
      } else {
        setError(formatApiError(err, { includeCode: true }));
      }
    } finally {
      setReverting(false);
    }
  };

  const handleReloadAfterConflict = async () => {
    setConflictState(null);
    setConfirmRestoreVersion(null);
    setError(null);
    await Promise.all([loadConcept(), loadHistory({ syncUrl: mode === "history" })]);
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
  const fromRevision = useMemo(
    () => revisions.find((r) => r.version === diffFrom),
    [revisions, diffFrom],
  );
  const toRevision = useMemo(
    () => revisions.find((r) => r.version === diffTo),
    [revisions, diffTo],
  );

  // Restore target is the non-current, non-deleted version being inspected:
  // - Viewing v3 -> v4 (Current): restores v3
  // - Selecting v2 (comparing v1 -> v2): restores v2
  // - Selecting v1 (comparing v1 -> v4): restores v1
  const restoreTargetRevision = useMemo(() => {
    if (readOnly || revisions.length <= 1) return undefined;
    const candidate =
      diffTo !== latestVersion
        ? revisions.find((r) => r.version === diffTo)
        : diffFrom !== latestVersion
          ? revisions.find((r) => r.version === diffFrom)
          : undefined;
    if (!candidate || candidate.deleted || candidate.version === latestVersion) {
      return undefined;
    }
    return candidate;
  }, [readOnly, revisions, diffFrom, diffTo, latestVersion]);

  const confirmTargetRevision = useMemo(
    () =>
      confirmRestoreVersion !== null
        ? revisions.find((r) => r.version === confirmRestoreVersion)
        : undefined,
    [confirmRestoreVersion, revisions],
  );

  const prevVersionForSidebarRestore =
    diffFrom < (concept?.version ?? 0)
      ? diffFrom
      : revisions.find((r) => !r.deleted && r.version < (concept?.version ?? 0))?.version;

  const effectiveDiffMode: DiffDisplayMode = isMobileViewport ? "unified" : diffMode;
  const revisionCount = revisions.length || concept?.version || 1;

  const secondaryActions = concept ? (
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

      <div class="segmented concept-mode-tabs" role="tablist" aria-label="Page mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "view"}
          class={`segmented-item${mode === "view" ? " active" : ""}`}
          data-testid="concept-tab-view"
          onClick={switchToView}
        >
          View
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "history"}
          class={`segmented-item${mode === "history" ? " active" : ""}`}
          data-testid="concept-tab-history"
          onClick={() => switchToHistory()}
        >
          History <span class="seg-count">({revisionCount})</span>
        </button>
      </div>
    </>
  ) : undefined;

  const editAction =
    concept && !readOnly && !asOf ? (
      <button
        type="button"
        class={mode === "edit" ? "btn" : "btn btn-primary"}
        onClick={() => {
          if (mode === "edit") {
            switchToView();
          } else {
            setMode("edit");
            replaceUrlSilently(conceptHref(conceptId, { edit: true }));
          }
        }}
      >
        {mode === "edit" ? "Cancel edit" : "Edit"}
      </button>
    ) : undefined;

  const topbarActions = concept ? (
    isMobileViewport ? (
      editAction
    ) : (
      <>
        {secondaryActions}
        {editAction}
      </>
    )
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
  const fromActorLabel = fromRevision?.actor ?? "system";
  const toActorLabel = toRevision?.actor ?? "system";
  const hasConceptLinks =
    concept.links.length > 0 ||
    (concept.backlinks?.length ?? 0) > 0 ||
    (graphData?.edges ?? []).some(
      (edge) =>
        edge.source !== edge.target && (edge.source === concept.id || edge.target === concept.id),
    );

  return (
    <div class="page-body-flush">
      <TopBar breadcrumbs={breadcrumbs} actions={topbarActions} />
      {isMobileViewport && (
        <div class="concept-mobile-actions" data-testid="concept-mobile-actions">
          {secondaryActions}
        </div>
      )}

      <div
        class={
          mode === "history" ? "concept-page-wrap concept-page-wrap-history" : "concept-page-wrap"
        }
      >
        {/* Main left column: reading view, edit form, or full history */}
        <div
          class={
            mode === "history" ? "concept-main-col concept-main-col-history" : "concept-main-col"
          }
        >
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
                  <span class="badge badge-policy">{formatConceptTypeLabel(concept.type)}</span>
                  <span class={`badge badge-${concept.status}`}>
                    {concept.status.toLowerCase()}
                  </span>
                  <span class="mono">{concept.id}</span>
                  <span>·</span>
                  <span>
                    <span class="mono">v{concept.version}</span>
                    {concept.author && (
                      <>
                        {" "}
                        by <ActorPill actor={concept.author} />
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
                      switchToView();
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {mode === "history" && (
              <div class="okf-history-shell" data-testid="concept-history-view">
                <div class="okf-history-page-head">
                  <div>
                    <h1 class="okf-history-title">{concept.title ?? concept.id}</h1>
                    <p class="okf-history-sub">
                      Compare OKF revisions across agents and humans. Restoring creates a new
                      revision — history is append-only.
                    </p>
                  </div>
                </div>

                {restoredNotice && (
                  <div class="okf-notice-bar" role="status" data-testid="restore-success-banner">
                    <span>
                      Restored v{restoredNotice.fromVersion} as v{restoredNotice.newVersion} ·{" "}
                      <button type="button" class="okf-notice-link" onClick={switchToView}>
                        View current page
                      </button>
                    </span>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      aria-label="Dismiss notice"
                      onClick={() => setRestoredNotice(null)}
                    >
                      ×
                    </button>
                  </div>
                )}

                {conflictState && (
                  <div class="okf-conflict-bar" role="alert" data-testid="restore-conflict-banner">
                    <span>
                      This page changed while you were viewing it
                      {conflictState.currentVersion !== undefined
                        ? ` (now v${conflictState.currentVersion})`
                        : ""}
                      . Reload history to review before restoring.
                    </span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => void handleReloadAfterConflict()}
                    >
                      Reload history
                    </button>
                  </div>
                )}

                {loadingHistory ? (
                  <div class="card muted ld-loading-state">
                    <TurningPages mode="loop" size={24} />
                    <span>Loading revision history...</span>
                  </div>
                ) : revisions.length <= 1 ? (
                  <div class="okf-single-rev-card" data-testid="single-revision-empty">
                    <div class="okf-single-rev-msg">
                      Only 1 revision exists — future edits will appear here.
                    </div>
                    {revisions[0] && (
                      <div class="okf-single-rev-meta">
                        <span class="mono">v{revisions[0].version}</span>
                        <ActorPill actor={revisions[0].actor} />
                        <span class="muted">{formatRelativeTimeLong(revisions[0].at)}</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    {/* Mobile revision picker (< 860px) */}
                    <div class="okf-mobile-picker">
                      <label class="okf-mobile-picker-label" for="mobile-rev-select">
                        Revision
                      </label>
                      <select
                        id="mobile-rev-select"
                        class="okf-mobile-select"
                        aria-label="Select revision"
                        value={selectedVersion}
                        onChange={(e) => handleSelectRevision(Number(e.currentTarget.value))}
                      >
                        {revisions.map((r) => {
                          const isCurrent = r.version === latestVersion;
                          return (
                            <option key={r.version} value={r.version}>
                              v{r.version}
                              {isCurrent ? " (Current)" : ""} · {r.actor ?? "system"} ·{" "}
                              {formatRelativeTime(r.at)}
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    <div class="okf-history-grid">
                      {/* Left rail: REVISIONS (N) */}
                      <section class="okf-rev-rail" aria-label="Revisions">
                        <div class="okf-rev-rail-head">
                          <span>Revisions</span>
                          <span class="mono">({revisions.length})</span>
                        </div>
                        <div class="okf-rev-list">
                          {revisions.map((rev) => {
                            const isCurrent = rev.version === latestVersion;
                            const isSelected = rev.version === selectedVersion;
                            const hasLineStats =
                              rev.additions !== undefined || rev.deletions !== undefined;
                            return (
                              <button
                                key={rev.version}
                                type="button"
                                class={`okf-rev-item${isSelected ? " active" : ""}`}
                                data-testid={`rev-item-v${rev.version}`}
                                onClick={() => handleSelectRevision(rev.version)}
                              >
                                <div class="okf-rev-top">
                                  <div class="okf-rev-ver-group">
                                    <span class="okf-rev-ver">v{rev.version}</span>
                                    {isCurrent && (
                                      <span class="okf-pill okf-pill-current">Current</span>
                                    )}
                                    {rev.verified_by && (
                                      <span
                                        class="okf-pill okf-pill-verified"
                                        title={`Verified by ${rev.verified_by}`}
                                      >
                                        Verified
                                      </span>
                                    )}
                                    {rev.deleted && <span class="badge badge-danger">deleted</span>}
                                  </div>
                                  {hasLineStats && (
                                    <span class="okf-rev-stats">
                                      <span class="okf-stat-add">+{rev.additions ?? 0}</span>
                                      <span class="okf-stat-del">−{rev.deletions ?? 0}</span>
                                    </span>
                                  )}
                                </div>
                                <div class="okf-rev-msg">{rev.message || rev.kind}</div>
                                <div class="okf-rev-meta">
                                  <ActorPill actor={rev.actor} />
                                  <span>{formatRelativeTime(rev.at)}</span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </section>

                      {/* Right pane: Diff card */}
                      <section class="okf-diff-card" aria-label="Revision diff">
                        <div class="okf-diff-head">
                          <div class="okf-diff-head-info">
                            <span class="okf-diff-compare-label">
                              {isMobileViewport
                                ? `Comparing v${diffFrom} (${fromActorLabel}) → v${diffTo}`
                                : `Comparing v${diffFrom} → v${diffTo}`}
                            </span>
                            <span class="okf-diff-authors">
                              <ActorPill actor={fromRevision?.actor} />
                              <span class="okf-diff-arrow" aria-hidden="true">
                                →
                              </span>
                              <ActorPill actor={toRevision?.actor} />
                            </span>
                          </div>
                          <div class="okf-diff-head-actions">
                            <div
                              class="segmented okf-diff-mode-toggle"
                              role="tablist"
                              aria-label="Diff view mode"
                            >
                              <button
                                type="button"
                                role="tab"
                                aria-selected={effectiveDiffMode === "unified"}
                                class={`segmented-item${effectiveDiffMode === "unified" ? " active" : ""}`}
                                onClick={() => setDiffMode("unified")}
                              >
                                Unified
                              </button>
                              <button
                                type="button"
                                role="tab"
                                aria-selected={effectiveDiffMode === "split"}
                                class={`segmented-item${effectiveDiffMode === "split" ? " active" : ""}`}
                                onClick={() => setDiffMode("split")}
                              >
                                Split
                              </button>
                            </div>
                            {restoreTargetRevision && (
                              <button
                                type="button"
                                class="btn"
                                data-testid="open-restore-btn"
                                disabled={reverting}
                                onClick={() => {
                                  setConflictState(null);
                                  setConfirmRestoreVersion((prev) =>
                                    prev === restoreTargetRevision.version
                                      ? null
                                      : restoreTargetRevision.version,
                                  );
                                }}
                              >
                                Restore v{restoreTargetRevision.version}
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Inline 1-line rollback confirmation bar (0 modals, 0 window.confirm) */}
                        {confirmTargetRevision && !readOnly && (
                          <section
                            class="restore-bar"
                            aria-label="Confirm restore"
                            data-testid="restore-confirm-bar"
                          >
                            <div class="restore-bar-text">
                              <strong>Restore v{confirmTargetRevision.version}</strong> from{" "}
                              <span class="mono">{confirmTargetRevision.actor ?? "system"}</span>?{" "}
                              <span class="restore-bar-sub">
                                Creates a new revision v{latestVersion + 1} (nothing is permanently
                                deleted).
                              </span>
                            </div>
                            <div class="restore-bar-actions">
                              <button
                                type="button"
                                class="btn btn-ghost"
                                disabled={reverting}
                                onClick={() => setConfirmRestoreVersion(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                class="btn btn-primary"
                                data-testid="confirm-restore-btn"
                                disabled={reverting}
                                onClick={() =>
                                  void handleConfirmRestore(confirmTargetRevision.version)
                                }
                              >
                                {reverting
                                  ? "Restoring..."
                                  : `Restore v${confirmTargetRevision.version}`}
                              </button>
                            </div>
                          </section>
                        )}

                        {loadingDiff ? (
                          <div class="diff-empty-state ld-loading-state">
                            <TurningPages mode="loop" size={22} />
                            <span>Computing diff...</span>
                          </div>
                        ) : diffResult ? (
                          <DiffView
                            diff={diffResult}
                            mode={effectiveDiffMode}
                            hideHeader
                            leftLabel={`v${diffFrom} · ${fromActorLabel}`}
                            rightLabel={`v${diffTo} · ${toActorLabel}`}
                          />
                        ) : (
                          <div class="diff-empty-state">Select a revision to inspect changes.</div>
                        )}
                      </section>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right sidebar (~320px): Properties, Linked from, History, Diff, Actions (shown in View/Edit) */}
        {mode !== "history" && (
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
                    <span class="prop-val">
                      <ActorPill actor={concept.author} />
                    </span>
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
                <Link
                  href={graphHref({ center: concept.id, depth: 2 })}
                  style={{ fontSize: "12px" }}
                >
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

              {hasConceptLinks && (
                <>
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
                      class="btn btn-ghost btn-sm concept-mini-graph-toggle"
                      style={{ padding: "0", fontSize: "12px" }}
                      aria-expanded={showLocalGraph}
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
                </>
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
                  onClick={() => switchToHistory()}
                >
                  {formatVersionCount(revisionCount)}
                </button>
              </div>

              {revisions.length > 0 ? (
                <div class="history-card-list">
                  {revisions.slice(0, 3).map((rev, idx) => {
                    const isCurrent = rev.version === diffTo;
                    const prevRev = revisions[idx + 1];
                    return (
                      <button
                        key={rev.version}
                        type="button"
                        class={`history-card-item${isCurrent ? " active" : ""}`}
                        onClick={() => {
                          if (prevRev) {
                            void handleRunDiff(prevRev.version, rev.version);
                          }
                        }}
                      >
                        <span class="history-ver">v{rev.version}</span>
                        <span class="history-card-body">
                          <div class="history-msg">{rev.message || rev.kind}</div>
                          <div class="history-sub history-sub-pills">
                            <ActorPill actor={rev.actor} />
                            <span>{formatRelativeTime(rev.at)}</span>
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
                  onShowFullDiff={() => switchToHistory()}
                />
              </section>
            )}

            {!readOnly && (
              <div class="stack" style={{ gap: "8px" }}>
                <div class="row">
                  {prevVersionForSidebarRestore !== undefined && !asOf && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={reverting}
                      onClick={() =>
                        switchToHistory({
                          from: prevVersionForSidebarRestore,
                          to: latestVersion,
                          confirmRestore: prevVersionForSidebarRestore,
                        })
                      }
                    >
                      Restore v{prevVersionForSidebarRestore}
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
        )}
      </div>
    </div>
  );
}
