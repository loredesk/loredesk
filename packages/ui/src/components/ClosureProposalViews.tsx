import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import { formatRelativeTime, shortTaskId } from "../lib/format.js";
import { resolveProposedClosurePermissions } from "../lib/task-detail-state.js";
import type { ProposedClosure, TaskApproveClosureInput, TaskListItem } from "../lib/types.js";

const NOTICE_AUTO_HIDE_MS = 4000;

export interface ClosureStatusNotice {
  message: string;
  tone: "success" | "warn" | "error";
}

export function formatClosureRelativeTime(iso: string, nowMs = Date.now()): string {
  const rel = formatRelativeTime(iso, nowMs);
  if (rel === "now") return "just now";
  if (rel === iso) return iso;
  return `${rel} ago`;
}

export function isStaleClosureError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return (
      err.status === 409 || err.code === "INVALID_TRANSITION" || err.code === "VERSION_CONFLICT"
    );
  }
  return false;
}

function isOpenForClosureProposal(task: TaskListItem): boolean {
  return task.state === "open" || task.state === "claimed" || task.state === "blocked";
}

function buildEditedApprovePayload(
  resultDraft: string,
  commentDraft: string,
  proposal: ProposedClosure,
): TaskApproveClosureInput {
  const trimmedResult = resultDraft.trim();
  const trimmedComment = commentDraft.trim();
  const payload: TaskApproveClosureInput = { result: trimmedResult };
  if (trimmedComment !== "" || (proposal.comment !== undefined && proposal.comment !== "")) {
    payload.comment = trimmedComment;
  }
  return payload;
}

function ClosureCheckIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 8.5l3.2 3.2L13 4.8" />
    </svg>
  );
}

function ClosureStatusToast({
  notice,
  onDismiss,
}: {
  notice: ClosureStatusNotice;
  onDismiss: () => void;
}) {
  const cls =
    notice.tone === "warn"
      ? "closure-status-toast closure-status-toast-warn"
      : notice.tone === "error"
        ? "closure-status-toast closure-status-toast-error"
        : "closure-status-toast";
  return (
    <div class={cls} role="status" aria-live="polite" data-testid="closure-status-toast">
      <div class="closure-status-toast-left">
        {notice.tone === "success" && <ClosureCheckIcon />}
        <span>{notice.message}</span>
      </div>
      <button
        type="button"
        class="closure-status-toast-close"
        aria-label="Dismiss notice"
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}

function useClosureNotice(onNotice?: (message: string) => void) {
  const [notice, setNotice] = useState<ClosureStatusNotice | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearNotice = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setNotice(null);
  }, []);

  const showNotice = useCallback(
    (message: string, tone: ClosureStatusNotice["tone"] = "success") => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setNotice({ message, tone });
      onNotice?.(message);
      if (tone === "success") {
        timerRef.current = setTimeout(() => {
          setNotice(null);
          timerRef.current = null;
        }, NOTICE_AUTO_HIDE_MS);
      }
    },
    [onNotice],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  return { notice, showNotice, clearNotice };
}

export interface PendingClosuresCardProps {
  proposals: TaskListItem[];
  api: Pick<ApiClient, "approveTaskClosure" | "dismissTaskClosure">;
  readOnly?: boolean;
  nowMs?: number;
  onSelectTask?: (taskId: string) => void;
  onChanged?: () => Promise<void> | void;
  onNotice?: (message: string) => void;
}

