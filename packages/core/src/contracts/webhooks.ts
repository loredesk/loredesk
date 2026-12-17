import { z } from "zod";
import { EVENT_KINDS } from "./common.js";

/** Allowed event kind filters on a webhook subscription: `"*"` or any documented event kind. */
export const WEBHOOK_KINDS = ["*", ...EVENT_KINDS] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];
export const WebhookKindSchema = z.enum(WEBHOOK_KINDS);

/** Minimum and maximum length for caller-supplied webhook HMAC signing secrets. */
export const WEBHOOK_SECRET_MIN_LENGTH = 16;
export const WEBHOOK_SECRET_MAX_LENGTH = 512;

/** POST /api/v1/webhooks request body. */
export const WebhookCreateInputSchema = z
  .object({
    url: z.string().min(1).max(2048).describe("Target http(s) URL for webhook POST deliveries"),
    kinds: z
      .array(WebhookKindSchema)
      .min(1)
      .max(WEBHOOK_KINDS.length)
      .optional()
      .describe("Event kinds to subscribe to, or ['*'] for all events (default ['*'])"),
    secret: z
      .string()
      .min(WEBHOOK_SECRET_MIN_LENGTH)
      .max(WEBHOOK_SECRET_MAX_LENGTH)
      .optional()
      .describe(
        "HMAC-SHA256 signing secret (16-512 characters; generated with crypto random bytes if omitted)",
      ),
  })
  .strict();

/** POST /api/v1/webhooks 201 response (the ONLY response that ever includes `secret`). */
export const WebhookCreateOutputSchema = z.object({
  id: z.string(),
  url: z.string(),
  kinds: z.array(WebhookKindSchema),
  created_at: z.string(),
  secret: z.string(),
});

/** Single webhook summary returned by GET /api/v1/webhooks (never includes `secret`). */
export const WebhookSummarySchema = z.object({
  id: z.string(),
  url: z.string(),
  kinds: z.array(WebhookKindSchema),
  created_by: z.string(),
  created_at: z.string(),
  disabled: z.boolean(),
  disabled_at: z.string().optional(),
  disabled_reason: z.string().optional(),
  consecutive_failures: z.number().int().nonnegative(),
  last_error: z.string().optional(),
});

/** GET /api/v1/webhooks 200 response. */
export const WebhookListOutputSchema = z.object({
  webhooks: z.array(WebhookSummarySchema),
});

/** DELETE /api/v1/webhooks/{id} 200 response. */
export const WebhookDeleteOutputSchema = z.object({
  id: z.string(),
  deleted: z.literal(true),
});

/** PATCH /api/v1/webhooks/{id} request body (re-enable only). */
export const WebhookPatchInputSchema = z
  .object({
    enabled: z.literal(true).describe("Must be true to re-enable the webhook"),
  })
  .strict();

/** JSON body POSTed to webhook receivers. */
export const WebhookDeliveryBodySchema = z.object({
  seq: z.number().int().positive(),
  at: z.string(),
  kind: z.string(),
  actor: z.string().nullable(),
  concept_id: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
});

export type WebhookCreateContractInput = z.infer<typeof WebhookCreateInputSchema>;
export type WebhookCreateContractOutput = z.infer<typeof WebhookCreateOutputSchema>;
export type WebhookPatchContractInput = z.infer<typeof WebhookPatchInputSchema>;
export type WebhookSummaryOutput = z.infer<typeof WebhookSummarySchema>;
export type WebhookListOutput = z.infer<typeof WebhookListOutputSchema>;
export type WebhookDeleteOutput = z.infer<typeof WebhookDeleteOutputSchema>;
export type WebhookDeliveryBody = z.infer<typeof WebhookDeliveryBodySchema>;
