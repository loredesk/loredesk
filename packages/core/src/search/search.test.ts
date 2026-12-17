import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDesk, type TestDesk } from "../testing.js";
import {
  makeSnippet,
  parseQuery,
  reciprocalRankFusion,
  stemPrefix,
  trigramCoverage,
} from "./query.js";
import { SearchService } from "./search-service.js";

const A = "agent:sales";
let desk: TestDesk;
let search: SearchService;

beforeEach(async () => {
  desk = await createTestDesk();
  search = new SearchService({ storage: desk.storage, clock: desk.clock });
});
afterEach(async () => {
  await desk.storage.close();
});

const ids = async (input: Parameters<SearchService["search"]>[0]) =>
  (await search.search(input)).hits.map((h) => h.id);

describe("query helpers", () => {
  it("normalises, folds and dedupes terms", () => {
    expect(parseQuery("  Rabat, RABAT; Łódź!  zażółć 10% ")).toEqual([
      "rabat",
      "lodz",
      "zazolc",
      "10",
    ]);
    expect(parseQuery("--- ")).toEqual([]);
  });

  it("stems long words only", () => {
    expect(stemPrefix("rabat")).toBe("raba");
    expect(stemPrefix("faktury")).toBe("faktu");
    expect(stemPrefix("vat")).toBeUndefined();
  });

  it("measures trigram coverage", () => {
    expect(trigramCoverage(["approvel"], "needs approval")).toBeCloseTo(4 / 6);
    expect(trigramCoverage(["zebra"], "needs approval")).toBe(0);
  });

  it("fuses ranks with RRF", () => {
    const fused = reciprocalRankFusion([
      ["a", "b", "c"],
      ["b", "c"],
    ]);
    expect([...fused.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => id)).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(fused.get("a")).toBeCloseTo(1 / 61);
    expect(fused.get("b")).toBeCloseTo(1 / 62 + 1 / 61);
  });

  it("builds snippets around the first match", () => {
    const body = `${"Intro words here. ".repeat(20)}The discount cap is 10% for Łódź. ${"Tail. ".repeat(40)}`;
    const snippet = makeSnippet(["lodz"], body, undefined, 80);
    expect(snippet).toContain("Łódź");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(makeSnippet(["zzz"], "Body text", "The description")).toBe("The description");

    const mdBody = [
      "---",
      "type: Note",
      "---",
      "",
      "# Pricing Rules",
      "",
      "- **Max discount**: 10% (see [Policy](../company/policy.md))",
      "",
      "```sh",
      "echo approved",
      "```",
    ].join("\n");
    const mdSnippet = makeSnippet(["discount"], mdBody, undefined, 200);
    expect(mdSnippet).toBe("Pricing Rules Max discount: 10% (see Policy) echo approved");
  });
});

