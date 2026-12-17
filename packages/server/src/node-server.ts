import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import {
  type AgentWriteMode,
  type Clock,
  type Desk,
  openDesk,
  type SleepConfig,
} from "@loredesk/core";
import type { Hono } from "hono";
import { type AuthMode, resolveAuthMode } from "./actor.js";
import { createApp } from "./app.js";
import { removeServerDiscovery, writeServerDiscovery } from "./discovery.js";

export interface StartNodeServerOptions {
  /** Existing desk to serve. When omitted, opens `dbPath`. */
  desk?: Desk;
  /** SQLite file path or ':memory:' (default ':memory:' when desk is provided, else './lore.db'). */
  dbPath?: string;
  host?: string;
  port?: number;
  clock?: Clock;
  agentWrites?: AgentWriteMode;
  defaultActor?: string;
  /** Require Bearer token auth even on loopback hosts (e.g. behind a reverse proxy or tunnel). */
  requireToken?: boolean;
  /** Enable public read-only mode (token auth for writers plus anonymous reads). */
  publicRead?: boolean;
  /** Anonymous requests-per-minute limit in `public-read` mode (default 600; `0` disables). */
  publicRateLimit?: number;
  /**
   * Trust `CF-Connecting-IP` / `X-Forwarded-For` for anonymous rate-limit bucketing in
   * `public-read` mode (default `false`). Enable only behind a trusted reverse proxy/tunnel.
   */
  trustProxy?: boolean;
  /** Explicit auth mode (`publicRead: true` wins; non-loopback hosts and `requireToken: true` force `"token"`). */
  authMode?: AuthMode;
  /** Directory containing built static web UI (`index.html`), or `false` to disable. */
  uiDir?: string | false;
  /** Write `<dbPath>.server.json` for single-writer stdio MCP discovery (default true for file DBs). */
  writeDiscovery?: boolean;
  /** Optional sleep trigger and guardrail settings. */
  sleep?: SleepConfig;
  /** Optional scheduler tick interval override in milliseconds (default 30_000). */
  schedulerTickMs?: number;
}

export interface RunningNodeServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  readonly authMode: AuthMode;
  readonly desk: Desk;
  readonly app: Hono;
  close(): Promise<void>;
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function discoveryHostFor(host: string): string {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "0.0.0.0") return "127.0.0.1";
  if (normalized === "::") return "[::1]";
  return formatHostForUrl(host);
}

/**
 * Starts the Loredesk HTTP server (Hono on Node) and registers its discovery file
 * so `loredesk mcp` processes proxy to it instead of opening a second SQLite writer.
 */
export async function startNodeServer(
  options: StartNodeServerOptions = {},
): Promise<RunningNodeServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4747;
  const rawDbPath = options.dbPath ?? (options.desk ? ":memory:" : "./lore.db");
  const dbPath = rawDbPath === ":memory:" ? ":memory:" : resolve(rawDbPath);
  const authMode = resolveAuthMode({
    host,
    ...(options.requireToken !== undefined ? { requireToken: options.requireToken } : {}),
    ...(options.publicRead !== undefined ? { publicRead: options.publicRead } : {}),
    ...(options.authMode !== undefined ? { authMode: options.authMode } : {}),
  });

  const ownsDesk = options.desk === undefined;
  const desk =
    options.desk ??
    (await openDesk({
      path: dbPath,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.agentWrites !== undefined ? { agentWrites: options.agentWrites } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.schedulerTickMs !== undefined
        ? { schedulerTickMs: options.schedulerTickMs }
        : {}),
    }));

  const app = createApp({
    desk,
    dbPath,
    authMode,
    ...(options.defaultActor !== undefined ? { defaultActor: options.defaultActor } : {}),
    ...(options.publicRateLimit !== undefined ? { publicRateLimit: options.publicRateLimit } : {}),
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    ...(options.uiDir !== undefined ? { uiDir: options.uiDir } : {}),
  });

  await desk.scheduler.persistConfig();
  const stopSweep = desk.scratch.startSweep();
  const stopScheduler = desk.scheduler.start(
    options.schedulerTickMs !== undefined ? { tickIntervalMs: options.schedulerTickMs } : {},
  );

  let server: ReturnType<typeof serve>;
  let actualPort: number;
  try {
    const started = await new Promise<{ server: ReturnType<typeof serve>; port: number }>(
      (resolvePromise, rejectPromise) => {
        const s = serve(
          { fetch: app.fetch, hostname: host, port: requestedPort },
          (info: AddressInfo) => {
            resolvePromise({ server: s, port: info.port });
          },
        );
        s.on("error", rejectPromise);
      },
    );
    server = started.server;
    actualPort = started.port;
  } catch (error) {
    stopScheduler();
    stopSweep();
    if (ownsDesk) await desk.close();
    throw error;
  }

  const url = `http://${formatHostForUrl(host)}:${actualPort}`;
  const discoveryUrl = `http://${discoveryHostFor(host)}:${actualPort}`;
  const useDiscovery = (options.writeDiscovery ?? true) && dbPath !== ":memory:";
  if (useDiscovery) {
    await writeServerDiscovery(dbPath, {
      url: discoveryUrl,
      pid: process.pid,
      db: dbPath,
      auth: authMode,
    });
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    stopScheduler();
    stopSweep();
    if (useDiscovery) {
      await removeServerDiscovery(dbPath, discoveryUrl);
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
    if (ownsDesk) {
      await desk.close();
    }
  };

  return { url, host, port: actualPort, dbPath, authMode, desk, app, close };
}
