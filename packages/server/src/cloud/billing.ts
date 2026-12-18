import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CloudControlPlane } from "./control-plane.js";
import {
  type CloudPlanId,
  type CloudSubscriptionStatus,
  isCloudPlanId,
  isCloudSubscriptionStatus,
} from "./plans.js";

const DEFAULT_STRIPE_TOLERANCE_SECONDS = 300;
const DEFAULT_STRIPE_API_BASE_URL = "https://api.stripe.com";
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d+$/;

/**
 * Runtime-injected mapping from Cloud plan tiers to billing provider Price IDs.
 * Price IDs and billing amounts are never hardcoded in source control.
 */
export interface BillingPriceMap {
  readonly starter?: string;
  readonly premium?: string;
  readonly team?: string;
  readonly enterprise?: string;
}

export interface BillingCheckoutRequest {
  readonly accountId: string;
  readonly email: string;
  readonly plan: CloudPlanId;
  readonly successUrl: string;
  readonly cancelUrl: string;
  readonly providerCustomerId?: string | null;
  readonly quantity?: number;
}

export interface BillingCheckoutSession {
  readonly sessionId: string;
  readonly url: string;
  readonly provider: string;
}

export interface BillingPortalRequest {
  readonly providerCustomerId: string;
  readonly returnUrl: string;
}

export interface BillingPortalSession {
  readonly sessionId: string;
  readonly url: string;
  readonly provider: string;
}

export interface NormalizedBillingWebhookEvent {
  readonly provider: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly accountId?: string;
  readonly providerCustomerId?: string;
  readonly providerSubscriptionId?: string;
  readonly plan?: CloudPlanId;
  readonly status?: CloudSubscriptionStatus;
  readonly seatLimit?: number | null;
  readonly trialEndsAt?: string | null;
  readonly currentPeriodEnd?: string | null;
  readonly cancelAtPeriodEnd?: boolean;
}

export type BillingWebhookErrorCode =
  "INVALID_SIGNATURE" | "TIMESTAMP_OUT_OF_TOLERANCE" | "INVALID_PAYLOAD" | "UNSUPPORTED_CONFIG";

/** Error thrown when webhook signature verification or payload parsing fails. */
export class BillingWebhookError extends Error {
  readonly status: 400 | 401;
  readonly code: BillingWebhookErrorCode;

  constructor(status: 400 | 401, code: BillingWebhookErrorCode, message: string) {
    super(message);
    this.name = "BillingWebhookError";
    this.status = status;
    this.code = code;
  }
}

export interface BillingProvider {
  readonly name: string;
  readonly signatureHeaderName?: string;
  verifyAndParseWebhook(input: {
    readonly rawBody: string;
    readonly signatureHeader: string | null | undefined;
    readonly nowMs?: number;
  }): NormalizedBillingWebhookEvent;
  createCheckoutSession?(input: BillingCheckoutRequest): Promise<BillingCheckoutSession>;
  createPortalSession?(input: BillingPortalRequest): Promise<BillingPortalSession>;
}

export interface StripeBillingProviderOptions {
  readonly webhookSecret: string;
  /** Runtime-injected mapping from Cloud plan tier to Stripe Price ID. */
  readonly priceIds?: BillingPriceMap;
  /** Maximum clock skew / replay window in seconds (default 300). */
  readonly toleranceSeconds?: number;
  /** Optional Stripe secret API key enabling Checkout and Billing Portal session creation. */
  readonly apiKey?: string;
  /** Optional Stripe API base URL override (defaults to `https://api.stripe.com`). */
  readonly apiBaseUrl?: string;
  /** Optional custom `fetch` implementation for testing or Worker runtimes. */
  readonly fetchImpl?: typeof fetch;
}

export interface SignStripeWebhookPayloadInput {
  readonly rawBody: string;
  readonly webhookSecret: string;
  readonly timestampSeconds: number;
}

export interface VerifyStripeWebhookSignatureInput {
  readonly rawBody: string;
  readonly signatureHeader: string | null | undefined;
  readonly webhookSecret: string;
  readonly toleranceSeconds?: number;
  readonly nowMs?: number;
}

/**
 * Generates a Stripe-compatible `Stripe-Signature` header (`t=<sec>,v1=<hex-hmac-sha256>`).
 */
