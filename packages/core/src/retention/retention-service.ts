import type { Clock } from "../clock.js";
import {
  decodeMeta,
  hashAndCompressBody,
  reconstructRevisionBodies,
} from "../concepts/revisions.js";
import { LoredeskError } from "../errors.js";
import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { writeEventsArchiveFile } from "./archive-fs.js";
import {
  type ArchivedEventRecord,
  defaultRetentionConfig,
  type EventsArchiveWriter,
  MAX_RETENTION_DAYS,
  RETENTION_CONFIG_SETTING_KEY,
  RETENTION_LAST_RUN_SETTING_KEY,
  type RetentionConfig,
  type RetentionConfigPatch,
  type RetentionPlanOptions,
  type RetentionRunOptions,
  type RetentionStatus,
  type RetentionSummary,
  validateRetentionDays,
  validateRetentionPath,
} from "./types.js";

const MS_PER_DAY = 86_400_000;
const SQL_IN_CHUNK_SIZE = 50;

export interface RetentionServiceOptions {
  storage: Storage;
  clock: Clock;
  defaultArchiveWriter?: EventsArchiveWriter;
}

interface JoinedRevisionRow {
  concept_id: string;
  version: number;
  change_id: number;
  snapshot: string | null;
  body_hash: string | null;
  body_delta: Uint8Array | null;
  at: string;
  kind: string;
  reverts: number | null;
}

interface EventArchiveRow {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: string;
  lease_owner: string | null;
}

interface ConceptSquashPlan {
  conceptId: string;
  rows: JoinedRevisionRow[];
  squashedVersions: Set<number>;
  reanchoredVersions: number[];
  protectedCount: number;
}

interface VersionSquashPlan {
  conceptsScanned: number;
  conceptsAffected: number;
  revisionsScanned: number;
  revisionsProtected: number;
  revisionsSquashed: number;
  revisionsReanchored: number;
  conceptPlans: ConceptSquashPlan[];
  candidateOrphanChangeIds: Set<number>;
  remainingChangeIds: Set<number>;
  protectedChangeIds: Set<number>;
}

interface EventsPlan {
  eventsScanned: number;
  eventsToArchive: EventArchiveRow[];
  eventsSkippedActiveWebhooks: number;
  webhookDeliveriesPruned: number;
}

