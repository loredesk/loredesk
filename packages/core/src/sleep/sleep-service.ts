import type { Clock } from "../clock.js";
import { ChangeService } from "../concepts/change-service.js";
import type { ConceptState } from "../concepts/types.js";
import { LoredeskError } from "../errors.js";
import { formatChangeId, parseActorId } from "../ids.js";
import type { Storage } from "../storage/types.js";
import {
  renderDreamJournalBody,
  rewriteMarkdownLinks,
  type SleepConflict,
  type SleepOp,
  type SleepRejectedOp,
  type StagedSleepOp,
  validateSleepOpForStaging,
} from "./ops.js";
import {
  computeDreamPacket,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_SLEEP_MAX_OPS,
  type DreamPacket,
  MAX_MAX_CANDIDATES,
  MIN_MAX_CANDIDATES,
} from "./packet.js";

export const DEFAULT_SLEEP_LEASE_SECONDS = 1800;
export const MIN_SLEEP_LEASE_SECONDS = 60;
export const MAX_SLEEP_LEASE_SECONDS = 86400;

/** Default human-edit protection mode (configurable via CLI flag in a later PR). */
export const DEFAULT_SLEEP_PROTECT = "human" as const;

export type SleepProtectMode = "human" | "none";
export type SleepState = "running" | "committed" | "aborted";

export interface SleepBeginInput {
  lease_seconds?: number;
  max_candidates?: number;
}

export interface SleepLimits {
  max_ops: number;
  protect: SleepProtectMode;
}

export interface SleepBeginResult {
  sleep_id: number;
  since_change: string;
  packet: DreamPacket;
  limits: SleepLimits;
}

export interface SleepApplyInput {
  sleep_id: number;
  ops: readonly SleepOp[];
}

export interface SleepApplyResult {
  staged: number;
  rejected: SleepRejectedOp[];
  ops_left: number;
  /** 0-based indexes of ops in this batch staged as drafts due to human-edit protection. */
  drafted?: number[];
}

export interface SleepEndInput {
  sleep_id: number;
  commit: boolean;
  summary: string;
}

export interface SleepEndResult {
  state: "committed" | "aborted";
  change_id?: string;
  report_id?: string;
  applied: number;
  conflicts: SleepConflict[];
}

export interface SleepServiceOptions {
  storage: Storage;
  clock: Clock;
  /** ChangeService used for all concept, metadata, and event writes. */
  changes?: ChangeService;
  /** Optional callback to flush buffered read stats before computing the dream packet. */
  flushReadStats?: () => Promise<void>;
  /** Maximum staged ops per sleep cycle (default DEFAULT_SLEEP_MAX_OPS = 200). */
  maxOps?: number;
  /** Human-edit protection mode (default "human"). */
  protect?: SleepProtectMode;
}

interface SleepRow {
  id: number;
  actor: string;
  state: SleepState;
  since_change: number;
  head_change: number;
  lease_until: string;
  ops: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateLeaseSeconds(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SLEEP_LEASE_SECONDS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_SLEEP_LEASE_SECONDS ||
    value > MAX_SLEEP_LEASE_SECONDS
  ) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `lease_seconds must be an integer between ${MIN_SLEEP_LEASE_SECONDS} and ${MAX_SLEEP_LEASE_SECONDS}`,
      { lease_seconds: value },
    );
  }
  return value;
}

function validateMaxCandidates(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CANDIDATES;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_MAX_CANDIDATES ||
    value > MAX_MAX_CANDIDATES
  ) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `max_candidates must be an integer between ${MIN_MAX_CANDIDATES} and ${MAX_MAX_CANDIDATES}`,
      { max_candidates: value },
    );
  }
  return value;
}

function validateSleepId(value: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new LoredeskError("INVALID_ID", `sleep_id must be a positive integer, got '${value}'`, {
      sleep_id: value,
    });
  }
  return value;
}

function parseStagedOps(raw: string): StagedSleepOp[] {
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? (parsed as StagedSleepOp[]) : [];
}

