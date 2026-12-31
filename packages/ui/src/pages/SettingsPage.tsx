import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { GitSyncCard } from "../components/GitSyncCard.js";
import {
  IconArrowUp,
  IconCheck,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconRefresh,
} from "../components/Icons.js";
import { TopBar } from "../components/TopBar.js";
import { VaultCredentialsSection } from "../components/VaultCredentialsSection.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { formatExportError, triggerBlobDownload } from "../lib/export-bundle.js";
import { formatRelativeTimeLong } from "../lib/format.js";
import { navigateTo, type SettingsTab, settingsHref } from "../lib/router.js";
import type { AgentCoordinationResponse, InstallMethod, SystemUpdateInfo } from "../lib/types.js";

export const JUST_UPGRADED_STORAGE_KEY = "loredesk.justUpgraded";
export const DISMISSED_UPDATE_STORAGE_KEY = "loredesk.dismissedUpdateVersion";

const HEALTH_BACKOFF_MS = [1000, 1500, 2000, 3000] as const;
const RECONNECT_TIMEOUT_SECONDS = 60;

export interface SettingsPageProps {
  api: ApiClient;
  deskName?: string;
  authMode?: "local" | "token" | "public-read";
  actor?: string;
  serverVersion?: string;
  activeTab?: SettingsTab;
  readOnly?: boolean;
  canShowUpdateUI: boolean;
  updateInfo: SystemUpdateInfo | null;
  onUpdateInfoChange: (info: SystemUpdateInfo | null) => void;
  coordinationSnapshot?: AgentCoordinationResponse | null;
  justUpgradedVersion?: string | null;
  onDismissJustUpgraded?: () => void;
}

type UpgradePhase = "idle" | "installing" | "restarting" | "reconnecting";

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function manualMethodBadge(method: InstallMethod): string {
  switch (method) {
    case "npx":
      return "Running via npx";
    case "docker":
      return "Running in Docker";
    case "source":
      return "Running from source";
    case "pnpm-global":
      return "pnpm-global";
    case "npm-global":
      return "npm-global";
    case "managed":
      return "Managed";
  }
}

function manualMethodExplanation(method: InstallMethod): string {
  switch (method) {
    case "npx":
      return "In-place self-upgrade is disabled for ephemeral npx sessions. Run the command below to start the latest version.";
    case "docker":
      return "This instance runs inside a container. Pull the updated image and recreate the container.";
    case "source":
      return "This instance runs from a local Git checkout. Pull the latest changes and rebuild.";
    default:
      return "Run the command below to upgrade Loredesk manually.";
  }
}

function classifyErrorTitle(status: SystemUpdateInfo["status"], errorText: string): string {
  if (/EACCES|permission denied/i.test(errorText)) {
    return "Upgrade failed (EACCES)";
  }
  if (status === "failed") {
    return "Upgrade failed";
  }
  if (/offline|internet|reach|network|timeout|abort/i.test(errorText)) {
    return "Could not check for updates (Offline)";
  }
  return "Could not check for updates";
}

function CommandBlock({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(command);
      }
    } catch {
      // Fallback gracefully when clipboard permissions are unavailable
    }
    setCopied(true);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  return (
    <div class="update-cmd-block" data-testid="update-cmd-block">
      <code class="update-cmd-code">{command}</code>
      <button
        type="button"
        class="btn btn-sm update-copy-btn"
        onClick={() => void handleCopy()}
        aria-live="polite"
      >
        {copied ? (
          <>
            <IconCheck size={13} />
            <span>Copied ✓</span>
          </>
        ) : (
          <>
            <IconCopy size={13} />
            <span>Copy</span>
          </>
        )}
      </button>
    </div>
  );
}

