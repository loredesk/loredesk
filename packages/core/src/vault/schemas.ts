import { z } from "zod";
import { VAULT_KEY_BACKENDS } from "./key-backend.js";

export const VAULT_SLEEP_PROVIDERS = ["ollama", "openai", "anthropic", "custom"] as const;
export type VaultSleepProvider = (typeof VAULT_SLEEP_PROVIDERS)[number];
export const VaultSleepProviderSchema = z.enum(VAULT_SLEEP_PROVIDERS);

export const VAULT_AUTO_SLEEP_INTERVALS = ["manual", "12h", "24h", "7d"] as const;
export type VaultAutoSleepInterval = (typeof VAULT_AUTO_SLEEP_INTERVALS)[number];
export const VaultAutoSleepIntervalSchema = z.enum(VAULT_AUTO_SLEEP_INTERVALS);

export const VAULT_WEBHOOK_CHANNELS = [
  "slack",
  "discord",
  "telegram",
  "ntfy",
  "email",
  "generic",
] as const;
export type VaultWebhookChannel = (typeof VAULT_WEBHOOK_CHANNELS)[number];
export const VaultWebhookChannelSchema = z.enum(VAULT_WEBHOOK_CHANNELS);

export const VAULT_CREDENTIAL_MUTATION_KINDS = ["sleep_llm", "embeddings_api", "webhook"] as const;
export type VaultCredentialMutationKind = (typeof VAULT_CREDENTIAL_MUTATION_KINDS)[number];
export const VaultCredentialMutationKindSchema = z.enum(VAULT_CREDENTIAL_MUTATION_KINDS);

export const VAULT_MODEL_PURPOSES = ["sleep", "embeddings"] as const;
export type VaultModelPurpose = (typeof VAULT_MODEL_PURPOSES)[number];
export const VaultModelPurposeSchema = z.enum(VAULT_MODEL_PURPOSES);

export const VAULT_MODEL_FILTER_MODES = ["matched", "fallback"] as const;
export type VaultModelFilterMode = (typeof VAULT_MODEL_FILTER_MODES)[number];
export const VaultModelFilterModeSchema = z.enum(VAULT_MODEL_FILTER_MODES);

export const VAULT_MODEL_KEY_SOURCES = ["provided", "saved", "none"] as const;
export type VaultModelKeySource = (typeof VAULT_MODEL_KEY_SOURCES)[number];
export const VaultModelKeySourceSchema = z.enum(VAULT_MODEL_KEY_SOURCES);

export const VAULT_FETCH_MODELS_ERROR_CODES = [
  "INVALID_INPUT",
  "BASE_URL_REQUIRED",
  "UNSUPPORTED_PROVIDER",
  "API_KEY_REQUIRED",
  "SAVED_KEY_MISMATCH",
  "SSRF_BLOCKED",
  "RATE_LIMITED",
  "TIMEOUT",
  "PROVIDER_UNAUTHORIZED",
  "PROVIDER_FORBIDDEN",
  "PROVIDER_NOT_FOUND",
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_REDIRECT",
  "PROVIDER_UNREACHABLE",
  "PROVIDER_ERROR",
  "PROVIDER_INVALID_RESPONSE",
  "RESPONSE_TOO_LARGE",
] as const;
export type VaultFetchModelsErrorCode = (typeof VAULT_FETCH_MODELS_ERROR_CODES)[number];
export const VaultFetchModelsErrorCodeSchema = z.enum(VAULT_FETCH_MODELS_ERROR_CODES);

export const VaultKeyBackendSchema = z.enum(VAULT_KEY_BACKENDS);

// --- Stored (encrypted-at-rest) schemas ---

export const VaultStoredSleepLlmSchema = z.object({
  provider: VaultSleepProviderSchema,
  base_url: z.string().min(1),
  model: z.string().min(1),
  secret: z.string().min(1).optional(),
  auto_sleep_interval: VaultAutoSleepIntervalSchema.optional(),
  updated_at: z.string().min(1),
});
export type VaultStoredSleepLlm = z.infer<typeof VaultStoredSleepLlmSchema>;

export const VaultStoredEmbeddingsApiSchema = z.object({
  provider: z.string().min(1),
  base_url: z.string().min(1).optional(),
  model: z.string().min(1),
  secret: z.string().min(1).optional(),
  updated_at: z.string().min(1),
});
export type VaultStoredEmbeddingsApi = z.infer<typeof VaultStoredEmbeddingsApiSchema>;

