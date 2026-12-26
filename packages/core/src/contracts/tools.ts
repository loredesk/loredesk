import { z } from "zod";
import { LoredeskError } from "../errors.js";
import { SLEEP_OP_REJECTION_CODES, SLEEP_PROPOSAL_KINDS } from "../sleep/ops.js";
import { MAX_MAX_CANDIDATES, MIN_MAX_CANDIDATES } from "../sleep/packet.js";
import {
  MAX_SLEEP_PROPOSALS_LIMIT,
  SLEEP_PROPOSAL_STATUSES,
  SLEEP_REVIEW_KIND_FILTER_VALUES,
  SLEEP_REVIEW_PROPOSAL_KINDS,
} from "../sleep/review.js";
import { MAX_SLEEP_LEASE_SECONDS, MIN_SLEEP_LEASE_SECONDS } from "../sleep/sleep-service.js";
import { MAX_STALE_AFTER_HOURS, MIN_STALE_AFTER_HOURS } from "../tasks/coordination-service.js";
import { MAX_INBOX_LIMIT } from "../tasks/inbox-service.js";
import { MAX_TASK_QUERY_LENGTH } from "../tasks/schedule.js";
import { MAX_LEASE_SECONDS } from "../tasks/task-service.js";
import { MAX_SORT_ORDER, MIN_SORT_ORDER } from "../tasks/types.js";
import { AclRuleSchema } from "./acl.js";
import {
  ConceptSchema,
  ConceptStatusSchema,
  InboxEventSchema,
  OrientGettingStartedSchema,
  OrientKeyConceptSchema,
  OrientSectionSchema,
  OrientSleepBriefSchema,
  ProjectStateNameSchema,
  ProposedClosureSchema,
  RecentChangeSchema,
  ScheduleSourceSchema,
  ScratchKeySummarySchema,
  ScratchOpSchema,
  ScratchUsageSchema,
  SearchHitSchema,
  TaskDerivedScheduleSchema,
  TaskFieldsSchema,
  TaskRefSchema,
  TaskRollupSchema,
  TaskStateNameSchema,
  TaskStatusFilterSchema,
  TaskSummarySchema,
  TaskTabCountsSchema,
  TaskTabSchema,
  WaitingOnTaskSchema,
} from "./common.js";

// --- 1. orient ---

export const OrientInputSchema = z.object({});

export const OrientOutputSchema = z.object({
  actor: z.string(),
  sections: z.array(OrientSectionSchema),
  my_open_tasks: z.array(TaskSummarySchema),
  waiting_on: z.array(WaitingOnTaskSchema),
  inbox_cursor: z.number().int().nonnegative(),
  recent_changes: z.array(RecentChangeSchema),
  key_concepts: z.array(OrientKeyConceptSchema).optional(),
  getting_started: OrientGettingStartedSchema.optional(),
  sleep_brief: OrientSleepBriefSchema.optional(),
});

// --- 2. search ---

export const SearchInputSchema = z.object({
  query: z.string().describe("Full-text search query"),
  type: z.string().optional().describe("Filter by OKF concept type"),
  tags: z.array(z.string()).optional().describe("Require all listed tags"),
  under: z.string().optional().describe("Limit to concepts under a folder prefix"),
  include_drafts: z.boolean().optional().describe("Include draft concepts (default false)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Max hits to return (default 10, max 50)"),
  as_of: z
    .string()
    .optional()
    .describe("Read history as of a change id (c-193), tag name, or ISO date"),
});

export const SearchOutputSchema = z.object({
  hits: z.array(SearchHitSchema),
});

// --- 3. read ---

export const ReadInputSchema = z.object({
  ids: z.array(z.string()).max(20).describe("Concept ids to read (max 20)"),
  with_backlinks: z.boolean().optional().describe("Include inbound link ids for each concept"),
  as_of: z
    .string()
    .optional()
    .describe("Read history as of a change id (c-193), tag name, or ISO date"),
});

const TASK_UI_URL_DESCRIPTION = "Clickable Web UI URL for this task when a base URL is known";

export const ReadOutputSchema = z.object({
  concepts: z.array(
    ConceptSchema.extend({
      url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
    }),
  ),
  missing: z.array(z.string()),
});

// --- 4. write ---

export const WriteInputSchema = z.object({
  id: z.string().describe("Concept id (lowercase path without .md, e.g. 'company/pricing')"),
  type: z.string().min(1).describe("OKF concept type (required by OKF)"),
  body: z.string().describe("Markdown body"),
  title: z.string().optional().describe("Concept title"),
  description: z.string().optional().describe("Short one-line summary"),
  resource: z.string().optional().describe("External URI associated with the concept"),
  tags: z.array(z.string()).optional().describe("Tags for categorisation"),
  extra: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Additional OKF frontmatter keys preserved verbatim"),
  status: ConceptStatusSchema.optional().describe("Concept status: draft, published, or archived"),
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Omit to create; required current version to update"),
  log: z.string().optional().describe("One-line change note for log.md"),
});

export const WriteOutputSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
  status: ConceptStatusSchema,
  broken_links: z.array(z.string()),
});

// --- 5. concept_list ---

export const ConceptListInputSchema = z.object({
  under: z.string().optional().describe("Limit to concepts under a folder prefix"),
  type: z.string().optional().describe("Filter by OKF concept type"),
  status: ConceptStatusSchema.optional().describe(
    "Filter by status: draft, published, or archived",
  ),
  include_archived: z
    .boolean()
    .optional()
    .describe("Include archived concepts when status is omitted (default false)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum concepts to return (default 100, max 500)"),
});

export const ConceptListItemSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()),
  status: ConceptStatusSchema,
  author: z.string().optional(),
  version: z.number().int().min(1),
  updated_at: z.string(),
});

export const ConceptListOutputSchema = z.object({
  concepts: z.array(ConceptListItemSchema),
});

// --- 6. project_list ---

export const ProjectListInputSchema = z.object({});

export const ProjectTaskCountsSchema = z.object({
  open: z.number().int().nonnegative(),
  claimed: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

export const ProjectSummarySchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  state: ProjectStateNameSchema,
  owner: z.string().optional(),
  kinds: z.array(z.string()),
  updated_at: z.string(),
  task_counts: ProjectTaskCountsSchema,
});

export const ProjectListOutputSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});

// --- 7. project_create ---

export const ProjectCreateInputSchema = z.object({
  slug: z.string().describe("Project slug; creates concept id projects/<slug>"),
  title: z.string().describe("Project title"),
  goal: z.string().describe("Markdown body describing the project goal"),
  owner: z.string().optional().describe("Owner actor id (agent:* or human:*)"),
  tags: z.array(z.string()).optional().describe("Project tags"),
  kinds: z
    .array(z.string())
    .optional()
    .describe("Ordered task hierarchy, highest rank first (default ['task'])"),
});

export const ProjectCreateOutputSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
});

// --- 7b. project_roadmap ---

export const ProjectRoadmapInputSchema = z.object({
  project: z.string().describe("Project concept id (projects/<slug>)"),
  status: TaskStatusFilterSchema.optional().describe(
    "Filter by planning or raw status: ready, in_progress, blocked_human, waiting, done, open, claimed, blocked, or cancelled",
  ),
  assignee: z
    .string()
    .optional()
    .describe("Filter by exact assignee actor id or prefix ('human:' or 'agent:')"),
  priority: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe("Filter by priority: 0 urgent, 1 high, 2 normal, 3 low"),
  tag: z.string().optional().describe("Filter by exact concept tag"),
  q: z.string().optional().describe("Case-insensitive text match across id, title, assignee, tags"),
  overdue: z
    .boolean()
    .optional()
    .describe("Filter by whether due_date is overdue relative to today"),
  has_due_date: z.boolean().optional().describe("Filter by whether the task has a due_date"),
  due_before: z.string().optional().describe("Filter tasks with due_date on or before YYYY-MM-DD"),
  due_after: z.string().optional().describe("Filter tasks with due_date on or after YYYY-MM-DD"),
});

