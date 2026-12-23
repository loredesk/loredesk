import { type AclVisibility, canReadTask } from "../acl/index.js";
import { LoredeskError } from "../errors.js";
import { parseActorId } from "../ids.js";
import type { Storage } from "../storage/types.js";
import { syncTaskTimeMarkers } from "../tasks/reminder-markers.js";
import { extractCalendarDate } from "../tasks/schedule.js";
import { isFinished } from "../tasks/state.js";
import type {
  ProjectState,
  ProposedClosure,
  TaskFields,
  TaskRef,
  TaskRollup,
  TaskState,
  TaskStateName,
} from "../tasks/types.js";
import { decodeMeta } from "./revisions.js";

// The projects and tasks tables are projections of the versioned concept state
// (plus lease columns and the derived ready flag). Only ChangeService calls the
// writers in this file.

export interface TaskRow {
  concept_id: string;
  project_id: string | null;
  state: TaskStateName;
  assignee: string | null;
  created_by: string;
  kind: string;
  parent_id: string | null;
  blocks: string | null;
  priority: number;
  sort_order: number | null;
  start_date: string | null;
  due_at: string | null;
  remind_at: string | null;
  recur: string | null;
  refs: string;
  ready: number;
  lease_owner: string | null;
  lease_until: string | null;
  result: string | null;
}

interface ProjectRow {
  concept_id: string;
  state: ProjectState["state"];
  owner: string | null;
  kinds: string;
}

export interface Lease {
  owner: string;
  until: string;
}

export interface ReadyTransition {
  id: string;
  title: string | null;
  /** Dependency whose change made this task ready; omitted when its own deps changed. */
  by?: string;
}

export async function ensureActor(tx: Storage, actor: string, at: string): Promise<void> {
  const ref = parseActorId(actor);
  // Local single-user mode: actors are created on first use.
  await tx.run(
    "INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    [ref.id, ref.kind, ref.slug, at],
  );
}

export async function loadTaskRow(db: Storage, id: string): Promise<TaskRow | undefined> {
  return db.get<TaskRow>("SELECT * FROM tasks WHERE concept_id = ?", [id]);
}

export async function loadDependencies(db: Storage, id: string): Promise<string[]> {
  const rows = await db.all<{ depends_on: string }>(
    "SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on",
    [id],
  );
  return rows.map((r) => r.depends_on);
}

export async function loadDependents(db: Storage, id: string): Promise<string[]> {
  const rows = await db.all<{ task_id: string }>(
    "SELECT task_id FROM task_deps WHERE depends_on = ? ORDER BY task_id",
    [id],
  );
  return rows.map((r) => r.task_id);
}

/** True when following task_deps edges from `fromId` reaches `toId`. */
async function hasDependencyPath(db: Storage, fromId: string, toId: string): Promise<boolean> {
  if (fromId === toId) return true;
  const hit = await db.get<{ hit: number }>(
    `WITH RECURSIVE deps(id) AS (
       SELECT d.depends_on FROM task_deps d WHERE d.task_id = ?
       UNION
       SELECT d.depends_on FROM task_deps d JOIN deps ON d.task_id = deps.id
     )
     SELECT 1 AS hit FROM deps WHERE id = ? LIMIT 1`,
    [fromId, toId],
  );
  return hit !== undefined;
}

async function computeReady(tx: Storage, taskId: string): Promise<number> {
  const deps = await tx.all<{ state: TaskStateName }>(
    `SELECT t.state FROM task_deps d JOIN tasks t ON t.concept_id = d.depends_on
     WHERE d.task_id = ?`,
    [taskId],
  );
  return deps.every((d) => isFinished(d.state)) ? 1 : 0;
}

/**
 * Recomputes tasks.ready for each listed task and returns those that flipped
 * from unready (0) to ready (1) while not finished.
 */
export async function refreshTaskReady(
  tx: Storage,
  taskIds: readonly string[],
  byId?: string,
): Promise<ReadyTransition[]> {
  const becameReady: ReadyTransition[] = [];
  for (const taskId of taskIds) {
    const row = await tx.get<{ ready: number; state: TaskStateName; title: string | null }>(
      `SELECT t.ready, t.state, c.title
       FROM tasks t LEFT JOIN concepts c ON c.id = t.concept_id
       WHERE t.concept_id = ?`,
      [taskId],
    );
    if (!row) continue;
    const nextReady = await computeReady(tx, taskId);
    if (nextReady !== row.ready) {
      await tx.run("UPDATE tasks SET ready = ? WHERE concept_id = ?", [nextReady, taskId]);
      if (row.ready === 0 && nextReady === 1 && !isFinished(row.state)) {
        const entry: ReadyTransition = { id: taskId, title: row.title };
        if (byId !== undefined && byId !== taskId) entry.by = byId;
        becameReady.push(entry);
      }
    }
  }
  return becameReady;
}

