export type ConceptStatus = "draft" | "published" | "archived";
export type TaskStateName = "open" | "claimed" | "blocked" | "done" | "cancelled";
export type ProjectStateName = "active" | "done" | "archived";

export interface TaskRef {
  type: string;
  url?: string;
  name?: string;
}

export interface TaskRollup {
  total: number;
  by_state: Record<TaskStateName, number>;
  percent_done: number;
}

export interface TaskFields {
  kind: string;
  state: TaskStateName;
  assignee?: string;
  created_by: string;
  project?: string;
  parent?: string;
  blocks?: string;
  depends_on: string[];
  priority: number;
  due?: string;
  remind_at?: string;
  recur?: string;
  refs: TaskRef[];
  result?: string;
  ready: boolean;
  lease_owner?: string;
  lease_until?: string;
  children?: TaskRollup;
}

export interface ProjectFields {
  state: ProjectStateName;
  owner?: string;
  kinds: string[];
}

export interface Concept {
  id: string;
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags: string[];
  timestamp?: string;
  extra: Record<string, unknown>;
  body: string;
  status: ConceptStatus;
  author?: string;
  version: number;
  updated_at: string;
  links: string[];
  backlinks?: string[];
  task?: TaskFields;
  project?: ProjectFields;
}

export interface OrientSection {
  path: string;
  concepts: number;
  description?: string;
}

export interface TaskSummary {
  id: string;
  title?: string;
  state: TaskStateName;
  kind: string;
  priority: number;
  ready: boolean;
  project?: string;
  due?: string;
  lease_until?: string;
}

export interface RecentChange {
  id: string;
  title: string;
  at: string;
  author: string;
}

export interface OrientOutput {
  actor: string;
  sections: OrientSection[];
  my_open_tasks: TaskSummary[];
  inbox_cursor: number;
  recent_changes: RecentChange[];
}

export interface SearchHit {
  id: string;
  type: string;
  title?: string;
  description?: string;
  snippet: string;
  score: number;
}

export interface SearchOutput {
  hits: SearchHit[];
}

export interface ConceptListItem {
  id: string;
  type: string;
  title?: string;
  description?: string;
  tags: string[];
  status: ConceptStatus;
  author?: string;
  version: number;
  updated_at: string;
}

export interface HistoryEntry {
  version: number;
  change: string;
  at: string;
  actor?: string;
  kind: string;
  message?: string;
  deleted: boolean;
  status?: ConceptStatus;
  title?: string;
}

export interface FieldChange {
  field: string;
  from?: unknown;
  to?: unknown;
}

export interface DiffOutput {
  id: string;
  from: number;
  to: number;
  frontmatter: FieldChange[];
  patch: string;
}

export interface RevertOutput {
  change?: string;
  reverted: { id: string; version: number; deleted: boolean }[];
  overwritten: string[];
}

export interface ChangeSummary {
  id: string;
  at: string;
  actor?: string;
  kind: "write" | "import" | "revert" | "sleep" | "task";
  message?: string;
  reverts?: string;
}

export interface ProjectTaskCounts {
  open: number;
  claimed: number;
  blocked: number;
  done: number;
  cancelled: number;
  total: number;
}

export interface ProjectSummary {
  id: string;
  title?: string;
  description?: string;
  state: ProjectStateName;
  owner?: string;
  kinds: string[];
  updated_at: string;
  task_counts: ProjectTaskCounts;
}

export interface TaskListItem {
  id: string;
  title?: string;
  body: string;
  state: TaskStateName;
  kind: string;
  assignee?: string;
  created_by: string;
  project?: string;
  parent?: string;
  blocks?: string;
  depends_on: string[];
  priority: number;
  due?: string;
  ready: boolean;
  lease_owner?: string;
  lease_until?: string;
  result?: string;
  updated_at: string;
  children?: TaskRollup;
}

export interface EventItem {
  seq: number;
  at: string;
  actor?: string;
  kind: string;
  concept_id?: string;
  payload: Record<string, unknown>;
}

export interface ActorSummary {
  id: string;
  kind?: "agent" | "human";
  name: string;
  has_token?: boolean;
  created_at?: string;
}

export interface GraphNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  salience: number;
  reads: number;
  degree: number;
  orphan: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
  kind?: string;
  label?: string;
}

export interface GraphOutput {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  total_nodes: number;
  as_of?: string;
  folders: string[];
  types: string[];
  salience_ready: boolean;
}

export interface WriteConceptInput {
  id: string;
  type: string;
  body: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  extra?: Record<string, unknown>;
  status?: ConceptStatus;
  expected_version?: number;
  log?: string;
}

export interface WriteConceptOutput {
  id: string;
  version: number;
  status: ConceptStatus;
  broken_links: string[];
}

export interface TaskUpdateInput {
  state?: "open" | "done" | "cancelled";
  result?: string;
  comment?: string;
  reassign?: string;
  parent?: string | null;
  depends_on_add?: string[];
  depends_on_remove?: string[];
  extend_lease_seconds?: number;
}

export interface TaskUpdateOutput {
  id: string;
  state: TaskStateName;
  unblocked_parent?: string;
}

export interface TaskClaimOutput {
  task: Concept & { task: TaskFields };
  context: Concept[];
  scratch: Record<string, unknown>;
}

export interface TaskCreateInput {
  title: string;
  body: string;
  assignee?: string;
  project?: string;
  kind?: string;
  parent?: string;
  depends_on?: string[];
  blocks?: string;
  priority?: 0 | 1 | 2 | 3;
  due?: string;
  tags?: string[];
}

export interface ProjectCreateInput {
  slug: string;
  title: string;
  goal: string;
  owner?: string;
  tags?: string[];
  kinds?: string[];
}

export interface TagOutput {
  name: string;
  change: string;
}

export interface HealthOutput {
  ok: boolean;
  desk_id?: string;
  auth: "local" | "token" | "public-read";
}
