import { describe, expect, it } from "vitest";
import {
  isTaskActivelyBlocking,
  resolveBlockingCallout,
  resolveInboxCardActions,
  resolveProposedClosurePermissions,
  resolveTaskDetailPanels,
} from "./index.js";
import type { TaskListItem } from "./lib/types.js";

type TaskOverrides = {
  [K in keyof TaskListItem]?: TaskListItem[K] | undefined;
};

function makeTask(overrides: TaskOverrides = {}): TaskListItem {
  const base: TaskListItem = {
    id: "tasks/t-q001",
    title: "Approve 15% discount for ACME",
    body: "Please confirm whether to approve the 15% renewal discount.",
    state: "open",
    kind: "task",
    assignee: "human:owner",
    created_by: "agent:coder",
    depends_on: [],
    priority: 1,
    ready: true,
    updated_at: "2027-01-02T10:00:00.000Z",
  };
  const merged = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged as unknown as TaskListItem;
}

describe("resolveBlockingCallout & isTaskActivelyBlocking", () => {
  it("returns null when the task has no blocks field", () => {
    expect(
      resolveBlockingCallout({
        task: makeTask({ blocks: undefined }),
        viewerActor: "human:owner",
      }),
    ).toBeNull();
    expect(isTaskActivelyBlocking(makeTask({ blocks: undefined }))).toBe(false);
  });

  it("shows the active blocking callout ONLY when the question is active AND the dependent task is blocked", () => {
    const depBlocked = {
      id: "tasks/t-agent1",
      title: "Implement EU invoice export",
      state: "blocked" as const,
    };

    for (const state of ["open", "claimed", "blocked"] as const) {
      const result = resolveBlockingCallout({
        task: makeTask({ state, blocks: depBlocked.id }),
        dependentTask: depBlocked,
        viewerActor: "human:owner",
      });
      expect(result).toEqual({
        variant: "blocking",
        targetId: depBlocked.id,
        targetShortId: "t-agent1",
        targetLabel: "“Implement EU invoice export”",
        waitingActor: "agent:coder",
        message: "is waiting. Its task “Implement EU invoice export” is blocked until you answer.",
        fullText:
          "agent:coder is waiting. Its task “Implement EU invoice export” is blocked until you answer.",
      });
      expect(
        isTaskActivelyBlocking(makeTask({ state, blocks: depBlocked.id }), depBlocked, {
          requireKnownBlocked: true,
        }),
      ).toBe(true);
    }
  });

  it("adapts the waiting callout phrase when viewed by another actor, in read-only mode, or unassigned", () => {
    const depBlocked = {
      id: "tasks/t-agent1",
      title: "Deploy billing service",
      state: "blocked" as const,
    };

    const otherViewer = resolveBlockingCallout({
      task: makeTask({ state: "open", assignee: "human:cto", blocks: depBlocked.id }),
      dependentTask: depBlocked,
      viewerActor: "human:bob",
    });
    expect(otherViewer?.variant).toBe("blocking");
    expect(otherViewer?.fullText).toBe(
      "agent:coder is waiting. Its task “Deploy billing service” is blocked until human:cto answers.",
    );

    const readOnlyViewer = resolveBlockingCallout({
      task: makeTask({ state: "open", assignee: "human:cto", blocks: depBlocked.id }),
      dependentTask: depBlocked,
      viewerActor: "human:cto",
      readOnly: true,
    });
    expect(readOnlyViewer?.variant).toBe("blocking");
    expect(readOnlyViewer?.fullText).toBe(
      "agent:coder is waiting. Its task “Deploy billing service” is blocked until human:cto answers.",
    );

    const unassigned = resolveBlockingCallout({
      task: makeTask({ state: "open", assignee: undefined, blocks: depBlocked.id }),
      dependentTask: depBlocked,
      viewerActor: "human:cto",
    });
    expect(unassigned?.variant).toBe("blocking");
    expect(unassigned?.fullText).toBe(
      "agent:coder is waiting. Its task “Deploy billing service” is blocked until answered.",
    );
  });

  it("replaces the blocking callout with a neutral past-tense link after the question is done or cancelled and the dependent is unblocked", () => {
    for (const qState of ["done", "cancelled"] as const) {
      for (const depState of ["open", "claimed", "done", "cancelled"] as const) {
        const res = resolveBlockingCallout({
          task: makeTask({ state: qState, blocks: "tasks/t-agent1" }),
          dependentTask: {
            id: "tasks/t-agent1",
            title: "Implement EU invoice export",
            state: depState,
          },
          viewerActor: "human:owner",
        });
        expect(res?.variant).toBe("related");
        expect(res?.waitingActor).toBeUndefined();
        expect(res?.fullText).toBe(
          `Previously blocked “Implement EU invoice export” — now ${depState}.`,
        );
        expect(res?.fullText).not.toContain("until you answer");
        expect(
          isTaskActivelyBlocking(makeTask({ state: qState, blocks: "tasks/t-agent1" }), {
            state: depState,
          }),
        ).toBe(false);
      }
    }
  });

  it("handles multiple blockers accurately when one question is answered/cancelled while the dependent task remains blocked on another", () => {
    for (const qState of ["done", "cancelled"] as const) {
      const res = resolveBlockingCallout({
        task: makeTask({ state: qState, blocks: "tasks/t-agent1" }),
        dependentTask: {
          id: "tasks/t-agent1",
          title: "Implement EU invoice export",
          state: "blocked",
        },
        viewerActor: "human:owner",
      });
      expect(res?.variant).toBe("related");
      expect(res?.waitingActor).toBeUndefined();
      expect(res?.fullText).toBe(
        "Previously blocked “Implement EU invoice export” — still blocked on another task.",
      );
      expect(res?.fullText).not.toContain("until you answer");
      expect(
        isTaskActivelyBlocking(makeTask({ state: qState, blocks: "tasks/t-agent1" }), {
          state: "blocked",
        }),
      ).toBe(false);
    }
  });

  it("never claims a task is blocked when the question is active but the dependent task is not blocked or not yet loaded", () => {
    for (const depState of ["open", "claimed", "done", "cancelled"] as const) {
      const res = resolveBlockingCallout({
        task: makeTask({ state: "open", blocks: "tasks/t-agent1" }),
        dependentTask: {
          id: "tasks/t-agent1",
          title: "Implement EU invoice export",
          state: depState,
        },
        viewerActor: "human:owner",
      });
      expect(res?.variant).toBe("related");
      expect(res?.fullText).toBe(`Related task “Implement EU invoice export” is ${depState}.`);
      expect(res?.fullText).not.toContain("blocked");
      expect(
        isTaskActivelyBlocking(makeTask({ state: "open", blocks: "tasks/t-agent1" }), {
          state: depState,
        }),
      ).toBe(false);
    }

    const unknownDepActive = resolveBlockingCallout({
      task: makeTask({ state: "open", blocks: "tasks/t-agent1" }),
      dependentTask: undefined,
      viewerActor: "human:owner",
    });
    expect(unknownDepActive?.variant).toBe("related");
    expect(unknownDepActive?.fullText).toBe("Related task tasks/t-agent1.");
    expect(unknownDepActive?.fullText).not.toContain("blocked");
    expect(
      isTaskActivelyBlocking(makeTask({ state: "open", blocks: "tasks/t-agent1" }), undefined, {
        requireKnownBlocked: true,
      }),
    ).toBe(false);

    const unknownDepDone = resolveBlockingCallout({
      task: makeTask({ state: "done", blocks: "tasks/t-agent1" }),
      dependentTask: null,
      viewerActor: "human:owner",
    });
    expect(unknownDepDone?.variant).toBe("related");
    expect(unknownDepDone?.fullText).toBe("Previously blocked tasks/t-agent1.");
  });
});

