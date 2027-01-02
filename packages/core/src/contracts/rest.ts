import { z } from "zod";
import {
  DEFAULT_HEALTH_LIMIT,
  DEFAULT_HEAT_WINDOW,
  DEFAULT_ISLAND_MAX_SIZE,
  DEFAULT_LAST_NIGHT_LIMIT,
  HEAT_WINDOWS,
  MAX_HEALTH_LIMIT,
  MAX_ISLAND_MAX_SIZE,
  MAX_LAST_NIGHT_LIMIT,
  MIN_ISLAND_MAX_SIZE,
} from "../graph/graph-modes.js";
import { DEFAULT_GRAPH_LIMIT, MAX_GRAPH_LIMIT, MAX_LOCAL_DEPTH } from "../graph/graph-service.js";
import { MAX_SLEEP_PROPOSALS_LIMIT } from "../sleep/review.js";
import { AclAccessSchema, AclRuleSchema } from "./acl.js";
import {
  ConceptStatusSchema,
  ProposedClosureSchema,
  SearchHitSchema,
  TaskStateNameSchema,
} from "./common.js";
import {
  ActorSummarySchema,
  ActorsOutputSchema,
  AgentCoordinationInputSchema,
  AgentCoordinationItemSchema,
  AgentCoordinationOutputSchema,
  AgentCoordinationSummarySchema,
  ChangeKindSchema,
  ChangeSummarySchema,
  ChangesInputSchema,
  ChangesOutputSchema,
  ClaimedTaskSnapshotSchema,
  ConceptHistoryOutputSchema,
  ConceptListInputSchema,
  ConceptListItemSchema,
  ConceptListOutputSchema,
  DiffOutputSchema,
  EventItemSchema,
  EventsInputSchema,
  EventsOutputSchema,
  FieldChangeSchema,
  HistoryEntrySchema,
  OrientOutputSchema,
  ProjectListOutputSchema,
  ProjectRoadmapEpicSchema,
  ProjectRoadmapInputSchema,
  ProjectRoadmapOutputSchema,
  ProjectSummarySchema,
  ProjectTaskCountsSchema,
  RevertOutputSchema,
  RevertToolInputSchema,
  RoadmapItemSchema,
  SearchInputSchema,
  SearchOutputSchema,
  SleepApproveOutputSchema,
  SleepApproveSafeOutputSchema,
  SleepBriefOutputSchema,
  SleepOpSchema,
  SleepRejectOutputSchema,
  SleepRevertOutputSchema,
  SleepReviewKindFilterSchema,
  TagInputSchema,
  TagOutputSchema,
  TaskHandoffActionSchema,
  TaskHandoffInputSchema,
  TaskHandoffOutputSchema,
  TaskLatestCommentSchema,
  TaskListInputSchema,
  TaskListItemSchema,
  TaskListOutputSchema,
  TaskProposeDoneInputSchema,
  TaskProposeDoneOutputSchema,
  TaskUpdateInputSchema,
  WaitingChainNodeSchema,
  WaitingChainSchema,
  WriteInputSchema,
} from "./tools.js";

/** PUT /api/v1/concepts/{id} request body (id comes from URL path; expected_version may also come from If-Match). */
export const RestWriteBodySchema = WriteInputSchema.omit({ id: true });

/** PATCH /api/v1/tasks/{id} request body (id comes from URL path). */
export const RestTaskUpdateBodySchema = TaskUpdateInputSchema.omit({ id: true });

/** POST /api/v1/tasks/{id}/handoff request body (id comes from URL path). */
export const RestTaskHandoffBodySchema = TaskHandoffInputSchema.omit({ id: true });

/** POST /api/v1/tasks/{id}/propose-closure request body (id comes from URL path). */
export const RestTaskProposeClosureBodySchema = TaskProposeDoneInputSchema.omit({ id: true });

/** POST /api/v1/tasks/{id}/approve-closure request body (optional result and comment override). */
export const RestTaskApproveClosureBodySchema = z.object({
  result: z.string().optional(),
  comment: z.string().optional(),
});

