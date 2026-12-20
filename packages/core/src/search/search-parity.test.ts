import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAclView } from "../acl/index.js";
import { createDesk } from "../desk.js";
import { createTestDesk, type TestDesk } from "../testing.js";
import { escapeLikePattern, pgExactTsQuery, pgStemTsQuery } from "./query.js";
import { SearchService } from "./search-service.js";

const ACTOR = "agent:parity";

/**
 * Shared cross-engine search ranking parity contract thresholds enforced on both
 * SQLite (FTS5 unicode61 + trigram) and PostgreSQL (simple tsvector + pg_trgm).
 *
 * Tie-order tolerance: when multiple concepts have equal lexical relevance (equal
 * RRF scores), ordering is deterministically broken by salience/recency/usage boost
 * and then binary `id ASC`; for top-3 and top-K set recall, recall is evaluated as
 * set membership over the expected relevant hits so minor engine-specific score
 * differences among secondary hits do not cause brittle flakes while top-1 accuracy
 * and recall stay strictly verified.
 */
export const PARITY_THRESHOLDS = {
  /** Fraction of golden queries whose #1 hit matches the expected top-1 (or allowed tie group). */
  top1ExactRate: 1.0,
  /** Average recall of expected top-3 hits inside the returned top-3 hits. */
  top3Recall: 1.0,
  /** Average recall of expected relevant hits inside the returned top-K hits. */
  topKSetRecall: 1.0,
} as const;

interface GoldenDoc {
  id: string;
  type: string;
  title: string;
  description?: string;
  tags?: string[];
  body: string;
}

