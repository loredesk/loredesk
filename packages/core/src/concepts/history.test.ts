import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAclView } from "../acl/index.js";
import { createTestDesk, errorCode, type TestDesk } from "../testing.js";
import { applyEdit, computeEdit } from "./revisions.js";

let desk: TestDesk;
beforeEach(async () => {
  desk = await createTestDesk("2026-12-01T09:00:00.000Z");
});
afterEach(async () => {
  await desk.storage.close();
});

const A = "agent:writer";
const H = "human:patryk";
const HOUR = 3_600_000;

async function body(id: string, as_of?: string): Promise<string | undefined> {
  const { concepts } = await desk.changes.read(
    as_of === undefined ? { ids: [id] } : { ids: [id], as_of },
  );
  return concepts[0]?.body;
}

describe("history scenario (AGENTS.md)", () => {
  it("write → write → revert → read(as_of) returns each state", async () => {
    const v1 = await desk.changes.write(A, {
      id: "company/pricing",
      type: "Policy",
      body: "Cap 10%.",
    });
    desk.clock.advance(HOUR);
    const v2 = await desk.changes.write(A, {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Cap 15%.",
      expected_version: 1,
    });
    desk.clock.advance(HOUR);
    const revert = await desk.changes.revert(H, v2.change);
    expect(revert).toEqual({
      change: "c-3",
      reverted: [{ id: "company/pricing", version: 3, deleted: false }],
      overwritten: [],
    });

    expect(await body("company/pricing")).toBe("Cap 10%.");
    expect(await body("company/pricing", v1.change)).toBe("Cap 10%.");
    expect(await body("company/pricing", v2.change)).toBe("Cap 15%.");
    expect(await body("company/pricing", "c-3")).toBe("Cap 10%.");
    const [atV2] = (await desk.changes.read({ ids: ["company/pricing"], as_of: v2.change }))
      .concepts;
    expect(atV2).toMatchObject({
      version: 2,
      title: "Pricing",
      author: A,
      updated_at: "2026-12-01T10:00:00.000Z",
    });
    const [now] = (await desk.changes.read({ ids: ["company/pricing"] })).concepts;
    expect(now).toMatchObject({ version: 3, author: H });
    expect(now?.title).toBeUndefined();

    const change = await desk.storage.get("SELECT kind, reverts, actor FROM changes WHERE id = 3");
    expect(change).toEqual({ kind: "revert", reverts: 2, actor: H });
    const events = await desk.storage.all<{ kind: string }>(
      "SELECT kind FROM events WHERE seq > 2 ORDER BY seq",
    );
    expect(events.map((e) => e.kind)).toEqual(["concept.written", "change.reverted"]);
  });

  it("revert of a multi-concept change restores all of them", async () => {
    await desk.changes.write(A, { id: "a", type: "Note", body: "a1" });
    await desk.changes.write(A, { id: "b", type: "Note", body: "b1" });
    const batch = await desk.changes.writeBatch(
      A,
      [
        { id: "a", type: "Note", body: "a2", expected_version: 1 },
        { id: "b", type: "Note", body: "b2", expected_version: 1 },
        { id: "c", type: "Note", body: "c1" },
      ],
      { kind: "import", log: "bulk" },
    );
    expect(batch.change).toBe("c-3");
    expect(await desk.storage.get("SELECT kind, message FROM changes WHERE id = 3")).toEqual({
      kind: "import",
      message: "bulk",
    });

    const result = await desk.changes.revert(H, "c-3");
    expect(result.reverted).toEqual([
      { id: "a", version: 3, deleted: false },
      { id: "b", version: 3, deleted: false },
      { id: "c", version: 2, deleted: true },
    ]);
    const now = await desk.changes.read({ ids: ["a", "b", "c"] });
    expect(now.concepts.map((c) => c.body)).toEqual(["a1", "b1"]);
    expect(now.missing).toEqual(["c"]);

    const atBatch = await desk.changes.read({ ids: ["a", "b", "c"], as_of: "c-3" });
    expect(atBatch.concepts.map((c) => c.body)).toEqual(["a2", "b2", "c1"]);

    // Reverting the revert brings the batch back, including the deleted concept.
    await desk.changes.revert(H, result.change ?? "");
    const again = await desk.changes.read({ ids: ["a", "b", "c"] });
    expect(again.concepts.map((c) => c.body)).toEqual(["a2", "b2", "c1"]);
  });

  it("a batch is all or nothing", async () => {
    await desk.changes.write(A, { id: "a", type: "Note", body: "a1" });
    const code = await errorCode(() =>
      desk.changes.writeBatch(A, [
        { id: "b", type: "Note", body: "b1" },
        { id: "a", type: "Note", body: "a2", expected_version: 7 },
      ]),
    );
    expect(code).toBe("VERSION_CONFLICT");
    expect((await desk.changes.read({ ids: ["b"] })).missing).toEqual(["b"]);
    expect(await desk.storage.get("SELECT COUNT(*) AS n FROM changes")).toEqual({ n: 1 });
  });
});

