import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { afterEach, describe, expect, it } from "vitest";
import { createTestDesk } from "../testing.js";
import {
  classifyUrlScheme,
  convertNotion,
  convertObsidian,
  decodeHtmlEntities,
  importFrom,
  rewriteMarkdownLinksLinear,
  stripDangerousHtmlInMarkdown,
  transformOutsideCode,
} from "./index.js";

const enc = new TextEncoder();

function medianMs(fn: () => void, runs = 5): number {
  // Warm up JIT once before sampling.
  fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

describe("importer security: ReDoS / linearity, HTML stripping, and URL safety", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });
  describe("stripDangerousHtmlInMarkdown", () => {
    it("drops dangerous elements, event handlers, raw unsafe anchors/images, and unsafe autolinks while keeping safe markup", () => {
      const input = [
        '<script type="text/javascript">alert(1)</script>',
        "<style>body{display:none}</style>",
        '<iframe src="https://evil.example">fallback</iframe>',
        '<object data="x.swf">obj</object>',
        '<embed src="x.swf">',
        "<noscript>ns</noscript>",
        "<template><p>tpl</p></template>",
        '<svg onload="alert(1)"><g><svg></svg></g></svg>',
        '<form action="https://evil.example"><input></form>',
        '<p class="ok" onclick="alert(1)" onmouseover=\'bad()\' onfocus>Hello</p>',
        '<a href="javascript:alert(1)" onclick="bad()">Bad Anchor</a>',
        '<a href="&#106avascript:alert(1)">Entity Anchor</a>',
        '<a href="//evil.example/path">Proto Anchor</a>',
        '<a href="/\\evil.example">Backslash Anchor</a>',
        '<a href="https://example.com" onclick="bad()">Good Anchor</a>',
        '<img src="javascript:alert(1)" alt="Bad Img" onerror="bad()">',
        '<img src="https://example.com/ok.png" alt="Good Img" onerror="bad()">',
        "Auto bad: <javascript:alert(1)> and <//evil.example> and </\\evil.example>",
        "Auto good: <https://example.com> and <mailto:hi@example.com>",
        "Generics & math: Map<string, number> and a < b && c > d",
      ].join("\n");

      const out = stripDangerousHtmlInMarkdown(input);
      expect(out).not.toContain("alert(1)");
      expect(out).not.toContain("display:none");
      expect(out).not.toContain("evil.example");
      expect(out).not.toContain("onclick");
      expect(out).not.toContain("onmouseover");
      expect(out).not.toContain("onfocus");
      expect(out).not.toContain("onerror");
      expect(out).not.toContain("javascript:");
      expect(out).not.toContain("&#106avascript:");
      expect(out).not.toContain("<script");
      expect(out).not.toContain("<svg");
      expect(out).not.toContain("<form");

      expect(out).toContain('<p class="ok">Hello</p>');
      expect(out).toContain("Bad Anchor");
      expect(out).toContain("Entity Anchor");
      expect(out).toContain("Proto Anchor");
      expect(out).toContain("Backslash Anchor");
      expect(out).toContain('<a href="https://example.com">Good Anchor</a>');
      expect(out).toContain("Bad Img");
      expect(out).toContain('<img src="https://example.com/ok.png" alt="Good Img">');
      expect(out).toContain("<https://example.com>");
      expect(out).toContain("<mailto:hi@example.com>");
      expect(out).toContain("Map<string, number> and a < b && c > d");
    });

    it("drops an unclosed dangerous element to end of text cleanly", () => {
      const out = stripDangerousHtmlInMarkdown("Before\n<script>alert(1)\nstill script");
      expect(out).toBe("Before\n");
    });

    it("handles 1-2 MB of unclosed tags in well under 5 s with linear scaling", () => {
      const bigScript = "<script>x\n".repeat(150_000); // ~1.5 MB
      const bigOpenA = "<a   ".repeat(300_000); // ~1.5 MB
      const bigOpenAClosed = `${"<a   ".repeat(300_000)}>`; // ~1.5 MB with trailing `>`

      const t0 = performance.now();
      expect(stripDangerousHtmlInMarkdown(bigScript)).toBe("");
      expect(stripDangerousHtmlInMarkdown(bigOpenA)).toBe(bigOpenA);
      expect(stripDangerousHtmlInMarkdown(bigOpenAClosed)).toBe(bigOpenAClosed);
      expect(performance.now() - t0).toBeLessThan(5_000);

      // Linearity check: 4x input must scale well under 10x time (using large enough 1x to beat noise).
      const small = `${"<a   ".repeat(60_000)}>`;
      const large = `${"<a   ".repeat(240_000)}>`;
      const tSmall = Math.max(
        medianMs(() => stripDangerousHtmlInMarkdown(small)),
        0.5,
      );
      const tLarge = medianMs(() => stripDangerousHtmlInMarkdown(large));
      expect(tLarge / tSmall).toBeLessThan(10);
    });

    it("handles 840 KB unclosed tags through full Obsidian and Notion importFrom paths in well under 5 s", async () => {
      const script840k = "<script>x\n".repeat(84_000);
      const openA840k = "<a   ".repeat(168_000);

      const makeDir = async (filename: string, content: string): Promise<string> => {
        const dir = await mkdtemp(join(tmpdir(), "loredesk-redos-"));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        await writeFile(join(dir, filename), content);
        return dir;
      };

      const obsScriptDir = await makeDir("Note.md", script840k);
      const obsOpenADir = await makeDir("Note.md", openA840k);
      const notionScriptDir = await makeDir(
        "Note 0123456789abcdef0123456789abcdef.md",
        `# Note\n\n${script840k}`,
      );
      const notionOpenADir = await makeDir(
        "Note 0123456789abcdef0123456789abcdef.md",
        `# Note\n\n${openA840k}`,
      );

      const t0 = performance.now();
      const d1 = await createTestDesk();
      await importFrom(d1.changes, "human:test", { source: "obsidian", path: obsScriptDir });
      const d2 = await createTestDesk();
      await importFrom(d2.changes, "human:test", { source: "obsidian", path: obsOpenADir });
      const d3 = await createTestDesk();
      await importFrom(d3.changes, "human:test", { source: "notion", path: notionScriptDir });
      const d4 = await createTestDesk();
      await importFrom(d4.changes, "human:test", { source: "notion", path: notionOpenADir });
      expect(performance.now() - t0).toBeLessThan(5_000);

      expect((await d1.changes.read({ ids: ["note"] })).concepts[0]?.body).not.toContain(
        "<script>",
      );
      expect((await d3.changes.read({ ids: ["note"] })).concepts[0]?.body).not.toContain(
        "<script>",
      );
      expect((await d2.changes.read({ ids: ["note"] })).concepts).toHaveLength(1);
      expect((await d4.changes.read({ ids: ["note"] })).concepts).toHaveLength(1);
    });
  });

  describe("transformOutsideCode and link/regex linearity", () => {
    it("stays linear on many unmatched backtick runs of distinct lengths", () => {
      const makeBackticks = (runs: number): string =>
        Array.from({ length: runs }, (_, idx) => `${"`".repeat(idx + 1)}x`).join("");

      const big = makeBackticks(1_400); // ~980 KB
      const t0 = performance.now();
      const out = transformOutsideCode(big, (seg) => seg);
      expect(out).toBe(big);
      expect(performance.now() - t0).toBeLessThan(5_000);

      // Compare 1x vs 4x total length (runs 500 -> ~125 KB vs runs 1000 -> ~500 KB, ~4x chars).
      const small = makeBackticks(500);
      const quad = makeBackticks(1_000);
      const tSmall = Math.max(
        medianMs(() => transformOutsideCode(small, (s) => s)),
        0.5,
      );
      const tQuad = medianMs(() => transformOutsideCode(quad, (s) => s));
      expect(tQuad / tSmall).toBeLessThan(10);
    });

    it("stays linear on adversarial bracket, space, hash, percent, and entity inputs", () => {
      const payloads = [
        `${"[".repeat(1_000_000)}](x)`,
        `${"[a](".repeat(200_000)})`,
        `${"[a](<".repeat(200_000)}>)`,
        `# ${" ".repeat(500_000)}${"#".repeat(500_000)}!`,
        "[[".repeat(500_000),
        "&".repeat(1_000_000),
        "%25".repeat(300_000),
      ];
      const t0 = performance.now();
      for (const payload of payloads) {
        rewriteMarkdownLinksLinear(payload, (l) => l.full);
        convertObsidian([{ path: "a.md", bytes: enc.encode(payload) }]);
        convertNotion([
          { path: "a 0123456789abcdef0123456789abcdef.md", bytes: enc.encode(payload) },
        ]);
      }
      expect(performance.now() - t0).toBeLessThan(5_000);
    });
  });

  describe("unified URL safety (classifyUrlScheme & decodeHtmlEntities)", () => {
    it("decodes entities with and without trailing semicolons when allowUnterminated is set", () => {
      expect(decodeHtmlEntities("&#106avascript:alert(1)", { allowUnterminated: true })).toBe(
        "javascript:alert(1)",
      );
      expect(decodeHtmlEntities("&#x6a;avascript:alert(1)", { allowUnterminated: true })).toBe(
        "javascript:alert(1)",
      );
      expect(decodeHtmlEntities("javascript&colon;alert(1)", { allowUnterminated: true })).toBe(
        "javascript:alert(1)",
      );
    });

    it("rejects obfuscated dangerous schemes, protocol-relative URLs, and backslash-containing relative URLs", () => {
      const unsafeUrls = [
        "javascript:alert(1)",
        "JAVASCRIPT:alert(1)",
        "  java\tscript:alert(1)",
        "java\nscript:alert(1)",
        "java&#x09;script:alert(1)",
        "java&tab;script:alert(1)",
        "&#106;avascript:alert(1)",
        "&#106avascript:alert(1)",
        "&#0000106avascript:alert(1)",
        "&#x6a;avascript:alert(1)",
        "&#x6avascript:alert(1)",
        "&#0;javascript:alert(1)",
        "javascript&colon;alert(1)",
        "&amp;#106;avascript:alert(1)",
        "%6a%61%76%61%73%63%72%69%70%74%3aalert(1)",
        "%256aavascript:alert(1)",
        "java%09script:alert(1)",
        "%20javascript:alert(1)",
        "vbscript:msgbox(1)",
        "data:text/html,<script>alert(1)</script>",
        "data:image/svg+xml,<svg onload=alert(1)>",
        "data:image/png;base64,AAAA",
        "file:///etc/passwd",
        "//evil.example/path",
        "/%2fevil.example",
        "&#47;&#47;evil.example",
        "&sol;&sol;evil.example",
        "/\\evil.example",
        "\\/evil.example",
        "foo\\bar.md",
        "/%5cevil.example",
        "/%255cevil.example",
        "/%25255cevil.example",
        "/&#92;evil.example",
        "/&bsol;evil.example",
        "https://example.com\nEvil",
        "ht\ttp://example.com",
      ];

      for (const url of unsafeUrls) {
        expect(classifyUrlScheme(url), `expected unsafe for: ${JSON.stringify(url)}`).toBe(
          "unsafe",
        );
      }

      // mailto: is allowed for links, disallowed for images.
      expect(classifyUrlScheme("mailto:team@example.com")).toBe("safe-external");
      expect(classifyUrlScheme("mailto:team@example.com", { isImage: true })).toBe("unsafe");
    });

    it("accepts safe http, https, mailto, relative paths, and #anchors", () => {
      expect(classifyUrlScheme("https://example.com/docs?q=1&b=2")).toBe("safe-external");
      expect(classifyUrlScheme("http://example.com/path")).toBe("safe-external");
      expect(classifyUrlScheme("https://example.com/a%5cb")).toBe("safe-external");
      expect(classifyUrlScheme("mailto:user@example.com")).toBe("safe-external");
      expect(classifyUrlScheme("./sibling.md")).toBe("relative");
      expect(classifyUrlScheme("../folder/Note%200123.md#top")).toBe("relative");
      expect(classifyUrlScheme("Caf%C3%A9.md")).toBe("relative");
      expect(classifyUrlScheme("#section-heading")).toBe("relative");
    });

    it("strips unsafe Markdown links (including nested parens and angle brackets) with no leftover ')'", () => {
      const text = [
        "[x](javascript:alert(1))",
        "[y](<javascript:alert(1)>)",
        "[z](&#106avascript:alert(1))",
        "[w](//evil.example)",
        "[b](/\\evil.example)",
        "[ok](https://en.wikipedia.org/wiki/Foo_(bar))",
      ].join(" | ");

      const obs = convertObsidian([{ path: "Note.md", bytes: enc.encode(text) }]);
      const body = obs.files[0]?.content ?? "";
      expect(body).toContain("x | y | z | w | b | [ok](https://en.wikipedia.org/wiki/Foo_(bar))");
      expect(body).not.toContain("x)");
      expect(body).not.toContain("javascript:");
      expect(body).not.toContain("evil.example");
    });

    it("keeps entity-encoded HTML as literal text while stripping raw <script> in Obsidian and Notion", () => {
      const md = [
        "# Page",
        "&lt;script&gt;alert(1)&lt;/script&gt;",
        "<script>alert(2)</script>",
        "&lt;b&gt;literal&lt;/b&gt;",
      ].join("\n\n");

      const obs = convertObsidian([{ path: "Page.md", bytes: enc.encode(md) }]);
      const notion = convertNotion([
        { path: "Page 0123456789abcdef0123456789abcdef.md", bytes: enc.encode(md) },
      ]);

      for (const content of [obs.files[0]?.content ?? "", notion.files[0]?.content ?? ""]) {
        const body = content.split("---\n").slice(2).join("---\n");
        expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(body).toContain("&lt;b&gt;literal&lt;/b&gt;");
        expect(body).not.toContain("alert(2)");
        expect(body).not.toContain("<script>");

        const htmlNodes: Nodes[] = [];
        const visit = (n: Nodes): void => {
          if (n.type === "html") htmlNodes.push(n);
          if ("children" in n) {
            for (const child of n.children) visit(child as Nodes);
          }
        };
        visit(fromMarkdown(body));
        expect(htmlNodes).toEqual([]);
      }
    });
  });
});
