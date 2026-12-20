import {
  assertSafeWebhookUrl,
  type ClaimedWebhookDelivery,
  type Clock,
  DEFAULT_WEBHOOK_CLAIM_LEASE_MS,
  formatWebhookDeliveryBody,
  formatWebhookTestBody,
  generateWebhookDeliveryId,
  type PinnedAddress,
  redactWebhookSecret,
  type SafeWebhookUrlResult,
  signWebhookPayload,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  type WebhookChannel,
  type WebhookDnsLookup,
  type WebhookService,
  type WebhookTestOutput,
} from "@loredesk/core";
import {
  sendPinnedWebhookRequest,
  type WebhookTransport,
  type WebhookTransportResponse,
  wasWebhookErrorAfterConnect,
} from "./transport.js";

export const DEFAULT_WEBHOOK_TICK_MS = 1_000;
export const DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_WEBHOOK_CONCURRENCY = 5;
export const DEFAULT_WEBHOOK_MAX_DELIVERIES_PER_TICK = 50;

const RETRYABLE_CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ETIMEDOUT",
  "EAFNOSUPPORT",
  "ENETDOWN",
  "EHOSTDOWN",
]);

export interface WebhookDispatcherOptions {
  webhooks: WebhookService;
  clock: Clock;
  /** Injectable IP-pinned HTTP(S) transport (defaults to Node `http`/`https` pinned transport). */
  transport?: WebhookTransport;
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

function extractErrorCodes(error: unknown): string[] {
  const codes: string[] = [];
  const visit = (err: unknown, depth: number) => {
    if (depth > 4 || typeof err !== "object" || err === null) return;
    if ("code" in err && typeof (err as { code?: unknown }).code === "string") {
      codes.push((err as { code: string }).code);
    }
    if ("cause" in err) {
      visit((err as { cause?: unknown }).cause, depth + 1);
    }
    if ("errors" in err && Array.isArray((err as { errors?: unknown }).errors)) {
      for (const child of (err as { errors: unknown[] }).errors) {
        visit(child, depth + 1);
      }
    }
  };
  visit(error, 0);
  return codes;
}

function isRetryableConnectError(error: unknown): boolean {
  if (wasWebhookErrorAfterConnect(error)) return false;
  const codes = extractErrorCodes(error);
  return codes.some((code) => RETRYABLE_CONNECT_ERROR_CODES.has(code));
}

export interface WebhookTestDeliveryTarget {
  id: string;
  url: string;
  secret: string;
  channel: WebhookChannel;
}

export type WebhookTestSender = (target: WebhookTestDeliveryTarget) => Promise<WebhookTestOutput>;

function formatSafeError(error: unknown, secret?: string, rawUrl?: string): string {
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
  return redactWebhookSecret(raw, secret, rawUrl);
}

function isStorageClosedError(error: unknown): boolean {
  return error instanceof Error && error.message === "Storage is closed";
}

function deduplicateAddresses(addresses: readonly PinnedAddress[]): PinnedAddress[] {
  const unique: PinnedAddress[] = [];
  const seen = new Set<string>();
  for (const addr of addresses) {
    if (!seen.has(addr.address)) {
      seen.add(addr.address);
      unique.push(addr);
    }
  }
  return unique;
}

type SingleDeliveryOutcome = "delivered" | "retrying" | "failed" | "disabled" | "aborted";

interface TickRun {
  result: WebhookTickResult;
  remainingBudget: number;
  pendingPromises: Set<Promise<void>>;
  onError: ((error: unknown) => void) | undefined;
}

/**
 * Background outbound webhook dispatcher.
 *
 * Never runs in the write request path: each tick enqueues new matching events into
 * `webhook_deliveries` and advances webhook cursors in one transaction, then claims and
 * delivers due head-of-line events independently per webhook in strict ascending `event_seq`
 * order so a slow or hanging receiver never blocks healthy webhooks.
 *
 * Security:
 * - Resolves DNS and validates every returned address once per attempt, then pins the HTTP(S)
 *   connection to each vetted IP in order (falling back only on pre-connect connection errors)
 *   while preserving `Host` and TLS SNI (`servername`) and re-checking the blocklist at connect
 *   time, so a DNS change between validation and connect cannot redirect to a blocked address.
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
  #shutdownController: AbortController = new AbortController();
  #stopped = false;
  #inFlightWebhooks: Set<string> = new Set();
  #claimLock: Promise<void> = Promise.resolve();
  #lastClaimedWebhookId: string | undefined;

  constructor(options: WebhookDispatcherOptions) {
    this.#webhooks = options.webhooks;
    this.#clock = options.clock;
    this.#transport = options.transport ?? sendPinnedWebhookRequest;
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

  /**
   * Runs one enqueue + delivery pass and waits for deliveries started by this pass to settle.
   * Webhooks already in-flight from an earlier pass are skipped (never double-claimed) and never
   * block healthy webhooks from being enqueued and delivered immediately.
   */
  async tick(): Promise<WebhookTickResult> {
    const run = this.#createTickRun(this.#defaultOnError);
    if (this.#stopped) return run.result;

    await this.#withClaimLock(async () => {
      if (this.#stopped) return;
      run.result.enqueued = await this.#webhooks.enqueueNewEvents();
      await this.#claimAndLaunchLocked(run);
    });

    while (run.pendingPromises.size > 0) {
      await Promise.all([...run.pendingPromises]);
    }

    return run.result;
  }