describe("tombstones and restore", () => {
  it("delete is a revision that revert undoes", async () => {
    await desk.changes.write(A, { id: "notes/x", type: "Note", body: "hello [y](./y.md)" });
    await desk.changes.write(A, { id: "notes/y", type: "Note", body: "y" });
    const del = await desk.changes.delete(H, {
      id: "notes/x",
      expected_version: 1,
      log: "cleanup",
    });
    expect(del).toEqual({ id: "notes/x", version: 2, change: "c-3" });
    expect((await desk.changes.read({ ids: ["notes/x"] })).missing).toEqual(["notes/x"]);
    expect(
      (await desk.changes.read({ ids: ["notes/y"], with_backlinks: true })).concepts[0]?.backlinks,
    ).toEqual([]);
    expect(await errorCode(() => desk.changes.delete(H, { id: "notes/x" }))).toBe("NOT_FOUND");

    const history = await desk.changes.history("notes/x");
    expect(history.map((h) => [h.version, h.change, h.deleted, h.message])).toEqual([
      [2, "c-3", true, "cleanup"],
      [1, "c-1", false, undefined],
    ]);

    await desk.changes.revert(H, "c-3");
    const [restored] = (await desk.changes.read({ ids: ["notes/x"] })).concepts;
    expect(restored).toMatchObject({ version: 3, body: "hello [y](./y.md)", links: ["notes/y"] });

    // Re-creating after a delete continues the version sequence.
    await desk.changes.delete(H, { id: "notes/x" });
    const recreated = await desk.changes.write(A, { id: "notes/x", type: "Note", body: "new" });
    expect(recreated.version).toBe(5);
  });

  it("restores a single concept version with id@version", async () => {
    for (const [i, text] of ["one", "two", "three"].entries()) {
      await desk.changes.write(A, {
        id: "a",
        type: "Note",
        body: text,
        ...(i > 0 ? { expected_version: i } : {}),
      });
    }
    const result = await desk.changes.revert(H, "a@1");
    expect(result.reverted).toEqual([{ id: "a", version: 4, deleted: false }]);
    expect(await body("a")).toBe("one");
    expect(await desk.changes.revert(H, "a@4")).toEqual({ reverted: [], overwritten: [] });
    expect(await errorCode(() => desk.changes.revert(H, "a@9"))).toBe("NOT_FOUND");
    expect(await errorCode(() => desk.changes.revert(H, "c-99"))).toBe("NOT_FOUND");
    expect(await errorCode(() => desk.changes.revert(H, "nonsense"))).toBe("INVALID_ID");
  });

  it("reports later edits that a change revert overwrites", async () => {
    await desk.changes.write(A, { id: "a", type: "Note", body: "1" });
    await desk.changes.write(A, { id: "a", type: "Note", body: "2", expected_version: 1 });
    await desk.changes.write(A, { id: "a", type: "Note", body: "3", expected_version: 2 });
    const result = await desk.changes.revert(H, "c-2");
    expect(result.overwritten).toEqual(["a"]);
    expect(await body("a")).toBe("1");
  });
});

