// Example Slack receiver for Loredesk blocking human tasks (Node >= 22.16, zero dependencies).
// Run directly with:
//   node --experimental-strip-types examples/slack-receiver/receiver.ts
//
// Listens for Loredesk outbound webhooks (`POST /loredesk/webhook`) and Slack Events API
// callbacks (`POST /slack/events`). When an agent creates a blocking task assigned to a
// human actor, posts a Slack message; a reply in that thread claims and completes the task
// via Loredesk REST so the blocked agent wakes up with `task.unblocked` in its inbox.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { type AddressInfo, isIP, type LookupFunction } from "node:net";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const DEFAULT_LOREDESK_URL = "http://127.0.0.1:4747";
const DEFAULT_LOREDESK_ACTOR = "human:local";
const DEFAULT_SLACK_API_URL = "https://slack.com/api";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4750;
const DEFAULT_STATE_PATH = "./.loredesk-slack-receiver.json";

const MAX_BODY_BYTES = 256 * 1024;
const HARD_DRAIN_LIMIT_BYTES = 4 * 1024 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_BODY_EXCERPT_CHARS = 1500;
const MAX_SLACK_BLOCK_TEXT_CHARS = 2900;
const MAX_RESULT_CHARS = 4000;
const MAX_STATE_ENTRIES = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const SLACK_EVENT_REST_TIMEOUT_MS = 2_500;
const MAX_RETRY_AFTER_MS = 1_500;
const UNSIGNED_INT_RE = /^(?:0|[1-9]\d*)$/;

export interface ReceiverConfig {
  loredeskUrl: string;
  loredeskToken?: string;
  loredeskActor?: string;
  loredeskWebhookSecret: string;
  slackBotToken: string;
  slackSigningSecret: string;
  slackChannel: string;
  slackApiUrl: string;
  slackAllowedUsers?: readonly string[];
  slackTeamId?: string;
  host: string;
  port: number;
  statePath: string;
  allowPrivate: boolean;
  requestTimeoutMs?: number;
}

export interface ReceiverLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RunningReceiver {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

export interface ResolvedAddress {
  address: string;
  family?: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface ReceiverDeps {
  nowSeconds?: () => number;
  lookup?: DnsLookupFn;
  logger?: ReceiverLogger;
}

type IpClassification =
  | "public"
  | "loopback"
  | "private"
  | "cgnat"
  | "link_local"
  | "unspecified"
  | "multicast"
  | "reserved";

interface PersistedState {
  version: 1;
  processedSeqs: number[];
  processedDeliveries: string[];
  processedSlackEvents: string[];
  threads: Record<string, string>;
}

interface LoredeskTaskFields {
  state?: unknown;
  assignee?: unknown;
  blocks?: unknown;
}

interface LoredeskConceptResponse {
  id?: unknown;
  title?: unknown;
  body?: unknown;
  task?: LoredeskTaskFields;
}

interface LoredeskErrorBody {
  error?: {
    code?: unknown;
    message?: unknown;
    details?: {
      lease_owner?: unknown;
    };
  };
}

class NonRetryableHttpError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "NonRetryableHttpError";
    if (status !== undefined) this.status = status;
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum size");
    this.name = "PayloadTooLargeError";
  }
}

