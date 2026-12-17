import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { AuthMode } from "./actor.js";

export interface ServerDiscoveryInfo {
  url: string;
  pid: number;
  db: string;
  auth?: AuthMode;
}

export interface ServerHealthInfo {
  ok: true;
  db?: string;
  auth?: AuthMode;
}

export interface RunningServerInfo {
  url: string;
  auth?: AuthMode;
}

export interface FindRunningServerOptions {
  dbPath?: string;
  url?: string;
  port?: number;
  timeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 500;

function parseAuthMode(value: unknown): AuthMode | undefined {
  return value === "local" || value === "token" || value === "public-read" ? value : undefined;
}

/** Sidecar discovery file written next to a file-backed SQLite database while a server runs. */
export function discoveryFilePath(dbPath: string): string | undefined {
  if (dbPath === ":memory:") return undefined;
  return `${resolve(dbPath)}.server.json`;
}

export async function writeServerDiscovery(
  dbPath: string,
  info: ServerDiscoveryInfo,
): Promise<void> {
  const path = discoveryFilePath(dbPath);
  if (!path) return;
  await writeFile(path, `${JSON.stringify(info, null, 2)}\n`, "utf8");
}

export async function removeServerDiscovery(dbPath: string, expectedUrl?: string): Promise<void> {
  const path = discoveryFilePath(dbPath);
  if (!path) return;
  try {
    if (expectedUrl !== undefined) {
      const current = JSON.parse(await readFile(path, "utf8")) as Partial<ServerDiscoveryInfo>;
      if (current.url !== expectedUrl || current.pid !== process.pid) return;
    }
    await rm(path, { force: true });
  } catch {
    // Ignore missing or concurrently removed discovery files.
  }
}

export interface ProbeServerOptions {
  /** Override fetch redirect handling (default follows redirects as standard `fetch`). */
  redirect?: "follow" | "error" | "manual";
}

/**
 * Checks `/api/v1/health`, returning non-sensitive server info (`db`, `auth`)
 * and optionally verifying the server owns the expected database file.
 */
export async function probeServerInfo(
  url: string,
  expectedDb?: string,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
  options?: ProbeServerOptions,
): Promise<ServerHealthInfo | undefined> {
  const base = url.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${base}/api/v1/health`, {
      method: "GET",
      ...(options?.redirect !== undefined ? { redirect: options.redirect } : {}),
      signal: controller.signal,
    });
    const okStatus = options?.redirect === "manual" ? res.status === 200 : res.ok;
    if (!okStatus) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const data = (await res.json()) as { ok?: unknown; db?: unknown; auth?: unknown } | null;
    if (!data || typeof data !== "object" || data.ok !== true) return undefined;
    if (expectedDb !== undefined && expectedDb !== ":memory:") {
      if (typeof data.db !== "string" || resolve(data.db) !== resolve(expectedDb)) {
        return undefined;
      }
    }
    const auth = parseAuthMode(data.auth);
    return {
      ok: true,
      ...(typeof data.db === "string" ? { db: data.db } : {}),
      ...(auth !== undefined ? { auth } : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Checks `/api/v1/health` and optionally verifies the server owns the expected database file. */
export async function probeServerHealth(
  url: string,
  expectedDb?: string,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return (await probeServerInfo(url, expectedDb, timeoutMs)) !== undefined;
}

/**
 * Finds a live Loredesk HTTP server serving the target database (including its reported auth mode), checking:
 * 1. Explicit `url` (if provided)
 * 2. `<dbPath>.server.json` sidecar written by a running server
 * 3. `http://127.0.0.1:<port>` (when `port` is given)
 */
export async function findRunningServerInfo(
  options: FindRunningServerOptions,
): Promise<RunningServerInfo | undefined> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  if (options.url !== undefined) {
    const normalized = options.url.replace(/\/+$/, "");
    const info = await probeServerInfo(normalized, undefined, timeoutMs);
    if (!info) return undefined;
    return {
      url: normalized,
      ...(info.auth !== undefined ? { auth: info.auth } : {}),
    };
  }

  const dbPath = options.dbPath;
  if (dbPath && dbPath !== ":memory:") {
    const sidecar = discoveryFilePath(dbPath);
    if (sidecar) {
      try {
        const parsed = JSON.parse(await readFile(sidecar, "utf8")) as Partial<ServerDiscoveryInfo>;
        if (typeof parsed.url === "string") {
          const normalized = parsed.url.replace(/\/+$/, "");
          // In public-read mode `/api/v1/health` omits `db` for anonymous probes; if the sidecar
          // already matches `dbPath`, probe without requiring `data.db` on the public health response.
          const sidecarMatchesDb =
            typeof parsed.db === "string" && resolve(parsed.db) === resolve(dbPath);
          const info = await probeServerInfo(
            normalized,
            parsed.auth === "public-read" && sidecarMatchesDb ? undefined : dbPath,
            timeoutMs,
          );
          if (info) {
            const auth = info.auth ?? parseAuthMode(parsed.auth);
            return {
              url: normalized,
              ...(auth !== undefined ? { auth } : {}),
            };
          }
        }
      } catch {
        // Missing or stale discovery file.
      }
    }
  }

  if (options.port !== undefined) {
    const candidate = `http://127.0.0.1:${options.port}`;
    const info = await probeServerInfo(candidate, dbPath, timeoutMs);
    if (info) {
      return {
        url: candidate,
        ...(info.auth !== undefined ? { auth: info.auth } : {}),
      };
    }
  }

  return undefined;
}

/**
 * Finds the URL of a live Loredesk HTTP server serving the target database.
 */
export async function findRunningServer(
  options: FindRunningServerOptions,
): Promise<string | undefined> {
  const found = await findRunningServerInfo(options);
  return found?.url;
}
