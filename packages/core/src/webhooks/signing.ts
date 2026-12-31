import { createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import type { WebhookChannel } from "../contracts/webhooks.js";
import { cryptoRandomBytes, type RandomBytes } from "../ids.js";

export const WEBHOOK_SIGNATURE_HEADER = "X-Loredesk-Signature";
export const WEBHOOK_TIMESTAMP_HEADER = "X-Loredesk-Timestamp";
export const WEBHOOK_EVENT_HEADER = "X-Loredesk-Event";
export const WEBHOOK_DELIVERY_HEADER = "X-Loredesk-Delivery";

export const SLACK_SIGNATURE_HEADER = "X-Slack-Signature";
export const SLACK_TIMESTAMP_HEADER = "X-Slack-Request-Timestamp";

export const DISCORD_SIGNATURE_HEADER = "X-Signature-Ed25519";
export const DISCORD_TIMESTAMP_HEADER = "X-Signature-Timestamp";

export const TELEGRAM_SECRET_TOKEN_HEADER = "x-telegram-bot-api-secret-token";

/** Default replay-protection tolerance window for webhook timestamp verification (300s / 5m). */
export const DEFAULT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

const SIGNATURE_PREFIX = "sha256=";
const SLACK_SIGNATURE_PREFIX = "v0=";
const UNSIGNED_INT_RE = /^(?:0|[1-9]\d*)$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_128_RE = /^[0-9a-f]{128}$/i;
// RFC 8410 ASN.1 SubjectPublicKeyInfo prefix for a 32-byte raw Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const SENSITIVE_QUERY_PARAM_NAMES = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "secret",
  "client_secret",
  "api_key",
  "apikey",
  "key",
  "password",
  "auth",
  "sig",
  "signature",
]);

const DISCORD_WEBHOOK_PATH_RE = /^\/api(?:\/v\d+)?\/webhooks\/([^/]+)\/([^/]+)(?:\/.*)?$/i;
const DISCORD_WEBHOOK_DETECT_PATH_RE = /^\/api(?:\/v\d+)?\/webhooks\/[^/]+/i;
const TELEGRAM_BOT_PATH_RE = /(\/bot)([^/]+)(\/.*)?$/i;
const TELEGRAM_DETECT_PATH_RE = /\/bot[^/]+\/sendMessage\/?$/i;
const BEARER_AUTH_RE = /^Bearer\s+(\S+)$/i;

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

function isTimestampWithinWindow(
  timestampHeader: number | string,
  options: VerifyWebhookSignatureOptions,
): number | null {
  const parsedTimestamp = parseUnixTimestampSeconds(timestampHeader);
  if (parsedTimestamp === null) return null;

  const tolerance = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance < 0) return null;

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(nowSeconds)) return null;

  if (Math.abs(nowSeconds - parsedTimestamp) > tolerance) return null;
  return parsedTimestamp;
}

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, "");
}

function isSlackHost(host: string): boolean {
  return host === "hooks.slack.com" || host === "hooks.slack-gov.com";
}

function isDiscordHost(host: string): boolean {
  return (
    host === "discord.com" ||
    host === "discordapp.com" ||
    host.endsWith(".discord.com") ||
    host.endsWith(".discordapp.com")
  );
}

function isTelegramHost(host: string): boolean {
  return host === "api.telegram.org";
}

function isNtfyHost(host: string): boolean {
  return host === "ntfy.sh" || host.endsWith(".ntfy.sh");
}

function safeOriginOf(parsed: URL): string {
  if (parsed.origin && parsed.origin !== "null") {
    return parsed.origin;
  }
  return `${parsed.protocol}//${parsed.host}`;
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
  const parsedTimestamp = isTimestampWithinWindow(timestampHeader, options);
  if (parsedTimestamp === null) return false;
  if (!signatureHeader.startsWith(SIGNATURE_PREFIX)) return false;

  const expected = signWebhookPayload(secret, String(parsedTimestamp), rawBody);
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Computes Slack's `v0=<hex HMAC-SHA256>` signature over `v0:${timestamp}:${rawBody}`.
 */
export function signSlackWebhookPayload(
  secret: string,
  timestamp: number | string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`v0:${String(timestamp)}:${rawBody}`, "utf8")
    .digest("hex");
  return `${SLACK_SIGNATURE_PREFIX}${digest}`;
}

/**
 * Constant-time verification of Slack's `X-Slack-Signature` (`v0=...`) and
 * `X-Slack-Request-Timestamp` headers against `rawBody` with a replay window (default 300s).
 */
