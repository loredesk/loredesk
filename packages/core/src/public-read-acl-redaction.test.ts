import { afterEach, describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "./acl/index.js";
import { createFakeClock } from "./clock.js";
import { createDesk, type Desk } from "./desk.js";
import { openDatabase } from "./storage/open.js";
import type { Storage } from "./storage/types.js";
import { isPostgresTestDialect } from "./testing.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function newDesk(): Promise<{ desk: Desk; storage: Storage }> {
  const clock = createFakeClock("2026-12-17T09:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({ storage, clock });
  cleanups.push(() => desk.close());
  await desk.actors.addActor("human:owner", { name: "Owner" });
  return { desk, storage };
}

async function write(
  desk: Desk,
  id: string,
  body: string,
  status: "published" | "draft" = "published",
): Promise<void> {
  await desk.changes.write("human:owner", { id, type: "Note", title: id, body, status, log: "w" });
}

describe("anonymous public-read redaction scanner", () => {
  it("redacts hidden ids written as /p/ public-page routes, including percent-encoded ids (ACL and drafts)", async () => {
    const { desk } = await newDesk();
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "public/", "read");
    await write(desk, "secret/plan", "Secret plan.");
    await write(desk, "drafts/wip", "Draft.", "draft");
    const body = [
      "[ref](/p/secret/plan)",
      "[d](/p/drafts/wip)",
      "[enc](/p/secret%2Fplan)",
      "[rel](p/secret/plan)",
      "plain /p/secret/plan and p/drafts/wip",
      '<a href="/p/secret/plan">x</a>',
      "[[/p/secret/plan|Wiki]]",
      "[ok](/p/public/guide)",
      "code: `/p/secret%2Fplan`",
    ].join("\n\n");
    await write(desk, "public/guide", body);

    const concept = (await desk.publicRead.read({ ids: ["public/guide"] })).concepts[0];
    expect(concept).toBeDefined();
    const text = concept?.body ?? "";
    expect(text).not.toContain("secret/plan");
    expect(text).not.toContain("secret%2Fplan");
    expect(text).not.toContain("drafts/wip");
    expect(text).toContain("/p/public/guide");
    expect(text).toContain("Wiki");
    for (const link of concept?.links ?? []) {
      expect(link).not.toMatch(/secret|drafts/);
    }
  });

  it("redacts ids of tasks hidden only through D3 project inheritance in bodies, wikilinks, links and search", async () => {
    const { desk } = await newDesk();
    await desk.projects.projectCreate("human:owner", { slug: "pub", title: "Public", goal: "g" });
    await desk.projects.projectCreate("human:owner", { slug: "hush", title: "Hush", goal: "g" });
    const hidden = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden task",
      body: "hidden",
      project: "projects/hush",
    });
    const visible = await desk.tasks.taskCreate("human:owner", {
      title: "Visible task",
      body: `see ${hidden.id}`,
      project: "projects/pub",
    });
    await write(
      desk,
      "public/guide",
      "Zorblax [[" +
        hidden.id +
        "]] and " +
        hidden.id +
        " and [t](/" +
        hidden.id +
        ") and [p](/p/" +
        hidden.id.replace("/", "%2F") +
        ") and ghost tasks/t-aaaaaa",
    );
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "public/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "tasks/", "read");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "projects/pub", "read");

    const guide = (await desk.publicRead.read({ ids: ["public/guide"] })).concepts[0];
    expect(guide?.body).not.toContain(hidden.id);
    expect(guide?.body).toContain("tasks/t-aaaaaa");
    expect(guide?.links ?? []).not.toContain(hidden.id);

    const task = (await desk.publicRead.read({ ids: [visible.id] })).concepts[0];
    expect(task?.body).not.toContain(hidden.id);

    // Deferred to #63 (PostgreSQL FTS)
    if (!isPostgresTestDialect()) {
      const search = await desk.publicRead.search({ query: "zorblax" });
      expect(search.hits.length).toBeGreaterThan(0);
      expect(JSON.stringify(search)).not.toContain(hidden.id);
    }

    const page = await desk.publicRead.readPublicPage("public/guide");
    expect(page).toBeDefined();
    expect(JSON.stringify(page)).not.toContain(hidden.id);

    const tasks = await desk.publicRead.listTasks({});
    expect(JSON.stringify(tasks)).not.toContain(hidden.id);
  });

  it("stays fast and never fails with >10k hidden ids", async () => {
    const { desk, storage } = await newDesk();
    const para =
      "Lorem ipsum dolor sit amet consectetur adipiscing elit. See secret/bulk/b1 and [x](/p/secret%2Fbulk%2Fb2).\n\n";
    let body = "";
    while (body.length < 110 * 1024) body += para;
    await write(desk, "public/big", body);
    const at = "2026-12-17T09:00:00.000Z";
    await storage.transaction(async (tx) => {
      const change = await tx.run(
        "INSERT INTO changes (at, actor, kind, message) VALUES (?, ?, ?, ?)",
        [at, "human:owner", "write", "bulk"],
      );
      const changeId = Number(change.lastInsertRowid ?? 1);
      for (let i = 0; i < 11000; i++) {
        const id = `secret/bulk/b${i}`;
        const snapshot = JSON.stringify({
          type: "Note",
          title: id,
          status: "published",
          body: "h",
        });
        await tx.run(
          "INSERT INTO concepts (id, type, title, status, body, version, created_at, updated_at, author) VALUES (?, 'Note', ?, 'published', 'h', 1, ?, ?, 'human:owner')",
          [id, id, at, at],
        );
        await tx.run(
          "INSERT INTO concept_revisions (concept_id, version, change_id, snapshot) VALUES (?, 1, ?, ?)",
          [id, changeId, snapshot],
        );
      }
    });
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "public/", "read");

    const t0 = performance.now();
    const read = await desk.publicRead.read({ ids: ["public/big"] });
    const elapsed = performance.now() - t0;
    const text = read.concepts[0]?.body ?? "";
    expect(text).not.toContain("secret/bulk/b1 ");
    expect(text).not.toContain("secret%2Fbulk%2Fb2");
    expect(text).toContain("[redacted]");
    expect(elapsed).toBeLessThan(5000);
    const pages = await desk.publicRead.listPublicPages({});
    expect(pages.pages.map((p) => p.id)).toEqual(["public/big"]);
  });

  it("scans long %2f runs and repeated route prefixes in linear time", {
    timeout: 60_000,
  }, async () => {
    const { desk } = await newDesk();
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "public/", "read");
    await write(desk, "secret/plan", "Secret plan.");
    await write(desk, "2f/2f", "Hidden id starting with 2f.");
    const generators: Record<string, (n: number) => string> = {
      pct2f: (n) => "%2f".repeat(Math.floor(n / 3)),
      pct2F: (n) => "%2F".repeat(Math.floor(n / 3)),
      pct2fSpaced: (n) => ("%2f".repeat(30) + " secret%2Fplan ").repeat(Math.floor(n / 106)),
      pct2fHidden2f: (n) => "%2f%2f".repeat(Math.floor(n / 6)),
      pp: (n) => "p/".repeat(Math.floor(n / 2)),
      concepts: (n) => "concepts/".repeat(Math.floor(n / 9)),
      apiConcepts: (n) => "api/v1/concepts/".repeat(Math.floor(n / 16)),
      dotSlash: (n) => "../".repeat(Math.floor(n / 3)),
      pctConcepts: (n) => "%concepts/".repeat(Math.floor(n / 10)),
    };
    const time = async (id: string): Promise<number> => {
      let best = Number.POSITIVE_INFINITY;
      for (let r = 0; r < 2; r++) {
        const t0 = performance.now();
        await desk.publicRead.read({ ids: [id] });
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    let k = 0;
    for (const [name, gen] of Object.entries(generators)) {
      const times: number[] = [];
      for (const n of [20000, 80000]) {
        const id = "public/scale-" + k++;
        await write(
          desk,
          id,
          "start secret/plan and [[/p/secret%2Fplan]]\n\n" +
            gen(n) +
            "\n\nend [x](concepts/secret/plan) 2f/2f\n",
        );
        const body = (await desk.publicRead.read({ ids: [id] })).concepts[0]?.body ?? "";
        expect(body.startsWith("start [redacted] and "), name).toBe(true);
        expect(body, name).not.toContain("secret%2Fplan");
        expect(body, name).not.toContain("/p/secret");
        expect(body, name).toMatch(/end x \[redacted\]/);
        expect(body, name).not.toMatch(/(^|[\s(])2f\/2f/);
        expect(body, name).toContain("[redacted]");
        times.push(await time(id));
      }
      const small = times[0] as number;
      const big = times[1] as number;
      // Linear growth is ~4x for a 4x input; quadratic growth would be ~16x.
      expect(
        big,
        name + ": 20k=" + small.toFixed(1) + "ms 80k=" + big.toFixed(1) + "ms",
      ).toBeLessThan(Math.max(small * 8, 250));
      expect(big, name).toBeLessThan(3000);
    }
  });

  it("reads a visible document with 60 KB of %2f quickly for anonymous readers", {
    timeout: 30_000,
  }, async () => {
    const { desk } = await newDesk();
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "public/", "read");
    await write(desk, "secret/plan", "Secret plan.");
    let body = "";
    while (body.length < 60 * 1024) body += "%2f".repeat(100);
    body += "\n\nend secret/plan and [x](/p/secret%2Fplan)\n";
    await write(desk, "public/pct", body);
    const t0 = performance.now();
    const text = (await desk.publicRead.read({ ids: ["public/pct"] })).concepts[0]?.body ?? "";
    const elapsed = performance.now() - t0;
    expect(text).not.toContain("secret/plan");
    expect(text).not.toContain("secret%2Fplan");
    expect(text.startsWith("%2f%2f")).toBe(true);
    expect(elapsed).toBeLessThan(3000);
    const page = await desk.publicRead.readPublicPage("public/pct");
    expect(JSON.stringify(page)).not.toContain("secret/plan");
  });

  it("rejects write access for the reserved agent:anonymous principal", async () => {
    const { desk } = await newDesk();
    await expect(desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "write")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.acl.set(ANONYMOUS_ACL_ACTOR, "pub", "read")).resolves.toMatchObject({
      access: "read",
    });
  });
});