function sleepChangeMessage(sleepId: number, summary: string): string {
  const firstLine = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return `sleep #${sleepId}`;
  const clean = firstLine.replace(/^#+\s*/, "").trim();
  if (clean === "") return `sleep #${sleepId}`;
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

async function allocateReportId(
  tx: Storage,
  isoNow: string,
): Promise<{ id: string; title: string }> {
  const date = isoNow.slice(0, 10);
  const baseId = `sleep/${date}`;
  const exists = async (id: string): Promise<boolean> =>
    (await tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ?", [id])) !== undefined;

  if (!(await exists(baseId))) {
    return { id: baseId, title: `Dream Journal ${date}` };
  }
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = `${baseId}-${suffix}`;
    if (!(await exists(candidate))) {
      return { id: candidate, title: `Dream Journal ${date} (#${suffix})` };
    }
  }
  throw new LoredeskError("INVALID_ID", `Unable to allocate dream journal id for ${date}`);
}

async function assertSleeperRole(tx: Storage, actorId: string): Promise<void> {
  const roleRow = await tx.get<{ role: string }>(
    "SELECT role FROM actor_roles WHERE actor = ? AND role = 'sleeper'",
    [actorId],
  );
  if (!roleRow) {
    throw new LoredeskError("NOT_SLEEPER", `Actor '${actorId}' does not have the 'sleeper' role`, {
      actor: actorId,
    });
  }
}

async function loadOwnedSleep(tx: Storage, actorId: string, sleepId: number): Promise<SleepRow> {
  const row = await tx.get<SleepRow>(
    "SELECT id, actor, state, since_change, head_change, lease_until, ops FROM sleeps WHERE id = ?",
    [sleepId],
  );
  if (!row) {
    throw new LoredeskError("NOT_FOUND", `Sleep ${sleepId} does not exist`, { sleep_id: sleepId });
  }
  if (row.actor !== actorId) {
    throw new LoredeskError("FORBIDDEN", `Sleep ${sleepId} belongs to another actor`, {
      sleep_id: sleepId,
    });
  }
  if (row.state !== "running") {
    throw new LoredeskError(
      "SLEEP_NOT_RUNNING",
      `Sleep ${sleepId} is not running (state: ${row.state})`,
      { sleep_id: sleepId, state: row.state },
    );
  }
  return row;
}

/**
 * Coordinates sleep cycles: enforces the sleeper role, single-sleep concurrency with
 * lease expiry, deterministic dream packet computation, staged op validation, and
 * single-transaction atomic commit/abort with a dream journal.
 */
export class SleepService {
  readonly #changes: ChangeService;
  readonly #flushReadStats: (() => Promise<void>) | undefined;
  readonly #maxOps: number;
  readonly #protect: SleepProtectMode;

  constructor(options: SleepServiceOptions) {
    this.#changes =
      options.changes ?? new ChangeService({ storage: options.storage, clock: options.clock });
    this.#flushReadStats = options.flushReadStats;
    this.#maxOps = options.maxOps ?? DEFAULT_SLEEP_MAX_OPS;
    this.#protect = options.protect ?? DEFAULT_SLEEP_PROTECT;
  }

  /**
   * Begins a new sleep cycle in one transaction:
   * - Rejects actors without the `sleeper` role (`NOT_SLEEPER`).
   * - Lazily aborts any running sleep whose lease expired (`lease_until <= now`) and emits `sleep.aborted`.
   * - Rejects if another sleep is still running (`SLEEP_RUNNING`).
   * - Rejects if there are no non-sleep changes since the last committed sleep (`NOTHING_TO_DO`).
   * - Computes and persists the dream packet in `sleeps` without modifying `concept_stats`
   *   or opening a `changes` row.
   */
  async begin(actor: string, input: SleepBeginInput = {}): Promise<SleepBeginResult> {
    const ref = parseActorId(actor);
    const leaseSeconds = validateLeaseSeconds(input.lease_seconds);
    const maxCandidates = validateMaxCandidates(input.max_candidates);

    // Flush any buffered read counters before opening the sleep transaction so hot/stale/cold
    // reflect recent reads deterministically.
    await this.#flushReadStats?.();

    return this.#changes.transact(ref.id, "sleep", null, async (scope) => {
      const tx = scope.tx;
      await assertSleeperRole(tx, ref.id);

      const now = scope.now;
      const expiredRows = await tx.all<{ id: number }>(
        "SELECT id FROM sleeps WHERE state = 'running' AND lease_until <= ? ORDER BY id ASC",
        [now],
      );
      for (const expired of expiredRows) {
        await tx.run("UPDATE sleeps SET state = 'aborted', ended_at = ? WHERE id = ?", [
          now,
          expired.id,
        ]);
        await scope.event("sleep.aborted", null, {
          sleep_id: expired.id,
          reason: "lease_expired",
        });
      }

      const running = await tx.get<{ id: number; actor: string; lease_until: string }>(
        "SELECT id, actor, lease_until FROM sleeps WHERE state = 'running' ORDER BY id ASC LIMIT 1",
      );
      if (running) {
        throw new LoredeskError(
          "SLEEP_RUNNING",
          `Sleep ${running.id} is already running (actor ${running.actor}, lease until ${running.lease_until})`,
          { sleep_id: running.id, actor: running.actor, lease_until: running.lease_until },
        );
      }

      const lastCommitted = await tx.get<{ head_change: number }>(
        "SELECT head_change FROM sleeps WHERE state = 'committed' ORDER BY id DESC LIMIT 1",
      );
      const sinceChange = lastCommitted?.head_change ?? 0;

      const headRow = await tx.get<{ head: number | null }>("SELECT MAX(id) AS head FROM changes");
      const headChange = headRow?.head ?? 0;

      const workRow = await tx.get<{ id: number }>(
        "SELECT id FROM changes WHERE id > ? AND id <= ? AND kind <> 'sleep' LIMIT 1",
        [sinceChange, headChange],
      );
      if (!workRow) {
        throw new LoredeskError(
          "NOTHING_TO_DO",
          `No non-sleep changes since ${formatChangeId(sinceChange)}`,
          { since_change: formatChangeId(sinceChange), head_change: formatChangeId(headChange) },
        );
      }

      const packet = await computeDreamPacket({
        storage: tx,
        since_change: sinceChange,
        head_change: headChange,
        now,
        max_candidates: maxCandidates,
      });

      const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
      const inserted = await tx.run(
        `INSERT INTO sleeps (actor, state, since_change, head_change, lease_until, packet, ops, started_at)
         VALUES (?, 'running', ?, ?, ?, ?, '[]', ?)`,
        [ref.id, sinceChange, headChange, leaseUntil, JSON.stringify(packet), now],
      );

      return {
        sleep_id: inserted.lastInsertRowid,
        since_change: formatChangeId(sinceChange),
        packet,
        limits: {
          max_ops: this.#maxOps,
          protect: this.#protect,
        },
      };
    });
  }

  /**
   * Validates and stages operations in `sleeps.ops`. Nothing becomes visible in
   * concepts, links, stats, or sections until `sleep_end(commit: true)`.
   */
  async apply(actor: string, input: SleepApplyInput): Promise<SleepApplyResult> {
    const ref = parseActorId(actor);
    const sleepId = validateSleepId(input.sleep_id);
    if (!Array.isArray(input.ops)) {
      throw new LoredeskError("INVALID_ARGUMENT", "ops must be an array");
    }

    type ApplyOutcome =
      { expired: true; leaseUntil: string } | { expired: false; result: SleepApplyResult };

    const outcome = await this.#changes.transact<ApplyOutcome>(
      ref.id,
      "sleep",
      null,
      async (scope) => {
        const tx = scope.tx;
        await assertSleeperRole(tx, ref.id);
        const sleepRow = await loadOwnedSleep(tx, ref.id, sleepId);

        if (sleepRow.lease_until <= scope.now) {
          await tx.run("UPDATE sleeps SET state = 'aborted', ended_at = ? WHERE id = ?", [
            scope.now,
            sleepId,
          ]);
          await scope.event("sleep.aborted", null, {
            sleep_id: sleepId,
            reason: "lease_expired",
          });
          return { expired: true, leaseUntil: sleepRow.lease_until };
        }

        const existingStaged = parseStagedOps(sleepRow.ops);
        const newlyStaged: StagedSleepOp[] = [];
        const rejected: SleepRejectedOp[] = [];
        const drafted: number[] = [];

        for (let i = 0; i < input.ops.length; i++) {
          if (existingStaged.length + newlyStaged.length >= this.#maxOps) {
            rejected.push({
              index: i,
              code: "OP_LIMIT",
              message: `Sleep op limit (${this.#maxOps}) reached`,
            });
            continue;
          }

          const op = input.ops[i];
          if (op === undefined) {
            rejected.push({
              index: i,
              code: "INVALID_INPUT",
              message: "Operation is undefined",
            });
            continue;
          }

          const check = await validateSleepOpForStaging(tx, op, this.#protect);
          if (!check.ok) {
            rejected.push({
              index: i,
              code: check.code,
              message: check.message,
            });
            continue;
          }

          newlyStaged.push(check.staged);
          if (check.staged.drafted) {
            drafted.push(i);
          }
        }

        const totalStaged = existingStaged.length + newlyStaged.length;
        if (newlyStaged.length > 0) {
          const combined = [...existingStaged, ...newlyStaged];
          await tx.run("UPDATE sleeps SET ops = ? WHERE id = ?", [
            JSON.stringify(combined),
            sleepId,
          ]);
        }

        const result: SleepApplyResult = {
          staged: newlyStaged.length,
          rejected,
          ops_left: Math.max(0, this.#maxOps - totalStaged),
        };
        if (drafted.length > 0) {
          result.drafted = drafted;
        }
        return { expired: false, result };
      },
    );

    if (outcome.expired) {
      throw new LoredeskError(
        "SLEEP_NOT_RUNNING",
        `Sleep ${sleepId} lease expired at ${outcome.leaseUntil} and was aborted`,
        { sleep_id: sleepId, lease_until: outcome.leaseUntil },
      );
    }

    return outcome.result;
  }

  /**
   * Ends a running sleep cycle:
   * - `commit: false`: marks the sleep `aborted`, emits `sleep.aborted`, leaves desk unchanged.
   * - `commit: true`: commits all non-conflicting staged ops plus the `sleep/<YYYY-MM-DD>`
   *   draft dream journal in ONE `ChangeService` transaction (`kind = 'sleep'`), resets
   *   `concept_stats.reads_since_sleep` to 0, and emits `sleep.committed`.
   */
  async end(actor: string, input: SleepEndInput): Promise<SleepEndResult> {
    const ref = parseActorId(actor);
    const sleepId = validateSleepId(input.sleep_id);
    if (typeof input.commit !== "boolean") {
      throw new LoredeskError("INVALID_ARGUMENT", "commit must be a boolean");
    }
    if (typeof input.summary !== "string") {
      throw new LoredeskError("INVALID_ARGUMENT", "summary must be a string");
    }

    type EndOutcome =
      { expired: true; leaseUntil: string } | { expired: false; result: SleepEndResult };

    const message = input.commit ? sleepChangeMessage(sleepId, input.summary) : null;

    const outcome = await this.#changes.transact<EndOutcome>(
      ref.id,
      "sleep",
      message,
      async (scope) => {
        const tx = scope.tx;
        await assertSleeperRole(tx, ref.id);
        const sleepRow = await loadOwnedSleep(tx, ref.id, sleepId);

        if (sleepRow.lease_until <= scope.now) {
          await tx.run("UPDATE sleeps SET state = 'aborted', ended_at = ? WHERE id = ?", [
            scope.now,
            sleepId,
          ]);
          await scope.event("sleep.aborted", null, {
            sleep_id: sleepId,
            reason: "lease_expired",
          });
          return { expired: true, leaseUntil: sleepRow.lease_until };
        }

        if (!input.commit) {
          await tx.run("UPDATE sleeps SET state = 'aborted', ended_at = ? WHERE id = ?", [
            scope.now,
            sleepId,
          ]);
          const abortPayload: Record<string, unknown> = {
            sleep_id: sleepId,
            reason: "aborted",
          };
          if (input.summary.trim() !== "") {
            abortPayload.summary = input.summary.trim();
          }
          await scope.event("sleep.aborted", null, abortPayload);
          return {
            expired: false,
            result: {
              state: "aborted",
              applied: 0,
              conflicts: [],
            },
          };
        }

        const stagedOps = parseStagedOps(sleepRow.ops);

        // Snapshot current concept versions before applying any staged op so intra-sleep
        // mutations on the same concept do not falsely conflict with later ops in this batch,
        // while external writes since staging are detected as VERSION_CONFLICT.
        const referencedIds = new Set<string>();
        for (const item of stagedOps) {
          for (const id of Object.keys(item.expected_versions)) {
            referencedIds.add(id);
          }
        }
        const preCommitVersions = new Map<string, number | null>();
        for (const id of referencedIds) {
          const row = await tx.get<{ version: number }>(
            "SELECT version FROM concepts WHERE id = ?",
            [id],
          );
          preCommitVersions.set(id, row?.version ?? null);
        }

        const applied: StagedSleepOp[] = [];
        const draftedApplied: StagedSleepOp[] = [];
        const conflicts: SleepConflict[] = [];
        const journalConflicts: { op_index: number; id: string; staged: StagedSleepOp }[] = [];

        const recordConflict = (opIndex: number, id: string, staged: StagedSleepOp): void => {
          conflicts.push({ op_index: opIndex, id });
          journalConflicts.push({ op_index: opIndex, id, staged });
        };

        for (let i = 0; i < stagedOps.length; i++) {
          const staged = stagedOps[i];
          if (!staged) continue;

          // Check staging-time target versions against pre-commit state.
          let conflictedId: string | undefined;
          for (const [targetId, expectedVer] of Object.entries(staged.expected_versions)) {
            if (preCommitVersions.get(targetId) !== expectedVer) {
              conflictedId = targetId;
              break;
            }
          }
          if (conflictedId !== undefined) {
            recordConflict(i, conflictedId, staged);
            continue;
          }

          const { op } = staged;
          switch (op.op) {
            case "rewrite": {
              const current = await scope.load(op.id);
              if (!current || current.row.status === "archived") {
                recordConflict(i, op.id, staged);
                continue;
              }
              const next: ConceptState = {
                ...current.state,
                tags: op.tags !== undefined ? [...op.tags] : [...current.state.tags],
                extra: { ...current.state.extra },
                body: op.body !== undefined ? op.body : current.state.body,
                status: staged.drafted ? "draft" : current.state.status,
              };
              if (op.title !== undefined) next.title = op.title;
              if (op.description !== undefined) next.description = op.description;
              await scope.put(op.id, next);
              applied.push(staged);
              if (staged.drafted) draftedApplied.push(staged);
              break;
            }

            case "merge": {
              const fromCur = await scope.load(op.from);
              if (!fromCur || fromCur.row.status === "archived") {
                recordConflict(i, op.from, staged);
                continue;
              }
              const intoCur = await scope.load(op.into);
              if (!intoCur || intoCur.row.status === "archived") {
                recordConflict(i, op.into, staged);
                continue;
              }

              // 1. Update target concept B with the merged body (draft if human-protected).
              const nextInto: ConceptState = {
                ...intoCur.state,
                tags: [...intoCur.state.tags],
                extra: { ...intoCur.state.extra },
                body: op.body,
                status: staged.drafted ? "draft" : intoCur.state.status,
              };
              await scope.put(op.into, nextInto);

              // 2. Rewrite inbound Markdown links pointing to A in all other concepts to point to B.
              const inboundRows = await tx.all<{ src: string }>(
                "SELECT DISTINCT src FROM links WHERE dst = ? AND src <> ? AND src <> ? ORDER BY src ASC",
                [op.from, op.from, op.into],
              );
              for (const inbound of inboundRows) {
                const srcCur = await scope.load(inbound.src);
                if (!srcCur) continue;
                const rewritten = rewriteMarkdownLinks(
                  srcCur.state.body,
                  inbound.src,
                  op.from,
                  op.into,
                );
                if (rewritten !== srcCur.state.body) {
                  await scope.put(inbound.src, {
                    ...srcCur.state,
                    tags: [...srcCur.state.tags],
                    extra: { ...srcCur.state.extra },
                    body: rewritten,
                  });
                }
              }

              // 3. Archive source concept A with `loredesk.merged_into` (never delete).
              const prevLoredesk = isPlainObject(fromCur.state.extra.loredesk)
                ? fromCur.state.extra.loredesk
                : {};
              const archivedFrom: ConceptState = {
                ...fromCur.state,
                tags: [...fromCur.state.tags],
                extra: {
                  ...fromCur.state.extra,
                  loredesk: {
                    ...prevLoredesk,
                    merged_into: op.into,
                  },
                },
                status: "archived",
              };
              await scope.put(op.from, archivedFrom);

              applied.push(staged);
              if (staged.drafted) draftedApplied.push(staged);
              break;
            }

            case "link": {
              const updated = await scope.setLinkMetadata(
                op.src,
                op.dst,
                op.weight,
                op.kind ?? null,
              );
              if (!updated) {
                recordConflict(i, op.src, staged);
                continue;
              }
              applied.push(staged);
              break;
            }

            case "salience": {
              const updated = await scope.setSalience(op.id, op.value);
              if (!updated) {
                recordConflict(i, op.id, staged);
                continue;
              }
              applied.push(staged);
              break;
            }

            case "archive": {
              const current = await scope.load(op.id);
              if (!current || current.row.status === "archived") {
                recordConflict(i, op.id, staged);
                continue;
              }
              await scope.put(op.id, {
                ...current.state,
                tags: [...current.state.tags],
                extra: { ...current.state.extra },
                status: "archived",
              });
              applied.push(staged);
              break;
            }

            case "retag": {
              const current = await scope.load(op.id);
              if (!current || current.row.status === "archived") {
                recordConflict(i, op.id, staged);
                continue;
              }
              await scope.put(op.id, {
                ...current.state,
                tags: [...op.tags],
                extra: { ...current.state.extra },
                status: staged.drafted ? "draft" : current.state.status,
              });
              applied.push(staged);
              if (staged.drafted) draftedApplied.push(staged);
              break;
            }

            case "describe_section": {
              await scope.setSectionDescription(op.path, op.description);
              applied.push(staged);
              break;
            }
          }
        }

        // Always write the dream journal as a draft concept in the same sleep change
        // (even if all ops conflicted), keeping it hidden from anonymous public-read until published.
        const report = await allocateReportId(tx, scope.now);
        const journalBody = renderDreamJournalBody({
          summary: input.summary,
          applied,
          drafted: draftedApplied,
          conflicts: journalConflicts,
        });
        await scope.put(report.id, {
          type: "SleepReport",
          title: report.title,
          tags: ["sleep"],
          extra: {},
          status: "draft",
          body: journalBody,
        });

        const changeNum = scope.changeId();
        if (changeNum === undefined) {
          throw new Error("Sleep commit did not open a change");
        }
        const formattedChangeId = formatChangeId(changeNum);

        await tx.run("UPDATE concept_stats SET reads_since_sleep = 0");
        await tx.run(
          "UPDATE sleeps SET state = 'committed', change_id = ?, report_id = ?, ended_at = ? WHERE id = ?",
          [changeNum, report.id, scope.now, sleepId],
        );
        await scope.event("sleep.committed", report.id, {
          sleep_id: sleepId,
          change: formattedChangeId,
          report_id: report.id,
          applied: applied.length,
          conflicts: conflicts.length,
        });

        return {
          expired: false,
          result: {
            state: "committed",
            change_id: formattedChangeId,
            report_id: report.id,
            applied: applied.length,
            conflicts,
          },
        };
      },
    );

    if (outcome.expired) {
      throw new LoredeskError(
        "SLEEP_NOT_RUNNING",
        `Sleep ${sleepId} lease expired at ${outcome.leaseUntil} and was aborted`,
        { sleep_id: sleepId, lease_until: outcome.leaseUntil },
      );
    }

    return outcome.result;
  }
}
