import { isIPv4, isIPv6 } from "node:net";
import type { Context } from "hono";

/** Default anonymous requests-per-minute limit in `public-read` mode. */
export const DEFAULT_PUBLIC_RATE_LIMIT = 600;

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 10_000;
const BRACKETED_IPV6_RE = /^\[([^\]]+)\](?::(\d{1,5}))?$/;
const IPV4_WITH_PORT_RE = /^([^:]+):(\d{1,5})$/;

export interface RateLimitResult {
  readonly allowed: boolean;
  /** Seconds until the current window resets (set when `allowed` is false). */
  readonly retryAfterSeconds?: number;
}

export interface RateLimiterOptions {
  /** Maximum requests per window per client key. `0` disables limiting. */
  limit: number;
  /** Window duration in milliseconds (default 60_000). */
  windowMs?: number;
  /** Injectable time source returning epoch milliseconds (for deterministic tests). */
  now?: () => number;
  /** Maximum number of tracked client buckets before evicting stale/oldest entries. */
  maxBuckets?: number;
}

export interface RateLimiter {
  consume(key: string): RateLimitResult;
  readonly size: number;
}

export interface GetClientIpOptions {
  /**
   * When true, honours `CF-Connecting-IP` first, then the left-most valid IP entry of
   * `X-Forwarded-For`, falling back to the direct socket IP. Off by default.
   */
  trustProxy?: boolean;
}

interface Bucket {
  count: number;
  resetAt: number;
}

function isValidPort(rawPort: string): boolean {
  const port = Number.parseInt(rawPort, 10);
  return Number.isSafeInteger(port) && port >= 0 && port <= 65535;
}

/**
 * Validates and normalizes a candidate client IPv4/IPv6 string (optionally with
 * port and/or IPv6 brackets). Returns `undefined` for invalid values.
 */
export function normalizeIpCandidate(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;

  const bracketed = BRACKETED_IPV6_RE.exec(trimmed);
  if (bracketed?.[1] !== undefined) {
    if (bracketed[2] !== undefined && !isValidPort(bracketed[2])) {
      return undefined;
    }
    const host = bracketed[1];
    return isIPv6(host) ? host.toLowerCase() : undefined;
  }

  if (isIPv4(trimmed)) return trimmed;
  if (isIPv6(trimmed)) return trimmed.toLowerCase();

  const ipv4Port = IPV4_WITH_PORT_RE.exec(trimmed);
  if (ipv4Port?.[1] !== undefined && ipv4Port[2] !== undefined) {
    if (!isValidPort(ipv4Port[2])) return undefined;
    return isIPv4(ipv4Port[1]) ? ipv4Port[1] : undefined;
  }

  return undefined;
}

function getSocketIp(c: Context): string {
  const env = c.env as
    | {
        server?: { incoming?: { socket?: { remoteAddress?: string } } };
        incoming?: { socket?: { remoteAddress?: string } };
      }
    | undefined;
  const bindings = env?.server ?? env;
  const address = bindings?.incoming?.socket?.remoteAddress;
  if (typeof address === "string" && address.trim() !== "") {
    return address.trim();
  }
  return "unknown";
}

/**
 * Extracts the client IP used to key anonymous rate-limit buckets.
 *
 * When `trustProxy` is off (the default), proxy headers are ignored and only the
 * direct socket IP from `@hono/node-server` bindings is used (falling back to
 * `"unknown"` when socket info is unavailable, e.g. `app.request()` tests).
 *
 * When `trustProxy` is on, checks `CF-Connecting-IP` first (if valid IP), then
 * the left-most valid IP entry of `X-Forwarded-For`, falling back to the socket IP.
 */
export function getClientIp(c: Context, options: GetClientIpOptions = {}): string {
  if (options.trustProxy) {
    const cfConnectingIp = c.req.raw.headers.get("cf-connecting-ip");
    if (cfConnectingIp !== null) {
      const normalized = normalizeIpCandidate(cfConnectingIp);
      if (normalized !== undefined) return normalized;
    }

    const xff = c.req.raw.headers.get("x-forwarded-for");
    if (xff !== null) {
      for (const entry of xff.split(",")) {
        const normalized = normalizeIpCandidate(entry);
        if (normalized !== undefined) return normalized;
      }
    }
  }

  return getSocketIp(c);
}

/**
 * In-memory fixed-window per-key rate limiter with periodic pruning and bounded bucket count.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const limit = Math.max(0, Math.trunc(options.limit));
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  const maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;

  const buckets = new Map<string, Bucket>();
  let lastPruneAt = now();

  const prune = (currentMs: number): void => {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= currentMs) {
        buckets.delete(key);
      }
    }
    while (buckets.size >= maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
    lastPruneAt = currentMs;
  };

  return {
    get size(): number {
      return buckets.size;
    },

    consume(key: string): RateLimitResult {
      if (limit <= 0) return { allowed: true };

      const currentMs = now();
      if (currentMs - lastPruneAt >= windowMs || buckets.size >= maxBuckets) {
        prune(currentMs);
      }

      const existing = buckets.get(key);
      if (!existing || existing.resetAt <= currentMs) {
        if (existing) buckets.delete(key);
        buckets.set(key, { count: 1, resetAt: currentMs + windowMs });
        return { allowed: true };
      }

      if (existing.count >= limit) {
        const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - currentMs) / 1000));
        return { allowed: false, retryAfterSeconds };
      }

      existing.count += 1;
      return { allowed: true };
    },
  };
}
