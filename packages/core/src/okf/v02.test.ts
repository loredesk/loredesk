import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { conceptToDocument, parseConceptFile } from "../frontmatter.js";
import { openDatabase } from "../storage/open.js";
import { createTestDesk } from "../testing.js";
import { renderBundle } from "./export.js";
import { importFiles } from "./import.js";
import { OKF_REPO_URL, OKF_SPEC_URL, OKF_VERSION } from "./types.js";
import {
  deriveOkfTrustTier,
  extractLegacyCitations,
  isOkfStale,
  normalizeOkfVerified,
  parseOkfGenerated,
  parseOkfSources,
} from "./v02.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ACTOR = "human:patryk";

describe("OKF v0.2 constants", () => {
  it("exports canonical OKF v0.2 version and Google Cloud repository/spec URLs", () => {
    expect(OKF_VERSION).toBe("0.2");
    expect(OKF_REPO_URL).toBe("https://github.com/GoogleCloudPlatform/open-knowledge-format");
    expect(OKF_SPEC_URL).toBe(
      "https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md",
    );
  });

  it("README.md and docs/spec.md link to open-knowledge-format and not knowledge-catalog", async () => {
    const readme = await readFile(resolve(REPO_ROOT, "README.md"), "utf8");
    const spec = await readFile(resolve(REPO_ROOT, "docs/spec.md"), "utf8");

    expect(readme).toContain(OKF_REPO_URL);
    expect(readme).not.toContain("GoogleCloudPlatform/knowledge-catalog");

    expect(spec).toContain(OKF_REPO_URL);
    expect(spec).toContain(OKF_SPEC_URL);
    expect(spec).not.toContain("GoogleCloudPlatform/knowledge-catalog");
  });
});

