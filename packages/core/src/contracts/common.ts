import { z } from "zod";
import { CONCEPT_STATUSES } from "../frontmatter.js";
import { SCRATCH_OPS } from "../scratch/scratch-service.js";
import { TASK_STATUS_FILTERS, TASK_TABS } from "../tasks/schedule.js";
import { MAX_SORT_ORDER, MIN_SORT_ORDER, PROJECT_STATES, TASK_STATES } from "../tasks/types.js";

export const ConceptStatusSchema = z.enum(CONCEPT_STATUSES);
export const TaskStateNameSchema = z.enum(TASK_STATES);
export const ProjectStateNameSchema = z.enum(PROJECT_STATES);
export const ScratchOpSchema = z.enum(SCRATCH_OPS);
export const ScheduleSourceSchema = z.enum(["explicit", "derived", "none"]);
export const TaskStatusFilterSchema = z.enum(TASK_STATUS_FILTERS);
export const TaskTabSchema = z.enum(TASK_TABS);

export const TaskTabCountsSchema = z.object({
  needs_you: z.number().int().nonnegative(),
  waiting_on_agents: z.number().int().nonnegative(),
  created_by_me: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  all: z.number().int().nonnegative(),
});

export const TaskDerivedScheduleSchema = z.object({
  effective_start_date: z.string().optional(),
  effective_due_date: z.string().optional(),
  schedule_source: ScheduleSourceSchema,
  is_overdue: z.boolean(),
  is_due_today: z.boolean(),
  days_overdue: z.number().int().positive().optional(),
});

/** Documented desk event kinds (docs/spec.md "Events"). */
export const EVENT_KINDS = [
  "concept.written",
  "concept.status_changed",
  "change.reverted",
  "project.created",
  "task.created",
  "task.assigned",
  "task.claimed",
  "task.released",
  "task.reopened",
  "task.handed_off",
  "task.blocked",
  "task.unblocked",
  "task.commented",
  "task.ready",
  "task.done",
  "task.done_proposed",
  "task.closure_approved",
  "task.closure_dismissed",
  "task.cancelled",
  "task.reordered",
  "task.due",
  "task.remind",
  "task.recurred",
  "lease.expired",
  "sleep.due",
  "sleep.committed",
  "sleep.aborted",
  "sleep.proposal.approved",
  "sleep.proposal.rejected",
  "sleep.proposal.reverted",
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];
export const EventKindSchema = z.enum(EVENT_KINDS);

/** Payload carried by `sleep.due` events emitted by the scheduler. */
export const SleepDuePayloadSchema = z.object({
  reason: z.enum(["every", "after"]),
  changes_since: z.number().int().nonnegative(),
  last_sleep_at: z.string().nullable(),
});
export type SleepDuePayload = z.infer<typeof SleepDuePayloadSchema>;

export const TaskRefSchema = z.object({
  type: z.string().min(1).describe("Reference type, e.g. 'pr', 'branch', 'commit', 'doc'"),
  url: z.string().optional().describe("External URL for the reference"),
  name: z.string().optional().describe("Human-readable label or identifier"),
});

export const TaskRollupSchema = z.object({
  total: z.number().int().nonnegative(),
  by_state: z.object({
    open: z.number().int().nonnegative(),
    claimed: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    done: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
  }),
  percent_done: z.number().min(0).max(100),
});

export const ProposedClosureSchema = z.object({
  result: z.string(),
  comment: z.string().optional(),
  proposed_by: z.string(),
  proposed_at: z.string(),
});

export const TaskFieldsSchema = z.object({
  kind: z.string(),
  state: TaskStateNameSchema,
  assignee: z.string().optional(),
  created_by: z.string(),
  project: z.string().optional(),
  parent: z.string().optional(),
  blocks: z.string().optional(),
  depends_on: z.array(z.string()),
  priority: z.number().int().min(0).max(3),
  sort_order: z.number().int().min(MIN_SORT_ORDER).max(MAX_SORT_ORDER).optional(),
  start_date: z.string().optional(),
  due: z.string().optional(),
  due_date: z.string().optional(),
  remind_at: z.string().optional(),
  recur: z.string().optional(),
  refs: z.array(TaskRefSchema),
  result: z.string().optional(),
  proposed_closure: ProposedClosureSchema.optional(),
  ready: z.boolean(),
  lease_owner: z.string().optional(),
  lease_until: z.string().optional(),
  children: TaskRollupSchema.optional(),
});

