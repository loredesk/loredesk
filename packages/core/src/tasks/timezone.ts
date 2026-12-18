import { LoredeskError } from "../errors.js";
import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";

/** `desk_settings` key storing the optional IANA desk timezone (e.g. `"Europe/Warsaw"`). */
export const DESK_TIMEZONE_SETTING_KEY = "desk.timezone";

const HOUR_MS = 3_600_000;
/** Probe distance on either side of a floating wall time; exceeds max UTC offset + 24h jump. */
const DST_PROBE_WINDOW_MS = 36 * HOUR_MS;
const MAX_FORMATTER_CACHE_SIZE = 256;

/**
 * Matches valid IANA time zone identifiers (e.g. `UTC`, `Europe/Warsaw`, `Etc/GMT+1`,
 * `America/Argentina/Buenos_Aires`) while rejecting numeric offsets (`+01:00`, `-05:00`, `+01`),
 * whitespace, and non-ASCII characters.
 */
const IANA_TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const MAX_TIMEZONE_LENGTH = 100;

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached !== undefined) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = formatterCache.keys().next().value;
    if (oldestKey !== undefined) {
      formatterCache.delete(oldestKey);
    }
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

function utcPartsToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return date.getTime();
}

/**
 * Validates an IANA time zone name using `Intl.DateTimeFormat`.
 * Rejects numeric offsets (e.g. `+01:00`, `-05:00`), empty strings, whitespace, and unknown zones.
 *
 * Returns the canonical casing when `resolvedOptions().timeZone` matches case-insensitively
 * (e.g. `"europe/warsaw"` → `"Europe/Warsaw"`), and preserves modern IANA aliases as given
 * (e.g. `"Asia/Kolkata"` stays `"Asia/Kolkata"` rather than being renamed to `"Asia/Calcutta"`).
 */
export function validateDeskTimezone(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_TIMEZONE_LENGTH ||
    !IANA_TIMEZONE_RE.test(value)
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid timezone '${String(value)}' (expected an IANA time zone name such as Europe/Warsaw or UTC)`,
      { field: "timezone" },
    );
  }

  let resolved: string;
  try {
    resolved = getFormatter(value).resolvedOptions().timeZone;
  } catch {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid timezone '${value}' (expected an IANA time zone name such as Europe/Warsaw or UTC)`,
      { field: "timezone" },
    );
  }

  if (
    typeof resolved !== "string" ||
    resolved.length === 0 ||
    resolved.startsWith("+") ||
    resolved.startsWith("-") ||
    resolved.startsWith("\u2212")
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid timezone '${value}' (expected an IANA time zone name such as Europe/Warsaw or UTC)`,
      { field: "timezone" },
    );
  }

  return value.toLowerCase() === resolved.toLowerCase() ? resolved : value;
}

/**
 * Loads the configured desk timezone from `desk_settings` (`desk.timezone`).
 * Returns `undefined` when unset or if a manually edited DB row contains an invalid value
 * (so the scheduler and core services never crash on corrupted settings).
 */
export async function loadDeskTimezone(db: Storage): Promise<string | undefined> {
  const row = await db.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
    DESK_TIMEZONE_SETTING_KEY,
  ]);
  if (!row) return undefined;
  try {
    return validateDeskTimezone(row.value);
  } catch {
    return undefined;
  }
}

/** Persists a validated IANA desk timezone in `desk_settings` using portable SQL. */
export async function setDeskTimezone(db: Storage, value: string, now: string): Promise<string> {
  const normalized = validateDeskTimezone(value);
  await db.run(
    `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT ${onConflictTarget(db.dialect, "key")} DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [DESK_TIMEZONE_SETTING_KEY, normalized, now],
  );
  return normalized;
}

/** Removes the `desk.timezone` setting from `desk_settings`, reverting to UTC default. */
export async function unsetDeskTimezone(db: Storage): Promise<boolean> {
  const result = await db.run("DELETE FROM desk_settings WHERE key = ?", [
    DESK_TIMEZONE_SETTING_KEY,
  ]);
  return result.changes > 0;
}

/**
 * Converts a UTC instant in milliseconds into local wall-clock calendar/time components
 * in `timeZone` (proleptic Gregorian / ISO year numbering where year `0` = 1 BC).
 */
