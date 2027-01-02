import { useEffect, useId, useState } from "preact/hooks";
import { type ApiClient, formatApiError } from "../lib/api.js";
import { settingsHref } from "../lib/router.js";
import type {
  AutoSleepInterval,
  SleepProviderPreset,
  SleepTestResponse,
  VaultPutSleepLlmInput,
  VaultSleepLlmCredential,
  VaultStatus,
} from "../lib/types.js";
import {
  AUTO_SLEEP_OPTIONS,
  formatEnvOverrideBanner,
  SLEEP_PROVIDER_ORDER,
  SLEEP_PROVIDER_PRESETS,
  shouldShowApiKeyField,
  vaultBackendPillVariant,
  vaultBackendShortName,
} from "../lib/vault.js";
import { IconEye, IconEyeOff } from "./Icons.js";
import { Link } from "./Link.js";
import { VaultModelPicker } from "./VaultModelPicker.js";

export interface SleepLlmFormProps {
  api: ApiClient;
  credential: VaultSleepLlmCredential | null;
  vaultStatus: VaultStatus | null;
  mode: "setup" | "edit";
  onSaved: (updated: VaultSleepLlmCredential) => Promise<void> | void;
  onRemoved?: () => Promise<void> | void;
  onCancel?: () => void;
  onDraftChange?: (draft: {
    provider: SleepProviderPreset;
    baseUrl: string;
    model: string;
  }) => void;
  showRunDisabled?: boolean;
  showSettingsLink?: boolean;
  showRemoveControl?: boolean;
}

interface PresetDraft {
  baseUrl: string;
  model: string;
}

function buildInitialDrafts(
  credential: VaultSleepLlmCredential | null,
): Record<SleepProviderPreset, PresetDraft> {
  const drafts: Record<SleepProviderPreset, PresetDraft> = {
    ollama: {
      baseUrl: SLEEP_PROVIDER_PRESETS.ollama.baseUrl,
      model: SLEEP_PROVIDER_PRESETS.ollama.model,
    },
    openai: {
      baseUrl: SLEEP_PROVIDER_PRESETS.openai.baseUrl,
      model: SLEEP_PROVIDER_PRESETS.openai.model,
    },
    anthropic: {
      baseUrl: SLEEP_PROVIDER_PRESETS.anthropic.baseUrl,
      model: SLEEP_PROVIDER_PRESETS.anthropic.model,
    },
    custom: {
      baseUrl: SLEEP_PROVIDER_PRESETS.custom.baseUrl,
      model: SLEEP_PROVIDER_PRESETS.custom.model,
    },
  };

  if (credential?.configured && credential.provider) {
    const p = credential.provider;
    drafts[p] = {
      baseUrl: credential.base_url ?? SLEEP_PROVIDER_PRESETS[p].baseUrl,
      model: credential.model ?? SLEEP_PROVIDER_PRESETS[p].model,
    };
  }
  return drafts;
}

