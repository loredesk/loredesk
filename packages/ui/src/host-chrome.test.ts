import { readFileSync } from "node:fs";
import { type ComponentChild, h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import type { ApiClient } from "./lib/api.js";
import { isExternalHostChrome, resetHostChromeCache } from "./lib/host-chrome.js";
import { resetBasePathCache } from "./lib/router.js";
import type { OrientOutput } from "./lib/types.js";
import { HomePage } from "./pages/HomePage.js";

// Minimal zero-dependency DOM shim for mounting App and HomePage in Node.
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

class FakeClassList {
  private set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList = new FakeClassList();
  value = "";
  checked = false;
  disabled = false;
  private listeners = new Map<string, Set<(ev: FakeEvent) => void>>();

  constructor(tag: string, ns = "http://www.w3.org/1999/xhtml") {
    super(1);
    this.localName = tag.toLowerCase();
    this.tagName = ns === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag;
    this.namespaceURI = ns;
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(v: string) {
    this.attributes.set("class", String(v ?? ""));
  }

  get href(): string {
    return this.attributes.get("href") ?? "";
  }
  set href(v: string) {
    this.attributes.set("href", String(v ?? ""));
  }

  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof FakeText ? c.data : (c as FakeElement).textContent))
      .join("");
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
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) ?? null) : null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  contains(node: FakeNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    for (const child of this.childNodes) {
      if (child === node) return true;
      if (child instanceof FakeElement && child.contains(node)) return true;
    }
    return false;
  }

  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    const key = type.toLowerCase();
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    this.listeners.get(type.toLowerCase())?.delete(fn);
  }

  focus(): void {}
  blur(): void {}
  select(): void {}

  hasClass(name: string): boolean {
    return this.className.split(/\s+/).includes(name);
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        if (predicate(node)) out.push(node);
        for (const child of node.childNodes) walk(child);
      }
    };
    for (const child of this.childNodes) walk(child);
    return out;
  }

  findFirst(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(predicate)[0];
  }

  findByClass(className: string): FakeElement | undefined {
    return this.findFirst((el) => el.hasClass(className));
  }

  findByTestId(testId: string): FakeElement | undefined {
    return this.findFirst((el) => el.getAttribute("data-testid") === testId);
  }
}

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, String(value));
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

function makeEmptyOrient(): OrientOutput {
  return {
    actor: "human:alice",
    sections: [],
    my_open_tasks: [],
    waiting_on: [],
    inbox_cursor: 0,
    recent_changes: [],
    getting_started: {
      connected_agents: 0,
      connected_agent_ids: [],
      imported_docs: 0,
      total_concepts: 0,
      open_blockers: 0,
      steps: {
        connect_agent: false,
        import_docs: false,
      },
      next_step: {
        id: "connect_agent",
        label: "Connect an agent",
        command: "npx loredesk mcp",
        hint: "Connect an MCP client",
      },
    },
  };
}

interface TestEnv {
  setMeta(name: string, content: string | null): void;
  clearMetas(): void;
  mount(vnode: ComponentChild): FakeElement;
  cleanup(): Promise<void>;
}

let activeEnv: TestEnv | null = null;

