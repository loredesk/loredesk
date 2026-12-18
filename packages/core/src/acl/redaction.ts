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
 * Per-request body redactor for token-authenticated actors when the opt-in desk-level
 * `acl_body_redaction` setting is enabled. Redacts references to ACL-hidden concept ids
 * (including D3-hidden tasks) ONLY in concepts where the actor's effective access is
 * `"read"` (never `"write"`, so read-modify-write can never persist `[redacted]`).
 */
export interface AclBodyRedactor {
  /** True when effective access for `(id, state)` is `"read"` (applying D3 for tasks). */
  isReadOnlyState(id: string, state: Pick<ConceptState, "task">): boolean;
  /** True when effective access for a live/snapshot concept `id` is `"read"` (applying D3). */
  isReadOnlyLive(id: string): boolean;
  /** Redacts references to ACL-hidden concept ids in a Markdown body. */
  redactBody(body: string, fromId: string): string;
  /** Redacts `body` iff `isReadOnlyState(id, state)` is true; otherwise returns `body` unchanged. */
  redactBodyIfReadOnly(id: string, state: Pick<ConceptState, "task">, body: string): string;
  /** Redacts `body` iff `isReadOnlyLive(id)` is true; otherwise returns `body` unchanged. */
  redactLiveBodyIfReadOnly(id: string, body: string): string;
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
  const redactBody = (body: string, fromId: string): string => {
    if (body === "") return body;
    return redactTokens(redactMarkdownLinks(body, fromId, true, draftCtx));
  };
  const isReadOnlyState = (id: string, state: Pick<ConceptState, "task">): boolean =>
    effectiveConceptStateAccess(acl, id, state) === "read";

  return {
    isReadOnlyState,
    isReadOnlyLive,
    redactBody,
    redactBodyIfReadOnly: (id, state, body) =>
      isReadOnlyState(id, state) ? redactBody(body, id) : body,
    redactLiveBodyIfReadOnly: (id, body) => (isReadOnlyLive(id) ? redactBody(body, id) : body),
  };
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

  // Check tombstoned concepts under readable prefixes in case they were D3-hidden tasks.
  for (const id of deletedReadableIds) {
    const latestRev = await db.get<{ snapshot: string }>(
      `SELECT snapshot FROM concept_revisions
       WHERE concept_id = ? AND snapshot IS NOT NULL
       ORDER BY version DESC LIMIT 1`,
      [id],
    );
    if (latestRev && !canReadConceptState(acl, id, decodeMeta(latestRev.snapshot))) {
      d3HiddenTaskIds.add(id.toLowerCase());
      hiddenIds.add(id);
    }
  }

  return buildAclBodyRedactor({
    acl,
    readableConceptIds,
    hiddenIds,
    d3HiddenTaskIds,
    isReadOnlyLive: (id) => acl.accessFor(id) === "read" || d3ReadOnlyTaskIds.has(id),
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
): Promise<AclBodyRedactor | undefined> {
  if (!hasReadOnlyAndHiddenRules(acl)) return undefined;
  if (!(await loadAclBodyRedaction(db))) return undefined;

  const revRows = await db.all<{ concept_id: string }>(
    "SELECT DISTINCT concept_id FROM concept_revisions",
  );

  const readableConceptIds = new Set<string>();
  const d3HiddenTaskIds = new Set<string>();
  const historicalReadOnlyIds = new Set<string>();
  const hiddenIds = new Set<string>();

  for (const c of rawSnapshot) {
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

  for (const row of revRows) {
    if (!acl.canRead(row.concept_id)) {
      hiddenIds.add(row.concept_id);
    }
  }

  return buildAclBodyRedactor({
    acl,
    readableConceptIds,
    hiddenIds,
    d3HiddenTaskIds,
    isReadOnlyLive: (id) => historicalReadOnlyIds.has(id),
  });
}
