import {
  type AgentCoordinationOutput,
  AgentCoordinationOutputSchema,
  type ApproveProposalResult,
  type ApproveSafeProposalsResult,
  type Concept,
  type ConceptHistoryOutput,
  ConceptHistoryOutputSchema,
  ConceptSchema,
  type DiffOutput,
  DiffOutputSchema,
  ERROR_HTTP_STATUS,
  ErrorEnvelopeSchema,
  type GitSyncConfigInput,
  type GitSyncConfigSummary,
  GitSyncConfigSummarySchema,
  type GitSyncRunResult,
  GitSyncRunResultSchema,
  type GraphOutput,
  GraphOutputSchema,
  type GraphQueryInput,
  InboxOutputSchema,
  type InstallMethod,
  type ListActorsOutput,
  ListActorsOutputSchema,
  type ListChangesOutput,
  ListChangesOutputSchema,
  type ListChangesQuery,
  type ListConceptsOutput,
  ListConceptsOutputSchema,
  type ListConceptsQuery,
  type ListEventsOutput,
  ListEventsOutputSchema,
  type ListEventsQuery,
  type ListProjectsOutput,
  ListProjectsOutputSchema,
  type ListTasksOutput,
  ListTasksOutputSchema,
  type ListTasksQuery,
  OkfImportOutputSchema,
  OrientOutputSchema,
  type OrientSleepBrief,
  ProjectCreateOutputSchema,
  type ProjectRoadmapEpic,
  type ProjectRoadmapOutput,
  ProjectRoadmapOutputSchema,
  type ProposedClosure,
  type RejectProposalResult,
  type RestProjectRoadmapQuery,
  type RestSleepBriefQuery,
  type RestSleepProposalApproveBody,
  type RestSleepProposalBulkApproveBody,
  type RestSleepProposalRejectBody,
  type RestSleepProposalRevertBody,
  type RestSleepRunBody,
  type RestTaskApproveClosureBody,
  type RestTaskDismissClosureBody,
  type RestTaskDoneBody,
  type RestTaskHandoffBody,
  type RestTaskProposeClosureBody,
  type RevertInput,
  type RevertOutput,
  RevertOutputSchema,
  type RevertProposalResult,
  type RoadmapItem,
  ScratchOutputSchema,
  SearchOutputSchema,
  type SkippedProposal,
  SleepApplyOutputSchema,
  SleepApproveOutputSchema,
  SleepApproveSafeOutputSchema,
  SleepBeginOutputSchema,
  type SleepBriefCounts,
  type SleepBriefLastRun,
  SleepBriefOutputSchema,
  type SleepBriefResult,
  SleepEndOutputSchema,
  type SleeperToolInput,
  type SleeperToolOutput,
  type SleepProposalEvidence,
  type SleepProposalStatus,
  SleepRejectOutputSchema,
  SleepRevertOutputSchema,
  type SleepReviewKindFilter,
  type SleepReviewProposal,
  type SleepReviewProposalKind,
  type SleepRunOutput,
  SleepRunOutputSchema,
  type SystemUpdateInfo,
  SystemUpdateInfoSchema,
  type SystemUpgradeInput,
  type SystemUpgradeResponse,
  SystemUpgradeResponseSchema,
  type TagOutput,
  TagOutputSchema,
  type TaskApproveClosureOutput,
  TaskApproveClosureOutputSchema,
  TaskClaimOutputSchema,
  type TaskCompleteHumanOutput,
  TaskCompleteHumanOutputSchema,
  TaskCreateOutputSchema,
  type TaskDerivedSchedule,
  type TaskDismissClosureOutput,
  TaskDismissClosureOutputSchema,
  type TaskHandoffOutput,
  TaskHandoffOutputSchema,
  type TaskListItem,
  TaskListItemSchema,
  type TaskProposalResponse,
  TaskProposalResponseSchema,
  type TaskProposeDoneOutput,
  TaskProposeDoneOutputSchema,
  type TaskReorderInput,
  type TaskReorderItem,
  TaskReorderOutputSchema,
  type TaskReorderResult,
  type TaskStatusFilter,
  type TaskTab,
  type TaskTabCounts,
  TaskUpdateOutputSchema,
  type ToolInput,
  type ToolOutput,
  type UpdateStatus,
  type WebhookCreateContractInput,
  type WebhookCreateContractOutput,
  WebhookCreateOutputSchema,
  type WebhookDeleteOutput,
  WebhookDeleteOutputSchema,
  type WebhookDeliveryListOutput,
  WebhookDeliveryListOutputSchema,
  type WebhookListOutput,
  WebhookListOutputSchema,
  type WebhookSummaryOutput,
  WebhookSummarySchema,
  type WebhookTestOutput,
  WebhookTestOutputSchema,
  WriteOutputSchema,
} from "@loredesk/core";

