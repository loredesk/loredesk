import { describe, expect, it } from "vitest";
import { LoredeskError } from "../errors.js";
import {
  computeDerivedSchedule,
  diffCalendarDays,
  extractCalendarDate,
  isIsoCalendarDate,
  isTaskBlockedOnHuman,
  parseIsoCalendarDate,
  todayCalendarDate,
  validateScheduleRange,
} from "./schedule.js";

describe("schedule calendar date helpers", () => {
  it("validates strict YYYY-MM-DD calendar dates including leap years", () => {
    expect(isIsoCalendarDate("2026-12-20")).toBe(true);
    expect(isIsoCalendarDate("2024-02-29")).toBe(true);
    expect(isIsoCalendarDate("2000-02-29")).toBe(true);

    expect(isIsoCalendarDate("2026-02-29")).toBe(false);
    expect(isIsoCalendarDate("2026-02-31")).toBe(false);
    expect(isIsoCalendarDate("2026-04-31")).toBe(false);
    expect(isIsoCalendarDate("2026-13-01")).toBe(false);
    expect(isIsoCalendarDate("2026-00-10")).toBe(false);
    expect(isIsoCalendarDate("2026-01-00")).toBe(false);
    expect(isIsoCalendarDate("2026-2-5")).toBe(false);
    expect(isIsoCalendarDate("2026-12-20T10:00:00Z")).toBe(false);
    expect(isIsoCalendarDate("next Friday")).toBe(false);
    expect(isIsoCalendarDate("")).toBe(false);
  });

  it("parseIsoCalendarDate returns valid dates and throws INVALID_SCHEDULE on invalid ones", () => {
    expect(parseIsoCalendarDate("2026-12-20", "due_date")).toBe("2026-12-20");

    for (const bad of ["2026-02-31", "2026-13-01", "2026-2-5", "2026-12-20T00:00:00Z", "bad"]) {
      let caught: unknown;
      try {
        parseIsoCalendarDate(bad, "start_date");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LoredeskError);
      expect((caught as LoredeskError).code).toBe("INVALID_SCHEDULE");
    }
  });

  it("extractCalendarDate extracts YYYY-MM-DD from date-only and ISO timestamps", () => {
    expect(extractCalendarDate(undefined)).toBeUndefined();
    expect(extractCalendarDate("2026-12-22")).toBe("2026-12-22");
    expect(extractCalendarDate("2026-12-22T18:30:00Z")).toBe("2026-12-22");
    expect(extractCalendarDate("2026-12-22T09:00:00+02:00")).toBe("2026-12-22");
    expect(extractCalendarDate("2026-12-22T09:00")).toBe("2026-12-22");
    expect(extractCalendarDate("2026-02-30T10:00:00Z")).toBeUndefined();
    expect(extractCalendarDate("next Friday")).toBeUndefined();
  });

  it("validateScheduleRange accepts equal or ordered dates and rejects start_date > due_date", () => {
    expect(() => validateScheduleRange(undefined, undefined)).not.toThrow();
    expect(() => validateScheduleRange("2026-12-20", undefined)).not.toThrow();
    expect(() => validateScheduleRange(undefined, "2026-12-20")).not.toThrow();
    expect(() => validateScheduleRange("2026-12-20", "2026-12-20")).not.toThrow();
    expect(() => validateScheduleRange("2026-12-10", "2026-12-20")).not.toThrow();

    let caught: unknown;
    try {
      validateScheduleRange("2026-12-25", "2026-12-20");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LoredeskError);
    expect((caught as LoredeskError).code).toBe("INVALID_SCHEDULE");
    expect((caught as LoredeskError).message).toBe("start_date must be on or before due_date");
    expect((caught as LoredeskError).details).toEqual({
      start_date: "2026-12-25",
      due_date: "2026-12-20",
    });
  });

  it("todayCalendarDate respects IANA timezones and falls back to UTC", () => {
    // 2026-12-20 23:30 UTC is already 2026-12-21 in Europe/Warsaw (+01:00)
    // and still 2026-12-20 in America/Los_Angeles (-08:00).
    expect(todayCalendarDate("2026-12-20T23:30:00.000Z")).toBe("2026-12-20");
    expect(todayCalendarDate("2026-12-20T23:30:00.000Z", "Europe/Warsaw")).toBe("2026-12-21");
    expect(todayCalendarDate("2026-12-20T03:30:00.000Z", "America/Los_Angeles")).toBe("2026-12-19");
    expect(todayCalendarDate("2026-12-20T23:30:00.000Z", "Invalid/Zone")).toBe("2026-12-20");
  });

  it("diffCalendarDays returns exact integer day counts across leap years", () => {
    expect(diffCalendarDays("2026-12-20", "2026-12-20")).toBe(0);
    expect(diffCalendarDays("2026-12-17", "2026-12-20")).toBe(3);
    expect(diffCalendarDays("2026-12-20", "2026-12-17")).toBe(-3);
    expect(diffCalendarDays("2024-02-28", "2024-03-01")).toBe(2);
    expect(diffCalendarDays("2026-02-28", "2026-03-01")).toBe(1);
  });
});

