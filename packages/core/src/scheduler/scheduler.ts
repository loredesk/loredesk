import type { Clock } from "../clock.js";
import { ChangeService } from "../concepts/change-service.js";
import { DEFAULT_SLEEP_MAX_OPS } from "../sleep/packet.js";
import {
  DEFAULT_SLEEP_PROTECT,
  DEFAULT_SLEEP_READS_SCRATCH,
  expireExpiredSleepsInScope,
  type SleepLimits,
} from "../sleep/sleep-service.js";
import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import {
  DEFAULT_SCHEDULER_TICK_MS,
  type PersistedSleepConfig,
  parseSleepDuration,
  SLEEP_SETTING_ANCHOR_AT,
  SLEEP_SETTING_CONFIG,
  SLEEP_SETTING_DUE_PENDING,
  type SleepDuePendingState,
  type SleepTriggerConfig,
  validateSleepAfter,
  validateSleepMaxOps,
  validateSleepProtect,
} from "./config.js";
import { processTaskRemindersInScope } from "./reminders.js";

export interface SchedulerOptions {
  storage: Storage;
  clock: Clock;
  changes?: ChangeService;
  /** Sleep trigger settings (default: both off, nothing fires). */
  sleep?: SleepTriggerConfig;
  /** Sleep limits persisted alongside trigger settings for `loredesk sleep --status`. */
  sleepLimits?: Partial<SleepLimits>;
  /** Opt-in scratchpad promotion setting persisted alongside sleep triggers (default false). */
  sleepReadsScratch?: boolean;
  /** Default interval between ticks when `start()` is called (default 30_000 ms). */
  tickIntervalMs?: number;
  /** Optional error hook for background interval ticks (defaults to silent on closed storage). */
  onError?: (error: unknown) => void;
}

