import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { WebhookChannel } from "../contracts/webhooks.js";
import { LoredeskError } from "../errors.js";

export interface ResolvedAddress {
  address: string;
  family?: 4 | 6;
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

export type WebhookDnsLookup = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export type IpClassification =
  | "public"
  | "loopback"
  | "private"
  | "cgnat"
  | "link_local"
  | "unspecified"
  | "multicast"
  | "reserved";

export interface WebhookUrlCheckOptions {
  /**
   * Opt-in (via LOREDESK_WEBHOOK_ALLOW_PRIVATE=1) to permit loopback and private targets
   * (127/8, ::1, localhost, *.local, 10/8, 172.16/12, 192.168/16, fc00::/7, 100.64/10).
   * Link-local/metadata, unspecified, multicast, and reserved addresses remain blocked.
   */
  allowPrivate?: boolean;
  /** When true and `allowPrivate` is false, reject non-HTTPS (`http:`) webhook URLs. */
  requireHttps?: boolean;
  /** Allowed URL protocols including trailing colon (default: `["http:", "https:"]`). */
  allowedProtocols?: readonly string[];
  /** Permit embedded URL userinfo credentials (`user:pass@`), used for ntfy and SMTP URLs (default: false). */
  allowCredentials?: boolean;
  /** Injectable DNS resolver for SSRF checks (defaults to `node:dns/promises` `lookup`). */
  lookup?: WebhookDnsLookup;
}

export interface WebhookUrlSyntaxOptions {
  /** Allowed URL protocols including trailing colon (default: `["http:", "https:"]`). */
  allowedProtocols?: readonly string[];
  /** Permit embedded URL userinfo credentials (`user:pass@`), used for ntfy and SMTP URLs (default: false). */
  allowCredentials?: boolean;
}

const DEFAULT_ALLOWED_PROTOCOLS: readonly string[] = ["http:", "https:"];
const TELEGRAM_PATH_RE = /\/bot([^/\s]+)\/sendMessage\/?$/;
const TELEGRAM_CHAT_ID_RE = /^(?:-?\d+|@[A-Za-z0-9_]+)$/;
const UNSIGNED_DIGITS_RE = /^\d+$/;
const EMAIL_ADDRESS_RE = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+$/;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface SafeWebhookUrlResult {
  url: URL;
  addresses: readonly PinnedAddress[];
}

export const defaultWebhookDnsLookup: WebhookDnsLookup = async (hostname) => {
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
  if (a === 0) return "unspecified"; // 0.0.0.0/8 ("This network")
  if (a === 127) return "loopback"; // 127.0.0.0/8
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return "cgnat"; // 100.64.0.0/10 (RFC 6598)
  if (a === 169 && b === 254) return "link_local"; // 169.254.0.0/16 (incl. 169.254.169.254)
  if (a === 192 && b === 0 && c === 0) return "reserved"; // 192.0.0.0/24 (IETF protocol)
  if (a === 198 && (b === 18 || b === 19)) return "reserved"; // 198.18.0.0/15 (benchmarking)
  if (a >= 224 && a <= 239) return "multicast"; // 224.0.0.0/4
  if (a >= 240) return "reserved"; // 240.0.0.0/4 + 255.255.255.255
  return "public";
}

function parseIpv6Groups(raw: string): number[] | null {
  const bare = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "" || bare.includes("%")) return null;

  let working = bare;
  let ipv4Tail: [number, number, number, number] | null = null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    ipv4Tail = parseIpv4Octets(working.slice(lastColon + 1));
    if (ipv4Tail === null) return null;
    working = `${working.slice(0, lastColon + 1)}${((ipv4Tail[0] << 8) | ipv4Tail[1]).toString(16)}:${((ipv4Tail[2] << 8) | ipv4Tail[3]).toString(16)}`;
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

  // Unspecified ::/128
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

