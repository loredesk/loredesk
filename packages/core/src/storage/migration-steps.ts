import { loadRevisionStateKeysUpTo } from "../concepts/revisions.js";
import { ensureDeskId } from "./desk-id.js";
import type { Storage } from "./types.js";

export type MigrationStep = (tx: Storage, now: () => string) => Promise<void>;

interface ConceptRevisionMetaRow {
  version: number;
  change_id: number;
  content_author: string | null;
  actor: string | null;
  kind: string;
  message: string | null;
  reverts: number | null;
}

interface StateCandidates {
  /** Resolved `content_author` of the earliest earlier revision with this state. */
  earliestAuthor: string | null;
  /** Resolved `content_author` of the earliest earlier human-authored revision with this state. */
  earliestHumanAuthor?: string;
}

function isHumanActor(actor: string | null | undefined): actor is string {
  return typeof actor === "string" && actor.startsWith("human:");
}

/**
 * Strictly parses the default `"revert <conceptId>@<version>"` message emitted by
 * `ChangeService.revert`. Returns `undefined` for custom `--log` messages, mismatched
 * concept ids, or non-positive/non-decimal version tokens.
 */
function parseDefaultVersionRevertTarget(
  message: string | null,
  conceptId: string,
): number | undefined {
  if (message === null) return undefined;
  const prefix = `revert ${conceptId}@`;
  if (!message.startsWith(prefix)) return undefined;
  const rawVersion = message.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(rawVersion)) return undefined;
  const version = Number(rawVersion);
  return Number.isSafeInteger(version) ? version : undefined;
}

/**
 * Post-SQL step for `010_content_author`: resolves `concept_revisions.content_author`
 * across pre-upgrade revert revisions (including revert-of-revert chains) so human-edit
 * protection follows the restored content's author rather than the reverter. Any ambiguity
 * errs conservatively toward human protection.
 *
 * Resolution rules (processed per concept in ascending version order, reading only the
 * already-resolved `content_author` of earlier revisions and the immutable `changes.actor`):
 *
 * - `c-<n>` reverts (`changes.reverts IS NOT NULL`): deterministically restore version
 *   `(MIN(version) of that concept in the reverted change) - 1`. When `min_v - 1 == 0`,
 *   the reverted change created the concept and the revert deletes it (tombstone): keep the
 *   revert actor (`changes.actor`), matching post-010 `ChangeService.revert()` runtime
 *   behaviour (and a tombstoned concept cannot be targeted by sleep ops anyway).
 * - `<id>@<v>` reverts (`changes.reverts IS NULL`):
 *   1. Default message: if `changes.message` parses strictly as `"revert " + conceptId + "@" + v`
 *      where `v` exists for this concept, `v < current version`, and the reconstructed state
 *      of `v` equals this revision's state (tombstone matching tombstone), take `v` as the target.
 *   2. Unknown target (custom `--log` or Rule 1 check failed) with at least one identical
 *      earlier revision: if ANY identical earlier candidate has a human `content_author`
 *      (`human:*`), choose the earliest human candidate; otherwise choose the earliest
 *      identical candidate.
 * - Fallback (no matching target — empty candidate set for `<id>@<v>`, or `c-<n>` whose
 *   reverted change did not touch this concept / lacks a valid `min_v - 1`, excluding the
 *   `min_v - 1 == 0` creation-delete tombstone above):
 *   3. If the revert actor (`changes.actor`) is not a `human:*` actor and ANY earlier
 *      revision of this concept has a human `content_author`, set `content_author` to the
 *      earliest such human author so human content stays protected. Otherwise keep the
 *      revert actor (`changes.actor`).
 *
 * Processes one concept at a time in ascending version order so chains resolve in a single
 * pass, revision states are reconstructed at most once per concept (and only for concepts
 * with `<id>@<v>` reverts), memory per concept stays O(revisions), and re-running is strictly
 * idempotent because revert resolution depends on `changes.actor` rather than mutated
 * `concept_revisions.content_author`.
 */
