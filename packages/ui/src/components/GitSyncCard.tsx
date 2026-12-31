import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { formatRelativeTimeLong } from "../lib/format.js";
import type { GitSyncConfigInput, GitSyncConfigSummary } from "../lib/types.js";
import { IconRefresh } from "./Icons.js";

export interface GitSyncCardProps {
  api: ApiClient;
  readOnly?: boolean;
}

function statusPillClass(summary: GitSyncConfigSummary | null): string {
  if (!summary?.enabled) return "update-pill update-pill-neutral";
  if (summary.last_sync_status === "error") return "update-pill update-pill-error";
  return "update-pill update-pill-ok";
}

function statusPillLabel(summary: GitSyncConfigSummary | null): string {
  if (!summary) return "Loading…";
  if (!summary.enabled) return "Disabled";
  if (summary.last_sync_status === "error") return "Sync error";
  return "Enabled";
}

export function GitSyncCard({ api, readOnly = false }: GitSyncCardProps) {
  const [config, setConfig] = useState<GitSyncConfigSummary | null>(null);
  const [loading, setLoading] = useState<boolean>(!readOnly);
  const [remoteUrl, setRemoteUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [subdir, setSubdir] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [includeDrafts, setIncludeDrafts] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hydrateFromSummary = useCallback((summary: GitSyncConfigSummary) => {
    setConfig(summary);
    setRemoteUrl(summary.remote_url);
    setBranch(summary.branch || "main");
    setSubdir(summary.subdir);
    setIncludeDrafts(summary.include_drafts);
    setEnabled(summary.enabled);
    setAuthToken("");
    setClearToken(false);
  }, []);

  useEffect(() => {
    if (readOnly || typeof api.getGitSync !== "function") {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void api
      .getGitSync()
      .then((summary) => {
        if (cancelled || !mountedRef.current) return;
        hydrateFromSummary(summary);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled || !mountedRef.current) return;
        setError(formatApiError(err));
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, hydrateFromSummary, readOnly]);

  const handleSave = useCallback(
    async (e: Event) => {
      e.preventDefault();
      if (readOnly || saving || typeof api.updateGitSync !== "function") return;
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const payload: GitSyncConfigInput = {
          enabled,
          remote_url: remoteUrl.trim(),
          branch: branch.trim() || "main",
          subdir: subdir.trim(),
          include_drafts: includeDrafts,
        };
        if (clearToken) {
          payload.clear_auth_token = true;
        } else if (authToken !== "") {
          payload.auth_token = authToken;
        }
        const updated = await api.updateGitSync(payload);
        if (!mountedRef.current) return;
        hydrateFromSummary(updated);
        setNotice("Git sync settings saved.");
      } catch (err: unknown) {
        if (!mountedRef.current) return;
        setError(formatApiError(err));
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [
      api,
      authToken,
      branch,
      clearToken,
      enabled,
      hydrateFromSummary,
      includeDrafts,
      readOnly,
      remoteUrl,
      saving,
      subdir,
    ],
  );

  const handleRunNow = useCallback(async () => {
    if (readOnly || running || typeof api.runGitSync !== "function") return;
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.runGitSync();
      if (!mountedRef.current) return;
      if (typeof api.getGitSync === "function") {
        try {
          const fresh = await api.getGitSync();
          if (mountedRef.current) hydrateFromSummary(fresh);
        } catch {
          // Non-fatal refresh error
        }
      }
      if (result.status === "noop") {
        setNotice(`Mirror already up to date (${result.files_exported} files).`);
      } else {
        const sha = result.commit_sha ? result.commit_sha.slice(0, 7) : "HEAD";
        setNotice(
          `Synced ${result.files_exported} files (${result.files_removed} removed) at ${sha}.`,
        );
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setError(formatApiError(err));
      if (typeof api.getGitSync === "function") {
        try {
          const fresh = await api.getGitSync();
          if (mountedRef.current) setConfig(fresh);
        } catch {
          // Ignore follow-up fetch error
        }
      }
    } finally {
      if (mountedRef.current) setRunning(false);
    }
  }, [api, hydrateFromSummary, readOnly, running]);

  const handleClearToken = () => {
    setAuthToken("");
    setClearToken(true);
  };

  const canRun = !readOnly && !running && !saving && (config?.remote_url ?? "").trim() !== "";

  return (
    <section
      class="update-card settings-gitsync-card"
      aria-label="Git Sync (OKF Mirror)"
      data-testid="settings-gitsync-card"
    >
      <div class="update-card-header">
        <div>
          <h2 class="update-card-title">Git Sync (OKF Mirror)</h2>
          <p class="update-card-desc">
            Automatically mirror your exported OKF bundle to a Git repository on publish.
          </p>
        </div>
        <span class={statusPillClass(config)} data-testid="gitsync-status-pill">
          {readOnly ? "Read-only" : statusPillLabel(config)}
        </span>
      </div>

      {readOnly ? (
        <p class="settings-export-readonly-note" data-testid="gitsync-readonly-note">
          Git sync configuration requires an unrestricted human administrator token.
        </p>
      ) : loading ? (
        <p class="settings-export-readonly-note">Loading Git sync settings…</p>
      ) : (
        <form class="gitsync-form" onSubmit={(e) => void handleSave(e)}>
          {config && (config.last_sync_at || config.last_commit_sha || config.last_error) && (
            <dl class="settings-kv-grid gitsync-status-grid" data-testid="gitsync-status-meta">
              {config.last_sync_status && (
                <>
                  <dt>Last sync</dt>
                  <dd>
                    <span class="mono">{config.last_sync_status}</span>
                    {config.last_sync_at ? ` · ${formatRelativeTimeLong(config.last_sync_at)}` : ""}
                  </dd>
                </>
              )}
              {config.last_commit_sha && (
                <>
                  <dt>Last commit</dt>
                  <dd class="mono" data-testid="gitsync-last-sha">
                    {config.last_commit_sha.slice(0, 12)}
                  </dd>
                </>
              )}
            </dl>
          )}

          {config?.last_error && !error && (
            <div class="settings-export-error" role="alert" data-testid="gitsync-last-error">
              {config.last_error}
            </div>
          )}

          <div class="gitsync-grid">
            <label class="vault-field full">
              <span class="vault-field-label">Remote URL</span>
              <input
                type="text"
                class="vault-input mono"
                data-testid="gitsync-remote-input"
                placeholder="https://github.com/org/knowledge-mirror.git"
                value={remoteUrl}
                onInput={(e) => setRemoteUrl((e.currentTarget as HTMLInputElement).value)}
              />
            </label>

            <label class="vault-field">
              <span class="vault-field-label">Branch</span>
              <input
                type="text"
                class="vault-input mono"
                data-testid="gitsync-branch-input"
                placeholder="main"
                value={branch}
                onInput={(e) => setBranch((e.currentTarget as HTMLInputElement).value)}
              />
            </label>

            <label class="vault-field">
              <span class="vault-field-label">Subdirectory (optional)</span>
              <input
                type="text"
                class="vault-input mono"
                data-testid="gitsync-subdir-input"
                placeholder="knowledge/okf"
                value={subdir}
                onInput={(e) => setSubdir((e.currentTarget as HTMLInputElement).value)}
              />
            </label>

            <div class="vault-field full">
              <label class="vault-field-label" for="gitsync-token-input">
                Auth token (HTTPS)
              </label>
              <div class="gitsync-token-row">
                <input
                  id="gitsync-token-input"
                  type="password"
                  autocomplete="new-password"
                  class="vault-input mono gitsync-token-input"
                  data-testid="gitsync-token-input"
                  placeholder={
                    config?.has_auth_token && !clearToken
                      ? "Token configured (leave blank to keep)"
                      : "ghp_… or personal access token"
                  }
                  value={authToken}
                  onInput={(e) => {
                    setAuthToken((e.currentTarget as HTMLInputElement).value);
                    setClearToken(false);
                  }}
                />
                {config?.has_auth_token && !clearToken && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-testid="gitsync-clear-token-btn"
                    onClick={handleClearToken}
                  >
                    Clear token
                  </button>
                )}
              </div>
              {clearToken && (
                <span class="vault-field-hint">
                  Stored auth token will be cleared when you save.
                </span>
              )}
            </div>
          </div>

          <div class="gitsync-toggles">
            <label class="gitsync-checkbox">
              <input
                type="checkbox"
                data-testid="gitsync-enabled-checkbox"
                checked={enabled}
                onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>Enable automatic mirror on publish</span>
            </label>

            <label class="gitsync-checkbox">
              <input
                type="checkbox"
                data-testid="gitsync-drafts-checkbox"
                checked={includeDrafts}
                onChange={(e) => setIncludeDrafts((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>Include draft concepts</span>
            </label>
          </div>

          {error && (
            <div class="settings-export-error" role="alert" data-testid="gitsync-error">
              {error}
            </div>
          )}

          {notice && !error && (
            <p
              class="settings-export-status"
              role="status"
              aria-live="polite"
              data-testid="gitsync-notice"
            >
              {notice}
            </p>
          )}

          <div class="gitsync-actions">
            <button
              type="submit"
              class="btn btn-primary"
              data-testid="gitsync-save-btn"
              disabled={saving || running}
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              class="btn"
              data-testid="gitsync-run-btn"
              disabled={!canRun}
              aria-busy={running}
              onClick={() => void handleRunNow()}
            >
              <IconRefresh size={13} />
              <span>{running ? "Syncing…" : "Sync now"}</span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
