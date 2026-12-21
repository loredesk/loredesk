import { describe, expect, it } from "vitest";
import {
  buildSplitDisplayItems,
  buildSplitRows,
  classifyActor,
  collapseUnchangedContext,
  parseUnifiedPatch,
} from "./lib/diff.js";
import { conceptHref, parseRoute } from "./lib/router.js";

describe("classifyActor", () => {
  it("classifies agent:*, sleep, human:*, and system actors", () => {
    expect(classifyActor("agent:coder")).toBe("agent");
    expect(classifyActor("agent:planner")).toBe("agent");
    expect(classifyActor("sleep")).toBe("agent");
    expect(classifyActor("SLEEP")).toBe("agent");
    expect(classifyActor("human:patryk")).toBe("human");
    expect(classifyActor("human:local")).toBe("human");
    expect(classifyActor("system")).toBe("system");
    expect(classifyActor("")).toBe("system");
    expect(classifyActor(undefined)).toBe("system");
  });
});

describe("parseUnifiedPatch", () => {
  it("returns empty array for empty or identical patches", () => {
    expect(parseUnifiedPatch("")).toEqual([]);
  });

  it("tracks oldLine and newLine accurately across additions, deletions, and hunks", () => {
    const patch = [
      "Index: architecture/vault",
      "===================================================================",
      "--- architecture/vault@3",
      "+++ architecture/vault@4",
      "@@ -11,4 +11,5 @@",
      " ## Key Storage Backend",
      "-Master keys are stored exclusively in macOS Keychain.",
      "-Linux hosts must export manually.",
      "+Master keys use OS Keychain when available,",
      "+with 0600 keyfile fallback on Linux.",
      "+Spec reference URL.",
      " Keep this line",
      "@@ -33,2 +34,3 @@",
      " ## API Exposure",
      "-GET returns plaintext.",
      "+Vault endpoints are write-only.",
      "+Only masked suffixes are returned.",
      "",
    ].join("\n");

    const parsed = parseUnifiedPatch(patch);
    expect(parsed).toEqual([
      { oldLine: 11, newLine: 11, kind: "context", text: "## Key Storage Backend" },
      {
        oldLine: 12,
        newLine: null,
        kind: "del",
        text: "Master keys are stored exclusively in macOS Keychain.",
      },
      { oldLine: 13, newLine: null, kind: "del", text: "Linux hosts must export manually." },
      {
        oldLine: null,
        newLine: 12,
        kind: "add",
        text: "Master keys use OS Keychain when available,",
      },
      { oldLine: null, newLine: 13, kind: "add", text: "with 0600 keyfile fallback on Linux." },
      { oldLine: null, newLine: 14, kind: "add", text: "Spec reference URL." },
      { oldLine: 14, newLine: 15, kind: "context", text: "Keep this line" },
      { oldLine: 33, newLine: 34, kind: "context", text: "## API Exposure" },
      { oldLine: 34, newLine: null, kind: "del", text: "GET returns plaintext." },
      { oldLine: null, newLine: 35, kind: "add", text: "Vault endpoints are write-only." },
      { oldLine: null, newLine: 36, kind: "add", text: "Only masked suffixes are returned." },
    ]);
  });
});

describe("collapseUnchangedContext", () => {
  it("keeps unchanged runs of 4 or fewer lines expanded", () => {
    const lines = [
      { oldLine: 1, newLine: null, kind: "del" as const, text: "old" },
      { oldLine: 2, newLine: 1, kind: "context" as const, text: "c1" },
      { oldLine: 3, newLine: 2, kind: "context" as const, text: "c2" },
      { oldLine: 4, newLine: 3, kind: "context" as const, text: "c3" },
      { oldLine: 5, newLine: 4, kind: "context" as const, text: "c4" },
      { oldLine: null, newLine: 5, kind: "add" as const, text: "new" },
    ];
    const items = collapseUnchangedContext(lines);
    expect(items.every((item) => item.type === "line")).toBe(true);
    expect(items).toHaveLength(6);
  });

  it("collapses unchanged runs longer than 4 lines while keeping 2 context lines around edits", () => {
    const lines = [
      { oldLine: 1, newLine: null, kind: "del" as const, text: "old" },
      ...Array.from({ length: 8 }, (_, idx) => ({
        oldLine: idx + 2,
        newLine: idx + 1,
        kind: "context" as const,
        text: `ctx-${idx + 1}`,
      })),
      { oldLine: null, newLine: 9, kind: "add" as const, text: "new" },
    ];

    const items = collapseUnchangedContext(lines);
    expect(
      items.map((i) => (i.type === "collapsed" ? `collapsed:${i.count}` : i.line.text)),
    ).toEqual(["old", "ctx-1", "ctx-2", "collapsed:4", "ctx-7", "ctx-8", "new"]);
    const collapsed = items.find((i) => i.type === "collapsed");
    expect(collapsed?.type === "collapsed" ? collapsed.lines.map((l) => l.text) : []).toEqual([
      "ctx-3",
      "ctx-4",
      "ctx-5",
      "ctx-6",
    ]);
  });

  it("collapses leading and trailing context runs longer than 4 lines", () => {
    const leading = Array.from({ length: 5 }, (_, idx) => ({
      oldLine: idx + 1,
      newLine: idx + 1,
      kind: "context" as const,
      text: `lead-${idx + 1}`,
    }));
    const trailing = Array.from({ length: 5 }, (_, idx) => ({
      oldLine: idx + 7,
      newLine: idx + 7,
      kind: "context" as const,
      text: `trail-${idx + 1}`,
    }));
    const items = collapseUnchangedContext([
      ...leading,
      { oldLine: null, newLine: 6, kind: "add", text: "inserted" },
      ...trailing,
    ]);
    expect(
      items.map((i) => (i.type === "collapsed" ? `collapsed:${i.count}` : i.line.text)),
    ).toEqual(["collapsed:3", "lead-4", "lead-5", "inserted", "trail-1", "trail-2", "collapsed:3"]);
  });
});