export function verifySlackWebhookSignature(
  secret: string,
  timestampHeader: number | string,
  rawBody: string,
  signatureHeader: string,
  options: VerifyWebhookSignatureOptions = {},
): boolean {
  const parsedTimestamp = isTimestampWithinWindow(timestampHeader, options);
  if (parsedTimestamp === null) return false;
  if (!signatureHeader.startsWith(SLACK_SIGNATURE_PREFIX)) return false;

  const expected = signSlackWebhookPayload(secret, String(parsedTimestamp), rawBody);
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Verifies a Discord interaction Ed25519 signature (`X-Signature-Ed25519` &
 * `X-Signature-Timestamp`) against `rawBody` using Node's native `node:crypto`
 * Ed25519 verifier and a 300s replay window.
 */
export function verifyDiscordInteractionSignature(
  publicKeyHex: string,
  timestampHeader: number | string,
  rawBody: string,
  signatureHex: string,
  options: VerifyWebhookSignatureOptions = {},
): boolean {
  const parsedTimestamp = isTimestampWithinWindow(timestampHeader, options);
  if (parsedTimestamp === null) return false;

  const cleanPubKey = publicKeyHex.trim();
  const cleanSig = signatureHex.trim();
  if (!HEX_64_RE.test(cleanPubKey) || !HEX_128_RE.test(cleanSig)) {
    return false;
  }

  try {
    const rawKeyBytes = Buffer.from(cleanPubKey, "hex");
    if (rawKeyBytes.byteLength !== 32) return false;
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawKeyBytes]);
    const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    const message = Buffer.from(`${String(parsedTimestamp)}${rawBody}`, "utf8");
    const sigBytes = Buffer.from(cleanSig, "hex");
    return verify(null, message, keyObject, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Constant-time verification of Telegram's `X-Telegram-Bot-Api-Secret-Token` header.
 * Rejects empty secrets or empty header values.
 */
export function verifyTelegramSecretToken(secret: string, headerToken: string): boolean {
  if (typeof secret !== "string" || typeof headerToken !== "string") return false;
  if (secret.length === 0 || headerToken.length === 0) return false;
  const a = Buffer.from(headerToken, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Constant-time verification of an `Authorization: Bearer <secret>` header.
 * Rejects empty secrets, missing/wrong schemes, or mismatched tokens.
 */
export function verifyBearerSecret(secret: string, authHeader: string): boolean {
  if (typeof secret !== "string" || typeof authHeader !== "string") return false;
  if (secret.length === 0) return false;
  const match = BEARER_AUTH_RE.exec(authHeader.trim());
  if (!match?.[1]) return false;
  const token = match[1];
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Infers the webhook channel from a target URL:
 * - `"email"` for `smtp:` / `smtps:`
 * - `"telegram"` for `api.telegram.org` or `/bot<token>/sendMessage`
 * - `"ntfy"` for `ntfy.sh` / `*.ntfy.sh`
 * - `"slack"` for `hooks.slack.com` / `hooks.slack-gov.com`
 * - `"discord"` for `discord.com` / `discordapp.com` / `*.discord.com` `/api/.../webhooks/`
 * - `"generic"` otherwise
 */
export function detectWebhookChannel(rawUrl: string): WebhookChannel {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "generic";
  }
  if (parsed.protocol === "smtp:" || parsed.protocol === "smtps:") {
    return "email";
  }
  const host = normalizeHost(parsed.hostname);
  if (isTelegramHost(host) || TELEGRAM_DETECT_PATH_RE.test(parsed.pathname)) {
    return "telegram";
  }
  if (isNtfyHost(host)) return "ntfy";
  if (isSlackHost(host)) return "slack";
  if (isDiscordHost(host) && DISCORD_WEBHOOK_DETECT_PATH_RE.test(parsed.pathname)) {
    return "discord";
  }
  return "generic";
}

/**
 * Redacts embedded credentials, URL fragments, sensitive query parameters, and
 * channel-specific secret path segments (Slack, Discord, Telegram, ntfy, email SMTP)
 * for safe display in API/CLI output.
 * Clean generic URLs (e.g. `https://hooks.example.com/events`) are returned unchanged.
 */
export function redactWebhookUrl(rawUrl: string, channel?: WebhookChannel): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "[REDACTED]";
  }

  const origin = safeOriginOf(parsed);

  if (channel === "email" || parsed.protocol === "smtp:" || parsed.protocol === "smtps:") {
    return origin;
  }

  const host = normalizeHost(parsed.hostname);
  let pathname = parsed.pathname;

  if (channel === "telegram" || isTelegramHost(host) || TELEGRAM_BOT_PATH_RE.test(pathname)) {
    pathname = TELEGRAM_BOT_PATH_RE.test(pathname)
      ? pathname.replace(TELEGRAM_BOT_PATH_RE, "$1<redacted>$3")
      : "/<redacted>";
    return `${origin}${pathname}`;
  }

  if (channel === "ntfy" || isNtfyHost(host)) {
    return `${origin}${pathname}`;
  }

  if (channel === "slack" || isSlackHost(host) || pathname.startsWith("/services/")) {
    pathname = pathname.startsWith("/services/") ? "/services/[REDACTED]" : "/[REDACTED]";
  } else {
    const discordMatch = DISCORD_WEBHOOK_PATH_RE.exec(pathname);
    if (discordMatch !== null) {
      pathname = `/api/webhooks/${discordMatch[1]}/[REDACTED]`;
    } else if (channel === "discord") {
      pathname = "/[REDACTED]";
    }
  }

  let search = "";
  if (parsed.search !== "") {
    const pairs: string[] = [];
    let anyRedacted = false;
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_NAMES.has(k.toLowerCase())) {
        anyRedacted = true;
        pairs.push(`${encodeURIComponent(k)}=[REDACTED]`);
      } else {
        pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
    }
    search = anyRedacted ? `?${pairs.join("&")}` : parsed.search;
  }

  return `${origin}${pathname}${search}`;
}

/**
 * Extracts secret tokens and sensitive URL components from a raw webhook URL so they can
 * be scrubbed from error messages and delivery logs.
 */
export function extractWebhookUrlSecrets(rawUrl: string): string[] {
  const secrets = new Set<string>();
  const add = (value: string | undefined, minLen = 4) => {
    if (!value) return;
    const trimmed = value.trim();
    if (trimmed.length >= minLen) {
      secrets.add(trimmed);
    }
  };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    add(rawUrl, 6);
    return [...secrets];
  }

  const host = normalizeHost(parsed.hostname);
  let hasEmbeddedSecrets = false;

  if (parsed.password !== "") {
    hasEmbeddedSecrets = true;
    add(parsed.password, 1);
    try {
      add(decodeURIComponent(parsed.password), 1);
    } catch {
      // Ignore malformed percent-encoding.
    }
  }

  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_PARAM_NAMES.has(k.toLowerCase())) {
      hasEmbeddedSecrets = true;
      add(v, 1);
      try {
        add(decodeURIComponent(v), 1);
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
  }

  if (isSlackHost(host) || parsed.pathname.startsWith("/services/")) {
    hasEmbeddedSecrets = true;
    const tail = parsed.pathname.replace(/^\/services\/?/, "").replace(/^\/+/, "");
    add(tail, 4);
    for (const segment of tail.split("/")) {
      add(segment, 4);
    }
  }

  const discordMatch = DISCORD_WEBHOOK_PATH_RE.exec(parsed.pathname);
  if (discordMatch !== null) {
    hasEmbeddedSecrets = true;
    const token = discordMatch[2];
    add(token, 4);
    try {
      if (token !== undefined) add(decodeURIComponent(token), 4);
    } catch {
      // Ignore malformed percent-encoding.
    }
  }

  const telegramMatch = TELEGRAM_BOT_PATH_RE.exec(parsed.pathname);
  if (telegramMatch !== null) {
    hasEmbeddedSecrets = true;
    const botToken = telegramMatch[2];
    add(botToken, 4);
    if (botToken !== undefined) {
      add(`bot${botToken}`, 4);
      try {
        const decoded = decodeURIComponent(botToken);
        add(decoded, 4);
        add(`bot${decoded}`, 4);
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
  }

  if (hasEmbeddedSecrets) {
    add(rawUrl, 1);
    add(parsed.href, 1);
    if (parsed.pathname.length > 1) {
      add(parsed.pathname, 6);
    }
  } else {
    // Also scrub the full raw URL if echoed verbatim in transport errors.
    add(rawUrl, 8);
    add(parsed.href, 8);
  }

  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Redacts any occurrence of a webhook signing secret and (when provided) raw webhook URL
 * or embedded path/query secrets from an error/status string.
 */
export function redactWebhookSecret(
  message: string,
  secret: string | undefined,
  rawUrl?: string,
): string {
  const needles: string[] = [];
  if (secret && secret.length > 0) {
    needles.push(secret);
    const compactSecret = secret.replace(/\s+/g, " ").trim();
    if (compactSecret !== "" && compactSecret !== secret) {
      needles.push(compactSecret);
    }
  }
  if (rawUrl && rawUrl.length > 0) {
    for (const urlSecret of extractWebhookUrlSecrets(rawUrl)) {
      needles.push(urlSecret);
    }
  }
  if (needles.length === 0) return message;

  // Replace longest tokens first so full URLs/paths are replaced cleanly before substrings.
  const uniqueSorted = [...new Set(needles)].sort((a, b) => b.length - a.length);
  let result = message;
  for (const needle of uniqueSorted) {
    if (needle.length === 0) continue;
    result = result.split(needle).join("[REDACTED]");
  }
  return result;
}
