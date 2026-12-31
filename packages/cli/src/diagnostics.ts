import { constants, existsSync, realpathSync, type Stats, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { extractWebhookUrlSecrets, redactSecrets } from "@loredesk/core";
import {
  type AuthMode,
  discoveryFilePath,
  isUnspecifiedHost,
  MCP_SERVER_VERSION,
  type ServerDiscoveryInfo,
} from "@loredesk/server";
import type { CliConfig } from "./args.js";
import { normalizeBaseUrl, resolveCustomDbPath } from "./connect.js";
import {
  CONNECT_CLIENT_IDS,
  type ConnectClientStatus,
  type ConnectEnvironment,
  checkConnectStatus,
  createConnectEnvironment,
  getClientDisplayName,
  redactConnectSecrets,
} from "./connect-setup.js";

export const MIN_NODE_VERSION = { major: 22, minor: 16, patch: 0 } as const;
export const DEFAULT_STATUS_TIMEOUT_MS = 500;
export const DEFAULT_DOCTOR_TIMEOUT_MS = 1500;
const DEFAULT_PORT = 4747;
const READ_ONLY_BUSY_TIMEOUT_MS = 500;

export type DiagnosticMode = "local" | "remote";
export type DiagnosticCheckStatus = "pass" | "warn" | "fail";
export type DiagnosticCheckId = "node_version" | "database" | "server" | "mcp" | "port" | "clients";
export type OnboardingState = "empty" | "partial" | "ready";

export interface DiagnosticCheck {
  id: DiagnosticCheckId;
  name: string;
  status: DiagnosticCheckStatus;
  detail: string;
  hint?: string;
}

export interface DeskDoctorSummary {
  pass: number;
  warn: number;
  fail: number;
}

export interface DeskDoctorReport {
  ok: boolean;
  exit_code: 0 | 1;
  version: string;
  mode: DiagnosticMode;
  summary: DeskDoctorSummary;
  checks: DiagnosticCheck[];
}

export interface DeskStatusDbInfo {
  path: string | null;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  size_bytes: number | null;
  desk_id: string | null;
  schema_version: number | null;
  error?: string;
}

export interface DeskStatusServerInfo {
  running: boolean;
  url: string;
  source: "url" | "sidecar" | "default";
  auth: AuthMode | null;
  desk_id: string | null;
  desk_id_match: boolean | null;
  error?: string;
}

export interface DeskStatusCounts {
  concepts: number;
  tasks: {
    total: number;
    open: number;
    waiting_on: number;
    blocked: number;
  };
  actors: number;
  connected_agents: number;
}

export interface DeskStatusClientsInfo {
  mode: DiagnosticMode;
  expected_target: string;
  detected: number;
  connected: number;
  outdated: number;
  disconnected: number;
  error: number;
  items: ConnectClientStatus[];
}

export interface DeskStatusNextStep {
  label: string;
  command: string;
}

export interface DeskStatusReport {
  version: string;
  mode: DiagnosticMode;
  db: DeskStatusDbInfo;
  server: DeskStatusServerInfo;
  counts: DeskStatusCounts | null;
  onboarding: OnboardingState;
  clients: DeskStatusClientsInfo;
  next_steps: DeskStatusNextStep[];
}

export interface PortCheckResult {
  inUse: boolean;
  code?: string;
  error?: string;
}

export interface DiagnosticsOptions {
  config: CliConfig;
  explicitDb?: string | undefined;
  env?: Record<string, string | undefined>;
  connectEnv?: ConnectEnvironment;
  fetch?: typeof globalThis.fetch;
  nodeVersion?: string;
  checkPortInUse?: (port: number, host: string) => Promise<PortCheckResult>;
  statusTimeoutMs?: number;
  doctorTimeoutMs?: number;
  version?: string;
}

const URL_USERINFO_RE = /(?<![A-Za-z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@?#"'`<>]+)@/g;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&])(access_token|refresh_token|id_token|client_secret|token|password|secret|api_key|apikey)=([^&#\s"'`<>]*)/gi;
const SENSITIVE_QUERY_NAMES = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "token",
  "password",
  "secret",
  "api_key",
  "apikey",
]);

/**
 * Collects known secret values from CLI config and environment variables so exact matches
 * are always stripped from diagnostic output (text, JSON, hints, and error messages).
 */
export function collectDiagnosticSecrets(
  config: Pick<CliConfig, "token" | "url"> | undefined,
  env: Record<string, string | undefined> | undefined,
): string[] {
  const secrets = new Set<string>();
  const add = (value: string | undefined) => {
    if (value === undefined) return;
    const trimmed = value.trim();
    if (trimmed !== "") {
      secrets.add(trimmed);
    }
  };

  add(config?.token);
  add(env?.LOREDESK_TOKEN);
  add(env?.LOREDESK_ADMIN_TOKEN);
  add(env?.GITHUB_TOKEN);
  add(env?.LOREDESK_NOTIFY_SECRET);
  add(env?.LOREDESK_NOTIFY_SLACK_URL);
  add(env?.LOREDESK_NOTIFY_DISCORD_URL);
  add(env?.LOREDESK_NOTIFY_TELEGRAM_URL);
  add(env?.LOREDESK_NOTIFY_NTFY_URL);
  add(env?.LOREDESK_NOTIFY_EMAIL_URL);
  add(env?.LOREDESK_NOTIFY_WEBHOOK_URL);

  for (const notifyUrl of [
    env?.LOREDESK_NOTIFY_SLACK_URL,
    env?.LOREDESK_NOTIFY_DISCORD_URL,
    env?.LOREDESK_NOTIFY_TELEGRAM_URL,
    env?.LOREDESK_NOTIFY_NTFY_URL,
    env?.LOREDESK_NOTIFY_EMAIL_URL,
    env?.LOREDESK_NOTIFY_WEBHOOK_URL,
  ]) {
    if (notifyUrl === undefined || notifyUrl.trim() === "") continue;
    for (const token of extractWebhookUrlSecrets(notifyUrl.trim())) {
      secrets.add(token);
    }
  }

  for (const rawUrl of [config?.url, env?.LOREDESK_URL]) {
    if (rawUrl === undefined || rawUrl.trim() === "") continue;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.password.length >= 4) {
        secrets.add(parsed.password);
        try {
          const decoded = decodeURIComponent(parsed.password);
          if (decoded.length >= 4) secrets.add(decoded);
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
      for (const [key, val] of parsed.searchParams.entries()) {
        if (SENSITIVE_QUERY_NAMES.has(key.toLowerCase()) && val.length >= 4) {
          secrets.add(val);
        }
      }
    } catch {
      // Malformed URLs are still handled by regex redaction below.
    }
  }

  return [...secrets];
}

/**
 * Redacts all secret tokens (`ld_*`, `ghp_*`, `Bearer ...`), URL userinfo credentials,
 * sensitive URL query parameters, and any known secret values from diagnostic text.
 */
export function redactDiagnosticSecrets(
  text: string,
  knownSecrets: readonly string[] = [],
): string {
  let out = text.replace(URL_USERINFO_RE, (_match, scheme: string, userinfo: string) => {
    const colonIdx = userinfo.indexOf(":");
    if (colonIdx !== -1) {
      const user = userinfo.slice(0, colonIdx);
      return user === "" ? `${scheme}[REDACTED]@` : `${scheme}${user}:[REDACTED]@`;
    }
    return `${scheme}[REDACTED]@`;
  });

  out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1$2=[REDACTED]");
  out = redactConnectSecrets(out, knownSecrets);
  out = redactSecrets(out, knownSecrets);
  return out;
}

/**
 * Recursively applies `redactDiagnosticSecrets` to every string inside a diagnostic report
 * object or array so secrets can never leak in text or `--json` output.
 */
export function redactDiagnosticValue<T>(value: T, knownSecrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return redactDiagnosticSecrets(value, knownSecrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnosticValue(item, knownSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = redactDiagnosticValue(entry, knownSecrets);
      }
    }
    return out as T;
  }
  return value;
}

