import type { HistoricalConcept } from "../concepts/asof.js";
import { decodeMeta } from "../concepts/revisions.js";
import type { ConceptState } from "../concepts/types.js";
import { isValidConceptId, parseChangeId } from "../ids.js";
import {
  CONCEPT_ROUTE_PREFIX_RE,
  type DraftResolutionContext,
  resolveDraftLinkTarget,
} from "../links.js";
import type { Storage } from "../storage/types.js";
import type { TaskRef } from "../tasks/types.js";
import { type AclAccess, type AclView, canReadTask, effectiveTaskAccess } from "./matcher.js";
import { ACL_SQL_MAX_RULES, aclReadableIdSql } from "./sql.js";

/**
 * Fast-path check for read enforcement: returns true only when an ACL view is
 * present AND contains at least one `"none"` rule (rules with only `"read"` or
 * `"write"` never hide concepts on read paths per D2).
 */
export function hasReadRestrictions(acl: AclView | null | undefined): acl is AclView {
  return Boolean(acl?.rules.some((rule) => rule.access === "none"));
}

/**
 * Fast-path check for write enforcement: returns true only when an ACL view is
 * present AND contains at least one non-`"write"` rule (`"none"` or `"read"`).
 */
export function hasWriteRestrictions(acl: AclView | null | undefined): acl is AclView {
  return Boolean(acl?.rules.some((rule) => rule.access !== "write"));
}

/**
 * Fast-path check for opt-in ACL body redaction: body redaction only applies to concepts
 * where the actor has `"read"` (not `"write"`) effective access AND there exist `"none"`
 * rules that can hide other concepts. Returns true only when `acl` has both at least one
 * `"none"` rule and at least one `"read"` rule.
 */
export function hasReadOnlyAndHiddenRules(acl: AclView | null | undefined): acl is AclView {
  if (!acl) return false;
  let hasNone = false;
  let hasRead = false;
  for (const rule of acl.rules) {
    if (rule.access === "none") hasNone = true;
    else if (rule.access === "read") hasRead = true;
    if (hasNone && hasRead) return true;
  }
  return false;
}

/**
 * Computes effective access for a concept with a known `ConceptState` (or decoded
 * revision metadata), applying D3 for task concepts.
 */
export function effectiveConceptStateAccess(
  acl: AclView | null | undefined,
  id: string,
  state: Pick<ConceptState, "task">,
): AclAccess {
  if (!acl) return "write";
  return state.task !== undefined
    ? effectiveTaskAccess(acl, id, state.task.project)
    : acl.accessFor(id);
}

/**
 * Resolves effective access for a live concept id, applying D3 if it is a live task.
 */
export async function effectiveLiveConceptAccess(
  db: Storage,
  acl: AclView,
  id: string,
): Promise<AclAccess> {
  const idAccess = acl.accessFor(id);
  if (idAccess === "none") return "none";
  const taskRow = await db.get<{ project_id: string | null }>(
    "SELECT project_id FROM tasks WHERE concept_id = ?",
    [id],
  );
  return taskRow ? effectiveTaskAccess(acl, id, taskRow.project_id) : idAccess;
}

/**
 * Checks whether a concept with a known `ConceptState` (or decoded revision metadata)
 * is readable under `acl`, applying D3 for task concepts.
 */
export function canReadConceptState(
  acl: AclView | null | undefined,
  id: string,
  state: Pick<ConceptState, "task">,
): boolean {
  if (!acl) return true;
  return state.task !== undefined ? canReadTask(acl, id, state.task.project) : acl.canRead(id);
}

/**
 * Checks whether a folder/section path (e.g. `"finance"`) can contain any readable
 * concepts under `acl`. Accounts for longer readable sub-prefixes under a hidden folder.
 */
export function canReadSectionPath(acl: AclView, path: string): boolean {
  const normalized = path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (normalized === "") return true;
  if (acl.canRead(`${normalized}/a`)) return true;
  const prefixWithSlash = `${normalized}/`;
  return acl.rules.some(
    (rule) => rule.access !== "none" && rule.prefix.startsWith(prefixWithSlash),
  );
}

