// Example GitHub webhook receiver for Loredesk (Node >= 22.16, zero dependencies).
// Run directly with:
//   node --experimental-strip-types examples/github-webhook/receiver.ts
//
// Receives signed GitHub webhooks (`POST /github/webhook`), verifies `X-Hub-Signature-256`
// over the exact raw request bytes, deduplicates deliveries by `X-GitHub-Delivery` in an
// atomic local JSON state file, and syncs GitHub activity into a Loredesk desk over REST:
//   - `ping` -> 200 `{ ok: true, status: "pong" }` (no desk write)
//   - `issues` (`opened`, `reopened`, `edited`, `closed`) -> upserts concept
//     `github/<owner>/<repo>/issues/<number>` (type `github-issue`)
//   - `pull_request` (`opened`, `reopened`, `edited`, `synchronize`, `closed`) -> upserts
//     concept `github/<owner>/<repo>/pulls/<number>` (type `github-pull-request`), and when
//     closed with `merged: true`, finds linked Loredesk tasks (mentioned as `tasks/t-xxxxxx`
//     or referencing the PR URL in `task.refs`), claims each open task, and marks it `done`
//     with the PR URL and merge commit SHA as `result`
//   - `push` (default branch, or branches in `GITHUB_PUSH_BRANCHES`) -> upserts concept
//     `github/<owner>/<repo>/pushes/<after sha first 12>` (type `github-push`)

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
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
const DEFAULT_LOREDESK_ACTOR = "agent:github";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4751;
const DEFAULT_STATE_PATH = "./.loredesk-github-webhook.json";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const ABSOLUTE_MAX_BODY_BYTES = 25 * 1024 * 1024; // GitHub webhook payload cap
const MIN_HARD_DRAIN_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_OUTBOUND_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STATE_ENTRIES = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_AFTER_MS = 1_500;
const MAX_UPSERT_CONFLICT_RETRIES = 2;

const MAX_CONCEPT_SEGMENT_CHARS = 60;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_EXCERPT_CHARS = 8_000;
const MAX_COMMITS_LISTED = 20;
const MAX_COMMIT_SUBJECT_CHARS = 200;
const MAX_LABELS = 25;
const MAX_LABEL_CHARS = 64;
const MAX_LINKED_TASKS = 20;
const MAX_REF_SCAN_TASKS = 50;

const UNSIGNED_INT_RE = /^(?:0|[1-9]\d*)$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const ACTOR_ID_RE = /^(?:agent|human):([a-z0-9][a-z0-9-_]*)$/;
const REPO_ENTRY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_EVENT_RE = /^[a-z][a-z0-9_]{0,63}$/;
const GITHUB_DELIVERY_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const SHA_HEX_RE = /^[0-9a-fA-F]{12,64}$/;
const ZERO_SHA = "0000000000000000000000000000000000000000";
const TASK_ID_MENTION_RE = /\btasks\/t-[0-9a-z]{6}\b/gi;
const TASK_ID_EXACT_RE = /^tasks\/t-[0-9a-z]{6}$/i;
const RESERVED_CONCEPT_SEGMENTS = new Set(["index", "log"]);

export interface ReceiverConfig {
  loredeskUrl: string;
  loredeskToken?: string;
  loredeskActor?: string;
  githubWebhookSecret: string;
  allowedRepos?: readonly string[];
  pushBranches?: readonly string[];
  taskAssignee?: string;
  createIssueTasks?: boolean;
  host: string;
  port: number;
  statePath: string;
  allowPrivate: boolean;
  maxBodyBytes?: number;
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
  processedDeliveries: string[];
  issueTasks: Record<string, string>;
}

type LoredeskTaskState = "open" | "claimed" | "blocked" | "done" | "cancelled";

interface LoredeskTaskRef {
  type?: unknown;
  url?: unknown;
  name?: unknown;
}

interface LoredeskTaskFields {
  state?: unknown;
  assignee?: unknown;
  lease_owner?: unknown;
  refs?: unknown;
}

interface LoredeskConceptResponse {
  id?: unknown;
  version?: unknown;
  title?: unknown;
  body?: unknown;
  tags?: unknown;
  backlinks?: unknown;
  task?: LoredeskTaskFields;
}

interface LoredeskTaskListItem {
  id?: unknown;
  state?: unknown;
  assignee?: unknown;
  lease_owner?: unknown;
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

interface ConceptWritePayload {
  type: string;
  title: string;
  description: string;
  body: string;
  resource?: string;
  tags?: string[];
  extra?: Record<string, unknown>;
  log?: string;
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
    info: (msg) => console.log(`[github-webhook] ${msg}`),
    warn: (msg) => console.warn(`[github-webhook] ${msg}`),
    error: (msg) => console.error(`[github-webhook] ${msg}`),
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
    throw new Error("Invalid GITHUB_WEBHOOK_PORT: must be an integer between 0 and 65535");
  }
  const port = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid GITHUB_WEBHOOK_PORT: must be an integer between 0 and 65535");
  }
  return port;
}

function parseMaxBodyBytes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_BODY_BYTES;
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) {
    throw new Error(
      `Invalid GITHUB_WEBHOOK_MAX_BODY_BYTES: must be an integer between 1 and ${ABSOLUTE_MAX_BODY_BYTES}`,
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > ABSOLUTE_MAX_BODY_BYTES) {
    throw new Error(
      `Invalid GITHUB_WEBHOOK_MAX_BODY_BYTES: must be an integer between 1 and ${ABSOLUTE_MAX_BODY_BYTES}`,
    );
  }
  return value;
}

function isValidActorId(actor: string): boolean {
  const match = ACTOR_ID_RE.exec(actor);
  if (!match?.[1]) return false;
  return match[1].length <= 100;
}

function parseAllowedRepos(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) {
    throw new Error(
      "Invalid GITHUB_ALLOWED_REPOS: set but contains no repositories; unset it or provide a comma-separated list of owner/repo entries",
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!REPO_ENTRY_RE.test(entry)) {
      throw new Error("Invalid GITHUB_ALLOWED_REPOS: every entry must have the form owner/repo");
    }
    const [owner, repo] = entry.split("/");
    if (
      owner === undefined ||
      repo === undefined ||
      owner === "." ||
      owner === ".." ||
      repo === "." ||
      repo === ".."
    ) {
      throw new Error("Invalid GITHUB_ALLOWED_REPOS: every entry must have the form owner/repo");
    }
    const lower = entry.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(lower);
    }
  }
  return normalized;
}

