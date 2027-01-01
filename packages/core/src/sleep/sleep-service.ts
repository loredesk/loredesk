import {
  type AclView,
  canReadSectionPath,
  canWriteSectionPath,
  effectiveLiveConceptAccess,
  hasReadRestrictions,
  hasWriteRestrictions,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import {
  type AgentWriteMode,
  type ChangeScope,
  ChangeService,
} from "../concepts/change-service.js";
import type { ConceptState } from "../concepts/types.js";
import { LoredeskError } from "../errors.js";
import { formatChangeId, parseActorId } from "../ids.js";
import { DEFAULT_CONCEPT_TYPE } from "../okf/types.js";
import {
  type PersistedSleepConfig,
  SLEEP_SETTING_ANCHOR_AT,
  SLEEP_SETTING_CONFIG,
  SLEEP_SETTING_DUE_PENDING,
  type SleepDuePendingState,
  validateSleepMaxOps,
  validateSleepProtect,
} from "../scheduler/config.js";
import {
  decodeScratchRef,
  formatScratchValueText,
  getAgentScratchEntryForSleep,
  hashScratchValue,
  scratchNoteKey,
} from "../scratch/scratch-service.js";
import { stringPosition } from "../storage/dialect.js";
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
  loadLiveScratchPromotions,
  loadScratchCandidates,
  MAX_MAX_CANDIDATES,
  MIN_MAX_CANDIDATES,
  SCRATCH_CANDIDATE_LIMIT,
  type ScratchCandidate,
} from "./packet.js";
import {
  type ApproveProposalInput,
  type ApproveProposalResult,
  type ApproveSafeProposalsInput,
  type ApproveSafeProposalsResult,
  approveSafeSleepProposals,
  approveSleepProposal,
  getOrientSleepBrief,
  getSleepBrief,
  type ListProposalsOptions,
  listSleepProposals,
  type OrientSleepBrief,
  type RejectProposalInput,
  type RejectProposalResult,
  type RevertProposalInput,
  type RevertProposalResult,
  rejectSleepProposal,
  revertSleepProposal,
  type SleepBriefOptions,
  type SleepBriefResult,
  type SleepReviewProposal,
} from "./review.js";

export const DEFAULT_SLEEP_LEASE_SECONDS = 1800;
export const MIN_SLEEP_LEASE_SECONDS = 60;
export const MAX_SLEEP_LEASE_SECONDS = 86400;

/** Default human-edit protection mode (configurable via --sleep-protect). */
export const DEFAULT_SLEEP_PROTECT = "human" as const;
/** Default opt-in scratchpad promotion mode (off by default for privacy). */
export const DEFAULT_SLEEP_READS_SCRATCH = false;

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
  reads_scratch: boolean;
}

export interface SleepApplyInput {
  sleep_id: number;
  ops: readonly SleepOp[];
}

