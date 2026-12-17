import {
  assertSafeWebhookUrl,
  type ClaimedWebhookDelivery,
  type Clock,
  DEFAULT_WEBHOOK_CLAIM_LEASE_MS,
  signWebhookPayload,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  type WebhookDnsLookup,
  type WebhookService,
} from "@loredesk/core";

export const DEFAULT_WEBHOOK_TICK_MS = 1_000;
export const DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_WEBHOOK_CONCURRENCY = 5;
export const DEFAULT_WEBHOOK_MAX_DELIVERIES_PER_TICK = 50;

export type WebhookFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface WebhookDispatcherOptions {
  webhooks: WebhookService;
  clock: Clock;
  /** Injectable HTTP fetch implementation (defaults to global `fetch`). */
  fetch?: WebhookFetch;
  /** Injectable DNS resolver for delivery-time SSRF checks (defaults to `webhooks.lookup`). */
  lookup?: WebhookDnsLookup;
  /** Opt-in to allow loopback/private targets (defaults to `webhooks.allowPrivate`). */
  allowPrivate?: boolean;
  /** Background polling interval in ms (default 1_000). */
  tickIntervalMs?: number;
  /** Per-request HTTP timeout in ms (default 10_000). */
  requestTimeoutMs?: number;
  /** Maximum deliveries processed per tick (default 50). */
  maxDeliveriesPerTick?: number;
  /** Maximum concurrent in-flight deliveries across distinct webhooks (default 5). */
  concurrency?: number;
  /** Lease timeout before reclaiming stale `delivering` rows (default 60_000). */
  claimLeaseMs?: number;
  /** Optional error hook for unexpected tick failures (never receives secrets or bodies). */
  onError?: (error: unknown) => void;
}

export interface WebhookDispatcherStartOptions {
  tickIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface WebhookTickResult {
  enqueued: number;
  attempted: number;
  delivered: number;
  retrying: number;
  failed: number;
  disabled: number;
}

/** Parses `LOREDESK_WEBHOOK_ALLOW_PRIVATE` (defaults to false). */
export function parseWebhookAllowPrivateEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function formatSafeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeCode =
      typeof cause === "object" && cause !== null && "code" in cause
        ? String((cause as { code?: unknown }).code ?? "")
        : "";
    if (causeCode !== "") {
      return `${error.message || error.name} (${causeCode})`;
    }
    return error.message || error.name || "Network error";
  }
  return "Network error";
}

function isStorageClosedError(error: unknown): boolean {
  return error instanceof Error && error.message === "Storage is closed";
}

type SingleDeliveryOutcome = "delivered" | "retrying" | "failed" | "disabled" | "aborted";

/**
 * Background outbound webhook dispatcher.
 *
 * Never runs in the write request path: each background tick enqueues new matching events
 * into `webhook_deliveries` and advances webhook cursors in one transaction, then claims
 * and delivers due head-of-line events per webhook in ascending `event_seq` order.
 *
 * Security:
 * - Re-validates URL and re-resolves DNS before EVERY attempt to resist DNS rebinding.
 * - Never follows HTTP redirects (`redirect: "manual"`); treats 3xx as delivery failure.
 * - Signs the exact raw JSON body with HMAC-SHA256 (`X-Loredesk-Signature: sha256=<hex>`).
 * - Never logs secrets, request bodies, or response bodies.
 */
export class WebhookDispatcher {
  readonly #webhooks: WebhookService;
  readonly #fetch: WebhookFetch;
  readonly #lookup: WebhookDnsLookup;
  readonly #allowPrivate: boolean;
  readonly #defaultTickIntervalMs: number;
  readonly #requestTimeoutMs: number;
  readonly #maxDeliveriesPerTick: number;
  readonly #concurrency: number;
  readonly #claimLeaseMs: number;
  readonly #defaultOnError: ((error: unknown) => void) | undefined;

  #timer: ReturnType<typeof setInterval> | undefined;
  #tickInFlight: Promise<WebhookTickResult> | undefined;
  #shutdownController: AbortController = new AbortController();
  #stopped = false;

