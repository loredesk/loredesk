import { type ComponentChild, h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Link } from "./components/Link.js";
import {
  getBasePath,
  navigateTo,
  parseRoute,
  resetBasePathCache,
  stripBasePath,
  withBasePath,
} from "./lib/router.js";

// Minimal zero-dependency DOM shim for router & Link tests in Node.
interface FakeClickEvent {
  type: string;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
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
  private listeners = new Map<string, Set<(ev: FakeClickEvent) => void>>();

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

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, fn: (ev: FakeClickEvent) => void): void {
    const key = type.toLowerCase();
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: FakeClickEvent) => void): void {
    this.listeners.get(type.toLowerCase())?.delete(fn);
  }

  click(overrides: Partial<FakeClickEvent> = {}): FakeClickEvent {
    const ev: FakeClickEvent = {
      type: "click",
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...overrides,
    };
    const handlers = this.listeners.get("click");
    if (handlers) {
      for (const fn of [...handlers]) fn.call(this, ev);
    }
    return ev;
  }
}

interface TestDomHandle {
  setMeta(name: string, content: string | null): void;
  clearMetas(): void;
  pushState: ReturnType<typeof vi.fn>;
  replaceState: ReturnType<typeof vi.fn>;
  dispatchEvent: ReturnType<typeof vi.fn>;
  mount(vnode: ComponentChild): FakeElement;
  cleanup(): void;
}

let activeDom: TestDomHandle | null = null;

function setupDom(): TestDomHandle {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const prevWin = (globalThis as unknown as { window?: unknown }).window;
  const prevPopState = (globalThis as unknown as { PopStateEvent?: unknown }).PopStateEvent;

  const head = new FakeElement("head");
  const pushState = vi.fn();
  const replaceState = vi.fn();
  const dispatchEvent = vi.fn();

  const fakeDocument = {
    head,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (data: string) => new FakeText(data),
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

  if (typeof prevPopState === "undefined") {
    class FakePopStateEvent extends Event {
      readonly state: unknown;
      constructor(type: string, init?: { state?: unknown }) {
        super(type);
        this.state = init?.state ?? null;
      }
    }
    (globalThis as unknown as { PopStateEvent: unknown }).PopStateEvent = FakePopStateEvent;
  }

  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  (globalThis as unknown as { window: unknown }).window = {
    location: { pathname: "/", search: "", hash: "", origin: "http://127.0.0.1:4747" },
    history: { pushState, replaceState },
    dispatchEvent,
  };

  const mountedContainers: FakeElement[] = [];

  const handle: TestDomHandle = {
    setMeta(name: string, content: string | null) {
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
      resetBasePathCache();
    },
    clearMetas() {
      for (const child of [...head.childNodes]) {
        head.removeChild(child);
      }
      resetBasePathCache();
    },
    pushState,
    replaceState,
    dispatchEvent,
    mount(vnode) {
      const container = new FakeElement("div");
      mountedContainers.push(container);
      render(vnode, container as unknown as Element);
      return container;
    },
    cleanup() {
      for (const c of mountedContainers) {
        render(null, c as unknown as Element);
      }
      mountedContainers.length = 0;
      handle.clearMetas();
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
      if (prevPopState === undefined) {
        delete (globalThis as unknown as { PopStateEvent?: unknown }).PopStateEvent;
      } else {
        (globalThis as unknown as { PopStateEvent: unknown }).PopStateEvent = prevPopState;
      }
    },
  };

  activeDom = handle;
  return handle;
}

afterEach(() => {
  activeDom?.cleanup();
  activeDom = null;
  resetBasePathCache();
  vi.restoreAllMocks();
});

describe("router base path normalization and caching", () => {
  it("returns empty string when meta is absent or empty", () => {
    const dom = setupDom();
    expect(getBasePath()).toBe("");

    dom.setMeta("loredesk-base-path", "");
    expect(getBasePath()).toBe("");

    dom.setMeta("loredesk-base-path", "   ");
    expect(getBasePath()).toBe("");

    dom.setMeta("loredesk-base-path", "/");
    expect(getBasePath()).toBe("");
  });

  it("normalizes valid mount base paths by trimming, collapsing slashes, and stripping trailing slash", () => {
    const dom = setupDom();

    dom.setMeta("loredesk-base-path", "/desk/demo");
    expect(getBasePath()).toBe("/desk/demo");

    dom.setMeta("loredesk-base-path", "  /desk/demo/  ");
    expect(getBasePath()).toBe("/desk/demo");

    dom.setMeta("loredesk-base-path", "/desk///demo///");
    expect(getBasePath()).toBe("/desk/demo");
  });

  it("rejects protocol-relative URLs, schemes, backslashes, parent traversal, and control characters", () => {
    const dom = setupDom();
    const rejected = [
      "//evil.com",
      "//evil.com/desk",
      "///triple",
      "https://x",
      "http://example.com/desk",
      "javascript:alert(1)",
      "desk/demo",
      "/desk\\demo",
      "/desk/../other",
      "/..",
      "/desk/\u0000demo",
      "/desk/\ndemo",
      "/desk/\u007fdemo",
    ];
    for (const bad of rejected) {
      dom.setMeta("loredesk-base-path", bad);
      expect(getBasePath(), `expected ${JSON.stringify(bad)} to be rejected`).toBe("");
    }
  });

  it("caches the read value until resetBasePathCache is called", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");
    expect(getBasePath()).toBe("/desk/demo");

    // Mutating the meta without resetting cache still returns cached value.
    const meta = document.querySelector('meta[name="loredesk-base-path"]');
    meta?.setAttribute("content", "/desk/other");
    expect(getBasePath()).toBe("/desk/demo");

    resetBasePathCache();
    expect(getBasePath()).toBe("/desk/other");
  });
});