describe("diff", () => {
  it("shows frontmatter changes and a unified body diff", async () => {
    await desk.changes.write(A, {
      id: "a",
      type: "Note",
      title: "Old",
      tags: ["x"],
      extra: { owner: "ops", keep: true },
      body: "line 1\nline 2\nline 3\n",
    });
    await desk.changes.write(A, {
      id: "a",
      type: "Note",
      title: "New",
      tags: ["x", "y"],
      extra: { keep: true, region: "eu" },
      status: "draft",
      body: "line 1\nline two\nline 3\n",
      expected_version: 1,
    });
    const diff = await desk.changes.diff("a", 1, 2);
    expect(diff.frontmatter).toEqual([
      { field: "title", from: "Old", to: "New" },
      { field: "tags", from: ["x"], to: ["x", "y"] },
      { field: "status", from: "published", to: "draft" },
      { field: "extra.owner", from: "ops" },
      { field: "extra.region", to: "eu" },
    ]);
    expect(diff.patch).toContain("--- a@1");
    expect(diff.patch).toContain("+++ a@2");
    expect(diff.patch).toContain("-line 2");
    expect(diff.patch).toContain("+line two");
    expect((await desk.changes.diff("a", 2, 2)).patch).toBe("");
    expect(await errorCode(() => desk.changes.diff("a", 1, 3))).toBe("NOT_FOUND");
  });
});

describe("tags and as_of", () => {
  it("resolves change ids, tags and ISO dates", async () => {
    await desk.changes.write(A, { id: "a", type: "Note", body: "dec 1" });
    expect(await desk.changes.tag(H, "before-q1-pricing")).toEqual({
      name: "before-q1-pricing",
      change: "c-1",
    });
    desk.clock.set("2026-12-03T12:00:00.000Z");
    await desk.changes.write(A, { id: "a", type: "Note", body: "dec 3", expected_version: 1 });

    expect(await body("a", "before-q1-pricing")).toBe("dec 1");
    expect(await body("a", "2026-12-02")).toBe("dec 1");
    expect(await body("a", "2026-12-03")).toBe("dec 3");
    expect(await body("a", "2026-12-03T11:59:59Z")).toBe("dec 1");
    expect(await body("a", "2026-12-03T13:00:00+01:00")).toBe("dec 3");
    expect(await body("a", "c-0001")).toBe("dec 1");
    expect((await desk.changes.read({ ids: ["a"], as_of: "2026-11-01" })).missing).toEqual(["a"]);
    expect(await errorCode(() => desk.changes.read({ ids: ["a"], as_of: "c-42" }))).toBe(
      "NOT_FOUND",
    );
    expect(await errorCode(() => desk.changes.read({ ids: ["a"], as_of: "no-such-tag" }))).toBe(
      "NOT_FOUND",
    );
  });

  it("rejects ambiguous or duplicate tag names", async () => {
    expect(await errorCode(() => desk.changes.tag(H, "first"))).toBe("NOT_FOUND");
    await desk.changes.write(A, { id: "a", type: "Note", body: "" });
    for (const bad of ["c-12", "2026-12-01", "Upper", "", "-x"]) {
      expect(await errorCode(() => desk.changes.tag(H, bad))).toBe("INVALID_ID");
    }
    await desk.changes.tag(H, "v0.1");
    expect(await errorCode(() => desk.changes.tag(H, "v0.1"))).toBe("INVALID_ID");
  });

  it("computes backlinks as of a change", async () => {
    await desk.changes.write(A, { id: "a", type: "Note", body: "to [b](./b.md)" });
    await desk.changes.write(A, { id: "b", type: "Note", body: "" });
    await desk.changes.write(A, { id: "a", type: "Note", body: "nothing", expected_version: 1 });
    const then = await desk.changes.read({ ids: ["b"], with_backlinks: true, as_of: "c-2" });
    expect(then.concepts[0]?.backlinks).toEqual(["a"]);
    const now = await desk.changes.read({ ids: ["b"], with_backlinks: true });
    expect(now.concepts[0]?.backlinks).toEqual([]);
  });
});

