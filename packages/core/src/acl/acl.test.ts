import { afterEach, describe, expect, it } from "vitest";
import { hashActorToken } from "../actors.js";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { isLoredeskError } from "../errors.js";
import { MAX_CONCEPT_ID_LENGTH } from "../ids.js";
import { renderBundle } from "../okf/export.js";
import { loadBundledMigrations, migrate } from "../storage/migrate.js";
import { openDatabase } from "../storage/open.js";
import { openSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import { isPostgresTestDialect } from "../testing.js";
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

describe("Sleeper role and ACL mutual exclusion + host-side merge rewiring (issue #93 point 4)", () => {
  it("rejects none/read ACL rules for sleepers while allowing write rules, and rejects granting sleeper when restrictive rules exist", async () => {
    const clock = createFakeClock("2026-12-18T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
    await desk.actors.addActor("agent:restricted-none", { name: "Restricted None" });
    await desk.actors.addActor("agent:restricted-read", { name: "Restricted Read" });
    await desk.actors.addActor("agent:write-only-acl", { name: "Write Only ACL" });

    await desk.actors.grantRole("agent:sleeper", "sleeper");

    // none and read rules are rejected with INVALID_INPUT for a sleeper
    await expect(desk.acl.set("agent:sleeper", "finance/", "none")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("sleeper"),
    });
    await expect(desk.acl.set("agent:sleeper", "readonly/", "read")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("sleeper"),
    });
    expect(await desk.acl.list("agent:sleeper")).toEqual([]);

    // write rules remain allowed for a sleeper
    const writeRule = await desk.acl.set("agent:sleeper", "notes/", "write");
    expect(writeRule).toEqual({ actor: "agent:sleeper", prefix: "notes/", access: "write" });

    // Once sleeper role is revoked, restrictive rules are allowed again
    expect(await desk.actors.revokeRole("agent:sleeper", "sleeper")).toBe(true);
    await expect(desk.acl.set("agent:sleeper", "finance/", "none")).resolves.toEqual({
      actor: "agent:sleeper",
      prefix: "finance/",
      access: "none",
    });

    // Granting sleeper role is rejected when none or read ACL rules exist
    await desk.acl.set("agent:restricted-none", "finance/", "none");
    await expect(desk.actors.grantRole("agent:restricted-none", "sleeper")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("restrictive"),
    });
    expect(await desk.actors.hasRole("agent:restricted-none", "sleeper")).toBe(false);

    await desk.acl.set("agent:restricted-read", "company/", "read");
    await expect(desk.actors.grantRole("agent:restricted-read", "sleeper")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("restrictive"),
    });
    expect(await desk.actors.hasRole("agent:restricted-read", "sleeper")).toBe(false);

    // Removing the restrictive rule allows granting sleeper
    await desk.acl.unset("agent:restricted-read", "company/");
    await expect(desk.actors.grantRole("agent:restricted-read", "sleeper")).resolves.toMatchObject({
      actor: "agent:restricted-read",
      role: "sleeper",
    });

    // Actor with only write ACL rules CAN be granted sleeper
    await desk.acl.set("agent:write-only-acl", "notes/", "write");
    await expect(desk.actors.grantRole("agent:write-only-acl", "sleeper")).resolves.toMatchObject({
      actor: "agent:write-only-acl",
      role: "sleeper",
    });
  });

  it("rejects sleep_begin with FORBIDDEN for a legacy sleeper holding none or read ACL rules, while allowing write-only rules and local mode", async () => {
    const clock = createFakeClock("2026-12-18T10:05:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.actors.addActor("agent:legacy-none");
    await desk.actors.addActor("agent:legacy-read");
    await desk.actors.addActor("agent:write-acl-sleeper");
    await desk.actors.grantRole("agent:legacy-none", "sleeper");
    await desk.actors.grantRole("agent:legacy-read", "sleeper");
    await desk.actors.grantRole("agent:write-acl-sleeper", "sleeper");

    await desk.changes.write("human:owner", {
      id: "notes/hello",
      type: "Note",
      title: "Hello",
      body: "Body",
    });

    // Simulate legacy desk rows created before the mutual-exclusion check
    await storage.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
      "agent:legacy-none",
      "finance/",
      "none",
    ]);
    await storage.run("INSERT INTO acl (actor, prefix, access) VALUES (?, ?, ?)", [
      "agent:legacy-read",
      "readonly/",
      "read",
    ]);
    await desk.acl.set("agent:write-acl-sleeper", "notes/", "write");

    const noneAcl = await desk.acl.viewFor("agent:legacy-none");
    await expect(desk.sleep.begin("agent:legacy-none", {}, { acl: noneAcl })).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
        message: expect.stringMatching(/acl unset.*actor role revoke/i),
      },
    );

    const readAcl = await desk.acl.viewFor("agent:legacy-read");
    await expect(desk.sleep.begin("agent:legacy-read", {}, { acl: readAcl })).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
        message: expect.stringMatching(/acl unset.*actor role revoke/i),
      },
    );

    // Local mode (acl: null) is unaffected
    const localBegun = await desk.sleep.begin("agent:legacy-none", {}, { acl: null });
    await desk.sleep.end("agent:legacy-none", {
      sleep_id: localBegun.sleep_id,
      commit: false,
      summary: "abort",
    });

    // Sleeper with only write ACL rules succeeds
    const writeAcl = await desk.acl.viewFor("agent:write-acl-sleeper");
    const writeBegun = await desk.sleep.begin("agent:write-acl-sleeper", {}, { acl: writeAcl });
    expect(writeBegun.sleep_id).toBeGreaterThan(0);
    await desk.sleep.end("agent:write-acl-sleeper", {
      sleep_id: writeBegun.sleep_id,
      commit: false,
      summary: "abort",
    });
  });

  it("rewires inbound Markdown links and wikilinks in read-only and hidden concepts on the host during merge, skipping drafts/archived, and respects draft-only mode", async () => {
    for (const agentWrites of ["published", "draft"] as const) {
      const clock = createFakeClock("2026-12-18T11:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock, agentWrites });
      cleanups.push(() => desk.close());

      await desk.actors.addActor("agent:author");
      await desk.actors.addActor("agent:sleeper");
      await desk.actors.grantRole("agent:sleeper", "sleeper");

      await desk.actors.addActor("human:owner");
      const deskNoProtect = createDesk({
        storage,
        clock,
        agentWrites,
        sleep: { protect: "none" },
      });
      await desk.changes.write("human:owner", {
        id: "notes/dup-a",
        type: "Note",
        title: "Dup A",
        body: "Old content A",
        status: "published",
      });
      await desk.changes.write("human:owner", {
        id: "notes/dup-b",
        type: "Note",
        title: "Dup B",
        body: "Canonical content B",
        status: "published",
      });

      // Inbound references across writable, read-only, hidden, draft, and archived concepts
      await desk.changes.write("human:owner", {
        id: "notes/ref-writable",
        type: "Note",
        title: "Writable Ref",
        body: "See [A](./dup-a.md) and [[notes/dup-a|Alias A]] and [[notes/dup-a]].",
        status: "published",
      });
      await desk.changes.write("human:owner", {
        id: "readonly/ref-ro",
        type: "Note",
        title: "Readonly Ref",
        body: "See [A](../notes/dup-a.md) and [[notes/dup-a|RO Label]].",
        status: "published",
      });
      await desk.changes.write("human:owner", {
        id: "finance/ref-hidden",
        type: "Note",
        title: "Hidden Ref",
        body: "See [A](../notes/dup-a.md) and [[notes/dup-a]].",
        status: "published",
      });
      await desk.changes.write("human:owner", {
        id: "readonly/draft-ref",
        type: "Note",
        title: "Readonly Draft Ref",
        body: "Draft link [A](../notes/dup-a.md) and [[notes/dup-a]].",
        status: "draft",
      });
      await desk.changes.write("human:owner", {
        id: "finance/draft-ref",
        type: "Note",
        title: "Hidden Draft Ref",
        body: "Hidden draft link [A](../notes/dup-a.md) and [[notes/dup-a]].",
        status: "draft",
      });
      await desk.changes.write("human:owner", {
        id: "finance/archived-ref",
        type: "Note",
        title: "Hidden Archived Ref",
        body: "Archived link [A](../notes/dup-a.md) and [[notes/dup-a]].",
        status: "archived",
      });

      // Start sleep (no ACL), then exercise apply & end with a restrictive AclView
      // (simulating an in-flight sleep or caller-scoped ACL check).
      const begun = await deskNoProtect.sleep.begin("agent:sleeper", {});
      const restrictiveAcl = createAclView("agent:sleeper", [
        { actor: "agent:sleeper", prefix: "finance/", access: "none" },
        { actor: "agent:sleeper", prefix: "readonly/", access: "read" },
      ]);

      // Sleeper still cannot directly target read-only or hidden concepts in sleep_apply
      const applyRes = await deskNoProtect.sleep.apply(
        "agent:sleeper",
        {
          sleep_id: begun.sleep_id,
          ops: [
            { op: "archive", id: "finance/ref-hidden", why: "hidden" },
            { op: "archive", id: "readonly/ref-ro", why: "readonly" },
            {
              op: "merge",
              from: "notes/dup-a",
              into: "notes/dup-b",
              body: "Merged A + B.",
              why: "dedup",
            },
          ],
        },
        { acl: restrictiveAcl },
      );
      expect(applyRes.staged).toBe(1);
      expect(applyRes.rejected.map((r) => [r.index, r.code])).toEqual([
        [0, "NOT_FOUND"],
        [1, "FORBIDDEN"],
      ]);

      // Commit merge: host rewires writable, read-only, AND hidden inbound concepts in one change
      const ended = await deskNoProtect.sleep.end(
        "agent:sleeper",
        { sleep_id: begun.sleep_id, commit: true, summary: "Merged duplicates." },
        { acl: restrictiveAcl },
      );
      expect(ended.state).toBe("committed");
      expect(ended.applied).toBe(1);
      expect(ended.conflicts).toEqual([]);
      expect(ended.change_id).toBeDefined();
      expect(ended.report_id).toBeDefined();

      // Neither result nor dream journal reveals hidden or read-only inbound concept ids
      expect(JSON.stringify(ended)).not.toContain("finance/ref-hidden");
      expect(JSON.stringify(ended)).not.toContain("readonly/ref-ro");
      const report = (await desk.changes.read({ ids: [ended.report_id as string] })).concepts[0];
      expect(report?.body).not.toContain("finance/ref-hidden");
      expect(report?.body).not.toContain("readonly/ref-ro");

      const after = await desk.changes.read({
        ids: [
          "notes/ref-writable",
          "readonly/ref-ro",
          "finance/ref-hidden",
          "readonly/draft-ref",
          "finance/draft-ref",
          "finance/archived-ref",
        ],
      });
      const byId = new Map(after.concepts.map((c) => [c.id, c]));

      const expectedStatus = agentWrites === "draft" ? "draft" : "published";
      expect(byId.get("notes/ref-writable")?.body).toBe(
        "See [A](./dup-b.md) and [[notes/dup-b|Alias A]] and [[notes/dup-b]].",
      );
      expect(byId.get("notes/ref-writable")?.status).toBe(expectedStatus);

      expect(byId.get("readonly/ref-ro")?.body).toBe(
        "See [A](../notes/dup-b.md) and [[notes/dup-b|RO Label]].",
      );
      expect(byId.get("readonly/ref-ro")?.status).toBe(expectedStatus);

      expect(byId.get("finance/ref-hidden")?.body).toBe(
        "See [A](../notes/dup-b.md) and [[notes/dup-b]].",
      );
      expect(byId.get("finance/ref-hidden")?.status).toBe(expectedStatus);

      // Drafts and archived concepts stay untouched
      expect(byId.get("readonly/draft-ref")?.body).toContain("dup-a");
      expect(byId.get("readonly/draft-ref")?.version).toBe(1);
      expect(byId.get("finance/draft-ref")?.body).toContain("dup-a");
      expect(byId.get("finance/draft-ref")?.version).toBe(1);
      expect(byId.get("finance/archived-ref")?.body).toContain("dup-a");
      expect(byId.get("finance/archived-ref")?.version).toBe(1);

      // All rewrites belong to the exact same sleep change and revert atomically
      const hiddenHistory = await desk.changes.history("finance/ref-hidden");
      expect(hiddenHistory[0]?.change).toBe(ended.change_id);
      const roHistory = await desk.changes.history("readonly/ref-ro");
      expect(roHistory[0]?.change).toBe(ended.change_id);

      await desk.changes.revert("human:owner", ended.change_id as string);
      const reverted = await desk.changes.read({
        ids: ["readonly/ref-ro", "finance/ref-hidden"],
      });
      const revById = new Map(reverted.concepts.map((c) => [c.id, c]));
      expect(revById.get("readonly/ref-ro")?.body).toContain("dup-a");
      expect(revById.get("readonly/ref-ro")?.status).toBe("published");
      expect(revById.get("finance/ref-hidden")?.body).toContain("dup-a");
      expect(revById.get("finance/ref-hidden")?.status).toBe("published");
    }
  });
});