export interface SleepApplyResult {
  staged: number;
  rejected: SleepRejectedOp[];
  ops_left: number;
  /** 0-based indexes of ops in this batch staged as drafts due to human-edit protection or draft-only mode. */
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

export interface SleepRunSummary {
  id: number;
  state: SleepState;
  actor: string;
  started_at: string;
  ended_at?: string;
  lease_until: string;
  ops_count: number;
  since_change: string;
  head_change: string;
  change_id?: string;
  report_id?: string;
  limits: SleepLimits;
  reads_scratch: boolean;
}

export interface SleepStatus {
  running: SleepRunSummary | null;
  recent_sleeps: SleepRunSummary[];
  changes_since_last_sleep: number;
  last_committed_at: string | null;
  due_pending: { emitted_at: string; reason: "every" | "after" } | null;
  triggers: {
    persisted: boolean;
    every: string | null;
    after: number | null;
    max_ops: number;
    protect: SleepProtectMode;
    reads_scratch: boolean;
    updated_at: string | null;
  };
  next_due: {
    due_now: boolean;
    at: string | null;
    changes_remaining: number | null;
  };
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
  /** Opt-in: allow sleep to read agent/task scratchpads for draft promotion (default false). */
  readsScratch?: boolean;
  /** Desk write policy ("draft" makes sleep commit changes to published concepts as drafts). */
  agentWrites?: AgentWriteMode;
  /**
   * Optional hook invoked inside the commit transaction immediately after each
   * staged op is applied (used by atomicity/rollback tests to inject mid-commit faults).
   */
  onOpApplied?: (index: number, op: SleepOp) => void | Promise<void>;
}

interface SleepRow {
  id: number;
  actor: string;
  state: SleepState;
  since_change: number;
  head_change: number;
  lease_until: string;
  ops: string;
  max_ops: number;
  protect: SleepProtectMode;
  reads_scratch: number;
}

interface OwnedSleepRow extends SleepRow {
  packet: string;
}

interface SleepStatusRow extends SleepRow {
  change_id: number | null;
  report_id: string | null;
  started_at: string;
  ended_at: string | null;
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

function parseStoredDraftOnly(rawPacket: string, fallback: AgentWriteMode): boolean {
  try {
    const parsed = JSON.parse(rawPacket) as unknown;
    if (isPlainObject(parsed) && typeof parsed._draft_only === "boolean") {
      return parsed._draft_only;
    }
  } catch {
    // Fall back to current desk setting if stored packet JSON is malformed.
  }
  return fallback === "draft";
}

async function isDraftedByDraftOnly(tx: Storage, op: SleepOp): Promise<boolean> {
  let targetIds: string[];
  switch (op.op) {
    case "rewrite":
    case "retag":
    case "archive":
      targetIds = [op.id];
      break;
    case "merge":
      targetIds = [op.from, op.into];
      break;
    default:
      return false;
  }
  for (const id of targetIds) {
    const row = await tx.get<{ status: string }>("SELECT status FROM concepts WHERE id = ?", [id]);
    if (row?.status === "published") return true;
  }
  return false;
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
  // Treat an id as used if any historical revision exists (history is never deleted),
  // so reverting a sleep never causes the next same-day sleep to reuse its journal id.
  const exists = async (id: string): Promise<boolean> =>
    (await tx.get<{ x: number }>(
      "SELECT 1 AS x FROM concept_revisions WHERE concept_id = ? LIMIT 1",
      [id],
    )) !== undefined ||
    (await tx.get<{ x: number }>("SELECT 1 AS x FROM concepts WHERE id = ? LIMIT 1", [id])) !==
      undefined;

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

async function sleepOpConflictUnderAcl(
  tx: Storage,
  acl: AclView,
  staged: StagedSleepOp,
): Promise<string | undefined> {
  const { op } = staged;
  switch (op.op) {
    case "rewrite":
    case "salience":
    case "archive":
    case "retag":
      return (await effectiveLiveConceptAccess(tx, acl, op.id)) === "write" ? undefined : op.id;
    case "merge":
      if ((await effectiveLiveConceptAccess(tx, acl, op.from)) !== "write") return op.from;
      if ((await effectiveLiveConceptAccess(tx, acl, op.into)) !== "write") return op.into;
      return undefined;
    case "link":
      if ((await effectiveLiveConceptAccess(tx, acl, op.src)) !== "write") return op.src;
      if ((await effectiveLiveConceptAccess(tx, acl, op.dst)) === "none") return op.dst;
      return undefined;
    case "describe_section":
      return canReadSectionPath(acl, op.path) && canWriteSectionPath(acl, op.path)
        ? undefined
        : op.path;
    case "promote": {
      if (acl.accessFor(op.id) !== "write") return op.id;
      const meta = staged.promote ?? decodeScratchRef(op.scratch_ref);
      if (meta?.scope === "task" && meta.task_id !== "") {
        if ((await effectiveLiveConceptAccess(tx, acl, meta.task_id)) === "none") return op.id;
      }
      return undefined;
    }
    case "propose": {
      if (!canWriteSectionPath(acl, op.id) || acl.accessFor(op.id) !== "write") return op.id;
      for (const target of op.targets) {
        if (
          !canReadSectionPath(acl, target) ||
          (await effectiveLiveConceptAccess(tx, acl, target)) === "none"
        ) {
          return target;
        }
      }
      return undefined;
    }
  }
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

async function loadOwnedSleep(
  tx: Storage,
  actorId: string,
  sleepId: number,
): Promise<OwnedSleepRow> {
  const row = await tx.get<OwnedSleepRow>(
    "SELECT id, actor, state, since_change, head_change, lease_until, packet, ops, max_ops, protect, reads_scratch FROM sleeps WHERE id = ?",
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
 * Marks any running sleeps whose lease has expired (`lease_until <= scope.now`)
 * as `aborted` (`ended_at = scope.now`) and emits `sleep.aborted` inside the
 * caller's `ChangeService` transaction. Shared by `SleepService.begin` (lazy
 * expiry) and `Scheduler.tick` (active cleanup).
 */
export async function expireExpiredSleepsInScope(scope: ChangeScope): Promise<number[]> {
  const expiredRows = await scope.tx.all<{ id: number }>(
    "SELECT id FROM sleeps WHERE state = 'running' AND lease_until <= ? ORDER BY id ASC",
    [scope.now],
  );
  const abortedIds: number[] = [];
  for (const expired of expiredRows) {
    await scope.tx.run("UPDATE sleeps SET state = 'aborted', ended_at = ? WHERE id = ?", [
      scope.now,
      expired.id,
    ]);
    await scope.event("sleep.aborted", null, {
      sleep_id: expired.id,
      reason: "lease_expired",
    });
    abortedIds.push(expired.id);
  }
  return abortedIds;
}

function toSleepRunSummary(row: SleepStatusRow): SleepRunSummary {
  const summary: SleepRunSummary = {
    id: row.id,
    state: row.state,
    actor: row.actor,
    started_at: row.started_at,
    lease_until: row.lease_until,
    ops_count: parseStagedOps(row.ops).length,
    since_change: formatChangeId(row.since_change),
    head_change: formatChangeId(row.head_change),
    limits: {
      max_ops: row.max_ops,
      protect: row.protect,
    },
    reads_scratch: row.reads_scratch === 1,
  };
  if (row.ended_at !== null) summary.ended_at = row.ended_at;
  if (row.change_id !== null) summary.change_id = formatChangeId(row.change_id);
  if (row.report_id !== null) summary.report_id = row.report_id;
  return summary;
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
  readonly #readsScratch: boolean;
  readonly #agentWrites: AgentWriteMode;
  readonly #onOpApplied: ((index: number, op: SleepOp) => void | Promise<void>) | undefined;

  constructor(options: SleepServiceOptions) {
    this.#changes =
      options.changes ?? new ChangeService({ storage: options.storage, clock: options.clock });
    this.#flushReadStats = options.flushReadStats;
    this.#maxOps =
      options.maxOps !== undefined ? validateSleepMaxOps(options.maxOps) : DEFAULT_SLEEP_MAX_OPS;
    this.#protect =
      options.protect !== undefined ? validateSleepProtect(options.protect) : DEFAULT_SLEEP_PROTECT;
    this.#readsScratch = options.readsScratch ?? DEFAULT_SLEEP_READS_SCRATCH;
    this.#agentWrites = options.agentWrites ?? "published";
    this.#onOpApplied = options.onOpApplied;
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
  async begin(
    actor: string,
    input: SleepBeginInput = {},
    options: { acl?: AclView | null } = {},
  ): Promise<SleepBeginResult> {
    const ref = parseActorId(actor);
    const leaseSeconds = validateLeaseSeconds(input.lease_seconds);
    const maxCandidates = validateMaxCandidates(input.max_candidates);
    const readAcl = hasReadRestrictions(options.acl) ? options.acl : null;

    // Flush any buffered read counters before opening the sleep transaction so hot/stale/cold
    // reflect recent reads deterministically (covering directly constructed SleepService instances).
    await this.#flushReadStats?.();
    await this.#changes.flushAllReadStats();

    return this.#changes.transact(ref.id, "sleep", null, async (scope) => {
      const tx = scope.tx;
      await assertSleeperRole(tx, ref.id);
      if (hasWriteRestrictions(options.acl)) {
        throw new LoredeskError(
          "FORBIDDEN",
          `Sleeper '${ref.id}' has restrictive ('none'/'read') ACL rules, which are incompatible with the 'sleeper' role. On the desk host, remove the restrictive rules with 'loredesk acl unset ${ref.id} <prefix>' or revoke the role with 'loredesk actor role revoke ${ref.id} sleeper'.`,
          { actor: ref.id },
        );
      }

      const now = scope.now;
      await expireExpiredSleepsInScope(scope);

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

      // Keep work detection aligned with desk-wide `sleep.due` triggers; all packet sections
      // below are filtered by the sleeper's ACL (D5).
      const workRow = await tx.get<{ id: number }>(
        "SELECT id FROM changes WHERE id > ? AND id <= ? AND kind <> 'sleep' LIMIT 1",
        [sinceChange, headChange],
      );
      let scratchCandidates: ScratchCandidate[] | undefined;
      if (this.#readsScratch) {
        scratchCandidates = await loadScratchCandidates(
          tx,
          now,
          Math.min(maxCandidates, SCRATCH_CANDIDATE_LIMIT),
          readAcl,
        );
      }
      if (!workRow && (!scratchCandidates || scratchCandidates.length === 0)) {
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
        reads_scratch: this.#readsScratch,
        ...(scratchCandidates !== undefined
          ? { precomputed_scratch_candidates: scratchCandidates }
          : {}),
        ...(readAcl !== null ? { acl: readAcl } : {}),
      });

      const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
      const storedPacket = { ...packet, _draft_only: this.#agentWrites === "draft" };
      const inserted = await tx.get<{ id: number; reads_scratch: number }>(
        `INSERT INTO sleeps (
           actor, state, since_change, head_change, lease_until, packet, ops,
           max_ops, protect, reads_scratch, started_at
         )
         VALUES (?, 'running', ?, ?, ?, ?, '[]', ?, ?, ?, ?)
         RETURNING id, reads_scratch`,
        [
          ref.id,
          sinceChange,
          headChange,
          leaseUntil,
          JSON.stringify(storedPacket),
          this.#maxOps,
          this.#protect,
          this.#readsScratch ? 1 : 0,
          now,
        ],
      );
      if (!inserted) {
        throw new Error("Failed to insert sleep row");
      }
      // Consumes any pending `sleep.due` marker so a later cycle can notify again.
      await tx.run("DELETE FROM desk_settings WHERE key = ?", [SLEEP_SETTING_DUE_PENDING]);

      return {
        sleep_id: inserted.id,
        since_change: formatChangeId(sinceChange),
        packet,
        limits: {
          max_ops: this.#maxOps,
          protect: this.#protect,
        },
        reads_scratch: inserted.reads_scratch === 1,
      };
    });
  }

  /**
   * Validates and stages operations in `sleeps.ops`. Nothing becomes visible in
   * concepts, links, stats, or sections until `sleep_end(commit: true)`.
   */
  async apply(
    actor: string,
    input: SleepApplyInput,
    options: { acl?: AclView | null } = {},
  ): Promise<SleepApplyResult> {
    const ref = parseActorId(actor);
    const sleepId = validateSleepId(input.sleep_id);
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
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
        const sleepMaxOps = sleepRow.max_ops;
        const sleepProtect = sleepRow.protect;
        const sleepReadsScratch = sleepRow.reads_scratch === 1;
        const draftOnly = parseStoredDraftOnly(sleepRow.packet, this.#agentWrites);
        const stagedPromoteIds = new Set<string>();
        const stagedProposeIds = new Set<string>();
        const stagedPromoteNotes = new Set<string>();
        for (const item of existingStaged) {
          if (item.op.op === "promote") {
            stagedPromoteIds.add(item.op.id);
            const meta = item.promote ?? decodeScratchRef(item.op.scratch_ref);
            if (meta) stagedPromoteNotes.add(scratchNoteKey(meta));
          } else if (item.op.op === "propose") {
            stagedProposeIds.add(item.op.id);
          }
        }
        const livePromotedNotes =
          sleepReadsScratch && input.ops.some((op) => op?.op === "promote")
            ? await loadLiveScratchPromotions(tx)
            : undefined;
        const newlyStaged: StagedSleepOp[] = [];
        const rejected: SleepRejectedOp[] = [];
        const drafted: number[] = [];

        for (let i = 0; i < input.ops.length; i++) {
          if (existingStaged.length + newlyStaged.length >= sleepMaxOps) {
            rejected.push({
              index: i,
              code: "OP_LIMIT",
              message: `Sleep op limit (${sleepMaxOps}) reached`,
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

          const check = await validateSleepOpForStaging(tx, op, sleepProtect, {
            readsScratch: sleepReadsScratch,
            now: scope.now,
            stagedPromoteIds,
            stagedProposeIds,
            stagedPromoteNotes,
            ...(livePromotedNotes !== undefined ? { livePromotedNotes } : {}),
            ...(writeAcl !== null ? { acl: writeAcl } : {}),
          });
          if (!check.ok) {
            rejected.push({
              index: i,
              code: check.code,
              message: check.message,
            });
            continue;
          }

          const staged =
            draftOnly && !check.staged.drafted && (await isDraftedByDraftOnly(tx, check.staged.op))
              ? { ...check.staged, drafted: true }
              : check.staged;

          newlyStaged.push(staged);
          if (staged.op.op === "promote") {
            stagedPromoteIds.add(staged.op.id);
            if (staged.promote) {
              stagedPromoteNotes.add(scratchNoteKey(staged.promote));
            }
          } else if (staged.op.op === "propose") {
            stagedProposeIds.add(staged.op.id);
          }
          if (staged.drafted) {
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
          ops_left: Math.max(0, sleepMaxOps - totalStaged),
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
  async end(
    actor: string,
    input: SleepEndInput,
    options: { acl?: AclView | null } = {},
  ): Promise<SleepEndResult> {
    const ref = parseActorId(actor);
    const sleepId = validateSleepId(input.sleep_id);
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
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
        const draftOnly = parseStoredDraftOnly(sleepRow.packet, this.#agentWrites);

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
        const promotedApplied: StagedSleepOp[] = [];
        const proposalsApplied: StagedSleepOp[] = [];
        // Tracks scratch notes with live promotions (from prior sleeps and earlier ops in this sleep)
        // so re-promoting an already-live note is skipped as a conflict at commit time.
        const livePromotedNotes =
          sleepRow.reads_scratch === 1 && stagedOps.some((item) => item.op.op === "promote")
            ? await loadLiveScratchPromotions(tx)
            : new Set<string>();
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
          if (writeAcl !== null) {
            const aclConflictId = await sleepOpConflictUnderAcl(tx, writeAcl, staged);
            if (aclConflictId !== undefined) {
              recordConflict(i, aclConflictId, staged);
              continue;
            }
          }

          const { op } = staged;
          switch (op.op) {
            case "rewrite": {
              const current = await scope.load(op.id);
              if (!current || current.row.status === "archived") {
                recordConflict(i, op.id, staged);
                continue;
              }
              const drafted = staged.drafted || (draftOnly && current.row.status === "published");
              const next: ConceptState = {
                ...current.state,
                tags: op.tags !== undefined ? [...op.tags] : [...current.state.tags],
                extra: { ...current.state.extra },
                body: op.body !== undefined ? op.body : current.state.body,
                status: drafted ? "draft" : current.state.status,
              };
              if (op.title !== undefined) next.title = op.title;
              if (op.description !== undefined) next.description = op.description;
              await scope.put(op.id, next);
              const item = drafted && !staged.drafted ? { ...staged, drafted: true } : staged;
              applied.push(item);
              if (drafted) draftedApplied.push(item);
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

              // 1. Update target concept B with the merged body (draft if human-protected or draft-only).
              const draftInto = staged.drafted || (draftOnly && intoCur.row.status === "published");
              const nextInto: ConceptState = {
                ...intoCur.state,
                tags: [...intoCur.state.tags],
                extra: { ...intoCur.state.extra },
                body: op.body,
                status: draftInto ? "draft" : intoCur.state.status,
              };
              await scope.put(op.into, nextInto);

              // 2. Rewrite inbound Markdown links and wikilinks pointing to A in all other
              //    non-draft, non-archived concepts to point to B.
              let mergeDrafted = draftInto;
              const inboundLinkRows = await tx.all<{ src: string }>(
                "SELECT DISTINCT src FROM links WHERE dst = ? AND src <> ? AND src <> ? ORDER BY src ASC",
                [op.from, op.from, op.into],
              );
              const inboundWikiRows = await tx.all<{ src: string }>(
                `SELECT id AS src FROM concepts
                 WHERE id <> ? AND id <> ? AND status <> 'draft' AND status <> 'archived'
                   AND ${stringPosition(tx.dialect, "body", "'[['")} > 0
                 ORDER BY id ASC`,
                [op.from, op.into],
              );
              const inboundIds = [
                ...new Set([
                  ...inboundLinkRows.map((r) => r.src),
                  ...inboundWikiRows.map((r) => r.src),
                ]),
              ].sort();
              for (const inboundId of inboundIds) {
                const srcCur = await scope.load(inboundId);
                if (!srcCur || srcCur.row.status === "draft" || srcCur.row.status === "archived") {
                  continue;
                }
                // Mechanical inbound link rewrites are performed by the host across all
                // non-draft, non-archived concepts (including read-only and hidden ones)
                // in the same sleep change so archived merge sources never leave stale links;
                // no hidden inbound ids are reported back in the sleep result or dream journal.
                const rewritten = rewriteMarkdownLinks(
                  srcCur.state.body,
                  inboundId,
                  op.from,
                  op.into,
                );
                if (rewritten !== srcCur.state.body) {
                  const draftInbound = draftOnly && srcCur.row.status === "published";
                  await scope.put(inboundId, {
                    ...srcCur.state,
                    tags: [...srcCur.state.tags],
                    extra: { ...srcCur.state.extra },
                    body: rewritten,
                    status: draftInbound ? "draft" : srcCur.state.status,
                  });
                  if (draftInbound) mergeDrafted = true;
                }
              }

              // 3. Archive source concept A with `loredesk.merged_into` (or save as draft in draft-only mode).
              const draftFrom = draftOnly;
              const prevLoredesk = isPlainObject(fromCur.state.extra.loredesk)
                ? fromCur.state.extra.loredesk
                : {};
              const nextFrom: ConceptState = {
                ...fromCur.state,
                tags: [...fromCur.state.tags],
                extra: {
                  ...fromCur.state.extra,
                  loredesk: {
                    ...prevLoredesk,
                    merged_into: op.into,
                  },
                },
                status: draftFrom ? "draft" : "archived",
              };
              await scope.put(op.from, nextFrom);
              if (draftFrom) mergeDrafted = true;

              const item = mergeDrafted && !staged.drafted ? { ...staged, drafted: true } : staged;
              applied.push(item);
              if (mergeDrafted) draftedApplied.push(item);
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
              const drafted = draftOnly;
              await scope.put(op.id, {
                ...current.state,
                tags: [...current.state.tags],
                extra: { ...current.state.extra },
                status: drafted ? "draft" : "archived",
              });
              const item = drafted && !staged.drafted ? { ...staged, drafted: true } : staged;
              applied.push(item);
              if (drafted) draftedApplied.push(item);
              break;
            }

            case "retag": {
              const current = await scope.load(op.id);
              if (!current || current.row.status === "archived") {
                recordConflict(i, op.id, staged);
                continue;
              }
              const drafted = staged.drafted || (draftOnly && current.row.status === "published");
              await scope.put(op.id, {
                ...current.state,
                tags: [...op.tags],
                extra: { ...current.state.extra },
                status: drafted ? "draft" : current.state.status,
              });
              const item = drafted && !staged.drafted ? { ...staged, drafted: true } : staged;
              applied.push(item);
              if (drafted) draftedApplied.push(item);
              break;
            }

            case "describe_section": {
              await scope.setSectionDescription(op.path, op.description);
              applied.push(staged);
              break;
            }

            case "promote": {
              if (sleepRow.reads_scratch !== 1) {
                recordConflict(i, op.id, staged);
                continue;
              }
              const meta = staged.promote ?? decodeScratchRef(op.scratch_ref);
              if (!meta) {
                recordConflict(i, op.id, staged);
                continue;
              }
              const noteKey = scratchNoteKey(meta);
              if (livePromotedNotes.has(noteKey)) {
                recordConflict(i, op.id, staged);
                continue;
              }
              const existingConcept = await tx.get<{ id: string }>(
                "SELECT id FROM concepts WHERE id = ?",
                [op.id],
              );
              if (existingConcept) {
                recordConflict(i, op.id, staged);
                continue;
              }
              const scratchEntry = await getAgentScratchEntryForSleep(tx, meta, scope.now);
              if (!scratchEntry || hashScratchValue(scratchEntry.value) !== meta.value_hash) {
                recordConflict(i, op.id, staged);
                continue;
              }

              const next: ConceptState = {
                type: op.type ?? DEFAULT_CONCEPT_TYPE,
                tags: op.tags !== undefined ? [...op.tags] : [],
                extra: {},
                status: "draft",
                body: op.body !== undefined ? op.body : formatScratchValueText(scratchEntry.value),
              };
              if (op.title !== undefined) next.title = op.title;
              if (op.description !== undefined) next.description = op.description;

              const conceptVersion = await scope.put(op.id, next, { contentAuthor: meta.actor });
              const promoteChangeId = scope.changeId();
              if (promoteChangeId === undefined) {
                throw new Error("Promote op did not open a change");
              }
              await tx.run(
                `INSERT INTO scratch_promotions (
                   change_id, actor, scope, task_id, key, value_hash, concept_id, concept_version, promoted_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  promoteChangeId,
                  meta.actor,
                  meta.scope,
                  meta.task_id,
                  meta.key,
                  meta.value_hash,
                  op.id,
                  conceptVersion,
                  scope.now,
                ],
              );
              livePromotedNotes.add(noteKey);
              applied.push(staged);
              promotedApplied.push(staged);
              break;
            }

            case "propose": {
              const existingConcept = await tx.get<{ id: string }>(
                "SELECT id FROM concepts WHERE id = ?",
                [op.id],
              );
              if (existingConcept) {
                recordConflict(i, op.id, staged);
                continue;
              }
              await scope.put(op.id, {
                type: "SleepProposal",
                title: op.title,
                tags: ["sleep", "proposal", op.proposal_kind],
                status: "draft",
                body: op.body,
                extra: {
                  proposal: {
                    kind: op.proposal_kind,
                    status: "pending",
                    sleep_id: sleepId,
                    targets: [...op.targets],
                    why: op.why,
                    ...(op.merge_from !== undefined ? { merge_from: op.merge_from } : {}),
                    ...(op.merge_into !== undefined ? { merge_into: op.merge_into } : {}),
                    ...(op.proposed_body !== undefined ? { proposed_body: op.proposed_body } : {}),
                    ...(op.proposed_tags !== undefined
                      ? { proposed_tags: [...op.proposed_tags] }
                      : {}),
                  },
                },
              });
              applied.push(staged);
              proposalsApplied.push(staged);
              break;
            }
          }
          await this.#onOpApplied?.(i, op);
        }

        // Always write the dream journal as a draft concept in the same sleep change
        // (even if all ops conflicted), keeping it hidden from anonymous public-read until published.
        const report = await allocateReportId(tx, scope.now);
        const journalBody = renderDreamJournalBody({
          summary: input.summary,
          applied,
          drafted: draftedApplied,
          promoted: promotedApplied,
          proposals: proposalsApplied,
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

        await scope.resetReadsSinceSleep();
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
      { coordinateReadStatsReset: input.commit },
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
   * Read-only host-side inspection of recent sleep cycles, any running sleep,
   * the trigger settings persisted by the last server run, and the next-due estimate.
   * Used by `loredesk sleep --status` (never exposed on anonymous public-read endpoints).
   */
  async getStatus(limit = 10): Promise<SleepStatus> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
    return this.#changes.readOnly(async (db, now) => {
      const [recentRows, runningRow, lastCommitted, settingsRows, createdRow, maxSleepRow] =
        await Promise.all([
          db.all<SleepStatusRow>(
            `SELECT id, actor, state, since_change, head_change, lease_until, ops,
                    change_id, report_id, max_ops, protect, reads_scratch, started_at, ended_at
             FROM sleeps ORDER BY id DESC LIMIT ?`,
            [safeLimit],
          ),
          db.get<SleepStatusRow>(
            `SELECT id, actor, state, since_change, head_change, lease_until, ops,
                    change_id, report_id, max_ops, protect, reads_scratch, started_at, ended_at
             FROM sleeps WHERE state = 'running' ORDER BY id DESC LIMIT 1`,
          ),
          db.get<{ head_change: number; started_at: string; ended_at: string | null }>(
            "SELECT head_change, started_at, ended_at FROM sleeps WHERE state = 'committed' ORDER BY id DESC LIMIT 1",
          ),
          db.all<{ key: string; value: string }>(
            "SELECT key, value FROM desk_settings WHERE key IN (?, ?, ?)",
            [SLEEP_SETTING_CONFIG, SLEEP_SETTING_DUE_PENDING, SLEEP_SETTING_ANCHOR_AT],
          ),
          db.get<{ at: string | null }>("SELECT MIN(applied_at) AS at FROM schema_migrations"),
          db.get<{ max_id: number }>("SELECT COALESCE(MAX(id), 0) AS max_id FROM sleeps"),
        ]);

      const settings = new Map(settingsRows.map((r) => [r.key, r.value]));
      const sinceChange = lastCommitted?.head_change ?? 0;
      const lastCommittedAt = lastCommitted
        ? (lastCommitted.ended_at ?? lastCommitted.started_at)
        : null;
      const changesSince =
        (
          await db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM changes WHERE id > ? AND kind <> 'sleep'",
            [sinceChange],
          )
        )?.count ?? 0;

      let persistedConfig: PersistedSleepConfig | undefined;
      const rawConfig = settings.get(SLEEP_SETTING_CONFIG);
      if (rawConfig !== undefined) {
        try {
          persistedConfig = JSON.parse(rawConfig) as PersistedSleepConfig;
        } catch {
          persistedConfig = undefined;
        }
      }

      const maxSleepId = maxSleepRow?.max_id ?? 0;
      let duePending: { emitted_at: string; reason: "every" | "after" } | null = null;
      const rawPending = settings.get(SLEEP_SETTING_DUE_PENDING);
      if (rawPending !== undefined) {
        try {
          const parsed = JSON.parse(rawPending) as Partial<SleepDuePendingState>;
          if (
            typeof parsed.emitted_at === "string" &&
            (parsed.reason === "every" || parsed.reason === "after") &&
            typeof parsed.last_sleep_id === "number" &&
            maxSleepId <= parsed.last_sleep_id
          ) {
            duePending = { emitted_at: parsed.emitted_at, reason: parsed.reason };
          }
        } catch {
          duePending = null;
        }
      }

      const triggers = {
        persisted: persistedConfig !== undefined,
        every: persistedConfig?.every ?? null,
        after: persistedConfig?.after ?? null,
        max_ops: persistedConfig?.max_ops ?? this.#maxOps,
        protect: persistedConfig?.protect ?? this.#protect,
        reads_scratch: persistedConfig?.reads_scratch ?? this.#readsScratch,
        updated_at: persistedConfig?.updated_at ?? null,
      };

      const everyMs = persistedConfig?.every_ms ?? null;
      let nextDueAt: string | null = null;
      if (everyMs !== null) {
        const persistedAnchor = settings.get(SLEEP_SETTING_ANCHOR_AT);
        const anchor =
          lastCommittedAt ??
          (persistedAnchor && !Number.isNaN(Date.parse(persistedAnchor))
            ? persistedAnchor
            : createdRow?.at && !Number.isNaN(Date.parse(createdRow.at))
              ? createdRow.at
              : now);
        nextDueAt = new Date(Date.parse(anchor) + everyMs).toISOString();
      }

      const changesRemaining =
        triggers.after !== null ? Math.max(0, triggers.after - changesSince) : null;
      const running = runningRow ? toSleepRunSummary(runningRow) : null;
      const dueNow =
        running === null &&
        (duePending !== null ||
          (nextDueAt !== null && Date.parse(now) >= Date.parse(nextDueAt)) ||
          (changesRemaining !== null && changesRemaining === 0));

      return {
        running,
        recent_sleeps: recentRows.map(toSleepRunSummary),
        changes_since_last_sleep: changesSince,
        last_committed_at: lastCommittedAt,
        due_pending: duePending,
        triggers,
        next_due: {
          due_now: dueNow,
          at: nextDueAt,
          changes_remaining: changesRemaining,
        },
      };
    });
  }

  /** Returns the Morning Brief summary, counts, pending proposals, and recent decisions. */
  async brief(options: SleepBriefOptions = {}): Promise<SleepBriefResult> {
    return getSleepBrief(this.#changes, options);
  }

  /** Lists ACL-visible sleep consolidation proposals. */
  async listProposals(options: ListProposalsOptions = {}): Promise<SleepReviewProposal[]> {
    return listSleepProposals(this.#changes, options);
  }

  /** Atomically approves a pending proposal and applies its target mutation(s). */
  async approveProposal(
    actor: string,
    input: ApproveProposalInput,
    options: { acl?: AclView | null } = {},
  ): Promise<ApproveProposalResult> {
    return approveSleepProposal(this.#changes, actor, input, {
      ...options,
      agentWrites: this.#agentWrites,
    });
  }

  /** Rejects a pending proposal without modifying any target concept. */
  async rejectProposal(
    actor: string,
    input: RejectProposalInput,
    options: { acl?: AclView | null } = {},
  ): Promise<RejectProposalResult> {
    return rejectSleepProposal(this.#changes, actor, input, options);
  }

  /** Bulk-approves safe proposals, strictly skipping human-protected and conflict proposals. */
  async approveSafeProposals(
    actor: string,
    input: ApproveSafeProposalsInput = {},
    options: { acl?: AclView | null } = {},
  ): Promise<ApproveSafeProposalsResult> {
    return approveSafeSleepProposals(this.#changes, actor, input, {
      ...options,
      agentWrites: this.#agentWrites,
    });
  }

  /** Atomically reverts an approved proposal's change and marks the proposal as reverted. */
  async revertProposal(
    actor: string,
    input: RevertProposalInput,
    options: { acl?: AclView | null } = {},
  ): Promise<RevertProposalResult> {
    return revertSleepProposal(this.#changes, actor, input, options);
  }

  /** Returns the lightweight `orient.sleep_brief` summary. */
  async getOrientSleepBrief(
    options: { acl?: AclView | null; sleeperConfigured?: boolean } = {},
  ): Promise<OrientSleepBrief> {
    return getOrientSleepBrief(this.#changes, options);
  }
}
