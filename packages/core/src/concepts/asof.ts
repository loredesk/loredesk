import { LoredeskError } from "../errors.js";
import { parseChangeId } from "../ids.js";
import { jsonExtractText } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { loadRevisionState } from "./revisions.js";
import type { ConceptState } from "./types.js";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T/;

/**
 * Resolves `as_of` (change id like c-193, a tag, or an ISO date) to a change id.
 * Returns 0 for a date before the first change (an empty desk).
 */
export async function resolveAsOf(db: Storage, asOf: string): Promise<number> {
  const changeId = parseChangeId(asOf);
  if (changeId !== undefined) {
    const row = await db.get("SELECT id FROM changes WHERE id = ?", [changeId]);
    if (!row)
      throw new LoredeskError("NOT_FOUND", `Change ${asOf} does not exist`, { as_of: asOf });
    return changeId;
  }
  const tag = await db.get<{ change_id: number }>("SELECT change_id FROM tags WHERE name = ?", [
    asOf,
  ]);
  if (tag) return tag.change_id;

  let cutoff: string | undefined;
  if (ISO_DATE.test(asOf) && !Number.isNaN(Date.parse(asOf))) {
    // ASSUMPTION: a bare date means the end of that day (UTC), i.e. "as it was on that day".
    cutoff = `${asOf}T23:59:59.999Z`;
  } else if (ISO_DATETIME.test(asOf) && !Number.isNaN(Date.parse(asOf))) {
    cutoff = new Date(Date.parse(asOf)).toISOString();
  }
  if (cutoff === undefined) {
    throw new LoredeskError("NOT_FOUND", `as_of '${asOf}' is not a change id, tag or ISO date`, {
      as_of: asOf,
    });
  }
  const row = await db.get<{ id: number | null }>(
    "SELECT MAX(id) AS id FROM changes WHERE at <= ?",
    [cutoff],
  );
  return row?.id ?? 0;
}

export interface HistoricalConcept {
  id: string;
  state: ConceptState;
  version: number;
  change_id: number;
  at: string;
  author: string | null;
}

/**
 * Effective author returned on read for a revision: uses `content_author` (falling back
 * to `changes.actor`), except for revert changes (`kind = 'revert'`) which keep the reverter
 * (`changes.actor`) as the displayed author.
 */
export function effectiveReadAuthor(row: {
  content_author: string | null;
  actor: string | null;
  kind: string;
}): string | null {
  return row.kind === "revert" ? row.actor : (row.content_author ?? row.actor);
}

/** Resolves the read author for a specific `(concept_id, version)` revision. */
export async function readAuthorOfRevision(
  db: Storage,
  id: string,
  version: number,
  fallbackAuthor: string | null,
): Promise<string | null> {
  const rev = await db.get<{
    content_author: string | null;
    actor: string | null;
    kind: string;
  }>(
    `SELECT r.content_author, c.actor, c.kind
     FROM concept_revisions r
     JOIN changes c ON c.id = r.change_id
     WHERE r.concept_id = ? AND r.version = ?`,
    [id, version],
  );
  if (!rev) return fallbackAuthor;
  return effectiveReadAuthor(rev);
}

/** One concept as of a change; undefined when it did not exist or was deleted. */
export async function conceptAt(
  db: Storage,
  id: string,
  changeId: number,
): Promise<HistoricalConcept | undefined> {
  const row = await db.get<{
    version: number;
    change_id: number;
    at: string;
    actor: string | null;
    content_author: string | null;
    kind: string;
  }>(
    `SELECT r.version, r.change_id, c.at, c.actor, r.content_author, c.kind FROM concept_revisions r
     JOIN changes c ON c.id = r.change_id
     WHERE r.concept_id = ? AND r.change_id <= ? ORDER BY r.version DESC LIMIT 1`,
    [id, changeId],
  );
  if (!row) return undefined;
  const state = await loadRevisionState(db, id, row.version);
  if (!state) return undefined;
  return {
    id,
    state,
    version: row.version,
    change_id: row.change_id,
    at: row.at,
    author: effectiveReadAuthor(row),
  };
}

