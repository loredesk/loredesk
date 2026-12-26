import type { AclUnsetResult } from "./acl/acl-service.js";
import type { ActorRole, RemoveActorResult, RevokeTokensResult } from "./actors.js";
import type { Concept } from "./concepts/types.js";
import type {
  AclListOutput,
  AclRuleOutput,
  AdminCreateAclBody,
  AdminCreateActorBody,
  AdminEmbedBody,
  AdminIssueTokenBody,
} from "./contracts/acl.js";
import type { OpenApiDocument } from "./contracts/openapi.js";
import type {
  ActorSummary,
  AgentCoordinationOutput,
  ConceptHistoryOutput,
  DiffOutput,
  EventItem,
  ListActorsOutput,
  ListConceptsOutput,
  ListConceptsQuery,
  ListEventsOutput,
  ListEventsQuery,
  ListProjectsOutput,
  ListTasksOutput,
  ListTasksQuery,
  RestAgentCoordinationQuery,
  RestProjectRoadmapQuery,
  RestTaskHandoffBody,
  RestTaskUpdateBody,
  RestWriteBody,
  TaskHandoffOutput,
  TaskListItem,
} from "./contracts/rest.js";
import type { ConceptStatus } from "./frontmatter.js";
import type { ImportExistingStrategy, ImportResult } from "./okf/types.js";
import type { SearchResult } from "./search/search-service.js";
import type { ReindexEmbeddingsResult } from "./search/vector-search.js";
import type { InboxInput, InboxResult, OrientResult } from "./tasks/inbox-service.js";
import type { ProjectRoadmapOutput } from "./tasks/schedule.js";
import type { TaskClaimResult } from "./tasks/task-service.js";
import type {
  ProjectCreateInput,
  ProjectCreateResult,
  TaskClaimInput,
  TaskCreateInput,
  TaskCreateResult,
  TaskReorderInput,
  TaskReorderResult,
  TaskUpdateResult,
} from "./tasks/types.js";

/** Error thrown by `createLoredeskClient` on non-2xx HTTP responses. */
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

export interface LoredeskClientOptions {
  /** Base URL of the Loredesk server (e.g. `"http://127.0.0.1:8787"`). */
  baseUrl: string;
  /** Optional bearer token attached as `Authorization: Bearer <token>`. */
  token?: string;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
  /** Additional default headers sent on every request. */
  headers?: Record<string, string>;
}

export interface ClientHealthResponse {
  ok: true;
  desk_id: string;
  auth: "local" | "token" | "public-read";
  version?: string;
  local_vault?: boolean;
  counts?: {
    okf_pages: number;
    tasks: number;
  };
}

export interface ClientSearchQuery {
  query?: string;
  q?: string;
  type?: string;
  tags?: string[];
  under?: string;
  include_drafts?: boolean;
  limit?: number;
  as_of?: string;
}

export interface ClientGetConceptQuery {
  with_backlinks?: boolean;
  as_of?: string;
}

export interface ClientWriteConceptOptions {
  ifMatch?: number;
}

export interface ClientWriteConceptResponse {
  id: string;
  version: number;
  status: ConceptStatus;
  broken_links: string[];
}

export interface ClientDiffQuery {
  from: number;
  to: number;
}

export interface ClientTaskUpdateOptions {
  ifMatch?: number;
}

export interface ClientCreateActorResponse {
  actor: ActorSummary;
  token?: string;
  role?: ActorRole;
}

export interface ClientIssueTokenResponse {
  actor: ActorSummary;
  token: string;
  rotated: boolean;
}

export interface ClientCreateAclResponse extends AclRuleOutput {
  id: string;
}

export interface ClientDeleteAclResponse extends AclUnsetResult {
  id: string;
}

export interface ClientExportQuery {
  as_of?: string;
  include_drafts?: boolean;
}

export interface ClientImportOptions {
  onExisting?: ImportExistingStrategy;
  defaultType?: string;
  defaultStatus?: ConceptStatus;
  log?: string;
}

