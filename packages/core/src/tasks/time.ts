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
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return date.getTime();
}

/**
 * Parses a task time string into a UTC instant in milliseconds.
 *
 * Accepted formats:
 * - ISO 8601 date `"YYYY-MM-DD"` (interpreted as `00:00:00.000Z` of that UTC day)
 * - ISO 8601 timestamp `"YYYY-MM-DDTHH:MM[:SS[.sss]]"` with `"Z"`, numeric offset `"+HH:MM"`/`"-HH:MM"`,
 *   or no zone (treated as UTC).
 *
 * Rejects invalid calendar dates (e.g. `"2026-02-30"`), invalid clock/offset fields, and arbitrary prose.
 */
export function parseTaskTime(value: string): number | undefined {
  if (typeof value !== "string") return undefined;

  const dateMatch = DATE_ONLY_RE.exec(value);
  if (dateMatch) {
    const year = Number.parseInt(dateMatch[1] ?? "", 10);
    const month = Number.parseInt(dateMatch[2] ?? "", 10);
    const day = Number.parseInt(dateMatch[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    return makeUtcMs(year, month, day);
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
  return Number.isFinite(utcMs) ? utcMs : undefined;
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

/** Formats a UTC instant in milliseconds as either `"YYYY-MM-DD"` or ISO UTC `"...Z"`. */
export function formatTaskTime(ms: number, style: "date" | "timestamp"): string {
  const date = new Date(ms);
  if (style === "date") {
    const year = String(date.getUTCFullYear()).padStart(4, "0");
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return date.toISOString();
}

/**
 * Shifts a valid task time string by `deltaMs`, preserving date-only format for `"YYYY-MM-DD"`
 * and formatting timestamps as ISO UTC `"...Z"`. Returns `undefined` when `original` is invalid.
 */
export function shiftTaskTime(original: string, deltaMs: number): string | undefined {
  const parsed = parseTaskTime(original);
  if (parsed === undefined) return undefined;
  return formatTaskTime(parsed + deltaMs, isDateOnlyTaskTime(original) ? "date" : "timestamp");
}
