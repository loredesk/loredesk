import { LoredeskError } from "../errors.js";

/** `desk_settings` key storing JSON-serialized retention configuration. */
export const RETENTION_CONFIG_SETTING_KEY = "retention_config";

/** `desk_settings` key storing JSON-serialized summary of the last applied retention run. */
export const RETENTION_LAST_RUN_SETTING_KEY = "retention_last_run";

/** Default retention window (days) before non-protected concept revisions squash to daily points. */
export const DEFAULT_RETENTION_VERSION_DAYS = 30;

/** Default retention window (days) before events are archived to JSONL and pruned from SQLite. */
export const DEFAULT_RETENTION_EVENT_DAYS = 90;

/** Maximum allowed retention window in days (100 years). */
export const MAX_RETENTION_DAYS = 36500;

export interface RetentionConfig {
  enabled: boolean;
  version_days: number;
  event_days: number;
  archive_dir: string | null;
}

export interface RetentionConfigPatch {
  enabled?: boolean;
  version_days?: number;
  event_days?: number;
  archive_dir?: string | null;
}

export interface ArchivedEventRecord {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: unknown;
  lease_owner?: string;
}

export interface WriteEventsArchiveInput {
  events: readonly ArchivedEventRecord[];
  now: string;
  archiveDir?: string | null;
  archiveFile?: string | null;
}

export interface WriteEventsArchiveResult {
  path: string;
  count: number;
  bytes: number;
}

/** Injectable archive writer so core stays portable and tests can simulate I/O failures. */
export type EventsArchiveWriter = (
  input: WriteEventsArchiveInput,
) => Promise<WriteEventsArchiveResult>;

export interface RetentionPlanOptions {
  version_days?: number;
  event_days?: number;
}

export interface RetentionRunOptions extends RetentionPlanOptions {
  /** When false or omitted, runs as a read-only dry-run without writing files or modifying DB. */
  apply?: boolean;
  archive_dir?: string | null;
  archive_file?: string | null;
  archiveWriter?: EventsArchiveWriter;
}

export interface RetentionSummary {
  applied: boolean;
  ran_at: string;
  version_days: number;
  event_days: number;
  version_cutoff: string;
  event_cutoff: string;
  concepts_scanned: number;
  concepts_affected: number;
  revisions_scanned: number;
  revisions_protected: number;
  revisions_squashed: number;
  revisions_reanchored: number;
  changes_pruned: number;
  blobs_pruned: number;
  events_scanned: number;
  events_archived: number;
  events_skipped_active_webhooks: number;
  webhook_deliveries_pruned: number;
  archive_path: string | null;
  archive_bytes: number;
}

export interface RetentionStatus {
  config: RetentionConfig;
  last_run: RetentionSummary | null;
}

export function defaultRetentionConfig(): RetentionConfig {
  return {
    enabled: false,
    version_days: DEFAULT_RETENTION_VERSION_DAYS,
    event_days: DEFAULT_RETENTION_EVENT_DAYS,
    archive_dir: null,
  };
}

export function validateRetentionDays(value: number, field = "days"): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_RETENTION_DAYS
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${field}: expected integer between 1 and ${MAX_RETENTION_DAYS}, got ${String(value)}`,
      { field, value, max: MAX_RETENTION_DAYS },
    );
  }
  return value;
}

export function validateRetentionPath(value: string | null, field = "archive_dir"): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.includes("\0") || value.trim() === "") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${field}: expected non-empty path without NUL bytes`,
      { field },
    );
  }
  return value;
}