export function SettingsPage({
  api,
  deskName = "Loredesk",
  authMode = "local",
  actor,
  serverVersion,
  activeTab = "general",
  readOnly = false,
  canShowUpdateUI,
  updateInfo,
  onUpdateInfoChange,
  coordinationSnapshot,
  justUpgradedVersion,
  onDismissJustUpgraded,
}: SettingsPageProps) {
  const [checking, setChecking] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [mcpCopied, setMcpCopied] = useState(false);
  const mcpCopyTimerRef = useRef<number | undefined>(undefined);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [upgradePhase, setUpgradePhase] = useState<UpgradePhase>(() => {
    if (updateInfo?.status === "upgrading") return "installing";
    if (updateInfo?.status === "restarting") return "restarting";
    return "idle";
  });
  const [targetVersion, setTargetVersion] = useState<string | null>(
    updateInfo?.latest_version ?? null,
  );
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [reconnectTimedOut, setReconnectTimedOut] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pollTimerRef = useRef<number | undefined>(undefined);
  const elapsedTimerRef = useRef<number | undefined>(undefined);

  const clearTimers = useCallback(() => {
    if (pollTimerRef.current !== undefined) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    if (elapsedTimerRef.current !== undefined) {
      window.clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimers();
      if (mcpCopyTimerRef.current !== undefined) {
        window.clearTimeout(mcpCopyTimerRef.current);
      }
    };
  }, [clearTimers]);

  // Sync external updateInfo status transitions when mounting mid-upgrade
  useEffect(() => {
    if (updateInfo?.latest_version && upgradePhase === "idle") {
      setTargetVersion(updateInfo.latest_version);
    }
  }, [updateInfo, upgradePhase]);

  const finishAndReload = useCallback(
    (versionToRecord: string) => {
      clearTimers();
      try {
        window.sessionStorage.setItem(JUST_UPGRADED_STORAGE_KEY, versionToRecord);
      } catch {
        // Ignore storage errors
      }
      window.location.reload();
    },
    [clearTimers],
  );

  const startHealthReconnectPoll = useCallback(
    (expectedVersion: string) => {
      if (!mountedRef.current) return;
      setUpgradePhase("reconnecting");
      let attempt = 0;

      const scheduleNext = () => {
        const delay = HEALTH_BACKOFF_MS[Math.min(attempt, HEALTH_BACKOFF_MS.length - 1)] ?? 3000;
        attempt += 1;
        pollTimerRef.current = window.setTimeout(() => {
          void (async () => {
            if (!mountedRef.current) return;
            try {
              const health = await api.health();
              if (!mountedRef.current) return;
              if (health.ok) {
                finishAndReload(health.version ?? expectedVersion);
                return;
              }
            } catch {
              // Expected while server is restarting
            }
            if (mountedRef.current) {
              scheduleNext();
            }
          })();
        }, delay);
      };

      scheduleNext();
    },
    [api, finishAndReload],
  );

  const startUpgradePolling = useCallback(
    (upgradingTo: string) => {
      clearTimers();
      setElapsedSeconds(0);
      setReconnectTimedOut(false);

      const startedAt = Date.now();
      elapsedTimerRef.current = window.setInterval(() => {
        if (!mountedRef.current) return;
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        setElapsedSeconds(elapsed);
        if (elapsed >= RECONNECT_TIMEOUT_SECONDS) {
          setReconnectTimedOut(true);
        }
      }, 1000);

      const pollInstallStatus = () => {
        pollTimerRef.current = window.setTimeout(() => {
          void (async () => {
            if (!mountedRef.current) return;
            try {
              const latest = await api.getSystemUpdate();
              if (!mountedRef.current) return;
              onUpdateInfoChange(latest);
              if (latest.status === "failed") {
                clearTimers();
                setUpgradePhase("idle");
                setLocalError(latest.error ?? "Upgrade failed.");
                return;
              }
              if (latest.status === "restarting") {
                setUpgradePhase("restarting");
                startHealthReconnectPoll(upgradingTo);
                return;
              }
              if (latest.status === "succeeded") {
                finishAndReload(upgradingTo);
                return;
              }
              pollInstallStatus();
            } catch {
              // Network drop during restart is expected — transition to reconnecting
              if (!mountedRef.current) return;
              setUpgradePhase("restarting");
              startHealthReconnectPoll(upgradingTo);
            }
          })();
        }, 1000);
      };

      pollInstallStatus();
    },
    [api, clearTimers, finishAndReload, onUpdateInfoChange, startHealthReconnectPoll],
  );

  const handleCheckForUpdates = useCallback(async () => {
    if (checking || upgradePhase !== "idle") return;
    setChecking(true);
    setLocalError(null);
    setConfirmOpen(false);
    try {
      const fresh = await api.getSystemUpdate({ force: true });
      if (!mountedRef.current) return;
      onUpdateInfoChange(fresh);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setLocalError(formatApiError(err));
    } finally {
      if (mountedRef.current) {
        setChecking(false);
      }
    }
  }, [api, checking, onUpdateInfoChange, upgradePhase]);

  const handleConfirmUpgrade = useCallback(async () => {
    if (upgradePhase !== "idle") return;
    const desiredVersion = updateInfo?.latest_version ?? undefined;
    setConfirmOpen(false);
    setLocalError(null);
    setUpgradePhase("installing");
    if (desiredVersion) {
      setTargetVersion(desiredVersion);
    }

    try {
      const res = await api.triggerSystemUpgrade(desiredVersion);
      if (!mountedRef.current) return;
      setTargetVersion(res.target_version);
      if (res.status === "restarting") {
        setUpgradePhase("restarting");
        setElapsedSeconds(0);
        setReconnectTimedOut(false);
        const startedAt = Date.now();
        elapsedTimerRef.current = window.setInterval(() => {
          if (!mountedRef.current) return;
          const elapsed = Math.floor((Date.now() - startedAt) / 1000);
          setElapsedSeconds(elapsed);
          if (elapsed >= RECONNECT_TIMEOUT_SECONDS) {
            setReconnectTimedOut(true);
          }
        }, 1000);
        startHealthReconnectPoll(res.target_version);
      } else {
        startUpgradePolling(res.target_version);
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      clearTimers();
      setUpgradePhase("idle");
      setLocalError(formatApiError(err));
      // Refresh status so server-populated EACCES fallback command is visible if present
      try {
        const refreshed = await api.getSystemUpdate();
        if (mountedRef.current) onUpdateInfoChange(refreshed);
      } catch {
        // Ignore follow-up fetch errors
      }
    }
  }, [
    api,
    clearTimers,
    onUpdateInfoChange,
    startHealthReconnectPoll,
    startUpgradePolling,
    updateInfo?.latest_version,
    upgradePhase,
  ]);

  const activeClaimsCount = coordinationSnapshot?.summary.claimed_tasks ?? 0;
  const activeAgentIds = (coordinationSnapshot?.agents ?? [])
    .filter((ag) => ag.claimed_tasks.length > 0)
    .map((ag) => ag.actor_id);

  const info = updateInfo;
  const effectiveError = localError ?? info?.error ?? null;
  const isUpgradingFlow = upgradePhase !== "idle";
  const isManualUpgrade = Boolean(info?.update_available && !info.can_self_upgrade);
  const isSelfUpgradeAvailable = Boolean(info?.update_available && info.can_self_upgrade);
  const hasErrorState = Boolean(!isUpgradingFlow && effectiveError !== null);
  const displayTarget = targetVersion ?? info?.latest_version ?? "";

  const activeBreadcrumbLabel =
    activeTab === "credentials" ? "Credentials / Vault" : "General & Updates";

  const resolvedVersion = (serverVersion ?? info?.current_version ?? "").replace(/^v/i, "");
  const displayActor =
    actor?.trim() || api.actor?.trim() || (readOnly ? "read-only" : "human:local");
  const mcpEndpoint =
    typeof window !== "undefined" ? `${window.location.origin}/mcp` : "http://127.0.0.1:4747/mcp";

  const handleCopyMcpEndpoint = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(mcpEndpoint);
      }
    } catch {
      // Ignore clipboard failures in restricted contexts
    }
    setMcpCopied(true);
    if (mcpCopyTimerRef.current !== undefined) {
      window.clearTimeout(mcpCopyTimerRef.current);
    }
    mcpCopyTimerRef.current = window.setTimeout(() => {
      setMcpCopied(false);
    }, 2000);
  };

  const handleExportDesk = useCallback(async () => {
    if (readOnly || exporting) return;
    setExporting(true);
    setExportError(null);
    setExportStatus(null);
    try {
      const { blob, filename } = await api.exportBundle();
      if (!mountedRef.current) return;
      triggerBlobDownload(blob, filename);
      setExportStatus(`Exported ${filename}`);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setExportStatus(null);
      setExportError(formatExportError(err));
    } finally {
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  }, [api, exporting, readOnly]);

  const handleSelectTab = (tab: SettingsTab) => {
    if (tab === activeTab) return;
    navigateTo(settingsHref(tab));
  };

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={[
          { label: deskName, href: "/" },
          { label: "Settings" },
          { label: activeBreadcrumbLabel },
        ]}
      />
      <div class="settings-page">
        <div class="settings-tabs-bar" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "general"}
            class={`settings-tab-btn${activeTab === "general" ? " active" : ""}`}
            onClick={() => handleSelectTab("general")}
            data-testid="settings-tab-general"
          >
            General &amp; Updates
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "credentials"}
            class={`settings-tab-btn${activeTab === "credentials" ? " active" : ""}`}
            onClick={() => handleSelectTab("credentials")}
            data-testid="settings-tab-credentials"
          >
            Credentials / Vault
          </button>
        </div>

        {activeTab === "credentials" ? (
          <VaultCredentialsSection api={api} readOnly={readOnly} />
        ) : (
          <>
            <section class="update-card" data-testid="settings-workspace-card">
              <div class="update-card-header">
                <div>
                  <h1 class="update-card-title">Workspace</h1>
                  <p class="update-card-desc">
                    Local Loredesk instance details and MCP connection endpoint.
                  </p>
                </div>
                <span class="update-pill update-pill-neutral">{authMode}</span>
              </div>

              <dl class="settings-kv-grid">
                <dt>Desk name</dt>
                <dd>{deskName}</dd>

                <dt>Version</dt>
                <dd class="mono">{resolvedVersion ? `v${resolvedVersion}` : "—"}</dd>

                <dt>Auth mode</dt>
                <dd class="mono">{authMode}</dd>

                <dt>Acting as</dt>
                <dd class="mono">{displayActor}</dd>

                <dt>MCP endpoint</dt>
                <dd class="settings-kv-copy-row">
                  <code class="mono settings-mcp-code" data-testid="settings-mcp-endpoint">
                    {mcpEndpoint}
                  </code>
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-testid="settings-copy-mcp-btn"
                    onClick={() => void handleCopyMcpEndpoint()}
                    aria-live="polite"
                  >
                    {mcpCopied ? (
                      <>
                        <IconCheck size={13} />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <IconCopy size={13} />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </dd>
              </dl>
            </section>

            <section
              class="update-card settings-export-card"
              aria-label="Backup & export"
              data-testid="settings-export-card"
            >
              <div class="settings-export-row">
                <div class="settings-export-copy">
                  <h2 class="update-card-title">Export desk</h2>
                  <p class="update-card-desc">
                    Download the whole desk — knowledge, projects and tasks — as an OKF .tar.gz
                    archive for backup or migration.
                  </p>
                </div>
                <div class="settings-export-action">
                  <button
                    type="button"
                    class="btn settings-export-btn"
                    data-testid="settings-export-btn"
                    disabled={readOnly || exporting}
                    aria-busy={exporting}
                    onClick={() => void handleExportDesk()}
                  >
                    <IconDownload size={14} />
                    <span>{exporting ? "Exporting…" : "Export .tar.gz"}</span>
                  </button>
                </div>
              </div>

              {readOnly && (
                <p
                  class="settings-export-readonly-note"
                  data-testid="settings-export-readonly-note"
                >
                  Export requires a signed-in actor. Sign in with a token to download a desk
                  archive.
                </p>
              )}

              {exportError && (
                <div class="settings-export-error" role="alert" data-testid="settings-export-error">
                  {exportError}
                </div>
              )}

              {exportStatus && !exportError && (
                <p
                  class="settings-export-status"
                  role="status"
                  aria-live="polite"
                  data-testid="settings-export-status"
                >
                  {exportStatus}
                </p>
              )}
            </section>

            <GitSyncCard api={api} readOnly={readOnly} />

            {!canShowUpdateUI ? (
              <section class="update-card" data-testid="settings-restricted">
                <div class="update-card-header">
                  <div>
                    <h2 class="update-card-title">Updates</h2>
                    <p class="update-card-desc">
                      Local server update management is only available to local administrators.
                    </p>
                  </div>
                </div>
              </section>
            ) : (
              <>
                {justUpgradedVersion && (
                  <div
                    class="update-success-banner"
                    role="status"
                    data-testid="update-success-banner"
                  >
                    <span>
                      Updated to <strong class="mono">v{justUpgradedVersion}</strong>
                      {" · "}
                      <a
                        href={`https://github.com/loredesk/loredesk/releases/tag/v${justUpgradedVersion}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="update-banner-link"
                      >
                        Release notes ↗
                      </a>
                    </span>
                    {onDismissJustUpgraded && (
                      <button type="button" class="btn btn-sm" onClick={onDismissJustUpgraded}>
                        Dismiss
                      </button>
                    )}
                  </div>
                )}

                <section class="update-card" data-testid="update-card">
                  {isUpgradingFlow ? (
                    <>
                      <div class="update-card-header">
                        <div>
                          <h1 class="update-card-title">
                            Upgrading to {displayTarget ? `v${displayTarget}` : "latest"}
                          </h1>
                          <p class="update-card-desc">
                            Do not close your terminal while the local server restarts.
                          </p>
                        </div>
                        <span class="update-pill update-pill-info" data-testid="update-status-pill">
                          {upgradePhase === "installing"
                            ? "Installing…"
                            : upgradePhase === "restarting"
                              ? "Restarting…"
                              : "Reconnecting…"}
                        </span>
                      </div>

                      <div
                        class="update-steps"
                        role="status"
                        aria-live="polite"
                        data-testid="update-steps"
                      >
                        <div
                          class={`update-step-item ${
                            upgradePhase === "installing" ? "step-active" : "step-done"
                          }`}
                        >
                          <div class="update-step-left">
                            <span class="update-step-icon" aria-hidden="true">
                              {upgradePhase === "installing" ? "•" : "✓"}
                            </span>
                            <span class="update-step-label">
                              Installing{" "}
                              <span class="mono">loredesk@{displayTarget || "latest"}</span>
                            </span>
                          </div>
                          <span class="update-step-meta mono">
                            {upgradePhase === "installing" ? "In progress" : "Done"}
                          </span>
                        </div>

                        <div
                          class={`update-step-item ${
                            upgradePhase === "installing"
                              ? "step-pending"
                              : upgradePhase === "restarting"
                                ? "step-active"
                                : "step-done"
                          }`}
                        >
                          <div class="update-step-left">
                            <span class="update-step-icon" aria-hidden="true">
                              {upgradePhase === "reconnecting"
                                ? "✓"
                                : upgradePhase === "restarting"
                                  ? "•"
                                  : "2"}
                            </span>
                            <span class="update-step-label">Restarting local server</span>
                          </div>
                          <span class="update-step-meta mono">
                            {upgradePhase === "reconnecting"
                              ? "Done"
                              : upgradePhase === "restarting"
                                ? "In progress"
                                : "Pending"}
                          </span>
                        </div>

                        <div
                          class={`update-step-item ${
                            upgradePhase === "reconnecting" ? "step-active" : "step-pending"
                          }`}
                        >
                          <div class="update-step-left">
                            <span class="update-step-icon" aria-hidden="true">
                              {upgradePhase === "reconnecting" ? "•" : "3"}
                            </span>
                            <span class="update-step-label">Waiting for server to come back…</span>
                          </div>
                          <span class="update-step-meta mono" data-testid="update-elapsed">
                            Elapsed: {formatElapsed(elapsedSeconds)}
                          </span>
                        </div>
                      </div>

                      {reconnectTimedOut && (
                        <div
                          class="update-confirm-bar"
                          role="status"
                          data-testid="update-timeout-box"
                        >
                          <p class="update-confirm-title">Still waiting for the local server…</p>
                          <p class="update-confirm-body">
                            The restart is taking longer than expected. Check your terminal logs for
                            any messages, or reload this page once Loredesk is listening again.
                          </p>
                          <div class="update-confirm-actions">
                            <button
                              type="button"
                              class="btn btn-primary"
                              onClick={() => window.location.reload()}
                            >
                              Reload manually
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div class="update-card-header">
                        <div>
                          <h1 class="update-card-title">Version &amp; Updates</h1>
                          <p class="update-card-desc">
                            Local Loredesk server &amp; Web UI version management.
                          </p>
                        </div>

                        {hasErrorState ? (
                          <span
                            class="update-pill update-pill-error"
                            data-testid="update-status-pill"
                          >
                            {info?.status === "failed" ? "Upgrade failed" : "Check failed"}
                          </span>
                        ) : isManualUpgrade && info ? (
                          <span
                            class="update-pill update-pill-neutral"
                            data-testid="update-status-pill"
                          >
                            {manualMethodBadge(info.install_method)}
                          </span>
                        ) : isSelfUpgradeAvailable ? (
                          <span
                            class="update-pill update-pill-accent"
                            data-testid="update-status-pill"
                          >
                            Update available
                          </span>
                        ) : (
                          <span
                            class="update-pill update-pill-success"
                            data-testid="update-status-pill"
                          >
                            Up to date
                          </span>
                        )}
                      </div>

                      {info && (
                        <div class="update-version-row">
                          <span class="update-ver-chip mono" data-testid="update-current-version">
                            v{info.current_version}
                          </span>
                          {info.update_available && info.latest_version && (
                            <>
                              <span class="update-ver-arrow" aria-hidden="true">
                                →
                              </span>
                              <span
                                class="update-ver-chip update-ver-chip-new mono"
                                data-testid="update-latest-version"
                              >
                                v{info.latest_version}
                              </span>
                            </>
                          )}
                          {info.update_available && info.release_url && (
                            <a
                              href={info.release_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              class="update-release-link"
                            >
                              <span>Release notes</span>
                              <IconExternalLink size={12} />
                            </a>
                          )}
                        </div>
                      )}

                      {info && (
                        <div class="update-meta-row">
                          <span>
                            Install method:{" "}
                            <strong class="mono update-meta-strong">{info.install_method}</strong>
                          </span>
                          {info.checked_at && (
                            <>
                              <span class="update-meta-sep" aria-hidden="true">
                                ·
                              </span>
                              <span>Last checked {formatRelativeTimeLong(info.checked_at)}</span>
                            </>
                          )}
                        </div>
                      )}

                      {hasErrorState && effectiveError && (
                        <div class="update-error-box" role="alert" data-testid="update-error-box">
                          <div class="update-error-title">
                            {classifyErrorTitle(info?.status ?? "idle", effectiveError)}
                          </div>
                          <div class="update-error-detail">{effectiveError}</div>
                        </div>
                      )}

                      {isManualUpgrade && info && (
                        <p class="update-manual-note">
                          {manualMethodExplanation(info.install_method)}
                        </p>
                      )}

                      {(isManualUpgrade || hasErrorState) && info?.recommended_command && (
                        <CommandBlock command={info.recommended_command} />
                      )}

                      <div class="update-actions">
                        {hasErrorState ? (
                          <>
                            <button
                              type="button"
                              class="btn btn-primary"
                              disabled={checking}
                              onClick={() => {
                                if (info?.status === "failed" && info.can_self_upgrade) {
                                  void handleConfirmUpgrade();
                                } else {
                                  void handleCheckForUpdates();
                                }
                              }}
                            >
                              <IconRefresh size={14} />
                              <span>{info?.status === "failed" ? "Retry upgrade" : "Retry"}</span>
                            </button>
                            {info?.status === "failed" && (
                              <button
                                type="button"
                                class="btn"
                                disabled={checking}
                                onClick={() => void handleCheckForUpdates()}
                              >
                                <span>{checking ? "Checking…" : "Check for updates"}</span>
                              </button>
                            )}
                          </>
                        ) : isSelfUpgradeAvailable ? (
                          <>
                            <button
                              type="button"
                              class="btn btn-primary"
                              data-testid="upgrade-restart-btn"
                              onClick={() => setConfirmOpen((prev) => !prev)}
                            >
                              <IconArrowUp size={14} />
                              <span>Upgrade &amp; restart</span>
                            </button>
                            <button
                              type="button"
                              class="btn"
                              disabled={checking}
                              onClick={() => void handleCheckForUpdates()}
                            >
                              <IconRefresh size={14} />
                              <span>{checking ? "Checking…" : "Check for updates"}</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            class="btn"
                            disabled={checking}
                            data-testid="check-updates-btn"
                            onClick={() => void handleCheckForUpdates()}
                          >
                            <IconRefresh size={14} />
                            <span>{checking ? "Checking…" : "Check for updates"}</span>
                          </button>
                        )}
                      </div>

                      {confirmOpen && isSelfUpgradeAvailable && info?.latest_version && (
                        <section
                          class="update-confirm-bar"
                          aria-label="Confirm upgrade and restart"
                          data-testid="update-confirm-bar"
                        >
                          <p class="update-confirm-title">Restart local Loredesk server?</p>
                          <p class="update-confirm-body">
                            Loredesk will install{" "}
                            <span class="mono">loredesk@{info.latest_version}</span> via{" "}
                            <span class="mono">{info.install_method}</span> and restart locally
                            (~5–15s). This page will reconnect automatically.
                          </p>
                          {activeClaimsCount > 0 && (
                            <div
                              class="update-confirm-agents"
                              data-testid="update-active-claims-warning"
                            >
                              <span class="agent-dot agent-dot-blocked" aria-hidden="true" />
                              <span>
                                {activeClaimsCount} active agent{" "}
                                {activeClaimsCount === 1 ? "claim" : "claims"} in progress
                                {activeAgentIds.length > 0 ? ` (${activeAgentIds.join(", ")})` : ""}{" "}
                                — agents will resume once the server is back.
                              </span>
                            </div>
                          )}
                          <div class="update-confirm-actions">
                            <button
                              type="button"
                              class="btn btn-primary"
                              data-testid="confirm-upgrade-btn"
                              onClick={() => void handleConfirmUpgrade()}
                            >
                              Confirm upgrade &amp; restart
                            </button>
                            <button
                              type="button"
                              class="btn"
                              data-testid="cancel-upgrade-btn"
                              onClick={() => setConfirmOpen(false)}
                            >
                              Cancel
                            </button>
                          </div>
                        </section>
                      )}
                    </>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
