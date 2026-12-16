import { describe, expect, it } from "vitest";
import {
  extractLinks,
  extractPublicLinks,
  resolveDraftLinkTarget,
  resolveLinkTarget,
} from "./links.js";

describe("resolveLinkTarget", () => {
  it.each([
    ["../a/b.md", "x/y/z", "x/a/b"],
    ["./c.md", "x/y", "x/c"],
    ["c.md", "x/y", "x/c"],
    ["../../c.md", "x/y/z", "c"],
    ["/company/pricing.md", "deep/down/here", "company/pricing"],
    ["./c.md#section", "x/y", "x/c"],
    ["./c.md?x=1", "x/y", "x/c"],
    ["../company/pricing", "customers/acme", "company/pricing"],
    ["./C.MD", "x/y", undefined],
    ["../../../up.md", "x/y", undefined],
    ["https://example.com/a.md", "x", undefined],
    ["mailto:a@b.c", "x", undefined],
    ["//cdn.example.com/a.md", "x", undefined],
    ["#anchor", "x", undefined],
    ["./image.png", "x", undefined],
    ["./Foo Bar.md", "x", undefined],
    ["./caf%C3%A9.md", "x", undefined],
    ["./my%2Dnote.md", "x/y", "x/my-note"],
  ])("%s from %s -> %s", (url, from, expected) => {
    expect(resolveLinkTarget(url, from)).toBe(expected);
  });
});

describe("extractLinks", () => {
  it("keeps anchor text as label and ignores titles", () => {
    const body =
      'The quote is in [ACME quote](../customers/acme/quote-2026-12.md "Quote").\n' +
      "Our [discount *policy*](../company/pricing.md#caps) caps discounts.";
    expect(extractLinks(body, "tasks/t-abcdef")).toEqual([
      { dst: "customers/acme/quote-2026-12", label: "ACME quote" },
      { dst: "company/pricing", label: "discount policy" },
    ]);
  });

  it("ignores external links and links in code", () => {
    const body = [
      "See [site](https://example.com) and <https://example.com/x.md>.",
      "Inline `[not](./a.md)` code.",
      "```md",
      "[fenced](./b.md)",
      "```",
      "    [indented](./c.md)",
      "",
      "Real [one](./d.md).",
    ].join("\n");
    expect(extractLinks(body, "x/y")).toEqual([{ dst: "x/d", label: "one" }]);
  });

  it("resolves reference links and dedupes by target and label", () => {
    const body = "[A][ref], [A][ref], [B](./t.md), [B](./t.md)\n\n[ref]: ../t.md";
    expect(extractLinks(body, "x/y/z")).toEqual([
      { dst: "x/t", label: "A" },
      { dst: "x/y/t", label: "B" },
    ]);
  });

  it("keeps broken links and empty labels", () => {
    expect(extractLinks("[](./missing.md) ![pic](./p.md)", "a")).toEqual([
      { dst: "missing", label: "" },
    ]);
  });

  it("handles empty and non-ASCII bodies", () => {
    expect(extractLinks("", "a")).toEqual([]);
    expect(extractLinks("Zażółć [gęślą jaźń](./polski.md)", "pl/a")).toEqual([
      { dst: "pl/polski", label: "gęślą jaźń" },
    ]);
  });
});

