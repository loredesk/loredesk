import type { Dialect } from "./types.js";

export type { Dialect };

const JSON_SEGMENT_RE = /^[a-zA-Z0-9_]+$/;
const SQL_ALIAS_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function parseJsonPathSegments(path: string | readonly string[]): string[] {
  const segments =
    typeof path === "string"
      ? (path.startsWith("$.") ? path.slice(2) : path).split(".")
      : [...path];

  if (segments.length === 0) {
    throw new Error("JSON path must contain at least one segment");
  }

  for (const segment of segments) {
    if (!JSON_SEGMENT_RE.test(segment)) {
      throw new Error(`Invalid JSON path segment: ${JSON.stringify(segment)}`);
    }
  }

  return segments;
}

/**
 * Extracts a JSON object field as text across SQLite and PostgreSQL.
 *
 * Both SQLite `json_extract` and PostgreSQL `->>` / `#>>` return SQL `NULL`
 * when the target key is missing OR holds JSON `null`, so `IS NOT NULL` checks
 * behave identically across both engines.
 */
export function jsonExtractText(
  dialect: Dialect,
  column: string,
  path: string | readonly string[],
): string {
  const segments = parseJsonPathSegments(path);
  if (dialect === "sqlite") {
    return `json_extract(${column}, '$.${segments.join(".")}')`;
  }
  if (segments.length === 1) {
    return `((${column})::jsonb ->> '${segments[0]}')`;
  }
  return `((${column})::jsonb #>> '{${segments.join(",")}}')`;
}

/**
 * Returns a `FROM` clause fragment and value reference for iterating text
 * elements of a JSON array column.
 */
export function jsonArrayElements(
  dialect: Dialect,
  column: string,
  alias = "_je",
): { from: string; value: string } {
  if (!SQL_ALIAS_RE.test(alias)) {
    throw new Error(`Invalid SQL alias: ${JSON.stringify(alias)}`);
  }
  if (dialect === "sqlite") {
    return {
      from: `json_each(${column}) AS ${alias}`,
      value: `${alias}.value`,
    };
  }
  return {
    from: `jsonb_array_elements_text((${column})::jsonb) AS ${alias}(value)`,
    value: `${alias}.value`,
  };
}

/**
 * Predicate checking whether a JSON array column contains `valueExpr`.
 */
export function jsonArrayContains(dialect: Dialect, column: string, valueExpr = "?"): string {
  const { from, value } = jsonArrayElements(dialect, column);
  return `EXISTS (SELECT 1 FROM ${from} WHERE ${value} = ${valueExpr})`;
}

/**
 * Case-insensitive LIKE predicate (`LIKE` on SQLite, `ILIKE` on PostgreSQL).
 */
export function likeInsensitive(
  dialect: Dialect,
  column: string,
  patternExpr = "?",
  escapeChar?: string,
): string {
  const op = dialect === "postgres" ? "ILIKE" : "LIKE";
  if (escapeChar === undefined) {
    return `${column} ${op} ${patternExpr}`;
  }
  if (escapeChar.length !== 1 || escapeChar === "'") {
    throw new Error(`Invalid LIKE escape character: ${JSON.stringify(escapeChar)}`);
  }
  return `${column} ${op} ${patternExpr} ESCAPE '${escapeChar}'`;
}

/**
 * Ordering column for `links` rows (`rowid` in SQLite, `ord` in PostgreSQL).
 */
export function linksOrderColumn(dialect: Dialect): "rowid" | "ord" {
  return dialect === "postgres" ? "ord" : "rowid";
}

/**
 * 1-based substring position (`instr` in SQLite, `strpos` in PostgreSQL).
 */
export function stringPosition(dialect: Dialect, haystack: string, needle: string): string {
  return dialect === "postgres"
    ? `strpos(${haystack}, ${needle})`
    : `instr(${haystack}, ${needle})`;
}

/**
 * UTF-8 byte length of a text expression.
 */
export function utf8ByteLength(dialect: Dialect, expr: string): string {
  return dialect === "postgres" ? `octet_length(${expr})` : `LENGTH(CAST(${expr} AS BLOB))`;
}

/**
 * Integer sum defaulting to 0. Casting back to BIGINT ensures PostgreSQL's
 * `SUM(BIGINT)` (which returns `NUMERIC`) triggers the pool's `int8` parser
 * and yields a JavaScript `number`.
 */
export function sumInt(_dialect: Dialect, expr: string): string {
  return `CAST(COALESCE(SUM(${expr}), 0) AS BIGINT)`;
}

/**
 * Formats an `ON CONFLICT (...)` target column list across SQLite and PostgreSQL.
 *
 * PostgreSQL's multi-tenant schema (`018_multi_tenant_rls`) prefixes every PRIMARY KEY
 * and UNIQUE constraint with `tenant_id`, so explicit conflict targets prepend
 * `tenant_id` on PostgreSQL while leaving SQLite targets unchanged.
 */
export function onConflictTarget(dialect: Dialect, ...columns: readonly string[]): string {
  if (columns.length === 0) {
    throw new Error("ON CONFLICT target must contain at least one column");
  }
  const cols = dialect === "postgres" ? ["tenant_id", ...columns] : columns;
  return `(${cols.join(", ")})`;
}
