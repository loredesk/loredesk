import { LoredeskError } from "../errors.js";
import type { SqlValue } from "../storage/types.js";
import type { AclAccess, AclView } from "./matcher.js";

export type SqlPredicateKind = "always" | "never" | "predicate";

/** Portable SQL boolean expression with positional `?` parameters. */
export interface SqlPredicate {
  kind?: SqlPredicateKind;
  sql: string;
  params: SqlValue[];
}

/**
 * Maximum ACL rule count for which compiled SQL ACL predicates are used in
 * current-state search and `loadCurrentAclVisibility`.
 *
 * Chosen from benchmarks comparing compiled SQL predicates against the pre-#107
 * JS filtering path: at <=32 rules the SQL predicate costs only a few ms more
 * than the JS path while keeping hidden rows out of JS memory, whereas SQL
 * evaluation cost and bound parameter count grow roughly linearly with rule
 * count (hitting SQLite's bind-variable limit around ~5.5k-10.9k rules) while
 * the JS path cost is independent of rule count. Above this threshold, callers
 * fall back to the pre-#107 JS path so large rule sets behave and perform like
 * `main` and never hit the SQLite variable limit.
 */
export const ACL_SQL_MAX_RULES = 32;

const SQL_COLUMN_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

function assertTrustedColumn(column: string): void {
  if (!SQL_COLUMN_RE.test(column)) {
    throw new LoredeskError("INVALID_ARGUMENT", `Invalid SQL column identifier: '${column}'`);
  }
}

function accessSqlLiteral(access: AclAccess): "'none'" | "'read'" | "'write'" {
  switch (access) {
    case "none":
      return "'none'";
    case "read":
      return "'read'";
    case "write":
      return "'write'";
    default:
      throw new LoredeskError("INVALID_ARGUMENT", `Invalid ACL access level: '${String(access)}'`);
  }
}

/**
 * Compiles an `AclView` into a portable SQL boolean predicate (standard SQL:
 * `CASE`, `substr`, `=`) that is true iff `acl.accessFor(<column>) !== "none"`.
 *
 * Mirrors `matchesAclPrefix` / `resolveAclAccess` (segment-wise, longest prefix wins).
 * `column` must be a trusted SQL column identifier from application code, never user input.
 */
export function aclReadableIdSql(acl: AclView, column: string): SqlPredicate {
  assertTrustedColumn(column);

  if (!acl.rules.some((rule) => rule.access === "none")) {
    return { kind: "always", sql: "1 = 1", params: [] };
  }

  let defaultAccess: AclAccess | undefined;
  const nonEmpty: { prefix: string; access: AclAccess }[] = [];
  for (const rule of acl.rules) {
    if (rule.prefix === "") {
      if (defaultAccess === undefined) defaultAccess = rule.access;
    } else {
      nonEmpty.push(rule);
    }
  }
  const resolvedDefault: AclAccess = defaultAccess ?? "write";

  if (nonEmpty.length === 0) {
    return resolvedDefault === "none"
      ? { kind: "never", sql: "1 = 0", params: [] }
      : { kind: "always", sql: "1 = 1", params: [] };
  }

  nonEmpty.sort((a, b) => b.prefix.length - a.prefix.length);

  const whens: string[] = [];
  const params: SqlValue[] = [];
  for (const rule of nonEmpty) {
    if (rule.prefix.endsWith("/")) {
      whens.push(`WHEN substr(${column}, 1, ?) = ? THEN ${accessSqlLiteral(rule.access)}`);
      params.push(rule.prefix.length, rule.prefix);
    } else {
      whens.push(
        `WHEN (${column} = ? OR substr(${column}, 1, ?) = ?) THEN ${accessSqlLiteral(rule.access)}`,
      );
      params.push(rule.prefix, rule.prefix.length + 1, `${rule.prefix}/`);
    }
  }

  return {
    kind: "predicate",
    sql: `CASE ${whens.join(" ")} ELSE ${accessSqlLiteral(resolvedDefault)} END <> 'none'`,
    params,
  };
}

/**
 * Compiles an `AclView` into a portable SQL boolean predicate for a live concept id
 * column, applying D3 task-project inheritance (`min(access(task), access(project))`).
 * Equivalent to `loadCurrentAclVisibility(db, acl).canReadId(id)` for live concepts.
 */
export function aclReadableConceptSql(acl: AclView, conceptIdColumn: string): SqlPredicate {
  assertTrustedColumn(conceptIdColumn);

  const idPred = aclReadableIdSql(acl, conceptIdColumn);
  if (idPred.kind === "always" || idPred.kind === "never") {
    return idPred;
  }

  const projPred = aclReadableIdSql(acl, "acl_t.project_id");
  return {
    kind: "predicate",
    sql: `(${idPred.sql}) AND NOT EXISTS (SELECT 1 FROM tasks acl_t WHERE acl_t.concept_id = ${conceptIdColumn} AND acl_t.project_id IS NOT NULL AND NOT (${projPred.sql}))`,
    params: [...idPred.params, ...projPred.params],
  };
}
