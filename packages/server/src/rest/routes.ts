import {
  AdminCreateAclBodySchema,
  AdminCreateActorBodySchema,
  AdminEmbedBodySchema,
  AdminIssueTokenBodySchema,
  assertNoDueInTaskUpdate,
  type ConceptStatus,
  type Desk,
  DISCORD_SIGNATURE_HEADER,
  DISCORD_TIMESTAMP_HEADER,
  decodeAclRuleId,
  type EventItem,
  encodeAclRuleId,
  extractTarGz,
  extractTaskIdFromPlusAddress,
  extractTaskIdFromText,
  GitSyncConfigInputSchema,
  GitSyncConfigSummarySchema,
  GitSyncRunResultSchema,
  GraphAgentViewQuerySchema,
  type GraphHealthFixInput,
  GraphHealthFixInputSchema,
  GraphHealthQuerySchema,
  GraphHeatQuerySchema,
  GraphLastNightQuerySchema,
  GraphQuerySchema,
  generateOpenApiSpec,
  hasReadRestrictions,
  hasWriteRestrictions,
  type ImportExistingStrategy,
  type ImportMode,
  InboxInputSchema,
  importFiles,
  isConceptStatus,
  isPublicReadTool,
  isSleeperConfiguredFromEnv,
  ListChangesQuerySchema,
  ListEventsQuerySchema,
  ListTasksQuerySchema,
  LocalVaultStore,
  LoredeskError,
  mapError,
  ProjectCreateInputSchema,
  PUBLIC_READ_ONLY_MESSAGE,
  parseActorId,
  parseRawRfc5322Email,
  RestAgentCoordinationQuerySchema,
  RestListConceptsQuerySchema,
  RestOrientQuerySchema,
  RestProjectRoadmapQuerySchema,
  RestSearchQuerySchema,
  RestSleepBriefQuerySchema,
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
  renderBundle,
  ScratchInputSchema,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  SleepBeginInputSchema,
  type SleepOp,
  SleepRunOutputSchema,
  stripQuotedEmailReply,
  stripUndefined,
  TagInputSchema,
  TaskClaimInputSchema,
  TaskCreateInputSchema,
  TaskReorderInputSchema,
  TELEGRAM_SECRET_TOKEN_HEADER,
  type ToolName,
  verifyBearerSecret,
  verifyDiscordInteractionSignature,
  verifySlackWebhookSignature,
  verifyTelegramSecretToken,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WebhookCreateInputSchema,
  type WebhookDnsLookup,
  WebhookPatchInputSchema,
  WebhookReplyInputSchema,
  WebhookReplyOutputSchema,
  WebhookTestOutputSchema,
} from "@loredesk/core";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type AuthMode,
  DEFAULT_LOCAL_ACTOR,
  type HttpPrincipal,
  isVerifiedHumanPrincipal,
  type ResolveBearerToken,
  resolveHttpActor,
  resolveHttpPrincipal,
  resolvePrincipalAcl,
} from "../actor.js";
import { MAX_JSON_BODY_BYTES, readBoundedBodyBytes } from "../bounded-body.js";
import { isJsonContentType } from "../security.js";
import { WebhookDispatcher, type WebhookTestSender } from "../webhooks/dispatcher.js";
import {
  collectServerSleepSecrets,
  redactSleepSecrets,
  redactSleepValue,
  type SleepRunner,
} from "./sleep-redact.js";
import { createTarGz } from "./tar.js";
import { registerVaultRoutes } from "./vault-routes.js";

export interface RegisterRestOptions {
  desk: Desk;
  defaultActor?: string;
  authMode?: AuthMode;
  browserSessionSecret?: string;
  version?: string;
  resolveBearerToken?: ResolveBearerToken;
  sleepRunner?: SleepRunner;
  webhookTestSender?: WebhookTestSender;
  onGitSyncPublish?: () => void;
  env?: Record<string, string | undefined>;
  allowLocalVault?: boolean;
  vault?: LocalVaultStore;
  vaultPath?: string;
  sleepTestFetch?: typeof globalThis.fetch;
  sleepTestLookup?: WebhookDnsLookup;
  sleepTestAllowPrivate?: boolean;
}

const MAX_IMPORT_ARCHIVE_BYTES = 10 * 1024 * 1024;
const MAX_WEBHOOK_REPLY_BODY_BYTES = 64 * 1024;
const WEBHOOK_REPLY_PATH_RE = /^\/api\/v1\/webhooks\/[^/]+\/reply$/;
const IMPORT_EXISTING_STRATEGIES = new Set<ImportExistingStrategy>(["skip", "update", "error"]);
const IMPORT_MODES = new Set<ImportMode>(["merge", "replace"]);
const SSE_KEEPALIVE_MS = 15_000;
const SSE_TYPE_FILTER_RE = /^(?:\*|[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?:\.\*)?)$/;

