import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { type ApiClient, ApiError, formatApiError } from "../lib/api.js";
import type {
  AutoSleepInterval,
  SleepProviderPreset,
  SleepTestResponse,
  VaultCredentialsResponse,
  VaultEmbeddingsApiCredential,
  VaultPutEmbeddingsApiInput,
  VaultPutSleepLlmInput,
  VaultPutWebhookInput,
  VaultSleepLlmCredential,
  VaultStatus,
  VaultWebhookChannel,
  VaultWebhookMetadata,
  VaultWebhooksCredential,
  WebhookTestResponse,
} from "../lib/types.js";
import {
  DEFAULT_SIMPLIFIED_WEBHOOK_EVENTS,
  findEmbeddingsCredential,
  findSleepLlmCredential,
  findWebhooksCredential,
  formatAutoSleepLabel,
  formatProviderDisplayName,
  formatWebhookChannelLabel,
  SLEEP_PROVIDER_PRESETS,
  sameUrlOrigin,
  toggleWebhookEventSelection,
  vaultBackendDetailDescription,
  vaultBackendShortName,
  WEBHOOK_EVENT_CHOICES,
} from "../lib/vault.js";
import { IconChevronDown, IconLock } from "./Icons.js";
import { TurningPages } from "./TurningPages.js";
import { VaultModelPicker } from "./VaultModelPicker.js";

export interface VaultCredentialsSectionProps {
  api: ApiClient;
  readOnly?: boolean;
}

type ActiveDrawer = null | "sleep" | "embeddings" | "webhook-new" | `webhook:${string}`;
type ConfirmRemoveTarget = null | "sleep" | "embeddings" | `webhook:${string}`;

const DEFAULT_EMB_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_EMB_OPENAI_MODEL = "text-embedding-3-small";
const DEFAULT_EMB_OLLAMA_BASE_URL = "http://localhost:11434/v1";
const DEFAULT_EMB_OLLAMA_MODEL = "nomic-embed-text";

const SLEEP_SCHEDULE_ORDER: readonly { value: AutoSleepInterval; label: string }[] = [
  { value: "24h", label: "Every 24h" },
  { value: "12h", label: "Every 12h" },
  { value: "7d", label: "Every 7d" },
  { value: "manual", label: "Manual only" },
];

function formatRowProviderName(provider: string | null | undefined): string {
  if ((provider ?? "").toLowerCase() === "ollama") return "Ollama (local)";
  return formatProviderDisplayName(provider);
}

function findByTestId(root: HTMLElement | null, testId: string): HTMLElement | null {
  if (!root) return null;
  if (typeof root.querySelector === "function") {
    const escaped = testId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const found = root.querySelector<HTMLElement>(`[data-testid="${escaped}"]`);
    if (found) return found;
  }
  const stack: Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.shift();
    if (node?.nodeType !== 1) continue;
    const el = node as HTMLElement;
    if (el.getAttribute("data-testid") === testId) return el;
    if (el.childNodes.length > 0) stack.unshift(...el.childNodes);
  }
  return null;
}

function findFirstFocusableField(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null;
  if (typeof root.querySelector === "function") {
    try {
      const found = root.querySelector<HTMLElement>(
        'select:not(:disabled), input:not(:disabled):not([type="hidden"]), textarea:not(:disabled)',
      );
      if (found) return found;
    } catch {
      // Fallback for minimal test DOM shims without :not() selector support.
    }
  }
  const stack: Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.shift();
    if (node?.nodeType !== 1) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    const isDisabled =
      ("disabled" in el && Boolean((el as HTMLInputElement).disabled)) ||
      el.hasAttribute("disabled");
    const isHidden = tag === "input" && el.getAttribute("type") === "hidden";
    if ((tag === "select" || tag === "input" || tag === "textarea") && !isDisabled && !isHidden) {
      return el;
    }
    if (el.childNodes.length > 0) stack.unshift(...el.childNodes);
  }
  return null;
}

function drawerTestIdFor(drawer: Exclude<ActiveDrawer, null>): string {
  if (drawer === "sleep") return "drawer-sleep";
  if (drawer === "embeddings") return "drawer-embeddings";
  if (drawer === "webhook-new") return "drawer-webhook-new";
  return `drawer-webhook-${drawer.slice("webhook:".length)}`;
}

function focusReturnTrigger(
  root: HTMLElement | null,
  closedDrawer: Exclude<ActiveDrawer, null>,
  webhookCount: number,
): boolean {
  const candidates: string[] = [];
  if (closedDrawer === "sleep") {
    candidates.push("cred-sleep-edit-btn", "cred-sleep-add-btn");
  } else if (closedDrawer === "embeddings") {
    candidates.push("cred-embeddings-edit-btn", "cred-embeddings-add-btn");
  } else if (closedDrawer === "webhook-new") {
    if (webhookCount > 0) {
      candidates.push("webhook-add-btn", "cred-webhooks-add-btn");
    } else {
      candidates.push("cred-webhooks-add-btn", "webhook-add-btn");
    }
  } else {
    const webhookId = closedDrawer.slice("webhook:".length);
    candidates.push(
      `cred-webhook-edit-${webhookId}`,
      webhookCount > 0 ? "webhook-add-btn" : "cred-webhooks-add-btn",
      "cred-webhooks-add-btn",
      "webhook-add-btn",
    );
  }
  for (const id of candidates) {
    const el = findByTestId(root, id);
    if (el && typeof el.focus === "function") {
      el.focus();
      return true;
    }
  }
  return false;
}

function formatEnvVarsList(vars: readonly string[]): string {
  return vars.length > 0 ? vars.join(", ") : "environment variable";
}

function detectChannelFromUrl(url: string): VaultWebhookChannel | null {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === "smtp:" || parsed.protocol === "smtps:") return "email";
    const host = parsed.hostname.toLowerCase();
    if (host === "api.telegram.org" || /\/bot[^/]+\/sendMessage\/?$/i.test(parsed.pathname)) {
      return "telegram";
    }
    if (host === "ntfy.sh" || host.endsWith(".ntfy.sh")) return "ntfy";
    if (host === "hooks.slack.com" || host.endsWith(".slack.com")) return "slack";
    if (
      host === "discord.com" ||
      host.endsWith(".discord.com") ||
      host === "discordapp.com" ||
      host.endsWith(".discordapp.com")
    ) {
      return "discord";
    }
    return "generic";
  } catch {
    return null;
  }
}