export function taskStateFromRow(row: TaskRow, dependsOn: string[]): TaskState {
  const task: TaskState = {
    kind: row.kind,
    state: row.state,
    created_by: row.created_by,
    depends_on: dependsOn,
    priority: row.priority,
    refs: JSON.parse(row.refs) as TaskRef[],
  };
  if (row.assignee !== null) task.assignee = row.assignee;
  if (row.project_id !== null) task.project = row.project_id;
  if (row.parent_id !== null) task.parent = row.parent_id;
  if (row.blocks !== null) task.blocks = row.blocks;
  if (row.sort_order !== null) task.sort_order = row.sort_order;
  if (row.start_date !== null) task.start_date = row.start_date;
  if (row.due_at !== null) {
    task.due = row.due_at;
    const dueDate = extractCalendarDate(row.due_at);
    if (dueDate !== undefined) task.due_date = dueDate;
  }
  if (row.remind_at !== null) task.remind_at = row.remind_at;
  if (row.recur !== null) task.recur = row.recur;
  if (row.result !== null) task.result = row.result;
  return task;
}

/** Extracts a valid `proposed_closure` from a `concept_revisions.snapshot` JSON string. */
export function extractProposedClosureFromSnapshot(
  snapshot: string | null | undefined,
): ProposedClosure | undefined {
  if (!snapshot) return undefined;
  try {
    const raw = decodeMeta(snapshot).task?.proposed_closure;
    if (
      raw !== undefined &&
      typeof raw === "object" &&
      raw !== null &&
      typeof raw.proposed_by === "string" &&
      typeof raw.proposed_at === "string" &&
      typeof raw.result === "string"
    ) {
      const proposal: ProposedClosure = {
        result: raw.result,
        proposed_by: raw.proposed_by,
        proposed_at: raw.proposed_at,
      };
      if (typeof raw.comment === "string") proposal.comment = raw.comment;
      return proposal;
    }
  } catch {
    // Ignore malformed snapshot JSON.
  }
  return undefined;
}

export async function loadStructured(
  db: Storage,
  id: string,
  version?: number,
): Promise<{ project?: ProjectState; task?: TaskState }> {
  const out: { project?: ProjectState; task?: TaskState } = {};
  const project = await db.get<ProjectRow>("SELECT * FROM projects WHERE concept_id = ?", [id]);
  if (project) {
    out.project = { state: project.state, kinds: JSON.parse(project.kinds) as string[] };
    if (project.owner !== null) out.project.owner = project.owner;
  }
  const task = await loadTaskRow(db, id);
  if (task) {
    const taskState = taskStateFromRow(task, await loadDependencies(db, id));
    const rev =
      version !== undefined
        ? await db.get<{ snapshot: string | null }>(
            "SELECT snapshot FROM concept_revisions WHERE concept_id = ? AND version = ?",
            [id, version],
          )
        : await db.get<{ snapshot: string | null }>(
            "SELECT snapshot FROM concept_revisions WHERE concept_id = ? AND snapshot IS NOT NULL ORDER BY version DESC LIMIT 1",
            [id],
          );
    const proposal = extractProposedClosureFromSnapshot(rev?.snapshot);
    if (proposal !== undefined) {
      taskState.proposed_closure = proposal;
    }
    out.task = taskState;
  }
  return out;
}

/** A claim whose lease ran out (or was lost in a revert) counts as open. */
export function leaseLive(row: Pick<TaskRow, "state" | "lease_until">, now: string): boolean {
  return row.state === "claimed" && row.lease_until !== null && row.lease_until > now;
}

/** Computes child state counts and percent done; undefined when there are no children. */
export function computeTaskRollup(states: readonly TaskStateName[]): TaskRollup | undefined {
  if (states.length === 0) return undefined;
  const by_state: Record<TaskStateName, number> = {
    open: 0,
    claimed: 0,
    blocked: 0,
    done: 0,
    cancelled: 0,
  };
  for (const state of states) by_state[state]++;
  const active = states.length - by_state.cancelled;
  // ASSUMPTION: when every child is cancelled (0 non-cancelled), percent_done is 100
  // because no work remains and the parent auto-completes.
  const percent_done = active === 0 ? 100 : Math.round((by_state.done / active) * 100);
  return { total: states.length, by_state, percent_done };
}