export function signStripeWebhookPayload(input: SignStripeWebhookPayloadInput): string {
  if (!input.webhookSecret) {
    throw new RangeError("webhookSecret must be a non-empty string.");
  }
  if (!Number.isSafeInteger(input.timestampSeconds) || input.timestampSeconds < 0) {
    throw new RangeError("timestampSeconds must be a non-negative integer.");
  }
  const signedPayload = `${input.timestampSeconds}.${input.rawBody}`;
  const digest = createHmac("sha256", input.webhookSecret)
    .update(signedPayload, "utf8")
    .digest("hex");
  return `t=${input.timestampSeconds},v1=${digest}`;
}

/**
 * Verifies a Stripe-compatible `Stripe-Signature` header using HMAC-SHA256 and constant-time comparison.
 * Rejects missing/malformed headers, timestamps outside `toleranceSeconds` (default 300s), and invalid signatures.
 */
export function verifyStripeWebhookSignature(input: VerifyStripeWebhookSignatureInput): {
  readonly timestampSeconds: number;
} {
  if (!input.webhookSecret) {
    throw new BillingWebhookError(
      401,
      "INVALID_SIGNATURE",
      "Webhook signing secret is not configured.",
    );
  }
  if (typeof input.signatureHeader !== "string" || input.signatureHeader.trim() === "") {
    throw new BillingWebhookError(401, "INVALID_SIGNATURE", "Missing Stripe-Signature header.");
  }

  let timestampSeconds: number | undefined;
  const v1Signatures: string[] = [];

  for (const rawPart of input.signatureHeader.split(",")) {
    const part = rawPart.trim();
    if (part === "") continue;
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      throw new BillingWebhookError(401, "INVALID_SIGNATURE", "Malformed Stripe-Signature header.");
    }
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();

    if (key === "t") {
      if (!DIGITS_RE.test(value)) {
        throw new BillingWebhookError(401, "INVALID_SIGNATURE", "Invalid signature timestamp.");
      }
      const parsed = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsed)) {
        throw new BillingWebhookError(401, "INVALID_SIGNATURE", "Invalid signature timestamp.");
      }
      if (timestampSeconds !== undefined && timestampSeconds !== parsed) {
        throw new BillingWebhookError(
          401,
          "INVALID_SIGNATURE",
          "Conflicting signature timestamps.",
        );
      }
      timestampSeconds = parsed;
    } else if (key === "v1") {
      if (HEX_SHA256_RE.test(value)) {
        v1Signatures.push(value.toLowerCase());
      }
    }
  }

  if (timestampSeconds === undefined || v1Signatures.length === 0) {
    throw new BillingWebhookError(
      401,
      "INVALID_SIGNATURE",
      "Stripe-Signature header must include valid t and v1 values.",
    );
  }

  const tolerance = input.toleranceSeconds ?? DEFAULT_STRIPE_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new BillingWebhookError(
      400,
      "UNSUPPORTED_CONFIG",
      "toleranceSeconds must be a non-negative finite number.",
    );
  }
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - timestampSeconds) > tolerance) {
    throw new BillingWebhookError(
      401,
      "TIMESTAMP_OUT_OF_TOLERANCE",
      "Webhook signature timestamp is outside the allowed tolerance window.",
    );
  }

  const signedPayload = `${timestampSeconds}.${input.rawBody}`;
  const expected = createHmac("sha256", input.webhookSecret).update(signedPayload, "utf8").digest();

  let matched = false;
  for (const candidateHex of v1Signatures) {
    const candidate = Buffer.from(candidateHex, "hex");
    if (candidate.length === expected.length && timingSafeEqual(expected, candidate)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new BillingWebhookError(401, "INVALID_SIGNATURE", "Invalid webhook signature.");
  }

  return { timestampSeconds };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readStringOrId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  const obj = asRecord(value);
  if (obj && typeof obj.id === "string") {
    const trimmed = obj.id.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return undefined;
}

function readMetadataString(
  metadata: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!metadata) return undefined;
  for (const key of keys) {
    const val = metadata[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  if (typeof value === "string" && DIGITS_RE.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return undefined;
}

function unixSecondsToIso(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return new Date(Math.trunc(value) * 1000).toISOString();
  }
  return undefined;
}

function mapStripeSubscriptionStatus(raw: unknown): CloudSubscriptionStatus | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "trialing":
      return "trialing";
    case "active":
      return "active";
    case "past_due":
    case "incomplete":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    case "unpaid":
    case "paused":
      return "suspended";
    default:
      return undefined;
  }
}

