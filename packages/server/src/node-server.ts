import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import {
  type AgentWriteMode,
  ANONYMOUS_ACL_ACTOR,
  bootstrapAdminFromEnv,
  type Clock,
  createEmbeddingProviderFromEnv,
  type Desk,
  type EmbeddingProvider,
  hasReadRestrictions,
  LocalVaultStore,
  openDesk,
  parseActorId,
  type SleepConfig,
  type WebhookChannel,
  type WebhookDnsLookup,
} from "@loredesk/core";
import type { Hono } from "hono";
import { type AuthMode, DEFAULT_LOCAL_ACTOR, resolveAuthMode } from "./actor.js";
import { createApp } from "./app.js";
import { removeServerDiscovery, writeServerDiscovery } from "./discovery.js";
import { GitSyncDispatcher, parseGitSyncBoolEnv } from "./git-sync/index.js";
import { MCP_SERVER_VERSION } from "./mcp/server.js";
import type { SleepRunner } from "./rest/sleep-redact.js";
import { detectInstallMethod, SystemUpdateService } from "./system-update.js";
import {
  parseWebhookAllowPrivateEnv,
  type SmtpTransport,
  WebhookDispatcher,
  type WebhookTransport,
} from "./webhooks/index.js";

export interface StartNodeServerWebhookOptions {
  /** Permit loopback/private webhook targets (default: `LOREDESK_WEBHOOK_ALLOW_PRIVATE=1`, else false). */
  allowPrivate?: boolean;
  /** Injectable DNS lookup for SSRF checks (used by both registration and delivery). */
  lookup?: WebhookDnsLookup;
  /** Injectable IP-pinned HTTP(S) transport for webhook delivery. */
  transport?: WebhookTransport;
  /** Injectable IP-pinned SMTP(S) transport for email webhook delivery. */
  smtpTransport?: SmtpTransport;
  /** Background webhook dispatcher tick interval in ms (default 1_000). */
  tickIntervalMs?: number;
  /** Per-request HTTP delivery timeout in ms (default 10_000). */
  requestTimeoutMs?: number;
  /** Start the background webhook dispatcher (default true). */
  enabled?: boolean;
}

export interface StartNodeServerGitSyncOptions {
  /** Permit loopback/private HTTPS or SSH remotes (default: `LOREDESK_GIT_SYNC_ALLOW_PRIVATE=1`, else false). */
  allowPrivate?: boolean;
  /** Permit local filesystem / file:// remotes (default: `LOREDESK_GIT_SYNC_ALLOW_LOCAL=1`, else false). */
  allowLocalRemote?: boolean;
  /** Background Git sync dispatcher tick interval in ms (default 1_000). */
  tickIntervalMs?: number;
  /** Per-git-command timeout in ms (default 60_000). */
  timeoutMs?: number;
  /** Start the background Git sync dispatcher (default true). */
  enabled?: boolean;
}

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
  /** Public base URL for canonical, Open Graph, sitemap, robots.txt, and clickable MCP task URLs. */
  publicUrl?: string;
  /** Optional explicit Web UI base URL override for clickable MCP task URLs. */
  uiBaseUrl?: string;
  /**
   * Trust `CF-Connecting-IP` / `X-Forwarded-For` for anonymous rate-limit bucketing in
   * `public-read` mode (default `false`). Enable only behind a trusted reverse proxy/tunnel.
   */
  trustProxy?: boolean;
  /** Explicit auth mode (`publicRead: true` wins; non-loopback hosts and `requireToken: true` force `"token"`). */
  authMode?: AuthMode;
  /** Directory containing built static web UI (`index.html`), or `false` to disable. */
  uiDir?: string | false;
  /** Disable Web UI, public pages (`/p/*`), `/sitemap.xml`, and `/robots.txt` (headless API sidecar mode). */
  headless?: boolean;
  /** Enable MCP Streamable HTTP endpoint at `/mcp` (default `true`). */
  mcp?: boolean;
  /** Optional environment map used for admin bootstrap and env-backed server settings (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Write `<dbPath>.server.json` for single-writer stdio MCP discovery (default true for file DBs). */
  writeDiscovery?: boolean;
  /** Optional sleep trigger and guardrail settings. */
  sleep?: SleepConfig;
  /** Optional scheduler tick interval override in milliseconds (default 30_000). */
  schedulerTickMs?: number;
  /** Optional webhook SSRF / dispatcher settings. */
  webhooks?: StartNodeServerWebhookOptions;
  /** Optional Git sync OKF mirror / dispatcher settings. */
  gitSync?: StartNodeServerGitSyncOptions;
  /** Optional embedding provider for hybrid vector search (defaults to LOREDESK_EMBEDDING_* env vars; off by default). */
  embeddingProvider?: EmbeddingProvider;
  /** Optional stderr writer for startup warnings (defaults to `process.stderr.write`). */
  stderr?: (text: string) => void;
  /** Optional local sleep runner callback for POST /api/v1/sleep/run. */
  sleepRunner?: SleepRunner;
  /**
   * Enable local encrypted vault endpoints (`/api/v1/vault/*`, `/api/v1/sleep/test`) and local
   * filesystem vault loading. Defaults to `authMode === "local"` (explicitly enabled by `loredesk serve`).
   */
  allowLocalVault?: boolean;
  /** Optional encrypted local credentials vault instance (ignored when `allowLocalVault` is false). */
  vault?: LocalVaultStore;
  /** Optional path to the encrypted local vault file (ignored when `allowLocalVault` is false). */
  vaultPath?: string;
  /** Optional injectable fetch implementation for /api/v1/sleep/test and vault credential test endpoints. */
  sleepTestFetch?: typeof globalThis.fetch;
  /**
   * Enable local Web UI self-upgrade endpoints (`GET /api/system/update`, `POST /api/system/upgrade`).
   * Defaults to `authMode === "local"` (never enabled in `public-read` or non-loopback `token` mode unless explicitly opted in).
   */
  allowSelfUpgrade?: boolean;
  /** Optional injected SystemUpdateService (overrides the default instance when self-upgrade is enabled). */
  systemUpdate?: SystemUpdateService;
  /** Optional restart callback invoked after graceful `close()` when a self-upgrade finishes. */
  onRestart?: () => void | Promise<void>;
}

