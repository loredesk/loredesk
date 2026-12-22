import { Buffer } from "node:buffer";
import { existsSync, statSync } from "node:fs";
import { isIP } from "node:net";
import {
  classifyIpAddress,
  createTarGz,
  type ImportMode,
  type ImportResult,
  LoredeskError,
  openDesk,
  renderBundle,
} from "@loredesk/core";
import {
  applyConnectSetup,
  CONNECT_CLIENT_IDS,
  type ConnectClientId,
  type ConnectClientTargetPlan,
  type ConnectSetupAction,
  type ConnectSetupResult,
  createConnectEnvironment,
  detectConnectClients,
  getDefaultActorForClient,
} from "./connect-setup.js";

export const DEFAULT_PUSH_TIMEOUT_MS = 60_000;
export const PUSH_CONNECT_VALUES = [...CONNECT_CLIENT_IDS, "all"] as const;
export type PushConnectTarget = (typeof PUSH_CONNECT_VALUES)[number];

const METADATA_HOSTNAMES = new Set(["metadata.google.internal", "metadata.goog", "instance-data"]);

const MAX_ERROR_BODY_EXCERPT = 500;

export interface ValidatedPushRemoteUrl {
  baseUrl: string;
  importUrl: string;
  mcpUrl: string;
}

export interface SanitizedConnectClientOutcome {
  client: ConnectClientId;
  displayName: string;
  actor: string;
  configPath: string;
  action: ConnectSetupAction;
  changed: boolean;
  backupPath: string | null;
  diff: string | null;
  error: string | null;
}

export interface SanitizedConnectResult {
  mode: "remote";
  url: string;
  mcpUrl: string;
  ok: boolean;
  clients: SanitizedConnectClientOutcome[];
}

export interface PushDryRunResult {
  dry_run: true;
  remote: string;
  endpoint: string;
  mode: ImportMode;
  pages: number;
  tasks: number;
  events: number;
  archive_bytes: number;
  archive_size: string;
}

export interface PushSuccessResult {
  dry_run: false;
  remote: string;
  endpoint: string;
  mode: ImportMode;
  pages: number;
  tasks: number;
  events: number;
  archive_bytes: number;
  archive_size: string;
  import: ImportResult;
  connect?: SanitizedConnectResult;
}

export type PushResult = PushDryRunResult | PushSuccessResult;

export interface RunPushOptions {
  remote: string | undefined;
  token?: string;
  dbPath: string;
  mode?: string;
  dryRun?: boolean;
  connect?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof globalThis.fetch;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Replaces every occurrence of the secret token (raw and URL-encoded) with `[REDACTED]`.
 */
export function redactToken(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  const needles: string[] = [token];
  const encoded = encodeURIComponent(token);
  if (encoded !== token && encoded !== "") {
    needles.push(encoded);
  }
  // Replace longer representations first so partial substrings cannot break redaction.
  needles.sort((a, b) => b.length - a.length);
  let out = text;
  for (const needle of needles) {
    out = out.replaceAll(needle, "[REDACTED]");
  }
  return out;
}

function redactUnknown<T>(value: T, token: string | undefined): T {
  if (token === undefined || token === "") return value;
  if (typeof value === "string") {
    return redactToken(value, token) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, token)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactUnknown(val, token);
    }
    return out as T;
  }
  return value;
}

/**
 * Resolves the push token strictly from explicit `--token` or `LOREDESK_REMOTE_TOKEN`.
 * Never falls back to `LOREDESK_TOKEN` because that variable may hold a local desk token.
 */
export function resolvePushToken(
  explicitToken: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (explicitToken !== undefined) {
    const trimmed = explicitToken.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  const fromEnv = env.LOREDESK_REMOTE_TOKEN?.trim();
  return fromEnv === undefined || fromEnv === "" ? undefined : fromEnv;
}

export function parsePushMode(raw: string | undefined): ImportMode {
  if (raw === undefined) return "merge";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "merge" || normalized === "replace") {
    return normalized;
  }
  throw new LoredeskError(
    "INVALID_INPUT",
    `Invalid --mode value '${raw}': expected 'merge' or 'replace'`,
    { mode: raw },
  );
}

