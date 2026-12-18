import { z } from "zod";
import { DEFAULT_GRAPH_LIMIT, MAX_GRAPH_LIMIT, MAX_LOCAL_DEPTH } from "../graph/graph-service.js";
import { ConceptStatusSchema } from "./common.js";
import {
  ActorSummarySchema,
  ActorsOutputSchema,
  ChangeKindSchema,
  ChangeSummarySchema,
  ChangesInputSchema,
  ChangesOutputSchema,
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
  ProjectListOutputSchema,
  ProjectSummarySchema,
  ProjectTaskCountsSchema,
  RevertOutputSchema,
  RevertToolInputSchema,
  SleepOpSchema,
  TagInputSchema,
  TagOutputSchema,
  TaskListInputSchema,
  TaskListItemSchema,
  TaskListOutputSchema,
  TaskUpdateInputSchema,
  WriteInputSchema,
} from "./tools.js";

/** PUT /api/v1/concepts/{id} request body (id comes from URL path; expected_version may also come from If-Match). */
export const RestWriteBodySchema = WriteInputSchema.omit({ id: true });

/** PATCH /api/v1/tasks/{id} request body (id comes from URL path). */
export const RestTaskUpdateBodySchema = TaskUpdateInputSchema.omit({ id: true });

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

// Re-export shared MCP/REST schemas under their REST-oriented names (one schema per contract).
export {
  ActorSummarySchema,
  ChangeKindSchema,
  ChangeSummarySchema,
  ConceptHistoryOutputSchema,
  ConceptListItemSchema,
  DiffOutputSchema,
  EventItemSchema,
  FieldChangeSchema,
  HistoryEntrySchema,
  ProjectSummarySchema,
  ProjectTaskCountsSchema,
  RevertOutputSchema,
  TagInputSchema,
  TagOutputSchema,
  TaskListItemSchema,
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

export type RestWriteBody = z.infer<typeof RestWriteBodySchema>;
export type RestTaskUpdateBody = z.infer<typeof RestTaskUpdateBodySchema>;
export type RestSleepApplyBody = z.infer<typeof RestSleepApplyBodySchema>;
export type RestSleepEndBody = z.infer<typeof RestSleepEndBodySchema>;
export type RestSleepPatchBody = z.infer<typeof RestSleepPatchBodySchema>;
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
export type ProjectTaskCounts = z.infer<typeof ProjectTaskCountsSchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type ListProjectsOutput = z.infer<typeof ListProjectsOutputSchema>;
export type ListTasksQuery = z.infer<typeof ListTasksQuerySchema>;
export type TaskListItem = z.infer<typeof TaskListItemSchema>;
export type ListTasksOutput = z.infer<typeof ListTasksOutputSchema>;
export type ListEventsQuery = z.infer<typeof ListEventsQuerySchema>;
export type EventItem = z.infer<typeof EventItemSchema>;
export type ListEventsOutput = z.infer<typeof ListEventsOutputSchema>;
export type ActorSummary = z.infer<typeof ActorSummarySchema>;
export type ListActorsOutput = z.infer<typeof ListActorsOutputSchema>;
