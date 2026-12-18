import type { Storage } from "../storage/types.js";
import { foldDiacritics } from "./fold.js";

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

/** Replaces (or with null, removes) a concept in every full-text index. */
export async function indexConcept(
  tx: Storage,
  id: string,
  fields: IndexedFields | null,
): Promise<void> {
  // PostgreSQL FTS index is deferred to #63.
  if (tx.dialect === "postgres") return;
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