describe("buildSplitRows & buildSplitDisplayItems", () => {
  it("pairs contiguous deletions and additions side-by-side and pads uneven blocks with null", () => {
    const parsed = parseUnifiedPatch(
      [
        "@@ -1,4 +1,5 @@",
        " header",
        "-del 1",
        "-del 2",
        "+add 1",
        "+add 2",
        "+add 3",
        " footer",
      ].join("\n"),
    );

    const rows = buildSplitRows(parsed);
    expect(rows).toEqual([
      {
        left: { oldLine: 1, newLine: 1, kind: "context", text: "header" },
        right: { oldLine: 1, newLine: 1, kind: "context", text: "header" },
      },
      {
        left: { oldLine: 2, newLine: null, kind: "del", text: "del 1" },
        right: { oldLine: null, newLine: 2, kind: "add", text: "add 1" },
      },
      {
        left: { oldLine: 3, newLine: null, kind: "del", text: "del 2" },
        right: { oldLine: null, newLine: 3, kind: "add", text: "add 2" },
      },
      {
        left: null,
        right: { oldLine: null, newLine: 4, kind: "add", text: "add 3" },
      },
      {
        left: { oldLine: 4, newLine: 5, kind: "context", text: "footer" },
        right: { oldLine: 4, newLine: 5, kind: "context", text: "footer" },
      },
    ]);
  });

  it("preserves collapsed context blocks when converting to split display items", () => {
    const lines = [
      { oldLine: 1, newLine: null, kind: "del" as const, text: "before" },
      { oldLine: null, newLine: 1, kind: "add" as const, text: "after" },
      ...Array.from({ length: 6 }, (_, idx) => ({
        oldLine: idx + 2,
        newLine: idx + 2,
        kind: "context" as const,
        text: `line-${idx + 1}`,
      })),
    ];
    const collapsed = collapseUnchangedContext(lines);
    const splitItems = buildSplitDisplayItems(collapsed);
    expect(splitItems.some((item) => item.type === "collapsed")).toBe(true);
    expect(splitItems[0]).toEqual({
      type: "pair",
      left: { oldLine: 1, newLine: null, kind: "del", text: "before" },
      right: { oldLine: null, newLine: 1, kind: "add", text: "after" },
    });
  });
});

describe("concept history routing (parseRoute & conceptHref)", () => {
  it("parses /concepts/:id?tab=history&from=3&to=4 and preserves ?edit=1 and ?as_of=...", () => {
    expect(parseRoute("/concepts/architecture/local-vault", "?tab=history&from=3&to=4")).toEqual({
      page: "concept",
      id: "architecture/local-vault",
      edit: false,
      tab: "history",
      from: 3,
      to: 4,
    });

    expect(parseRoute("/concepts/company/pricing", "?edit=1")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: true,
    });

    expect(parseRoute("/concepts/company/pricing", "?as_of=c-42")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: false,
      asOf: "c-42",
    });

    // Ignores invalid tab or non-positive from/to values
    expect(parseRoute("/concepts/company/pricing", "?tab=bogus&from=0&to=-2")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: false,
    });
  });

  it("builds deep-link hrefs with conceptHref", () => {
    expect(conceptHref("architecture/local-vault", { tab: "history", from: 3, to: 4 })).toBe(
      "/concepts/architecture/local-vault?tab=history&from=3&to=4",
    );
    expect(conceptHref("company/pricing", { edit: true })).toBe("/concepts/company/pricing?edit=1");
    expect(conceptHref("company/pricing")).toBe("/concepts/company/pricing");
  });
});
