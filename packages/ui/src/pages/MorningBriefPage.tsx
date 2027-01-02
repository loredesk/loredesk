import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  IconBolt,
  IconChevronDown,
  IconChevronRight,
  IconLock,
  IconMoon,
} from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { SleepLlmForm } from "../components/SleepLlmForm.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import { formatRelativeTimeLong } from "../lib/format.js";
import { copyTextToClipboard } from "../lib/onboarding.js";
import { conceptHref, graphHref, navigateTo } from "../lib/router.js";
import { safeHref } from "../lib/safe-href.js";
import type {
  SleepBriefOutput,
  SleepProviderPreset,
  SleepReviewProposal,
  SleepReviewProposalKind,
  VaultSleepLlmCredential,
  VaultStatus,
} from "../lib/types.js";
import {
  buildSleepCliExportCommand,
  findSleepLlmCredential,
  formatAutoSleepLabel,
  formatEnvOverridePill,
  formatProviderDisplayName,
  formatSleepVaultPill,
} from "../lib/vault.js";

export interface MorningBriefPageProps {
  api: ApiClient;
  deskName?: string;
  readOnly?: boolean;
  onProposalsChanged?: () => void;
}

export type BriefViewState = "pending" | "clean" | "unconfigured";
export type BriefFilterKey = "all" | SleepReviewProposalKind;

export interface ParsedBriefDiffLine {
  type: "add" | "del" | "ctx";
  text: string;
}

const DIFF_SKIP_PREFIXES = ["Index:", "===", "+++", "---", "@@", "\\ No newline"];

const KIND_LABELS: Record<SleepReviewProposalKind, string> = {
  merge: "Merge duplicate",
  conflict: "Conflict",
  promote: "Promote scratchpad",
  stale: "Mark stale",
  link: "Link concepts",
  rewrite: "Update concept",
  archive: "Archive",
};

const FILTER_LABELS: Record<BriefFilterKey, string> = {
  all: "All",
  merge: "Merge",
  conflict: "Conflict",
  promote: "Promote",
  stale: "Stale",
  link: "Link",
  rewrite: "Update",
  archive: "Archive",
};

const SETUP_STEP_2_CMD = "npx loredesk sleep run";

/** Resolves which of the 3 Morning Brief states to display. */
export function resolveBriefViewState(brief: SleepBriefOutput): BriefViewState {
  if (brief.counts.pending > 0) return "pending";
  if (brief.sleeper_configured) return "clean";
  return "unconfigured";
}

/** Returns the human-readable badge label for a normalized proposal kind. */
export function proposalKindLabel(kind: SleepReviewProposalKind): string {
  return KIND_LABELS[kind];
}

/** Filters proposals by active segmented-control filter key. */
export function filterBriefProposals(
  proposals: readonly SleepReviewProposal[],
  filter: BriefFilterKey,
): SleepReviewProposal[] {
  if (filter === "all") return [...proposals];
  return proposals.filter((p) => p.kind === filter);
}

/** Parses a unified diff string into flat display lines for `.brief-diff`. */
export function parseUnifiedDiffLines(patch: string | undefined): ParsedBriefDiffLine[] {
  if (!patch || patch.trim() === "") return [];
  const rawLines = patch.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const out: ParsedBriefDiffLine[] = [];
  for (const line of rawLines) {
    if (DIFF_SKIP_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ type: "add", text: line });
    } else if (line.startsWith("-")) {
      out.push({ type: "del", text: line });
    } else {
      out.push({ type: "ctx", text: line });
    }
  }
  return out;
}

/** Returns true when keyboard focus is inside a text input / editable control. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true;
}

/** Computes next focused card index for j/k navigation. */
export function nextFocusedProposalIndex(
  current: number,
  total: number,
  direction: "next" | "prev",
): number {
  if (total <= 0) return 0;
  const clamped = Math.min(Math.max(current, 0), total - 1);
  if (direction === "next") return Math.min(clamped + 1, total - 1);
  return Math.max(clamped - 1, 0);
}

interface BriefToastState {
  message: string;
  changeId?: string;
  revertProposalIds: string[];
}

