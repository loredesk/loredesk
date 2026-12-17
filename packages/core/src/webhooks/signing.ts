import { createHmac, timingSafeEqual } from "node:crypto";
import { cryptoRandomBytes, type RandomBytes } from "../ids.js";

export const WEBHOOK_SIGNATURE_HEADER = "X-Loredesk-Signature";
export const WEBHOOK_EVENT_HEADER = "X-Loredesk-Event";
export const WEBHOOK_DELIVERY_HEADER = "X-Loredesk-Delivery";

const SIGNATURE_PREFIX = "sha256=";

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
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
 * Computes `sha256=<hex HMAC-SHA256>` over the exact raw UTF-8 JSON body.
 */
export function signWebhookPayload(secret: string, rawBody: string): string {
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `${SIGNATURE_PREFIX}${digest}`;
}

/**
 * Constant-time verification of an `X-Loredesk-Signature` header against `rawBody`.
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string,
): boolean {
  if (!signatureHeader.startsWith(SIGNATURE_PREFIX)) return false;
  const expected = signWebhookPayload(secret, rawBody);
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
