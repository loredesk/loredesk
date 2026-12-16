import type { Clock } from "../clock.js";
import { LoredeskError } from "../errors.js";
import { formatChangeId, parseActorId } from "../ids.js";
import type { Storage } from "../storage/types.js";
import {
  computeDreamPacket,
  DEFAULT_MAX_CANDIDATES,
  type DreamPacket,
  MAX_MAX_CANDIDATES,
  MIN_MAX_CANDIDATES,
} from "./packet.js";

export const DEFAULT_SLEEP_LEASE_SECONDS = 1800;
export const MIN_SLEEP_LEASE_SECONDS = 60;
export const MAX_SLEEP_LEASE_SECONDS = 86400;

/** Default per-sleep op limit (configurable via CLI flag in a later PR). */
export const DEFAULT_SLEEP_MAX_OPS = 200;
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

export interface SleepServiceOptions {
  storage: Storage;
  clock: Clock;
  /** Optional callback to flush buffered read stats before computing the dream packet. */
  flushReadStats?: () => Promise<void>;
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

/**
 * Coordinates sleep cycles: enforces the sleeper role, single-sleep concurrency with
 * lease expiry, and deterministic dream packet computation.
 */
export class SleepService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #flushReadStats: (() => Promise<void>) | undefined;

  constructor(options: SleepServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#flushReadStats = options.flushReadStats;
  }

  /**
   * Begins a new sleep cycle in one transaction:
   * - Rejects actors without the `sleeper` role (`NOT_SLEEPER`).
   * - Lazily aborts any running sleep whose lease expired (`lease_until <= now`).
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

    return this.#storage.transaction(async (tx) => {
      const roleRow = await tx.get<{ role: string }>(
        "SELECT role FROM actor_roles WHERE actor = ? AND role = 'sleeper'",
        [ref.id],
      );
      if (!roleRow) {
        throw new LoredeskError(
          "NOT_SLEEPER",
          `Actor '${ref.id}' does not have the 'sleeper' role`,
          { actor: ref.id },
        );
      }

      const now = this.#clock.now();
      await tx.run(
        "UPDATE sleeps SET state = 'aborted', ended_at = ? WHERE state = 'running' AND lease_until <= ?",
        [now, now],
      );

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
          max_ops: DEFAULT_SLEEP_MAX_OPS,
          protect: DEFAULT_SLEEP_PROTECT,
        },
      };
    });
  }
}