describe("resolveTaskDetailPanels", () => {
  it("shows the decision panel with Approve / Decline for a pending approval assigned to the current human", () => {
    const openApproval = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "task",
        title: "Approve 15% discount for ACME",
        assignee: "human:owner",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(openApproval.showDecisionCard).toBe(true);
    expect(openApproval.decisionMode).toBe("decision");
    expect(openApproval.decisionOptions).toEqual(["Approve", "Decline"]);
    expect(openApproval.showOtherActions).toBe(false);
    expect(openApproval.canClaim).toBe(true);
    expect(openApproval.canReassign).toBe(true);
    expect(openApproval.canCompleteOrCancel).toBe(true);

    const claimedApproval = resolveTaskDetailPanels({
      task: makeTask({
        state: "claimed",
        kind: "approval",
        title: "Budget sign-off",
        assignee: "human:owner",
        lease_owner: "human:owner",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(claimedApproval.showDecisionCard).toBe(true);
    expect(claimedApproval.decisionMode).toBe("decision");
    expect(claimedApproval.decisionOptions).toEqual(["Approve", "Decline"]);
    expect(claimedApproval.canClaim).toBe(false);
    expect(claimedApproval.canRelease).toBe(true);
    expect(claimedApproval.showOtherActions).toBe(false);
  });

  it("uses explicit custom options from extra.options/choices/decisions when present", () => {
    const custom = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "task",
        title: "EU invoice currency",
        assignee: "human:cto",
        blocks: "tasks/t-agent1",
      }),
      viewerActor: "human:cto",
      readOnly: false,
      explicitOptions: ["EUR", "USD", "Local currency"],
    });
    expect(custom.showDecisionCard).toBe(true);
    expect(custom.decisionMode).toBe("decision");
    expect(custom.decisionOptions).toEqual(["EUR", "USD", "Local currency"]);
    expect(custom.showOtherActions).toBe(false);
  });

  it("renders a free-form answer card (without Approve / Decline) for non-approval human questions assigned to the viewer", () => {
    const question = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "task",
        title: "Which currency should EU invoices default to?",
        assignee: "human:cto",
        blocks: "tasks/t-agent1",
      }),
      viewerActor: "human:cto",
      readOnly: false,
    });
    expect(question.showDecisionCard).toBe(true);
    expect(question.decisionMode).toBe("answer");
    expect(question.decisionOptions).toEqual([]);
    expect(question.showOtherActions).toBe(false);
  });

  it("NEVER shows the decision panel on an agent's task in open, claimed, blocked, done, or cancelled state", () => {
    for (const state of ["open", "claimed", "blocked", "done", "cancelled"] as const) {
      const panels = resolveTaskDetailPanels({
        task: makeTask({
          state,
          kind: "task",
          title: "Approve and ship EU invoice export",
          assignee: "agent:coder",
          ...(state === "claimed" ? { lease_owner: "agent:coder" } : {}),
        }),
        viewerActor: "human:cto",
        readOnly: false,
        explicitOptions: ["Approve", "Decline"],
      });
      expect(panels.showDecisionCard).toBe(false);
      expect(panels.decisionMode).toBe("none");
      expect(panels.decisionOptions).toEqual([]);
      expect(panels.isAssignedToOther).toBe(true);
      expect(panels.canClaim).toBe(false);
      expect(panels.canReassign).toBe(false);
      expect(panels.canCompleteOrCancel).toBe(false);
      expect(panels.showOtherActions).toBe(false);
    }
  });

  it("hides the decision panel and other actions on already done or cancelled human approvals", () => {
    for (const state of ["done", "cancelled"] as const) {
      const panels = resolveTaskDetailPanels({
        task: makeTask({
          state,
          kind: "approval",
          title: "Approve 15% discount for ACME",
          assignee: "human:owner",
          result: state === "done" ? "Approve" : undefined,
        }),
        viewerActor: "human:owner",
        readOnly: false,
      });
      expect(panels.isFinished).toBe(true);
      expect(panels.showDecisionCard).toBe(false);
      expect(panels.decisionMode).toBe("none");
      expect(panels.decisionOptions).toEqual([]);
      expect(panels.showOtherActions).toBe(false);
    }
  });

  it("hides the decision panel when the task is assigned to another human or claimed by another actor", () => {
    const otherHuman = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "approval",
        title: "Approve vendor contract",
        assignee: "human:alice",
      }),
      viewerActor: "human:bob",
      readOnly: false,
    });
    expect(otherHuman.showDecisionCard).toBe(false);
    expect(otherHuman.isAssignedToOther).toBe(true);
    expect(otherHuman.showOtherActions).toBe(false);

    const claimedByOther = resolveTaskDetailPanels({
      task: makeTask({
        state: "claimed",
        kind: "approval",
        title: "Approve vendor contract",
        assignee: "human:owner",
        lease_owner: "human:alice",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(claimedByOther.showDecisionCard).toBe(false);
    expect(claimedByOther.isClaimedByOther).toBe(true);
    expect(claimedByOther.canReassign).toBe(false);
    expect(claimedByOther.canCompleteOrCancel).toBe(false);
    expect(claimedByOther.showOtherActions).toBe(false);
  });

  it("handles unassigned tasks narrowly: hides decision card on generic open tasks, shows completion card when claimed by viewer or when explicit approval/options/blocking", () => {
    const genericUnassignedOpen = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "task",
        title: "Audit billing retries",
        assignee: undefined,
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(genericUnassignedOpen.showDecisionCard).toBe(false);
    expect(genericUnassignedOpen.decisionMode).toBe("none");
    expect(genericUnassignedOpen.showOtherActions).toBe(true);
    expect(genericUnassignedOpen.canClaim).toBe(true);
    expect(genericUnassignedOpen.canReassign).toBe(true);
    expect(genericUnassignedOpen.canCompleteOrCancel).toBe(true);

    // Once claimed by the current human, the generic unassigned task shows the answer completion panel
    const unassignedClaimedByViewer = resolveTaskDetailPanels({
      task: makeTask({
        state: "claimed",
        kind: "task",
        title: "Audit billing retries",
        assignee: undefined,
        lease_owner: "human:owner",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(unassignedClaimedByViewer.showDecisionCard).toBe(true);
    expect(unassignedClaimedByViewer.decisionMode).toBe("answer");
    expect(unassignedClaimedByViewer.decisionOptions).toEqual([]);
    expect(unassignedClaimedByViewer.showOtherActions).toBe(false);
    expect(unassignedClaimedByViewer.canRelease).toBe(true);
    expect(unassignedClaimedByViewer.canReassign).toBe(true);

    // Unassigned explicit approval, explicit options, or blocking question can be answered directly
    const unassignedApproval = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "approval",
        title: "Budget sign-off",
        assignee: undefined,
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(unassignedApproval.showDecisionCard).toBe(true);
    expect(unassignedApproval.decisionMode).toBe("decision");
    expect(unassignedApproval.decisionOptions).toEqual(["Approve", "Decline"]);
    expect(unassignedApproval.showOtherActions).toBe(false);

    const unassignedExplicitOptions = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "task",
        title: "Select default region",
        assignee: undefined,
      }),
      viewerActor: "human:owner",
      readOnly: false,
      explicitOptions: ["EU", "US"],
    });
    expect(unassignedExplicitOptions.showDecisionCard).toBe(true);
    expect(unassignedExplicitOptions.decisionMode).toBe("decision");
    expect(unassignedExplicitOptions.decisionOptions).toEqual(["EU", "US"]);

    const unassignedBlockingQuestion = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "task",
        title: "Which currency should EU invoices use?",
        assignee: undefined,
        blocks: "tasks/t-agent1",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(unassignedBlockingQuestion.showDecisionCard).toBe(true);
    expect(unassignedBlockingQuestion.decisionMode).toBe("answer");
    expect(unassignedBlockingQuestion.decisionOptions).toEqual([]);

    // Unassigned task claimed by another actor (even if approval/blocking) hides the decision panel
    const unassignedClaimedByAgent = resolveTaskDetailPanels({
      task: makeTask({
        state: "claimed",
        kind: "approval",
        title: "Approve vendor contract",
        assignee: undefined,
        blocks: "tasks/t-agent1",
        lease_owner: "agent:coder",
      }),
      viewerActor: "human:owner",
      readOnly: false,
      explicitOptions: ["Approve", "Decline"],
    });
    expect(unassignedClaimedByAgent.showDecisionCard).toBe(false);
    expect(unassignedClaimedByAgent.showOtherActions).toBe(false);

    // Unassigned task viewed by an agent actor never gets the human decision panel
    const unassignedViewedByAgent = resolveTaskDetailPanels({
      task: makeTask({
        state: "claimed",
        kind: "approval",
        title: "Approve vendor contract",
        assignee: undefined,
        lease_owner: "agent:coder",
      }),
      viewerActor: "agent:coder",
      readOnly: false,
    });
    expect(unassignedViewedByAgent.showDecisionCard).toBe(false);
    expect(unassignedViewedByAgent.showOtherActions).toBe(true);
  });

  it("hides the decision panel and preserves management actions via task-other-actions for blocked, not-ready, pending-closure, and agent-viewer tasks", () => {
    const ownBlocked = resolveTaskDetailPanels({
      task: makeTask({
        state: "blocked",
        kind: "approval",
        assignee: "human:owner",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(ownBlocked.showDecisionCard).toBe(false);
    expect(ownBlocked.showOtherActions).toBe(true);
    expect(ownBlocked.canReassign).toBe(true);
    expect(ownBlocked.canCompleteOrCancel).toBe(true);

    const ownNotReady = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        ready: false,
        kind: "approval",
        assignee: "human:owner",
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(ownNotReady.showDecisionCard).toBe(false);
    expect(ownNotReady.showOtherActions).toBe(true);
    expect(ownNotReady.canClaim).toBe(false);
    expect(ownNotReady.canReassign).toBe(true);
    expect(ownNotReady.canCompleteOrCancel).toBe(true);

    const pendingClosure = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "approval",
        assignee: "human:owner",
        proposed_closure: {
          result: "Drafted final release notes",
          proposed_by: "agent:coder",
          proposed_at: "2027-01-02T09:50:00.000Z",
        },
      }),
      viewerActor: "human:owner",
      readOnly: false,
    });
    expect(pendingClosure.hasPendingClosure).toBe(true);
    expect(pendingClosure.showDecisionCard).toBe(false);
    expect(pendingClosure.canApproveClosure).toBe(true);
    expect(pendingClosure.canDismissClosure).toBe(true);
    expect(pendingClosure.showOtherActions).toBe(true);

    const agentOwnTask = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "approval",
        assignee: "agent:coder",
      }),
      viewerActor: "agent:coder",
      readOnly: false,
    });
    expect(agentOwnTask.showDecisionCard).toBe(false);
    expect(agentOwnTask.showOtherActions).toBe(true);
    expect(agentOwnTask.canClaim).toBe(true);
    expect(agentOwnTask.canReassign).toBe(true);
  });

  it("hides all interactive panels in read-only mode", () => {
    const panels = resolveTaskDetailPanels({
      task: makeTask({
        state: "open",
        kind: "approval",
        assignee: "human:owner",
        proposed_closure: {
          result: "Proposed",
          proposed_by: "agent:coder",
          proposed_at: "2027-01-02T09:50:00.000Z",
        },
      }),
      viewerActor: "human:owner",
      readOnly: true,
    });
    expect(panels.showDecisionCard).toBe(false);
    expect(panels.showOtherActions).toBe(false);
    expect(panels.canApproveClosure).toBe(false);
    expect(panels.canDismissClosure).toBe(false);
    expect(panels.canClaim).toBe(false);
    expect(panels.canReassign).toBe(false);
    expect(panels.canCompleteOrCancel).toBe(false);
  });
});

