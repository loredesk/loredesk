import { createTwoFilesPatch } from "diff";
import {
  ACL_SQL_MAX_RULES,
  type AclRule,
  type AclView,
  type AclVisibility,
  ANONYMOUS_ACL_ACTOR,
  aclReadableConceptSql,
  canReadConceptState,
  canReadSectionPath,
  canReadTask,
  createAclView,
  hasReadRestrictions,
  loadCurrentAclVisibility,
} from "./acl/index.js";
import type { Clock } from "./clock.js";
import {
  fallbackPublicConcepts,
  type HistoricalConcept,
  publicConceptAt,
  publicConceptsAt,
  readAuthorOfRevision,
  resolveAsOf,
} from "./concepts/asof.js";
import type { ChangeKind, ChangeService, ConceptRow } from "./concepts/change-service.js";
import {
  conceptFromState,
  DEFAULT_LINK_WEIGHT,
  frontmatterChanges,
  loadSectionDescriptions,
  loadState,
} from "./concepts/change-service.js";
import {
  countBodyLineDiff,
  decodeMeta,
  extractVerifiedBy,
  loadRevisionState,
  reconstructRevisionBodies,
} from "./concepts/revisions.js";
import { computeTaskRollup, leaseLive, loadTaskRow, type TaskRow } from "./concepts/structured.js";
import type {
  Concept,
  ConceptState,
  DiffResult,
  HistoryEntry,
  ReadInput,
  ReadResult,
} from "./concepts/types.js";
import type {
  ChangeSummary,
  ConceptListItem,
  ConceptSort,
  EventItem,
  ListChangesQuery,
  ListConceptsQuery,
  ListEventsQuery,
  ListTasksOutput,
  ListTasksQuery,
  PaginatedConceptListOutput,
  PaginatedSearchOutput,
  ProjectRoadmapInput,
  ProjectSummary,
  ProjectTaskCounts,
  RestListConceptsQuery,
  TaskListItem,
} from "./contracts/rest.js";
import { LoredeskError } from "./errors.js";
import { type ConceptStatus, conceptToDocument, serializeConceptFile } from "./frontmatter.js";
import type {
  GraphHealthQuery,
  GraphHealthResult,
  GraphHeatQuery,
  GraphHeatResult,
  GraphLastNightQuery,
  GraphLastNightResult,
} from "./graph/graph-modes.js";
import {
  folderOf,
  type GraphQuery,
  type GraphResult,
  type GraphService,
} from "./graph/graph-service.js";
import { formatChangeId, isValidConceptId, parseChangeId } from "./ids.js";
import {
  type DraftResolutionContext,
  extractLinksWithUrls,
  extractPublicLinks,
  resolveDraftLinkTarget,
} from "./links.js";
import { renderIndex } from "./okf/export.js";
import type { RenderedBundle } from "./okf/types.js";
import {
  DEFAULT_PUBLIC_PAGES_INDEX_LIMIT,
  isPublicPageConceptId,
  MAX_SITEMAP_URLS,
  type PublicPageBacklink,
  type PublicPageData,
  type PublicPageEntry,
  type PublicPageIndex,
} from "./public-pages/render.js";
import {
  createHiddenIdTokenRedactor,
  REDACTED,
  redactHiddenIdTokens,
  redactMarkdownLinks,
} from "./redaction.js";
import {
  DEFAULT_RANK_SALIENCE,
  evaluateConceptRanking,
  type PartialRankingWeights,
} from "./search/ranking.js";
import type {
  PaginatedSearchInput,
  SearchDocSnapshot,
  SearchInput,
  SearchResult,
  SearchService,
} from "./search/search-service.js";
import {
  type Dialect,
  jsonExtractText,
  linksOrderColumn,
  stringPosition,
} from "./storage/dialect.js";
import type { SqlValue, Storage } from "./storage/types.js";
import {
  type AgentCoordinationInput,
  type AgentCoordinationResponse,
  buildAgentCoordinationSnapshot,
  type CoordinationEventRecord,
  type CoordinationTaskRecord,
  clampStaleAfterHours,
  extractCoordinationEventMaps,
  normalizeProjectFilter,
} from "./tasks/coordination-service.js";
import {
  ORIENT_KEY_CONCEPTS_LIMIT,
  type OrientKeyConcept,
  type OrientResult,
  RECENT_CHANGES,
} from "./tasks/inbox-service.js";
import {
  buildProjectRoadmap,
  collectDescendantScheduleDates,
  computeDerivedSchedule,
  computeTaskQueryRank,
  emptyTaskTabCounts,
  extractCalendarDate,
  isTaskBlockedOnHuman,
  matchesTaskFilter,
  matchesTaskTab,
  normalizeTaskQuery,
  type ProjectRoadmapOutput,
  type RoadmapTaskInput,
  resolveTaskTabOptions,
  TASK_FILTER_NONE,
  type TaskTabCounts,
  todayCalendarDate,
  validateTaskFilterDates,
  validateTaskQuery,
} from "./tasks/schedule.js";
import { isFinished } from "./tasks/state.js";
import { encodeTaskListCursor, resolveTaskListOffset } from "./tasks/task-service.js";
import { loadDeskTimezone } from "./tasks/timezone.js";
import type {
  ProjectStateName,
  TaskFields,
  TaskRef,
  TaskState,
  TaskStateName,
} from "./tasks/types.js";

/** Redacted actor shape returned to anonymous callers in `public-read` mode. */
export interface PublicActorSummary {
  id: string;
  name: string;
}

/** Options for rendering a redacted public OKF bundle (`GET /p/bundle.tar.gz`). */
export interface RenderPublicBundleOptions {
  /** Title for root `index.md`. Default: `"Knowledge Index"`. */
  title?: string;
  /** Optional intro description for root `index.md`. */
  description?: string;
}

export { createHiddenIdTokenRedactor, REDACTED, redactHiddenIdTokens, redactMarkdownLinks };

const TOKEN_LITERAL_RE = /\bld_[A-Za-z0-9_-]{20,}\b/g;

/**
 * Explicit allow-list of event kinds visible to anonymous callers in `public-read` mode.
 * Deny-by-default: `task.commented` (inbox chatter), `lease.expired`, `task.due`,
 * `task.remind`, `task.recurred`, `scratch.*`, `inbox.*`, `sleep.*`, and any unknown
 * future event kinds are excluded.
 */
const PUBLIC_EVENT_KINDS = [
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
  "task.ready",
  "task.done",
  "task.cancelled",
] as const;

const PUBLIC_EVENT_KIND_SET: ReadonlySet<string> = new Set(PUBLIC_EVENT_KINDS);
const PUBLIC_EVENT_KINDS_SQL = PUBLIC_EVENT_KINDS.map((k) => `'${k}'`).join(", ");

function snapshotStatus(dialect: Dialect, col: string): string {
  return jsonExtractText(dialect, col, "status");
}

function snapshotNotDraftSql(dialect: Dialect, col: string): string {
  return `COALESCE(${snapshotStatus(dialect, col)}, 'published') <> 'draft'`;
}

function payloadField(dialect: Dialect, col: string, field: string): string {
  return jsonExtractText(dialect, col, field);
}

/**
 * SQL predicate matching a `concept_revisions` row (with table alias `alias`) that is
 * publicly visible: either a non-draft snapshot, or a tombstone whose immediately
 * preceding non-draft/tombstone revision was a non-draft snapshot (never a draft delete).
 */
function publicRevisionSql(dialect: Dialect, alias: string): string {
  return `(
    (${alias}.snapshot IS NOT NULL AND ${snapshotNotDraftSql(dialect, `${alias}.snapshot`)})
    OR (
      ${alias}.snapshot IS NULL
      AND EXISTS (
        SELECT 1 FROM concept_revisions prev
        WHERE prev.concept_id = ${alias}.concept_id
          AND prev.version = (
            SELECT MAX(p2.version) FROM concept_revisions p2
            WHERE p2.concept_id = ${alias}.concept_id
              AND p2.version < ${alias}.version
              AND (p2.snapshot IS NULL OR ${snapshotNotDraftSql(dialect, "p2.snapshot")})
          )
          AND prev.snapshot IS NOT NULL
      )
    )
  )`;
}

/**
 * SQL predicate matching a `changes` row (with alias `changeAlias`) that touched at least
 * one publicly visible revision.
 */
function publicChangeExistsSql(dialect: Dialect, changeAlias: string): string {
  return `EXISTS (
    SELECT 1 FROM concept_revisions r
    WHERE r.change_id = ${changeAlias}.id
      AND ${publicRevisionSql(dialect, "r")}
  )`;
}

/**
 * SQL predicate matching a `changes` row (with alias `changeAlias`) that ALSO touched at
 * least one hidden (draft or draft-tombstone) revision. Mixed changes must never expose
 * their combined raw `changes.message`.
 */
function hasHiddenRevisionSql(dialect: Dialect, changeAlias: string): string {
  return `EXISTS (
    SELECT 1 FROM concept_revisions hr
    WHERE hr.change_id = ${changeAlias}.id
      AND NOT ${publicRevisionSql(dialect, "hr")}
  )`;
}

/** SQL predicate matching concept ids that have at least one non-draft non-deleted revision. */
function conceptHasPublicRevisionSql(dialect: Dialect): string {
  return `EXISTS (
  SELECT 1 FROM concept_revisions r
  WHERE r.concept_id = e.concept_id
    AND r.snapshot IS NOT NULL
    AND ${snapshotNotDraftSql(dialect, "r.snapshot")}
)`;
}

function uniqueInOrder(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface RedactionContext {
  readonly acl: AclView | null;
  readonly publicConceptIds: ReadonlySet<string>;
  readonly draftOnlyIds: ReadonlySet<string>;
  readonly draftCtx: DraftResolutionContext;
  /** Prefix-only target-reference check (draft-only OR hidden by anonymous ACL prefix). */
  isHiddenTargetRef(id: string): boolean;
  redactText(text: string): string;
  redactMarkdown(body: string, fromId: string): string;
  sanitizeTaskRefs(refs: readonly TaskRef[], fromId: string): TaskRef[];
  sanitizeState(id: string, state: ConceptState): ConceptState;
}

/**
 * Loads the anonymous principal's ACL view per request (read-only, no caching).
 * Returns `null` on the fast path when `agent:anonymous` has no `"none"` rules.
 */
async function loadAnonymousAcl(db: Storage): Promise<AclView | null> {
  const rows = await db.all<AclRule>(
    "SELECT actor, prefix, access FROM acl WHERE actor = ? ORDER BY prefix ASC",
    [ANONYMOUS_ACL_ACTOR],
  );
  if (rows.length === 0) return null;
  const view = createAclView(ANONYMOUS_ACL_ACTOR, rows);
  return hasReadRestrictions(view) ? view : null;
}

interface TextRedactor {
  redact(text: string): string;
  hasSecret(text: string): boolean;
}

function buildTextRedactor(options: {
  draftOnlyIds: ReadonlySet<string>;
  tokenHashes: readonly string[];
}): TextRedactor {
  const hashPatterns = options.tokenHashes
    .filter((h) => h.length > 0)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex);
  const hashRe = hashPatterns.length > 0 ? new RegExp(hashPatterns.join("|"), "gi") : undefined;

  // Redact only exact full `folder/slug` hidden (draft-only or anonymous-ACL-hidden) ids as
  // whole tokens (including optional relative prefixes and/or `concepts/` /
  // `api/v1/concepts/` / `p/` route prefixes, percent-encoded slashes, or `.md`); ordinary
  // prose, draft titles, bare folder names, and external URLs are never redacted.
  // A linear scan with a Set lookup replaces the former per-id alternation regex, which was
  // superlinear and exceeded V8's regex size limit (~6.5k ids), failing with an error whose
  // message contained every hidden id.
  const redactHiddenTokens = createHiddenIdTokenRedactor(options.draftOnlyIds);

  const hits = (re: RegExp, text: string): boolean => {
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    return hit;
  };

  return {
    redact(text: string): string {
      if (text === "") return text;
      let out = text.replace(TOKEN_LITERAL_RE, REDACTED);
      if (hashRe) out = out.replace(hashRe, REDACTED);
      return redactHiddenTokens(out);
    },
    hasSecret(text: string): boolean {
      if (text === "") return false;
      if (hits(TOKEN_LITERAL_RE, text)) return true;
      if (hashRe && hits(hashRe, text)) return true;
      return redactHiddenTokens(text) !== text;
    },
  };
}

function resolvesToDraft(url: string, fromId: string, draftCtx: DraftResolutionContext): boolean {
  return resolveDraftLinkTarget(url, fromId, draftCtx) !== undefined;
}

function refMentionsSecret(
  ref: TaskRef,
  fromId: string,
  draftCtx: DraftResolutionContext,
  textRedactor: TextRedactor,
): boolean {
  if (ref.url !== undefined && resolvesToDraft(ref.url, fromId, draftCtx)) {
    return true;
  }
  return (
    textRedactor.hasSecret(ref.type) ||
    (ref.url !== undefined && textRedactor.hasSecret(ref.url)) ||
    (ref.name !== undefined && textRedactor.hasSecret(ref.name))
  );
}

async function loadRedactionContext(
  db: Storage,
  acl: AclView | null = null,
): Promise<RedactionContext> {
  const dialect = db.dialect;
  const [publicIdRows, draftIdRows, tokenHashRows, allRevIdRows, exposedTaskRows] =
    await Promise.all([
      db.all<{ concept_id: string }>(
        `SELECT DISTINCT concept_id FROM concept_revisions
       WHERE snapshot IS NOT NULL
         AND ${snapshotNotDraftSql(dialect, "snapshot")}`,
      ),
      db.all<{ concept_id: string }>(
        `SELECT DISTINCT concept_id FROM concept_revisions
       WHERE snapshot IS NOT NULL
         AND ${snapshotStatus(dialect, "snapshot")} = 'draft'`,
      ),
      db.all<{ token_hash: string }>("SELECT token_hash FROM actors WHERE token_hash IS NOT NULL"),
      acl !== null
        ? db.all<{ concept_id: string }>("SELECT DISTINCT concept_id FROM concept_revisions")
        : Promise.resolve([] as { concept_id: string }[]),
      acl !== null
        ? db.all<{ concept_id: string; project_id: string | null }>(
            // Project of the latest non-draft revision: the state anonymous readers are shown
            // (live published state, published fallback behind a pending draft, or last state
            // of a deleted task).
            `SELECT r.concept_id AS concept_id, ${jsonExtractText(dialect, "r.snapshot", "task.project")} AS project_id
           FROM concept_revisions r
           WHERE r.snapshot IS NOT NULL
             AND ${jsonExtractText(dialect, "r.snapshot", "task")} IS NOT NULL
             AND ${snapshotNotDraftSql(dialect, "r.snapshot")}
             AND r.version = (
               SELECT MAX(r2.version) FROM concept_revisions r2
               WHERE r2.concept_id = r.concept_id
                 AND r2.snapshot IS NOT NULL
                 AND ${snapshotNotDraftSql(dialect, "r2.snapshot")}
             )`,
          )
        : Promise.resolve([] as { concept_id: string; project_id: string | null }[]),
    ]);

  const rawPublicIds = new Set(publicIdRows.map((r) => r.concept_id));
  const draftOnlyIds = new Set<string>();
  for (const row of draftIdRows) {
    if (!rawPublicIds.has(row.concept_id)) draftOnlyIds.add(row.concept_id);
  }
  const publicConceptIds =
    acl === null ? rawPublicIds : new Set([...rawPublicIds].filter((id) => acl.canRead(id)));

  const redactedIds = new Set<string>(draftOnlyIds);
  // D3: tasks hidden only through their project are hidden as concepts for anonymous
  // readers, so their ids are redacted from content and links exactly like prefix-hidden ids.
  const d3HiddenTaskIds = new Set<string>();
  if (acl !== null) {
    for (const row of allRevIdRows) {
      if (!acl.canRead(row.concept_id)) {
        redactedIds.add(row.concept_id);
      }
    }
    for (const row of exposedTaskRows) {
      if (row.project_id !== null && !canReadTask(acl, row.concept_id, row.project_id)) {
        d3HiddenTaskIds.add(row.concept_id.toLowerCase());
        redactedIds.add(row.concept_id);
      }
    }
  }

  const tokenHashes = tokenHashRows
    .map((r) => r.token_hash)
    .filter((h) => typeof h === "string" && h.length > 0);

  const isHiddenTargetRef = (id: string): boolean =>
    draftOnlyIds.has(id) ||
    (acl !== null && !acl.canRead(id)) ||
    d3HiddenTaskIds.has(id.toLowerCase());

  const draftCtx: DraftResolutionContext = {
    isDraft: isHiddenTargetRef,
    isPublic: (id) => publicConceptIds.has(id),
  };
  const textRedactor = buildTextRedactor({ draftOnlyIds: redactedIds, tokenHashes });
  const redactText = textRedactor.redact;
  const hasHiddenLinkTargets = redactedIds.size > 0 || acl !== null;
  const redactMarkdown = (body: string, fromId: string): string =>
    redactText(redactMarkdownLinks(body, fromId, hasHiddenLinkTargets, draftCtx));

  const redactUnknown = (value: unknown): unknown => {
    if (typeof value === "string") return redactText(value);
    if (Array.isArray(value)) return value.map((item) => redactUnknown(item));
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        out[redactText(key)] = redactUnknown(val);
      }
      return out;
    }
    return value;
  };

  const sanitizeTaskRefs = (refs: readonly TaskRef[], fromId: string): TaskRef[] =>
    refs
      .filter((ref) => !refMentionsSecret(ref, fromId, draftCtx, textRedactor))
      .map((ref) => ({ ...ref }));

  const sanitizeState = (id: string, state: ConceptState): ConceptState => {
    const clean: ConceptState = {
      type: state.type,
      tags: state.tags.map(redactText),
      extra: redactUnknown(state.extra) as Record<string, unknown>,
      status: state.status,
      body: redactMarkdown(state.body, id),
    };
    if (state.title !== undefined) clean.title = redactText(state.title);
    if (state.description !== undefined) clean.description = redactText(state.description);
    if (state.resource !== undefined) clean.resource = redactText(state.resource);
    if (state.timestamp !== undefined) clean.timestamp = state.timestamp;
    if (state.project !== undefined) clean.project = state.project;
    if (state.task !== undefined) {
      // Never expose unapproved agent closure proposals to anonymous public-read callers.
      const { proposed_closure: _strippedProposal, ...publicTask } = state.task;
      clean.task = publicTask;
    }
    return clean;
  };

  return {
    acl,
    publicConceptIds,
    draftOnlyIds,
    draftCtx,
    isHiddenTargetRef,
    redactText,
    redactMarkdown,
    sanitizeTaskRefs,
    sanitizeState,
  };
}