export const RoadmapItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.string(),
  state: TaskStateNameSchema,
  ready: z.boolean(),
  assignee: z.string().optional(),
  lease_owner: z.string().optional(),
  lease_until: z.string().optional(),
  parent: z.string().optional(),
  priority: z.number().int().min(0).max(3),
  sort_order: z.number().int().min(MIN_SORT_ORDER).max(MAX_SORT_ORDER).nullable(),
  tags: z.array(z.string()),
  blocked_on_human: z.boolean(),
  is_milestone: z.boolean(),
  start_date: z.string().optional(),
  due_date: z.string().optional(),
  effective_start_date: z.string().optional(),
  effective_due_date: z.string().optional(),
  schedule_source: ScheduleSourceSchema,
  is_overdue: z.boolean(),
  is_due_today: z.boolean(),
  days_overdue: z.number().int().positive().optional(),
});

export const ProjectRoadmapEpicSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.string(),
  state: TaskStateNameSchema,
  assignee: z.string().optional(),
  priority: z.number().int().min(0).max(3),
  sort_order: z.number().int().min(MIN_SORT_ORDER).max(MAX_SORT_ORDER).nullable(),
  tags: z.array(z.string()),
  percent_done: z.number().min(0).max(100),
  blocked_on_human_count: z.number().int().nonnegative(),
  overdue_count: z.number().int().nonnegative(),
  start_date: z.string().optional(),
  due_date: z.string().optional(),
  effective_start_date: z.string().optional(),
  effective_due_date: z.string().optional(),
  schedule_source: ScheduleSourceSchema,
  children: z.array(RoadmapItemSchema),
});

export const ProjectRoadmapOutputSchema = z.object({
  project_id: z.string(),
  title: z.string(),
  today: z.string(),
  window: z.object({
    start_date: z.string().nullable(),
    end_date: z.string().nullable(),
  }),
  summary: z.object({
    total_tasks: z.number().int().nonnegative(),
    scheduled_count: z.number().int().nonnegative(),
    unscheduled_count: z.number().int().nonnegative(),
    overdue_count: z.number().int().nonnegative(),
    due_today_count: z.number().int().nonnegative(),
    blocked_on_human_count: z.number().int().nonnegative(),
  }),
  epics: z.array(ProjectRoadmapEpicSchema),
  unscheduled: z.array(RoadmapItemSchema),
});

// --- 8. task_list ---

export const TaskListInputSchema = z.object({
  project: z
    .string()
    .optional()
    .describe(
      "Filter by project concept id (projects/<slug>) or '__none__' for tasks without a project",
    ),
  assignee: z
    .string()
    .optional()
    .describe(
      "Filter by exact assignee actor id ('agent:*' or 'human:*'), prefix ('human:' or 'agent:'), or '__none__' for unassigned tasks",
    ),
  state: TaskStateNameSchema.optional().describe(
    "Filter by task state: open, claimed, blocked, done, or cancelled",
  ),
  status: TaskStatusFilterSchema.optional().describe(
    "Filter by planning or raw status: ready, in_progress, blocked_human, waiting, done, open, claimed, blocked, or cancelled",
  ),
  priority: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe("Filter by priority: 0 urgent, 1 high, 2 normal, 3 low"),
  tag: z.string().optional().describe("Filter by exact concept tag"),
  q: z
    .string()
    .max(MAX_TASK_QUERY_LENGTH)
    .optional()
    .describe(
      "Case-insensitive ID-first text match across id, title, body, assignee, tags (max 200 chars)",
    ),
  overdue: z
    .boolean()
    .optional()
    .describe("Filter by whether due_date is overdue relative to today"),
  has_due_date: z.boolean().optional().describe("Filter by whether the task has a due_date"),
  has_proposal: z
    .boolean()
    .optional()
    .describe("Filter by whether the task has a pending closure proposal"),
  due_before: z.string().optional().describe("Filter tasks with due_date on or before YYYY-MM-DD"),
  due_after: z.string().optional().describe("Filter tasks with due_date on or after YYYY-MM-DD"),
  kind: z.string().optional().describe("Filter by task kind"),
  parent: z.string().optional().describe("Filter by parent task id"),
  blocks: z.string().optional().describe("Filter by blocked task id"),
  tab: TaskTabSchema.optional().describe(
    "Filter by server-side My tasks tab before pagination: needs_you, waiting_on_agents, created_by_me, done, or all",
  ),
  tab_actor: z
    .string()
    .optional()
    .describe(
      "Actor id ('human:*' or 'agent:*') to evaluate actor-relative tabs and tab_counts for; defaults to the authenticated caller when available",
    ),
  include_tab_counts: z
    .boolean()
    .optional()
    .describe(
      "When true, include tab_counts across all tabs computed over the active filters (ignoring assignee for needs_you)",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum tasks to return per page (default 100, max 500)"),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Zero-based pagination offset into the filtered task list (default 0; ignored when cursor is provided)",
    ),
  cursor: z
    .string()
    .optional()
    .describe("Opaque pagination cursor returned by a previous task_list call's next_cursor"),
});

export const TaskLatestCommentSchema = z.object({
  seq: z.number().int(),
  actor: z.string(),
  comment: z.string(),
  at: z.string(),
});
export type TaskLatestComment = z.infer<typeof TaskLatestCommentSchema>;

export const TaskListItemSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  body: z.string(),
  state: TaskStateNameSchema,
  kind: z.string(),
  assignee: z.string().optional(),
  created_by: z.string(),
  project: z.string().optional(),
  parent: z.string().optional(),
  blocks: z.string().optional(),
  depends_on: z.array(z.string()),
  priority: z.number().int().min(0).max(3),
  sort_order: z.number().int().min(MIN_SORT_ORDER).max(MAX_SORT_ORDER).nullable(),
  start_date: z.string().optional(),
  due: z.string().optional(),
  due_date: z.string().optional(),
  tags: z.array(z.string()),
  schedule: TaskDerivedScheduleSchema.optional(),
  ready: z.boolean(),
  lease_owner: z.string().optional(),
  lease_until: z.string().optional(),
  result: z.string().optional(),
  proposed_closure: ProposedClosureSchema.optional(),
  updated_at: z.string(),
  children: TaskRollupSchema.optional(),
  latest_comment: TaskLatestCommentSchema.optional(),
  comment_count: z.number().int().min(0).optional(),
  url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
});

export const TaskListOutputSchema = z.object({
  tasks: z.array(TaskListItemSchema),
  total: z.number().int().nonnegative(),
  has_more: z.boolean(),
  next_cursor: z.string().optional(),
  tab_counts: TaskTabCountsSchema.optional(),
});

// --- 9. task_create ---

export const TaskCreateInputSchema = z.object({
  id: z
    .string()
    .optional()
    .describe(
      "Optional explicit task id (e.g. 'E02-S04' or 'tasks/e02-s04'); lowercased and normalized under 'tasks/'",
    ),
  on_conflict: z
    .enum(["error", "skip"])
    .optional()
    .describe(
      "Conflict behaviour when explicit id already exists: 'error' (default, throws ALREADY_EXISTS) or 'skip' (idempotent no-op preserving existing task)",
    ),
  title: z.string().describe("Task title"),
  body: z.string().describe("What needs doing, with relative Markdown links to context"),
  assignee: z
    .string()
    .optional()
    .describe("Assignee actor id ('agent:*' or 'human:*'); omit for anyone"),
  project: z.string().optional().describe("Project concept id (projects/<slug>)"),
  kind: z.string().optional().describe("Task kind from the project's hierarchy"),
  parent: z.string().optional().describe("Parent task id (its kind must rank higher)"),
  depends_on: z
    .array(z.string())
    .optional()
    .describe("Task ids that must finish before this task is ready"),
  blocks: z
    .string()
    .optional()
    .describe("Task id waiting for this task's answer (goes to blocked)"),
  refs: z.array(TaskRefSchema).optional().describe("External references (PR, branch, commit, doc)"),
  priority: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe("Priority: 0 urgent, 1 high, 2 normal, 3 low"),
  sort_order: z
    .number()
    .int()
    .min(MIN_SORT_ORDER)
    .max(MAX_SORT_ORDER)
    .nullable()
    .optional()
    .describe(
      "Optional explicit integer ordering rank (lower sorts first; null or omit for default order)",
    ),
  start_date: z
    .string()
    .optional()
    .describe("Optional schedule start date (ISO calendar date YYYY-MM-DD)"),
  due: z.string().optional().describe("Due date (ISO 8601 date or timestamp)"),
  due_date: z
    .string()
    .optional()
    .describe("Optional schedule due date (ISO calendar date YYYY-MM-DD; synced with due)"),
  tags: z.array(z.string()).optional().describe("Task tags"),
  remind_at: z
    .string()
    .optional()
    .describe("Reminder time (ISO 8601 date YYYY-MM-DD as 00:00 UTC or timestamp)"),
  recur: z
    .string()
    .optional()
    .describe(
      "RRULE recurrence (FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY; requires valid due or remind_at)",
    ),
});

