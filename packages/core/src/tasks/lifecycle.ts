import type { AclView } from "../acl/matcher.js";
import { effectiveConceptStateAccess } from "../acl/visibility.js";
import type { ChangeScope, ChangeService, CurrentConcept } from "../concepts/change-service.js";
import { leaseLive, loadTaskRow, type TaskRow } from "../concepts/structured.js";
import { LoredeskError } from "../errors.js";
import { canTransition, isFinished, transition } from "./state.js";
import type { TaskState, TaskStateName } from "./types.js";

export interface LoadedTask {
  current: CurrentConcept;
  task: TaskState;
  row: TaskRow;
  /** Stored state with an expired claim read as open. */
  effective: TaskStateName;
  /** Owner of a live lease, if any. */
  holder: string | undefined;
}

export async function loadTask(scope: ChangeScope, id: string): Promise<LoadedTask> {
  const current = await scope.load(id);
  const row = current?.state.task ? await loadTaskRow(scope.tx, id) : undefined;
  if (!current?.state.task || !row)
    throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
  const live = leaseLive(row, scope.now);
  const effective = row.state === "claimed" && !live ? transition("claimed", "expire") : row.state;
  return {
    current,
    task: current.state.task,
    row,
    effective,
    holder: live && row.lease_owner !== null ? row.lease_owner : undefined,
  };
}

export async function putTask(
  scope: ChangeScope,
  current: CurrentConcept,
  task: TaskState,
  lease: { owner: string; until: string } | null | undefined,
): Promise<number> {
  return scope.put(
    current.row.id,
    { ...current.state, task },
    lease === undefined ? {} : { lease },
  );
}

function canMutateCascadeTarget(
  acl: AclView | null | undefined,
  id: string,
  state: CurrentConcept["state"],
): boolean {
  if (acl === null || acl === undefined) return true;
  return effectiveConceptStateAccess(acl, id, state) === "write";
}

/** Cascades after a task is done or cancelled. */
export async function onTaskFinished(
  scope: ChangeScope,
  id: string,
  task: TaskState,
  acl?: AclView | null,
): Promise<string | undefined> {
  let unblocked: string | undefined;
  if (task.blocks !== undefined) {
    unblocked = await unblockWaiting(scope, task.blocks, id, acl);
  }
  if (task.parent !== undefined) {
    await maybeAutoComplete(scope, task.parent, acl);
  }
  return unblocked;
}

/** Auto-completes an open parent when it has children and all of them are finished. */
export async function maybeAutoComplete(
  scope: ChangeScope,
  parentId: string,
  acl?: AclView | null,
): Promise<{ completed: boolean; unblocked?: string }> {
  const parent = await loadTask(scope, parentId);
  if (!canMutateCascadeTarget(acl, parentId, parent.current.state)) {
    return { completed: false };
  }
  if (!canTransition(parent.effective, "auto_complete")) return { completed: false };
  const children = await scope.tx.all<{ state: TaskStateName }>(
    "SELECT state FROM tasks WHERE parent_id = ?",
    [parentId],
  );
  if (children.length === 0 || children.some((c) => !isFinished(c.state))) {
    return { completed: false };
  }
  const next: TaskState = {
    ...parent.task,
    state: transition(parent.effective, "auto_complete"),
  };
  delete next.proposed_closure;
  await putTask(scope, parent.current, next, null);
  await scope.event("task.done", parentId, { title: parent.current.row.title, auto: true });
  const unblocked = await onTaskFinished(scope, parentId, next, acl);
  return unblocked !== undefined ? { completed: true, unblocked } : { completed: true };
}

/**
 * Reopens a `done` parent and its chain of `done` ancestors back to `open` inside
 * the current transaction. Stops at the first ancestor that is not `done` (including
 * `cancelled`, which is strictly terminal), at any ancestor the caller cannot write
 * under ACL, and guards against cycles.
 */