export function utcMsToLocalParts(utcMs: number, timeZone: string): LocalDateTimeParts {
  if (!Number.isFinite(utcMs)) {
    throw new RangeError(`Invalid UTC timestamp: ${String(utcMs)}`);
  }
  const secMs = Math.floor(utcMs / 1000) * 1000;
  const ms = utcMs - secMs;
  const parts = getFormatter(timeZone).formatToParts(new Date(secMs));

  let rawYear = 0;
  let era = "AD";
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        rawYear = Number.parseInt(part.value, 10);
        break;
      case "era":
        era = part.value;
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "hour": {
        const parsedHour = Number.parseInt(part.value, 10);
        hour = parsedHour === 24 ? 0 : parsedHour;
        break;
      }
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      case "second":
        second = Number.parseInt(part.value, 10);
        break;
    }
  }

  const year = era === "BC" ? 1 - rawYear : rawYear;
  return { year, month, day, hour, minute, second, ms };
}

/**
 * Returns the time zone offset from UTC in milliseconds at `utcMs`
 * (`localWallAsUtcMs - utcMs`, e.g. `+3_600_000` for UTC+1, `-18_000_000` for UTC-5).
 */
export function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  if (!Number.isFinite(utcMs)) {
    return Number.NaN;
  }
  const secMs = Math.floor(utcMs / 1000) * 1000;
  const local = utcMsToLocalParts(secMs, timeZone);
  const localSecAsUtc = utcPartsToMs(
    local.year,
    local.month,
    local.day,
    local.hour,
    local.minute,
    local.second,
    0,
  );
  return localSecAsUtc - secMs;
}

/**
 * Converts a "floating" wall-clock timestamp (local calendar components packed into UTC ms)
 * into the real UTC instant in `timeZone` using Temporal `"compatible"` DST semantics:
 * - Normal local time: returns its unique UTC instant.
 * - Ambiguous local time (fall-back overlap): returns the earlier occurrence.
 * - Nonexistent local time (spring-forward gap): shifts forward by the gap length
 *   (e.g. `02:30` across a `02:00 -> 03:00` jump maps to `03:30` local).
 */
export function floatingMsToUtcMs(wallMs: number, timeZone: string): number {
  if (!Number.isFinite(wallMs)) return Number.NaN;

  const offBefore = getTimeZoneOffsetMs(wallMs - DST_PROBE_WINDOW_MS, timeZone);
  const offAfter = getTimeZoneOffsetMs(wallMs + DST_PROBE_WINDOW_MS, timeZone);
  if (!Number.isFinite(offBefore) || !Number.isFinite(offAfter)) return Number.NaN;

  if (offBefore === offAfter) {
    const cand = wallMs - offBefore;
    if (getTimeZoneOffsetMs(cand, timeZone) === offBefore) {
      return cand;
    }
  }

  const candBefore = wallMs - offBefore;
  const candAfter = wallMs - offAfter;
  const beforeMatches = candBefore + getTimeZoneOffsetMs(candBefore, timeZone) === wallMs;
  const afterMatches = candAfter + getTimeZoneOffsetMs(candAfter, timeZone) === wallMs;

  if (beforeMatches && afterMatches) {
    return Math.min(candBefore, candAfter);
  }
  if (beforeMatches) return candBefore;
  if (afterMatches) return candAfter;

  // Nonexistent local time (spring-forward gap): shifting wallMs forward by (offAfter - offBefore)
  // and subtracting offAfter simplifies to wallMs - offBefore.
  return candBefore;
}

/**
 * Converts local wall-clock components in `timeZone` into a UTC instant in milliseconds
 * using Temporal `"compatible"` DST disambiguation.
 */
export function localPartsToUtcMs(parts: LocalDateTimeParts, timeZone: string): number {
  if (
    !Number.isFinite(parts.year) ||
    !Number.isFinite(parts.month) ||
    !Number.isFinite(parts.day) ||
    !Number.isFinite(parts.hour) ||
    !Number.isFinite(parts.minute) ||
    !Number.isFinite(parts.second) ||
    !Number.isFinite(parts.ms)
  ) {
    return Number.NaN;
  }
  const wallMs = utcPartsToMs(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.ms,
  );
  return floatingMsToUtcMs(wallMs, timeZone);
}

/**
 * Converts a UTC instant into a "floating" wall-clock millisecond value representing
 * the local calendar date and time in `timeZone` packed into UTC components.
 */
export function utcMsToFloatingMs(utcMs: number, timeZone: string): number {
  const local = utcMsToLocalParts(utcMs, timeZone);
  return utcPartsToMs(
    local.year,
    local.month,
    local.day,
    local.hour,
    local.minute,
    local.second,
    local.ms,
  );
}
