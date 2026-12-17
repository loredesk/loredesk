import { createHash } from "node:crypto";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { contentAuthorOf } from "../concepts/change-service.js";
import {
  computeEdit,
  encodeMeta,
  loadRevisionState,
  SNAPSHOT_EVERY,
} from "../concepts/revisions.js";
import type { ConceptState } from "../concepts/types.js";
import { createDesk } from "../desk.js";
import { loadBundledMigrations, migrate } from "./migrate.js";
import { backfillContentAuthorReverts } from "./migration-steps.js";
import { openSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";

const openStorages: Storage[] = [];

function memory(): Storage {
  const s = openSqliteStorage({ path: ":memory:" });
  openStorages.push(s);
  return s;
}

afterEach(async () => {
  while (openStorages.length > 0) {
    await openStorages.pop()?.close();
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeState(body: string, title?: string): ConceptState {
  return {
    type: "Note",
    ...(title !== undefined ? { title } : {}),
    tags: [],
    extra: {},
    status: "published",
    body,
  };
}

/**
 * Helper that writes realistic pre-010 changes and revisions (with real gzipped blobs,
 * raw-deflated body deltas, and encoded frontmatter snapshots, without `content_author`).
 */
class Pre010Writer {
  readonly #db: Storage;
  readonly #now: () => string;

  constructor(db: Storage, now: () => string) {
    this.#db = db;
    this.#now = now;
  }

  async addActor(id: string, kind: "agent" | "human", name: string): Promise<void> {
    await this.#db.run(
      "INSERT OR IGNORE INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)",
      [id, kind, name, this.#now()],
    );
  }

  async grantSleeper(actorId: string): Promise<void> {
    await this.#db.run(
      "INSERT OR IGNORE INTO actor_roles (actor, role, granted_at) VALUES (?, 'sleeper', ?)",
      [actorId, this.#now()],
    );
  }

  async #openChange(
    actor: string | null,
    kind: "write" | "revert" | "sleep",
    message: string | null,
    reverts: number | null,
  ): Promise<number> {
    const res = await this.#db.run(
      "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
      [this.#now(), actor, kind, message, reverts],
    );
    return res.lastInsertRowid;
  }

  async #appendPre010Revision(
    conceptId: string,
    changeId: number,
    actor: string | null,
    state: ConceptState | null,
    forceDelta = false,
  ): Promise<number> {
    const prevRow = await this.#db.get<{ version: number; body: string }>(
      "SELECT version, body FROM concepts WHERE id = ?",
      [conceptId],
    );
    const maxRev = await this.#db.get<{ v: number | null }>(
      "SELECT MAX(version) AS v FROM concept_revisions WHERE concept_id = ?",
      [conceptId],
    );
    const version = (maxRev?.v ?? 0) + 1;
    const at = this.#now();

    if (state === null) {
      await this.#db.run(
        `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
         VALUES (?, ?, ?, NULL, NULL, NULL)`,
        [conceptId, version, changeId],
      );
      await this.#db.run("DELETE FROM concepts WHERE id = ?", [conceptId]);
      return version;
    }

    const meta = encodeMeta(state);
    const hash = sha256(state.body);
    const known = await this.#db.get("SELECT 1 AS x FROM blobs WHERE hash = ?", [hash]);
    const previousBody = prevRow?.body;

    if (!forceDelta && (known || previousBody === undefined || version % SNAPSHOT_EVERY === 1)) {
      if (!known) {
        await this.#db.run("INSERT INTO blobs (hash, data) VALUES (?, ?)", [
          hash,
          gzipSync(Buffer.from(state.body, "utf8")),
        ]);
      }
      await this.#db.run(
        `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
         VALUES (?, ?, ?, ?, ?, NULL)`,
        [conceptId, version, changeId, meta, hash],
      );
    } else {
      if (previousBody === undefined) {
        throw new Error(`Cannot write delta revision without previousBody for ${conceptId}`);
      }
      const delta = deflateRawSync(
        Buffer.from(JSON.stringify(computeEdit(previousBody, state.body))),
      );
      await this.#db.run(
        `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
         VALUES (?, ?, ?, ?, NULL, ?)`,
        [conceptId, version, changeId, meta, delta],
      );
    }

    await this.#db.run(
      `INSERT INTO concepts (id, type, title, description, resource, tags, timestamp, extra, body,
         status, author, version, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET type = excluded.type, title = excluded.title,
         tags = excluded.tags, extra = excluded.extra, body = excluded.body,
         status = excluded.status, author = excluded.author, version = excluded.version,
         updated_at = excluded.updated_at`,
      [
        conceptId,
        state.type,
        state.title ?? null,
        JSON.stringify(state.tags),
        JSON.stringify(state.extra),
        state.body,
        state.status,
        actor,
        version,
        at,
        at,
      ],
    );
    await this.#db.run("INSERT OR IGNORE INTO concept_stats (concept_id) VALUES (?)", [conceptId]);
    return version;
  }

  async write(
    actor: string,
    conceptId: string,
    state: ConceptState,
    options: { kind?: "write" | "sleep"; message?: string; forceDelta?: boolean } = {},
  ): Promise<{ changeId: number; version: number }> {
    const changeId = await this.#openChange(
      actor,
      options.kind ?? "write",
      options.message ?? null,
      null,
    );
    const version = await this.#appendPre010Revision(
      conceptId,
      changeId,
      actor,
      state,
      options.forceDelta ?? false,
    );
    return { changeId, version };
  }

  async delete(actor: string, conceptId: string): Promise<{ changeId: number; version: number }> {
    const changeId = await this.#openChange(actor, "write", "delete", null);
    const version = await this.#appendPre010Revision(conceptId, changeId, actor, null);
    return { changeId, version };
  }

  /** Simulates a pre-010 `revert c-<n>` change (sets `changes.reverts = targetChangeId`). */
  async revertChange(
    actor: string,
    conceptId: string,
    targetChangeId: number,
    options: { message?: string } = {},
  ): Promise<{ changeId: number; version: number }> {
    const minRow = await this.#db.get<{ min_v: number | null }>(
      "SELECT MIN(version) AS min_v FROM concept_revisions WHERE concept_id = ? AND change_id = ?",
      [conceptId, targetChangeId],
    );
    const minV = minRow?.min_v ?? null;
    const restoredState =
      minV !== null && minV > 1
        ? ((await loadRevisionState(this.#db, conceptId, minV - 1)) ?? null)
        : null;
    const changeId = await this.#openChange(
      actor,
      "revert",
      options.message ?? `revert c-${targetChangeId}`,
      targetChangeId,
    );
    const version = await this.#appendPre010Revision(conceptId, changeId, actor, restoredState);
    return { changeId, version };
  }

  /** Simulates a pre-010 `revert <id>@<version>` change (`changes.reverts IS NULL`). */
  async revertVersion(
    actor: string,
    conceptId: string,
    targetVersion: number,
    options: { message?: string; forceDelta?: boolean } = {},
  ): Promise<{ changeId: number; version: number }> {
    const restoredState = await loadRevisionState(this.#db, conceptId, targetVersion);
    if (restoredState === undefined) {
      throw new Error(`Missing revision ${conceptId}@${targetVersion}`);
    }
    const changeId = await this.#openChange(
      actor,
      "revert",
      options.message ?? `revert ${conceptId}@${targetVersion}`,
      null,
    );
    const version = await this.#appendPre010Revision(
      conceptId,
      changeId,
      actor,
      restoredState,
      options.forceDelta ?? false,
    );
    return { changeId, version };
  }

  /** Inserts an artificial revert revision directly for fallback edge-case testing. */
  async rawRevert(
    actor: string,
    conceptId: string,
    state: ConceptState | null,
    reverts: number | null,
    message: string,
  ): Promise<{ changeId: number; version: number }> {
    const changeId = await this.#openChange(actor, "revert", message, reverts);
    const version = await this.#appendPre010Revision(conceptId, changeId, actor, state);
    return { changeId, version };
  }
}

