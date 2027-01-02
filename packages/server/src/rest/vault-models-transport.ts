import { type RequestOptions as HttpRequestOptions, request as httpRequest } from "node:http";
import { type RequestOptions as HttpsRequestOptions, request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { classifyIpAddress, isBlockedSleepTestIp, type PinnedAddress } from "@loredesk/core";

export const MAX_VAULT_MODELS_RESPONSE_BYTES = 1_048_576; // 1 MiB across all pages

export class VaultModelsResponseTooLargeError extends Error {
  constructor(message = "Provider response exceeded 1 MiB limit.") {
    super(message);
    this.name = "VaultModelsResponseTooLargeError";
  }
}

export class VaultModelsRedirectError extends Error {
  readonly statusCode: number | undefined;

  constructor(statusCode?: number) {
    super("Provider redirect blocked. Check the Base URL.");
    this.name = "VaultModelsRedirectError";
    this.statusCode = statusCode;
  }
}

export class VaultModelsSsrfConnectError extends Error {
  constructor(message = "URL blocked by SSRF policy. Check the Base URL.") {
    super(message);
    this.name = "VaultModelsSsrfConnectError";
  }
}

export interface VaultModelsGetRequest {
  url: URL;
  addresses: readonly PinnedAddress[];
  allowPrivate: boolean;
  headers: Record<string, string>;
  maxBytes: number;
  signal: AbortSignal;
  /** Optional test fetch override (reuses existing `sleepTestFetch` hook). */
  fetchImpl?: typeof globalThis.fetch;
}

export interface VaultModelsGetResponse {
  status: number;
  body: string;
  bytesRead: number;
}

function abortReasonToError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim() !== "") return new Error(reason);
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const haystacks = [error.message];
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    haystacks.push(cause.message);
  } else if (typeof cause === "string") {
    haystacks.push(cause);
  }
  return haystacks.some((msg) => /redirect/i.test(msg));
}

/**
 * Builds a Node `net` `lookup` callback pinned to `pinnedAddress` that re-checks
 * `isBlockedSleepTestIp` at TCP connect time to defeat DNS rebinding TOCTOU.
 */
export function createPinnedVaultModelsLookup(
  pinnedAddress: PinnedAddress,
  allowPrivate: boolean,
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
      fail(new VaultModelsSsrfConnectError("Invalid pinned IP address."));
      return;
    }

    if (isBlockedSleepTestIp(pinnedIp, allowPrivate)) {
      const kind = classifyIpAddress(pinnedIp) ?? "disallowed";
      fail(new VaultModelsSsrfConnectError(`Blocked ${kind} IP address at connect time.`));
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

async function readBoundedFetchResponse(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<VaultModelsGetResponse> {
  if (isRedirectStatus(res.status)) {
    await res.body?.cancel().catch(() => {});
    throw new VaultModelsRedirectError(res.status);
  }

  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new VaultModelsResponseTooLargeError();
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    const onAbort = () => {
      void reader.cancel(abortReasonToError(signal.reason)).catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (true) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          throw abortReasonToError(signal.reason);
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new VaultModelsResponseTooLargeError();
          }
          chunks.push(value);
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      status: res.status,
      body: new TextDecoder("utf-8").decode(merged),
      bytesRead: totalBytes,
    };
  }

  const text = await res.text();
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > maxBytes) {
    throw new VaultModelsResponseTooLargeError();
  }
  return {
    status: res.status,
    body: text,
    bytesRead: byteLength,
  };
}

