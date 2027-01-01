import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "./clock.js";
import { createDesk } from "./desk.js";
import { safeHref } from "./safe-href.js";
import { openDatabase } from "./storage/open.js";

type Desk = ReturnType<typeof createDesk>;

describe("safeHref (#003)", () => {
  it("allows http, https, mailto, fragments, and single-slash relative paths", () => {
    for (const ok of [
      "https://example.com/a?b=c#d",
      "http://example.com",
      "HTTPS://example.com",
      "mailto:team@example.com",
      "#section",
      "/concepts/company/pricing",
      "/sleep",
    ]) {
      expect(safeHref(ok), ok).toBe(ok);
    }
  });

  it("rejects script schemes, protocol-relative URLs, whitespace and control characters", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "javascript:alert(1) ",
      "\t\njava\nscript:alert(1)",
      "java\tscript:alert(1)",
      "\u0000javascript:alert(1)",
      "javascript\u007f:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "VBScript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/x",
      "//evil.com/x",
      "/\\evil.com",
      "\\\\evil.com",
      "concepts/relative",
      "",
      undefined,
      null,
      42,
    ]) {
      expect(safeHref(bad), String(bad)).toBeUndefined();
    }
  });
});

describe("sleep proposal integrity (#016) and draft-only approvals (#010)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function makeDesk(agentWrites?: "draft" | "published") {
    const clock = createFakeClock("2026-12-20T03:15:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock, ...(agentWrites ? { agentWrites } : {}) });
    cleanups.push(() => desk.close());
    for (const a of ["agent:sleeper", "agent:writer", "human:patryk"]) {
      await desk.actors.addActor(a, { name: a });
    }
    return { desk, storage };
  }

  async function seedProposal(
    desk: Desk,
    id: string,
    proposal: Record<string, unknown>,
  ): Promise<void> {
    await desk.changes.transact("agent:sleeper", "sleep", "seed proposal", async (scope) => {
      await scope.put(id, {
        type: "SleepProposal",
        title: "Proposal",
        tags: ["sleep", "proposal"],
        status: "draft",
        body: "why",
        extra: { proposal: { status: "pending", sleep_id: 1, why: "why", ...proposal } },
      });
    });
  }

  async function write(desk: Desk, actor: string, id: string, body: string, status = "published") {
    await desk.changes.write(actor, {
      id,
      type: "Note",
      title: id,
      body,
      status: status as "published" | "draft",
    });
  }

  it("drops unsafe evidence hrefs when proposals are read", async () => {
    const { desk } = await makeDesk();
    await write(desk, "agent:writer", "docs/a", "A");
    await seedProposal(desk, "sleep/proposals/ev", {
      kind: "stale",
      targets: ["docs/a"],
      evidence: [
        { label: "bad", value: "click", href: "javascript:alert(1)" },
        { label: "bad2", value: "click2", href: "\tDATA:text/html,x" },
        { label: "bad3", value: "click3", href: "//evil.com" },
        { label: "good", value: "ok", href: "https://example.com/x" },
        { label: "rel", value: "rel", href: "/concepts/docs/a" },
      ],
    });
    const list = await desk.sleep.listProposals({});
    const p = list.find((x) => x.id === "sleep/proposals/ev");
    expect(p).toBeDefined();
    const byLabel = new Map(p?.evidence.map((e) => [e.label, e.href]));
    expect(byLabel.get("bad")).toBeUndefined();
    expect(byLabel.get("bad2")).toBeUndefined();
    expect(byLabel.get("bad3")).toBeUndefined();
    expect(byLabel.get("good")).toBe("https://example.com/x");
    expect(byLabel.get("rel")).toBe("/concepts/docs/a");
  });

  it("rejects forged SleepProposal writes and ignores legacy forged proposals", async () => {
    const { desk, storage } = await makeDesk();
    await write(desk, "agent:writer", "docs/a", "A");
    await expect(
      desk.changes.write("agent:writer", {
        id: "sleep/proposals/forged",
        type: "SleepProposal",
        body: "forged",
        extra: { proposal: { kind: "archive", status: "pending", targets: ["docs/a"] } },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      desk.changes.write("agent:writer", {
        id: "docs/a",
        type: "SleepProposal",
        body: "A",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Simulate a forged proposal stored before this fix (written by an ordinary change).
    await storage.transaction(async (tx) => {
      const { lastInsertRowid } = await tx.run(
        "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, 'write', NULL, NULL)",
        ["2026-12-20T03:15:00.000Z", "agent:writer"],
      );
      await tx.run(
        `INSERT INTO concepts (id, type, title, description, resource, tags, timestamp, extra, body,
           status, author, version, created_at, updated_at)
         VALUES ('sleep/proposals/legacy-forged', 'SleepProposal', 'forged', NULL, NULL, '[]', NULL, ?, 'x',
           'draft', 'agent:writer', 1, ?, ?)`,
        [
          JSON.stringify({
            proposal: { kind: "archive", status: "pending", targets: ["docs/a"], sleep_id: 1 },
          }),
          "2026-12-20T03:15:00.000Z",
          "2026-12-20T03:15:00.000Z",
        ],
      );
      await tx.run(
        "INSERT INTO concept_revisions (concept_id, version, change_id) VALUES ('sleep/proposals/legacy-forged', 1, ?)",
        [lastInsertRowid],
      );
    });

    const list = await desk.sleep.listProposals({});
    expect(list.map((p) => p.id)).not.toContain("sleep/proposals/legacy-forged");
    await expect(
      desk.sleep.approveProposal("agent:writer", { proposal_id: "sleep/proposals/legacy-forged" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      desk.sleep.rejectProposal("agent:writer", { proposal_id: "sleep/proposals/legacy-forged" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await desk.changes.read({ ids: ["docs/a"] })).concepts[0]?.status).toBe("published");

    // A genuine proposal cannot be edited or deleted by a regular writer, and its id stays reserved.
    await seedProposal(desk, "sleep/proposals/real", { kind: "stale", targets: ["docs/a"] });
    await expect(
      desk.changes.write("agent:writer", {
        id: "sleep/proposals/real",
        type: "SleepProposal",
        body: "tampered",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("checks write ACL on every concept whose links a merge rewrites", async () => {
    const { desk } = await makeDesk();
    await write(desk, "agent:writer", "docs/from", "From");
    await write(desk, "agent:writer", "docs/into", "Into");
    await write(desk, "agent:writer", "locked/linker", "See [from](../docs/from.md).");
    await seedProposal(desk, "sleep/proposals/merge", {
      kind: "merge",
      targets: ["docs/from", "docs/into"],
      merge_from: "docs/from",
      merge_into: "docs/into",
    });
    await desk.acl.set("agent:writer", "locked/", "read");
    const acl = await desk.acl.viewFor("agent:writer");

    await expect(
      desk.sleep.approveProposal("agent:writer", { proposal_id: "sleep/proposals/merge" }, { acl }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const after = await desk.changes.read({ ids: ["docs/from", "docs/into", "locked/linker"] });
    const byId = new Map(after.concepts.map((c) => [c.id, c]));
    expect(byId.get("docs/from")?.status).toBe("published");
    expect(byId.get("docs/into")?.body).toBe("Into");
    expect(byId.get("locked/linker")?.body).toBe("See [from](../docs/from.md).");
    const pending = await desk.sleep.listProposals({});
    expect(pending.find((p) => p.id === "sleep/proposals/merge")?.status).toBe("pending");

    // Unrestricted approver succeeds and rewrites the linker.
    await desk.sleep.approveProposal("human:patryk", { proposal_id: "sleep/proposals/merge" });
    const linker = (await desk.changes.read({ ids: ["locked/linker"] })).concepts[0];
    expect(linker?.body).toContain("into.md");
  });

  it("lets agents approve normally outside draft-only mode", async () => {
    const { desk } = await makeDesk();
    await write(desk, "agent:writer", "docs/a", "A");
    await seedProposal(desk, "sleep/proposals/stale", { kind: "stale", targets: ["docs/a"] });
    const res = await desk.sleep.approveProposal("agent:writer", {
      proposal_id: "sleep/proposals/stale",
    });
    expect(res.status).toBe("approved");
  });

  it("blocks agent approvals that modify or publish published content in draft-only mode", async () => {
    const { desk } = await makeDesk("draft");
    await write(desk, "human:patryk", "docs/pub", "Published");
    await write(desk, "agent:writer", "docs/draft", "Draft", "draft");
    await seedProposal(desk, "sleep/proposals/stale-pub", { kind: "stale", targets: ["docs/pub"] });
    await seedProposal(desk, "sleep/proposals/promote-draft", {
      kind: "promote",
      targets: ["docs/draft"],
    });
    await seedProposal(desk, "sleep/proposals/stale-draft", {
      kind: "stale",
      targets: ["docs/draft"],
    });

    await expect(
      desk.sleep.approveProposal("agent:writer", { proposal_id: "sleep/proposals/stale-pub" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      desk.sleep.approveProposal("agent:writer", { proposal_id: "sleep/proposals/promote-draft" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const bulk = await desk.sleep.approveSafeProposals("agent:writer", {
      proposal_ids: ["sleep/proposals/stale-pub"],
    });
    expect(bulk.approved).toEqual([]);
    expect((await desk.changes.read({ ids: ["docs/pub"] })).concepts[0]?.tags).not.toContain(
      "stale",
    );
    expect((await desk.changes.read({ ids: ["docs/draft"] })).concepts[0]?.status).toBe("draft");

    // Draft-only targets stay approvable by agents.
    const ok = await desk.sleep.approveProposal("agent:writer", {
      proposal_id: "sleep/proposals/stale-draft",
    });
    expect(ok.status).toBe("approved");

    // Humans can still approve proposals that modify published content.
    const human = await desk.sleep.approveProposal("human:patryk", {
      proposal_id: "sleep/proposals/stale-pub",
    });
    expect(human.status).toBe("approved");
  });
});
