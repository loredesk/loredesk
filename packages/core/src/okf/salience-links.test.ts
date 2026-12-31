import { describe, expect, it } from "vitest";
import { createAclView } from "../acl/index.js";
import { createDesk } from "../desk.js";
import { parseConceptFile } from "../frontmatter.js";
import { linksOrderColumn } from "../storage/dialect.js";
import { ProjectService } from "../tasks/project-service.js";
import { TaskService } from "../tasks/task-service.js";
import { createTestDesk, errorCode } from "../testing.js";
import { renderBundle } from "./export.js";
import { importFiles } from "./import.js";

const ACTOR = "human:patryk";

describe("OKF frontmatter salience and link metadata", () => {
  it("exports non-default salience and link metadata in deterministic order and omits defaults", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");

    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Standard pricing rules.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "customers/acme",
      type: "Customer",
      title: "ACME",
      body: "Enterprise customer.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "notes/default-link",
      type: "Note",
      title: "Default Link Target",
      body: "Target with default link metadata.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "notes/kind-only",
      type: "Note",
      title: "Kind Only Target",
      body: "Target with kind only.\n",
    });
    await desk.changes.write("agent:sales", {
      id: "deals/acme-q1",
      type: "Deal",
      title: "ACME Q1",
      body: [
        "See [Default](../notes/default-link.md),",
        "[ACME](../customers/acme.md),",
        "[Kind Only](../notes/kind-only.md),",
        "and [Pricing](../company/pricing.md).",
      ].join("\n"),
    });

    await desk.changes.transact(ACTOR, "sleep", "set salience and link metadata", async (scope) => {
      await scope.setSalience("deals/acme-q1", 0.82);
      await scope.setSalience("company/pricing", 0);
      await scope.setSalience("customers/acme", 1);
      // Explicit default 0.5 must be omitted on export.
      await scope.setSalience("notes/default-link", 0.5);
      await scope.setLinkMetadata("deals/acme-q1", "customers/acme", 0.2, null);
      await scope.setLinkMetadata("deals/acme-q1", "company/pricing", 0.9, "depends_on");
      await scope.setLinkMetadata("deals/acme-q1", "notes/kind-only", 0.5, "example_of");
      // Default weight + null kind must be omitted.
      await scope.setLinkMetadata("deals/acme-q1", "notes/default-link", 0.5, null);
    });

    const bundle = await renderBundle(desk.storage, { clock: desk.clock });

    const dealMd = bundle.files.get("deals/acme-q1.md") ?? "";
    const dealDoc = parseConceptFile(dealMd).document;
    expect(dealDoc.loredesk).toEqual({
      author: "agent:sales",
      status: "published",
      version: 1,
      salience: 0.82,
      links: [
        { to: "company/pricing", weight: 0.9, kind: "depends_on" },
        { to: "customers/acme", weight: 0.2 },
        { to: "notes/kind-only", kind: "example_of" },
      ],
    });
    // Verify serialized YAML structure matches spec format.
    expect(dealMd).toContain("salience: 0.82\n");
    expect(dealMd).toContain(
      "  links:\n" +
        "    - to: company/pricing\n" +
        "      weight: 0.9\n" +
        "      kind: depends_on\n" +
        "    - to: customers/acme\n" +
        "      weight: 0.2\n" +
        "    - to: notes/kind-only\n" +
        "      kind: example_of\n",
    );

    // Boundary salience values 0 and 1 are emitted; default 0.5 is omitted; empty links omitted.
    const pricingDoc = parseConceptFile(bundle.files.get("company/pricing.md") ?? "").document;
    expect(pricingDoc.loredesk?.salience).toBe(0);
    expect(pricingDoc.loredesk?.links).toBeUndefined();

    const acmeDoc = parseConceptFile(bundle.files.get("customers/acme.md") ?? "").document;
    expect(acmeDoc.loredesk?.salience).toBe(1);
    expect(acmeDoc.loredesk?.links).toBeUndefined();

    const defaultDoc = parseConceptFile(bundle.files.get("notes/default-link.md") ?? "").document;
    expect(defaultDoc.loredesk?.salience).toBeUndefined();
    expect(defaultDoc.loredesk?.links).toBeUndefined();
  });

  it("overrides stale extra.loredesk.salience/links on export and never stores them in extra on import", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/target",
      type: "Note",
      body: "Target.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "company/source",
      type: "Note",
      body: "Links to [Target](./target.md).\n",
      extra: {
        custom_top: "keep-me",
        loredesk: {
          merged_into: "company/target",
          custom_flag: true,
          salience: 0.99,
          links: [{ to: "company/stale", weight: 0.11, kind: "stale" }],
        },
      },
    });

    // When live salience & link metadata are default 0.5/null, stale copies must NOT be emitted.
    const defaultBundle = await renderBundle(desk.storage, { clock: desk.clock });
    const defaultSourceDoc = parseConceptFile(
      defaultBundle.files.get("company/source.md") ?? "",
    ).document;
    expect(defaultSourceDoc.extra).toEqual({ custom_top: "keep-me" });
    expect(defaultSourceDoc.loredesk?.salience).toBeUndefined();
    expect(defaultSourceDoc.loredesk?.links).toBeUndefined();
    expect(defaultSourceDoc.loredesk?.merged_into).toBe("company/target");
    expect(defaultSourceDoc.loredesk?.custom_flag).toBe(true);

    // When live metadata is set, computed values win over stale extra.loredesk copies.
    await desk.changes.transact(ACTOR, "sleep", "set live metadata", async (scope) => {
      await scope.setSalience("company/source", 0.77);
      await scope.setLinkMetadata("company/source", "company/target", 0.85, "refines");
    });

    const liveBundle = await renderBundle(desk.storage, { clock: desk.clock });
    const liveSourceDoc = parseConceptFile(
      liveBundle.files.get("company/source.md") ?? "",
    ).document;
    expect(liveSourceDoc.loredesk?.salience).toBe(0.77);
    expect(liveSourceDoc.loredesk?.links).toEqual([
      { to: "company/target", weight: 0.85, kind: "refines" },
    ]);
    expect(liveSourceDoc.loredesk?.merged_into).toBe("company/target");
    expect(liveSourceDoc.loredesk?.custom_flag).toBe(true);

    // Importing into a fresh desk never stores salience/links in extra, preserves extra & merged_into.
    const fresh = await createTestDesk("2026-12-11T09:00:00.000Z");
    await importFiles(
      fresh.changes,
      ACTOR,
      [...liveBundle.files.entries()].map(([path, content]) => ({ path, content })),
    );
    const read = await fresh.changes.read({ ids: ["company/source"] });
    expect(read.concepts[0]?.extra).toEqual({
      custom_top: "keep-me",
      loredesk: { merged_into: "company/target" },
    });
  });

  it("round-trips salience and link metadata into a fresh desk and is idempotent on re-import", async () => {
    const srcDesk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await srcDesk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Pricing policy.\n",
    });
    await srcDesk.changes.write(ACTOR, {
      id: "customers/acme",
      type: "Customer",
      title: "ACME",
      body: "See [Pricing](../company/pricing.md).\n",
    });
    await srcDesk.changes.transact(ACTOR, "sleep", "apply weights", async (scope) => {
      await scope.setSalience("company/pricing", 0.91);
      await scope.setSalience("customers/acme", 0.35);
      await scope.setLinkMetadata("customers/acme", "company/pricing", 0.88, "depends_on");
    });

    const exported1 = await renderBundle(srcDesk.storage, { clock: srcDesk.clock });
    const bundleFiles = [...exported1.files.entries()].map(([path, content]) => ({
      path,
      content,
    }));

    // Import into a fresh desk.
    const dstDesk = await createTestDesk("2026-12-11T09:00:00.000Z");
    const imp1 = await importFiles(dstDesk.changes, ACTOR, bundleFiles);
    expect(imp1.change).toBe("c-1");
    expect(imp1.created).toBe(2);
    expect(imp1.updated).toBe(0);
    expect(imp1.unchanged).toBe(0);
    expect(imp1.warnings).toEqual([]);

    expect(
      await dstDesk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["company/pricing"],
      ),
    ).toEqual({ salience: 0.91 });
    expect(
      await dstDesk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["customers/acme"],
      ),
    ).toEqual({ salience: 0.35 });
    expect(
      await dstDesk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["customers/acme", "company/pricing"],
      ),
    ).toEqual({ weight: 0.88, kind: "depends_on" });

    // Second export matches first export byte-for-byte on concept files.
    const exported2 = await renderBundle(dstDesk.storage, { clock: dstDesk.clock });
    expect(exported2.files.get("company/pricing.md")).toBe(
      exported1.files.get("company/pricing.md"),
    );
    expect(exported2.files.get("customers/acme.md")).toBe(exported1.files.get("customers/acme.md"));

    // Re-importing the exact same files is idempotent: no change opened.
    const changesBefore = await dstDesk.storage.all<{ id: number }>("SELECT id FROM changes");
    const imp2 = await importFiles(dstDesk.changes, ACTOR, bundleFiles);
    expect(imp2.change).toBeUndefined();
    expect(imp2.created).toBe(0);
    expect(imp2.updated).toBe(0);
    expect(imp2.unchanged).toBe(2);
    expect(imp2.warnings).toEqual([]);
    const changesAfter = await dstDesk.storage.all<{ id: number }>("SELECT id FROM changes");
    expect(changesAfter).toEqual(changesBefore);
  });

  it("counts metadata-only updates as updated, supports dry-run parity, and reverts cleanly", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    const baseFiles = [
      { path: "a.md", content: "---\ntype: Note\n---\nLinks to [B](b.md).\n" },
      { path: "b.md", content: "---\ntype: Note\n---\nTarget B.\n" },
    ];
    await importFiles(desk.changes, ACTOR, baseFiles);

    // Same content, but add salience to b and link metadata to a.
    const metaUpdateFiles = [
      {
        path: "a.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  links:",
          "    - to: b",
          "      weight: 0.75",
          "      kind: references",
          "---",
          "",
          "Links to [B](b.md).",
          "",
        ].join("\n"),
      },
      {
        path: "b.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  salience: 0.9",
          "---",
          "",
          "Target B.",
          "",
        ].join("\n"),
      },
    ];

    const dry = await importFiles(desk.changes, ACTOR, metaUpdateFiles, { dryRun: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.created).toBe(0);
    expect(dry.updated).toBe(2);
    expect(dry.unchanged).toBe(0);
    expect(dry.samples?.update).toEqual(["a", "b"]);
    expect(dry.warnings).toEqual([]);

    const real = await importFiles(desk.changes, ACTOR, metaUpdateFiles);
    expect(real.change).toBe("c-2");
    expect(real.created).toBe(0);
    expect(real.updated).toBe(2);
    expect(real.unchanged).toBe(0);
    expect(real.warnings).toEqual([]);

    // Content versions stayed at 1 (no redundant revision written for metadata-only update).
    const readAfter = await desk.changes.read({ ids: ["a", "b"] });
    expect(readAfter.concepts.map((c) => c.version)).toEqual([1, 1]);

    // Dry-run of identical re-import reports 0 updated, 2 unchanged.
    const dryIdempotent = await importFiles(desk.changes, ACTOR, metaUpdateFiles, { dryRun: true });
    expect(dryIdempotent.updated).toBe(0);
    expect(dryIdempotent.unchanged).toBe(2);
    expect(dryIdempotent.samples?.update).toEqual([]);

    // Reverting c-2 restores default salience and link metadata atomically.
    await desk.changes.revert(ACTOR, "c-2");
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["b"],
      ),
    ).toEqual({ salience: 0.5 });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "b"],
      ),
    ).toEqual({ weight: 0.5, kind: null });
  });

  it("keeps existing salience and link metadata when absent in older OKF files, and resets omitted fields on listed links", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "b",
      type: "Note",
      body: "B.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "c",
      type: "Note",
      body: "C.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "a",
      type: "Note",
      body: "Links [B](b.md) and [C](c.md).\n",
    });
    await desk.changes.transact(ACTOR, "sleep", "set initial metadata", async (scope) => {
      await scope.setSalience("a", 0.85);
      await scope.setLinkMetadata("a", "b", 0.9, "depends_on");
      await scope.setLinkMetadata("a", "c", 0.25, "related");
    });

    // 1. Old v0.1/v0.2 file without salience or links must NOT reset anything.
    const legacyImport = await importFiles(desk.changes, ACTOR, [
      {
        path: "a.md",
        content: "---\ntype: Note\n---\n\nLinks [B](b.md) and [C](c.md).\n",
      },
    ]);
    expect(legacyImport.change).toBeUndefined();
    expect(legacyImport.unchanged).toBe(1);
    expect(legacyImport.updated).toBe(0);
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["a"],
      ),
    ).toEqual({ salience: 0.85 });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "b"],
      ),
    ).toEqual({ weight: 0.9, kind: "depends_on" });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "c"],
      ),
    ).toEqual({ weight: 0.25, kind: "related" });

    // 2. Listing ONLY target `b` with weight omitted and kind provided resets `b`'s weight to 0.5,
    //    while leaving unlisted target `c` and omitted `salience` untouched.
    const partialImport = await importFiles(desk.changes, ACTOR, [
      {
        path: "a.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  links:",
          "    - to: b",
          "      kind: supersedes",
          "---",
          "",
          "Links [B](b.md) and [C](c.md).",
          "",
        ].join("\n"),
      },
    ]);
    expect(partialImport.updated).toBe(1);
    expect(partialImport.unchanged).toBe(0);
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["a"],
      ),
    ).toEqual({ salience: 0.85 });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "b"],
      ),
    ).toEqual({ weight: 0.5, kind: "supersedes" });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "c"],
      ),
    ).toEqual({ weight: 0.25, kind: "related" });

    // 3. Listing `b` with weight only resets its `kind` to NULL.
    await importFiles(desk.changes, ACTOR, [
      {
        path: "a.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  links:",
          "    - to: b",
          "      weight: 0.4",
          "---",
          "",
          "Links [B](b.md) and [C](c.md).",
          "",
        ].join("\n"),
      },
    ]);
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "b"],
      ),
    ).toEqual({ weight: 0.4, kind: null });
  });

  it("clamps/ignores invalid values with INVALID_NAMESPACE warnings and resolves relative paths & duplicates", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    const files = [
      { path: "company/pricing.md", content: "---\ntype: Policy\n---\nPricing.\n" },
      { path: "company/terms.md", content: "---\ntype: Policy\n---\nTerms.\n" },
      {
        path: "customers/acme.md",
        content: [
          "---",
          "type: Customer",
          "loredesk:",
          "  salience: 1.5",
          "  links:",
          "    - not-a-mapping",
          "    - weight: 0.7",
          "    - to: https://example.com",
          "      weight: 0.8",
          "    - to: ../company/pricing.md",
          "      weight: -0.4",
          "      kind: first_kind",
          "    - to: company/pricing",
          "      weight: 1.7",
          "      kind: depends_on",
          "    - to: ../company/terms.md",
          "      weight: not-a-number",
          "      kind: '   '",
          "---",
          "",
          "See [Pricing](../company/pricing.md) and [Terms](../company/terms.md).",
          "",
        ].join("\n"),
      },
      {
        path: "notes/bad-salience-and-links.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  salience: 'very-high'",
          "  links: 'not-a-list'",
          "---",
          "",
          "Body.",
          "",
        ].join("\n"),
      },
      {
        path: "notes/neg-salience.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  salience: -0.2",
          "---",
          "",
          "Body.",
          "",
        ].join("\n"),
      },
    ];

    const dry = await importFiles(desk.changes, ACTOR, files, { dryRun: true });
    const res = await importFiles(desk.changes, ACTOR, files);
    expect(res.created).toBe(5);
    expect(dry.created).toBe(res.created);
    expect(dry.warnings).toEqual(res.warnings);

    const nsWarnings = res.warnings.filter((w) => w.code === "INVALID_NAMESPACE");
    expect(nsWarnings.length).toBeGreaterThanOrEqual(8);

    // Salience clamped: 1.5 -> 1, -0.2 -> 0, 'very-high' -> ignored (default 0.5).
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["customers/acme"],
      ),
    ).toEqual({ salience: 1 });
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["notes/neg-salience"],
      ),
    ).toEqual({ salience: 0 });
    expect(
      (
        await desk.storage.get<{ salience: number }>(
          "SELECT salience FROM concept_stats WHERE concept_id = ?",
          ["notes/bad-salience-and-links"],
        )
      )?.salience ?? 0.5,
    ).toBe(0.5);
    expect(
      await desk.storage.get<{ id: number }>(
        "SELECT id FROM change_meta WHERE kind = 'salience' AND src = ?",
        ["notes/bad-salience-and-links"],
      ),
    ).toBeUndefined();

    // Duplicate target (../company/pricing.md then company/pricing): last wins, clamped 1.7 -> 1.
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["customers/acme", "company/pricing"],
      ),
    ).toEqual({ weight: 1, kind: "depends_on" });

    // Invalid weight and blank kind ignored -> stays at default 0.5 / null.
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["customers/acme", "company/terms"],
      ),
    ).toEqual({ weight: 0.5, kind: null });

    // If an existing link already had non-default metadata, invalid weight keeps existing weight.
    await desk.changes.transact(ACTOR, "sleep", "seed terms link", async (scope) => {
      await scope.setLinkMetadata("customers/acme", "company/terms", 0.65, "old_kind");
    });
    const keepExisting = await importFiles(desk.changes, ACTOR, [
      {
        path: "customers/acme.md",
        content: [
          "---",
          "type: Customer",
          "loredesk:",
          "  links:",
          "    - to: company/terms",
          "      weight: 'bad'",
          "      kind: new_kind",
          "---",
          "",
          "See [Pricing](../company/pricing.md) and [Terms](../company/terms.md).",
          "",
        ].join("\n"),
      },
    ]);
    expect(keepExisting.updated).toBe(1);
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["customers/acme", "company/terms"],
      ),
    ).toEqual({ weight: 0.65, kind: "new_kind" });
  });

  it("warns when loredesk.links target is not linked from body or target concept is missing", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    const files = [
      { path: "b.md", content: "---\ntype: Note\n---\nTarget B.\n" },
      {
        path: "a.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  links:",
          "    - to: b",
          "      weight: 0.8",
          "    - to: ghost/missing",
          "      weight: 0.9",
          "      kind: depends_on",
          "---",
          "",
          "Body links only to [Ghost](ghost/missing.md) and NOT to b.",
          "",
        ].join("\n"),
      },
    ];

    const dry = await importFiles(desk.changes, ACTOR, files, { dryRun: true });
    const real = await importFiles(desk.changes, ACTOR, files);
    expect(dry.warnings).toEqual(real.warnings);

    // `b` is not linked in body -> INVALID_NAMESPACE warning and skipped.
    expect(
      real.warnings.some(
        (w) =>
          w.code === "INVALID_NAMESPACE" &&
          w.path === "a.md" &&
          w.message.includes("not linked from the body") &&
          w.message.includes("b"),
      ),
    ).toBe(true);
    // `ghost/missing` is linked in body but missing as a concept -> BROKEN_LINK warning,
    // while link metadata is still preserved on the broken link row.
    expect(
      real.warnings.some(
        (w) => w.code === "BROKEN_LINK" && w.path === "a.md" && w.target === "ghost/missing",
      ),
    ).toBe(true);
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "ghost/missing"],
      ),
    ).toEqual({ weight: 0.9, kind: "depends_on" });
  });

  it("handles duplicate labels to the same destination on export and import", async () => {
    const desk1 = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk1.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      body: "Pricing.\n",
    });
    await desk1.changes.write(ACTOR, {
      id: "customers/acme",
      type: "Customer",
      body: "First [Pricing](../company/pricing.md) and second [discount policy](../company/pricing.md).\n",
    });
    await desk1.changes.transact(ACTOR, "sleep", "set multi-label link", async (scope) => {
      await scope.setLinkMetadata("customers/acme", "company/pricing", 0.92, "governs");
    });

    const bundle = await renderBundle(desk1.storage, { clock: desk1.clock });
    const acmeDoc = parseConceptFile(bundle.files.get("customers/acme.md") ?? "").document;
    // Deduplicated to one entry per (src, dst).
    expect(acmeDoc.loredesk?.links).toEqual([
      { to: "company/pricing", weight: 0.92, kind: "governs" },
    ]);

    const desk2 = await createTestDesk("2026-12-11T09:00:00.000Z");
    await importFiles(
      desk2.changes,
      ACTOR,
      [...bundle.files.entries()].map(([path, content]) => ({ path, content })),
    );

    const ordCol = linksOrderColumn(desk2.storage.dialect);
    const rows = await desk2.storage.all<{
      label: string | null;
      weight: number;
      kind: string | null;
    }>(`SELECT label, weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY ${ordCol} ASC`, [
      "customers/acme",
      "company/pricing",
    ]);
    expect(rows).toEqual([
      { label: "Pricing", weight: 0.92, kind: "governs" },
      { label: "discount policy", weight: 0.92, kind: "governs" },
    ]);
  });

  it("prefixes in-batch loredesk.links targets during import --prefix", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "shared/handbook",
      type: "Guide",
      body: "Global handbook.\n",
    });

    const res = await importFiles(
      desk.changes,
      ACTOR,
      [
        {
          path: "company/pricing.md",
          content: [
            "---",
            "type: Policy",
            "loredesk:",
            "  salience: 0.88",
            "---",
            "",
            "Pricing.",
            "",
          ].join("\n"),
        },
        {
          path: "customers/acme.md",
          content: [
            "---",
            "type: Customer",
            "loredesk:",
            "  links:",
            "    - to: company/pricing",
            "      weight: 0.9",
            "      kind: depends_on",
            "    - to: shared/handbook",
            "      weight: 0.7",
            "---",
            "",
            "See [Pricing](../company/pricing.md) and [Handbook](/shared/handbook.md).",
            "",
          ].join("\n"),
        },
      ],
      { prefix: "team-a" },
    );

    expect(res.warnings).toEqual([]);
    expect(res.created).toBe(2);
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["team-a/company/pricing"],
      ),
    ).toEqual({ salience: 0.88 });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["team-a/customers/acme", "team-a/company/pricing"],
      ),
    ).toEqual({ weight: 0.9, kind: "depends_on" });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["team-a/customers/acme", "shared/handbook"],
      ),
    ).toEqual({ weight: 0.7, kind: null });
  });

  it("resolves relative-path loredesk.links targets outside the batch against the prefixed concept id", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "team-a/company/pricing",
      type: "Policy",
      body: "Pricing.\n",
    });

    const files = [
      {
        path: "customers/acme.md",
        content: [
          "---",
          "type: Customer",
          "loredesk:",
          "  links:",
          "    - to: ../company/pricing.md",
          "      weight: 0.9",
          "---",
          "",
          "See [Pricing](../company/pricing.md).",
          "",
        ].join("\n"),
      },
    ];

    const dry = await importFiles(desk.changes, ACTOR, files, { prefix: "team-a", dryRun: true });
    expect(dry.warnings).toEqual([]);
    expect(dry.created).toBe(1);

    const res = await importFiles(desk.changes, ACTOR, files, { prefix: "team-a" });
    expect(res.warnings).toEqual([]);
    expect(res.created).toBe(1);
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["team-a/customers/acme", "team-a/company/pricing"],
      ),
    ).toEqual({ weight: 0.9, kind: null });
  });

  it("resolves relative-path loredesk.links targets inside the batch with --prefix without double-prefixing", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    const files = [
      {
        path: "company/pricing.md",
        content: "---\ntype: Policy\n---\nPricing.\n",
      },
      // Include a file whose unprefixed id equals the already-prefixed target to guard against double-prefixing.
      {
        path: "team-a/company/pricing.md",
        content: "---\ntype: Policy\n---\nNested pricing.\n",
      },
      {
        path: "customers/acme.md",
        content: [
          "---",
          "type: Customer",
          "loredesk:",
          "  links:",
          "    - to: ../company/pricing.md",
          "      weight: 0.9",
          "      kind: depends_on",
          "---",
          "",
          "See [Pricing](../company/pricing.md).",
          "",
        ].join("\n"),
      },
    ];

    const dry = await importFiles(desk.changes, ACTOR, files, { prefix: "team-a", dryRun: true });
    expect(dry.warnings).toEqual([]);
    expect(dry.created).toBe(3);

    const res = await importFiles(desk.changes, ACTOR, files, { prefix: "team-a" });
    expect(res.warnings).toEqual([]);
    expect(res.created).toBe(3);
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["team-a/customers/acme", "team-a/company/pricing"],
      ),
    ).toEqual({ weight: 0.9, kind: "depends_on" });
  });

  it("does not apply salience or link metadata to concepts skipped by onExisting='skip'", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "b",
      type: "Note",
      body: "B.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "a",
      type: "Note",
      body: "See [B](b.md).\n",
    });
    await desk.changes.transact(ACTOR, "sleep", "initial meta", async (scope) => {
      await scope.setSalience("a", 0.3);
      await scope.setLinkMetadata("a", "b", 0.2, "initial");
    });

    const files = [
      {
        path: "a.md",
        content: [
          "---",
          "type: Note",
          "loredesk:",
          "  salience: 0.95",
          "  links:",
          "    - to: b",
          "      weight: 0.99",
          "      kind: overwritten",
          "---",
          "",
          "See [B](b.md).",
          "",
        ].join("\n"),
      },
    ];

    const dry = await importFiles(desk.changes, ACTOR, files, {
      onExisting: "skip",
      dryRun: true,
    });
    const real = await importFiles(desk.changes, ACTOR, files, { onExisting: "skip" });
    expect(dry.updated).toBe(0);
    expect(real.change).toBeUndefined();
    expect(real.updated).toBe(0);
    expect(real.skipped).toEqual(["a.md"]);

    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["a"],
      ),
    ).toEqual({ salience: 0.3 });
    expect(
      await desk.storage.get<{ weight: number; kind: string | null }>(
        "SELECT weight, kind FROM links WHERE src = ? AND dst = ?",
        ["a", "b"],
      ),
    ).toEqual({ weight: 0.2, kind: "initial" });
  });

  it("filters hidden targets from loredesk.links under ACL and draft visibility, and enforces ACL on import", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    const projects = new ProjectService({ changes: desk.changes });
    const tasks = new TaskService({ changes: desk.changes });

    await projects.projectCreate(ACTOR, {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Confidential.\n",
    });
    const secretTask = await tasks.taskCreate(ACTOR, {
      title: "Secret Task",
      body: "Confidential task.\n",
      project: "projects/secret-proj",
    });
    await desk.changes.write(ACTOR, {
      id: "public/target",
      type: "Note",
      body: "Public.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "public/draft-target",
      type: "Note",
      status: "draft",
      body: "Draft.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "secret/doc",
      type: "Note",
      body: "Hidden by ACL.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "public/source",
      type: "Note",
      body: [
        "Links to [Public](./target.md),",
        "[Draft](./draft-target.md),",
        "[Secret](../secret/doc.md),",
        `[Secret Task](../${secretTask.id}.md).`,
      ].join("\n"),
    });

    await desk.changes.transact(ACTOR, "sleep", "weight all links", async (scope) => {
      await scope.setSalience("public/source", 0.8);
      await scope.setLinkMetadata("public/source", "public/target", 0.9, "depends_on");
      await scope.setLinkMetadata("public/source", "public/draft-target", 0.85, "draft_ref");
      await scope.setLinkMetadata("public/source", "secret/doc", 0.95, "secret_ref");
      await scope.setLinkMetadata("public/source", secretTask.id, 0.91, "task_ref");
    });

    const restrictedAcl = createAclView("agent:reader", [
      { actor: "agent:reader", prefix: "", access: "read" },
      { actor: "agent:reader", prefix: "secret/", access: "none" },
      { actor: "agent:reader", prefix: "projects/secret-proj", access: "none" },
    ]);

    // Without drafts + with ACL: only `public/target` is visible in loredesk.links.
    const aclBundle = await renderBundle(desk.storage, {
      clock: desk.clock,
      acl: restrictedAcl,
      includeDrafts: false,
    });
    const sourceMd = aclBundle.files.get("public/source.md") ?? "";
    const sourceDoc = parseConceptFile(sourceMd).document;
    expect(sourceDoc.loredesk?.salience).toBe(0.8);
    expect(sourceDoc.loredesk?.links).toEqual([
      { to: "public/target", weight: 0.9, kind: "depends_on" },
    ]);

    // With drafts enabled + same ACL: readable draft link appears, ACL-hidden & D3-hidden still omitted.
    const aclWithDrafts = await renderBundle(desk.storage, {
      clock: desk.clock,
      acl: restrictedAcl,
      includeDrafts: true,
    });
    const sourceWithDraftsDoc = parseConceptFile(
      aclWithDrafts.files.get("public/source.md") ?? "",
    ).document;
    expect(sourceWithDraftsDoc.loredesk?.links).toEqual([
      { to: "public/draft-target", weight: 0.85, kind: "draft_ref" },
      { to: "public/target", weight: 0.9, kind: "depends_on" },
    ]);

    // Read-only ACL actor cannot import metadata-only updates.
    expect(
      await errorCode(() =>
        importFiles(
          desk.changes,
          "agent:reader",
          [
            {
              path: "public/source.md",
              content: [
                "---",
                "type: Note",
                "loredesk:",
                "  salience: 0.1",
                "---",
                "",
                "Links to [Public](./target.md).",
                "",
              ].join("\n"),
            },
          ],
          { acl: restrictedAcl },
        ),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await desk.storage.get<{ salience: number }>(
        "SELECT salience FROM concept_stats WHERE concept_id = ?",
        ["public/source"],
      ),
    ).toEqual({ salience: 0.8 });
  });

  it("omits loredesk.salience and loredesk.links on as_of exports and public bundles", async () => {
    const desk = await createTestDesk("2026-12-10T09:00:00.000Z");
    await desk.changes.write(ACTOR, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Pricing.\n",
    });
    await desk.changes.write(ACTOR, {
      id: "customers/acme",
      type: "Customer",
      title: "ACME",
      body: "See [Pricing](../company/pricing.md).\n",
    });
    await desk.changes.transact(ACTOR, "sleep", "set salience and link", async (scope) => {
      await scope.setSalience("customers/acme", 0.9);
      await scope.setLinkMetadata("customers/acme", "company/pricing", 0.85, "depends_on");
    });

    // Current export includes them.
    const current = await renderBundle(desk.storage, { clock: desk.clock });
    const currentDoc = parseConceptFile(current.files.get("customers/acme.md") ?? "").document;
    expect(currentDoc.loredesk?.salience).toBe(0.9);
    expect(currentDoc.loredesk?.links).toEqual([
      { to: "company/pricing", weight: 0.85, kind: "depends_on" },
    ]);

    // as_of export omits both.
    const historical = await renderBundle(desk.storage, { asOf: "c-2", clock: desk.clock });
    const histDoc = parseConceptFile(historical.files.get("customers/acme.md") ?? "").document;
    expect(histDoc.loredesk?.salience).toBeUndefined();
    expect(histDoc.loredesk?.links).toBeUndefined();

    // Public bundle (/p/bundle.tar.gz) omits both.
    const fullDesk = createDesk({ storage: desk.storage, clock: desk.clock });
    const pubBundle = await fullDesk.publicRead.renderPublicBundle();
    const pubDoc = parseConceptFile(pubBundle.files.get("customers/acme.md") ?? "").document;
    expect(pubDoc.loredesk?.salience).toBeUndefined();
    expect(pubDoc.loredesk?.links).toBeUndefined();
  });
});