export interface SchedulerStartOptions {
  tickIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface SchedulerTickResult {
  /** Sleep ids actively marked aborted on this tick because their lease expired. */
  abortedSleepIds: number[];
  /** True when this tick emitted a `sleep.due` event. */
  dueEmitted: boolean;
  dueReason?: "every" | "after";
  changesSince?: number;
  lastSleepAt?: string | null;
  /** Number of `task.remind` events emitted on this tick (omitted when 0). */
  remindersEmitted?: number;
  /** Number of `task.due` events emitted on this tick (omitted when 0). */
  dueEmittedTasks?: number;
}

async function upsertSetting(tx: Storage, key: string, value: string, now: string): Promise<void> {
  await tx.run(
    `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT ${onConflictTarget(tx.dialect, "key")} DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, now],
  );
}

async function resolveOrInitSleepAnchor(tx: Storage, now: string): Promise<string> {
  const existing = await tx.get<{ value: string }>(
    "SELECT value FROM desk_settings WHERE key = ?",
    [SLEEP_SETTING_ANCHOR_AT],
  );
  if (existing && !Number.isNaN(Date.parse(existing.value))) {
    return existing.value;
  }

  // Use desk creation time from schema_migrations when valid and not in the future relative
  // to the injected clock; otherwise anchor on this first tick.
  const created = await tx.get<{ at: string | null }>(
    "SELECT MIN(applied_at) AS at FROM schema_migrations",
  );
  const anchor =
    created?.at &&
    !Number.isNaN(Date.parse(created.at)) &&
    Date.parse(created.at) <= Date.parse(now)
      ? created.at
      : now;
  await upsertSetting(tx, SLEEP_SETTING_ANCHOR_AT, anchor, now);
  return anchor;
}

function parseDuePending(raw: string | undefined): SleepDuePendingState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<SleepDuePendingState>;
    if (
      typeof parsed.emitted_at === "string" &&
      (parsed.reason === "every" || parsed.reason === "after") &&
      typeof parsed.last_sleep_id === "number"
    ) {
      return {
        emitted_at: parsed.emitted_at,
        reason: parsed.reason,
        last_sleep_id: parsed.last_sleep_id,
      };
    }
  } catch {
    // Corrupted setting is ignored and overwritten on next emit.
  }
  return undefined;
}

/**
 * Deterministic in-process scheduler backed by an injectable `Clock` and `ChangeService`.
 *
 * Each `tick()`:
 * 1. Actively expires any running sleep whose lease elapsed (`state = 'aborted'`, `sleep.aborted`).
 * 2. Evaluates configured sleep triggers (`--sleep-every`, `--sleep-after`) when no sleep is
 *    running and emits `sleep.due` at most once until a sleep begins (persisted durably in
 *    `desk_settings` so restarts never duplicate).
 */
export class Scheduler {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #changes: ChangeService;
  readonly #everyRaw: string | undefined;
  readonly #everyMs: number | undefined;
  readonly #afterChanges: number | undefined;
  readonly #limits: SleepLimits;
  readonly #readsScratch: boolean;
  readonly #defaultTickIntervalMs: number;
  readonly #defaultOnError: ((error: unknown) => void) | undefined;

  #timer: ReturnType<typeof setInterval> | undefined;
  #tickInFlight: Promise<SchedulerTickResult> | undefined;
  #stopped = false;

  constructor(options: SchedulerOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#changes =
      options.changes ?? new ChangeService({ storage: options.storage, clock: options.clock });
    if (options.sleep?.every !== undefined) {
      this.#everyRaw = options.sleep.every.trim();
      this.#everyMs = parseSleepDuration(this.#everyRaw);
    }
    if (options.sleep?.after !== undefined) {
      this.#afterChanges = validateSleepAfter(options.sleep.after);
    }
    this.#limits = {
      max_ops:
        options.sleepLimits?.max_ops !== undefined
          ? validateSleepMaxOps(options.sleepLimits.max_ops)
          : DEFAULT_SLEEP_MAX_OPS,
      protect:
        options.sleepLimits?.protect !== undefined
          ? validateSleepProtect(options.sleepLimits.protect)
          : DEFAULT_SLEEP_PROTECT,
    };
    this.#readsScratch = options.sleepReadsScratch ?? DEFAULT_SLEEP_READS_SCRATCH;
    this.#defaultTickIntervalMs = Math.max(
      1,
      Math.trunc(options.tickIntervalMs ?? DEFAULT_SCHEDULER_TICK_MS),
    );
    this.#defaultOnError = options.onError;
  }

  /** Configured sleep triggers and limits for this scheduler instance. */
  get config(): {
    every: string | undefined;
    everyMs: number | undefined;
    after: number | undefined;
    limits: SleepLimits;
    readsScratch: boolean;
  } {
    return {
      every: this.#everyRaw,
      everyMs: this.#everyMs,
      after: this.#afterChanges,
      limits: { ...this.#limits },
      readsScratch: this.#readsScratch,
    };
  }

  /**
   * Persists the configured triggers and limits to `desk_settings` so host-side
   * `loredesk sleep --status` can report the last server run's configuration and
   * estimate the next due time.
   */
  async persistConfig(): Promise<void> {
    const now = this.#clock.now();
    const payload: PersistedSleepConfig = {
      every: this.#everyRaw ?? null,
      every_ms: this.#everyMs ?? null,
      after: this.#afterChanges ?? null,
      max_ops: this.#limits.max_ops,
      protect: this.#limits.protect,
      reads_scratch: this.#readsScratch,
      updated_at: now,
    };
    await this.#storage.transaction(async (tx) => {
      await upsertSetting(tx, SLEEP_SETTING_CONFIG, JSON.stringify(payload), now);
      if (this.#everyMs !== undefined) {
        const hasCommitted = await tx.get<{ id: number }>(
          "SELECT id FROM sleeps WHERE state = 'committed' LIMIT 1",
        );
        if (!hasCommitted) {
          await resolveOrInitSleepAnchor(tx, now);
        }
      }
    });
  }

  /** Executes one deterministic scheduler tick inside a single `ChangeService` transaction. */
  async tick(): Promise<SchedulerTickResult> {
    if (this.#tickInFlight) {
      return this.#tickInFlight;
    }
    const run = this.#runTick();
    this.#tickInFlight = run;
    try {
      return await run;
    } finally {
      if (this.#tickInFlight === run) {
        this.#tickInFlight = undefined;
      }
    }
  }

  async #runTick(): Promise<SchedulerTickResult> {
    const sleepResult = await this.#runSleepTick();
    const reminderResult = await this.#changes.transact(null, "task", "task reminders", (scope) =>
      processTaskRemindersInScope(scope),
    );
    if (reminderResult.remindersEmitted > 0) {
      sleepResult.remindersEmitted = reminderResult.remindersEmitted;
    }
    if (reminderResult.dueEmittedTasks > 0) {
      sleepResult.dueEmittedTasks = reminderResult.dueEmittedTasks;
    }
    return sleepResult;
  }

  async #runSleepTick(): Promise<SchedulerTickResult> {
    return this.#changes.transact(null, "sleep", null, async (scope) => {
      const tx = scope.tx;
      const now = scope.now;

      // 1. Active cleanup: abort any running sleep whose lease expired.
      const abortedSleepIds = await expireExpiredSleepsInScope(scope);

      // 2. If no triggers are configured, nothing fires (default).
      if (this.#everyMs === undefined && this.#afterChanges === undefined) {
        return { abortedSleepIds, dueEmitted: false };
      }

      // 3. Never emit sleep.due while a sleep is running.
      const running = await tx.get<{ id: number }>(
        "SELECT id FROM sleeps WHERE state = 'running' LIMIT 1",
      );
      if (running) {
        return { abortedSleepIds, dueEmitted: false };
      }

      // 4. Durable deduplication: do not emit again until a new sleep has begun.
      const maxSleepRow = await tx.get<{ max_id: number }>(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM sleeps",
      );
      const maxSleepId = maxSleepRow?.max_id ?? 0;

      const pendingRow = await tx.get<{ value: string }>(
        "SELECT value FROM desk_settings WHERE key = ?",
        [SLEEP_SETTING_DUE_PENDING],
      );
      const pending = parseDuePending(pendingRow?.value);
      if (pending !== undefined && maxSleepId <= pending.last_sleep_id) {
        return { abortedSleepIds, dueEmitted: false };
      }

      // 5. Evaluate configured triggers against the last committed sleep.
      const lastCommitted = await tx.get<{
        id: number;
        head_change: number;
        started_at: string;
        ended_at: string | null;
      }>(
        "SELECT id, head_change, started_at, ended_at FROM sleeps WHERE state = 'committed' ORDER BY id DESC LIMIT 1",
      );
      const sinceChange = lastCommitted?.head_change ?? 0;
      const lastSleepAt = lastCommitted
        ? (lastCommitted.ended_at ?? lastCommitted.started_at)
        : null;

      const changesRow = await tx.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM changes WHERE id > ? AND kind <> 'sleep'",
        [sinceChange],
      );
      const changesSince = changesRow?.count ?? 0;

      let everyDue = false;
      if (this.#everyMs !== undefined) {
        const anchorAt = lastSleepAt ?? (await resolveOrInitSleepAnchor(tx, now));
        const elapsedMs = Date.parse(now) - Date.parse(anchorAt);
        if (Number.isFinite(elapsedMs) && elapsedMs >= this.#everyMs) {
          everyDue = true;
        }
      }

      const afterDue = this.#afterChanges !== undefined && changesSince >= this.#afterChanges;

      const reason: "every" | "after" | undefined = everyDue
        ? "every"
        : afterDue
          ? "after"
          : undefined;
      if (reason === undefined) {
        return { abortedSleepIds, dueEmitted: false };
      }

      await scope.event("sleep.due", null, {
        reason,
        changes_since: changesSince,
        last_sleep_at: lastSleepAt,
      });

      const dueState: SleepDuePendingState = {
        emitted_at: now,
        reason,
        last_sleep_id: maxSleepId,
      };
      await upsertSetting(tx, SLEEP_SETTING_DUE_PENDING, JSON.stringify(dueState), now);

      return {
        abortedSleepIds,
        dueEmitted: true,
        dueReason: reason,
        changesSince,
        lastSleepAt,
      };
    });
  }

  /**
   * Starts the periodic background timer (unref'd so it never keeps the event loop alive).
   * Returns a stop function. Calling `start()` again replaces any existing timer.
   */
  start(options: SchedulerStartOptions = {}): () => void {
    this.stop();
    this.#stopped = false;
    const intervalMs = Math.max(
      1,
      Math.trunc(options.tickIntervalMs ?? this.#defaultTickIntervalMs),
    );
    const onError = options.onError ?? this.#defaultOnError;
    let ticking = false;

    const runTick = () => {
      if (ticking || this.#stopped) return;
      ticking = true;
      void this.tick()
        .catch((error: unknown) => {
          if (this.#stopped) return;
          if (error instanceof Error && error.message === "Storage is closed") return;
          onError?.(error);
        })
        .finally(() => {
          ticking = false;
        });
    };

    // Run one non-blocking tick on startup for immediate catch-up of missed reminders/due events.
    runTick();
    const timer = setInterval(runTick, intervalMs);
    timer.unref?.();
    this.#timer = timer;

    return () => {
      if (this.#timer === timer) {
        this.stop();
      }
    };
  }

  /** Stops the background interval timer if running. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  /** Returns true when the background interval timer is active. */
  isRunning(): boolean {
    return this.#timer !== undefined;
  }
}
