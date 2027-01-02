import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../lib/api.js";
import type {
  SleepProviderPreset,
  VaultFetchModelsInput,
  VaultModelItem,
  VaultModelPurpose,
} from "../lib/types.js";
import {
  dedupeProviderModels,
  findMatchingCuratedModelId,
  formatVaultModelFetchError,
  formatVaultModelFetchSuccess,
  getCuratedModelsFor,
  getDefaultModelFor,
  matchVaultModelId,
} from "../lib/vault-models.js";

export interface VaultModelPickerProps {
  /** Base HTML id prefix, e.g. `${baseId}-sleep-model` or `${baseId}-emb-model`. */
  idPrefix: string;
  purpose: VaultModelPurpose;
  /** Accessible context appended to fetch button label, e.g. "Sleep Mode" or "Embeddings". */
  purposeLabel: string;
  provider: SleepProviderPreset;
  baseUrl: string;
  apiKey: string;
  value: string;
  onChange: (nextModel: string) => void;
  api: ApiClient;
  readOnly?: boolean;
  placeholder?: string;
  containerClass?: string;
  labelClass?: string;
  selectClass?: string;
  inputClass?: string;
  /** Optional external counter/key to abort active fetches and clear transient fetch state. */
  resetKey?: string | number;
  /** Optional muted hint displayed under the status line (e.g. re-embedding notice). */
  extraHint?: string | null;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function VaultModelPicker({
  idPrefix,
  purpose,
  purposeLabel,
  provider,
  baseUrl,
  apiKey,
  value,
  onChange,
  api,
  readOnly = false,
  placeholder = "e.g. my-model-id",
  containerClass = "vault-field vault-model-field",
  labelClass = "vault-drawer-label",
  selectClass = "vault-drawer-select",
  inputClass = "vault-drawer-input mono",
  resetKey = 0,
  extraHint = null,
}: VaultModelPickerProps) {
  const recommended = useMemo(() => getCuratedModelsFor(purpose, provider), [purpose, provider]);

  const [isCustomMode, setIsCustomMode] = useState<boolean>(() => {
    if (provider === "custom") return true;
    return findMatchingCuratedModelId(purpose, provider, value) === null;
  });

  const [providerModels, setProviderModels] = useState<VaultModelItem[]>([]);
  const [fetching, setFetching] = useState(false);
  const [hasAttemptedFetch, setHasAttemptedFetch] = useState(false);
  const [statusText, setStatusText] = useState("");
  const [statusIsError, setStatusIsError] = useState(false);

  const customInputRef = useRef<HTMLInputElement | null>(null);
  const shouldFocusCustomRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);

  // Remember manual custom input drafts & mode per provider while the form remains open.
  const manualDraftByProviderRef = useRef<Partial<Record<SleepProviderPreset, string>>>({});
  const customModeByProviderRef = useRef<Partial<Record<SleepProviderPreset, boolean>>>({});

  const prevProviderRef = useRef<SleepProviderPreset>(provider);
  const prevFetchContextRef = useRef({
    provider,
    baseUrl,
    apiKey,
    resetKey,
  });

  // Sync custom mode when switching providers without stealing focus.
  useLayoutEffect(() => {
    if (prevProviderRef.current === provider) return;
    prevProviderRef.current = provider;

    if (provider === "custom") {
      setIsCustomMode(true);
      return;
    }

    const matchedCurated = findMatchingCuratedModelId(purpose, provider, value);
    if (matchedCurated === null) {
      setIsCustomMode(true);
      return;
    }
    setIsCustomMode(Boolean(customModeByProviderRef.current[provider]));
  }, [provider, purpose, value]);

  // Abort in-flight fetch and clear stale provider results when provider, Base URL, key, or resetKey changes.
  useLayoutEffect(() => {
    const prev = prevFetchContextRef.current;
    if (
      prev.provider === provider &&
      prev.baseUrl === baseUrl &&
      prev.apiKey === apiKey &&
      prev.resetKey === resetKey
    ) {
      return;
    }
    prevFetchContextRef.current = { provider, baseUrl, apiKey, resetKey };

    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    genRef.current += 1;
    setFetching(false);
    setProviderModels([]);
    setHasAttemptedFetch(false);
    setStatusText("");
    setStatusIsError(false);
  }, [provider, baseUrl, apiKey, resetKey]);

