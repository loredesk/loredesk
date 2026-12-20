import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { type Desk, openDesk } from "../desk.js";
import { isLoredeskError } from "../errors.js";

describe("CoordinationService & atomic taskHandoff", () => {
  const desks: Desk[] = [];

  async function setup(initialTime = "2026-12-20T10:00:00.000Z") {
    const clock = createFakeClock(initialTime);
    const desk = await openDesk({ clock });
    desks.push(desk);
    await desk.actors.addActor("human:patryk", { name: "Patryk" });
    await desk.actors.addActor("agent:researcher", { name: "researcher" });
    await desk.actors.addActor("agent:kowal", { name: "kowal" });
    await desk.actors.addActor("agent:probierz", { name: "probierz" });
    await desk.actors.addActor("agent:herold", { name: "herold" });
    return { desk, clock };
  }

  afterEach(async () => {
    for (const d of desks.splice(0)) {
      await d.close();
    }
  });

  it("computes stale_after_hours inactivity, lease_expired, status precedence, and project filtering", async () => {
    const { desk, clock } = await setup("2026-12-20T08:00:00.000Z");

    await desk.projects.projectCreate("human:patryk", {
      slug: "om-data-plane",
      title: "OM Data Plane",
      goal: "WAL contention audit",
    });
    await desk.projects.projectCreate("human:patryk", {
      slug: "loredesk-v06",
      title: "Loredesk v0.6",
      goal: "Coordination cockpit",
    });

    // 1. Stale by inactivity (> 1h threshold with live 2h lease)
    const tStale = await desk.tasks.taskCreate("human:patryk", {
      title: "Audit WAL contention",
      body: "Inspect parallel claims",
      project: "projects/om-data-plane",
      priority: 1,
    });
    await desk.tasks.taskClaim("agent:researcher", { id: tStale.id, lease_seconds: 7200 });

    // Advance 1h 30m (lease still live for 30m more, so subsequent taskCreate does not sweep it)
    clock.advance(90 * 60 * 1000);

    // 2. Active non-stale working claim
    const tActive = await desk.tasks.taskCreate("human:patryk", {
      title: "Implement atomic handoff",
      body: "Single tx handoff",
      project: "projects/loredesk-v06",
      priority: 1,
    });
    await desk.tasks.taskClaim("agent:kowal", { id: tActive.id, lease_seconds: 7200 });

    // 3. Expired lease with < 1h inactivity -> stale_reason: "lease_expired"
    const tLeaseExpired = await desk.tasks.taskCreate("human:patryk", {
      title: "Short lease task",
      body: "Expires quickly",
      project: "projects/loredesk-v06",
      priority: 2,
    });
    await desk.tasks.taskClaim("agent:probierz", { id: tLeaseExpired.id, lease_seconds: 60 });
    // Advance 2m: probierz lease expired (inactivity 2m < 1h -> lease_expired), researcher inactivity 92m >= 1h (lease still live -> inactivity)
    clock.advance(120 * 1000);

    const snap = await desk.coordination.getAgentCoordination({ stale_after_hours: 1 });
    expect(snap.stale_after_hours).toBe(1);
    expect(snap.summary).toEqual({
      active_agents: 3, // researcher (stale), probierz (stale), kowal (working); herold is idle
      total_agents: 4,
      claimed_tasks: 3,
      waiting_chains: 0,
      stale_claims: 2,
    });

    const researcher = snap.agents.find((a) => a.actor_id === "agent:researcher");
    expect(researcher?.status).toBe("stale");
    expect(researcher?.claimed_tasks[0]?.is_stale).toBe(true);
    expect(researcher?.claimed_tasks[0]?.stale_reason).toBe("inactivity");

    const probierz = snap.agents.find((a) => a.actor_id === "agent:probierz");
    expect(probierz?.status).toBe("stale");
    expect(probierz?.claimed_tasks[0]?.is_stale).toBe(true);
    expect(probierz?.claimed_tasks[0]?.stale_reason).toBe("lease_expired");

    const kowal = snap.agents.find((a) => a.actor_id === "agent:kowal");
    expect(kowal?.status).toBe("working");
    expect(kowal?.claimed_tasks[0]?.is_stale).toBe(false);
    expect(kowal?.claimed_tasks[0]?.stale_reason).toBeUndefined();

    const herold = snap.agents.find((a) => a.actor_id === "agent:herold");
    expect(herold?.status).toBe("idle");
    expect(herold?.claimed_tasks).toEqual([]);

    // Default threshold is 2h
    const defaultSnap = await desk.coordination.getAgentCoordination();
    expect(defaultSnap.stale_after_hours).toBe(2);

    // Threshold clamping: 0.1 -> 0.5, 999 -> 168
    const clampedLow = await desk.coordination.getAgentCoordination({ stale_after_hours: 0.1 });
    expect(clampedLow.stale_after_hours).toBe(0.5);
    const clampedHigh = await desk.coordination.getAgentCoordination({ stale_after_hours: 999 });
    expect(clampedHigh.stale_after_hours).toBe(168);

    // Project filter accepts bare slug or projects/<slug>
    const bySlug = await desk.coordination.getAgentCoordination({
      stale_after_hours: 1,
      project: "om-data-plane",
    });
    expect(bySlug.summary.claimed_tasks).toBe(1);
    expect(bySlug.stale_claims.map((c) => c.id)).toEqual([tStale.id]);
    const byFullId = await desk.coordination.getAgentCoordination({
      stale_after_hours: 1,
      project: "projects/om-data-plane",
    });
    expect(byFullId.summary.claimed_tasks).toBe(1);
  });

  it("resolves multi-hop waiting_on chains across blocks and depends_on and handles cycles safely", async () => {
    const { desk, clock } = await setup("2026-12-20T09:00:00.000Z");

    // Chain 1: human blocker -> (blocks) -> kowal's task -> (depends_on) -> probierz's task
    const tMid = await desk.tasks.taskCreate("human:patryk", {
      title: "Implement handoff API",
      body: "Needs schema approval",
      assignee: "agent:kowal",
      priority: 1,
    });
    const tHumanRoot = await desk.tasks.taskCreate("agent:kowal", {
      title: "Approve public handoff schema",
      body: "Please approve",
      assignee: "human:patryk",
      blocks: tMid.id,
      priority: 1,
    });
    const tLeaf = await desk.tasks.taskCreate("human:patryk", {
      title: "Run Playwright E2E",
      body: "Depends on handoff API",
      assignee: "agent:probierz",
      depends_on: [tMid.id],
      priority: 2,
    });

    clock.advance(1800 * 1000); // 30 minutes waiting

    const snap = await desk.coordination.getAgentCoordination();
    expect(snap.waiting_chains).toHaveLength(1);
    const chain = snap.waiting_chains[0];
    expect(chain).toBeDefined();
    expect(chain?.root_blocker_id).toBe(tHumanRoot.id);
    expect(chain?.root_owner).toBe("human:patryk");
    expect(chain?.root_owner_kind).toBe("human");
    expect(chain?.total_blocked_tasks).toBe(2);
    expect(chain?.has_cycle).toBe(false);
    expect(chain?.oldest_wait_seconds).toBe(1800);
    expect(chain?.nodes.map((n) => [n.id, n.relation])).toEqual([
      [tHumanRoot.id, "root_blocker"],
      [tMid.id, "blocks"],
      [tLeaf.id, "depends_on"],
    ]);
    expect(chain?.nodes[1]?.blocked_by).toEqual([tHumanRoot.id]);
    expect(chain?.nodes[2]?.blocked_by).toEqual([tMid.id]);

    // Both kowal and probierz should be marked 'blocked' since they have waiting tasks and no stale claims
    expect(snap.agents.find((a) => a.actor_id === "agent:kowal")?.status).toBe("blocked");
    expect(snap.agents.find((a) => a.actor_id === "agent:probierz")?.status).toBe("blocked");

    // Now introduce a cycle via blocks + depends_on:
    // tCycA depends_on tCycB (edge tCycB -> tCycA) AND tCycA blocks tCycB (edge tCycA -> tCycB)
    const tCycB = await desk.tasks.taskCreate("human:patryk", {
      title: "Cycle node B",
      body: "B",
    });
    const tCycA = await desk.tasks.taskCreate("human:patryk", {
      title: "Cycle node A",
      body: "A",
      depends_on: [tCycB.id],
      blocks: tCycB.id,
    });

    const cycSnap = await desk.coordination.getAgentCoordination();
    const cycChain = cycSnap.waiting_chains.find(
      (c) => c.nodes.some((n) => n.id === tCycA.id) && c.nodes.some((n) => n.id === tCycB.id),
    );
    expect(cycChain).toBeDefined();
    expect(cycChain?.has_cycle).toBe(true);
    expect(cycChain?.nodes).toHaveLength(2);
  });

  it("enforces strict ACL visibility and publicRead filtering without leaking hidden tasks", async () => {
    const { desk } = await setup();

    await desk.projects.projectCreate("human:patryk", {
      slug: "public-proj",
      title: "Public Project",
      goal: "Visible",
    });
    await desk.projects.projectCreate("human:patryk", {
      slug: "secret-proj",
      title: "Secret Project",
      goal: "Hidden",
    });

    const pubTask = await desk.tasks.taskCreate("human:patryk", {
      title: "Public task",
      body: "Visible body",
      project: "projects/public-proj",
    });
    const secretTask = await desk.tasks.taskCreate("human:patryk", {
      title: "TOP SECRET launch plan",
      body: "Classified",
      project: "projects/secret-proj",
    });
    const secretBlocked = await desk.tasks.taskCreate("human:patryk", {
      title: "SECRET downstream task",
      body: "Blocked secretly",
      project: "projects/secret-proj",
    });
    await desk.tasks.taskCreate("human:patryk", {
      title: "Secret blocker",
      body: "Classified blocker",
      project: "projects/secret-proj",
      blocks: secretBlocked.id,
    });

    await desk.tasks.taskClaim("agent:kowal", { id: pubTask.id });
    await desk.tasks.taskClaim("agent:researcher", { id: secretTask.id });

    // Hide projects/secret-proj from agent:herold
    await desk.acl.set("agent:herold", "projects/secret-proj", "none");
    const heroldAcl = await desk.acl.viewFor("agent:herold");

    const heroldSnap = await desk.coordination.getAgentCoordination({}, { acl: heroldAcl });
    expect(heroldSnap.summary.claimed_tasks).toBe(1);
    expect(heroldSnap.summary.waiting_chains).toBe(0);
    expect(JSON.stringify(heroldSnap)).not.toContain("TOP SECRET");
    expect(JSON.stringify(heroldSnap)).not.toContain(secretTask.id);
    expect(heroldSnap.agents.find((a) => a.actor_id === "agent:researcher")?.claimed_tasks).toEqual(
      [],
    );

    // Hide projects/secret-proj from anonymous public-read too
    await desk.acl.set("agent:anonymous", "projects/secret-proj", "none");
    const pubSnap = await desk.publicRead.getAgentCoordination();
    expect(pubSnap.summary.claimed_tasks).toBe(1);
    expect(pubSnap.summary.waiting_chains).toBe(0);
    expect(JSON.stringify(pubSnap)).not.toContain("TOP SECRET");
    expect(JSON.stringify(pubSnap)).not.toContain(secretTask.id);
  });

  it("performs atomic taskHandoff reassign & release with optimistic concurrency and events", async () => {
    const { desk } = await setup();
    const emitted: { kind: string; payload: Record<string, unknown> }[] = [];
    const unsub = desk.changes.subscribeEvents((ev) => {
      emitted.push({ kind: ev.kind, payload: ev.payload });
    });

    try {
      const created = await desk.tasks.taskCreate("human:patryk", {
        title: "Handoff target task",
        body: "Needs handoff",
      });
      const claimed = await desk.tasks.taskClaim("agent:researcher", { id: created.id });
      const vClaimed = claimed.task.version;

      // 1. Stale expected_lease_owner -> HANDOFF_CONFLICT with current details
      await expect(
        desk.tasks.taskHandoff("human:patryk", {
          id: created.id,
          action: "reassign",
          to_actor: "agent:kowal",
          expected_lease_owner: "agent:herold",
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(isLoredeskError(err)).toBe(true);
        if (!isLoredeskError(err)) return false;
        expect(err.code).toBe("HANDOFF_CONFLICT");
        expect(err.details?.current_lease_owner).toBe("agent:researcher");
        expect(err.details?.current_version).toBe(vClaimed);
        expect(err.details?.current_state).toBe("claimed");
        return true;
      });

      // 2. Stale expected_version -> HANDOFF_CONFLICT
      await expect(
        desk.tasks.taskHandoff("human:patryk", {
          id: created.id,
          action: "reassign",
          to_actor: "agent:kowal",
          expected_version: vClaimed + 99,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => isLoredeskError(err) && err.code === "HANDOFF_CONFLICT",
      );

      // 3. Reassign to same owner -> INVALID_ARGUMENT
      await expect(
        desk.tasks.taskHandoff("human:patryk", {
          id: created.id,
          action: "reassign",
          to_actor: "agent:researcher",
        }),
      ).rejects.toSatisfy(
        (err: unknown) => isLoredeskError(err) && err.code === "INVALID_ARGUMENT",
      );

      // 4. Valid atomic reassign with note
      const reassigned = await desk.tasks.taskHandoff("human:patryk", {
        id: created.id,
        action: "reassign",
        to_actor: "agent:kowal",
        expected_lease_owner: "agent:researcher",
        expected_version: vClaimed,
        note: "Pick up from branch feat/handoff",
        lease_seconds: 1800,
      });
      expect(reassigned.state).toBe("claimed");
      expect(reassigned.previous_lease_owner).toBe("agent:researcher");
      expect(reassigned.lease_owner).toBe("agent:kowal");
      expect(reassigned.assignee).toBe("agent:kowal");
      expect(reassigned.version).toBe(vClaimed + 1);
      expect(reassigned.lease_until).not.toBeNull();

      expect(emitted.some((e) => e.kind === "task.handed_off")).toBe(true);
      const handedOffEv = emitted.find((e) => e.kind === "task.handed_off");
      expect(handedOffEv?.payload).toMatchObject({
        from_actor: "agent:researcher",
        to_actor: "agent:kowal",
        by: "human:patryk",
        note: "Pick up from branch feat/handoff",
      });
      expect(
        emitted.some(
          (e) =>
            e.kind === "task.commented" && e.payload.comment === "Pick up from branch feat/handoff",
        ),
      ).toBe(true);

      // 5. Valid atomic release with to_actor: null (clears assignee)
      const released = await desk.tasks.taskHandoff("human:patryk", {
        id: created.id,
        action: "release",
        to_actor: null,
        expected_lease_owner: "agent:kowal",
        expected_version: reassigned.version,
        note: "Back to queue",
      });
      expect(released.state).toBe("open");
      expect(released.previous_lease_owner).toBe("agent:kowal");
      expect(released.lease_owner).toBeNull();
      expect(released.lease_until).toBeNull();
      expect(released.assignee).toBeNull();
      expect(released.version).toBe(reassigned.version + 1);
      expect(
        emitted.some(
          (e) =>
            e.kind === "task.released" &&
            e.payload.previous_owner === "agent:kowal" &&
            e.payload.by === "human:patryk" &&
            e.payload.reason === "Back to queue",
        ),
      ).toBe(true);

      // 6. Done task rejects handoff with INVALID_TRANSITION
      await desk.tasks.taskClaim("agent:probierz", { id: created.id });
      await desk.tasks.taskUpdate("agent:probierz", {
        id: created.id,
        state: "done",
        result: "Shipped",
      });
      await expect(
        desk.tasks.taskHandoff("human:patryk", {
          id: created.id,
          action: "release",
        }),
      ).rejects.toSatisfy(
        (err: unknown) => isLoredeskError(err) && err.code === "INVALID_TRANSITION",
      );
    } finally {
      unsub();
    }
  });

  it("serializes concurrent handoff+handoff and handoff+taskClaim races with zero double-claims", async () => {
    const { desk } = await setup();

    // Race 1: two concurrent handoffs targeting different agents with the same expected_lease_owner
    const t1 = await desk.tasks.taskCreate("human:patryk", {
      title: "Race handoff task",
      body: "Only one winner",
    });
    const c1 = await desk.tasks.taskClaim("agent:researcher", { id: t1.id });
    const [r1, r2] = await Promise.allSettled([
      desk.tasks.taskHandoff("human:patryk", {
        id: t1.id,
        action: "reassign",
        to_actor: "agent:kowal",
        expected_lease_owner: "agent:researcher",
        expected_version: c1.task.version,
      }),
      desk.tasks.taskHandoff("human:patryk", {
        id: t1.id,
        action: "reassign",
        to_actor: "agent:probierz",
        expected_lease_owner: "agent:researcher",
        expected_version: c1.task.version,
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const err = (rejected[0] as PromiseRejectedResult).reason;
    expect(isLoredeskError(err) && err.code === "HANDOFF_CONFLICT").toBe(true);

    // Verify exactly one active claim exists in coordination snapshot
    const snap1 = await desk.coordination.getAgentCoordination();
    expect(snap1.summary.claimed_tasks).toBe(1);

    // Race 2: concurrent taskHandoff (reassign from null) + taskClaim on an open task
    const t2 = await desk.tasks.taskCreate("human:patryk", {
      title: "Race handoff vs claim",
      body: "Zero double-claim",
    });
    const [hRes, clRes] = await Promise.allSettled([
      desk.tasks.taskHandoff("human:patryk", {
        id: t2.id,
        action: "reassign",
        to_actor: "agent:kowal",
        expected_lease_owner: null,
      }),
      desk.tasks.taskClaim("agent:probierz", { id: t2.id }),
    ]);

    const wins = [hRes, clRes].filter((r) => r.status === "fulfilled");
    const losses = [hRes, clRes].filter((r) => r.status === "rejected");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    const lossErr = (losses[0] as PromiseRejectedResult).reason;
    expect(
      isLoredeskError(lossErr) &&
        (lossErr.code === "HANDOFF_CONFLICT" ||
          lossErr.code === "LEASE_HELD" ||
          lossErr.code === "NOT_ASSIGNED_TO_YOU"),
    ).toBe(true);

    const snap2 = await desk.coordination.getAgentCoordination();
    expect(snap2.summary.claimed_tasks).toBe(2); // t1 + t2, never 3
  });
});
