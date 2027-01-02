import { readFileSync } from "node:fs";
import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultCredentialsSection } from "./components/VaultCredentialsSection.js";
import {
  AUTO_SLEEP_OPTIONS,
  buildSleepCliExportCommand,
  createApiClient,
  findEmbeddingsCredential,
  findSleepLlmCredential,
  findWebhooksCredential,
  formatAutoSleepLabel,
  formatEnvOverrideBanner,
  formatEnvOverridePill,
  formatProviderDisplayName,
  formatSleepVaultPill,
  formatWebhookChannelLabel,
  parseRoute,
  parseWebhookEventsInput,
  SLEEP_PROVIDER_ORDER,
  SLEEP_PROVIDER_PRESETS,
  settingsHref,
  shouldShowApiKeyField,
  vaultBackendPillVariant,
  vaultBackendShortName,
} from "./index.js";
import type { ApiClient } from "./lib/api.js";
import type {
  VaultCredentialsResponse,
  VaultSleepLlmCredential,
  VaultStatus,
} from "./lib/types.js";
import {
  DEFAULT_SIMPLIFIED_WEBHOOK_EVENTS,
  sameUrlOrigin,
  toggleWebhookEventSelection,
  vaultBackendDetailDescription,
  WEBHOOK_EVENT_CHOICES,
} from "./lib/vault.js";

