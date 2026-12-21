import type { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type CodexMcpEntry,
  mergeCodexLoredeskToml,
  type ParsedCodexLoredeskEntry,
  readCodexLoredeskEntry,
} from "./connect-toml.js";
import type { ConnectVerificationResult } from "./connect-verify.js";

export const CONNECT_CLIENT_IDS = [
  "claude-code",
  "cursor",
  "codex",
  "claude-desktop",
  "gemini-cli",
] as const;
export type ConnectClientId = (typeof CONNECT_CLIENT_IDS)[number];

export const LOREDESK_RULE_START = "<!-- loredesk:start -->";
export const LOREDESK_RULE_END = "<!-- loredesk:end -->";

export interface ConnectEnvironment {
  homeDir: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  now?: () => Date;
  findInPath?: (command: string) => boolean;
}

export interface DetectedConnectClient {
  client: ConnectClientId;
  displayName: string;
  detected: boolean;
  configPath: string;
  configFormat: "json" | "toml";
  defaultActor: string;
  rulePath: string;
}

export type ConnectClientStatusKind =
  "connected" | "outdated" | "disconnected" | "not_detected" | "error";

export interface ConnectClientStatus {
  client: ConnectClientId;
  detected: boolean;
  configPath: string;
  status: ConnectClientStatusKind;
  detail: string;
  configuredTarget: string | null;
  expectedTarget: string;
  rulePath: string;
  ruleInstalled: boolean;
}

export interface ConnectStatusReport {
  mode: "local" | "remote";
  expectedTarget: string;
  explicitClients: boolean;
  ok: boolean;
  exitCode: number;
  clients: ConnectClientStatus[];
}

export type ConnectSetupAction =
  "created" | "updated" | "unchanged" | "planned_create" | "planned_update" | "error";

export interface ConnectClientSetupOutcome {
  client: ConnectClientId;
  displayName: string;
  actor: string;
  configPath: string;
  action: ConnectSetupAction;
  changed: boolean;
  backupPath: string | null;
  diff: string | null;
  token: string | null;
  tokenIssued: boolean;
  rotated: boolean;
  error: string | null;
}

export interface ConnectRuleSetupOutcome {
  path: string;
  clients: ConnectClientId[];
  action: ConnectSetupAction;
  changed: boolean;
  backupPath: string | null;
  diff: string | null;
  error: string | null;
}

export interface ConnectSetupResult {
  mode: "local" | "remote";
  dryRun: boolean;
  url: string | null;
  mcpUrl: string | null;
  detectedCount: number;
  ok: boolean;
  clients: ConnectClientSetupOutcome[];
  rules: ConnectRuleSetupOutcome[];
  verification?: ConnectVerificationResult;
}

interface ClientMetadata {
  displayName: string;
  defaultActor: string;
  binaryName: string;
  configFormat: "json" | "toml";
}

const CLIENT_METADATA: Record<ConnectClientId, ClientMetadata> = {
  "claude-code": {
    displayName: "Claude Code",
    defaultActor: "agent:claude-code",
    binaryName: "claude",
    configFormat: "json",
  },
  cursor: {
    displayName: "Cursor",
    defaultActor: "agent:cursor",
    binaryName: "cursor",
    configFormat: "json",
  },
  codex: {
    displayName: "Codex",
    defaultActor: "agent:codex",
    binaryName: "codex",
    configFormat: "toml",
  },
  "claude-desktop": {
    displayName: "Claude Desktop",
    defaultActor: "agent:claude-desktop",
    binaryName: "claude-desktop",
    configFormat: "json",
  },
  "gemini-cli": {
    displayName: "Gemini CLI",
    defaultActor: "agent:gemini-cli",
    binaryName: "gemini",
    configFormat: "json",
  },
};

const CLIENT_ALIASES: Record<string, ConnectClientId> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  cursor: "cursor",
  codex: "codex",
  "claude-desktop": "claude-desktop",
  gemini: "gemini-cli",
  "gemini-cli": "gemini-cli",
};

export function tryParseConnectClient(raw: string): ConnectClientId | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") return null;
  return CLIENT_ALIASES[normalized] ?? null;
}

export function getClientDisplayName(client: ConnectClientId): string {
  return CLIENT_METADATA[client].displayName;
}

export function getDefaultActorForClient(client: ConnectClientId): string {
  return CLIENT_METADATA[client].defaultActor;
}

