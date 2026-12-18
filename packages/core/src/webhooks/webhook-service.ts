import {
  type AclRule,
  createAclView,
  createEventAclContext,
  type EventAclContext,
  hasReadRestrictions,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import { EVENT_KINDS } from "../contracts/common.js";
import { WEBHOOK_SECRET_MAX_LENGTH, WEBHOOK_SECRET_MIN_LENGTH } from "../contracts/webhooks.js";
import { LoredeskError } from "../errors.js";
import { cryptoRandomBytes, parseActorId, type RandomBytes } from "../ids.js";
import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { generateWebhookDeliveryId, generateWebhookId, generateWebhookSecret } from "./signing.js";
import { assertSafeWebhookUrl, defaultWebhookDnsLookup, type WebhookDnsLookup } from "./ssrf.js";

/** Exponential backoff delays between retry attempts (5s, 30s, 2m, 10m, 1h, 2h, 4h). */
export const DEFAULT_WEBHOOK_BACKOFF_MS: readonly number[] = [
  5_000, 30_000, 120_000, 600_000, 3_600_000, 7_200_000, 14_400_000,
];

/** Maximum total delivery attempts per event before marking the delivery permanently failed. */
export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 8;

/** Consecutive permanently-failed deliveries before auto-disabling a webhook. */
export const DEFAULT_WEBHOOK_MAX_CONSECUTIVE_FAILURES = 3;

/** Lease timeout before a crashed worker's `delivering` claim is reclaimed. */
export const DEFAULT_WEBHOOK_CLAIM_LEASE_MS = 60_000;

const MAX_ERROR_LENGTH = 500;
const VALID_KINDS = new Set<string>(["*", ...EVENT_KINDS]);

export interface WebhookServiceOptions {
  storage: Storage;
  clock: Clock;
  random?: RandomBytes;
  /** Opt-in to allow loopback/private webhook targets (LOREDESK_WEBHOOK_ALLOW_PRIVATE=1). */
  allowPrivate?: boolean;
  /** Injectable DNS resolver for SSRF validation. */
  lookup?: WebhookDnsLookup;
  /** Backoff schedule in milliseconds between retry attempts. */
  backoffMs?: readonly number[];
  /** Maximum total delivery attempts per event (default 8). */
  maxAttempts?: number;
  /** Consecutive failed deliveries before disabling the webhook (default 3). */
  maxConsecutiveFailures?: number;
}

export interface WebhookCreateInput {
  url: string;
  kinds?: readonly string[];
  secret?: string;
}

export interface WebhookCreateResult {
  id: string;
  url: string;
  kinds: string[];
  created_at: string;
  secret: string;
}

export interface WebhookSummary {
  id: string;
  url: string;
  kinds: string[];
  created_by: string;
  created_at: string;
  disabled: boolean;
  disabled_at?: string;
  disabled_reason?: string;
  consecutive_failures: number;
  last_error?: string;
}

export interface WebhookDeleteResult {
  id: string;
  deleted: true;
}

export interface WebhookEventPayload {
  seq: number;
  at: string;
  kind: string;
  actor: string | null;
  concept_id: string | null;
  payload: Record<string, unknown>;
}

export interface ClaimedWebhookDelivery {
  deliveryId: string;
  webhookId: string;
  url: string;
  secret: string;
  eventSeq: number;
  attempts: number;
  event: WebhookEventPayload;
}

export type WebhookDeliveryStatus = "pending" | "delivering" | "delivered" | "failed";

export interface WebhookDeliveryRecord {
  id: string;
  webhook_id: string;
  event_seq: number;
  attempts: number;
  next_attempt_at: string;
  status: WebhookDeliveryStatus;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface RecordFailureResult {
  status: "pending" | "failed";
  attempts: number;
  nextAttemptAt?: string;
  webhookDisabled: boolean;
}

interface WebhookListRow {
  id: string;
  url: string;
  kinds: string;
  created_by: string;
  created_at: string;
  disabled: number;
  disabled_at: string | null;
  disabled_reason: string | null;
  consecutive_failures: number;
  last_error: string | null;
}

interface EventRow {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: string;
}

function assertHumanActor(actor: string): { id: string; slug: string } {
  const ref = parseActorId(actor);
  if (ref.kind !== "human") {
    throw new LoredeskError("FORBIDDEN", "Only human actors may manage webhooks", {
      actor: ref.id,
    });
  }
  return { id: ref.id, slug: ref.slug };
}

function validateAndNormalizeKinds(rawKinds: readonly string[] | undefined): string[] {
  if (rawKinds === undefined) return ["*"];
  if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
    throw new LoredeskError("INVALID_INPUT", "Webhook kinds must be a non-empty list");
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const kind of rawKinds) {
    if (typeof kind !== "string" || !VALID_KINDS.has(kind)) {
      throw new LoredeskError("INVALID_INPUT", `Unknown webhook event kind: '${String(kind)}'`, {
        kind,
      });
    }
    if (!seen.has(kind)) {
      seen.add(kind);
      unique.push(kind);
    }
  }
  return unique;
}

function parseKindsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // Fallback to wildcard if malformed.
  }
  return ["*"];
}

function parseEventPayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object.
  }
  return {};
}

export function webhookMatchesKind(kinds: readonly string[], eventKind: string): boolean {
  return kinds.includes("*") || kinds.includes(eventKind);
}

/** Redacts any occurrence of a webhook signing secret from an error/status string. */
export function redactWebhookSecret(message: string, secret: string | undefined): string {
  if (!secret || secret.length === 0) return message;
  let result = message.split(secret).join("[REDACTED]");
  const compactSecret = secret.replace(/\s+/g, " ").trim();
  if (compactSecret !== "" && compactSecret !== secret) {
    result = result.split(compactSecret).join("[REDACTED]");
  }
  return result;
}

function sanitizeErrorMessage(message: string, secret?: string): string {
  const redacted = redactWebhookSecret(message, secret);
  const compact = redactWebhookSecret(redacted.replace(/\s+/g, " ").trim(), secret);
  if (compact === "") return "Delivery failed";
  return compact.length > MAX_ERROR_LENGTH
    ? `${compact.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : compact;
}

function rowToWebhookSummary(row: WebhookListRow): WebhookSummary {
  const summary: WebhookSummary = {
    id: row.id,
    url: row.url,
    kinds: parseKindsJson(row.kinds),
    created_by: row.created_by,
    created_at: row.created_at,
    disabled: row.disabled === 1,
    consecutive_failures: row.consecutive_failures,
  };
  if (row.disabled_at !== null) summary.disabled_at = row.disabled_at;
  if (row.disabled_reason !== null) summary.disabled_reason = row.disabled_reason;
  if (row.last_error !== null) summary.last_error = row.last_error;
  return summary;
}

/**
 * Core webhook management and durable delivery state machine.
 *
 * Security & visibility notes:
 * - Only `human:*` actors may register, list, re-enable, or delete webhooks.
 * - Signing secrets are returned ONLY once on registration and never exposed by `list()`.
 * - Webhook URLs are SSRF-validated at registration and re-validated on every delivery attempt.
 * - Draft visibility: webhooks are registered by a human operator, so deliveries reflect what
 *   authenticated actors see (payloads may reference draft concepts).
 * - Path-prefix ACL (D8): deliveries are filtered at send/claim time using the current ACL of
 *   `webhooks.created_by`. Events for concepts the creator cannot read (including D3 task-project
 *   inheritance and tombstone history) are skipped without HTTP by marking the delivery row
 *   `delivered` with `last_error = NULL` (reusing the existing `014_webhooks` status constraint),
 *   without counting as failures or disabling the webhook. Visible event payloads have hidden
 *   concept references stripped; creators with no read-restrictive ACL rows receive unchanged payloads.
 */
export class WebhookService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #random: RandomBytes;
  readonly #allowPrivate: boolean;
  readonly #lookup: WebhookDnsLookup;
  readonly #backoffMs: readonly number[];
  readonly #maxAttempts: number;
  readonly #maxConsecutiveFailures: number;

  constructor(options: WebhookServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#random = options.random ?? cryptoRandomBytes;
    this.#allowPrivate = options.allowPrivate ?? false;
    this.#lookup = options.lookup ?? defaultWebhookDnsLookup;
    this.#backoffMs =
      options.backoffMs && options.backoffMs.length > 0
        ? options.backoffMs
        : DEFAULT_WEBHOOK_BACKOFF_MS;
    this.#maxAttempts = Math.max(
      1,
      Math.trunc(options.maxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS),
    );
    this.#maxConsecutiveFailures = Math.max(
      1,
      Math.trunc(options.maxConsecutiveFailures ?? DEFAULT_WEBHOOK_MAX_CONSECUTIVE_FAILURES),
    );
  }

  /** Whether loopback/private webhook targets are allowed for this desk. */
  get allowPrivate(): boolean {
    return this.#allowPrivate;
  }

  /** DNS lookup function used for SSRF validation. */
  get lookup(): WebhookDnsLookup {
    return this.#lookup;
  }

  /** Throws `FORBIDDEN` unless `actor` is a `human:*` actor. */
  assertCanManage(actor: string): void {
    assertHumanActor(actor);
  }

  /**
   * Registers a new outbound webhook (humans only).
   * Returns the signing secret ONCE; subsequent `list()` calls never include secrets.
   * Cursor starts at the current `MAX(events.seq)` so only future events are delivered.
   */
  async register(actor: string, input: WebhookCreateInput): Promise<WebhookCreateResult> {
    const human = assertHumanActor(actor);
    const kinds = validateAndNormalizeKinds(input.kinds);

    if (input.secret !== undefined) {
      if (
        typeof input.secret !== "string" ||
        input.secret.trim().length === 0 ||
        input.secret.length < WEBHOOK_SECRET_MIN_LENGTH ||
        input.secret.length > WEBHOOK_SECRET_MAX_LENGTH
      ) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Webhook secret must be a non-empty string (${WEBHOOK_SECRET_MIN_LENGTH}-${WEBHOOK_SECRET_MAX_LENGTH} characters)`,
        );
      }
    }

    const { url } = await assertSafeWebhookUrl(input.url, {
      allowPrivate: this.#allowPrivate,
      lookup: this.#lookup,
    });
    const normalizedUrl = url.href;
    const secret = input.secret ?? generateWebhookSecret(this.#random);
    const id = generateWebhookId(this.#random);
    const now = this.#clock.now();

    await this.#storage.transaction(async (tx) => {
      // Ensure actor exists in local mode where human:local may not have been inserted yet.
      const existingActor = await tx.get<{ id: string }>("SELECT id FROM actors WHERE id = ?", [
        human.id,
      ]);
      if (!existingActor) {
        await tx.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, 'human', ?, ?)", [
          human.id,
          human.slug,
          now,
        ]);
      }

      const maxRow = await tx.get<{ max_seq: number }>(
        "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events",
      );
      const startSeq = maxRow?.max_seq ?? 0;

      await tx.run(
        `INSERT INTO webhooks
           (id, url, secret, kinds, created_by, created_at, disabled, consecutive_failures, last_delivered_seq)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        [id, normalizedUrl, secret, JSON.stringify(kinds), human.id, now, startSeq],
      );
    });

    return {
      id,
      url: normalizedUrl,
      kinds,
      created_at: now,
      secret,
    };
  }

  /**
   * Lists registered webhooks (humans only). Never includes signing secrets.
   */
  async list(actor: string): Promise<WebhookSummary[]> {
    assertHumanActor(actor);
    const rows = await this.#storage.all<WebhookListRow>(
      `SELECT id, url, kinds, created_by, created_at, disabled, disabled_at,
              disabled_reason, consecutive_failures, last_error
       FROM webhooks
       ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(rowToWebhookSummary);
  }

  /**
   * Re-enables a disabled webhook (humans only).
   * When the webhook is already enabled, this is a strict no-op: delivery state (`attempts`,
   * `next_attempt_at`, pending/failed deliveries) and `consecutive_failures` are preserved untouched.
   * When disabled, resets `disabled = 0`, clears `disabled_at` / `disabled_reason`, resets
   * `consecutive_failures = 0`, resets all `failed` and `pending` deliveries back to
   * `pending` with `attempts = 0` and `next_attempt_at = now`, and enqueues any matching
   * events with `events.seq > last_delivered_seq` so delivery resumes strictly in ascending
   * `seq` order from the oldest undelivered event with no skipped events.
   * Returns the updated summary (never includes the signing secret).
   */
  async enable(actor: string, id: string): Promise<WebhookSummary> {
    assertHumanActor(actor);
    if (typeof id !== "string" || id.trim() === "") {
      throw new LoredeskError("NOT_FOUND", "Webhook not found");
    }
    const now = this.#clock.now();

    return this.#storage.transaction(async (tx) => {
      const existing = await tx.get<WebhookListRow & { last_delivered_seq: number }>(
        `SELECT id, url, kinds, created_by, created_at, disabled, disabled_at,
                disabled_reason, consecutive_failures, last_error, last_delivered_seq
         FROM webhooks
         WHERE id = ?`,
        [id],
      );
      if (!existing) {
        throw new LoredeskError("NOT_FOUND", `Webhook '${id}' not found`, { id });
      }

      if (existing.disabled === 0) {
        return rowToWebhookSummary(existing);
      }

      await tx.run(
        `UPDATE webhooks
         SET disabled = 0, disabled_at = NULL, disabled_reason = NULL, consecutive_failures = 0
         WHERE id = ?`,
        [id],
      );

      await tx.run(
        `UPDATE webhook_deliveries
         SET status = 'pending', attempts = 0, next_attempt_at = ?, claimed_at = NULL, updated_at = ?
         WHERE webhook_id = ? AND status IN ('failed', 'pending')`,
        [now, now, id],
      );

      // Catch up any matching events emitted while the webhook was disabled (or not yet scanned).
      const kinds = parseKindsJson(existing.kinds);
      let cursor = existing.last_delivered_seq;
      const chunkSize = 500;
      while (true) {
        const events = await tx.all<{ seq: number; kind: string }>(
          "SELECT seq, kind FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
          [cursor, chunkSize],
        );
        if (events.length === 0) break;
        for (const ev of events) {
          if (ev.seq > cursor) cursor = ev.seq;
          if (!webhookMatchesKind(kinds, ev.kind)) continue;
          // ACL filtering runs at send/claim time (claimDueDeliveries) per D8 so creator ACL
          // changes apply immediately to queued and retried deliveries.
          const deliveryId = generateWebhookDeliveryId(this.#random);
          await tx.run(
            `INSERT INTO webhook_deliveries
               (id, webhook_id, event_seq, attempts, next_attempt_at, status, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?, 'pending', ?, ?)
             ON CONFLICT ${onConflictTarget(tx.dialect, "webhook_id", "event_seq")} DO NOTHING`,
            [deliveryId, existing.id, ev.seq, now, now, now],
          );
        }
        if (events.length < chunkSize) break;
      }

      if (cursor > existing.last_delivered_seq) {
        await tx.run(
          "UPDATE webhooks SET last_delivered_seq = ? WHERE id = ? AND last_delivered_seq < ?",
          [cursor, existing.id, cursor],
        );
      }

      const updated = await tx.get<WebhookListRow>(
        `SELECT id, url, kinds, created_by, created_at, disabled, disabled_at,
                disabled_reason, consecutive_failures, last_error
         FROM webhooks
         WHERE id = ?`,
        [id],
      );
      if (!updated) {
        throw new LoredeskError("NOT_FOUND", `Webhook '${id}' not found`, { id });
      }
      return rowToWebhookSummary(updated);
    });
  }

  /**
   * Removes a webhook registration and its pending delivery rows (humans only).
   * Configuration removal (not concept history). Throws `NOT_FOUND` for unknown ids.
   */
  async remove(actor: string, id: string): Promise<WebhookDeleteResult> {
    assertHumanActor(actor);
    if (typeof id !== "string" || id.trim() === "") {
      throw new LoredeskError("NOT_FOUND", "Webhook not found");
    }
    const deleted = await this.#storage.transaction(async (tx) => {
      await tx.run("DELETE FROM webhook_deliveries WHERE webhook_id = ?", [id]);
      const result = await tx.run("DELETE FROM webhooks WHERE id = ?", [id]);
      return result.changes;
    });
    if (deleted === 0) {
      throw new LoredeskError("NOT_FOUND", `Webhook '${id}' not found`, { id });
    }
    return { id, deleted: true };
  }

  /**
   * Enqueues matching events with `events.seq > webhooks.last_delivered_seq` into
   * `webhook_deliveries` and advances each enabled webhook's cursor atomically in one transaction.
   */
  async enqueueNewEvents(batchLimit = 500): Promise<number> {
    const limit = Math.max(1, Math.trunc(batchLimit));
    const now = this.#clock.now();

    return this.#storage.transaction(async (tx) => {
      const webhooks = await tx.all<{ id: string; kinds: string; last_delivered_seq: number }>(
        "SELECT id, kinds, last_delivered_seq FROM webhooks WHERE disabled = 0 ORDER BY id ASC",
      );
      const firstWebhook = webhooks[0];
      if (!firstWebhook) return 0;

      let minCursor = firstWebhook.last_delivered_seq;
      for (const wh of webhooks) {
        if (wh.last_delivered_seq < minCursor) minCursor = wh.last_delivered_seq;
      }

      const events = await tx.all<{ seq: number; kind: string }>(
        "SELECT seq, kind FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        [minCursor, limit],
      );
      if (events.length === 0) return 0;

      let enqueued = 0;
      for (const wh of webhooks) {
        const kinds = parseKindsJson(wh.kinds);
        let newCursor = wh.last_delivered_seq;

        for (const ev of events) {
          if (ev.seq <= wh.last_delivered_seq) continue;
          if (ev.seq > newCursor) newCursor = ev.seq;
          if (!webhookMatchesKind(kinds, ev.kind)) continue;

          // ACL filtering runs at send/claim time (claimDueDeliveries) per D8 so creator ACL
          // changes apply immediately to queued and retried deliveries.
          const deliveryId = generateWebhookDeliveryId(this.#random);
          const inserted = await tx.run(
            `INSERT INTO webhook_deliveries
               (id, webhook_id, event_seq, attempts, next_attempt_at, status, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?, 'pending', ?, ?)
             ON CONFLICT ${onConflictTarget(tx.dialect, "webhook_id", "event_seq")} DO NOTHING`,
            [deliveryId, wh.id, ev.seq, now, now, now],
          );
          if (inserted.changes > 0) enqueued += 1;
        }

        if (newCursor > wh.last_delivered_seq) {
          await tx.run(
            "UPDATE webhooks SET last_delivered_seq = ? WHERE id = ? AND last_delivered_seq < ?",
            [newCursor, wh.id, newCursor],
          );
        }
      }

      return enqueued;
    });
  }

  /**
   * Atomically claims at most one due delivery per enabled webhook (strictly head-of-line by
   * ascending `event_seq`, so later events wait while an earlier event is pending retry or
   * currently in-flight). Uses a conditional UPDATE so concurrent workers cannot double-deliver.
   */
  async claimDueDeliveries(options?: {
    claimLeaseMs?: number;
    limit?: number;
    excludeWebhookIds?: Iterable<string>;
    startAfterWebhookId?: string;
  }): Promise<ClaimedWebhookDelivery[]> {
    const claimLeaseMs = Math.max(
      1_000,
      Math.trunc(options?.claimLeaseMs ?? DEFAULT_WEBHOOK_CLAIM_LEASE_MS),
    );
    const limit = Math.max(1, Math.trunc(options?.limit ?? 50));
    const excluded =
      options?.excludeWebhookIds !== undefined ? new Set(options.excludeWebhookIds) : undefined;
    const startAfterWebhookId = options?.startAfterWebhookId;
    const now = this.#clock.now();
    const staleBefore = new Date(Date.parse(now) - claimLeaseMs).toISOString();

    return this.#storage.transaction(async (tx) => {
      const webhooks = await tx.all<{
        id: string;
        url: string;
        secret: string;
        created_by: string;
      }>("SELECT id, url, secret, created_by FROM webhooks WHERE disabled = 0 ORDER BY id ASC");
      let orderedWebhooks = webhooks;
      if (startAfterWebhookId !== undefined) {
        const startIndex = webhooks.findIndex((wh) => wh.id > startAfterWebhookId);
        if (startIndex > 0) {
          orderedWebhooks = [...webhooks.slice(startIndex), ...webhooks.slice(0, startIndex)];
        }
      }
      // Load creator ACL views fresh per claim pass so ACL changes apply immediately (including
      // to pending retries), memoized within this transaction for webhooks sharing a creator.
      const creatorEventAclCache = new Map<string, EventAclContext | null>();
      const getCreatorEventAcl = async (creator: string): Promise<EventAclContext | null> => {
        if (creatorEventAclCache.has(creator)) {
          return creatorEventAclCache.get(creator) ?? null;
        }
        const rules = await tx.all<AclRule>(
          "SELECT actor, prefix, access FROM acl WHERE actor = ? ORDER BY prefix ASC",
          [creator],
        );
        const view = rules.length > 0 ? createAclView(creator, rules) : null;
        const ctx = hasReadRestrictions(view) ? await createEventAclContext(tx, view) : null;
        creatorEventAclCache.set(creator, ctx);
        return ctx;
      };
      const claimed: ClaimedWebhookDelivery[] = [];

      for (const wh of orderedWebhooks) {
        if (claimed.length >= limit) break;
        if (excluded?.has(wh.id)) continue;

        while (true) {
          // Inspect ONLY the earliest uncompleted delivery for this webhook to preserve ordering.
          const head = await tx.get<{
            id: string;
            event_seq: number;
            attempts: number;
            status: string;
            next_attempt_at: string;
            claimed_at: string | null;
          }>(
            `SELECT id, event_seq, attempts, status, next_attempt_at, claimed_at
             FROM webhook_deliveries
             WHERE webhook_id = ? AND status IN ('pending', 'delivering')
             ORDER BY event_seq ASC
             LIMIT 1`,
            [wh.id],
          );

          if (!head) break;

          const isDuePending = head.status === "pending" && head.next_attempt_at <= now;
          const isStaleClaim =
            head.status === "delivering" &&
            (head.claimed_at === null || head.claimed_at <= staleBefore);
          if (!isDuePending && !isStaleClaim) {
            // Earlier event is waiting for retry backoff or actively in flight: hold later events.
            break;
          }

          const claimRes = await tx.run(
            `UPDATE webhook_deliveries
             SET status = 'delivering', claimed_at = ?, updated_at = ?
             WHERE id = ?
               AND (
                 (status = 'pending' AND next_attempt_at <= ?)
                 OR (status = 'delivering' AND (claimed_at IS NULL OR claimed_at <= ?))
               )`,
            [now, now, head.id, now, staleBefore],
          );
          if (claimRes.changes !== 1) break;

          const eventRow = await tx.get<EventRow>(
            "SELECT seq, at, actor, kind, concept_id, payload FROM events WHERE seq = ?",
            [head.event_seq],
          );
          if (!eventRow) {
            // Defensive: should never happen because of FK, mark failed so queue never stalls.
            await tx.run(
              "UPDATE webhook_deliveries SET status = 'failed', last_error = ?, claimed_at = NULL, updated_at = ? WHERE id = ?",
              ["Referenced event missing", now, head.id],
            );
            break;
          }

          const rawPayload = parseEventPayload(eventRow.payload);
          const creatorAcl = await getCreatorEventAcl(wh.created_by);
          let effectivePayload = rawPayload;
          if (creatorAcl !== null) {
            const sanitized = await creatorAcl.sanitizeEventPayload(
              eventRow.kind,
              eventRow.concept_id,
              rawPayload,
            );
            if (sanitized === undefined) {
              // Event is unreadable by webhooks.created_by (D8): skip without HTTP by reusing
              // status='delivered' and last_error=NULL (keeping migration 014 unchanged), without
              // incrementing failures or disabling the webhook, then advance to the next queued event.
              await tx.run(
                `UPDATE webhook_deliveries
                 SET status = 'delivered', last_error = NULL, claimed_at = NULL, updated_at = ?
                 WHERE id = ?`,
                [now, head.id],
              );
              continue;
            }
            effectivePayload = sanitized;
          }

          claimed.push({
            deliveryId: head.id,
            webhookId: wh.id,
            url: wh.url,
            secret: wh.secret,
            eventSeq: head.event_seq,
            attempts: head.attempts,
            event: {
              seq: eventRow.seq,
              at: eventRow.at,
              kind: eventRow.kind,
              actor: eventRow.actor,
              concept_id: eventRow.concept_id,
              payload: effectivePayload,
            },
          });
          break;
        }
      }

      return claimed;
    });
  }

  /** Releases an in-flight claim on clean shutdown so restart retries immediately. */
  async releaseClaim(deliveryId: string): Promise<void> {
    const now = this.#clock.now();
    await this.#storage.run(
      `UPDATE webhook_deliveries
       SET status = 'pending', claimed_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'delivering'`,
      [now, deliveryId],
    );
  }

  /** Marks a claimed delivery as delivered and resets the webhook's consecutive failure counter. */
  async recordDeliverySuccess(deliveryId: string, webhookId: string): Promise<void> {
    const now = this.#clock.now();
    await this.#storage.transaction(async (tx) => {
      await tx.run(
        `UPDATE webhook_deliveries
         SET status = 'delivered', attempts = attempts + 1, last_error = NULL,
             claimed_at = NULL, updated_at = ?
         WHERE id = ?`,
        [now, deliveryId],
      );
      await tx.run("UPDATE webhooks SET consecutive_failures = 0, last_error = NULL WHERE id = ?", [
        webhookId,
      ]);
    });
  }

  /**
   * Records a failed delivery attempt: schedules exponential backoff retry while below
   * `maxAttempts`, or permanently fails the delivery and increments `consecutive_failures`
   * (disabling the webhook once `maxConsecutiveFailures` is reached).
   */
  async recordDeliveryFailure(
    deliveryId: string,
    webhookId: string,
    errorMessage: string,
  ): Promise<RecordFailureResult> {
    const now = this.#clock.now();

    return this.#storage.transaction(async (tx) => {
      const row = await tx.get<{ attempts: number }>(
        "SELECT attempts FROM webhook_deliveries WHERE id = ?",
        [deliveryId],
      );
      if (!row) {
        return { status: "failed", attempts: 0, webhookDisabled: false };
      }

      const wh = await tx.get<{ secret: string; consecutive_failures: number }>(
        "SELECT secret, consecutive_failures FROM webhooks WHERE id = ?",
        [webhookId],
      );
      const sanitized = sanitizeErrorMessage(errorMessage, wh?.secret);

      const nextAttempts = row.attempts + 1;
      if (nextAttempts < this.#maxAttempts) {
        const delayMs =
          this.#backoffMs[Math.min(nextAttempts - 1, this.#backoffMs.length - 1)] ?? 3_600_000;
        const nextAttemptAt = new Date(Date.parse(now) + delayMs).toISOString();
        await tx.run(
          `UPDATE webhook_deliveries
           SET status = 'pending', attempts = ?, next_attempt_at = ?, last_error = ?,
               claimed_at = NULL, updated_at = ?
           WHERE id = ?`,
          [nextAttempts, nextAttemptAt, sanitized, now, deliveryId],
        );
        await tx.run("UPDATE webhooks SET last_error = ? WHERE id = ?", [sanitized, webhookId]);
        return {
          status: "pending",
          attempts: nextAttempts,
          nextAttemptAt,
          webhookDisabled: false,
        };
      }

      await tx.run(
        `UPDATE webhook_deliveries
         SET status = 'failed', attempts = ?, last_error = ?, claimed_at = NULL, updated_at = ?
         WHERE id = ?`,
        [nextAttempts, sanitized, now, deliveryId],
      );

      if (!wh) {
        return { status: "failed", attempts: nextAttempts, webhookDisabled: false };
      }

      const nextConsecutive = wh.consecutive_failures + 1;
      const shouldDisable = nextConsecutive >= this.#maxConsecutiveFailures;
      if (shouldDisable) {
        const reason = sanitizeErrorMessage(
          `Disabled after ${nextConsecutive} consecutive failed deliveries: ${sanitized}`,
          wh.secret,
        );
        await tx.run(
          `UPDATE webhooks
           SET consecutive_failures = ?, last_error = ?, disabled = 1,
               disabled_at = ?, disabled_reason = ?
           WHERE id = ?`,
          [nextConsecutive, sanitized, now, reason, webhookId],
        );
      } else {
        await tx.run("UPDATE webhooks SET consecutive_failures = ?, last_error = ? WHERE id = ?", [
          nextConsecutive,
          sanitized,
          webhookId,
        ]);
      }

      return {
        status: "failed",
        attempts: nextAttempts,
        webhookDisabled: shouldDisable,
      };
    });
  }

  /** Lists delivery queue rows for a webhook (diagnostic / test helper). */
  async listDeliveries(webhookId: string, limit = 100): Promise<WebhookDeliveryRecord[]> {
    const capped = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = await this.#storage.all<{
      id: string;
      webhook_id: string;
      event_seq: number;
      attempts: number;
      next_attempt_at: string;
      status: WebhookDeliveryStatus;
      last_error: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, webhook_id, event_seq, attempts, next_attempt_at, status,
              last_error, created_at, updated_at
       FROM webhook_deliveries
       WHERE webhook_id = ?
       ORDER BY event_seq ASC
       LIMIT ?`,
      [webhookId, capped],
    );
    return rows.map((row) => {
      const item: WebhookDeliveryRecord = {
        id: row.id,
        webhook_id: row.webhook_id,
        event_seq: row.event_seq,
        attempts: row.attempts,
        next_attempt_at: row.next_attempt_at,
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
      if (row.last_error !== null) item.last_error = row.last_error;
      return item;
    });
  }
}
