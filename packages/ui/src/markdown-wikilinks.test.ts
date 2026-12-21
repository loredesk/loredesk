import { h, render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./components/Markdown.js";

// Minimal zero-dependency DOM shim for mounting Preact in Node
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

  get title(): string {
    return this.attributes.get("title") ?? "";
  }
  set title(v: string) {
    this.attributes.set("title", String(v ?? ""));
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

  addEventListener(): void {}
  removeEventListener(): void {}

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
}

let teardown: (() => void) | null = null;

function mountMarkdown(props: {
  source: string;
  conceptId?: string;
  knownConceptIds?: ReadonlySet<string>;
}): FakeElement {
  const prevDoc = (globalThis as unknown as { document?: unknown }).document;
  const fakeDocument = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
    createTextNode: (data: string) => new FakeText(data),
  };
  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  const container = new FakeElement("div");

  render(h(Markdown, props), container as unknown as Element);

  teardown = () => {
    render(null, container as unknown as Element);
    if (prevDoc === undefined) {
      delete (globalThis as unknown as { document?: unknown }).document;
    } else {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
  };

  return container;
}

afterEach(() => {
  teardown?.();
  teardown = null;
});

describe("Markdown [[wikilink]] parsing (Issue #193)", () => {
  it("renders [[slug]] and [[folder/slug|Custom Label]] as interactive concept links", () => {
    const root = mountMarkdown({
      source: "See [[pricing]] and [[decisions/auth|Auth decision]] for context.",
    });

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(2);

    expect(links[0]?.href).toBe("/concepts/pricing");
    expect(links[0]?.textContent).toBe("pricing");
    expect(links[0]?.className).toBe("md-concept-link");
    expect(links[0]?.title).toBe("pricing");

    expect(links[1]?.href).toBe("/concepts/decisions/auth");
    expect(links[1]?.textContent).toBe("Auth decision");
    expect(links[1]?.className).toBe("md-concept-link");
    expect(links[1]?.title).toBe("decisions/auth");

    expect(root.textContent).toBe("See pricing and Auth decision for context.");
  });

  it("handles multiple wikilinks in a single paragraph including nested paths", () => {
    const root = mountMarkdown({
      source: "Compare [[company/pricing]], [[customers/acme|ACME Corp]], and [[ops/runbook.md]].",
    });

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(3);
    expect(links.map((a) => ({ href: a.href, text: a.textContent }))).toEqual([
      { href: "/concepts/company/pricing", text: "pricing" },
      { href: "/concepts/customers/acme", text: "ACME Corp" },
      { href: "/concepts/ops/runbook", text: "runbook.md" },
    ]);
  });

  it("leaves inlineCode and fenced code blocks completely untouched", () => {
    const source = [
      "Use `[[inline/code]]` inside code spans, and [[real/page]] outside.",
      "",
      "```md",
      "[[fenced/block|Ignored]]",
      "```",
    ].join("\n");

    const root = mountMarkdown({ source });

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe("/concepts/real/page");

    const codeNodes = root.findAll((el) => el.localName === "code");
    expect(codeNodes.map((c) => c.textContent)).toEqual([
      "[[inline/code]]",
      "[[fenced/block|Ignored]]",
    ]);
  });

  it("marks missing wikilinks with .md-wikilink-unresolved when knownConceptIds is provided", () => {
    const known = new Set(["decisions/auth", "notes/sibling"]);
    const root = mountMarkdown({
      source:
        "Exists: [[decisions/auth]] · Sibling: [[./sibling]] · Missing: [[decisions/future|Future RFC]]",
      conceptId: "notes/current",
      knownConceptIds: known,
    });

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(3);

    expect(links[0]?.href).toBe("/concepts/decisions/auth");
    expect(links[0]?.className).toBe("md-concept-link");
    expect(links[0]?.title).toBe("decisions/auth");

    expect(links[1]?.href).toBe("/concepts/notes/sibling");
    expect(links[1]?.className).toBe("md-concept-link");
    expect(links[1]?.title).toBe("notes/sibling");

    expect(links[2]?.className).toBe("md-concept-link md-wikilink-unresolved");
    expect(links[2]?.title).toBe("decisions/future (not created yet)");
    expect(links[2]?.textContent).toBe("Future RFC");
  });

  it("blocks unsafe URI schemes and XSS payloads in wikilinks", () => {
    const root = mountMarkdown({
      source: [
        "Bad 1: [[javascript:alert(1)]]",
        "Bad 2: [[data:text/html,<script>alert(1)</script>]]",
        "Bad 3: [[vbscript:msgbox(1)|Click]]",
        "Bad 4: [[<script>alert(1)</script>]]",
        "Bad 5: [[//evil.example/pwn]]",
        "Good: [[safe/page|Safe]]",
      ].join("\n\n"),
    });

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe("/concepts/safe/page");
    expect(links[0]?.textContent).toBe("Safe");

    // Zero <script> elements created
    expect(root.findAll((el) => el.localName === "script")).toHaveLength(0);
    // Unsafe tokens remain plain escaped text
    expect(root.textContent).toContain("[[javascript:alert(1)]]");
    expect(root.textContent).toContain("[[vbscript:msgbox(1)|Click]]");
  });
});
