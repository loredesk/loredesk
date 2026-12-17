import { LoredeskError } from "../errors.js";
import type { SqlValue } from "../storage/types.js";
import type { AclAccess, AclView } from "./matcher.js";

/** Portable SQL boolean expression with positional `?` parameters. */
export interface SqlPredicate {
  sql: string;
  params: SqlValue[];
}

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
    return { sql: "1 = 1", params: [] };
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
    return { sql: resolvedDefault === "none" ? "1 = 0" : "1 = 1", params: [] };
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
  if (idPred.sql === "1 = 1" || idPred.sql === "1 = 0") {
    return idPred;
  }

  const projPred = aclReadableIdSql(acl, "acl_t.project_id");
  return {
    sql: `(${idPred.sql}) AND NOT EXISTS (SELECT 1 FROM tasks acl_t WHERE acl_t.concept_id = ${conceptIdColumn} AND acl_t.project_id IS NOT NULL AND NOT (${projPred.sql}))`,
    params: [...idPred.params, ...projPred.params],
  };
}