export const TaskCreateOutputSchema = z.object({
  id: z.string(),
  state: TaskStateNameSchema,
  ready: z.boolean(),
  blocked_parent: z.string().optional(),
  created: z.boolean().optional(),
  skipped: z.boolean().optional(),
  url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
});

// --- 10. task_claim ---

export const TaskClaimInputSchema = z.object({
  id: z.string().optional().describe("Explicit task id; omit to claim the next best ready task"),
  project: z.string().optional().describe("Limit queue selection to one project"),
  kind: z.string().optional().describe("Limit queue selection to one task kind (e.g. 'task')"),
  lease_seconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_LEASE_SECONDS)
    .optional()
    .describe("Lease duration in seconds (default 900, max 7200)"),
});

export const TaskClaimOutputSchema = z.object({
  task: ConceptSchema.extend({ task: TaskFieldsSchema }),
  context: z.array(ConceptSchema),
  scratch: z.record(z.string(), z.unknown()),
  url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
});

// --- 11. task_update ---

export const TaskUpdateInputSchema = z.object({
  id: z.string().describe("Task concept id"),
  state: z
    .enum(["open", "done", "cancelled"])
    .optional()
    .describe("Target state ('open' releases a claimed task or reopens a done task)"),
  result: z
    .string()
    .optional()
    .describe("Markdown outcome or answer (required when state = 'done')"),
  comment: z.string().optional().describe("Comment appended as a task.commented event"),
  reassign: z.string().optional().describe("New assignee actor id"),
  parent: z.string().nullable().optional().describe("New parent task id, or null to detach"),
  depends_on_add: z.array(z.string()).optional().describe("Task ids to add as dependencies"),
  depends_on_remove: z
    .array(z.string())
    .optional()
    .describe("Task ids to remove from dependencies"),
  refs_add: z.array(TaskRefSchema).optional().describe("External references to append"),
  extend_lease_seconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_LEASE_SECONDS)
    .optional()
    .describe("Seconds to extend the active lease (capped at 7200s from now)"),
  start_date: z
    .string()
    .nullable()
    .optional()
    .describe("Schedule start date (ISO calendar date YYYY-MM-DD), or null to clear"),
  due_date: z
    .string()
    .nullable()
    .optional()
    .describe("Schedule due date (ISO calendar date YYYY-MM-DD), or null to clear"),
  priority: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe("Priority: 0 urgent, 1 high, 2 normal, 3 low"),
  sort_order: z
    .number()
    .int()
    .min(MIN_SORT_ORDER)
    .max(MAX_SORT_ORDER)
    .nullable()
    .optional()
    .describe("Explicit integer ordering rank (lower sorts first), or null to clear"),
  tags_add: z.array(z.string()).optional().describe("Concept tags to add to the task"),
  tags_remove: z.array(z.string()).optional().describe("Concept tags to remove from the task"),
  remind_at: z
    .string()
    .nullable()
    .optional()
    .describe(
      "New reminder time (ISO 8601 date YYYY-MM-DD as 00:00 UTC or timestamp), or null to clear",
    ),
  recur: z
    .string()
    .nullable()
    .optional()
    .describe(
      "New RRULE recurrence (FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY; requires valid due or remind_at), or null to turn recurrence off",
    ),
  on_behalf_of: z
    .string()
    .optional()
    .describe(
      "Human actor id ('human:<slug>') when acting on behalf of the assigned human (e.g. completing or cancelling an open or claimed human task)",
    ),
});

export const TaskUpdateOutputSchema = z.object({
  id: z.string(),
  state: TaskStateNameSchema,
  unblocked_parent: z.string().optional(),
  url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
});

// --- 11b. agent_coordination ---

export const AgentCoordinationInputSchema = z.object({
  stale_after_hours: z
    .number()
    .finite()
    .optional()
    .describe(
      `Inactivity threshold in hours to mark claimed tasks stale (default 2, clamped ${MIN_STALE_AFTER_HOURS}..${MAX_STALE_AFTER_HOURS})`,
    ),
  project: z
    .string()
    .optional()
    .describe("Optional project slug or concept id ('om-data-plane' or 'projects/om-data-plane')"),
});

export const ClaimedTaskSnapshotSchema = z.object({
  id: z.string(),
  short_id: z.string(),
  title: z.string(),
  project: z.string().optional(),
  state: z.enum(["claimed", "blocked"]),
  priority: z.number().int().min(0).max(3),
  lease_owner: z.string(),
  lease_until: z.string().nullable(),
  claimed_at: z.string(),
  last_activity_at: z.string(),
  inactivity_seconds: z.number().int().nonnegative(),
  is_stale: z.boolean(),
  stale_reason: z.enum(["inactivity", "lease_expired"]).optional(),
  version: z.number().int().min(1),
});

export const AgentCoordinationItemSchema = z.object({
  actor_id: z.string(),
  display_name: z.string(),
  status: z.enum(["working", "blocked", "stale", "idle"]),
  last_activity_at: z.string().nullable(),
  last_event_kind: z.string().nullable(),
  last_event_summary: z.string().nullable(),
  claimed_tasks: z.array(ClaimedTaskSnapshotSchema),
  waiting_on_count: z.number().int().nonnegative(),
});

export const WaitingChainNodeSchema = z.object({
  id: z.string(),
  short_id: z.string(),
  title: z.string(),
  project: z.string().optional(),
  state: z.enum(["open", "claimed", "blocked"]),
  owner: z.string().nullable(),
  owner_kind: z.enum(["human", "agent", "unassigned"]),
  relation: z.enum(["root_blocker", "blocks", "depends_on"]),
  blocked_by: z.array(z.string()),
  waiting_since: z.string().nullable(),
  priority: z.number().int().min(0).max(3),
});

export const WaitingChainSchema = z.object({
  chain_id: z.string(),
  root_blocker_id: z.string(),
  root_owner: z.string().nullable(),
  root_owner_kind: z.enum(["human", "agent", "unassigned"]),
  total_blocked_tasks: z.number().int().nonnegative(),
  oldest_wait_seconds: z.number().int().nonnegative(),
  has_cycle: z.boolean(),
  nodes: z.array(WaitingChainNodeSchema),
});

export const AgentCoordinationSummarySchema = z.object({
  active_agents: z.number().int().nonnegative(),
  total_agents: z.number().int().nonnegative(),
  claimed_tasks: z.number().int().nonnegative(),
  waiting_chains: z.number().int().nonnegative(),
  stale_claims: z.number().int().nonnegative(),
});

export const AgentCoordinationOutputSchema = z.object({
  generated_at: z.string(),
  stale_after_hours: z.number(),
  summary: AgentCoordinationSummarySchema,
  agents: z.array(AgentCoordinationItemSchema),
  stale_claims: z.array(ClaimedTaskSnapshotSchema),
  waiting_chains: z.array(WaitingChainSchema),
});

// --- 11c. task_handoff ---

export const TaskHandoffActionSchema = z.enum(["reassign", "release"]);

export const TaskHandoffInputSchema = z.object({
  id: z.string().describe("Task concept id (e.g. 'tasks/t-xxxxxx')"),
  action: TaskHandoffActionSchema.describe(
    "Atomic handoff operation: 'reassign' to transfer lease to another actor or 'release' to return to open queue",
  ),
  to_actor: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Target actor id (required for 'reassign'; pass null on 'release' to also clear assignee)",
    ),
  expected_lease_owner: z
    .string()
    .nullable()
    .optional()
    .describe("Optimistic concurrency guard: expected current lease_owner (or null if unleased)"),
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optimistic concurrency guard: expected current concept version"),
  note: z.string().optional().describe("Optional handoff context appended as a task comment"),
  lease_seconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_LEASE_SECONDS)
    .optional()
    .describe("Lease duration in seconds for reassigned agent (default 900, max 7200)"),
});