describe("computeDerivedSchedule", () => {
  const today = "2026-12-20";

  it("returns schedule_source 'none' when neither own nor descendant dates exist", () => {
    expect(computeDerivedSchedule({ state: "open", today })).toEqual({
      schedule_source: "none",
      is_overdue: false,
      is_due_today: false,
    });
  });

  it("computes overdue, due_today, and days_overdue for active vs finished tasks", () => {
    expect(
      computeDerivedSchedule({
        start_date: "2026-12-01",
        due_date: "2026-12-17",
        state: "open",
        today,
      }),
    ).toEqual({
      effective_start_date: "2026-12-01",
      effective_due_date: "2026-12-17",
      schedule_source: "explicit",
      is_overdue: true,
      is_due_today: false,
      days_overdue: 3,
    });

    expect(
      computeDerivedSchedule({
        due_date: "2026-12-20",
        state: "claimed",
        today,
      }),
    ).toEqual({
      effective_due_date: "2026-12-20",
      schedule_source: "explicit",
      is_overdue: false,
      is_due_today: true,
    });

    // Finished tasks (done / cancelled) are never overdue or due today.
    for (const finishedState of ["done", "cancelled"] as const) {
      expect(
        computeDerivedSchedule({
          due_date: "2026-12-10",
          state: finishedState,
          today,
        }),
      ).toEqual({
        effective_due_date: "2026-12-10",
        schedule_source: "explicit",
        is_overdue: false,
        is_due_today: false,
      });

      expect(
        computeDerivedSchedule({
          due_date: "2026-12-20",
          state: finishedState,
          today,
        }),
      ).toEqual({
        effective_due_date: "2026-12-20",
        schedule_source: "explicit",
        is_overdue: false,
        is_due_today: false,
      });
    }
  });

  it("derives effective range from descendants when own dates are absent", () => {
    const derived = computeDerivedSchedule({
      state: "open",
      today,
      descendantDates: [
        { due_date: "2026-12-18" },
        { start_date: "2026-12-05", due_date: "2027-01-12" },
        { start_date: "2026-12-09" },
      ],
    });
    expect(derived).toEqual({
      effective_start_date: "2026-12-05",
      effective_due_date: "2027-01-12",
      schedule_source: "derived",
      is_overdue: false,
      is_due_today: false,
    });
  });

  it("explicit own dates always override derived descendant dates", () => {
    const explicit = computeDerivedSchedule({
      start_date: "2026-12-12",
      due_date: "2026-12-28",
      state: "open",
      today,
      descendantDates: [{ start_date: "2026-12-01", due_date: "2027-02-01" }],
    });
    expect(explicit).toEqual({
      effective_start_date: "2026-12-12",
      effective_due_date: "2026-12-28",
      schedule_source: "explicit",
      is_overdue: false,
      is_due_today: false,
    });
  });
});

describe("isTaskBlockedOnHuman", () => {
  it("matches human-assigned open tasks, human blockers, and unattributed blocked tasks", () => {
    expect(isTaskBlockedOnHuman({ state: "open", assignee: "human:patryk" })).toBe(true);
    expect(isTaskBlockedOnHuman({ state: "claimed", assignee: "human:patryk" })).toBe(false);
    expect(isTaskBlockedOnHuman({ state: "done", assignee: "human:patryk" })).toBe(false);
    expect(isTaskBlockedOnHuman({ state: "cancelled", assignee: "human:patryk" })).toBe(false);

    expect(
      isTaskBlockedOnHuman({ state: "blocked", assignee: "agent:dev" }, [
        { assignee: "human:patryk" },
      ]),
    ).toBe(true);
    expect(
      isTaskBlockedOnHuman({ state: "blocked", assignee: "agent:dev" }, [
        { assignee: "agent:ops" },
      ]),
    ).toBe(false);
    // Blocked with no visible active blocker recorded counts as blocked on human
    expect(isTaskBlockedOnHuman({ state: "blocked", assignee: "agent:dev" }, [])).toBe(true);
    expect(isTaskBlockedOnHuman({ state: "open", assignee: "agent:dev" }, [])).toBe(false);
  });
});