export const TaskApproveClosureOutputSchema = z.object({
  id: z.string(),
  state: z.literal("done"),
  result: z.string(),
  comment: z.string().optional(),
  approved_by: z.string(),
  proposed_by: z.string(),
  version: z.number().int().min(1),
  unblocked_parent: z.string().optional(),
});

/** POST /api/v1/tasks/{id}/dismiss-closure request body (optional reason). */
export const RestTaskDismissClosureBodySchema = z.object({
  reason: z.string().optional(),
});

export const TaskDismissClosureOutputSchema = z.object({
  id: z.string(),
  state: TaskStateNameSchema,
  dismissed_by: z.string(),
  proposed_by: z.string(),
  version: z.number().int().min(1),
});

/** POST /api/v1/tasks/{id}/done request body (optional result). */
export const RestTaskDoneBodySchema = z.object({
  result: z.string().optional(),
});

export const TaskCompleteHumanOutputSchema = z.object({
  id: z.string(),
  state: z.literal("done"),
  result: z.string(),
  completed_by: z.string(),
  proposed_by: z.string().optional(),
  version: z.number().int().min(1),
  unblocked_parent: z.string().optional(),
});

/** GET /api/v1/tasks/{id}/proposal response body. */
export const TaskProposalResponseSchema = z.object({
  id: z.string(),
  state: TaskStateNameSchema,
  assignee: z.string().optional(),
  proposed_closure: ProposedClosureSchema.nullable(),
});

/** GET /api/v1/agents/coordination query parameters. */
export const RestAgentCoordinationQuerySchema = AgentCoordinationInputSchema;

/** GET /api/v1/projects/{id}/roadmap query params (project id comes from URL path). */
export const RestProjectRoadmapQuerySchema = ProjectRoadmapInputSchema.omit({ project: true });

/** POST /api/v1/changes/{target}/revert request body (target comes from URL path). */
export const RevertInputSchema = RevertToolInputSchema.omit({ target: true });

/** PATCH /api/v1/sleeps/{id} request body for staging ops (`sleep_apply`). */
export const RestSleepApplyBodySchema = z
  .object({
    ops: z.array(SleepOpSchema),
  })
  .strict();

/** PATCH /api/v1/sleeps/{id} request body for committing or aborting (`sleep_end`). */
export const RestSleepEndBodySchema = z
  .object({
    end: z
      .object({
        commit: z.boolean(),
        summary: z.string(),
      })
      .strict(),
  })
  .strict();

/** PATCH /api/v1/sleeps/{id} request body: either `{ ops: [...] }` (apply) or `{ end: { commit, summary } }` (end). */
export const RestSleepPatchBodySchema = z.union([RestSleepApplyBodySchema, RestSleepEndBodySchema]);

// --- Morning Brief & Sleep Review REST contracts ---

export const RestSleepBriefQuerySchema = z.object({
  status: z.enum(["pending", "all"]).optional(),
  kind: SleepReviewKindFilterSchema.optional(),
  limit: z.number().int().min(1).max(MAX_SLEEP_PROPOSALS_LIMIT).optional(),
});

export const RestSleepProposalApproveBodySchema = z
  .object({
    body: z.string().optional(),
    edited_body: z.string().optional(),
    title: z.string().optional(),
    edited_title: z.string().optional(),
    note: z.string().optional(),
  })
  .strict();

export const RestSleepProposalRejectBodySchema = z
  .object({
    reason: z.string().optional(),
  })
  .strict();

export const RestSleepProposalBulkApproveBodySchema = z
  .object({
    proposal_ids: z.array(z.string()).optional(),
    only_safe: z.boolean().optional(),
  })
  .strict();

export const RestSleepProposalRevertBodySchema = z
  .object({
    log: z.string().optional(),
  })
  .strict();