function buildReversePriceMap(
  priceIds: BillingPriceMap | undefined,
): ReadonlyMap<string, CloudPlanId> {
  const map = new Map<string, CloudPlanId>();
  if (!priceIds) return map;
  for (const [plan, priceId] of Object.entries(priceIds)) {
    if (isCloudPlanId(plan) && typeof priceId === "string" && priceId.trim() !== "") {
      map.set(priceId.trim(), plan);
    }
  }
  return map;
}

function extractFirstItemPriceId(obj: Record<string, unknown>): string | undefined {
  const items = asRecord(obj.items);
  if (items && Array.isArray(items.data) && items.data.length > 0) {
    const first = asRecord(items.data[0]);
    const price = asRecord(first?.price);
    if (typeof price?.id === "string" && price.id.trim() !== "") {
      return price.id.trim();
    }
    const planObj = asRecord(first?.plan);
    if (typeof planObj?.id === "string" && planObj.id.trim() !== "") {
      return planObj.id.trim();
    }
  }
  const directPlan = asRecord(obj.plan);
  if (typeof directPlan?.id === "string" && directPlan.id.trim() !== "") {
    return directPlan.id.trim();
  }
  return undefined;
}

function extractFirstItemQuantity(obj: Record<string, unknown>): number | undefined {
  const items = asRecord(obj.items);
  if (items && Array.isArray(items.data) && items.data.length > 0) {
    const first = asRecord(items.data[0]);
    return readPositiveInt(first?.quantity);
  }
  return undefined;
}

function extractFirstLinePriceId(obj: Record<string, unknown>): string | undefined {
  const lines = asRecord(obj.lines) ?? asRecord(obj.line_items);
  if (lines && Array.isArray(lines.data) && lines.data.length > 0) {
    const first = asRecord(lines.data[0]);
    const price = asRecord(first?.price);
    if (typeof price?.id === "string" && price.id.trim() !== "") {
      return price.id.trim();
    }
    const pricing = asRecord(first?.pricing);
    const priceDetails = asRecord(pricing?.price_details);
    if (typeof priceDetails?.price === "string" && priceDetails.price.trim() !== "") {
      return priceDetails.price.trim();
    }
  }
  return undefined;
}

function resolvePlanFromStripe(
  priceId: string | undefined,
  metadata: Record<string, unknown> | null,
  reversePriceMap: ReadonlyMap<string, CloudPlanId>,
): CloudPlanId | undefined {
  if (priceId !== undefined) {
    const mapped = reversePriceMap.get(priceId);
    if (mapped !== undefined) {
      return mapped;
    }
  }
  const metaPlan = readMetadataString(metadata, ["plan", "cloud_plan"]);
  if (metaPlan !== undefined && isCloudPlanId(metaPlan)) {
    return metaPlan;
  }
  return undefined;
}

/**
 * Creates a Stripe-compatible `BillingProvider` using only Node built-in `node:crypto` and `fetch`.
 * All Stripe Price IDs are injected at runtime via `options.priceIds`.
 */