export const ProjectFieldsSchema = z.object({
  state: ProjectStateNameSchema,
  owner: z.string().optional(),
  kinds: z.array(z.string()),
});

export const ConceptSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  resource: z.string().optional(),
  tags: z.array(z.string()),
  timestamp: z.string().optional(),
  extra: z.record(z.string(), z.unknown()),
  body: z.string(),
  status: ConceptStatusSchema,
  author: z.string().optional(),
  version: z.number().int().min(1),
  updated_at: z.string(),
  links: z.array(z.string()),
  backlinks: z.array(z.string()).optional(),
  task: TaskFieldsSchema.optional(),
  project: ProjectFieldsSchema.optional(),
});

export const TaskSummarySchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  state: TaskStateNameSchema,
  kind: z.string(),
  priority: z.number().int().min(0).max(3),
  ready: z.boolean(),
  project: z.string().optional(),
  due: z.string().optional(),
  lease_until: z.string().optional(),
});

export const BlockerSummarySchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  state: TaskStateNameSchema,
  assignee: z.string().optional(),
  claimed_by: z.string().optional(),
});

export const WaitingOnTaskSchema = TaskSummarySchema.extend({
  blockers: z.array(BlockerSummarySchema),
});

export const OrientSectionSchema = z.object({
  path: z.string(),
  concepts: z.number().int().nonnegative(),
  description: z.string().optional(),
});

export const OrientGettingStartedNextStepSchema = z.object({
  id: z.enum(["connect_agent", "import_docs"]),
  label: z.string(),
  command: z.string(),
  hint: z.string(),
});

export const OrientGettingStartedSchema = z.object({
  connected_agents: z.number().int().nonnegative(),
  connected_agent_ids: z.array(z.string()),
  imported_docs: z.number().int().nonnegative(),
  total_concepts: z.number().int().nonnegative(),
  open_blockers: z.number().int().nonnegative(),
  steps: z.object({
    connect_agent: z.boolean(),
    import_docs: z.boolean(),
  }),
  next_step: OrientGettingStartedNextStepSchema,
});

export const OrientKeyConceptSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string().optional(),
  updated_at: z.string(),
  score: z.number(),
  stale: z.boolean(),
  needs_confirmation: z.boolean(),
  verified_at: z.string().optional(),
});

export const OrientSleepBriefSchema = z.object({
  sleeper_configured: z.boolean(),
  pending_proposals: z.number().int().nonnegative(),
  safe_proposals: z.number().int().nonnegative(),
  last_sleep_at: z.string().nullable(),
  last_sleep_id: z.number().int().positive().optional(),
});

export const RecentChangeSchema = z.object({
  id: z.string(),
  title: z.string(),
  at: z.string(),
  author: z.string(),
});

export const SearchHitSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  snippet: z.string(),
  score: z.number(),
  stale: z.boolean().optional(),
  needs_confirmation: z.boolean().optional(),
  verified_at: z.string().optional(),
});

export const InboxEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  at: z.string(),
  kind: z.string(),
  concept_id: z.string(),
  actor: z.string(),
  summary: z.string(),
});

export const ScratchKeySummarySchema = z.object({
  key: z.string(),
  updated_at: z.string(),
  expires_at: z.string().optional(),
});

export const ScratchUsageSchema = z.object({
  bytes: z.number().int().nonnegative(),
  keys: z.number().int().nonnegative(),
  max_bytes: z.number().int().nonnegative(),
  max_keys: z.number().int().nonnegative(),
});

/**
 * Strips properties whose value is `undefined` so zod-parsed objects satisfy
 * TypeScript's `exactOptionalPropertyTypes` when passed to core services.
 */
export function stripUndefined<T extends Record<string, unknown>>(
  input: T,
): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}