  constructor(options: WebhookDispatcherOptions) {
    this.#webhooks = options.webhooks;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#lookup = options.lookup ?? options.webhooks.lookup;
    this.#allowPrivate = options.allowPrivate ?? options.webhooks.allowPrivate;
    this.#defaultTickIntervalMs = Math.max(
      1,
      Math.trunc(options.tickIntervalMs ?? DEFAULT_WEBHOOK_TICK_MS),
    );
    this.#requestTimeoutMs = Math.max(
      1,
      Math.trunc(options.requestTimeoutMs ?? DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS),
    );
    this.#maxDeliveriesPerTick = Math.max(
      1,
      Math.trunc(options.maxDeliveriesPerTick ?? DEFAULT_WEBHOOK_MAX_DELIVERIES_PER_TICK),
    );
    this.#concurrency = Math.max(1, Math.trunc(options.concurrency ?? DEFAULT_WEBHOOK_CONCURRENCY));
    this.#claimLeaseMs = Math.max(
      1_000,
      Math.trunc(options.claimLeaseMs ?? DEFAULT_WEBHOOK_CLAIM_LEASE_MS),
    );
    this.#defaultOnError = options.onError;
  }

  /** Runs one enqueue + delivery pass. Coalesces overlapping calls on the same instance. */
  async tick(): Promise<WebhookTickResult> {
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

  async #runTick(): Promise<WebhookTickResult> {
    const result: WebhookTickResult = {
      enqueued: 0,
      attempted: 0,
      delivered: 0,
      retrying: 0,
      failed: 0,
      disabled: 0,
    };

    if (this.#stopped) return result;

    result.enqueued = await this.#webhooks.enqueueNewEvents();

    while (!this.#stopped && result.attempted < this.#maxDeliveriesPerTick) {
      const remaining = this.#maxDeliveriesPerTick - result.attempted;
      const batch = await this.#webhooks.claimDueDeliveries({
        claimLeaseMs: this.#claimLeaseMs,
        limit: remaining,
      });
      if (batch.length === 0) break;

      const outcomes = await this.#deliverBatch(batch);
      let progressed = false;
      for (const outcome of outcomes) {
        if (outcome === "aborted") continue;
        result.attempted += 1;
        if (outcome === "delivered") {
          result.delivered += 1;
          progressed = true;
        } else if (outcome === "retrying") {
          result.retrying += 1;
        } else if (outcome === "failed") {
          result.failed += 1;
          // Delivery permanently failed and moved past head-of-line; subsequent events may now be due.
          progressed = true;
        } else if (outcome === "disabled") {
          result.failed += 1;
          result.disabled += 1;
        }
      }

      if (!progressed) break;
    }

    return result;
  }

  async #deliverBatch(batch: readonly ClaimedWebhookDelivery[]): Promise<SingleDeliveryOutcome[]> {
    const outcomes: SingleDeliveryOutcome[] = new Array(batch.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= batch.length) return;
        const item = batch[index];
        if (!item) return;
        outcomes[index] = await this.#deliverOne(item);
      }
    };

    const workerCount = Math.min(this.#concurrency, batch.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return outcomes;
  }

  async #deliverOne(claimed: ClaimedWebhookDelivery): Promise<SingleDeliveryOutcome> {
    if (this.#stopped) {
      await this.#releaseBestEffort(claimed.deliveryId);
      return "aborted";
    }

    // Re-validate URL & re-resolve DNS right before each attempt to resist DNS rebinding.
    try {
      await assertSafeWebhookUrl(claimed.url, {
        allowPrivate: this.#allowPrivate,
        lookup: this.#lookup,
      });
    } catch (error) {
      return this.#recordFailureOutcome(claimed, formatSafeError(error));
    }

    const rawBody = JSON.stringify({
      seq: claimed.event.seq,
      at: claimed.event.at,
      kind: claimed.event.kind,
      actor: claimed.event.actor,
      concept_id: claimed.event.concept_id,
      payload: claimed.event.payload,
    });
    const signature = signWebhookPayload(claimed.secret, rawBody);

    const requestController = new AbortController();
    let timedOut = false;
    const onShutdown = () => requestController.abort(new Error("Webhook dispatcher stopped"));
    if (this.#shutdownController.signal.aborted) {
      await this.#releaseBestEffort(claimed.deliveryId);
      return "aborted";
    }
    this.#shutdownController.signal.addEventListener("abort", onShutdown, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      requestController.abort(new Error(`Request timed out after ${this.#requestTimeoutMs}ms`));
    }, this.#requestTimeoutMs);
    timeoutTimer.unref?.();

    let response: Response;
    try {
      response = await this.#fetch(claimed.url, {
        method: "POST",
        redirect: "manual",
        signal: requestController.signal,
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_SIGNATURE_HEADER]: signature,
          [WEBHOOK_EVENT_HEADER]: claimed.event.kind,
          [WEBHOOK_DELIVERY_HEADER]: claimed.deliveryId,
          "User-Agent": "Loredesk-Webhook/0.2",
        },
        body: rawBody,
      });
    } catch (error) {
      if (this.#stopped && !timedOut) {
        await this.#releaseBestEffort(claimed.deliveryId);
        return "aborted";
      }
      const message = timedOut
        ? `Request timed out after ${this.#requestTimeoutMs}ms`
        : formatSafeError(error);
      return this.#recordFailureOutcome(claimed, message);
    } finally {
      clearTimeout(timeoutTimer);
      this.#shutdownController.signal.removeEventListener("abort", onShutdown);
    }

    // Drain/cancel body to avoid leaking underlying sockets without logging response contents.
    await response.body?.cancel().catch(() => undefined);

    if (response.status >= 200 && response.status < 300) {
      try {
        await this.#webhooks.recordDeliverySuccess(claimed.deliveryId, claimed.webhookId);
      } catch (error) {
        if (isStorageClosedError(error) || this.#stopped) return "aborted";
        throw error;
      }
      return "delivered";
    }

    const reason =
      response.status >= 300 && response.status < 400
        ? `Redirect not followed (HTTP ${response.status})`
        : `HTTP ${response.status}`;
    return this.#recordFailureOutcome(claimed, reason);
  }

  async #recordFailureOutcome(
    claimed: ClaimedWebhookDelivery,
    errorMessage: string,
  ): Promise<SingleDeliveryOutcome> {
    try {
      const outcome = await this.#webhooks.recordDeliveryFailure(
        claimed.deliveryId,
        claimed.webhookId,
        errorMessage,
      );
      if (outcome.webhookDisabled) return "disabled";
      return outcome.status === "failed" ? "failed" : "retrying";
    } catch (error) {
      if (isStorageClosedError(error) || this.#stopped) return "aborted";
      throw error;
    }
  }

  async #releaseBestEffort(deliveryId: string): Promise<void> {
    try {
      await this.#webhooks.releaseClaim(deliveryId);
    } catch {
      // Ignore errors during shutdown (e.g. storage already closed).
    }
  }

  /**
   * Starts the background delivery polling loop (unref'd timer).
   * Returns a stop function. Calling `start()` again replaces any existing timer.
   */
  start(options: WebhookDispatcherStartOptions = {}): () => void {
    this.stop();
    this.#stopped = false;
    this.#shutdownController = new AbortController();
    const intervalMs = Math.max(
      1,
      Math.trunc(options.tickIntervalMs ?? this.#defaultTickIntervalMs),
    );
    const onError = options.onError ?? this.#defaultOnError;
    let ticking = false;

    const timer = setInterval(() => {
      if (ticking || this.#stopped) return;
      ticking = true;
      void this.tick()
        .catch((error: unknown) => {
          if (this.#stopped || isStorageClosedError(error)) return;
          onError?.(error);
        })
        .finally(() => {
          ticking = false;
        });
    }, intervalMs);
    timer.unref?.();
    this.#timer = timer;

    return () => {
      if (this.#timer === timer) {
        this.stop();
      }
    };
  }

  /** Stops the background polling loop and aborts any in-flight delivery requests. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    if (!this.#shutdownController.signal.aborted) {
      this.#shutdownController.abort(new Error("Webhook dispatcher stopped"));
    }
  }

  /** Returns true when the background polling timer is active. */
  isRunning(): boolean {
    return this.#timer !== undefined;
  }
}