describe("OKF v0.2 pure helpers", () => {
  it("parseOkfGenerated validates plain objects with non-empty by and optional at", () => {
    expect(parseOkfGenerated({ by: "agent:miner" })).toEqual({ by: "agent:miner" });
    expect(parseOkfGenerated({ by: "agent:miner", at: "2026-12-15T10:00:00Z" })).toEqual({
      by: "agent:miner",
      at: "2026-12-15T10:00:00Z",
    });
    expect(parseOkfGenerated(undefined)).toBeUndefined();
    expect(parseOkfGenerated(null)).toBeUndefined();
    expect(parseOkfGenerated("agent:miner")).toBeUndefined();
    expect(parseOkfGenerated([])).toBeUndefined();
    expect(parseOkfGenerated({ by: "" })).toBeUndefined();
    expect(parseOkfGenerated({ by: "   " })).toBeUndefined();
    expect(parseOkfGenerated({ at: "2026-12-15T10:00:00Z" })).toBeUndefined();
    expect(parseOkfGenerated({ by: "agent:miner", at: 123 })).toBeUndefined();
    expect(parseOkfGenerated({ by: "agent:miner", at: "" })).toBeUndefined();
  });

  it("normalizeOkfVerified normalizes bare mapping to 1-element array and validates arrays", () => {
    expect(normalizeOkfVerified({ by: "human:patryk", at: "2026-12-16T09:00:00Z" })).toEqual([
      { by: "human:patryk", at: "2026-12-16T09:00:00Z" },
    ]);

    expect(
      normalizeOkfVerified([
        { by: "agent:verifier", at: "2026-12-16T08:00:00Z" },
        { by: "human:patryk", at: "2026-12-16T09:00:00Z" },
      ]),
    ).toEqual([
      { by: "agent:verifier", at: "2026-12-16T08:00:00Z" },
      { by: "human:patryk", at: "2026-12-16T09:00:00Z" },
    ]);

    expect(
      normalizeOkfVerified([
        { by: "agent:ok", at: "2026-12-16T08:00:00Z" },
        { by: "", at: "2026-12-16T09:00:00Z" },
        { by: "human:missing-at" },
        "not-an-object",
      ]),
    ).toEqual([{ by: "agent:ok", at: "2026-12-16T08:00:00Z" }]);

    expect(normalizeOkfVerified(undefined)).toBeUndefined();
    expect(normalizeOkfVerified(false)).toBeUndefined();
    expect(normalizeOkfVerified([])).toBeUndefined();
    expect(normalizeOkfVerified({ by: "human:patryk" })).toBeUndefined();
  });

  it("deriveOkfTrustTier returns unverified, machine-confirmed, or human-reviewed", () => {
    expect(deriveOkfTrustTier(undefined)).toBe("unverified");
    expect(deriveOkfTrustTier([])).toBe("unverified");
    expect(deriveOkfTrustTier(false)).toBe("unverified");
    expect(deriveOkfTrustTier({ by: "agent:ci", at: "2026-12-16T08:00:00Z" })).toBe(
      "machine-confirmed",
    );
    expect(
      deriveOkfTrustTier([
        { by: "agent:ci", at: "2026-12-16T08:00:00Z" },
        { by: "process:nightly", at: "2026-12-16T09:00:00Z" },
      ]),
    ).toBe("machine-confirmed");
    expect(deriveOkfTrustTier({ by: "human:patryk", at: "2026-12-16T09:00:00Z" })).toBe(
      "human-reviewed",
    );
    expect(
      deriveOkfTrustTier([
        { by: "agent:ci", at: "2026-12-16T08:00:00Z" },
        { by: "human:patryk", at: "2026-12-16T09:00:00Z" },
      ]),
    ).toBe("human-reviewed");
  });

  it("isOkfStale evaluates now >= stale_after accurately", () => {
    expect(isOkfStale(undefined, "2026-12-20T00:00:00Z")).toBe(false);
    expect(isOkfStale("not-a-date", "2026-12-20T00:00:00Z")).toBe(false);
    expect(isOkfStale("2026-02-30", "2026-12-20T00:00:00Z")).toBe(false);

    expect(isOkfStale("2026-12-25T00:00:00Z", "2026-12-24T23:59:59Z")).toBe(false);
    expect(isOkfStale("2026-12-25T00:00:00Z", "2026-12-25T00:00:00Z")).toBe(true);
    expect(isOkfStale("2026-12-25T00:00:00Z", "2026-12-26T00:00:00Z")).toBe(true);

    expect(isOkfStale("2026-12-25", new Date("2026-12-24T12:00:00Z"))).toBe(false);
    expect(isOkfStale("2026-12-25", new Date("2026-12-25T00:00:00Z"))).toBe(true);
    expect(isOkfStale("2026-12-25", new Date("2026-12-26T00:00:00Z"))).toBe(true);
  });

  it("parseOkfSources validates source entries and preserves all optional v0.2 fields", () => {
    expect(parseOkfSources(undefined)).toBeUndefined();
    expect(parseOkfSources("https://example.com")).toBeUndefined();
    expect(parseOkfSources([])).toBeUndefined();

    const parsed = parseOkfSources([
      {
        id: "bq-orders",
        resource: "bigquery://proj.analytics.orders",
        title: "Orders table",
        author: "team:data-eng",
        usage_count: 142,
        last_modified: "2026-12-10T12:00:00Z",
        usage_window: { from: "2026-11-01", to: "2026-12-01" },
      },
      { resource: "https://example.com/minimal" },
      { title: "Missing resource" },
      { resource: "" },
    ]);

    expect(parsed).toEqual([
      {
        id: "bq-orders",
        resource: "bigquery://proj.analytics.orders",
        title: "Orders table",
        author: "team:data-eng",
        usage_count: 142,
        last_modified: "2026-12-10T12:00:00Z",
        usage_window: { from: "2026-11-01", to: "2026-12-01" },
      },
      { resource: "https://example.com/minimal" },
    ]);
  });

  it("extractLegacyCitations extracts Markdown links and bare URLs/paths from # or ## Citations", () => {
    expect(extractLegacyCitations("# Overview\n\nNo citations here.\n")).toEqual([]);
    expect(extractLegacyCitations("# Citations\n\nJust prose, no list.\n")).toEqual([]);

    const h1Body = [
      "# Metric",
      "",
      "Revenue is calculated monthly.",
      "",
      "# Citations",
      "",
      "- [BigQuery Standard SQL](https://cloud.google.com/bigquery/docs/reference/standard-sql)",
      "- https://github.com/GoogleCloudPlatform/open-knowledge-format",
      "- bigquery://my-project.analytics.orders",
      "",
      "# Appendix",
      "",
      "- https://should-not-be-extracted.example.com",
      "",
    ].join("\n");

    expect(extractLegacyCitations(h1Body)).toEqual([
      {
        resource: "https://cloud.google.com/bigquery/docs/reference/standard-sql",
        title: "BigQuery Standard SQL",
      },
      { resource: "https://github.com/GoogleCloudPlatform/open-knowledge-format" },
      { resource: "bigquery://my-project.analytics.orders" },
    ]);

    const h2Body = [
      "# Policy",
      "",
      "## Citations",
      "",
      "- [Pricing Handbook](https://internal.example.com/pricing)",
      "- <https://example.com/autolink>",
      "- docs/legacy-policy.md",
      "",
    ].join("\n");

    expect(extractLegacyCitations(h2Body)).toEqual([
      { resource: "https://internal.example.com/pricing", title: "Pricing Handbook" },
      { resource: "https://example.com/autolink" },
      { resource: "docs/legacy-policy.md" },
    ]);
  });
});