describe("Sleep Mode & Encrypted Local Vault UI (Issue #181)", () => {
  it("defines all 4 Sleep Mode provider presets matching the UX spec", () => {
    expect(SLEEP_PROVIDER_ORDER).toEqual(["ollama", "openai", "anthropic", "custom"]);

    expect(SLEEP_PROVIDER_PRESETS.ollama).toMatchObject({
      label: "Ollama (Local)",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3.5:4b",
      modelPlaceholder: "qwen3.5:4b",
      requiresSecret: false,
      helper: "Runs 100% offline — no API key required.",
    });
    expect(SLEEP_PROVIDER_PRESETS.openai).toMatchObject({
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6-luna",
      modelPlaceholder: "gpt-6-luna",
      requiresSecret: true,
      placeholder: "sk-...",
      helper: "Encrypted locally outside lore.db · never returned to the browser.",
    });
    expect(SLEEP_PROVIDER_PRESETS.anthropic).toMatchObject({
      label: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-haiku-5-5",
      modelPlaceholder: "claude-haiku-5-5",
      requiresSecret: true,
      placeholder: "sk-ant-...",
      helper: "Encrypted locally outside lore.db · never returned to the browser.",
    });
    expect(SLEEP_PROVIDER_PRESETS.custom).toMatchObject({
      label: "Custom",
      baseUrl: "",
      model: "",
      baseUrlPlaceholder: "https://your-endpoint.local/v1",
      modelPlaceholder: "model-name",
      requiresSecret: false,
      secretOptional: true,
      placeholder: "Optional Bearer token",
      helper: "Any OpenAI-compatible endpoint (LM Studio, vLLM, OpenRouter, LiteLLM).",
    });

    expect(shouldShowApiKeyField("ollama")).toBe(false);
    expect(shouldShowApiKeyField("openai")).toBe(true);
    expect(shouldShowApiKeyField("anthropic")).toBe(true);
    expect(shouldShowApiKeyField("custom")).toBe(true);
  });

  it("defines all auto-sleep interval options and display formatters", () => {
    expect(AUTO_SLEEP_OPTIONS).toEqual([
      { value: "manual", label: "Manual only" },
      { value: "12h", label: "Every 12h" },
      { value: "24h", label: "Every 24h" },
      { value: "7d", label: "Every 7d" },
    ]);
    expect(formatAutoSleepLabel("24h")).toBe("Every 24h");
    expect(formatAutoSleepLabel("manual")).toBe("Manual only");
    expect(formatAutoSleepLabel(null)).toBe("Manual only");

    expect(formatProviderDisplayName("ollama")).toBe("Ollama");
    expect(formatProviderDisplayName("openai")).toBe("OpenAI");
    expect(formatProviderDisplayName("anthropic")).toBe("Anthropic");
    expect(formatProviderDisplayName("custom")).toBe("Custom");

    expect(formatWebhookChannelLabel("slack")).toBe("Slack");
    expect(formatWebhookChannelLabel("discord")).toBe("Discord");
    expect(formatWebhookChannelLabel("telegram")).toBe("Telegram");
    expect(formatWebhookChannelLabel("ntfy")).toBe("ntfy");
    expect(formatWebhookChannelLabel("email")).toBe("Email");
    expect(formatWebhookChannelLabel("generic")).toBe("Webhook");
  });

  it("parses and constructs /settings and /settings?tab=credentials routes cleanly", () => {
    expect(parseRoute("/settings", "")).toEqual({ page: "settings" });
    expect(parseRoute("/settings", "?tab=general")).toEqual({ page: "settings", tab: "general" });
    expect(parseRoute("/settings", "?tab=credentials")).toEqual({
      page: "settings",
      tab: "credentials",
    });
    expect(parseRoute("/settings/", "?tab=CREDENTIALS")).toEqual({
      page: "settings",
      tab: "credentials",
    });
    expect(parseRoute("/settings", "?tab=unknown")).toEqual({ page: "settings" });

    expect(settingsHref()).toBe("/settings");
    expect(settingsHref("general")).toBe("/settings");
    expect(settingsHref("credentials")).toBe("/settings?tab=credentials");
  });

  it("formats env-override pills, banners, vault backend variants, and CLI commands", () => {
    expect(formatEnvOverridePill(["OPENAI_API_KEY"])).toBe(
      "Overridden by env var (OPENAI_API_KEY)",
    );
    expect(formatEnvOverridePill(["LOREDESK_SLEEP_BASE_URL", "OPENAI_API_KEY"])).toBe(
      "Overridden by env var (LOREDESK_SLEEP_BASE_URL, OPENAI_API_KEY)",
    );

    expect(formatEnvOverrideBanner(["OPENAI_API_KEY"])).toBe(
      "Shell environment variable OPENAI_API_KEY takes precedence over the local vault. Unset it and restart Loredesk to use the vault credential.",
    );
    expect(formatEnvOverrideBanner(["OPENAI_API_KEY", "LOREDESK_SLEEP_MODEL"])).toBe(
      "Shell environment variables OPENAI_API_KEY, LOREDESK_SLEEP_MODEL take precedence over the local vault. Unset them and restart Loredesk to use the vault credential.",
    );

    expect(vaultBackendPillVariant("macos-keychain")).toBe("success");
    expect(vaultBackendPillVariant("linux-secret-service")).toBe("success");
    expect(vaultBackendPillVariant("env-key")).toBe("accent");
    expect(vaultBackendPillVariant("keyfile-0600")).toBe("neutral");

    const macStatus: VaultStatus = {
      ok: true,
      cipher: "aes-256-gcm",
      backend: "macos-keychain",
      backend_label: "macOS Keychain (security)",
      vault_path_hint: "~/.loredesk/vault.enc",
      vault_permissions: "0600",
      outside_lore_db: true,
      excluded_from_clone: true,
      locked: false,
    };
    expect(vaultBackendShortName(macStatus)).toBe("macOS Keychain");

    const openaiCred: VaultSleepLlmCredential = {
      kind: "sleep_llm",
      configured: true,
      stored_in_vault: true,
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      requires_secret: true,
      masked_hint: "••••7a3f",
      auto_sleep_interval: "24h",
      updated_at: "2026-12-21T09:15:00Z",
      env_override: { active: false, vars: [] },
    };
    expect(formatSleepVaultPill(openaiCred, macStatus)).toBe(
      "Stored in encrypted local vault (macOS Keychain) · ••••7a3f",
    );

    const ollamaCred: VaultSleepLlmCredential = {
      ...openaiCred,
      provider: "ollama",
      base_url: "http://localhost:11434/v1",
      model: "llama3.1",
      requires_secret: false,
      masked_hint: null,
    };
    expect(formatSleepVaultPill(ollamaCred, macStatus)).toBe("Ollama · Local (no key)");

    const cliOpenAi = buildSleepCliExportCommand(
      "openai",
      "https://api.openai.com/v1",
      "gpt-4o-mini",
    );
    expect(cliOpenAi).toContain('export LOREDESK_SLEEP_BASE_URL="https://api.openai.com/v1"');
    expect(cliOpenAi).toContain('export LOREDESK_SLEEP_MODEL="gpt-4o-mini"');
    expect(cliOpenAi).toContain('export OPENAI_API_KEY="sk-..."');

    expect(parseWebhookEventsInput("sleep.due, task.blocked  task.created")).toEqual([
      "sleep.due",
      "task.blocked",
      "task.created",
    ]);

    const response: VaultCredentialsResponse = {
      credentials: [
        openaiCred,
        {
          kind: "embeddings_api",
          configured: false,
          stored_in_vault: false,
          provider: null,
          base_url: null,
          model: null,
          requires_secret: true,
          masked_hint: null,
          updated_at: null,
          env_override: { active: false, vars: [] },
        },
        {
          kind: "webhooks",
          configured: false,
          items: [],
          env_override: { active: false, vars: [] },
        },
      ],
    };
    expect(findSleepLlmCredential(response)?.provider).toBe("openai");
    expect(findEmbeddingsCredential(response)?.configured).toBe(false);
    expect(findWebhooksCredential(response)?.items).toEqual([]);
  });

  it("wires all ApiClient vault & connection test methods to exact /api/v1/* endpoints", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as typeof fetch;
    try {
      const api = createApiClient({ actor: "human:patryk", baseUrl: "http://127.0.0.1:4747" });
      await api.getVaultStatus();
      await api.getVaultCredentials();
      await api.putVaultCredential("sleep_llm", {
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: "sk-test-1234",
        auto_sleep_interval: "24h",
      });
      await api.deleteVaultCredential("sleep_llm");
      await api.deleteVaultWebhook("wh-1/abc");
      await api.testSleepConnection({
        provider: "ollama",
        base_url: "http://localhost:11434/v1",
        model: "llama3.1",
      });
      await api.testEmbeddingsCredential({ use_saved_secret: true });
      await api.testWebhookCredential("wh-1/abc");
      await api.fetchVaultModels({
        purpose: "sleep",
        provider: "openai",
        base_url: "https://api.openai.com/v1",
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(calls).toEqual([
      { url: "http://127.0.0.1:4747/api/v1/vault/status", method: "GET" },
      { url: "http://127.0.0.1:4747/api/v1/vault/credentials", method: "GET" },
      {
        url: "http://127.0.0.1:4747/api/v1/vault/credentials/sleep_llm",
        method: "PUT",
        body: JSON.stringify({
          provider: "openai",
          base_url: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          secret: "sk-test-1234",
          auto_sleep_interval: "24h",
        }),
      },
      { url: "http://127.0.0.1:4747/api/v1/vault/credentials/sleep_llm", method: "DELETE" },
      {
        url: "http://127.0.0.1:4747/api/v1/vault/credentials/webhook/wh-1%2Fabc",
        method: "DELETE",
      },
      {
        url: "http://127.0.0.1:4747/api/v1/sleep/test",
        method: "POST",
        body: JSON.stringify({
          provider: "ollama",
          base_url: "http://localhost:11434/v1",
          model: "llama3.1",
        }),
      },
      {
        url: "http://127.0.0.1:4747/api/v1/vault/credentials/embeddings_api/test",
        method: "POST",
        body: JSON.stringify({ use_saved_secret: true }),
      },
      {
        url: "http://127.0.0.1:4747/api/v1/vault/credentials/webhook/wh-1%2Fabc/test",
        method: "POST",
        body: JSON.stringify({}),
      },
      {
        url: "http://127.0.0.1:4747/api/v1/vault/models",
        method: "POST",
        body: JSON.stringify({
          purpose: "sleep",
          provider: "openai",
          base_url: "https://api.openai.com/v1",
        }),
      },
    ]);
  });

  it("enforces flat design CSS invariants (0 box-shadow, 0 gradients, mobile 44px/16px, code-pre wrap, flex 0 0 auto)", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const marker = ".settings-tabs-bar {";
    const startIdx = css.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const vaultCss = css.slice(startIdx).replace(/\/\*[\s\S]*?\*\//g, "");

    expect(vaultCss).not.toMatch(/box-shadow/i);
    expect(vaultCss).not.toMatch(/gradient\s*\(/i);
    expect(vaultCss).not.toContain("--text-faint");

    // Simplified vault layout classes
    expect(vaultCss).toContain(".vault-strip");
    expect(vaultCss).toContain(".vault-details");
    expect(vaultCss).toContain(".cred-list");
    expect(vaultCss).toContain(".cred-drawer");
    expect(vaultCss).toContain(".vault-list-footer");

    // Code block wrapping rules
    expect(vaultCss).toContain(".code-pre");
    expect(vaultCss).toContain("white-space: pre-wrap;");
    expect(vaultCss).toContain("overflow-wrap: anywhere;");
    expect(vaultCss).toContain("word-break: break-word;");

    // Mobile status dot stays inline on title line (MorningBriefPage)
    expect(vaultCss).toContain(".vault-brief-bar-line");
    expect(vaultCss).toContain("flex-wrap: nowrap;");
    expect(vaultCss).toContain(".vault-brief-bar-line > .vault-dot");

    // Responsive collapse, flex: 0 0 auto, and mobile 44px / 16px controls
    expect(vaultCss).toContain("@media (max-width: 860px)");
    expect(vaultCss).toContain("@media (max-width: 768px)");
    expect(vaultCss).toContain("flex: 0 0 auto;");
    expect(vaultCss).toContain("@media (max-width: 640px)");
    expect(vaultCss).toContain("min-height: 44px;");
    expect(vaultCss).toContain("font-size: 16px;");
  });

  it("verifies simplified vault helpers and VaultCredentialsSection UX invariants", () => {
    // Backend short names & detail descriptions
    const baseStatus: VaultStatus = {
      ok: true,
      cipher: "aes-256-gcm",
      backend: "macos-keychain",
      backend_label: "macOS Keychain",
      vault_path_hint: "~/.loredesk/vault.enc",
      vault_permissions: "0600",
      outside_lore_db: true,
      excluded_from_clone: true,
      locked: false,
    };
    expect(vaultBackendShortName({ ...baseStatus, backend: "macos-keychain" })).toBe(
      "macOS Keychain",
    );
    expect(vaultBackendShortName({ ...baseStatus, backend: "keyfile-0600" })).toBe("0600 keyfile");
    expect(vaultBackendShortName({ ...baseStatus, backend: "env-key" })).toBe("Env master key");
    expect(vaultBackendDetailDescription({ ...baseStatus, backend: "macos-keychain" })).toBe(
      "macOS Keychain (falls back to owner-only 0600 keyfile)",
    );
    expect(vaultBackendDetailDescription({ ...baseStatus, backend: "linux-secret-service" })).toBe(
      "Linux Secret Service (falls back to owner-only 0600 keyfile)",
    );
    expect(vaultBackendDetailDescription({ ...baseStatus, backend: "env-key" })).toBe(
      "LOREDESK_VAULT_KEY environment variable",
    );
    expect(vaultBackendDetailDescription({ ...baseStatus, backend: "keyfile-0600" })).toBe(
      "Owner-only 0600 keyfile",
    );

    // R2 URL origin helper
    expect(sameUrlOrigin("https://api.openai.com/v1", "https://api.openai.com/v1/chat")).toBe(true);
    expect(sameUrlOrigin("https://api.openai.com/v1", "http://127.0.0.1:49111/v1")).toBe(false);
    expect(sameUrlOrigin("https://api.openai.com/v1", "not-a-url")).toBe(false);
    expect(sameUrlOrigin(null, "https://api.openai.com/v1")).toBe(false);

    // Webhook event checkboxes preserve existing custom events while toggling standard ones
    expect(DEFAULT_SIMPLIFIED_WEBHOOK_EVENTS).toEqual(["sleep.completed", "task.escalated"]);
    expect(WEBHOOK_EVENT_CHOICES.map((c) => c.value)).toContain("sleep.completed");
    expect(WEBHOOK_EVENT_CHOICES.map((c) => c.value)).toContain("task.escalated");
    const withCustom = toggleWebhookEventSelection(
      ["sleep.completed", "custom.event"],
      "task.escalated",
      true,
    );
    expect(withCustom).toEqual(["sleep.completed", "custom.event", "task.escalated"]);
    const afterUncheck = toggleWebhookEventSelection(withCustom, "sleep.completed", false);
    expect(afterUncheck).toEqual(["custom.event", "task.escalated"]);

    // Source invariants for simplified VaultCredentialsSection
    const src = readFileSync(
      new URL("./components/VaultCredentialsSection.tsx", import.meta.url),
      "utf8",
    );
    // Details strip collapsed by default
    expect(src).toContain("useState(false)");
    expect(src).toContain('data-testid="vault-details-toggle"');
    expect(src).toContain('data-testid="vault-details-drawer"');
    expect(src).toContain("hidden={!detailsOpen}");
    // Single-focus drawer state (one ActiveDrawer at a time)
    expect(src).toContain("useState<ActiveDrawer>(null)");
    expect(src).toContain('data-testid="drawer-sleep"');
    expect(src).toContain('data-testid="drawer-embeddings"');
    expect(src).toContain('data-testid="webhook-add-btn"');
    // Remove lives inside drawer with inline confirm (no resting-row remove button)
    expect(src).toContain("vault-btn-danger-ghost");
    expect(src).toContain("Remove credential?");
    expect(src).toContain("Remove webhook?");
    // Webhook event checkboxes inside drawer
    expect(src).toContain('type="checkbox"');
    expect(src).toContain("WEBHOOK_EVENT_CHOICES");
    expect(src).toContain('<option value="telegram">Telegram</option>');
    expect(src).toContain('<option value="ntfy">ntfy</option>');
    expect(src).toContain('<option value="email">Email (SMTP)</option>');
  });

  it("never uses window.confirm() or modal-backdrop in vault/sleep UI components", () => {
    const files = [
      "./pages/MorningBriefPage.tsx",
      "./pages/SettingsPage.tsx",
      "./components/SleepLlmForm.tsx",
      "./components/VaultCredentialsSection.tsx",
      "./components/VaultModelPicker.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src).not.toMatch(/\bwindow\.confirm\s*\(/);
      expect(src).not.toMatch(/\bconfirm\s*\(/);
      expect(src).not.toContain("modal-backdrop");
    }
  });
});

describe("VaultCredentialsSection drawer actions, webhook footer, and focus management", () => {
  interface MiniEvent {
    type: string;
    target: MiniEl;
    currentTarget: MiniEl;
    defaultPrevented: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }

  class MiniNode {
    nodeType: number;
    parentNode: MiniEl | null = null;
    childNodes: MiniNode[] = [];
    constructor(nodeType: number) {
      this.nodeType = nodeType;
    }
    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get isConnected(): boolean {
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur === currentBody) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    remove(): void {
      this.parentNode?.removeChild(this);
    }
  }

  class MiniText extends MiniNode {
    data: string;
    constructor(data: string) {
      super(3);
      this.data = String(data);
    }
    get textContent(): string {
      return this.data;
    }
    set textContent(v: string) {
      this.data = String(v);
    }
  }

  let currentBody: MiniEl | null = null;
  let activeEl: MiniEl | null = null;

  class MiniEl extends MiniNode {
    tagName: string;
    localName: string;
    namespaceURI: string;
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    value = "";
    checked = false;
    disabled = false;
    private listeners = new Map<string, Set<(ev: MiniEvent) => void>>();

    constructor(tag: string, ns = "http://www.w3.org/1999/xhtml") {
      super(1);
      this.localName = tag.toLowerCase();
      this.tagName = ns === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag;
      this.namespaceURI = ns;
    }

    get id(): string {
      return this.attributes.get("id") ?? "";
    }
    set id(v: string) {
      this.attributes.set("id", String(v ?? ""));
    }
    get className(): string {
      return this.attributes.get("class") ?? "";
    }
    set className(v: string) {
      this.attributes.set("class", String(v ?? ""));
    }
    get textContent(): string {
      return this.childNodes
        .map((c) => (c instanceof MiniText ? c.data : (c as MiniEl).textContent))
        .join("");
    }
    appendChild<T extends MiniNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (!ref) {
        this.childNodes.push(child);
        return child;
      }
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
        if (activeEl && !activeEl.isConnected) {
          activeEl = currentBody;
        }
      }
      return child;
    }
    setAttribute(name: string, value: string): void {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === "value") this.value = str;
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
    }
    focus(): void {
      activeEl = this;
    }
    addEventListener(type: string, fn: (ev: MiniEvent) => void): void {
      const key = type.toLowerCase();
      let set = this.listeners.get(key);
      if (!set) {
        set = new Set();
        this.listeners.set(key, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (ev: MiniEvent) => void): void {
      this.listeners.get(type.toLowerCase())?.delete(fn);
    }
    dispatch(type: string): void {
      const ev: MiniEvent = {
        type,
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      };
      for (const fn of [...(this.listeners.get(type.toLowerCase()) ?? [])]) {
        fn.call(this, ev);
      }
    }
    click(): void {
      this.dispatch("click");
    }
    hasClass(cls: string): boolean {
      return this.className.split(/\s+/).includes(cls);
    }
    findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
      const out: MiniEl[] = [];
      const walk = (n: MiniNode) => {
        if (n instanceof MiniEl) {
          if (pred(n)) out.push(n);
          for (const c of n.childNodes) walk(c);
        }
      };
      for (const c of this.childNodes) walk(c);
      return out;
    }
    findFirst(pred: (el: MiniEl) => boolean): MiniEl | null {
      return this.findAll(pred)[0] ?? null;
    }
    findByTestId(id: string): MiniEl | null {
      return this.findFirst((el) => el.getAttribute("data-testid") === id);
    }
  }

  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function installDom() {
    const prevDoc = (globalThis as { document?: unknown }).document;
    const body = new MiniEl("body");
    currentBody = body;
    activeEl = body;
    const fakeDoc = {
      body,
      get activeElement() {
        return activeEl;
      },
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (ns: string, tag: string) => new MiniEl(tag, ns),
      createTextNode: (t: string) => new MiniText(t),
    };
    (globalThis as { document?: unknown }).document = fakeDoc;
    const container = new MiniEl("div");
    body.appendChild(container);
    return {
      container,
      restore: () => {
        render(null, container as unknown as Element);
        currentBody = null;
        activeEl = null;
        if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
        else (globalThis as { document?: unknown }).document = prevDoc;
      },
    };
  }

  async function tick(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  }

  async function waitUntil(pred: () => boolean, timeoutMs = 1500): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`waitUntil timed out; text="${containerRef?.textContent ?? ""}"`);
      }
      await tick();
    }
  }

  let containerRef: MiniEl | null = null;

  it("hides Add/Edit when drawer is open, shows single webhook add action per state, and manages focus across open/close/save/delete", async () => {
    const { container, restore } = installDom();
    containerRef = container;
    cleanups.push(() => {
      containerRef = null;
      restore();
    });

    const status: VaultStatus = {
      ok: true,
      cipher: "aes-256-gcm",
      backend: "keyfile-0600",
      backend_label: "0600 keyfile",
      vault_path_hint: "~/.loredesk/vault.enc",
      vault_permissions: "0600",
      outside_lore_db: true,
      excluded_from_clone: true,
      locked: false,
    };

    let webhooks: {
      id: string;
      label: string;
      channel: "slack";
      masked_url: string;
      masked_hint: string;
      events: string[];
      stored_in_vault: boolean;
      updated_at: string;
    }[] = [];

    const makeCredentials = (): VaultCredentialsResponse => ({
      credentials: [
        {
          kind: "sleep_llm",
          configured: false,
          stored_in_vault: false,
          provider: null,
          base_url: null,
          model: null,
          auto_sleep_interval: "24h",
          requires_secret: false,
          masked_hint: null,
          updated_at: null,
          env_override: { active: false, vars: [] },
        },
        {
          kind: "embeddings_api",
          configured: true,
          stored_in_vault: true,
          provider: "openai",
          base_url: "https://api.openai.com/v1",
          model: "text-embedding-3-small",
          requires_secret: true,
          masked_hint: "sk-…1234",
          updated_at: "2026-12-01T10:00:00Z",
          env_override: { active: false, vars: [] },
        },
        {
          kind: "webhooks",
          configured: webhooks.length > 0,
          items: [...webhooks],
          env_override: { active: false, vars: [] },
        },
      ],
    });

    const api = {
      getVaultStatus: vi.fn(async () => status),
      getVaultCredentials: vi.fn(async () => makeCredentials()),
      putVaultCredential: vi.fn(async (kind: string, payload: Record<string, unknown>) => {
        if (kind === "webhook") {
          const id = (payload.id as string | undefined) ?? `wh-${webhooks.length + 1}`;
          const next = {
            id,
            label: String(payload.label ?? "#alerts"),
            channel: "slack" as const,
            masked_url: "https://hooks.slack.com/…",
            masked_hint: "…hook",
            events: ["sleep.completed"],
            stored_in_vault: true,
            updated_at: "2026-12-01T10:00:00Z",
          };
          webhooks = [...webhooks.filter((w) => w.id !== id), next];
        }
        return { ok: true };
      }),
      deleteVaultWebhook: vi.fn(async (id: string) => {
        webhooks = webhooks.filter((w) => w.id !== id);
        return { ok: true };
      }),
    } as unknown as ApiClient;

    render(h(VaultCredentialsSection, { api }), container as unknown as Element);
    await waitUntil(() => container.findByTestId("cred-webhooks-add-btn") !== null);

    // 0 webhooks: only cred-webhooks-add-btn shown, no footer webhook-add-btn
    expect(container.findByTestId("cred-webhooks-add-btn")).not.toBeNull();
    expect(container.findByTestId("webhook-add-btn")).toBeNull();
    // Initial mount does not steal focus
    expect(activeEl).toBe(currentBody);

    // Unconfigured Sleep Mode: clicking Add hides Add AND hides .cred-actions, moves focus into drawer
    container.findByTestId("cred-sleep-add-btn")?.click();
    await waitUntil(() => container.findByTestId("drawer-sleep") !== null);
    expect(container.findByTestId("drawer-sleep")).not.toBeNull();
    expect(container.findByTestId("cred-sleep-add-btn")).toBeNull();
    const sleepRow = container.findByTestId("cred-row-sleep");
    expect(sleepRow?.findFirst((el) => el.hasClass("cred-actions"))).toBeNull();
    expect(activeEl?.localName).toBe("select");
    expect(activeEl?.id).toContain("sleep-provider");

    // Switching to configured Embeddings drawer: hides Edit, keeps Test in .cred-actions.single, focuses embeddings select
    container.findByTestId("cred-embeddings-edit-btn")?.click();
    await waitUntil(() => container.findByTestId("drawer-embeddings") !== null);
    expect(container.findByTestId("drawer-sleep")).toBeNull();
    expect(container.findByTestId("cred-sleep-add-btn")).not.toBeNull();
    expect(container.findByTestId("drawer-embeddings")).not.toBeNull();
    expect(container.findByTestId("cred-embeddings-edit-btn")).toBeNull();
    const embActions = container
      .findByTestId("cred-row-embeddings")
      ?.findFirst((el) => el.hasClass("cred-actions"));
    expect(embActions?.hasClass("single")).toBe(true);
    expect(container.findByTestId("cred-embeddings-test-btn")).not.toBeNull();
    expect(activeEl?.id).toContain("emb-provider");

    // Clicking Cancel on Embeddings closes drawer and restores focus to cred-embeddings-edit-btn
    const embCancel = container
      .findByTestId("drawer-embeddings")
      ?.findFirst((el) => el.localName === "button" && el.textContent === "Cancel");
    embCancel?.click();
    await waitUntil(() => container.findByTestId("drawer-embeddings") === null);
    expect(container.findByTestId("drawer-embeddings")).toBeNull();
    expect(activeEl).toBe(container.findByTestId("cred-embeddings-edit-btn"));

    // Empty webhooks: open Add -> hides cred-webhooks-add-btn and its .cred-actions, focuses channel select
    container.findByTestId("cred-webhooks-add-btn")?.click();
    await waitUntil(() => container.findByTestId("drawer-webhook-new") !== null);
    expect(container.findByTestId("drawer-webhook-new")).not.toBeNull();
    expect(container.findByTestId("cred-webhooks-add-btn")).toBeNull();
    expect(container.findByTestId("webhook-add-btn")).toBeNull();
    expect(activeEl?.id).toContain("wh-new-channel");

    // Save first webhook -> after reload, footer webhook-add-btn appears and receives focus
    const whDrawer = container.findByTestId("drawer-webhook-new");
    expect(whDrawer).not.toBeNull();
    const inputs = whDrawer?.findAll((el) => el.localName === "input") ?? [];
    const labelInput = inputs[0];
    const urlInput = inputs[1];
    expect(labelInput).toBeDefined();
    expect(urlInput).toBeDefined();
    if (labelInput && urlInput && whDrawer) {
      labelInput.value = "#ops";
      labelInput.dispatch("input");
      urlInput.value = "https://hooks.slack.com/services/T/B/X";
      urlInput.dispatch("input");
      await tick();
      whDrawer.dispatch("submit");
    }
    await waitUntil(() => container.findByTestId("webhook-add-btn") !== null);

    expect(container.findByTestId("cred-webhooks-add-btn")).toBeNull();
    expect(container.findByTestId("webhook-add-btn")).not.toBeNull();
    expect(activeEl).toBe(container.findByTestId("webhook-add-btn"));

    // Editing webhook hides its Edit button AND hides footer webhook-add-btn
    container.findByTestId("cred-webhook-edit-wh-1")?.click();
    await waitUntil(() => container.findByTestId("drawer-webhook-wh-1") !== null);
    expect(container.findByTestId("cred-webhook-edit-wh-1")).toBeNull();
    expect(container.findByTestId("webhook-add-btn")).toBeNull();
    const whRowActions = container
      .findByTestId("cred-row-webhook-wh-1")
      ?.findFirst((el) => el.hasClass("cred-actions"));
    expect(whRowActions?.hasClass("single")).toBe(true);

    // Removing the last webhook -> after reload, cred-webhooks-add-btn returns and receives focus
    container.findByTestId("drawer-webhook-remove-wh-1")?.click();
    await waitUntil(
      () =>
        container
          .findByTestId("drawer-webhook-wh-1")
          ?.findFirst((el) => el.localName === "button" && el.textContent === "Remove") !== null,
    );
    const confirmRemoveBtn = container
      .findByTestId("drawer-webhook-wh-1")
      ?.findFirst((el) => el.localName === "button" && el.textContent === "Remove");
    confirmRemoveBtn?.click();
    await waitUntil(() => container.findByTestId("cred-webhooks-add-btn") !== null);

    expect(container.findByTestId("webhook-add-btn")).toBeNull();
    expect(container.findByTestId("cred-webhooks-add-btn")).not.toBeNull();
    expect(activeEl).toBe(container.findByTestId("cred-webhooks-add-btn"));
  });
});
