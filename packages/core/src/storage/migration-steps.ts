import { loadRevisionStateKeysUpTo } from "../concepts/revisions.js";
import type { Storage } from "./types.js";

export type MigrationStep = (tx: Storage) => Promise<void>;

interface ConceptRevisionMetaRow {
  version: number;
  change_id: number;
  content_author: string | null;
  kind: string;
  reverts: number | null;
}

/**
 * Post-SQL step for `010_content_author`: resolves `concept_revisions.content_author`
 * across pre-upgrade revert revisions (including revert-of-revert chains) so human-edit
 * protection follows the restored content's author rather than the reverter.
 *
 * - `c-<n>` reverts (`changes.reverts IS NOT NULL`): the runtime restored version
 *   `(MIN(version) of that concept in the reverted change) - 1`. When that is 0, the
 *   reverted change created the concept and the revert deleted it (tombstone).
 * - `<id>@<version>` reverts (`changes.reverts IS NULL`): target version is not stored
 *   in a column and `changes.message` may be overridden by `--log`, so we match against
 *   the latest earlier revision of the same concept with an identical reconstructed state
 *   (frontmatter + body, or tombstone).
 * - Fallback: when a revert deletes a created concept (`min_v - 1 == 0`) or no restored
 *   revision can be matched (missing target or no identical earlier state), keep the
 *   existing `content_author` (the revert actor set by the SQL step).
 *
 * Processes one concept at a time in ascending version order so chains resolve in a
 * single pass, revision states are reconstructed at most once per concept, and re-running
 * is idempotent.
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
      `SELECT r.version, r.change_id, r.content_author, c.kind, c.reverts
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
    const latestVersionByStateKey = new Map<string | null, number>();
    const contentAuthorByVersion = new Map<number, string | null>();

    for (const rev of revs) {
      let resolvedAuthor = rev.content_author;

      if (rev.kind === "revert") {
        let restoredVersion: number | undefined;
        if (rev.reverts !== null) {
          const minVersion = minVersionByChange.get(rev.reverts);
          if (minVersion !== undefined && minVersion > 1) {
            const candidate = minVersion - 1;
            if (candidate < rev.version && contentAuthorByVersion.has(candidate)) {
              restoredVersion = candidate;
            }
          }
        } else if (stateKeys?.has(rev.version)) {
          const key = stateKeys.get(rev.version) ?? null;
          const matched = latestVersionByStateKey.get(key);
          if (matched !== undefined && contentAuthorByVersion.has(matched)) {
            restoredVersion = matched;
          }
        }

        if (restoredVersion !== undefined) {
          resolvedAuthor = contentAuthorByVersion.get(restoredVersion) ?? null;
        }

        if (resolvedAuthor !== rev.content_author) {
          await tx.run(
            "UPDATE concept_revisions SET content_author = ? WHERE concept_id = ? AND version = ?",
            [resolvedAuthor, conceptId, rev.version],
          );
        }
      }

      contentAuthorByVersion.set(rev.version, resolvedAuthor);
      if (stateKeys?.has(rev.version)) {
        latestVersionByStateKey.set(stateKeys.get(rev.version) ?? null, rev.version);
      }
    }
  }
}

/** Programmatic post-SQL migration steps keyed by migration id, run inside the same transaction. */
export const MIGRATION_STEPS: Readonly<Record<string, MigrationStep>> = {
  "010_content_author": backfillContentAuthorReverts,
};