describe("OKF v0.2 Breaking Change #1 (timestamp -> generated: { by, at })", () => {
  it("imports OKF v0.2 generated: { by, at } into timestamp and preserves extra.generated on export without legacy timestamp", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const content = [
      "---",
      "type: Metric",
      "title: Net Retention",
      "generated:",
      "  by: agent:analytics",
      "  at: 2026-12-15T14:30:00Z",
      "---",
      "",
      "NRR across enterprise accounts.",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "metrics/nrr.md", content }]);

    const read = await desk.changes.read({ ids: ["metrics/nrr"] });
    const concept = read.concepts[0];
    expect(concept?.timestamp).toBe("2026-12-15T14:30:00Z");
    expect(concept?.extra.generated).toEqual({
      by: "agent:analytics",
      at: "2026-12-15T14:30:00Z",
    });

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const exported = bundle.files.get("metrics/nrr.md") ?? "";
    const parsed = parseConceptFile(exported).document;
    expect(parsed.timestamp).toBeUndefined();
    expect(parsed.extra.generated).toEqual({
      by: "agent:analytics",
      at: "2026-12-15T14:30:00Z",
    });
    expect(exported).not.toMatch(/^timestamp:/m);
  });

  it("falls back to legacy v0.1 timestamp on import and upgrades to generated: { by, at } on export", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const legacyV01 = [
      "---",
      "type: Policy",
      "title: Refund Policy",
      "timestamp: 2026-12-01T10:00:00Z",
      "---",
      "",
      "30-day refund window.",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "company/refunds.md", content: legacyV01 }]);

    const read = await desk.changes.read({ ids: ["company/refunds"] });
    expect(read.concepts[0]?.timestamp).toBe("2026-12-01T10:00:00Z");

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const exported = bundle.files.get("company/refunds.md") ?? "";
    const parsed = parseConceptFile(exported).document;
    expect(parsed.timestamp).toBeUndefined();
    expect(exported).not.toMatch(/^timestamp:/m);
    expect(parsed.extra.generated).toEqual({
      by: ACTOR,
      at: "2026-12-01T10:00:00Z",
    });
  });

  it("prefers generated.at over legacy timestamp when both are present", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const both = [
      "---",
      "type: Note",
      "title: Precedence Test",
      "timestamp: 2026-01-01T00:00:00Z",
      "generated:",
      "  by: agent:migrator",
      "  at: 2026-12-15T18:00:00Z",
      "---",
      "",
      "Body.",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "notes/both.md", content: both }]);

    const read = await desk.changes.read({ ids: ["notes/both"] });
    expect(read.concepts[0]?.timestamp).toBe("2026-12-15T18:00:00Z");

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const parsed = parseConceptFile(bundle.files.get("notes/both.md") ?? "").document;
    expect(parsed.timestamp).toBeUndefined();
    expect(parsed.extra.generated).toEqual({
      by: "agent:migrator",
      at: "2026-12-15T18:00:00Z",
    });
  });
});