function collectBacklinks(
  concepts: readonly HistoricalConcept[],
  draftCtx: DraftResolutionContext,
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const c of concepts) {
    for (const link of extractPublicLinks(c.state.body, c.id, draftCtx)) {
      let set = map.get(link.dst);
      if (!set) {
        set = new Set();
        map.set(link.dst, set);
      }
      set.add(c.id);
    }
  }
  return map;
}

interface ClassifiedPublicChange {
  visible: boolean;
  hasHidden: boolean;
  summary: string;
  visibleConcepts: { id: string; version: number }[];
}

/**
 * Creates a memoized ACL visibility checker for concept ids as exposed to anonymous
 * `public-read` callers (checking published fallback state when the live revision is a draft,
 * and the latest non-draft revision for deleted concepts).
 */
function createPublicConceptAclChecker(
  db: Storage,
  acl: AclView,
  currentVisibility: AclVisibility,
): (id: string) => Promise<boolean> {
  const cache = new Map<string, boolean>();
  return async (id: string): Promise<boolean> => {
    if (!acl.canRead(id)) return false;
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    const live = await db.get<{ status: ConceptStatus }>(
      "SELECT status FROM concepts WHERE id = ?",
      [id],
    );
    let visible: boolean;
    if (live !== undefined) {
      if (live.status === "draft") {
        const fb = await publicConceptAt(db, id);
        visible = fb !== undefined && canReadConceptState(acl, id, fb.state);
      } else {
        visible = currentVisibility.canReadId(id);
      }
    } else {
      const rev = await db.get<{ snapshot: string }>(
        `SELECT snapshot FROM concept_revisions
         WHERE concept_id = ? AND snapshot IS NOT NULL
           AND ${snapshotNotDraftSql(db.dialect, "snapshot")}
         ORDER BY version DESC LIMIT 1`,
        [id],
      );
      visible = rev === undefined ? true : canReadConceptState(acl, id, decodeMeta(rev.snapshot));
    }
    cache.set(id, visible);
    return visible;
  };
}

/**
 * Classifies a batch of change ids for anonymous `public-read` + ACL visibility and
 * mixed-change detection (draft OR ACL-hidden revisions/metadata).
 */
async function classifyPublicChangesForAcl(
  db: Storage,
  changeIds: readonly number[],
  acl: AclView,
  ctx: RedactionContext,
  currentVisibility: AclVisibility,
  canReadPublicConcept: (id: string) => Promise<boolean>,
): Promise<Map<number, ClassifiedPublicChange>> {
  const result = new Map<number, ClassifiedPublicChange>();
  if (changeIds.length === 0) return result;

  const placeholders = changeIds.map(() => "?").join(", ");
  const [revRows, metaRows] = await Promise.all([
    db.all<{
      change_id: number;
      concept_id: string;
      version: number;
      snapshot: string | null;
      is_public: number;
      current_title: string | null;
      current_status: ConceptStatus | null;
    }>(
      `SELECT r.change_id, r.concept_id, r.version, r.snapshot,
              CASE WHEN ${publicRevisionSql(db.dialect, "r")} THEN 1 ELSE 0 END AS is_public,
              c.title AS current_title, c.status AS current_status
       FROM concept_revisions r
       LEFT JOIN concepts c ON c.id = r.concept_id
       WHERE r.change_id IN (${placeholders})
       ORDER BY r.change_id DESC, r.concept_id ASC, r.version DESC`,
      [...changeIds],
    ),
    db.all<{
      change_id: number;
      kind: "link" | "salience" | "section";
      src: string;
      dst: string;
    }>(`SELECT change_id, kind, src, dst FROM change_meta WHERE change_id IN (${placeholders})`, [
      ...changeIds,
    ]),
  ]);

  const revsByChange = new Map<number, typeof revRows>();
  for (const row of revRows) {
    let list = revsByChange.get(row.change_id);
    if (!list) {
      list = [];
      revsByChange.set(row.change_id, list);
    }
    list.push(row);
  }
  const metaByChange = new Map<number, typeof metaRows>();
  for (const row of metaRows) {
    let list = metaByChange.get(row.change_id);
    if (!list) {
      list = [];
      metaByChange.set(row.change_id, list);
    }
    list.push(row);
  }

  const prevSnapshotCache = new Map<string, string | null>();
  for (const changeId of changeIds) {
    const revs = revsByChange.get(changeId) ?? [];
    const metas = metaByChange.get(changeId) ?? [];
    const seenConcepts = new Set<string>();
    const visibleNames: string[] = [];
    const visibleConcepts: { id: string; version: number }[] = [];
    let hasHidden = false;

    for (const rev of revs) {
      if (seenConcepts.has(rev.concept_id)) continue;
      seenConcepts.add(rev.concept_id);

      if (rev.is_public === 0) {
        hasHidden = true;
        continue;
      }

      let aclVisible = acl.canRead(rev.concept_id);
      if (aclVisible) {
        if (rev.snapshot !== null) {
          aclVisible = canReadConceptState(acl, rev.concept_id, decodeMeta(rev.snapshot));
        } else {
          const cacheKey = `${rev.concept_id}@${rev.version}`;
          let prevSnapshot = prevSnapshotCache.get(cacheKey);
          if (prevSnapshot === undefined) {
            const prev = await db.get<{ snapshot: string | null }>(
              `SELECT snapshot FROM concept_revisions
               WHERE concept_id = ? AND version < ? AND snapshot IS NOT NULL
                 AND ${snapshotNotDraftSql(db.dialect, "snapshot")}
               ORDER BY version DESC LIMIT 1`,
              [rev.concept_id, rev.version],
            );
            prevSnapshot = prev?.snapshot ?? null;
            prevSnapshotCache.set(cacheKey, prevSnapshot);
          }
          if (prevSnapshot !== null) {
            aclVisible = canReadConceptState(acl, rev.concept_id, decodeMeta(prevSnapshot));
          }
        }
      }

      if (!aclVisible) {
        hasHidden = true;
        continue;
      }

      if (
        rev.current_status !== null &&
        rev.current_status !== "draft" &&
        rev.current_title !== null &&
        currentVisibility.canReadId(rev.concept_id)
      ) {
        visibleNames.push(ctx.redactMarkdown(rev.current_title, ""));
      } else if (rev.snapshot !== null) {
        visibleNames.push(ctx.redactMarkdown(decodeMeta(rev.snapshot).title ?? rev.concept_id, ""));
      } else {
        visibleNames.push(rev.concept_id);
      }
      visibleConcepts.push({ id: rev.concept_id, version: rev.version });
    }

    if (!hasHidden) {
      for (const meta of metas) {
        let metaVisible: boolean;
        if (meta.kind === "section") {
          metaVisible = canReadSectionPath(acl, meta.src);
        } else if (meta.kind === "link") {
          metaVisible =
            (await canReadPublicConcept(meta.src)) && (await canReadPublicConcept(meta.dst));
        } else {
          metaVisible = await canReadPublicConcept(meta.src);
        }
        if (!metaVisible) {
          hasHidden = true;
          break;
        }
      }
    }

    const summary = visibleNames.slice(0, 3).join(", ") + (visibleNames.length > 3 ? ", …" : "");
    result.set(changeId, {
      visible: visibleNames.length > 0,
      hasHidden,
      summary,
      visibleConcepts,
    });
  }

  return result;
}

async function summarizePublicChange(
  db: Storage,
  changeId: number,
  ctx: RedactionContext,
): Promise<string> {
  const touched = await db.all<{
    concept_id: string;
    snapshot: string | null;
    current_title: string | null;
    current_status: ConceptStatus | null;
  }>(
    `SELECT r.concept_id, r.snapshot, c.title AS current_title, c.status AS current_status
     FROM concept_revisions r
     LEFT JOIN concepts c ON c.id = r.concept_id
     WHERE r.change_id = ?
       AND ${publicRevisionSql(db.dialect, "r")}
     ORDER BY r.concept_id LIMIT 4`,
    [changeId],
  );
  const names = touched.slice(0, 3).map((t) => {
    if (t.current_status !== null && t.current_status !== "draft" && t.current_title !== null) {
      return ctx.redactMarkdown(t.current_title, "");
    }
    if (t.snapshot !== null) {
      return ctx.redactMarkdown(decodeMeta(t.snapshot).title ?? t.concept_id, "");
    }
    return t.concept_id;
  });
  return names.join(", ") + (touched.length > 3 ? ", …" : "");
}

interface PublicTaskRecord {
  id: string;
  title?: string;
  body: string;
  updated_at: string;
  kind: string;
  created_by: string;
  assignee?: string;
  project?: string;
  parent?: string;
  blocks?: string;
  priority: number;
  sort_order: number | null;
  start_date?: string;
  due?: string;
  due_date?: string;
  tags: string[];
  result?: string;
  effectiveState: TaskStateName;
  leaseOwner?: string;
  leaseUntil?: string;
  depends_on: string[];
  ready: boolean;
}

interface PublicTaskIndex {
  tasks: PublicTaskRecord[];
  stateById: Map<string, TaskStateName>;
  childStatesByParent: Map<string, TaskStateName[]>;
  isHiddenDraft: (id: string) => boolean;
}

const PROJECT_STATE_ORDER: Record<ProjectStateName, number> = {
  active: 0,
  done: 1,
  archived: 2,
};

async function loadHiddenCurrentDraftIds(
  db: Storage,
  fallbacks: readonly HistoricalConcept[],
): Promise<Set<string>> {
  const fallbackIds = new Set(fallbacks.map((fb) => fb.id));
  const currentDraftRows = await db.all<{ id: string }>(
    "SELECT id FROM concepts WHERE status = 'draft'",
  );
  const hidden = new Set<string>();
  for (const row of currentDraftRows) {
    if (!fallbackIds.has(row.id)) {
      hidden.add(row.id);
    }
  }
  return hidden;
}

/**
 * Builds the read-only public task projection combining non-draft tasks and the last
 * published revision of tasks with pending drafts. Expired leases are evaluated as
 * `open` in memory without persisting any changes.
 */
async function loadPublicTaskIndex(
  db: Storage,
  now: string,
  ctx: RedactionContext,
  fallbacks?: readonly HistoricalConcept[],
  hiddenCurrentDraftIds?: ReadonlySet<string>,
): Promise<PublicTaskIndex> {
  const acl = ctx.acl;
  const fbList = fallbacks ?? (await fallbackPublicConcepts(db));
  const hiddenCurrent = hiddenCurrentDraftIds ?? (await loadHiddenCurrentDraftIds(db, fbList));

  const [nonDraftRows, nonDraftDepRows] = await Promise.all([
    db.all<TaskRow & { title: string | null; body: string; tags: string; updated_at: string }>(
      `SELECT t.*, c.title, c.body, c.tags, c.updated_at
       FROM tasks t
       JOIN concepts c ON c.id = t.concept_id
       WHERE c.status <> 'draft'`,
    ),
    db.all<{ task_id: string; depends_on: string }>(
      `SELECT td.task_id, td.depends_on
       FROM task_deps td
       JOIN concepts c ON c.id = td.task_id
       WHERE c.status <> 'draft'
       ORDER BY td.depends_on`,
    ),
  ]);

  const rawDepsByTask = new Map<string, string[]>();
  for (const dep of nonDraftDepRows) {
    let list = rawDepsByTask.get(dep.task_id);
    if (!list) {
      list = [];
      rawDepsByTask.set(dep.task_id, list);
    }
    list.push(dep.depends_on);
  }

  const fallbackTasks = fbList.filter(
    (fb): fb is HistoricalConcept & { state: ConceptState & { task: TaskState } } =>
      fb.state.task !== undefined,
  );

  // Pre-compute all ACL-hidden tasks (including D3 task-project inheritance on the exposed
  // state) before building records so parent/blocks references to D3-hidden tasks are stripped.
  const hiddenAclTaskIds = new Set<string>();
  if (acl !== null) {
    for (const row of nonDraftRows) {
      if (!canReadTask(acl, row.concept_id, row.project_id)) {
        hiddenAclTaskIds.add(row.concept_id);
      }
    }
    for (const fb of fallbackTasks) {
      if (!canReadTask(acl, fb.id, fb.state.task.project)) {
        hiddenAclTaskIds.add(fb.id);
      }
    }
  }

  const isHiddenDraft = (id: string): boolean =>
    ctx.isHiddenTargetRef(id) || hiddenCurrent.has(id) || hiddenAclTaskIds.has(id);

  const visibleFallbackTasks =
    acl !== null ? fallbackTasks.filter((fb) => !hiddenAclTaskIds.has(fb.id)) : fallbackTasks;

  // Leases are operational (not stored in revisions); check live lease only when the
  // last published revision itself was claimed.
  const claimedFallbackIds = visibleFallbackTasks
    .filter((fb) => fb.state.task.state === "claimed")
    .map((fb) => fb.id);
  const fallbackLeaseById = new Map<
    string,
    Pick<TaskRow, "concept_id" | "state" | "lease_owner" | "lease_until">
  >();
  if (claimedFallbackIds.length > 0) {
    const placeholders = claimedFallbackIds.map(() => "?").join(", ");
    const leaseRows = await db.all<
      Pick<TaskRow, "concept_id" | "state" | "lease_owner" | "lease_until">
    >(
      `SELECT concept_id, state, lease_owner, lease_until
       FROM tasks
       WHERE concept_id IN (${placeholders})`,
      claimedFallbackIds,
    );
    for (const row of leaseRows) {
      fallbackLeaseById.set(row.concept_id, row);
    }
  }

  const tasks: PublicTaskRecord[] = [];

  for (const row of nonDraftRows) {
    if (hiddenAclTaskIds.has(row.concept_id)) continue;
    const live = leaseLive(row, now);
    const effectiveState: TaskStateName = row.state === "claimed" && !live ? "open" : row.state;
    const record: PublicTaskRecord = {
      id: row.concept_id,
      body: ctx.redactMarkdown(row.body, row.concept_id),
      updated_at: row.updated_at,
      kind: row.kind,
      created_by: row.created_by,
      priority: row.priority,
      sort_order: row.sort_order ?? null,
      tags: (JSON.parse(row.tags) as string[]).map((tag) => ctx.redactText(tag)),
      effectiveState,
      depends_on: rawDepsByTask.get(row.concept_id) ?? [],
      ready: true,
    };
    if (row.title !== null) record.title = ctx.redactText(row.title);
    if (row.assignee !== null) record.assignee = row.assignee;
    if (row.project_id !== null && !isHiddenDraft(row.project_id)) record.project = row.project_id;
    if (row.parent_id !== null && !isHiddenDraft(row.parent_id)) record.parent = row.parent_id;
    if (row.blocks !== null && !isHiddenDraft(row.blocks)) record.blocks = row.blocks;
    if (row.start_date !== null) record.start_date = row.start_date;
    if (row.due_at !== null) {
      record.due = row.due_at;
      const dueDate = extractCalendarDate(row.due_at);
      if (dueDate !== undefined) record.due_date = dueDate;
    }
    if (live && row.lease_owner !== null) record.leaseOwner = row.lease_owner;
    if (live && row.lease_until !== null) record.leaseUntil = row.lease_until;
    if (row.result !== null) record.result = ctx.redactMarkdown(row.result, row.concept_id);
    tasks.push(record);
  }

  for (const fb of visibleFallbackTasks) {
    const task = fb.state.task;
    let effectiveState: TaskStateName = task.state;
    let leaseOwner: string | undefined;
    let leaseUntil: string | undefined;
    if (task.state === "claimed") {
      const leaseRow = fallbackLeaseById.get(fb.id);
      if (
        leaseRow &&
        leaseLive(leaseRow, now) &&
        leaseRow.lease_owner !== null &&
        leaseRow.lease_until !== null
      ) {
        leaseOwner = leaseRow.lease_owner;
        leaseUntil = leaseRow.lease_until;
      } else {
        effectiveState = "open";
      }
    }
    const record: PublicTaskRecord = {
      id: fb.id,
      body: ctx.redactMarkdown(fb.state.body, fb.id),
      updated_at: fb.at,
      kind: task.kind,
      created_by: task.created_by,
      priority: task.priority,
      sort_order: task.sort_order ?? null,
      tags: fb.state.tags.map((tag) => ctx.redactText(tag)),
      effectiveState,
      depends_on: uniqueInOrder(task.depends_on).sort(),
      ready: true,
    };
    if (fb.state.title !== undefined) record.title = ctx.redactText(fb.state.title);
    if (task.assignee !== undefined) record.assignee = task.assignee;
    if (task.project !== undefined && !isHiddenDraft(task.project)) record.project = task.project;
    if (task.parent !== undefined && !isHiddenDraft(task.parent)) record.parent = task.parent;
    if (task.blocks !== undefined && !isHiddenDraft(task.blocks)) record.blocks = task.blocks;
    if (task.start_date !== undefined) record.start_date = task.start_date;
    if (task.due !== undefined) record.due = task.due;
    const fbDueDate = task.due_date ?? extractCalendarDate(task.due);
    if (fbDueDate !== undefined) record.due_date = fbDueDate;
    if (leaseOwner !== undefined) record.leaseOwner = leaseOwner;
    if (leaseUntil !== undefined) record.leaseUntil = leaseUntil;
    if (task.result !== undefined) record.result = ctx.redactMarkdown(task.result, fb.id);
    tasks.push(record);
  }

  const stateById = new Map<string, TaskStateName>();
  const childStatesByParent = new Map<string, TaskStateName[]>();
  for (const t of tasks) {
    stateById.set(t.id, t.effectiveState);
    if (t.parent !== undefined) {
      let children = childStatesByParent.get(t.parent);
      if (!children) {
        children = [];
        childStatesByParent.set(t.parent, children);
      }
      children.push(t.effectiveState);
    }
  }

  for (const t of tasks) {
    t.depends_on = t.depends_on.filter((dep) => stateById.has(dep));
    // For anonymous public-read callers, `ready` is computed over visible `depends_on`
    // (anonymous callers cannot claim tasks, so deriving `ready` from visible deps avoids
    // leaking the existence or unfinished state of hidden draft or ACL-restricted deps).
    t.ready = t.depends_on.every((dep) => {
      const state = stateById.get(dep);
      return state === undefined || isFinished(state);
    });
  }

  return { tasks, stateById, childStatesByParent, isHiddenDraft };
}

