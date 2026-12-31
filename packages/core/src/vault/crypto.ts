import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { LoredeskError } from "../errors.js";

export const VAULT_ENVELOPE_VERSION = 1 as const;
export const VAULT_CIPHER_ALGORITHM = "aes-256-gcm" as const;
export const VAULT_IV_BYTES = 12;
export const VAULT_AUTH_TAG_BYTES = 16;
export const VAULT_MASTER_KEY_BYTES = 32;

export interface VaultEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ct: string;
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(value: unknown, fieldName: string): Buffer {
  if (typeof value !== "string" || !STRICT_BASE64_RE.test(value)) {
    throw new LoredeskError("VAULT_ERROR", `Local vault payload has malformed ${fieldName}`);
  }
  return Buffer.from(value, "base64");
}

function assertValidMasterKey(masterKey: Buffer): void {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== VAULT_MASTER_KEY_BYTES) {
    throw new LoredeskError("VAULT_ERROR", "Local vault master key must be 32 bytes");
  }
}

/**
 * Masks a secret for safe display in API responses and UI hints.
 * Never returns the full secret:
 * - empty / null / undefined -> null
 * - length <= 4 -> "••••"
 * - length 5..8 -> "••••" + last 2 chars
 * - length >= 9 -> "••••" + last 4 chars
 */
export function maskSecret(secret: string | null | undefined): string | null {
  if (typeof secret !== "string") return null;
  const trimmed = secret.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 8) return `••••${trimmed.slice(-2)}`;
  return `••••${trimmed.slice(-4)}`;
}

/**
 * Masks a webhook URL so only the origin and masked tail are ever returned to callers.
 * Embedded credentials, query parameters, fragments, and intermediate path tokens are stripped.
 */
export function maskWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return "••••";
  try {
    const parsed = new URL(trimmed);
    const origin =
      parsed.origin && parsed.origin !== "null"
        ? parsed.origin
        : `${parsed.protocol}//${parsed.host}`;
    if (parsed.protocol === "smtp:" || parsed.protocol === "smtps:") {
      return `${origin}/…/••••`;
    }
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    const lastSegment = segments[segments.length - 1];
    const candidate =
      lastSegment !== undefined && lastSegment.length > 0 ? lastSegment : parsed.pathname;
    const maskedTail = maskSecret(candidate) ?? "••••";
    return `${origin}/…/${maskedTail}`;
  } catch {
    return maskSecret(trimmed) ?? "••••";
  }
}

/**
 * Encrypts a UTF-8 vault payload using AES-256-GCM with a fresh random 12-byte IV on every call.
 */
export function encryptVaultPayload(plaintext: string, masterKey: Buffer): VaultEnvelope {
  assertValidMasterKey(masterKey);
  const iv = randomBytes(VAULT_IV_BYTES);
  const cipher = createCipheriv(VAULT_CIPHER_ALGORITHM, masterKey, iv, {
    authTagLength: VAULT_AUTH_TAG_BYTES,
  });
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: VAULT_ENVELOPE_VERSION,
    alg: VAULT_CIPHER_ALGORITHM,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

/**
 * Validates and decrypts a versioned AES-256-GCM vault envelope.
 * Throws `LoredeskError("VAULT_ERROR", ...)` on tamper, wrong key, or corrupt envelope
 * without leaking the key, IV, auth tag, or plaintext.
 */
export function decryptVaultPayload(envelope: unknown, masterKey: Buffer): string {
  assertValidMasterKey(masterKey);
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    throw new LoredeskError("VAULT_ERROR", "Local vault envelope is malformed");
  }
  const obj = envelope as Record<string, unknown>;
  if (obj.v !== VAULT_ENVELOPE_VERSION || obj.alg !== VAULT_CIPHER_ALGORITHM) {
    throw new LoredeskError("VAULT_ERROR", "Unsupported local vault envelope version or cipher");
  }

  const iv = decodeStrictBase64(obj.iv, "iv");
  const tag = decodeStrictBase64(obj.tag, "tag");
  const ct = decodeStrictBase64(obj.ct, "ciphertext");

  if (iv.length !== VAULT_IV_BYTES || tag.length !== VAULT_AUTH_TAG_BYTES) {
    throw new LoredeskError(
      "VAULT_ERROR",
      "Local vault envelope has invalid IV or auth tag length",
    );
  }

  try {
    const decipher = createDecipheriv(VAULT_CIPHER_ALGORITHM, masterKey, iv, {
      authTagLength: VAULT_AUTH_TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    throw new LoredeskError(
      "VAULT_ERROR",
      "Failed to decrypt local vault (wrong master key or tampered vault file)",
    );
  }
}