export function PendingClosuresCard({
  proposals,
  api,
  readOnly = false,
  nowMs,
  onSelectTask,
  onChanged,
  onNotice,
}: PendingClosuresCardProps) {
  const [removedByAt, setRemovedByAt] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editResult, setEditResult] = useState("");
  const [editComment, setEditComment] = useState("");
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [confirmBatch, setConfirmBatch] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [dismissBusyId, setDismissBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  const { notice, showNotice, clearNotice } = useClosureNotice(onNotice);

  const visibleProposals = proposals.filter((task) => {
    const proposal = task.proposed_closure;
    if (!proposal || !isOpenForClosureProposal(task)) return false;
    return removedByAt[task.id] !== proposal.proposed_at;
  });

  const markRemoved = useCallback((task: TaskListItem) => {
    const at = task.proposed_closure?.proposed_at;
    if (!at) return;
    setRemovedByAt((prev) => ({ ...prev, [task.id]: at }));
  }, []);

  const handleApproveOne = useCallback(
    async (task: TaskListItem, body: TaskApproveClosureInput = {}) => {
      if (readOnly || batchBusy || approvingId !== null || dismissBusyId !== null) return;
      const shortId = shortTaskId(task.id);
      setApprovingId(task.id);
      try {
        await api.approveTaskClosure(task.id, body);
        markRemoved(task);
        setEditingId((prev) => (prev === task.id ? null : prev));
        setDismissingId((prev) => (prev === task.id ? null : prev));
        setConfirmBatch(false);
        showNotice(`Closed · ${shortId} approved`, "success");
        await onChanged?.();
      } catch (err: unknown) {
        if (isStaleClosureError(err)) {
          markRemoved(task);
          setEditingId((prev) => (prev === task.id ? null : prev));
          setDismissingId((prev) => (prev === task.id ? null : prev));
          setConfirmBatch(false);
          showNotice("Already resolved — list refreshed", "warn");
          await onChanged?.();
        } else {
          showNotice(formatApiError(err, { includeCode: true }), "error");
        }
      } finally {
        setApprovingId(null);
      }
    },
    [readOnly, batchBusy, approvingId, dismissBusyId, api, markRemoved, showNotice, onChanged],
  );

  const handleConfirmDismiss = useCallback(
    async (task: TaskListItem) => {
      if (readOnly || batchBusy || approvingId !== null || dismissBusyId !== null) return;
      const shortId = shortTaskId(task.id);
      setDismissBusyId(task.id);
      try {
        await api.dismissTaskClosure(task.id, {});
        markRemoved(task);
        setDismissingId(null);
        setConfirmBatch(false);
        showNotice(`Dismissed proposal for ${shortId} · task stays open`, "success");
        await onChanged?.();
      } catch (err: unknown) {
        if (isStaleClosureError(err)) {
          markRemoved(task);
          setDismissingId(null);
          setConfirmBatch(false);
          showNotice("Already resolved — list refreshed", "warn");
          await onChanged?.();
        } else {
          showNotice(formatApiError(err, { includeCode: true }), "error");
        }
      } finally {
        setDismissBusyId(null);
      }
    },
    [readOnly, batchBusy, approvingId, dismissBusyId, api, markRemoved, showNotice, onChanged],
  );

  const handleConfirmApproveAll = useCallback(async () => {
    if (readOnly || batchBusy || approvingId !== null || dismissBusyId !== null) return;
    const targets = [...visibleProposals];
    if (targets.length === 0) {
      setConfirmBatch(false);
      return;
    }

    setBatchBusy(true);
    setEditingId(null);
    setDismissingId(null);

    let approvedCount = 0;
    const failures: { shortId: string; stale: boolean; detail: string }[] = [];

    for (const task of targets) {
      try {
        await api.approveTaskClosure(task.id, {});
        approvedCount += 1;
        markRemoved(task);
      } catch (err: unknown) {
        const stale = isStaleClosureError(err);
        if (stale) {
          markRemoved(task);
        }
        failures.push({
          shortId: shortTaskId(task.id),
          stale,
          detail: formatApiError(err),
        });
      }
    }

    setConfirmBatch(false);
    setBatchBusy(false);

    if (failures.length === 0) {
      showNotice(`Closed · ${approvedCount} tasks approved`, "success");
    } else if (approvedCount > 0) {
      const failureSummary = failures
        .map((f) => (f.stale ? `${f.shortId} was already closed` : `${f.shortId}: ${f.detail}`))
        .join(", ");
      showNotice(`Approved ${approvedCount} of ${targets.length} · ${failureSummary}`, "warn");
    } else if (failures.every((f) => f.stale)) {
      showNotice("Already resolved — list refreshed", "warn");
    } else {
      const failureSummary = failures.map((f) => `${f.shortId}: ${f.detail}`).join(", ");
      showNotice(`Could not approve closures · ${failureSummary}`, "error");
    }

    await onChanged?.();
  }, [
    readOnly,
    batchBusy,
    approvingId,
    dismissBusyId,
    visibleProposals,
    api,
    markRemoved,
    showNotice,
    onChanged,
  ]);

  const toggleEdit = useCallback(
    (task: TaskListItem) => {
      const proposal = task.proposed_closure;
      if (!proposal) return;
      setDismissingId(null);
      if (editingId === task.id) {
        setEditingId(null);
      } else {
        setEditingId(task.id);
        setEditResult(proposal.result);
        setEditComment(proposal.comment ?? "");
      }
    },
    [editingId],
  );

  const toggleDismiss = useCallback((task: TaskListItem) => {
    setEditingId(null);
    setDismissingId((prev) => (prev === task.id ? null : task.id));
  }, []);

  if (visibleProposals.length === 0 && notice === null) {
    return null;
  }

  const count = visibleProposals.length;
  const anyBusy = batchBusy || approvingId !== null || dismissBusyId !== null;
  const batchTargetPhrase = count === 2 ? "both tasks" : `all ${count} tasks`;

  return (
    <div class="closure-section-wrap">
      {notice && <ClosureStatusToast notice={notice} onDismiss={clearNotice} />}

      {count > 0 && (
        <section
          class="closure-card"
          aria-label="Pending closures"
          data-testid="pending-closures-card"
        >
          <div class="closure-card-head">
            <div class="closure-card-title-group">
              <span class="closure-card-title">Pending closures</span>
              <span class="closure-count-pill" data-testid="pending-closures-count">
                {count}
              </span>
            </div>
            {count >= 2 && !readOnly && (
              <button
                type="button"
                class="btn closure-btn closure-btn-secondary"
                disabled={anyBusy}
                onClick={() => {
                  setEditingId(null);
                  setDismissingId(null);
                  setConfirmBatch((v) => !v);
                }}
              >
                Approve all
              </button>
            )}
          </div>

          {confirmBatch && count >= 2 && !readOnly && (
            <section
              class="closure-batch-strip"
              aria-label="Confirm approve all"
              data-testid="closure-batch-strip"
            >
              <span>
                Approve {count} proposed closures and mark {batchTargetPhrase} done?
              </span>
              <div class="closure-batch-actions">
                <button
                  type="button"
                  class="btn closure-btn closure-btn-secondary"
                  disabled={batchBusy}
                  onClick={() => setConfirmBatch(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn-primary closure-btn"
                  disabled={batchBusy}
                  onClick={() => void handleConfirmApproveAll()}
                >
                  {batchBusy ? "Approving…" : `Approve ${count} tasks`}
                </button>
              </div>
            </section>
          )}

          {visibleProposals.map((task) => {
            const proposal = task.proposed_closure as ProposedClosure;
            const shortId = shortTaskId(task.id);
            const isEditing = editingId === task.id;
            const isDismissing = dismissingId === task.id;
            const isApproving = approvingId === task.id;
            const isDismissBusy = dismissBusyId === task.id;
            const rowBusy = anyBusy;
            const resultInputId = `closure-edit-result-${shortId}`;
            const commentInputId = `closure-edit-comment-${shortId}`;

            return (
              <div
                key={task.id}
                class="closure-row-wrap"
                data-proposal-id={shortId}
                data-task-id={task.id}
              >
                <div class="closure-row">
                  <div class="closure-main">
                    <div class="closure-title-line">
                      <button
                        type="button"
                        class="closure-task-link"
                        onClick={() => onSelectTask?.(task.id)}
                      >
                        {task.title ?? task.id}
                      </button>
                      <span class="closure-task-id">{shortId}</span>
                    </div>
                    <div class="closure-meta">
                      <span class="closure-agent">{proposal.proposed_by}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatClosureRelativeTime(proposal.proposed_at, nowMs)}</span>
                    </div>
                    <p class="closure-result">{proposal.result}</p>
                    {proposal.comment && <p class="closure-note">Note: {proposal.comment}</p>}
                  </div>

                  {!readOnly && (
                    <div class="closure-actions">
                      <button
                        type="button"
                        class="btn btn-ghost closure-btn closure-btn-ghost"
                        disabled={rowBusy}
                        onClick={() => toggleDismiss(task)}
                      >
                        Dismiss
                      </button>
                      <button
                        type="button"
                        class="btn closure-btn closure-btn-secondary"
                        disabled={rowBusy}
                        onClick={() => toggleEdit(task)}
                      >
                        {isEditing ? "Close" : "Edit"}
                      </button>
                      <button
                        type="button"
                        class="btn btn-primary closure-btn"
                        disabled={rowBusy}
                        onClick={() => void handleApproveOne(task, {})}
                      >
                        {isApproving ? "Approving…" : "Approve"}
                      </button>
                    </div>
                  )}
                </div>

                {isDismissing && !readOnly && (
                  <section
                    class="closure-dismiss-strip"
                    aria-label="Confirm dismiss"
                    data-testid="closure-dismiss-strip"
                  >
                    <span>Dismiss proposal? Task stays open.</span>
                    <div class="closure-batch-actions">
                      <button
                        type="button"
                        class="btn closure-btn closure-btn-secondary"
                        disabled={rowBusy}
                        onClick={() => setDismissingId(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        class="btn closure-btn btn-danger-confirm"
                        disabled={rowBusy}
                        onClick={() => void handleConfirmDismiss(task)}
                      >
                        {isDismissBusy ? "Dismissing…" : "Confirm dismiss"}
                      </button>
                    </div>
                  </section>
                )}

                {isEditing && !readOnly && (
                  <section
                    class="closure-edit-drawer"
                    aria-label="Edit proposed resolution"
                    data-testid="closure-edit-drawer"
                  >
                    <div class="closure-field-group">
                      <label class="closure-field-label" for={resultInputId}>
                        Result (saved as task resolution)
                      </label>
                      <textarea
                        id={resultInputId}
                        class="closure-field-textarea"
                        value={editResult}
                        disabled={rowBusy}
                        onInput={(e) => setEditResult(e.currentTarget.value)}
                      />
                    </div>
                    <div class="closure-field-group">
                      <label class="closure-field-label" for={commentInputId}>
                        Comment (optional)
                      </label>
                      <input
                        id={commentInputId}
                        type="text"
                        class="closure-field-input"
                        value={editComment}
                        disabled={rowBusy}
                        placeholder="Add an optional note for the audit log"
                        onInput={(e) => setEditComment(e.currentTarget.value)}
                      />
                    </div>
                    <div class="closure-drawer-actions">
                      <button
                        type="button"
                        class="btn closure-btn closure-btn-secondary"
                        disabled={rowBusy}
                        onClick={() => setEditingId(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        class="btn btn-primary closure-btn"
                        disabled={rowBusy || editResult.trim() === ""}
                        onClick={() =>
                          void handleApproveOne(
                            task,
                            buildEditedApprovePayload(editResult, editComment, proposal),
                          )
                        }
                      >
                        {isApproving ? "Approving…" : "Save & approve"}
                      </button>
                    </div>
                  </section>
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

export interface ProposedClosureBannerProps {
  task: TaskListItem;
  api: Pick<ApiClient, "approveTaskClosure" | "dismissTaskClosure">;
  viewerActor?: string;
  readOnly?: boolean;
  nowMs?: number;
  onChanged?: () => Promise<void> | void;
  onNotice?: (message: string) => void;
}

export function ProposedClosureBanner({
  task,
  api,
  viewerActor,
  readOnly = false,
  nowMs,
  onChanged,
  onNotice,
}: ProposedClosureBannerProps) {
  const proposal = isOpenForClosureProposal(task) ? (task.proposed_closure ?? null) : null;
  const proposalKey = proposal ? `${task.id}@${proposal.proposed_at}` : null;
  const { canApprove, canDismiss } = resolveProposedClosurePermissions({
    task,
    ...(viewerActor !== undefined ? { viewerActor } : {}),
    readOnly,
  });

  const [resolvedKey, setResolvedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editResult, setEditResult] = useState("");
  const [editComment, setEditComment] = useState("");
  const [dismissing, setDismissing] = useState(false);
  const [actionBusy, setActionBusy] = useState<"approving" | "dismissing" | null>(null);

  const { notice, showNotice, clearNotice } = useClosureNotice(onNotice);

  const prevTaskIdRef = useRef(task.id);
  useEffect(() => {
    if (prevTaskIdRef.current !== task.id) {
      prevTaskIdRef.current = task.id;
      clearNotice();
      setResolvedKey(null);
      setEditing(false);
      setDismissing(false);
      setActionBusy(null);
    }
  }, [task.id, clearNotice]);

  const showBanner = proposal !== null && proposalKey !== null && resolvedKey !== proposalKey;

  const handleApprove = useCallback(
    async (body: TaskApproveClosureInput = {}) => {
      if (!canApprove || actionBusy !== null || !proposal || !proposalKey) return;
      const shortId = shortTaskId(task.id);
      setActionBusy("approving");
      try {
        await api.approveTaskClosure(task.id, body);
        setResolvedKey(proposalKey);
        setEditing(false);
        setDismissing(false);
        showNotice(`Closed · ${shortId} approved`, "success");
        await onChanged?.();
      } catch (err: unknown) {
        if (isStaleClosureError(err)) {
          setResolvedKey(proposalKey);
          setEditing(false);
          setDismissing(false);
          showNotice("Already resolved — list refreshed", "warn");
          await onChanged?.();
        } else {
          showNotice(formatApiError(err, { includeCode: true }), "error");
        }
      } finally {
        setActionBusy(null);
      }
    },
    [canApprove, actionBusy, proposal, proposalKey, task.id, api, showNotice, onChanged],
  );

  const handleConfirmDismiss = useCallback(async () => {
    if (!canDismiss || actionBusy !== null || !proposal || !proposalKey) return;
    const shortId = shortTaskId(task.id);
    setActionBusy("dismissing");
    try {
      await api.dismissTaskClosure(task.id, {});
      setResolvedKey(proposalKey);
      setDismissing(false);
      showNotice(`Dismissed proposal for ${shortId} · task stays open`, "success");
      await onChanged?.();
    } catch (err: unknown) {
      if (isStaleClosureError(err)) {
        setResolvedKey(proposalKey);
        setDismissing(false);
        showNotice("Already resolved — list refreshed", "warn");
        await onChanged?.();
      } else {
        showNotice(formatApiError(err, { includeCode: true }), "error");
      }
    } finally {
      setActionBusy(null);
    }
  }, [canDismiss, actionBusy, proposal, proposalKey, task.id, api, showNotice, onChanged]);

  if (!showBanner && notice === null) {
    return null;
  }

  const shortId = shortTaskId(task.id);
  const busy = actionBusy !== null;
  const resultInputId = `detail-closure-result-${shortId}`;
  const commentInputId = `detail-closure-comment-${shortId}`;

  return (
    <div class="closure-detail-wrap">
      {notice && <ClosureStatusToast notice={notice} onDismiss={clearNotice} />}

      {showBanner && proposal && (
        <section
          class="closure-detail-banner"
          aria-label="Proposed resolution"
          data-testid="proposed-closure-banner"
        >
          <div class="closure-detail-body">
            <div class="closure-detail-head">
              <span class="closure-detail-label">
                <span class="closure-detail-dot" aria-hidden="true" />
                <span>Proposed resolution</span>
              </span>
              <span class="closure-detail-meta">
                <span class="closure-agent">{proposal.proposed_by}</span>
                <span aria-hidden="true">·</span>
                <span>{formatClosureRelativeTime(proposal.proposed_at, nowMs)}</span>
              </span>
            </div>

            <p class="closure-detail-text">{proposal.result}</p>
            {proposal.comment && <p class="closure-detail-note">Note: {proposal.comment}</p>}

            {(canApprove || canDismiss) && (
              <div class="closure-detail-actions">
                {canApprove && (
                  <>
                    <button
                      type="button"
                      class="btn btn-primary closure-btn"
                      disabled={busy}
                      onClick={() => void handleApprove({})}
                    >
                      {actionBusy === "approving" ? "Approving…" : "Approve"}
                    </button>
                    <button
                      type="button"
                      class="btn closure-btn closure-btn-secondary"
                      disabled={busy}
                      onClick={() => {
                        setDismissing(false);
                        if (editing) {
                          setEditing(false);
                        } else {
                          setEditResult(proposal.result);
                          setEditComment(proposal.comment ?? "");
                          setEditing(true);
                        }
                      }}
                    >
                      {editing ? "Close" : "Edit"}
                    </button>
                  </>
                )}
                {canDismiss && (
                  <button
                    type="button"
                    class="btn btn-ghost closure-btn closure-btn-ghost"
                    disabled={busy}
                    onClick={() => {
                      setEditing(false);
                      setDismissing((v) => !v);
                    }}
                  >
                    Dismiss
                  </button>
                )}
              </div>
            )}
          </div>

          {dismissing && canDismiss && (
            <section
              class="closure-dismiss-strip"
              aria-label="Confirm dismiss"
              data-testid="closure-detail-dismiss-strip"
            >
              <span>Dismiss proposal? Task stays open.</span>
              <div class="closure-batch-actions">
                <button
                  type="button"
                  class="btn closure-btn closure-btn-secondary"
                  disabled={busy}
                  onClick={() => setDismissing(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn closure-btn btn-danger-confirm"
                  disabled={busy}
                  onClick={() => void handleConfirmDismiss()}
                >
                  {actionBusy === "dismissing" ? "Dismissing…" : "Confirm dismiss"}
                </button>
              </div>
            </section>
          )}

          {editing && canApprove && (
            <section
              class="closure-edit-drawer"
              aria-label="Edit proposed resolution"
              data-testid="closure-detail-edit-drawer"
            >
              <div class="closure-field-group">
                <label class="closure-field-label" for={resultInputId}>
                  Result (saved as task resolution)
                </label>
                <textarea
                  id={resultInputId}
                  class="closure-field-textarea"
                  value={editResult}
                  disabled={busy}
                  onInput={(e) => setEditResult(e.currentTarget.value)}
                />
              </div>
              <div class="closure-field-group">
                <label class="closure-field-label" for={commentInputId}>
                  Comment (optional)
                </label>
                <input
                  id={commentInputId}
                  type="text"
                  class="closure-field-input"
                  value={editComment}
                  disabled={busy}
                  placeholder="Add an optional note for the audit log"
                  onInput={(e) => setEditComment(e.currentTarget.value)}
                />
              </div>
              <div class="closure-drawer-actions">
                <button
                  type="button"
                  class="btn closure-btn closure-btn-secondary"
                  disabled={busy}
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn-primary closure-btn"
                  disabled={busy || editResult.trim() === ""}
                  onClick={() =>
                    void handleApprove(buildEditedApprovePayload(editResult, editComment, proposal))
                  }
                >
                  {actionBusy === "approving" ? "Approving…" : "Save & approve"}
                </button>
              </div>
            </section>
          )}
        </section>
      )}
    </div>
  );
}