function defaultLogger(): ReceiverLogger {
  return {
    info: (msg) => console.log(`[slack-receiver] ${msg}`),
    warn: (msg) => console.warn(`[slack-receiver] ${msg}`),
    error: (msg) => console.error(`[slack-receiver] ${msg}`),
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  if (!UNSIGNED_INT_RE.test(raw.trim())) {
    throw new Error("Invalid SLACK_RECEIVER_PORT: must be an integer between 0 and 65535");
  }
  const port = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid SLACK_RECEIVER_PORT: must be an integer between 0 and 65535");
  }
  return port;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ReceiverConfig {
  const missing: string[] = [];
  const requireVar = (name: string): string => {
    const val = nonEmpty(env[name]);
    if (val === undefined) {
      missing.push(name);
      return "";
    }
    return val;
  };

  const loredeskWebhookSecret = requireVar("LOREDESK_WEBHOOK_SECRET");
  const slackBotToken = requireVar("SLACK_BOT_TOKEN");
  const slackSigningSecret = requireVar("SLACK_SIGNING_SECRET");
  const slackChannel = requireVar("SLACK_CHANNEL");

  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missing.join(", ")}`);
  }

  const loredeskUrl = nonEmpty(env.LOREDESK_URL) ?? DEFAULT_LOREDESK_URL;
  const loredeskToken = nonEmpty(env.LOREDESK_TOKEN);
  const explicitActor = nonEmpty(env.LOREDESK_ACTOR);
  // In local (tokenless) mode, default to human:local so both X-Loredesk-Actor and assignee
  // matching agree. In token mode, leave assignee filtering unset unless LOREDESK_ACTOR is set.
  const loredeskActor =
    explicitActor ?? (loredeskToken === undefined ? DEFAULT_LOREDESK_ACTOR : undefined);
  const slackApiUrl = nonEmpty(env.SLACK_API_URL) ?? DEFAULT_SLACK_API_URL;
  // A configured allowlist that parses to nothing must never silently allow everyone.
  const rawTeamId = env.SLACK_TEAM_ID;
  const slackTeamId = nonEmpty(rawTeamId);
  if (rawTeamId !== undefined && rawTeamId !== "" && slackTeamId === undefined) {
    throw new Error(
      "Invalid SLACK_TEAM_ID: set but blank; unset it or provide a Slack workspace ID",
    );
  }
  const rawAllowedUsers = env.SLACK_ALLOWED_USERS;
  let slackAllowedUsers: string[] | undefined;
  if (rawAllowedUsers !== undefined && rawAllowedUsers !== "") {
    slackAllowedUsers = rawAllowedUsers
      .split(",")
      .map((u) => u.trim())
      .filter((u) => u !== "");
    if (slackAllowedUsers.length === 0) {
      throw new Error(
        "Invalid SLACK_ALLOWED_USERS: set but contains no Slack user IDs; unset it or provide a comma-separated list",
      );
    }
  }

  const config: ReceiverConfig = {
    loredeskUrl,
    loredeskWebhookSecret,
    slackBotToken,
    slackSigningSecret,
    slackChannel,
    slackApiUrl,
    host: nonEmpty(env.SLACK_RECEIVER_HOST) ?? DEFAULT_HOST,
    port: parsePort(env.SLACK_RECEIVER_PORT),
    statePath: nonEmpty(env.SLACK_RECEIVER_STATE) ?? DEFAULT_STATE_PATH,
    allowPrivate: parseBoolEnv(env.SLACK_RECEIVER_ALLOW_PRIVATE),
  };

  if (loredeskToken !== undefined) config.loredeskToken = loredeskToken;
  if (loredeskActor !== undefined) config.loredeskActor = loredeskActor;
  if (slackAllowedUsers !== undefined && slackAllowedUsers.length > 0) {
    config.slackAllowedUsers = slackAllowedUsers;
  }
  if (slackTeamId !== undefined) config.slackTeamId = slackTeamId;

  return config;
}

// --- Secret redaction ---

function collectSecrets(config: ReceiverConfig): string[] {
  const values = [
    config.loredeskWebhookSecret,
    config.slackBotToken,
    config.slackSigningSecret,
    config.loredeskToken,
  ];
  return values.filter((v): v is string => typeof v === "string" && v.length > 0);
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== "" && out.includes(secret)) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

// --- SSRF protection ---

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function classifyIpv4Octets(octets: readonly [number, number, number, number]): IpClassification {
  const [a, b, c] = octets;
  if (a === 0) return "unspecified"; // 0.0.0.0/8
  if (a === 127) return "loopback"; // 127.0.0.0/8
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return "cgnat"; // 100.64.0.0/10
  if (a === 169 && b === 254) return "link_local"; // 169.254.0.0/16
  if (a === 192 && b === 0 && c === 0) return "reserved"; // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return "reserved"; // 198.18.0.0/15
  if (a >= 224 && a <= 239) return "multicast"; // 224.0.0.0/4
  if (a >= 240) return "reserved"; // 240.0.0.0/4
  return "public";
}

function parseIpv6Groups(raw: string): number[] | null {
  const bare = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "" || bare.includes("%")) return null;

  let working = bare;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4Tail = parseIpv4Octets(working.slice(lastColon + 1));
    if (ipv4Tail === null) return null;
    const hi = ((ipv4Tail[0] << 8) | ipv4Tail[1]).toString(16);
    const lo = ((ipv4Tail[2] << 8) | ipv4Tail[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const nums: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      nums.push(Number.parseInt(token, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0] ?? "");
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0] ?? "");
  const right = parseSide(halves[1] ?? "");
  if (left === null || right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function classifyIpv6Groups(g: readonly number[]): IpClassification {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;

  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 0
  ) {
    return "unspecified";
  }
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 1
  ) {
    return "loopback";
  }

  const embeddedIpv4: [number, number, number, number] = [
    (g6 >>> 8) & 0xff,
    g6 & 0xff,
    (g7 >>> 8) & 0xff,
    g7 & 0xff,
  ];

  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return classifyIpv4Octets(embeddedIpv4);
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return classifyIpv4Octets(embeddedIpv4);
  }
  // NAT64 64:ff9b::/96
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return classifyIpv4Octets(embeddedIpv4);
  }
  // 6to4 2002::/16
  if (g0 === 0x2002) {
    return classifyIpv4Octets([(g1 >>> 8) & 0xff, g1 & 0xff, (g2 >>> 8) & 0xff, g2 & 0xff]);
  }
  // Teredo 2001:0000::/32
  if (g0 === 0x2001 && g1 === 0x0000) {
    const invG6 = g6 ^ 0xffff;
    const invG7 = g7 ^ 0xffff;
    return classifyIpv4Octets([
      (invG6 >>> 8) & 0xff,
      invG6 & 0xff,
      (invG7 >>> 8) & 0xff,
      invG7 & 0xff,
    ]);
  }
  // Deprecated IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const inner = classifyIpv4Octets(embeddedIpv4);
    return inner === "public" ? "reserved" : inner;
  }

  if ((g0 & 0xfe00) === 0xfc00) return "private"; // ULA fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return "link_local"; // fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return "private"; // deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return "multicast"; // ff00::/8
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return "reserved"; // discard 100::/64
  return "public";
}

function classifyIpAddress(rawIp: string): IpClassification | null {
  const bare = rawIp.trim().replace(/^\[|\]$/g, "");
  if (bare === "") return null;
  if (bare.includes("%")) return "link_local";
  const ipv4 = parseIpv4Octets(bare);
  if (ipv4 !== null) return classifyIpv4Octets(ipv4);
  const ipv6 = parseIpv6Groups(bare);
  if (ipv6 !== null) return classifyIpv6Groups(ipv6);
  return null;
}

function isBlockedIp(rawIp: string, allowPrivate: boolean): boolean {
  const kind = classifyIpAddress(rawIp);
  if (kind === null) return true;
  if (kind === "public") return false;
  if (allowPrivate && (kind === "loopback" || kind === "private" || kind === "cgnat")) {
    return false;
  }
  return true;
}

function hasAuthorityCredentialsMarker(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return false;
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes("@");
}

function normalizeBareHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function isLocalhostHostname(bareHost: string): boolean {
  return bareHost === "localhost" || bareHost.endsWith(".localhost");
}

export interface OutboundUrlCheckOptions {
  allowPrivate: boolean;
  requireHttps: boolean;
  label: string;
  lookup?: DnsLookupFn;
}

export function validateOutboundUrlSyntax(
  rawUrl: string,
  options: Omit<OutboundUrlCheckOptions, "lookup">,
): URL {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || /\s/.test(rawUrl)) {
    throw new NonRetryableHttpError(`${options.label} must be a valid URL without whitespace`);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NonRetryableHttpError(`${options.label} is malformed`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NonRetryableHttpError(`${options.label} must use http or https protocol`);
  }

  if (options.requireHttps && !options.allowPrivate && parsed.protocol !== "https:") {
    throw new NonRetryableHttpError(
      `${options.label} must use https (set SLACK_RECEIVER_ALLOW_PRIVATE=1 to permit http for local testing)`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "" || hasAuthorityCredentialsMarker(rawUrl)) {
    throw new NonRetryableHttpError(`${options.label} must not contain embedded credentials`);
  }

  const bareHost = normalizeBareHostname(parsed.hostname);
  if (bareHost === "") {
    throw new NonRetryableHttpError(`${options.label} must include a hostname`);
  }

  if (isLocalhostHostname(bareHost) && !options.allowPrivate) {
    throw new NonRetryableHttpError(
      `${options.label} targeting localhost is blocked (set SLACK_RECEIVER_ALLOW_PRIVATE=1 to permit local targets)`,
    );
  }

  if (isIP(bareHost) !== 0 && isBlockedIp(bareHost, options.allowPrivate)) {
    const kind = classifyIpAddress(bareHost) ?? "disallowed";
    throw new NonRetryableHttpError(
      `${options.label} targeting ${kind} IP address is blocked (set SLACK_RECEIVER_ALLOW_PRIVATE=1 for loopback/private targets)`,
    );
  }

  return parsed;
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: OutboundUrlCheckOptions,
): Promise<URL> {
  const parsed = validateOutboundUrlSyntax(rawUrl, options);
  const bareHost = normalizeBareHostname(parsed.hostname);
  if (isIP(bareHost) !== 0) {
    return parsed;
  }

  const lookup = options.lookup ?? defaultDnsLookup;
  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await lookup(bareHost);
  } catch {
    throw new Error(`Failed to resolve hostname '${bareHost}' for ${options.label}`);
  }

  if (resolved.length === 0) {
    throw new NonRetryableHttpError(
      `Hostname '${bareHost}' for ${options.label} resolved to no addresses`,
    );
  }

  for (const entry of resolved) {
    const addr = entry.address.trim().replace(/^\[|\]$/g, "");
    if (isBlockedIp(addr, options.allowPrivate)) {
      const kind = classifyIpAddress(addr) ?? "disallowed";
      throw new NonRetryableHttpError(
        `Hostname '${bareHost}' for ${options.label} resolved to blocked ${kind} IP address`,
      );
    }
  }

  return parsed;
}

/**
 * Resolves and validates the target once per attempt and returns the vetted addresses the
 * connection is pinned to, so a DNS change between validation and connect cannot redirect
 * the request to a blocked address.
 */
async function resolveVettedAddresses(
  rawUrl: string,
  options: OutboundUrlCheckOptions,
): Promise<{ parsed: URL; addresses: readonly ResolvedAddress[] }> {
  const parsed = validateOutboundUrlSyntax(rawUrl, options);
  const bareHost = normalizeBareHostname(parsed.hostname);
  if (isIP(bareHost) !== 0) {
    if (isBlockedIp(bareHost, options.allowPrivate)) {
      const kind = classifyIpAddress(bareHost) ?? "disallowed";
      throw new NonRetryableHttpError(
        `${options.label} targeting ${kind} IP address is blocked (set SLACK_RECEIVER_ALLOW_PRIVATE=1 for loopback/private targets)`,
      );
    }
    return { parsed, addresses: [{ address: bareHost, family: isIP(bareHost) === 6 ? 6 : 4 }] };
  }

  const lookup = options.lookup ?? defaultDnsLookup;
  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await lookup(bareHost);
  } catch {
    throw new Error(`Failed to resolve hostname '${bareHost}' for ${options.label}`);
  }
  if (resolved.length === 0) {
    throw new NonRetryableHttpError(
      `Hostname '${bareHost}' for ${options.label} resolved to no addresses`,
    );
  }
  for (const entry of resolved) {
    const addr = entry.address.trim().replace(/^\[|\]$/g, "");
    if (isBlockedIp(addr, options.allowPrivate)) {
      const kind = classifyIpAddress(addr) ?? "disallowed";
      throw new NonRetryableHttpError(
        `Hostname '${bareHost}' for ${options.label} resolved to blocked ${kind} IP address`,
      );
    }
  }
  return { parsed, addresses: resolved };
}

const MAX_OUTBOUND_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Sends one request to a pinned, already vetted IP while keeping the original Host and TLS SNI. */
function pinnedRequest(
  parsed: URL,
  pinned: ResolvedAddress,
  options: OutboundFetchOptions,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise<Response>((resolvePromise, rejectPromise) => {
    let responseStarted = false;
    const pinnedIp = pinned.address.trim().replace(/^\[|\]$/g, "");
    const pinnedFamily = isIP(pinnedIp);
    if (pinnedFamily !== 4 && pinnedFamily !== 6) {
      rejectPromise(
        new NonRetryableHttpError(`${options.label} resolved to an invalid IP address`),
      );
      return;
    }
    const bareHost = normalizeBareHostname(parsed.hostname);
    const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
      const cb = typeof lookupOptions === "function" ? lookupOptions : callback;
      const opts = typeof lookupOptions === "object" && lookupOptions !== null ? lookupOptions : {};
      // Re-check at connect time in case the classification rules ever change.
      if (isBlockedIp(pinnedIp, options.allowPrivate)) {
        (cb as (err: Error) => void)(new Error(`Pinned address for ${options.label} is blocked`));
        return;
      }
      if (opts.all === true) {
        (cb as unknown as (err: null, addresses: { address: string; family: number }[]) => void)(
          null,
          [{ address: pinnedIp, family: pinnedFamily }],
        );
        return;
      }
      (cb as (err: null, address: string, family: number) => void)(null, pinnedIp, pinnedFamily);
    };

    const isHttps = parsed.protocol === "https:";
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const headers: Record<string, string> = { ...options.headers };
    if (options.body !== undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(options.body, "utf8"));
    }
    const req = requestFn(
      {
        protocol: parsed.protocol,
        hostname: bareHost,
        port: parsed.port !== "" ? Number(parsed.port) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method,
        headers,
        agent: false,
        family: pinnedFamily,
        lookup: pinnedLookup,
        signal,
        ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
      },
      (res) => {
        responseStarted = true;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_OUTBOUND_RESPONSE_BYTES) {
            res.destroy(new NonRetryableHttpError(`${options.label} response exceeds size limit`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => rejectPromise(err));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) {
              for (const v of value) responseHeaders.append(key, v);
            } else if (typeof value === "string") {
              responseHeaders.set(key, value);
            }
          }
          const noBody =
            status === 204 ||
            status === 205 ||
            status === 304 ||
            (options.method === "GET" && status === 204);
          try {
            const body = noBody ? null : Buffer.concat(chunks);
            resolvePromise(new Response(body, { status, headers: responseHeaders }));
          } catch (err) {
            rejectPromise(err);
          }
        });
      },
    );
    req.on("error", (err) => {
      if (responseStarted && !(err instanceof NonRetryableHttpError)) {
        // The request was already sent; never fall back to another address (avoids duplicate POSTs).
        rejectPromise(
          new NonRetryableHttpError(`${options.label} connection failed after sending`),
        );
        return;
      }
      rejectPromise(err);
    });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

// --- Signature verification ---

function parseUnixTimestampSeconds(raw: string | undefined): number | null {
  if (typeof raw !== "string" || !UNSIGNED_INT_RE.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function timingSafeStringEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyLoredeskSignature(
  secret: string,
  timestampHeader: string | undefined,
  rawBody: string,
  signatureHeader: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  const ts = parseUnixTimestampSeconds(timestampHeader);
  if (ts === null || typeof signatureHeader !== "string") return false;
  if (Math.abs(nowSeconds - ts) > SIGNATURE_TOLERANCE_SECONDS) return false;
  if (!signatureHeader.startsWith("sha256=")) return false;

  const expected = `sha256=${createHmac("sha256", secret)
    .update(`${String(ts)}.${rawBody}`, "utf8")
    .digest("hex")}`;
  return timingSafeStringEqual(signatureHeader, expected);
}

export function verifySlackSignature(
  signingSecret: string,
  timestampHeader: string | undefined,
  rawBody: string,
  signatureHeader: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  const ts = parseUnixTimestampSeconds(timestampHeader);
  if (ts === null || typeof signatureHeader !== "string") return false;
  if (Math.abs(nowSeconds - ts) > SIGNATURE_TOLERANCE_SECONDS) return false;
  if (!signatureHeader.startsWith("v0=")) return false;

  const expected = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${String(ts)}:${rawBody}`, "utf8")
    .digest("hex")}`;
  return timingSafeStringEqual(signatureHeader, expected);
}

// --- Slack formatting ---

export function escapeSlackMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function buildSlackTaskPayload(
  channel: string,
  taskId: string,
  title: string,
  body: string,
  blocksTaskId: string,
): { channel: string; text: string; blocks: unknown[] } {
  const safeTaskId = escapeSlackMrkdwn(taskId);
  const safeTitle = escapeSlackMrkdwn(title.trim() || taskId);
  const safeBlockedId = escapeSlackMrkdwn(blocksTaskId);
  const rawExcerpt = truncateText(body, MAX_BODY_EXCERPT_CHARS);
  const safeExcerpt = truncateText(escapeSlackMrkdwn(rawExcerpt), MAX_SLACK_BLOCK_TEXT_CHARS);
  const instructions = "Reply in this thread to answer and complete this task.";

  const textLines = [
    `*${safeTitle}* (\`${safeTaskId}\`)`,
    `Blocks: \`${safeBlockedId}\``,
    ...(safeExcerpt !== "" ? ["", safeExcerpt] : []),
    "",
    instructions,
  ];

  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: truncateText(
          `*${safeTitle}*\nTask: \`${safeTaskId}\` · Blocks: \`${safeBlockedId}\``,
          MAX_SLACK_BLOCK_TEXT_CHARS,
        ),
      },
    },
  ];

  if (safeExcerpt !== "") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: safeExcerpt,
      },
    });
  }

  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: instructions }],
  });

  return {
    channel,
    text: textLines.join("\n"),
    blocks,
  };
}