  #createTickRun(onError: ((error: unknown) => void) | undefined): TickRun {
    return {
      result: {
        enqueued: 0,
        attempted: 0,
        delivered: 0,
        retrying: 0,
        failed: 0,
        disabled: 0,
      },
      remainingBudget: this.#maxDeliveriesPerTick,
      pendingPromises: new Set(),
      onError,
    };
  }

  async #withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.#claimLock;
    let release!: () => void;
    this.#claimLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Enqueues new events and launches available per-webhook delivery workers without awaiting
   * slow/hanging receivers so background polling ticks are never blocked by a hanging webhook.
   */
  async #scheduleBackgroundTick(onError: ((error: unknown) => void) | undefined): Promise<void> {
    if (this.#stopped) return;
    const run = this.#createTickRun(onError);
    await this.#withClaimLock(async () => {
      if (this.#stopped) return;
      run.result.enqueued = await this.#webhooks.enqueueNewEvents();
      await this.#claimAndLaunchLocked(run);
    });
  }

  /**
   * Must be called while holding `#claimLock`. Claims due deliveries for webhooks not currently
   * in flight up to the remaining concurrency and per-tick budget, and starts each independently.
   */
  async #claimAndLaunchLocked(run: TickRun): Promise<void> {
    if (this.#stopped || run.remainingBudget <= 0) return;
    const availableSlots = this.#concurrency - this.#inFlightWebhooks.size;
    if (availableSlots <= 0) return;

    const limit = Math.min(availableSlots, run.remainingBudget);
    const batch = await this.#webhooks.claimDueDeliveries({
      claimLeaseMs: this.#claimLeaseMs,
      limit,
      excludeWebhookIds: this.#inFlightWebhooks,
      ...(this.#lastClaimedWebhookId !== undefined
        ? { startAfterWebhookId: this.#lastClaimedWebhookId }
        : {}),
    });

    if (batch.length === 0) return;

    const lastClaimed = batch[batch.length - 1];
    if (lastClaimed) {
      this.#lastClaimedWebhookId = lastClaimed.webhookId;
    }

    for (const item of batch) {
      // Reserve slot synchronously before releasing #claimLock so concurrency and per-webhook
      // single-flight invariants hold across concurrent ticks and worker completions.
      this.#inFlightWebhooks.add(item.webhookId);
      run.remainingBudget -= 1;
      this.#launchDelivery(item, run);
    }
  }

  #launchDelivery(item: ClaimedWebhookDelivery, run: TickRun): void {
    const task = (async () => {
      let outcome: SingleDeliveryOutcome = "aborted";
      try {
        outcome = await this.#deliverOne(item);
      } catch (error) {
        if (!this.#stopped && !isStorageClosedError(error)) {
          run.onError?.(error);
        }
        return;
      } finally {
        this.#inFlightWebhooks.delete(item.webhookId);
      }

      if (outcome !== "aborted") {
        run.result.attempted += 1;
        if (outcome === "delivered") {
          run.result.delivered += 1;
        } else if (outcome === "retrying") {
          run.result.retrying += 1;
        } else if (outcome === "failed") {
          run.result.failed += 1;
        } else if (outcome === "disabled") {
          run.result.failed += 1;
          run.result.disabled += 1;
        }
      }

      if (!this.#stopped && run.remainingBudget > 0) {
        try {
          await this.#withClaimLock(async () => {
            await this.#claimAndLaunchLocked(run);
          });
        } catch (error) {
          if (!this.#stopped && !isStorageClosedError(error)) {
            run.onError?.(error);
          }
        }
      }
    })();

    run.pendingPromises.add(task);
    void task.finally(() => {
      run.pendingPromises.delete(task);
    });
  }

  async #deliverOne(claimed: ClaimedWebhookDelivery): Promise<SingleDeliveryOutcome> {
    const shutdownSignal = this.#shutdownController.signal;
    if (this.#stopped || shutdownSignal.aborted) {
      await this.#releaseBestEffort(claimed.deliveryId);
      return "aborted";
    }

    // Resolve DNS and validate every address once per attempt, then pin connect to vetted IPs.
    let safeTarget: SafeWebhookUrlResult;
    try {
      safeTarget = await assertSafeWebhookUrl(claimed.url, {
        allowPrivate: this.#allowPrivate,
        requireHttps: claimed.channel === "slack" || claimed.channel === "discord",
        lookup: this.#lookup,
      });
    } catch (error) {
      return this.#recordFailureOutcome(
        claimed,
        formatSafeError(error, claimed.secret, claimed.url),
      );
    }

    const candidateAddresses = deduplicateAddresses(safeTarget.addresses);
    if (candidateAddresses.length === 0) {
      return this.#recordFailureOutcome(claimed, "Webhook hostname resolved to no addresses");
    }

    const rawBody = formatWebhookDeliveryBody(claimed.channel, claimed.event, {
      filterMode: claimed.filterMode,
      task: claimed.taskContext,
    });
    const timestamp = String(Math.floor(Date.parse(this.#clock.now()) / 1000));
    const signature = signWebhookPayload(claimed.secret, timestamp, rawBody);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
      [WEBHOOK_SIGNATURE_HEADER]: signature,
      [WEBHOOK_EVENT_HEADER]: claimed.event.kind,
      [WEBHOOK_DELIVERY_HEADER]: claimed.deliveryId,
      "User-Agent": "Loredesk-Webhook/0.2",
    };

    const requestController = new AbortController();
    let timedOut = false;
    const onShutdown = () => requestController.abort(new Error("Webhook dispatcher stopped"));
    if (shutdownSignal.aborted) {
      await this.#releaseBestEffort(claimed.deliveryId);
      return "aborted";
    }
    shutdownSignal.addEventListener("abort", onShutdown, { once: true });

    // Single timeout bounds the entire attempt across all fallback addresses.
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      requestController.abort(new Error(`Request timed out after ${this.#requestTimeoutMs}ms`));
    }, this.#requestTimeoutMs);
    timeoutTimer.unref?.();

    let response: WebhookTransportResponse | undefined;
    try {
      for (let i = 0; i < candidateAddresses.length; i += 1) {
        const pinnedAddress = candidateAddresses[i];
        if (!pinnedAddress) continue;
        try {
          response = await this.#transport({
            url: safeTarget.url,
            pinnedAddress,
            allowPrivate: this.#allowPrivate,
            headers,
            body: rawBody,
            signal: requestController.signal,
          });
          break;
        } catch (error) {
          const abortedOrStopped =
            shutdownSignal.aborted || this.#stopped || timedOut || requestController.signal.aborted;
          if (
            !abortedOrStopped &&
            i + 1 < candidateAddresses.length &&
            isRetryableConnectError(error)
          ) {
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if ((shutdownSignal.aborted || this.#stopped) && !timedOut) {
        await this.#releaseBestEffort(claimed.deliveryId);
        return "aborted";
      }
      const message = timedOut
        ? `Request timed out after ${this.#requestTimeoutMs}ms`
        : formatSafeError(error, claimed.secret, claimed.url);
      return this.#recordFailureOutcome(claimed, message);
    } finally {
      clearTimeout(timeoutTimer);
      shutdownSignal.removeEventListener("abort", onShutdown);
    }

    if (!response) {
      return this.#recordFailureOutcome(claimed, "Webhook hostname resolved to no addresses");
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
        redactWebhookSecret(errorMessage, claimed.secret, claimed.url),
      );
      if (outcome.webhookDisabled) return "disabled";
      return outcome.status === "failed" ? "failed" : "retrying";
    } catch (error) {
      if (isStorageClosedError(error) || this.#stopped) return "aborted";
      throw error;
    }
  }

  /**
   * Sends a single signed test delivery to `target` using the exact same SSRF checks,
   * IP-pinned transport, timeout, no-redirect policy, and secret/URL redaction as live deliveries.
   */
  async sendTest(target: WebhookTestDeliveryTarget): Promise<WebhookTestOutput> {
    let safeTarget: SafeWebhookUrlResult;
    try {
      safeTarget = await assertSafeWebhookUrl(target.url, {
        allowPrivate: this.#allowPrivate,
        requireHttps: target.channel === "slack" || target.channel === "discord",
        lookup: this.#lookup,
      });
    } catch (error) {
      return {
        ok: false,
        error: formatSafeError(error, target.secret, target.url),
      };
    }

    const candidateAddresses = deduplicateAddresses(safeTarget.addresses);
    if (candidateAddresses.length === 0) {
      return { ok: false, error: "Webhook hostname resolved to no addresses" };
    }

    const now = this.#clock.now();
    const rawBody = formatWebhookTestBody(target.channel, target.id, now);
    const timestamp = String(Math.floor(Date.parse(now) / 1000));
    const signature = signWebhookPayload(target.secret, timestamp, rawBody);
    const deliveryId = generateWebhookDeliveryId();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
      [WEBHOOK_SIGNATURE_HEADER]: signature,
      [WEBHOOK_EVENT_HEADER]: "webhook.test",
      [WEBHOOK_DELIVERY_HEADER]: deliveryId,
      "User-Agent": "Loredesk-Webhook/0.2",
    };

    const requestController = new AbortController();
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      requestController.abort(new Error(`Request timed out after ${this.#requestTimeoutMs}ms`));
    }, this.#requestTimeoutMs);
    timeoutTimer.unref?.();

    let response: WebhookTransportResponse | undefined;
    try {
      for (let i = 0; i < candidateAddresses.length; i += 1) {
        const pinnedAddress = candidateAddresses[i];
        if (!pinnedAddress) continue;
        try {
          response = await this.#transport({
            url: safeTarget.url,
            pinnedAddress,
            allowPrivate: this.#allowPrivate,
            headers,
            body: rawBody,
            signal: requestController.signal,
          });
          break;
        } catch (error) {
          if (
            !timedOut &&
            !requestController.signal.aborted &&
            i + 1 < candidateAddresses.length &&
            isRetryableConnectError(error)
          ) {
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      const message = timedOut
        ? `Request timed out after ${this.#requestTimeoutMs}ms`
        : formatSafeError(error, target.secret, target.url);
      return { ok: false, error: message };
    } finally {
      clearTimeout(timeoutTimer);
    }

    if (!response) {
      return { ok: false, error: "Webhook hostname resolved to no addresses" };
    }

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: response.status };
    }

    const reason =
      response.status >= 300 && response.status < 400
        ? `Redirect not followed (HTTP ${response.status})`
        : `HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      error: redactWebhookSecret(reason, target.secret, target.url),
    };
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
    let scheduling = false;

    const timer = setInterval(() => {
      if (scheduling || this.#stopped) return;
      scheduling = true;
      void this.#scheduleBackgroundTick(onError)
        .catch((error: unknown) => {
          if (this.#stopped || isStorageClosedError(error)) return;
          onError?.(error);
        })
        .finally(() => {
          scheduling = false;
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
