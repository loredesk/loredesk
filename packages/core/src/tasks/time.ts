import { localPartsToUtcMs } from "./timezone.js";

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))?$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Returns the number of calendar days in `month` (1..12) of `year`. */
export function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 0 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  const maxDay = daysInMonth(year, month);
  return day >= 1 && day <= maxDay;
}

/** Constructs a UTC timestamp in milliseconds without JS Date.UTC's 0..99 year quirk. */
export function makeUtcMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
): number {
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(minute) ||
    !Number.isFinite(second) ||
    !Number.isFinite(ms)
  ) {
    return Number.NaN;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return date.getTime();
}

/** Earliest UTC instant representable as a 4-digit ISO 8601 date (`0000-01-01T00:00:00.000Z`). */
export const MIN_TASK_TIME_MS = makeUtcMs(0, 1, 1, 0, 0, 0, 0);
/** Latest UTC instant representable as a 4-digit ISO 8601 date (`9999-12-31T23:59:59.999Z`). */
export const MAX_TASK_TIME_MS = makeUtcMs(9999, 12, 31, 23, 59, 59, 999);

/** True when `ms` is a finite UTC instant within the valid 4-digit ISO 8601 year range (`0000..9999`). */
export function isValidTaskTimeMs(ms: number): boolean {
  return Number.isFinite(ms) && ms >= MIN_TASK_TIME_MS && ms <= MAX_TASK_TIME_MS;
}

/**
 * True when `value` is a valid ISO 8601 timestamp with an explicit zone designator
 * (`"Z"` or numeric offset `"+HH:MM"` / `"-HH:MM"`). Date-only strings, zoneless
 * timestamps, and invalid strings return `false`.
 */
