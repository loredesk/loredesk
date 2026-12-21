import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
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
import type {
  VaultCredentialsResponse,
  VaultSleepLlmCredential,
  VaultStatus,
} from "./lib/types.js";

describe("Sleep Mode & Encrypted Local Vault UI (Issue #181)", () => {
  it("defines all 4 Sleep Mode provider presets matching the UX spec", () => {
    expect(SLEEP_PROVIDER_ORDER).toEqual(["ollama", "openai", "anthropic", "custom"]);

    expect(SLEEP_PROVIDER_PRESETS.ollama).toMatchObject({
      label: "Ollama (Local)",
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.1",
      requiresSecret: false,
      helper: "Runs 100% offline — no API key required.",
    });
    expect(SLEEP_PROVIDER_PRESETS.openai).toMatchObject({
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      requiresSecret: true,
      placeholder: "sk-...",
      helper: "Encrypted locally outside lore.db · never returned to the browser.",
    });
    expect(SLEEP_PROVIDER_PRESETS.anthropic).toMatchObject({
      label: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-3-5-haiku-latest",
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

    // Code block wrapping rules
    expect(vaultCss).toContain(".code-pre");
    expect(vaultCss).toContain("white-space: pre-wrap;");
    expect(vaultCss).toContain("overflow-wrap: anywhere;");
    expect(vaultCss).toContain("word-break: break-word;");

    // Mobile status dot stays inline on title line and webhook chips align cleanly
    expect(vaultCss).toContain(".vault-brief-bar-line");
    expect(vaultCss).toContain("flex-wrap: nowrap;");
    expect(vaultCss).toContain(".vault-brief-bar-line > .vault-dot");
    expect(vaultCss).toContain(".cred-webhook-badges");

    // Responsive 860px flex collapse & 640px mobile touch targets + 16px inputs
    expect(vaultCss).toContain("@media (max-width: 860px)");
    expect(vaultCss).toContain("flex: 0 0 auto;");
    expect(vaultCss).toContain("@media (max-width: 640px)");
    expect(vaultCss).toContain("min-height: 44px;");
    expect(vaultCss).toContain("font-size: 16px;");
  });

  it("never uses window.confirm() or modal-backdrop in vault/sleep UI components", () => {
    const files = [
      "./pages/MorningBriefPage.tsx",
      "./pages/SettingsPage.tsx",
      "./components/SleepLlmForm.tsx",
      "./components/VaultCredentialsSection.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src).not.toMatch(/\bwindow\.confirm\s*\(/);
      expect(src).not.toMatch(/\bconfirm\s*\(/);
      expect(src).not.toContain("modal-backdrop");
    }
  });
});