describe("SearchService", () => {
  beforeEach(async () => {
    await desk.changes.writeBatch(A, [
      {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing policy",
        description: "How we price",
        tags: ["sales", "finance"],
        body: "Discounts above 10% need approval from Patryk.",
      },
      {
        id: "company/handbook",
        type: "Guide",
        title: "Handbook",
        tags: ["ops"],
        body: "Long text. Somewhere we mention pricing once.",
      },
      {
        id: "customers/acme",
        type: "Customer",
        title: "ACME",
        description: "Pricing negotiations in progress",
        tags: ["sales"],
        body: "Key account.",
      },
      {
        id: "company/draft-ideas",
        type: "Note",
        title: "Pricing ideas",
        status: "draft",
        body: "Raise prices.",
      },
      {
        id: "company/old-pricing",
        type: "Policy",
        title: "Old pricing",
        status: "archived",
        body: "Obsolete.",
      },
    ]);
  });

  it("ranks title over description over body", async () => {
    expect(await ids({ query: "pricing" })).toEqual([
      "company/pricing",
      "customers/acme",
      "company/handbook",
    ]);
  });

  it("returns README hit fields with snippets", async () => {
    const { hits } = await search.search({ query: "approval" });
    expect(hits).toEqual([
      {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing policy",
        description: "How we price",
        snippet: "Discounts above 10% need approval from Patryk.",
        score: expect.any(Number),
      },
    ]);
    expect(hits[0]?.score).toBeGreaterThan(0);
  });

  it("hides drafts by default and archived always", async () => {
    expect(await ids({ query: "pricing" })).not.toContain("company/draft-ideas");
    expect(await ids({ query: "pricing", include_drafts: true })).toContain("company/draft-ideas");
    expect(await ids({ query: "obsolete", include_drafts: true })).toEqual([]);
  });

  it("filters by type, tags and under, and honours limit", async () => {
    expect(await ids({ query: "pricing", type: "Customer" })).toEqual(["customers/acme"]);
    expect(await ids({ query: "pricing", tags: ["sales"] })).toEqual([
      "company/pricing",
      "customers/acme",
    ]);
    expect(await ids({ query: "pricing", tags: ["sales", "finance"] })).toEqual([
      "company/pricing",
    ]);
    expect(await ids({ query: "pricing", under: "customers" })).toEqual(["customers/acme"]);
    expect(await ids({ query: "pricing", under: "customers/" })).toEqual(["customers/acme"]);
    expect(await ids({ query: "pricing", under: "custom" })).toEqual([]);
    expect(await ids({ query: "pricing", limit: 1 })).toEqual(["company/pricing"]);
    expect((await search.search({ query: "pricing", limit: 500 })).hits.length).toBe(3);
  });

  it("matches partial words and typos through trigrams", async () => {
    expect(await ids({ query: "approvel" })).toEqual(["company/pricing"]);
    expect(await ids({ query: "negotiat" })).toEqual(["customers/acme"]);
    expect(await ids({ query: "zebra" })).toEqual([]);
    expect(await ids({ query: "" })).toEqual([]);
  });

  it("does not find deleted or replaced text", async () => {
    await desk.changes.delete(A, { id: "customers/acme" });
    expect(await ids({ query: "negotiations" })).toEqual([]);
    await desk.changes.write(A, {
      id: "company/pricing",
      type: "Policy",
      title: "Cennik",
      body: "Nowe zasady.",
      expected_version: 1,
    });
    expect(await ids({ query: "approval" })).toEqual([]);
    expect(await ids({ query: "zasady" })).toEqual(["company/pricing"]);
  });

  it("searches as_of a past change", async () => {
    await desk.changes.write(A, {
      id: "company/pricing",
      type: "Policy",
      title: "Cennik",
      body: "Nowe zasady.",
      expected_version: 1,
    });
    expect(await ids({ query: "approval", as_of: "c-1" })).toEqual(["company/pricing"]);
    expect(await ids({ query: "pricing", as_of: "c-1" })).toEqual([
      "company/pricing",
      "customers/acme",
      "company/handbook",
    ]);
    expect(await ids({ query: "approvel", as_of: "c-1" })).toEqual(["company/pricing"]);
    expect(await ids({ query: "zasady", as_of: "c-1" })).toEqual([]);
    expect(
      await ids({ query: "pricing", as_of: "c-1", include_drafts: true, under: "company" }),
    ).toEqual(["company/pricing", "company/draft-ideas", "company/handbook"]);
  });
});

