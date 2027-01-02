import { shortTaskId } from "./format.js";
import { isApprovalTask } from "./mobile-inbox.js";
import type { TaskListItem, TaskStateName } from "./types.js";

export type BlockingCalloutVariant = "blocking" | "related";
export type TaskDecisionMode = "none" | "decision" | "answer";

export interface BlockingCalloutState {
  variant: BlockingCalloutVariant;
  targetId: string;
  targetShortId: string;
  targetLabel: string;
  /** Leading actor id (rendered in bold mono) when variant === "blocking". */
  waitingActor?: string;
  /** Callout body text (after waitingActor when waitingActor is set). */
  message: string;
  /** Full plain-text sentence for accessibility and testing. */
  fullText: string;
}

export interface ResolveBlockingCalloutInput {
  task: Pick<TaskListItem, "state" | "blocks" | "created_by" | "assignee">;
  dependentTask?: Pick<TaskListItem, "id" | "title" | "state"> | null | undefined;
  viewerActor?: string | undefined;
  readOnly?: boolean | undefined;
}

export interface ResolveTaskDetailPanelsInput {
  task: Pick<
    TaskListItem,
    | "state"
    | "kind"
    | "title"
    | "assignee"
    | "lease_owner"
    | "ready"
    | "proposed_closure"
    | "blocks"
    | "created_by"
  >;
  viewerActor?: string | undefined;
  readOnly: boolean;
  explicitOptions?: readonly string[] | undefined;
}

export interface TaskDetailPanelsState {
  isFinished: boolean;
  hasPendingClosure: boolean;
  isHumanViewer: boolean;
  isAssignedToViewer: boolean;
  isAssignedToOther: boolean;
  isClaimedByViewer: boolean;
  isClaimedByOther: boolean;
  canClaim: boolean;
  canRelease: boolean;
  canReassign: boolean;
  canCompleteOrCancel: boolean;
  /** Whether the primary decision / answer card (.decision-card) should render. */
  showDecisionCard: boolean;
  /**
   * "decision": render option radios (explicit options or Approve / Decline).
   * "answer": render free-form answer input without Approve / Decline radios.
   * "none": do not render the decision/answer card.
   */
  decisionMode: TaskDecisionMode;
  /** Radio option labels (populated only when decisionMode === "decision"). */
  decisionOptions: string[];
  /** Whether the viewer can approve or edit-and-approve a pending closure proposal. */
  canApproveClosure: boolean;
  /** Whether the viewer can dismiss a pending closure proposal. */
  canDismissClosure: boolean;
  /** Whether the secondary management actions disclosure (task-other-actions) should render. */
  showOtherActions: boolean;
}

export interface ResolveInboxCardActionsInput {
  task: Pick<TaskListItem, "state" | "kind" | "title" | "assignee" | "lease_owner" | "ready">;
  viewerActor?: string | undefined;
  readOnly: boolean;
  decisionOptions?: readonly string[] | undefined;
}

export interface InboxCardActionState {
  isHumanViewer: boolean;
  isAssignedToViewer: boolean;
  isClaimedByOther: boolean;
  isApproval: boolean;
  canApproveOrReject: boolean;
  canAnswer: boolean;
  canDismiss: boolean;
}

export interface ResolveProposedClosurePermissionsInput {
  task: Pick<TaskListItem, "state" | "assignee" | "lease_owner" | "proposed_closure">;
  viewerActor?: string | undefined;
  readOnly: boolean;
}

export interface ProposedClosurePermissions {
  canApprove: boolean;
  canDismiss: boolean;
}

export function isActiveTaskState(state: TaskStateName): boolean {
  return state === "open" || state === "claimed" || state === "blocked";
}

export function isFinishedTaskState(state: TaskStateName): boolean {
  return state === "done" || state === "cancelled";
}

/**
 * Returns true only when `task` is still active (`open` / `claimed` / `blocked`),
 * has `blocks`, and the dependent task is blocked (or unknown when `requireKnownBlocked` is false).
 */
export function isTaskActivelyBlocking(
  task: Pick<TaskListItem, "state" | "blocks">,
  dependentTask?: Pick<TaskListItem, "state"> | null,
  options: { requireKnownBlocked?: boolean } = {},
): boolean {
  if (!task.blocks) return false;
  if (!isActiveTaskState(task.state)) return false;
  if (dependentTask === undefined || dependentTask === null) {
    return !options.requireKnownBlocked;
  }
  return dependentTask.state === "blocked";
}

