import { describe, expect, it } from "vitest";
import { hashActorToken } from "./actors.js";
import { createFakeClock } from "./clock.js";
import { createDesk } from "./desk.js";
import type { LoredeskError } from "./errors.js";
import { openDatabase } from "./storage/open.js";

describe("ActorService and ChangeService draft-only mode", () => {
  it("registers actors, issues verifiable bearer tokens, and lists actors", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      const a1 = await desk.actors.addActor("agent:sales", { withToken: true });
      expect(a1.id).toBe("agent:sales");
      expect(a1.kind).toBe("agent");
      expect(a1.name).toBe("sales");
      expect(a1.has_token).toBe(true);
      expect(a1.token).toMatch(/^ld_/);

      expect(await desk.actors.resolveToken(a1.token ?? "")).toBe("agent:sales");
      expect(await desk.actors.resolveToken("ld_wrong")).toBeUndefined();

      const h1 = await desk.actors.addActor("human:patryk", { name: "Patryk" });
      expect(h1.has_token).toBe(false);
      expect(h1.token).toBeUndefined();

      const all = await desk.actors.listActors();
      expect(all.map((a) => ({ id: a.id, name: a.name, has_token: a.has_token }))).toEqual([
        { id: "agent:sales", name: "sales", has_token: true },
        { id: "human:patryk", name: "Patryk", has_token: false },
      ]);
    } finally {
      await desk.close();
    }
  });

  it("supports ensureActor, getActor, hasToken, issueToken without silent rotation, and rotateToken", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      expect(await desk.actors.getActor("agent:ops")).toBeUndefined();
      expect(await desk.actors.hasToken("agent:ops")).toBe(false);

      // ensureActor creates without issuing a token
      const ensured = await desk.actors.ensureActor("agent:ops");
      expect(ensured).toMatchObject({
        id: "agent:ops",
        kind: "agent",
        name: "ops",
        has_token: false,
      });
      expect(await desk.actors.hasToken("agent:ops")).toBe(false);

      // issueToken generates a token when none exists
      const issued = await desk.actors.issueToken("agent:ops");
      expect(issued.tokenIssued).toBe(true);
      expect(issued.rotated).toBe(false);
      expect(issued.has_token).toBe(true);
      expect(issued.token).toMatch(/^ld_/);
      const firstToken = issued.token ?? "";
      expect(await desk.actors.hasToken("agent:ops")).toBe(true);
      expect(await desk.actors.resolveToken(firstToken)).toBe("agent:ops");

      // ensureActor preserves existing token
      const ensuredAgain = await desk.actors.ensureActor("agent:ops");
      expect(ensuredAgain.has_token).toBe(true);
      expect(await desk.actors.resolveToken(firstToken)).toBe("agent:ops");

      // issueToken without rotate does NOT silently rotate
      const noRotate = await desk.actors.issueToken("agent:ops");
      expect(noRotate.tokenIssued).toBe(false);
      expect(noRotate.rotated).toBe(false);
      expect(noRotate.has_token).toBe(true);
      expect(noRotate.token).toBeUndefined();
      expect(await desk.actors.resolveToken(firstToken)).toBe("agent:ops");

      // rotateToken invalidates old token and issues a new one
      const rotated = await desk.actors.rotateToken("agent:ops");
      expect(rotated.tokenIssued).toBe(true);
      expect(rotated.rotated).toBe(true);
      expect(rotated.token).toMatch(/^ld_/);
      expect(rotated.token).not.toBe(firstToken);
      expect(await desk.actors.resolveToken(firstToken)).toBeUndefined();
      expect(await desk.actors.resolveToken(rotated.token ?? "")).toBe("agent:ops");

      // issueToken also creates a missing actor directly with a token
      const brandNew = await desk.actors.issueToken("agent:fresh");
      expect(brandNew.tokenIssued).toBe(true);
      expect(brandNew.rotated).toBe(false);
      expect(brandNew.existedBefore).toBe(false);
      expect(brandNew.previousTokenHash).toBeNull();
      expect(await desk.actors.resolveToken(brandNew.token ?? "")).toBe("agent:fresh");

      // Rejects invalid actor ids
      await expect(desk.actors.issueToken("not-valid")).rejects.toMatchObject({
        code: "INVALID_ID",
      } satisfies Partial<LoredeskError>);
    } finally {
      await desk.close();
    }
  });

  it("reports existedBefore and previousTokenHash atomically from inside the issueToken transaction", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      // 1. Actor absent (without rotate)
      const created = await desk.actors.issueToken("agent:absent");
      expect(created.existedBefore).toBe(false);
      expect(created.previousTokenHash).toBeNull();
      expect(created.tokenIssued).toBe(true);
      expect(created.rotated).toBe(false);

      // 2. Actor absent (with rotate: true)
      const createdWithRotate = await desk.actors.issueToken("agent:absent-rot", { rotate: true });
      expect(createdWithRotate.existedBefore).toBe(false);
      expect(createdWithRotate.previousTokenHash).toBeNull();
      expect(createdWithRotate.tokenIssued).toBe(true);
      expect(createdWithRotate.rotated).toBe(false);

      // 3. Actor present without token (without rotate)
      await desk.actors.ensureActor("agent:no-tok");
      const firstIssue = await desk.actors.issueToken("agent:no-tok");
      expect(firstIssue.existedBefore).toBe(true);
      expect(firstIssue.previousTokenHash).toBeNull();
      expect(firstIssue.tokenIssued).toBe(true);
      expect(firstIssue.rotated).toBe(false);
      const firstToken = firstIssue.token ?? "";

      // 4. Actor present without token (with rotate: true)
      await desk.actors.ensureActor("agent:no-tok-rot");
      const firstIssueRot = await desk.actors.issueToken("agent:no-tok-rot", { rotate: true });
      expect(firstIssueRot.existedBefore).toBe(true);
      expect(firstIssueRot.previousTokenHash).toBeNull();
      expect(firstIssueRot.tokenIssued).toBe(true);
      expect(firstIssueRot.rotated).toBe(false);

      // 5. Actor present with token (without rotate)
      const preserved = await desk.actors.issueToken("agent:no-tok");
      expect(preserved.existedBefore).toBe(true);
      expect(preserved.previousTokenHash).toBe(hashActorToken(firstToken));
      expect(preserved.tokenIssued).toBe(false);
      expect(preserved.rotated).toBe(false);
      expect(preserved.token).toBeUndefined();

      // 6. Actor present with token (with rotate: true)
      const rotated = await desk.actors.issueToken("agent:no-tok", { rotate: true });
      expect(rotated.existedBefore).toBe(true);
      expect(rotated.previousTokenHash).toBe(hashActorToken(firstToken));
      expect(rotated.tokenIssued).toBe(true);
      expect(rotated.rotated).toBe(true);
      expect(rotated.token).toBeDefined();
      expect(rotated.token).not.toBe(firstToken);
    } finally {
      await desk.close();
    }
  });

  it("enforces agentWrites='draft' for agents while still letting humans publish", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, agentWrites: "draft" });
    try {
      // Omitted status defaults to draft for agents
      const draft = await desk.changes.write("agent:sales", {
        id: "company/quote",
        type: "Concept",
        body: "Draft quote",
      });
      expect(draft.status).toBe("draft");

      // Agent trying to publish fails with FORBIDDEN
      await expect(
        desk.changes.write("agent:sales", {
          id: "company/quote",
          type: "Concept",
          body: "Published quote",
          status: "published",
          expected_version: 1,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" } satisfies Partial<LoredeskError>);

      // Human can publish
      const published = await desk.changes.write("human:patryk", {
        id: "company/quote",
        type: "Concept",
        body: "Approved quote",
        status: "published",
        expected_version: 1,
      });
      expect(published.status).toBe("published");

      // Agent cannot bypass draft-only mode via revert (id@version or change id)
      const archived = await desk.changes.write("human:patryk", {
        id: "company/quote",
        type: "Concept",
        body: "Approved quote",
        status: "archived",
        expected_version: 2,
      });
      expect(archived.status).toBe("archived");

      await expect(desk.changes.revert("agent:sales", "company/quote@2")).rejects.toMatchObject({
        code: "FORBIDDEN",
      } satisfies Partial<LoredeskError>);
      await expect(desk.changes.revert("agent:sales", archived.change)).rejects.toMatchObject({
        code: "FORBIDDEN",
      } satisfies Partial<LoredeskError>);

      // Agent can still revert draft edits that stay in draft status
      await desk.changes.write("agent:sales", {
        id: "company/draft-note",
        type: "Concept",
        body: "v1 draft",
      });
      const draftV2 = await desk.changes.write("agent:sales", {
        id: "company/draft-note",
        type: "Concept",
        body: "v2 draft",
        expected_version: 1,
      });
      const agentDraftRevert = await desk.changes.revert("agent:sales", draftV2.change);
      expect(agentDraftRevert.reverted).toEqual([
        { id: "company/draft-note", version: 3, deleted: false },
      ]);

      // Human can revert back to the published revision
      const humanRevert = await desk.changes.revert("human:patryk", "company/quote@2");
      expect(humanRevert.reverted).toEqual([{ id: "company/quote", version: 4, deleted: false }]);
      const quoteAfter = await desk.changes.read({ ids: ["company/quote"] });
      expect(quoteAfter.concepts[0]?.status).toBe("published");

      // listChanges filters by actor and kind
      const allChanges = await desk.changes.listChanges();
      expect(allChanges).toHaveLength(7);
      expect(allChanges[0]?.actor).toBe("human:patryk");

      const agentOnly = await desk.changes.listChanges({ actor: "agent:sales", kind: "write" });
      expect(agentOnly).toHaveLength(3);
      expect(agentOnly.map((c) => c.id)).toEqual(["c-5", "c-4", "c-1"]);

      // listChangesPage cursor pagination with `before` (c-<n> and numeric)
      const page1 = await desk.changes.listChangesPage({ limit: 1 });
      expect(page1.changes.map((c) => c.id)).toEqual(["c-7"]);
      expect(page1.next_cursor).toBe("c-7");

      const page2 = await desk.changes.listChangesPage({ limit: 1, before: page1.next_cursor });
      expect(page2.changes.map((c) => c.id)).toEqual(["c-6"]);
      expect(page2.next_cursor).toBe("c-6");

      const numericBefore = await desk.changes.listChangesPage({ limit: 10, before: "2" });
      expect(numericBefore.changes.map((c) => c.id)).toEqual(["c-1"]);

      await expect(desk.changes.listChangesPage({ before: "not-a-cursor" })).rejects.toMatchObject({
        code: "INVALID_ID",
      } satisfies Partial<LoredeskError>);
    } finally {
      await desk.close();
    }
  });

  it("grants, checks, lists, and revokes host-level actor roles without touching tokens", async () => {
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    try {
      // Read-only checks on unknown actors return false / [] and do not auto-create actors
      expect(await desk.actors.hasRole("agent:night", "sleeper")).toBe(false);
      expect(await desk.actors.listRoles("agent:night")).toEqual([]);
      expect(await desk.actors.getActor("agent:night")).toBeUndefined();

      // Granting auto-ensures the actor row
      const granted = await desk.actors.grantRole("agent:night", "sleeper");
      expect(granted).toEqual({
        actor: "agent:night",
        role: "sleeper",
        granted_at: "2026-12-16T10:00:00.000Z",
      });
      expect(await desk.actors.hasRole("agent:night", "sleeper")).toBe(true);
      expect(await desk.actors.listRoles("agent:night")).toEqual(["sleeper"]);
      expect(await desk.actors.getActor("agent:night")).toMatchObject({
        id: "agent:night",
        kind: "agent",
        has_token: false,
      });

      // Re-granting is idempotent and preserves granted_at
      clock.advance(60_000);
      const regranted = await desk.actors.grantRole("agent:night", "sleeper");
      expect(regranted.granted_at).toBe("2026-12-16T10:00:00.000Z");

      // Granting on an existing actor with custom name + token preserves both
      const withToken = await desk.actors.addActor("human:patryk", {
        name: "Patryk",
        withToken: true,
      });
      await desk.actors.grantRole("human:patryk", "sleeper");
      expect(await desk.actors.getActor("human:patryk")).toMatchObject({
        name: "Patryk",
        has_token: true,
      });
      expect(await desk.actors.resolveToken(withToken.token ?? "")).toBe("human:patryk");
      expect(await desk.actors.hasRole("human:patryk", "sleeper")).toBe(true);

      // Revoking removes the role and returns true once, false thereafter
      expect(await desk.actors.revokeRole("agent:night", "sleeper")).toBe(true);
      expect(await desk.actors.revokeRole("agent:night", "sleeper")).toBe(false);
      expect(await desk.actors.hasRole("agent:night", "sleeper")).toBe(false);
      expect(await desk.actors.listRoles("agent:night")).toEqual([]);

      // Invalid actor id or unknown role rejected
      await expect(desk.actors.grantRole("bad-actor", "sleeper")).rejects.toMatchObject({
        code: "INVALID_ID",
      } satisfies Partial<LoredeskError>);
      await expect(
        desk.actors.grantRole("agent:night", "admin" as "sleeper"),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      } satisfies Partial<LoredeskError>);
    } finally {
      await desk.close();
    }
  });
});
