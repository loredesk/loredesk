import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { type Desk, openDesk } from "../desk.js";
import { isPostgresTestDialect } from "../testing.js";
import { type EmbeddingProvider, getConceptEmbedding } from "./embeddings.js";

const ACTOR = "human:patryk";

/**
 * Deterministic semantic mock embedder mapping conceptual topics onto orthogonal
 * 4-dimensional unit vectors so tests can verify zero-lexical-overlap vector retrieval.
 */
function createTopicMockProvider(options?: {
  model?: string;
  dimensions?: number;
  embedFn?: (texts: readonly string[]) => Promise<number[][]>;
}) {
  const calls: string[][] = [];
  const topicVector = (text: string): number[] => {
    const lower = text.toLowerCase();
    const v: number[] = [0, 0, 0, 0];
    // Axis 0: pricing / enterprise discounts / billing
    if (/(pricing|discount|invoice|enterprise|billing|tariff|cost)/.test(lower)) v[0] = 1;
    // Axis 1: deployment / kubernetes / production rollout
    if (/(deploy|kubernetes|rollout|release|cluster|container)/.test(lower)) v[1] = 1;
    // Axis 2: security / oauth / authentication / secrets
    if (/(security|oauth|token|credential|auth|secret|vault)/.test(lower)) v[2] = 1;
    // Axis 3: onboarding / hiring / handbook
    if (/(onboard|hiring|handbook|newcomer|mentor)/.test(lower)) v[3] = 1;
    // Fallback vector if none matched
    if (v[0] === 0 && v[1] === 0 && v[2] === 0 && v[3] === 0) v[0] = 0.01;
    return v;
  };

  const provider: EmbeddingProvider = {
    model: options?.model ?? "mock-embed-v1",
    ...(options?.dimensions !== undefined ? { dimensions: options.dimensions } : {}),
    async embed(texts: readonly string[]) {
      calls.push([...texts]);
      if (options?.embedFn) {
        return options.embedFn(texts);
      }
      return texts.map(topicVector);
    },
  };

  return { provider, calls };
}

