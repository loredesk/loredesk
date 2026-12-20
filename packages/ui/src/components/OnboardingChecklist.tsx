import { useEffect, useRef, useState } from "preact/hooks";
import {
  copyTextToClipboard,
  IMPORT_COMMAND_VARIANTS,
  type ImportCommandVariantKey,
  type OnboardingViewState,
} from "../lib/onboarding.js";
import type { OrientGettingStarted } from "../lib/types.js";

export interface OnboardingChecklistProps {
  viewState: Exclude<OnboardingViewState, "ready">;
  gettingStarted: OrientGettingStarted;
  onDismiss: () => void;
  onNewConcept: () => void;
}

const CONNECT_COMMAND = "npx loredesk connect";

function CheckIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3.2 8.4L6.6 11.8L13 4.5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function OnboardingChecklist({
  viewState,
  gettingStarted,
  onDismiss,
  onNewConcept,
}: OnboardingChecklistProps) {
  const [importVariant, setImportVariant] = useState<ImportCommandVariantKey>("markdown");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async (key: string, command: string) => {
    await copyTextToClipboard(command);
    setCopiedKey(key);
    setCopyAnnouncement(`Copied ${command}`);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1600);
  };

  if (viewState === "partial_no_agents") {
    const docCount = gettingStarted.total_concepts;
    const isCopied = copiedKey === "banner-connect";
    return (
      <section
        class="onboarding-banner"
        aria-label="Connect an agent"
        data-testid="onboarding-banner"
      >
        <div class="onboarding-banner-main">
          <span class="status-metric">
            <span class="status-dot status-dot--ok" aria-hidden="true" />
            <strong class="mono">{docCount}</strong> {docCount === 1 ? "doc" : "docs"} ready ·{" "}
            <strong class="mono">0</strong> agents connected
          </span>
          <span class="onboarding-banner-prompt">Connect an agent:</span>
          <div class="banner-inline-cmd">
            <code class="cmd-code">{CONNECT_COMMAND}</code>
            <button
              type="button"
              class={`btn btn-sm cmd-copy-btn${isCopied ? " copied" : ""}`}
              onClick={() => void handleCopy("banner-connect", CONNECT_COMMAND)}
            >
              {isCopied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-icon onboarding-banner-dismiss"
          aria-label="Dismiss connect banner"
          onClick={onDismiss}
        >
          <CloseIcon />
        </button>
        <span class="sr-only" role="status" aria-live="polite">
          {copyAnnouncement}
        </span>
      </section>
    );
  }

  const isPartial = viewState === "partial_no_docs";
  const selectedImport =
    IMPORT_COMMAND_VARIANTS.find((v) => v.key === importVariant) ?? IMPORT_COMMAND_VARIANTS[0];
  const agentsCount = gettingStarted.connected_agents;
  const hasImportedDocs = gettingStarted.imported_docs > 0;
  const docsCount = hasImportedDocs ? gettingStarted.imported_docs : gettingStarted.total_concepts;
  const docsLabel = hasImportedDocs
    ? docsCount === 1
      ? "imported doc"
      : "imported docs"
    : docsCount === 1
      ? "doc"
      : "docs";
  const blockersCount = gettingStarted.open_blockers;
  const extraAgents = agentsCount - gettingStarted.connected_agent_ids.length;
  const agentListText =
    gettingStarted.connected_agent_ids.join(", ") +
    (extraAgents > 0 ? ` +${extraAgents} more` : "");

  const connectCopied = copiedKey === "step-connect";
  const importCopied = copiedKey === "step-import";

  return (
    <section class="onboarding-card" aria-label="Getting started" data-testid="onboarding-card">
      <div class="onboarding-header">
        <div>
          <h2 class="onboarding-title">Set up your desk</h2>
          <p class="onboarding-subtitle">
            Connect your AI agents and import existing docs — takes under a minute.
          </p>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          aria-label="Dismiss getting started checklist"
          onClick={onDismiss}
        >
          Dismiss
        </button>
      </div>

      <div class="onboarding-status-strip" role="status" aria-live="polite">
        <div class="status-metrics">
          <span class="status-metric">
            <span
              class={`status-dot ${agentsCount > 0 ? "status-dot--ok" : "status-dot--idle"}`}
              aria-hidden="true"
            />
            <strong class="mono">{agentsCount}</strong>{" "}
            {agentsCount === 1 ? "connected agent" : "connected agents"}
          </span>
          <span class="status-metric">
            <strong class="mono">{docsCount}</strong> {docsLabel}
          </span>
          <span class="status-metric">
            <strong class="mono">{blockersCount}</strong>{" "}
            {blockersCount === 1 ? "open blocker" : "open blockers"}
          </span>
        </div>
        <span class="live-note">Updates automatically</span>
      </div>

      <div class="onboarding-steps">
        {isPartial ? (
          <div class="onboarding-step onboarding-step--done">
            <div class="step-top">
              <span class="step-badge" aria-hidden="true">
                <CheckIcon />
              </span>
              <div class="step-heading-col">
                <span class="step-title">Local AI agents connected</span>
                {agentListText && <span class="step-done-agents mono">{agentListText}</span>}
              </div>
            </div>
          </div>
        ) : (
          <div class="onboarding-step onboarding-step--active">
            <div class="step-top">
              <span class="step-badge">1</span>
              <div class="step-heading-col">
                <span class="step-title">Connect local AI agents</span>
                <span class="step-desc">
                  Auto-detects Claude Code, Cursor, Codex, and Gemini CLI.
                </span>
              </div>
            </div>
            <div class="cmd-box">
              <code class="cmd-code">{CONNECT_COMMAND}</code>
              <button
                type="button"
                class={`btn btn-sm cmd-copy-btn${connectCopied ? " copied" : ""}`}
                onClick={() => void handleCopy("step-connect", CONNECT_COMMAND)}
              >
                {connectCopied ? "Copied" : "Copy"}
              </button>
            </div>
            <div class="step-subhint">
              Verify anytime with <span class="mono">loredesk connect --status</span>
            </div>
          </div>
        )}

        <div class={`onboarding-step${isPartial ? " onboarding-step--active" : ""}`}>
          <div class="step-top">
            <span class="step-badge">2</span>
            <div class="step-heading-col">
              <span class="step-title">Import existing docs or repo rules</span>
              <span class="step-desc">
                Bring in Markdown folders, CLAUDE.md / AGENTS.md, or GitHub issues.
              </span>
            </div>
          </div>
          <fieldset class="cmd-variants" aria-label="Import source">
            {IMPORT_COMMAND_VARIANTS.map((v) => (
              <button
                key={v.key}
                type="button"
                class="cmd-variant-btn"
                aria-pressed={importVariant === v.key}
                onClick={() => setImportVariant(v.key)}
              >
                {v.label}
              </button>
            ))}
          </fieldset>
          {selectedImport && (
            <div class="cmd-box">
              <code class="cmd-code">{selectedImport.command}</code>
              <button
                type="button"
                class={`btn btn-sm cmd-copy-btn${importCopied ? " copied" : ""}`}
                onClick={() => void handleCopy("step-import", selectedImport.command)}
              >
                {importCopied ? "Copied" : "Copy"}
              </button>
            </div>
          )}
        </div>
      </div>

      <div class="onboarding-footer">
        <div class="onboarding-footer-left">
          <span>Or start manually:</span>
          <button type="button" class="btn btn-sm" onClick={onNewConcept}>
            New concept
          </button>
        </div>
        <button type="button" class="link-btn" onClick={onDismiss}>
          {isPartial ? "Open Knowledge →" : "Skip to Knowledge →"}
        </button>
      </div>

      <span class="sr-only" role="status" aria-live="polite">
        {copyAnnouncement}
      </span>
    </section>
  );
}