function parsePushBranches(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) {
    throw new Error(
      "Invalid GITHUB_PUSH_BRANCHES: set but contains no branch names; unset it or provide a comma-separated list",
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (
      entry.length > 255 ||
      /[\s\p{Cc}]/u.test(entry) ||
      entry.includes("..") ||
      entry.startsWith("/") ||
      entry.endsWith("/")
    ) {
      throw new Error("Invalid GITHUB_PUSH_BRANCHES: contains an invalid branch name");
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      normalized.push(entry);
    }
  }
  return normalized;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ReceiverConfig {
  const githubWebhookSecret = nonEmpty(env.GITHUB_WEBHOOK_SECRET);
  if (githubWebhookSecret === undefined) {
    throw new Error("Missing required environment variable(s): GITHUB_WEBHOOK_SECRET");
  }

  const loredeskUrl = nonEmpty(env.LOREDESK_URL) ?? DEFAULT_LOREDESK_URL;
  const loredeskToken = nonEmpty(env.LOREDESK_TOKEN);

  const rawActor = env.LOREDESK_ACTOR;
  const explicitActor = nonEmpty(rawActor);
  if (rawActor !== undefined && rawActor !== "" && explicitActor === undefined) {
    throw new Error(
      "Invalid LOREDESK_ACTOR: set but blank; unset it or provide an actor id (agent:<slug> or human:<slug>)",
    );
  }
  if (explicitActor !== undefined && !isValidActorId(explicitActor)) {
    throw new Error("Invalid LOREDESK_ACTOR: must match agent:<slug> or human:<slug>");
  }
  const loredeskActor =
    explicitActor ?? (loredeskToken === undefined ? DEFAULT_LOREDESK_ACTOR : undefined);

  const rawTaskAssignee = env.GITHUB_TASK_ASSIGNEE;
  const taskAssignee = nonEmpty(rawTaskAssignee);
  if (rawTaskAssignee !== undefined && rawTaskAssignee !== "" && taskAssignee === undefined) {
    throw new Error(
      "Invalid GITHUB_TASK_ASSIGNEE: set but blank; unset it or provide an actor id (agent:<slug> or human:<slug>)",
    );
  }
  if (taskAssignee !== undefined && !isValidActorId(taskAssignee)) {
    throw new Error("Invalid GITHUB_TASK_ASSIGNEE: must match agent:<slug> or human:<slug>");
  }

  const allowedRepos = parseAllowedRepos(env.GITHUB_ALLOWED_REPOS);
  const pushBranches = parsePushBranches(env.GITHUB_PUSH_BRANCHES);
  const allowPrivate = parseBoolEnv(env.GITHUB_WEBHOOK_ALLOW_PRIVATE);
  const maxBodyBytes = parseMaxBodyBytes(env.GITHUB_WEBHOOK_MAX_BODY_BYTES);
  const createIssueTasks = parseBoolEnv(env.GITHUB_CREATE_ISSUE_TASKS);

  // Fail fast at startup if LOREDESK_URL violates syntax or SSRF rules.
  validateOutboundUrlSyntax(loredeskUrl, {
    allowPrivate,
    requireHttps: false,
    label: "LOREDESK_URL",
  });

  const config: ReceiverConfig = {
    loredeskUrl,
    githubWebhookSecret,
    host: nonEmpty(env.GITHUB_WEBHOOK_HOST) ?? DEFAULT_HOST,
    port: parsePort(env.GITHUB_WEBHOOK_PORT),
    statePath: nonEmpty(env.GITHUB_WEBHOOK_STATE) ?? DEFAULT_STATE_PATH,
    allowPrivate,
    maxBodyBytes,
    createIssueTasks,
  };

  if (loredeskToken !== undefined) config.loredeskToken = loredeskToken;
  if (loredeskActor !== undefined) config.loredeskActor = loredeskActor;
  if (allowedRepos !== undefined) config.allowedRepos = allowedRepos;
  if (pushBranches !== undefined) config.pushBranches = pushBranches;
  if (taskAssignee !== undefined) config.taskAssignee = taskAssignee;

  return config;
}

// --- Secret redaction ---

function collectSecrets(config: ReceiverConfig): string[] {
  const values = [config.githubWebhookSecret, config.loredeskToken];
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
      `${options.label} must use https (set GITHUB_WEBHOOK_ALLOW_PRIVATE=1 to permit http for local testing)`,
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
      `${options.label} targeting localhost is blocked (set GITHUB_WEBHOOK_ALLOW_PRIVATE=1 to permit local targets)`,
    );
  }

  if (isIP(bareHost) !== 0 && isBlockedIp(bareHost, options.allowPrivate)) {
    const kind = classifyIpAddress(bareHost) ?? "disallowed";
    throw new NonRetryableHttpError(
      `${options.label} targeting ${kind} IP address is blocked (set GITHUB_WEBHOOK_ALLOW_PRIVATE=1 for loopback/private targets)`,
    );
  }

  return parsed;
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: OutboundUrlCheckOptions,
): Promise<URL> {
  const { parsed } = await resolveVettedAddresses(rawUrl, options);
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
        `${options.label} targeting ${kind} IP address is blocked (set GITHUB_WEBHOOK_ALLOW_PRIVATE=1 for loopback/private targets)`,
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

interface OutboundFetchOptions {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH";
  headers: Record<string, string>;
  body?: string;
  allowPrivate: boolean;
  requireHttps: boolean;
  label: string;
  timeoutMs: number;
  maxRetries: number;
  lookup?: DnsLookupFn;
}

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
          const noBody = status === 204 || status === 205 || status === 304;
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

// --- Signature verification ---

/**
 * Verifies GitHub's `X-Hub-Signature-256` header (`sha256=<hex>`) over the exact raw
 * request body bytes using `crypto.timingSafeEqual`. Never accepts SHA-1 `X-Hub-Signature`.
 */
export function verifyGitHubSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const actualBuf = Buffer.from(signatureHeader, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

// --- Concept ID normalization & text sanitization ---

/**
 * Normalizes an arbitrary GitHub identifier (owner or repository name) into a valid
 * Loredesk concept ID segment (`^[a-z0-9][a-z0-9-_]*$`, not `index`/`log`, bounded length).
 */
export function normalizeConceptSegment(raw: string, fallback: string): string {
  const lower = raw.toLowerCase();
  const replaced = lower
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[-_]+/, "")
    .replace(/-+$/, "");
  let segment = replaced === "" ? fallback : replaced;

  if (RESERVED_CONCEPT_SEGMENTS.has(segment)) {
    segment = `gh-${segment}`;
  }

  if (segment.length > MAX_CONCEPT_SEGMENT_CHARS) {
    const hash = createHash("sha256").update(lower, "utf8").digest("hex").slice(0, 8);
    const prefix = segment.slice(0, MAX_CONCEPT_SEGMENT_CHARS - hash.length - 1).replace(/-+$/, "");
    segment = `${prefix === "" ? fallback : prefix}-${hash}`;
  }

  return segment;
}

export function buildGitHubConceptId(
  owner: string,
  repo: string,
  kind: "issues" | "pulls" | "pushes",
  identifier: string,
): string {
  const safeOwner = normalizeConceptSegment(owner, "owner");
  const safeRepo = normalizeConceptSegment(repo, "repo");
  const safeId = normalizeConceptSegment(identifier, "item");
  return `github/${safeOwner}/${safeRepo}/${kind}/${safeId}`;
}

function sanitizeInlineText(raw: string, maxChars: number): string {
  // Collapse control chars and whitespace to single spaces; neutralize raw HTML tags.
  const cleaned = raw
    .replace(/[\p{Cc}\r\n\t]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function sanitizeInlineCode(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/[\p{Cc}\r\n\t]+/gu, " ")
    .replace(/`/g, "'")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function sanitizeMultilineBody(raw: string, maxChars: number): string {
  // Strip control chars other than \n and \t, normalize CRLF, and escape raw HTML angle brackets.
  const normalized = raw
    .replace(/\r\n?/g, "\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of untrusted control characters
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim()
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function validateHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeUrlForCompare(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

function formatMarkdownLink(label: string, url: string | undefined): string {
  if (url === undefined) return label;
  const safeHref = url.replace(/\)/g, "%29");
  return `[${label}](${safeHref})`;
}

export function extractMentionedTaskIds(...texts: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const results: string[] = [];
  for (const text of texts) {
    if (typeof text !== "string" || text === "") continue;
    for (const match of text.matchAll(TASK_ID_MENTION_RE)) {
      const id = match[0].toLowerCase();
      if (!seen.has(id)) {
        seen.add(id);
        results.push(id);
        if (results.length >= MAX_LINKED_TASKS) return results;
      }
    }
  }
  return results;
}

// --- State persistence ---

function emptyState(): PersistedState {
  return {
    version: 1,
    processedDeliveries: [],
    issueTasks: {},
  };
}

function capArray<T>(items: T[], max: number): T[] {
  return items.length <= max ? items : items.slice(items.length - max);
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
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      logger.warn("State file is not a JSON object; starting with empty state");
      return emptyState();
    }
    const deliveries = Array.isArray(parsed.processedDeliveries)
      ? parsed.processedDeliveries.filter((v): v is string => typeof v === "string" && v !== "")
      : [];
    const issueTaskMap = new Map<string, string>();
    const rawIssueTasks = asObject(parsed.issueTasks);
    if (rawIssueTasks !== null) {
      for (const [key, value] of Object.entries(rawIssueTasks)) {
        const normalizedKey = key.trim().toLowerCase();
        if (normalizedKey !== "" && typeof value === "string" && TASK_ID_EXACT_RE.test(value)) {
          issueTaskMap.delete(normalizedKey);
          issueTaskMap.set(normalizedKey, value.toLowerCase());
        }
      }
    }
    return {
      version: 1,
      processedDeliveries: capArray(deliveries, MAX_STATE_ENTRIES),
      issueTasks: Object.fromEntries(capArray([...issueTaskMap.entries()], MAX_STATE_ENTRIES)),
    };
  } catch {
    logger.warn("State file is corrupt; starting with empty state");
    return emptyState();
  }
}

class DeliveryStateStore {
  readonly #path: string;
  #deliveries: string[];
  #deliverySet: Set<string>;
  #issueTasks: Map<string, string>;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(statePath: string, logger: ReceiverLogger) {
    this.#path = statePath;
    const loaded = loadStateSync(statePath, logger);
    this.#deliveries = loaded.processedDeliveries;
    this.#deliverySet = new Set(this.#deliveries);
    this.#issueTasks = new Map(Object.entries(loaded.issueTasks));
  }

  hasDelivery(deliveryId: string): boolean {
    return this.#deliverySet.has(deliveryId);
  }

  getIssueTask(issueKey: string): string | undefined {
    return this.#issueTasks.get(issueKey.toLowerCase());
  }

  async recordIssueTask(issueKey: string, taskId: string): Promise<void> {
    const key = issueKey.toLowerCase();
    const normalizedTaskId = taskId.toLowerCase();
    if (this.#issueTasks.get(key) === normalizedTaskId) {
      return;
    }
    this.#issueTasks.delete(key);
    this.#issueTasks.set(key, normalizedTaskId);
    while (this.#issueTasks.size > MAX_STATE_ENTRIES) {
      const oldest = this.#issueTasks.keys().next().value;
      if (oldest === undefined) break;
      this.#issueTasks.delete(oldest);
    }
    await this.#persist();
  }

  async recordDelivery(deliveryId: string): Promise<void> {
    if (!this.#deliverySet.has(deliveryId)) {
      this.#deliveries.push(deliveryId);
      if (this.#deliveries.length > MAX_STATE_ENTRIES) {
        this.#deliveries = capArray(this.#deliveries, MAX_STATE_ENTRIES);
        this.#deliverySet = new Set(this.#deliveries);
      } else {
        this.#deliverySet.add(deliveryId);
      }
    }
    await this.#persist();
  }

  #persist(): Promise<void> {
    const next = this.#writeChain.then(async () => {
      const state: PersistedState = {
        version: 1,
        processedDeliveries: [...this.#deliveries],
        issueTasks: Object.fromEntries(this.#issueTasks),
      };
      const snapshot = `${JSON.stringify(state, null, 2)}\n`;
      await mkdir(dirname(resolve(this.#path)), { recursive: true });
      const tmpPath = `${this.#path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmpPath, snapshot, { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, this.#path);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
    });
    // Keep the chain alive even if a single write fails.
    this.#writeChain = next.catch(() => {});
    return next;
  }
}

// --- Loredesk REST helpers ---

function encodeConceptPath(id: string): string {
  return id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function loredeskAuthHeaders(
  config: ReceiverConfig,
  withJsonBody: boolean,
  extra?: Record<string, string>,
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
  if (extra !== undefined) {
    Object.assign(headers, extra);
  }
  return headers;
}

// --- HTTP helpers ---

function getSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name];
  return typeof val === "string" ? val : undefined;
}

