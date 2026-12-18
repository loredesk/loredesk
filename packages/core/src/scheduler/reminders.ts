import type { ChangeScope } from "../concepts/change-service.js";
import {
  loadTaskTimeMarkers,
  pruneStaleTaskTimeMarkers,
  TASK_DUE_SETTING_PREFIX,
  TASK_REMIND_SETTING_PREFIX,
  taskDueMarkerKey,
  taskRemindMarkerKey,
  upsertTaskTimeMarker,
} from "../tasks/reminder-markers.js";
import { parseTaskTime, sameTaskTime } from "../tasks/time.js";
import { loadDeskTimezone } from "../tasks/timezone.js";

export { TASK_DUE_SETTING_PREFIX, TASK_REMIND_SETTING_PREFIX };

export interface TaskReminderTickResult {
  remindersEmitted: number;
  dueEmittedTasks: number;
}

interface CandidateTaskRow {
  concept_id: string;
  title: string | null;
  assignee: string | null;
  due_at: string | null;
  remind_at: string | null;
}

/**
 * Evaluates unfinished tasks with parsable `remind_at` / `due_at` values inside a `ChangeService`
 * transaction scope, emitting `task.remind` and `task.due` once per `(task, instant)` using durable
 * markers in `desk_settings`, and pruning stale markers for finished, missing, or changed tasks.
 */
export async function processTaskRemindersInScope(
  scope: ChangeScope,
): Promise<TaskReminderTickResult> {
  const nowMs = Date.parse(scope.now);
  if (!Number.isFinite(nowMs)) {
    return { remindersEmitted: 0, dueEmittedTasks: 0 };
  }

  const rows = await scope.tx.all<CandidateTaskRow>(
    `SELECT t.concept_id, c.title, t.assignee, t.due_at, t.remind_at
     FROM tasks t
     JOIN concepts c ON c.id = t.concept_id
     WHERE t.state NOT IN ('done', 'cancelled')
       AND (t.remind_at IS NOT NULL OR t.due_at IS NOT NULL)
     ORDER BY t.concept_id ASC`,
  );

  const markerRows = await loadTaskTimeMarkers(scope.tx);
  if (rows.length === 0 && markerRows.length === 0) {
    return { remindersEmitted: 0, dueEmittedTasks: 0 };
  }

  const activeValues = new Map<string, string>();
  for (const row of rows) {
    if (row.remind_at !== null) {
      activeValues.set(taskRemindMarkerKey(row.concept_id), row.remind_at);
    }
    if (row.due_at !== null) {
      activeValues.set(taskDueMarkerKey(row.concept_id), row.due_at);
    }
  }

  const timeZone = await loadDeskTimezone(scope.tx);
  const markers = await pruneStaleTaskTimeMarkers(scope.tx, markerRows, activeValues, timeZone);
  if (rows.length === 0) {
    return { remindersEmitted: 0, dueEmittedTasks: 0 };
  }

  let remindersEmitted = 0;
  let dueEmittedTasks = 0;

  for (const row of rows) {
    if (row.remind_at !== null) {
      const remindMs = parseTaskTime(row.remind_at, timeZone);
      if (remindMs !== undefined && remindMs <= nowMs) {
        const key = taskRemindMarkerKey(row.concept_id);
        if (!sameTaskTime(markers.get(key), row.remind_at, timeZone)) {
          const payload: Record<string, unknown> = {
            title: row.title,
            remind_at: row.remind_at,
          };
          if (row.assignee !== null) payload.assignee = row.assignee;
          await scope.event("task.remind", row.concept_id, payload);
          await upsertTaskTimeMarker(scope.tx, key, row.remind_at, scope.now);
          markers.set(key, row.remind_at);
          remindersEmitted++;
        }
      }
    }

    if (row.due_at !== null) {
      const dueMs = parseTaskTime(row.due_at, timeZone);
      if (dueMs !== undefined && dueMs <= nowMs) {
        const key = taskDueMarkerKey(row.concept_id);
        if (!sameTaskTime(markers.get(key), row.due_at, timeZone)) {
          const payload: Record<string, unknown> = {
            title: row.title,
            due: row.due_at,
          };
          if (row.assignee !== null) payload.assignee = row.assignee;
          await scope.event("task.due", row.concept_id, payload);
          await upsertTaskTimeMarker(scope.tx, key, row.due_at, scope.now);
          markers.set(key, row.due_at);
          dueEmittedTasks++;
        }
      }
    }
  }

  return { remindersEmitted, dueEmittedTasks };
}