export async function backfillContentAuthorReverts(tx: Storage): Promise<void> {
  const concepts = await tx.all<{ concept_id: string }>(
    `SELECT DISTINCT r.concept_id
     FROM concept_revisions r
     JOIN changes c ON c.id = r.change_id
     WHERE c.kind = 'revert'
     ORDER BY r.concept_id`,
  );

  for (const { concept_id: conceptId } of concepts) {
    const revs = await tx.all<ConceptRevisionMetaRow>(
      `SELECT r.version, r.change_id, r.content_author, c.actor, c.kind, c.message, c.reverts
       FROM concept_revisions r
       JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = ?
       ORDER BY r.version ASC`,
      [conceptId],
    );

    const minVersionByChange = new Map<number, number>();
    let maxVersionTargetRevert: number | undefined;
    for (const rev of revs) {
      if (!minVersionByChange.has(rev.change_id)) {
        minVersionByChange.set(rev.change_id, rev.version);
      }
      if (rev.kind === "revert" && rev.reverts === null) {
        maxVersionTargetRevert = rev.version;
      }
    }

    const stateKeys =
      maxVersionTargetRevert !== undefined
        ? await loadRevisionStateKeysUpTo(tx, conceptId, maxVersionTargetRevert)
        : undefined;
    const candidatesByStateKey = new Map<string | null, StateCandidates>();
    const contentAuthorByVersion = new Map<number, string | null>();
    let earliestHumanAuthor: string | undefined;

    for (const rev of revs) {
      let resolvedAuthor: string | null;

      if (rev.kind !== "revert") {
        resolvedAuthor = rev.content_author;
      } else {
        let matched = false;
        let isCreationDeleteRevert = false;
        resolvedAuthor = rev.actor;

        if (rev.reverts !== null) {
          const minVersion = minVersionByChange.get(rev.reverts);
          if (minVersion === 1) {
            // Reverted change created this concept (`min_v - 1 == 0`); keep revert actor.
            isCreationDeleteRevert = true;
          } else if (minVersion !== undefined && minVersion > 1) {
            const candidate = minVersion - 1;
            if (candidate < rev.version && contentAuthorByVersion.has(candidate)) {
              resolvedAuthor = contentAuthorByVersion.get(candidate) ?? null;
              matched = true;
            }
          }
        } else if (stateKeys?.has(rev.version)) {
          const key = stateKeys.get(rev.version) ?? null;
          const parsedTarget = parseDefaultVersionRevertTarget(rev.message, conceptId);
          if (
            parsedTarget !== undefined &&
            parsedTarget < rev.version &&
            contentAuthorByVersion.has(parsedTarget) &&
            stateKeys.has(parsedTarget) &&
            stateKeys.get(parsedTarget) === key
          ) {
            resolvedAuthor = contentAuthorByVersion.get(parsedTarget) ?? null;
            matched = true;
          } else {
            const candidates = candidatesByStateKey.get(key);
            if (candidates !== undefined) {
              resolvedAuthor = candidates.earliestHumanAuthor ?? candidates.earliestAuthor;
              matched = true;
            }
          }
        }

        if (
          !matched &&
          !isCreationDeleteRevert &&
          !isHumanActor(rev.actor) &&
          earliestHumanAuthor !== undefined
        ) {
          resolvedAuthor = earliestHumanAuthor;
        }

        if (resolvedAuthor !== rev.content_author) {
          await tx.run(
            "UPDATE concept_revisions SET content_author = ? WHERE concept_id = ? AND version = ?",
            [resolvedAuthor, conceptId, rev.version],
          );
        }
      }

      contentAuthorByVersion.set(rev.version, resolvedAuthor);
      if (earliestHumanAuthor === undefined && isHumanActor(resolvedAuthor)) {
        earliestHumanAuthor = resolvedAuthor;
      }
      if (stateKeys?.has(rev.version)) {
        const key = stateKeys.get(rev.version) ?? null;
        const existing = candidatesByStateKey.get(key);
        if (existing === undefined) {
          candidatesByStateKey.set(key, {
            earliestAuthor: resolvedAuthor,
            ...(isHumanActor(resolvedAuthor) ? { earliestHumanAuthor: resolvedAuthor } : {}),
          });
        } else if (existing.earliestHumanAuthor === undefined && isHumanActor(resolvedAuthor)) {
          existing.earliestHumanAuthor = resolvedAuthor;
        }
      }
    }
  }
}

/**
 * Post-SQL step for `016_desk_id`: generates and persists a random opaque `desk_id`
 * in `desk_settings` inside the migration transaction.
 */
export async function populateDeskId(tx: Storage, now: () => string): Promise<void> {
  await ensureDeskId(tx, { now });
}

/** Programmatic post-SQL migration steps keyed by migration id, run inside the same transaction. */
export const MIGRATION_STEPS: Readonly<Record<string, MigrationStep>> = {
  "010_content_author": backfillContentAuthorReverts,
  "016_desk_id": populateDeskId,
};
