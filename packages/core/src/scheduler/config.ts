import { LoredeskError } from "../errors.js";
import type { SleepProtectMode } from "../sleep/sleep-service.js";

/** Default background scheduler tick interval (30 seconds). */
export const DEFAULT_SCHEDULER_TICK_MS = 30_000;

/** `desk_settings` key storing the last server run's configured sleep triggers & limits. */
export const SLEEP_SETTING_CONFIG = "sleep.config";
/** `desk_settings` key storing durable `sleep.due` deduplication state across restarts. */
export const SLEEP_SETTING_DUE_PENDING = "sleep.due_pending";
/** `desk_settings` key storing the baseline timestamp when no committed sleep exists yet. */
export const SLEEP_SETTING_ANCHOR_AT = "sleep.anchor_at";

export interface SleepTriggerConfig {
  /** Duration string such as '30m', '6h', '24h', '7d' (undefined = off). */
  every?: string;
  /** Minimum non-sleep changes since last committed sleep (undefined = off). */
  after?: number;
}

export interface SleepConfig extends SleepTriggerConfig {
  /** Maximum staged ops per sleep cycle (default DEFAULT_SLEEP_MAX_OPS = 200). */
  maxOps?: number;
  /** Protection mode: 'human' (default) or 'none' (draft protection always stays). */
  protect?: SleepProtectMode;
  /** Opt-in: allow sleep to read agent/task scratchpads for draft promotion (default false). */
  readsScratch?: boolean;
}

export interface PersistedSleepConfig {
  every: string | null;
  every_ms: number | null;
  after: number | null;
  max_ops: number;
  protect: SleepProtectMode;
  reads_scratch?: boolean;
  updated_at: string;
}

export interface SleepDuePendingState {
  emitted_at: string;
  reason: "every" | "after";
  last_sleep_id: number;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};
const DURATION_FULL = /^(\d+(?:s|m|h|d|w))+$/;
const DURATION_PART = /(\d+)(s|m|h|d|w)/g;

/**
 * Strictly parses a positive sleep trigger duration such as `30m`, `6h`, `24h`, `7d`, or `1d12h`.
 * Rejects zero, negative, fractional, unitless, or malformed values with `INVALID_INPUT`.
 */
export function parseSleepDuration(raw: string): number {
  if (typeof raw !== "string") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid sleep duration: '${String(raw)}' (expected e.g. 30m, 6h, 24h, 7d)`,
      { duration: raw },
    );
  }
  const trimmed = raw.trim();
  if (!DURATION_FULL.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid sleep duration: '${raw}' (expected e.g. 30m, 6h, 24h, 7d)`,
      { duration: raw },
    );
  }
  let total = 0;
  for (const match of trimmed.matchAll(DURATION_PART)) {
    const amount = Number.parseInt(match[1] ?? "0", 10);
    const unit = match[2] ?? "";
    const factor = DURATION_UNITS[unit];
    if (!Number.isSafeInteger(amount) || amount <= 0 || factor === undefined) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid sleep duration: '${raw}' (all duration parts must be positive integers)`,
        { duration: raw },
      );
    }
    const partMs = amount * factor;
    total += partMs;
    if (!Number.isSafeInteger(partMs) || !Number.isSafeInteger(total)) {
      throw new LoredeskError("INVALID_INPUT", `Sleep duration is too large: '${raw}'`, {
        duration: raw,
      });
    }
  }
  if (total <= 0) {
    throw new LoredeskError("INVALID_INPUT", `Sleep duration must be positive: '${raw}'`, {
      duration: raw,
    });
  }
  return total;
}

/** Validates `--sleep-after` (positive safe integer). Throws `INVALID_INPUT` otherwise. */
export function validateSleepAfter(value: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid --sleep-after value: '${String(value)}' (expected positive integer >= 1)`,
      { after: value },
    );
  }
  return value;
}

/** Validates `--sleep-max-ops` (positive safe integer). Throws `INVALID_INPUT` otherwise. */
export function validateSleepMaxOps(value: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid --sleep-max-ops value: '${String(value)}' (expected positive integer >= 1)`,
      { max_ops: value },
    );
  }
  return value;
}

/** Validates `--sleep-protect` (`human` or `none`). Throws `INVALID_INPUT` otherwise. */
export function validateSleepProtect(value: string): SleepProtectMode {
  if (value === "human" || value === "none") return value;
  throw new LoredeskError(
    "INVALID_INPUT",
    `Invalid --sleep-protect value: '${String(value)}' (expected 'human' or 'none')`,
    { protect: value },
  );
}
