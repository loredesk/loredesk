import type { ConceptSort, ConceptStatus, SearchSort } from "./types.js";

export const MAX_KNOWLEDGE_SEARCH_LENGTH = 200;
export const KNOWLEDGE_SEARCH_DEBOUNCE_MS = 280;
export const KNOWLEDGE_PAGE_SIZE = 25;

export type KnowledgeSort = SearchSort;

const VALID_STATUSES: ReadonlySet<string> = new Set<ConceptStatus>([
  "published",
  "draft",
  "archived",
]);

const VALID_CONCEPT_SORTS: ReadonlySet<string> = new Set<ConceptSort>([
  "updated",
  "title",
  "reads",
]);

const VALID_SEARCH_SORTS: ReadonlySet<string> = new Set<SearchSort>([
  "relevance",
  "updated",
  "title",
  "reads",
]);

export interface KnowledgeFilterState {
  q: string;
  section: string;
  type: string;
  status: ConceptStatus | null;
  sort: KnowledgeSort | null;
}

export const EMPTY_KNOWLEDGE_FILTERS: KnowledgeFilterState = {
  q: "",
  section: "",
  type: "",
  status: null,
  sort: null,
};

export function normalizeSectionFilter(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

function extractQueryString(searchOrHref: string): string {
  const withoutHash = searchOrHref.split("#")[0] ?? "";
  const qIndex = withoutHash.indexOf("?");
  if (qIndex >= 0) return withoutHash.slice(qIndex + 1);
  if (withoutHash.startsWith("/") || withoutHash.includes("://")) return "";
  return withoutHash;
}

export function parseKnowledgeFilterState(
  search: string,
  options: { readOnly?: boolean } = {},
): KnowledgeFilterState {
  const params = new URLSearchParams(extractQueryString(search));
  const rawQ = params.get("q")?.trim() ?? "";
  const q = rawQ.slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);

  // `section` takes precedence over legacy `under`.
  const rawSection = params.get("section")?.trim() || params.get("under")?.trim() || "";
  const section = normalizeSectionFilter(rawSection);

  const type = params.get("type")?.trim() ?? "";

  const rawStatus = params.get("status")?.trim() ?? "";
  const status: ConceptStatus | null = options.readOnly
    ? null
    : VALID_STATUSES.has(rawStatus)
      ? (rawStatus as ConceptStatus)
      : null;

  const rawSort = params.get("sort")?.trim() ?? "";
  let sort: KnowledgeSort | null = null;
  if (q !== "") {
    if (VALID_SEARCH_SORTS.has(rawSort) && rawSort !== "relevance") {
      sort = rawSort as KnowledgeSort;
    }
  } else {
    const hasFacet = section !== "" || type !== "" || status !== null;
    if (rawSort === "title" || rawSort === "reads") {
      sort = rawSort;
    } else if (rawSort === "updated" && !hasFacet) {
      // Preserve explicit `?sort=updated` when it is the sole reason the full list is open ("Browse all concepts").
      sort = "updated";
    }
  }

  return { q, section, type, status, sort };
}

/**
 * Serializes knowledge filters into a query string (including leading `?`, or `""` when empty),
 * preserving any unrelated query parameters and rewriting legacy `under` to `section`.
 */
export function serializeKnowledgeFilterSearch(
  currentSearch: string,
  filters: KnowledgeFilterState,
  options: { readOnly?: boolean } = {},
): string {
  const currentParams = new URLSearchParams(extractQueryString(currentSearch));
  const managed = new Set(["q", "section", "under", "type", "status", "sort"]);
  const nextParams = new URLSearchParams();

  // Preserve unrelated query params (e.g. `as`, `theme`, host params).
  for (const [key, value] of currentParams.entries()) {
    if (!managed.has(key)) {
      nextParams.append(key, value);
    }
  }

  const q = filters.q.trim().slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);
  const section = normalizeSectionFilter(filters.section);
  const type = filters.type.trim();
  const status: ConceptStatus | null = options.readOnly
    ? null
    : filters.status !== null && VALID_STATUSES.has(filters.status)
      ? filters.status
      : null;

  if (q !== "") nextParams.set("q", q);
  if (section !== "") nextParams.set("section", section);
  if (type !== "") nextParams.set("type", type);
  if (status !== null) nextParams.set("status", status);

  if (filters.sort !== null) {
    if (q !== "") {
      if (VALID_SEARCH_SORTS.has(filters.sort) && filters.sort !== "relevance") {
        nextParams.set("sort", filters.sort);
      }
    } else {
      const hasFacet = section !== "" || type !== "" || status !== null;
      if (filters.sort === "title" || filters.sort === "reads") {
        nextParams.set("sort", filters.sort);
      } else if (filters.sort === "updated" && !hasFacet) {
        nextParams.set("sort", "updated");
      }
    }
  }

  const qs = nextParams.toString();
  return qs ? `?${qs}` : "";
}

export function effectiveKnowledgeSort(filters: KnowledgeFilterState): KnowledgeSort {
  if (filters.q.trim() !== "") {
    return filters.sort && VALID_SEARCH_SORTS.has(filters.sort) ? filters.sort : "relevance";
  }
  return filters.sort && VALID_CONCEPT_SORTS.has(filters.sort) ? filters.sort : "updated";
}

export function countActiveKnowledgeFacets(
  filters: Pick<KnowledgeFilterState, "section" | "type" | "status">,
  options: { readOnly?: boolean } = {},
): number {
  let count = 0;
  if (normalizeSectionFilter(filters.section) !== "") count += 1;
  if (filters.type.trim() !== "") count += 1;
  if (!options.readOnly && filters.status !== null) count += 1;
  return count;
}

export function isKnowledgeFilterActive(
  filters: KnowledgeFilterState,
  options: { readOnly?: boolean; rawSearchInput?: string } = {},
): boolean {
  const queryText = options.rawSearchInput !== undefined ? options.rawSearchInput : filters.q;
  if (queryText.trim() !== "") return true;
  if (countActiveKnowledgeFacets(filters, options) > 0) return true;
  return filters.sort !== null;
}

export function needsUrlNormalization(
  currentSearch: string,
  filters: KnowledgeFilterState,
  options: { readOnly?: boolean } = {},
): boolean {
  const params = new URLSearchParams(extractQueryString(currentSearch));
  if (params.has("under")) return true;
  const canonical = serializeKnowledgeFilterSearch(currentSearch, filters, options);
  const currentQs = extractQueryString(currentSearch);
  const normalizedCurrent = currentQs ? `?${currentQs}` : "";
  return canonical !== normalizedCurrent;
}

export function splitSectionPath(path: string): { parent: string; leaf: string; full: string } {
  const clean = normalizeSectionFilter(path);
  const lastSlash = clean.lastIndexOf("/");
  if (lastSlash === -1) {
    return { parent: "", leaf: `${clean}/`, full: `${clean}/` };
  }
  return {
    parent: `${clean.slice(0, lastSlash + 1)}`,
    leaf: `${clean.slice(lastSlash + 1)}/`,
    full: `${clean}/`,
  };
}
