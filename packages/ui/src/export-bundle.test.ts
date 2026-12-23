import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiClient, ApiError, createApiClient } from "./lib/api.js";
import {
  buildExportFilename,
  formatExportError,
  GENERIC_EXPORT_FILENAME,
  parseContentDispositionFilename,
  resolveExportFilename,
} from "./lib/export-bundle.js";
import { SettingsPage, type SettingsPageProps } from "./pages/SettingsPage.js";

// Minimal zero-dependency DOM shim for mounting SettingsPage in Node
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
  disabled = false;
  download = "";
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
    if (name === "disabled") this.disabled = true;
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) ?? null) : null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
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
    if (this.disabled) return;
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

function mountSettings(
  overrides: Partial<SettingsPageProps> & { exportBundle?: ApiClient["exportBundle"] } = {},
) {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const prevWin = (globalThis as unknown as { window?: unknown }).window;
  const createdAnchors: FakeElement[] = [];
  const body = new FakeElement("body");
  const fakeDocument = {
    body,
    createElement: (tag: string) => {
      const el = new FakeElement(tag);
      if (tag.toLowerCase() === "a") {
        createdAnchors.push(el);
      }
      return el;
    },
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (data: string) => new FakeText(data),
  };
  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  (globalThis as unknown as { window: unknown }).window = {
    location: { origin: "http://127.0.0.1:4747", reload: vi.fn() },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  const exportBundle =
    overrides.exportBundle ??
    vi.fn(async () => ({
      blob: new Blob([new Uint8Array([0x1f, 0x8b, 0x08])], { type: "application/gzip" }),
      filename: "loredesk-export-2026-12-23.tar.gz",
    }));

  const api = {
    actor: "human:local",
    exportBundle,
  } as unknown as ApiClient;

  const container = new FakeElement("div");
  const props: SettingsPageProps = {
    api,
    deskName: "Test Desk",
    authMode: "local",
    actor: "human:local",
    serverVersion: "0.7.0",
    activeTab: "general",
    readOnly: false,
    canShowUpdateUI: false,
    updateInfo: null,
    onUpdateInfoChange: vi.fn(),
    ...overrides,
  };
  if (overrides.api) {
    props.api = overrides.api;
  }

  render(h(SettingsPage, props), container as unknown as Element);

  teardownDom = () => {
    render(null, container as unknown as Element);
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
  };

  return { container, createdAnchors, exportBundle };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => {
  teardownDom?.();
  teardownDom = null;
  vi.restoreAllMocks();
});

describe("export-bundle pure helpers", () => {
  it("builds local YYYY-MM-DD archive filenames with zero-padded month and day", () => {
    expect(buildExportFilename(new Date(2026, 0, 5, 14, 30, 0))).toBe(
      "loredesk-export-2026-01-05.tar.gz",
    );
    expect(buildExportFilename(new Date(2026, 11, 23, 23, 59, 59))).toBe(
      "loredesk-export-2026-12-23.tar.gz",
    );
  });

  it("parses Content-Disposition filenames (quoted, unquoted, RFC 5987, sanitized)", () => {
    expect(parseContentDispositionFilename(null)).toBeNull();
    expect(parseContentDispositionFilename(undefined)).toBeNull();
    expect(parseContentDispositionFilename("")).toBeNull();
    expect(parseContentDispositionFilename("attachment")).toBeNull();

    expect(parseContentDispositionFilename('attachment; filename="loredesk-export.tar.gz"')).toBe(
      "loredesk-export.tar.gz",
    );
    expect(parseContentDispositionFilename("attachment; filename=team-desk.tar.gz")).toBe(
      "team-desk.tar.gz",
    );
    expect(parseContentDispositionFilename('ATTACHMENT; FILENAME="Custom-Desk.tar.gz"')).toBe(
      "Custom-Desk.tar.gz",
    );
    expect(
      parseContentDispositionFilename("attachment; filename*=UTF-8''my%20desk%202026.tar.gz"),
    ).toBe("my desk 2026.tar.gz");
    expect(
      parseContentDispositionFilename(
        "attachment; filename=\"fallback.tar.gz\"; filename*=utf-8'en'preferred-desk.tar.gz",
      ),
    ).toBe("preferred-desk.tar.gz");
    // Strips directory traversal segments
    expect(parseContentDispositionFilename('attachment; filename="../../evil-desk.tar.gz"')).toBe(
      "evil-desk.tar.gz",
    );
    expect(parseContentDispositionFilename('attachment; filename=".."')).toBeNull();
  });

  it("resolves dated local filename when Content-Disposition is missing or generic, and preserves custom names", () => {
    const fixedDate = new Date(2026, 3, 9, 10, 0, 0);
    expect(GENERIC_EXPORT_FILENAME).toBe("loredesk-export.tar.gz");

    expect(resolveExportFilename(null, fixedDate)).toBe("loredesk-export-2026-04-09.tar.gz");
    expect(resolveExportFilename('attachment; filename="loredesk-export.tar.gz"', fixedDate)).toBe(
      "loredesk-export-2026-04-09.tar.gz",
    );
    expect(resolveExportFilename('attachment; filename="LOREDESK-EXPORT.TAR.GZ"', fixedDate)).toBe(
      "loredesk-export-2026-04-09.tar.gz",
    );
    expect(resolveExportFilename('attachment; filename="acme-desk-backup.tar.gz"', fixedDate)).toBe(
      "acme-desk-backup.tar.gz",
    );
  });

  it("maps HTTP 401, 403, 5xx, 4xx, and network errors to exact user-facing messages", () => {
    expect(formatExportError(new ApiError(401, "UNAUTHORIZED", "Missing token"))).toBe(
      "Sign in with a token to export this desk.",
    );
    expect(formatExportError(new ApiError(403, "PUBLIC_READ_ONLY", "Read-only public desk"))).toBe(
      "Export is not available for read-only viewers.",
    );
    expect(formatExportError(new ApiError(500, "INTERNAL", "Boom"))).toBe(
      "Export failed on the server (HTTP 500). Try again.",
    );
    expect(formatExportError(new ApiError(503, "HTTP_ERROR", "HTTP 503 Service Unavailable"))).toBe(
      "Export failed on the server (HTTP 503). Try again.",
    );
    expect(formatExportError({ status: 502, message: "Bad Gateway" })).toBe(
      "Export failed on the server (HTTP 502). Try again.",
    );
    expect(formatExportError(new TypeError("Failed to fetch"))).toBe(
      "Export failed: network error.",
    );
    expect(formatExportError(new Error("socket hang up"))).toBe("Export failed: network error.");
    expect(
      formatExportError(new ApiError(429, "RATE_LIMITED", "Too many requests, retry in 30s")),
    ).toBe("Export failed (HTTP 429): Too many requests, retry in 30s");
  });
});

describe("ApiClient.exportBundle", () => {
  it("sends Bearer token header when token is configured and returns dated filename for generic Content-Disposition", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const gzipHeader = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(gzipHeader, {
        status: 200,
        headers: {
          "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="loredesk-export.tar.gz"',
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const api = createApiClient({
      actor: "human:ignored-when-token-present",
      token: "ld_secret_token",
      baseUrl: "http://127.0.0.1:4747",
    });

    const result = await api.exportBundle();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4747/api/v1/export");
    expect(calls[0]?.init?.method).toBe("GET");
    const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe("Bearer ld_secret_token");
    expect(headers["x-loredesk-actor"]).toBeUndefined();

    expect(result.filename).toMatch(/^loredesk-export-\d{4}-\d{2}-\d{2}\.tar\.gz$/);
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    expect(bytes[0]).toBe(0x1f);
    expect(bytes[1]).toBe(0x8b);
  });

  it("sends x-loredesk-actor header when no token is configured and preserves custom Content-Disposition filename", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(new Uint8Array([0x1f, 0x8b]), {
        status: 200,
        headers: {
          "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="custom-backup.tar.gz"',
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const api = createApiClient({
      actor: "human:patryk",
      baseUrl: "http://127.0.0.1:4747",
    });

    const result = await api.exportBundle();

    expect(calls).toHaveLength(1);
    const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-loredesk-actor"]).toBe("human:patryk");
    expect(headers.authorization).toBeUndefined();
    expect(result.filename).toBe("custom-backup.tar.gz");
  });

  it("throws ApiError with status, code, and server message on non-2xx responses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "PUBLIC_READ_ONLY",
              message: "Public read-only desks do not allow export",
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "UNAUTHORIZED",
              message: "Valid bearer token required",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response("Bad Gateway", {
          status: 502,
          statusText: "Bad Gateway",
          headers: { "content-type": "text/plain" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const api = createApiClient({ actor: "human:local", baseUrl: "http://127.0.0.1:4747" });

    await expect(api.exportBundle()).rejects.toMatchObject({
      name: "ApiError",
      status: 403,
      code: "PUBLIC_READ_ONLY",
      message: "Public read-only desks do not allow export",
    });

    await expect(api.exportBundle()).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "UNAUTHORIZED",
      message: "Valid bearer token required",
    });

    await expect(api.exportBundle()).rejects.toMatchObject({
      name: "ApiError",
      status: 502,
      code: "HTTP_ERROR",
      message: "HTTP 502 Bad Gateway",
    });
  });
});

describe("SettingsPage Export desk section", () => {
  it("renders neutral copy, handles exporting busy state, and shows Exported <filename> on success", async () => {
    const createObjectURL = vi.fn(() => "blob:http://127.0.0.1:4747/test-archive");
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, "createObjectURL").mockImplementation(createObjectURL);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeObjectURL);

    let resolveExport!: (val: { blob: Blob; filename: string }) => void;
    const pendingExport = new Promise<{ blob: Blob; filename: string }>((resolve) => {
      resolveExport = resolve;
    });

    const { container, createdAnchors } = mountSettings({
      exportBundle: vi.fn(() => pendingExport),
    });

    const card = container.findByTestId("settings-export-card");
    expect(card).toBeDefined();
    const cardText = card?.textContent ?? "";
    expect(cardText).toContain("Export desk");
    expect(cardText).toContain(
      "Download the whole desk — knowledge, projects and tasks — as an OKF .tar.gz archive for backup or migration.",
    );
    expect(cardText).not.toMatch(/\b(?:cloud|plan|plans|pricing|loredesk\.ai)\b/i);

    const btn = container.findByTestId("settings-export-btn");
    expect(btn).toBeDefined();
    expect(btn?.textContent).toContain("Export .tar.gz");
    expect(btn?.disabled).toBe(false);

    btn?.click();
    await flush();

    // While running: disabled, aria-busy, label "Exporting…"
    const busyBtn = container.findByTestId("settings-export-btn");
    expect(busyBtn?.textContent).toContain("Exporting…");
    expect(busyBtn?.disabled).toBe(true);
    expect(busyBtn?.getAttribute("aria-busy")).toBe("true");

    resolveExport({
      blob: new Blob([new Uint8Array([0x1f, 0x8b, 0x08])], { type: "application/gzip" }),
      filename: "loredesk-export-2026-12-23.tar.gz",
    });
    await flush();

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createdAnchors).toHaveLength(1);
    expect(createdAnchors[0]?.download).toBe("loredesk-export-2026-12-23.tar.gz");
    expect(createdAnchors[0]?.href).toBe("blob:http://127.0.0.1:4747/test-archive");

    const status = container.findByTestId("settings-export-status");
    expect(status?.textContent).toBe("Exported loredesk-export-2026-12-23.tar.gz");
    expect(container.findByTestId("settings-export-error")).toBeUndefined();
  });

  it("shows inline role=alert error on failure and never shows success", async () => {
    const { container } = mountSettings({
      exportBundle: vi.fn(async () => {
        throw new ApiError(500, "INTERNAL", "disk full");
      }),
    });

    container.findByTestId("settings-export-btn")?.click();
    await flush();

    const alert = container.findByTestId("settings-export-error");
    expect(alert).toBeDefined();
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toBe("Export failed on the server (HTTP 500). Try again.");
    expect(container.findByTestId("settings-export-status")).toBeUndefined();
  });

  it("renders disabled button with signed-in actor note when readOnly is true (fail-closed)", async () => {
    const exportBundle = vi.fn();
    const { container } = mountSettings({
      readOnly: true,
      authMode: "public-read",
      exportBundle,
    });

    const card = container.findByTestId("settings-export-card");
    expect(card).toBeDefined();

    const btn = container.findByTestId("settings-export-btn");
    expect(btn?.disabled).toBe(true);
    btn?.click();
    await flush();
    expect(exportBundle).not.toHaveBeenCalled();

    const note = container.findByTestId("settings-export-readonly-note");
    expect(note).toBeDefined();
    expect(note?.textContent).toMatch(/signed-in actor/i);
  });
});
