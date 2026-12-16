import type { Context } from "hono";

/** Default anonymous requests-per-minute limit in `public-read` mode. */
export const DEFAULT_PUBLIC_RATE_LIMIT = 120;

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 10_000;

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

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Extracts the direct socket remote IP from `@hono/node-server` bindings.
 * Intentionally ignores `X-Forwarded-For` / `Forwarded` headers (never trusted);
 * falls back to `"unknown"` when socket info is unavailable (e.g. `app.request()` tests).
 */
export function getClientIp(c: Context): string {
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