describe("resolveDraftLinkTarget and extractPublicLinks", () => {
  const drafts = new Set(["secret/draftonly", "secret/plan", "secret/my-plan"]);
  const publics = new Set(["knowledge/alpha", "knowledge/pricing", "company/pricing"]);
  const ctx = {
    isDraft: (id: string) => drafts.has(id),
    isPublic: (id: string) => publics.has(id),
  };

  it.each([
    // Standard relative, folder-relative fallback, and absolute concept paths
    ["../secret/draftonly.md", "knowledge/alpha", "secret/draftonly"],
    ["secret/draftonly.md", "knowledge/alpha", "secret/draftonly"],
    ["secret/draftonly", "knowledge/alpha", "secret/draftonly"],
    ["/secret/draftonly", "knowledge/alpha", "secret/draftonly"],
    // Absolute UI/API routes, percent-encoding, query/fragment, /history & /diff
    ["/concepts/secret/plan", "knowledge/alpha", "secret/plan"],
    ["/concepts/secret/plan?as_of=c-1#top", "knowledge/alpha", "secret/plan"],
    ["/concepts/secret%2Fplan", "knowledge/alpha", "secret/plan"],
    ["/concepts/secret%2Fmy%2Dplan?edit=1", "knowledge/alpha", "secret/my-plan"],
    ["/api/v1/concepts/secret/plan", "knowledge/alpha", "secret/plan"],
    ["/api/v1/concepts/secret%2Fplan?as_of=c-2#top", "docs/variants", "secret/plan"],
    ["/concepts/secret/plan/history", "knowledge/alpha", "secret/plan"],
    ["/api/v1/concepts/secret/plan/diff?from=1&to=2", "docs/variants", "secret/plan"],
    // Relative UI/API routes from root-level doc
    ["./concepts/secret/plan", "readme", "secret/plan"],
    ["./api/v1/concepts/secret/plan", "readme", "secret/plan"],
    ["concepts/secret/plan", "readme", "secret/plan"],
    ["api/v1/concepts/secret/plan", "readme", "secret/plan"],
    ["./concepts/secret%2Fmy%2Dplan/history#top", "readme", "secret/my-plan"],
    ["../concepts/secret/plan", "readme", undefined],
    ["../api/v1/concepts/secret/plan", "readme", undefined],
    // Relative UI/API routes from docs/ (depth 1)
    ["../api/v1/concepts/secret/plan", "docs/variants", "secret/plan"],
    ["../concepts/secret/plan", "docs/variants", "secret/plan"],
    ["../api/v1/concepts/secret%2Fplan?as_of=c-1#sec", "docs/variants", "secret/plan"],
    ["../api/v1/concepts/secret/plan/history", "docs/variants", "secret/plan"],
    ["../concepts/secret/plan/diff?from=1&to=2", "docs/variants", "secret/plan"],
    ["concepts/secret/plan", "docs/variants", "secret/plan"],
    ["api/v1/concepts/secret/plan", "docs/variants", "secret/plan"],
    ["./concepts/secret/plan", "docs/variants", undefined],
    ["./api/v1/concepts/secret/plan", "docs/variants", undefined],
    // Relative UI/API routes from a/b/ (depth 2)
    ["../../api/v1/concepts/secret/plan", "a/b/doc", "secret/plan"],
    ["../../concepts/secret/plan", "a/b/doc", "secret/plan"],
    ["../../api/v1/concepts/secret%2Fmy%2Dplan/diff?from=1&to=2#x", "a/b/doc", "secret/my-plan"],
    ["concepts/secret/plan", "a/b/doc", "secret/plan"],
    ["api/v1/concepts/secret/plan", "a/b/doc", "secret/plan"],
    ["api/v1/concepts/secret/plan/history", "a/b/doc", "secret/plan"],
    ["../concepts/secret/plan", "a/b/doc", undefined],
    ["../api/v1/concepts/secret/plan", "a/b/doc", undefined],
    ["./concepts/secret/plan", "a/b/doc", undefined],
    // Negative cases: sibling-relative non-matches, public targets, external URLs, anchors
    ["./secret/draftonly.md", "knowledge/alpha", undefined],
    ["knowledge/pricing.md", "knowledge/alpha", undefined],
    ["/concepts/knowledge/pricing", "knowledge/alpha", undefined],
    ["/api/v1/concepts/knowledge/pricing", "docs/variants", undefined],
    ["/api/v1/concepts/knowledge/pricing/history", "docs/variants", undefined],
    ["../api/v1/concepts/knowledge/pricing", "docs/variants", undefined],
    ["../concepts/knowledge/pricing", "docs/variants", undefined],
    ["./concepts/knowledge/pricing", "readme", undefined],
    ["api/v1/concepts/knowledge/pricing", "a/b/doc", undefined],
    ["https://example.com/concepts/secret/plan", "knowledge/alpha", undefined],
    ["https://example.com/api/v1/concepts/secret/plan", "docs/variants", undefined],
    ["//cdn.example.com/secret/plan", "knowledge/alpha", undefined],
    ["#secret/plan", "knowledge/alpha", undefined],
  ])("resolveDraftLinkTarget(%s, %s) -> %s", (url, from, expected) => {
    expect(resolveDraftLinkTarget(url, from, ctx)).toBe(expected);
  });

  it("handles real concept ids starting with concepts/ without misclassifying public targets or rewriting non-drafts", () => {
    const customCtx = {
      isDraft: (id: string) => id === "secret/plan" || id === "concepts/knowledge/pricing",
      isPublic: (id: string) =>
        id === "knowledge/pricing" || id === "concepts/secret/plan" || id === "concepts/other/doc",
    };

    // Unstripped public concept `concepts/secret/plan` wins over stripped draft `secret/plan`
    expect(resolveDraftLinkTarget("/concepts/secret/plan", "docs/variants", customCtx)).toBe(
      undefined,
    );
    expect(resolveDraftLinkTarget("../concepts/secret/plan", "docs/variants", customCtx)).toBe(
      undefined,
    );
    // API route still points to draft `secret/plan` because `api/v1/concepts/secret/plan` is not public
    expect(
      resolveDraftLinkTarget("../api/v1/concepts/secret/plan", "docs/variants", customCtx),
    ).toBe("secret/plan");

    // Unstripped draft concept `concepts/knowledge/pricing` is caught directly
    expect(resolveDraftLinkTarget("/concepts/knowledge/pricing", "docs/variants", customCtx)).toBe(
      "concepts/knowledge/pricing",
    );
    expect(
      resolveDraftLinkTarget("../concepts/knowledge/pricing", "docs/variants", customCtx),
    ).toBe("concepts/knowledge/pricing");

    // Public concept starting with `concepts/` is not treated as a draft and keeps its id verbatim
    expect(resolveDraftLinkTarget("../concepts/other/doc", "docs/variants", customCtx)).toBe(
      undefined,
    );
    expect(
      extractPublicLinks(
        "[doc](../concepts/other/doc) [pub](../concepts/secret/plan) [draft](../api/v1/concepts/secret/plan)",
        "docs/variants",
        customCtx,
      ),
    ).toEqual([
      { dst: "concepts/other/doc", label: "doc" },
      { dst: "concepts/secret/plan", label: "pub" },
    ]);
  });

  it("drops draft targets (including root fallback and relative/absolute UI & API routes) while keeping non-draft resolved ids unchanged", () => {
    const body =
      "Links to [secret](secret/draftonly.md), [ui](/concepts/secret/plan?as_of=c-1), " +
      "[relapi](../api/v1/concepts/secret/plan), [relui](../concepts/secret/plan), " +
      "[bareapi](api/v1/concepts/secret/plan), [pricing](knowledge/pricing.md), " +
      "[pub ui](/concepts/knowledge/pricing), and [pub relapi](../api/v1/concepts/knowledge/pricing).";
    expect(extractPublicLinks(body, "knowledge/alpha", ctx)).toEqual([
      { dst: "knowledge/knowledge/pricing", label: "pricing" },
      { dst: "concepts/knowledge/pricing", label: "pub ui" },
      { dst: "api/v1/concepts/knowledge/pricing", label: "pub relapi" },
    ]);
    // Standard extractLinks (token/local mode) is unchanged
    expect(extractLinks(body, "knowledge/alpha")).toEqual([
      { dst: "knowledge/secret/draftonly", label: "secret" },
      { dst: "concepts/secret/plan", label: "ui" },
      { dst: "api/v1/concepts/secret/plan", label: "relapi" },
      { dst: "concepts/secret/plan", label: "relui" },
      { dst: "knowledge/api/v1/concepts/secret/plan", label: "bareapi" },
      { dst: "knowledge/knowledge/pricing", label: "pricing" },
      { dst: "concepts/knowledge/pricing", label: "pub ui" },
      { dst: "api/v1/concepts/knowledge/pricing", label: "pub relapi" },
    ]);
  });
});