async function currentPublicTaskFields(
  db: Storage,
  id: string,
  task: TaskState,
  now: string,
  ctx: RedactionContext,
  taskIndex: PublicTaskIndex,
): Promise<TaskFields> {
  const dependsOn = uniqueInOrder(task.depends_on)
    .filter((dep) => taskIndex.stateById.has(dep))
    .sort();
  const ready = dependsOn.every((dep) => {
    const state = taskIndex.stateById.get(dep);
    return state === undefined || isFinished(state);
  });
  const fields: TaskFields = {
    kind: task.kind,
    state: task.state,
    created_by: task.created_by,
    depends_on: dependsOn,
    priority: task.priority,
    refs: ctx.sanitizeTaskRefs(task.refs, id),
    ready,
  };
  if (task.assignee !== undefined) fields.assignee = task.assignee;
  if (task.project !== undefined && !taskIndex.isHiddenDraft(task.project)) {
    fields.project = task.project;
  }
  if (task.parent !== undefined && !taskIndex.isHiddenDraft(task.parent)) {
    fields.parent = task.parent;
  }
  if (task.blocks !== undefined && !taskIndex.isHiddenDraft(task.blocks)) {
    fields.blocks = task.blocks;
  }
  if (task.sort_order !== undefined) fields.sort_order = task.sort_order;
  if (task.start_date !== undefined) fields.start_date = task.start_date;
  if (task.due !== undefined) fields.due = task.due;
  if (task.due_date !== undefined) {
    fields.due_date = task.due_date;
  } else if (task.due !== undefined) {
    const dueDate = extractCalendarDate(task.due);
    if (dueDate !== undefined) fields.due_date = dueDate;
  }
  if (task.remind_at !== undefined) fields.remind_at = task.remind_at;
  if (task.recur !== undefined) fields.recur = task.recur;
  if (task.result !== undefined) fields.result = ctx.redactMarkdown(task.result, id);

  if (task.state === "claimed") {
    const row = await loadTaskRow(db, id);
    if (row && leaseLive(row, now) && row.lease_owner !== null && row.lease_until !== null) {
      fields.lease_owner = row.lease_owner;
      fields.lease_until = row.lease_until;
    } else {
      fields.state = "open";
    }
  }

  const childStates = taskIndex.childStatesByParent.get(id);
  if (childStates) {
    const rollup = computeTaskRollup(childStates);
    if (rollup) fields.children = rollup;
  }
  return fields;
}

function historicalPublicTaskFields(
  id: string,
  task: TaskState,
  allConcepts: readonly HistoricalConcept[],
  ctx: RedactionContext,
): TaskFields {
  const byId = new Map(allConcepts.map((c) => [c.id, c]));
  const publicDeps: string[] = [];
  let ready = true;
  for (const dep of uniqueInOrder(task.depends_on).sort()) {
    if (ctx.draftOnlyIds.has(dep)) continue;
    const past = byId.get(dep);
    if (!past) continue;
    publicDeps.push(dep);
    const state = past.state.task?.state;
    if (state !== undefined && !isFinished(state)) ready = false;
  }
  const fields: TaskFields = {
    kind: task.kind,
    state: task.state,
    created_by: task.created_by,
    depends_on: publicDeps,
    priority: task.priority,
    refs: ctx.sanitizeTaskRefs(task.refs, id),
    ready,
  };
  if (task.assignee !== undefined) fields.assignee = task.assignee;
  if (task.project !== undefined && byId.has(task.project)) {
    fields.project = task.project;
  }
  if (task.parent !== undefined && byId.has(task.parent)) {
    fields.parent = task.parent;
  }
  if (task.blocks !== undefined && byId.has(task.blocks)) {
    fields.blocks = task.blocks;
  }
  if (task.sort_order !== undefined) fields.sort_order = task.sort_order;
  if (task.start_date !== undefined) fields.start_date = task.start_date;
  if (task.due !== undefined) fields.due = task.due;
  if (task.due_date !== undefined) {
    fields.due_date = task.due_date;
  } else if (task.due !== undefined) {
    const dueDate = extractCalendarDate(task.due);
    if (dueDate !== undefined) fields.due_date = dueDate;
  }
  if (task.remind_at !== undefined) fields.remind_at = task.remind_at;
  if (task.recur !== undefined) fields.recur = task.recur;
  if (task.result !== undefined) fields.result = ctx.redactMarkdown(task.result, id);

  const childStates: TaskStateName[] = [];
  for (const c of allConcepts) {
    if (c.state.task?.parent === id) childStates.push(c.state.task.state);
  }
  const rollup = computeTaskRollup(childStates);
  if (rollup) fields.children = rollup;
  return fields;
}

/**
 * Redacted read-only views for anonymous callers in `public-read` mode.
 *
 * Enforces:
 * - Zero draft exposure (draft-only concepts behave as missing/NOT_FOUND; concepts
 *   with a pending draft revision fall back to their latest non-draft revision;
 *   draft links/references/refs in published concepts and tasks are redacted).
 * - Zero scratchpad exposure.
 * - Zero inbox/comment chatter exposure (`task.commented` and private events dropped).
 * - Zero token / token-hash exposure; actors redacted to `{ id, name }`.
 * - Draft-only changes and events dropped; mixed changes never expose raw batch messages.
 */
interface PublicKeyConceptRow {
  id: string;
  type: string;
  title: string | null;
  status: ConceptStatus;
  author: string | null;
  tags: string;
  extra: string;
  updated_at: string;
  salience: number | null;
  reads: number | null;
  last_read_at: string | null;
  inbound_links?: number | string | null;
  outbound_links?: number | string | null;
}