function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg;
  return JSON.stringify(arg);
}

function resolveEffectiveCustomDbPath(
  config: CliConfig,
  explicitDb: string | undefined,
): string | undefined {
  const candidate = explicitDb ?? (config.dbPath !== "./lore.db" ? config.dbPath : undefined);
  return resolveCustomDbPath(candidate);
}

function buildServeCommand(config: CliConfig, customDbPath: string | undefined): string {
  const parts = ["loredesk", "serve"];
  if (customDbPath !== undefined) {
    parts.push("--db", quoteShellArg(customDbPath));
  }
  if (config.port !== DEFAULT_PORT && config.port > 0) {
    parts.push("--port", String(config.port));
  }
  return parts.join(" ");
}

function buildServePortCommand(port: number, customDbPath: string | undefined): string {
  const parts = ["loredesk", "serve"];
  if (customDbPath !== undefined) {
    parts.push("--db", quoteShellArg(customDbPath));
  }
  parts.push("--port", String(port));
  return parts.join(" ");
}

function buildInitCommand(customDbPath: string | undefined): string {
  return customDbPath !== undefined
    ? `loredesk init --db ${quoteShellArg(customDbPath)}`
    : "loredesk init";
}

function buildImportCommand(customDbPath: string | undefined): string {
  return customDbPath !== undefined
    ? `loredesk import --from markdown ./docs --db ${quoteShellArg(customDbPath)}`
    : "loredesk import --from markdown ./docs";
}

function buildConnectCommand(options: {
  clients?: readonly string[];
  url?: string;
  customDbPath?: string;
  print?: boolean;
}): string {
  const parts = ["loredesk", "connect"];
  if (options.print) {
    parts.push("--print");
  }
  if (options.clients !== undefined && options.clients.length > 0) {
    parts.push("--client", options.clients.join(","));
  }
  if (options.url !== undefined) {
    parts.push("--url", quoteShellArg(options.url));
  } else if (options.customDbPath !== undefined) {
    parts.push("--db", quoteShellArg(options.customDbPath));
  }
  return parts.join(" ");
}

function resolveProbeHost(host: string): string {
  return isUnspecifiedHost(host) ? "127.0.0.1" : host;
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function buildDefaultServerUrl(config: CliConfig): string {
  const host = formatHostForUrl(resolveProbeHost(config.host));
  return `http://${host}:${config.port}`;
}

function extractPortFromUrl(rawUrl: string, fallbackPort: number): number {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port !== "") {
      const port = Number.parseInt(parsed.port, 10);
      if (Number.isSafeInteger(port) && port >= 0 && port <= 65535) {
        return port;
      }
    }
    return parsed.protocol === "https:" ? 443 : 80;
  } catch {
    return fallbackPort;
  }
}

function parseAuthMode(value: unknown): AuthMode | null {
  return value === "local" || value === "token" || value === "public-read" ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReadonlySqliteError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("errcode" in error && typeof error.errcode === "number") {
    const primary = error.errcode & 0xff;
    if (primary === 8 || primary === 14) return true;
  }
  return /readonly database|unable to open database file/i.test(error.message);
}

function isNoSuchTableError(error: unknown): boolean {
  return error instanceof Error && /no such table:/i.test(error.message);
}