/**
 * Checks whether a folder/section path (e.g. `"finance"`) allows writes under `acl`.
 * Accounts for longer writable sub-prefixes under a restricted folder.
 */
export function canWriteSectionPath(acl: AclView, path: string): boolean {
  const normalized = path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (normalized === "") return true;
  if (acl.canWrite(`${normalized}/a`)) return true;
  const prefixWithSlash = `${normalized}/`;
  return acl.rules.some(
    (rule) => rule.access === "write" && rule.prefix.startsWith(prefixWithSlash),
  );
}

export interface AclVisibility {
  readonly acl: AclView;
  readonly hiddenTaskIds: ReadonlySet<string>;
  /** Full concept/source visibility including D3 task-project inheritance. */
  canReadId(id: string): boolean;
  isHiddenId(id: string): boolean;
  /**
   * Prefix-only target-reference visibility (never depends on target existence or D3 project).
   * Used for outgoing `links` and `task.refs` URLs so a link to a D3-hidden existing task
   * behaves identically to a dangling link to a nonexistent task id.
   */
  canReadTargetRef(id: string): boolean;
  isHiddenTargetRef(id: string): boolean;
  isHiddenLinkUrl(url: string, fromId: string): boolean;
  isHiddenRef(ref: TaskRef, fromId: string): boolean;
  filterTaskRefs(refs: readonly TaskRef[], fromId: string): TaskRef[];
}

function buildAclVisibility(acl: AclView, hiddenTaskIds: ReadonlySet<string>): AclVisibility {
  const canReadId = (id: string): boolean => acl.canRead(id) && !hiddenTaskIds.has(id);
  const isHiddenId = (id: string): boolean => !canReadId(id);
  const canReadTargetRef = (id: string): boolean => acl.canRead(id);
  const isHiddenTargetRef = (id: string): boolean => !canReadTargetRef(id);
  // Target-reference resolution depends ONLY on ACL prefix rules (never existence or D3).
  // Route-shaped paths (`concepts/...`, `api/v1/concepts/...`) return false from `isPublic`
  // so `resolveDraftLinkTarget` strips the route prefix and checks the referenced concept id's prefix.
  const linkCtx: DraftResolutionContext = {
    isDraft: isHiddenTargetRef,
    isPublic: (id) => !CONCEPT_ROUTE_PREFIX_RE.test(id) && canReadTargetRef(id),
  };
  const refCtx: DraftResolutionContext = {
    isDraft: isHiddenTargetRef,
    isPublic: () => false,
  };
  const isHiddenLinkUrl = (url: string, fromId: string): boolean =>
    resolveDraftLinkTarget(url, fromId, linkCtx) !== undefined;
  const isHiddenRef = (ref: TaskRef, fromId: string): boolean =>
    ref.url !== undefined && resolveDraftLinkTarget(ref.url, fromId, refCtx) !== undefined;
  const filterTaskRefs = (refs: readonly TaskRef[], fromId: string): TaskRef[] =>
    refs.filter((ref) => !isHiddenRef(ref, fromId)).map((ref) => ({ ...ref }));

  return {
    acl,
    hiddenTaskIds,
    canReadId,
    isHiddenId,
    canReadTargetRef,
    isHiddenTargetRef,
    isHiddenLinkUrl,
    isHiddenRef,
    filterTaskRefs,
  };
}

/**
 * Loads current-state ACL visibility for one request, resolving task project
 * inheritance (D3). Up to `ACL_SQL_MAX_RULES` rules, resolves unreadable
 * `project_id`s in SQL; above that threshold, falls back to loading all
 * project-linked tasks and filtering in JS (matching `main`) so large rule sets
 * avoid linear SQL overhead and SQLite's bind-parameter limit.
 */
