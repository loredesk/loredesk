import { readFileSync } from "node:fs";
import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultModelPicker, type VaultModelPickerProps } from "./components/VaultModelPicker.js";
import { type ApiClient, ApiError } from "./lib/api.js";
import type { SleepProviderPreset, VaultFetchModelsOutput } from "./lib/types.js";
import { buildSleepCliExportCommand, SLEEP_PROVIDER_PRESETS } from "./lib/vault.js";
import {
  dedupeProviderModels,
  findMatchingCuratedModelId,
  formatSafeOllamaAddress,
  formatVaultModelFetchError,
  formatVaultModelFetchSuccess,
  matchOllamaModelId,
  VAULT_EMBEDDING_MODEL_CATALOG,
  VAULT_SLEEP_MODEL_CATALOG,
} from "./lib/vault-models.js";

// Minimal zero-dependency DOM shim for mounting Preact VaultModelPicker in Node.
interface FakeEvent {
  type: string;
  target: FakeElement;
  currentTarget: FakeElement;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeNode {
  nodeType: number;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

class FakeText extends FakeNode {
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

class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = "";
  focused = false;
  private listeners = new Map<string, Set<(ev: FakeEvent) => void>>();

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
      .map((c) => (c instanceof FakeText ? c.data : (c as FakeElement).textContent))
      .join("");
  }
  focus(): void {
    this.focused = true;
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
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
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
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
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string): void {
    const ev: FakeEvent = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn.call(this, ev);
    }
  }
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        if (predicate(node)) out.push(node);
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(this);
    return out;
  }
  findFirst(predicate: (el: FakeElement) => boolean): FakeElement | null {
    return this.findAll(predicate)[0] ?? null;
  }
}

