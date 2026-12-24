export const TASK_STATES = ["open", "claimed", "blocked", "done", "cancelled"] as const;
export type TaskStateName = (typeof TASK_STATES)[number];

export const PROJECT_STATES = ["active", "done", "archived"] as const;
export type ProjectStateName = (typeof PROJECT_STATES)[number];

/** Default hierarchy when a project does not set one (and for tasks without a project). */
export const DEFAULT_KINDS: readonly string[] = ["task"];

/** Minimum signed 32-bit integer (`INTEGER` in PostgreSQL) accepted for `tasks.sort_order`. */
export const MIN_SORT_ORDER = -2147483648;
/** Maximum signed 32-bit integer (`INTEGER` in PostgreSQL) accepted for `tasks.sort_order`. */
export const MAX_SORT_ORDER = 2147483647;

/** Returns true when `value` is a finite signed 32-bit integer within `[MIN_SORT_ORDER, MAX_SORT_ORDER]`. */
export function isValidSortOrder(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SORT_ORDER &&
    value <= MAX_SORT_ORDER
  );
}

export interface TaskRef {
  type: string;
  url?: string;
  name?: string;
}

/** Pending agent-proposed closure awaiting human approval on a human:* task. */
export interface ProposedClosure {
  result: string;
  comment?: string;
  proposed_by: string;
  proposed_at: string;
}

/** Versioned task fields: part of the concept revision, exported in `task:`. */
export interface TaskState {
  kind: string;
  state: TaskStateName;
  assignee?: string;
  created_by: string;
  project?: string;
  parent?: string;
  blocks?: string;
  depends_on: string[];
  priority: number;
  sort_order?: number;
  start_date?: string;
  due?: string;
  due_date?: string;
  remind_at?: string;
  recur?: string;
  refs: TaskRef[];
  result?: string;
  proposed_closure?: ProposedClosure;
}

export interface TaskRollup {
  total: number;
  by_state: Record<TaskStateName, number>;
  /** Done children as a share of children that were not cancelled, 0-100. */
  percent_done: number;
}

/** README `TaskFields`: versioned fields plus derived and operational ones. */
export interface TaskFields extends TaskState {
  /** Every dependency is done or cancelled (maintained by ChangeService). */
  ready: boolean;
  lease_owner?: string;
  lease_until?: string;
  /** Present on tasks that have children. */
  children?: TaskRollup;
}

/** Versioned project fields, exported in `project:`. README `ProjectFields`. */
export interface ProjectState {
  state: ProjectStateName;
  owner?: string;
  /** Ordered hierarchy, highest rank first, e.g. ["epic", "story", "task"]. */
  kinds: string[];
}

export type ProjectFields = ProjectState;

/** Fixed key order and no undefined values, so equal task states serialise identically. */
export function canonicalTask(task: TaskState): TaskState {
  const out: TaskState = {
    kind: task.kind,
    state: task.state,
    created_by: task.created_by,
    depends_on: [...new Set(task.depends_on)].sort(),
    priority: task.priority,
    refs: task.refs.map((r) => {
      const ref: TaskRef = { type: r.type };
      if (r.url !== undefined) ref.url = r.url;
      if (r.name !== undefined) ref.name = r.name;
      return ref;
    }),
  };
  for (const key of [
    "assignee",
    "project",
    "parent",
    "blocks",
    "start_date",
    "due",
    "due_date",
    "remind_at",
    "recur",
    "result",
  ] as const) {
    const value = task[key];
    if (value !== undefined) out[key] = value;
  }
  if (task.sort_order !== undefined) out.sort_order = task.sort_order;
  if (task.proposed_closure !== undefined) {
    const proposal: ProposedClosure = {
      result: task.proposed_closure.result,
      proposed_by: task.proposed_closure.proposed_by,
      proposed_at: task.proposed_closure.proposed_at,
    };
    if (task.proposed_closure.comment !== undefined) {
      proposal.comment = task.proposed_closure.comment;
    }
    out.proposed_closure = proposal;
  }
  return out;
}

export function canonicalProject(project: ProjectState): ProjectState {
  const out: ProjectState = { state: project.state, kinds: [...project.kinds] };
  if (project.owner !== undefined) out.owner = project.owner;
  return out;
}