const GOLDEN_CORPUS: readonly GoldenDoc[] = [
  // Polish diacritics & inflection
  {
    id: "pl/pangram-test",
    type: "Note",
    title: "Zażółć gęślą jaźń — test kodowania",
    description: "Weryfikacja polskich znaków diakrytycznych",
    tags: ["polski", "unicode", "diakrytyki"],
    body: "Zażółć gęślą jaźń oraz źdźbło trawy. Sprawdzamy poprawne składanie znaków UTF-8.",
  },
  {
    id: "pl/wspoldzielony-dostep",
    type: "Guide",
    title: "Współdzielony rejestr wiedzy",
    description: "Zasady współdzielenia przestrzeni roboczej",
    tags: ["wspolpraca", "dostep"],
    body: "Współdzielony system pozwala zespołom synchronizować notatki, zadania i ustalenia.",
  },
  {
    id: "pl/zarzadzanie-ryzykiem",
    type: "Process",
    title: "Zarządzanie ryzykiem projektowym",
    description: "Proces zarządzania incydentami i eskalacją",
    tags: ["zarzadzanie", "operacje"],
    body: "Regularne zarządzanie ryzykiem ogranicza opóźnienia w dostawach produkcyjnych.",
  },
  {
    id: "pl/lodz-biuro",
    type: "Note",
    title: "Biuro w Łodzi",
    description: "Adres i zasady pracy oddziału Łódź",
    tags: ["biuro", "lodz"],
    body: "Oddział w Łodzi obsługuje księgowość oraz lokalne spotkania z partnerami.",
  },
  {
    id: "pl/platnosci",
    type: "Policy",
    title: "Płatności i rozliczenia",
    description: "Harmonogram płatności dla dostawców",
    tags: ["finanse", "platnosci"],
    body: "Wszystkie płatności powyżej progu wymagają akceptacji dyrektora finansowego.",
  },
  {
    id: "pl/faktury",
    type: "Process",
    title: "Faktury VAT i korekty",
    description: "Wystawianie faktur oraz not korygujących",
    tags: ["finanse", "faktury"],
    body: "Każda faktura zawiera numer zamówienia. Korekty faktur archiwizujemy w systemie.",
  },
  {
    id: "pl/rabaty",
    type: "Policy",
    title: "Rabaty handlowe",
    description: "Progi rabatowe dla klientów B2B",
    tags: ["sprzedaz", "rabaty"],
    body: "Standardowy rabat wynosi 10%. Wyższe rabaty zatwierdza zarząd po analizie marży.",
  },
  // Field-weight contrast: title > description > tags > body for "telemetry"
  {
    id: "eng/telemetry-title",
    type: "Guide",
    title: "Telemetry architecture",
    description: "Core observability overview",
    tags: ["platform"],
    body: "Metrics and traces collected across backend services.",
  },
  {
    id: "eng/telemetry-desc",
    type: "Guide",
    title: "Platform observability",
    description: "Telemetry ingestion pipeline rules",
    tags: ["platform"],
    body: "Events flow through buffered ingestion queues.",
  },
  {
    id: "eng/telemetry-tag",
    type: "Guide",
    title: "Service instrumentation",
    description: "Runtime metrics collection",
    tags: ["telemetry", "ops"],
    body: "Counters track request latency percentiles across workers.",
  },
  {
    id: "eng/telemetry-body",
    type: "Note",
    title: "Operations handbook",
    description: "Daily runbook for on-call engineers",
    tags: ["ops"],
    body: "General operational checklist covering on-call handoffs; telemetry is briefly referenced in appendix B.",
  },
  // Multi-word, substring, and fuzzy/typo English targets
  {
    id: "eng/deployment-checklist",
    type: "Process",
    title: "Deployment checklist",
    description: "Production release verification steps",
    tags: ["release", "devops"],
    body: "Before deployment, apply database migrations, verify rollback snapshots, and inspect health probes.",
  },
  {
    id: "eng/authentication-guide",
    type: "Guide",
    title: "Authentication and bearer tokens",
    description: "How API authentication validates caller credentials",
    tags: ["security", "auth"],
    body: "Bearer tokens are hashed with SHA-256 and scoped by path-prefix access rules.",
  },
  {
    id: "eng/incident-postmortem",
    type: "Process",
    title: "Incident postmortem template",
    description: "Blameless review after production incidents",
    tags: ["reliability", "ops"],
    body: "Document timeline, root cause, mitigation, and follow-up action items after each outage.",
  },
  // Exact-tie pair for salience/recency/reads tie-breaking parity
  {
    id: "parity/tie-alpha",
    type: "Note",
    title: "Quaternion calibration",
    body: "Deterministic quaternion calibration sequence.",
  },
  {
    id: "parity/tie-beta",
    type: "Note",
    title: "Quaternion calibration",
    body: "Deterministic quaternion calibration sequence.",
  },
];

interface GoldenQueryCase {
  label: string;
  query: string;
  /** Acceptable top-1 concept id(s) (multiple entries express an explicit tie group). */
  expectedTop1: readonly string[];
  /** Concept ids expected to appear in the returned top-3 hits. */
  expectedTop3: readonly string[];
  /** Concept ids expected to appear in the returned top-K hits. */
  expectedTopK: readonly string[];
  limit?: number;
}