export type {
  AgentCoordinationOutput,
  ApproveProposalResult,
  ApproveSafeProposalsResult,
  InstallMethod,
  OrientSleepBrief,
  ProjectRoadmapEpic,
  ProjectRoadmapOutput,
  ProposedClosure,
  RejectProposalResult,
  RestProjectRoadmapQuery,
  RestSleepBriefQuery,
  RestSleepProposalApproveBody,
  RestSleepProposalBulkApproveBody,
  RestSleepProposalRejectBody,
  RestSleepProposalRevertBody,
  RestSleepRunBody,
  RestTaskApproveClosureBody,
  RestTaskDismissClosureBody,
  RestTaskDoneBody,
  RestTaskHandoffBody,
  RestTaskProposeClosureBody,
  RevertProposalResult,
  RoadmapItem,
  SkippedProposal,
  SleepBriefCounts,
  SleepBriefLastRun,
  SleepBriefResult,
  SleepProposalEvidence,
  SleepProposalStatus,
  SleepReviewKindFilter,
  SleepReviewProposal,
  SleepReviewProposalKind,
  SleepRunOutput,
  SystemUpdateInfo,
  SystemUpgradeInput,
  SystemUpgradeResponse,
  TaskApproveClosureOutput,
  TaskCompleteHumanOutput,
  TaskDerivedSchedule,
  TaskDismissClosureOutput,
  TaskHandoffOutput,
  TaskListItem,
  TaskProposalResponse,
  TaskProposeDoneOutput,
  TaskReorderInput,
  TaskReorderItem,
  TaskReorderResult,
  TaskStatusFilter,
  TaskTab,
  TaskTabCounts,
  UpdateStatus,
};

export interface LoredeskClientOptions {
  /** Base URL of the Loredesk HTTP server, e.g. `http://localhost:4747`. */
  baseUrl: string;
  /** Actor header (`X-Loredesk-Actor`) for local single-user mode. */
  actor?: string;
  /** Bearer token (`Authorization: Bearer <token>`). */
  token?: string;
  /** Custom fetch implementation (defaults to global `fetch`). */
  fetch?: typeof globalThis.fetch;
}

export class LoredeskClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "LoredeskClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface HealthResult {
  ok: boolean;
  desk_id?: string;
  auth?: "local" | "token" | "public-read";
  version?: string;
}