describe("revision storage", () => {
  it("edit scripts round-trip", () => {
    const cases: [string, string][] = [
      ["", ""],
      ["", "abc"],
      ["abc", ""],
      ["hello world", "hello brave world"],
      ["a".repeat(5000), `${"a".repeat(2500)}b${"a".repeat(2500)}`],
      ["zażółć gęślą 😀 jaźń", "zażółć 😀 gęślą jaźń!"],
      ["x".repeat(3000), "y".repeat(3000)],
    ];
    for (const [from, to] of cases) expect(applyEdit(from, computeEdit(from, to))).toBe(to);
  });

  it("1000 small edits keep history under 5% of naive full snapshots", {
    timeout: 60_000,
  }, async () => {
    // Deterministic, varied prose (~6 KB) so gzip does not get an unrealistically easy job.
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const words = Array.from({ length: 400 }, (_, i) =>
      Array.from({ length: 3 + (i % 7) }, () =>
        String.fromCharCode(97 + Math.floor(rand() * 26)),
      ).join(""),
    );
    const sentence = () => {
      const n = 8 + Math.floor(rand() * 10);
      const s = Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" ");
      return `${s[0]?.toUpperCase()}${s.slice(1)}.`;
    };
    let text = Array.from({ length: 12 }, () => Array.from({ length: 6 }, sentence).join(" ")).join(
      "\n\n",
    );
    expect(text.length).toBeGreaterThan(5000);

    const id = "company/handbook";
    const meta = { type: "Guide", title: "Handbook", tags: ["ops"] };
    let naive = 0;
    const expected = new Map<number, string>();
    for (let v = 1; v <= 1000; v++) {
      if (v > 1) {
        const at = Math.floor(rand() * text.length);
        text =
          rand() < 0.5
            ? `${text.slice(0, at)} ${sentence()}${text.slice(at)}`
            : `${text.slice(0, at)}${text.slice(at + 20)}`;
      }
      await desk.changes.write(A, {
        id,
        ...meta,
        body: text,
        ...(v > 1 ? { expected_version: v - 1 } : {}),
      });
      // What T1.4 stored: one JSON snapshot of frontmatter + body per version.
      naive += JSON.stringify({ ...meta, extra: {}, status: "published", body: text }).length;
      if (v % 37 === 0 || v === 1000 || v <= 12) expected.set(v, text);
    }
    const stored = await desk.storage.get<{ n: number }>(
      `SELECT
         (SELECT COALESCE(SUM(LENGTH(snapshot)), 0) + COALESCE(SUM(LENGTH(body_hash)), 0)
                 + COALESCE(SUM(LENGTH(body_delta)), 0)
            FROM concept_revisions WHERE concept_id = ?)
       + (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM blobs) AS n`,
      [id],
    );
    const ratio = (stored?.n ?? Number.POSITIVE_INFINITY) / naive;
    expect(ratio).toBeLessThan(0.05);

    for (const [version, want] of expected) {
      const { concepts } = await desk.changes.read({ ids: [id], as_of: `c-${version}` });
      expect(concepts[0]?.body).toBe(want);
      expect(concepts[0]?.version).toBe(version);
    }
    const keyframes = await desk.storage.get(
      "SELECT COUNT(*) AS n FROM concept_revisions WHERE body_hash IS NOT NULL",
    );
    expect(keyframes).toEqual({ n: 100 });
  });
});

