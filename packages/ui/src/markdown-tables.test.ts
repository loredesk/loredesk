import { h, render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./components/Markdown.js";

// Minimal zero-dependency DOM shim for mounting Preact in Node (mirrors markdown-wikilinks.test.ts)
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

  directElementChildren(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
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

describe("Markdown GFM table rendering", () => {
  it("renders the exact Dream Journal summary table from packages/sleeper/src/runner.ts", () => {
    const source = [
      "loredesk-sleeper consolidated desk using anthropic/claude-sonnet-4-20250514.",
      "",
      "### Pass summary",
      "",
      "| Pass | Inspected | Proposed | Skipped (existing) | LLM calls | Tokens |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      "| contradictions | 12 | 2 | 1 | 3 | 4200 |",
      "| gaps | 8 | 1 | 0 | 2 | 2850 |",
      "| staleness (budget reached) | 0 | 0 | 0 | 0 | 0 |",
      "",
      "Totals: 3 proposed, 7050 tokens, est. $0.0421 USD.",
    ].join("\n");

    const root = mountMarkdown({ source });

    const wraps = root.findAll((el) => el.localName === "div" && el.className === "md-table-wrap");
    expect(wraps).toHaveLength(1);

    const tables = wraps[0]?.findAll((el) => el.localName === "table") ?? [];
    expect(tables).toHaveLength(1);

    const headers = tables[0]?.findAll((el) => el.localName === "th") ?? [];
    expect(headers.map((th) => th.textContent)).toEqual([
      "Pass",
      "Inspected",
      "Proposed",
      "Skipped (existing)",
      "LLM calls",
      "Tokens",
    ]);
    expect(headers.map((th) => th.style.textAlign)).toEqual([
      undefined,
      "right",
      "right",
      "right",
      "right",
      "right",
    ]);

    const bodyRows =
      tables[0]?.findAll((el) => el.localName === "tbody")[0]?.directElementChildren() ?? [];
    expect(bodyRows).toHaveLength(3);

    const rowTexts = bodyRows.map((tr) => tr.directElementChildren().map((td) => td.textContent));
    expect(rowTexts).toEqual([
      ["contradictions", "12", "2", "1", "3", "4200"],
      ["gaps", "8", "1", "0", "2", "2850"],
      ["staleness (budget reached)", "0", "0", "0", "0", "0"],
    ]);

    for (const tr of bodyRows) {
      expect(tr.directElementChildren().map((td) => td.style.textAlign)).toEqual([
        undefined,
        "right",
        "right",
        "right",
        "right",
        "right",
      ]);
    }

    const headings = root.findAll((el) => el.localName === "h3");
    expect(headings.map((h3) => h3.textContent)).toEqual(["Pass summary"]);

    const paragraphs = root.findAll((el) => el.localName === "p");
    expect(paragraphs.map((p) => p.textContent)).toEqual([
      "loredesk-sleeper consolidated desk using anthropic/claude-sonnet-4-20250514.",
      "Totals: 3 proposed, 7050 tokens, est. $0.0421 USD.",
    ]);
  });

  it("applies default, left, center, and right textAlign styles to th and td", () => {
    const source = [
      "| Default | Left | Center | Right |",
      "| --- | :--- | :---: | ---: |",
      "| a | b | c | d |",
    ].join("\n");

    const root = mountMarkdown({ source });
    const ths = root.findAll((el) => el.localName === "th");
    const tds = root.findAll((el) => el.localName === "td");

    expect(ths.map((el) => el.style.textAlign)).toEqual([undefined, "left", "center", "right"]);
    expect(tds.map((el) => el.style.textAlign)).toEqual([undefined, "left", "center", "right"]);
  });

  it("renders inline formatting (code, bold, italic, links, wikilinks) inside cells", () => {
    const source = [
      "| Feature | Value |",
      "| --- | --- |",
      "| **Bold** and _italic_ | `inline_code` |",
      "| [External](https://example.com) | [[decisions/auth]] and [[decisions/db\\|DB RFC]] |",
    ].join("\n");

    const root = mountMarkdown({
      source,
      knownConceptIds: new Set(["decisions/auth"]),
    });

    const strongs = root.findAll((el) => el.localName === "strong");
    expect(strongs.map((el) => el.textContent)).toEqual(["Bold"]);

    const ems = root.findAll((el) => el.localName === "em");
    expect(ems.map((el) => el.textContent)).toEqual(["italic"]);

    const codes = root.findAll((el) => el.localName === "code");
    expect(codes.map((el) => el.textContent)).toEqual(["inline_code"]);

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(3);
    expect(links[0]?.href).toBe("https://example.com");
    expect(links[0]?.textContent).toBe("External");
    expect(links[1]?.href).toBe("/concepts/decisions/auth");
    expect(links[1]?.textContent).toBe("auth");
    expect(links[1]?.className).toBe("md-concept-link");
    expect(links[2]?.href).toBe("/concepts/decisions/db");
    expect(links[2]?.textContent).toBe("DB RFC");
    expect(links[2]?.className).toBe("md-concept-link md-wikilink-unresolved");
  });

  it("does not split cells on pipes inside inline code spans or escaped pipes", () => {
    const source = [
      "| Expr | Note |",
      "| --- | --- |",
      "| `a | b` | foo \\| bar |",
      "| ``x | `y` | z`` | end \\\\| real split dropped |",
    ].join("\n");

    const root = mountMarkdown({ source });
    const rows = root.findAll((el) => el.localName === "tbody")[0]?.directElementChildren() ?? [];
    expect(rows).toHaveLength(2);

    const row0Cells = rows[0]?.directElementChildren() ?? [];
    expect(row0Cells).toHaveLength(2);
    expect(row0Cells[0]?.findAll((el) => el.localName === "code")[0]?.textContent).toBe("a | b");
    expect(row0Cells[1]?.textContent).toBe("foo | bar");

    const row1Cells = rows[1]?.directElementChildren() ?? [];
    expect(row1Cells).toHaveLength(2);
    expect(row1Cells[0]?.findAll((el) => el.localName === "code")[0]?.textContent).toBe(
      "x | `y` | z",
    );
    // `\\|` is an escaped backslash followed by a real pipe, so `real split dropped` is a 3rd cell and gets dropped
    expect(row1Cells[1]?.textContent).toBe("end \\");
  });

  it("blocks XSS payloads in cells (<script> rendered as text, javascript: link neutralized)", () => {
    const source = [
      "| Payload | Link |",
      "| --- | --- |",
      "| <script>alert(1)</script> | [Click](javascript:alert(1)) |",
      "| <img src=x onerror=alert(1)> | [[javascript:alert(1)]] |",
    ].join("\n");

    const root = mountMarkdown({ source });

    expect(root.findAll((el) => el.localName === "script")).toHaveLength(0);
    expect(root.findAll((el) => el.localName === "img")).toHaveLength(0);

    const tds = root.findAll((el) => el.localName === "td");
    expect(tds[0]?.textContent).toBe("<script>alert(1)</script>");
    expect(tds[2]?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(tds[3]?.textContent).toBe("[[javascript:alert(1)]]");

    const links = root.findAll((el) => el.localName === "a");
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe("Click");
    expect(links[0]?.href).toBe("#");
    expect(links[0]?.href.toLowerCase()).not.toContain("javascript:");
  });

  it("keeps lines containing pipes without a valid delimiter row directly below as paragraphs", () => {
    const source = [
      "Alpha | Beta | Gamma",
      "Just another | line with pipes",
      "",
      "| Looks | Like | Header |",
      "| not | a | delimiter |",
    ].join("\n");

    const root = mountMarkdown({ source });
    expect(root.findAll((el) => el.localName === "table")).toHaveLength(0);
    expect(root.findAll((el) => el.className === "md-table-wrap")).toHaveLength(0);

    const paragraphs = root.findAll((el) => el.localName === "p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.textContent).toContain("Alpha | Beta | Gamma");
    expect(paragraphs[1]?.textContent).toContain("| Looks | Like | Header |");
  });

  it("rejects header/delimiter column count mismatch, pads short body rows, and drops extra body cells", () => {
    const mismatched = ["| A | B |", "| --- | --- | --- |", "| 1 | 2 |"].join("\n");

    const mismatchRoot = mountMarkdown({ source: mismatched });
    expect(mismatchRoot.findAll((el) => el.localName === "table")).toHaveLength(0);
    expect(mismatchRoot.findAll((el) => el.localName === "p")).toHaveLength(1);

    teardown?.();
    teardown = null;

    const ragged = [
      "| A | B | C |",
      "| :--- | :---: | ---: |",
      "| only-one |",
      "| 1 | 2 | 3 | extra-4 | extra-5 |",
    ].join("\n");

    const raggedRoot = mountMarkdown({ source: ragged });
    const rows =
      raggedRoot.findAll((el) => el.localName === "tbody")[0]?.directElementChildren() ?? [];
    expect(rows).toHaveLength(2);

    const shortCells = rows[0]?.directElementChildren() ?? [];
    expect(shortCells.map((td) => td.textContent)).toEqual(["only-one", "", ""]);
    expect(shortCells.map((td) => td.style.textAlign)).toEqual(["left", "center", "right"]);

    const longCells = rows[1]?.directElementChildren() ?? [];
    expect(longCells.map((td) => td.textContent)).toEqual(["1", "2", "3"]);
    expect(longCells.map((td) => td.style.textAlign)).toEqual(["left", "center", "right"]);
  });

  it("parses tables without outer pipes", () => {
    const source = [
      "Name | Count | Status",
      "--- | ---: | :---:",
      "alpha | 42 | ok",
      "beta | 7 | -",
    ].join("\n");

    const root = mountMarkdown({ source });
    const tables = root.findAll((el) => el.localName === "table");
    expect(tables).toHaveLength(1);

    const ths = root.findAll((el) => el.localName === "th");
    expect(ths.map((th) => th.textContent)).toEqual(["Name", "Count", "Status"]);
    expect(ths.map((th) => th.style.textAlign)).toEqual([undefined, "right", "center"]);

    const bodyRows =
      root.findAll((el) => el.localName === "tbody")[0]?.directElementChildren() ?? [];
    expect(bodyRows.map((tr) => tr.directElementChildren().map((td) => td.textContent))).toEqual([
      ["alpha", "42", "ok"],
      ["beta", "7", "-"],
    ]);
  });

  it("parses tables directly adjacent to headings, lists, and paragraphs, and ignores tables inside fenced code blocks", () => {
    const source = [
      "### Heading Before",
      "| K | V |",
      "| --- | --- |",
      "| a | 1 |",
      "Paragraph directly after.",
      "",
      "- List item 1",
      "- List item 2",
      "| X | Y |",
      "| --- | --- |",
      "| 2 | 3 |",
      "- Trailing list item",
      "### Trailing Heading",
      "",
      "```md",
      "| Code | Table |",
      "| --- | --- |",
      "| not | rendered |",
      "```",
    ].join("\n");

    const root = mountMarkdown({ source });
    const markdownDiv = root.findAll((el) => el.className === "markdown")[0];
    expect(markdownDiv).toBeDefined();

    const childTags = markdownDiv
      ?.directElementChildren()
      .map((el) => (el.className === "md-table-wrap" ? "table-wrap" : el.localName));
    expect(childTags).toEqual(["h3", "table-wrap", "p", "ul", "table-wrap", "ul", "h3", "pre"]);

    const tables = root.findAll((el) => el.localName === "table");
    expect(tables).toHaveLength(2);

    const preBlocks = root.findAll((el) => el.localName === "pre");
    expect(preBlocks).toHaveLength(1);
    expect(preBlocks[0]?.textContent).toContain("| Code | Table |");
  });
});
