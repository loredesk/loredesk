import {
  assertSafeWebhookUrl,
  type ClaimedWebhookDelivery,
  type Clock,
  DEFAULT_WEBHOOK_CLAIM_LEASE_MS,
  redactWebhookSecret,
  type SafeWebhookUrlResult,
  signWebhookPayload,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  type WebhookDnsLookup,
  type WebhookService,
} from "@loredesk/core";
import {
  sendPinnedWebhookRequest,
  type WebhookTransport,
  type WebhookTransportResponse,
} from "./transport.js";

export const DEFAULT_WEBHOOK_TICK_MS = 1_000;
export const DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_WEBHOOK_CONCURRENCY = 5;
export const DEFAULT_WEBHOOK_MAX_DELIVERIES_PER_TICK = 50;

export type WebhookFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface WebhookDispatcherOptions {
  webhooks: WebhookService;
  clock: Clock;
  /** Injectable IP-pinned HTTP(S) transport (defaults to Node `http`/`https` pinned transport). */
  transport?: WebhookTransport;
  /** Injectable HTTP fetch implementation for tests (used only when `transport` is not provided). */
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

function formatSafeError(error: unknown, secret?: string): string {
  let raw = "Network error";
  if (error instanceof Error) {
    const code =
      "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "";
    const cause = (error as { cause?: unknown }).cause;
    const causeCode =
      typeof cause === "object" && cause !== null && "code" in cause
        ? String((cause as { code?: unknown }).code ?? "")
        : "";
    const effectiveCode = causeCode !== "" ? causeCode : code;
    const base = error.message || error.name || "Network error";
    if (effectiveCode !== "" && !base.includes(effectiveCode)) {
      raw = `${base} (${effectiveCode})`;
    } else {
      raw = base;
    }
  }
  return redactWebhookSecret(raw, secret);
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
 * - Resolves DNS and validates all returned IPs once per attempt, then pins the HTTP(S)
 *   connection to a validated IP while preserving `Host` and TLS SNI (`servername`) so a
 *   DNS change between validation and connect cannot redirect to a blocked address.
 * - Never follows HTTP redirects; treats `3xx` responses as delivery failures.
 * - Signs `${timestamp}.${rawBody}` with HMAC-SHA256 (`X-Loredesk-Timestamp`,
 *   `X-Loredesk-Signature: sha256=<hex>`) for replay protection.
 * - Never logs secrets, request bodies, or response bodies.
 */
export class WebhookDispatcher {
  readonly #webhooks: WebhookService;
  readonly #clock: Clock;
  readonly #transport: WebhookTransport;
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
    this.#clock = options.clock;
    if (options.transport) {
      this.#transport = options.transport;
    } else if (options.fetch) {
      const customFetch = options.fetch;
      this.#transport = async (request) => {
        const response = await customFetch(request.url.href, {
          method: "POST",
          redirect: "manual",
          signal: request.signal,
          headers: request.headers,
          body: request.body,
        });
        await response.body?.cancel().catch(() => undefined);
        return { status: response.status };
      };
    } else {
      this.#transport = sendPinnedWebhookRequest;
    }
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

    // Resolve DNS and validate every address once per attempt, then pin connect to a validated IP.
    let safeTarget: SafeWebhookUrlResult;
    try {
      safeTarget = await assertSafeWebhookUrl(claimed.url, {
        allowPrivate: this.#allowPrivate,
        lookup: this.#lookup,
      });
    } catch (error) {
      return this.#recordFailureOutcome(claimed, formatSafeError(error, claimed.secret));
    }

    const pinnedAddress = safeTarget.addresses[0];
    if (!pinnedAddress) {
      return this.#recordFailureOutcome(claimed, "Webhook hostname resolved to no addresses");
    }

    const rawBody = JSON.stringify({
      seq: claimed.event.seq,
      at: claimed.event.at,
      kind: claimed.event.kind,
      actor: claimed.event.actor,
      concept_id: claimed.event.concept_id,
      payload: claimed.event.payload,
    });
    const timestamp = String(Math.floor(Date.parse(this.#clock.now()) / 1000));
    const signature = signWebhookPayload(claimed.secret, timestamp, rawBody);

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

    let response: WebhookTransportResponse;
    try {
      response = await this.#transport({
        url: safeTarget.url,
        pinnedAddress,
        allowPrivate: this.#allowPrivate,
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
          [WEBHOOK_SIGNATURE_HEADER]: signature,
          [WEBHOOK_EVENT_HEADER]: claimed.event.kind,
          [WEBHOOK_DELIVERY_HEADER]: claimed.deliveryId,
          "User-Agent": "Loredesk-Webhook/0.2",
        },
        body: rawBody,
        signal: requestController.signal,
      });
    } catch (error) {
      if (this.#stopped && !timedOut) {
        await this.#releaseBestEffort(claimed.deliveryId);
        return "aborted";
      }
      const message = timedOut
        ? `Request timed out after ${this.#requestTimeoutMs}ms`
        : formatSafeError(error, claimed.secret);
      return this.#recordFailureOutcome(claimed, message);
    } finally {
      clearTimeout(timeoutTimer);
      this.#shutdownController.signal.removeEventListener("abort", onShutdown);
    }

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
        redactWebhookSecret(errorMessage, claimed.secret),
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