describe("resolveProposedClosurePermissions", () => {
  const proposal = {
    result: "Completed work",
    proposed_by: "agent:coder",
    proposed_at: "2027-01-02T09:50:00.000Z",
  };

  it("allows assigned human on open/claimed, only dismiss on blocked, and denies other human / agent / claimed-by-other / read-only", () => {
    expect(
      resolveProposedClosurePermissions({
        task: makeTask({ state: "open", assignee: "human:owner", proposed_closure: proposal }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toEqual({ canApprove: true, canDismiss: true });

    expect(
      resolveProposedClosurePermissions({
        task: makeTask({ state: "blocked", assignee: "human:owner", proposed_closure: proposal }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toEqual({ canApprove: false, canDismiss: true });

    expect(
      resolveProposedClosurePermissions({
        task: makeTask({ state: "open", assignee: "human:alice", proposed_closure: proposal }),
        viewerActor: "human:bob",
        readOnly: false,
      }),
    ).toEqual({ canApprove: false, canDismiss: false });

    expect(
      resolveProposedClosurePermissions({
        task: makeTask({ state: "open", assignee: "agent:coder", proposed_closure: proposal }),
        viewerActor: "agent:coder",
        readOnly: false,
      }),
    ).toEqual({ canApprove: false, canDismiss: false });

    expect(
      resolveProposedClosurePermissions({
        task: makeTask({
          state: "claimed",
          assignee: "human:owner",
          lease_owner: "human:alice",
          proposed_closure: proposal,
        }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toEqual({ canApprove: false, canDismiss: false });

    expect(
      resolveProposedClosurePermissions({
        task: makeTask({ state: "open", assignee: "human:owner", proposed_closure: proposal }),
        viewerActor: "human:owner",
        readOnly: true,
      }),
    ).toEqual({ canApprove: false, canDismiss: false });
  });
});

describe("resolveInboxCardActions", () => {
  it("enables 1-tap approval/answer/dismiss for actionable human tasks and disables for non-human, other-actor, claimed-by-other, blocked, not-ready, or read-only", () => {
    expect(
      resolveInboxCardActions({
        task: makeTask({ state: "open", title: "Approve discount", assignee: "human:owner" }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toMatchObject({
      isApproval: true,
      canApproveOrReject: true,
      canAnswer: true,
      canDismiss: true,
    });

    expect(
      resolveInboxCardActions({
        task: makeTask({ state: "open", title: "Which currency?", assignee: "human:owner" }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toMatchObject({
      isApproval: false,
      canApproveOrReject: false,
      canAnswer: true,
      canDismiss: true,
    });

    // Claimed by another actor cannot be approved, answered, or dismissed
    expect(
      resolveInboxCardActions({
        task: makeTask({
          state: "claimed",
          title: "Approve discount",
          assignee: "human:owner",
          lease_owner: "human:other",
        }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toMatchObject({
      isClaimedByOther: true,
      canApproveOrReject: false,
      canAnswer: false,
      canDismiss: false,
    });

    // Agent viewer cannot trigger human approval actions
    expect(
      resolveInboxCardActions({
        task: makeTask({ state: "open", title: "Approve discount", assignee: "agent:coder" }),
        viewerActor: "agent:coder",
        readOnly: false,
      }),
    ).toMatchObject({
      isHumanViewer: false,
      canApproveOrReject: false,
      canAnswer: false,
      canDismiss: false,
    });

    // Blocked human task can be dismissed, but not approved or answered yet
    expect(
      resolveInboxCardActions({
        task: makeTask({ state: "blocked", title: "Approve discount", assignee: "human:owner" }),
        viewerActor: "human:owner",
        readOnly: false,
      }),
    ).toMatchObject({
      canApproveOrReject: false,
      canAnswer: false,
      canDismiss: true,
    });

    // Read-only disables everything
    expect(
      resolveInboxCardActions({
        task: makeTask({ state: "open", title: "Approve discount", assignee: "human:owner" }),
        viewerActor: "human:owner",
        readOnly: true,
      }),
    ).toMatchObject({
      canApproveOrReject: false,
      canAnswer: false,
      canDismiss: false,
    });
  });
});