export function createStripeBillingProvider(
  options: StripeBillingProviderOptions,
): BillingProvider {
  const reversePriceMap = buildReversePriceMap(options.priceIds);
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_STRIPE_API_BASE_URL).replace(/\/+$/, "");
  const fetchFn = options.fetchImpl ?? fetch;

  const provider: BillingProvider = {
    name: "stripe",
    signatureHeaderName: "stripe-signature",

    verifyAndParseWebhook({ rawBody, signatureHeader, nowMs }): NormalizedBillingWebhookEvent {
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader,
        webhookSecret: options.webhookSecret,
        ...(options.toleranceSeconds !== undefined
          ? { toleranceSeconds: options.toleranceSeconds }
          : {}),
        ...(nowMs !== undefined ? { nowMs } : {}),
      });

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody) as unknown;
      } catch {
        throw new BillingWebhookError(400, "INVALID_PAYLOAD", "Webhook body must be valid JSON.");
      }

      const event = asRecord(parsed);
      if (!event) {
        throw new BillingWebhookError(
          400,
          "INVALID_PAYLOAD",
          "Webhook body must be a JSON object.",
        );
      }

      const eventId = typeof event.id === "string" ? event.id.trim() : "";
      const eventType = typeof event.type === "string" ? event.type.trim() : "";
      const data = asRecord(event.data);
      const obj = asRecord(data?.object);
      if (!eventId || !eventType || !obj) {
        throw new BillingWebhookError(
          400,
          "INVALID_PAYLOAD",
          "Webhook event must include non-empty id, type, and data.object.",
        );
      }

      const metadata = asRecord(obj.metadata);
      const subDetailsMeta = asRecord(asRecord(obj.subscription_details)?.metadata);
      const parentSubDetails = asRecord(asRecord(obj.parent)?.subscription_details);
      const parentSubMeta = asRecord(parentSubDetails?.metadata);

      const accountId =
        readStringOrId(obj.client_reference_id) ??
        readMetadataString(metadata, ["account_id", "accountId"]) ??
        readMetadataString(subDetailsMeta, ["account_id", "accountId"]) ??
        readMetadataString(parentSubMeta, ["account_id", "accountId"]);

      const providerCustomerId = readStringOrId(obj.customer);

      if (eventType === "checkout.session.completed") {
        const providerSubscriptionId = readStringOrId(obj.subscription);
        const priceId =
          readMetadataString(metadata, ["price_id", "priceId"]) ?? extractFirstLinePriceId(obj);
        const plan = resolvePlanFromStripe(priceId, metadata, reversePriceMap);
        const metaStatus = readMetadataString(metadata, ["status"]);
        const status: CloudSubscriptionStatus | undefined =
          metaStatus !== undefined && isCloudSubscriptionStatus(metaStatus)
            ? metaStatus
            : obj.payment_status === "paid" ||
                obj.payment_status === "no_payment_required" ||
                obj.status === "complete"
              ? "active"
              : undefined;
        const seatLimit = readPositiveInt(
          readMetadataString(metadata, ["seat_limit", "seatLimit"]),
        );

        return {
          provider: "stripe",
          eventId,
          eventType,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(providerCustomerId !== undefined ? { providerCustomerId } : {}),
          ...(providerSubscriptionId !== undefined ? { providerSubscriptionId } : {}),
          ...(plan !== undefined ? { plan } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(seatLimit !== undefined ? { seatLimit } : {}),
        };
      }

      if (
        eventType === "customer.subscription.created" ||
        eventType === "customer.subscription.updated"
      ) {
        const providerSubscriptionId = readStringOrId(obj.id);
        const priceId = extractFirstItemPriceId(obj);
        const plan = resolvePlanFromStripe(priceId, metadata, reversePriceMap);
        const status = mapStripeSubscriptionStatus(obj.status);
        const trialEndsAt = unixSecondsToIso(obj.trial_end);
        const items = asRecord(obj.items);
        const firstItem =
          items && Array.isArray(items.data) && items.data.length > 0
            ? asRecord(items.data[0])
            : null;
        const currentPeriodEnd =
          unixSecondsToIso(obj.current_period_end) ??
          unixSecondsToIso(firstItem?.current_period_end);
        const cancelAtPeriodEnd =
          typeof obj.cancel_at_period_end === "boolean" ? obj.cancel_at_period_end : undefined;

        const metaSeatLimit = readPositiveInt(
          readMetadataString(metadata, ["seat_limit", "seatLimit"]),
        );
        const itemQty = extractFirstItemQuantity(obj);
        const seatLimit =
          metaSeatLimit !== undefined
            ? metaSeatLimit
            : plan === "team" || plan === "enterprise"
              ? itemQty
              : undefined;

        return {
          provider: "stripe",
          eventId,
          eventType,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(providerCustomerId !== undefined ? { providerCustomerId } : {}),
          ...(providerSubscriptionId !== undefined ? { providerSubscriptionId } : {}),
          ...(plan !== undefined ? { plan } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(seatLimit !== undefined ? { seatLimit } : {}),
          ...(trialEndsAt !== undefined ? { trialEndsAt } : {}),
          ...(currentPeriodEnd !== undefined ? { currentPeriodEnd } : {}),
          ...(cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd } : {}),
        };
      }

      if (eventType === "customer.subscription.deleted") {
        const providerSubscriptionId = readStringOrId(obj.id);
        const priceId = extractFirstItemPriceId(obj);
        const plan = resolvePlanFromStripe(priceId, metadata, reversePriceMap);
        const currentPeriodEnd = unixSecondsToIso(obj.current_period_end);

        return {
          provider: "stripe",
          eventId,
          eventType,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(providerCustomerId !== undefined ? { providerCustomerId } : {}),
          ...(providerSubscriptionId !== undefined ? { providerSubscriptionId } : {}),
          ...(plan !== undefined ? { plan } : {}),
          status: "canceled",
          cancelAtPeriodEnd: false,
          trialEndsAt: null,
          ...(currentPeriodEnd !== undefined ? { currentPeriodEnd } : {}),
        };
      }

      if (eventType === "invoice.payment_failed") {
        const providerSubscriptionId =
          readStringOrId(obj.subscription) ?? readStringOrId(parentSubDetails?.subscription);
        return {
          provider: "stripe",
          eventId,
          eventType,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(providerCustomerId !== undefined ? { providerCustomerId } : {}),
          ...(providerSubscriptionId !== undefined ? { providerSubscriptionId } : {}),
          status: "past_due",
        };
      }

      if (eventType === "invoice.payment_succeeded" || eventType === "invoice.paid") {
        const providerSubscriptionId =
          readStringOrId(obj.subscription) ?? readStringOrId(parentSubDetails?.subscription);
        const priceId = extractFirstLinePriceId(obj);
        const plan = resolvePlanFromStripe(priceId, metadata ?? subDetailsMeta, reversePriceMap);
        const lines = asRecord(obj.lines);
        const firstLine =
          lines && Array.isArray(lines.data) && lines.data.length > 0
            ? asRecord(lines.data[0])
            : null;
        const firstPeriod = asRecord(firstLine?.period);
        const currentPeriodEnd = unixSecondsToIso(firstPeriod?.end);

        return {
          provider: "stripe",
          eventId,
          eventType,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(providerCustomerId !== undefined ? { providerCustomerId } : {}),
          ...(providerSubscriptionId !== undefined ? { providerSubscriptionId } : {}),
          ...(plan !== undefined ? { plan } : {}),
          status: "active",
          ...(currentPeriodEnd !== undefined ? { currentPeriodEnd } : {}),
        };
      }

      const fallbackSubId = readStringOrId(obj.subscription);
      return {
        provider: "stripe",
        eventId,
        eventType,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(providerCustomerId !== undefined ? { providerCustomerId } : {}),
        ...(fallbackSubId !== undefined ? { providerSubscriptionId: fallbackSubId } : {}),
      };
    },
  };

  if (options.apiKey) {
    const apiKey = options.apiKey;
    return {
      ...provider,
      async createCheckoutSession(input: BillingCheckoutRequest): Promise<BillingCheckoutSession> {
        const priceId = options.priceIds?.[input.plan]?.trim();
        if (!priceId) {
          throw new BillingWebhookError(
            400,
            "UNSUPPORTED_CONFIG",
            `No runtime Price ID configured for plan '${input.plan}'.`,
          );
        }

        const params = new URLSearchParams();
        params.set("mode", "subscription");
        params.set("success_url", input.successUrl);
        params.set("cancel_url", input.cancelUrl);
        params.set("client_reference_id", input.accountId);
        params.set("line_items[0][price]", priceId);
        params.set("line_items[0][quantity]", String(input.quantity ?? 1));
        params.set("metadata[account_id]", input.accountId);
        params.set("metadata[plan]", input.plan);
        params.set("subscription_data[metadata][account_id]", input.accountId);
        params.set("subscription_data[metadata][plan]", input.plan);
        if (input.providerCustomerId) {
          params.set("customer", input.providerCustomerId);
        } else {
          params.set("customer_email", input.email);
        }

        const response = await fetchFn(`${apiBaseUrl}/v1/checkout/sessions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        });
        const body = asRecord(await response.json().catch(() => null));
        if (!response.ok || typeof body?.id !== "string" || typeof body?.url !== "string") {
          throw new Error(`Stripe checkout session creation failed with HTTP ${response.status}.`);
        }
        return {
          sessionId: body.id,
          url: body.url,
          provider: "stripe",
        };
      },

      async createPortalSession(input: BillingPortalRequest): Promise<BillingPortalSession> {
        const params = new URLSearchParams();
        params.set("customer", input.providerCustomerId);
        params.set("return_url", input.returnUrl);

        const response = await fetchFn(`${apiBaseUrl}/v1/billing_portal/sessions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        });
        const body = asRecord(await response.json().catch(() => null));
        if (!response.ok || typeof body?.id !== "string" || typeof body?.url !== "string") {
          throw new Error(
            `Stripe billing portal session creation failed with HTTP ${response.status}.`,
          );
        }
        return {
          sessionId: body.id,
          url: body.url,
          provider: "stripe",
        };
      },
    };
  }

  return provider;
}