/**
 * Resolves the callout shown on a task that has `task.blocks`.
 *
 * Returns the active amber "blocking" variant ONLY when the task itself is still active
 * AND the dependent task is known to be `blocked`. In every other state (answered/done,
 * cancelled, dependent already open/claimed/done/cancelled, or dependent not yet known),
 * returns an accurate neutral/past-tense "related" link that never falsely claims the
 * dependent task is blocked until you answer.
 */
export function resolveBlockingCallout({
  task,
  dependentTask,
  viewerActor,
  readOnly = false,
}: ResolveBlockingCalloutInput): BlockingCalloutState | null {
  if (!task.blocks) return null;

  const targetId = task.blocks;
  const targetShortId = shortTaskId(targetId);
  const trimmedTitle = dependentTask?.title?.trim();
  const targetLabel = trimmedTitle ? `“${trimmedTitle}”` : targetId;
  const dependentState = dependentTask?.state;

  if (isActiveTaskState(task.state) && dependentState === "blocked") {
    let untilPhrase: string;
    if (!readOnly && viewerActor && task.assignee === viewerActor) {
      untilPhrase = "until you answer";
    } else if (task.assignee) {
      untilPhrase = `until ${task.assignee} answers`;
    } else {
      untilPhrase = "until answered";
    }
    const message = `is waiting. Its task ${targetLabel} is blocked ${untilPhrase}.`;
    return {
      variant: "blocking",
      targetId,
      targetShortId,
      targetLabel,
      waitingActor: task.created_by,
      message,
      fullText: `${task.created_by} ${message}`,
    };
  }

  if (isFinishedTaskState(task.state)) {
    let message: string;
    if (dependentState === "blocked") {
      message = `Previously blocked ${targetLabel} — still blocked on another task.`;
    } else if (dependentState !== undefined) {
      message = `Previously blocked ${targetLabel} — now ${dependentState}.`;
    } else {
      message = `Previously blocked ${targetLabel}.`;
    }
    return {
      variant: "related",
      targetId,
      targetShortId,
      targetLabel,
      message,
      fullText: message,
    };
  }

  // Active task whose dependent task is not blocked (or not yet loaded / inaccessible).
  const message =
    dependentState !== undefined
      ? `Related task ${targetLabel} is ${dependentState}.`
      : `Related task ${targetLabel}.`;
  return {
    variant: "related",
    targetId,
    targetShortId,
    targetLabel,
    message,
    fullText: message,
  };
}

/**
 * Resolves permissions for approving or dismissing a task's pending closure proposal.
 * Mirrors core TaskService rules: human:* only, assignee match (or unassigned),
 * and not leased by another actor. Approving additionally requires state !== "blocked".
 */
export function resolveProposedClosurePermissions({
  task,
  viewerActor,
  readOnly,
}: ResolveProposedClosurePermissionsInput): ProposedClosurePermissions {
  if (readOnly || isFinishedTaskState(task.state) || !task.proposed_closure) {
    return { canApprove: false, canDismiss: false };
  }
  if (viewerActor === undefined) {
    // When no viewerActor is passed (legacy isolated component usage), fall back to state only.
    return { canApprove: task.state !== "blocked", canDismiss: true };
  }
  const isHumanViewer = viewerActor.startsWith("human:");
  const isAssignedToOther = task.assignee !== undefined && task.assignee !== viewerActor;
  const isClaimedByOther =
    task.state === "claimed" && task.lease_owner !== undefined && task.lease_owner !== viewerActor;
  const canDismiss = isHumanViewer && !isAssignedToOther && !isClaimedByOther;
  const canApprove = canDismiss && task.state !== "blocked";
  return { canApprove, canDismiss };
}

/**
 * Resolves which interactive panels and management actions should render in the
 * task detail pane.
 *
 * The decision/answer card renders ONLY when:
 * - not read-only
 * - task is open or claimed and ready (not blocked, done, or cancelled)
 * - no pending closure proposal (handled by ProposedClosureBanner)
 * - viewer is a `human:*` actor and the task is not claimed by another actor
 * - either:
 *   - task is explicitly assigned to the viewer, OR
 *   - task is unassigned AND (claimed by the viewer, an approval, has explicit decision options, or blocks another task)
 *
 * Generic open unassigned tasks stay without the decision card so the human can
 * claim them first via `task-other-actions` (once claimed, the completion card appears).
 *
 * Approve / Decline options are only shown when the task has explicit options
 * (`extra.options` / `choices` / `decisions`) or classifies as an approval task;
 * free-form questions and claimed generic tasks render an answer-only card without Approve / Decline.
 *
 * Secondary management actions (Reassign, Claim, Release claim, Cancel task,
 * Reply without closing) move into `task-other-actions` whenever the decision
 * card is not shown and the viewer has at least one legitimate action.
 */
