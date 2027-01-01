import type { HistoricalConcept } from "../concepts/asof.js";
import { decodeMeta } from "../concepts/revisions.js";
import type { ConceptState } from "../concepts/types.js";
import type { DraftResolutionContext } from "../links.js";
import { createHiddenIdTokenRedactor, redactMarkdownLinks } from "../redaction.js";
import type { Storage } from "../storage/types.js";
import { loadAclBodyRedaction } from "./acl-service.js";
import { type AclView, effectiveTaskAccess } from "./matcher.js";
import {
  type AclVisibility,
  canReadConceptState,
  effectiveConceptStateAccess,
  hasReadOnlyAndHiddenRules,
} from "./visibility.js";

/**
 * Per-request text/body redactor for token-authenticated actors when the opt-in desk-level
 * `acl_body_redaction` setting is enabled. Redacts references to ACL-hidden concept ids
 * (including D3-hidden tasks, live or deleted) ONLY in concepts where the actor's effective
 * access is `"read"` (never `"write"`, so read-modify-write can never persist `[redacted]`).
 */
export interface AclBodyRedactor {
  /** True when effective access for `(id, state)` is `"read"` (applying D3 for tasks). */
  isReadOnlyState(id: string, state: Pick<ConceptState, "task">): boolean;
  /** True when effective access for a live/snapshot concept `id` is `"read"` (applying D3). */
  isReadOnlyLive(id: string): boolean;
  /** Redacts references to ACL-hidden concept ids in plain text (title, description, resource). */
  redactText(text: string): string;
  /** Redacts references to ACL-hidden concept ids in a Markdown body. */
  redactBody(body: string, fromId: string): string;
  /** Redacts `body` iff `isReadOnlyState(id, state)` is true; otherwise returns `body` unchanged. */
  redactBodyIfReadOnly(id: string, state: Pick<ConceptState, "task">, body: string): string;
  /** Redacts `body` iff `isReadOnlyLive(id)` is true; otherwise returns `body` unchanged. */
  redactLiveBodyIfReadOnly(id: string, body: string): string;
  /** Redacts `body`, `title`, `description`, and `resource` iff `isReadOnlyState(id, state)` is true. */
  redactStateIfReadOnly(id: string, state: ConceptState): ConceptState;
}

function buildAclBodyRedactor(options: {
  acl: AclView;
  readableConceptIds: ReadonlySet<string>;
  hiddenIds: ReadonlySet<string>;
  d3HiddenTaskIds: ReadonlySet<string>;
  isReadOnlyLive: (id: string) => boolean;
}): AclBodyRedactor {
  const { acl, readableConceptIds, hiddenIds, d3HiddenTaskIds, isReadOnlyLive } = options;
  const isHiddenTarget = (id: string): boolean =>
    !acl.canRead(id) || d3HiddenTaskIds.has(id.toLowerCase());
  const draftCtx: DraftResolutionContext = {
    isDraft: isHiddenTarget,
    isPublic: (id) => readableConceptIds.has(id),
  };
  const redactTokens = createHiddenIdTokenRedactor(hiddenIds);
  const redactText = (text: string): string => (text === "" ? text : redactTokens(text));
  const redactBody = (body: string, fromId: string): string => {
    if (body === "") return body;
    return redactTokens(redactMarkdownLinks(body, fromId, true, draftCtx));
  };
  const isReadOnlyState = (id: string, state: Pick<ConceptState, "task">): boolean =>
    effectiveConceptStateAccess(acl, id, state) === "read";
  const redactStateIfReadOnly = (id: string, state: ConceptState): ConceptState => {
    if (!isReadOnlyState(id, state)) return state;
    const body = redactBody(state.body, id);
    const title = state.title !== undefined ? redactText(state.title) : undefined;
    const description = state.description !== undefined ? redactText(state.description) : undefined;
    const resource = state.resource !== undefined ? redactText(state.resource) : undefined;
    let redactedTask = state.task;
    if (state.task !== undefined) {
      const rawResult = state.task.result;
      const nextResult = rawResult !== undefined ? redactBody(rawResult, id) : undefined;
      const p = state.task.proposed_closure;
      let nextClosure = p;
      if (p !== undefined) {
        const redactedResult = redactBody(p.result, id);
        const redactedComment = p.comment !== undefined ? redactBody(p.comment, id) : undefined;
        if (redactedResult !== p.result || redactedComment !== p.comment) {
          nextClosure = {
            result: redactedResult,
            ...(redactedComment !== undefined ? { comment: redactedComment } : {}),
            proposed_by: p.proposed_by,
            proposed_at: p.proposed_at,
          };
        }
      }
      if (nextResult !== rawResult || nextClosure !== p) {
        redactedTask = {
          ...state.task,
          ...(nextResult !== undefined ? { result: nextResult } : {}),
          ...(nextClosure !== undefined ? { proposed_closure: nextClosure } : {}),
        };
      }
    }
    if (
      body === state.body &&
      title === state.title &&
      description === state.description &&
      resource === state.resource &&
      redactedTask === state.task
    ) {
      return state;
    }
    const out: ConceptState = { ...state, body };
    if (title !== undefined) out.title = title;
    if (description !== undefined) out.description = description;
    if (resource !== undefined) out.resource = resource;
    if (redactedTask !== undefined) out.task = redactedTask;
    return out;
  };

  return {
    isReadOnlyState,
    isReadOnlyLive,
    redactText,
    redactBody,
    redactBodyIfReadOnly: (id, state, body) =>
      isReadOnlyState(id, state) ? redactBody(body, id) : body,
    redactLiveBodyIfReadOnly: (id, body) => (isReadOnlyLive(id) ? redactBody(body, id) : body),
    redactStateIfReadOnly,
  };
}

