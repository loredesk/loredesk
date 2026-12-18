import { describe, expect, it } from "vitest";
import { LoredeskError } from "../errors.js";
import {
  MAX_RRULE_BYDAY,
  MAX_RRULE_BYMONTHDAY,
  MAX_RRULE_COUNT,
  MAX_RRULE_INTERVAL,
  nextOccurrence,
  parseRrule,
  type Rrule,
  tryParseRrule,
} from "./rrule.js";
import {
  formatTaskTime,
  isDateOnlyTaskTime,
  MAX_TASK_TIME_MS,
  MIN_TASK_TIME_MS,
  parseTaskTime,
  shiftTaskTime,
} from "./time.js";

describe("task time parsing", () => {
  it("parses valid ISO 8601 dates and timestamps to UTC instants", () => {
    expect(parseTaskTime("2026-12-17")).toBe(Date.parse("2026-12-17T00:00:00.000Z"));
    expect(parseTaskTime("2024-02-29")).toBe(Date.parse("2024-02-29T00:00:00.000Z"));
    expect(parseTaskTime("2000-02-29")).toBe(Date.parse("2000-02-29T00:00:00.000Z"));

    expect(parseTaskTime("2026-12-17T09:30Z")).toBe(Date.parse("2026-12-17T09:30:00.000Z"));
    expect(parseTaskTime("2026-12-17T09:30:45Z")).toBe(Date.parse("2026-12-17T09:30:45.000Z"));
    expect(parseTaskTime("2026-12-17T09:30:45.5Z")).toBe(Date.parse("2026-12-17T09:30:45.500Z"));
    expect(parseTaskTime("2026-12-17T09:30:45.123Z")).toBe(Date.parse("2026-12-17T09:30:45.123Z"));
    expect(parseTaskTime("2026-12-17T09:30:45.123999Z")).toBe(
      Date.parse("2026-12-17T09:30:45.123Z"),
    );

    // No zone is treated as UTC
    expect(parseTaskTime("2026-12-17T09:30")).toBe(Date.parse("2026-12-17T09:30:00.000Z"));
    expect(parseTaskTime("2026-12-17T09:30:15")).toBe(Date.parse("2026-12-17T09:30:15.000Z"));

    // Numeric offsets normalize to UTC instant
    expect(parseTaskTime("2026-12-17T10:00:00+01:00")).toBe(Date.parse("2026-12-17T09:00:00.000Z"));
    expect(parseTaskTime("2026-12-17T04:00:00-05:00")).toBe(Date.parse("2026-12-17T09:00:00.000Z"));
    expect(parseTaskTime("2026-12-17T20:00:00-05:00")).toBe(Date.parse("2026-12-18T01:00:00.000Z"));
    expect(parseTaskTime("2026-12-17T11:30:00+02:00")).toBe(Date.parse("2026-12-17T09:30:00.000Z"));
    expect(parseTaskTime("2026-12-17T04:00-05:30")).toBe(Date.parse("2026-12-17T09:30:00.000Z"));
  });

  it("rejects invalid dates, timestamps, and prose", () => {
    for (const bad of [
      "",
      "tomorrow",
      "next Friday",
      "2026-02-30",
      "2026-02-29", // non-leap year
      "1900-02-29", // century non-leap year
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "2026-12-17 09:30:00Z",
      "2026-12-17T24:00:00Z",
      "2026-12-17T12:60:00Z",
      "2026-12-17T12:00:60Z",
      "2026-12-17T12:00:00+24:00",
      "2026-12-17T12:00:00-01:60",
      " 2026-12-17 ",
      "20261217",
    ]) {
      expect(parseTaskTime(bad), `expected '${bad}' to be rejected`).toBeUndefined();
    }
  });

  it("formats and shifts task times while preserving date-only vs timestamp style", () => {
    const DAY = 86_400_000;
    expect(isDateOnlyTaskTime("2026-12-17")).toBe(true);
    expect(isDateOnlyTaskTime("2026-02-30")).toBe(false);
    expect(isDateOnlyTaskTime("2026-12-17T00:00:00Z")).toBe(false);

    expect(formatTaskTime(Date.parse("2026-12-17T00:00:00.000Z"), "date")).toBe("2026-12-17");
    expect(formatTaskTime(Date.parse("2026-12-17T09:30:00.000Z"), "timestamp")).toBe(
      "2026-12-17T09:30:00.000Z",
    );

    expect(shiftTaskTime("2026-12-17", 3 * DAY)).toBe("2026-12-20");
    expect(shiftTaskTime("2026-12-17T10:00:00+01:00", DAY)).toBe("2026-12-18T09:00:00.000Z");
    expect(shiftTaskTime("2026-12-17T04:00:00-05:00", DAY)).toBe("2026-12-18T09:00:00.000Z");
    expect(shiftTaskTime("2026-12-17T11:30:00+02:00", DAY)).toBe("2026-12-18T09:30:00.000Z");
    expect(shiftTaskTime("not-a-date", DAY)).toBeUndefined();

    // Out-of-range and non-finite inputs never throw RangeError or produce "NaN" strings
    expect(formatTaskTime(Number.NaN, "date")).toBeUndefined();
    expect(formatTaskTime(Number.NaN, "timestamp")).toBeUndefined();
    expect(formatTaskTime(Number.POSITIVE_INFINITY, "date")).toBeUndefined();
    expect(formatTaskTime(Number.POSITIVE_INFINITY, "timestamp")).toBeUndefined();
    expect(formatTaskTime(MAX_TASK_TIME_MS + 1, "date")).toBeUndefined();
    expect(formatTaskTime(MAX_TASK_TIME_MS + 1, "timestamp")).toBeUndefined();
    expect(formatTaskTime(MIN_TASK_TIME_MS - 1, "date")).toBeUndefined();
    expect(formatTaskTime(MIN_TASK_TIME_MS - 1, "timestamp")).toBeUndefined();
    expect(formatTaskTime(1e18, "date")).toBeUndefined();
    expect(formatTaskTime(1e18, "timestamp")).toBeUndefined();

    expect(shiftTaskTime("9999-12-31", DAY)).toBeUndefined();
    expect(shiftTaskTime("9999-12-31T23:00:00Z", DAY)).toBeUndefined();
    expect(shiftTaskTime("2026-12-17", 200_000_000 * DAY)).toBeUndefined();
    expect(shiftTaskTime("2026-12-17T09:00:00Z", 200_000_000 * DAY)).toBeUndefined();
    expect(shiftTaskTime("2026-12-17", Number.POSITIVE_INFINITY)).toBeUndefined();

    // Offsets pushing UTC instant outside years 0000..9999 are rejected
    expect(parseTaskTime("9999-12-31T23:30:00-01:00")).toBeUndefined();
    expect(parseTaskTime("0000-01-01T00:30:00+01:00")).toBeUndefined();
  });
});