describe("VectorEmbeddingService and hybrid vector search", () => {
  const desks: Desk[] = [];

  afterEach(async () => {
    for (const d of desks.splice(0)) {
      await d.close();
    }
  });

  async function makeDesk(opts?: Parameters<typeof openDesk>[0]): Promise<Desk> {
    const clock = createFakeClock("2026-12-18T10:00:00.000Z");
    const desk = await openDesk({ path: ":memory:", clock, ...opts });
    desks.push(desk);
    return desk;
  }

  it("is disabled by default with zero overhead and identical lexical search", async () => {
    const desk = await makeDesk();
    expect(desk.embeddings.enabled).toBe(false);
    expect(desk.embeddings.autoSync).toBe(false);
    expect(desk.embeddings.model).toBeUndefined();

    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Annual contracts receive a 15% discount.",
    });

    expect(await desk.embeddings.syncConcept("company/pricing")).toBe("disabled");
    expect(await desk.embeddings.reindex()).toEqual({
      enabled: false,
      processed: 0,
      embedded: 0,
      skipped: 0,
      deleted: 0,
      failed: 0,
    });

    const lexical = await desk.search.search({ query: "discount" });
    expect(lexical.hits.map((h) => h.id)).toEqual(["company/pricing"]);

    // Zero lexical overlap returns nothing when vector search is disabled.
    const semanticOnly = await desk.search.search({ query: "tariff invoice" });
    expect(semanticOnly.hits).toEqual([]);
  });

  it("retrieves zero-lexical-overlap semantic hits and fuses lexical + vector signals via RRF", async () => {
    const { provider } = createTopicMockProvider({ dimensions: 4 });
    const desk = await makeDesk({ embeddingProvider: provider });

    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Standard commercial discount policy.",
    });
    await desk.changes.write(ACTOR, {
      id: "ops/deploy",
      type: "Runbook",
      title: "Rollout",
      body: "Blue-green kubernetes cluster release steps.",
    });
    await desk.changes.write(ACTOR, {
      id: "company/pricing-notes",
      type: "Note",
      title: "Commercial Notes",
      body: "Random note mentioning tariff briefly without other terms.",
    });
    await desk.embeddings.flush();

    // Pure semantic hit: "invoice cost" has ZERO lexical overlap with "company/pricing"
    const semantic = await desk.search.search({ query: "invoice cost" });
    expect(semantic.hits.map((h) => h.id)).toContain("company/pricing");
    expect(semantic.hits.map((h) => h.id)).not.toContain("ops/deploy");

    // Hybrid RRF fusion: "discount" matches company/pricing both lexically AND semantically.
    const hybrid = await desk.search.search({ query: "discount" });
    expect(hybrid.hits[0]?.id).toBe("company/pricing");
    // RRF across 3 retrievers (word + trigram + vector) yields higher score than lexical-only (2 retrievers).
    const twoListMax = 2 / (60 + 1);
    expect(hybrid.hits[0]?.score).toBeGreaterThan(twoListMax);
  });

  it("deduplicates embeddings by SHA-256 content_hash and deletes on archive or delete", async () => {
    const { provider, calls } = createTopicMockProvider({ dimensions: 4 });
    const desk = await makeDesk({
      embeddings: { provider, autoSync: false },
    });

    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Discounts capped at 15%.",
    });
    await desk.changes.write(ACTOR, {
      id: "ops/deploy",
      type: "Runbook",
      title: "Deploy",
      body: "Kubernetes rollout guide.",
    });

    // First reindex embeds both concepts.
    const first = await desk.embeddings.reindex();
    expect(first).toEqual({
      enabled: true,
      model: "mock-embed-v1",
      processed: 2,
      embedded: 2,
      skipped: 0,
      deleted: 0,
      failed: 0,
    });
    expect(calls).toHaveLength(1);

    // Second reindex skips both with zero provider calls.
    const second = await desk.embeddings.reindex();
    expect(second).toEqual({
      enabled: true,
      model: "mock-embed-v1",
      processed: 2,
      embedded: 0,
      skipped: 2,
      deleted: 0,
      failed: 0,
    });
    expect(calls).toHaveLength(1);
    expect(await desk.embeddings.syncConcept("company/pricing")).toBe("skipped");
    expect(calls).toHaveLength(1);

    // Updating body changes content_hash -> re-embeds only the modified concept.
    const beforeRecord = await getConceptEmbedding(desk.storage, "company/pricing");
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Discounts capped at 20%.",
      expected_version: 1,
    });
    expect(await desk.embeddings.syncConcept("company/pricing")).toBe("embedded");
    const afterRecord = await getConceptEmbedding(desk.storage, "company/pricing");
    expect(afterRecord?.contentHash).not.toBe(beforeRecord?.contentHash);
    expect(calls).toHaveLength(2);

    // Archiving removes the stored embedding during syncConcept / reindex.
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Discounts capped at 20%.",
      status: "archived",
      expected_version: 2,
    });
    const afterArchive = await desk.embeddings.reindex();
    expect(afterArchive.deleted).toBe(1);
    expect(await getConceptEmbedding(desk.storage, "company/pricing")).toBeNull();

    // Deleting a concept removes its stored vector in the same transaction.
    await desk.changes.delete(ACTOR, { id: "ops/deploy", expected_version: 1 });
    expect(await getConceptEmbedding(desk.storage, "ops/deploy")).toBeNull();
  });

  // SQLite-only: uses PRAGMA foreign_keys = OFF to bypass FK cascades and verify ChangeService's
  // explicit transactional DELETE (PostgreSQL coverage lives in postgres.contract.test.ts).
  it.skipIf(isPostgresTestDialect())(
    "removes the concept_vectors row in the same transaction when deleting a concept",
    async () => {
      const { provider } = createTopicMockProvider({ dimensions: 4 });
      const desk = await makeDesk({
        embeddings: { provider, autoSync: false },
      });
      if (desk.storage.dialect !== "sqlite") return;

      await desk.changes.write(ACTOR, {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing",
        body: "Standard enterprise discount policy.",
      });
      await desk.changes.write(ACTOR, {
        id: "ops/deploy",
        type: "Runbook",
        title: "Deploy",
        body: "Kubernetes rollout guide.",
      });
      await desk.embeddings.reindex();

      expect(
        await desk.storage.get<{ concept_id: string }>(
          "SELECT concept_id FROM concept_vectors WHERE concept_id = ?",
          ["company/pricing"],
        ),
      ).toEqual({ concept_id: "company/pricing" });

      // Disable SQLite FK cascades so this explicitly verifies ChangeService's transactional DELETE.
      await desk.storage.exec("PRAGMA foreign_keys = OFF");
      await desk.changes.delete(ACTOR, { id: "company/pricing", expected_version: 1 });

      expect(
        await desk.storage.get<{ concept_id: string }>(
          "SELECT concept_id FROM concept_vectors WHERE concept_id = ?",
          ["company/pricing"],
        ),
      ).toBeUndefined();
      expect(await getConceptEmbedding(desk.storage, "company/pricing")).toBeNull();
      // Other concepts' vectors remain intact.
      expect(await getConceptEmbedding(desk.storage, "ops/deploy")).not.toBeNull();
    },
  );

  it("background auto-sync updates embeddings on write, delete, and revert after flush()", async () => {
    const { provider } = createTopicMockProvider({ dimensions: 4 });
    const desk = await makeDesk({ embeddingProvider: provider });

    const written = await desk.changes.write(ACTOR, {
      id: "security/oauth",
      type: "Guide",
      title: "OAuth",
      body: "Credential rotation guide.",
    });
    await desk.embeddings.flush();
    expect(await getConceptEmbedding(desk.storage, "security/oauth")).not.toBeNull();

    await desk.changes.delete(ACTOR, { id: "security/oauth", expected_version: written.version });
    await desk.embeddings.flush();
    expect(await getConceptEmbedding(desk.storage, "security/oauth")).toBeNull();

    // Reverting the delete restores the concept and re-embeds it automatically.
    await desk.changes.revert(ACTOR, "security/oauth@1");
    await desk.embeddings.flush();
    expect(await getConceptEmbedding(desk.storage, "security/oauth")).not.toBeNull();
  });

  it("enforces filters, drafts, archived, ACL restrictions, and public-read draft redaction", async () => {
    const { provider, calls } = createTopicMockProvider({ dimensions: 4 });
    const desk = await makeDesk({ embeddingProvider: provider });

    await desk.changes.write(ACTOR, {
      id: "company/pricing-public",
      type: "Policy",
      title: "Public Pricing",
      tags: ["billing"],
      body: "Standard enterprise pricing tiers.",
    });
    await desk.changes.write(ACTOR, {
      id: "company/pricing-draft",
      type: "Policy",
      title: "Draft Pricing",
      tags: ["billing"],
      status: "draft",
      body: "Upcoming enterprise discount schedule.",
    });
    await desk.changes.write(ACTOR, {
      id: "secret/vault-keys",
      type: "Secret",
      title: "Vault Credentials",
      tags: ["security"],
      body: "Production oauth tokens and secret keys.",
    });
    await desk.changes.write(ACTOR, {
      id: "company/secret-zebra-draft",
      type: "Guide",
      title: "Zebra Draft",
      status: "draft",
      body: "Secret draft onboarding checklist.",
    });
    await desk.changes.write(ACTOR, {
      id: "company/onboarding",
      type: "Guide",
      title: "Onboarding",
      body: "Welcome guide linking to [See checklist](./secret-zebra-draft.md) for newcomer mentoring.",
    });
    await desk.embeddings.flush();

    // 1. Draft excluded unless include_drafts=true
    const noDrafts = await desk.search.search({ query: "invoice tariff" });
    expect(noDrafts.hits.map((h) => h.id)).toEqual(["company/pricing-public"]);

    const withDrafts = await desk.search.search({ query: "invoice tariff", include_drafts: true });
    expect(withDrafts.hits.map((h) => h.id)).toEqual([
      "company/pricing-draft",
      "company/pricing-public",
    ]);

    // 2. type / tags / under filters applied to vector retriever
    const wrongType = await desk.search.search({ query: "invoice tariff", type: "Runbook" });
    expect(wrongType.hits).toEqual([]);
    const rightTag = await desk.search.search({
      query: "invoice tariff",
      tags: ["billing"],
      under: "company",
    });
    expect(rightTag.hits.map((h) => h.id)).toEqual(["company/pricing-public"]);
    const wrongUnder = await desk.search.search({ query: "invoice tariff", under: "ops" });
    expect(wrongUnder.hits).toEqual([]);

    // 3. ACL-restricted concepts NEVER leak via vector similarity, and provider is not called when 0 eligible rows.
    await desk.actors.addActor("agent:limited", { withToken: false });
    await desk.acl.set("agent:limited", "secret/", "none");
    const limitedAcl = await desk.acl.viewFor("agent:limited");

    const callsBefore = calls.length;
    const aclFiltered = await desk.search.search(
      { query: "auth credential", under: "secret" },
      { acl: limitedAcl },
    );
    expect(aclFiltered.hits).toEqual([]);
    expect(calls.length).toBe(callsBefore);

    const aclBroad = await desk.search.search({ query: "auth credential" }, { acl: limitedAcl });
    expect(aclBroad.hits.map((h) => h.id)).not.toContain("secret/vault-keys");

    // 4. Public-read: unmodified published concepts still get semantic vector hits,
    //    while concepts with redacted draft links never leak the redacted link text.
    const pubSemantic = await desk.publicRead.search({ query: "invoice tariff" });
    expect(pubSemantic.hits.map((h) => h.id)).toEqual(["company/pricing-public"]);

    const pubDraftLeak = await desk.publicRead.search({ query: "secret-zebra-draft" });
    expect(pubDraftLeak.hits.map((h) => h.id)).not.toContain("company/onboarding");
    expect(pubDraftLeak.hits.map((h) => h.id)).not.toContain("company/secret-zebra-draft");
  });

  it("fails open to lexical search when the embedding provider errors or returns invalid vectors", async () => {
    let mode: "ok" | "throw" | "bad-dim" | "nan" = "ok";
    const errors: { conceptId: string; error: unknown }[] = [];
    const { provider } = createTopicMockProvider({
      dimensions: 4,
      embedFn: async (texts) => {
        if (mode === "throw") throw new Error("HTTP 500 upstream down");
        if (mode === "bad-dim") return texts.map(() => [1, 2]);
        if (mode === "nan") return texts.map(() => [Number.NaN, 0, 0, 0]);
        return texts.map(() => [1, 0, 0, 0]);
      },
    });

    const desk = await makeDesk({
      embeddings: {
        provider,
        onError: (error, conceptId) => errors.push({ error, conceptId }),
      },
    });

    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Annual discount policy.",
    });
    await desk.embeddings.flush();

    for (const failMode of ["throw", "bad-dim", "nan"] as const) {
      mode = failMode;
      const res = await desk.search.search({ query: "discount" });
      expect(res.hits.map((h) => h.id)).toEqual(["company/pricing"]);
    }
    expect(errors.some((e) => e.conceptId === "__query__")).toBe(true);
  });
});
