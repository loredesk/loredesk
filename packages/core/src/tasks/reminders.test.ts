import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { openDesk } from "../desk.js";
import { LoredeskError } from "../errors.js";
import { importFiles } from "../okf/import.js";
import { TASK_DUE_SETTING_PREFIX, TASK_REMIND_SETTING_PREFIX } from "../scheduler/reminders.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("task reminders, due events, and recurrence", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("task_create validation", () => {
    it("validates remind_at and recur while preserving v0.1 arbitrary due compatibility", async () => {
      const clock = createFakeClock("2026-12-16T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // Invalid remind_at -> INVALID_INPUT { field: "remind_at" }
      await expect(
        desk.tasks.taskCreate("human:patryk", {
          title: "Bad remind",
          body: "",
          remind_at: "tomorrow",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "remind_at" } });

      await expect(
        desk.tasks.taskCreate("human:patryk", {
          title: "Invalid calendar date",
          body: "",
          remind_at: "2026-02-30",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "remind_at" } });

      // Invalid recur -> INVALID_INPUT { field: "recur" }
      await expect(
        desk.tasks.taskCreate("human:patryk", {
          title: "Bad recur",
          body: "",
          due: "2026-12-20",
          recur: "FREQ=HOURLY",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      // INTERVAL / COUNT / BYMONTHDAY above documented caps -> INVALID_INPUT { field: "recur" }
      for (const cappedRule of [
        "FREQ=DAILY;INTERVAL=1001",
        "FREQ=DAILY;INTERVAL=200000000",
        "FREQ=DAILY;COUNT=10001",
        `FREQ=MONTHLY;BYMONTHDAY=${Array.from({ length: 63 }, () => "1").join(",")}`,
      ]) {
        await expect(
          desk.tasks.taskCreate("human:patryk", {
            title: "Over-cap recur",
            body: "",
            due: "2026-12-20",
            recur: cappedRule,
          }),
        ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });
      }

      // Recurrence requires a valid due or remind_at anchor
      await expect(
        desk.tasks.taskCreate("human:patryk", {
          title: "No anchor",
          body: "",
          recur: "FREQ=DAILY",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      await expect(
        desk.tasks.taskCreate("human:patryk", {
          title: "Unparsable due anchor",
          body: "",
          due: "next Friday",
          recur: "FREQ=DAILY",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      // v0.1 backward compatibility: arbitrary due still accepted without recur
      const legacy = await desk.tasks.taskCreate("human:patryk", {
        title: "Legacy due",
        body: "",
        due: "next Friday",
      });
      const legacyRead = (await desk.changes.read({ ids: [legacy.id] })).concepts[0];
      expect(legacyRead?.task?.due).toBe("next Friday");

      // Valid remind_at and recur stored verbatim (not rewritten)
      const created = await desk.tasks.taskCreate("human:patryk", {
        title: "Pay electricity bill",
        body: "Check meter.",
        due: "2026-12-20",
        remind_at: "2026-12-19T10:00:00+02:00",
        recur: "RRULE:FREQ=MONTHLY;BYMONTHDAY=20",
      });
      const read = (await desk.changes.read({ ids: [created.id] })).concepts[0];
      expect(read?.task?.due).toBe("2026-12-20");
      expect(read?.task?.remind_at).toBe("2026-12-19T10:00:00+02:00");
      expect(read?.task?.recur).toBe("RRULE:FREQ=MONTHLY;BYMONTHDAY=20");
    });

    it("keeps OKF import lenient and skips unparsable stored times in scheduler", async () => {
      const clock = createFakeClock("2026-12-20T12:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const imported = await importFiles(desk.changes, "human:patryk", [
        {
          path: "tasks/t-lenient.md",
          content: [
            "---",
            "type: Task",
            "title: Imported lenient task",
            "task:",
            "  kind: task",
            "  state: open",
            "  created_by: human:patryk",
            "  due: whenever",
            "  remind_at: soonish",
            "  recur: NOT_AN_RRULE",
            "---",
            "Body",
          ].join("\n"),
        },
      ]);
      expect(imported.concepts).toContain("tasks/t-lenient");

      const tick = await desk.scheduler.tick();
      expect(tick.remindersEmitted).toBeUndefined();
      expect(tick.dueEmittedTasks).toBeUndefined();
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toEqual([]);
      expect(await desk.changes.listEvents({ kind: "task.due" })).toEqual([]);
    });
  });

  describe("scheduler reminders and due events", () => {
    it("fires task.remind and task.due once at their normalized UTC instants, even during sleep", async () => {
      const clock = createFakeClock("2026-12-16T07:00:00.000Z");
      const desk = await openDesk({
        path: ":memory:",
        clock,
        sleep: { after: 10 },
      });
      cleanups.push(() => desk.close());
      await desk.actors.grantRole("agent:night", "sleeper");

      // remind_at = 10:00+02:00 => 08:00Z; due = 2026-12-17 => 2026-12-17T00:00:00Z
      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Submit VAT return",
        body: "Before deadline.",
        assignee: "agent:ops",
        remind_at: "2026-12-16T10:00:00+02:00",
        due: "2026-12-17",
      });

      // Start a sleep cycle: reminders must still run while sleep is running
      const runningSleep = await desk.sleep.begin("agent:night", { lease_seconds: 86_400 });
      expect(runningSleep.sleep_id).toBeGreaterThan(0);

      // 07:59Z -> too early for remind_at (08:00Z)
      clock.advance(59 * MINUTE);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toEqual([]);

      // 08:00Z -> task.remind fires once
      clock.advance(MINUTE);
      const changesBefore = (await desk.changes.listChanges()).length;
      const tick1 = await desk.scheduler.tick();
      expect(tick1).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
      });
      // Emitting reminders must not create a `changes` row
      expect((await desk.changes.listChanges()).length).toBe(changesBefore);

      const remindEvents = await desk.changes.listEvents({ kind: "task.remind" });
      expect(remindEvents).toHaveLength(1);
      expect(remindEvents[0]?.concept_id).toBe(t.id);
      expect(remindEvents[0]?.actor).toBeUndefined();
      expect(remindEvents[0]?.payload).toEqual({
        title: "Submit VAT return",
        remind_at: "2026-12-16T10:00:00+02:00",
        assignee: "agent:ops",
      });

      // Marker written in desk_settings
      const remindMarker = await desk.storage.get<{ value: string }>(
        "SELECT value FROM desk_settings WHERE key = ?",
        [`${TASK_REMIND_SETTING_PREFIX}${t.id}`],
      );
      expect(remindMarker?.value).toBe("2026-12-16T10:00:00+02:00");

      // Repeated ticks do not duplicate task.remind
      clock.advance(2 * HOUR);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);

      // Advance to 2026-12-17T00:00:00Z -> task.due fires once
      clock.advance(14 * HOUR);
      const tick2 = await desk.scheduler.tick();
      expect(tick2).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        dueEmittedTasks: 1,
      });

      const dueEvents = await desk.changes.listEvents({ kind: "task.due" });
      expect(dueEvents).toHaveLength(1);
      expect(dueEvents[0]?.concept_id).toBe(t.id);
      expect(dueEvents[0]?.actor).toBeUndefined();
      expect(dueEvents[0]?.payload).toEqual({
        title: "Submit VAT return",
        due: "2026-12-17",
        assignee: "agent:ops",
      });

      const dueMarker = await desk.storage.get<{ value: string }>(
        "SELECT value FROM desk_settings WHERE key = ?",
        [`${TASK_DUE_SETTING_PREFIX}${t.id}`],
      );
      expect(dueMarker?.value).toBe("2026-12-17");

      // Repeated ticks do not duplicate task.due (still within the 24h sleep lease)
      clock.advance(HOUR);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.due" })).toHaveLength(1);
    });

    it("does not fire for done or cancelled tasks, but fires for tasks with expired leases", async () => {
      const clock = createFakeClock("2026-12-16T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const doneTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Already done",
        body: "",
        remind_at: "2026-12-16T09:00:00Z",
        due: "2026-12-16T10:00:00Z",
      });
      await desk.tasks.taskClaim("human:patryk", { id: doneTask.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: doneTask.id,
        state: "done",
        result: "Done early",
      });

      const cancelledTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Cancelled",
        body: "",
        remind_at: "2026-12-16T09:00:00Z",
        due: "2026-12-16T10:00:00Z",
      });
      await desk.tasks.taskUpdate("human:patryk", { id: cancelledTask.id, state: "cancelled" });

      const expiredClaimTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Expired lease task",
        body: "",
        remind_at: "2026-12-16T09:00:00Z",
      });
      await desk.tasks.taskClaim("agent:ops", { id: expiredClaimTask.id, lease_seconds: 60 });

      // Advance past both lease expiry and remind_at/due without calling expireLeases()
      clock.advance(3 * HOUR);
      const tick = await desk.scheduler.tick();
      expect(tick.remindersEmitted).toBe(1);
      expect(tick.dueEmittedTasks).toBeUndefined();

      const reminds = await desk.changes.listEvents({ kind: "task.remind" });
      expect(reminds.map((e) => e.concept_id)).toEqual([expiredClaimTask.id]);
      expect(await desk.changes.listEvents({ kind: "task.due" })).toEqual([]);
    });

    it("catches up missed reminders once across restart and on Scheduler.start()", async () => {
      const dir = await mkdtemp(join(tmpdir(), "loredesk-remind-restart-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const dbPath = join(dir, "lore.db");

      const clock = createFakeClock("2026-12-16T08:00:00.000Z");
      const desk1 = await openDesk({ path: dbPath, clock });
      const t = await desk1.tasks.taskCreate("human:patryk", {
        title: "Renew domain",
        body: "",
        assignee: "agent:ops",
        remind_at: "2026-12-16T10:00:00Z",
        due: "2026-12-16T12:00:00Z",
      });
      await desk1.close();

      // Simulate downtime past both remind_at and due, then reopen and start scheduler with a huge interval
      clock.advance(6 * HOUR);
      const desk2 = await openDesk({ path: dbPath, clock, schedulerTickMs: 60 * 60_000 });
      cleanups.push(() => desk2.close());

      // start() runs one non-blocking tick immediately without waiting 1 hour
      desk2.scheduler.start();
      await new Promise((r) => setTimeout(r, 30));

      expect(
        (await desk2.changes.listEvents({ kind: "task.remind" })).map((e) => e.concept_id),
      ).toEqual([t.id]);
      expect(
        (await desk2.changes.listEvents({ kind: "task.due" })).map((e) => e.concept_id),
      ).toEqual([t.id]);

      // Subsequent ticks after restart never duplicate
      expect(await desk2.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk2.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);
      expect(await desk2.changes.listEvents({ kind: "task.due" })).toHaveLength(1);
    });

    it("evaluates non-UTC numeric offsets (+01:00 and -05:00) at their exact UTC instants", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // remind_at 10:00:00+01:00 === 09:00:00Z; due 06:00:00-05:00 === 11:00:00Z
      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Warsaw morning check-in",
        body: "Verify offset scheduling.",
        assignee: "agent:ops",
        remind_at: "2026-12-17T10:00:00+01:00",
        due: "2026-12-17T06:00:00-05:00",
      });

      // 08:59Z -> too early for 10:00+01:00 (09:00Z)
      clock.advance(59 * MINUTE);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toEqual([]);
      expect(await desk.changes.listEvents({ kind: "task.due" })).toEqual([]);

      // 09:00Z -> task.remind fires once, task.due does not fire yet
      clock.advance(MINUTE);
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
      });
      const reminds = await desk.changes.listEvents({ kind: "task.remind" });
      expect(reminds).toHaveLength(1);
      expect(reminds[0]?.concept_id).toBe(t.id);
      expect(reminds[0]?.payload).toMatchObject({ remind_at: "2026-12-17T10:00:00+01:00" });
      expect(await desk.changes.listEvents({ kind: "task.due" })).toEqual([]);

      // 10:59Z -> still before 06:00-05:00 (11:00Z)
      clock.advance(119 * MINUTE);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.due" })).toEqual([]);

      // 11:00Z -> task.due fires once
      clock.advance(MINUTE);
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        dueEmittedTasks: 1,
      });
      const dues = await desk.changes.listEvents({ kind: "task.due" });
      expect(dues).toHaveLength(1);
      expect(dues[0]?.concept_id).toBe(t.id);
      expect(dues[0]?.payload).toMatchObject({ due: "2026-12-17T06:00:00-05:00" });
    });
  });

  describe("task_update remind_at and recur", () => {
    it("changes remind_at, clears marker and refires (including immediate refire when past), and ignores unchanged values", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Follow up with vendor",
        body: "",
        remind_at: "2026-12-17T09:00:00Z",
      });

      // Reach 09:00Z -> fires once
      clock.advance(HOUR);
      expect((await desk.scheduler.tick()).remindersEmitted).toBe(1);
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);

      // Setting the exact same remind_at does NOT clear marker or refire
      await desk.tasks.taskUpdate("human:patryk", {
        id: t.id,
        remind_at: "2026-12-17T09:00:00Z",
      });
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_REMIND_SETTING_PREFIX}${t.id}`,
        ]),
      ).toEqual({ value: "2026-12-17T09:00:00Z" });
      expect((await desk.scheduler.tick()).remindersEmitted).toBeUndefined();
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);

      // Updating remind_at to a future offset time clears the marker
      await desk.tasks.taskUpdate("human:patryk", {
        id: t.id,
        remind_at: "2026-12-17T12:00:00+01:00", // 11:00Z
      });
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_REMIND_SETTING_PREFIX}${t.id}`,
        ]),
      ).toBeUndefined();

      // Does not fire before 11:00Z
      clock.advance(HOUR); // 10:00Z
      expect((await desk.scheduler.tick()).remindersEmitted).toBeUndefined();

      // Fires at 11:00Z
      clock.advance(HOUR); // 11:00Z
      expect((await desk.scheduler.tick()).remindersEmitted).toBe(1);
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(2);

      // Changing remind_at to a different already-past time clears marker and fires immediately on next tick
      await desk.tasks.taskUpdate("human:patryk", {
        id: t.id,
        remind_at: "2026-12-17T10:30:00Z",
      });
      expect((await desk.scheduler.tick()).remindersEmitted).toBe(1);
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(3);

      // Clearing remind_at with null removes the field and deletes the marker
      await desk.tasks.taskUpdate("human:patryk", { id: t.id, remind_at: null });
      const readCleared = (await desk.changes.read({ ids: [t.id] })).concepts[0];
      expect(readCleared?.task?.remind_at).toBeUndefined();
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_REMIND_SETTING_PREFIX}${t.id}`,
        ]),
      ).toBeUndefined();
    });

    it("changes recur and turns recurrence off with recur: null", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // Change recur from DAILY to WEEKLY
      const t1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Rotate credentials",
        body: "",
        due: "2026-12-17",
        recur: "FREQ=DAILY",
      });
      await desk.tasks.taskUpdate("human:patryk", { id: t1.id, recur: "FREQ=WEEKLY" });
      expect((await desk.changes.read({ ids: [t1.id] })).concepts[0]?.task?.recur).toBe(
        "FREQ=WEEKLY",
      );

      await desk.tasks.taskClaim("human:patryk", { id: t1.id });
      await desk.tasks.taskUpdate("human:patryk", { id: t1.id, state: "done", result: "Rotated" });
      const recurred = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(recurred).toHaveLength(1);
      expect(recurred[0]?.payload).toMatchObject({ previous: t1.id, due: "2026-12-24" });

      // Turn recurrence off on the spawned task -> completing spawns nothing
      const t2Id = recurred[0]?.concept_id ?? "";
      await desk.tasks.taskUpdate("human:patryk", { id: t2Id, recur: null });
      expect((await desk.changes.read({ ids: [t2Id] })).concepts[0]?.task?.recur).toBeUndefined();

      await desk.tasks.taskClaim("human:patryk", { id: t2Id });
      await desk.tasks.taskUpdate("human:patryk", { id: t2Id, state: "done", result: "Final run" });
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toHaveLength(1);
    });

    it("enforces validation, anchor, assignee, lease, and finished-state rules on task_update", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Anchored by remind_at",
        body: "",
        assignee: "agent:ops",
        remind_at: "2026-12-18T09:00:00Z",
        recur: "FREQ=DAILY",
      });

      // Wrong assignee -> NOT_ASSIGNED_TO_YOU
      await expect(
        desk.tasks.taskUpdate("agent:other", { id: t.id, remind_at: "2026-12-19T09:00:00Z" }),
      ).rejects.toMatchObject({ code: "NOT_ASSIGNED_TO_YOU" });

      // Invalid remind_at -> INVALID_INPUT { field: "remind_at" }
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, remind_at: "next week" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "remind_at" } });

      // Invalid recur -> INVALID_INPUT { field: "recur" }
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, recur: "FREQ=HOURLY" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      // Over-cap INTERVAL / COUNT on task_update -> INVALID_INPUT { field: "recur" }
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, recur: "FREQ=DAILY;INTERVAL=1001" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, recur: "FREQ=DAILY;INTERVAL=200000000" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, recur: "FREQ=DAILY;COUNT=10001" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      // Clearing remind_at while recur stays set and no valid due exists -> INVALID_INPUT { field: "recur" }
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, remind_at: null }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      // Clearing both remind_at and recur together succeeds
      await desk.tasks.taskUpdate("agent:ops", { id: t.id, remind_at: null, recur: null });
      const afterClear = (await desk.changes.read({ ids: [t.id] })).concepts[0];
      expect(afterClear?.task?.remind_at).toBeUndefined();
      expect(afterClear?.task?.recur).toBeUndefined();

      // Setting recur without any valid due or remind_at -> INVALID_INPUT { field: "recur" }
      await expect(
        desk.tasks.taskUpdate("agent:ops", { id: t.id, recur: "FREQ=DAILY" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "recur" } });

      // Setting both remind_at and recur together succeeds
      await desk.tasks.taskUpdate("agent:ops", {
        id: t.id,
        remind_at: "2026-12-19T09:00:00Z",
        recur: "FREQ=DAILY",
      });

      // Unassigned task leased by agent:a rejects edits by agent:b with LEASE_HELD, allows agent:a
      const unassigned = await desk.tasks.taskCreate("human:patryk", {
        title: "Leased task",
        body: "",
        due: "2026-12-20",
      });
      await desk.tasks.taskClaim("agent:a", { id: unassigned.id });
      await expect(
        desk.tasks.taskUpdate("agent:b", { id: unassigned.id, remind_at: "2026-12-19T09:00:00Z" }),
      ).rejects.toMatchObject({ code: "LEASE_HELD" });

      await desk.tasks.taskUpdate("agent:a", {
        id: unassigned.id,
        remind_at: "2026-12-19T09:00:00Z",
        recur: "FREQ=WEEKLY",
      });
      const leasedRead = (await desk.changes.read({ ids: [unassigned.id] })).concepts[0];
      expect(leasedRead?.task?.state).toBe("claimed");
      expect(leasedRead?.task?.lease_owner).toBe("agent:a");
      expect(leasedRead?.task?.remind_at).toBe("2026-12-19T09:00:00Z");
      expect(leasedRead?.task?.recur).toBe("FREQ=WEEKLY");

      // Cannot set non-null recur or edit remind_at while transitioning to done, or edit remind_at/recur on already finished tasks
      await expect(
        desk.tasks.taskUpdate("agent:a", {
          id: unassigned.id,
          state: "done",
          result: "Done",
          recur: "FREQ=DAILY",
        }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
      await expect(
        desk.tasks.taskUpdate("agent:a", {
          id: unassigned.id,
          state: "done",
          result: "Done",
          remind_at: null,
          recur: null,
        }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

      await desk.tasks.taskUpdate("agent:a", { id: unassigned.id, state: "done", result: "Done" });
      await expect(
        desk.tasks.taskUpdate("agent:a", { id: unassigned.id, remind_at: null }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
      await expect(
        desk.tasks.taskUpdate("agent:a", { id: unassigned.id, recur: null }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

      const cancelled = await desk.tasks.taskCreate("human:patryk", {
        title: "Cancelled task",
        body: "",
        due: "2026-12-20",
      });
      await desk.tasks.taskUpdate("human:patryk", { id: cancelled.id, state: "cancelled" });
      await expect(
        desk.tasks.taskUpdate("human:patryk", {
          id: cancelled.id,
          remind_at: "2026-12-19T09:00:00Z",
        }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
      await expect(
        desk.tasks.taskUpdate("human:patryk", { id: cancelled.id, recur: null }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    });

    it("allows recur: null in the same task_update as done or cancelled while rejecting other remind_at/recur edits", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // 1. done + recur: null -> task done, recur cleared, no next task, no task.recurred event
      const tDone = await desk.tasks.taskCreate("human:patryk", {
        title: "Final recurring run",
        body: "",
        assignee: "agent:ops",
        due: "2026-12-17",
        remind_at: "2026-12-17T09:00:00Z",
        recur: "FREQ=DAILY",
      });
      await desk.tasks.taskClaim("agent:ops", { id: tDone.id });

      // Permission check still applies to done + recur: null
      await expect(
        desk.tasks.taskUpdate("agent:other", {
          id: tDone.id,
          state: "done",
          result: "Not mine",
          recur: null,
        }),
      ).rejects.toMatchObject({ code: "NOT_ASSIGNED_TO_YOU" });

      // Invalid combinations with done stay INVALID_TRANSITION and leave the task unchanged
      const badDoneInputs = [
        { state: "done" as const, result: "Done", recur: "FREQ=WEEKLY" },
        { state: "done" as const, result: "Done", remind_at: "2026-12-18T09:00:00Z" },
        { state: "done" as const, result: "Done", remind_at: null },
        {
          state: "done" as const,
          result: "Done",
          recur: null,
          remind_at: "2026-12-18T09:00:00Z",
        },
        { state: "done" as const, result: "Done", recur: null, remind_at: null },
      ];
      for (const bad of badDoneInputs) {
        await expect(
          desk.tasks.taskUpdate("agent:ops", { id: tDone.id, ...bad }),
        ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
        const unchanged = (await desk.changes.read({ ids: [tDone.id] })).concepts[0];
        expect(unchanged?.task?.state).toBe("claimed");
        expect(unchanged?.task?.recur).toBe("FREQ=DAILY");
        expect(unchanged?.task?.remind_at).toBe("2026-12-17T09:00:00Z");
        expect(unchanged?.task?.result).toBeUndefined();
      }

      const doneRes = await desk.tasks.taskUpdate("agent:ops", {
        id: tDone.id,
        state: "done",
        result: "Final occurrence completed",
        recur: null,
      });
      expect(doneRes.state).toBe("done");
      const doneRead = (await desk.changes.read({ ids: [tDone.id] })).concepts[0];
      expect(doneRead?.task?.state).toBe("done");
      expect(doneRead?.task?.result).toBe("Final occurrence completed");
      expect(doneRead?.task?.recur).toBeUndefined();
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toEqual([]);
      expect((await desk.tasks.listTasks()).map((t) => t.id)).toEqual([tDone.id]);

      // 2. cancel + recur: null -> task cancelled, recur cleared, no next task
      const tCancel = await desk.tasks.taskCreate("human:patryk", {
        title: "Cancelled recurring run",
        body: "",
        due: "2026-12-17",
        remind_at: "2026-12-17T09:00:00Z",
        recur: "FREQ=WEEKLY",
      });
      await desk.tasks.taskClaim("agent:a", { id: tCancel.id });

      // Lease check still applies to cancel + recur: null
      await expect(
        desk.tasks.taskUpdate("agent:b", {
          id: tCancel.id,
          state: "cancelled",
          recur: null,
        }),
      ).rejects.toMatchObject({ code: "LEASE_HELD" });

      // Invalid combinations with cancel stay INVALID_TRANSITION and leave the task unchanged
      const badCancelInputs = [
        { state: "cancelled" as const, recur: "FREQ=DAILY" },
        { state: "cancelled" as const, remind_at: "2026-12-18T09:00:00Z" },
        { state: "cancelled" as const, remind_at: null },
        { state: "cancelled" as const, recur: null, remind_at: "2026-12-18T09:00:00Z" },
        { state: "cancelled" as const, recur: null, remind_at: null },
      ];
      for (const bad of badCancelInputs) {
        await expect(
          desk.tasks.taskUpdate("agent:a", { id: tCancel.id, ...bad }),
        ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
        const unchanged = (await desk.changes.read({ ids: [tCancel.id] })).concepts[0];
        expect(unchanged?.task?.state).toBe("claimed");
        expect(unchanged?.task?.recur).toBe("FREQ=WEEKLY");
        expect(unchanged?.task?.remind_at).toBe("2026-12-17T09:00:00Z");
      }

      const cancelRes = await desk.tasks.taskUpdate("agent:a", {
        id: tCancel.id,
        state: "cancelled",
        recur: null,
      });
      expect(cancelRes.state).toBe("cancelled");
      const cancelRead = (await desk.changes.read({ ids: [tCancel.id] })).concepts[0];
      expect(cancelRead?.task?.state).toBe("cancelled");
      expect(cancelRead?.task?.recur).toBeUndefined();
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toEqual([]);
      expect((await desk.tasks.listTasks()).map((t) => t.id).sort()).toEqual(
        [tDone.id, tCancel.id].sort(),
      );
    });
  });

  describe("recurrence on completion", () => {
    it("spawns exactly one next open task on daily completion, shifting due and remind_at, and emits task.recurred only", async () => {
      const clock = createFakeClock("2026-12-16T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      await desk.projects.projectCreate("human:patryk", {
        slug: "ops",
        title: "Ops",
        goal: "Run ops.",
        kinds: ["epic", "task"],
      });
      const parent = await desk.tasks.taskCreate("human:patryk", {
        title: "Ops Epic",
        body: "",
        project: "projects/ops",
        kind: "epic",
      });
      const dep = await desk.tasks.taskCreate("human:patryk", {
        title: "Prerequisite",
        body: "",
        project: "projects/ops",
      });
      await desk.tasks.taskClaim("human:patryk", { id: dep.id });
      await desk.tasks.taskUpdate("human:patryk", { id: dep.id, state: "done", result: "Ready" });

      const waiting = await desk.tasks.taskCreate("human:patryk", {
        title: "Waiting task",
        body: "",
        project: "projects/ops",
      });

      const first = await desk.tasks.taskCreate("human:patryk", {
        title: "Daily standup notes",
        body: "Summarize blockers.",
        project: "projects/ops",
        kind: "task",
        parent: parent.id,
        blocks: waiting.id,
        depends_on: [dep.id],
        assignee: "agent:ops",
        priority: 1,
        tags: ["ops", "daily"],
        refs: [{ type: "doc", url: "https://example.com/runbook", name: "Runbook" }],
        due: "2026-12-16",
        remind_at: "2026-12-16T09:00:00+02:00",
        recur: "FREQ=DAILY;INTERVAL=2",
      });

      // Add extra frontmatter via write() to verify extra is preserved on recurrence
      const firstConcept = (await desk.changes.read({ ids: [first.id] })).concepts[0];
      await desk.changes.write("human:patryk", {
        id: first.id,
        type: "Task",
        title: firstConcept?.title ?? "Daily standup notes",
        body: firstConcept?.body ?? "",
        tags: firstConcept?.tags ?? [],
        extra: { custom_key: "keep-me" },
        expected_version: firstConcept?.version ?? 1,
      });

      await desk.tasks.taskClaim("agent:ops", { id: first.id });
      const createdBefore = (await desk.changes.listEvents({ kind: "task.created" })).length;

      await desk.tasks.taskUpdate("agent:ops", {
        id: first.id,
        state: "done",
        result: "Posted notes.",
      });

      // No extra task.created event emitted for the recurrence
      expect((await desk.changes.listEvents({ kind: "task.created" })).length).toBe(createdBefore);

      // Exactly one task.recurred event emitted on the new task id
      const recurredEvents = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(recurredEvents).toHaveLength(1);
      const nextId = recurredEvents[0]?.concept_id ?? "";
      expect(nextId).not.toBe("");
      expect(nextId).not.toBe(first.id);
      expect(recurredEvents[0]?.payload).toEqual({
        title: "Daily standup notes",
        previous: first.id,
        due: "2026-12-18",
        remind_at: "2026-12-18T07:00:00.000Z",
        assignee: "agent:ops",
      });

      // Inspect the new recurring task
      const nextConcept = (await desk.changes.read({ ids: [nextId] })).concepts[0];
      expect(nextConcept?.title).toBe("Daily standup notes");
      expect(nextConcept?.body).toBe("Summarize blockers.");
      expect(nextConcept?.tags).toEqual(["ops", "daily"]);
      expect(nextConcept?.extra).toEqual({ custom_key: "keep-me" });
      expect(nextConcept?.author).toBe("agent:ops");
      expect(nextConcept?.task).toMatchObject({
        kind: "task",
        state: "open",
        project: "projects/ops",
        assignee: "agent:ops",
        created_by: "human:patryk",
        priority: 1,
        depends_on: [dep.id],
        refs: [{ type: "doc", url: "https://example.com/runbook", name: "Runbook" }],
        due: "2026-12-18",
        remind_at: "2026-12-18T07:00:00.000Z",
        recur: "FREQ=DAILY;INTERVAL=2",
      });
      const nextTaskRow = await desk.storage.get<{ created_by: string }>(
        "SELECT created_by FROM tasks WHERE concept_id = ?",
        [nextId],
      );
      expect(nextTaskRow?.created_by).toBe("human:patryk");
      // Must NOT carry parent, blocks, result, or lease
      expect(nextConcept?.task?.parent).toBeUndefined();
      expect(nextConcept?.task?.blocks).toBeUndefined();
      expect(nextConcept?.task?.result).toBeUndefined();
      expect(nextConcept?.task?.lease_owner).toBeUndefined();
      expect(nextConcept?.task?.lease_until).toBeUndefined();
    });

    it("handles monthly BYMONTHDAY=10, month-end skipping (BYMONTHDAY=31), and remind_at-only anchor", async () => {
      const clock = createFakeClock("2026-01-10T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const m10 = await desk.tasks.taskCreate("human:patryk", {
        title: "Monthly rent",
        body: "",
        due: "2026-01-10",
        recur: "FREQ=MONTHLY;BYMONTHDAY=10",
      });
      await desk.tasks.taskClaim("human:patryk", { id: m10.id });
      await desk.tasks.taskUpdate("human:patryk", { id: m10.id, state: "done", result: "Paid" });

      const m10Recurred = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(m10Recurred?.payload).toMatchObject({ previous: m10.id, due: "2026-02-10" });

      // Month-end skipping: Jan 31 -> Mar 31 (skips Feb)
      const m31 = await desk.tasks.taskCreate("human:patryk", {
        title: "Month-end audit",
        body: "",
        due: "2026-01-31",
        recur: "FREQ=MONTHLY;BYMONTHDAY=31",
      });
      await desk.tasks.taskClaim("human:patryk", { id: m31.id });
      await desk.tasks.taskUpdate("human:patryk", { id: m31.id, state: "done", result: "Audited" });

      const m31Recurred = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(m31Recurred?.payload).toMatchObject({ previous: m31.id, due: "2026-03-31" });

      // remind_at-only anchor (due absent)
      const remindOnly = await desk.tasks.taskCreate("human:patryk", {
        title: "Water plants",
        body: "",
        remind_at: "2026-01-10T09:00:00Z",
        recur: "FREQ=WEEKLY",
      });
      await desk.tasks.taskClaim("human:patryk", { id: remindOnly.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: remindOnly.id,
        state: "done",
        result: "Watered",
      });

      const roRecurred = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(roRecurred?.payload).toEqual({
        title: "Water plants",
        previous: remindOnly.id,
        remind_at: "2026-01-17T09:00:00.000Z",
      });
    });

    it("ends the series after COUNT occurrences and after UNTIL", async () => {
      const clock = createFakeClock("2026-05-01T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // COUNT=2: 1st completion creates 2nd with COUNT=1; 2nd completion creates nothing
      const t1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Two-step series",
        body: "",
        due: "2026-05-01",
        recur: "FREQ=DAILY;COUNT=2",
      });
      await desk.tasks.taskClaim("human:patryk", { id: t1.id });
      await desk.tasks.taskUpdate("human:patryk", { id: t1.id, state: "done", result: "1/2" });

      const ev1 = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(ev1).toHaveLength(1);
      const t2Id = ev1[0]?.concept_id ?? "";
      const t2 = (await desk.changes.read({ ids: [t2Id] })).concepts[0];
      expect(t2?.task?.recur).toBe("FREQ=DAILY;COUNT=1");
      expect(t2?.task?.due).toBe("2026-05-02");

      await desk.tasks.taskClaim("human:patryk", { id: t2Id });
      await desk.tasks.taskUpdate("human:patryk", { id: t2Id, state: "done", result: "2/2" });
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toHaveLength(1);

      // UNTIL ends the series
      const u1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Bounded series",
        body: "",
        due: "2026-05-01",
        recur: "FREQ=DAILY;UNTIL=2026-05-02",
      });
      await desk.tasks.taskClaim("human:patryk", { id: u1.id });
      await desk.tasks.taskUpdate("human:patryk", { id: u1.id, state: "done", result: "Day 1" });
      const u2Id = (await desk.changes.listEvents({ kind: "task.recurred" }))[0]?.concept_id ?? "";
      expect(u2Id).not.toBe(t2Id);

      await desk.tasks.taskClaim("human:patryk", { id: u2Id });
      await desk.tasks.taskUpdate("human:patryk", { id: u2Id, state: "done", result: "Day 2" });
      // No 3rd occurrence spawned
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toHaveLength(2);
    });

    it("does not spawn a recurrence on cancel or parent auto-completion", async () => {
      const clock = createFakeClock("2026-05-01T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      await desk.projects.projectCreate("human:patryk", {
        slug: "p",
        title: "P",
        goal: "G",
        kinds: ["epic", "task"],
      });

      const cancelled = await desk.tasks.taskCreate("human:patryk", {
        title: "Cancel me",
        body: "",
        due: "2026-05-01",
        recur: "FREQ=DAILY",
      });
      await desk.tasks.taskUpdate("human:patryk", { id: cancelled.id, state: "cancelled" });
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toEqual([]);

      // Auto-completed parent does NOT recur
      const epic = await desk.tasks.taskCreate("human:patryk", {
        title: "Recurring epic",
        body: "",
        project: "projects/p",
        kind: "epic",
        due: "2026-05-01",
        recur: "FREQ=WEEKLY",
      });
      const child = await desk.tasks.taskCreate("human:patryk", {
        title: "Only child",
        body: "",
        project: "projects/p",
        kind: "task",
        parent: epic.id,
      });
      await desk.tasks.taskClaim("human:patryk", { id: child.id });
      await desk.tasks.taskUpdate("human:patryk", { id: child.id, state: "done", result: "Done" });
      expect((await desk.changes.read({ ids: [epic.id] })).concepts[0]?.task?.state).toBe("done");
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toEqual([]);
    });

    it("reverts completion and spawned recurrence atomically in one change", async () => {
      const clock = createFakeClock("2026-05-01T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Atomic revert test",
        body: "",
        due: "2026-05-01",
        recur: "FREQ=DAILY",
      });
      await desk.tasks.taskClaim("human:patryk", { id: t1.id });
      await desk.tasks.taskUpdate("human:patryk", { id: t1.id, state: "done", result: "Done" });

      const recurred = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      const t2Id = recurred?.concept_id ?? "";
      const latestChange = (await desk.changes.listChanges({ limit: 1 }))[0]?.id ?? "";

      await desk.changes.revert("human:patryk", latestChange);
      const afterRevert = await desk.changes.read({ ids: [t1.id, t2Id] });
      expect(afterRevert.missing).toEqual([t2Id]);
      // Reverting restores the pre-completion revision (claimed), but leases are operational
      // (not versioned), so the restored task has no live lease and reads back as open.
      expect(afterRevert.concepts[0]?.task?.state).toBe("open");
    });

    it("preserves exact UTC instants when shifting offset due and remind_at on recurrence and drops task-scope scratch", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // due: 10:00+01:00 = 09:00Z; remind_at: 03:30-05:00 = 08:30Z
      const t1 = await desk.tasks.taskCreate("human:patryk", {
        title: "Offset recurring task",
        body: "",
        assignee: "agent:ops",
        due: "2026-12-17T10:00:00+01:00",
        remind_at: "2026-12-17T03:30:00-05:00",
        recur: "FREQ=DAILY",
      });
      await desk.scratch.scratch("agent:ops", {
        op: "set",
        key: "progress",
        value: { step: 2 },
        task: t1.id,
      });

      await desk.tasks.taskClaim("agent:ops", { id: t1.id });
      await desk.tasks.taskUpdate("agent:ops", { id: t1.id, state: "done", result: "Done" });

      const ev = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      const nextId = ev?.concept_id ?? "";
      expect(ev?.payload).toEqual({
        title: "Offset recurring task",
        previous: t1.id,
        due: "2026-12-18T09:00:00.000Z",
        remind_at: "2026-12-18T08:30:00.000Z",
        assignee: "agent:ops",
      });

      // Task-scope scratch notes must NOT carry over to the new task
      const claimedNext = await desk.tasks.taskClaim("agent:ops", { id: nextId });
      expect(claimedNext.scratch).toEqual({});
    });

    it("catches up late recurring completions to the first strictly future occurrence without consuming COUNT", async () => {
      const clock = createFakeClock("2026-05-01T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // 1. Daily task completed 5 days late -> next due is first strictly future day, remind_at shifted by full delta
      const daily = await desk.tasks.taskCreate("human:patryk", {
        title: "Daily backup check",
        body: "",
        due: "2026-05-01",
        remind_at: "2026-04-30T18:00:00Z",
        recur: "FREQ=DAILY",
      });
      // Advance to 2026-05-05T10:00:00Z (May 2, 3, 4, 5 are all <= now)
      clock.advance(4 * 24 * HOUR + 2 * HOUR);
      await desk.tasks.taskClaim("human:patryk", { id: daily.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: daily.id,
        state: "done",
        result: "Checked late",
      });

      const dailyNextEv = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(dailyNextEv?.payload).toMatchObject({
        previous: daily.id,
        due: "2026-05-06",
        remind_at: "2026-05-05T18:00:00.000Z",
      });

      // 2. Monthly task completed several months late -> first strictly future month
      const monthly = await desk.tasks.taskCreate("human:patryk", {
        title: "Monthly invoice",
        body: "",
        due: "2026-01-10",
        recur: "FREQ=MONTHLY;BYMONTHDAY=10",
      });
      // Clock is currently 2026-05-05T10:00:00Z -> Feb 10, Mar 10, Apr 10 skipped; May 10 is in the future
      await desk.tasks.taskClaim("human:patryk", { id: monthly.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: monthly.id,
        state: "done",
        result: "Sent late",
      });
      const monthlyNextEv = (await desk.changes.listEvents({ kind: "task.recurred" }))[0];
      expect(monthlyNextEv?.payload).toMatchObject({
        previous: monthly.id,
        due: "2026-05-10",
      });

      // 3. COUNT counts created tasks, not skipped occurrences
      const counted = await desk.tasks.taskCreate("human:patryk", {
        title: "Counted catch-up",
        body: "",
        due: "2026-04-20",
        recur: "FREQ=DAILY;COUNT=3",
      });
      // Clock is 2026-05-05T10:00:00Z -> skips 15 days, still decrements COUNT from 3 to 2
      await desk.tasks.taskClaim("human:patryk", { id: counted.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: counted.id,
        state: "done",
        result: "1/3",
      });
      const c2Id = (await desk.changes.listEvents({ kind: "task.recurred" }))[0]?.concept_id ?? "";
      const c2 = (await desk.changes.read({ ids: [c2Id] })).concepts[0];
      expect(c2?.task?.due).toBe("2026-05-06");
      expect(c2?.task?.recur).toBe("FREQ=DAILY;COUNT=2");

      // Complete 2/3 -> spawns 3/3 with COUNT=1
      await desk.tasks.taskClaim("human:patryk", { id: c2Id });
      await desk.tasks.taskUpdate("human:patryk", { id: c2Id, state: "done", result: "2/3" });
      const c3Id = (await desk.changes.listEvents({ kind: "task.recurred" }))[0]?.concept_id ?? "";
      const c3 = (await desk.changes.read({ ids: [c3Id] })).concepts[0];
      expect(c3?.task?.due).toBe("2026-05-07");
      expect(c3?.task?.recur).toBe("FREQ=DAILY;COUNT=1");

      // Complete 3/3 -> series ends
      const countBeforeFinal = (await desk.changes.listEvents({ kind: "task.recurred" })).length;
      await desk.tasks.taskClaim("human:patryk", { id: c3Id });
      await desk.tasks.taskUpdate("human:patryk", { id: c3Id, state: "done", result: "3/3" });
      expect((await desk.changes.listEvents({ kind: "task.recurred" })).length).toBe(
        countBeforeFinal,
      );

      // 4. UNTIL ends the series when the first strictly future occurrence is after UNTIL,
      //    and still spawns when the chosen future occurrence falls on/before UNTIL.
      const untilPast = await desk.tasks.taskCreate("human:patryk", {
        title: "Expired UNTIL series",
        body: "",
        due: "2026-05-01",
        recur: "FREQ=DAILY;UNTIL=2026-05-05",
      });
      // Clock is 2026-05-05T10:00:00Z -> first future occurrence is 2026-05-06 > UNTIL (2026-05-05T23:59:59.999Z)
      await desk.tasks.taskClaim("human:patryk", { id: untilPast.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: untilPast.id,
        state: "done",
        result: "Done after UNTIL",
      });
      expect((await desk.changes.listEvents({ kind: "task.recurred" })).length).toBe(
        countBeforeFinal,
      );

      const untilIncluded = await desk.tasks.taskCreate("human:patryk", {
        title: "Late UNTIL still active",
        body: "",
        due: "2026-05-01",
        recur: "FREQ=DAILY;UNTIL=2026-05-06",
      });
      // Skips May 2..5 and spawns May 6 (<= UNTIL), then completing May 6 ends the series
      await desk.tasks.taskClaim("human:patryk", { id: untilIncluded.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: untilIncluded.id,
        state: "done",
        result: "Caught up before UNTIL",
      });
      const untilEvs = await desk.changes.listEvents({ kind: "task.recurred" });
      expect(untilEvs).toHaveLength(countBeforeFinal + 1);
      const untilNextId = untilEvs[0]?.concept_id ?? "";
      expect(untilEvs[0]?.payload).toMatchObject({ previous: untilIncluded.id, due: "2026-05-06" });

      await desk.tasks.taskClaim("human:patryk", { id: untilNextId });
      await desk.tasks.taskUpdate("human:patryk", {
        id: untilNextId,
        state: "done",
        result: "Final occurrence on UNTIL",
      });
      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toHaveLength(
        countBeforeFinal + 1,
      );
    });

    it("preserves the remind_at-to-due offset across skipped occurrences and suppresses immediate task.remind when new remind_at is already past while new due is future", async () => {
      const clock = createFakeClock("2026-01-10T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // (a) remind_at is 5 days before due; completed late on May 1 so Feb/Mar/Apr are skipped.
      // New due is 2026-05-10, new remind_at is 2026-05-05 (still in the future -> no marker yet).
      const futureRemindTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Monthly filing",
        body: "",
        due: "2026-01-10",
        remind_at: "2026-01-05",
        recur: "FREQ=MONTHLY;BYMONTHDAY=10",
      });

      // Advance to 2026-05-01T10:00:00.000Z (111 days + 2 hours after Jan 10 08:00Z)
      clock.advance(111 * 24 * HOUR + 2 * HOUR);
      expect(clock.now()).toBe("2026-05-01T10:00:00.000Z");

      await desk.tasks.taskClaim("human:patryk", { id: futureRemindTask.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: futureRemindTask.id,
        state: "done",
        result: "Filed late",
      });

      const futureEv = (await desk.changes.listEvents({ kind: "task.recurred" })).find(
        (e) => e.payload.previous === futureRemindTask.id,
      );
      const futureNextId = futureEv?.concept_id ?? "";
      expect(futureNextId).not.toBe("");
      const futureNext = (await desk.changes.read({ ids: [futureNextId] })).concepts[0];
      expect(futureNext?.task?.due).toBe("2026-05-10");
      expect(futureNext?.task?.remind_at).toBe("2026-05-05");
      // New remind_at is in the future -> no marker written at completion time
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_REMIND_SETTING_PREFIX}${futureNextId}`,
        ]),
      ).toBeUndefined();

      // (b) remind_at is 5 days before due; completed late on May 7 so Feb/Mar/Apr are skipped,
      // new due is 2026-05-10 (future), and new remind_at is 2026-05-05T09:00:00.000Z (already past!).
      const pastRemindTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Monthly VAT payment",
        body: "",
        due: "2026-01-10T09:00:00Z",
        remind_at: "2026-01-05T09:00:00Z",
        recur: "FREQ=MONTHLY;BYMONTHDAY=10",
      });

      // Advance to 2026-05-07T10:00:00.000Z (past 2026-05-05T09:00:00Z, before 2026-05-10T09:00:00Z)
      clock.advance(6 * 24 * HOUR);
      expect(clock.now()).toBe("2026-05-07T10:00:00.000Z");

      // Fire any pending events for existing tasks first so subsequent assertions stay isolated
      await desk.scheduler.tick();

      await desk.tasks.taskClaim("human:patryk", { id: pastRemindTask.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: pastRemindTask.id,
        state: "done",
        result: "Paid late",
      });

      const pastEv = (await desk.changes.listEvents({ kind: "task.recurred" })).find(
        (e) => e.payload.previous === pastRemindTask.id,
      );
      const pastNextId = pastEv?.concept_id ?? "";
      expect(pastNextId).not.toBe("");
      const pastNext = (await desk.changes.read({ ids: [pastNextId] })).concepts[0];
      expect(pastNext?.task?.due).toBe("2026-05-10T09:00:00.000Z");
      expect(pastNext?.task?.remind_at).toBe("2026-05-05T09:00:00.000Z");

      // Marker must be pre-recorded in desk_settings in the same transaction
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_REMIND_SETTING_PREFIX}${pastNextId}`,
        ]),
      ).toEqual({ value: "2026-05-05T09:00:00.000Z" });

      // Next scheduler tick emits NO task.remind (and no task.due yet) for the new task
      const tickImmediate = await desk.scheduler.tick();
      expect(tickImmediate.remindersEmitted).toBeUndefined();
      expect(tickImmediate.dueEmittedTasks).toBeUndefined();
      expect(
        await desk.changes.listEvents({ concept_id: pastNextId, kind: "task.remind" }),
      ).toEqual([]);
      expect(await desk.changes.listEvents({ concept_id: pastNextId, kind: "task.due" })).toEqual(
        [],
      );

      // Advance to 2026-05-10T09:00:00.000Z -> task.due fires for pastNextId, still no task.remind
      clock.advance(2 * 24 * HOUR + 23 * HOUR);
      expect(clock.now()).toBe("2026-05-10T09:00:00.000Z");

      const tickDue = await desk.scheduler.tick();
      expect(tickDue.remindersEmitted).toBeUndefined();
      const dueForPastNext = await desk.changes.listEvents({
        concept_id: pastNextId,
        kind: "task.due",
      });
      expect(dueForPastNext).toHaveLength(1);
      expect(dueForPastNext[0]?.payload).toMatchObject({ due: "2026-05-10T09:00:00.000Z" });
      expect(
        await desk.changes.listEvents({ concept_id: pastNextId, kind: "task.remind" }),
      ).toEqual([]);
    });

    it("ends the series cleanly without throwing or writing NaN dates for huge INTERVAL or year > 9999", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // 1. OKF-imported tasks with huge INTERVAL=200000000 for BOTH timestamp due and date-only due
      await importFiles(desk.changes, "human:patryk", [
        {
          path: "tasks/t-huge-ts.md",
          content: [
            "---",
            "type: Task",
            "title: Huge interval timestamp due",
            "task:",
            "  kind: task",
            "  state: open",
            "  created_by: human:patryk",
            "  due: '2026-12-17T09:00:00Z'",
            "  recur: 'FREQ=DAILY;INTERVAL=200000000'",
            "---",
            "",
          ].join("\n"),
        },
        {
          path: "tasks/t-huge-date.md",
          content: [
            "---",
            "type: Task",
            "title: Huge interval date-only due",
            "task:",
            "  kind: task",
            "  state: open",
            "  created_by: human:patryk",
            "  due: '2026-12-17'",
            "  recur: 'FREQ=DAILY;INTERVAL=200000000'",
            "---",
            "",
          ].join("\n"),
        },
      ]);

      await desk.tasks.taskClaim("human:patryk", { id: "tasks/t-huge-ts" });
      const tsRes = await desk.tasks.taskUpdate("human:patryk", {
        id: "tasks/t-huge-ts",
        state: "done",
        result: "Finished cleanly",
      });
      expect(tsRes.state).toBe("done");
      expect((await desk.changes.read({ ids: ["tasks/t-huge-ts"] })).concepts[0]?.task?.state).toBe(
        "done",
      );

      await desk.tasks.taskClaim("human:patryk", { id: "tasks/t-huge-date" });
      const dateRes = await desk.tasks.taskUpdate("human:patryk", {
        id: "tasks/t-huge-date",
        state: "done",
        result: "Finished cleanly",
      });
      expect(dateRes.state).toBe("done");
      expect(
        (await desk.changes.read({ ids: ["tasks/t-huge-date"] })).concepts[0]?.task?.state,
      ).toBe("done");

      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toEqual([]);
      expect((await desk.tasks.listTasks()).map((t) => t.id).sort()).toEqual([
        "tasks/t-huge-date",
        "tasks/t-huge-ts",
      ]);

      // 2. Valid-under-cap rules whose next occurrence (or shifted remind_at) exceeds year 9999
      const nearEndTs = await desk.tasks.taskCreate("human:patryk", {
        title: "Year 9999 timestamp due",
        body: "",
        due: "9999-12-01T09:00:00Z",
        recur: "FREQ=MONTHLY",
      });
      await desk.tasks.taskClaim("human:patryk", { id: nearEndTs.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: nearEndTs.id,
        state: "done",
        result: "End of time",
      });
      expect((await desk.changes.read({ ids: [nearEndTs.id] })).concepts[0]?.task?.state).toBe(
        "done",
      );

      const nearEndDate = await desk.tasks.taskCreate("human:patryk", {
        title: "Year 9999 date-only due",
        body: "",
        due: "9999-12-01",
        recur: "FREQ=MONTHLY",
      });
      await desk.tasks.taskClaim("human:patryk", { id: nearEndDate.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: nearEndDate.id,
        state: "done",
        result: "End of time",
      });
      expect((await desk.changes.read({ ids: [nearEndDate.id] })).concepts[0]?.task?.state).toBe(
        "done",
      );

      // Shifted remind_at overflows year 9999 even though shifted due still fits
      const remindOverflow = await desk.tasks.taskCreate("human:patryk", {
        title: "Year 9999 remind_at overflow",
        body: "",
        due: "9999-12-01",
        remind_at: "9999-12-25T09:00:00Z",
        recur: "FREQ=DAILY;INTERVAL=10",
      });
      await desk.tasks.taskClaim("human:patryk", { id: remindOverflow.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: remindOverflow.id,
        state: "done",
        result: "Remind overflow",
      });
      expect((await desk.changes.read({ ids: [remindOverflow.id] })).concepts[0]?.task?.state).toBe(
        "done",
      );

      expect(await desk.changes.listEvents({ kind: "task.recurred" })).toEqual([]);
      expect(await desk.tasks.listTasks()).toHaveLength(5);
    });
  });

  describe("task_time:* marker cleanup and revert behaviour", () => {
    it("deletes markers on done, cancelled, and parent auto-completion in the same transaction", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      await desk.projects.projectCreate("human:patryk", {
        slug: "ops",
        title: "Ops",
        goal: "Run ops.",
        kinds: ["epic", "task"],
      });

      const doneTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Task to finish",
        body: "",
        remind_at: "2026-12-17T09:00:00Z",
        due: "2026-12-17T10:00:00Z",
      });
      const cancelTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Task to cancel",
        body: "",
        remind_at: "2026-12-17T09:00:00Z",
        due: "2026-12-17T10:00:00Z",
      });
      const parentTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Parent epic",
        body: "",
        project: "projects/ops",
        kind: "epic",
        remind_at: "2026-12-17T09:00:00Z",
        due: "2026-12-17T10:00:00Z",
      });
      const childTask = await desk.tasks.taskCreate("human:patryk", {
        title: "Child task",
        body: "",
        project: "projects/ops",
        kind: "task",
        parent: parentTask.id,
      });

      // Fire all remind and due markers
      clock.advance(3 * HOUR); // 11:00Z
      const tick = await desk.scheduler.tick();
      expect(tick.remindersEmitted).toBe(3);
      expect(tick.dueEmittedTasks).toBe(3);

      const loadMarkerKeys = async () =>
        (
          await desk.storage.all<{ key: string }>(
            "SELECT key FROM desk_settings WHERE key >= 'task_time:' AND key < 'task_time;' ORDER BY key",
          )
        ).map((r) => r.key);

      expect(await loadMarkerKeys()).toHaveLength(6);

      // 1. Completing doneTask deletes its remind and due markers immediately
      await desk.tasks.taskClaim("human:patryk", { id: doneTask.id });
      await desk.tasks.taskUpdate("human:patryk", { id: doneTask.id, state: "done", result: "Ok" });
      expect(await loadMarkerKeys()).not.toContain(`${TASK_REMIND_SETTING_PREFIX}${doneTask.id}`);
      expect(await loadMarkerKeys()).not.toContain(`${TASK_DUE_SETTING_PREFIX}${doneTask.id}`);
      expect(await loadMarkerKeys()).toHaveLength(4);

      // 2. Cancelling cancelTask deletes its remind and due markers immediately
      await desk.tasks.taskUpdate("human:patryk", { id: cancelTask.id, state: "cancelled" });
      expect(await loadMarkerKeys()).not.toContain(`${TASK_REMIND_SETTING_PREFIX}${cancelTask.id}`);
      expect(await loadMarkerKeys()).not.toContain(`${TASK_DUE_SETTING_PREFIX}${cancelTask.id}`);
      expect(await loadMarkerKeys()).toHaveLength(2);

      // 3. Completing childTask auto-completes parentTask and deletes parentTask's markers in the same transaction
      await desk.tasks.taskClaim("human:patryk", { id: childTask.id });
      await desk.tasks.taskUpdate("human:patryk", {
        id: childTask.id,
        state: "done",
        result: "Child done",
      });
      expect((await desk.changes.read({ ids: [parentTask.id] })).concepts[0]?.task?.state).toBe(
        "done",
      );
      expect(await loadMarkerKeys()).toEqual([]);
    });

    it("handles reverts reopening finished tasks and reverting remind_at/due back to earlier values", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Revertable reminder",
        body: "",
        remind_at: "2026-12-17T09:00:00Z",
        due: "2026-12-17T10:00:00Z",
      });

      // Fire both at 10:00Z
      clock.advance(2 * HOUR);
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
        dueEmittedTasks: 1,
      });

      // Finish task -> markers deleted
      await desk.tasks.taskClaim("human:patryk", { id: t.id });
      await desk.tasks.taskUpdate("human:patryk", { id: t.id, state: "done", result: "Done" });
      const finishChange = (await desk.changes.listChanges({ limit: 1 }))[0]?.id ?? "";

      // Revert completion -> restores the pre-completion (claimed) revision without a live lease,
      // so it reads back as open; scheduler emits at most once more and never repeatedly.
      await desk.changes.revert("human:patryk", finishChange);
      expect((await desk.changes.read({ ids: [t.id] })).concepts[0]?.task?.state).toBe("open");

      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
        dueEmittedTasks: 1,
      });
      // Subsequent ticks do NOT repeat
      clock.advance(HOUR); // 11:00Z
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // Now update remind_at to 11:00Z (fires immediately), then revert back to 09:00Z
      await desk.tasks.taskUpdate("human:patryk", {
        id: t.id,
        remind_at: "2026-12-17T11:00:00Z",
      });
      const updateChange = (await desk.changes.listChanges({ limit: 1 }))[0]?.id ?? "";
      expect((await desk.scheduler.tick()).remindersEmitted).toBe(1);

      // Reverting back to 09:00Z clears the 11:00Z marker so 09:00Z fires once and never repeats
      await desk.changes.revert("human:patryk", updateChange);
      expect((await desk.changes.read({ ids: [t.id] })).concepts[0]?.task?.remind_at).toBe(
        "2026-12-17T09:00:00Z",
      );
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_REMIND_SETTING_PREFIX}${t.id}`,
        ]),
      ).toBeUndefined();

      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
      });
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // Revert a due change via OKF re-import back to an earlier due -> clears due marker so it can fire once
      await importFiles(
        desk.changes,
        "human:patryk",
        [
          {
            path: `${t.id}.md`,
            content: [
              "---",
              "type: Task",
              "title: Revertable reminder",
              "task:",
              "  kind: task",
              "  state: open",
              "  created_by: human:patryk",
              "  remind_at: 2026-12-17T09:00:00Z",
              "  due: 2026-12-17T10:30:00Z",
              "---",
              "",
            ].join("\n"),
          },
        ],
        { onExisting: "update" },
      );
      const importChange = (await desk.changes.listChanges({ limit: 1 }))[0]?.id ?? "";
      // Changing due via OKF import resets task_time:due:<id> immediately in the same transaction
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_DUE_SETTING_PREFIX}${t.id}`,
        ]),
      ).toBeUndefined();
      expect((await desk.scheduler.tick()).dueEmittedTasks).toBe(1);

      await desk.changes.revert("human:patryk", importChange);
      expect((await desk.changes.read({ ids: [t.id] })).concepts[0]?.task?.due).toBe(
        "2026-12-17T10:00:00Z",
      );
      // Reverting due also resets task_time:due:<id> immediately in the same transaction
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          `${TASK_DUE_SETTING_PREFIX}${t.id}`,
        ]),
      ).toBeUndefined();
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        dueEmittedTasks: 1,
      });
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
    });

    it("prunes stale markers for finished, missing, or mismatched tasks on scheduler tick", async () => {
      const clock = createFakeClock("2026-12-17T12:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Will be deleted",
        body: "",
        remind_at: "2026-12-17T09:00:00Z",
      });
      await desk.scheduler.tick();

      // Tombstoning clears markers immediately
      await desk.changes.delete("human:patryk", { id: t.id });
      expect(
        await desk.storage.all<{ key: string }>(
          "SELECT key FROM desk_settings WHERE key >= 'task_time:' AND key < 'task_time;'",
        ),
      ).toEqual([]);

      // Simulate legacy/orphaned stale markers in desk_settings when no active tasks exist
      await desk.storage.run(
        "INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)",
        [`${TASK_REMIND_SETTING_PREFIX}tasks/t-ghost`, "2026-12-17T09:00:00Z", clock.now()],
      );
      await desk.storage.run(
        "INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)",
        [`${TASK_DUE_SETTING_PREFIX}${t.id}`, "2026-12-17T10:00:00Z", clock.now()],
      );

      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(
        await desk.storage.all<{ key: string }>(
          "SELECT key FROM desk_settings WHERE key >= 'task_time:' AND key < 'task_time;'",
        ),
      ).toEqual([]);
    });

    it("compares remind_at and due by parsed instant across task_update, OKF import, revert, and scheduler ticks", async () => {
      const clock = createFakeClock("2026-12-17T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Equivalent offset reminder",
        body: "",
        remind_at: "2026-12-17T06:00:00Z",
        due: "2026-12-17T06:00:00Z",
      });

      // First tick emits both task.remind and task.due and records markers.
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
        dueEmittedTasks: 1,
      });

      const remindKey = `${TASK_REMIND_SETTING_PREFIX}${t.id}`;
      const dueKey = `${TASK_DUE_SETTING_PREFIX}${t.id}`;
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          remindKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });

      // task_update with same instant in different offset notation is a no-op:
      // stored string stays as-is, no new revision, marker intact, no second task.remind.
      await desk.tasks.taskUpdate("human:patryk", {
        id: t.id,
        remind_at: "2026-12-17T07:00:00+01:00",
      });
      const afterNoop = (await desk.changes.read({ ids: [t.id] })).concepts[0];
      expect(afterNoop?.version).toBe(1);
      expect(afterNoop?.task?.remind_at).toBe("2026-12-17T06:00:00Z");
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          remindKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          remindKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });

      // OKF import changing both remind_at and due to equivalent +01:00 notation stores the
      // new strings verbatim, keeps both markers intact, and does not re-fire on tick.
      await importFiles(
        desk.changes,
        "human:patryk",
        [
          {
            path: `${t.id}.md`,
            content: [
              "---",
              "type: Task",
              "title: Equivalent offset reminder",
              "task:",
              "  kind: task",
              "  state: open",
              "  created_by: human:patryk",
              "  remind_at: '2026-12-17T07:00:00+01:00'",
              "  due: '2026-12-17T07:00:00+01:00'",
              "---",
              "",
            ].join("\n"),
          },
        ],
        { onExisting: "update" },
      );
      const importChange = (await desk.changes.listChanges({ limit: 1 }))[0]?.id ?? "";
      const afterImport = (await desk.changes.read({ ids: [t.id] })).concepts[0];
      expect(afterImport?.task?.remind_at).toBe("2026-12-17T07:00:00+01:00");
      expect(afterImport?.task?.due).toBe("2026-12-17T07:00:00+01:00");
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          remindKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          dueKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });

      // Scheduler tick matches the stored "06:00:00Z" markers against the "07:00:00+01:00"
      // task times without pruning or re-emitting.
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);
      expect(await desk.changes.listEvents({ kind: "task.due" })).toHaveLength(1);
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          remindKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          dueKey,
        ]),
      ).toEqual({ value: "2026-12-17T06:00:00Z" });

      // Reverting back to the original Z notation also keeps both markers and does not re-fire.
      await desk.changes.revert("human:patryk", importChange);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(1);
      expect(await desk.changes.listEvents({ kind: "task.due" })).toHaveLength(1);

      // Control: updating remind_at to a genuinely different instant (07:30+01:00 = 06:30Z)
      // resets the marker and emits task.remind again once.
      await desk.tasks.taskUpdate("human:patryk", {
        id: t.id,
        remind_at: "2026-12-17T07:30:00+01:00",
      });
      expect((await desk.changes.read({ ids: [t.id] })).concepts[0]?.task?.remind_at).toBe(
        "2026-12-17T07:30:00+01:00",
      );
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          remindKey,
        ]),
      ).toBeUndefined();
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        remindersEmitted: 1,
      });
      expect(await desk.changes.listEvents({ kind: "task.remind" })).toHaveLength(2);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });

      // Control: updating due via OKF import to a genuinely different instant resets the due
      // marker and emits task.due again once.
      await importFiles(
        desk.changes,
        "human:patryk",
        [
          {
            path: `${t.id}.md`,
            content: [
              "---",
              "type: Task",
              "title: Equivalent offset reminder",
              "task:",
              "  kind: task",
              "  state: open",
              "  created_by: human:patryk",
              "  remind_at: '2026-12-17T07:30:00+01:00'",
              "  due: '2026-12-17T07:30:00+01:00'",
              "---",
              "",
            ].join("\n"),
          },
        ],
        { onExisting: "update" },
      );
      expect(
        await desk.storage.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
          dueKey,
        ]),
      ).toBeUndefined();
      expect(await desk.scheduler.tick()).toEqual({
        abortedSleepIds: [],
        dueEmitted: false,
        dueEmittedTasks: 1,
      });
      expect(await desk.changes.listEvents({ kind: "task.due" })).toHaveLength(2);
      expect(await desk.scheduler.tick()).toEqual({ abortedSleepIds: [], dueEmitted: false });
    });
  });

  describe("inbox delivery and summaries", () => {
    it("delivers task.remind, task.due, and task.recurred to assignee and creator with summaries", async () => {
      const clock = createFakeClock("2026-12-16T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      const t = await desk.tasks.taskCreate("human:patryk", {
        title: "Send weekly report",
        body: "Draft and send.",
        assignee: "agent:ops",
        remind_at: "2026-12-16T09:00:00Z",
        due: "2026-12-16T10:00:00Z",
        recur: "FREQ=WEEKLY",
      });

      const opsCursor = (await desk.inbox.orient("agent:ops")).inbox_cursor;
      const creatorCursor = (await desk.inbox.orient("human:patryk")).inbox_cursor;

      clock.advance(2 * HOUR); // 10:00Z -> both remind_at and due reached
      await desk.scheduler.tick();

      const opsInbox1 = await desk.inbox.inbox("agent:ops", { since: opsCursor });
      expect(opsInbox1.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
        ["task.remind", t.id, "system"],
        ["task.due", t.id, "system"],
      ]);
      expect(opsInbox1.events[0]?.summary).toBe(
        'Reminder for "Send weekly report" (2026-12-16T09:00:00Z)',
      );
      expect(opsInbox1.events[1]?.summary).toBe(
        '"Send weekly report" is due (2026-12-16T10:00:00Z)',
      );

      // Creator also receives task.remind and task.due
      const creatorInbox = await desk.inbox.inbox("human:patryk", { since: creatorCursor });
      expect(creatorInbox.events.map((e) => [e.kind, e.concept_id, e.actor])).toEqual([
        ["task.remind", t.id, "system"],
        ["task.due", t.id, "system"],
      ]);

      // Assignee claims and completes -> receives task.recurred on the new occurrence
      await desk.tasks.taskClaim("agent:ops", { id: t.id });
      await desk.tasks.taskUpdate("agent:ops", {
        id: t.id,
        state: "done",
        result: "Sent report.",
      });

      const opsInbox2 = await desk.inbox.inbox("agent:ops", { since: opsInbox1.next_cursor });
      expect(opsInbox2.events.map((e) => e.kind)).toEqual(["task.recurred"]);
      expect(opsInbox2.events[0]?.summary).toBe(
        `"Send weekly report" recurred from ${t.id} (due 2026-12-23T10:00:00.000Z)`,
      );

      // Unrelated actor receives none of them
      expect((await desk.inbox.inbox("agent:bystander")).events).toEqual([]);
    });

    it("inherits created_by from the series creator and delivers task.recurred, task.remind, and task.due to the creator on the next occurrence", async () => {
      const clock = createFakeClock("2026-12-16T08:00:00.000Z");
      const desk = await openDesk({ path: ":memory:", clock });
      cleanups.push(() => desk.close());

      // Variant 1: A creates a recurring task assigned to B; B completes it.
      const assigned = await desk.tasks.taskCreate("human:alice", {
        title: "Assigned recurring task",
        body: "Review weekly metrics.",
        assignee: "agent:bob",
        remind_at: "2026-12-16T09:00:00Z",
        due: "2026-12-16T10:00:00Z",
        recur: "FREQ=DAILY",
      });

      // Variant 2: A creates an unassigned recurring task; another actor C completes it.
      const unassigned = await desk.tasks.taskCreate("human:alice", {
        title: "Unassigned recurring task",
        body: "Check shared queue.",
        remind_at: "2026-12-16T09:30:00Z",
        due: "2026-12-16T10:30:00Z",
        recur: "FREQ=DAILY",
      });

      const aliceCursor = (await desk.inbox.orient("human:alice")).inbox_cursor;

      await desk.tasks.taskClaim("agent:bob", { id: assigned.id });
      await desk.tasks.taskUpdate("agent:bob", {
        id: assigned.id,
        state: "done",
        result: "Metrics reviewed.",
      });
      const assignedChange = (await desk.changes.listChanges({ limit: 1 }))[0];
      expect(assignedChange?.actor).toBe("agent:bob");

      await desk.tasks.taskClaim("agent:charlie", { id: unassigned.id });
      await desk.tasks.taskUpdate("agent:charlie", {
        id: unassigned.id,
        state: "done",
        result: "Queue checked.",
      });
      const unassignedChange = (await desk.changes.listChanges({ limit: 1 }))[0];
      expect(unassignedChange?.actor).toBe("agent:charlie");

      const recurredEvents = await desk.changes.listEvents({ kind: "task.recurred" });
      const nextAssignedId =
        recurredEvents.find((e) => e.payload.previous === assigned.id)?.concept_id ?? "";
      const nextUnassignedId =
        recurredEvents.find((e) => e.payload.previous === unassigned.id)?.concept_id ?? "";
      expect(nextAssignedId).not.toBe("");
      expect(nextUnassignedId).not.toBe("");

      // Concept state and tasks.created_by column both carry series creator human:alice,
      // while the completer remains the change/concept author.
      const nextAssignedConcept = (await desk.changes.read({ ids: [nextAssignedId] })).concepts[0];
      expect(nextAssignedConcept?.task?.created_by).toBe("human:alice");
      expect(nextAssignedConcept?.task?.assignee).toBe("agent:bob");
      expect(nextAssignedConcept?.author).toBe("agent:bob");
      const nextAssignedRow = await desk.storage.get<{ created_by: string }>(
        "SELECT created_by FROM tasks WHERE concept_id = ?",
        [nextAssignedId],
      );
      expect(nextAssignedRow?.created_by).toBe("human:alice");

      const nextUnassignedConcept = (await desk.changes.read({ ids: [nextUnassignedId] }))
        .concepts[0];
      expect(nextUnassignedConcept?.task?.created_by).toBe("human:alice");
      expect(nextUnassignedConcept?.task?.assignee).toBeUndefined();
      expect(nextUnassignedConcept?.author).toBe("agent:charlie");
      const nextUnassignedRow = await desk.storage.get<{ created_by: string }>(
        "SELECT created_by FROM tasks WHERE concept_id = ?",
        [nextUnassignedId],
      );
      expect(nextUnassignedRow?.created_by).toBe("human:alice");

      // Advance past remind_at and due of both spawned tasks (2026-12-17T09:00..10:30Z) and tick
      clock.advance(27 * HOUR); // 2026-12-17T11:00:00.000Z
      const tick = await desk.scheduler.tick();
      expect(tick.remindersEmitted).toBe(2);
      expect(tick.dueEmittedTasks).toBe(2);

      // Creator A's inbox contains task.recurred, task.remind, and task.due for both spawned tasks
      const aliceInbox = await desk.inbox.inbox("human:alice", { since: aliceCursor });
      const forNextAssigned = aliceInbox.events
        .filter((e) => e.concept_id === nextAssignedId)
        .map((e) => [e.kind, e.actor]);
      expect(forNextAssigned).toEqual([
        ["task.recurred", "agent:bob"],
        ["task.remind", "system"],
        ["task.due", "system"],
      ]);

      const forNextUnassigned = aliceInbox.events
        .filter((e) => e.concept_id === nextUnassignedId)
        .map((e) => [e.kind, e.actor]);
      expect(forNextUnassigned).toEqual([
        ["task.recurred", "agent:charlie"],
        ["task.remind", "system"],
        ["task.due", "system"],
      ]);
    });
  });

  it("ensures LoredeskError code is INVALID_INPUT on validation failures", () => {
    const err = new LoredeskError("INVALID_INPUT", "bad", { field: "remind_at" });
    expect(err.code).toBe("INVALID_INPUT");
  });
});