export interface ClientEventStreamOptions {
  types?: string[];
  signal?: AbortSignal;
}

export interface LoredeskClient {
  health(): Promise<ClientHealthResponse>;
  openapi(): Promise<OpenApiDocument>;
  orient(query?: Record<string, never>): Promise<OrientResult>;
  search(query: ClientSearchQuery): Promise<SearchResult>;
  concepts: {
    list(query?: ListConceptsQuery): Promise<ListConceptsOutput>;
    get(id: string, query?: ClientGetConceptQuery): Promise<Concept>;
    write(
      id: string,
      body: RestWriteBody,
      options?: ClientWriteConceptOptions,
    ): Promise<ClientWriteConceptResponse>;
    history(id: string, query?: Record<string, never>): Promise<ConceptHistoryOutput>;
    diff(id: string, query: ClientDiffQuery): Promise<DiffOutput>;
  };
  projects: {
    list(): Promise<ListProjectsOutput>;
    create(body: ProjectCreateInput): Promise<ProjectCreateResult>;
    roadmap(id: string, query?: RestProjectRoadmapQuery): Promise<ProjectRoadmapOutput>;
  };
  tasks: {
    list(query?: ListTasksQuery): Promise<ListTasksOutput>;
    get(id: string): Promise<TaskListItem>;
    create(body: TaskCreateInput): Promise<TaskCreateResult>;
    claim(body?: TaskClaimInput): Promise<TaskClaimResult>;
    update(
      id: string,
      body: RestTaskUpdateBody,
      options?: ClientTaskUpdateOptions,
    ): Promise<TaskUpdateResult>;
    handoff(id: string, body: RestTaskHandoffBody): Promise<TaskHandoffOutput>;
    reorder(body: TaskReorderInput): Promise<TaskReorderResult>;
  };
  agents: {
    coordination(query?: RestAgentCoordinationQuery): Promise<AgentCoordinationOutput>;
  };
  inbox(query?: InboxInput): Promise<InboxResult>;
  actors: {
    list(): Promise<ListActorsOutput>;
    create(body: AdminCreateActorBody): Promise<ClientCreateActorResponse>;
    delete(id: string): Promise<RemoveActorResult>;
    issueToken(id: string, body?: AdminIssueTokenBody): Promise<ClientIssueTokenResponse>;
    revokeTokens(id: string): Promise<RevokeTokensResult>;
  };
  acl: {
    list(): Promise<AclListOutput>;
    create(body: AdminCreateAclBody): Promise<ClientCreateAclResponse>;
    delete(id: string): Promise<ClientDeleteAclResponse>;
  };
  embed(body?: AdminEmbedBody): Promise<ReindexEmbeddingsResult>;
  export(query?: ClientExportQuery): Promise<Uint8Array>;
  import(archive: Uint8Array | ArrayBuffer, options?: ClientImportOptions): Promise<ImportResult>;
  events: {
    list(query?: ListEventsQuery): Promise<ListEventsOutput>;
    stream(options?: ClientEventStreamOptions): AsyncIterable<EventItem>;
  };
}

function encodeConceptPath(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function buildQueryString(
  params: Record<string, string | number | boolean | readonly string[] | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length > 0) {
        sp.set(key, value.join(","));
      }
    } else {
      sp.set(key, String(value));
    }
  }
  const qs = sp.toString();
  return qs === "" ? "" : `?${qs}`;
}