export const VaultStoredWebhookSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  channel: VaultWebhookChannelSchema,
  url: z.string().min(1),
  events: z.array(z.string().min(1)),
  updated_at: z.string().min(1),
});
export type VaultStoredWebhook = z.infer<typeof VaultStoredWebhookSchema>;

export const VaultPayloadSchema = z.object({
  version: z.literal(1),
  sleep_llm: VaultStoredSleepLlmSchema.optional(),
  embeddings_api: VaultStoredEmbeddingsApiSchema.optional(),
  webhooks: z.array(VaultStoredWebhookSchema).optional(),
});
export type VaultPayload = z.infer<typeof VaultPayloadSchema>;

// --- REST / Service Input schemas ---

export const VaultPutSleepLlmInputSchema = z
  .object({
    provider: VaultSleepProviderSchema,
    base_url: z.string().trim().min(1).max(2048),
    model: z.string().trim().min(1).max(256),
    secret: z.string().max(4096).optional(),
    keep_existing_secret: z.boolean().optional(),
    auto_sleep_interval: VaultAutoSleepIntervalSchema.optional(),
  })
  .strict();
export type VaultPutSleepLlmInput = z.infer<typeof VaultPutSleepLlmInputSchema>;

export const VaultPutEmbeddingsApiInputSchema = z
  .object({
    provider: z.string().trim().min(1).max(64),
    base_url: z.string().trim().min(1).max(2048).optional(),
    model: z.string().trim().min(1).max(256),
    secret: z.string().max(4096).optional(),
    keep_existing_secret: z.boolean().optional(),
  })
  .strict();
export type VaultPutEmbeddingsApiInput = z.infer<typeof VaultPutEmbeddingsApiInputSchema>;

export const VaultPutWebhookInputSchema = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(120),
    channel: VaultWebhookChannelSchema.optional(),
    url: z.string().trim().min(1).max(2048).optional(),
    keep_existing_url: z.boolean().optional(),
    keep_existing_secret: z.boolean().optional(),
    events: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  })
  .strict();
export type VaultPutWebhookInput = z.infer<typeof VaultPutWebhookInputSchema>;

export const VaultSleepTestInputSchema = z
  .object({
    provider: VaultSleepProviderSchema.optional(),
    base_url: z.string().trim().max(2048).optional(),
    model: z.string().trim().max(256).optional(),
    secret: z.string().max(4096).optional(),
    use_saved_secret: z.boolean().optional(),
  })
  .strict();
export type VaultSleepTestInput = z.infer<typeof VaultSleepTestInputSchema>;

export const VaultEmbeddingsTestInputSchema = z
  .object({
    provider: z.string().trim().max(64).optional(),
    base_url: z.string().trim().max(2048).optional(),
    model: z.string().trim().max(256).optional(),
    secret: z.string().max(4096).optional(),
    use_saved_secret: z.boolean().optional(),
  })
  .strict();
export type VaultEmbeddingsTestInput = z.infer<typeof VaultEmbeddingsTestInputSchema>;

export const VaultFetchModelsInputSchema = z
  .object({
    purpose: VaultModelPurposeSchema,
    provider: VaultSleepProviderSchema,
    api_key: z.string().max(4096).optional(),
    base_url: z.string().max(2048).optional(),
    use_saved_key: z.boolean().optional(),
  })
  .strict();
export type VaultFetchModelsInput = z.infer<typeof VaultFetchModelsInputSchema>;

// --- REST / Service Output schemas (NEVER contain raw secrets or raw webhook URLs) ---

export const VaultStatusOutputSchema = z.object({
  ok: z.literal(true),
  cipher: z.literal("aes-256-gcm"),
  backend: VaultKeyBackendSchema,
  backend_label: z.string(),
  vault_path_hint: z.string(),
  vault_permissions: z.literal("0600"),
  outside_lore_db: z.literal(true),
  excluded_from_clone: z.literal(true),
  locked: z.boolean(),
});
export type VaultStatusOutput = z.infer<typeof VaultStatusOutputSchema>;

export const VaultEnvOverrideSchema = z.object({
  active: z.boolean(),
  vars: z.array(z.string()),
});
export type VaultEnvOverride = z.infer<typeof VaultEnvOverrideSchema>;

export const VaultSleepLlmCredentialSchema = z.object({
  kind: z.literal("sleep_llm"),
  configured: z.boolean(),
  stored_in_vault: z.boolean(),
  provider: VaultSleepProviderSchema.nullable(),
  base_url: z.string().nullable(),
  model: z.string().nullable(),
  requires_secret: z.boolean(),
  masked_hint: z.string().nullable(),
  auto_sleep_interval: VaultAutoSleepIntervalSchema.nullable(),
  updated_at: z.string().nullable(),
  env_override: VaultEnvOverrideSchema,
});
export type VaultSleepLlmCredential = z.infer<typeof VaultSleepLlmCredentialSchema>;