function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

async function readRawBodyBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const hardDrainLimit = Math.min(
    Math.max(MIN_HARD_DRAIN_LIMIT_BYTES, maxBytes * 2),
    ABSOLUTE_MAX_BODY_BYTES + 1024 * 1024,
  );
  const rawLength = getSingleHeader(req, "content-length");
  if (rawLength !== undefined && UNSIGNED_INT_RE.test(rawLength.trim())) {
    const declared = Number(rawLength.trim());
    if (declared > maxBytes) {
      if (declared <= hardDrainLimit) {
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
      if (total > hardDrainLimit) {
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

  return Buffer.concat(chunks, total);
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

// --- GitHub payload extraction helpers ---

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface RepoInfo {
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch?: string;
}

function extractRepository(payload: Record<string, unknown>): RepoInfo | null {
  const repoObj = asObject(payload.repository);
  if (repoObj === null) return null;

  let owner: string | undefined;
  let repo: string | undefined;

  const fullNameRaw = typeof repoObj.full_name === "string" ? repoObj.full_name.trim() : "";
  if (fullNameRaw.includes("/")) {
    const parts = fullNameRaw.split("/");
    if (parts.length === 2 && parts[0] && parts[1]) {
      owner = parts[0];
      repo = parts[1];
    }
  }

  if (owner === undefined) {
    const ownerObj = asObject(repoObj.owner);
    if (typeof ownerObj?.login === "string" && ownerObj.login.trim() !== "") {
      owner = ownerObj.login.trim();
    } else if (typeof ownerObj?.name === "string" && ownerObj.name.trim() !== "") {
      owner = ownerObj.name.trim();
    }
  }
  if (repo === undefined && typeof repoObj.name === "string" && repoObj.name.trim() !== "") {
    repo = repoObj.name.trim();
  }

  if (owner === undefined || repo === undefined) return null;

  const info: RepoInfo = {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
  };
  if (typeof repoObj.default_branch === "string" && repoObj.default_branch.trim() !== "") {
    info.defaultBranch = repoObj.default_branch.trim();
  }
  return info;
}

function extractLabels(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const item of rawLabels) {
    const obj = asObject(item);
    const name = typeof obj?.name === "string" ? sanitizeInlineCode(obj.name, MAX_LABEL_CHARS) : "";
    if (name !== "" && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      labels.push(name);
      if (labels.length >= MAX_LABELS) break;
    }
  }
  return labels;
}

function buildTags(baseTags: string[], labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of [...baseTags, ...labels]) {
    const cleaned = tag
      .toLowerCase()
      .replace(/[^a-z0-9:_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_LABEL_CHARS);
    if (cleaned !== "" && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

// --- Core receiver handler ---

export function createReceiverHandler(
  config: ReceiverConfig,
  deps: ReceiverDeps = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // Validate configured outbound base URL synchronously at startup.
  const loredeskBase = validateOutboundUrlSyntax(config.loredeskUrl, {
    allowPrivate: config.allowPrivate,
    requireHttps: false,
    label: "LOREDESK_URL",
  })
    .toString()
    .replace(/\/+$/, "");

  const logger = deps.logger ?? defaultLogger();
  const secrets = collectSecrets(config);
  const store = new DeliveryStateStore(config.statePath, logger);
  const allowedRepos =
    config.allowedRepos !== undefined && config.allowedRepos.length > 0
      ? new Set(config.allowedRepos.map((r) => r.toLowerCase()))
      : null;
  const pushBranches =
    config.pushBranches !== undefined && config.pushBranches.length > 0
      ? new Set(config.pushBranches)
      : null;
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  // Coalesce concurrent requests carrying the same X-GitHub-Delivery key.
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

  async function deskFetch(
    path: string,
    method: "GET" | "POST" | "PUT" | "PATCH",
    options?: { body?: unknown; headers?: Record<string, string>; maxRetries?: number },
  ): Promise<Response> {
    const hasBody = options?.body !== undefined;
    return outboundFetch({
      url: `${loredeskBase}${path}`,
      method,
      headers: loredeskAuthHeaders(config, hasBody, options?.headers),
      ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
      allowPrivate: config.allowPrivate,
      requireHttps: false,
      label: "LOREDESK_URL",
      timeoutMs: requestTimeoutMs,
      maxRetries: options?.maxRetries ?? 2,
      ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
    });
  }

  async function upsertConcept(conceptId: string, payload: ConceptWritePayload): Promise<number> {
    const encodedPath = `/api/v1/concepts/${encodeConceptPath(conceptId)}`;

    for (let attempt = 0; attempt <= MAX_UPSERT_CONFLICT_RETRIES; attempt++) {
      const getRes = await deskFetch(encodedPath, "GET");
      let currentVersion: number | undefined;

      if (getRes.status === 200) {
        const existing = (await getRes.json()) as LoredeskConceptResponse;
        if (typeof existing.version === "number" && Number.isSafeInteger(existing.version)) {
          currentVersion = existing.version;
        } else {
          throw new Error(`Loredesk GET ${conceptId} did not return a valid version`);
        }
      } else if (getRes.status !== 404) {
        throw new Error(`Loredesk GET ${conceptId} returned HTTP ${getRes.status}`);
      }

      const extraHeaders =
        currentVersion !== undefined ? { "If-Match": `"${currentVersion}"` } : undefined;

      const putRes = await deskFetch(encodedPath, "PUT", {
        body: payload,
        ...(extraHeaders !== undefined ? { headers: extraHeaders } : {}),
        maxRetries: 1,
      });

      if (putRes.status === 409 && attempt < MAX_UPSERT_CONFLICT_RETRIES) {
        continue;
      }

      if (!putRes.ok) {
        throw new Error(`Loredesk PUT ${conceptId} returned HTTP ${putRes.status}`);
      }

      const written = (await putRes.json()) as { version?: unknown };
      return typeof written.version === "number" ? written.version : (currentVersion ?? 0) + 1;
    }

    throw new Error(`Loredesk PUT ${conceptId} failed after version conflict retries`);
  }

  function taskHasUrlRef(concept: LoredeskConceptResponse, normalizedTarget: string): boolean {
    const refs = Array.isArray(concept.task?.refs) ? (concept.task.refs as LoredeskTaskRef[]) : [];
    return refs.some(
      (ref) => typeof ref.url === "string" && normalizeUrlForCompare(ref.url) === normalizedTarget,
    );
  }

  async function collectTaskCandidatesByStates(
    states: readonly LoredeskTaskState[],
    maxCandidates: number,
    excludeIds: ReadonlySet<string>,
  ): Promise<string[]> {
    if (maxCandidates <= 0 || states.length === 0) return [];
    const listLimit = Math.min(maxCandidates + excludeIds.size, 500);
    const perStateQueues: string[][] = [];

    for (const state of states) {
      const listRes = await deskFetch(`/api/v1/tasks?state=${state}&limit=${listLimit}`, "GET");
      if (!listRes.ok) {
        throw new Error(
          `Loredesk GET /api/v1/tasks?state=${state} returned HTTP ${listRes.status}`,
        );
      }
      const listJson = (await listRes.json()) as { tasks?: unknown };
      const tasks = Array.isArray(listJson.tasks) ? (listJson.tasks as LoredeskTaskListItem[]) : [];
      const ids: string[] = [];
      for (const task of tasks) {
        if (typeof task.id === "string" && !excludeIds.has(task.id)) {
          ids.push(task.id);
        }
      }
      perStateQueues.push(ids);
    }

    // Round-robin across states so a large backlog in one state cannot starve tasks in others.
    const candidateIds: string[] = [];
    const seen = new Set<string>(excludeIds);
    const indices = new Array<number>(perStateQueues.length).fill(0);

    while (candidateIds.length < maxCandidates) {
      let progressed = false;
      for (let i = 0; i < perStateQueues.length && candidateIds.length < maxCandidates; i++) {
        const queue = perStateQueues[i];
        let idx = indices[i] ?? 0;
        while (queue !== undefined && idx < queue.length) {
          const id = queue[idx++];
          if (id !== undefined && !seen.has(id)) {
            seen.add(id);
            candidateIds.push(id);
            progressed = true;
            break;
          }
        }
        indices[i] = idx;
      }
      if (!progressed) break;
    }

    return candidateIds;
  }

  async function findTasksByPrUrlRef(
    prHtmlUrl: string,
    alreadyKnownIds: ReadonlySet<string>,
  ): Promise<string[]> {
    if (alreadyKnownIds.size >= MAX_LINKED_TASKS) return [];
    const normalizedTarget = normalizeUrlForCompare(prHtmlUrl);
    const candidateIds = await collectTaskCandidatesByStates(
      ["open", "claimed"],
      MAX_REF_SCAN_TASKS,
      alreadyKnownIds,
    );

    const matched: string[] = [];
    for (const taskId of candidateIds) {
      const conceptRes = await deskFetch(`/api/v1/concepts/${encodeConceptPath(taskId)}`, "GET");
      if (conceptRes.status === 404) continue;
      if (!conceptRes.ok) {
        throw new Error(`Loredesk GET ${taskId} returned HTTP ${conceptRes.status}`);
      }
      const concept = (await conceptRes.json()) as LoredeskConceptResponse;
      if (taskHasUrlRef(concept, normalizedTarget)) {
        matched.push(taskId);
        if (alreadyKnownIds.size + matched.length >= MAX_LINKED_TASKS) break;
      }
    }
    return matched;
  }

  async function findExistingIssueTask(
    conceptId: string,
    issueHtmlUrl: string | undefined,
  ): Promise<string | undefined> {
    const normalizedTarget =
      issueHtmlUrl !== undefined ? normalizeUrlForCompare(issueHtmlUrl) : undefined;
    const checkedIds = new Set<string>();

    // 1. O(1) backlink check on the issue concept (finds receiver-created tasks in any state
    //    without being affected by queue size).
    const conceptRes = await deskFetch(
      `/api/v1/concepts/${encodeConceptPath(conceptId)}?with_backlinks=true`,
      "GET",
    );
    if (conceptRes.ok) {
      const concept = (await conceptRes.json()) as LoredeskConceptResponse;
      const backlinks = Array.isArray(concept.backlinks)
        ? concept.backlinks.filter(
            (id): id is string => typeof id === "string" && TASK_ID_EXACT_RE.test(id),
          )
        : [];
      for (const taskId of backlinks) {
        if (checkedIds.size >= MAX_REF_SCAN_TASKS) break;
        checkedIds.add(taskId);
        const taskRes = await deskFetch(`/api/v1/concepts/${encodeConceptPath(taskId)}`, "GET");
        if (taskRes.status === 404) continue;
        if (!taskRes.ok) {
          throw new Error(`Loredesk GET ${taskId} returned HTTP ${taskRes.status}`);
        }
        const taskConcept = (await taskRes.json()) as LoredeskConceptResponse;
        if (taskConcept.task === undefined) continue;
        if (normalizedTarget !== undefined) {
          if (taskHasUrlRef(taskConcept, normalizedTarget)) return taskId;
        } else {
          const tags = Array.isArray(taskConcept.tags) ? taskConcept.tags : [];
          if (tags.includes("github-issue")) return taskId;
        }
      }
    } else if (conceptRes.status !== 404) {
      throw new Error(`Loredesk GET ${conceptId} returned HTTP ${conceptRes.status}`);
    }

    if (normalizedTarget === undefined) return undefined;

    // 2. Bounded scan across all task states for any task referencing the issue URL in task.refs
    //    (covers tasks without a concept backlink, including already-finished tasks).
    const remainingBudget = MAX_REF_SCAN_TASKS - checkedIds.size;
    if (remainingBudget <= 0) return undefined;
    const candidateIds = await collectTaskCandidatesByStates(
      ["open", "claimed", "blocked", "done", "cancelled"],
      remainingBudget,
      checkedIds,
    );
    for (const taskId of candidateIds) {
      const taskRes = await deskFetch(`/api/v1/concepts/${encodeConceptPath(taskId)}`, "GET");
      if (taskRes.status === 404) continue;
      if (!taskRes.ok) {
        throw new Error(`Loredesk GET ${taskId} returned HTTP ${taskRes.status}`);
      }
      const taskConcept = (await taskRes.json()) as LoredeskConceptResponse;
      if (taskHasUrlRef(taskConcept, normalizedTarget)) {
        return taskId;
      }
    }

    return undefined;
  }

  async function completeLinkedTask(
    taskId: string,
    resultText: string,
  ): Promise<"completed" | "skipped"> {
    const getRes = await deskFetch(`/api/v1/concepts/${encodeConceptPath(taskId)}`, "GET");
    if (getRes.status === 404) {
      logger.info(`Skipping linked task ${taskId}: not found`);
      return "skipped";
    }
    if (!getRes.ok) {
      throw new Error(`Loredesk GET ${taskId} returned HTTP ${getRes.status}`);
    }

    const concept = (await getRes.json()) as LoredeskConceptResponse;
    const taskState = typeof concept.task?.state === "string" ? concept.task.state : undefined;
    const leaseOwner =
      typeof concept.task?.lease_owner === "string" ? concept.task.lease_owner : undefined;

    if (taskState === undefined || taskState === "done" || taskState === "cancelled") {
      logger.info(`Skipping linked task ${taskId}: already ${taskState ?? "not a task"}`);
      return "skipped";
    }
    if (taskState === "blocked") {
      logger.info(`Skipping linked task ${taskId}: currently blocked`);
      return "skipped";
    }

    const needsClaim = taskState === "open";
    if (
      taskState === "claimed" &&
      leaseOwner !== undefined &&
      config.loredeskActor !== undefined &&
      leaseOwner !== config.loredeskActor
    ) {
      logger.info(`Skipping linked task ${taskId}: claimed by another actor (${leaseOwner})`);
      return "skipped";
    }

    if (needsClaim) {
      const claimRes = await deskFetch("/api/v1/tasks/claim", "POST", {
        body: { id: taskId },
        maxRetries: 1,
      });

      if (!claimRes.ok) {
        const errBody = (await claimRes.json().catch(() => ({}))) as LoredeskErrorBody;
        const errCode = typeof errBody.error?.code === "string" ? errBody.error.code : undefined;
        const errLeaseOwner =
          typeof errBody.error?.details?.lease_owner === "string"
            ? errBody.error.details.lease_owner
            : undefined;

        const alreadyClaimedByUs =
          errCode === "LEASE_HELD" &&
          config.loredeskActor !== undefined &&
          errLeaseOwner === config.loredeskActor;

        if (!alreadyClaimedByUs) {
          if (
            claimRes.status === 404 ||
            errCode === "NOT_FOUND" ||
            errCode === "LEASE_HELD" ||
            errCode === "INVALID_TRANSITION" ||
            errCode === "NOT_ASSIGNED_TO_YOU" ||
            errCode === "NOT_READY"
          ) {
            logger.info(
              `Skipping linked task ${taskId}: claim returned HTTP ${claimRes.status} (${errCode ?? "skipped"})`,
            );
            return "skipped";
          }
          throw new Error(
            `Loredesk POST /api/v1/tasks/claim for ${taskId} returned HTTP ${claimRes.status} (${errCode ?? "unknown"})`,
          );
        }
      }
    }

    const patchRes = await deskFetch(`/api/v1/tasks/${encodeConceptPath(taskId)}`, "PATCH", {
      body: { state: "done", result: resultText },
      maxRetries: 1,
    });

    if (!patchRes.ok) {
      const errBody = (await patchRes.json().catch(() => ({}))) as LoredeskErrorBody;
      const errCode = typeof errBody.error?.code === "string" ? errBody.error.code : undefined;
      if (
        patchRes.status === 404 ||
        errCode === "NOT_FOUND" ||
        errCode === "LEASE_HELD" ||
        errCode === "INVALID_TRANSITION" ||
        errCode === "NOT_ASSIGNED_TO_YOU"
      ) {
        logger.info(
          `Skipping linked task ${taskId}: update returned HTTP ${patchRes.status} (${errCode ?? "skipped"})`,
        );
        return "skipped";
      }
      throw new Error(
        `Loredesk PATCH /api/v1/tasks/${taskId} returned HTTP ${patchRes.status} (${errCode ?? "unknown"})`,
      );
    }

    logger.info(`Completed linked task ${taskId}`);
    return "completed";
  }

  async function handleIssuesEvent(
    payload: Record<string, unknown>,
    repoInfo: RepoInfo,
  ): Promise<
    | { kind: "ignored" }
    | { kind: "invalid" }
    | { kind: "processed"; conceptId: string; version: number; action: string; taskId?: string }
  > {
    const action = typeof payload.action === "string" ? payload.action : "";
    if (
      action !== "opened" &&
      action !== "reopened" &&
      action !== "edited" &&
      action !== "closed"
    ) {
      return { kind: "ignored" };
    }

    const issue = asObject(payload.issue);
    if (issue === null) return { kind: "invalid" };
    const number =
      typeof issue.number === "number" && Number.isSafeInteger(issue.number) && issue.number > 0
        ? issue.number
        : null;
    if (number === null) return { kind: "invalid" };

    const rawTitle = typeof issue.title === "string" ? issue.title : `Issue #${number}`;
    const safeTitle = sanitizeInlineText(rawTitle, MAX_TITLE_CHARS) || `Issue #${number}`;
    const stateRaw =
      action === "closed"
        ? "closed"
        : typeof issue.state === "string" && issue.state.trim() !== ""
          ? issue.state.trim().toLowerCase()
          : "open";
    const state = sanitizeInlineCode(stateRaw, 32) || "open";
    const htmlUrl = validateHttpUrl(issue.html_url);
    const userObj = asObject(issue.user);
    const author =
      typeof userObj?.login === "string" && userObj.login.trim() !== ""
        ? sanitizeInlineCode(userObj.login, 64)
        : "unknown";
    const labels = extractLabels(issue.labels);
    const bodyText =
      typeof issue.body === "string"
        ? sanitizeMultilineBody(issue.body, MAX_BODY_EXCERPT_CHARS)
        : "";

    const conceptId = buildGitHubConceptId(repoInfo.owner, repoInfo.repo, "issues", String(number));
    const lines = [
      `# ${safeTitle}`,
      "",
      `- **Repository:** \`${sanitizeInlineCode(repoInfo.fullName, 140)}\``,
      `- **Issue:** ${formatMarkdownLink(`#${number}`, htmlUrl)}`,
      `- **State:** \`${state}\``,
      `- **Author:** \`@${author}\``,
      ...(labels.length > 0 ? [`- **Labels:** ${labels.map((l) => `\`${l}\``).join(", ")}`] : []),
    ];
    if (bodyText !== "") {
      lines.push("", "## Description", "", bodyText);
    }

    const writePayload: ConceptWritePayload = {
      type: "github-issue",
      title: `#${number}: ${safeTitle}`.slice(0, MAX_TITLE_CHARS),
      description: `GitHub issue #${number} (${state}) in ${sanitizeInlineCode(repoInfo.fullName, 140)}`,
      body: lines.join("\n"),
      tags: buildTags(["github", "github-issue", `state:${state}`], labels),
      extra: {
        github_repo: repoInfo.fullName,
        github_number: number,
        github_state: state,
        github_author: author,
      },
      log: `GitHub issues.${action}: ${repoInfo.fullName}#${number}`,
    };
    if (htmlUrl !== undefined) {
      writePayload.resource = htmlUrl;
    }

    const version = await upsertConcept(conceptId, writePayload);

    let createdTaskId: string | undefined;
    if (action === "opened" && config.createIssueTasks === true) {
      const issueKey = `${repoInfo.fullName.toLowerCase()}#${number}`;
      createdTaskId = await withKeyLock(`github:issue-task:${issueKey}`, async () => {
        const mappedTaskId = store.getIssueTask(issueKey);
        if (mappedTaskId !== undefined) {
          logger.info(
            `Skipping issue task creation for ${issueKey}: already mapped to ${mappedTaskId}`,
          );
          return mappedTaskId;
        }

        const existingTaskId = await findExistingIssueTask(conceptId, htmlUrl);
        if (existingTaskId !== undefined) {
          await store.recordIssueTask(issueKey, existingTaskId);
          logger.info(
            `Skipping issue task creation for ${issueKey}: found existing task ${existingTaskId} on desk`,
          );
          return existingTaskId;
        }

        const taskBody = [
          `Triage GitHub issue ${formatMarkdownLink(`${repoInfo.fullName}#${number}`, htmlUrl)}.`,
          "",
          `See [${conceptId}](/${conceptId}).`,
        ].join("\n");
        const taskReqBody: Record<string, unknown> = {
          title: `GitHub #${number}: ${safeTitle}`.slice(0, MAX_TITLE_CHARS),
          body: taskBody,
          tags: ["github", "github-issue"],
          ...(htmlUrl !== undefined
            ? { refs: [{ type: "issue", url: htmlUrl, name: `#${number}` }] }
            : {}),
          ...(config.taskAssignee !== undefined ? { assignee: config.taskAssignee } : {}),
        };
        // Never blindly retry non-idempotent POST /api/v1/tasks inside outboundFetch;
        // on failure GitHub redelivers and the desk check above prevents duplicates.
        const taskRes = await deskFetch("/api/v1/tasks", "POST", {
          body: taskReqBody,
          maxRetries: 0,
        });
        if (!taskRes.ok) {
          throw new Error(`Loredesk POST /api/v1/tasks returned HTTP ${taskRes.status}`);
        }
        const taskJson = (await taskRes.json()) as { id?: unknown };
        if (typeof taskJson.id === "string" && taskJson.id !== "") {
          await store.recordIssueTask(issueKey, taskJson.id);
          return taskJson.id;
        }
        return undefined;
      });
    }

    return {
      kind: "processed",
      conceptId,
      version,
      action,
      ...(createdTaskId !== undefined ? { taskId: createdTaskId } : {}),
    };
  }

  async function handlePullRequestEvent(
    payload: Record<string, unknown>,
    repoInfo: RepoInfo,
  ): Promise<
    | { kind: "ignored" }
    | { kind: "invalid" }
    | {
        kind: "processed";
        conceptId: string;
        version: number;
        action: string;
        completedTasks: string[];
      }
  > {
    const action = typeof payload.action === "string" ? payload.action : "";
    if (
      action !== "opened" &&
      action !== "reopened" &&
      action !== "edited" &&
      action !== "synchronize" &&
      action !== "closed"
    ) {
      return { kind: "ignored" };
    }

    const pr = asObject(payload.pull_request);
    if (pr === null) return { kind: "invalid" };
    const number =
      typeof pr.number === "number" && Number.isSafeInteger(pr.number) && pr.number > 0
        ? pr.number
        : null;
    if (number === null) return { kind: "invalid" };

    const merged = pr.merged === true;
    const isMergedClose = action === "closed" && merged;
    const effectiveState = isMergedClose
      ? "merged"
      : action === "closed"
        ? "closed"
        : typeof pr.state === "string" && pr.state.trim() !== ""
          ? sanitizeInlineCode(pr.state.trim().toLowerCase(), 32) || "open"
          : "open";

    const rawTitle = typeof pr.title === "string" ? pr.title : `PR #${number}`;
    const rawBody = typeof pr.body === "string" ? pr.body : "";
    const safeTitle = sanitizeInlineText(rawTitle, MAX_TITLE_CHARS) || `PR #${number}`;
    const bodyText = sanitizeMultilineBody(rawBody, MAX_BODY_EXCERPT_CHARS);
    const htmlUrl = validateHttpUrl(pr.html_url);

    const userObj = asObject(pr.user);
    const author =
      typeof userObj?.login === "string" && userObj.login.trim() !== ""
        ? sanitizeInlineCode(userObj.login, 64)
        : "unknown";
    const headObj = asObject(pr.head);
    const baseObj = asObject(pr.base);
    const headRef =
      typeof headObj?.ref === "string" && headObj.ref.trim() !== ""
        ? sanitizeInlineCode(headObj.ref, 128)
        : undefined;
    const baseRef =
      typeof baseObj?.ref === "string" && baseObj.ref.trim() !== ""
        ? sanitizeInlineCode(baseObj.ref, 128)
        : undefined;
    const mergeSha =
      typeof pr.merge_commit_sha === "string" && SHA_HEX_RE.test(pr.merge_commit_sha.trim())
        ? pr.merge_commit_sha.trim().toLowerCase()
        : undefined;
    const mergedByObj = asObject(pr.merged_by);
    const mergedBy =
      typeof mergedByObj?.login === "string" && mergedByObj.login.trim() !== ""
        ? sanitizeInlineCode(mergedByObj.login, 64)
        : undefined;
    const labels = extractLabels(pr.labels);

    const mentionedTaskIds = extractMentionedTaskIds(rawTitle, rawBody);

    const conceptId = buildGitHubConceptId(repoInfo.owner, repoInfo.repo, "pulls", String(number));
    const lines = [
      `# ${safeTitle}`,
      "",
      `- **Repository:** \`${sanitizeInlineCode(repoInfo.fullName, 140)}\``,
      `- **Pull Request:** ${formatMarkdownLink(`#${number}`, htmlUrl)}`,
      `- **State:** \`${effectiveState}\``,
      `- **Author:** \`@${author}\``,
      ...(headRef !== undefined && baseRef !== undefined
        ? [`- **Branches:** \`${headRef}\` → \`${baseRef}\``]
        : []),
      ...(isMergedClose && mergeSha !== undefined ? [`- **Merge Commit:** \`${mergeSha}\``] : []),
      ...(isMergedClose && mergedBy !== undefined ? [`- **Merged By:** \`@${mergedBy}\``] : []),
      ...(labels.length > 0 ? [`- **Labels:** ${labels.map((l) => `\`${l}\``).join(", ")}`] : []),
      ...(mentionedTaskIds.length > 0
        ? [`- **Linked Tasks:** ${mentionedTaskIds.map((id) => `[${id}](/${id})`).join(", ")}`]
        : []),
    ];
    if (bodyText !== "") {
      lines.push("", "## Description", "", bodyText);
    }

    const extra: Record<string, unknown> = {
      github_repo: repoInfo.fullName,
      github_number: number,
      github_state: effectiveState,
      github_author: author,
    };
    if (mergeSha !== undefined) {
      extra.github_merge_sha = mergeSha;
    }

    const writePayload: ConceptWritePayload = {
      type: "github-pull-request",
      title: `PR #${number}: ${safeTitle}`.slice(0, MAX_TITLE_CHARS),
      description: `GitHub PR #${number} (${effectiveState}) in ${sanitizeInlineCode(repoInfo.fullName, 140)}`,
      body: lines.join("\n"),
      tags: buildTags(["github", "github-pr", `state:${effectiveState}`], labels),
      extra,
      log: `GitHub pull_request.${action} (${effectiveState}): ${repoInfo.fullName}#${number}`,
    };
    if (htmlUrl !== undefined) {
      writePayload.resource = htmlUrl;
    }

    const version = await upsertConcept(conceptId, writePayload);

    const completedTasks: string[] = [];
    if (isMergedClose) {
      const linkedTaskIds = [...mentionedTaskIds];
      const knownSet = new Set(linkedTaskIds);

      if (htmlUrl !== undefined && linkedTaskIds.length < MAX_LINKED_TASKS) {
        const refMatches = await findTasksByPrUrlRef(htmlUrl, knownSet);
        for (const id of refMatches) {
          if (!knownSet.has(id)) {
            knownSet.add(id);
            linkedTaskIds.push(id);
          }
        }
      }

      const prLabel = htmlUrl ?? `${repoInfo.fullName}#${number}`;
      const resultText =
        mergeSha !== undefined ? `Merged in ${prLabel} (${mergeSha})` : `Merged in ${prLabel}`;

      for (const taskId of linkedTaskIds) {
        const outcome = await completeLinkedTask(taskId, resultText);
        if (outcome === "completed") {
          completedTasks.push(taskId);
        }
      }
    }

    return {
      kind: "processed",
      conceptId,
      version,
      action,
      completedTasks,
    };
  }

  async function handlePushEvent(
    payload: Record<string, unknown>,
    repoInfo: RepoInfo,
  ): Promise<
    | { kind: "ignored" }
    | { kind: "invalid" }
    | { kind: "processed"; conceptId: string; version: number }
  > {
    if (payload.deleted === true) return { kind: "ignored" };

    const ref = typeof payload.ref === "string" ? payload.ref : "";
    if (!ref.startsWith("refs/heads/")) {
      return { kind: "ignored" };
    }

    const branch = ref.slice("refs/heads/".length);
    if (branch === "") return { kind: "ignored" };

    const afterRaw = typeof payload.after === "string" ? payload.after.trim() : "";
    if (afterRaw === ZERO_SHA || afterRaw === "") return { kind: "ignored" };
    if (!SHA_HEX_RE.test(afterRaw)) return { kind: "invalid" };

    if (pushBranches !== null) {
      if (!pushBranches.has(branch)) return { kind: "ignored" };
    } else if (repoInfo.defaultBranch === undefined || branch !== repoInfo.defaultBranch) {
      return { kind: "ignored" };
    }

    const afterSha = afterRaw.toLowerCase();
    const sha12 = afterSha.slice(0, 12);
    const compareUrl = validateHttpUrl(payload.compare);
    const pusherObj = asObject(payload.pusher);
    const senderObj = asObject(payload.sender);
    const pusherRaw =
      typeof pusherObj?.name === "string" && pusherObj.name.trim() !== ""
        ? pusherObj.name
        : typeof senderObj?.login === "string" && senderObj.login.trim() !== ""
          ? senderObj.login
          : "unknown";
    const pusher = sanitizeInlineCode(pusherRaw, 64) || "unknown";
    const safeBranch = sanitizeInlineCode(branch, 128);

    const rawCommits = Array.isArray(payload.commits) ? payload.commits : [];
    const commitCount = rawCommits.length;
    const commitLines: string[] = [];
    for (const entry of rawCommits.slice(0, MAX_COMMITS_LISTED)) {
      const commitObj = asObject(entry);
      if (commitObj === null) continue;
      const cid =
        typeof commitObj.id === "string" && SHA_HEX_RE.test(commitObj.id.trim())
          ? commitObj.id.trim().toLowerCase().slice(0, 7)
          : "unknown";
      const firstLine =
        typeof commitObj.message === "string" ? (commitObj.message.split(/\r?\n/, 1)[0] ?? "") : "";
      const subject = sanitizeInlineText(firstLine, MAX_COMMIT_SUBJECT_CHARS) || "(no message)";
      const commitAuthorObj = asObject(commitObj.author);
      const commitAuthor =
        typeof commitAuthorObj?.username === "string" && commitAuthorObj.username.trim() !== ""
          ? sanitizeInlineCode(commitAuthorObj.username, 64)
          : typeof commitAuthorObj?.name === "string" && commitAuthorObj.name.trim() !== ""
            ? sanitizeInlineCode(commitAuthorObj.name, 64)
            : undefined;
      commitLines.push(
        `- \`${cid}\` ${subject}${commitAuthor !== undefined ? ` (\`${commitAuthor}\`)` : ""}`,
      );
    }
    if (commitCount > MAX_COMMITS_LISTED) {
      commitLines.push(`- … and ${commitCount - MAX_COMMITS_LISTED} more commit(s)`);
    }

    const conceptId = buildGitHubConceptId(repoInfo.owner, repoInfo.repo, "pushes", sha12);
    const lines = [
      `# Push to \`${safeBranch}\` (\`${sha12}\`)`,
      "",
      `- **Repository:** \`${sanitizeInlineCode(repoInfo.fullName, 140)}\``,
      `- **Branch:** \`${safeBranch}\``,
      `- **Pusher:** \`${pusher}\``,
      `- **Head SHA:** \`${afterSha}\``,
      `- **Commits:** ${commitCount}`,
      ...(compareUrl !== undefined
        ? [`- **Compare:** ${formatMarkdownLink("View diff", compareUrl)}`]
        : []),
    ];
    if (commitLines.length > 0) {
      lines.push("", "## Commits", "", ...commitLines);
    }

    const writePayload: ConceptWritePayload = {
      type: "github-push",
      title: `Push to ${safeBranch} (${sha12})`.slice(0, MAX_TITLE_CHARS),
      description: `${commitCount} commit(s) pushed to ${sanitizeInlineCode(repoInfo.fullName, 140)}@${safeBranch}`,
      body: lines.join("\n"),
      tags: ["github", "github-push"],
      extra: {
        github_repo: repoInfo.fullName,
        github_branch: branch,
        github_after: afterSha,
        github_commit_count: commitCount,
      },
      log: `GitHub push ${repoInfo.fullName}@${branch} (${sha12})`,
    };
    if (compareUrl !== undefined) {
      writePayload.resource = compareUrl;
    }

    const version = await upsertConcept(conceptId, writePayload);
    return { kind: "processed", conceptId, version };
  }

  async function handleGitHubWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(getSingleHeader(req, "content-type"))) {
      sendJson(res, 415, { error: "unsupported_media_type" });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRawBodyBytes(req, maxBodyBytes);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });
        return;
      }
      sendJson(res, 400, { error: "invalid_body" });
      return;
    }

    // Verify X-Hub-Signature-256 over the exact raw bytes BEFORE inspecting headers or parsing JSON.
    const signature = getSingleHeader(req, "x-hub-signature-256");
    if (!verifyGitHubSignature(config.githubWebhookSecret, rawBody, signature)) {
      sendJson(res, 401, { error: "invalid_signature" });
      return;
    }

    const eventName = getSingleHeader(req, "x-github-event")?.trim();
    const deliveryId = getSingleHeader(req, "x-github-delivery")?.trim();

    if (eventName === undefined || !GITHUB_EVENT_RE.test(eventName)) {
      sendJson(res, 400, { error: "missing_or_invalid_event" });
      return;
    }
    if (deliveryId === undefined || !GITHUB_DELIVERY_RE.test(deliveryId)) {
      sendJson(res, 400, { error: "missing_or_invalid_delivery" });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      const value = JSON.parse(rawBody.toString("utf8")) as unknown;
      const obj = asObject(value);
      if (obj === null) {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      payload = obj;
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    await withKeyLock(`github:delivery:${deliveryId}`, async () => {
      if (store.hasDelivery(deliveryId)) {
        sendJson(res, 200, { ok: true, status: "duplicate" });
        return;
      }

      if (eventName === "ping") {
        await store.recordDelivery(deliveryId);
        sendJson(res, 200, { ok: true, status: "pong" });
        return;
      }

      const repoInfo = extractRepository(payload);
      if (allowedRepos !== null) {
        if (repoInfo === null || !allowedRepos.has(repoInfo.fullName.toLowerCase())) {
          await store.recordDelivery(deliveryId);
          sendJson(res, 200, { ok: true, status: "ignored" });
          return;
        }
      }

      if (eventName !== "issues" && eventName !== "pull_request" && eventName !== "push") {
        await store.recordDelivery(deliveryId);
        sendJson(res, 200, { ok: true, status: "ignored" });
        return;
      }

      if (repoInfo === null) {
        sendJson(res, 400, { error: "invalid_payload" });
        return;
      }

      try {
        if (eventName === "issues") {
          const outcome = await handleIssuesEvent(payload, repoInfo);
          if (outcome.kind === "invalid") {
            sendJson(res, 400, { error: "invalid_payload" });
            return;
          }
          if (outcome.kind === "ignored") {
            await store.recordDelivery(deliveryId);
            sendJson(res, 200, { ok: true, status: "ignored" });
            return;
          }
          await store.recordDelivery(deliveryId);
          logger.info(
            `Synced issues.${outcome.action} -> ${outcome.conceptId} (v${outcome.version})`,
          );
          sendJson(res, 200, {
            ok: true,
            status: "processed",
            event: "issues",
            action: outcome.action,
            concept_id: outcome.conceptId,
            version: outcome.version,
            ...(outcome.taskId !== undefined ? { task_id: outcome.taskId } : {}),
          });
          return;
        }

        if (eventName === "pull_request") {
          const outcome = await handlePullRequestEvent(payload, repoInfo);
          if (outcome.kind === "invalid") {
            sendJson(res, 400, { error: "invalid_payload" });
            return;
          }
          if (outcome.kind === "ignored") {
            await store.recordDelivery(deliveryId);
            sendJson(res, 200, { ok: true, status: "ignored" });
            return;
          }
          await store.recordDelivery(deliveryId);
          logger.info(
            `Synced pull_request.${outcome.action} -> ${outcome.conceptId} (v${outcome.version}, completed_tasks=${outcome.completedTasks.length})`,
          );
          sendJson(res, 200, {
            ok: true,
            status: "processed",
            event: "pull_request",
            action: outcome.action,
            concept_id: outcome.conceptId,
            version: outcome.version,
            completed_tasks: outcome.completedTasks,
          });
          return;
        }

        const outcome = await handlePushEvent(payload, repoInfo);
        if (outcome.kind === "invalid") {
          sendJson(res, 400, { error: "invalid_payload" });
          return;
        }
        if (outcome.kind === "ignored") {
          await store.recordDelivery(deliveryId);
          sendJson(res, 200, { ok: true, status: "ignored" });
          return;
        }
        await store.recordDelivery(deliveryId);
        logger.info(`Synced push -> ${outcome.conceptId} (v${outcome.version})`);
        sendJson(res, 200, {
          ok: true,
          status: "processed",
          event: "push",
          concept_id: outcome.conceptId,
          version: outcome.version,
        });
      } catch (error) {
        logger.error(
          `Failed processing GitHub ${eventName} delivery ${deliveryId}: ${safeErrorText(error)}`,
        );
        sendJson(res, 502, { error: "upstream_error" });
      }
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

      if (pathname === "/github/webhook") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
          return;
        }
        await handleGitHubWebhook(req, res);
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
 * In token mode, resolves the actor of `LOREDESK_TOKEN` via `GET /api/v1/orient` at startup
 * and verifies that an explicit `LOREDESK_ACTOR` matches it.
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
  if (actor === undefined || !isValidActorId(actor)) {
    throw new Error("GET /api/v1/orient did not return a valid actor id for LOREDESK_TOKEN");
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
    const secrets = [process.env.GITHUB_WEBHOOK_SECRET, process.env.LOREDESK_TOKEN].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    const rawMsg = error instanceof Error ? error.message : String(error);
    console.error(`[github-webhook] Startup failed: ${redactSecrets(rawMsg, secrets)}`);
    process.exit(1);
  }
}
