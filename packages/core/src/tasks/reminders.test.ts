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
      expect(nextConcept?.task).toMatchObject({
        kind: "task",
        state: "open",
        project: "projects/ops",
        assignee: "agent:ops",
        created_by: "agent:ops",
        priority: 1,
        depends_on: [dep.id],
        refs: [{ type: "doc", url: "https://example.com/runbook", name: "Runbook" }],
        due: "2026-12-18",
        remind_at: "2026-12-18T07:00:00.000Z",
        recur: "FREQ=DAILY;INTERVAL=2",
      });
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
      expect(afterRevert.concepts[0]?.task?.state).toBe("open"); // leases are operational, not versioned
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
  });

  it("ensures LoredeskError code is INVALID_INPUT on validation failures", () => {
    const err = new LoredeskError("INVALID_INPUT", "bad", { field: "remind_at" });
    expect(err.code).toBe("INVALID_INPUT");
  });
});
