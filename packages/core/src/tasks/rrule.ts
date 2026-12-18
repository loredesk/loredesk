import { LoredeskError } from "../errors.js";
import {
  daysInMonth,
  isValidCalendarDate,
  isValidTaskTimeMs,
  MAX_TASK_TIME_MS,
  makeUtcMs,
} from "./time.js";
import { floatingMsToUtcMs, localPartsToUtcMs, utcMsToFloatingMs } from "./timezone.js";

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

export interface RruleLocalNextOccurrence extends RruleNextOccurrence {
  /** Floating local wall-clock timestamp (local calendar components packed into UTC ms). */
  floatingAt: number;
}

/** Maximum accepted RRULE `INTERVAL` value (keeps normal anchor steps well within years 0000..9999). */
export const MAX_RRULE_INTERVAL = 1_000;
/** Maximum accepted RRULE `COUNT` value. */
export const MAX_RRULE_COUNT = 10_000;
/** Maximum number of entries in `BYDAY` (7 distinct weekdays). */
export const MAX_RRULE_BYDAY = 7;
/** Maximum number of entries in `BYMONTHDAY` (62 distinct values across -31..-1 and 1..31). */
export const MAX_RRULE_BYMONTHDAY = 62;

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
const COMPACT_TS_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i;
const ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))?$/i;
const POSITIVE_INT_RE = /^\d+$/;
const SIGNED_INT_RE = /^-?\d+$/;
const MAX_LOCAL_DST_SEARCH_STEPS = 10;

function invalidRrule(raw: string, reason: string): LoredeskError {
  return new LoredeskError("INVALID_INPUT", `Invalid recur rule '${raw}': ${reason}`, {
    field: "recur",
  });
}