/**
 * Checks readable-prefix concepts absent from the current/as_of live set (e.g. tombstoned
 * concepts, or concepts not yet created at `asOfChangeId`) to catch tasks hidden via D3
 * project inheritance. Evaluates the latest non-null revision overall, and when
 * `asOfChangeId` is supplied, also the latest non-null revision at or before `asOfChangeId`
 * so tasks that were D3-hidden at the historical point are always included.
 * Uses only portable SQL.
 */
async function collectDeletedD3HiddenTaskIds(
  db: Storage,
  acl: AclView,
  candidateIds: readonly string[],
  d3HiddenTaskIds: Set<string>,
  hiddenIds: Set<string>,
  asOfChangeId?: number,
): Promise<void> {
  for (const id of candidateIds) {
    const latestRev = await db.get<{ snapshot: string; change_id: number }>(
      `SELECT snapshot, change_id FROM concept_revisions
       WHERE concept_id = ? AND snapshot IS NOT NULL
       ORDER BY version DESC LIMIT 1`,
      [id],
    );
    if (latestRev && !canReadConceptState(acl, id, decodeMeta(latestRev.snapshot))) {
      d3HiddenTaskIds.add(id.toLowerCase());
      hiddenIds.add(id);
      continue;
    }
    if (asOfChangeId !== undefined && (!latestRev || latestRev.change_id > asOfChangeId)) {
      const asOfRev = await db.get<{ snapshot: string }>(
        `SELECT snapshot FROM concept_revisions
         WHERE concept_id = ? AND change_id <= ? AND snapshot IS NOT NULL
         ORDER BY version DESC LIMIT 1`,
        [id, asOfChangeId],
      );
      if (asOfRev && !canReadConceptState(acl, id, decodeMeta(asOfRev.snapshot))) {
        d3HiddenTaskIds.add(id.toLowerCase());
        hiddenIds.add(id);
      }
    }
  }
}

/**
 * Loads the current-state ACL body redactor for a request, or returns `undefined` on the
 * fast path when:
 * - `acl` does not have both `"none"` and `"read"` rules, or
 * - `acl_body_redaction` is disabled in `desk_settings` (default off).
 *
 * Uses only portable SQL (no `rowid`, no `json_*`).
 */
