import { describe, expect, it } from "vitest";
import {
  countActiveKnowledgeFacets,
  EMPTY_KNOWLEDGE_FILTERS,
  effectiveKnowledgeSort,
  isKnowledgeFilterActive,
  MAX_KNOWLEDGE_SEARCH_LENGTH,
  needsUrlNormalization,
  normalizeSectionFilter,
  parseKnowledgeFilterState,
  serializeKnowledgeFilterSearch,
  splitSectionPath,
} from "./knowledge-filters.js";

describe("knowledge-filters URL parse/serialize", () => {
  it("parses canonical query parameters cleanly", () => {
    const parsed = parseKnowledgeFilterState(
      "?q=pricing&section=company/sales&type=ADR&status=draft&sort=title",
    );
    expect(parsed).toEqual({
      q: "pricing",
      section: "company/sales",
      type: "ADR",
      status: "draft",
      sort: "title",
    });
  });

  it("supports legacy ?under= alias and prioritizes ?section= when both are present", () => {
    expect(parseKnowledgeFilterState("?under=company/")).toEqual({
      q: "",
      section: "company",
      type: "",
      status: null,
      sort: null,
    });
    expect(parseKnowledgeFilterState("?under=legacy&section=preferred/sub/")).toEqual({
      q: "",
      section: "preferred/sub",
      type: "",
      status: null,
      sort: null,
    });
    expect(
      needsUrlNormalization("?under=company", parseKnowledgeFilterState("?under=company")),
    ).toBe(true);
    expect(
      serializeKnowledgeFilterSearch("?under=company", {
        ...EMPTY_KNOWLEDGE_FILTERS,
        section: "company",
      }),
    ).toBe("?section=company");
  });

  it("ignores unknown status and sort values while preserving unknown section and type", () => {
    const parsed = parseKnowledgeFilterState(
      "?section=nonexistent/path&type=CustomOKF&status=bogus&sort=weird",
    );
    expect(parsed).toEqual({
      q: "",
      section: "nonexistent/path",
      type: "CustomOKF",
      status: null,
      sort: null,
    });
    expect(
      serializeKnowledgeFilterSearch(
        "?section=nonexistent/path&type=CustomOKF&status=bogus&sort=weird",
        parsed,
      ),
    ).toBe("?section=nonexistent%2Fpath&type=CustomOKF");
  });

  it("preserves ?sort=updated only when it is the sole active trigger (Browse all concepts)", () => {
    const browseAll = parseKnowledgeFilterState("?sort=updated");
    expect(browseAll.sort).toBe("updated");
    expect(isKnowledgeFilterActive(browseAll)).toBe(true);
    expect(countActiveKnowledgeFacets(browseAll)).toBe(0);
    expect(serializeKnowledgeFilterSearch("", browseAll)).toBe("?sort=updated");

    // When another filter is active without q, sort=updated is default and omitted
    const withSection = parseKnowledgeFilterState("?section=company&sort=updated");
    expect(withSection.sort).toBeNull();
    expect(
      serializeKnowledgeFilterSearch("", {
        ...EMPTY_KNOWLEDGE_FILTERS,
        section: "company",
        sort: "updated",
      }),
    ).toBe("?section=company");

    // With q, sort=relevance is default and omitted; sort=updated is non-default and kept
    expect(parseKnowledgeFilterState("?q=pricing&sort=relevance").sort).toBeNull();
    expect(
      serializeKnowledgeFilterSearch("", {
        ...EMPTY_KNOWLEDGE_FILTERS,
        q: "pricing",
        sort: "relevance",
      }),
    ).toBe("?q=pricing");
    expect(
      serializeKnowledgeFilterSearch("", {
        ...EMPTY_KNOWLEDGE_FILTERS,
        q: "pricing",
        sort: "updated",
      }),
    ).toBe("?q=pricing&sort=updated");

    // Without q, sort=relevance is invalid and dropped
    expect(parseKnowledgeFilterState("?sort=relevance").sort).toBeNull();
  });

  it("normalizes readOnly status=draft|archived|published to null and omits status from URL", () => {
    for (const rawStatus of ["draft", "archived", "published"]) {
      const search = `?q=pricing&status=${rawStatus}`;
      const parsed = parseKnowledgeFilterState(search, { readOnly: true });
      expect(parsed.status).toBeNull();
      expect(needsUrlNormalization(search, parsed, { readOnly: true })).toBe(true);
      expect(serializeKnowledgeFilterSearch(search, parsed, { readOnly: true })).toBe("?q=pricing");
    }
    expect(
      countActiveKnowledgeFacets(
        { section: "company", type: "ADR", status: "draft" },
        { readOnly: true },
      ),
    ).toBe(2);
  });

  it("preserves unrelated query parameters and caps search query length", () => {
    const longQ = "a".repeat(MAX_KNOWLEDGE_SEARCH_LENGTH + 50);
    const parsed = parseKnowledgeFilterState(`?as=human:alice&theme=dark&q=${longQ}`);
    expect(parsed.q).toHaveLength(MAX_KNOWLEDGE_SEARCH_LENGTH);
    const serialized = serializeKnowledgeFilterSearch("?as=human:alice&theme=dark", {
      ...EMPTY_KNOWLEDGE_FILTERS,
      section: "company",
    });
    expect(serialized).toBe("?as=human%3Aalice&theme=dark&section=company");
  });

  it("computes effective sort, active state, and section display parts", () => {
    expect(effectiveKnowledgeSort(EMPTY_KNOWLEDGE_FILTERS)).toBe("updated");
    expect(effectiveKnowledgeSort({ ...EMPTY_KNOWLEDGE_FILTERS, q: "pricing" })).toBe("relevance");
    expect(
      effectiveKnowledgeSort({ ...EMPTY_KNOWLEDGE_FILTERS, q: "pricing", sort: "reads" }),
    ).toBe("reads");
    expect(effectiveKnowledgeSort({ ...EMPTY_KNOWLEDGE_FILTERS, sort: "relevance" })).toBe(
      "updated",
    );

    expect(isKnowledgeFilterActive(EMPTY_KNOWLEDGE_FILTERS)).toBe(false);
    expect(isKnowledgeFilterActive(EMPTY_KNOWLEDGE_FILTERS, { rawSearchInput: "p" })).toBe(true);
    expect(normalizeSectionFilter("/projects/foo/bar/")).toBe("projects/foo/bar");

    expect(splitSectionPath("company")).toEqual({
      parent: "",
      leaf: "company/",
      full: "company/",
    });
    expect(splitSectionPath("projects/hbh-czyszczenie-danych/architektura")).toEqual({
      parent: "projects/hbh-czyszczenie-danych/",
      leaf: "architektura/",
      full: "projects/hbh-czyszczenie-danych/architektura/",
    });
  });
});
