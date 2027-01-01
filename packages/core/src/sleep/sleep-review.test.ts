import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { LoredeskError } from "../errors.js";
import { openDatabase } from "../storage/open.js";
import { isSleeperConfiguredFromEnv, normalizeSleepProposalKind } from "./review.js";

describe("sleep review service (Morning Brief)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeDesk(now = "2026-12-20T03:15:00.000Z") {
    const clock = createFakeClock(now);
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());
    await desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
    await desk.actors.grantRole("agent:sleeper", "sleeper");
    await desk.actors.addActor("agent:writer", { name: "Writer" });
    await desk.actors.addActor("human:patryk", { name: "Patryk" });
    return { desk, clock, storage };
  }

  async function writeProposal(
    desk: ReturnType<typeof createDesk>,
    id: string,
    opts: {
      kind: string;
      targets: string[];
      title: string;
      why: string;
      body?: string;
      proposed_body?: string;
      proposed_title?: string;
      proposed_tags?: string[];
      merge_from?: string;
      merge_into?: string;
      link_src?: string;
      link_dst?: string;
      link_kind?: string;
      link_weight?: number;
      sleep_id?: number;
    },
  ) {
    await desk.changes.transact("agent:sleeper", "sleep", "seed sleep proposal", async (scope) => {
      await scope.put(id, {
        type: "SleepProposal",
        title: opts.title,
        tags: ["sleep", "proposal", opts.kind],
        status: "draft",
        body: opts.body ?? opts.why,
        extra: {
          proposal: {
            kind: opts.kind,
            status: "pending",
            sleep_id: opts.sleep_id ?? 1,
            targets: opts.targets,
            why: opts.why,
            ...(opts.proposed_body !== undefined ? { proposed_body: opts.proposed_body } : {}),
            ...(opts.proposed_title !== undefined ? { proposed_title: opts.proposed_title } : {}),
            ...(opts.proposed_tags !== undefined ? { proposed_tags: opts.proposed_tags } : {}),
            ...(opts.merge_from !== undefined ? { merge_from: opts.merge_from } : {}),
            ...(opts.merge_into !== undefined ? { merge_into: opts.merge_into } : {}),
            ...(opts.link_src !== undefined ? { link_src: opts.link_src } : {}),
            ...(opts.link_dst !== undefined ? { link_dst: opts.link_dst } : {}),
            ...(opts.link_kind !== undefined ? { link_kind: opts.link_kind } : {}),
            ...(opts.link_weight !== undefined ? { link_weight: opts.link_weight } : {}),
          },
        },
      });
    });
  }

  it("normalizes proposal kinds, aliases, and sleeper env detection", () => {
    expect(normalizeSleepProposalKind("dedupe")).toBe("merge");
    expect(normalizeSleepProposalKind("contradiction")).toBe("conflict");
    expect(normalizeSleepProposalKind("merge")).toBe("merge");
    expect(normalizeSleepProposalKind("conflict")).toBe("conflict");
    expect(normalizeSleepProposalKind("promote")).toBe("promote");
    expect(normalizeSleepProposalKind("stale")).toBe("stale");
    expect(normalizeSleepProposalKind("link")).toBe("link");
    expect(normalizeSleepProposalKind("rewrite")).toBe("rewrite");
    expect(normalizeSleepProposalKind("archive")).toBe("archive");
    expect(normalizeSleepProposalKind("unknown")).toBeUndefined();

    expect(isSleeperConfiguredFromEnv({})).toBe(false);
    expect(isSleeperConfiguredFromEnv({ LOREDESK_SLEEP_PROVIDER: "ollama" })).toBe(true);
    expect(
      isSleeperConfiguredFromEnv({ LOREDESK_SLEEP_BASE_URL: "http://localhost:11434/v1" }),
    ).toBe(true);
    expect(isSleeperConfiguredFromEnv({ OPENAI_API_KEY: "sk-test-123456" })).toBe(true);
    expect(isSleeperConfiguredFromEnv({ ANTHROPIC_API_KEY: "sk-ant-123456" })).toBe(true);
  });

  it("computes human_protected, safe, diff, evidence, counts, and supports #155 SleepProposeOp proposals", async () => {
    const { desk } = await makeDesk();

    // Agent-authored target (unverified)
    await desk.changes.write("agent:writer", {
      id: "legacy/v01-migration",
      type: "Guide",
      title: "v0.1 Migration",
      body: "Old migration steps.",
      status: "published",
    });
    // Human-authored target -> human_protected = true
    await desk.changes.write("human:patryk", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Starter: 1 seat.\nTeam: 10 seats.",
      status: "published",
    });
    // Agent-authored but explicitly verified -> human_protected = true
    await desk.changes.write("agent:writer", {
      id: "ops/deploy",
      type: "Policy",
      title: "Deploy Policy",
      body: "Deploys on Tue/Thu.",
      extra: { verified_at: "2026-12-19T12:00:00.000Z" },
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "billing/plans-old",
      type: "Policy",
      title: "Old Plans",
      body: "Starter: 3 seats.",
      status: "published",
    });

    // Run a real sleep cycle creating #155 SleepProposeOp proposals ("dedupe", "contradiction", "stale")
    const begin = await desk.sleep.begin("agent:sleeper");
    await desk.sleep.apply("agent:sleeper", {
      sleep_id: begin.sleep_id,
      ops: [
        {
          op: "propose",
          id: "sleep/proposals/dedupe-pricing",
          proposal_kind: "dedupe",
          targets: ["billing/plans-old", "company/pricing"],
          merge_from: "billing/plans-old",
          merge_into: "company/pricing",
          title: "Merge billing/plans-old into company/pricing",
          body: "Duplicate seat tier definitions.",
          proposed_body: "Starter: 1 seat.\nTeam: 10 seats.\nAnnual: 2 months free.",
          why: "Both pages define seat tiers.",
        },
        {
          op: "propose",
          id: "sleep/proposals/conflict-deploy",
          proposal_kind: "contradiction",
          targets: ["ops/deploy", "company/pricing"],
          title: "Deploy schedule conflict",
          body: "Conflicting deploy cadence.",
          proposed_body: "Daily deploys after green CI.",
          why: "Contradicts release policy.",
        },
        {
          op: "propose",
          id: "sleep/proposals/stale-v01",
          proposal_kind: "stale",
          targets: ["legacy/v01-migration"],
          title: "Flag legacy/v01-migration as stale",
          body: "Unverified for 140 days.",
          why: "Superseded by v0.3 docs.",
        },
      ],
    });
    const ended = await desk.sleep.end("agent:sleeper", {
      sleep_id: begin.sleep_id,
      commit: true,
      summary: "Nightly consolidation pass.",
    });

    // Also add a stale proposal targeting a verified concept (must be human_protected: true, safe: false)
    await writeProposal(desk, "sp-verified-stale", {
      kind: "stale",
      targets: ["ops/deploy"],
      title: "Mark ops/deploy stale",
      why: "Check staleness",
    });

    const brief = await desk.sleep.brief({ sleeperConfigured: true });
    expect(brief.sleeper_configured).toBe(true);
    expect(brief.last_run).not.toBeNull();
    expect(brief.last_run?.sleep_id).toBe(begin.sleep_id);
    expect(brief.last_run?.report_id).toBe(ended.report_id);
    expect(brief.last_run?.proposals_created).toBe(3);

    expect(brief.counts.pending).toBe(4);
    expect(brief.counts.safe_pending).toBe(1);
    expect(brief.counts.by_kind).toMatchObject({
      merge: 1,
      conflict: 1,
      stale: 2,
      promote: 0,
      link: 0,
      rewrite: 0,
      archive: 0,
    });

    const byId = new Map(brief.proposals.map((p) => [p.id, p]));

    const dedupe = byId.get("sleep/proposals/dedupe-pricing");
    expect(dedupe?.kind).toBe("merge");
    expect(dedupe?.human_protected).toBe(true);
    expect(dedupe?.safe).toBe(false);
    expect(dedupe?.diff).toContain("+Annual: 2 months free.");
    expect(dedupe?.evidence.length).toBeGreaterThanOrEqual(2);

    const conflict = byId.get("sleep/proposals/conflict-deploy");
    expect(conflict?.kind).toBe("conflict");
    expect(conflict?.human_protected).toBe(true);
    expect(conflict?.safe).toBe(false);

    const safeStale = byId.get("sleep/proposals/stale-v01");
    expect(safeStale?.kind).toBe("stale");
    expect(safeStale?.human_protected).toBe(false);
    expect(safeStale?.safe).toBe(true);
    expect(safeStale?.diff).toContain("+stale: true");

    const verifiedStale = byId.get("sp-verified-stale");
    expect(verifiedStale?.kind).toBe("stale");
    expect(verifiedStale?.human_protected).toBe(true);
    expect(verifiedStale?.safe).toBe(false);

    // Kind filter accepts both normalized kinds and #155 aliases
    const dedupeOnly = await desk.sleep.listProposals({ kind: "dedupe" });
    expect(dedupeOnly.map((p) => p.id)).toEqual(["sleep/proposals/dedupe-pricing"]);
    const conflictOnly = await desk.sleep.listProposals({ kind: "contradiction" });
    expect(conflictOnly.map((p) => p.id)).toEqual(["sleep/proposals/conflict-deploy"]);
  });

  it("approves merge, stale, promote, link, rewrite, conflict, and archive proposals atomically and reverts exact pre-approval state", async () => {
    const { desk } = await makeDesk();

    await desk.changes.write("agent:writer", {
      id: "billing/old",
      type: "Policy",
      title: "Old Billing",
      body: "Legacy billing details.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "company/pricing",
      type: "Policy",
      title: "Pricing",
      body: "Current pricing.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "guides/sales",
      type: "Guide",
      title: "Sales Guide",
      body: "Refer to [Old Billing](../billing/old.md) for tiers.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "docs/legacy",
      type: "Note",
      title: "Legacy Doc",
      body: "Outdated guide.",
      tags: ["docs"],
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "docs/alpha",
      type: "Note",
      title: "Alpha",
      body: "Alpha content.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "docs/beta",
      type: "Note",
      title: "Beta",
      body: "Beta content.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "docs/old-draft",
      type: "Note",
      title: "Obsolete",
      body: "Old content.",
      status: "published",
    });

    await writeProposal(desk, "sp-merge", {
      kind: "merge",
      targets: ["billing/old", "company/pricing"],
      merge_from: "billing/old",
      merge_into: "company/pricing",
      title: "Merge billing/old into company/pricing",
      why: "Duplicate pricing",
      proposed_body: "Merged pricing body.",
    });
    await writeProposal(desk, "sp-stale", {
      kind: "stale",
      targets: ["docs/legacy"],
      title: "Mark docs/legacy stale",
      why: "Unverified for 100 days",
    });
    await writeProposal(desk, "sp-promote", {
      kind: "promote",
      targets: ["research/mcp-bench"],
      title: "Promote MCP benchmark",
      why: "Referenced by 3 tasks",
      proposed_body: "# MCP Bench\n18ms p95.",
      proposed_tags: ["perf"],
    });
    await writeProposal(desk, "sp-link", {
      kind: "link",
      targets: ["docs/alpha", "docs/beta"],
      link_src: "docs/alpha",
      link_dst: "docs/beta",
      link_kind: "related",
      link_weight: 0.85,
      title: "Link alpha to beta",
      why: "Shared topic",
    });
    await writeProposal(desk, "sp-rewrite", {
      kind: "rewrite",
      targets: ["docs/beta"],
      title: "Update beta",
      why: "Clarify wording",
      proposed_body: "Updated beta body.",
    });
    await writeProposal(desk, "sp-archive", {
      kind: "archive",
      targets: ["docs/old-draft"],
      title: "Archive old-draft",
      why: "Obsolete",
    });

    // 1. Approve merge (with edited_body + edited_title + note)
    const mergeApproved = await desk.sleep.approveProposal("human:patryk", {
      proposal_id: "sp-merge",
      edited_body: "Edited merged pricing body.",
      edited_title: "Unified Pricing",
      note: "Verified seat counts",
    });
    expect(mergeApproved.status).toBe("approved");
    expect(mergeApproved.change_id).toMatch(/^c-\d+$/);
    expect(mergeApproved.proposal.decision_change_id).toBe(mergeApproved.change_id);
    expect(mergeApproved.proposal.note).toBe("Verified seat counts");

    const afterMerge = await desk.changes.read({
      ids: ["company/pricing", "billing/old", "guides/sales"],
    });
    const pricing = afterMerge.concepts.find((c) => c.id === "company/pricing");
    const oldBilling = afterMerge.concepts.find((c) => c.id === "billing/old");
    const salesGuide = afterMerge.concepts.find((c) => c.id === "guides/sales");
    expect(pricing?.body).toBe("Edited merged pricing body.");
    expect(pricing?.title).toBe("Unified Pricing");
    expect(oldBilling?.status).toBe("archived");
    expect(oldBilling?.extra.superseded_by).toBe("company/pricing");
    expect(salesGuide?.body).toContain("../company/pricing.md");
    expect(salesGuide?.links).toContain("company/pricing");

    // Re-approving an approved proposal fails with INVALID_TRANSITION
    await expect(
      desk.sleep.approveProposal("human:patryk", { proposal_id: "sp-merge" }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

    // Revert merge -> exact pre-approval state restored
    const mergeReverted = await desk.sleep.revertProposal("human:patryk", {
      proposal_id: "sp-merge",
    });
    expect(mergeReverted.status).toBe("reverted");
    expect(mergeReverted.reverted_change_id).toBe(mergeApproved.change_id);
    expect(mergeReverted.proposal.status).toBe("reverted");
    expect(mergeReverted.proposal.reverted_by).toBe("human:patryk");

    const afterRevert = await desk.changes.read({
      ids: ["company/pricing", "billing/old", "guides/sales"],
    });
    expect(afterRevert.concepts.find((c) => c.id === "company/pricing")?.body).toBe(
      "Current pricing.",
    );
    expect(afterRevert.concepts.find((c) => c.id === "billing/old")?.status).toBe("published");
    expect(afterRevert.concepts.find((c) => c.id === "guides/sales")?.body).toContain(
      "../billing/old.md",
    );

    // 2. Approve stale
    await desk.sleep.approveProposal("human:patryk", { proposal_id: "sp-stale" });
    const staleConcept = (await desk.changes.read({ ids: ["docs/legacy"] })).concepts[0];
    expect(staleConcept?.tags).toContain("stale");
    expect(staleConcept?.extra.stale).toBe(true);

    // 3. Approve promote (creates new published concept) then revert (tombstones it)
    await desk.sleep.approveProposal("human:patryk", { proposal_id: "sp-promote" });
    const promoted = (await desk.changes.read({ ids: ["research/mcp-bench"] })).concepts[0];
    expect(promoted?.status).toBe("published");
    expect(promoted?.body).toBe("# MCP Bench\n18ms p95.");
    expect(promoted?.tags).toEqual(["perf"]);
    await desk.sleep.revertProposal("human:patryk", { proposal_id: "sp-promote" });
    const afterPromoteRevert = await desk.changes.read({ ids: ["research/mcp-bench"] });
    expect(afterPromoteRevert.missing).toContain("research/mcp-bench");

    // 4. Approve link
    await desk.sleep.approveProposal("human:patryk", { proposal_id: "sp-link" });
    const alpha = (await desk.changes.read({ ids: ["docs/alpha"] })).concepts[0];
    expect(alpha?.links).toContain("docs/beta");

    // 5. Approve rewrite
    await desk.sleep.approveProposal("human:patryk", { proposal_id: "sp-rewrite" });
    const beta = (await desk.changes.read({ ids: ["docs/beta"] })).concepts[0];
    expect(beta?.body).toBe("Updated beta body.");

    // 6. Approve archive
    await desk.sleep.approveProposal("human:patryk", { proposal_id: "sp-archive" });
    const archived = (await desk.changes.read({ ids: ["docs/old-draft"] })).concepts[0];
    expect(archived?.status).toBe("archived");

    // Audit events emitted
    const approvedEvents = await desk.changes.listEvents({ kind: "sleep.proposal.approved" });
    expect(approvedEvents.length).toBe(6);
    const revertedEvents = await desk.changes.listEvents({ kind: "sleep.proposal.reverted" });
    expect(revertedEvents.length).toBe(2);
  });

  it("rejects proposal without touching target concepts and emits audit event", async () => {
    const { desk } = await makeDesk();

    await desk.changes.write("agent:writer", {
      id: "ops/runbook",
      type: "Guide",
      title: "Runbook",
      body: "Original runbook body.",
      status: "published",
    });
    await writeProposal(desk, "sp-reject-me", {
      kind: "rewrite",
      targets: ["ops/runbook"],
      title: "Rewrite runbook",
      why: "Suggested cleanup",
      proposed_body: "Should never be applied.",
    });

    const rejected = await desk.sleep.rejectProposal("human:patryk", {
      proposal_id: "sp-reject-me",
      reason: "Out of date suggestion",
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.proposal.reject_reason).toBe("Out of date suggestion");

    const target = (await desk.changes.read({ ids: ["ops/runbook"] })).concepts[0];
    expect(target?.version).toBe(1);
    expect(target?.body).toBe("Original runbook body.");

    const events = await desk.changes.listEvents({ kind: "sleep.proposal.rejected" });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      proposal_id: "sp-reject-me",
      reason: "Out of date suggestion",
    });
  });

  it("enforces approveSafeProposals safety invariants: never approves human_protected or conflict even when explicitly listed with only_safe=false", async () => {
    const { desk } = await makeDesk();

    await desk.changes.write("agent:writer", {
      id: "notes/agent-stale",
      type: "Note",
      title: "Agent Note",
      body: "Stale agent note.",
      status: "published",
    });
    await desk.changes.write("human:patryk", {
      id: "notes/human-stale",
      type: "Note",
      title: "Human Note",
      body: "Human note.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/conflict-a",
      type: "Note",
      title: "Conflict A",
      body: "Rule A",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/conflict-b",
      type: "Note",
      title: "Conflict B",
      body: "Rule B",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "notes/rewrite-agent",
      type: "Note",
      title: "Rewrite Agent",
      body: "Old text",
      status: "published",
    });

    await writeProposal(desk, "sp-safe-stale", {
      kind: "stale",
      targets: ["notes/agent-stale"],
      title: "Mark agent note stale",
      why: "Old",
    });
    await writeProposal(desk, "sp-human-stale", {
      kind: "stale",
      targets: ["notes/human-stale"],
      title: "Mark human note stale",
      why: "Old",
    });
    await writeProposal(desk, "sp-conflict", {
      kind: "conflict",
      targets: ["notes/conflict-a", "notes/conflict-b"],
      title: "Resolve conflict",
      why: "Contradiction",
      proposed_body: "Resolved rule",
    });
    await writeProposal(desk, "sp-unsafe-rewrite", {
      kind: "rewrite",
      targets: ["notes/rewrite-agent"],
      title: "Rewrite agent note",
      why: "Cleanup",
      proposed_body: "New text",
    });

    // Default only_safe=true: approves ONLY sp-safe-stale
    const res1 = await desk.sleep.approveSafeProposals("agent:writer", {});
    expect(res1.approved.map((a) => a.proposal_id)).toEqual(["sp-safe-stale"]);
    expect(res1.skipped).toEqual(
      expect.arrayContaining([
        { proposal_id: "sp-human-stale", reason: "human_protected" },
        { proposal_id: "sp-conflict", reason: "conflict_requires_explicit_approval" },
        { proposal_id: "sp-unsafe-rewrite", reason: "not_safe" },
      ]),
    );

    // Even with explicit proposal_ids AND only_safe: false, human_protected and conflict MUST still be skipped!
    const res2 = await desk.sleep.approveSafeProposals("human:patryk", {
      proposal_ids: ["sp-human-stale", "sp-conflict", "sp-unsafe-rewrite"],
      only_safe: false,
    });
    expect(res2.approved.map((a) => a.proposal_id)).toEqual(["sp-unsafe-rewrite"]);
    expect(res2.skipped).toEqual(
      expect.arrayContaining([
        { proposal_id: "sp-human-stale", reason: "human_protected" },
        { proposal_id: "sp-conflict", reason: "conflict_requires_explicit_approval" },
      ]),
    );
  });

  it("integrates orient.sleep_brief with zero-noise omission and strict ACL & public-read isolation", async () => {
    const { desk } = await makeDesk();

    await desk.changes.write("agent:writer", {
      id: "public/guide",
      type: "Guide",
      title: "Public Guide",
      body: "Visible to everyone.",
      status: "published",
    });
    await desk.changes.write("agent:writer", {
      id: "secret/finance",
      type: "Policy",
      title: "Secret Finance",
      body: "Restricted data.",
      status: "published",
    });

    // Zero pending proposals -> orient omits sleep_brief completely
    const cleanOrient = await desk.inbox.orient("human:patryk", { sleeperConfigured: true });
    expect("sleep_brief" in cleanOrient).toBe(false);

    // Add 1 public safe proposal + 1 proposal touching secret/finance
    await writeProposal(desk, "sp-public-stale", {
      kind: "stale",
      targets: ["public/guide"],
      title: "Flag public guide stale",
      why: "Old guide",
    });
    await writeProposal(desk, "sp-secret-stale", {
      kind: "stale",
      targets: ["secret/finance"],
      title: "Flag secret finance stale",
      why: "Old finance doc",
    });

    // Unrestricted actor sees both pending proposals in orient.sleep_brief
    const fullOrient = await desk.inbox.orient("human:patryk", { sleeperConfigured: true });
    expect(fullOrient.sleep_brief).toEqual({
      sleeper_configured: true,
      pending_proposals: 2,
      safe_proposals: 2,
      last_sleep_at: null,
    });

    // Anonymous public-read ALWAYS omits sleep_brief
    const anonOrient = await desk.publicRead.orient();
    expect("sleep_brief" in anonOrient).toBe(false);

    // ACL-restricted actor: cannot see secret/, read-only on public/
    await desk.acl.set("agent:writer", "secret/", "none");
    await desk.acl.set("agent:writer", "public/", "read");
    const writerAcl = await desk.acl.viewFor("agent:writer");

    // orient & brief hide sp-secret-stale completely
    const restrictedOrient = await desk.inbox.orient("agent:writer", {
      acl: writerAcl,
      sleeperConfigured: false,
    });
    expect(restrictedOrient.sleep_brief?.pending_proposals).toBe(1);

    const restrictedBrief = await desk.sleep.brief({ acl: writerAcl });
    expect(restrictedBrief.counts.pending).toBe(1);
    expect(restrictedBrief.proposals.map((p) => p.id)).toEqual(["sp-public-stale"]);

    // Approving or rejecting hidden target throws NOT_FOUND (never leaks existence)
    await expect(
      desk.sleep.approveProposal(
        "agent:writer",
        { proposal_id: "sp-secret-stale" },
        { acl: writerAcl },
      ),
    ).rejects.toSatisfy((e: unknown) => e instanceof LoredeskError && e.code === "NOT_FOUND");
    await expect(
      desk.sleep.rejectProposal(
        "agent:writer",
        { proposal_id: "sp-secret-stale" },
        { acl: writerAcl },
      ),
    ).rejects.toSatisfy((e: unknown) => e instanceof LoredeskError && e.code === "NOT_FOUND");

    // Approving or rejecting read-only target throws FORBIDDEN
    await expect(
      desk.sleep.approveProposal(
        "agent:writer",
        { proposal_id: "sp-public-stale" },
        { acl: writerAcl },
      ),
    ).rejects.toSatisfy((e: unknown) => e instanceof LoredeskError && e.code === "FORBIDDEN");
    await expect(
      desk.sleep.rejectProposal(
        "agent:writer",
        { proposal_id: "sp-public-stale" },
        { acl: writerAcl },
      ),
    ).rejects.toSatisfy((e: unknown) => e instanceof LoredeskError && e.code === "FORBIDDEN");
  });
});