describe("OKF v0.2 Breaking Change #2 (Citations -> frontmatter sources)", () => {
  it("losslessly preserves rich v0.2 sources and [^id] footnotes across import and export", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const doc = [
      "---",
      "type: Metric",
      "title: Monthly Active Workspaces",
      "generated:",
      "  by: agent:analyst",
      "  at: 2026-12-15T09:00:00Z",
      "sources:",
      "  - id: bq-events",
      "    resource: bigquery://acme-prod.analytics.workspace_events",
      "    title: Workspace Events Table",
      "    author: team:data-platform",
      "    usage_count: 520",
      "    last_modified: 2026-12-14T22:00:00Z",
      "    usage_window:",
      "      from: 2026-11-15",
      "      to: 2026-12-15",
      "  - id: metric-spec",
      "    resource: https://docs.example.com/metrics/maw",
      "    title: MAW Definition",
      "---",
      "",
      "Counts workspaces with at least one billable event[^bq-events] per the spec[^metric-spec].",
      "",
      "[^bq-events]: Filtered to non-test tenants.",
      "[^metric-spec]: Approved in Q4 metrics review.",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "metrics/maw.md", content: doc }]);
    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const exported = bundle.files.get("metrics/maw.md") ?? "";
    const parsed = parseConceptFile(exported).document;

    expect(parseOkfSources(parsed.extra.sources)).toEqual([
      {
        id: "bq-events",
        resource: "bigquery://acme-prod.analytics.workspace_events",
        title: "Workspace Events Table",
        author: "team:data-platform",
        usage_count: 520,
        last_modified: "2026-12-14T22:00:00Z",
        usage_window: { from: "2026-11-15", to: "2026-12-15" },
      },
      {
        id: "metric-spec",
        resource: "https://docs.example.com/metrics/maw",
        title: "MAW Definition",
      },
    ]);
    expect(parsed.body).toContain("[^bq-events]");
    expect(parsed.body).toContain("[^metric-spec]");
  });

  it("extracts legacy # Citations and ## Citations body lists into extra.sources on import while preserving body", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const legacyH1 = [
      "---",
      "type: Reference",
      "title: BigQuery Cost Model",
      "---",
      "",
      "Slots scale dynamically.",
      "",
      "# Citations",
      "",
      "- [BigQuery Pricing](https://cloud.google.com/bigquery/pricing)",
      "- https://cloud.google.com/bigquery/docs/slots",
      "",
    ].join("\n");
    const legacyH2 = [
      "---",
      "type: Concept",
      "title: Order Fulfillment",
      "---",
      "",
      "Orders ship within 24h.",
      "",
      "## Citations",
      "",
      "- bigquery://shop.ops.shipments",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [
      { path: "references/bq-cost.md", content: legacyH1 },
      { path: "ops/fulfillment.md", content: legacyH2 },
    ]);

    const read = await desk.changes.read({ ids: ["references/bq-cost", "ops/fulfillment"] });
    const byId = new Map(read.concepts.map((c) => [c.id, c]));

    expect(byId.get("references/bq-cost")?.extra.sources).toEqual([
      { resource: "https://cloud.google.com/bigquery/pricing", title: "BigQuery Pricing" },
      { resource: "https://cloud.google.com/bigquery/docs/slots" },
    ]);
    expect(byId.get("references/bq-cost")?.body).toContain("# Citations");

    expect(byId.get("ops/fulfillment")?.extra.sources).toEqual([
      { resource: "bigquery://shop.ops.shipments" },
    ]);
    expect(byId.get("ops/fulfillment")?.body).toContain("## Citations");

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const exportedBq = parseConceptFile(bundle.files.get("references/bq-cost.md") ?? "").document;
    expect(exportedBq.extra.sources).toEqual([
      { resource: "https://cloud.google.com/bigquery/pricing", title: "BigQuery Pricing" },
      { resource: "https://cloud.google.com/bigquery/docs/slots" },
    ]);
  });

  it("does not overwrite existing frontmatter sources when body also has a # Citations list", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const doc = [
      "---",
      "type: Reference",
      "title: Explicit Sources Win",
      "sources:",
      "  - resource: https://canonical.example.com/spec",
      "    title: Canonical Spec",
      "---",
      "",
      "# Citations",
      "",
      "- https://legacy-fallback.example.com/old",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "references/explicit.md", content: doc }]);

    const read = await desk.changes.read({ ids: ["references/explicit"] });
    expect(read.concepts[0]?.extra.sources).toEqual([
      { resource: "https://canonical.example.com/spec", title: "Canonical Spec" },
    ]);
  });
});