  // Always abort in-flight request on unmount (drawer close, save, delete, switch).
  useLayoutEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      genRef.current += 1;
    };
  }, []);

  // Focus Custom model ID input only after an explicit user switch to "Custom model…".
  useLayoutEffect(() => {
    if (isCustomMode && shouldFocusCustomRef.current) {
      shouldFocusCustomRef.current = false;
      customInputRef.current?.focus();
    }
  }, [isCustomMode]);

  const fromProvider = useMemo(
    () => dedupeProviderModels(recommended, providerModels, provider),
    [recommended, providerModels, provider],
  );

  const matchedCuratedId = useMemo(
    () => findMatchingCuratedModelId(purpose, provider, value),
    [purpose, provider, value],
  );

  const matchedProviderItem = useMemo(() => {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    return fromProvider.find((item) => matchVaultModelId(provider, trimmed, item.id)) ?? null;
  }, [fromProvider, provider, value]);

  const effectiveIsCustom =
    provider === "custom" ||
    isCustomMode ||
    (matchedCuratedId === null && matchedProviderItem === null);

  const selectValue = effectiveIsCustom
    ? "custom"
    : matchedCuratedId !== null
      ? `model:${matchedCuratedId}`
      : matchedProviderItem !== null
        ? `model:${matchedProviderItem.id}`
        : "custom";

  const selectedTitle = value.trim() !== "" ? value.trim() : undefined;
  const statusId = `${idPrefix}-status`;
  const customInputId = `${idPrefix}-custom`;
  const defaultOllamaHintModel = getDefaultModelFor(purpose, "ollama") || "qwen3.5:4b";

  const fetchButtonLabel = hasAttemptedFetch ? "Refresh" : "Fetch models";
  const fetchAriaLabel = hasAttemptedFetch
    ? `Refresh models for ${purposeLabel}`
    : `Fetch models for ${purposeLabel}`;

  const handleSelectChange = (nextRawValue: string) => {
    if (nextRawValue === "custom") {
      shouldFocusCustomRef.current = true;
      customModeByProviderRef.current[provider] = true;
      setIsCustomMode(true);
      const savedManual = manualDraftByProviderRef.current[provider];
      if (savedManual !== undefined) {
        onChange(savedManual);
      } else {
        manualDraftByProviderRef.current[provider] = value;
      }
      return;
    }

    if (nextRawValue.startsWith("model:")) {
      const nextModelId = nextRawValue.slice("model:".length);
      if (effectiveIsCustom) {
        manualDraftByProviderRef.current[provider] = value;
      }
      customModeByProviderRef.current[provider] = false;
      setIsCustomMode(false);
      onChange(nextModelId);
    }
  };

  const handleCustomInput = (nextText: string) => {
    manualDraftByProviderRef.current[provider] = nextText;
    customModeByProviderRef.current[provider] = true;
    onChange(nextText);
  };

  const handleFetchClick = async () => {
    if (fetching || readOnly) return;

    const trimmedBaseUrl = baseUrl.trim();
    if (provider === "custom" && trimmedBaseUrl === "") {
      setStatusText("Enter a Base URL to fetch models.");
      setStatusIsError(true);
      setHasAttemptedFetch(true);
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    genRef.current += 1;
    const requestGen = genRef.current;

    setFetching(true);
    setStatusText("Fetching models…");
    setStatusIsError(false);

    const trimmedApiKey = apiKey.trim();
    const body: VaultFetchModelsInput = {
      purpose,
      provider,
      ...(trimmedBaseUrl !== "" ? { base_url: trimmedBaseUrl } : {}),
      ...(trimmedApiKey !== "" ? { api_key: trimmedApiKey } : {}),
    };

    try {
      const res = await api.fetchVaultModels(body, { signal: controller.signal });
      if (requestGen !== genRef.current) return;
      setProviderModels(res.models);
      setHasAttemptedFetch(true);
      setStatusText(formatVaultModelFetchSuccess(res, provider));
      setStatusIsError(false);
    } catch (err: unknown) {
      if (requestGen !== genRef.current) return;
      if (controller.signal.aborted || isAbortError(err)) return;
      setHasAttemptedFetch(true);
      setStatusText(formatVaultModelFetchError(err, provider, trimmedBaseUrl));
      setStatusIsError(true);
    } finally {
      if (requestGen === genRef.current) {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setFetching(false);
      }
    }
  };

  return (
    <div class={containerClass}>
      <div class="vault-model-label-row">
        <label class={labelClass} for={idPrefix}>
          Model
        </label>
        {!readOnly && (
          <button
            type="button"
            class="vault-btn vault-btn-ghost vault-model-fetch"
            aria-label={fetchAriaLabel}
            aria-controls={idPrefix}
            aria-disabled={fetching ? "true" : undefined}
            onClick={() => void handleFetchClick()}
          >
            {fetchButtonLabel}
          </button>
        )}
      </div>

      <select
        id={idPrefix}
        class={selectClass}
        value={selectValue}
        title={selectedTitle}
        aria-describedby={statusId}
        onChange={(e) => handleSelectChange(e.currentTarget.value)}
      >
        {recommended.length > 0 && (
          <optgroup label="Recommended">
            {recommended.map((item) => (
              <option key={item.id} value={`model:${item.id}`}>
                {item.id} — {item.label}
              </option>
            ))}
          </optgroup>
        )}
        {fromProvider.length > 0 && (
          <optgroup label={`From provider (${fromProvider.length})`}>
            {fromProvider.map((item) => (
              <option key={item.id} value={`model:${item.id}`}>
                {item.display_name && item.display_name !== item.id
                  ? `${item.id} — ${item.display_name}`
                  : item.id}
              </option>
            ))}
          </optgroup>
        )}
        <option value="custom">Custom model…</option>
      </select>

      {effectiveIsCustom && (
        <>
          <label class={labelClass} for={customInputId}>
            Custom model ID
          </label>
          <input
            ref={customInputRef}
            id={customInputId}
            class={inputClass}
            type="text"
            maxLength={256}
            value={value}
            placeholder={placeholder}
            autocomplete="off"
            spellcheck={false}
            onInput={(e) => handleCustomInput(e.currentTarget.value)}
          />
        </>
      )}

      <p
        id={statusId}
        class={`vault-model-status${statusIsError ? " is-error" : ""}`}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {statusText}
      </p>

      {provider === "ollama" && (
        <p class="vault-model-status">
          Local models must be installed first, e.g. ollama pull{" "}
          {value.trim() || defaultOllamaHintModel}.
        </p>
      )}

      {extraHint && <p class="vault-model-status">{extraHint}</p>}
    </div>
  );
}