function encodeConceptPath(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Typed REST client for Loredesk, validating every response directly against
 * the shared zod schemas from `@loredesk/core`.
 */
export class LoredeskClient {
  readonly #baseUrl: string;
  readonly #actor: string | undefined;
  readonly #token: string | undefined;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: LoredeskClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#actor = options.actor;
    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  /** Returns a copy of this client acting as another actor (same baseUrl and fetch). */
  as(actor: string): LoredeskClient {
    return new LoredeskClient({
      baseUrl: this.#baseUrl,
      actor,
      fetch: this.#fetch,
    });
  }

  async health(): Promise<HealthResult> {
    const res = await this.#raw("GET", "/api/v1/health");
    return (await res.json()) as HealthResult;
  }

  getSystemUpdate(opts: { refresh?: boolean } = {}): Promise<SystemUpdateInfo> {
    const path = opts.refresh ? "/api/system/update?refresh=1" : "/api/system/update";
    return this.#json("GET", path, SystemUpdateInfoSchema);
  }

  triggerSystemUpgrade(opts: SystemUpgradeInput = {}): Promise<SystemUpgradeResponse> {
    return this.#json("POST", "/api/system/upgrade", SystemUpgradeResponseSchema, {
      body: opts,
    });
  }

  orient(): Promise<ToolOutput<"orient">> {
    return this.#json("GET", "/api/v1/orient", OrientOutputSchema);
  }

  search(input: ToolInput<"search">): Promise<ToolOutput<"search">> {
    const params = new URLSearchParams();
    params.set("q", input.query);
    if (input.type !== undefined) params.set("type", input.type);
    if (input.tags !== undefined && input.tags.length > 0) params.set("tags", input.tags.join(","));
    if (input.under !== undefined) params.set("under", input.under);
    if (input.include_drafts !== undefined)
      params.set("include_drafts", String(input.include_drafts));
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.as_of !== undefined) params.set("as_of", input.as_of);
    return this.#json("GET", `/api/v1/search?${params.toString()}`, SearchOutputSchema);
  }

  readConcept(
    id: string,
    options: { with_backlinks?: boolean; as_of?: string } = {},
  ): Promise<Concept> {
    const params = new URLSearchParams();
    if (options.with_backlinks !== undefined) {
      params.set("with_backlinks", String(options.with_backlinks));
    }
    if (options.as_of !== undefined) params.set("as_of", options.as_of);
    const qs = params.toString();
    const path = `/api/v1/concepts/${encodeConceptPath(id)}${qs ? `?${qs}` : ""}`;
    return this.#json("GET", path, ConceptSchema) as Promise<Concept>;
  }

  write(input: ToolInput<"write">): Promise<ToolOutput<"write">> {
    const { id, expected_version, ...body } = input;
    const headers: Record<string, string> = {};
    if (expected_version !== undefined) {
      headers["if-match"] = `"${expected_version}"`;
    }
    return this.#json("PUT", `/api/v1/concepts/${encodeConceptPath(id)}`, WriteOutputSchema, {
      body,
      headers,
    });
  }

  projectCreate(input: ToolInput<"project_create">): Promise<ToolOutput<"project_create">> {
    return this.#json("POST", "/api/v1/projects", ProjectCreateOutputSchema, { body: input });
  }

  taskCreate(input: ToolInput<"task_create">): Promise<ToolOutput<"task_create">> {
    return this.#json("POST", "/api/v1/tasks", TaskCreateOutputSchema, { body: input });
  }

  taskClaim(input: ToolInput<"task_claim"> = {}): Promise<ToolOutput<"task_claim">> {
    return this.#json("POST", "/api/v1/tasks/claim", TaskClaimOutputSchema, { body: input });
  }

  taskUpdate(input: ToolInput<"task_update">): Promise<ToolOutput<"task_update">> {
    const { id, ...body } = input;
    return this.#json("PATCH", `/api/v1/tasks/${encodeConceptPath(id)}`, TaskUpdateOutputSchema, {
      body,
    });
  }

  taskReorder(input: ToolInput<"task_reorder">): Promise<ToolOutput<"task_reorder">> {
    return this.#json("POST", "/api/v1/tasks/reorder", TaskReorderOutputSchema, { body: input });
  }

  getAgentCoordination(
    query: { stale_after_hours?: number; project?: string } = {},
  ): Promise<AgentCoordinationOutput> {
    const params = new URLSearchParams();
    if (query.stale_after_hours !== undefined) {
      params.set("stale_after_hours", String(query.stale_after_hours));
    }
    if (query.project !== undefined) {
      params.set("project", query.project);
    }
    const qs = params.toString();
    return this.#json(
      "GET",
      `/api/v1/agents/coordination${qs ? `?${qs}` : ""}`,
      AgentCoordinationOutputSchema,
    );
  }

  handoffTask(id: string, input: RestTaskHandoffBody): Promise<TaskHandoffOutput> {
    return this.#json(
      "POST",
      `/api/v1/tasks/${encodeConceptPath(id)}/handoff`,
      TaskHandoffOutputSchema,
      { body: input },
    );
  }

  getTaskProposal(id: string): Promise<TaskProposalResponse> {
    return this.#json(
      "GET",
      `/api/v1/tasks/${encodeConceptPath(id)}/proposal`,
      TaskProposalResponseSchema,
    );
  }

  proposeTaskClosure(
    id: string,
    input: RestTaskProposeClosureBody,
  ): Promise<TaskProposeDoneOutput> {
    return this.#json(
      "POST",
      `/api/v1/tasks/${encodeConceptPath(id)}/propose-closure`,
      TaskProposeDoneOutputSchema,
      { body: input },
    );
  }

  approveTaskClosure(
    id: string,
    input: RestTaskApproveClosureBody = {},
  ): Promise<TaskApproveClosureOutput> {
    return this.#json(
      "POST",
      `/api/v1/tasks/${encodeConceptPath(id)}/approve-closure`,
      TaskApproveClosureOutputSchema,
      { body: input },
    );
  }

  dismissTaskClosure(
    id: string,
    input: RestTaskDismissClosureBody = {},
  ): Promise<TaskDismissClosureOutput> {
    return this.#json(
      "POST",
      `/api/v1/tasks/${encodeConceptPath(id)}/dismiss-closure`,
      TaskDismissClosureOutputSchema,
      { body: input },
    );
  }

  completeTaskHuman(id: string, input: RestTaskDoneBody = {}): Promise<TaskCompleteHumanOutput> {
    return this.#json(
      "POST",
      `/api/v1/tasks/${encodeConceptPath(id)}/done`,
      TaskCompleteHumanOutputSchema,
      { body: input },
    );
  }

  inbox(input: ToolInput<"inbox"> = {}): Promise<ToolOutput<"inbox">> {
    const params = new URLSearchParams();
    if (input.since !== undefined) params.set("since", String(input.since));
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    const qs = params.toString();
    return this.#json("GET", `/api/v1/inbox${qs ? `?${qs}` : ""}`, InboxOutputSchema);
  }

  scratch(input: ToolInput<"scratch">): Promise<ToolOutput<"scratch">> {
    return this.#json("POST", "/api/v1/scratch", ScratchOutputSchema, { body: input });
  }

  history(id: string): Promise<ConceptHistoryOutput> {
    return this.#json(
      "GET",
      `/api/v1/concepts/${encodeConceptPath(id)}?view=history`,
      ConceptHistoryOutputSchema,
    );
  }

  diff(id: string, from: number, to: number): Promise<DiffOutput> {
    const params = new URLSearchParams({ view: "diff", from: String(from), to: String(to) });
    return this.#json(
      "GET",
      `/api/v1/concepts/${encodeConceptPath(id)}?${params.toString()}`,
      DiffOutputSchema,
    );
  }

  changes(query: ListChangesQuery = {}): Promise<ListChangesOutput> {
    const params = new URLSearchParams();
    if (query.actor !== undefined) params.set("actor", query.actor);
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (query.before !== undefined) params.set("before", query.before);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.#json("GET", `/api/v1/changes${qs ? `?${qs}` : ""}`, ListChangesOutputSchema);
  }

  revert(changeId: string, options: RevertInput = {}): Promise<RevertOutput> {
    return this.#json(
      "POST",
      `/api/v1/changes/${encodeURIComponent(changeId)}/revert`,
      RevertOutputSchema,
      { body: options },
    );
  }

  tag(name: string): Promise<TagOutput> {
    return this.#json("POST", "/api/v1/tags", TagOutputSchema, { body: { name } });
  }

  sleepBegin(
    input: SleeperToolInput<"sleep_begin"> = {},
  ): Promise<SleeperToolOutput<"sleep_begin">> {
    return this.#json("POST", "/api/v1/sleeps", SleepBeginOutputSchema, { body: input });
  }

  sleepApply(input: SleeperToolInput<"sleep_apply">): Promise<SleeperToolOutput<"sleep_apply">> {
    return this.#json("PATCH", `/api/v1/sleeps/${input.sleep_id}`, SleepApplyOutputSchema, {
      body: { ops: input.ops },
    });
  }

  sleepEnd(input: SleeperToolInput<"sleep_end">): Promise<SleeperToolOutput<"sleep_end">> {
    return this.#json("PATCH", `/api/v1/sleeps/${input.sleep_id}`, SleepEndOutputSchema, {
      body: { end: { commit: input.commit, summary: input.summary } },
    });
  }

  sleepBrief(query: RestSleepBriefQuery = {}): Promise<SleepBriefResult> {
    const params = new URLSearchParams();
    if (query.status !== undefined) params.set("status", query.status);
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.#json(
      "GET",
      `/api/v1/sleep/brief${qs ? `?${qs}` : ""}`,
      SleepBriefOutputSchema,
    ) as Promise<SleepBriefResult>;
  }

  approveSleepProposal(
    id: string,
    input: RestSleepProposalApproveBody = {},
  ): Promise<ApproveProposalResult> {
    return this.#json(
      "POST",
      `/api/v1/sleep/proposals/${encodeURIComponent(id)}/approve`,
      SleepApproveOutputSchema,
      { body: input },
    ) as Promise<ApproveProposalResult>;
  }

  rejectSleepProposal(
    id: string,
    input: RestSleepProposalRejectBody = {},
  ): Promise<RejectProposalResult> {
    return this.#json(
      "POST",
      `/api/v1/sleep/proposals/${encodeURIComponent(id)}/reject`,
      SleepRejectOutputSchema,
      { body: input },
    ) as Promise<RejectProposalResult>;
  }

  revertSleepProposal(
    id: string,
    input: RestSleepProposalRevertBody = {},
  ): Promise<RevertProposalResult> {
    return this.#json(
      "POST",
      `/api/v1/sleep/proposals/${encodeURIComponent(id)}/revert`,
      SleepRevertOutputSchema,
      { body: input },
    ) as Promise<RevertProposalResult>;
  }

  bulkApproveSleepProposals(
    input: RestSleepProposalBulkApproveBody = {},
  ): Promise<ApproveSafeProposalsResult> {
    return this.#json(
      "POST",
      "/api/v1/sleep/proposals/bulk-approve",
      SleepApproveSafeOutputSchema,
      { body: input },
    ) as Promise<ApproveSafeProposalsResult>;
  }

  runSleep(input: RestSleepRunBody = {}): Promise<SleepRunOutput> {
    return this.#json("POST", "/api/v1/sleep/run", SleepRunOutputSchema, {
      body: input,
    }) as Promise<SleepRunOutput>;
  }

  async exportTarGz(
    options: { as_of?: string; include_drafts?: boolean } = {},
  ): Promise<Uint8Array> {
    const params = new URLSearchParams();
    if (options.as_of !== undefined) params.set("as_of", options.as_of);
    if (options.include_drafts !== undefined) {
      params.set("include_drafts", String(options.include_drafts));
    }
    const qs = params.toString();
    const res = await this.#raw("GET", `/api/v1/export${qs ? `?${qs}` : ""}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async okfImport(input: ToolInput<"okf_import">): Promise<ToolOutput<"okf_import">> {
    const res = await this.#raw("POST", "/mcp", {
      headers: { accept: "application/json, text/event-stream" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "okf_import",
          arguments: input,
        },
      },
    });
    const rpc = (await res.json()) as {
      result?: {
        isError?: boolean;
        content?: { type: string; text?: string }[];
      };
      error?: { code?: number; message?: string };
    };
    if (rpc.error) {
      throw new LoredeskClientError(400, "MCP_ERROR", rpc.error.message ?? "MCP request failed");
    }
    const text = rpc.result?.content?.[0]?.text;
    if (typeof text !== "string") {
      throw new LoredeskClientError(500, "INVALID_RESPONSE", "Empty MCP tool response");
    }
    const payload = JSON.parse(text) as unknown;
    if (rpc.result?.isError === true) {
      const parsedErr = ErrorEnvelopeSchema.safeParse(payload);
      if (parsedErr.success) {
        const { code, message, details } = parsedErr.data.error;
        const status =
          code in ERROR_HTTP_STATUS
            ? ERROR_HTTP_STATUS[code as keyof typeof ERROR_HTTP_STATUS]
            : 400;
        throw new LoredeskClientError(status, code, message, details);
      }
      throw new LoredeskClientError(400, "MCP_TOOL_ERROR", text);
    }
    return OkfImportOutputSchema.parse(payload);
  }

  graph(query: GraphQueryInput = {}): Promise<GraphOutput> {
    const params = new URLSearchParams();
    if (query.center !== undefined) params.set("center", query.center);
    if (query.depth !== undefined) params.set("depth", String(query.depth));
    if (query.as_of !== undefined) params.set("as_of", query.as_of);
    if (query.folders !== undefined && query.folders.length > 0) {
      params.set("folders", query.folders.map((f) => (f === "" ? "(root)" : f)).join(","));
    }
    if (query.types !== undefined && query.types.length > 0) {
      params.set("types", query.types.join(","));
    }
    if (query.include_archived !== undefined) {
      params.set("include_archived", String(query.include_archived));
    }
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.#json("GET", `/api/v1/graph${qs ? `?${qs}` : ""}`, GraphOutputSchema);
  }

  listConcepts(query: ListConceptsQuery = {}): Promise<ListConceptsOutput> {
    const params = new URLSearchParams();
    if (query.under !== undefined) params.set("under", query.under);
    if (query.type !== undefined) params.set("type", query.type);
    if (query.status !== undefined) params.set("status", query.status);
    if (query.include_archived !== undefined) {
      params.set("include_archived", String(query.include_archived));
    }
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.#json("GET", `/api/v1/concepts${qs ? `?${qs}` : ""}`, ListConceptsOutputSchema);
  }

  listProjects(): Promise<ListProjectsOutput> {
    return this.#json("GET", "/api/v1/projects", ListProjectsOutputSchema);
  }

  projectRoadmap(
    project: string,
    query: RestProjectRoadmapQuery = {},
  ): Promise<ProjectRoadmapOutput> {
    const params = new URLSearchParams();
    if (query.status !== undefined) params.set("status", query.status);
    if (query.assignee !== undefined) params.set("assignee", query.assignee);
    if (query.priority !== undefined) params.set("priority", String(query.priority));
    if (query.tag !== undefined) params.set("tag", query.tag);
    if (query.q !== undefined) params.set("q", query.q);
    if (query.overdue !== undefined) params.set("overdue", String(query.overdue));
    if (query.has_due_date !== undefined) params.set("has_due_date", String(query.has_due_date));
    if (query.due_before !== undefined) params.set("due_before", query.due_before);
    if (query.due_after !== undefined) params.set("due_after", query.due_after);
    const qs = params.toString();
    return this.#json(
      "GET",
      `/api/v1/projects/${encodeConceptPath(project)}/roadmap${qs ? `?${qs}` : ""}`,
      ProjectRoadmapOutputSchema,
    ) as Promise<ProjectRoadmapOutput>;
  }

  listTasks(query: ListTasksQuery = {}): Promise<ListTasksOutput> {
    const params = new URLSearchParams();
    if (query.project !== undefined) params.set("project", query.project);
    if (query.assignee !== undefined) params.set("assignee", query.assignee);
    if (query.state !== undefined) params.set("state", query.state);
    if (query.status !== undefined) params.set("status", query.status);
    if (query.priority !== undefined) params.set("priority", String(query.priority));
    if (query.tag !== undefined) params.set("tag", query.tag);
    if (query.q !== undefined) params.set("q", query.q);
    if (query.overdue !== undefined) params.set("overdue", String(query.overdue));
    if (query.has_due_date !== undefined) params.set("has_due_date", String(query.has_due_date));
    if (query.has_proposal !== undefined) params.set("has_proposal", String(query.has_proposal));
    if (query.due_before !== undefined) params.set("due_before", query.due_before);
    if (query.due_after !== undefined) params.set("due_after", query.due_after);
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (query.parent !== undefined) params.set("parent", query.parent);
    if (query.blocks !== undefined) params.set("blocks", query.blocks);
    if (query.tab !== undefined) params.set("tab", query.tab);
    if (query.tab_actor !== undefined) params.set("tab_actor", query.tab_actor);
    if (query.include_tab_counts !== undefined) {
      params.set("include_tab_counts", String(query.include_tab_counts));
    }
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    const qs = params.toString();
    return this.#json("GET", `/api/v1/tasks${qs ? `?${qs}` : ""}`, ListTasksOutputSchema);
  }

  getTask(id: string): Promise<TaskListItem> {
    return this.#json("GET", `/api/v1/tasks/${encodeConceptPath(id)}`, TaskListItemSchema);
  }

  listEvents(query: ListEventsQuery = {}): Promise<ListEventsOutput> {
    const params = new URLSearchParams();
    if (query.concept_id !== undefined) params.set("concept_id", query.concept_id);
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.#json("GET", `/api/v1/events${qs ? `?${qs}` : ""}`, ListEventsOutputSchema);
  }

  listActors(): Promise<ListActorsOutput> {
    return this.#json("GET", "/api/v1/actors", ListActorsOutputSchema);
  }

  createWebhook(input: WebhookCreateContractInput): Promise<WebhookCreateContractOutput> {
    return this.#json("POST", "/api/v1/webhooks", WebhookCreateOutputSchema, { body: input });
  }

  listWebhooks(): Promise<WebhookListOutput> {
    return this.#json("GET", "/api/v1/webhooks", WebhookListOutputSchema);
  }

  enableWebhook(id: string): Promise<WebhookSummaryOutput> {
    return this.#json("PATCH", `/api/v1/webhooks/${encodeURIComponent(id)}`, WebhookSummarySchema, {
      body: { enabled: true },
    });
  }

  deleteWebhook(id: string): Promise<WebhookDeleteOutput> {
    return this.#json(
      "DELETE",
      `/api/v1/webhooks/${encodeURIComponent(id)}`,
      WebhookDeleteOutputSchema,
    );
  }

  listWebhookDeliveries(
    id: string,
    options: { limit?: number } = {},
  ): Promise<WebhookDeliveryListOutput> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const qs = params.toString();
    return this.#json(
      "GET",
      `/api/v1/webhooks/${encodeURIComponent(id)}/deliveries${qs ? `?${qs}` : ""}`,
      WebhookDeliveryListOutputSchema,
    );
  }

  testWebhook(id: string): Promise<WebhookTestOutput> {
    return this.#json(
      "POST",
      `/api/v1/webhooks/${encodeURIComponent(id)}/test`,
      WebhookTestOutputSchema,
      { body: {} },
    );
  }

  async getGitSync(): Promise<GitSyncConfigSummary> {
    return this.#json("GET", "/api/v1/git-sync", GitSyncConfigSummarySchema);
  }

  async updateGitSync(input: GitSyncConfigInput): Promise<GitSyncConfigSummary> {
    return this.#json("PUT", "/api/v1/git-sync", GitSyncConfigSummarySchema, { body: input });
  }

  async runGitSync(): Promise<GitSyncRunResult> {
    return this.#json("POST", "/api/v1/git-sync/run", GitSyncRunResultSchema, { body: {} });
  }

  async disableGitSync(): Promise<GitSyncConfigSummary> {
    return this.#json("DELETE", "/api/v1/git-sync", GitSyncConfigSummarySchema);
  }

  async #json<T>(
    method: string,
    path: string,
    schema: { parse(data: unknown): T },
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const res = await this.#raw(method, path, options);
    const data = (await res.json()) as unknown;
    return schema.parse(data);
  }

  async #raw(
    method: string,
    path: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...options.headers };
    if (this.#token !== undefined) {
      headers.authorization = `Bearer ${this.#token}`;
    } else if (this.#actor !== undefined) {
      headers["x-loredesk-actor"] = this.#actor;
    }

    const init: RequestInit = { method, headers };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    const res = await this.#fetch(`${this.#baseUrl}${path}`, init);
    if (!res.ok) {
      let code = "HTTP_ERROR";
      let message = `HTTP ${res.status} ${res.statusText}`;
      let details: Record<string, unknown> | undefined;
      try {
        const parsed = ErrorEnvelopeSchema.safeParse(await res.json());
        if (parsed.success) {
          code = parsed.data.error.code;
          message = parsed.data.error.message;
          details = parsed.data.error.details;
        }
      } catch {
        // Non-JSON error body
      }
      throw new LoredeskClientError(res.status, code, message, details);
    }
    return res;
  }
}

export function createClient(options: LoredeskClientOptions): LoredeskClient {
  return new LoredeskClient(options);
}