describe("OKF v0.2 conformance, additive fields, and attested computation", () => {
  it("normalizes bare verified: { by, at } mapping into a 1-element array on import and export", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const doc = [
      "---",
      "type: Policy",
      "title: Security Policy",
      "status: stable",
      "stale_after: 2027-01-01T00:00:00Z",
      "verified:",
      "  by: human:patryk",
      "  at: 2026-12-16T08:00:00Z",
      "---",
      "",
      "Rotate keys quarterly.",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "security/keys.md", content: doc }]);

    const read = await desk.changes.read({ ids: ["security/keys"] });
    const concept = read.concepts[0];
    expect(concept?.extra.verified).toEqual([{ by: "human:patryk", at: "2026-12-16T08:00:00Z" }]);
    expect(deriveOkfTrustTier(concept?.extra.verified)).toBe("human-reviewed");
    expect(
      isOkfStale(concept?.extra.stale_after as string | undefined, "2026-12-16T09:00:00Z"),
    ).toBe(false);
    expect(
      isOkfStale(concept?.extra.stale_after as string | undefined, "2027-01-01T00:00:00Z"),
    ).toBe(true);

    // Also verify conceptToDocument normalizes a bare verified mapping directly on export.
    await desk.changes.write(ACTOR, {
      id: "security/direct",
      type: "Policy",
      title: "Direct Write",
      body: "Body.\n",
      extra: {
        verified: { by: "agent:auditor", at: "2026-12-16T08:30:00Z" },
      },
    });
    const directRead = await desk.changes.read({ ids: ["security/direct"] });
    const directConcept = directRead.concepts[0];
    expect(directConcept).toBeDefined();
    if (directConcept) {
      const exportedDoc = conceptToDocument(directConcept);
      expect(exportedDoc.extra.verified).toEqual([
        { by: "agent:auditor", at: "2026-12-16T08:30:00Z" },
      ]);
      expect(deriveOkfTrustTier(exportedDoc.extra.verified)).toBe("machine-confirmed");
    }
  });

  it("round-trips an Attested Computation concept losslessly", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const attested = [
      "---",
      "type: Computation",
      "title: Q4 Revenue Rollup",
      "status: stable",
      "generated:",
      "  by: agent:finance-runner",
      "  at: 2026-12-15T23:00:00Z",
      "runtime:",
      "  engine: bigquery",
      '  version: "2026.12"',
      "parameters:",
      "  quarter: 2026-Q4",
      "  currency: USD",
      "computation:",
      "  query_sha256: sha256:abcdef0123456789",
      "  entrypoint: sql/q4_revenue.sql",
      "executor:",
      "  id: service:bq-runner",
      "  environment: prod-us-central1",
      "attester:",
      "  id: human:patryk",
      "  at: 2026-12-16T08:00:00Z",
      "  signature: ed25519:deadbeef",
      "---",
      "",
      "Attested revenue total for Q4 2026.",
      "",
    ].join("\n");

    await importFiles(desk.changes, ACTOR, [{ path: "finance/q4-rollup.md", content: attested }]);

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });
    const exported = bundle.files.get("finance/q4-rollup.md") ?? "";
    const parsed = parseConceptFile(exported).document;

    expect(parsed.extra.runtime).toEqual({ engine: "bigquery", version: "2026.12" });
    expect(parsed.extra.parameters).toEqual({ quarter: "2026-Q4", currency: "USD" });
    expect(parsed.extra.computation).toEqual({
      query_sha256: "sha256:abcdef0123456789",
      entrypoint: "sql/q4_revenue.sql",
    });
    expect(parsed.extra.executor).toEqual({
      id: "service:bq-runner",
      environment: "prod-us-central1",
    });
    expect(parsed.extra.attester).toEqual({
      id: "human:patryk",
      at: "2026-12-16T08:00:00Z",
      signature: "ed25519:deadbeef",
    });
  });
});

