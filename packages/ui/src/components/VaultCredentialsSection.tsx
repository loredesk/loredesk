import { useCallback, useEffect, useId, useState } from "preact/hooks";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import { formatRelativeTimeLong } from "../lib/format.js";
import type {
  SleepTestResponse,
  VaultCredentialsResponse,
  VaultEmbeddingsApiCredential,
  VaultPutEmbeddingsApiInput,
  VaultPutWebhookInput,
  VaultSleepLlmCredential,
  VaultStatus,
  VaultWebhookMetadata,
  VaultWebhooksCredential,
  WebhookTestResponse,
} from "../lib/types.js";
import {
  DEFAULT_WEBHOOK_EVENT_OPTIONS,
  findEmbeddingsCredential,
  findSleepLlmCredential,
  findWebhooksCredential,
  formatAutoSleepLabel,
  formatEnvOverrideBanner,
  formatEnvOverridePill,
  formatProviderDisplayName,
  formatSleepVaultPill,
  formatWebhookChannelLabel,
  parseWebhookEventsInput,
  vaultBackendPillVariant,
  vaultBackendShortName,
} from "../lib/vault.js";
import { IconBolt, IconEye, IconEyeOff, IconLock } from "./Icons.js";
import { SleepLlmForm } from "./SleepLlmForm.js";
import { TurningPages } from "./TurningPages.js";

export interface VaultCredentialsSectionProps {
  api: ApiClient;
  readOnly?: boolean;
}

