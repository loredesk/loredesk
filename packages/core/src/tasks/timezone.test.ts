import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { openDesk } from "../desk.js";
import { LoredeskError } from "../errors.js";
import { hasExplicitTimeZone, parseTaskTime, sameTaskTime } from "./time.js";
import {
  DESK_TIMEZONE_SETTING_KEY,
  floatingMsToUtcMs,
  getTimeZoneOffsetMs,
  loadDeskTimezone,
  localPartsToUtcMs,
  setDeskTimezone,
  unsetDeskTimezone,
  utcMsToFloatingMs,
  utcMsToLocalParts,
  validateDeskTimezone,
} from "./timezone.js";

const HOUR = 3_600_000;
const MINUTE = 60_000;

describe("desk timezone validation, storage, and DST conversion", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("validateDeskTimezone", () => {
    it("accepts valid IANA time zone names and normalizes matching casing", () => {
      expect(validateDeskTimezone("Europe/Warsaw")).toBe("Europe/Warsaw");
      expect(validateDeskTimezone("europe/warsaw")).toBe("Europe/Warsaw");
      expect(validateDeskTimezone("America/New_York")).toBe("America/New_York");
      expect(validateDeskTimezone("Asia/Kolkata")).toBe("Asia/Kolkata");
      expect(validateDeskTimezone("UTC")).toBe("UTC");
      expect(validateDeskTimezone("utc")).toBe("UTC");
      expect(validateDeskTimezone("America/Havana")).toBe("America/Havana");
      expect(validateDeskTimezone("America/Santiago")).toBe("America/Santiago");
      expect(validateDeskTimezone("Etc/GMT+1")).toBe("Etc/GMT+1");
    });

    it("rejects numeric offsets, empty strings, whitespace, and unknown zones with INVALID_INPUT", () => {
      const invalid = [
        "",
        "   ",
        "+01:00",
        "-05:00",
        "+00:00",
        "+01",
        "-05",
        "+0100",
        "\u221205:00",
        "UTC+1",
        "GMT+2",
        "Z",
        "Europe/Warsaw ",
        " Europe/Warsaw",
        "Mars/Olympus_Mons",
        "garbage",
        "Europe//Warsaw",
      ];

      for (const value of invalid) {
        let caught: unknown;
        try {
          validateDeskTimezone(value);
        } catch (err) {
          caught = err;
        }
        expect(caught, `expected '${value}' to throw`).toBeInstanceOf(LoredeskError);
        expect((caught as LoredeskError).code).toBe("INVALID_INPUT");
        expect((caught as LoredeskError).details).toEqual({ field: "timezone" });
      }
    });
  });

  describe("desk_settings persistence", () => {
    it("stores, loads, updates, and unsets desk.timezone and tolerates corrupted DB values", async () => {
      const clock = createFakeClock("2026-12-18T10:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      expect(await loadDeskTimezone(desk.storage)).toBeUndefined();
      expect(await desk.getTimezone()).toBeUndefined();

      expect(await setDeskTimezone(desk.storage, "Europe/Warsaw", clock.now())).toBe(
        "Europe/Warsaw",
      );
      expect(await loadDeskTimezone(desk.storage)).toBe("Europe/Warsaw");
      expect(await desk.getTimezone()).toBe("Europe/Warsaw");

      const row = await desk.storage.get<{ key: string; value: string; updated_at: string }>(
        "SELECT key, value, updated_at FROM desk_settings WHERE key = ?",
        [DESK_TIMEZONE_SETTING_KEY],
      );
      expect(row).toEqual({
        key: "desk.timezone",
        value: "Europe/Warsaw",
        updated_at: "2026-12-18T10:00:00.000Z",
      });

      clock.advance(5 * MINUTE);
      expect(await desk.setTimezone("America/New_York")).toBe("America/New_York");
      expect(await desk.getTimezone()).toBe("America/New_York");

      expect(await unsetDeskTimezone(desk.storage)).toBe(true);
      expect(await unsetDeskTimezone(desk.storage)).toBe(false);
      expect(await desk.getTimezone()).toBeUndefined();

      // Manually corrupted DB row is treated as unset rather than crashing.
      await desk.storage.run(
        "INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)",
        [DESK_TIMEZONE_SETTING_KEY, "+01:00", clock.now()],
      );
      expect(await loadDeskTimezone(desk.storage)).toBeUndefined();

      await desk.storage.run("UPDATE desk_settings SET value = ? WHERE key = ?", [
        "Not/A_Real_Zone",
        DESK_TIMEZONE_SETTING_KEY,
      ]);
      expect(await loadDeskTimezone(desk.storage)).toBeUndefined();
    });
  });

  describe("conversion helpers and DST rules", () => {
    it("handles Europe/Warsaw winter (UTC+1), summer (UTC+2), spring-forward gap, and fall-back overlap", () => {
      // Winter (CET = UTC+1)
      const winterUtc = localPartsToUtcMs(
        { year: 2026, month: 12, day: 18, hour: 9, minute: 0, second: 0, ms: 0 },
        "Europe/Warsaw",
      );
      expect(winterUtc).toBe(Date.parse("2026-12-18T08:00:00.000Z"));
      expect(getTimeZoneOffsetMs(winterUtc, "Europe/Warsaw")).toBe(1 * HOUR);
      expect(utcMsToLocalParts(winterUtc, "Europe/Warsaw")).toEqual({
        year: 2026,
        month: 12,
        day: 18,
        hour: 9,
        minute: 0,
        second: 0,
        ms: 0,
      });

      // Summer (CEST = UTC+2)
      const summerUtc = localPartsToUtcMs(
        { year: 2026, month: 6, day: 18, hour: 9, minute: 15, second: 30, ms: 456 },
        "Europe/Warsaw",
      );
      expect(summerUtc).toBe(Date.parse("2026-06-18T07:15:30.456Z"));
      expect(getTimeZoneOffsetMs(summerUtc, "Europe/Warsaw")).toBe(2 * HOUR);
      expect(utcMsToLocalParts(summerUtc, "Europe/Warsaw")).toEqual({
        year: 2026,
        month: 6,
        day: 18,
        hour: 9,
        minute: 15,
        second: 30,
        ms: 456,
      });

      // Spring-forward gap: 2026-03-29 02:00 -> 03:00 (CET -> CEST)
      // 01:59:59 exists in CET (00:59:59Z)
      expect(
        localPartsToUtcMs(
          { year: 2026, month: 3, day: 29, hour: 1, minute: 59, second: 59, ms: 0 },
          "Europe/Warsaw",
        ),
      ).toBe(Date.parse("2026-03-29T00:59:59.000Z"));

      // 02:00:00 is in gap -> 03:00:00 local CEST = 01:00:00Z
      const gapStart = localPartsToUtcMs(
        { year: 2026, month: 3, day: 29, hour: 2, minute: 0, second: 0, ms: 0 },
        "Europe/Warsaw",
      );
      expect(gapStart).toBe(Date.parse("2026-03-29T01:00:00.000Z"));
      expect(utcMsToLocalParts(gapStart, "Europe/Warsaw")).toMatchObject({
        year: 2026,
        month: 3,
        day: 29,
        hour: 3,
        minute: 0,
        second: 0,
      });

      // 02:30:00 is nonexistent -> shifted forward by gap length (1h) -> 03:30:00 local CEST = 01:30:00Z
      const gapMid = localPartsToUtcMs(
        { year: 2026, month: 3, day: 29, hour: 2, minute: 30, second: 0, ms: 0 },
        "Europe/Warsaw",
      );
      expect(gapMid).toBe(Date.parse("2026-03-29T01:30:00.000Z"));
      expect(utcMsToLocalParts(gapMid, "Europe/Warsaw")).toMatchObject({
        year: 2026,
        month: 3,
        day: 29,
        hour: 3,
        minute: 30,
        second: 0,
      });

      // 03:00:00 exists in CEST (01:00:00Z)
      expect(
        localPartsToUtcMs(
          { year: 2026, month: 3, day: 29, hour: 3, minute: 0, second: 0, ms: 0 },
          "Europe/Warsaw",
        ),
      ).toBe(Date.parse("2026-03-29T01:00:00.000Z"));

      // Fall-back overlap: 2026-10-25 03:00 -> 02:00 (CEST -> CET)
      // 02:30 occurs twice: 00:30Z (CEST, earlier) and 01:30Z (CET, later) -> maps to earlier occurrence
      const overlapMid = localPartsToUtcMs(
        { year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0, ms: 0 },
        "Europe/Warsaw",
      );
      expect(overlapMid).toBe(Date.parse("2026-10-25T00:30:00.000Z"));
      expect(getTimeZoneOffsetMs(overlapMid, "Europe/Warsaw")).toBe(2 * HOUR);
      expect(utcMsToLocalParts(overlapMid, "Europe/Warsaw")).toMatchObject({
        year: 2026,
        month: 10,
        day: 25,
        hour: 2,
        minute: 30,
      });

      // 03:00:00 exists uniquely in CET (02:00:00Z)
      expect(
        localPartsToUtcMs(
          { year: 2026, month: 10, day: 25, hour: 3, minute: 0, second: 0, ms: 0 },
          "Europe/Warsaw",
        ),
      ).toBe(Date.parse("2026-10-25T02:00:00.000Z"));
    });

    it("handles midnight DST transitions (America/Havana and America/Santiago)", () => {
      // America/Havana 2026-03-08: 00:00 -> 01:00 (UTC-5 -> UTC-4)
      // Date-only midnight falls in the gap -> 01:00 local = 05:00:00Z
      const havanaGapMidnight = parseTaskTime("2026-03-08", "America/Havana");
      expect(havanaGapMidnight).toBe(Date.parse("2026-03-08T05:00:00.000Z"));
      expect(utcMsToLocalParts(havanaGapMidnight ?? 0, "America/Havana")).toMatchObject({
        year: 2026,
        month: 3,
        day: 8,
        hour: 1,
        minute: 0,
      });

      // America/Havana 2026-11-01: 01:00 -> 00:00 (UTC-4 -> UTC-5)
      // Ambiguous midnight -> earlier occurrence (CDT, UTC-4) = 04:00:00Z
      const havanaOverlapMidnight = parseTaskTime("2026-11-01", "America/Havana");
      expect(havanaOverlapMidnight).toBe(Date.parse("2026-11-01T04:00:00.000Z"));

      // America/Santiago 2026-09-06: 00:00 -> 01:00 (UTC-4 -> UTC-3)
      const santiagoGapMidnight = parseTaskTime("2026-09-06", "America/Santiago");
      expect(santiagoGapMidnight).toBe(Date.parse("2026-09-06T04:00:00.000Z"));
      expect(utcMsToLocalParts(santiagoGapMidnight ?? 0, "America/Santiago")).toMatchObject({
        year: 2026,
        month: 9,
        day: 6,
        hour: 1,
        minute: 0,
      });
    });

    it("handles America/New_York, Asia/Kolkata (+05:30), and UTC", () => {
      // America/New_York winter (EST = UTC-5) & summer (EDT = UTC-4)
      expect(parseTaskTime("2026-01-15", "America/New_York")).toBe(
        Date.parse("2026-01-15T05:00:00.000Z"),
      );
      expect(parseTaskTime("2026-07-15T09:00", "America/New_York")).toBe(
        Date.parse("2026-07-15T13:00:00.000Z"),
      );
      // Spring-forward 2026-03-08 02:00 -> 03:00
      expect(parseTaskTime("2026-03-08T02:30", "America/New_York")).toBe(
        Date.parse("2026-03-08T07:30:00.000Z"),
      );
      // Fall-back 2026-11-01 02:00 -> 01:00 (ambiguous 01:30 -> earlier EDT = 05:30Z)
      expect(parseTaskTime("2026-11-01T01:30", "America/New_York")).toBe(
        Date.parse("2026-11-01T05:30:00.000Z"),
      );

      // Asia/Kolkata (UTC+05:30, no DST)
      const kolkataMidnight = parseTaskTime("2026-06-01", "Asia/Kolkata");
      expect(kolkataMidnight).toBe(Date.parse("2026-05-31T18:30:00.000Z"));
      expect(getTimeZoneOffsetMs(kolkataMidnight ?? 0, "Asia/Kolkata")).toBe(
        5 * HOUR + 30 * MINUTE,
      );

      // UTC
      expect(parseTaskTime("2026-06-01", "UTC")).toBe(Date.parse("2026-06-01T00:00:00.000Z"));
      expect(getTimeZoneOffsetMs(Date.parse("2026-06-01T00:00:00.000Z"), "UTC")).toBe(0);
      expect(utcMsToFloatingMs(Date.parse("2026-06-01T12:34:56.789Z"), "UTC")).toBe(
        Date.parse("2026-06-01T12:34:56.789Z"),
      );
      expect(floatingMsToUtcMs(Date.parse("2026-06-01T12:34:56.789Z"), "UTC")).toBe(
        Date.parse("2026-06-01T12:34:56.789Z"),
      );
    });
  });

  describe("parseTaskTime and sameTaskTime with timezone", () => {
    it("interprets date-only and zoneless timestamps in the desk timezone while keeping explicit offsets unchanged", () => {
      expect(hasExplicitTimeZone("2026-06-01")).toBe(false);
      expect(hasExplicitTimeZone("2026-06-01T09:00")).toBe(false);
      expect(hasExplicitTimeZone("2026-06-01T09:00:00Z")).toBe(true);
      expect(hasExplicitTimeZone("2026-06-01T09:00:00+02:00")).toBe(true);
      expect(hasExplicitTimeZone("2026-06-01T09:00:00-05:00")).toBe(true);

      // Without timezone: UTC
      expect(parseTaskTime("2026-06-01")).toBe(Date.parse("2026-06-01T00:00:00.000Z"));
      expect(parseTaskTime("2026-06-01T09:00")).toBe(Date.parse("2026-06-01T09:00:00.000Z"));

      // With Europe/Warsaw (UTC+2 in June)
      expect(parseTaskTime("2026-06-01", "Europe/Warsaw")).toBe(
        Date.parse("2026-05-31T22:00:00.000Z"),
      );
      expect(parseTaskTime("2026-06-01T09:00", "Europe/Warsaw")).toBe(
        Date.parse("2026-06-01T07:00:00.000Z"),
      );
      // Explicit Z and numeric offsets ignore desk timezone
      expect(parseTaskTime("2026-06-01T09:00:00Z", "Europe/Warsaw")).toBe(
        Date.parse("2026-06-01T09:00:00.000Z"),
      );
      expect(parseTaskTime("2026-06-01T09:00:00-04:00", "Europe/Warsaw")).toBe(
        Date.parse("2026-06-01T13:00:00.000Z"),
      );

      // Out-of-range UTC instants after timezone conversion are rejected
      expect(parseTaskTime("0000-01-01", "Europe/Warsaw")).toBeUndefined();
      expect(parseTaskTime("9999-12-31T23:30", "America/New_York")).toBeUndefined();
      expect(parseTaskTime("0000-01-01", "UTC")).toBe(Date.parse("0000-01-01T00:00:00.000Z"));

      // sameTaskTime compares timezone-aware instants
      expect(sameTaskTime("2026-06-01", "2026-06-01T00:00", "Europe/Warsaw")).toBe(true);
      expect(sameTaskTime("2026-06-01", "2026-05-31T22:00:00Z", "Europe/Warsaw")).toBe(true);
      expect(sameTaskTime("2026-06-01", "2026-06-01T00:00:00Z", "Europe/Warsaw")).toBe(false);
      // Identical stored strings always compare equal regardless of timezone
      expect(sameTaskTime("2026-06-01", "2026-06-01", "Europe/Warsaw")).toBe(true);
      expect(sameTaskTime("2026-06-01", "2026-06-01", "America/New_York")).toBe(true);
    });
  });
});