export async function loadCurrentAclVisibility(db: Storage, acl: AclView): Promise<AclVisibility> {
  // OKF import permits project concepts outside `projects/`, so skip the tasks query
  // only when no ACL rule has `access = "none"` (no project id can be unreadable).
  if (!hasReadRestrictions(acl)) {
    return buildAclVisibility(acl, new Set());
  }
  if (acl.rules.length > ACL_SQL_MAX_RULES) {
    const rows = await db.all<{ concept_id: string; project_id: string }>(
      "SELECT concept_id, project_id FROM tasks WHERE project_id IS NOT NULL",
    );
    const hiddenTaskIds = new Set<string>();
    for (const row of rows) {
      if (!canReadTask(acl, row.concept_id, row.project_id)) {
        hiddenTaskIds.add(row.concept_id);
      }
    }
    return buildAclVisibility(acl, hiddenTaskIds);
  }
  const projectReadable = aclReadableIdSql(acl, "project_id");
  const rows = await db.all<{ concept_id: string }>(
    `SELECT concept_id FROM tasks WHERE project_id IS NOT NULL AND NOT (${projectReadable.sql})`,
    projectReadable.params,
  );
  // Note: on the SQL path, `hiddenTaskIds` contains only tasks hidden by an unreadable
  // project and does not include tasks hidden solely by their own id (those are excluded
  // by `acl.canRead(id)` in `canReadId`), unlike the JS fallback above which includes both.
  // This is harmless because `canReadId` is `acl.canRead(id) && !hiddenTaskIds.has(id)`
  // (and `createEventAclContext` also checks `acl.canRead(id)` before `hiddenTaskIds.has(id)`).
  const hiddenTaskIds = new Set<string>(rows.map((row) => row.concept_id));
  return buildAclVisibility(acl, hiddenTaskIds);
}

/**
 * Builds `as_of` ACL visibility from the historical concepts snapshot at a change.
 */
export function createHistoricalAclVisibility(
  acl: AclView,
  allConceptsAtChange: readonly HistoricalConcept[],
): AclVisibility {
  const hiddenTaskIds = new Set<string>();
  for (const concept of allConceptsAtChange) {
    if (
      concept.state.task !== undefined &&
      !canReadTask(acl, concept.id, concept.state.task.project)
    ) {
      hiddenTaskIds.add(concept.id);
    }
  }
  return buildAclVisibility(acl, hiddenTaskIds);
}

export interface ClassifiedChange {
  /** True when the change should appear in `changes` / `orient.recent_changes`. */
  visible: boolean;
  /** True when the change also touched at least one hidden concept or hidden metadata row. */
  hasHidden: boolean;
  /** Visible concepts touched by the change (ordered by concept_id) for mixed-change summaries. */
  visibleConcepts: { id: string; version: number; title?: string }[];
}

export function summarizeVisibleConcepts(
  concepts: readonly { id: string; title?: string }[],
): string {
  const names = concepts.slice(0, 3).map((item) => item.title ?? item.id);
  return names.join(", ") + (concepts.length > 3 ? ", …" : "");
}

const SINGLE_ID_PAYLOAD_KEYS = [
  "by",
  "previous",
  "blocks",
  "parent",
  "project",
  "project_id",
  "parent_id",
  "task_id",
  "concept_id",
] as const;

const ARRAY_ID_PAYLOAD_KEYS = ["depends_on"] as const;