function setupEnv(opts: { sessionToken?: string } = {}): TestEnv {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const prevWin = (globalThis as unknown as { window?: unknown }).window;
  const prevFetch = globalThis.fetch;

  const head = new FakeElement("head");
  const body = new FakeElement("body");
  const documentElement = new FakeElement("html");

  const fakeDocument = {
    head,
    body,
    documentElement,
    visibilityState: "visible",
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (data: string) => new FakeText(data),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    querySelector: (selector: string): FakeElement | null => {
      const match = /^meta\[name="([^"]+)"\]$/.exec(selector);
      if (!match) return null;
      const targetName = match[1];
      for (const child of head.childNodes) {
        if (
          child instanceof FakeElement &&
          child.localName === "meta" &&
          child.getAttribute("name") === targetName
        ) {
          return child;
        }
      }
      return null;
    },
  };

  const sessionStorage = createMemoryStorage(
    opts.sessionToken ? { "loredesk.token": opts.sessionToken } : {},
  );
  const localStorage = createMemoryStorage();

  const fakeWindow = {
    location: { pathname: "/", search: "", hash: "", origin: "http://127.0.0.1:4747" },
    history: { pushState: vi.fn(), replaceState: vi.fn() },
    sessionStorage,
    localStorage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  (globalThis as unknown as { window: unknown }).window = fakeWindow;

  const mounted: FakeElement[] = [];

  const env: TestEnv = {
    setMeta(name, content) {
      for (const child of [...head.childNodes]) {
        if (
          child instanceof FakeElement &&
          child.localName === "meta" &&
          child.getAttribute("name") === name
        ) {
          head.removeChild(child);
        }
      }
      if (content !== null) {
        const meta = new FakeElement("meta");
        meta.setAttribute("name", name);
        meta.setAttribute("content", content);
        head.appendChild(meta);
      }
      resetHostChromeCache();
      resetBasePathCache();
    },
    clearMetas() {
      for (const child of [...head.childNodes]) {
        head.removeChild(child);
      }
      resetHostChromeCache();
      resetBasePathCache();
    },
    mount(vnode) {
      const container = new FakeElement("div");
      mounted.push(container);
      render(vnode, container as unknown as Element);
      return container;
    },
    async cleanup() {
      for (const c of mounted) {
        render(null, c as unknown as Element);
      }
      mounted.length = 0;
      // Allow Preact's deferred effect cleanups to run while window/document are still defined.
      await flush();
      // Preact schedules passive-effect cleanups after paint (setTimeout fallback without rAF).
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 150));
      env.clearMetas();
      globalThis.fetch = prevFetch;
      if (prevDoc === undefined) {
        delete (globalThis as unknown as { document?: unknown }).document;
      } else {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
      }
      if (prevWin === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = prevWin;
      }
    },
  };

  activeEnv = env;
  return env;
}

