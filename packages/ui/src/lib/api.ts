import { resolveExportFilename } from "./export-bundle.js";
import type {
  ActorSummary,
  AgentCoordinationResponse,
  ChangeSummary,
  Concept,
  ConceptListItem,
  ConceptListOutput,
  ConceptSort,
  ConceptStatus,
  DiffOutput,
  EmbeddingsTestInput,
  EventItem,
  GitSyncConfigInput,
  GitSyncConfigSummary,
  GitSyncRunResult,
  GraphAgentViewOutput,
  GraphHealthFixInput,
  GraphHealthFixOutput,
  GraphHealthOutput,
  GraphHeatOutput,
  GraphHeatWindow,
  GraphLastNightOutput,
  GraphOutput,
  HealthOutput,
  HistoryEntry,
  OrientOutput,
  ProjectCreateInput,
  ProjectRoadmapOutput,
  ProjectSummary,
  RevertOutput,
  SearchOutput,
  SearchSort,
  SleepApproveOutput,
  SleepApproveSafeOutput,
  SleepBriefOutput,
  SleepRejectOutput,
  SleepRevertOutput,
  SleepRunOutput,
  SleepTestInput,
  SleepTestResponse,
  SystemUpdateInfo,
  SystemUpgradeResponse,
  TagOutput,
  TaskApproveClosureInput,
  TaskApproveClosureOutput,
  TaskClaimOutput,
  TaskCreateInput,
  TaskDismissClosureInput,
  TaskDismissClosureOutput,
  TaskHandoffInput,
  TaskHandoffOutput,
  TaskListItem,
  TaskProposalResponse,
  TaskProposeClosureInput,
  TaskProposeClosureOutput,
  TaskStateName,
  TaskStatusFilter,
  TaskTab,
  TaskTabCounts,
  TaskUpdateInput,
  TaskUpdateOutput,
  VaultCredentialMutationKind,
  VaultCredentialsResponse,
  VaultDeleteCredentialResponse,
  VaultEmbeddingsApiCredential,
  VaultFetchModelsInput,
  VaultFetchModelsOutput,
  VaultPutEmbeddingsApiInput,
  VaultPutSleepLlmInput,
  VaultPutWebhookInput,
  VaultSleepLlmCredential,
  VaultStatus,
  VaultWebhookUpsertResponse,
  WebhookTestResponse,
  WriteConceptInput,
  WriteConceptOutput,
} from "./types.js";

export const DEFAULT_RATE_LIMIT_RETRY_AFTER = 60;

export function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (headerValue === null) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(seconds) && seconds >= 0) {
      return seconds;
    }
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diff = Math.ceil((dateMs - Date.now()) / 1000);
    if (diff > 0) return diff;
  }
  return undefined;
}

export function formatRateLimitMessage(retryAfter?: number): string {
  const seconds =
    typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
      ? Math.ceil(retryAfter)
      : DEFAULT_RATE_LIMIT_RETRY_AFTER;
  return `Too many requests, retry in ${seconds}s`;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  readonly retryAfter: number | undefined;
  readonly statusCode: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    retryAfter?: number,
    statusCode?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
    this.statusCode = statusCode;
  }
}

export function isRateLimitError(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 429 || error.code === "RATE_LIMITED");
}

