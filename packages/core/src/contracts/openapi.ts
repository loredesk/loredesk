import { z } from "zod";
import { ACTOR_ROLES } from "../actors.js";
import {
  AclListOutputSchema,
  AclRuleSchema,
  AdminCreateAclBodySchema,
  AdminCreateActorBodySchema,
  AdminEmbedBodySchema,
  AdminIssueTokenBodySchema,
} from "./acl.js";
import { ConceptSchema } from "./common.js";
import { ErrorEnvelopeSchema } from "./errors.js";
import {
  GitSyncConfigInputSchema,
  GitSyncConfigSummarySchema,
  GitSyncRunResultSchema,
  GitSyncStatusKindSchema,
} from "./git-sync.js";
import {
  ActorSummarySchema,
  AgentCoordinationOutputSchema,
  ConceptHistoryOutputSchema,
  DiffOutputSchema,
  EventItemSchema,
  GraphAgentViewOutputSchema,
  GraphHealthFixInputSchema,
  GraphHealthFixOutputSchema,
  GraphHealthOutputSchema,
  GraphHeatOutputSchema,
  GraphLastNightOutputSchema,
  GraphOutputSchema,
  ListActorsOutputSchema,
  ListChangesOutputSchema,
  ListConceptsOutputSchema,
  ListEventsOutputSchema,
  ListProjectsOutputSchema,
  ListTasksOutputSchema,
  PaginatedConceptListOutputSchema,
  PaginatedSearchOutputSchema,
  ProjectRoadmapOutputSchema,
  RestOrientOutputSchema,
  RestSleepPatchBodySchema,
  RestSleepProposalApproveBodySchema,
  RestSleepProposalBulkApproveBodySchema,
  RestSleepProposalRejectBodySchema,
  RestSleepProposalRevertBodySchema,
  RestSleepRunBodySchema,
  RestTaskApproveClosureBodySchema,
  RestTaskDismissClosureBodySchema,
  RestTaskDoneBodySchema,
  RestTaskHandoffBodySchema,
  RestTaskProposeClosureBodySchema,
  RestTaskUpdateBodySchema,
  RestWriteBodySchema,
  RevertInputSchema,
  RevertOutputSchema,
  SleepApproveOutputSchema,
  SleepApproveSafeOutputSchema,
  SleepBriefOutputSchema,
  SleepRejectOutputSchema,
  SleepRevertOutputSchema,
  SleepRunOutputSchema,
  TagInputSchema,
  TagOutputSchema,
  TaskApproveClosureOutputSchema,
  TaskCompleteHumanOutputSchema,
  TaskDismissClosureOutputSchema,
  TaskListItemSchema,
  TaskProposalResponseSchema,
  TaskProposeDoneOutputSchema,
} from "./rest.js";
import {
  InstallMethodSchema,
  SystemUpdateInfoSchema,
  SystemUpgradeInputSchema,
  SystemUpgradeResponseSchema,
  UpdateStatusSchema,
} from "./system-update.js";
import {
  InboxOutputSchema,
  OrientOutputSchema,
  ProjectCreateInputSchema,
  ProjectCreateOutputSchema,
  ScratchInputSchema,
  ScratchOutputSchema,
  SearchOutputSchema,
  SleepApplyOutputSchema,
  SleepBeginInputSchema,
  SleepBeginOutputSchema,
  SleepEndOutputSchema,
  TaskClaimInputSchema,
  TaskClaimOutputSchema,
  TaskCreateInputSchema,
  TaskCreateOutputSchema,
  TaskHandoffOutputSchema,
  TaskReorderInputSchema,
  TaskReorderOutputSchema,
  TaskUpdateOutputSchema,
  WriteOutputSchema,
} from "./tools.js";
import {
  WebhookChannelSchema,
  WebhookCreateInputSchema,
  WebhookCreateOutputSchema,
  WebhookDeleteOutputSchema,
  WebhookDeliveryListOutputSchema,
  WebhookDeliverySchema,
  WebhookFilterModeSchema,
  WebhookListOutputSchema,
  WebhookPatchInputSchema,
  WebhookReplyInputSchema,
  WebhookReplyOutputSchema,
  WebhookSummarySchema,
  WebhookTestOutputSchema,
} from "./webhooks.js";

const DEFAULT_OPENAPI_VERSION = "0.9.0";

const HealthOutputSchema = z.object({
  ok: z.literal(true),
  desk_id: z.string(),
  auth: z.enum(["local", "token", "public-read"]),
  version: z.string(),
  local_vault: z.boolean().optional(),
  counts: z
    .object({
      okf_pages: z.number().int().nonnegative(),
      tasks: z.number().int().nonnegative(),
    })
    .optional(),
});

const AdminCreateActorOutputSchema = z.object({
  actor: ActorSummarySchema,
  token: z.string().optional(),
  role: z.enum(ACTOR_ROLES).optional(),
});

const AdminDeleteActorOutputSchema = z.object({
  id: z.string(),
  deleted: z.boolean(),
  deactivated: z.boolean(),
  tokens_revoked: z.boolean(),
});

const AdminIssueTokenOutputSchema = z.object({
  actor: ActorSummarySchema,
  token: z.string(),
  rotated: z.boolean(),
});

const AdminRevokeTokensOutputSchema = z.object({
  id: z.string(),
  revoked: z.boolean(),
  oauth_tokens_revoked: z.number().int().nonnegative(),
});

const AdminCreateAclOutputSchema = AclRuleSchema.extend({
  id: z.string(),
});

const AdminDeleteAclOutputSchema = z.object({
  id: z.string(),
  actor: z.string(),
  prefix: z.string(),
  removed: z.literal(true),
});

const AdminEmbedOutputSchema = z.object({
  enabled: z.boolean(),
  model: z.string().optional(),
  processed: z.number().int().nonnegative(),
  embedded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

const ImportWarningSchema = z.object({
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

const ImportResultSchema = z.object({
  change: z.string().optional(),
  concepts: z.array(z.string()),
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative().optional(),
  sections_updated: z.number().int().nonnegative().optional(),
  skipped: z.array(z.string()),
  warnings: z.array(ImportWarningSchema),
});

const RestSleepPatchOutputSchema = z.union([SleepApplyOutputSchema, SleepEndOutputSchema]);

export interface OpenApiOptions {
  /** API version string placed in `info.version` (defaults to `"0.9.0"`). */
  version?: string;
}

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
    description: string;
  };
  security: Record<string, string[]>[];
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http";
        scheme: "bearer";
        description: string;
      };
    };
    schemas: Record<string, Record<string, unknown>>;
  };
  paths: Record<string, Record<string, unknown>>;
}

function stripDollarSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripDollarSchema);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "$schema") continue;
      out[k] = stripDollarSchema(v);
    }
    return out;
  }
  return value;
}

function toOpenApiSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: "draft-2020-12" });
  return stripDollarSchema(raw) as Record<string, unknown>;
}

function schemaRef(name: string): { $ref: string } {
  return { $ref: `#/components/schemas/${name}` };
}

function jsonContent(schemaName: string): Record<string, unknown> {
  return {
    "application/json": {
      schema: schemaRef(schemaName),
    },
  };
}

function jsonResponse(description: string, schemaName: string): Record<string, unknown> {
  return {
    description,
    content: jsonContent(schemaName),
  };
}

function errorResponseDoc(description: string): Record<string, unknown> {
  return jsonResponse(description, "ErrorEnvelope");
}

function jsonRequestBody(schemaName: string, required = true): Record<string, unknown> {
  return {
    required,
    content: jsonContent(schemaName),
  };
}

function queryParam(
  name: string,
  schema: Record<string, unknown>,
  description: string,
  required = false,
): Record<string, unknown> {
  return {
    name,
    in: "query",
    required,
    description,
    schema,
  };
}

