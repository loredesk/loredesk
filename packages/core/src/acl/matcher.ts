import { LoredeskError } from "../errors.js";
import { MAX_CONCEPT_ID_LENGTH, validateConceptId } from "../ids.js";

/** Reserved actor id representing anonymous visitors in `public-read` mode. */
export const ANONYMOUS_ACL_ACTOR = "agent:anonymous";

/** Access levels in ascending privilege order (`none < read < write`). */
export const ACL_ACCESS_LEVELS = ["none", "read", "write"] as const;
export type AclAccess = (typeof ACL_ACCESS_LEVELS)[number];

export interface AclRule {
  actor: string;
  prefix: string;
  access: AclAccess;
}

export interface AclView {
  readonly actor: string;
  readonly rules: readonly AclRule[];
  accessFor(conceptId: string): AclAccess;
  canRead(conceptId: string): boolean;
  canWrite(conceptId: string): boolean;
}

const ACCESS_RANK: Record<AclAccess, number> = {
  none: 0,
  read: 1,
  write: 2,
};

export function isAclAccess(value: string): value is AclAccess {
  return (ACL_ACCESS_LEVELS as readonly string[]).includes(value);
}

/** Validates an ACL access level (`none`, `read`, or `write`). Throws `INVALID_ARGUMENT`. */
export function validateAclAccess(value: string): AclAccess {
  if (!isAclAccess(value)) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `Invalid ACL access level: '${value}' (expected 'none', 'read', or 'write')`,
      { access: value },
    );
  }
  return value;
}

/**
 * Validates and normalizes an ACL concept-id prefix.
 *
 * Allowed forms:
 * - `""` (empty string): matches every concept id in the desk.
 * - A valid concept id (e.g. `"family/routines"`): matches that exact id and descendants (`"family/routines/..."`).
 * - A valid concept id with a single trailing `"/"` (e.g. `"finance/"`): matches descendants (`"finance/..."`).
 *
 * Leading slashes, double slashes, whitespace, uppercase, `.md`, reserved segments (`index`, `log`),
 * and oversized strings are rejected with `INVALID_ID` / `RESERVED_ID`.
 */
export function normalizeAclPrefix(raw: string): string {
  if (typeof raw !== "string") {
    throw new LoredeskError("INVALID_ID", "ACL prefix must be a string");
  }
  if (raw === "") return "";
  if (raw.length > MAX_CONCEPT_ID_LENGTH) {
    throw new LoredeskError(
      "INVALID_ID",
      `ACL prefix must be at most ${MAX_CONCEPT_ID_LENGTH} characters`,
      { prefix: raw },
    );
  }
  if (raw.startsWith("/")) {
    throw new LoredeskError("INVALID_ID", "ACL prefix must not start with '/'", { prefix: raw });
  }
  const hasTrailingSlash = raw.endsWith("/");
  const stem = hasTrailingSlash ? raw.slice(0, -1) : raw;
  if (stem === "" || stem.endsWith("/")) {
    throw new LoredeskError(
      "INVALID_ID",
      "ACL prefix must be '' or valid lowercase concept-id segments optionally ending with '/'",
      { prefix: raw },
    );
  }
  validateConceptId(stem);
  return raw;
}

/**
 * Segment-wise prefix matcher on concept ids (D2):
 * - `""` matches every concept id.
 * - `"finance/"` (with trailing slash) matches `"finance/x"` and deeper, NOT `"finance"` or `"finance-old/x"`.
 * - `"family/routines"` (no trailing slash) matches `"family/routines"` and `"family/routines/..."`, NOT `"family/routines-old"`.
 */
export function matchesAclPrefix(conceptId: string, prefix: string): boolean {
  if (prefix === "") return true;
  if (prefix.endsWith("/")) return conceptId.startsWith(prefix);
  return conceptId === prefix || conceptId.startsWith(`${prefix}/`);
}

export function aclAccessRank(access: AclAccess): number {
  return ACCESS_RANK[access];
}

export function minAclAccess(a: AclAccess, b: AclAccess): AclAccess {
  return ACCESS_RANK[a] <= ACCESS_RANK[b] ? a : b;
}

export function aclAllowsRead(access: AclAccess): boolean {
  return access !== "none";
}

export function aclAllowsWrite(access: AclAccess): boolean {
  return access === "write";
}

/**
 * Resolves access for `conceptId` from a rule list using longest-matching-prefix-wins (D2).
 * Returns `"write"` when no rule matches.
 */
export function resolveAclAccess(
  rules: readonly Pick<AclRule, "prefix" | "access">[],
  conceptId: string,
): AclAccess {
  let bestLength = -1;
  let bestAccess: AclAccess = "write";
  for (const rule of rules) {
    if (rule.prefix.length > bestLength && matchesAclPrefix(conceptId, rule.prefix)) {
      bestLength = rule.prefix.length;
      bestAccess = rule.access;
    }
  }
  return bestAccess;
}

/**
 * Builds an immutable `AclView` for an actor from its stored rules.
 * Lookups scan rules pre-sorted by descending prefix length so the first match is the longest.
 */
export function createAclView(actor: string, rules: readonly AclRule[]): AclView {
  const orderedRules: readonly AclRule[] = Object.freeze(
    [...rules]
      .sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0))
      .map((r) => Object.freeze({ actor: r.actor, prefix: r.prefix, access: r.access })),
  );
  const byLongestPrefix = [...orderedRules].sort((a, b) => b.prefix.length - a.prefix.length);

  const accessFor = (conceptId: string): AclAccess => {
    for (const rule of byLongestPrefix) {
      if (matchesAclPrefix(conceptId, rule.prefix)) {
        return rule.access;
      }
    }
    return "write";
  };

  return {
    actor,
    rules: orderedRules,
    accessFor,
    canRead: (conceptId: string) => aclAllowsRead(accessFor(conceptId)),
    canWrite: (conceptId: string) => aclAllowsWrite(accessFor(conceptId)),
  };
}

/**
 * Computes effective access for a task concept per D3:
 * `min(accessFor(taskId), accessFor(projectId))` when `projectId` is present;
 * otherwise `accessFor(taskId)`. When `acl` is `null` (fast path), returns `"write"`.
 */
export function effectiveTaskAccess(
  acl: AclView | null,
  taskId: string,
  projectId: string | null | undefined,
): AclAccess {
  if (acl === null) return "write";
  const taskAccess = acl.accessFor(taskId);
  if (!projectId) return taskAccess;
  return minAclAccess(taskAccess, acl.accessFor(projectId));
}

export function canReadTask(
  acl: AclView | null,
  taskId: string,
  projectId: string | null | undefined,
): boolean {
  return aclAllowsRead(effectiveTaskAccess(acl, taskId, projectId));
}

export function canWriteTask(
  acl: AclView | null,
  taskId: string,
  projectId: string | null | undefined,
): boolean {
  return aclAllowsWrite(effectiveTaskAccess(acl, taskId, projectId));
}
