import { type Desk, type GitSyncRunResult, redactGitCredentials } from "@loredesk/core";

export const DEFAULT_GIT_SYNC_TICK_MS = 1_000;

export interface GitSyncDispatcherOptions {
  desk: Desk;
  /** Background polling interval in ms (default 1_000). */
  tickIntervalMs?: number;
  /** Optional error hook for unexpected tick/sync failures (never receives tokens). */
  onError?: (error: unknown) => void;
  /** Optional stderr writer for redacted background sync error logs. */
  stderr?: (text: string) => void;
}

export interface GitSyncDispatcherStartOptions {
  tickIntervalMs?: number;
  onError?: (error: unknown) => void;
}

/** Parses `LOREDESK_GIT_SYNC_ALLOW_LOCAL` / `LOREDESK_GIT_SYNC_ALLOW_PRIVATE` booleans. */
export function parseGitSyncBoolEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Background dispatcher that automatically mirrors exported OKF bundles to Git on publish.
 *
 * Combines instant post-commit `desk.changes.subscribeEvents(...)` notifications with a
 * periodic polling fallback (`tickIntervalMs`). Serializes and coalesces overlapping triggers
 * so at most one git operation executes at any moment while never missing a publish.
 */
export class GitSyncDispatcher {
  readonly #desk: Desk;
  readonly #defaultTickIntervalMs: number;
  readonly #defaultOnError: ((error: unknown) => void) | undefined;
  readonly #stderr: (text: string) => void;

  #timer: ReturnType<typeof setInterval> | undefined;
  #activeOnError: ((error: unknown) => void) | undefined;
  #inFlight: Promise<GitSyncRunResult | null> | null = null;
  #resyncRequested = false;

  constructor(options: GitSyncDispatcherOptions) {
    this.#desk = options.desk;
    this.#defaultTickIntervalMs = options.tickIntervalMs ?? DEFAULT_GIT_SYNC_TICK_MS;
    this.#defaultOnError = options.onError;
    this.#stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  }

  /**
   * Notifies the dispatcher that a publish-affecting event occurred.
   * Coalesces multiple rapid notifications into at most one follow-up sync run.
   */
  notifyPublish(): void {
    if (this.#inFlight !== null) {
      this.#resyncRequested = true;
      return;
    }
    void this.tick();
  }

  /**
   * Checks for pending publish events and runs a serialized Git sync if needed.
   * If additional publish notifications arrive while a sync is in-flight, runs one
   * follow-up check immediately after the current sync completes.
   */
  async tick(): Promise<GitSyncRunResult | null> {
    if (this.#inFlight !== null) {
      this.#resyncRequested = true;
      return this.#inFlight;
    }

    const run = (async (): Promise<GitSyncRunResult | null> => {
      let lastResult: GitSyncRunResult | null = null;
      do {
        this.#resyncRequested = false;
        try {
          const check = await this.#desk.gitSync.hasPendingPublishEvents();
          if (!check.pending) {
            continue;
          }
          lastResult = await this.#desk.gitSync.syncNow({ onlyIfPending: true });
        } catch (error) {
          this.#handleError(error);
          // Do not spin immediately on persistent remote errors; wait for next tick or publish.
          this.#resyncRequested = false;
        }
      } while (this.#resyncRequested);
      return lastResult;
    })();

    this.#inFlight = run;
    try {
      return await run;
    } finally {
      if (this.#inFlight === run) {
        this.#inFlight = null;
      }
    }
  }

  /** Resolves once any currently in-flight sync has completed. */
  async whenIdle(): Promise<void> {
    while (this.#inFlight !== null) {
      await this.#inFlight.catch(() => undefined);
    }
  }

  /** Starts periodic polling for pending publish events. Returns an idempotent stop function. */
  start(options: GitSyncDispatcherStartOptions = {}): () => void {
    if (this.#timer !== undefined) {
      return () => this.stop();
    }

    const intervalMs = Math.max(50, options.tickIntervalMs ?? this.#defaultTickIntervalMs);
    this.#activeOnError = options.onError ?? this.#defaultOnError;

    this.#timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    if (
      typeof this.#timer === "object" &&
      "unref" in this.#timer &&
      typeof this.#timer.unref === "function"
    ) {
      this.#timer.unref();
    }

    return () => this.stop();
  }

  /** Stops the background polling timer. */
  stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#resyncRequested = false;
  }

  #handleError(error: unknown): void {
    const handler = this.#activeOnError ?? this.#defaultOnError;
    if (handler !== undefined) {
      handler(error);
      return;
    }
    const raw = error instanceof Error ? error.message : String(error);
    const safe = redactGitCredentials(raw);
    this.#stderr(`git-sync: background sync failed: ${safe}\n`);
  }
}