export interface EventAclContext {
  readonly acl: AclView;
  readonly current: AclVisibility;
  /** Checks visibility of a concept id referenced by an event, including deleted tasks. */
  canReadConcept(id: string): Promise<boolean>;
  /** Checks whether a recorded change touched any visible concept/metadata. */
  isChangeVisible(changeId: number): Promise<boolean>;
  /**
   * Filters/sanitizes an event's payload for `acl`.
   * Returns `undefined` when the event should be skipped entirely (e.g. a `change.reverted`
   * event whose reverted concepts are all hidden).
   */
  sanitizeEventPayload(
    kind: string,
    conceptId: string | null,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined>;
}

/**
 * Checks whether a single revision `(conceptId, version, snapshot)` is visible to `acl`.
 * For tombstone revisions (`snapshot === null`), inherits task-project visibility from
 * the immediately preceding non-null revision of the same concept.
 */
async function isRevisionVisible(
  db: Storage,
  acl: AclView,
  conceptId: string,
  version: number,
  snapshot: string | null,
  prevSnapshotCache: Map<string, string | null>,
): Promise<boolean> {
  if (!acl.canRead(conceptId)) return false;
  if (snapshot !== null) {
    return canReadConceptState(acl, conceptId, decodeMeta(snapshot));
  }
  const cacheKey = `${conceptId}@${version}`;
  let prevSnapshot = prevSnapshotCache.get(cacheKey);
  if (prevSnapshot === undefined) {
    const prev = await db.get<{ snapshot: string | null }>(
      `SELECT snapshot FROM concept_revisions
       WHERE concept_id = ? AND version < ? AND snapshot IS NOT NULL
       ORDER BY version DESC LIMIT 1`,
      [conceptId, version],
    );
    prevSnapshot = prev?.snapshot ?? null;
    prevSnapshotCache.set(cacheKey, prevSnapshot);
  }
  if (prevSnapshot === null) return true;
  return canReadConceptState(acl, conceptId, decodeMeta(prevSnapshot));
}

/**
 * Classifies a batch of change ids for ACL visibility and mixed-change detection.
 * Uses only portable SQL (no `rowid`, no `json_*`).
 */
export async function classifyChangesForAcl(
  db: Storage,
  changeIds: readonly number[],
  acl: AclView,
  eventCtx?: EventAclContext,
): Promise<Map<number, ClassifiedChange>> {
  const result = new Map<number, ClassifiedChange>();
  if (changeIds.length === 0) return result;

  const ctx = eventCtx ?? (await createEventAclContext(db, acl));
  const placeholders = changeIds.map(() => "?").join(", ");
  const [revRows, metaRows] = await Promise.all([
    db.all<{
      change_id: number;
      concept_id: string;
      version: number;
      snapshot: string | null;
      current_title: string | null;
    }>(
      `SELECT r.change_id, r.concept_id, r.version, r.snapshot, c.title AS current_title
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
    const visibleConcepts: { id: string; version: number; title?: string }[] = [];
    let touchedAny = false;
    let hasVisibleMeta = false;
    let hasHidden = false;

    for (const rev of revs) {
      if (seenConcepts.has(rev.concept_id)) continue;
      seenConcepts.add(rev.concept_id);
      touchedAny = true;
      const revVisible = await isRevisionVisible(
        db,
        acl,
        rev.concept_id,
        rev.version,
        rev.snapshot,
        prevSnapshotCache,
      );
      if (revVisible) {
        let title: string | undefined;
        if (rev.current_title !== null && ctx.current.canReadId(rev.concept_id)) {
          title = rev.current_title;
        } else if (rev.snapshot !== null) {
          title = decodeMeta(rev.snapshot).title;
        }
        visibleConcepts.push(
          title !== undefined
            ? { id: rev.concept_id, version: rev.version, title }
            : { id: rev.concept_id, version: rev.version },
        );
      } else {
        hasHidden = true;
      }
    }

    for (const meta of metas) {
      touchedAny = true;
      let metaVisible: boolean;
      if (meta.kind === "section") {
        metaVisible = canReadSectionPath(acl, meta.src);
      } else if (meta.kind === "link") {
        metaVisible = (await ctx.canReadConcept(meta.src)) && (await ctx.canReadConcept(meta.dst));
      } else {
        metaVisible = await ctx.canReadConcept(meta.src);
      }
      if (metaVisible) {
        hasVisibleMeta = true;
      } else {
        hasHidden = true;
      }
    }

    const visible = !touchedAny || visibleConcepts.length > 0 || hasVisibleMeta;
    result.set(changeId, { visible, hasHidden, visibleConcepts });
  }

  return result;
}

/**
 * Creates a memoized ACL context for filtering events, change references, and
 * deleted-concept history lookups within a single request.
 */
export async function createEventAclContext(
  db: Storage,
  acl: AclView,
  currentVisibility?: AclVisibility,
): Promise<EventAclContext> {
  const current = currentVisibility ?? (await loadCurrentAclVisibility(db, acl));
  const conceptVisibleCache = new Map<string, boolean>();
  const changeVisibleCache = new Map<number, boolean>();

  const canReadConcept = async (id: string): Promise<boolean> => {
    if (!acl.canRead(id)) return false;
    if (current.hiddenTaskIds.has(id)) return false;
    const cached = conceptVisibleCache.get(id);
    if (cached !== undefined) return cached;
    const live = await db.get<{ id: string }>("SELECT id FROM concepts WHERE id = ?", [id]);
    if (live !== undefined) {
      // All live tasks with hidden projects are already in `current.hiddenTaskIds`.
      conceptVisibleCache.set(id, true);
      return true;
    }
    const rev = await db.get<{ snapshot: string }>(
      `SELECT snapshot FROM concept_revisions
       WHERE concept_id = ? AND snapshot IS NOT NULL
       ORDER BY version DESC LIMIT 1`,
      [id],
    );
    const visible =
      rev === undefined ? true : canReadConceptState(acl, id, decodeMeta(rev.snapshot));
    conceptVisibleCache.set(id, visible);
    return visible;
  };

  const ctx: EventAclContext = {
    acl,
    current,
    canReadConcept,
    async isChangeVisible(changeId: number): Promise<boolean> {
      const cached = changeVisibleCache.get(changeId);
      if (cached !== undefined) return cached;
      const classified = await classifyChangesForAcl(db, [changeId], acl, ctx);
      const visible = classified.get(changeId)?.visible ?? false;
      changeVisibleCache.set(changeId, visible);
      return visible;
    },
    async sanitizeEventPayload(
      kind: string,
      conceptId: string | null,
      payload: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined> {
      if (conceptId !== null && !(await canReadConcept(conceptId))) {
        return undefined;
      }

      if (kind === "change.reverted") {
        if (Array.isArray(payload.concepts)) {
          const visibleConcepts: string[] = [];
          for (const entry of payload.concepts) {
            if (typeof entry === "string" && (await canReadConcept(entry))) {
              visibleConcepts.push(entry);
            }
          }
          if (visibleConcepts.length === 0) return undefined;
          const clean: Record<string, unknown> = { ...payload, concepts: visibleConcepts };
          if (typeof clean.target === "string") {
            const parsedChange = parseChangeId(clean.target);
            const atMatch = /^(.+)@(\d+)$/.exec(clean.target);
            if (parsedChange !== undefined) {
              if (!(await ctx.isChangeVisible(parsedChange))) {
                delete clean.target;
              }
            } else if (atMatch?.[1]) {
              if (!(await canReadConcept(atMatch[1]))) {
                delete clean.target;
              }
            }
          }
          return clean;
        }
      }

      const clean: Record<string, unknown> = { ...payload };
      for (const key of SINGLE_ID_PAYLOAD_KEYS) {
        const value = clean[key];
        if (
          typeof value === "string" &&
          isValidConceptId(value) &&
          !(await canReadConcept(value))
        ) {
          delete clean[key];
        }
      }
      for (const key of ARRAY_ID_PAYLOAD_KEYS) {
        const value = clean[key];
        if (Array.isArray(value)) {
          const kept: unknown[] = [];
          for (const entry of value) {
            if (typeof entry !== "string" || (await canReadConcept(entry))) {
              kept.push(entry);
            }
          }
          clean[key] = kept;
        }
      }
      return clean;
    },
  };

  return ctx;
}