function webhookUrlPlaceholder(channel: VaultWebhookChannel): string {
  switch (channel) {
    case "slack":
      return "https://hooks.slack.com/services/...";
    case "discord":
      return "https://discord.com/api/webhooks/...";
    case "telegram":
      return "https://api.telegram.org/bot<token>/sendMessage?chat_id=<chat_id>";
    case "ntfy":
      return "https://ntfy.sh/my-loredesk-topic";
    case "email":
      return "smtps://user:pass@smtp.example.com:465?from=bot@example.com&to=you@example.com";
    case "generic":
      return "https://hooks.example.com/loredesk";
  }
}

function defaultEmbDefaultsFor(provider: string): { baseUrl: string; model: string } {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "ollama") {
    return { baseUrl: DEFAULT_EMB_OLLAMA_BASE_URL, model: DEFAULT_EMB_OLLAMA_MODEL };
  }
  if (normalized === "openai") {
    return { baseUrl: DEFAULT_EMB_OPENAI_BASE_URL, model: DEFAULT_EMB_OPENAI_MODEL };
  }
  return { baseUrl: "", model: "" };
}

export function VaultCredentialsSection({ api, readOnly = false }: VaultCredentialsSectionProps) {
  const baseId = useId();
  const detailsDrawerId = `${baseId}-vault-details`;

  const [loading, setLoading] = useState(!readOnly);
  const [restricted, setRestricted] = useState(readOnly);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [credentials, setCredentials] = useState<VaultCredentialsResponse | null>(null);

  // Top vault strip disclosure — collapsed by default
  const [detailsOpen, setDetailsOpen] = useState(false);

  // Single-focus inline drawer & remove confirmation state
  const [openDrawer, setOpenDrawer] = useState<ActiveDrawer>(null);
  const [confirmRemove, setConfirmRemove] = useState<ConfirmRemoveTarget>(null);

  // Sleep Mode drawer + test state
  const [sleepProvider, setSleepProvider] = useState<SleepProviderPreset>("openai");
  const [sleepModel, setSleepModel] = useState(SLEEP_PROVIDER_PRESETS.openai.model);
  const [sleepBaseUrl, setSleepBaseUrl] = useState(SLEEP_PROVIDER_PRESETS.openai.baseUrl);
  const [sleepDrafts, setSleepDrafts] = useState<
    Partial<Record<SleepProviderPreset, { model: string; baseUrl: string }>>
  >({});
  const [sleepSecret, setSleepSecret] = useState("");
  const [sleepSchedule, setSleepSchedule] = useState<AutoSleepInterval>("24h");
  const [sleepSaving, setSleepSaving] = useState(false);
  const [sleepTesting, setSleepTesting] = useState(false);
  const [sleepRemoving, setSleepRemoving] = useState(false);
  const [sleepTestResult, setSleepTestResult] = useState<SleepTestResponse | null>(null);
  const [sleepError, setSleepError] = useState<string | null>(null);

  // Embeddings drawer + test state
  const [embProvider, setEmbProvider] = useState("openai");
  const [embModel, setEmbModel] = useState(DEFAULT_EMB_OPENAI_MODEL);
  const [embBaseUrl, setEmbBaseUrl] = useState(DEFAULT_EMB_OPENAI_BASE_URL);
  const [embDrafts, setEmbDrafts] = useState<
    Partial<Record<string, { model: string; baseUrl: string }>>
  >({});
  const [embSecret, setEmbSecret] = useState("");
  const [embSaving, setEmbSaving] = useState(false);
  const [embTesting, setEmbTesting] = useState(false);
  const [embRemoving, setEmbRemoving] = useState(false);
  const [embTestResult, setEmbTestResult] = useState<SleepTestResponse | null>(null);
  const [embError, setEmbError] = useState<string | null>(null);
  const [pickerResetKey, setPickerResetKey] = useState(0);

  // Webhook drawer + test state
  const [webhookChannel, setWebhookChannel] = useState<VaultWebhookChannel>("slack");
  const [webhookChannelTouched, setWebhookChannelTouched] = useState(false);
  const [webhookLabel, setWebhookLabel] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEvents, setWebhookEvents] = useState<string[]>([
    ...DEFAULT_SIMPLIFIED_WEBHOOK_EVENTS,
  ]);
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

  const credListRef = useRef<HTMLElement | null>(null);
  const hasMountedDrawerEffectRef = useRef(false);
  const prevDrawerRef = useRef<ActiveDrawer>(null);
  const lastClosedDrawerRef = useRef<Exclude<ActiveDrawer, null> | null>(null);

  useLayoutEffect(() => {
    const prev = prevDrawerRef.current;
    prevDrawerRef.current = openDrawer;

    if (!hasMountedDrawerEffectRef.current) {
      hasMountedDrawerEffectRef.current = true;
      return;
    }

    const root = credListRef.current;
    if (!root) return;

    if (openDrawer !== null) {
      lastClosedDrawerRef.current = null;
      if (openDrawer !== prev) {
        const drawerEl = findByTestId(root, drawerTestIdFor(openDrawer));
        const firstField = findFirstFocusableField(drawerEl);
        if (firstField && typeof firstField.focus === "function") {
          firstField.focus();
        }
      }
      return;
    }

    if (prev !== null) {
      lastClosedDrawerRef.current = prev;
      focusReturnTrigger(root, prev, webhookItems.length);
      return;
    }

    // After save/remove reloads credentials (closeAllDrawers -> loadVault), restore focus
    // when the previously focused trigger unmounted and focus dropped back to body.
    const pending = lastClosedDrawerRef.current;
    if (pending !== null) {
      const doc = typeof document !== "undefined" ? document : null;
      const active = doc?.activeElement ?? null;
      const isLostToBody =
        !active ||
        active === doc?.body ||
        (typeof active.isConnected === "boolean" && !active.isConnected);
      if (isLostToBody) {
        focusReturnTrigger(root, pending, webhookItems.length);
      }
      lastClosedDrawerRef.current = null;
    }
  }, [openDrawer, credentials, webhookItems.length]);

  const closeAllDrawers = () => {
    setOpenDrawer(null);
    setConfirmRemove(null);
    setSleepError(null);
    setEmbError(null);
    setWebhookError(null);
    setSleepDrafts({});
    setEmbDrafts({});
    setPickerResetKey((k) => k + 1);
  };

  // --- Sleep Mode handlers ---

  const openSleepDrawer = () => {
    if (openDrawer === "sleep") {
      closeAllDrawers();
      return;
    }
    const provider: SleepProviderPreset = sleepCred?.provider ?? "openai";
    const preset = SLEEP_PROVIDER_PRESETS[provider];
    const initialModel = sleepCred?.model ?? preset.model;
    const initialBaseUrl = sleepCred?.base_url ?? preset.baseUrl;
    setSleepProvider(provider);
    setSleepModel(initialModel);
    setSleepBaseUrl(initialBaseUrl);
    setSleepDrafts({ [provider]: { model: initialModel, baseUrl: initialBaseUrl } });
    setSleepSecret("");
    setSleepSchedule(sleepCred?.auto_sleep_interval ?? "24h");
    setSleepError(null);
    setConfirmRemove(null);
    setPickerResetKey((k) => k + 1);
    setOpenDrawer("sleep");
  };

  const handleSleepProviderChange = (next: SleepProviderPreset) => {
    const savedDraft = sleepDrafts[next];
    setSleepDrafts((prev) => ({
      ...prev,
      [sleepProvider]: { model: sleepModel, baseUrl: sleepBaseUrl },
    }));
    setSleepProvider(next);
    setSleepSecret("");
    setSleepError(null);
    const preset = SLEEP_PROVIDER_PRESETS[next];
    if (savedDraft !== undefined) {
      setSleepBaseUrl(savedDraft.baseUrl);
      setSleepModel(savedDraft.model);
    } else if (sleepCred?.configured && sleepCred.provider === next) {
      setSleepBaseUrl(sleepCred.base_url ?? preset.baseUrl);
      setSleepModel(sleepCred.model ?? preset.model);
    } else {
      setSleepBaseUrl(preset.baseUrl);
      setSleepModel(preset.model);
    }
  };

  const resolvedSleepBaseUrl = sleepBaseUrl.trim() || SLEEP_PROVIDER_PRESETS[sleepProvider].baseUrl;
  const canKeepExistingSleepSecret = Boolean(
    sleepCred?.stored_in_vault &&
      sleepCred.masked_hint !== null &&
      sleepCred.provider === sleepProvider &&
      sameUrlOrigin(sleepCred.base_url, resolvedSleepBaseUrl),
  );

  const showSleepBaseUrl =
    sleepProvider === "ollama" ||
    sleepProvider === "custom" ||
    (sleepBaseUrl.trim() !== "" &&
      sleepBaseUrl.trim() !== SLEEP_PROVIDER_PRESETS[sleepProvider].baseUrl);

  const handleSleepTest = async () => {
    if (sleepTesting) return;
    setSleepTesting(true);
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

  const handleSleepSave = async () => {
    if (sleepSaving || sleepRemoving) return;
    const preset = SLEEP_PROVIDER_PRESETS[sleepProvider];
    const baseUrl = resolvedSleepBaseUrl.trim();
    const model = sleepModel.trim();
    const secret = sleepSecret.trim();

    if (!baseUrl) {
      setSleepError("Base URL is required.");
      return;
    }
    if (!model) {
      setSleepError("Model is required.");
      return;
    }
    if (preset.requiresSecret && secret === "" && !canKeepExistingSleepSecret) {
      setSleepError(`API key is required for ${preset.label}.`);
      return;
    }

    setPickerResetKey((k) => k + 1);
    setSleepSaving(true);
    setSleepError(null);
    try {
      const payload: VaultPutSleepLlmInput = {
        provider: sleepProvider,
        base_url: baseUrl,
        model,
        auto_sleep_interval: sleepSchedule,
        ...(secret !== ""
          ? { secret, keep_existing_secret: false }
          : canKeepExistingSleepSecret
            ? { keep_existing_secret: true }
            : { keep_existing_secret: false }),
      };
      await api.putVaultCredential("sleep_llm", payload);
      setSleepSecret("");
      setSleepTestResult(null);
      closeAllDrawers();
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setSleepError(formatApiError(err, { fallback: "Failed to save Sleep Mode credential." }));
    } finally {
      setSleepSaving(false);
    }
  };

  const handleSleepRemove = async () => {
    if (sleepRemoving || sleepSaving) return;
    setPickerResetKey((k) => k + 1);
    setSleepRemoving(true);
    setSleepError(null);
    try {
      await api.deleteVaultCredential("sleep_llm");
      setSleepTestResult(null);
      closeAllDrawers();
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setSleepError(formatApiError(err, { fallback: "Could not remove Sleep Mode credential." }));
    } finally {
      setSleepRemoving(false);
    }
  };

  // --- Embeddings handlers ---

  const openEmbeddingsDrawer = () => {
    if (openDrawer === "embeddings") {
      closeAllDrawers();
      return;
    }
    const rawProvider = (embCred?.provider ?? "openai").trim().toLowerCase();
    const provider =
      rawProvider === "openai" || rawProvider === "ollama" || rawProvider === "custom"
        ? rawProvider
        : "custom";
    const defaults = defaultEmbDefaultsFor(provider);
    const initialModel = embCred?.model ?? defaults.model;
    const initialBaseUrl = embCred?.base_url ?? defaults.baseUrl;
    setEmbProvider(provider);
    setEmbModel(initialModel);
    setEmbBaseUrl(initialBaseUrl);
    setEmbDrafts({ [provider]: { model: initialModel, baseUrl: initialBaseUrl } });
    setEmbSecret("");
    setEmbError(null);
    setConfirmRemove(null);
    setPickerResetKey((k) => k + 1);
    setOpenDrawer("embeddings");
  };

  const handleEmbProviderChange = (next: string) => {
    const savedDraft = embDrafts[next];
    setEmbDrafts((prev) => ({
      ...prev,
      [embProvider]: { model: embModel, baseUrl: embBaseUrl },
    }));
    setEmbProvider(next);
    setEmbSecret("");
    setEmbError(null);
    const defaults = defaultEmbDefaultsFor(next);
    if (savedDraft !== undefined) {
      setEmbBaseUrl(savedDraft.baseUrl);
      setEmbModel(savedDraft.model);
    } else if (embCred?.configured && (embCred.provider ?? "").trim().toLowerCase() === next) {
      setEmbBaseUrl(embCred.base_url ?? defaults.baseUrl);
      setEmbModel(embCred.model ?? defaults.model);
    } else {
      setEmbBaseUrl(defaults.baseUrl);
      setEmbModel(defaults.model);
    }
  };

  const normalizedEmbProvider: SleepProviderPreset =
    embProvider === "openai" || embProvider === "ollama" ? embProvider : "custom";
  const resolvedEmbPickerBaseUrl =
    embBaseUrl.trim() || defaultEmbDefaultsFor(normalizedEmbProvider).baseUrl;
  const showEmbReembedHint = Boolean(
    embCred?.configured &&
      ((embCred.provider ?? "").trim().toLowerCase() !== embProvider.trim().toLowerCase() ||
        (embCred.model ?? "").trim() !== embModel.trim()),
  );

  const resolvedEmbBaseUrl =
    embBaseUrl.trim() || defaultEmbDefaultsFor(embProvider).baseUrl || DEFAULT_EMB_OPENAI_BASE_URL;
  const canKeepExistingEmbSecret = Boolean(
    embCred?.stored_in_vault &&
      embCred.masked_hint !== null &&
      (embCred.provider ?? "").trim().toLowerCase() === embProvider.trim().toLowerCase() &&
      sameUrlOrigin(embCred.base_url ?? DEFAULT_EMB_OPENAI_BASE_URL, resolvedEmbBaseUrl),
  );

  const showEmbBaseUrl =
    embProvider === "ollama" ||
    embProvider === "custom" ||
    (embBaseUrl.trim() !== "" && embBaseUrl.trim() !== DEFAULT_EMB_OPENAI_BASE_URL);

  const handleEmbeddingsTest = async () => {
    if (embTesting) return;
    setEmbTesting(true);
    setEmbTestResult(null);
    try {
      const res = await api.testEmbeddingsCredential({ use_saved_secret: true });
      setEmbTestResult(res);
    } catch (err: unknown) {
      setEmbTestResult({
        ok: false,
        error: formatApiError(err, { fallback: "Connection test failed." }),
      });
    } finally {
      setEmbTesting(false);
    }
  };

  const handleEmbeddingsSave = async () => {
    if (embSaving || embRemoving) return;
    const provider = embProvider.trim();
    const model = embModel.trim();
    const baseUrl = embBaseUrl.trim() || defaultEmbDefaultsFor(provider).baseUrl;
    const secret = embSecret.trim();

    if (!provider) {
      setEmbError("Provider is required.");
      return;
    }
    if (!model) {
      setEmbError("Model is required.");
      return;
    }
    if ((provider === "ollama" || provider === "custom") && !baseUrl) {
      setEmbError("Base URL is required.");
      return;
    }
    const requiresKey = provider.toLowerCase() !== "ollama" && provider.toLowerCase() !== "custom";
    if (requiresKey && secret === "" && !canKeepExistingEmbSecret) {
      setEmbError("API key is required for this embeddings provider.");
      return;
    }

    setPickerResetKey((k) => k + 1);
    setEmbSaving(true);
    setEmbError(null);
    try {
      const payload: VaultPutEmbeddingsApiInput = {
        provider,
        ...(baseUrl ? { base_url: baseUrl } : {}),
        model,
        ...(secret !== ""
          ? { secret, keep_existing_secret: false }
          : canKeepExistingEmbSecret
            ? { keep_existing_secret: true }
            : { keep_existing_secret: false }),
      };
      await api.putVaultCredential("embeddings_api", payload);
      setEmbSecret("");
      setEmbTestResult(null);
      closeAllDrawers();
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setEmbError(formatApiError(err, { fallback: "Failed to save embeddings credential." }));
    } finally {
      setEmbSaving(false);
    }
  };

  const handleEmbeddingsRemove = async () => {
    if (embRemoving || embSaving) return;
    setPickerResetKey((k) => k + 1);
    setEmbRemoving(true);
    setEmbError(null);
    try {
      await api.deleteVaultCredential("embeddings_api");
      setEmbTestResult(null);
      closeAllDrawers();
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setEmbError(formatApiError(err, { fallback: "Failed to remove embeddings credential." }));
    } finally {
      setEmbRemoving(false);
    }
  };

  // --- Webhook handlers ---

  const openAddWebhookDrawer = () => {
    if (openDrawer === "webhook-new") {
      closeAllDrawers();
      return;
    }
    setWebhookChannel("slack");
    setWebhookChannelTouched(false);
    setWebhookLabel("");
    setWebhookUrl("");
    setWebhookEvents([...DEFAULT_SIMPLIFIED_WEBHOOK_EVENTS]);
    setWebhookError(null);
    setConfirmRemove(null);
    setOpenDrawer("webhook-new");
  };

  const openEditWebhookDrawer = (item: VaultWebhookMetadata) => {
    const key: ActiveDrawer = `webhook:${item.id}`;
    if (openDrawer === key) {
      closeAllDrawers();
      return;
    }
    setWebhookChannel(item.channel);
    setWebhookChannelTouched(true);
    setWebhookLabel(item.label);
    setWebhookUrl("");
    setWebhookEvents([...item.events]);
    setWebhookError(null);
    setConfirmRemove(null);
    setOpenDrawer(key);
  };

  const handleWebhookUrlInput = (nextUrl: string) => {
    setWebhookUrl(nextUrl);
    if (!webhookChannelTouched) {
      const detected = detectChannelFromUrl(nextUrl);
      if (detected) setWebhookChannel(detected);
    }
  };

  const handleWebhookSave = async (editingItem: VaultWebhookMetadata | null) => {
    if (webhookSaving || webhookRemovingId !== null) return;
    const label = webhookLabel.trim();
    const url = webhookUrl.trim();
    if (!label) {
      setWebhookError("Channel / label is required.");
      return;
    }
    if (!editingItem && !url) {
      setWebhookError("Webhook URL is required.");
      return;
    }

    setWebhookSaving(true);
    setWebhookError(null);
    try {
      const payload: VaultPutWebhookInput = {
        ...(editingItem ? { id: editingItem.id } : {}),
        label,
        channel: webhookChannel,
        ...(url !== ""
          ? { url, keep_existing_url: false }
          : editingItem
            ? { keep_existing_url: true }
            : {}),
        events: webhookEvents,
      };
      await api.putVaultCredential("webhook", payload);
      setWebhookUrl("");
      closeAllDrawers();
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
          error: formatApiError(err, { fallback: "Webhook test failed." }),
        },
      }));
    } finally {
      setWebhookTestingId(null);
    }
  };

  const handleWebhookRemove = async (id: string) => {
    if (webhookRemovingId !== null || webhookSaving) return;
    setWebhookRemovingId(id);
    setWebhookError(null);
    try {
      await api.deleteVaultWebhook(id);
      setWebhookTestResults((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      closeAllDrawers();
      await loadVault({ silent: true });
    } catch (err: unknown) {
      setWebhookError(formatApiError(err, { fallback: "Failed to remove webhook." }));
    } finally {
      setWebhookRemovingId(null);
    }
  };

  const renderWebhookDrawer = (editingItem: VaultWebhookMetadata | null) => {
    const isNew = editingItem === null;
    const prefix = isNew ? `${baseId}-wh-new` : `${baseId}-wh-${editingItem.id}`;
    const confirmKey: ConfirmRemoveTarget = editingItem ? `webhook:${editingItem.id}` : null;
    const isConfirming = editingItem !== null && confirmRemove === confirmKey;
    const isRemoving = editingItem !== null && webhookRemovingId === editingItem.id;

    return (
      <form
        class="cred-drawer"
        data-testid={isNew ? "drawer-webhook-new" : `drawer-webhook-${editingItem.id}`}
        onSubmit={(e) => {
          e.preventDefault();
          void handleWebhookSave(editingItem);
        }}
      >
        {webhooksCred?.env_override.active && (
          <p class="env-note">
            Overridden by{" "}
            <span class="mono">{formatEnvVarsList(webhooksCred.env_override.vars)}</span> in your
            environment. Changes saved here stay encrypted in the vault underneath.
          </p>
        )}

        <div class="vault-form-grid">
          <div class="vault-field">
            <label class="vault-drawer-label" for={`${prefix}-channel`}>
              Target
            </label>
            <select
              id={`${prefix}-channel`}
              class="vault-drawer-select"
              value={webhookChannel}
              onChange={(e) => {
                setWebhookChannel(e.currentTarget.value as VaultWebhookChannel);
                setWebhookChannelTouched(true);
              }}
            >
              <option value="slack">Slack</option>
              <option value="discord">Discord</option>
              <option value="telegram">Telegram</option>
              <option value="ntfy">ntfy</option>
              <option value="email">Email (SMTP)</option>
              <option value="generic">Generic JSON</option>
            </select>
          </div>

          <div class="vault-field">
            <label class="vault-drawer-label" for={`${prefix}-label`}>
              Channel / label
            </label>
            <input
              id={`${prefix}-label`}
              class="vault-drawer-input"
              type="text"
              value={webhookLabel}
              placeholder="#loredesk-brief"
              autocomplete="off"
              onInput={(e) => setWebhookLabel(e.currentTarget.value)}
            />
          </div>

          <div class="vault-field full">
            <label class="vault-drawer-label" for={`${prefix}-url`}>
              Webhook URL
            </label>
            <input
              id={`${prefix}-url`}
              class="vault-drawer-input mono"
              type="password"
              value={webhookUrl}
              placeholder={
                editingItem
                  ? editingItem.masked_hint
                    ? `Leave blank to keep ${editingItem.masked_hint}`
                    : "Leave blank to keep saved URL"
                  : webhookUrlPlaceholder(webhookChannel)
              }
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => handleWebhookUrlInput(e.currentTarget.value)}
            />
          </div>

          <div class="vault-field full">
            <span class="vault-drawer-label">Events</span>
            <div class="check-row">
              {WEBHOOK_EVENT_CHOICES.map((choice) => {
                const checked = webhookEvents.includes(choice.value);
                return (
                  <label key={choice.value} class="check-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setWebhookEvents((prev) =>
                          toggleWebhookEventSelection(prev, choice.value, e.currentTarget.checked),
                        )
                      }
                    />
                    <span>{choice.label}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        {webhookError && (
          <p class="vault-drawer-error" role="alert">
            {webhookError}
          </p>
        )}

        <div class="drawer-footer">
          <div class="drawer-footer-left">
            <button
              type="submit"
              class="vault-btn vault-btn-primary"
              disabled={webhookSaving || isRemoving}
            >
              {webhookSaving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              class="vault-btn vault-btn-ghost"
              disabled={webhookSaving || isRemoving}
              onClick={closeAllDrawers}
            >
              Cancel
            </button>
          </div>

          {editingItem && (
            <div>
              {!isConfirming ? (
                <button
                  type="button"
                  class="vault-btn vault-btn-danger-ghost"
                  disabled={webhookSaving || isRemoving}
                  onClick={() => setConfirmRemove(confirmKey)}
                  data-testid={`drawer-webhook-remove-${editingItem.id}`}
                >
                  Remove
                </button>
              ) : (
                <span
                  class="remove-confirm"
                  role="alert"
                  data-testid={`confirm-webhook-${editingItem.id}`}
                >
                  <span>Remove webhook?</span>
                  <button
                    type="button"
                    class="vault-btn vault-btn-ghost"
                    disabled={isRemoving}
                    onClick={() => setConfirmRemove(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="vault-btn vault-btn-danger"
                    disabled={isRemoving}
                    onClick={() => void handleWebhookRemove(editingItem.id)}
                    data-testid={`confirm-webhook-remove-${editingItem.id}`}
                  >
                    {isRemoving ? "Removing…" : "Remove"}
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
      </form>
    );
  };

  if (restricted) {
    return (
      <div class="vault-section" data-testid="vault-restricted">
        <section class="vault-strip" aria-label="Local Vault access restricted">
          <div class="vault-strip-bar">
            <div class="vault-strip-left">
              <span class="vault-strip-primary">
                <span class="vault-lock" aria-hidden="true">
                  <IconLock size={15} />
                </span>
                <span class="vault-strip-title">Local Vault</span>
              </span>
              <span class="vault-dot-sep vault-sep" aria-hidden="true">
                ·
              </span>
              <span class="vault-strip-sub">
                Local vault credentials are only accessible to local human administrators.
              </span>
            </div>
          </div>
        </section>
      </div>
    );
  }

  if (loading && !vaultStatus) {
    return <TurningPages label="Loading Local Vault..." />;
  }

  const sleepMetaText = sleepCred?.configured
    ? [
        formatRowProviderName(sleepCred.provider),
        sleepCred.model,
        formatAutoSleepLabel(sleepCred.auto_sleep_interval),
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ")
    : null;

  const embMetaText = embCred?.configured
    ? [formatRowProviderName(embCred.provider), embCred.model]
        .filter((part): part is string => Boolean(part))
        .join(" · ")
    : null;

  return (
    <div class="vault-section" data-testid="vault-credentials-panel">
      {loadError && (
        <div
          class="vault-inline-banner error vault-load-error"
          role="alert"
          data-testid="vault-load-error"
        >
          <span>{loadError}</span>
          <button
            type="button"
            class="vault-btn vault-btn-secondary"
            onClick={() => void loadVault()}
          >
            Retry
          </button>
        </div>
      )}

      {/* 1. Calm 1-line Local Vault Strip */}
      {vaultStatus && (
        <section class="vault-strip" aria-label="Local Vault status" data-testid="vault-strip">
          <div class="vault-strip-bar">
            <div class="vault-strip-left">
              <span class="vault-strip-primary">
                <span class="vault-lock" aria-hidden="true">
                  <IconLock size={15} />
                </span>
                <span class="vault-strip-dot" aria-hidden="true" />
                <span class="vault-strip-title">Local Vault</span>
              </span>
              <span class="vault-dot-sep vault-sep" aria-hidden="true">
                ·
              </span>
              <span class="vault-strip-sub">Encrypted ({vaultBackendShortName(vaultStatus)})</span>
            </div>

            <button
              type="button"
              class="vault-details-btn"
              aria-expanded={detailsOpen}
              aria-controls={detailsDrawerId}
              onClick={() => setDetailsOpen((prev) => !prev)}
              data-testid="vault-details-toggle"
            >
              <span>Details</span>
              <span class="vault-details-chevron" aria-hidden="true">
                <IconChevronDown size={13} />
              </span>
            </button>
          </div>

          <div
            class="vault-details"
            id={detailsDrawerId}
            hidden={!detailsOpen}
            data-testid="vault-details-drawer"
          >
            <div class="vault-detail-line">
              <span class="vault-detail-label">Storage</span>
              <span class="vault-detail-val mono">
                AES-256-GCM · {vaultStatus.vault_path_hint} ({vaultStatus.vault_permissions})
              </span>
            </div>
            <div class="vault-detail-line">
              <span class="vault-detail-label">Master key</span>
              <span class="vault-detail-val">{vaultBackendDetailDescription(vaultStatus)}</span>
            </div>
            <div class="vault-detail-line">
              <span class="vault-detail-label">Guarantees</span>
              <span class="vault-detail-val">
                Outside lore.db · Excluded from loredesk clone · Write-only, never returned to
                browser
              </span>
            </div>
          </div>
        </section>
      )}

      {/* 2. Section label + Single Flat Grouped Credentials List */}
      <div class="vault-section-head">
        <span class="vault-section-label">Credentials</span>
      </div>

      <section
        ref={credListRef}
        class="cred-list"
        aria-label="Stored credentials"
        data-testid="cred-list"
      >
        {/* Row 1: Sleep Mode */}
        <div class="cred-item" data-testid="cred-row-sleep">
          <div class="cred-row">
            <div class="cred-main">
              <div class="cred-title-line">
                <span class="cred-name">Sleep Mode</span>
                {sleepCred?.env_override.active && (
                  <span
                    class="vault-env-pill"
                    title={`Overridden by ${formatEnvVarsList(sleepCred.env_override.vars)} in environment`}
                    data-testid="cred-sleep-env-pill"
                  >
                    Env var
                  </span>
                )}
              </div>

              {sleepCred?.configured && sleepMetaText ? (
                <div class="cred-meta">
                  <span>{sleepMetaText}</span>
                  {sleepCred.masked_hint && (
                    <>
                      <span class="vault-dot-sep" aria-hidden="true">
                        ·
                      </span>
                      <span class="secret-tail">{sleepCred.masked_hint}</span>
                    </>
                  )}
                  {sleepTestResult && (
                    <span
                      class={`test-feedback${sleepTestResult.ok ? "" : " is-error"}`}
                      role="status"
                      data-testid="cred-sleep-test-feedback"
                    >
                      {sleepTestResult.ok
                        ? `· Connected (${sleepTestResult.latency_ms} ms)`
                        : `· ${sleepTestResult.error}`}
                    </span>
                  )}
                </div>
              ) : (
                <div class="cred-meta empty">
                  <span>Not configured</span>
                </div>
              )}
            </div>

            {(sleepCred?.configured || openDrawer !== "sleep") && (
              <div
                class={`cred-actions${!sleepCred?.configured || openDrawer === "sleep" ? " single" : ""}`}
              >
                {sleepCred?.configured ? (
                  <>
                    <button
                      type="button"
                      class="vault-btn vault-btn-ghost"
                      disabled={sleepTesting}
                      onClick={() => void handleSleepTest()}
                      data-testid="cred-sleep-test-btn"
                    >
                      {sleepTesting ? "Testing…" : "Test"}
                    </button>
                    {openDrawer !== "sleep" && (
                      <button
                        type="button"
                        class="vault-btn vault-btn-secondary"
                        aria-expanded={false}
                        onClick={openSleepDrawer}
                        data-testid="cred-sleep-edit-btn"
                      >
                        Edit
                      </button>
                    )}
                  </>
                ) : (
                  openDrawer !== "sleep" && (
                    <button
                      type="button"
                      class="vault-btn vault-btn-secondary"
                      aria-expanded={false}
                      onClick={openSleepDrawer}
                      data-testid="cred-sleep-add-btn"
                    >
                      Add
                    </button>
                  )
                )}
              </div>
            )}
          </div>

          {openDrawer === "sleep" && (
            <form
              class="cred-drawer"
              data-testid="drawer-sleep"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSleepSave();
              }}
            >
              {sleepCred?.env_override.active && (
                <p class="env-note">
                  Overridden by{" "}
                  <span class="mono">{formatEnvVarsList(sleepCred.env_override.vars)}</span> in your
                  environment. Changes saved here stay encrypted in the vault underneath.
                </p>
              )}

              <div class="vault-form-grid vault-form-grid-models">
                <div class="vault-field">
                  <label class="vault-drawer-label" for={`${baseId}-sleep-provider`}>
                    Provider
                  </label>
                  <select
                    id={`${baseId}-sleep-provider`}
                    class="vault-drawer-select"
                    value={sleepProvider}
                    onChange={(e) =>
                      handleSleepProviderChange(e.currentTarget.value as SleepProviderPreset)
                    }
                  >
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="ollama">Ollama (local)</option>
                    <option value="custom">Custom OpenAI-compatible</option>
                  </select>
                </div>

                <VaultModelPicker
                  idPrefix={`${baseId}-sleep-model`}
                  purpose="sleep"
                  purposeLabel="Sleep Mode"
                  provider={sleepProvider}
                  baseUrl={resolvedSleepBaseUrl}
                  apiKey={sleepSecret}
                  value={sleepModel}
                  onChange={setSleepModel}
                  api={api}
                  readOnly={readOnly}
                  resetKey={pickerResetKey}
                />

                {showSleepBaseUrl && (
                  <div class="vault-field full">
                    <label class="vault-drawer-label" for={`${baseId}-sleep-base-url`}>
                      Base URL
                    </label>
                    <input
                      id={`${baseId}-sleep-base-url`}
                      class="vault-drawer-input mono"
                      type="url"
                      value={sleepBaseUrl}
                      placeholder={SLEEP_PROVIDER_PRESETS[sleepProvider].baseUrlPlaceholder}
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setSleepBaseUrl(e.currentTarget.value)}
                    />
                  </div>
                )}

                {sleepProvider !== "ollama" && (
                  <div class="vault-field">
                    <label class="vault-drawer-label" for={`${baseId}-sleep-key`}>
                      API key
                    </label>
                    <input
                      id={`${baseId}-sleep-key`}
                      class="vault-drawer-input mono"
                      type="password"
                      value={sleepSecret}
                      placeholder={
                        canKeepExistingSleepSecret && sleepCred?.masked_hint
                          ? `Leave blank to keep ${sleepCred.masked_hint}`
                          : SLEEP_PROVIDER_PRESETS[sleepProvider].placeholder
                      }
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setSleepSecret(e.currentTarget.value)}
                    />
                  </div>
                )}

                <div class={`vault-field${sleepProvider === "ollama" ? " full" : ""}`}>
                  <label class="vault-drawer-label" for={`${baseId}-sleep-schedule`}>
                    Auto-sleep
                  </label>
                  <select
                    id={`${baseId}-sleep-schedule`}
                    class="vault-drawer-select"
                    value={sleepSchedule}
                    onChange={(e) => setSleepSchedule(e.currentTarget.value as AutoSleepInterval)}
                  >
                    {SLEEP_SCHEDULE_ORDER.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {sleepError && (
                <p class="vault-drawer-error" role="alert">
                  {sleepError}
                </p>
              )}

              <div class="drawer-footer">
                <div class="drawer-footer-left">
                  <button
                    type="submit"
                    class="vault-btn vault-btn-primary"
                    disabled={sleepSaving || sleepRemoving}
                  >
                    {sleepSaving ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    class="vault-btn vault-btn-ghost"
                    disabled={sleepSaving || sleepRemoving}
                    onClick={closeAllDrawers}
                  >
                    Cancel
                  </button>
                </div>

                {sleepCred?.stored_in_vault && (
                  <div>
                    {confirmRemove !== "sleep" ? (
                      <button
                        type="button"
                        class="vault-btn vault-btn-danger-ghost"
                        disabled={sleepSaving || sleepRemoving}
                        onClick={() => setConfirmRemove("sleep")}
                        data-testid="drawer-sleep-remove"
                      >
                        Remove
                      </button>
                    ) : (
                      <span class="remove-confirm" role="alert" data-testid="confirm-sleep">
                        <span>Remove credential?</span>
                        <button
                          type="button"
                          class="vault-btn vault-btn-ghost"
                          disabled={sleepRemoving}
                          onClick={() => setConfirmRemove(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          class="vault-btn vault-btn-danger"
                          disabled={sleepRemoving}
                          onClick={() => void handleSleepRemove()}
                          data-testid="confirm-sleep-remove"
                        >
                          {sleepRemoving ? "Removing…" : "Remove"}
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </div>
            </form>
          )}
        </div>

        {/* Row 2: Embeddings */}
        <div class="cred-item" data-testid="cred-row-embeddings">
          <div class="cred-row">
            <div class="cred-main">
              <div class="cred-title-line">
                <span class="cred-name">Embeddings</span>
                {embCred?.env_override.active && (
                  <span
                    class="vault-env-pill"
                    title={`Overridden by ${formatEnvVarsList(embCred.env_override.vars)} in environment`}
                    data-testid="cred-embeddings-env-pill"
                  >
                    Env var
                  </span>
                )}
              </div>

              {embCred?.configured && embMetaText ? (
                <div class="cred-meta">
                  <span>{embMetaText}</span>
                  {embCred.masked_hint && (
                    <>
                      <span class="vault-dot-sep" aria-hidden="true">
                        ·
                      </span>
                      <span class="secret-tail">{embCred.masked_hint}</span>
                    </>
                  )}
                  {embTestResult && (
                    <span
                      class={`test-feedback${embTestResult.ok ? "" : " is-error"}`}
                      role="status"
                      data-testid="cred-embeddings-test-feedback"
                    >
                      {embTestResult.ok
                        ? `· Connected (${embTestResult.latency_ms} ms)`
                        : `· ${embTestResult.error}`}
                    </span>
                  )}
                </div>
              ) : (
                <div class="cred-meta empty">
                  <span>Not configured</span>
                </div>
              )}
            </div>

            {(embCred?.configured || openDrawer !== "embeddings") && (
              <div
                class={`cred-actions${!embCred?.configured || openDrawer === "embeddings" ? " single" : ""}`}
              >
                {embCred?.configured ? (
                  <>
                    <button
                      type="button"
                      class="vault-btn vault-btn-ghost"
                      disabled={embTesting}
                      onClick={() => void handleEmbeddingsTest()}
                      data-testid="cred-embeddings-test-btn"
                    >
                      {embTesting ? "Testing…" : "Test"}
                    </button>
                    {openDrawer !== "embeddings" && (
                      <button
                        type="button"
                        class="vault-btn vault-btn-secondary"
                        aria-expanded={false}
                        onClick={openEmbeddingsDrawer}
                        data-testid="cred-embeddings-edit-btn"
                      >
                        Edit
                      </button>
                    )}
                  </>
                ) : (
                  openDrawer !== "embeddings" && (
                    <button
                      type="button"
                      class="vault-btn vault-btn-secondary"
                      aria-expanded={false}
                      onClick={openEmbeddingsDrawer}
                      data-testid="cred-embeddings-add-btn"
                    >
                      Add
                    </button>
                  )
                )}
              </div>
            )}
          </div>

          {openDrawer === "embeddings" && (
            <form
              class="cred-drawer"
              data-testid="drawer-embeddings"
              onSubmit={(e) => {
                e.preventDefault();
                void handleEmbeddingsSave();
              }}
            >
              {embCred?.env_override.active && (
                <p class="env-note">
                  Overridden by{" "}
                  <span class="mono">{formatEnvVarsList(embCred.env_override.vars)}</span> in your
                  environment. Changes saved here stay encrypted in the vault underneath.
                </p>
              )}

              <div class="vault-form-grid vault-form-grid-models">
                <div class="vault-field">
                  <label class="vault-drawer-label" for={`${baseId}-emb-provider`}>
                    Provider
                  </label>
                  <select
                    id={`${baseId}-emb-provider`}
                    class="vault-drawer-select"
                    value={embProvider}
                    onChange={(e) => handleEmbProviderChange(e.currentTarget.value)}
                  >
                    <option value="openai">OpenAI</option>
                    <option value="ollama">Ollama (local)</option>
                    <option value="custom">Custom OpenAI-compatible</option>
                  </select>
                </div>

                <VaultModelPicker
                  idPrefix={`${baseId}-emb-model`}
                  purpose="embeddings"
                  purposeLabel="Embeddings"
                  provider={normalizedEmbProvider}
                  baseUrl={resolvedEmbPickerBaseUrl}
                  apiKey={embSecret}
                  value={embModel}
                  onChange={setEmbModel}
                  api={api}
                  readOnly={readOnly}
                  resetKey={pickerResetKey}
                  extraHint={
                    showEmbReembedHint
                      ? "Changing the embedding model may require re-embedding existing knowledge."
                      : null
                  }
                />

                {showEmbBaseUrl && (
                  <div class="vault-field full">
                    <label class="vault-drawer-label" for={`${baseId}-emb-base-url`}>
                      Base URL
                    </label>
                    <input
                      id={`${baseId}-emb-base-url`}
                      class="vault-drawer-input mono"
                      type="url"
                      value={embBaseUrl}
                      placeholder={
                        embProvider === "ollama"
                          ? DEFAULT_EMB_OLLAMA_BASE_URL
                          : "https://your-endpoint.local/v1"
                      }
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setEmbBaseUrl(e.currentTarget.value)}
                    />
                  </div>
                )}

                {embProvider !== "ollama" && (
                  <div class="vault-field full">
                    <label class="vault-drawer-label" for={`${baseId}-emb-key`}>
                      API key
                    </label>
                    <input
                      id={`${baseId}-emb-key`}
                      class="vault-drawer-input mono"
                      type="password"
                      value={embSecret}
                      placeholder={
                        canKeepExistingEmbSecret && embCred?.masked_hint
                          ? `Leave blank to keep ${embCred.masked_hint}`
                          : embProvider === "custom"
                            ? "Optional Bearer token"
                            : "sk-..."
                      }
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setEmbSecret(e.currentTarget.value)}
                    />
                  </div>
                )}
              </div>

              {embError && (
                <p class="vault-drawer-error" role="alert">
                  {embError}
                </p>
              )}

              <div class="drawer-footer">
                <div class="drawer-footer-left">
                  <button
                    type="submit"
                    class="vault-btn vault-btn-primary"
                    disabled={embSaving || embRemoving}
                  >
                    {embSaving ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    class="vault-btn vault-btn-ghost"
                    disabled={embSaving || embRemoving}
                    onClick={closeAllDrawers}
                  >
                    Cancel
                  </button>
                </div>

                {embCred?.stored_in_vault && (
                  <div>
                    {confirmRemove !== "embeddings" ? (
                      <button
                        type="button"
                        class="vault-btn vault-btn-danger-ghost"
                        disabled={embSaving || embRemoving}
                        onClick={() => setConfirmRemove("embeddings")}
                        data-testid="drawer-embeddings-remove"
                      >
                        Remove
                      </button>
                    ) : (
                      <span class="remove-confirm" role="alert" data-testid="confirm-embeddings">
                        <span>Remove credential?</span>
                        <button
                          type="button"
                          class="vault-btn vault-btn-ghost"
                          disabled={embRemoving}
                          onClick={() => setConfirmRemove(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          class="vault-btn vault-btn-danger"
                          disabled={embRemoving}
                          onClick={() => void handleEmbeddingsRemove()}
                          data-testid="confirm-embeddings-remove"
                        >
                          {embRemoving ? "Removing…" : "Remove"}
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </div>
            </form>
          )}
        </div>

        {/* Row 3+: Webhooks */}
        {webhookItems.length === 0 ? (
          <div class="cred-item" data-testid="cred-row-webhooks">
            <div class="cred-row">
              <div class="cred-main">
                <div class="cred-title-line">
                  <span class="cred-name">Webhooks</span>
                  {webhooksCred?.env_override.active && (
                    <span
                      class="vault-env-pill"
                      title={`Overridden by ${formatEnvVarsList(webhooksCred.env_override.vars)} in environment`}
                      data-testid="cred-webhooks-env-pill"
                    >
                      Env var
                    </span>
                  )}
                </div>
                <div class="cred-meta empty">
                  <span>Not configured</span>
                </div>
              </div>
              {openDrawer !== "webhook-new" && (
                <div class="cred-actions single">
                  <button
                    type="button"
                    class="vault-btn vault-btn-secondary"
                    aria-expanded={false}
                    onClick={openAddWebhookDrawer}
                    data-testid="cred-webhooks-add-btn"
                  >
                    Add
                  </button>
                </div>
              )}
            </div>

            {openDrawer === "webhook-new" && renderWebhookDrawer(null)}
          </div>
        ) : (
          webhookItems.map((item, idx) => {
            const drawerKey: ActiveDrawer = `webhook:${item.id}`;
            const isEditing = openDrawer === drawerKey;
            const isTesting = webhookTestingId === item.id;
            const testRes = webhookTestResults[item.id];

            return (
              <div key={item.id} class="cred-item" data-testid={`cred-row-webhook-${item.id}`}>
                <div class="cred-row">
                  <div class="cred-main">
                    <div class="cred-title-line">
                      <span class="cred-name">{idx === 0 ? "Webhooks" : "Webhook"}</span>
                      {idx === 0 && webhooksCred?.env_override.active && (
                        <span
                          class="vault-env-pill"
                          title={`Overridden by ${formatEnvVarsList(webhooksCred.env_override.vars)} in environment`}
                          data-testid="cred-webhooks-env-pill"
                        >
                          Env var
                        </span>
                      )}
                    </div>
                    <div class="cred-meta">
                      <span>
                        {formatWebhookChannelLabel(item.channel)} · {item.label}
                      </span>
                      {item.masked_hint && (
                        <>
                          <span class="vault-dot-sep" aria-hidden="true">
                            ·
                          </span>
                          <span class="secret-tail">{item.masked_hint}</span>
                        </>
                      )}
                      {testRes && (
                        <span
                          class={`test-feedback${testRes.ok ? "" : " is-error"}`}
                          role="status"
                          data-testid={`cred-webhook-test-feedback-${item.id}`}
                        >
                          {testRes.ok
                            ? `· Delivered (${testRes.latency_ms} ms)`
                            : `· ${testRes.error}`}
                        </span>
                      )}
                    </div>
                  </div>

                  <div class={`cred-actions${isEditing ? " single" : ""}`}>
                    <button
                      type="button"
                      class="vault-btn vault-btn-ghost"
                      disabled={isTesting}
                      onClick={() => void handleWebhookTest(item.id)}
                      data-testid={`cred-webhook-test-${item.id}`}
                    >
                      {isTesting ? "Testing…" : "Test"}
                    </button>
                    {!isEditing && (
                      <button
                        type="button"
                        class="vault-btn vault-btn-secondary"
                        aria-expanded={false}
                        onClick={() => openEditWebhookDrawer(item)}
                        data-testid={`cred-webhook-edit-${item.id}`}
                      >
                        Edit
                      </button>
                    )}
                  </div>
                </div>

                {isEditing && renderWebhookDrawer(item)}
              </div>
            );
          })
        )}

        {/* Inline add-webhook drawer when adding another webhook */}
        {webhookItems.length > 0 && openDrawer === "webhook-new" && renderWebhookDrawer(null)}

        {/* Quiet List Footer */}
        {webhookItems.length > 0 &&
          !String(openDrawer ?? "").startsWith("webhook:") &&
          openDrawer !== "webhook-new" && (
            <div class="vault-list-footer">
              <button
                type="button"
                class="add-link-btn"
                aria-expanded={false}
                onClick={openAddWebhookDrawer}
                data-testid="webhook-add-btn"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M8 3.2v9.6M3.2 8h9.6"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                  />
                </svg>
                <span>Add webhook</span>
              </button>
            </div>
          )}
      </section>
    </div>
  );
}
