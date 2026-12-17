import { LoredeskError } from "../errors.js";
import { daysInMonth, isValidCalendarDate, makeUtcMs } from "./time.js";

export type RruleFreq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

export type WeekdayCode = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

export interface Rrule {
  readonly raw: string;
  readonly freq: RruleFreq;
  readonly interval: number;
  readonly count?: number;
  readonly untilMs?: number;
  /** Sorted unique Monday-based weekday indices (0 = MO .. 6 = SU), WEEKLY only. */
  readonly byday?: readonly number[];
  /** Unique month days in 1..31 or -31..-1, MONTHLY only. */
  readonly bymonthday?: readonly number[];
}

export interface RruleNextOccurrence {
  /** UTC instant in milliseconds for the next occurrence. */
  at: number;
  /** Rule string for the next occurrence (COUNT decremented by 1 when present). */
  nextRule: string;
}

const MS_PER_DAY = 86_400_000;
const MAX_MONTHLY_STEPS = 4_800; // Full 400-year Gregorian cycle
const MAX_YEARLY_STEPS = 400;

const SUPPORTED_FREQS = new Set<string>(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const WEEKDAY_TO_INDEX: Readonly<Record<string, number>> = {
  MO: 0,
  TU: 1,
  WE: 2,
  TH: 3,
  FR: 4,
  SA: 5,
  SU: 6,
};

const COMPACT_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMPACT_UTC_TS_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i;
const ISO_UTC_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?Z$/i;
const POSITIVE_INT_RE = /^\d+$/;
const SIGNED_INT_RE = /^-?\d+$/;

function invalidRrule(raw: string, reason: string): LoredeskError {
  return new LoredeskError("INVALID_INPUT", `Invalid recur rule '${raw}': ${reason}`, {
    field: "recur",
  });
}

function parseUntil(raw: string): number | undefined {
  const compactDate = COMPACT_DATE_RE.exec(raw);
  if (compactDate) {
    const year = Number.parseInt(compactDate[1] ?? "", 10);
    const month = Number.parseInt(compactDate[2] ?? "", 10);
    const day = Number.parseInt(compactDate[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    return makeUtcMs(year, month, day, 23, 59, 59, 999);
  }

  const isoDate = ISO_DATE_RE.exec(raw);
  if (isoDate) {
    const year = Number.parseInt(isoDate[1] ?? "", 10);
    const month = Number.parseInt(isoDate[2] ?? "", 10);
    const day = Number.parseInt(isoDate[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    return makeUtcMs(year, month, day, 23, 59, 59, 999);
  }

  const compactTs = COMPACT_UTC_TS_RE.exec(raw);
  if (compactTs) {
    const year = Number.parseInt(compactTs[1] ?? "", 10);
    const month = Number.parseInt(compactTs[2] ?? "", 10);
    const day = Number.parseInt(compactTs[3] ?? "", 10);
    const hour = Number.parseInt(compactTs[4] ?? "", 10);
    const minute = Number.parseInt(compactTs[5] ?? "", 10);
    const second = Number.parseInt(compactTs[6] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    return makeUtcMs(year, month, day, hour, minute, second, 0);
  }

  const isoTs = ISO_UTC_TS_RE.exec(raw);
  if (isoTs) {
    const year = Number.parseInt(isoTs[1] ?? "", 10);
    const month = Number.parseInt(isoTs[2] ?? "", 10);
    const day = Number.parseInt(isoTs[3] ?? "", 10);
    const hour = Number.parseInt(isoTs[4] ?? "", 10);
    const minute = Number.parseInt(isoTs[5] ?? "", 10);
    const second = isoTs[6] !== undefined ? Number.parseInt(isoTs[6], 10) : 0;
    const fracRaw = isoTs[7];
    const ms = fracRaw !== undefined ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, "0"), 10) : 0;
    if (!isValidCalendarDate(year, month, day)) return undefined;
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    return makeUtcMs(year, month, day, hour, minute, second, ms);
  }

  return undefined;
}

/**
 * Parses and validates an RFC 5545 RRULE subset.
 *
 * Supported parts (case-insensitive keys, optional `"RRULE:"` prefix):
 * - `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY`
 * - `INTERVAL=<positive int>` (default 1)
 * - `COUNT=<positive int>` (mutually exclusive with `UNTIL`)
 * - `UNTIL=<date or UTC timestamp>` (date means end of that UTC day)
 * - `BYDAY=<MO..SU list>` (only for `FREQ=WEEKLY`, no ordinal prefixes)
 * - `BYMONTHDAY=<1..31 or -31..-1 list>` (only for `FREQ=MONTHLY`)
 * - `WKST=MO` (accepted; any other value is rejected)
 *
 * Throws `LoredeskError("INVALID_INPUT", ..., { field: "recur" })` on invalid or unsupported rules.
 */
export function parseRrule(text: string): Rrule {
  if (typeof text !== "string" || text.length === 0) {
    throw invalidRrule(String(text), "RRULE must be a non-empty string");
  }

  const hasPrefix = /^rrule:/i.test(text);
  const body = hasPrefix ? text.slice(6) : text;
  if (body.length === 0) {
    throw invalidRrule(text, "RRULE body cannot be empty");
  }

  const parts = body.split(";");
  const seenKeys = new Set<string>();
  let freq: RruleFreq | undefined;
  let interval = 1;
  let count: number | undefined;
  let untilMs: number | undefined;
  let byday: number[] | undefined;
  let bymonthday: number[] | undefined;

  for (const part of parts) {
    if (part.length === 0) {
      throw invalidRrule(text, "empty rule part");
    }
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0 || eqIdx === part.length - 1 || part.indexOf("=", eqIdx + 1) !== -1) {
      throw invalidRrule(text, `malformed part '${part}'`);
    }
    const key = part.slice(0, eqIdx).toUpperCase();
    const val = part.slice(eqIdx + 1);
    if (seenKeys.has(key)) {
      throw invalidRrule(text, `duplicate part '${key}'`);
    }
    seenKeys.add(key);

    switch (key) {
      case "FREQ": {
        const upper = val.toUpperCase();
        if (!SUPPORTED_FREQS.has(upper)) {
          throw invalidRrule(
            text,
            `unsupported FREQ '${val}' (expected DAILY, WEEKLY, MONTHLY, or YEARLY)`,
          );
        }
        freq = upper as RruleFreq;
        break;
      }
      case "INTERVAL": {
        if (!POSITIVE_INT_RE.test(val)) {
          throw invalidRrule(text, `INTERVAL must be a positive integer, got '${val}'`);
        }
        const parsed = Number.parseInt(val, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw invalidRrule(text, `INTERVAL must be a positive integer, got '${val}'`);
        }
        interval = parsed;
        break;
      }
      case "COUNT": {
        if (!POSITIVE_INT_RE.test(val)) {
          throw invalidRrule(text, `COUNT must be a positive integer, got '${val}'`);
        }
        const parsed = Number.parseInt(val, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw invalidRrule(text, `COUNT must be a positive integer, got '${val}'`);
        }
        count = parsed;
        break;
      }
      case "UNTIL": {
        const parsed = parseUntil(val);
        if (parsed === undefined) {
          throw invalidRrule(text, `invalid UNTIL value '${val}' (expected date or UTC timestamp)`);
        }
        untilMs = parsed;
        break;
      }
      case "BYDAY": {
        const tokens = val.split(",");
        const indices = new Set<number>();
        for (const token of tokens) {
          const idx = WEEKDAY_TO_INDEX[token.toUpperCase()];
          if (idx === undefined) {
            throw invalidRrule(
              text,
              `invalid BYDAY entry '${token}' (expected MO..SU without ordinal prefixes)`,
            );
          }
          indices.add(idx);
        }
        byday = [...indices].sort((a, b) => a - b);
        break;
      }
      case "BYMONTHDAY": {
        const tokens = val.split(",");
        const days = new Set<number>();
        for (const token of tokens) {
          if (!SIGNED_INT_RE.test(token)) {
            throw invalidRrule(text, `invalid BYMONTHDAY entry '${token}'`);
          }
          const num = Number.parseInt(token, 10);
          if (!Number.isSafeInteger(num) || num === 0 || num < -31 || num > 31) {
            throw invalidRrule(text, `BYMONTHDAY '${token}' must be in 1..31 or -31..-1`);
          }
          days.add(num);
        }
        bymonthday = [...days];
        break;
      }
      case "WKST": {
        if (val.toUpperCase() !== "MO") {
          throw invalidRrule(text, `unsupported WKST '${val}' (only MO is supported)`);
        }
        break;
      }
      default:
        throw invalidRrule(text, `unsupported part '${key}'`);
    }
  }

  if (freq === undefined) {
    throw invalidRrule(text, "missing required FREQ part");
  }
  // ASSUMPTION: follow RFC 5545 §3.3.10 and reject rules that specify both COUNT and UNTIL.
  if (count !== undefined && untilMs !== undefined) {
    throw invalidRrule(text, "COUNT and UNTIL cannot both be specified");
  }
  if (byday !== undefined && freq !== "WEEKLY") {
    throw invalidRrule(text, "BYDAY is only supported with FREQ=WEEKLY");
  }
  if (bymonthday !== undefined && freq !== "MONTHLY") {
    throw invalidRrule(text, "BYMONTHDAY is only supported with FREQ=MONTHLY");
  }

  const rule: Rrule = { raw: text, freq, interval };
  if (count !== undefined) (rule as { count: number }).count = count;
  if (untilMs !== undefined) (rule as { untilMs: number }).untilMs = untilMs;
  if (byday !== undefined) (rule as { byday: readonly number[] }).byday = byday;
  if (bymonthday !== undefined) (rule as { bymonthday: readonly number[] }).bymonthday = bymonthday;
  return rule;
}

/** Non-throwing variant of `parseRrule` for lenient paths such as imported tasks. */
export function tryParseRrule(text: string): Rrule | undefined {
  try {
    return parseRrule(text);
  } catch {
    return undefined;
  }
}

function decrementCountInRaw(raw: string, nextCount: number): string {
  const hasPrefix = /^rrule:/i.test(raw);
  const prefix = hasPrefix ? raw.slice(0, 6) : "";
  const body = hasPrefix ? raw.slice(6) : raw;
  const parts = body.split(";").map((part) => {
    const eqIdx = part.indexOf("=");
    if (eqIdx > 0 && part.slice(0, eqIdx).toUpperCase() === "COUNT") {
      return `${part.slice(0, eqIdx)}=${nextCount}`;
    }
    return part;
  });
  return `${prefix}${parts.join(";")}`;
}

function resolveMonthDays(year: number, month: number, bymonthday: readonly number[]): number[] {
  const dim = daysInMonth(year, month);
  const resolved = new Set<number>();
  for (const spec of bymonthday) {
    const day = spec > 0 ? spec : dim + 1 + spec;
    if (day >= 1 && day <= dim) {
      resolved.add(day);
    }
  }
  return [...resolved].sort((a, b) => a - b);
}

/**
 * Computes the next occurrence strictly after `anchorMs` (UTC milliseconds) under `rule`.
 *
 * Returns `undefined` when the series has ended (`COUNT <= 1`, next occurrence exceeds `UNTIL`,
 * or no valid calendar date matches the rule).
 */
export function nextOccurrence(rule: Rrule, anchorMs: number): RruleNextOccurrence | undefined {
  if (!Number.isFinite(anchorMs)) return undefined;
  if (rule.count !== undefined && rule.count <= 1) return undefined;

  const anchor = new Date(anchorMs);
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth() + 1; // 1..12
  const day = anchor.getUTCDate(); // 1..31
  const hour = anchor.getUTCHours();
  const minute = anchor.getUTCMinutes();
  const second = anchor.getUTCSeconds();
  const ms = anchor.getUTCMilliseconds();

  let nextAt: number | undefined;

  switch (rule.freq) {
    case "DAILY": {
      nextAt = anchorMs + rule.interval * MS_PER_DAY;
      break;
    }
    case "WEEKLY": {
      if (!rule.byday || rule.byday.length === 0) {
        nextAt = anchorMs + rule.interval * 7 * MS_PER_DAY;
      } else {
        const anchorMonIdx = (anchor.getUTCDay() + 6) % 7; // 0 = MO .. 6 = SU
        const laterInWeek = rule.byday.find((d) => d > anchorMonIdx);
        if (laterInWeek !== undefined) {
          nextAt = anchorMs + (laterInWeek - anchorMonIdx) * MS_PER_DAY;
        } else {
          const firstDay = rule.byday[0] ?? 0;
          const deltaDays = rule.interval * 7 - anchorMonIdx + firstDay;
          nextAt = anchorMs + deltaDays * MS_PER_DAY;
        }
      }
      break;
    }
    case "MONTHLY": {
      if (rule.bymonthday && rule.bymonthday.length > 0) {
        const sameMonthDays = resolveMonthDays(year, month, rule.bymonthday);
        const laterInMonth = sameMonthDays.find((d) => d > day);
        if (laterInMonth !== undefined) {
          nextAt = makeUtcMs(year, month, laterInMonth, hour, minute, second, ms);
        } else {
          const baseTotalMonths = year * 12 + (month - 1);
          for (let step = 1; step <= MAX_MONTHLY_STEPS; step++) {
            const totalMonths = baseTotalMonths + step * rule.interval;
            const targetYear = Math.floor(totalMonths / 12);
            const targetMonth = (totalMonths % 12) + 1;
            const candidates = resolveMonthDays(targetYear, targetMonth, rule.bymonthday);
            const first = candidates[0];
            if (first !== undefined) {
              nextAt = makeUtcMs(targetYear, targetMonth, first, hour, minute, second, ms);
              break;
            }
          }
        }
      } else {
        const baseTotalMonths = year * 12 + (month - 1);
        for (let step = 1; step <= MAX_MONTHLY_STEPS; step++) {
          const totalMonths = baseTotalMonths + step * rule.interval;
          const targetYear = Math.floor(totalMonths / 12);
          const targetMonth = (totalMonths % 12) + 1;
          if (day <= daysInMonth(targetYear, targetMonth)) {
            nextAt = makeUtcMs(targetYear, targetMonth, day, hour, minute, second, ms);
            break;
          }
        }
      }
      break;
    }
    case "YEARLY": {
      for (let step = 1; step <= MAX_YEARLY_STEPS; step++) {
        const targetYear = year + step * rule.interval;
        if (day <= daysInMonth(targetYear, month)) {
          nextAt = makeUtcMs(targetYear, month, day, hour, minute, second, ms);
          break;
        }
      }
      break;
    }
  }

  if (nextAt === undefined || !Number.isFinite(nextAt)) return undefined;
  if (rule.untilMs !== undefined && nextAt > rule.untilMs) return undefined;

  const nextRule =
    rule.count !== undefined ? decrementCountInRaw(rule.raw, rule.count - 1) : rule.raw;

  return { at: nextAt, nextRule };
}