function pathParam(name: string, description: string): Record<string, unknown> {
  return {
    name,
    in: "path",
    required: true,
    description,
    schema: { type: "string" },
  };
}

function headerParam(
  name: string,
  schema: Record<string, unknown>,
  description: string,
): Record<string, unknown> {
  return {
    name,
    in: "header",
    required: false,
    description,
    schema,
  };
}

const COMPONENT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  ErrorEnvelope: ErrorEnvelopeSchema,
  HealthOutput: HealthOutputSchema,
  OrientOutput: OrientOutputSchema,
  RestOrientOutput: RestOrientOutputSchema,
  SearchOutput: SearchOutputSchema,
  PaginatedSearchOutput: PaginatedSearchOutputSchema,
  Concept: ConceptSchema,
  ListConceptsOutput: ListConceptsOutputSchema,
  PaginatedConceptListOutput: PaginatedConceptListOutputSchema,
  RestWriteBody: RestWriteBodySchema,
  WriteOutput: WriteOutputSchema,
  ConceptHistoryOutput: ConceptHistoryOutputSchema,
  DiffOutput: DiffOutputSchema,
  ListProjectsOutput: ListProjectsOutputSchema,
  ProjectCreateInput: ProjectCreateInputSchema,
  ProjectCreateOutput: ProjectCreateOutputSchema,
  ProjectRoadmapOutput: ProjectRoadmapOutputSchema,
  ListTasksOutput: ListTasksOutputSchema,
  TaskListItem: TaskListItemSchema,
  TaskCreateInput: TaskCreateInputSchema,
  TaskCreateOutput: TaskCreateOutputSchema,
  TaskClaimInput: TaskClaimInputSchema,
  TaskClaimOutput: TaskClaimOutputSchema,
  TaskReorderInput: TaskReorderInputSchema,
  TaskReorderOutput: TaskReorderOutputSchema,
  RestTaskUpdateBody: RestTaskUpdateBodySchema,
  TaskUpdateOutput: TaskUpdateOutputSchema,
  AgentCoordinationOutput: AgentCoordinationOutputSchema,
  RestTaskHandoffBody: RestTaskHandoffBodySchema,
  TaskHandoffOutput: TaskHandoffOutputSchema,
  RestTaskProposeClosureBody: RestTaskProposeClosureBodySchema,
  TaskProposeDoneOutput: TaskProposeDoneOutputSchema,
  RestTaskApproveClosureBody: RestTaskApproveClosureBodySchema,
  TaskApproveClosureOutput: TaskApproveClosureOutputSchema,
  RestTaskDismissClosureBody: RestTaskDismissClosureBodySchema,
  TaskDismissClosureOutput: TaskDismissClosureOutputSchema,
  RestTaskDoneBody: RestTaskDoneBodySchema,
  TaskCompleteHumanOutput: TaskCompleteHumanOutputSchema,
  TaskProposalResponse: TaskProposalResponseSchema,
  InboxOutput: InboxOutputSchema,
  ScratchInput: ScratchInputSchema,
  ScratchOutput: ScratchOutputSchema,
  ListChangesOutput: ListChangesOutputSchema,
  RevertInput: RevertInputSchema,
  RevertOutput: RevertOutputSchema,
  TagInput: TagInputSchema,
  TagOutput: TagOutputSchema,
  EventItem: EventItemSchema,
  ListEventsOutput: ListEventsOutputSchema,
  ActorSummary: ActorSummarySchema,
  ListActorsOutput: ListActorsOutputSchema,
  AdminCreateActorBody: AdminCreateActorBodySchema,
  AdminCreateActorOutput: AdminCreateActorOutputSchema,
  AdminDeleteActorOutput: AdminDeleteActorOutputSchema,
  AdminIssueTokenBody: AdminIssueTokenBodySchema,
  AdminIssueTokenOutput: AdminIssueTokenOutputSchema,
  AdminRevokeTokensOutput: AdminRevokeTokensOutputSchema,
  AclRule: AclRuleSchema,
  AclListOutput: AclListOutputSchema,
  AdminCreateAclBody: AdminCreateAclBodySchema,
  AdminCreateAclOutput: AdminCreateAclOutputSchema,
  AdminDeleteAclOutput: AdminDeleteAclOutputSchema,
  AdminEmbedBody: AdminEmbedBodySchema,
  AdminEmbedOutput: AdminEmbedOutputSchema,
  GraphOutput: GraphOutputSchema,
  GraphLastNightOutput: GraphLastNightOutputSchema,
  GraphHealthOutput: GraphHealthOutputSchema,
  GraphHealthFixInput: GraphHealthFixInputSchema,
  GraphHealthFixOutput: GraphHealthFixOutputSchema,
  GraphAgentViewOutput: GraphAgentViewOutputSchema,
  GraphHeatOutput: GraphHeatOutputSchema,
  SleepBeginInput: SleepBeginInputSchema,
  SleepBeginOutput: SleepBeginOutputSchema,
  RestSleepPatchBody: RestSleepPatchBodySchema,
  RestSleepPatchOutput: RestSleepPatchOutputSchema,
  SleepBriefOutput: SleepBriefOutputSchema,
  RestSleepProposalApproveBody: RestSleepProposalApproveBodySchema,
  SleepApproveOutput: SleepApproveOutputSchema,
  RestSleepProposalRejectBody: RestSleepProposalRejectBodySchema,
  SleepRejectOutput: SleepRejectOutputSchema,
  RestSleepProposalBulkApproveBody: RestSleepProposalBulkApproveBodySchema,
  SleepApproveSafeOutput: SleepApproveSafeOutputSchema,
  RestSleepProposalRevertBody: RestSleepProposalRevertBodySchema,
  SleepRevertOutput: SleepRevertOutputSchema,
  RestSleepRunBody: RestSleepRunBodySchema,
  SleepRunOutput: SleepRunOutputSchema,
  WebhookChannel: WebhookChannelSchema,
  WebhookFilterMode: WebhookFilterModeSchema,
  WebhookCreateInput: WebhookCreateInputSchema,
  WebhookCreateOutput: WebhookCreateOutputSchema,
  WebhookSummary: WebhookSummarySchema,
  WebhookListOutput: WebhookListOutputSchema,
  WebhookPatchInput: WebhookPatchInputSchema,
  WebhookDeleteOutput: WebhookDeleteOutputSchema,
  WebhookDelivery: WebhookDeliverySchema,
  WebhookDeliveryListOutput: WebhookDeliveryListOutputSchema,
  WebhookTestOutput: WebhookTestOutputSchema,
  WebhookReplyInput: WebhookReplyInputSchema,
  WebhookReplyOutput: WebhookReplyOutputSchema,
  GitSyncStatusKind: GitSyncStatusKindSchema,
  GitSyncConfigSummary: GitSyncConfigSummarySchema,
  GitSyncConfigInput: GitSyncConfigInputSchema,
  GitSyncRunResult: GitSyncRunResultSchema,
  ImportResult: ImportResultSchema,
  InstallMethod: InstallMethodSchema,
  UpdateStatus: UpdateStatusSchema,
  SystemUpdateInfo: SystemUpdateInfoSchema,
  SystemUpgradeInput: SystemUpgradeInputSchema,
  SystemUpgradeResponse: SystemUpgradeResponseSchema,
};

/**
 * Generates an OpenAPI 3.1.0 specification document for the Loredesk REST API (`/api/v1/*`)
 * directly from the shared Zod contract schemas (zero external dependencies).
 */