describe("OKF v0.2 public bundle privacy and full round-trip fidelity", () => {
  it("renderPublicBundle emits okf_version 0.2, sanitizes generated.by, and strips verified entries", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      await desk.changes.write("agent:internal-miner", {
        id: "guides/public-guide",
        type: "Guide",
        title: "Public Guide",
        extra: {
          generated: {
            by: "agent:internal-miner",
            at: "2026-12-15T12:00:00Z",
          },
          verified: [{ by: "human:patryk", at: "2026-12-16T08:00:00Z" }],
          sources: [{ resource: "https://example.com/spec", title: "Public Spec" }],
        },
        body: "Publicly readable guide.\n",
      });

      const bundle = await desk.publicRead.renderPublicBundle({ title: "Public Knowledge" });

      const indexMd = bundle.files.get("index.md") ?? "";
      const indexMatch = /^---\n([\s\S]*?)\n---\n/.exec(indexMd);
      expect(indexMatch?.[1]).toBeDefined();
      const indexMeta = parse(indexMatch?.[1] ?? "") as Record<string, unknown>;
      expect(indexMeta.okf_version).toBe("0.2");

      const guideMd = bundle.files.get("guides/public-guide.md") ?? "";
      const parsedGuide = parseConceptFile(guideMd).document;
      expect(parsedGuide.timestamp).toBeUndefined();
      expect(parsedGuide.extra.generated).toEqual({
        by: "process:loredesk",
        at: "2026-12-15T12:00:00Z",
      });
      expect(parsedGuide.extra.verified).toBeUndefined();
      expect(parsedGuide.extra.sources).toEqual([
        { resource: "https://example.com/spec", title: "Public Spec" },
      ]);
      expect(guideMd).not.toContain("agent:internal-miner");
      expect(guideMd).not.toContain("human:patryk");
    } finally {
      await desk.close();
    }
  });

  it("round-trips an OKF v0.2 bundle cleanly (re-import reports 0 created, 0 updated, N unchanged)", async () => {
    const desk = await createTestDesk("2026-12-16T09:00:00.000Z");
    const files = [
      {
        path: "index.md",
        content: '---\nokf_version: "0.2"\ntitle: OKF 0.2 Bundle\n---\n\n# OKF 0.2 Bundle\n',
      },
      {
        path: "concepts/domain.md",
        content: [
          "---",
          "type: Concept",
          "title: Domain Model",
          "status: stable",
          "stale_after: 2027-06-01",
          "generated:",
          "  by: agent:architect",
          "  at: 2026-12-10T10:00:00Z",
          "verified:",
          "  - by: human:patryk",
          "    at: 2026-12-12T15:00:00Z",
          "sources:",
          "  - id: adr-1",
          "    resource: https://example.com/adr-1",
          "    title: ADR 1",
          "---",
          "",
          "Core entities and invariants[^adr-1].",
          "",
          "[^adr-1]: Initial architecture decision.",
          "",
        ].join("\n"),
      },
      {
        path: "references/spec.md",
        content: [
          "---",
          "type: Reference",
          "title: OKF Specification",
          `resource: ${OKF_SPEC_URL}`,
          "generated:",
          "  by: human:patryk",
          "  at: 2026-12-14T08:00:00Z",
          "---",
          "",
          "See [Domain Model](../concepts/domain.md).",
          "",
        ].join("\n"),
      },
    ];

    const firstImport = await importFiles(desk.changes, ACTOR, files);
    expect(firstImport.created).toBe(2);
    expect(firstImport.updated).toBe(0);
    expect(firstImport.warnings).toEqual([]);

    const exported = await renderBundle(desk.storage, { clock: desk.clock });
    const exportedFiles = [...exported.files.entries()].map(([path, content]) => ({
      path,
      content,
    }));

    const reimport = await importFiles(desk.changes, ACTOR, exportedFiles);
    expect(reimport.created).toBe(0);
    expect(reimport.updated).toBe(0);
    expect(reimport.unchanged).toBe(2);
    expect(reimport.change).toBeUndefined();
    expect(reimport.warnings).toEqual([]);
  });
});