export interface ProcessBillingWebhookInput {
  readonly provider: BillingProvider;
  readonly controlPlane: CloudControlPlane;
  readonly rawBody: string;
  readonly signatureHeader: string | null | undefined;
  readonly nowMs?: number;
}

export interface ProcessBillingWebhookResult {
  readonly provider: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly duplicate: boolean;
  readonly applied: boolean;
  readonly accountId: string | null;
}

/**
 * Verifies, deduplicates, and atomically applies an incoming billing webhook event
 * against the PostgreSQL Cloud control plane.
 */
export async function processBillingWebhook(
  input: ProcessBillingWebhookInput,
): Promise<ProcessBillingWebhookResult> {
  const event = input.provider.verifyAndParseWebhook({
    rawBody: input.rawBody,
    signatureHeader: input.signatureHeader,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });

  const payloadSha256 = createHash("sha256").update(input.rawBody, "utf8").digest("hex");

  const outcome = await input.controlPlane.recordAndApplyBillingEvent({
    provider: event.provider,
    eventId: event.eventId,
    eventType: event.eventType,
    payloadSha256,
    apply: async ({ controlPlane: txControlPlane, setAccountId }) => {
      let account = event.accountId ? await txControlPlane.getAccount(event.accountId) : null;
      if (!account && event.providerSubscriptionId) {
        account = await txControlPlane.getAccountByProviderSubscriptionId(
          event.providerSubscriptionId,
        );
      }
      if (!account && event.providerCustomerId) {
        account = await txControlPlane.getAccountByProviderCustomerId(event.providerCustomerId);
      }

      if (!account) {
        return { applied: false, accountId: null as string | null };
      }

      setAccountId(account.id);

      const hasMutation =
        event.plan !== undefined ||
        event.status !== undefined ||
        event.seatLimit !== undefined ||
        event.trialEndsAt !== undefined ||
        event.currentPeriodEnd !== undefined ||
        event.cancelAtPeriodEnd !== undefined ||
        event.providerCustomerId !== undefined ||
        event.providerSubscriptionId !== undefined;

      if (!hasMutation) {
        return { applied: false, accountId: account.id };
      }

      await txControlPlane.updatePlan({
        accountId: account.id,
        plan: event.plan ?? account.subscription.plan,
        ...(event.status !== undefined ? { status: event.status } : {}),
        ...(event.seatLimit !== undefined ? { seatLimit: event.seatLimit } : {}),
        ...(event.trialEndsAt !== undefined ? { trialEndsAt: event.trialEndsAt } : {}),
        ...(event.currentPeriodEnd !== undefined
          ? { currentPeriodEnd: event.currentPeriodEnd }
          : {}),
        ...(event.cancelAtPeriodEnd !== undefined
          ? { cancelAtPeriodEnd: event.cancelAtPeriodEnd }
          : {}),
        billingProvider: event.provider,
        ...(event.providerCustomerId !== undefined
          ? { providerCustomerId: event.providerCustomerId }
          : {}),
        ...(event.providerSubscriptionId !== undefined
          ? { providerSubscriptionId: event.providerSubscriptionId }
          : {}),
      });

      return { applied: true, accountId: account.id };
    },
  });

  if (outcome.duplicate) {
    return {
      provider: event.provider,
      eventId: event.eventId,
      eventType: event.eventType,
      duplicate: true,
      applied: false,
      accountId: null,
    };
  }

  return {
    provider: event.provider,
    eventId: event.eventId,
    eventType: event.eventType,
    duplicate: false,
    applied: outcome.result?.applied ?? false,
    accountId: outcome.result?.accountId ?? null,
  };
}