function parsePublicTagsJson(raw: string | null | undefined): string[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parsePublicExtraJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export class PublicReadService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #changes: ChangeService;
  readonly #search: SearchService;
  readonly #graph: GraphService;
  readonly #rankingWeights?: PartialRankingWeights;

  constructor(options: {
    storage: Storage;
    clock: Clock;
    changes: ChangeService;
    search: SearchService;
    graph: GraphService;
    rankingWeights?: PartialRankingWeights;
  }) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#changes = options.changes;
    this.#search = options.search;
    this.#graph = options.graph;
    if (options.rankingWeights !== undefined) {
      this.#rankingWeights = options.rankingWeights;
    }
  }

  async #computePublicKeyConcepts(
    db: Storage,
    now: string,
    acl: AclView | null,
    ctx: RedactionContext,
    visibility: AclVisibility | undefined,
    fallbacks: readonly HistoricalConcept[],
  ): Promise<OrientKeyConcept[]> {
    const draftInboundClause =
      " AND EXISTS (SELECT 1 FROM concepts lsrc WHERE lsrc.id = l.src AND lsrc.status <> 'draft')";
    const draftOutboundClause =
      " AND NOT EXISTS (SELECT 1 FROM concepts ldst WHERE ldst.id = l.dst AND ldst.status = 'draft')";
    const useSqlAcl = acl === null || acl.rules.length <= ACL_SQL_MAX_RULES;

    let rows: PublicKeyConceptRow[];
    let jsLinkCounts: Map<string, number> | undefined;

    if (acl === null) {
      rows = await db.all<PublicKeyConceptRow>(
        `SELECT c.id, c.type, c.title, c.status, c.author, c.tags, c.extra, c.updated_at,
                s.salience, s.reads, s.last_read_at,
                (SELECT COUNT(*) FROM links l WHERE l.dst = c.id AND l.src <> c.id${draftInboundClause}) AS inbound_links,
                (SELECT COUNT(*) FROM links l WHERE l.src = c.id AND l.dst <> c.id${draftOutboundClause}) AS outbound_links
         FROM concepts c
         LEFT JOIN concept_stats s ON s.concept_id = c.id
         WHERE c.status = 'published' AND c.type NOT IN ('Task', 'Project')`,
      );
    } else if (useSqlAcl) {
      const conceptAclSql = aclReadableConceptSql(acl, "c.id");
      const srcAclSql = aclReadableConceptSql(acl, "l.src");
      const dstAclSql = aclReadableConceptSql(acl, "l.dst");
      const params: SqlValue[] = [
        ...srcAclSql.params,
        ...dstAclSql.params,
        ...conceptAclSql.params,
      ];
      rows = await db.all<PublicKeyConceptRow>(
        `SELECT c.id, c.type, c.title, c.status, c.author, c.tags, c.extra, c.updated_at,
                s.salience, s.reads, s.last_read_at,
                (SELECT COUNT(*) FROM links l WHERE l.dst = c.id AND l.src <> c.id${draftInboundClause} AND (${srcAclSql.sql})) AS inbound_links,
                (SELECT COUNT(*) FROM links l WHERE l.src = c.id AND l.dst <> c.id${draftOutboundClause} AND (${dstAclSql.sql})) AS outbound_links
         FROM concepts c
         LEFT JOIN concept_stats s ON s.concept_id = c.id
         WHERE c.status = 'published' AND c.type NOT IN ('Task', 'Project')
           AND (${conceptAclSql.sql})`,
        params,
      );
    } else {
      const [rawRows, linkRows] = await Promise.all([
        db.all<PublicKeyConceptRow>(
          `SELECT c.id, c.type, c.title, c.status, c.author, c.tags, c.extra, c.updated_at,
                  s.salience, s.reads, s.last_read_at
           FROM concepts c
           LEFT JOIN concept_stats s ON s.concept_id = c.id
           WHERE c.status = 'published' AND c.type NOT IN ('Task', 'Project')`,
        ),
        db.all<{ src: string; dst: string }>(
          `SELECT l.src, l.dst FROM links l
           WHERE l.src <> l.dst${draftInboundClause}${draftOutboundClause}`,
        ),
      ]);
      rows = rawRows;
      jsLinkCounts = new Map<string, number>();
      const visibleIds = new Set<string>();
      for (const row of rows) {
        if (!visibility || visibility.canReadId(row.id)) {
          visibleIds.add(row.id);
        }
      }
      for (const link of linkRows) {
        if (visibleIds.has(link.dst) && (!visibility || visibility.canReadId(link.src))) {
          jsLinkCounts.set(link.dst, (jsLinkCounts.get(link.dst) ?? 0) + 1);
        }
        if (visibleIds.has(link.src) && (!visibility || visibility.canReadId(link.dst))) {
          jsLinkCounts.set(link.src, (jsLinkCounts.get(link.src) ?? 0) + 1);
        }
      }
    }

    const scored: { item: OrientKeyConcept; signalScore: number }[] = [];
    for (const row of rows) {
      if (visibility && !visibility.canReadId(row.id)) continue;
      const linkCount =
        jsLinkCounts !== undefined
          ? (jsLinkCounts.get(row.id) ?? 0)
          : Number(row.inbound_links ?? 0) + Number(row.outbound_links ?? 0);
      const evaluation = evaluateConceptRanking(
        {
          type: row.type,
          status: row.status,
          author: row.author,
          tags: parsePublicTagsJson(row.tags),
          extra: parsePublicExtraJson(row.extra),
          updatedAt: row.updated_at,
          salience: row.salience,
          reads: row.reads,
          lastReadAt: row.last_read_at,
          linkCount,
          now,
        },
        this.#rankingWeights,
      );
      const item: OrientKeyConcept = {
        id: row.id,
        type: row.type,
        updated_at: row.updated_at,
        score: Math.round(evaluation.signalScore * 1e6) / 1e6,
        stale: evaluation.stale,
        needs_confirmation: evaluation.needs_confirmation,
      };
      if (row.title !== null) item.title = ctx.redactText(row.title);
      if (evaluation.verified_at !== undefined) item.verified_at = evaluation.verified_at;
      scored.push({ item, signalScore: evaluation.signalScore });
    }

    // Readable published fallback revisions (live revision is a draft) use neutral stats
    // and linkCount = 0 so private draft stats/links/extra never leak or shift public order.
    for (const fb of fallbacks) {
      if (fb.state.status !== "published") continue;
      if (fb.state.type === "Task" || fb.state.type === "Project") continue;
      if (acl !== null && !canReadConceptState(acl, fb.id, fb.state)) continue;
      const evaluation = evaluateConceptRanking(
        {
          type: fb.state.type,
          status: fb.state.status,
          author: fb.author,
          tags: fb.state.tags,
          extra: fb.state.extra,
          updatedAt: fb.at,
          salience: DEFAULT_RANK_SALIENCE,
          reads: 0,
          linkCount: 0,
          lastReadAt: null,
          now,
        },
        this.#rankingWeights,
      );
      const item: OrientKeyConcept = {
        id: fb.id,
        type: fb.state.type,
        updated_at: fb.at,
        score: Math.round(evaluation.signalScore * 1e6) / 1e6,
        stale: evaluation.stale,
        needs_confirmation: evaluation.needs_confirmation,
      };
      if (fb.state.title !== undefined) item.title = ctx.redactText(fb.state.title);
      if (evaluation.verified_at !== undefined) item.verified_at = evaluation.verified_at;
      scored.push({ item, signalScore: evaluation.signalScore });
    }

    scored.sort((a, b) => {
      if (b.signalScore !== a.signalScore) return b.signalScore - a.signalScore;
      if (b.item.updated_at !== a.item.updated_at) {
        return a.item.updated_at < b.item.updated_at ? 1 : -1;
      }
      return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
    });

    return scored.slice(0, ORIENT_KEY_CONCEPTS_LIMIT).map((entry) => entry.item);
  }

  async orient(options: { includeTypes?: boolean } = {}): Promise<OrientResult> {
    const db = this.#storage;
    const now = this.#clock.now();
    const acl = await loadAnonymousAcl(db);
    const ctx = await loadRedactionContext(db, acl);
    const includeTypes = options.includeTypes === true;
    const counts = new Map<string, number>();

    if (acl === null) {
      const slashPos = stringPosition(db.dialect, "id", "'/'");
      const sectionRows = await db.all<{ path: string; concepts: number }>(
        `SELECT substr(id, 1, ${slashPos} - 1) AS path, COUNT(*) AS concepts
         FROM concepts
         WHERE ${slashPos} > 0 AND status = 'published'
         GROUP BY path ORDER BY path`,
      );
      for (const row of sectionRows) {
        counts.set(row.path, row.concepts);
      }
      const fallbacks = await fallbackPublicConcepts(db);
      for (const fb of fallbacks) {
        if (fb.state.status !== "published") continue;
        const folder = folderOf(fb.id);
        if (folder !== "") {
          counts.set(folder, (counts.get(folder) ?? 0) + 1);
        }
      }
      const sections = [...counts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([path, concepts]) => ({ path, concepts }));

      let conceptTypes: string[] | undefined;
      if (includeTypes) {
        const typeSet = new Set<string>();
        const distinctTypes = await db.all<{ type: string }>(
          "SELECT DISTINCT type FROM concepts WHERE status = 'published'",
        );
        for (const row of distinctTypes) {
          if (row.type !== "") typeSet.add(row.type);
        }
        for (const fb of fallbacks) {
          if (fb.state.status !== "published") continue;
          if (fb.state.type !== "") typeSet.add(fb.state.type);
        }
        conceptTypes = [...typeSet].sort(
          (a, b) =>
            a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0),
        );
      }

      const [changes, key_concepts] = await Promise.all([
        db.all<{
          id: number;
          at: string;
          actor: string | null;
          message: string | null;
          has_hidden: number;
        }>(
          `SELECT ch.id, ch.at, ch.actor, ch.message,
                  CASE WHEN ${hasHiddenRevisionSql(db.dialect, "ch")} THEN 1 ELSE 0 END AS has_hidden
           FROM changes ch
           WHERE ${publicChangeExistsSql(db.dialect, "ch")}
           ORDER BY ch.id DESC LIMIT ?`,
          [RECENT_CHANGES],
        ),
        this.#computePublicKeyConcepts(db, now, null, ctx, undefined, fallbacks),
      ]);
      const recent_changes: OrientResult["recent_changes"] = [];
      for (const change of changes) {
        let title: string;
        if (change.has_hidden === 1 || change.message === null || change.message === "") {
          title = await summarizePublicChange(db, change.id, ctx);
        } else {
          title = ctx.redactMarkdown(change.message, "");
        }
        recent_changes.push({
          id: formatChangeId(change.id),
          title,
          at: change.at,
          author: change.actor ?? "system",
        });
      }

      const result: OrientResult = {
        actor: "anonymous",
        sections,
        my_open_tasks: [],
        waiting_on: [],
        inbox_cursor: 0,
        recent_changes,
        key_concepts,
      };
      if (includeTypes) {
        result.concept_types = conceptTypes ?? [];
        result.archived_sections = [];
      }
      return result;
    }

    const visibility = await loadCurrentAclVisibility(db, acl);
    const canReadPublicConcept = createPublicConceptAclChecker(db, acl, visibility);
    const [publishedRows, fallbacks] = await Promise.all([
      db.all<{ id: string }>(
        `SELECT id FROM concepts WHERE ${stringPosition(db.dialect, "id", "'/'")} > 0 AND status = 'published'`,
      ),
      fallbackPublicConcepts(db),
    ]);
    for (const row of publishedRows) {
      if (!visibility.canReadId(row.id)) continue;
      const folder = folderOf(row.id);
      if (folder !== "") {
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      }
    }
    for (const fb of fallbacks) {
      if (fb.state.status !== "published") continue;
      if (!canReadConceptState(acl, fb.id, fb.state)) continue;
      const folder = folderOf(fb.id);
      if (folder !== "") {
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      }
    }
    const sections = [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([path, concepts]) => ({ path, concepts }));

    let conceptTypes: string[] | undefined;
    if (includeTypes) {
      const typeSet = new Set<string>();
      const allPublishedTypes = await db.all<{ id: string; type: string }>(
        "SELECT id, type FROM concepts WHERE status = 'published'",
      );
      for (const row of allPublishedTypes) {
        if (!visibility.canReadId(row.id)) continue;
        if (row.type !== "") typeSet.add(row.type);
      }
      for (const fb of fallbacks) {
        if (fb.state.status !== "published") continue;
        if (!canReadConceptState(acl, fb.id, fb.state)) continue;
        if (fb.state.type !== "") typeSet.add(fb.state.type);
      }
      conceptTypes = [...typeSet].sort(
        (a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0),
      );
    }

    const key_concepts = await this.#computePublicKeyConcepts(
      db,
      now,
      acl,
      ctx,
      visibility,
      fallbacks,
    );

    const batchSize = Math.max(RECENT_CHANGES * 2, 50);
    let cursorId: number | undefined;
    const recent_changes: OrientResult["recent_changes"] = [];
    while (recent_changes.length < RECENT_CHANGES) {
      const clauses = [publicChangeExistsSql(db.dialect, "ch")];
      const params: number[] = [];
      if (cursorId !== undefined) {
        clauses.push("ch.id < ?");
        params.push(cursorId);
      }
      params.push(batchSize);
      const batch = await db.all<{
        id: number;
        at: string;
        actor: string | null;
        message: string | null;
      }>(
        `SELECT ch.id, ch.at, ch.actor, ch.message
         FROM changes ch
         WHERE ${clauses.join(" AND ")}
         ORDER BY ch.id DESC LIMIT ?`,
        params,
      );
      if (batch.length === 0) break;
      const classified = await classifyPublicChangesForAcl(
        db,
        batch.map((r) => r.id),
        acl,
        ctx,
        visibility,
        canReadPublicConcept,
      );
      for (const change of batch) {
        const info = classified.get(change.id);
        if (!info?.visible) continue;
        const title =
          info.hasHidden || change.message === null || change.message === ""
            ? info.summary
            : ctx.redactMarkdown(change.message, "");
        recent_changes.push({
          id: formatChangeId(change.id),
          title,
          at: change.at,
          author: change.actor ?? "system",
        });
        if (recent_changes.length >= RECENT_CHANGES) break;
      }
      if (batch.length < batchSize) break;
      const last = batch[batch.length - 1];
      if (!last) break;
      cursorId = last.id;
    }

    const result: OrientResult = {
      actor: "anonymous",
      sections,
      my_open_tasks: [],
      waiting_on: [],
      inbox_cursor: 0,
      recent_changes,
      key_concepts,
    };
    if (includeTypes) {
      result.concept_types = conceptTypes ?? [];
      result.archived_sections = [];
    }
    return result;
  }

  async search(input: SearchInput): Promise<SearchResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    return this.#search.search(
      { ...input, include_drafts: false },
      {
        excludeDrafts: true,
        acl,
        sanitizeDoc: (id: string, doc: SearchDocSnapshot): SearchDocSnapshot => {
          const clean: SearchDocSnapshot = {
            type: doc.type,
            tags: doc.tags.map((t) => ctx.redactText(t)),
            body: ctx.redactMarkdown(doc.body, id),
          };
          if (doc.title !== undefined) clean.title = ctx.redactText(doc.title);
          if (doc.description !== undefined) clean.description = ctx.redactText(doc.description);
          return clean;
        },
      },
    );
  }

  async searchPaginated(input: PaginatedSearchInput): Promise<PaginatedSearchOutput> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    return this.#search.searchPaginated(
      { ...input, include_drafts: false },
      {
        excludeDrafts: true,
        acl,
        sanitizeDoc: (id: string, doc: SearchDocSnapshot): SearchDocSnapshot => {
          const clean: SearchDocSnapshot = {
            type: doc.type,
            tags: doc.tags.map((t) => ctx.redactText(t)),
            body: ctx.redactMarkdown(doc.body, id),
          };
          if (doc.title !== undefined) clean.title = ctx.redactText(doc.title);
          if (doc.description !== undefined) clean.description = ctx.redactText(doc.description);
          return clean;
        },
      },
    );
  }

  async read(input: ReadInput): Promise<ReadResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    return this.#readWithAcl(input, acl);
  }

  async #readWithAcl(input: ReadInput, acl: AclView | null): Promise<ReadResult> {
    const db = this.#storage;
    const now = this.#clock.now();
    const ctx = await loadRedactionContext(db, acl);
    const ids = uniqueInOrder(input.ids);
    const concepts: Concept[] = [];
    const missing: string[] = [];

    if (input.as_of !== undefined) {
      const changeId = await resolveAsOf(db, input.as_of);
      let snapshot: HistoricalConcept[] | undefined;
      let asOfDraftCtx: DraftResolutionContext | undefined;
      const allAt = async () => {
        if (snapshot === undefined) {
          const raw = await publicConceptsAt(db, changeId);
          snapshot = acl ? raw.filter((c) => canReadConceptState(acl, c.id, c.state)) : raw;
        }
        return snapshot;
      };
      const getAsOfDraftCtx = async (): Promise<DraftResolutionContext> => {
        if (asOfDraftCtx !== undefined) return asOfDraftCtx;
        const [all, draftRows] = await Promise.all([
          allAt(),
          db.all<{ concept_id: string }>(
            `SELECT DISTINCT concept_id FROM concept_revisions
             WHERE change_id <= ?
               AND snapshot IS NOT NULL
               AND ${snapshotStatus(db.dialect, "snapshot")} = 'draft'`,
            [changeId],
          ),
        ]);
        const visibleAtChange = new Set(all.map((c) => c.id));
        const draftAtChangeIds = new Set(draftRows.map((r) => r.concept_id));
        asOfDraftCtx = {
          isDraft: (targetId) =>
            ctx.isHiddenTargetRef(targetId) ||
            (draftAtChangeIds.has(targetId) && !visibleAtChange.has(targetId)),
          isPublic: (targetId) => visibleAtChange.has(targetId),
        };
        return asOfDraftCtx;
      };
      const backlinks = input.with_backlinks
        ? collectBacklinks(await allAt(), await getAsOfDraftCtx())
        : undefined;
      for (const id of ids) {
        if (acl && !acl.canRead(id)) {
          missing.push(id);
          continue;
        }
        const found = await publicConceptAt(db, id, changeId);
        if (!found || (acl && !canReadConceptState(acl, id, found.state))) {
          missing.push(id);
          continue;
        }
        const rawBodyLinks = extractLinksWithUrls(found.state.body, id);
        let publicLinks: string[];
        if (rawBodyLinks.length === 0) {
          publicLinks = [];
        } else {
          const draftCtxAtChange = await getAsOfDraftCtx();
          publicLinks = uniqueInOrder(
            rawBodyLinks
              .filter((l) => !resolvesToDraft(l.url, id, draftCtxAtChange))
              .map((l) => l.dst),
          );
        }
        const concept = conceptFromState(
          id,
          ctx.sanitizeState(id, found.state),
          { author: found.author, version: found.version, updated_at: found.at },
          publicLinks,
        );
        if (found.state.task) {
          concept.task = historicalPublicTaskFields(id, found.state.task, await allAt(), ctx);
        }
        if (backlinks) {
          concept.backlinks = [...(backlinks.get(id) ?? [])]
            .filter((src) => !ctx.isHiddenTargetRef(src))
            .sort();
        }
        concepts.push(concept);
      }
      return { concepts, missing };
    }

    const visibility = acl ? await loadCurrentAclVisibility(db, acl) : null;
    let rawFallbacksCache: HistoricalConcept[] | undefined;
    let visibleFallbacksCache: HistoricalConcept[] | undefined;
    let hiddenCurrentDraftIdsCache: Set<string> | undefined;
    let currentDraftCtxCache: DraftResolutionContext | undefined;
    let taskIndexCache: PublicTaskIndex | undefined;
    let fallbackBacklinks: Map<string, Set<string>> | undefined;
    const getRawFallbacks = async () => {
      rawFallbacksCache ??= await fallbackPublicConcepts(db);
      return rawFallbacksCache;
    };
    const getVisibleFallbacks = async () => {
      if (visibleFallbacksCache === undefined) {
        const raw = await getRawFallbacks();
        visibleFallbacksCache = acl
          ? raw.filter((fb) => canReadConceptState(acl, fb.id, fb.state))
          : raw;
      }
      return visibleFallbacksCache;
    };
    const getHiddenCurrentDraftIds = async () => {
      hiddenCurrentDraftIdsCache ??= await loadHiddenCurrentDraftIds(db, await getRawFallbacks());
      return hiddenCurrentDraftIdsCache;
    };
    const getCurrentDraftCtx = async (): Promise<DraftResolutionContext> => {
      if (currentDraftCtxCache !== undefined) return currentDraftCtxCache;
      const hiddenCurrent = await getHiddenCurrentDraftIds();
      currentDraftCtxCache = {
        isDraft: (targetId) => ctx.isHiddenTargetRef(targetId) || hiddenCurrent.has(targetId),
        isPublic: (targetId) => ctx.publicConceptIds.has(targetId) && !hiddenCurrent.has(targetId),
      };
      return currentDraftCtxCache;
    };
    const getTaskIndex = async () => {
      taskIndexCache ??= await loadPublicTaskIndex(
        db,
        now,
        ctx,
        await getRawFallbacks(),
        await getHiddenCurrentDraftIds(),
      );
      return taskIndexCache;
    };
    const getFallbackBacklinks = async () => {
      fallbackBacklinks ??= collectBacklinks(
        await getVisibleFallbacks(),
        await getCurrentDraftCtx(),
      );
      return fallbackBacklinks;
    };

    const computeBacklinks = async (targetId: string): Promise<string[]> => {
      const currentDraftCtx = await getCurrentDraftCtx();
      const rows = await db.all<{ src: string; body: string; weight: number }>(
        `SELECT l.src, c.body, MAX(COALESCE(l.weight, ?)) AS weight
         FROM links l
         JOIN concepts c ON c.id = l.src
         WHERE l.dst = ? AND c.status <> 'draft'
         GROUP BY l.src, c.body
         ORDER BY weight DESC, l.src ASC`,
        [DEFAULT_LINK_WEIGHT, targetId],
      );
      const targetLooksLikeDraftRoute = resolvesToDraft(`/${targetId}`, targetId, currentDraftCtx);
      const weightBySrc = new Map<string, number>();
      for (const r of rows) {
        if (visibility && !visibility.canReadId(r.src)) continue;
        if (targetLooksLikeDraftRoute) {
          const publicDsts = extractPublicLinks(r.body, r.src, currentDraftCtx).map((l) => l.dst);
          if (!publicDsts.includes(targetId)) continue;
        }
        weightBySrc.set(r.src, r.weight);
      }
      const hiddenCurrent = await getHiddenCurrentDraftIds();
      const fallbackSrcs: string[] = [];
      for (const src of (await getFallbackBacklinks()).get(targetId) ?? []) {
        if (ctx.isHiddenTargetRef(src) || hiddenCurrent.has(src) || weightBySrc.has(src)) continue;
        fallbackSrcs.push(src);
      }
      if (fallbackSrcs.length > 0) {
        const placeholders = fallbackSrcs.map(() => "?").join(", ");
        const fallbackBySrc = new Map((await getVisibleFallbacks()).map((fb) => [fb.id, fb]));
        const [liveWeights, metaWeights, changeMetaRows, draftStartEntries] = await Promise.all([
          db.all<{ src: string; weight: number }>(
            `SELECT src, MAX(COALESCE(weight, ?)) AS weight
             FROM links
             WHERE dst = ? AND src IN (${placeholders})
             GROUP BY src`,
            [DEFAULT_LINK_WEIGHT, targetId, ...fallbackSrcs],
          ),
          db.all<{ src: string; weight: number }>(
            `SELECT src, weight
             FROM link_meta
             WHERE dst = ? AND src IN (${placeholders})`,
            [targetId, ...fallbackSrcs],
          ),
          db.all<{ src: string; change_id: number; before_weight: number | null }>(
            `SELECT src, change_id, before_weight
             FROM change_meta
             WHERE kind = 'link' AND dst = ? AND src IN (${placeholders})
             ORDER BY change_id ASC, id ASC`,
            [targetId, ...fallbackSrcs],
          ),
          Promise.all(
            fallbackSrcs.map(async (src): Promise<readonly [string, number | undefined]> => {
              const fb = fallbackBySrc.get(src);
              if (!fb) return [src, undefined];
              // First revision after the published fallback is when the source entered draft state;
              // link metadata changes before that change occurred while the concept was still published.
              const nextRev = await db.get<{ change_id: number }>(
                "SELECT change_id FROM concept_revisions WHERE concept_id = ? AND version = ?",
                [src, fb.version + 1],
              );
              return [src, nextRev?.change_id ?? fb.change_id + 1];
            }),
          ),
        ]);
        const liveBySrc = new Map(liveWeights.map((r) => [r.src, r.weight]));
        const metaBySrc = new Map(metaWeights.map((r) => [r.src, r.weight]));
        const draftStartChangeBySrc = new Map(draftStartEntries);
        // Reconstruct each fallback source's link weight before any draft-time link metadata edits:
        // the earliest link change_meta row at or after entering draft state holds the pre-draft weight.
        const historicalWeightBySrc = new Map<string, number>();
        for (const r of changeMetaRows) {
          if (historicalWeightBySrc.has(r.src)) continue;
          const draftStartChangeId = draftStartChangeBySrc.get(r.src);
          if (draftStartChangeId !== undefined && r.change_id >= draftStartChangeId) {
            historicalWeightBySrc.set(r.src, r.before_weight ?? DEFAULT_LINK_WEIGHT);
          }
        }
        for (const src of fallbackSrcs) {
          weightBySrc.set(
            src,
            historicalWeightBySrc.get(src) ??
              metaBySrc.get(src) ??
              liveBySrc.get(src) ??
              DEFAULT_LINK_WEIGHT,
          );
        }
      }
      return [...weightBySrc.keys()]
        .filter((src) => !ctx.isHiddenTargetRef(src) && !hiddenCurrent.has(src))
        .sort((a, b) => {
          const wa = weightBySrc.get(a) ?? DEFAULT_LINK_WEIGHT;
          const wb = weightBySrc.get(b) ?? DEFAULT_LINK_WEIGHT;
          if (wb !== wa) return wb - wa;
          return a.localeCompare(b);
        });
    };

    for (const id of ids) {
      if (acl && !acl.canRead(id)) {
        missing.push(id);
        continue;
      }
      const row = await db.get<ConceptRow>("SELECT * FROM concepts WHERE id = ?", [id]);
      if (!row) {
        missing.push(id);
        continue;
      }
      let state: ConceptState;
      let meta: { author: string | null; version: number; updated_at: string };
      let publicLinks: string[];
      if (row.status === "draft") {
        const fb = await publicConceptAt(db, id);
        if (!fb || (acl && !canReadConceptState(acl, id, fb.state))) {
          missing.push(id);
          continue;
        }
        state = fb.state;
        meta = { author: fb.author, version: fb.version, updated_at: fb.at };
        const currentDraftCtx = await getCurrentDraftCtx();
        publicLinks = uniqueInOrder(
          extractPublicLinks(fb.state.body, id, currentDraftCtx).map((l) => l.dst),
        );
      } else {
        if (visibility && !visibility.canReadId(id)) {
          missing.push(id);
          continue;
        }
        state = await loadState(db, row);
        const author = await readAuthorOfRevision(db, id, row.version, row.author);
        meta = { author, version: row.version, updated_at: row.updated_at };
        const currentDraftCtx = await getCurrentDraftCtx();
        const bodyLinks = extractLinksWithUrls(state.body, id);
        const bodyAllDsts = new Set(bodyLinks.map((l) => l.dst));
        const bodyPublicDsts = new Set(
          bodyLinks.filter((l) => !resolvesToDraft(l.url, id, currentDraftCtx)).map((l) => l.dst),
        );
        const links = await db.all<{ dst: string }>(
          `SELECT dst FROM links WHERE src = ? ORDER BY ${linksOrderColumn(db.dialect)}`,
          [id],
        );
        publicLinks = uniqueInOrder(
          links
            .map((l) => l.dst)
            .filter((dst) =>
              bodyAllDsts.has(dst)
                ? bodyPublicDsts.has(dst)
                : !currentDraftCtx.isDraft(dst) && !resolvesToDraft(`/${dst}`, id, currentDraftCtx),
            ),
        );
      }
      const concept = conceptFromState(id, ctx.sanitizeState(id, state), meta, publicLinks);
      if (state.task) {
        concept.task = await currentPublicTaskFields(
          db,
          id,
          state.task,
          now,
          ctx,
          await getTaskIndex(),
        );
      }
      if (input.with_backlinks) {
        concept.backlinks = await computeBacklinks(id);
      }
      concepts.push(concept);
    }
    return { concepts, missing };
  }

  async listConcepts(query: ListConceptsQuery = {}): Promise<ConceptListItem[]> {
    if (query.status === "draft") return [];

    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const clauses: string[] = ["c.status <> 'draft'"];
    const params: (string | number)[] = [];
    if (query.status !== undefined) {
      clauses.push("c.status = ?");
      params.push(query.status);
    } else if (!query.include_archived) {
      clauses.push("c.status <> 'archived'");
    }
    if (query.type !== undefined) {
      clauses.push("c.type = ?");
      params.push(query.type);
    }
    const normalizedUnder = query.under?.replace(/\/+$/, "");
    if (normalizedUnder !== undefined && normalizedUnder !== "") {
      clauses.push("(c.id = ? OR substr(c.id, 1, ?) = ?)");
      params.push(normalizedUnder, normalizedUnder.length + 1, `${normalizedUnder}/`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);

    type ConceptListRow = {
      id: string;
      type: string;
      title: string | null;
      description: string | null;
      tags: string;
      status: ConceptStatus;
      author: string | null;
      version: number;
      updated_at: string;
    };

    let rows: ConceptListRow[];
    if (acl === null) {
      params.push(limit);
      rows = await this.#storage.all<ConceptListRow>(
        `SELECT c.id, c.type, c.title, c.description, c.tags, c.status,
                CASE
                  WHEN ch.kind = 'revert' THEN ch.actor
                  ELSE COALESCE(r.content_author, ch.actor, c.author)
                END AS author,
                c.version, c.updated_at
         FROM concepts c
         LEFT JOIN concept_revisions r ON r.concept_id = c.id AND r.version = c.version
         LEFT JOIN changes ch ON ch.id = r.change_id
         ${where} ORDER BY c.updated_at DESC, c.id ASC LIMIT ?`,
        params,
      );
    } else {
      const visibility = await loadCurrentAclVisibility(this.#storage, acl);
      const allRows = await this.#storage.all<ConceptListRow>(
        `SELECT c.id, c.type, c.title, c.description, c.tags, c.status,
                CASE
                  WHEN ch.kind = 'revert' THEN ch.actor
                  ELSE COALESCE(r.content_author, ch.actor, c.author)
                END AS author,
                c.version, c.updated_at
         FROM concepts c
         LEFT JOIN concept_revisions r ON r.concept_id = c.id AND r.version = c.version
         LEFT JOIN changes ch ON ch.id = r.change_id
         ${where} ORDER BY c.updated_at DESC, c.id ASC`,
        params,
      );
      rows = allRows.filter((row) => visibility.canReadId(row.id)).slice(0, limit);
    }

    const items: ConceptListItem[] = rows.map((row) => {
      const item: ConceptListItem = {
        id: row.id,
        type: row.type,
        tags: (JSON.parse(row.tags) as string[]).map((t) => ctx.redactText(t)),
        status: row.status,
        version: row.version,
        updated_at: row.updated_at,
      };
      if (row.title !== null) item.title = ctx.redactText(row.title);
      if (row.description !== null) item.description = ctx.redactText(row.description);
      if (row.author !== null) item.author = row.author;
      return item;
    });

    const fallbacks = await fallbackPublicConcepts(this.#storage);
    let addedFallback = false;
    for (const fb of fallbacks) {
      if (acl && !canReadConceptState(acl, fb.id, fb.state)) continue;
      if (query.status !== undefined && fb.state.status !== query.status) continue;
      if (query.status === undefined && !query.include_archived && fb.state.status === "archived") {
        continue;
      }
      if (query.type !== undefined && fb.state.type !== query.type) continue;
      if (
        normalizedUnder !== undefined &&
        normalizedUnder !== "" &&
        fb.id !== normalizedUnder &&
        !fb.id.startsWith(`${normalizedUnder}/`)
      ) {
        continue;
      }
      const item: ConceptListItem = {
        id: fb.id,
        type: fb.state.type,
        tags: fb.state.tags.map((t) => ctx.redactText(t)),
        status: fb.state.status,
        version: fb.version,
        updated_at: fb.at,
      };
      if (fb.state.title !== undefined) item.title = ctx.redactText(fb.state.title);
      if (fb.state.description !== undefined) {
        item.description = ctx.redactText(fb.state.description);
      }
      if (fb.author !== null) item.author = fb.author;
      items.push(item);
      addedFallback = true;
    }

    if (addedFallback) {
      items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    }
    return items.slice(0, limit);
  }

  /**
   * Paginated public-read concept listing (`paginate=true`).
   * Anonymous callers only ever see published content (including published fallback revisions),
   * with ACL, redaction, and neutral reads for fallbacks applied before counting, sorting, and slicing.
   */
  async listConceptsPaginated(
    query: RestListConceptsQuery = {},
  ): Promise<PaginatedConceptListOutput> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));
    const sort: ConceptSort = query.sort ?? "updated";

    // Anonymous public readers only see published content.
    if (query.status !== undefined && query.status !== "published") {
      return { concepts: [], total: 0, limit, offset, next_offset: null };
    }

    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const visibility = acl ? await loadCurrentAclVisibility(this.#storage, acl) : null;

    const clauses: string[] = ["c.status = 'published'"];
    const params: (string | number)[] = [];
    if (query.type !== undefined) {
      clauses.push("c.type = ?");
      params.push(query.type);
    }
    const normalizedUnder = query.under?.replace(/\/+$/, "");
    if (normalizedUnder !== undefined && normalizedUnder !== "") {
      clauses.push("(c.id = ? OR substr(c.id, 1, ?) = ?)");
      params.push(normalizedUnder, normalizedUnder.length + 1, `${normalizedUnder}/`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;

    type ConceptListRow = {
      id: string;
      type: string;
      title: string | null;
      description: string | null;
      tags: string;
      status: ConceptStatus;
      author: string | null;
      version: number;
      updated_at: string;
      reads: number | null;
    };

    const statsJoin = sort === "reads" ? "LEFT JOIN concept_stats s ON s.concept_id = c.id" : "";
    const readsSelect = sort === "reads" ? ", COALESCE(s.reads, 0) AS reads" : ", 0 AS reads";
    const rows = await this.#storage.all<ConceptListRow>(
      `SELECT c.id, c.type, c.title, c.description, c.tags, c.status,
              CASE
                WHEN ch.kind = 'revert' THEN ch.actor
                ELSE COALESCE(r.content_author, ch.actor, c.author)
              END AS author,
              c.version, c.updated_at${readsSelect}
       FROM concepts c
       LEFT JOIN concept_revisions r ON r.concept_id = c.id AND r.version = c.version
       LEFT JOIN changes ch ON ch.id = r.change_id
       ${statsJoin}
       ${where}`,
      params,
    );

    const byId = new Map<string, { item: ConceptListItem; reads: number }>();
    for (const row of rows) {
      if (visibility && !visibility.canReadId(row.id)) continue;
      const item: ConceptListItem = {
        id: row.id,
        type: row.type,
        tags: (JSON.parse(row.tags) as string[]).map((t) => ctx.redactText(t)),
        status: row.status,
        version: row.version,
        updated_at: row.updated_at,
      };
      if (row.title !== null) item.title = ctx.redactText(row.title);
      if (row.description !== null) item.description = ctx.redactText(row.description);
      if (row.author !== null) item.author = row.author;
      byId.set(row.id, { item, reads: Number(row.reads ?? 0) });
    }

    const fallbacks = await fallbackPublicConcepts(this.#storage);
    for (const fb of fallbacks) {
      if (byId.has(fb.id)) continue;
      if (fb.state.status !== "published") continue;
      if (acl && !canReadConceptState(acl, fb.id, fb.state)) continue;
      if (query.type !== undefined && fb.state.type !== query.type) continue;
      if (
        normalizedUnder !== undefined &&
        normalizedUnder !== "" &&
        fb.id !== normalizedUnder &&
        !fb.id.startsWith(`${normalizedUnder}/`)
      ) {
        continue;
      }
      const item: ConceptListItem = {
        id: fb.id,
        type: fb.state.type,
        tags: fb.state.tags.map((t) => ctx.redactText(t)),
        status: fb.state.status,
        version: fb.version,
        updated_at: fb.at,
      };
      if (fb.state.title !== undefined) item.title = ctx.redactText(fb.state.title);
      if (fb.state.description !== undefined) {
        item.description = ctx.redactText(fb.state.description);
      }
      if (fb.author !== null) item.author = fb.author;
      // Neutral reads value for public fallback revisions (live revision is a draft).
      byId.set(fb.id, { item, reads: 0 });
    }

    const entries = [...byId.values()];
    const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    entries.sort((a, b) => {
      if (sort === "title") {
        const aKey = (a.item.title && a.item.title !== "" ? a.item.title : a.item.id).toLowerCase();
        const bKey = (b.item.title && b.item.title !== "" ? b.item.title : b.item.id).toLowerCase();
        return cmpStr(aKey, bKey) || cmpStr(a.item.id, b.item.id);
      }
      if (sort === "reads") {
        if (b.reads !== a.reads) return b.reads - a.reads;
        return cmpStr(b.item.updated_at, a.item.updated_at) || cmpStr(a.item.id, b.item.id);
      }
      return cmpStr(b.item.updated_at, a.item.updated_at) || cmpStr(a.item.id, b.item.id);
    });

    const total = entries.length;
    const concepts = entries.slice(offset, offset + limit).map((e) => e.item);
    const next_offset = offset + concepts.length < total ? offset + concepts.length : null;
    return { concepts, total, limit, offset, next_offset };
  }

  async history(id: string): Promise<HistoryEntry[]> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    return this.#historyWithContext(id, acl, ctx);
  }

  async #historyWithContext(
    id: string,
    acl: AclView | null,
    ctx: RedactionContext,
  ): Promise<HistoryEntry[]> {
    if (acl && !acl.canRead(id)) {
      throw new LoredeskError("NOT_FOUND", `${id} has no history`, { id });
    }
    // Walk ascending so tombstones of drafts (before any publish, or after a prior
    // delete) and tombstones of ACL-hidden revisions are never exposed.
    const rows = await this.#storage.all<{
      version: number;
      change_id: number;
      snapshot: string | null;
      body_hash: string | null;
      body_delta: Uint8Array | null;
      at: string;
      actor: string | null;
      kind: string;
      message: string | null;
      has_hidden: number;
    }>(
      `SELECT r.version, r.change_id, r.snapshot, r.body_hash, r.body_delta,
              ch.at, ch.actor, ch.kind, ch.message,
              CASE WHEN ${hasHiddenRevisionSql(this.#storage.dialect, "ch")} THEN 1 ELSE 0 END AS has_hidden
       FROM concept_revisions r
       JOIN changes ch ON ch.id = r.change_id
       WHERE r.concept_id = ?
       ORDER BY r.version ASC`,
      [id],
    );

    const visibleRows: {
      row: (typeof rows)[number];
      meta: ReturnType<typeof decodeMeta> | undefined;
    }[] = [];
    let hasPublishedOrArchived = false;
    let currentlyPublic = false;
    for (const row of rows) {
      if (row.snapshot !== null) {
        const meta = decodeMeta(row.snapshot);
        if (meta.status === "draft") continue;
        if (acl && !canReadConceptState(acl, id, meta)) {
          currentlyPublic = false;
          continue;
        }
        hasPublishedOrArchived = true;
        currentlyPublic = true;
        visibleRows.push({ row, meta });
      } else if (currentlyPublic) {
        currentlyPublic = false;
        visibleRows.push({ row, meta: undefined });
      }
    }

    if (!hasPublishedOrArchived || visibleRows.length === 0) {
      throw new LoredeskError("NOT_FOUND", `${id} has no history`, { id });
    }

    let classified: Map<number, ClassifiedPublicChange> | undefined;
    if (acl !== null) {
      const visibility = await loadCurrentAclVisibility(this.#storage, acl);
      const canReadPublicConcept = createPublicConceptAclChecker(this.#storage, acl, visibility);
      const changeIds = uniqueInOrder(visibleRows.map((v) => String(v.row.change_id))).map((n) =>
        Number(n),
      );
      classified = await classifyPublicChangesForAcl(
        this.#storage,
        changeIds,
        acl,
        ctx,
        visibility,
        canReadPublicConcept,
      );
    }

    const bodies = await reconstructRevisionBodies(this.#storage, id, rows);
    let prevBody: string | undefined;
    const visible: HistoryEntry[] = visibleRows.map(({ row, meta }) => {
      const isMixed = row.has_hidden === 1 || (classified?.get(row.change_id)?.hasHidden ?? false);
      if (meta !== undefined) {
        const rawBody = bodies.get(row.version) ?? "";
        const redactedBody = ctx.redactMarkdown(rawBody, id);
        const { additions, deletions } = countBodyLineDiff(prevBody, redactedBody);
        prevBody = redactedBody;
        const entry: HistoryEntry = {
          version: row.version,
          change: formatChangeId(row.change_id),
          at: row.at,
          kind: row.kind,
          deleted: false,
          status: meta.status,
          additions,
          deletions,
        };
        if (row.actor !== null) entry.actor = row.actor;
        if (!isMixed && row.message !== null) {
          entry.message = ctx.redactMarkdown(row.message, "");
        }
        if (meta.title !== undefined) entry.title = ctx.redactText(meta.title);
        const verifiedBy = extractVerifiedBy(meta);
        if (verifiedBy !== undefined) entry.verified_by = ctx.redactText(verifiedBy);
        return entry;
      }
      const { additions, deletions } = countBodyLineDiff(prevBody, undefined);
      prevBody = undefined;
      const entry: HistoryEntry = {
        version: row.version,
        change: formatChangeId(row.change_id),
        at: row.at,
        kind: row.kind,
        deleted: true,
        additions,
        deletions,
      };
      if (row.actor !== null) entry.actor = row.actor;
      if (!isMixed && row.message !== null) {
        entry.message = ctx.redactMarkdown(row.message, "");
      }
      return entry;
    });

    return visible.reverse();
  }

  async diff(id: string, from: number, to: number): Promise<DiffResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    // Verify the concept has at least one visible non-draft revision and neither target version is hidden.
    const visibleHistory = await this.#historyWithContext(id, acl, ctx);
    const visibleVersions = new Set(visibleHistory.map((h) => h.version));
    if (!visibleVersions.has(from) || !visibleVersions.has(to)) {
      const missingVersion = !visibleVersions.has(from) ? from : to;
      throw new LoredeskError("NOT_FOUND", `${id} has no version ${missingVersion}`, {
        id,
        from,
        to,
      });
    }
    const [rawA, rawB] = await Promise.all([
      loadRevisionState(this.#storage, id, from),
      loadRevisionState(this.#storage, id, to),
    ]);
    if (rawA === undefined || rawB === undefined) {
      throw new LoredeskError(
        "NOT_FOUND",
        `${id} has no version ${rawA === undefined ? from : to}`,
        {
          id,
          from,
          to,
        },
      );
    }
    const a = rawA === null ? null : ctx.sanitizeState(id, rawA);
    const b = rawB === null ? null : ctx.sanitizeState(id, rawB);
    const bodyA = a?.body ?? "";
    const bodyB = b?.body ?? "";
    return {
      id,
      from,
      to,
      frontmatter: frontmatterChanges(a, b),
      patch:
        bodyA === bodyB ? "" : createTwoFilesPatch(`${id}@${from}`, `${id}@${to}`, bodyA, bodyB),
    };
  }

  async listProjects(): Promise<ProjectSummary[]> {
    return this.#changes.readOnly(async (db, now) => {
      const acl = await loadAnonymousAcl(db);
      const [ctx, fallbacks, rows] = await Promise.all([
        loadRedactionContext(db, acl),
        fallbackPublicConcepts(db),
        db.all<{
          concept_id: string;
          title: string | null;
          description: string | null;
          state: ProjectStateName;
          owner: string | null;
          kinds: string;
          updated_at: string;
        }>(
          `SELECT p.concept_id, c.title, c.description, p.state, p.owner, p.kinds, c.updated_at
           FROM projects p
           JOIN concepts c ON c.id = p.concept_id
           WHERE c.status <> 'draft'`,
        ),
      ]);

      const taskIndex = await loadPublicTaskIndex(db, now, ctx, fallbacks);
      const countsByProject = new Map<string, ProjectTaskCounts>();
      for (const task of taskIndex.tasks) {
        if (task.project === undefined) continue;
        let counts = countsByProject.get(task.project);
        if (!counts) {
          counts = { open: 0, claimed: 0, blocked: 0, done: 0, cancelled: 0, total: 0 };
          countsByProject.set(task.project, counts);
        }
        counts[task.effectiveState]++;
        counts.total++;
      }

      interface PublicProjectRecord {
        id: string;
        title?: string;
        description?: string;
        state: ProjectStateName;
        owner?: string;
        kinds: string[];
        updated_at: string;
      }

      const projects: PublicProjectRecord[] = [];
      for (const row of rows) {
        if (acl && !acl.canRead(row.concept_id)) continue;
        const entry: PublicProjectRecord = {
          id: row.concept_id,
          state: row.state,
          kinds: JSON.parse(row.kinds) as string[],
          updated_at: row.updated_at,
        };
        if (row.title !== null) entry.title = ctx.redactText(row.title);
        if (row.description !== null) entry.description = ctx.redactText(row.description);
        if (row.owner !== null) entry.owner = row.owner;
        projects.push(entry);
      }

      for (const fb of fallbacks) {
        if (!fb.state.project) continue;
        if (acl && !canReadConceptState(acl, fb.id, fb.state)) continue;
        const entry: PublicProjectRecord = {
          id: fb.id,
          state: fb.state.project.state,
          kinds: [...fb.state.project.kinds],
          updated_at: fb.at,
        };
        if (fb.state.title !== undefined) entry.title = ctx.redactText(fb.state.title);
        if (fb.state.description !== undefined) {
          entry.description = ctx.redactText(fb.state.description);
        }
        if (fb.state.project.owner !== undefined) entry.owner = fb.state.project.owner;
        projects.push(entry);
      }

      projects.sort((a, b) => {
        const rankDiff = PROJECT_STATE_ORDER[a.state] - PROJECT_STATE_ORDER[b.state];
        if (rankDiff !== 0) return rankDiff;
        if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
        return a.id.localeCompare(b.id);
      });

      return projects.map((project) => {
        const summary: ProjectSummary = {
          id: project.id,
          state: project.state,
          kinds: project.kinds,
          updated_at: project.updated_at,
          task_counts: countsByProject.get(project.id) ?? {
            open: 0,
            claimed: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            total: 0,
          },
        };
        if (project.title !== undefined) summary.title = project.title;
        if (project.description !== undefined) summary.description = project.description;
        if (project.owner !== undefined) summary.owner = project.owner;
        return summary;
      });
    });
  }

  async listTasks(query: ListTasksQuery = {}): Promise<TaskListItem[]> {
    return (await this.listTasksPage(query)).tasks;
  }

  async listTasksPage(query: ListTasksQuery = {}): Promise<ListTasksOutput> {
    validateTaskFilterDates(query);
    validateTaskQuery(query.q);
    const { tab, tabActor, includeTabCounts } = resolveTaskTabOptions(query);
    const normalizedQuery = normalizeTaskQuery(query.q);
    const startOffset = resolveTaskListOffset(query);
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);
    if (query.has_proposal === true) {
      return {
        tasks: [],
        total: 0,
        has_more: false,
        ...(includeTabCounts ? { tab_counts: emptyTaskTabCounts() } : {}),
      };
    }
    return this.#changes.readOnly(async (db, now) => {
      const acl = await loadAnonymousAcl(db);
      const [ctx, timeZone] = await Promise.all([
        loadRedactionContext(db, acl),
        loadDeskTimezone(db),
      ]);
      const taskIndex = await loadPublicTaskIndex(db, now, ctx);
      if (
        (query.project !== undefined &&
          query.project !== TASK_FILTER_NONE &&
          taskIndex.isHiddenDraft(query.project)) ||
        (query.parent !== undefined && taskIndex.isHiddenDraft(query.parent)) ||
        (query.blocks !== undefined && taskIndex.isHiddenDraft(query.blocks))
      ) {
        return {
          tasks: [],
          total: 0,
          has_more: false,
          ...(includeTabCounts ? { tab_counts: emptyTaskTabCounts() } : {}),
        };
      }

      const today = todayCalendarDate(now, timeZone);
      const visibleById = new Map(taskIndex.tasks.map((t) => [t.id, t]));
      const childrenByParent = new Map<string, PublicTaskRecord[]>();
      const activeBlockersByTarget = new Map<string, { assignee?: string }[]>();
      for (const t of taskIndex.tasks) {
        if (t.parent !== undefined && visibleById.has(t.parent)) {
          let kids = childrenByParent.get(t.parent);
          if (!kids) {
            kids = [];
            childrenByParent.set(t.parent, kids);
          }
          kids.push(t);
        }
        if (t.blocks !== undefined && !isFinished(t.effectiveState)) {
          let blockers = activeBlockersByTarget.get(t.blocks);
          if (!blockers) {
            blockers = [];
            activeBlockersByTarget.set(t.blocks, blockers);
          }
          blockers.push(t.assignee !== undefined ? { assignee: t.assignee } : {});
        }
      }

      const scheduleById = new Map<string, ReturnType<typeof computeDerivedSchedule>>();
      const rankById = new Map<string, number>();
      const tabCounts: TaskTabCounts | undefined = includeTabCounts
        ? emptyTaskTabCounts()
        : undefined;
      const queryWithoutAssignee =
        query.assignee !== undefined ? { ...query, assignee: undefined } : query;

      const filtered = taskIndex.tasks.filter((task) => {
        if (query.project !== undefined) {
          if (query.project === TASK_FILTER_NONE) {
            if (task.project !== undefined) return false;
          } else if (task.project !== query.project) {
            return false;
          }
        }
        if (query.kind !== undefined && task.kind !== query.kind) return false;
        if (query.parent !== undefined && task.parent !== query.parent) return false;
        if (query.blocks !== undefined && task.blocks !== query.blocks) return false;
        if (query.state !== undefined && task.effectiveState !== query.state) return false;

        const descendantDates = collectDescendantScheduleDates(task.id, childrenByParent);
        const schedule = computeDerivedSchedule({
          ...(task.start_date !== undefined ? { start_date: task.start_date } : {}),
          ...(task.due_date !== undefined ? { due_date: task.due_date } : {}),
          state: task.effectiveState,
          today,
          descendantDates,
        });
        scheduleById.set(task.id, schedule);

        const blockedOnHuman = isTaskBlockedOnHuman(
          {
            state: task.effectiveState,
            ...(task.assignee !== undefined ? { assignee: task.assignee } : {}),
          },
          activeBlockersByTarget.get(task.id),
        );
        const filterable = {
          id: task.id,
          ...(task.title !== undefined ? { title: task.title } : {}),
          body: task.body,
          state: task.effectiveState,
          ready: task.ready,
          ...(task.assignee !== undefined ? { assignee: task.assignee } : {}),
          priority: task.priority,
          tags: task.tags,
          ...(task.due_date !== undefined ? { due_date: task.due_date } : {}),
          schedule,
          blocked_on_human: blockedOnHuman,
        };
        if (!matchesTaskFilter(filterable, queryWithoutAssignee)) {
          return false;
        }
        const matchesAssignee =
          query.assignee === undefined ||
          matchesTaskFilter(filterable, { assignee: query.assignee });
        const tabSubject = {
          state: task.effectiveState,
          ...(task.assignee !== undefined ? { assignee: task.assignee } : {}),
          created_by: task.created_by,
        };
        if (tabCounts !== undefined) {
          if (matchesTaskTab(tabSubject, "needs_you", tabActor)) {
            tabCounts.needs_you += 1;
          }
          if (matchesAssignee) {
            tabCounts.all += 1;
            if (matchesTaskTab(tabSubject, "waiting_on_agents", tabActor)) {
              tabCounts.waiting_on_agents += 1;
            }
            if (matchesTaskTab(tabSubject, "created_by_me", tabActor)) {
              tabCounts.created_by_me += 1;
            }
            if (matchesTaskTab(tabSubject, "done", tabActor)) {
              tabCounts.done += 1;
            }
          }
        }
        if (tab === "needs_you") {
          if (!matchesTaskTab(tabSubject, "needs_you", tabActor)) return false;
        } else {
          if (!matchesAssignee) return false;
          if (tab !== undefined && !matchesTaskTab(tabSubject, tab, tabActor)) return false;
        }
        if (normalizedQuery !== undefined && query.q !== undefined) {
          rankById.set(task.id, computeTaskQueryRank(filterable, query.q));
        }
        return true;
      });

      filtered.sort((a, b) => {
        if (normalizedQuery !== undefined) {
          const rankA = rankById.get(a.id) ?? 6;
          const rankB = rankById.get(b.id) ?? 6;
          if (rankA !== rankB) return rankA - rankB;
        }
        const aNoSort = a.sort_order === null ? 1 : 0;
        const bNoSort = b.sort_order === null ? 1 : 0;
        if (aNoSort !== bNoSort) return aNoSort - bNoSort;
        if (a.sort_order !== null && b.sort_order !== null && a.sort_order !== b.sort_order) {
          return a.sort_order - b.sort_order;
        }
        if (a.priority !== b.priority) return a.priority - b.priority;
        const aNoDue = a.due === undefined ? 1 : 0;
        const bNoDue = b.due === undefined ? 1 : 0;
        if (aNoDue !== bNoDue) return aNoDue - bNoDue;
        if (a.due !== undefined && b.due !== undefined && a.due !== b.due) {
          return a.due.localeCompare(b.due);
        }
        if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
        return a.id.localeCompare(b.id);
      });

      const total = filtered.length;
      const page = filtered.slice(startOffset, startOffset + limit);
      const has_more = startOffset + page.length < total;
      const next_cursor = has_more ? encodeTaskListCursor(startOffset + page.length) : undefined;

      const tasks = page.map((task) => {
        const schedule = scheduleById.get(task.id);
        const item: TaskListItem = {
          id: task.id,
          body: task.body,
          state: task.effectiveState,
          kind: task.kind,
          created_by: task.created_by,
          depends_on: task.depends_on,
          priority: task.priority,
          sort_order: task.sort_order,
          tags: task.tags,
          ...(schedule !== undefined ? { schedule } : {}),
          ready: task.ready,
          updated_at: task.updated_at,
        };
        if (task.title !== undefined) item.title = task.title;
        if (task.assignee !== undefined) item.assignee = task.assignee;
        if (task.project !== undefined) item.project = task.project;
        if (task.parent !== undefined) item.parent = task.parent;
        if (task.blocks !== undefined) item.blocks = task.blocks;
        if (task.start_date !== undefined) item.start_date = task.start_date;
        if (task.due !== undefined) item.due = task.due;
        if (task.due_date !== undefined) item.due_date = task.due_date;
        if (task.leaseOwner !== undefined) item.lease_owner = task.leaseOwner;
        if (task.leaseUntil !== undefined) item.lease_until = task.leaseUntil;
        if (task.result !== undefined) item.result = task.result;
        const childStates = taskIndex.childStatesByParent.get(task.id);
        if (childStates) {
          const rollup = computeTaskRollup(childStates);
          if (rollup) item.children = rollup;
        }
        return item;
      });

      return {
        tasks,
        total,
        has_more,
        ...(next_cursor !== undefined ? { next_cursor } : {}),
        ...(tabCounts !== undefined ? { tab_counts: tabCounts } : {}),
      };
    });
  }

  async getTaskItem(rawId: string): Promise<TaskListItem> {
    const trimmed = rawId.trim();
    const id = /^t-[a-z2-7]{6}$/.test(trimmed) ? `tasks/${trimmed}` : trimmed;
    return this.#changes.readOnly(async (db, now) => {
      const acl = await loadAnonymousAcl(db);
      const [ctx, timeZone] = await Promise.all([
        loadRedactionContext(db, acl),
        loadDeskTimezone(db),
      ]);
      const taskIndex = await loadPublicTaskIndex(db, now, ctx);
      const task = taskIndex.tasks.find((t) => t.id === id);
      if (!task) {
        throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
      }
      const today = todayCalendarDate(now, timeZone);
      const visibleById = new Map(taskIndex.tasks.map((t) => [t.id, t]));
      const childrenByParent = new Map<string, PublicTaskRecord[]>();
      for (const t of taskIndex.tasks) {
        if (t.parent !== undefined && visibleById.has(t.parent)) {
          let kids = childrenByParent.get(t.parent);
          if (!kids) {
            kids = [];
            childrenByParent.set(t.parent, kids);
          }
          kids.push(t);
        }
      }
      const descendantDates = collectDescendantScheduleDates(task.id, childrenByParent);
      const schedule = computeDerivedSchedule({
        ...(task.start_date !== undefined ? { start_date: task.start_date } : {}),
        ...(task.due_date !== undefined ? { due_date: task.due_date } : {}),
        state: task.effectiveState,
        today,
        descendantDates,
      });
      const item: TaskListItem = {
        id: task.id,
        body: task.body,
        state: task.effectiveState,
        kind: task.kind,
        created_by: task.created_by,
        depends_on: task.depends_on,
        priority: task.priority,
        sort_order: task.sort_order,
        tags: task.tags,
        schedule,
        ready: task.ready,
        updated_at: task.updated_at,
      };
      if (task.title !== undefined) item.title = task.title;
      if (task.assignee !== undefined) item.assignee = task.assignee;
      if (task.project !== undefined) item.project = task.project;
      if (task.parent !== undefined) item.parent = task.parent;
      if (task.blocks !== undefined) item.blocks = task.blocks;
      if (task.start_date !== undefined) item.start_date = task.start_date;
      if (task.due !== undefined) item.due = task.due;
      if (task.due_date !== undefined) item.due_date = task.due_date;
      if (task.leaseOwner !== undefined) item.lease_owner = task.leaseOwner;
      if (task.leaseUntil !== undefined) item.lease_until = task.leaseUntil;
      if (task.result !== undefined) item.result = task.result;
      const childStates = taskIndex.childStatesByParent.get(task.id);
      if (childStates) {
        const rollup = computeTaskRollup(childStates);
        if (rollup) item.children = rollup;
      }
      return item;
    });
  }

  async projectRoadmap(input: ProjectRoadmapInput): Promise<ProjectRoadmapOutput> {
    validateTaskFilterDates(input);
    return this.#changes.readOnly(async (db, now) => {
      const acl = await loadAnonymousAcl(db);
      if (acl && !acl.canRead(input.project)) {
        throw new LoredeskError("NOT_FOUND", `Project ${input.project} does not exist`, {
          id: input.project,
        });
      }
      const [ctx, fallbacks, timeZone, liveProject] = await Promise.all([
        loadRedactionContext(db, acl),
        fallbackPublicConcepts(db),
        loadDeskTimezone(db),
        db.get<{ concept_id: string; title: string | null }>(
          `SELECT p.concept_id, c.title
           FROM projects p
           JOIN concepts c ON c.id = p.concept_id
           WHERE p.concept_id = ? AND c.status <> 'draft'`,
          [input.project],
        ),
      ]);

      let projectTitle: string | undefined;
      if (liveProject) {
        projectTitle =
          liveProject.title !== null ? ctx.redactText(liveProject.title) : liveProject.concept_id;
      } else {
        const fbProject = fallbacks.find(
          (fb) =>
            fb.id === input.project &&
            fb.state.project !== undefined &&
            (!acl || canReadConceptState(acl, fb.id, fb.state)),
        );
        if (!fbProject) {
          throw new LoredeskError("NOT_FOUND", `Project ${input.project} does not exist`, {
            id: input.project,
          });
        }
        projectTitle =
          fbProject.state.title !== undefined
            ? ctx.redactText(fbProject.state.title)
            : fbProject.id;
      }

      const taskIndex = await loadPublicTaskIndex(db, now, ctx, fallbacks);
      const today = todayCalendarDate(now, timeZone);

      const activeBlockersByTarget = new Map<string, { assignee?: string }[]>();
      for (const t of taskIndex.tasks) {
        if (t.blocks !== undefined && !isFinished(t.effectiveState)) {
          let blockers = activeBlockersByTarget.get(t.blocks);
          if (!blockers) {
            blockers = [];
            activeBlockersByTarget.set(t.blocks, blockers);
          }
          blockers.push(t.assignee !== undefined ? { assignee: t.assignee } : {});
        }
      }

      const sortedProjectTasks = taskIndex.tasks
        .filter((t) => t.project === input.project)
        .sort((a, b) => {
          const aNoSort = a.sort_order === null ? 1 : 0;
          const bNoSort = b.sort_order === null ? 1 : 0;
          if (aNoSort !== bNoSort) return aNoSort - bNoSort;
          if (a.sort_order !== null && b.sort_order !== null && a.sort_order !== b.sort_order) {
            return a.sort_order - b.sort_order;
          }
          if (a.priority !== b.priority) return a.priority - b.priority;
          const aNoDue = a.due === undefined ? 1 : 0;
          const bNoDue = b.due === undefined ? 1 : 0;
          if (aNoDue !== bNoDue) return aNoDue - bNoDue;
          if (a.due !== undefined && b.due !== undefined && a.due !== b.due) {
            return a.due.localeCompare(b.due);
          }
          if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
          return a.id.localeCompare(b.id);
        });

      const roadmapTasks: RoadmapTaskInput[] = sortedProjectTasks.map((t) => {
        const blockedOnHuman = isTaskBlockedOnHuman(
          {
            state: t.effectiveState,
            ...(t.assignee !== undefined ? { assignee: t.assignee } : {}),
          },
          activeBlockersByTarget.get(t.id),
        );
        const node: RoadmapTaskInput = {
          id: t.id,
          kind: t.kind,
          state: t.effectiveState,
          ready: t.ready,
          priority: t.priority,
          sort_order: t.sort_order,
          tags: t.tags,
          blocked_on_human: blockedOnHuman,
        };
        if (t.title !== undefined) node.title = t.title;
        if (t.assignee !== undefined) node.assignee = t.assignee;
        if (t.leaseOwner !== undefined) node.lease_owner = t.leaseOwner;
        if (t.leaseUntil !== undefined) node.lease_until = t.leaseUntil;
        if (t.parent !== undefined) node.parent = t.parent;
        if (t.start_date !== undefined) node.start_date = t.start_date;
        if (t.due_date !== undefined) node.due_date = t.due_date;
        return node;
      });

      return buildProjectRoadmap({
        projectId: input.project,
        projectTitle,
        today,
        tasks: roadmapTasks,
        filters: input,
      });
    });
  }

  async listChangesPage(
    query: ListChangesQuery = {},
  ): Promise<{ changes: ChangeSummary[]; next_cursor?: string }> {
    const db = this.#storage;
    const acl = await loadAnonymousAcl(db);
    const ctx = await loadRedactionContext(db, acl);
    const baseClauses: string[] = [publicChangeExistsSql(db.dialect, "ch")];
    const baseParams: (string | number)[] = [];
    if (query.actor !== undefined) {
      baseClauses.push("ch.actor = ?");
      baseParams.push(query.actor);
    }
    if (query.kind !== undefined) {
      baseClauses.push("ch.kind = ?");
      baseParams.push(query.kind);
    }
    let beforeId: number | undefined;
    if (query.before !== undefined) {
      const trimmed = query.before.trim();
      const parsed =
        parseChangeId(trimmed) ??
        (/^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : undefined);
      if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new LoredeskError(
          "INVALID_ID",
          `Invalid 'before' cursor '${query.before}'; expected c-<n> or positive integer`,
          { before: query.before },
        );
      }
      beforeId = parsed;
    }
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);

    if (acl === null) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (beforeId !== undefined) {
        clauses.push("ch.id < ?");
        params.push(beforeId);
      }
      const where = `WHERE ${clauses.join(" AND ")}`;
      params.push(limit + 1);
      const rows = await db.all<{
        id: number;
        at: string;
        actor: string | null;
        kind: ChangeKind;
        message: string | null;
        reverts: number | null;
        has_hidden: number;
        reverts_public: number;
      }>(
        `SELECT ch.id, ch.at, ch.actor, ch.kind, ch.message, ch.reverts,
                CASE WHEN ${hasHiddenRevisionSql(db.dialect, "ch")} THEN 1 ELSE 0 END AS has_hidden,
                CASE WHEN ch.reverts IS NOT NULL AND EXISTS (
                  SELECT 1 FROM changes rev WHERE rev.id = ch.reverts AND ${publicChangeExistsSql(db.dialect, "rev")}
                ) THEN 1 ELSE 0 END AS reverts_public
         FROM changes ch ${where} ORDER BY ch.id DESC LIMIT ?`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const conceptsByChange = new Map<number, { id: string; version: number }[]>();
      if (pageRows.length > 0) {
        const placeholders = pageRows.map(() => "?").join(", ");
        const revRows = await db.all<{
          change_id: number;
          concept_id: string;
          version: number;
        }>(
          `SELECT r.change_id, r.concept_id, MAX(r.version) AS version
           FROM concept_revisions r
           WHERE r.change_id IN (${placeholders})
             AND ${publicRevisionSql(db.dialect, "r")}
           GROUP BY r.change_id, r.concept_id
           ORDER BY r.concept_id ASC`,
          pageRows.map((r) => r.id),
        );
        for (const rev of revRows) {
          let list = conceptsByChange.get(rev.change_id);
          if (!list) {
            list = [];
            conceptsByChange.set(rev.change_id, list);
          }
          list.push({ id: rev.concept_id, version: rev.version });
        }
      }
      const changes: ChangeSummary[] = [];
      for (const row of pageRows) {
        const summary: ChangeSummary = {
          id: formatChangeId(row.id),
          at: row.at,
          kind: row.kind,
        };
        if (row.actor !== null) summary.actor = row.actor;
        if (row.has_hidden === 1) {
          const publicSummary = await summarizePublicChange(db, row.id, ctx);
          if (publicSummary !== "") summary.message = publicSummary;
        } else if (row.message !== null) {
          summary.message = ctx.redactMarkdown(row.message, "");
        }
        if (row.reverts !== null && row.reverts_public === 1) {
          summary.reverts = formatChangeId(row.reverts);
        }
        const touched = conceptsByChange.get(row.id);
        if (touched && touched.length > 0) summary.concepts = touched;
        changes.push(summary);
      }
      const last = changes[changes.length - 1];
      if (hasMore && last !== undefined) {
        return { changes, next_cursor: last.id };
      }
      return { changes };
    }

    const visibility = await loadCurrentAclVisibility(db, acl);
    const canReadPublicConcept = createPublicConceptAclChecker(db, acl, visibility);
    const revertVisibilityCache = new Map<number, boolean>();
    const isRevertedChangeVisible = async (revertedId: number): Promise<boolean> => {
      const cached = revertVisibilityCache.get(revertedId);
      if (cached !== undefined) return cached;
      const classified = await classifyPublicChangesForAcl(
        db,
        [revertedId],
        acl,
        ctx,
        visibility,
        canReadPublicConcept,
      );
      const ok = classified.get(revertedId)?.visible ?? false;
      revertVisibilityCache.set(revertedId, ok);
      return ok;
    };

    const batchSize = Math.max(limit * 2, 50);
    let cursorId = beforeId;
    const collected: ChangeSummary[] = [];

    while (collected.length <= limit) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (cursorId !== undefined) {
        clauses.push("ch.id < ?");
        params.push(cursorId);
      }
      const where = `WHERE ${clauses.join(" AND ")}`;
      params.push(batchSize);
      const batch = await db.all<{
        id: number;
        at: string;
        actor: string | null;
        kind: ChangeKind;
        message: string | null;
        reverts: number | null;
        reverts_public: number;
      }>(
        `SELECT ch.id, ch.at, ch.actor, ch.kind, ch.message, ch.reverts,
                CASE WHEN ch.reverts IS NOT NULL AND EXISTS (
                  SELECT 1 FROM changes rev WHERE rev.id = ch.reverts AND ${publicChangeExistsSql(db.dialect, "rev")}
                ) THEN 1 ELSE 0 END AS reverts_public
         FROM changes ch ${where} ORDER BY ch.id DESC LIMIT ?`,
        params,
      );
      if (batch.length === 0) break;

      const classified = await classifyPublicChangesForAcl(
        db,
        batch.map((r) => r.id),
        acl,
        ctx,
        visibility,
        canReadPublicConcept,
      );
      for (const row of batch) {
        const info = classified.get(row.id);
        if (!info?.visible) continue;
        const summary: ChangeSummary = {
          id: formatChangeId(row.id),
          at: row.at,
          kind: row.kind,
        };
        if (row.actor !== null) summary.actor = row.actor;
        if (info.hasHidden) {
          if (info.summary !== "") summary.message = info.summary;
        } else if (row.message !== null) {
          summary.message = ctx.redactMarkdown(row.message, "");
        }
        if (
          row.reverts !== null &&
          row.reverts_public === 1 &&
          (await isRevertedChangeVisible(row.reverts))
        ) {
          summary.reverts = formatChangeId(row.reverts);
        }
        if (info.visibleConcepts.length > 0) {
          summary.concepts = info.visibleConcepts;
        }
        collected.push(summary);
        if (collected.length > limit) break;
      }

      if (batch.length < batchSize) break;
      const lastInBatch = batch[batch.length - 1];
      if (!lastInBatch) break;
      cursorId = lastInBatch.id;
    }

    const hasMore = collected.length > limit;
    const changes = hasMore ? collected.slice(0, limit) : collected;
    const last = changes[changes.length - 1];
    if (hasMore && last !== undefined) {
      return { changes, next_cursor: last.id };
    }
    return { changes };
  }

  async listEvents(query: ListEventsQuery = {}): Promise<EventItem[]> {
    if (query.kind !== undefined && !PUBLIC_EVENT_KIND_SET.has(query.kind)) {
      return [];
    }
    const db = this.#storage;
    const acl = await loadAnonymousAcl(db);
    const ctx = await loadRedactionContext(db, acl);
    if (query.concept_id !== undefined && ctx.draftOnlyIds.has(query.concept_id)) {
      return [];
    }

    const dialect = db.dialect;
    const baseClauses: string[] = [
      `e.kind IN (${PUBLIC_EVENT_KINDS_SQL})`,
      `NOT (e.kind = 'concept.written' AND ${payloadField(dialect, "e.payload", "status")} = 'draft')`,
      `NOT (e.kind = 'concept.status_changed' AND (${payloadField(dialect, "e.payload", "from")} = 'draft' OR ${payloadField(dialect, "e.payload", "to")} = 'draft'))`,
      `(e.concept_id IS NULL OR ${conceptHasPublicRevisionSql(dialect)})`,
    ];
    const baseParams: (string | number)[] = [];
    if (query.concept_id !== undefined) {
      baseClauses.push("e.concept_id = ?");
      baseParams.push(query.concept_id);
    }
    if (query.kind !== undefined) {
      baseClauses.push("e.kind = ?");
      baseParams.push(query.kind);
    }
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);

    if (acl === null) {
      const where = `WHERE ${baseClauses.join(" AND ")}`;
      // Over-fetch so per-event checks (draft tombstones, draft-only reverts/blockers) still fill `limit`.
      const params = [...baseParams, Math.min(limit * 3, 600)];
      const rows = await db.all<{
        seq: number;
        at: string;
        actor: string | null;
        kind: string;
        concept_id: string | null;
        payload: string;
      }>(
        `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload
         FROM events e ${where} ORDER BY e.seq DESC LIMIT ?`,
        params,
      );

      const publicVersionCache = new Map<string, boolean>();
      const isPublicRevision = async (conceptId: string, version: number): Promise<boolean> => {
        const key = `${conceptId}@${version}`;
        const cached = publicVersionCache.get(key);
        if (cached !== undefined) return cached;
        const hit = await db.get<{ x: number }>(
          `SELECT 1 AS x FROM concept_revisions r
           WHERE r.concept_id = ? AND r.version = ? AND ${publicRevisionSql(dialect, "r")}
           LIMIT 1`,
          [conceptId, version],
        );
        const ok = hit !== undefined;
        publicVersionCache.set(key, ok);
        return ok;
      };

      const publicChangeCache = new Map<number, boolean>();
      const isPublicChangeId = async (changeId: number): Promise<boolean> => {
        const cached = publicChangeCache.get(changeId);
        if (cached !== undefined) return cached;
        const hit = await db.get<{ x: number }>(
          `SELECT 1 AS x FROM changes ch WHERE ch.id = ? AND ${publicChangeExistsSql(dialect, "ch")} LIMIT 1`,
          [changeId],
        );
        const ok = hit !== undefined;
        publicChangeCache.set(changeId, ok);
        return ok;
      };

      const out: EventItem[] = [];
      for (const row of rows) {
        if (out.length >= limit) break;
        if (!PUBLIC_EVENT_KIND_SET.has(row.kind)) continue;
        if (row.concept_id !== null && ctx.draftOnlyIds.has(row.concept_id)) continue;

        const rawPayload = JSON.parse(row.payload) as Record<string, unknown>;
        const cleanPayload = await sanitizePublicEventPayload({
          kind: row.kind,
          conceptId: row.concept_id,
          payload: rawPayload,
          ctx,
          isPublicRevision,
          isPublicChangeId,
        });
        if (cleanPayload === undefined) continue;

        const item: EventItem = {
          seq: row.seq,
          at: row.at,
          kind: row.kind,
          payload: cleanPayload,
        };
        if (row.actor !== null) item.actor = row.actor;
        if (row.concept_id !== null) item.concept_id = row.concept_id;
        out.push(item);
      }
      return out;
    }

    const visibility = await loadCurrentAclVisibility(db, acl);
    const canReadPublicConcept = createPublicConceptAclChecker(db, acl, visibility);
    if (query.concept_id !== undefined && !(await canReadPublicConcept(query.concept_id))) {
      return [];
    }

    const publicVersionCache = new Map<string, boolean>();
    const isPublicRevision = async (conceptId: string, version: number): Promise<boolean> => {
      if (!acl.canRead(conceptId)) return false;
      const key = `${conceptId}@${version}`;
      const cached = publicVersionCache.get(key);
      if (cached !== undefined) return cached;
      const rev = await db.get<{ snapshot: string | null }>(
        `SELECT r.snapshot FROM concept_revisions r
         WHERE r.concept_id = ? AND r.version = ? AND ${publicRevisionSql(dialect, "r")}
         LIMIT 1`,
        [conceptId, version],
      );
      if (!rev) {
        publicVersionCache.set(key, false);
        return false;
      }
      let ok = true;
      if (rev.snapshot !== null) {
        ok = canReadConceptState(acl, conceptId, decodeMeta(rev.snapshot));
      } else {
        const prev = await db.get<{ snapshot: string }>(
          `SELECT snapshot FROM concept_revisions
           WHERE concept_id = ? AND version < ? AND snapshot IS NOT NULL
             AND ${snapshotNotDraftSql(dialect, "snapshot")}
           ORDER BY version DESC LIMIT 1`,
          [conceptId, version],
        );
        if (prev) {
          ok = canReadConceptState(acl, conceptId, decodeMeta(prev.snapshot));
        }
      }
      publicVersionCache.set(key, ok);
      return ok;
    };

    const publicChangeCache = new Map<number, boolean>();
    const isPublicChangeId = async (changeId: number): Promise<boolean> => {
      const cached = publicChangeCache.get(changeId);
      if (cached !== undefined) return cached;
      const classified = await classifyPublicChangesForAcl(
        db,
        [changeId],
        acl,
        ctx,
        visibility,
        canReadPublicConcept,
      );
      const ok = classified.get(changeId)?.visible ?? false;
      publicChangeCache.set(changeId, ok);
      return ok;
    };

    const batchSize = Math.max(limit * 2, 50);
    let cursorSeq: number | undefined;
    const out: EventItem[] = [];

    while (out.length < limit) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (cursorSeq !== undefined) {
        clauses.push("e.seq < ?");
        params.push(cursorSeq);
      }
      const where = `WHERE ${clauses.join(" AND ")}`;
      params.push(batchSize);
      const batch = await db.all<{
        seq: number;
        at: string;
        actor: string | null;
        kind: string;
        concept_id: string | null;
        payload: string;
      }>(
        `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload
         FROM events e ${where} ORDER BY e.seq DESC LIMIT ?`,
        params,
      );
      if (batch.length === 0) break;

      for (const row of batch) {
        if (out.length >= limit) break;
        if (!PUBLIC_EVENT_KIND_SET.has(row.kind)) continue;
        if (row.concept_id !== null) {
          if (ctx.draftOnlyIds.has(row.concept_id)) continue;
          if (!(await canReadPublicConcept(row.concept_id))) continue;
        }

        const rawPayload = JSON.parse(row.payload) as Record<string, unknown>;
        const cleanPayload = await sanitizePublicEventPayload({
          kind: row.kind,
          conceptId: row.concept_id,
          payload: rawPayload,
          ctx,
          isPublicRevision,
          isPublicChangeId,
          canReadConcept: canReadPublicConcept,
        });
        if (cleanPayload === undefined) continue;

        const item: EventItem = {
          seq: row.seq,
          at: row.at,
          kind: row.kind,
          payload: cleanPayload,
        };
        if (row.actor !== null) item.actor = row.actor;
        if (row.concept_id !== null) item.concept_id = row.concept_id;
        out.push(item);
      }

      if (batch.length < batchSize) break;
      const lastInBatch = batch[batch.length - 1];
      if (!lastInBatch) break;
      cursorSeq = lastInBatch.seq;
    }
    return out;
  }

  /**
   * Filters and redacts a single live event using the exact same visibility and
   * redaction rules as `listEvents` for anonymous `public-read` callers.
   * Returns `null` when the event must be hidden.
   */
  async filterPublicEvent(event: EventItem): Promise<EventItem | null> {
    if (!PUBLIC_EVENT_KIND_SET.has(event.kind)) {
      return null;
    }
    if (event.kind === "concept.written" && event.payload.status === "draft") {
      return null;
    }
    if (
      event.kind === "concept.status_changed" &&
      (event.payload.from === "draft" || event.payload.to === "draft")
    ) {
      return null;
    }

    const db = this.#storage;
    const dialect = db.dialect;
    const acl = await loadAnonymousAcl(db);
    const ctx = await loadRedactionContext(db, acl);
    const conceptId = event.concept_id ?? null;

    if (conceptId !== null) {
      if (ctx.draftOnlyIds.has(conceptId) || !ctx.publicConceptIds.has(conceptId)) {
        return null;
      }
    }

    if (acl === null) {
      const isPublicRevision = async (cid: string, version: number): Promise<boolean> => {
        const hit = await db.get<{ x: number }>(
          `SELECT 1 AS x FROM concept_revisions r
           WHERE r.concept_id = ? AND r.version = ? AND ${publicRevisionSql(dialect, "r")}
           LIMIT 1`,
          [cid, version],
        );
        return hit !== undefined;
      };
      const isPublicChangeId = async (changeId: number): Promise<boolean> => {
        const hit = await db.get<{ x: number }>(
          `SELECT 1 AS x FROM changes ch WHERE ch.id = ? AND ${publicChangeExistsSql(dialect, "ch")} LIMIT 1`,
          [changeId],
        );
        return hit !== undefined;
      };

      const cleanPayload = await sanitizePublicEventPayload({
        kind: event.kind,
        conceptId,
        payload: event.payload,
        ctx,
        isPublicRevision,
        isPublicChangeId,
      });
      if (cleanPayload === undefined) return null;

      const item: EventItem = {
        seq: event.seq,
        at: event.at,
        kind: event.kind,
        payload: cleanPayload,
      };
      if (event.actor !== undefined) item.actor = event.actor;
      if (event.concept_id !== undefined) item.concept_id = event.concept_id;
      return item;
    }

    const visibility = await loadCurrentAclVisibility(db, acl);
    const canReadPublicConcept = createPublicConceptAclChecker(db, acl, visibility);
    if (conceptId !== null && !(await canReadPublicConcept(conceptId))) {
      return null;
    }

    const isPublicRevision = async (cid: string, version: number): Promise<boolean> => {
      if (!acl.canRead(cid)) return false;
      const rev = await db.get<{ snapshot: string | null }>(
        `SELECT r.snapshot FROM concept_revisions r
         WHERE r.concept_id = ? AND r.version = ? AND ${publicRevisionSql(dialect, "r")}
         LIMIT 1`,
        [cid, version],
      );
      if (!rev) return false;
      if (rev.snapshot !== null) {
        return canReadConceptState(acl, cid, decodeMeta(rev.snapshot));
      }
      const prev = await db.get<{ snapshot: string }>(
        `SELECT snapshot FROM concept_revisions
         WHERE concept_id = ? AND version < ? AND snapshot IS NOT NULL
           AND ${snapshotNotDraftSql(dialect, "snapshot")}
         ORDER BY version DESC LIMIT 1`,
        [cid, version],
      );
      return prev === undefined ? true : canReadConceptState(acl, cid, decodeMeta(prev.snapshot));
    };

    const isPublicChangeId = async (changeId: number): Promise<boolean> => {
      const classified = await classifyPublicChangesForAcl(
        db,
        [changeId],
        acl,
        ctx,
        visibility,
        canReadPublicConcept,
      );
      return classified.get(changeId)?.visible ?? false;
    };

    const cleanPayload = await sanitizePublicEventPayload({
      kind: event.kind,
      conceptId,
      payload: event.payload,
      ctx,
      isPublicRevision,
      isPublicChangeId,
      canReadConcept: canReadPublicConcept,
    });
    if (cleanPayload === undefined) return null;

    const item: EventItem = {
      seq: event.seq,
      at: event.at,
      kind: event.kind,
      payload: cleanPayload,
    };
    if (event.actor !== undefined) item.actor = event.actor;
    if (event.concept_id !== undefined) item.concept_id = event.concept_id;
    return item;
  }

  async listActors(): Promise<PublicActorSummary[]> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const rows = await this.#storage.all<PublicActorSummary>(
      "SELECT id, name FROM actors WHERE id <> ? ORDER BY id",
      [ANONYMOUS_ACL_ACTOR],
    );
    return rows.map((row) => ({
      id: row.id,
      name: ctx.redactText(row.name),
    }));
  }

  async getGraph(query: GraphQuery = {}): Promise<GraphResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const result = await this.#graph.getGraph(query, {
      excludeDrafts: true,
      acl,
      isHiddenLink: (url, fromId) => resolvesToDraft(url, fromId, ctx.draftCtx),
    });
    return {
      ...result,
      // Desk-wide readiness bit computed by `isSalienceReady`; exposes only one boolean
      // and never sleep counts, ids, or dream-journal metadata.
      salience_ready: result.salience_ready,
      nodes: result.nodes.map((node) => {
        const hideProject =
          node.project_id !== undefined &&
          node.project_id !== null &&
          ctx.isHiddenTargetRef(node.project_id);
        const titleChanged = node.title !== undefined;
        const projectTitleChanged = node.project_title !== undefined;
        if (!titleChanged && !hideProject && !projectTitleChanged) return node;
        const { project_title: rawProjectTitle, ...rest } = node;
        const out = {
          ...rest,
          ...(node.title !== undefined ? { title: ctx.redactText(node.title) } : {}),
          ...(hideProject ? { project_id: null } : {}),
          ...(!hideProject && rawProjectTitle !== undefined
            ? { project_title: ctx.redactText(rawProjectTitle) }
            : {}),
        };
        return out;
      }),
      edges: result.edges.map((edge) => {
        if (edge.label === undefined) return edge;
        return { ...edge, label: ctx.redactText(edge.label) };
      }),
    };
  }

  async getGraphLastNight(query: GraphLastNightQuery = {}): Promise<GraphLastNightResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const result = await this.#graph.getLastNight(query, {
      excludeDrafts: true,
      acl,
      isHiddenLink: (url, fromId) => resolvesToDraft(url, fromId, ctx.draftCtx),
    });
    const sleep =
      result.sleep === null
        ? null
        : result.sleep.report_id !== undefined && ctx.isHiddenTargetRef(result.sleep.report_id)
          ? {
              id: result.sleep.id,
              change_id: result.sleep.change_id,
              started_at: result.sleep.started_at,
              ended_at: result.sleep.ended_at,
            }
          : result.sleep;
    return {
      ...result,
      sleep,
      nodes: result.nodes.map((node) => {
        if (node.title === undefined) return node;
        return { ...node, title: ctx.redactText(node.title) };
      }),
    };
  }

  async getGraphHealth(query: GraphHealthQuery = {}): Promise<GraphHealthResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const result = await this.#graph.getHealth(query, {
      excludeDrafts: true,
      acl,
      isHiddenLink: (url, fromId) => resolvesToDraft(url, fromId, ctx.draftCtx),
    });
    return {
      ...result,
      orphans: result.orphans.map((o) =>
        o.title === undefined ? o : { ...o, title: ctx.redactText(o.title) },
      ),
      islands: result.islands.map((island) => ({
        ...island,
        nodes: island.nodes.map((n) =>
          n.title === undefined ? n : { ...n, title: ctx.redactText(n.title) },
        ),
      })),
      duplicates: result.duplicates.map((dup) => ({
        ...dup,
        ...(dup.a_title !== undefined ? { a_title: ctx.redactText(dup.a_title) } : {}),
        ...(dup.b_title !== undefined ? { b_title: ctx.redactText(dup.b_title) } : {}),
      })),
    };
  }

  async getGraphHeat(query: GraphHeatQuery = {}): Promise<GraphHeatResult> {
    const acl = await loadAnonymousAcl(this.#storage);
    const ctx = await loadRedactionContext(this.#storage, acl);
    const result = await this.#graph.getHeat(query, {
      excludeDrafts: true,
      acl,
      allowedEventKindsSql: PUBLIC_EVENT_KINDS_SQL,
    });
    return {
      ...result,
      nodes: result.nodes.map((node) => {
        if (node.title === undefined) return node;
        return { ...node, title: ctx.redactText(node.title) };
      }),
    };
  }

  async #loadAllPublicPageEntries(preloadedAcl?: AclView | null): Promise<PublicPageEntry[]> {
    const db = this.#storage;
    const acl = preloadedAcl !== undefined ? preloadedAcl : await loadAnonymousAcl(db);
    const [ctx, rows, fallbacks] = await Promise.all([
      loadRedactionContext(db, acl),
      db.all<{
        id: string;
        type: string;
        title: string | null;
        description: string | null;
        updated_at: string;
      }>(
        `SELECT c.id, c.type, c.title, c.description, c.updated_at
         FROM concepts c
         LEFT JOIN tasks t ON t.concept_id = c.id
         LEFT JOIN projects p ON p.concept_id = c.id
         WHERE c.status = 'published'
           AND t.concept_id IS NULL
           AND p.concept_id IS NULL
           AND c.id <> 'tasks' AND substr(c.id, 1, 6) <> 'tasks/'
           AND c.id <> 'projects' AND substr(c.id, 1, 9) <> 'projects/'
         ORDER BY c.id ASC`,
      ),
      fallbackPublicConcepts(db),
    ]);

    const byId = new Map<string, PublicPageEntry>();
    for (const row of rows) {
      if (!isPublicPageConceptId(row.id)) continue;
      if (acl && !acl.canRead(row.id)) continue;
      const entry: PublicPageEntry = {
        id: row.id,
        type: row.type,
        updated_at: row.updated_at,
      };
      if (row.title !== null) entry.title = ctx.redactText(row.title);
      if (row.description !== null) entry.description = ctx.redactText(row.description);
      byId.set(row.id, entry);
    }

    for (const fb of fallbacks) {
      if (fb.state.status !== "published") continue;
      if (fb.state.task !== undefined || fb.state.project !== undefined) continue;
      if (!isPublicPageConceptId(fb.id)) continue;
      if (acl && !acl.canRead(fb.id)) continue;
      const entry: PublicPageEntry = {
        id: fb.id,
        type: fb.state.type,
        updated_at: fb.at,
      };
      if (fb.state.title !== undefined) entry.title = ctx.redactText(fb.state.title);
      if (fb.state.description !== undefined) {
        entry.description = ctx.redactText(fb.state.description);
      }
      byId.set(fb.id, entry);
    }

    return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * Lists public knowledge concept pages (sorted by `id` asc) using the same
   * anonymous `public-read` redaction and published-fallback rules as `listConcepts`.
   * Excludes drafts, archived concepts, tasks, and projects.
   */
  async listPublicPages(options: { limit?: number } = {}): Promise<PublicPageIndex> {
    const entries = await this.#loadAllPublicPageEntries();
    const limit = Math.min(
      Math.max(Math.trunc(options.limit ?? DEFAULT_PUBLIC_PAGES_INDEX_LIMIT), 1),
      MAX_SITEMAP_URLS,
    );

    const sectionCounts = new Map<string, number>();
    for (const entry of entries) {
      const folder = folderOf(entry.id);
      if (folder !== "") {
        sectionCounts.set(folder, (sectionCounts.get(folder) ?? 0) + 1);
      }
    }
    const sections = [...sectionCounts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, concepts]) => ({ path, concepts }));

    return {
      pages: entries.slice(0, limit),
      sections,
      total: entries.length,
      truncated: entries.length > limit,
    };
  }

  /**
   * Loads a single public knowledge concept page via `PublicReadService.read`,
   * enforcing published status, excluding tasks/projects/drafts/archived concepts,
   * and filtering backlinks to public pages only. Returns `undefined` when absent
   * or hidden so callers render an identical 404 page.
   */
  async readPublicPage(id: string): Promise<PublicPageData | undefined> {
    if (!isPublicPageConceptId(id)) return undefined;
    const acl = await loadAnonymousAcl(this.#storage);
    if (acl && !acl.canRead(id)) return undefined;
    const [readResult, allEntries] = await Promise.all([
      this.#readWithAcl({ ids: [id], with_backlinks: true }, acl),
      this.#loadAllPublicPageEntries(acl),
    ]);
    const concept = readResult.concepts[0];
    if (
      concept === undefined ||
      concept.status !== "published" ||
      concept.task !== undefined ||
      concept.project !== undefined
    ) {
      return undefined;
    }

    const titleById = new Map<string, string | undefined>();
    for (const entry of allEntries) {
      titleById.set(entry.id, entry.title);
    }
    const publicPageIds = new Set<string>(titleById.keys());
    const backlinks: PublicPageBacklink[] = [];
    for (const srcId of concept.backlinks ?? []) {
      if (!publicPageIds.has(srcId)) continue;
      const title = titleById.get(srcId);
      backlinks.push(title !== undefined ? { id: srcId, title } : { id: srcId });
    }

    return { concept, backlinks, publicPageIds };
  }

  /**
   * Read-only public multi-agent coordination snapshot: excludes draft/archived/ACL-hidden
   * tasks and events, redacts titles/event payloads, and never mutates the database.
   */
  async getAgentCoordination(
    input: AgentCoordinationInput = {},
  ): Promise<AgentCoordinationResponse> {
    const staleAfterHours = clampStaleAfterHours(input.stale_after_hours);
    const projectFilter = normalizeProjectFilter(input.project);
    const now = this.#clock.now();
    const db = this.#storage;
    const acl = await loadAnonymousAcl(db);
    const ctx = await loadRedactionContext(db, acl);

    const projectFilterHidden = projectFilter !== undefined && ctx.isHiddenTargetRef(projectFilter);

    const [actorRows, fallbacks] = await Promise.all([
      db.all<{ id: string; name: string }>(
        "SELECT id, name FROM actors WHERE kind = 'agent' ORDER BY id ASC",
      ),
      projectFilterHidden ? Promise.resolve([]) : fallbackPublicConcepts(db),
    ]);

    const visibleTasks: CoordinationTaskRecord[] = [];
    if (!projectFilterHidden) {
      const hiddenCurrent = await loadHiddenCurrentDraftIds(db, fallbacks);
      const [nonDraftRows, nonDraftDepRows] = await Promise.all([
        db.all<
          TaskRow & {
            title: string | null;
            version: number;
            created_at: string;
            updated_at: string;
          }
        >(
          `SELECT t.*, c.title, c.version, c.created_at, c.updated_at
           FROM tasks t
           JOIN concepts c ON c.id = t.concept_id
           WHERE c.status NOT IN ('draft', 'archived')`,
        ),
        db.all<{ task_id: string; depends_on: string }>(
          `SELECT td.task_id, td.depends_on
           FROM task_deps td
           JOIN concepts c ON c.id = td.task_id
           WHERE c.status NOT IN ('draft', 'archived')
           ORDER BY td.depends_on`,
        ),
      ]);

      const rawDepsByTask = new Map<string, string[]>();
      for (const dep of nonDraftDepRows) {
        let list = rawDepsByTask.get(dep.task_id);
        if (!list) {
          list = [];
          rawDepsByTask.set(dep.task_id, list);
        }
        list.push(dep.depends_on);
      }

      const fallbackTasks = fallbacks.filter(
        (fb): fb is HistoricalConcept & { state: ConceptState & { task: TaskState } } =>
          fb.state.task !== undefined && fb.state.status !== "archived",
      );

      const hiddenAclTaskIds = new Set<string>();
      if (acl !== null) {
        for (const row of nonDraftRows) {
          if (!canReadTask(acl, row.concept_id, row.project_id)) {
            hiddenAclTaskIds.add(row.concept_id);
          }
        }
        for (const fb of fallbackTasks) {
          if (!canReadTask(acl, fb.id, fb.state.task.project)) {
            hiddenAclTaskIds.add(fb.id);
          }
        }
      }

      const isHiddenTask = (id: string): boolean =>
        ctx.isHiddenTargetRef(id) || hiddenCurrent.has(id) || hiddenAclTaskIds.has(id);

      for (const row of nonDraftRows) {
        if (hiddenAclTaskIds.has(row.concept_id)) continue;
        if (projectFilter !== undefined && row.project_id !== projectFilter) continue;
        const rec: CoordinationTaskRecord = {
          id: row.concept_id,
          title: row.title !== null ? ctx.redactText(row.title) : row.concept_id,
          state: row.state,
          priority: row.priority,
          assignee: row.assignee,
          created_by: row.created_by,
          lease_owner: row.lease_owner,
          lease_until: row.lease_until,
          blocks: row.blocks !== null && !isHiddenTask(row.blocks) ? row.blocks : null,
          depends_on: (rawDepsByTask.get(row.concept_id) ?? []).filter((d) => !isHiddenTask(d)),
          version: row.version,
          created_at: row.created_at,
          updated_at: row.updated_at,
        };
        if (row.project_id !== null && !isHiddenTask(row.project_id)) {
          rec.project = row.project_id;
        }
        visibleTasks.push(rec);
      }

      const visibleFallbacks = fallbackTasks.filter((fb) => !hiddenAclTaskIds.has(fb.id));
      const claimedFallbackIds = visibleFallbacks
        .filter((fb) => fb.state.task.state === "claimed")
        .map((fb) => fb.id);
      const fallbackLeaseById = new Map<
        string,
        Pick<TaskRow, "concept_id" | "state" | "lease_owner" | "lease_until">
      >();
      if (claimedFallbackIds.length > 0) {
        const placeholders = claimedFallbackIds.map(() => "?").join(", ");
        const leaseRows = await db.all<
          Pick<TaskRow, "concept_id" | "state" | "lease_owner" | "lease_until">
        >(
          `SELECT concept_id, state, lease_owner, lease_until
           FROM tasks
           WHERE concept_id IN (${placeholders})`,
          claimedFallbackIds,
        );
        for (const r of leaseRows) fallbackLeaseById.set(r.concept_id, r);
      }

      for (const fb of visibleFallbacks) {
        const task = fb.state.task;
        const proj =
          task.project !== undefined && !isHiddenTask(task.project) ? task.project : undefined;
        if (projectFilter !== undefined && proj !== projectFilter) continue;
        const leaseRow = fallbackLeaseById.get(fb.id);
        const rec: CoordinationTaskRecord = {
          id: fb.id,
          title: fb.state.title !== undefined ? ctx.redactText(fb.state.title) : fb.id,
          state: task.state,
          priority: task.priority,
          assignee: task.assignee ?? null,
          created_by: task.created_by,
          lease_owner: task.state === "claimed" ? (leaseRow?.lease_owner ?? null) : null,
          lease_until: task.state === "claimed" ? (leaseRow?.lease_until ?? null) : null,
          blocks: task.blocks !== undefined && !isHiddenTask(task.blocks) ? task.blocks : null,
          depends_on: task.depends_on.filter((d) => !isHiddenTask(d)),
          version: fb.version,
          created_at: fb.at,
          updated_at: fb.at,
        };
        if (proj !== undefined) rec.project = proj;
        visibleTasks.push(rec);
      }
    }

    const publicEvents = await this.listEvents({ limit: 500 });
    const titleByTaskId = new Map(visibleTasks.map((t) => [t.id, t.title]));
    const coordinationEvents: CoordinationEventRecord[] = publicEvents.map((ev) => ({
      seq: ev.seq,
      at: ev.at,
      actor: ev.actor ?? null,
      kind: ev.kind,
      concept_id: ev.concept_id ?? null,
      payload: ev.payload,
      title: ev.concept_id !== undefined ? (titleByTaskId.get(ev.concept_id) ?? null) : null,
    }));

    const eventMaps = extractCoordinationEventMaps(coordinationEvents);
    return buildAgentCoordinationSnapshot({
      now,
      staleAfterHours,
      actors: actorRows,
      tasks: visibleTasks,
      ...eventMaps,
    });
  }

  /**
   * Renders a redacted OKF v0.2 bundle containing ONLY published knowledge concepts
   * visible to anonymous visitors (no drafts, archived concepts, tasks, projects,
   * ACL-hidden concepts, actor ids, or private event history). Uses published-fallback
   * revisions when a published concept has a newer pending draft.
   */
  async renderPublicBundle(options: RenderPublicBundleOptions = {}): Promise<RenderedBundle> {
    const db = this.#storage;
    const acl = await loadAnonymousAcl(db);
    const [entries, ctx, rawSections] = await Promise.all([
      this.#loadAllPublicPageEntries(acl),
      loadRedactionContext(db, acl),
      loadSectionDescriptions(db),
    ]);

    const ids = entries.map((entry) => entry.id);
    const readResult =
      ids.length > 0 ? await this.#readWithAcl({ ids }, acl) : { concepts: [], missing: [] };

    const exportedConcepts: Concept[] = [];
    for (const concept of readResult.concepts) {
      if (
        concept.status !== "published" ||
        concept.task !== undefined ||
        concept.project !== undefined ||
        !isPublicPageConceptId(concept.id)
      ) {
        continue;
      }
      exportedConcepts.push(stripAuthorMetadata(concept));
    }
    exportedConcepts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const files = new Map<string, string>();
    const exportedFolders = new Set<string>();
    for (const concept of exportedConcepts) {
      files.set(`${concept.id}.md`, serializeConceptFile(conceptToDocument(concept)));
      const slash = concept.id.lastIndexOf("/");
      if (slash !== -1) {
        exportedFolders.add(concept.id.slice(0, slash));
      }
    }

    const sectionDescriptions: Record<string, string> = {};
    for (const [folder, desc] of Object.entries(rawSections)) {
      if (!exportedFolders.has(folder)) continue;
      if (acl !== null && !canReadSectionPath(acl, folder)) continue;
      const redacted = ctx.redactMarkdown(desc, "").trim();
      if (redacted !== "") {
        sectionDescriptions[folder] = redacted;
      }
    }

    files.set(
      "index.md",
      renderIndex(exportedConcepts, {
        ...options,
        sectionDescriptions,
      }),
    );
    files.set("log.md", "# Change Log\n\nNo events recorded.\n");

    return {
      files,
      concepts: exportedConcepts.length,
      events: 0,
    };
  }
}