function parseUntil(raw: string, timeZone?: string): number | undefined {
  const compactDate = COMPACT_DATE_RE.exec(raw);
  if (compactDate) {
    const year = Number.parseInt(compactDate[1] ?? "", 10);
    const month = Number.parseInt(compactDate[2] ?? "", 10);
    const day = Number.parseInt(compactDate[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    const utcMs =
      timeZone !== undefined
        ? localPartsToUtcMs(
            { year, month, day, hour: 23, minute: 59, second: 59, ms: 999 },
            timeZone,
          )
        : makeUtcMs(year, month, day, 23, 59, 59, 999);
    return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
  }

  const isoDate = ISO_DATE_RE.exec(raw);
  if (isoDate) {
    const year = Number.parseInt(isoDate[1] ?? "", 10);
    const month = Number.parseInt(isoDate[2] ?? "", 10);
    const day = Number.parseInt(isoDate[3] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    const utcMs =
      timeZone !== undefined
        ? localPartsToUtcMs(
            { year, month, day, hour: 23, minute: 59, second: 59, ms: 999 },
            timeZone,
          )
        : makeUtcMs(year, month, day, 23, 59, 59, 999);
    return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
  }

  const compactTs = COMPACT_TS_RE.exec(raw);
  if (compactTs) {
    const year = Number.parseInt(compactTs[1] ?? "", 10);
    const month = Number.parseInt(compactTs[2] ?? "", 10);
    const day = Number.parseInt(compactTs[3] ?? "", 10);
    const hour = Number.parseInt(compactTs[4] ?? "", 10);
    const minute = Number.parseInt(compactTs[5] ?? "", 10);
    const second = Number.parseInt(compactTs[6] ?? "", 10);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    const hasZone = compactTs[7] !== undefined;
    // ASSUMPTION: without a desk timezone, UNTIL keeps the pre-#85 grammar (UTC timestamps end in Z).
    if (!hasZone && timeZone === undefined) return undefined;
    const utcMs =
      !hasZone && timeZone !== undefined
        ? localPartsToUtcMs({ year, month, day, hour, minute, second, ms: 0 }, timeZone)
        : makeUtcMs(year, month, day, hour, minute, second, 0);
    return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
  }

  const isoTs = ISO_TS_RE.exec(raw);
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
    const zoneStr = isoTs[8];
    // ASSUMPTION: without a desk timezone, UNTIL keeps the pre-#85 grammar (zoneless and offset
    // timestamps are rejected); with one, zoneless means local wall time and offsets keep their instant.
    if (zoneStr?.toUpperCase() !== "Z" && timeZone === undefined) return undefined;
    if (zoneStr === undefined && timeZone !== undefined) {
      const utcMs = localPartsToUtcMs({ year, month, day, hour, minute, second, ms }, timeZone);
      return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
    }
    let offsetMs = 0;
    const signStr = isoTs[9];
    if (signStr !== undefined) {
      const offHour = Number.parseInt(isoTs[10] ?? "", 10);
      const offMin = Number.parseInt(isoTs[11] ?? "", 10);
      if (offHour > 23 || offMin > 59) return undefined;
      const sign = signStr === "+" ? 1 : -1;
      offsetMs = sign * (offHour * 60 + offMin) * 60_000;
    }
    const utcMs = makeUtcMs(year, month, day, hour, minute, second, ms) - offsetMs;
    return isValidTaskTimeMs(utcMs) ? utcMs : undefined;
  }

  return undefined;
}

/**
 * Parses and validates an RFC 5545 RRULE subset.
 *
 * Supported parts (case-insensitive keys, optional `"RRULE:"` prefix):
 * - `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY`
 * - `INTERVAL=<int 1..MAX_RRULE_INTERVAL>` (default 1, max 1000)
 * - `COUNT=<int 1..MAX_RRULE_COUNT>` (max 10000, mutually exclusive with `UNTIL`)
 * - `UNTIL=<date or timestamp>` (date means end of that UTC day, or end of that local day when `timeZone` is set;
 *   timestamps with `Z` or `±HH:MM` keep their instant; zoneless timestamps use `timeZone` or UTC)
 * - `BYDAY=<MO..SU list>` (only for `FREQ=WEEKLY`, up to 7 entries, no ordinal prefixes)
 * - `BYMONTHDAY=<1..31 or -31..-1 list>` (only for `FREQ=MONTHLY`, up to 62 entries)
 * - `WKST=MO` (accepted; any other value is rejected)
 *
 * Throws `LoredeskError("INVALID_INPUT", ..., { field: "recur" })` on invalid or unsupported rules.
 */
export function parseRrule(text: string, timeZone?: string): Rrule {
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
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_RRULE_INTERVAL) {
          throw invalidRrule(
            text,
            `INTERVAL must be an integer between 1 and ${MAX_RRULE_INTERVAL}, got '${val}'`,
          );
        }
        interval = parsed;
        break;
      }
      case "COUNT": {
        if (!POSITIVE_INT_RE.test(val)) {
          throw invalidRrule(text, `COUNT must be a positive integer, got '${val}'`);
        }
        const parsed = Number.parseInt(val, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_RRULE_COUNT) {
          throw invalidRrule(
            text,
            `COUNT must be an integer between 1 and ${MAX_RRULE_COUNT}, got '${val}'`,
          );
        }
        count = parsed;
        break;
      }
      case "UNTIL": {
        const parsed = parseUntil(val, timeZone);
        if (parsed === undefined) {
          throw invalidRrule(text, `invalid UNTIL value '${val}' (expected date or timestamp)`);
        }
        untilMs = parsed;
        break;
      }
      case "BYDAY": {
        const tokens = val.split(",");
        if (tokens.length > MAX_RRULE_BYDAY) {
          throw invalidRrule(text, `BYDAY accepts at most ${MAX_RRULE_BYDAY} entries`);
        }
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
        if (tokens.length > MAX_RRULE_BYMONTHDAY) {
          throw invalidRrule(text, `BYMONTHDAY accepts at most ${MAX_RRULE_BYMONTHDAY} entries`);
        }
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
export function tryParseRrule(text: string, timeZone?: string): Rrule | undefined {
  try {
    return parseRrule(text, timeZone);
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

function nextOccurrenceUtc(
  rule: Rrule,
  anchorMs: number,
  afterMs?: number,
): RruleNextOccurrence | undefined {
  if (!isValidTaskTimeMs(anchorMs)) return undefined;
  if (afterMs !== undefined && (!Number.isFinite(afterMs) || afterMs > MAX_TASK_TIME_MS)) {
    return undefined;
  }
  if (!Number.isSafeInteger(rule.interval) || rule.interval < 1) return undefined;
  if (rule.count !== undefined && rule.count <= 1) return undefined;

  const targetAfterMs = afterMs !== undefined ? Math.max(anchorMs, afterMs) : anchorMs;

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
      const stepMs = rule.interval * MS_PER_DAY;
      if (!Number.isSafeInteger(stepMs) || stepMs <= 0) return undefined;
      let steps =
        targetAfterMs > anchorMs ? Math.floor((targetAfterMs - anchorMs) / stepMs) + 1 : 1;
      if (!Number.isSafeInteger(steps) || steps < 1) return undefined;
      for (let i = 0; i < 4 && steps > 1 && anchorMs + (steps - 1) * stepMs > targetAfterMs; i++) {
        steps--;
      }
      for (let i = 0; i < 4 && anchorMs + steps * stepMs <= targetAfterMs; i++) {
        steps++;
      }
      nextAt = anchorMs + steps * stepMs;
      break;
    }
    case "WEEKLY": {
      const periodMs = rule.interval * 7 * MS_PER_DAY;
      if (!Number.isSafeInteger(periodMs) || periodMs <= 0) return undefined;
      if (!rule.byday || rule.byday.length === 0) {
        let steps =
          targetAfterMs > anchorMs ? Math.floor((targetAfterMs - anchorMs) / periodMs) + 1 : 1;
        if (!Number.isSafeInteger(steps) || steps < 1) return undefined;
        for (
          let i = 0;
          i < 4 && steps > 1 && anchorMs + (steps - 1) * periodMs > targetAfterMs;
          i++
        ) {
          steps--;
        }
        for (let i = 0; i < 4 && anchorMs + steps * periodMs <= targetAfterMs; i++) {
          steps++;
        }
        nextAt = anchorMs + steps * periodMs;
      } else {
        const anchorMonIdx = (anchor.getUTCDay() + 6) % 7; // 0 = MO .. 6 = SU
        const week0MonMs = anchorMs - anchorMonIdx * MS_PER_DAY;
        for (const d of rule.byday) {
          if (d <= anchorMonIdx) continue;
          const cand = week0MonMs + d * MS_PER_DAY;
          if (cand > targetAfterMs) {
            nextAt = cand;
            break;
          }
        }
        if (nextAt === undefined) {
          const wStart =
            targetAfterMs > week0MonMs
              ? Math.max(1, Math.floor((targetAfterMs - week0MonMs) / periodMs))
              : 1;
          if (!Number.isSafeInteger(wStart) || wStart < 1) return undefined;
          for (let w = wStart; w <= wStart + 2 && nextAt === undefined; w++) {
            const weekMonMs = week0MonMs + w * periodMs;
            for (const d of rule.byday) {
              const cand = weekMonMs + d * MS_PER_DAY;
              if (cand > targetAfterMs) {
                nextAt = cand;
                break;
              }
            }
          }
        }
      }
      break;
    }
    case "MONTHLY": {
      const baseTotalMonths = year * 12 + (month - 1);
      const targetDate = new Date(targetAfterMs);
      const targetTotalMonths = targetDate.getUTCFullYear() * 12 + targetDate.getUTCMonth();

      if (rule.bymonthday && rule.bymonthday.length > 0) {
        if (baseTotalMonths >= targetTotalMonths) {
          const sameMonthDays = resolveMonthDays(year, month, rule.bymonthday);
          for (const d of sameMonthDays) {
            if (d <= day) continue;
            const cand = makeUtcMs(year, month, d, hour, minute, second, ms);
            if (cand > targetAfterMs) {
              nextAt = cand;
              break;
            }
          }
        }
        if (nextAt === undefined) {
          const startStep =
            targetTotalMonths > baseTotalMonths
              ? Math.max(1, Math.ceil((targetTotalMonths - baseTotalMonths) / rule.interval))
              : 1;
          if (!Number.isSafeInteger(startStep) || startStep < 1) return undefined;
          for (let offset = 0; offset < MAX_MONTHLY_STEPS && nextAt === undefined; offset++) {
            const totalMonths = baseTotalMonths + (startStep + offset) * rule.interval;
            if (!Number.isSafeInteger(totalMonths)) break;
            const targetYear = Math.floor(totalMonths / 12);
            if (targetYear < 0 || targetYear > 9999) break;
            const targetMonth = (totalMonths % 12) + 1;
            const candidates = resolveMonthDays(targetYear, targetMonth, rule.bymonthday);
            for (const d of candidates) {
              const cand = makeUtcMs(targetYear, targetMonth, d, hour, minute, second, ms);
              if (cand > targetAfterMs) {
                nextAt = cand;
                break;
              }
            }
          }
        }
      } else {
        const startStep =
          targetTotalMonths > baseTotalMonths
            ? Math.max(1, Math.ceil((targetTotalMonths - baseTotalMonths) / rule.interval))
            : 1;
        if (!Number.isSafeInteger(startStep) || startStep < 1) return undefined;
        for (let offset = 0; offset < MAX_MONTHLY_STEPS; offset++) {
          const totalMonths = baseTotalMonths + (startStep + offset) * rule.interval;
          if (!Number.isSafeInteger(totalMonths)) break;
          const targetYear = Math.floor(totalMonths / 12);
          if (targetYear < 0 || targetYear > 9999) break;
          const targetMonth = (totalMonths % 12) + 1;
          if (day <= daysInMonth(targetYear, targetMonth)) {
            const cand = makeUtcMs(targetYear, targetMonth, day, hour, minute, second, ms);
            if (cand > targetAfterMs) {
              nextAt = cand;
              break;
            }
          }
        }
      }
      break;
    }
    case "YEARLY": {
      const targetYearBase = new Date(targetAfterMs).getUTCFullYear();
      const startStep =
        targetYearBase > year ? Math.max(1, Math.ceil((targetYearBase - year) / rule.interval)) : 1;
      if (!Number.isSafeInteger(startStep) || startStep < 1) return undefined;
      for (let offset = 0; offset < MAX_YEARLY_STEPS; offset++) {
        const targetYear = year + (startStep + offset) * rule.interval;
        if (!Number.isSafeInteger(targetYear) || targetYear < 0 || targetYear > 9999) break;
        if (day <= daysInMonth(targetYear, month)) {
          const cand = makeUtcMs(targetYear, month, day, hour, minute, second, ms);
          if (cand > targetAfterMs) {
            nextAt = cand;
            break;
          }
        }
      }
      break;
    }
  }

  if (nextAt === undefined || !isValidTaskTimeMs(nextAt)) return undefined;
  if (rule.untilMs !== undefined && nextAt > rule.untilMs) return undefined;

  const nextRule =
    rule.count !== undefined ? decrementCountInRaw(rule.raw, rule.count - 1) : rule.raw;

  return { at: nextAt, nextRule };
}

/**
 * Computes the next occurrence on the local calendar in `timeZone` starting from a "floating"
 * local wall-clock anchor (`anchorFloatingMs`, built with `makeUtcMs` from local components).
 *
 * `afterRealMs` (completion time `now`) and `rule.untilMs` are compared as real UTC instants,
 * handling 23h spring-forward and 25h fall-back DST transitions without skipping future
 * occurrences or double-consuming `COUNT`.
 */
export function nextLocalOccurrence(
  rule: Rrule,
  anchorFloatingMs: number,
  afterRealMs: number | undefined,
  timeZone: string,
): RruleLocalNextOccurrence | undefined {
  if (!isValidTaskTimeMs(anchorFloatingMs)) return undefined;
  if (
    afterRealMs !== undefined &&
    (!Number.isFinite(afterRealMs) || afterRealMs > MAX_TASK_TIME_MS)
  ) {
    return undefined;
  }
  if (!Number.isSafeInteger(rule.interval) || rule.interval < 1) return undefined;
  if (rule.count !== undefined && rule.count <= 1) return undefined;

  // Strip untilMs for floating search; compare UNTIL against the real UTC instant once resolved.
  const floatingRule: Rrule = {
    raw: rule.raw,
    freq: rule.freq,
    interval: rule.interval,
    ...(rule.count !== undefined ? { count: rule.count } : {}),
    ...(rule.byday !== undefined ? { byday: rule.byday } : {}),
    ...(rule.bymonthday !== undefined ? { bymonthday: rule.bymonthday } : {}),
  };

  let cursorFloating: number | undefined;
  if (afterRealMs !== undefined) {
    const afterFloating = utcMsToFloatingMs(afterRealMs, timeZone);
    // Step back 24h in floating space so spring-forward gap shifts can never hide a future occurrence.
    const probe = afterFloating - MS_PER_DAY;
    if (probe > MAX_TASK_TIME_MS) return undefined;
    cursorFloating = Math.max(anchorFloatingMs, probe);
  }

  for (let step = 0; step < MAX_LOCAL_DST_SEARCH_STEPS; step++) {
    const candidate = nextOccurrenceUtc(floatingRule, anchorFloatingMs, cursorFloating);
    if (!candidate) return undefined;
    const candFloating = candidate.at;
    const candRealMs = floatingMsToUtcMs(candFloating, timeZone);
    if (!isValidTaskTimeMs(candRealMs)) return undefined;
    if (afterRealMs === undefined || candRealMs > afterRealMs) {
      if (rule.untilMs !== undefined && candRealMs > rule.untilMs) return undefined;
      return { at: candRealMs, floatingAt: candFloating, nextRule: candidate.nextRule };
    }
    cursorFloating = candFloating;
  }

  return undefined;
}

/**
 * Computes the next occurrence strictly after `anchorMs` (and strictly after `afterMs` when
 * provided) in UTC milliseconds under `rule`.
 *
 * When `timeZone` is provided, recurrence steps on the local wall-clock calendar in `timeZone`
 * (preserving local time across DST transitions and using local weekdays/dates) while comparing
 * `afterMs` and `UNTIL` as real UTC instants.
 *
 * When `afterMs` is given (e.g. completion time `now`), occurrences `<= afterMs` are skipped so
 * late completions yield the first occurrence strictly in the future relative to `afterMs`.
 * Skipped occurrences do not consume `COUNT` (`COUNT` counts created tasks and decrements by 1).
 *
 * Returns `undefined` when the series has ended (`COUNT <= 1`, chosen occurrence exceeds `UNTIL`,
 * falls outside the valid 4-digit UTC year range `0000..9999`, or no valid calendar date matches
 * within bounded iteration limits).
 */
export function nextOccurrence(
  rule: Rrule,
  anchorMs: number,
  afterMs?: number,
  timeZone?: string,
): RruleNextOccurrence | undefined {
  if (timeZone === undefined) {
    return nextOccurrenceUtc(rule, anchorMs, afterMs);
  }
  if (!isValidTaskTimeMs(anchorMs)) return undefined;
  const anchorFloatingMs = utcMsToFloatingMs(anchorMs, timeZone);
  const occ = nextLocalOccurrence(rule, anchorFloatingMs, afterMs, timeZone);
  return occ ? { at: occ.at, nextRule: occ.nextRule } : undefined;
}