export const TaskHandoffOutputSchema = z.object({
  id: z.string(),
  action: TaskHandoffActionSchema,
  state: TaskStateNameSchema,
  previous_lease_owner: z.string().nullable(),
  lease_owner: z.string().nullable(),
  lease_until: z.string().nullable(),
  assignee: z.string().nullable(),
  version: z.number().int().min(1),
  updated_at: z.string(),
  url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
});

// --- 11d. task_propose_done ---

export const TaskProposeDoneInputSchema = z.object({
  id: z.string().describe("Task concept id (must be assigned to a human:* actor)"),
  result: z.string().min(1).describe("Proposed completion outcome or summary for human approval"),
  comment: z.string().optional().describe("Optional context or note for the human reviewer"),
});

export const TaskProposeDoneOutputSchema = z.object({
  id: z.string(),
  state: TaskStateNameSchema,
  proposed_closure: ProposedClosureSchema,
  version: z.number().int().min(1),
  cli_hint: z.string(),
  ui_url: z.string(),
  url: z.string().optional().describe(TASK_UI_URL_DESCRIPTION),
});

// --- 11e. task_reorder ---

export const TaskReorderInputSchema = z.object({
  task_ids: z
    .array(z.string().min(1))
    .min(1)
    .describe("Ordered list of task concept ids (e.g. ['tasks/t-aaaaaa', 'tasks/t-bbbbbb'])"),
  start: z
    .number()
    .int()
    .min(MIN_SORT_ORDER)
    .max(MAX_SORT_ORDER)
    .optional()
    .describe("Starting integer sort_order for the first item (default 0)"),
});

export const TaskReorderItemSchema = z.object({
  id: z.string(),
  sort_order: z.number().int().min(MIN_SORT_ORDER).max(MAX_SORT_ORDER),
  version: z.number().int().min(1),
});

export const TaskReorderOutputSchema = z.object({
  reordered: z.array(TaskReorderItemSchema),
});

/**
 * Rejects a `due` key on raw `task_update` / `PATCH /api/v1/tasks/{id}` payloads before zod strips
 * unknown keys. `due` can only be set on `task_create` (or via OKF import / revert).
 */
export function assertNoDueInTaskUpdate(raw: unknown): void {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "due")) {
    throw new LoredeskError("INVALID_INPUT", "due cannot be changed via task_update", {
      field: "due",
    });
  }
}

// --- 12. inbox ---

export const InboxInputSchema = z.object({
  since: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Event cursor from orient or a previous inbox call"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_INBOX_LIMIT)
    .optional()
    .describe("Maximum events to return (default 50, max 200)"),
});

export const InboxOutputSchema = z.object({
  events: z.array(InboxEventSchema),
  next_cursor: z.number().int().nonnegative(),
});

// --- 13. scratch ---

export const ScratchInputSchema = z.object({
  op: ScratchOpSchema.describe("Operation: get, set, list, or delete"),
  key: z.string().optional().describe("Entry key (required for get, set, delete)"),
  value: z.unknown().optional().describe("JSON-serialisable value (required for set)"),
  ttl: z
    .string()
    .optional()
    .describe("Duration such as '2d', '12h', '30m' (agent scope only; default 7d)"),
  task: z.string().optional().describe("Task id to switch from agent scope to task scope"),
});

export const ScratchOutputSchema = z.object({
  key: z.string().optional(),
  value: z.unknown().optional(),
  expires_at: z.string().optional(),
  keys: z.array(ScratchKeySummarySchema).optional(),
  usage: ScratchUsageSchema,
});

// --- 14. history ---

export const HistoryInputSchema = z.object({
  id: z.string().describe("Concept id to inspect revision history for"),
});

export const HistoryEntrySchema = z.object({
  version: z.number().int().min(1),
  change: z.string(),
  at: z.string(),
  actor: z.string().optional(),
  kind: z.string(),
  message: z.string().optional(),
  deleted: z.boolean(),
  status: ConceptStatusSchema.optional(),
  title: z.string().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  verified_by: z.string().optional(),
});

export const ConceptHistoryOutputSchema = z.object({
  id: z.string(),
  revisions: z.array(HistoryEntrySchema),
});

// --- 15. diff ---

export const DiffInputSchema = z.object({
  id: z.string().describe("Concept id to diff"),
  from: z.number().int().min(1).describe("Starting revision version number"),
  to: z.number().int().min(1).describe("Target revision version number"),
});

export const FieldChangeSchema = z.object({
  field: z.string(),
  from: z.unknown().optional(),
  to: z.unknown().optional(),
});

export const DiffOutputSchema = z.object({
  id: z.string(),
  from: z.number().int().min(1),
  to: z.number().int().min(1),
  frontmatter: z.array(FieldChangeSchema),
  patch: z.string(),
});

// --- 16. changes ---

export const ChangeKindSchema = z.enum(["write", "import", "revert", "sleep", "task"]);

export const ChangesInputSchema = z.object({
  actor: z.string().optional().describe("Filter by author actor id ('agent:*' or 'human:*')"),
  kind: ChangeKindSchema.optional().describe(
    "Filter by change kind: write, import, revert, sleep, or task",
  ),
  before: z
    .string()
    .optional()
    .describe("Cursor pagination: return changes older than this change id ('c-<n>' or integer)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Maximum changes to return (default 50, max 200)"),
});

export const ChangeConceptRefSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
});

export const ChangeSummarySchema = z.object({
  id: z.string(),
  at: z.string(),
  actor: z.string().optional(),
  kind: ChangeKindSchema,
  message: z.string().optional(),
  reverts: z.string().optional(),
  concepts: z.array(ChangeConceptRefSchema).optional(),
});

export const ChangesOutputSchema = z.object({
  changes: z.array(ChangeSummarySchema),
  next_cursor: z.string().optional(),
});

// --- 17. revert ---

export const RevertToolInputSchema = z.object({
  target: z
    .string()
    .describe(
      "Change id ('c-<n>') to undo, or '<concept-id>@<version>' to restore one concept version",
    ),
  log: z.string().optional().describe("Optional one-line change note for log.md"),
  expected_version: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional optimistic concurrency check: expected current latest version when reverting '<concept-id>@<version>'",
    ),
});

export const RevertOutputSchema = z.object({
  change: z.string().optional(),
  reverted: z.array(
    z.object({
      id: z.string(),
      version: z.number().int().min(1),
      deleted: z.boolean(),
    }),
  ),
  overwritten: z.array(z.string()),
});

// --- 18. tag ---

export const TagInputSchema = z.object({
  name: z
    .string()
    .describe("Tag name matching [a-z0-9][a-z0-9._-]* (must not look like c-<n> or an ISO date)"),
});

export const TagOutputSchema = z.object({
  name: z.string(),
  change: z.string(),
});

// --- 19. events ---

export const EventsInputSchema = z.object({
  concept_id: z
    .string()
    .optional()
    .describe("Filter events for a specific concept or task id (e.g. to read task comments)"),
  kind: z
    .string()
    .optional()
    .describe("Filter by event kind (e.g. 'task.commented', 'concept.written')"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Maximum events to return (default 50, max 200)"),
});

export const EventItemSchema = z.object({
  seq: z.number().int().nonnegative(),
  at: z.string(),
  actor: z.string().optional(),
  kind: z.string(),
  concept_id: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
});

export const EventsOutputSchema = z.object({
  events: z.array(EventItemSchema),
});

// --- 20. actors ---

export const ActorsInputSchema = z.object({});

export const ActorSummarySchema = z.object({
  id: z.string(),
  kind: z.enum(["agent", "human"]),
  name: z.string(),
  has_token: z.boolean(),
  created_at: z.string(),
});

export const ActorsOutputSchema = z.object({
  actors: z.array(ActorSummarySchema),
  acl: z.array(AclRuleSchema).optional(),
});

// --- 21. export ---

export const ExportInputSchema = z.object({
  as_of: z
    .string()
    .optional()
    .describe("Export history as of a change id (c-193), tag name, or ISO date"),
  include_drafts: z
    .boolean()
    .optional()
    .describe("Include draft concepts in the exported bundle (default false)"),
});

export const ExportOutputSchema = z.object({
  filename: z.literal("loredesk-export.tar.gz"),
  content_type: z.literal("application/gzip"),
  encoding: z.literal("base64"),
  data: z.string(),
});

// --- 21b. okf_import ---

export const OkfImportFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe("Relative POSIX path inside the OKF bundle (e.g. 'tasks/e02-s04.md')"),
  content: z.string().describe("UTF-8 Markdown content of the file"),
});