  // Loopback ::1/128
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

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return classifyIpv4Octets(embeddedIpv4);
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return classifyIpv4Octets(embeddedIpv4);
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return classifyIpv4Octets(embeddedIpv4);
  }

  // 6to4 transition prefix 2002::/16 (embedded IPv4 in bits 16..47 = g1, g2)
  if (g0 === 0x2002) {
    const sixToFourIpv4: [number, number, number, number] = [
      (g1 >>> 8) & 0xff,
      g1 & 0xff,
      (g2 >>> 8) & 0xff,
      g2 & 0xff,
    ];
    return classifyIpv4Octets(sixToFourIpv4);
  }

  // Teredo tunneling prefix 2001:0000::/32 (obfuscated client IPv4 in g6, g7 XOR 0xffffffff)
  if (g0 === 0x2001 && g1 === 0x0000) {
    const invG6 = g6 ^ 0xffff;
    const invG7 = g7 ^ 0xffff;
    const teredoClientIpv4: [number, number, number, number] = [
      (invG6 >>> 8) & 0xff,
      invG6 & 0xff,
      (invG7 >>> 8) & 0xff,
      invG7 & 0xff,
    ];
    return classifyIpv4Octets(teredoClientIpv4);
  }

  // Deprecated IPv4-compatible ::/96 (excluding :: and ::1 handled above)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const inner = classifyIpv4Octets(embeddedIpv4);
    return inner === "public" ? "reserved" : inner;
  }

  // Unique local addresses fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return "private";

  // Link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) return "link_local";

  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) return "private";

  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return "multicast";

  // Discard-only 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return "reserved";

  return "public";
}

/**
 * Classifies an IPv4 or IPv6 address literal. Returns `null` if `rawIp` is not a valid IP.
 */
export function classifyIpAddress(rawIp: string): IpClassification | null {
  const bare = rawIp.trim().replace(/^\[|\]$/g, "");
  if (bare === "") return null;
  // IPv6 zone identifiers (e.g. fe80::1%eth0) are only valid on non-global scopes.
  if (bare.includes("%")) return "link_local";

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4 !== null) {
    return classifyIpv4Octets(ipv4);
  }

  const ipv6 = parseIpv6Groups(bare);
  if (ipv6 !== null) {
    return classifyIpv6Groups(ipv6);
  }

  return null;
}

/**
 * Returns true if the given IP address must be rejected for webhook delivery.
 * When `allowPrivate` is true, loopback, private (RFC 1918 / ULA), and CGNAT are permitted;
 * link-local/metadata, unspecified, multicast, and reserved ranges remain blocked.
 */
export function isBlockedWebhookIp(rawIp: string, allowPrivate = false): boolean {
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
  return (
    bareHost === "localhost" ||
    bareHost.endsWith(".localhost") ||
    bareHost === "local" ||
    bareHost.endsWith(".local")
  );
}

function isValidEmailAddress(raw: string): boolean {
  if (raw === "" || hasControlChars(raw)) return false;
  if (!EMAIL_ADDRESS_RE.test(raw)) return false;
  const atIndex = raw.indexOf("@");
  if (atIndex <= 0 || atIndex !== raw.lastIndexOf("@")) return false;
  const domain = raw.slice(atIndex + 1);
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false;
  return true;
}

/**
 * Returns SSRF check options appropriate for a given webhook channel.
 */
export function webhookUrlCheckOptionsForChannel(
  channel: WebhookChannel,
  base: Pick<WebhookUrlCheckOptions, "allowPrivate" | "lookup"> = {},
): WebhookUrlCheckOptions {
  if (channel === "email") {
    return {
      ...base,
      allowedProtocols: ["smtp:", "smtps:"],
      allowCredentials: true,
      requireHttps: false,
    };
  }
  if (channel === "ntfy") {
    return {
      ...base,
      allowedProtocols: ["http:", "https:"],
      allowCredentials: true,
      requireHttps: false,
    };
  }
  if (channel === "telegram" || channel === "slack" || channel === "discord") {
    return {
      ...base,
      allowedProtocols: ["http:", "https:"],
      allowCredentials: false,
      requireHttps: true,
    };
  }
  return {
    ...base,
    allowedProtocols: ["http:", "https:"],
    allowCredentials: false,
    requireHttps: false,
  };
}

/**
 * Validates channel-specific URL requirements (Telegram path/chat_id, ntfy topic,
 * email smtp(s) from/to/reply_to/starttls query parameters).
 * Pass `rawUrl` when available so path traversal segments normalized by WHATWG `new URL()`
 * (such as `/../` or `/%2e%2e/`) are still detected and rejected.
 * Throws `LoredeskError("INVALID_INPUT", ...)` on violation.
 */