describe("Polish fixture", () => {
  beforeEach(async () => {
    await desk.changes.writeBatch(A, [
      {
        id: "sprzedaz/rabaty",
        type: "Policy",
        title: "Zasady udzielania rabatów",
        body: "Maksymalna wysokość rabatu bez zgody zarządu to 10%. Większe rabaty zatwierdza Patryk.",
      },
      {
        id: "finanse/fakturowanie",
        type: "Process",
        title: "Wystawianie dokumentów",
        body: "Każda faktura musi mieć numer zamówienia. Korekty wystawia księgowość w Łodzi.",
      },
      { id: "biuro/kawa", type: "Note", title: "Ekspres do kawy", body: "Czyścimy w piątki." },
    ]);
  });

  it("finds rabatu for rabat", async () => {
    const { hits } = await search.search({ query: "rabat" });
    expect(hits.map((h) => h.id)).toEqual(["sprzedaz/rabaty"]);
    expect(hits[0]?.snippet).toContain("rabat");
  });

  it("finds faktura for faktury", async () => {
    expect(await ids({ query: "faktury" })).toEqual(["finanse/fakturowanie"]);
  });

  it("ignores diacritics including ł", async () => {
    expect(await ids({ query: "lodzi" })).toEqual(["finanse/fakturowanie"]);
    expect(await ids({ query: "ksiegowosc" })).toEqual(["finanse/fakturowanie"]);
    expect(await ids({ query: "piatki" })).toEqual(["biuro/kawa"]);
  });

  it("does not match unrelated documents", async () => {
    expect(await ids({ query: "kawa" })).toEqual(["biuro/kawa"]);
  });

  it("preserves Polish diacritics and typo matches with ranking enabled", async () => {
    await desk.changes.transact(A, "sleep", "set salience", async (scope) => {
      await scope.setSalience("finanse/fakturowanie", 0.9);
    });
    expect(await ids({ query: "lodzi" })).toEqual(["finanse/fakturowanie"]);
    expect(await ids({ query: "ksiegowsc" })).toEqual(["finanse/fakturowanie"]);
    expect(await ids({ query: "rabatow" })).toEqual(["sprzedaz/rabaty"]);
  });
});