export const OkfImportInputSchema = z.object({
  files: z
    .array(OkfImportFileSchema)
    .min(1)
    .describe("OKF bundle files (relative POSIX paths + UTF-8 markdown content)"),
  conflict_policy: z
    .enum(["skip_existing", "overwrite"])
    .optional()
    .describe(
      "Conflict policy for existing concepts/tasks: 'skip_existing' (default, protects closed tasks/results) or 'overwrite'",
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      "When true, validate, detect conflicts, and check links without writing to storage (default false)",
    ),
  prefix: z.string().optional().describe("Optional path prefix prepended to imported concept ids"),
  log: z.string().optional().describe("Optional change log message"),
});

export const OkfImportWarningSchema = z.object({
  code: z.enum([
    "BROKEN_LINK",
    "INVALID_FRONTMATTER",
    "INVALID_ID",
    "MISSING_TYPE",
    "INVALID_NAMESPACE",
    "SKIPPED_EXISTING",
    "ID_COLLISION",
  ]),
  path: z.string(),
  message: z.string(),
  target: z.string().optional(),
});

export const OkfImportOutputSchema = z.object({
  change: z.string().optional(),
  concepts: z.array(z.string()),
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative().optional(),
  sections_updated: z.number().int().nonnegative().optional(),
  skipped: z.array(z.string()),
  warnings: z.array(OkfImportWarningSchema),
  dry_run: z.boolean().optional(),
  samples: z
    .object({
      create: z.array(z.string()),
      update: z.array(z.string()),
      skip: z.array(z.string()),
    })
    .optional(),
});

// --- 22. sleep_review ---

export const SleepReviewProposalKindSchema = z.enum(SLEEP_REVIEW_PROPOSAL_KINDS);
export const SleepReviewKindFilterSchema = z.enum(SLEEP_REVIEW_KIND_FILTER_VALUES);
export const SleepProposalStatusSchema = z.enum(SLEEP_PROPOSAL_STATUSES);

export const SleepProposalEvidenceSchema = z.object({
  label: z.string(),
  value: z.string(),
  href: z.string().optional(),
});

export const SleepReviewProposalSchema = z.object({
  id: z.string(),
  sleep_id: z.number().int().nonnegative(),
  kind: SleepReviewProposalKindSchema,
  status: SleepProposalStatusSchema,
  title: z.string(),
  why: z.string(),
  safe: z.boolean(),
  human_protected: z.boolean(),
  targets: z.array(z.string()),
  proposed_body: z.string().optional(),
  proposed_title: z.string().optional(),
  proposed_tags: z.array(z.string()).optional(),
  merge_from: z.string().optional(),
  merge_into: z.string().optional(),
  diff: z.string().optional(),
  evidence: z.array(SleepProposalEvidenceSchema),
  created_at: z.string(),
  decided_at: z.string().optional(),
  decided_by: z.string().optional(),
  decision_change_id: z.string().optional(),
  note: z.string().optional(),
  reject_reason: z.string().optional(),
  reverted_at: z.string().optional(),
  reverted_by: z.string().optional(),
  revert_change_id: z.string().optional(),
});

export const SleepBriefLastRunSchema = z.object({
  sleep_id: z.number().int().positive(),
  actor: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  change_id: z.string().optional(),
  report_id: z.string().optional(),
  concepts_scanned: z.number().int().nonnegative(),
  ops_applied: z.number().int().nonnegative(),
  auto_applied: z.number().int().nonnegative(),
  proposals_created: z.number().int().nonnegative(),
});

export const SleepBriefCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  safe_pending: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  reverted: z.number().int().nonnegative(),
  by_kind: z.object({
    merge: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    promote: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
    link: z.number().int().nonnegative(),
    rewrite: z.number().int().nonnegative(),
    archive: z.number().int().nonnegative(),
  }),
});

export const SleepBriefOutputSchema = z.object({
  sleeper_configured: z.boolean(),
  last_run: SleepBriefLastRunSchema.nullable(),
  counts: SleepBriefCountsSchema,
  proposals: z.array(SleepReviewProposalSchema),
  recent_decisions: z.array(SleepReviewProposalSchema),
});

export const SleepApproveOutputSchema = z.object({
  proposal_id: z.string(),
  status: z.literal("approved"),
  change_id: z.string(),
  revert_hint: z.string(),
  proposal: SleepReviewProposalSchema,
});

export const SleepRejectOutputSchema = z.object({
  proposal_id: z.string(),
  status: z.literal("rejected"),
  proposal: SleepReviewProposalSchema,
});

export const SleepSkippedProposalSchema = z.object({
  proposal_id: z.string(),
  reason: z.string(),
});

export const SleepApproveSafeOutputSchema = z.object({
  approved: z.array(SleepApproveOutputSchema),
  skipped: z.array(SleepSkippedProposalSchema),
});

export const SleepRevertOutputSchema = z.object({
  proposal_id: z.string(),
  status: z.literal("reverted"),
  reverted_change_id: z.string(),
  revert_change_id: z.string().optional(),
  proposal: SleepReviewProposalSchema,
});

export const SleepReviewActionSchema = z.enum([
  "list",
  "approve",
  "reject",
  "approve_safe",
  "revert",
]);

export const SleepReviewInputSchema = z.object({
  action: SleepReviewActionSchema.describe(
    "Review action: list, approve, reject, approve_safe, or revert",
  ),
  status: z
    .enum(["pending", "all"])
    .optional()
    .describe("Filter proposals by status for action='list' (default 'pending')"),
  kind: SleepReviewKindFilterSchema.optional().describe(
    "Filter proposals by kind for action='list' (merge, conflict, promote, stale, link, rewrite, archive, or aliases dedupe/contradiction)",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SLEEP_PROPOSALS_LIMIT)
    .optional()
    .describe("Maximum proposals to return for action='list' (default 50, max 200)"),
  proposal_id: z
    .string()
    .optional()
    .describe("Target proposal concept id (required for approve, reject, revert)"),
  edited_body: z
    .string()
    .optional()
    .describe("Optional replacement body before approving (action='approve')"),
  edited_title: z
    .string()
    .optional()
    .describe("Optional replacement title before approving (action='approve')"),
  note: z.string().optional().describe("Optional decision note (action='approve')"),
  reason: z.string().optional().describe("Optional rejection reason (action='reject')"),
  proposal_ids: z
    .array(z.string())
    .optional()
    .describe(
      "Optional subset of proposal ids to consider for action='approve_safe' (only safe, non-human-protected, non-conflict proposals are ever approved)",
    ),
  log: z.string().optional().describe("Optional revert log message (action='revert')"),
});

export const SleepReviewOutputSchema = z.union([
  SleepBriefOutputSchema,
  SleepApproveOutputSchema,
  SleepRejectOutputSchema,
  SleepApproveSafeOutputSchema,
  SleepRevertOutputSchema,
]);

// --- Sleeper tools (exposed only to actors with the 'sleeper' role) ---

export const CandidateRefSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string().optional(),
  draft: z.boolean(),
  salience: z.number().min(0).max(1),
  reads_since_sleep: z.number().int().nonnegative(),
  updated_at: z.string(),
});

export const NearDuplicateCandidateSchema = z.object({
  a: z.string(),
  b: z.string(),
  a_draft: z.boolean(),
  b_draft: z.boolean(),
  similarity: z.number().min(0).max(1),
});

export const BrokenLinkCandidateSchema = z.object({
  src: z.string(),
  dst: z.string(),
  src_draft: z.boolean(),
});