function sendSinglePinnedGet(params: {
  url: URL;
  pinnedAddress: PinnedAddress;
  allowPrivate: boolean;
  headers: Record<string, string>;
  maxBytes: number;
  signal: AbortSignal;
}): Promise<{ response?: VaultModelsGetResponse; preConnectError?: unknown }> {
  const { url, pinnedAddress, allowPrivate, headers, maxBytes, signal } = params;
  const protocol = url.protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    return Promise.reject(new VaultModelsSsrfConnectError("Unsupported protocol."));
  }
  if (signal.aborted) {
    return Promise.reject(abortReasonToError(signal.reason));
  }

  const isHttps = protocol === "https:";
  const bareHost = url.hostname.replace(/^\[|\]$/g, "");
  const hostIpFamily = isIP(bareHost);
  const pinnedIp = pinnedAddress.address.trim().replace(/^\[|\]$/g, "");
  const pinnedFamily = isIP(pinnedIp);
  if (pinnedFamily !== 4 && pinnedFamily !== 6) {
    return Promise.reject(new VaultModelsSsrfConnectError("Invalid pinned IP address."));
  }

  // Node's net.Socket skips custom `lookup` for IP literals, so enforce the same connect-time
  // check here before opening the socket.
  if (isBlockedSleepTestIp(pinnedIp, allowPrivate)) {
    return Promise.reject(new VaultModelsSsrfConnectError());
  }

  const port = url.port !== "" ? Number.parseInt(url.port, 10) : isHttps ? 443 : 80;
  const path = `${url.pathname}${url.search}`;
  const reqHeaders: Record<string, string> = {
    ...headers,
    Host: url.host,
  };

  const pinnedLookup = createPinnedVaultModelsLookup(
    { address: pinnedIp, family: pinnedFamily },
    allowPrivate,
  );

  const baseOptions: HttpRequestOptions = {
    hostname: hostIpFamily !== 0 ? pinnedIp : bareHost,
    port,
    path,
    method: "GET",
    headers: reqHeaders,
    agent: false,
    family: pinnedFamily,
    lookup: pinnedLookup,
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let activeRes: { destroy: (err?: Error) => void } | null = null;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    const resolveOnce = (value: {
      response?: VaultModelsGetResponse;
      preConnectError?: unknown;
    }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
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
      };
      req = httpsRequest(httpsOptions);
    } else {
      req = httpRequest(baseOptions);
    }

    const onAbort = () => {
      const err = abortReasonToError(signal.reason);
      activeRes?.destroy(err);
      req.destroy(err);
      rejectOnce(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });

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
      if (err instanceof VaultModelsSsrfConnectError || signal.aborted) {
        rejectOnce(err);
        return;
      }
      if (!connected) {
        resolveOnce({ preConnectError: err });
        return;
      }
      rejectOnce(err);
    });

    req.on("response", (res) => {
      connected = true;
      activeRes = res;
      const status = res.statusCode ?? 0;

      if (isRedirectStatus(status)) {
        rejectOnce(new VaultModelsRedirectError(status));
        res.destroy();
        req.destroy();
        return;
      }

      const rawLength = res.headers["content-length"];
      const contentLengthStr = Array.isArray(rawLength) ? rawLength[0] : rawLength;
      if (contentLengthStr !== undefined) {
        const declared = Number.parseInt(contentLengthStr, 10);
        if (Number.isFinite(declared) && declared > maxBytes) {
          rejectOnce(new VaultModelsResponseTooLargeError());
          res.destroy();
          req.destroy();
          return;
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          rejectOnce(new VaultModelsResponseTooLargeError());
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(buf);
      });

      res.on("end", () => {
        if (settled) return;
        const body = chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString("utf8") : "";
        resolveOnce({ response: { status, body, bytesRead: totalBytes } });
      });

      res.on("error", (err) => {
        rejectOnce(err);
      });

      res.on("aborted", () => {
        if (!settled) {
          rejectOnce(
            signal.aborted ? abortReasonToError(signal.reason) : new Error("Response aborted"),
          );
        }
      });
    });

    req.end();
  });
}

/**
 * Executes a single SSRF-hardened GET request for provider model listing.
 * Uses the injected `fetchImpl` in tests or an IP-pinned `node:http`/`node:https` transport
 * in production with pre-connect address fallback (e.g. `::1` -> `127.0.0.1` on localhost).
 */
export async function executeVaultModelsGet(
  request: VaultModelsGetRequest,
): Promise<VaultModelsGetResponse> {
  if (request.fetchImpl !== undefined) {
    let res: Response;
    try {
      res = await request.fetchImpl(request.url.toString(), {
        method: "GET",
        headers: request.headers,
        redirect: "error",
        signal: request.signal,
      });
    } catch (err) {
      if (isRedirectFetchError(err)) {
        throw new VaultModelsRedirectError();
      }
      throw err;
    }
    return readBoundedFetchResponse(res, request.maxBytes, request.signal);
  }

  if (request.addresses.length === 0) {
    throw new VaultModelsSsrfConnectError("No validated addresses available.");
  }

  let lastPreConnectError: unknown;
  for (const addr of request.addresses) {
    const attempt = await sendSinglePinnedGet({
      url: request.url,
      pinnedAddress: addr,
      allowPrivate: request.allowPrivate,
      headers: request.headers,
      maxBytes: request.maxBytes,
      signal: request.signal,
    });
    if (attempt.response !== undefined) {
      return attempt.response;
    }
    lastPreConnectError = attempt.preConnectError;
  }

  throw lastPreConnectError ?? new Error("Could not connect to provider.");
}