// --- Service inputs and outputs (README MCP contracts) ---

export interface ProjectCreateInput {
  slug: string;
  title: string;
  /** Markdown body. */
  goal: string;
  owner?: string;
  tags?: string[];
  kinds?: string[];
}

export interface ProjectCreateResult {
  id: string;
  version: number;
}

export const TASK_CREATE_ON_CONFLICT = ["error", "skip"] as const;
export type TaskCreateOnConflict = (typeof TASK_CREATE_ON_CONFLICT)[number];

export interface TaskCreateInput {
  id?: string;
  on_conflict?: TaskCreateOnConflict;
  title: string;
  body: string;
  assignee?: string;
  project?: string;
  kind?: string;
  parent?: string;
  depends_on?: string[];
  blocks?: string;
  refs?: TaskRef[];
  priority?: number;
  sort_order?: number | null;
  start_date?: string;
  due?: string;
  due_date?: string;
  tags?: string[];
  remind_at?: string;
  recur?: string;
}

export interface TaskCreateResult {
  id: string;
  state: TaskStateName;
  ready: boolean;
  blocked_parent?: string;
  created?: boolean;
  skipped?: boolean;
}

export interface TaskClaimInput {
  id?: string;
  project?: string;
  kind?: string;
  lease_seconds?: number;
}

export interface TaskUpdateInput {
  id: string;
  state?: "open" | "done" | "cancelled";
  result?: string;
  comment?: string;
  reassign?: string;
  parent?: string | null;
  depends_on_add?: string[];
  depends_on_remove?: string[];
  refs_add?: TaskRef[];
  extend_lease_seconds?: number;
  start_date?: string | null;
  due_date?: string | null;
  priority?: number;
  sort_order?: number | null;
  tags_add?: string[];
  tags_remove?: string[];
  remind_at?: string | null;
  recur?: string | null;
  on_behalf_of?: string;
}

export interface TaskUpdateResult {
  id: string;
  state: TaskStateName;
  unblocked_parent?: string;
}

export type TaskHandoffAction = "reassign" | "release";

export interface TaskHandoffInput {
  id: string;
  action: TaskHandoffAction;
  to_actor?: string | null;
  expected_lease_owner?: string | null;
  expected_version?: number;
  note?: string;
  lease_seconds?: number;
}

export interface TaskHandoffResult {
  id: string;
  action: TaskHandoffAction;
  state: TaskStateName;
  previous_lease_owner: string | null;
  lease_owner: string | null;
  lease_until: string | null;
  assignee: string | null;
  version: number;
  updated_at: string;
}

export interface TaskProposeDoneInput {
  id: string;
  result: string;
  comment?: string;
}

export interface TaskProposeDoneResult {
  id: string;
  state: TaskStateName;
  proposed_closure: ProposedClosure;
  version: number;
  cli_hint: string;
  ui_url: string;
}

export interface TaskApproveClosureInput {
  id: string;
  result?: string;
  comment?: string;
}

export interface TaskApproveClosureResult {
  id: string;
  state: "done";
  result: string;
  comment?: string;
  approved_by: string;
  proposed_by: string;
  version: number;
  unblocked_parent?: string;
}

export interface TaskDismissClosureInput {
  id: string;
  reason?: string;
}

export interface TaskDismissClosureResult {
  id: string;
  state: TaskStateName;
  dismissed_by: string;
  proposed_by: string;
  version: number;
}

export interface TaskCompleteHumanInput {
  id: string;
  result?: string;
}

export interface TaskCompleteHumanResult {
  id: string;
  state: "done";
  result: string;
  completed_by: string;
  proposed_by?: string;
  version: number;
  unblocked_parent?: string;
}

export interface TaskProposalResult {
  id: string;
  state: TaskStateName;
  assignee?: string;
  proposed_closure: ProposedClosure | null;
}

export interface TaskReorderInput {
  task_ids: string[];
  start?: number;
}

export interface TaskReorderItem {
  id: string;
  sort_order: number;
  version: number;
}

export interface TaskReorderResult {
  reordered: TaskReorderItem[];
}
