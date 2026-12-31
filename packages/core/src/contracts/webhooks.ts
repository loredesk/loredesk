import { z } from "zod";
import { EVENT_KINDS } from "./common.js";

/** Allowed event kind filters on a webhook subscription: `"*"` or any documented event kind. */
export const WEBHOOK_KINDS = ["*", ...EVENT_KINDS] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];
export const WebhookKindSchema = z.enum(WEBHOOK_KINDS);

/** Supported outbound webhook payload formats. */
export const WEBHOOK_CHANNELS = [
  "generic",
  "slack",
  "discord",
  "telegram",
  "ntfy",
  "email",
] as const;
export type WebhookChannel = (typeof WEBHOOK_CHANNELS)[number];
export const WebhookChannelSchema = z.enum(WEBHOOK_CHANNELS);

/** Supported outbound webhook event filtering modes. */
export const WEBHOOK_FILTER_MODES = ["all", "blocking_human"] as const;
export type WebhookFilterMode = (typeof WEBHOOK_FILTER_MODES)[number];
export const WebhookFilterModeSchema = z.enum(WEBHOOK_FILTER_MODES);

/** Delivery queue row status values. */
export const WEBHOOK_DELIVERY_STATUSES = ["pending", "delivering", "delivered", "failed"] as const;
export const WebhookDeliveryStatusSchema = z.enum(WEBHOOK_DELIVERY_STATUSES);

/** Minimum and maximum length for caller-supplied webhook HMAC signing secrets. */
export const WEBHOOK_SECRET_MIN_LENGTH = 16;
export const WEBHOOK_SECRET_MAX_LENGTH = 512;

/** POST /api/v1/webhooks request body. */
export const WebhookCreateInputSchema = z
  .object({
    url: z
      .string()
      .min(1)
      .max(2048)
      .describe(
        "Target http(s) URL for webhook POST deliveries (or smtp(s):// URL for email channel)",
      ),
    kinds: z
      .array(WebhookKindSchema)
      .min(1)
      .max(WEBHOOK_KINDS.length)
      .optional()
      .describe(
        "Event kinds to subscribe to, or ['*'] for all events (defaults to ['task.created', 'task.assigned'] when filter_mode is 'blocking_human', else ['*'])",
      ),
    secret: z
      .string()
      .min(WEBHOOK_SECRET_MIN_LENGTH)
      .max(WEBHOOK_SECRET_MAX_LENGTH)
      .optional()
      .describe(
        "HMAC-SHA256 signing secret or Discord Ed25519 public key (16-512 characters; generated with crypto random bytes if omitted)",
      ),
    channel: WebhookChannelSchema.optional().describe(
      "Payload format: 'generic' (default), 'slack', 'discord', 'telegram', 'ntfy', or 'email'",
    ),
    filter_mode: WebhookFilterModeSchema.optional().describe(
      "Event filter mode: 'all' (default) or 'blocking_human' (only blocking tasks assigned to human:* actors)",
    ),
  })
  .strict();

/** POST /api/v1/webhooks 201 response (the ONLY response that ever includes `secret`). */
export const WebhookCreateOutputSchema = z.object({
  id: z.string(),
  url: z.string(),
  kinds: z.array(WebhookKindSchema),
  channel: WebhookChannelSchema,
  filter_mode: WebhookFilterModeSchema,
  created_at: z.string(),
  secret: z.string(),
});

/** Single webhook summary returned by GET /api/v1/webhooks (never includes `secret`). */
export const WebhookSummarySchema = z.object({
  id: z.string(),
  url: z.string(),
  kinds: z.array(WebhookKindSchema),
  channel: WebhookChannelSchema,
  filter_mode: WebhookFilterModeSchema,
  has_secret: z.literal(true),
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

/** Single webhook delivery queue record returned by GET /api/v1/webhooks/{id}/deliveries. */
export const WebhookDeliverySchema = z.object({
  id: z.string(),
  webhook_id: z.string(),
  event_seq: z.number().int().positive(),
  attempts: z.number().int().nonnegative(),
  next_attempt_at: z.string(),
  status: WebhookDeliveryStatusSchema,
  last_error: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

/** GET /api/v1/webhooks/{id}/deliveries 200 response. */
export const WebhookDeliveryListOutputSchema = z.object({
  deliveries: z.array(WebhookDeliverySchema),
});

/** POST /api/v1/webhooks/{id}/test 200 response. */
export const WebhookTestOutputSchema = z.object({
  ok: z.boolean(),
  status: z.number().int().optional(),
  error: z.string().optional(),
});

/** POST /api/v1/webhooks/{id}/reply request body (JSON; form-urlencoded also supported). */
export const WebhookReplyInputSchema = z.object({
  task_id: z.string().min(1),
  reply: z.string().min(1).max(32768),
  actor: z.string().min(1).optional(),
  action: z.enum(["done", "comment"]).optional(),
});

/** POST /api/v1/webhooks/{id}/reply 200 response. */
export const WebhookReplyOutputSchema = z.object({
  ok: z.literal(true),
  task_id: z.string(),
  state: z.string(),
  actor: z.string(),
  unblocked_parent: z.string().optional(),
  deduplicated: z.boolean().optional(),
});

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
export type WebhookDeliveryOutput = z.infer<typeof WebhookDeliverySchema>;
export type WebhookDeliveryListOutput = z.infer<typeof WebhookDeliveryListOutputSchema>;
export type WebhookTestOutput = z.infer<typeof WebhookTestOutputSchema>;
export type WebhookReplyContractInput = z.infer<typeof WebhookReplyInputSchema>;
export type WebhookReplyContractOutput = z.infer<typeof WebhookReplyOutputSchema>;
export type WebhookDeliveryBody = z.infer<typeof WebhookDeliveryBodySchema>;
