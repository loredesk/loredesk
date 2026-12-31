import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ConceptDocument,
  conceptToDocument,
  MAPPED_KEYS,
  parseConceptFile,
  serializeConceptFile,
} from "./frontmatter.js";

const README_TASK = `---
type: Task
title: Approve 12% discount for ACME
description: Sales agent needs a yes/no before sending the quote.
timestamp: 2026-12-15T22:40:00Z
tags: [sales, approval]
loredesk:
  author: agent:sales
  status: published
  version: 1
task:
  kind: task
  state: open
  assignee: human:patryk
  project: projects/acme-q1-deal
  blocks: tasks/t-8k2fqa
  priority: 1
  due: 2026-12-17
---

The quote draft is in [ACME quote](../customers/acme/quote-2026-12.md).
`;

/** JSON round trip turns -0 into 0, which YAML also cannot tell apart in meaning. */
const normalise = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("parseConceptFile", () => {
  it("maps OKF fields, namespaces and body", () => {
    const { document, hasFrontmatter, warnings } = parseConceptFile(README_TASK);
    expect(hasFrontmatter).toBe(true);
    expect(warnings).toEqual([]);
    expect(document).toMatchObject({
      type: "Task",
      title: "Approve 12% discount for ACME",
      timestamp: "2026-12-15T22:40:00Z",
      tags: ["sales", "approval"],
      extra: {},
      loredesk: { author: "agent:sales", status: "published", version: 1 },
      task: { state: "open", due: "2026-12-17", priority: 1 },
    });
    expect(document.body).toBe(
      "The quote draft is in [ACME quote](../customers/acme/quote-2026-12.md).\n",
    );
  });

  it("keeps unknown keys in extra, in order, with nested values", () => {
    const { document } = parseConceptFile(
      "---\ntype: Reference\nzeta: 1\nsource:\n  url: https://x.y\n  pages: [1, 2]\nalpha: null\n---\nBody",
    );
    expect(Object.keys(document.extra)).toEqual(["zeta", "source", "alpha"]);
    expect(document.extra).toEqual({
      zeta: 1,
      source: { url: "https://x.y", pages: [1, 2] },
      alpha: null,
    });
    expect(document.body).toBe("Body");
  });

  it("keeps wrongly shaped known fields in extra", () => {
    const { document } = parseConceptFile(
      "---\ntype: Note\ntitle: 42\ntags: solo\ntask: open\n---\n",
    );
    expect(document.title).toBeUndefined();
    expect(document.tags).toEqual([]);
    expect(document.extra).toEqual({ title: 42, tags: "solo", task: "open" });
  });

  it("never throws on bad input", () => {
    for (const text of [
      "",
      "no frontmatter",
      "---\nunclosed",
      "---\n: : [\n---\nx",
      "---\n- a\n---\nx",
    ]) {
      expect(() => parseConceptFile(text)).not.toThrow();
    }
    const bad = parseConceptFile("---\n: : [\n---\nx");
    expect(bad.hasFrontmatter).toBe(false);
    expect(bad.warnings.length).toBe(1);
    expect(bad.document.body).toBe("---\n: : [\n---\nx");
  });

  it("handles files without frontmatter, BOM and CRLF", () => {
    expect(parseConceptFile("# Hello").document).toEqual({ tags: [], extra: {}, body: "# Hello" });
    const crlf = parseConceptFile("\uFEFF---\r\ntype: Note\r\n---\r\n\r\nBody\r\n").document;
    expect(crlf.type).toBe("Note");
    expect(crlf.body).toBe("Body\r\n");
  });

  it("reads a missing type as undefined", () => {
    const { document, warnings } = parseConceptFile("---\ntitle: x\n---\n");
    expect(document.type).toBeUndefined();
    expect(warnings).toEqual([]);
  });
});