export const RestSleepRunBodySchema = z
  .object({
    dry_run: z.boolean().optional(),
    focus: z.array(z.string()).optional(),
    max_items: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export const SleepRunOutputSchema = z.object({
  status: z.enum(["completed", "dry_run", "nothing_to_do"]),
  sleep_id: z.number().int().positive().optional(),
  change_id: z.string().optional(),
  report_id: z.string().optional(),
  applied: z.number().int().nonnegative(),
  proposals_created: z.number().int().nonnegative(),
  summary: z.string(),
});

// Re-export shared MCP/REST schemas under their REST-oriented names (one schema per contract).
export {
  ActorSummarySchema,
  AgentCoordinationInputSchema,
  AgentCoordinationItemSchema,
  AgentCoordinationOutputSchema,
  AgentCoordinationSummarySchema,
  ChangeKindSchema,
  ChangeSummarySchema,
  ClaimedTaskSnapshotSchema,
  ConceptHistoryOutputSchema,
  ConceptListItemSchema,
  DiffOutputSchema,
  EventItemSchema,
  FieldChangeSchema,
  HistoryEntrySchema,
  ProjectRoadmapEpicSchema,
  ProjectRoadmapInputSchema,
  ProjectRoadmapOutputSchema,
  ProjectSummarySchema,
  ProjectTaskCountsSchema,
  RevertOutputSchema,
  RoadmapItemSchema,
  SleepApproveOutputSchema,
  SleepApproveSafeOutputSchema,
  SleepBriefOutputSchema,
  SleepRejectOutputSchema,
  SleepRevertOutputSchema,
  TagInputSchema,
  TagOutputSchema,
  TaskHandoffActionSchema,
  TaskHandoffInputSchema,
  TaskHandoffOutputSchema,
  TaskLatestCommentSchema,
  TaskListItemSchema,
  TaskProposeDoneInputSchema,
  TaskProposeDoneOutputSchema,
  WaitingChainNodeSchema,
  WaitingChainSchema,
};

export const ListChangesQuerySchema = ChangesInputSchema;
export const ListChangesOutputSchema = ChangesOutputSchema;
export const ListConceptsQuerySchema = ConceptListInputSchema;
export const ListConceptsOutputSchema = ConceptListOutputSchema;
export const ListProjectsOutputSchema = ProjectListOutputSchema;
export const ListTasksQuerySchema = TaskListInputSchema;
export const ListTasksOutputSchema = TaskListOutputSchema;
export const ListEventsQuerySchema = EventsInputSchema;
export const ListEventsOutputSchema = EventsOutputSchema;
export const ListActorsOutputSchema = ActorsOutputSchema;

// --- Knowledge REST search, filter, sort, and pagination extensions (opt-in) ---

export const CONCEPT_SORTS = ["updated", "title", "reads"] as const;
export const ConceptSortSchema = z.enum(CONCEPT_SORTS);

export const SEARCH_SORTS = ["relevance", "updated", "title", "reads"] as const;
export const SearchSortSchema = z.enum(SEARCH_SORTS);

export const RestOrientQuerySchema = z.object({
  include_types: z.boolean().optional(),
});

export const OrientArchivedSectionSchema = z.object({
  path: z.string(),
  concepts: z.number().int().nonnegative(),
});

export const RestOrientOutputSchema = OrientOutputSchema.extend({
  concept_types: z.array(z.string()).optional(),
  archived_sections: z.array(OrientArchivedSectionSchema).optional(),
});

export const RestListConceptsQuerySchema = ConceptListInputSchema.extend({
  paginate: z.boolean().optional(),
  offset: z.number().int().min(0).optional(),
  sort: ConceptSortSchema.optional(),
});

export const PaginatedConceptListOutputSchema = z.object({
  concepts: z.array(ConceptListItemSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(500),
  offset: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable(),
});

export const RestSearchQuerySchema = SearchInputSchema.extend({
  paginate: z.boolean().optional(),
  offset: z.number().int().min(0).optional(),
  status: ConceptStatusSchema.optional(),
  sort: SearchSortSchema.optional(),
});

export const PaginatedSearchHitSchema = SearchHitSchema.extend({
  status: ConceptStatusSchema,
  updated_at: z.string(),
  version: z.number().int().min(1),
});

export const PaginatedSearchOutputSchema = z.object({
  hits: z.array(PaginatedSearchHitSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(50),
  offset: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable(),
});

export const RestSearchOutputUnionSchema = z.union([
  SearchOutputSchema,
  PaginatedSearchOutputSchema,
]);

export const RestListConceptsOutputUnionSchema = z.union([
  ListConceptsOutputSchema,
  PaginatedConceptListOutputSchema,
]);

// --- Graph (REST / Web UI only, never exposed as an MCP tool) ---

export const GraphQuerySchema = z.object({
  center: z.string().optional(),
  depth: z.number().int().min(1).max(MAX_LOCAL_DEPTH).optional(),
  as_of: z.string().optional(),
  folders: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_GRAPH_LIMIT).optional(),
});

export const GraphNodeSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  type: z.string(),
  folder: z.string(),
  status: ConceptStatusSchema,
  salience: z.number().min(0).max(1),
  reads: z.number().int().nonnegative(),
  degree: z.number().int().nonnegative(),
  orphan: z.boolean(),
  kind: z.literal("task").optional(),
  project_id: z.string().nullable().optional(),
  project_title: z.string().optional(),
});

export const GraphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  weight: z.number().min(0).max(1),
  kind: z.string().optional(),
  label: z.string().optional(),
});

