import { z } from "zod";
import { ACL_ACCESS_LEVELS } from "../acl/matcher.js";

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
