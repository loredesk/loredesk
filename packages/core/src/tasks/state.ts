import { LoredeskError } from "../errors.js";
import type { TaskStateName } from "./types.js";

export type TaskAction =
  | "claim"
  | "release"
  | "expire"
  | "block"
  | "unblock"
  | "done"
  | "done_human"
  | "done_on_behalf"
  | "auto_complete"
  | "reopen"
  | "cancel"
  | "handoff_reassign"
  | "handoff_release";

/**
 * The task state machine: the only place that decides which transitions exist.
 * Missing entries are invalid transitions.
 */
export const TASK_TRANSITIONS: Readonly<
  Record<TaskStateName, Readonly<Partial<Record<TaskAction, TaskStateName>>>>
> = {
  open: {
    claim: "claimed",
    block: "blocked",
    done_human: "done",
    done_on_behalf: "done",
    auto_complete: "done",
    cancel: "cancelled",
    handoff_reassign: "claimed",
    handoff_release: "open",
  },
  claimed: {
    claim: "claimed",
    release: "open",
    expire: "open",
    block: "blocked",
    done: "done",
    done_human: "done",
    done_on_behalf: "done",
    cancel: "cancelled",
    handoff_reassign: "claimed",
    handoff_release: "open",
  },
  blocked: {
    block: "blocked",
    unblock: "open",
    cancel: "cancelled",
    handoff_reassign: "claimed",
    handoff_release: "open",
  },
  done: {
    reopen: "open",
  },
  cancelled: {},
};

export function canTransition(from: TaskStateName, action: TaskAction): boolean {
  return TASK_TRANSITIONS[from][action] !== undefined;
}

/** Returns the next state or throws INVALID_TRANSITION. */
export function transition(from: TaskStateName, action: TaskAction): TaskStateName {
  const to = TASK_TRANSITIONS[from][action];
  if (to === undefined) {
    throw new LoredeskError("INVALID_TRANSITION", `Cannot ${action} a task that is ${from}`, {
      from,
      action,
    });
  }
  return to;
}

/** Done and cancelled tasks are finished: they satisfy dependencies and blockers. */
export function isFinished(state: TaskStateName): boolean {
  return state === "done" || state === "cancelled";
}