export const GraphOutputSchema = z.object({
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
  truncated: z.boolean(),
  total_nodes: z.number().int().nonnegative(),
  as_of: z.string().optional(),
  folders: z.array(z.string()),
  types: z.array(z.string()),
  salience_ready: z.boolean(),
});

export const GRAPH_DEFAULT_LIMIT = DEFAULT_GRAPH_LIMIT;
export const GRAPH_LAST_NIGHT_DEFAULT_LIMIT = DEFAULT_LAST_NIGHT_LIMIT;
export const GRAPH_HEALTH_DEFAULT_LIMIT = DEFAULT_HEALTH_LIMIT;
export const GRAPH_ISLAND_DEFAULT_MAX_SIZE = DEFAULT_ISLAND_MAX_SIZE;
export const GRAPH_HEAT_DEFAULT_WINDOW = DEFAULT_HEAT_WINDOW;

// --- Graph mode 1: Last night's sleep ---

export const GraphLastNightQuerySchema = z.object({
  sleep_id: z.number().int().min(1).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_LAST_NIGHT_LIMIT).optional(),
});

export const GraphLastNightNodeActionSchema = z.enum([
  "added",
  "updated",
  "archived",
  "salience_up",
  "salience_down",
]);

export const GraphLastNightEdgeActionSchema = z.enum([
  "strengthened",
  "weakened",
  "retyped",
  "added",
]);

export const GraphLastNightSleepSchema = z.object({
  id: z.number().int().min(1),
  change_id: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  report_id: z.string().optional(),
});

export const GraphLastNightNodeSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  type: z.string(),
  folder: z.string(),
  status: ConceptStatusSchema,
  action: GraphLastNightNodeActionSchema,
  version: z.number().int().min(1).optional(),
  before_salience: z.number().min(0).max(1).optional(),
  after_salience: z.number().min(0).max(1).optional(),
  salience_delta: z.number().optional(),
});

export const GraphLastNightEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  action: GraphLastNightEdgeActionSchema,
  before_weight: z.number().min(0).max(1).nullable(),
  after_weight: z.number().min(0).max(1).nullable(),
  before_kind: z.string().nullable(),
  after_kind: z.string().nullable(),
});

export const GraphLastNightSummarySchema = z.object({
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  salience_up: z.number().int().nonnegative(),
  salience_down: z.number().int().nonnegative(),
  links_changed: z.number().int().nonnegative(),
});

export const GraphLastNightOutputSchema = z.object({
  sleep: GraphLastNightSleepSchema.nullable(),
  nodes: z.array(GraphLastNightNodeSchema),
  edges: z.array(GraphLastNightEdgeSchema),
  truncated: z.boolean(),
  total_nodes: z.number().int().nonnegative(),
  summary: GraphLastNightSummarySchema,
});

// --- Graph mode 2: Health & fixes ---