function openSqliteReadOnly<T>(realPath: string, fn: (db: DatabaseSync) => T): T {
  const immutableUri = `${pathToFileURL(realPath).href}?immutable=1`;
  const hasWal = () => existsSync(`${realPath}-wal`) || existsSync(`${realPath}-shm`);

  const runOn = (location: string): T => {
    const db = new DatabaseSync(location, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${READ_ONLY_BUSY_TIMEOUT_MS}`);
      return fn(db);
    } finally {
      db.close();
    }
  };

  if (!hasWal()) {
    return runOn(immutableUri);
  }

  try {
    return runOn(realPath);
  } catch (error) {
    if (isReadonlySqliteError(error)) {
      return runOn(immutableUri);
    }
    throw error;
  }
}

function queryCount(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { count?: unknown } | undefined;
  return typeof row?.count === "number" && Number.isFinite(row.count) ? row.count : 0;
}

interface LocalDbInspection {
  dbPath: string;
  parentDir: string;
  parentExists: boolean;
  parentIsDirectory: boolean;
  exists: boolean;
  isDirectory: boolean;
  sizeBytes: number | null;
  readable: boolean;
  writable: boolean;
  quickCheckOk: boolean | null;
  quickCheckError?: string;
  hasSchemaTable: boolean;
  schemaVersion: number | null;
  deskId: string | null;
  counts: DeskStatusCounts | null;
  error?: string;
}

function tryStatSync(targetPath: string): Stats | undefined {
  try {
    return statSync(targetPath);
  } catch {
    return undefined;
  }
}

async function checkFileAccess(filePath: string, mode: number): Promise<boolean> {
  try {
    await access(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

async function inspectLocalDatabase(
  rawDbPath: string,
  options: { runQuickCheck: boolean; readCounts: boolean },
): Promise<LocalDbInspection> {
  const dbPath = resolve(rawDbPath);
  const parentDir = dirname(dbPath);
  const parentStat = tryStatSync(parentDir);
  const parentExists = parentStat !== undefined;
  const parentIsDirectory = parentStat?.isDirectory() ?? false;

  let fileStat: Stats | undefined;
  let realPath: string | undefined;
  try {
    fileStat = statSync(dbPath);
    if (!fileStat.isDirectory()) {
      realPath = realpathSync(dbPath);
    }
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        dbPath,
        parentDir,
        parentExists,
        parentIsDirectory,
        exists: false,
        isDirectory: false,
        sizeBytes: null,
        readable: false,
        writable: false,
        quickCheckOk: null,
        hasSchemaTable: false,
        schemaVersion: null,
        deskId: null,
        counts: null,
      };
    }
    return {
      dbPath,
      parentDir,
      parentExists,
      parentIsDirectory,
      exists: false,
      isDirectory: false,
      sizeBytes: null,
      readable: false,
      writable: false,
      quickCheckOk: null,
      hasSchemaTable: false,
      schemaVersion: null,
      deskId: null,
      counts: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (fileStat.isDirectory()) {
    return {
      dbPath,
      parentDir,
      parentExists,
      parentIsDirectory,
      exists: true,
      isDirectory: true,
      sizeBytes: null,
      readable: false,
      writable: false,
      quickCheckOk: null,
      hasSchemaTable: false,
      schemaVersion: null,
      deskId: null,
      counts: null,
      error: `Database path '${dbPath}' is a directory, not a file`,
    };
  }

  const sizeBytes = fileStat.size;
  const canRead = await checkFileAccess(dbPath, constants.R_OK);
  // On POSIX, check mode write bits in addition to access(W_OK) so read-only files (e.g. 0444)
  // are still detected when running under root in containers/CI.
  const hasPosixWriteBit = process.platform === "win32" || (fileStat.mode & 0o222) !== 0;
  const canWrite = hasPosixWriteBit && (await checkFileAccess(dbPath, constants.W_OK));

  if (!canRead || realPath === undefined) {
    return {
      dbPath,
      parentDir,
      parentExists,
      parentIsDirectory,
      exists: true,
      isDirectory: false,
      sizeBytes,
      readable: false,
      writable: canWrite,
      quickCheckOk: null,
      hasSchemaTable: false,
      schemaVersion: null,
      deskId: null,
      counts: null,
      error: `Database file '${dbPath}' is not readable`,
    };
  }

  try {
    return openSqliteReadOnly(realPath, (db) => {
      let quickCheckOk: boolean | null = null;
      let quickCheckError: string | undefined;

      if (options.runQuickCheck) {
        const rows = db.prepare("PRAGMA quick_check").all() as { quick_check?: unknown }[];
        const messages = rows
          .map((row) => (typeof row.quick_check === "string" ? row.quick_check : ""))
          .filter((msg) => msg !== "");
        if (messages.length === 1 && messages[0] === "ok") {
          quickCheckOk = true;
        } else {
          quickCheckOk = false;
          quickCheckError = messages.join("; ") || "PRAGMA quick_check failed";
        }
      }

      let hasSchemaTable = false;
      let schemaVersion: number | null = null;
      try {
        schemaVersion = queryCount(db, "SELECT COUNT(*) AS count FROM schema_migrations");
        hasSchemaTable = true;
      } catch (err) {
        if (!isNoSuchTableError(err)) throw err;
      }

      let deskId: string | null = null;
      try {
        const row = db.prepare("SELECT value FROM desk_settings WHERE key = ?").get("desk_id") as
          | { value?: unknown }
          | undefined;
        if (typeof row?.value === "string" && row.value.trim() !== "") {
          deskId = row.value.trim();
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) throw err;
      }

      let counts: DeskStatusCounts | null = null;
      if (options.readCounts && hasSchemaTable) {
        const concepts = queryCount(db, "SELECT COUNT(*) AS count FROM concepts");
        const taskTotal = queryCount(db, "SELECT COUNT(*) AS count FROM tasks");
        const taskOpen = queryCount(
          db,
          "SELECT COUNT(*) AS count FROM tasks WHERE state IN ('open', 'claimed')",
        );
        const taskWaitingOn = queryCount(
          db,
          "SELECT COUNT(*) AS count FROM tasks WHERE blocks IS NOT NULL AND state NOT IN ('done', 'cancelled')",
        );
        const taskBlocked = queryCount(
          db,
          "SELECT COUNT(*) AS count FROM tasks WHERE state = 'blocked'",
        );
        const actors = queryCount(db, "SELECT COUNT(*) AS count FROM actors");
        const connectedAgents = queryCount(
          db,
          "SELECT COUNT(*) AS count FROM actors WHERE kind = 'agent'",
        );
        counts = {
          concepts,
          tasks: {
            total: taskTotal,
            open: taskOpen,
            waiting_on: taskWaitingOn,
            blocked: taskBlocked,
          },
          actors,
          connected_agents: connectedAgents,
        };
      }

      return {
        dbPath,
        parentDir,
        parentExists,
        parentIsDirectory,
        exists: true,
        isDirectory: false,
        sizeBytes,
        readable: true,
        writable: canWrite,
        quickCheckOk,
        ...(quickCheckError !== undefined ? { quickCheckError } : {}),
        hasSchemaTable,
        schemaVersion,
        deskId,
        counts,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      dbPath,
      parentDir,
      parentExists,
      parentIsDirectory,
      exists: true,
      isDirectory: false,
      sizeBytes,
      readable: false,
      writable: canWrite,
      quickCheckOk: options.runQuickCheck ? false : null,
      ...(options.runQuickCheck ? { quickCheckError: message } : {}),
      hasSchemaTable: false,
      schemaVersion: null,
      deskId: null,
      counts: null,
      error: message,
    };
  }
}

interface HealthProbeResult {
  ok: boolean;
  status?: number;
  deskId: string | null;
  auth: AuthMode | null;
  error?: string;
}

async function probeHealthEndpoint(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: typeof globalThis.fetch,
): Promise<HealthProbeResult> {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/v1/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        deskId: null,
        auth: null,
        error: `HTTP ${res.status}`,
      };
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return {
        ok: false,
        status: res.status,
        deskId: null,
        auth: null,
        error: "Invalid JSON response from /api/v1/health",
      };
    }
    if (!isPlainObject(data) || data.ok !== true) {
      return {
        ok: false,
        status: res.status,
        deskId: null,
        auth: null,
        error: "Response from /api/v1/health did not report ok: true",
      };
    }
    const deskId =
      typeof data.desk_id === "string" && data.desk_id.trim() !== "" ? data.desk_id.trim() : null;
    const auth = parseAuthMode(data.auth);
    return {
      ok: true,
      status: res.status,
      deskId,
      auth,
    };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "AbortError"
        ? `timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      ok: false,
      deskId: null,
      auth: null,
      error: reason,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readSidecarServerUrl(dbPath: string): Promise<string | undefined> {
  const sidecarPath = discoveryFilePath(dbPath);
  if (sidecarPath === undefined || !existsSync(sidecarPath)) return undefined;
  try {
    const raw = await readFile(sidecarPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ServerDiscoveryInfo>;
    if (typeof parsed.url !== "string" || parsed.url.trim() === "") return undefined;
    return normalizeBaseUrl(parsed.url);
  } catch {
    return undefined;
  }
}

interface ResolvedServerProbe {
  url: string;
  source: "url" | "sidecar" | "default";
  probe: HealthProbeResult;
  invalidUrlError?: string;
}

async function probeTargetServer(options: {
  config: CliConfig;
  localDbPath: string | undefined;
  timeoutMs: number;
  fetchFn: typeof globalThis.fetch;
}): Promise<ResolvedServerProbe> {
  const { config, localDbPath, timeoutMs, fetchFn } = options;

  if (config.url !== undefined) {
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(config.url);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        url: config.url.trim(),
        source: "url",
        probe: { ok: false, deskId: null, auth: null, error: reason },
        invalidUrlError: reason,
      };
    }
    const probe = await probeHealthEndpoint(baseUrl, timeoutMs, fetchFn);
    return { url: baseUrl, source: "url", probe };
  }

  const defaultUrl = buildDefaultServerUrl(config);
  const sidecarUrl =
    localDbPath !== undefined ? await readSidecarServerUrl(localDbPath) : undefined;
  const sidecarPort =
    sidecarUrl !== undefined ? extractPortFromUrl(sidecarUrl, config.port) : undefined;
  const preferSidecar =
    sidecarUrl !== undefined &&
    (config.port === DEFAULT_PORT || config.port === 0 || sidecarPort === config.port);

  if (preferSidecar && sidecarUrl !== undefined) {
    const sidecarProbe = await probeHealthEndpoint(sidecarUrl, timeoutMs, fetchFn);
    if (sidecarProbe.ok || sidecarUrl === defaultUrl || config.port === 0) {
      return { url: sidecarUrl, source: "sidecar", probe: sidecarProbe };
    }
    const defaultProbe = await probeHealthEndpoint(defaultUrl, timeoutMs, fetchFn);
    if (defaultProbe.ok) {
      return { url: defaultUrl, source: "default", probe: defaultProbe };
    }
    return { url: defaultUrl, source: "default", probe: defaultProbe };
  }

  if (config.port === 0) {
    return {
      url: defaultUrl,
      source: "default",
      probe: {
        ok: false,
        deskId: null,
        auth: null,
        error: "No running server sidecar found and --port is 0",
      },
    };
  }

  const defaultProbe = await probeHealthEndpoint(defaultUrl, timeoutMs, fetchFn);
  return { url: defaultUrl, source: "default", probe: defaultProbe };
}

function parseJsonRpcResponsePayload(
  rawBody: string,
  contentType: string,
): Record<string, unknown> | undefined {
  const trimmed = rawBody.trim();
  if (trimmed === "") return undefined;

  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  if (contentType.toLowerCase().includes("text/event-stream") || !trimmed.startsWith("{")) {
    const events = trimmed.split(/\r?\n\r?\n/);
    for (const block of events) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (dataLines.length === 0) continue;
      const parsed = tryParse(dataLines.join("\n").trim());
      if (parsed !== undefined && ("result" in parsed || "error" in parsed)) {
        return parsed;
      }
    }
  }

  return tryParse(trimmed);
}

interface McpInitializeProbeResult {
  ok: boolean;
  status?: number;
  serverName?: string;
  serverVersion?: string;
  error?: string;
}

async function probeMcpInitialize(options: {
  baseUrl: string;
  token: string | undefined;
  timeoutMs: number;
  version: string;
  fetchFn: typeof globalThis.fetch;
}): Promise<McpInitializeProbeResult> {
  const mcpUrl = `${options.baseUrl.replace(/\/+$/, "")}/mcp`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options.token !== undefined && options.token.trim() !== "") {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();
  try {
    const res = await options.fetchFn(mcpUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "loredesk-doctor", version: options.version },
        },
      }),
      redirect: "error",
      signal: controller.signal,
    });

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();

    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        status: res.status,
        error: `HTTP ${res.status}`,
      };
    }

    const parsed = parseJsonRpcResponsePayload(text, contentType);
    if (parsed === undefined) {
      return {
        ok: false,
        status: res.status,
        error: "Invalid JSON-RPC/SSE response from /mcp",
      };
    }
    if (isPlainObject(parsed.error)) {
      const msg =
        typeof parsed.error.message === "string"
          ? parsed.error.message
          : JSON.stringify(parsed.error);
      return {
        ok: false,
        status: res.status,
        error: `JSON-RPC error: ${msg}`,
      };
    }
    if (!isPlainObject(parsed.result) || !isPlainObject(parsed.result.serverInfo)) {
      return {
        ok: false,
        status: res.status,
        error: "Missing result.serverInfo in MCP initialize response",
      };
    }
    const serverInfo = parsed.result.serverInfo;
    return {
      ok: true,
      status: res.status,
      ...(typeof serverInfo.name === "string" ? { serverName: serverInfo.name } : {}),
      ...(typeof serverInfo.version === "string" ? { serverVersion: serverInfo.version } : {}),
    };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "AbortError"
        ? `timed out after ${options.timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      ok: false,
      error: reason,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function defaultCheckPortInUse(port: number, host: string): Promise<PortCheckResult> {
  if (port === 0) {
    return { inUse: false };
  }
  return await new Promise<PortCheckResult>((resolveCheck) => {
    const server = createServer();
    server.unref();

    const finish = (result: PortCheckResult) => {
      server.removeAllListeners();
      resolveCheck(result);
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        finish({ inUse: true, code: "EADDRINUSE" });
      } else {
        finish({
          inUse: false,
          ...(err.code !== undefined ? { code: err.code } : {}),
          error: err.message,
        });
      }
    });

    server.once("listening", () => {
      server.close(() => finish({ inUse: false }));
    });

    try {
      server.listen(port, host);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      finish({ inUse: false, error: message });
    }
  });
}

function parseNodeVersion(
  raw: string,
): { major: number; minor: number; patch: number; normalized: string } | undefined {
  const cleaned = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    normalized: cleaned,
  };
}

function isNodeVersionSupported(version: { major: number; minor: number; patch: number }): boolean {
  if (version.major !== MIN_NODE_VERSION.major) {
    return version.major > MIN_NODE_VERSION.major;
  }
  if (version.minor !== MIN_NODE_VERSION.minor) {
    return version.minor > MIN_NODE_VERSION.minor;
  }
  return version.patch >= MIN_NODE_VERSION.patch;
}

function summarizeClients(
  mode: DiagnosticMode,
  expectedTarget: string,
  items: ConnectClientStatus[],
): DeskStatusClientsInfo {
  const detectedItems = items.filter((item) => item.detected);
  return {
    mode,
    expected_target: expectedTarget,
    detected: detectedItems.length,
    connected: detectedItems.filter((item) => item.status === "connected").length,
    outdated: detectedItems.filter((item) => item.status === "outdated").length,
    disconnected: detectedItems.filter((item) => item.status === "disconnected").length,
    error: detectedItems.filter((item) => item.status === "error").length,
    items,
  };
}

function computeOnboardingState(options: {
  mode: DiagnosticMode;
  counts: DeskStatusCounts | null;
  serverRunning: boolean;
  connectedClients: number;
}): OnboardingState {
  if (options.mode === "remote") {
    if (options.serverRunning && options.connectedClients > 0) return "ready";
    if (options.serverRunning || options.connectedClients > 0) return "partial";
    return "empty";
  }
  if (options.counts === null) return "empty";
  const hasKnowledge = options.counts.concepts > 0;
  const hasAgent = options.counts.connected_agents > 0 || options.connectedClients > 0;
  if (!hasKnowledge && !hasAgent) return "empty";
  if (hasKnowledge && hasAgent) return "ready";
  return "partial";
}

/**
 * Runs a fast (<1s locally), non-mutating status check of the Loredesk database,
 * running server, counts, onboarding state, connected AI clients, and next steps.
 * Never creates a database file if the target database does not exist yet.
 */
export async function runDeskStatus(options: DiagnosticsOptions): Promise<DeskStatusReport> {
  const { config } = options;
  const env = options.env ?? process.env;
  const version = options.version ?? MCP_SERVER_VERSION;
  const timeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const knownSecrets = collectDiagnosticSecrets(config, env);
  const mode: DiagnosticMode = config.url !== undefined ? "remote" : "local";
  const customDbPath =
    mode === "local" ? resolveEffectiveCustomDbPath(config, options.explicitDb) : undefined;
  const connectEnv = options.connectEnv ?? createConnectEnvironment({ env });

  let localInspection: LocalDbInspection | undefined;
  if (mode === "local" && config.dbPath !== ":memory:") {
    localInspection = await inspectLocalDatabase(config.dbPath, {
      runQuickCheck: false,
      readCounts: true,
    });
  }

  const targetServer = await probeTargetServer({
    config,
    localDbPath: mode === "local" && config.dbPath !== ":memory:" ? config.dbPath : undefined,
    timeoutMs,
    fetchFn,
  });

  const localDeskId = localInspection?.deskId ?? null;
  const serverDeskId = targetServer.probe.deskId;
  const deskIdMatch =
    mode === "local" && targetServer.probe.ok && localDeskId !== null
      ? serverDeskId === localDeskId
      : null;

  const serverRunning = targetServer.probe.ok && deskIdMatch !== false;
  let serverError: string | undefined;
  if (deskIdMatch === false) {
    serverError = `Server at ${targetServer.url} is serving a different Loredesk database`;
  } else if (!targetServer.probe.ok && targetServer.probe.error !== undefined) {
    serverError = targetServer.probe.error;
  }

  const serverInfo: DeskStatusServerInfo = {
    running: serverRunning,
    url: targetServer.url,
    source: targetServer.source,
    auth: targetServer.probe.ok ? targetServer.probe.auth : null,
    desk_id: serverDeskId,
    desk_id_match: deskIdMatch,
    ...(serverError !== undefined ? { error: serverError } : {}),
  };

  const dbInfo: DeskStatusDbInfo =
    mode === "remote"
      ? {
          path: null,
          exists: false,
          readable: false,
          writable: false,
          size_bytes: null,
          desk_id: serverDeskId,
          schema_version: null,
        }
      : config.dbPath === ":memory:"
        ? {
            path: ":memory:",
            exists: false,
            readable: false,
            writable: false,
            size_bytes: null,
            desk_id: null,
            schema_version: null,
          }
        : {
            path: localInspection?.dbPath ?? resolve(config.dbPath),
            exists: localInspection?.exists ?? false,
            readable: localInspection?.readable ?? false,
            writable: localInspection?.writable ?? false,
            size_bytes: localInspection?.sizeBytes ?? null,
            desk_id: localDeskId,
            schema_version: localInspection?.schemaVersion ?? null,
            ...(localInspection?.error !== undefined ? { error: localInspection.error } : {}),
          };

  const mcpUrlForClients =
    mode === "remote" ? `${targetServer.url.replace(/\/+$/, "")}/mcp` : undefined;
  const connectReport = await checkConnectStatus({
    env: connectEnv,
    mode,
    ...(customDbPath !== undefined ? { customDbPath } : {}),
    ...(mcpUrlForClients !== undefined ? { mcpUrl: mcpUrlForClients } : {}),
  });

  const clientsInfo = summarizeClients(mode, connectReport.expectedTarget, connectReport.clients);
  const counts = mode === "local" ? (localInspection?.counts ?? null) : null;
  const onboarding = computeOnboardingState({
    mode,
    counts,
    serverRunning,
    connectedClients: clientsInfo.connected,
  });

  const nextSteps: DeskStatusNextStep[] = [];
  const attentionClients = connectReport.clients
    .filter((c) => c.detected && (c.status === "outdated" || c.status === "error"))
    .map((c) => c.client);

  if (mode === "local") {
    if (!dbInfo.exists && config.dbPath !== ":memory:") {
      nextSteps.push({
        label: "Initialize a new desk",
        command: buildInitCommand(customDbPath),
      });
    } else if (dbInfo.exists && !dbInfo.readable) {
      nextSteps.push({
        label: "Diagnose database issue",
        command:
          customDbPath !== undefined
            ? `loredesk doctor --db ${quoteShellArg(customDbPath)}`
            : "loredesk doctor",
      });
    }

    if (!serverRunning) {
      nextSteps.push({
        label: "Start the Loredesk server",
        command: buildServeCommand(config, customDbPath),
      });
    }

    if (counts !== null && counts.concepts === 0) {
      nextSteps.push({
        label: "Import docs or notes into the desk",
        command: buildImportCommand(customDbPath),
      });
    }

    if (attentionClients.length > 0) {
      nextSteps.push({
        label: "Update outdated AI client configuration",
        command: buildConnectCommand({
          clients: attentionClients,
          ...(customDbPath !== undefined ? { customDbPath } : {}),
        }),
      });
    } else if (
      clientsInfo.disconnected > 0 ||
      (counts !== null && counts.connected_agents === 0 && clientsInfo.connected === 0)
    ) {
      nextSteps.push({
        label: "Connect local AI clients",
        command: buildConnectCommand({
          ...(customDbPath !== undefined ? { customDbPath } : {}),
        }),
      });
    }
  } else {
    if (!serverRunning) {
      nextSteps.push({
        label: "Diagnose remote server connectivity",
        command: `loredesk doctor --url ${quoteShellArg(targetServer.url)}`,
      });
    }
    if (attentionClients.length > 0) {
      nextSteps.push({
        label: "Update outdated AI client configuration",
        command: buildConnectCommand({
          clients: attentionClients,
          url: targetServer.url,
        }),
      });
    } else if (clientsInfo.disconnected > 0 || clientsInfo.connected === 0) {
      nextSteps.push({
        label: "Connect AI clients to remote desk",
        command: buildConnectCommand({ url: targetServer.url }),
      });
    }
  }

  const report: DeskStatusReport = {
    version,
    mode,
    db: dbInfo,
    server: serverInfo,
    counts,
    onboarding,
    clients: clientsInfo,
    next_steps: nextSteps,
  };

  return redactDiagnosticValue(report, knownSecrets);
}

/**
 * Runs the 6 structured `loredesk doctor` checks (Node.js version, database, server health,
 * MCP initialize handshake, port availability, and AI client configs) without creating any
 * database file if missing, redacting all secrets across the entire report.
 */
export async function runDeskDoctor(options: DiagnosticsOptions): Promise<DeskDoctorReport> {
  const { config } = options;
  const env = options.env ?? process.env;
  const version = options.version ?? MCP_SERVER_VERSION;
  const timeoutMs = options.doctorTimeoutMs ?? DEFAULT_DOCTOR_TIMEOUT_MS;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const checkPortInUse = options.checkPortInUse ?? defaultCheckPortInUse;
  const knownSecrets = collectDiagnosticSecrets(config, env);
  const mode: DiagnosticMode = config.url !== undefined ? "remote" : "local";
  const customDbPath =
    mode === "local" ? resolveEffectiveCustomDbPath(config, options.explicitDb) : undefined;
  const connectEnv = options.connectEnv ?? createConnectEnvironment({ env });
  const serveCmd = buildServeCommand(config, customDbPath);

  const checks: DiagnosticCheck[] = [];

  // 1. Node.js version (>= 22.16.0)
  const rawNodeVersion = options.nodeVersion ?? process.versions.node;
  const parsedNode = parseNodeVersion(rawNodeVersion);
  if (parsedNode !== undefined && isNodeVersionSupported(parsedNode)) {
    checks.push({
      id: "node_version",
      name: "Node.js version",
      status: "pass",
      detail: `Node.js v${parsedNode.normalized} (>= 22.16.0 required)`,
    });
  } else {
    checks.push({
      id: "node_version",
      name: "Node.js version",
      status: "fail",
      detail: `Node.js ${rawNodeVersion.startsWith("v") ? rawNodeVersion : `v${rawNodeVersion}`} does not meet >= 22.16.0`,
      hint: "Upgrade Node.js to >= 22.16.0 (required by Loredesk)",
    });
  }

  // 2. Database check
  let localInspection: LocalDbInspection | undefined;
  if (mode === "remote") {
    const remoteDisplayUrl = config.url?.trim() ?? "";
    checks.push({
      id: "database",
      name: "Database",
      status: "pass",
      detail: `Remote mode — storage managed by ${remoteDisplayUrl}`,
    });
  } else if (config.dbPath === ":memory:") {
    checks.push({
      id: "database",
      name: "Database",
      status: "warn",
      detail: "In-memory database (':memory:') is not persisted on disk",
      hint: "Pass --db <path> to use a persistent SQLite database",
    });
  } else {
    localInspection = await inspectLocalDatabase(config.dbPath, {
      runQuickCheck: true,
      readCounts: false,
    });
    const dbPath = localInspection.dbPath;
    const quotedDb = quoteShellArg(dbPath);

    if (localInspection.isDirectory) {
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Database path '${dbPath}' is a directory, not a file`,
        hint: `Pass a SQLite file path with --db ${quoteShellArg(resolve(dbPath, "lore.db"))}`,
      });
    } else if (!localInspection.parentExists) {
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Parent directory '${localInspection.parentDir}' does not exist`,
        hint: `mkdir -p ${quoteShellArg(localInspection.parentDir)}`,
      });
    } else if (!localInspection.parentIsDirectory) {
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Parent path '${localInspection.parentDir}' is not a directory`,
        hint: "Pass a valid database file path with --db <path>",
      });
    } else if (!localInspection.exists) {
      const initCmd = buildInitCommand(customDbPath);
      const serveDbHint = `loredesk serve --db ${quotedDb}`;
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Database file '${dbPath}' does not exist`,
        hint: `${initCmd} (or ${serveDbHint})`,
      });
    } else if (!localInspection.readable) {
      const detail =
        localInspection.quickCheckOk === false && localInspection.quickCheckError !== undefined
          ? `Database '${dbPath}' is corrupt or unreadable: ${localInspection.quickCheckError}`
          : `Database '${dbPath}' is not readable${localInspection.error ? `: ${localInspection.error}` : ""}`;
      const hint =
        localInspection.quickCheckOk === false
          ? `Restore '${dbPath}' from backup or create a fresh desk with '${buildInitCommand(customDbPath)}'`
          : `chmod u+rw ${quotedDb}`;
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail,
        hint,
      });
    } else if (!localInspection.writable) {
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Database file '${dbPath}' is read-only (not writable)`,
        hint: `chmod u+w ${quotedDb}`,
      });
    } else if (localInspection.quickCheckOk === false) {
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Database '${dbPath}' failed PRAGMA quick_check: ${localInspection.quickCheckError ?? "integrity error"}`,
        hint: `Restore '${dbPath}' from backup or create a fresh desk with '${buildInitCommand(customDbPath)}'`,
      });
    } else if (!localInspection.hasSchemaTable || (localInspection.schemaVersion ?? 0) === 0) {
      checks.push({
        id: "database",
        name: "Database",
        status: "fail",
        detail: `Database '${dbPath}' is missing Loredesk schema_migrations metadata`,
        hint: `${buildInitCommand(customDbPath)} (or loredesk serve --db ${quotedDb})`,
      });
    } else {
      const deskSuffix =
        localInspection.deskId !== null ? `, desk_id: ${localInspection.deskId}` : "";
      checks.push({
        id: "database",
        name: "Database",
        status: "pass",
        detail: `SQLite database at ${dbPath} passed PRAGMA quick_check (${localInspection.schemaVersion} migrations${deskSuffix})`,
      });
    }
  }

  // 3. Server check
  const targetServer = await probeTargetServer({
    config,
    localDbPath: mode === "local" && config.dbPath !== ":memory:" ? config.dbPath : undefined,
    timeoutMs,
    fetchFn,
  });

  const localDeskId = localInspection?.deskId ?? null;
  const serverDeskId = targetServer.probe.deskId;
  const serverMismatch =
    mode === "local" &&
    targetServer.probe.ok &&
    localDeskId !== null &&
    serverDeskId !== null &&
    serverDeskId !== localDeskId;

  let serverPassed = false;
  if (targetServer.invalidUrlError !== undefined) {
    checks.push({
      id: "server",
      name: "Server",
      status: "fail",
      detail: targetServer.invalidUrlError,
      hint: "Pass a valid http:// or https:// base URL with --url <url>",
    });
  } else if (serverMismatch) {
    const mismatchPort = extractPortFromUrl(targetServer.url, config.port);
    const dbArgPath = localInspection?.dbPath ?? resolve(config.dbPath);
    checks.push({
      id: "server",
      name: "Server",
      status: "fail",
      detail: `Server at ${targetServer.url} is serving a different Loredesk database`,
      hint: `loredesk serve --db ${quoteShellArg(dbArgPath)} --port ${mismatchPort}`,
    });
  } else if (targetServer.probe.ok) {
    serverPassed = true;
    const authPart = targetServer.probe.auth !== null ? `auth: ${targetServer.probe.auth}` : "ok";
    const deskPart =
      mode === "local" && localDeskId !== null && serverDeskId === localDeskId
        ? ", desk_id verified"
        : "";
    checks.push({
      id: "server",
      name: "Server",
      status: "pass",
      detail: `Reachable at ${targetServer.url} (${authPart}${deskPart})`,
    });
  } else {
    checks.push({
      id: "server",
      name: "Server",
      status: "fail",
      detail: `Server at ${targetServer.url} is not reachable (${targetServer.probe.error ?? "connection failed"})`,
      hint:
        mode === "remote"
          ? `Verify the remote Loredesk server is running at ${targetServer.url}`
          : serveCmd,
    });
  }

  // 4. MCP endpoint check
  if (!serverPassed) {
    checks.push({
      id: "mcp",
      name: "MCP endpoint",
      status: "fail",
      detail: "Skipped: server is not reachable",
      hint:
        mode === "remote"
          ? `Start or verify the remote server first at ${targetServer.url}`
          : `Start the server first: ${serveCmd}`,
    });
  } else {
    const mcpProbe = await probeMcpInitialize({
      baseUrl: targetServer.url,
      token: config.token,
      timeoutMs,
      version,
      fetchFn,
    });
    const mcpUrl = `${targetServer.url.replace(/\/+$/, "")}/mcp`;

    if (mcpProbe.ok) {
      const infoText = [mcpProbe.serverName, mcpProbe.serverVersion].filter(Boolean).join(" ");
      checks.push({
        id: "mcp",
        name: "MCP endpoint",
        status: "pass",
        detail: `MCP initialize succeeded at ${mcpUrl}${infoText ? ` (${infoText})` : ""}`,
      });
    } else if (mcpProbe.status === 401) {
      checks.push({
        id: "mcp",
        name: "MCP endpoint",
        status: "fail",
        detail: `MCP endpoint at ${mcpUrl} rejected request with HTTP 401 (authentication required)`,
        hint: "Set LOREDESK_TOKEN or pass --token <token> (create one with: loredesk actor add agent:local --print-token)",
      });
    } else if (mcpProbe.status === 404) {
      checks.push({
        id: "mcp",
        name: "MCP endpoint",
        status: "fail",
        detail: `MCP endpoint at ${mcpUrl} returned HTTP 404 (MCP HTTP may be disabled)`,
        hint: `Restart server without --no-mcp: ${serveCmd}`,
      });
    } else {
      checks.push({
        id: "mcp",
        name: "MCP endpoint",
        status: "fail",
        detail: `MCP initialize failed at ${mcpUrl}: ${mcpProbe.error ?? "unknown error"}`,
        hint: `Verify ${mcpUrl} is enabled and reachable`,
      });
    }
  }

  // 5. Port check
  if (mode === "remote") {
    checks.push({
      id: "port",
      name: "Port",
      status: "pass",
      detail: "Remote mode — local port check skipped",
    });
  } else {
    const effectivePort =
      serverPassed || serverMismatch
        ? extractPortFromUrl(targetServer.url, config.port)
        : config.port;
    const nextPort = effectivePort > 0 && effectivePort < 65535 ? effectivePort + 1 : 4748;

    if (serverPassed) {
      checks.push({
        id: "port",
        name: "Port",
        status: "pass",
        detail: `Port ${effectivePort} is in use by this Loredesk server`,
      });
    } else if (serverMismatch) {
      checks.push({
        id: "port",
        name: "Port",
        status: "fail",
        detail: `Port ${effectivePort} is in use by another Loredesk server (different database)`,
        hint: buildServePortCommand(nextPort, customDbPath),
      });
    } else if (effectivePort === 0) {
      checks.push({
        id: "port",
        name: "Port",
        status: "pass",
        detail: "Port 0 uses an OS-assigned ephemeral port",
      });
    } else {
      const portResult = await checkPortInUse(effectivePort, config.host);
      if (portResult.inUse) {
        checks.push({
          id: "port",
          name: "Port",
          status: "fail",
          detail: `Port ${effectivePort} on ${config.host} is already in use (${portResult.code ?? "EADDRINUSE"})`,
          hint: buildServePortCommand(nextPort, customDbPath),
        });
      } else if (portResult.error !== undefined) {
        checks.push({
          id: "port",
          name: "Port",
          status: "fail",
          detail: `Cannot bind port ${effectivePort} on ${config.host}: ${portResult.error}`,
          hint: buildServePortCommand(nextPort, customDbPath),
        });
      } else {
        checks.push({
          id: "port",
          name: "Port",
          status: "pass",
          detail: `Port ${effectivePort} on ${config.host} is available`,
        });
      }
    }
  }

  // 6. AI clients check
  const mcpUrlForClients =
    mode === "remote" ? `${targetServer.url.replace(/\/+$/, "")}/mcp` : undefined;
  const connectReport = await checkConnectStatus({
    env: connectEnv,
    mode,
    ...(customDbPath !== undefined ? { customDbPath } : {}),
    ...(mcpUrlForClients !== undefined ? { mcpUrl: mcpUrlForClients } : {}),
  });

  const detectedClients = connectReport.clients.filter((item) => item.detected);
  const badClients = detectedClients.filter(
    (item) => item.status === "outdated" || item.status === "error",
  );
  const disconnectedClients = detectedClients.filter((item) => item.status === "disconnected");

  if (badClients.length > 0) {
    const summaryParts = badClients.map(
      (item) => `${item.client} (${item.status}: ${item.detail})`,
    );
    checks.push({
      id: "clients",
      name: "AI clients",
      status: "fail",
      detail: `${badClients.length} detected client(s) misconfigured or outdated: ${summaryParts.join("; ")}`,
      hint: buildConnectCommand({
        clients: badClients.map((item) => item.client),
        ...(mode === "remote" ? { url: targetServer.url } : {}),
        ...(customDbPath !== undefined ? { customDbPath } : {}),
      }),
    });
  } else if (detectedClients.length > 0 && disconnectedClients.length === 0) {
    const names = detectedClients.map((item) => getClientDisplayName(item.client)).join(", ");
    checks.push({
      id: "clients",
      name: "AI clients",
      status: "pass",
      detail: `${detectedClients.length} detected client(s) connected (${names})`,
    });
  } else if (detectedClients.length > 0) {
    const names = disconnectedClients.map((item) => item.client).join(", ");
    checks.push({
      id: "clients",
      name: "AI clients",
      status: "warn",
      detail: `${disconnectedClients.length} of ${detectedClients.length} detected client(s) not connected (${names})`,
      hint: buildConnectCommand({
        ...(mode === "remote" ? { url: targetServer.url } : {}),
        ...(customDbPath !== undefined ? { customDbPath } : {}),
      }),
    });
  } else {
    checks.push({
      id: "clients",
      name: "AI clients",
      status: "warn",
      detail: `No supported AI clients detected (${CONNECT_CLIENT_IDS.join(", ")})`,
      hint: buildConnectCommand({
        print: true,
        ...(mode === "remote" ? { url: targetServer.url } : {}),
      }),
    });
  }

  const summary: DeskDoctorSummary = {
    pass: checks.filter((c) => c.status === "pass").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
  };

  const report: DeskDoctorReport = {
    ok: summary.fail === 0,
    exit_code: summary.fail === 0 ? 0 : 1,
    version,
    mode,
    summary,
    checks,
  };

  return redactDiagnosticValue(report, knownSecrets);
}

/**
 * Formats a `DeskStatusReport` as concise, terminal-friendly text.
 */
export function formatDeskStatusText(report: DeskStatusReport): string {
  const lines: string[] = [`Loredesk status (v${report.version}, ${report.mode})`, ""];

  if (report.mode === "remote") {
    const deskSuffix = report.db.desk_id !== null ? ` (desk_id: ${report.db.desk_id})` : "";
    lines.push(`  Database:   remote — managed by ${report.server.url}${deskSuffix}`);
  } else if (report.db.path === ":memory:") {
    lines.push("  Database:   :memory: (in-memory)");
  } else if (!report.db.exists) {
    lines.push(`  Database:   ${report.db.path ?? "./lore.db"} (not created yet)`);
  } else if (!report.db.readable) {
    lines.push(
      `  Database:   ${report.db.path ?? "./lore.db"} (unreadable${report.db.error ? `: ${report.db.error}` : ""})`,
    );
  } else {
    const meta: string[] = [];
    if (report.db.schema_version !== null) meta.push(`schema v${report.db.schema_version}`);
    if (report.db.desk_id !== null) meta.push(`desk_id: ${report.db.desk_id}`);
    if (!report.db.writable) meta.push("read-only");
    const metaSuffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
    lines.push(`  Database:   ${report.db.path ?? "./lore.db"}${metaSuffix}`);
  }

  if (report.server.running) {
    const authPart = report.server.auth !== null ? ` (auth: ${report.server.auth})` : "";
    lines.push(`  Server:     running at ${report.server.url}${authPart}`);
  } else {
    const reason = report.server.error ? ` — ${report.server.error}` : "";
    lines.push(`  Server:     stopped (checked ${report.server.url}${reason})`);
  }

  lines.push(`  Onboarding: ${report.onboarding}`);

  if (report.counts !== null) {
    lines.push(`  Concepts:   ${report.counts.concepts}`);
    lines.push(
      `  Tasks:      ${report.counts.tasks.total} total (${report.counts.tasks.open} open, ${report.counts.tasks.waiting_on} waiting on answer, ${report.counts.tasks.blocked} blocked)`,
    );
    lines.push(
      `  Actors:     ${report.counts.actors} registered (${report.counts.connected_agents} agent(s))`,
    );
  }

  if (report.clients.detected === 0) {
    lines.push("  AI clients: none detected");
  } else {
    const parts: string[] = [];
    if (report.clients.connected > 0) parts.push(`${report.clients.connected} connected`);
    if (report.clients.outdated > 0) parts.push(`${report.clients.outdated} outdated`);
    if (report.clients.disconnected > 0) parts.push(`${report.clients.disconnected} disconnected`);
    if (report.clients.error > 0) parts.push(`${report.clients.error} error`);
    lines.push(`  AI clients: ${report.clients.detected} detected (${parts.join(", ")})`);
    for (const item of report.clients.items) {
      if (!item.detected) continue;
      lines.push(`              - ${getClientDisplayName(item.client)}: ${item.status}`);
    }
  }

  if (report.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of report.next_steps) {
      lines.push(`  - ${step.label}:`);
      lines.push(`      ${step.command}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Formats a `DeskDoctorReport` as concise, scannable diagnostic text with fix hints.
 */
export function formatDeskDoctorText(report: DeskDoctorReport): string {
  const lines: string[] = [`Loredesk doctor (v${report.version}, ${report.mode})`, ""];

  for (const check of report.checks) {
    const badge =
      check.status === "pass" ? "[PASS]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`  ${badge} ${check.name.padEnd(16)} ${check.detail}`);
    if (check.hint !== undefined) {
      lines.push(`         Fix: ${check.hint}`);
    }
  }

  lines.push(
    "",
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed`,
    "",
  );
  return lines.join("\n");
}
