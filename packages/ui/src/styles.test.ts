import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const stylesCss = readFileSync(resolve(here, "styles.css"), "utf8");

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("styles.css design invariants & dark mode palette", () => {
  it("enforces flat design with zero non-none box-shadow declarations", () => {
    const clean = stripCssComments(stylesCss);
    const boxShadowDecls = [...clean.matchAll(/box-shadow\s*:\s*([^;]+);/gi)].map((m) =>
      (m[1] ?? "").trim().toLowerCase(),
    );
    const nonNone = boxShadowDecls.filter((value) => value !== "none");
    expect(nonNone).toEqual([]);

    const modeTabActive = clean.match(/\.mode-tab\.active\s*\{([^}]*)\}/);
    expect(modeTabActive).not.toBeNull();
    expect(modeTabActive?.[1]).toContain("border: 1px solid var(--border-control)");
    expect(modeTabActive?.[1]).toContain("box-shadow: none");
  });

  it("defines the redesigned dark mode palette tokens and light mode helper borders", () => {
    const clean = stripCssComments(stylesCss);
    const rootBlock = clean.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
    const darkBlock = clean.match(/\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";

    // Light mode helper variables added without altering existing light tokens
    expect(rootBlock).toContain("--bg-page: #faf9f7;");
    expect(rootBlock).toContain("--bg-surface: #ffffff;");
    expect(rootBlock).toContain("--status-urgent-border: #eadfd9;");
    expect(rootBlock).toContain("--status-high-border: #e9e2d4;");
    expect(rootBlock).toContain("--status-review-border: #e1e0ee;");
    expect(rootBlock).toContain("--status-story-border: #dfe3ea;");
    expect(rootBlock).toContain("--status-epic-border: #e3e0ea;");
    expect(rootBlock).toContain("--roadmap-today-line: var(--accent);");
    expect(rootBlock).toContain("--graph-link-cross: #e6e6eb;");

    // Dark mode core surfaces, translucent borders, text ladder, status & graph tokens
    expect(darkBlock).toContain("--bg-page: #111113;");
    expect(darkBlock).toContain("--bg-sidebar: #0d0d10;");
    expect(darkBlock).toContain("--bg-surface: #16161a;");
    expect(darkBlock).toContain("--bg-subtle: #1b1b20;");
    expect(darkBlock).toContain("--bg-hover: #1e1e24;");
    expect(darkBlock).toContain("--bg-active: #26262d;");
    expect(darkBlock).toContain("--bg-selected: rgba(110, 106, 222, 0.16);");
    expect(darkBlock).toContain("--border-soft: rgba(255, 255, 255, 0.05);");
    expect(darkBlock).toContain("--border: rgba(255, 255, 255, 0.08);");
    expect(darkBlock).toContain("--border-control: rgba(255, 255, 255, 0.12);");
    expect(darkBlock).toContain("--border-selected: rgba(110, 106, 222, 0.42);");
    expect(darkBlock).toContain("--text: #ededef;");
    expect(darkBlock).toContain("--text-muted: #8b8b94;");
    expect(darkBlock).toContain("--accent: #6e6ade;");
    expect(darkBlock).toContain("--accent-text: #b7b4f5;");
    expect(darkBlock).toContain("--status-urgent-text: #f0a89a;");
    expect(darkBlock).toContain("--status-waiting-text: #e0b872;");
    expect(darkBlock).toContain("--status-epic-border: rgba(255, 255, 255, 0.08);");
    expect(darkBlock).toContain("--status-story-border: rgba(255, 255, 255, 0.08);");
    expect(darkBlock).toContain("--roadmap-today-line: rgba(124, 124, 245, 0.55);");
    expect(darkBlock).toContain("--graph-folder-1: #818cf8;");
    expect(darkBlock).toContain("--graph-folder-6: #eab354;");
    expect(darkBlock).toContain("--graph-link: #2e3142;");
    expect(darkBlock).toContain("--graph-link-cross: #212330;");
    expect(darkBlock).toContain("--graph-link-highlight: #818cf8;");
  });

  it("enforces zero CSS gradients and defines OKF diff & actor attribution tokens", () => {
    const clean = stripCssComments(stylesCss);
    expect(clean).not.toMatch(/\b(?:linear|radial|conic)-gradient\s*\(/i);

    const rootBlock = clean.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
    const darkBlock = clean.match(/\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";

    // Light mode diff gutter & actor attribution tokens (Issue #191)
    expect(rootBlock).toContain("--diff-add-gutter: #e6f0ea;");
    expect(rootBlock).toContain("--diff-del-gutter: #f6e8e6;");
    expect(rootBlock).toContain("--agent-bg: #f4f4f8;");
    expect(rootBlock).toContain("--agent-ink: #4a48b8;");
    expect(rootBlock).toContain("--agent-border: #e1e0ee;");
    expect(rootBlock).toContain("--human-bg: #f4f6f4;");
    expect(rootBlock).toContain("--human-ink: #1f6b45;");
    expect(rootBlock).toContain("--human-border: #d9e6dd;");

    // Dark mode diff & actor attribution tokens (Issue #191)
    expect(darkBlock).toContain("--diff-add-bg: rgba(16, 185, 129, 0.12);");
    expect(darkBlock).toContain("--diff-add-gutter: rgba(74, 180, 128, 0.14);");
    expect(darkBlock).toContain("--diff-add-ink: #6ee7b7;");
    expect(darkBlock).toContain("--diff-del-bg: rgba(244, 63, 94, 0.12);");
    expect(darkBlock).toContain("--diff-del-gutter: rgba(244, 114, 102, 0.14);");
    expect(darkBlock).toContain("--diff-del-ink: #fda4af;");
    expect(darkBlock).toContain("--agent-bg: rgba(255, 255, 255, 0.04);");
    expect(darkBlock).toContain("--agent-ink: #b7b4f5;");
    expect(darkBlock).toContain("--agent-border: rgba(255, 255, 255, 0.08);");
    expect(darkBlock).toContain("--human-bg: rgba(255, 255, 255, 0.04);");
    expect(darkBlock).toContain("--human-ink: #86d3ab;");
    expect(darkBlock).toContain("--human-border: rgba(255, 255, 255, 0.08);");
  });

  it("styles .oss-cloud-banner as a flat responsive card with zero box-shadow and zero gradients", () => {
    const clean = stripCssComments(stylesCss);
    const bannerBlock = clean.match(/\.oss-cloud-banner\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(bannerBlock).toContain("background: var(--bg-surface);");
    expect(bannerBlock).toContain("border: 1px solid var(--border);");
    expect(bannerBlock).toContain("border-radius: 8px;");
    expect(bannerBlock).toContain("padding: 10px 12px;");
    expect(bannerBlock).toContain("min-width: 0;");
    expect(bannerBlock).not.toMatch(/box-shadow/i);
    expect(bannerBlock).not.toMatch(/gradient\s*\(/i);

    const dismissBlock = clean.match(/\.oss-cloud-banner-dismiss\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(dismissBlock).toContain("width: 28px;");
    expect(dismissBlock).toContain("height: 28px;");

    const linkBlock = clean.match(/\.oss-cloud-banner-link\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(linkBlock).toContain("display: inline-flex;");
    expect(linkBlock).toContain("align-items: center;");
    expect(linkBlock).toContain("min-height: 32px;");

    const bodyBlock = clean.match(/\.oss-cloud-banner-body\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(bodyBlock).toContain("overflow-wrap: anywhere;");

    // Mobile drawer breakpoint (<=860px) uses 44px touch targets
    const mobileIdx = clean.indexOf("@media (max-width: 860px)");
    expect(mobileIdx).toBeGreaterThan(-1);
    const mobileBlock = clean.slice(mobileIdx, mobileIdx + 3500);
    expect(mobileBlock).toContain(".oss-cloud-banner-dismiss");
    expect(mobileBlock).toContain("width: 44px;");
    expect(mobileBlock).toContain("height: 44px;");
    expect(mobileBlock).toContain(".oss-cloud-banner-link");
    expect(mobileBlock).toContain("min-height: 44px;");
  });

  it("enforces R2 My tasks UX/UI invariants (flat collapsible comments, full-width split-pane, independent scroll, flat Activity)", () => {
    const clean = stripCssComments(stylesCss);

    // 1. Flat collapsible comments: zero box-shadow, zero gradients, zero colored left borders
    const commentsBlock = clean.match(/\.inbox-comments\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(commentsBlock).toContain("border-top: 1px solid var(--border);");
    expect(commentsBlock).toContain("margin: 2px -18px 0;");
    expect(commentsBlock).toContain("padding: 0 18px;");

    const toggleBlock = clean.match(/\.inbox-comments-toggle\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(toggleBlock).toContain("min-height: 40px;");
    expect(toggleBlock).toContain("background: transparent;");
    expect(toggleBlock).toContain("border: 0;");

    const threadItemBlock = clean.match(/\.inbox-thread-item\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(threadItemBlock).toContain("padding: 12px 0;");
    expect(threadItemBlock).toContain("border-top: 1px solid var(--border-soft);");
    expect(threadItemBlock).toContain("border-left: 0;");
    expect(threadItemBlock).toContain("background: transparent;");
    expect(threadItemBlock).not.toMatch(/border-left\s*:\s*[2-9]px/i);

    const commentBodyBlock = clean.match(/\.inbox-comment-body\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(commentBodyBlock).toContain("font-size: 14px;");
    expect(commentBodyBlock).toContain("line-height: 1.55;");

    const commentCodeBlock =
      clean.match(
        /\.inbox-comment-body\s+\.markdown\s+:not\(pre\)\s*>\s*code\s*\{([^}]*)\}/,
      )?.[1] ?? "";
    expect(commentCodeBlock).toContain("background: var(--bg-subtle);");
    expect(commentCodeBlock).toContain("border: none;");
    expect(commentCodeBlock).toContain("overflow-wrap: anywhere;");
    expect(commentCodeBlock).toContain("word-break: break-word;");

    // 2. Full-width split-pane on desktop (>= 1280px clamp, 1080-1279px 340px, < 1080px single column)
    const workspaceBlock = clean.match(/\.inbox-workspace\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(workspaceBlock).toContain(
      "grid-template-columns: minmax(0, 1fr) clamp(360px, 30vw, 480px);",
    );

    const streamInnerBlock = clean.match(/\.inbox-stream-inner\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(streamInnerBlock).toContain("max-width: 860px;");
    expect(streamInnerBlock).toContain("margin: 0 auto;");

    const railBlock = clean.match(/\.inbox-context-rail\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(railBlock).toContain("border-left: 1px solid var(--border);");
    expect(railBlock).toContain("background: var(--bg-sidebar);");

    // 3. Flat Activity items (no boxes, no colored left borders)
    const activityItemBlock = clean.match(/\.inbox-rail-activity-item\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(activityItemBlock).toContain("background: transparent;");
    expect(activityItemBlock).toContain("border: 0;");
    expect(activityItemBlock).toContain("border-bottom: 1px solid var(--border-soft);");
    expect(activityItemBlock).toContain("padding: 10px 0;");
    expect(activityItemBlock).not.toMatch(/border-left\s*:\s*[2-9]px/i);

    // 4. Independent desktop scroll (>= 1080px) + mobile touch targets (<= 860px)
    const desktopMediaIdx = clean.indexOf("@media (min-width: 1080px)");
    expect(desktopMediaIdx).toBeGreaterThan(-1);
    const desktopSlice = clean.slice(desktopMediaIdx, desktopMediaIdx + 1600);
    expect(desktopSlice).toContain(".inbox-stream-pane");
    expect(desktopSlice).toContain(".inbox-context-rail");
    expect(desktopSlice).toContain("overflow-y: auto;");
    expect(desktopSlice).toContain("overscroll-behavior: contain;");
    expect(desktopSlice).toContain("position: static;");

    expect(clean).toContain("@media (min-width: 1080px) and (max-width: 1279px)");
    expect(clean).toContain("@media (max-width: 1079px)");

    const inboxMobileMediaIdx = clean.indexOf(
      "@media (max-width: 860px)",
      clean.indexOf("@media (max-width: 1079px)"),
    );
    expect(inboxMobileMediaIdx).toBeGreaterThan(-1);
    const inboxMobileIdx = clean.indexOf(".inbox-comments-toggle", inboxMobileMediaIdx);
    expect(inboxMobileIdx).toBeGreaterThan(-1);
    expect(clean.slice(inboxMobileIdx, inboxMobileIdx + 80)).toContain("min-height: 44px;");
  });

  it("styles .md-table-wrap and .markdown table with flat theme tokens and tabular numbers", () => {
    const clean = stripCssComments(stylesCss);

    const wrapBlock = clean.match(/\.md-table-wrap\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(wrapBlock).toContain("overflow-x: auto;");
    expect(wrapBlock).toContain("max-width: 100%;");
    expect(wrapBlock).toContain("margin:");

    const tableBlock = clean.match(/\.markdown\s+table\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(tableBlock).toContain("border-collapse: collapse;");
    expect(tableBlock).toContain("border: 1px solid var(--border);");

    const theadBlock = clean.match(/\.markdown\s+thead\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(theadBlock).toContain("background: var(--bg-subtle);");

    const cellBlock = clean.match(/\.markdown\s+th,\s*\.markdown\s+td\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(cellBlock).toContain("border: 1px solid var(--border);");
    expect(cellBlock).toContain("font-variant-numeric: tabular-nums;");
  });

  it("wraps long unbroken tokens cleanly in task cards, detail headings, and concept/project cards without horizontal overflow", () => {
    const clean = stripCssComments(stylesCss);

    const ruleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matches = [...clean.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "g"))];
      return matches.map((m) => m[1] ?? "").join("\n");
    };

    // Task list & task cards (left column of My tasks split view + inbox cards)
    expect(ruleBody(".tasks-page")).toContain("min-width: 0;");
    expect(ruleBody(".tasks-list-col")).toContain("min-width: 0;");

    const taskCard = ruleBody(".task-card");
    expect(taskCard).toContain("min-width: 0;");

    const taskCardTitle = ruleBody(".task-card-title");
    expect(taskCardTitle).toContain("overflow-wrap: anywhere;");
    expect(taskCardTitle).toContain("min-width: 0;");
    expect(taskCardTitle).not.toMatch(/word-break\s*:\s*break-all/i);

    const taskCardMeta = ruleBody(".task-card-meta");
    expect(taskCardMeta).toContain("overflow-wrap: anywhere;");
    expect(taskCardMeta).toContain("min-width: 0;");

    const inboxCardTitle = ruleBody(".inbox-card-title");
    expect(inboxCardTitle).toContain("overflow-wrap: anywhere;");
    expect(inboxCardTitle).toContain("min-width: 0;");

    // Task detail headings (split right pane + standalone concept/task page + history + page title)
    for (const headingSelector of [
      ".task-detail-title",
      ".concept-title",
      ".okf-history-title",
      ".page-title",
    ]) {
      const decls = ruleBody(headingSelector);
      expect(decls, `${headingSelector} should enforce overflow-wrap: anywhere`).toContain(
        "overflow-wrap: anywhere;",
      );
      expect(decls, `${headingSelector} should enforce min-width: 0`).toContain("min-width: 0;");
      expect(decls).not.toMatch(/word-break\s*:\s*break-all/i);
    }

    // Concept & project cards/rows and flex/grid containers
    for (const cardSelector of [".card", ".section-card", ".list-item"]) {
      const decls = ruleBody(cardSelector);
      expect(decls, `${cardSelector} should enforce overflow-wrap: anywhere`).toContain(
        "overflow-wrap: anywhere;",
      );
      expect(decls, `${cardSelector} should enforce min-width: 0`).toContain("min-width: 0;");
    }

    for (const containerSelector of [
      ".page-body-flush",
      ".row",
      ".space-between",
      ".stack",
      ".project-tree-card",
      ".tree-row",
      ".concept-reading-measure",
    ]) {
      expect(
        ruleBody(containerSelector),
        `${containerSelector} should enforce min-width: 0`,
      ).toContain("min-width: 0;");
    }

    expect(ruleBody(".home-grid")).toContain(
      "grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);",
    );

    // Project tree row title preserves intentional desktop ellipsis truncation with min-width: 0
    const treeTaskTitle = ruleBody(".tree-task-title");
    expect(treeTaskTitle).toContain("min-width: 0;");
    expect(treeTaskTitle).toContain("white-space: nowrap;");
    expect(treeTaskTitle).toContain("overflow: hidden;");
    expect(treeTaskTitle).toContain("text-overflow: ellipsis;");
  });

  it("gives ConceptPage a fluid reading container for wide tables and code blocks while keeping prose readable and mobile scroll-safe", () => {
    const clean = stripCssComments(stylesCss);

    const pageWrapBlock = clean.match(/\.concept-page-wrap\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(pageWrapBlock).toContain(
      "grid-template-columns: minmax(0, 1fr) clamp(280px, 23vw, 332px);",
    );
    expect(pageWrapBlock).toContain("min-width: 0;");

    const mainColBlock = clean.match(/\.concept-main-col\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(mainColBlock).toContain("min-width: 0;");
    expect(mainColBlock).toContain("padding: 32px clamp(20px, 2.5vw, 40px) 64px;");

    const measureBlock = clean.match(/\.concept-reading-measure\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(measureBlock).toContain("width: 100%;");
    expect(measureBlock).toContain("max-width: 100%;");
    expect(measureBlock).toContain("min-width: 0;");
    expect(measureBlock).not.toContain("max-width: 640px");

    const proseMeasureMatch = clean.match(
      /\.concept-reading-measure\s+:where\(\s*\.concept-description,\s*\.markdown\s*>\s*p,\s*\.markdown\s*>\s*ul,\s*\.markdown\s*>\s*ol,\s*\.markdown\s*>\s*blockquote\s*\)\s*\{([^}]*)\}/,
    );
    expect(proseMeasureMatch).not.toBeNull();
    expect(proseMeasureMatch?.[1]).toContain("max-width: 78ch;");

    // Safety net for narrow viewports: table wrapper keeps overflow-x: auto and <=1080px grid stays minmax(0, 1fr)
    const tableWrapBlock = clean.match(/\.md-table-wrap\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(tableWrapBlock).toContain("overflow-x: auto;");
    expect(tableWrapBlock).toContain("max-width: 100%;");

    const tabletMediaIdx = clean.indexOf("@media (max-width: 1080px)");
    expect(tabletMediaIdx).toBeGreaterThan(-1);
    const tabletSlice = clean.slice(tabletMediaIdx, tabletMediaIdx + 500);
    expect(tabletSlice).toContain(".concept-page-wrap");
    expect(tabletSlice).toContain("grid-template-columns: minmax(0, 1fr);");
  });

  it("applies single rounded focus ring on Knowledge/Tasks search wrapper and removes inner input outline", () => {
    const clean = stripCssComments(stylesCss);

    const rootBlock = clean.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
    const darkBlock = clean.match(/\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rootBlock).toContain(
      "--focus-ring: color-mix(in srgb, var(--accent) 28%, transparent);",
    );
    expect(darkBlock).toContain(
      "--focus-ring: color-mix(in srgb, var(--accent) 40%, transparent);",
    );

    // Old :focus-within rule removed in favor of :has(> .tasks-search-input:focus)
    expect(clean).not.toMatch(/\.tasks-search:focus-within\s*\{/);

    const wrapperFocus =
      clean.match(/\.tasks-search:has\(>\s*\.tasks-search-input:focus\)\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(wrapperFocus).toContain("border-color: var(--accent);");
    expect(wrapperFocus).toContain("border-radius: var(--r-md);");
    expect(wrapperFocus).toContain("outline: 2px solid var(--focus-ring);");
    expect(wrapperFocus).toContain("outline-offset: 0;");

    const innerInputFocus =
      clean.match(
        /\.tasks-search\s*>\s*input\.tasks-search-input:focus,\s*\.tasks-search\s*>\s*input\.tasks-search-input:focus-visible\s*\{([^}]*)\}/,
      )?.[1] ?? "";
    expect(innerInputFocus).toContain("border: none;");
    expect(innerInputFocus).toContain("border-radius: inherit;");
    expect(innerInputFocus).toContain("outline: none;");

    // Zero non-none box-shadow and zero gradients across the full stylesheet
    const nonNoneShadows = [...clean.matchAll(/box-shadow\s*:\s*([^;]+);/gi)]
      .map((m) => (m[1] ?? "").trim().toLowerCase())
      .filter((v) => v !== "none");
    expect(nonNoneShadows).toEqual([]);
    expect(clean).not.toMatch(/\b(?:linear|radial|conic)-gradient\s*\(/i);
  });
});