export const GraphHealthQuerySchema = z.object({
  folders: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_HEALTH_LIMIT).optional(),
  island_max_size: z.number().int().min(MIN_ISLAND_MAX_SIZE).max(MAX_ISLAND_MAX_SIZE).optional(),
});

export const GraphHealthOrphanSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  type: z.string(),
  folder: z.string(),
  status: ConceptStatusSchema,
  reads: z.number().int().nonnegative(),
});

export const GraphHealthIslandNodeSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  type: z.string(),
  folder: z.string(),
  status: ConceptStatusSchema,
});

export const GraphHealthIslandSchema = z.object({
  id: z.string(),
  size: z.number().int().min(2),
  nodes: z.array(GraphHealthIslandNodeSchema),
});

export const GraphHealthDuplicateReasonSchema = z.enum([
  "same_title",
  "same_slug",
  "similar_title",
]);

export const GraphHealthDuplicateSchema = z.object({
  a: z.string(),
  b: z.string(),
  a_title: z.string().optional(),
  b_title: z.string().optional(),
  similarity: z.number().min(0).max(1),
  reason: GraphHealthDuplicateReasonSchema,
});

export const GraphHealthSummarySchema = z.object({
  total_nodes: z.number().int().nonnegative(),
  orphan_count: z.number().int().nonnegative(),
  island_count: z.number().int().nonnegative(),
  island_node_count: z.number().int().nonnegative(),
  duplicate_count: z.number().int().nonnegative(),
});

export const GraphHealthOutputSchema = z.object({
  orphans: z.array(GraphHealthOrphanSchema),
  islands: z.array(GraphHealthIslandSchema),
  duplicates: z.array(GraphHealthDuplicateSchema),
  summary: GraphHealthSummarySchema,
});

export const GraphHealthFixLinkInputSchema = z
  .object({
    action: z.literal("link"),
    source: z.string().min(1),
    target: z.string().min(1),
    label: z.string().min(1).max(200).optional(),
    message: z.string().max(500).optional(),
  })
  .strict();

export const GraphHealthFixArchiveInputSchema = z
  .object({
    action: z.literal("archive"),
    id: z.string().min(1),
    message: z.string().max(500).optional(),
  })
  .strict();

export const GraphHealthFixMergeDuplicateInputSchema = z
  .object({
    action: z.literal("merge_duplicate"),
    keep: z.string().min(1),
    archive: z.string().min(1),
    message: z.string().max(500).optional(),
  })
  .strict();

export const GraphHealthFixInputSchema = z.discriminatedUnion("action", [
  GraphHealthFixLinkInputSchema,
  GraphHealthFixArchiveInputSchema,
  GraphHealthFixMergeDuplicateInputSchema,
]);

export const GraphHealthFixLinkOutputSchema = z.object({
  action: z.literal("link"),
  change_id: z.string(),
  source: z.string(),
  target: z.string(),
  already_linked: z.boolean(),
});

export const GraphHealthFixArchiveOutputSchema = z.object({
  action: z.literal("archive"),
  change_id: z.string(),
  id: z.string(),
});

export const GraphHealthFixMergeDuplicateOutputSchema = z.object({
  action: z.literal("merge_duplicate"),
  keep: z.string(),
  archive: z.string(),
  keep_change_id: z.string().optional(),
  archive_change_id: z.string(),
});

export const GraphHealthFixOutputSchema = z.discriminatedUnion("action", [
  GraphHealthFixLinkOutputSchema,
  GraphHealthFixArchiveOutputSchema,
  GraphHealthFixMergeDuplicateOutputSchema,
]);

// --- Graph mode 3: Agent view through ACL ---

export const GraphAgentViewQuerySchema = z.object({
  actor: z.string().min(1).optional(),
  folders: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_GRAPH_LIMIT).optional(),
});

export const GraphAgentViewNodeSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  type: z.string(),
  folder: z.string(),
  status: ConceptStatusSchema,
  access: AclAccessSchema,
  matched_prefix: z.string().nullable(),
});

export const GraphAgentViewSummarySchema = z.object({
  total_nodes: z.number().int().nonnegative(),
  write_count: z.number().int().nonnegative(),
  read_count: z.number().int().nonnegative(),
  none_count: z.number().int().nonnegative(),
});

