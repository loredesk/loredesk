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
  MAX_HTML_SANITIZE_PASSES,
  rewriteMarkdownLinksLinear,
  sanitizeCsvTableCell,
  stripDangerousHtmlInMarkdown,
  transformOutsideCode,
} from "./index.js";

const enc = new TextEncoder();

function collectHtmlNodes(markdown: string): string[] {
  const htmlValues: string[] = [];
  const visit = (n: Nodes): void => {
    if (n.type === "html") htmlValues.push(n.value);
    if ("children" in n) {
      for (const child of n.children) visit(child as Nodes);
    }
  };
  visit(fromMarkdown(markdown));
  return htmlValues;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function medianMs(fn: () => void, runs = 5): number {
  // Warm up JIT once before sampling.
  fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

type ThreadCpuUsageFn = (previousValue?: NodeJS.CpuUsage) => NodeJS.CpuUsage;

function getThreadCpuUsageFn(): ThreadCpuUsageFn | undefined {
  const fn = (process as NodeJS.Process & { threadCpuUsage?: unknown }).threadCpuUsage;
  if (typeof fn !== "function") return undefined;
  return (previousValue?: NodeJS.CpuUsage) => (fn as ThreadCpuUsageFn).call(process, previousValue);
}

interface AsyncTiming<T> {
  /** Thread CPU time when available (Node >=22.19 / 24), falling back to wall-clock ms. */
  elapsedMs: number;
  wallMs: number;
  threadCpuMs?: number;
  result: T;
}

async function measureAsyncTiming<T>(fn: () => Promise<T>): Promise<AsyncTiming<T>> {
  const threadCpu = getThreadCpuUsageFn();
  const wallStart = performance.now();
  if (threadCpu !== undefined) {
    const cpuBefore = threadCpu();
    const result = await fn();
    const diff = threadCpu(cpuBefore);
    const wallMs = performance.now() - wallStart;
    const threadCpuMs = (diff.user + diff.system) / 1000;
    return { elapsedMs: threadCpuMs, wallMs, threadCpuMs, result };
  }
  const result = await fn();
  const wallMs = performance.now() - wallStart;
  return { elapsedMs: wallMs, wallMs, result };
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

    it("eliminates nested reassembly bypasses across all dangerous tags, attributes, and CSV mode (R2-B1)", () => {
      const nestedCases = [
        "<scr<script>x</script>ipt>alert(1)</script>",
        "<scr<script></script>ipt src=//e.example/x.js></script>",
        "<<script>script>alert(2)<</script>/script>",
        "<sty<style>x</style>le>body{}</style>",
        "<ifr<iframe></iframe>ame src=https://e.example></iframe>",
        "<obj<object>x</object>ect data=x.swf>y</object>",
        "<emb<embed>ed src=x.swf>",
        "<sv<svg></svg>g onload=alert(1)></svg>",
        "<for<form></form>m action=https://e.example></form>",
        "<noscr<noscript></noscript>ipt>x</noscript>",
        "<temp<template></template>late>x</template>",
        '<scr<a href="javascript:alert(1)"></a>ipt>alert(1)</script>',
        '<img src="javascript:alert(1)" alt="&lt;script&gt;alert(1)&lt;/script&gt;">',
      ];

      for (const payload of nestedCases) {
        const mdOut = stripDangerousHtmlInMarkdown(payload);
        expect(mdOut, `markdown mode for ${payload}`).toBe("");
        expect(collectHtmlNodes(mdOut)).toEqual([]);

        const csvOut = stripDangerousHtmlInMarkdown(payload, { escapeRemainingTags: true });
        expect(csvOut, `csv mode for ${payload}`).toBe("");
        expect(collectHtmlNodes(csvOut)).toEqual([]);
      }

      // Nested attribute reassembly on benign tags still strips event handlers and preserves safe markup.
      expect(
        stripDangerousHtmlInMarkdown(
          '<img src="https://example.com/a.png" on<script></script>error="alert(1)">',
        ),
      ).toBe('<img src="https://example.com/a.png">');
      expect(stripDangerousHtmlInMarkdown('<div on<style></style>click="alert(1)">ok</div>')).toBe(
        "<div>ok</div>",
      );

      // CSV comment stripping cannot reassemble a split tag.
      expect(
        stripDangerousHtmlInMarkdown("<scr<!-- -->ipt>alert(1)</script>", {
          escapeRemainingTags: true,
        }),
      ).toBe("");
      // Normal Markdown preserves comments, safe tags, autolinks, and generics across fixpoint passes.
      const normal =
        "<!-- keep comment --> <b>bold</b> <div>box</div> <https://example.com> Map<string, number> a < b && c > d";
      expect(stripDangerousHtmlInMarkdown(normal)).toBe(normal);
    });

    it("escapes remaining '<' to literal CommonMark text when nesting exceeds the fixpoint cap", () => {
      const depth = MAX_HTML_SANITIZE_PASSES + 4; // 12 > 8
      // Each pass peels one `<embed>` void tag, forcing the loop to hit MAX_HTML_SANITIZE_PASSES.
      const deepEmbed = `<scr${"<emb".repeat(depth)}<embed>${"ed>".repeat(depth)}ipt>alert(1)</script>`;

      const mdOut = stripDangerousHtmlInMarkdown(deepEmbed);
      expect(mdOut).not.toContain("<");
      expect(mdOut.toLowerCase()).not.toContain("<script");
      expect(mdOut.toLowerCase()).not.toContain("<embed");
      expect(mdOut).toContain("&lt;");
      expect(collectHtmlNodes(mdOut)).toEqual([]);

      // Also verify through CSV cell sanitization (which escapes `\` afterward — `&lt;` must stay intact).
      const csvCell = sanitizeCsvTableCell(deepEmbed);
      expect(csvCell).not.toContain("<");
      expect(csvCell.toLowerCase()).not.toContain("<script");
      expect(csvCell).toContain("&lt;");
      expect(collectHtmlNodes(`| H |\n| --- |\n| ${csvCell} |\n`)).toEqual([]);

      // Deeply nested `<scr<scr...<script></script>...ipt>ipt>` also leaves zero HTML nodes.
      const deepScript = `${"<scr".repeat(depth)}<script></script>${"ipt>".repeat(depth)}alert(1)`;
      const deepScriptOut = stripDangerousHtmlInMarkdown(deepScript);
      expect(deepScriptOut.toLowerCase()).not.toContain("<script");
      expect(deepScriptOut).not.toContain("alert(1)");
      expect(collectHtmlNodes(deepScriptOut)).toEqual([]);
    });

    it("neutralizes nested tag bypasses end-to-end across Obsidian, Notion .md, and Notion CSV", async () => {
      const deepCapPayload = `<scr${"<emb".repeat(12)}<embed>${"ed>".repeat(12)}ipt>deep</script>`;
      const nestedReproMd = [
        "Safe <b>bold</b> <!-- comment --> <https://example.com>",
        "",
        "<scr<script>x</script>ipt>alert(1)</script>",
        "<scr<script></script>ipt src=//e.example/x.js></script>",
        "<<script>script>alert(2)<</script>/script>",
        "<sty<style>x</style>le>body{}</style>",
        "<ifr<iframe></iframe>ame src=https://e.example></iframe>",
        "<obj<object>x</object>ect data=x.swf>y</object>",
        "<sv<svg></svg>g onload=alert(3)></svg>",
        "",
        "Inline code stays verbatim: `<scr<script>x</script>ipt>alert(1)</script>`",
        "",
        "```html",
        "<scr<script>x</script>ipt>alert(1)</script>",
        "```",
      ].join("\n");

      const makeDir = async (files: Record<string, string>): Promise<string> => {
        const dir = await mkdtemp(join(tmpdir(), "loredesk-r2-b1-"));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        for (const [name, content] of Object.entries(files)) {
          await writeFile(join(dir, name), content);
        }
        return dir;
      };

      const obsDir = await makeDir({
        "Nested.md": nestedReproMd,
        "DeepCap.md": deepCapPayload,
      });
      const notionDir = await makeDir({
        "Bypass dddddddddddddddddddddddddddddddd.md": `# Bypass\n\n${nestedReproMd}`,
        "DeepCap ffffffffffffffffffffffffffffffff.md": `# DeepCap\n\n${deepCapPayload}`,
        "Board eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.csv": [
          "Name,V,Deep,Benign",
          `"<scr<script>x</script>ipt src=//e.example/x.js></script>","<sty<style></style>le>","${deepCapPayload}","<b>ok</b>"`,
        ].join("\n"),
      });

      const obsDesk = await createTestDesk();
      await importFrom(obsDesk.changes, "human:test", { source: "obsidian", path: obsDir });
      const obsBody = (await obsDesk.changes.read({ ids: ["nested"] })).concepts[0]?.body ?? "";
      const obsDeepBody =
        (await obsDesk.changes.read({ ids: ["deepcap"] })).concepts[0]?.body ?? "";

      const notionDesk = await createTestDesk();
      await importFrom(notionDesk.changes, "human:test", { source: "notion", path: notionDir });
      const notionMdBody =
        (await notionDesk.changes.read({ ids: ["bypass"] })).concepts[0]?.body ?? "";
      const notionDeepBody =
        (await notionDesk.changes.read({ ids: ["deepcap"] })).concepts[0]?.body ?? "";
      const notionCsvBody =
        (await notionDesk.changes.read({ ids: ["board"] })).concepts[0]?.body ?? "";

      const dangerousTagRe =
        /<\s*\/?\s*(script|style|iframe|object|embed|svg|form|noscript|template)\b/i;

      for (const [label, body] of [
        ["obsidian", obsBody],
        ["notion-md", notionMdBody],
      ] as const) {
        // Code span and fenced block are preserved verbatim.
        expect(body, label).toContain("`<scr<script>x</script>ipt>alert(1)</script>`");
        expect(body, label).toContain("```html\n<scr<script>x</script>ipt>alert(1)</script>\n```");
        // Safe markup outside code is preserved.
        expect(body, label).toContain("Safe <b>bold</b> <!-- comment --> <https://example.com>");
        // No HTML node in the parsed AST may contain a dangerous tag.
        const htmlNodes = collectHtmlNodes(body);
        for (const html of htmlNodes) {
          expect(html, `${label} html node: ${html}`).not.toMatch(dangerousTagRe);
        }
        // Outside code blocks/spans, no live dangerous tags or attacker host survive.
        const nonCodeParts: string[] = [];
        transformOutsideCode(body, (seg) => {
          nonCodeParts.push(seg);
          return seg;
        });
        const nonCode = nonCodeParts.join("\n");
        expect(nonCode, label).not.toMatch(dangerousTagRe);
        expect(nonCode, label).not.toContain("e.example");
      }

      // Cap-hit deep nesting notes in both Obsidian and Notion .md: zero `<`, zero HTML nodes.
      for (const [label, body] of [
        ["obsidian-deepcap", obsDeepBody],
        ["notion-deepcap", notionDeepBody],
      ] as const) {
        expect(body, label).not.toContain("<");
        expect(body, label).toContain("&lt;");
        expect(collectHtmlNodes(body), label).toEqual([]);
      }

      // Notion CSV table: zero HTML nodes anywhere, no live dangerous tags, benign tag escaped.
      expect(collectHtmlNodes(notionCsvBody)).toEqual([]);
      expect(notionCsvBody).not.toMatch(dangerousTagRe);
      expect(notionCsvBody).not.toContain("e.example");
      expect(notionCsvBody).toContain("&lt;b&gt;ok&lt;/b&gt;");
      expect(notionCsvBody).toContain("&lt;scr");
    });

    it("handles 840 KB and 2 MB deeply nested '<scr<scr...' and cap-hitting inputs linearly in well under 5 s", async () => {
      // 840 KB and 2 MB deeply nested `<scr<scr...<script></script>...ipt>ipt>`
      const nestedScr840k = `${"<scr".repeat(105_000)}<script></script>${"ipt>".repeat(105_000)}`;
      const nestedScr2m = `${"<scr".repeat(250_000)}<script></script>${"ipt>".repeat(250_000)}`;
      // 840 KB and 2 MB cap-hitting `<emb<emb...<embed>...ed>ed>` (runs all 8 passes + fallback escape)
      const nestedEmb840k = `<scr${"<emb".repeat(120_000)}<embed>${"ed>".repeat(120_000)}ipt>alert(1)`;
      const nestedEmb2m = `<scr${"<emb".repeat(285_000)}<embed>${"ed>".repeat(285_000)}ipt>alert(1)`;

      const t0 = performance.now();
      const outScr840k = stripDangerousHtmlInMarkdown(nestedScr840k);
      const outScr2m = stripDangerousHtmlInMarkdown(nestedScr2m);
      const outEmb840k = stripDangerousHtmlInMarkdown(nestedEmb840k);
      const outEmb2m = stripDangerousHtmlInMarkdown(nestedEmb2m);
      expect(performance.now() - t0).toBeLessThan(5_000);

      expect(outScr840k.toLowerCase()).not.toContain("<script");
      expect(outScr2m.toLowerCase()).not.toContain("<script");
      expect(outEmb840k).not.toContain("<");
      expect(outEmb2m).not.toContain("<");

      // Linearity check on cap-hitting nested input (4x size -> well under 10x time).
      const small = `<scr${"<emb".repeat(30_000)}<embed>${"ed>".repeat(30_000)}ipt>`;
      const large = `<scr${"<emb".repeat(120_000)}<embed>${"ed>".repeat(120_000)}ipt>`;
      const tSmall = Math.max(
        medianMs(() => stripDangerousHtmlInMarkdown(small)),
        0.5,
      );
      const tLarge = medianMs(() => stripDangerousHtmlInMarkdown(large));
      expect(tLarge / tSmall).toBeLessThan(10);

      // End-to-end 840 KB deeply nested Obsidian import under 5 s.
      const dir = await mkdtemp(join(tmpdir(), "loredesk-nested-840k-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      await writeFile(join(dir, "Deep.md"), nestedEmb840k);
      const tImp = performance.now();
      const desk = await createTestDesk();
      await importFrom(desk.changes, "human:test", { source: "obsidian", path: dir });
      expect(performance.now() - tImp).toBeLessThan(5_000);
      const body = (await desk.changes.read({ ids: ["deep"] })).concepts[0]?.body ?? "";
      expect(body).not.toContain("<");
      expect(body).toContain("&lt;");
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

    it("handles 840 KB unclosed tags through full Obsidian and Notion importFrom paths linearly", async () => {
      const script840k = "<script>x\n".repeat(84_000);
      const openA840k = "<a   ".repeat(168_000);

      const makeDir = async (filename: string, content: string): Promise<string> => {
        const dir = await mkdtemp(join(tmpdir(), "loredesk-redos-"));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        await writeFile(join(dir, filename), content);
        return dir;
      };

      const openManagedDesk = async () => {
        const desk = await createTestDesk();
        cleanups.push(async () => {
          await desk.changes.close();
          await desk.storage.close();
        });
        return desk;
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

      const d1 = await openManagedDesk();
      const d2 = await openManagedDesk();
      const d3 = await openManagedDesk();
      const d4 = await openManagedDesk();

      // Full 840 KB end-to-end imports with thread-CPU (when available) and wall-clock backstops.
      const fullTiming = await measureAsyncTiming(async () => {
        await importFrom(d1.changes, "human:test", { source: "obsidian", path: obsScriptDir });
        await importFrom(d2.changes, "human:test", { source: "obsidian", path: obsOpenADir });
        await importFrom(d3.changes, "human:test", { source: "notion", path: notionScriptDir });
        await importFrom(d4.changes, "human:test", { source: "notion", path: notionOpenADir });
      });

      if (fullTiming.threadCpuMs !== undefined) {
        expect(
          fullTiming.threadCpuMs,
          `4x 840 KB full importFrom thread CPU time exceeded backstop: ${fullTiming.threadCpuMs.toFixed(1)} ms (wall=${fullTiming.wallMs.toFixed(1)} ms)`,
        ).toBeLessThan(12_000);
      }
      expect(
        fullTiming.wallMs,
        `4x 840 KB full importFrom wall time exceeded backstop: ${fullTiming.wallMs.toFixed(1)} ms`,
      ).toBeLessThan(20_000);

      expect((await d1.changes.read({ ids: ["note"] })).concepts[0]?.body).not.toContain(
        "<script>",
      );
      expect((await d3.changes.read({ ids: ["note"] })).concepts[0]?.body).not.toContain(
        "<script>",
      );
      expect((await d2.changes.read({ ids: ["note"] })).concepts).toHaveLength(1);
      expect((await d4.changes.read({ ids: ["note"] })).concepts).toHaveLength(1);

      // End-to-end 8x scaling checks across full Obsidian and Notion importFrom paths:
      // linear scales <= 8x, quadratic scales up to 64x. Each sample imports into a fresh desk
      // (created and closed outside the timed region) so provenance never turns runs into updates
      // or no-ops. Subtracting a minimal-note baseline removes fixed per-import overhead.
      const runFreshImport = async (
        label: string,
        source: "obsidian" | "notion",
        dir: string,
      ): Promise<number> => {
        const desk = await createTestDesk();
        try {
          const timing = await measureAsyncTiming(() =>
            importFrom(desk.changes, "human:test", { source, path: dir }),
          );
          expect(timing.result.created, `${label} expected 1 created concept`).toBe(1);
          expect(timing.result.updated, `${label} expected 0 updated concepts`).toBe(0);
          expect(timing.result.unchanged, `${label} expected 0 unchanged concepts`).toBe(0);
          return timing.elapsedMs;
        } finally {
          await desk.changes.close();
          await desk.storage.close();
        }
      };

      const assertLinearSourceScaling = async (
        source: "obsidian" | "notion",
        baseDir: string,
        cases: readonly { label: string; smallDir: string; largeDir: string }[],
        rounds = 5,
      ): Promise<void> => {
        const baseSamples: number[] = [];
        const smallSamplesByCase = cases.map(() => [] as number[]);
        const largeSamplesByCase = cases.map(() => [] as number[]);

        const items = [
          { kind: "base" as const, idx: -1, dir: baseDir, label: `${source} baseline` },
          ...cases.flatMap((c, idx) => [
            { kind: "small" as const, idx, dir: c.smallDir, label: `${c.label} (1x)` },
            { kind: "large" as const, idx, dir: c.largeDir, label: `${c.label} (8x)` },
          ]),
        ];

        for (let r = 0; r < rounds; r++) {
          const ordered = r % 2 === 0 ? items : [...items].reverse();
          for (const item of ordered) {
            const elapsedMs = await runFreshImport(item.label, source, item.dir);
            if (item.kind === "base") {
              baseSamples.push(elapsedMs);
            } else if (item.kind === "small") {
              smallSamplesByCase[item.idx]?.push(elapsedMs);
            } else {
              largeSamplesByCase[item.idx]?.push(elapsedMs);
            }
          }
        }

        const baseMin = Math.min(...baseSamples);

        for (let idx = 0; idx < cases.length; idx++) {
          const c = cases[idx];
          if (c === undefined) continue;
          const smallSamples = smallSamplesByCase[idx] ?? [];
          const largeSamples = largeSamplesByCase[idx] ?? [];
          const smallMed = median(smallSamples);
          const largeMed = median(largeSamples);
          const deltaSmall = Math.max(smallMed - baseMin, 3);
          const deltaLarge = Math.max(largeMed - baseMin, 0);
          const incrementalRatio = deltaLarge / deltaSmall;

          expect(
            incrementalRatio,
            `${c.label} 8x importFrom incremental scaling ratio ${incrementalRatio.toFixed(2)}x (expected < 18x; baseMin=${baseMin.toFixed(1)}ms, smallMed=${smallMed.toFixed(1)}ms, largeMed=${largeMed.toFixed(1)}ms; small=[${smallSamples.map((v) => v.toFixed(1)).join(", ")}], large=[${largeSamples.map((v) => v.toFixed(1)).join(", ")}])`,
          ).toBeLessThan(18);
        }
      };

      const openASmall = "<a   ".repeat(2_000); // ~10 KB
      const openALarge = "<a   ".repeat(16_000); // ~80 KB (8x)
      const scriptSmall = "<script>x\n".repeat(10_000); // ~100 KB
      const scriptLarge = "<script>x\n".repeat(80_000); // ~800 KB (8x)

      const obsBaseDir = await makeDir("Note.md", "Baseline note.\n");
      const notionBaseDir = await makeDir(
        "Note 0123456789abcdef0123456789abcdef.md",
        "# Note\n\nBaseline note.\n",
      );

      await assertLinearSourceScaling("obsidian", obsBaseDir, [
        {
          label: "obsidian unclosed <a",
          smallDir: await makeDir("Note.md", openASmall),
          largeDir: await makeDir("Note.md", openALarge),
        },
        {
          label: "obsidian unclosed <script>",
          smallDir: await makeDir("Note.md", scriptSmall),
          largeDir: await makeDir("Note.md", scriptLarge),
        },
      ]);
      await assertLinearSourceScaling("notion", notionBaseDir, [
        {
          label: "notion unclosed <a",
          smallDir: await makeDir(
            "Note 0123456789abcdef0123456789abcdef.md",
            `# Note\n\n${openASmall}`,
          ),
          largeDir: await makeDir(
            "Note 0123456789abcdef0123456789abcdef.md",
            `# Note\n\n${openALarge}`,
          ),
        },
        {
          label: "notion unclosed <script>",
          smallDir: await makeDir(
            "Note 0123456789abcdef0123456789abcdef.md",
            `# Note\n\n${scriptSmall}`,
          ),
          largeDir: await makeDir(
            "Note 0123456789abcdef0123456789abcdef.md",
            `# Note\n\n${scriptLarge}`,
          ),
        },
      ]);
    }, 30_000);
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
