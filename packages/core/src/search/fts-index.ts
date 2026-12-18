import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { foldDiacritics } from "./fold.js";
import { normalizeText } from "./query.js";

export interface IndexedFields {
  title?: string;
  description?: string;
  tags: string[];
  body: string;
}

/** Search columns in index order; also the bm25() weight order. */
export const FTS_COLUMNS = ["id", "title", "description", "tags", "body"] as const;

/** Full-text tables fed by ChangeService. Only ChangeService calls this. */
export const FTS_TABLES: readonly string[] = ["concepts_fts", "concepts_fts_tri"];

/**
 * Splits normalized text on non-alphanumeric separators before `to_tsvector('simple', ...)`
 * so PostgreSQL's default parser does not collapse slash-delimited concept ids or URLs
 * into single `file`/`host` lexemes, matching SQLite `unicode61` and `parseQuery`.
 */
function toTsVectorText(normalized: string): string {
  return normalized.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Replaces (or with null, removes) a concept in every full-text index. */
export async function indexConcept(
  tx: Storage,
  id: string,
  fields: IndexedFields | null,
): Promise<void> {
  if (tx.dialect === "postgres") {
    if (fields === null) {
      await tx.run("DELETE FROM concept_fts WHERE concept_id = ?", [id]);
      await tx.run("DELETE FROM concept_search WHERE concept_id = ?", [id]);
      return;
    }
    await tx.run(
      `INSERT INTO concept_search (concept_id) VALUES (?) ON CONFLICT ${onConflictTarget(tx.dialect, "concept_id")} DO NOTHING RETURNING rid`,
      [id],
    );
    const idText = normalizeText(id);
    const titleText = normalizeText(fields.title ?? "");
    const descriptionText = normalizeText(fields.description ?? "");
    const tagsText = normalizeText(fields.tags.join(" "));
    const bodyText = normalizeText(fields.body);
    const fullText = [idText, titleText, descriptionText, tagsText, bodyText].join("\n");
    const tagsAndIdText = `${tagsText} ${idText}`;
    await tx.run(
      `INSERT INTO concept_fts (
         concept_id, id_text, title_text, description_text, tags_text, body_text, full_text, search_tsv
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         setweight(to_tsvector('simple', ?), 'A')
         || setweight(to_tsvector('simple', ?), 'B')
         || setweight(to_tsvector('simple', ?), 'C')
         || setweight(to_tsvector('simple', ?), 'D')
       )
       ON CONFLICT ${onConflictTarget(tx.dialect, "concept_id")} DO UPDATE SET
         id_text = excluded.id_text,
         title_text = excluded.title_text,
         description_text = excluded.description_text,
         tags_text = excluded.tags_text,
         body_text = excluded.body_text,
         full_text = excluded.full_text,
         search_tsv = excluded.search_tsv
       RETURNING concept_id`,
      [
        id,
        idText,
        titleText,
        descriptionText,
        tagsText,
        bodyText,
        fullText,
        toTsVectorText(titleText),
        toTsVectorText(descriptionText),
        toTsVectorText(tagsAndIdText),
        toTsVectorText(bodyText),
      ],
    );
    return;
  }
  const row = await tx.get<{ rid: number }>("SELECT rid FROM concept_search WHERE concept_id = ?", [
    id,
  ]);
  if (row) {
    for (const table of FTS_TABLES) {
      await tx.run(`DELETE FROM ${table} WHERE rowid = ?`, [row.rid]);
    }
  }
  if (fields === null) {
    if (row) await tx.run("DELETE FROM concept_search WHERE rid = ?", [row.rid]);
    return;
  }
  const rid =
    row?.rid ??
    (await tx.run("INSERT INTO concept_search (concept_id) VALUES (?)", [id])).lastInsertRowid;
  const values = [
    rid,
    foldDiacritics(id),
    foldDiacritics(fields.title ?? ""),
    foldDiacritics(fields.description ?? ""),
    foldDiacritics(fields.tags.join(" ")),
    foldDiacritics(fields.body),
  ];
  for (const table of FTS_TABLES) {
    await tx.run(
      `INSERT INTO ${table} (rowid, ${FTS_COLUMNS.join(", ")}) VALUES (?, ?, ?, ?, ?, ?)`,
      values,
    );
  }
}