const GOLDEN_QUERIES: readonly GoldenQueryCase[] = [
  // Polish diacritics (native + ASCII-folded)
  {
    label: "Polish pangram with diacritics",
    query: "zażółć gęślą jaźń",
    expectedTop1: ["pl/pangram-test"],
    expectedTop3: ["pl/pangram-test"],
    expectedTopK: ["pl/pangram-test"],
  },
  {
    label: "Polish pangram ASCII-folded",
    query: "zazolc gesla jazn",
    expectedTop1: ["pl/pangram-test"],
    expectedTop3: ["pl/pangram-test"],
    expectedTopK: ["pl/pangram-test"],
  },
  {
    label: "Polish współdzielony folded",
    query: "wspoldzielony",
    expectedTop1: ["pl/wspoldzielony-dostep"],
    expectedTop3: ["pl/wspoldzielony-dostep"],
    expectedTopK: ["pl/wspoldzielony-dostep"],
  },
  {
    label: "Polish zarządzanie folded",
    query: "zarzadzanie",
    expectedTop1: ["pl/zarzadzanie-ryzykiem"],
    expectedTop3: ["pl/zarzadzanie-ryzykiem"],
    expectedTopK: ["pl/zarzadzanie-ryzykiem"],
  },
  {
    label: "Polish Łódź with diacritics",
    query: "Łódź",
    expectedTop1: ["pl/lodz-biuro"],
    expectedTop3: ["pl/lodz-biuro"],
    expectedTopK: ["pl/lodz-biuro"],
  },
  {
    label: "Polish Łódź ASCII-folded",
    query: "lodz",
    expectedTop1: ["pl/lodz-biuro"],
    expectedTop3: ["pl/lodz-biuro"],
    expectedTopK: ["pl/lodz-biuro"],
  },
  {
    label: "Polish płatności folded",
    query: "platnosci",
    expectedTop1: ["pl/platnosci"],
    expectedTop3: ["pl/platnosci"],
    expectedTopK: ["pl/platnosci"],
  },
  {
    label: "Polish faktura inflected form",
    query: "faktura",
    expectedTop1: ["pl/faktury"],
    expectedTop3: ["pl/faktury"],
    expectedTopK: ["pl/faktury"],
  },
  {
    label: "Polish rabat inflected form",
    query: "rabat",
    expectedTop1: ["pl/rabaty"],
    expectedTop3: ["pl/rabaty"],
    expectedTopK: ["pl/rabaty"],
  },
  // Field-weight contrast (title > description > tags > body)
  {
    label: "Field-weight contrast for telemetry",
    query: "telemetry",
    expectedTop1: ["eng/telemetry-title"],
    expectedTop3: ["eng/telemetry-title", "eng/telemetry-desc", "eng/telemetry-tag"],
    expectedTopK: [
      "eng/telemetry-title",
      "eng/telemetry-desc",
      "eng/telemetry-tag",
      "eng/telemetry-body",
    ],
    limit: 10,
  },
  // Tag queries
  {
    label: "Tag match (Polish)",
    query: "diakrytyki",
    expectedTop1: ["pl/pangram-test"],
    expectedTop3: ["pl/pangram-test"],
    expectedTopK: ["pl/pangram-test"],
  },
  {
    label: "Tag match (English)",
    query: "devops",
    expectedTop1: ["eng/deployment-checklist"],
    expectedTop3: ["eng/deployment-checklist"],
    expectedTopK: ["eng/deployment-checklist"],
  },
  // Multi-word queries
  {
    label: "Multi-word deployment rollback",
    query: "deployment rollback",
    expectedTop1: ["eng/deployment-checklist"],
    expectedTop3: ["eng/deployment-checklist"],
    expectedTopK: ["eng/deployment-checklist"],
  },
  {
    label: "Multi-word bearer authentication",
    query: "bearer authentication",
    expectedTop1: ["eng/authentication-guide"],
    expectedTop3: ["eng/authentication-guide"],
    expectedTopK: ["eng/authentication-guide"],
  },
  {
    label: "Multi-word incident postmortem",
    query: "incident postmortem",
    expectedTop1: ["eng/incident-postmortem"],
    expectedTop3: ["eng/incident-postmortem"],
    expectedTopK: ["eng/incident-postmortem"],
  },
  // Substring queries
  {
    label: "Substring authenticat",
    query: "authenticat",
    expectedTop1: ["eng/authentication-guide"],
    expectedTop3: ["eng/authentication-guide"],
    expectedTopK: ["eng/authentication-guide"],
  },
  {
    label: "Substring postmort",
    query: "postmort",
    expectedTop1: ["eng/incident-postmortem"],
    expectedTop3: ["eng/incident-postmortem"],
    expectedTopK: ["eng/incident-postmortem"],
  },
  {
    label: "Substring Polish wspoldziel",
    query: "wspoldziel",
    expectedTop1: ["pl/wspoldzielony-dostep"],
    expectedTop3: ["pl/wspoldzielony-dostep"],
    expectedTopK: ["pl/wspoldzielony-dostep"],
  },
  // Typo / fuzzy queries
  {
    label: "Typo deploymnet",
    query: "deploymnet",
    expectedTop1: ["eng/deployment-checklist"],
    expectedTop3: ["eng/deployment-checklist"],
    expectedTopK: ["eng/deployment-checklist"],
  },
  {
    label: "Typo authentcation",
    query: "authentcation",
    expectedTop1: ["eng/authentication-guide"],
    expectedTop3: ["eng/authentication-guide"],
    expectedTopK: ["eng/authentication-guide"],
  },
  {
    label: "Typo Polish platnosic",
    query: "platnosic",
    expectedTop1: ["pl/platnosci"],
    expectedTop3: ["pl/platnosci"],
    expectedTopK: ["pl/platnosci"],
  },
  // Exact-tie pair
  {
    label: "Equal-score tie group for quaternion",
    query: "quaternion",
    expectedTop1: ["parity/tie-alpha", "parity/tie-beta"],
    expectedTop3: ["parity/tie-alpha", "parity/tie-beta"],
    expectedTopK: ["parity/tie-alpha", "parity/tie-beta"],
  },
];