function parseEventTypeFilters(url: URL): string[] | undefined {
  const rawParams = url.searchParams.getAll("types");
  if (rawParams.length === 0) return undefined;
  const patterns: string[] = [];
  for (const raw of rawParams) {
    const parts = raw.split(",");
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed === "" || !SSE_TYPE_FILTER_RE.test(trimmed)) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Invalid event type filter '${trimmed}': expected event kind or prefix glob (e.g. 'concept.written', 'task.*')`,
        );
      }
      patterns.push(trimmed);
    }
  }
  return patterns.length > 0 ? patterns : undefined;
}

function matchesEventTypeFilters(kind: string, filters: readonly string[]): boolean {
  for (const filter of filters) {
    if (filter === "*") return true;
    if (filter.endsWith(".*")) {
      if (kind.startsWith(filter.slice(0, -1))) return true;
    } else if (kind === filter) {
      return true;
    }
  }
  return false;
}

function readBoundedImportBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  return readBoundedBodyBytes(request, maxBytes, "Import archive");
}

function errorResponse(c: Context, error: unknown): Response {
  const mapped = mapError(error);
  return c.json(mapped.body, mapped.status as ContentfulStatusCode);
}

async function parseJsonBody(request: Request, allowEmpty = false): Promise<unknown> {
  const bytes = await readBoundedBodyBytes(request, MAX_JSON_BODY_BYTES, "Request body");
  const text = new TextDecoder().decode(bytes);
  if (text.trim() === "") {
    if (allowEmpty) return {};
    throw new TypeError("Request body must be valid JSON");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("Request body must be valid JSON");
  }
}

function nonEmptyParam(value: string | null): string | undefined {
  if (value === null || value.trim() === "") return undefined;
  return value;
}

function parseBoolParam(value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new TypeError(`Expected boolean query parameter, got '${value}'`);
}

function parseListParam(
  url: URL,
  name: string,
  mapItem?: (raw: string) => string,
): string[] | undefined {
  const items = url.searchParams
    .getAll(name)
    .flatMap((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
    )
    .map((s) => (mapItem ? mapItem(s) : s));
  return items.length > 0 ? items : undefined;
}

function parseIntParam(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (!/^-?\d+$/.test(value)) {
    throw new TypeError(`Query parameter '${name}' must be an integer`);
  }
  const num = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(num)) {
    throw new TypeError(`Query parameter '${name}' must be a safe integer`);
  }
  return num;
}

function parseNumberParam(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) {
    throw new TypeError(`Query parameter '${name}' must be a finite number`);
  }
  return parsed;
}

function parseIfMatch(header: string | undefined): number | undefined {
  if (header === undefined || header.trim() === "") return undefined;
  const trimmed = header.trim();
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(trimmed);
  if (!match?.[1]) {
    throw new TypeError(`Invalid If-Match header: '${header}'`);
  }
  const version = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(`Invalid If-Match version: '${header}'`);
  }
  return version;
}

function extractRawTail(url: string, prefix: string): string {
  const pathname = new URL(url).pathname;
  if (!pathname.startsWith(prefix)) return "";
  return pathname.slice(prefix.length);
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new LoredeskError("INVALID_ID", "Malformed URL-encoded concept id");
  }
}

function normalizeTaskIdParam(raw: string): string {
  const decoded = decodePathParam(raw);
  // ASSUMPTION: accept both full task concept id (`tasks/t-xxxxxx`) and bare `t-xxxxxx` on /api/v1/tasks/{id}.
  if (/^t-[a-z2-7]{6}$/.test(decoded)) {
    return `tasks/${decoded}`;
  }
  return decoded;
}

function normalizeProjectIdParam(raw: string): string {
  const decoded = decodePathParam(raw);
  if (decoded.startsWith("projects/")) return decoded;
  if (decoded !== "" && !decoded.includes("/")) return `projects/${decoded}`;
  return decoded;
}

function assertPublicReadAllowed(tool: ToolName): void {
  if (!isPublicReadTool(tool)) {
    throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
  }
}

function requireVerifiedHumanApproval(
  principal: HttpPrincipal,
  nonHumanMessage: string,
  id: string,
): void {
  if (principal.kind !== "actor" || parseActorId(principal.actor).kind !== "human") {
    throw new LoredeskError("NOT_ASSIGNED_TO_YOU", nonHumanMessage, {
      id,
      actor: principal.kind === "actor" ? principal.actor : "anonymous",
    });
  }
  if (!isVerifiedHumanPrincipal(principal)) {
    throw new LoredeskError(
      "UNAUTHORIZED",
      "Human approvals require a verified Bearer token or local Web UI browser session.",
      { id, actor: principal.actor },
    );
  }
}

function setNoStore(c: Context): void {
  c.header("Cache-Control", "no-store");
}

function isAdminRestRoute(method: string, path: string): boolean {
  if (
    path === "/api/v1/webhooks" ||
    path.startsWith("/api/v1/webhooks/") ||
    path === "/api/v1/git-sync" ||
    path.startsWith("/api/v1/git-sync/") ||
    path === "/api/v1/vault" ||
    path.startsWith("/api/v1/vault/") ||
    path === "/api/v1/sleep/test"
  ) {
    return true;
  }
  if (
    method === "POST" &&
    (path === "/api/v1/actors" ||
      path === "/api/v1/acl" ||
      path === "/api/v1/embed" ||
      path === "/api/v1/import")
  ) {
    return true;
  }
  if (
    method === "DELETE" &&
    (path.startsWith("/api/v1/actors/") || path.startsWith("/api/v1/acl/"))
  ) {
    return true;
  }
  if (method === "POST" && /^\/api\/v1\/actors\/[^/]+\/tokens$/.test(path)) {
    return true;
  }
  return false;
}

/**
 * Registers the Loredesk REST API routes from docs/spec.md under `/api/v1`.
 */
export function registerRestRoutes(app: Hono, options: RegisterRestOptions): void {
  const { desk } = options;
  const defaultActor = options.defaultActor ?? DEFAULT_LOCAL_ACTOR;
  const authMode: AuthMode = options.authMode ?? "local";
  const sleepRunner = options.sleepRunner;
  const webhookTestSender: WebhookTestSender =
    options.webhookTestSender ??
    ((target) =>
      new WebhookDispatcher({
        webhooks: desk.webhooks,
        clock: desk.clock,
      }).sendTest(target));
  const routeEnv = options.env ?? (typeof process !== "undefined" ? process.env : {});
  const allowLocalVault = options.allowLocalVault === true;
  const explicitVault: LocalVaultStore | undefined = allowLocalVault
    ? (options.vault ??
      (options.vaultPath !== undefined
        ? new LocalVaultStore({ vaultPath: options.vaultPath, env: routeEnv, clock: desk.clock })
        : routeEnv.LOREDESK_VAULT_PATH?.trim()
          ? new LocalVaultStore({ env: routeEnv, clock: desk.clock })
          : undefined))
    : undefined;
  let lazyVault: LocalVaultStore | undefined = explicitVault;
  const getVault = (): LocalVaultStore => {
    if (!allowLocalVault) {
      throw new LoredeskError("FORBIDDEN", "Local vault is disabled on this server instance.");
    }
    if (lazyVault === undefined) {
      lazyVault = new LocalVaultStore({ env: routeEnv, clock: desk.clock });
    }
    return lazyVault;
  };
  const isSleeperConfigured = async (): Promise<boolean> => {
    if (sleepRunner !== undefined) {
      if (await sleepRunner.isConfigured()) return true;
    } else if (isSleeperConfiguredFromEnv(routeEnv)) {
      return true;
    }
    if (allowLocalVault && explicitVault !== undefined) {
      try {
        return (await explicitVault.resolveSleepConfig(routeEnv)) !== null;
      } catch {
        return false;
      }
    }
    return false;
  };
  let sleepRunInFlight = false;

  const actorOptions = {
    authMode,
    defaultActor,
    ...(options.browserSessionSecret !== undefined
      ? { browserSessionSecret: options.browserSessionSecret }
      : {}),
    ...(options.resolveBearerToken !== undefined
      ? { resolveBearerToken: options.resolveBearerToken }
      : {}),
  };
  const principalOf = (c: Context) => resolveHttpPrincipal(c.req.raw, desk, actorOptions);
  const actorOf = (c: Context) => resolveHttpActor(c.req.raw, desk, actorOptions);
  const actorPrincipalOf = async (c: Context) => {
    const principal = await principalOf(c);
    if (principal.kind === "anonymous") {
      throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
    }
    return principal;
  };
  const requireUnrestrictedHumanAdmin = async (
    c: Context,
    subject = "webhooks",
  ): Promise<string> => {
    const principal = await actorPrincipalOf(c);
    if (parseActorId(principal.actor).kind !== "human") {
      throw new LoredeskError("FORBIDDEN", `Only human actors may manage ${subject}`, {
        actor: principal.actor,
      });
    }
    const acl = await resolvePrincipalAcl(principal, desk);
    if (hasReadRestrictions(acl) || hasWriteRestrictions(acl)) {
      throw new LoredeskError(
        "FORBIDDEN",
        `Managing ${subject} requires unrestricted full-desk ACL access.`,
        { actor: principal.actor },
      );
    }
    return principal.actor;
  };

  app.use("/api/v1/*", async (c, next) => {
    if (isAdminRestRoute(c.req.method.toUpperCase(), c.req.path)) {
      setNoStore(c);
    }
    await next();
  });

  if (authMode === "public-read" || options.resolveBearerToken !== undefined) {
    app.use("/api/v1/*", async (c, next) => {
      if (
        c.req.path === "/api/v1/health" ||
        (c.req.method.toUpperCase() === "POST" && WEBHOOK_REPLY_PATH_RE.test(c.req.path))
      ) {
        await next();
        return;
      }
      const method = c.req.method.toUpperCase();
      const isUnsafe = method !== "GET" && method !== "HEAD";
      if (isUnsafe) {
        try {
          const principal = await principalOf(c);
          if (principal.kind === "anonymous") {
            return errorResponse(
              c,
              new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE),
            );
          }
          if (principal.scopes !== undefined && !principal.scopes.includes("mcp:write")) {
            return errorResponse(
              c,
              new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:write' scope"),
            );
          }
        } catch (error) {
          return errorResponse(c, error);
        }
      } else if (options.resolveBearerToken !== undefined) {
        try {
          const principal = await principalOf(c);
          if (
            principal.kind === "actor" &&
            principal.scopes !== undefined &&
            !principal.scopes.includes("mcp:read") &&
            !principal.scopes.includes("mcp:write")
          ) {
            return errorResponse(
              c,
              new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:read' scope"),
            );
          }
        } catch (error) {
          return errorResponse(c, error);
        }
      }
      await next();
    });
  }

  const openApiSpec = generateOpenApiSpec(
    options.version !== undefined ? { version: options.version } : {},
  );

  // GET /api/v1/openapi.json
  app.get("/api/v1/openapi.json", async (c) => {
    try {
      await principalOf(c);
      return c.json(openApiSpec);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/orient
  app.get("/api/v1/orient", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = RestOrientQuerySchema.parse({
        include_types: parseBoolParam(url.searchParams.get("include_types") ?? undefined),
      });
      const orientOpts = query.include_types === true ? { includeTypes: true } : {};
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("orient");
        return c.json(await desk.publicRead.orient(orientOpts));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(
        await desk.inbox.orient(principal.actor, {
          acl,
          sleeperConfigured: await isSleeperConfigured(),
          ...orientOpts,
        }),
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/search?q=
  app.get("/api/v1/search", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const q = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
      const rawTags = url.searchParams.getAll("tags").flatMap((t) =>
        t
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== ""),
      );
      const input = RestSearchQuerySchema.parse({
        query: q,
        type: url.searchParams.get("type") ?? undefined,
        tags: rawTags.length > 0 ? rawTags : undefined,
        under: url.searchParams.get("under") ?? undefined,
        include_drafts: parseBoolParam(url.searchParams.get("include_drafts") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
        as_of: url.searchParams.get("as_of") ?? undefined,
        paginate: parseBoolParam(url.searchParams.get("paginate") ?? undefined),
        offset: parseIntParam("offset", url.searchParams.get("offset") ?? undefined),
        status: nonEmptyParam(url.searchParams.get("status")),
        sort: nonEmptyParam(url.searchParams.get("sort")),
      });
      if (input.paginate === true) {
        if (input.as_of !== undefined) {
          throw new LoredeskError(
            "INVALID_INPUT",
            "Paginated search ('paginate=true') cannot be combined with 'as_of'",
          );
        }
        const { paginate: _paginate, ...paginatedInput } = input;
        if (principal.kind === "anonymous") {
          assertPublicReadAllowed("search");
          return c.json(await desk.publicRead.searchPaginated(stripUndefined(paginatedInput)));
        }
        const acl = await resolvePrincipalAcl(principal, desk);
        return c.json(await desk.search.searchPaginated(stripUndefined(paginatedInput), { acl }));
      }
      const {
        paginate: _paginate,
        offset: _offset,
        status: _status,
        sort: _sort,
        ...legacyInput
      } = input;
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("search");
        return c.json(await desk.publicRead.search(stripUndefined(legacyInput)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.search.search(stripUndefined(legacyInput), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/concepts?under=&type=&status=&include_archived=&limit=&paginate=&offset=&sort=
  app.get("/api/v1/concepts", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = RestListConceptsQuerySchema.parse({
        under: nonEmptyParam(url.searchParams.get("under")),
        type: nonEmptyParam(url.searchParams.get("type")),
        status: nonEmptyParam(url.searchParams.get("status")),
        include_archived: parseBoolParam(url.searchParams.get("include_archived") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
        paginate: parseBoolParam(url.searchParams.get("paginate") ?? undefined),
        offset: parseIntParam("offset", url.searchParams.get("offset") ?? undefined),
        sort: nonEmptyParam(url.searchParams.get("sort")),
      });
      if (query.paginate === true) {
        if (principal.kind === "anonymous") {
          assertPublicReadAllowed("concept_list");
          return c.json(await desk.publicRead.listConceptsPaginated(stripUndefined(query)));
        }
        const acl = await resolvePrincipalAcl(principal, desk);
        return c.json(await desk.changes.listConceptsPaginated(stripUndefined(query), { acl }));
      }
      const { paginate: _paginate, offset: _offset, sort: _sort, ...legacyQuery } = query;
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("concept_list");
        const concepts = await desk.publicRead.listConcepts(stripUndefined(legacyQuery));
        return c.json({ concepts });
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      const concepts = await desk.changes.listConcepts(stripUndefined(legacyQuery), { acl });
      return c.json({ concepts });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/concepts/{id} (?view=history | ?view=diff&from=&to=), /api/v1/concepts/{id}/history, /api/v1/concepts/{id}/diff
  app.get("/api/v1/concepts/*", async (c) => {
    try {
      const principal = await principalOf(c);
      const isAnonymous = principal.kind === "anonymous";
      const acl = isAnonymous ? null : await resolvePrincipalAcl(principal, desk);
      const rawTail = extractRawTail(c.req.url, "/api/v1/concepts/");
      if (rawTail === "") {
        throw new LoredeskError("NOT_FOUND", "Concept id is required");
      }

      const url = new URL(c.req.url);
      const fullId = decodePathParam(rawTail);
      const view = nonEmptyParam(url.searchParams.get("view"));

      const readHistory = async (id: string) => {
        if (isAnonymous) {
          assertPublicReadAllowed("history");
          return desk.publicRead.history(id);
        }
        return desk.changes.history(id, { acl });
      };

      const serveDiff = async (id: string) => {
        if (isAnonymous) {
          assertPublicReadAllowed("diff");
        }
        const from = parseIntParam("from", url.searchParams.get("from") ?? undefined);
        const to = parseIntParam("to", url.searchParams.get("to") ?? undefined);
        if (from === undefined || to === undefined || from < 1 || to < 1) {
          // Verify concept has history first so missing concepts return 404 NOT_FOUND
          // rather than 400 INVALID_INPUT when diff parameters are missing.
          await readHistory(id);
          throw new TypeError("Query parameters 'from' and 'to' must be positive integers");
        }
        return c.json(
          isAnonymous
            ? await desk.publicRead.diff(id, from, to)
            : await desk.changes.diff(id, from, to, { acl }),
        );
      };

      // Explicit ?view=history or ?view=diff always addresses the full concept id in the path,
      // even when a child concept named `{id}/history` or `{id}/diff` exists.
      if (view !== undefined) {
        if (view === "history") {
          const revisions = await readHistory(fullId);
          return c.json({ id: fullId, revisions });
        }
        if (view === "diff") {
          return await serveDiff(fullId);
        }
        throw new TypeError(`Query parameter 'view' must be 'history' or 'diff', got '${view}'`);
      }

      const hasReadParams = url.searchParams.has("as_of") || url.searchParams.has("with_backlinks");
      const hasDiffParams = url.searchParams.has("from") || url.searchParams.has("to");
      const hasHistorySuffix = rawTail.endsWith("/history") && rawTail.length > "/history".length;
      const hasDiffSuffix = rawTail.endsWith("/diff") && rawTail.length > "/diff".length;

      const tryReadConcept = async (id: string) => {
        if (isAnonymous) {
          assertPublicReadAllowed("read");
        }
        const withBacklinks = parseBoolParam(url.searchParams.get("with_backlinks") ?? undefined);
        const asOf = url.searchParams.get("as_of") ?? undefined;
        const input = stripUndefined({
          ids: [id],
          with_backlinks: withBacklinks,
          as_of: asOf,
        });
        const result = isAnonymous
          ? await desk.publicRead.read(input)
          : await desk.changes.read(input, { acl });
        return result.concepts[0];
      };

      // Explicit diff query params (`from` / `to`) unambiguously select the diff sub-route.
      if (hasDiffSuffix && hasDiffParams) {
        const id = decodePathParam(rawTail.slice(0, -"/diff".length));
        return await serveDiff(id);
      }

      // Treat trailing /history or /diff as sub-routes only when the full path is not an existing concept.
      if ((hasHistorySuffix || hasDiffSuffix) && !hasReadParams) {
        const existing = await tryReadConcept(fullId);
        if (existing) {
          c.header("ETag", `"${existing.version}"`);
          return c.json(existing);
        }
        if (hasHistorySuffix) {
          const id = decodePathParam(rawTail.slice(0, -"/history".length));
          const revisions = await readHistory(id);
          return c.json({ id, revisions });
        }
        const id = decodePathParam(rawTail.slice(0, -"/diff".length));
        await readHistory(id);
        throw new TypeError("Query parameters 'from' and 'to' must be positive integers");
      }

      const concept = await tryReadConcept(fullId);
      if (!concept) {
        throw new LoredeskError("NOT_FOUND", `${fullId} does not exist`, { id: fullId });
      }
      c.header("ETag", `"${concept.version}"`);
      return c.json(concept);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // PUT /api/v1/concepts/{id} (supports If-Match: <version>)
  app.put("/api/v1/concepts/*", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const rawTail = extractRawTail(c.req.url, "/api/v1/concepts/");
      const id = decodePathParam(rawTail);
      const body = RestWriteBodySchema.parse(await parseJsonBody(c.req.raw));
      const ifMatch = parseIfMatch(c.req.header("if-match"));
      if (
        ifMatch !== undefined &&
        body.expected_version !== undefined &&
        ifMatch !== body.expected_version
      ) {
        throw new TypeError("If-Match header does not match body expected_version");
      }
      const expectedVersion = ifMatch ?? body.expected_version;
      const result = await desk.changes.write(
        principal.actor,
        stripUndefined({
          ...body,
          id,
          expected_version: expectedVersion,
        }),
        { acl },
      );
      options.onGitSyncPublish?.();
      c.header("ETag", `"${result.version}"`);
      const status: ContentfulStatusCode =
        expectedVersion === undefined && result.version === 1 ? 201 : 200;
      return c.json(
        {
          id: result.id,
          version: result.version,
          status: result.status,
          broken_links: result.broken_links,
        },
        status,
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/projects
  app.get("/api/v1/projects", async (c) => {
    try {
      const principal = await principalOf(c);
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("project_list");
        const projects = await desk.publicRead.listProjects();
        return c.json({ projects });
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      const projects = await desk.projects.listProjects({ acl });
      return c.json({ projects });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/projects/{id}/roadmap?status=&assignee=&priority=&tag=&q=&overdue=&has_due_date=&due_before=&due_after=
  app.get("/api/v1/projects/*", async (c) => {
    try {
      const rawTail = extractRawTail(c.req.url, "/api/v1/projects/");
      if (!rawTail.endsWith("/roadmap") || rawTail.length <= "/roadmap".length) {
        throw new LoredeskError("NOT_FOUND", `Route not found: ${c.req.method} ${c.req.path}`);
      }
      const project = normalizeProjectIdParam(rawTail.slice(0, -"/roadmap".length));
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = RestProjectRoadmapQuerySchema.parse({
        status: nonEmptyParam(url.searchParams.get("status")),
        assignee: nonEmptyParam(url.searchParams.get("assignee")),
        priority: parseIntParam("priority", url.searchParams.get("priority") ?? undefined),
        tag: nonEmptyParam(url.searchParams.get("tag")),
        q: nonEmptyParam(url.searchParams.get("q")),
        overdue: parseBoolParam(url.searchParams.get("overdue") ?? undefined),
        has_due_date: parseBoolParam(url.searchParams.get("has_due_date") ?? undefined),
        has_proposal: parseBoolParam(url.searchParams.get("has_proposal") ?? undefined),
        due_before: nonEmptyParam(url.searchParams.get("due_before")),
        due_after: nonEmptyParam(url.searchParams.get("due_after")),
      });
      const input = { project, ...stripUndefined(query) };
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("project_roadmap");
        return c.json(await desk.publicRead.projectRoadmap(input));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.tasks.projectRoadmap(input, { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/projects
  app.post("/api/v1/projects", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const input = ProjectCreateInputSchema.parse(await parseJsonBody(c.req.raw));
      const result = await desk.projects.projectCreate(principal.actor, stripUndefined(input), {
        acl,
      });
      return c.json(result, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/tasks?project=&assignee=&state=&status=&priority=&tag=&q=&overdue=&has_due_date=&due_before=&due_after=&kind=&parent=&blocks=&tab=&tab_actor=&include_tab_counts=&limit=&offset=&cursor=
  app.get("/api/v1/tasks", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = ListTasksQuerySchema.parse({
        project: nonEmptyParam(url.searchParams.get("project")),
        assignee: nonEmptyParam(url.searchParams.get("assignee")),
        state: nonEmptyParam(url.searchParams.get("state")),
        status: nonEmptyParam(url.searchParams.get("status")),
        priority: parseIntParam("priority", url.searchParams.get("priority") ?? undefined),
        tag: nonEmptyParam(url.searchParams.get("tag")),
        q: nonEmptyParam(url.searchParams.get("q")),
        overdue: parseBoolParam(url.searchParams.get("overdue") ?? undefined),
        has_due_date: parseBoolParam(url.searchParams.get("has_due_date") ?? undefined),
        has_proposal: parseBoolParam(url.searchParams.get("has_proposal") ?? undefined),
        due_before: nonEmptyParam(url.searchParams.get("due_before")),
        due_after: nonEmptyParam(url.searchParams.get("due_after")),
        kind: nonEmptyParam(url.searchParams.get("kind")),
        parent: nonEmptyParam(url.searchParams.get("parent")),
        blocks: nonEmptyParam(url.searchParams.get("blocks")),
        tab: nonEmptyParam(url.searchParams.get("tab")),
        tab_actor: nonEmptyParam(url.searchParams.get("tab_actor")),
        include_tab_counts: parseBoolParam(url.searchParams.get("include_tab_counts") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
        offset: parseIntParam("offset", url.searchParams.get("offset") ?? undefined),
        cursor: nonEmptyParam(url.searchParams.get("cursor")),
      });
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("task_list");
        return c.json(await desk.publicRead.listTasksPage(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(
        await desk.tasks.listTasksPage(stripUndefined(query), { acl, actor: principal.actor }),
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/tasks/{id}/proposal and GET /api/v1/tasks/{id}
  app.get("/api/v1/tasks/*", async (c) => {
    try {
      const rawTail = extractRawTail(c.req.url, "/api/v1/tasks/");
      if (rawTail.endsWith("/proposal") && rawTail.length > "/proposal".length) {
        const principal = await actorPrincipalOf(c);
        const acl = await resolvePrincipalAcl(principal, desk);
        const id = normalizeTaskIdParam(rawTail.slice(0, -"/proposal".length));
        return c.json(await desk.tasks.getTaskProposal(id, { acl }));
      }
      if (rawTail.length > 0) {
        const principal = await principalOf(c);
        const id = normalizeTaskIdParam(rawTail);
        if (principal.kind === "anonymous") {
          assertPublicReadAllowed("task_list");
          return c.json(await desk.publicRead.getTaskItem(id));
        }
        const acl = await resolvePrincipalAcl(principal, desk);
        return c.json(await desk.tasks.getTaskItem(id, { acl }));
      }
      throw new LoredeskError("NOT_FOUND", `Route not found: ${c.req.method} ${c.req.path}`);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/tasks/claim (registered before wildcard /api/v1/tasks/*)
  app.post("/api/v1/tasks/claim", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const input = TaskClaimInputSchema.parse(await parseJsonBody(c.req.raw, true));
      return c.json(await desk.tasks.taskClaim(principal.actor, stripUndefined(input), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/tasks/reorder (registered before wildcard /api/v1/tasks/*)
  app.post("/api/v1/tasks/reorder", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const input = TaskReorderInputSchema.parse(await parseJsonBody(c.req.raw));
      return c.json(await desk.tasks.taskReorder(principal.actor, stripUndefined(input), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/tasks (registered before wildcard /api/v1/tasks/*)
  app.post("/api/v1/tasks", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const input = TaskCreateInputSchema.parse(await parseJsonBody(c.req.raw));
      const { refs, ...rest } = input;
      const result = await desk.tasks.taskCreate(
        principal.actor,
        {
          ...stripUndefined(rest),
          ...(refs !== undefined ? { refs: refs.map(stripUndefined) } : {}),
        },
        { acl },
      );
      return c.json(result, result.skipped ? 200 : 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/tasks/{id}/(handoff|propose-closure|approve-closure|dismiss-closure|done)
  app.post("/api/v1/tasks/*", async (c) => {
    try {
      const rawTail = extractRawTail(c.req.url, "/api/v1/tasks/");
      if (rawTail.endsWith("/handoff") && rawTail.length > "/handoff".length) {
        const principal = await actorPrincipalOf(c);
        const acl = await resolvePrincipalAcl(principal, desk);
        const id = normalizeTaskIdParam(rawTail.slice(0, -"/handoff".length));
        const body = RestTaskHandoffBodySchema.parse(await parseJsonBody(c.req.raw));
        const result = await desk.tasks.taskHandoff(
          principal.actor,
          { id, ...stripUndefined(body) },
          { acl },
        );
        return c.json(result);
      }
      if (rawTail.endsWith("/propose-closure") && rawTail.length > "/propose-closure".length) {
        const principal = await actorPrincipalOf(c);
        const acl = await resolvePrincipalAcl(principal, desk);
        const id = normalizeTaskIdParam(rawTail.slice(0, -"/propose-closure".length));
        const body = RestTaskProposeClosureBodySchema.parse(await parseJsonBody(c.req.raw));
        const result = await desk.tasks.taskProposeDone(
          principal.actor,
          { id, ...stripUndefined(body) },
          { acl, uiBaseUrl: new URL(c.req.url).origin },
        );
        return c.json(result);
      }
      if (rawTail.endsWith("/approve-closure") && rawTail.length > "/approve-closure".length) {
        const principal = await actorPrincipalOf(c);
        const id = normalizeTaskIdParam(rawTail.slice(0, -"/approve-closure".length));
        requireVerifiedHumanApproval(
          principal,
          "Only human actors can approve a proposed task closure",
          id,
        );
        const acl = await resolvePrincipalAcl(principal, desk);
        const body = RestTaskApproveClosureBodySchema.parse(await parseJsonBody(c.req.raw, true));
        const result = await desk.tasks.taskApproveClosure(
          principal.actor,
          { id, ...stripUndefined(body) },
          { acl },
        );
        return c.json(result);
      }
      if (rawTail.endsWith("/dismiss-closure") && rawTail.length > "/dismiss-closure".length) {
        const principal = await actorPrincipalOf(c);
        const id = normalizeTaskIdParam(rawTail.slice(0, -"/dismiss-closure".length));
        requireVerifiedHumanApproval(
          principal,
          "Only human actors can dismiss a proposed task closure",
          id,
        );
        const acl = await resolvePrincipalAcl(principal, desk);
        const body = RestTaskDismissClosureBodySchema.parse(await parseJsonBody(c.req.raw, true));
        const result = await desk.tasks.taskDismissClosure(
          principal.actor,
          { id, ...stripUndefined(body) },
          { acl },
        );
        return c.json(result);
      }
      if (rawTail.endsWith("/done") && rawTail.length > "/done".length) {
        const principal = await actorPrincipalOf(c);
        const id = normalizeTaskIdParam(rawTail.slice(0, -"/done".length));
        requireVerifiedHumanApproval(
          principal,
          "Only human actors can complete a task with task done",
          id,
        );
        const acl = await resolvePrincipalAcl(principal, desk);
        const body = RestTaskDoneBodySchema.parse(await parseJsonBody(c.req.raw, true));
        const result = await desk.tasks.taskCompleteHuman(
          principal.actor,
          { id, ...stripUndefined(body) },
          { acl },
        );
        return c.json(result);
      }
      throw new LoredeskError("NOT_FOUND", `Route not found: ${c.req.method} ${c.req.path}`);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/agents/coordination?stale_after_hours=&project=
  app.get("/api/v1/agents/coordination", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = RestAgentCoordinationQuerySchema.parse({
        stale_after_hours: parseNumberParam(
          "stale_after_hours",
          url.searchParams.get("stale_after_hours") ?? undefined,
        ),
        project: nonEmptyParam(url.searchParams.get("project")),
      });
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("agent_coordination");
        return c.json(await desk.publicRead.getAgentCoordination(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.coordination.getAgentCoordination(stripUndefined(query), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // PATCH /api/v1/tasks/{id}
  app.patch("/api/v1/tasks/*", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const rawTail = extractRawTail(c.req.url, "/api/v1/tasks/");
      const id = normalizeTaskIdParam(rawTail);
      const rawBody = await parseJsonBody(c.req.raw);
      assertNoDueInTaskUpdate(rawBody);
      const body = RestTaskUpdateBodySchema.parse(rawBody);
      const { refs_add, ...rest } = body;
      const result = await desk.tasks.taskUpdate(
        principal.actor,
        {
          id,
          ...stripUndefined(rest),
          ...(refs_add !== undefined ? { refs_add: refs_add.map(stripUndefined) } : {}),
        },
        { acl },
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/inbox?since=&limit=
  app.get("/api/v1/inbox", async (c) => {
    try {
      const principal = await principalOf(c);
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("inbox");
        throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      const url = new URL(c.req.url);
      const input = InboxInputSchema.parse({
        since: parseIntParam("since", url.searchParams.get("since") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      return c.json(await desk.inbox.inbox(principal.actor, stripUndefined(input), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/scratch
  app.post("/api/v1/scratch", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const input = ScratchInputSchema.parse(await parseJsonBody(c.req.raw));
      return c.json(await desk.scratch.scratch(principal.actor, stripUndefined(input), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/changes?actor=&kind=&before=&limit=
  app.get("/api/v1/changes", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = ListChangesQuerySchema.parse({
        actor: url.searchParams.get("actor") ?? undefined,
        kind: url.searchParams.get("kind") ?? undefined,
        before: url.searchParams.get("before") ?? undefined,
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("changes");
        return c.json(await desk.publicRead.listChangesPage(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      const result = await desk.changes.listChangesPage(stripUndefined(query), { acl });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/changes/{id}/revert (supports both c-<n> and <concept-id>@<version>)
  app.post("/api/v1/changes/*", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const rawTail = extractRawTail(c.req.url, "/api/v1/changes/");
      if (!rawTail.endsWith("/revert") || rawTail.length <= "/revert".length) {
        throw new LoredeskError("NOT_FOUND", `Route not found: ${c.req.method} ${c.req.path}`);
      }
      const target = decodePathParam(rawTail.slice(0, -"/revert".length));
      const body = RevertInputSchema.parse(await parseJsonBody(c.req.raw, true));
      const result = await desk.changes.revert(principal.actor, target, {
        ...stripUndefined(body),
        acl,
      });
      options.onGitSyncPublish?.();
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/events/stream?types= (SSE post-commit live event stream)
  app.get("/api/v1/events/stream", async (c) => {
    try {
      const principal = await principalOf(c);
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("events");
      }
      const acl = principal.kind === "actor" ? await resolvePrincipalAcl(principal, desk) : null;
      const url = new URL(c.req.url);
      const typeFilters = parseEventTypeFilters(url);

      const encoder = new TextEncoder();
      const signal = c.req.raw.signal;
      let closed = false;
      let unsubscribe: (() => void) | undefined;
      let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let deliveryChain = Promise.resolve();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (unsubscribe !== undefined) {
          unsubscribe();
          unsubscribe = undefined;
        }
        if (keepaliveTimer !== undefined) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = undefined;
        }
        signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanup();
        try {
          streamController?.close();
        } catch {
          // Stream may already be closed or cancelled.
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (signal.aborted) {
            cleanup();
            try {
              controller.close();
            } catch {
              // Ignore close errors on already-aborted streams.
            }
            return;
          }

          signal.addEventListener("abort", onAbort, { once: true });

          try {
            controller.enqueue(encoder.encode(": connected\n\n"));
          } catch {
            cleanup();
            return;
          }

          unsubscribe = desk.changes.subscribeEvents((event: EventItem) => {
            if (closed) return;
            if (typeFilters !== undefined && !matchesEventTypeFilters(event.kind, typeFilters)) {
              return;
            }
            deliveryChain = deliveryChain
              .then(async () => {
                if (closed) return;
                let visible: EventItem | null = event;
                if (principal.kind === "anonymous") {
                  visible = await desk.publicRead.filterPublicEvent(event);
                } else if (hasReadRestrictions(acl)) {
                  visible = await desk.changes.filterEventForAcl(event, acl);
                }
                if (closed || visible === null) return;
                const frame = `id: ${visible.seq}\nevent: ${visible.kind}\ndata: ${JSON.stringify(visible)}\n\n`;
                try {
                  controller.enqueue(encoder.encode(frame));
                } catch {
                  cleanup();
                }
              })
              .catch(() => {
                // Keep delivery chain alive across transient filter errors.
              });
          });

          keepaliveTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              cleanup();
            }
          }, SSE_KEEPALIVE_MS);
          keepaliveTimer.unref?.();
        },
        cancel() {
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/events?concept_id=&kind=&limit=
  app.get("/api/v1/events", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = ListEventsQuerySchema.parse({
        concept_id: nonEmptyParam(url.searchParams.get("concept_id")),
        kind: nonEmptyParam(url.searchParams.get("kind")),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("events");
        const events = await desk.publicRead.listEvents(stripUndefined(query));
        return c.json({ events });
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      const events = await desk.changes.listEvents(stripUndefined(query), { acl });
      return c.json({ events });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/actors
  app.get("/api/v1/actors", async (c) => {
    try {
      const principal = await principalOf(c);
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("actors");
        const actors = await desk.publicRead.listActors();
        return c.json({ actors });
      }
      const [actors, acl] = await Promise.all([
        desk.actors.listActors(),
        desk.acl.listVisibleTo(principal.actor),
      ]);
      return c.json({ actors, acl });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/actors (unrestricted human admins only; optional one-time token returned once)
  app.post("/api/v1/actors", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "actors");
      const input = AdminCreateActorBodySchema.parse(await parseJsonBody(c.req.raw));
      const result = await desk.actors.createActor(input.id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        withToken: input.issue_token ?? false,
        ...(input.role !== undefined ? { role: input.role } : {}),
      });
      return c.json(
        {
          actor: {
            id: result.id,
            kind: result.kind,
            name: result.name,
            has_token: result.has_token,
            created_at: result.created_at,
          },
          ...(result.token !== undefined ? { token: result.token } : {}),
          ...(result.role !== undefined ? { role: result.role } : {}),
        },
        201,
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/actors/:id/tokens (unrestricted human admins only; issue or rotate bearer token)
  app.post("/api/v1/actors/:id/tokens", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "actor tokens");
      const id = decodePathParam(c.req.param("id"));
      const input = AdminIssueTokenBodySchema.parse(await parseJsonBody(c.req.raw, true));
      const result = await desk.actors.issueTokenForExisting(id, {
        rotate: input.rotate ?? true,
      });
      return c.json(
        {
          actor: {
            id: result.id,
            kind: result.kind,
            name: result.name,
            has_token: result.has_token,
            created_at: result.created_at,
          },
          token: result.token,
          rotated: result.rotated,
        },
        201,
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // DELETE /api/v1/actors/:id/tokens (unrestricted human admins only; revoke static & OAuth tokens)
  app.delete("/api/v1/actors/:id/tokens", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "actor tokens");
      const id = decodePathParam(c.req.param("id"));
      const result = await desk.actors.revokeTokens(id);
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // DELETE /api/v1/actors/:id (unrestricted human admins only; removes or deactivates actor with last-admin protection)
  app.delete("/api/v1/actors/:id", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "actors");
      const id = decodePathParam(c.req.param("id"));
      const result = await desk.actors.removeActor(id);
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/acl (read-only inspection per D7; denied anonymously with PUBLIC_READ_ONLY)
  app.get("/api/v1/acl", async (c) => {
    try {
      const actor = await actorOf(c);
      const rules = await desk.acl.listVisibleTo(actor);
      return c.json({ rules });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/acl (unrestricted human admins only; create or update path-prefix ACL rule)
  app.post("/api/v1/acl", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "ACL rules");
      const input = AdminCreateAclBodySchema.parse(await parseJsonBody(c.req.raw));
      const rule = await desk.acl.set(input.actor, input.prefix, input.access);
      return c.json(
        {
          id: encodeAclRuleId(rule.actor, rule.prefix),
          actor: rule.actor,
          prefix: rule.prefix,
          access: rule.access,
        },
        201,
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // DELETE /api/v1/acl/:id (unrestricted human admins only; remove path-prefix ACL rule by encoded rule id)
  app.delete("/api/v1/acl/:id", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "ACL rules");
      const rawId = decodePathParam(c.req.param("id"));
      const decoded = decodeAclRuleId(rawId);
      if (decoded === null) {
        throw new LoredeskError("NOT_FOUND", `ACL rule '${rawId}' not found`, { id: rawId });
      }
      const result = await desk.acl.unset(decoded.actor, decoded.prefix);
      return c.json({ id: rawId, ...result });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/embed (unrestricted human admins only; trigger on-demand vector embedding reindex)
  app.post("/api/v1/embed", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "embeddings");
      const input = AdminEmbedBodySchema.parse(await parseJsonBody(c.req.raw, true));
      if (!desk.embeddings.enabled) {
        throw new LoredeskError(
          "EMBEDDINGS_NOT_CONFIGURED",
          "Embedding provider is not configured. Set LOREDESK_EMBEDDING_API_KEY to enable vector indexing.",
        );
      }
      const result = await desk.embeddings.reindex(
        stripUndefined({
          limit: input.limit,
          force: input.force,
          batchSize: input.batch_size,
        }),
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/graph?center=&depth=&as_of=&folders=&types=&include_archived=&limit=
  app.get("/api/v1/graph", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = GraphQuerySchema.parse({
        center: nonEmptyParam(url.searchParams.get("center")),
        depth: parseIntParam("depth", url.searchParams.get("depth") ?? undefined),
        as_of: nonEmptyParam(url.searchParams.get("as_of")),
        folders: parseListParam(url, "folders", (f) => (f === "(root)" ? "" : f)),
        types: parseListParam(url, "types"),
        include_archived: parseBoolParam(url.searchParams.get("include_archived") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      if (principal.kind === "anonymous") {
        return c.json(await desk.publicRead.getGraph(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.graph.getGraph(stripUndefined(query), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/graph/last-night?sleep_id=&include_archived=&limit=
  app.get("/api/v1/graph/last-night", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = GraphLastNightQuerySchema.parse({
        sleep_id: parseIntParam("sleep_id", url.searchParams.get("sleep_id") ?? undefined),
        include_archived: parseBoolParam(url.searchParams.get("include_archived") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      if (principal.kind === "anonymous") {
        return c.json(await desk.publicRead.getGraphLastNight(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.graph.getLastNight(stripUndefined(query), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/graph/health?folders=&types=&include_archived=&limit=&island_max_size=
  app.get("/api/v1/graph/health", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = GraphHealthQuerySchema.parse({
        folders: parseListParam(url, "folders", (f) => (f === "(root)" ? "" : f)),
        types: parseListParam(url, "types"),
        include_archived: parseBoolParam(url.searchParams.get("include_archived") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
        island_max_size: parseIntParam(
          "island_max_size",
          url.searchParams.get("island_max_size") ?? undefined,
        ),
      });
      if (principal.kind === "anonymous") {
        return c.json(await desk.publicRead.getGraphHealth(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.graph.getHealth(stripUndefined(query), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/graph/health/fix (denied anonymously with 403 PUBLIC_READ_ONLY)
  app.post("/api/v1/graph/health/fix", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const body = GraphHealthFixInputSchema.parse(await parseJsonBody(c.req.raw));
      const result = await desk.graph.applyHealthFix(
        principal.actor,
        stripUndefined(body) as GraphHealthFixInput,
        { acl },
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/graph/agent-view?actor=&folders=&types=&include_archived=&limit=
  // (denied anonymously with 403 PUBLIC_READ_ONLY; D7 authorization enforced in core)
  app.get("/api/v1/graph/agent-view", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const callerAcl = await resolvePrincipalAcl(principal, desk);
      const url = new URL(c.req.url);
      const query = GraphAgentViewQuerySchema.parse({
        actor: nonEmptyParam(url.searchParams.get("actor")),
        folders: parseListParam(url, "folders", (f) => (f === "(root)" ? "" : f)),
        types: parseListParam(url, "types"),
        include_archived: parseBoolParam(url.searchParams.get("include_archived") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      return c.json(
        await desk.graph.getAgentView(principal.actor, stripUndefined(query), { callerAcl }),
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/graph/heat?window=&folders=&types=&include_archived=&limit=
  app.get("/api/v1/graph/heat", async (c) => {
    try {
      const principal = await principalOf(c);
      const url = new URL(c.req.url);
      const query = GraphHeatQuerySchema.parse({
        window: nonEmptyParam(url.searchParams.get("window")),
        folders: parseListParam(url, "folders", (f) => (f === "(root)" ? "" : f)),
        types: parseListParam(url, "types"),
        include_archived: parseBoolParam(url.searchParams.get("include_archived") ?? undefined),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      if (principal.kind === "anonymous") {
        return c.json(await desk.publicRead.getGraphHeat(stripUndefined(query)));
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      return c.json(await desk.graph.getHeat(stripUndefined(query), { acl }));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/tags
  app.post("/api/v1/tags", async (c) => {
    try {
      const actor = await actorOf(c);
      const body = TagInputSchema.parse(await parseJsonBody(c.req.raw));
      const result = await desk.changes.tag(actor, body.name);
      return c.json(result, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/sleeps
  app.post("/api/v1/sleeps", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const input = SleepBeginInputSchema.parse(await parseJsonBody(c.req.raw, true));
      const result = await desk.sleep.begin(principal.actor, stripUndefined(input), { acl });
      return c.json(result, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // PATCH /api/v1/sleeps/{id}  ({"ops":[...]} to stage ops, or {"end":{"commit":...,"summary":...}} to end)
  app.patch("/api/v1/sleeps/:id", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const rawId = c.req.param("id");
      if (!/^\d+$/.test(rawId)) {
        throw new LoredeskError(
          "INVALID_ID",
          `Sleep id must be a positive integer, got '${rawId}'`,
          {
            sleep_id: rawId,
          },
        );
      }
      const sleepId = Number.parseInt(rawId, 10);
      if (!Number.isSafeInteger(sleepId) || sleepId < 1) {
        throw new LoredeskError(
          "INVALID_ID",
          `Sleep id must be a positive integer, got '${rawId}'`,
          {
            sleep_id: rawId,
          },
        );
      }
      const body = RestSleepPatchBodySchema.parse(await parseJsonBody(c.req.raw));
      if ("ops" in body) {
        const result = await desk.sleep.apply(
          principal.actor,
          {
            sleep_id: sleepId,
            ops: body.ops.map((op) => stripUndefined(op) as SleepOp),
          },
          { acl },
        );
        return c.json(result);
      }
      const result = await desk.sleep.end(
        principal.actor,
        {
          sleep_id: sleepId,
          commit: body.end.commit,
          summary: body.end.summary,
        },
        { acl },
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // --- Morning Brief & Sleep Review (/api/v1/sleep/*) ---

  const handleProposalApprove = async (c: Context, rawId: string) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const proposalId = decodePathParam(rawId);
      const body = RestSleepProposalApproveBodySchema.parse(await parseJsonBody(c.req.raw, true));
      const editedBody = body.edited_body ?? body.body;
      const editedTitle = body.edited_title ?? body.title;
      const result = await desk.sleep.approveProposal(
        principal.actor,
        stripUndefined({
          proposal_id: proposalId,
          edited_body: editedBody,
          edited_title: editedTitle,
          note: body.note,
        }),
        { acl },
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  };

  const handleProposalReject = async (c: Context, rawId: string) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const proposalId = decodePathParam(rawId);
      const body = RestSleepProposalRejectBodySchema.parse(await parseJsonBody(c.req.raw, true));
      const result = await desk.sleep.rejectProposal(
        principal.actor,
        stripUndefined({
          proposal_id: proposalId,
          reason: body.reason,
        }),
        { acl },
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  };

  const handleProposalRevert = async (c: Context, rawId: string) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const proposalId = decodePathParam(rawId);
      const body = RestSleepProposalRevertBodySchema.parse(await parseJsonBody(c.req.raw, true));
      const result = await desk.sleep.revertProposal(
        principal.actor,
        stripUndefined({
          proposal_id: proposalId,
          log: body.log,
        }),
        { acl },
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  };

  // GET /api/v1/sleep/brief (denied anonymously with 403 PUBLIC_READ_ONLY)
  app.get("/api/v1/sleep/brief", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const url = new URL(c.req.url);
      const query = RestSleepBriefQuerySchema.parse({
        status: nonEmptyParam(url.searchParams.get("status")),
        kind: nonEmptyParam(url.searchParams.get("kind")),
        limit: parseIntParam("limit", url.searchParams.get("limit") ?? undefined),
      });
      const result = await desk.sleep.brief({
        ...stripUndefined(query),
        acl,
        sleeperConfigured: await isSleeperConfigured(),
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/sleep/proposals/bulk-approve (registered BEFORE :id routes so it never collides)
  app.post("/api/v1/sleep/proposals/bulk-approve", async (c) => {
    try {
      const principal = await actorPrincipalOf(c);
      const acl = await resolvePrincipalAcl(principal, desk);
      const body = RestSleepProposalBulkApproveBodySchema.parse(
        await parseJsonBody(c.req.raw, true),
      );
      const result = await desk.sleep.approveSafeProposals(principal.actor, stripUndefined(body), {
        acl,
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/sleep/proposals/:id/approve
  app.post("/api/v1/sleep/proposals/:id/approve", (c) =>
    handleProposalApprove(c, c.req.param("id")),
  );

  // POST /api/v1/sleep/proposals/:id/reject
  app.post("/api/v1/sleep/proposals/:id/reject", (c) => handleProposalReject(c, c.req.param("id")));

  // POST /api/v1/sleep/proposals/:id/revert
  app.post("/api/v1/sleep/proposals/:id/revert", (c) => handleProposalRevert(c, c.req.param("id")));

  // Fallback for unencoded multi-segment proposal paths (e.g. /api/v1/sleep/proposals/sleep/proposals/1/approve)
  app.post("/api/v1/sleep/proposals/*", (c) => {
    const tail = extractRawTail(c.req.url, "/api/v1/sleep/proposals/");
    if (tail.endsWith("/approve") && tail.length > "/approve".length) {
      return handleProposalApprove(c, tail.slice(0, -"/approve".length));
    }
    if (tail.endsWith("/reject") && tail.length > "/reject".length) {
      return handleProposalReject(c, tail.slice(0, -"/reject".length));
    }
    if (tail.endsWith("/revert") && tail.length > "/revert".length) {
      return handleProposalRevert(c, tail.slice(0, -"/revert".length));
    }
    return errorResponse(
      c,
      new LoredeskError("NOT_FOUND", `Route not found: ${c.req.method} ${c.req.path}`),
    );
  });

  // POST /api/v1/sleep/run (409 SLEEP_IN_PROGRESS, 422 SLEEPER_NOT_CONFIGURED, strict secret redaction)
  app.post("/api/v1/sleep/run", async (c) => {
    setNoStore(c);
    const vaultSecrets =
      allowLocalVault && explicitVault !== undefined
        ? await explicitVault.collectVaultSecrets(routeEnv)
        : [];
    const secrets = collectServerSleepSecrets(routeEnv, vaultSecrets);
    const redactMappedError = (err: unknown): Response => {
      if (err instanceof LoredeskError) {
        const code = err.code === "SLEEP_RUNNING" ? "SLEEP_IN_PROGRESS" : err.code;
        const safeErr = new LoredeskError(
          code,
          redactSleepSecrets(err.message, secrets),
          err.details !== undefined ? redactSleepValue(err.details, secrets) : undefined,
        );
        return errorResponse(c, safeErr);
      }
      const mapped = mapError(err);
      if (mapped.status === 500 && err instanceof Error) {
        return c.json(
          {
            error: {
              code: "SLEEP_RUN_FAILED",
              message: redactSleepSecrets(err.message || "Sleep run failed", secrets),
            },
          },
          500,
        );
      }
      return c.json(redactSleepValue(mapped.body, secrets), mapped.status as ContentfulStatusCode);
    };

    try {
      const principal = await actorPrincipalOf(c);
      const isHuman = parseActorId(principal.actor).kind === "human";
      const isAuthorizedRole = isHuman || (await desk.actors.hasRole(principal.actor, "sleeper"));
      if (!isAuthorizedRole) {
        throw new LoredeskError(
          "FORBIDDEN",
          "Only human actors or actors holding the 'sleeper' role can trigger a sleep run.",
          { actor: principal.actor },
        );
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      if (hasReadRestrictions(acl) || hasWriteRestrictions(acl)) {
        throw new LoredeskError(
          "FORBIDDEN",
          "Triggering a sleep run requires unrestricted full-desk ACL access.",
          { actor: principal.actor },
        );
      }

      const body = RestSleepRunBodySchema.parse(await parseJsonBody(c.req.raw, true));

      const status = await desk.sleep.getStatus(1);
      const hasLiveSleep = status.running !== null && status.running.lease_until > desk.clock.now();
      if (sleepRunInFlight || hasLiveSleep) {
        throw new LoredeskError(
          "SLEEP_IN_PROGRESS",
          "A sleep cycle is already running on this desk.",
          status.running !== null ? { sleep_id: status.running.id } : undefined,
        );
      }

      if (!(await isSleeperConfigured()) || sleepRunner === undefined) {
        throw new LoredeskError(
          "SLEEPER_NOT_CONFIGURED",
          "Sleep Mode is not configured. Set LOREDESK_SLEEP_BASE_URL or OPENAI_API_KEY / ANTHROPIC_API_KEY and run via the Loredesk server or 'npx loredesk sleep run'.",
        );
      }

      sleepRunInFlight = true;
      try {
        const rawResult = await sleepRunner.run({
          desk,
          actor: principal.actor,
          ...(body.dry_run !== undefined ? { dryRun: body.dry_run } : {}),
          ...(body.focus !== undefined ? { focus: body.focus } : {}),
          ...(body.max_items !== undefined ? { maxItems: body.max_items } : {}),
        });
        const scrubbed = redactSleepValue(rawResult, secrets);
        const validated = SleepRunOutputSchema.parse(scrubbed);
        return c.json(validated);
      } catch (runError) {
        if (runError instanceof LoredeskError && runError.code === "NOTHING_TO_DO") {
          return c.json(
            SleepRunOutputSchema.parse({
              status: "nothing_to_do",
              applied: 0,
              proposals_created: 0,
              summary: "No new changes since the last sleep cycle.",
            }),
          );
        }
        throw runError;
      } finally {
        sleepRunInFlight = false;
      }
    } catch (error) {
      return redactMappedError(error);
    }
  });

  // Local Encrypted Vault & Connection Test endpoints (/api/v1/vault/*, /api/v1/sleep/test)
  registerVaultRoutes(app, {
    desk,
    authMode,
    defaultActor,
    allowLocalVault,
    getVault,
    env: routeEnv,
    ...(options.resolveBearerToken !== undefined
      ? { resolveBearerToken: options.resolveBearerToken }
      : {}),
    ...(options.sleepTestFetch !== undefined ? { sleepTestFetch: options.sleepTestFetch } : {}),
    ...(options.sleepTestLookup !== undefined ? { sleepTestLookup: options.sleepTestLookup } : {}),
    ...(options.sleepTestAllowPrivate !== undefined
      ? { sleepTestAllowPrivate: options.sleepTestAllowPrivate }
      : {}),
  });

  // POST /api/v1/webhooks (unrestricted human admins only; signing secret returned once)
  app.post("/api/v1/webhooks", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c);
      const input = WebhookCreateInputSchema.parse(await parseJsonBody(c.req.raw));
      const result = await desk.webhooks.register(actor, stripUndefined(input));
      return c.json(result, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/webhooks (unrestricted human admins only; never returns secrets; denied anonymously)
  app.get("/api/v1/webhooks", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c);
      const webhooks = await desk.webhooks.list(actor);
      return c.json({ webhooks });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/webhooks/{id}/deliveries?limit=1..200 (unrestricted human admins only)
  app.get("/api/v1/webhooks/:id/deliveries", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c);
      const id = c.req.param("id");
      const url = new URL(c.req.url);
      const rawLimit = url.searchParams.get("limit");
      let limit = 50;
      if (rawLimit !== null && rawLimit !== "") {
        if (!/^\d+$/.test(rawLimit.trim())) {
          throw new LoredeskError("INVALID_INPUT", "limit must be an integer between 1 and 200");
        }
        const parsed = Number.parseInt(rawLimit.trim(), 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
          throw new LoredeskError("INVALID_INPUT", "limit must be an integer between 1 and 200");
        }
        limit = parsed;
      }
      const deliveries = await desk.webhooks.listDeliveriesForActor(actor, id, limit);
      return c.json({ deliveries });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/webhooks/{id}/test (unrestricted human admins only)
  app.post("/api/v1/webhooks/:id/test", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c);
      const id = c.req.param("id");
      const target = await desk.webhooks.getForTest(actor, id);
      const outcome = await webhookTestSender({
        id: target.id,
        url: target.url,
        secret: target.secret,
        channel: target.channel,
      });
      return c.json(WebhookTestOutputSchema.parse(outcome), 200);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/webhooks/{id}/reply (authenticated strictly via cryptographic signature)
  app.post("/api/v1/webhooks/:id/reply", async (c) => {
    setNoStore(c);
    try {
      const id = c.req.param("id");
      const rawBytes = await readBoundedBodyBytes(
        c.req.raw,
        MAX_WEBHOOK_REPLY_BODY_BYTES,
        "Webhook reply body",
      );
      const rawBody = Buffer.from(rawBytes).toString("utf8");

      const wh = await desk.webhooks.getForReply(id);
      const nowSeconds = Math.floor(Date.parse(desk.clock.now()) / 1000);

      let verified = false;
      if (wh !== null) {
        // Bind signature verifier strictly to the webhook's registered channel to
        // prevent algorithm confusion (e.g., forging HMAC using a Discord Ed25519 public key).
        if (wh.channel === "discord") {
          const discordSig = c.req.raw.headers.get(DISCORD_SIGNATURE_HEADER);
          const discordTs = c.req.raw.headers.get(DISCORD_TIMESTAMP_HEADER);
          if (discordSig !== null && discordTs !== null) {
            verified = verifyDiscordInteractionSignature(
              wh.secret,
              discordTs,
              rawBody,
              discordSig,
              { nowSeconds },
            );
          }
        } else if (wh.channel === "slack") {
          const slackSig = c.req.raw.headers.get(SLACK_SIGNATURE_HEADER);
          const slackTs = c.req.raw.headers.get(SLACK_TIMESTAMP_HEADER);
          if (slackSig !== null && slackTs !== null) {
            verified = verifySlackWebhookSignature(wh.secret, slackTs, rawBody, slackSig, {
              nowSeconds,
            });
          }
        } else if (wh.channel === "telegram") {
          const tgSecret = c.req.raw.headers.get(TELEGRAM_SECRET_TOKEN_HEADER);
          if (tgSecret !== null) {
            verified = verifyTelegramSecretToken(wh.secret, tgSecret);
          }
        } else if (wh.channel === "ntfy") {
          const loredeskSig = c.req.raw.headers.get(WEBHOOK_SIGNATURE_HEADER);
          const loredeskTs = c.req.raw.headers.get(WEBHOOK_TIMESTAMP_HEADER);
          if (loredeskSig !== null && loredeskTs !== null) {
            verified = verifyWebhookSignature(wh.secret, loredeskTs, rawBody, loredeskSig, {
              nowSeconds,
            });
          }
          if (!verified) {
            const authHeader = c.req.raw.headers.get("authorization");
            if (authHeader !== null) {
              verified = verifyBearerSecret(wh.secret, authHeader);
            }
          }
        } else {
          // generic and email: Loredesk HMAC-SHA256 only
          const loredeskSig = c.req.raw.headers.get(WEBHOOK_SIGNATURE_HEADER);
          const loredeskTs = c.req.raw.headers.get(WEBHOOK_TIMESTAMP_HEADER);
          if (loredeskSig !== null && loredeskTs !== null) {
            verified = verifyWebhookSignature(wh.secret, loredeskTs, rawBody, loredeskSig, {
              nowSeconds,
            });
          }
        }
      }

      if (wh === null || !verified) {
        throw new LoredeskError("UNAUTHORIZED", "Invalid webhook signature");
      }
      if (wh.disabled) {
        throw new LoredeskError("FORBIDDEN", "Webhook is disabled");
      }

      const rawContentType = c.req.raw.headers.get("content-type");
      const mediaType = rawContentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const headerReplyId = c.req.raw.headers.get("x-loredesk-reply-id")?.trim();
      const headerTaskId = c.req.raw.headers.get("x-loredesk-task-id")?.trim();

      const extractLeadingTaskAndReply = (
        text: string,
      ): { taskId: string; reply: string } | null => {
        const trimmed = text.trim();
        const match = /^(tasks\/t-[a-z0-9]+)\s+([\s\S]+)$/i.exec(trimmed);
        if (!match?.[1] || !match[2]) return null;
        return { taskId: match[1].toLowerCase(), reply: match[2].trim() };
      };

      let channelDedupKey: string | undefined;
      let rawReplyObj: unknown;

      if (wh.channel === "telegram") {
        if (mediaType !== "" && !isJsonContentType(rawContentType)) {
          return c.json(
            {
              error: {
                code: "INVALID_INPUT",
                message: "Unsupported Media Type: Telegram webhook reply requires application/json",
              },
            },
            415,
          );
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody) as unknown;
        } catch {
          throw new LoredeskError("INVALID_INPUT", "Request body must be valid JSON");
        }
        if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          throw new LoredeskError("INVALID_INPUT", "Telegram reply body must be a JSON object");
        }
        const obj = parsedJson as Record<string, unknown>;
        if (obj.update_id !== undefined && obj.update_id !== null) {
          channelDedupKey = `telegram:update:${String(obj.update_id)}`;
        }
        if (typeof obj.task_id === "string" && typeof obj.reply === "string") {
          rawReplyObj = obj;
        } else if (
          obj.message !== null &&
          typeof obj.message === "object" &&
          !Array.isArray(obj.message)
        ) {
          const msg = obj.message as Record<string, unknown>;
          const chat =
            msg.chat !== null && typeof msg.chat === "object" && !Array.isArray(msg.chat)
              ? (msg.chat as Record<string, unknown>)
              : null;

          // Verify chat_id matches the configured webhook chat_id to block unauthorized chats.
          let configuredChatId = "";
          try {
            configuredChatId = new URL(wh.url).searchParams.get("chat_id")?.trim() ?? "";
          } catch {
            configuredChatId = "";
          }
          if (
            configuredChatId !== "" &&
            chat !== null &&
            chat.id !== undefined &&
            chat.id !== null
          ) {
            const matchesConfigured = configuredChatId.startsWith("@")
              ? typeof chat.username === "string" &&
                `@${chat.username}`.toLowerCase() === configuredChatId.toLowerCase()
              : String(chat.id) === configuredChatId;
            if (!matchesConfigured) {
              throw new LoredeskError(
                "FORBIDDEN",
                "Telegram message chat_id does not match configured webhook chat",
              );
            }
          }

          const msgText = typeof msg.text === "string" ? msg.text.trim() : "";
          const replyTo =
            msg.reply_to_message !== null &&
            typeof msg.reply_to_message === "object" &&
            !Array.isArray(msg.reply_to_message)
              ? (msg.reply_to_message as Record<string, unknown>)
              : null;

          let resolvedTaskId: string | null = null;
          let resolvedReply = msgText;

          if (replyTo !== null && replyTo.message_id !== undefined && replyTo.message_id !== null) {
            resolvedTaskId = await desk.webhooks.lookupReplyLink(wh.id, String(replyTo.message_id));
          }
          if (resolvedTaskId === null && replyTo !== null && typeof replyTo.text === "string") {
            resolvedTaskId = extractTaskIdFromText(replyTo.text);
          }
          if (resolvedTaskId === null && msgText !== "") {
            const leading = extractLeadingTaskAndReply(msgText);
            if (leading !== null) {
              resolvedTaskId = leading.taskId;
              resolvedReply = leading.reply;
            }
          }
          if (resolvedTaskId === null || resolvedReply === "") {
            throw new LoredeskError(
              "INVALID_INPUT",
              "Could not correlate Telegram reply to a task_id and non-empty reply text",
            );
          }
          rawReplyObj = {
            task_id: resolvedTaskId,
            reply: resolvedReply,
            ...(typeof obj.actor === "string" ? { actor: obj.actor } : {}),
            ...(typeof obj.action === "string" ? { action: obj.action } : {}),
          };
        } else {
          rawReplyObj = obj;
        }
      } else if (wh.channel === "ntfy") {
        if (mediaType === "text/plain") {
          const text = rawBody.trim();
          let resolvedTaskId: string | null =
            headerTaskId !== undefined && headerTaskId !== "" ? headerTaskId : null;
          let resolvedReply = text;
          if (resolvedTaskId === null) {
            const leading = extractLeadingTaskAndReply(text);
            if (leading !== null) {
              resolvedTaskId = leading.taskId;
              resolvedReply = leading.reply;
            }
          }
          if (resolvedTaskId === null || resolvedReply === "") {
            throw new LoredeskError(
              "INVALID_INPUT",
              "ntfy text/plain reply requires X-Loredesk-Task-Id header or '<task_id> <reply>' format",
            );
          }
          rawReplyObj = { task_id: resolvedTaskId, reply: resolvedReply };
        } else if (mediaType === "" || isJsonContentType(rawContentType)) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawBody) as unknown;
          } catch {
            throw new LoredeskError("INVALID_INPUT", "Request body must be valid JSON");
          }
          if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
            throw new LoredeskError("INVALID_INPUT", "ntfy reply body must be a JSON object");
          }
          const obj = parsedJson as Record<string, unknown>;
          if (typeof obj.id === "string" && obj.id.trim() !== "") {
            channelDedupKey = `ntfy:msg:${obj.id.trim()}`;
          }
          if (typeof obj.task_id === "string" && typeof obj.reply === "string") {
            rawReplyObj = obj;
          } else {
            const rawMessage =
              typeof obj.reply === "string"
                ? obj.reply.trim()
                : typeof obj.message === "string"
                  ? obj.message.trim()
                  : "";
            let resolvedTaskId: string | null =
              typeof obj.task_id === "string" && obj.task_id.trim() !== ""
                ? obj.task_id.trim()
                : headerTaskId !== undefined && headerTaskId !== ""
                  ? headerTaskId
                  : null;
            if (
              resolvedTaskId === null &&
              typeof obj.reply_to === "string" &&
              obj.reply_to.trim() !== ""
            ) {
              resolvedTaskId = await desk.webhooks.lookupReplyLink(wh.id, obj.reply_to.trim());
            }
            if (resolvedTaskId === null && typeof obj.id === "string" && obj.id.trim() !== "") {
              resolvedTaskId = await desk.webhooks.lookupReplyLink(wh.id, obj.id.trim());
            }
            if (resolvedTaskId === null && typeof obj.title === "string") {
              resolvedTaskId = extractTaskIdFromText(obj.title);
            }
            let resolvedReply = rawMessage;
            if (resolvedTaskId === null && rawMessage !== "") {
              const leading = extractLeadingTaskAndReply(rawMessage);
              if (leading !== null) {
                resolvedTaskId = leading.taskId;
                resolvedReply = leading.reply;
              }
            }
            if (resolvedTaskId === null || resolvedReply === "") {
              throw new LoredeskError(
                "INVALID_INPUT",
                "Could not correlate ntfy reply to a task_id and non-empty reply text",
              );
            }
            rawReplyObj = {
              task_id: resolvedTaskId,
              reply: resolvedReply,
              ...(typeof obj.actor === "string" ? { actor: obj.actor } : {}),
              ...(typeof obj.action === "string" ? { action: obj.action } : {}),
            };
          }
        } else {
          return c.json(
            {
              error: {
                code: "INVALID_INPUT",
                message:
                  "Unsupported Media Type: ntfy webhook reply requires application/json or text/plain",
              },
            },
            415,
          );
        }
      } else if (wh.channel === "email") {
        let explicitTaskId: string | undefined;
        let toHeader: string | undefined;
        let subjectHeader: string | undefined;
        let inReplyTo: string | undefined;
        let references: string[] = [];
        let messageId: string | undefined;
        let rawEmailReply = "";
        let explicitActor: string | undefined;
        let explicitAction: string | undefined;

        if (mediaType === "message/rfc822" || mediaType === "text/plain") {
          const parsedEmail = parseRawRfc5322Email(rawBody);
          toHeader = parsedEmail.to;
          subjectHeader = parsedEmail.subject;
          inReplyTo = parsedEmail.inReplyTo;
          references = parsedEmail.references ?? [];
          messageId = parsedEmail.messageId;
          rawEmailReply = parsedEmail.text;
        } else if (mediaType === "" || isJsonContentType(rawContentType)) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawBody) as unknown;
          } catch {
            throw new LoredeskError("INVALID_INPUT", "Request body must be valid JSON");
          }
          if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
            throw new LoredeskError("INVALID_INPUT", "Email reply body must be a JSON object");
          }
          const obj = parsedJson as Record<string, unknown>;
          if (typeof obj.task_id === "string" && obj.task_id.trim() !== "") {
            explicitTaskId = obj.task_id.trim();
          }
          if (typeof obj.to === "string") toHeader = obj.to;
          if (typeof obj.subject === "string") subjectHeader = obj.subject;
          if (typeof obj.in_reply_to === "string") inReplyTo = obj.in_reply_to;
          if (Array.isArray(obj.references)) {
            references = obj.references.filter((item): item is string => typeof item === "string");
          } else if (typeof obj.references === "string") {
            references = obj.references.match(/<[^<>\s]+>|\S+/g) ?? [];
          }
          if (typeof obj.message_id === "string") messageId = obj.message_id;
          rawEmailReply =
            typeof obj.reply === "string"
              ? obj.reply
              : typeof obj.text === "string"
                ? obj.text
                : "";
          if (typeof obj.actor === "string") explicitActor = obj.actor;
          if (typeof obj.action === "string") explicitAction = obj.action;
        } else {
          return c.json(
            {
              error: {
                code: "INVALID_INPUT",
                message:
                  "Unsupported Media Type: email webhook reply requires application/json, message/rfc822, or text/plain",
              },
            },
            415,
          );
        }

        if (messageId !== undefined && messageId.trim() !== "") {
          channelDedupKey = `email:msgid:${messageId.trim()}`;
        }

        let resolvedTaskId: string | null = explicitTaskId ?? null;
        if (resolvedTaskId === null) {
          const refCandidates: string[] = [];
          if (inReplyTo !== undefined && inReplyTo.trim() !== "") {
            refCandidates.push(inReplyTo.trim());
          }
          for (let i = references.length - 1; i >= 0; i -= 1) {
            const ref = references[i]?.trim();
            if (ref && !refCandidates.includes(ref)) {
              refCandidates.push(ref);
            }
          }
          for (const candidate of refCandidates) {
            resolvedTaskId = await desk.webhooks.lookupReplyLink(wh.id, candidate);
            if (resolvedTaskId !== null) break;
          }
        }
        if (resolvedTaskId === null && toHeader !== undefined) {
          resolvedTaskId = extractTaskIdFromPlusAddress(toHeader);
        }
        if (resolvedTaskId === null && subjectHeader !== undefined) {
          resolvedTaskId = extractTaskIdFromText(subjectHeader);
        }

        const cleanedReply = stripQuotedEmailReply(rawEmailReply);
        if (resolvedTaskId === null || cleanedReply === "") {
          throw new LoredeskError(
            "INVALID_INPUT",
            "Could not correlate email reply to a task_id and non-empty reply text",
          );
        }

        rawReplyObj = {
          task_id: resolvedTaskId,
          reply: cleanedReply,
          ...(explicitActor !== undefined ? { actor: explicitActor } : {}),
          ...(explicitAction !== undefined ? { action: explicitAction } : {}),
        };
      } else if (mediaType === "application/x-www-form-urlencoded") {
        const params = new URLSearchParams(rawBody);
        const rawPayload = params.get("payload");
        if (rawPayload !== null) {
          try {
            rawReplyObj = JSON.parse(rawPayload) as unknown;
          } catch {
            throw new LoredeskError(
              "INVALID_INPUT",
              "Form-encoded 'payload' parameter must be valid JSON",
            );
          }
          if (
            rawReplyObj !== null &&
            typeof rawReplyObj === "object" &&
            !Array.isArray(rawReplyObj) &&
            typeof (rawReplyObj as Record<string, unknown>).text === "string" &&
            (rawReplyObj as Record<string, unknown>).task_id === undefined
          ) {
            const textMatch = /^(\S+)\s+([\s\S]+)$/.exec(
              ((rawReplyObj as Record<string, unknown>).text as string).trim(),
            );
            if (!textMatch) {
              throw new LoredeskError(
                "INVALID_INPUT",
                "Expected reply text in format '<task_id> <reply>'",
              );
            }
            rawReplyObj = {
              ...(rawReplyObj as Record<string, unknown>),
              task_id: textMatch[1],
              reply: textMatch[2]?.trim() ?? "",
            };
          }
        } else if (params.has("task_id") && params.has("reply")) {
          const obj: Record<string, unknown> = {
            task_id: params.get("task_id") ?? "",
            reply: params.get("reply") ?? "",
          };
          const formActor = params.get("actor");
          const formAction = params.get("action");
          if (formActor !== null && formActor.trim() !== "") obj.actor = formActor.trim();
          if (formAction !== null && formAction.trim() !== "") obj.action = formAction.trim();
          rawReplyObj = obj;
        } else {
          const text = params.get("text")?.trim() ?? "";
          const match = /^(\S+)\s+([\s\S]+)$/.exec(text);
          if (!match) {
            throw new LoredeskError(
              "INVALID_INPUT",
              "Expected Slack command text in format '<task_id> <reply>'",
            );
          }
          const obj: Record<string, unknown> = {
            task_id: match[1],
            reply: match[2]?.trim() ?? "",
          };
          const formActor = params.get("actor");
          const formAction = params.get("action");
          if (formActor !== null && formActor.trim() !== "") obj.actor = formActor.trim();
          if (formAction !== null && formAction.trim() !== "") obj.action = formAction.trim();
          rawReplyObj = obj;
        }
      } else if (mediaType === "" || isJsonContentType(rawContentType)) {
        try {
          rawReplyObj = JSON.parse(rawBody) as unknown;
        } catch {
          throw new LoredeskError("INVALID_INPUT", "Request body must be valid JSON");
        }
        if (
          rawReplyObj !== null &&
          typeof rawReplyObj === "object" &&
          !Array.isArray(rawReplyObj) &&
          (rawReplyObj as Record<string, unknown>).type === 1
        ) {
          return c.json({ type: 1 }, 200);
        }
      } else {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message:
                "Unsupported Media Type: webhook reply requires application/json or application/x-www-form-urlencoded",
            },
          },
          415,
        );
      }

      const input = WebhookReplyInputSchema.parse(rawReplyObj);
      const requestedActor = input.actor ?? wh.created_by;
      let parsedActor: ReturnType<typeof parseActorId>;
      try {
        parsedActor = parseActorId(requestedActor);
      } catch {
        throw new LoredeskError("FORBIDDEN", "Reply actor must be a valid human actor", {
          actor: requestedActor,
        });
      }
      if (parsedActor.kind !== "human") {
        throw new LoredeskError("FORBIDDEN", "Only human actors may reply via webhooks", {
          actor: parsedActor.id,
        });
      }
      if (parsedActor.id !== wh.created_by) {
        const existingActor = await desk.actors.getActor(parsedActor.id);
        if (!existingActor) {
          throw new LoredeskError("FORBIDDEN", "Reply actor does not exist on this desk", {
            actor: parsedActor.id,
          });
        }
      }

      const acl = await desk.acl.viewFor(parsedActor.id);
      const dedupKey =
        headerReplyId !== undefined && headerReplyId !== ""
          ? `header:${headerReplyId}`
          : channelDedupKey;

      if (dedupKey !== undefined) {
        const existingDedup = await desk.webhooks.hasReplyDedup(wh.id, dedupKey);
        if (existingDedup !== null) {
          const readExisting = await desk.changes.read({ ids: [existingDedup.task_id] }, { acl });
          const existingTask = readExisting.concepts[0]?.task;
          return c.json(
            WebhookReplyOutputSchema.parse({
              ok: true,
              task_id: existingDedup.task_id,
              state: existingTask?.state ?? "done",
              actor: parsedActor.id,
              deduplicated: true,
            }),
            200,
          );
        }
      }

      const action = input.action ?? "done";

      if (action === "comment") {
        const updated = await desk.tasks.taskUpdate(
          parsedActor.id,
          { id: input.task_id, comment: input.reply },
          { acl },
        );
        if (dedupKey !== undefined) {
          await desk.webhooks.recordReplyDedup(wh.id, dedupKey, updated.id);
        }
        return c.json(
          WebhookReplyOutputSchema.parse({
            ok: true,
            task_id: updated.id,
            state: updated.state,
            actor: parsedActor.id,
          }),
          200,
        );
      }

      const readRes = await desk.changes.read({ ids: [input.task_id] }, { acl });
      const current = readRes.concepts[0];
      if (!current?.task) {
        throw new LoredeskError("NOT_FOUND", `Task '${input.task_id}' not found`, {
          id: input.task_id,
        });
      }
      if (current.task.state === "open") {
        await desk.tasks.taskClaim(parsedActor.id, { id: input.task_id }, { acl });
      }
      const updated = await desk.tasks.taskUpdate(
        parsedActor.id,
        { id: input.task_id, state: "done", result: input.reply },
        { acl },
      );
      if (dedupKey !== undefined) {
        await desk.webhooks.recordReplyDedup(wh.id, dedupKey, updated.id);
      }
      return c.json(
        WebhookReplyOutputSchema.parse({
          ok: true,
          task_id: updated.id,
          state: updated.state,
          actor: parsedActor.id,
          ...(updated.unblocked_parent !== undefined
            ? { unblocked_parent: updated.unblocked_parent }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // PATCH /api/v1/webhooks/{id} (unrestricted human admins only; re-enable webhook)
  app.patch("/api/v1/webhooks/:id", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c);
      WebhookPatchInputSchema.parse(await parseJsonBody(c.req.raw));
      const id = c.req.param("id");
      const summary = await desk.webhooks.enable(actor, id);
      return c.json(summary);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // DELETE /api/v1/webhooks/{id} (unrestricted human admins only)
  app.delete("/api/v1/webhooks/:id", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c);
      const id = c.req.param("id");
      const result = await desk.webhooks.remove(actor, id);
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/git-sync (unrestricted human admins only; never returns auth_token; denied anonymously)
  app.get("/api/v1/git-sync", async (c) => {
    setNoStore(c);
    try {
      await requireUnrestrictedHumanAdmin(c, "Git sync");
      const summary = await desk.gitSync.getConfig();
      return c.json(GitSyncConfigSummarySchema.parse(summary));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // PUT /api/v1/git-sync (unrestricted human admins only; returns masked config summary)
  app.put("/api/v1/git-sync", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c, "Git sync");
      const input = GitSyncConfigInputSchema.parse(await parseJsonBody(c.req.raw));
      const summary = await desk.gitSync.configure(actor, stripUndefined(input));
      return c.json(GitSyncConfigSummarySchema.parse(summary));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/git-sync/run (unrestricted human admins only; immediate serialized OKF mirror)
  app.post("/api/v1/git-sync/run", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c, "Git sync");
      const result = await desk.gitSync.syncNow({ actor });
      return c.json(GitSyncRunResultSchema.parse(result));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // DELETE /api/v1/git-sync (unrestricted human admins only; disables and clears auth_token)
  app.delete("/api/v1/git-sync", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c, "Git sync");
      const summary = await desk.gitSync.disable(actor);
      return c.json(GitSyncConfigSummarySchema.parse(summary));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // POST /api/v1/import?onExisting=skip|update|error&mode=merge|replace&default_type=&default_status=&log= (unrestricted human admins only)
  app.post("/api/v1/import", async (c) => {
    setNoStore(c);
    try {
      const actor = await requireUnrestrictedHumanAdmin(c, "imports");
      const url = new URL(c.req.url);

      const rawOnExisting = url.searchParams.get("onExisting");
      let onExisting: ImportExistingStrategy = "update";
      if (rawOnExisting !== null) {
        if (!IMPORT_EXISTING_STRATEGIES.has(rawOnExisting as ImportExistingStrategy)) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Invalid onExisting strategy '${rawOnExisting}': expected 'skip', 'update', or 'error'`,
          );
        }
        onExisting = rawOnExisting as ImportExistingStrategy;
      }

      const rawMode = url.searchParams.get("mode");
      let mode: ImportMode = "merge";
      if (rawMode !== null) {
        if (!IMPORT_MODES.has(rawMode as ImportMode)) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Invalid mode '${rawMode}': expected 'merge' or 'replace'`,
          );
        }
        mode = rawMode as ImportMode;
      }

      const defaultType = nonEmptyParam(url.searchParams.get("default_type"));
      const rawDefaultStatus = url.searchParams.get("default_status");
      let defaultStatus: ConceptStatus | undefined;
      if (rawDefaultStatus !== null && rawDefaultStatus !== "") {
        if (!isConceptStatus(rawDefaultStatus)) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Invalid default_status '${rawDefaultStatus}': expected 'published', 'draft', or 'archived'`,
          );
        }
        defaultStatus = rawDefaultStatus;
      }
      const log = nonEmptyParam(url.searchParams.get("log"));

      const archiveBytes = await readBoundedImportBody(c.req.raw, MAX_IMPORT_ARCHIVE_BYTES);
      if (archiveBytes.byteLength === 0) {
        throw new LoredeskError("INVALID_INPUT", "Import archive body must not be empty");
      }

      const files = extractTarGz(archiveBytes, {
        maxArchiveBytes: MAX_IMPORT_ARCHIVE_BYTES,
        stripSingleRootDir: true,
      });
      const result = await importFiles(
        desk.changes,
        actor,
        files,
        stripUndefined({
          onExisting,
          mode,
          defaultType,
          defaultStatus,
          log,
        }),
      );
      options.onGitSyncPublish?.();
      return c.json(result, 200);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // GET /api/v1/export?as_of=&include_drafts=
  app.get("/api/v1/export", async (c) => {
    try {
      const principal = await principalOf(c);
      if (principal.kind === "anonymous") {
        assertPublicReadAllowed("export");
        throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
      }
      const acl = await resolvePrincipalAcl(principal, desk);
      const url = new URL(c.req.url);
      const asOf = url.searchParams.get("as_of") ?? undefined;
      const includeDrafts = parseBoolParam(url.searchParams.get("include_drafts") ?? undefined);
      const rendered = await renderBundle(
        desk.storage,
        stripUndefined({
          clock: desk.clock,
          asOf,
          includeDrafts,
          acl,
        }),
      );
      const archive = createTarGz(rendered.files, desk.clock.now());
      return new Response(Buffer.from(archive), {
        status: 200,
        headers: {
          "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="loredesk-export.tar.gz"',
        },
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // JSON 404 for unknown /api/v1 routes (requires auth in token mode so unauthenticated probes get 401)
  app.all("/api/v1/*", async (c) => {
    try {
      const principal = await principalOf(c);
      const method = c.req.method.toUpperCase();
      if (principal.kind === "anonymous" && method !== "GET" && method !== "HEAD") {
        return errorResponse(c, new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE));
      }
      return errorResponse(
        c,
        new LoredeskError("NOT_FOUND", `Route not found: ${c.req.method} ${c.req.path}`),
      );
    } catch (error) {
      return errorResponse(c, error);
    }
  });
}
