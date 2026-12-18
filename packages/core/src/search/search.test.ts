import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACL_SQL_MAX_RULES, aclReadableConceptSql, createAclView } from "../acl/index.js";
import { createDesk } from "../desk.js";
import type { SqlValue, Storage } from "../storage/types.js";
import { createTestDesk, isPostgresTestDialect, type TestDesk } from "../testing.js";
import {
  makeSnippet,
  parseQuery,
  reciprocalRankFusion,
  stemPrefix,
  trigramCoverage,
} from "./query.js";
import { ftsTrigramRetriever, type Retriever, SearchService } from "./search-service.js";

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

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(isPostgresTestDialect())("ranks title over description over body", async () => {
    expect(await ids({ query: "pricing" })).toEqual([
      "company/pricing",
      "customers/acme",
      "company/handbook",
    ]);
  });

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(isPostgresTestDialect())("returns README hit fields with snippets", async () => {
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

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(isPostgresTestDialect())("hides drafts by default and archived always", async () => {
    expect(await ids({ query: "pricing" })).not.toContain("company/draft-ideas");
    expect(await ids({ query: "pricing", include_drafts: true })).toContain("company/draft-ideas");
    expect(await ids({ query: "obsolete", include_drafts: true })).toEqual([]);
  });

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(isPostgresTestDialect())(
    "filters by type, tags and under, and honours limit",
    async () => {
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
    },
  );

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(isPostgresTestDialect())(
    "matches partial words and typos through trigrams",
    async () => {
      expect(await ids({ query: "approvel" })).toEqual(["company/pricing"]);
      expect(await ids({ query: "negotiat" })).toEqual(["customers/acme"]);
      expect(await ids({ query: "zebra" })).toEqual([]);
      expect(await ids({ query: "" })).toEqual([]);
    },
  );

  // Deferred to #63 (PostgreSQL FTS)
  it.skipIf(isPostgresTestDialect())("does not find deleted or replaced text", async () => {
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

// Deferred to #63 (PostgreSQL FTS)
describe.skipIf(isPostgresTestDialect())("Polish fixture", () => {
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

// Deferred to #63 (PostgreSQL FTS)
describe.skipIf(isPostgresTestDialect())("salience-aware ranking", () => {
  it("matches v0.1 boost-disabled lexical order for uniform ages at default salience and zero reads, and with mixed ages reorders equal base scores only", async () => {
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
      expect(boosted.hits.map((h) => h.score)).toEqual(lexical.hits.map((h) => h.score));
    }

    // With mixed ages (still default salience 0.5, reads 0):
    // 1) Distinct base scores keep v0.1 boost-disabled order even when the weaker doc is newer.
    desk.clock.advance(90 * 86_400_000);
    await desk.changes.write(A, {
      id: "notes/fresh-pricing-note",
      type: "Note",
      title: "Fresh weekly note",
      body: "Briefly mentioned pricing during standup.",
    });
    const mixedDistinctBoosted = await search.search({ query: "pricing" });
    const mixedDistinctLexical = await search.search(
      { query: "pricing" },
      { applyRankingBoost: false },
    );
    expect(mixedDistinctBoosted.hits.map((h) => h.id)).toEqual(
      mixedDistinctLexical.hits.map((h) => h.id),
    );
    expect(mixedDistinctBoosted.hits[0]?.id).toBe("company/pricing");

    // 2) Equal base scores with different ages may be reordered by the recency tie-breaker.
    await desk.changes.write(A, {
      id: "notes/tie-age-alpha",
      type: "Note",
      title: "Budget protocol",
      body: "Standard budget protocol steps.",
    });
    desk.clock.advance(60 * 86_400_000);
    await desk.changes.write(A, {
      id: "notes/tie-age-beta",
      type: "Note",
      title: "Budget protocol",
      body: "Standard budget protocol steps.",
    });
    const tieLexical = await search.search({ query: "budget" }, { applyRankingBoost: false });
    expect(tieLexical.hits.map((h) => h.id)).toEqual(["notes/tie-age-alpha", "notes/tie-age-beta"]);
    expect(tieLexical.hits[0]?.score).toBe(tieLexical.hits[1]?.score);

    const tieBoosted = await search.search({ query: "budget" });
    expect(tieBoosted.hits.map((h) => h.id)).toEqual(["notes/tie-age-beta", "notes/tie-age-alpha"]);
    expect(tieBoosted.hits.map((h) => h.score)).toEqual(tieLexical.hits.map((h) => h.score));
  });

  it("reorders exact base-score ties (identical documents) by salience while keeping base RRF scores", async () => {
    await desk.changes.writeBatch(A, [
      {
        id: "notes/tie-alpha",
        type: "Note",
        title: "Escalation guide",
        body: "Escalation procedure for critical incidents.",
      },
      {
        id: "notes/tie-beta",
        type: "Note",
        title: "Escalation guide",
        body: "Escalation procedure for critical incidents.",
      },
    ]);

    const boostOff = await search.search({ query: "escalation" }, { applyRankingBoost: false });
    expect(boostOff.hits.map((h) => h.id)).toEqual(["notes/tie-alpha", "notes/tie-beta"]);
    expect(boostOff.hits[0]?.score).toBe(boostOff.hits[1]?.score);

    await desk.changes.transact(A, "sleep", "raise beta salience", async (scope) => {
      await scope.setSalience("notes/tie-alpha", 0.1);
      await scope.setSalience("notes/tie-beta", 1.0);
    });

    const boostOn = await search.search({ query: "escalation" });
    expect(boostOn.hits.map((h) => h.id)).toEqual(["notes/tie-beta", "notes/tie-alpha"]);
    expect(boostOn.hits.map((h) => h.score)).toEqual(boostOff.hits.map((h) => h.score));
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

  it("breaks equal base-score ties in favor of heavily read concepts while keeping base RRF scores", async () => {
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

    const boostOff = await search.search({ query: "reconciliation" }, { applyRankingBoost: false });
    expect(boostOff.hits.map((h) => h.id)).toEqual(["notes/alpha-read", "notes/beta-read"]);
    expect(boostOff.hits[0]?.score).toBe(boostOff.hits[1]?.score);

    for (let i = 0; i < 25; i++) {
      await desk.changes.read({ ids: ["notes/beta-read"] });
    }
    await desk.changes.flushReadStats();

    const { hits } = await search.search({ query: "reconciliation" });
    expect(hits.map((h) => h.id)).toEqual(["notes/beta-read", "notes/alpha-read"]);
    // Reported hit scores remain the base RRF score (boost never mutates scores).
    expect(hits[0]?.score).toBe(hits[1]?.score);
    expect(hits[0]?.score).toBe(boostOff.hits[0]?.score);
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

  it("public-read draft fallback uses neutral stats and published timestamp so private draft reads cannot shift order", async () => {
    desk.clock.set("2026-10-01T09:00:00.000Z");
    await desk.changes.writeBatch(A, [
      {
        id: "guides/alpha",
        type: "Guide",
        title: "Onboarding overview",
        body: "Standard onboarding checklist.",
      },
      {
        id: "guides/beta",
        type: "Guide",
        title: "Onboarding overview",
        body: "Standard onboarding checklist.",
      },
    ]);

    // Raise salience on beta while published, then turn beta into a draft later and read it 60 times
    await desk.changes.transact(A, "sleep", "beta salience", async (scope) => {
      await scope.setSalience("guides/beta", 1.0);
    });
    desk.clock.set("2026-12-01T09:00:00.000Z");
    await desk.changes.write(A, {
      id: "guides/beta",
      type: "Guide",
      title: "Onboarding draft v2",
      status: "draft",
      body: "Private draft onboarding rewrite.",
      expected_version: 1,
    });
    for (let i = 0; i < 60; i++) {
      await desk.changes.read({ ids: ["guides/beta"] });
    }
    await desk.changes.flushReadStats();

    // Anonymous/excludeDrafts search sees alpha (FTS) and beta's published revision (fallback),
    // which tie in base RRF score (2/61 each). Fallback beta uses neutral salience (0.5),
    // reads 0, no last_read_at, and published timestamp (2026-10-01), so alpha stays first.
    const anon = await search.search({ query: "onboarding" }, { excludeDrafts: true });
    const anonOff = await search.search(
      { query: "onboarding" },
      { excludeDrafts: true, applyRankingBoost: false },
    );
    expect(anon.hits.map((h) => h.id)).toEqual(["guides/alpha", "guides/beta"]);
    expect(anon.hits[0]?.score).toBe(anon.hits[1]?.score);
    expect(anon.hits.map((h) => h.id)).toEqual(anonOff.hits.map((h) => h.id));

    // Also verify fallback recency uses the published revision's timestamp (not the draft edit time):
    // publish delta AFTER gamma, then turn gamma into a draft even later -> delta stays ahead of gamma.
    desk.clock.set("2026-10-01T09:00:00.000Z");
    await desk.changes.write(A, {
      id: "guides/gamma",
      type: "Guide",
      title: "Incident runbook",
      body: "Standard incident runbook.",
    });
    desk.clock.set("2026-10-20T09:00:00.000Z");
    await desk.changes.write(A, {
      id: "guides/delta",
      type: "Guide",
      title: "Incident runbook",
      body: "Standard incident runbook.",
    });
    desk.clock.set("2026-12-01T09:00:00.000Z");
    await desk.changes.write(A, {
      id: "guides/gamma",
      type: "Guide",
      title: "Incident draft",
      status: "draft",
      body: "Private draft incident runbook.",
      expected_version: 1,
    });
    const recencyAnon = await search.search({ query: "incident" }, { excludeDrafts: true });
    expect(recencyAnon.hits.map((h) => h.id)).toEqual(["guides/delta", "guides/gamma"]);
    expect(recencyAnon.hits[0]?.score).toBe(recencyAnon.hits[1]?.score);
  });
});

// Deferred to #63 (PostgreSQL FTS)
describe.skipIf(isPostgresTestDialect())(
  "lexical dominance regressions (Probierz QA fixtures)",
  () => {
    async function setExtremeSignals(weakenedId: string, favoredId: string): Promise<void> {
      await desk.changes.transact(A, "sleep", "extreme salience", async (scope) => {
        await scope.setSalience(weakenedId, 0.0);
        await scope.setSalience(favoredId, 1.0);
      });
      for (let i = 0; i < 50; i++) {
        await desk.changes.read({ ids: [favoredId] });
      }
      await desk.changes.flushReadStats();
    }

    for (const withBackground of [false, true]) {
      const suffix = withBackground ? " (+ 6 background docs)" : "";

      it(`pair 1: title match "Invoice process" stays ahead of body-only "Weekly notes"${suffix}`, async () => {
        desk.clock.set("2026-06-01T09:00:00.000Z");
        await desk.changes.write(A, {
          id: "x/invoice-process",
          type: "Policy",
          title: "Invoice process",
          description: "How to process an invoice",
          body: "Every invoice goes through finance review.",
        });
        desk.clock.set("2026-12-01T09:00:00.000Z");
        const batch = [
          ...(withBackground
            ? Array.from({ length: 6 }, (_, i) => ({
                id: `f/invoice-${i}`,
                type: "Note",
                title: `Finance log ${i}`,
                body: `Invoice logged for batch ${i}.`,
              }))
            : []),
          {
            id: "y/weekly-notes",
            type: "Note",
            title: "Weekly notes",
            body: "Long notes about many topics, an invoice was mentioned once in passing among other things like hiring, roadmap and travel.",
          },
        ];
        await desk.changes.writeBatch(A, batch);

        // Default salience 0.5 vs 1.0 first
        await desk.changes.transact(A, "sleep", "salience 0.5 vs 1.0", async (scope) => {
          await scope.setSalience("y/weekly-notes", 1.0);
        });
        const midOn = await search.search({ query: "invoice", limit: 50 });
        const midOff = await search.search(
          { query: "invoice", limit: 50 },
          { applyRankingBoost: false },
        );
        expect(midOn.hits.map((h) => h.id)).toEqual(midOff.hits.map((h) => h.id));
        expect(midOn.hits[0]?.id).toBe("x/invoice-process");

        // Extreme opposing signals: old + salience 0 + 0 reads vs fresh + salience 1 + 50 reads
        await setExtremeSignals("x/invoice-process", "y/weekly-notes");
        const on = await search.search({ query: "invoice", limit: 50 });
        const off = await search.search(
          { query: "invoice", limit: 50 },
          { applyRankingBoost: false },
        );
        expect(on.hits.map((h) => h.id)).toEqual(off.hits.map((h) => h.id));
        expect(on.hits[0]?.id).toBe("x/invoice-process");
        expect(on.hits.map((h) => h.id).indexOf("x/invoice-process")).toBeLessThan(
          on.hits.map((h) => h.id).indexOf("y/weekly-notes"),
        );
      });

      it(`pair 2: two-term "Discount approval" stays ahead of single-term memo${suffix}`, async () => {
        desk.clock.set("2026-06-01T09:00:00.000Z");
        await desk.changes.write(A, {
          id: "x/discount-approval",
          type: "Policy",
          title: "Discount approval",
          description: "Discount approval rules",
          body: "Discount approval is required above 10%.",
        });
        desk.clock.set("2026-12-01T09:00:00.000Z");
        const batch = [
          ...(withBackground
            ? Array.from({ length: 6 }, (_, i) => ({
                id: `f/discount-${i}`,
                type: "Note",
                title: `Discount case ${i}`,
                body: `Discount applied for account ${i}.`,
              }))
            : []),
          {
            id: "y/discount-memo",
            type: "Note",
            title: "Memo",
            body: "A discount was given to ACME.",
          },
        ];
        await desk.changes.writeBatch(A, batch);

        await setExtremeSignals("x/discount-approval", "y/discount-memo");
        const on = await search.search({ query: "discount approval", limit: 50 });
        const off = await search.search(
          { query: "discount approval", limit: 50 },
          { applyRankingBoost: false },
        );
        expect(on.hits.map((h) => h.id)).toEqual(off.hits.map((h) => h.id));
        expect(on.hits[0]?.id).toBe("x/discount-approval");
        expect(on.hits.map((h) => h.id).indexOf("x/discount-approval")).toBeLessThan(
          on.hits.map((h) => h.id).indexOf("y/discount-memo"),
        );
      });

      it(`pair 3: "Refund policy" keeps base position ahead of body-only "Misc"${suffix}`, async () => {
        desk.clock.set("2026-06-01T09:00:00.000Z");
        await desk.changes.write(A, {
          id: "x/refund-policy",
          type: "Policy",
          title: "Refund policy",
          description: "Official refund policy",
          body: "Refund within 30 days.",
        });
        desk.clock.set("2026-12-01T09:00:00.000Z");
        const batch = [
          ...(withBackground
            ? Array.from({ length: 6 }, (_, i) => ({
                id: `f/refund-${i}`,
                type: "Note",
                title: `Refund case ${i}`,
                body: `Refund handled for case ${i}.`,
              }))
            : []),
          {
            id: "y/misc",
            type: "Note",
            title: "Misc",
            body: "Something about a refund.",
          },
        ];
        await desk.changes.writeBatch(A, batch);

        await setExtremeSignals("x/refund-policy", "y/misc");
        const on = await search.search({ query: "refund policy", limit: 50 });
        const off = await search.search(
          { query: "refund policy", limit: 50 },
          { applyRankingBoost: false },
        );
        expect(on.hits.map((h) => h.id)).toEqual(off.hits.map((h) => h.id));
        expect(on.hits[0]?.id).toBe("x/refund-policy");
        expect(on.hits[on.hits.length - 1]?.id).toBe("y/misc");
      });

      it(`pair 4: 90-day-old "Discount policy" never drops below fresh weak memo${suffix}`, async () => {
        desk.clock.set("2026-09-01T09:00:00.000Z");
        await desk.changes.write(A, {
          id: "old/discount-policy",
          type: "Policy",
          title: "Discount policy",
          description: "Discount approval rules",
          body: "Every discount needs approval.",
        });
        desk.clock.set("2026-12-01T09:00:00.000Z");
        await desk.changes.writeBatch(A, [
          ...(withBackground
            ? Array.from({ length: 6 }, (_, i) => ({
                id: `f/bg-${i}`,
                type: "Note",
                title: `Discount log ${i}`,
                body: `Routine discount entry ${i}.`,
              }))
            : []),
          {
            id: "new/memo",
            type: "Note",
            title: "Weekly memo",
            body: "We talked about a discount today.",
          },
          {
            id: "new/discount-faq",
            type: "Note",
            title: "Discount FAQ",
            body: "Short discount questions.",
          },
        ]);

        // Recency alone (salience 0.5, reads 0)
        for (const query of ["discount", "discount approval"]) {
          const on = await search.search({ query, limit: 50 });
          const off = await search.search({ query, limit: 50 }, { applyRankingBoost: false });
          const onIds = on.hits.map((h) => h.id);
          const offIds = off.hits.map((h) => h.id);
          expect(onIds.indexOf("old/discount-policy")).toBeLessThan(onIds.indexOf("new/memo"));
          expect(onIds).toEqual(offIds);
        }

        // Extreme opposing signals (old + sal 0 + 0 reads vs fresh + sal 1 + 50 reads)
        await setExtremeSignals("old/discount-policy", "new/memo");
        for (const query of ["discount", "discount approval"]) {
          const on = await search.search({ query, limit: 50 });
          const off = await search.search({ query, limit: 50 }, { applyRankingBoost: false });
          const onIds = on.hits.map((h) => h.id);
          const offIds = off.hits.map((h) => h.id);
          expect(onIds.indexOf("old/discount-policy")).toBeLessThan(onIds.indexOf("new/memo"));
          expect(onIds).toEqual(offIds);
        }
      });
    }
  },
);

interface RecordedQuery {
  method: "all" | "get";
  sql: string;
  params: readonly SqlValue[];
  rows: unknown[];
}

function spyStorage(storage: Storage): { storage: Storage; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const wrapped: Storage = {
    dialect: storage.dialect,
    run: (sql, params) => storage.run(sql, params),
    async all<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []) {
      const rows = await storage.all<T>(sql, params);
      queries.push({ method: "all", sql, params: [...params], rows: [...rows] });
      return rows;
    },
    async get<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []) {
      const row = await storage.get<T>(sql, params);
      queries.push({
        method: "get",
        sql,
        params: [...params],
        rows: row === undefined ? [] : [row],
      });
      return row;
    },
    exec: (sql) => storage.exec(sql),
    transaction: (fn) => storage.transaction(fn),
    close: () => storage.close(),
  };
  return { storage: wrapped, queries };
}

// Deferred to #63 (PostgreSQL FTS)
describe.skipIf(isPostgresTestDialect())("SQL ACL filtering in SearchService", () => {
  it("filters hidden concepts inside SQL before LIMIT without returning hidden ids or bodies to JS", async () => {
    const hiddenDocs = Array.from({ length: 60 }, (_, i) => ({
      id: `secret/doc-${String(i).padStart(2, "0")}`,
      type: "Note",
      title: `Quarterly forecast ${i}`,
      description: `Confidential forecast details ${i}`,
      body: `Strong forecast forecast forecast match with hidden-secret-marker-${i}.`,
    }));
    await desk.changes.writeBatch(A, [
      ...hiddenDocs,
      {
        id: "pub/strong",
        type: "Note",
        title: "Public forecast summary",
        description: "Public forecast overview",
        body: "Visible forecast notes.",
      },
      {
        id: "pub/weak",
        type: "Note",
        title: "General memo",
        body: "Long general memo that mentions forecast once near the end.",
      },
    ]);

    const acl = createAclView("agent:scoped", [
      { actor: "agent:scoped", prefix: "", access: "none" },
      { actor: "agent:scoped", prefix: "pub/", access: "read" },
    ]);

    const spied = spyStorage(desk.storage);
    const spiedSearch = new SearchService({ storage: spied.storage, clock: desk.clock });

    const res = await spiedSearch.search({ query: "forecast", limit: 10 }, { acl });
    expect(res.hits.map((h) => h.id)).toEqual(["pub/strong", "pub/weak"]);

    // Every FTS query must include LIMIT and never return any hidden concept id or body to JS
    const ftsQueries = spied.queries.filter(
      (q) => q.sql.includes("concepts_fts") || q.sql.includes("concepts_fts_tri"),
    );
    expect(ftsQueries.length).toBe(2);
    for (const q of ftsQueries) {
      expect(q.sql).toMatch(/\bLIMIT\s+\?/i);
    }
    for (const q of spied.queries) {
      const serialized = JSON.stringify(q.rows);
      expect(serialized).not.toContain("secret/doc-");
      expect(serialized).not.toContain("hidden-secret-marker-");
    }

    // Negative case: all-deny actor sees nothing and DB never returns any hidden concept to JS
    const denyAcl = createAclView("agent:none", [
      { actor: "agent:none", prefix: "", access: "none" },
    ]);
    spied.queries.length = 0;
    const denyRes = await spiedSearch.search({ query: "forecast", limit: 10 }, { acl: denyAcl });
    expect(denyRes.hits).toEqual([]);
    for (const q of spied.queries) {
      const serialized = JSON.stringify(q.rows);
      expect(serialized).not.toContain("secret/doc-");
      expect(serialized).not.toContain("pub/strong");
      expect(serialized).not.toContain("hidden-secret-marker-");
    }
  });

  it("trigram path finds visible concepts even when >2*limit hidden concepts match first", async () => {
    // 210 hidden docs (> 2 * CANDIDATES = 200) match "approvel" (typo for "approval") strongly in title+body
    const hiddenDocs = Array.from({ length: 210 }, (_, i) => ({
      id: `secret/tri-${String(i).padStart(3, "0")}`,
      type: "Policy",
      title: `Approval policy ${i}`,
      description: `Approval workflow ${i}`,
      body: `Approval approval approval secret-tri-body-${i}.`,
    }));
    await desk.changes.writeBatch(A, [
      ...hiddenDocs,
      {
        id: "pub/tri-visible-1",
        type: "Note",
        title: "Misc notes",
        body: "Mentions approval once in the body.",
      },
      {
        id: "pub/tri-visible-2",
        type: "Note",
        title: "Approval checklist",
        body: "Visible approval checklist.",
      },
    ]);

    const acl = createAclView("agent:scoped", [
      { actor: "agent:scoped", prefix: "", access: "none" },
      { actor: "agent:scoped", prefix: "pub/", access: "read" },
    ]);

    // 1. Direct trigram retriever with small limit (limit=5, scan cap = 10 << 210 hidden docs)
    const spied = spyStorage(desk.storage);
    const trigram = ftsTrigramRetriever(spied.storage);
    const triIds = await trigram.retrieve({
      query: "approvel",
      terms: ["approvel"],
      filters: { statuses: ["published"], tags: [] },
      limit: 5,
      aclSql: aclReadableConceptSql(acl, "c.id"),
    });
    expect(triIds).toEqual(["pub/tri-visible-2", "pub/tri-visible-1"]);
    expect(spied.queries).toHaveLength(1);
    expect(spied.queries[0]?.sql).toMatch(/\bLIMIT\s+\?/i);
    expect(JSON.stringify(spied.queries[0]?.rows)).not.toContain("secret/tri-");
    expect(JSON.stringify(spied.queries[0]?.rows)).not.toContain("secret-tri-body-");

    // 2. Full SearchService with typo query (210 hidden > 2 * CANDIDATES)
    spied.queries.length = 0;
    const spiedSearch = new SearchService({ storage: spied.storage, clock: desk.clock });
    const res = await spiedSearch.search({ query: "approvel", limit: 10 }, { acl });
    expect(res.hits.map((h) => h.id)).toEqual(["pub/tri-visible-2", "pub/tri-visible-1"]);
    for (const q of spied.queries) {
      expect(JSON.stringify(q.rows)).not.toContain("secret/tri-");
      expect(JSON.stringify(q.rows)).not.toContain("secret-tri-body-");
    }
  });

  it("enforces D3 task-project visibility inside SQL search queries", async () => {
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    await fullDesk.actors.addActor("human:owner");
    await fullDesk.projects.projectCreate("human:owner", {
      slug: "hidden-proj",
      title: "Hidden Project",
      goal: "Confidential zephyr-project-needle",
    });
    await fullDesk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Public zephyr-project-needle",
    });
    const hiddenProjTask = await fullDesk.tasks.taskCreate("human:owner", {
      title: "Hidden Task zephyr-project-needle",
      body: "Secret D3 task body d3-secret-marker.",
      project: "projects/hidden-proj",
    });
    const openProjTask = await fullDesk.tasks.taskCreate("human:owner", {
      title: "Visible Task zephyr-project-needle",
      body: "Open project task body.",
      project: "projects/open-proj",
    });
    const standaloneTask = await fullDesk.tasks.taskCreate("human:owner", {
      title: "Standalone Task zephyr-project-needle",
      body: "Task without project.",
    });

    const acl = createAclView("agent:d3", [
      { actor: "agent:d3", prefix: "projects/hidden-proj", access: "none" },
    ]);

    const spied = spyStorage(desk.storage);
    const spiedSearch = new SearchService({ storage: spied.storage, clock: desk.clock });
    const res = await spiedSearch.search({ query: "zephyr-project-needle", limit: 20 }, { acl });
    const hitIds = res.hits.map((h) => h.id);
    expect(hitIds).toContain("projects/open-proj");
    expect(hitIds).toContain(openProjTask.id);
    expect(hitIds).toContain(standaloneTask.id);
    expect(hitIds).not.toContain("projects/hidden-proj");
    expect(hitIds).not.toContain(hiddenProjTask.id);

    // FTS queries and concepts queries must never return the D3-hidden task id or body
    const ftsAndConceptQueries = spied.queries.filter(
      (q) =>
        q.sql.includes("concepts_fts") ||
        q.sql.includes("concepts_fts_tri") ||
        q.sql.includes("FROM concepts"),
    );
    for (const q of ftsAndConceptQueries) {
      const serialized = JSON.stringify(q.rows);
      expect(serialized).not.toContain(hiddenProjTask.id);
      expect(serialized).not.toContain("projects/hidden-proj");
      expect(serialized).not.toContain("d3-secret-marker");
    }
  });

  it("keeps JS post-filter defense-in-depth for extraRetrievers and leaves no-ACL search unchanged", async () => {
    await desk.changes.writeBatch(A, [
      { id: "secret/alpha", type: "Note", title: "Alpha note", body: "Shared velvet-token." },
      { id: "pub/beta", type: "Note", title: "Beta note", body: "Shared velvet-token." },
    ]);

    // A naive third-party extraRetriever that ignores request.aclSql and request.isVisible
    const naiveExtra: Retriever = {
      name: "naive-extra",
      async retrieve() {
        return ["secret/alpha", "pub/beta"];
      },
    };
    const acl = createAclView("agent:scoped", [
      { actor: "agent:scoped", prefix: "secret/", access: "none" },
    ]);
    const withExtra = new SearchService({
      storage: desk.storage,
      clock: desk.clock,
      extraRetrievers: [naiveExtra],
    });
    const aclRes = await withExtra.search({ query: "velvet-token" }, { acl });
    expect(aclRes.hits.map((h) => h.id)).toEqual(["pub/beta"]);

    // No-ACL and read-only-ACL searches behave identically and do not add ACL SQL clauses
    const spied = spyStorage(desk.storage);
    const spiedSearch = new SearchService({ storage: spied.storage, clock: desk.clock });
    const noAcl = await spiedSearch.search({ query: "velvet-token" });
    expect(noAcl.hits.map((h) => h.id).sort()).toEqual(["pub/beta", "secret/alpha"]);
    expect(spied.queries.some((q) => q.sql.includes("FROM tasks"))).toBe(false);

    const readOnlyAcl = createAclView("agent:ro", [
      { actor: "agent:ro", prefix: "secret/", access: "read" },
    ]);
    spied.queries.length = 0;
    const roRes = await spiedSearch.search({ query: "velvet-token" }, { acl: readOnlyAcl });
    expect(roRes).toEqual(noAcl);
    expect(spied.queries.some((q) => q.sql.includes("FROM tasks"))).toBe(false);
  });

  it("falls back to unbounded JS-filtered FTS queries above ACL_SQL_MAX_RULES (200 and 12,000 rules) with identical hits", async () => {
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    await fullDesk.actors.addActor("human:owner");
    await fullDesk.projects.projectCreate("human:owner", {
      slug: "hidden-proj",
      title: "Hidden Project",
      goal: "Secret threshold-beacon approval",
    });
    await fullDesk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Visible threshold-beacon approval",
    });
    const hiddenProjTask = await fullDesk.tasks.taskCreate("human:owner", {
      title: "Hidden D3 task threshold-beacon",
      body: "D3 approval secret task.",
      project: "projects/hidden-proj",
    });
    const openProjTask = await fullDesk.tasks.taskCreate("human:owner", {
      title: "Visible task threshold-beacon",
      body: "Visible approval task.",
      project: "projects/open-proj",
    });

    const hiddenDocs = Array.from({ length: 40 }, (_, i) => ({
      id: `secret/doc-${String(i).padStart(2, "0")}`,
      type: "Note",
      title: `Secret threshold-beacon approval ${i}`,
      description: `Confidential approval details ${i}`,
      body: `Threshold-beacon threshold-beacon approval hidden-marker-${i}.`,
    }));
    await desk.changes.writeBatch(A, [
      ...hiddenDocs,
      {
        id: "pub/strong",
        type: "Note",
        title: "Public threshold-beacon summary",
        description: "Public approval overview",
        body: "Visible threshold-beacon and approval notes.",
      },
      {
        id: "pub/weak",
        type: "Note",
        title: "General memo",
        body: "Mentions threshold-beacon and approval once.",
      },
    ]);

    const makeScopedAcl = (actor: string, padRules: number, includeTasks = false) =>
      createAclView(actor, [
        { actor, prefix: "", access: "none" },
        { actor, prefix: "pub/", access: "read" },
        ...(includeTasks
          ? [
              { actor, prefix: "projects/open-proj", access: "read" as const },
              { actor, prefix: "tasks/", access: "read" as const },
            ]
          : []),
        ...Array.from({ length: padRules }, (_, i) => ({
          actor,
          prefix: `x/r${i}`,
          access: "read" as const,
        })),
      ]);

    const spied = spyStorage(desk.storage);
    const spiedSearch = new SearchService({ storage: spied.storage, clock: desk.clock });

    // Small-rule reference ACL (2 rules: '' none + pub/ read)
    const smallAcl = makeScopedAcl("agent:small", 0);
    const smallWord = await spiedSearch.search(
      { query: "threshold-beacon", limit: 10 },
      { acl: smallAcl },
    );
    const smallTri = await spiedSearch.search({ query: "approvel", limit: 10 }, { acl: smallAcl });
    expect(smallWord.hits.map((h) => h.id)).toEqual(["pub/strong", "pub/weak"]);
    expect(smallTri.hits.map((h) => h.id)).toEqual(["pub/strong", "pub/weak"]);

    // At threshold (exact ACL_SQL_MAX_RULES = 32): SQL predicate + LIMIT in FTS, SQL filter in loadCurrentAclVisibility
    const atThresholdAcl = makeScopedAcl("agent:at-32", ACL_SQL_MAX_RULES - 2);
    expect(atThresholdAcl.rules).toHaveLength(ACL_SQL_MAX_RULES);
    spied.queries.length = 0;
    const atWord = await spiedSearch.search(
      { query: "threshold-beacon", limit: 10 },
      { acl: atThresholdAcl },
    );
    expect(atWord).toEqual(smallWord);
    const atFts = spied.queries.filter(
      (q) => q.sql.includes("concepts_fts") || q.sql.includes("concepts_fts_tri"),
    );
    expect(atFts).toHaveLength(2);
    for (const q of atFts) {
      expect(q.sql).toContain("CASE WHEN");
      expect(q.sql).toMatch(/\bLIMIT\s+\?/i);
      expect(JSON.stringify(q.rows)).not.toContain("secret/doc-");
    }
    const atTasksQuery = spied.queries.find((q) => q.sql.includes("FROM tasks WHERE project_id"));
    expect(atTasksQuery?.sql).toContain("AND NOT (");

    // Above threshold: 33, 200, and 12,000 rules
    for (const padCount of [ACL_SQL_MAX_RULES - 1, 200, 12_000]) {
      const largeAcl = makeScopedAcl(`agent:large-${padCount}`, padCount);
      expect(largeAcl.rules.length).toBeGreaterThan(ACL_SQL_MAX_RULES);

      spied.queries.length = 0;
      const largeWord = await spiedSearch.search(
        { query: "threshold-beacon", limit: 10 },
        { acl: largeAcl },
      );
      expect(largeWord, `word hits mismatch for pad=${padCount}`).toEqual(smallWord);
      expect(largeWord.hits.some((h) => h.id.startsWith("secret/"))).toBe(false);

      const wordFts = spied.queries.filter(
        (q) => q.sql.includes("concepts_fts") || q.sql.includes("concepts_fts_tri"),
      );
      expect(wordFts).toHaveLength(2);
      for (const q of wordFts) {
        expect(q.sql).not.toMatch(/\bLIMIT\b/i);
        expect(q.sql).not.toContain("CASE WHEN");
      }
      const tasksQuery = spied.queries.find((q) => q.sql.includes("FROM tasks WHERE project_id"));
      expect(tasksQuery?.sql).toBe(
        "SELECT concept_id, project_id FROM tasks WHERE project_id IS NOT NULL",
      );

      // Typo/trigram query also matches small-rule ACL
      spied.queries.length = 0;
      const largeTri = await spiedSearch.search(
        { query: "approvel", limit: 10 },
        { acl: largeAcl },
      );
      expect(largeTri, `trigram hits mismatch for pad=${padCount}`).toEqual(smallTri);
      const triFts = spied.queries.filter(
        (q) => q.sql.includes("concepts_fts") || q.sql.includes("concepts_fts_tri"),
      );
      for (const q of triFts) {
        expect(q.sql).not.toMatch(/\bLIMIT\b/i);
      }
    }

    // D3 parity above threshold (12,000 rules with tasks/ + projects/open-proj)
    const smallD3 = makeScopedAcl("agent:d3-small", 0, true);
    const largeD3 = makeScopedAcl("agent:d3-large", 12_000, true);
    const smallD3Res = await spiedSearch.search(
      { query: "threshold-beacon", limit: 20 },
      { acl: smallD3 },
    );
    const largeD3Res = await spiedSearch.search(
      { query: "threshold-beacon", limit: 20 },
      { acl: largeD3 },
    );
    expect(largeD3Res).toEqual(smallD3Res);
    const d3HitIds = new Set(largeD3Res.hits.map((h) => h.id));
    expect(d3HitIds.has("pub/strong")).toBe(true);
    expect(d3HitIds.has("projects/open-proj")).toBe(true);
    expect(d3HitIds.has(openProjTask.id)).toBe(true);
    expect(d3HitIds.has("projects/hidden-proj")).toBe(false);
    expect(d3HitIds.has(hiddenProjTask.id)).toBe(false);
  });
});