function chunkArray<T>(items: readonly T[], size = SQL_IN_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function computeCutoffIso(now: string, days: number): string {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) {
    throw new LoredeskError("INVALID_INPUT", `Invalid clock timestamp: '${now}'`);
  }
  const cutoffMs = nowMs - days * MS_PER_DAY;
  const cutoffDate = new Date(cutoffMs);
  if (!Number.isFinite(cutoffMs) || Number.isNaN(cutoffDate.getTime())) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid retention cutoff date for ${days} days before '${now}'`,
      { now, days },
    );
  }
  return cutoffDate.toISOString();
}

function parseEventPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function formatArchivedEvent(row: EventArchiveRow): ArchivedEventRecord {
  const record: ArchivedEventRecord = {
    seq: row.seq,
    at: row.at,
    actor: row.actor,
    kind: row.kind,
    concept_id: row.concept_id,
    payload: parseEventPayload(row.payload),
  };
  if (row.lease_owner !== null) {
    record.lease_owner = row.lease_owner;
  }
  return record;
}

function parseStoredConfig(raw: string): RetentionConfig {
  const fallback = defaultRetentionConfig();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return fallback;
    const enabled = typeof parsed.enabled === "boolean" ? parsed.enabled : fallback.enabled;
    const version_days =
      typeof parsed.version_days === "number" &&
      Number.isSafeInteger(parsed.version_days) &&
      parsed.version_days >= 1 &&
      parsed.version_days <= MAX_RETENTION_DAYS
        ? parsed.version_days
        : fallback.version_days;
    const event_days =
      typeof parsed.event_days === "number" &&
      Number.isSafeInteger(parsed.event_days) &&
      parsed.event_days >= 1 &&
      parsed.event_days <= MAX_RETENTION_DAYS
        ? parsed.event_days
        : fallback.event_days;
    const archive_dir =
      parsed.archive_dir === null
        ? null
        : typeof parsed.archive_dir === "string" &&
            !parsed.archive_dir.includes("\0") &&
            parsed.archive_dir.trim() !== ""
          ? parsed.archive_dir
          : fallback.archive_dir;
    return { enabled, version_days, event_days, archive_dir };
  } catch {
    return fallback;
  }
}

function parseStoredSummary(raw: string): RetentionSummary | null {
  try {
    const parsed = JSON.parse(raw) as Partial<RetentionSummary>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.ran_at !== "string") {
      return null;
    }
    return parsed as RetentionSummary;
  } catch {
    return null;
  }
}

async function computeVersionSquashPlan(
  db: Storage,
  versionCutoff: string,
): Promise<VersionSquashPlan> {
  const [tagRows, sleepRows, metaRows, scratchRows, revertedRows] = await Promise.all([
    db.all<{ change_id: number }>("SELECT DISTINCT change_id FROM tags ORDER BY change_id ASC"),
    db.all<{ change_id: number }>(
      "SELECT DISTINCT change_id FROM sleeps WHERE change_id IS NOT NULL",
    ),
    db.all<{ change_id: number }>("SELECT DISTINCT change_id FROM change_meta"),
    db.all<{ change_id: number }>("SELECT DISTINCT change_id FROM scratch_promotions"),
    db.all<{ change_id: number }>(
      "SELECT DISTINCT reverts AS change_id FROM changes WHERE reverts IS NOT NULL",
    ),
  ]);

  const tagChangeIds = tagRows.map((r) => r.change_id);
  const tagChangeIdSet = new Set<number>(tagChangeIds);
  const referencedChangeIds = new Set<number>(tagChangeIds);
  for (const r of sleepRows) referencedChangeIds.add(r.change_id);
  for (const r of metaRows) referencedChangeIds.add(r.change_id);
  for (const r of scratchRows) referencedChangeIds.add(r.change_id);
  for (const r of revertedRows) referencedChangeIds.add(r.change_id);

  const allRevs = await db.all<JoinedRevisionRow>(
    `SELECT r.concept_id, r.version, r.change_id, r.snapshot, r.body_hash, r.body_delta,
            c.at, c.kind, c.reverts
     FROM concept_revisions r
     JOIN changes c ON c.id = r.change_id
     ORDER BY r.concept_id ASC, r.version ASC`,
  );

  const byConcept = new Map<string, JoinedRevisionRow[]>();
  for (const row of allRevs) {
    let list = byConcept.get(row.concept_id);
    if (!list) {
      list = [];
      byConcept.set(row.concept_id, list);
    }
    list.push(row);
  }

  interface InitialConceptSquash {
    conceptId: string;
    rows: JoinedRevisionRow[];
    squashedVersions: Set<number>;
    protectedVersions: Set<number>;
  }

  const initialPlans: InitialConceptSquash[] = [];

  for (const [conceptId, rows] of byConcept) {
    const lastRow = rows.at(-1);
    if (!lastRow) continue;
    const maxVersion = lastRow.version;

    // Rule 5: for every tag T(tc), protect the latest revision of this concept with change_id <= tc.
    const tagProtectedVersions = new Set<number>();
    if (tagChangeIds.length > 0) {
      let monotonic = true;
      for (let i = 1; i < rows.length; i++) {
        const curr = rows[i];
        const prev = rows[i - 1];
        if (curr && prev && curr.change_id < prev.change_id) {
          monotonic = false;
          break;
        }
      }
      if (monotonic) {
        let idx = -1;
        for (const tc of tagChangeIds) {
          while (idx + 1 < rows.length) {
            const next = rows[idx + 1];
            if (!next || next.change_id > tc) break;
            idx++;
          }
          const matched = idx >= 0 ? rows[idx] : undefined;
          if (matched) {
            tagProtectedVersions.add(matched.version);
          }
        }
      } else {
        for (const tc of tagChangeIds) {
          for (let i = rows.length - 1; i >= 0; i--) {
            const rev = rows[i];
            if (rev && rev.change_id <= tc) {
              tagProtectedVersions.add(rev.version);
              break;
            }
          }
        }
      }
    }

    // Track the highest-version revision strictly older than versionCutoff per UTC day.
    const dailyMaxVersion = new Map<string, number>();
    for (const rev of rows) {
      if (rev.at < versionCutoff) {
        const day = rev.at.slice(0, 10);
        const existing = dailyMaxVersion.get(day);
        if (existing === undefined || rev.version > existing) {
          dailyMaxVersion.set(day, rev.version);
        }
      }
    }

    const squashedVersions = new Set<number>();
    const protectedVersions = new Set<number>();

    for (const rev of rows) {
      const isPublished = rev.snapshot !== null && decodeMeta(rev.snapshot).status === "published";
      const isProtected =
        rev.version === maxVersion ||
        rev.at >= versionCutoff ||
        isPublished ||
        rev.snapshot === null ||
        tagChangeIdSet.has(rev.change_id) ||
        tagProtectedVersions.has(rev.version) ||
        referencedChangeIds.has(rev.change_id) ||
        rev.kind === "revert" ||
        rev.reverts !== null;

      if (isProtected) {
        protectedVersions.add(rev.version);
        continue;
      }

      const day = rev.at.slice(0, 10);
      if (dailyMaxVersion.get(day) !== rev.version) {
        squashedVersions.add(rev.version);
      }
    }

    initialPlans.push({
      conceptId,
      rows,
      squashedVersions,
      protectedVersions,
    });
  }

  // Atomic change_id closure: if ANY revision of a change_id is kept for any reason
  // (latest, recent, published, tombstone, daily point, tag, sleep, revert, change_meta,
  // scratch promotion, etc.), un-squash all revisions of that change_id across every concept
  // it touched so multi-concept changes stay complete for as_of(c-<n>) and revert(c-<n>).
  const keptChangeIds = new Set<number>(referencedChangeIds);
  for (const cp of initialPlans) {
    for (const rev of cp.rows) {
      if (!cp.squashedVersions.has(rev.version)) {
        keptChangeIds.add(rev.change_id);
      }
    }
  }

  let closureChanged = true;
  while (closureChanged) {
    closureChanged = false;
    for (const cp of initialPlans) {
      if (cp.squashedVersions.size === 0) continue;
      for (const rev of cp.rows) {
        if (cp.squashedVersions.has(rev.version) && keptChangeIds.has(rev.change_id)) {
          cp.squashedVersions.delete(rev.version);
          cp.protectedVersions.add(rev.version);
          closureChanged = true;
        }
      }
      for (const rev of cp.rows) {
        if (!cp.squashedVersions.has(rev.version) && !keptChangeIds.has(rev.change_id)) {
          keptChangeIds.add(rev.change_id);
          closureChanged = true;
        }
      }
    }
  }

  let conceptsAffected = 0;
  let revisionsProtected = 0;
  let revisionsSquashed = 0;
  let revisionsReanchored = 0;
  const conceptPlans: ConceptSquashPlan[] = [];
  const candidateOrphanChangeIds = new Set<number>();
  const remainingChangeIds = new Set<number>();

  for (const cp of initialPlans) {
    for (const rev of cp.rows) {
      if (cp.squashedVersions.has(rev.version)) {
        candidateOrphanChangeIds.add(rev.change_id);
      } else {
        remainingChangeIds.add(rev.change_id);
      }
    }

    const reanchoredVersions: number[] = [];
    if (cp.squashedVersions.size > 0) {
      conceptsAffected++;
      revisionsSquashed += cp.squashedVersions.size;

      // Determine every retained delta revision whose anchor chain was broken by a deletion.
      let hasAnchor = false;
      let chainBroken = false;
      for (const rev of cp.rows) {
        if (cp.squashedVersions.has(rev.version)) {
          chainBroken = true;
          continue;
        }
        if (rev.snapshot === null) {
          hasAnchor = false;
          chainBroken = false;
          continue;
        }
        if (rev.body_hash !== null || rev.body_delta === null) {
          hasAnchor = true;
          chainBroken = false;
          continue;
        }
        if (!hasAnchor || chainBroken) {
          reanchoredVersions.push(rev.version);
          hasAnchor = true;
          chainBroken = false;
        }
      }
      revisionsReanchored += reanchoredVersions.length;
    }

    const protectedCount = cp.protectedVersions.size;
    revisionsProtected += protectedCount;
    conceptPlans.push({
      conceptId: cp.conceptId,
      rows: cp.rows,
      squashedVersions: cp.squashedVersions,
      reanchoredVersions,
      protectedCount,
    });
  }

  return {
    conceptsScanned: byConcept.size,
    conceptsAffected,
    revisionsScanned: allRevs.length,
    revisionsProtected,
    revisionsSquashed,
    revisionsReanchored,
    conceptPlans,
    candidateOrphanChangeIds,
    remainingChangeIds,
    protectedChangeIds: referencedChangeIds,
  };
}

async function computeEventsPlan(db: Storage, eventCutoff: string): Promise<EventsPlan> {
  const oldEvents = await db.all<EventArchiveRow>(
    `SELECT seq, at, actor, kind, concept_id, payload, lease_owner
     FROM events
     WHERE at < ?
     ORDER BY seq ASC`,
    [eventCutoff],
  );

  if (oldEvents.length === 0) {
    return {
      eventsScanned: 0,
      eventsToArchive: [],
      eventsSkippedActiveWebhooks: 0,
      webhookDeliveriesPruned: 0,
    };
  }

  const activeSeqs = new Set<number>();
  const allSeqs = oldEvents.map((e) => e.seq);
  for (const chunk of chunkArray(allSeqs)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await db.all<{ event_seq: number }>(
      `SELECT DISTINCT event_seq FROM webhook_deliveries
       WHERE event_seq IN (${placeholders})
         AND status IN ('pending', 'delivering')`,
      chunk,
    );
    for (const row of rows) {
      activeSeqs.add(row.event_seq);
    }
  }

  const eventsToArchive: EventArchiveRow[] = [];
  for (const ev of oldEvents) {
    if (!activeSeqs.has(ev.seq)) {
      eventsToArchive.push(ev);
    }
  }

  let webhookDeliveriesPruned = 0;
  if (eventsToArchive.length > 0) {
    const archiveSeqs = eventsToArchive.map((e) => e.seq);
    for (const chunk of chunkArray(archiveSeqs)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const row = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM webhook_deliveries
         WHERE event_seq IN (${placeholders})
           AND status IN ('delivered', 'failed')`,
        chunk,
      );
      webhookDeliveriesPruned += row?.c ?? 0;
    }
  }

  return {
    eventsScanned: oldEvents.length,
    eventsToArchive,
    eventsSkippedActiveWebhooks: activeSeqs.size,
    webhookDeliveriesPruned,
  };
}

