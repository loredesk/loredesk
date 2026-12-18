import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { isFinished } from "./state.js";
import { sameTaskTime } from "./time.js";
import { loadDeskTimezone } from "./timezone.js";
import type { TaskState, TaskStateName } from "./types.js";

/** `desk_settings` key prefix for emitted `task.remind` markers (`task_time:remind:<task_id>`). */
export const TASK_REMIND_SETTING_PREFIX = "task_time:remind:";
/** `desk_settings` key prefix for emitted `task.due` markers (`task_time:due:<task_id>`). */
export const TASK_DUE_SETTING_PREFIX = "task_time:due:";

export interface PreviousTaskTimeFields {
  state: TaskStateName;
  due_at: string | null;
  remind_at: string | null;
}

export interface TaskTimeMarkerRow {
  key: string;
  value: string;
}

export function taskRemindMarkerKey(taskId: string): string {
  return `${TASK_REMIND_SETTING_PREFIX}${taskId}`;
}

export function taskDueMarkerKey(taskId: string): string {
  return `${TASK_DUE_SETTING_PREFIX}${taskId}`;
}

/** Loads all `task_time:*` markers from `desk_settings` using a portable primary-key range scan. */
export async function loadTaskTimeMarkers(tx: Storage): Promise<TaskTimeMarkerRow[]> {
  // ASCII ';' (59) immediately follows ':' (58), avoiding LIKE '_' wildcard ambiguity.
  return tx.all<TaskTimeMarkerRow>(
    `SELECT key, value FROM desk_settings
     WHERE key >= 'task_time:' AND key < 'task_time;'`,
  );
}

/** Persists a `task_time:*` marker in `desk_settings` using portable SQL. */
export async function upsertTaskTimeMarker(
  tx: Storage,
  key: string,
  value: string,
  now: string,
): Promise<void> {
  await tx.run(
    `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT ${onConflictTarget(tx.dialect, "key")} DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, now],
  );
}

/** Deletes the `task_time:remind:<id>` marker for one task. */
export async function clearTaskRemindMarker(tx: Storage, taskId: string): Promise<void> {
  await tx.run("DELETE FROM desk_settings WHERE key = ?", [taskRemindMarkerKey(taskId)]);
}

/** Deletes the `task_time:due:<id>` marker for one task. */
export async function clearTaskDueMarker(tx: Storage, taskId: string): Promise<void> {
  await tx.run("DELETE FROM desk_settings WHERE key = ?", [taskDueMarkerKey(taskId)]);
}

/** Deletes both `task_time:remind:<id>` and `task_time:due:<id>` markers for one task. */
export async function clearTaskTimeMarkers(tx: Storage, taskId: string): Promise<void> {
  await tx.run("DELETE FROM desk_settings WHERE key IN (?, ?)", [
    taskRemindMarkerKey(taskId),
    taskDueMarkerKey(taskId),
  ]);
}

/**
 * Maintains `task_time:*` markers inside the same `ChangeService` transaction as any task write
 * (`task_update`, parent `maybeAutoComplete`, `revert`, `import`, or tombstone deletion):
 * - Deletes both markers when a task is removed or enters a finished state (`done` / `cancelled`).
 * - Deletes the remind marker when `remind_at` changes its parsed instant (fallback to string
 *   equality when unparsable or null, including clearing or revert).
 * - Deletes the due marker when `due` changes its parsed instant (fallback to string equality
 *   when unparsable or null, including clearing or revert).
 */
export async function syncTaskTimeMarkers(
  tx: Storage,
  taskId: string,
  previous: PreviousTaskTimeFields | undefined,
  next: TaskState | undefined,
  timeZone?: string,
): Promise<void> {
  if (next === undefined || isFinished(next.state)) {
    await clearTaskTimeMarkers(tx, taskId);
    return;
  }
  if (previous === undefined) return;
  const nextRemind = next.remind_at ?? null;
  const nextDue = next.due ?? null;
  const rawRemindChanged = previous.remind_at !== nextRemind;
  const rawDueChanged = previous.due_at !== nextDue;
  if (!rawRemindChanged && !rawDueChanged) return;

  const effectiveTimeZone = timeZone !== undefined ? timeZone : await loadDeskTimezone(tx);
  const remindChanged =
    rawRemindChanged && !sameTaskTime(previous.remind_at, nextRemind, effectiveTimeZone);
  const dueChanged = rawDueChanged && !sameTaskTime(previous.due_at, nextDue, effectiveTimeZone);
  if (remindChanged && dueChanged) {
    await clearTaskTimeMarkers(tx, taskId);
  } else if (remindChanged) {
    await clearTaskRemindMarker(tx, taskId);
  } else if (dueChanged) {
    await clearTaskDueMarker(tx, taskId);
  }
}

/**
 * Deletes stale `task_time:remind:*` and `task_time:due:*` markers whose task is missing/finished
 * or whose stored value no longer matches the task's current `remind_at` / `due_at` (by parsed
 * instant in `timeZone` when configured, falling back to string equality).
 * Returns a map containing only live markers matching current stored values.
 */
export async function pruneStaleTaskTimeMarkers(
  tx: Storage,
  markerRows: readonly TaskTimeMarkerRow[],
  activeValues: ReadonlyMap<string, string>,
  timeZone?: string,
): Promise<Map<string, string>> {
  const live = new Map<string, string>();
  const staleKeys: string[] = [];
  for (const row of markerRows) {
    const isManaged =
      row.key.startsWith(TASK_REMIND_SETTING_PREFIX) || row.key.startsWith(TASK_DUE_SETTING_PREFIX);
    if (!isManaged) continue;
    const expected = activeValues.get(row.key);
    if (expected !== undefined && sameTaskTime(expected, row.value, timeZone)) {
      live.set(row.key, row.value);
    } else {
      staleKeys.push(row.key);
    }
  }
  for (const key of staleKeys) {
    await tx.run("DELETE FROM desk_settings WHERE key = ?", [key]);
  }
  return live;
}
