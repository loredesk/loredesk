import { describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "../acl/index.js";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { openDatabase } from "../storage/open.js";
import {
  BADGE_SVG_PATH,
  buildPageDescription,
  escapeHtml,
  escapeXml,
  extractPlainText,
  isPublicPageConceptId,
  LOREDESK_REPO_URL,
  PUBLIC_BADGE_CSP,
  PUBLIC_BUNDLE_PATH,
  PUBLIC_EMBED_CSP,
  PUBLIC_EMBED_PATH,
  PUBLIC_PAGE_CSP,
  renderBadgeSvg,
  renderConceptPageHtml,
  renderEmbedConceptPageHtml,
  renderEmbedIndexPageHtml,
  renderEmbedNotFoundPageHtml,
  renderEmbedSnippets,
  renderIndexPageHtml,
  renderMarkdownToHtml,
  renderNotFoundPageHtml,
  renderRobotsTxt,
  renderSitemapXml,
} from "./index.js";

describe("public-pages escaping and markdown renderer", () => {
  it("escapes HTML and XML special characters including ]]> sequences", () => {
    expect(escapeHtml(`<script>"a" & 'b'</script>`)).toBe(
      "&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;",
    );
    expect(escapeXml(`a & b < c > d "e" 'f' ]]>`)).toBe(
      "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos; ]]&gt;",
    );
  });

  it("renders standard Markdown constructs to clean HTML", () => {
    const md = [
      "## Overview",
      "",
      "A paragraph with *emphasis*, **strong**, `inline <code>`, and a hard break  ",
      "second line.",
      "",
      "- first item",
      "- second item",
      "",
      "3. ordered start",
      "4. next item",
      "",
      "> Quoted wisdom",
      "",
      "```ts",
      "const x = \"<a> & 'b'\";",
      "```",
      "",
      "---",
      "",
      "External [Site](https://example.com/a?x=1&y=2), [Mail](mailto:hi@example.com), [Top](#top), and ![Diagram](https://example.com/img.png).",
    ].join("\n");

    const html = renderMarkdownToHtml(md, {
      fromId: "company/guide",
      publicPageIds: new Set(["company/guide"]),
    });

    expect(html).toContain("<h2>Overview</h2>");
    expect(html).toContain("<em>emphasis</em>");
    expect(html).toContain("<strong>strong</strong>");
    expect(html).toContain("<code>inline &lt;code&gt;</code>");
    expect(html).toContain("<br>");
    expect(html).toContain("<ul>\n<li>first item</li>\n<li>second item</li>\n</ul>");
    expect(html).toContain('<ol start="3">\n<li>ordered start</li>\n<li>next item</li>\n</ol>');
    expect(html).toContain("<blockquote>\n<p>Quoted wisdom</p>\n</blockquote>");
    expect(html).toContain(
      '<pre><code class="language-ts">const x = &quot;&lt;a&gt; &amp; &#39;b&#39;&quot;;</code></pre>',
    );
    expect(html).toContain("<hr>");
    expect(html).toContain(
      '<a href="https://example.com/a?x=1&amp;y=2" rel="noopener noreferrer">Site</a>',
    );
    expect(html).toContain('<a href="mailto:hi@example.com" rel="noopener noreferrer">Mail</a>');
    expect(html).toContain('<a href="#top">Top</a>');
    expect(html).toContain('<img src="https://example.com/img.png" alt="Diagram" loading="lazy">');
  });

  it("escapes raw HTML blocks and inline HTML and drops dangerous URL schemes (XSS defense)", () => {
    const md = [
      "<script>alert('block')</script>",
      "",
      'Inline <img src=x onerror="alert(1)"> and <script>alert(2)</script> text.',
      "",
      "[js](javascript:alert(1)) [JS](  JaVaScRiPt:alert(1)) [tab](java&#x09;script:alert(1))",
      "[data](data:text/html,<script>alert(1)</script>) [vbs](vbscript:msgbox(1))",
      "[proto](//evil.example/x) [ref-js][bad]",
      "",
      "![bad-js](javascript:alert(1)) ![bad-data](data:image/svg+xml,<svg/onload=alert(1)>) ![rel](./local.png)",
      "",
      '[quoted](https://example.com "a\\" onmouseover=\\"alert(1)")',
      "",
      "[bad]: javascript:alert(3)",
    ].join("\n");

    const html = renderMarkdownToHtml(md, {
      fromId: "company/xss",
      publicPageIds: new Set(["company/xss"]),
    });

    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("vbscript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("data:image/svg+xml");
    expect(html).not.toContain("//evil.example");
    expect(html).toContain("&lt;script&gt;alert(&#39;block&#39;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("js");
    expect(html).toContain("data");
    expect(html).toContain("ref-js");
    expect(html).toContain("bad-js");
    expect(html).toContain("bad-data");
    expect(html).toContain("rel");
    expect(html).toContain('title="a&quot; onmouseover=&quot;alert(1)"');
  });

  it("drops relative link hrefs containing literal or percent-encoded backslashes while keeping normal relative links", () => {
    const md = [
      "[slash-bs](/\\evil.example)",
      "[double-bs](\\\\evil.example)",
      "[escaped-slash](/\\/evil)",
      "[leading-bs](\\evil.example)",
      "[pct-upper](/%5Cevil.example)",
      "[pct-lower](/%5cevil.example)",
      "[pct-double](/%255Cevil.example)",
      "[pct-nested](/%25%35%43evil.example)",
      "[mid-escaped](foo\\/bar.html)",
      "[angle](</\\evil.example>)",
      "[entity](/&#92;evil.example)",
      "[ref-bs][badbs]",
      "[ref-esc][badesc]",
      "[normal-asset](/p/og-image.png)",
      "[normal-dot](./guide.html)",
      "[normal-up](../files/spec.pdf)",
      "[normal-frag](#frag)",
      "[normal-sub](foo/bar.html)",
      '[label-with-\\*-escape](./guide.html "title \\"quoted\\"")',
      "[public-concept](./pricing.md)",
      "",
      "[badbs]: /\\evil.example",
      "[badesc]: /\\/evil",
    ].join("\n");

    const html = renderMarkdownToHtml(md, {
      fromId: "company/overview",
      publicPageIds: new Set(["company/overview", "company/pricing"]),
    });

    // All backslash-bearing relative links must be dropped to plain label text
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("/evil");
    for (const label of [
      "slash-bs",
      "double-bs",
      "escaped-slash",
      "leading-bs",
      "pct-upper",
      "pct-lower",
      "pct-double",
      "pct-nested",
      "angle",
      "entity",
      "ref-bs",
      "ref-esc",
    ]) {
      expect(html).toContain(label);
      expect(html).not.toContain(`>${label}</a>`);
    }

    // Normal relative links remain clickable <a> elements
    expect(html).toContain('<a href="/p/og-image.png">normal-asset</a>');
    expect(html).toContain('<a href="./guide.html">normal-dot</a>');
    expect(html).toContain('<a href="../files/spec.pdf">normal-up</a>');
    expect(html).toContain('<a href="#frag">normal-frag</a>');
    expect(html).toContain('<a href="foo/bar.html">normal-sub</a>');
    // A Markdown-escaped slash is unescaped by the parser, so the emitted href has no backslash.
    expect(html).toContain('<a href="foo/bar.html">mid-escaped</a>');
    expect(html).toContain(
      '<a href="./guide.html" title="title &quot;quoted&quot;">label-with-*-escape</a>',
    );
    expect(html).toContain('<a href="/p/company/pricing">public-concept</a>');
  });

  it("matches PUBLIC_PAGE_CSP img-src to rendered http:/https: images and never emits data: images", () => {
    const directives = PUBLIC_PAGE_CSP.split(";").map((part) => part.trim());
    const imgSrc = directives.find((d) => d.startsWith("img-src "));
    expect(imgSrc).toBe("img-src 'self' http: https:");
    expect(PUBLIC_PAGE_CSP).not.toContain("data:");

    const html = renderMarkdownToHtml(
      [
        "![HttpImg](http://example.com/a.png)",
        "![HttpsImg](https://example.com/b.png)",
        "![DataImg](data:image/png;base64,iVBORw0KGgo=)",
      ].join("\n"),
      {
        fromId: "company/images",
        publicPageIds: new Set(["company/images"]),
      },
    );

    expect(html).toContain('<img src="http://example.com/a.png" alt="HttpImg" loading="lazy">');
    expect(html).toContain('<img src="https://example.com/b.png" alt="HttpsImg" loading="lazy">');
    expect(html).not.toContain("data:image/png");
    expect(html).toContain("DataImg");
    expect(html.match(/<img\b/g)).toHaveLength(2);
  });

  it("resolves concept links to /p/<id> only when target is a public page", () => {
    const md = [
      "See [Pricing](./pricing.md), [Guide](../guides/start), [Root](guides/start), and [UI](/concepts/company/pricing).",
      "Hidden: [Draft](../internal/secret.md), [Task](../tasks/t-aaaaaa), [Project](../projects/launch), [Missing](./nope.md).",
      "Ref: [Pricing Ref][p] and [Secret Ref][s].",
      "",
      "[p]: ./pricing.md",
      "[s]: ../internal/secret.md",
    ].join("\n");

    const html = renderMarkdownToHtml(md, {
      fromId: "company/overview",
      publicPageIds: new Set(["company/overview", "company/pricing", "guides/start"]),
    });

    expect(html).toContain('<a href="/p/company/pricing">Pricing</a>');
    expect(html).toContain('<a href="/p/guides/start">Guide</a>');
    expect(html).toContain('<a href="/p/guides/start">Root</a>');
    expect(html).toContain('<a href="/p/company/pricing">UI</a>');
    expect(html).toContain('<a href="/p/company/pricing">Pricing Ref</a>');

    // Hidden/non-public targets render as plain text with no href
    expect(html).not.toContain("internal/secret");
    expect(html).not.toContain("tasks/t-aaaaaa");
    expect(html).not.toContain("projects/launch");
    expect(html).not.toContain("nope");
    expect(html).toContain("Hidden: Draft, Task, Project, Missing.");
    expect(html).toContain("and Secret Ref.");
  });

  it("renders wikilinks to public targets as /p/<id> links and non-public targets as escaped plain labels", () => {
    const md = [
      "Public: [[pricing]], [[company/pricing|Pricing Policy]], [[../guides/start|Start Guide]], [[guides/start]], [[./pricing.md#caps|Caps]], and [[/concepts/company/pricing|UI Pricing]].",
      "Non-public: [[internal/secret|Hidden Label]], [[internal/draft-only]], [[tasks/t-aaaaaa|Task Label]], [[projects/launch|Project Label]], [[missing/page|Missing Label]], [[missing/bare]], and [[javascript:alert(1)|Unsafe]].",
      'XSS labels: [[company/pricing|<script>alert(1)</script>]], [[internal/secret|<script>alert(2)</script>]], [[company/pricing|A & "B" <img src=x>]], and [[<script>alert(3)</script>]].',
      "Nested inside link: [Outer [[company/pricing|Pricing]]](https://example.com).",
      "Inline code: `[[company/pricing]]` and `[[company/pricing|Code Label]]`.",
      "",
      "```md",
      "[[company/pricing]]",
      "[[company/pricing|Fenced Label]]",
      "```",
      "",
      "    [[company/pricing|Indented Label]]",
    ].join("\n");

    const html = renderMarkdownToHtml(md, {
      fromId: "company/overview",
      publicPageIds: new Set(["company/overview", "company/pricing", "guides/start"]),
    });

    // Public targets resolve to /p/<id> links
    expect(html).toContain('<a href="/p/company/pricing">pricing</a>');
    expect(html).toContain('<a href="/p/company/pricing">Pricing Policy</a>');
    expect(html).toContain('<a href="/p/guides/start">Start Guide</a>');
    expect(html).toContain('<a href="/p/guides/start">guides/start</a>');
    expect(html).toContain('<a href="/p/company/pricing#caps">Caps</a>');
    expect(html).toContain('<a href="/p/company/pricing">UI Pricing</a>');

    // Hidden/draft/task/project/nonexistent/unsafe targets render only escaped plain labels
    expect(html).toContain(
      "Non-public: Hidden Label, internal/draft-only, Task Label, Project Label, Missing Label, missing/bare, and Unsafe.",
    );
    expect(html).not.toContain("/p/internal/secret");
    expect(html).not.toContain("/p/internal/draft-only");
    expect(html).not.toContain("/p/tasks/t-aaaaaa");
    expect(html).not.toContain("/p/projects/launch");
    expect(html).not.toContain("/p/missing/page");
    expect(html).not.toContain("javascript:");

    // Labels containing <script> / HTML are strictly escaped
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain(
      '<a href="/p/company/pricing">&lt;script&gt;alert(1)&lt;/script&gt;</a>',
    );
    expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(html).toContain(
      '<a href="/p/company/pricing">A &amp; &quot;B&quot; &lt;img src=x&gt;</a>',
    );
    expect(html).toContain("&lt;script&gt;alert(3)&lt;/script&gt;");

    // No nested <a> inside a Markdown link
    expect(html).toContain(
      '<a href="https://example.com" rel="noopener noreferrer">Outer Pricing</a>',
    );

    // Inline code, fenced code, and indented code stay literal
    expect(html).toContain(
      "Inline code: <code>[[company/pricing]]</code> and <code>[[company/pricing|Code Label]]</code>.",
    );
    expect(html).toContain(
      '<pre><code class="language-md">[[company/pricing]]\n[[company/pricing|Fenced Label]]</code></pre>',
    );
    expect(html).toContain("<pre><code>[[company/pricing|Indented Label]]</code></pre>");
  });

  it("turns wikilinks into labels in extractPlainText and buildPageDescription", () => {
    expect(
      extractPlainText(
        "Read [[company/pricing|Pricing Policy]] and [[guides/start]] (keep `[[company/pricing|literal]]`).",
      ),
    ).toBe("Read Pricing Policy and guides/start (keep [[company/pricing|literal]]).");

    expect(
      buildPageDescription({
        id: "company/overview",
        title: "Overview",
        body: "See [[company/pricing|Pricing Policy]] and [[guides/start]] for details.",
      }),
    ).toBe("See Pricing Policy and guides/start for details.");
  });

  it("builds non-empty plain-text descriptions with fallback chain", () => {
    expect(
      buildPageDescription({
        id: "company/a",
        title: "Title A",
        description: "  Explicit   summary  ",
        body: "Body text.",
      }),
    ).toBe("Explicit summary");

    const longBody = `# Heading\n\n${"word ".repeat(60)}`;
    const excerpt = buildPageDescription({
      id: "company/b",
      title: "Title B",
      body: longBody,
    });
    expect(excerpt.length).toBeLessThanOrEqual(200);
    expect(excerpt.startsWith("Heading word")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);

    expect(
      buildPageDescription({
        id: "company/c",
        title: "Fallback Title",
        body: "<script>ignored</script>",
      }),
    ).toBe("Fallback Title");

    expect(extractPlainText("Hello **world** and `code`")).toBe("Hello world and code");
  });

  it("escapes quotes and HTML in page metadata, attributes, and sitemap XML", () => {
    const html = renderConceptPageHtml({
      data: {
        concept: {
          id: "company/quotes",
          type: "Note",
          title: `Quote "Title" & <script> 'test'`,
          description: `Desc "with" <tags> & 'quotes'`,
          tags: [],
          extra: {},
          status: "published",
          author: "agent:secret-actor",
          version: 1,
          updated_at: "2026-12-16T10:00:00.000Z",
          body: "Safe body.",
          links: [],
        },
        backlinks: [{ id: "company/other", title: `Other "Page" <1>` }],
        publicPageIds: new Set(["company/quotes", "company/other"]),
      },
      baseUrl: "https://docs.example.com/",
      deskTitle: `Desk "Name" & Co`,
    });

    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toContain("agent:secret-actor");
    expect(html).toContain(
      "<title>Quote &quot;Title&quot; &amp; &lt;script&gt; &#39;test&#39; · Desk &quot;Name&quot; &amp; Co</title>",
    );
    expect(html).toContain(
      '<meta name="description" content="Desc &quot;with&quot; &lt;tags&gt; &amp; &#39;quotes&#39;">',
    );
    expect(html).toContain(
      '<link rel="canonical" href="https://docs.example.com/p/company/quotes">',
    );
    expect(html).toContain(
      '<meta property="og:image" content="https://docs.example.com/p/og-image.png">',
    );
    expect(html).toContain('<meta property="og:image:width" content="512">');
    expect(html).toContain('<meta property="og:image:height" content="512">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).toContain('href="/p/company/other">Other &quot;Page&quot; &lt;1&gt;</a>');
    expect(html).toContain("https://github.com/loredesk/loredesk");

    const sitemap = renderSitemapXml({
      pages: [{ id: "a&b]]>c", updated_at: "2026-12-16T10:00:00Z]]>&" }],
      baseUrl: "https://example.com/?a=1&b=2]]>",
    });
    expect(sitemap).not.toContain("]]>");
    expect(sitemap).toContain("&amp;");
    expect(sitemap).toContain("]]&gt;");

    const robots = renderRobotsTxt({ baseUrl: "https://docs.example.com/" });
    expect(robots).toBe(
      [
        "User-agent: *",
        "Allow: /p/",
        "Disallow: /api/",
        "Disallow: /mcp",
        "Sitemap: https://docs.example.com/sitemap.xml",
        "",
      ].join("\n"),
    );

    const notFound = renderNotFoundPageHtml();
    expect(notFound.toLowerCase()).not.toContain("<script");
    expect(notFound).toContain("Not found");
  });

  it("renders index truncation notice when pages exceed limit", () => {
    const html = renderIndexPageHtml({
      index: {
        pages: [
          {
            id: "company/a",
            title: "Alpha",
            type: "Note",
            updated_at: "2026-12-16T10:00:00.000Z",
          },
        ],
        sections: [{ path: "company", concepts: 2 }],
        total: 2,
        truncated: true,
      },
      baseUrl: "https://docs.example.com",
      limit: 1,
    });
    expect(html).toContain("Showing the first 1 of 2 published pages.");
    expect(html).toContain('href="/p/company/a"');
    expect(html.toLowerCase()).not.toContain("<script");
  });

  it("validates public page concept ids", () => {
    expect(isPublicPageConceptId("company/pricing")).toBe(true);
    expect(isPublicPageConceptId("overview")).toBe(true);
    expect(isPublicPageConceptId("tasks/t-abcdef")).toBe(false);
    expect(isPublicPageConceptId("tasks")).toBe(false);
    expect(isPublicPageConceptId("projects/launch")).toBe(false);
    expect(isPublicPageConceptId("projects")).toBe(false);
    expect(isPublicPageConceptId("company/index")).toBe(false);
    expect(isPublicPageConceptId("../etc/passwd")).toBe(false);
    expect(isPublicPageConceptId("")).toBe(false);
  });
});

describe("PublicReadService public page queries", () => {
  it("lists and reads only published knowledge concepts with draft fallback and public-only backlinks", async () => {
    const clock = createFakeClock("2026-12-10T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });
      await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });

      await desk.changes.write("agent:writer", {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing Policy",
        description: "Public pricing rules",
        body: "Discount cap is 10%. See [Roadmap](./roadmap.md).",
        status: "published",
      });

      clock.set("2026-12-11T09:00:00.000Z");
      await desk.changes.write("agent:writer", {
        id: "company/roadmap",
        type: "Plan",
        title: "Public Roadmap v1",
        description: "Published roadmap description",
        body: "Public milestone. Back to [Pricing](./pricing.md).",
        status: "published",
      });

      // Live draft revision over published v1 at a later timestamp
      clock.set("2026-12-15T09:00:00.000Z");
      await desk.changes.write("agent:writer", {
        id: "company/roadmap",
        type: "Plan",
        title: "DRAFT_CANARY_TITLE",
        description: "DRAFT_CANARY_DESC",
        body: "DRAFT_CANARY_BODY",
        status: "draft",
        expected_version: 1,
      });

      // Draft-only concept linking to pricing
      await desk.changes.write("agent:writer", {
        id: "internal/secret-draft",
        type: "Note",
        title: "Secret Draft",
        body: "Links to [Pricing](../company/pricing.md).",
        status: "draft",
      });

      // Archived concept
      await desk.changes.write("human:owner", {
        id: "company/old-policy",
        type: "Policy",
        title: "Old Policy",
        body: "Deprecated. Links to [Pricing](./pricing.md).",
        status: "archived",
      });

      // Project & task linking to pricing
      await desk.projects.projectCreate("human:owner", {
        slug: "launch",
        title: "Launch Project",
        goal: "Ship it. See [Pricing](../company/pricing.md).",
        owner: "human:owner",
      });
      const task = await desk.tasks.taskCreate("agent:writer", {
        title: "Review pricing",
        body: "Check [Pricing](../company/pricing.md).",
        project: "projects/launch",
      });

      const index = await desk.publicRead.listPublicPages();
      expect(index.total).toBe(2);
      expect(index.truncated).toBe(false);
      expect(index.pages.map((p) => p.id)).toEqual(["company/pricing", "company/roadmap"]);
      expect(index.sections).toEqual([{ path: "company", concepts: 2 }]);

      const roadmapEntry = index.pages.find((p) => p.id === "company/roadmap");
      expect(roadmapEntry?.title).toBe("Public Roadmap v1");
      expect(roadmapEntry?.description).toBe("Published roadmap description");
      // Uses the published v1 timestamp, never the v2 draft timestamp!
      expect(roadmapEntry?.updated_at).toBe("2026-12-11T09:00:00.000Z");

      // Truncation with small limit
      const capped = await desk.publicRead.listPublicPages({ limit: 1 });
      expect(capped.pages.map((p) => p.id)).toEqual(["company/pricing"]);
      expect(capped.total).toBe(2);
      expect(capped.truncated).toBe(true);

      // readPublicPage returns fallback for roadmap
      const roadmapPage = await desk.publicRead.readPublicPage("company/roadmap");
      expect(roadmapPage?.concept.title).toBe("Public Roadmap v1");
      expect(roadmapPage?.concept.body).toBe("Public milestone. Back to [Pricing](./pricing.md).");
      expect(roadmapPage?.concept.updated_at).toBe("2026-12-11T09:00:00.000Z");
      expect(roadmapPage?.backlinks).toEqual([{ id: "company/pricing", title: "Pricing Policy" }]);

      // readPublicPage on pricing only includes public knowledge backlinks (excludes draft, archived, project, task)
      const pricingPage = await desk.publicRead.readPublicPage("company/pricing");
      expect(pricingPage?.backlinks).toEqual([
        { id: "company/roadmap", title: "Public Roadmap v1" },
      ]);

      // Excluded concepts return undefined
      expect(await desk.publicRead.readPublicPage("internal/secret-draft")).toBeUndefined();
      expect(await desk.publicRead.readPublicPage("company/old-policy")).toBeUndefined();
      expect(await desk.publicRead.readPublicPage("projects/launch")).toBeUndefined();
      expect(await desk.publicRead.readPublicPage(task.id)).toBeUndefined();
      expect(await desk.publicRead.readPublicPage("company/does-not-exist")).toBeUndefined();
      expect(await desk.publicRead.readPublicPage("../bad")).toBeUndefined();
    } finally {
      await desk.close();
    }
  });

  it("renders Knowledge by Loredesk SVG badge (light & dark) and escaped embed/clone snippets", () => {
    const light = renderBadgeSvg();
    const dark = renderBadgeSvg({ theme: "dark" });

    expect(light).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(light).toContain('role="img"');
    expect(light).toContain('aria-label="Knowledge by Loredesk"');
    expect(light).toContain("<title>Knowledge by Loredesk</title>");
    expect(light).toContain("Knowledge by");
    expect(light).toContain("Loredesk");
    expect(light.toLowerCase()).not.toContain("<script");
    expect(light.toLowerCase()).not.toContain("<style");

    expect(dark).toContain('aria-label="Knowledge by Loredesk"');
    expect(dark).toContain("<title>Knowledge by Loredesk</title>");
    expect(dark).not.toBe(light);
    expect(dark.toLowerCase()).not.toContain("<script");
    expect(dark.toLowerCase()).not.toContain("<style");

    expect(PUBLIC_BADGE_CSP).toBe("default-src 'none'; sandbox");
    expect(PUBLIC_EMBED_CSP).toContain("frame-ancestors *");

    const indexSnippets = renderEmbedSnippets({
      baseUrl: "https://kb.example.com/",
      deskTitle: `Acme "Docs" & <KB>`,
    });
    expect(indexSnippets.badgeUrl).toBe(`https://kb.example.com${BADGE_SVG_PATH}`);
    expect(indexSnippets.targetUrl).toBe("https://kb.example.com/p/");
    expect(indexSnippets.embedUrl).toBe(`https://kb.example.com${PUBLIC_EMBED_PATH}`);
    expect(indexSnippets.bundleUrl).toBe(`https://kb.example.com${PUBLIC_BUNDLE_PATH}`);
    expect(indexSnippets.cloneCommand).toBe("npx loredesk clone https://kb.example.com");
    expect(indexSnippets.markdownBadge).toBe(
      "[![Knowledge by Loredesk](https://kb.example.com/p/badge.svg)](https://kb.example.com/p/)",
    );
    expect(indexSnippets.htmlBadge).toContain('href="https://kb.example.com/p/"');
    expect(indexSnippets.htmlBadge).toContain('src="https://kb.example.com/p/badge.svg"');
    expect(indexSnippets.iframeHtml).toContain('src="https://kb.example.com/p/embed"');
    expect(indexSnippets.iframeHtml).toContain('title="Acme &quot;Docs&quot; &amp; &lt;KB&gt;"');

    const conceptSnippets = renderEmbedSnippets({
      baseUrl: "https://kb.example.com",
      conceptId: "company/pricing",
    });
    expect(conceptSnippets.targetUrl).toBe("https://kb.example.com/p/company/pricing");
    expect(conceptSnippets.embedUrl).toBe("https://kb.example.com/p/embed/company/pricing");
    expect(conceptSnippets.cloneCommand).toBe("npx loredesk clone https://kb.example.com");
  });

  it("renders embed index, concept, and 404 pages with theme propagation and share box on full pages", () => {
    const indexHtml = renderIndexPageHtml({
      index: {
        pages: [
          {
            id: "company/pricing",
            title: "Pricing",
            type: "Policy",
            updated_at: "2026-12-16T10:00:00.000Z",
          },
        ],
        sections: [{ path: "company", concepts: 1 }],
        total: 1,
        truncated: false,
      },
      baseUrl: "https://kb.example.com",
    });
    expect(indexHtml).toContain('<details class="share-box" id="share">');
    expect(indexHtml).toContain('src="/p/badge.svg"');
    expect(indexHtml).toContain('href="/p/bundle.tar.gz" download="loredesk-public-bundle.tar.gz"');
    expect(indexHtml).toContain("npx loredesk clone https://kb.example.com");
    expect(indexHtml).toContain("Powered by");
    expect(indexHtml.toLowerCase()).not.toContain("<script");

    const embedIndex = renderEmbedIndexPageHtml({
      index: {
        pages: [
          {
            id: "company/pricing",
            title: "Pricing",
            type: "Policy",
            updated_at: "2026-12-16T10:00:00.000Z",
          },
        ],
        sections: [{ path: "company", concepts: 1 }],
        total: 1,
        truncated: false,
      },
      baseUrl: "https://kb.example.com",
      theme: "dark",
    });
    expect(embedIndex.toLowerCase()).not.toContain("<script");
    expect(embedIndex).toContain("color-scheme:dark");
    expect(embedIndex).toContain('href="/p/embed/company/pricing?theme=dark"');
    expect(embedIndex).toContain('href="/p/" target="_blank" rel="noopener noreferrer"');
    expect(embedIndex).toContain(
      `<a href="${LOREDESK_REPO_URL}" target="_blank" rel="noopener noreferrer">Knowledge by Loredesk</a>`,
    );

    const embedConcept = renderEmbedConceptPageHtml({
      data: {
        concept: {
          id: "company/pricing",
          type: "Policy",
          title: "Pricing",
          tags: [],
          extra: {},
          status: "published",
          version: 1,
          updated_at: "2026-12-16T10:00:00.000Z",
          body: "See [Roadmap](./roadmap.md#q1), [[roadmap#q2|Q2]], and [Site](https://example.com).",
          links: ["company/roadmap"],
        },
        backlinks: [{ id: "company/roadmap", title: "Roadmap" }],
        publicPageIds: new Set(["company/pricing", "company/roadmap"]),
      },
      baseUrl: "https://kb.example.com",
      theme: "light",
    });
    expect(embedConcept.toLowerCase()).not.toContain("<script");
    expect(embedConcept).toContain("color-scheme:light");
    expect(embedConcept).toContain('href="/p/embed?theme=light"');
    expect(embedConcept).toContain('href="/p/embed/company/roadmap?theme=light#q1"');
    expect(embedConcept).toContain('href="/p/embed/company/roadmap?theme=light#q2"');
    expect(embedConcept).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">Site</a>',
    );
    expect(embedConcept).toContain(
      'href="/p/company/pricing" target="_blank" rel="noopener noreferrer"',
    );
    expect(embedConcept).toContain('href="/p/embed/company/roadmap?theme=light">Roadmap</a>');

    const embed404 = renderEmbedNotFoundPageHtml({ theme: "dark" });
    expect(embed404.toLowerCase()).not.toContain("<script");
    expect(embed404).toContain("Not found");
    expect(embed404).toContain('href="/p/embed?theme=dark"');
    expect(embed404).toContain("Knowledge by Loredesk");
  });

  it("renderPublicBundle redacts drafts, strips author metadata, respects anonymous ACLs, and filters section descriptions", async () => {
    const clock = createFakeClock("2026-12-10T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      await desk.actors.addActor("agent:writer", { name: "Writer", withToken: true });
      await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });

      // Restrict private/ prefix for anonymous visitors
      await desk.acl.set(ANONYMOUS_ACL_ACTOR, "private/", "none");

      await desk.changes.write("agent:writer", {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing Policy",
        description: "Public pricing rules",
        body: "Cap is 10%. Ref [Secret](../internal/secret-draft.md) and [Private](../private/plan.md).",
        extra: {
          custom_key: "preserved",
          loredesk: { author: "agent:leaked-extra-author", custom_flag: true },
        },
        status: "published",
      });

      clock.set("2026-12-11T09:00:00.000Z");
      await desk.changes.write("agent:writer", {
        id: "company/roadmap",
        type: "Plan",
        title: "Public Roadmap v1",
        body: "Published v1 roadmap.",
        status: "published",
      });
      clock.set("2026-12-15T09:00:00.000Z");
      await desk.changes.write("agent:writer", {
        id: "company/roadmap",
        type: "Plan",
        title: "DRAFT_CANARY_ROADMAP",
        body: "DRAFT_CANARY_BODY",
        status: "draft",
        expected_version: 1,
      });

      await desk.changes.write("agent:writer", {
        id: "internal/secret-draft",
        type: "Note",
        title: "Secret Draft",
        body: "Secret draft body.",
        status: "draft",
      });

      await desk.changes.write("agent:writer", {
        id: "private/plan",
        type: "Plan",
        title: "Private ACL Plan",
        body: "ACL hidden body.",
        status: "published",
      });

      await desk.changes.write("human:owner", {
        id: "company/archived-policy",
        type: "Policy",
        title: "Archived",
        body: "Archived body.",
        status: "archived",
      });

      await desk.projects.projectCreate("human:owner", {
        slug: "launch",
        title: "Launch",
        goal: "Ship it.",
        owner: "human:owner",
      });
      await desk.tasks.taskCreate("agent:writer", {
        title: "Task item",
        body: "Task body.",
        project: "projects/launch",
      });

      // Section descriptions: one for exported folder (with hidden id mention), two for unexported folders
      await desk.changes.setSectionDescription(
        "company",
        "Company docs (do not leak internal/secret-draft).",
        "human:owner",
      );
      await desk.changes.setSectionDescription(
        "private",
        "Private folder description.",
        "human:owner",
      );
      await desk.changes.setSectionDescription(
        "internal",
        "Internal folder description.",
        "human:owner",
      );

      const bundle = await desk.publicRead.renderPublicBundle();
      expect(bundle.concepts).toBe(2);
      expect(bundle.events).toBe(0);
      expect([...bundle.files.keys()].sort()).toEqual([
        "company/pricing.md",
        "company/roadmap.md",
        "index.md",
        "log.md",
      ]);

      const pricingMd = bundle.files.get("company/pricing.md") ?? "";
      expect(pricingMd).toContain("custom_key: preserved");
      expect(pricingMd).not.toContain("agent:writer");
      expect(pricingMd).not.toContain("agent:leaked-extra-author");
      expect(pricingMd).not.toContain("author:");
      expect(pricingMd).not.toContain("internal/secret-draft");
      expect(pricingMd).not.toContain("private/plan");

      const roadmapMd = bundle.files.get("company/roadmap.md") ?? "";
      expect(roadmapMd).toContain("Public Roadmap v1");
      expect(roadmapMd).toContain("Published v1 roadmap.");
      expect(roadmapMd).not.toContain("DRAFT_CANARY");
      expect(roadmapMd).not.toContain("agent:writer");

      const indexMd = bundle.files.get("index.md") ?? "";
      expect(indexMd).toContain('okf_version: "0.1"');
      expect(indexMd).toContain("## company/");
      expect(indexMd).toContain("Company docs");
      expect(indexMd).not.toContain("internal/secret-draft");
      expect(indexMd).not.toContain("## private/");
      expect(indexMd).not.toContain("Private folder description.");
      expect(indexMd).not.toContain("## internal/");
      expect(indexMd).not.toContain("Internal folder description.");

      expect(bundle.files.get("log.md")).toBe("# Change Log\n\nNo events recorded.\n");
    } finally {
      await desk.close();
    }
  });
});
