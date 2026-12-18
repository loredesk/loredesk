import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { loadRevisionState } from "../concepts/revisions.js";
import { createDesk, openDesk } from "../desk.js";
import { LoredeskError } from "../errors.js";
import { computeDreamPacket } from "../sleep/packet.js";
import {
  DEFAULT_RETENTION_EVENT_DAYS,
  DEFAULT_RETENTION_VERSION_DAYS,
  MAX_RETENTION_DAYS,
  RETENTION_CONFIG_SETTING_KEY,
  RETENTION_LAST_RUN_SETTING_KEY,
  validateRetentionDays,
} from "./types.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

describe("RetentionService", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDir(prefix = "loredesk-retention-test-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  async function createTestDesk(startIso = "2026-01-01T08:00:00.000Z") {
    const clock = createFakeClock(startIso);
    const desk = await openDesk({ path: ":memory:", clock });
    cleanups.push(() => desk.close());
    await desk.actors.addActor("human:alice", { name: "Alice" });
    await desk.actors.addActor("agent:bot", { name: "Bot" });

    const writeNext = async (actor: string, input: Parameters<typeof desk.changes.write>[1]) => {
      const existing = await desk.storage.get<{ version: number }>(
        "SELECT version FROM concepts WHERE id = ?",
        [input.id],
      );
      return desk.changes.write(actor, {
        ...input,
        ...(existing !== undefined ? { expected_version: existing.version } : {}),
      });
    };

    return { desk, storage: desk.storage, clock, writeNext };
  }

  it("is off by default, validates config inputs, rejects --apply when disabled, and allows read-only plan()", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");

    const initialConfig = await desk.retention.getConfig();
    expect(initialConfig).toEqual({
      enabled: false,
      version_days: DEFAULT_RETENTION_VERSION_DAYS,
      event_days: DEFAULT_RETENTION_EVENT_DAYS,
      archive_dir: null,
    });

    const initialStatus = await desk.retention.getStatus();
    expect(initialStatus).toEqual({ config: initialConfig, last_run: null });

    // Create two old draft revisions on the same UTC day
    await writeNext("agent:bot", {
      id: "notes/a",
      type: "note",
      status: "draft",
      body: "draft 1",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/a",
      type: "note",
      status: "draft",
      body: "draft 2",
    });
    clock.advance(45 * DAY_MS);
    await writeNext("agent:bot", {
      id: "notes/a",
      type: "note",
      status: "draft",
      body: "draft 3",
    });

    // plan() works read-only even while disabled
    const plan = await desk.retention.plan();
    expect(plan.applied).toBe(false);
    expect(plan.revisions_squashed).toBe(1);
    expect(plan.archive_path).toBeNull();

    // run() without apply defaults to dry-run and does not throw when disabled
    const dryRun = await desk.retention.run();
    expect(dryRun.applied).toBe(false);
    expect(dryRun.revisions_squashed).toBe(1);

    // run({ apply: true }) fails while disabled without calling archiveWriter or modifying DB
    let writerCalled = false;
    await expect(
      desk.retention.run({
        apply: true,
        archiveWriter: async () => {
          writerCalled = true;
          return { path: "/unused", count: 0, bytes: 0 };
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("disabled"),
    });
    expect(writerCalled).toBe(false);

    // DB completely untouched
    const revCount = await storage.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM concept_revisions",
    );
    expect(revCount?.c).toBe(3);

    // Validation errors on invalid config values
    expect(MAX_RETENTION_DAYS).toBe(36500);
    expect(validateRetentionDays(36500, "version_days")).toBe(36500);
    await expect(desk.retention.setConfig({ version_days: 0 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.retention.setConfig({ version_days: -5 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.retention.setConfig({ event_days: 1.5 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    for (const tooLarge of [36501, Number.MAX_SAFE_INTEGER]) {
      expect(() => validateRetentionDays(tooLarge, "version_days")).toThrow(LoredeskError);
      await expect(desk.retention.setConfig({ version_days: tooLarge })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await expect(desk.retention.enable({ event_days: tooLarge })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await expect(desk.retention.plan({ version_days: tooLarge })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await expect(desk.retention.run({ event_days: tooLarge })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
    // Upper boundary 36500 is accepted across config, plan, and run
    const maxPlan = await desk.retention.plan({ version_days: 36500, event_days: 36500 });
    expect(maxPlan.version_days).toBe(36500);
    expect(maxPlan.event_days).toBe(36500);
    const maxConfig = await desk.retention.setConfig({ version_days: 36500, event_days: 36500 });
    expect(maxConfig.version_days).toBe(36500);
    expect(maxConfig.event_days).toBe(36500);

    // Defensive computeCutoffIso guard when subtracting days underflows JS Date range
    const extremeClock = createFakeClock("-271821-04-20T00:00:00.000Z");
    const extremeDesk = await openDesk({ path: ":memory:", clock: extremeClock });
    cleanups.push(() => extremeDesk.close());
    await expect(extremeDesk.retention.plan({ version_days: 1 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("cutoff date"),
    });

    await expect(desk.retention.setConfig({ archive_dir: "" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.retention.setConfig({ archive_dir: "   " })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(desk.retention.setConfig({ archive_dir: "/tmp/bad\0dir" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    // Enable & disable persist cleanly in desk_settings
    const enabled = await desk.retention.enable({
      version_days: 15,
      event_days: 60,
      archive_dir: "/tmp/archives",
    });
    expect(enabled).toEqual({
      enabled: true,
      version_days: 15,
      event_days: 60,
      archive_dir: "/tmp/archives",
    });

    const rawRow = await storage.get<{ value: string }>(
      "SELECT value FROM desk_settings WHERE key = ?",
      [RETENTION_CONFIG_SETTING_KEY],
    );
    expect(JSON.parse(rawRow?.value ?? "{}")).toEqual(enabled);

    const disabled = await desk.retention.disable();
    expect(disabled).toEqual({
      enabled: false,
      version_days: 15,
      event_days: 60,
      archive_dir: "/tmp/archives",
    });
  });

  it("dry-run makes zero changes to DB and writes no archive file, matching apply counts", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");
    const archiveDir = await makeTempDir();

    // Old events & old drafts (>100 days old)
    await writeNext("agent:bot", {
      id: "notes/old",
      type: "note",
      status: "draft",
      body: "v1 unique body alpha",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/old",
      type: "note",
      status: "draft",
      body: "v2 unique body beta",
    });
    clock.advance(100 * DAY_MS);
    await writeNext("agent:bot", {
      id: "notes/old",
      type: "note",
      status: "draft",
      body: "v3 recent body gamma",
    });

    await desk.retention.enable({ archive_dir: archiveDir });

    const beforeRevs = await storage.all("SELECT * FROM concept_revisions ORDER BY version");
    const beforeChanges = await storage.all("SELECT * FROM changes ORDER BY id");
    const beforeBlobs = await storage.all("SELECT hash FROM blobs ORDER BY hash");
    const beforeEvents = await storage.all("SELECT * FROM events ORDER BY seq");

    const plan = await desk.retention.run({ apply: false });
    expect(plan.applied).toBe(false);
    expect(plan.revisions_squashed).toBe(1);
    expect(plan.revisions_reanchored).toBe(1);
    expect(plan.changes_pruned).toBe(1);
    expect(plan.blobs_pruned).toBe(1);
    expect(plan.events_archived).toBe(2);
    expect(plan.archive_path).toBeNull();
    expect(plan.archive_bytes).toBe(0);

    // Zero DB changes and no last_run recorded
    expect(await storage.all("SELECT * FROM concept_revisions ORDER BY version")).toEqual(
      beforeRevs,
    );
    expect(await storage.all("SELECT * FROM changes ORDER BY id")).toEqual(beforeChanges);
    expect(await storage.all("SELECT hash FROM blobs ORDER BY hash")).toEqual(beforeBlobs);
    expect(await storage.all("SELECT * FROM events ORDER BY seq")).toEqual(beforeEvents);
    expect(await desk.retention.getLastRun()).toBeNull();

    // Now apply and confirm counts match dry-run exactly
    const applied = await desk.retention.run({ apply: true });
    expect(applied.applied).toBe(true);
    expect(applied.revisions_squashed).toBe(plan.revisions_squashed);
    expect(applied.revisions_reanchored).toBe(plan.revisions_reanchored);
    expect(applied.changes_pruned).toBe(plan.changes_pruned);
    expect(applied.blobs_pruned).toBe(plan.blobs_pruned);
    expect(applied.events_archived).toBe(plan.events_archived);
    expect(applied.archive_path).not.toBeNull();
    expect(existsSync(applied.archive_path as string)).toBe(true);
    expect(await desk.retention.getLastRun()).toEqual(applied);
  });

  it("protects latest, recent, published, tombstones, tags (direct & indirect), sleeps, scratch promotions, and reverts", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");
    await desk.actors.addActor("agent:sleeper", { name: "Sleeper" });
    await desk.actors.grantRole("agent:sleeper", "sleeper");

    // 1. Concept with ONLY an old draft (latest must be protected even >30d ago)
    await writeNext("agent:bot", {
      id: "notes/only-old-draft",
      type: "note",
      status: "draft",
      body: "sole old draft",
    });

    // 2. Concept with published + draft + archived on same old UTC day
    await writeNext("human:alice", {
      id: "notes/mixed-day",
      type: "note",
      status: "published",
      body: "v1 published (protected)",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/mixed-day",
      type: "note",
      status: "draft",
      body: "v2 draft (should squash)",
    });
    clock.advance(HOUR_MS);
    await writeNext("human:alice", {
      id: "notes/mixed-day",
      type: "note",
      status: "archived",
      body: "v3 archived (should squash)",
    });
    clock.advance(HOUR_MS);
    await writeNext("human:alice", {
      id: "notes/mixed-day",
      type: "note",
      status: "published",
      body: "v4 published (protected)",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/mixed-day",
      type: "note",
      status: "draft",
      body: "v5 draft (daily max on day 1 -> kept)",
    });

    // 3. Concept with tombstone on same old UTC day
    await writeNext("agent:bot", {
      id: "notes/deleted-and-reborn",
      type: "note",
      status: "draft",
      body: "incarnation 1 v1 (should squash)",
    });
    clock.advance(HOUR_MS);
    await desk.changes.delete("human:alice", {
      id: "notes/deleted-and-reborn",
      expected_version: 1,
    }); // v2 tombstone (protected)
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/deleted-and-reborn",
      type: "note",
      status: "draft",
      body: "incarnation 2 v3 (should squash)",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/deleted-and-reborn",
      type: "note",
      status: "draft",
      body: "incarnation 2 v4 (daily max -> kept)",
    });

    // 4. Tag protection: direct tag on concept B AND indirect as_of(tag) protection on concept A
    await writeNext("agent:bot", {
      id: "notes/tagged-indirect",
      type: "note",
      status: "draft",
      body: "indirect v1 (should squash)",
    });
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/tagged-indirect",
      type: "note",
      status: "draft",
      body: "indirect v2 (state at tag release-1 -> MUST be protected!)",
    });
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/tagged-direct",
      type: "note",
      status: "draft",
      body: "direct v1 (tagged directly -> protected)",
    });
    await desk.changes.tag("human:alice", "release-1");
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/tagged-indirect",
      type: "note",
      status: "draft",
      body: "indirect v3 (daily max -> kept)",
    });
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/tagged-direct",
      type: "note",
      status: "draft",
      body: "direct v2 (daily max -> kept)",
    });

    // 5. Revert protection: reverted change and revert change must both stay protected
    await writeNext("agent:bot", {
      id: "notes/revert-target",
      type: "note",
      status: "draft",
      body: "r1 (should squash)",
    });
    clock.advance(10 * 60_000);
    const revWrite = await writeNext("agent:bot", {
      id: "notes/revert-target",
      type: "note",
      status: "draft",
      body: "r2 (reverted change -> protected)",
    });
    clock.advance(10 * 60_000);
    await desk.changes.revert("human:alice", revWrite.change); // v3 (revert change -> protected)
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/revert-target",
      type: "note",
      status: "draft",
      body: "r4 (daily max -> kept)",
    });

    // 6. Sleep + scratch promotion + change_meta protection
    await desk.scratch.scratch("agent:bot", {
      op: "set",
      key: "idea",
      value: "Sleep promoted note content",
    });
    await writeNext("human:alice", {
      id: "notes/sleep-meta",
      type: "note",
      status: "published",
      body: "Published note for salience bump",
    });
    clock.advance(10 * 60_000);
    const sleepDesk = createDesk({
      storage,
      clock,
      sleep: { readsScratch: true },
    });
    const begun = await sleepDesk.sleep.begin("agent:sleeper", {});
    const scratchRef = begun.packet.scratch_candidates?.[0]?.ref;
    expect(scratchRef).toBeDefined();
    const applyRes = await sleepDesk.sleep.apply("agent:sleeper", {
      sleep_id: begun.sleep_id,
      ops: [
        {
          op: "promote",
          scratch_ref: scratchRef as string,
          id: "notes/promoted",
          type: "note",
          title: "Promoted",
          body: "Sleep promoted note content",
          why: "Promote recurring scratch note",
        },
        {
          op: "salience",
          id: "notes/sleep-meta",
          value: 0.9,
          why: "Important reference note",
        },
      ],
    });
    expect(applyRes.rejected).toEqual([]);
    await sleepDesk.sleep.end("agent:sleeper", {
      sleep_id: begun.sleep_id,
      commit: true,
      summary: "Promoted scratch and adjusted salience",
    });
    expect(
      await storage.get<{ c: number }>("SELECT COUNT(*) AS c FROM scratch_promotions"),
    ).toEqual({ c: 1 });
    expect(await storage.get<{ c: number }>("SELECT COUNT(*) AS c FROM change_meta")).toEqual({
      c: 1,
    });
    // Add two draft edits on notes/promoted on the SAME day so v1 is protected (sleep + scratch_promotions),
    // v2 is squashed, and v3 is the daily max!
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/promoted",
      type: "note",
      status: "draft",
      body: "edited promoted v2 (should squash)",
    });
    clock.advance(10 * 60_000);
    await writeNext("agent:bot", {
      id: "notes/promoted",
      type: "note",
      status: "draft",
      body: "edited promoted v3 (daily max -> kept)",
    });

    // Advance 45 days and add recent edits (within 30d window, must all be protected)
    clock.advance(45 * DAY_MS);
    for (const id of [
      "notes/mixed-day",
      "notes/deleted-and-reborn",
      "notes/tagged-indirect",
      "notes/tagged-direct",
      "notes/revert-target",
      "notes/promoted",
    ]) {
      await writeNext("agent:bot", {
        id,
        type: "note",
        status: "draft",
        body: `recent draft 1 for ${id}`,
      });
      clock.advance(HOUR_MS);
      await writeNext("agent:bot", {
        id,
        type: "note",
        status: "draft",
        body: `recent draft 2 for ${id}`,
      });
    }

    // Snapshot exact state as_of('release-1') BEFORE retention
    const asOfBefore = await desk.changes.read({
      ids: ["notes/tagged-indirect", "notes/tagged-direct", "notes/mixed-day"],
      as_of: "release-1",
    });

    await desk.retention.enable();
    const summary = await desk.retention.run({ apply: true });
    expect(summary.applied).toBe(true);
    expect(summary.revisions_squashed).toBeGreaterThan(0);

    const versionsOf = async (id: string) =>
      (
        await storage.all<{ version: number }>(
          "SELECT version FROM concept_revisions WHERE concept_id = ? ORDER BY version",
          [id],
        )
      ).map((r) => r.version);

    // 1. Sole old draft kept
    expect(await versionsOf("notes/only-old-draft")).toEqual([1]);

    // 2. mixed-day: v1(pub), v4(pub), v5(daily max), v6(recent), v7(recent/latest) kept; v2 & v3 squashed
    expect(await versionsOf("notes/mixed-day")).toEqual([1, 4, 5, 6, 7]);

    // 3. deleted-and-reborn: v2(tombstone), v4(daily max), v5(recent), v6(recent) kept; v1 & v3 squashed
    expect(await versionsOf("notes/deleted-and-reborn")).toEqual([2, 4, 5, 6]);

    // 4. tagged-indirect: v2(protected by tag!), v3(daily max), v4(recent), v5(recent) kept; v1 squashed
    expect(await versionsOf("notes/tagged-indirect")).toEqual([2, 3, 4, 5]);
    // tagged-direct: v1(directly tagged), v2(daily max), v3(recent), v4(recent) kept
    expect(await versionsOf("notes/tagged-direct")).toEqual([1, 2, 3, 4]);

    // as_of('release-1') is byte-for-byte identical after retention!
    const asOfAfter = await desk.changes.read({
      ids: ["notes/tagged-indirect", "notes/tagged-direct", "notes/mixed-day"],
      as_of: "release-1",
    });
    expect(asOfAfter).toEqual(asOfBefore);

    // 5. revert-target: v2(reverted), v3(revert), v4(daily max), v5(recent), v6(recent) kept; v1 squashed
    expect(await versionsOf("notes/revert-target")).toEqual([2, 3, 4, 5, 6]);

    // 6. promoted: v1(sleep + scratch_promotions), v3(daily max), v4(recent), v5(recent) kept; v2 squashed
    expect(await versionsOf("notes/promoted")).toEqual([1, 3, 4, 5]);
  });

  it("re-anchors delta chains across >10 versions so loadRevisionState, as_of, diff, revert, and dream packet stay exact", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T01:00:00.000Z");

    const expectedBodies = new Map<number, string>();
    const changeIds = new Map<number, string>();

    // Write 15 versions on Day 1 (> SNAPSHOT_EVERY = 10), crossing both v1 and v11 full anchors.
    // v4 is tagged, v9 is published, all others are drafts (so v1..v3, v5..v8, v10..v14 squash, leaving v4, v9, v15).
    for (let v = 1; v <= 15; v++) {
      const body = `Line A version ${v}\nShared paragraph content\nTail marker #${v} (${"x".repeat(v * 3)})`;
      const res = await writeNext(v === 9 ? "human:alice" : "agent:bot", {
        id: "notes/chain",
        type: "note",
        title: `Title v${v}`,
        status: v === 9 ? "published" : "draft",
        body,
      });
      expectedBodies.set(v, body);
      changeIds.set(v, res.change);
      if (v === 4) {
        await desk.changes.tag("human:alice", "v4-checkpoint");
      }
      clock.advance(20 * 60_000);
    }

    // Write 3 more draft versions on Day 2 (also >30d old): v16, v17 squash, v18 kept as Day 2 daily point.
    clock.set("2026-01-02T05:00:00.000Z");
    for (let v = 16; v <= 18; v++) {
      const body = `Line A version ${v}\nDay 2 content\nTail marker #${v}`;
      const res = await writeNext("agent:bot", {
        id: "notes/chain",
        type: "note",
        title: `Title v${v}`,
        status: "draft",
        body,
      });
      expectedBodies.set(v, body);
      changeIds.set(v, res.change);
      clock.advance(30 * 60_000);
    }

    // Advance 45 days and write recent versions v19, v20 (deltas on top of v18!)
    clock.set("2026-02-20T10:00:00.000Z");
    for (let v = 19; v <= 20; v++) {
      const body = `Line A version ${v}\nRecent content\nTail marker #${v}`;
      const res = await writeNext("agent:bot", {
        id: "notes/chain",
        type: "note",
        title: `Title v${v}`,
        status: "draft",
        body,
      });
      expectedBodies.set(v, body);
      changeIds.set(v, res.change);
      clock.advance(30 * 60_000);
    }

    // Verify deltas were actually stored before retention
    const deltaCountBefore = await storage.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM concept_revisions WHERE concept_id = 'notes/chain' AND body_delta IS NOT NULL",
    );
    expect(deltaCountBefore?.c).toBeGreaterThanOrEqual(15);

    await desk.retention.enable();
    const summary = await desk.retention.run({ apply: true });
    expect(summary.revisions_squashed).toBe(14); // Day1: 12 squashed (1..3,5..8,10..14), Day2: 2 squashed (16,17)
    expect(summary.revisions_reanchored).toBe(4); // v4, v9, v15, v18 (v19 stays a valid delta on re-anchored v18)
    expect(summary.changes_pruned).toBe(14);
    expect(summary.blobs_pruned).toBe(2); // old v1 and v11 blobs pruned!

    const remainingVersions = (
      await storage.all<{
        version: number;
        body_hash: string | null;
        body_delta: Uint8Array | null;
      }>(
        "SELECT version, body_hash, body_delta FROM concept_revisions WHERE concept_id = 'notes/chain' ORDER BY version",
      )
    ).map((r) => r.version);
    expect(remainingVersions).toEqual([4, 9, 15, 18, 19, 20]);

    // Every retained revision reconstructs byte-for-byte accurately
    for (const v of remainingVersions) {
      const state = await loadRevisionState(storage, "notes/chain", v);
      expect(state).not.toBeNull();
      expect(state).not.toBeUndefined();
      expect(state?.body).toBe(expectedBodies.get(v));
      expect(state?.title).toBe(`Title v${v}`);
    }

    // as_of(tag) and as_of(date) work accurately
    const atTag = await desk.changes.read({ ids: ["notes/chain"], as_of: "v4-checkpoint" });
    expect(atTag.concepts[0]?.body).toBe(expectedBodies.get(4));
    const atDay1 = await desk.changes.read({ ids: ["notes/chain"], as_of: "2026-01-01" });
    expect(atDay1.concepts[0]?.body).toBe(expectedBodies.get(15));
    const atDay2 = await desk.changes.read({ ids: ["notes/chain"], as_of: "2026-01-02" });
    expect(atDay2.concepts[0]?.body).toBe(expectedBodies.get(18));

    // diff works across non-contiguous retained versions
    const diffRes = await desk.changes.diff("notes/chain", 4, 15);
    expect(diffRes.patch).toContain("Line A version 4");
    expect(diffRes.patch).toContain("Line A version 15");

    // revert c-<n> across non-contiguous gap: reverting v18's change restores v15 (NOT tombstone!)
    const revertChangeRes = await desk.changes.revert("human:alice", changeIds.get(18) as string);
    expect(revertChangeRes.reverted.map((r) => r.id)).toEqual(["notes/chain"]);
    const afterRevertChange = await desk.changes.read({ ids: ["notes/chain"] });
    expect(afterRevertChange.concepts[0]?.body).toBe(expectedBodies.get(15));

    // revert c-<n> on v15's change restores v9 (published by human:alice, preserving content_author!)
    await desk.changes.revert("agent:bot", changeIds.get(15) as string);
    const afterRevert15 = await desk.changes.read({ ids: ["notes/chain"] });
    expect(afterRevert15.concepts[0]?.body).toBe(expectedBodies.get(9));
    expect(afterRevert15.concepts[0]?.status).toBe("published");

    // revert <id>@<version> works on re-anchored v4
    await desk.changes.revert("human:alice", "notes/chain@4");
    const afterRevertAt4 = await desk.changes.read({ ids: ["notes/chain"] });
    expect(afterRevertAt4.concepts[0]?.body).toBe(expectedBodies.get(4));

    // computeDreamPacket handles non-contiguous revert history cleanly
    const packet = await computeDreamPacket({
      storage,
      since_change: 0,
      head_change: 100,
      now: clock.now(),
    });
    expect(packet).toBeDefined();
  });

  it("refuses revert c-<n> when a concept's min_v > 1 predecessor was squashed, while preserving min_v === 1 and <id>@<version> reverts (B1)", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");

    // Drafts v1, v2, v3 on 2026-01-01
    await writeNext("agent:bot", {
      id: "notes/r",
      type: "note",
      status: "draft",
      body: "draft v1",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/r",
      type: "note",
      status: "draft",
      body: "draft v2",
    });
    clock.advance(HOUR_MS);
    const w3 = await writeNext("agent:bot", {
      id: "notes/r",
      type: "note",
      status: "draft",
      body: "draft v3 (day 1 daily max)",
    });

    // Draft v4 on 2026-01-03
    clock.set("2026-01-03T08:00:00.000Z");
    const w4 = await writeNext("agent:bot", {
      id: "notes/r",
      type: "note",
      status: "draft",
      body: "draft v4 (day 3 latest)",
    });

    // Separate concept whose v1 creation change stays retained
    const wCreate = await writeNext("human:alice", {
      id: "notes/created",
      type: "note",
      status: "published",
      body: "created v1",
    });

    // Advance >30 days so both 2026-01-01 and 2026-01-03 are outside version_days
    clock.set("2026-02-15T08:00:00.000Z");
    await desk.retention.enable();
    const summary = await desk.retention.run({ apply: true });
    expect(summary.revisions_squashed).toBe(2);

    const retainedVersions = (
      await storage.all<{ version: number }>(
        "SELECT version FROM concept_revisions WHERE concept_id = 'notes/r' ORDER BY version",
      )
    ).map((r) => r.version);
    expect(retainedVersions).toEqual([3, 4]);

    const changesBefore = await storage.get<{ c: number }>("SELECT COUNT(*) AS c FROM changes");

    // Reverting c-3 (min_v = 3, predecessor v1/v2 squashed) MUST fail with INVALID_INPUT
    // and leave notes/r completely intact (no tombstone, no new change).
    await expect(desk.changes.revert("human:alice", w3.change)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("squashed by history retention"),
      details: { target: w3.change, id: "notes/r", min_v: 3 },
    });

    const changesAfterFailedRevert = await storage.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM changes",
    );
    expect(changesAfterFailedRevert).toEqual(changesBefore);

    const stillIntact = await desk.changes.read({ ids: ["notes/r"] });
    expect(stillIntact.concepts).toHaveLength(1);
    expect(stillIntact.concepts[0]?.version).toBe(4);
    expect(stillIntact.concepts[0]?.body).toBe("draft v4 (day 3 latest)");

    // Reverting c-4 (predecessor v3 is retained) still restores v3 content
    const revert4 = await desk.changes.revert("human:alice", w4.change);
    expect(revert4.reverted).toEqual([{ id: "notes/r", version: 5, deleted: false }]);
    const afterRevert4 = await desk.changes.read({ ids: ["notes/r"] });
    expect(afterRevert4.concepts[0]?.body).toBe("draft v3 (day 1 daily max)");

    // Direct <id>@<version> revert to a retained version still works
    await desk.changes.revert("human:alice", "notes/r@4");
    const afterAt4 = await desk.changes.read({ ids: ["notes/r"] });
    expect(afterAt4.concepts[0]?.body).toBe("draft v4 (day 3 latest)");

    await desk.changes.revert("human:alice", "notes/r@3");
    const afterAt3 = await desk.changes.read({ ids: ["notes/r"] });
    expect(afterAt3.concepts[0]?.body).toBe("draft v3 (day 1 daily max)");

    // Reverting a v1 creation change (min_v === 1) still tombstones the concept
    const revertCreate = await desk.changes.revert("human:alice", wCreate.change);
    expect(revertCreate.reverted).toEqual([{ id: "notes/created", version: 2, deleted: true }]);
    const afterRevertCreate = await desk.changes.read({ ids: ["notes/created"] });
    expect(afterRevertCreate.concepts).toEqual([]);
    expect(afterRevertCreate.missing).toEqual(["notes/created"]);
  });

  it("applies atomic change_id closure for multi-concept changes while pruning fully-squashed changes (B2)", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");

    // Multi-concept change c-1 touching both shared-a (draft) and shared-b (published -> protected)
    const batch = await desk.changes.writeBatch("human:alice", [
      { id: "notes/shared-a", type: "note", status: "draft", body: "shared a v1" },
      { id: "notes/shared-b", type: "note", status: "published", body: "shared b v1" },
    ]);
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/shared-a",
      type: "note",
      status: "draft",
      body: "shared a v2 (daily max)",
    });
    clock.advance(45 * DAY_MS);
    await writeNext("agent:bot", {
      id: "notes/shared-a",
      type: "note",
      status: "draft",
      body: "shared a v3 (recent)",
    });

    await desk.retention.enable();

    // Closure un-squashes shared-a@1 because c-1 is kept via shared-b@1, leaving shared-a's
    // squash set empty -> concepts_affected MUST be 0 and dry-run must match apply identically.
    const plan = await desk.retention.plan();
    expect(plan.concepts_affected).toBe(0);
    expect(plan.revisions_squashed).toBe(0);
    expect(plan.revisions_reanchored).toBe(0);
    expect(plan.changes_pruned).toBe(0);
    expect(plan.blobs_pruned).toBe(0);

    const summary = await desk.retention.run({ apply: true });
    expect(summary.concepts_affected).toBe(plan.concepts_affected);
    expect(summary.revisions_squashed).toBe(plan.revisions_squashed);
    expect(summary.revisions_reanchored).toBe(plan.revisions_reanchored);
    expect(summary.changes_pruned).toBe(plan.changes_pruned);
    expect(summary.blobs_pruned).toBe(plan.blobs_pruned);

    expect(batch.change).toBeDefined();
    const batchChange = batch.change as string;
    const batchChangeId = Number.parseInt(batchChange.slice(2), 10);
    expect(await storage.get("SELECT id FROM changes WHERE id = ?", [batchChangeId])).toBeDefined();

    // Both notes/shared-a@1 and notes/shared-b@1 remain at c-1
    const batchRevs = await storage.all<{ concept_id: string; version: number }>(
      "SELECT concept_id, version FROM concept_revisions WHERE change_id = ? ORDER BY concept_id",
      [batchChangeId],
    );
    expect(batchRevs).toEqual([
      { concept_id: "notes/shared-a", version: 1 },
      { concept_id: "notes/shared-b", version: 1 },
    ]);

    // as_of(c-1) returns BOTH concepts with their v1 state
    const asOfBatch = await desk.changes.read({
      ids: ["notes/shared-a", "notes/shared-b"],
      as_of: batchChange,
    });
    expect(asOfBatch.missing).toEqual([]);
    expect(asOfBatch.concepts.map((c) => ({ id: c.id, body: c.body }))).toEqual([
      { id: "notes/shared-a", body: "shared a v1" },
      { id: "notes/shared-b", body: "shared b v1" },
    ]);

    // revert c-1 cleanly restores pre-c-1 state (tombstones both creations) without error
    const reverted = await desk.changes.revert("human:alice", batchChange);
    expect(reverted.reverted).toEqual([
      { id: "notes/shared-a", version: 4, deleted: true },
      { id: "notes/shared-b", version: 2, deleted: true },
    ]);
    const liveAfterRevert = await desk.changes.read({
      ids: ["notes/shared-a", "notes/shared-b"],
    });
    expect(liveAfterRevert.concepts).toEqual([]);
    expect(liveAfterRevert.missing).toEqual(["notes/shared-a", "notes/shared-b"]);
  });

  it("prunes fully-squashed multi-concept changes and keeps accurate dry-run/apply counts alongside partial closure", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");

    // c-1: multi-concept draft+draft where BOTH will be squashed on Day 1
    const allSquashBatch = await desk.changes.writeBatch("agent:bot", [
      { id: "notes/pair-x", type: "note", status: "draft", body: "pair x v1 (squash)" },
      { id: "notes/pair-y", type: "note", status: "draft", body: "pair y v1 (squash)" },
    ]);
    clock.advance(HOUR_MS);
    // c-2: multi-concept where pair-x@2 would squash (v3 is daily max) while pair-y@2 IS daily max -> closure keeps both!
    const keptViaDailyBatch = await desk.changes.writeBatch("agent:bot", [
      {
        id: "notes/pair-x",
        type: "note",
        status: "draft",
        body: "pair x v2 (kept via pair-y)",
        expected_version: 1,
      },
      {
        id: "notes/pair-y",
        type: "note",
        status: "draft",
        body: "pair y v2 (day 1 daily max)",
        expected_version: 1,
      },
    ]);
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/pair-x",
      type: "note",
      status: "draft",
      body: "pair x v3 (day 1 daily max)",
    });

    // Advance 45 days and add recent drafts so none of Day 1 revisions are latest
    clock.advance(45 * DAY_MS);
    await writeNext("agent:bot", {
      id: "notes/pair-x",
      type: "note",
      status: "draft",
      body: "pair x v4 (recent)",
    });
    await writeNext("agent:bot", {
      id: "notes/pair-y",
      type: "note",
      status: "draft",
      body: "pair y v3 (recent)",
    });

    await desk.retention.enable();
    const plan = await desk.retention.plan();
    // Both pair-x@1 and pair-y@1 squash (1 shared change pruned); c-2 survives for both pair-x@2 and pair-y@2
    expect(plan.concepts_affected).toBe(2);
    expect(plan.revisions_squashed).toBe(2);
    expect(plan.revisions_reanchored).toBe(2); // pair-x@2 and pair-y@2 re-anchored (pair-x@3 stays valid delta on pair-x@2)
    expect(plan.changes_pruned).toBe(1);

    const applied = await desk.retention.run({ apply: true });
    expect(applied.concepts_affected).toBe(plan.concepts_affected);
    expect(applied.revisions_squashed).toBe(plan.revisions_squashed);
    expect(applied.revisions_reanchored).toBe(plan.revisions_reanchored);
    expect(applied.changes_pruned).toBe(plan.changes_pruned);
    expect(applied.blobs_pruned).toBe(plan.blobs_pruned);

    // c-1 was fully squashed and pruned
    const allSquashId = Number.parseInt((allSquashBatch.change as string).slice(2), 10);
    expect(await storage.get("SELECT id FROM changes WHERE id = ?", [allSquashId])).toBeUndefined();

    // c-2 survived atomically for both concepts and reconstructs cleanly
    const asOfC2 = await desk.changes.read({
      ids: ["notes/pair-x", "notes/pair-y"],
      as_of: keptViaDailyBatch.change as string,
    });
    expect(asOfC2.concepts.map((c) => ({ id: c.id, body: c.body }))).toEqual([
      { id: "notes/pair-x", body: "pair x v2 (kept via pair-y)" },
      { id: "notes/pair-y", body: "pair y v2 (day 1 daily max)" },
    ]);
  });

  it("archives events >90d to JSONL, keeps events <=90d, skips active webhooks, and prunes terminal webhooks", async () => {
    const { desk, storage, clock } = await createTestDesk("2026-01-01T00:00:00.000Z");
    const archiveDir = await makeTempDir();

    // Insert 4 old events on 2026-01-01 (100 days before 2026-04-11)
    await storage.run(
      `INSERT INTO events (at, actor, kind, concept_id, payload, lease_owner) VALUES
        ('2026-01-01T00:00:00.000Z', 'human:alice', 'concept.written', 'notes/a', '{"change":"c-1"}', NULL),
        ('2026-01-01T01:00:00.000Z', 'agent:bot', 'task.claimed', 'tasks/t-1', '{"lease":300}', 'agent:bot'),
        ('2026-01-01T02:00:00.000Z', 'agent:bot', 'custom.raw', NULL, 'not-valid-json', NULL),
        ('2026-01-01T03:00:00.000Z', 'human:alice', 'concept.written', 'notes/b', '{"change":"c-2"}', NULL)`,
    );
    // Insert 1 event at exact cutoff (90 days ago -> <= 90d, must STAY) and 1 recent event
    await storage.run(
      `INSERT INTO events (at, actor, kind, concept_id, payload, lease_owner) VALUES
        ('2026-01-11T00:00:00.000Z', 'human:alice', 'concept.written', 'notes/boundary', '{"boundary":true}', NULL),
        ('2026-04-10T00:00:00.000Z', 'human:alice', 'concept.written', 'notes/recent', '{"recent":true}', NULL)`,
    );

    const eventsBefore = await storage.all<{ seq: number; kind: string }>(
      "SELECT seq, kind FROM events ORDER BY seq ASC",
    );
    expect(eventsBefore).toHaveLength(6);
    const [ev1, ev2, ev3, ev4, evBoundary, evRecent] = eventsBefore;
    if (!ev1 || !ev2 || !ev3 || !ev4 || !evBoundary || !evRecent) {
      throw new Error("Expected 6 seeded events");
    }

    // Register a webhook and attach:
    // - ev1: delivered (terminal -> should be pruned and ev1 archived)
    // - ev2: failed (terminal -> should be pruned and ev2 archived)
    // - ev3: pending (active -> ev3 MUST be skipped!)
    // - ev4: delivering (active -> ev4 MUST be skipped!)
    await storage.run(
      `INSERT INTO webhooks (id, url, secret, kinds, created_by, created_at)
       VALUES ('wh-1', 'https://example.com/hook', 'secret-123456789012', '["*"]', 'human:alice', '2026-01-01T00:00:00.000Z')`,
    );
    await storage.run(
      `INSERT INTO webhook_deliveries (id, webhook_id, event_seq, status, next_attempt_at, created_at, updated_at) VALUES
        ('d1', 'wh-1', ?, 'delivered', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('d2', 'wh-1', ?, 'failed',    '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'),
        ('d3', 'wh-1', ?, 'pending',   '2026-01-01T02:00:00.000Z', '2026-01-01T02:00:00.000Z', '2026-01-01T02:00:00.000Z'),
        ('d4', 'wh-1', ?, 'delivering','2026-01-01T03:00:00.000Z', '2026-01-01T03:00:00.000Z', '2026-01-01T03:00:00.000Z')`,
      [ev1.seq, ev2.seq, ev3.seq, ev4.seq],
    );

    clock.set("2026-04-11T00:00:00.000Z"); // exactly 90 days after 2026-01-11T00:00:00.000Z
    await desk.retention.enable({ archive_dir: archiveDir });

    const summary = await desk.retention.run({ apply: true });
    expect(summary.events_scanned).toBe(4);
    expect(summary.events_archived).toBe(2);
    expect(summary.events_skipped_active_webhooks).toBe(2);
    expect(summary.webhook_deliveries_pruned).toBe(2);
    expect(summary.archive_path).toBe(
      join(archiveDir, `events-archive-2026-04-11-seq-${ev1.seq}-${ev2.seq}.jsonl`),
    );

    // Check JSONL file content
    const rawJsonl = await readFile(summary.archive_path as string, "utf8");
    const lines = rawJsonl
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        seq: ev1.seq,
        at: "2026-01-01T00:00:00.000Z",
        actor: "human:alice",
        kind: "concept.written",
        concept_id: "notes/a",
        payload: { change: "c-1" },
      },
      {
        seq: ev2.seq,
        at: "2026-01-01T01:00:00.000Z",
        actor: "agent:bot",
        kind: "task.claimed",
        concept_id: "tasks/t-1",
        payload: { lease: 300 },
        lease_owner: "agent:bot",
      },
    ]);
    // Verify lease_owner is omitted when NULL
    expect("lease_owner" in lines[0]).toBe(false);

    // Remaining events: ev3 (pending), ev4 (delivering), evBoundary (at cutoff), evRecent
    const remainingSeqs = (
      await storage.all<{ seq: number }>("SELECT seq FROM events ORDER BY seq ASC")
    ).map((r) => r.seq);
    expect(remainingSeqs).toEqual([ev3.seq, ev4.seq, evBoundary.seq, evRecent.seq]);

    // Mark ev3 delivered and archive again -> raw non-JSON payload preserved as string
    await storage.run("UPDATE webhook_deliveries SET status = 'delivered' WHERE id = 'd3'");
    const summary2 = await desk.retention.run({ apply: true });
    expect(summary2.events_archived).toBe(1);
    expect(summary2.events_skipped_active_webhooks).toBe(1);
    const rawJsonl2 = await readFile(summary2.archive_path as string, "utf8");
    const parsed2 = JSON.parse(rawJsonl2.trim());
    expect(parsed2.payload).toBe("not-valid-json");
  });

  it("leaves DB completely untouched when archive writing fails or destination is missing/unsafe", async () => {
    const { desk, storage, clock, writeNext } = await createTestDesk("2026-01-01T08:00:00.000Z");

    await writeNext("agent:bot", {
      id: "notes/fail-safe",
      type: "note",
      status: "draft",
      body: "old draft 1",
    });
    clock.advance(HOUR_MS);
    await writeNext("agent:bot", {
      id: "notes/fail-safe",
      type: "note",
      status: "draft",
      body: "old draft 2",
    });
    clock.advance(100 * DAY_MS);
    await writeNext("agent:bot", {
      id: "notes/fail-safe",
      type: "note",
      status: "draft",
      body: "recent draft 3",
    });

    await desk.retention.enable(); // note: archive_dir is null

    const revsBefore = await storage.all("SELECT * FROM concept_revisions ORDER BY version");
    const eventsBefore = await storage.all("SELECT * FROM events ORDER BY seq");

    // 1. Missing archive destination when archivable events exist
    await expect(desk.retention.run({ apply: true })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("Archive destination"),
    });

    // 2. Simulated archive writer failure
    await expect(
      desk.retention.run({
        apply: true,
        archiveWriter: async () => {
          throw new Error("ENOSPC: disk full");
        },
      }),
    ).rejects.toThrow("ENOSPC: disk full");

    // 3. Existing archive file is never overwritten
    const dir = await makeTempDir();
    const existingFile = join(dir, "existing.jsonl");
    await writeFile(existingFile, "keep-me\n", "utf8");
    await expect(
      desk.retention.run({ apply: true, archive_file: existingFile }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("already exists"),
    });
    expect(await readFile(existingFile, "utf8")).toBe("keep-me\n");

    // 4. Symlink target and symlink parent directory are rejected
    const realSubdir = join(dir, "real");
    const symlinkSubdir = join(dir, "symdir");
    await writeFile(join(dir, "target.txt"), "x", "utf8");
    await symlink(join(dir, "target.txt"), join(dir, "symfile.jsonl"));
    await symlink(realSubdir, symlinkSubdir);

    await expect(
      desk.retention.run({ apply: true, archive_file: join(dir, "symfile.jsonl") }),
    ).rejects.toBeInstanceOf(LoredeskError);
    await expect(
      desk.retention.run({ apply: true, archive_dir: symlinkSubdir }),
    ).rejects.toBeInstanceOf(LoredeskError);

    // Confirm DB remained 100% untouched across all failure modes!
    expect(await storage.all("SELECT * FROM concept_revisions ORDER BY version")).toEqual(
      revsBefore,
    );
    expect(await storage.all("SELECT * FROM events ORDER BY seq")).toEqual(eventsBefore);
    const lastRunRow = await storage.get("SELECT value FROM desk_settings WHERE key = ?", [
      RETENTION_LAST_RUN_SETTING_KEY,
    ]);
    expect(lastRunRow).toBeUndefined();
  });
});
