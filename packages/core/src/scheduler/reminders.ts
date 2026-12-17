import type { ChangeScope } from "../concepts/change-service.js";
import type { Storage } from "../storage/types.js";
import { parseTaskTime } from "../tasks/time.js";

/** `desk_settings` key prefix for emitted `task.remind` markers (`task_time:remind:<task_id>`). */
export const TASK_REMIND_SETTING_PREFIX = "task_time:remind:";
/** `desk_settings` key prefix for emitted `task.due` markers (`task_time:due:<task_id>`). */
export const TASK_DUE_SETTING_PREFIX = "task_time:due:";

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

async function upsertMarker(tx: Storage, key: string, value: string, now: string): Promise<void> {
  await tx.run(
    `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, now],
  );
}

/**
 * Evaluates unfinished tasks with parsable `remind_at` / `due_at` values inside a `ChangeService`
 * transaction scope, emitting `task.remind` and `task.due` once per `(task, value)` using durable
 * markers in `desk_settings`.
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
  if (rows.length === 0) {
    return { remindersEmitted: 0, dueEmittedTasks: 0 };
  }

  // Range scan on primary key: ASCII ';' (59) immediately follows ':' (58), avoiding LIKE '_' wildcard issues.
  const markerRows = await scope.tx.all<{ key: string; value: string }>(
    `SELECT key, value FROM desk_settings
     WHERE key >= 'task_time:' AND key < 'task_time;'`,
  );
  const markers = new Map<string, string>();
  for (const row of markerRows) {
    markers.set(row.key, row.value);
  }

  let remindersEmitted = 0;
  let dueEmittedTasks = 0;

  for (const row of rows) {
    if (row.remind_at !== null) {
      const remindMs = parseTaskTime(row.remind_at);
      if (remindMs !== undefined && remindMs <= nowMs) {
        const key = `${TASK_REMIND_SETTING_PREFIX}${row.concept_id}`;
        if (markers.get(key) !== row.remind_at) {
          const payload: Record<string, unknown> = {
            title: row.title,
            remind_at: row.remind_at,
          };
          if (row.assignee !== null) payload.assignee = row.assignee;
          await scope.event("task.remind", row.concept_id, payload);
          await upsertMarker(scope.tx, key, row.remind_at, scope.now);
          markers.set(key, row.remind_at);
          remindersEmitted++;
        }
      }
    }

    if (row.due_at !== null) {
      const dueMs = parseTaskTime(row.due_at);
      if (dueMs !== undefined && dueMs <= nowMs) {
        const key = `${TASK_DUE_SETTING_PREFIX}${row.concept_id}`;
        if (markers.get(key) !== row.due_at) {
          const payload: Record<string, unknown> = {
            title: row.title,
            due: row.due_at,
          };
          if (row.assignee !== null) payload.assignee = row.assignee;
          await scope.event("task.due", row.concept_id, payload);
          await upsertMarker(scope.tx, key, row.due_at, scope.now);
          markers.set(key, row.due_at);
          dueEmittedTasks++;
        }
      }
    }
  }

  return { remindersEmitted, dueEmittedTasks };
}
