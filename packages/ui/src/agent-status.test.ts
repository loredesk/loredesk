import { describe, expect, it } from "vitest";
import { deriveUnifiedAgentStatuses } from "./index.js";
import type { ActorSummary, AgentCoordinationResponse, TaskListItem } from "./lib/types.js";

const NOW_ISO = "2026-12-21T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id: "tasks/t-100001",
    title: "Default task",
    body: "Body",
    state: "open",
    kind: "task",
    created_by: "human:patryk",
    depends_on: [],
    priority: 2,
    ready: true,
    updated_at: "2026-12-21T11:30:00.000Z",
    ...overrides,
  };
}

describe("deriveUnifiedAgentStatuses (Issue #193)", () => {
  it("enforces canonical priority order: stale > blocked (waitingOnYou) > blocked > working > idle", () => {
    const actors: ActorSummary[] = [
      { id: "human:patryk", kind: "human", name: "Patryk" },
      { id: "agent:idle-bot", kind: "agent", name: "idle-bot" },
      { id: "agent:worker-bot", kind: "agent", name: "worker-bot" },
      { id: "agent:blocked-other", kind: "agent", name: "blocked-other" },
      { id: "agent:waiting-you", kind: "agent", name: "waiting-you" },
      { id: "agent:stale-bot", kind: "agent", name: "stale-bot" },
    ];

    const tasks: TaskListItem[] = [
      // stale-bot has an expired lease AND a human blocker: stale must win!
      makeTask({
        id: "tasks/t-stale1",
        title: "Old migration task",
        state: "claimed",
        assignee: "agent:stale-bot",
        lease_owner: "agent:stale-bot",
        lease_until: "2026-12-21T10:00:00.000Z",
      }),
      makeTask({
        id: "tasks/t-stale-blk",
        title: "Needs approval",
        state: "open",
        created_by: "agent:stale-bot",
        assignee: "human:patryk",
      }),
      // waiting-you created a blocker assigned to currentActor AND has a claimed task: blocked wins over working
      makeTask({
        id: "tasks/t-wait-work",
        title: "Build billing UI",
        state: "claimed",
        assignee: "agent:waiting-you",
        lease_owner: "agent:waiting-you",
        lease_until: "2026-12-21T14:00:00.000Z",
      }),
      makeTask({
        id: "tasks/t-wait-blk",
        title: "Approve Stripe webhook secret",
        state: "open",
        created_by: "agent:waiting-you",
        assignee: "human:patryk",
        blocks: "tasks/t-wait-work",
      }),
      // blocked-other is blocked by another agent's task
      makeTask({
        id: "tasks/t-other-work",
        title: "Deploy staging",
        state: "blocked",
        assignee: "agent:blocked-other",
        depends_on: ["tasks/t-dep-agent"],
      }),
      makeTask({
        id: "tasks/t-dep-agent",
        title: "Finish DB schema",
        state: "claimed",
        created_by: "human:patryk",
        assignee: "agent:worker-bot",
        lease_owner: "agent:worker-bot",
        lease_until: "2026-12-21T15:00:00.000Z",
      }),
    ];

    const statuses = deriveUnifiedAgentStatuses({
      actors,
      tasks,
      currentActor: "human:patryk",
      nowMs: NOW_MS,
    });

    expect(
      statuses.map((s) => ({
        actorId: s.actorId,
        status: s.status,
        label: s.label,
        shortLabel: s.shortLabel,
        waitingOnYou: s.waitingOnYou,
      })),
    ).toEqual([
      {
        actorId: "agent:stale-bot",
        status: "stale",
        label: "Stale claim",
        shortLabel: "stale",
        waitingOnYou: true,
      },
      {
        actorId: "agent:waiting-you",
        status: "blocked",
        label: "Waiting on you",
        shortLabel: "waiting",
        waitingOnYou: true,
      },
      {
        actorId: "agent:blocked-other",
        status: "blocked",
        label: "Blocked",
        shortLabel: "blocked",
        waitingOnYou: false,
      },
      {
        actorId: "agent:worker-bot",
        status: "working",
        label: "Working",
        shortLabel: "working",
        waitingOnYou: false,
      },
      {
        actorId: "agent:idle-bot",
        status: "idle",
        label: "Idle",
        shortLabel: "idle",
        waitingOnYou: false,
      },
    ]);

    const waitingStatus = statuses.find((s) => s.actorId === "agent:waiting-you");
    expect(waitingStatus?.primaryBlocker).toEqual({
      id: "tasks/t-wait-blk",
      shortId: "t-wait-blk",
      title: "Approve Stripe webhook secret",
      assignee: "human:patryk",
    });

    const otherBlocked = statuses.find((s) => s.actorId === "agent:blocked-other");
    expect(otherBlocked?.primaryBlocker).toEqual({
      id: "tasks/t-dep-agent",
      shortId: "t-dep-agent",
      title: "Finish DB schema",
      assignee: "agent:worker-bot",
    });
  });

  it("produces identical statuses from coordination snapshot and actors+tasks fallback", () => {
    const actors: ActorSummary[] = [
      { id: "agent:kowal", kind: "agent", name: "kowal" },
      { id: "agent:probierz", kind: "agent", name: "probierz" },
      { id: "agent:herold", kind: "agent", name: "herold" },
    ];

    const tasks: TaskListItem[] = [
      makeTask({
        id: "tasks/t-blk1",
        title: "Confirm OAuth scopes",
        state: "open",
        created_by: "agent:kowal",
        assignee: "human:patryk",
        blocks: "tasks/t-work1",
      }),
      makeTask({
        id: "tasks/t-work1",
        title: "Implement OAuth callback",
        state: "blocked",
        assignee: "agent:kowal",
        lease_owner: "agent:kowal",
        lease_until: "2026-12-21T16:00:00.000Z",
      }),
      makeTask({
        id: "tasks/t-work2",
        title: "Run smoke suite",
        state: "claimed",
        assignee: "agent:probierz",
        lease_owner: "agent:probierz",
        lease_until: "2026-12-21T15:00:00.000Z",
      }),
    ];

    const coordination: AgentCoordinationResponse = {
      generated_at: NOW_ISO,
      stale_after_hours: 2,
      summary: {
        active_agents: 2,
        total_agents: 3,
        claimed_tasks: 2,
        waiting_chains: 1,
        stale_claims: 0,
      },
      agents: [
        {
          actor_id: "agent:kowal",
          display_name: "kowal",
          status: "blocked",
          last_activity_at: "2026-12-21T11:45:00.000Z",
          last_event_kind: "task.blocked",
          last_event_summary: null,
          claimed_tasks: [
            {
              id: "tasks/t-work1",
              short_id: "t-work1",
              title: "Implement OAuth callback",
              state: "blocked",
              priority: 1,
              lease_owner: "agent:kowal",
              lease_until: "2026-12-21T16:00:00.000Z",
              claimed_at: "2026-12-21T11:00:00.000Z",
              last_activity_at: "2026-12-21T11:45:00.000Z",
              inactivity_seconds: 900,
              is_stale: false,
              version: 2,
            },
          ],
          waiting_on_count: 1,
        },
        {
          actor_id: "agent:probierz",
          display_name: "probierz",
          status: "working",
          last_activity_at: "2026-12-21T11:55:00.000Z",
          last_event_kind: "task.claimed",
          last_event_summary: null,
          claimed_tasks: [
            {
              id: "tasks/t-work2",
              short_id: "t-work2",
              title: "Run smoke suite",
              state: "claimed",
              priority: 2,
              lease_owner: "agent:probierz",
              lease_until: "2026-12-21T15:00:00.000Z",
              claimed_at: "2026-12-21T11:30:00.000Z",
              last_activity_at: "2026-12-21T11:55:00.000Z",
              inactivity_seconds: 300,
              is_stale: false,
              version: 1,
            },
          ],
          waiting_on_count: 0,
        },
        {
          actor_id: "agent:herold",
          display_name: "herold",
          status: "idle",
          last_activity_at: null,
          last_event_kind: null,
          last_event_summary: null,
          claimed_tasks: [],
          waiting_on_count: 0,
        },
      ],
      stale_claims: [],
      waiting_chains: [
        {
          chain_id: "chain-1",
          root_blocker_id: "tasks/t-blk1",
          root_owner: "human:patryk",
          root_owner_kind: "human",
          total_blocked_tasks: 1,
          oldest_wait_seconds: 900,
          has_cycle: false,
          nodes: [
            {
              id: "tasks/t-blk1",
              short_id: "t-blk1",
              title: "Confirm OAuth scopes",
              state: "open",
              owner: "human:patryk",
              owner_kind: "human",
              relation: "root_blocker",
              blocked_by: [],
              waiting_since: "2026-12-21T11:45:00.000Z",
              priority: 1,
            },
            {
              id: "tasks/t-work1",
              short_id: "t-work1",
              title: "Implement OAuth callback",
              state: "blocked",
              owner: "agent:kowal",
              owner_kind: "agent",
              relation: "blocks",
              blocked_by: ["tasks/t-blk1"],
              waiting_since: "2026-12-21T11:45:00.000Z",
              priority: 1,
            },
          ],
        },
      ],
    };

    const fromCoord = deriveUnifiedAgentStatuses({
      coordination,
      currentActor: "human:patryk",
      nowMs: NOW_MS,
    });
    const fromFallback = deriveUnifiedAgentStatuses({
      coordination: null,
      actors,
      tasks,
      currentActor: "human:patryk",
      nowMs: NOW_MS,
    });

    expect(fromCoord).toEqual(fromFallback);
    expect(fromCoord[0]).toMatchObject({
      actorId: "agent:kowal",
      status: "blocked",
      label: "Waiting on you",
      shortLabel: "waiting",
      waitingOnYou: true,
      primaryBlocker: {
        id: "tasks/t-blk1",
        shortId: "t-blk1",
        title: "Confirm OAuth scopes",
        assignee: "human:patryk",
      },
    });
  });

  it("treats any human:* blocker as Waiting on you in local mode (human:local)", () => {
    const statuses = deriveUnifiedAgentStatuses({
      actors: [{ id: "agent:coder", kind: "agent", name: "coder" }],
      tasks: [
        makeTask({
          id: "tasks/t-h1",
          title: "Review pricing page",
          created_by: "agent:coder",
          assignee: "human:owner",
          state: "open",
        }),
      ],
      currentActor: "human:local",
      nowMs: NOW_MS,
    });

    expect(statuses[0]).toMatchObject({
      actorId: "agent:coder",
      status: "blocked",
      label: "Waiting on you",
      shortLabel: "waiting",
      waitingOnYou: true,
    });
  });
});
