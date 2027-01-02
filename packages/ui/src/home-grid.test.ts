import { readFileSync } from "node:fs";
import { type ComponentChild, h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "./lib/api.js";
import { resetHostChromeCache } from "./lib/host-chrome.js";
import { resetBasePathCache } from "./lib/router.js";
import type { Concept, OrientOutput } from "./lib/types.js";
import { ConceptPage } from "./pages/ConceptPage.js";
import { HomePage } from "./pages/HomePage.js";

// Minimal zero-dependency DOM shim for mounting HomePage in Node.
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

  dispatchEvent(ev: FakeEvent): boolean {
    const handlers = this.listeners.get(ev.type.toLowerCase());
    if (handlers) {
      for (const fn of handlers) fn.call(this, ev);
    }
    return !ev.defaultPrevented;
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
    this.dispatchEvent(ev);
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

interface TestEnv {
  mount(vnode: ComponentChild): FakeElement;
  cleanup(): Promise<void>;
}

let activeEnv: TestEnv | null = null;

function setupEnv(): TestEnv {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const prevWin = (globalThis as unknown as { window?: unknown }).window;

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

  const sessionStorage = createMemoryStorage();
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
      await flush();
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 150));
      resetHostChromeCache();
      resetBasePathCache();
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

function elementChildren(el: FakeElement): FakeElement[] {
  return el.childNodes.filter(
    (node): node is FakeElement => node instanceof FakeElement && node.nodeType === 1,
  );
}

function isHomeGridReady(root: FakeElement): boolean {
  if (!root.findByClass("home-grid")) return false;
  return !root.textContent.includes("Loading desk...");
}

function makeOrient(overrides: Partial<OrientOutput> = {}): OrientOutput {
  return {
    actor: "human:alice",
    sections: [],
    my_open_tasks: [],
    waiting_on: [],
    inbox_cursor: 0,
    recent_changes: [],
    ...overrides,
  };
}

function makeApi(orient: OrientOutput): ApiClient {
  return {
    actor: orient.actor,
    orient: vi.fn(async () => orient),
    subscribeEvents: vi.fn(() => () => {}),
  } as unknown as ApiClient;
}

function extractMediaBlocks(css: string, query: string): string[] {
  const blocks: string[] = [];
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(query, idx);
    if (start === -1) break;
    const openBrace = css.indexOf("{", start + query.length);
    if (openBrace === -1) break;
    let depth = 1;
    let pos = openBrace + 1;
    while (pos < css.length && depth > 0) {
      const ch = css[pos];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      pos++;
    }
    blocks.push(css.slice(openBrace + 1, pos - 1));
    idx = pos;
  }
  return blocks;
}

afterEach(async () => {
  await activeEnv?.cleanup();
  activeEnv = null;
  resetHostChromeCache();
  resetBasePathCache();
  vi.restoreAllMocks();
});

