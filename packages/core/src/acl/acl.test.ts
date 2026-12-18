import { afterEach, describe, expect, it } from "vitest";
import { hashActorToken } from "../actors.js";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { isLoredeskError } from "../errors.js";
import { MAX_CONCEPT_ID_LENGTH } from "../ids.js";
import { loadBundledMigrations, migrate } from "../storage/migrate.js";
import { openDatabase } from "../storage/open.js";
import { openSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import {
  type AclRule,
  ANONYMOUS_ACL_ACTOR,
  canReadTask,
  canWriteTask,
  createAclView,
  effectiveTaskAccess,
  isAclAccess,
  loadCurrentAclVisibility,
  matchesAclPrefix,
  minAclAccess,
  normalizeAclPrefix,
  resolveAclAccess,
  validateAclAccess,
} from "./index.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("ACL prefix normalization and access validation", () => {
  it("accepts '' and valid concept-id prefixes with or without trailing '/'", () => {
    expect(normalizeAclPrefix("")).toBe("");
    expect(normalizeAclPrefix("finance")).toBe("finance");
    expect(normalizeAclPrefix("finance/")).toBe("finance/");
    expect(normalizeAclPrefix("family/routines")).toBe("family/routines");
    expect(normalizeAclPrefix("projects/acme/")).toBe("projects/acme/");
    expect(normalizeAclPrefix("a_b-1/c_2")).toBe("a_b-1/c_2");
    expect(normalizeAclPrefix("a".repeat(MAX_CONCEPT_ID_LENGTH))).toBe(
      "a".repeat(MAX_CONCEPT_ID_LENGTH),
    );
  });

  it("rejects malformed prefixes and reserved segments", () => {
    const invalidIds = [
      "/",
      "/finance",
      "/finance/",
      "finance//",
      "finance//budget",
      "Finance/",
      "finance/budget.md",
      "../secret",
      " ",
      " finance/",
      "finance/ ",
      "finance/a b",
      "-finance/",
      "a".repeat(MAX_CONCEPT_ID_LENGTH + 1),
      `${"a".repeat(MAX_CONCEPT_ID_LENGTH)}/`,
    ];
    for (const bad of invalidIds) {
      let caught: unknown;
      try {
        normalizeAclPrefix(bad);
      } catch (err) {
        caught = err;
      }
      expect(isLoredeskError(caught), `expected LoredeskError for '${bad}'`).toBe(true);
      if (isLoredeskError(caught)) {
        expect(caught.code, `for '${bad}'`).toBe("INVALID_ID");
      }
    }

    for (const reserved of ["index", "index/", "finance/index", "finance/log/"]) {
      let caught: unknown;
      try {
        normalizeAclPrefix(reserved);
      } catch (err) {
        caught = err;
      }
      expect(isLoredeskError(caught), `expected LoredeskError for '${reserved}'`).toBe(true);
      if (isLoredeskError(caught)) {
        expect(caught.code, `for '${reserved}'`).toBe("RESERVED_ID");
      }
    }
  });

  it("validates access levels and rejects unknown values", () => {
    expect(isAclAccess("none")).toBe(true);
    expect(isAclAccess("read")).toBe(true);
    expect(isAclAccess("write")).toBe(true);
    expect(isAclAccess("admin")).toBe(false);
    expect(validateAclAccess("none")).toBe("none");
    expect(validateAclAccess("read")).toBe("read");
    expect(validateAclAccess("write")).toBe("write");

    for (const bad of ["", "admin", "READ", "rw"]) {
      let caught: unknown;
      try {
        validateAclAccess(bad);
      } catch (err) {
        caught = err;
      }
      expect(isLoredeskError(caught)).toBe(true);
      if (isLoredeskError(caught)) {
        expect(caught.code).toBe("INVALID_ARGUMENT");
      }
    }
  });
});

