import type { TargetedEvent } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { IconCheck, IconClose, IconMoon, IconSearch } from "../components/Icons.js";
import { Link } from "../components/Link.js";
import { OnboardingChecklist } from "../components/OnboardingChecklist.js";
import { TopBar } from "../components/TopBar.js";
import { TurningPages } from "../components/TurningPages.js";
import { type ApiClient, formatApiError } from "../lib/api.js";
import {
  formatChangeLabel,
  formatConceptTypeLabel,
  formatKnowledgePreview,
  formatRelativeTimeLong,
  shortPriorityLabel,
  shortTaskId,
} from "../lib/format.js";
import { isExternalHostChrome } from "../lib/host-chrome.js";
import {
  countActiveKnowledgeFacets,
  EMPTY_KNOWLEDGE_FILTERS,
  effectiveKnowledgeSort,
  isKnowledgeFilterActive,
  KNOWLEDGE_PAGE_SIZE,
  KNOWLEDGE_SEARCH_DEBOUNCE_MS,
  type KnowledgeFilterState,
  type KnowledgeSort,
  MAX_KNOWLEDGE_SEARCH_LENGTH,
  needsUrlNormalization,
  normalizeSectionFilter,
  parseKnowledgeFilterState,
  serializeKnowledgeFilterSearch,
  splitSectionPath,
} from "../lib/knowledge-filters.js";
import {
  readOnboardingDismissed,
  resolveOnboardingViewState,
  writeOnboardingDismissed,
} from "../lib/onboarding.js";
import { conceptHref, navigateTo, parseRoute, sleepHref, tasksHref } from "../lib/router.js";
import type {
  ConceptListItem,
  ConceptSort,
  ConceptStatus,
  OrientOutput,
  SearchHit,
} from "../lib/types.js";

export interface HomePageProps {
  api: ApiClient;
  deskName?: string;
  initialQuery: string;
  initialFolder: string;
  readOnly?: boolean;
  pendingClosuresCount?: number;
  onOrientLoaded?: (orient: OrientOutput) => void;
}

interface UnifiedConceptResult {
  id: string;
  type: string;
  title?: string;
  description?: string;
  snippet?: string;
  status: ConceptStatus;
  version: number;
  updated_at: string;
}

const CONCEPT_SLUG_RE = /^[a-z0-9][a-z0-9-_]*(?:\/[a-z0-9][a-z0-9-_]*)+$/;

function actorPillClass(actorId: string): string {
  if (actorId.startsWith("agent:")) return "actor-pill actor-pill-agent";
  if (actorId.startsWith("human:")) return "actor-pill actor-pill-human";
  return "actor-pill actor-pill-system";
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function resolveInitialFilters(
  initialQuery: string,
  initialFolder: string,
  readOnly: boolean,
): KnowledgeFilterState {
  const fromUrl = parseKnowledgeFilterState(window.location.search, { readOnly });
  const q = fromUrl.q || initialQuery.trim().slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);
  const section = fromUrl.section || normalizeSectionFilter(initialFolder);
  return { ...fromUrl, q, section };
}

function syncUrlWithFilters(filters: KnowledgeFilterState, readOnly: boolean): void {
  const nextSearch = serializeKnowledgeFilterSearch(window.location.search, filters, { readOnly });
  const currentSearch = window.location.search;
  if (nextSearch === currentSearch) return;
  const target = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  window.history.replaceState(window.history.state ?? null, "", target);
}

function mapConceptToResult(item: ConceptListItem): UnifiedConceptResult {
  const out: UnifiedConceptResult = {
    id: item.id,
    type: item.type,
    status: item.status,
    version: item.version,
    updated_at: item.updated_at,
  };
  if (item.title !== undefined) out.title = item.title;
  if (item.description !== undefined) out.description = item.description;
  return out;
}

function mapSearchHitToResult(hit: SearchHit): UnifiedConceptResult {
  const out: UnifiedConceptResult = {
    id: hit.id,
    type: hit.type,
    status: hit.status ?? "published",
    version: hit.version ?? 1,
    updated_at: hit.updated_at ?? "",
  };
  if (hit.title !== undefined) out.title = hit.title;
  if (hit.description !== undefined) out.description = hit.description;
  if (hit.snippet !== "") out.snippet = hit.snippet;
  return out;
}