async function parseErrorResponse(response: Response): Promise<LoredeskClientError> {
  const status = response.status;
  const fallbackCode = `HTTP_${status}`;
  const fallbackMessage = response.statusText || `HTTP request failed with status ${status}`;
  let text = "";
  try {
    text = await response.text();
  } catch {
    return new LoredeskClientError(status, fallbackCode, fallbackMessage);
  }
  if (text.trim() === "") {
    return new LoredeskClientError(status, fallbackCode, fallbackMessage);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "error" in parsed &&
      parsed.error !== null &&
      typeof parsed.error === "object"
    ) {
      const errObj = parsed.error as Record<string, unknown>;
      const code = typeof errObj.code === "string" ? errObj.code : fallbackCode;
      const message = typeof errObj.message === "string" ? errObj.message : fallbackMessage;
      const details =
        errObj.details !== null &&
        typeof errObj.details === "object" &&
        !Array.isArray(errObj.details)
          ? (errObj.details as Record<string, unknown>)
          : undefined;
      return new LoredeskClientError(status, code, message, details);
    }
  } catch {
    // Non-JSON response body: fall through to plain text message.
  }
  return new LoredeskClientError(status, fallbackCode, text.trim());
}

/**
 * Creates a lightweight, zero-dependency typed HTTP client for the Loredesk REST API.
 */