export const GraphAgentViewOutputSchema = z.object({
  actor: z.string(),
  rules: z.array(AclRuleSchema),
  nodes: z.array(GraphAgentViewNodeSchema),
  summary: GraphAgentViewSummarySchema,
  truncated: z.boolean(),
});

// --- Graph mode 4: Usage heat ---

export const GraphHeatWindowSchema = z.enum(HEAT_WINDOWS);

export const GraphHeatQuerySchema = z.object({
  window: GraphHeatWindowSchema.optional(),
  folders: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_GRAPH_LIMIT).optional(),
});

export const GraphHeatNodeSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  type: z.string(),
  folder: z.string(),
  status: ConceptStatusSchema,
  heat: z.number().min(0).max(1),
  reads: z.number().int().nonnegative(),
  window_events: z.number().int().nonnegative(),
  cited_by_tasks: z.number().int().nonnegative(),
  last_read_at: z.string().optional(),
});

export const GraphHeatOutputSchema = z.object({
  window: GraphHeatWindowSchema,
  since: z.string().optional(),
  max_raw: z.number().nonnegative(),
  nodes: z.array(GraphHeatNodeSchema),
  truncated: z.boolean(),
  total_nodes: z.number().int().nonnegative(),
});

export type GraphLastNightQueryInput = z.infer<typeof GraphLastNightQuerySchema>;
export type GraphLastNightOutput = z.infer<typeof GraphLastNightOutputSchema>;
export type GraphHealthQueryInput = z.infer<typeof GraphHealthQuerySchema>;
export type GraphHealthOutput = z.infer<typeof GraphHealthOutputSchema>;
export type GraphHealthFixContractInput = z.infer<typeof GraphHealthFixInputSchema>;
export type GraphHealthFixContractOutput = z.infer<typeof GraphHealthFixOutputSchema>;
export type GraphAgentViewQueryInput = z.infer<typeof GraphAgentViewQuerySchema>;
export type GraphAgentViewOutput = z.infer<typeof GraphAgentViewOutputSchema>;
export type GraphHeatQueryInput = z.infer<typeof GraphHeatQuerySchema>;
export type GraphHeatOutput = z.infer<typeof GraphHeatOutputSchema>;

export type RestWriteBody = z.infer<typeof RestWriteBodySchema>;
export type RestTaskUpdateBody = z.infer<typeof RestTaskUpdateBodySchema>;
export type RestTaskHandoffBody = z.infer<typeof RestTaskHandoffBodySchema>;
export type RestTaskProposeClosureBody = z.infer<typeof RestTaskProposeClosureBodySchema>;
export type TaskProposeDoneOutput = z.infer<typeof TaskProposeDoneOutputSchema>;
export type RestTaskApproveClosureBody = z.infer<typeof RestTaskApproveClosureBodySchema>;
export type TaskApproveClosureOutput = z.infer<typeof TaskApproveClosureOutputSchema>;
export type RestTaskDismissClosureBody = z.infer<typeof RestTaskDismissClosureBodySchema>;
export type TaskDismissClosureOutput = z.infer<typeof TaskDismissClosureOutputSchema>;
export type RestTaskDoneBody = z.infer<typeof RestTaskDoneBodySchema>;
export type TaskCompleteHumanOutput = z.infer<typeof TaskCompleteHumanOutputSchema>;
export type TaskProposalResponse = z.infer<typeof TaskProposalResponseSchema>;
export type RestAgentCoordinationQuery = z.infer<typeof RestAgentCoordinationQuerySchema>;
export type AgentCoordinationOutput = z.infer<typeof AgentCoordinationOutputSchema>;
export type TaskHandoffOutput = z.infer<typeof TaskHandoffOutputSchema>;
export type RestProjectRoadmapQuery = z.infer<typeof RestProjectRoadmapQuerySchema>;
export type ProjectRoadmapInput = z.infer<typeof ProjectRoadmapInputSchema>;
export type ProjectRoadmapOutputContract = z.infer<typeof ProjectRoadmapOutputSchema>;
export type RestSleepApplyBody = z.infer<typeof RestSleepApplyBodySchema>;
export type RestSleepEndBody = z.infer<typeof RestSleepEndBodySchema>;
export type RestSleepPatchBody = z.infer<typeof RestSleepPatchBodySchema>;
export type RestSleepBriefQuery = z.infer<typeof RestSleepBriefQuerySchema>;
export type RestSleepProposalApproveBody = z.infer<typeof RestSleepProposalApproveBodySchema>;
export type RestSleepProposalRejectBody = z.infer<typeof RestSleepProposalRejectBodySchema>;
export type RestSleepProposalBulkApproveBody = z.infer<
  typeof RestSleepProposalBulkApproveBodySchema
