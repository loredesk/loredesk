import { z } from "zod";

export const GIT_SYNC_STATUS_KINDS = ["ok", "noop", "error"] as const;
export const GitSyncStatusKindSchema = z.enum(GIT_SYNC_STATUS_KINDS);
export type GitSyncStatusKind = z.infer<typeof GitSyncStatusKindSchema>;

/**
 * Public / REST-safe Git sync configuration & status summary.
 * NEVER includes `auth_token`; only reports `has_auth_token: boolean`.
 */
export const GitSyncConfigSummarySchema = z.object({
  enabled: z.boolean(),
  remote_url: z.string(),
  branch: z.string(),
  subdir: z.string(),
  include_drafts: z.boolean(),
  commit_author_name: z.string(),
  commit_author_email: z.string(),
  commit_message: z.string(),
  has_auth_token: z.boolean(),
  allow_local_remote: z.boolean(),
  last_event_seq: z.number().int().nonnegative(),
  last_sync_at: z.string().nullable(),
  last_sync_status: GitSyncStatusKindSchema.nullable(),
  last_commit_sha: z.string().nullable(),
  last_error: z.string().nullable(),
  consecutive_failures: z.number().int().nonnegative(),
  updated_at: z.string(),
  updated_by: z.string().nullable(),
});
export type GitSyncConfigSummary = z.infer<typeof GitSyncConfigSummarySchema>;

/** Input body for `PUT /api/v1/git-sync` and `GitSyncService.configure`. */
export const GitSyncConfigInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    remote_url: z.string().max(2048).optional(),
    branch: z.string().min(1).max(255).optional(),
    subdir: z.string().max(512).optional(),
    include_drafts: z.boolean().optional(),
    commit_author_name: z.string().min(1).max(200).optional(),
    commit_author_email: z.string().min(1).max(254).optional(),
    commit_message: z.string().min(1).max(500).optional(),
    auth_token: z.string().max(4096).optional(),
    clear_auth_token: z.boolean().optional(),
    allow_local_remote: z.boolean().optional(),
  })
  .strict();
export type GitSyncConfigInput = z.infer<typeof GitSyncConfigInputSchema>;

/** Result returned by `POST /api/v1/git-sync/run` and `GitSyncService.syncNow`. */
export const GitSyncRunResultSchema = z.object({
  status: z.enum(["ok", "noop"]),
  commit_sha: z.string().nullable(),
  files_exported: z.number().int().nonnegative(),
  files_removed: z.number().int().nonnegative(),
  synced_at: z.string(),
  event_seq: z.number().int().nonnegative(),
});
export type GitSyncRunResult = z.infer<typeof GitSyncRunResultSchema>;