/** README TaskFields for the current state: adds ready, lease and roll-up. */
export async function currentTaskFields(
  db: Storage,
  id: string,
  task: TaskState,
  now: string,
  visibility?: AclVisibility,
): Promise<TaskFields> {
  const row = await loadTaskRow(db, id);
  if (!visibility) {
    const fields: TaskFields = { ...task, ready: row ? row.ready === 1 : true };
    if (fields.due_date === undefined && fields.due !== undefined) {
      const dueDate = extractCalendarDate(fields.due);
      if (dueDate !== undefined) fields.due_date = dueDate;
    }
    if (row && row.state === "claimed") {
      if (leaseLive(row, now) && row.lease_owner !== null && row.lease_until !== null) {
        fields.lease_owner = row.lease_owner;
        fields.lease_until = row.lease_until;
      } else {
        fields.state = "open"; // expiry check on every read path
      }
    }
    const childRows = await db.all<Pick<TaskRow, "state" | "lease_until">>(
      "SELECT state, lease_until FROM tasks WHERE parent_id = ?",
      [id],
    );
    const rollup = computeTaskRollup(
      childRows.map((c) => (c.state === "claimed" && !leaseLive(c, now) ? "open" : c.state)),
    );
    if (rollup) fields.children = rollup;
    return fields;
  }

  const dependsOn = task.depends_on.filter((dep) => visibility.canReadId(dep));
  const fields: TaskFields = {
    kind: task.kind,
    state: task.state,
    created_by: task.created_by,
    depends_on: dependsOn,
    priority: task.priority,
    refs: visibility.filterTaskRefs(task.refs, id),
    ready: row ? row.ready === 1 : true,
  };
  if (task.assignee !== undefined) fields.assignee = task.assignee;
  if (task.project !== undefined && visibility.canReadId(task.project)) {
    fields.project = task.project;
  }
  if (task.parent !== undefined && visibility.canReadId(task.parent)) {
    fields.parent = task.parent;
  }
  if (task.blocks !== undefined && visibility.canReadId(task.blocks)) {
    fields.blocks = task.blocks;
  }
  if (task.sort_order !== undefined) fields.sort_order = task.sort_order;
  if (task.start_date !== undefined) fields.start_date = task.start_date;
  if (task.due !== undefined) fields.due = task.due;
  if (task.due_date !== undefined) {
    fields.due_date = task.due_date;
  } else if (task.due !== undefined) {
    const dueDate = extractCalendarDate(task.due);
    if (dueDate !== undefined) fields.due_date = dueDate;
  }
  if (task.remind_at !== undefined) fields.remind_at = task.remind_at;
  if (task.recur !== undefined) fields.recur = task.recur;
  if (task.result !== undefined) fields.result = task.result;
  if (task.proposed_closure !== undefined) {
    fields.proposed_closure = task.proposed_closure;
  }

  if (row && row.state === "claimed") {
    if (leaseLive(row, now) && row.lease_owner !== null && row.lease_until !== null) {
      fields.lease_owner = row.lease_owner;
      fields.lease_until = row.lease_until;
    } else {
      fields.state = "open"; // expiry check on every read path
    }
  }
  const childRows = await db.all<
    Pick<TaskRow, "concept_id" | "project_id" | "state" | "lease_until">
  >("SELECT concept_id, project_id, state, lease_until FROM tasks WHERE parent_id = ?", [id]);
  const visibleChildStates = childRows
    .filter((c) => canReadTask(visibility.acl, c.concept_id, c.project_id))
    .map((c) => (c.state === "claimed" && !leaseLive(c, now) ? "open" : c.state));
  const rollup = computeTaskRollup(visibleChildStates);
  if (rollup) fields.children = rollup;
  return fields;
}

export async function syncProject(
  tx: Storage,
  id: string,
  project: ProjectState | undefined,
  at: string,
): Promise<void> {
  if (!project) {
    await tx.run("DELETE FROM projects WHERE concept_id = ?", [id]);
    return;
  }
  if (project.owner !== undefined) await ensureActor(tx, project.owner, at);
  await tx.run(
    `INSERT INTO projects (concept_id, state, owner, kinds) VALUES (?, ?, ?, ?)
     ON CONFLICT(concept_id) DO UPDATE SET state = excluded.state, owner = excluded.owner,
       kinds = excluded.kinds`,
    [id, project.state, project.owner ?? null, JSON.stringify(project.kinds)],
  );
}

