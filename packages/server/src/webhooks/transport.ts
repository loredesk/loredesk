import { type RequestOptions as HttpRequestOptions, request as httpRequest } from "node:http";
import { type RequestOptions as HttpsRequestOptions, request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { classifyIpAddress, isBlockedWebhookIp, type PinnedAddress } from "@loredesk/core";

export interface WebhookTransportRequest {
  url: URL;
  pinnedAddress: PinnedAddress;
  /** Opt-in to allow loopback/private targets (defaults to false). */
  allowPrivate?: boolean;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export const MAX_WEBHOOK_RESPONSE_BODY_BYTES = 8192;

export interface WebhookTransportResponse {
  status: number;
  /** Bounded UTF-8 response body (up to 8192 bytes) used for reply-link extraction. */
  body?: string;
}

export type WebhookTransport = (
  request: WebhookTransportRequest,
) => Promise<WebhookTransportResponse>;

export interface PinnedWebhookTransportOptions {
  /** Additional trusted CA certificate(s) for TLS verification (primarily for tests). */
  ca?: string | Buffer | readonly (string | Buffer)[];
}

const connectedSocketErrors = new WeakSet<object>();

/** Marks an error as having occurred after TCP connect completed. */
export function markWebhookErrorAfterConnect(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    connectedSocketErrors.add(error);
  }
}

/**
 * Returns true if the given transport error occurred on a socket after TCP connect had
 * already completed (meaning the request may already have been sent and must not fall back
 * to another IP address).
 */
export function wasWebhookErrorAfterConnect(error: unknown): boolean {
  return typeof error === "object" && error !== null && connectedSocketErrors.has(error);
}

function abortReasonToError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim() !== "") return new Error(reason);
  return new Error("Request aborted");
}

/**
 * Builds a Node `net` `lookup` callback that returns ONLY `pinnedAddress` after re-checking it
 * against the SSRF IP blocklist at connect time (`isBlockedWebhookIp`).
 */
export function createPinnedWebhookLookup(
  pinnedAddress: PinnedAddress,
  allowPrivate = false,
): LookupFunction {
  const pinnedIp = pinnedAddress.address.trim().replace(/^\[|\]$/g, "");
  const pinnedFamily = isIP(pinnedIp);

  return (_hostname, lookupOptions, callback) => {
    const cb = typeof lookupOptions === "function" ? lookupOptions : callback;
    const opts = typeof lookupOptions === "object" && lookupOptions !== null ? lookupOptions : {};

    const fail = (err: Error) => {
      if (opts.all) {
        (
          cb as unknown as (
            err: NodeJS.ErrnoException | null,
            addresses: { address: string; family: number }[],
          ) => void
        )(err as NodeJS.ErrnoException, []);
      } else {
        cb(err as NodeJS.ErrnoException, "", 0);
      }
    };

    if (pinnedFamily !== 4 && pinnedFamily !== 6) {
      fail(new Error("Invalid pinned IP address for webhook delivery"));
      return;
    }

    if (isBlockedWebhookIp(pinnedIp, allowPrivate)) {
      const kind = classifyIpAddress(pinnedIp) ?? "disallowed";
      fail(new Error(`Webhook connect blocked: ${kind} IP address is disallowed`));
      return;
    }

    if (opts.all) {
      (
        cb as unknown as (
          err: NodeJS.ErrnoException | null,
          addresses: { address: string; family: number }[],
        ) => void
      )(null, [{ address: pinnedIp, family: pinnedFamily }]);
    } else {
      cb(null, pinnedIp, pinnedFamily);
    }
  };
}

/**
 * Creates a webhook HTTP(S) transport built on Node's `node:http` / `node:https` that pins
 * TCP connections to the already-validated IP address returned by `assertSafeWebhookUrl`.
 *
 * Security properties:
 * - Custom `lookup` re-checks `request.pinnedAddress` against `isBlockedWebhookIp` at connect
 *   time and returns ONLY that address, eliminating DNS-rebinding TOCTOU between SSRF validation
 *   and TCP connect.
 * - Disables connection pooling (`agent: false`) so sockets are never reused across attempts.
 * - Preserves the original `Host` header (`hostname[:port]`) and TLS SNI (`servername` for
 *   non-IP HTTPS hostnames; omitted for IP literals per RFC 6066).
 * - Never follows `3xx` redirects (`node:http`/`node:https` return the 3xx status directly).
 * - Drains/destroys response streams immediately after reading the status code to release sockets.
 */