export function MorningBriefPage({
  api,
  deskName = "Loredesk",
  readOnly = false,
  onProposalsChanged,
}: MorningBriefPageProps) {
  const [brief, setBrief] = useState<SleepBriefOutput | null>(null);
  const [loading, setLoading] = useState(!readOnly);
  const [error, setError] = useState<string | null>(null);
  const [activeFilter, setActiveFilter] = useState<BriefFilterKey>("all");
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraftBody, setEditDraftBody] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [runningSleep, setRunningSleep] = useState(false);
  const [toast, setToast] = useState<BriefToastState | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [sleepCred, setSleepCred] = useState<VaultSleepLlmCredential | null>(null);
  const [vaultAllowed, setVaultAllowed] = useState(false);
  const [configureOpen, setConfigureOpen] = useState(false);
  const [cliExpanded, setCliExpanded] = useState(false);
  const [cliDraft, setCliDraft] = useState<{
    provider: SleepProviderPreset;
    baseUrl: string;
    model: string;
  }>({
    provider: "ollama",
    baseUrl: "http://localhost:11434/v1",
    model: "qwen3.5:4b",
  });

  const initialExpandDoneRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadVaultState = useCallback(async () => {
    if (readOnly) {
      setVaultAllowed(false);
      setVaultStatus(null);
      setSleepCred(null);
      return;
    }
    try {
      const [status, creds] = await Promise.all([api.getVaultStatus(), api.getVaultCredentials()]);
      setVaultStatus(status);
      setSleepCred(findSleepLlmCredential(creds));
      setVaultAllowed(true);
    } catch (err: unknown) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setVaultAllowed(false);
        setVaultStatus(null);
        setSleepCred(null);
        return;
      }
      // Keep UI usable even if vault endpoint is unavailable
      setVaultAllowed(false);
    }
  }, [api, readOnly]);

  const loadBrief = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (readOnly) return;
      if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const data = await api.sleepBrief({ status: "pending", limit: 200 });
        setBrief(data);
        if (!initialExpandDoneRef.current && data.proposals.length > 0) {
          initialExpandDoneRef.current = true;
          const first = data.proposals[0];
          if (first) {
            setExpandedIds(new Set([first.id]));
          }
        }
      } catch (err: unknown) {
        setError(formatApiError(err, { includeCode: true }));
      } finally {
        if (!opts.silent) setLoading(false);
      }
    },
    [api, readOnly],
  );

  useEffect(() => {
    if (readOnly) {
      setLoading(false);
      return;
    }
    initialExpandDoneRef.current = false;
    void Promise.all([loadBrief(), loadVaultState()]);
  }, [loadBrief, loadVaultState, readOnly]);

  const pendingProposals = brief?.proposals ?? [];
  const visibleProposals = useMemo(
    () => filterBriefProposals(pendingProposals, activeFilter),
    [pendingProposals, activeFilter],
  );

  // Keep focused index in bounds when proposals change.
  useEffect(() => {
    if (visibleProposals.length === 0) {
      setFocusedIndex(0);
    } else if (focusedIndex >= visibleProposals.length) {
      setFocusedIndex(visibleProposals.length - 1);
    }
  }, [visibleProposals.length, focusedIndex]);

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const startEditing = useCallback((proposal: SleepReviewProposal) => {
    setEditingId((prev) => {
      if (prev === proposal.id) return null;
      setEditDraftBody(proposal.proposed_body ?? proposal.why);
      setExpandedIds((exp) => {
        const next = new Set(exp);
        next.add(proposal.id);
        return next;
      });
      return proposal.id;
    });
  }, []);

  const handleApprove = useCallback(
    async (proposal: SleepReviewProposal, editedBody?: string) => {
      if (busyId !== null || bulkBusy) return;
      setBusyId(proposal.id);
      setError(null);
      try {
        const res = await api.approveSleepProposal(
          proposal.id,
          editedBody !== undefined ? { edited_body: editedBody } : {},
        );
        const primaryTarget = proposal.targets[proposal.targets.length - 1] ?? proposal.id;
        setToast({
          message: `Approved ${primaryTarget}`,
          changeId: res.change_id,
          revertProposalIds: [proposal.id],
        });
        setEditingId((prev) => (prev === proposal.id ? null : prev));
        await loadBrief({ silent: true });
        onProposalsChanged?.();
      } catch (err: unknown) {
        setError(formatApiError(err, { includeCode: true }));
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, bulkBusy, loadBrief, onProposalsChanged],
  );

  const handleReject = useCallback(
    async (proposal: SleepReviewProposal) => {
      if (busyId !== null || bulkBusy) return;
      setBusyId(proposal.id);
      setError(null);
      try {
        await api.rejectSleepProposal(proposal.id, {});
        setToast({
          message: `Rejected ${proposal.id} (desk unchanged)`,
          revertProposalIds: [],
        });
        setEditingId((prev) => (prev === proposal.id ? null : prev));
        await loadBrief({ silent: true });
        onProposalsChanged?.();
      } catch (err: unknown) {
        setError(formatApiError(err, { includeCode: true }));
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, bulkBusy, loadBrief, onProposalsChanged],
  );

  const handleApproveSafe = useCallback(async () => {
    if (bulkBusy || busyId !== null) return;
    setBulkBusy(true);
    setError(null);
    try {
      const res = await api.bulkApproveSleepProposals({ only_safe: true });
      const count = res.approved.length;
      if (count > 0) {
        const lastChange = res.approved[res.approved.length - 1]?.change_id;
        setToast({
          message: `Approved ${count} safe ${count === 1 ? "proposal" : "proposals"}`,
          ...(lastChange !== undefined ? { changeId: lastChange } : {}),
          revertProposalIds: res.approved.map((a) => a.proposal_id),
        });
      } else {
        setToast({
          message: "No safe proposals eligible for bulk approval",
          revertProposalIds: [],
        });
      }
      await loadBrief({ silent: true });
      onProposalsChanged?.();
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setBulkBusy(false);
    }
  }, [api, bulkBusy, busyId, loadBrief, onProposalsChanged]);

  const handleRevertProposals = useCallback(
    async (proposalIds: string[]) => {
      if (proposalIds.length === 0 || busyId !== null || bulkBusy) return;
      setBusyId(proposalIds[0] ?? "revert");
      setError(null);
      try {
        // Revert in reverse order so chained edits unwind cleanly.
        for (const id of [...proposalIds].reverse()) {
          await api.revertSleepProposal(id, {});
        }
        setToast({
          message:
            proposalIds.length === 1
              ? `Reverted ${proposalIds[0]}`
              : `Reverted ${proposalIds.length} proposals`,
          revertProposalIds: [],
        });
        await loadBrief({ silent: true });
        onProposalsChanged?.();
      } catch (err: unknown) {
        setError(formatApiError(err, { includeCode: true }));
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, bulkBusy, loadBrief, onProposalsChanged],
  );

  const handleRunSleep = useCallback(async () => {
    if (runningSleep) return;
    setRunningSleep(true);
    setError(null);
    try {
      const res = await api.runSleep({});
      setToast({
        message:
          res.status === "nothing_to_do"
            ? "Sleep check complete: no new changes since the last run"
            : `Sleep complete: ${res.proposals_created} ${res.proposals_created === 1 ? "proposal" : "proposals"} ready`,
        ...(res.change_id !== undefined ? { changeId: res.change_id } : {}),
        revertProposalIds: [],
      });
      await loadBrief({ silent: true });
      onProposalsChanged?.();
    } catch (err: unknown) {
      setError(formatApiError(err, { includeCode: true }));
    } finally {
      setRunningSleep(false);
    }
  }, [api, runningSleep, loadBrief, onProposalsChanged]);

  const handleCopy = useCallback(async (key: string, text: string) => {
    await copyTextToClipboard(text);
    setCopiedKey(key);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1400);
  }, []);

  const handleVaultSaved = useCallback(
    async (updated: VaultSleepLlmCredential) => {
      setSleepCred(updated);
      setConfigureOpen(false);
      setToast({
        message: "Sleep Mode configuration saved to local vault",
        revertProposalIds: [],
      });
      await Promise.all([loadBrief({ silent: true }), loadVaultState()]);
      onProposalsChanged?.();
    },
    [loadBrief, loadVaultState, onProposalsChanged],
  );

  const handleVaultRemoved = useCallback(async () => {
    setConfigureOpen(false);
    setToast({
      message: "Removed Sleep Mode LLM from local vault",
      revertProposalIds: [],
    });
    await Promise.all([loadBrief({ silent: true }), loadVaultState()]);
    onProposalsChanged?.();
  }, [loadBrief, loadVaultState, onProposalsChanged]);

  // Keyboard shortcuts on /sleep: j / k / a / r / e / Space (ignored when typing in inputs).
  useEffect(() => {
    if (readOnly) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      if (visibleProposals.length === 0) return;

      const focused = visibleProposals[focusedIndex];
      if (e.key === "j") {
        e.preventDefault();
        setFocusedIndex((idx) => nextFocusedProposalIndex(idx, visibleProposals.length, "next"));
      } else if (e.key === "k") {
        e.preventDefault();
        setFocusedIndex((idx) => nextFocusedProposalIndex(idx, visibleProposals.length, "prev"));
      } else if (e.key === "a" && focused) {
        e.preventDefault();
        void handleApprove(focused);
      } else if (e.key === "r" && focused) {
        e.preventDefault();
        void handleReject(focused);
      } else if (e.key === "e" && focused) {
        e.preventDefault();
        startEditing(focused);
      } else if (e.key === " " && focused) {
        e.preventDefault();
        toggleExpanded(focused.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    readOnly,
    visibleProposals,
    focusedIndex,
    handleApprove,
    handleReject,
    startEditing,
    toggleExpanded,
  ]);

  if (readOnly) {
    return (
      <div class="page-body-flush">
        <TopBar breadcrumbs={[{ label: deskName, href: "/" }, { label: "Morning brief" }]} />
        <div class="brief-page">
          <section class="brief-state-card" aria-label="Morning brief requires authentication">
            <div class="brief-state-head">
              <div class="brief-state-icon" aria-hidden="true">
                <IconMoon size={16} />
              </div>
              <div>
                <h1 class="brief-state-title">Morning brief is private</h1>
                <p class="brief-state-desc">
                  Sleep consolidation proposals are hidden on public read-only desks. Sign in with
                  an actor token to review or approve proposals.
                </p>
              </div>
            </div>
          </section>
        </div>
      </div>
    );
  }

  const viewState: BriefViewState = brief ? resolveBriefViewState(brief) : "clean";
  const safePending = brief?.counts.safe_pending ?? 0;
  const lastRun = brief?.last_run ?? null;

  const topbarActions =
    brief === null ? undefined : viewState === "pending" && safePending > 0 ? (
      <button
        type="button"
        class="btn btn-primary"
        disabled={bulkBusy || busyId !== null}
        onClick={() => void handleApproveSafe()}
        data-testid="brief-approve-safe-btn"
      >
        {bulkBusy ? "Approving..." : `Approve safe (${safePending})`}
      </button>
    ) : lastRun ? (
      <Link href={graphHref({ mode: "last-night" })} class="btn">
        View in Graph
      </Link>
    ) : undefined;

  const filterTabs: { key: BriefFilterKey; label: string; count: number }[] = brief
    ? (() => {
        const tabs: { key: BriefFilterKey; label: string; count: number }[] = [
          { key: "all", label: FILTER_LABELS.all, count: brief.counts.pending },
          { key: "merge", label: FILTER_LABELS.merge, count: brief.counts.by_kind.merge },
          { key: "conflict", label: FILTER_LABELS.conflict, count: brief.counts.by_kind.conflict },
          { key: "promote", label: FILTER_LABELS.promote, count: brief.counts.by_kind.promote },
          { key: "stale", label: FILTER_LABELS.stale, count: brief.counts.by_kind.stale },
        ];
        const extraKinds: SleepReviewProposalKind[] = ["link", "rewrite", "archive"];
        for (const k of extraKinds) {
          if (brief.counts.by_kind[k] > 0 || activeFilter === k) {
            tabs.push({ key: k, label: FILTER_LABELS[k], count: brief.counts.by_kind[k] });
          }
        }
        return tabs;
      })()
    : [];

  const lastRunWhen = lastRun
    ? formatRelativeTimeLong(lastRun.ended_at ?? lastRun.started_at)
    : null;

  const isConfiguredView = brief !== null && (viewState === "clean" || viewState === "pending");
  const cliExportCmd = buildSleepCliExportCommand(
    cliDraft.provider,
    cliDraft.baseUrl,
    cliDraft.model,
  );
  const configuredSummaryParts: string[] = [];
  if (sleepCred?.provider) {
    const providerLabel = formatProviderDisplayName(sleepCred.provider);
    configuredSummaryParts.push(
      sleepCred.model ? `${providerLabel} (${sleepCred.model})` : providerLabel,
    );
  }
  if (sleepCred?.auto_sleep_interval && sleepCred.auto_sleep_interval !== "manual") {
    configuredSummaryParts.push(`Auto: ${formatAutoSleepLabel(sleepCred.auto_sleep_interval)}`);
  }

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={[{ label: deskName, href: "/" }, { label: "Morning brief" }]}
        actions={topbarActions}
      />

      <div class="brief-page" data-testid="morning-brief-page">
        {error && (
          <div class="banner banner-error" role="alert" data-testid="brief-error">
            {error}
          </div>
        )}

        {loading && !brief && <TurningPages label="Loading Morning brief..." />}

        {toast && (
          <div class="brief-toast" role="status" data-testid="brief-toast">
            <div>
              <span>{toast.message}</span>
              {toast.changeId && <span class="brief-toast-meta"> ({toast.changeId})</span>}
            </div>
            {toast.revertProposalIds.length > 0 && (
              <button
                type="button"
                class="btn btn-sm"
                disabled={busyId !== null}
                onClick={() => void handleRevertProposals(toast.revertProposalIds)}
                data-testid="brief-toast-revert-btn"
              >
                Revert
              </button>
            )}
          </div>
        )}

        {brief && isConfiguredView && (
          <>
            <section
              class="vault-brief-bar"
              aria-label="Sleep Mode configuration status"
              data-testid="vault-brief-bar"
            >
              <div class="vault-brief-bar-meta">
                <div class="vault-brief-bar-line">
                  <span class="vault-dot vault-dot-ok" aria-hidden="true" />
                  <span>
                    Sleep Mode
                    {configuredSummaryParts.length > 0
                      ? ` · ${configuredSummaryParts.join(" · ")}`
                      : " · Active"}
                  </span>
                </div>
                {vaultAllowed && (
                  <div class="vault-brief-bar-pills">
                    {sleepCred?.env_override.active ? (
                      <span
                        class="vault-pill vault-pill-warn"
                        data-testid="vault-env-override-pill"
                      >
                        <IconBolt size={13} />
                        <span>{formatEnvOverridePill(sleepCred.env_override.vars)}</span>
                      </span>
                    ) : sleepCred?.stored_in_vault ? (
                      <span class="vault-pill vault-pill-success" data-testid="vault-stored-pill">
                        <IconLock size={13} />
                        <span>{formatSleepVaultPill(sleepCred, vaultStatus)}</span>
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
              <div class="vault-actions-row">
                {vaultAllowed && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-expanded={configureOpen}
                    onClick={() => setConfigureOpen((prev) => !prev)}
                    data-testid="vault-bar-configure-btn"
                  >
                    {configureOpen ? "Hide config" : "Configure"}
                  </button>
                )}
                <button
                  type="button"
                  class={viewState === "pending" ? "btn btn-sm" : "btn btn-primary btn-sm"}
                  disabled={runningSleep}
                  onClick={() => void handleRunSleep()}
                  data-testid="run-sleep-primary"
                >
                  {runningSleep ? "Running sleep…" : "Run sleep now"}
                </button>
              </div>
            </section>

            {vaultAllowed && configureOpen && (
              <section
                class="brief-state-card vault-inline-config-card"
                aria-label="Configure Sleep Mode LLM"
                data-testid="vault-inline-config-panel"
              >
                <SleepLlmForm
                  api={api}
                  credential={sleepCred}
                  vaultStatus={vaultStatus}
                  mode="edit"
                  onSaved={handleVaultSaved}
                  onRemoved={handleVaultRemoved}
                  onCancel={() => setConfigureOpen(false)}
                  showSettingsLink
                  showRemoveControl
                />
              </section>
            )}
          </>
        )}

        {brief && viewState === "unconfigured" && (
          <>
            <section
              class="vault-brief-bar"
              aria-label="Sleep Mode configuration status"
              data-testid="vault-brief-bar"
            >
              <div class="vault-brief-bar-meta">
                <div class="vault-brief-bar-line">
                  <span class="vault-dot vault-dot-idle" aria-hidden="true" />
                  <span>Sleep Mode not configured</span>
                </div>
              </div>
              <div class="vault-actions-row">
                {vaultAllowed ? (
                  <button
                    type="button"
                    class={configureOpen ? "btn btn-sm" : "btn btn-primary btn-sm"}
                    aria-expanded={configureOpen}
                    onClick={() => setConfigureOpen((prev) => !prev)}
                    data-testid="vault-bar-configure-btn"
                  >
                    {configureOpen ? "Hide configuration" : "Configure Sleep Mode"}
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    aria-expanded={cliExpanded}
                    onClick={() => setCliExpanded((prev) => !prev)}
                    data-testid="vault-bar-configure-btn"
                  >
                    Configure Sleep Mode
                  </button>
                )}
              </div>
            </section>

            {vaultAllowed && configureOpen && (
              <section
                class="brief-state-card vault-inline-config-card"
                aria-label="Configure Sleep Mode LLM"
                data-testid="vault-inline-config-panel"
              >
                <SleepLlmForm
                  api={api}
                  credential={sleepCred}
                  vaultStatus={vaultStatus}
                  mode="setup"
                  onSaved={handleVaultSaved}
                  onCancel={() => setConfigureOpen(false)}
                  onDraftChange={setCliDraft}
                />
              </section>
            )}
          </>
        )}

        {brief && viewState === "pending" && (
          <>
            <section
              class="brief-summary-bar"
              aria-label="Last sleep run summary"
              data-testid="brief-summary-bar"
            >
              <div class="brief-summary-stats">
                {lastRun ? (
                  <>
                    <span>
                      <strong>Last run:</strong> {lastRunWhen}
                    </span>
                    <span class="brief-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      <strong>{lastRun.concepts_scanned}</strong> concepts scanned
                    </span>
                    <span class="brief-sep" aria-hidden="true">
                      ·
                    </span>
                  </>
                ) : null}
                <span>
                  <strong>{brief.counts.pending}</strong> pending
                </span>
                {lastRun && lastRun.auto_applied > 0 && (
                  <>
                    <span class="brief-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>{lastRun.auto_applied} auto-applied</span>
                  </>
                )}
              </div>
              <div class="brief-summary-links">
                {lastRun?.report_id && (
                  <Link href={conceptHref(lastRun.report_id)}>Dream journal</Link>
                )}
                <Link href={graphHref({ mode: "last-night" })}>Graph · Last night</Link>
              </div>
            </section>

            <div class="brief-controls-row">
              <div class="brief-filters" role="tablist" aria-label="Filter proposals by type">
                {filterTabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={activeFilter === tab.key}
                    class={`brief-filter-btn${activeFilter === tab.key ? " active" : ""}`}
                    onClick={() => {
                      setActiveFilter(tab.key);
                      setFocusedIndex(0);
                    }}
                    data-testid={`brief-filter-${tab.key}`}
                  >
                    {tab.label} ({tab.count})
                  </button>
                ))}
              </div>
              <div class="brief-kbd-hint" aria-hidden="true">
                <span class="kbd">j</span>
                <span class="kbd">k</span> move <span class="kbd">a</span> approve{" "}
                <span class="kbd">r</span> reject <span class="kbd">e</span> edit{" "}
                <span class="kbd">Space</span> diff
              </div>
            </div>

            {visibleProposals.length === 0 ? (
              <section class="brief-state-card">
                <p class="brief-state-desc">
                  No pending proposals match this filter.{" "}
                  <button type="button" class="btn btn-sm" onClick={() => setActiveFilter("all")}>
                    Show all ({brief.counts.pending})
                  </button>
                </p>
              </section>
            ) : (
              <div class="brief-list" data-testid="brief-list">
                {visibleProposals.map((proposal, idx) => {
                  const isFocused = idx === focusedIndex;
                  const isExpanded = expandedIds.has(proposal.id);
                  const isEditing = editingId === proposal.id;
                  const isBusy = busyId === proposal.id || bulkBusy;
                  const diffLines = parseUnifiedDiffLines(proposal.diff);

                  return (
                    <article
                      key={proposal.id}
                      class={`brief-card${isFocused ? " is-focused" : ""}`}
                      data-proposal-id={proposal.id}
                      data-testid={`brief-card-${proposal.id}`}
                      onMouseDown={() => setFocusedIndex(idx)}
                      onFocusIn={() => setFocusedIndex(idx)}
                    >
                      <div class="brief-card-head">
                        <div class="brief-card-meta">
                          <span class={`brief-badge brief-badge-${proposal.kind}`}>
                            {proposalKindLabel(proposal.kind)}
                          </span>
                          {proposal.safe && <span class="brief-badge brief-badge-safe">Safe</span>}
                          {proposal.human_protected && (
                            <span class="brief-badge brief-badge-protected">Human-verified</span>
                          )}
                          <span class="brief-target-path">{proposal.targets.join(" → ")}</span>
                        </div>
                        <div class="brief-card-actions">
                          <button
                            type="button"
                            class="btn btn-primary"
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleApprove(proposal);
                            }}
                            data-testid={`brief-approve-${proposal.id}`}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            class="btn"
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              startEditing(proposal);
                            }}
                            data-testid={`brief-edit-${proposal.id}`}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            class="btn brief-btn-danger-subtle"
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleReject(proposal);
                            }}
                            data-testid={`brief-reject-${proposal.id}`}
                          >
                            Reject
                          </button>
                        </div>
                      </div>

                      <h2 class="brief-card-title">{proposal.title}</h2>
                      <p class="brief-card-why">{proposal.why}</p>

                      {isEditing && (
                        <div class="brief-editor" data-testid={`brief-editor-${proposal.id}`}>
                          <label for={`brief-edit-body-${proposal.id}`}>
                            Edit proposed content before approving
                          </label>
                          <textarea
                            id={`brief-edit-body-${proposal.id}`}
                            value={editDraftBody}
                            onInput={(e) => setEditDraftBody(e.currentTarget.value)}
                          />
                          <div class="brief-editor-actions">
                            <button
                              type="button"
                              class="btn"
                              disabled={isBusy}
                              onClick={() => setEditingId(null)}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              class="btn btn-primary"
                              disabled={isBusy}
                              onClick={() => void handleApprove(proposal, editDraftBody)}
                              data-testid={`brief-save-approve-${proposal.id}`}
                            >
                              Save &amp; approve
                            </button>
                          </div>
                        </div>
                      )}

                      {isExpanded && (
                        <div class="brief-details" data-testid={`brief-details-${proposal.id}`}>
                          {diffLines.length > 0 && (
                            <section class="brief-diff" aria-label="Proposed diff">
                              {diffLines.map((line, lineIdx) => (
                                <div
                                  key={`${proposal.id}-diff-${lineIdx}`}
                                  class={`brief-diff-line ${line.type}`}
                                >
                                  {line.text}
                                </div>
                              ))}
                            </section>
                          )}

                          {proposal.evidence.length > 0 && (
                            <div class="brief-evidence">
                              {proposal.evidence.map((ev, evIdx) => (
                                <div key={`${proposal.id}-ev-${evIdx}`}>
                                  <div class="brief-evidence-label">{ev.label}</div>
                                  <div class="brief-evidence-val">
                                    {ev.href !== undefined && safeHref(ev.href) !== undefined ? (
                                      <Link href={ev.href}>{ev.value}</Link>
                                    ) : (
                                      ev.value
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      <div class="brief-card-foot">
                        <button
                          type="button"
                          class="brief-disclosure-btn"
                          aria-expanded={isExpanded}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleExpanded(proposal.id);
                          }}
                          data-testid={`brief-toggle-${proposal.id}`}
                        >
                          {isExpanded ? "▾ Hide diff & evidence" : "▸ Show diff & evidence"}
                        </button>
                        <span class="brief-id-meta">{proposal.id}</span>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}

        {brief && viewState === "clean" && (
          <section
            class="brief-state-card"
            aria-label="Clean morning state"
            data-testid="brief-clean-state"
          >
            <div class="brief-state-head">
              <div class="brief-state-icon" aria-hidden="true">
                <IconMoon size={16} />
              </div>
              <div>
                <h1 class="brief-state-title">All clear this morning</h1>
                <p class="brief-state-desc">
                  {lastRun ? (
                    <>
                      Last sleep ran {lastRunWhen} · {lastRun.concepts_scanned} concepts checked ·{" "}
                      <strong>0 proposals waiting</strong>.
                    </>
                  ) : (
                    <>
                      Sleep Mode is configured and ready · <strong>0 proposals waiting</strong>.
                    </>
                  )}
                </p>
              </div>
            </div>

            {(lastRun?.report_id || brief.recent_decisions.length > 0) && (
              <div class="brief-log-list">
                {lastRun?.report_id && (
                  <div class="brief-log-row">
                    <span>
                      Dream journal saved to{" "}
                      <Link href={conceptHref(lastRun.report_id)} class="mono">
                        {lastRun.report_id}
                      </Link>
                    </span>
                    {lastRun.change_id && <span class="brief-id-meta">{lastRun.change_id}</span>}
                  </div>
                )}
                {lastRun && lastRun.auto_applied > 0 && (
                  <div class="brief-log-row">
                    <span>
                      {lastRun.auto_applied} low-risk{" "}
                      {lastRun.auto_applied === 1 ? "change" : "changes"} applied automatically
                    </span>
                    <Link href="/history">Revert whole night</Link>
                  </div>
                )}
                {brief.recent_decisions.slice(0, 5).map((dec) => (
                  <div key={dec.id} class="brief-log-row">
                    <span>
                      <strong>
                        {dec.status === "approved"
                          ? "Approved"
                          : dec.status === "rejected"
                            ? "Rejected"
                            : "Reverted"}
                      </strong>{" "}
                      {dec.title}
                      {dec.decision_change_id && (
                        <span class="brief-id-meta"> ({dec.decision_change_id})</span>
                      )}
                    </span>
                    {dec.status === "approved" && dec.decision_change_id && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={busyId !== null}
                        onClick={() => void handleRevertProposals([dec.id])}
                        data-testid={`brief-recent-revert-${dec.id}`}
                      >
                        Revert
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div class="brief-state-actions">
              {lastRun?.report_id && (
                <button
                  type="button"
                  class="btn"
                  onClick={() => navigateTo(conceptHref(lastRun.report_id as string))}
                >
                  Open Dream journal
                </button>
              )}
              {lastRun ? (
                <Link href={graphHref({ mode: "last-night" })} class="btn">
                  View in Graph (Last night)
                </Link>
              ) : (
                <span class="muted" style={{ fontSize: "12.5px" }}>
                  CLI tip: <code class="mono">loredesk sleep run</code>
                </span>
              )}
            </div>
          </section>
        )}

        {brief && viewState === "unconfigured" && (
          <section
            class="brief-state-card"
            aria-label="Sleep Mode setup"
            data-testid="brief-unconfigured-state"
          >
            <div class="brief-state-head">
              <div class="brief-state-icon" aria-hidden="true">
                <IconMoon size={16} />
              </div>
              <div>
                <h1 class="brief-state-title">No brief yet</h1>
                <p class="brief-state-desc">
                  Sleep Mode reviews recent concepts overnight and proposes links, summaries, and
                  cleanups. Every change lands here as a proposal — human-verified facts are never
                  overwritten automatically.
                </p>
              </div>
            </div>

            <div class="vault-cli-disclosure">
              <button
                type="button"
                class="vault-disclosure-trigger"
                aria-expanded={cliExpanded || !vaultAllowed}
                onClick={() => setCliExpanded((prev) => !prev)}
                data-testid="brief-cli-disclosure-toggle"
              >
                {cliExpanded || !vaultAllowed ? (
                  <IconChevronDown size={15} />
                ) : (
                  <IconChevronRight size={15} />
                )}
                <span>Prefer CLI / env vars? (loredesk sleep run)</span>
              </button>

              {(cliExpanded || !vaultAllowed) && (
                <div class="vault-cli-disclosure-body" data-testid="brief-cli-disclosure-body">
                  <p class="vault-field-hint">
                    Works offline with Ollama or hosted API keys via shell environment variables
                    (CLI env vars always take precedence over the local vault).
                  </p>
                  <div class="vault-code-row">
                    <pre class="code-pre">{cliExportCmd}</pre>
                    <button
                      type="button"
                      class="vault-copy-code-btn"
                      onClick={() => void handleCopy("step-1", cliExportCmd)}
                      data-testid="brief-copy-step-1"
                    >
                      {copiedKey === "step-1" ? "Copied" : "Copy"}
                    </button>
                  </div>
                  <div class="vault-code-row">
                    <pre class="code-pre">{SETUP_STEP_2_CMD}</pre>
                    <button
                      type="button"
                      class="vault-copy-code-btn"
                      onClick={() => void handleCopy("step-2", SETUP_STEP_2_CMD)}
                      data-testid="brief-copy-step-2"
                    >
                      {copiedKey === "step-2" ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