export const ScratchCandidateSchema = z.object({
  ref: z.string(),
  actor: z.string(),
  scope: z.enum(["agent", "task"]),
  task_id: z.string().optional(),
  key: z.string(),
  value: z.string(),
  value_chars: z.number().int().nonnegative(),
  updated_at: z.string(),
});

export const DreamPacketSchema = z.object({
  changed: z.array(CandidateRefSchema),
  near_duplicates: z.array(NearDuplicateCandidateSchema),
  orphans: z.array(CandidateRefSchema),
  broken_links: z.array(BrokenLinkCandidateSchema),
  hot: z.array(CandidateRefSchema),
  stale: z.array(CandidateRefSchema),
  cold: z.array(CandidateRefSchema),
  scratch_candidates: z.array(ScratchCandidateSchema).optional(),
});

export const SleepLimitsSchema = z.object({
  max_ops: z.number().int().positive(),
  protect: z.enum(["human", "none"]),
});

export const SleepBeginInputSchema = z.object({
  lease_seconds: z
    .number()
    .int()
    .min(MIN_SLEEP_LEASE_SECONDS)
    .max(MAX_SLEEP_LEASE_SECONDS)
    .optional()
    .describe("Sleep lease duration in seconds (default 1800, range 60..86400)"),
  max_candidates: z
    .number()
    .int()
    .min(MIN_MAX_CANDIDATES)
    .max(MAX_MAX_CANDIDATES)
    .optional()
    .describe("Maximum candidates per dream packet section (default 25, range 1..200)"),
});

export const SleepBeginOutputSchema = z.object({
  sleep_id: z.number().int().positive(),
  since_change: z.string(),
  packet: DreamPacketSchema,
  limits: SleepLimitsSchema,
  reads_scratch: z.boolean(),
});

export const SleepRewriteOpSchema = z.object({
  op: z.literal("rewrite"),
  id: z.string().describe("Target concept id"),
  expected_version: z.number().int().describe("Expected current version of the concept"),
  body: z.string().optional().describe("Replacement Markdown body"),
  title: z.string().optional().describe("Replacement title"),
  description: z.string().optional().describe("Replacement description"),
  tags: z.array(z.string()).optional().describe("Replacement tags"),
  status: ConceptStatusSchema.optional().describe(
    "Optional status (sleep ops never publish or archive drafts)",
  ),
  why: z.string().describe("Short explanation recorded in the dream journal"),
});

export const SleepMergeOpSchema = z.object({
  op: z.literal("merge"),
  from: z.string().describe("Source concept id to archive with merged_into"),
  into: z.string().describe("Destination concept id that receives the merged body"),
  body: z.string().describe("New merged Markdown body for the destination concept"),
  why: z.string().describe("Short explanation recorded in the dream journal"),
});

export const SleepLinkOpSchema = z.object({
  op: z.literal("link"),
  src: z.string().describe("Source concept id of an existing link"),
  dst: z.string().describe("Target concept id of an existing link"),
  weight: z.number().describe("Link weight in 0..1"),
  kind: z.string().optional().describe("Optional link kind (e.g. supersedes, depends_on)"),
  why: z.string().optional().describe("Short explanation recorded in the dream journal"),
});

export const SleepSalienceOpSchema = z.object({
  op: z.literal("salience"),
  id: z.string().describe("Target concept id"),
  value: z.number().describe("Salience score in 0..1"),
  why: z.string().optional().describe("Short explanation recorded in the dream journal"),
});

export const SleepArchiveOpSchema = z.object({
  op: z.literal("archive"),
  id: z.string().describe("Target concept id to archive (never deleted)"),
  why: z.string().describe("Short explanation recorded in the dream journal"),
});

export const SleepRetagOpSchema = z.object({
  op: z.literal("retag"),
  id: z.string().describe("Target concept id"),
  tags: z.array(z.string()).describe("Replacement tag list"),
  why: z.string().optional().describe("Short explanation recorded in the dream journal"),
});

export const SleepDescribeSectionOpSchema = z.object({
  op: z.literal("describe_section"),
  path: z.string().describe("Folder path (e.g. 'company' or 'projects/acme')"),
  description: z.string().describe("Section description shown in orient and index.md"),
  why: z.string().optional().describe("Short explanation recorded in the dream journal"),
});

export const SleepPromoteOpSchema = z.object({
  op: z.literal("promote"),
  scratch_ref: z.string().describe("Opaque scratch candidate ref from sleep_begin"),
  id: z.string().describe("New target concept id (must not already exist as a live concept)"),
  title: z.string().optional().describe("Optional title for the new draft concept"),
  type: z.string().optional().describe("Optional OKF concept type (default 'Concept')"),
  description: z.string().optional().describe("Optional short description"),
  tags: z.array(z.string()).optional().describe("Optional tags"),
  body: z
    .string()
    .optional()
    .describe("Optional Markdown body (defaults to the scratch entry value)"),
  why: z.string().describe("Short explanation recorded in the dream journal"),
});

export const SleepProposalKindSchema = z.enum(SLEEP_PROPOSAL_KINDS);

export const SleepProposeOpSchema = z.object({
  op: z.literal("propose"),
  id: z
    .string()
    .describe("New draft proposal concept id starting with 'sleep/proposals/' (must not exist)"),
  proposal_kind: SleepProposalKindSchema.describe("Kind of consolidation proposal"),
  targets: z
    .array(z.string())
    .min(1)
    .describe("Distinct target concept ids (>= 2 for dedupe/contradiction, >= 1 for stale)"),
  title: z.string().describe("Human-readable proposal title"),
  body: z.string().describe("Markdown rationale and suggested resolution/diff"),
  proposed_body: z
    .string()
    .optional()
    .describe("Optional proposed merged/replacement Markdown body"),
  proposed_tags: z.array(z.string()).optional().describe("Optional proposed tags"),
  merge_from: z.string().optional().describe("Optional source concept id to merge from"),
  merge_into: z.string().optional().describe("Optional destination concept id to merge into"),
  why: z.string().describe("Short explanation recorded in the dream journal"),
});

export const SleepOpSchema = z.discriminatedUnion("op", [
  SleepRewriteOpSchema,
  SleepMergeOpSchema,
  SleepLinkOpSchema,
  SleepSalienceOpSchema,
  SleepArchiveOpSchema,
  SleepRetagOpSchema,
  SleepDescribeSectionOpSchema,
  SleepPromoteOpSchema,
  SleepProposeOpSchema,
]);

export const SleepApplyInputSchema = z.object({
  sleep_id: z.number().int().positive().describe("Running sleep cycle id from sleep_begin"),
  ops: z.array(SleepOpSchema).describe("Operations to validate and stage for commit on sleep_end"),
});

export const SleepOpRejectionCodeSchema = z.enum(SLEEP_OP_REJECTION_CODES);

export const SleepRejectedOpSchema = z.object({
  index: z.number().int().nonnegative(),
  code: SleepOpRejectionCodeSchema,
  message: z.string(),
});

export const SleepApplyOutputSchema = z.object({
  staged: z.number().int().nonnegative(),
  rejected: z.array(SleepRejectedOpSchema),
  ops_left: z.number().int().nonnegative(),
  drafted: z.array(z.number().int().nonnegative()).optional(),
});

export const SleepEndInputSchema = z.object({
  sleep_id: z.number().int().positive().describe("Running sleep cycle id from sleep_begin"),
  commit: z.boolean().describe("True to commit staged ops in one change; false to abort"),
  summary: z.string().describe("Markdown summary written to the dream journal concept"),
});

export const SleepConflictSchema = z.object({
  op_index: z.number().int().nonnegative(),
  id: z.string(),
});

export const SleepEndOutputSchema = z.object({
  state: z.enum(["committed", "aborted"]),
  change_id: z.string().optional(),
  report_id: z.string().optional(),
  applied: z.number().int().nonnegative(),
  conflicts: z.array(SleepConflictSchema),
});

// --- Tool registry & MCP JSON Schema generation ---