export function VaultCredentialsSection({ api, readOnly = false }: VaultCredentialsSectionProps) {
  const formId = useId();
  const [loading, setLoading] = useState(!readOnly);
  const [restricted, setRestricted] = useState(readOnly);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [credentials, setCredentials] = useState<VaultCredentialsResponse | null>(null);

  // Sleep Mode LLM slot state
  const [sleepPanelOpen, setSleepPanelOpen] = useState(false);
  const [sleepConfirmRemove, setSleepConfirmRemove] = useState(false);
  const [sleepTesting, setSleepTesting] = useState(false);
  const [sleepRemoving, setSleepRemoving] = useState(false);
  const [sleepTestResult, setSleepTestResult] = useState<SleepTestResponse | null>(null);
  const [sleepRowError, setSleepRowError] = useState<string | null>(null);

  // Embeddings API slot state
  const [embPanelOpen, setEmbPanelOpen] = useState(false);
  const [embConfirmRemove, setEmbConfirmRemove] = useState(false);
  const [embProvider, setEmbProvider] = useState("openai");
  const [embBaseUrl, setEmbBaseUrl] = useState("https://api.openai.com/v1");
  const [embModel, setEmbModel] = useState("text-embedding-3-small");
  const [embSecret, setEmbSecret] = useState("");
  const [embShowSecret, setEmbShowSecret] = useState(false);
  const [embSaving, setEmbSaving] = useState(false);
  const [embTesting, setEmbTesting] = useState(false);
  const [embRemoving, setEmbRemoving] = useState(false);
  const [embTestResult, setEmbTestResult] = useState<SleepTestResponse | null>(null);
  const [embError, setEmbError] = useState<string | null>(null);

  // Webhooks slot state
  const [webhookAddOpen, setWebhookAddOpen] = useState(false);
  const [webhookEditingId, setWebhookEditingId] = useState<string | null>(null);
  const [webhookConfirmRemoveId, setWebhookConfirmRemoveId] = useState<string | null>(null);
  const [webhookLabel, setWebhookLabel] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookShowUrl, setWebhookShowUrl] = useState(false);
  const [webhookEventsText, setWebhookEventsText] = useState(
    DEFAULT_WEBHOOK_EVENT_OPTIONS.join(", "),
  );
  const [webhookSaving, setWebhookSaving] = useState(false);
  const [webhookRemovingId, setWebhookRemovingId] = useState<string | null>(null);
  const [webhookTestingId, setWebhookTestingId] = useState<string | null>(null);
  const [webhookTestResults, setWebhookTestResults] = useState<Record<string, WebhookTestResponse>>(
    {},
  );
  const [webhookError, setWebhookError] = useState<string | null>(null);

  const loadVault = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (readOnly) {
        setRestricted(true);
        setLoading(false);
        return;
      }
      if (!opts.silent) setLoading(true);
      setLoadError(null);
      try {
        const [status, list] = await Promise.all([api.getVaultStatus(), api.getVaultCredentials()]);
        setVaultStatus(status);
        setCredentials(list);
        setRestricted(false);
      } catch (err: unknown) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setRestricted(true);
          setVaultStatus(null);
          setCredentials(null);
          return;
        }
        setLoadError(formatApiError(err, { fallback: "Could not load local vault status." }));
      } finally {
        if (!opts.silent) setLoading(false);
      }
    },
    [api, readOnly],
  );

  useEffect(() => {
    void loadVault();
  }, [loadVault]);

  const sleepCred: VaultSleepLlmCredential | null = findSleepLlmCredential(credentials);
  const embCred: VaultEmbeddingsApiCredential | null = findEmbeddingsCredential(credentials);
  const webhooksCred: VaultWebhooksCredential | null = findWebhooksCredential(credentials);
  const webhookItems: VaultWebhookMetadata[] = webhooksCred?.items ?? [];

  const handleSleepTest = async () => {
    if (sleepTesting) return;
    setSleepTesting(true);
    setSleepRowError(null);
    setSleepTestResult(null);
    try {
      const res = await api.testSleepConnection({ use_saved_secret: true });
      setSleepTestResult(res);
    } catch (err: unknown) {
      setSleepTestResult({
        ok: false,
        error: formatApiError(err, { fallback: "Connection test failed." }),
      });
    } finally {
      setSleepTesting(false);
    }
  };

  const handleSleepRemove = async () => {
    if (sleepRemoving) return;
    setSleepRemoving(true);
    setSleepRowError(null);
    try {
      await api.deleteVaultCredential("sleep_llm");
      setSleepConfirmRemove(false);
      setSleepPanelOpen(false);
      setSleepTestResult(null);
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setSleepRowError(formatApiError(err, { fallback: "Could not remove Sleep Mode LLM." }));
    } finally {
      setSleepRemoving(false);
    }
  };

  const openEmbeddingsForm = () => {
    setEmbProvider(embCred?.provider ?? "openai");
    setEmbBaseUrl(embCred?.base_url ?? "https://api.openai.com/v1");
    setEmbModel(embCred?.model ?? "text-embedding-3-small");
    setEmbSecret("");
    setEmbShowSecret(false);
    setEmbError(null);
    setEmbConfirmRemove(false);
    setEmbPanelOpen(true);
  };

  const handleEmbeddingsSave = async () => {
    if (embSaving) return;
    const provider = embProvider.trim();
    const model = embModel.trim();
    const baseUrl = embBaseUrl.trim();
    const secret = embSecret.trim();
    if (!provider) {
      setEmbError("Provider is required.");
      return;
    }
    if (!model) {
      setEmbError("Model is required.");
      return;
    }
    const requiresKey = provider.toLowerCase() !== "ollama";
    const hasSavedKey = Boolean(embCred?.stored_in_vault && embCred.masked_hint);
    if (requiresKey && secret === "" && !hasSavedKey) {
      setEmbError("API key is required for this embeddings provider.");
      return;
    }
    setEmbSaving(true);
    setEmbError(null);
    try {
      const payload: VaultPutEmbeddingsApiInput = {
        provider,
        ...(baseUrl ? { base_url: baseUrl } : {}),
        model,
        ...(secret !== ""
          ? { secret, keep_existing_secret: false }
          : hasSavedKey
            ? { keep_existing_secret: true }
            : { keep_existing_secret: false }),
      };
      await api.putVaultCredential("embeddings_api", payload);
      setEmbSecret("");
      setEmbShowSecret(false);
      setEmbPanelOpen(false);
      setEmbTestResult(null);
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setEmbError(formatApiError(err, { fallback: "Failed to save embeddings credential." }));
    } finally {
      setEmbSaving(false);
    }
  };

  const handleEmbeddingsTest = async () => {
    if (embTesting) return;
    setEmbTesting(true);
    setEmbError(null);
    setEmbTestResult(null);
    try {
      const res = await api.testEmbeddingsCredential({ use_saved_secret: true });
      setEmbTestResult(res);
    } catch (err: unknown) {
      setEmbTestResult({
        ok: false,
        error: formatApiError(err, { fallback: "Embeddings connection test failed." }),
      });
    } finally {
      setEmbTesting(false);
    }
  };

  const handleEmbeddingsRemove = async () => {
    if (embRemoving) return;
    setEmbRemoving(true);
    setEmbError(null);
    try {
      await api.deleteVaultCredential("embeddings_api");
      setEmbConfirmRemove(false);
      setEmbPanelOpen(false);
      setEmbTestResult(null);
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setEmbError(formatApiError(err, { fallback: "Failed to remove embeddings credential." }));
    } finally {
      setEmbRemoving(false);
    }
  };

  const openAddWebhookForm = () => {
    setWebhookEditingId(null);
    setWebhookConfirmRemoveId(null);
    setWebhookLabel("");
    setWebhookUrl("");
    setWebhookShowUrl(false);
    setWebhookEventsText(DEFAULT_WEBHOOK_EVENT_OPTIONS.join(", "));
    setWebhookError(null);
    setWebhookAddOpen(true);
  };

  const openEditWebhookForm = (item: VaultWebhookMetadata) => {
    setWebhookAddOpen(false);
    setWebhookConfirmRemoveId(null);
    setWebhookEditingId(item.id);
    setWebhookLabel(item.label);
    setWebhookUrl("");
    setWebhookShowUrl(false);
    setWebhookEventsText(
      item.events.length > 0 ? item.events.join(", ") : DEFAULT_WEBHOOK_EVENT_OPTIONS.join(", "),
    );
    setWebhookError(null);
  };

  const handleWebhookSave = async (editingItem: VaultWebhookMetadata | null) => {
    if (webhookSaving) return;
    const label = webhookLabel.trim();
    const url = webhookUrl.trim();
    if (!label) {
      setWebhookError("Channel label is required.");
      return;
    }
    if (!editingItem && !url) {
      setWebhookError("Target webhook URL is required.");
      return;
    }
    setWebhookSaving(true);
    setWebhookError(null);
    try {
      const events = parseWebhookEventsInput(webhookEventsText);
      const payload: VaultPutWebhookInput = {
        ...(editingItem ? { id: editingItem.id } : {}),
        label,
        ...(url !== ""
          ? { url, keep_existing_url: false }
          : editingItem
            ? { keep_existing_url: true }
            : {}),
        events,
      };
      await api.putVaultCredential("webhook", payload);
      setWebhookUrl("");
      setWebhookShowUrl(false);
      setWebhookAddOpen(false);
      setWebhookEditingId(null);
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setWebhookError(formatApiError(err, { fallback: "Failed to save webhook." }));
    } finally {
      setWebhookSaving(false);
    }
  };

  const handleWebhookTest = async (id: string) => {
    if (webhookTestingId !== null) return;
    setWebhookTestingId(id);
    setWebhookError(null);
    try {
      const res = await api.testWebhookCredential(id);
      setWebhookTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (err: unknown) {
      setWebhookTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          id,
          masked_url: "",
          error: formatApiError(err, { fallback: "Webhook delivery test failed." }),
        },
      }));
    } finally {
      setWebhookTestingId(null);
    }
  };

  const handleWebhookRemove = async (id: string) => {
    if (webhookRemovingId !== null) return;
    setWebhookRemovingId(id);
    setWebhookError(null);
    try {
      await api.deleteVaultWebhook(id);
      setWebhookConfirmRemoveId(null);
      if (webhookEditingId === id) setWebhookEditingId(null);
      setWebhookTestResults((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setWebhookError(formatApiError(err, { fallback: "Failed to remove webhook." }));
    } finally {
      setWebhookRemovingId(null);
    }
  };

  if (restricted) {
    return (
      <section class="update-card" data-testid="vault-restricted">
        <div class="update-card-header">
          <div>
            <h1 class="update-card-title">Encrypted Local Vault</h1>
            <p class="update-card-desc">
              Local vault credentials are only accessible to local human administrators.
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (loading && !vaultStatus) {
    return <TurningPages label="Loading Encrypted Local Vault..." />;
  }

  const backendVariant = vaultStatus ? vaultBackendPillVariant(vaultStatus.backend) : "neutral";
  const backendShort = vaultBackendShortName(vaultStatus);

  return (
    <div class="vault-settings-stack" data-testid="vault-credentials-panel">
      {loadError && (
        <div class="vault-inline-banner error" role="alert" data-testid="vault-load-error">
          <span>{loadError}</span>
          <button type="button" class="btn btn-sm" onClick={() => void loadVault()}>
            Retry
          </button>
        </div>
      )}

      {vaultStatus && (
        <section
          class="vault-status-strip"
          aria-label="Encrypted Local Vault status"
          data-testid="vault-status-strip"
        >
          <div class="vault-status-strip-top">
            <div>
              <h1 class="vault-strip-title">Encrypted Local Vault</h1>
              <p class="vault-strip-desc">
                Local-first credential store encrypted with Node <span class="mono">crypto</span>{" "}
                (AES-256-GCM).
              </p>
            </div>
            <span class="vault-pill vault-pill-success" data-testid="vault-active-badge">
              <span class="vault-dot vault-dot-ok" aria-hidden="true" />
              <span>Active · AES-256-GCM</span>
            </span>
          </div>

          <div class="vault-status-strip-meta">
            <div class="vault-meta-line">
              <span>Master key backend:</span>
              <span
                class={`vault-pill vault-pill-${backendVariant}`}
                data-testid="vault-backend-pill"
              >
                <span>{vaultStatus.backend_label}</span>
              </span>
            </div>
            <div class="vault-meta-line">
              <span>Vault file:</span>
              <strong class="mono vault-meta-strong" data-testid="vault-file-hint">
                {vaultStatus.vault_path_hint} ({vaultStatus.vault_permissions})
              </strong>
            </div>
          </div>

          {vaultStatus.backend === "keyfile-0600" && (
            <p class="vault-field-hint" data-testid="vault-keyfile-hint">
              OS keychain unavailable — using owner-only 0600 keyfile.
            </p>
          )}

          <div class="vault-guarantees" data-testid="vault-guarantees">
            <span class="vault-guarantee-item">
              ✓ Stored outside <span class="mono">lore.db</span>
            </span>
            <span class="vault-guarantee-item">
              ✓ Excluded from <span class="mono">loredesk clone</span> &amp; exports
            </span>
            <span class="vault-guarantee-item">
              ✓ Never returned to browser (write-only, masked last-4 only)
            </span>
          </div>
        </section>
      )}

      <section class="cred-list" aria-label="Stored credentials" data-testid="cred-list">
        {/* Slot 1: Sleep Mode LLM */}
        <article class="cred-row" data-testid="cred-row-sleep">
          <div class="cred-row-top">
            <div class="cred-info">
              <div class="cred-title-line">
                <h2 class="cred-title">Sleep Mode LLM</h2>
                {sleepCred?.configured ? (
                  <span class="mono cred-subtitle">
                    {formatProviderDisplayName(sleepCred.provider)}
                    {sleepCred.model ? ` · ${sleepCred.model}` : ""}
                    {sleepCred.auto_sleep_interval
                      ? ` · Auto-sleep: ${formatAutoSleepLabel(sleepCred.auto_sleep_interval)}`
                      : ""}
                  </span>
                ) : (
                  <span class="vault-pill vault-pill-neutral">Not configured</span>
                )}
              </div>
              <p class="cred-desc">
                Local or hosted LLM used for overnight concept synthesis &amp; Morning brief
                proposals.
              </p>
              {(sleepCred?.stored_in_vault ||
                sleepCred?.env_override.active ||
                sleepCred?.updated_at) && (
                <div class="cred-badges">
                  {sleepCred.stored_in_vault && (
                    <span class="vault-pill vault-pill-success">
                      <IconLock size={12} />
                      <span>{formatSleepVaultPill(sleepCred, vaultStatus)}</span>
                    </span>
                  )}
                  {sleepCred.env_override.active && (
                    <span class="vault-pill vault-pill-warn" data-testid="cred-sleep-env-pill">
                      <IconBolt size={12} />
                      <span>{formatEnvOverridePill(sleepCred.env_override.vars)}</span>
                    </span>
                  )}
                  {sleepCred.updated_at && (
                    <span class="cred-updated-at">
                      Updated {formatRelativeTimeLong(sleepCred.updated_at)}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div class="cred-actions">
              {sleepCred?.configured ? (
                <>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={sleepTesting}
                    onClick={() => void handleSleepTest()}
                    data-testid="cred-sleep-test-btn"
                  >
                    {sleepTesting ? "Testing…" : "Test"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-expanded={sleepPanelOpen}
                    onClick={() => {
                      setSleepConfirmRemove(false);
                      setSleepPanelOpen((prev) => !prev);
                    }}
                    data-testid="cred-sleep-replace-btn"
                  >
                    {sleepPanelOpen ? "Close" : "Replace"}
                  </button>
                  {sleepCred.stored_in_vault && (
                    <button
                      type="button"
                      class="btn btn-sm vault-btn-danger"
                      onClick={() => {
                        setSleepPanelOpen(false);
                        setSleepConfirmRemove((prev) => !prev);
                      }}
                      data-testid="cred-sleep-remove-btn"
                    >
                      Remove
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  class="btn btn-sm"
                  aria-expanded={sleepPanelOpen}
                  onClick={() => setSleepPanelOpen((prev) => !prev)}
                  data-testid="cred-sleep-configure-btn"
                >
                  {sleepPanelOpen ? "Cancel" : "+ Configure"}
                </button>
              )}
            </div>
          </div>

          {sleepCred?.env_override.active && (
            <div class="vault-inline-banner warn">
              <span>{formatEnvOverrideBanner(sleepCred.env_override.vars)}</span>
            </div>
          )}

          {sleepRowError && (
            <div class="vault-inline-banner error" role="alert">
              <span>{sleepRowError}</span>
            </div>
          )}

          {sleepTestResult && (
            <div
              class={`vault-inline-banner ${sleepTestResult.ok ? "success" : "error"}`}
              role="status"
              data-testid="cred-sleep-test-banner"
            >
              <span>
                {sleepTestResult.ok ? (
                  <>
                    <strong>Connected</strong> · <span class="mono">{sleepTestResult.model}</span>{" "}
                    responded in {sleepTestResult.latency_ms} ms
                  </>
                ) : (
                  sleepTestResult.error
                )}
              </span>
            </div>
          )}

          {sleepConfirmRemove && (
            <div
              class="inline-confirm-bar"
              role="alert"
              data-testid="cred-sleep-remove-confirm-bar"
            >
              <span>
                Remove <strong>Sleep Mode LLM</strong> from local vault? Sleep Mode will pause until
                reconfigured (env vars are unaffected).
              </span>
              <div class="inline-confirm-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={sleepRemoving}
                  onClick={() => setSleepConfirmRemove(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn-sm vault-btn-danger"
                  disabled={sleepRemoving}
                  onClick={() => void handleSleepRemove()}
                  data-testid="cred-sleep-remove-confirm-btn"
                >
                  {sleepRemoving ? "Removing…" : "Remove credential"}
                </button>
              </div>
            </div>
          )}

          {sleepPanelOpen && (
            <div class="inline-subpanel" data-testid="cred-sleep-subpanel">
              <SleepLlmForm
                api={api}
                credential={sleepCred}
                vaultStatus={vaultStatus}
                mode={sleepCred?.configured ? "edit" : "setup"}
                onSaved={async () => {
                  setSleepPanelOpen(false);
                  setSleepTestResult(null);
                  await loadVault({ silent: true });
                }}
                onCancel={() => setSleepPanelOpen(false)}
              />
            </div>
          )}
        </article>

        {/* Slot 2: Embeddings API Key */}
        <article class="cred-row" data-testid="cred-row-embeddings">
          <div class="cred-row-top">
            <div class="cred-info">
              <div class="cred-title-line">
                <h2 class="cred-title">Embeddings API Key</h2>
                {embCred?.configured ? (
                  <span class="mono cred-subtitle">
                    {formatProviderDisplayName(embCred.provider)}
                    {embCred.model ? ` · ${embCred.model}` : ""}
                  </span>
                ) : (
                  <span class="vault-pill vault-pill-neutral">Not configured</span>
                )}
              </div>
              <p class="cred-desc">
                Optional key for local semantic search and concept similarity clustering.
              </p>
              {(embCred?.stored_in_vault ||
                embCred?.env_override.active ||
                embCred?.updated_at) && (
                <div class="cred-badges">
                  {embCred.stored_in_vault && (
                    <span class="vault-pill vault-pill-success">
                      <IconLock size={12} />
                      <span>
                        Stored in encrypted local vault ({backendShort})
                        {embCred.masked_hint ? ` · ${embCred.masked_hint}` : ""}
                      </span>
                    </span>
                  )}
                  {embCred.env_override.active && (
                    <span class="vault-pill vault-pill-warn">
                      <IconBolt size={12} />
                      <span>{formatEnvOverridePill(embCred.env_override.vars)}</span>
                    </span>
                  )}
                  {embCred.updated_at && (
                    <span class="cred-updated-at">
                      Updated {formatRelativeTimeLong(embCred.updated_at)}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div class="cred-actions">
              {embCred?.configured ? (
                <>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={embTesting}
                    onClick={() => void handleEmbeddingsTest()}
                    data-testid="cred-embeddings-test-btn"
                  >
                    {embTesting ? "Testing…" : "Test"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-expanded={embPanelOpen}
                    onClick={() => {
                      if (embPanelOpen) setEmbPanelOpen(false);
                      else openEmbeddingsForm();
                    }}
                    data-testid="cred-embeddings-replace-btn"
                  >
                    {embPanelOpen ? "Close" : "Replace"}
                  </button>
                  {embCred.stored_in_vault && (
                    <button
                      type="button"
                      class="btn btn-sm vault-btn-danger"
                      onClick={() => {
                        setEmbPanelOpen(false);
                        setEmbConfirmRemove((prev) => !prev);
                      }}
                      data-testid="cred-embeddings-remove-btn"
                    >
                      Remove
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  class="btn btn-sm"
                  aria-expanded={embPanelOpen}
                  onClick={() => {
                    if (embPanelOpen) setEmbPanelOpen(false);
                    else openEmbeddingsForm();
                  }}
                  data-testid="cred-embeddings-add-btn"
                >
                  {embPanelOpen ? "Cancel" : "+ Add credential"}
                </button>
              )}
            </div>
          </div>

          {embCred?.env_override.active && (
            <div class="vault-inline-banner warn">
              <span>{formatEnvOverrideBanner(embCred.env_override.vars)}</span>
            </div>
          )}

          {embError && (
            <div class="vault-inline-banner error" role="alert">
              <span>{embError}</span>
            </div>
          )}

          {embTestResult && (
            <div
              class={`vault-inline-banner ${embTestResult.ok ? "success" : "error"}`}
              role="status"
              data-testid="cred-embeddings-test-banner"
            >
              <span>
                {embTestResult.ok ? (
                  <>
                    <strong>Connected</strong> · <span class="mono">{embTestResult.model}</span>{" "}
                    responded in {embTestResult.latency_ms} ms
                  </>
                ) : (
                  embTestResult.error
                )}
              </span>
            </div>
          )}

          {embConfirmRemove && (
            <div
              class="inline-confirm-bar"
              role="alert"
              data-testid="cred-embeddings-remove-confirm-bar"
            >
              <span>
                Remove <strong>Embeddings API Key</strong> from local vault? Env vars are
                unaffected.
              </span>
              <div class="inline-confirm-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={embRemoving}
                  onClick={() => setEmbConfirmRemove(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn-sm vault-btn-danger"
                  disabled={embRemoving}
                  onClick={() => void handleEmbeddingsRemove()}
                  data-testid="cred-embeddings-remove-confirm-btn"
                >
                  {embRemoving ? "Removing…" : "Remove credential"}
                </button>
              </div>
            </div>
          )}

          {embPanelOpen && (
            <div class="inline-subpanel" data-testid="cred-embeddings-subpanel">
              <div class="vault-form-grid-2">
                <div class="vault-field-group">
                  <label class="vault-field-label" for={`${formId}-emb-provider`}>
                    Provider
                  </label>
                  <select
                    id={`${formId}-emb-provider`}
                    class="select vault-select"
                    value={embProvider}
                    onChange={(e) => {
                      const next = e.currentTarget.value;
                      setEmbProvider(next);
                      if (next === "ollama") {
                        setEmbBaseUrl("http://localhost:11434/v1");
                        setEmbModel("nomic-embed-text");
                      } else if (next === "openai") {
                        setEmbBaseUrl("https://api.openai.com/v1");
                        setEmbModel("text-embedding-3-small");
                      }
                    }}
                  >
                    <option value="openai">OpenAI</option>
                    <option value="ollama">Ollama (Local)</option>
                    <option value="custom">Custom</option>
                  </select>
                </div>
                <div class="vault-field-group">
                  <label class="vault-field-label" for={`${formId}-emb-model`}>
                    Model
                  </label>
                  <input
                    id={`${formId}-emb-model`}
                    class="input mono vault-input"
                    type="text"
                    value={embModel}
                    placeholder="text-embedding-3-small"
                    autocomplete="off"
                    spellcheck={false}
                    onInput={(e) => setEmbModel(e.currentTarget.value)}
                  />
                </div>
              </div>

              <div class="vault-field-group">
                <label class="vault-field-label" for={`${formId}-emb-base-url`}>
                  Base URL
                </label>
                <input
                  id={`${formId}-emb-base-url`}
                  class="input mono vault-input"
                  type="url"
                  value={embBaseUrl}
                  placeholder="https://api.openai.com/v1"
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(e) => setEmbBaseUrl(e.currentTarget.value)}
                />
              </div>

              {embProvider.toLowerCase() !== "ollama" && (
                <div class="vault-field-group">
                  <label class="vault-field-label" for={`${formId}-emb-secret`}>
                    API Key
                  </label>
                  <div class="vault-secret-row">
                    {embShowSecret ? (
                      <input
                        id={`${formId}-emb-secret`}
                        class="input mono vault-input"
                        type="text"
                        value={embSecret}
                        placeholder={
                          embCred?.stored_in_vault && embCred.masked_hint
                            ? `Saved in vault (${embCred.masked_hint}) — enter new key to replace`
                            : "sk-..."
                        }
                        autocomplete="off"
                        spellcheck={false}
                        onInput={(e) => setEmbSecret(e.currentTarget.value)}
                      />
                    ) : (
                      <input
                        id={`${formId}-emb-secret`}
                        class="input mono vault-input"
                        type="password"
                        value={embSecret}
                        placeholder={
                          embCred?.stored_in_vault && embCred.masked_hint
                            ? `Saved in vault (${embCred.masked_hint}) — enter new key to replace`
                            : "sk-..."
                        }
                        autocomplete="off"
                        spellcheck={false}
                        onInput={(e) => setEmbSecret(e.currentTarget.value)}
                      />
                    )}
                    <button
                      type="button"
                      class="btn vault-secret-toggle"
                      aria-label={embShowSecret ? "Hide API key" : "Show API key"}
                      aria-pressed={embShowSecret}
                      onClick={() => setEmbShowSecret((prev) => !prev)}
                    >
                      {embShowSecret ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                      <span>{embShowSecret ? "Hide" : "Show"}</span>
                    </button>
                  </div>
                </div>
              )}

              <div class="vault-actions-row">
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  disabled={embSaving}
                  onClick={() => void handleEmbeddingsSave()}
                  data-testid="cred-embeddings-save-btn"
                >
                  {embSaving ? "Saving…" : "Save to local vault"}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={embSaving}
                  onClick={() => setEmbPanelOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </article>

        {/* Slot 3: Webhooks (Slack / Discord) */}
        <article class="cred-row" data-testid="cred-row-webhooks">
          <div class="cred-row-top">
            <div class="cred-info">
              <div class="cred-title-line">
                <h2 class="cred-title">Webhooks (Slack / Discord)</h2>
                {webhookItems.length === 0 ? (
                  <span class="vault-pill vault-pill-neutral">Not configured</span>
                ) : (
                  <span class="mono cred-subtitle">
                    {webhookItems.length} {webhookItems.length === 1 ? "target" : "targets"}
                  </span>
                )}
              </div>
              <p class="cred-desc">
                Outbound notifications for Morning brief digests and human-task escalations.
              </p>
              {webhooksCred?.env_override.active && (
                <div class="cred-badges">
                  <span class="vault-pill vault-pill-warn">
                    <IconBolt size={12} />
                    <span>{formatEnvOverridePill(webhooksCred.env_override.vars)}</span>
                  </span>
                </div>
              )}
            </div>

            <div class="cred-actions">
              <button
                type="button"
                class="btn btn-sm"
                aria-expanded={webhookAddOpen}
                onClick={() => {
                  if (webhookAddOpen) setWebhookAddOpen(false);
                  else openAddWebhookForm();
                }}
                data-testid="cred-webhooks-add-btn"
              >
                {webhookAddOpen ? "Cancel" : "+ Add webhook"}
              </button>
            </div>
          </div>

          {webhooksCred?.env_override.active && (
            <div class="vault-inline-banner warn">
              <span>{formatEnvOverrideBanner(webhooksCred.env_override.vars)}</span>
            </div>
          )}

          {webhookError && (
            <div class="vault-inline-banner error" role="alert">
              <span>{webhookError}</span>
            </div>
          )}

          {webhookAddOpen && (
            <div class="inline-subpanel" data-testid="cred-webhook-add-form">
              <div class="vault-form-grid-2">
                <div class="vault-field-group">
                  <label class="vault-field-label" for={`${formId}-wh-label`}>
                    Channel label
                  </label>
                  <input
                    id={`${formId}-wh-label`}
                    class="input vault-input"
                    type="text"
                    value={webhookLabel}
                    placeholder="Slack · #loredesk-brief"
                    autocomplete="off"
                    onInput={(e) => setWebhookLabel(e.currentTarget.value)}
                    data-testid="cred-webhook-label-input"
                  />
                </div>
                <div class="vault-field-group">
                  <label class="vault-field-label" for={`${formId}-wh-events`}>
                    Events
                  </label>
                  <input
                    id={`${formId}-wh-events`}
                    class="input mono vault-input"
                    type="text"
                    value={webhookEventsText}
                    placeholder="sleep.due, task.blocked, task.created"
                    autocomplete="off"
                    spellcheck={false}
                    onInput={(e) => setWebhookEventsText(e.currentTarget.value)}
                    data-testid="cred-webhook-events-input"
                  />
                </div>
              </div>

              <div class="vault-field-group">
                <label class="vault-field-label" for={`${formId}-wh-url`}>
                  Target URL
                </label>
                <div class="vault-secret-row">
                  {webhookShowUrl ? (
                    <input
                      id={`${formId}-wh-url`}
                      class="input mono vault-input"
                      type="text"
                      value={webhookUrl}
                      placeholder="https://hooks.slack.com/services/..."
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setWebhookUrl(e.currentTarget.value)}
                      data-testid="cred-webhook-url-input"
                    />
                  ) : (
                    <input
                      id={`${formId}-wh-url`}
                      class="input mono vault-input"
                      type="password"
                      value={webhookUrl}
                      placeholder="https://hooks.slack.com/services/..."
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setWebhookUrl(e.currentTarget.value)}
                      data-testid="cred-webhook-url-input"
                    />
                  )}
                  <button
                    type="button"
                    class="btn vault-secret-toggle"
                    aria-label={webhookShowUrl ? "Hide webhook URL" : "Show webhook URL"}
                    aria-pressed={webhookShowUrl}
                    onClick={() => setWebhookShowUrl((prev) => !prev)}
                  >
                    {webhookShowUrl ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                    <span>{webhookShowUrl ? "Hide" : "Show"}</span>
                  </button>
                </div>
              </div>

              <div class="vault-actions-row">
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  disabled={webhookSaving}
                  onClick={() => void handleWebhookSave(null)}
                  data-testid="cred-webhook-save-btn"
                >
                  {webhookSaving ? "Saving…" : "Save"}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={webhookSaving}
                  onClick={() => setWebhookAddOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {webhookItems.length > 0 && (
            <div class="cred-webhook-list" data-testid="cred-webhook-list">
              {webhookItems.map((item) => {
                const isEditing = webhookEditingId === item.id;
                const isConfirming = webhookConfirmRemoveId === item.id;
                const isTesting = webhookTestingId === item.id;
                const isRemoving = webhookRemovingId === item.id;
                const testRes = webhookTestResults[item.id];

                return (
                  <div
                    key={item.id}
                    class="cred-webhook-item"
                    data-testid={`cred-webhook-item-${item.id}`}
                  >
                    <div class="cred-row-top">
                      <div class="cred-info">
                        <div class="cred-title-line">
                          <strong class="cred-webhook-label">
                            {formatWebhookChannelLabel(item.channel)} · {item.label}
                          </strong>
                          <span class="cred-updated-at">
                            Updated {formatRelativeTimeLong(item.updated_at)}
                          </span>
                        </div>
                        <div class="cred-badges">
                          <span class="vault-pill vault-pill-success">
                            <IconLock size={12} />
                            <span class="mono">{item.masked_url}</span>
                          </span>
                          {item.events.map((ev) => (
                            <span key={ev} class="vault-pill vault-pill-neutral mono">
                              {ev}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div class="cred-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={isTesting}
                          onClick={() => void handleWebhookTest(item.id)}
                          data-testid={`cred-webhook-test-${item.id}`}
                        >
                          {isTesting ? "Testing…" : "Test"}
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          aria-expanded={isEditing}
                          onClick={() => {
                            if (isEditing) setWebhookEditingId(null);
                            else openEditWebhookForm(item);
                          }}
                          data-testid={`cred-webhook-replace-${item.id}`}
                        >
                          {isEditing ? "Close" : "Replace"}
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm vault-btn-danger"
                          onClick={() => {
                            setWebhookEditingId(null);
                            setWebhookConfirmRemoveId((prev) =>
                              prev === item.id ? null : item.id,
                            );
                          }}
                          data-testid={`cred-webhook-remove-${item.id}`}
                        >
                          Remove
                        </button>
                      </div>
                    </div>

                    {testRes && (
                      <div
                        class={`vault-inline-banner ${testRes.ok ? "success" : "error"}`}
                        role="status"
                      >
                        <span>
                          {testRes.ok ? (
                            <>
                              <strong>Delivered</strong> · HTTP {testRes.status_code} in{" "}
                              {testRes.latency_ms} ms
                            </>
                          ) : (
                            testRes.error
                          )}
                        </span>
                      </div>
                    )}

                    {isConfirming && (
                      <div
                        class="inline-confirm-bar"
                        role="alert"
                        data-testid={`cred-webhook-confirm-${item.id}`}
                      >
                        <span>
                          Remove <strong>{item.label}</strong> webhook from local vault?
                        </span>
                        <div class="inline-confirm-actions">
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={isRemoving}
                            onClick={() => setWebhookConfirmRemoveId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm vault-btn-danger"
                            disabled={isRemoving}
                            onClick={() => void handleWebhookRemove(item.id)}
                          >
                            {isRemoving ? "Removing…" : "Remove webhook"}
                          </button>
                        </div>
                      </div>
                    )}

                    {isEditing && (
                      <div class="inline-subpanel">
                        <div class="vault-form-grid-2">
                          <div class="vault-field-group">
                            <label
                              class="vault-field-label"
                              for={`${formId}-edit-label-${item.id}`}
                            >
                              Channel label
                            </label>
                            <input
                              id={`${formId}-edit-label-${item.id}`}
                              class="input vault-input"
                              type="text"
                              value={webhookLabel}
                              autocomplete="off"
                              onInput={(e) => setWebhookLabel(e.currentTarget.value)}
                            />
                          </div>
                          <div class="vault-field-group">
                            <label
                              class="vault-field-label"
                              for={`${formId}-edit-events-${item.id}`}
                            >
                              Events
                            </label>
                            <input
                              id={`${formId}-edit-events-${item.id}`}
                              class="input mono vault-input"
                              type="text"
                              value={webhookEventsText}
                              autocomplete="off"
                              spellcheck={false}
                              onInput={(e) => setWebhookEventsText(e.currentTarget.value)}
                            />
                          </div>
                        </div>

                        <div class="vault-field-group">
                          <label class="vault-field-label" for={`${formId}-edit-url-${item.id}`}>
                            Target URL
                          </label>
                          <div class="vault-secret-row">
                            {webhookShowUrl ? (
                              <input
                                id={`${formId}-edit-url-${item.id}`}
                                class="input mono vault-input"
                                type="text"
                                value={webhookUrl}
                                placeholder={
                                  item.masked_hint
                                    ? `Saved in vault (${item.masked_hint}) — enter new URL to replace`
                                    : "Enter new webhook URL to replace"
                                }
                                autocomplete="off"
                                spellcheck={false}
                                onInput={(e) => setWebhookUrl(e.currentTarget.value)}
                              />
                            ) : (
                              <input
                                id={`${formId}-edit-url-${item.id}`}
                                class="input mono vault-input"
                                type="password"
                                value={webhookUrl}
                                placeholder={
                                  item.masked_hint
                                    ? `Saved in vault (${item.masked_hint}) — enter new URL to replace`
                                    : "Enter new webhook URL to replace"
                                }
                                autocomplete="off"
                                spellcheck={false}
                                onInput={(e) => setWebhookUrl(e.currentTarget.value)}
                              />
                            )}
                            <button
                              type="button"
                              class="btn vault-secret-toggle"
                              aria-label={webhookShowUrl ? "Hide webhook URL" : "Show webhook URL"}
                              aria-pressed={webhookShowUrl}
                              onClick={() => setWebhookShowUrl((prev) => !prev)}
                            >
                              {webhookShowUrl ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                              <span>{webhookShowUrl ? "Hide" : "Show"}</span>
                            </button>
                          </div>
                        </div>

                        <div class="vault-actions-row">
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={webhookSaving}
                            onClick={() => void handleWebhookSave(item)}
                          >
                            {webhookSaving ? "Saving…" : "Save changes"}
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={webhookSaving}
                            onClick={() => setWebhookEditingId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </article>
      </section>
    </div>
  );
}
