import { afterEach, describe, expect, it } from "vitest";
import { createAclView } from "../acl/index.js";
import { createDesk } from "../desk.js";
import { createTestDesk, errorCode } from "../testing.js";

const ACTOR = "human:tester";

describe("knowledge paginated concepts, search, and orient types (SQLite & PostgreSQL)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setup() {
    const td = await createTestDesk("2026-12-01T10:00:00.000Z");
    const desk = createDesk({ storage: td.storage, clock: td.clock });
    cleanups.push(() => desk.close());
    return { desk, clock: td.clock, storage: td.storage };
  }

  it("orient(includeTypes: true) returns sorted concept_types and archived_sections with ACL and public-read parity", async () => {
    const { desk } = await setup();
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Pricing body",
      status: "published",
    });
    await desk.changes.write(ACTOR, {
      id: "company/adr-1",
      type: "ADR",
      title: "ADR 1",
      body: "Decision",
      status: "draft",
    });
    await desk.changes.write(ACTOR, {
      id: "legacy/old-spec",
      type: "LegacyDoc",
      title: "Old Spec",
      body: "Archived doc",
      status: "archived",
    });
    await desk.changes.write(ACTOR, {
      id: "company/archived-sub/doc",
      type: "Note",
      title: "Archived nested",
      body: "Nested archived",
      status: "archived",
    });
    await desk.changes.write(ACTOR, {
      id: "root-guide",
      type: "guide",
      title: "Root Guide",
      body: "Top-level concept",
      status: "published",
    });
    await desk.changes.write(ACTOR, {
      id: "secret/hidden",
      type: "SecretType",
      title: "Secret",
      body: "Hidden",
      status: "published",
    });
    // Published v1 -> draft v2 fallback
    await desk.changes.write(ACTOR, {
      id: "company/fallback",
      type: "FallbackType",
      title: "Public v1",
      body: "Published v1",
      status: "published",
    });
    await desk.changes.write(ACTOR, {
      id: "company/fallback",
      type: "DraftOnlyType",
      title: "Draft v2",
      body: "Draft v2",
      status: "draft",
      expected_version: 1,
    });

    // Without includeTypes: legacy shape omits concept_types & archived_sections
    const baseOrient = await desk.inbox.orient(ACTOR);
    expect("concept_types" in baseOrient).toBe(false);
    expect("archived_sections" in baseOrient).toBe(false);

    // With includeTypes: sorted distinct types across all statuses + archived-only sections
    const fullOrient = await desk.inbox.orient(ACTOR, { includeTypes: true });
    expect(fullOrient.concept_types).toEqual([
      "ADR",
      "DraftOnlyType",
      "guide",
      "LegacyDoc",
      "Note",
      "Policy",
      "SecretType",
    ]);
    expect(fullOrient.archived_sections).toEqual([
      { path: "company/archived-sub", concepts: 1 },
      { path: "legacy", concepts: 1 },
    ]);

    // ACL hides secret/ and legacy/
    const restrictedAcl = createAclView("agent:limited", [
      { actor: "agent:limited", prefix: "", access: "read" },
      { actor: "agent:limited", prefix: "secret", access: "none" },
      { actor: "agent:limited", prefix: "legacy", access: "none" },
    ]);
    const aclOrient = await desk.inbox.orient("agent:limited", {
      acl: restrictedAcl,
      includeTypes: true,
    });
    expect(aclOrient.concept_types).not.toContain("SecretType");
    expect(aclOrient.concept_types).not.toContain("LegacyDoc");
    expect(aclOrient.archived_sections).toEqual([{ path: "company/archived-sub", concepts: 1 }]);

    // Public-read orient: published types only (including fallback v1 type, excluding draft & archived types), archived_sections empty
    const pubBase = await desk.publicRead.orient();
    expect("concept_types" in pubBase).toBe(false);
    expect("archived_sections" in pubBase).toBe(false);

    const pubFull = await desk.publicRead.orient({ includeTypes: true });
    expect(pubFull.concept_types).toEqual(["FallbackType", "guide", "Policy", "SecretType"]);
    expect(pubFull.archived_sections).toEqual([]);
  });

  it("listConceptsPaginated handles filters, all sorts, >500 total pagination without duplicates, ACL redaction, and public-read", async () => {
    const { desk, clock } = await setup();

    // Seed 520 concepts in a single batch (> 500 max page size)
    const batch = [];
    for (let i = 1; i <= 520; i++) {
      const padded = String(i).padStart(3, "0");
      batch.push({
        id: `bulk/item-${padded}`,
        type: i % 2 === 0 ? "ADR" : "Note",
        title: `Item ${padded}`,
        body: `Body for item ${padded}`,
        status: "published" as const,
      });
    }
    await desk.changes.writeBatch(ACTOR, batch, { log: "seed 520 bulk concepts" });

    // Page across all 520 items (limit 200 -> 200 + 200 + 120)
    const seen = new Set<string>();
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const page = await desk.changes.listConceptsPaginated({
        under: "bulk",
        sort: "title",
        limit: 200,
        offset,
      });
      expect(page.total).toBe(520);
      expect(page.limit).toBe(200);
      expect(page.offset).toBe(offset);
      for (const item of page.concepts) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      offset = page.next_offset;
      pages += 1;
    }
    expect(pages).toBe(3);
    expect(seen.size).toBe(520);

    // Offset past end returns empty page and next_offset: null
    const pastEnd = await desk.changes.listConceptsPaginated({
      under: "bulk",
      limit: 25,
      offset: 600,
    });
    expect(pastEnd.concepts).toEqual([]);
    expect(pastEnd.total).toBe(520);
    expect(pastEnd.next_offset).toBeNull();

    // Distinct section for sorting (updated, title with null fallback, reads)
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "sort/z-no-title",
      type: "Policy",
      body: "No title -> falls back to id",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "sort/a-high-reads",
      type: "Policy",
      title: "Zebra Title",
      body: "High reads",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "sort/m-newest",
      type: "Policy",
      title: "Alpha Title",
      body: "Newest",
      status: "published",
    });
    await desk.changes.write(ACTOR, {
      id: "sort/draft-doc",
      type: "Policy",
      title: "Beta Draft",
      body: "Draft",
      status: "draft",
    });
    await desk.changes.write(ACTOR, {
      id: "sort/arch-doc",
      type: "Policy",
      title: "Gamma Archived",
      body: "Archived",
      status: "archived",
    });

    // Record reads on sort/a-high-reads
    await desk.changes.read({ ids: ["sort/a-high-reads"] });
    await desk.changes.read({ ids: ["sort/a-high-reads"] });
    await desk.changes.flushReadStats();

    const byTitle = await desk.changes.listConceptsPaginated({
      under: "sort",
      status: "published",
      sort: "title",
      limit: 10,
      offset: 0,
    });
    expect(byTitle.total).toBe(3);
    expect(byTitle.concepts.map((c) => c.id)).toEqual([
      "sort/m-newest", // "alpha title"
      "sort/z-no-title", // fallback to "sort/z-no-title"
      "sort/a-high-reads", // "zebra title"
    ]);

    const byReads = await desk.changes.listConceptsPaginated({
      under: "sort",
      status: "published",
      sort: "reads",
      limit: 10,
      offset: 0,
    });
    expect(byReads.concepts[0]?.id).toBe("sort/a-high-reads");

    const byUpdated = await desk.changes.listConceptsPaginated({
      under: "sort",
      status: "published",
      sort: "updated",
      limit: 10,
      offset: 0,
    });
    expect(byUpdated.concepts.map((c) => c.id)).toEqual([
      "sort/m-newest",
      "sort/a-high-reads",
      "sort/z-no-title",
    ]);

    const archivedOnly = await desk.changes.listConceptsPaginated({
      under: "sort",
      status: "archived",
      limit: 10,
      offset: 0,
    });
    expect(archivedOnly.total).toBe(1);
    expect(archivedOnly.concepts.map((c) => c.id)).toEqual(["sort/arch-doc"]);

    // Public-read only returns published (status=draft|archived -> total 0)
    const pubDraft = await desk.publicRead.listConceptsPaginated({
      under: "sort",
      status: "draft",
      limit: 10,
      offset: 0,
    });
    expect(pubDraft.total).toBe(0);
    expect(pubDraft.concepts).toEqual([]);

    const pubArch = await desk.publicRead.listConceptsPaginated({
      under: "sort",
      status: "archived",
      limit: 10,
      offset: 0,
    });
    expect(pubArch.total).toBe(0);
    expect(pubArch.concepts).toEqual([]);

    const pubAll = await desk.publicRead.listConceptsPaginated({
      under: "sort",
      sort: "reads",
      limit: 10,
      offset: 0,
    });
    expect(pubAll.total).toBe(3);
    expect(pubAll.concepts[0]?.id).toBe("sort/a-high-reads");
  });

  it("searchPaginated computes exact total >100, supports status/sort/literal matching/exact ID priority, rejects as_of, and enforces ACL/public-read before counting", async () => {
    const { desk, clock } = await setup();

    // Seed 120 matching concepts (> CANDIDATES = 100)
    const batch = [];
    for (let i = 1; i <= 120; i++) {
      const padded = String(i).padStart(3, "0");
      batch.push({
        id: `searchbulk/k-${padded}`,
        type: i <= 60 ? "Guide" : "ADR",
        title: `Quantum protocol guide ${padded}`,
        body: `Details about quantum telemetry pipeline ${padded}`,
        status: "published" as const,
      });
    }
    await desk.changes.writeBatch(ACTOR, batch, { log: "seed 120 search concepts" });

    // Paginate across all 120 hits with limit 50 -> 50 + 50 + 20, zero duplicates
    const seen = new Set<string>();
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await desk.search.searchPaginated({
        query: "quantum",
        limit: 50,
        offset,
      });
      expect(page.total).toBe(120);
      expect(page.offset).toBe(offset);
      for (const hit of page.hits) {
        expect(seen.has(hit.id)).toBe(false);
        expect(hit.status).toBe("published");
        expect(hit.version).toBe(1);
        expect(typeof hit.updated_at).toBe("string");
        seen.add(hit.id);
      }
      offset = page.next_offset;
    }
    expect(seen.size).toBe(120);

    // Reject paginate + as_of
    expect(
      await errorCode(() => desk.search.searchPaginated({ query: "quantum", as_of: "c-1" })),
    ).toBe("INVALID_INPUT");

    // Empty-term query (punctuation only) returns empty
    const slashOnly = await desk.search.searchPaginated({ query: "///" });
    expect(slashOnly).toEqual({
      hits: [],
      total: 0,
      limit: 10,
      offset: 0,
      next_offset: null,
    });

    // Exact ID priority, literal substring with wildcards (% and _), status=archived/draft
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "projects/hbh-clean/arch_v2",
      type: "Spec",
      title: "Architecture 100% ready",
      body: "Summary body",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "projects/other/mention",
      type: "Spec",
      title: "Mentions projects/hbh-clean/arch_v2 in title",
      body: "Also references projects/hbh-clean/arch_v2 in body many times projects/hbh-clean/arch_v2",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "projects/hbh-clean/archived-note",
      type: "Spec",
      title: "Archived quantum note",
      body: "Contains quantum keyword in archived concept",
      status: "archived",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "projects/hbh-clean/draft-note",
      type: "Spec",
      title: "Draft quantum note",
      body: "Contains quantum keyword in draft concept",
      status: "draft",
    });

    // Exact ID ranks #1 under relevance
    const exactIdRes = await desk.search.searchPaginated({
      query: "projects/hbh-clean/arch_v2",
      sort: "relevance",
      limit: 10,
      offset: 0,
    });
    expect(exactIdRes.hits[0]?.id).toBe("projects/hbh-clean/arch_v2");

    // SQL wildcard % treated literally (matches "100%" only, not arbitrary text)
    const percentRes = await desk.search.searchPaginated({
      query: "100%",
      under: "projects",
      limit: 10,
      offset: 0,
    });
    expect(percentRes.hits.map((h) => h.id)).toContain("projects/hbh-clean/arch_v2");
    expect(percentRes.hits.map((h) => h.id)).not.toContain("projects/other/mention");

    // Status=archived finds archived concept (takes precedence over include_drafts)
    const archSearch = await desk.search.searchPaginated({
      query: "quantum",
      status: "archived",
      include_drafts: false,
      limit: 10,
      offset: 0,
    });
    expect(archSearch.total).toBe(1);
    expect(archSearch.hits.map((h) => h.id)).toEqual(["projects/hbh-clean/archived-note"]);
    expect(archSearch.hits[0]?.status).toBe("archived");

    // Status=draft finds draft concept
    const draftSearch = await desk.search.searchPaginated({
      query: "quantum",
      status: "draft",
      limit: 10,
      offset: 0,
    });
    expect(draftSearch.total).toBe(1);
    expect(draftSearch.hits.map((h) => h.id)).toEqual(["projects/hbh-clean/draft-note"]);

    // Sort by title and reads
    await desk.changes.read({ ids: ["searchbulk/k-050"] });
    await desk.changes.read({ ids: ["searchbulk/k-050"] });
    await desk.changes.flushReadStats();

    const sortedByReads = await desk.search.searchPaginated({
      query: "quantum",
      under: "searchbulk",
      sort: "reads",
      limit: 5,
      offset: 0,
    });
    expect(sortedByReads.total).toBe(120);
    expect(sortedByReads.hits[0]?.id).toBe("searchbulk/k-050");

    const sortedByTitle = await desk.search.searchPaginated({
      query: "quantum",
      under: "searchbulk",
      sort: "title",
      limit: 3,
      offset: 0,
    });
    expect(sortedByTitle.hits.map((h) => h.id)).toEqual([
      "searchbulk/k-001",
      "searchbulk/k-002",
      "searchbulk/k-003",
    ]);

    // ACL excludes hidden concepts BEFORE counting total
    const acl = createAclView("agent:viewer", [
      { actor: "agent:viewer", prefix: "", access: "read" },
      { actor: "agent:viewer", prefix: "searchbulk", access: "none" },
    ]);
    const aclSearch = await desk.search.searchPaginated(
      { query: "quantum", include_drafts: true, limit: 25, offset: 0 },
      { acl },
    );
    expect(aclSearch.total).toBe(1);
    expect(aclSearch.hits.map((h) => h.id)).toEqual(["projects/hbh-clean/draft-note"]);

    // Public-read ignores include_drafts, denies draft/archived status, and redacts drafts
    const pubDraft = await desk.publicRead.searchPaginated({
      query: "quantum",
      status: "draft",
      limit: 10,
      offset: 0,
    });
    expect(pubDraft.total).toBe(0);
    expect(pubDraft.hits).toEqual([]);

    const pubArch = await desk.publicRead.searchPaginated({
      query: "quantum",
      status: "archived",
      limit: 10,
      offset: 0,
    });
    expect(pubArch.total).toBe(0);
    expect(pubArch.hits).toEqual([]);

    const pubAll = await desk.publicRead.searchPaginated({
      query: "quantum",
      include_drafts: true,
      limit: 10,
      offset: 0,
    });
    expect(pubAll.total).toBe(120);
  });

  it("applies ACL body/title redaction and public fallback neutral reads BEFORE counting, sorting, and pagination", async () => {
    const { desk, clock } = await setup();
    await desk.acl.setBodyRedaction(true);

    await desk.changes.write(ACTOR, {
      id: "secret/classified-hydra",
      type: "Secret",
      title: "Classified Hydra Plan",
      body: "Top secret hydra details.",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "public/mentions-hidden",
      type: "Note",
      title: "About secret/classified-hydra",
      body: "Only mentions [see doc](../secret/classified-hydra.md) here.",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "public/alpha-note",
      type: "Note",
      title: "Alpha Safe Note",
      body: "Completely public note.",
      status: "published",
    });
    // Public fallback concept with live draft and high live reads
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "public/fallback-doc",
      type: "Note",
      title: "Fallback Safe Doc",
      body: "Published v1 with keyword nebula.",
      status: "published",
    });
    await desk.changes.read({ ids: ["public/fallback-doc"] });
    await desk.changes.read({ ids: ["public/fallback-doc"] });
    await desk.changes.read({ ids: ["public/fallback-doc"] });
    await desk.changes.flushReadStats();
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "public/fallback-doc",
      type: "Note",
      title: "Fallback Draft v2",
      body: "Confidential draft v2.",
      status: "draft",
      expected_version: 1,
    });
    clock.advance(1000);
    await desk.changes.write(ACTOR, {
      id: "public/live-read-doc",
      type: "Note",
      title: "Live Read Doc",
      body: "Published live doc with keyword nebula.",
      status: "published",
    });
    await desk.changes.read({ ids: ["public/live-read-doc"] });
    await desk.changes.flushReadStats();

    const readerAcl = createAclView("agent:reader", [
      { actor: "agent:reader", prefix: "", access: "read" },
      { actor: "agent:reader", prefix: "secret", access: "none" },
    ]);

    // Redaction removes secret/classified-hydra from public/mentions-hidden BEFORE counting!
    const redactedSearch = await desk.search.searchPaginated(
      { query: "classified-hydra", limit: 10, offset: 0 },
      { acl: readerAcl },
    );
    expect(redactedSearch.total).toBe(0);
    expect(redactedSearch.hits).toEqual([]);

    // Public-read reads sort uses neutral reads=0 for public fallback revisions
    const pubReads = await desk.publicRead.searchPaginated({
      query: "nebula",
      sort: "reads",
      limit: 10,
      offset: 0,
    });
    expect(pubReads.total).toBe(2);
    expect(pubReads.hits.map((h) => h.id)).toEqual(["public/live-read-doc", "public/fallback-doc"]);

    const pubListReads = await desk.publicRead.listConceptsPaginated({
      under: "public",
      sort: "reads",
      limit: 10,
      offset: 0,
    });
    expect(pubListReads.concepts[0]?.id).toBe("public/live-read-doc");
  });
});
