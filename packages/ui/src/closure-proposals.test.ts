import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PendingClosuresCard, ProposedClosureBanner } from "./components/ClosureProposalViews.js";
import { type ApiClient, ApiError, createApiClient } from "./lib/api.js";
import type {
  TaskApproveClosureOutput,
  TaskDismissClosureOutput,
  TaskListItem,
} from "./lib/types.js";

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM shim for mounting Preact 11 components in Node
// ---------------------------------------------------------------------------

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
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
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
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
  };
  private listeners = new Map<string, Set<(ev: FakeEvent) => void>>();
  private _value = "";
  private _disabled = false;

  constructor(tag: string, ns = "http://www.w3.org/1999/xhtml") {
    super(1);
    this.localName = tag.toLowerCase();
    this.tagName = ns === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag;
    this.namespaceURI = ns;
    const styleTarget: Record<string, unknown> = {
      setProperty(k: string, v: string) {
        styleTarget[k] = v;
      },
      removeProperty(k: string) {
        delete styleTarget[k];
      },
    };
    this.style = styleTarget as FakeElement["style"];
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(v: string) {
    this.attributes.set("class", String(v ?? ""));
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this._value = v == null ? "" : String(v);
  }

  get disabled(): boolean {
    return this._disabled;
  }

  set disabled(v: boolean) {
    this._disabled = Boolean(v);
    if (this._disabled) {
      this.attributes.set("disabled", "");
    } else {
      this.attributes.delete("disabled");
    }
  }

  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof FakeText ? c.data : (c as FakeElement).textContent))
      .join("");
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== "") {
      this.appendChild(new FakeText(v));
    }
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
    if (idx === -1) {
      this.childNodes.push(child);
    } else {
      this.childNodes.splice(idx, 0, child);
    }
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
    if (name === "disabled") this._disabled = true;
    if (name === "value") this._value = String(val);
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) ?? null) : null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this._disabled = false;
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

  dispatchEvent(type: string): void {
    if (type === "click" && this._disabled) return;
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
    const handlers = this.listeners.get(type.toLowerCase());
    if (handlers) {
      for (const fn of [...handlers]) fn.call(this, ev);
    }
  }

  click(): void {
    this.dispatchEvent("click");
  }

  input(nextValue: string): void {
    this._value = nextValue;
    this.dispatchEvent("input");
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

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(predicate)[0];
  }

  findButton(label: string): FakeElement | undefined {
    return this.findOne((el) => el.localName === "button" && el.textContent.trim() === label);
  }

  findByTestId(testId: string): FakeElement | undefined {
    return this.findOne((el) => el.getAttribute("data-testid") === testId);
  }
}

function installFakeDom(): { container: FakeElement; teardown: () => void } {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const fakeDocument = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (data: string) => new FakeText(data),
  };
  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  const container = new FakeElement("div");

  return {
    container,
    teardown: () => {
      render(null, container as unknown as Element);
      if (prevDoc === undefined) {
        delete (globalThis as unknown as { document?: unknown }).document;
      } else {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
      }
    },
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

const FIXED_NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");

function makeProposalTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id: "tasks/t-8f2c1a",
    title: "Approve v0.7.1 release notes and tag changelog",
    body: "Review the changelog entries before tagging.",
    state: "open",
    kind: "approval",
    assignee: "human:patryk",
    created_by: "agent:coder",
    depends_on: [],
    priority: 1,
    ready: true,
    updated_at: "2026-12-21T11:48:00.000Z",
    proposed_closure: {
      result: "Drafted changelog covering CLI loredesk task done and MCP task_propose_done.",
      comment: "Ready to tag v0.7.1 once you sign off.",
      proposed_by: "agent:coder",
      proposed_at: "2026-12-21T11:48:00.000Z",
    },
    ...overrides,
  };
}