describe("PostgreSQL search query builders", () => {
  it("builds exact tsquery, stem tsquery, and escaped LIKE patterns", () => {
    expect(pgExactTsQuery([])).toBeUndefined();
    expect(pgExactTsQuery(["rabat", "vat"])).toBe("'rabat' | 'vat'");
    expect(pgStemTsQuery([])).toBeUndefined();
    expect(pgStemTsQuery(["rabat", "faktury", "vat"])).toBe("'raba':* | 'faktu':* | 'vat'");
    expect(escapeLikePattern("100%_a\\b")).toBe("100\\%\\_a\\\\b");
  });
});

describe("cross-engine search ranking parity (golden corpus)", () => {
  let desk: TestDesk;
  let search: SearchService;

  beforeEach(async () => {
    desk = await createTestDesk();
    search = new SearchService({ storage: desk.storage, clock: desk.clock });
    await desk.changes.writeBatch(ACTOR, [...GOLDEN_CORPUS]);
  });

  afterEach(async () => {
    await desk.storage.close();
  });

  it("satisfies top-1, top-3, and top-K parity thresholds across all golden queries", async () => {
    let top1Matches = 0;
    let top3RecallSum = 0;
    let topKRecallSum = 0;

    for (const tc of GOLDEN_QUERIES) {
      const { hits } = await search.search({ query: tc.query, limit: tc.limit ?? 10 });
      const hitIds = hits.map((h) => h.id);
      const top1 = hitIds[0];
      if (top1 !== undefined && tc.expectedTop1.includes(top1)) {
        top1Matches++;
      }

      const top3Set = new Set(hitIds.slice(0, 3));
      const top3HitCount = tc.expectedTop3.filter((id) => top3Set.has(id)).length;
      const top3Recall = top3HitCount / tc.expectedTop3.length;
      top3RecallSum += top3Recall;

      const topKSet = new Set(hitIds);
      const topKHitCount = tc.expectedTopK.filter((id) => topKSet.has(id)).length;
      const topKRecall = topKHitCount / tc.expectedTopK.length;
      topKRecallSum += topKRecall;

      expect(
        tc.expectedTop1,
        `[${desk.storage.dialect}] top-1 mismatch for "${tc.label}" (query="${tc.query}", got=${JSON.stringify(hitIds)})`,
      ).toContain(top1);
      expect(
        top3Recall,
        `[${desk.storage.dialect}] top-3 recall mismatch for "${tc.label}" (query="${tc.query}", got=${JSON.stringify(hitIds)})`,
      ).toBeGreaterThanOrEqual(PARITY_THRESHOLDS.top3Recall);
      expect(
        topKRecall,
        `[${desk.storage.dialect}] top-K recall mismatch for "${tc.label}" (query="${tc.query}", got=${JSON.stringify(hitIds)})`,
      ).toBeGreaterThanOrEqual(PARITY_THRESHOLDS.topKSetRecall);
    }

    const top1ExactRate = top1Matches / GOLDEN_QUERIES.length;
    const avgTop3Recall = top3RecallSum / GOLDEN_QUERIES.length;
    const avgTopKRecall = topKRecallSum / GOLDEN_QUERIES.length;

    expect(top1ExactRate).toBeGreaterThanOrEqual(PARITY_THRESHOLDS.top1ExactRate);
    expect(avgTop3Recall).toBeGreaterThanOrEqual(PARITY_THRESHOLDS.top3Recall);
    expect(avgTopKRecall).toBeGreaterThanOrEqual(PARITY_THRESHOLDS.topKSetRecall);
  });

  it("ranks title > description > tags > body identically on both engines", async () => {
    const { hits } = await search.search({ query: "telemetry", limit: 10 });
    expect(hits.map((h) => h.id)).toEqual([
      "eng/telemetry-title",
      "eng/telemetry-desc",
      "eng/telemetry-tag",
      "eng/telemetry-body",
    ]);
  });

  it("applies pure-TS blended salience ranking identically on equal base RRF scores", async () => {
    const lexical = await search.search({ query: "quaternion" }, { applyRankingBoost: false });
    expect(lexical.hits.map((h) => h.id)).toEqual(["parity/tie-alpha", "parity/tie-beta"]);
    expect(lexical.hits[0]?.score).toBe(lexical.hits[1]?.score);

    await desk.changes.transact(ACTOR, "sleep", "boost tie-beta salience", async (scope) => {
      await scope.setSalience("parity/tie-alpha", 0.1);
      await scope.setSalience("parity/tie-beta", 1.0);
    });

    const boosted = await search.search({ query: "quaternion" });
    expect(boosted.hits.map((h) => h.id)).toEqual(["parity/tie-beta", "parity/tie-alpha"]);
    expect(boosted.hits[0]?.score).toBeGreaterThan(boosted.hits[1]?.score ?? 0);
    expect(boosted.hits[0]?.stale).toBe(false);
    expect(boosted.hits[0]?.needs_confirmation).toBe(true);

    // Historical as_of remains neutral and omits cues regardless of later salience updates
    const asOf = await search.search({ query: "quaternion", as_of: "c-1" });
    expect(asOf.hits.map((h) => h.id)).toEqual(["parity/tie-alpha", "parity/tie-beta"]);
    expect(asOf.hits[0]?.stale).toBeUndefined();
    expect(asOf.hits[0]?.needs_confirmation).toBeUndefined();
    expect(asOf.hits[0]?.verified_at).toBeUndefined();
  });

  it("maintains SQLite/PostgreSQL parity for blended ranking, cues, ACL link isolation, and orient.key_concepts", async () => {
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    await fullDesk.actors.addActor("human:reviewer", { name: "Reviewer" });

    // Older contradicting note (90 days ago)
    desk.clock.set("2026-09-01T09:00:00.000Z");
    await fullDesk.changes.write(ACTOR, {
      id: "pub/old-retention-note",
      type: "Note",
      title: "Artifact retention policy",
      description: "Artifact retention policy legacy note",
      body: "Artifact retention policy keeps artifacts for 7 days.",
    });

    // Recent verified decision (today)
    desk.clock.set("2026-12-01T09:00:00.000Z");
    await fullDesk.changes.write("human:reviewer", {
      id: "pub/new-retention-decision",
      type: "Decision",
      title: "Artifact retention decision",
      description: "Updated artifact retention standard",
      body: "Artifact retention is 30 days for audit compliance.",
    });

    // Two identical public notes: one receives links ONLY from secret/ concepts
    await fullDesk.changes.writeBatch(ACTOR, [
      {
        id: "pub/link-alpha",
        type: "Note",
        title: "Photon calibration",
        body: "Photon calibration reference.",
      },
      {
        id: "pub/link-beta",
        type: "Note",
        title: "Photon calibration",
        body: "Photon calibration reference.",
      },
      {
        id: "secret/hub-1",
        type: "Note",
        title: "Hidden hub 1",
        body: "Secret reference to [Beta](../pub/link-beta.md).",
      },
      {
        id: "secret/hub-2",
        type: "Note",
        title: "Hidden hub 2",
        body: "Another secret reference to [Beta](../pub/link-beta.md).",
      },
      {
        id: "secret/hub-3",
        type: "Note",
        title: "Hidden hub 3",
        body: "Third secret reference to [Beta](../pub/link-beta.md).",
      },
    ]);

    // 1. Blended ranking puts verified recent decision ahead of older contradicting note
    const res = await fullDesk.search.search({ query: "artifact retention policy", limit: 10 });
    expect(res.hits.slice(0, 2).map((h) => h.id)).toEqual([
      "pub/new-retention-decision",
      "pub/old-retention-note",
    ]);
    expect(res.hits[0]?.stale).toBe(false);
    expect(res.hits[0]?.needs_confirmation).toBe(false);
    expect(res.hits[0]?.verified_at).toBe("2026-12-01T09:00:00.000Z");
    expect(res.hits[1]?.stale).toBe(true);
    expect(res.hits[1]?.needs_confirmation).toBe(true);
    expect(res.hits[1]?.verified_at).toBeUndefined();

    // 2. ACL link isolation: unrestricted caller sees link-beta boosted by 3 inbound links from secret/*
    const unrestricted = await fullDesk.search.search({ query: "photon" });
    expect(unrestricted.hits.map((h) => h.id)).toEqual(["pub/link-beta", "pub/link-alpha"]);
    expect(unrestricted.hits[0]?.score).toBeGreaterThan(unrestricted.hits[1]?.score ?? 0);

    // Scoped caller with secret/ = none sees 0 inbound links on link-beta -> exact tie broken by id ASC
    const scopedAcl = createAclView("agent:scoped", [
      { actor: "agent:scoped", prefix: "", access: "none" },
      { actor: "agent:scoped", prefix: "pub/", access: "read" },
    ]);
    const scoped = await fullDesk.search.search({ query: "photon" }, { acl: scopedAcl });
    expect(scoped.hits.map((h) => h.id)).toEqual(["pub/link-alpha", "pub/link-beta"]);
    expect(scoped.hits[0]?.score).toBe(scoped.hits[1]?.score);

    // 3. orient.key_concepts parity & ACL isolation
    const orientScoped = await fullDesk.inbox.orient("agent:scoped", { acl: scopedAcl });
    const scopedKeys = orientScoped.key_concepts ?? [];
    expect(scopedKeys.length).toBeGreaterThan(0);
    expect(scopedKeys[0]?.id).toBe("pub/new-retention-decision");
    expect(scopedKeys[0]?.stale).toBe(false);
    expect(scopedKeys[0]?.needs_confirmation).toBe(false);
    expect(scopedKeys[0]?.verified_at).toBe("2026-12-01T09:00:00.000Z");
    expect(scopedKeys.some((k) => k.id.startsWith("secret/"))).toBe(false);

    const alphaKc = scopedKeys.find((k) => k.id === "pub/link-alpha");
    const betaKc = scopedKeys.find((k) => k.id === "pub/link-beta");
    expect(alphaKc).toBeDefined();
    expect(betaKc).toBeDefined();
    // Under ACL hiding secret/*, link-beta's score must equal link-alpha's score (hidden links not counted)
    expect(betaKc?.score).toBe(alphaKc?.score);
  });
});