>;
export type RestSleepProposalRevertBody = z.infer<typeof RestSleepProposalRevertBodySchema>;
export type RestSleepRunBody = z.infer<typeof RestSleepRunBodySchema>;
export type SleepRunOutput = z.infer<typeof SleepRunOutputSchema>;
export type ConceptHistoryOutput = z.infer<typeof ConceptHistoryOutputSchema>;
export type DiffOutput = z.infer<typeof DiffOutputSchema>;
export type ChangeSummary = z.infer<typeof ChangeSummarySchema>;
export type ListChangesQuery = z.infer<typeof ListChangesQuerySchema>;
export type ListChangesOutput = z.infer<typeof ListChangesOutputSchema>;
export type RevertInput = z.infer<typeof RevertInputSchema>;
export type RevertOutput = z.infer<typeof RevertOutputSchema>;
export type TagInput = z.infer<typeof TagInputSchema>;
export type TagOutput = z.infer<typeof TagOutputSchema>;
export type GraphQueryInput = z.infer<typeof GraphQuerySchema>;
export type GraphNodeOutput = z.infer<typeof GraphNodeSchema>;
export type GraphEdgeOutput = z.infer<typeof GraphEdgeSchema>;
export type GraphOutput = z.infer<typeof GraphOutputSchema>;
export type ListConceptsQuery = z.infer<typeof ListConceptsQuerySchema>;
export type ConceptListItem = z.infer<typeof ConceptListItemSchema>;
export type ListConceptsOutput = z.infer<typeof ListConceptsOutputSchema>;
export type ConceptSort = z.infer<typeof ConceptSortSchema>;
export type SearchSort = z.infer<typeof SearchSortSchema>;
export type RestOrientQuery = z.infer<typeof RestOrientQuerySchema>;
export type OrientArchivedSection = z.infer<typeof OrientArchivedSectionSchema>;
export type RestOrientOutput = z.infer<typeof RestOrientOutputSchema>;
export type RestListConceptsQuery = z.infer<typeof RestListConceptsQuerySchema>;
export type PaginatedConceptListOutput = z.infer<typeof PaginatedConceptListOutputSchema>;
export type RestSearchQuery = z.infer<typeof RestSearchQuerySchema>;
export type PaginatedSearchHit = z.infer<typeof PaginatedSearchHitSchema>;
export type PaginatedSearchOutput = z.infer<typeof PaginatedSearchOutputSchema>;
export type ProjectTaskCounts = z.infer<typeof ProjectTaskCountsSchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type ListProjectsOutput = z.infer<typeof ListProjectsOutputSchema>;
export type ListTasksQuery = z.infer<typeof ListTasksQuerySchema>;
export type TaskLatestComment = z.infer<typeof TaskLatestCommentSchema>;
export type TaskListItem = z.infer<typeof TaskListItemSchema>;
export type ListTasksOutput = z.infer<typeof ListTasksOutputSchema>;
export type ListEventsQuery = z.infer<typeof ListEventsQuerySchema>;
export type EventItem = z.infer<typeof EventItemSchema>;
export type ListEventsOutput = z.infer<typeof ListEventsOutputSchema>;
export type ActorSummary = z.infer<typeof ActorSummarySchema>;
export type ListActorsOutput = z.infer<typeof ListActorsOutputSchema>;