async function getRevisionAuthor(
  db: Storage,
  conceptId: string,
  version: number,
): Promise<string | null | undefined> {
  const row = await db.get<{ content_author: string | null }>(
    "SELECT content_author FROM concept_revisions WHERE concept_id = ? AND version = ?",
    [conceptId, version],
  );
  return row ? row.content_author : undefined;
}

describe("migration 010_content_author revert chain backfill", () => {
  it("resolves pre-upgrade c-<n>, id@version, multi-level revert chains, tombstones, fallbacks, sleep protection, and is idempotent", async () => {
    const s = memory();
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const all = await loadBundledMigrations();

    // 1. Build a genuine pre-010 desk (migrations 001..009 only).
    await migrate(
      s,
      all.filter((m) => m.id < "010"),
      () => {
        clock.advance(1000);
        return clock.now();
      },
    );
    const preCols = await s.all<{ name: string }>("PRAGMA table_info(concept_revisions)");
    expect(preCols.map((c) => c.name)).not.toContain("content_author");

    const w = new Pre010Writer(s, () => {
      clock.advance(1000);
      return clock.now();
    });
    await w.addActor("human:patryk", "human", "patryk");
    await w.addActor("agent:ops", "agent", "ops");
    await w.addActor("agent:helper", "agent", "helper");
    await w.addActor("agent:sleeper", "agent", "sleeper");
    await w.grantSleeper("agent:sleeper");

    // Case (a1): c-<n> revert — agent writes, human edits, human reverts to agent version.
    await w.write("agent:ops", "notes/agent-d-change", makeState("Agent body D", "Agent D"));
    const a1HumanEdit = await w.write(
      "human:patryk",
      "notes/agent-d-change",
      makeState("Human edit D", "Agent D"),
    );
    await w.revertChange("human:patryk", "notes/agent-d-change", a1HumanEdit.changeId);

    // Case (a2): id@version revert with custom --log message (message does NOT name target).
    await w.write("agent:ops", "notes/agent-d-ver", makeState("Agent body D2", "Agent D2"));
    await w.write("human:patryk", "notes/agent-d-ver", makeState("Human edit D2", "Agent D2"));
    await w.revertVersion("human:patryk", "notes/agent-d-ver", 1, {
      message: "undo my edit",
    });

    // Case (b1): c-<n> revert — human writes, agent edits, agent reverts to human version.
    await w.write("human:patryk", "notes/human-e-change", makeState("Human body E", "Human E"));
    const b1AgentEdit = await w.write(
      "agent:ops",
      "notes/human-e-change",
      makeState("Agent edit E", "Human E"),
    );
    await w.revertChange("agent:helper", "notes/human-e-change", b1AgentEdit.changeId);

    // Case (b2): id@version revert targeting a delta-stored human revision with custom log.
    await w.write("agent:ops", "notes/human-e-ver", makeState("Base line\nVersion 1", "Human E2"));
    await w.write(
      "human:patryk",
      "notes/human-e-ver",
      makeState("Base line\nHuman v2", "Human E2"),
      {
        forceDelta: true,
      },
    );
    await w.write("agent:ops", "notes/human-e-ver", makeState("Base line\nAgent v3", "Human E2"), {
      forceDelta: true,
    });
    await w.revertVersion("agent:helper", "notes/human-e-ver", 2, {
      message: "restore earlier draft",
      forceDelta: true,
    });

    // Chain 1 (2+ levels, final restored content is human-authored):
    // v1 agent -> v2 human -> v3 agent reverts c-2 (restores v1: agent) -> v4 human reverts c-3 (restores v2: human)
    await w.write("agent:ops", "notes/chain-human", makeState("Chain H v1"));
    const chV2 = await w.write("human:patryk", "notes/chain-human", makeState("Chain H v2"));
    const chV3 = await w.revertChange("agent:helper", "notes/chain-human", chV2.changeId);
    await w.revertChange("human:patryk", "notes/chain-human", chV3.changeId);

    // Chain 2 (mirror, 4 levels deep mixing c-<n> and id@version, final restored content is agent-authored):
    // v1 human -> v2 agent -> v3 human reverts c-2 (v1: human) -> v4 human reverts c-3 (v2: agent)
    // -> v5 agent reverts id@3 (v3 -> v1: human) -> v6 human reverts id@4 (v4 -> v2: agent)
    await w.write("human:patryk", "notes/chain-agent", makeState("Chain A v1"));
    const caV2 = await w.write("agent:ops", "notes/chain-agent", makeState("Chain A v2"));
    const caV3 = await w.revertChange("human:patryk", "notes/chain-agent", caV2.changeId);
    await w.revertChange("human:patryk", "notes/chain-agent", caV3.changeId);
    await w.revertVersion("agent:helper", "notes/chain-agent", 3, { message: "custom step 5" });
    await w.revertVersion("human:patryk", "notes/chain-agent", 4, { message: "custom step 6" });

    // Pre-upgrade sleep + human-revert cycle:
    await w.write("agent:ops", "notes/sleep-cycle", makeState("Agent sleep note v1"));
    const sleepWrite = await w.write(
      "agent:sleeper",
      "notes/sleep-cycle",
      makeState("Sleeper consolidated v2"),
      { kind: "sleep" },
    );
    await w.revertChange("human:patryk", "notes/sleep-cycle", sleepWrite.changeId);

    // Tombstone case 1: revert of concept creation (min_v - 1 == 0) -> fallback to revert actor.
    const createOnly = await w.write("agent:ops", "notes/revert-create", makeState("Created once"));
    await w.revertChange("human:patryk", "notes/revert-create", createOnly.changeId);

    // Tombstone case 2: revert of deletion resurrects human concept -> stays human-authored.
    await w.write("human:patryk", "notes/resurrect-human", makeState("Important human note"));
    const delHuman = await w.delete("agent:ops", "notes/resurrect-human");
    await w.revertChange("agent:helper", "notes/resurrect-human", delHuman.changeId);

    // Tombstone case 3: tombstone restored from earlier tombstone (c-<n> and id@version).
    await w.write("agent:ops", "notes/tomb-change", makeState("T1"));
    await w.delete("human:patryk", "notes/tomb-change");
    const recreate1 = await w.write("agent:ops", "notes/tomb-change", makeState("T3"));
    await w.revertChange("agent:helper", "notes/tomb-change", recreate1.changeId);

    await w.write("agent:ops", "notes/tomb-ver", makeState("TV1"));
    await w.delete("human:patryk", "notes/tomb-ver");
    await w.write("agent:ops", "notes/tomb-ver", makeState("TV3"));
    await w.revertVersion("agent:helper", "notes/tomb-ver", 2, { message: "back to deleted" });

    // Fallback case: missing / unmatched targets keep revert actor.
    await w.write("agent:ops", "notes/fallback-unmatched-ver", makeState("Original"));
    await w.rawRevert(
      "human:patryk",
      "notes/fallback-unmatched-ver",
      makeState("Never seen before"),
      null,
      "unmatched id@v revert",
    );

    await w.write("agent:ops", "notes/fallback-unmatched-change", makeState("Original 2"));
    await w.rawRevert(
      "human:patryk",
      "notes/fallback-unmatched-change",
      makeState("Restored?"),
      createOnly.changeId, // change touched a different concept
      "unmatched c-<n> revert",
    );

    // 2. Run the full migration (applies 010_content_author .. 013_scratch_promotion_version).
    const applied = await migrate(s, all, () => {
      clock.advance(1000);
      return clock.now();
    });
    expect(applied).toEqual([
      "010_content_author",
      "011_scheduler",
      "012_sleep_scratch",
      "013_scratch_promotion_version",
    ]);

    // 3. Assert resolved `content_author` on every revision (audit actor stays the reverter).
    expect(await getRevisionAuthor(s, "notes/agent-d-change", 3)).toBe("agent:ops");
    expect(await contentAuthorOf(s, "notes/agent-d-change")).toBe("agent:ops");
    const a1Audit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/agent-d-change' AND r.version = 3`,
    );
    expect(a1Audit?.actor).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/agent-d-ver", 3)).toBe("agent:ops");
    expect(await contentAuthorOf(s, "notes/agent-d-ver")).toBe("agent:ops");

    expect(await getRevisionAuthor(s, "notes/human-e-change", 3)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/human-e-change")).toBe("human:patryk");
    const b1Audit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/human-e-change' AND r.version = 3`,
    );
    expect(b1Audit?.actor).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/human-e-ver", 4)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/human-e-ver")).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/chain-human", 3)).toBe("agent:ops");
    expect(await getRevisionAuthor(s, "notes/chain-human", 4)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/chain-human")).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/chain-agent", 3)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/chain-agent", 4)).toBe("agent:ops");
    expect(await getRevisionAuthor(s, "notes/chain-agent", 5)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/chain-agent", 6)).toBe("agent:ops");
    expect(await contentAuthorOf(s, "notes/chain-agent")).toBe("agent:ops");

    expect(await getRevisionAuthor(s, "notes/sleep-cycle", 3)).toBe("agent:ops");

    // Tombstone & fallback expectations:
    expect(await getRevisionAuthor(s, "notes/revert-create", 2)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/resurrect-human", 3)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/tomb-change", 4)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/tomb-ver", 4)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/fallback-unmatched-ver", 2)).toBe("human:patryk");
    expect(await getRevisionAuthor(s, "notes/fallback-unmatched-change", 2)).toBe("human:patryk");

    // 4. Verify real SleepService protection behavior on the upgraded desk.
    const desk = createDesk({ storage: s, clock });

    // 4a. Agent-authored restored concepts: archive allowed & rewrite NOT drafted.
    const sleepAgent = await desk.sleep.begin("agent:sleeper");
    const applyAgent = await desk.sleep.apply("agent:sleeper", {
      sleep_id: sleepAgent.sleep_id,
      ops: [
        { op: "archive", id: "notes/agent-d-change", why: "agent content (c-n)" },
        { op: "archive", id: "notes/agent-d-ver", why: "agent content (id@v)" },
        { op: "archive", id: "notes/chain-agent", why: "agent content (chain)" },
        { op: "archive", id: "notes/sleep-cycle", why: "agent content (sleep revert)" },
        {
          op: "rewrite",
          id: "notes/agent-d-change",
          expected_version: 3,
          body: "Consolidated agent body",
          why: "should not be drafted",
        },
        {
          op: "rewrite",
          id: "notes/chain-agent",
          expected_version: 6,
          body: "Consolidated chain agent body",
          why: "should not be drafted",
        },
      ],
    });
    expect(applyAgent.rejected).toEqual([]);
    expect(applyAgent.staged).toBe(6);
    expect(applyAgent.drafted).toBeUndefined();
    await desk.sleep.end("agent:sleeper", {
      sleep_id: sleepAgent.sleep_id,
      commit: false,
      summary: "abort check",
    });

    // 4b. Human-authored restored concepts: archive rejected with HUMAN_PROTECTED, rewrite drafted.
    const sleepHuman = await desk.sleep.begin("agent:sleeper");
    const applyHuman = await desk.sleep.apply("agent:sleeper", {
      sleep_id: sleepHuman.sleep_id,
      ops: [
        { op: "archive", id: "notes/human-e-change", why: "should be blocked" },
        { op: "archive", id: "notes/human-e-ver", why: "should be blocked" },
        { op: "archive", id: "notes/chain-human", why: "should be blocked" },
        { op: "archive", id: "notes/resurrect-human", why: "should be blocked" },
        {
          op: "rewrite",
          id: "notes/human-e-change",
          expected_version: 3,
          body: "Attempted sleeper rewrite",
          why: "should stage as draft",
        },
        {
          op: "rewrite",
          id: "notes/human-e-ver",
          expected_version: 4,
          body: "Attempted sleeper rewrite 2",
          why: "should stage as draft",
        },
        {
          op: "rewrite",
          id: "notes/chain-human",
          expected_version: 4,
          body: "Attempted sleeper rewrite 3",
          why: "should stage as draft",
        },
      ],
    });
    expect(applyHuman.rejected.map((r) => ({ index: r.index, code: r.code }))).toEqual([
      { index: 0, code: "HUMAN_PROTECTED" },
      { index: 1, code: "HUMAN_PROTECTED" },
      { index: 2, code: "HUMAN_PROTECTED" },
      { index: 3, code: "HUMAN_PROTECTED" },
    ]);
    expect(applyHuman.staged).toBe(3);
    expect(applyHuman.drafted).toEqual([4, 5, 6]);
    await desk.sleep.end("agent:sleeper", {
      sleep_id: sleepHuman.sleep_id,
      commit: false,
      summary: "abort human check",
    });

    // 5. Idempotence: re-running backfill step directly and re-running migrate produce identical state.
    const snapshotBefore = await s.all<{
      concept_id: string;
      version: number;
      content_author: string | null;
    }>(
      "SELECT concept_id, version, content_author FROM concept_revisions ORDER BY concept_id, version",
    );

    await backfillContentAuthorReverts(s);
    const snapshotAfterSecondBackfill = await s.all<{
      concept_id: string;
      version: number;
      content_author: string | null;
    }>(
      "SELECT concept_id, version, content_author FROM concept_revisions ORDER BY concept_id, version",
    );
    expect(snapshotAfterSecondBackfill).toEqual(snapshotBefore);

    const secondMigrate = await migrate(s, all, () => clock.now());
    expect(secondMigrate).toEqual([]);
    const snapshotAfterSecondMigrate = await s.all<{
      concept_id: string;
      version: number;
      content_author: string | null;
    }>(
      "SELECT concept_id, version, content_author FROM concept_revisions ORDER BY concept_id, version",
    );
    expect(snapshotAfterSecondMigrate).toEqual(snapshotBefore);
  });

  it("resolves ambiguous pre-upgrade id@version reverts (amb1, amb2) and unmatched fallbacks conservatively toward human protection", async () => {
    const s = memory();
    const clock = createFakeClock("2026-12-16T10:00:00.000Z");
    const all = await loadBundledMigrations();

    // Build a genuine pre-010 desk (migrations 001..009 only).
    await migrate(
      s,
      all.filter((m) => m.id < "010"),
      () => {
        clock.advance(1000);
        return clock.now();
      },
    );

    const w = new Pre010Writer(s, () => {
      clock.advance(1000);
      return clock.now();
    });
    await w.addActor("human:patryk", "human", "patryk");
    await w.addActor("human:alice", "human", "alice");
    await w.addActor("agent:ops", "agent", "ops");
    await w.addActor("agent:helper", "agent", "helper");
    await w.addActor("agent:sleeper", "agent", "sleeper");
    await w.grantSleeper("agent:sleeper");

    const stateX = makeState("Shared body X", "Shared");
    const stateY = makeState("Intermediate body Y", "Shared");
    const stateZ = makeState("Later body Z", "Shared");

    // amb1 (default message): human writes X (v1), agent writes Y (v2), agent writes X again (v3),
    // human writes Z (v4), agent reverts to @1 with default "revert <id>@1".
    // Rule 1 parses @1, verifies state matches v1, and resolves to human:patryk.
    await w.write("human:patryk", "notes/amb1-default", stateX);
    await w.write("agent:ops", "notes/amb1-default", stateY);
    await w.write("agent:ops", "notes/amb1-default", stateX);
    await w.write("human:patryk", "notes/amb1-default", stateZ);
    await w.revertVersion("agent:helper", "notes/amb1-default", 1);

    // amb1 (custom --log "cleanup"): same history, target unknown.
    // Rule 2 sees candidate set {v1: human:patryk, v3: agent:ops} and picks human:patryk.
    await w.write("human:patryk", "notes/amb1-custom", stateX);
    await w.write("agent:ops", "notes/amb1-custom", stateY);
    await w.write("agent:ops", "notes/amb1-custom", stateX);
    await w.write("human:patryk", "notes/amb1-custom", stateZ);
    await w.revertVersion("agent:helper", "notes/amb1-custom", 1, { message: "cleanup" });

    // Rule 1 exact target vs state mismatch:
    // (a) Default message explicitly naming @3 (agent) whose state matches -> agent:ops.
    await w.write("human:patryk", "notes/amb1-default-v3", stateX);
    await w.write("agent:ops", "notes/amb1-default-v3", stateY);
    await w.write("agent:ops", "notes/amb1-default-v3", stateX);
    await w.write("human:patryk", "notes/amb1-default-v3", stateZ);
    await w.revertVersion("agent:helper", "notes/amb1-default-v3", 3);

    // (b) Message looks like default "revert <id>@2" but v2 has state Y != X -> Rule 1 rejects,
    // falls through to Rule 2, and picks human:patryk from {v1: human, v3: agent}.
    await w.write("human:patryk", "notes/amb1-badmsg", stateX);
    await w.write("agent:ops", "notes/amb1-badmsg", stateY);
    await w.write("agent:ops", "notes/amb1-badmsg", stateX);
    await w.write("human:patryk", "notes/amb1-badmsg", stateZ);
    await w.revertVersion("agent:helper", "notes/amb1-badmsg", 1, {
      message: "revert notes/amb1-badmsg@2",
    });

    // amb2a (agent-early then human-late identical states, unknown target, agent reverter):
    // v1 agent writes X -> v2 agent writes Y -> v3 human writes X -> v4 agent writes Z ->
    // v5 agent reverts to @1 with custom --log "restore".
    // Candidate set {v1: agent:ops, v3: human:patryk} includes a human -> must choose human:patryk.
    await w.write("agent:ops", "notes/amb2-agent-then-human", stateX);
    await w.write("agent:ops", "notes/amb2-agent-then-human", stateY);
    await w.write("human:patryk", "notes/amb2-agent-then-human", stateX);
    await w.write("agent:ops", "notes/amb2-agent-then-human", stateZ);
    await w.revertVersion("agent:helper", "notes/amb2-agent-then-human", 1, {
      message: "restore",
    });

    // amb2b (agent-early then human-late identical states, unknown target, human reverter):
    // Same ambiguous candidate set {v1: agent:ops, v3: human:patryk}, reverted by human ->
    // must still choose human:patryk.
    await w.write("agent:ops", "notes/amb2-human-reverter", stateX);
    await w.write("agent:ops", "notes/amb2-human-reverter", stateY);
    await w.write("human:patryk", "notes/amb2-human-reverter", stateX);
    await w.write("agent:ops", "notes/amb2-human-reverter", stateZ);
    await w.revertVersion("human:patryk", "notes/amb2-human-reverter", 1, {
      message: "restore",
    });

    // amb2c (multiple agent-only identical candidates, unknown target, human reverter):
    // v1 agent:ops writes X -> v2 agent:helper writes Y -> v3 agent:helper writes X ->
    // v4 human writes Z -> v5 human reverts to @3 with custom --log "restore".
    // No human candidate in {v1: agent:ops, v3: agent:helper} -> must pick EARLIEST (v1: agent:ops).
    await w.write("agent:ops", "notes/amb2-agent-only", stateX);
    await w.write("agent:helper", "notes/amb2-agent-only", stateY);
    await w.write("agent:helper", "notes/amb2-agent-only", stateX);
    await w.write("human:patryk", "notes/amb2-agent-only", stateZ);
    await w.revertVersion("human:patryk", "notes/amb2-agent-only", 3, {
      message: "restore",
    });

    // Rule 3 fallback (no matching target):
    // (a) Agent id@v revert with unseen state and earlier human revisions -> picks earliest human.
    await w.write("agent:ops", "notes/fallback-agent-human-ver", makeState("Agent v1"));
    await w.write("human:patryk", "notes/fallback-agent-human-ver", makeState("Human v2"));
    await w.write("human:alice", "notes/fallback-agent-human-ver", makeState("Human v3"));
    await w.rawRevert(
      "agent:helper",
      "notes/fallback-agent-human-ver",
      makeState("Unseen state"),
      null,
      "unmatched id@v by agent",
    );

    // (b) Agent c-<n> revert whose reverted change touched a different concept, with earlier human.
    const unrelatedChange = await w.write(
      "agent:ops",
      "notes/unrelated-other",
      makeState("Other concept"),
    );
    await w.write("human:patryk", "notes/fallback-agent-human-change", makeState("Human v1"));
    await w.write("agent:ops", "notes/fallback-agent-human-change", makeState("Agent v2"));
    await w.rawRevert(
      "agent:helper",
      "notes/fallback-agent-human-change",
      makeState("Unseen change state"),
      unrelatedChange.changeId,
      "unmatched c-<n> by agent",
    );

    // (c) Agent id@v revert with unseen state and NO earlier human revision -> stays agent:helper.
    await w.write("agent:ops", "notes/fallback-agent-only-ver", makeState("Agent only v1"));
    await w.rawRevert(
      "agent:helper",
      "notes/fallback-agent-only-ver",
      makeState("Unseen agent-only state"),
      null,
      "unmatched id@v agent-only",
    );

    // (d) Agent c-<n> revert touching another concept, NO earlier human revision -> stays agent:helper.
    await w.write("agent:ops", "notes/fallback-agent-only-change", makeState("Agent only c1"));
    await w.rawRevert(
      "agent:helper",
      "notes/fallback-agent-only-change",
      makeState("Unseen agent-only c state"),
      unrelatedChange.changeId,
      "unmatched c-<n> agent-only",
    );

    // (e) Exception: c-<n> revert deleting a human-created concept (min_v - 1 == 0) produces a
    // tombstone and keeps the revert actor (agent:helper), matching post-010 ChangeService.revert().
    const humanCreated = await w.write(
      "human:patryk",
      "notes/revert-human-create-by-agent",
      makeState("Created by human"),
    );
    await w.revertChange(
      "agent:helper",
      "notes/revert-human-create-by-agent",
      humanCreated.changeId,
    );

    // Upgrade the desk from 009 to latest (runs 010_content_author .. 013_scratch_promotion_version).
    const applied = await migrate(s, all, () => {
      clock.advance(1000);
      return clock.now();
    });
    expect(applied).toEqual([
      "010_content_author",
      "011_scheduler",
      "012_sleep_scratch",
      "013_scratch_promotion_version",
    ]);

    // Assert resolved content_author and unchanged audit actor.
    expect(await getRevisionAuthor(s, "notes/amb1-default", 5)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/amb1-default")).toBe("human:patryk");
    const amb1DefaultAudit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/amb1-default' AND r.version = 5`,
    );
    expect(amb1DefaultAudit?.actor).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/amb1-custom", 5)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/amb1-custom")).toBe("human:patryk");
    const amb1CustomAudit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/amb1-custom' AND r.version = 5`,
    );
    expect(amb1CustomAudit?.actor).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/amb1-default-v3", 5)).toBe("agent:ops");
    expect(await contentAuthorOf(s, "notes/amb1-default-v3")).toBe("agent:ops");

    expect(await getRevisionAuthor(s, "notes/amb1-badmsg", 5)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/amb1-badmsg")).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/amb2-agent-then-human", 5)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/amb2-agent-then-human")).toBe("human:patryk");
    const amb2Audit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/amb2-agent-then-human' AND r.version = 5`,
    );
    expect(amb2Audit?.actor).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/amb2-human-reverter", 5)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/amb2-human-reverter")).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/amb2-agent-only", 5)).toBe("agent:ops");
    expect(await contentAuthorOf(s, "notes/amb2-agent-only")).toBe("agent:ops");
    const amb2AgentOnlyAudit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/amb2-agent-only' AND r.version = 5`,
    );
    expect(amb2AgentOnlyAudit?.actor).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/fallback-agent-human-ver", 4)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/fallback-agent-human-ver")).toBe("human:patryk");
    const fallbackVerAudit = await s.get<{ actor: string | null }>(
      `SELECT c.actor FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = 'notes/fallback-agent-human-ver' AND r.version = 4`,
    );
    expect(fallbackVerAudit?.actor).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/fallback-agent-human-change", 3)).toBe("human:patryk");
    expect(await contentAuthorOf(s, "notes/fallback-agent-human-change")).toBe("human:patryk");

    expect(await getRevisionAuthor(s, "notes/fallback-agent-only-ver", 2)).toBe("agent:helper");
    expect(await contentAuthorOf(s, "notes/fallback-agent-only-ver")).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/fallback-agent-only-change", 2)).toBe("agent:helper");
    expect(await contentAuthorOf(s, "notes/fallback-agent-only-change")).toBe("agent:helper");

    expect(await getRevisionAuthor(s, "notes/revert-human-create-by-agent", 2)).toBe(
      "agent:helper",
    );

    // Verify real SleepService protection on the upgraded desk.
    const desk = createDesk({ storage: s, clock });

    // Protected concepts: archive rejected with HUMAN_PROTECTED, rewrite staged as draft.
    const sleepProtected = await desk.sleep.begin("agent:sleeper");
    const applyProtected = await desk.sleep.apply("agent:sleeper", {
      sleep_id: sleepProtected.sleep_id,
      ops: [
        { op: "archive", id: "notes/amb1-default", why: "amb1 default must be protected" },
        { op: "archive", id: "notes/amb1-custom", why: "amb1 custom must be protected" },
        { op: "archive", id: "notes/amb1-badmsg", why: "mismatched msg must be protected" },
        { op: "archive", id: "notes/amb2-agent-then-human", why: "amb2 agent->human protected" },
        { op: "archive", id: "notes/amb2-human-reverter", why: "amb2 human reverter protected" },
        { op: "archive", id: "notes/fallback-agent-human-ver", why: "rule 3 id@v protected" },
        { op: "archive", id: "notes/fallback-agent-human-change", why: "rule 3 c-n protected" },
        {
          op: "rewrite",
          id: "notes/amb1-default",
          expected_version: 5,
          body: "Sleeper rewrite amb1 default",
          why: "must draft",
        },
        {
          op: "rewrite",
          id: "notes/amb1-custom",
          expected_version: 5,
          body: "Sleeper rewrite amb1 custom",
          why: "must draft",
        },
        {
          op: "rewrite",
          id: "notes/amb2-agent-then-human",
          expected_version: 5,
          body: "Sleeper rewrite amb2",
          why: "must draft",
        },
        {
          op: "rewrite",
          id: "notes/fallback-agent-human-ver",
          expected_version: 4,
          body: "Sleeper rewrite fallback ver",
          why: "must draft",
        },
        {
          op: "rewrite",
          id: "notes/fallback-agent-human-change",
          expected_version: 3,
          body: "Sleeper rewrite fallback change",
          why: "must draft",
        },
      ],
    });
    expect(applyProtected.rejected.map((r) => ({ index: r.index, code: r.code }))).toEqual([
      { index: 0, code: "HUMAN_PROTECTED" },
      { index: 1, code: "HUMAN_PROTECTED" },
      { index: 2, code: "HUMAN_PROTECTED" },
      { index: 3, code: "HUMAN_PROTECTED" },
      { index: 4, code: "HUMAN_PROTECTED" },
      { index: 5, code: "HUMAN_PROTECTED" },
      { index: 6, code: "HUMAN_PROTECTED" },
    ]);
    expect(applyProtected.staged).toBe(5);
    expect(applyProtected.drafted).toEqual([7, 8, 9, 10, 11]);
    await desk.sleep.end("agent:sleeper", {
      sleep_id: sleepProtected.sleep_id,
      commit: false,
      summary: "abort protected check",
    });

    // Unprotected agent-authored concepts: archive allowed and rewrite NOT drafted.
    const sleepAllowed = await desk.sleep.begin("agent:sleeper");
    const applyAllowed = await desk.sleep.apply("agent:sleeper", {
      sleep_id: sleepAllowed.sleep_id,
      ops: [
        { op: "archive", id: "notes/amb1-default-v3", why: "explicit agent v3 target" },
        { op: "archive", id: "notes/amb2-agent-only", why: "agent-only candidates" },
        { op: "archive", id: "notes/fallback-agent-only-ver", why: "no earlier human (id@v)" },
        { op: "archive", id: "notes/fallback-agent-only-change", why: "no earlier human (c-n)" },
        {
          op: "rewrite",
          id: "notes/amb1-default-v3",
          expected_version: 5,
          body: "Consolidated v3",
          why: "allowed",
        },
        {
          op: "rewrite",
          id: "notes/amb2-agent-only",
          expected_version: 5,
          body: "Consolidated agent-only",
          why: "allowed",
        },
        {
          op: "rewrite",
          id: "notes/fallback-agent-only-ver",
          expected_version: 2,
          body: "Consolidated fallback ver",
          why: "allowed",
        },
      ],
    });
    expect(applyAllowed.rejected).toEqual([]);
    expect(applyAllowed.staged).toBe(7);
    expect(applyAllowed.drafted).toBeUndefined();
    await desk.sleep.end("agent:sleeper", {
      sleep_id: sleepAllowed.sleep_id,
      commit: false,
      summary: "abort allowed check",
    });

    // Idempotence: re-running backfill step after Rule 1/2/3 mutations produces identical rows.
    const snapshotBefore = await s.all<{
      concept_id: string;
      version: number;
      content_author: string | null;
    }>(
      "SELECT concept_id, version, content_author FROM concept_revisions ORDER BY concept_id, version",
    );
    await backfillContentAuthorReverts(s);
    const snapshotAfter = await s.all<{
      concept_id: string;
      version: number;
      content_author: string | null;
    }>(
      "SELECT concept_id, version, content_author FROM concept_revisions ORDER BY concept_id, version",
    );
    expect(snapshotAfter).toEqual(snapshotBefore);
  });

  it("rolls back SQL and schema_migrations atomically when a migration afterSql step throws", async () => {
    const s = memory();
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");

    await expect(
      migrate(
        s,
        [
          {
            id: "001_atomic",
            sql: "CREATE TABLE atomic_test (id INTEGER PRIMARY KEY);",
            afterSql: async (tx) => {
              await tx.run("INSERT INTO atomic_test (id) VALUES (1)");
              throw new Error("boom in afterSql");
            },
          },
        ],
        clock.now,
      ),
    ).rejects.toThrow("boom in afterSql");

    const table = await s.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'atomic_test'",
    );
    expect(table).toBeUndefined();
    const applied = await s.all<{ id: string }>("SELECT id FROM schema_migrations");
    expect(applied).toEqual([]);
  });
});