async function estimateBlobsPruned(db: Storage, plan: VersionSquashPlan): Promise<number> {
  if (plan.revisionsSquashed === 0) return 0;

  const keptHashes = new Set<string>();
  for (const cp of plan.conceptPlans) {
    for (const rev of cp.rows) {
      if (!cp.squashedVersions.has(rev.version) && rev.body_hash !== null) {
        keptHashes.add(rev.body_hash);
      }
    }
    if (cp.reanchoredVersions.length > 0) {
      const bodies = await reconstructRevisionBodies(db, cp.conceptId, cp.rows);
      for (const version of cp.reanchoredVersions) {
        const body = bodies.get(version);
        if (body !== undefined) {
          keptHashes.add(hashAndCompressBody(body).hash);
        }
      }
    }
  }

  const existingBlobs = await db.all<{ hash: string }>("SELECT hash FROM blobs");
  let pruned = 0;
  for (const blob of existingBlobs) {
    if (!keptHashes.has(blob.hash)) {
      pruned++;
    }
  }
  return pruned;
}

/**
 * Host-side history retention and events archive service (off by default).
 * Squashes old non-protected revisions to daily retained points while keeping
 * delta chains intact, and archives old events to JSONL before pruning them.
 */
export class RetentionService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #defaultArchiveWriter: EventsArchiveWriter | undefined;

  constructor(options: RetentionServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#defaultArchiveWriter = options.defaultArchiveWriter;
  }

  async getConfig(): Promise<RetentionConfig> {
    const row = await this.#storage.get<{ value: string }>(
      "SELECT value FROM desk_settings WHERE key = ?",
      [RETENTION_CONFIG_SETTING_KEY],
    );
    if (!row) return defaultRetentionConfig();
    return parseStoredConfig(row.value);
  }

  async setConfig(patch: RetentionConfigPatch): Promise<RetentionConfig> {
    const current = await this.getConfig();
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
    const version_days =
      patch.version_days !== undefined
        ? validateRetentionDays(patch.version_days, "version_days")
        : current.version_days;
    const event_days =
      patch.event_days !== undefined
        ? validateRetentionDays(patch.event_days, "event_days")
        : current.event_days;
    const archive_dir =
      patch.archive_dir !== undefined
        ? validateRetentionPath(patch.archive_dir, "archive_dir")
        : current.archive_dir;

    const next: RetentionConfig = { enabled, version_days, event_days, archive_dir };
    const now = this.#clock.now();
    await this.#storage.run(
      `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT ${onConflictTarget(this.#storage.dialect, "key")} DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [RETENTION_CONFIG_SETTING_KEY, JSON.stringify(next), now],
    );
    return next;
  }

  async enable(options: Omit<RetentionConfigPatch, "enabled"> = {}): Promise<RetentionConfig> {
    return this.setConfig({ ...options, enabled: true });
  }

  async disable(): Promise<RetentionConfig> {
    return this.setConfig({ enabled: false });
  }

  async getLastRun(): Promise<RetentionSummary | null> {
    const row = await this.#storage.get<{ value: string }>(
      "SELECT value FROM desk_settings WHERE key = ?",
      [RETENTION_LAST_RUN_SETTING_KEY],
    );
    if (!row) return null;
    return parseStoredSummary(row.value);
  }

  async getStatus(): Promise<RetentionStatus> {
    const [config, last_run] = await Promise.all([this.getConfig(), this.getLastRun()]);
    return { config, last_run };
  }

  /** Computes an exact dry-run retention plan without modifying DB or writing files. */
  async plan(options: RetentionPlanOptions = {}): Promise<RetentionSummary> {
    const config = await this.getConfig();
    const versionDays =
      options.version_days !== undefined
        ? validateRetentionDays(options.version_days, "version_days")
        : config.version_days;
    const eventDays =
      options.event_days !== undefined
        ? validateRetentionDays(options.event_days, "event_days")
        : config.event_days;

    const now = this.#clock.now();
    const versionCutoff = computeCutoffIso(now, versionDays);
    const eventCutoff = computeCutoffIso(now, eventDays);

    const versionPlan = await computeVersionSquashPlan(this.#storage, versionCutoff);
    const eventsPlan = await computeEventsPlan(this.#storage, eventCutoff);

    let changesPruned = 0;
    for (const changeId of versionPlan.candidateOrphanChangeIds) {
      if (
        !versionPlan.remainingChangeIds.has(changeId) &&
        !versionPlan.protectedChangeIds.has(changeId)
      ) {
        changesPruned++;
      }
    }
    const blobsPruned = await estimateBlobsPruned(this.#storage, versionPlan);

    return {
      applied: false,
      ran_at: now,
      version_days: versionDays,
      event_days: eventDays,
      version_cutoff: versionCutoff,
      event_cutoff: eventCutoff,
      concepts_scanned: versionPlan.conceptsScanned,
      concepts_affected: versionPlan.conceptsAffected,
      revisions_scanned: versionPlan.revisionsScanned,
      revisions_protected: versionPlan.revisionsProtected,
      revisions_squashed: versionPlan.revisionsSquashed,
      revisions_reanchored: versionPlan.revisionsReanchored,
      changes_pruned: changesPruned,
      blobs_pruned: blobsPruned,
      events_scanned: eventsPlan.eventsScanned,
      events_archived: eventsPlan.eventsToArchive.length,
      events_skipped_active_webhooks: eventsPlan.eventsSkippedActiveWebhooks,
      webhook_deliveries_pruned: eventsPlan.webhookDeliveriesPruned,
      archive_path: null,
      archive_bytes: 0,
    };
  }

  /**
   * Executes retention. Defaults to dry-run (`apply: false`).
   * When `apply: true`, requires `config.enabled === true`, writes the JSONL events archive
   * BEFORE mutating the database, and then executes all DB changes in a single transaction.
   */
  async run(options: RetentionRunOptions = {}): Promise<RetentionSummary> {
    if (options.archive_dir !== undefined) {
      validateRetentionPath(options.archive_dir, "archive_dir");
    }
    if (options.archive_file !== undefined) {
      validateRetentionPath(options.archive_file, "archive_file");
    }

    if (!options.apply) {
      const planOptions: RetentionPlanOptions = {};
      if (options.version_days !== undefined) planOptions.version_days = options.version_days;
      if (options.event_days !== undefined) planOptions.event_days = options.event_days;
      return this.plan(planOptions);
    }

    const config = await this.getConfig();
    if (!config.enabled) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "History retention is disabled (off by default). Enable it first with 'loredesk retention enable'.",
      );
    }

    const versionDays =
      options.version_days !== undefined
        ? validateRetentionDays(options.version_days, "version_days")
        : config.version_days;
    const eventDays =
      options.event_days !== undefined
        ? validateRetentionDays(options.event_days, "event_days")
        : config.event_days;

    const archiveFile =
      options.archive_file !== undefined
        ? validateRetentionPath(options.archive_file, "archive_file")
        : null;
    const archiveDir =
      options.archive_dir !== undefined
        ? validateRetentionPath(options.archive_dir, "archive_dir")
        : config.archive_dir;

    const now = this.#clock.now();
    const versionCutoff = computeCutoffIso(now, versionDays);
    const eventCutoff = computeCutoffIso(now, eventDays);

    const eventsPlan = await computeEventsPlan(this.#storage, eventCutoff);

    let archivePath: string | null = null;
    let archiveBytes = 0;

    if (eventsPlan.eventsToArchive.length > 0) {
      const hasCustomWriter =
        options.archiveWriter !== undefined || this.#defaultArchiveWriter !== undefined;
      if (!hasCustomWriter && archiveFile === null && archiveDir === null) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Archive destination is required to archive old events. Pass --archive-dir, --archive-file, or configure archive_dir via 'loredesk retention enable --archive-dir <dir>'.",
        );
      }

      const writer = options.archiveWriter ?? this.#defaultArchiveWriter ?? writeEventsArchiveFile;
      const writeResult = await writer({
        events: eventsPlan.eventsToArchive.map(formatArchivedEvent),
        now,
        archiveDir,
        archiveFile,
      });
      archivePath = writeResult.path;
      archiveBytes = writeResult.bytes;
    }

    return this.#storage.transaction(async (tx) => {
      const versionPlan = await computeVersionSquashPlan(tx, versionCutoff);

      let reanchoredActual = 0;
      for (const cp of versionPlan.conceptPlans) {
        if (cp.squashedVersions.size === 0) continue;

        if (cp.reanchoredVersions.length > 0) {
          const bodies = await reconstructRevisionBodies(tx, cp.conceptId, cp.rows);
          for (const version of cp.reanchoredVersions) {
            const body = bodies.get(version);
            if (body === undefined) {
              throw new Error(
                `Failed to reconstruct body for retained revision ${cp.conceptId}@${version}`,
              );
            }
            const { hash, data } = hashAndCompressBody(body);
            await tx.run("INSERT INTO blobs (hash, data) VALUES (?, ?) ON CONFLICT DO NOTHING", [
              hash,
              data,
            ]);
            await tx.run(
              `UPDATE concept_revisions
               SET body_hash = ?, body_delta = NULL
               WHERE concept_id = ? AND version = ?`,
              [hash, cp.conceptId, version],
            );
            reanchoredActual++;
          }
        }

        const versionsToDelete = [...cp.squashedVersions];
        for (const chunk of chunkArray(versionsToDelete)) {
          const placeholders = chunk.map(() => "?").join(", ");
          await tx.run(
            `DELETE FROM concept_revisions
             WHERE concept_id = ? AND version IN (${placeholders})`,
            [cp.conceptId, ...chunk],
          );
        }
      }

      let changesPruned = 0;
      if (versionPlan.candidateOrphanChangeIds.size > 0) {
        const candidateIds = [...versionPlan.candidateOrphanChangeIds];
        for (const chunk of chunkArray(candidateIds)) {
          const placeholders = chunk.map(() => "?").join(", ");
          const res = await tx.run(
            `DELETE FROM changes
             WHERE id IN (${placeholders})
               AND NOT EXISTS (SELECT 1 FROM concept_revisions r WHERE r.change_id = changes.id)
               AND NOT EXISTS (SELECT 1 FROM tags t WHERE t.change_id = changes.id)
               AND NOT EXISTS (SELECT 1 FROM sleeps s WHERE s.change_id = changes.id)
               AND NOT EXISTS (SELECT 1 FROM change_meta m WHERE m.change_id = changes.id)
               AND NOT EXISTS (SELECT 1 FROM scratch_promotions sp WHERE sp.change_id = changes.id)
               AND NOT EXISTS (SELECT 1 FROM changes c2 WHERE c2.reverts = changes.id)`,
            chunk,
          );
          changesPruned += res.changes;
        }
      }

      let blobsPruned = 0;
      if (versionPlan.revisionsSquashed > 0) {
        const blobRes = await tx.run(
          `DELETE FROM blobs
           WHERE hash NOT IN (
             SELECT body_hash FROM concept_revisions WHERE body_hash IS NOT NULL
           )`,
        );
        blobsPruned = blobRes.changes;
      }

      let webhookDeliveriesPruned = 0;
      let eventsArchivedActual = 0;
      let eventsSkippedActiveWebhooks = eventsPlan.eventsSkippedActiveWebhooks;

      if (eventsPlan.eventsToArchive.length > 0) {
        const seqsToDelete = eventsPlan.eventsToArchive.map((e) => e.seq);
        for (const chunk of chunkArray(seqsToDelete)) {
          const placeholders = chunk.map(() => "?").join(", ");
          const delDeliveries = await tx.run(
            `DELETE FROM webhook_deliveries
             WHERE event_seq IN (${placeholders})
               AND status IN ('delivered', 'failed')`,
            chunk,
          );
          webhookDeliveriesPruned += delDeliveries.changes;

          const delEvents = await tx.run(
            `DELETE FROM events
             WHERE seq IN (${placeholders})
               AND NOT EXISTS (
                 SELECT 1 FROM webhook_deliveries wd WHERE wd.event_seq = events.seq
               )`,
            chunk,
          );
          eventsArchivedActual += delEvents.changes;

          if (delEvents.changes < chunk.length) {
            const activeCheck = await tx.get<{ c: number }>(
              `SELECT COUNT(DISTINCT event_seq) AS c FROM webhook_deliveries
               WHERE event_seq IN (${placeholders})
                 AND status IN ('pending', 'delivering')`,
              chunk,
            );
            eventsSkippedActiveWebhooks += activeCheck?.c ?? 0;
          }
        }
      }

      const summary: RetentionSummary = {
        applied: true,
        ran_at: now,
        version_days: versionDays,
        event_days: eventDays,
        version_cutoff: versionCutoff,
        event_cutoff: eventCutoff,
        concepts_scanned: versionPlan.conceptsScanned,
        concepts_affected: versionPlan.conceptsAffected,
        revisions_scanned: versionPlan.revisionsScanned,
        revisions_protected: versionPlan.revisionsProtected,
        revisions_squashed: versionPlan.revisionsSquashed,
        revisions_reanchored: reanchoredActual,
        changes_pruned: changesPruned,
        blobs_pruned: blobsPruned,
        events_scanned: eventsPlan.eventsScanned,
        events_archived: eventsArchivedActual,
        events_skipped_active_webhooks: eventsSkippedActiveWebhooks,
        webhook_deliveries_pruned: webhookDeliveriesPruned,
        archive_path: archivePath,
        archive_bytes: archiveBytes,
      };

      await tx.run(
        `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT ${onConflictTarget(tx.dialect, "key")} DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [RETENTION_LAST_RUN_SETTING_KEY, JSON.stringify(summary), now],
      );

      return summary;
    });
  }
}