export function formatApiError(
  error: unknown,
  options: { includeCode?: boolean; fallback?: string } = {},
): string {
  if (isRateLimitError(error)) {
    return formatRateLimitMessage(error.retryAfter);
  }
  if (error instanceof ApiError) {
    return options.includeCode ? `[${error.code}] ${error.message}` : error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return options.fallback ?? String(error);
}

function encodeConceptPath(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export interface SubscribeEventsOptions {
  types?: string[];
  onOpen?: () => void;
  onEvent: () => void;
  onClose?: () => void;
  onError?: (err: unknown) => void;
}

export interface ProjectRoadmapParams {
  status?: TaskStatusFilter;
  assignee?: string;
  priority?: number;
  tag?: string;
  q?: string;
  overdue?: boolean;
  has_due_date?: boolean;
  due_before?: string;
  due_after?: string;
}

export interface ExportBundleOutput {
  blob: Blob;
  filename: string;
}

export interface ListTasksParams {
  project?: string;
  assignee?: string;
  state?: TaskStateName;
  status?: TaskStatusFilter;
  priority?: number;
  tag?: string;
  q?: string;
  overdue?: boolean;
  has_due_date?: boolean;
  has_proposal?: boolean;
  due_before?: string;
  due_after?: string;
  kind?: string;
  tab?: TaskTab;
  tab_actor?: string;
  include_tab_counts?: boolean;
  limit?: number;
  offset?: number;
  cursor?: string;
}

export interface ListTasksResponse {
  tasks: TaskListItem[];
  total: number;
  has_more: boolean;
  next_cursor?: string;
  tab_counts?: TaskTabCounts;
}

export async function listAllTasks(
  api: ApiClient,
  params: Omit<ListTasksParams, "limit" | "offset" | "cursor"> = {},
  options?: { signal?: AbortSignal; pageSize?: number },
): Promise<{ tasks: TaskListItem[]; total: number; tab_counts?: TaskTabCounts }> {
  const pageSize = Math.min(500, Math.max(1, options?.pageSize ?? 500));
  const merged: TaskListItem[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let total: number | undefined;
  let tabCounts: TaskTabCounts | undefined;

  while (true) {
    const res = await api.listTasks(
      {
        ...params,
        limit: pageSize,
        ...(cursor !== undefined ? { cursor } : {}),
      },
      options?.signal !== undefined ? { signal: options.signal } : undefined,
    );
    if (typeof res.total === "number") {
      total = res.total;
    }
    if (res.tab_counts !== undefined) {
      tabCounts = res.tab_counts;
    }
    for (const task of res.tasks) {
      if (!seen.has(task.id)) {
        seen.add(task.id);
        merged.push(task);
      }
    }
    if (!res.has_more || !res.next_cursor || res.tasks.length === 0) {
      break;
    }
    cursor = res.next_cursor;
  }

  return {
    tasks: merged,
    total: total ?? merged.length,
    ...(tabCounts !== undefined ? { tab_counts: tabCounts } : {}),
  };
}

export interface ApiClient {
  readonly actor: string;
  health(): Promise<HealthOutput>;
  exportBundle(): Promise<ExportBundleOutput>;
  getSystemUpdate(options?: { force?: boolean }): Promise<SystemUpdateInfo>;
  triggerSystemUpgrade(targetVersion?: string): Promise<SystemUpgradeResponse>;
  orient(
    params?: { include_types?: boolean },
    options?: { signal?: AbortSignal },
  ): Promise<OrientOutput>;
  subscribeEvents(options: SubscribeEventsOptions): () => void;
  search(
    params: {
      query: string;
      type?: string;
      under?: string;
      status?: ConceptStatus;
      sort?: SearchSort;
      include_drafts?: boolean;
      paginate?: boolean;
      offset?: number;
      limit?: number;
    },
    options?: { signal?: AbortSignal },
  ): Promise<SearchOutput>;
  listConcepts(
    params?: {
      under?: string;
      type?: string;
      status?: string;
      sort?: ConceptSort;
      include_archived?: boolean;
      paginate?: boolean;
      offset?: number;
      limit?: number;
    },
    options?: { signal?: AbortSignal },
  ): Promise<ConceptListOutput>;
  readConcept(id: string, opts?: { with_backlinks?: boolean; as_of?: string }): Promise<Concept>;
  writeConcept(input: WriteConceptInput): Promise<WriteConceptOutput>;
  history(id: string): Promise<{ id: string; revisions: HistoryEntry[] }>;
  diff(id: string, from: number, to: number): Promise<DiffOutput>;
  revert(
    target: string,
    log?: string,
    options?: { expected_version?: number },
  ): Promise<RevertOutput>;
  listChanges(params?: {
    actor?: string;
    kind?: string;
    limit?: number;
    before?: string;
  }): Promise<{ changes: ChangeSummary[]; next_cursor?: string }>;
  createTag(name: string): Promise<TagOutput>;
  listProjects(): Promise<{ projects: ProjectSummary[] }>;
  createProject(input: ProjectCreateInput): Promise<{ id: string; version: number }>;
  getProjectRoadmap(
    projectId: string,
    params?: ProjectRoadmapParams,
  ): Promise<ProjectRoadmapOutput>;
  listTasks(
    params?: ListTasksParams,
    options?: { signal?: AbortSignal },
  ): Promise<ListTasksResponse>;
  getTask(id: string, options?: { signal?: AbortSignal }): Promise<TaskListItem>;
  createTask(input: TaskCreateInput): Promise<{ id: string; state: "open"; ready: boolean }>;
  claimTask(input: { id?: string; project?: string; kind?: string }): Promise<TaskClaimOutput>;
  updateTask(id: string, input: TaskUpdateInput): Promise<TaskUpdateOutput>;
  getAgentCoordination(params?: {
    stale_after_hours?: number;
    project?: string;
  }): Promise<AgentCoordinationResponse>;
  handoffTask(id: string, input: TaskHandoffInput): Promise<TaskHandoffOutput>;
  approveTaskClosure(id: string, body?: TaskApproveClosureInput): Promise<TaskApproveClosureOutput>;
  dismissTaskClosure(id: string, body?: TaskDismissClosureInput): Promise<TaskDismissClosureOutput>;
  proposeTaskClosure(id: string, body: TaskProposeClosureInput): Promise<TaskProposeClosureOutput>;
  getTaskProposal(id: string): Promise<TaskProposalResponse>;
  listEvents(params?: {
    concept_id?: string;
    kind?: string;
    limit?: number;
  }): Promise<{ events: EventItem[] }>;
  listActors(): Promise<{ actors: ActorSummary[] }>;
  graph(params?: {
    center?: string;
    depth?: number;
    as_of?: string;
    folders?: string[];
    types?: string[];
    include_archived?: boolean;
    limit?: number;
  }): Promise<GraphOutput>;
  graphLastNight(params?: {
    sleep_id?: number;
    include_archived?: boolean;
    limit?: number;
  }): Promise<GraphLastNightOutput>;
  graphHealth(params?: {
    folders?: string[];
    types?: string[];
    include_archived?: boolean;
    limit?: number;
    island_max_size?: number;
  }): Promise<GraphHealthOutput>;
  graphHealthFix(input: GraphHealthFixInput): Promise<GraphHealthFixOutput>;
  graphAgentView(params?: {
    actor?: string;
    folders?: string[];
    types?: string[];
    include_archived?: boolean;
    limit?: number;
  }): Promise<GraphAgentViewOutput>;
  graphHeat(params?: {
    window?: GraphHeatWindow;
    folders?: string[];
    types?: string[];
    include_archived?: boolean;
    limit?: number;
  }): Promise<GraphHeatOutput>;
  sleepBrief(params?: {
    status?: "pending" | "all";
    kind?: string;
    limit?: number;
  }): Promise<SleepBriefOutput>;
  approveSleepProposal(
    id: string,
    input?: {
      body?: string;
      edited_body?: string;
      title?: string;
      edited_title?: string;
      note?: string;
    },
  ): Promise<SleepApproveOutput>;
  rejectSleepProposal(id: string, input?: { reason?: string }): Promise<SleepRejectOutput>;
  revertSleepProposal(id: string, input?: { log?: string }): Promise<SleepRevertOutput>;
  bulkApproveSleepProposals(input?: {
    proposal_ids?: string[];
    only_safe?: boolean;
  }): Promise<SleepApproveSafeOutput>;
  runSleep(input?: {
    dry_run?: boolean;
    focus?: string[];
    max_items?: number;
  }): Promise<SleepRunOutput>;
  getVaultStatus(): Promise<VaultStatus>;
  getVaultCredentials(): Promise<VaultCredentialsResponse>;
  putVaultCredential(
    kind: "sleep_llm",
    body: VaultPutSleepLlmInput,
  ): Promise<VaultSleepLlmCredential>;
  putVaultCredential(
    kind: "embeddings_api",
    body: VaultPutEmbeddingsApiInput,
  ): Promise<VaultEmbeddingsApiCredential>;
  putVaultCredential(
    kind: "webhook",
    body: VaultPutWebhookInput,
  ): Promise<VaultWebhookUpsertResponse>;
  putVaultCredential(
    kind: VaultCredentialMutationKind,
    body: VaultPutSleepLlmInput | VaultPutEmbeddingsApiInput | VaultPutWebhookInput,
  ): Promise<VaultSleepLlmCredential | VaultEmbeddingsApiCredential | VaultWebhookUpsertResponse>;
  deleteVaultCredential(kind: VaultCredentialMutationKind): Promise<VaultDeleteCredentialResponse>;
  deleteVaultWebhook(id: string): Promise<VaultDeleteCredentialResponse>;
  testSleepConnection(body?: SleepTestInput): Promise<SleepTestResponse>;
  testEmbeddingsCredential(body?: EmbeddingsTestInput): Promise<SleepTestResponse>;
  testWebhookCredential(id: string): Promise<WebhookTestResponse>;
  fetchVaultModels(
    body: VaultFetchModelsInput,
    options?: { signal?: AbortSignal },
  ): Promise<VaultFetchModelsOutput>;
  getGitSync(): Promise<GitSyncConfigSummary>;
  updateGitSync(input: GitSyncConfigInput): Promise<GitSyncConfigSummary>;
  runGitSync(): Promise<GitSyncRunResult>;
  disableGitSync(): Promise<GitSyncConfigSummary>;
}

export interface CreateApiClientOptions {
  /** Acting actor id (sent as `x-loredesk-actor` only when no Bearer token is set). */
  actor?: string;
  /** Actor Bearer token; when set, sent as `Authorization: Bearer <token>` and `x-loredesk-actor` is omitted. */
  token?: string;
  /** Optional API base URL prefix (defaults to same origin). */
  baseUrl?: string;
  /** Invoked whenever any API response returns HTTP 401 (`UNAUTHORIZED`). */
  onUnauthorized?: (error: ApiError) => void;
  /** Invoked whenever any API response returns HTTP 403 (`PUBLIC_READ_ONLY`). */
  onPublicReadOnly?: (error: ApiError) => void;
}

export function createApiClient(
  actorOrOptions: string | CreateApiClientOptions,
  baseUrl = "",
): ApiClient {
  const opts: CreateApiClientOptions =
    typeof actorOrOptions === "string" ? { actor: actorOrOptions, baseUrl } : actorOrOptions;
  const actor = opts.actor ?? "";
  const token = opts.token?.trim() || undefined;
  const prefix = (opts.baseUrl ?? "").replace(/\/+$/, "");
  const onUnauthorized = opts.onUnauthorized;
  const onPublicReadOnly = opts.onPublicReadOnly;

  function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    if (token) {
      headers.authorization = `Bearer ${token}`;
    } else if (actor) {
      headers["x-loredesk-actor"] = actor;
    }
    if (extra) {
      Object.assign(headers, extra);
    }
    return headers;
  }

  async function parseErrorResponse(res: Response): Promise<ApiError> {
    let code = "HTTP_ERROR";
    let message = res.statusText ? `HTTP ${res.status} ${res.statusText}` : `HTTP ${res.status}`;
    let details: Record<string, unknown> | undefined;
    let statusCode: number | undefined;
    try {
      const parsed = (await res.json()) as {
        error?: {
          code?: string;
          message?: string;
          details?: Record<string, unknown>;
          status_code?: number;
        };
      };
      if (parsed.error?.code && parsed.error.message) {
        code = parsed.error.code;
        message = parsed.error.message;
        details = parsed.error.details;
        if (typeof parsed.error.status_code === "number") {
          statusCode = parsed.error.status_code;
        }
      }
    } catch {
      // Non-JSON response
    }
    const isRateLimited = res.status === 429 || code === "RATE_LIMITED";
    const parsedRetryAfter = parseRetryAfterSeconds(res.headers.get("retry-after"));
    const retryAfter = isRateLimited
      ? (parsedRetryAfter ?? DEFAULT_RATE_LIMIT_RETRY_AFTER)
      : parsedRetryAfter;
    if (isRateLimited) {
      if (code === "HTTP_ERROR") code = "RATE_LIMITED";
      message = formatRateLimitMessage(retryAfter);
    }
    return new ApiError(res.status, code, message, details, retryAfter, statusCode);
  }

  async function request<T>(
    method: string,
    path: string,
    options: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<T> {
    const headers = buildAuthHeaders(options.headers);
    const init: RequestInit = { method, headers };
    if (options.signal !== undefined) {
      init.signal = options.signal;
    }
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(`${prefix}${path}`, init);
    if (!res.ok) {
      const err = await parseErrorResponse(res);
      if (res.status === 401 || err.code === "UNAUTHORIZED") {
        onUnauthorized?.(err);
      } else if (res.status === 403 && err.code === "PUBLIC_READ_ONLY") {
        onPublicReadOnly?.(err);
      }
      throw err;
    }
    return (await res.json()) as T;
  }

  return {
    actor,

    health: () => request<HealthOutput>("GET", "/api/v1/health"),

    exportBundle: async () => {
      const res = await fetch(`${prefix}/api/v1/export`, {
        method: "GET",
        headers: buildAuthHeaders(),
      });
      if (!res.ok) {
        throw await parseErrorResponse(res);
      }
      const blob = await res.blob();
      const filename = resolveExportFilename(res.headers.get("content-disposition"));
      return { blob, filename };
    },

    getSystemUpdate: (options) =>
      request<SystemUpdateInfo>(
        "GET",
        options?.force ? "/api/system/update?refresh=1" : "/api/system/update",
      ),

    triggerSystemUpgrade: (targetVersion) =>
      request<SystemUpgradeResponse>("POST", "/api/system/upgrade", {
        body: targetVersion ? { target_version: targetVersion } : {},
      }),

    orient: (params, options) => {
      const qs = new URLSearchParams();
      if (params?.include_types) qs.set("include_types", "true");
      const q = qs.toString();
      return request<OrientOutput>(
        "GET",
        `/api/v1/orient${q ? `?${q}` : ""}`,
        options?.signal !== undefined ? { signal: options.signal } : {},
      );
    },

    subscribeEvents: (options) => {
      const controller = new AbortController();
      let closed = false;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

      const qs = new URLSearchParams();
      if (options.types && options.types.length > 0) {
        qs.set("types", options.types.join(","));
      }
      const query = qs.toString();
      const headers = buildAuthHeaders({ accept: "text/event-stream" });

      const run = async () => {
        try {
          const res = await fetch(`${prefix}/api/v1/events/stream${query ? `?${query}` : ""}`, {
            method: "GET",
            headers,
            signal: controller.signal,
          });
          if (closed) return;
          if (!res.ok) {
            const err = new ApiError(
              res.status,
              "HTTP_ERROR",
              `HTTP ${res.status} ${res.statusText}`,
            );
            if (res.status === 401) {
              onUnauthorized?.(err);
            }
            options.onError?.(err);
            return;
          }
          if (!res.body) return;
          if (!closed) options.onOpen?.();

          reader = res.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";
          let hasData = false;

          while (!closed) {
            const chunk = await reader.read();
            if (closed || chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });

            let newlineIdx = buffer.indexOf("\n");
            while (newlineIdx !== -1) {
              let line = buffer.slice(0, newlineIdx);
              buffer = buffer.slice(newlineIdx + 1);
              if (line.endsWith("\r")) {
                line = line.slice(0, -1);
              }
              if (line === "") {
                if (hasData) {
                  hasData = false;
                  if (!closed) options.onEvent();
                }
              } else if (line.startsWith("data:")) {
                hasData = true;
              }
              newlineIdx = buffer.indexOf("\n");
            }
          }

          if (!closed) {
            const trailing = buffer + decoder.decode();
            if (trailing.startsWith("data:")) {
              hasData = true;
            }
            if (hasData) {
              options.onEvent();
            }
            options.onClose?.();
          }
        } catch (err: unknown) {
          if (closed || controller.signal.aborted) return;
          options.onError?.(err);
        } finally {
          if (reader) {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel errors during teardown
            }
            try {
              reader.releaseLock();
            } catch {
              // Ignore releaseLock errors during teardown
            }
            reader = undefined;
          }
        }
      };

      void run();

      return () => {
        if (closed) return;
        closed = true;
        controller.abort();
        if (reader) {
          const activeReader = reader;
          reader = undefined;
          void activeReader.cancel().catch(() => {});
        }
      };
    },

    search: (params, options) => {
      const qs = new URLSearchParams({ q: params.query });
      if (params.type) qs.set("type", params.type);
      if (params.under) qs.set("under", params.under);
      if (params.status) qs.set("status", params.status);
      if (params.sort) qs.set("sort", params.sort);
      if (params.include_drafts !== undefined) {
        qs.set("include_drafts", String(params.include_drafts));
      }
      if (params.paginate !== undefined) {
        qs.set("paginate", String(params.paginate));
      }
      if (params.offset !== undefined) qs.set("offset", String(params.offset));
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      return request<SearchOutput>(
        "GET",
        `/api/v1/search?${qs.toString()}`,
        options?.signal !== undefined ? { signal: options.signal } : {},
      );
    },

    listConcepts: (params = {}, options) => {
      const qs = new URLSearchParams();
      if (params.under) qs.set("under", params.under);
      if (params.type) qs.set("type", params.type);
      if (params.status) qs.set("status", params.status);
      if (params.sort) qs.set("sort", params.sort);
      if (params.include_archived !== undefined) {
        qs.set("include_archived", String(params.include_archived));
      }
      if (params.paginate !== undefined) {
        qs.set("paginate", String(params.paginate));
      }
      if (params.offset !== undefined) qs.set("offset", String(params.offset));
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<ConceptListOutput>(
        "GET",
        `/api/v1/concepts${q ? `?${q}` : ""}`,
        options?.signal !== undefined ? { signal: options.signal } : {},
      );
    },

    readConcept: (id, opts = {}) => {
      const qs = new URLSearchParams();
      if (opts.with_backlinks) qs.set("with_backlinks", "true");
      if (opts.as_of) qs.set("as_of", opts.as_of);
      const q = qs.toString();
      return request<Concept>(
        "GET",
        `/api/v1/concepts/${encodeConceptPath(id)}${q ? `?${q}` : ""}`,
      );
    },

    writeConcept: (input) => {
      const { id, expected_version, ...body } = input;
      const headers: Record<string, string> = {};
      if (expected_version !== undefined) {
        headers["if-match"] = `"${expected_version}"`;
      }
      return request<WriteConceptOutput>("PUT", `/api/v1/concepts/${encodeConceptPath(id)}`, {
        body,
        headers,
      });
    },

    history: (id) =>
      request<{ id: string; revisions: HistoryEntry[] }>(
        "GET",
        `/api/v1/concepts/${encodeConceptPath(id)}?view=history`,
      ),

    diff: (id, from, to) =>
      request<DiffOutput>(
        "GET",
        `/api/v1/concepts/${encodeConceptPath(id)}?view=diff&from=${from}&to=${to}`,
      ),

    revert: (target, log, options) => {
      const body: { log?: string; expected_version?: number } = {};
      if (log) body.log = log;
      if (options?.expected_version !== undefined) {
        body.expected_version = options.expected_version;
      }
      return request<RevertOutput>("POST", `/api/v1/changes/${encodeConceptPath(target)}/revert`, {
        body,
      });
    },

    listChanges: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.actor) qs.set("actor", params.actor);
      if (params.kind) qs.set("kind", params.kind);
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      if (params.before !== undefined) qs.set("before", params.before);
      const q = qs.toString();
      return request<{ changes: ChangeSummary[]; next_cursor?: string }>(
        "GET",
        `/api/v1/changes${q ? `?${q}` : ""}`,
      );
    },

    createTag: (name) => request<TagOutput>("POST", "/api/v1/tags", { body: { name } }),

    listProjects: () => request<{ projects: ProjectSummary[] }>("GET", "/api/v1/projects"),

    createProject: (input) =>
      request<{ id: string; version: number }>("POST", "/api/v1/projects", { body: input }),

    getProjectRoadmap: (projectId, params = {}) => {
      const qs = new URLSearchParams();
      if (params.status) qs.set("status", params.status);
      if (params.assignee) qs.set("assignee", params.assignee);
      if (params.priority !== undefined) qs.set("priority", String(params.priority));
      if (params.tag) qs.set("tag", params.tag);
      if (params.q) qs.set("q", params.q);
      if (params.overdue !== undefined) qs.set("overdue", String(params.overdue));
      if (params.has_due_date !== undefined) qs.set("has_due_date", String(params.has_due_date));
      if (params.due_before) qs.set("due_before", params.due_before);
      if (params.due_after) qs.set("due_after", params.due_after);
      const q = qs.toString();
      return request<ProjectRoadmapOutput>(
        "GET",
        `/api/v1/projects/${encodeConceptPath(projectId)}/roadmap${q ? `?${q}` : ""}`,
      );
    },

    listTasks: (params = {}, options) => {
      const qs = new URLSearchParams();
      if (params.project) qs.set("project", params.project);
      if (params.assignee) qs.set("assignee", params.assignee);
      if (params.state) qs.set("state", params.state);
      if (params.status) qs.set("status", params.status);
      if (params.priority !== undefined) qs.set("priority", String(params.priority));
      if (params.tag) qs.set("tag", params.tag);
      if (params.q) qs.set("q", params.q);
      if (params.overdue !== undefined) qs.set("overdue", String(params.overdue));
      if (params.has_due_date !== undefined) qs.set("has_due_date", String(params.has_due_date));
      if (params.has_proposal !== undefined) qs.set("has_proposal", String(params.has_proposal));
      if (params.due_before) qs.set("due_before", params.due_before);
      if (params.due_after) qs.set("due_after", params.due_after);
      if (params.kind) qs.set("kind", params.kind);
      if (params.tab) qs.set("tab", params.tab);
      if (params.tab_actor) qs.set("tab_actor", params.tab_actor);
      if (params.include_tab_counts !== undefined) {
        qs.set("include_tab_counts", String(params.include_tab_counts));
      }
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      if (params.offset !== undefined) qs.set("offset", String(params.offset));
      if (params.cursor) qs.set("cursor", params.cursor);
      const q = qs.toString();
      return request<ListTasksResponse>(
        "GET",
        `/api/v1/tasks${q ? `?${q}` : ""}`,
        options?.signal !== undefined ? { signal: options.signal } : {},
      );
    },

    getTask: (id, options) =>
      request<TaskListItem>(
        "GET",
        `/api/v1/tasks/${encodeConceptPath(id)}`,
        options?.signal !== undefined ? { signal: options.signal } : {},
      ),

    createTask: (input) =>
      request<{ id: string; state: "open"; ready: boolean }>("POST", "/api/v1/tasks", {
        body: input,
      }),

    claimTask: (input) => request<TaskClaimOutput>("POST", "/api/v1/tasks/claim", { body: input }),

    updateTask: (id, input) =>
      request<TaskUpdateOutput>("PATCH", `/api/v1/tasks/${encodeConceptPath(id)}`, { body: input }),

    getAgentCoordination: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.stale_after_hours !== undefined) {
        qs.set("stale_after_hours", String(params.stale_after_hours));
      }
      if (params.project) qs.set("project", params.project);
      const q = qs.toString();
      return request<AgentCoordinationResponse>(
        "GET",
        `/api/v1/agents/coordination${q ? `?${q}` : ""}`,
      );
    },

    handoffTask: (id, input) =>
      request<TaskHandoffOutput>("POST", `/api/v1/tasks/${encodeConceptPath(id)}/handoff`, {
        body: input,
      }),

    approveTaskClosure: (id, body = {}) =>
      request<TaskApproveClosureOutput>(
        "POST",
        `/api/v1/tasks/${encodeConceptPath(id)}/approve-closure`,
        { body },
      ),

    dismissTaskClosure: (id, body = {}) =>
      request<TaskDismissClosureOutput>(
        "POST",
        `/api/v1/tasks/${encodeConceptPath(id)}/dismiss-closure`,
        { body },
      ),

    proposeTaskClosure: (id, body) =>
      request<TaskProposeClosureOutput>(
        "POST",
        `/api/v1/tasks/${encodeConceptPath(id)}/propose-closure`,
        { body },
      ),

    getTaskProposal: (id) =>
      request<TaskProposalResponse>("GET", `/api/v1/tasks/${encodeConceptPath(id)}/proposal`),

    listEvents: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.concept_id) qs.set("concept_id", params.concept_id);
      if (params.kind) qs.set("kind", params.kind);
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<{ events: EventItem[] }>("GET", `/api/v1/events${q ? `?${q}` : ""}`);
    },

    listActors: () => request<{ actors: ActorSummary[] }>("GET", "/api/v1/actors"),

    graph: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.center) qs.set("center", params.center);
      if (params.depth !== undefined) qs.set("depth", String(params.depth));
      if (params.as_of) qs.set("as_of", params.as_of);
      if (params.folders && params.folders.length > 0) {
        qs.set("folders", params.folders.map((f) => (f === "" ? "(root)" : f)).join(","));
      }
      if (params.types && params.types.length > 0) {
        qs.set("types", params.types.join(","));
      }
      if (params.include_archived !== undefined) {
        qs.set("include_archived", String(params.include_archived));
      }
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<GraphOutput>("GET", `/api/v1/graph${q ? `?${q}` : ""}`);
    },

    graphLastNight: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.sleep_id !== undefined) qs.set("sleep_id", String(params.sleep_id));
      if (params.include_archived !== undefined) {
        qs.set("include_archived", String(params.include_archived));
      }
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<GraphLastNightOutput>("GET", `/api/v1/graph/last-night${q ? `?${q}` : ""}`);
    },

    graphHealth: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.folders && params.folders.length > 0) {
        qs.set("folders", params.folders.map((f) => (f === "" ? "(root)" : f)).join(","));
      }
      if (params.types && params.types.length > 0) {
        qs.set("types", params.types.join(","));
      }
      if (params.include_archived !== undefined) {
        qs.set("include_archived", String(params.include_archived));
      }
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      if (params.island_max_size !== undefined) {
        qs.set("island_max_size", String(params.island_max_size));
      }
      const q = qs.toString();
      return request<GraphHealthOutput>("GET", `/api/v1/graph/health${q ? `?${q}` : ""}`);
    },

    graphHealthFix: (input) =>
      request<GraphHealthFixOutput>("POST", "/api/v1/graph/health/fix", { body: input }),

    graphAgentView: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.actor) qs.set("actor", params.actor);
      if (params.folders && params.folders.length > 0) {
        qs.set("folders", params.folders.map((f) => (f === "" ? "(root)" : f)).join(","));
      }
      if (params.types && params.types.length > 0) {
        qs.set("types", params.types.join(","));
      }
      if (params.include_archived !== undefined) {
        qs.set("include_archived", String(params.include_archived));
      }
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<GraphAgentViewOutput>("GET", `/api/v1/graph/agent-view${q ? `?${q}` : ""}`);
    },

    graphHeat: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.window) qs.set("window", params.window);
      if (params.folders && params.folders.length > 0) {
        qs.set("folders", params.folders.map((f) => (f === "" ? "(root)" : f)).join(","));
      }
      if (params.types && params.types.length > 0) {
        qs.set("types", params.types.join(","));
      }
      if (params.include_archived !== undefined) {
        qs.set("include_archived", String(params.include_archived));
      }
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<GraphHeatOutput>("GET", `/api/v1/graph/heat${q ? `?${q}` : ""}`);
    },

    sleepBrief: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.status) qs.set("status", params.status);
      if (params.kind) qs.set("kind", params.kind);
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      const q = qs.toString();
      return request<SleepBriefOutput>("GET", `/api/v1/sleep/brief${q ? `?${q}` : ""}`);
    },

    approveSleepProposal: (id, input = {}) =>
      request<SleepApproveOutput>(
        "POST",
        `/api/v1/sleep/proposals/${encodeURIComponent(id)}/approve`,
        { body: input },
      ),

    rejectSleepProposal: (id, input = {}) =>
      request<SleepRejectOutput>(
        "POST",
        `/api/v1/sleep/proposals/${encodeURIComponent(id)}/reject`,
        { body: input },
      ),

    revertSleepProposal: (id, input = {}) =>
      request<SleepRevertOutput>(
        "POST",
        `/api/v1/sleep/proposals/${encodeURIComponent(id)}/revert`,
        { body: input },
      ),

    bulkApproveSleepProposals: (input = {}) =>
      request<SleepApproveSafeOutput>("POST", "/api/v1/sleep/proposals/bulk-approve", {
        body: input,
      }),

    runSleep: (input = {}) =>
      request<SleepRunOutput>("POST", "/api/v1/sleep/run", {
        body: input,
      }),

    getVaultStatus: () => request<VaultStatus>("GET", "/api/v1/vault/status"),

    getVaultCredentials: () =>
      request<VaultCredentialsResponse>("GET", "/api/v1/vault/credentials"),

    putVaultCredential: ((
      kind: VaultCredentialMutationKind,
      body: VaultPutSleepLlmInput | VaultPutEmbeddingsApiInput | VaultPutWebhookInput,
    ) =>
      request<VaultSleepLlmCredential | VaultEmbeddingsApiCredential | VaultWebhookUpsertResponse>(
        "PUT",
        `/api/v1/vault/credentials/${encodeURIComponent(kind)}`,
        { body },
      )) as ApiClient["putVaultCredential"],

    deleteVaultCredential: (kind) =>
      request<VaultDeleteCredentialResponse>(
        "DELETE",
        `/api/v1/vault/credentials/${encodeURIComponent(kind)}`,
      ),

    deleteVaultWebhook: (id) =>
      request<VaultDeleteCredentialResponse>(
        "DELETE",
        `/api/v1/vault/credentials/webhook/${encodeURIComponent(id)}`,
      ),

    testSleepConnection: (body = {}) =>
      request<SleepTestResponse>("POST", "/api/v1/sleep/test", { body }),

    testEmbeddingsCredential: (body = {}) =>
      request<SleepTestResponse>("POST", "/api/v1/vault/credentials/embeddings_api/test", {
        body,
      }),

    testWebhookCredential: (id) =>
      request<WebhookTestResponse>(
        "POST",
        `/api/v1/vault/credentials/webhook/${encodeURIComponent(id)}/test`,
        { body: {} },
      ),

    fetchVaultModels: (body, options) =>
      request<VaultFetchModelsOutput>("POST", "/api/v1/vault/models", {
        body,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }),

    getGitSync: () => request<GitSyncConfigSummary>("GET", "/api/v1/git-sync"),

    updateGitSync: (input) =>
      request<GitSyncConfigSummary>("PUT", "/api/v1/git-sync", { body: input }),

    runGitSync: () => request<GitSyncRunResult>("POST", "/api/v1/git-sync/run", { body: {} }),

    disableGitSync: () => request<GitSyncConfigSummary>("DELETE", "/api/v1/git-sync"),
  };
}