function mockTokenDeskFetch(): void {
  const orient = makeEmptyOrient();
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/v1/health")) {
      return new Response(JSON.stringify({ ok: true, auth: "token", version: "0.7.4" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/v1/orient")) {
      return new Response(JSON.stringify(orient), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/api/v1/actors")) {
      return new Response(JSON.stringify({ actors: [{ id: "human:alice", name: "Alice" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/v1/tasks")) {
      return new Response(JSON.stringify({ tasks: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/v1/agents/coordination")) {
      return new Response(
        JSON.stringify({ summary: { stale_claims: 0 }, agents: [], claims: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/api/v1/events/stream")) {
      return new Response(null, { status: 200 });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush();
  }
}

afterEach(async () => {
  await activeEnv?.cleanup();
  activeEnv = null;
  resetHostChromeCache();
  resetBasePathCache();
  vi.restoreAllMocks();
});

describe("isExternalHostChrome detection", () => {
  it("returns false when meta is absent, empty, or another value", () => {
    const env = setupEnv();
    expect(isExternalHostChrome()).toBe(false);

    env.setMeta("loredesk-host-chrome", "");
    expect(isExternalHostChrome()).toBe(false);

    env.setMeta("loredesk-host-chrome", "standalone");
    expect(isExternalHostChrome()).toBe(false);
  });

  it("matches 'external' case-insensitively with whitespace trimmed and caches the result", () => {
    const env = setupEnv();
    env.setMeta("loredesk-host-chrome", "  ExTeRnAl  ");
    expect(isExternalHostChrome()).toBe(true);

    // Mutating meta without reset returns cached value.
    const meta = document.querySelector('meta[name="loredesk-host-chrome"]');
    meta?.setAttribute("content", "none");
    expect(isExternalHostChrome()).toBe(true);

    resetHostChromeCache();
    expect(isExternalHostChrome()).toBe(false);
  });
});

describe("App sidebar and HomePage under external host chrome", () => {
  it("hides badge, actor row, footer theme button, sign out, Acting as, and local checklist while rendering the onboarding slot when external", async () => {
    const env = setupEnv({ sessionToken: "tok_test_external" });
    env.setMeta("loredesk-host-chrome", "external");
    mockTokenDeskFetch();

    const root = env.mount(h(App, {}));
    await waitFor(
      () =>
        Boolean(root.findByClass("sidebar-footer")) &&
        Boolean(root.findFirst((el) => el.hasAttribute("data-host-onboarding-slot"))),
    );

    // Version badge hidden
    expect(root.findByClass("sidebar-version-badge")).toBeUndefined();

    // Footer container exists and is empty (no actor row, no theme toggle, no sign out)
    const footer = root.findByClass("sidebar-footer");
    expect(footer).toBeDefined();
    expect(footer?.childNodes).toHaveLength(0);
    expect(root.findByClass("sidebar-actor-row")).toBeUndefined();
    expect(root.findByClass("sidebar-signout-btn")).toBeUndefined();
    expect(
      footer?.findFirst(
        (el) =>
          el.getAttribute("aria-label") === "Dark theme" ||
          el.getAttribute("aria-label") === "Light theme",
      ),
    ).toBeUndefined();

    // HomePage hides "Acting as ..." and local onboarding checklist, renders host slot
    expect(root.textContent).not.toContain("Acting as");
    expect(root.findByTestId("onboarding-card")).toBeUndefined();
    expect(root.findByTestId("onboarding-banner")).toBeUndefined();
    const slot = root.findFirst((el) => el.hasAttribute("data-host-onboarding-slot"));
    expect(slot).toBeDefined();
    expect(slot?.getAttribute("data-host-onboarding-slot")).toBe("");
    expect(slot?.hasClass("host-onboarding-slot")).toBe(true);
  });

  it("renders badge, actor row, footer theme button, sign out, Acting as, and local checklist without slot when meta is missing", async () => {
    const env = setupEnv({ sessionToken: "tok_test_standalone" });
    mockTokenDeskFetch();

    const root = env.mount(h(App, {}));
    await waitFor(
      () =>
        Boolean(root.findByClass("sidebar-footer")) &&
        Boolean(root.findByTestId("onboarding-card")),
    );

    // Version badge present
    const badge = root.findByClass("sidebar-version-badge");
    expect(badge).toBeDefined();
    expect(badge?.textContent).toBe("v0.7.4");

    // Sidebar footer populated with actor row and sign out button, but no duplicate theme toggle
    const footer = root.findByClass("sidebar-footer");
    expect(footer).toBeDefined();
    expect(footer?.findByClass("sidebar-actor-row")).toBeDefined();
    expect(footer?.findByClass("sidebar-signout-btn")).toBeDefined();
    expect(
      footer?.findFirst(
        (el) =>
          el.getAttribute("aria-label") === "Dark theme" ||
          el.getAttribute("aria-label") === "Light theme",
      ),
    ).toBeUndefined();

    // Exactly one page-level theme toggle exists ("Switch to dark theme" or "Switch to light theme")
    const themeToggles = root.findAll(
      (el) =>
        el.getAttribute("aria-label") === "Switch to dark theme" ||
        el.getAttribute("aria-label") === "Switch to light theme",
    );
    expect(themeToggles).toHaveLength(1);

    // HomePage shows "Acting as ..." and local onboarding checklist, no host onboarding slot
    expect(root.textContent).toContain("Acting as");
    expect(root.findByTestId("onboarding-card")).toBeDefined();
    expect(root.findFirst((el) => el.hasAttribute("data-host-onboarding-slot"))).toBeUndefined();
  });

  it("HomePage directly swaps local onboarding checklist for host onboarding slot in external mode", async () => {
    const env = setupEnv();
    const orient = makeEmptyOrient();
    const api = {
      actor: "human:alice",
      orient: vi.fn(async () => orient),
      subscribeEvents: vi.fn(() => () => {}),
    } as unknown as ApiClient;

    env.setMeta("loredesk-host-chrome", "external");
    const externalRoot = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "" }),
    );
    await waitFor(() =>
      Boolean(externalRoot.findFirst((el) => el.hasAttribute("data-host-onboarding-slot"))),
    );

    expect(externalRoot.textContent).not.toContain("Acting as");
    expect(externalRoot.findByTestId("onboarding-card")).toBeUndefined();
    expect(externalRoot.findByTestId("onboarding-banner")).toBeUndefined();
    const slot = externalRoot.findFirst((el) => el.hasAttribute("data-host-onboarding-slot"));
    expect(slot).toBeDefined();
    expect(slot?.getAttribute("data-host-onboarding-slot")).toBe("");
    expect(slot?.hasClass("host-onboarding-slot")).toBe(true);

    env.clearMetas();
    const standaloneRoot = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "" }),
    );
    await waitFor(() => Boolean(standaloneRoot.findByTestId("onboarding-card")));

    expect(standaloneRoot.textContent).toContain("Acting as");
    expect(standaloneRoot.findByTestId("onboarding-card")).toBeDefined();
    expect(
      standaloneRoot.findFirst((el) => el.hasAttribute("data-host-onboarding-slot")),
    ).toBeUndefined();
  });

  it("styles .sidebar-header with min-width: 0 and overflow: hidden", () => {
    const stylesCss = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const headerBlock = stylesCss.match(/\.sidebar-header\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(headerBlock).toContain("min-width: 0;");
    expect(headerBlock).toContain("overflow: hidden;");
  });
});