function makeMockApi(): {
  api: Pick<ApiClient, "approveTaskClosure" | "dismissTaskClosure">;
  approveTaskClosure: ReturnType<typeof vi.fn>;
  dismissTaskClosure: ReturnType<typeof vi.fn>;
} {
  const approveTaskClosure = vi.fn(
    async (
      id: string,
      body?: { result?: string; comment?: string },
    ): Promise<TaskApproveClosureOutput> => ({
      id,
      state: "done",
      result: body?.result ?? "Approved",
      ...(body?.comment ? { comment: body.comment } : {}),
      approved_by: "human:patryk",
      proposed_by: "agent:coder",
      version: 3,
    }),
  );
  const dismissTaskClosure = vi.fn(
    async (id: string): Promise<TaskDismissClosureOutput> => ({
      id,
      state: "open",
      dismissed_by: "human:patryk",
      proposed_by: "agent:coder",
      version: 3,
    }),
  );
  return {
    api: { approveTaskClosure, dismissTaskClosure },
    approveTaskClosure,
    dismissTaskClosure,
  };
}

let activeTeardown: (() => void) | null = null;

afterEach(() => {
  if (activeTeardown) {
    activeTeardown();
    activeTeardown = null;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. API client tests
// ---------------------------------------------------------------------------

describe("Task closure proposal API client methods", () => {
  it("wires approveTaskClosure, dismissTaskClosure, proposeTaskClosure, and getTaskProposal to exact /api/v1/tasks/* endpoints", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const api = createApiClient({ actor: "human:patryk", baseUrl: "http://127.0.0.1:4747" });

      await api.proposeTaskClosure("tasks/t-8f2c1a", {
        result: "Changelog drafted",
        comment: "Please review",
      });
      await api.getTaskProposal("tasks/t-8f2c1a");
      await api.approveTaskClosure("tasks/t-8f2c1a", {
        result: "Changelog approved",
        comment: "Ship it",
      });
      await api.approveTaskClosure("tasks/t-8f2c1a");
      await api.dismissTaskClosure("tasks/t-8f2c1a", { reason: "Needs another pass" });
      await api.dismissTaskClosure("tasks/t-8f2c1a");

      expect(calls).toEqual([
        {
          url: "http://127.0.0.1:4747/api/v1/tasks/tasks/t-8f2c1a/propose-closure",
          method: "POST",
          body: JSON.stringify({ result: "Changelog drafted", comment: "Please review" }),
        },
        {
          url: "http://127.0.0.1:4747/api/v1/tasks/tasks/t-8f2c1a/proposal",
          method: "GET",
        },
        {
          url: "http://127.0.0.1:4747/api/v1/tasks/tasks/t-8f2c1a/approve-closure",
          method: "POST",
          body: JSON.stringify({ result: "Changelog approved", comment: "Ship it" }),
        },
        {
          url: "http://127.0.0.1:4747/api/v1/tasks/tasks/t-8f2c1a/approve-closure",
          method: "POST",
          body: JSON.stringify({}),
        },
        {
          url: "http://127.0.0.1:4747/api/v1/tasks/tasks/t-8f2c1a/dismiss-closure",
          method: "POST",
          body: JSON.stringify({ reason: "Needs another pass" }),
        },
        {
          url: "http://127.0.0.1:4747/api/v1/tasks/tasks/t-8f2c1a/dismiss-closure",
          method: "POST",
          body: JSON.stringify({}),
        },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// 2. PendingClosuresCard tests
// ---------------------------------------------------------------------------

describe("PendingClosuresCard", () => {
  it("returns null and renders zero DOM when there are 0 proposals", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();

    render(
      h(PendingClosuresCard, { proposals: [], api, nowMs: FIXED_NOW_MS }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.childNodes.length).toBe(0);
    expect(dom.container.textContent).toBe("");
  });

  it("renders card with badge 1 and hides 'Approve all' when 1 proposal exists", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();
    const task = makeProposalTask();

    render(
      h(PendingClosuresCard, { proposals: [task], api, nowMs: FIXED_NOW_MS }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.findByTestId("pending-closures-card")).toBeDefined();
    expect(dom.container.findByTestId("pending-closures-count")?.textContent).toBe("1");
    expect(dom.container.findButton("Approve all")).toBeUndefined();
    expect(dom.container.textContent).toContain("agent:coder");
    expect(dom.container.textContent).toContain("12m ago");
    expect(dom.container.textContent).toContain("Note: Ready to tag v0.7.1 once you sign off.");
  });

  it("shows 'Approve all' for >= 2 proposals, opens inline confirmation, and handles partial 409 failure", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, approveTaskClosure } = makeMockApi();
    const onChanged = vi.fn();

    const t1 = makeProposalTask({ id: "tasks/t-8f2c1a", title: "Task One" });
    const t2 = makeProposalTask({
      id: "tasks/t-4b9e0d",
      title: "Task Two",
      proposed_closure: {
        result: "Verified vault.enc stays outside lore.db.",
        proposed_by: "agent:reviewer",
        proposed_at: "2026-12-21T11:26:00.000Z",
      },
    });

    approveTaskClosure.mockImplementation(async (id: string) => {
      if (id === "tasks/t-4b9e0d") {
        throw new ApiError(
          409,
          "INVALID_TRANSITION",
          "Cannot approve closure for a task that is done",
        );
      }
      return {
        id,
        state: "done",
        result: "Done",
        approved_by: "human:patryk",
        proposed_by: "agent:coder",
        version: 3,
      };
    });

    render(
      h(PendingClosuresCard, { proposals: [t1, t2], api, nowMs: FIXED_NOW_MS, onChanged }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.findByTestId("pending-closures-count")?.textContent).toBe("2");
    const approveAllBtn = dom.container.findButton("Approve all");
    expect(approveAllBtn).toBeDefined();

    approveAllBtn?.click();
    await flush();

    const batchStrip = dom.container.findByTestId("closure-batch-strip");
    expect(batchStrip).toBeDefined();
    expect(batchStrip?.textContent).toContain(
      "Approve 2 proposed closures and mark both tasks done?",
    );

    const confirmBatchBtn = dom.container.findButton("Approve 2 tasks");
    expect(confirmBatchBtn).toBeDefined();
    confirmBatchBtn?.click();
    await flush();

    expect(approveTaskClosure).toHaveBeenCalledTimes(2);
    expect(approveTaskClosure).toHaveBeenNthCalledWith(1, "tasks/t-8f2c1a", {});
    expect(approveTaskClosure).toHaveBeenNthCalledWith(2, "tasks/t-4b9e0d", {});
    expect(onChanged).toHaveBeenCalledTimes(1);

    const status = dom.container.findOne((el) => el.getAttribute("role") === "status");
    expect(status?.textContent).toContain("Approved 1 of 2 · t-4b9e0d was already closed");
  });

  it("performs 1-click Approve with in-flight 'Approving…' disabled state, shows inline status, auto-hides after 4s, and supports × dismiss", async () => {
    vi.useFakeTimers();
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, approveTaskClosure } = makeMockApi();
    const onChanged = vi.fn();
    const onSelectTask = vi.fn();
    const task = makeProposalTask();

    let resolveApprove: ((val: TaskApproveClosureOutput) => void) | undefined;
    approveTaskClosure.mockImplementationOnce(
      () =>
        new Promise<TaskApproveClosureOutput>((resolve) => {
          resolveApprove = resolve;
        }),
    );

    render(
      h(PendingClosuresCard, {
        proposals: [task],
        api,
        nowMs: FIXED_NOW_MS,
        onChanged,
        onSelectTask,
      }),
      dom.container as unknown as Element,
    );
    await Promise.resolve();
    await Promise.resolve();

    // Clicking title triggers onSelectTask
    const titleLink = dom.container.findOne((el) => el.className.includes("closure-task-link"));
    titleLink?.click();
    expect(onSelectTask).toHaveBeenCalledWith("tasks/t-8f2c1a");

    const approveBtn = dom.container.findButton("Approve");
    expect(approveBtn).toBeDefined();
    approveBtn?.click();
    await Promise.resolve();
    await Promise.resolve();

    // In-flight state: Approving… & disabled
    const approvingBtn = dom.container.findButton("Approving…");
    expect(approvingBtn).toBeDefined();
    expect(approvingBtn?.disabled).toBe(true);

    resolveApprove?.({
      id: "tasks/t-8f2c1a",
      state: "done",
      result: task.proposed_closure?.result ?? "",
      approved_by: "human:patryk",
      proposed_by: "agent:coder",
      version: 3,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(approveTaskClosure).toHaveBeenCalledWith("tasks/t-8f2c1a", {});
    expect(onChanged).toHaveBeenCalledTimes(1);

    const status = dom.container.findOne((el) => el.getAttribute("role") === "status");
    expect(status).toBeDefined();
    expect(status?.textContent).toContain("Closed · t-8f2c1a approved");
    expect(status?.findOne((el) => el.localName === "svg")?.getAttribute("width")).toBe("14");
    expect(dom.container.findByTestId("pending-closures-card")).toBeUndefined();

    // Auto-hides after 4s
    vi.advanceTimersByTime(4000);
    await Promise.resolve();
    await Promise.resolve();
    expect(dom.container.childNodes.length).toBe(0);
  });

  it("allows manually dismissing the status toast with the × button", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();

    render(
      h(PendingClosuresCard, { proposals: [makeProposalTask()], api, nowMs: FIXED_NOW_MS }),
      dom.container as unknown as Element,
    );
    await flush();

    dom.container.findButton("Approve")?.click();
    await flush();

    const status = dom.container.findOne((el) => el.getAttribute("role") === "status");
    expect(status?.textContent).toContain("Closed · t-8f2c1a approved");
    const closeBtn = status?.findOne((el) => el.getAttribute("aria-label") === "Dismiss notice");
    closeBtn?.click();
    await flush();

    expect(dom.container.childNodes.length).toBe(0);
  });

  it("handles 409 Conflict on single Approve with 'Already resolved — list refreshed'", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, approveTaskClosure } = makeMockApi();
    const onChanged = vi.fn();
    approveTaskClosure.mockRejectedValueOnce(
      new ApiError(409, "INVALID_TRANSITION", "Task already done"),
    );

    render(
      h(PendingClosuresCard, {
        proposals: [makeProposalTask()],
        api,
        nowMs: FIXED_NOW_MS,
        onChanged,
      }),
      dom.container as unknown as Element,
    );
    await flush();

    dom.container.findButton("Approve")?.click();
    await flush();

    const status = dom.container.findOne((el) => el.getAttribute("role") === "status");
    expect(status?.textContent).toContain("Already resolved — list refreshed");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("opens inline Edit drawer pre-filled with result & comment and sends edited values on Save & approve", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, approveTaskClosure } = makeMockApi();
    const task = makeProposalTask();

    render(
      h(PendingClosuresCard, { proposals: [task], api, nowMs: FIXED_NOW_MS }),
      dom.container as unknown as Element,
    );
    await flush();

    dom.container.findButton("Edit")?.click();
    await flush();

    const drawer = dom.container.findByTestId("closure-edit-drawer");
    expect(drawer).toBeDefined();

    const textarea = drawer?.findOne((el) => el.localName === "textarea");
    const input = drawer?.findOne((el) => el.localName === "input");
    expect(textarea?.value).toBe(task.proposed_closure?.result);
    expect(input?.value).toBe(task.proposed_closure?.comment);

    textarea?.input("Updated release notes verified on staging.");
    input?.input("Approved with minor wording tweak");
    await flush();

    dom.container.findButton("Save & approve")?.click();
    await flush();

    expect(approveTaskClosure).toHaveBeenCalledWith("tasks/t-8f2c1a", {
      result: "Updated release notes verified on staging.",
      comment: "Approved with minor wording tweak",
    });
  });

  it("opens inline Dismiss confirmation and calls dismissTaskClosure on Confirm dismiss", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, dismissTaskClosure } = makeMockApi();
    const onChanged = vi.fn();

    render(
      h(PendingClosuresCard, {
        proposals: [makeProposalTask()],
        api,
        nowMs: FIXED_NOW_MS,
        onChanged,
      }),
      dom.container as unknown as Element,
    );
    await flush();

    dom.container.findButton("Dismiss")?.click();
    await flush();

    const strip = dom.container.findByTestId("closure-dismiss-strip");
    expect(strip).toBeDefined();
    expect(strip?.textContent).toContain("Dismiss proposal? Task stays open.");
    expect(dismissTaskClosure).not.toHaveBeenCalled();

    dom.container.findButton("Confirm dismiss")?.click();
    await flush();

    expect(dismissTaskClosure).toHaveBeenCalledWith("tasks/t-8f2c1a", {});
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("hides all action buttons in readOnly mode", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();

    const t1 = makeProposalTask({ id: "tasks/t-8f2c1a" });
    const t2 = makeProposalTask({ id: "tasks/t-4b9e0d" });

    render(
      h(PendingClosuresCard, { proposals: [t1, t2], api, readOnly: true, nowMs: FIXED_NOW_MS }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.findByTestId("pending-closures-card")).toBeDefined();
    expect(dom.container.findButton("Approve all")).toBeUndefined();
    expect(dom.container.findButton("Approve")).toBeUndefined();
    expect(dom.container.findButton("Edit")).toBeUndefined();
    expect(dom.container.findButton("Dismiss")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. ProposedClosureBanner tests
// ---------------------------------------------------------------------------

describe("ProposedClosureBanner", () => {
  it("renders nothing when the task has no proposed_closure or is already finished", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();

    render(
      h(ProposedClosureBanner, {
        task: makeProposalTask({ proposed_closure: null }),
        api,
        nowMs: FIXED_NOW_MS,
      }),
      dom.container as unknown as Element,
    );
    await flush();
    expect(dom.container.childNodes.length).toBe(0);

    render(
      h(ProposedClosureBanner, {
        task: makeProposalTask({ state: "done" }),
        api,
        nowMs: FIXED_NOW_MS,
      }),
      dom.container as unknown as Element,
    );
    await flush();
    expect(dom.container.childNodes.length).toBe(0);
  });

  it("renders full result, optional note, and supports Approve, inline Edit, and inline Dismiss", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, approveTaskClosure, dismissTaskClosure } = makeMockApi();
    const onChanged = vi.fn();
    const longResult =
      "Line 1: verified CLI `loredesk task done`\nLine 2: https://example.com/very-long-url-segment-without-spaces-0123456789";
    const task = makeProposalTask({
      proposed_closure: {
        result: longResult,
        comment: "Signed off by QA",
        proposed_by: "agent:coder",
        proposed_at: "2026-12-21T11:48:00.000Z",
      },
    });

    render(
      h(ProposedClosureBanner, { task, api, nowMs: FIXED_NOW_MS, onChanged }),
      dom.container as unknown as Element,
    );
    await flush();

    const banner = dom.container.findByTestId("proposed-closure-banner");
    expect(banner).toBeDefined();
    expect(banner?.textContent).toContain("Proposed resolution");
    expect(banner?.textContent).toContain("agent:coder");
    expect(banner?.textContent).toContain("12m ago");
    expect(banner?.textContent).toContain(longResult);
    expect(banner?.textContent).toContain("Note: Signed off by QA");

    // Inline Edit flow
    dom.container.findButton("Edit")?.click();
    await flush();
    const editDrawer = dom.container.findByTestId("closure-detail-edit-drawer");
    expect(editDrawer).toBeDefined();
    const ta = editDrawer?.findOne((el) => el.localName === "textarea");
    const inp = editDrawer?.findOne((el) => el.localName === "input");
    expect(ta?.value).toBe(longResult);
    expect(inp?.value).toBe("Signed off by QA");
    dom.container.findButton("Cancel")?.click();
    await flush();
    expect(dom.container.findByTestId("closure-detail-edit-drawer")).toBeUndefined();

    // Inline Dismiss flow
    dom.container.findButton("Dismiss")?.click();
    await flush();
    const dismissStrip = dom.container.findByTestId("closure-detail-dismiss-strip");
    expect(dismissStrip).toBeDefined();
    expect(dismissStrip?.textContent).toContain("Dismiss proposal? Task stays open.");
    dom.container.findButton("Confirm dismiss")?.click();
    await flush();

    expect(dismissTaskClosure).toHaveBeenCalledWith("tasks/t-8f2c1a", {});
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(dom.container.findByTestId("proposed-closure-banner")).toBeUndefined();
    expect(approveTaskClosure).not.toHaveBeenCalled();
  });

  it("approves with edited values from ProposedClosureBanner inline Edit drawer", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api, approveTaskClosure } = makeMockApi();

    render(
      h(ProposedClosureBanner, { task: makeProposalTask(), api, nowMs: FIXED_NOW_MS }),
      dom.container as unknown as Element,
    );
    await flush();

    dom.container.findButton("Edit")?.click();
    await flush();
    const drawer = dom.container.findByTestId("closure-detail-edit-drawer");
    drawer?.findOne((el) => el.localName === "textarea")?.input("Final edited resolution");
    drawer?.findOne((el) => el.localName === "input")?.input("Edited note");
    await flush();

    dom.container.findButton("Save & approve")?.click();
    await flush();

    expect(approveTaskClosure).toHaveBeenCalledWith("tasks/t-8f2c1a", {
      result: "Final edited resolution",
      comment: "Edited note",
    });
    expect(
      dom.container.findOne((el) => el.getAttribute("role") === "status")?.textContent,
    ).toContain("Closed · t-8f2c1a approved");
  });

  it("hides action buttons in readOnly mode", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();

    render(
      h(ProposedClosureBanner, {
        task: makeProposalTask(),
        api,
        readOnly: true,
        nowMs: FIXED_NOW_MS,
      }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.findByTestId("proposed-closure-banner")).toBeDefined();
    expect(dom.container.findButton("Approve")).toBeUndefined();
    expect(dom.container.findButton("Edit")).toBeUndefined();
    expect(dom.container.findButton("Dismiss")).toBeUndefined();
  });

  it("hides action buttons when viewerActor is another human or an agent", async () => {
    const dom = installFakeDom();
    activeTeardown = dom.teardown;
    const { api } = makeMockApi();

    render(
      h(ProposedClosureBanner, {
        task: makeProposalTask({ assignee: "human:patryk" }),
        api,
        viewerActor: "human:other",
        nowMs: FIXED_NOW_MS,
      }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.findByTestId("proposed-closure-banner")).toBeDefined();
    expect(dom.container.findButton("Approve")).toBeUndefined();
    expect(dom.container.findButton("Edit")).toBeUndefined();
    expect(dom.container.findButton("Dismiss")).toBeUndefined();

    render(
      h(ProposedClosureBanner, {
        task: makeProposalTask({ assignee: "agent:coder" }),
        api,
        viewerActor: "agent:coder",
        nowMs: FIXED_NOW_MS,
      }),
      dom.container as unknown as Element,
    );
    await flush();

    expect(dom.container.findByTestId("proposed-closure-banner")).toBeDefined();
    expect(dom.container.findButton("Approve")).toBeUndefined();
    expect(dom.container.findButton("Edit")).toBeUndefined();
    expect(dom.container.findButton("Dismiss")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. Flat design & mobile 390px CSS invariants for closure proposals
// ---------------------------------------------------------------------------

describe("Task closure proposals CSS invariants", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const css = readFileSync(resolve(here, "styles.css"), "utf8");
  const marker = "Task Closure Proposals (Issue #184)";
  const closureCss = css.slice(css.indexOf(marker));

  it("uses zero gradients and zero box-shadow in closure proposal styles", () => {
    expect(closureCss).not.toMatch(/gradient\(/i);
    expect(closureCss).not.toMatch(/box-shadow/i);
  });

  it("enforces 390px mobile column layout, zero vertical gap flex rules, 44px touch targets, and 16px inputs", () => {
    expect(closureCss).toContain("@media (max-width: 860px)");
    expect(closureCss).toMatch(
      /\.closure-row\s*\{[^}]*flex-direction:\s*column;[^}]*gap:\s*12px;/s,
    );
    expect(closureCss).toMatch(/\.closure-main\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*100%;/s);
    expect(closureCss).toMatch(/\.closure-actions\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*100%;/s);
    expect(closureCss).toMatch(/\.closure-btn\s*\{[^}]*min-height:\s*44px;/s);
    expect(closureCss).toMatch(
      /\.closure-actions \.closure-btn\.btn-primary\s*\{[^}]*flex:\s*1 1 auto;/s,
    );
    expect(closureCss).toMatch(
      /\.closure-field-textarea,\s*\.closure-field-input\s*\{[^}]*font-size:\s*16px;/s,
    );
  });
});