// --- State persistence ---

function emptyState(): PersistedState {
  return {
    version: 1,
    processedSeqs: [],
    processedDeliveries: [],
    processedSlackEvents: [],
    threads: {},
  };
}

function capArray<T>(items: T[], max: number): T[] {
  return items.length <= max ? items : items.slice(items.length - max);
}

function capThreads(threads: Record<string, string>, max: number): Record<string, string> {
  const entries = Object.entries(threads);
  if (entries.length <= max) return threads;
  return Object.fromEntries(entries.slice(entries.length - max));
}

function loadStateSync(statePath: string, logger: ReceiverLogger): PersistedState {
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return emptyState();
    logger.warn(`Could not read state file (${code ?? "error"}); starting with empty state`);
    return emptyState();
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null) {
      logger.warn("State file is not a JSON object; starting with empty state");
      return emptyState();
    }
    const seqs = Array.isArray(parsed.processedSeqs)
      ? parsed.processedSeqs.filter(
          (v): v is number => typeof v === "number" && Number.isSafeInteger(v),
        )
      : [];
    const deliveries = Array.isArray(parsed.processedDeliveries)
      ? parsed.processedDeliveries.filter((v): v is string => typeof v === "string" && v !== "")
      : [];
    const slackEvents = Array.isArray(parsed.processedSlackEvents)
      ? parsed.processedSlackEvents.filter((v): v is string => typeof v === "string" && v !== "")
      : [];
    const rawThreads =
      typeof parsed.threads === "object" &&
      parsed.threads !== null &&
      !Array.isArray(parsed.threads)
        ? (parsed.threads as Record<string, unknown>)
        : {};
    const threads: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawThreads)) {
      if (typeof v === "string" && v !== "") {
        threads[k] = v;
      }
    }
    return {
      version: 1,
      processedSeqs: capArray(seqs, MAX_STATE_ENTRIES),
      processedDeliveries: capArray(deliveries, MAX_STATE_ENTRIES),
      processedSlackEvents: capArray(slackEvents, MAX_STATE_ENTRIES),
      threads: capThreads(threads, MAX_STATE_ENTRIES),
    };
  } catch {
    logger.warn("State file is corrupt; starting with empty state");
    return emptyState();
  }
}

