import { z } from "zod";

export const INSTALL_METHODS = [
  "npm-global",
  "pnpm-global",
  "npx",
  "docker",
  "source",
  "managed",
] as const;

export const InstallMethodSchema = z.enum(INSTALL_METHODS);
export type InstallMethod = z.infer<typeof InstallMethodSchema>;

export const UPDATE_STATUSES = [
  "idle",
  "checking",
  "upgrading",
  "restarting",
  "succeeded",
  "failed",
] as const;

export const UpdateStatusSchema = z.enum(UPDATE_STATUSES);
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

export const SystemUpdateInfoSchema = z.object({
  current_version: z.string(),
  latest_version: z.string().nullable(),
  update_available: z.boolean(),
  release_url: z.string().nullable(),
  install_method: InstallMethodSchema,
  can_self_upgrade: z.boolean(),
  recommended_command: z.string().nullable(),
  status: UpdateStatusSchema,
  error: z.string().nullable(),
  checked_at: z.string().nullable(),
});
export type SystemUpdateInfo = z.infer<typeof SystemUpdateInfoSchema>;

export const SystemUpgradeInputSchema = z.object({
  target_version: z.string().optional(),
});
export type SystemUpgradeInput = z.infer<typeof SystemUpgradeInputSchema>;

export const SystemUpgradeResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(["upgrading", "restarting"]),
  from_version: z.string(),
  target_version: z.string(),
  install_method: InstallMethodSchema,
});
export type SystemUpgradeResponse = z.infer<typeof SystemUpgradeResponseSchema>;