/**
 * Writes the tasks row for a task state. lease: undefined keeps the current
 * lease, null clears it. A task that is not claimed never holds a lease.
 */
export async function syncTask(
  tx: Storage,
  id: string,
  task: TaskState | undefined,
  lease: Lease | null | undefined,
  at: string,
): Promise<ReadyTransition[]> {
  if (!task) {
    const dependents = await loadDependents(tx, id);
    await tx.run("DELETE FROM tasks WHERE concept_id = ?", [id]);
    await syncTaskTimeMarkers(tx, id, undefined, undefined);
    return refreshTaskReady(tx, dependents, id);
  }
  await ensureActor(tx, task.created_by, at);
  if (task.assignee !== undefined) await ensureActor(tx, task.assignee, at);
  const existing = await loadTaskRow(tx, id);
  let owner: string | null = null;
  let until: string | null = null;
  if (task.state === "claimed") {
    if (lease) {
      owner = lease.owner;
      until = lease.until;
    } else if (lease === undefined && existing) {
      owner = existing.lease_owner;
      until = existing.lease_until;
    }
  }
  if (owner !== null) await ensureActor(tx, owner, at);
  await tx.run(
    `INSERT INTO tasks (concept_id, project_id, state, assignee, created_by, kind, parent_id, blocks,
       priority, sort_order, start_date, due_at, remind_at, recur, refs, lease_owner, lease_until, result)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(concept_id) DO UPDATE SET project_id = excluded.project_id, state = excluded.state,
       assignee = excluded.assignee, created_by = excluded.created_by, kind = excluded.kind,
       parent_id = excluded.parent_id, blocks = excluded.blocks, priority = excluded.priority,
       sort_order = excluded.sort_order, start_date = excluded.start_date, due_at = excluded.due_at,
       remind_at = excluded.remind_at, recur = excluded.recur, refs = excluded.refs,
       lease_owner = excluded.lease_owner, lease_until = excluded.lease_until, result = excluded.result`,
    [
      id,
      task.project ?? null,
      task.state,
      task.assignee ?? null,
      task.created_by,
      task.kind,
      task.parent ?? null,
      task.blocks ?? null,
      task.priority,
      task.sort_order ?? null,
      task.start_date ?? null,
      task.due ?? task.due_date ?? null,
      task.remind_at ?? null,
      task.recur ?? null,
      JSON.stringify(task.refs),
      owner,
      until,
      task.result ?? null,
    ],
  );
  await syncTaskTimeMarkers(tx, id, existing, task);

  // Sync task_deps and reject cycles on insert.
  await tx.run("DELETE FROM task_deps WHERE task_id = ?", [id]);
  for (const depId of [...new Set(task.depends_on)].sort()) {
    if (!(await loadTaskRow(tx, depId))) {
      throw new LoredeskError("NOT_FOUND", `Task ${depId} does not exist`, { id: depId });
    }
    if (await hasDependencyPath(tx, depId, id)) {
      throw new LoredeskError(
        "CYCLE_DETECTED",
        `Dependency cycle detected: ${id} cannot depend on ${depId}`,
        { id, depends_on: depId },
      );
    }
    await tx.run("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)", [id, depId]);
  }

  const becameReady: ReadyTransition[] = [];
  if (!existing) {
    // New tasks set their initial ready flag without emitting a task.ready event.
    const selfReady = await computeReady(tx, id);
    if (selfReady !== 1) {
      await tx.run("UPDATE tasks SET ready = ? WHERE concept_id = ?", [selfReady, id]);
    }
  } else {
    becameReady.push(...(await refreshTaskReady(tx, [id])));
    if (existing.state !== task.state) {
      const dependents = await loadDependents(tx, id);
      becameReady.push(...(await refreshTaskReady(tx, dependents, id)));
    }
  }
  return becameReady;
}

/** Lease changes are operational: they do not create a revision. */
export async function setLease(
  tx: Storage,
  id: string,
  lease: Lease | null,
  at: string,
): Promise<void> {
  if (lease) await ensureActor(tx, lease.owner, at);
  await tx.run("UPDATE tasks SET lease_owner = ?, lease_until = ? WHERE concept_id = ?", [
    lease?.owner ?? null,
    lease?.until ?? null,
    id,
  ]);
}