export function parseConnectClients(raw: string): ConnectClientId[] {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(
      `Invalid --client value: '${raw}' (expected one or more of: ${CONNECT_CLIENT_IDS.join(", ")})`,
    );
  }
  const seen = new Set<ConnectClientId>();
  const clients: ConnectClientId[] = [];
  for (const part of trimmed.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (normalized === "") {
      throw new Error(
        `Invalid --client value: '${raw}' (empty client name; expected: ${CONNECT_CLIENT_IDS.join(", ")})`,
      );
    }
    const mapped = CLIENT_ALIASES[normalized];
    if (mapped === undefined) {
      throw new Error(
        `Unknown --client '${part.trim()}'. Supported clients: ${CONNECT_CLIENT_IDS.join(", ")} (aliases: claude, gemini).`,
      );
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      clients.push(mapped);
    }
  }
  return clients;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key)) return false;
      if (!deepEqualJson(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function findCommandInEnvPath(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): boolean {
  const rawPath = env.PATH ?? (platform === "win32" ? env.Path : undefined);
  if (rawPath === undefined || rawPath.trim() === "") return false;
  const separator = platform === "win32" ? ";" : ":";
  const dirs = rawPath.split(separator).filter((dir) => dir.trim() !== "");
  const winExts =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((ext) => ext.trim())
          .filter((ext) => ext !== "")
      : [""];

  for (const dir of dirs) {
    for (const ext of winExts) {
      const candidate =
        platform === "win32" && !command.toLowerCase().endsWith(ext.toLowerCase())
          ? join(dir, `${command}${ext}`)
          : join(dir, command);
      try {
        const info = statSync(candidate);
        if (!info.isFile()) continue;
        if (platform !== "win32") {
          accessSync(candidate, constants.X_OK);
        }
        return true;
      } catch {
        // Ignore non-existent or non-executable candidates.
      }
    }
  }
  return false;
}

export function resolveHomeDirFromEnv(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string {
  const fromHome = env.HOME?.trim();
  const fromUserProfile = env.USERPROFILE?.trim();
  if (platform === "win32") {
    if (fromUserProfile) return fromUserProfile;
    if (fromHome) return fromHome;
  } else {
    if (fromHome) return fromHome;
    if (fromUserProfile) return fromUserProfile;
  }
  return homedir();
}

export function createConnectEnvironment(
  options: {
    env?: Record<string, string | undefined>;
    cwd?: string;
    platform?: NodeJS.Platform;
    now?: () => Date;
    findInPath?: (command: string) => boolean;
  } = {},
): ConnectEnvironment {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = resolveHomeDirFromEnv(env, platform);
  return {
    homeDir,
    cwd,
    platform,
    env,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.findInPath !== undefined ? { findInPath: options.findInPath } : {}),
  };
}

function isOnPath(command: string, env: ConnectEnvironment): boolean {
  if (env.findInPath !== undefined) {
    return env.findInPath(command);
  }
  return findCommandInEnvPath(command, env.env, env.platform);
}

export function resolveClientConfigPath(client: ConnectClientId, env: ConnectEnvironment): string {
  switch (client) {
    case "claude-code":
      return join(env.homeDir, ".claude.json");
    case "cursor": {
      const workspaceConfig = join(env.cwd, ".cursor", "mcp.json");
      if (existsSync(workspaceConfig)) return workspaceConfig;
      if (existsSync(join(env.homeDir, ".cursor"))) {
        return join(env.homeDir, ".cursor", "mcp.json");
      }
      if (existsSync(join(env.cwd, ".cursor"))) {
        return workspaceConfig;
      }
      return join(env.homeDir, ".cursor", "mcp.json");
    }
    case "codex":
      return join(env.homeDir, ".codex", "config.toml");
    case "claude-desktop": {
      if (env.platform === "darwin") {
        return join(
          env.homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        );
      }
      if (env.platform === "win32") {
        const appData =
          env.env.APPDATA && env.env.APPDATA.trim() !== ""
            ? env.env.APPDATA
            : join(env.homeDir, "AppData", "Roaming");
        return join(appData, "Claude", "claude_desktop_config.json");
      }
      const xdgConfigHome =
        env.env.XDG_CONFIG_HOME && env.env.XDG_CONFIG_HOME.trim() !== ""
          ? env.env.XDG_CONFIG_HOME
          : join(env.homeDir, ".config");
      return join(xdgConfigHome, "Claude", "claude_desktop_config.json");
    }
    case "gemini-cli":
      return join(env.homeDir, ".gemini", "settings.json");
  }
}

export function resolveClientRulePath(client: ConnectClientId, env: ConnectEnvironment): string {
  switch (client) {
    case "claude-code":
    case "claude-desktop":
      return join(env.cwd, "CLAUDE.md");
    case "cursor":
      return join(env.cwd, ".cursor", "rules", "loredesk.mdc");
    case "codex":
    case "gemini-cli":
      return join(env.cwd, "AGENTS.md");
  }
}

export function isClientDetected(client: ConnectClientId, env: ConnectEnvironment): boolean {
  switch (client) {
    case "claude-code":
      return (
        existsSync(join(env.homeDir, ".claude.json")) ||
        existsSync(join(env.homeDir, ".claude")) ||
        isOnPath("claude", env)
      );
    case "cursor":
      return (
        existsSync(join(env.homeDir, ".cursor")) ||
        existsSync(join(env.cwd, ".cursor")) ||
        isOnPath("cursor", env)
      );
    case "codex":
      return (
        existsSync(join(env.homeDir, ".codex", "config.toml")) ||
        existsSync(join(env.homeDir, ".codex")) ||
        isOnPath("codex", env)
      );
    case "claude-desktop": {
      const configPath = resolveClientConfigPath("claude-desktop", env);
      return existsSync(configPath) || existsSync(dirname(configPath));
    }
    case "gemini-cli":
      return (
        existsSync(join(env.homeDir, ".gemini", "settings.json")) ||
        existsSync(join(env.homeDir, ".gemini")) ||
        isOnPath("gemini", env)
      );
  }
}

export function detectConnectClients(env: ConnectEnvironment): DetectedConnectClient[] {
  return CONNECT_CLIENT_IDS.map((client) => {
    const meta = CLIENT_METADATA[client];
    return {
      client,
      displayName: meta.displayName,
      detected: isClientDetected(client, env),
      configPath: resolveClientConfigPath(client, env),
      configFormat: meta.configFormat,
      defaultActor: meta.defaultActor,
      rulePath: resolveClientRulePath(client, env),
    };
  });
}

export function buildLocalMcpArgs(actor: string, customDbPath?: string): string[] {
  const args = ["-y", "loredesk", "mcp", "--as", actor];
  if (customDbPath !== undefined) {
    args.push("--db", customDbPath);
  }
  return args;
}

export function buildDesiredMcpEntry(options: {
  client: ConnectClientId;
  actor: string;
  mode: "local" | "remote";
  customDbPath?: string;
  mcpUrl?: string;
  token?: string | null;
}): Record<string, unknown> {
  if (options.mode === "local") {
    return {
      command: "npx",
      args: buildLocalMcpArgs(options.actor, options.customDbPath),
    };
  }
  const mcpUrl = options.mcpUrl;
  if (!mcpUrl) {
    throw new Error("Missing mcpUrl for remote connect entry");
  }
  const rawToken =
    options.token !== undefined && options.token !== null && options.token.trim() !== ""
      ? options.token
      : undefined;

  switch (options.client) {
    case "claude-code":
    case "claude-desktop":
      return {
        type: "http",
        url: mcpUrl,
        headers: {
          Authorization:
            rawToken !== undefined ? `Bearer ${rawToken}` : `Bearer \${LOREDESK_TOKEN}`,
        },
      };
    case "cursor":
      return {
        url: mcpUrl,
        headers: {
          Authorization:
            rawToken !== undefined ? `Bearer ${rawToken}` : `Bearer \${env:LOREDESK_TOKEN}`,
        },
      };
    case "codex":
      return {
        url: mcpUrl,
        bearer_token_env_var: "LOREDESK_TOKEN",
      };
    case "gemini-cli":
      return {
        httpUrl: mcpUrl,
        headers: {
          Authorization: `Bearer ${rawToken ?? "$LOREDESK_TOKEN"}`,
        },
      };
  }
}

export function buildDesiredCodexEntry(options: {
  actor: string;
  mode: "local" | "remote";
  customDbPath?: string;
  mcpUrl?: string;
}): CodexMcpEntry {
  if (options.mode === "local") {
    return {
      command: "npx",
      args: buildLocalMcpArgs(options.actor, options.customDbPath),
    };
  }
  if (!options.mcpUrl) {
    throw new Error("Missing mcpUrl for remote Codex entry");
  }
  return {
    url: options.mcpUrl,
    bearer_token_env_var: "LOREDESK_TOKEN",
  };
}

function parseJsonConfigRoot(
  rawContent: string,
  filePath?: string,
): { root: Record<string, unknown>; mcpServers: Record<string, unknown> } {
  const label = filePath ? `'${filePath}'` : "config file";
  if (rawContent.trim() === "") {
    return { root: {}, mcpServers: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${label}: ${reason}. Refusing to overwrite malformed file.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Invalid JSON root in ${label}: expected a JSON object. Refusing to overwrite.`,
    );
  }
  const existingServers = parsed.mcpServers;
  if (existingServers !== undefined && !isPlainObject(existingServers)) {
    throw new Error(
      `Invalid 'mcpServers' in ${label}: expected a JSON object. Refusing to overwrite.`,
    );
  }
  return {
    root: parsed,
    mcpServers: existingServers ?? {},
  };
}

function existingRemoteEntryKeepsRawToken(
  client: ConnectClientId,
  existing: unknown,
  desired: Record<string, unknown>,
): boolean {
  if (!isPlainObject(existing)) return false;
  const existingHeaders = existing.headers;
  const desiredHeaders = desired.headers;
  if (!isPlainObject(existingHeaders) || !isPlainObject(desiredHeaders)) return false;
  const existingAuth = existingHeaders.Authorization;
  const desiredAuth = desiredHeaders.Authorization;
  if (typeof existingAuth !== "string" || typeof desiredAuth !== "string") return false;
  // Only preserve when desired is using an env placeholder and existing already holds a raw ld_ token
  // for the exact same endpoint shape.
  if (!/^Bearer ld_[A-Za-z0-9_-]+$/.test(existingAuth)) return false;
  if (/^Bearer ld_[A-Za-z0-9_-]+$/.test(desiredAuth)) return false;

  if (client === "claude-code" || client === "claude-desktop") {
    return existing.type === desired.type && existing.url === desired.url;
  }
  if (client === "cursor") {
    return existing.url === desired.url;
  }
  if (client === "gemini-cli") {
    return existing.httpUrl === desired.httpUrl;
  }
  return false;
}

export function mergeJsonMcpConfig(
  rawContent: string,
  desiredEntry: Record<string, unknown>,
  options: { filePath?: string; client?: ConnectClientId; preserveExistingRawToken?: boolean } = {},
): { content: string; changed: boolean } {
  const { root, mcpServers } = parseJsonConfigRoot(rawContent, options.filePath);
  const existingEntry = mcpServers.loredesk;

  if (deepEqualJson(existingEntry, desiredEntry)) {
    return { content: rawContent, changed: false };
  }
  if (
    options.preserveExistingRawToken &&
    options.client !== undefined &&
    existingRemoteEntryKeepsRawToken(options.client, existingEntry, desiredEntry)
  ) {
    return { content: rawContent, changed: false };
  }

  const nextServers: Record<string, unknown> = {
    ...mcpServers,
    loredesk: desiredEntry,
  };
  const nextRoot: Record<string, unknown> = {
    ...root,
    mcpServers: nextServers,
  };
  return {
    content: `${JSON.stringify(nextRoot, null, 2)}\n`,
    changed: true,
  };
}

export function formatBackupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

export function resolveBackupPath(filePath: string, now: () => Date = () => new Date()): string {
  const stamp = formatBackupTimestamp(now());
  const base = `${filePath}.loredesk-backup.${stamp}.bak`;
  if (!existsSync(base)) {
    return base;
  }
  let suffix = 1;
  while (true) {
    const candidate = `${filePath}.loredesk-backup.${stamp}-${suffix}.bak`;
    if (!existsSync(candidate)) {
      return candidate;
    }
    suffix += 1;
  }
}

const BEARER_SECRET_RE = /\b(Bearer[ \t]+)([^\s"'`]+)/gi;
const LD_TOKEN_RE = /\bld_[A-Za-z0-9_-]+/g;
const ENV_PLACEHOLDER_RE = /^\$(?:\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;
const JSON_STRING_KV_RE = /("([^"\\]+)"\s*:\s*")((?:\\.|[^"\\])*)(")/g;
const TOML_DOUBLE_STRING_KV_RE =
  /((?:^|[\s{,+-])(?:(?:"([^"\\]+)")|(?:'([^']+)')|([A-Za-z0-9_.-]+))\s*=\s*")((?:\\.|[^"\\])*)(")/gm;
const TOML_SINGLE_STRING_KV_RE =
  /((?:^|[\s{,+-])(?:(?:"([^"\\]+)")|(?:'([^']+)')|([A-Za-z0-9_.-]+))\s*=\s*')([^']*)(')/gm;

function isSensitiveSecretKey(rawKey: string): boolean {
  const key = rawKey.trim();
  if (key === "") return false;
  // Never redact env-var pointer keys such as bearer_token_env_var = "LOREDESK_TOKEN".
  if (/(?:^|[_.-])env(?:[_-]?var)?$/i.test(key) || /EnvVar$/.test(key)) {
    return false;
  }
  const leaf = key.includes(".") ? (key.split(".").pop() ?? key) : key;
  if (/^max[_-]?tokens?$/i.test(leaf)) {
    return false;
  }
  return (
    /(?:^|[_-])(?:secret|token|password|passwd|credential|credentials|authorization)(?:$|[_-])/i.test(
      leaf,
    ) ||
    /(?:secret|token|password|passwd|credential)/i.test(leaf) ||
    /(?:api[_-]?key|apikey|private[_-]?key|privatekey)/i.test(leaf) ||
    /(?:^|[_-])auth(?:$|[_-])/i.test(leaf) ||
    /^auth[A-Z]/.test(leaf)
  );
}

function shouldPreserveSensitiveValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "[REDACTED]" || ENV_PLACEHOLDER_RE.test(trimmed)) {
    return true;
  }
  const bearerMatch = /^Bearer[ \t]+([^\s"'`]+)$/i.exec(trimmed);
  if (bearerMatch?.[1] !== undefined) {
    return bearerMatch[1] === "[REDACTED]" || ENV_PLACEHOLDER_RE.test(bearerMatch[1]);
  }
  return false;
}

export function redactConnectSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (trimmed === "" || ENV_PLACEHOLDER_RE.test(trimmed)) continue;
    out = out.replaceAll(`Bearer ${secret}`, "Bearer [REDACTED]");
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped !== secret) {
      out = out.replaceAll(`Bearer ${jsonEscaped}`, "Bearer [REDACTED]");
    }
  }
  out = out.replace(BEARER_SECRET_RE, (match, prefix: string, value: string) => {
    if (value === "[REDACTED]" || ENV_PLACEHOLDER_RE.test(value)) {
      return match;
    }
    return `${prefix}[REDACTED]`;
  });
  out = out.replace(LD_TOKEN_RE, "[REDACTED]");
  out = out.replace(
    JSON_STRING_KV_RE,
    (match, prefix: string, key: string, value: string, quote: string) => {
      if (!isSensitiveSecretKey(key) || shouldPreserveSensitiveValue(value)) {
        return match;
      }
      return `${prefix}[REDACTED]${quote}`;
    },
  );
  out = out.replace(
    TOML_DOUBLE_STRING_KV_RE,
    (
      match,
      prefix: string,
      dqKey: string | undefined,
      sqKey: string | undefined,
      bareKey: string | undefined,
      value: string,
      quote: string,
    ) => {
      const key = dqKey ?? sqKey ?? bareKey ?? "";
      if (!isSensitiveSecretKey(key) || shouldPreserveSensitiveValue(value)) {
        return match;
      }
      return `${prefix}[REDACTED]${quote}`;
    },
  );
  out = out.replace(
    TOML_SINGLE_STRING_KV_RE,
    (
      match,
      prefix: string,
      dqKey: string | undefined,
      sqKey: string | undefined,
      bareKey: string | undefined,
      value: string,
      quote: string,
    ) => {
      const key = dqKey ?? sqKey ?? bareKey ?? "";
      if (!isSensitiveSecretKey(key) || shouldPreserveSensitiveValue(value)) {
        return match;
      }
      return `${prefix}[REDACTED]${quote}`;
    },
  );
  return out;
}

function contentContainsSecret(text: string): boolean {
  if (/\bld_[A-Za-z0-9_-]+/.test(text)) return true;
  for (const match of text.matchAll(BEARER_SECRET_RE)) {
    const value = match[2];
    if (value !== undefined && value !== "[REDACTED]" && !ENV_PLACEHOLDER_RE.test(value)) {
      return true;
    }
  }
  return false;
}

function bytesContainSecret(bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  return /\bld_/.test(text) || /\bBearer[ \t]+/i.test(text);
}

export async function writeFileAtomicallyWithBackup(options: {
  filePath: string;
  content: string;
  existed: boolean;
  originalBytes?: Buffer;
  originalMode?: number;
  containsSecret?: boolean;
  now?: () => Date;
}): Promise<{ backupPath: string | null }> {
  let backupPath: string | null = null;
  if (options.existed) {
    backupPath = resolveBackupPath(options.filePath, options.now);
    const bytes = options.originalBytes ?? (await readFile(options.filePath));
    const backupMode =
      options.containsSecret || bytesContainSecret(bytes) ? 0o600 : options.originalMode;
    await writeFile(backupPath, bytes, backupMode !== undefined ? { mode: backupMode } : undefined);
    if (backupMode !== undefined) {
      await chmod(backupPath, backupMode).catch(() => {});
    }
  }

  const parentDir = dirname(options.filePath);
  await mkdir(parentDir, { recursive: true });

  const tmpPath = join(
    parentDir,
    `.${basename(options.filePath)}.loredesk-tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  const targetMode = options.containsSecret
    ? 0o600
    : options.existed
      ? options.originalMode
      : undefined;

  try {
    await writeFile(tmpPath, options.content, {
      encoding: "utf8",
      ...(targetMode !== undefined ? { mode: targetMode } : {}),
    });
    if (targetMode !== undefined) {
      await chmod(tmpPath, targetMode).catch(() => {});
    }
    await rename(tmpPath, options.filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }

  return { backupPath };
}

type DiffOp = { type: "equal" | "delete" | "insert"; line: string };

function splitLinesForDiff(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeLineDiffOps(
  beforeLines: readonly string[],
  afterLines: readonly string[],
): DiffOp[] {
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    const line = beforeLines[i];
    if (line !== undefined) ops.push({ type: "equal", line });
  }

  const midA = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midB = afterLines.slice(prefix, afterLines.length - suffix);

  if (midA.length === 0) {
    for (const line of midB) ops.push({ type: "insert", line });
  } else if (midB.length === 0) {
    for (const line of midA) ops.push({ type: "delete", line });
  } else if (midA.length * midB.length > 1_000_000) {
    for (const line of midA) ops.push({ type: "delete", line });
    for (const line of midB) ops.push({ type: "insert", line });
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
        } else {
          const down = dp[(i + 1) * stride + j] ?? 0;
          const right = dp[i * stride + (j + 1)] ?? 0;
          dp[i * stride + j] = Math.max(down, right);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        const line = midA[i];
        if (line !== undefined) ops.push({ type: "equal", line });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
        const line = midA[i];
        if (line !== undefined) ops.push({ type: "delete", line });
        i += 1;
      } else {
        const line = midB[j];
        if (line !== undefined) ops.push({ type: "insert", line });
        j += 1;
      }
    }
    while (i < m) {
      const line = midA[i];
      if (line !== undefined) ops.push({ type: "delete", line });
      i += 1;
    }
    while (j < n) {
      const line = midB[j];
      if (line !== undefined) ops.push({ type: "insert", line });
      j += 1;
    }
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
    const line = beforeLines[i];
    if (line !== undefined) ops.push({ type: "equal", line });
  }
  return ops;
}

export function formatUnifiedDiff(
  filePath: string,
  before: string,
  after: string,
  contextLines = 3,
): string {
  if (before === after) return "";

  const beforeLines = splitLinesForDiff(before);
  const afterLines = splitLinesForDiff(after);
  const ops = computeLineDiffOps(beforeLines, afterLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]?.type !== "equal") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) return "";

  const ranges: { start: number; end: number }[] = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev !== undefined && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  // Precompute 1-based line numbers before each op index.
  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let oldCursor = 1;
  let newCursor = 1;
  for (const op of ops) {
    oldLineAt.push(oldCursor);
    newLineAt.push(newCursor);
    if (op.type === "equal") {
      oldCursor += 1;
      newCursor += 1;
    } else if (op.type === "delete") {
      oldCursor += 1;
    } else {
      newCursor += 1;
    }
  }

  const out: string[] = [`--- ${filePath}`, `+++ ${filePath}`];
  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];
    for (let i = range.start; i <= range.end; i += 1) {
      const op = ops[i];
      if (!op) continue;
      if (op.type === "equal") {
        oldCount += 1;
        newCount += 1;
        hunkLines.push(` ${op.line}`);
      } else if (op.type === "delete") {
        oldCount += 1;
        hunkLines.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkLines.push(`+${op.line}`);
      }
    }
    const oldStart =
      oldCount === 0
        ? Math.max(0, (oldLineAt[range.start] ?? 1) - 1)
        : (oldLineAt[range.start] ?? 1);
    const newStart =
      newCount === 0
        ? Math.max(0, (newLineAt[range.start] ?? 1) - 1)
        : (newLineAt[range.start] ?? 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...hunkLines);
  }
  return `${out.join("\n")}\n`;
}

export function buildManagedRuleBlock(eol = "\n"): string {
  return [
    LOREDESK_RULE_START,
    "## Loredesk",
    "",
    "This workspace uses Loredesk as its shared knowledge base and task desk:",
    "",
    "- Start every session by calling `orient` to load recent context, open tasks, and relevant knowledge.",
    "- Before working on a task, claim it with `task_claim` (and update progress or completion with `task_update`).",
    "- Record durable decisions, architecture notes, and findings in Loredesk with `write` instead of leaving them only in chat.",
    LOREDESK_RULE_END,
  ].join(eol);
}

const CURSOR_MDC_FRONTMATTER = [
  "---",
  "description: Loredesk shared knowledge and task desk workflow",
  "alwaysApply: true",
  "---",
];

function findMarkerIndices(content: string, marker: string): number[] {
  const indices: number[] = [];
  let offset = 0;
  while (true) {
    const idx = content.indexOf(marker, offset);
    if (idx === -1) break;
    indices.push(idx);
    offset = idx + marker.length;
  }
  return indices;
}

export function hasInstalledLoredeskRule(content: string): boolean {
  const starts = findMarkerIndices(content, LOREDESK_RULE_START);
  const ends = findMarkerIndices(content, LOREDESK_RULE_END);
  const start = starts[0];
  const end = ends[0];
  return (
    starts.length === 1 &&
    ends.length === 1 &&
    start !== undefined &&
    end !== undefined &&
    start < end
  );
}

export function mergeManagedRuleContent(
  existingContent: string | undefined,
  options: { filePath: string; cursorMdc: boolean },
): { content: string; changed: boolean } {
  const raw = existingContent ?? "";
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const block = buildManagedRuleBlock(eol);

  if (raw.trim() === "") {
    const body = options.cursorMdc
      ? `${CURSOR_MDC_FRONTMATTER.join(eol)}${eol}${eol}${block}${eol}`
      : `${block}${eol}`;
    return { content: body, changed: true };
  }

  const starts = findMarkerIndices(raw, LOREDESK_RULE_START);
  const ends = findMarkerIndices(raw, LOREDESK_RULE_END);

  if (starts.length === 0 && ends.length === 0) {
    let separator: string;
    if (raw.endsWith(`${eol}${eol}`)) {
      separator = "";
    } else if (raw.endsWith(eol)) {
      separator = eol;
    } else {
      separator = `${eol}${eol}`;
    }
    return {
      content: `${raw}${separator}${block}${eol}`,
      changed: true,
    };
  }

  if (starts.length !== 1 || ends.length !== 1) {
    throw new Error(
      `Malformed Loredesk rule markers in '${options.filePath}': expected a single paired '${LOREDESK_RULE_START}' and '${LOREDESK_RULE_END}' block. Refusing to overwrite.`,
    );
  }

  const startIdx = starts[0];
  const endIdx = ends[0];
  if (startIdx === undefined || endIdx === undefined || endIdx < startIdx) {
    throw new Error(
      `Malformed Loredesk rule markers in '${options.filePath}': '${LOREDESK_RULE_END}' appears before '${LOREDESK_RULE_START}'. Refusing to overwrite.`,
    );
  }

  const endAfterMarker = endIdx + LOREDESK_RULE_END.length;
  const existingSlice = raw.slice(startIdx, endAfterMarker);
  if (existingSlice === block) {
    return { content: raw, changed: false };
  }

  const updated = `${raw.slice(0, startIdx)}${block}${raw.slice(endAfterMarker)}`;
  return { content: updated, changed: true };
}

interface ParsedConfiguredEntry {
  mode: "local" | "remote" | "unknown";
  target: string;
  mcpUrl?: string;
  dbPath?: string;
  actor?: string;
  validForClient: boolean;
  detail?: string;
}

function parseFlagFromArgs(args: readonly string[], flagName: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === flagName) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1);
    }
  }
  return undefined;
}

function inspectStdioEntry(command: string, args: readonly string[]): ParsedConfiguredEntry {
  const isLoredeskMcp =
    args.includes("mcp") &&
    (command.includes("loredesk") || args.some((a) => a.includes("loredesk")));
  if (!isLoredeskMcp) {
    return {
      mode: "unknown",
      target: `${command} ${args.join(" ")}`.trim(),
      validForClient: false,
      detail: "loredesk MCP entry does not invoke loredesk mcp",
    };
  }

  const proxyUrl = parseFlagFromArgs(args, "--url");
  if (proxyUrl !== undefined) {
    const normalized = proxyUrl.replace(/\/+$/, "");
    return {
      mode: "remote",
      target: `${normalized}/mcp (stdio proxy)`,
      mcpUrl: `${normalized}/mcp`,
      validForClient: false,
      detail: "configured via stdio --url proxy instead of direct HTTP",
    };
  }

  const rawDb = parseFlagFromArgs(args, "--db");
  const resolvedDb = rawDb !== undefined ? resolve(rawDb) : undefined;
  const actor = parseFlagFromArgs(args, "--as");
  return {
    mode: "local",
    target: resolvedDb !== undefined ? `local (${resolvedDb})` : "local (default ./lore.db)",
    ...(resolvedDb !== undefined ? { dbPath: resolvedDb } : {}),
    ...(actor !== undefined ? { actor } : {}),
    validForClient: true,
  };
}

function inspectJsonEntry(client: ConnectClientId, entry: unknown): ParsedConfiguredEntry {
  if (!isPlainObject(entry)) {
    return {
      mode: "unknown",
      target: "invalid entry",
      validForClient: false,
      detail: "mcpServers.loredesk is not an object",
    };
  }

  if (typeof entry.command === "string" && Array.isArray(entry.args)) {
    const args = entry.args.filter((a): a is string => typeof a === "string");
    if (args.length === entry.args.length) {
      return inspectStdioEntry(entry.command, args);
    }
  }

  const urlField =
    client === "gemini-cli"
      ? typeof entry.httpUrl === "string"
        ? entry.httpUrl
        : typeof entry.url === "string"
          ? entry.url
          : undefined
      : typeof entry.url === "string"
        ? entry.url
        : undefined;

  if (urlField !== undefined) {
    const normalizedUrl = urlField.replace(/\/+$/, "");
    let validForClient = true;
    let detail: string | undefined;
    if ((client === "claude-code" || client === "claude-desktop") && entry.type !== "http") {
      validForClient = false;
      detail = `missing type: "http" for ${getClientDisplayName(client)} HTTP MCP entry`;
    } else if (client === "gemini-cli" && typeof entry.httpUrl !== "string") {
      validForClient = false;
      detail = "expected 'httpUrl' field for Gemini CLI HTTP MCP entry";
    }
    return {
      mode: "remote",
      target: normalizedUrl,
      mcpUrl: normalizedUrl,
      validForClient,
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  return {
    mode: "unknown",
    target: "unrecognized entry",
    validForClient: false,
    detail: "mcpServers.loredesk has neither command/args nor url",
  };
}

function inspectCodexEntry(entry: ParsedCodexLoredeskEntry): ParsedConfiguredEntry {
  if (entry.command !== undefined && entry.args !== undefined && entry.url === undefined) {
    return inspectStdioEntry(entry.command, entry.args);
  }
  if (entry.url !== undefined && entry.command === undefined) {
    const normalizedUrl = entry.url.replace(/\/+$/, "");
    const hasEnvVar =
      entry.bearer_token_env_var !== undefined && entry.bearer_token_env_var.trim() !== "";
    return {
      mode: "remote",
      target: normalizedUrl,
      mcpUrl: normalizedUrl,
      validForClient: hasEnvVar,
      ...(!hasEnvVar ? { detail: "missing bearer_token_env_var in [mcp_servers.loredesk]" } : {}),
    };
  }
  return {
    mode: "unknown",
    target: "unrecognized entry",
    validForClient: false,
    detail: "[mcp_servers.loredesk] is incomplete or mixes stdio and HTTP fields",
  };
}

function formatExpectedTarget(options: {
  mode: "local" | "remote";
  customDbPath?: string;
  mcpUrl?: string;
}): string {
  if (options.mode === "remote") {
    return (options.mcpUrl ?? "").replace(/\/+$/, "");
  }
  return options.customDbPath !== undefined
    ? `local (${resolve(options.customDbPath)})`
    : "local (default ./lore.db)";
}

export function computeConnectStatusExitCode(
  statuses: readonly ConnectClientStatus[],
  explicitClients: boolean,
): number {
  if (explicitClients) {
    return statuses.length > 0 && statuses.every((s) => s.status === "connected") ? 0 : 1;
  }
  const detected = statuses.filter((s) => s.detected);
  if (detected.length === 0) return 1;
  return detected.every((s) => s.status === "connected") ? 0 : 1;
}

async function isRuleInstalledAtPath(rulePath: string): Promise<boolean> {
  if (!existsSync(rulePath)) return false;
  try {
    const raw = await readFile(rulePath, "utf8");
    return hasInstalledLoredeskRule(raw);
  } catch {
    return false;
  }
}

export async function checkConnectStatus(options: {
  env: ConnectEnvironment;
  clients?: readonly ConnectClientId[];
  mode: "local" | "remote";
  customDbPath?: string;
  mcpUrl?: string;
  actor?: string;
  configPathOverride?: string;
}): Promise<ConnectStatusReport> {
  const explicitClients = options.clients !== undefined && options.clients.length > 0;
  const detectedList = detectConnectClients(options.env);
  const selected = explicitClients
    ? detectedList.filter((item) => options.clients?.includes(item.client))
    : detectedList;

  const expectedTarget = formatExpectedTarget({
    mode: options.mode,
    ...(options.customDbPath !== undefined ? { customDbPath: options.customDbPath } : {}),
    ...(options.mcpUrl !== undefined ? { mcpUrl: options.mcpUrl } : {}),
  });
  const normalizedExpectedUrl = options.mcpUrl?.replace(/\/+$/, "");
  const normalizedExpectedDb =
    options.customDbPath !== undefined ? resolve(options.customDbPath) : undefined;

  const statuses: ConnectClientStatus[] = [];

  for (const item of selected) {
    const configPath =
      options.configPathOverride !== undefined && selected.length === 1
        ? resolve(options.configPathOverride)
        : item.configPath;
    const effectiveDetected =
      options.configPathOverride !== undefined && selected.length === 1
        ? item.detected || existsSync(configPath)
        : item.detected;
    const ruleInstalled = await isRuleInstalledAtPath(item.rulePath);

    if (!existsSync(configPath)) {
      statuses.push({
        client: item.client,
        detected: effectiveDetected,
        configPath,
        status: effectiveDetected ? "disconnected" : "not_detected",
        detail: effectiveDetected
          ? "Config file does not exist yet (loredesk not configured)"
          : "Client not detected",
        configuredTarget: null,
        expectedTarget,
        rulePath: item.rulePath,
        ruleInstalled,
      });
      continue;
    }

    let rawContent: string;
    try {
      rawContent = await readFile(configPath, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      statuses.push({
        client: item.client,
        detected: effectiveDetected,
        configPath,
        status: "error",
        detail: `Cannot read config file: ${reason}`,
        configuredTarget: null,
        expectedTarget,
        rulePath: item.rulePath,
        ruleInstalled,
      });
      continue;
    }

    let inspected: ParsedConfiguredEntry | undefined;
    try {
      if (item.configFormat === "toml") {
        const entry = readCodexLoredeskEntry(rawContent, configPath);
        if (entry !== undefined) {
          inspected = inspectCodexEntry(entry);
        }
      } else {
        const { mcpServers } = parseJsonConfigRoot(rawContent, configPath);
        if (Object.hasOwn(mcpServers, "loredesk") && mcpServers.loredesk !== undefined) {
          inspected = inspectJsonEntry(item.client, mcpServers.loredesk);
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      statuses.push({
        client: item.client,
        detected: effectiveDetected,
        configPath,
        status: "error",
        detail: reason,
        configuredTarget: null,
        expectedTarget,
        rulePath: item.rulePath,
        ruleInstalled,
      });
      continue;
    }

    if (inspected === undefined) {
      statuses.push({
        client: item.client,
        detected: effectiveDetected,
        configPath,
        status: effectiveDetected ? "disconnected" : "not_detected",
        detail: "No loredesk MCP server entry configured",
        configuredTarget: null,
        expectedTarget,
        rulePath: item.rulePath,
        ruleInstalled,
      });
      continue;
    }

    let matches = false;
    let mismatchDetail =
      inspected.detail ??
      `Configured target '${inspected.target}' differs from expected '${expectedTarget}'`;

    if (options.mode === "local") {
      const dbMatches = inspected.dbPath === normalizedExpectedDb;
      const actorMatches = options.actor === undefined || inspected.actor === options.actor;
      if (inspected.mode === "local" && inspected.validForClient && dbMatches && actorMatches) {
        matches = true;
      } else if (inspected.mode === "local" && dbMatches && !actorMatches) {
        mismatchDetail = `Configured actor '${inspected.actor ?? "(none)"}' differs from expected '${options.actor ?? ""}'`;
      }
    } else {
      if (
        inspected.mode === "remote" &&
        inspected.validForClient &&
        inspected.mcpUrl === normalizedExpectedUrl
      ) {
        matches = true;
      }
    }

    statuses.push({
      client: item.client,
      detected: effectiveDetected,
      configPath,
      status: matches ? "connected" : "outdated",
      detail: matches
        ? inspected.actor !== undefined
          ? `Connected (${inspected.target}, actor ${inspected.actor})`
          : `Connected (${inspected.target})`
        : mismatchDetail,
      configuredTarget: inspected.target,
      expectedTarget,
      rulePath: item.rulePath,
      ruleInstalled,
    });
  }

  const exitCode = computeConnectStatusExitCode(statuses, explicitClients);
  return {
    mode: options.mode,
    expectedTarget,
    explicitClients,
    ok: exitCode === 0,
    exitCode,
    clients: statuses,
  };
}

export function formatConnectStatusText(report: ConnectStatusReport): string {
  const lines: string[] = [
    `Loredesk connect status (${report.mode}: ${report.expectedTarget}):`,
    "",
  ];
  for (const item of report.clients) {
    const display = getClientDisplayName(item.client);
    const ruleTag = item.ruleInstalled ? " [rule]" : "";
    lines.push(`  ${display.padEnd(14)} ${item.status.padEnd(13)} ${item.configPath}${ruleTag}`);
    if (item.status !== "not_detected") {
      lines.push(`                 ${item.detail}`);
    }
  }
  lines.push("");
  if (!report.ok) {
    const anyDetected = report.clients.some((c) => c.detected);
    if (!anyDetected && !report.explicitClients) {
      lines.push(
        `No supported AI clients detected. Pass --client <${CONNECT_CLIENT_IDS.join("|")}> or --print.`,
      );
    } else {
      lines.push("Run 'loredesk connect' to configure or update detected clients.");
    }
    lines.push("");
  }
  return lines.join("\n");
}

export interface ConnectClientTargetPlan {
  client: ConnectClientId;
  actor: string;
  token: string | null;
  tokenIssued: boolean;
  rotated: boolean;
}

async function readExistingFileSafe(
  filePath: string,
): Promise<{ existed: boolean; raw: string; bytes?: Buffer; mode?: number }> {
  if (!existsSync(filePath)) {
    return { existed: false, raw: "" };
  }
  const [bytes, info] = await Promise.all([readFile(filePath), stat(filePath)]);
  return {
    existed: true,
    raw: bytes.toString("utf8"),
    bytes,
    mode: info.mode & 0o777,
  };
}

export async function applyConnectSetup(options: {
  env: ConnectEnvironment;
  targets: readonly ConnectClientTargetPlan[];
  mode: "local" | "remote";
  url?: string;
  mcpUrl?: string;
  customDbPath?: string;
  configPathOverride?: string;
  dryRun: boolean;
  rule: boolean;
  detectedCount: number;
}): Promise<ConnectSetupResult> {
  const clientOutcomes: ConnectClientSetupOutcome[] = [];
  let hasError = false;

  for (const target of options.targets) {
    const displayName = getClientDisplayName(target.client);
    const configPath =
      options.configPathOverride !== undefined && options.targets.length === 1
        ? resolve(options.configPathOverride)
        : resolveClientConfigPath(target.client, options.env);

    try {
      const existing = await readExistingFileSafe(configPath);
      let merged: { content: string; changed: boolean };

      if (target.client === "codex") {
        const desired = buildDesiredCodexEntry({
          actor: target.actor,
          mode: options.mode,
          ...(options.customDbPath !== undefined ? { customDbPath: options.customDbPath } : {}),
          ...(options.mcpUrl !== undefined ? { mcpUrl: options.mcpUrl } : {}),
        });
        merged = mergeCodexLoredeskToml(existing.raw, desired, configPath);
      } else {
        const desired = buildDesiredMcpEntry({
          client: target.client,
          actor: target.actor,
          mode: options.mode,
          ...(options.customDbPath !== undefined ? { customDbPath: options.customDbPath } : {}),
          ...(options.mcpUrl !== undefined ? { mcpUrl: options.mcpUrl } : {}),
          token: target.token,
        });
        merged = mergeJsonMcpConfig(existing.raw, desired, {
          filePath: configPath,
          client: target.client,
          preserveExistingRawToken: options.mode === "remote" && target.token === null,
        });
      }

      const knownSecrets = target.token !== null ? [target.token] : [];

      if (!merged.changed) {
        clientOutcomes.push({
          client: target.client,
          displayName,
          actor: target.actor,
          configPath,
          action: "unchanged",
          changed: false,
          backupPath: null,
          diff: null,
          token: options.dryRun ? null : target.token,
          tokenIssued: target.tokenIssued,
          rotated: target.rotated,
          error: null,
        });
        continue;
      }

      const rawDiff = formatUnifiedDiff(configPath, existing.raw, merged.content);

      if (options.dryRun) {
        clientOutcomes.push({
          client: target.client,
          displayName,
          actor: target.actor,
          configPath,
          action: existing.existed ? "planned_update" : "planned_create",
          changed: true,
          backupPath: null,
          diff: redactConnectSecrets(rawDiff, knownSecrets),
          token: null,
          tokenIssued: target.tokenIssued,
          rotated: target.rotated,
          error: null,
        });
        continue;
      }

      const containsSecret = contentContainsSecret(merged.content);
      const { backupPath } = await writeFileAtomicallyWithBackup({
        filePath: configPath,
        content: merged.content,
        existed: existing.existed,
        ...(existing.bytes !== undefined ? { originalBytes: existing.bytes } : {}),
        ...(existing.mode !== undefined ? { originalMode: existing.mode } : {}),
        containsSecret,
        ...(options.env.now !== undefined ? { now: options.env.now } : {}),
      });

      clientOutcomes.push({
        client: target.client,
        displayName,
        actor: target.actor,
        configPath,
        action: existing.existed ? "updated" : "created",
        changed: true,
        backupPath,
        diff: redactConnectSecrets(rawDiff, knownSecrets),
        token: target.token,
        tokenIssued: target.tokenIssued,
        rotated: target.rotated,
        error: null,
      });
    } catch (error) {
      hasError = true;
      const reason = error instanceof Error ? error.message : String(error);
      const knownSecrets = target.token !== null ? [target.token] : [];
      clientOutcomes.push({
        client: target.client,
        displayName,
        actor: target.actor,
        configPath,
        action: "error",
        changed: false,
        backupPath: null,
        diff: null,
        token: options.dryRun ? null : target.token,
        tokenIssued: target.tokenIssued,
        rotated: target.rotated,
        error: options.dryRun ? redactConnectSecrets(reason, knownSecrets) : reason,
      });
    }
  }

  const ruleOutcomes: ConnectRuleSetupOutcome[] = [];
  if (options.rule && options.targets.length > 0) {
    const ruleMap = new Map<string, { clients: ConnectClientId[]; cursorMdc: boolean }>();
    for (const target of options.targets) {
      const rulePath = resolveClientRulePath(target.client, options.env);
      const existingGroup = ruleMap.get(rulePath);
      if (existingGroup !== undefined) {
        if (!existingGroup.clients.includes(target.client)) {
          existingGroup.clients.push(target.client);
        }
      } else {
        ruleMap.set(rulePath, {
          clients: [target.client],
          cursorMdc: target.client === "cursor",
        });
      }
    }

    for (const [rulePath, group] of ruleMap.entries()) {
      try {
        const existing = await readExistingFileSafe(rulePath);
        const merged = mergeManagedRuleContent(existing.existed ? existing.raw : undefined, {
          filePath: rulePath,
          cursorMdc: group.cursorMdc,
        });

        if (!merged.changed) {
          ruleOutcomes.push({
            path: rulePath,
            clients: group.clients,
            action: "unchanged",
            changed: false,
            backupPath: null,
            diff: null,
            error: null,
          });
          continue;
        }

        const diff = formatUnifiedDiff(rulePath, existing.raw, merged.content);

        if (options.dryRun) {
          ruleOutcomes.push({
            path: rulePath,
            clients: group.clients,
            action: existing.existed ? "planned_update" : "planned_create",
            changed: true,
            backupPath: null,
            diff: redactConnectSecrets(diff),
            error: null,
          });
          continue;
        }

        const { backupPath } = await writeFileAtomicallyWithBackup({
          filePath: rulePath,
          content: merged.content,
          existed: existing.existed,
          ...(existing.bytes !== undefined ? { originalBytes: existing.bytes } : {}),
          ...(existing.mode !== undefined ? { originalMode: existing.mode } : {}),
          ...(options.env.now !== undefined ? { now: options.env.now } : {}),
        });

        ruleOutcomes.push({
          path: rulePath,
          clients: group.clients,
          action: existing.existed ? "updated" : "created",
          changed: true,
          backupPath,
          diff,
          error: null,
        });
      } catch (error) {
        hasError = true;
        const reason = error instanceof Error ? error.message : String(error);
        ruleOutcomes.push({
          path: rulePath,
          clients: group.clients,
          action: "error",
          changed: false,
          backupPath: null,
          diff: null,
          error: reason,
        });
      }
    }
  }

  return {
    mode: options.mode,
    dryRun: options.dryRun,
    url: options.url ?? null,
    mcpUrl: options.mcpUrl ?? null,
    detectedCount: options.detectedCount,
    ok: !hasError,
    clients: clientOutcomes,
    rules: ruleOutcomes,
  };
}

export function formatConnectSetupText(
  result: ConnectSetupResult,
  options: { role?: string } = {},
): string {
  const lines: string[] = [];

  if (result.clients.length === 0) {
    lines.push("No supported AI clients were detected on this machine.");
    lines.push(`Supported clients: ${CONNECT_CLIENT_IDS.join(", ")}`);
    lines.push(
      "Run 'loredesk connect --client <name>' to configure a specific client, or 'loredesk connect --print' to print setup snippets.",
    );
    lines.push("");
    return lines.join("\n");
  }

  if (result.dryRun) {
    lines.push(
      `Dry run (${result.mode}${result.url ? `: ${result.url}` : ""}) — no files written and no database changes made.`,
    );
  } else {
    lines.push(`Configured Loredesk MCP (${result.mode}${result.url ? `: ${result.url}` : ""}):`);
  }
  lines.push("");

  if (options.role !== undefined && !result.dryRun) {
    const actors = [...new Set(result.clients.map((c) => c.actor))];
    lines.push(`Granted role ${options.role} to ${actors.join(", ")}`);
    lines.push("");
  }

  // Print any newly issued tokens (deduplicated by actor).
  if (result.mode === "remote" && !result.dryRun) {
    const printedActors = new Set<string>();
    let anyTokenNotes = false;
    for (const c of result.clients) {
      if (printedActors.has(c.actor)) continue;
      printedActors.add(c.actor);
      if (c.tokenIssued && c.token !== null) {
        if (c.rotated) {
          lines.push(`Rotated token for ${c.actor} (previous token is now invalid).`);
        }
        lines.push(`Token (${c.actor}): ${c.token}  (shown once — save it now)`);
        if (result.clients.some((item) => item.actor === c.actor && item.client === "codex")) {
          lines.push(`  export LOREDESK_TOKEN=${c.token}`);
        }
        anyTokenNotes = true;
      } else if (!c.tokenIssued && c.token === null) {
        lines.push(
          `Actor ${c.actor} already has a token. Pass --rotate to issue a new token (invalidates the old token).`,
        );
        anyTokenNotes = true;
      }
    }
    if (anyTokenNotes) {
      lines.push("");
    }
  }

  for (const item of result.clients) {
    const statusLabel =
      item.action === "planned_create"
        ? "would create"
        : item.action === "planned_update"
          ? "would update"
          : item.action;
    lines.push(
      `  ${item.displayName.padEnd(14)} ${statusLabel.padEnd(13)} ${item.configPath} (${item.actor})`,
    );
    if (item.backupPath !== null) {
      lines.push(`                 backup: ${item.backupPath}`);
    }
    if (item.error !== null) {
      lines.push(`                 error: ${item.error}`);
    }
    if (result.dryRun && item.diff !== null && item.diff !== "") {
      lines.push("");
      lines.push(redactConnectSecrets(item.diff).trimEnd());
      lines.push("");
    }
  }

  if (result.rules.length > 0) {
    lines.push("");
    lines.push("Rule files:");
    for (const rule of result.rules) {
      const statusLabel =
        rule.action === "planned_create"
          ? "would create"
          : rule.action === "planned_update"
            ? "would update"
            : rule.action;
      lines.push(`  ${statusLabel.padEnd(13)} ${rule.path} (${rule.clients.join(", ")})`);
      if (rule.backupPath !== null) {
        lines.push(`                backup: ${rule.backupPath}`);
      }
      if (rule.error !== null) {
        lines.push(`                error: ${rule.error}`);
      }
      if (result.dryRun && rule.diff !== null && rule.diff !== "") {
        lines.push("");
        lines.push(redactConnectSecrets(rule.diff).trimEnd());
        lines.push("");
      }
    }
  }

  if (result.verification !== undefined) {
    lines.push("");
    const v = result.verification;
    if (v.status === "ok") {
      const serverLabel = [v.serverName, v.serverVersion].filter(Boolean).join(" ");
      const details = [
        serverLabel !== "" ? serverLabel : null,
        v.protocolVersion !== null ? `protocol ${v.protocolVersion}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(", ");
      lines.push(details !== "" ? `MCP handshake: OK (${details})` : "MCP handshake: OK");
    } else if (v.status === "skipped") {
      lines.push(
        v.reason !== null ? `MCP handshake: skipped (${v.reason})` : "MCP handshake: skipped",
      );
    } else {
      lines.push(
        v.reason !== null ? `MCP handshake: FAILED (${v.reason})` : "MCP handshake: FAILED",
      );
    }
  }

  if (!result.dryRun && result.ok && result.clients.length > 0) {
    const clientNames = result.clients.map((c) => c.displayName).join(", ");
    lines.push("");
    lines.push(
      `Next step: restart ${clientNames} (or reload MCP servers) so the client picks up Loredesk.`,
    );
  }

  if (lines[lines.length - 1] !== "") {
    lines.push("");
  }
  return lines.join("\n");
}
