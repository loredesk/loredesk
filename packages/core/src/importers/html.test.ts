import { describe, expect, it } from "vitest";
import {
  decodeHtmlEntities,
  elementText,
  findAllElements,
  findElement,
  type HtmlElementNode,
  htmlNodeToMarkdown,
  htmlToMarkdown,
  MAX_HTML_NESTING_DEPTH,
  parseHtml,
} from "./html.js";

describe("HTML-to-Markdown converter", () => {
  it("converts headings, formatting, code, blockquotes, nested lists, and GFM tables", () => {
    const html = `
      <body>
        <h1>Title</h1>
        <p>Hello <strong>bold</strong>, <em>italic</em>, and <code>inline \`code\`</code>.</p>
        <hr />
        <blockquote><p>Quoted text &amp; entities: &mdash; &#x2713; &#65;</p></blockquote>
        <ul>
          <li>First item
            <ol>
              <li>Sub one</li>
              <li>Sub two</li>
            </ol>
          </li>
          <li>Second item</li>
        </ul>
        <pre class="language-ts">const x = 1;\nconsole.log(x);</pre>
        <table>
          <thead><tr><th>Col A</th><th>Col B</th></tr></thead>
          <tbody><tr><td>a | b</td><td>line 1<br/>line 2</td></tr></tbody>
        </table>
      </body>
    `;

    const md = htmlToMarkdown(html);
    expect(md).toContain("# Title");
    expect(md).toContain("Hello **bold**, *italic*, and `` inline `code` ``.");
    expect(md).not.toContain("\n \n");
    expect(md).toContain("---");
    expect(md).toContain("> Quoted text & entities: \u2014 \u2713 A");
    expect(md).toContain("- First item\n  1. Sub one\n  2. Sub two\n- Second item");
    expect(md).toContain("```ts\nconst x = 1;\nconsole.log(x);\n```");
    expect(md).toContain("| Col A | Col B |\n| --- | --- |\n| a \\| b | line 1 line 2 |");
  });

  it("drops dangerous elements, event handlers, and unsafe URL schemes completely", () => {
    const html = `
      <body>
        <script>globalThis.__pwned = true; var x = "<p>fake</p>";</script>
        <style>.hidden { display: none; }</style>
        <iframe src="https://evil.example">fallback</iframe>
        <object data="evil.swf">obj</object>
        <embed src="evil.swf" />
        <noscript>noscript content</noscript>
        <template><p>template content</p></template>
        <svg onload="globalThis.__pwned = true"><script>alert(1)</script></svg>
        <form action="https://evil.example"><input type="text" value="secret" /></form>
        <p onclick="globalThis.__pwned = true">Safe text</p>
        <a href="javascript:alert(1)" onmouseover="alert(2)">Bad JS</a>
        <a href="java\tscript:alert(1)">Obfuscated JS</a>
        <a href="data:text/html,<script>alert(1)</script>">Bad Data</a>
        <a href="vbscript:msgbox(1)">Bad VB</a>
        <a href="https://example.com/ok">Good Link</a>
        <img src="javascript:alert(1)" onerror="globalThis.__pwned = true" alt="Safe Alt" />
      </body>
    `;

    const md = htmlToMarkdown(html);
    expect((globalThis as Record<string, unknown>).__pwned).toBeUndefined();
    expect(md).toContain("Safe text");
    expect(md).toContain("Bad JS");
    expect(md).toContain("Obfuscated JS");
    expect(md).toContain("Bad Data");
    expect(md).toContain("Bad VB");
    expect(md).toContain("[Good Link](https://example.com/ok)");
    expect(md).toContain("Safe Alt");

    expect(md).not.toContain("__pwned");
    expect(md).not.toContain("display: none");
    expect(md).not.toContain("evil.example");
    expect(md).not.toContain("noscript content");
    expect(md).not.toContain("template content");
    expect(md).not.toContain("javascript:");
    expect(md).not.toContain("vbscript:");
    expect(md).not.toContain("data:text/html");
    expect(md).not.toContain("onerror");
    expect(md).not.toContain("onclick");
  });

  it("decodes named, decimal, and hex entities safely", () => {
    expect(decodeHtmlEntities("&lt;a&gt; &amp; &quot;hi&quot; &#39;ok&#39; &#x41; &#0;")).toBe(
      "<a> & \"hi\" 'ok' A \uFFFD",
    );
  });

  it("drops obfuscated URLs (entity without ';', percent-encoded, //, /\\) in links and images", () => {
    const html = `
      <body>
        <a href="&#106avascript:alert(1)">NoSemi</a>
        <a href="&#x6a;avascript:alert(1)">HexSemi</a>
        <a href="%6a%61%76%61%73%63%72%69%70%74%3aalert(1)">PctJS</a>
        <a href="javascript&colon;alert(1)">NamedColon</a>
        <a href="//evil.example/phish">ProtoRel</a>
        <a href="/\\evil.example/bs">Backslash</a>
        <a href="/%5cevil.example/pctbs">PctBackslash</a>
        <img src="&#106avascript:alert(1)" alt="BadImg" />
        <img src="//evil.example/a.png" alt="ProtoImg" />
        <img src="mailto:x@example.com" alt="MailtoImg" />
        <a href="mailto:team@example.com">Email</a>
        <a href="#details">Anchor</a>
      </body>
    `;
    const md = htmlToMarkdown(html);
    expect(md).toContain("NoSemi");
    expect(md).toContain("HexSemi");
    expect(md).toContain("PctJS");
    expect(md).toContain("NamedColon");
    expect(md).toContain("ProtoRel");
    expect(md).toContain("Backslash");
    expect(md).toContain("PctBackslash");
    expect(md).toContain("BadImg");
    expect(md).toContain("ProtoImg");
    expect(md).toContain("MailtoImg");
    expect(md).toContain("[Email](mailto:team@example.com)");
    expect(md).toContain("[Anchor](#details)");
    expect(md).not.toContain("javascript:");
    expect(md).not.toContain("evil.example");
    expect(md).not.toContain("x@example.com");
  });

  it("handles 10,000 nested <div> elements without stack overflow by capping depth at 512", () => {
    const deepHtml = `<body>${"<div>".repeat(10_000)}<script>alert(1)</script><p>Deep content</p>${"</div>".repeat(10_000)}</body>`;
    const doc = parseHtml(deepHtml);

    // Measure actual tree depth iteratively to assert MAX_HTML_NESTING_DEPTH bound.
    let maxDepth = 0;
    const stack: { node: HtmlElementNode; depth: number }[] = [{ node: doc, depth: 0 }];
    while (stack.length > 0) {
      const item = stack.pop();
      if (!item) continue;
      if (item.depth > maxDepth) maxDepth = item.depth;
      for (const child of item.node.children) {
        if (child.kind === "element") {
          stack.push({ node: child, depth: item.depth + 1 });
        }
      }
    }
    expect(maxDepth).toBeLessThanOrEqual(MAX_HTML_NESTING_DEPTH + 1);

    const md = htmlToMarkdown(deepHtml);
    expect(md).toContain("Deep content");
    expect(md).not.toContain("alert(1)");
  });

  it("traverses and renders a manually constructed 6,000-deep DOM tree iteratively without stack overflow", () => {
    const root: HtmlElementNode = { kind: "element", tag: "body", attrs: {}, children: [] };
    let cur = root;
    for (let i = 0; i < 6_000; i++) {
      const next: HtmlElementNode = { kind: "element", tag: "div", attrs: {}, children: [] };
      cur.children.push(next);
      cur = next;
    }
    cur.children.push({
      kind: "element",
      tag: "span",
      attrs: { id: "leaf" },
      children: [{ kind: "text", value: "Bottom" }],
    });

    const found = findElement(root, (el) => el.attrs.id === "leaf");
    expect(found?.tag).toBe("span");
    expect(findAllElements(root, (el) => el.tag === "span")).toHaveLength(1);
    expect(elementText(root)).toBe("Bottom");
    expect(htmlNodeToMarkdown(root)).toBe("Bottom\n");
  });
});
