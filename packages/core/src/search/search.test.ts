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

describe("lexical dominance regressions (Probierz QA fixtures)", () => {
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
});