/** Every concept that existed as of a change, ordered by id. */
export async function conceptsAt(db: Storage, changeId: number): Promise<HistoricalConcept[]> {
  const rows = await db.all<{ concept_id: string }>(
    `SELECT DISTINCT concept_id FROM concept_revisions WHERE change_id <= ? ORDER BY concept_id`,
    [changeId],
  );
  const out: HistoricalConcept[] = [];
  for (const row of rows) {
    const concept = await conceptAt(db, row.concept_id, changeId);
    if (concept) out.push(concept);
  }
  return out;
}

/**
 * Latest non-draft revision of one concept (now, or as of `changeId`).
 * Returns undefined if the concept has no non-draft revision or if its latest
 * non-draft revision is a tombstone (deleted).
 */
export async function publicConceptAt(
  db: Storage,
  id: string,
  changeId?: number,
): Promise<HistoricalConcept | undefined> {
  const snapshotStatus = jsonExtractText(db.dialect, "r.snapshot", "status");
  const row =
    changeId !== undefined
      ? await db.get<{
          version: number;
          change_id: number;
          snapshot: string | null;
          at: string;
          actor: string | null;
          content_author: string | null;
          kind: string;
        }>(
          `SELECT r.version, r.change_id, r.snapshot, c.at, c.actor, r.content_author, c.kind
           FROM concept_revisions r
           JOIN changes c ON c.id = r.change_id
           WHERE r.concept_id = ?
             AND r.change_id <= ?
             AND (r.snapshot IS NULL OR COALESCE(${snapshotStatus}, 'published') <> 'draft')
           ORDER BY r.version DESC LIMIT 1`,
          [id, changeId],
        )
      : await db.get<{
          version: number;
          change_id: number;
          snapshot: string | null;
          at: string;
          actor: string | null;
          content_author: string | null;
          kind: string;
        }>(
          `SELECT r.version, r.change_id, r.snapshot, c.at, c.actor, r.content_author, c.kind
           FROM concept_revisions r
           JOIN changes c ON c.id = r.change_id
           WHERE r.concept_id = ?
             AND (r.snapshot IS NULL OR COALESCE(${snapshotStatus}, 'published') <> 'draft')
           ORDER BY r.version DESC LIMIT 1`,
          [id],
        );
  if (!row || row.snapshot === null) return undefined;
  const state = await loadRevisionState(db, id, row.version);
  if (!state || state.status === "draft") return undefined;
  return {
    id,
    state,
    version: row.version,
    change_id: row.change_id,
    at: row.at,
    author: effectiveReadAuthor(row),
  };
}

/** Every publicly visible (non-draft) concept as of a change, ordered by id. */
export async function publicConceptsAt(
  db: Storage,
  changeId: number,
): Promise<HistoricalConcept[]> {
  const snapshotStatus = jsonExtractText(db.dialect, "snapshot", "status");
  const rows = await db.all<{ concept_id: string }>(
    `SELECT DISTINCT concept_id
     FROM concept_revisions
     WHERE change_id <= ?
       AND snapshot IS NOT NULL
       AND COALESCE(${snapshotStatus}, 'published') <> 'draft'
     ORDER BY concept_id`,
    [changeId],
  );
  const out: HistoricalConcept[] = [];
  for (const row of rows) {
    const concept = await publicConceptAt(db, row.concept_id, changeId);
    if (concept) out.push(concept);
  }
  return out;
}

/**
 * Finds concepts whose latest row in `concepts` is a draft, but which have an earlier
 * non-draft (published or archived) revision that should still be visible publicly.
 */
export async function fallbackPublicConcepts(db: Storage): Promise<HistoricalConcept[]> {
  const draftRows = await db.all<{ id: string }>(
    "SELECT id FROM concepts WHERE status = 'draft' ORDER BY id",
  );
  const out: HistoricalConcept[] = [];
  for (const row of draftRows) {
    const fallback = await publicConceptAt(db, row.id);
    if (fallback) out.push(fallback);
  }
  return out;
}