export function parsePushConnectTarget(raw: string | undefined): PushConnectTarget | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if ((PUSH_CONNECT_VALUES as readonly string[]).includes(normalized)) {
    return normalized as PushConnectTarget;
  }
  throw new LoredeskError(
    "INVALID_INPUT",
    `Invalid --connect value '${raw}': expected one of ${PUSH_CONNECT_VALUES.join(", ")}`,
    { connect: raw },
  );
}

function hasAuthorityCredentialsMarker(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return false;
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes("@");
}

function isAllowedLoopbackHost(bareHost: string): boolean {
  return bareHost === "localhost" || bareHost === "127.0.0.1" || bareHost === "::1";
}

function isMetadataHostname(bareHost: string): boolean {
  const noTrailingDot = bareHost.replace(/\.+$/, "");
  for (const blocked of METADATA_HOSTNAMES) {
    if (noTrailingDot === blocked || noTrailingDot.endsWith(`.${blocked}`)) {
      return true;
    }
  }
  return false;
}

function isIpv4MappedIpv6(bareHost: string): boolean {
  const lower = bareHost.toLowerCase();
  if (lower.startsWith("::ffff:")) return true;
  if (/^(?:0{1,4}:){5}ffff:/i.test(lower)) return true;
  return false;
}

/**
 * Validates and normalizes `--remote <url>` for `loredesk push`, enforcing HTTPS on
 * non-loopback hosts and blocking SSRF / private / link-local / metadata / reserved targets.
 */
export function validatePushRemoteUrl(
  rawUrl: string,
  mode: ImportMode = "merge",
): ValidatedPushRemoteUrl {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    throw new LoredeskError("INVALID_INPUT", "Invalid --remote URL: value must not be empty");
  }
  if (/\s/.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Invalid --remote URL: URL must not contain whitespace",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid --remote URL '${trimmed}': expected an https:// URL (or http:// for localhost, 127.0.0.1, or [::1])`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid --remote URL scheme '${parsed.protocol}': only https:// (or http:// for loopback) is supported`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "" || hasAuthorityCredentialsMarker(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Invalid --remote URL: embedded credentials are not allowed; pass authentication via --token or LOREDESK_REMOTE_TOKEN",
    );
  }

  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Invalid --remote URL: query strings and hash fragments are not allowed on --remote",
    );
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (bareHost === "") {
    throw new LoredeskError("INVALID_INPUT", "Invalid --remote URL: hostname is required");
  }

  if (!isAllowedLoopbackHost(bareHost)) {
    if (parsed.protocol !== "https:") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Refusing insecure http:// remote '${parsed.hostname}': https:// is required for remote hosts (http:// is only allowed for localhost, 127.0.0.1, or [::1])`,
      );
    }

    if (isMetadataHostname(bareHost)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Refusing --remote host '${parsed.hostname}': metadata hostnames are blocked`,
      );
    }

    if (isIP(bareHost) !== 0) {
      const classification = classifyIpAddress(bareHost);
      if (isIpv4MappedIpv6(bareHost) || classification !== "public") {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Refusing --remote IP '${parsed.hostname}': non-public (${classification ?? "disallowed"}) IP literals are blocked`,
        );
      }
    }
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  const baseUrl = `${parsed.origin}${normalizedPath}`;
  const importUrl = `${baseUrl}/api/v1/import?onExisting=update&mode=${mode}`;
  const mcpUrl = `${baseUrl}/mcp`;

  return { baseUrl, importUrl, mcpUrl };
}

function sanitizeConnectResult(
  raw: ConnectSetupResult,
  baseUrl: string,
  mcpUrl: string,
  token: string | undefined,
): SanitizedConnectResult {
  return {
    mode: "remote",
    url: baseUrl,
    mcpUrl,
    ok: raw.ok,
    clients: raw.clients.map((client) => ({
      client: client.client,
      displayName: client.displayName,
      actor: client.actor,
      configPath: redactToken(client.configPath, token),
      action: client.action,
      changed: client.changed,
      backupPath: client.backupPath !== null ? redactToken(client.backupPath, token) : null,
      diff: client.diff !== null ? redactToken(client.diff, token) : null,
      error: client.error !== null ? redactToken(client.error, token) : null,
    })),
  };
}