export function generateOpenApiSpec(options: OpenApiOptions = {}): OpenApiDocument {
  const version = options.version ?? DEFAULT_OPENAPI_VERSION;

  const schemas: Record<string, Record<string, unknown>> = {};
  for (const [name, zodSchema] of Object.entries(COMPONENT_SCHEMAS)) {
    schemas[name] = toOpenApiSchema(zodSchema);
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Loredesk API",
      version,
      description:
        "HTTP REST API for Loredesk — a versioned system of record for OKF knowledge concepts, projects, and tasks.",
    },
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Actor bearer token (`Authorization: Bearer <token>`). Required in `token` mode and for writes / private endpoints in `public-read` mode.",
        },
      },
      schemas,
    },
    paths: {
      "/api/v1/health": {
        get: {
          operationId: "getHealth",
          summary: "Health and auth mode discovery",
          tags: ["System"],
          security: [],
          responses: {
            "200": jsonResponse("Server health and auth mode", "HealthOutput"),
          },
        },
      },
      "/api/system/update": {
        get: {
          operationId: "getSystemUpdate",
          summary: "Check current and latest Loredesk version and self-upgrade eligibility",
          tags: ["System"],
          parameters: [
            queryParam(
              "refresh",
              { type: "string" },
              "Bypass the 6-hour registry cache when set to '1' or 'true'",
            ),
            queryParam(
              "check",
              { type: "string" },
              "Alias for refresh: bypass the 6-hour registry cache when set to '1' or 'true'",
            ),
          ],
          responses: {
            "200": jsonResponse("System update status and metadata", "SystemUpdateInfo"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Self-upgrade disabled or caller not permitted"),
          },
        },
      },
      "/api/system/upgrade": {
        post: {
          operationId: "triggerSystemUpgrade",
          summary: "Install a newer Loredesk version locally and restart the server",
          tags: ["System"],
          requestBody: jsonRequestBody("SystemUpgradeInput", false),
          responses: {
            "202": jsonResponse("Upgrade accepted and running", "SystemUpgradeResponse"),
            "400": errorResponseDoc(
              "Invalid semver target, unsupported install method, or already up to date",
            ),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Self-upgrade disabled or caller not permitted"),
            "409": errorResponseDoc("An upgrade is already in progress"),
          },
        },
      },
      "/api/v1/openapi.json": {
        get: {
          operationId: "getOpenApiSpec",
          summary: "OpenAPI 3.1.0 specification",
          tags: ["System"],
          responses: {
            "200": {
              description: "OpenAPI 3.1.0 JSON document",
              content: {
                "application/json": {
                  schema: { type: "object" },
                },
              },
            },
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/orient": {
        get: {
          operationId: "orient",
          summary: "Orient snapshot for the calling actor",
          tags: ["Knowledge"],
          parameters: [
            queryParam(
              "include_types",
              { type: "boolean" },
              "Include sorted distinct visible concept_types and archived_sections",
            ),
          ],
          responses: {
            "200": jsonResponse("Actor orientation snapshot", "RestOrientOutput"),
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/search": {
        get: {
          operationId: "search",
          summary: "Full-text and hybrid search across concepts",
          tags: ["Knowledge"],
          parameters: [
            queryParam("q", { type: "string" }, "Search query string (alias: `query`)"),
            queryParam("type", { type: "string" }, "Filter by OKF concept type"),
            queryParam("tags", { type: "string" }, "Comma-separated tags (all required)"),
            queryParam("under", { type: "string" }, "Limit to concepts under a folder prefix"),
            queryParam("include_drafts", { type: "boolean" }, "Include draft concepts"),
            queryParam(
              "status",
              { type: "string", enum: ["draft", "published", "archived"] },
              "Filter by exact concept status (takes precedence over include_drafts for authenticated callers)",
            ),
            queryParam(
              "sort",
              { type: "string", enum: ["relevance", "updated", "title", "reads"] },
              "Sort order (default relevance)",
            ),
            queryParam(
              "paginate",
              { type: "boolean" },
              "Return paginated envelope { hits, total, limit, offset, next_offset } with exact total and literal ID/title matches (cannot be combined with as_of)",
            ),
            queryParam("offset", { type: "integer", minimum: 0 }, "Zero-based pagination offset"),
            queryParam("limit", { type: "integer", minimum: 1, maximum: 50 }, "Max hits"),
            queryParam("as_of", { type: "string" }, "Historical change id, tag, or ISO date"),
          ],
          responses: {
            "200": {
              description: "Search results (paginated when paginate=true)",
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { $ref: "#/components/schemas/SearchOutput" },
                      { $ref: "#/components/schemas/PaginatedSearchOutput" },
                    ],
                  },
                },
              },
            },
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/concepts": {
        get: {
          operationId: "listConcepts",
          summary: "List concepts",
          tags: ["Concepts"],
          parameters: [
            queryParam("under", { type: "string" }, "Filter by folder prefix"),
            queryParam("type", { type: "string" }, "Filter by OKF concept type"),
            queryParam(
              "status",
              { type: "string", enum: ["draft", "published", "archived"] },
              "Filter by concept status",
            ),
            queryParam(
              "include_archived",
              { type: "boolean" },
              "Include archived concepts when status is omitted",
            ),
            queryParam(
              "sort",
              { type: "string", enum: ["updated", "title", "reads"] },
              "Sort order (default updated)",
            ),
            queryParam(
              "paginate",
              { type: "boolean" },
              "Return paginated envelope { concepts, total, limit, offset, next_offset }",
            ),
            queryParam("offset", { type: "integer", minimum: 0 }, "Zero-based pagination offset"),
            queryParam("limit", { type: "integer", minimum: 1, maximum: 500 }, "Max concepts"),
          ],
          responses: {
            "200": {
              description: "Concept list (paginated when paginate=true)",
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { $ref: "#/components/schemas/ListConceptsOutput" },
                      { $ref: "#/components/schemas/PaginatedConceptListOutput" },
                    ],
                  },
                },
              },
            },
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/concepts/{id}": {
        get: {
          operationId: "getConcept",
          summary: "Read a concept by id (or its history/diff via ?view=)",
          tags: ["Concepts"],
          parameters: [
            pathParam("id", "Concept id (slash-separated path without .md)"),
            queryParam("with_backlinks", { type: "boolean" }, "Include inbound link ids"),
            queryParam("as_of", { type: "string" }, "Historical change id, tag, or ISO date"),
            queryParam(
              "view",
              { type: "string", enum: ["history", "diff"] },
              "Explicitly select history or diff view even when child concepts share those names",
            ),
            queryParam("from", { type: "integer", minimum: 1 }, "From version when view=diff"),
            queryParam("to", { type: "integer", minimum: 1 }, "To version when view=diff"),
          ],
          responses: {
            "200": jsonResponse("Concept document", "Concept"),
            "400": errorResponseDoc("Invalid input or concept id"),
            "401": errorResponseDoc("Unauthorized"),
            "404": errorResponseDoc("Concept not found"),
          },
        },
        put: {
          operationId: "writeConcept",
          summary: "Create or update a concept",
          tags: ["Concepts"],
          parameters: [
            pathParam("id", "Concept id (slash-separated path without .md)"),
            headerParam(
              "If-Match",
              { type: "string" },
              'Expected current version (e.g. `"3"` or `3`) for optimistic concurrency',
            ),
          ],
          requestBody: jsonRequestBody("RestWriteBody"),
          responses: {
            "200": jsonResponse("Concept updated", "WriteOutput"),
            "201": jsonResponse("Concept created", "WriteOutput"),
            "400": errorResponseDoc("Invalid input or concept id"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "409": errorResponseDoc("Version conflict"),
          },
        },
      },
      "/api/v1/concepts/{id}/history": {
        get: {
          operationId: "getConceptHistory",
          summary: "List revisions of a concept",
          tags: ["Concepts"],
          parameters: [pathParam("id", "Concept id")],
          responses: {
            "200": jsonResponse("Concept revision history", "ConceptHistoryOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "404": errorResponseDoc("Concept not found"),
          },
        },
      },
      "/api/v1/concepts/{id}/diff": {
        get: {
          operationId: "getConceptDiff",
          summary: "Diff two revisions of a concept",
          tags: ["Concepts"],
          parameters: [
            pathParam("id", "Concept id"),
            queryParam("from", { type: "integer", minimum: 1 }, "Source revision version", true),
            queryParam("to", { type: "integer", minimum: 1 }, "Target revision version", true),
          ],
          responses: {
            "200": jsonResponse("Unified diff and field changes", "DiffOutput"),
            "400": errorResponseDoc("Invalid version parameters"),
            "401": errorResponseDoc("Unauthorized"),
            "404": errorResponseDoc("Concept or revision not found"),
          },
        },
      },
      "/api/v1/projects": {
        get: {
          operationId: "listProjects",
          summary: "List projects with task counts",
          tags: ["Projects"],
          responses: {
            "200": jsonResponse("Project list", "ListProjectsOutput"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
        post: {
          operationId: "createProject",
          summary: "Create a project",
          tags: ["Projects"],
          requestBody: jsonRequestBody("ProjectCreateInput"),
          responses: {
            "201": jsonResponse("Project created", "ProjectCreateOutput"),
            "400": errorResponseDoc("Invalid input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "409": errorResponseDoc("Project already exists"),
          },
        },
      },
      "/api/v1/projects/{id}/roadmap": {
        get: {
          operationId: "getProjectRoadmap",
          summary: "Get project planning roadmap",
          tags: ["Projects"],
          parameters: [
            pathParam("id", "Project concept id (`projects/<slug>` or `<slug>`)"),
            queryParam(
              "status",
              {
                type: "string",
                enum: [
                  "ready",
                  "in_progress",
                  "blocked_human",
                  "waiting",
                  "done",
                  "open",
                  "claimed",
                  "blocked",
                  "cancelled",
                ],
              },
              "Filter by planning or raw task status",
            ),
            queryParam(
              "assignee",
              { type: "string" },
              "Filter by exact assignee actor id or prefix (`human:` / `agent:`)",
            ),
            queryParam(
              "priority",
              { type: "integer", minimum: 0, maximum: 3 },
              "Filter by priority (0 urgent .. 3 low)",
            ),
            queryParam("tag", { type: "string" }, "Filter by exact tag"),
            queryParam(
              "q",
              { type: "string", maxLength: 200 },
              "Case-insensitive ID-first text match across id, title, body, assignee, tags (max 200 chars)",
            ),
            queryParam("overdue", { type: "boolean" }, "Filter by overdue state"),
            queryParam("has_due_date", { type: "boolean" }, "Filter by presence of due_date"),
            queryParam(
              "due_before",
              { type: "string", format: "date" },
              "Filter tasks with due_date on or before YYYY-MM-DD",
            ),
            queryParam(
              "due_after",
              { type: "string", format: "date" },
              "Filter tasks with due_date on or after YYYY-MM-DD",
            ),
          ],
          responses: {
            "200": jsonResponse("Project planning roadmap", "ProjectRoadmapOutput"),
            "400": errorResponseDoc("Invalid query parameter or INVALID_SCHEDULE"),
            "401": errorResponseDoc("Unauthorized"),
            "404": errorResponseDoc("Project not found"),
          },
        },
      },
      "/api/v1/tasks": {
        get: {
          operationId: "listTasks",
          summary: "List tasks",
          tags: ["Tasks"],
          parameters: [
            queryParam(
              "project",
              { type: "string" },
              "Filter by project concept id (projects/<slug>) or '__none__' for tasks without a project",
            ),
            queryParam(
              "assignee",
              { type: "string" },
              "Filter by exact assignee actor id ('agent:*' or 'human:*'), prefix ('human:' or 'agent:'), or '__none__' for unassigned tasks",
            ),
            queryParam(
              "state",
              { type: "string", enum: ["open", "claimed", "blocked", "done", "cancelled"] },
              "Filter by task state",
            ),
            queryParam(
              "status",
              {
                type: "string",
                enum: [
                  "ready",
                  "in_progress",
                  "blocked_human",
                  "waiting",
                  "done",
                  "open",
                  "claimed",
                  "blocked",
                  "cancelled",
                ],
              },
              "Filter by planning or raw task status",
            ),
            queryParam(
              "priority",
              { type: "integer", minimum: 0, maximum: 3 },
              "Filter by priority (0 urgent .. 3 low)",
            ),
            queryParam("tag", { type: "string" }, "Filter by exact tag"),
            queryParam(
              "q",
              { type: "string", maxLength: 200 },
              "Case-insensitive ID-first text match across id, title, body, assignee, tags (max 200 chars)",
            ),
            queryParam("overdue", { type: "boolean" }, "Filter by overdue state"),
            queryParam("has_due_date", { type: "boolean" }, "Filter by presence of due_date"),
            queryParam(
              "has_proposal",
              { type: "boolean" },
              "Filter by whether the task has a pending closure proposal",
            ),
            queryParam(
              "due_before",
              { type: "string", format: "date" },
              "Filter tasks with due_date on or before YYYY-MM-DD",
            ),
            queryParam(
              "due_after",
              { type: "string", format: "date" },
              "Filter tasks with due_date on or after YYYY-MM-DD",
            ),
            queryParam("kind", { type: "string" }, "Filter by task kind"),
            queryParam("parent", { type: "string" }, "Filter by parent task id"),
            queryParam("blocks", { type: "string" }, "Filter by blocked actor or task id"),
            queryParam(
              "tab",
              {
                type: "string",
                enum: ["needs_you", "waiting_on_agents", "created_by_me", "done", "all"],
              },
              "Filter by server-side My tasks tab before pagination",
            ),
            queryParam(
              "tab_actor",
              { type: "string" },
              "Actor id ('human:*' or 'agent:*') for actor-relative tab filters and tab_counts; defaults to the authenticated caller when available",
            ),
            queryParam(
              "include_tab_counts",
              { type: "boolean" },
              "When true, include tab_counts across all tabs computed over the active filters (ignoring assignee for needs_you)",
            ),
            queryParam(
              "limit",
              { type: "integer", minimum: 1, maximum: 500 },
              "Max tasks per page (default 100, max 500)",
            ),
            queryParam(
              "offset",
              { type: "integer", minimum: 0 },
              "Zero-based pagination offset into the filtered task list (default 0; ignored when cursor is provided)",
            ),
            queryParam(
              "cursor",
              { type: "string" },
              "Opaque pagination cursor returned by a previous task_list call's next_cursor",
            ),
          ],
          responses: {
            "200": jsonResponse("Task list", "ListTasksOutput"),
            "400": errorResponseDoc("Invalid query parameter or INVALID_SCHEDULE"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
        post: {
          operationId: "createTask",
          summary: "Create a task",
          tags: ["Tasks"],
          requestBody: jsonRequestBody("TaskCreateInput"),
          responses: {
            "200": jsonResponse(
              "Existing task returned unchanged when on_conflict is 'skip'",
              "TaskCreateOutput",
            ),
            "201": jsonResponse("Task created", "TaskCreateOutput"),
            "400": errorResponseDoc("Invalid input, INVALID_ID, or INVALID_SCHEDULE"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "409": errorResponseDoc("Task already exists (ALREADY_EXISTS) or conflict"),
          },
        },
      },
      "/api/v1/tasks/claim": {
        post: {
          operationId: "claimTask",
          summary: "Claim a ready task with a timed lease",
          tags: ["Tasks"],
          requestBody: jsonRequestBody("TaskClaimInput", false),
          responses: {
            "200": jsonResponse("Claimed task and context", "TaskClaimOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Nothing to claim"),
            "409": errorResponseDoc("Lease held or not ready"),
          },
        },
      },
      "/api/v1/tasks/reorder": {
        post: {
          operationId: "reorderTasks",
          summary: "Atomically assign sequential sort_order values to an ordered list of tasks",
          tags: ["Tasks"],
          requestBody: jsonRequestBody("TaskReorderInput"),
          responses: {
            "200": jsonResponse(
              "Reordered tasks with new sort_order and version",
              "TaskReorderOutput",
            ),
            "400": errorResponseDoc(
              "Invalid input (empty task_ids, duplicates, or invalid/out-of-range int32 start)",
            ),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("One or more task ids not found"),
          },
        },
      },
      "/api/v1/tasks/{id}": {
        get: {
          operationId: "getTask",
          summary: "Get a single hydrated task item by id",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          responses: {
            "200": jsonResponse("Hydrated task item", "TaskListItem"),
            "401": errorResponseDoc("Unauthorized"),
            "404": errorResponseDoc("Task not found"),
          },
        },
        patch: {
          operationId: "updateTask",
          summary: "Update task state, assignment, schedule, comment, or metadata",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          requestBody: jsonRequestBody("RestTaskUpdateBody"),
          responses: {
            "200": jsonResponse("Updated task result", "TaskUpdateOutput"),
            "400": errorResponseDoc("Invalid input or INVALID_SCHEDULE"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or not assigned"),
            "404": errorResponseDoc("Task not found"),
            "409": errorResponseDoc("Invalid transition, lease held, or cycle detected"),
          },
        },
      },
      "/api/v1/tasks/{id}/handoff": {
        post: {
          operationId: "handoffTask",
          summary: "Atomically reassign or release a task lease with optimistic concurrency",
          tags: ["Tasks", "Agents"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          requestBody: jsonRequestBody("RestTaskHandoffBody"),
          responses: {
            "200": jsonResponse("Handoff result", "TaskHandoffOutput"),
            "400": errorResponseDoc("Invalid handoff input or target actor"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Task not found"),
            "409": errorResponseDoc("Handoff conflict (HANDOFF_CONFLICT) or invalid transition"),
          },
        },
      },
      "/api/v1/tasks/{id}/proposal": {
        get: {
          operationId: "getTaskProposal",
          summary: "Get the pending closure proposal for a task",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          responses: {
            "200": jsonResponse("Task proposal state", "TaskProposalResponse"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public read only"),
            "404": errorResponseDoc("Task not found"),
          },
        },
      },
      "/api/v1/tasks/{id}/propose-closure": {
        post: {
          operationId: "proposeTaskClosure",
          summary: "Propose closing a task assigned to a human:* actor without changing state",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          requestBody: jsonRequestBody("RestTaskProposeClosureBody"),
          responses: {
            "200": jsonResponse("Stored closure proposal", "TaskProposeDoneOutput"),
            "400": errorResponseDoc("Invalid input or task not assigned to a human:* actor"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Task not found"),
            "409": errorResponseDoc("Task is already finished"),
          },
        },
      },
      "/api/v1/tasks/{id}/approve-closure": {
        post: {
          operationId: "approveTaskClosure",
          summary: "Approve a pending closure proposal and mark the task done (human:* only)",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          requestBody: jsonRequestBody("RestTaskApproveClosureBody", false),
          responses: {
            "200": jsonResponse("Approved task result", "TaskApproveClosureOutput"),
            "400": errorResponseDoc("Invalid result override"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (human actor required or not assigned to you)"),
            "404": errorResponseDoc("Task not found"),
            "409": errorResponseDoc(
              "No pending proposal, blocked, lease held, or already finished",
            ),
          },
        },
      },
      "/api/v1/tasks/{id}/dismiss-closure": {
        post: {
          operationId: "dismissTaskClosure",
          summary: "Dismiss a pending closure proposal without finishing the task (human:* only)",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          requestBody: jsonRequestBody("RestTaskDismissClosureBody", false),
          responses: {
            "200": jsonResponse("Dismissed proposal result", "TaskDismissClosureOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (human actor required or not assigned to you)"),
            "404": errorResponseDoc("Task not found"),
            "409": errorResponseDoc("No pending proposal or already finished"),
          },
        },
      },
      "/api/v1/tasks/{id}/done": {
        post: {
          operationId: "completeTaskHuman",
          summary: "Directly complete an open or claimed task as a human:* actor",
          tags: ["Tasks"],
          parameters: [pathParam("id", "Task concept id (`tasks/t-xxxxxx` or `t-xxxxxx`)")],
          requestBody: jsonRequestBody("RestTaskDoneBody", false),
          responses: {
            "200": jsonResponse("Completed task result", "TaskCompleteHumanOutput"),
            "400": errorResponseDoc("Invalid result"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (human actor required or not assigned to you)"),
            "404": errorResponseDoc("Task not found"),
            "409": errorResponseDoc("Blocked, lease held, or already finished"),
          },
        },
      },
      "/api/v1/agents/coordination": {
        get: {
          operationId: "getAgentCoordination",
          summary: "Get multi-agent coordination snapshot, stale claims, and waiting_on chains",
          tags: ["Agents"],
          parameters: [
            queryParam(
              "stale_after_hours",
              { type: "number", minimum: 0.5, maximum: 168, default: 2 },
              "Inactivity threshold in hours before a claim is flagged stale",
            ),
            queryParam(
              "project",
              { type: "string" },
              "Optional project slug or concept id ('om-data-plane' or 'projects/om-data-plane')",
            ),
          ],
          responses: {
            "200": jsonResponse("Multi-agent coordination snapshot", "AgentCoordinationOutput"),
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/inbox": {
        get: {
          operationId: "getInbox",
          summary: "Read actor inbox events since a cursor",
          tags: ["Inbox"],
          parameters: [
            queryParam("since", { type: "integer", minimum: 0 }, "Last seen event seq cursor"),
            queryParam("limit", { type: "integer", minimum: 1, maximum: 200 }, "Max events"),
          ],
          responses: {
            "200": jsonResponse("Inbox events and next cursor", "InboxOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public read only"),
          },
        },
      },
      "/api/v1/scratch": {
        post: {
          operationId: "scratch",
          summary: "Read or mutate ephemeral actor/task scratchpad entries",
          tags: ["Scratch"],
          requestBody: jsonRequestBody("ScratchInput"),
          responses: {
            "200": jsonResponse("Scratchpad response", "ScratchOutput"),
            "400": errorResponseDoc("Invalid input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Scratch not enabled or forbidden"),
            "413": errorResponseDoc("Scratch quota exceeded"),
          },
        },
      },
      "/api/v1/changes": {
        get: {
          operationId: "listChanges",
          summary: "List recorded desk changes newest-first",
          tags: ["History"],
          parameters: [
            queryParam("actor", { type: "string" }, "Filter by actor id"),
            queryParam(
              "kind",
              { type: "string", enum: ["write", "import", "revert", "sleep", "task"] },
              "Filter by change kind",
            ),
            queryParam("before", { type: "string" }, "Pagination cursor (`c-<n>` or integer)"),
            queryParam("limit", { type: "integer", minimum: 1, maximum: 200 }, "Max changes"),
          ],
          responses: {
            "200": jsonResponse("Change history page", "ListChangesOutput"),
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/changes/{target}/revert": {
        post: {
          operationId: "revertChange",
          summary: "Revert a change (`c-<n>`) or restore a concept version (`{id}@{version}`)",
          tags: ["History"],
          parameters: [
            pathParam("target", "Change id (`c-<n>`) or concept revision (`{id}@{version}`)"),
          ],
          requestBody: jsonRequestBody("RevertInput", false),
          responses: {
            "200": jsonResponse("Revert result", "RevertOutput"),
            "400": errorResponseDoc("Invalid target or input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Change or revision not found"),
          },
        },
      },
      "/api/v1/tags": {
        post: {
          operationId: "createTag",
          summary: "Tag the latest change",
          tags: ["History"],
          requestBody: jsonRequestBody("TagInput"),
          responses: {
            "201": jsonResponse("Created tag", "TagOutput"),
            "400": errorResponseDoc("Invalid or duplicate tag name"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public read only"),
            "404": errorResponseDoc("No changes to tag yet"),
          },
        },
      },
      "/api/v1/events": {
        get: {
          operationId: "listEvents",
          summary: "List recorded desk events",
          tags: ["Events"],
          parameters: [
            queryParam("concept_id", { type: "string" }, "Filter by concept id"),
            queryParam("kind", { type: "string" }, "Filter by exact event kind"),
            queryParam("limit", { type: "integer", minimum: 1, maximum: 200 }, "Max events"),
          ],
          responses: {
            "200": jsonResponse("Recorded events", "ListEventsOutput"),
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/events/stream": {
        get: {
          operationId: "streamEvents",
          summary: "Subscribe to live post-commit desk events over Server-Sent Events (SSE)",
          tags: ["Events"],
          parameters: [
            queryParam(
              "types",
              { type: "string" },
              "Optional comma-separated event kinds or prefix globs (e.g. `concept.written,task.*`)",
            ),
          ],
          responses: {
            "200": {
              description:
                "SSE event stream (`id: <seq>\\nevent: <kind>\\ndata: <EventItem JSON>\\n\\n`)",
              content: {
                "text/event-stream": {
                  schema: { type: "string" },
                },
              },
            },
            "400": errorResponseDoc("Malformed types filter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/actors": {
        get: {
          operationId: "listActors",
          summary: "List registered actors and visible ACL rules",
          tags: ["Admin"],
          responses: {
            "200": jsonResponse("Actors and visible ACL rules", "ListActorsOutput"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
        post: {
          operationId: "createActor",
          summary: "Create an actor (unrestricted human admin only)",
          tags: ["Admin"],
          requestBody: jsonRequestBody("AdminCreateActorBody"),
          responses: {
            "201": jsonResponse(
              "Created actor and optional one-time token",
              "AdminCreateActorOutput",
            ),
            "400": errorResponseDoc("Invalid actor id or body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
            "409": errorResponseDoc("Actor already exists"),
          },
        },
      },
      "/api/v1/actors/{id}": {
        delete: {
          operationId: "deleteActor",
          summary: "Delete or deactivate an actor (unrestricted human admin only)",
          tags: ["Admin"],
          parameters: [pathParam("id", "Actor id (`human:<slug>` or `agent:<slug>`)")],
          responses: {
            "200": jsonResponse("Actor removal or deactivation result", "AdminDeleteActorOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
            "404": errorResponseDoc("Actor not found"),
            "409": errorResponseDoc("Cannot remove last active human admin"),
          },
        },
      },
      "/api/v1/actors/{id}/tokens": {
        post: {
          operationId: "issueActorToken",
          summary: "Issue or rotate a bearer token for an actor (unrestricted human admin only)",
          tags: ["Admin"],
          parameters: [pathParam("id", "Actor id")],
          requestBody: jsonRequestBody("AdminIssueTokenBody", false),
          responses: {
            "201": jsonResponse("Issued one-time bearer token", "AdminIssueTokenOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
            "404": errorResponseDoc("Actor not found"),
            "409": errorResponseDoc("Token already exists when rotate=false"),
          },
        },
        delete: {
          operationId: "revokeActorTokens",
          summary:
            "Revoke all bearer and OAuth tokens for an actor (unrestricted human admin only)",
          tags: ["Admin"],
          parameters: [pathParam("id", "Actor id")],
          responses: {
            "200": jsonResponse("Token revocation summary", "AdminRevokeTokensOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
            "404": errorResponseDoc("Actor not found"),
          },
        },
      },
      "/api/v1/acl": {
        get: {
          operationId: "listAcl",
          summary: "List visible path-prefix ACL rules",
          tags: ["Admin"],
          responses: {
            "200": jsonResponse("Visible ACL rules", "AclListOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public read only"),
          },
        },
        post: {
          operationId: "upsertAclRule",
          summary: "Create or update a path-prefix ACL rule (unrestricted human admin only)",
          tags: ["Admin"],
          requestBody: jsonRequestBody("AdminCreateAclBody"),
          responses: {
            "201": jsonResponse("Created or updated ACL rule", "AdminCreateAclOutput"),
            "400": errorResponseDoc("Invalid actor, prefix, or access level"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
          },
        },
      },
      "/api/v1/acl/{id}": {
        delete: {
          operationId: "deleteAclRule",
          summary: "Delete a path-prefix ACL rule by rule id (unrestricted human admin only)",
          tags: ["Admin"],
          parameters: [pathParam("id", "Deterministic base64url ACL rule id")],
          responses: {
            "200": jsonResponse("Deleted ACL rule", "AdminDeleteAclOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
            "404": errorResponseDoc("ACL rule not found"),
          },
        },
      },
      "/api/v1/embed": {
        post: {
          operationId: "reindexEmbeddings",
          summary: "Trigger on-demand vector embedding reindex (unrestricted human admin only)",
          tags: ["Admin"],
          requestBody: jsonRequestBody("AdminEmbedBody", false),
          responses: {
            "200": jsonResponse("Embedding reindex summary", "AdminEmbedOutput"),
            "400": errorResponseDoc("Invalid input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden (unrestricted human admin required)"),
            "503": errorResponseDoc("Embeddings provider not configured"),
          },
        },
      },
      "/api/v1/graph": {
        get: {
          operationId: "getGraph",
          summary: "Query knowledge graph nodes and weighted edges",
          tags: ["Graph"],
          parameters: [
            queryParam("center", { type: "string" }, "Center concept id for local graph"),
            queryParam("depth", { type: "integer", minimum: 1, maximum: 3 }, "Local graph depth"),
            queryParam("as_of", { type: "string" }, "Historical change id, tag, or ISO date"),
            queryParam("folders", { type: "string" }, "Comma-separated top-level folders"),
            queryParam("types", { type: "string" }, "Comma-separated OKF types"),
            queryParam("include_archived", { type: "boolean" }, "Include archived concepts"),
            queryParam("limit", { type: "integer", minimum: 1, maximum: 10000 }, "Max nodes"),
          ],
          responses: {
            "200": jsonResponse("Graph nodes and edges", "GraphOutput"),
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/graph/last-night": {
        get: {
          operationId: "getGraphLastNight",
          summary: "Concept, salience, and link deltas from the latest committed sleep",
          tags: ["Graph"],
          parameters: [
            queryParam("sleep_id", { type: "integer", minimum: 1 }, "Specific sleep run id"),
            queryParam("include_archived", { type: "boolean" }, "Include archived concepts"),
            queryParam("limit", { type: "integer", minimum: 1 }, "Max nodes"),
          ],
          responses: {
            "200": jsonResponse("Last night sleep deltas", "GraphLastNightOutput"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/graph/health": {
        get: {
          operationId: "getGraphHealth",
          summary: "Graph health diagnostics: orphans, islands, and duplicates",
          tags: ["Graph"],
          parameters: [
            queryParam("folders", { type: "string" }, "Comma-separated top-level folders"),
            queryParam("types", { type: "string" }, "Comma-separated OKF types"),
            queryParam("include_archived", { type: "boolean" }, "Include archived concepts"),
            queryParam("limit", { type: "integer", minimum: 1 }, "Max entries"),
            queryParam("island_max_size", { type: "integer", minimum: 2 }, "Max island size"),
          ],
          responses: {
            "200": jsonResponse("Graph health report", "GraphHealthOutput"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/graph/health/fix": {
        post: {
          operationId: "applyGraphHealthFix",
          summary: "Apply a versioned graph health fix (link, archive, or merge_duplicate)",
          tags: ["Graph"],
          requestBody: jsonRequestBody("GraphHealthFixInput"),
          responses: {
            "200": jsonResponse("Applied health fix result", "GraphHealthFixOutput"),
            "400": errorResponseDoc("Invalid input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Concept not found"),
          },
        },
      },
      "/api/v1/graph/agent-view": {
        get: {
          operationId: "getGraphAgentView",
          summary: "Inspect effective per-concept ACL visibility for an actor",
          tags: ["Graph"],
          parameters: [
            queryParam("actor", { type: "string" }, "Target actor id (defaults to caller)"),
            queryParam("folders", { type: "string" }, "Comma-separated top-level folders"),
            queryParam("types", { type: "string" }, "Comma-separated OKF types"),
            queryParam("include_archived", { type: "boolean" }, "Include archived concepts"),
            queryParam("limit", { type: "integer", minimum: 1 }, "Max nodes"),
          ],
          responses: {
            "200": jsonResponse("Agent ACL graph view", "GraphAgentViewOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
      },
      "/api/v1/graph/heat": {
        get: {
          operationId: "getGraphHeat",
          summary: "Normalized concept usage heat over a time window",
          tags: ["Graph"],
          parameters: [
            queryParam(
              "window",
              { type: "string", enum: ["7d", "30d", "90d", "all"] },
              "Aggregation window",
            ),
            queryParam("folders", { type: "string" }, "Comma-separated top-level folders"),
            queryParam("types", { type: "string" }, "Comma-separated OKF types"),
            queryParam("include_archived", { type: "boolean" }, "Include archived concepts"),
            queryParam("limit", { type: "integer", minimum: 1 }, "Max nodes"),
          ],
          responses: {
            "200": jsonResponse("Concept usage heat", "GraphHeatOutput"),
            "401": errorResponseDoc("Unauthorized"),
          },
        },
      },
      "/api/v1/sleeps": {
        post: {
          operationId: "beginSleep",
          summary: "Begin a consolidation sleep cycle (sleeper role required)",
          tags: ["Sleep"],
          requestBody: jsonRequestBody("SleepBeginInput", false),
          responses: {
            "201": jsonResponse("Started sleep cycle and dream packet", "SleepBeginOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Not sleeper or public-read-only"),
            "409": errorResponseDoc("Sleep already running or nothing to do"),
          },
        },
      },
      "/api/v1/sleeps/{id}": {
        patch: {
          operationId: "patchSleep",
          summary: "Stage sleep operations or commit/abort a sleep cycle (sleeper role required)",
          tags: ["Sleep"],
          parameters: [pathParam("id", "Positive integer sleep run id")],
          requestBody: jsonRequestBody("RestSleepPatchBody"),
          responses: {
            "200": jsonResponse("Staged ops or sleep end result", "RestSleepPatchOutput"),
            "400": errorResponseDoc("Invalid sleep id or body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Not sleeper or public-read-only"),
            "409": errorResponseDoc("Sleep not running"),
          },
        },
      },
      "/api/v1/sleep/brief": {
        get: {
          operationId: "getSleepBrief",
          summary: "Get the Morning Brief summary, counts, pending proposals, and recent decisions",
          tags: ["Sleep"],
          parameters: [
            queryParam(
              "status",
              { type: "string", enum: ["pending", "all"] },
              "Filter proposals by status (default 'pending')",
            ),
            queryParam(
              "kind",
              {
                type: "string",
                enum: [
                  "merge",
                  "conflict",
                  "promote",
                  "stale",
                  "link",
                  "rewrite",
                  "archive",
                  "dedupe",
                  "contradiction",
                ],
              },
              "Filter proposals by kind",
            ),
            queryParam(
              "limit",
              { type: "integer", minimum: 1, maximum: 200 },
              "Max proposals to return (default 50)",
            ),
          ],
          responses: {
            "200": jsonResponse("Morning brief payload", "SleepBriefOutput"),
            "400": errorResponseDoc("Invalid query parameters"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public-read-only"),
          },
        },
      },
      "/api/v1/sleep/proposals/bulk-approve": {
        post: {
          operationId: "bulkApproveSleepProposals",
          summary:
            "Bulk-approve safe sleep proposals (never approves human-protected or conflict proposals)",
          tags: ["Sleep"],
          requestBody: jsonRequestBody("RestSleepProposalBulkApproveBody", false),
          responses: {
            "200": jsonResponse("Bulk approval results", "SleepApproveSafeOutput"),
            "400": errorResponseDoc("Invalid body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
      },
      "/api/v1/sleep/proposals/{id}/approve": {
        post: {
          operationId: "approveSleepProposal",
          summary: "Atomically approve a pending sleep proposal and apply its target changes",
          tags: ["Sleep"],
          parameters: [
            pathParam(
              "id",
              "Proposal concept id (URL-encoded if containing slashes, e.g. sleep%2Fproposals%2F1)",
            ),
          ],
          requestBody: jsonRequestBody("RestSleepProposalApproveBody", false),
          responses: {
            "200": jsonResponse("Approved proposal with change id", "SleepApproveOutput"),
            "400": errorResponseDoc("Invalid id or body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Proposal or target not found"),
            "409": errorResponseDoc("Invalid state transition"),
          },
        },
      },
      "/api/v1/sleep/proposals/{id}/reject": {
        post: {
          operationId: "rejectSleepProposal",
          summary: "Reject a pending sleep proposal without modifying any target concept",
          tags: ["Sleep"],
          parameters: [pathParam("id", "Proposal concept id")],
          requestBody: jsonRequestBody("RestSleepProposalRejectBody", false),
          responses: {
            "200": jsonResponse("Rejected proposal", "SleepRejectOutput"),
            "400": errorResponseDoc("Invalid id or body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Proposal not found"),
            "409": errorResponseDoc("Invalid state transition"),
          },
        },
      },
      "/api/v1/sleep/proposals/{id}/revert": {
        post: {
          operationId: "revertSleepProposal",
          summary: "Atomically revert an approved sleep proposal to its pre-approval state",
          tags: ["Sleep"],
          parameters: [pathParam("id", "Proposal concept id")],
          requestBody: jsonRequestBody("RestSleepProposalRevertBody", false),
          responses: {
            "200": jsonResponse("Reverted proposal", "SleepRevertOutput"),
            "400": errorResponseDoc("Invalid id or body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Proposal not found"),
            "409": errorResponseDoc("Invalid state transition"),
          },
        },
      },
      "/api/v1/sleep/run": {
        post: {
          operationId: "runSleepNow",
          summary: "Trigger a local consolidation sleep pass",
          tags: ["Sleep"],
          requestBody: jsonRequestBody("RestSleepRunBody", false),
          responses: {
            "200": jsonResponse("Sleep run result", "SleepRunOutput"),
            "400": errorResponseDoc("Invalid body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public-read-only"),
            "409": errorResponseDoc("Sleep already in progress (SLEEP_IN_PROGRESS)"),
            "422": errorResponseDoc("Sleeper not configured (SLEEPER_NOT_CONFIGURED)"),
          },
        },
      },
      "/api/v1/webhooks": {
        get: {
          operationId: "listWebhooks",
          summary: "List registered webhooks without secrets (human only)",
          tags: ["Webhooks"],
          responses: {
            "200": jsonResponse("Registered webhooks", "WebhookListOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
        post: {
          operationId: "createWebhook",
          summary: "Register a webhook (human only; returns signing secret once)",
          tags: ["Webhooks"],
          requestBody: jsonRequestBody("WebhookCreateInput"),
          responses: {
            "201": jsonResponse("Created webhook with one-time secret", "WebhookCreateOutput"),
            "400": errorResponseDoc("Invalid URL or input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
      },
      "/api/v1/webhooks/{id}": {
        patch: {
          operationId: "enableWebhook",
          summary: "Re-enable a disabled webhook (human only)",
          tags: ["Webhooks"],
          parameters: [pathParam("id", "Webhook id")],
          requestBody: jsonRequestBody("WebhookPatchInput"),
          responses: {
            "200": jsonResponse("Re-enabled webhook summary", "WebhookSummary"),
            "400": errorResponseDoc("Invalid body"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Webhook not found"),
          },
        },
        delete: {
          operationId: "deleteWebhook",
          summary: "Delete a webhook registration (human only)",
          tags: ["Webhooks"],
          parameters: [pathParam("id", "Webhook id")],
          responses: {
            "200": jsonResponse("Deleted webhook confirmation", "WebhookDeleteOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Webhook not found"),
          },
        },
      },
      "/api/v1/webhooks/{id}/deliveries": {
        get: {
          operationId: "listWebhookDeliveries",
          summary: "List recent delivery attempts for a webhook (unrestricted human admin only)",
          tags: ["Webhooks"],
          parameters: [
            pathParam("id", "Webhook id"),
            queryParam(
              "limit",
              { type: "integer", minimum: 1, maximum: 200 },
              "Maximum deliveries to return (default 50)",
            ),
          ],
          responses: {
            "200": jsonResponse("Webhook delivery queue entries", "WebhookDeliveryListOutput"),
            "400": errorResponseDoc("Invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Webhook not found"),
          },
        },
      },
      "/api/v1/webhooks/{id}/test": {
        post: {
          operationId: "testWebhook",
          summary: "Send a signed test delivery to a webhook (unrestricted human admin only)",
          tags: ["Webhooks"],
          parameters: [pathParam("id", "Webhook id")],
          responses: {
            "200": jsonResponse("Test delivery result", "WebhookTestOutput"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "404": errorResponseDoc("Webhook not found"),
          },
        },
      },
      "/api/v1/webhooks/{id}/reply": {
        post: {
          operationId: "replyWebhook",
          summary:
            "Cryptographically signed inbound reply callback to complete or comment on a task (Loredesk HMAC, Slack v0=, Discord Ed25519, Telegram secret token, or ntfy Bearer/HMAC)",
          tags: ["Webhooks"],
          security: [],
          parameters: [pathParam("id", "Webhook id")],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/WebhookReplyInput" },
              },
              "application/x-www-form-urlencoded": {
                schema: {
                  type: "object",
                  properties: {
                    text: { type: "string" },
                    payload: { type: "string" },
                  },
                },
              },
              "text/plain": {
                schema: { type: "string" },
              },
              "message/rfc822": {
                schema: { type: "string" },
              },
            },
          },
          responses: {
            "200": jsonResponse(
              "Reply applied to task (or Discord PING ack)",
              "WebhookReplyOutput",
            ),
            "400": errorResponseDoc("Invalid reply payload"),
            "401": errorResponseDoc("Invalid or missing cryptographic webhook signature"),
            "403": errorResponseDoc("Webhook disabled or actor forbidden"),
            "404": errorResponseDoc("Task not found"),
            "413": errorResponseDoc("Reply body exceeds 64 KiB limit"),
            "415": errorResponseDoc("Unsupported Content-Type"),
          },
        },
      },
      "/api/v1/git-sync": {
        get: {
          operationId: "getGitSyncConfig",
          summary:
            "Get Git sync (OKF mirror) configuration and status without secrets (unrestricted human admin only; denied anonymously)",
          tags: ["Git Sync", "Admin"],
          responses: {
            "200": jsonResponse("Git sync configuration summary", "GitSyncConfigSummary"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
        put: {
          operationId: "updateGitSyncConfig",
          summary:
            "Configure Git sync (OKF mirror) remote, branch, subdir, auth token, and publish options (unrestricted human admin only)",
          tags: ["Git Sync", "Admin"],
          requestBody: jsonRequestBody("GitSyncConfigInput"),
          responses: {
            "200": jsonResponse("Updated Git sync configuration summary", "GitSyncConfigSummary"),
            "400": errorResponseDoc("Invalid remote URL, branch, subdir, or input"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
        delete: {
          operationId: "disableGitSync",
          summary: "Disable Git sync and clear stored auth token (unrestricted human admin only)",
          tags: ["Git Sync", "Admin"],
          responses: {
            "200": jsonResponse("Disabled Git sync configuration summary", "GitSyncConfigSummary"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
          },
        },
      },
      "/api/v1/git-sync/run": {
        post: {
          operationId: "runGitSync",
          summary:
            "Trigger an immediate OKF bundle mirror sync to the configured Git repository (unrestricted human admin only)",
          tags: ["Git Sync", "Admin"],
          responses: {
            "200": jsonResponse("Git sync execution result", "GitSyncRunResult"),
            "400": errorResponseDoc("Git sync not configured or invalid config"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Forbidden or public-read-only"),
            "502": errorResponseDoc("Git remote operation failed (GIT_SYNC_FAILED)"),
          },
        },
      },
      "/api/v1/export": {
        get: {
          operationId: "exportBundle",
          summary: "Export the desk as an OKF .tar.gz archive",
          tags: ["Transfer"],
          parameters: [
            queryParam("as_of", { type: "string" }, "Historical change id, tag, or ISO date"),
            queryParam("include_drafts", { type: "boolean" }, "Include draft concepts"),
          ],
          responses: {
            "200": {
              description: "Gzipped POSIX ustar OKF archive",
              content: {
                "application/gzip": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc("Public read only"),
          },
        },
      },
      "/api/v1/import": {
        post: {
          operationId: "importBundle",
          summary:
            "Import an OKF .tar.gz archive into the desk (unrestricted human admin only, 10 MiB max)",
          tags: ["Transfer", "Admin"],
          parameters: [
            queryParam(
              "onExisting",
              { type: "string", enum: ["skip", "update", "error"], default: "update" },
              "Behaviour when a concept id already exists",
            ),
            queryParam(
              "mode",
              { type: "string", enum: ["merge", "replace"], default: "merge" },
              "Import mode: 'merge' keeps existing concepts not in the archive; 'replace' tombstones them in the same change",
            ),
            queryParam(
              "default_type",
              { type: "string" },
              "Default OKF type when frontmatter omits type",
            ),
            queryParam(
              "default_status",
              { type: "string", enum: ["published", "draft", "archived"] },
              "Default status when loredesk.status is absent",
            ),
            queryParam("log", { type: "string" }, "Optional change message for the import"),
          ],
          requestBody: {
            required: true,
            description: "Gzipped tar archive (.tar.gz) up to 10 MiB",
            content: {
              "application/gzip": {
                schema: { type: "string", format: "binary" },
              },
              "application/x-gzip": {
                schema: { type: "string", format: "binary" },
              },
              "application/octet-stream": {
                schema: { type: "string", format: "binary" },
              },
            },
          },
          responses: {
            "200": jsonResponse("Import summary", "ImportResult"),
            "400": errorResponseDoc("Invalid archive, path traversal, or invalid query parameter"),
            "401": errorResponseDoc("Unauthorized"),
            "403": errorResponseDoc(
              "Forbidden (unrestricted human admin required) or public-read-only",
            ),
            "409": errorResponseDoc("Concept already exists when onExisting=error"),
            "413": errorResponseDoc("Archive exceeds 10 MiB limit"),
            "415": errorResponseDoc("Unsupported media type"),
          },
        },
      },
    },
  };
}