export async function reopenDoneAncestors(
  scope: ChangeScope,
  startParentId: string,
  byId: string,
  acl?: AclView | null,
): Promise<string[]> {
  const reopened: string[] = [];
  const visited = new Set<string>([byId]);
  let currentId: string | undefined = startParentId;
  while (currentId !== undefined && !visited.has(currentId)) {
    visited.add(currentId);
    const parent = await loadTask(scope, currentId);
    if (!canMutateCascadeTarget(acl, currentId, parent.current.state)) break;
    if (!canTransition(parent.effective, "reopen")) break;
    const next: TaskState = {
      ...parent.task,
      state: transition(parent.effective, "reopen"),
    };
    delete next.result;
    delete next.proposed_closure;
    await putTask(scope, parent.current, next, null);
    await scope.event("task.reopened", currentId, {
      title: parent.current.row.title,
      auto: true,
      by: byId,
    });
    reopened.push(currentId);
    currentId = next.parent;
  }
  return reopened;
}

/** Returns a blocked task to open once every task blocking it is finished. */
export async function unblockWaiting(
  scope: ChangeScope,
  waitingId: string,
  byId: string,
  acl?: AclView | null,
): Promise<string | undefined> {
  const waiting = await scope.load(waitingId);
  const waitingTask = waiting?.state.task;
  if (!waiting || waitingTask?.state !== "blocked") return undefined;
  if (!canMutateCascadeTarget(acl, waitingId, waiting.state)) return undefined;
  const blockers = await scope.tx.all<{ state: TaskStateName }>(
    "SELECT state FROM tasks WHERE blocks = ?",
    [waitingId],
  );
  // A cancelled blocking task also releases the waiting task (see docs/spec.md).
  if (blockers.some((b) => !isFinished(b.state))) return undefined;
  await putTask(scope, waiting, { ...waitingTask, state: transition("blocked", "unblock") }, null);
  await scope.event("task.unblocked", waitingId, { title: waiting.row.title, by: byId });
  await maybeAutoComplete(scope, waitingId, acl);
  return waitingId;
}

/**
 * Turns claims whose lease ran out back into open tasks (`lease.expired`) and
 * auto-completes any newly-opened parents whose children are already all finished,
 * all inside one `ChangeService` transaction.
 */
export async function expireExpiredLeases(changes: ChangeService): Promise<string[]> {
  // Fast read-only check so read paths with no expired leases avoid opening a write transaction.
  const hasExpired = await changes.readOnly(async (db, now) => {
    const hit = await db.get<{ hit: number }>(
      `SELECT 1 AS hit FROM tasks
       WHERE state = 'claimed' AND (lease_until IS NULL OR lease_until <= ?)
       LIMIT 1`,
      [now],
    );
    return hit !== undefined;
  });
  if (!hasExpired) return [];

  return changes.transact(null, "task", "lease expired", async (scope) => {
    const rows = await scope.tx.all<{ concept_id: string; lease_owner: string | null }>(
      `SELECT concept_id, lease_owner FROM tasks
       WHERE state = 'claimed' AND (lease_until IS NULL OR lease_until <= ?)
       ORDER BY concept_id`,
      [scope.now],
    );
    if (rows.length === 0) return [];
    // Pass 1: expire every stale claim first so cascading auto-completions never race
    // with a later loop iteration resetting an already-completed ancestor back to open.
    for (const row of rows) {
      const loaded = await loadTask(scope, row.concept_id);
      await putTask(
        scope,
        loaded.current,
        { ...loaded.task, state: transition("claimed", "expire") },
        null,
      );
      await scope.event("lease.expired", row.concept_id, { owner: row.lease_owner });
    }
    // Pass 2: auto-complete any newly-opened parent whose children are already all finished.
    for (const row of rows) {
      await maybeAutoComplete(scope, row.concept_id);
    }
    return rows.map((r) => r.concept_id);
  });
}