describe("HomePage home-grid layout", () => {
  it("renders Sections, My open tasks and Recent changes as direct children of .home-grid.home-grid-empty when there are no sections", async () => {
    const env = setupEnv();
    const api = makeApi(makeOrient());

    const root = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "" }),
    );
    await waitFor(() => isHomeGridReady(root));

    const grid = root.findByClass("home-grid");
    expect(grid).toBeDefined();
    if (!grid) return;

    expect(grid.hasClass("home-grid-empty")).toBe(true);

    const children = elementChildren(grid);
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(child.hasClass("card")).toBe(true);
    }
    expect(children.some((c) => c.hasClass("stack") && !c.hasClass("card"))).toBe(false);

    expect(children[0]?.textContent).toContain("Sections");
    expect(children[1]?.textContent).toContain("My open tasks");
    expect(children[2]?.textContent).toContain("Recent changes");
  });

  it("omits My open tasks for read-only viewers", async () => {
    const env = setupEnv();
    const api = makeApi(makeOrient());

    const root = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "", readOnly: true }),
    );
    await waitFor(() => isHomeGridReady(root));

    const grid = root.findByClass("home-grid");
    expect(grid).toBeDefined();
    if (!grid) return;

    expect(grid.hasClass("home-grid-empty")).toBe(true);

    const children = elementChildren(grid);
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(child.hasClass("card")).toBe(true);
    }
    expect(children.some((c) => c.hasClass("stack") && !c.hasClass("card"))).toBe(false);

    expect(children[0]?.textContent).toContain("Sections");
    expect(children[1]?.textContent).toContain("Recent changes");
    expect(grid.textContent).not.toContain("My open tasks");
  });

  it("keeps the two-column layout without .home-grid-empty when sections exist", async () => {
    const env = setupEnv();
    const api = makeApi(makeOrient({ sections: [{ path: "company", concepts: 1 }] }));

    const root = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "" }),
    );
    await waitFor(() => root.textContent.includes("company/"));

    const grid = root.findByClass("home-grid");
    expect(grid).toBeDefined();
    if (!grid) return;

    expect(grid.hasClass("home-grid-empty")).toBe(false);

    const children = elementChildren(grid);
    expect(children).toHaveLength(2);
    const [leftCol, rightCol] = children;
    expect(leftCol?.hasClass("stack")).toBe(true);
    expect(rightCol?.hasClass("stack")).toBe(true);

    expect(leftCol?.findByTestId("home-sections-card")).toBeDefined();
    expect(leftCol?.textContent).toContain("Sections");

    expect(rightCol?.findByTestId("home-my-tasks-card")).toBeDefined();
    expect(rightCol?.findByTestId("home-recent-changes-card")).toBeDefined();
    expect(rightCol?.textContent).toContain("My open tasks");
    expect(rightCol?.textContent).toContain("Recent changes");
  });

  it("styles.css: empty grid, stretch alignment, onboarding slot and mobile collapse", () => {
    const rawCss = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");

    const baseHomeGridBlock = css.match(/(?:^|\n)\.home-grid\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(baseHomeGridBlock).toContain("align-items: stretch;");
    expect(baseHomeGridBlock).not.toContain("align-items: start;");

    const emptyGridBlock =
      css.match(/(?:^|\n)\.home-grid\.home-grid-empty\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(emptyGridBlock).toContain("repeat(auto-fit, minmax(260px, 1fr))");
    expect(emptyGridBlock).toContain("align-items: stretch;");

    const emptyCardBlock =
      css.match(/(?:^|\n)\.home-grid\.home-grid-empty\s*>\s*\.card\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(emptyCardBlock).toContain("height: 100%;");

    const onboardingSlotBlock =
      css.match(/(?:^|\n)\.host-onboarding-slot:not\(:empty\)\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(onboardingSlotBlock).toContain("width: 100%;");
    expect(onboardingSlotBlock).toContain("margin-bottom: 18px;");

    const targetedGridBlock = [
      ...css.matchAll(/\.knowledge-page\s+\.home-grid:not\(\.home-grid-empty\)\s*\{([^}]*)\}/g),
    ]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(targetedGridBlock).toContain("align-items: start;");
    const targetedSectionsBlock =
      css.match(
        /\.knowledge-page\s+\.home-grid:not\(\.home-grid-empty\)\s*>\s*\.home-knowledge-main\s*>\s*\.home-sections-card\s*\{([^}]*)\}/,
      )?.[1] ?? "";
    expect(targetedSectionsBlock).toContain("flex: 0 0 auto;");
    expect(targetedSectionsBlock).toContain("height: auto;");

    const mobileBlocks = extractMediaBlocks(css, "@media (max-width: 860px)");
    expect(mobileBlocks.length).toBeGreaterThan(0);

    let matchedRules = 0;
    const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
    for (const block of mobileBlocks) {
      for (const match of block.matchAll(rulePattern)) {
        const selectorText = match[1] ?? "";
        const declarations = match[2] ?? "";
        if (!declarations.includes("grid-template-columns")) continue;
        const selectors = selectorText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (selectors.includes(".home-grid")) {
          matchedRules++;
          expect(selectors).toContain(".home-grid.home-grid-empty");
        }
      }
    }
    expect(matchedRules).toBeGreaterThan(0);
  });

  it("styles.css: My tasks project filter select has no inner border, outline or shadow", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const resetRule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) =>
      (m[1] ?? "").includes(
        ".tasks-project-filter-control .tasks-project-filter-select:focus-visible",
      ),
    );
    expect(resetRule).toBeDefined();
    const selectors = (resetRule?.[1] ?? "").split(",").map((s) => s.trim());
    for (const state of ["", ":hover", ":focus", ":focus-visible"]) {
      expect(selectors).toContain(
        `.tasks-project-filter-control .tasks-project-filter-select${state}`,
      );
    }
    const decls = resetRule?.[2] ?? "";
    expect(decls).toContain("border: none;");
    expect(decls).toContain("outline: none;");
    expect(decls).toContain("box-shadow: none;");
    const focusWithin = [
      ...css.matchAll(/\.tasks-project-filter-control:focus-within\s*\{([^}]*)\}/g),
    ]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(focusWithin).toContain("outline: 2px solid var(--accent);");
  });

  it("syncs section tiles and Section select 1:1 with aria-pressed and accessible sr-only description", async () => {
    const env = setupEnv();
    const listConcepts = vi.fn(async () => ({
      concepts: [
        {
          id: "projects/hbh/arch/overview",
          type: "Architecture",
          title: "Overview",
          tags: [],
          status: "published" as const,
          version: 1,
          updated_at: "2026-12-01T10:00:00.000Z",
        },
      ],
      total: 1,
      limit: 25,
      offset: 0,
      next_offset: null,
    }));
    const orient = makeOrient({
      sections: [
        { path: "company", concepts: 2, description: "Company policies" },
        { path: "projects/hbh/arch", concepts: 5 },
      ],
      concept_types: ["Architecture", "Policy"],
    });
    const api = {
      actor: orient.actor,
      orient: vi.fn(async () => orient),
      subscribeEvents: vi.fn(() => () => {}),
      listConcepts,
    } as unknown as ApiClient;

    const root = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "" }),
    );
    await waitFor(() => root.textContent.includes("company/"));

    // Tile structure: muted parent + bold leaf + sr-only description outside section-card-path
    const tiles = root.findAll((el) => el.hasClass("section-card"));
    expect(tiles).toHaveLength(2);
    const companyTile = tiles[0];
    const nestedTile = tiles[1];
    expect(companyTile?.getAttribute("aria-pressed")).toBe("false");
    expect(companyTile?.getAttribute("title")).toBe("company/\nCompany policies");
    const descId = companyTile?.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    const descEl = companyTile?.findFirst((el) => el.getAttribute("id") === descId);
    expect(descEl?.hasClass("sr-only")).toBe(true);
    expect(descEl?.getAttribute("aria-hidden")).toBe("true");
    expect(descEl?.textContent).toBe("Company policies");
    // sr-only description is NOT inside .section-card-path
    const pathEl = companyTile?.findByClass("section-card-path");
    expect(pathEl?.textContent).toBe("company/");
    expect(pathEl?.findFirst((el) => el.hasClass("sr-only"))).toBeUndefined();

    expect(nestedTile?.findByClass("section-card-parent")?.textContent).toBe("projects/hbh/");
    expect(nestedTile?.findByClass("section-card-leaf")?.textContent).toBe("arch/");

    // Clicking nested tile selects it, updates Section select, and calls paginated listConcepts
    nestedTile?.click();
    await waitFor(() => listConcepts.mock.calls.length === 1);
    const sectionSelect = root.findByTestId("knowledge-section-filter");
    expect(sectionSelect?.value).toBe("projects/hbh/arch");
    expect(listConcepts).toHaveBeenCalledWith(
      expect.objectContaining({
        under: "projects/hbh/arch",
        paginate: true,
        limit: 25,
        offset: 0,
      }),
      expect.objectContaining({ signal: expect.any(Object) }),
    );

    // Sections card collapsed to single row in active mode; expanding shows selected tile with aria-pressed="true"
    const sectionsCard = root.findByTestId("home-sections-card");
    expect(sectionsCard?.hasClass("is-collapsed")).toBe(true);
    const toggleSections = root.findByTestId("knowledge-sections-toggle");
    toggleSections?.click();
    await flush();
    const updatedNestedTile = root.findAll((el) => el.hasClass("section-card"))[1];
    expect(updatedNestedTile?.getAttribute("aria-pressed")).toBe("true");
    expect(updatedNestedTile?.hasClass("selected")).toBe(true);

    // Clicking selected tile again deselects it and returns to default view
    updatedNestedTile?.click();
    await flush();
    expect(root.findByTestId("knowledge-section-filter")?.value).toBe("");
    expect(root.findByTestId("home-sections-card")?.hasClass("is-collapsed")).toBe(false);
  });

  it("places Browse all concepts in knowledge-filter-meta, formats type badges/select collisions, result counts, and safe previews", async () => {
    const env = setupEnv();
    let mode: "empty" | "one" | "many" | "paginated" = "one";
    const listConcepts = vi.fn(async () => {
      if (mode === "empty") {
        return { concepts: [], total: 0, limit: 25, offset: 0, next_offset: null };
      }
      if (mode === "one") {
        return {
          concepts: [
            {
              id: "tasks/t-abc123",
              type: "Task",
              title: "Review policy",
              description: "Fallback description text",
              tags: [],
              status: "published" as const,
              version: 1,
              updated_at: "2026-12-01T10:00:00.000Z",
            },
          ],
          total: 1,
          limit: 25,
          offset: 0,
          next_offset: null,
        };
      }
      if (mode === "many") {
        return {
          concepts: Array.from({ length: 5 }, (_, i) => ({
            id: `company/doc-${i}`,
            type: "ADR",
            title: `Doc ${i}`,
            description: "Use `<script>alert(1)</script>` safely",
            tags: [],
            status: "published" as const,
            version: 1,
            updated_at: "2026-12-01T10:00:00.000Z",
          })),
          total: 5,
          limit: 25,
          offset: 0,
          next_offset: null,
        };
      }
      return {
        concepts: Array.from({ length: 25 }, (_, i) => ({
          id: `company/page-${i}`,
          type: "Policy",
          title: `Page ${i}`,
          tags: [],
          status: "published" as const,
          version: 1,
          updated_at: "2026-12-01T10:00:00.000Z",
        })),
        total: 30,
        limit: 25,
        offset: 0,
        next_offset: 25,
      };
    });
    const search = vi.fn(async () => ({
      hits: [
        {
          id: "company/table-doc",
          type: "Task",
          title: "Table Doc",
          description: "Clean fallback description",
          snippet: "|---|---|",
          score: 1,
          status: "published" as const,
          version: 1,
          updated_at: "2026-12-01T10:00:00.000Z",
        },
        {
          id: "company/script-doc",
          type: "ADR",
          title: "Script Doc",
          snippet: "Avoid `<script>alert(1)</script>` tags",
          score: 0.9,
          status: "published" as const,
          version: 1,
          updated_at: "2026-12-01T10:00:00.000Z",
        },
      ],
      total: 2,
      limit: 25,
      offset: 0,
      next_offset: null,
    }));

    const orient = makeOrient({
      sections: [{ path: "company", concepts: 5 }],
      concept_types: ["ADR", "Task", "task"],
    });
    const api = {
      actor: orient.actor,
      orient: vi.fn(async () => orient),
      subscribeEvents: vi.fn(() => () => {}),
      listConcepts,
      search,
    } as unknown as ApiClient;

    const root = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "", initialFolder: "" }),
    );
    await waitFor(
      () =>
        Boolean(root.findByTestId("knowledge-filter-meta")) &&
        root.textContent.includes("company/"),
    );

    // Browse all concepts lives in knowledge-filter-meta, NOT inside #knowledge-filter-panel
    const filterPanel = root.findByTestId("knowledge-filter-panel");
    const filterMeta = root.findByTestId("knowledge-filter-meta");
    expect(filterPanel?.findByTestId("knowledge-browse-all")).toBeUndefined();
    expect(filterMeta?.findByTestId("knowledge-browse-all")).toBeDefined();
    expect(filterMeta?.textContent).toContain("Browse or filter by section, type, or status");

    // Type select disambiguates colliding Task / task while formatting non-colliding ADR -> adr
    const typeSelect = root.findByTestId("knowledge-type-filter");
    const optionPairs = (typeSelect?.findAll((el) => el.localName === "option") ?? []).map(
      (opt) => [opt.getAttribute("value") ?? opt.value, opt.textContent],
    );
    expect(optionPairs).toEqual([
      ["", "All types"],
      ["ADR", "adr"],
      ["Task", "task (Task)"],
      ["task", "task (task)"],
    ]);

    // Selecting "Task" sends original "Task" value to API, badge renders lowercase "task", count says "1 matching result"
    if (typeSelect) {
      typeSelect.value = "Task";
      typeSelect.dispatchEvent({
        type: "change",
        target: typeSelect,
        currentTarget: typeSelect,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
      });
    }
    await waitFor(
      () => root.findByTestId("knowledge-filter-count")?.textContent === "1 matching result",
    );
    expect(listConcepts).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "Task" }),
      expect.anything(),
    );
    expect(root.findByClass("badge-policy")?.textContent).toBe("task");

    // 5 results -> "5 matching results" and `<script>` rendered as text, not a <script> element
    mode = "many";
    if (typeSelect) {
      typeSelect.value = "ADR";
      typeSelect.dispatchEvent({
        type: "change",
        target: typeSelect,
        currentTarget: typeSelect,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
      });
    }
    await waitFor(
      () => root.findByTestId("knowledge-filter-count")?.textContent === "5 matching results",
    );
    expect(root.findAll((el) => el.localName === "script")).toHaveLength(0);
    expect(root.textContent).toContain("Use <script>alert(1)</script> safely");

    // Paginated -> "Showing 25 of 30 matching results"
    mode = "paginated";
    if (typeSelect) {
      typeSelect.value = "task";
      typeSelect.dispatchEvent({
        type: "change",
        target: typeSelect,
        currentTarget: typeSelect,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
      });
    }
    await waitFor(
      () =>
        root.findByTestId("knowledge-filter-count")?.textContent ===
        "Showing 25 of 30 matching results",
    );

    // 0 results -> empty state wording "No results match your search or filters."
    mode = "empty";
    if (typeSelect) {
      typeSelect.value = "ADR";
      typeSelect.dispatchEvent({
        type: "change",
        target: typeSelect,
        currentTarget: typeSelect,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
      });
    }
    await waitFor(() => Boolean(root.findByTestId("knowledge-empty-state")));
    expect(root.findByTestId("knowledge-empty-state")?.textContent).toContain(
      "No results match your search or filters.",
    );

    // Search query: empty-after-sanitization snippet falls back to description; `<script>` renders as text
    const searchRoot = env.mount(
      h(HomePage, { api, deskName: "Demo", initialQuery: "table", initialFolder: "" }),
    );
    await waitFor(
      () => searchRoot.findAll((el) => el.hasClass("knowledge-result-snippet")).length === 2,
    );
    const snippets = searchRoot.findAll((el) => el.hasClass("knowledge-result-snippet"));
    expect(snippets.map((el) => el.textContent)).toEqual([
      "Clean fallback description",
      "Avoid <script>alert(1)</script> tags",
    ]);
    expect(searchRoot.findAll((el) => el.localName === "script")).toHaveLength(0);
  });

  it("ConceptPage hides Mini graph when concept has 0 links and shows it for inbound, outbound, or graph edges", async () => {
    const env = setupEnv();
    const baseConcept: Concept = {
      id: "company/orphan",
      type: "Task",
      title: "Orphan Concept",
      tags: [],
      status: "published",
      body: "Body text",
      extra: {},
      version: 1,
      updated_at: "2026-12-01T10:00:00.000Z",
      links: [],
      backlinks: [],
    };

    const mountConcept = async (
      concept: Concept,
      graphEdges: { source: string; target: string }[] = [],
      graphReturnsNull = false,
    ) => {
      const api = {
        actor: "human:alice",
        readConcept: vi.fn(async () => concept),
        graph: vi.fn(async () =>
          graphReturnsNull
            ? Promise.reject(new Error("graph unavailable"))
            : {
                nodes: [{ id: concept.id, type: concept.type, title: concept.title }],
                edges: graphEdges,
                truncated: false,
              },
        ),
        history: vi.fn(async () => ({ id: concept.id, revisions: [] })),
      } as unknown as ApiClient;
      const root = env.mount(h(ConceptPage, { api, conceptId: concept.id }));
      await waitFor(() => root.textContent.includes(concept.title ?? concept.id));
      return root;
    };

    // 0 links (and self-loop edge ignored): no Mini graph button, Linked from 0 + Graph → remain
    const orphanRoot = await mountConcept(baseConcept, [
      { source: "company/orphan", target: "company/orphan" },
    ]);
    expect(orphanRoot.textContent).toContain("Linked from 0");
    expect(orphanRoot.textContent).toContain("No concepts link here yet.");
    expect(orphanRoot.textContent).toContain("Graph →");
    expect(orphanRoot.findByClass("concept-mini-graph-toggle")).toBeUndefined();
    // Lowercase type & status badges in header strip, raw OKF type preserved in Properties panel
    const metaStrip = orphanRoot.findByClass("concept-meta-strip");
    expect(metaStrip?.findByClass("badge-policy")?.textContent).toBe("task");
    expect(metaStrip?.findByClass("badge-published")?.textContent).toBe("published");
    expect(orphanRoot.findByClass("prop-list")?.textContent).toContain("Task");

    // Inbound-only backlink: Mini graph button shown with aria-expanded="false"
    const inboundRoot = await mountConcept({ ...baseConcept, backlinks: ["company/other"] });
    const inboundBtn = inboundRoot.findByClass("concept-mini-graph-toggle");
    expect(inboundBtn).toBeDefined();
    expect(inboundBtn?.getAttribute("aria-expanded")).toBe("false");

    // Outbound-only link (even when api.graph() fails/returns null): Mini graph button shown
    const outboundRoot = await mountConcept(
      { ...baseConcept, links: ["company/target"] },
      [],
      true,
    );
    expect(outboundRoot.findByClass("concept-mini-graph-toggle")).toBeDefined();

    // Graph edge only: Mini graph button shown
    const edgeRoot = await mountConcept(baseConcept, [
      { source: "company/other", target: "company/orphan" },
    ]);
    expect(edgeRoot.findByClass("concept-mini-graph-toggle")).toBeDefined();
  });
});
