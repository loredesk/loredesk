import { createHmac, timingSafeEqual } from "node:crypto";
import { cryptoRandomBytes, type RandomBytes } from "../ids.js";

export const WEBHOOK_SIGNATURE_HEADER = "X-Loredesk-Signature";
export const WEBHOOK_TIMESTAMP_HEADER = "X-Loredesk-Timestamp";
export const WEBHOOK_EVENT_HEADER = "X-Loredesk-Event";
export const WEBHOOK_DELIVERY_HEADER = "X-Loredesk-Delivery";

/** Default replay-protection tolerance window for webhook timestamp verification (300s / 5m). */
export const DEFAULT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

const SIGNATURE_PREFIX = "sha256=";
const UNSIGNED_INT_RE = /^(?:0|[1-9]\d*)$/;

export interface VerifyWebhookSignatureOptions {
  /** Allowed clock skew / replay window in seconds (default 300). */
  toleranceSeconds?: number;
  /** Current Unix timestamp in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  nowSeconds?: number;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function parseUnixTimestampSeconds(timestamp: number | string): number | null {
  if (typeof timestamp === "number") {
    return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
  }
  if (typeof timestamp === "string" && UNSIGNED_INT_RE.test(timestamp)) {
    const parsed = Number(timestamp);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/** Generates a URL-safe webhook registration id (`wh_<24 hex chars>`). */
export function generateWebhookId(random: RandomBytes = cryptoRandomBytes): string {
  return `wh_${bytesToHex(random(12))}`;
}

/** Generates a unique delivery id (`whd_<24 hex chars>`). */
export function generateWebhookDeliveryId(random: RandomBytes = cryptoRandomBytes): string {
  return `whd_${bytesToHex(random(12))}`;
}

/** Generates a high-entropy HMAC signing secret (`whsec_<43 base64url chars>`). */
export function generateWebhookSecret(random: RandomBytes = cryptoRandomBytes): string {
  return `whsec_${Buffer.from(random(32)).toString("base64url")}`;
}

/**
 * Computes `sha256=<hex HMAC-SHA256>` over `${timestamp}.${rawBody}` (Unix seconds,
 * a literal dot, and the exact raw UTF-8 JSON body).
 */
export function signWebhookPayload(
  secret: string,
  timestamp: number | string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`${String(timestamp)}.${rawBody}`, "utf8")
    .digest("hex");
  return `${SIGNATURE_PREFIX}${digest}`;
}

/**
 * Constant-time verification of `X-Loredesk-Signature` and `X-Loredesk-Timestamp`
 * against `rawBody`, enforcing a replay window (`toleranceSeconds`, default 300s).
 */
export function verifyWebhookSignature(
  secret: string,
  timestampHeader: number | string,
  rawBody: string,
  signatureHeader: string,
  options: VerifyWebhookSignatureOptions = {},
): boolean {
  const parsedTimestamp = parseUnixTimestampSeconds(timestampHeader);
  if (parsedTimestamp === null) return false;

  const tolerance = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance < 0) return false;

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(nowSeconds)) return false;

  if (Math.abs(nowSeconds - parsedTimestamp) > tolerance) return false;
  if (!signatureHeader.startsWith(SIGNATURE_PREFIX)) return false;

  const expected = signWebhookPayload(secret, String(parsedTimestamp), rawBody);
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
