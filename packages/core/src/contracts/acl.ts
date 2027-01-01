import { Buffer } from "node:buffer";
import { z } from "zod";
import { ACL_ACCESS_LEVELS } from "../acl/matcher.js";
import { ACTOR_ROLES } from "../actors.js";

/** Access level for a path-prefix ACL rule (`none < read < write`). */
export const AclAccessSchema = z.enum(ACL_ACCESS_LEVELS);

/** Single path-prefix ACL rule returned by GET /api/v1/acl and the `actors` tool/endpoint. */
export const AclRuleSchema = z.object({
  actor: z.string(),
  prefix: z.string(),
  access: AclAccessSchema,
});

/** GET /api/v1/acl 200 response. */
export const AclListOutputSchema = z.object({
  rules: z.array(AclRuleSchema),
});

export type AclRuleOutput = z.infer<typeof AclRuleSchema>;
export type AclListOutput = z.infer<typeof AclListOutputSchema>;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Encodes an `(actor, prefix)` ACL rule key into a deterministic URL-safe identifier
 * suitable for `POST /api/v1/acl` and `DELETE /api/v1/acl/:id`.
 */
export function encodeAclRuleId(actor: string, prefix: string): string {
  return Buffer.from(JSON.stringify([actor, prefix]), "utf8").toString("base64url");
}

/**
 * Decodes a URL-safe ACL rule identifier produced by `encodeAclRuleId`.
 * Returns `null` if the string is malformed or does not decode to a 2-string tuple.
 */
export function decodeAclRuleId(id: string): { actor: string; prefix: string } | null {
  if (typeof id !== "string" || id.length === 0 || !BASE64URL_RE.test(id)) {
    return null;
  }
  try {
    const raw = Buffer.from(id, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string"
    ) {
      return null;
    }
    if (encodeAclRuleId(parsed[0], parsed[1]) !== id) {
      return null;
    }
    return { actor: parsed[0], prefix: parsed[1] };
  } catch {
    return null;
  }
}

/** POST /api/v1/actors request body (unrestricted human admin only). */
export const AdminCreateActorBodySchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(200).optional(),
  role: z.enum(ACTOR_ROLES).optional(),
  issue_token: z.boolean().optional(),
  token_label: z.string().trim().min(1).max(100).optional(),
});

/** POST /api/v1/actors/:id/tokens request body (unrestricted human admin only). */
export const AdminIssueTokenBodySchema = z.object({
  rotate: z.boolean().optional(),
});

/**
 * POST /api/v1/acl request body (unrestricted human admin only).
 * Allows empty string `""` for root default ACL rules; non-empty prefixes are validated by `normalizeAclPrefix`.
 */
export const AdminCreateAclBodySchema = z.object({
  actor: z.string().min(1),
  prefix: z.string(),
  access: AclAccessSchema,
});

/** POST /api/v1/embed request body (unrestricted human admin only). */
export const AdminEmbedBodySchema = z.object({
  limit: z.number().int().min(1).max(10_000).optional(),
  force: z.boolean().optional(),
  batch_size: z.number().int().min(1).max(256).optional(),
});

export type AdminCreateActorBody = z.infer<typeof AdminCreateActorBodySchema>;
export type AdminIssueTokenBody = z.infer<typeof AdminIssueTokenBodySchema>;
export type AdminCreateAclBody = z.infer<typeof AdminCreateAclBodySchema>;
export type AdminEmbedBody = z.infer<typeof AdminEmbedBodySchema>;