function installFakeDocument(): { container: FakeElement; restore: () => void } {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const fakeDoc = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (text: string) => new FakeText(text),
  };
  (globalThis as { document?: unknown }).document = fakeDoc;
  (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame = (
    cb,
  ) => setTimeout(cb, 0) as unknown as number;
  const container = new FakeElement("div");
  return {
    container,
    restore: () => {
      render(null, container as unknown as Element);
      if (prevDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = prevDoc;
      }
      if (prevRaf === undefined) {
        delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      } else {
        (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf;
      }
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("VaultModelPicker helpers, catalog & UI behavior", () => {
  it("matches curated catalog defaults, Ollama :latest presentation rules, deduplication, and status messages", () => {
    // First item of each provider is default and synced with SLEEP_PROVIDER_PRESETS
    expect(VAULT_SLEEP_MODEL_CATALOG.openai[0]?.id).toBe(SLEEP_PROVIDER_PRESETS.openai.model);
    expect(VAULT_SLEEP_MODEL_CATALOG.anthropic[0]?.id).toBe(SLEEP_PROVIDER_PRESETS.anthropic.model);
    expect(VAULT_SLEEP_MODEL_CATALOG.ollama[0]?.id).toBe(SLEEP_PROVIDER_PRESETS.ollama.model);
    expect(VAULT_SLEEP_MODEL_CATALOG.custom).toEqual([]);
    expect(VAULT_EMBEDDING_MODEL_CATALOG.openai[0]?.id).toBe("text-embedding-3-small");
    expect(VAULT_EMBEDDING_MODEL_CATALOG.ollama[0]?.id).toBe("nomic-embed-text");
    expect(VAULT_EMBEDDING_MODEL_CATALOG.custom).toEqual([]);

    // buildSleepCliExportCommand uses empty string fallback for custom (no llama3.1)
    expect(buildSleepCliExportCommand("custom", "https://proxy.local/v1", "")).toContain(
      'export LOREDESK_SLEEP_MODEL=""',
    );

    // Ollama :latest equivalence only (other tags remain distinct)
    expect(matchOllamaModelId("nomic-embed-text", "nomic-embed-text:latest")).toBe(true);
    expect(matchOllamaModelId("nomic-embed-text:latest", "nomic-embed-text")).toBe(true);
    expect(matchOllamaModelId("qwen3.5:4b", "qwen3.5:9b")).toBe(false);
    expect(findMatchingCuratedModelId("embeddings", "ollama", "nomic-embed-text:latest")).toBe(
      "nomic-embed-text",
    );
    expect(findMatchingCuratedModelId("sleep", "openai", "gpt-4o-mini")).toBeNull();

    // Deduplication removes recommended models from "From provider"
    const deduped = dedupeProviderModels(
      VAULT_EMBEDDING_MODEL_CATALOG.ollama,
      [{ id: "nomic-embed-text:latest" }, { id: "snowflake-arctic-embed:latest" }],
      "ollama",
    );
    expect(deduped.map((m) => m.id)).toEqual(["snowflake-arctic-embed:latest"]);

    // Safe Ollama address strips /v1, credentials, query, fragment
    expect(formatSafeOllamaAddress("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434");
    expect(formatSafeOllamaAddress("http://localhost:11434/v1")).toBe("http://localhost:11434");

    // Status message table exact strings
    const baseOk: VaultFetchModelsOutput = {
      ok: true,
      purpose: "sleep",
      provider: "openai",
      models: [{ id: "gpt-6-luna" }],
      total_unfiltered: 1,
      filter: "matched",
      truncated: false,
      key_source: "provided",
    };
    expect(formatVaultModelFetchSuccess(baseOk, "openai")).toBe("Loaded 1 model from OpenAI");
    expect(
      formatVaultModelFetchSuccess(
        { ...baseOk, models: [{ id: "a" }, { id: "b" }], key_source: "saved" },
        "openai",
      ),
    ).toBe("Loaded 2 models from OpenAI using your saved key");
    expect(formatVaultModelFetchSuccess({ ...baseOk, models: [] }, "openai")).toBe(
      "No matching models found. Enter a custom model ID.",
    );
    expect(formatVaultModelFetchSuccess({ ...baseOk, models: [] }, "ollama")).toBe(
      "No matching models installed in Ollama. Pull a model or enter a custom model ID.",
    );
    expect(formatVaultModelFetchSuccess({ ...baseOk, filter: "fallback" }, "custom")).toBe(
      "No embedding-specific model names found. Showing other models from provider; choose a model that supports embeddings.",
    );

    expect(
      formatVaultModelFetchError(
        new ApiError(502, "PROVIDER_UNAUTHORIZED", "x", undefined, undefined, 401),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("Invalid API key (401). Check the key and try again.");
    expect(
      formatVaultModelFetchError(
        new ApiError(502, "PROVIDER_FORBIDDEN", "x", undefined, undefined, 403),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("Access denied (403). Check the key's permissions.");
    expect(
      formatVaultModelFetchError(
        new ApiError(400, "API_KEY_REQUIRED", "x"),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("Enter an API key to fetch models.");
    expect(
      formatVaultModelFetchError(
        new ApiError(400, "SAVED_KEY_MISMATCH", "x"),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("Saved key belongs to a different provider or address. Enter a new API key.");
    expect(
      formatVaultModelFetchError(
        new ApiError(504, "TIMEOUT", "x"),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("Timed out after 8s. Try again or enter a custom model ID.");
    expect(
      formatVaultModelFetchError(
        new ApiError(502, "PROVIDER_UNREACHABLE", "x"),
        "ollama",
        "http://127.0.0.1:11434/v1",
      ),
    ).toBe("Ollama not reachable at http://127.0.0.1:11434. Check that Ollama is running.");
    expect(
      formatVaultModelFetchError(
        new ApiError(400, "SSRF_BLOCKED", "x"),
        "custom",
        "http://169.254.169.254/v1",
      ),
    ).toBe("URL blocked by SSRF policy. Check the Base URL.");
    expect(
      formatVaultModelFetchError(
        new ApiError(502, "PROVIDER_REDIRECT", "x"),
        "custom",
        "https://proxy.example/v1",
      ),
    ).toBe("Provider redirect blocked. Check the Base URL.");
    expect(
      formatVaultModelFetchError(
        new ApiError(502, "PROVIDER_NOT_FOUND", "x", undefined, undefined, 404),
        "custom",
        "https://proxy.example/v1",
      ),
    ).toBe(
      "Model listing is not available at this address. Check the Base URL or enter a custom model ID.",
    );
    expect(
      formatVaultModelFetchError(
        new ApiError(429, "RATE_LIMITED", "x"),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("Too many requests (429). Try again shortly or enter a custom model ID.");
    expect(
      formatVaultModelFetchError(
        new ApiError(403, "FORBIDDEN", "x"),
        "openai",
        "https://api.openai.com/v1",
      ),
    ).toBe("You don't have access to the vault.");
  });

  it("mounts grouped select, supports Custom model… draft retention, preserves legacy models without focus steal, and aborts stale fetches", async () => {
    const { container, restore } = installFakeDocument();
    cleanups.push(restore);

    const fetchCalls: { body: unknown; signal?: AbortSignal }[] = [];
    let resolvePendingFetch: ((out: VaultFetchModelsOutput) => void) | null = null;

    const fakeApi = {
      fetchVaultModels: vi.fn((body, opts?: { signal?: AbortSignal }) => {
        fetchCalls.push({ body, ...(opts?.signal ? { signal: opts.signal } : {}) });
        return new Promise<VaultFetchModelsOutput>((resolve, reject) => {
          resolvePendingFetch = resolve;
          opts?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }),
    } as unknown as ApiClient;

    let currentModel = "gpt-4o-mini"; // legacy saved model
    let currentProvider: SleepProviderPreset = "openai";
    let currentBaseUrl = "https://api.openai.com/v1";
    let currentApiKey = "";

    const renderPicker = (overrides: Partial<VaultModelPickerProps> = {}) => {
      render(
        h(VaultModelPicker, {
          idPrefix: "test-sleep-model",
          purpose: "sleep",
          purposeLabel: "Sleep Mode",
          provider: currentProvider,
          baseUrl: currentBaseUrl,
          apiKey: currentApiKey,
          value: currentModel,
          onChange: (next) => {
            currentModel = next;
            renderPicker(overrides);
          },
          api: fakeApi,
          ...overrides,
        }),
        container as unknown as Element,
      );
    };

    // 1. Legacy saved model opens in Custom mode with exact saved ID and NO focus steal
    renderPicker();
    await flushMicrotasks();

    const select = container.findFirst((el) => el.localName === "select")!;
    const customInput = container.findFirst((el) => el.localName === "input")!;
    const fetchBtn = container.findFirst((el) => el.localName === "button")!;
    const statusP = container.findFirst((el) => el.getAttribute("role") === "status")!;

    expect(select.value).toBe("custom");
    expect(customInput.value).toBe("gpt-4o-mini");
    expect(customInput.focused).toBe(false);
    expect(fetchBtn.getAttribute("type")).toBe("button");
    expect(fetchBtn.getAttribute("aria-label")).toBe("Fetch models for Sleep Mode");
    expect(statusP.textContent).toBe("");

    // 2. Click Fetch models -> aria-disabled="true", loading status; does not change custom mode or typed text
    fetchBtn.dispatch("click");
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchBtn.getAttribute("aria-disabled")).toBe("true");
    expect(statusP.textContent).toBe("Fetching models…");

    // Duplicate click while loading is ignored
    fetchBtn.dispatch("click");
    expect(fetchCalls).toHaveLength(1);

    // Resolve fetch with both a curated model and an extra provider model + legacy gpt-4o-mini
    resolvePendingFetch!({
      ok: true,
      purpose: "sleep",
      provider: "openai",
      models: [{ id: "gpt-6-luna" }, { id: "gpt-4o-mini" }, { id: "o3-mini" }],
      total_unfiltered: 10,
      filter: "matched",
      truncated: false,
      key_source: "saved",
    });
    await flushMicrotasks();

    // Still in custom mode with exact text, button now Refresh, "From provider (2)" excludes curated gpt-6-luna
    expect(currentModel).toBe("gpt-4o-mini");
    expect(container.findFirst((el) => el.localName === "input")?.value).toBe("gpt-4o-mini");
    expect(fetchBtn.textContent).toBe("Refresh");
    expect(fetchBtn.getAttribute("aria-label")).toBe("Refresh models for Sleep Mode");
    expect(statusP.textContent).toBe("Loaded 3 models from OpenAI using your saved key");

    const optgroups = container.findAll((el) => el.localName === "optgroup");
    expect(optgroups.map((g) => g.getAttribute("label"))).toEqual([
      "Recommended",
      "From provider (2)",
    ]);

    // 3. Switch to curated option and back to Custom model… -> preserves manual draft & focuses custom input
    select.value = "model:gpt-6-luna";
    select.dispatch("change");
    await flushMicrotasks();
    expect(currentModel).toBe("gpt-6-luna");
    expect(container.findFirst((el) => el.localName === "input")).toBeNull();

    select.value = "custom";
    select.dispatch("change");
    await flushMicrotasks();
    const refocusedInput = container.findFirst((el) => el.localName === "input")!;
    expect(refocusedInput.value).toBe("gpt-4o-mini");
    expect(refocusedInput.focused).toBe(true);

    // 4. Starting a new fetch then changing API key aborts in-flight request and clears stale results
    fetchBtn.dispatch("click");
    await flushMicrotasks();
    const secondSignal = fetchCalls[1]?.signal;
    expect(secondSignal?.aborted).toBe(false);

    currentApiKey = "sk-new-key";
    renderPicker();
    await flushMicrotasks();
    expect(secondSignal?.aborted).toBe(true);
    expect(statusP.textContent).toBe("");
    expect(container.findAll((el) => el.localName === "optgroup").length).toBe(1);

    // 5. Custom provider without Base URL reports local error without calling API
    currentProvider = "custom";
    currentBaseUrl = "";
    currentModel = "";
    renderPicker();
    await flushMicrotasks();
    const customFetchBtn = container.findFirst((el) => el.localName === "button")!;
    const callsBeforeCustom = fetchCalls.length;
    customFetchBtn.dispatch("click");
    await flushMicrotasks();
    expect(fetchCalls.length).toBe(callsBeforeCustom);
    expect(container.findFirst((el) => el.getAttribute("role") === "status")?.textContent).toBe(
      "Enter a Base URL to fetch models.",
    );

    // 6. Ollama shows local install hint with currently selected model
    currentProvider = "ollama";
    currentBaseUrl = "http://localhost:11434/v1";
    currentModel = "qwen3.5:4b";
    renderPicker();
    await flushMicrotasks();
    const allHints = container.findAll((el) => el.localName === "p").map((p) => p.textContent);
    expect(allHints).toContain(
      "Local models must be installed first, e.g. ollama pull qwen3.5:4b.",
    );

    // 7. Read-only mode hides the Fetch button
    renderPicker({ readOnly: true });
    await flushMicrotasks();
    expect(container.findFirst((el) => el.localName === "button")).toBeNull();
  });

  it("keeps UI model catalog defaults synchronized with core DEFAULT_SLEEP_MODELS and sleeper DEFAULT_MODELS", () => {
    const coreStoreSrc = readFileSync(
      new URL("../../core/src/vault/store.ts", import.meta.url),
      "utf8",
    );
    const sleeperProviderSrc = readFileSync(
      new URL("../../sleeper/src/provider.ts", import.meta.url),
      "utf8",
    );
    for (const [provider, expectedModel] of [
      ["ollama", VAULT_SLEEP_MODEL_CATALOG.ollama[0]?.id],
      ["openai", VAULT_SLEEP_MODEL_CATALOG.openai[0]?.id],
      ["anthropic", VAULT_SLEEP_MODEL_CATALOG.anthropic[0]?.id],
    ] as const) {
      expect(expectedModel).toBeTruthy();
      expect(coreStoreSrc).toContain(`${provider}: "${expectedModel}"`);
      expect(sleeperProviderSrc).toContain(`${provider}: "${expectedModel}"`);
    }
    expect(coreStoreSrc).toContain('custom: ""');
    expect(sleeperProviderSrc).toContain('"openai-compatible": ""');
  });

  it("enforces VaultModelPicker security & styling hygiene (no inline style, no dangerouslySetInnerHTML)", () => {
    const src = readFileSync(new URL("./components/VaultModelPicker.tsx", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bstyle\s*=/);
    expect(src).not.toContain("dangerouslySetInnerHTML");
    expect(src).not.toMatch(/\bwindow\.confirm\s*\(/);
    expect(src).not.toContain("modal-backdrop");
  });
});