function mergeResultsById(
  prev: readonly UnifiedConceptResult[],
  incoming: readonly UnifiedConceptResult[],
): UnifiedConceptResult[] {
  const seen = new Set(prev.map((item) => item.id));
  const merged = [...prev];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function buildRequestSignature(filters: KnowledgeFilterState, readOnly: boolean): string {
  const sort = effectiveKnowledgeSort(filters);
  return JSON.stringify({
    q: filters.q,
    section: filters.section,
    type: filters.type,
    status: readOnly ? null : filters.status,
    sort,
    readOnly,
  });
}

export function HomePage({
  api,
  deskName = "Loredesk",
  initialQuery,
  initialFolder,
  readOnly = false,
  pendingClosuresCount = 0,
  onOrientLoaded,
}: HomePageProps) {
  const [orient, setOrient] = useState<OrientOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() =>
    readOnboardingDismissed(),
  );

  const [filters, setFilters] = useState<KnowledgeFilterState>(() =>
    resolveInitialFilters(initialQuery, initialFolder, readOnly),
  );
  const [searchInput, setSearchInput] = useState<string>(
    () => resolveInitialFilters(initialQuery, initialFolder, readOnly).q,
  );
  const [searchFocused, setSearchFocused] = useState(false);
  const [isDebouncing, setIsDebouncing] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [showAllSections, setShowAllSections] = useState(false);
  const [sectionsExpandedInActive, setSectionsExpandedInActive] = useState(false);
  const [retryCounter, setRetryCounter] = useState(0);

  const [results, setResults] = useState<UnifiedConceptResult[] | null>(null);
  const [resultsTotal, setResultsTotal] = useState<number | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingResults, setLoadingResults] = useState(false);
  const [resultsError, setResultsError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [showNewConcept, setShowNewConcept] = useState(false);
  const [newId, setNewId] = useState("");
  const [newType, setNewType] = useState("Concept");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newStatus, setNewStatus] = useState<"published" | "draft">("published");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const resultsHeadingRef = useRef<HTMLElement>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const activeRequestKeyRef = useRef<string | null>(null);
  const loadedRequestKeyRef = useRef<string | null>(null);
  const pendingFocusResultsRef = useRef(false);
  const prevActiveRef = useRef<boolean>(false);

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setIsDebouncing(false);
  }, []);

  const abortInFlightRequests = useCallback(() => {
    generationRef.current += 1;
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
      fetchAbortRef.current = null;
    }
    if (loadMoreAbortRef.current) {
      loadMoreAbortRef.current.abort();
      loadMoreAbortRef.current = null;
    }
    activeRequestKeyRef.current = null;
    setLoadingResults(false);
    setLoadingMore(false);
  }, []);

  // Normalize legacy `?under=`, invalid status/sort, or readOnly status on initial load.
  useEffect(() => {
    const parsed = parseKnowledgeFilterState(window.location.search, { readOnly });
    if (needsUrlNormalization(window.location.search, parsed, { readOnly })) {
      syncUrlWithFilters(parsed, readOnly);
    }
  }, [readOnly]);

  // Restore full filter state on browser back/forward or navigation events (`popstate`).
  useEffect(() => {
    const onPopState = () => {
      cancelDebounce();
      abortInFlightRequests();
      loadedRequestKeyRef.current = null;
      // Navigating to another page must not rewrite that page's query parameters.
      if (parseRoute(window.location.pathname, window.location.search).page !== "home") return;
      const parsed = parseKnowledgeFilterState(window.location.search, { readOnly });
      if (needsUrlNormalization(window.location.search, parsed, { readOnly })) {
        syncUrlWithFilters(parsed, readOnly);
      }
      setFilters(parsed);
      setSearchInput(parsed.q);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [cancelDebounce, abortInFlightRequests, readOnly]);

  // Cleanup timers and pending requests on unmount.
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      fetchAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, []);

  // Load orient snapshot (with concept_types & archived_sections).
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .orient({ include_types: true })
      .then((data) => {
        if (!active) return;
        setOrient(data);
        onOrientLoaded?.(data);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(formatApiError(err, { includeCode: true }));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, onOrientLoaded]);

  const externalHostChrome = isExternalHostChrome();
  const liveOnboardingActive =
    !readOnly && !externalHostChrome && !onboardingDismissed && Boolean(orient?.getting_started);

  useEffect(() => {
    if (!liveOnboardingActive) return;
    let active = true;
    let inFlight = false;

    const refresh = () => {
      if (!active || inFlight) return;
      inFlight = true;
      api
        .orient({ include_types: true })
        .then((data) => {
          if (!active) return;
          setOrient(data);
          onOrientLoaded?.(data);
        })
        .catch(() => {
          // Ignore transient background refresh errors while waiting for CLI setup
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const unsubscribe = api.subscribeEvents({
      onEvent: refresh,
    });
    const timer = setInterval(refresh, 4000);
    const onFocus = () => refresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refresh();
      }
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      active = false;
      unsubscribe();
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [api, liveOnboardingActive, onOrientLoaded]);

  const onboardingState = resolveOnboardingViewState(orient, {
    readOnly,
    dismissed: onboardingDismissed,
  });

  const handleDismissOnboarding = () => {
    setOnboardingDismissed(true);
    writeOnboardingDismissed(true);
  };

  // Active mode starts on the very first typed character so layout does not jump after debounce.
  const isCommittedActive = isKnowledgeFilterActive(filters, { readOnly });
  const isActive = isKnowledgeFilterActive(filters, { readOnly, rawSearchInput: searchInput });

  // Auto-collapse Sections whenever entering or leaving active mode; manual expand lasts while active.
  useEffect(() => {
    if (prevActiveRef.current !== isActive) {
      prevActiveRef.current = isActive;
      setSectionsExpandedInActive(false);
    }
  }, [isActive]);

  // Focus results heading without scrolling when clicking a section tile collapsed and hid the tile.
  useEffect(() => {
    if (pendingFocusResultsRef.current && isActive) {
      pendingFocusResultsRef.current = false;
      const el = resultsHeadingRef.current;
      if (el && typeof el.focus === "function") {
        el.focus({ preventScroll: true });
      }
    }
  }, [isActive, filters.section]);

  const commitFilters = useCallback(
    (next: KnowledgeFilterState) => {
      const normalized: KnowledgeFilterState = {
        q: next.q.trim().slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH),
        section: normalizeSectionFilter(next.section),
        type: next.type.trim(),
        status: readOnly ? null : next.status,
        sort: next.sort,
      };
      // Drop `relevance` sort if query became empty; keep explicit `sort=updated` only when no other filter is active.
      if (normalized.q === "") {
        const hasFacet =
          normalized.section !== "" || normalized.type !== "" || normalized.status !== null;
        if (normalized.sort === "relevance") {
          normalized.sort = null;
        } else if (normalized.sort === "updated" && hasFacet) {
          normalized.sort = null;
        }
      } else if (normalized.sort === "relevance") {
        normalized.sort = null;
      }

      syncUrlWithFilters(normalized, readOnly);
      setFilters(normalized);
    },
    [readOnly],
  );

  // Fetch paginated concepts or search results whenever committed filters change in active mode.
  useEffect(() => {
    if (!isCommittedActive) {
      abortInFlightRequests();
      loadedRequestKeyRef.current = null;
      setResults(null);
      setResultsTotal(null);
      setNextOffset(null);
      setResultsError(null);
      setLoadMoreError(null);
      return;
    }

    const requestKey = buildRequestSignature(filters, readOnly);
    abortInFlightRequests();
    const gen = generationRef.current;
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    activeRequestKeyRef.current = requestKey;

    setLoadingResults(true);
    setResultsError(null);
    setLoadMoreError(null);
    setResultsTotal(null);
    setNextOffset(null);

    const sort = effectiveKnowledgeSort(filters);
    const run = async () => {
      try {
        if (filters.q !== "") {
          const res = await api.search(
            {
              query: filters.q,
              ...(filters.section !== "" ? { under: filters.section } : {}),
              ...(filters.type !== "" ? { type: filters.type } : {}),
              ...(!readOnly && filters.status !== null ? { status: filters.status } : {}),
              include_drafts: readOnly ? false : filters.status === null,
              sort,
              paginate: true,
              limit: KNOWLEDGE_PAGE_SIZE,
              offset: 0,
            },
            { signal: controller.signal },
          );
          if (gen !== generationRef.current || controller.signal.aborted) return;
          const mapped = res.hits.map(mapSearchHitToResult);
          setResults(mapped);
          setResultsTotal(typeof res.total === "number" ? res.total : mapped.length);
          setNextOffset(res.next_offset ?? null);
          loadedRequestKeyRef.current = requestKey;
        } else {
          const conceptSort: ConceptSort = sort === "relevance" ? "updated" : sort;
          const res = await api.listConcepts(
            {
              ...(filters.section !== "" ? { under: filters.section } : {}),
              ...(filters.type !== "" ? { type: filters.type } : {}),
              ...(!readOnly && filters.status !== null ? { status: filters.status } : {}),
              sort: conceptSort,
              paginate: true,
              limit: KNOWLEDGE_PAGE_SIZE,
              offset: 0,
            },
            { signal: controller.signal },
          );
          if (gen !== generationRef.current || controller.signal.aborted) return;
          const mapped = res.concepts.map(mapConceptToResult);
          setResults(mapped);
          setResultsTotal(typeof res.total === "number" ? res.total : mapped.length);
          setNextOffset(res.next_offset ?? null);
          loadedRequestKeyRef.current = requestKey;
        }
      } catch (err: unknown) {
        if (gen !== generationRef.current || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        setResults(null);
        setResultsTotal(null);
        setNextOffset(null);
        setResultsError(formatApiError(err, { includeCode: true }));
        loadedRequestKeyRef.current = null;
      } finally {
        if (gen === generationRef.current) {
          if (fetchAbortRef.current === controller) {
            fetchAbortRef.current = null;
          }
          if (activeRequestKeyRef.current === requestKey) {
            activeRequestKeyRef.current = null;
          }
          setLoadingResults(false);
        }
      }
    };

    void run();
  }, [api, filters, isCommittedActive, readOnly, retryCounter, abortInFlightRequests]);

  const handleLoadMore = async () => {
    if (loadingMore || loadingResults || nextOffset === null || !results) return;
    if (loadMoreAbortRef.current) {
      loadMoreAbortRef.current.abort();
    }
    const gen = generationRef.current;
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);

    const sort = effectiveKnowledgeSort(filters);
    const offset = results.length;
    try {
      if (filters.q !== "") {
        const res = await api.search(
          {
            query: filters.q,
            ...(filters.section !== "" ? { under: filters.section } : {}),
            ...(filters.type !== "" ? { type: filters.type } : {}),
            ...(!readOnly && filters.status !== null ? { status: filters.status } : {}),
            include_drafts: readOnly ? false : filters.status === null,
            sort,
            paginate: true,
            limit: KNOWLEDGE_PAGE_SIZE,
            offset,
          },
          { signal: controller.signal },
        );
        if (gen !== generationRef.current || controller.signal.aborted) return;
        const incoming = res.hits.map(mapSearchHitToResult);
        setResults((prev) => mergeResultsById(prev ?? [], incoming));
        if (typeof res.total === "number") setResultsTotal(res.total);
        setNextOffset(res.next_offset ?? null);
      } else {
        const conceptSort: ConceptSort = sort === "relevance" ? "updated" : sort;
        const res = await api.listConcepts(
          {
            ...(filters.section !== "" ? { under: filters.section } : {}),
            ...(filters.type !== "" ? { type: filters.type } : {}),
            ...(!readOnly && filters.status !== null ? { status: filters.status } : {}),
            sort: conceptSort,
            paginate: true,
            limit: KNOWLEDGE_PAGE_SIZE,
            offset,
          },
          { signal: controller.signal },
        );
        if (gen !== generationRef.current || controller.signal.aborted) return;
        const incoming = res.concepts.map(mapConceptToResult);
        setResults((prev) => mergeResultsById(prev ?? [], incoming));
        if (typeof res.total === "number") setResultsTotal(res.total);
        setNextOffset(res.next_offset ?? null);
      }
    } catch (err: unknown) {
      if (gen !== generationRef.current || controller.signal.aborted || isAbortError(err)) {
        return;
      }
      setLoadMoreError(formatApiError(err, { includeCode: true }));
    } finally {
      if (gen === generationRef.current) {
        if (loadMoreAbortRef.current === controller) {
          loadMoreAbortRef.current = null;
        }
        setLoadingMore(false);
      }
    }
  };

  const handleSearchInputChange = (rawValue: string) => {
    const capped = rawValue.slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);
    setSearchInput(capped);
    cancelDebounce();
    // Immediately invalidate any previous request (even during debounce).
    abortInFlightRequests();
    loadedRequestKeyRef.current = null;
    setResultsTotal(null);

    const trimmed = capped.trim();
    if (trimmed === filters.q) {
      // The text returned to the committed query: the in-flight request was just
      // invalidated above, so re-run it instead of leaving the counter at "–".
      if (isCommittedActive) {
        setRetryCounter((c) => c + 1);
      }
      return;
    }
    setIsDebouncing(true);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      setIsDebouncing(false);
      commitFilters({ ...filters, q: trimmed });
    }, KNOWLEDGE_SEARCH_DEBOUNCE_MS);
  };

  const submitSearchImmediately = () => {
    cancelDebounce();
    const trimmed = searchInput.trim().slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);
    const next: KnowledgeFilterState = { ...filters, q: trimmed };
    const nextKey = buildRequestSignature(next, readOnly);
    if (
      trimmed === filters.q &&
      (activeRequestKeyRef.current === nextKey || loadedRequestKeyRef.current === nextKey) &&
      resultsError === null
    ) {
      return;
    }
    if (trimmed === filters.q && resultsError !== null) {
      setRetryCounter((c) => c + 1);
      return;
    }
    commitFilters(next);
  };

  const handleSearchFormSubmit = (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    submitSearchImmediately();
  };

  const handleSearchKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      if (e.isComposing) return;
      e.preventDefault();
      submitSearchImmediately();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (searchInput !== "") {
        cancelDebounce();
        abortInFlightRequests();
        loadedRequestKeyRef.current = null;
        setSearchInput("");
        commitFilters({ ...filters, q: "" });
        searchInputRef.current?.focus();
      } else {
        (e.currentTarget as HTMLInputElement | null)?.blur();
      }
    }
  };

  const handleClearSearch = () => {
    cancelDebounce();
    abortInFlightRequests();
    loadedRequestKeyRef.current = null;
    setSearchInput("");
    commitFilters({ ...filters, q: "" });
    searchInputRef.current?.focus();
  };

  const handleFacetChange = (patch: Partial<KnowledgeFilterState>) => {
    cancelDebounce();
    const trimmedQ = searchInput.trim().slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);
    commitFilters({ ...filters, q: trimmedQ, ...patch });
  };

  const handleTileClick = (sectionPath: string) => {
    cancelDebounce();
    const trimmedQ = searchInput.trim().slice(0, MAX_KNOWLEDGE_SEARCH_LENGTH);
    const isDeselecting = filters.section === sectionPath;
    const nextSection = isDeselecting ? "" : sectionPath;
    // If clicking a tile enters active mode (collapsing Sections and hiding the tile),
    // move focus to the results heading without scrolling.
    if (!isDeselecting && !isActive) {
      pendingFocusResultsRef.current = true;
    }
    commitFilters({ ...filters, q: trimmedQ, section: nextSection });
  };

  const handleClearAll = () => {
    cancelDebounce();
    abortInFlightRequests();
    loadedRequestKeyRef.current = null;
    setSearchInput("");
    commitFilters(EMPTY_KNOWLEDGE_FILTERS);
    searchInputRef.current?.focus();
  };

  const handleBrowseAll = () => {
    cancelDebounce();
    commitFilters({ ...EMPTY_KNOWLEDGE_FILTERS, sort: "updated" });
  };

  const handleRetry = () => {
    setRetryCounter((c) => c + 1);
  };

  const handleCreateConcept = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    setCreateError(null);
    const id = newId.trim();
    if (!id) {
      setCreateError("Concept ID is required (e.g. company/pricing)");
      return;
    }
    setCreating(true);
    try {
      await api.writeConcept({
        id,
        type: newType.trim() || "Concept",
        ...(newTitle.trim() ? { title: newTitle.trim() } : {}),
        body: newBody,
        status: newStatus,
        log: `create ${id} from UI`,
      });
      navigateTo(conceptHref(id));
    } catch (err: unknown) {
      setCreateError(formatApiError(err, { includeCode: true }));
    } finally {
      setCreating(false);
    }
  };

  // Section select options: merge orient.sections + orient.archived_sections when status === "archived".
  const sectionSelectOptions = useMemo(() => {
    const byPath = new Map<string, { path: string; concepts?: number }>();
    for (const s of orient?.sections ?? []) {
      byPath.set(s.path, { path: s.path, concepts: s.concepts });
    }
    if (!readOnly && filters.status === "archived") {
      for (const s of orient?.archived_sections ?? []) {
        if (!byPath.has(s.path)) {
          byPath.set(s.path, { path: s.path, concepts: s.concepts });
        }
      }
    }
    if (filters.section !== "" && !byPath.has(filters.section)) {
      byPath.set(filters.section, { path: filters.section });
    }
    return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }, [orient, filters.status, filters.section, readOnly]);

  // Type select options: real types from desk, preserving original casing, plus unknown URL type.
  const typeSelectOptions = useMemo(() => {
    const list = [...(orient?.concept_types ?? [])];
    if (filters.type !== "" && !list.includes(filters.type)) {
      list.push(filters.type);
      list.sort(
        (a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0),
      );
    }
    return list;
  }, [orient, filters.type]);

  const typeSelectItems = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of typeSelectOptions) {
      const label = formatConceptTypeLabel(t);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return typeSelectOptions.map((t) => {
      const label = formatConceptTypeLabel(t);
      return {
        value: t,
        label: (counts.get(label) ?? 0) > 1 ? `${label} (${t})` : label,
      };
    });
  }, [typeSelectOptions]);

  const effectiveQuery = searchInput.trim();
  const hasQuery = effectiveQuery !== "";
  const effectiveSort = effectiveKnowledgeSort({ ...filters, q: effectiveQuery });
  const activeFacetCount = countActiveKnowledgeFacets(filters, { readOnly });
  const homeGridEmpty =
    orient !== null &&
    Array.isArray(orient.sections) &&
    orient.sections.length === 0 &&
    !filters.section;

  const isCountPending = loadingResults || isDebouncing;
  const filterCountLabel = useMemo(() => {
    if (!isActive) return "";
    if (isCountPending || resultsTotal === null) return "–";
    const loadedCount = results?.length ?? 0;
    const noun = resultNoun(resultsTotal);
    if (nextOffset !== null && loadedCount < resultsTotal) {
      return `Showing ${loadedCount} of ${resultsTotal} matching ${noun}`;
    }
    return `${resultsTotal} matching ${noun}`;
  }, [isActive, isCountPending, resultsTotal, results, nextOffset]);

  const filterBar = (
    // biome-ignore lint/a11y/useSemanticElements: explicit form[role="search"] per knowledge-fluid-search-filter spec
    <form
      role="search"
      class="tasks-filter-bar knowledge-filter-bar"
      data-testid="knowledge-filter-bar"
      onSubmit={handleSearchFormSubmit}
    >
      <div class="tasks-search">
        <span class="tasks-search-icon" aria-hidden="true">
          <IconSearch size={14} />
        </span>
        <input
          ref={searchInputRef}
          type="search"
          id="knowledge-search-input"
          data-testid="knowledge-search-input"
          // biome-ignore lint/a11y/noRedundantRoles: explicit searchbox role per knowledge-fluid-search-filter spec
          role="searchbox"
          class="tasks-search-input"
          aria-label="Search concepts by title, path, or content"
          placeholder="Search concepts by title, path, or content…"
          maxLength={MAX_KNOWLEDGE_SEARCH_LENGTH}
          autocomplete="off"
          value={searchInput}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          onInput={(e) => handleSearchInputChange(e.currentTarget.value)}
          onKeyDown={handleSearchKeyDown}
        />
        {searchInput === "" && !searchFocused && (
          <span class="kbd-hint tasks-search-kbd" aria-hidden="true">
            /
          </span>
        )}
        {searchInput !== "" && (
          <button
            type="button"
            class="tasks-search-clear"
            data-testid="knowledge-search-clear"
            aria-label="Clear search"
            onClick={handleClearSearch}
          >
            <IconClose size={13} />
          </button>
        )}
      </div>

      <button
        type="button"
        class={`tasks-filter-toggle${activeFacetCount > 0 ? " is-active" : ""}`}
        data-testid="knowledge-filter-toggle"
        aria-expanded={mobileFiltersOpen}
        aria-controls="knowledge-filter-panel"
        onClick={() => setMobileFiltersOpen((v) => !v)}
      >
        {activeFacetCount > 0 ? `Filters (${activeFacetCount})` : "Filters"}
      </button>

      <div
        id="knowledge-filter-panel"
        class={`tasks-filter-panel${mobileFiltersOpen ? " is-open" : ""}`}
        data-testid="knowledge-filter-panel"
      >
        <select
          id="knowledge-section-filter"
          data-testid="knowledge-section-filter"
          aria-label="Filter by section"
          title={filters.section ? `${filters.section}/` : "All sections"}
          class={`tasks-filter-select knowledge-section-select${filters.section !== "" ? " is-active" : ""}`}
          value={filters.section}
          onChange={(e) => handleFacetChange({ section: e.currentTarget.value })}
        >
          <option value="">All sections</option>
          {sectionSelectOptions.map((s) => (
            <option key={s.path} value={s.path}>
              {s.concepts !== undefined ? `${s.path}/ (${s.concepts})` : `${s.path}/`}
            </option>
          ))}
        </select>

        <select
          id="knowledge-type-filter"
          data-testid="knowledge-type-filter"
          aria-label="Filter by type"
          class={`tasks-filter-select${filters.type !== "" ? " is-active" : ""}`}
          value={filters.type}
          onChange={(e) => handleFacetChange({ type: e.currentTarget.value })}
        >
          <option value="">All types</option>
          {typeSelectItems.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          id="knowledge-status-filter"
          data-testid="knowledge-status-filter"
          aria-label="Filter by status"
          class={`tasks-filter-select${!readOnly && filters.status !== null ? " is-active" : ""}`}
          disabled={readOnly}
          value={readOnly ? "published" : (filters.status ?? "")}
          onChange={(e) => {
            if (readOnly) return;
            const val = e.currentTarget.value;
            handleFacetChange({ status: val === "" ? null : (val as ConceptStatus) });
          }}
        >
          {readOnly ? (
            <option value="published">Published</option>
          ) : (
            <>
              <option value="">All statuses</option>
              <option value="published">Published</option>
              <option value="draft">Draft</option>
              <option value="archived">Archived</option>
            </>
          )}
        </select>

        <select
          id="knowledge-sort-select"
          data-testid="knowledge-sort-select"
          aria-label="Sort concepts"
          class="tasks-filter-select"
          value={effectiveSort}
          onChange={(e) => {
            const val = e.currentTarget.value as KnowledgeSort;
            handleFacetChange({ sort: val });
          }}
        >
          {hasQuery && <option value="relevance">Most relevant</option>}
          <option value="updated">Recently updated</option>
          <option value="title">Title A–Z</option>
          <option value="reads">Most read</option>
        </select>
      </div>

      <div class="knowledge-filter-meta" data-testid="knowledge-filter-meta">
        {isActive ? (
          <span
            class="tasks-filter-count"
            data-testid="knowledge-filter-count"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {filterCountLabel}
          </span>
        ) : (
          <span class="knowledge-filter-hint">Browse or filter by section, type, or status</span>
        )}
        {isActive ? (
          <button
            type="button"
            class="btn tasks-filter-clear knowledge-filter-action"
            data-testid="knowledge-filter-clear"
            onClick={handleClearAll}
          >
            Clear filters
          </button>
        ) : (
          <button
            type="button"
            class="btn knowledge-browse-all knowledge-filter-action"
            data-testid="knowledge-browse-all"
            onClick={handleBrowseAll}
          >
            Browse all concepts
          </button>
        )}
      </div>
    </form>
  );

  const isSectionOnlyActive =
    filters.section !== "" &&
    effectiveQuery === "" &&
    filters.type === "" &&
    filters.status === null &&
    filters.sort === null;

  const errorTestId =
    effectiveQuery !== ""
      ? "home-search-error"
      : filters.section !== ""
        ? "home-folder-error"
        : "home-concepts-error";
  const errorPrefix = effectiveQuery !== "" ? "Search failed." : "Could not load concepts.";

  const resultsCard = isActive ? (
    <div
      class="card stack knowledge-results-card"
      data-testid={effectiveQuery !== "" ? "home-search-results" : "home-concepts-results"}
      aria-busy={loadingResults || loadingMore ? "true" : undefined}
    >
      <div class="space-between knowledge-results-header">
        <strong ref={resultsHeadingRef} tabIndex={-1} class="knowledge-results-heading">
          {effectiveQuery !== "" ? (
            <>Results for “{effectiveQuery}”</>
          ) : filters.section !== "" ? (
            <>
              Concepts in <span class="mono">{filters.section}/</span>
            </>
          ) : (
            "Concepts"
          )}
        </strong>
        {filters.section !== "" && (
          <button
            type="button"
            class="btn btn-sm knowledge-results-close"
            data-testid="knowledge-section-close"
            onClick={() => handleFacetChange({ section: "" })}
          >
            Close
          </button>
        )}
      </div>

      {loadingResults || isDebouncing ? (
        <div class="muted ld-loading-state">
          <TurningPages mode="loop" size={24} />
          <span>{effectiveQuery !== "" ? "Searching..." : "Loading concepts..."}</span>
        </div>
      ) : resultsError ? (
        <div
          class="banner banner-error knowledge-error-banner"
          role="alert"
          data-testid={errorTestId}
        >
          <span>
            {errorPrefix} {resultsError}
          </span>
          <button type="button" class="btn btn-sm knowledge-retry-btn" onClick={handleRetry}>
            Retry
          </button>
        </div>
      ) : results !== null && results.length === 0 ? (
        isSectionOnlyActive ? (
          <div class="muted">No concepts in this section.</div>
        ) : (
          <div
            class="tasks-filter-empty knowledge-filter-empty"
            data-testid="knowledge-empty-state"
          >
            <p class="tasks-filter-empty-title">No results match your search or filters.</p>
            <button
              type="button"
              class="btn tasks-filter-clear knowledge-filter-action"
              onClick={handleClearAll}
            >
              Clear filters
            </button>
          </div>
        )
      ) : results !== null ? (
        <div>
          {results.map((item) => {
            let preview = formatKnowledgePreview(
              effectiveQuery !== "" && item.snippet ? item.snippet : (item.description ?? ""),
            );
            if (preview === "" && item.description) {
              preview = formatKnowledgePreview(item.description);
            }
            return (
              <div key={item.id} class="list-item">
                <div class="space-between knowledge-result-row-top">
                  <Link href={conceptHref(item.id)} class="knowledge-result-title">
                    {item.title ?? item.id}
                  </Link>
                  <div class="row knowledge-result-badges" style={{ gap: "6px" }}>
                    <span class="badge badge-policy">{formatConceptTypeLabel(item.type)}</span>
                    <span class={`badge badge-${item.status}`}>{item.status}</span>
                  </div>
                </div>
                <div class="space-between muted knowledge-result-meta">
                  <span class="mono knowledge-result-path">{item.id}</span>
                  {item.updated_at ? (
                    <span class="knowledge-result-time">
                      {formatRelativeTimeLong(item.updated_at)}
                    </span>
                  ) : (
                    <span class="mono">v{item.version}</span>
                  )}
                </div>
                {preview !== "" && <div class="knowledge-result-snippet">{preview}</div>}
              </div>
            );
          })}

          {loadMoreError && (
            <div
              class="banner banner-error knowledge-error-banner"
              role="alert"
              data-testid="knowledge-load-more-error"
              style={{ marginTop: "12px" }}
            >
              <span>Could not load more concepts. {loadMoreError}</span>
              <button
                type="button"
                class="btn btn-sm knowledge-retry-btn"
                onClick={() => void handleLoadMore()}
              >
                Retry
              </button>
            </div>
          )}

          {nextOffset !== null && (
            <div class="knowledge-load-more-wrap">
              <button
                type="button"
                class="btn knowledge-load-more"
                data-testid="knowledge-load-more"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? "Loading..." : "Load more"}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  ) : null;

  const sectionsList = orient?.sections ?? [];
  const isSectionsCollapsedInActive = isActive && !sectionsExpandedInActive;
  const shouldClampDefaultSections = !isActive && !showAllSections;
  const hasMoreThanDesktop = sectionsList.length > 12;
  const hasMoreThanMobile = sectionsList.length > 6;

  const sectionsCard = (
    <div
      class={`card stack home-sections-card${isSectionsCollapsedInActive ? " is-collapsed" : ""}`}
      data-testid="home-sections-card"
    >
      <div class="space-between">
        {isActive ? (
          <>
            <strong>Sections · {orient ? sectionsList.length : "–"}</strong>
            <button
              type="button"
              class="btn btn-ghost btn-sm knowledge-sections-toggle"
              data-testid="knowledge-sections-toggle"
              aria-expanded={sectionsExpandedInActive}
              aria-controls="knowledge-sections-body"
              onClick={() => setSectionsExpandedInActive((v) => !v)}
            >
              {sectionsExpandedInActive ? "Hide sections" : "Show sections"}
            </button>
          </>
        ) : (
          <>
            <strong>Sections</strong>
            <span class="muted" style={{ fontSize: "12px" }}>
              {orient ? sectionsList.length : "–"} section
              {(sectionsList.length ?? 0) === 1 ? "" : "s"}
            </span>
          </>
        )}
      </div>

      <div id="knowledge-sections-body" hidden={isSectionsCollapsedInActive}>
        {loading && !orient ? (
          <div class="muted ld-loading-state">
            <TurningPages mode="loop" size={24} />
            <span>Loading desk...</span>
          </div>
        ) : !orient && error ? (
          <div class="muted" data-testid="home-sections-error">
            Could not load sections. See the error above.
          </div>
        ) : orient && sectionsList.length === 0 ? (
          <div class="muted">
            {readOnly
              ? "No published sections yet."
              : "No sections yet. Import an OKF bundle or create your first concept."}
          </div>
        ) : (
          <>
            <div
              class={`knowledge-sections-grid${shouldClampDefaultSections ? " is-clamped" : ""}`}
              data-testid="knowledge-sections-grid"
            >
              {sectionsList.map((section, idx) => {
                const parts = splitSectionPath(section.path);
                const descId = section.description ? `section-desc-${idx}` : undefined;
                const tileTitle = section.description
                  ? `${parts.full}\n${section.description}`
                  : parts.full;
                const selected = filters.section === section.path;
                const clampClasses = `${idx >= 6 ? " section-card-after-6" : ""}${idx >= 12 ? " section-card-after-12" : ""}`;
                return (
                  <button
                    key={section.path}
                    type="button"
                    class={`section-card${selected ? " selected" : ""}${clampClasses}`}
                    aria-pressed={selected}
                    aria-describedby={descId}
                    title={tileTitle}
                    onClick={() => handleTileClick(section.path)}
                  >
                    <span class="section-card-row">
                      <span class="section-card-path mono" title={parts.full}>
                        {parts.parent && <span class="section-card-parent">{parts.parent}</span>}
                        <span class="section-card-leaf">{parts.leaf}</span>
                      </span>
                      <span class="section-card-count mono">{section.concepts}</span>
                    </span>
                    {section.description && (
                      <span id={descId} class="sr-only" aria-hidden="true">
                        {section.description}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {!isActive && hasMoreThanMobile && (
              <div
                class={`knowledge-sections-more-wrap${!hasMoreThanDesktop ? " knowledge-sections-more-mobile-only" : ""}`}
              >
                <button
                  type="button"
                  class="btn btn-ghost btn-sm knowledge-sections-more"
                  data-testid="knowledge-sections-more"
                  aria-expanded={showAllSections}
                  onClick={() => setShowAllSections((v) => !v)}
                >
                  {showAllSections ? "Show fewer" : `Show all ${sectionsList.length} sections`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  const myOpenTasksCard = !readOnly ? (
    <div class="card stack" data-testid="home-my-tasks-card">
      <div class="space-between">
        <strong>My open tasks</strong>
        <Link href="/tasks" style={{ fontSize: "12px" }}>
          Open queue →
        </Link>
      </div>
      {!orient && error ? (
        <div class="muted" style={{ fontSize: "13px" }}>
          Could not load tasks. See the error above.
        </div>
      ) : orient && orient.my_open_tasks.length > 0 ? (
        <div>
          {orient.my_open_tasks.slice(0, 6).map((t) => (
            <div key={t.id} class="list-item">
              <div class="space-between">
                <Link href={tasksHref(t.id)} style={{ fontWeight: 600 }}>
                  {t.title ?? t.id}
                </Link>
                <div class="row" style={{ gap: "5px" }}>
                  <span class={`badge badge-p${t.priority}`}>{shortPriorityLabel(t.priority)}</span>
                  <span class={`badge badge-${t.state}`}>{t.state}</span>
                </div>
              </div>
              <div class="mono muted" style={{ fontSize: "11.5px" }}>
                {shortTaskId(t.id)}
                {t.project ? ` · ${t.project}` : ""}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div class="muted" style={{ fontSize: "13px" }}>
          No open tasks assigned to {orient?.actor ?? api.actor}.
        </div>
      )}
    </div>
  ) : null;

  const recentChangesCard = (
    <div class="card stack" data-testid="home-recent-changes-card">
      <div class="space-between">
        <strong>Recent changes</strong>
        <Link href="/history" style={{ fontSize: "12px" }}>
          All history →
        </Link>
      </div>
      {!orient && error ? (
        <div class="muted" style={{ fontSize: "13px" }} data-testid="home-changes-error">
          Could not load recent changes. See the error above.
        </div>
      ) : orient && orient.recent_changes.length > 0 ? (
        <div>
          {orient.recent_changes.map((ch) => {
            const formatted = formatChangeLabel({ kind: "write", message: ch.title });
            const targetId =
              formatted.targetId ??
              (CONCEPT_SLUG_RE.test(ch.title.trim()) ? ch.title.trim() : undefined);
            const href = targetId
              ? targetId.startsWith("tasks/")
                ? tasksHref(targetId)
                : conceptHref(targetId)
              : "/history";
            const slugDisplay = targetId
              ? targetId.startsWith("tasks/")
                ? shortTaskId(targetId)
                : targetId
              : ch.id;
            return (
              <div key={ch.id} class="list-item">
                <div class="space-between" style={{ gap: "8px" }}>
                  <Link href={href} class="recent-change-link">
                    {formatted.title}
                  </Link>
                  <span class="mono muted knowledge-recent-slug" style={{ fontSize: "11.5px" }}>
                    {slugDisplay}
                  </span>
                </div>
                <div class="space-between muted" style={{ fontSize: "11.5px", marginTop: "4px" }}>
                  <span class={actorPillClass(ch.author)}>{ch.author}</span>
                  <span>{formatRelativeTimeLong(ch.at)}</span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="muted" style={{ fontSize: "13px" }}>
          No changes recorded yet.
        </div>
      )}
    </div>
  );

  const showBlockingOnboarding =
    !externalHostChrome &&
    (onboardingState === "empty" || onboardingState === "partial_no_docs") &&
    Boolean(orient?.getting_started) &&
    !isActive;

  return (
    <div class="page-body-flush">
      <TopBar
        breadcrumbs={
          filters.section
            ? [
                { label: deskName, href: "/" },
                { label: "Knowledge", href: "/" },
                { label: filters.section },
              ]
            : [{ label: deskName, href: "/" }, { label: "Knowledge" }]
        }
        actions={
          !readOnly ? (
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => setShowNewConcept((v) => !v)}
            >
              {showNewConcept ? "Cancel" : "New concept"}
            </button>
          ) : undefined
        }
      />

      <div class="page-body">
        <div class="stack knowledge-page">
          <div class="project-header-line" style={{ marginBottom: 0 }}>
            <h1 class="page-title">Knowledge</h1>
            {!readOnly && !externalHostChrome && (
              <span class="muted" style={{ fontSize: "13px" }}>
                Acting as <span class="mono">{orient?.actor ?? api.actor}</span>
              </span>
            )}
          </div>

          {error && <div class="banner banner-error">{error}</div>}

          {!readOnly && pendingClosuresCount > 0 && (
            <section
              class="brief-home-banner"
              role="status"
              aria-label="Pending task closures"
              data-testid="home-pending-closures-banner"
            >
              <span class="brief-home-banner-main">
                <IconCheck size={15} />
                <span>
                  <strong>Pending closures</strong>{" "}
                  <span class="nav-badge">{pendingClosuresCount}</span>
                  {" · "}
                  {pendingClosuresCount === 1
                    ? "1 task waiting for your approval"
                    : `${pendingClosuresCount} tasks waiting for your approval`}
                </span>
              </span>
              <Link href="/tasks" class="btn btn-sm">
                Review →
              </Link>
            </section>
          )}

          {!readOnly && orient?.sleep_brief && orient.sleep_brief.pending_proposals > 0 && (
            <section
              class="brief-home-banner"
              role="status"
              aria-label="Morning brief pending proposals"
              data-testid="home-sleep-brief-banner"
            >
              <span class="brief-home-banner-main">
                <IconMoon size={15} />
                <span>
                  Last night&apos;s sleep left{" "}
                  <strong>{orient.sleep_brief.pending_proposals}</strong>{" "}
                  {orient.sleep_brief.pending_proposals === 1 ? "proposal" : "proposals"} waiting
                </span>
              </span>
              <Link href={sleepHref()} class="brief-home-banner-link">
                Review Morning brief →
              </Link>
            </section>
          )}

          {!readOnly && showNewConcept && (
            <form class="card stack" onSubmit={handleCreateConcept}>
              <strong>New concept</strong>
              {createError && <div class="banner banner-error">{createError}</div>}
              <div class="grid-2">
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-id">Concept ID</label>
                  <input
                    id="new-concept-id"
                    class="input mono"
                    placeholder="company/pricing"
                    value={newId}
                    onInput={(e) => setNewId(e.currentTarget.value)}
                    required
                  />
                </div>
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-type">OKF Type</label>
                  <input
                    id="new-concept-type"
                    class="input"
                    placeholder="Concept"
                    value={newType}
                    onInput={(e) => setNewType(e.currentTarget.value)}
                    required
                  />
                </div>
              </div>
              <div class="grid-2">
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-title">Title</label>
                  <input
                    id="new-concept-title"
                    class="input"
                    placeholder="Pricing policy"
                    value={newTitle}
                    onInput={(e) => setNewTitle(e.currentTarget.value)}
                  />
                </div>
                <div class="field" style={{ marginBottom: 0 }}>
                  <label for="new-concept-status">Status</label>
                  <select
                    id="new-concept-status"
                    class="select"
                    value={newStatus}
                    onChange={(e) => setNewStatus(e.currentTarget.value as "published" | "draft")}
                  >
                    <option value="published">published</option>
                    <option value="draft">draft</option>
                  </select>
                </div>
              </div>
              <div class="field" style={{ marginBottom: 0 }}>
                <label for="new-concept-body">Body (Markdown)</label>
                <textarea
                  id="new-concept-body"
                  class="textarea textarea-mono"
                  placeholder="Write knowledge in Markdown..."
                  value={newBody}
                  onInput={(e) => setNewBody(e.currentTarget.value)}
                />
              </div>
              <div class="row">
                <button type="submit" class="btn btn-primary" disabled={creating}>
                  {creating ? "Saving..." : "Create concept"}
                </button>
              </div>
            </form>
          )}

          {externalHostChrome && <div data-host-onboarding-slot="" class="host-onboarding-slot" />}

          {showBlockingOnboarding && orient?.getting_started ? (
            <OnboardingChecklist
              viewState={onboardingState}
              gettingStarted={orient.getting_started}
              onDismiss={handleDismissOnboarding}
              onNewConcept={() => setShowNewConcept(true)}
            />
          ) : (
            <>
              {!externalHostChrome &&
                onboardingState === "partial_no_agents" &&
                orient?.getting_started && (
                  <OnboardingChecklist
                    viewState="partial_no_agents"
                    gettingStarted={orient.getting_started}
                    onDismiss={handleDismissOnboarding}
                    onNewConcept={() => setShowNewConcept(true)}
                  />
                )}

              {homeGridEmpty ? (
                <>
                  {filterBar}
                  {resultsCard}
                  <div class="home-grid home-grid-empty">
                    {sectionsCard}
                    {myOpenTasksCard}
                    {recentChangesCard}
                  </div>
                </>
              ) : (
                <div class="home-grid">
                  {/* Left: Knowledge search & filter bar + sections / unified results */}
                  <div class="stack home-knowledge-main" style={{ gap: "16px" }}>
                    {filterBar}
                    {isActive ? (
                      <>
                        {resultsCard}
                        {sectionsCard}
                      </>
                    ) : (
                      sectionsCard
                    )}
                  </div>

                  {/* Right: My open tasks (when signed in) + Recent changes */}
                  <div class="stack" style={{ gap: "16px" }}>
                    {myOpenTasksCard}
                    {recentChangesCard}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function resultNoun(count: number): string {
  return count === 1 ? "result" : "results";
}