export const VaultEmbeddingsApiCredentialSchema = z.object({
  kind: z.literal("embeddings_api"),
  configured: z.boolean(),
  stored_in_vault: z.boolean(),
  provider: z.string().nullable(),
  base_url: z.string().nullable(),
  model: z.string().nullable(),
  requires_secret: z.boolean(),
  masked_hint: z.string().nullable(),
  updated_at: z.string().nullable(),
  env_override: VaultEnvOverrideSchema,
});
export type VaultEmbeddingsApiCredential = z.infer<typeof VaultEmbeddingsApiCredentialSchema>;

export const VaultMaskedWebhookItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  channel: VaultWebhookChannelSchema,
  masked_url: z.string(),
  masked_hint: z.string().nullable(),
  events: z.array(z.string()),
  updated_at: z.string(),
});
export type VaultMaskedWebhookItem = z.infer<typeof VaultMaskedWebhookItemSchema>;

export const VaultWebhooksCredentialSchema = z.object({
  kind: z.literal("webhooks"),
  configured: z.boolean(),
  items: z.array(VaultMaskedWebhookItemSchema),
  env_override: VaultEnvOverrideSchema,
});
export type VaultWebhooksCredential = z.infer<typeof VaultWebhooksCredentialSchema>;

export const VaultWebhookUpsertOutputSchema = VaultWebhooksCredentialSchema.extend({
  webhook: VaultMaskedWebhookItemSchema,
});
export type VaultWebhookUpsertOutput = z.infer<typeof VaultWebhookUpsertOutputSchema>;

export const VaultCredentialItemSchema = z.union([
  VaultSleepLlmCredentialSchema,
  VaultEmbeddingsApiCredentialSchema,
  VaultWebhooksCredentialSchema,
]);
export type VaultCredentialItem = z.infer<typeof VaultCredentialItemSchema>;

export const VaultCredentialsListOutputSchema = z.object({
  credentials: z.array(VaultCredentialItemSchema),
});
export type VaultCredentialsListOutput = z.infer<typeof VaultCredentialsListOutputSchema>;

export const VaultDeleteCredentialOutputSchema = z.object({
  removed: z.boolean(),
  kind: VaultCredentialMutationKindSchema,
  id: z.string().optional(),
});
export type VaultDeleteCredentialOutput = z.infer<typeof VaultDeleteCredentialOutputSchema>;

export const VaultSleepTestOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    model: z.string(),
    latency_ms: z.number().int().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    status_code: z.number().int().optional(),
    error: z.string(),
  }),
]);
export type VaultSleepTestOutput = z.infer<typeof VaultSleepTestOutputSchema>;

export const VaultWebhookTestOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    id: z.string(),
    masked_url: z.string(),
    status_code: z.number().int(),
    latency_ms: z.number().int().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    id: z.string(),
    masked_url: z.string(),
    status_code: z.number().int().optional(),
    error: z.string(),
  }),
]);
export type VaultWebhookTestOutput = z.infer<typeof VaultWebhookTestOutputSchema>;

// Reject ASCII control characters (U+0000..U+001F, U+007F) in returned model metadata.
function hasNoControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export const VaultModelItemSchema = z
  .object({
    id: z.string().min(1).max(256).refine(hasNoControlChars, "Control characters are not allowed"),
    display_name: z
      .string()
      .min(1)
      .max(256)
      .refine(hasNoControlChars, "Control characters are not allowed")
      .optional(),
  })
  .strict();
export type VaultModelItem = z.infer<typeof VaultModelItemSchema>;

export const VaultFetchModelsOutputSchema = z.object({
  ok: z.literal(true),
  purpose: VaultModelPurposeSchema,
  provider: VaultSleepProviderSchema,
  models: z.array(VaultModelItemSchema).max(1000),
  total_unfiltered: z.number().int().nonnegative(),
  filter: VaultModelFilterModeSchema,
  truncated: z.boolean(),
  key_source: VaultModelKeySourceSchema,
});
export type VaultFetchModelsOutput = z.infer<typeof VaultFetchModelsOutputSchema>;

export const VaultFetchModelsErrorOutputSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: VaultFetchModelsErrorCodeSchema,
    message: z.string().min(1),
    status_code: z.number().int().optional(),
  }),
});
export type VaultFetchModelsErrorOutput = z.infer<typeof VaultFetchModelsErrorOutputSchema>;