export async function loadCurrentAclBodyRedactor(
  db: Storage,
  acl: AclView | null | undefined,
  visibility?: AclVisibility,
): Promise<AclBodyRedactor | undefined> {
  if (!hasReadOnlyAndHiddenRules(acl)) return undefined;
  if (!(await loadAclBodyRedaction(db))) return undefined;

  const [liveRows, revRows, taskRows] = await Promise.all([
    db.all<{ id: string }>("SELECT id FROM concepts"),
    db.all<{ concept_id: string }>("SELECT DISTINCT concept_id FROM concept_revisions"),
    db.all<{ concept_id: string; project_id: string }>(
      "SELECT concept_id, project_id FROM tasks WHERE project_id IS NOT NULL",
    ),
  ]);

  const d3HiddenTaskIds = new Set<string>();
  const d3ReadOnlyTaskIds = new Set<string>();
  const hiddenIds = new Set<string>();

  if (visibility) {
    for (const id of visibility.hiddenTaskIds) {
      d3HiddenTaskIds.add(id.toLowerCase());
      hiddenIds.add(id);
    }
  }
  for (const row of taskRows) {
    const eff = effectiveTaskAccess(acl, row.concept_id, row.project_id);
    if (eff === "none") {
      d3HiddenTaskIds.add(row.concept_id.toLowerCase());
      hiddenIds.add(row.concept_id);
    } else if (eff === "read") {
      d3ReadOnlyTaskIds.add(row.concept_id);
    }
  }

  const liveIds = new Set<string>();
  const readableConceptIds = new Set<string>();
  for (const row of liveRows) {
    liveIds.add(row.id);
    if (acl.canRead(row.id) && !d3HiddenTaskIds.has(row.id.toLowerCase())) {
      readableConceptIds.add(row.id);
    } else {
      hiddenIds.add(row.id);
    }
  }

  const deletedReadableIds: string[] = [];
  for (const row of revRows) {
    if (!acl.canRead(row.concept_id)) {
      hiddenIds.add(row.concept_id);
    } else if (!liveIds.has(row.concept_id)) {
      deletedReadableIds.push(row.concept_id);
    }
  }

  await collectDeletedD3HiddenTaskIds(db, acl, deletedReadableIds, d3HiddenTaskIds, hiddenIds);

  return buildAclBodyRedactor({
    acl,
    readableConceptIds,
    hiddenIds,
    d3HiddenTaskIds,
    isReadOnlyLive: (id) =>
      !d3HiddenTaskIds.has(id.toLowerCase()) &&
      (acl.accessFor(id) === "read" || d3ReadOnlyTaskIds.has(id)),
  });
}

/**
 * Loads the historical (`as_of`) ACL body redactor for a request from the raw concepts
 * snapshot at the target change, or returns `undefined` on the fast path when disabled or
 * inapplicable. Uses only portable SQL.
 */
export async function loadHistoricalAclBodyRedactor(
  db: Storage,
  acl: AclView | null | undefined,
  rawSnapshot: readonly HistoricalConcept[],
  asOfChangeId?: number,
): Promise<AclBodyRedactor | undefined> {
  if (!hasReadOnlyAndHiddenRules(acl)) return undefined;
  if (!(await loadAclBodyRedaction(db))) return undefined;

  const revRows = await db.all<{ concept_id: string }>(
    "SELECT DISTINCT concept_id FROM concept_revisions",
  );

  const snapshotIds = new Set<string>();
  const readableConceptIds = new Set<string>();
  const d3HiddenTaskIds = new Set<string>();
  const historicalReadOnlyIds = new Set<string>();
  const hiddenIds = new Set<string>();

  for (const c of rawSnapshot) {
    snapshotIds.add(c.id);
    const eff = effectiveConceptStateAccess(acl, c.id, c.state);
    if (eff === "none") {
      hiddenIds.add(c.id);
      if (c.state.task !== undefined) {
        d3HiddenTaskIds.add(c.id.toLowerCase());
      }
    } else {
      readableConceptIds.add(c.id);
      if (eff === "read") {
        historicalReadOnlyIds.add(c.id);
      }
    }
  }

  const absentReadableIds: string[] = [];
  for (const row of revRows) {
    if (!acl.canRead(row.concept_id)) {
      hiddenIds.add(row.concept_id);
    } else if (!snapshotIds.has(row.concept_id)) {
      absentReadableIds.push(row.concept_id);
    }
  }

  await collectDeletedD3HiddenTaskIds(
    db,
    acl,
    absentReadableIds,
    d3HiddenTaskIds,
    hiddenIds,
    asOfChangeId,
  );

  return buildAclBodyRedactor({
    acl,
    readableConceptIds,
    hiddenIds,
    d3HiddenTaskIds,
    isReadOnlyLive: (id) => historicalReadOnlyIds.has(id),
  });
}
