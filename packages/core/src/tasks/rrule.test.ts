import { describe, expect, it } from "vitest";
import { LoredeskError } from "../errors.js";
import { nextOccurrence, parseRrule, tryParseRrule } from "./rrule.js";
import { formatTaskTime, isDateOnlyTaskTime, parseTaskTime, shiftTaskTime } from "./time.js";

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
    expect(shiftTaskTime("2026-12-17T11:30:00+02:00", DAY)).toBe("2026-12-18T09:30:00.000Z");
    expect(shiftTaskTime("not-a-date", DAY)).toBeUndefined();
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
      "FREQ=DAILY;UNTIL=2026-05-02T10:00:00+02:00",
      "FREQ=DAILY;UNTIL=2026-05-02T10:00:00",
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
  });
});