export function hasExplicitTimeZone(value: string): boolean {
  if (typeof value !== "string") return false;
  const tsMatch = TIMESTAMP_RE.exec(value);
  if (!tsMatch || tsMatch[8] === undefined) return false;
  const year = Number.parseInt(tsMatch[1] ?? "", 10);
  const month = Number.parseInt(tsMatch[2] ?? "", 10);
  const day = Number.parseInt(tsMatch[3] ?? "", 10);
  const hour = Number.parseInt(tsMatch[4] ?? "", 10);
  const minute = Number.parseInt(tsMatch[5] ?? "", 10);
  const second = tsMatch[6] !== undefined ? Number.parseInt(tsMatch[6], 10) : 0;
  if (!isValidCalendarDate(year, month, day)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (tsMatch[9] !== undefined) {
    const offHour = Number.parseInt(tsMatch[10] ?? "", 10);
    const offMin = Number.parseInt(tsMatch[11] ?? "", 10);
    if (offHour > 23 || offMin > 59) return false;
  }
  return true;
}

/**
 * Parses a date-only (`"YYYY-MM-DD"`) or zoneless timestamp (`"YYYY-MM-DDTHH:MM[:SS[.sss]]"`)
 * into a "floating" wall-clock millisecond value (its literal calendar/clock components packed
 * into UTC ms via `makeUtcMs`). Returns `undefined` for timestamps with explicit `"Z"` or numeric
 * offsets, or for invalid values.
 */
export function parseZonelessWallMs(value: string): number | undefined {
  if (typeof value !== "string") return undefined;

  const dateMatch = DATE_ONLY_RE.exec(value);
  if (dateMatch) {
    const year = Number.parseInt(dateMatch[1] ?? "", 10);
    const month = Number.parseInt(dateMatch[2] ?? "", 10);
    const day = Number.parseInt(dateMatch[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    const wallMs = makeUtcMs(year, month, day);
    return isValidTaskTimeMs(wallMs) ? wallMs : undefined;
  }

  const tsMatch = TIMESTAMP_RE.exec(value);
  if (!tsMatch || tsMatch[8] !== undefined) return undefined;

  const year = Number.parseInt(tsMatch[1] ?? "", 10);
  const month = Number.parseInt(tsMatch[2] ?? "", 10);
  const day = Number.parseInt(tsMatch[3] ?? "", 10);
  const hour = Number.parseInt(tsMatch[4] ?? "", 10);
  const minute = Number.parseInt(tsMatch[5] ?? "", 10);
  const second = tsMatch[6] !== undefined ? Number.parseInt(tsMatch[6], 10) : 0;
  const fracRaw = tsMatch[7];
  const ms = fracRaw !== undefined ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, "0"), 10) : 0;

  if (!isValidCalendarDate(year, month, day)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;

  const wallMs = makeUtcMs(year, month, day, hour, minute, second, ms);
  return isValidTaskTimeMs(wallMs) ? wallMs : undefined;
}

/**
 * Parses a task time string into a UTC instant in milliseconds.
 *
 * Accepted formats:
 * - ISO 8601 date `"YYYY-MM-DD"` (interpreted as `00:00:00.000` UTC when `timeZone` is omitted,
 *   or `00:00:00.000` local wall time in `timeZone` when set)
 * - ISO 8601 timestamp `"YYYY-MM-DDTHH:MM[:SS[.sss]]"` with `"Z"` or numeric offset `"+HH:MM"`/`"-HH:MM"`
 *   (always preserves its exact UTC instant regardless of `timeZone`), or without a zone
 *   (treated as UTC when `timeZone` is omitted, or local wall time in `timeZone` when set).
 *
 * Rejects invalid calendar dates (e.g. `"2026-02-30"`), invalid clock/offset fields, out-of-range
 * UTC instants (outside `0000..9999`), and arbitrary prose.
 */
export function parseTaskTime(value: string, timeZone?: string): number | undefined {
  if (typeof value !== "string") return undefined;

  const dateMatch = DATE_ONLY_RE.exec(value);
  if (dateMatch) {
    const year = Number.parseInt(dateMatch[1] ?? "", 10);
    const month = Number.parseInt(dateMatch[2] ?? "", 10);
    const day = Number.parseInt(dateMatch[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    const utcMs =
      timeZone !== undefined
        ? localPartsToUtcMs({ year, month, day, hour: 0, minute: 0, second: 0, ms: 0 }, timeZone)
        : makeUtcMs(year, month, day);
    return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
  }

  const tsMatch = TIMESTAMP_RE.exec(value);
  if (!tsMatch) return undefined;

  const year = Number.parseInt(tsMatch[1] ?? "", 10);
  const month = Number.parseInt(tsMatch[2] ?? "", 10);
  const day = Number.parseInt(tsMatch[3] ?? "", 10);
  const hour = Number.parseInt(tsMatch[4] ?? "", 10);
  const minute = Number.parseInt(tsMatch[5] ?? "", 10);
  const second = tsMatch[6] !== undefined ? Number.parseInt(tsMatch[6], 10) : 0;
  const fracRaw = tsMatch[7];
  const ms = fracRaw !== undefined ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, "0"), 10) : 0;

  if (!isValidCalendarDate(year, month, day)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;

  const zoneStr = tsMatch[8];
  if (zoneStr === undefined && timeZone !== undefined) {
    const utcMs = localPartsToUtcMs({ year, month, day, hour, minute, second, ms }, timeZone);
    return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
  }

  let offsetMs = 0;
  const signStr = tsMatch[9];
  if (signStr !== undefined) {
    const offHour = Number.parseInt(tsMatch[10] ?? "", 10);
    const offMin = Number.parseInt(tsMatch[11] ?? "", 10);
    if (offHour > 23 || offMin > 59) return undefined;
    const sign = signStr === "+" ? 1 : -1;
    offsetMs = sign * (offHour * 60 + offMin) * 60_000;
  }

  const utcMs = makeUtcMs(year, month, day, hour, minute, second, ms) - offsetMs;
  return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
}

/** True when `value` is a valid ISO 8601 date-only string (`"YYYY-MM-DD"`). */
export function isDateOnlyTaskTime(value: string): boolean {
  const match = DATE_ONLY_RE.exec(value);
  if (!match) return false;
  const year = Number.parseInt(match[1] ?? "", 10);
  const month = Number.parseInt(match[2] ?? "", 10);
  const day = Number.parseInt(match[3] ?? "", 10);
  return isValidCalendarDate(year, month, day);
}

/**
 * Formats a UTC instant in milliseconds as either `"YYYY-MM-DD"` or ISO UTC `"...Z"`.
 * Returns `undefined` if `ms` is not finite or falls outside the 4-digit UTC year range (`0000..9999`),
 * never throwing `RangeError` or producing `"NaN"` date strings.
 */
export function formatTaskTime(ms: number, style: "date" | "timestamp"): string | undefined {
  if (!isValidTaskTimeMs(ms)) return undefined;
  const date = new Date(ms);
  const time = date.getTime();
  if (!isValidTaskTimeMs(time)) return undefined;
  const year = date.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) return undefined;
  if (style === "date") {
    const yearStr = String(year).padStart(4, "0");
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    return `${yearStr}-${month}-${day}`;
  }
  return date.toISOString();
}

/**
 * Formats a "floating" wall-clock millisecond value (local calendar components packed into UTC ms)
 * as a zoneless timestamp `"YYYY-MM-DDTHH:MM:SS"`, appending `".sss"` only when milliseconds are
 * non-zero. Used to keep spawned local recurring occurrences zoneless so later completions still
 * interpret them in the desk timezone.
 */
export function formatZonelessWallTime(floatingMs: number): string | undefined {
  const date = formatTaskTime(floatingMs, "date");
  if (date === undefined) return undefined;
  const d = new Date(floatingMs);
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  const base = `${date}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  const ms = d.getUTCMilliseconds();
  return ms === 0 ? base : `${base}.${pad(ms, 3)}`;
}

/**
 * Shifts a valid task time string by `deltaMs`, preserving date-only format for `"YYYY-MM-DD"`
 * and formatting timestamps as ISO UTC `"...Z"`. Returns `undefined` when `original` is invalid,
 * `deltaMs` is not finite, or the shifted instant falls outside the 4-digit UTC year range (`0000..9999`).
 */
export function shiftTaskTime(original: string, deltaMs: number): string | undefined {
  if (!Number.isFinite(deltaMs)) return undefined;
  const parsed = parseTaskTime(original);
  if (parsed === undefined) return undefined;
  return formatTaskTime(parsed + deltaMs, isDateOnlyTaskTime(original) ? "date" : "timestamp");
}

/**
 * Compares two optional task time strings by their parsed UTC instant (using `timeZone` for
 * date-only and zoneless values when provided), falling back to raw string equality when either
 * value is null/undefined or fails to parse. Identical stored strings always compare equal.
 */
export function sameTaskTime(
  a: string | null | undefined,
  b: string | null | undefined,
  timeZone?: string,
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (left === null || right === null) return false;
  const leftMs = parseTaskTime(left, timeZone);
  const rightMs = parseTaskTime(right, timeZone);
  if (leftMs !== undefined && rightMs !== undefined) return leftMs === rightMs;
  return false;
}