export function createLoredeskClient(options: LoredeskClientOptions): LoredeskClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  function buildHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers();
    if (options.headers !== undefined) {
      for (const [k, v] of Object.entries(options.headers)) {
        headers.set(k, v);
      }
    }
    if (options.token !== undefined && options.token !== "") {
      headers.set("authorization", `Bearer ${options.token}`);
    }
    if (extra !== undefined) {
      for (const [k, v] of Object.entries(extra)) {
        headers.set(k, v);
      }
    }
    return headers;
  }

  async function requestJson<T>(
    method: string,
    path: string,
    init: {
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const extraHeaders: Record<string, string> = {
      accept: "application/json",
      ...init.headers,
    };
    let serializedBody: string | undefined;
    if (init.body !== undefined) {
      extraHeaders["content-type"] = "application/json";
      serializedBody = JSON.stringify(init.body);
    }
    const reqInit: RequestInit = {
      method,
      headers: buildHeaders(extraHeaders),
    };
    if (serializedBody !== undefined) {
      reqInit.body = serializedBody;
    }
    if (init.signal !== undefined) {
      reqInit.signal = init.signal;
    }
    const response = await fetchImpl(`${baseUrl}${path}`, reqInit);
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as T;
  }

  async function* streamEvents(
    streamOptions: ClientEventStreamOptions = {},
  ): AsyncGenerator<EventItem, void, undefined> {
    const qs = buildQueryString({
      types: streamOptions.types,
    });
    const internalAbort = new AbortController();
    const externalSignal = streamOptions.signal;
    const onExternalAbort = () => {
      internalAbort.abort();
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/v1/events/stream${qs}`, {
          method: "GET",
          headers: buildHeaders({ accept: "text/event-stream" }),
          signal: internalAbort.signal,
        });
      } catch (error) {
        if (externalSignal?.aborted || internalAbort.signal.aborted) {
          return;
        }
        throw error;
      }

      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
      if (response.body === null) {
        return;
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let dataLines: string[] = [];

      const dispatchFrame = (): EventItem | undefined => {
        if (dataLines.length === 0) return undefined;
        const rawData = dataLines.join("\n");
        dataLines = [];
        return JSON.parse(rawData) as EventItem;
      };

      while (true) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (externalSignal?.aborted || internalAbort.signal.aborted) {
            return;
          }
          throw error;
        }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });

        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          let line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          if (line.endsWith("\r")) {
            line = line.slice(0, -1);
          }

          if (line === "") {
            const event = dispatchFrame();
            if (event !== undefined) {
              yield event;
            }
          } else if (line.startsWith(":")) {
            // SSE comment / keepalive frame.
          } else if (line.startsWith("data:")) {
            const rest = line.slice(5);
            dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
          }

          newlineIdx = buffer.indexOf("\n");
        }
      }

      const trailing = buffer + decoder.decode();
      if (trailing.startsWith("data:")) {
        const rest = trailing.slice(5);
        dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
      }
      const finalEvent = dispatchFrame();
      if (finalEvent !== undefined) {
        yield finalEvent;
      }
    } finally {
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (reader !== undefined) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation errors during teardown.
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore release errors during teardown.
        }
      }
      internalAbort.abort();
    }
  }

  return {
    health: () => requestJson<ClientHealthResponse>("GET", "/api/v1/health"),

    openapi: () => requestJson<OpenApiDocument>("GET", "/api/v1/openapi.json"),

    orient: () => requestJson<OrientResult>("GET", "/api/v1/orient"),

    search: (query) => {
      const qs = buildQueryString({
        q: query.q ?? query.query,
        type: query.type,
        tags: query.tags,
        under: query.under,
        include_drafts: query.include_drafts,
        limit: query.limit,
        as_of: query.as_of,
      });
      return requestJson<SearchResult>("GET", `/api/v1/search${qs}`);
    },

    concepts: {
      list: (query = {}) => {
        const qs = buildQueryString({
          under: query.under,
          type: query.type,
          status: query.status,
          include_archived: query.include_archived,
          limit: query.limit,
        });
        return requestJson<ListConceptsOutput>("GET", `/api/v1/concepts${qs}`);
      },

      get: (id, query = {}) => {
        const qs = buildQueryString({
          with_backlinks: query.with_backlinks,
          as_of: query.as_of,
        });
        return requestJson<Concept>("GET", `/api/v1/concepts/${encodeConceptPath(id)}${qs}`);
      },

      write: (id, body, writeOptions = {}) => {
        const extraHeaders: Record<string, string> = {};
        if (writeOptions.ifMatch !== undefined) {
          extraHeaders["if-match"] = `"${writeOptions.ifMatch}"`;
        }
        return requestJson<ClientWriteConceptResponse>(
          "PUT",
          `/api/v1/concepts/${encodeConceptPath(id)}`,
          {
            body,
            headers: extraHeaders,
          },
        );
      },

      history: (id) =>
        requestJson<ConceptHistoryOutput>(
          "GET",
          `/api/v1/concepts/${encodeConceptPath(id)}?view=history`,
        ),

      diff: (id, query) => {
        const qs = buildQueryString({
          view: "diff",
          from: query.from,
          to: query.to,
        });
        return requestJson<DiffOutput>("GET", `/api/v1/concepts/${encodeConceptPath(id)}${qs}`);
      },
    },

    projects: {
      list: () => requestJson<ListProjectsOutput>("GET", "/api/v1/projects"),
      create: (body) => requestJson<ProjectCreateResult>("POST", "/api/v1/projects", { body }),
      roadmap: (id, query = {}) => {
        const qs = buildQueryString({
          status: query.status,
          assignee: query.assignee,
          priority: query.priority,
          tag: query.tag,
          q: query.q,
          overdue: query.overdue,
          has_due_date: query.has_due_date,
          due_before: query.due_before,
          due_after: query.due_after,
        });
        return requestJson<ProjectRoadmapOutput>(
          "GET",
          `/api/v1/projects/${encodeConceptPath(id)}/roadmap${qs}`,
        );
      },
    },

    tasks: {
      list: (query = {}) => {
        const qs = buildQueryString({
          project: query.project,
          assignee: query.assignee,
          state: query.state,
          status: query.status,
          priority: query.priority,
          tag: query.tag,
          q: query.q,
          overdue: query.overdue,
          has_due_date: query.has_due_date,
          has_proposal: query.has_proposal,
          due_before: query.due_before,
          due_after: query.due_after,
          kind: query.kind,
          parent: query.parent,
          blocks: query.blocks,
          tab: query.tab,
          tab_actor: query.tab_actor,
          include_tab_counts: query.include_tab_counts,
          limit: query.limit,
          offset: query.offset,
          cursor: query.cursor,
        });
        return requestJson<ListTasksOutput>("GET", `/api/v1/tasks${qs}`);
      },

      get: (id) => requestJson<TaskListItem>("GET", `/api/v1/tasks/${encodeConceptPath(id)}`),

      create: (body) => requestJson<TaskCreateResult>("POST", "/api/v1/tasks", { body }),

      claim: (body = {}) => requestJson<TaskClaimResult>("POST", "/api/v1/tasks/claim", { body }),

      update: (id, body, updateOptions = {}) => {
        const extraHeaders: Record<string, string> = {};
        if (updateOptions.ifMatch !== undefined) {
          extraHeaders["if-match"] = `"${updateOptions.ifMatch}"`;
        }
        return requestJson<TaskUpdateResult>("PATCH", `/api/v1/tasks/${encodeConceptPath(id)}`, {
          body,
          headers: extraHeaders,
        });
      },

      handoff: (id, body) =>
        requestJson<TaskHandoffOutput>("POST", `/api/v1/tasks/${encodeConceptPath(id)}/handoff`, {
          body,
        }),

      reorder: (body) => requestJson<TaskReorderResult>("POST", "/api/v1/tasks/reorder", { body }),
    },

    agents: {
      coordination: (query = {}) => {
        const qs = buildQueryString({
          stale_after_hours: query.stale_after_hours,
          project: query.project,
        });
        return requestJson<AgentCoordinationOutput>("GET", `/api/v1/agents/coordination${qs}`);
      },
    },

    inbox: (query = {}) => {
      const qs = buildQueryString({
        since: query.since,
        limit: query.limit,
      });
      return requestJson<InboxResult>("GET", `/api/v1/inbox${qs}`);
    },

    actors: {
      list: () => requestJson<ListActorsOutput>("GET", "/api/v1/actors"),

      create: (body) => requestJson<ClientCreateActorResponse>("POST", "/api/v1/actors", { body }),

      delete: (id) =>
        requestJson<RemoveActorResult>("DELETE", `/api/v1/actors/${encodeURIComponent(id)}`),

      issueToken: (id, body = {}) =>
        requestJson<ClientIssueTokenResponse>(
          "POST",
          `/api/v1/actors/${encodeURIComponent(id)}/tokens`,
          { body },
        ),

      revokeTokens: (id) =>
        requestJson<RevokeTokensResult>(
          "DELETE",
          `/api/v1/actors/${encodeURIComponent(id)}/tokens`,
        ),
    },

    acl: {
      list: () => requestJson<AclListOutput>("GET", "/api/v1/acl"),

      create: (body) => requestJson<ClientCreateAclResponse>("POST", "/api/v1/acl", { body }),

      delete: (id) =>
        requestJson<ClientDeleteAclResponse>("DELETE", `/api/v1/acl/${encodeURIComponent(id)}`),
    },

    embed: (body = {}) => requestJson<ReindexEmbeddingsResult>("POST", "/api/v1/embed", { body }),

    export: async (query = {}) => {
      const qs = buildQueryString({
        as_of: query.as_of,
        include_drafts: query.include_drafts,
      });
      const response = await fetchImpl(`${baseUrl}/api/v1/export${qs}`, {
        method: "GET",
        headers: buildHeaders({ accept: "application/gzip" }),
      });
      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
      return new Uint8Array(await response.arrayBuffer());
    },

    import: async (archive, importOptions = {}) => {
      const qs = buildQueryString({
        onExisting: importOptions.onExisting,
        default_type: importOptions.defaultType,
        default_status: importOptions.defaultStatus,
        log: importOptions.log,
      });
      const bodyBytes =
        archive instanceof ArrayBuffer ? new Uint8Array(archive) : new Uint8Array(archive);
      const response = await fetchImpl(`${baseUrl}/api/v1/import${qs}`, {
        method: "POST",
        headers: buildHeaders({
          "content-type": "application/gzip",
          accept: "application/json",
        }),
        body: bodyBytes,
      });
      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
      return (await response.json()) as ImportResult;
    },

    events: {
      list: (query = {}) => {
        const qs = buildQueryString({
          concept_id: query.concept_id,
          kind: query.kind,
          limit: query.limit,
        });
        return requestJson<ListEventsOutput>("GET", `/api/v1/events${qs}`);
      },

      stream: (streamOptions = {}) => ({
        [Symbol.asyncIterator]: () => streamEvents(streamOptions),
      }),
    },
  };
}