describe("withBasePath and stripBasePath", () => {
  it("acts as identity when meta is absent or empty", () => {
    const dom = setupDom();
    for (const sample of ["/", "/agents", "/concepts/a/b?edit=1", "/tasks#top", "https://x"]) {
      expect(withBasePath(sample)).toBe(sample);
      expect(stripBasePath(sample)).toBe(sample);
    }

    dom.setMeta("loredesk-base-path", "");
    expect(withBasePath("/agents")).toBe("/agents");
    expect(stripBasePath("/agents")).toBe("/agents");
  });

  it("prefixes app paths and round-trips with stripBasePath when mounted under /desk/demo", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");

    expect(withBasePath("/")).toBe("/desk/demo/");
    expect(withBasePath("/agents")).toBe("/desk/demo/agents");
    expect(withBasePath("/concepts/company/pricing?edit=1")).toBe(
      "/desk/demo/concepts/company/pricing?edit=1",
    );
    expect(withBasePath("/?q=pricing")).toBe("/desk/demo/?q=pricing");

    // Round-trips for pathnames
    expect(stripBasePath(withBasePath("/"))).toBe("/");
    expect(stripBasePath(withBasePath("/agents"))).toBe("/agents");
    expect(stripBasePath(withBasePath("/concepts/company/pricing"))).toBe(
      "/concepts/company/pricing",
    );
    expect(stripBasePath("/desk/demo")).toBe("/");
    expect(stripBasePath("/desk/demo/")).toBe("/");
    expect(stripBasePath("/desk/demo/agents")).toBe("/agents");
    // Must not strip a partial segment match
    expect(stripBasePath("/desk/demo2/agents")).toBe("/desk/demo2/agents");
    expect(withBasePath("/desk/demo2")).toBe("/desk/demo/desk/demo2");
  });

  it("does not double-prefix already-prefixed paths or external/relative URLs", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");

    expect(withBasePath("/desk/demo")).toBe("/desk/demo");
    expect(withBasePath("/desk/demo/")).toBe("/desk/demo/");
    expect(withBasePath("/desk/demo/agents")).toBe("/desk/demo/agents");
    expect(withBasePath("/desk/demo?q=1")).toBe("/desk/demo?q=1");
    expect(withBasePath("/desk/demo#section")).toBe("/desk/demo#section");

    expect(withBasePath("//evil.com/path")).toBe("//evil.com/path");
    expect(withBasePath("https://example.com/agents")).toBe("https://example.com/agents");
    expect(withBasePath("#anchor")).toBe("#anchor");
    expect(withBasePath("relative/path")).toBe("relative/path");
  });
});

describe("parseRoute, navigateTo, and Link with base path", () => {
  it("parses mounted sub-paths such as /desk/demo/agents to the agents route", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");

    expect(parseRoute("/desk/demo/agents", "")).toEqual({ page: "agents" });
    expect(parseRoute("/desk/demo/agents", "?view=chains&agent=agent:alpha")).toEqual({
      page: "agents",
      view: "chains",
      agent: "agent:alpha",
    });
    expect(parseRoute("/desk/demo", "")).toEqual({ page: "home", query: "", folder: "" });
    expect(parseRoute("/desk/demo/", "?q=pricing&under=company")).toEqual({
      page: "home",
      query: "pricing",
      folder: "company",
    });
    expect(parseRoute("/desk/demo/concepts/company/pricing", "?edit=1")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: true,
    });
  });

  it("navigateTo pushes or replaces prefixed URLs when base path is configured", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");

    navigateTo("/agents");
    expect(dom.pushState).toHaveBeenCalledWith(null, "", "/desk/demo/agents");
    expect(dom.dispatchEvent).toHaveBeenCalledTimes(1);

    navigateTo("/", true);
    expect(dom.replaceState).toHaveBeenCalledWith(null, "", "/desk/demo/");
    expect(dom.dispatchEvent).toHaveBeenCalledTimes(2);
  });

  it("Link renders prefixed href and navigates without double-prefixing on click", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");

    const root = dom.mount(h(Link, { href: "/agents" }, "Agents"));
    const anchor = root.firstChild as FakeElement;
    expect(anchor.localName).toBe("a");
    expect(anchor.getAttribute("href")).toBe("/desk/demo/agents");

    const ev = anchor.click();
    expect(ev.defaultPrevented).toBe(true);
    expect(dom.pushState).toHaveBeenCalledTimes(1);
    expect(dom.pushState).toHaveBeenCalledWith(null, "", "/desk/demo/agents");
  });

  it("Link renders root href as basePath + '/' and keeps href unchanged when meta is absent", () => {
    const dom = setupDom();
    dom.setMeta("loredesk-base-path", "/desk/demo");

    const mountedWithBase = dom.mount(h(Link, { href: "/" }, "Home"));
    const baseAnchor = mountedWithBase.firstChild as FakeElement;
    expect(baseAnchor.getAttribute("href")).toBe("/desk/demo/");
    baseAnchor.click();
    expect(dom.pushState).toHaveBeenCalledWith(null, "", "/desk/demo/");

    dom.clearMetas();
    const mountedStandalone = dom.mount(h(Link, { href: "/agents" }, "Agents"));
    const standaloneAnchor = mountedStandalone.firstChild as FakeElement;
    expect(standaloneAnchor.getAttribute("href")).toBe("/agents");
    standaloneAnchor.click();
    expect(dom.pushState).toHaveBeenLastCalledWith(null, "", "/agents");
  });
});