export function createPinnedWebhookTransport(
  options: PinnedWebhookTransportOptions = {},
): WebhookTransport {
  return (request: WebhookTransportRequest): Promise<WebhookTransportResponse> => {
    const protocol = request.url.protocol;
    if (protocol !== "http:" && protocol !== "https:") {
      return Promise.reject(new Error(`Unsupported webhook protocol: ${protocol}`));
    }

    if (request.signal.aborted) {
      return Promise.reject(abortReasonToError(request.signal.reason));
    }

    const isHttps = protocol === "https:";
    const allowPrivate = request.allowPrivate ?? false;
    const bareHost = request.url.hostname.replace(/^\[|\]$/g, "");
    const hostIpFamily = isIP(bareHost);
    const pinnedIp = request.pinnedAddress.address.trim().replace(/^\[|\]$/g, "");
    const pinnedFamily = isIP(pinnedIp);
    if (pinnedFamily !== 4 && pinnedFamily !== 6) {
      return Promise.reject(new Error("Invalid pinned IP address for webhook delivery"));
    }

    // Node's net.Socket skips custom `lookup` when `hostname` is an IP literal, so enforce
    // the same connect-time blocklist check here before initiating the socket.
    if (hostIpFamily !== 0 && isBlockedWebhookIp(pinnedIp, allowPrivate)) {
      const kind = classifyIpAddress(pinnedIp) ?? "disallowed";
      return Promise.reject(new Error(`Webhook connect blocked: ${kind} IP address is disallowed`));
    }

    const port =
      request.url.port !== "" ? Number.parseInt(request.url.port, 10) : isHttps ? 443 : 80;
    const path = `${request.url.pathname}${request.url.search}`;
    const bodyBuffer = Buffer.from(request.body, "utf8");

    const headers: Record<string, string | number> = {
      ...request.headers,
      Host: request.url.host,
      "Content-Length": bodyBuffer.byteLength,
    };

    const pinnedLookup = createPinnedWebhookLookup(
      { address: pinnedIp, family: pinnedFamily },
      allowPrivate,
    );

    const baseOptions: HttpRequestOptions = {
      hostname: hostIpFamily !== 0 ? pinnedIp : bareHost,
      port,
      path,
      method: "POST",
      headers,
      agent: false,
      family: pinnedFamily,
      lookup: pinnedLookup,
    };

    return new Promise<WebhookTransportResponse>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        request.signal.removeEventListener("abort", onAbort);
      };

      const resolveOnce = (result: WebhookTransportResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      let req: ReturnType<typeof httpRequest>;
      if (isHttps) {
        const sniHost = hostIpFamily === 0 ? bareHost.replace(/\.+$/, "") : "";
        const httpsOptions: HttpsRequestOptions = {
          ...baseOptions,
          ...(sniHost !== "" ? { servername: sniHost } : {}),
          ...(options.ca !== undefined
            ? { ca: options.ca as string | Buffer | (string | Buffer)[] }
            : {}),
        };
        req = httpsRequest(httpsOptions);
      } else {
        req = httpRequest(baseOptions);
      }

      const onAbort = () => {
        const err = abortReasonToError(request.signal.reason);
        req.destroy(err);
        rejectOnce(err);
      };

      request.signal.addEventListener("abort", onAbort, { once: true });

      let connected = false;
      req.on("socket", (socket) => {
        if (socket.connecting) {
          socket.once("connect", () => {
            connected = true;
          });
        } else {
          connected = true;
        }
      });

      req.on("error", (err) => {
        if (connected) {
          connectedSocketErrors.add(err);
        }
        rejectOnce(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        const finish = () => {
          const body =
            chunks.length > 0
              ? Buffer.concat(chunks, Math.min(totalBytes, MAX_WEBHOOK_RESPONSE_BODY_BYTES))
                  .subarray(0, MAX_WEBHOOK_RESPONSE_BODY_BYTES)
                  .toString("utf8")
              : undefined;
          resolveOnce(body !== undefined ? { status, body } : { status });
        };

        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
          const remaining = MAX_WEBHOOK_RESPONSE_BODY_BYTES - totalBytes;
          if (remaining > 0) {
            chunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
            totalBytes += Math.min(buf.byteLength, remaining);
          }
          if (totalBytes >= MAX_WEBHOOK_RESPONSE_BODY_BYTES) {
            res.destroy();
            finish();
          }
        });

        res.on("end", () => {
          finish();
        });

        res.on("close", () => {
          if (!settled && !request.signal.aborted) {
            finish();
          }
        });

        res.on("error", () => {
          if (!settled && !request.signal.aborted) {
            finish();
          }
        });
      });

      req.end(bodyBuffer);
    });
  };
}

/** Default IP-pinned HTTP(S) transport for webhook deliveries. */
export const sendPinnedWebhookRequest: WebhookTransport = createPinnedWebhookTransport();
