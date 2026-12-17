import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { classifyUrlScheme } from "./common.js";
import { convertConfluence } from "./confluence.js";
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

const enc = new TextEncoder();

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

  it("handles 50,000 open <div> + 500,000 unmatched </q> in linear time (B3)", () => {
    const html = `<html><head><title>E : Quad</title></head><body><div id="main-content">${"<div>".repeat(50_000)}<p>ok</p>${"</q>".repeat(500_000)}</div></body></html>`;
    const t0 = performance.now();
    const res = convertConfluence([{ path: "ENG/Quad_2002.html", bytes: enc.encode(html) }]);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]?.content).toContain("ok");
  });

  it("handles deeply nested lists, tables, blockquotes, and 50,000 divs safely (B3)", () => {
    const t0 = performance.now();

    const deepDivs = `<body>${"<div>".repeat(50_000)}leaf-div${"</div>".repeat(50_000)}</body>`;
    expect(htmlToMarkdown(deepDivs)).toContain("leaf-div");

    const deepLists = `<body>${"<ul><li>".repeat(5_000)}leaf-li${"</li></ul>".repeat(5_000)}</body>`;
    expect(htmlToMarkdown(deepLists)).toContain("leaf-li");

    const deepTables = `<body>${"<table><tr><td>".repeat(3_000)}leaf-td${"</td></tr></table>".repeat(3_000)}</body>`;
    expect(htmlToMarkdown(deepTables)).toContain("leaf-td");

    const deepQuotes = `<body>${"<blockquote>".repeat(5_000)}leaf-bq${"</blockquote>".repeat(5_000)}</body>`;
    expect(htmlToMarkdown(deepQuotes)).toContain("leaf-bq");

    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it("handles 155,000-row HTML table without stack overflow and avoids wide-table quadratic padding (B2)", () => {
    const t0 = performance.now();
    // Manually construct 155,000 table rows so the test stays fast while exercising TableFrame.
    const rowChildren: HtmlElementNode[] = [];
    for (let i = 0; i < 155_000; i++) {
      rowChildren.push({
        kind: "element",
        tag: "tr",
        attrs: {},
        children: [
          {
            kind: "element",
            tag: "td",
            attrs: {},
            children: [{ kind: "text", value: "r" }],
          },
        ],
      });
    }
    const tableRoot: HtmlElementNode = {
      kind: "element",
      tag: "body",
      attrs: {},
      children: [{ kind: "element", tag: "table", attrs: {}, children: rowChildren }],
    };
    const md = htmlNodeToMarkdown(tableRoot);
    expect(md).toContain("| r |\n| --- |\n| r |");

    // Uneven wide table: 2,000 1-cell rows + 1 row with 5,000 cells must not pad all 2,000 rows to 5,000.
    const wideHtml = `<body><table><tr><th>H</th></tr>${"<tr><td>x</td></tr>".repeat(2_000)}<tr>${"<td>c</td>".repeat(5_000)}</tr></table></body>`;
    const wideMd = htmlToMarkdown(wideHtml);
    expect(wideMd).toContain("| x |");
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it("keeps Confluence pageSection, breadcrumbs, and labels traversals linear on adversarial nesting (B3)", () => {
    const t0 = performance.now();
    const nestedSections =
      '<div class="pageSection">'.repeat(400) +
      "<span>x</span>".repeat(5_000) +
      "</div>".repeat(400);
    const nestedCrumbs = `<ol id="breadcrumbs">${"<li>".repeat(400)}<a href="index.html">Root</a>${"</li>".repeat(400)}</ol>`;
    const manyLabels = `<div id="labels-section">${Array.from({ length: 5_000 }, (_, i) => `<span class="aui-label">tag-${i}</span>`).join("")}</div>`;
    const html = `<html><head><title>ENG : Stress</title></head><body>${nestedCrumbs}<div id="main-content">${nestedSections}<p>Keep</p></div>${manyLabels}</body></html>`;

    const res = convertConfluence([{ path: "ENG/Stress_1.html", bytes: enc.encode(html) }]);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]?.content).toContain("Keep");
  });

  it("sanitizes Confluence HTML text nodes and attributes while preserving normal text, links, code macros, and tables", () => {
    const collectAstNodes = (markdown: string): Nodes[] => {
      const tree = fromMarkdown(markdown);
      const out: Nodes[] = [];
      const visit = (n: Nodes): void => {
        out.push(n);
        if ("children" in n) {
          for (const child of n.children) visit(child as Nodes);
        }
      };
      visit(tree);
      return out;
    };

    const pageHtml = `
      <html>
        <head><title>ENG : Page</title></head>
        <body>
          <div id="main-content">
            <p>Normal text &amp; math: a &lt; b &amp;&amp; c &gt; d.</p>
            <p>&lt;script&gt;alert(1)&lt;/script&gt;</p>
            <p>&lt;b&gt;notbold&lt;/b&gt;</p>
            <p>\\&lt;script&gt;bs1&lt;/script&gt; and <span>\\</span>&lt;script&gt;bs2&lt;/script&gt;</p>
            <p>&lt;javascript:alert(1)&gt; and &lt;//evil.example&gt;</p>
            <p>[a](&#106avascript:alert(1))</p>
            <p>[b](&#x6a;avascript:alert(1))</p>
            <p>[c](javascript:alert(1))</p>
            <p>[d](&lt;javascript:alert(1)&gt;)</p>
            <p>[e](//evil.example/x)</p>
            <p>[f](/\\evil.example/x)</p>
            <p>![g](data:text/html,x)</p>
            <p>[h](vbscript:msgbox(1))</p>
            <p>[![i](javascript:alert(1))](javascript:alert(2))</p>
            <p>[j](<span>javascript:alert(1)</span>)</p>
            <p>[click <strong>k</strong>](javascript:alert(1))</p>
            <p><span>[</span><code>m</code><span>](javascript:alert(1))</span></p>
            <p><a href="&#106avascript:alert(1)">ent</a> <a href="javascript:alert(1)">raw</a> <a href="//evil.example">proto</a></p>
            <p><img src="javascript:alert(1)" alt="&lt;script&gt;img1&lt;/script&gt;" /> <img src="javascript:alert(1)" alt="[altlink](javascript:alert(2))" /></p>
            <p><img src="https://example.com/ok.png" alt="&lt;img-alt&gt;" /></p>
            <p><a href="Other_1002.html">Other Page</a> and <a href="https://example.com/a(b)">Good External</a> and <a href="TitleHtml_1003.html"></a></p>
            <p>Inline code stays literal: <code>&lt;script&gt;alert(1)&lt;/script&gt;</code> and <code>[code](javascript:alert(1))</code> and <code>[x](javascript:alert(1))</code> beside [y](<span>javascript:alert(2)</span>).</p>
            <pre data-syntaxhighlighter-params="brush: ts;">const ok = a &lt; b;\nconst s = "&lt;script&gt;alert(1)&lt;/script&gt;";\n// [macro](javascript:alert(1))</pre>
            <blockquote><pre>&lt;script&gt;quoted&lt;/script&gt;\n[q](javascript:alert(1))</pre></blockquote>
            <table>
              <thead><tr><th>Col</th><th>Val</th></tr></thead>
              <tbody>
                <tr>
                  <td>&lt;script&gt;cell&lt;/script&gt;</td>
                  <td>[t](javascript:alert(1)) and <a href="https://example.com/t">Table Link</a> and <code>&lt;b&gt;lit&lt;/b&gt;</code></td>
                </tr>
              </tbody>
            </table>
          </div>
        </body>
      </html>
    `;
    const otherHtml = `<html><head><title>ENG : Other</title></head><body><div id="main-content"><p>Other body</p></div></body></html>`;
    const titleHtml = `<html><head><title>ENG : &lt;script&gt;Title&lt;/script&gt;</title></head><body><div id="main-content"><p>Body</p></div></body></html>`;

    const res = convertConfluence([
      { path: "ENG/Page_1001.html", bytes: enc.encode(pageHtml) },
      { path: "ENG/Other_1002.html", bytes: enc.encode(otherHtml) },
      { path: "ENG/TitleHtml_1003.html", bytes: enc.encode(titleHtml) },
    ]);

    const pageFile = res.files.find((f) => f.path === "page.md");
    expect(pageFile).toBeDefined();
    const content = pageFile?.content ?? "";
    const body = content.split("---\n").slice(2).join("---\n");

    // 1. CommonMark AST must contain ZERO raw HTML nodes and ZERO unsafe link/image URLs.
    const nodes = collectAstNodes(body);
    const htmlNodes = nodes.filter((n) => n.type === "html");
    expect(htmlNodes).toEqual([]);

    for (const node of nodes) {
      if (node.type === "link") {
        expect(classifyUrlScheme(node.url), `unexpected unsafe link: ${node.url}`).not.toBe(
          "unsafe",
        );
      } else if (node.type === "image") {
        expect(
          classifyUrlScheme(node.url, { isImage: true }),
          `unexpected unsafe image: ${node.url}`,
        ).not.toBe("unsafe");
      }
    }

    // 2. Entity-encoded HTML tags and unsafe autolinks are escaped as literal text.
    expect(body).toContain("\\<script>alert(1)\\</script>");
    expect(body).toContain("\\<b>notbold\\</b>");
    expect(body).toContain("\\<javascript:alert(1)>");
    expect(body).toContain("\\<//evil.example>");
    expect(body).not.toContain("\n<script>");
    expect(body).not.toContain("\n<b>notbold</b>");

    // 3. Unsafe text-node Markdown links/images reduce to plain labels with no leftover ')'.
    expect(body).toContain(
      "\na\n\nb\n\nc\n\nd\n\ne\n\nf\n\ng\n\nh\n\ni\n\nj\n\nclick **k**\n\n`m`\n",
    );
    expect(body).toContain("ent raw proto");
    expect(body).toContain("\\<script>img1\\</script> altlink");
    expect(body).not.toContain("a)");
    expect(body).not.toContain("c)");
    expect(body).not.toContain("evil.example/x");

    // 4. Normal text, generated links/images, code spans/macros, blockquoted code, and tables stay intact.
    expect(body).toContain("Normal text & math: a \\< b && c > d.");
    expect(body).toContain("[Other Page](other.md)");
    expect(body).toContain("[Good External](https://example.com/a(b))");
    expect(body).toContain("![\\<img-alt>](https://example.com/ok.png)");
    expect(body).toContain("`<script>alert(1)</script>`");
    expect(body).toContain("`[code](javascript:alert(1))`");
    expect(body).toContain("`[x](javascript:alert(1))` beside y.");
    expect(body).toContain(
      '```ts\nconst ok = a < b;\nconst s = "<script>alert(1)</script>";\n// [macro](javascript:alert(1))\n```',
    );
    expect(body).toContain("> ```\n> <script>quoted</script>\n> [q](javascript:alert(1))\n> ```");
    expect(body).toContain(
      "| Col | Val |\n| --- | --- |\n| \\<script>cell\\</script> | t and [Table Link](https://example.com/t) and `<b>lit</b>` |",
    );
  });

  it("sanitizes large Confluence text nodes with many '<', backslashes, and brackets in linear time", () => {
    const chunk = "&lt;script&gt; \\&lt;b&gt; [a](javascript:alert(1)) ".repeat(10_000);
    const html = `<html><head><title>ENG : Big</title></head><body><div id="main-content"><p>${chunk}</p><p>${"[".repeat(200_000)}](javascript:alert(1))</p></div></body></html>`;
    const t0 = performance.now();
    const res = convertConfluence([{ path: "ENG/Big_1.html", bytes: enc.encode(html) }]);
    expect(performance.now() - t0).toBeLessThan(5_000);
    const content = res.files[0]?.content ?? "";
    expect(content).toContain("\\<script>");
    expect(content).not.toContain("\n<script>");
    expect(content).not.toContain("[a](javascript:alert(1))");
  });
});
