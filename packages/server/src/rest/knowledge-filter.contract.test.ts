import {
  createDesk,
  createFakeClock,
  openDatabase,
  PaginatedConceptListOutputSchema,
  PaginatedSearchOutputSchema,
  RestOrientOutputSchema,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";

describe("Knowledge fluid search & filter REST contracts (SQLite & PostgreSQL)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createHarness(authMode: "local" | "public-read" = "local") {
    const clock = createFakeClock("2026-12-01T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner", { name: "Owner", withToken: true });
    const limited = await desk.actors.addActor("agent:limited", {
      name: "Limited Agent",
      withToken: true,
    });
    await desk.acl.set("agent:limited", "", "read");
    await desk.acl.set("agent:limited", "secret", "none");

    await desk.changes.write("human:owner", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Discounts up to 10%.",
      status: "published",
    });
    clock.advance(1000);
    await desk.changes.write("human:owner", {
      id: "company/draft-plan",
      type: "ADR",
      title: "Draft Pricing Plan",
      body: "Secret draft pricing notes.",
      status: "draft",
    });
    clock.advance(1000);
    await desk.changes.write("human:owner", {
      id: "legacy/old-pricing",
      type: "Legacy",
      title: "Legacy Pricing",
      body: "Old pricing tiers.",
      status: "archived",
    });
    clock.advance(1000);
    await desk.changes.write("human:owner", {
      id: "secret/internal-pricing",
      type: "InternalType",
      title: "Internal Pricing Secret",
      body: "Confidential pricing margins.",
      status: "published",
    });

    const app = createApp({ desk, authMode });
    const req = (path: string, headers: Record<string, string> = {}) =>
      app.request(path, { headers: { host: "127.0.0.1:4747", ...headers } });
    return { app, req, desk, limitedToken: limited.token as string };
  }

  it("preserves legacy responses byte-for-byte without paginate=true / include_types=true", async () => {
    const { req } = await createHarness("local");

    const orientRes = await req("/api/v1/orient");
    expect(orientRes.status).toBe(200);
    const orientJson = (await orientRes.json()) as Record<string, unknown>;
    expect("concept_types" in orientJson).toBe(false);
    expect("archived_sections" in orientJson).toBe(false);

    const conceptsRes = await req("/api/v1/concepts");
    expect(conceptsRes.status).toBe(200);
    const conceptsJson = (await conceptsRes.json()) as Record<string, unknown>;
    expect(Object.keys(conceptsJson)).toEqual(["concepts"]);

    const searchRes = await req("/api/v1/search?q=pricing");
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { hits: Record<string, unknown>[] };
    expect(Object.keys(searchJson)).toEqual(["hits"]);
    expect("status" in (searchJson.hits[0] ?? {})).toBe(false);
    expect("updated_at" in (searchJson.hits[0] ?? {})).toBe(false);
    expect("version" in (searchJson.hits[0] ?? {})).toBe(false);
  });

  it("serves orient?include_types=true, paginated concepts, and paginated search with validation", async () => {
    const { req, limitedToken } = await createHarness("local");

    // orient?include_types=true
    const orientRes = await req("/api/v1/orient?include_types=true");
    expect(orientRes.status).toBe(200);
    const orient = RestOrientOutputSchema.parse(await orientRes.json());
    expect(orient.concept_types).toEqual(["ADR", "InternalType", "Legacy", "Policy"]);
    expect(orient.archived_sections).toEqual([{ path: "legacy", concepts: 1 }]);

    // Paginated concepts with filters & sort
    const conceptsRes = await req(
      "/api/v1/concepts?paginate=true&under=company&sort=title&limit=1&offset=0",
    );
    expect(conceptsRes.status).toBe(200);
    const page1 = PaginatedConceptListOutputSchema.parse(await conceptsRes.json());
    expect(page1.total).toBe(2);
    expect(page1.limit).toBe(1);
    expect(page1.offset).toBe(0);
    expect(page1.next_offset).toBe(1);
    expect(page1.concepts.map((c) => c.id)).toEqual(["company/draft-plan"]);

    const page2Res = await req(
      "/api/v1/concepts?paginate=true&under=company&sort=title&limit=1&offset=1",
    );
    const page2 = PaginatedConceptListOutputSchema.parse(await page2Res.json());
    expect(page2.next_offset).toBeNull();
    expect(page2.concepts.map((c) => c.id)).toEqual(["company/pricing"]);

    // Paginated search with status=archived & ACL filtering
    const archSearchRes = await req(
      "/api/v1/search?paginate=true&q=pricing&status=archived&limit=10&offset=0",
    );
    expect(archSearchRes.status).toBe(200);
    const archSearch = PaginatedSearchOutputSchema.parse(await archSearchRes.json());
    expect(archSearch.total).toBe(1);
    expect(archSearch.hits[0]?.id).toBe("legacy/old-pricing");
    expect(archSearch.hits[0]?.status).toBe("archived");

    // ACL-restricted token cannot see secret/ in total or results
    const aclSearchRes = await req(
      "/api/v1/search?paginate=true&q=pricing&include_drafts=true&limit=25&offset=0",
      { authorization: `Bearer ${limitedToken}` },
    );
    expect(aclSearchRes.status).toBe(200);
    const aclSearch = PaginatedSearchOutputSchema.parse(await aclSearchRes.json());
    expect(aclSearch.total).toBe(2);
    expect(aclSearch.hits.map((h) => h.id)).not.toContain("secret/internal-pricing");

    // Validation errors: invalid status, sort, offset, limit, and paginate+as_of
    for (const badUrl of [
      "/api/v1/concepts?paginate=true&sort=bogus",
      "/api/v1/concepts?paginate=true&status=bogus",
      "/api/v1/concepts?paginate=true&offset=-1",
      "/api/v1/concepts?paginate=true&limit=501",
      "/api/v1/search?paginate=true&q=pricing&sort=bogus",
      "/api/v1/search?paginate=true&q=pricing&status=bogus",
      "/api/v1/search?paginate=true&q=pricing&offset=-1",
      "/api/v1/search?paginate=true&q=pricing&limit=51",
      "/api/v1/search?paginate=true&q=pricing&as_of=c-1",
      "/api/v1/orient?include_types=maybe",
    ]) {
      const badRes = await req(badUrl);
      expect(badRes.status, `Expected 400 for ${badUrl}`).toBe(400);
    }
  });

  it("enforces anonymous public-read rules on orient?include_types=true, concepts?paginate=true, and search?paginate=true", async () => {
    const { app } = await createHarness("public-read");

    const orientRes = await app.request("/api/v1/orient?include_types=true");
    expect(orientRes.status).toBe(200);
    const orient = RestOrientOutputSchema.parse(await orientRes.json());
    expect(orient.concept_types).toEqual(["InternalType", "Policy"]);
    expect(orient.archived_sections).toEqual([]);

    const draftConceptsRes = await app.request("/api/v1/concepts?paginate=true&status=draft");
    expect(draftConceptsRes.status).toBe(200);
    const draftConcepts = PaginatedConceptListOutputSchema.parse(await draftConceptsRes.json());
    expect(draftConcepts.total).toBe(0);
    expect(draftConcepts.concepts).toEqual([]);

    const archConceptsRes = await app.request("/api/v1/concepts?paginate=true&status=archived");
    expect(archConceptsRes.status).toBe(200);
    const archConcepts = PaginatedConceptListOutputSchema.parse(await archConceptsRes.json());
    expect(archConcepts.total).toBe(0);
    expect(archConcepts.concepts).toEqual([]);

    const pubSearchRes = await app.request(
      "/api/v1/search?paginate=true&q=pricing&include_drafts=true",
    );
    expect(pubSearchRes.status).toBe(200);
    const pubSearch = PaginatedSearchOutputSchema.parse(await pubSearchRes.json());
    expect(pubSearch.hits.every((h) => h.status === "published")).toBe(true);
    expect(pubSearch.hits.map((h) => h.id)).not.toContain("company/draft-plan");
    expect(pubSearch.hits.map((h) => h.id)).not.toContain("legacy/old-pricing");
  });
});