export function resolveTaskDetailPanels({
  task,
  viewerActor,
  readOnly,
  explicitOptions,
}: ResolveTaskDetailPanelsInput): TaskDetailPanelsState {
  const isFinished = isFinishedTaskState(task.state);
  const hasPendingClosure = !isFinished && Boolean(task.proposed_closure);
  const isHumanViewer = Boolean(viewerActor?.startsWith("human:"));
  const isAssignedToViewer = Boolean(viewerActor && task.assignee === viewerActor);
  const isAssignedToOther = task.assignee !== undefined && task.assignee !== viewerActor;
  const isUnassigned = task.assignee === undefined;
  const isClaimedByViewer =
    task.state === "claimed" && Boolean(viewerActor && task.lease_owner === viewerActor);
  const isClaimedByOther =
    task.state === "claimed" && task.lease_owner !== undefined && task.lease_owner !== viewerActor;

  const canClaim =
    !readOnly && !isFinished && task.state === "open" && task.ready && !isAssignedToOther;
  const canRelease = !readOnly && !isFinished && isClaimedByViewer;
  const canReassign = !readOnly && !isFinished && !isAssignedToOther && !isClaimedByOther;
  const canCompleteOrCancel = !readOnly && !isFinished && !isAssignedToOther && !isClaimedByOther;

  const normalizedExplicit = (explicitOptions ?? []).filter((opt) => opt.trim() !== "");
  const isApproval = isApprovalTask(task, normalizedExplicit) === "approval";
  const isUnassignedActionable =
    isUnassigned &&
    (isClaimedByViewer || normalizedExplicit.length > 0 || isApproval || Boolean(task.blocks));

  const isActionableState = (task.state === "open" || task.state === "claimed") && task.ready;
  const showDecisionCard =
    !readOnly &&
    !isFinished &&
    !hasPendingClosure &&
    isActionableState &&
    isHumanViewer &&
    (isAssignedToViewer || isUnassignedActionable) &&
    !isClaimedByOther;

  let decisionMode: TaskDecisionMode = "none";
  let decisionOptions: string[] = [];

  if (showDecisionCard) {
    if (normalizedExplicit.length > 0) {
      decisionMode = "decision";
      decisionOptions = [...normalizedExplicit];
    } else if (isApproval) {
      decisionMode = "decision";
      decisionOptions = ["Approve", "Decline"];
    } else {
      decisionMode = "answer";
      decisionOptions = [];
    }
  }

  const closurePerms = resolveProposedClosurePermissions({
    task,
    ...(viewerActor !== undefined ? { viewerActor } : {}),
    readOnly,
  });

  const hasManageableAction =
    (hasPendingClosure && closurePerms.canDismiss) ||
    canClaim ||
    canRelease ||
    canReassign ||
    canCompleteOrCancel;
  const showOtherActions = !readOnly && !isFinished && !showDecisionCard && hasManageableAction;

  return {
    isFinished,
    hasPendingClosure,
    isHumanViewer,
    isAssignedToViewer,
    isAssignedToOther,
    isClaimedByViewer,
    isClaimedByOther,
    canClaim,
    canRelease,
    canReassign,
    canCompleteOrCancel,
    showDecisionCard,
    decisionMode,
    decisionOptions,
    canApproveClosure: closurePerms.canApprove,
    canDismissClosure: closurePerms.canDismiss,
    showOtherActions,
  };
}

/**
 * Resolves action permissions for a Needs-you inbox card and its keyboard shortcuts (`a`/`r`/`x`).
 */
export function resolveInboxCardActions({
  task,
  viewerActor,
  readOnly,
  decisionOptions,
}: ResolveInboxCardActionsInput): InboxCardActionState {
  const isFinished = isFinishedTaskState(task.state);
  const isHumanViewer = Boolean(viewerActor?.startsWith("human:"));
  const isAssignedToViewer = Boolean(viewerActor && task.assignee === viewerActor);
  const isClaimedByOther =
    task.state === "claimed" && task.lease_owner !== undefined && task.lease_owner !== viewerActor;
  const isApproval = isApprovalTask(task, decisionOptions) === "approval";

  const canAct =
    !readOnly && !isFinished && isHumanViewer && isAssignedToViewer && !isClaimedByOther;
  const canCompleteNow = canAct && task.ready && task.state !== "blocked";

  return {
    isHumanViewer,
    isAssignedToViewer,
    isClaimedByOther,
    isApproval,
    canApproveOrReject: canCompleteNow && isApproval,
    canAnswer: canCompleteNow,
    canDismiss: canAct,
  };
}
