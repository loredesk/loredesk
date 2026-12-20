import type { TargetedEvent } from "preact";
import { useState } from "preact/hooks";
import { IconLock, IconMoon, IconSun, LoredeskLogo } from "./Icons.js";

export interface TokenLoginScreenProps {
  deskName: string;
  modeLabel?: string;
  error?: string | null;
  submitting: boolean;
  isDark: boolean;
  onToggleTheme: () => void;
  onSubmit: (token: string) => void;
  onCancel?: () => void;
}

export function TokenLoginScreen({
  deskName,
  modeLabel = "token mode",
  error,
  submitting,
  isDark,
  onToggleTheme,
  onSubmit,
  onCancel,
}: TokenLoginScreenProps) {
  const [tokenInput, setTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayError = localError ?? error ?? null;

  const handleSubmit = (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setLocalError("Enter an actor token to continue.");
      return;
    }
    setLocalError(null);
    onSubmit(trimmed);
  };

  return (
    <div class="auth-gate">
      <div class="auth-card card">
        <div class="auth-card-header">
          <div class="auth-brand">
            <LoredeskLogo size={32} variant={isDark ? "indigo" : "ink"} />
            <div class="auth-brand-text">
              <span class="auth-desk-name">{deskName}</span>
              <span class="auth-desk-sub">
                <IconLock size={11} />
                <span>Loredesk · {modeLabel}</span>
              </span>
            </div>
          </div>

          <button
            type="button"
            class="sidebar-icon-btn"
            title={isDark ? "Light theme" : "Dark theme"}
            aria-label={isDark ? "Light theme" : "Dark theme"}
            onClick={onToggleTheme}
          >
            {isDark ? <IconSun /> : <IconMoon size={14} />}
          </button>
        </div>

        <div class="auth-copy">
          <h1 class="auth-title">Sign in with an actor token</h1>
          <p class="auth-desc">
            This desk requires Bearer token authentication. Issue an actor token on the desk host
            with either command:
          </p>
          <div class="auth-commands">
            <code class="auth-command-line">loredesk actor add &lt;id&gt; --print-token</code>
            <code class="auth-command-line">loredesk connect &lt;actor&gt; --url &lt;base&gt;</code>
          </div>
        </div>

        {displayError && (
          <div class="banner banner-error" role="alert">
            {displayError}
          </div>
        )}

        <form class="auth-form" onSubmit={handleSubmit}>
          <div class="field" style={{ marginBottom: 0 }}>
            <label for="loredesk-token-input">Actor token</label>
            <div class="auth-input-wrap">
              {showToken ? (
                <input
                  id="loredesk-token-input"
                  type="text"
                  class="input mono auth-token-input"
                  placeholder="ld_..."
                  autocomplete="off"
                  spellcheck={false}
                  value={tokenInput}
                  disabled={submitting}
                  onInput={(e) => {
                    setTokenInput(e.currentTarget.value);
                    if (localError) setLocalError(null);
                  }}
                />
              ) : (
                <input
                  id="loredesk-token-input"
                  type="password"
                  class="input mono auth-token-input"
                  placeholder="ld_..."
                  autocomplete="off"
                  spellcheck={false}
                  value={tokenInput}
                  disabled={submitting}
                  onInput={(e) => {
                    setTokenInput(e.currentTarget.value);
                    if (localError) setLocalError(null);
                  }}
                />
              )}
              <button
                type="button"
                class="btn btn-ghost btn-sm auth-reveal-btn"
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? "Hide token" : "Show token"}
                disabled={submitting}
              >
                {showToken ? "Hide" : "Show"}
              </button>
            </div>
          </div>

          <button type="submit" class="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? "Verifying token…" : "Continue"}
          </button>
          {onCancel && (
            <button
              type="button"
              class="btn btn-ghost btn-block"
              disabled={submitting}
              onClick={onCancel}
            >
              Back to read-only desk
            </button>
          )}
        </form>

        <p class="auth-footnote">
          Stored only in <span class="mono">sessionStorage</span> for this browser tab. Never saved
          to <span class="mono">localStorage</span> or added to the URL.
        </p>
      </div>
    </div>
  );
}