export interface RunningNodeServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  readonly authMode: AuthMode;
  readonly desk: Desk;
  readonly app: Hono;
  readonly webhookDispatcher: WebhookDispatcher;
  readonly gitSyncDispatcher: GitSyncDispatcher;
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
 * Idempotently registers outbound notification webhooks configured via environment variables:
 * - `LOREDESK_NOTIFY_SLACK_URL` (channel: `"slack"`)
 * - `LOREDESK_NOTIFY_DISCORD_URL` (channel: `"discord"`)
 * - `LOREDESK_NOTIFY_TELEGRAM_URL` (channel: `"telegram"`)
 * - `LOREDESK_NOTIFY_NTFY_URL` (channel: `"ntfy"`)
 * - `LOREDESK_NOTIFY_EMAIL_URL` (channel: `"email"`)
 * - `LOREDESK_NOTIFY_WEBHOOK_URL` (channel: `"generic"`)
 *
 * Each webhook uses `filter_mode: "blocking_human"` and optional `LOREDESK_NOTIFY_SECRET`.
 * Skips any URL that is already registered. Never logs URLs or secrets.
 */
export async function bootstrapNotifyWebhooksFromEnv(
  desk: Desk,
  actor: string,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const entries: readonly { envKey: string; channel: WebhookChannel }[] = [
    { envKey: "LOREDESK_NOTIFY_SLACK_URL", channel: "slack" },
    { envKey: "LOREDESK_NOTIFY_DISCORD_URL", channel: "discord" },
    { envKey: "LOREDESK_NOTIFY_TELEGRAM_URL", channel: "telegram" },
    { envKey: "LOREDESK_NOTIFY_NTFY_URL", channel: "ntfy" },
    { envKey: "LOREDESK_NOTIFY_EMAIL_URL", channel: "email" },
    { envKey: "LOREDESK_NOTIFY_WEBHOOK_URL", channel: "generic" },
  ];
  const rawSecret = env.LOREDESK_NOTIFY_SECRET?.trim();
  const secret = rawSecret !== undefined && rawSecret !== "" ? rawSecret : undefined;

  let registered = 0;
  for (const { envKey, channel } of entries) {
    const rawUrl = env[envKey]?.trim();
    if (rawUrl === undefined || rawUrl === "") continue;
    if (await desk.webhooks.hasWebhookForUrl(rawUrl)) continue;
    await desk.webhooks.register(actor, {
      url: rawUrl,
      channel,
      filter_mode: "blocking_human",
      ...(secret !== undefined ? { secret } : {}),
    });
    registered += 1;
  }
  return registered;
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

  const env = options.env ?? process.env;
  const envAllowPrivate = parseWebhookAllowPrivateEnv(env.LOREDESK_WEBHOOK_ALLOW_PRIVATE);
  const webhookAllowPrivate = options.webhooks?.allowPrivate ?? envAllowPrivate;
  const gitSyncAllowPrivate =
    options.gitSync?.allowPrivate ?? parseGitSyncBoolEnv(env.LOREDESK_GIT_SYNC_ALLOW_PRIVATE);
  const gitSyncAllowLocal =
    options.gitSync?.allowLocalRemote ?? parseGitSyncBoolEnv(env.LOREDESK_GIT_SYNC_ALLOW_LOCAL);

  const ownsDesk = options.desk === undefined;
  const embeddingProvider = ownsDesk
    ? (options.embeddingProvider ?? createEmbeddingProviderFromEnv(env))
    : undefined;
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
      ...(embeddingProvider !== undefined ? { embeddingProvider } : {}),
      webhooks: {
        allowPrivate: webhookAllowPrivate,
        ...(options.webhooks?.lookup !== undefined ? { lookup: options.webhooks.lookup } : {}),
      },
      gitSync: {
        allowPrivate: gitSyncAllowPrivate,
        allowLocalRemote: gitSyncAllowLocal,
        ...(options.gitSync?.timeoutMs !== undefined
          ? { timeoutMs: options.gitSync.timeoutMs }
          : {}),
      },
    }));

  try {
    const adminBootstrap = await bootstrapAdminFromEnv(desk, env);
    const candidateActor =
      adminBootstrap.bootstrapped && adminBootstrap.actor !== undefined
        ? adminBootstrap.actor.id
        : (options.defaultActor ?? DEFAULT_LOCAL_ACTOR);
    const notifyActor =
      parseActorId(candidateActor).kind === "human" ? candidateActor : DEFAULT_LOCAL_ACTOR;
    await bootstrapNotifyWebhooksFromEnv(desk, notifyActor, env);
    await desk.gitSync.bootstrapFromEnv(env, notifyActor);
  } catch (error) {
    if (ownsDesk) await desk.close();
    throw error;
  }

  const effectiveAllowPrivate =
    options.webhooks?.allowPrivate ?? (ownsDesk ? webhookAllowPrivate : desk.webhooks.allowPrivate);
  const webhookDispatcher = new WebhookDispatcher({
    webhooks: desk.webhooks,
    clock: desk.clock,
    allowPrivate: effectiveAllowPrivate,
    ...(options.webhooks?.lookup !== undefined ? { lookup: options.webhooks.lookup } : {}),
    ...(options.webhooks?.transport !== undefined ? { transport: options.webhooks.transport } : {}),
    ...(options.webhooks?.smtpTransport !== undefined
      ? { smtpTransport: options.webhooks.smtpTransport }
      : {}),
    ...(options.webhooks?.tickIntervalMs !== undefined
      ? { tickIntervalMs: options.webhooks.tickIntervalMs }
      : {}),
    ...(options.webhooks?.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.webhooks.requestTimeoutMs }
      : {}),
  });
  const gitSyncDispatcher = new GitSyncDispatcher({
    desk,
    ...(options.gitSync?.tickIntervalMs !== undefined
      ? { tickIntervalMs: options.gitSync.tickIntervalMs }
      : {}),
    ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
  });

  const allowSelfUpgrade =
    options.allowSelfUpgrade !== undefined
      ? options.allowSelfUpgrade && authMode !== "public-read"
      : authMode === "local";
  let closeRef: () => Promise<void> = async () => {};
  const systemUpdate =
    options.systemUpdate ??
    (allowSelfUpgrade
      ? new SystemUpdateService({
          currentVersion: MCP_SERVER_VERSION,
          installMethod: detectInstallMethod({ env }),
          onRestart: async () => {
            await closeRef();
            await options.onRestart?.();
          },
        })
      : undefined);

  const allowLocalVault =
    options.allowLocalVault !== undefined ? options.allowLocalVault : authMode === "local";
  const vault = allowLocalVault
    ? (options.vault ??
      new LocalVaultStore({
        ...(options.vaultPath !== undefined ? { vaultPath: options.vaultPath } : {}),
        env,
        clock: desk.clock,
      }))
    : undefined;

  const app = createApp({
    desk,
    dbPath,
    authMode,
    version: MCP_SERVER_VERSION,
    allowSelfUpgrade,
    allowLocalVault,
    ...(vault !== undefined ? { vault } : {}),
    ...(options.sleepTestFetch !== undefined ? { sleepTestFetch: options.sleepTestFetch } : {}),
    ...(systemUpdate !== undefined ? { systemUpdate } : {}),
    ...(options.defaultActor !== undefined ? { defaultActor: options.defaultActor } : {}),
    ...(options.publicRateLimit !== undefined ? { publicRateLimit: options.publicRateLimit } : {}),
    ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
    ...(options.uiBaseUrl !== undefined ? { uiBaseUrl: options.uiBaseUrl } : {}),
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.mcp !== undefined ? { mcp: options.mcp } : {}),
    ...(options.sleepRunner !== undefined ? { sleepRunner: options.sleepRunner } : {}),
    webhookTestSender: (target) => webhookDispatcher.sendTest(target),
    ...(options.gitSync?.enabled === false
      ? {}
      : { onGitSyncPublish: () => gitSyncDispatcher.notifyPublish() }),
    env,
    ...(options.headless
      ? { uiDir: false }
      : options.uiDir !== undefined
        ? { uiDir: options.uiDir }
        : {}),
  });

  await desk.scheduler.persistConfig();
  const stopSweep = desk.scratch.startSweep();
  const stopScheduler = desk.scheduler.start(
    options.schedulerTickMs !== undefined ? { tickIntervalMs: options.schedulerTickMs } : {},
  );
  const stopWebhooks =
    options.webhooks?.enabled === false
      ? () => {}
      : webhookDispatcher.start(
          options.webhooks?.tickIntervalMs !== undefined
            ? { tickIntervalMs: options.webhooks.tickIntervalMs }
            : {},
        );
  const stopGitSync =
    options.gitSync?.enabled === false
      ? () => {}
      : gitSyncDispatcher.start(
          options.gitSync?.tickIntervalMs !== undefined
            ? { tickIntervalMs: options.gitSync.tickIntervalMs }
            : {},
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
    stopGitSync();
    stopWebhooks();
    stopScheduler();
    stopSweep();
    if (ownsDesk) await desk.close();
    throw error;
  }

  const url = `http://${formatHostForUrl(host)}:${actualPort}`;
  const discoveryUrl = `http://${discoveryHostFor(host)}:${actualPort}`;
  const useDiscovery = (options.writeDiscovery ?? true) && dbPath !== ":memory:";
  if (useDiscovery) {
    const deskId = await desk.getDeskId();
    await writeServerDiscovery(dbPath, {
      url: discoveryUrl,
      pid: process.pid,
      db: dbPath,
      desk_id: deskId,
      auth: authMode,
    });
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    stopGitSync();
    stopWebhooks();
    stopScheduler();
    stopSweep();
    await gitSyncDispatcher.whenIdle();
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
  closeRef = close;

  const writeStderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  if (authMode === "public-read") {
    const anonAcl = await desk.acl.viewFor(ANONYMOUS_ACL_ACTOR);
    if (hasReadRestrictions(anonAcl)) {
      writeStderr(
        `public-read: anonymous visitors are restricted by ACL rules of '${ANONYMOUS_ACL_ACTOR}'.\n`,
      );
    } else if (await desk.acl.hasRestrictiveRules()) {
      writeStderr(
        `warning: --public-read is enabled on a desk with restrictive ACL rules (none/read) and no read-restrictive ACL rules for '${ANONYMOUS_ACL_ACTOR}'. Anonymous visitors bypass ACL and can read all published concepts. Restrict them with 'loredesk acl set ${ANONYMOUS_ACL_ACTOR} <prefix> none'.\n`,
      );
    }
  }

  return {
    url,
    host,
    port: actualPort,
    dbPath,
    authMode,
    desk,
    app,
    webhookDispatcher,
    gitSyncDispatcher,
    close,
  };
}