class ReceiverStateStore {
  readonly #path: string;
  #state: PersistedState;
  #seqSet: Set<number>;
  #deliverySet: Set<string>;
  #slackEventSet: Set<string>;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(statePath: string, logger: ReceiverLogger) {
    this.#path = statePath;
    this.#state = loadStateSync(statePath, logger);
    this.#seqSet = new Set(this.#state.processedSeqs);
    this.#deliverySet = new Set(this.#state.processedDeliveries);
    this.#slackEventSet = new Set(this.#state.processedSlackEvents);
  }

  hasLoredeskDelivery(seq: number | undefined, deliveryId: string | undefined): boolean {
    if (seq !== undefined && this.#seqSet.has(seq)) return true;
    if (deliveryId !== undefined && deliveryId !== "" && this.#deliverySet.has(deliveryId)) {
      return true;
    }
    return false;
  }

  hasSlackEvent(eventId: string | undefined): boolean {
    return eventId !== undefined && eventId !== "" && this.#slackEventSet.has(eventId);
  }

  getTaskForThread(channel: string, threadTs: string): string | undefined {
    return this.#state.threads[`${channel}:${threadTs}`];
  }

  async recordLoredeskHandled(
    seq: number | undefined,
    deliveryId: string | undefined,
    threadMapping?: { channel: string; ts: string; taskId: string },
  ): Promise<void> {
    if (seq !== undefined && !this.#seqSet.has(seq)) {
      this.#state.processedSeqs.push(seq);
      if (this.#state.processedSeqs.length > MAX_STATE_ENTRIES) {
        this.#state.processedSeqs = capArray(this.#state.processedSeqs, MAX_STATE_ENTRIES);
        this.#seqSet = new Set(this.#state.processedSeqs);
      } else {
        this.#seqSet.add(seq);
      }
    }

    if (deliveryId !== undefined && deliveryId !== "" && !this.#deliverySet.has(deliveryId)) {
      this.#state.processedDeliveries.push(deliveryId);
      if (this.#state.processedDeliveries.length > MAX_STATE_ENTRIES) {
        this.#state.processedDeliveries = capArray(
          this.#state.processedDeliveries,
          MAX_STATE_ENTRIES,
        );
        this.#deliverySet = new Set(this.#state.processedDeliveries);
      } else {
        this.#deliverySet.add(deliveryId);
      }
    }

    if (threadMapping !== undefined) {
      this.#state.threads[`${threadMapping.channel}:${threadMapping.ts}`] = threadMapping.taskId;
      this.#state.threads = capThreads(this.#state.threads, MAX_STATE_ENTRIES);
    }

    await this.#persist();
  }

  async recordSlackEventHandled(
    eventId: string | undefined,
    removeThread?: { channel: string; threadTs: string },
  ): Promise<void> {
    if (eventId !== undefined && eventId !== "" && !this.#slackEventSet.has(eventId)) {
      this.#state.processedSlackEvents.push(eventId);
      if (this.#state.processedSlackEvents.length > MAX_STATE_ENTRIES) {
        this.#state.processedSlackEvents = capArray(
          this.#state.processedSlackEvents,
          MAX_STATE_ENTRIES,
        );
        this.#slackEventSet = new Set(this.#state.processedSlackEvents);
      } else {
        this.#slackEventSet.add(eventId);
      }
    }

    if (removeThread !== undefined) {
      delete this.#state.threads[`${removeThread.channel}:${removeThread.threadTs}`];
    }

    await this.#persist();
  }

  #persist(): Promise<void> {
    const snapshot = `${JSON.stringify(this.#state, null, 2)}\n`;
    const next = this.#writeChain.then(async () => {
      await mkdir(dirname(resolve(this.#path)), { recursive: true });
      const tmpPath = `${this.#path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(tmpPath, snapshot, { encoding: "utf8", mode: 0o600 });
      await rename(tmpPath, this.#path);
    });
    // Keep the chain alive even if a single write fails.
    this.#writeChain = next.catch(() => {});
    return next;
  }
}

// --- Outbound HTTP ---

function parseRetryAfterMs(header: string | null): number | null {
  if (header === null || header.trim() === "") return null;
  const trimmed = header.trim();
  if (UNSIGNED_INT_RE.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : 0;
  }
  return null;
}

interface OutboundFetchOptions {
  url: string;
  method: "GET" | "POST" | "PATCH";
  headers: Record<string, string>;
  body?: string;
  allowPrivate: boolean;
  requireHttps: boolean;
  label: string;
  timeoutMs: number;
  maxRetries: number;
  lookup?: DnsLookupFn;
}

async function outboundFetch(options: OutboundFetchOptions): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);

    try {
      const { parsed, addresses } = await resolveVettedAddresses(options.url, {
        allowPrivate: options.allowPrivate,
        requireHttps: options.requireHttps,
        label: options.label,
        ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
      });

      // Connect only to vetted addresses; fall back to the next one only when the
      // connection itself fails before a response arrives.
      let res: Response | undefined;
      let connectError: unknown;
      for (const address of addresses) {
        try {
          res = await pinnedRequest(parsed, address, options, controller.signal);
          break;
        } catch (error) {
          connectError = error;
          if (controller.signal.aborted || error instanceof NonRetryableHttpError) throw error;
        }
      }
      if (res === undefined) {
        throw connectError instanceof Error
          ? connectError
          : new Error(`${options.label} request failed`);
      }

      if (res.status >= 300 && res.status < 400) {
        throw new NonRetryableHttpError(
          `${options.label} returned unexpected redirect ${res.status}`,
          res.status,
        );
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= options.maxRetries) {
        return res;
      }

      const retryDelayMs =
        res.status === 429
          ? (parseRetryAfterMs(res.headers.get("retry-after")) ??
            Math.min(200 * (attempt + 1), MAX_RETRY_AFTER_MS))
          : Math.min(150 * 2 ** attempt, 1000);
      await sleep(retryDelayMs);
    } catch (error) {
      if (error instanceof NonRetryableHttpError) {
        throw error;
      }
      lastError = error;
      if (attempt >= options.maxRetries) {
        throw error;
      }
      await sleep(Math.min(150 * 2 ** attempt, 1000));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`${options.label} request failed`);
}

function encodeConceptPath(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function loredeskAuthHeaders(
  config: ReceiverConfig,
  withJsonBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (withJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  if (config.loredeskToken !== undefined) {
    headers.Authorization = `Bearer ${config.loredeskToken}`;
  } else if (config.loredeskActor !== undefined) {
    headers["X-Loredesk-Actor"] = config.loredeskActor;
  }
  return headers;
}

// --- HTTP helpers ---

function getSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name];
  return typeof val === "string" ? val : undefined;
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const rawLength = getSingleHeader(req, "content-length");
  if (rawLength !== undefined && UNSIGNED_INT_RE.test(rawLength.trim())) {
    const declared = Number(rawLength.trim());
    if (declared > maxBytes) {
      if (declared <= HARD_DRAIN_LIMIT_BYTES) {
        req.resume();
      }
      throw new PayloadTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, "utf8");
    total += buf.byteLength;
    if (total > maxBytes) {
      exceeded = true;
      if (total > HARD_DRAIN_LIMIT_BYTES) {
        req.destroy();
        throw new PayloadTooLargeError();
      }
      continue;
    }
    if (!exceeded) {
      chunks.push(buf);
    }
  }

  if (exceeded) {
    throw new PayloadTooLargeError();
  }

  return Buffer.concat(chunks, total).toString("utf8");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload, "utf8")),
    ...extraHeaders,
  });
  res.end(payload);
}

// --- Core receiver handler ---

export function createReceiverHandler(
  config: ReceiverConfig,
  deps: ReceiverDeps = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // Validate configured outbound base URLs synchronously at startup.
  const loredeskBase = validateOutboundUrlSyntax(config.loredeskUrl, {
    allowPrivate: config.allowPrivate,
    requireHttps: false,
    label: "LOREDESK_URL",
  })
    .toString()
    .replace(/\/+$/, "");

  const slackApiBase = validateOutboundUrlSyntax(config.slackApiUrl, {
    allowPrivate: config.allowPrivate,
    requireHttps: true,
    label: "SLACK_API_URL",
  })
    .toString()
    .replace(/\/+$/, "");

  const logger = deps.logger ?? defaultLogger();
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const secrets = collectSecrets(config);
  const store = new ReceiverStateStore(config.statePath, logger);
  const allowedUsers =
    config.slackAllowedUsers !== undefined && config.slackAllowedUsers.length > 0
      ? new Set(config.slackAllowedUsers)
      : null;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const slackEventTimeoutMs = Math.min(requestTimeoutMs, SLACK_EVENT_REST_TIMEOUT_MS);

  // Coalesce concurrent requests carrying the same deduplication key.
  const inFlightKeys = new Map<string, Promise<void>>();

  async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (inFlightKeys.has(key)) {
      await inFlightKeys.get(key)?.catch(() => {});
    }
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    inFlightKeys.set(key, gate);
    try {
      return await fn();
    } finally {
      inFlightKeys.delete(key);
      release();
    }
  }

  function safeErrorText(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return redactSecrets(raw, secrets);
  }

  async function handleLoredeskWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let rawBody: string;
    try {
      rawBody = await readRawBody(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });
        return;
      }
      sendJson(res, 400, { error: "invalid_body" });
      return;
    }

    const timestamp = getSingleHeader(req, "x-loredesk-timestamp");
    const signature = getSingleHeader(req, "x-loredesk-signature");
    const deliveryId = getSingleHeader(req, "x-loredesk-delivery");

    if (
      !verifyLoredeskSignature(
        config.loredeskWebhookSecret,
        timestamp,
        rawBody,
        signature,
        nowSeconds(),
      )
    ) {
      sendJson(res, 401, { error: "invalid_signature" });
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(rawBody) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const seq =
      typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0
        ? parsed.seq
        : undefined;
    const kind = typeof parsed.kind === "string" ? parsed.kind : undefined;
    const conceptId = typeof parsed.concept_id === "string" ? parsed.concept_id : undefined;

    const lockKey =
      seq !== undefined
        ? `loredesk:seq:${String(seq)}`
        : deliveryId !== undefined
          ? `loredesk:delivery:${deliveryId}`
          : `loredesk:anon:${randomBytes(8).toString("hex")}`;

    await withKeyLock(lockKey, async () => {
      if (store.hasLoredeskDelivery(seq, deliveryId)) {
        sendJson(res, 200, { ok: true, status: "duplicate" });
        return;
      }

      if (kind !== "task.created" || conceptId === undefined || !conceptId.startsWith("tasks/")) {
        await store.recordLoredeskHandled(seq, deliveryId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      let taskRes: Response;
      try {
        taskRes = await outboundFetch({
          url: `${loredeskBase}/api/v1/concepts/${encodeConceptPath(conceptId)}`,
          method: "GET",
          headers: loredeskAuthHeaders(config, false),
          allowPrivate: config.allowPrivate,
          requireHttps: false,
          label: "LOREDESK_URL",
          timeoutMs: requestTimeoutMs,
          maxRetries: 2,
          ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
        });
      } catch (error) {
        logger.error(`Failed fetching task ${conceptId}: ${safeErrorText(error)}`);
        sendJson(res, 500, { error: "upstream_error" });
        return;
      }

      if (taskRes.status === 404) {
        await store.recordLoredeskHandled(seq, deliveryId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      if (!taskRes.ok) {
        logger.error(`Loredesk GET concept ${conceptId} returned HTTP ${taskRes.status}`);
        sendJson(res, 500, { error: "upstream_error" });
        return;
      }

      let concept: LoredeskConceptResponse;
      try {
        concept = (await taskRes.json()) as LoredeskConceptResponse;
      } catch {
        logger.error(`Loredesk GET concept ${conceptId} returned invalid JSON`);
        sendJson(res, 500, { error: "upstream_error" });
        return;
      }

      const task = concept.task;
      const blocksTaskId =
        typeof task?.blocks === "string" && task.blocks.trim() !== "" ? task.blocks : undefined;
      const assignee = typeof task?.assignee === "string" ? task.assignee : undefined;
      const taskState = typeof task?.state === "string" ? task.state : undefined;

      const isBlockingHumanTask =
        blocksTaskId !== undefined &&
        assignee?.startsWith("human:") === true &&
        (config.loredeskActor === undefined || assignee === config.loredeskActor) &&
        taskState === "open";

      if (!isBlockingHumanTask) {
        await store.recordLoredeskHandled(seq, deliveryId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      const title = typeof concept.title === "string" ? concept.title : conceptId;
      const body = typeof concept.body === "string" ? concept.body : "";
      const slackPayload = buildSlackTaskPayload(
        config.slackChannel,
        conceptId,
        title,
        body,
        blocksTaskId,
      );

      let slackRes: Response;
      try {
        slackRes = await outboundFetch({
          url: `${slackApiBase}/chat.postMessage`,
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.slackBotToken}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify(slackPayload),
          allowPrivate: config.allowPrivate,
          requireHttps: true,
          label: "SLACK_API_URL",
          timeoutMs: requestTimeoutMs,
          maxRetries: 2,
          ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
        });
      } catch (error) {
        logger.error(`Slack chat.postMessage failed for ${conceptId}: ${safeErrorText(error)}`);
        sendJson(res, 500, { error: "slack_error" });
        return;
      }

      if (!slackRes.ok) {
        logger.error(`Slack chat.postMessage returned HTTP ${slackRes.status} for ${conceptId}`);
        sendJson(res, 500, { error: "slack_error" });
        return;
      }

      let slackJson: { ok?: unknown; channel?: unknown; ts?: unknown; error?: unknown };
      try {
        slackJson = (await slackRes.json()) as {
          ok?: unknown;
          channel?: unknown;
          ts?: unknown;
          error?: unknown;
        };
      } catch {
        logger.error(`Slack chat.postMessage returned invalid JSON for ${conceptId}`);
        sendJson(res, 500, { error: "slack_error" });
        return;
      }

      if (slackJson.ok !== true || typeof slackJson.ts !== "string" || slackJson.ts === "") {
        const slackErr = typeof slackJson.error === "string" ? slackJson.error : "unknown_error";
        logger.error(
          `Slack chat.postMessage rejected ${conceptId}: ${redactSecrets(slackErr, secrets)}`,
        );
        sendJson(res, 500, { error: "slack_error" });
        return;
      }

      const postedChannel =
        typeof slackJson.channel === "string" && slackJson.channel !== ""
          ? slackJson.channel
          : config.slackChannel;

      await store.recordLoredeskHandled(seq, deliveryId, {
        channel: postedChannel,
        ts: slackJson.ts,
        taskId: conceptId,
      });

      logger.info(`Posted ${conceptId} to Slack thread ${postedChannel}:${slackJson.ts}`);
      sendJson(res, 200, { ok: true, status: "notified", task_id: conceptId });
    });
  }

  async function handleSlackEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let rawBody: string;
    try {
      rawBody = await readRawBody(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });
        return;
      }
      sendJson(res, 400, { error: "invalid_body" });
      return;
    }

    const timestamp = getSingleHeader(req, "x-slack-request-timestamp");
    const signature = getSingleHeader(req, "x-slack-signature");

    if (
      !verifySlackSignature(config.slackSigningSecret, timestamp, rawBody, signature, nowSeconds())
    ) {
      sendJson(res, 401, { error: "invalid_signature" });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      const value = JSON.parse(rawBody) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      payload = value as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    if (payload.type === "url_verification") {
      if (typeof payload.challenge !== "string") {
        sendJson(res, 400, { error: "missing_challenge" });
        return;
      }
      sendJson(res, 200, { challenge: payload.challenge });
      return;
    }

    if (payload.type !== "event_callback") {
      sendJson(res, 200, { ok: true, status: "ignored" });
      return;
    }

    if (config.slackTeamId !== undefined && payload.team_id !== config.slackTeamId) {
      sendJson(res, 200, { ok: true, status: "ignored" });
      return;
    }

    const eventId =
      typeof payload.event_id === "string" && payload.event_id !== ""
        ? payload.event_id
        : undefined;
    const lockKey =
      eventId !== undefined
        ? `slack:event:${eventId}`
        : `slack:anon:${randomBytes(8).toString("hex")}`;

    await withKeyLock(lockKey, async () => {
      if (store.hasSlackEvent(eventId)) {
        sendJson(res, 200, { ok: true, status: "duplicate" });
        return;
      }

      const event =
        typeof payload.event === "object" && payload.event !== null && !Array.isArray(payload.event)
          ? (payload.event as Record<string, unknown>)
          : null;

      if (event === null || event.type !== "message") {
        await store.recordSlackEventHandled(eventId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      // Ignore subtypes (edits, deletes, bot_message, etc.) and bot-authored messages.
      if (
        (event.subtype !== undefined && event.subtype !== null && event.subtype !== "") ||
        (event.bot_id !== undefined && event.bot_id !== null && event.bot_id !== "")
      ) {
        await store.recordSlackEventHandled(eventId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      const channel = typeof event.channel === "string" ? event.channel : "";
      const ts = typeof event.ts === "string" ? event.ts : "";
      const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : "";

      // Must be a reply in a thread, not a top-level message.
      if (channel === "" || ts === "" || threadTs === "" || threadTs === ts) {
        await store.recordSlackEventHandled(eventId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      if (allowedUsers !== null) {
        const user = typeof event.user === "string" ? event.user : "";
        if (!allowedUsers.has(user)) {
          await store.recordSlackEventHandled(eventId);
          sendJson(res, 200, { ok: true, status: "ignored" });
          return;
        }
      }

      const taskId = store.getTaskForThread(channel, threadTs);
      if (taskId === undefined) {
        await store.recordSlackEventHandled(eventId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      const rawText = typeof event.text === "string" ? event.text.trim() : "";
      if (rawText === "") {
        await store.recordSlackEventHandled(eventId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }
      const replyText = rawText.slice(0, MAX_RESULT_CHARS);

      // Step 1: claim the task as the human actor.
      let claimRes: Response;
      try {
        claimRes = await outboundFetch({
          url: `${loredeskBase}/api/v1/tasks/claim`,
          method: "POST",
          headers: loredeskAuthHeaders(config, true),
          body: JSON.stringify({ id: taskId }),
          allowPrivate: config.allowPrivate,
          requireHttps: false,
          label: "LOREDESK_URL",
          timeoutMs: slackEventTimeoutMs,
          maxRetries: 1,
          ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
        });
      } catch (error) {
        logger.error(`Failed claiming ${taskId} on Slack reply: ${safeErrorText(error)}`);
        sendJson(res, 500, { error: "upstream_error" });
        return;
      }

      if (!claimRes.ok) {
        const errBody = (await claimRes.json().catch(() => ({}))) as LoredeskErrorBody;
        const errCode = typeof errBody.error?.code === "string" ? errBody.error.code : undefined;
        const leaseOwner =
          typeof errBody.error?.details?.lease_owner === "string"
            ? errBody.error.details.lease_owner
            : undefined;

        const alreadyClaimedByUs =
          errCode === "LEASE_HELD" &&
          config.loredeskActor !== undefined &&
          leaseOwner === config.loredeskActor;

        if (!alreadyClaimedByUs) {
          if (
            claimRes.status === 404 ||
            errCode === "NOT_FOUND" ||
            errCode === "INVALID_TRANSITION" ||
            errCode === "NOT_ASSIGNED_TO_YOU"
          ) {
            logger.info(
              `Skipping Slack reply for ${taskId}: claim returned HTTP ${claimRes.status} (${errCode ?? "terminal"})`,
            );
            await store.recordSlackEventHandled(eventId, { channel, threadTs });
            sendJson(res, 200, { ok: true, status: "already_handled" });
            return;
          }

          logger.error(
            `Claim failed for ${taskId}: HTTP ${claimRes.status} (${errCode ?? "unknown"})`,
          );
          sendJson(res, 500, { error: "upstream_error" });
          return;
        }
      }

      // Step 2: complete the task with the Slack reply text as `result`.
      let updateRes: Response;
      try {
        updateRes = await outboundFetch({
          url: `${loredeskBase}/api/v1/tasks/${encodeConceptPath(taskId)}`,
          method: "PATCH",
          headers: loredeskAuthHeaders(config, true),
          body: JSON.stringify({ state: "done", result: replyText }),
          allowPrivate: config.allowPrivate,
          requireHttps: false,
          label: "LOREDESK_URL",
          timeoutMs: slackEventTimeoutMs,
          maxRetries: 1,
          ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
        });
      } catch (error) {
        logger.error(`Failed completing ${taskId} on Slack reply: ${safeErrorText(error)}`);
        sendJson(res, 500, { error: "upstream_error" });
        return;
      }

      if (!updateRes.ok) {
        const errBody = (await updateRes.json().catch(() => ({}))) as LoredeskErrorBody;
        const errCode = typeof errBody.error?.code === "string" ? errBody.error.code : undefined;

        if (
          updateRes.status === 404 ||
          errCode === "NOT_FOUND" ||
          errCode === "INVALID_TRANSITION"
        ) {
          logger.info(
            `Skipping Slack reply for ${taskId}: update returned HTTP ${updateRes.status} (${errCode ?? "terminal"})`,
          );
          await store.recordSlackEventHandled(eventId, { channel, threadTs });
          sendJson(res, 200, { ok: true, status: "already_handled" });
          return;
        }

        logger.error(
          `Task update failed for ${taskId}: HTTP ${updateRes.status} (${errCode ?? "unknown"})`,
        );
        sendJson(res, 500, { error: "upstream_error" });
        return;
      }

      await store.recordSlackEventHandled(eventId, { channel, threadTs });
      logger.info(`Completed ${taskId} from Slack thread ${channel}:${threadTs}`);
      sendJson(res, 200, { ok: true, status: "completed", task_id: taskId });
    });
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      sendJson(res, 400, { error: "invalid_url" });
      return;
    }

    try {
      if (pathname === "/healthz") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/loredesk/webhook") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
          return;
        }
        await handleLoredeskWebhook(req, res);
        return;
      }

      if (pathname === "/slack/events") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
          return;
        }
        await handleSlackEvents(req, res);
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      logger.error(`Unhandled request error: ${safeErrorText(error)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * In token mode without LOREDESK_ACTOR, asks the desk which actor the token belongs to
 * (GET /api/v1/orient) so only tasks assigned to that human are posted and replies are written
 * as that human. An explicit LOREDESK_ACTOR must match the token's actor.
 */
export async function resolveTokenActor(
  config: ReceiverConfig,
  deps: ReceiverDeps = {},
): Promise<ReceiverConfig> {
  if (config.loredeskToken === undefined) return config;
  const base = validateOutboundUrlSyntax(config.loredeskUrl, {
    allowPrivate: config.allowPrivate,
    requireHttps: false,
    label: "LOREDESK_URL",
  })
    .toString()
    .replace(/\/+$/, "");
  const res = await outboundFetch({
    url: `${base}/api/v1/orient`,
    method: "GET",
    headers: loredeskAuthHeaders(config, false),
    allowPrivate: config.allowPrivate,
    requireHttps: false,
    label: "LOREDESK_URL",
    timeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    maxRetries: 2,
    ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
  });
  if (!res.ok) {
    throw new Error(
      `Could not resolve the LOREDESK_TOKEN actor via GET /api/v1/orient (HTTP ${res.status}); check LOREDESK_URL and LOREDESK_TOKEN`,
    );
  }
  const body = (await res.json().catch(() => null)) as { actor?: unknown } | null;
  const actor = typeof body?.actor === "string" ? body.actor : undefined;
  if (actor === undefined || !actor.startsWith("human:")) {
    throw new Error(
      "LOREDESK_TOKEN must belong to a human:* actor so Slack replies are recorded as that human",
    );
  }
  if (config.loredeskActor !== undefined && config.loredeskActor !== actor) {
    throw new Error(`LOREDESK_ACTOR does not match the actor of LOREDESK_TOKEN (${actor})`);
  }
  return { ...config, loredeskActor: actor };
}

export async function startReceiver(
  config: ReceiverConfig,
  deps: ReceiverDeps = {},
): Promise<RunningReceiver> {
  const resolved = await resolveTokenActor(config, deps);
  const handler = createReceiverHandler(resolved, deps);
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });

  const addr = server.address() as AddressInfo;
  const boundHost = addr.address;
  const boundPort = addr.port;
  const url = `http://${formatHostForUrl(boundHost)}:${boundPort}`;

  let closed = false;
  return {
    url,
    host: boundHost,
    port: boundPort,
    server,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry || typeof import.meta.filename !== "string") return false;
  return pathToFileURL(resolve(entry)).href === pathToFileURL(import.meta.filename).href;
}

if (isMainModule()) {
  try {
    const config = loadConfigFromEnv();
    const logger = defaultLogger();
    const running = await startReceiver(config, { logger });
    logger.info(`Listening on ${running.url}`);
    const shutdown = () => {
      logger.info("Shutting down...");
      void running.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.error(
      `[slack-receiver] Startup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