describe("ACL segment-wise matcher, longest-prefix resolution, and D3 task min", () => {
  it("matches prefixes segment-wise per D2", () => {
    // Empty prefix matches everything
    expect(matchesAclPrefix("finance", "")).toBe(true);
    expect(matchesAclPrefix("finance/q1", "")).toBe(true);
    expect(matchesAclPrefix("tasks/t-abcdef", "")).toBe(true);

    // Trailing slash matches descendants only (not the exact stem or sibling hyphenated prefix)
    expect(matchesAclPrefix("finance/budget", "finance/")).toBe(true);
    expect(matchesAclPrefix("finance/2026/q1", "finance/")).toBe(true);
    expect(matchesAclPrefix("finance", "finance/")).toBe(false);
    expect(matchesAclPrefix("finance-old/budget", "finance/")).toBe(false);
    expect(matchesAclPrefix("other/finance/budget", "finance/")).toBe(false);

    // Without trailing slash matches exact id and descendants, NOT sibling hyphenated names
    expect(matchesAclPrefix("family/routines", "family/routines")).toBe(true);
    expect(matchesAclPrefix("family/routines/morning", "family/routines")).toBe(true);
    expect(matchesAclPrefix("family/routines/a/b", "family/routines")).toBe(true);
    expect(matchesAclPrefix("family/routines-old", "family/routines")).toBe(false);
    expect(matchesAclPrefix("family/routines-old/x", "family/routines")).toBe(false);
    expect(matchesAclPrefix("family", "family/routines")).toBe(false);
  });

  it("defaults to write when no prefix matches and resolves longest matching prefix", () => {
    expect(resolveAclAccess([], "anything/here")).toBe("write");
    expect(resolveAclAccess([{ prefix: "finance/", access: "none" }], "company/about")).toBe(
      "write",
    );

    const rules: AclRule[] = [
      { actor: "agent:bot", prefix: "", access: "none" },
      { actor: "agent:bot", prefix: "company/", access: "read" },
      { actor: "agent:bot", prefix: "company/public/", access: "write" },
      { actor: "agent:bot", prefix: "company/public/locked", access: "read" },
      { actor: "agent:bot", prefix: "family/routines", access: "read" },
    ];
    const view = createAclView("agent:bot", rules);

    expect(view.actor).toBe("agent:bot");
    expect(view.rules.map((r) => r.prefix)).toEqual([
      "",
      "company/",
      "company/public/",
      "company/public/locked",
      "family/routines",
    ]);

    // '' default deny
    expect(view.accessFor("finance/taxes")).toBe("none");
    expect(view.canRead("finance/taxes")).toBe(false);
    expect(view.canWrite("finance/taxes")).toBe(false);

    // company/ -> read
    expect(view.accessFor("company/pricing")).toBe("read");
    expect(view.canRead("company/pricing")).toBe(true);
    expect(view.canWrite("company/pricing")).toBe(false);

    // company/public/ -> write (write implies read)
    expect(view.accessFor("company/public/faq")).toBe("write");
    expect(view.canRead("company/public/faq")).toBe(true);
    expect(view.canWrite("company/public/faq")).toBe(true);

    // company/public/locked -> read, while company/public/locked-v2 stays write
    expect(view.accessFor("company/public/locked")).toBe("read");
    expect(view.accessFor("company/public/locked/notes")).toBe("read");
    expect(view.accessFor("company/public/locked-v2")).toBe("write");

    // family/routines -> read, while family/routines-old falls back to '' (none)
    expect(view.accessFor("family/routines")).toBe("read");
    expect(view.accessFor("family/routines/bedtime")).toBe("read");
    expect(view.accessFor("family/routines-old")).toBe("none");
  });

  it("breaks overlap between 'finance' and 'finance/' by longest prefix", () => {
    const viewA = createAclView("agent:a", [
      { actor: "agent:a", prefix: "finance", access: "read" },
      { actor: "agent:a", prefix: "finance/", access: "none" },
    ]);
    expect(viewA.accessFor("finance")).toBe("read");
    expect(viewA.accessFor("finance/budget")).toBe("none");

    const viewB = createAclView("agent:b", [
      { actor: "agent:b", prefix: "finance", access: "none" },
      { actor: "agent:b", prefix: "finance/", access: "write" },
    ]);
    expect(viewB.accessFor("finance")).toBe("none");
    expect(viewB.accessFor("finance/budget")).toBe("write");
  });

  it("computes effective task access as min(task, project) per D3", () => {
    expect(minAclAccess("none", "write")).toBe("none");
    expect(minAclAccess("write", "read")).toBe("read");
    expect(minAclAccess("read", "read")).toBe("read");
    expect(minAclAccess("write", "write")).toBe("write");

    // Fast path: null view => full access
    expect(effectiveTaskAccess(null, "tasks/t-aaaaaa", "projects/secret")).toBe("write");
    expect(canReadTask(null, "tasks/t-aaaaaa", "projects/secret")).toBe(true);
    expect(canWriteTask(null, "tasks/t-aaaaaa", "projects/secret")).toBe(true);

    const view = createAclView("agent:worker", [
      { actor: "agent:worker", prefix: "projects/hidden", access: "none" },
      { actor: "agent:worker", prefix: "projects/readonly", access: "read" },
      { actor: "agent:worker", prefix: "projects/open", access: "write" },
      { actor: "agent:worker", prefix: "tasks/t-ro0001", access: "read" },
      { actor: "agent:worker", prefix: "tasks/t-no0001", access: "none" },
    ]);

    // Task without project uses only its own prefix
    expect(effectiveTaskAccess(view, "tasks/t-free01", null)).toBe("write");
    expect(effectiveTaskAccess(view, "tasks/t-ro0001", undefined)).toBe("read");
    expect(effectiveTaskAccess(view, "tasks/t-no0001", null)).toBe("none");

    // Task in hidden project => none even when task itself has write
    expect(effectiveTaskAccess(view, "tasks/t-free01", "projects/hidden")).toBe("none");
    expect(canReadTask(view, "tasks/t-free01", "projects/hidden")).toBe(false);
    expect(canWriteTask(view, "tasks/t-free01", "projects/hidden")).toBe(false);

    // Task in read-only project => read when task has write, none when task has none
    expect(effectiveTaskAccess(view, "tasks/t-free01", "projects/readonly")).toBe("read");
    expect(canReadTask(view, "tasks/t-free01", "projects/readonly")).toBe(true);
    expect(canWriteTask(view, "tasks/t-free01", "projects/readonly")).toBe(false);
    expect(effectiveTaskAccess(view, "tasks/t-no0001", "projects/readonly")).toBe("none");

    // Task in writable project => task's own restriction still caps it
    expect(effectiveTaskAccess(view, "tasks/t-free01", "projects/open")).toBe("write");
    expect(effectiveTaskAccess(view, "tasks/t-ro0001", "projects/open")).toBe("read");
    expect(effectiveTaskAccess(view, "tasks/t-no0001", "projects/open")).toBe("none");
  });
});