describe("salience-aware ranking", () => {
  it("matches v0.1 boost-disabled lexical order when all salience is 0.5 and reads are 0", async () => {
    await desk.changes.writeBatch(A, [
      {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing policy",
        description: "How we price enterprise deals",
        body: "Discounts above 10% require approval.",
      },
      {
        id: "customers/acme",
        type: "Customer",
        title: "ACME Corp",
        description: "Pricing negotiations in progress",
        body: "Key account with custom tier.",
      },
      {
        id: "company/handbook",
        type: "Guide",
        title: "Employee handbook",
        body: "General handbook that mentions pricing once in passing.",
      },
      {
        id: "sales/faq",
        type: "Note",
        title: "Sales FAQ",
        body: "Common questions about pricing and quotes.",
      },
    ]);

    for (const query of ["pricing", "pricing approval", "pricng"]) {
      const boosted = await search.search({ query });
      const lexical = await search.search({ query }, { applyRankingBoost: false });
      expect(boosted.hits.map((h) => h.id)).toEqual(lexical.hits.map((h) => h.id));
    }
  });

  it("lifts high-salience over equally relevant low-salience without overtaking a clearly stronger lexical match", async () => {
    // Concrete fixture:
    // - `guides/discount-policy` is the clear lexical match (title + description + body for both terms).
    // - 10 intermediate docs match `discount` in title/body so weak body-only mentions sit meaningfully lower in RRF.
    // - `notes/alpha-ref` and `notes/beta-ref` have identical weak body-only mentions of `discount`
    //   (lexically `notes/alpha-ref` wins by deterministic id tie-break).
    const filler = Array.from({ length: 10 }, (_, i) => ({
      id: `guides/discount-${String(i).padStart(2, "0")}`,
      type: "Guide",
      title: `Discount guide ${i}`,
      body: `Standard discount details for tier ${i}.`,
    }));
    await desk.changes.writeBatch(A, [
      {
        id: "guides/discount-policy",
        type: "Policy",
        title: "Discount approval policy",
        description: "Official discount approval rules",
        body: "Every discount approval request above 10% goes to Patryk.",
      },
      ...filler,
      {
        id: "notes/alpha-ref",
        type: "Note",
        title: "Misc memo",
        body: "Unrelated update mentioning discount once.",
      },
      {
        id: "notes/beta-ref",
        type: "Note",
        title: "Misc memo",
        body: "Unrelated update mentioning discount once.",
      },
    ]);

    const lexical = await search.search({ query: "discount approval", limit: 20 });
    const lexicalIds = lexical.hits.map((h) => h.id);
    expect(lexicalIds[0]).toBe("guides/discount-policy");
    expect(lexicalIds.indexOf("notes/alpha-ref")).toBeLessThan(
      lexicalIds.indexOf("notes/beta-ref"),
    );

    // Raise salience of beta-ref to 1.0 and lower alpha-ref to 0.1; keep strong match at default 0.5
    await desk.changes.transact(A, "sleep", "adjust salience", async (scope) => {
      await scope.setSalience("notes/alpha-ref", 0.1);
      await scope.setSalience("notes/beta-ref", 1.0);
    });

    const ranked = await search.search({ query: "discount approval", limit: 20 });
    const rankedIds = ranked.hits.map((h) => h.id);
    // High-salience beta-ref moves above equally relevant low-salience alpha-ref
    expect(rankedIds.indexOf("notes/beta-ref")).toBeLessThan(rankedIds.indexOf("notes/alpha-ref"));
    // Strong lexical match stays #1 even against max-salience weak match
    expect(rankedIds[0]).toBe("guides/discount-policy");
  });

  it("gives a small lift to heavily read concepts", async () => {
    await desk.changes.writeBatch(A, [
      {
        id: "notes/alpha-read",
        type: "Note",
        title: "Quarterly checklist",
        body: "Steps for quarterly reconciliation.",
      },
      {
        id: "notes/beta-read",
        type: "Note",
        title: "Quarterly checklist",
        body: "Steps for quarterly reconciliation.",
      },
    ]);

    expect(await ids({ query: "reconciliation" })).toEqual(["notes/alpha-read", "notes/beta-read"]);

    for (let i = 0; i < 25; i++) {
      await desk.changes.read({ ids: ["notes/beta-read"] });
    }
    await desk.changes.flushReadStats();

    const { hits } = await search.search({ query: "reconciliation" });
    expect(hits.map((h) => h.id)).toEqual(["notes/beta-read", "notes/alpha-read"]);
    const top = hits[0]?.score ?? 0;
    const second = hits[1]?.score ?? 1;
    expect(top / second).toBeGreaterThan(1);
    expect(top / second).toBeLessThanOrEqual(1.15);
  });

  it("gives a bounded recency lift to more recently updated concepts", async () => {
    await desk.changes.write(A, {
      id: "notes/alpha-old",
      type: "Note",
      title: "Deployment runbook",
      body: "Standard deployment procedure.",
    });
    desk.clock.advance(60 * 86_400_000);
    await desk.changes.write(A, {
      id: "notes/beta-new",
      type: "Note",
      title: "Deployment runbook",
      body: "Standard deployment procedure.",
    });

    const { hits } = await search.search({ query: "deployment" });
    expect(hits.map((h) => h.id)).toEqual(["notes/beta-new", "notes/alpha-old"]);
  });

  it("keeps as_of search neutral and unchanged regardless of later salience and reads", async () => {
    await desk.changes.writeBatch(A, [
      {
        id: "notes/alpha-hist",
        type: "Note",
        title: "Vendor checklist",
        body: "Vendor onboarding requirements.",
      },
      {
        id: "notes/beta-hist",
        type: "Note",
        title: "Vendor checklist",
        body: "Vendor onboarding requirements.",
      },
    ]);

    // Mutate current salience & reads heavily in favor of beta-hist
    await desk.changes.transact(A, "sleep", "salience shift", async (scope) => {
      await scope.setSalience("notes/alpha-hist", 0.05);
      await scope.setSalience("notes/beta-hist", 1.0);
    });
    for (let i = 0; i < 40; i++) {
      await desk.changes.read({ ids: ["notes/beta-hist"] });
    }
    await desk.changes.flushReadStats();

    // Current search flips to beta-hist first
    expect(await ids({ query: "onboarding" })).toEqual(["notes/beta-hist", "notes/alpha-hist"]);

    // Historical as_of search stays neutral (identical to boost-disabled ordering & scores)
    const asOfRanked = await search.search({ query: "onboarding", as_of: "c-1" });
    const asOfUnboosted = await search.search(
      { query: "onboarding", as_of: "c-1" },
      { applyRankingBoost: false },
    );
    expect(asOfRanked).toEqual(asOfUnboosted);
    expect(asOfRanked.hits.map((h) => h.id)).toEqual(["notes/alpha-hist", "notes/beta-hist"]);
  });
});