describe("Issue #191: history line stats, change concepts, and revert expected_version", () => {
  it("computes additions, deletions, and verified_by on history() including tombstones", async () => {
    await desk.changes.write(A, {
      id: "arch/vault",
      type: "Doc",
      body: "line 1\nline 2\nline 3",
      log: "initial vault doc",
    });
    desk.clock.advance(HOUR);
    await desk.changes.write(H, {
      id: "arch/vault",
      type: "Doc",
      body: "line 1\nline 2 updated\nline 3\nline 4",
      extra: { verified_by: "human:patryk" },
      expected_version: 1,
      log: "human review & update",
    });
    desk.clock.advance(HOUR);
    await desk.changes.delete(H, { id: "arch/vault", expected_version: 2, log: "delete doc" });

    const hist = await desk.changes.history("arch/vault");
    expect(hist.map((r) => r.version)).toEqual([3, 2, 1]);

    // v1: initial 3 lines -> +3, -0, unverified
    const v1 = hist[2];
    expect(v1?.additions).toBe(3);
    expect(v1?.deletions).toBe(0);
    expect(v1?.verified_by).toBeUndefined();

    // v2: line 2 modified (+1/-1) and line 4 added (+1) -> +2, -1, verified_by populated
    const v2 = hist[1];
    expect(v2?.additions).toBe(2);
    expect(v2?.deletions).toBe(1);
    expect(v2?.verified_by).toBe("human:patryk");

    // v3: tombstone after 4-line body -> +0, -4
    const v3 = hist[0];
    expect(v3?.deleted).toBe(true);
    expect(v3?.additions).toBe(0);
    expect(v3?.deletions).toBe(4);
  });

  it("respects ACL body redaction when computing history() additions/deletions", async () => {
    await desk.changes.write(H, {
      id: "secret/keys",
      type: "Doc",
      body: "top secret",
    });
    await desk.changes.write(H, {
      id: "public/guide",
      type: "Doc",
      body: "Intro\nSee [secret](../secret/keys.md) for details.",
    });
    await desk.changes.write(H, {
      id: "public/guide",
      type: "Doc",
      body: "Intro\nSee [secret](../secret/keys.md) for details.\nAdded public line.",
      expected_version: 1,
    });

    const restrictedAcl = createAclView("agent:reader", [
      { actor: "agent:reader", prefix: "secret/", access: "none" },
      { actor: "agent:reader", prefix: "public/", access: "read" },
    ]);

    const hist = await desk.changes.history("public/guide", { acl: restrictedAcl });
    expect(hist.map((r) => r.version)).toEqual([2, 1]);
    expect(hist[1]?.additions).toBe(2);
    expect(hist[1]?.deletions).toBe(0);
    expect(hist[0]?.additions).toBe(1);
    expect(hist[0]?.deletions).toBe(0);

    // Hidden concept still returns NOT_FOUND
    await expect(desk.changes.history("secret/keys", { acl: restrictedAcl })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );
  });

  it("enforces optimistic concurrency via expected_version on append-only revert()", async () => {
    await desk.changes.write(H, {
      id: "arch/vault",
      type: "Doc",
      body: "v1 body",
      log: "v1",
    });
    await desk.changes.write(A, {
      id: "arch/vault",
      type: "Doc",
      body: "v2 agent body",
      expected_version: 1,
      log: "v2",
    });
    await desk.changes.write(A, {
      id: "arch/vault",
      type: "Doc",
      body: "v3 agent body",
      expected_version: 2,
      log: "v3",
    });

    // Stale expected_version -> CONFLICT with current_version
    await expect(
      desk.changes.revert(H, "arch/vault@1", { expected_version: 2 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { id: "arch/vault", expected_version: 2, current_version: 3 },
    });

    // Matching expected_version -> append-only v4, history v1..v3 preserved intact
    const reverted = await desk.changes.revert(H, "arch/vault@1", {
      expected_version: 3,
      log: "restore v1",
    });
    expect(reverted.reverted).toEqual([{ id: "arch/vault", version: 4, deleted: false }]);

    const hist = await desk.changes.history("arch/vault");
    expect(hist.map((r) => r.version)).toEqual([4, 3, 2, 1]);
    expect(await body("arch/vault")).toBe("v1 body");
    expect(await body("arch/vault", hist[1]?.change)).toBe("v3 agent body");
  });

  it("populates ChangeSummary.concepts in listChangesPage() and filters hidden concepts under ACL", async () => {
    await desk.changes.writeBatch(
      H,
      [
        { id: "public/a", type: "Doc", body: "a" },
        { id: "secret/b", type: "Doc", body: "b" },
      ],
      { log: "mixed batch" },
    );
    await desk.changes.write(A, {
      id: "public/a",
      type: "Doc",
      body: "a v2",
      expected_version: 1,
      log: "update public/a",
    });

    const fullPage = await desk.changes.listChangesPage({ limit: 10 });
    expect(fullPage.changes[0]?.concepts).toEqual([{ id: "public/a", version: 2 }]);
    expect(fullPage.changes[1]?.concepts).toEqual([
      { id: "public/a", version: 1 },
      { id: "secret/b", version: 1 },
    ]);

    const restrictedAcl = createAclView("agent:reader", [
      { actor: "agent:reader", prefix: "secret/", access: "none" },
      { actor: "agent:reader", prefix: "public/", access: "read" },
    ]);
    const filteredPage = await desk.changes.listChangesPage({ limit: 10 }, { acl: restrictedAcl });
    expect(filteredPage.changes[0]?.concepts).toEqual([{ id: "public/a", version: 2 }]);
    // Mixed change must only expose public/a and never leak secret/b
    expect(filteredPage.changes[1]?.concepts).toEqual([{ id: "public/a", version: 1 }]);
  });
});