describe("AclService & migration 015_acl", () => {
  it("supports set (upsert), unset, list, viewFor fast path, listVisibleTo (D7), and hasRestrictiveRules (D6)", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    // Setting ACL on a non-existent actor fails with NOT_FOUND
    let err: unknown;
    try {
      await desk.acl.set("agent:ghost", "finance/", "none");
    } catch (e) {
      err = e;
    }
    expect(isLoredeskError(err) && err.code === "NOT_FOUND").toBe(true);

    await desk.actors.addActor("human:owner");
    await desk.actors.addActor("agent:shopper");
    await desk.actors.addActor("agent:writer");

    // Fast path: no rules => null view and no restrictive rules
    expect(await desk.acl.viewFor("agent:shopper")).toBeNull();
    expect(await desk.acl.list()).toEqual([]);
    expect(await desk.acl.hasRestrictiveRules()).toBe(false);

    // Set rules (including '' root rule and human rule per D10)
    const r1 = await desk.acl.set("agent:shopper", "", "write");
    expect(r1).toEqual({ actor: "agent:shopper", prefix: "", access: "write" });
    expect(await desk.acl.hasRestrictiveRules()).toBe(false);

    // Upsert via ON CONFLICT DO UPDATE changes access without duplicating row
    const r1Updated = await desk.acl.set("agent:shopper", "", "none");
    expect(r1Updated).toEqual({ actor: "agent:shopper", prefix: "", access: "none" });
    expect(await desk.acl.hasRestrictiveRules()).toBe(true);

    await desk.acl.set("agent:shopper", "home/shopping/", "write");
    await desk.acl.set("agent:writer", "finance/", "read");
    await desk.acl.set("human:owner", "archive/", "read");

    expect(await desk.acl.list("agent:shopper")).toEqual([
      { actor: "agent:shopper", prefix: "", access: "none" },
      { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
    ]);
    expect(await desk.acl.list()).toEqual([
      { actor: "agent:shopper", prefix: "", access: "none" },
      { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
      { actor: "agent:writer", prefix: "finance/", access: "read" },
      { actor: "human:owner", prefix: "archive/", access: "read" },
    ]);

    // viewFor returns working AclView
    const shopperView = await desk.acl.viewFor("agent:shopper");
    expect(shopperView).not.toBeNull();
    expect(shopperView?.canRead("finance/tax")).toBe(false);
    expect(shopperView?.canWrite("home/shopping/list")).toBe(true);

    // D7 listVisibleTo: agent sees only own rules; human:* sees all rules
    expect(await desk.acl.listVisibleTo("agent:shopper")).toEqual([
      { actor: "agent:shopper", prefix: "", access: "none" },
      { actor: "agent:shopper", prefix: "home/shopping/", access: "write" },
    ]);
    expect(await desk.acl.listVisibleTo("agent:writer")).toEqual([
      { actor: "agent:writer", prefix: "finance/", access: "read" },
    ]);
    expect(await desk.acl.listVisibleTo("agent:unrestricted")).toEqual([]);
    expect(await desk.acl.listVisibleTo("human:owner")).toHaveLength(4);
    expect(await desk.acl.listVisibleTo("human:other")).toHaveLength(4);

    // Unset removes rule; unsetting again throws NOT_FOUND
    expect(await desk.acl.unset("agent:shopper", "")).toEqual({
      actor: "agent:shopper",
      prefix: "",
      removed: true,
    });
    let unsetErr: unknown;
    try {
      await desk.acl.unset("agent:shopper", "");
    } catch (e) {
      unsetErr = e;
    }
    expect(isLoredeskError(unsetErr) && unsetErr.code === "NOT_FOUND").toBe(true);

    // Removing last rule for an actor restores the null fast path
    await desk.acl.unset("agent:shopper", "home/shopping/");
    expect(await desk.acl.viewFor("agent:shopper")).toBeNull();

    // Removing remaining restrictive rules clears hasRestrictiveRules()
    await desk.acl.unset("agent:writer", "finance/");
    expect(await desk.acl.hasRestrictiveRules()).toBe(true);
    await desk.acl.set("human:owner", "archive/", "write");
    expect(await desk.acl.hasRestrictiveRules()).toBe(false);
  });

  it("015_acl migrates cleanly on a fresh DB and on a DB migrated through 014", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const all = await loadBundledMigrations();
    expect(all.some((m) => m.id === "015_acl")).toBe(true);

    // 1. Fresh DB
    const fresh: Storage = openSqliteStorage();
    cleanups.push(() => fresh.close());
    const freshApplied = await migrate(fresh, all, clock.now);
    expect(freshApplied).toContain("015_acl");
    const freshCols = await fresh.all<{ name: string; pk: number }>("PRAGMA table_info(acl)");
    expect(freshCols.map((c) => c.name)).toEqual(["actor", "prefix", "access"]);
    expect(freshCols.filter((c) => c.pk > 0).map((c) => c.name)).toEqual(["actor", "prefix"]);

    // 2. Existing DB migrated through 014_webhooks
    const pre: Storage = openSqliteStorage();
    cleanups.push(() => pre.close());
    const upTo014 = all.filter((m) => m.id < "015");
    expect(upTo014.map((m) => m.id)).toContain("014_webhooks");
    await migrate(pre, upTo014, clock.now);

    await pre.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
      "agent:existing",
      "agent",
      "existing",
      clock.now(),
    ]);

    const upTo015 = all.filter((m) => m.id <= "015_acl");
    const applied = await migrate(pre, upTo015, clock.now);
    expect(applied).toEqual(["015_acl"]);
    expect(await migrate(pre, upTo015, clock.now)).toEqual([]);

    // No rows backfilled
    const count = await pre.get<{ n: number }>("SELECT COUNT(*) AS n FROM acl");
    expect(count?.n).toBe(0);

    // CHECK constraint enforced on access column
    await expect(
      pre.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
        "agent:existing",
        "finance/",
        "admin",
      ]),
    ).rejects.toThrow();

    // FK constraint enforced on actor column (and no ON DELETE CASCADE per D9)
    await expect(
      pre.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
        "agent:missing",
        "finance/",
        "none",
      ]),
    ).rejects.toThrow();

    const fks = await pre.all<{ table: string; on_delete: string }>("PRAGMA foreign_key_list(acl)");
    expect(fks).toHaveLength(1);
    expect(fks[0]?.table).toBe("actors");
    expect(fks[0]?.on_delete).toBe("NO ACTION");
  });

  it("splits target-reference visibility (prefix-only) from concept/source visibility (incl. D3)", async () => {
    const clock = createFakeClock("2026-12-17T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.actors.addActor("agent:scoped");
    await desk.acl.set("agent:scoped", "", "none");
    await desk.acl.set("agent:scoped", "secret/pub/", "read");
    await desk.acl.set("agent:scoped", "tasks/", "write");

    await desk.projects.projectCreate("human:owner", {
      slug: "hidden",
      title: "Hidden",
      goal: "Hidden",
    });
    const d3Task = await desk.tasks.taskCreate("human:owner", {
      title: "D3 Task",
      body: "Hidden via projects/hidden",
      project: "projects/hidden",
    });

    const view = await desk.acl.viewFor("agent:scoped");
    if (!view) throw new Error("Expected ACL view for agent:scoped");
    const vis = await loadCurrentAclVisibility(storage, view);

    // Concept/source visibility applies D3: existing D3 task is hidden
    expect(vis.canReadId(d3Task.id)).toBe(false);
    expect(vis.isHiddenId(d3Task.id)).toBe(true);

    // Target-reference visibility uses prefix only: D3 task matches nonexistent task id
    expect(vis.canReadTargetRef(d3Task.id)).toBe(true);
    expect(vis.canReadTargetRef("tasks/t-qqqqqq")).toBe(true);
    expect(vis.isHiddenLinkUrl(`/${d3Task.id}`, "secret/pub/doc")).toBe(false);
    expect(vis.isHiddenLinkUrl("/tasks/t-qqqqqq", "secret/pub/doc")).toBe(false);
    // Under '' => none, literal concepts/... paths match '' => none identically for D3 and ghost tasks
    expect(vis.isHiddenLinkUrl(`/concepts/${d3Task.id}`, "secret/pub/doc")).toBe(true);
    expect(vis.isHiddenLinkUrl("/concepts/tasks/t-qqqqqq", "secret/pub/doc")).toBe(true);

    // Relative link inside an allowed sub-prefix under a default-deny root stays visible
    expect(vis.isHiddenLinkUrl("sibling.md", "secret/pub/doc")).toBe(false);

    // Without '' => none, route-shaped URLs unwrap concepts/ and check target prefix only
    await desk.actors.addActor("agent:denylist");
    await desk.acl.set("agent:denylist", "secret/", "none");
    await desk.acl.set("agent:denylist", "projects/hidden", "none");
    const denyView = await desk.acl.viewFor("agent:denylist");
    if (!denyView) throw new Error("Expected ACL view for agent:denylist");
    const denyVis = await loadCurrentAclVisibility(storage, denyView);

    expect(denyVis.canReadId(d3Task.id)).toBe(false);
    expect(denyVis.canReadTargetRef(d3Task.id)).toBe(true);
    expect(denyVis.isHiddenLinkUrl(`/concepts/${d3Task.id}`, "pub/doc")).toBe(false);
    expect(denyVis.isHiddenLinkUrl("/concepts/tasks/t-qqqqqq", "pub/doc")).toBe(false);
    expect(denyVis.isHiddenLinkUrl("/concepts/secret/private", "pub/doc")).toBe(true);
    expect(denyVis.isHiddenLinkUrl("/api/v1/concepts/secret/ghost", "pub/doc")).toBe(true);
  });

  it("auto-creates reserved agent:anonymous on acl.set, refuses tokens/roles, hides from actor listings, and rejects token resolution", async () => {
    const clock = createFakeClock("2026-12-17T11:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    expect(ANONYMOUS_ACL_ACTOR).toBe("agent:anonymous");
    expect(await desk.actors.getActor(ANONYMOUS_ACL_ACTOR)).toBeUndefined();

    // Setting an ACL rule on agent:anonymous auto-creates its actors row with token_hash = NULL
    const rootRule = await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "none");
    expect(rootRule).toEqual({ actor: ANONYMOUS_ACL_ACTOR, prefix: "", access: "none" });

    const anonRow = await storage.get<{
      id: string;
      kind: string;
      name: string;
      token_hash: string | null;
      created_at: string;
    }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id = ?", [
      ANONYMOUS_ACL_ACTOR,
    ]);
    expect(anonRow).toEqual({
      id: "agent:anonymous",
      kind: "agent",
      name: "anonymous",
      token_hash: null,
      created_at: "2026-12-17T11:30:00.000Z",
    });

    // Adding a narrower rule works without failing on existing actor row
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "docs/", "read");

    // Token issuance and role grants are rejected with INVALID_INPUT
    await expect(
      desk.actors.addActor(ANONYMOUS_ACL_ACTOR, { withToken: true }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message:
        "'agent:anonymous' is reserved for anonymous public-read visitors and cannot have a token",
    });
    await expect(desk.actors.issueToken(ANONYMOUS_ACL_ACTOR)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message:
        "'agent:anonymous' is reserved for anonymous public-read visitors and cannot have a token",
    });
    await expect(desk.actors.rotateToken(ANONYMOUS_ACL_ACTOR)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.actors.grantRole(ANONYMOUS_ACL_ACTOR, "sleeper")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    // Defense in depth: even if a token_hash were manually written in SQLite, resolveToken refuses it
    const forgedToken = "ld_forged_anonymous_token_1234567890";
    await storage.run("UPDATE actors SET token_hash = ? WHERE id = ?", [
      hashActorToken(forgedToken),
      ANONYMOUS_ACL_ACTOR,
    ]);
    expect(await desk.actors.resolveToken(forgedToken)).toBeUndefined();
    await storage.run("UPDATE actors SET token_hash = NULL WHERE id = ?", [ANONYMOUS_ACL_ACTOR]);

    // Hidden from both authenticated and public-read actor listings, while ACL rules remain visible to humans
    await desk.actors.addActor("human:owner", { name: "Owner" });
    await desk.actors.addActor("agent:writer", { name: "Writer" });
    expect((await desk.actors.listActors()).map((a) => a.id)).toEqual([
      "agent:writer",
      "human:owner",
    ]);
    expect((await desk.publicRead.listActors()).map((a) => a.id)).toEqual([
      "agent:writer",
      "human:owner",
    ]);
    expect(await desk.acl.list()).toEqual([
      { actor: ANONYMOUS_ACL_ACTOR, prefix: "", access: "none" },
      { actor: ANONYMOUS_ACL_ACTOR, prefix: "docs/", access: "read" },
    ]);
    expect(await desk.acl.listVisibleTo("human:owner")).toEqual([
      { actor: ANONYMOUS_ACL_ACTOR, prefix: "", access: "none" },
      { actor: ANONYMOUS_ACL_ACTOR, prefix: "docs/", access: "read" },
    ]);
    expect(await desk.acl.listVisibleTo("agent:writer")).toEqual([]);
  });
});
