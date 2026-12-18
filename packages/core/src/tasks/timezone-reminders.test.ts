import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { type Desk, openDesk } from "../desk.js";
import { DESK_TIMEZONE_SETTING_KEY } from "./timezone.js";

async function completeTask(desk: Desk, actor: string, id: string, result: string): Promise<void> {
  await desk.tasks.taskClaim(actor, { id });
  await desk.tasks.taskUpdate(actor, { id, state: "done", result });
}

describe("desk timezone for reminders, due events, markers, and recurrence", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("scheduler evaluation with desk timezone", () => {
    it("evaluates date-only and zoneless remind_at/due in Europe/Warsaw while keeping explicit offsets unchanged", async () => {
      // 2026-12-17T22:30:00Z = 2026-12-17 23:30 CET (30 min before local midnight in Warsaw)
      const clock = createFakeClock("2026-12-17T22:30:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      await desk.setTimezone("Europe/Warsaw");

      const dateOnlyTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Date-only reminder",
        body: "",
        assignee: "human:patryk",
        due: "2026-12-18",
        remind_at: "2026-12-18",
      });
      const zonelessTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Zoneless 09:00 local",
        body: "",
        assignee: "human:patryk",
        remind_at: "2026-12-18T09:00",
      });
      const explicitUtcTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Explicit UTC 09:00Z",
        body: "",
        assignee: "human:patryk",
        remind_at: "2026-12-18T09:00:00Z",
      });
      const explicitOffsetTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Explicit +02:00",
        body: "",
        assignee: "human:patryk",
        remind_at: "2026-12-18T09:00:00+02:00",
      });

      // 22:30Z (23:30 local): nothing fires yet
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // 23:00Z = 2026-12-18 00:00 local CET: date-only remind_at and due fire
      clock.set("2026-12-17T23:00:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({
        remindersEmitted: 1,
        dueEmittedTasks: 1,
      });

      let events = await desk.changes.listEvents({ kind: "task.remind" });
      expect(events.map((e) => e.concept_id)).toEqual([dateOnlyTask.id]);
      const dueEvents = await desk.changes.listEvents({ kind: "task.due" });
      expect(dueEvents.map((e) => e.concept_id)).toEqual([dateOnlyTask.id]);

      // 07:00Z: explicit +02:00 (09:00+02:00 = 07:00Z) fires; zoneless 09:00 CET (08:00Z) does NOT yet
      clock.set("2026-12-18T07:00:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
      events = await desk.changes.listEvents({ kind: "task.remind" });
      expect(events.map((e) => e.concept_id)).toEqual([explicitOffsetTask.id, dateOnlyTask.id]);

      // 08:00Z (09:00 local CET): zoneless 09:00 fires; explicit 09:00Z does NOT yet
      clock.set("2026-12-18T08:00:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
      events = await desk.changes.listEvents({ kind: "task.remind" });
      expect(events[0]?.concept_id).toBe(zonelessTask.id);

      // 09:00Z: explicit UTC 09:00Z fires
      clock.set("2026-12-18T09:00:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
      events = await desk.changes.listEvents({ kind: "task.remind" });
      expect(events[0]?.concept_id).toBe(explicitUtcTask.id);
    });

    it("keeps unchanged UTC behavior when desk timezone is unset or corrupted in DB", async () => {
      const clock = createFakeClock("2026-12-17T23:30:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      await desk.tasks.taskCreate("human:patryk", {
        title: "UTC date-only",
        body: "",
        remind_at: "2026-12-18",
      });

      // Without timezone, 23:30Z is before 00:00Z
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // Manually insert invalid timezone value into desk_settings: scheduler falls back to UTC cleanly
      await desk.storage.run(
        "INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)",
        [DESK_TIMEZONE_SETTING_KEY, "Not/A_Zone", clock.now()],
      );
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      clock.set("2026-12-18T00:00:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
    });

    it("handles spring-forward gap, fall-back overlap, and midnight DST gap in scheduler", async () => {
      // Europe/Warsaw spring-forward 2026-03-29 02:00 -> 03:00
      const clock = createFakeClock("2026-03-29T01:00:00.000Z"); // 03:00 CEST
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("Europe/Warsaw");

      const gapTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Gap 02:30",
        body: "",
        remind_at: "2026-03-29T02:30",
      });

      // 01:00Z (03:00 CEST): 02:30 shifts forward by 1h to 03:30 CEST (01:30Z) -> not yet
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // 01:30Z (03:30 CEST): fires
      clock.set("2026-03-29T01:30:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
      expect((await desk.changes.listEvents({ kind: "task.remind" }))[0]?.concept_id).toBe(
        gapTask.id,
      );

      // Fall-back 2026-10-25 03:00 -> 02:00 (02:30 maps to earlier CEST = 00:30Z)
      clock.set("2026-10-25T00:29:00.000Z");
      const overlapTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Overlap 02:30",
        body: "",
        remind_at: "2026-10-25T02:30",
      });
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      clock.set("2026-10-25T00:30:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
      expect((await desk.changes.listEvents({ kind: "task.remind" }))[0]?.concept_id).toBe(
        overlapTask.id,
      );

      // Second 02:30 (01:30Z CET) must not fire again
      clock.set("2026-10-25T01:30:00.000Z");
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // America/Havana midnight spring-forward gap: 2026-03-08 00:00 -> 01:00 (05:00Z)
      const clock2 = createFakeClock("2026-03-08T04:59:00.000Z");
      const desk2 = await openDesk({ path: ":memory:", clock: clock2 });
      cleanups.push(() => desk2.close());
      await desk2.setTimezone("America/Havana");
      await desk2.tasks.taskCreate("human:patryk", {
        title: "Havana midnight gap",
        body: "",
        remind_at: "2026-03-08",
      });
      expect(await desk2.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      clock2.set("2026-03-08T05:00:00.000Z");
      expect(await desk2.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
    });
  });

  describe("marker behavior across timezone changes and notation-equivalent edits", () => {
    it("does not rewrite stored values or re-fire already emitted reminders when desk timezone changes", async () => {
      const clock = createFakeClock("2026-06-01T00:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // Emit reminder under default UTC
      const task = await desk.tasks.taskCreate("human:patryk", {
        title: "Already emitted",
        body: "",
        remind_at: "2026-06-01",
      });
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });

      // Change desk timezone to America/New_York (local midnight is 04:00Z)
      await desk.setTimezone("America/New_York");

      // Stored value is not rewritten
      const concept = (await desk.changes.read({ ids: [task.id] })).concepts[0];
      expect(concept?.task?.remind_at).toBe("2026-06-01");

      // Advance past New York local midnight: must NOT emit again
      clock.set("2026-06-01T05:00:00.000Z");
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);
    });

    it("treats date-only and zoneless local midnight as the same instant in markers and task_update, while distinct UTC midnight clears the marker", async () => {
      const clock = createFakeClock("2026-05-31T22:00:00.000Z"); // 2026-06-01 00:00 CEST in Warsaw
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("Europe/Warsaw");

      const task = await desk.tasks.taskCreate("human:patryk", {
        title: "Local midnight",
        body: "",
        remind_at: "2026-06-01",
      });
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });

      // Updating to zoneless 2026-06-01T00:00 is the exact same instant -> no-op, marker preserved
      await desk.tasks.taskUpdate("human:patryk", {
        id: task.id,
        remind_at: "2026-06-01T00:00",
      });
      const afterNoop = (await desk.changes.read({ ids: [task.id] })).concepts[0];
      expect(afterNoop?.task?.remind_at).toBe("2026-06-01");
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // Updating to explicit 2026-06-01T00:00:00Z is 02:00 local (different instant) -> clears marker
      await desk.tasks.taskUpdate("human:patryk", {
        id: task.id,
        remind_at: "2026-06-01T00:00:00Z",
      });
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      clock.set("2026-06-01T00:00:00.000Z");
      expect(await desk.scheduler.tick()).toMatchObject({ remindersEmitted: 1 });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(2);
    });
  });

  describe("local-calendar recurrence across DST transitions", () => {
    it("preserves local 09:00 across spring-forward and fall-back for zoneless timestamps", async () => {
      // Spring-forward: 2026-03-28 09:00 CET (08:00Z) -> 2026-03-29 09:00 CEST (07:00Z)
      const clock = createFakeClock("2026-03-28T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("Europe/Warsaw");

      const tSpring = await desk.tasks.taskCreate("human:patryk", {
        title: "Morning standup (spring)",
        body: "",
        due: "2026-03-28T09:00",
        recur: "FREQ=DAILY",
      });
      await completeTask(desk, "human:patryk", tSpring.id, "Done");
      const springEvents = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(springEvents[0]?.payload.due).toBe("2026-03-29T09:00:00");

      // Fall-back: 2026-10-24 09:00 CEST (07:00Z) -> 2026-10-25 09:00 CET (08:00Z)
      clock.set("2026-10-24T07:00:00.000Z");
      const tFall = await desk.tasks.taskCreate("human:patryk", {
        title: "Morning standup (fall)",
        body: "",
        due: "2026-10-24T09:00",
        recur: "FREQ=DAILY",
      });
      await completeTask(desk, "human:patryk", tFall.id, "Done");
      const fallEvents = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(fallEvents[0]?.payload.due).toBe("2026-10-25T09:00:00");
    });

    it("keeps date-only daily tasks as local YYYY-MM-DD and preserves wall-clock reminder offset across DST", async () => {
      const clock = createFakeClock("2026-03-28T10:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("Europe/Warsaw");

      // due local midnight 2026-03-29 (23:00Z CET), remind_at previous day 18:00 local (17:00Z CET)
      const t1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Daily check",
        body: "",
        due: "2026-03-29",
        remind_at: "2026-03-28T18:00",
        recur: "FREQ=DAILY;COUNT=3",
      });

      // Complete on 2026-03-29 10:00 CEST (08:00Z): next due is 2026-03-30 (date-only),
      // remind_at is 2026-03-29 18:00 local CEST = 2026-03-29T16:00:00.000Z
      clock.set("2026-03-29T08:00:00.000Z");
      await completeTask(desk, "human:patryk", t1.id, "Checked");

      const recur1 = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(recur1?.payload.due).toBe("2026-03-30");
      expect(recur1?.payload.remind_at).toBe("2026-03-29T18:00:00");
      const t2Id = recur1?.concept_id ?? "";
      const t2 = (await desk.changes.read({ ids: [t2Id] })).concepts[0];
      expect(t2?.task?.recur).toBe("FREQ=DAILY;COUNT=2");

      // Scheduler fires t2's reminder at 16:00Z (18:00 CEST) and due at 22:00Z (00:00 CEST 2026-03-30)
      clock.set("2026-03-29T15:59:00.000Z");
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      clock.set("2026-03-29T16:00:00.000Z");
      const remindTick = await desk.scheduler.tick();
      expect(remindTick.remindersEmitted).toBe(1);
      expect(remindTick.dueEmittedTasks).toBeUndefined();
      clock.set("2026-03-29T22:00:00.000Z");
      const dueTick = await desk.scheduler.tick();
      expect(dueTick.remindersEmitted).toBeUndefined();
      expect(dueTick.dueEmittedTasks).toBe(1);

      // Also verify wall-clock offset preservation when due & remind_at straddle the DST jump itself:
      // due = 2026-03-29T12:00 (10:00Z CEST), remind_at = 2026-03-28T18:00 (17:00Z CET -> 17 real hours, 18 wall hours)
      clock.set("2026-03-29T10:00:00.000Z");
      const straddle = await desk.tasks.taskCreate("human:patryk", {
        title: "DST straddle",
        body: "",
        due: "2026-03-29T12:00",
        remind_at: "2026-03-28T18:00",
        recur: "FREQ=DAILY",
      });
      await completeTask(desk, "human:patryk", straddle.id, "Done");
      const straddleRecur = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(straddleRecur?.payload.due).toBe("2026-03-30T12:00:00"); // 12:00 CEST, stored zoneless
      expect(straddleRecur?.payload.remind_at).toBe("2026-03-29T18:00:00"); // 18:00 CEST (wall offset -18h), stored zoneless
    });

    it("pre-records task_time:remind using timezone-aware instants when shifted reminder is past and new local due is future", async () => {
      // 2026-03-29T17:00:00Z = 19:00 CEST in Warsaw.
      // New due = 2026-03-30 (local midnight = 22:00Z -> in future).
      // New remind_at = 2026-03-29 18:00 CEST (16:00Z -> already in past).
      const clock = createFakeClock("2026-03-29T17:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("Europe/Warsaw");

      const t1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Late evening completion",
        body: "",
        due: "2026-03-29",
        remind_at: "2026-03-28T18:00",
        recur: "FREQ=DAILY",
      });
      await completeTask(desk, "human:patryk", t1.id, "Done at 19:00 local");

      const recur = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(recur?.payload.due).toBe("2026-03-30");
      expect(recur?.payload.remind_at).toBe("2026-03-29T18:00:00");

      // Next scheduler tick must NOT fire the already-past reminder, while due still fires at 22:00Z
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      clock.set("2026-03-29T22:00:00.000Z");
      const dueTick = await desk.scheduler.tick();
      expect(dueTick.remindersEmitted).toBeUndefined();
      expect(dueTick.dueEmittedTasks).toBe(1);
    });

    it("uses local weekdays for WEEKLY BYDAY and local end-of-day for date-only UNTIL", async () => {
      const clock = createFakeClock("2026-06-01T00:00:00.000Z"); // Sunday 20:00 EDT in New York
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("America/New_York");

      // Sunday 21:00 local in New York (Monday 01:00Z UTC!) with BYDAY=MO -> next day Monday 21:00 local
      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "NY Sunday evening to Monday",
        body: "",
        due: "2026-05-31T21:00",
        recur: "FREQ=WEEKLY;BYDAY=MO;UNTIL=2026-06-01",
      });
      clock.set("2026-06-01T01:30:00.000Z"); // Sunday 21:30 local
      await completeTask(desk, "human:patryk", t.id, "Done");

      // Monday 2026-06-01 21:00 EDT = 2026-06-02T01:00:00.000Z.
      // Date-only UNTIL=2026-06-01 in America/New_York ends at 2026-06-01 23:59:59.999 EDT = 2026-06-02T03:59:59.999Z,
      // so Monday 21:00 EDT is BEFORE local UNTIL and spawns cleanly!
      const recur = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(recur?.payload.due).toBe("2026-06-01T21:00:00");
    });

    it("keeps UTC-calendar recurrence unchanged for explicit Z and numeric offset anchors", async () => {
      const clock = createFakeClock("2026-03-28T09:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      await desk.setTimezone("Europe/Warsaw");

      const utcTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Explicit UTC daily",
        body: "",
        due: "2026-03-28T09:00:00Z",
        recur: "FREQ=DAILY",
      });
      const offsetTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Explicit +01:00 daily",
        body: "",
        due: "2026-03-28T09:00:00+01:00",
        recur: "FREQ=DAILY",
      });

      await completeTask(desk, "human:patryk", utcTask.id, "Done");
      await completeTask(desk, "human:patryk", offsetTask.id, "Done");

      const recurred = await desk.changes.listEvents({ kind: "task.recurred" });
      const dues = recurred.map((e) => e.payload.due);
      // Both advance by exact 24h UTC across the Warsaw spring-forward DST jump
      expect(dues).toContain("2026-03-29T09:00:00.000Z");
      expect(dues).toContain("2026-03-29T08:00:00.000Z");
    });
  });

  describe("recur UNTIL validation with desk timezone", () => {
    it("accepts zoneless and offset UNTIL timestamps only when a desk timezone is set", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      const zoneless = "FREQ=DAILY;UNTIL=2026-12-31T10:00:00";
      const offset = "FREQ=DAILY;UNTIL=2026-12-31T10:00:00+01:00";

      await expect(
        desk.tasks.taskCreate("human:patryk", {
          title: "Zoneless UNTIL without tz",
          body: "",
          due: "2026-12-18",
          recur: zoneless,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      await desk.setTimezone("Europe/Warsaw");
      const created = await desk.tasks.taskCreate("human:patryk", {
        title: "Zoneless UNTIL with tz",
        body: "",
        due: "2026-12-18",
        recur: zoneless,
      });
      await expect(
        desk.tasks.taskUpdate("human:patryk", { id: created.id, recur: offset }),
      ).resolves.toBeDefined();

      await desk.unsetTimezone();
      await expect(
        desk.tasks.taskUpdate("human:patryk", { id: created.id, recur: offset }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });
    });
  });

  describe("multi-step local recurrence keeps the local calendar across DST", () => {
    /** Completes `id`, returns the spawned task id and its stored due/remind_at. */
    async function completeAndNext(
      desk: Desk,
      id: string,
    ): Promise<{ id: string; due?: string; remind_at?: string }> {
      const before = (await desk.changes.listEvents({ kind: "task.recurred" })).length;
      await completeTask(desk, "human:patryk", id, "Done");
      const events = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(events.length).toBe(before + 1);
      const ev = events.find((e) => e.payload.previous === id);
      expect(ev).toBeDefined();
      const nextId = ev?.concept_id ?? "";
      const stored = (await desk.changes.read({ ids: [nextId] })).concepts[0]?.task;
      const out: { id: string; due?: string; remind_at?: string } = { id: nextId };
      if (stored?.due !== undefined) out.due = stored.due;
      if (stored?.remind_at !== undefined) out.remind_at = stored.remind_at;
      return out;
    }

    async function chain(
      desk: Desk,
      startId: string,
      completions: readonly string[],
    ): Promise<{ due?: string; remind_at?: string }[]> {
      const results: { due?: string; remind_at?: string }[] = [];
      let current = startId;
      for (const at of completions) {
        deskClock(desk).set(at);
        const next = await completeAndNext(desk, current);
        results.push(next);
        current = next.id;
      }
      return results;
    }
    const clocks = new WeakMap<Desk, ReturnType<typeof createFakeClock>>();
    function deskClock(desk: Desk): ReturnType<typeof createFakeClock> {
      const c = clocks.get(desk);
      if (c === undefined) throw new Error("no clock");
      return c;
    }
    async function openTz(): Promise<Desk> {
      const clock = createFakeClock("2026-01-01T00:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());
      clocks.set(desk, clock);
      await desk.setTimezone("Europe/Warsaw");
      return desk;
    }

    it("DAILY zoneless due stays at local 09:00 across spring-forward and fall-back", async () => {
      const desk = await openTz();
      const spring = await desk.tasks.taskCreate("human:patryk", {
        title: "Daily spring",
        body: "",
        due: "2026-03-27T09:00:00",
        recur: "FREQ=DAILY",
      });
      const s = await chain(desk, spring.id, [
        "2026-03-27T09:00:00.000Z",
        "2026-03-28T09:00:00.000Z",
        "2026-03-29T09:00:00.000Z",
        "2026-03-30T09:00:00.000Z",
      ]);
      expect(s.map((x) => x.due)).toEqual([
        "2026-03-28T09:00:00",
        "2026-03-29T09:00:00",
        "2026-03-30T09:00:00",
        "2026-03-31T09:00:00",
      ]);

      const fall = await desk.tasks.taskCreate("human:patryk", {
        title: "Daily fall",
        body: "",
        due: "2026-10-23T09:00:00",
        recur: "FREQ=DAILY",
      });
      const f = await chain(desk, fall.id, [
        "2026-10-23T09:00:00.000Z",
        "2026-10-24T09:00:00.000Z",
        "2026-10-25T09:00:00.000Z",
        "2026-10-26T09:00:00.000Z",
      ]);
      expect(f.map((x) => x.due)).toEqual([
        "2026-10-24T09:00:00",
        "2026-10-25T09:00:00",
        "2026-10-26T09:00:00",
        "2026-10-27T09:00:00",
      ]);
    });

    it("WEEKLY and MONTHLY zoneless due stay at local 09:00 across both DST transitions", async () => {
      const desk = await openTz();
      const weekly = await desk.tasks.taskCreate("human:patryk", {
        title: "Weekly",
        body: "",
        due: "2026-03-20T09:00:00",
        recur: "FREQ=WEEKLY",
      });
      const w = await chain(desk, weekly.id, [
        "2026-03-20T09:00:00.000Z",
        "2026-03-27T09:00:00.000Z",
        "2026-04-03T09:00:00.000Z",
      ]);
      expect(w.map((x) => x.due)).toEqual([
        "2026-03-27T09:00:00",
        "2026-04-03T09:00:00",
        "2026-04-10T09:00:00",
      ]);

      const weeklyFall = await desk.tasks.taskCreate("human:patryk", {
        title: "Weekly fall",
        body: "",
        due: "2026-10-16T09:00:00",
        recur: "FREQ=WEEKLY",
      });
      const wf = await chain(desk, weeklyFall.id, [
        "2026-10-16T09:00:00.000Z",
        "2026-10-23T09:00:00.000Z",
        "2026-10-30T09:00:00.000Z",
      ]);
      expect(wf.map((x) => x.due)).toEqual([
        "2026-10-23T09:00:00",
        "2026-10-30T09:00:00",
        "2026-11-06T09:00:00",
      ]);

      const monthly = await desk.tasks.taskCreate("human:patryk", {
        title: "Monthly",
        body: "",
        due: "2026-02-15T09:00:00",
        recur: "FREQ=MONTHLY",
      });
      const m = await chain(desk, monthly.id, [
        "2026-02-15T09:00:00.000Z",
        "2026-03-15T09:00:00.000Z",
        "2026-04-15T09:00:00.000Z",
      ]);
      expect(m.map((x) => x.due)).toEqual([
        "2026-03-15T09:00:00",
        "2026-04-15T09:00:00",
        "2026-05-15T09:00:00",
      ]);

      const monthlyFall = await desk.tasks.taskCreate("human:patryk", {
        title: "Monthly fall",
        body: "",
        due: "2026-09-15T09:00:00",
        recur: "FREQ=MONTHLY",
      });
      const mf = await chain(desk, monthlyFall.id, [
        "2026-09-15T09:00:00.000Z",
        "2026-10-15T09:00:00.000Z",
        "2026-11-15T09:00:00.000Z",
      ]);
      expect(mf.map((x) => x.due)).toEqual([
        "2026-10-15T09:00:00",
        "2026-11-15T09:00:00",
        "2026-12-15T09:00:00",
      ]);
    });

    it("date-only due with zoneless local remind_at keeps both local across DST, and zoneless remind_at anchor too", async () => {
      const desk = await openTz();
      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Date-only due + local reminder",
        body: "",
        due: "2026-03-28",
        remind_at: "2026-03-27T18:00",
        recur: "FREQ=DAILY",
      });
      const r = await chain(desk, t.id, [
        "2026-03-28T12:00:00.000Z",
        "2026-03-29T12:00:00.000Z",
        "2026-03-30T12:00:00.000Z",
      ]);
      expect(r.map((x) => [x.due, x.remind_at])).toEqual([
        ["2026-03-29", "2026-03-28T18:00:00"],
        ["2026-03-30", "2026-03-29T18:00:00"],
        ["2026-03-31", "2026-03-30T18:00:00"],
      ]);

      const fall = await desk.tasks.taskCreate("human:patryk", {
        title: "Date-only due + local reminder fall",
        body: "",
        due: "2026-10-24",
        remind_at: "2026-10-23T18:00",
        recur: "FREQ=DAILY",
      });
      const rf = await chain(desk, fall.id, [
        "2026-10-24T12:00:00.000Z",
        "2026-10-25T12:00:00.000Z",
        "2026-10-26T12:00:00.000Z",
      ]);
      expect(rf.map((x) => [x.due, x.remind_at])).toEqual([
        ["2026-10-25", "2026-10-24T18:00:00"],
        ["2026-10-26", "2026-10-25T18:00:00"],
        ["2026-10-27", "2026-10-26T18:00:00"],
      ]);

      // remind_at-only anchor (no due), zoneless
      const rem = await desk.tasks.taskCreate("human:patryk", {
        title: "Reminder only",
        body: "",
        remind_at: "2026-03-27T09:00",
        recur: "FREQ=DAILY",
      });
      const rr = await chain(desk, rem.id, [
        "2026-03-27T09:00:00.000Z",
        "2026-03-28T09:00:00.000Z",
        "2026-03-29T09:00:00.000Z",
      ]);
      expect(rr.map((x) => x.remind_at)).toEqual([
        "2026-03-28T09:00:00",
        "2026-03-29T09:00:00",
        "2026-03-30T09:00:00",
      ]);
    });

    it("preserves the intended wall-clock for local times in a DST gap or overlap across steps", async () => {
      const desk = await openTz();
      // 02:30 does not exist on 2026-03-29 (gap) -> fires at 03:30 CEST, but the stored wall time stays 02:30.
      const gap = await desk.tasks.taskCreate("human:patryk", {
        title: "Gap series",
        body: "",
        due: "2026-03-28T02:30",
        recur: "FREQ=DAILY",
      });
      const g = await chain(desk, gap.id, [
        "2026-03-28T09:00:00.000Z",
        "2026-03-29T09:00:00.000Z",
        "2026-03-30T09:00:00.000Z",
      ]);
      expect(g.map((x) => x.due)).toEqual([
        "2026-03-29T02:30:00",
        "2026-03-30T02:30:00",
        "2026-03-31T02:30:00",
      ]);

      // 02:30 occurs twice on 2026-10-25 (overlap); stored wall time stays 02:30.
      const overlap = await desk.tasks.taskCreate("human:patryk", {
        title: "Overlap series",
        body: "",
        due: "2026-10-24T02:30",
        recur: "FREQ=DAILY",
      });
      const o = await chain(desk, overlap.id, [
        "2026-10-24T09:00:00.000Z",
        "2026-10-25T09:00:00.000Z",
        "2026-10-26T09:00:00.000Z",
      ]);
      expect(o.map((x) => x.due)).toEqual([
        "2026-10-25T02:30:00",
        "2026-10-26T02:30:00",
        "2026-10-27T02:30:00",
      ]);
    });
  });
});