export function validateChannelWebhookUrl(
  channel: WebhookChannel,
  parsed: URL,
  rawUrl?: string,
): void {
  if (channel === "telegram") {
    const match = TELEGRAM_PATH_RE.exec(parsed.pathname);
    if (!match?.[1] || hasControlChars(match[1])) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Telegram webhook URL pathname must include '/bot<token>/sendMessage'",
      );
    }
    const chatId = parsed.searchParams.get("chat_id")?.trim() ?? "";
    if (!TELEGRAM_CHAT_ID_RE.test(chatId)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Telegram webhook URL must include a valid numeric or @username 'chat_id' query parameter",
      );
    }
    const threadId = parsed.searchParams.get("message_thread_id");
    if (threadId !== null && threadId !== "" && !UNSIGNED_DIGITS_RE.test(threadId.trim())) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Telegram 'message_thread_id' query parameter must be a numeric integer",
      );
    }
    return;
  }

  if (channel === "ntfy") {
    if (rawUrl !== undefined) {
      const schemeEnd = rawUrl.indexOf("://");
      const afterScheme = schemeEnd !== -1 ? rawUrl.slice(schemeEnd + 3) : rawUrl;
      const pathStart = afterScheme.indexOf("/");
      const rawPathWithQuery = pathStart !== -1 ? afterScheme.slice(pathStart) : "";
      const queryOrHash = rawPathWithQuery.search(/[?#]/);
      const rawPath =
        queryOrHash === -1 ? rawPathWithQuery : rawPathWithQuery.slice(0, queryOrHash);
      if (/(?:^|\/)(?:\.{1,2}|%2e%2e|%2e|%252e)(?:\/|$)/i.test(rawPath)) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "ntfy webhook URL must not contain path traversal segments",
        );
      }
    }
    const pathname = parsed.pathname;
    if (/(?:^|\/)(?:\.{1,2}|%2e%2e|%2e)(?:\/|$)/i.test(pathname)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "ntfy webhook URL must not contain path traversal segments",
      );
    }
    const segments = pathname.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "ntfy webhook URL must include a non-empty topic path segment (e.g. https://ntfy.sh/my-topic)",
      );
    }
    for (const seg of segments) {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        throw new LoredeskError("INVALID_INPUT", "ntfy webhook URL topic path is malformed");
      }
      if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "ntfy webhook URL must not contain path traversal segments",
        );
      }
    }
    return;
  }

  if (channel === "email") {
    if (parsed.protocol !== "smtp:" && parsed.protocol !== "smtps:") {
      throw new LoredeskError("INVALID_INPUT", "Email webhook URL must use smtp:// or smtps://");
    }
    const from = parsed.searchParams.get("from")?.trim() ?? "";
    if (!isValidEmailAddress(from)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Email webhook URL must include a valid 'from' email address query parameter",
      );
    }
    const rawTo = parsed.searchParams.get("to") ?? "";
    if (hasControlChars(rawTo)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Email webhook URL 'to' parameter must not contain control characters",
      );
    }
    const recipients = rawTo
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (recipients.length === 0 || !recipients.every((addr) => isValidEmailAddress(addr))) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Email webhook URL must include one or more valid comma-separated 'to' email addresses",
      );
    }
    const replyTo = parsed.searchParams.get("reply_to");
    if (replyTo !== null && replyTo !== "") {
      const trimmedReplyTo = replyTo.trim();
      const substituted = trimmedReplyTo.replaceAll("{task_id}", "t-abc123");
      if (hasControlChars(trimmedReplyTo) || !isValidEmailAddress(substituted)) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Email webhook URL 'reply_to' parameter must be a valid email address",
        );
      }
    }
    const starttls = parsed.searchParams.get("starttls");
    if (starttls !== null && starttls !== "" && starttls !== "0" && starttls !== "1") {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Email webhook URL 'starttls' query parameter must be '0' or '1'",
      );
    }
  }
}

/**
 * Synchronous URL & literal-IP validation for webhook targets (no DNS lookup).
 * Throws `LoredeskError("INVALID_INPUT", ...)` on invalid or disallowed URLs.
 */
