import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { ActorPill } from "../components/ActorPill.js";
import { Link } from "../components/Link.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import {
  formatChangeLabel,
  formatRelativeTimeLong,
  formatTimestamp,
  shortTaskId,
} from "../lib/format.js";
import { conceptHref, graphHref, tasksHref } from "../lib/router.js";
import type { ChangeSummary } from "../lib/types.js";

export interface HistoryPageProps {
  api: ApiClient;
  deskName?: string;
  readOnly?: boolean;
  onDeskChanged?: () => void;
}

const CHANGE_KINDS = ["", "write", "task", "import", "revert"] as const;

export function HistoryPage({
  api,
  deskName = "Loredesk",
  readOnly = false,
  onDeskChanged,
}: HistoryPageProps) {
  const [changes, setChanges] = useState<ChangeSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [kindFilter, setKindFilter] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revertingId, setRevertingId] = useState<string | null>(null);

  const [showTagForm, setShowTagForm] = useState(false);
  const [tagName, setTagName] = useState("");
  const [tagging, setTagging] = useState(false);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listChanges({
        limit: 50,
        ...(kindFilter ? { kind: kindFilter } : {}),
      });
      setChanges(res.changes);
      setNextCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoading(false);
    }
  }, [api, kindFilter]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api.listChanges({
        limit: 50,
        before: nextCursor,
        ...(kindFilter ? { kind: kindFilter } : {}),
      });
      setChanges((prev) => [...prev, ...res.changes]);
      setNextCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleRevert = async (changeId: string) => {
    setRevertingId(changeId);
    setError(null);
    setNotice(null);
    try {
      const res = await api.revert(changeId, `revert ${changeId} from UI`);
      setNotice(
        res.change
          ? `Reverted ${changeId} as ${res.change} (${res.reverted.length} concept(s)).`
          : `No changes needed to revert ${changeId}.`,
      );
      await loadInitial();
      onDeskChanged?.();
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setRevertingId(null);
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
      setNotice(`Tagged desk state ${res.change} as “${res.name}”.`);
      setTagName("");
      setShowTagForm(false);
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setTagging(false);
    }
  };

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={[{ label: deskName, href: "/" }, { label: "History" }]}
        actions={
          !readOnly ? (
            <button type="button" class="btn" onClick={() => setShowTagForm((v) => !v)}>
              {showTagForm ? "Cancel" : "Tag current state"}
            </button>
          ) : undefined
        }
      />

      <div class="page-body">
        <div class="stack" style={{ gap: "16px", maxWidth: "960px" }}>
          <div class="space-between">
            <div class="project-header-line" style={{ marginBottom: 0 }}>
              <h1 class="page-title">History</h1>
              <span class="muted" style={{ fontSize: "13px" }}>
                Desk change log
              </span>
            </div>

            <div class="segmented">
              {CHANGE_KINDS.map((k) => (
                <button
                  key={k || "all"}
                  type="button"
                  class={`segmented-item${kindFilter === k ? " active" : ""}`}
                  onClick={() => setKindFilter(k)}
                >
                  {k || "All"}
                </button>
              ))}
            </div>
          </div>

          {error && (
            <div class="banner banner-error" role="alert">
              {error}
            </div>
          )}
          {notice && (
            <div class="banner banner-success" role="status">
              {notice}
            </div>
          )}

          {!readOnly && showTagForm && (
            <form class="card stack" onSubmit={handleCreateTag}>
              <strong>Tag current desk state</strong>
              <div class="row" style={{ flexWrap: "nowrap" }}>
                <input
                  class="input mono"
                  placeholder="e.g. before-q2"
                  aria-label="Tag name"
                  value={tagName}
                  onInput={(e) => setTagName(e.currentTarget.value)}
                  required
                />
                <button
                  type="submit"
                  class="btn btn-primary"
                  disabled={tagging || tagName.trim() === ""}
                >
                  {tagging ? "Tagging..." : "Create tag"}
                </button>
              </div>
            </form>
          )}

          {loading ? (
            <div class="card muted ld-loading-state">
              <TurningPages mode="loop" size={26} />
              <span>Loading history...</span>
            </div>
          ) : error && changes.length === 0 ? (
            <div class="card muted" data-testid="history-load-error">
              Could not load history. See the error above.
            </div>
          ) : changes.length === 0 ? (
            <div class="card muted">No changes recorded yet.</div>
          ) : (
            <div class="project-tree-card">
              {changes.map((ch) => {
                const formatted = formatChangeLabel(ch);
                const primaryConcept = ch.concepts?.[0];
                return (
                  <div key={ch.id} class="tree-row" style={{ padding: "12px 16px" }}>
                    <div class="stack" style={{ gap: "4px", minWidth: 0, flex: 1 }}>
                      <div class="row" style={{ gap: "8px" }}>
                        <span class="badge badge-policy mono">{ch.id}</span>
                        <span class="badge badge-neutral">{ch.kind}</span>
                        <strong style={{ fontSize: "13.5px" }}>{formatted.title}</strong>
                        {formatted.targetId && (
                          <Link
                            href={
                              formatted.targetId.startsWith("tasks/")
                                ? tasksHref(formatted.targetId)
                                : conceptHref(formatted.targetId)
                            }
                            class="mono muted"
                            style={{ fontSize: "12px" }}
                          >
                            {formatted.targetId.startsWith("tasks/")
                              ? shortTaskId(formatted.targetId)
                              : formatted.targetId}
                          </Link>
                        )}
                        {ch.reverts && (
                          <span class="muted mono" style={{ fontSize: "11.5px" }}>
                            reverts {ch.reverts}
                          </span>
                        )}
                      </div>
                      <div class="row muted" style={{ fontSize: "12px", gap: "8px" }}>
                        <ActorPill actor={ch.actor} />
                        <span>·</span>
                        <span title={formatTimestamp(ch.at)}>{formatRelativeTimeLong(ch.at)}</span>
                      </div>
                    </div>
                    <div class="row" style={{ gap: "6px", flexShrink: 0 }}>
                      {primaryConcept && (
                        <Link
                          href={conceptHref(
                            primaryConcept.id,
                            primaryConcept.version > 1
                              ? {
                                  tab: "history",
                                  from: primaryConcept.version - 1,
                                  to: primaryConcept.version,
                                }
                              : { tab: "history" },
                          )}
                          class="btn btn-sm"
                          title={`View diff for ${primaryConcept.id} v${primaryConcept.version}`}
                        >
                          View diff
                        </Link>
                      )}
                      <Link href={graphHref({ asOf: ch.id })} class="btn btn-sm">
                        Graph as of
                      </Link>
                      {!readOnly && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={revertingId !== null}
                          onClick={() => void handleRevert(ch.id)}
                        >
                          {revertingId === ch.id ? "Reverting..." : "Revert"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {nextCursor && (
            <div>
              <button
                type="button"
                class="btn"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? "Loading..." : "Load older changes"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