describe("serializeConceptFile", () => {
  it("round-trips the README task example", () => {
    const first = parseConceptFile(README_TASK).document;
    const text = serializeConceptFile({ ...first, type: first.type ?? "Concept" });
    expect(parseConceptFile(text).document).toEqual(first);
  });

  it("quotes values that would change meaning", () => {
    const text = serializeConceptFile({
      type: "Note",
      tags: [],
      extra: { flag: "true", num: "1.0", date: "2026-12-17", empty: "" },
      body: "",
    });
    expect(parseConceptFile(text).document.extra).toEqual({
      flag: "true",
      num: "1.0",
      date: "2026-12-17",
      empty: "",
    });
  });
});

describe("conceptToDocument metadata", () => {
  const baseConcept = {
    id: "deals/acme",
    type: "Deal",
    tags: [],
    extra: {},
    body: "Body.\n",
    status: "published" as const,
    author: "agent:sales",
    version: 3,
    updated_at: "2026-12-15T00:00:00Z",
    links: ["company/pricing", "customers/acme"],
  };

  it("emits non-default salience and deterministically sorted links while omitting defaults", () => {
    const doc = conceptToDocument(baseConcept, {
      salience: 0.82,
      links: [
        { to: "customers/acme", weight: 0.2 },
        { to: "company/pricing", weight: 0.9, kind: "depends_on" },
        { to: "notes/default", weight: 0.5 },
      ],
    });
    expect(doc.loredesk).toEqual({
      author: "agent:sales",
      status: "published",
      version: 3,
      salience: 0.82,
      links: [
        { to: "company/pricing", weight: 0.9, kind: "depends_on" },
        { to: "customers/acme", weight: 0.2 },
      ],
    });
  });

  it("never emits stale salience or links from extra.loredesk", () => {
    const doc = conceptToDocument({
      ...baseConcept,
      extra: {
        loredesk: {
          merged_into: "deals/master",
          salience: 0.99,
          links: [{ to: "stale/target", weight: 0.1 }],
        },
      },
    });
    expect(doc.loredesk).toEqual({
      author: "agent:sales",
      status: "published",
      version: 3,
      merged_into: "deals/master",
    });
  });
});

const extraKey = fc
  .string({ minLength: 1, maxLength: 12 })
  .filter((k) => !MAPPED_KEYS.includes(k) && k !== "__proto__");
const extraArb = fc.dictionary(extraKey, fc.jsonValue({ maxDepth: 3 }), { maxKeys: 8 });
const optionalText = fc.option(fc.string({ maxLength: 40 }), { nil: undefined });

describe("frontmatter properties", () => {
  it("parse(serialize(doc)) keeps every unknown key and value", () => {
    fc.assert(
      fc.property(extraArb, (extra) => {
        const text = serializeConceptFile({ type: "Concept", tags: [], extra, body: "x" });
        const parsed = parseConceptFile(text).document;
        expect(normalise(parsed.extra)).toEqual(normalise(extra));
        expect(Object.keys(parsed.extra)).toEqual(Object.keys(extra));
      }),
      { numRuns: 300 },
    );
  });

  it("serialize → parse is stable for whole documents", () => {
    fc.assert(
      fc.property(
        fc.record({
          type: fc.string({ minLength: 1, maxLength: 20 }).filter((t) => t.trim() !== ""),
          title: optionalText,
          description: optionalText,
          resource: optionalText,
          timestamp: optionalText,
          tags: fc.array(fc.string({ maxLength: 10 }), { maxLength: 5 }),
          extra: extraArb,
          body: fc.string({ maxLength: 200 }),
        }),
        (input) => {
          const doc: ConceptDocument & { type: string } = {
            type: input.type,
            tags: input.tags,
            extra: input.extra,
            body: input.body,
          };
          for (const key of ["title", "description", "resource", "timestamp"] as const) {
            const value = input[key];
            if (value !== undefined) doc[key] = value;
          }
          const once = parseConceptFile(serializeConceptFile(doc)).document;
          expect(normalise(once)).toEqual(normalise(doc));
          const twice = parseConceptFile(
            serializeConceptFile({ ...once, type: input.type }),
          ).document;
          expect(normalise(twice)).toEqual(normalise(once));
        },
      ),
      { numRuns: 300 },
    );
  });
});