export function validateWebhookUrlSyntax(
  rawUrl: string,
  allowPrivate = false,
  requireHttps = false,
  options: WebhookUrlSyntaxOptions = {},
): URL {
  const allowedProtocols =
    options.allowedProtocols && options.allowedProtocols.length > 0
      ? options.allowedProtocols
      : DEFAULT_ALLOWED_PROTOCOLS;
  const allowCredentials = options.allowCredentials ?? false;

  if (typeof rawUrl !== "string" || rawUrl.length === 0 || /\s/.test(rawUrl)) {
    throw new LoredeskError("INVALID_INPUT", "Webhook URL must be a valid URL without whitespace");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LoredeskError("INVALID_INPUT", "Webhook URL is malformed");
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    const allowedLabel = allowedProtocols.map((p) => p.replace(/:$/, "")).join(" or ");
    throw new LoredeskError("INVALID_INPUT", `Webhook URL must use ${allowedLabel} protocol`);
  }

  if (requireHttps && !allowPrivate && parsed.protocol !== "https:") {
    throw new LoredeskError("INVALID_INPUT", "Webhook URL must use https protocol");
  }

  if (
    !allowCredentials &&
    (parsed.username !== "" || parsed.password !== "" || hasAuthorityCredentialsMarker(rawUrl))
  ) {
    throw new LoredeskError("INVALID_INPUT", "Webhook URL must not contain embedded credentials");
  }

  const bareHost = normalizeBareHostname(parsed.hostname);
  if (bareHost === "") {
    throw new LoredeskError("INVALID_INPUT", "Webhook URL must include a hostname");
  }

  if (isLocalhostHostname(bareHost) && !allowPrivate) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Webhook URL targeting localhost or .local is blocked (set LOREDESK_WEBHOOK_ALLOW_PRIVATE=1 to permit local targets)",
    );
  }

  const ipFamily = isIP(bareHost);
  if (ipFamily !== 0) {
    if (isBlockedWebhookIp(bareHost, allowPrivate)) {
      const kind = classifyIpAddress(bareHost) ?? "disallowed";
      throw new LoredeskError(
        "INVALID_INPUT",
        `Webhook URL targeting ${kind} IP address is blocked`,
      );
    }
  }

  return parsed;
}

/**
 * Full SSRF validation for webhook URLs: validates URL syntax, protocol, credentials,
 * hostname, literal IPs, and re-resolves DNS to ensure every resolved IP is permitted.
 * Called at BOTH registration time and before EVERY delivery attempt to resist DNS rebinding.
 */
export async function assertSafeWebhookUrl(
  rawUrl: string,
  options: WebhookUrlCheckOptions = {},
): Promise<SafeWebhookUrlResult> {
  const allowPrivate = options.allowPrivate ?? false;
  const requireHttps = options.requireHttps ?? false;
  const lookup = options.lookup ?? defaultWebhookDnsLookup;
  const parsed = validateWebhookUrlSyntax(rawUrl, allowPrivate, requireHttps, {
    ...(options.allowedProtocols !== undefined
      ? { allowedProtocols: options.allowedProtocols }
      : {}),
    ...(options.allowCredentials !== undefined
      ? { allowCredentials: options.allowCredentials }
      : {}),
  });
  const bareHost = normalizeBareHostname(parsed.hostname);

  const ipFamily = isIP(bareHost);
  if (ipFamily !== 0) {
    return {
      url: parsed,
      addresses: [{ address: bareHost, family: ipFamily === 6 ? 6 : 4 }],
    };
  }

  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await lookup(bareHost);
  } catch {
    throw new LoredeskError("INVALID_INPUT", `Failed to resolve webhook hostname '${bareHost}'`);
  }

  if (resolved.length === 0) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Webhook hostname '${bareHost}' resolved to no addresses`,
    );
  }

  const normalizedAddresses: PinnedAddress[] = [];
  for (const entry of resolved) {
    const bareAddress = entry.address.trim().replace(/^\[|\]$/g, "");
    if (isBlockedWebhookIp(bareAddress, allowPrivate)) {
      const kind = classifyIpAddress(bareAddress) ?? "disallowed";
      throw new LoredeskError(
        "INVALID_INPUT",
        `Webhook hostname '${bareHost}' resolved to blocked ${kind} IP address`,
      );
    }
    const detectedFamily = isIP(bareAddress);
    if (detectedFamily !== 4 && detectedFamily !== 6) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Webhook hostname '${bareHost}' resolved to invalid IP address`,
      );
    }
    normalizedAddresses.push({
      address: bareAddress,
      family: detectedFamily,
    });
  }

  return { url: parsed, addresses: normalizedAddresses };
}