export function SleepLlmForm({
  api,
  credential,
  vaultStatus,
  mode,
  onSaved,
  onRemoved,
  onCancel,
  onDraftChange,
  showRunDisabled = false,
  showSettingsLink = false,
  showRemoveControl = false,
}: SleepLlmFormProps) {
  const baseId = useId();
  const initialProvider: SleepProviderPreset = credential?.provider ?? "openai";

  const [provider, setProvider] = useState<SleepProviderPreset>(initialProvider);
  const [drafts, setDrafts] = useState<Record<SleepProviderPreset, PresetDraft>>(() =>
    buildInitialDrafts(credential),
  );
  const [secretInput, setSecretInput] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [autoSleep, setAutoSleep] = useState<AutoSleepInterval>(
    credential?.auto_sleep_interval ?? "manual",
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [testResult, setTestResult] = useState<SleepTestResponse | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pickerResetKey, setPickerResetKey] = useState(0);

  const currentPreset = SLEEP_PROVIDER_PRESETS[provider];
  const currentDraft = drafts[provider];
  const showApiKey = shouldShowApiKeyField(provider);

  const hasSavedSecretForProvider = Boolean(
    credential?.stored_in_vault &&
      credential.masked_hint !== null &&
      credential.provider === provider,
  );

  useEffect(() => {
    onDraftChange?.({
      provider,
      baseUrl: currentDraft.baseUrl,
      model: currentDraft.model,
    });
  }, [provider, currentDraft.baseUrl, currentDraft.model, onDraftChange]);

  const handleSelectPreset = (next: SleepProviderPreset) => {
    setProvider(next);
    setSecretInput("");
    setTestResult(null);
    setFormError(null);
    setShowSecret(false);
  };

  const updateDraftField = (field: "baseUrl" | "model", value: string) => {
    setDrafts((prev) => ({
      ...prev,
      [provider]: {
        ...prev[provider],
        [field]: value,
      },
    }));
    setFormError(null);
  };

  const handleTest = async () => {
    if (testing || saving) return;
    const baseUrl = currentDraft.baseUrl.trim();
    const model = currentDraft.model.trim();
    if (!baseUrl) {
      setFormError("Base URL is required to test the connection.");
      return;
    }
    setTesting(true);
    setFormError(null);
    setTestResult(null);
    try {
      const trimmedSecret = secretInput.trim();
      const useSaved =
        trimmedSecret === "" && Boolean(credential?.configured && credential.provider === provider);
      const res = await api.testSleepConnection({
        provider,
        base_url: baseUrl,
        ...(model ? { model } : {}),
        ...(trimmedSecret !== "" ? { secret: trimmedSecret } : {}),
        use_saved_secret: useSaved,
      });
      setTestResult(res);
    } catch (err: unknown) {
      setTestResult({
        ok: false,
        error: formatApiError(err, { fallback: "Connection test failed." }),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (saving || removing) return;
    const baseUrl = currentDraft.baseUrl.trim();
    const model = currentDraft.model.trim();
    if (!baseUrl) {
      setFormError("Base URL is required.");
      return;
    }
    if (!model) {
      setFormError("Model is required.");
      return;
    }
    const trimmedSecret = secretInput.trim();
    if (currentPreset.requiresSecret && trimmedSecret === "" && !hasSavedSecretForProvider) {
      setFormError(`API key is required for ${currentPreset.label}.`);
      return;
    }

    setPickerResetKey((k) => k + 1);
    setSaving(true);
    setFormError(null);
    try {
      const payload: VaultPutSleepLlmInput = {
        provider,
        base_url: baseUrl,
        model,
        auto_sleep_interval: autoSleep,
        ...(trimmedSecret !== ""
          ? { secret: trimmedSecret, keep_existing_secret: false }
          : hasSavedSecretForProvider
            ? { keep_existing_secret: true }
            : { keep_existing_secret: false }),
      };
      const updated = await api.putVaultCredential("sleep_llm", payload);
      setSecretInput("");
      setShowSecret(false);
      await onSaved(updated);
    } catch (err: unknown) {
      setFormError(
        formatApiError(err, { fallback: "Failed to save configuration to local vault." }),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (removing || saving) return;
    setPickerResetKey((k) => k + 1);
    setRemoving(true);
    setFormError(null);
    try {
      await api.deleteVaultCredential("sleep_llm");
      setConfirmRemove(false);
      setSecretInput("");
      setShowSecret(false);
      if (onRemoved) {
        await onRemoved();
      }
    } catch (err: unknown) {
      setFormError(formatApiError(err, { fallback: "Failed to remove credential." }));
    } finally {
      setRemoving(false);
    }
  };

  const saveButtonLabel =
    mode === "setup"
      ? saving
        ? "Saving…"
        : "Save to local vault"
      : secretInput.trim() !== ""
        ? saving
          ? "Saving…"
          : "Save new key"
        : saving
          ? "Saving…"
          : "Save changes";

  const secretPlaceholder = hasSavedSecretForProvider
    ? `Saved in vault (${credential?.masked_hint}) — enter new key to replace`
    : currentPreset.placeholder;

  const backendVariant = vaultStatus ? vaultBackendPillVariant(vaultStatus.backend) : "neutral";
  const backendShort = vaultBackendShortName(vaultStatus);

  return (
    <div class="vault-sleep-form" data-testid={`sleep-llm-form-${mode}`}>
      {mode === "edit" && credential?.env_override.active && (
        <div class="vault-inline-banner warn" role="status" data-testid="sleep-env-override-banner">
          <span>{formatEnvOverrideBanner(credential.env_override.vars)}</span>
        </div>
      )}

      <div class="vault-field-group">
        <span class="vault-field-label" id={`${baseId}-provider-label`}>
          Provider
        </span>
        <div
          class="vault-preset-grid"
          role="radiogroup"
          aria-labelledby={`${baseId}-provider-label`}
        >
          {SLEEP_PROVIDER_ORDER.map((presetKey) => {
            const preset = SLEEP_PROVIDER_PRESETS[presetKey];
            const isActive = provider === presetKey;
            return (
              <button
                key={presetKey}
                type="button"
                aria-pressed={isActive}
                class={`vault-preset-btn${isActive ? " active" : ""}`}
                onClick={() => handleSelectPreset(presetKey)}
                data-testid={`sleep-preset-${presetKey}`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        <p class="vault-field-hint" data-testid="sleep-preset-helper">
          {currentPreset.helper}
        </p>
      </div>

      <div class="vault-form-grid-2 vault-form-grid-models">
        <div class="vault-field-group">
          <label class="vault-field-label" for={`${baseId}-base-url`}>
            Base URL
          </label>
          <input
            id={`${baseId}-base-url`}
            class="input mono vault-input"
            type="url"
            value={currentDraft.baseUrl}
            placeholder={currentPreset.baseUrlPlaceholder}
            autocomplete="off"
            spellcheck={false}
            onInput={(e) => updateDraftField("baseUrl", e.currentTarget.value)}
            data-testid="sleep-input-base-url"
          />
        </div>
        <VaultModelPicker
          idPrefix={`${baseId}-sleep-model`}
          purpose="sleep"
          purposeLabel="Sleep Mode"
          provider={provider}
          baseUrl={currentDraft.baseUrl}
          apiKey={secretInput}
          value={currentDraft.model}
          onChange={(next) => updateDraftField("model", next)}
          api={api}
          resetKey={pickerResetKey}
          containerClass="vault-field-group vault-model-field"
          labelClass="vault-field-label"
          selectClass="vault-drawer-select"
          inputClass="vault-drawer-input mono"
        />
      </div>

      {showApiKey && (
        <div class="vault-field-group" data-testid="sleep-api-key-group">
          <label class="vault-field-label" for={`${baseId}-api-key`}>
            API Key
            {currentPreset.secretOptional ? (
              <span class="vault-optional-tag"> (optional)</span>
            ) : null}
          </label>
          <div class="vault-secret-row">
            {showSecret ? (
              <input
                id={`${baseId}-api-key`}
                class="input mono vault-input"
                type="text"
                value={secretInput}
                placeholder={secretPlaceholder}
                autocomplete="off"
                spellcheck={false}
                onInput={(e) => {
                  setSecretInput(e.currentTarget.value);
                  setFormError(null);
                }}
                data-testid="sleep-input-api-key"
              />
            ) : (
              <input
                id={`${baseId}-api-key`}
                class="input mono vault-input"
                type="password"
                value={secretInput}
                placeholder={secretPlaceholder}
                autocomplete="off"
                spellcheck={false}
                onInput={(e) => {
                  setSecretInput(e.currentTarget.value);
                  setFormError(null);
                }}
                data-testid="sleep-input-api-key"
              />
            )}
            <button
              type="button"
              class="btn vault-secret-toggle"
              aria-label={showSecret ? "Hide API key" : "Show API key"}
              aria-pressed={showSecret}
              onClick={() => setShowSecret((prev) => !prev)}
              data-testid="sleep-toggle-secret"
            >
              {showSecret ? <IconEyeOff size={15} /> : <IconEye size={15} />}
              <span>{showSecret ? "Hide" : "Show"}</span>
            </button>
          </div>
          <p class="vault-field-hint">
            Stored with AES-256-GCM in{" "}
            <span class="mono">{vaultStatus?.vault_path_hint ?? "~/.loredesk/vault.enc"}</span> (
            {backendShort} · excluded from <span class="mono">loredesk clone</span>).
          </p>
        </div>
      )}

      <div class="vault-form-grid-2">
        <div class="vault-field-group">
          <label class="vault-field-label" for={`${baseId}-schedule`}>
            Auto-sleep schedule (optional)
          </label>
          <select
            id={`${baseId}-schedule`}
            class="select vault-select"
            value={autoSleep}
            onChange={(e) => setAutoSleep(e.currentTarget.value as AutoSleepInterval)}
            data-testid="sleep-input-schedule"
          >
            {AUTO_SLEEP_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        {vaultStatus && (
          <div class="vault-field-group">
            <span class="vault-field-label">Active vault backend</span>
            <div class="vault-backend-inline">
              <span class={`vault-pill vault-pill-${backendVariant}`}>
                <span
                  class={`vault-dot ${backendVariant === "success" ? "vault-dot-ok" : "vault-dot-idle"}`}
                  aria-hidden="true"
                />
                <span>{vaultStatus.backend_label} · AES-256-GCM</span>
              </span>
            </div>
          </div>
        )}
      </div>

      {formError && (
        <div class="vault-inline-banner error" role="alert" data-testid="sleep-form-error">
          <span>{formError}</span>
        </div>
      )}

      {testResult && (
        <div
          class={`vault-inline-banner ${testResult.ok ? "success" : "error"}`}
          role="status"
          data-testid="sleep-test-banner"
        >
          <span>
            {testResult.ok ? (
              <>
                <strong>Connected</strong> · <span class="mono">{testResult.model}</span> responded
                in {testResult.latency_ms} ms
              </>
            ) : (
              testResult.error
            )}
          </span>
        </div>
      )}

      <div class="vault-actions-row">
        <button
          type="button"
          class="btn btn-primary"
          disabled={saving || removing}
          onClick={() => void handleSave()}
          data-testid="sleep-save-btn"
        >
          {saveButtonLabel}
        </button>
        <button
          type="button"
          class="btn"
          disabled={testing || saving || removing}
          onClick={() => void handleTest()}
          data-testid="sleep-test-btn"
        >
          {testing ? "Testing…" : "Test connection"}
        </button>
        {showRunDisabled && (
          <button
            type="button"
            class="btn"
            disabled
            title="Save a provider configuration first"
            data-testid="sleep-run-disabled-btn"
          >
            Run sleep pass now
          </button>
        )}
        {onCancel && (
          <button
            type="button"
            class="btn"
            disabled={saving || removing}
            onClick={() => {
              setPickerResetKey((k) => k + 1);
              onCancel();
            }}
            data-testid="sleep-cancel-btn"
          >
            Cancel
          </button>
        )}
        {showRemoveControl && credential?.stored_in_vault && !confirmRemove && (
          <button
            type="button"
            class="btn vault-btn-danger"
            disabled={saving || removing}
            onClick={() => setConfirmRemove(true)}
            data-testid="sleep-remove-trigger-btn"
          >
            Remove
          </button>
        )}
      </div>

      {confirmRemove && (
        <div class="inline-confirm-bar" role="alert" data-testid="sleep-remove-confirm-bar">
          <span>
            Remove <strong>Sleep Mode LLM</strong> from local vault? Sleep Mode will pause until
            reconfigured (env vars are unaffected).
          </span>
          <div class="inline-confirm-actions">
            <button
              type="button"
              class="btn btn-sm"
              disabled={removing}
              onClick={() => setConfirmRemove(false)}
              data-testid="sleep-remove-cancel-btn"
            >
              Cancel
            </button>
            <button
              type="button"
              class="btn btn-sm vault-btn-danger"
              disabled={removing}
              onClick={() => void handleRemove()}
              data-testid="sleep-remove-confirm-btn"
            >
              {removing ? "Removing…" : "Remove credential"}
            </button>
          </div>
        </div>
      )}

      {showSettingsLink && (
        <div class="vault-inline-footer-link">
          <Link href={settingsHref("credentials")} data-testid="sleep-manage-settings-link">
            Manage all credentials in Settings →
          </Link>
        </div>
      )}
    </div>
  );
}