function extractErrorDetail(rawBody: string, token: string | undefined): string {
  const trimmed = rawBody.trim();
  if (trimmed === "") return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      parsed.error !== null &&
      typeof parsed.error === "object" &&
      typeof (parsed.error as Record<string, unknown>).message === "string"
    ) {
      return redactToken((parsed.error as Record<string, unknown>).message as string, token);
    }
    if (typeof parsed.message === "string") {
      return redactToken(parsed.message, token);
    }
  } catch {
    // Non-JSON error body; fall back to a truncated excerpt.
  }
  const excerpt =
    trimmed.length > MAX_ERROR_BODY_EXCERPT
      ? `${trimmed.slice(0, MAX_ERROR_BODY_EXCERPT)}...`
      : trimmed;
  return redactToken(excerpt, token);
}

/**
 * Exports a local Loredesk SQLite database purely in memory as an OKF `.tar.gz` archive
 * and uploads it to a remote Loredesk server's `POST /api/v1/import` endpoint.
 */
export async function runPush(options: RunPushOptions): Promise<PushResult> {
  const token = options.token;
  const mode = parsePushMode(options.mode);
  const connectTarget = parsePushConnectTarget(options.connect);

  if (options.remote === undefined || options.remote.trim() === "") {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Missing required --remote <url> flag. Usage: loredesk push --remote <url> [--token <token>] [--db <path>] [--mode merge|replace] [--dry-run] [--connect <tool>] [--json]",
    );
  }
  const validated = validatePushRemoteUrl(options.remote, mode);

  if (options.dbPath !== ":memory:") {
    if (!existsSync(options.dbPath)) {
      throw new LoredeskError("NOT_FOUND", `Database file does not exist: ${options.dbPath}`, {
        path: options.dbPath,
      });
    }
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(options.dbPath);
    } catch {
      throw new LoredeskError("NOT_FOUND", `Cannot access database file: ${options.dbPath}`, {
        path: options.dbPath,
      });
    }
    if (!info.isFile()) {
      throw new LoredeskError("INVALID_INPUT", `Database path is not a file: ${options.dbPath}`, {
        path: options.dbPath,
      });
    }
  }

  let pages = 0;
  let tasks = 0;
  let events = 0;
  let archive: Uint8Array;

  const desk = await openDesk({ path: options.dbPath });
  try {
    const rendered = await renderBundle(desk.storage, {
      includeDrafts: true,
      clock: desk.clock,
    });
    const taskCountRow = await desk.storage.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM tasks",
    );
    pages = rendered.concepts;
    tasks = Number(taskCountRow?.count ?? 0);
    events = rendered.events;
    archive = createTarGz(rendered.files, desk.clock.now());
  } finally {
    await desk.close();
  }

  const archiveBytes = archive.byteLength;
  const archiveSize = formatBytes(archiveBytes);

  if (options.dryRun === true) {
    return {
      dry_run: true,
      remote: validated.baseUrl,
      endpoint: validated.importUrl,
      mode,
      pages,
      tasks,
      events,
      archive_bytes: archiveBytes,
      archive_size: archiveSize,
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
  const headers: Record<string, string> = {
    "content-type": "application/gzip",
    accept: "application/json",
  };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetchImpl(validated.importUrl, {
      method: "POST",
      headers,
      body: Buffer.from(archive),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(
        redactToken(`Push to ${validated.baseUrl} timed out after ${timeoutMs}ms`, token),
      );
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(redactToken(`Failed to push to ${validated.baseUrl}: ${reason}`, token));
  }

  const rawBody = await response.text();

  if (response.status === 401 || response.status === 403) {
    const detail = extractErrorDetail(rawBody, token);
    const code = response.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN";
    const label = response.status === 401 ? "Authentication" : "Authorization";
    const detailSuffix = detail !== "" ? ` (${detail})` : "";
    throw new LoredeskError(
      code,
      redactToken(
        `${label} failed with HTTP ${response.status}${detailSuffix}. Pass a valid admin token via --token <token> or LOREDESK_REMOTE_TOKEN.`,
        token,
      ),
    );
  }

  if (response.status === 413) {
    throw new LoredeskError(
      "PAYLOAD_TOO_LARGE",
      redactToken(
        `Archive (${archiveSize}) exceeds the remote server's upload size limit (HTTP 413 Payload Too Large).`,
        token,
      ),
    );
  }

  if (!response.ok) {
    const detail = extractErrorDetail(rawBody, token);
    const detailSuffix = detail !== "" ? `: ${detail}` : "";
    throw new Error(redactToken(`Push failed with HTTP ${response.status}${detailSuffix}`, token));
  }

  let importResult: ImportResult;
  try {
    const parsed = JSON.parse(rawBody) as ImportResult;
    importResult = redactUnknown(parsed, token);
  } catch {
    throw new Error(
      redactToken(
        `Remote server returned an invalid JSON response (HTTP ${response.status})`,
        token,
      ),
    );
  }

  let connectResult: SanitizedConnectResult | undefined;
  if (connectTarget !== undefined) {
    const connectEnv = createConnectEnvironment({
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    const detected = detectConnectClients(connectEnv);
    const targetClients: readonly ConnectClientId[] =
      connectTarget === "all" ? CONNECT_CLIENT_IDS : [connectTarget];
    const targets: ConnectClientTargetPlan[] = targetClients.map((client) => ({
      client,
      actor: getDefaultActorForClient(client),
      token: token ?? null,
      tokenIssued: false,
      rotated: false,
    }));
    const rawConnect = await applyConnectSetup({
      env: connectEnv,
      targets,
      mode: "remote",
      url: validated.baseUrl,
      mcpUrl: validated.mcpUrl,
      dryRun: false,
      rule: false,
      detectedCount: detected.filter((c) => c.detected).length,
    });
    connectResult = sanitizeConnectResult(rawConnect, validated.baseUrl, validated.mcpUrl, token);
  }

  return {
    dry_run: false,
    remote: validated.baseUrl,
    endpoint: validated.importUrl,
    mode,
    pages,
    tasks,
    events,
    archive_bytes: archiveBytes,
    archive_size: archiveSize,
    import: importResult,
    ...(connectResult !== undefined ? { connect: connectResult } : {}),
  };
}

export function formatPushText(result: PushResult, token?: string): string {
  const lines: string[] = [];
  if (result.dry_run) {
    lines.push(`Dry run — would push local desk to ${result.remote} (no HTTP request sent):`);
    lines.push(`  Endpoint: ${result.endpoint}`);
    lines.push(`  Mode:     ${result.mode}`);
    lines.push(
      `  Bundle:   ${result.pages} page(s), ${result.tasks} task(s), ${result.events} event(s) (${result.archive_size}, ${result.archive_bytes} bytes)`,
    );
    return redactToken(`${lines.join("\n")}\n`, token);
  }

  const imp = result.import;
  lines.push(`Pushed local desk to ${result.remote} (mode=${result.mode}):`);
  lines.push(
    `  Bundle:   ${result.pages} page(s), ${result.tasks} task(s), ${result.events} event(s) (${result.archive_size}, ${result.archive_bytes} bytes)`,
  );
  const deletedSuffix =
    imp.deleted !== undefined && imp.deleted > 0 ? `, ${imp.deleted} deleted` : "";
  const changeSuffix = imp.change !== undefined ? ` (${imp.change})` : "";
  lines.push(
    `  Remote:   ${imp.created} created, ${imp.updated} updated, ${imp.unchanged} unchanged${deletedSuffix}${changeSuffix}`,
  );
  if (imp.warnings.length > 0) {
    lines.push(`  Warnings: ${imp.warnings.length}`);
  }

  if (result.connect !== undefined) {
    lines.push("");
    lines.push(`Configured MCP client(s) for ${result.connect.mcpUrl}:`);
    for (const client of result.connect.clients) {
      const suffix = client.error !== null ? ` — ${client.error}` : "";
      lines.push(
        `  ${client.displayName.padEnd(14)} ${client.action.padEnd(10)} ${client.configPath}${suffix}`,
      );
    }
  }

  return redactToken(`${lines.join("\n")}\n`, token);
}