export const TOOL_NAMES = [
  "orient",
  "search",
  "read",
  "write",
  "concept_list",
  "project_list",
  "project_create",
  "project_roadmap",
  "task_list",
  "task_create",
  "task_claim",
  "task_update",
  "agent_coordination",
  "task_handoff",
  "task_propose_done",
  "task_reorder",
  "inbox",
  "scratch",
  "history",
  "diff",
  "changes",
  "revert",
  "tag",
  "events",
  "actors",
  "export",
  "sleep_review",
  "okf_import",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * Read-only tools allowed for anonymous callers in `public-read` mode.
 * Deny-by-default: any tool not listed here (including future tools) is rejected
 * with `PUBLIC_READ_ONLY` for anonymous visitors.
 */
export const PUBLIC_READ_TOOLS = [
  "orient",
  "search",
  "read",
  "history",
  "diff",
  "concept_list",
  "project_list",
  "project_roadmap",
  "task_list",
  "agent_coordination",
  "changes",
  "events",
  "actors",
] as const satisfies readonly ToolName[];

export type PublicReadToolName = (typeof PUBLIC_READ_TOOLS)[number];

const PUBLIC_READ_TOOL_SET: ReadonlySet<string> = new Set(PUBLIC_READ_TOOLS);

/** Returns true iff `name` is in the anonymous `public-read` tool allow-list. */
export function isPublicReadTool(name: string): name is PublicReadToolName {
  return PUBLIC_READ_TOOL_SET.has(name);
}

/** Standard error message for anonymous write/disallowed requests in `public-read` mode. */
export const PUBLIC_READ_ONLY_MESSAGE =
  "This is a read-only public desk. Writes need 'Authorization: Bearer <token>'.";

export interface McpToolAnnotations {
  readonly title: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

function readOnlyAnnotations(title: string): McpToolAnnotations {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

function writeAnnotations(title: string, idempotentHint = false): McpToolAnnotations {
  return {
    title,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint,
    openWorldHint: false,
  };
}

function destructiveAnnotations(title: string): McpToolAnnotations {
  return {
    title,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  };
}

export interface ToolContract<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly input: TInput;
  readonly output: TOutput;
  readonly annotations: McpToolAnnotations;
}

export const TOOL_CONTRACTS = {
  orient: {
    name: "orient",
    title: "Orient on Desk",
    description:
      "Start here. Returns knowledge sections (top-level and nested) with concept counts and descriptions, your open/claimed tasks, inbox cursor, and recent changes.",
    input: OrientInputSchema,
    output: OrientOutputSchema,
    annotations: readOnlyAnnotations("Orient on Desk"),
  },
  search: {
    name: "search",
    title: "Search Concepts",
    description:
      "Search knowledge concepts (word + trigram lexical fusion). Supports type, tags, folder prefix, drafts, and as_of time travel.",
    input: SearchInputSchema,
    output: SearchOutputSchema,
    annotations: readOnlyAnnotations("Search Concepts"),
  },
  read: {
    name: "read",
    title: "Read Concepts",
    description:
      "Read up to 20 concepts by id with optional backlinks and as_of time travel. Missing ids are reported separately.",
    input: ReadInputSchema,
    output: ReadOutputSchema,
    annotations: readOnlyAnnotations("Read Concepts"),
  },
  write: {
    name: "write",
    title: "Write Concept",
    description:
      "Create or update a knowledge concept. Omit expected_version to create; pass current version to update. Use project_create/task_create for projects and tasks.",
    input: WriteInputSchema,
    output: WriteOutputSchema,
    annotations: writeAnnotations("Write Concept"),
  },
  concept_list: {
    name: "concept_list",
    title: "List Concepts",
    description:
      "List concepts with optional folder, type, and status filters (e.g. list drafts awaiting review or browse a folder).",
    input: ConceptListInputSchema,
    output: ConceptListOutputSchema,
    annotations: readOnlyAnnotations("List Concepts"),
  },
  project_list: {
    name: "project_list",
    title: "List Projects",
    description: "List all projects with live task counts by state.",
    input: ProjectListInputSchema,
    output: ProjectListOutputSchema,
    annotations: readOnlyAnnotations("List Projects"),
  },
  project_create: {
    name: "project_create",
    title: "Create Project",
    description:
      "Create a project concept under projects/<slug> with an optional ordered task kind hierarchy.",
    input: ProjectCreateInputSchema,
    output: ProjectCreateOutputSchema,
    annotations: writeAnnotations("Create Project"),
  },
  project_roadmap: {
    name: "project_roadmap",
    title: "Get Project Roadmap",
    description:
      "Return a project planning roadmap with epic schedules (explicit or derived), progress, blockers, overdue summary, and unscheduled tasks.",
    input: ProjectRoadmapInputSchema,
    output: ProjectRoadmapOutputSchema,
    annotations: readOnlyAnnotations("Get Project Roadmap"),
  },
  task_list: {
    name: "task_list",
    title: "List Tasks",
    description:
      "List tasks with optional project, assignee, state, status, priority, tag, q, overdue, due date range, kind, parent, and blocks filters, plus pagination (limit/offset/cursor returning total, has_more, and next_cursor; finalises expired leases).",
    input: TaskListInputSchema,
    output: TaskListOutputSchema,
    annotations: readOnlyAnnotations("List Tasks"),
  },
  task_create: {
    name: "task_create",
    title: "Create Task",
    description:
      "Create a task assigned to an agent, human, or anyone. Supports optional explicit id (normalized under tasks/) with on_conflict ('error' or idempotent 'skip'), project hierarchy (parent/kind), explicit ordering (sort_order), schedules (start_date/due_date), dependencies (depends_on), and blocking (blocks).",
    input: TaskCreateInputSchema,
    output: TaskCreateOutputSchema,
    annotations: writeAnnotations("Create Task"),
  },
  task_claim: {
    name: "task_claim",
    title: "Claim Task",
    description:
      "Atomically claim a specific ready task or the next best ready task in your queue, returning the task, linked context concepts, and your task-scoped scratchpad.",
    input: TaskClaimInputSchema,
    output: TaskClaimOutputSchema,
    annotations: writeAnnotations("Claim Task"),
  },
  task_update: {
    name: "task_update",
    title: "Update Task",
    description:
      "Update a task: release or reopen (open), complete (done with required result), cancel, comment, reassign, reparent, edit dependencies, add refs, extend lease, set/clear sort_order, start_date, due_date, priority, tags, remind_at, and recur (raw due cannot be changed via task_update).",
    input: TaskUpdateInputSchema,
    output: TaskUpdateOutputSchema,
    annotations: writeAnnotations("Update Task"),
  },
  agent_coordination: {
    name: "agent_coordination",
    title: "Get Agent Coordination Snapshot",
    description:
      "Return the multi-agent coordination snapshot: active/blocked/stale/idle agents, claimed tasks with inactivity and lease status, stale claims, and cycle-safe waiting_on dependency chains.",
    input: AgentCoordinationInputSchema,
    output: AgentCoordinationOutputSchema,
    annotations: readOnlyAnnotations("Get Agent Coordination Snapshot"),
  },
  task_handoff: {
    name: "task_handoff",
    title: "Hand Off Task",
    description:
      "Atomically reassign a task lease to another actor or release it back to the open queue in a single transaction with optimistic concurrency guards (expected_lease_owner, expected_version) and zero double-claim window.",
    input: TaskHandoffInputSchema,
    output: TaskHandoffOutputSchema,
    annotations: writeAnnotations("Hand Off Task"),
  },
  task_propose_done: {
    name: "task_propose_done",
    title: "Propose Task Completion",
    description:
      "Propose completing a task assigned to a human:* actor without changing its state. Stores a pending completion proposal for the human to approve or dismiss via CLI or Web UI, and returns a CLI command hint and Web UI URL.",
    input: TaskProposeDoneInputSchema,
    output: TaskProposeDoneOutputSchema,
    annotations: writeAnnotations("Propose Task Completion"),
  },
  task_reorder: {
    name: "task_reorder",
    title: "Reorder Tasks",
    description:
      "Atomically assign sequential sort_order values (start, start+1, ...) to an ordered list of tasks or epics in one transaction. Use this to control the explicit display order of epics and tasks.",
    input: TaskReorderInputSchema,
    output: TaskReorderOutputSchema,
    annotations: writeAnnotations("Reorder Tasks", true),
  },
  inbox: {
    name: "inbox",
    title: "Read Inbox",
    description:
      "Read new events relevant to you (assigned tasks, created tasks, unblocked tasks, comments, expired leases) since a cursor.",
    input: InboxInputSchema,
    output: InboxOutputSchema,
    annotations: readOnlyAnnotations("Read Inbox"),
  },
  scratch: {
    name: "scratch",
    title: "Manage Scratchpad",
    description:
      "Private, unversioned short-term memory per actor (agent scope with TTL or task scope returned on task_claim).",
    input: ScratchInputSchema,
    output: ScratchOutputSchema,
    annotations: destructiveAnnotations("Manage Scratchpad"),
  },
  history: {
    name: "history",
    title: "Get Concept History",
    description: "List revision history of a single concept, newest first.",
    input: HistoryInputSchema,
    output: ConceptHistoryOutputSchema,
    annotations: readOnlyAnnotations("Get Concept History"),
  },
  diff: {
    name: "diff",
    title: "Diff Concept Versions",
    description:
      "Show frontmatter changes and a unified Markdown body diff between two versions of a concept.",
    input: DiffInputSchema,
    output: DiffOutputSchema,
    annotations: readOnlyAnnotations("Diff Concept Versions"),
  },
  changes: {
    name: "changes",
    title: "List Desk Changes",
    description:
      "List recorded desk changes newest-first with optional actor, kind, and cursor pagination filters.",
    input: ChangesInputSchema,
    output: ChangesOutputSchema,
    annotations: readOnlyAnnotations("List Desk Changes"),
  },
  revert: {
    name: "revert",
    title: "Revert Change or Concept",
    description:
      "Undo a whole change ('c-<n>') or restore a concept version ('<concept-id>@<version>') as a new revert change.",
    input: RevertToolInputSchema,
    output: RevertOutputSchema,
    annotations: destructiveAnnotations("Revert Change or Concept"),
  },
  tag: {
    name: "tag",
    title: "Create Snapshot Tag",
    description: "Create an immutable named tag pointing at the latest change for time travel.",
    input: TagInputSchema,
    output: TagOutputSchema,
    annotations: writeAnnotations("Create Snapshot Tag"),
  },
  events: {
    name: "events",
    title: "List Desk Events",
    description:
      "List recorded desk events newest-first (e.g. task comments and activity) with optional concept_id and kind filters.",
    input: EventsInputSchema,
    output: EventsOutputSchema,
    annotations: readOnlyAnnotations("List Desk Events"),
  },
  actors: {
    name: "actors",
    title: "List Actors",
    description:
      "List registered actors (id, kind, name, whether a token is configured, and creation time; never exposes tokens or hashes).",
    input: ActorsInputSchema,
    output: ActorsOutputSchema,
    annotations: readOnlyAnnotations("List Actors"),
  },
  export: {
    name: "export",
    title: "Export OKF Bundle",
    description:
      "Export the desk as an OKF bundle (.tar.gz archive, base64-encoded), matching GET /api/v1/export. Supports optional as_of time travel and include_drafts.",
    input: ExportInputSchema,
    output: ExportOutputSchema,
    annotations: readOnlyAnnotations("Export OKF Bundle"),
  },
  sleep_review: {
    name: "sleep_review",
    title: "Review Sleep Proposals",
    description:
      "Review and decide Morning Brief sleep consolidation proposals: list pending/all proposals with diffs and evidence, approve (with optional edited body/title), reject without touching concepts, bulk approve_safe (never approving human-protected or conflict proposals), or atomically revert an approved proposal.",
    input: SleepReviewInputSchema,
    output: SleepReviewOutputSchema,
    annotations: destructiveAnnotations("Review Sleep Proposals"),
  },
  okf_import: {
    name: "okf_import",
    title: "Import OKF Bundle",
    description:
      "Atomically import an OKF bundle (projects, tasks with explicit ids/hierarchy/deps/refs, and knowledge concepts) in a single transaction. Defaults to conflict_policy='skip_existing' to protect closed tasks and results; supports dry_run preview.",
    input: OkfImportInputSchema,
    output: OkfImportOutputSchema,
    annotations: destructiveAnnotations("Import OKF Bundle"),
  },
} as const satisfies Record<ToolName, ToolContract>;

export type ToolInput<T extends ToolName> = z.infer<(typeof TOOL_CONTRACTS)[T]["input"]>;
export type ToolOutput<T extends ToolName> = z.infer<(typeof TOOL_CONTRACTS)[T]["output"]>;

export interface McpJsonSchema extends Record<string, unknown> {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
}

export interface McpToolDefinition {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: McpJsonSchema;
  annotations: McpToolAnnotations;
}

/** Converts a zod object schema into an MCP-compatible JSON Schema (draft 2020-12). */
export function toMcpJsonSchema(schema: z.ZodType): McpJsonSchema {
  const raw = z.toJSONSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = raw;
  return rest as McpJsonSchema;
}

/** Generates the ordered list of all 28 standard MCP tool definitions and their JSON Schemas. */
export function generateMcpTools(): McpToolDefinition[] {
  return TOOL_NAMES.map((name) => {
    const contract = TOOL_CONTRACTS[name];
    return {
      name: contract.name,
      title: contract.title,
      description: contract.description,
      inputSchema: toMcpJsonSchema(contract.input),
      annotations: { ...contract.annotations },
    };
  });
}

// --- Sleeper tool registry (separate from the 28 standard tools) ---

export const SLEEPER_TOOL_NAMES = ["sleep_begin", "sleep_apply", "sleep_end"] as const;

export type SleeperToolName = (typeof SLEEPER_TOOL_NAMES)[number];

export interface SleeperToolContract<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> {
  readonly name: SleeperToolName;
  readonly title: string;
  readonly description: string;
  readonly input: TInput;
  readonly output: TOutput;
  readonly annotations: McpToolAnnotations;
}

export const SLEEPER_TOOL_CONTRACTS = {
  sleep_begin: {
    name: "sleep_begin",
    title: "Begin Sleep Cycle",
    description:
      "Start a sleep cycle and compute the deterministic dream packet of consolidation candidates since the last committed sleep. Requires the sleeper role.",
    input: SleepBeginInputSchema,
    output: SleepBeginOutputSchema,
    annotations: writeAnnotations("Begin Sleep Cycle"),
  },
  sleep_apply: {
    name: "sleep_apply",
    title: "Stage Sleep Operations",
    description:
      "Validate and stage consolidation operations (rewrite, merge, link, salience, archive, retag, describe_section, promote, propose) for a running sleep cycle. Nothing becomes visible until sleep_end commits. Requires the sleeper role.",
    input: SleepApplyInputSchema,
    output: SleepApplyOutputSchema,
    annotations: writeAnnotations("Stage Sleep Operations"),
  },
  sleep_end: {
    name: "sleep_end",
    title: "Commit or Abort Sleep Cycle",
    description:
      "Commit all non-conflicting staged sleep operations and a draft dream journal in one atomic change (commit=true), or abort the sleep cycle without modifying the desk (commit=false). Requires the sleeper role.",
    input: SleepEndInputSchema,
    output: SleepEndOutputSchema,
    annotations: destructiveAnnotations("Commit or Abort Sleep Cycle"),
  },
} as const satisfies Record<SleeperToolName, SleeperToolContract>;

export type SleeperToolInput<T extends SleeperToolName> = z.infer<
  (typeof SLEEPER_TOOL_CONTRACTS)[T]["input"]
>;
export type SleeperToolOutput<T extends SleeperToolName> = z.infer<
  (typeof SLEEPER_TOOL_CONTRACTS)[T]["output"]
>;

export interface McpSleeperToolDefinition {
  name: SleeperToolName;
  title: string;
  description: string;
  inputSchema: McpJsonSchema;
  annotations: McpToolAnnotations;
}

/** Generates the ordered list of sleeper-only MCP tool definitions and their JSON Schemas. */
export function generateSleeperMcpTools(): McpSleeperToolDefinition[] {
  return SLEEPER_TOOL_NAMES.map((name) => {
    const contract = SLEEPER_TOOL_CONTRACTS[name];
    return {
      name: contract.name,
      title: contract.title,
      description: contract.description,
      inputSchema: toMcpJsonSchema(contract.input),
      annotations: { ...contract.annotations },
    };
  });
}