function stripAuthorMetadata(concept: Concept): Concept {
  const { author: _ignored, ...rest } = concept;
  let extra = concept.extra;
  const ensureMutableExtra = (): Record<string, unknown> => {
    if (extra === concept.extra) extra = { ...concept.extra };
    return extra;
  };
  if (
    extra.loredesk !== null &&
    typeof extra.loredesk === "object" &&
    !Array.isArray(extra.loredesk)
  ) {
    const loredeskExtra = { ...(extra.loredesk as Record<string, unknown>) };
    delete loredeskExtra.author;
    const next = ensureMutableExtra();
    if (Object.keys(loredeskExtra).length === 0) {
      delete next.loredesk;
    } else {
      next.loredesk = loredeskExtra;
    }
  }
  if (
    extra.generated !== null &&
    typeof extra.generated === "object" &&
    !Array.isArray(extra.generated)
  ) {
    const generatedExtra = { ...(extra.generated as Record<string, unknown>) };
    generatedExtra.by = "process:loredesk";
    ensureMutableExtra().generated = generatedExtra;
  }
  if (Object.hasOwn(extra, "verified")) {
    delete ensureMutableExtra().verified;
  }
  return { ...rest, extra };
}

async function sanitizePublicEventPayload(options: {
  kind: string;
  conceptId: string | null;
  payload: Record<string, unknown>;
  ctx: RedactionContext;
  isPublicRevision: (conceptId: string, version: number) => Promise<boolean>;
  isPublicChangeId: (changeId: number) => Promise<boolean>;
  canReadConcept?: (id: string) => Promise<boolean>;
}): Promise<Record<string, unknown> | undefined> {
  const { kind, conceptId, payload, ctx, isPublicRevision, isPublicChangeId, canReadConcept } =
    options;
  const aclVisible = async (id: string): Promise<boolean> =>
    canReadConcept ? canReadConcept(id) : true;

  switch (kind) {
    case "concept.written": {
      if (payload.status === "draft") return undefined;
      if (
        conceptId !== null &&
        typeof payload.version === "number" &&
        !(await isPublicRevision(conceptId, payload.version))
      ) {
        return undefined;
      }
      const clean: Record<string, unknown> = {};
      if (typeof payload.change === "string") clean.change = payload.change;
      if (typeof payload.version === "number") clean.version = payload.version;
      if (typeof payload.status === "string") clean.status = payload.status;
      if (typeof payload.deleted === "boolean") clean.deleted = payload.deleted;
      return clean;
    }

    case "concept.status_changed": {
      if (payload.from === "draft" || payload.to === "draft") return undefined;
      const clean: Record<string, unknown> = {};
      if (typeof payload.change === "string") clean.change = payload.change;
      if (typeof payload.from === "string") clean.from = payload.from;
      if (typeof payload.to === "string") clean.to = payload.to;
      return clean;
    }

    case "change.reverted": {
      if (!Array.isArray(payload.concepts)) return undefined;
      const publicIds: string[] = [];
      for (const cid of payload.concepts) {
        if (typeof cid === "string" && ctx.publicConceptIds.has(cid) && (await aclVisible(cid))) {
          publicIds.push(cid);
        }
      }
      if (publicIds.length === 0) return undefined;

      const clean: Record<string, unknown> = { concepts: publicIds };
      if (typeof payload.change === "string") clean.change = payload.change;
      if (typeof payload.target === "string") {
        const target = payload.target;
        const parsedChange = parseChangeId(target);
        const atMatch = /^(.+)@(\d+)$/.exec(target);
        if (parsedChange !== undefined) {
          clean.target = (await isPublicChangeId(parsedChange)) ? target : REDACTED;
        } else if (atMatch?.[1] && atMatch[2]) {
          const targetId = atMatch[1];
          const targetVer = Number.parseInt(atMatch[2], 10);
          clean.target =
            ctx.publicConceptIds.has(targetId) &&
            (await aclVisible(targetId)) &&
            (await isPublicRevision(targetId, targetVer))
              ? target
              : REDACTED;
        } else {
          clean.target = ctx.redactText(target);
        }
      }
      return clean;
    }

    case "project.created": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (Array.isArray(payload.kinds)) {
        clean.kinds = payload.kinds.filter((k): k is string => typeof k === "string");
      }
      if (payload.owner === null || typeof payload.owner === "string") clean.owner = payload.owner;
      return clean;
    }

    case "task.created": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (payload.assignee === null || typeof payload.assignee === "string") {
        clean.assignee = payload.assignee;
      }
      return clean;
    }

    case "task.assigned": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (typeof payload.assignee === "string") clean.assignee = payload.assignee;
      if (payload.previous === null) {
        clean.previous = null;
      } else if (typeof payload.previous === "string") {
        if (!isValidConceptId(payload.previous) || (await aclVisible(payload.previous))) {
          clean.previous = payload.previous;
        }
      }
      return clean;
    }

    case "task.claimed": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (typeof payload.lease_until === "string") clean.lease_until = payload.lease_until;
      return clean;
    }

    case "task.released": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (payload.previous_owner === null || typeof payload.previous_owner === "string") {
        clean.previous_owner = payload.previous_owner;
      }
      if (typeof payload.by === "string") clean.by = payload.by;
      return clean;
    }

    case "task.reopened": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (typeof payload.auto === "boolean") clean.auto = payload.auto;
      if (
        typeof payload.by === "string" &&
        !ctx.draftOnlyIds.has(payload.by) &&
        (await aclVisible(payload.by))
      ) {
        clean.by = payload.by;
      }
      return clean;
    }

    case "task.handed_off": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (payload.from_actor === null || typeof payload.from_actor === "string") {
        clean.from_actor = payload.from_actor;
      }
      if (typeof payload.to_actor === "string") clean.to_actor = payload.to_actor;
      if (typeof payload.by === "string") clean.by = payload.by;
      return clean;
    }

    case "task.cancelled": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      return clean;
    }

    case "task.blocked":
    case "task.unblocked": {
      if (typeof payload.by === "string" && ctx.draftOnlyIds.has(payload.by)) {
        return undefined;
      }
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (typeof payload.by === "string" && (await aclVisible(payload.by))) {
        clean.by = payload.by;
      }
      return clean;
    }

    case "task.ready": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (
        typeof payload.by === "string" &&
        !ctx.draftOnlyIds.has(payload.by) &&
        (await aclVisible(payload.by))
      ) {
        clean.by = payload.by;
      }
      return clean;
    }

    case "task.done": {
      const clean: Record<string, unknown> = {};
      if (typeof payload.title === "string") clean.title = ctx.redactText(payload.title);
      if (typeof payload.auto === "boolean") clean.auto = payload.auto;
      if (typeof payload.result === "string") clean.result = ctx.redactText(payload.result);
      return clean;
    }

    default:
      return undefined;
  }
}