describe("Optional ACL body redaction for read-only actors (issue #93 point 5)", () => {
  it("defaults to off (byte-identical) and when enabled redacts hidden ids including D3 tasks for read-only concepts only across read/as_of/search/diff/tasks/claim/export", async () => {
    const clock = createFakeClock("2026-12-18T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    expect(await desk.acl.getBodyRedaction()).toBe(false);

    await desk.actors.addActor("human:owner");
    await desk.actors.addActor("agent:mixed");
    await desk.actors.addActor("agent:unrestricted");

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden project",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "ro-proj",
      title: "Readonly Project",
      goal: "Readonly project",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Writable project",
    });

    await desk.changes.write("human:owner", {
      id: "finance/budget",
      type: "Note",
      title: "Q4 Budget",
      body: "Confidential numbers.",
    });
    await desk.changes.write("human:owner", {
      id: "pub/ok",
      type: "Note",
      title: "Public OK",
      body: "Visible concept.",
    });

    const hiddenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden D3 Task",
      body: "Inside secret-proj",
      project: "projects/secret-proj",
    });

    const rawBodyV1 = [
      "UniqueMarkerAlpha",
      "Plain finance/budget and ../finance/budget.md and /concepts/finance/budget and /p/finance%2Fbudget",
      "Links [Q4 Budget](../finance/budget.md) and [finance/budget](../finance/budget.md) and [OK](./ok.md)",
      "Wiki [[finance/budget|BudgetAlias]] and [[finance/budget]] and [[pub/ok|OKWiki]]",
      `Tasks ${hiddenTask.id} and [[${hiddenTask.id}]] and [SecretTask](../${hiddenTask.id}.md) and ghost tasks/t-aaaaaa`,
      "Code `finance/budget` and external https://example.com/finance/budget",
    ].join("\n");

    await desk.changes.write("human:owner", {
      id: "pub/guide",
      type: "Note",
      title: "Public Guide",
      body: rawBodyV1,
    });
    await desk.changes.write("human:owner", {
      id: "notes/writable",
      type: "Note",
      title: "Writable Doc",
      body: rawBodyV1,
    });

    const roTask = await desk.tasks.taskCreate("human:owner", {
      title: "RO Task",
      body: `UniqueMarkerTask Check finance/budget and ${hiddenTask.id} and [B](../finance/budget.md).`,
      project: "projects/ro-proj",
    });
    const writableTask = await desk.tasks.taskCreate("human:owner", {
      title: "Writable Task",
      body: `Check [Guide](../pub/guide.md), [Writable](../notes/writable.md), finance/budget, and ${hiddenTask.id}.`,
      project: "projects/open-proj",
      assignee: "agent:mixed",
    });

    clock.advance(1000);
    await desk.changes.tag("human:owner", "v1-snap");
    clock.advance(1000);

    // Update pub/guide and notes/writable to v2 to test diff and as_of
    const rawBodyV2 = `${rawBodyV1}\nAdded line mentioning finance/budget and ${hiddenTask.id}.`;
    await desk.changes.write("human:owner", {
      id: "pub/guide",
      type: "Note",
      title: "Public Guide",
      body: rawBodyV2,
      expected_version: 1,
    });
    await desk.changes.write("human:owner", {
      id: "notes/writable",
      type: "Note",
      title: "Writable Doc",
      body: rawBodyV2,
      expected_version: 1,
    });

    // ACL for agent:mixed:
    // - finance/ & projects/secret-proj: none (hidden)
    // - pub/ & projects/ro-proj: read (read-only!)
    // - notes/, tasks/, projects/open-proj: write (writable!)
    await desk.acl.set("agent:mixed", "finance/", "none");
    await desk.acl.set("agent:mixed", "projects/secret-proj", "none");
    await desk.acl.set("agent:mixed", "pub/", "read");
    await desk.acl.set("agent:mixed", "projects/ro-proj", "read");
    const mixedAcl = await desk.acl.viewFor("agent:mixed");

    // 1. Default OFF: read-only concept body is returned unchanged
    const readOff = await desk.changes.read(
      { ids: ["pub/guide", "notes/writable"] },
      { acl: mixedAcl },
    );
    expect(readOff.concepts.find((c) => c.id === "pub/guide")?.body).toBe(rawBodyV2);
    expect(readOff.concepts.find((c) => c.id === "notes/writable")?.body).toBe(rawBodyV2);

    // 2. Enable body redaction
    expect(await desk.acl.setBodyRedaction(true)).toBe(true);
    expect(await desk.acl.getBodyRedaction()).toBe(true);

    // 2a. Current read: read-only pub/guide redacted, writable notes/writable unchanged, D3-readonly task redacted, D3-writable task unchanged
    const readOn = await desk.changes.read(
      { ids: ["pub/guide", "notes/writable", roTask.id, writableTask.id] },
      { acl: mixedAcl },
    );
    const guideOn = readOn.concepts.find((c) => c.id === "pub/guide");
    const writableOn = readOn.concepts.find((c) => c.id === "notes/writable");
    const roTaskOn = readOn.concepts.find((c) => c.id === roTask.id);
    const writableTaskOn = readOn.concepts.find((c) => c.id === writableTask.id);

    const guideBody = guideOn?.body ?? "";
    expect(guideBody).toContain("[redacted]");
    expect(guideBody).toContain("https://example.com/finance/budget");
    expect(guideBody.replace("https://example.com/finance/budget", "")).not.toContain(
      "finance/budget",
    );
    expect(guideBody).not.toContain("finance%2Fbudget");
    expect(guideBody).not.toContain(hiddenTask.id);
    // Preserves link labels, visible links, nonexistent task id, and external URLs
    expect(guideBody).toContain("Plain [redacted] and [redacted] and [redacted] and [redacted]");
    expect(guideBody).toContain("Links Q4 Budget and [redacted] and [OK](./ok.md)");
    expect(guideBody).toContain("Wiki BudgetAlias and  and [[pub/ok|OKWiki]]");
    expect(guideBody).toContain("Tasks [redacted] and  and SecretTask and ghost tasks/t-aaaaaa");
    expect(guideBody).toContain(
      "Code `[redacted]` and external https://example.com/finance/budget",
    );

    // Write-access concepts stay completely unchanged
    expect(writableOn?.body).toBe(rawBodyV2);
    expect(writableTaskOn?.body).toContain("finance/budget");
    expect(writableTaskOn?.body).toContain(hiddenTask.id);

    // D3 read-only task (tasks/ is write, projects/ro-proj is read => effective read) IS redacted
    expect(roTaskOn?.body).toContain("[redacted]");
    expect(roTaskOn?.body).not.toContain("finance/budget");
    expect(roTaskOn?.body).not.toContain(hiddenTask.id);
    expect(roTaskOn?.body).toContain("B");

    // 2b. Historical as_of read: read-only pub/guide redacted, writable notes/writable unchanged
    const asOfOn = await desk.changes.read(
      { ids: ["pub/guide", "notes/writable"], as_of: "v1-snap" },
      { acl: mixedAcl },
    );
    const guideAsOf = asOfOn.concepts.find((c) => c.id === "pub/guide");
    const guideAsOfBody = guideAsOf?.body ?? "";
    expect(guideAsOfBody).toContain("[redacted]");
    expect(guideAsOfBody).toContain("https://example.com/finance/budget");
    expect(guideAsOfBody.replace("https://example.com/finance/budget", "")).not.toContain(
      "finance/budget",
    );
    expect(guideAsOfBody).not.toContain(hiddenTask.id);
    expect(asOfOn.concepts.find((c) => c.id === "notes/writable")?.body).toBe(rawBodyV1);

    // 2c. Actor without ACL (acl: null): unchanged
    const unrestrictedRead = await desk.changes.read({ ids: ["pub/guide"] }, { acl: null });
    expect(unrestrictedRead.concepts[0]?.body).toBe(rawBodyV2);

    // 2d. Search (current and as_of): read-only snippets redacted; probing hidden id doesn't match read-only doc
    // Deferred to #63 (PostgreSQL FTS) — current-state search uses SQLite FTS5; as_of search runs in memory.
    if (!isPostgresTestDialect()) {
      const searchCurrent = await desk.search.search(
        { query: "UniqueMarkerAlpha", limit: 10 },
        { acl: mixedAcl },
      );
      const guideHit = searchCurrent.hits.find((h) => h.id === "pub/guide");
      const writableHit = searchCurrent.hits.find((h) => h.id === "notes/writable");
      expect(guideHit).toBeDefined();
      expect(guideHit?.snippet).not.toContain("finance/budget");
      expect(guideHit?.snippet).not.toContain(hiddenTask.id);
      expect(guideHit?.snippet).toContain("[redacted]");
      expect(writableHit).toBeDefined();
      expect(writableHit?.snippet).toContain("finance/budget");

      const hiddenTaskSuffix = hiddenTask.id.slice("tasks/t-".length);
      const searchHiddenProbe = await desk.search.search(
        { query: hiddenTaskSuffix, limit: 10 },
        { acl: mixedAcl },
      );
      expect(searchHiddenProbe.hits.some((h) => h.id === "pub/guide")).toBe(false);
      expect(searchHiddenProbe.hits.some((h) => h.id === roTask.id)).toBe(false);
      expect(searchHiddenProbe.hits.some((h) => h.id === "notes/writable")).toBe(true);
    }

    const searchAsOf = await desk.search.search(
      { query: "UniqueMarkerAlpha", as_of: "v1-snap", limit: 10 },
      { acl: mixedAcl },
    );
    const guideAsOfHit = searchAsOf.hits.find((h) => h.id === "pub/guide");
    expect(guideAsOfHit?.snippet).not.toContain("finance/budget");
    expect(guideAsOfHit?.snippet).toContain("[redacted]");

    // 2e. Diff: read-only patch redacted, writable patch unchanged
    const roDiff = await desk.changes.diff("pub/guide", 1, 2, { acl: mixedAcl });
    expect(roDiff.patch).toContain("[redacted]");
    expect(roDiff.patch.replaceAll("https://example.com/finance/budget", "")).not.toContain(
      "finance/budget",
    );
    expect(roDiff.patch).not.toContain(hiddenTask.id);

    const rwDiff = await desk.changes.diff("notes/writable", 1, 2, { acl: mixedAcl });
    expect(rwDiff.patch).toContain("finance/budget");
    expect(rwDiff.patch).toContain(hiddenTask.id);

    // 2f. listTasks: read-only task body redacted, writable task body unchanged
    const tasksList = await desk.tasks.listTasks({}, { acl: mixedAcl });
    const roListed = tasksList.find((t) => t.id === roTask.id);
    const rwListed = tasksList.find((t) => t.id === writableTask.id);
    expect(roListed?.body).toContain("[redacted]");
    expect(roListed?.body).not.toContain("finance/budget");
    expect(roListed?.body).not.toContain(hiddenTask.id);
    expect(rwListed?.body).toContain("finance/budget");
    expect(rwListed?.body).toContain(hiddenTask.id);

    // 2g. taskClaim context: read-only context concept redacted, writable context & task unchanged
    const claimed = await desk.tasks.taskClaim(
      "agent:mixed",
      { id: writableTask.id },
      { acl: mixedAcl },
    );
    expect(claimed.task.body).toContain("finance/budget");
    const ctxGuide = claimed.context.find((c) => c.id === "pub/guide");
    const ctxWritable = claimed.context.find((c) => c.id === "notes/writable");
    expect(ctxGuide?.body).toContain("[redacted]");
    expect(
      (ctxGuide?.body ?? "").replaceAll("https://example.com/finance/budget", ""),
    ).not.toContain("finance/budget");
    expect(ctxGuide?.body).not.toContain(hiddenTask.id);
    expect(ctxWritable?.body).toBe(rawBodyV2);

    // 2h. renderBundle (current and asOf): read-only files redacted, writable files unchanged, host export (no acl) unchanged
    for (const asOf of [undefined, "v1-snap"] as const) {
      const renderedAcl = await renderBundle(storage, {
        clock,
        acl: mixedAcl,
        ...(asOf ? { asOf } : {}),
      });
      const guideMd = renderedAcl.files.get("pub/guide.md") ?? "";
      const writableMd = renderedAcl.files.get("notes/writable.md") ?? "";
      expect(guideMd).toContain("[redacted]");
      expect(guideMd).toContain("https://example.com/finance/budget");
      expect(guideMd.replace("https://example.com/finance/budget", "")).not.toContain(
        "finance/budget",
      );
      expect(guideMd).not.toContain(hiddenTask.id);
      expect(writableMd).toContain("finance/budget");
      expect(writableMd).toContain(hiddenTask.id);

      const renderedHost = await renderBundle(storage, {
        clock,
        ...(asOf ? { asOf } : {}),
      });
      expect(renderedHost.files.get("pub/guide.md")).toContain("finance/budget");
    }

    // 3. Turn back OFF -> back to unchanged
    expect(await desk.acl.setBodyRedaction(false)).toBe(false);
    const readOffAgain = await desk.changes.read({ ids: ["pub/guide"] }, { acl: mixedAcl });
    expect(readOffAgain.concepts[0]?.body).toBe(rawBodyV2);
  });

  it("redacts deleted D3-hidden task ids in as_of read, search, export, and diff (blocker B1)", async () => {
    const clock = createFakeClock("2026-12-18T12:30:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.actors.addActor("agent:mixed");

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden project",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project",
      goal: "Writable project",
    });

    const deletedHiddenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Deleted Hidden D3 Task",
      body: "Inside secret-proj before delete",
      project: "projects/secret-proj",
    });
    const recreatedTask = await desk.tasks.taskCreate("human:owner", {
      title: "Recreated Task",
      body: "Started in secret-proj",
      project: "projects/secret-proj",
    });
    const deletedOpenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Deleted Open Task",
      body: "Inside open-proj before delete",
      project: "projects/open-proj",
    });

    const bodyV1 = [
      "DeletedD3MarkerAlpha",
      `Ref ${deletedHiddenTask.id} and [Link](../${deletedHiddenTask.id}.md) and [[${deletedHiddenTask.id}]].`,
      `Recreated ${recreatedTask.id} and Open ${deletedOpenTask.id}.`,
    ].join("\n");

    await desk.changes.write("human:owner", {
      id: "pub/guide",
      type: "Note",
      title: "Public Guide",
      body: bodyV1,
    });
    await desk.changes.write("human:owner", {
      id: "notes/writable",
      type: "Note",
      title: "Writable Doc",
      body: bodyV1,
    });

    clock.advance(1000);
    await desk.changes.tag("human:owner", "before-delete");
    clock.advance(1000);

    // Delete the D3-hidden tasks and the open task.
    await desk.changes.delete("human:owner", { id: deletedHiddenTask.id });
    await desk.changes.delete("human:owner", { id: recreatedTask.id });
    await desk.changes.delete("human:owner", { id: deletedOpenTask.id });

    clock.advance(1000);
    await desk.changes.tag("human:owner", "after-delete");
    clock.advance(1000);

    // Update pub/guide to v2 to verify diff after deletion.
    const bodyV2 = `${bodyV1}\nFollow-up referencing ${deletedHiddenTask.id}.`;
    await desk.changes.write("human:owner", {
      id: "pub/guide",
      type: "Note",
      title: "Public Guide",
      body: bodyV2,
      expected_version: 1,
    });

    // Recreate `recreatedTask` under the readable open project after `after-delete`:
    // at `after-delete`, its latest revision was D3-hidden, so as_of="after-delete" must still redact it.
    await desk.changes.transact("human:owner", "task", "recreate task", async (scope) => {
      await scope.put(recreatedTask.id, {
        type: "Task",
        title: "Now Public Task",
        tags: [],
        extra: {},
        status: "published",
        body: "Restored in open-proj",
        task: {
          kind: "dev",
          state: "open",
          created_by: "human:owner",
          project: "projects/open-proj",
          depends_on: [],
          priority: 2,
          refs: [],
        },
      });
    });

    await desk.acl.set("agent:mixed", "projects/secret-proj", "none");
    await desk.acl.set("agent:mixed", "pub/", "read");
    const mixedAcl = await desk.acl.viewFor("agent:mixed");
    await desk.acl.setBodyRedaction(true);

    const hiddenSuffix = deletedHiddenTask.id.slice("tasks/t-".length);
    const recreatedSuffix = recreatedTask.id.slice("tasks/t-".length);

    for (const asOf of ["before-delete", "after-delete"] as const) {
      // Read as_of
      const readRes = await desk.changes.read(
        { ids: ["pub/guide", "notes/writable"], as_of: asOf },
        { acl: mixedAcl },
      );
      const guideBody = readRes.concepts.find((c) => c.id === "pub/guide")?.body ?? "";
      const writableBody = readRes.concepts.find((c) => c.id === "notes/writable")?.body ?? "";

      expect(guideBody).toContain("[redacted]");
      expect(guideBody).not.toContain(deletedHiddenTask.id);
      expect(guideBody).not.toContain(recreatedTask.id);
      // Deleted readable task under open-proj must NOT be falsely redacted
      expect(guideBody).toContain(deletedOpenTask.id);
      // Writable concept stays completely unchanged
      expect(writableBody).toBe(bodyV1);

      // Search as_of: snippet redacted, hidden id probe cannot match read-only doc
      const markerSearch = await desk.search.search(
        { query: "DeletedD3MarkerAlpha", as_of: asOf, limit: 10 },
        { acl: mixedAcl },
      );
      const guideHit = markerSearch.hits.find((h) => h.id === "pub/guide");
      const writableHit = markerSearch.hits.find((h) => h.id === "notes/writable");
      expect(guideHit?.snippet).toContain("[redacted]");
      expect(guideHit?.snippet).not.toContain(deletedHiddenTask.id);
      expect(guideHit?.snippet).not.toContain(recreatedTask.id);
      expect(writableHit?.snippet).toContain(deletedHiddenTask.id);

      const probeDeleted = await desk.search.search(
        { query: hiddenSuffix, as_of: asOf, limit: 10 },
        { acl: mixedAcl },
      );
      expect(probeDeleted.hits.some((h) => h.id === "pub/guide")).toBe(false);
      expect(probeDeleted.hits.some((h) => h.id === "notes/writable")).toBe(true);

      const probeRecreated = await desk.search.search(
        { query: recreatedSuffix, as_of: asOf, limit: 10 },
        { acl: mixedAcl },
      );
      expect(probeRecreated.hits.some((h) => h.id === "pub/guide")).toBe(false);
      expect(probeRecreated.hits.some((h) => h.id === "notes/writable")).toBe(true);

      // Export as_of
      const bundle = await renderBundle(storage, { clock, acl: mixedAcl, asOf });
      const guideMd = bundle.files.get("pub/guide.md") ?? "";
      const writableMd = bundle.files.get("notes/writable.md") ?? "";
      expect(guideMd).toContain("[redacted]");
      expect(guideMd).not.toContain(deletedHiddenTask.id);
      expect(guideMd).not.toContain(recreatedTask.id);
      expect(guideMd).toContain(deletedOpenTask.id);
      expect(writableMd).toContain(deletedHiddenTask.id);
    }

    // Diff also redacts the deleted D3-hidden task id on read-only concepts
    const diffRes = await desk.changes.diff("pub/guide", 1, 2, { acl: mixedAcl });
    expect(diffRes.patch).toContain("[redacted]");
    expect(diffRes.patch).not.toContain(deletedHiddenTask.id);
  });

  it("redacts title, description, and resource for read-only concepts only (never write) across read, search, export, diff, lists, and task_claim", async () => {
    const clock = createFakeClock("2026-12-18T13:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    await desk.actors.addActor("human:owner");
    await desk.actors.addActor("agent:mixed");

    await desk.projects.projectCreate("human:owner", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden project",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "ro-proj",
      title: "RO Project about finance/budget",
      goal: "Readonly project",
    });
    await desk.projects.projectCreate("human:owner", {
      slug: "open-proj",
      title: "Open Project about finance/budget",
      goal: "Writable project",
    });

    await desk.changes.write("human:owner", {
      id: "finance/budget",
      type: "Note",
      title: "Q4 Budget",
      body: "Confidential.",
    });
    const hiddenTask = await desk.tasks.taskCreate("human:owner", {
      title: "Hidden D3 Task",
      body: "Secret task body",
      project: "projects/secret-proj",
    });

    const titleV1 = `UniqueTitleAnchor see finance/budget and ${hiddenTask.id}`;
    const descV1 = `Summary referencing finance/budget and /p/finance%2Fbudget and ${hiddenTask.id}`;
    const resourceV1 = "concepts/finance/budget";
    const plainBody = "Short neutral body without anchor or hidden ids.";

    await desk.changes.write("human:owner", {
      id: "pub/meta-doc",
      type: "Note",
      title: titleV1,
      description: descV1,
      resource: resourceV1,
      body: plainBody,
    });
    await desk.changes.write("human:owner", {
      id: "notes/meta-writable",
      type: "Note",
      title: titleV1,
      description: descV1,
      resource: resourceV1,
      body: plainBody,
    });

    const roTask = await desk.tasks.taskCreate("human:owner", {
      title: `RO task for finance/budget and ${hiddenTask.id}`,
      body: "Neutral task body.",
      project: "projects/ro-proj",
    });
    const rwTask = await desk.tasks.taskCreate("human:owner", {
      title: `RW task for finance/budget and ${hiddenTask.id}`,
      body: "Context links [RO](../pub/meta-doc.md) and [RW](../notes/meta-writable.md).",
      project: "projects/open-proj",
      assignee: "agent:mixed",
    });

    clock.advance(1000);
    await desk.changes.tag("human:owner", "meta-v1");
    clock.advance(1000);

    const titleV2 = `UniqueTitleAnchor v2 finance/budget and ${hiddenTask.id}`;
    const descV2 = `Updated desc mentioning finance/budget and ${hiddenTask.id}`;
    const resourceV2 = `/${hiddenTask.id}`;
    await desk.changes.write("human:owner", {
      id: "pub/meta-doc",
      type: "Note",
      title: titleV2,
      description: descV2,
      resource: resourceV2,
      body: plainBody,
      expected_version: 1,
    });
    await desk.changes.write("human:owner", {
      id: "notes/meta-writable",
      type: "Note",
      title: titleV2,
      description: descV2,
      resource: resourceV2,
      body: plainBody,
      expected_version: 1,
    });

    await desk.acl.set("agent:mixed", "finance/", "none");
    await desk.acl.set("agent:mixed", "projects/secret-proj", "none");
    await desk.acl.set("agent:mixed", "pub/", "read");
    await desk.acl.set("agent:mixed", "projects/ro-proj", "read");
    const mixedAcl = await desk.acl.viewFor("agent:mixed");

    // Default OFF: unchanged
    const offRead = await desk.changes.read({ ids: ["pub/meta-doc"] }, { acl: mixedAcl });
    expect(offRead.concepts[0]?.title).toBe(titleV2);
    expect(offRead.concepts[0]?.description).toBe(descV2);
    expect(offRead.concepts[0]?.resource).toBe(resourceV2);

    // Enable acl_body_redaction
    await desk.acl.setBodyRedaction(true);

    // 1. Read (current and as_of)
    for (const asOf of [undefined, "meta-v1"] as const) {
      const readRes = await desk.changes.read(
        { ids: ["pub/meta-doc", "notes/meta-writable"], ...(asOf ? { as_of: asOf } : {}) },
        { acl: mixedAcl },
      );
      const ro = readRes.concepts.find((c) => c.id === "pub/meta-doc");
      const rw = readRes.concepts.find((c) => c.id === "notes/meta-writable");
      expect(ro?.title).toContain("[redacted]");
      expect(ro?.title).not.toContain("finance/budget");
      expect(ro?.title).not.toContain(hiddenTask.id);
      expect(ro?.description).toContain("[redacted]");
      expect(ro?.description).not.toContain("finance/budget");
      expect(ro?.description).not.toContain("finance%2Fbudget");
      expect(ro?.description).not.toContain(hiddenTask.id);
      expect(ro?.resource).toBe("[redacted]");

      expect(rw?.title).toBe(asOf ? titleV1 : titleV2);
      expect(rw?.description).toBe(asOf ? descV1 : descV2);
      expect(rw?.resource).toBe(asOf ? resourceV1 : resourceV2);
    }

    // 2. Search (current and as_of): snippet drawn from description must be redacted;
    // probing for hidden id mentioned ONLY in title/description must not match read-only doc.
    const hiddenSuffix = hiddenTask.id.slice("tasks/t-".length);
    // Deferred to #63 (PostgreSQL FTS) — skip current-state FTS search on Postgres, keep as_of search active.
    const searchAsOfTargets = isPostgresTestDialect()
      ? (["meta-v1"] as const)
      : ([undefined, "meta-v1"] as const);
    for (const asOf of searchAsOfTargets) {
      const titleSearch = await desk.search.search(
        { query: "UniqueTitleAnchor", limit: 10, ...(asOf ? { as_of: asOf } : {}) },
        { acl: mixedAcl },
      );
      const roHit = titleSearch.hits.find((h) => h.id === "pub/meta-doc");
      const rwHit = titleSearch.hits.find((h) => h.id === "notes/meta-writable");
      expect(roHit).toBeDefined();
      expect(roHit?.title).toContain("[redacted]");
      expect(roHit?.title).not.toContain("finance/budget");
      expect(roHit?.title).not.toContain(hiddenTask.id);
      expect(roHit?.description).toContain("[redacted]");
      expect(roHit?.description).not.toContain("finance/budget");
      expect(roHit?.description).not.toContain(hiddenTask.id);
      // Snippet fell back to description because query matched title, not body
      expect(roHit?.snippet).toContain("[redacted]");
      expect(roHit?.snippet).not.toContain("finance/budget");
      expect(roHit?.snippet).not.toContain(hiddenTask.id);

      expect(rwHit?.title).toBe(asOf ? titleV1 : titleV2);
      expect(rwHit?.description).toBe(asOf ? descV1 : descV2);
      expect(rwHit?.snippet).toContain("finance/budget");

      const probe = await desk.search.search(
        { query: hiddenSuffix, limit: 10, ...(asOf ? { as_of: asOf } : {}) },
        { acl: mixedAcl },
      );
      expect(probe.hits.some((h) => h.id === "pub/meta-doc")).toBe(false);
      expect(probe.hits.some((h) => h.id === roTask.id)).toBe(false);
      expect(probe.hits.some((h) => h.id === "notes/meta-writable")).toBe(true);
    }

    // 3. Export (current and as_of): frontmatter title/description/resource and index.md
    for (const asOf of [undefined, "meta-v1"] as const) {
      const bundle = await renderBundle(storage, {
        clock,
        acl: mixedAcl,
        ...(asOf ? { asOf } : {}),
      });
      const roMd = bundle.files.get("pub/meta-doc.md") ?? "";
      const rwMd = bundle.files.get("notes/meta-writable.md") ?? "";
      expect(roMd).toContain("[redacted]");
      expect(roMd).not.toContain("finance/budget");
      expect(roMd).not.toContain("finance%2Fbudget");
      expect(roMd).not.toContain(hiddenTask.id);
      expect(rwMd).toContain("finance/budget");
      expect(rwMd).toContain(hiddenTask.id);
    }

    // 4. Diff frontmatter changes redacted for read-only concept, unchanged for writable
    const roDiff = await desk.changes.diff("pub/meta-doc", 1, 2, { acl: mixedAcl });
    const roDiffJson = JSON.stringify(roDiff.frontmatter);
    expect(roDiffJson).toContain("[redacted]");
    expect(roDiffJson).not.toContain("finance/budget");
    expect(roDiffJson).not.toContain(hiddenTask.id);

    const rwDiff = await desk.changes.diff("notes/meta-writable", 1, 2, { acl: mixedAcl });
    const rwDiffJson = JSON.stringify(rwDiff.frontmatter);
    expect(rwDiffJson).toContain("finance/budget");
    expect(rwDiffJson).toContain(hiddenTask.id);

    // 5. task_list, concept_list, project_list
    const tasksList = await desk.tasks.listTasks({}, { acl: mixedAcl });
    expect(tasksList.find((t) => t.id === roTask.id)?.title).toBe(
      "RO task for [redacted] and [redacted]",
    );
    expect(tasksList.find((t) => t.id === rwTask.id)?.title).toContain("finance/budget");
    expect(tasksList.find((t) => t.id === rwTask.id)?.title).toContain(hiddenTask.id);

    const conceptsList = await desk.changes.listConcepts({}, { acl: mixedAcl });
    const roConceptItem = conceptsList.find((c) => c.id === "pub/meta-doc");
    const rwConceptItem = conceptsList.find((c) => c.id === "notes/meta-writable");
    expect(roConceptItem?.title).toContain("[redacted]");
    expect(roConceptItem?.title).not.toContain("finance/budget");
    expect(roConceptItem?.description).toContain("[redacted]");
    expect(roConceptItem?.description).not.toContain(hiddenTask.id);
    expect(rwConceptItem?.title).toBe(titleV2);
    expect(rwConceptItem?.description).toBe(descV2);

    const projectsList = await desk.projects.listProjects({ acl: mixedAcl });
    expect(projectsList.find((p) => p.id === "projects/ro-proj")?.title).toBe(
      "RO Project about [redacted]",
    );
    expect(projectsList.find((p) => p.id === "projects/open-proj")?.title).toBe(
      "Open Project about finance/budget",
    );

    // 6. task_claim context goes through read -> redacted for read-only, unchanged for write
    const claimed = await desk.tasks.taskClaim("agent:mixed", { id: rwTask.id }, { acl: mixedAcl });
    expect(claimed.task.title).toContain("finance/budget");
    const ctxRo = claimed.context.find((c) => c.id === "pub/meta-doc");
    const ctxRw = claimed.context.find((c) => c.id === "notes/meta-writable");
    expect(ctxRo?.title).toContain("[redacted]");
    expect(ctxRo?.title).not.toContain("finance/budget");
    expect(ctxRo?.description).not.toContain(hiddenTask.id);
    expect(ctxRo?.resource).toBe("[redacted]");
    expect(ctxRw?.title).toBe(titleV2);
    expect(ctxRw?.description).toBe(descV2);
    expect(ctxRw?.resource).toBe(resourceV2);
  });
});