describe("RRULE parsing and nextOccurrence", () => {
  it("computes DAILY occurrences with INTERVAL and optional RRULE: prefix", () => {
    const rule = parseRrule("RRULE:freq=daily;interval=3");
    const anchor = Date.parse("2026-01-10T09:15:00.000Z");
    const next = nextOccurrence(rule, anchor);
    expect(next).toEqual({
      at: Date.parse("2026-01-13T09:15:00.000Z"),
      nextRule: "RRULE:freq=daily;interval=3",
    });
  });

  it("computes WEEKLY occurrences with and without BYDAY and INTERVAL", () => {
    const plain = parseRrule("FREQ=WEEKLY;INTERVAL=2");
    expect(nextOccurrence(plain, Date.parse("2026-01-05T08:00:00Z"))?.at).toBe(
      Date.parse("2026-01-19T08:00:00Z"),
    );

    // 2026-01-05 is Monday
    const byday = parseRrule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;WKST=MO");
    const occ2 = nextOccurrence(byday, Date.parse("2026-01-05T08:00:00Z"));
    expect(occ2?.at).toBe(Date.parse("2026-01-07T08:00:00Z")); // Wed same week

    const occ3 = nextOccurrence(byday, Date.parse("2026-01-07T08:00:00Z"));
    expect(occ3?.at).toBe(Date.parse("2026-01-09T08:00:00Z")); // Fri same week

    const occ4 = nextOccurrence(byday, Date.parse("2026-01-09T08:00:00Z"));
    expect(occ4?.at).toBe(Date.parse("2026-01-19T08:00:00Z")); // Mon after skipping 1 week
  });

  it("computes MONTHLY occurrences with BYMONTHDAY, negative month days, and month-end skipping", () => {
    const day10 = parseRrule("FREQ=MONTHLY;BYMONTHDAY=10");
    expect(nextOccurrence(day10, Date.parse("2026-01-10T00:00:00Z"))?.at).toBe(
      Date.parse("2026-02-10T00:00:00Z"),
    );

    // BYMONTHDAY=31 skips February (28 days) and April (30 days)
    const day31 = parseRrule("FREQ=MONTHLY;BYMONTHDAY=31");
    expect(nextOccurrence(day31, Date.parse("2026-01-31T00:00:00Z"))?.at).toBe(
      Date.parse("2026-03-31T00:00:00Z"),
    );
    expect(nextOccurrence(day31, Date.parse("2026-03-31T00:00:00Z"))?.at).toBe(
      Date.parse("2026-05-31T00:00:00Z"),
    );

    // Without BYMONTHDAY, uses anchor day and skips shorter months
    const implicit31 = parseRrule("FREQ=MONTHLY");
    expect(nextOccurrence(implicit31, Date.parse("2026-01-31T10:00:00Z"))?.at).toBe(
      Date.parse("2026-03-31T10:00:00Z"),
    );

    // Negative BYMONTHDAY=-1 hits last day of each month
    const lastDay = parseRrule("FREQ=MONTHLY;BYMONTHDAY=-1");
    expect(nextOccurrence(lastDay, Date.parse("2026-01-31T00:00:00Z"))?.at).toBe(
      Date.parse("2026-02-28T00:00:00Z"),
    );
    expect(nextOccurrence(lastDay, Date.parse("2024-01-31T00:00:00Z"))?.at).toBe(
      Date.parse("2024-02-29T00:00:00Z"),
    );

    // Multiple BYMONTHDAY values pick next day in same month before advancing
    const twice = parseRrule("FREQ=MONTHLY;BYMONTHDAY=1,15");
    expect(nextOccurrence(twice, Date.parse("2026-01-01T00:00:00Z"))?.at).toBe(
      Date.parse("2026-01-15T00:00:00Z"),
    );
    expect(nextOccurrence(twice, Date.parse("2026-01-15T00:00:00Z"))?.at).toBe(
      Date.parse("2026-02-01T00:00:00Z"),
    );
  });

  it("computes YEARLY occurrences and skips Feb 29 in non-leap years", () => {
    const yearly = parseRrule("FREQ=YEARLY");
    expect(nextOccurrence(yearly, Date.parse("2026-06-15T00:00:00Z"))?.at).toBe(
      Date.parse("2027-06-15T00:00:00Z"),
    );
    expect(nextOccurrence(yearly, Date.parse("2024-02-29T09:00:00Z"))?.at).toBe(
      Date.parse("2028-02-29T09:00:00Z"),
    );
  });

  it("decrements COUNT and ends the series when COUNT reaches 1", () => {
    const r3 = parseRrule("RRULE:FREQ=DAILY;COUNT=3");
    const occ2 = nextOccurrence(r3, Date.parse("2026-05-01T00:00:00Z"));
    expect(occ2).toEqual({
      at: Date.parse("2026-05-02T00:00:00Z"),
      nextRule: "RRULE:FREQ=DAILY;COUNT=2",
    });

    const r2 = parseRrule(occ2?.nextRule ?? "");
    const occ3 = nextOccurrence(r2, occ2?.at ?? 0);
    expect(occ3).toEqual({
      at: Date.parse("2026-05-03T00:00:00Z"),
      nextRule: "RRULE:FREQ=DAILY;COUNT=1",
    });

    const r1 = parseRrule(occ3?.nextRule ?? "");
    expect(nextOccurrence(r1, occ3?.at ?? 0)).toBeUndefined();
  });

  it("stops when next occurrence exceeds UNTIL (date or UTC timestamp)", () => {
    // Date UNTIL means end of that UTC day (23:59:59.999Z)
    const untilDate = parseRrule("FREQ=DAILY;UNTIL=2026-05-02");
    expect(nextOccurrence(untilDate, Date.parse("2026-05-01T23:00:00Z"))?.at).toBe(
      Date.parse("2026-05-02T23:00:00Z"),
    );
    expect(nextOccurrence(untilDate, Date.parse("2026-05-02T00:00:00Z"))).toBeUndefined();

    // Compact RFC 5545 UTC timestamp UNTIL
    const untilTs = parseRrule("FREQ=DAILY;UNTIL=20260502T100000Z");
    expect(nextOccurrence(untilTs, Date.parse("2026-05-01T10:00:00Z"))?.at).toBe(
      Date.parse("2026-05-02T10:00:00Z"),
    );
    expect(nextOccurrence(untilTs, Date.parse("2026-05-01T10:00:01Z"))).toBeUndefined();
  });

  it("skips occurrences <= afterMs for late completions without consuming COUNT", () => {
    // Regular next occurrence already in the future -> keep it
    const daily = parseRrule("FREQ=DAILY");
    expect(
      nextOccurrence(daily, Date.parse("2026-05-10T09:00:00Z"), Date.parse("2026-05-01T08:00:00Z"))
        ?.at,
    ).toBe(Date.parse("2026-05-11T09:00:00Z"));

    // DAILY completed several days late -> first strictly future day
    expect(
      nextOccurrence(daily, Date.parse("2026-05-01T00:00:00Z"), Date.parse("2026-05-05T08:00:00Z"))
        ?.at,
    ).toBe(Date.parse("2026-05-06T00:00:00Z"));

    // Exact match with afterMs is skipped (must be strictly > afterMs)
    expect(
      nextOccurrence(daily, Date.parse("2026-05-01T09:00:00Z"), Date.parse("2026-05-04T09:00:00Z"))
        ?.at,
    ).toBe(Date.parse("2026-05-05T09:00:00Z"));

    // DAILY with INTERVAL preserves phase from anchor
    const every3 = parseRrule("FREQ=DAILY;INTERVAL=3");
    expect(
      nextOccurrence(every3, Date.parse("2026-05-01T00:00:00Z"), Date.parse("2026-05-08T00:00:00Z"))
        ?.at,
    ).toBe(Date.parse("2026-05-10T00:00:00Z"));

    // WEEKLY with INTERVAL and BYDAY preserves week phase
    const biweekly = parseRrule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR");
    // 2026-01-05 is Monday; week 0: Jan 5,7,9; week 1: Jan 19,21,23; week 2: Feb 2,4,6
    expect(
      nextOccurrence(
        biweekly,
        Date.parse("2026-01-05T08:00:00Z"),
        Date.parse("2026-01-20T08:00:00Z"),
      )?.at,
    ).toBe(Date.parse("2026-01-21T08:00:00Z"));
    expect(
      nextOccurrence(
        biweekly,
        Date.parse("2026-01-05T08:00:00Z"),
        Date.parse("2026-01-23T08:00:00Z"),
      )?.at,
    ).toBe(Date.parse("2026-02-02T08:00:00Z"));

    // MONTHLY with INTERVAL and BYMONTHDAY
    const monthly = parseRrule("FREQ=MONTHLY;BYMONTHDAY=10;INTERVAL=2");
    expect(
      nextOccurrence(
        monthly,
        Date.parse("2026-01-10T00:00:00Z"),
        Date.parse("2026-04-01T00:00:00Z"),
      )?.at,
    ).toBe(Date.parse("2026-05-10T00:00:00Z"));

    // YEARLY Feb 29 leap year catch-up
    const yearly = parseRrule("FREQ=YEARLY");
    expect(
      nextOccurrence(yearly, Date.parse("2024-02-29T09:00:00Z"), Date.parse("2029-01-01T00:00:00Z"))
        ?.at,
    ).toBe(Date.parse("2032-02-29T09:00:00Z"));

    // COUNT is not consumed by skipped occurrences
    const counted = parseRrule("FREQ=DAILY;COUNT=3");
    expect(
      nextOccurrence(
        counted,
        Date.parse("2026-05-01T00:00:00Z"),
        Date.parse("2026-05-20T08:00:00Z"),
      ),
    ).toEqual({
      at: Date.parse("2026-05-21T00:00:00Z"),
      nextRule: "FREQ=DAILY;COUNT=2",
    });

    // UNTIL still ends series when first future occurrence exceeds UNTIL
    const bounded = parseRrule("FREQ=DAILY;UNTIL=2026-05-10");
    expect(
      nextOccurrence(
        bounded,
        Date.parse("2026-05-01T00:00:00Z"),
        Date.parse("2026-05-10T08:00:00Z"),
      ),
    ).toBeUndefined();
    expect(
      nextOccurrence(
        bounded,
        Date.parse("2026-05-01T00:00:00Z"),
        Date.parse("2026-05-09T08:00:00Z"),
      )?.at,
    ).toBe(Date.parse("2026-05-10T00:00:00Z"));
  });

  it("rejects invalid, unsupported, or duplicate RRULE parts with INVALID_INPUT", () => {
    const invalidRules = [
      "",
      "RRULE:",
      "INTERVAL=2", // missing FREQ
      "FREQ=HOURLY",
      "FREQ=MINUTELY",
      "FREQ=SECONDLY",
      "FREQ=UNKNOWN",
      "FREQ=DAILY;INTERVAL=0",
      "FREQ=DAILY;INTERVAL=-1",
      "FREQ=DAILY;INTERVAL=1.5",
      "FREQ=DAILY;COUNT=0",
      "FREQ=DAILY;COUNT=-2",
      "FREQ=DAILY;COUNT=2;UNTIL=2026-12-31", // COUNT + UNTIL
      "FREQ=DAILY;UNTIL=20260230",
      "FREQ=DAILY;UNTIL=2026-05-02T25:00:00Z",
      "FREQ=DAILY;UNTIL=2026-05-02T10:00:00+25:00",
      "FREQ=DAILY;UNTIL=not-a-date",
      "FREQ=WEEKLY;BYDAY=1MO",
      "FREQ=WEEKLY;BYDAY=-1FR",
      "FREQ=MONTHLY;BYDAY=MO",
      "FREQ=DAILY;BYMONTHDAY=10",
      "FREQ=MONTHLY;BYMONTHDAY=0",
      "FREQ=MONTHLY;BYMONTHDAY=32",
      "FREQ=MONTHLY;BYMONTHDAY=-32",
      "FREQ=WEEKLY;WKST=SU",
      "FREQ=DAILY;BYSETPOS=1",
      "FREQ=YEARLY;BYMONTH=1",
      "FREQ=YEARLY;BYYEARDAY=1",
      "FREQ=YEARLY;BYWEEKNO=1",
      "FREQ=DAILY;BYHOUR=9",
      "FREQ=DAILY;FREQ=WEEKLY",
      "FREQ=DAILY;INTERVAL=1;INTERVAL=2",
      "FREQ=DAILY;",
      "FREQ=DAILY;=1",
      "FREQ",
      `FREQ=DAILY;INTERVAL=${MAX_RRULE_INTERVAL + 1}`,
      "FREQ=DAILY;INTERVAL=200000000",
      `FREQ=DAILY;COUNT=${MAX_RRULE_COUNT + 1}`,
      "FREQ=DAILY;COUNT=999999999",
      `FREQ=WEEKLY;BYDAY=${Array.from({ length: MAX_RRULE_BYDAY + 1 }, () => "MO").join(",")}`,
      `FREQ=MONTHLY;BYMONTHDAY=${Array.from({ length: MAX_RRULE_BYMONTHDAY + 1 }, () => "1").join(",")}`,
    ];

    for (const raw of invalidRules) {
      let caught: unknown;
      try {
        parseRrule(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected '${raw}' to throw`).toBeInstanceOf(LoredeskError);
      expect((caught as LoredeskError).code).toBe("INVALID_INPUT");
      expect((caught as LoredeskError).details).toMatchObject({ field: "recur" });
      expect(tryParseRrule(raw)).toBeUndefined();
    }

    // Boundary values right at the caps are accepted
    expect(parseRrule(`FREQ=DAILY;INTERVAL=${MAX_RRULE_INTERVAL}`).interval).toBe(
      MAX_RRULE_INTERVAL,
    );
    expect(parseRrule(`FREQ=DAILY;COUNT=${MAX_RRULE_COUNT}`).count).toBe(MAX_RRULE_COUNT);
    expect(parseRrule("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU").byday).toHaveLength(
      MAX_RRULE_BYDAY,
    );
    const allMonthDays = [
      ...Array.from({ length: 31 }, (_, i) => String(i + 1)),
      ...Array.from({ length: 31 }, (_, i) => String(-(i + 1))),
    ];
    expect(parseRrule(`FREQ=MONTHLY;BYMONTHDAY=${allMonthDays.join(",")}`).bymonthday).toHaveLength(
      MAX_RRULE_BYMONTHDAY,
    );
  });

  it("returns undefined instead of throwing or overflowing when next occurrence exceeds year 9999", () => {
    const anchor2026 = Date.parse("2026-12-17T09:00:00.000Z");

    // Independently of parseRrule caps, manually constructed huge-interval rules return undefined
    for (const freq of ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const) {
      const hugeRule: Rrule = {
        raw: `FREQ=${freq};INTERVAL=200000000`,
        freq,
        interval: 200_000_000,
      };
      expect(nextOccurrence(hugeRule, anchor2026)).toBeUndefined();
    }

    // Valid-under-cap rules near year 9999 cleanly end the series
    expect(
      nextOccurrence(parseRrule("FREQ=DAILY;INTERVAL=1000"), Date.parse("9999-01-01T00:00:00Z")),
    ).toBeUndefined();
    expect(
      nextOccurrence(parseRrule("FREQ=WEEKLY;INTERVAL=100"), Date.parse("9999-01-01T00:00:00Z")),
    ).toBeUndefined();
    expect(
      nextOccurrence(parseRrule("FREQ=MONTHLY;INTERVAL=1000"), Date.parse("9950-01-01T00:00:00Z")),
    ).toBeUndefined();
    expect(
      nextOccurrence(parseRrule("FREQ=YEARLY;INTERVAL=1000"), Date.parse("9500-01-01T00:00:00Z")),
    ).toBeUndefined();
    expect(nextOccurrence(parseRrule("FREQ=DAILY"), anchor2026, MAX_TASK_TIME_MS)).toBeUndefined();
  });

  it("supports timezone-aware UNTIL (date-only local end of day, zoneless local, explicit offset)", () => {
    // Date-only UNTIL in Europe/Warsaw (CEST = UTC+2) means 2026-05-02 23:59:59.999 local = 21:59:59.999Z
    const localDateUntil = parseRrule("FREQ=DAILY;UNTIL=2026-05-02", "Europe/Warsaw");
    expect(localDateUntil.untilMs).toBe(Date.parse("2026-05-02T21:59:59.999Z"));
    expect(
      nextOccurrence(localDateUntil, Date.parse("2026-05-01T21:00:00Z"), undefined, "Europe/Warsaw")
        ?.at,
    ).toBe(Date.parse("2026-05-02T21:00:00Z"));
    expect(
      nextOccurrence(
        localDateUntil,
        Date.parse("2026-05-01T22:00:00Z"),
        undefined,
        "Europe/Warsaw",
      ),
    ).toBeUndefined();

    // Zoneless UNTIL timestamp uses desk timezone when set; without one the pre-#85 grammar rejects it
    const localTsUntil = parseRrule("FREQ=DAILY;UNTIL=2026-05-02T10:00:00", "Europe/Warsaw");
    expect(localTsUntil.untilMs).toBe(Date.parse("2026-05-02T08:00:00.000Z"));
    for (const rule of [
      "FREQ=DAILY;UNTIL=2026-05-02T10:00:00",
      "FREQ=DAILY;UNTIL=20260502T100000",
      "FREQ=DAILY;UNTIL=2026-05-02T10:00:00+02:00",
    ]) {
      expect(() => parseRrule(rule), rule).toThrow(LoredeskError);
    }

    // Explicit offset / Z keeps its exact instant regardless of timezone
    const offsetUntil = parseRrule(
      "FREQ=DAILY;UNTIL=2026-05-02T10:00:00+02:00",
      "America/New_York",
    );
    expect(offsetUntil.untilMs).toBe(Date.parse("2026-05-02T08:00:00.000Z"));
    const utcUntil = parseRrule("FREQ=DAILY;UNTIL=2026-05-02T10:00:00Z", "Europe/Warsaw");
    expect(utcUntil.untilMs).toBe(Date.parse("2026-05-02T10:00:00.000Z"));
  });

  it("computes local-calendar recurrence across spring-forward and fall-back DST transitions", () => {
    const daily = parseRrule("FREQ=DAILY");

    // Europe/Warsaw spring-forward (2026-03-29 02:00 -> 03:00): local 09:00 stays 09:00 (08:00Z -> 07:00Z)
    expect(
      nextOccurrence(daily, Date.parse("2026-03-28T08:00:00Z"), undefined, "Europe/Warsaw")?.at,
    ).toBe(Date.parse("2026-03-29T07:00:00.000Z"));

    // Europe/Warsaw fall-back (2026-10-25 03:00 -> 02:00): local 09:00 stays 09:00 (07:00Z -> 08:00Z)
    expect(
      nextOccurrence(daily, Date.parse("2026-10-24T07:00:00Z"), undefined, "Europe/Warsaw")?.at,
    ).toBe(Date.parse("2026-10-25T08:00:00.000Z"));

    // Spring-forward gap catch-up: daily at 02:30 local -> on 2026-03-29 it shifts to 03:30 CEST (01:30Z).
    // Completing at 01:15Z (03:15 CEST) must NOT skip 2026-03-29!
    expect(
      nextOccurrence(
        daily,
        Date.parse("2026-03-28T01:30:00Z"),
        Date.parse("2026-03-29T01:15:00Z"),
        "Europe/Warsaw",
      )?.at,
    ).toBe(Date.parse("2026-03-29T01:30:00.000Z"));
    // Completing at 01:30Z (exact shifted instant) skips to 2026-03-30 02:30 CEST (00:30Z)
    expect(
      nextOccurrence(
        daily,
        Date.parse("2026-03-28T01:30:00Z"),
        Date.parse("2026-03-29T01:30:00Z"),
        "Europe/Warsaw",
      )?.at,
    ).toBe(Date.parse("2026-03-30T00:30:00.000Z"));

    // Fall-back overlap catch-up: daily at 02:30 local -> on 2026-10-25 earlier occurrence is 00:30Z (CEST).
    // Completing during the second 02:15 (01:15Z CET) sees 00:30Z <= 01:15Z and advances to 2026-10-26 02:30 CET (01:30Z).
    expect(
      nextOccurrence(
        daily,
        Date.parse("2026-10-24T00:30:00Z"),
        Date.parse("2026-10-25T01:15:00Z"),
        "Europe/Warsaw",
      )?.at,
    ).toBe(Date.parse("2026-10-26T01:30:00.000Z"));

    // WEEKLY BYDAY uses local weekday: 2026-06-01T01:00Z is Monday UTC, Sunday 21:00 in America/New_York
    const weeklyMon = parseRrule("FREQ=WEEKLY;BYDAY=MO");
    expect(
      nextOccurrence(weeklyMon, Date.parse("2026-06-01T01:00:00Z"), undefined, "America/New_York")
        ?.at,
    ).toBe(Date.parse("2026-06-02T01:00:00.000Z"));
  });
});
