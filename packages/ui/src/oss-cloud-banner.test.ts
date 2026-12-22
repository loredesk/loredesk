import { readFileSync } from "node:fs";
import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OssCloudBanner, type OssCloudBannerProps } from "./components/OssCloudBanner.js";
import {
  type BannerStorage,
  DELAY_MS,
  DISMISS_KEY,
  dismissOssCloudBanner,
  ensureFirstSeen,
  FIRST_SEEN_KEY,
  OSS_CLOUD_URL,
  shouldShowOssCloudBanner,
} from "./lib/oss-cloud-banner.js";

const BASE_NOW = Date.parse("2026-12-22T08:00:00.000Z");

function createMemoryStorage(initial: Record<string, string> = {}): BannerStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key: string): string | null {
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      data.set(key, String(value));
    },
  };
}

// Minimal zero-dependency DOM shim for mounting Preact in Node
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

  get target(): string {
    return this.attributes.get("target") ?? "";
  }
  set target(v: string) {
    this.attributes.set("target", String(v ?? ""));
  }

  get rel(): string {
    return this.attributes.get("rel") ?? "";
  }
  set rel(v: string) {
    this.attributes.set("rel", String(v ?? ""));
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

  removeAttribute(name: string): void {
    this.attributes.delete(name);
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

  click(): void {
    const ev: FakeEvent = {
      type: "click",
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    const handlers = this.listeners.get("click");
    if (handlers) {
      for (const fn of [...handlers]) fn.call(this, ev);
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
    for (const child of this.childNodes) walk(child);
    return out;
  }

  findByTestId(testId: string): FakeElement | undefined {
    return this.findAll((el) => el.getAttribute("data-testid") === testId)[0];
  }
}

let teardownDom: (() => void) | null = null;

function mountBanner(props: OssCloudBannerProps): FakeElement {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const fakeDocument = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (data: string) => new FakeText(data),
  };
  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  const container = new FakeElement("div");

  render(h(OssCloudBanner, props), container as unknown as Element);

  teardownDom = () => {
    render(null, container as unknown as Element);
    if (prevDoc === undefined) {
      delete (globalThis as unknown as { document?: unknown }).document;
    } else {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
  };

  return container;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => {
  teardownDom?.();
  teardownDom = null;
});

describe("OssCloudBanner pure decision logic", () => {
  it("exports exact storage keys and 72h delay constant", () => {
    expect(DISMISS_KEY).toBe("loredesk.oss.cloudBannerDismissed");
    expect(FIRST_SEEN_KEY).toBe("loredesk.oss.firstSeenAt");
    expect(DELAY_MS).toBe(3 * 24 * 60 * 60 * 1000);
    expect(OSS_CLOUD_URL).toBe("https://loredesk.ai");
  });

  it("returns true when all 5 conditions pass", () => {
    const storage = createMemoryStorage({
      [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS - 10_000),
    });
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: true,
        authMode: "local",
        readOnly: false,
        okfPagesCount: 5,
        tasksCount: 3,
        storage,
        now: BASE_NOW,
      }),
    ).toBe(true);
  });

  it("fails closed when each of the 5 conditions fails individually", () => {
    const oldFirstSeen = String(BASE_NOW - DELAY_MS - 1_000);

    // Condition 1: allowLocalVault !== true
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: false,
        authMode: "local",
        readOnly: false,
        okfPagesCount: 10,
        tasksCount: 10,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: oldFirstSeen }),
        now: BASE_NOW,
      }),
    ).toBe(false);

    // Condition 2: hosted / non-local authMode or readOnly
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: true,
        authMode: "token",
        readOnly: false,
        okfPagesCount: 10,
        tasksCount: 10,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: oldFirstSeen }),
        now: BASE_NOW,
      }),
    ).toBe(false);

    // Condition 3: dismissed === "1"
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: true,
        authMode: "local",
        readOnly: false,
        okfPagesCount: 10,
        tasksCount: 10,
        storage: createMemoryStorage({
          [FIRST_SEEN_KEY]: oldFirstSeen,
          [DISMISS_KEY]: "1",
        }),
        now: BASE_NOW,
      }),
    ).toBe(false);

    // Condition 4: firstSeenAt too recent (< 72h)
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: true,
        authMode: "local",
        readOnly: false,
        okfPagesCount: 10,
        tasksCount: 10,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS + 1) }),
        now: BASE_NOW,
      }),
    ).toBe(false);

    // Condition 5: counts below thresholds
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: true,
        authMode: "local",
        readOnly: false,
        okfPagesCount: 4,
        tasksCount: 2,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: oldFirstSeen }),
        now: BASE_NOW,
      }),
    ).toBe(false);
  });

  it("writes firstSeenAt on Day 0 via ensureFirstSeen and returns false", () => {
    const storage = createMemoryStorage();
    expect(storage.getItem(FIRST_SEEN_KEY)).toBeNull();

    const first = ensureFirstSeen(storage, BASE_NOW);
    expect(first).toBe(BASE_NOW);
    expect(storage.getItem(FIRST_SEEN_KEY)).toBe(String(BASE_NOW));

    // Subsequent call preserves original firstSeenAt
    expect(ensureFirstSeen(storage, BASE_NOW + 5000)).toBe(BASE_NOW);
    expect(storage.getItem(FIRST_SEEN_KEY)).toBe(String(BASE_NOW));

    // Fresh storage through shouldShowOssCloudBanner writes Day 0 key and returns false
    const freshStorage = createMemoryStorage();
    expect(
      shouldShowOssCloudBanner({
        allowLocalVault: true,
        authMode: "local",
        readOnly: false,
        okfPagesCount: 10,
        tasksCount: 10,
        storage: freshStorage,
        now: BASE_NOW,
      }),
    ).toBe(false);
    expect(freshStorage.getItem(FIRST_SEEN_KEY)).toBe(String(BASE_NOW));
  });

  it("enforces exact 72h boundary (72h -> true, 72h-1ms -> false, >72h -> true) and non-finite firstSeenAt -> false", () => {
    const baseInput = {
      allowLocalVault: true,
      authMode: "local" as const,
      readOnly: false,
      okfPagesCount: 5,
      tasksCount: 0,
      now: BASE_NOW,
    };

    // Exactly 72h -> true
    expect(
      shouldShowOssCloudBanner({
        ...baseInput,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS) }),
      }),
    ).toBe(true);

    // 72h - 1ms -> false
    expect(
      shouldShowOssCloudBanner({
        ...baseInput,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS + 1) }),
      }),
    ).toBe(false);

    // Older than 72h -> true
    expect(
      shouldShowOssCloudBanner({
        ...baseInput,
        storage: createMemoryStorage({ [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS - 60_000) }),
      }),
    ).toBe(true);

    // Non-finite or blank firstSeenAt -> false
    for (const bad of ["not-a-number", "NaN", "Infinity", "-Infinity", "", "   "]) {
      expect(
        shouldShowOssCloudBanner({
          ...baseInput,
          storage: createMemoryStorage({ [FIRST_SEEN_KEY]: bad }),
        }),
      ).toBe(false);
    }
  });

  it("enforces count thresholds (4&2 -> false, 5&0 -> true, 0&3 -> true) and undefined counts -> false", () => {
    const storage = createMemoryStorage({
      [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS),
    });
    const base = {
      allowLocalVault: true,
      authMode: "local" as const,
      readOnly: false,
      storage,
      now: BASE_NOW,
    };

    expect(shouldShowOssCloudBanner({ ...base, okfPagesCount: 4, tasksCount: 2 })).toBe(false);
    expect(shouldShowOssCloudBanner({ ...base, okfPagesCount: 5, tasksCount: 0 })).toBe(true);
    expect(shouldShowOssCloudBanner({ ...base, okfPagesCount: 0, tasksCount: 3 })).toBe(true);
    expect(
      shouldShowOssCloudBanner({ ...base, okfPagesCount: undefined, tasksCount: undefined }),
    ).toBe(false);
    expect(shouldShowOssCloudBanner({ ...base, okfPagesCount: undefined, tasksCount: 2 })).toBe(
      false,
    );
    expect(shouldShowOssCloudBanner({ ...base, okfPagesCount: 4, tasksCount: undefined })).toBe(
      false,
    );
  });

  it("returns false in all hosted / non-local / read-only variants without touching storage", () => {
    const getItem = vi.fn(() => String(BASE_NOW - DELAY_MS));
    const setItem = vi.fn();
    const spyStorage: BannerStorage = { getItem, setItem };

    const hostedCases = [
      { allowLocalVault: false, authMode: "local" as const, readOnly: false },
      { allowLocalVault: undefined, authMode: "local" as const, readOnly: false },
      { allowLocalVault: true, authMode: "token" as const, readOnly: false },
      { allowLocalVault: false, authMode: "token" as const, readOnly: false },
      { allowLocalVault: true, authMode: "public-read" as const, readOnly: false },
      { allowLocalVault: true, authMode: "public-read" as const, readOnly: true },
      { allowLocalVault: true, authMode: "local" as const, readOnly: true },
    ];

    for (const variant of hostedCases) {
      expect(
        shouldShowOssCloudBanner({
          ...variant,
          okfPagesCount: 100,
          tasksCount: 100,
          storage: spyStorage,
          now: BASE_NOW,
        }),
      ).toBe(false);
    }

    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  it("returns false when storage throws on getItem or setItem or is null", () => {
    const throwingGet: BannerStorage = {
      getItem() {
        throw new Error("SecurityError: storage blocked");
      },
      setItem() {},
    };
    const throwingSet: BannerStorage = {
      getItem() {
        return null;
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };

    const base = {
      allowLocalVault: true,
      authMode: "local" as const,
      readOnly: false,
      okfPagesCount: 10,
      tasksCount: 10,
      now: BASE_NOW,
    };

    expect(shouldShowOssCloudBanner({ ...base, storage: throwingGet })).toBe(false);
    expect(shouldShowOssCloudBanner({ ...base, storage: throwingSet })).toBe(false);
    expect(shouldShowOssCloudBanner({ ...base, storage: null })).toBe(false);
    expect(shouldShowOssCloudBanner({ ...base, storage: undefined })).toBe(false);
    expect(() => dismissOssCloudBanner(throwingSet)).not.toThrow();
  });

  it("persists '1' on dismissOssCloudBanner so banner stays hidden", () => {
    const storage = createMemoryStorage({
      [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS),
    });
    const input = {
      allowLocalVault: true,
      authMode: "local" as const,
      readOnly: false,
      okfPagesCount: 5,
      tasksCount: 0,
      storage,
      now: BASE_NOW,
    };

    expect(shouldShowOssCloudBanner(input)).toBe(true);
    dismissOssCloudBanner(storage);
    expect(storage.getItem(DISMISS_KEY)).toBe("1");
    expect(shouldShowOssCloudBanner(input)).toBe(false);
  });
});

describe("OssCloudBanner component", () => {
  it("renders exact copy, attributes, and testids when eligible, then hides immediately on dismiss click", async () => {
    const storage = createMemoryStorage({
      [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS),
    });
    const root = mountBanner({
      allowLocalVault: true,
      authMode: "local",
      readOnly: false,
      okfPagesCount: 5,
      tasksCount: 0,
      storage,
      now: BASE_NOW,
    });

    const card = root.findByTestId("oss-cloud-banner");
    expect(card).toBeDefined();
    expect(card?.className).toBe("oss-cloud-banner");

    const text = card?.textContent ?? "";
    expect(text).toContain("Loredesk Cloud");
    expect(text).toContain(
      "Sync this desk across devices and share it with your team & AI agents.",
    );
    // No prices, plans, or currency symbols
    expect(text).not.toMatch(/[$€£¥]|\b(?:price|pricing|plan|plans|free|pro|tier|month|year)\b/i);

    const link = root.findByTestId("oss-cloud-banner-link");
    expect(link).toBeDefined();
    expect(link?.localName).toBe("a");
    expect(link?.textContent).toBe("Loredesk Cloud ↗");
    expect(link?.href).toBe("https://loredesk.ai");
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noopener noreferrer");

    const dismissBtn = root.findByTestId("oss-cloud-banner-dismiss");
    expect(dismissBtn).toBeDefined();
    expect(dismissBtn?.localName).toBe("button");
    expect(dismissBtn?.textContent).toBe("×");
    expect(dismissBtn?.getAttribute("aria-label")).toBe("Dismiss Loredesk Cloud banner");

    dismissBtn?.click();
    await flush();

    expect(root.findByTestId("oss-cloud-banner")).toBeUndefined();
    expect(storage.getItem(DISMISS_KEY)).toBe("1");
  });

  it("still hides immediately on dismiss click even if storage.setItem throws", async () => {
    const flakyStorage: BannerStorage = {
      getItem(key: string) {
        if (key === FIRST_SEEN_KEY) return String(BASE_NOW - DELAY_MS);
        return null;
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    const root = mountBanner({
      allowLocalVault: true,
      authMode: "local",
      readOnly: false,
      okfPagesCount: 0,
      tasksCount: 3,
      storage: flakyStorage,
      now: BASE_NOW,
    });

    expect(root.findByTestId("oss-cloud-banner")).toBeDefined();
    root.findByTestId("oss-cloud-banner-dismiss")?.click();
    await flush();
    expect(root.findByTestId("oss-cloud-banner")).toBeUndefined();
  });

  it("renders nothing when conditions are not met", () => {
    const storage = createMemoryStorage({
      [FIRST_SEEN_KEY]: String(BASE_NOW - DELAY_MS),
    });
    const root = mountBanner({
      allowLocalVault: false,
      authMode: "local",
      readOnly: false,
      okfPagesCount: 10,
      tasksCount: 10,
      storage,
      now: BASE_NOW,
    });

    expect(root.findByTestId("oss-cloud-banner")).toBeUndefined();
    expect(root.childNodes).toHaveLength(0);
  });

  it("is placed in App.tsx sidebar between .sidebar-settings-wrap and .sidebar-footer", () => {
    const appSrc = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
    const settingsIdx = appSrc.indexOf('class="sidebar-settings-wrap"');
    const bannerIdx = appSrc.indexOf("<OssCloudBanner");
    const footerIdx = appSrc.indexOf('class="sidebar-footer"');
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeGreaterThan(settingsIdx);
    expect(footerIdx).toBeGreaterThan(bannerIdx);
    // Token and public-read DeskShell paths pass allowLocalVault={false}
    expect(appSrc).toContain("allowLocalVault={false}");
  });
});
